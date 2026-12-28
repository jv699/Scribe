/**
 * One campaign: a page of its own, with its cover, and tabs for its sessions,
 * Characters, Story So Far and settings; and over it, a session's chat, whose
 * title switches sessions and which can have Characters or the story beside it.
 * Which of these shows is the address (`at`), so every move is the app's `go`.
 *
 * The chat opened last stays mounted (hidden) while the campaign's page is
 * shown, so a turn in flight, a pending question, and the prompt's draft
 * survive the visit; only opening another session replaces it.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { sessionChatLog, sessionSetup } from "@scribe/core/chat-setup.ts";
import { campaignCompletions } from "@scribe/core/completions.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { listCampaigns, rereadCampaign, trashCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import { createSession, listSessions, trashSession, type Session } from "@scribe/core/store/sessions.ts";
import { CAMPAIGN_GONE, deleteSessionQuestion, leaveQuestions, moveLoses, PANE_LABELS, refreshProblem, relistOnReload } from "../campaign/panes.ts";
import { rememberCampaign } from "../campaign/recent.ts";
import { sessionDate } from "../campaign/summary.ts";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import { addressId, type BesidePane, type Move, type View } from "../navigation.ts";
import type { OpenedSpace } from "../storage.ts";
import type { Go } from "./App.tsx";
import { CampaignSettingsPane, CharactersPane, StoryPane, type CampaignPaneProps } from "./CampaignPanes.tsx";
import { ChatActivity, useLeaveCheck, useMounted } from "./chat-shell.tsx";
import { DeleteButton } from "./DeleteButton.tsx";
import { useMenu } from "./menu.ts";
import { CoverView } from "./SceneView.tsx";
import { Sprite } from "./Sprite.tsx";
import { ScribeChat, type ChatPageProps } from "./ScribeChat.tsx";
import { Tabs } from "./Tabs.tsx";

type CampaignPlace = Extract<View, { kind: "campaign" }>;

const BESIDE: BesidePane[] = ["characters", "story"];

interface CampaignViewProps extends Omit<ChatPageProps, "onBack"> {
  space: OpenedSpace;
  campaign: Campaign;
  at: CampaignPlace;
  go: Go;
  /** Go without asking: from what was just deleted. */
  put: (view: View, how: Move) => void;
  /** It has been deleted: Back mustn't open it again. */
  onDeleted: () => void;
  /** Keep the user on this page while `work` runs, so how it went is always seen. */
  onHold: (work: () => Promise<void>) => Promise<void>;
}

/** The campaign at an address: one opened before, or looked up, as after a reload. Give it the address's id as its `key`. */
export function OpenedCampaign({ campaigns, ...props }: Omit<CampaignViewProps, "campaign" | "onDeleted"> & { campaigns: Map<string, Campaign> }) {
  const { space, at, put } = props;
  const [campaign, setCampaign] = useState(() => campaigns.get(at.id) ?? null);
  const [error, setError] = useState<string | null>(null);

  const find = useCallback(async () => {
    setError(null);
    try {
      const found = (await listCampaigns(space.workspace.campaigns)).find(({ dir }) => addressId(dir) === at.id);
      if (found) campaigns.set(at.id, found);
      setCampaign(found ?? null);
      return found !== undefined;
    } catch (e) {
      setError(`Couldn't open the campaign: ${errorMessage(e)}`);
      return true;
    }
  }, [space, campaigns, at.id]);

  const mounted = useMounted();
  useEffect(() => {
    // Deleted since, or another account's: the list says what there is.
    if (!campaign) void find().then((there) => !there && mounted.current && put({ kind: "campaigns" }, "replace"));
  }, [campaign, find, mounted, put]);
  useEffect(() => {
    if (campaign) void rememberCampaign(space.workspace, campaign.dir);
  }, [space, campaign]);

  if (campaign) return <CampaignView {...props} campaign={campaign} onDeleted={() => campaigns.delete(at.id)} />;
  if (error === null) {
    return (
      <p className="muted late" role="status">
        Loading…
      </p>
    );
  }
  return (
    <div className="panel">
      <p className="error">{error}</p>
      <div className="buttons">
        <button type="button" onClick={() => void find()}>
          Try again
        </button>
      </div>
    </div>
  );
}

function CampaignView({
  space,
  campaign,
  at,
  go,
  put,
  onDeleted,
  onHold,
  settings,
  modelProblem,
  page,
  unsent,
  ended,
  onOpenModel,
}: CampaignViewProps) {
  const fs = space.workspace.campaigns;
  const [sessions, setSessions] = useState<Session[] | null>(null);
  /** What other devices did is in: until then no conversation opens, since it could be from an old copy. */
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The session being deleted, by number: its chat is closed until that settles. */
  const [deleting, setDeleting] = useState<number | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** The whole campaign is being deleted: its chat is closed, and nothing else in it can be opened or made. */
  const [deletingCampaign, setDeletingCampaign] = useState(false);
  /** The same, for what began before it and goes on during it. */
  const deletingCampaignRef = useRef(false);
  const mounted = useMounted();
  /** The open session's chat once it has loaded, for its activity mark. */
  const [chat, setChat] = useState<ChatController | null>(null);
  // The store renames the campaign object in place; this re-renders what shows it.
  const [, setCampaignVersion] = useState(0);
  const campaignChanged = useCallback(() => setCampaignVersion((version) => version + 1), []);
  const atNow = useRef(at);
  atNow.current = at;

  /** Whether a session's chat is shown, rather than the campaign's page. */
  const inSession = at.session !== undefined;
  const asked = checked ? sessions?.find((session) => session.number === at.session) : undefined;
  /** The session whose chat is mounted: the one shown, or on the campaign's page the last one. */
  const [kept, setKept] = useState<Session | null>(null);
  if (asked && asked !== kept) setKept(asked);
  const open = inSession ? (asked ?? null) : kept;

  /** Set by the shown view while it holds unsaved edits. */
  const dirtyRef = useRef(false);
  const unsaved = (): string | null => (at.pane && dirtyRef.current ? PANE_LABELS[at.pane] : null);
  // The chat counts while it is hidden behind the campaign's page, too.
  useLeaveCheck(page, {
    questions: (next) => {
      const loses = moveLoses(at, next, kept?.number ?? null);
      return leaveQuestions({
        unsaved: loses.pane ? unsaved() : null,
        stopsChat: loses.chat,
        chatBusy: page.chat?.isBusy ?? false,
        chatLost: ended && (page.chat?.unsaved ?? false),
      });
    },
    unsaved: () => unsaved() !== null || (page.chat?.unsaved ?? false),
  });

  const load = useCallback(async () => {
    try {
      setSessions(await listSessions(fs, campaign));
      setError(null);
    } catch (e) {
      setError(`Couldn't list the sessions: ${errorMessage(e)}`);
    }
  }, [fs, campaign]);

  useEffect(() => {
    void (async () => {
      // At once, from what was last listed; then with what other devices did since.
      await load();
      let problem = await refreshProblem(space);
      try {
        if (!(await rereadCampaign(fs, campaign))) {
          setSessions(null);
          setError(CAMPAIGN_GONE);
          return;
        }
      } catch (e) {
        // The page goes on with the copy it has.
        problem ??= `Couldn't read the campaign: ${errorMessage(e)}`;
      }
      campaignChanged();
      await load();
      if (problem) setError(problem);
      setChecked(true);
    })();
  }, [load, space, fs, campaign, campaignChanged]);

  // An address of a session that has been deleted: the campaign's page says which there are.
  const gone = inSession && checked && sessions !== null && !asked;
  useEffect(() => {
    if (gone) put({ kind: "campaign", id: at.id }, "replace");
  }, [gone, put, at.id]);

  // The campaign's page is one scrolling box for all its views: each starts at its top.
  const pageRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLHeadingElement>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    pageRef.current?.scrollTo(0, 0);
  }, [at.pane, inSession]);
  // What was clicked went with the place it was in: the focus goes on to the new one, not back to the top of the app.
  const wasInSession = useRef(inSession);
  useEffect(() => {
    if (wasInSession.current === inSession) return;
    wasInSession.current = inSession;
    const focused = document.activeElement;
    // What has just been hidden still has it for a moment.
    if (focused && focused !== document.body && !focused.closest("[hidden]")) return;
    if (inSession) chatRef.current?.querySelector<HTMLElement>(".prompt textarea")?.focus();
    else nameRef.current?.focus();
  }, [inSession]);

  const place = (rest: Partial<Pick<CampaignPlace, "session" | "pane">> = {}): CampaignPlace => ({ kind: "campaign", id: at.id, ...rest });
  /** Another session keeps what is open beside the chat. */
  const showSession = (number: number) => {
    setDeleteError(null);
    go(place({ session: number, ...(inSession && at.pane && { pane: at.pane }) }));
  };
  const beside = inSession && at.pane !== "settings" ? at.pane : undefined;
  const showBeside = (pane: BesidePane) => {
    if (beside === pane) closeBeside();
    else go(place({ session: at.session!, pane }), beside ? "swap" : "over");
  };
  const closeBeside = () => go(place({ session: at.session! }), "close");

  const create = async (title: string) => {
    const from = atNow.current;
    const created = await page.land(createSession(fs, campaign, title));
    // The delete waited for this, and takes the session along: its page stays up.
    if (deletingCampaignRef.current) return;
    await load();
    // Unless the user went elsewhere meanwhile.
    if (mounted.current && atNow.current === from) showSession(created.number);
  };

  /**
   * Delete the open session, and go back to the campaign's page. Its chat
   * stops first and finishes saving, or its last save would put the
   * conversation back. If the delete fails, the chat opens again from what it
   * saved.
   */
  const remove = async (session: Session) => {
    if (deleting !== null || !window.confirm(deleteSessionQuestion(session, page.chat?.isBusy ?? false))) return;
    const stopped = page.chat?.stop();
    setDeleting(session.number);
    setDeleteError(null);
    try {
      await stopped;
      await page.land(trashSession(fs, campaign, session));
      // Together, and before listing, which can fail: its chat must not open again, or a save would bring it back.
      // Still shown, the page finds it gone from the list, and goes to the campaign's.
      setSessions((now) => now?.filter(({ number }) => number !== session.number) ?? null);
      setKept((now) => (now?.number === session.number ? null : now));
      await load();
    } catch (e) {
      setDeleteError(`Couldn't delete session ${session.number}: ${errorMessage(e)}`);
    }
    setDeleting(null);
  };

  /**
   * Delete the whole campaign, then go back to the list. As with a session,
   * its chat stops first; every other save on its way lands first too, so that
   * it goes along (one that never answers isn't waited for: the store refuses a
   * save into a campaign that has gone). If the delete fails, the chat opens
   * again from what it saved.
   */
  const removeCampaign = () =>
    onHold(async () => {
      deletingCampaignRef.current = true;
      setDeletingCampaign(true);
      try {
        await page.finish();
        await page.land(trashCampaign(fs, campaign));
      } catch (e) {
        deletingCampaignRef.current = false;
        setDeletingCampaign(false);
        // A session made just before the delete isn't on the list yet.
        void load();
        throw e;
      }
      // The next campaign of this name gets the same folder, and mustn't find what was typed in this one.
      unsent.forget((conversation) => conversation.slice(0, conversation.lastIndexOf("#")) === campaign.dir);
      onDeleted();
      // Unless the sign-in ended meanwhile, and took the page.
      if (mounted.current) put({ kind: "campaigns" }, "replace");
    });

  const paneProps: CampaignPaneProps = { space, campaign, dirtyRef, page, onCampaignChange: campaignChanged };
  /** How the chat that is out of sight stands, beside its session's name. */
  const mark = (session: Session) => chat && kept?.number === session.number && <ChatActivity chat={chat} />;
  const problems = (
    <>
      {error && <p className="error">{error}</p>}
      {deleteError && <p className="error">{deleteError}</p>}
    </>
  );

  return (
    <>
      <div className="campaign-page" hidden={inSession} ref={pageRef}>
        <div className="cover-head hero">
          <CoverView campaign={campaign} className="backdrop-scene" />
          <h1 ref={nameRef} tabIndex={-1}>
            {campaign.name}
          </h1>
          {campaign.system && <p className="system">{campaign.system}</p>}
        </div>
        <Tabs
          label={campaign.name}
          disabled={deletingCampaign}
          tabs={[
            { name: "Sessions", icon: "oneshot", current: !at.pane, onOpen: () => go(place()), mark: at.pane && chat && <ChatActivity chat={chat} /> },
            ...([...BESIDE, "settings"] as const).map((pane) => ({
              name: pane === "settings" ? "Settings" : PANE_LABELS[pane],
              icon: pane,
              current: at.pane === pane,
              onOpen: () => go(place({ pane })),
            })),
          ]}
        />
        <div className="page-body">
          {problems}
          {!inSession && !at.pane && (
            <>
              {sessions === null && !error && <p className="muted">Loading…</p>}
              {sessions && (
                <Sessions sessions={sessions} busy={deleting} disabled={deletingCampaign} mark={mark} onOpen={showSession} onCreate={create} />
              )}
            </>
          )}
          {!inSession && at.pane === "characters" && <CharactersPane {...paneProps} />}
          {!inSession && at.pane === "story" && <StoryPane {...paneProps} />}
          {!inSession && at.pane === "settings" && <CampaignSettingsPane {...paneProps} onDelete={removeCampaign} ended={ended} />}
        </div>
      </div>
      {/* Hidden, not unmounted, while the campaign's page is shown: the chat keeps its turn, question, and draft. */}
      <div className="session-page" hidden={!inSession} ref={chatRef}>
        <div className="workspace">
          <div className="session-bar">
            <button type="button" className="link" onClick={() => go(place())}>
              <span aria-hidden="true">←</span> <span className="name">{campaign.name}</span>
            </button>
            {BESIDE.map((pane) => (
              <button key={pane} type="button" className="link" aria-pressed={beside === pane} title={PANE_LABELS[pane]} onClick={() => showBeside(pane)}>
                <Sprite name={pane} />
                <span className="label">{PANE_LABELS[pane]}</span>
              </button>
            ))}
          </div>
          {problems}
          <div className="chat-pane">
            {inSession && !open && !error && <p className="muted">Loading…</p>}
            {open && deleting === open.number && <p className="muted">Deleting…</p>}
            {open && deleting !== open.number && !deletingCampaign && (
              <SessionChat
                key={conversationOf(campaign, open.number)}
                space={space}
                campaign={campaign}
                session={open}
                sessions={sessions ?? [open]}
                onOpen={showSession}
                onCreate={create}
                settings={settings}
                page={page}
                unsent={unsent}
                ended={ended}
                onChat={setChat}
                modelProblem={modelProblem}
                onOpenModel={onOpenModel}
                onBack={() => go(place())}
                onDelete={() => void remove(open)}
                // Once the sign-in has ended a delete can only fail, having closed the chat.
                deleteDisabled={deleting !== null || ended}
              />
            )}
          </div>
        </div>
        {beside && (
          <Beside label={PANE_LABELS[beside]} onClose={closeBeside}>
            {beside === "characters" ? <CharactersPane {...paneProps} /> : <StoryPane {...paneProps} />}
          </Beside>
        )}
      </div>
    </>
  );
}

/** The campaign's sessions, newest first: the one to go on with, then the ones before it. */
function Sessions({
  sessions,
  busy,
  disabled,
  mark,
  onOpen,
  onCreate,
}: {
  sessions: Session[];
  /** The number of one being deleted. */
  busy: number | null;
  disabled: boolean;
  mark: (session: Session) => ReactNode;
  onOpen: (number: number) => void;
  onCreate: (title: string) => Promise<void>;
}) {
  const [latest, ...earlier] = sessions.toReversed();
  if (!latest) {
    return (
      <>
        <p className="muted">No sessions yet. Create one to start planning it with Scribe.</p>
        <NewSession onCreate={onCreate} disabled={disabled} />
      </>
    );
  }
  return (
    <>
      <div className="panel latest-session">
        <div>
          <p className="system">Session {latest.number}</p>
          <h2>{latest.title}</h2>
          {mark(latest)}
        </div>
        <button type="button" disabled={disabled || busy === latest.number} onClick={() => onOpen(latest.number)}>
          Continue planning
        </button>
      </div>
      <div className="entries-head">
        {earlier.length > 0 && <h2>Earlier sessions</h2>}
        <NewSession onCreate={onCreate} buttonClass="ghost" disabled={disabled} />
      </div>
      <ul className="entries">
        {earlier.map((session) => (
          <li key={session.number}>
            <button type="button" className="row" disabled={disabled || busy === session.number} onClick={() => onOpen(session.number)}>
              <span className="row-number">{session.number}.</span>
              <span className="name">{session.title}</span>
              <span className="details">{sessionDate(session.created)}</span>
              {mark(session)}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Characters or the story next to the chat, or, where there is no room for both, over it. */
function Beside({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const opener = document.activeElement;
    // Over the chat, what opened it is out of sight, and can't keep the focus.
    if (box.current && getComputedStyle(box.current).position === "absolute") box.current.querySelector("button")?.focus();
    return () => {
      const focused = document.activeElement;
      if ((!focused || focused === document.body) && opener instanceof HTMLElement) opener.focus();
    };
  }, []);
  return (
    <aside className="beside" aria-label={label} ref={box}>
      <button type="button" className="ghost beside-close" onClick={onClose}>
        Close
      </button>
      {children}
    </aside>
  );
}

/** What a session's conversation goes by in this tab. */
const conversationOf = (campaign: Campaign, session: number): string => `${campaign.dir}#${session}`;

function SessionChat({
  space,
  campaign,
  session,
  sessions,
  onOpen,
  onCreate,
  unsent,
  onDelete,
  deleteDisabled,
  ...page
}: ChatPageProps & {
  space: OpenedSpace;
  campaign: Campaign;
  session: Session;
  sessions: Session[];
  onOpen: (number: number) => void;
  onCreate: (title: string) => Promise<void>;
  onChat: Dispatch<SetStateAction<ChatController | null>>;
  onDelete: () => void;
  deleteDisabled: boolean;
}) {
  const { workspace } = space;
  const savedAs = conversationOf(campaign, session.number);
  return (
    <ScribeChat
      {...page}
      mode="campaign"
      savedAs={savedAs}
      setup={({ settings, names, ask }) => ({
        loadTurnContext: () => sessionSetup(workspace, settings(), campaign, session, { names, ask }),
        chatLog: relistOnReload(sessionChatLog(workspace, campaign, session, names), space.refresh),
        completions: campaignCompletions(workspace, campaign),
        unsent: unsent.of(savedAs),
      })}
      title={<SessionMenu session={session} sessions={sessions} onOpen={onOpen} onCreate={onCreate} />}
      emptyHint="Plan this session with Scribe. Type / for commands, or @ to mention a session or the campaign summary."
      actions={<DeleteButton label="Delete session" disabled={deleteDisabled} onClick={onDelete} />}
      loading="Loading the conversation…"
      failed="Couldn't load this session's conversation"
    />
  );
}

/** The chat's title, which opens the campaign's other sessions, newest first. */
function SessionMenu({
  session,
  sessions,
  onOpen,
  onCreate,
}: {
  session: Session;
  sessions: Session[];
  onOpen: (number: number) => void;
  onCreate: (title: string) => Promise<void>;
}) {
  const { open, setOpen, box, button, boxProps } = useMenu();
  const id = useId();
  return (
    <div className="session-menu" ref={box} {...boxProps}>
      <button ref={button} type="button" className="link" aria-expanded={open} aria-controls={open ? id : undefined} title="Switch session" onClick={() => setOpen(!open)}>
        Session {session.number}: {session.title}
      </button>
      {open && (
        <div id={id} className="menu">
          <NewSession onCreate={onCreate} buttonClass="ghost" />
          <ul className="rows">
            {sessions.toReversed().map(({ number, title }) => (
              <li key={number}>
                <button
                  type="button"
                  className="row"
                  aria-current={number === session.number ? "page" : undefined}
                  onClick={() => {
                    setOpen(false);
                    if (number === session.number) button.current?.focus();
                    else onOpen(number);
                  }}
                >
                  <span className="row-number">{number}.</span>
                  <span>{title}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The New session button, which becomes its form. */
function NewSession({
  onCreate,
  buttonClass,
  disabled = false,
}: {
  onCreate: (title: string) => Promise<void>;
  buttonClass?: string;
  disabled?: boolean;
}) {
  const [creating, setCreating] = useState(false);
  // An open form goes with the campaign: nothing can be made in it any more.
  if (!creating || disabled) {
    return (
      <button type="button" className={buttonClass} disabled={disabled} onClick={() => setCreating(true)}>
        New session
      </button>
    );
  }
  return (
    <NewSessionForm
      onCancel={() => setCreating(false)}
      onCreate={async (title) => {
        await onCreate(title);
        setCreating(false);
      }}
    />
  );
}

function NewSessionForm({ onCreate, onCancel }: { onCreate: (title: string) => Promise<void>; onCancel: () => void }) {
  const id = useId();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) {
      setError("Give the session a title.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreate(title.trim());
    } catch (e) {
      setError(`Couldn't create the session: ${errorMessage(e)}`);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="new-session">
      <div className="field">
        <label htmlFor={id}>Session title</label>
        <input id={id} autoFocus readOnly={busy} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Into the Abbey" />
      </div>
      {error && <p className="error">{error}</p>}
      <div className="buttons">
        <button type="submit" disabled={busy}>
          {busy ? "Creating…" : "Create"}
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
