import { afterEach, describe, expect, test } from "bun:test";
import { setKeySource } from "@scribe/core/platform/keys.ts";
import { resolveProvider } from "@scribe/core/provider/openai.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import { forgetKey, OPENROUTER_KEY_REF, PASTED_KEY_REF, setKey, webKeySource } from "../src/model/keys.ts";
import { OPENROUTER_BASE_URL } from "../src/model/openrouter.ts";
import {
  loadWebSettings,
  providerProblem,
  providerReady,
  updateWebSettings,
  WEB_DEFAULTS,
  WEB_SETTINGS_FILE,
} from "../src/model/settings.ts";

afterEach(() => {
  forgetKey(OPENROUTER_KEY_REF);
  forgetKey(PASTED_KEY_REF);
  setKeySource({ get: () => undefined });
});

const savedFile = async (workspace: ReturnType<typeof makeMemoryWorkspace>) =>
  JSON.parse((await workspace.config.readText(WEB_SETTINGS_FILE))!.text) as Record<string, unknown>;

describe("web settings", () => {
  test("no file means the defaults, with placeholder folders and no ~", async () => {
    const workspace = makeMemoryWorkspace();
    const { settings, version } = await loadWebSettings(workspace);
    expect(settings).toEqual(WEB_DEFAULTS);
    expect(version).toBeNull();
    expect(JSON.stringify(settings)).not.toContain("~");
  });

  test("round trip: what's saved is what loads, and only web keys are written", async () => {
    const workspace = makeMemoryWorkspace();
    const saved = await updateWebSettings(workspace, {
      baseUrl: OPENROUTER_BASE_URL,
      model: "anthropic/claude-sonnet-4",
      apiKeyEnv: OPENROUTER_KEY_REF,
      reasoningEffort: "high",
      showThinkingCampaign: false,
    });
    expect((await loadWebSettings(workspace)).settings).toEqual(saved);
    expect(await savedFile(workspace)).toEqual({
      baseUrl: OPENROUTER_BASE_URL,
      model: "anthropic/claude-sonnet-4",
      apiKeyEnv: "openrouter",
      reasoningEffort: "high",
      showThinkingCampaign: false,
    });
  });

  test("undefined in a patch removes the key; absent keys are kept", async () => {
    const workspace = makeMemoryWorkspace();
    await updateWebSettings(workspace, { baseUrl: "http://127.0.0.1:11434/v1", model: "llama3", apiKeyEnv: PASTED_KEY_REF });
    const next = await updateWebSettings(workspace, { apiKeyEnv: undefined });
    expect(next.apiKeyEnv).toBeUndefined();
    expect(next.model).toBe("llama3");
    expect(await savedFile(workspace)).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "llama3" });
  });

  test("a hand-broken file reads as the defaults, and the next save replaces it", async () => {
    const workspace = makeMemoryWorkspace();
    await workspace.config.writeText(WEB_SETTINGS_FILE, "{ not json");
    expect((await loadWebSettings(workspace)).settings).toEqual(WEB_DEFAULTS);
    await updateWebSettings(workspace, { model: "m" });
    expect(await savedFile(workspace)).toEqual({ model: "m" });
  });

  test("ill-typed values, foreign keys, and a key-reference that isn't ours are ignored", async () => {
    const workspace = makeMemoryWorkspace();
    await workspace.config.writeText(
      WEB_SETTINGS_FILE,
      JSON.stringify({ model: 3, apiKeyEnv: "sk-or-v1-pasted-by-hand", campaignsDir: "/elsewhere", reasoningEffort: "max", baseUrl: "https://x/v1" }),
    );
    expect((await loadWebSettings(workspace)).settings).toEqual({ ...WEB_DEFAULTS, baseUrl: "https://x/v1" });
  });

  test("a patch can't put a key where a key reference goes", async () => {
    const workspace = makeMemoryWorkspace();
    await expect(updateWebSettings(workspace, { apiKeyEnv: "sk-or-v1-abc" })).rejects.toThrow("key reference");
    expect(await workspace.config.readText(WEB_SETTINGS_FILE)).toBeNull();
  });

  test("two concurrent updates of different settings both land", async () => {
    const workspace = makeMemoryWorkspace();
    await Promise.all([updateWebSettings(workspace, { model: "a" }), updateWebSettings(workspace, { reasoningEffort: "low" })]);
    expect(await savedFile(workspace)).toEqual({ model: "a", reasoningEffort: "low" });

    await Promise.all([
      updateWebSettings(workspace, { showThinkingOneshot: false }),
      updateWebSettings(workspace, { baseUrl: "https://b/v1" }),
    ]);
    expect(await savedFile(workspace)).toEqual({ model: "a", reasoningEffort: "low", showThinkingOneshot: false, baseUrl: "https://b/v1" });
  });

  test("the key itself never reaches the saved file", async () => {
    const workspace = makeMemoryWorkspace();
    setKeySource(webKeySource);
    setKey(OPENROUTER_KEY_REF, "sk-or-v1-secret-openrouter", OPENROUTER_BASE_URL);
    setKey(PASTED_KEY_REF, "sk-secret-pasted", "https://other/v1");
    await updateWebSettings(workspace, { baseUrl: OPENROUTER_BASE_URL, model: "m", apiKeyEnv: OPENROUTER_KEY_REF });
    await updateWebSettings(workspace, { baseUrl: "https://other/v1", apiKeyEnv: PASTED_KEY_REF });
    const text = (await workspace.config.readText(WEB_SETTINGS_FILE))!.text;
    expect(text).not.toContain("secret");
    expect(text).toContain('"pasted"');
  });
});

describe("whether a chat can run", () => {
  test("needs a base URL and a model", () => {
    expect(providerProblem(WEB_DEFAULTS)).toBe("Choose a model first.");
    expect(providerReady({ ...WEB_DEFAULTS, baseUrl: "http://127.0.0.1:11434/v1", model: "llama3" })).toBe(true);
    expect(providerProblem({ ...WEB_DEFAULTS, baseUrl: "127.0.0.1:11434", model: "llama3" })).toContain("http");
  });

  test("needs the referenced key in memory, and says which", () => {
    setKeySource(webKeySource);
    const openrouter = { ...WEB_DEFAULTS, baseUrl: OPENROUTER_BASE_URL, model: "m", apiKeyEnv: OPENROUTER_KEY_REF };
    expect(providerProblem(openrouter)).toContain("Connect OpenRouter");
    setKey(OPENROUTER_KEY_REF, "k", OPENROUTER_BASE_URL);
    expect(providerReady(openrouter)).toBe(true);

    const pasted = { ...WEB_DEFAULTS, baseUrl: "https://other/v1", model: "m", apiKeyEnv: PASTED_KEY_REF };
    expect(providerProblem(pasted)).toContain("Enter the API key again");
    setKey(PASTED_KEY_REF, "k2", "https://other/v1");
    expect(providerReady(pasted)).toBe(true);
  });

  test("a key held for another provider isn't this one's: another device may have changed it", async () => {
    setKeySource(webKeySource);
    const workspace = makeMemoryWorkspace();
    const X = { baseUrl: "https://x.example/v1", model: "x-model", apiKeyEnv: PASTED_KEY_REF };
    setKey(PASTED_KEY_REF, "x-key", X.baseUrl);
    expect(providerReady(await updateWebSettings(workspace, X))).toBe(true);

    // The other device's save, then a change made here that merges with it.
    await updateWebSettings(workspace, { ...X, baseUrl: "https://y.example/v1", model: "y-model" });
    const merged = await updateWebSettings(workspace, { reasoningEffort: "high" });
    expect(providerProblem(merged)).toBe("Enter the API key for y.example: the one in this tab is for another provider.");
    expect(resolveProvider(merged)).toMatchObject({ baseUrl: "https://y.example/v1", apiKey: "" });
  });
});
