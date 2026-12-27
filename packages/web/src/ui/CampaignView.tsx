/**
 * One campaign, as the terminal app's two-pane workspace: its section of the
 * app's sidebar holds the sessions and, pinned below them, Characters, Story So
 * Far, and Campaign settings; the page shows the open session's chat or the
 * chosen view.
 * The chat stays mounted (hidden) while a view is shown, so a turn in flight,
 * a pending question, and the prompt's draft survive the visit; only opening
 * another session replaces it.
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
  type SetStateAction,
} from "react";
import { sessionChatLog, sessionSetup } from "@scribe/core/chat-setup.ts";
import { campaignCompletions } from "@scribe/core/completions.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { rereadCampaign, trashCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import { createSession, listSessions, trashSession, type Session } from "@scribe/core/store/sessions.ts";
import {
  CAMPAIGN_GONE,
  deleteSessionQuestion,
  leaveQuestions,
  PANE_LABELS,
  refreshProblem,
  relistOnReload,
  type PaneName,
} from "../campaign/panes.ts";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import type { OpenedSpace } from "../storage.ts";
import { CampaignSettingsPane, CharactersPane, StoryPane, type CampaignPaneProps } from "./CampaignPanes.tsx";
import { agreesTo, ChatActivity, useLeaveCheck } from "./chat-shell.tsx";
import { DeleteButton } from "./DeleteButton.tsx";
import { CoverView } from "./SceneView.tsx";
import { Sprite } from "./Sprite.tsx";
import { ScribeChat, type ChatPageProps } from "./ScribeChat.tsx";
import { SidebarSection, TopBarStatus, useCloseDrawer } from "./Shell.tsx";

/** What the page shows: the open session's chat, or one of the campaign views. */
type Pane = "chat" | PaneName;

const PANES: PaneName[] = ["characters", "story", "settings"];

export interface CampaignViewProps extends ChatPageProps {
  space: OpenedSpace;
  campaign: Campaign;
  /** Keep the user on this page while `work` runs, so how it went is always seen. */
  onHold: (work: () => Promise<void>) => Promise<void>;
}

export function CampaignView({
  space,
  campaign,
  onHold,
  settings,
  modelProblem,
  page,
  unsent,
  ended,
  onOpenModel,
  onBack,
}: CampaignViewProps) {
  const fs = space.workspace.campaigns;
  const closeDrawer = useCloseDrawer();
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Session | null>(null);
  /** The session being deleted, by number: its chat is closed until that settles. */
  const [deleting, setDeleting] = useState<number | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** The whole campaign is being deleted: its chat is closed, and nothing else in it can be opened or made. */
  const [deletingCampaign, setDeletingCampaign] = useState(false);
  /** The same, for what began before it and goes on during it. */
  const deletingCampaignRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [pane, setPane] = useState<Pane>("chat");
  /** The open session's chat once it has loaded, for the sidebar's activity mark. */
  const [chat, setChat] = useState<ChatController | null>(null);
  // The store renames the campaign object in place; this re-renders what shows it.
  const [, setCampaignVersion] = useState(0);
  const campaignChanged = useCallback(() => setCampaignVersion((version) => version + 1), []);

  /** Set by the shown view while it holds unsaved edits. */
  const dirtyRef = useRef(false);
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const unsaved = useCallback(
    (): string | null => (paneRef.current !== "chat" && dirtyRef.current ? PANE_LABELS[paneRef.current] : null),
    [],
  );

  /** What a move would lose: the shown view's unsaved edits and, when it `stopsChat`, a turn in flight. */
  const questionsFor = (stopsChat: boolean) =>
    leaveQuestions({
      unsaved: unsaved(),
      stopsChat,
      chatBusy: page.chat?.isBusy ?? false,
      chatLost: ended && (page.chat?.unsaved ?? false),
    });
  // The chat counts while it is hidden behind a view, too.
  useLeaveCheck(page, {
    questions: () => questionsFor(true),
    unsaved: () => unsaved() !== null || (page.chat?.unsaved ?? false),
  });

  const load = useCallback(async () => {
    try {
      const found = await listSessions(fs, campaign);
      setSessions(found);
      setError(null);
      return found;
    } catch (e) {
      setError(`Couldn't list the sessions: ${errorMessage(e)}`);
      return null;
    }
  }, [fs, campaign]);

  useEffect(() => {
    void (async () => {
      // What other devices did since the account was last listed, before a conversation opens from an old copy.
      let problem = await refreshProblem(space);
      try {
        if (!(await rereadCampaign(fs, campaign))) {
          setError(CAMPAIGN_GONE);
          return;
        }
      } catch (e) {
        // The page goes on with the copy it has.
        problem ??= `Couldn't read the campaign: ${errorMessage(e)}`;
      }
      campaignChanged();
      const found = await load();
      if (found && problem) setError(problem);
      // Open the newest, as the terminal app does, unless one was made meanwhile.
      if (found && found.length > 0) setOpen((current) => current ?? found[found.length - 1]!);
    })();
  }, [load, space, campaign, campaignChanged]);

  // The newest session opens and is last in the list: scroll the list, and only the list, to the open row.
  // Showing a view can make that row taller, with what its hidden chat is doing.
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector(".inside, [aria-current]");
    if (!list || !row) return;
    const [box, at] = [list.getBoundingClientRect(), row.getBoundingClientRect()];
    if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom;
    else if (at.top < box.top) list.scrollTop -= box.top - at.top;
  }, [open, sessions, pane]);

  // The views share one scrolling box: each starts at its top.
  const workspaceRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    workspaceRef.current?.scrollTo(0, 0);
  }, [pane]);

  /**
   * Run `go` once the user agrees to what it would lose: the shown view's
   * unsaved edits, and, when `stopsChat` (another session, or out of the
   * campaign), a turn in flight.
   */
  const guard = (stopsChat: boolean, go: () => void) => {
    if (agreesTo(questionsFor(stopsChat))) go();
  };

  const showSession = (session: Session) => {
    closeDrawer();
    const same = open?.number === session.number;
    if (same && pane === "chat") return;
    guard(!same, () => {
      setDeleteError(null);
      setOpen(session);
      setPane("chat");
    });
  };

  const create = async (title: string) => {
    const created = await page.land(createSession(fs, campaign, title));
    // The delete waited for this, and takes the session along: its page stays up.
    if (deletingCampaignRef.current) return;
    await load();
    showSession(created);
  };

  /**
   * Delete the open session, then open the newest left. Its chat stops first
   * and finishes saving, or its last save would put the conversation back.
   * If the delete fails, the chat opens again from what it saved.
   */
  const remove = async (session: Session) => {
    if (deleting !== null || !window.confirm(deleteSessionQuestion(session, page.chat?.isBusy ?? false))) return;
    const stopped = page.chat?.stop();
    setDeleting(session.number);
    setDeleteError(null);
    try {
      await stopped;
      await page.land(trashSession(fs, campaign, session));
      const left = await load();
      // Unless another session was opened meanwhile.
      setOpen((current) => (current?.number === session.number ? (left?.at(-1) ?? null) : current));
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
      // Unless the sign-in ended meanwhile, and took the page.
      if (mounted.current) onBack();
    });

  const showPane = (next: PaneName) => {
    closeDrawer();
    if (pane === next) return;
    guard(false, () => setPane(next));
  };

  const back = () => guard(true, onBack);

  const paneProps: CampaignPaneProps = { space, campaign, dirtyRef, page, onCampaignChange: campaignChanged };

  return (
    <>
      <SidebarSection label={campaign.name}>
        <div className="cover-head">
          <CoverView campaign={campaign} className="backdrop-scene" />
          <h1>{campaign.name}</h1>
        </div>
        {campaign.system && <p className="muted">{campaign.system}</p>}
        {sessions === null && !error && <p className="muted">Loading…</p>}
        {sessions?.length === 0 && <p className="muted">No sessions yet.</p>}
        {sessions && sessions.length > 0 && (
          <ul className="rows session-list" ref={listRef}>
            {sessions.map((session) => {
              const isOpen = open?.number === session.number;
              const shown = isOpen && pane === "chat";
              return (
                <li key={session.number}>
                  <button
                    type="button"
                    className={isOpen && !shown ? "row inside" : "row"}
                    aria-current={shown ? "true" : undefined}
                    disabled={deletingCampaign}
                    onClick={() => showSession(session)}
                  >
                    <span className="row-number">{session.number}.</span>
                    <span>{session.title}</span>
                    {isOpen && !shown && chat && <ChatActivity chat={chat} />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <NewSession onCreate={create} buttonClass="ghost" disabled={deletingCampaign} />
        <nav className="campaign-nav" aria-label="Campaign">
          <ul className="rows">
            {PANES.map((name) => (
              <li key={name}>
                <button
                  type="button"
                  className="row"
                  aria-current={pane === name ? "true" : undefined}
                  disabled={deletingCampaign}
                  onClick={() => showPane(name)}
                >
                  <Sprite name={name} className="row-icon" />
                  {PANE_LABELS[name]}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      </SidebarSection>
      {pane !== "chat" && chat && (
        <TopBarStatus>
          <ChatActivity chat={chat} />
        </TopBarStatus>
      )}
      <div className="workspace" ref={workspaceRef}>
        {/* Here rather than beside the list: on a narrow screen the sidebar is closed. */}
        {error && <p className="error">{error}</p>}
        {deleteError && <p className="error">{deleteError}</p>}
        {/* Hidden, not unmounted, while a view is shown: the chat keeps its turn, question, and draft. */}
        <div className="chat-pane" hidden={pane !== "chat"}>
          {!open && sessions === null && !error && <p className="muted">Loading…</p>}
          {!open && sessions?.length === 0 && (
            <>
              <p className="muted">Create a session to start planning it with Scribe.</p>
              <NewSession onCreate={create} />
            </>
          )}
          {open && deleting === open.number && <p className="muted">Deleting…</p>}
          {open && deleting !== open.number && !deletingCampaign && (
            <SessionChat
              key={conversationOf(campaign, open.number)}
              space={space}
              campaign={campaign}
              session={open}
              settings={settings}
              page={page}
              unsent={unsent}
              ended={ended}
              onChat={setChat}
              modelProblem={modelProblem}
              onOpenModel={onOpenModel}
              onBack={back}
              onDelete={() => void remove(open)}
              // Once the sign-in has ended a delete can only fail, having closed the chat.
              deleteDisabled={deleting !== null || ended}
            />
          )}
        </div>
        {pane === "characters" && <CharactersPane {...paneProps} />}
        {pane === "story" && <StoryPane {...paneProps} />}
        {pane === "settings" && <CampaignSettingsPane {...paneProps} onDelete={removeCampaign} ended={ended} />}
      </div>
    </>
  );
}

/** What a session's conversation goes by in this tab. */
const conversationOf = (campaign: Campaign, session: number): string => `${campaign.dir}#${session}`;

function SessionChat({
  space,
  campaign,
  session,
  unsent,
  onDelete,
  deleteDisabled,
  ...page
}: ChatPageProps & {
  space: OpenedSpace;
  campaign: Campaign;
  session: Session;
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
      title={`Session ${session.number}: ${session.title}`}
      emptyHint="Plan this session with Scribe. Type / for commands, or @ to mention a session or the campaign summary."
      actions={<DeleteButton label="Delete session" disabled={deleteDisabled} onClick={onDelete} />}
      loading="Loading the conversation…"
      failed="Couldn't load this session's conversation"
    />
  );
}

/** The New session button, which becomes its form. In the sidebar, and in the page of a campaign with no sessions. */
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
