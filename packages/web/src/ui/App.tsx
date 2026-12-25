import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BrowserOAuthClient, OAuthSession } from "@atproto/oauth-client-browser";
import { errorMessage } from "@scribe/core/format.ts";
import { errorFields, log, logContent, since } from "@scribe/core/platform/logger.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import { accountHandle, isSessionError, makeOAuthClient, makeSignOuts, resumeSession, type SignOuts } from "../auth.ts";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import { CHAT_ENDED, LEAVE_ENDED, staysAfterSignInEnds, type LeaveCheck } from "../chat/leave.ts";
import { forgetAllKeys, hasKey, OPENROUTER_KEY_REF, useKeys } from "../model/keys.ts";
import { completeOpenRouterConnect, type OpenRouterConnectResult } from "../model/openrouter.ts";
import { loadWebSettings, providerProblem, updateWebSettings, type WebSettingsPatch } from "../model/settings.ts";
import { DELETED, DELETE_UNKNOWN } from "../data/delete.ts";
import type { Scene } from "../scene.ts";
import { forgetAccount, openWorkspace, type OpenedSpace } from "../storage.ts";
import { CampaignView } from "./CampaignView.tsx";
import { DraftingTable } from "./DraftingTable.tsx";
import { Campaigns } from "./Campaigns.tsx";
import { ModelSettings } from "./ModelSettings.tsx";
import { SceneView } from "./SceneView.tsx";
import { Shell } from "./Shell.tsx";
import { SignIn } from "./SignIn.tsx";
import { Sources } from "./Sources.tsx";
import { Sprite } from "./Sprite.tsx";
import { YourData } from "./YourData.tsx";

type State =
  | { kind: "starting" }
  /** Sign-in itself couldn't be set up (e.g. the client metadata didn't load): nothing to sign in with. */
  | { kind: "unavailable"; message: string }
  | { kind: "signed-out"; notice?: string; done?: string }
  | { kind: "opening"; session: OAuthSession }
  /** `ended`: the sign-in is over, and the page stays up only for its unsaved text to be copied. */
  | { kind: "ready"; session: OAuthSession; handle: string | null; space: OpenedSpace; settings: Settings; ended?: boolean }
  | { kind: "failed"; session: OAuthSession; handle: string | null; message: string };

/** The landscape behind signing in: a seed whose moon stays clear of the wordmark. */
const GATE: Scene = { seed: "gate-6", place: "camp", sky: "ember" };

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
  const signOuts = useRef<SignOuts | null>(null);
  /** Set while everything is being deleted: the page stays put, so how it went is always seen. */
  const deleting = useRef(false);
  const [busyDeleting, setBusyDeleting] = useState(false);
  const [view, setViewState] = useState<View>({ kind: "campaigns" });
  /** How the OpenRouter connect this page came back from went, until it has been shown. */
  const [connect, setConnect] = useState<OpenRouterConnectResult>({ kind: "none" });
  /** Go somewhere; leaving the Model screen retires the connect result it showed. */
  const setView = useCallback((next: View) => {
    if (next.kind !== "model") setConnect({ kind: "none" });
    log("app.view", { view: next.kind });
    setViewState(next);
  }, []);
  // The sidebar is in reach however far down a page is scrolled: the next one still starts at its top.
  useLayoutEffect(() => {
    // Braces: newer browsers return a promise here, which React would take for the effect's cleanup.
    window.scrollTo(0, 0);
  }, [view]);
  /** The open chat, so leaving it mid-turn asks first. */
  const chatRef = useRef<ChatController | null>(null);
  /** Set by the open page: what to ask before leaving it (a turn in flight, unsaved edits, an unsaved conversation). */
  const leaveRef = useRef<LeaveCheck | null>(null);
  /** An account's session is over: back to signing in, unless the page holds text to copy first. */
  const sessionEnded = useCallback((did: string, signedOut: boolean) => {
    void forgetAccount(did);
    if (current.current?.did !== did) return;
    // The keys were this account's to spend: whoever signs in next starts without them.
    forgetAllKeys();
    const stays = staysAfterSignInEnds(leaveRef.current, signedOut || leaving.current);
    log("auth.session-ended", { signedOut: signedOut || leaving.current, stays });
    if (stays) {
      // Now, not once this renders: a turn whose save just failed would go on to send what is queued.
      chatRef.current?.end(CHAT_ENDED);
      setState((now) => (now.kind === "ready" ? { ...now, ended: true } : now));
      return;
    }
    chatRef.current?.dispose();
    current.current = null;
    const notice = leaving.current ? undefined : deleting.current ? DELETE_UNKNOWN : signedOut ? undefined : SESSION_LOST;
    setState({ kind: "signed-out", ...(notice !== undefined && { notice }) });
  }, []);
  // Whether a chat can run depends on which keys this tab holds.
  useKeys();

  const open = useCallback(async (session: OAuthSession) => {
    current.current = session;
    setState({ kind: "opening", session });
    const handle = accountHandle(session);
    const started = performance.now();
    try {
      const space = await openWorkspace(session);
      const { settings } = await loadWebSettings(space.workspace);
      if (current.current !== session) return;
      setState({ kind: "ready", session, handle: await handle, space, settings });
      log("space.opened", { ms: since(started) });
    } catch (error) {
      log("space.open-failed", { ms: since(started), sessionGone: isSessionError(error), ...errorFields(error) });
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
        log("openrouter.connect", { outcome: connected.kind, ...(logContent() && connected.kind === "failed" && { error: connected.message }) });
        setConnect(connected);
        setView({ kind: "model" });
      }
      let oauth: BrowserOAuthClient;
      try {
        signOuts.current = makeSignOuts((did) => sessionEnded(did, true));
        oauth = await makeOAuthClient((did) => sessionEnded(did, false));
      } catch (error) {
        log("auth.unavailable", errorFields(error));
        setState({ kind: "unavailable", message: `Sign-in isn't available right now: ${errorMessage(error)}` });
        return;
      }
      setClient(oauth);
      try {
        const session = await resumeSession(oauth);
        log("auth.resumed", { signedIn: session !== null });
        if (session) await open(session);
        else setState({ kind: "signed-out" });
      } catch (error) {
        log("auth.resume-failed", errorFields(error));
        setState({ kind: "signed-out", notice: `Sign-in didn't finish: ${errorMessage(error)}` });
      }
    })();
  }, [open, sessionEnded]);

  const ended = state.kind === "ready" && state.ended === true;

  /** Run `go` once the user agrees to everything the open page says leaving it would lose. */
  const guard = (go: () => void) => {
    for (const question of leaveRef.current?.questions() ?? []) if (!window.confirm(question)) return;
    go();
  };

  /** A sidebar destination: nothing to do (or ask) for the page already shown. */
  const goTo = (next: View) => {
    if (next.kind === view.kind) return;
    guard(() => setView(next));
  };

  // Closing or reloading the tab loses the same things: the browser asks, in its own words.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      const page = leaveRef.current;
      if (deleting.current || (page && (page.questions().length > 0 || (ended && page.unsaved())))) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [ended]);

  /** Off the page that stayed up after the sign-in ended. */
  const signInAgain = () => {
    if (leaveRef.current?.unsaved() && !window.confirm(LEAVE_ENDED)) return;
    current.current = null;
    setState({ kind: "signed-out" });
  };

  const leave = async (session: OAuthSession, done?: string) => {
    leaving.current = true;
    // Stop the chat while the session can still save what its turn did.
    await chatRef.current?.stop();
    forgetAllKeys();
    // Before the session goes: the other tabs also hear that it ended, and mustn't take it for an expiry.
    signOuts.current?.announce(session.did);
    try {
      // Deletes the local session even when revoking it on the server fails.
      await session.signOut();
      log("auth.signed-out", { revoked: true });
    } catch (error) {
      log("auth.signed-out", { revoked: false, ...errorFields(error) });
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

  if (session) {
    return (
      <Shell
        account={handle ? `@${handle}` : session.did}
        place={state.kind === "ready" ? view.kind : null}
        disabled={busyDeleting || ended}
        onGo={(to) => goTo({ kind: to })}
        onSignOut={() => guard(() => void leave(session))}
      >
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
        {ended && (
          <div className="panel sign-in-ended" role="alert">
            <p>
              <strong>Your sign-in expired or was revoked.</strong> What isn't saved on this page can't be saved now. Copy
              what you want to keep, then sign in again.
            </p>
            <div className="buttons">
              <button type="button" onClick={signInAgain}>
                Sign in again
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
      </Shell>
    );
  }

  return (
    <div className="gate">
      {/* Not while starting: someone already signed in would see it flash past. */}
      {state.kind !== "starting" && <SceneView scene={GATE} width={240} height={150} className="backdrop-scene" />}
      <header>
        <Sprite name="wordmark" scale={3} label="Scribe" className="large" />
      </header>
      <main>
        {state.kind === "starting" && <p className="muted">Loading…</p>}
        {state.kind === "unavailable" && (
          <div>
            <p className="error">{state.message}</p>
            <div className="buttons">
              <button type="button" onClick={() => location.reload()}>
                Reload
              </button>
            </div>
          </div>
        )}
        {state.kind === "signed-out" && client && <SignIn client={client} notice={state.notice} done={state.done} />}
      </main>
      <footer>
        <a href="/privacy" target="_blank" rel="noreferrer">
          Privacy
        </a>
      </footer>
    </div>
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
        ended={state.ended === true}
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
        ended={state.ended === true}
        onOpenModel={() => guard(() => setView({ kind: "model" }))}
        onBack={() => setView({ kind: "campaigns" })}
      />
    );
  }
  return <Campaigns space={space} leaveRef={leaveRef} onOpen={(campaign) => setView({ kind: "campaign", campaign })} />;
}
