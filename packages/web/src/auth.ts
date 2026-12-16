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
  buildAtprotoLoopbackClientMetadata,
  type OAuthSession,
} from "@atproto/oauth-client-browser";
import { OAUTH_SCOPE } from "./platform/nsid.ts";

/** Resolves handles to accounts; any handle works, not only bsky.social ones. */
const HANDLE_RESOLVER = "https://bsky.social";
/** The handle last signed in with, so a restored session can show it. Not a secret. */
const HANDLE_KEY = "scribe.handle";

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

export async function makeOAuthClient(onSessionLost: () => void): Promise<BrowserOAuthClient> {
  const onSessionDeleted = () => onSessionLost();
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
  return BrowserOAuthClient.load({
    clientId: `${location.origin}/client-metadata.json`,
    handleResolver: HANDLE_RESOLVER,
    onSessionDeleted,
  });
}

export interface StartedSession {
  session: OAuthSession;
  handle: string | null;
}

/** Finish a sign-in that just came back from the authorization server, or restore the last one. */
export async function resumeSession(client: BrowserOAuthClient): Promise<StartedSession | null> {
  const result = await client.init();
  if (!result) return null;
  return { session: result.session, handle: localStorage.getItem(HANDLE_KEY) };
}

/** Leave for the account's authorization page. Resolves only if the browser stays (it normally doesn't). */
export async function signIn(client: BrowserOAuthClient, handle: string): Promise<void> {
  const trimmed = handle.trim().replace(/^@/, "");
  localStorage.setItem(HANDLE_KEY, trimmed);
  await client.signIn(trimmed, { scope: OAUTH_SCOPE });
}

export async function signOut(session: OAuthSession): Promise<void> {
  localStorage.removeItem(HANDLE_KEY);
  await session.signOut();
}
