/**
 * API keys on the web: held **in this tab's memory only** (owner's decision,
 * PLAN-WEB.md spike 3). Nothing here writes a key to localStorage,
 * sessionStorage, IndexedDB, a cookie, the URL, the Space, or a log; a reload
 * or a new tab starts with no keys and the user connects again.
 *
 * Settings hold a key's *reference* in `apiKeyEnv`, as the terminal app holds
 * an env var name: on the web the reference is one of the refs below, and
 * `webKeySource` is what core's `keyFor` reads through.
 */
import { useSyncExternalStore } from "react";
import { setKeySource, type KeySource } from "@scribe/core/platform/keys.ts";

/** The key "Sign in with OpenRouter" obtained. */
export const OPENROUTER_KEY_REF = "openrouter";
/** The key typed into the "another provider" form. */
export const PASTED_KEY_REF = "pasted";

/** Every reference the web app's settings may hold. */
export const KEY_REFS: readonly string[] = [OPENROUTER_KEY_REF, PASTED_KEY_REF];

const keys = new Map<string, string>();
const listeners = new Set<() => void>();
/** Bumped on every change, so `useSyncExternalStore` sees a new snapshot. */
let version = 0;

function changed(): void {
  version++;
  for (const listener of [...listeners]) listener();
}

/** Hold `key` under `ref` for the rest of this tab's life. */
export function setKey(ref: string, key: string): void {
  if (keys.get(ref) === key) return;
  keys.set(ref, key);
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
  get: (ref) => keys.get(ref),
};

/** Make core read keys from this tab's memory. Call once at startup, before anything builds a provider. */
export function installWebKeySource(): void {
  setKeySource(webKeySource);
}
