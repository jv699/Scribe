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
import { answerUnfinishedCalls, CALL_UNFINISHED, dropUnfinishedAssistant, runAgent, type AgentTool } from "@scribe/core/agent/loop.ts";
import { toolLabel, toolPastLabel } from "@scribe/core/agent/tools/index.ts";
import {
  ASK_USER_TOOL_NAME,
  type AskAnswer,
  type AskChannel,
  type AskQuestion,
} from "@scribe/core/agent/ask.ts";
import { tokenPrices, usageCost } from "@scribe/core/provider/pricing.ts";
import type { ChatMessage, ChatProvider, ModelInfo, ReasoningEffort, UsageInfo } from "@scribe/core/provider/types.ts";
import { errorMessage, formatDollars, formatTokenCount } from "@scribe/core/format.ts";
import type { Screen } from "./screen.ts";
import type { ChatCommand, ChatCommandContext } from "@scribe/core/commands.ts";
import type { CompletionSource } from "@scribe/core/completions.ts";

const DOUBLE_PRESS_MS = 750;
const QUIT_HINT = "Press Ctrl+C again to quit";
const BACK_HINT = "Press Escape again to go back";
/** Narrower than this, the model name is a stub not worth showing. */
const MIN_MODEL_WIDTH = 16;

export interface ChatLogStore {
  load(): Promise<ChatMessage[]>;
  save(messages: ChatMessage[]): Promise<void>;
}

export type ChatState = "idle" | "working" | "awaiting-answer";

/**
 * The reasoning effort setting, owned outside the screen (it is app-wide and
 * saved with the settings). Read before every request, so a change applies
 * from the next turn on.
 */
export interface ChatEffort {
  get(): ReasoningEffort | undefined;
  /** Persist a new level; undefined is the provider's default. */
  set(effort: ReasoningEffort | undefined): Promise<void>;
}

export interface ChatTurnContext {
  systemPrompt?: string;
  tools?: AgentTool[];
}

export interface ChatScreenOptions {
  provider: ChatProvider;
  /** Shown on the right of the title bar. */
  model?: string;
  /** Updates the header when metadata arrives; undefined keeps the model ID. */
  modelInfo?: Promise<ModelInfo | undefined>;
  /** Left of the title bar. Defaults to "Drafting Table". */
  title?: string;
  /** Shown in place of the transcript while the conversation is empty. */
  emptyHint?: string;
  /** Show the model's reasoning under its "thinking" rows. Default true. */
  showThinking?: boolean;
  systemPrompt?: string;
  /** Non-empty tools enable the agent loop; otherwise use plain streaming. */
  tools?: AgentTool[];
  /** Reload mutable context immediately before each submitted turn. */
  loadTurnContext?: () => Promise<ChatTurnContext>;
  chatLog?: ChatLogStore;
  /** Must be the same channel passed to the tools' ToolContext. */
  ask?: AskChannel;
  /** Added alongside the built-in slash commands. */
  completions?: CompletionSource[];
  /** Screen-specific slash commands, listed after the built-in ones. */
  commands?: ChatCommand[];
  /** Owns global keys when true; defaults to true for standalone chats. */
  isInputActive?: () => boolean;
  /** Notify an embedding owner when the prompt takes focus (including by mouse). */
  onInputFocus?: () => void;
  onStateChange?: (state: ChatState) => void;
  /** Request navigation away from the chat. The owner remains responsible for disposal. */
  onBack: () => void;
  /** Sends reasoning effort and adds /effort to change it; omitted, the provider decides. */
  effort?: ChatEffort;
}

export interface ChatScreen extends Screen {
  setTitle(title: string): void;
}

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

  let modelInfo: ModelInfo | undefined;
  let lastUsage: UsageInfo | null = null;
  let cumulativeCost = 0;

  function updateModelHeader(): void {
    if (!options.model) return;
    const parts = [modelInfo?.name ?? options.model];
    const effort = options.effort?.get();
    if (effort) parts.push(`${effort} effort`);
    if (lastUsage) {
      const contextLength = modelInfo?.contextLength;
      parts.push(
        contextLength
          ? `${formatTokenCount(lastUsage.totalTokens)}/${formatTokenCount(contextLength)} ctx (${Math.min(100, Math.round((lastUsage.totalTokens / contextLength) * 100))}%)`
          : `${formatTokenCount(lastUsage.totalTokens)} tokens`,
      );
      if (cumulativeCost > 0) parts.push(formatDollars(cumulativeCost));
    }
    modelContent = parts.join("  |  ");
    modelText.content = modelContent;
    fitHeader();
  }

  function recordUsage(usage: UsageInfo): void {
    lastUsage = usage;
    const prices = tokenPrices(modelInfo);
    if (prices) cumulativeCost += usageCost(prices, usage);
    updateModelHeader();
  }

  // A saved effort shows from the start, before any usage arrives.
  updateModelHeader();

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

  const prompt = makePrompt(renderer, { onSubmit: () => void send() });
  if (options.onInputFocus) {
    prompt.input.on(RenderableEvents.FOCUSED, options.onInputFocus);
  }
  // Messages sent mid-turn wait here, then go out together when the turn ends.
  const queueText = new TextRenderable(renderer, { content: "", fg: theme.textMuted, flexShrink: 0 });
  queueText.visible = false;
  container.add(queueText);
  container.add(prompt.node);

  const messages: ChatMessage[] = [];
  let busy = false;
  let queued: string[] = [];
  /** A prompt turn whose text is still in the prompt while its context loads. */
  let preparingPrompt = false;
  // Turns can outlive the screen; guard access to destroyed renderables/styles.
  let disposed = false;

  function setState(state: ChatState): void {
    if (!disposed) options.onStateChange?.(state);
  }
  setState("idle");

  if (options.modelInfo) {
    void options.modelInfo.then((info) => {
      if (disposed) return;
      modelInfo = info;
      updateModelHeader();
    });
  }

  function render(): void {
    if (disposed) return;
    emptyHint.visible = options.emptyHint !== undefined && messages.length === 0;
    transcript.sync(messages);
  }

  /** What the log holds as far as this chat knows, serialized: what it last loaded or saved. */
  let logged = "[]";

  if (options.chatLog) {
    messages.push(...(await options.chatLog.load()));
    logged = JSON.stringify(messages);
    render();
  }

  /** Save the conversation, if it has a log that doesn't hold it already. */
  async function save(conversation: ChatMessage[] = messages): Promise<void> {
    const serialized = JSON.stringify(conversation);
    if (!options.chatLog || serialized === logged) return;
    await options.chatLog.save(conversation);
    logged = serialized;
  }

  /** The save made on the way out, which a turn still running waits for before its own. */
  let leavingSave: Promise<void> = Promise.resolve();

  /**
   * A turn that outlived the screen saves what it went on to do, unless the
   * session was opened again and has saved since: that conversation wins.
   */
  async function saveAfterLeaving(): Promise<void> {
    if (!options.chatLog) return;
    await leavingSave;
    if (JSON.stringify(await options.chatLog.load()) === logged) await save();
  }

  function updateQueueStrip(): void {
    if (disposed) return;
    queueText.visible = queued.length > 0;
    if (queued.length === 0) return;
    const first = (queued[0] ?? "").split("\n")[0] ?? "";
    const more = queued.length > 1 ? ` (+${queued.length - 1} more)` : "";
    // Up belongs to an open question, so only offer it when the prompt is showing.
    queueText.content = `Queued: ${first}${more}${askWidget ? "" : " · ↑ to edit"}`;
  }

  /** Empty the queue, returning its messages merged into one, or null if it was empty. */
  function takeQueue(): string | null {
    if (queued.length === 0) return null;
    const text = queued.join("\n\n");
    queued = [];
    updateQueueStrip();
    return text;
  }

  /**
   * Hand text back to the prompt alongside any draft there: ahead of it by
   * default (queued text was typed first), after it when the draft is older.
   */
  function restoreToPrompt(text: string, draftFirst = false): void {
    if (disposed) return;
    const draft = prompt.input.plainText.trim();
    const restored = draft === "" ? text : draftFirst ? `${draft}\n\n${text}` : `${text}\n\n${draft}`;
    prompt.input.setText(restored);
    prompt.input.cursorOffset = restored.length;
    if (!options.isInputActive || options.isInputActive()) prompt.input.focus();
  }

  let live: TranscriptActivity | null = null;
  /** The reasoning streamed under the open "thinking" row, if that is what is open. */
  let thinking: { text: string } | null = null;

  function beginActivity(present: string, past: string): void {
    if (disposed) return;
    live?.finish();
    live = transcript.beginActivity(present, past);
    thinking = null;
  }

  function endActivity(): void {
    live?.finish();
    live = null;
    thinking = null;
  }

  function beginThinking(): void {
    beginActivity("Scribe is thinking", "Thought");
    thinking = { text: "" };
  }

  /** Reasoning goes under the thinking row; one arriving after the reply began opens a new row. */
  function appendReasoning(delta: string): void {
    if (disposed) return;
    if (!thinking) beginThinking();
    if (!thinking || !live) return;
    thinking.text += delta;
    live.setReasoning(thinking.text);
  }

  function appendStreamed(delta: string): void {
    endActivity();
    const last = messages[messages.length - 1];
    if (last?.role === "assistant" && !last.tool_calls) last.content += delta;
    else messages.push({ role: "assistant", content: delta });
    render();
  }

  let askWidget: AskWidget | null = null;

  function presentQuestion(question: AskQuestion): Promise<AskAnswer | null> {
    return new Promise<AskAnswer | null>((resolve) => {
      let settled = false;
      const finish = (answer: AskAnswer | null): void => {
        // A click and keypress can both arrive before teardown.
        if (settled) return;
        settled = true;
        closeQuestion();
        resolve(answer);
      };

      const widget = makeAskWidget(renderer, {
        question,
        onSubmit: finish,
        onCancel: () => finish(null),
      });
      askWidget = widget;
      updateQueueStrip();

      setState("awaiting-answer");

      endActivity();

      prompt.node.visible = false;
      // Blur the hidden textarea to remove its terminal cursor.
      prompt.input.blur();
      // A hidden prompt takes no layout space, so the question fills its slot.
      container.add(widget.node);
      if (!options.isInputActive || options.isInputActive()) widget.focus();
    });
  }

  function closeQuestion(): void {
    const widget = askWidget;
    if (!widget) return;
    askWidget = null;
    container.remove(widget.node);
    widget.node.destroyRecursively();
    prompt.node.visible = true;
    if (disposed) return;
    updateQueueStrip();
    setState(busy ? "working" : "idle");
    if (!options.isInputActive || options.isInputActive()) prompt.input.focus();
  }

  const detachAsk = options.ask?.attach(presentQuestion);

  /** True while the clear-confirmation dialog owns the keyboard. */
  let modalOpen = false;

  let pendingShortcut: "quit" | "back" | null = null;
  let shortcutDeadline = 0;
  let shortcutTimer: ReturnType<typeof setTimeout> | undefined;

  function disarmShortcut(): void {
    pendingShortcut = null;
    shortcutDeadline = 0;
    if (shortcutTimer !== undefined) {
      clearTimeout(shortcutTimer);
      shortcutTimer = undefined;
    }
    prompt.setHint();
  }

  function armShortcut(shortcut: "quit" | "back", hint: string): void {
    disarmShortcut();
    pendingShortcut = shortcut;
    prompt.setHint(hint);
    shortcutDeadline = Date.now() + DOUBLE_PRESS_MS;
    shortcutTimer = setTimeout(() => {
      shortcutTimer = undefined;
      pendingShortcut = null;
      shortcutDeadline = 0;
      if (!disposed) prompt.setHint();
    }, DOUBLE_PRESS_MS);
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

  function handleBack(): void {
    const now = Date.now();
    if (pendingShortcut === "back" && shortcutDeadline > now) {
      disarmShortcut();
      leave();
      return;
    }
    armShortcut("back", BACK_HINT);
  }

  function leave(): void {
    options.onBack();
  }

  /** A history that couldn't be saved says so in the transcript; the chat carries on. */
  function saveFailed(error: unknown): void {
    if (!disposed) transcript.addNotice(`Couldn't save this conversation: ${errorMessage(error)}`, "danger");
  }

  function clearConversation(): void {
    messages.length = 0;
    // reset() destroys UI-only activity rows; discard the handle first.
    live = null;
    thinking = null;
    transcript.reset();
    render();
    void save().catch(saveFailed);
  }

  function confirmClear(): void {
    modalOpen = true;
    showConfirmDialog(renderer, {
      title: "Clear this conversation?",
      body: "The saved history is deleted. This can't be undone.",
      confirmLabel: "Clear",
      onConfirm: clearConversation,
      onClose: () => {
        modalOpen = false;
        prompt.input.focus();
      },
    });
  }

  function chooseEffort(effort: ChatEffort): void {
    modalOpen = true;
    let applying: Promise<void> = Promise.resolve();
    showEffortDialog(renderer, {
      current: effort.get(),
      onPick: (picked) => {
        applying = applyEffort(effort, picked);
      },
      // The prompt waits for the save, so nothing is sent at the old level after a pick.
      onClose: () =>
        void applying.then(() => {
          modalOpen = false;
          if (!disposed) prompt.input.focus();
        }),
    });
  }

  /** Never rejects: a failed save is a notice. */
  async function applyEffort(effort: ChatEffort, picked: ReasoningEffort | undefined): Promise<void> {
    if (picked === effort.get()) return;
    try {
      await effort.set(picked);
    } catch (err) {
      commandContext.notice(`Couldn't save the reasoning effort: ${errorMessage(err)}`, "danger");
      return;
    }
    if (disposed) return;
    updateModelHeader();
    commandContext.notice(
      picked
        ? `Reasoning effort set to ${picked} for every chat.`
        : "Reasoning effort set to Default for every chat: the provider decides.",
    );
  }

  const commandContext: ChatCommandContext = {
    send: (text) => {
      // An async command can finish after the user has left.
      if (disposed) return;
      if (busy) refuseBusy("send that");
      else void submit(text, "command");
    },
    notice: (text, tone) => {
      if (!disposed) transcript.addNotice(text, tone);
    },
    hasMessages: () => messages.length > 0,
    setShowThinking: (show) => {
      if (!disposed) transcript.setShowReasoning(show);
    },
  };

  function refuseBusy(what: string): void {
    transcript.addNotice(`Can't ${what} while Scribe is working — wait for the reply.`);
  }

  async function runCommand(command: ChatCommand): Promise<void> {
    if (busy && !command.whileBusy) {
      refuseBusy(`run /${command.name}`);
      return;
    }
    try {
      await command.run(commandContext);
    } catch (err) {
      commandContext.notice(`/${command.name} failed: ${errorMessage(err)}`, "danger");
    }
  }

  /**
   * The built-ins act on the chat, not the message, and never reach the model;
   * they live here because every chat has them. Screen commands come in through
   * `options.commands` and may start a turn through their context's `send`.
   */
  const effortSetting = options.effort;
  const commands: ChatCommand[] = [
    { name: "clear", description: "Start this conversation over", run: confirmClear },
    // An in-flight turn outlives the screen, so leaving mid-turn is safe.
    { name: "back", description: "Leave the chat", whileBusy: true, run: leave },
    // Not whileBusy: a turn ending (or asking) under the dialog would take focus from it.
    ...(effortSetting
      ? [{ name: "effort", description: "How long the model thinks before answering", run: () => chooseEffort(effortSetting) }]
      : []),
    ...(options.commands ?? []),
  ];

  const slashCommands: CompletionSource = {
    trigger: "/",
    atStartOnly: true,
    items: (query) => {
      const needle = query.toLowerCase();
      return commands
        .filter((command) => command.name.startsWith(needle))
        .map((command) => ({
          label: `/${command.name}`,
          description: command.description,
          run: () => void runCommand(command),
        }));
    },
  };

  const autocomplete = makeAutocomplete(renderer, {
    input: prompt.input,
    anchor: prompt.node,
    sources: [slashCommands, ...(options.completions ?? [])],
  });

  async function send(): Promise<void> {
    const text = prompt.input.plainText.trim();
    if (text === "") return;
    // That text is already on its way; a second Enter must not queue a copy.
    if (preparingPrompt) return;
    if (busy) {
      queued.push(text);
      prompt.input.clear();
      updateQueueStrip();
      return;
    }
    await submit(text, "prompt");
  }

  /**
   * Prompt turns clear the prompt once the turn starts; command and queue turns
   * leave any draft alone. A queue turn that can't start goes back to the prompt.
   */
  async function submit(text: string, origin: "prompt" | "command" | "queue"): Promise<void> {
    busy = true;
    preparingPrompt = origin === "prompt";
    setState("working");
    let turnContext: ChatTurnContext = {};
    try {
      turnContext = (await options.loadTurnContext?.()) ?? {};
    } catch (err) {
      busy = false;
      preparingPrompt = false;
      if (disposed) return;
      setState("idle");
      // Context that just failed to load would fail again, so nothing queued is sent;
      // it goes back to the prompt in the order it was typed. A prompt turn's text never left.
      const rest = takeQueue();
      if (origin === "queue") restoreToPrompt(rest === null ? text : `${text}\n\n${rest}`);
      else if (rest !== null) restoreToPrompt(rest, origin === "prompt");
      transcript.addNotice(
        `Couldn't prepare this turn: ${errorMessage(err)}`,
        "danger",
      );
      if (!options.isInputActive || options.isInputActive()) prompt.input.focus();
      return;
    }
    preparingPrompt = false;
    if (disposed) return;
    if (origin === "prompt") prompt.input.clear();
    messages.push({ role: "user", content: text });
    const configuredTools = turnContext.tools ?? options.tools;
    const systemPrompt = turnContext.systemPrompt ?? options.systemPrompt;
    const agentTools = configuredTools && configuredTools.length > 0 ? configuredTools : null;
    // Read once per turn: a change made mid-turn applies from the next one.
    const reasoningEffort = options.effort?.get();
    // The agent loop supplies its own assistant messages through onMessage.
    if (!agentTools) messages.push({ role: "assistant", content: "" });
    render();

    let failed = false;
    try {
      if (agentTools) {
        const result = await runAgent(
          {
            provider: options.provider,
            ...(systemPrompt !== undefined ? { systemPrompt } : {}),
            tools: agentTools,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            onText: (delta) => appendStreamed(delta),
            onReasoning: (delta) => appendReasoning(delta),
            // Preserve message identity so the final splice reuses rendered rows.
            onMessage: (message) => {
              messages.push(message);
              render();
              // Render before pinning activity so it lands after the preceding
              // answer. The announced assistant message is still empty/invisible.
              if (message.role === "assistant") beginThinking();
            },
            onTool: (name) => {
              // The question widget and Q&A row already represent ask_user.
              if (name === ASK_USER_TOOL_NAME) {
                endActivity();
                return;
              }
              beginActivity(toolLabel(name), toolPastLabel(name));
            },
            // onMessage starts thinking again, avoiding spurious rows between tools.
            onToolEnd: () => endActivity(),
            onUsage: (usage) => recordUsage(usage),
          },
          // onMessage mutates messages during the turn, so pass a snapshot.
          messages.slice(),
        );
        messages.splice(0, messages.length, ...result.messages.filter((m) => m.role !== "system"));
      } else {
        // Keep the system prompt out of the transcript and saved log.
        const context: ChatMessage[] =
          systemPrompt && systemPrompt.trim() !== ""
            ? [{ role: "system", content: systemPrompt }, ...messages]
            : messages;
        beginThinking();
        for await (const event of options.provider.streamChat(context, reasoningEffort ? { reasoningEffort } : {})) {
          if (event.type === "text") appendStreamed(event.delta);
          else if (event.type === "reasoning") {
            const last = messages[messages.length - 1];
            if (last?.role === "assistant") last.reasoning = (last.reasoning ?? "") + event.delta;
            appendReasoning(event.delta);
          } else if (event.type === "usage") recordUsage(event.usage);
        }
      }
    } catch (err) {
      failed = true;
      dropUnfinishedAssistant(messages);
      answerUnfinishedCalls(messages);
      if (disposed) return;
      endActivity();
      transcript.addNotice(`Error: ${errorMessage(err)}`, "danger");
    } finally {
      if (!disposed) {
        endActivity();
        render();
        // Stay busy through the save, so anything sent meanwhile queues behind
        // what is already queued instead of jumping ahead of it.
        try {
          await save();
        } catch (error) {
          // Persisting history must not break the turn, but it must not fail unseen.
          saveFailed(error);
        }
      } else {
        // Nowhere left to say so.
        await saveAfterLeaving().catch(() => {});
      }
      busy = false;
      if (!disposed) {
        // Read the queue only now: Up may have emptied it during the save.
        const next = takeQueue();
        // A provider that just failed would likely fail again; let the user resend.
        if (next !== null && failed) restoreToPrompt(next);
        // Going straight into the queued turn stays "working" rather than flickering idle.
        if (next !== null && !failed) void submit(next, "queue");
        else setState("idle");
      }
    }
  }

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
    if (key.name === "up" && queued.length > 0 && prompt.input.plainText === "") {
      key.preventDefault();
      disarmShortcut();
      const text = takeQueue();
      if (text !== null) restoreToPrompt(text);
      return;
    }

    if (key.name === "escape") {
      key.preventDefault();
      // A held key is not a deliberate second press when the terminal reports repeats.
      if (key.eventType === "repeat" || key.repeated) return;
      handleBack();
      return;
    }

    // Ctrl+C is intercepted by the app; any other key cancels either pending shortcut.
    if (pendingShortcut !== null) disarmShortcut();
  };
  renderer.keyInput.on("keypress", onKeypress);

  let disposeRan = false;
  function dispose(): void {
    if (disposeRan) return;
    disposeRan = true;
    disposed = true;
    disarmShortcut();
    // Detaching declines pending questions so the agent turn can finish.
    detachAsk?.();
    autocomplete.dispose();
    // Settle while the transcript is still alive; the owner destroys it afterward.
    endActivity();
    renderer.keyInput.off("keypress", onKeypress);
    syntaxStyle.destroy();
    // A turn still running keeps `messages`, and may never finish if the app
    // quits: save a copy that can be resumed as it stands.
    const sofar = structuredClone(messages);
    dropUnfinishedAssistant(sofar);
    answerUnfinishedCalls(sofar, CALL_UNFINISHED);
    // Nowhere left to say so; every turn's save already did.
    if (sofar.length > 0) leavingSave = save(sofar).catch(() => {});
  }

  return {
    node: container,
    focus: () => (askWidget ? askWidget.focus() : prompt.input.focus()),
    handleInterrupt,
    dispose,
    setTitle: (title) => {
      if (disposed) return;
      titleContent = title;
      titleText.content = title;
      fitHeader();
    },
  };
}
