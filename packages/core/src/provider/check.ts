/**
 * Validating and proving a base URL / key variable / model triple — shared by
 * the Settings screen and ScribeBench's model entries, so both refuse the same
 * fields with the same words and both enforce "never store keys".
 */
import { keyFor } from "../platform/keys.ts";
import { baseUrlOrDefault, resolveProvider, testConnection, type ProviderAdvice, type ProviderFields } from "./openai.ts";
import type { ReasoningEffort } from "./types.ts";

export type { ProviderFields };

export const CHECK_TIMEOUT_MS = 20_000;

export const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEY_PREFIX = /^(sk|pk|gsk|xai|key)[-_]/i;
/** As variables are usually named. XAI_API_KEY starts like a key, but keys of that kind aren't all capitals. */
const CAPITALS_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * Whether the "env var" field holds a pasted key rather than a variable's
 * name. A name that resolves in this environment (the host's `KeySource`) is
 * always taken as a name.
 */
export function looksLikeApiKey(value: string): boolean {
  if (keyFor(value) !== undefined || CAPITALS_NAME.test(value)) return false;
  if (KEY_PREFIX.test(value)) return true;
  return value.length >= 20 && /[a-z]/.test(value) && /\d/.test(value);
}

/**
 * Why this base URL (blank means the default) can't be used, or null. A
 * password or key in it would be saved and copied into results, and wouldn't
 * work: requests carry the provider's own key, and add their path at the end.
 * Never quotes the URL.
 */
export function baseUrlProblem(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  if (trimmed === "") return null;
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return "The base URL must start with http:// or https://";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "The base URL isn't a valid address";
  }
  if (url.username !== "" || url.password !== "") return "The base URL can't include a user name or password";
  if (/[?#]/.test(trimmed)) return "The base URL can't include anything after a ? or #";
  return null;
}

/** Why this can't be saved as a key variable's name (blank means none), or null. */
export function keyVarProblem(apiKeyEnv: string): string | null {
  const trimmed = apiKeyEnv.trim();
  if (trimmed === "") return null;
  if (looksLikeApiKey(trimmed)) {
    return "That looks like an API key. Export it in your shell and enter the variable's name here.";
  }
  if (!ENV_VAR_NAME.test(trimmed)) return "An environment variable name can only use letters, digits, and underscores";
  return null;
}

/** Why a named key variable can't supply a key for `baseUrl` (it isn't set), or null. Blank names no variable. */
export function keyVarUnsetProblem(apiKeyEnv: string, baseUrl?: string): string | null {
  const name = apiKeyEnv.trim();
  if (name === "" || keyFor(name, baseUrl) !== undefined) return null;
  return `The environment variable ${name} is not set. Export it, then restart Scribe.`;
}

/** How far a provider's connection check has got. */
export type CheckState = "unchecked" | "checking" | "ready" | "failed";

export interface CheckOptions {
  timeoutMs?: number;
  /** Sent like a chat sends it, so a model that rejects it fails the check too. */
  reasoningEffort?: ReasoningEffort | undefined;
  /** The host's words for a failure, as its chats give them. */
  advice?: ProviderAdvice;
}

/**
 * Prove the fields work together with one real (tiny) chat request, behind a
 * timeout. Resolves to null when connected, or to the reason it didn't — a
 * refused field and an unset key variable are reported without a request.
 */
export async function checkProvider(
  fields: ProviderFields,
  { timeoutMs = CHECK_TIMEOUT_MS, reasoningEffort, advice }: CheckOptions = {},
): Promise<string | null> {
  const baseUrl = fields.baseUrl ?? "";
  const apiKeyEnv = fields.apiKeyEnv ?? "";
  const problem = baseUrlProblem(baseUrl) ?? keyVarProblem(apiKeyEnv) ?? keyVarUnsetProblem(apiKeyEnv, baseUrlOrDefault(baseUrl));
  if (problem) return problem;

  // Aborting on timeout ends the request too, rather than leaving it open (and billed) behind the verdict.
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    await testConnection({ ...resolveProvider(fields), ...(advice ? { advice } : {}) }, { signal, ...(reasoningEffort ? { reasoningEffort } : {}) });
    return null;
  } catch (error) {
    if (signal.aborted) return `No reply after ${timeoutMs / 1000} seconds. Check the base URL.`;
    return error instanceof Error ? error.message : "Connection test failed";
  }
}
