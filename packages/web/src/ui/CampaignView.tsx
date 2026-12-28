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
import { errorMessage, plural } from "@scribe/core/format.ts";
import { readCampaign, rereadCampaign, trashCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import { countUnread, createSession, listSessions, trashSession, type Session } from "@scribe/core/store/sessions.ts";
import { CAMPAIGN_GONE, deleteSessionQuestion, discardQuestion, leaveQuestions, moveLoses, PANE_LABELS, refreshProblem, relistOnReload } from "../campaign/panes.ts";
import { rememberCampaign } from "../campaign/recent.ts";
import { sessionDate } from "../campaign/summary.ts";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import { addressId, type BesidePane, type Move, type PaneName, type View } from "../navigation.ts";
import type { OpenedSpace } from "../storage.ts";
import type { Go } from "./App.tsx";
import { CampaignSettingsPane, CharactersPane, StoryPane, type CampaignPaneProps } from "./CampaignPanes.tsx";
import { agreesTo, ChatActivity, useLeaveCheck, useMounted } from "./chat-shell.tsx";
import { DeleteButton } from "./DeleteButton.tsx";
import { useMenu } from "./menu.ts";
import { CoverView } from "./SceneView.tsx";
import { Sprite } from "./Sprite.tsx";
import { ScribeChat, type ChatPageProps } from "./ScribeChat.tsx";
import { Tabs } from "./Tabs.tsx";

type CampaignPlace = Extract<View, { kind: "campaign" }>;

/** What a session goes by in an address. */
const sessionId = (session: Session): string => addressId(session.path);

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

  const mounted = useMounted();
  const find = useCallback(async () => {
    setError(null);
    const fs = space.workspace.campaigns;
    try {
      const folder = (await fs.list("")).find(({ name, kind }) => kind === "dir" && addressId(name) === at.id);
      // Throws for one that is there and can't be read: it isn't gone.
      const found = folder ? await readCampaign(fs, folder.name) : null;
      if (!mounted.current) return;
      if (found) {
        campaigns.set(at.id, found);
        setCampaign(found);
      } else {
        // Deleted since, or another account's: the list says what there is.
        put({ kind: "campaigns" }, "replace");
      }
    } catch (e) {
      setError(`Couldn't open the campaign: ${errorMessage(e)}`);
    }
  }, [space, campaigns, at.id, mounted, put]);
  useEffect(() => {
    if (!campaign) void find();
  }, [campaign, find]);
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
  /** Session files that are there and couldn't be read, so aren't among them. */
  const [unread, setUnread] = useState(0);
  /** What other devices did is in: until then no conversation or view opens, since it could be from an old copy. */
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The session being deleted, by path: its chat is closed until that settles. */
  const [deleting, setDeleting] = useState<string | null>(null);
  /** Why the last session wasn't created or deleted. Not in the form it was typed in, which can be gone by then. */
  const [failure, setFailure] = useState<string | null>(null);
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
  const asked = checked ? sessions?.find((session) => sessionId(session) === at.session) : undefined;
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
      const loses = moveLoses(at, next, kept && sessionId(kept));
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
      const listed = await listSessions(fs, campaign);
      setUnread(await countUnread(fs, campaign, listed));
      setSessions(listed);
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
  const gone = inSession && checked && sessions !== null && unread === 0 && !asked;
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
  const showSession = (session: Session) => {
    setFailure(null);
    go(place({ session: sessionId(session), ...(inSession && at.pane && { pane: at.pane }) }));
  };
  const beside = inSession && at.pane !== "settings" ? at.pane : undefined;
  const showBeside = (pane: BesidePane) => {
    if (beside === pane) closeBeside();
    else go(place({ session: at.session!, pane }), beside ? "swap" : "over");
  };
  const closeBeside = () => go(place({ session: at.session! }), "close");

  /** Whether it was created. */
  const create = async (title: string): Promise<boolean> => {
    const from = atNow.current;
    setFailure(null);
    let created: Session;
    try {
      created = await page.land(createSession(fs, campaign, title));
    } catch (e) {
      setFailure(`Couldn't create the session "${title}": ${errorMessage(e)}`);
      return false;
    }
    // The delete waited for this, and takes the session along: its page stays up.
    if (deletingCampaignRef.current) return true;
    await load();
    // Unless the user went elsewhere meanwhile.
    if (mounted.current && atNow.current === from) showSession(created);
    return true;
  };

  /**
   * Delete the open session, and go back to the campaign's page. Its chat
   * stops first and finishes saving, or its last save would put the
   * conversation back. If the delete fails, the chat opens again from what it
   * saved. What is open beside the chat goes too, so its edits are asked about.
   */
  const remove = async (session: Session) => {
    if (deleting !== null) return;
    const edits = unsaved();
    if (!agreesTo([...(edits ? [discardQuestion(edits)] : []), deleteSessionQuestion(session, page.chat?.isBusy ?? false)])) return;
    const stopped = page.chat?.stop();
    setDeleting(session.path);
    setFailure(null);
    try {
      await stopped;
      await page.land(trashSession(fs, campaign, session));
      // Together, and before listing, which can fail: its chat must not open again, or a save would bring it back.
      setSessions((now) => now?.filter(({ path }) => path !== session.path) ?? null);
      setKept((now) => (now?.path === session.path ? null : now));
      if (mounted.current && atNow.current.session === sessionId(session)) put({ kind: "campaign", id: at.id }, "replace");
      await load();
    } catch (e) {
      setFailure(`Couldn't delete session ${session.number}: ${errorMessage(e)}`);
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
  const mark = (session: Session) => chat && kept?.path === session.path && <ChatActivity chat={chat} />;
  const problems = (
    <>
      {error && <p className="error">{error}</p>}
      {failure && <p className="error">{failure}</p>}
      {checked && unread > 0 && (
        <div className="buttons">
          <p className="error">
            Couldn't read {plural(unread, "session")}, so {unread === 1 ? "it isn't" : "they aren't"} listed.
          </p>
          <button type="button" className="ghost" onClick={() => void load()}>
            Try again
          </button>
        </div>
      )}
    </>
  );

  const view = (pane: PaneName) => {
    if (!checked) return error ? null : <p className="muted">Loading…</p>;
    if (pane === "characters") return <CharactersPane key={pane} {...paneProps} />;
    if (pane === "story") return <StoryPane key={pane} {...paneProps} />;
    return <CampaignSettingsPane key={pane} {...paneProps} onDelete={removeCampaign} ended={ended} />;
  };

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
          {!inSession && at.pane && view(at.pane)}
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
            {inSession && !open && !checked && !error && <p className="muted">Loading…</p>}
            {open && deleting === open.path && <p className="muted">Deleting…</p>}
            {open && deleting !== open.path && !deletingCampaign && (
              <SessionChat
                key={open.path}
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
          <Beside label={PANE_LABELS[beside]} onClose={closeBeside} activity={chat && <ChatActivity chat={chat} />}>
            {view(beside)}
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
  /** The path of one being deleted. */
  busy: string | null;
  disabled: boolean;
  mark: (session: Session) => ReactNode;
  onOpen: (session: Session) => void;
  onCreate: (title: string) => Promise<boolean>;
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
        <button type="button" disabled={disabled || busy === latest.path} onClick={() => onOpen(latest)}>
          Continue planning
        </button>
      </div>
      <div className="entries-head">
        {earlier.length > 0 && <h2>Earlier sessions</h2>}
        <NewSession onCreate={onCreate} buttonClass="ghost" disabled={disabled} />
      </div>
      <ul className="entries">
        {earlier.map((session) => (
          <li key={session.path}>
            <button type="button" className="row" disabled={disabled || busy === session.path} onClick={() => onOpen(session)}>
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
function Beside({
  label,
  activity,
  onClose,
  children,
}: {
  label: string;
  /** How the chat stands, for where this covers it. */
  activity: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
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
    <aside className="beside" aria-label={label} ref={box} data-keeps-focus>
      <button type="button" className="ghost beside-close" onClick={onClose}>
        Close
      </button>
      <div className="beside-activity">{activity}</div>
      {children}
    </aside>
  );
}

/** What a session's conversation goes by in this tab: its number, as in the store. */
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
  onOpen: (session: Session) => void;
  onCreate: (title: string) => Promise<boolean>;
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
  onOpen: (session: Session) => void;
  onCreate: (title: string) => Promise<boolean>;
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
            {sessions.toReversed().map((other) => (
              <li key={other.path}>
                <button
                  type="button"
                  className="row"
                  aria-current={other.path === session.path ? "page" : undefined}
                  onClick={() => {
                    setOpen(false);
                    if (other.path === session.path) button.current?.focus();
                    else onOpen(other);
                  }}
                >
                  <span className="row-number">{other.number}.</span>
                  <span>{other.title}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The New session button, which becomes its form. `onCreate` says on the page why one couldn't be made. */
function NewSession({
  onCreate,
  buttonClass,
  disabled = false,
}: {
  onCreate: (title: string) => Promise<boolean>;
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
        const created = await onCreate(title);
        if (created) setCreating(false);
        return created;
      }}
    />
  );
}

function NewSessionForm({ onCreate, onCancel }: { onCreate: (title: string) => Promise<boolean>; onCancel: () => void }) {
  const id = useId();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [untitled, setUntitled] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setUntitled(!title.trim());
    if (!title.trim()) return;
    setBusy(true);
    await onCreate(title.trim());
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="new-session">
      <div className="field">
        <label htmlFor={id}>Session title</label>
        <input id={id} autoFocus readOnly={busy} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Into the Abbey" />
      </div>
      {untitled && <p className="error">Give the session a title.</p>}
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
