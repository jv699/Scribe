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
import { showsThinking, THINKING_SETTINGS, type Settings } from "@scribe/core/store/settings.ts";
import { ChatController, type ChatControllerOptions } from "@scribe/core/chat/controller.ts";
import type { UnsentText } from "@scribe/core/chat/unsent.ts";
import { CHAT_ENDED, type OpenPage } from "../chat/leave.ts";
import { followModel, webChatModel } from "../model/provider.ts";
import type { AccountSettings } from "../model/settings.ts";
import { Chat, ChatHeader } from "./Chat.tsx";
import { modelBlocked } from "./chat-shell.tsx";

/** What a page with a chat is given by the app, and passes on. */
export interface ChatPageProps {
  settings: AccountSettings;
  /** Why a chat can't run right now (no model chosen, key not connected), or null when it can. */
  modelProblem: string | null;
  /** Told which chat is open and what leaving would lose, so any way out asks first. */
  page: OpenPage;
  /** This account's prompts typed and not sent in chats that have closed. */
  unsent: UnsentText;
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

export type ChatSetup = Pick<ChatControllerOptions, "loadTurnContext" | "chatLog" | "completions" | "commands" | "onClear" | "unsent">;

export interface ScribeChatProps extends Omit<ChatPageProps, "unsent"> {
  /** Which "show thinking" setting it follows. */
  mode: ChatThinkingMode;
  /** Called once per try at loading: another conversation needs another `key`. */
  setup: (parts: ChatParts) => ChatSetup;
  /** What the conversation is saved as, for one that is: opening it again waits for the last chat's save. */
  savedAs?: string;
  /** Told which controller is the conversation once it has loaded, and when it goes. */
  onChat: Dispatch<SetStateAction<ChatController | null>>;
  title: ReactNode;
  emptyHint: string;
  /** Buttons at the end of the header. */
  actions?: ReactNode;
  /** What to say while it loads, and before the reason when it can't. */
  loading: string;
  failed: string;
}

export function ScribeChat(props: ScribeChatProps) {
  const { modelProblem, ended, onOpenModel, title, emptyHint, actions, loading, failed } = props;
  const [chat, setChat] = useState<ChatController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(1);
  // The chat outlives a render: it reads the latest callbacks through this.
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const { settings, mode, setup, savedAs, page, onChat } = latest.current;
    const now = settings.get;
    const names = makeNames(now());
    const ask = makeAskChannel();
    const { commands = [], ...context } = setup({ settings: now, ask, names });
    const controller = new ChatController({
      ...context,
      ...webChatModel(now()),
      ask,
      commands: [
        ...commands,
        thinkingCommand({
          mode,
          get: () => showsThinking(now(), mode),
          set: (show) => page.land(settings.updateNow({ [THINKING_SETTINGS[mode]]: show })),
        }),
      ],
      effort: {
        get: () => now().reasoningEffort,
        set: (effort) => page.land(settings.update({ reasoningEffort: effort })),
      },
      showThinking: showsThinking(now(), mode),
      onBack: () => latest.current.onBack(),
    });
    const stopFollowing = followModel(controller, settings);
    let live = true;
    // A turn stopped by leaving this conversation may still be saving: load after it lands.
    const settled = savedAs === undefined ? Promise.resolve() : page.landed(savedAs);
    settled.then(() => controller.start()).then(
      () => {
        if (!live) return;
        page.chat = controller;
        setChat(controller);
        onChat(controller);
      },
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
      stopFollowing();
      onChat((current) => (current === controller ? null : current));
      page.closeChat(controller, savedAs);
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
  if (!chat) {
    return (
      <section className="chat">
        <ChatHeader title={title} actions={actions} />
        <p className="muted chat-loading">{loading}</p>
      </section>
    );
  }
  return (
    <Chat
      chat={chat}
      title={title}
      emptyHint={emptyHint}
      blocked={modelBlocked(modelProblem, onOpenModel)}
      actions={actions}
    />
  );
}
