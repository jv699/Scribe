import type { Settings } from "../store/settings.ts";
import type {
  ChatEvent,
  ChatMessage,
  ChatOptions,
  ChatProvider,
  ModelInfo,
  ReasoningEffort,
  ToolCallDelta,
  UsageInfo,
} from "./types.ts";
import { errorMessage } from "../format.ts";
import { keyFor } from "../platform/keys.ts";
import { errorFields, log, logContent, registerSecret, since } from "../platform/logger.ts";

export interface OpenAIProviderOptions {
  baseUrl: string;
  model: string;
  apiKey: string;
  /** Name of the env var the key came from, used only to explain failures. */
  apiKeyEnv?: string;
  /** How to explain failures the user can fix; the terminal app's words when omitted. */
  advice?: ProviderAdvice;
}

/** What to tell the user to change when a request fails, in the host app's terms. */
export interface ProviderAdvice {
  /**
   * Goes before the provider's own words when it answers 401 or 403: `ref` is
   * the key's reference (undefined: none chosen), `set` whether it held a key.
   * A 403 needn't be about the key: OpenRouter also answers it to a message
   * its moderation flagged.
   */
  keyRefused(refusal: { ref: string | undefined; set: boolean; status: number }): string;
  /** Follows "Couldn't reach <base URL>." */
  unreachable: string;
}

/** A provider answered with a non-2xx status; `status` lets callers spot rate limits. */
export class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }
}

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
// Compatibility fallback for configs without a model; revisit as models change.
export const DEFAULT_MODEL = "gpt-4o-mini";

/**
 * Where providers put a reply's reasoning: DeepSeek (and LM Studio, for
 * `<think>` models) say `reasoning_content`; OpenRouter, vLLM, Ollama, and
 * LM Studio's gpt-oss say `reasoning`. Either may also be an object (an
 * encrypted or structured block), which has no text to show.
 */
interface RawReasoning {
  reasoning_content?: unknown;
  reasoning?: unknown;
}

/** The reasoning text in a delta or message, or "" — one field only, so a proxy that sends both can't double it. */
function reasoningText(raw: RawReasoning | undefined): string {
  if (typeof raw?.reasoning_content === "string" && raw.reasoning_content !== "") return raw.reasoning_content;
  return typeof raw?.reasoning === "string" ? raw.reasoning : "";
}

interface StreamChoice {
  delta?: RawReasoning & {
    content?: string;
    tool_calls?: (RawToolCall & { index?: number | null })[];
  };
  finish_reason?: string | null;
}

/** A message as it goes out: its reasoning and how it ended are for showing, and are never sent back. */
function toWire({ reasoning: _reasoning, cutOff: _cutOff, ...message }: ChatMessage): Omit<ChatMessage, "reasoning" | "cutOff"> {
  return message;
}

/** Conversations saved before empty replies were refused can hold one, and some providers refuse a request with it. */
function saysSomething(message: ChatMessage): boolean {
  return message.role !== "assistant" || message.content.trim() !== "" || !!message.tool_calls?.length;
}

interface RawToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** A provider's tool call (whole, or one streamed piece of it) as the loop's delta. */
function toToolCallDelta(index: number, raw: RawToolCall): ToolCallDelta {
  return {
    index,
    ...(raw.id !== undefined ? { id: raw.id } : {}),
    ...(raw.function?.name !== undefined ? { name: raw.function.name } : {}),
    ...(raw.function?.arguments !== undefined ? { arguments: raw.function.arguments } : {}),
  };
}

interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

function toUsageInfo(raw: RawUsage): UsageInfo {
  return {
    promptTokens: raw.prompt_tokens ?? 0,
    completionTokens: raw.completion_tokens ?? 0,
    totalTokens: raw.total_tokens ?? 0,
  };
}

/**
 * Which call each streamed piece belongs to. `index` says so when a provider
 * sends it; without one, a new id (or, lacking ids too, a new name) starts a
 * new call, and anything else continues the last.
 */
function makeCallIndexer(): (raw: RawToolCall & { index?: number | null }) => number {
  const byId = new Map<string, number>();
  let last = -1;
  let highest = -1;
  return (raw) => {
    const known = raw.id ? byId.get(raw.id) : undefined;
    const startsCall = raw.id ? known === undefined : !!raw.function?.name;
    last = raw.index ?? known ?? (startsCall || last < 0 ? highest + 1 : last);
    highest = Math.max(highest, last);
    if (raw.id) byId.set(raw.id, last);
    return last;
  };
}

/** The `message` in an OpenAI-style `error` value, which some providers send as a bare string. */
function errorText(error: unknown): string | null {
  const text = typeof error === "string" ? error : (error as { message?: unknown } | null | undefined)?.message;
  return typeof text === "string" && text !== "" ? text : null;
}

/** Throw the error a provider put in the body of a successful response, if it did. */
function throwReportedError(error: unknown): void {
  if (!error) return;
  const message = `The provider reported an error: ${errorText(error) ?? "no reason given"}`;
  // OpenRouter puts the status the request would have failed with in `code`.
  const code = Number((error as { code?: unknown }).code);
  if (Number.isInteger(code) && code >= 400 && code <= 599) throw new ProviderHttpError(message, code);
  throw new Error(message);
}

/** One SSE event's chat events. Returns true at the end-of-stream marker. */
function* parseSSE(event: string, indexOf: ReturnType<typeof makeCallIndexer>): Generator<ChatEvent, boolean> {
  for (const line of event.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") return true;
    let json: { choices?: StreamChoice[]; usage?: RawUsage; error?: unknown } | null;
    try {
      json = JSON.parse(payload) as typeof json;
    } catch {
      continue; // Malformed keep-alives and partial lines.
    }
    const choice = json?.choices?.[0];
    const delta = choice?.delta;
    const reasoning = reasoningText(delta);
    if (reasoning) yield { type: "reasoning", delta: reasoning };
    if (delta?.content) yield { type: "text", delta: delta.content };
    for (const tc of delta?.tool_calls ?? []) {
      yield { type: "tool_call", toolCall: toToolCallDelta(indexOf(tc), tc) };
    }
    if (choice?.finish_reason) yield { type: "finish", reason: choice.finish_reason };
    // Providers may report usage on a final chunk without choices.
    if (json?.usage) yield { type: "usage", usage: toUsageInfo(json.usage) };
    throwReportedError(json?.error);
  }
  return false;
}

async function* streamSSE(response: Response): AsyncGenerator<ChatEvent> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const indexOf = makeCallIndexer();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

      const events = buffer.split(/\r?\n\r?\n/);
      // The last piece may be half an event, unless nothing more is coming.
      buffer = done ? "" : (events.pop() ?? "");
      for (const event of events) {
        if (yield* parseSSE(event, indexOf)) return;
      }
      if (done) return;
    }
  } finally {
    // A consumer that stops early must not leave the response streaming.
    await reader.cancel().catch(() => {});
  }
}

/**
 * The provider's own words for a failed request: the `message` out of an
 * OpenAI-style error body, or the start of the body when it isn't one.
 */
async function errorDetail(response: Response): Promise<string> {
  const text = (await response.text().catch(() => "")).trim();
  try {
    const parsed = JSON.parse(text) as unknown;
    // Some compatibility layers wrap the error object in an array.
    const body = (Array.isArray(parsed) ? parsed[0] : parsed) as { error?: unknown; message?: unknown } | null;
    const message = errorText(body?.error) ?? errorText(body?.message);
    if (message !== null) return message;
  } catch {
    // Not JSON: fall through to the raw body.
  }
  return text.slice(0, 200);
}

/** The terminal app's advice: its Settings screen, and keys in environment variables. */
const SETTINGS_ADVICE: ProviderAdvice = {
  keyRefused: ({ ref, set }) => {
    if (!ref) return "No API key is configured. Open Settings and set the API key environment variable.";
    if (!set) return `The environment variable ${ref} is not set. Export it before starting Scribe, or change it in Settings.`;
    return `The provider rejected the API key from ${ref}. Check the key, or change it in Settings.`;
  },
  unreachable: "Check the base URL in Settings and that the provider is running.",
};

/**
 * The request fields that carry reasoning effort. OpenAI's `reasoning_effort`
 * is what most compatible providers read (Gemini, Groq, xAI, Ollama, LM
 * Studio); OpenRouter takes it nested under `reasoning` instead.
 */
export function reasoningEffortFields(baseUrl: string, effort: ReasoningEffort): Record<string, unknown> {
  const host = hostOf(baseUrl);
  return host === "openrouter.ai" || host.endsWith(".openrouter.ai")
    ? { reasoning: { effort } }
    : { reasoning_effort: effort };
}

/**
 * A model without reasoning rejects the effort field with a 400 (or 422). The
 * hint names the setting the user can change — but only when the provider's
 * words are about it, so a context overflow or a bad tool schema isn't blamed
 * on effort.
 */
function effortHint(status: number, effort: ReasoningEffort | undefined, detail: string): string {
  if (!effort || (status !== 400 && status !== 422) || !/reason|effort/i.test(detail)) return "";
  return ` Reasoning effort is set to ${effort}, which this model may not accept; /effort in a chat sets it back to Default.`;
}

/** A base URL's host, for the log: enough to tell providers apart without the path. */
export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "(invalid base URL)";
  }
}

/** A base URL to show the user, without what can hold a secret: one edited by hand hasn't passed `baseUrlProblem`. */
function shownAddress(baseUrl: string): string {
  if (!/^https?:/i.test(baseUrl) || !URL.canParse(baseUrl)) return "the provider (its base URL isn't a valid address)";
  const { origin, pathname, username, password, search, hash } = new URL(baseUrl);
  return username || password || search || hash ? `${origin}${pathname}` : baseUrl;
}

/** Keep what a request sends out of the log: a provider's error can repeat the key it was given. */
function registerRequestSecrets(baseUrl: string, apiKey: string): void {
  if (apiKey) registerSecret(apiKey);
  // A base URL can carry credentials of its own, and errors quote it.
  for (const part of [/\/\/([^/]+)@/, /\?(.+)$/]) registerSecret(part.exec(baseUrl)?.[1] ?? "");
}

export function createOpenAIProvider(options: OpenAIProviderOptions): ChatProvider {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const advice = options.advice ?? SETTINGS_ADVICE;
  registerRequestSecrets(baseUrl, options.apiKey);

  return {
    async *streamChat(messages: ChatMessage[], chatOptions?: ChatOptions): AsyncGenerator<ChatEvent> {
      const body: Record<string, unknown> = {
        model: options.model,
        messages: messages.filter(saysSomething).map(toWire),
        stream: true,
        // Unsupported compatible providers ignore this field.
        stream_options: { include_usage: true },
      };
      if (chatOptions?.tools?.length) body["tools"] = chatOptions.tools;
      const effort = chatOptions?.reasoningEffort;
      if (effort) Object.assign(body, reasoningEffortFields(baseUrl, effort));

      // Never the URL with a query, never the headers: just enough to tell requests apart.
      const where = { host: hostOf(baseUrl), model: options.model };
      const started = performance.now();
      log("chat.request", {
        ...where,
        messages: messages.length,
        tools: chatOptions?.tools?.length ?? 0,
        ...(effort ? { effort } : {}),
      });

      let response: Response;
      try {
        response = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify(body),
          ...(chatOptions?.signal ? { signal: chatOptions.signal } : {}),
        });
      } catch (err) {
        if (chatOptions?.signal?.aborted) {
          log("chat.aborted", { ...where, ms: since(started) });
          throw err;
        }
        log("chat.unreachable", { ...where, ms: since(started), ...errorFields(err) });
        throw new Error(`Couldn't reach ${shownAddress(baseUrl)}. ${advice.unreachable}`);
      }

      if (!response.ok) {
        const failure = `Chat request failed (${response.status}): ${await errorDetail(response)}`;
        // The provider's message can quote the prompt back (a moderation error), so it is content.
        log("chat.failed", { ...where, status: response.status, ms: since(started), ...(logContent() ? { detail: failure } : {}) });
        if (response.status === 401 || response.status === 403) {
          const hint = advice.keyRefused({ ref: options.apiKeyEnv, set: options.apiKey !== "", status: response.status });
          throw new ProviderHttpError(`${hint} ${failure}`, response.status);
        }
        throw new ProviderHttpError(failure + effortHint(response.status, effort, failure), response.status);
      }

      const streaming = response.headers.get("content-type")?.includes("text/event-stream") ?? false;
      log("chat.response", { ...where, status: response.status, streaming, ms: since(started) });
      try {
        if (streaming) {
          yield* streamSSE(response);
        } else {
          // Support older endpoints and proxies without SSE.
          const json = (await response.json()) as {
            choices?: { message?: RawReasoning & { content?: string; tool_calls?: RawToolCall[] }; finish_reason?: string | null }[];
            usage?: RawUsage;
            error?: unknown;
          };
          const choice = json.choices?.[0];
          const message = choice?.message;
          const reasoning = reasoningText(message);
          if (reasoning) yield { type: "reasoning", delta: reasoning };
          if (message?.content) yield { type: "text", delta: message.content };
          for (const [index, tc] of (message?.tool_calls ?? []).entries()) {
            yield { type: "tool_call", toolCall: toToolCallDelta(index, tc) };
          }
          if (choice?.finish_reason) yield { type: "finish", reason: choice.finish_reason };
          if (json.usage) yield { type: "usage", usage: toUsageInfo(json.usage) };
          throwReportedError(json.error);
        }
      } catch (err) {
        // A failure after the 200: the provider's own error, or a dropped connection.
        if (!chatOptions?.signal?.aborted) {
          const status = err instanceof ProviderHttpError ? err.status : response.status;
          log("chat.failed", {
            ...where,
            status,
            midReply: true,
            ms: since(started),
            ...(logContent() ? { detail: errorMessage(err) } : {}),
          });
        }
        // Some providers refuse the effort field inside a 200 reply instead.
        const hint = err instanceof ProviderHttpError ? effortHint(err.status, effort, err.message) : "";
        if (hint) throw new ProviderHttpError(errorMessage(err) + hint, (err as ProviderHttpError).status);
        throw err;
      }
    },
  };
}

/**
 * Prove a base URL, key, and model work together by making the request a chat
 * would — reasoning effort included, since a model that rejects it fails every
 * chat — and stopping at the first event of the reply. Rejects with the same
 * messages a failed chat shows.
 */
export async function testConnection(
  options: OpenAIProviderOptions,
  chatOptions: Pick<ChatOptions, "signal" | "reasoningEffort"> = {},
): Promise<void> {
  const reply = createOpenAIProvider(options).streamChat([{ role: "user", content: "Reply with OK." }], chatOptions);
  for await (const _ of reply) break;
}

interface RawModel {
  id?: string;
  name?: string;
  context_length?: number;
  pricing?: { prompt?: string | number; completion?: string | number };
}

/**
 * A per-token price, or undefined when there isn't a real one. OpenRouter
 * lists routers (whose model, and so price, is picked per request) at "-1";
 * read as a number, that bills every token at minus a dollar.
 */
function listedPrice(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const price = Number(raw);
  return Number.isFinite(price) && price >= 0 ? price : undefined;
}

/** How long a provider gets to list its models, which some answer slowly and a hung one never does. */
export const LIST_TIMEOUT_MS = 20_000;

/**
 * Fetch model metadata from an OpenAI-compatible `GET /models` endpoint. Only
 * `id` is part of the official schema; `name`, `context_length`, and
 * `pricing` are read when present (OpenRouter includes them, most other
 * providers don't) and simply omitted otherwise.
 */
export async function listModelInfos(options: { baseUrl: string; apiKey: string; timeoutMs?: number }): Promise<ModelInfo[]> {
  const { timeoutMs = LIST_TIMEOUT_MS } = options;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  registerRequestSecrets(baseUrl, options.apiKey);
  // Covers the body too, which can stall after the headers came.
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetchModelInfos(baseUrl, options.apiKey, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    log("models.failed", { host: hostOf(baseUrl), timeout: true });
    throw new Error(`The provider didn't list its models within ${timeoutMs / 1000} seconds`);
  }
}

async function fetchModelInfos(baseUrl: string, apiKey: string, signal: AbortSignal): Promise<ModelInfo[]> {
  const response = await fetch(`${baseUrl}/models`, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    signal,
  });

  if (!response.ok) {
    const failure = `Failed to list models (${response.status}): ${await errorDetail(response)}`;
    log("models.failed", { host: hostOf(baseUrl), status: response.status, ...(logContent() ? { detail: failure } : {}) });
    throw new Error(failure);
  }

  const json = (await response.json()) as { data?: RawModel[] };
  const infos: ModelInfo[] = [];
  for (const entry of json.data ?? []) {
    if (typeof entry.id !== "string" || entry.id === "") continue;
    const info: ModelInfo = { id: entry.id };
    if (typeof entry.name === "string" && entry.name !== "") info.name = entry.name;
    if (typeof entry.context_length === "number") info.contextLength = entry.context_length;

    const promptPrice = listedPrice(entry.pricing?.prompt);
    const completionPrice = listedPrice(entry.pricing?.completion);
    const pricing: ModelInfo["pricing"] = {
      ...(promptPrice !== undefined ? { promptPerToken: promptPrice } : {}),
      ...(completionPrice !== undefined ? { completionPerToken: completionPrice } : {}),
    };
    if (Object.keys(pricing).length > 0) info.pricing = pricing;

    infos.push(info);
  }
  return infos.sort((a, b) => a.id.localeCompare(b.id));
}

export async function listModels(options: { baseUrl: string; apiKey: string }): Promise<string[]> {
  return (await listModelInfos(options)).map((info) => info.id);
}

/**
 * The key a named env var holds (through the host's `KeySource`) for a request
 * to `baseUrl`; no name, or an unset variable, is no key.
 */
export function apiKeyFrom(apiKeyEnv: string | undefined, baseUrl?: string): string {
  const name = apiKeyEnv?.trim();
  // Not registered with the log here: Settings reads whatever variable is
  // typed (even HOME), and masking its value would blank paths. The provider
  // registers the key it actually sends.
  return name ? (keyFor(name, baseUrl) ?? "") : "";
}

/** A provider as the user enters it: any field may be blank or missing. */
export interface ProviderFields {
  /** Blank means DEFAULT_BASE_URL. */
  baseUrl?: string | undefined;
  /** Blank means no key. */
  apiKeyEnv?: string | undefined;
  /** Blank means DEFAULT_MODEL. */
  model?: string | undefined;
}

export function baseUrlOrDefault(baseUrl: string | undefined): string {
  return baseUrl?.trim() || DEFAULT_BASE_URL;
}

export function modelOrDefault(model: string | undefined): string {
  return model?.trim() || DEFAULT_MODEL;
}

/**
 * What a request to these fields uses: the defaults for blank ones, and the
 * key read out of its variable. The one place the defaults are applied, so
 * Settings, chats, and ScribeBench can't disagree about what blank means.
 */
export function resolveProvider(fields: ProviderFields): OpenAIProviderOptions {
  const apiKeyEnv = fields.apiKeyEnv?.trim() ?? "";
  const baseUrl = baseUrlOrDefault(fields.baseUrl);
  return {
    baseUrl,
    model: modelOrDefault(fields.model),
    apiKey: apiKeyFrom(apiKeyEnv, baseUrl),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
  };
}

export function createProviderFromSettings(settings: Settings): ChatProvider {
  return createOpenAIProvider(resolveProvider(settings));
}
