import { afterEach, describe, expect, test } from "bun:test";
import { forgetKey, hasKey, OPENROUTER_KEY_REF, webKeySource } from "../src/model/keys.ts";
import {
  authUrl,
  codeChallenge,
  completeOpenRouterConnect,
  disconnectOpenRouter,
  OPENROUTER_BASE_URL,
  PENDING_CONNECT_ITEM,
  startOpenRouterConnect,
  type OpenRouterDeps,
} from "../src/model/openrouter.ts";

const ORIGIN = "http://127.0.0.1:8101";
const KEY = "sk-or-v1-the-real-key";

interface FakeBrowser {
  deps: OpenRouterDeps;
  stored: Map<string, string>;
  /** Every value ever written to session storage. */
  writes: string[];
  requests: { url: string; init: RequestInit }[];
  assigned: string[];
  href(): string;
}

function fakeBrowser(
  href: string,
  reply: (url: string, init: RequestInit) => Promise<Response> = async () => Response.json({ key: KEY, user_id: "user_1" }),
): FakeBrowser {
  let current = new URL(href);
  const stored = new Map<string, string>();
  const writes: string[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const assigned: string[] = [];
  const deps: OpenRouterDeps = {
    fetch: async (url, init) => {
      requests.push({ url, init });
      return reply(url, init);
    },
    location: {
      get origin() {
        return current.origin;
      },
      get href() {
        return current.href;
      },
      get search() {
        return current.search;
      },
      assign: (url) => assigned.push(url),
    },
    history: {
      state: { kept: true },
      replaceState: (_data, _unused, url) => {
        current = new URL(url, current);
      },
    },
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => {
        writes.push(value);
        stored.set(key, value);
      },
      removeItem: (key) => void stored.delete(key),
    },
    crypto: globalThis.crypto,
  };
  return { deps, stored, writes, requests, assigned, href: () => current.href };
}

/** Start a connect in `browser`, then land on the callback with `query` (state defaults to ours). */
async function startThenReturn(browser: FakeBrowser, query: (state: string) => string): Promise<{ state: string; verifier: string }> {
  await startOpenRouterConnect(browser.deps);
  const pending = JSON.parse(browser.stored.get(PENDING_CONNECT_ITEM)!) as { state: string; verifier: string };
  browser.deps.history.replaceState(null, "", `${ORIGIN}/${query(pending.state)}`);
  return pending;
}

afterEach(() => forgetKey(OPENROUTER_KEY_REF));

describe("starting the OpenRouter connect", () => {
  test("goes to OpenRouter's auth page with an S256 challenge, our callback, and a stored state", async () => {
    const browser = fakeBrowser(`${ORIGIN}/`);
    await startOpenRouterConnect(browser.deps);
    expect(browser.assigned).toHaveLength(1);
    const url = new URL(browser.assigned[0]!);
    expect(`${url.origin}${url.pathname}`).toBe("https://openrouter.ai/auth");
    expect(url.searchParams.get("callback_url")).toBe(`${ORIGIN}/`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("key_label")).toBe("Scribe");
    expect(url.searchParams.get("expiration")).toBe("1-day");
    expect(url.searchParams.has("limit")).toBe(false);

    const pending = JSON.parse(browser.stored.get(PENDING_CONNECT_ITEM)!) as { state: string; verifier: string };
    expect(url.searchParams.get("state")).toBe(pending.state);
    expect(url.searchParams.get("code_challenge")).toBe(await codeChallenge(pending.verifier, globalThis.crypto));
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(authUrl(ORIGIN, "c", "s")).toContain("code_challenge=c");
  });

  test("the challenge is RFC 7636's S256 transform", async () => {
    // The example in RFC 7636, appendix B.
    expect(await codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", globalThis.crypto)).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});

describe("finishing the OpenRouter connect", () => {
  test("a page that isn't a callback has nothing to do", async () => {
    const browser = fakeBrowser(`${ORIGIN}/campaigns#frag`);
    expect(await completeOpenRouterConnect(browser.deps)).toEqual({ kind: "none" });
    expect(browser.requests).toHaveLength(0);
    expect(browser.href()).toBe(`${ORIGIN}/campaigns#frag`);
  });

  test("exchanges the code, holds the key in memory, and cleans up", async () => {
    const browser = fakeBrowser(`${ORIGIN}/`);
    const pending = await startThenReturn(browser, (state) => `?code=the-code&state=${state}&keep=1#atproto`);

    expect(await completeOpenRouterConnect(browser.deps)).toEqual({ kind: "connected" });
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(true);
    expect(webKeySource.get(OPENROUTER_KEY_REF, OPENROUTER_BASE_URL)).toBe(KEY);

    expect(browser.requests).toHaveLength(1);
    const { url, init } = browser.requests[0]!;
    expect(url).toBe("https://openrouter.ai/api/v1/auth/keys");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ code: "the-code", code_verifier: pending.verifier, code_challenge_method: "S256" });

    expect(browser.href()).toBe(`${ORIGIN}/?keep=1#atproto`);
    expect(browser.stored.has(PENDING_CONNECT_ITEM)).toBe(false);
    expect(browser.writes.some((value) => value.includes(KEY))).toBe(false);

    // Handled once: running it again (a second mount, say) finds nothing.
    expect(await completeOpenRouterConnect(browser.deps)).toEqual({ kind: "none" });
  });

  test("a code with someone else's state isn't ours, and is left alone", async () => {
    const browser = fakeBrowser(`${ORIGIN}/`);
    await startThenReturn(browser, () => `?code=other&state=not-ours`);
    expect(await completeOpenRouterConnect(browser.deps)).toEqual({ kind: "none" });
    expect(browser.requests).toHaveLength(0);
    expect(browser.href()).toBe(`${ORIGIN}/?code=other&state=not-ours`);
    expect(browser.stored.has(PENDING_CONNECT_ITEM)).toBe(true);
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(false);
  });

  test("a code with no attempt stored isn't ours either", async () => {
    const browser = fakeBrowser(`${ORIGIN}/?code=c&state=s`);
    expect(await completeOpenRouterConnect(browser.deps)).toEqual({ kind: "none" });
    expect(browser.href()).toBe(`${ORIGIN}/?code=c&state=s`);
  });

  test("a refused exchange quotes OpenRouter's message, never the code, and still cleans up", async () => {
    const browser = fakeBrowser(`${ORIGIN}/`, async () =>
      Response.json({ error: { code: 400, message: "Invalid code the-code or verifier" } }, { status: 400 }),
    );
    await startThenReturn(browser, (state) => `?code=the-code&state=${state}`);
    const result = await completeOpenRouterConnect(browser.deps);
    expect(result.kind).toBe("failed");
    const message = result.kind === "failed" ? result.message : "";
    expect(message).toContain("(400)");
    expect(message).toContain("Invalid code");
    expect(message).not.toContain("the-code");
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(false);
    expect(browser.href()).toBe(`${ORIGIN}/`);
    expect(browser.stored.has(PENDING_CONNECT_ITEM)).toBe(false);
  });

  test("an unreachable OpenRouter fails readably and still cleans up", async () => {
    const browser = fakeBrowser(`${ORIGIN}/`, async () => {
      throw new TypeError("Failed to fetch");
    });
    await startThenReturn(browser, (state) => `?code=c1&state=${state}`);
    expect(await completeOpenRouterConnect(browser.deps)).toEqual({
      kind: "failed",
      message: "Couldn't reach OpenRouter to finish connecting: Failed to fetch",
    });
    expect(browser.href()).toBe(`${ORIGIN}/`);
    expect(browser.stored.has(PENDING_CONNECT_ITEM)).toBe(false);
  });

  test("a reply without a key is a failure", async () => {
    const browser = fakeBrowser(`${ORIGIN}/`, async () => Response.json({ user_id: "u" }));
    await startThenReturn(browser, (state) => `?code=c&state=${state}`);
    const result = await completeOpenRouterConnect(browser.deps);
    expect(result.kind).toBe("failed");
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(false);
  });

  test("our state with no code (approval not given) fails without a request", async () => {
    const browser = fakeBrowser(`${ORIGIN}/`);
    await startThenReturn(browser, (state) => `?state=${state}&error=access_denied`);
    expect(await completeOpenRouterConnect(browser.deps)).toEqual({ kind: "failed", message: "OpenRouter didn't connect: access_denied" });
    expect(browser.requests).toHaveLength(0);
    expect(browser.href()).toBe(`${ORIGIN}/`);
  });

  test("disconnecting forgets the key", async () => {
    const browser = fakeBrowser(`${ORIGIN}/`);
    await startThenReturn(browser, (state) => `?code=c&state=${state}`);
    await completeOpenRouterConnect(browser.deps);
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(true);
    disconnectOpenRouter();
    expect(hasKey(OPENROUTER_KEY_REF)).toBe(false);
  });
});
