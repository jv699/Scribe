import { afterEach, describe, expect, test } from "bun:test";
import { keyFor, setKeySource } from "@scribe/core/platform/keys.ts";
import { apiKeyFrom } from "@scribe/core/provider/openai.ts";
import {
  forgetAllKeys,
  forgetKey,
  hasKey,
  installWebKeySource,
  keyFieldFor,
  keyFieldUsedAt,
  keysVersion,
  OPENROUTER_KEY_REF,
  PASTED_KEY_REF,
  setKey,
  subscribe,
  webKeySource,
  type KeyField,
} from "../src/model/keys.ts";
import { OPENROUTER_BASE_URL } from "../src/model/openrouter.ts";

const X = "https://x.example/v1";

afterEach(() => {
  forgetKey(OPENROUTER_KEY_REF);
  forgetKey(PASTED_KEY_REF);
  setKeySource({ get: () => undefined });
});

describe("the in-memory key store", () => {
  test("forgetAllKeys drops every key and tells subscribers once", () => {
    setKey(OPENROUTER_KEY_REF, "or-key", OPENROUTER_BASE_URL);
    setKey(PASTED_KEY_REF, "pasted-key", X);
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
    expect(webKeySource.get(OPENROUTER_KEY_REF, OPENROUTER_BASE_URL)).toBeUndefined();
    setKey(OPENROUTER_KEY_REF, "sk-or-test", OPENROUTER_BASE_URL);
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(true);
    expect(webKeySource.get(OPENROUTER_KEY_REF, OPENROUTER_BASE_URL)).toBe("sk-or-test");
    expect(webKeySource.get(PASTED_KEY_REF, X)).toBeUndefined();
    forgetKey(OPENROUTER_KEY_REF);
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(false);
    expect(webKeySource.get(OPENROUTER_KEY_REF, OPENROUTER_BASE_URL)).toBeUndefined();
  });

  test("tells subscribers about changes, and only real ones", () => {
    let calls = 0;
    const unsubscribe = subscribe(() => calls++);
    const before = keysVersion();
    setKey(PASTED_KEY_REF, "a", X);
    setKey(PASTED_KEY_REF, "a", X);
    forgetKey(PASTED_KEY_REF);
    forgetKey(PASTED_KEY_REF);
    expect(calls).toBe(2);
    expect(keysVersion()).toBe(before + 2);
    unsubscribe();
    setKey(PASTED_KEY_REF, "b", X);
    expect(calls).toBe(2);
  });

  test("gives a key out only for the address it was given for", () => {
    setKey(PASTED_KEY_REF, "x-key", `${X}/`);
    expect(webKeySource.get(PASTED_KEY_REF, X)).toBe("x-key");
    expect(webKeySource.get(PASTED_KEY_REF, ` ${X}// `)).toBe("x-key");
    for (const other of [undefined, "", "https://y.example/v1", "https://x.example/v2", "https://x.example.evil/v1"]) {
      expect(webKeySource.get(PASTED_KEY_REF, other)).toBeUndefined();
    }
    // A key for a new address replaces the old one, the same key included.
    setKey(PASTED_KEY_REF, "x-key", "https://y.example/v1");
    expect(webKeySource.get(PASTED_KEY_REF, X)).toBeUndefined();
    expect(webKeySource.get(PASTED_KEY_REF, "https://y.example/v1")).toBe("x-key");
  });

  test("once installed, core reads keys through it", () => {
    expect(keyFor(OPENROUTER_KEY_REF, OPENROUTER_BASE_URL)).toBeUndefined();
    installWebKeySource();
    setKey(OPENROUTER_KEY_REF, "sk-or-test", OPENROUTER_BASE_URL);
    expect(keyFor(OPENROUTER_KEY_REF, OPENROUTER_BASE_URL)).toBe("sk-or-test");
    expect(apiKeyFrom(OPENROUTER_KEY_REF, OPENROUTER_BASE_URL)).toBe("sk-or-test");
    expect(apiKeyFrom(PASTED_KEY_REF, X)).toBe("");
  });
});

describe("the form's key field, as the address beside it changes", () => {
  const typeAddress = (field: KeyField, address: string) =>
    [...address].reduce((held, _, i) => keyFieldFor(held, address.slice(0, i + 1)), field);

  test("a key typed for one address never stays for another", () => {
    const typed: KeyField = { key: "x-key", baseUrl: X };
    expect(keyFieldFor(typed, `${X}/`).key).toBe("x-key");
    expect(keyFieldFor(typed, "https://y.example/v1").key).toBe("");
    // The first keystroke is enough, and typing the old address back doesn't revive an unsaved key.
    expect(typeAddress(keyFieldFor(typed, `${X}0`), X).key).toBe("");
  });

  test("shows the key this tab holds for an address, and only there", () => {
    setKey(PASTED_KEY_REF, "x-key", X);
    const blank: KeyField = { key: "", baseUrl: "" };
    expect(keyFieldFor(blank, "").key).toBe("");
    expect(typeAddress(blank, X)).toEqual({ key: "x-key", baseUrl: X });
    expect(typeAddress(blank, "https://y.example/v1").key).toBe("");
  });

  test("a key typed before there is an address waits for one, then belongs to it", () => {
    const typed = typeAddress({ key: "new-key", baseUrl: "" }, X);
    expect(typed.key).toBe("new-key");
    const used = keyFieldUsedAt(typed, X);
    expect(keyFieldFor(used, `${X}/`).key).toBe("new-key");
    expect(keyFieldFor(used, "https://y.example/v1").key).toBe("");
    // Using it again somewhere doesn't move a key that already has an address.
    expect(keyFieldUsedAt(used, "https://y.example/v1")).toEqual(used);
  });
});
