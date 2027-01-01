import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BrowserOAuthClient, OAuthSession } from "@atproto/oauth-client-browser";
import { UnsentText } from "@scribe/core/chat/unsent.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { errorFields, log, logContent, since } from "@scribe/core/platform/logger.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";
import { accountHandle, isSessionError, makeOAuthClient, makeSignOuts, resumeSession, type SignOuts } from "../auth.ts";
import { LEAVE_ENDED, OpenPage } from "../chat/leave.ts";
import { forgetAllKeys, hasKey, OPENROUTER_KEY_REF, useKeys } from "../model/keys.ts";
import { addressId, addressOf, AppHistory, samePage, type Move, type View } from "../navigation.ts";
import { completeOpenRouterConnect, type OpenRouterConnectResult } from "../model/openrouter.ts";
import { AccountSettings, providerProblem } from "../model/settings.ts";
import { DELETED, DELETE_UNKNOWN } from "../data/delete.ts";
import type { Scene } from "../scene.ts";
import { forgetAccount, openWorkspace, type OpenedSpace } from "../storage.ts";
import { agreesTo } from "./chat-shell.tsx";
import { OpenedCampaign } from "./CampaignView.tsx";
import { DraftingTable } from "./DraftingTable.tsx";
import { Campaigns } from "./Campaigns.tsx";
import { Home } from "./Home.tsx";
import { ModelSettings } from "./ModelSettings.tsx";
import { SceneView } from "./SceneView.tsx";
import { Shell } from "./Shell.tsx";
import { SignIn } from "./SignIn.tsx";
import { SourceLink } from "./SourceLink.tsx";
import { Sources } from "./Sources.tsx";
import { Sprite } from "./Sprite.tsx";
import { YourData } from "./YourData.tsx";

type State =
  | { kind: "starting" }
  /** Sign-in itself couldn't be set up (e.g. the client metadata didn't load): nothing to sign in with. */
  | { kind: "unavailable"; message: string }
  | { kind: "signed-out"; notice?: string; done?: string }
  | { kind: "opening"; session: OAuthSession }
  | {
      kind: "ready";
      session: OAuthSession;
      handle: string | null;
      space: OpenedSpace;
      settings: AccountSettings;
      /** Goes with the sign-in: whoever signs in next, maybe on a shared computer, must not find it. */
      unsent: UnsentText;
      /** The campaigns opened so far, by their id in an address: going back to one needn't read it again first. */
      campaigns: Map<string, Campaign>;
      /** The sign-in is over, and the page stays up only for its unsaved text to be copied. */
      ended?: boolean;
    }
  | { kind: "failed"; session: OAuthSession; handle: string | null; message: string };

/** The landscape behind signing in: a seed whose moon stays clear of the wordmark. */
const GATE: Scene = { seed: "gate-6", place: "camp", sky: "ember" };

const SESSION_LOST = "Your sign-in expired or was revoked. Sign in again to continue.";

/** Go somewhere, asking first about what that would lose. `how` is a push unless it says otherwise. */
export type Go = (view: View, how?: Move) => void;

export function App({ fonts }: { /** Settles when a page can be shown in its own lettering (`font.ts`). */ fonts: Promise<void> }) {
  const [state, setState] = useState<State>({ kind: "starting" });
  const [client, setClient] = useState<BrowserOAuthClient | null>(null);
  const started = useRef(false);
  /** The session the screen is working with; anything finishing for another one is dropped. */
  const current = useRef<OAuthSession | null>(null);
  /** Set while this tab signs out, so its own sign-out doesn't read as an expired session. */
  const leaving = useRef(false);
  const signOuts = useRef<SignOuts | null>(null);
  /** Set while everything is being deleted. */
  const deleting = useRef(false);
  /** The page stays put while something on it is being deleted, so how it went is always seen. */
  const [holding, setHolding] = useState(false);
  const hold = async (work: () => Promise<void>) => {
    setHolding(true);
    try {
      await work();
    } finally {
      setHolding(false);
    }
  };
  const [history] = useState(() => new AppHistory(window));
  /** What is shown. The address bar follows it, and leads it on Back and Forward. */
  const [view, setView] = useState<View>(() => history.view());
  /** How the OpenRouter connect this page came back from went, until it has been shown. */
  const [connect, setConnect] = useState<OpenRouterConnectResult>({ kind: "none" });
  /** Until the first move: only a page that comes with the app itself is brought up slowly. */
  const [arriving, setArriving] = useState(true);
  /** Put a view up; leaving the Model screen retires the connect result it showed. */
  const show = useCallback((next: View) => {
    if (next.kind !== "model") setConnect({ kind: "none" });
    log("app.view", { view: next.kind });
    setArriving(false);
    setView(next);
  }, []);
  /** Go somewhere without asking: what there was to lose is gone, or was asked about. */
  const put = useCallback(
    (next: View, how: Move) => {
      if (history.move(next, how)) show(next);
    },
    [history, show],
  );
  // The sidebar is in reach however far down a page is scrolled: the next one still starts at its top.
  useLayoutEffect(() => {
    // Braces: newer browsers return a promise here, which React would take for the effect's cleanup.
    window.scrollTo(0, 0);
  }, [view]);
  /** The page that is open: what leaving it would lose, its chat, and the saves still on their way. */
  const [page] = useState(() => new OpenPage());
  /** An account's session is over: back to signing in, unless the page holds text to copy first. */
  const sessionEnded = useCallback((did: string, signedOut: boolean) => {
    void forgetAccount(did);
    if (current.current?.did !== did) return;
    // The keys were this account's to spend: whoever signs in next starts without them.
    forgetAllKeys();
    const stays = page.sessionEnded(signedOut || leaving.current);
    log("auth.session-ended", { signedOut: signedOut || leaving.current, stays });
    if (stays) {
      setState((now) => (now.kind === "ready" ? { ...now, ended: true } : now));
      return;
    }
    current.current = null;
    const notice = leaving.current ? undefined : deleting.current ? DELETE_UNKNOWN : signedOut ? undefined : SESSION_LOST;
    setState({ kind: "signed-out", ...(notice !== undefined && { notice }) });
  }, [page]);
  // Whether a chat can run depends on which keys this tab holds.
  useKeys();

  const open = useCallback(async (session: OAuthSession) => {
    current.current = session;
    setState({ kind: "opening", session });
    const started = performance.now();
    const opening = (async () => {
      const space = await openWorkspace(session);
      return { space, settings: await AccountSettings.open(space.workspace) };
    })().then(
      (opened) => {
        log("space.opened", { ms: since(started) });
        return { opened };
      },
      (error: unknown) => {
        log("space.open-failed", { ms: since(started), sessionGone: isSessionError(error), ...errorFields(error) });
        return { error };
      },
    );
    const [handle, result] = await Promise.all([accountHandle(session), opening, fonts]);
    // Signed out meanwhile. Nothing may be awaited after this: the user can sign out during any wait.
    if (current.current !== session) return;
    if ("opened" in result) setState({ kind: "ready", session, handle, unsent: new UnsentText(), campaigns: new Map(), ...result.opened });
    else if (isSessionError(result.error)) {
      current.current = null;
      setState({ kind: "signed-out", notice: SESSION_LOST });
    } else {
      setState({ kind: "failed", session, handle, message: `Couldn't open your Scribe space: ${errorMessage(result.error)}` });
    }
  }, [fonts]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      // First: an OpenRouter callback's code is single-use and leaves the address bar here.
      const connected = await completeOpenRouterConnect();
      if (connected.kind !== "none") {
        log("openrouter.connect", { outcome: connected.kind, ...(logContent() && connected.kind === "failed" && { error: connected.message }) });
        setConnect(connected);
        put({ kind: "model" }, "replace");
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
        // Coming back from the sign-in page, the library has just put its own state in this entry.
        history.mark();
        log("auth.resumed", { signedIn: session !== null });
        if (session) await open(session);
        else {
          await fonts;
          setState({ kind: "signed-out" });
        }
      } catch (error) {
        log("auth.resume-failed", errorFields(error));
        setState({ kind: "signed-out", notice: `Sign-in didn't finish: ${errorMessage(error)}` });
      }
    })();
  }, [fonts, history, open, put, sessionEnded]);

  const ended = state.kind === "ready" && state.ended === true;

  /** Run `go` once the user agrees to everything the open page says leaving it would lose. */
  const guard = (go: () => void) => {
    if (agreesTo(page.questions())) go();
  };

  /** Whether the user may go to `next`, and agrees to what that loses. */
  const mayGo = (next: View): boolean => {
    // How a deletion went must be seen, and a page kept up for its text to be copied is left by signing in again.
    if (holding || deleting.current || (ended && !samePage(view, next))) return false;
    return agreesTo(page.questions(next));
  };
  /** Any move in the app; nothing to do (or ask) for the view already shown. */
  const go: Go = (next, how = "push") => {
    if (addressOf(next) === addressOf(view)) return;
    // Closing may be a step back, which `history` asks about itself, once.
    if (how === "close" ? history.closes() || mayGo(next) : mayGo(next)) put(next, how);
  };
  // Back and Forward: the browser has already moved, so a "no" moves it back.
  const mayGoNow = useRef(mayGo);
  mayGoNow.current = mayGo;
  useEffect(() => history.listen((next) => mayGoNow.current(next), show), [history, show]);

  // Closing or reloading the tab loses the same things, and saves on their way: the browser asks, in its own words.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (deleting.current || page.losesOnClose(ended)) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [ended, page]);

  /** Off the page that stayed up after the sign-in ended. */
  const signInAgain = () => {
    if (page.unsaved() && !window.confirm(LEAVE_ENDED)) return;
    current.current = null;
    setState({ kind: "signed-out" });
  };

  const leave = async (session: OAuthSession, done?: string) => {
    leaving.current = true;
    // While the session can still save: what the open chat's turn did, and what the pages before it left on its way.
    await page.finish();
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
      put({ kind: "home" }, "replace");
      setState({ kind: "signed-out", ...(done !== undefined && { done }) });
    }
  };

  /** Delete the Space, then sign out: there is nothing left to be signed in to. Throws, still signed in, when deleting failed. */
  const deleteEverything = (session: OAuthSession, space: OpenedSpace) =>
    hold(async () => {
      deleting.current = true;
      try {
        await space.deleteAll();
        await leave(session, DELETED);
      } finally {
        deleting.current = false;
      }
    });

  // One screen for both, so that starting up is one picture and then the page.
  if (state.kind === "starting" || state.kind === "opening") {
    const session = state.kind === "opening" ? state.session : null;
    return <Loading what={session ? "Opening your Scribe space…" : "Loading…"} onSignOut={session && (() => void leave(session))} />;
  }

  if (state.kind === "ready" || state.kind === "failed") {
    const { session, handle } = state;
    return (
      <Shell
        account={handle ? `@${handle}` : session.did}
        place={state.kind === "ready" ? view.kind : null}
        arriving={arriving}
        disabled={holding || ended}
        onGo={(to) => go({ kind: to })}
        onSignOut={() => guard(() => void leave(session))}
      >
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
            arriving={arriving}
            go={go}
            put={put}
            connect={connect}
            page={page}
            hold={hold}
            onDelete={() => deleteEverything(state.session, state.space)}
          />
        )}
      </Shell>
    );
  }

  return (
    <div className="gate">
      <SceneView scene={GATE} width={240} height={150} className="backdrop-scene" />
      <header>
        <Sprite name="wordmark" scale={3} label="Scribe" className="large" />
      </header>
      <main>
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
        <SourceLink />
      </footer>
    </div>
  );
}

/** Starting up. It is usually over in a moment, so the stylesheet holds back the wordmark, and its words longer: they would flash past. */
function Loading({ what, onSignOut }: { what: string; /** Null before there is an account to sign out of. */ onSignOut: (() => void) | null }) {
  return (
    <div className="gate loading">
      <header>
        <Sprite name="wordmark" scale={3} label="Scribe" className="large" />
      </header>
      <p className="muted late" role="status">
        {what}
      </p>
      {onSignOut && (
        <footer className="late">
          <button type="button" className="ghost" onClick={onSignOut}>
            Sign out
          </button>
        </footer>
      )}
    </div>
  );
}

function Ready({
  state,
  view,
  arriving,
  go,
  put,
  connect,
  page,
  hold,
  onDelete,
}: {
  state: Extract<State, { kind: "ready" }>;
  view: View;
  arriving: boolean;
  go: Go;
  /** Go without asking. */
  put: (view: View, how: Move) => void;
  connect: OpenRouterConnectResult;
  page: OpenPage;
  /** Keep the user on the page while `work` runs. */
  hold: (work: () => Promise<void>) => Promise<void>;
  /** Delete the Space and sign out. */
  onDelete: () => Promise<void>;
}) {
  const { space, settings, unsent, campaigns } = state;
  const modelProblem = providerProblem(useSyncExternalStore(settings.subscribe, settings.get));

  const openCampaign = (campaign: Campaign) => {
    const id = addressId(campaign.dir);
    campaigns.set(id, campaign);
    go({ kind: "campaign", id });
  };
  const openModel = () => go({ kind: "model" });

  if (view.kind === "home") {
    return <Home space={space} arriving={arriving} onOpen={openCampaign} onCreate={() => go({ kind: "campaigns", creating: true })} />;
  }
  if (view.kind === "model") {
    return (
      <>
        {connect.kind === "connected" && hasKey(OPENROUTER_KEY_REF) && (
          <p className="ok">Connected to OpenRouter. The key is kept in this tab only.</p>
        )}
        <ModelSettings
          account={settings}
          page={page}
          notice={connect.kind === "failed" ? connect.message : undefined}
        />
      </>
    );
  }
  if (view.kind === "campaign") {
    return (
      <OpenedCampaign
        key={view.id}
        space={space}
        at={view}
        campaigns={campaigns}
        go={go}
        put={put}
        onHold={hold}
        settings={settings}
        modelProblem={modelProblem}
        page={page}
        unsent={unsent}
        ended={state.ended === true}
        onOpenModel={openModel}
      />
    );
  }
  if (view.kind === "data") {
    return (
      <YourData
        space={space}
        account={state.handle ? `@${state.handle}` : state.session.did}
        page={page}
        onHold={hold}
        onDelete={onDelete}
      />
    );
  }
  if (view.kind === "sources") return <Sources space={space} page={page} />;
  if (view.kind === "oneshot") {
    return (
      <DraftingTable
        space={space}
        at={view}
        go={go}
        settings={settings}
        modelProblem={modelProblem}
        page={page}
        unsent={unsent}
        ended={state.ended === true}
        onOpenModel={openModel}
        onBack={() => go({ kind: "campaigns" })}
      />
    );
  }
  return <Campaigns space={space} page={page} creating={view.creating ?? false} go={go} onOpen={openCampaign} />;
}
