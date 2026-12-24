/**
 * A chat with Scribe on a page: makes the `ChatController`, loads its
 * conversation, shows it, and stops it when the page goes. What each kind of
 * chat runs with (its prompt, tools, log, commands) comes from its caller.
 */
import { useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { makeAskChannel, type AskChannel } from "@scribe/core/agent/ask.ts";
import { makeNames } from "@scribe/core/chat-setup.ts";
import { thinkingCommand, type ChatThinkingMode } from "@scribe/core/commands.ts";
import { errorMessage } from "@scribe/core/format.ts";
import type { NameService } from "@scribe/core/names/index.ts";
import { modelOrDefault } from "@scribe/core/provider/openai.ts";
import { showsThinking, THINKING_SETTINGS, type Settings } from "@scribe/core/store/settings.ts";
import { ChatController, type ChatControllerOptions } from "@scribe/core/chat/controller.ts";
import { CHAT_ENDED } from "../chat/leave.ts";
import { createWebProvider } from "../model/provider.ts";
import type { WebSettingsPatch } from "../model/settings.ts";
import { Chat, ChatHeader } from "./Chat.tsx";
import { modelBlocked, modelInfoFor } from "./chat-shell.tsx";

/** What a page with a chat is given by the app, and passes on. */
export interface ChatPageProps {
  settings: Settings;
  /** Save some settings; rejects when they couldn't be saved. */
  updateSettings: (patch: WebSettingsPatch) => Promise<void>;
  /** Why a chat can't run right now (no model chosen, key not connected), or null when it can. */
  modelProblem: string | null;
  /** The open chat, shared with the app so any way out asks first while it is mid-turn. */
  chatRef: { current: ChatController | null };
  /** The sign-in ended with unsaved text on the page: it stays up only to be copied. */
  ended: boolean;
  onOpenModel: () => void;
  onBack: () => void;
}

/** What a chat's caller makes it from. */
export interface ChatParts {
  /** The settings as they are now: effort and thinking change under an open chat. */
  settings: () => Settings;
  ask: AskChannel;
  names: NameService;
}

export type ChatSetup = Pick<ChatControllerOptions, "loadTurnContext" | "chatLog" | "completions" | "commands" | "onClear">;

export interface ScribeChatProps extends ChatPageProps {
  /** Which "show thinking" setting it follows. */
  mode: ChatThinkingMode;
  /** Called once per try at loading: another conversation needs another `key`. */
  setup: (parts: ChatParts) => ChatSetup;
  /** What the conversation is saved as, for one that is: opening it again waits for the last chat's save. */
  savedAs?: string;
  /** Told which controller is the conversation once it has loaded, and when it goes. */
  onChat: Dispatch<SetStateAction<ChatController | null>>;
  title: string;
  emptyHint: string;
  /** Buttons at the end of the header. */
  actions?: ReactNode;
  /** What to say while it loads, and before the reason when it can't. */
  loading: string;
  failed: string;
}

/**
 * Per `savedAs`: the save a chat that was just left still owes, so the next
 * chat for that conversation loads what it saved rather than racing it.
 * Resolves once it has landed (or failed).
 */
const settling = new Map<string, Promise<void>>();

export function ScribeChat(props: ScribeChatProps) {
  const { settings, modelProblem, ended, onOpenModel, title, emptyHint, actions, loading, failed } = props;
  const [chat, setChat] = useState<ChatController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(1);
  // The chat outlives a render: it reads the latest settings and callbacks through this.
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const { settings: start, mode, setup, savedAs, chatRef, onChat } = latest.current;
    const now = () => latest.current.settings;
    const names = makeNames(start);
    const ask = makeAskChannel();
    const { commands = [], ...context } = setup({ settings: now, ask, names });
    const controller = new ChatController({
      ...context,
      provider: createWebProvider(start),
      ask,
      commands: [
        ...commands,
        thinkingCommand({
          mode,
          get: () => showsThinking(now(), mode),
          set: (show) => latest.current.updateSettings({ [THINKING_SETTINGS[mode]]: show }),
        }),
      ],
      effort: {
        get: () => now().reasoningEffort,
        set: (effort) => latest.current.updateSettings({ reasoningEffort: effort }),
      },
      showThinking: showsThinking(start, mode),
      modelInfo: modelInfoFor(start),
      onBack: () => latest.current.onBack(),
    });
    let live = true;
    // A turn stopped by leaving this conversation may still be saving: load after it lands.
    const settled = (savedAs !== undefined && settling.get(savedAs)) || Promise.resolve();
    settled.then(() => controller.start()).then(
      () => {
        if (!live) return;
        chatRef.current = controller;
        setChat(controller);
        onChat(controller);
      },
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
      if (chatRef.current === controller) chatRef.current = null;
      onChat((current) => (current === controller ? null : current));
      const done = controller.stop();
      if (savedAs === undefined) return;
      settling.set(savedAs, done);
      void done.then(() => {
        if (settling.get(savedAs) === done) settling.delete(savedAs);
      });
    };
  }, [attempt]);

  // For a chat that loads after the sign-in ended; the app ends the one open then.
  useEffect(() => {
    if (ended) chat?.end(CHAT_ENDED);
  }, [ended, chat]);

  if (error !== null) {
    const retry = () => {
      setError(null);
      setAttempt(attempt + 1);
    };
    // The header stays: without the conversation, its buttons (deleting the session) still work.
    return (
      <section className="chat">
        <ChatHeader title={title} actions={actions} />
        <div className="chat-failed" role="alert">
          <p className="error">
            {failed}: {error}
          </p>
          <button type="button" onClick={retry}>
            Try again
          </button>
        </div>
      </section>
    );
  }
  if (!chat) return <p className="muted">{loading}</p>;
  return (
    <Chat
      chat={chat}
      title={title}
      model={modelOrDefault(settings.model)}
      emptyHint={emptyHint}
      blocked={modelBlocked(modelProblem, onOpenModel)}
      actions={actions}
    />
  );
}
