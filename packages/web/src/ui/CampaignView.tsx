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
import { makeAskChannel } from "@scribe/core/agent/ask.ts";
import { makeNames, sessionChatLog, sessionSetup } from "@scribe/core/chat-setup.ts";
import { thinkingCommand } from "@scribe/core/commands.ts";
import { campaignCompletions } from "@scribe/core/completions.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { modelOrDefault } from "@scribe/core/provider/openai.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";
import { createSession, listSessions, trashSession, type Session } from "@scribe/core/store/sessions.ts";
import { showsThinking, type Settings } from "@scribe/core/store/settings.ts";
import { deleteSessionQuestion, leaveQuestions, PANE_LABELS, type PaneName } from "../campaign/panes.ts";
import { ChatController } from "../chat/controller.ts";
import type { LeaveCheck } from "../chat/leave.ts";
import { createWebProvider } from "../model/provider.ts";
import type { WebSettingsPatch } from "../model/settings.ts";
import type { OpenedSpace } from "../storage.ts";
import { CampaignSettingsPane, CharactersPane, StoryPane, type CampaignPaneProps } from "./CampaignPanes.tsx";
import { Chat } from "./Chat.tsx";
import { ChatActivity, modelBlocked, modelInfoFor, useLeaveCheck } from "./chat-shell.tsx";
import { DeleteButton } from "./DeleteButton.tsx";
import { CoverView } from "./SceneView.tsx";
import { Sprite } from "./Sprite.tsx";
import { SidebarSection, TopBarStatus, useCloseDrawer } from "./Shell.tsx";

type UpdateSettings = (patch: WebSettingsPatch) => Promise<void>;

/** What the page shows: the open session's chat, or one of the campaign views. */
type Pane = "chat" | PaneName;

const PANES: PaneName[] = ["characters", "story", "settings"];

export interface CampaignViewProps {
  space: OpenedSpace;
  campaign: Campaign;
  settings: Settings;
  /** Save some settings; rejects when they couldn't be saved. */
  updateSettings: UpdateSettings;
  /** Why a chat can't run right now (no model chosen, key not connected), or null when it can. */
  modelProblem: string | null;
  /** The open chat, shared with the app so any way out asks first while it is mid-turn. */
  chatRef: { current: ChatController | null };
  /** Set while mounted to what leaving the campaign would lose, so the app's buttons and the tab ask first. */
  leaveRef: { current: LeaveCheck | null };
  onOpenModel: () => void;
  onBack: () => void;
}

export function CampaignView({
  space,
  campaign,
  settings,
  updateSettings,
  modelProblem,
  chatRef,
  leaveRef,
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

  // Leaving the campaign loses the shown view's unsaved edits and stops a turn in flight.
  useLeaveCheck(leaveRef, () => leaveQuestions({ unsaved: unsaved(), stopsChat: true, chatBusy: chatRef.current?.isBusy ?? false }));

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
    void load().then((found) => {
      // Open the newest, as the terminal app does.
      if (found && found.length > 0) setOpen(found[found.length - 1]!);
    });
  }, [load]);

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
    const questions = leaveQuestions({ unsaved: unsaved(), stopsChat, chatBusy: chatRef.current?.isBusy ?? false });
    for (const question of questions) if (!window.confirm(question)) return;
    go();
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
    const created = await createSession(fs, campaign, title);
    await load();
    showSession(created);
  };

  /**
   * Delete the open session, then open the newest left. Its chat stops first
   * and finishes saving, or its last save would put the conversation back.
   * If the delete fails, the chat opens again from what it saved.
   */
  const remove = async (session: Session) => {
    if (deleting !== null || !window.confirm(deleteSessionQuestion(session, chatRef.current?.isBusy ?? false))) return;
    const stopped = chatRef.current?.stop();
    setDeleting(session.number);
    setDeleteError(null);
    try {
      await stopped;
      await trashSession(fs, campaign, session);
      const left = await load();
      // Unless another session was opened meanwhile.
      setOpen((current) => (current?.number === session.number ? (left?.at(-1) ?? null) : current));
    } catch (e) {
      setDeleteError(`Couldn't delete session ${session.number}: ${errorMessage(e)}`);
    }
    setDeleting(null);
  };

  const showPane = (next: PaneName) => {
    closeDrawer();
    if (pane === next) return;
    guard(false, () => setPane(next));
  };

  const back = () => guard(true, onBack);

  const paneProps: CampaignPaneProps = { space, campaign, dirtyRef, onCampaignChange: campaignChanged };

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
        <NewSession onCreate={create} buttonClass="ghost" />
        <nav className="campaign-nav" aria-label="Campaign">
          <ul className="rows">
            {PANES.map((name) => (
              <li key={name}>
                <button
                  type="button"
                  className="row"
                  aria-current={pane === name ? "true" : undefined}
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
          {open && deleting !== open.number && (
            <SessionChat
              key={`${campaign.dir}#${open.number}`}
              space={space}
              campaign={campaign}
              session={open}
              settings={settings}
              updateSettings={updateSettings}
              chatRef={chatRef}
              onChat={setChat}
              modelProblem={modelProblem}
              onOpenModel={onOpenModel}
              onBack={back}
              onDelete={() => void remove(open)}
              deleteDisabled={deleting !== null}
            />
          )}
        </div>
        {pane === "characters" && <CharactersPane {...paneProps} />}
        {pane === "story" && <StoryPane {...paneProps} />}
        {pane === "settings" && <CampaignSettingsPane {...paneProps} />}
      </div>
    </>
  );
}

function SessionChat({
  space,
  campaign,
  session,
  settings,
  updateSettings,
  chatRef,
  onChat,
  modelProblem,
  onOpenModel,
  onBack,
  onDelete,
  deleteDisabled,
}: {
  space: OpenedSpace;
  campaign: Campaign;
  session: Session;
  settings: Settings;
  updateSettings: UpdateSettings;
  chatRef: { current: ChatController | null };
  /** Told which controller is this session's once it has loaded, and when it goes. */
  onChat: Dispatch<SetStateAction<ChatController | null>>;
  modelProblem: string | null;
  onOpenModel: () => void;
  onBack: () => void;
  onDelete: () => void;
  deleteDisabled: boolean;
}) {
  const [chat, setChat] = useState<ChatController | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Effort and thinking change under an open chat; the chat reads the latest.
  const current = useRef(settings);
  current.current = settings;
  const back = useRef(onBack);
  back.current = onBack;

  useEffect(() => {
    const workspace = space.workspace;
    const start = current.current;
    const names = makeNames(start);
    const ask = makeAskChannel();
    const controller = new ChatController({
      provider: createWebProvider(start),
      ask,
      loadTurnContext: () => sessionSetup(workspace, current.current, campaign, session, { names, ask }),
      chatLog: sessionChatLog(workspace, campaign, session, names),
      completions: campaignCompletions(workspace, campaign),
      commands: [
        thinkingCommand({
          where: "campaign sessions",
          get: () => showsThinking(current.current, "campaign"),
          set: (show) => updateSettings({ showThinkingCampaign: show }),
        }),
      ],
      effort: {
        get: () => current.current.reasoningEffort,
        set: (effort) => updateSettings({ reasoningEffort: effort }),
      },
      showThinking: showsThinking(start, "campaign"),
      modelInfo: modelInfoFor(start),
      onBack: () => back.current(),
    });
    const key = `${campaign.dir}#${session.number}`;
    let live = true;
    // A turn stopped by leaving this session may still be saving: load after it lands.
    (settling.get(key) ?? Promise.resolve()).then(() => controller.start()).then(
      () => {
        if (!live) return;
        chatRef.current = controller;
        setChat(controller);
        onChat(controller);
      },
      (e) => live && setError(`Couldn't load this session's conversation: ${errorMessage(e)}`),
    );
    return () => {
      live = false;
      if (chatRef.current === controller) chatRef.current = null;
      onChat((current) => (current === controller ? null : current));
      const done = controller.stop();
      settling.set(key, done);
      void done.then(() => {
        if (settling.get(key) === done) settling.delete(key);
      });
    };
    // One chat per session: settings are read through `current`, not rebuilt on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [space, campaign.dir, session.number]);


  if (error) return <p className="error">{error}</p>;
  if (!chat) return <p className="muted">Loading the conversation…</p>;
  return (
    <Chat
      chat={chat}
      title={`Session ${session.number}: ${session.title}`}
      model={modelOrDefault(settings.model)}
      emptyHint="Plan this session with Scribe. Type / for commands, or @ to mention a session or the campaign summary."
      blocked={modelBlocked(modelProblem, onOpenModel)}
      actions={<DeleteButton label="Delete session" disabled={deleteDisabled} onClick={onDelete} />}
    />
  );
}

/**
 * Per session (`<campaign folder>#<number>`): the save a chat that was just
 * left still owes, so the next chat for that session loads what it saved
 * rather than racing it. Resolves once it has landed (or failed).
 */
const settling = new Map<string, Promise<void>>();

/** The New session button, which becomes its form. In the sidebar, and in the page of a campaign with no sessions. */
function NewSession({ onCreate, buttonClass }: { onCreate: (title: string) => Promise<void>; buttonClass?: string }) {
  const [creating, setCreating] = useState(false);
  if (!creating) {
    return (
      <button type="button" className={buttonClass} onClick={() => setCreating(true)}>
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
        <input id={id} autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Into the Abbey" />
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
