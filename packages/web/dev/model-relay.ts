/**
 * Development only, never built: a model provider on this machine, so the web
 * app (live or on the dev server) can be tested without a key in the page.
 *
 *   bun packages/web/dev/model-relay.ts                                  fake replies only, free
 *   bun packages/web/dev/model-relay.ts --live anthropic/claude-haiku-5.5   that model too, for real money
 *
 * Then, on the Model page: base URL http://127.0.0.1:8102/v1, no key, and
 * `fake/scribe` (what it answers to is in `fake-model.ts`) or the live model.
 *
 * What keeps a live run safe:
 * - The key is read from SCRIBE_RELAY_KEY, or else OPEN_ROUTER, and only ever
 *   sent to OpenRouter. It is never printed or sent to the page.
 * - Only Scribe's own pages may use it (`ALLOWED_ORIGINS`), on loopback, by a
 *   loopback name (`Host`, so no other site can point its own name here).
 * - Only the models named with --live, and only the request fields a chat needs.
 * - The budget is a ceiling, not a tally: a request goes out only if the most it
 *   could cost still fits, and only to providers no dearer than the listing it
 *   was priced from (`maxPrice`). It is per run of this script, at most
 *   `MAX_BUDGET`. Models that search the web or run agents of
 *   their own are refused (`liveModel`).
 * - It stops by itself after `IDLE_MS` without a request.
 */
import { parseArgs } from "node:util";
import { FAKE_MODEL, SCRIPT, fakeResponse, type FakeRequest } from "./fake-model.ts";

export const ALLOWED_ORIGINS = ["https://scribe.josh.rodeo", "http://127.0.0.1:8101"];
/** Dollars per run: what the owner agreed to. */
export const MAX_BUDGET = 1;
/** The longest reply asked for; part of a request's worst case. */
export const MAX_REPLY_TOKENS = 16_000;
const IDLE_MS = 30 * 60_000;
const UPSTREAM = "https://openrouter.ai/api/v1";
/** What a chat sends. Anything else (web search, fallback models) could cost what the budget doesn't foresee. */
const FORWARDED = ["messages", "tools", "tool_choice", "reasoning", "reasoning_effort"];
/** Room for what the provider wraps around the messages. */
const WRAPPER_TOKENS = 2_000;

/** The most a model charges per token, whatever the prompt's length, and per request. */
export interface CeilingPrice {
  prompt: number;
  completion: number;
  request: number;
}

export interface LiveModel {
  /** What the budget counts with. */
  ceiling: CeilingPrice;
  /** The dearest provider OpenRouter may pick, in dollars per million tokens (and per request): the listed price. */
  maxPrice: CeilingPrice;
  /** The provider's own listing, passed on so Scribe shows the cost it would show without the relay. */
  pricing: unknown;
}

export interface RelayOptions {
  port: number;
  /** The live models by id; empty for fake replies only. */
  models: Map<string, LiveModel>;
  key?: string | undefined;
  budget?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  log?: (line: string) => void;
}

export interface Relay {
  handle(request: Request): Promise<Response>;
  /** Dollars spent, counting requests still running at their worst case. */
  committed(): number;
}

/**
 * A model's highest prices out of OpenRouter's listing, or null when it lists
 * none: a long prompt can cost several times the headline price (`overrides`).
 */
export function ceilingPrice(pricing: unknown): CeilingPrice | null {
  const base = (pricing ?? {}) as Record<string, unknown> & { overrides?: unknown };
  const tiers = [base, ...(Array.isArray(base.overrides) ? (base.overrides as Record<string, unknown>[]) : [])];
  const highest = (...names: string[]) => {
    const listed = tiers.flatMap((tier) => names.map((name) => tier[name])).filter((price) => price !== undefined);
    const prices = listed.map(Number);
    // "-1" is a router, whose real model and price are picked per request.
    return prices.every((price) => Number.isFinite(price) && price >= 0) ? Math.max(0, ...prices) : null;
  };
  if (base["prompt"] === undefined || base["completion"] === undefined) return null;
  const prompt = highest("prompt", "input_cache_write", "input_cache_write_1h");
  const completion = highest("completion", "internal_reasoning");
  const request = highest("request");
  return prompt === null || completion === null || request === null ? null : { prompt, completion, request };
}

/** Models that search the web or run several agents on every request: neither the price nor `max_tokens` bounds that. */
const UNBOUNDED = /^~?(perplexity|sakana\/fugu)|multi-agent/;

/** A model to offer live, out of OpenRouter's listing. Throws when the budget couldn't cover it. */
export function liveModel(id: string, pricing: unknown): LiveModel {
  if (UNBOUNDED.test(id)) throw new Error(`"${id}" runs web searches or agents of its own, at a cost the budget can't foresee.`);
  const ceiling = ceilingPrice(pricing);
  if (!ceiling) throw new Error(`OpenRouter lists no price for "${id}", so the budget can't cover it.`);
  const listed = pricing as Record<string, unknown>;
  // Rounded, or 0.1 comes out just below itself and shuts out the listed provider too.
  const perMillion = (price: unknown) => Number((Number(price) * 1e6).toPrecision(12));
  return {
    ceiling,
    maxPrice: { prompt: perMillion(listed["prompt"]), completion: perMillion(listed["completion"]), request: ceiling.request },
    pricing,
  };
}

/** What a request really cost, from the `usage` OpenRouter reports, or null when it doesn't say. */
function costOf(usage: Record<string, unknown>): number | null {
  const cost = usage["cost"];
  if (typeof cost !== "number") return null;
  if (usage["is_byok"] !== true) return cost;
  // With the account's own provider key, `cost` is only OpenRouter's fee: the provider bills the rest.
  const upstream = (usage["cost_details"] as Record<string, unknown> | undefined)?.["upstream_inference_cost"];
  return typeof upstream === "number" ? cost + upstream : null;
}

export function makeRelay(options: RelayOptions): Relay {
  const { port, models, key, log = () => {} } = options;
  const budget = Math.min(options.budget ?? MAX_BUDGET, MAX_BUDGET);
  const send = options.fetch ?? fetch;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  let committed = 0;

  const refuse = (status: number, message: string) => {
    log(`refused ${status}: ${message}`);
    return Response.json({ error: { message } }, { status });
  };

  async function live(body: Record<string, unknown>, model: string, { ceiling: price, maxPrice }: LiveModel, signal: AbortSignal): Promise<Response> {
    const messages = body["messages"];
    // Text only: an image is billed by its size, not by the bytes sent here.
    if (!Array.isArray(messages) || messages.some((m) => typeof (m?.content ?? "") !== "string")) {
      return refuse(400, "The relay only forwards text messages.");
    }
    const forwarded: Record<string, unknown> = {
      model,
      stream: true,
      max_tokens: MAX_REPLY_TOKENS,
      usage: { include: true },
      provider: { max_price: maxPrice },
    };
    for (const field of FORWARDED) if (body[field] !== undefined) forwarded[field] = body[field];
    const text = JSON.stringify(forwarded);
    // A token is at least one byte, so this can only be too high.
    const promptTokens = new TextEncoder().encode(text).length + WRAPPER_TOKENS;
    const worst = promptTokens * price.prompt + MAX_REPLY_TOKENS * price.completion + price.request;
    if (committed + worst > budget) {
      return refuse(402, `The relay's budget is used up: $${committed.toFixed(4)} of $${budget.toFixed(2)}, and this request could cost $${worst.toFixed(4)}.`);
    }

    committed += worst;
    let settled = false;
    /** `cost` null: it isn't known (the reply was cut off), so the worst case stands. */
    const settle = (cost: number | null, how: string) => {
      if (settled) return;
      settled = true;
      if (cost !== null) committed += cost - worst;
      log(`${model} ${how}: ${cost === null ? `cost unknown, counted as $${worst.toFixed(4)}` : `$${cost.toFixed(5)}`}; $${committed.toFixed(4)} of $${budget.toFixed(2)}`);
    };

    let response: Response;
    try {
      response = await send(`${UPSTREAM}/chat/completions`, {
        method: "POST",
        // A redirect would carry the key somewhere else.
        redirect: "error",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: text,
        signal,
      });
    } catch {
      settle(null, "unreachable or stopped");
      return Response.json({ error: { message: "The relay couldn't reach OpenRouter." } }, { status: 502 });
    }
    if (!response.ok || !response.body) {
      const detail = (await response.text().catch(() => "")).replaceAll(key ?? "\0", "[key]");
      settle(response.ok ? null : 0, `answered ${response.status}`);
      return new Response(detail, { status: response.ok ? 502 : response.status, headers: { "content-type": "application/json" } });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let cost: number | null = null;
    const readCost = (line: string) => {
      if (!line.startsWith("data:") || !line.includes('"usage"')) return;
      try {
        const usage = (JSON.parse(line.slice(5)) as { usage?: Record<string, unknown> }).usage;
        if (usage) cost = costOf(usage);
      } catch {
        // Not an event of ours to read; the page gets it as it is.
      }
    };
    const passed = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
          const lines = pending.split(/\r?\n/);
          pending = done ? "" : (lines.pop() ?? "");
          lines.forEach(readCost);
          if (!done) return controller.enqueue(value);
          settle(cost, "done");
          controller.close();
        } catch (error) {
          settle(cost, "cut off");
          controller.error(error);
        }
      },
      async cancel() {
        settle(cost, "stopped by the page");
        await reader.cancel().catch(() => {});
      },
    });
    return new Response(passed, { headers: { "content-type": response.headers.get("content-type") ?? "text/event-stream" } });
  }

  async function answer(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/v1/models") {
      const fake = { id: FAKE_MODEL, name: "Fake replies", pricing: { prompt: "0", completion: "0" } };
      const real = [...models].map(([id, { pricing }]) => ({ id, pricing }));
      return Response.json({ data: [fake, ...real] });
    }
    if (request.method !== "POST" || pathname !== "/v1/chat/completions") return refuse(404, "The relay only has /v1/models and /v1/chat/completions.");
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return refuse(400, "The request isn't JSON.");
    }
    const model = String(body?.["model"]);
    if (model === FAKE_MODEL) {
      if (!Array.isArray(body["messages"])) return refuse(400, "The request has no messages.");
      log(`${FAKE_MODEL}: ${body["messages"].length} messages`);
      return fakeResponse(body as unknown as FakeRequest);
    }
    const offered = models.get(model);
    if (!offered || !key) return refuse(404, `The relay doesn't offer ${model}.`);
    return live(body, model, offered, request.signal);
  }

  return {
    committed: () => committed,
    async handle(request) {
      const origin = request.headers.get("origin");
      if (!hosts.includes(request.headers.get("host") ?? "") || !origin || !ALLOWED_ORIGINS.includes(origin)) {
        return refuse(403, "Only Scribe's own pages may use this relay.");
      }
      const response =
        request.method === "OPTIONS"
          ? new Response(null, {
              status: 204,
              headers: {
                "access-control-allow-methods": "GET, POST",
                "access-control-allow-headers": "authorization, content-type",
                // A public page reaching a loopback address has to be let in by name.
                "access-control-allow-private-network": "true",
              },
            })
          : await answer(request);
      response.headers.set("access-control-allow-origin", origin);
      response.headers.set("vary", "origin");
      return response;
    },
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      live: { type: "string", multiple: true, default: [] },
      budget: { type: "string", default: String(MAX_BUDGET) },
      port: { type: "string", default: "8102" },
    },
  });
  const [budget, port] = [Number(values.budget), Number(values.port)];
  if (!(budget > 0 && budget <= MAX_BUDGET)) throw new Error(`--budget must be above 0 and at most ${MAX_BUDGET} (dollars).`);

  const key = process.env["SCRIBE_RELAY_KEY"] || process.env["OPEN_ROUTER"];
  const models = new Map<string, LiveModel>();
  if (values.live.length > 0) {
    if (!key) throw new Error("Set SCRIBE_RELAY_KEY or OPEN_ROUTER to use a live model.");
    const listing = (await (await fetch(`${UPSTREAM}/models`)).json()) as { data: { id: string; pricing?: unknown }[] };
    for (const id of values.live) {
      models.set(id, liveModel(id, listing.data.find((model) => model.id === id)?.pricing));
    }
  }

  let lastUsed = Date.now();
  const relay = makeRelay({ port, models, key, budget, log: (line) => console.log(line) });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    // Seconds: a model can think for a while before its first word.
    idleTimeout: 255,
    fetch(request) {
      lastUsed = Date.now();
      return relay.handle(request);
    },
  });
  setInterval(() => {
    if (Date.now() - lastUsed < IDLE_MS) return;
    console.log(`Unused for ${IDLE_MS / 60_000} minutes: stopping. Counted $${relay.committed().toFixed(4)}.`);
    process.exit(0);
  }, 60_000);

  console.log(`Model relay: ${server.url}v1`);
  console.log(models.size > 0 ? `Live: ${[...models.keys()].join(", ")}, up to $${budget.toFixed(2)}` : "Fake replies only");
  console.log(`Say to ${FAKE_MODEL}:`);
  for (const [say, get] of SCRIPT) console.log(`  ${say}: ${get}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
