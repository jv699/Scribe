import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserOAuthClient, OAuthSession } from "@atproto/oauth-client-browser";
import { errorMessage } from "@scribe/core/format.ts";
import { accountHandle, isSessionError, makeOAuthClient, resumeSession } from "../auth.ts";
import { forgetAccount, openWorkspace, type OpenedSpace } from "../storage.ts";
import { Campaigns } from "./Campaigns.tsx";
import { SignIn } from "./SignIn.tsx";

type State =
  | { kind: "starting" }
  /** Sign-in itself couldn't be set up (e.g. the client metadata didn't load): nothing to sign in with. */
  | { kind: "unavailable"; message: string }
  | { kind: "signed-out"; notice?: string }
  | { kind: "opening"; session: OAuthSession }
  | { kind: "ready"; session: OAuthSession; handle: string | null; space: OpenedSpace }
  | { kind: "failed"; session: OAuthSession; handle: string | null; message: string };

const SESSION_LOST = "Your sign-in expired or was revoked. Sign in again to continue.";

export function App() {
  const [state, setState] = useState<State>({ kind: "starting" });
  const [client, setClient] = useState<BrowserOAuthClient | null>(null);
  const started = useRef(false);
  /** The session the screen is working with; anything finishing for another one is dropped. */
  const current = useRef<OAuthSession | null>(null);
  /** Set while this tab signs out, so its own sign-out doesn't read as an expired session. */
  const leaving = useRef(false);

  const open = useCallback(async (session: OAuthSession) => {
    current.current = session;
    setState({ kind: "opening", session });
    const handle = accountHandle(session);
    try {
      const space = await openWorkspace(session);
      if (current.current !== session) return;
      setState({ kind: "ready", session, handle: await handle, space });
    } catch (error) {
      if (current.current !== session) return;
      if (isSessionError(error)) {
        current.current = null;
        setState({ kind: "signed-out", notice: SESSION_LOST });
      } else {
        setState({ kind: "failed", session, handle: await handle, message: `Couldn't open your Scribe space: ${errorMessage(error)}` });
      }
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      let oauth: BrowserOAuthClient;
      try {
        oauth = await makeOAuthClient((did) => {
          void forgetAccount(did);
          if (current.current?.did !== did) return;
          current.current = null;
          setState(leaving.current ? { kind: "signed-out" } : { kind: "signed-out", notice: SESSION_LOST });
        });
      } catch (error) {
        setState({ kind: "unavailable", message: `Sign-in isn't available right now: ${errorMessage(error)}` });
        return;
      }
      setClient(oauth);
      try {
        const session = await resumeSession(oauth);
        if (session) await open(session);
        else setState({ kind: "signed-out" });
      } catch (error) {
        setState({ kind: "signed-out", notice: `Sign-in didn't finish: ${errorMessage(error)}` });
      }
    })();
  }, [open]);

  const leave = async (session: OAuthSession) => {
    leaving.current = true;
    try {
      // Deletes the local session even when revoking it on the server fails.
      await session.signOut();
    } catch {
      // Nothing to add: the session is gone from this browser either way.
    } finally {
      await forgetAccount(session.did);
      current.current = null;
      leaving.current = false;
      setState({ kind: "signed-out" });
    }
  };

  const session = state.kind === "opening" || state.kind === "ready" || state.kind === "failed" ? state.session : undefined;
  const handle = state.kind === "ready" || state.kind === "failed" ? state.handle : null;

  return (
    <>
      <header>
        <span className="brand">SCRIBE</span>
        {session && (
          <>
            <span className="who">{handle ? `@${handle}` : session.did}</span>
            <span className="actions">
              <button type="button" className="ghost" onClick={() => void leave(session)}>
                Sign out
              </button>
            </span>
          </>
        )}
      </header>
      <main>
        {state.kind === "starting" && <p className="muted">Loading…</p>}
        {state.kind === "unavailable" && (
          <div className="panel">
            <p className="error">{state.message}</p>
            <div className="buttons">
              <button type="button" onClick={() => location.reload()}>
                Reload
              </button>
            </div>
          </div>
        )}
        {state.kind === "signed-out" && client && <SignIn client={client} notice={state.notice} />}
        {state.kind === "opening" && <p className="muted">Opening your Scribe space…</p>}
        {state.kind === "failed" && (
          <div className="panel">
            <p className="error">{state.message}</p>
            <div className="buttons">
              <button type="button" onClick={() => void open(state.session)}>
                Try again
              </button>
            </div>
          </div>
        )}
        {state.kind === "ready" && <Campaigns space={state.space} />}
      </main>
    </>
  );
}
