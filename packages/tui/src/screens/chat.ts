import {
  BoxRenderable,
  RenderableEvents,
  ScrollBoxRenderable,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
} from "@opentui/core";
import { theme } from "../theme.ts";
import { createMarkdownSyntaxStyle } from "../markdown-style.ts";
import { makeTranscript, type TranscriptActivity } from "../components/transcript.ts";
import { makePrompt } from "../components/prompt.ts";
import { showConfirmDialog } from "../components/confirm-dialog.ts";
import { showEffortDialog } from "../components/effort-dialog.ts";
import { makeAskWidget, type AskWidget } from "../components/ask-widget.ts";
import { makeAutocomplete } from "../components/autocomplete.ts";
import { ChatController, type ChatControllerOptions, type ChatItem, type ChatModel, type ChatState } from "@scribe/core/chat/controller.ts";
import { formatDollars, formatTokenCount } from "@scribe/core/format.ts";
import type { ChatMessage } from "@scribe/core/provider/types.ts";
import type { AskAnswer } from "@scribe/core/agent/ask.ts";
import type { Screen } from "./screen.ts";

const DOUBLE_PRESS_MS = 750;
const QUIT_HINT = "Press Ctrl+C again to quit";
const BACK_HINT = "Press Escape again to go back";
const INTERRUPT_HINT = "Press Escape again to interrupt";
/** While a tool that was already running finishes. */
const STOPPING_HINT = "Stopping…";
/** For a conversation with no log. It takes longer to read, so the second press gets longer too. */
const LOSE_HINT = "This conversation isn't saved. Press Escape again to leave it.";
const LOSE_PRESS_MS = 2500;
/** Narrower than this, the model name is a stub not worth showing. */
const MIN_MODEL_WIDTH = 16;

/** What the conversation runs on is the controller's; the rest is how this screen shows it. */
export interface ChatScreenOptions extends Omit<ChatControllerOptions, "draft" | "finishAfterLeaving" | "now" | "onBack"> {
  /** Left of the title bar. Defaults to "Drafting Table". */
  title?: string;
  /** Shown in place of the transcript while the conversation is empty. */
  emptyHint?: string;
  /** Owns global keys when true; defaults to true for standalone chats. */
  isInputActive?: () => boolean;
  /** Notify an embedding owner when the prompt takes focus (including by mouse). */
  onInputFocus?: () => void;
  onStateChange?: (state: ChatState) => void;
  /** Request navigation away from the chat. The owner remains responsible for disposal. */
  onBack: () => void;
}

export interface ChatScreen extends Screen {
  setTitle(title: string): void;
  /** Answer with another model once any turn in flight has ended. */
  setModel(model: ChatModel): void;
  /** Whether making this chat again from its saved conversation would lose nothing (`ChatController.settled`). */
  readonly settled: boolean;
}

/**
 * The terminal's view of a `ChatController`: it draws what the controller
 * holds, and owns only what is the terminal's own — layout, focus, keys.
 */
export async function makeChatScreen(renderer: CliRenderer, options: ChatScreenOptions): Promise<ChatScreen> {
  const container = new BoxRenderable(renderer, {
    width: "100%",
    height: "100%",
    paddingLeft: 1,
    paddingRight: 1,
    paddingBottom: 1,
    flexDirection: "column",
  });

  const titleRow = new BoxRenderable(renderer, {
    flexDirection: "row",
    justifyContent: "space-between",
    width: "100%",
    // OpenTUI doesn't clip box borders at scroll edges. This opaque, fixed-height
    // band covers the bleed across the header and its top padding row.
    height: 2,
    paddingTop: 1,
    paddingBottom: 1,
    backgroundColor: theme.background,
    flexShrink: 0,
    zIndex: 1,
  });
  // The title says where you are, so it keeps its room: the model shrinks
  // first, and steps aside entirely once it would be cut to a stub.
  let titleContent = options.title ?? "Drafting Table";
  let modelContent = options.model ?? "";
  const titleText = new TextRenderable(renderer, {
    content: titleContent,
    fg: theme.accent,
    wrapMode: "none",
    truncate: true,
    flexShrink: 1,
    minWidth: 0,
  });
  titleRow.add(titleText);
  const modelText = new TextRenderable(renderer, {
    content: modelContent,
    fg: theme.textMuted,
    wrapMode: "none",
    truncate: true,
    flexShrink: 1000,
    minWidth: 0,
    marginLeft: 2,
  });
  if (options.model) titleRow.add(modelText);
  container.add(titleRow);

  function fitHeader(): void {
    if (!options.model || titleRow.isDestroyed) return;
    const room = titleRow.width - 2;
    modelText.visible = room >= titleContent.length + Math.min(modelContent.length, MIN_MODEL_WIDTH);
  }
  titleRow.onSizeChange = fitHeader;

  function updateModelHeader(): void {
    if (!options.model) return;
    const { modelInfo, lastUsage, effort, cost } = chat;
    const parts = [modelInfo?.name ?? chat.model ?? ""];
    if (effort) parts.push(`${effort} effort`);
    if (lastUsage) {
      const contextLength = modelInfo?.contextLength;
      parts.push(
        contextLength
          ? `${formatTokenCount(lastUsage.totalTokens)}/${formatTokenCount(contextLength)} ctx (${Math.min(100, Math.round((lastUsage.totalTokens / contextLength) * 100))}%)`
          : `${formatTokenCount(lastUsage.totalTokens)} tokens`,
      );
    }
    if (cost > 0) parts.push(formatDollars(cost));
    const content = parts.join("  |  ");
    if (content === modelContent) return;
    modelContent = content;
    modelText.content = content;
    fitHeader();
  }

  const syntaxStyle = createMarkdownSyntaxStyle();
  const scrollBox = new ScrollBoxRenderable(renderer, {
    width: "100%",
    flexGrow: 1,
    scrollY: true,
    stickyScroll: true,
    stickyStart: "bottom",
  });
  const transcript = makeTranscript(renderer, { syntaxStyle, showReasoning: options.showThinking ?? true });
  // UI-only, like a notice: it never reaches the model or the log.
  const emptyHint = new TextRenderable(renderer, {
    content: options.emptyHint ?? "",
    fg: theme.textMuted,
    wrapMode: "word",
    marginTop: 1,
    marginBottom: 1,
  });
  emptyHint.visible = options.emptyHint !== undefined;
  scrollBox.content.add(emptyHint);
  scrollBox.content.add(transcript.node);
  container.add(scrollBox);

  const prompt = makePrompt(renderer, { onSubmit: () => chat.send() });
  if (options.onInputFocus) {
    prompt.input.on(RenderableEvents.FOCUSED, options.onInputFocus);
  }
  // Messages sent mid-turn wait here, then go out together when the turn ends.
  const queueText = new TextRenderable(renderer, { content: "", fg: theme.textMuted, flexShrink: 0 });
  queueText.visible = false;
  container.add(queueText);
  container.add(prompt.node);

  // Turns can outlive the screen; guard access to destroyed renderables/styles.
  let disposed = false;

  function focusPrompt(): void {
    if (!options.isInputActive || options.isInputActive()) prompt.input.focus();
  }

  const chat = new ChatController({
    ...options,
    // The textarea holds the draft. Text put back in it is there to be edited.
    draft: {
      get: () => prompt.input.plainText,
      set: (text) => {
        if (text === "") {
          prompt.input.clear();
          return;
        }
        prompt.input.setText(text);
        prompt.input.cursorOffset = text.length;
        focusPrompt();
      },
    },
    finishAfterLeaving: true,
  });

  /** The notices and activities the transcript has a row for, and those rows while they can still change. */
  const pinned = new Set<ChatItem>();
  const live = new Map<ChatItem, TranscriptActivity>();
  let showsThinking = chat.showThinking;

  function updateTranscript(): void {
    if (showsThinking !== chat.showThinking) {
      showsThinking = chat.showThinking;
      transcript.setShowReasoning(showsThinking);
    }
    const rows = chat.rows();
    const shown = new Set(rows);
    for (const [item, row] of live) {
      if (shown.has(item)) continue;
      row.remove();
      live.delete(item);
      pinned.delete(item);
    }
    // Settled rows never go one by one: the conversation was cleared or reloaded.
    if (rows.length === 0 || [...pinned].some((item) => !shown.has(item))) {
      transcript.reset();
      pinned.clear();
      live.clear();
    }
    const messages: ChatMessage[] = [];
    for (const item of rows) {
      if (item.kind === "message") {
        messages.push(item.message);
        continue;
      }
      if (!pinned.has(item)) {
        pinned.add(item);
        // Rows append at the end, so the messages above this one go in first.
        transcript.sync(messages);
        if (item.kind === "notice") transcript.addNotice(item.text, item.tone);
        else live.set(item, transcript.beginActivity(item.activity.present, item.activity.past, item.activity.startedAt));
      }
      const row = live.get(item);
      if (item.kind === "notice" || !row) continue;
      row.setReasoning(item.activity.reasoning);
      if (item.activity.endedAt !== undefined) {
        row.finish(item.activity.endedAt);
        live.delete(item);
      }
    }
    transcript.sync(messages);
  }

  function updateQueueStrip(): void {
    const { queued } = chat;
    queueText.visible = queued.length > 0;
    if (queued.length === 0) return;
    const first = (queued[0] ?? "").split("\n")[0] ?? "";
    const more = queued.length > 1 ? ` (+${queued.length - 1} more)` : "";
    // Up belongs to an open question, so only offer it when the prompt is showing.
    queueText.content = `Queued: ${first}${more}${chat.question ? "" : " · ↑ to edit"}`;
  }

  let askWidget: AskWidget | null = null;
  /** Which question `askWidget` asks: the same one can be asked twice. */
  let askedId = 0;

  /** The question takes the prompt's place until it is answered. */
  function updateQuestion(): void {
    if (askWidget && (!chat.question || askedId !== chat.questionId)) {
      const widget = askWidget;
      askWidget = null;
      container.remove(widget.node);
      widget.node.destroyRecursively();
      prompt.node.visible = true;
      if (!chat.question) focusPrompt();
    }
    if (!chat.question || askWidget) return;
    // A click and keypress can both arrive before teardown: only the open widget answers.
    const answer = (given: AskAnswer | null): void => {
      if (askWidget === widget) chat.answer(given);
    };
    const widget = makeAskWidget(renderer, { question: chat.question, onSubmit: answer, onCancel: () => answer(null) });
    askWidget = widget;
    askedId = chat.questionId;
    prompt.node.visible = false;
    // Blur the hidden textarea to remove its terminal cursor.
    prompt.input.blur();
    // A hidden prompt takes no layout space, so the question fills its slot.
    container.add(widget.node);
    // An open dialog keeps the keyboard; closing it gives it to the question.
    if (!modalOpen && (!options.isInputActive || options.isInputActive())) widget.focus();
  }

  /** True while a dialog owns the keyboard. */
  let modalOpen = false;

  function updateDialog(): void {
    const { dialog } = chat;
    if (!dialog || modalOpen) return;
    modalOpen = true;
    const closed = (): void => {
      modalOpen = false;
      if (disposed) return;
      chat.closeDialog();
      if (!askWidget) focusPrompt();
      else if (!options.isInputActive || options.isInputActive()) askWidget.focus();
    };
    if (dialog.kind === "confirm-clear") {
      showConfirmDialog(renderer, {
        title: "Clear this conversation?",
        body: "The saved history is deleted. This can't be undone.",
        confirmLabel: "Clear",
        onConfirm: () => chat.clearConversation(),
        onClose: closed,
      });
      return;
    }
    let applying: Promise<void> = Promise.resolve();
    showEffortDialog(renderer, {
      current: dialog.current,
      onPick: (picked) => {
        applying = chat.chooseEffort(picked);
      },
      // The prompt waits for the save, so nothing is sent at the old level after a pick.
      onClose: () => void applying.then(closed),
    });
  }

  let shownState: ChatState | null = null;

  function update(): void {
    emptyHint.visible = options.emptyHint !== undefined && chat.messages.length === 0;
    updateTranscript();
    updateModelHeader();
    updateQueueStrip();
    if (shownState !== chat.state) {
      shownState = chat.state;
      options.onStateChange?.(chat.state);
    }
    updateQuestion();
    updateDialog();
    prompt.setEscape(chat.interruptible ? "interrupt" : "go back");
    // The press it asks for would do nothing once the reply has ended.
    if (pendingShortcut === null || (pendingShortcut === "interrupt" && !chat.interruptible)) showRestingHint();
  }

  /** The hint while no second press is awaited. */
  function showRestingHint(): void {
    prompt.setHint(chat.stopping ? STOPPING_HINT : undefined);
  }

  let pendingShortcut: "quit" | "back" | "interrupt" | null = null;
  let shortcutDeadline = 0;
  let shortcutTimer: ReturnType<typeof setTimeout> | undefined;

  chat.subscribe(update);
  // What there is before anything happens: a saved effort shows from the start.
  update();
  await chat.start();

  function disarmShortcut(): void {
    pendingShortcut = null;
    shortcutDeadline = 0;
    if (shortcutTimer !== undefined) {
      clearTimeout(shortcutTimer);
      shortcutTimer = undefined;
    }
    showRestingHint();
  }

  function armShortcut(shortcut: "quit" | "back" | "interrupt", hint: string, forMs = DOUBLE_PRESS_MS): void {
    disarmShortcut();
    pendingShortcut = shortcut;
    prompt.setHint(hint);
    shortcutDeadline = Date.now() + forMs;
    shortcutTimer = setTimeout(() => {
      shortcutTimer = undefined;
      pendingShortcut = null;
      shortcutDeadline = 0;
      if (!disposed) showRestingHint();
    }, forMs);
  }

  function handleInterrupt(): "handled" | "quit" {
    const now = Date.now();
    if (pendingShortcut === "quit" && shortcutDeadline > now) {
      disarmShortcut();
      return "quit";
    }

    // Preserve modal answers and the prompt hidden beneath them.
    if (!askWidget && !modalOpen) prompt.input.clear();
    armShortcut("quit", QUIT_HINT);
    return "handled";
  }

  /** Escape stops the reply while there is one, and leaves the chat when there isn't. */
  function handleEscape(): void {
    const now = Date.now();
    // Also when the reply has ended since the first press: this one wasn't meant to leave the chat.
    if (pendingShortcut === "interrupt" && shortcutDeadline > now) {
      disarmShortcut();
      chat.interrupt();
      return;
    }
    if (pendingShortcut === "back" && shortcutDeadline > now) {
      disarmShortcut();
      options.onBack();
      return;
    }
    if (chat.interruptible) {
      armShortcut("interrupt", INTERRUPT_HINT);
      return;
    }
    if (!options.chatLog && chat.messages.length > 0) armShortcut("back", LOSE_HINT, LOSE_PRESS_MS);
    else armShortcut("back", BACK_HINT);
  }

  const autocomplete = makeAutocomplete(renderer, {
    input: prompt.input,
    anchor: prompt.node,
    sources: chat.completionSources(),
  });

  const onKeypress = (key: KeyEvent): void => {
    if (options.isInputActive && !options.isInputActive()) return;

    // Let the confirmation dialog's later listener receive the key.
    if (modalOpen) {
      disarmShortcut();
      return;
    }

    // Escape dismisses the question; unclaimed keys reach its answer textarea.
    if (askWidget) {
      disarmShortcut();
      askWidget.handleKey(key);
      return;
    }

    // The popup gets Enter/Escape before submission or navigation.
    if (autocomplete.handleKey(key)) {
      disarmShortcut();
      return;
    }

    // Up on an empty prompt takes queued messages back for editing.
    if (key.name === "up" && chat.queued.length > 0 && prompt.input.plainText === "") {
      key.preventDefault();
      disarmShortcut();
      chat.editQueue();
      return;
    }

    if (key.name === "escape") {
      key.preventDefault();
      // A held key is not a deliberate second press when the terminal reports repeats.
      if (key.eventType === "repeat" || key.repeated) return;
      handleEscape();
      return;
    }

    // Ctrl+C is intercepted by the app; any other key cancels either pending shortcut.
    if (pendingShortcut !== null) disarmShortcut();
  };
  renderer.keyInput.on("keypress", onKeypress);

  function dispose(): Promise<void> {
    if (disposed) return chat.saved();
    disposed = true;
    disarmShortcut();
    chat.dispose();
    autocomplete.dispose();
    // Settle while the transcript is still alive; the owner destroys it afterward.
    for (const row of live.values()) row.finish();
    renderer.keyInput.off("keypress", onKeypress);
    syntaxStyle.destroy();
    return chat.saved();
  }

  return {
    node: container,
    focus: () => (askWidget ? askWidget.focus() : prompt.input.focus()),
    handleInterrupt,
    dispose,
    setModel: (model) => chat.setModel(model),
    get settled() {
      return chat.settled;
    },
    setTitle: (title) => {
      if (disposed) return;
      titleContent = title;
      titleText.content = title;
      fitHeader();
    },
  };
}
