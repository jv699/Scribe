/**
 * AT Protocol sign-in. The browser is the OAuth client: there is no Scribe
 * server, and the session (DPoP-bound tokens) lives in this browser's
 * IndexedDB, managed by `@atproto/oauth-client-browser`.
 *
 * On a loopback address (development) the client has no metadata document:
 * the authorization server builds one from the client id, and sessions last
 * about a day. Anywhere else the client id is `<origin>/client-metadata.json`,
 * which the build writes for the address it is deployed at.
 */
import {
  BrowserOAuthClient,
  TokenInvalidError,
  TokenRefreshError,
  TokenRevokedError,
  buildAtprotoLoopbackClientMetadata,
  type OAuthSession,
} from "@atproto/oauth-client-browser";
import { errorMessage } from "@scribe/core/format.ts";
import { OAUTH_SCOPE } from "./platform/nsid.ts";

/** Resolves handles to accounts; any handle works, not only bsky.social ones. */
const HANDLE_RESOLVER = "https://bsky.social";

export function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

/**
 * The redirect address for a loopback origin. OAuth servers only accept IP
 * loopback redirects, and the client library moves a `localhost` visit to
 * `127.0.0.1` itself, so `localhost` is written as `127.0.0.1` here too.
 */
export function loopbackRedirect(origin: URL): string {
  const host = origin.hostname === "localhost" ? "127.0.0.1" : origin.hostname;
  return `http://${host}${origin.port ? `:${origin.port}` : ""}/`;
}

/**
 * Tells this browser's other tabs that an account signed out. The sign-in
 * library tells them its session ended, but not why: an expired sign-in may
 * leave a page up for its text to be copied, and a sign-out must not.
 */
export interface SignOuts {
  announce(did: string): void;
}

/** Calls `onSignOut` with the account's DID when another tab signs out. */
export function makeSignOuts(onSignOut: (did: string) => void): SignOuts {
  const channel = new BroadcastChannel("scribe:signed-out");
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (typeof data === "string") onSignOut(data);
  };
  return { announce: (did) => channel.postMessage(did) };
}

/**
 * `onSessionLost` gets the account's DID whenever its session ends: expired,
 * revoked, or signed out (in this tab or another one).
 */
export async function makeOAuthClient(onSessionLost: (did: string) => void): Promise<BrowserOAuthClient> {
  const onSessionDeleted = (did: string) => onSessionLost(did);
  if (isLoopback(location.hostname)) {
    return new BrowserOAuthClient({
      handleResolver: HANDLE_RESOLVER,
      clientMetadata: buildAtprotoLoopbackClientMetadata({
        scope: OAUTH_SCOPE,
        redirect_uris: [loopbackRedirect(new URL(location.href))],
      }),
      onSessionDeleted,
    });
  }
  try {
    return await BrowserOAuthClient.load({
      clientId: `${location.origin}/client-metadata.json`,
      handleResolver: HANDLE_RESOLVER,
      onSessionDeleted,
    });
  } catch (error) {
    // Chiefly a preview deploy: it has no metadata of its own, so the page itself comes back.
    throw new Error(`${location.host} isn't set up for sign-in, or its sign-in details didn't load (${errorMessage(error)})`);
  }
}

/** Finish a sign-in that just came back from the authorization server, or restore the last one. */
export async function resumeSession(client: BrowserOAuthClient): Promise<OAuthSession | null> {
  const result = await client.init();
  return result?.session ?? null;
}

/**
 * The handle of the account actually signed in, as its own PDS reports it, or
 * null when it can't say or the handle doesn't check out. Never the handle
 * typed at sign-in: the authorization server lets the user pick another
 * account, so what was typed can name someone else.
 */
export async function accountHandle(session: OAuthSession): Promise<string | null> {
  try {
    const response = await session.fetchHandler(`/xrpc/com.atproto.repo.describeRepo?repo=${encodeURIComponent(session.did)}`);
    if (!response.ok) return null;
    const body = (await response.json()) as { handle?: unknown; handleIsCorrect?: unknown };
    return typeof body.handle === "string" && body.handleIsCorrect === true ? body.handle : null;
  } catch {
    return null;
  }
}

/** Leave for the account's authorization page. Resolves only if the browser stays (it normally doesn't). */
export async function signIn(client: BrowserOAuthClient, handle: string): Promise<void> {
  await client.signIn(handle.trim().replace(/^@/, ""), { scope: OAUTH_SCOPE });
}

/** Whether an error means the session itself is gone, so retrying with it can't help. */
export function isSessionError(error: unknown): boolean {
  return error instanceof TokenRefreshError || error instanceof TokenRevokedError || error instanceof TokenInvalidError;
}
