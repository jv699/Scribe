/**
 * API keys on the web: held **in this tab's memory only** (owner's decision,
 * PLAN-WEB.md spike 3). Nothing here writes a key to localStorage,
 * sessionStorage, IndexedDB, a cookie, the URL, the Space, or a log; a reload
 * or a new tab starts with no keys and the user connects again.
 *
 * Settings hold a key's *reference* in `apiKeyEnv`, as the terminal app holds
 * an env var name: on the web the reference is one of the refs below, and
 * `webKeySource` is what core's `keyFor` reads through.
 *
 * Each key is held with the address it is for, and given out for no other. The
 * settings can change under this tab (another device saved a provider, whose
 * key is also "pasted"), and a key must not follow them to a provider it
 * wasn't given to.
 */
import { useSyncExternalStore } from "react";
import { setKeySource, type KeySource } from "@scribe/core/platform/keys.ts";

/** The key "Sign in with OpenRouter" obtained. */
export const OPENROUTER_KEY_REF = "openrouter";
/** The key typed into the "another provider" form. */
export const PASTED_KEY_REF = "pasted";

/** Every reference the web app's settings may hold. */
export const KEY_REFS: readonly string[] = [OPENROUTER_KEY_REF, PASTED_KEY_REF];

interface HeldKey {
  key: string;
  /** The provider's address, as `address` writes it. */
  baseUrl: string;
}

/** A base URL as the key store compares them: core sends to the same place with or without the last slash. */
function address(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

const keys = new Map<string, HeldKey>();
const listeners = new Set<() => void>();
/** Bumped on every change, so `useSyncExternalStore` sees a new snapshot. */
let version = 0;

function changed(): void {
  version++;
  for (const listener of [...listeners]) listener();
}

/** Hold `key` under `ref`, for requests to `baseUrl` only, for the rest of this tab's life. */
export function setKey(ref: string, key: string, baseUrl: string): void {
  const held = keys.get(ref);
  if (held?.key === key && held.baseUrl === address(baseUrl)) return;
  keys.set(ref, { key, baseUrl: address(baseUrl) });
  changed();
}

export function forgetKey(ref: string): void {
  if (keys.delete(ref)) changed();
}

/** Forget every key this tab holds: when its account signs out, the next one mustn't spend them. */
export function forgetAllKeys(): void {
  if (keys.size === 0) return;
  keys.clear();
  changed();
}

/** Whether this tab holds a key under `ref`, whichever address it is for. */
export function hasKey(ref: string): boolean {
  return keys.has(ref);
}

/** Called after every change; returns the unsubscribe function. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A number that changes whenever a key is set or forgotten (the store's snapshot). */
export function keysVersion(): number {
  return version;
}

/** Re-render when a key is set or forgotten; returns `keysVersion()`. */
export function useKeys(): number {
  return useSyncExternalStore(subscribe, keysVersion);
}

/** Core's `KeySource` over the in-memory keys. */
export const webKeySource: KeySource = {
  get: (ref, baseUrl) => {
    const held = keys.get(ref);
    return held && baseUrl !== undefined && held.baseUrl === address(baseUrl) ? held.key : undefined;
  },
};

/** What the "another provider" form's key field holds. */
export interface KeyField {
  key: string;
  /** The address beside it when the key was entered; "" when there was none yet. */
  baseUrl: string;
}

/**
 * The key field once the address beside it is `baseUrl`. A key entered for
 * another address is taken out, as the form lists models and saves with
 * whatever the field holds; the key this tab holds for the new one goes in.
 */
export function keyFieldFor(field: KeyField, baseUrl: string): KeyField {
  if (field.key !== "" && (field.baseUrl === "" || address(field.baseUrl) === address(baseUrl))) return field;
  return { key: webKeySource.get(PASTED_KEY_REF, baseUrl) ?? "", baseUrl };
}

/** The key field once its key has gone to `baseUrl`: one typed before there was an address is for that one from here on. */
export function keyFieldUsedAt(field: KeyField, baseUrl: string): KeyField {
  return field.key !== "" && field.baseUrl === "" ? { ...field, baseUrl } : field;
}

/** Make core read keys from this tab's memory. Call once at startup, before anything builds a provider. */
export function installWebKeySource(): void {
  setKeySource(webKeySource);
}
