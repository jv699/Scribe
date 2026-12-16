import { afterEach, describe, expect, test } from "bun:test";
import { keyFor, setKeySource } from "@scribe/core/platform/keys.ts";
import { apiKeyFrom } from "@scribe/core/provider/openai.ts";
import {
  forgetAllKeys,
  forgetKey,
  hasKey,
  installWebKeySource,
  keysVersion,
  OPENROUTER_KEY_REF,
  PASTED_KEY_REF,
  setKey,
  subscribe,
  webKeySource,
} from "../src/model/keys.ts";

afterEach(() => {
  forgetKey(OPENROUTER_KEY_REF);
  forgetKey(PASTED_KEY_REF);
  setKeySource({ get: () => undefined });
});

describe("the in-memory key store", () => {
  test("forgetAllKeys drops every key and tells subscribers once", () => {
    setKey(OPENROUTER_KEY_REF, "or-key");
    setKey(PASTED_KEY_REF, "pasted-key");
    let calls = 0;
    const unsubscribe = subscribe(() => calls++);
    forgetAllKeys();
    forgetAllKeys();
    unsubscribe();
    expect(hasKey(OPENROUTER_KEY_REF) || hasKey(PASTED_KEY_REF)).toBe(false);
    expect(calls).toBe(1);
  });

  test("holds, reports, and forgets keys by reference", () => {
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(false);
    expect(webKeySource.get(OPENROUTER_KEY_REF)).toBeUndefined();
    setKey(OPENROUTER_KEY_REF, "sk-or-test");
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(true);
    expect(webKeySource.get(OPENROUTER_KEY_REF)).toBe("sk-or-test");
    expect(webKeySource.get(PASTED_KEY_REF)).toBeUndefined();
    forgetKey(OPENROUTER_KEY_REF);
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(false);
    expect(webKeySource.get(OPENROUTER_KEY_REF)).toBeUndefined();
  });

  test("tells subscribers about changes, and only real ones", () => {
    let calls = 0;
    const unsubscribe = subscribe(() => calls++);
    const before = keysVersion();
    setKey(PASTED_KEY_REF, "a");
    setKey(PASTED_KEY_REF, "a");
    forgetKey(PASTED_KEY_REF);
    forgetKey(PASTED_KEY_REF);
    expect(calls).toBe(2);
    expect(keysVersion()).toBe(before + 2);
    unsubscribe();
    setKey(PASTED_KEY_REF, "b");
    expect(calls).toBe(2);
  });

  test("once installed, core reads keys through it", () => {
    expect(keyFor(OPENROUTER_KEY_REF)).toBeUndefined();
    installWebKeySource();
    setKey(OPENROUTER_KEY_REF, "sk-or-test");
    expect(keyFor(OPENROUTER_KEY_REF)).toBe("sk-or-test");
    expect(apiKeyFrom(OPENROUTER_KEY_REF)).toBe("sk-or-test");
    expect(apiKeyFrom(PASTED_KEY_REF)).toBe("");
  });
});
