import { providerAdvice, setProviderAdvice } from "../src/platform/advice.ts";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createOpenAIProvider,
  createProvider,
  listModelInfos,
  reasoningEffortFields,
  ProviderHttpError,
} from "../src/provider/openai.ts";
import { modelInfoFor } from "../src/provider/model-info.ts";
import { checkProvider } from "../src/provider/check.ts";
import type { ChatEvent, ChatMessage } from "../src/provider/types.ts";
import type { Settings } from "../src/store/settings.ts";
import { useEnvKeys } from "./helpers/platform.ts";

useEnvKeys();

/**
 * Mocks an OpenAI-compatible /chat/completions endpoint with Bun.serve to
 * exercise the provider client without touching the network.
 */

const encoder = new TextEncoder();

function sseResponse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        const payload = JSON.stringify({ choices: [{ delta: { content: chunk } }] });
        controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
        await Bun.sleep(5);
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

type MockBehavior =
  | "stream"
  | "crlf"
  | "json"
  | "json-tools"
  | "error"
  | "bad-request"
  | "too-long"
  | "rate-limit"
  | "tools"
  | "models"
  | "models-error"
  | "usage"
  | "json-usage";

/** SSE events: some text, then a final usage-only chunk, then [DONE]. */
function usageSseResponse(): Response {
  const events = [
    { choices: [{ delta: { content: "Hi" } }] },
    { choices: [], usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 } },
  ];
  const body = events
    .map((e) => `data: ${JSON.stringify(e)}\n\n`)
    .concat("data: [DONE]\n\n")
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

let server: ReturnType<typeof Bun.serve> | null = null;
let lastRequest: {
  model?: string;
  messages?: ChatMessage[];
  tools?: unknown;
  stream_options?: unknown;
  reasoning_effort?: unknown;
  reasoning?: unknown;
} | null = null;
let seenAuth: string | null = null;

/** SSE events: some text, then a split tool call, then [DONE]. */
function toolSseResponse(): Response {
  const events = [
    { choices: [{ delta: { content: "Let me" } }] },
    { choices: [{ delta: { content: " check." } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: "call_1", function: { name: "list_sessions", arguments: "" } }],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '{"' } }],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, function: { arguments: 'n":1}' } }],
          },
        },
      ],
    },
    { choices: [{ delta: {} }] },
  ];
  const body = events
    .map((e) => `data: ${JSON.stringify(e)}\n\n`)
    .concat("data: [DONE]\n\n")
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function startServer(behavior: MockBehavior): Promise<string> {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        seenAuth = req.headers.get("authorization");
        if (behavior === "models-error") {
          return new Response(JSON.stringify({ error: { message: "nope" } }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "gpt-4o-mini",
                name: "GPT-4o Mini",
                context_length: 128000,
                pricing: { prompt: "0.00000015", completion: "0.0000006" },
              },
              { id: "gpt-4o" },
              { id: "" },
              {},
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      seenAuth = req.headers.get("authorization");
      lastRequest = (await req.json()) as NonNullable<typeof lastRequest>;

      if (behavior === "rate-limit") {
        return new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 });
      }
      if (behavior === "bad-request") {
        const message = "Unrecognized request argument supplied: reasoning_effort";
        return new Response(JSON.stringify({ error: { message } }), { status: 400 });
      }
      if (behavior === "too-long") {
        const message = "This model's maximum context length is 8192 tokens.";
        return new Response(JSON.stringify({ error: { message } }), { status: 400 });
      }
      if (behavior === "error") {
        return new Response(JSON.stringify({ error: { message: "nope" } }), { status: 401 });
      }
      if (behavior === "crlf") {
        const payload = JSON.stringify({ choices: [{ delta: { content: "CRLF reply" } }] });
        return new Response(`data: ${payload}\r\n\r\ndata: [DONE]\r\n\r\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (behavior === "json") {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "plain reply" } }] }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (behavior === "json-tools") {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "list_sessions", arguments: '{"n":1}' },
                    },
                  ],
                },
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (behavior === "json-usage") {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "plain reply" } }],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (behavior === "tools") {
        return toolSseResponse();
      }
      if (behavior === "usage") {
        return usageSseResponse();
      }
      return sseResponse(["Hel", "lo ", "world"]);
    },
  });
  return `http://localhost:${server.port}/v1`;
}

async function collect(provider: ReturnType<typeof createOpenAIProvider>): Promise<string[]> {
  const chunks: string[] = [];
  for await (const event of provider.streamChat([{ role: "user", content: "hi" }])) {
    if (event.type === "text") chunks.push(event.delta);
  }
  return chunks;
}

afterEach(() => {
  server?.stop();
  server = null;
  lastRequest = null;
  seenAuth = null;
  delete process.env["SCRIBE_TEST_KEY"];
});

describe("provider client", () => {
  test("streams SSE deltas in order", async () => {
    const baseUrl = await startServer("stream");
    const provider = createOpenAIProvider({ baseUrl, model: "gpt-test", apiKey: "test-key" });
    expect(await collect(provider)).toEqual(["Hel", "lo ", "world"]);
    expect(lastRequest?.model).toBe("gpt-test");
    expect(lastRequest?.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(lastRequest?.stream_options).toEqual({ include_usage: true });
    expect(seenAuth).toBe("Bearer test-key");
  });

  test("accepts CRLF-delimited SSE events", async () => {
    const baseUrl = await startServer("crlf");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    expect(await collect(provider)).toEqual(["CRLF reply"]);
  });

  test("falls back to a plain JSON response", async () => {
    const baseUrl = await startServer("json");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    expect(await collect(provider)).toEqual(["plain reply"]);
  });

  test("normalizes tool calls from a non-streaming JSON response", async () => {
    const baseUrl = await startServer("json-tools");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const events: ChatEvent[] = [];
    for await (const event of provider.streamChat([{ role: "user", content: "hi" }])) events.push(event);

    expect(events).toEqual([
      {
        type: "tool_call",
        toolCall: { index: 0, id: "call_1", name: "list_sessions", arguments: '{"n":1}' },
      },
    ]);
  });

  test("throws a readable error on non-2xx", async () => {
    const baseUrl = await startServer("error");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    await expect(collect(provider)).rejects.toThrow(/401/);
  });

  test("a failed request carries its HTTP status, so a rate limit is recognizable", async () => {
    const baseUrl = await startServer("rate-limit");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const error = await collect(provider).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect((error as ProviderHttpError).status).toBe(429);
    expect((error as Error).message).toContain("slow down");
  });

  test("aborting cancels a stream already under way", async () => {
    const baseUrl = await startServer("stream");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const controller = new AbortController();
    const chunks: string[] = [];
    const run = (async () => {
      for await (const event of provider.streamChat([{ role: "user", content: "hi" }], { signal: controller.signal })) {
        if (event.type === "text") {
          chunks.push(event.delta);
          controller.abort();
        }
      }
    })();
    await expect(run).rejects.toThrow();
    expect(chunks).toEqual(["Hel"]);
  });

  test("aborting before the request is sent rejects with the abort, not a reachability hint", async () => {
    const baseUrl = await startServer("stream");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const reply = provider.streamChat([{ role: "user", content: "hi" }], { signal: AbortSignal.abort() });
    const error = await (async () => {
      for await (const _ of reply) break;
    })().catch((err: unknown) => err);
    expect((error as Error).name).toBe("AbortError");
  });

  test("a failure quotes the provider's message rather than its raw JSON", async () => {
    const bodies = [
      JSON.stringify({ error: { message: "The model `m` does not exist.", code: "model_not_found" } }),
      JSON.stringify([{ error: { message: "The model `m` does not exist." } }]),
      JSON.stringify({ error: "The model `m` does not exist." }),
    ];
    for (const body of bodies) {
      const server = Bun.serve({ port: 0, fetch: () => new Response(body, { status: 404 }) });
      try {
        const provider = createOpenAIProvider({ baseUrl: `http://localhost:${server.port}/v1`, model: "m", apiKey: "k" });
        await expect(collect(provider)).rejects.toThrow("Chat request failed (404): The model `m` does not exist.");
      } finally {
        server.stop();
      }
    }
  });

  test("a failure that isn't JSON keeps the start of the body", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("<html>Bad gateway</html>", { status: 502 }) });
    try {
      const provider = createOpenAIProvider({ baseUrl: `http://localhost:${server.port}/v1`, model: "m", apiKey: "k" });
      await expect(collect(provider)).rejects.toThrow("Chat request failed (502): <html>Bad gateway</html>");
    } finally {
      server.stop();
    }
  });

  test("a refused key and an unreachable provider are explained in the host's words", async () => {
    const baseUrl = await startServer("error");
    const failure = (options: Partial<Parameters<typeof createOpenAIProvider>[0]>) =>
      collect(createOpenAIProvider({ baseUrl, model: "m", apiKey: "", ...options })).then(() => "", (error: Error) => error.message);
    const asked: unknown[] = [];
    const before = providerAdvice();
    setProviderAdvice({ keyRefused: (refusal) => (asked.push(refusal), "Ask the host."), unreachable: "Look at the cable." });
    try {
      expect(await failure({ apiKey: "k", apiKeyEnv: "SCRIBE_TEST_KEY" })).toMatch(/^Ask the host\. .*401/);
      await failure({ apiKeyEnv: "SCRIBE_TEST_KEY" });
      expect(asked).toEqual([
        { ref: "SCRIBE_TEST_KEY", set: true, status: 401 },
        { ref: "SCRIBE_TEST_KEY", set: false, status: 401 },
      ]);
      // Port 1 is reserved and never listening.
      expect(await failure({ baseUrl: "http://127.0.0.1:1/v1" })).toBe("Couldn't reach http://127.0.0.1:1/v1. Look at the cable.");
    } finally {
      setProviderAdvice(before);
    }
  });

  test("an unreachable provider's address is shown without a password or a key in it", async () => {
    const message = (baseUrl: string) =>
      collect(createOpenAIProvider({ baseUrl, apiKey: "", model: "m" })).then(() => "", (error: Error) => error.message);
    expect(await message("http://me:hunter2@127.0.0.1:1/v1?key=hunter2")).toStartWith("Couldn't reach http://127.0.0.1:1/v1. ");
    // The name before the colon is looked up as a host: localhost, since some computers take seconds to give up on an unknown one.
    for (const pasted of ["sk-hunter2", "localhost:hunter2@127.0.0.1:1/v1"]) {
      expect(await message(pasted)).toStartWith("Couldn't reach the provider (");
      expect(await message(pasted)).not.toContain("hunter2");
    }
  });

  test("createProvider resolves the key from its env var", async () => {
    const baseUrl = await startServer("stream");
    process.env["SCRIBE_TEST_KEY"] = "secret-value";
    const settings: Settings = {
      baseUrl,
      model: "env-model",
      apiKeyEnv: "SCRIBE_TEST_KEY",
    };
    const provider = createProvider(settings);
    await collect(provider);
    expect(seenAuth).toBe("Bearer secret-value");
  });

  test("streams tool-call deltas and accumulates arguments", async () => {
    const baseUrl = await startServer("tools");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });

    const events: { type: string; delta?: string; toolCall?: unknown }[] = [];
    for await (const event of provider.streamChat([{ role: "user", content: "hi" }])) {
      events.push(event);
    }

    expect(events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta)).toEqual([
      "Let me",
      " check.",
    ]);
    const toolCalls = events.filter((e) => e.type === "tool_call");
    expect(toolCalls).toHaveLength(3);
    expect(toolCalls[0]!.toolCall).toMatchObject({ index: 0, id: "call_1", name: "list_sessions" });
    // arguments arrive in fragments
    const args = toolCalls.map((e) => (e as { toolCall: { arguments?: string } }).toolCall.arguments).join("");
    expect(args).toBe('{"n":1}');
  });

  test("sends tool definitions in the request when provided", async () => {
    const baseUrl = await startServer("stream");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    await collect(provider);
    // no tools by default
    expect(lastRequest?.tools).toBeUndefined();

    const toolDef = {
      type: "function" as const,
      function: { name: "list_sessions", description: "x", parameters: { type: "object" } },
    };
    const withTools: ChatEvent[] = [];
    for await (const event of provider.streamChat([{ role: "user", content: "hi" }], { tools: [toolDef] })) {
      withTools.push(event);
    }
    expect(lastRequest?.tools).toEqual([toolDef]);
    expect(withTools.length).toBeGreaterThan(0);
  });

  test("listModelInfos fetches and sorts ids, dropping entries without one", async () => {
    const baseUrl = await startServer("models");
    const models = await listModelInfos({ baseUrl, apiKey: "test-key" });
    expect(models.map((model) => model.id)).toEqual(["gpt-4o", "gpt-4o-mini"]);
    expect(seenAuth).toBe("Bearer test-key");
  });

  test("listModelInfos treats a negative or non-numeric price as no pricing", async () => {
    server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          data: [
            { id: "router/auto", pricing: { prompt: "-1", completion: "-1" } },
            { id: "half-priced", pricing: { prompt: "0.000001", completion: "n/a" } },
            { id: "free", pricing: { prompt: "0", completion: "0" } },
          ],
        }),
    });
    const infos = await listModelInfos({ baseUrl: `http://localhost:${server.port}/v1`, apiKey: "" });
    expect(infos.find((info) => info.id === "router/auto")?.pricing).toBeUndefined();
    expect(infos.find((info) => info.id === "half-priced")?.pricing).toEqual({ promptPerToken: 0.000001 });
    expect(infos.find((info) => info.id === "free")?.pricing).toEqual({ promptPerToken: 0, completionPerToken: 0 });
  });

  test("a model's listing is asked for once per provider, and again after a failure", async () => {
    let requests = 0;
    let up = false;
    server = Bun.serve({
      port: 0,
      fetch: () => {
        requests++;
        return up ? Response.json({ data: [{ id: "m", name: "Em" }] }) : new Response("down", { status: 500 });
      },
    });
    const fields = { baseUrl: `http://localhost:${server.port}/v1`, model: "m" };
    expect(await modelInfoFor(fields)).toBeUndefined();
    expect(requests).toBe(1);
    up = true;
    const [first, second] = await Promise.all([modelInfoFor(fields), modelInfoFor(fields)]);
    expect([first?.name, second?.name]).toEqual(["Em", "Em"]);
    expect((await modelInfoFor(fields))?.name).toBe("Em");
    expect(requests).toBe(2);
    // One it doesn't list may have been added since.
    expect(await modelInfoFor({ ...fields, model: "new" })).toBeUndefined();
    await modelInfoFor(fields);
    expect(requests).toBe(3);
  });

  test("a connection check that times out also ends its request", async () => {
    let aborted = false;
    server = Bun.serve({
      port: 0,
      fetch: (req) =>
        new Promise<Response>((resolve) => {
          req.signal.addEventListener("abort", () => {
            aborted = true;
            resolve(new Response(null, { status: 499 }));
          });
        }),
    });
    const verdict = await checkProvider(
      { baseUrl: `http://localhost:${server.port}/v1`, apiKeyEnv: "", model: "m" },
      { timeoutMs: 50 },
    );
    expect(verdict).toBe("No reply after 0.05 seconds. Check the base URL.");
    await Bun.sleep(50);
    expect(aborted).toBe(true);
  });

  test("a listing that never comes, or stalls half way, gives up", async () => {
    let stall = false;
    server = Bun.serve({
      port: 0,
      fetch: () =>
        stall
          ? new Response(new ReadableStream({ start: (controller) => controller.enqueue(encoder.encode('{"data":[')) }))
          : new Promise<Response>(() => {}),
    });
    const list = () => listModelInfos({ baseUrl: `http://localhost:${server!.port}/v1`, apiKey: "", timeoutMs: 50 });
    await expect(list()).rejects.toThrow("The provider didn't list its models within 0.05 seconds");
    stall = true;
    await expect(list()).rejects.toThrow("didn't list its models");
  });

  test("listModelInfos throws a readable error on non-2xx", async () => {
    const baseUrl = await startServer("models-error");
    await expect(listModelInfos({ baseUrl, apiKey: "k" })).rejects.toThrow(/401/);
  });

  test("listModelInfos reads name, context length, and pricing when present", async () => {
    const baseUrl = await startServer("models");
    const infos = await listModelInfos({ baseUrl, apiKey: "k" });
    expect(infos).toEqual([
      { id: "gpt-4o" },
      {
        id: "gpt-4o-mini",
        name: "GPT-4o Mini",
        contextLength: 128000,
        pricing: { promptPerToken: 0.00000015, completionPerToken: 0.0000006 },
      },
    ]);
  });

  test("yields a usage event parsed from the final SSE chunk", async () => {
    const baseUrl = await startServer("usage");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const events: ChatEvent[] = [];
    for await (const event of provider.streamChat([{ role: "user", content: "hi" }])) events.push(event);

    expect(events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta)).toEqual(["Hi"]);
    const usageEvent = events.find((e) => e.type === "usage");
    expect(usageEvent).toMatchObject({
      type: "usage",
      usage: { promptTokens: 42, completionTokens: 8, totalTokens: 50 },
    });
  });

  test("yields a usage event from the non-streaming JSON fallback", async () => {
    const baseUrl = await startServer("json-usage");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const events: ChatEvent[] = [];
    for await (const event of provider.streamChat([{ role: "user", content: "hi" }])) events.push(event);

    const usageEvent = events.find((e) => e.type === "usage");
    expect(usageEvent).toMatchObject({
      type: "usage",
      usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
    });
  });
});

describe("reasoning effort", () => {
  const hi: ChatMessage[] = [{ role: "user", content: "hi" }];

  async function drain(events: AsyncIterable<ChatEvent>): Promise<void> {
    for await (const _ of events) {
      // Only the request matters here.
    }
  }

  test("is left out of the request unless one is set, so the provider's default stands", async () => {
    const baseUrl = await startServer("stream");
    await drain(createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" }).streamChat(hi));
    expect(lastRequest).not.toHaveProperty("reasoning_effort");
    expect(lastRequest).not.toHaveProperty("reasoning");
    // Effort is not a sampling setting: nothing else is changed to stand in for it.
    expect(lastRequest).not.toHaveProperty("temperature");
  });

  test("is sent as OpenAI's reasoning_effort", async () => {
    const baseUrl = await startServer("stream");
    await drain(createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" }).streamChat(hi, { reasoningEffort: "high" }));
    expect(lastRequest?.reasoning_effort).toBe("high");
    expect(lastRequest).not.toHaveProperty("temperature");
  });

  test("OpenRouter takes it nested under reasoning; everyone else at the top", () => {
    expect(reasoningEffortFields("https://openrouter.ai/api/v1", "low")).toEqual({ reasoning: { effort: "low" } });
    expect(reasoningEffortFields("https://api.openai.com/v1", "low")).toEqual({ reasoning_effort: "low" });
    expect(reasoningEffortFields("http://localhost:11434/v1", "medium")).toEqual({ reasoning_effort: "medium" });
    // A lookalike host is not OpenRouter.
    expect(reasoningEffortFields("https://notopenrouter.ai/v1", "high")).toEqual({ reasoning_effort: "high" });
  });

  test("a rejected request says effort is set and how to turn it off", async () => {
    const baseUrl = await startServer("bad-request");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const failure = drain(provider.streamChat(hi, { reasoningEffort: "medium" }));
    await expect(failure).rejects.toThrow(/reasoning_effort.*Reasoning effort is set to medium.*\/effort/);
  });

  test("a rejected request without effort gets no effort hint", async () => {
    const baseUrl = await startServer("bad-request");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const error = await drain(provider.streamChat(hi)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect((error as Error).message).not.toContain("/effort");
  });

  test("a 400 about something else is not blamed on effort", async () => {
    const baseUrl = await startServer("too-long");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const error = await drain(provider.streamChat(hi, { reasoningEffort: "high" })).catch((e: unknown) => e);
    expect((error as Error).message).toContain("maximum context length");
    expect((error as Error).message).not.toContain("/effort");
  });

  test("a refusal sent inside a 200 reply gets the hint too, keeping its status", async () => {
    const refusal = { error: { code: 400, message: "Reasoning is not supported for this model" }, choices: [] };
    server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(`data: ${JSON.stringify(refusal)}\n\n`, { headers: { "content-type": "text/event-stream" } }),
    });
    const provider = createOpenAIProvider({ baseUrl: `http://localhost:${server.port}/v1`, model: "m", apiKey: "k" });
    const error = await drain(provider.streamChat(hi, { reasoningEffort: "low" })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect((error as ProviderHttpError).status).toBe(400);
    expect((error as Error).message).toMatch(/not supported.*Reasoning effort is set to low.*\/effort/);
  });

  test("an auth failure is not blamed on effort", async () => {
    const baseUrl = await startServer("error");
    const provider = createOpenAIProvider({ baseUrl, model: "m", apiKey: "k" });
    const error = await drain(provider.streamChat(hi, { reasoningEffort: "high" })).catch((e: unknown) => e);
    expect((error as Error).message).not.toContain("/effort");
  });

  test("the connection check sends the effort chats send", async () => {
    const baseUrl = await startServer("stream");
    const fields = { baseUrl, apiKeyEnv: "", model: "m" };
    expect(await checkProvider(fields, { reasoningEffort: "low" })).toBeNull();
    expect(lastRequest?.reasoning_effort).toBe("low");

    await checkProvider(fields);
    expect(lastRequest).not.toHaveProperty("reasoning_effort");
  });
});

describe("imperfect replies", () => {
  /** Serve `body` as the whole chat reply and collect its events, and the error it ended with. */
  async function reply(body: string, type = "text/event-stream"): Promise<{ events: ChatEvent[]; error: unknown }> {
    server = Bun.serve({ port: 0, fetch: () => new Response(body, { headers: { "content-type": type } }) });
    const provider = createOpenAIProvider({ baseUrl: `http://localhost:${server.port}/v1`, model: "m", apiKey: "k" });
    const events: ChatEvent[] = [];
    try {
      for await (const event of provider.streamChat([{ role: "user", content: "hi" }])) events.push(event);
    } catch (error) {
      return { events, error };
    }
    return { events, error: null };
  }
  const sse = (...payloads: unknown[]): string => payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join("");
  const text = (content: string) => ({ choices: [{ delta: { content } }] });
  const calls = (...tool_calls: unknown[]) => ({ choices: [{ delta: { tool_calls } }] });

  test("why a reply ended is passed on, streamed or whole, once", async () => {
    const chunk = (finish_reason: string | null, content = "") => ({ choices: [{ delta: { content }, finish_reason }] });
    const finish: ChatEvent = { type: "finish", reason: "length" };
    expect((await reply(sse(chunk(null, "Act"), chunk("length")))).events).toEqual([{ type: "text", delta: "Act" }, finish]);
    server?.stop(true);
    const whole = { choices: [{ message: { content: "Act" }, finish_reason: "length" }] };
    expect((await reply(JSON.stringify(whole), "application/json")).events).toEqual([{ type: "text", delta: "Act" }, finish]);
  });

  test("messages left without a reply go out with the next one, and stay apart in the conversation", async () => {
    let sent: ChatMessage[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        sent = ((await request.json()) as { messages: ChatMessage[] }).messages;
        return Response.json({ choices: [{ message: { content: "ok" } }] });
      },
    });
    const conversation: ChatMessage[] = [
      { role: "system", content: "rules" },
      { role: "user", content: "a story" },
      { role: "user", content: "no, a map" },
      { role: "assistant", content: "Here." },
      { role: "user", content: "thanks" },
    ];
    const before = structuredClone(conversation);
    try {
      const provider = createOpenAIProvider({ baseUrl: `http://localhost:${server.port}`, apiKey: "", model: "m" });
      for await (const _ of provider.streamChat(conversation)) void _;
    } finally {
      server.stop(true);
    }
    expect(sent.map((m) => `${m.role}: ${m.content}`)).toEqual(["system: rules", "user: a story\n\nno, a map", "assistant: Here.", "user: thanks"]);
    expect(conversation).toEqual(before);
  });

  test("empty replies in an old conversation, and how a reply ended, are never sent", async () => {
    let sent: ChatMessage[] = [];
    server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        sent = ((await request.json()) as { messages: ChatMessage[] }).messages;
        return new Response(sse(text("ok")), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const provider = createOpenAIProvider({ baseUrl: `http://localhost:${server.port}/v1`, model: "m", apiKey: "k" });
    const call: ChatMessage = { role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: "t", arguments: "" } }] };
    const result: ChatMessage = { role: "tool", tool_call_id: "c", content: "" };
    for await (const _ of provider.streamChat([
      { role: "user", content: "one" },
      { role: "assistant", content: " " },
      { role: "assistant", content: "Act one: the", cutOff: "length" },
      call,
      result,
    ]));
    expect(sent).toEqual([{ role: "user", content: "one" }, { role: "assistant", content: "Act one: the" }, call, result]);
  });
  const indexes = (events: ChatEvent[]): number[] =>
    events.flatMap((event) => (event.type === "tool_call" ? [event.toolCall.index] : []));

  test("an error sent mid-stream ends the reply with that error", async () => {
    const { events, error } = await reply(sse(text("Once"), { error: { code: 429, message: "slow down" }, choices: [] }));
    expect(events).toEqual([{ type: "text", delta: "Once" }]);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect((error as ProviderHttpError).status).toBe(429);
    expect((error as Error).message).toContain("slow down");
  });

  test("an error without an HTTP status is still an error, and a null one isn't", async () => {
    const failed = await reply(sse({ error: "overloaded" }));
    expect((failed.error as Error).message).toContain("overloaded");
    server?.stop();
    expect((await reply(sse({ ...text("fine"), error: null }))).error).toBeNull();
  });

  test("an error in a 200 JSON reply is an error", async () => {
    const { error } = await reply(JSON.stringify({ error: { message: "no credits", code: 402 } }), "application/json");
    expect((error as ProviderHttpError).status).toBe(402);
  });

  test("the last event counts without a blank line after it", async () => {
    const { events } = await reply(`${sse(text("Hel"))}data: ${JSON.stringify(text("lo"))}\n`);
    expect(events.map((event) => (event.type === "text" ? event.delta : ""))).toEqual(["Hel", "lo"]);
  });

  test("calls without an index are kept apart by id, across chunks and within one", async () => {
    const a = { id: "a", function: { name: "one", arguments: "{}" } };
    const b = { id: "b", function: { name: "two", arguments: "{" } };
    expect(indexes((await reply(sse(calls(a, b), calls({ function: { arguments: "}" } })))).events)).toEqual([0, 1, 1]);
    server?.stop();
    expect(indexes((await reply(sse(calls(a), calls(b), calls(a)))).events)).toEqual([0, 1, 0]);
  });

  test("calls with neither index nor id are kept apart by name", async () => {
    const call = (name: string) => ({ function: { name, arguments: "{}" } });
    expect(indexes((await reply(sse(calls(call("one"), call("one"))))).events)).toEqual([0, 1]);
  });
});

describe("reasoning", () => {
  let requests: { messages?: Record<string, unknown>[] }[] = [];

  /** Serve `body` as every chat reply, keeping each request, and collect one reply's events. */
  async function reply(
    body: string,
    type = "text/event-stream",
    messages: ChatMessage[] = [{ role: "user", content: "hi" }],
  ): Promise<ChatEvent[]> {
    requests = [];
    server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        requests.push((await request.json()) as (typeof requests)[number]);
        return new Response(body, { headers: { "content-type": type } });
      },
    });
    const provider = createOpenAIProvider({ baseUrl: `http://localhost:${server.port}/v1`, model: "m", apiKey: "k" });
    const events: ChatEvent[] = [];
    for await (const event of provider.streamChat(messages)) events.push(event);
    return events;
  }
  const sse = (...deltas: unknown[]): string =>
    deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join("") + "data: [DONE]\n\n";

  test("streamed `reasoning_content` (DeepSeek) and `reasoning` (OpenRouter, vLLM, Ollama) both arrive as reasoning", async () => {
    expect(await reply(sse({ reasoning_content: "Hmm. " }, { reasoning_content: "Yes." }, { content: "Hi" }))).toEqual([
      { type: "reasoning", delta: "Hmm. " },
      { type: "reasoning", delta: "Yes." },
      { type: "text", delta: "Hi" },
    ]);
    server?.stop();
    expect(await reply(sse({ reasoning: "Think" }, { content: "Hi" }))).toEqual([
      { type: "reasoning", delta: "Think" },
      { type: "text", delta: "Hi" },
    ]);
  });

  test("a chunk carrying both fields counts once, and an object or null has no text to show", async () => {
    expect(
      await reply(
        sse(
          { reasoning_content: "once", reasoning: "once" },
          { reasoning: { encrypted_content: "xyz" } },
          { reasoning_content: null, reasoning: null, content: "Hi" },
        ),
      ),
    ).toEqual([
      { type: "reasoning", delta: "once" },
      { type: "text", delta: "Hi" },
    ]);
  });

  test("a non-streaming reply's reasoning comes before its text", async () => {
    const body = JSON.stringify({ choices: [{ message: { reasoning_content: "Because.", content: "Answer" } }] });
    expect(await reply(body, "application/json")).toEqual([
      { type: "reasoning", delta: "Because." },
      { type: "text", delta: "Answer" },
    ]);
  });

  test("reasoning is never sent back to the provider", async () => {
    await reply(sse({ content: "ok" }), "text/event-stream", [
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello", reasoning: "They said hi." },
      { role: "user", content: "again" },
    ]);
    expect(requests[0]?.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: "again" },
    ]);
  });
});
