/**
 * A chat's behavior, with no UI: a state machine both apps' chats render (the
 * terminal's `screens/chat.ts`, the web's `ui/Chat.tsx`). It owns the
 * conversation (`messages`, mirrored from `runAgent` by reference), the
 * UI-only rows (activities and notices), the prompt draft, the queue of
 * messages sent mid-turn, the open question, and the slash commands. A view
 * subscribes, shows what it finds here, and calls back what the user does.
 *
 * What leaving mid-turn does is the host's choice (`finishAfterLeaving`). By
 * default the turn is stopped, what it had done is saved, and any tool call it
 * never reached is recorded as not run (`answerUnfinishedCalls`), so the
 * conversation resumes cleanly.
 */
import {
  answerUnfinishedCalls,
  CALL_UNFINISHED,
  dropUnfinishedAssistant,
  runAgent,
  type AgentTool,
} from "../agent/loop.ts";
import { toolLabel, toolPastLabel } from "../agent/tools/index.ts";
import { ASK_USER_TOOL_NAME, type AskAnswer, type AskChannel, type AskQuestion } from "../agent/ask.ts";
import type { ChatCommand, ChatCommandContext } from "../commands.ts";
import type { CompletionSource } from "../completions.ts";
import { errorMessage } from "../format.ts";
import { isConflict } from "../platform/fs.ts";
import { errorFields, log, since } from "../platform/logger.ts";
import { tokenPrices, usageCost } from "../provider/pricing.ts";
import type { ChatMessage, ChatProvider, ModelInfo, ReasoningEffort, UsageInfo } from "../provider/types.ts";

export type ChatState = "idle" | "working" | "awaiting-answer";

export interface ChatLogStore {
  load(): Promise<ChatMessage[]>;
  /** A `ConflictError` when the log isn't what this chat last loaded or saved. */
  save(messages: ChatMessage[]): Promise<void>;
}

/** The reasoning effort setting, owned outside the chat. Read once per turn. */
export interface ChatEffort {
  get(): ReasoningEffort | undefined;
  /** Save a new level; undefined is the provider's default. */
  set(effort: ReasoningEffort | undefined): Promise<void>;
}

export interface ChatTurnContext {
  systemPrompt?: string;
  tools?: AgentTool[];
}

/** Where the prompt's text lives, for a view whose own text field holds it. */
export interface ChatDraft {
  get(): string;
  set(text: string): void;
}

/** What answers a chat's turns. */
export interface ChatModel {
  provider: ChatProvider;
  /** The model's ID, for a view to show until `modelInfo` gives its name. */
  model?: string;
  modelInfo?: Promise<ModelInfo | undefined>;
}

export interface ChatControllerOptions extends ChatModel {
  systemPrompt?: string;
  tools?: AgentTool[];
  /** Reload mutable context just before each turn. */
  loadTurnContext?: () => Promise<ChatTurnContext>;
  chatLog?: ChatLogStore;
  /** Must be the same channel the tools were given. */
  ask?: AskChannel;
  completions?: CompletionSource[];
  /** Screen-specific slash commands, listed after the built-ins. */
  commands?: ChatCommand[];
  effort?: ChatEffort;
  showThinking?: boolean;
  /** The conversation was cleared: let go of whatever outside the chat belonged to it. */
  onClear?: () => void;
  /** `/back`. The owner decides what leaving means and calls `dispose`. */
  onBack?: () => void;
  /** Omitted, the controller holds the draft. */
  draft?: ChatDraft;
  /**
   * Let a turn in flight carry on after `dispose` and save what came of it,
   * rather than stopping it: for a host that outlives its chat screens.
   */
  finishAfterLeaving?: boolean;
  /** For tests. */
  now?: () => number;
}

/** A UI-only row: never a `ChatMessage`, so it reaches neither the model nor the log. */
export type ChatItem =
  | { kind: "message"; message: ChatMessage }
  | { kind: "activity"; activity: Activity }
  | { kind: "notice"; text: string; tone: "muted" | "danger" };

export interface Activity {
  present: string;
  past: string;
  startedAt: number;
  endedAt?: number;
  /** The reasoning streamed under a "thinking" row. */
  reasoning: string;
  /** Shown only while it goes on: the row that follows it says what came of it. */
  transient?: boolean;
}

/** A dialog the view must show; the controller waits for the matching call. */
export type ChatDialog = { kind: "confirm-clear" } | { kind: "effort"; current: ReasoningEffort | undefined };

const CHANGED_ELSEWHERE =
  "This conversation was changed somewhere else (another window, tab or device), so what was said here since isn't saved. " +
  "Copy anything you want to keep, then type /reload to see it as it is now.";

/** Below a reply the user interrupted. */
export const INTERRUPTED = "Interrupted. What should Scribe do next?";

function draftHere(): ChatDraft {
  let text = "";
  return { get: () => text, set: (next) => void (text = next) };
}

export class ChatController {
  readonly messages: ChatMessage[] = [];
  /** Messages and UI rows in the order they appeared. Message rows may hold messages since dropped: see `rows`. */
  private items: ChatItem[] = [];
  queued: string[] = [];
  state: ChatState = "idle";
  question: AskQuestion | null = null;
  /** Bumped for every question presented, so a view can tell a repeated question from the same one. */
  questionId = 0;
  dialog: ChatDialog | null = null;
  showThinking: boolean;
  modelInfo: ModelInfo | undefined;
  private using: ChatModel;
  /** Replies of the model in use that ended before its prices were known; null once they are. */
  private uncosted: UsageInfo[] | null = null;
  /** Set mid-turn: a turn ends on the model it began with. */
  private nextModel: ChatModel | null = null;
  /** The latest request's, which says how full the context is; null for a conversation nothing was asked in yet. */
  lastUsage: UsageInfo | null = null;
  cost = 0;
  /**
   * The saved conversation was changed somewhere else, so nothing said here is
   * saved until `reload`, and nothing more can be said.
   */
  changedElsewhere = false;
  /** Why nothing more can be said or saved here, once `end` was called. What is here stays to be read and copied. */
  ended: string | null = null;

  private readonly builtInAndOwn: ChatCommand[];
  private readonly prompt: ChatDraft;
  private busy = false;
  private preparingPrompt = false;
  private disposed = false;
  /** There is a turn to interrupt: not once it is over and only being saved. */
  private running = false;
  /** The turn was interrupted, and ends once the tool it is running, if any, returns. */
  stopping = false;
  private live: Activity | null = null;
  private thinking = false;
  private answerQuestion: ((answer: AskAnswer | null) => void) | null = null;
  private detachAsk: (() => void) | undefined;
  private abort: AbortController | null = null;
  /** The turn in flight (it resolves once its save is done), or null. */
  private turn: Promise<void> | null = null;
  /** What the log holds as far as this chat knows, serialized: what it last loaded or saved. */
  private logged = "[]";
  /** The latest save, which may still be on its way. */
  private lastSave: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private version = 0;
  private readonly now: () => number;

  constructor(private readonly options: ChatControllerOptions) {
    this.now = options.now ?? Date.now;
    this.prompt = options.draft ?? draftHere();
    this.showThinking = options.showThinking ?? true;
    const effort = options.effort;
    this.builtInAndOwn = [
      { name: "clear", description: "Start this conversation over", run: () => this.openDialog({ kind: "confirm-clear" }) },
      { name: "back", description: "Leave the chat", whileBusy: true, run: () => options.onBack?.() },
      ...(effort
        ? [{ name: "effort", description: "How long the model thinks before answering", run: () => this.openDialog({ kind: "effort", current: effort.get() }) }]
        : []),
      ...(options.commands ?? []),
    ];
    this.detachAsk = options.ask?.attach((question) => this.presentQuestion(question));
    this.using = options;
    this.loadModelInfo();
  }

  /** The model in use, by ID. */
  get model(): string | undefined {
    return this.using.model;
  }

  /** Answer with another model from the next turn on. */
  setModel(model: ChatModel): void {
    if (this.busy) {
      this.nextModel = model;
      return;
    }
    this.nextModel = null;
    this.using = model;
    this.modelInfo = undefined;
    this.loadModelInfo();
    this.changed();
  }

  private loadModelInfo(): void {
    const { using } = this;
    const waiting: UsageInfo[] = [];
    this.uncosted = using.modelInfo ? waiting : null;
    void using.modelInfo?.then((info) => {
      if (this.disposed) return;
      // Even when another model has taken over since: these are this one's.
      for (const usage of waiting) this.addCost(info, usage);
      if (this.using === using) {
        this.modelInfo = info;
        this.uncosted = null;
      }
      this.changed();
    });
  }

  private endTurn(): void {
    this.busy = false;
    this.running = false;
    this.stopping = false;
    if (this.nextModel) this.setModel(this.nextModel);
  }

  /** Load the saved conversation. Call once, before showing the chat. */
  async start(): Promise<void> {
    if (!this.options.chatLog) return;
    const saved = await this.options.chatLog.load();
    if (!this.disposed) this.show(saved);
  }

  /** Replace what is here with the conversation as it is saved now. The draft stays. */
  async reload(): Promise<void> {
    if (!this.options.chatLog) return;
    if (this.busy) {
      this.refuseBusy("reload");
      return;
    }
    let saved: ChatMessage[];
    try {
      saved = await this.options.chatLog.load();
    } catch (error) {
      this.notice(`Couldn't reload this conversation: ${errorMessage(error)}`, "danger");
      return;
    }
    if (!this.disposed) this.show(saved);
  }

  private show(saved: ChatMessage[]): void {
    this.messages.splice(0, this.messages.length, ...saved);
    this.items = saved.map((message) => ({ kind: "message", message }));
    this.logged = JSON.stringify(saved);
    this.lastUsage = null;
    this.changedElsewhere = false;
    this.changed();
  }

  // ── Subscription (React's useSyncExternalStore) ──

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Changes whenever anything a view shows changes, including text streaming into a message. */
  getVersion = (): number => this.version;

  private changed(): void {
    if (this.disposed) return;
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** What the transcript shows, in order: the dropped messages of a failed turn left out. */
  rows(): ChatItem[] {
    const present = new Set(this.messages);
    return this.items.filter((item) => item.kind !== "message" || present.has(item.message));
  }

  get isBusy(): boolean {
    return this.busy;
  }

  /** Whether there is anything here that is saved nowhere: a turn running, text in the prompt, or messages its log doesn't hold. */
  get unsaved(): boolean {
    return this.busy || this.draft !== "" || JSON.stringify(this.messages) !== this.logged;
  }

  /**
   * Whether loading the saved conversation again would show all there is here:
   * nothing unsaved, and no notice at the end (a turn that failed says so only
   * there).
   */
  get settled(): boolean {
    return !this.unsaved && this.items.at(-1)?.kind !== "notice";
  }

  /** Whether a reply is still being written, so a view can hold back what needs all of it. */
  isStreaming(message: ChatMessage): boolean {
    // Tool calls land once the text is complete, so a reply waiting on its tools is finished.
    return this.abort !== null && message.role === "assistant" && !message.tool_calls && message === this.messages[this.messages.length - 1];
  }

  get effort(): ReasoningEffort | undefined {
    return this.options.effort?.get();
  }

  /** The slash commands that can be used now. */
  get commands(): ChatCommand[] {
    if (!this.changedElsewhere) return this.builtInAndOwn;
    const reload = { name: "reload", description: "See this conversation as it is now", run: () => this.reload() };
    return [reload, ...this.builtInAndOwn];
  }

  /** The slash commands as a completion source, then the screen's own sources. */
  completionSources(): CompletionSource[] {
    const slash: CompletionSource = {
      trigger: "/",
      atStartOnly: true,
      items: (query) => {
        const needle = query.toLowerCase();
        return this.commands
          .filter((command) => command.name.startsWith(needle))
          .map((command) => ({
            label: `/${command.name}`,
            description: command.description,
            run: () => void this.runCommand(command),
          }));
      },
    };
    return [slash, ...(this.options.completions ?? [])];
  }

  // ── The prompt ──

  get draft(): string {
    return this.prompt.get();
  }

  setDraft(text: string): void {
    this.prompt.set(text);
    this.changed();
  }

  /**
   * Enter in the prompt. A draft that is exactly a known `/command` runs it;
   * anything else is a message, queued if a turn is in flight.
   */
  send(): void {
    const text = this.draft.trim();
    if (text === "" || this.preparingPrompt) return;
    if (this.ended !== null) {
      this.notice(this.ended, "danger");
      return;
    }
    const command = /^\/(\S+)$/.exec(text) && this.commands.find((c) => `/${c.name}` === text);
    if (command) {
      this.setDraft("");
      void this.runCommand(command);
      return;
    }
    if (this.busy) {
      this.queued.push(text);
      this.setDraft("");
      return;
    }
    if (this.changedElsewhere) this.sayChangedElsewhere();
    else void this.submit(text, "prompt");
  }

  /** Whether `interrupt` would stop something now. */
  get interruptible(): boolean {
    return this.running && !this.stopping && !this.disposed && this.ended === null;
  }

  /**
   * Stop the turn in flight and stay in the chat. What it has done is kept and
   * saved; a tool already running finishes, and nothing after it runs. What
   * was queued comes back to the prompt, since it was written for a reply that
   * won't come. What is sent from here on goes out once the turn has ended.
   */
  interrupt(): void {
    if (!this.interruptible) return;
    this.stopping = true;
    this.editQueue();
    // Before the question goes, so the turn doesn't carry on without an answer.
    this.abort?.abort(new Error(INTERRUPTED));
    this.answer(null);
    this.changed();
  }

  /** Up on an empty prompt: queued messages come back for editing. Returns whether it took any. */
  editQueue(): boolean {
    const text = this.takeQueue();
    if (text === null) return false;
    this.restoreToPrompt(text);
    return true;
  }

  private takeQueue(): string | null {
    if (this.queued.length === 0) return null;
    const text = this.queued.join("\n\n");
    this.queued = [];
    this.changed();
    return text;
  }

  /** Text back into the prompt beside any draft: ahead of it unless the draft is older. */
  private restoreToPrompt(text: string, draftFirst = false): void {
    const draft = this.draft.trim();
    this.setDraft(draft === "" ? text : draftFirst ? `${draft}\n\n${text}` : `${text}\n\n${draft}`);
  }

  // ── Questions (ask_user) ──

  private presentQuestion(question: AskQuestion): Promise<AskAnswer | null> {
    return new Promise((resolve) => {
      this.endActivity();
      this.question = question;
      this.questionId++;
      this.answerQuestion = (answer) => {
        this.question = null;
        this.answerQuestion = null;
        this.setState(this.busy ? "working" : "idle");
        resolve(answer);
      };
      this.setState("awaiting-answer");
    });
  }

  /** The user's answer to the open question, or null to dismiss it. */
  answer(answer: AskAnswer | null): void {
    this.answerQuestion?.(answer);
  }

  // ── Commands and dialogs ──

  private readonly commandContext: ChatCommandContext = {
    send: (text) => {
      if (this.disposed) return;
      if (this.ended !== null) this.notice(this.ended, "danger");
      else if (this.busy) this.refuseBusy("send that");
      else if (this.changedElsewhere) this.sayChangedElsewhere();
      else void this.submit(text, "command");
    },
    notice: (text, tone) => this.notice(text, tone),
    hasMessages: () => this.messages.length > 0,
    setShowThinking: (show) => {
      this.showThinking = show;
      this.changed();
    },
  };

  async runCommand(command: ChatCommand): Promise<void> {
    if (this.busy && !command.whileBusy) {
      this.refuseBusy(`run /${command.name}`);
      return;
    }
    try {
      await command.run(this.commandContext);
    } catch (error) {
      this.notice(`/${command.name} failed: ${errorMessage(error)}`, "danger");
    }
  }

  private openDialog(dialog: ChatDialog): void {
    this.dialog = dialog;
    this.changed();
  }

  closeDialog(): void {
    this.dialog = null;
    this.changed();
  }

  /** The clear confirmation's Clear: the saved history goes too. */
  clearConversation(): void {
    this.dialog = null;
    // A view may leave the prompt usable under the question. The turn would
    // bring back what was cleared: its messages, and the plan it saves or opens.
    if (this.busy) {
      this.refuseBusy("clear");
      this.changed();
      return;
    }
    // It would delete messages this chat has never shown.
    if (this.changedElsewhere) {
      this.sayChangedElsewhere();
      this.changed();
      return;
    }
    this.messages.length = 0;
    this.items = [];
    this.lastUsage = null;
    this.live = null;
    this.thinking = false;
    this.options.onClear?.();
    this.changed();
    void this.save().catch((error) => this.saveFailed(error));
  }

  /**
   * Save the conversation, if it has a log that doesn't hold it already (on the
   * web every save is a network write) and that is still the one seen here.
   */
  private save(conversation: ChatMessage[] = this.messages): Promise<void> {
    const serialized = JSON.stringify(conversation);
    if (!this.options.chatLog || this.changedElsewhere || this.ended !== null || serialized === this.logged) return Promise.resolve();
    const before = this.logged;
    this.logged = serialized;
    this.lastSave = this.write(this.options.chatLog, conversation).catch((error) => {
      if (this.logged === serialized) this.logged = before;
      throw error;
    });
    return this.lastSave;
  }

  private async write(chatLog: ChatLogStore, conversation: ChatMessage[]): Promise<void> {
    const about = { messages: conversation.length, leaving: this.disposed };
    const started = performance.now();
    try {
      await chatLog.save(conversation);
      log("chat.saved", { ...about, ms: since(started) });
    } catch (error) {
      // The only trace of a save that fails on the way out: there is no transcript left to say so in.
      log("chat.save-failed", { ...about, ms: since(started), ...errorFields(error) });
      throw error;
    }
  }

  /** The effort picker's choice. Never rejects: a failed save is a notice. */
  async chooseEffort(picked: ReasoningEffort | undefined): Promise<void> {
    const effort = this.options.effort;
    if (!effort || picked === effort.get()) {
      this.closeDialog();
      return;
    }
    try {
      await effort.set(picked);
    } catch (error) {
      this.dialog = null;
      this.notice(`Couldn't save the reasoning effort: ${errorMessage(error)}`, "danger");
      return;
    }
    this.dialog = null;
    this.notice(
      picked ? `Reasoning effort set to ${picked} for every chat.` : "Reasoning effort set to Default for every chat: the provider decides.",
    );
  }

  // ── Transcript rows ──

  notice(text: string, tone: "muted" | "danger" = "muted"): void {
    if (this.disposed) return;
    // The same notice hammered while it is still the last row is shown once.
    const last = this.items[this.items.length - 1];
    if (last?.kind === "notice" && last.text === text && last.tone === tone) return;
    this.items.push({ kind: "notice", text, tone });
    this.changed();
  }

  private refuseBusy(what: string): void {
    this.notice(`Can't ${what} while Scribe is working — wait for the reply.`);
  }

  private sayChangedElsewhere(): void {
    this.notice(CHANGED_ELSEWHERE, "danger");
  }

  private saveFailed(error: unknown): void {
    if (isConflict(error)) {
      this.changedElsewhere = true;
      this.sayChangedElsewhere();
      return;
    }
    this.notice(`Couldn't save this conversation: ${errorMessage(error)}`, "danger");
  }

  private beginActivity(present: string, past: string, transient = false): void {
    if (this.disposed) return;
    this.endActivity();
    this.live = { present, past, startedAt: this.now(), reasoning: "", ...(transient && { transient }) };
    this.items.push({ kind: "activity", activity: this.live });
    this.thinking = false;
    this.changed();
  }

  private endActivity(): void {
    const live = this.live;
    if (live) {
      live.endedAt = this.now();
      if (live.transient) this.items = this.items.filter((item) => item.kind !== "activity" || item.activity !== live);
      this.live = null;
      this.changed();
    }
    this.thinking = false;
  }

  private beginThinking(): void {
    this.beginActivity("Scribe is thinking", "Thought");
    this.thinking = true;
  }

  /** The model is writing a tool call, such as a whole plan to save: nothing else shows until it is done. */
  private beginWriting(): void {
    if (!this.live?.transient) this.beginActivity("Scribe is writing", "Wrote", true);
  }

  private appendReasoning(delta: string): void {
    if (this.disposed) return;
    if (!this.thinking) this.beginThinking();
    if (!this.live) return;
    this.live.reasoning += delta;
    this.changed();
  }

  private appendStreamed(delta: string): void {
    this.endActivity();
    const last = this.messages[this.messages.length - 1];
    if (last?.role === "assistant" && !last.tool_calls) {
      if (last.content.trim() === "") this.showLast(last);
      last.content += delta;
    } else this.pushMessage({ role: "assistant", content: delta });
    this.changed();
  }

  private pushMessage(message: ChatMessage): void {
    this.messages.push(message);
    this.items.push({ kind: "message", message });
  }

  /**
   * A reply is announced empty, before the thinking that leads to it. Its row
   * goes last once it has text, so the thought reads above its reply.
   */
  private showLast(message: ChatMessage): void {
    const at = this.items.findLastIndex((item) => item.kind === "message" && item.message === message);
    if (at >= 0) this.items.push(...this.items.splice(at, 1));
  }

  private recordUsage(usage: UsageInfo): void {
    this.lastUsage = usage;
    if (this.uncosted) this.uncosted.push(usage);
    else this.addCost(this.modelInfo, usage);
    this.changed();
  }

  private addCost(info: ModelInfo | undefined, usage: UsageInfo): void {
    const prices = tokenPrices(info);
    if (prices) this.cost += usageCost(prices, usage);
  }

  private setState(state: ChatState): void {
    this.state = state;
    this.changed();
  }

  // ── Turns ──

  /**
   * A prompt turn clears the draft once it starts; command and queue turns
   * leave the draft alone. A queue turn that can't start goes back to the prompt.
   */
  private submit(text: string, origin: "prompt" | "command" | "queue"): Promise<void> {
    const turn = this.runTurn(text, origin);
    this.turn = turn;
    void turn.finally(() => {
      if (this.turn === turn) this.turn = null;
    });
    return turn;
  }

  private async runTurn(text: string, origin: "prompt" | "command" | "queue"): Promise<void> {
    this.busy = true;
    this.running = true;
    this.preparingPrompt = origin === "prompt";
    const sent = this.draft;
    this.setState("working");
    const started = performance.now();
    // Both ends are logged: a turn that hangs has only the first.
    log("chat.turn-start", { origin, messages: this.messages.length });
    let turnContext: ChatTurnContext = {};
    try {
      turnContext = (await this.options.loadTurnContext?.()) ?? {};
      if (this.ended !== null) throw new Error(this.ended);
      if (this.stopping) throw new Error(INTERRUPTED);
    } catch (error) {
      const interrupted = this.stopping && this.ended === null;
      log("chat.turn-end", { outcome: interrupted ? "interrupted" : "not-prepared", ms: since(started), ...(!interrupted && errorFields(error)) });
      this.preparingPrompt = false;
      this.endTurn();
      if (this.disposed) return;
      this.setState("idle");
      // It would fail again, so nothing queued is sent: it goes back to the prompt in typed order.
      const rest = this.takeQueue();
      if (origin === "queue") this.restoreToPrompt(rest === null ? text : `${text}\n\n${rest}`);
      else if (rest !== null) this.restoreToPrompt(rest, origin === "prompt");
      if (interrupted) this.notice(INTERRUPTED);
      else this.notice(`Couldn't prepare this turn: ${errorMessage(error)}`, "danger");
      return;
    }
    this.preparingPrompt = false;
    if (this.disposed) {
      this.endTurn();
      return;
    }
    // Only what was sent goes: the prompt can be typed in while the turn is prepared.
    if (origin === "prompt") this.setDraft(this.draft.startsWith(sent) ? this.draft.slice(sent.length).trimStart() : this.draft);
    this.pushMessage({ role: "user", content: text });
    const tools = turnContext.tools ?? this.options.tools ?? [];
    const systemPrompt = turnContext.systemPrompt ?? this.options.systemPrompt;
    const reasoningEffort = this.options.effort?.get();
    this.changed();

    const abort = new AbortController();
    this.abort = abort;
    let failed = false;
    try {
      const result = await runAgent(
        {
          provider: this.using.provider,
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
          tools,
          signal: abort.signal,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          onText: (delta) => this.appendStreamed(delta),
          onReasoning: (delta) => this.appendReasoning(delta),
          // Same objects as the result's, so nothing is rebuilt at the end.
          onMessage: (message) => {
            this.pushMessage(message);
            this.changed();
            if (message.role === "assistant") this.beginThinking();
          },
          onToolCallDelta: () => this.beginWriting(),
          onTool: (name) => {
            // The question and its answer row already stand for ask_user.
            if (name === ASK_USER_TOOL_NAME) this.endActivity();
            else this.beginActivity(toolLabel(name), toolPastLabel(name));
          },
          onToolEnd: () => this.endActivity(),
          onUsage: (usage) => this.recordUsage(usage),
        },
        this.messages.slice(),
      );
      this.messages.splice(0, this.messages.length, ...result.messages.filter((m) => m.role !== "system"));
      log("chat.turn-end", { outcome: "done", ms: since(started), messages: this.messages.length });
    } catch (error) {
      failed = true;
      if (abort.signal.aborted) log("chat.turn-end", { outcome: this.stopping ? "interrupted" : "stopped", ms: since(started) });
      else log("chat.turn-end", { outcome: "failed", ms: since(started), ...errorFields(error) });
      dropUnfinishedAssistant(this.messages);
      answerUnfinishedCalls(this.messages);
      if (!this.disposed) {
        this.endActivity();
        // `ended` and the notice below already say why the turn stopped.
        if (this.ended === null && !this.stopping) this.notice(`Error: ${errorMessage(error)}`, "danger");
      }
    } finally {
      this.abort = null;
      this.endActivity();
      const interrupted = this.stopping;
      this.running = false;
      this.stopping = false;
      if (interrupted && this.ended === null) this.notice(INTERRUPTED);
      this.changed();
      // Saved even when the chat was left mid-turn: what the turn did is kept, unless
      // the conversation was opened again and has saved since. That one wins.
      // Still busy through the save, so anything sent meanwhile queues.
      try {
        await this.save();
      } catch (error) {
        this.saveFailed(error);
      }
      this.endTurn();
      if (!this.disposed) {
        const next = this.takeQueue();
        // A provider that just failed would likely fail again, a conversation changed
        // somewhere else has to be reloaded, and an ended one is over: let the user resend.
        const held = (failed && !interrupted) || this.changedElsewhere || this.ended !== null;
        if (next !== null && held) this.restoreToPrompt(next);
        if (next !== null && !held) void this.submit(next, "queue");
        else this.setState("idle");
      }
    }
  }

  /**
   * The conversation can't go on (the account it is saved in has gone, say),
   * but stays on screen with its draft, to be copied. A turn in flight is
   * stopped, and nothing more is sent or saved. An open question stays too: it
   * may hold a typed answer.
   */
  end(why: string): void {
    if (this.disposed || this.ended !== null) return;
    this.ended = why;
    this.dialog = null;
    // Queued before what is in the prompt was typed, and shown in full only there.
    this.editQueue();
    this.abort?.abort(new Error(why));
    this.changed();
  }

  /**
   * Leave the chat. An open question is dismissed. A turn in flight is stopped
   * and saves what it had done, or with `finishAfterLeaving` carries on.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.detachAsk?.();
    if (this.abort && !this.options.finishAfterLeaving) {
      this.abort.abort(new Error("Stopped: you left the chat."));
      return;
    }
    // A turn that carries on keeps `messages`, and may never finish if the app
    // quits: save a copy that can be resumed as it stands.
    const sofar = structuredClone(this.messages);
    dropUnfinishedAssistant(sofar);
    answerUnfinishedCalls(sofar, CALL_UNFINISHED);
    // Nowhere left to say so; every turn's save already did.
    if (sofar.length > 0) void this.save(sofar).catch(() => {});
  }

  /** Resolves once the latest save has landed or failed. Never rejects. */
  saved(): Promise<void> {
    return this.lastSave.catch(() => {});
  }

  /**
   * `dispose`, then wait until whatever the chat still had to save is saved.
   * With `finishAfterLeaving` that takes as long as the turn does. Never rejects.
   */
  async stop(): Promise<void> {
    this.dispose();
    await this.turn?.catch(() => {});
    await this.saved();
  }
}
