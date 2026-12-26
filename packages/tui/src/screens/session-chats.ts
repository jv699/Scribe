import type { CliRenderer, Renderable } from "@opentui/core";
import type { ChatState } from "@scribe/core/chat/controller.ts";
import type { SessionChatHost } from "./campaign-workspace.ts";
import type { ChatScreen } from "./chat.ts";

/**
 * The app's session chats. It outlives the campaign workspace that shows them,
 * so a chat left while Scribe is working stays whole — transcript, question,
 * prompt and all — and reopening its session shows that same chat again.
 */
export interface SessionChats {
  /**
   * The chat `id` names: the one still here, or the one `make` makes. A chat
   * talks to whoever opened it last, through the host given to `make`.
   */
  open(id: string, host: SessionChatHost, make: (host: SessionChatHost) => Promise<ChatScreen>): Promise<ChatScreen>;
  /**
   * `host` is done with the chat `open` gave it, which comes off the screen. Closed, unless
   * Scribe is still working or waiting on an answer in it. Nothing happens when
   * another host has opened the same chat since.
   */
  leave(host: SessionChatHost): void | Promise<void>;
  /** Every chat there is, open or left. */
  all(): ChatScreen[];
  /** The chats Scribe is working in, or waiting for an answer. `inUse`: the keyboard goes to this one. */
  working(): { inUse: boolean }[];
  /** What a chat nobody has open is doing. */
  leftState(id: string): ChatState;
  /** Called whenever `leftState` may have changed. */
  subscribe(listener: () => void): () => void;
  /** Close every chat, for quitting. Resolves once their last saves have settled. */
  dispose(): Promise<void>;
}

interface Entry {
  host: SessionChatHost | null;
  state: ChatState;
  made: Promise<ChatScreen>;
  /** `made`, once it is. */
  chat: ChatScreen | null;
}

export function makeSessionChats(renderer: CliRenderer): SessionChats {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  const changed = (): void => listeners.forEach((listener) => listener());

  function close(id: string, chat: ChatScreen): void | Promise<void> {
    entries.delete(id);
    const saved = chat.dispose?.();
    chat.node.destroyRecursively();
    return saved;
  }

  /** Keys must not reach a prompt that is off the screen. */
  function blurInside(node: Renderable): void {
    const focused = renderer.currentFocusedRenderable;
    for (let at: Renderable | null = focused; at; at = at.parent) {
      if (at === node) focused?.blur();
    }
  }

  function add(id: string, host: SessionChatHost, make: (host: SessionChatHost) => Promise<ChatScreen>): Entry {
    const toHost: SessionChatHost = {
      onBack: () => entry.host?.onBack(),
      isInputActive: () => entry.host?.isInputActive() ?? false,
      onInputFocus: () => entry.host?.onInputFocus(),
      onStateChange: (state) => {
        entry.state = state;
        if (entry.host) {
          entry.host.onStateChange(state);
          return;
        }
        // The chat is still in the middle of telling its listeners, so let it finish.
        if (state === "idle") queueMicrotask(() => closeSettled(id, entry));
        changed();
      },
    };
    const made = async (): Promise<ChatScreen> => {
      try {
        return (entry.chat = await make(toHost));
      } catch (error) {
        entries.delete(id);
        throw error;
      }
    };
    const entry: Entry = { host, state: "idle", chat: null, made: Promise.resolve().then(made) };
    entries.set(id, entry);
    return entry;
  }

  /** A left chat whose turn has ended goes, unless it holds something its saved conversation doesn't. */
  function closeSettled(id: string, entry: Entry): void {
    if (entries.get(id) === entry && !entry.host && entry.chat?.settled) void close(id, entry.chat);
  }

  return {
    open: async (id, host, make) => {
      let entry = entries.get(id);
      if (entry) entry.host = host;
      else entry = add(id, host, make);
      const chat = await entry.made;
      if (entry.host === host) {
        host.onStateChange(entry.state);
        changed();
      }
      return chat;
    },

    leave: (host) => {
      for (const [id, entry] of entries) {
        if (entry.host !== host) continue;
        entry.host = null;
        const { chat } = entry;
        if (!chat) return;
        blurInside(chat.node);
        chat.node.parent?.remove(chat.node);
        if (entry.state === "idle") return close(id, chat);
        changed();
        return;
      }
    },

    all: () => [...entries.values()].flatMap(({ chat }) => chat ?? []),

    working: () =>
      [...entries.values()]
        .filter(({ state }) => state !== "idle")
        .map(({ host }) => ({ inUse: host?.isInputActive() ?? false })),

    leftState: (id) => {
      const entry = entries.get(id);
      return entry && !entry.host ? entry.state : "idle";
    },

    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    dispose: async () => {
      const saves = [...entries.values()].map((entry) => entry.chat?.dispose?.());
      entries.clear();
      await Promise.all(saves);
    },
  };
}
