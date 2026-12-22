import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserOAuthClient, OAuthSession } from "@atproto/oauth-client-browser";
import { errorMessage } from "@scribe/core/format.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import { accountHandle, isSessionError, makeOAuthClient, resumeSession } from "../auth.ts";
import type { ChatController } from "../chat/controller.ts";
import type { LeaveCheck } from "../chat/leave.ts";
import { forgetAllKeys, hasKey, OPENROUTER_KEY_REF, useKeys } from "../model/keys.ts";
import { completeOpenRouterConnect, type OpenRouterConnectResult } from "../model/openrouter.ts";
import { loadWebSettings, providerProblem, updateWebSettings, type WebSettingsPatch } from "../model/settings.ts";
import { DELETED, DELETE_UNKNOWN } from "../data/delete.ts";
import { forgetAccount, openWorkspace, type OpenedSpace } from "../storage.ts";
import { CampaignView } from "./CampaignView.tsx";
import { DraftingTable } from "./DraftingTable.tsx";
import { Campaigns } from "./Campaigns.tsx";
import { ModelSettings } from "./ModelSettings.tsx";
import { SignIn } from "./SignIn.tsx";
import { Sources } from "./Sources.tsx";
import { YourData } from "./YourData.tsx";

type State =
  | { kind: "starting" }
  /** Sign-in itself couldn't be set up (e.g. the client metadata didn't load): nothing to sign in with. */
  | { kind: "unavailable"; message: string }
  | { kind: "signed-out"; notice?: string; done?: string }
  | { kind: "opening"; session: OAuthSession }
  | { kind: "ready"; session: OAuthSession; handle: string | null; space: OpenedSpace; settings: Settings }
  | { kind: "failed"; session: OAuthSession; handle: string | null; message: string };

const SESSION_LOST = "Your sign-in expired or was revoked. Sign in again to continue.";

/** Where a signed-in user is. */
type View = { kind: "campaigns" } | { kind: "campaign"; campaign: Campaign } | { kind: "oneshot" } | { kind: "sources" } | { kind: "model" } | { kind: "data" };

export function App() {
  const [state, setState] = useState<State>({ kind: "starting" });
  const [client, setClient] = useState<BrowserOAuthClient | null>(null);
  const started = useRef(false);
  /** The session the screen is working with; anything finishing for another one is dropped. */
  const current = useRef<OAuthSession | null>(null);
  /** Set while this tab signs out, so its own sign-out doesn't read as an expired session. */
  const leaving = useRef(false);
  /** Set while everything is being deleted: the page stays put, so how it went is always seen. */
  const deleting = useRef(false);
  const [busyDeleting, setBusyDeleting] = useState(false);
  const [view, setViewState] = useState<View>({ kind: "campaigns" });
  /** How the OpenRouter connect this page came back from went, until it has been shown. */
  const [connect, setConnect] = useState<OpenRouterConnectResult>({ kind: "none" });
  /** Go somewhere; leaving the Model screen retires the connect result it showed. */
  const setView = useCallback((next: View) => {
    if (next.kind !== "model") setConnect({ kind: "none" });
    setViewState(next);
  }, []);
  /** The open chat, so leaving it mid-turn asks first. */
  const chatRef = useRef<ChatController | null>(null);
  /** Set by the open page: what to ask before leaving it (a turn in flight, unsaved edits, an unsaved conversation). */
  const leaveRef = useRef<LeaveCheck | null>(null);
  // Whether a chat can run depends on which keys this tab holds.
  useKeys();

  const open = useCallback(async (session: OAuthSession) => {
    current.current = session;
    setState({ kind: "opening", session });
    const handle = accountHandle(session);
    try {
      const space = await openWorkspace(session);
      const { settings } = await loadWebSettings(space.workspace);
      if (current.current !== session) return;
      setState({ kind: "ready", session, handle: await handle, space, settings });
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
      // First: an OpenRouter callback's code is single-use and leaves the address bar here.
      const connected = await completeOpenRouterConnect();
      if (connected.kind !== "none") {
        setConnect(connected);
        setView({ kind: "model" });
      }
      let oauth: BrowserOAuthClient;
      try {
        oauth = await makeOAuthClient((did) => {
          void forgetAccount(did);
          if (current.current?.did !== did) return;
          // The keys were this account's to spend: whoever signs in next starts without them.
          forgetAllKeys();
          chatRef.current?.dispose();
          current.current = null;
          const notice = deleting.current ? DELETE_UNKNOWN : SESSION_LOST;
          setState(leaving.current ? { kind: "signed-out" } : { kind: "signed-out", notice });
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

  /** Run `go` once the user agrees to everything the open page says leaving it would lose. */
  const guard = (go: () => void) => {
    for (const question of leaveRef.current?.() ?? []) if (!window.confirm(question)) return;
    go();
  };

  /** A header button: nothing to do (or ask) for the page already shown. */
  const goTo = (next: View) => {
    if (next.kind === view.kind && next.kind !== "campaign") return;
    guard(() => setView(next));
  };

  // Closing or reloading the tab loses the same things: the browser asks, in its own words.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (deleting.current || (leaveRef.current?.() ?? []).length > 0) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  const leave = async (session: OAuthSession, done?: string) => {
    leaving.current = true;
    // Stop the chat while the session can still save what its turn did.
    await chatRef.current?.stop();
    forgetAllKeys();
    try {
      // Deletes the local session even when revoking it on the server fails.
      await session.signOut();
    } catch {
      // Nothing to add: the session is gone from this browser either way.
    } finally {
      await forgetAccount(session.did);
      current.current = null;
      leaving.current = false;
      setView({ kind: "campaigns" });
      setState({ kind: "signed-out", ...(done !== undefined && { done }) });
    }
  };

  /** Delete the Space, then sign out: there is nothing left to be signed in to. Throws, still signed in, when deleting failed. */
  const deleteEverything = async (session: OAuthSession, space: OpenedSpace) => {
    deleting.current = true;
    setBusyDeleting(true);
    try {
      await space.deleteAll();
      await leave(session, DELETED);
    } finally {
      deleting.current = false;
      setBusyDeleting(false);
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
              {state.kind === "ready" && (
                <>
                  <button type="button" className="ghost" disabled={busyDeleting} onClick={() => goTo({ kind: "campaigns" })}>
                    Campaigns
                  </button>
                  <button type="button" className="ghost" disabled={busyDeleting} onClick={() => goTo({ kind: "oneshot" })}>
                    Drafting Table
                  </button>
                  <button type="button" className="ghost" disabled={busyDeleting} onClick={() => goTo({ kind: "sources" })}>
                    Sources
                  </button>
                  <button type="button" className="ghost" disabled={busyDeleting} onClick={() => goTo({ kind: "model" })}>
                    Model
                  </button>
                  <button type="button" className="ghost" disabled={busyDeleting} onClick={() => goTo({ kind: "data" })}>
                    Your data
                  </button>
                </>
              )}
              <button type="button" className="ghost" disabled={busyDeleting} onClick={() => guard(() => void leave(session))}>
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
        {state.kind === "signed-out" && client && <SignIn client={client} notice={state.notice} done={state.done} />}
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
        {state.kind === "ready" && (
          <Ready
            state={state}
            view={view}
            setView={setView}
            connect={connect}
            chatRef={chatRef}
            leaveRef={leaveRef}
            guard={guard}
            onDelete={() => deleteEverything(state.session, state.space)}
            onSettings={(settings) => setState((now) => (now.kind === "ready" && now.space === state.space ? { ...now, settings } : now))}
          />
        )}
      </main>
      <footer>
        <a href="/privacy" target="_blank" rel="noreferrer">
          Privacy
        </a>
      </footer>
    </>
  );
}

function Ready({
  state,
  view,
  setView,
  connect,
  chatRef,
  leaveRef,
  guard,
  onDelete,
  onSettings,
}: {
  state: Extract<State, { kind: "ready" }>;
  view: View;
  setView: (view: View) => void;
  connect: OpenRouterConnectResult;
  chatRef: { current: ChatController | null };
  leaveRef: { current: LeaveCheck | null };
  /** Run a way out of the page, asking first when something would be lost. */
  guard: (go: () => void) => void;
  /** Delete the Space and sign out. */
  onDelete: () => Promise<void>;
  onSettings: (settings: Settings) => void;
}) {
  const { space, settings } = state;
  const updateSettings = async (patch: WebSettingsPatch) => onSettings(await updateWebSettings(space.workspace, patch));

  if (view.kind === "model") {
    return (
      <>
        {connect.kind === "connected" && hasKey(OPENROUTER_KEY_REF) && (
          <p className="ok">Connected to OpenRouter. The key is kept in this tab only.</p>
        )}
        <ModelSettings
          workspace={space.workspace}
          settings={settings}
          onSaved={onSettings}
          notice={connect.kind === "failed" ? connect.message : undefined}
        />
      </>
    );
  }
  if (view.kind === "campaign") {
    return (
      <CampaignView
        space={space}
        campaign={view.campaign}
        settings={settings}
        updateSettings={updateSettings}
        modelProblem={providerProblem(settings)}
        chatRef={chatRef}
        leaveRef={leaveRef}
        onOpenModel={() => guard(() => setView({ kind: "model" }))}
        onBack={() => setView({ kind: "campaigns" })}
      />
    );
  }
  if (view.kind === "data") {
    return <YourData space={space} account={state.handle ? `@${state.handle}` : state.session.did} onDelete={onDelete} />;
  }
  if (view.kind === "sources") return <Sources space={space} leaveRef={leaveRef} />;
  if (view.kind === "oneshot") {
    return (
      <DraftingTable
        space={space}
        settings={settings}
        updateSettings={updateSettings}
        modelProblem={providerProblem(settings)}
        chatRef={chatRef}
        leaveRef={leaveRef}
        onOpenModel={() => guard(() => setView({ kind: "model" }))}
        onBack={() => setView({ kind: "campaigns" })}
      />
    );
  }
  return <Campaigns space={space} onOpen={(campaign) => setView({ kind: "campaign", campaign })} />;
}
