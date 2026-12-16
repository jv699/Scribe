import { describe, expect, test } from "bun:test";
import { keyVarUnsetProblem } from "../src/provider/check.ts";
import { DEFAULT_BASE_URL, DEFAULT_MODEL, resolveProvider } from "../src/provider/openai.ts";
import { tokenPrices, usageCost } from "../src/provider/pricing.ts";
import { dropUnfinishedAssistant, toolCallIds } from "../src/agent/loop.ts";
import type { ChatMessage } from "../src/provider/types.ts";
import { useEnvKeys } from "./helpers/platform.ts";

useEnvKeys();

const VAR = "SCRIBE_TEST_RESOLVE_KEY";

describe("resolveProvider", () => {
  test("blank and missing fields mean the defaults and no key", () => {
    expect(resolveProvider({})).toEqual({ baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL, apiKey: "" });
    expect(resolveProvider({ baseUrl: "  ", model: "", apiKeyEnv: " " })).toEqual({
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
      apiKey: "",
    });
  });

  test("trims the fields and reads the key out of its variable", () => {
    process.env[VAR] = "secret-value";
    try {
      expect(resolveProvider({ baseUrl: " http://localhost:1234/v1 ", model: " llama ", apiKeyEnv: ` ${VAR} ` })).toEqual({
        baseUrl: "http://localhost:1234/v1",
        model: "llama",
        apiKey: "secret-value",
        apiKeyEnv: VAR,
      });
    } finally {
      delete process.env[VAR];
    }
  });

  test("a named variable that isn't set is no key, but keeps its name for the error", () => {
    delete process.env[VAR];
    expect(resolveProvider({ apiKeyEnv: VAR })).toMatchObject({ apiKey: "", apiKeyEnv: VAR });
  });
});

describe("keyVarUnsetProblem", () => {
  test("only a named, unset variable is a problem", () => {
    delete process.env[VAR];
    expect(keyVarUnsetProblem("")).toBeNull();
    expect(keyVarUnsetProblem(VAR)).toContain(`${VAR} is not set`);
    process.env[VAR] = "";
    try {
      expect(keyVarUnsetProblem(` ${VAR} `)).toBeNull();
    } finally {
      delete process.env[VAR];
    }
  });
});

describe("pricing", () => {
  test("a model is priced only when both prices are listed", () => {
    expect(tokenPrices(undefined)).toBeUndefined();
    expect(tokenPrices({ id: "m" })).toBeUndefined();
    expect(tokenPrices({ id: "m", pricing: { promptPerToken: 1 } })).toBeUndefined();
    expect(tokenPrices({ id: "m", pricing: { promptPerToken: 0, completionPerToken: 2 } })).toEqual({
      promptPerToken: 0,
      completionPerToken: 2,
    });
  });

  test("usageCost prices prompt and completion tokens separately", () => {
    const usage = { promptTokens: 1000, completionTokens: 10, totalTokens: 1010 };
    expect(usageCost({ promptPerToken: 0.001, completionPerToken: 0.5 }, usage)).toBeCloseTo(6);
  });
});

describe("conversation helpers", () => {
  const call = (id: string, name: string) => ({ id, type: "function" as const, function: { name, arguments: "{}" } });

  test("toolCallIds finds every call to one tool", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", tool_calls: [call("a", "ask_user"), call("b", "generate_names")] },
      { role: "tool", tool_call_id: "a", content: "x" },
      { role: "assistant", content: "", tool_calls: [call("c", "ask_user")] },
    ];
    expect([...toolCallIds(messages, "ask_user")]).toEqual(["a", "c"]);
    expect(toolCallIds(messages, "draw_map").size).toBe(0);
  });

  test("dropUnfinishedAssistant removes only an empty trailing assistant message", () => {
    const empty: ChatMessage[] = [{ role: "user", content: "hi" }, { role: "assistant", content: "" }];
    dropUnfinishedAssistant(empty);
    expect(empty).toHaveLength(1);

    const answered: ChatMessage[] = [{ role: "assistant", content: "done" }];
    dropUnfinishedAssistant(answered);
    expect(answered).toHaveLength(1);

    const calling: ChatMessage[] = [{ role: "assistant", content: "", tool_calls: [call("a", "ask_user")] }];
    dropUnfinishedAssistant(calling);
    expect(calling).toHaveLength(1);
  });
});
