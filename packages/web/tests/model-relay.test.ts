import { describe, expect, test } from "bun:test";
import { makeAskChannel } from "@scribe/core/agent/ask.ts";
import { runAgent } from "@scribe/core/agent/loop.ts";
import { oneshotSetup } from "@scribe/core/chat-setup.ts";
import { MAP_REQUEST, SAVE_REQUEST, saveUpdateRequest } from "@scribe/core/commands.ts";
import { parseMapSpec, renderMap } from "@scribe/core/map.ts";
import { makeNameService } from "@scribe/core/names/index.ts";
import { createOpenAIProvider } from "@scribe/core/provider/openai.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import { FAKE_MAP, FAKE_MODEL, fakeReply } from "../dev/fake-model.ts";
import { ALLOWED_ORIGINS, MAX_REPLY_TOKENS, ceilingPrice, liveModel, makeRelay, type RelayOptions } from "../dev/model-relay.ts";
import { WEB_DEFAULTS } from "../src/model/settings.ts";

const KEY = "sk-test-not-real";
const MODEL = "acme/one";
const ORIGIN = ALLOWED_ORIGINS[0]!;
const PRICING = { prompt: "0.0000001", completion: "0.000001" };

interface Sent {
  url: string;
  init: RequestInit;
}

function setup(reply: () => Response = () => sse({ usage: { cost: 0.001 } }), options: Partial<RelayOptions> = {}) {
  const sent: Sent[] = [];
  const lines: string[] = [];
  const relay = makeRelay({
    port: 8102,
    models: new Map([[MODEL, liveModel(MODEL, PRICING)]]),
    key: KEY,
    log: (line) => lines.push(line),
    fetch: async (url, init) => {
      sent.push({ url, init });
      return reply();
    },
    ...options,
  });
  return { relay, sent, lines };
}

function sse(...events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

function chat(body: Record<string, unknown> = {}, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:8102/v1/chat/completions", {
    method: "POST",
    headers: { host: "127.0.0.1:8102", origin: ORIGIN, authorization: "Bearer from-the-page", ...headers },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], ...body }),
  });
}

describe("who may use the relay", () => {
  test("another site, a page with no origin, or another host name is refused and nothing is sent", async () => {
    const { relay, sent } = setup();
    expect((await relay.handle(chat({}, { origin: "https://evil.example" }))).status).toBe(403);
    expect((await relay.handle(chat({}, { host: "evil.example:8102" }))).status).toBe(403);
    const anonymous = chat();
    anonymous.headers.delete("origin");
    const refused = await relay.handle(anonymous);
    expect(refused.status).toBe(403);
    expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    expect(sent).toHaveLength(0);
  });

  test("Scribe's page passes the browser's preflight", async () => {
    const { relay } = setup();
    const headers = { host: "127.0.0.1:8102", origin: ORIGIN };
    const response = await relay.handle(new Request("http://127.0.0.1:8102/v1/models", { method: "OPTIONS", headers }));
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("access-control-allow-private-network")).toBe("true");
  });

  test("a model that wasn't named is refused", async () => {
    const { relay, sent } = setup();
    expect((await relay.handle(chat({ model: "acme/expensive" }))).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
});

describe("a live request", () => {
  test("carries the relay's key, never the page's, and only the fields a chat needs", async () => {
    const { relay, sent, lines } = setup();
    const response = await relay.handle(chat({ plugins: [{ id: "web" }], provider: { max_price: { prompt: 99 } }, models: ["acme/expensive"], max_tokens: 999_999 }));
    const text = await response.text();
    expect(sent[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(new Headers(sent[0]!.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(sent[0]!.init.redirect).toBe("error");
    const body = JSON.parse(String(sent[0]!.init.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "provider", "stream", "usage"]);
    // No provider dearer than the listing the budget was priced from.
    expect(body["provider"]).toEqual({ max_price: { prompt: 0.1, completion: 1, request: 0 } });
    expect(body["max_tokens"]).toBe(MAX_REPLY_TOKENS);
    expect(text + lines.join()).not.toContain(KEY);
    expect(lines.join()).not.toContain("hi");
  });

  test("an error that quotes the key reaches the page without it, and costs nothing", async () => {
    const { relay } = setup(() => Response.json({ error: { message: `bad key ${KEY}` } }, { status: 401 }));
    const response = await relay.handle(chat());
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("bad key [key]");
    expect(relay.committed()).toBe(0);
  });

  test("a finished reply counts what it cost", async () => {
    const { relay } = setup();
    await (await relay.handle(chat())).text();
    expect(relay.committed()).toBeCloseTo(0.001, 8);
  });

  test("on the account's own provider key, the provider's bill counts too", async () => {
    const byok = (cost_details?: unknown) => setup(() => sse({ usage: { cost: 0.001, is_byok: true, cost_details } }));
    const billed = byok({ upstream_inference_cost: 0.01 });
    await (await billed.relay.handle(chat())).text();
    expect(billed.relay.committed()).toBeCloseTo(0.011, 8);
    // The bill isn't reported: the worst case stands.
    const unknown = byok();
    await (await unknown.relay.handle(chat())).text();
    expect(unknown.relay.committed()).toBeGreaterThan(0.016);
    // Otherwise OpenRouter's cost already holds it.
    const plain = setup(() => sse({ usage: { cost: 0.001, is_byok: false, cost_details: { upstream_inference_cost: 0.001 } } }));
    await (await plain.relay.handle(chat())).text();
    expect(plain.relay.committed()).toBeCloseTo(0.001, 8);
  });

  test("a request whose worst case doesn't fit the budget never goes out", async () => {
    // Each could cost a little over $0.016.
    const { relay, sent } = setup(undefined, { budget: 0.03 });
    // Not read yet, so its cost isn't known.
    const running = await relay.handle(chat());
    expect((await relay.handle(chat())).status).toBe(402);
    await running.text();
    expect((await relay.handle(chat())).status).toBe(200);
    expect(sent).toHaveLength(2);
  });

  test("a reply the page stops, or one with no cost, counts as its worst case", async () => {
    // One word, and then nothing more until the page gives up.
    const endless = new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("data: {}\n\n")) });
    const stopped = setup(() => new Response(endless, { headers: { "content-type": "text/event-stream" } }));
    await (await stopped.relay.handle(chat())).body!.cancel();
    expect(stopped.relay.committed()).toBeGreaterThan(0.016);
    const silent = setup(() => sse({ choices: [] }));
    await (await silent.relay.handle(chat())).text();
    expect(silent.relay.committed()).toBeGreaterThan(0.016);
  });

  test("the budget can't be raised past the agreed limit", async () => {
    const { relay } = setup(undefined, { budget: 100, models: new Map([[MODEL, liveModel(MODEL, { ...PRICING, completion: "0.0001" })]]) });
    expect((await relay.handle(chat())).status).toBe(402);
  });
});

test("the ceiling price is the dearest tier, and a router has none", () => {
  const overrides = [{ min_prompt_tokens: 100_000, prompt: "0.5", completion: "2.5" }];
  expect(ceilingPrice({ prompt: "0.1", completion: "0.5", input_cache_write: "0.2", overrides })).toEqual({ prompt: 0.5, completion: 2.5, request: 0 });
  expect(ceilingPrice({ prompt: "-1", completion: "-1" })).toBeNull();
  expect(ceilingPrice({ prompt: "0.1" })).toBeNull();
  expect(ceilingPrice(undefined)).toBeNull();
});

test("a model is offered only when the budget can cover it", () => {
  // The limit is the headline price, though the budget counts with the dearest tier.
  const overrides = [{ min_prompt_tokens: 100_000, prompt: "0.0000005", completion: "0.0000025" }];
  const model = liveModel(MODEL, { ...PRICING, overrides });
  expect(model.ceiling).toEqual({ prompt: 5e-7, completion: 2.5e-6, request: 0 });
  expect(model.maxPrice).toEqual({ prompt: 0.1, completion: 1, request: 0 });
  expect(() => liveModel(MODEL, undefined)).toThrow("lists no price");
  for (const id of ["perplexity/sonar", "sakana/fugu-max", "x-ai/grok-4.20-multi-agent"]) {
    expect(() => liveModel(id, PRICING)).toThrow("at a cost the budget can't foresee");
  }
});

describe("the fake model", () => {
  const tools = (...names: string[]) => names.map((name) => ({ function: { name } }));

  test("answers to its script, and only with tools the chat offers", () => {
    const say = (content: string, ...names: string[]) => fakeReply({ messages: [{ role: "user", content }], tools: tools(...names) });
    expect(say(SAVE_REQUEST, "save_session")).toMatchObject({ kind: "tool", name: "save_session" });
    expect(say(MAP_REQUEST, "draw_map")).toMatchObject({ kind: "tool", name: "draw_map" });
    expect(say("plan session 2", "update_session_notes")).toMatchObject({ kind: "tool", args: { number: 2 } });
    expect(say("search grapple", "search_sources")).toMatchObject({ kind: "tool", args: { query: "grapple" } });
    expect(say("search grapple")).toMatchObject({ kind: "text" });
    expect(say("fail 429")).toEqual({ kind: "refuse", status: 429 });
  });

  test("its map is one Scribe can draw", () => {
    const spec = parseMapSpec(FAKE_MAP, "x");
    expect(spec.ok && renderMap(spec.value).ok).toBe(true);
  });

  test("plays a whole Drafting Table chat through Scribe's own client, with no key and no cost", async () => {
    const { relay, sent } = setup(undefined, { models: new Map(), key: undefined });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        // Scribe's client under Bun sends no Origin, as a page would.
        const headers = new Headers(request.headers);
        headers.set("host", "127.0.0.1:8102");
        headers.set("origin", ORIGIN);
        return relay.handle(new Request(request, { headers }));
      },
    });
    try {
      const workspace = makeMemoryWorkspace();
      const ask = makeAskChannel();
      ask.attach(async ({ question, options }) => ({ question, answers: [options[0]!.label] }));
      const { tools: offered } = await oneshotSetup(workspace, WEB_DEFAULTS, { current: null }, { names: makeNameService(), ask });
      const provider = createOpenAIProvider({ baseUrl: `${server.url}v1`, model: FAKE_MODEL, apiKey: "" });
      const say = async (content: string) => (await runAgent({ provider, tools: offered }, [{ role: "user", content }])).answer;

      expect(await say("ask")).toContain("The inn");
      expect(await say(SAVE_REQUEST)).toContain("Saved one-shot");
      expect(await say(saveUpdateRequest("the empty cup"))).toContain("Updated saved one-shot");
      expect(await say(MAP_REQUEST)).toContain("Drew the full-page map");
      expect((await workspace.oneshots.list("")).map((entry) => entry.name).sort()).toEqual(["the-empty-cup.map.md", "the-empty-cup.md"]);
      expect(sent).toHaveLength(0);
      expect(relay.committed()).toBe(0);
    } finally {
      await server.stop(true);
    }
  });
});
