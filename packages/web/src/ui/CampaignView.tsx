/**
 * One campaign: its sessions, and the open session's planning chat. The
 * minimum Phase 4 needs to plan a session end to end; the full two-pane
 * workspace (Characters, Story So Far, campaign settings) is Phase 5.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { makeAskChannel } from "@scribe/core/agent/ask.ts";
import { makeNames, sessionChatLog, sessionSetup } from "@scribe/core/chat-setup.ts";
import { thinkingCommand } from "@scribe/core/commands.ts";
import { campaignCompletions } from "@scribe/core/completions.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { createProviderFromSettings, listModelInfos, modelOrDefault, resolveProvider } from "@scribe/core/provider/openai.ts";
import type { ModelInfo } from "@scribe/core/provider/types.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";
import { createSession, listSessions, type Session } from "@scribe/core/store/sessions.ts";
import { showsThinking, type Settings } from "@scribe/core/store/settings.ts";
import { ChatController } from "../chat/controller.ts";
import type { WebSettingsPatch } from "../model/settings.ts";
import type { OpenedSpace } from "../storage.ts";
import { Chat } from "./Chat.tsx";

const LEAVE_MID_TURN = "Scribe is still replying. Leave and stop it? What it has done so far is kept.";

type UpdateSettings = (patch: WebSettingsPatch) => Promise<void>;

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
  onOpenModel: () => void;
  onBack: () => void;
}

export function CampaignView({ space, campaign, settings, updateSettings, modelProblem, chatRef, onOpenModel, onBack }: CampaignViewProps) {
  const fs = space.workspace.campaigns;
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Session | null>(null);
  const [creating, setCreating] = useState(false);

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

  /** Run `go` unless a turn is in flight and the user would rather stay. */
  const leaveChat = (go: () => void) => {
    if (chatRef.current?.isBusy && !window.confirm(LEAVE_MID_TURN)) return;
    go();
  };

  return (
    <div className="campaign">
      <aside className="sessions">
        <button type="button" className="ghost back" onClick={() => leaveChat(onBack)}>
          ← Campaigns
        </button>
        <h1>{campaign.name}</h1>
        {campaign.system && <p className="muted">{campaign.system}</p>}
        {error && <p className="error">{error}</p>}
        {sessions === null && !error && <p className="muted">Loading…</p>}
        {sessions?.length === 0 && <p className="muted">No sessions yet.</p>}
        {sessions && sessions.length > 0 && (
          <ul className="session-list">
            {sessions.map((session) => (
              <li key={session.number}>
                <button
                  type="button"
                  className={open?.number === session.number ? "" : "ghost"}
                  aria-current={open?.number === session.number ? "true" : undefined}
                  onClick={() => leaveChat(() => setOpen(session))}
                >
                  {session.number}. {session.title}
                </button>
              </li>
            ))}
          </ul>
        )}
        {creating ? (
          <NewSessionForm
            onCancel={() => setCreating(false)}
            onCreate={async (title) => {
              const created = await createSession(fs, campaign, title);
              setCreating(false);
              await load();
              leaveChat(() => setOpen(created));
            }}
          />
        ) : (
          <button type="button" onClick={() => setCreating(true)}>
            New session
          </button>
        )}
      </aside>
      <div className="session-pane">
        {!open && <p className="muted">Create a session to start planning it with Scribe.</p>}
        {open && (
          <SessionChat
            key={`${campaign.dir}#${open.number}`}
            space={space}
            campaign={campaign}
            session={open}
            settings={settings}
            updateSettings={updateSettings}
            chatRef={chatRef}
            modelProblem={modelProblem}
            onOpenModel={onOpenModel}
            onBack={() => leaveChat(onBack)}
          />
        )}
      </div>
    </div>
  );
}

function SessionChat({
  space,
  campaign,
  session,
  settings,
  updateSettings,
  chatRef,
  modelProblem,
  onOpenModel,
  onBack,
}: {
  space: OpenedSpace;
  campaign: Campaign;
  session: Session;
  settings: Settings;
  updateSettings: UpdateSettings;
  chatRef: { current: ChatController | null };
  modelProblem: string | null;
  onOpenModel: () => void;
  onBack: () => void;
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
      provider: createProviderFromSettings(start),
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
      },
      (e) => live && setError(`Couldn't load this session's conversation: ${errorMessage(e)}`),
    );
    return () => {
      live = false;
      if (chatRef.current === controller) chatRef.current = null;
      const done = controller.stop();
      settling.set(key, done);
      void done.then(() => {
        if (settling.get(key) === done) settling.delete(key);
      });
    };
    // One chat per session: settings are read through `current`, not rebuilt on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [space, campaign.dir, session.number]);

  // A browser turn can't outlive its tab: warn before closing or reloading mid-turn.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (chatRef.current?.isBusy) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [chatRef]);

  if (error) return <p className="error">{error}</p>;
  if (!chat) return <p className="muted">Loading the conversation…</p>;
  return (
    <Chat
      chat={chat}
      title={`Session ${session.number}: ${session.title}`}
      model={modelOrDefault(settings.model)}
      emptyHint="Plan this session with Scribe. Type / for commands, or @ to mention a session or the campaign summary."
      blocked={
        modelProblem && (
          <div className="panel">
            <p>{modelProblem}</p>
            <div className="buttons">
              <button type="button" onClick={onOpenModel}>
                Choose a model
              </button>
            </div>
          </div>
        )
      }
    />
  );
}

/**
 * Per session (`<campaign folder>#<number>`): the save a chat that was just
 * left still owes, so the next chat for that session loads what it saved
 * rather than racing it. Resolves once it has landed (or failed).
 */
const settling = new Map<string, Promise<void>>();

/** Model metadata for the header (name, context size, prices), fetched once per provider. */
const listings = new Map<string, Promise<ModelInfo[]>>();
function modelInfoFor(settings: Settings): Promise<ModelInfo | undefined> {
  const { baseUrl, apiKey, model } = resolveProvider(settings);
  let listing = listings.get(baseUrl);
  if (!listing) {
    listing = listModelInfos({ baseUrl, apiKey }).catch(() => {
      listings.delete(baseUrl);
      return [];
    });
    listings.set(baseUrl, listing);
  }
  return listing.then((models) => models.find((info) => info.id === model));
}

function NewSessionForm({ onCreate, onCancel }: { onCreate: (title: string) => Promise<void>; onCancel: () => void }) {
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
        <label htmlFor="session-title">Session title</label>
        <input id="session-title" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Into the Abbey" />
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
