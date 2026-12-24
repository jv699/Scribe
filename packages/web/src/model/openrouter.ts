/**
 * "Sign in with OpenRouter": OAuth PKCE (S256) from the browser, which gives
 * this tab a user-controlled OpenRouter API key. The key goes to the
 * in-memory key store (`keys.ts`) and nowhere else. The code verifier and
 * state are not keys: they sit in sessionStorage only for the length of the
 * redirect, and are deleted once the callback is handled.
 *
 * Flow: `startOpenRouterConnect()` leaves for OpenRouter's approval page, which
 * comes back to `<origin>/?code=…&state=…`; `completeOpenRouterConnect()`, run
 * at startup, exchanges the code for the key.
 */
import { errorMessage } from "@scribe/core/format.ts";
import { forgetKey, OPENROUTER_KEY_REF, setKey } from "./keys.ts";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const AUTH_URL = "https://openrouter.ai/auth";
const KEYS_URL = `${OPENROUTER_BASE_URL}/auth/keys`;

/** The sessionStorage item holding `{ verifier, state }` during the redirect. */
export const PENDING_CONNECT_ITEM = "scribe:openrouter-connect";
/** How long the code exchange may take before startup gives up on it. */
export const EXCHANGE_TIMEOUT_MS = 20_000;

/** What the flow needs from the browser; the defaults are the page's own. */
export interface OpenRouterDeps {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  location: { readonly origin: string; readonly href: string; readonly search: string; assign(url: string): void };
  history: { readonly state: unknown; replaceState(data: unknown, unused: string, url: string): void };
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  crypto: { getRandomValues<T extends ArrayBufferView>(array: T): T; readonly subtle: Pick<SubtleCrypto, "digest"> };
}

function browserDeps(): OpenRouterDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    location: window.location,
    history: window.history,
    storage: window.sessionStorage,
    crypto: window.crypto,
  };
}

function withDefaults(deps: Partial<OpenRouterDeps>): OpenRouterDeps {
  const needsBrowser = !deps.fetch || !deps.location || !deps.history || !deps.storage || !deps.crypto;
  return needsBrowser ? { ...browserDeps(), ...deps } : (deps as OpenRouterDeps);
}

interface PendingConnect {
  verifier: string;
  state: string;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(crypto: OpenRouterDeps["crypto"], bytes: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** The S256 code challenge for `verifier`: base64url(SHA-256(verifier)). */
export async function codeChallenge(verifier: string, crypto: OpenRouterDeps["crypto"] = window.crypto): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/** Where OpenRouter sends the user back: the app's root, on whatever origin it runs. */
export function callbackUrl(origin: string): string {
  return `${origin}/`;
}

/** OpenRouter's approval page for this attempt. */
export function authUrl(origin: string, challenge: string, state: string): string {
  const params = new URLSearchParams({
    callback_url: callbackUrl(origin),
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    key_label: "Scribe",
    // Keys live only in a tab's memory, so every reconnect makes a new key;
    // suggesting a one-day expiry keeps them from piling up at OpenRouter.
    // Only a prefill: the user can change it on the approval form.
    expiration: "1-day",
  });
  return `${AUTH_URL}?${params}`;
}

/**
 * Leave for OpenRouter's approval page. Only throws when this browser can't
 * start the flow (sessionStorage or Web Crypto unavailable).
 */
export async function startOpenRouterConnect(deps: Partial<OpenRouterDeps> = {}): Promise<void> {
  const { crypto, storage, location } = withDefaults(deps);
  const pending: PendingConnect = { verifier: randomToken(crypto, 32), state: randomToken(crypto, 16) };
  const challenge = await codeChallenge(pending.verifier, crypto);
  try {
    storage.setItem(PENDING_CONNECT_ITEM, JSON.stringify(pending));
  } catch (error) {
    throw new Error(`This browser won't keep the sign-in state for the redirect: ${errorMessage(error)}`);
  }
  location.assign(authUrl(location.origin, challenge, pending.state));
}

export type OpenRouterConnectResult =
  /** The page wasn't loaded by an OpenRouter callback of ours. */
  | { kind: "none" }
  | { kind: "connected" }
  | { kind: "failed"; message: string };

function readPending(storage: OpenRouterDeps["storage"]): PendingConnect | null {
  let raw: string | null;
  try {
    raw = storage.getItem(PENDING_CONNECT_ITEM);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingConnect> | null;
    if (typeof parsed?.verifier === "string" && typeof parsed.state === "string" && parsed.state !== "") {
      return { verifier: parsed.verifier, state: parsed.state };
    }
  } catch {
    // Not ours, or damaged: treated as no attempt in progress.
  }
  return null;
}

/** The callback's parameters taken out of the address bar, keeping everything else (the fragment included). */
function stripCallback(location: OpenRouterDeps["location"], history: OpenRouterDeps["history"]): void {
  const url = new URL(location.href);
  for (const name of ["code", "state", "error", "error_description"]) url.searchParams.delete(name);
  try {
    history.replaceState(history.state, "", url.toString());
  } catch {
    // Leaving them in the address bar is harmless: the verifier is gone, so the code can't be used again here.
  }
}

/** `text` with the one-time values replaced, so an error that quotes the request can't show them. */
function scrub(text: string, secrets: string[]): string {
  let clean = text;
  for (const secret of secrets) if (secret) clean = clean.split(secret).join("…");
  return clean;
}

async function refusal(response: Response): Promise<string> {
  let detail: string | null = null;
  try {
    const body = (await response.json()) as { error?: { message?: unknown } | string; message?: unknown } | null;
    const error = body?.error;
    const message = typeof error === "string" ? error : (error?.message ?? body?.message);
    if (typeof message === "string" && message.trim() !== "") detail = message.trim();
  } catch {
    // No readable body; the status says enough.
  }
  return `OpenRouter didn't issue a key (${response.status})${detail ? `: ${detail}` : "."}`;
}

/**
 * Finish a connect this tab started, if the page was loaded by its callback:
 * exchange the code for a key and hold it in memory. Whether that works or
 * not, the callback's `code` and `state` leave the address bar and the stored
 * verifier is deleted. A `code` whose `state` isn't the one this tab stored
 * isn't ours, and the address is left exactly as it is.
 *
 * Run at startup, before anything else reads the address (the AT Protocol
 * client keeps its own callback in the fragment, which this leaves alone).
 */
export async function completeOpenRouterConnect(
  deps: Partial<OpenRouterDeps> = {},
  { timeoutMs = EXCHANGE_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<OpenRouterConnectResult> {
  const { fetch, location, history, storage } = withDefaults(deps);
  const params = new URLSearchParams(location.search);
  const state = params.get("state");
  if (!state) return { kind: "none" };
  const pending = readPending(storage);
  if (!pending || pending.state !== state) return { kind: "none" };

  // Ours: whatever happens next, the attempt is over.
  try {
    storage.removeItem(PENDING_CONNECT_ITEM);
  } catch {
    // Unremovable storage is also unreadable later; nothing more to do.
  }
  stripCallback(location, history);

  const code = params.get("code");
  if (!code) {
    const reason = params.get("error_description") ?? params.get("error");
    return { kind: "failed", message: reason ? `OpenRouter didn't connect: ${reason}` : "OpenRouter didn't connect: no key was approved." };
  }

  const secrets = [code, pending.verifier];
  let response: Response;
  try {
    response = await fetch(KEYS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, code_verifier: pending.verifier, code_challenge_method: "S256" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof DOMException && error.name === "TimeoutError" ? `no reply after ${timeoutMs / 1000} seconds` : errorMessage(error);
    return { kind: "failed", message: scrub(`Couldn't reach OpenRouter to finish connecting: ${reason}`, secrets) };
  }
  if (!response.ok) return { kind: "failed", message: scrub(await refusal(response), secrets) };

  let key: unknown;
  try {
    key = ((await response.json()) as { key?: unknown } | null)?.key;
  } catch {
    key = undefined;
  }
  if (typeof key !== "string" || key === "") {
    return { kind: "failed", message: "OpenRouter's reply didn't include a key. Try connecting again." };
  }
  setKey(OPENROUTER_KEY_REF, key, OPENROUTER_BASE_URL);
  return { kind: "connected" };
}

/**
 * Forget the OpenRouter key in this tab. It stays valid at OpenRouter until it
 * expires or is deleted there (openrouter.ai/settings/keys): the browser can't
 * revoke it with the key alone.
 */
export function disconnectOpenRouter(): void {
  forgetKey(OPENROUTER_KEY_REF);
}
