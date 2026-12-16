import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserOAuthClient, OAuthSession } from "@atproto/oauth-client-browser";
import { errorMessage } from "@scribe/core/format.ts";
import { makeOAuthClient, resumeSession, signOut } from "../auth.ts";
import { openWorkspace, type OpenedSpace } from "../storage.ts";
import { Campaigns } from "./Campaigns.tsx";
import { SignIn } from "./SignIn.tsx";

type State =
  | { kind: "starting" }
  | { kind: "signed-out"; notice?: string }
  | { kind: "opening"; session: OAuthSession; handle: string | null }
  | { kind: "ready"; session: OAuthSession; handle: string | null; space: OpenedSpace }
  | { kind: "failed"; message: string; session?: OAuthSession };

export function App() {
  const [state, setState] = useState<State>({ kind: "starting" });
  const [client, setClient] = useState<BrowserOAuthClient | null>(null);
  const started = useRef(false);

  const open = useCallback(async (session: OAuthSession, handle: string | null) => {
    setState({ kind: "opening", session, handle });
    try {
      const space = await openWorkspace(session);
      setState({ kind: "ready", session, handle, space });
    } catch (error) {
      setState({ kind: "failed", message: `Couldn't open your Scribe space: ${errorMessage(error)}`, session });
    }
  }, []);

  useEffect(() => {
    // Strict mode runs effects twice in development; the callback must only be processed once.
    if (started.current) return;
    started.current = true;
    void (async () => {
      try {
        const oauth = await makeOAuthClient(() =>
          setState({ kind: "signed-out", notice: "Your sign-in expired or was revoked. Sign in again to continue." }),
        );
        setClient(oauth);
        const resumed = await resumeSession(oauth);
        if (resumed) await open(resumed.session, resumed.handle);
        else setState({ kind: "signed-out" });
      } catch (error) {
        setState({ kind: "signed-out", notice: `Sign-in didn't finish: ${errorMessage(error)}` });
      }
    })();
  }, [open]);

  const leave = async (session: OAuthSession) => {
    try {
      if (state.kind === "ready") await state.space.forget();
      await signOut(session);
    } finally {
      setState({ kind: "signed-out" });
    }
  };

  const session = state.kind === "opening" || state.kind === "ready" ? state.session : state.kind === "failed" ? state.session : undefined;
  const handle = state.kind === "opening" || state.kind === "ready" ? state.handle : null;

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
        {state.kind === "signed-out" && client && <SignIn client={client} notice={state.notice} />}
        {state.kind === "opening" && <p className="muted">Opening your Scribe space…</p>}
        {state.kind === "failed" && (
          <div className="panel">
            <p className="error">{state.message}</p>
            <div className="buttons">
              {state.session && (
                <button type="button" onClick={() => void open(state.session!, handle)}>
                  Try again
                </button>
              )}
            </div>
          </div>
        )}
        {state.kind === "ready" && <Campaigns space={state.space} />}
      </main>
    </>
  );
}
