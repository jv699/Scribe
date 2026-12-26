import { afterAll, afterEach, expect, test } from "bun:test";
import { checkProvider } from "@scribe/core/provider/check.ts";
import { forgetAllKeys, installWebKeySource, OPENROUTER_KEY_REF, PASTED_KEY_REF, setKey } from "../src/model/keys.ts";
import { setProviderAdvice, providerAdvice } from "@scribe/core/platform/advice.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import { followModel, installWebAdvice, webChatModel } from "../src/model/provider.ts";
import { AccountSettings, updateWebSettings, WEB_DEFAULTS } from "../src/model/settings.ts";

/** Words for the terminal app only: the web has no Settings screen and no environment. */
const TERMINAL_WORDS = /settings|environment|export/i;

const before = providerAdvice();
installWebKeySource();
installWebAdvice();
afterAll(() => setProviderAdvice(before));
afterEach(forgetAllKeys);

async function failure(baseUrl: string, apiKeyEnv?: string): Promise<string> {
  const { provider } = webChatModel({ ...WEB_DEFAULTS, baseUrl, model: "m", ...(apiKeyEnv ? { apiKeyEnv } : {}) });
  try {
    for await (const _ of provider.streamChat([{ role: "user", content: "hi" }])) break;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the request was meant to fail");
}

test("a refused key says what to do on the Model page, for each kind of key", async () => {
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: { message: "Key expired" } }, { status: 401 }) });
  const baseUrl = `${server.url}v1`;
  setKey(OPENROUTER_KEY_REF, "k1", baseUrl);
  setKey(PASTED_KEY_REF, "k2", baseUrl);

  const messages = [await failure(baseUrl, OPENROUTER_KEY_REF), await failure(baseUrl, PASTED_KEY_REF), await failure(baseUrl)];
  expect(messages[0]).toMatch(/connect OpenRouter again.*Key expired/);
  expect(messages[1]).toContain("Enter it again");
  expect(messages[2]).toContain("no API key is set");
  for (const message of messages) {
    expect(message).toContain("Model page");
    expect(message).not.toMatch(TERMINAL_WORDS);
  }

  // Test connection says the same as a chat.
  expect(await checkProvider({ baseUrl, model: "m", apiKeyEnv: OPENROUTER_KEY_REF })).toBe(messages[0]!);
});

test("a 403 isn't blamed on the key: a flagged message gets one too", async () => {
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: { message: "Your input was flagged" } }, { status: 403 }) });
  const baseUrl = `${server.url}v1`;
  setKey(OPENROUTER_KEY_REF, "k1", baseUrl);
  setKey(PASTED_KEY_REF, "k2", baseUrl);
  for (const ref of [OPENROUTER_KEY_REF, PASTED_KEY_REF, undefined]) {
    const message = await failure(baseUrl, ref);
    expect(message).toMatch(/refused this request.*Only if that is about the API key.*Model page.*Your input was flagged/);
    expect(message).not.toMatch(/expired|no API key is set/);
    expect(message).not.toMatch(TERMINAL_WORDS);
  }
});

test("an unreachable provider points at the Model page too", async () => {
  // Port 1 is reserved and never listening.
  const message = await failure("http://127.0.0.1:1/v1");
  expect(message).toMatch(/Couldn't reach http:\/\/127\.0\.0\.1:1\/v1\..*Model page/);
  expect(message).not.toMatch(TERMINAL_WORDS);
});

test("neither a chat nor a connection test sends a key to an address it wasn't given for", async () => {
  const sent: (string | null)[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      sent.push(request.headers.get("authorization"));
      return Response.json({ error: { message: "no" } }, { status: 401 });
    },
  });
  const baseUrl = `${server.url}v1`;
  setKey(PASTED_KEY_REF, "x-key", "https://x.example/v1");
  await failure(baseUrl, PASTED_KEY_REF);
  await checkProvider({ baseUrl, model: "m", apiKeyEnv: PASTED_KEY_REF });
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.join()).not.toContain("x-key");

  setKey(PASTED_KEY_REF, "own-key", baseUrl);
  await failure(baseUrl, PASTED_KEY_REF);
  expect(sent.at(-1)).toBe("Bearer own-key");
});

test("model info is asked of the chosen provider only, and of nobody before one is chosen", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return Response.json({ data: [{ id: "m", name: "Mine" }] });
  }) as unknown as typeof fetch;
  try {
    expect(await webChatModel(WEB_DEFAULTS).modelInfo).toBeUndefined();
    expect(await webChatModel({ ...WEB_DEFAULTS, model: "m" }).modelInfo).toBeUndefined();
    expect(asked).toEqual([]);
    expect(await webChatModel({ ...WEB_DEFAULTS, baseUrl: "https://mine.example/v1", model: "m" }).modelInfo).toMatchObject({ name: "Mine" });
    expect(asked).toEqual(["https://mine.example/v1/models"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a chat names no model until one is chosen, and then the one it is using", () => {
  expect(webChatModel(WEB_DEFAULTS).model).toBeUndefined();
  expect(webChatModel({ ...WEB_DEFAULTS, model: "m" }).model).toBeUndefined();
  // A listing nobody answers: only the name is of interest here.
  const chosen = webChatModel({ ...WEB_DEFAULTS, baseUrl: "http://127.0.0.1:1/v1", model: " m " });
  expect(chosen.model).toBe("m");
});

test("an open chat moves to the model the settings come to name, and only then", async () => {
  const workspace = makeMemoryWorkspace();
  await updateWebSettings(workspace, { baseUrl: "http://127.0.0.1:1/v1", model: "first" });
  const settings = await AccountSettings.open(workspace);
  const models: (string | undefined)[] = [];
  const stop = followModel({ setModel: ({ model }) => void models.push(model) }, settings);
  await settings.update({ reasoningEffort: "high" });
  expect(models).toEqual([]);

  // Another device chooses a model; a save here picks it up.
  await updateWebSettings(workspace, { model: "second" });
  await settings.update({ reasoningEffort: "low" });
  expect(models).toEqual(["second"]);

  stop();
  await settings.update({ model: "third" });
  expect(models).toEqual(["second"]);
});
