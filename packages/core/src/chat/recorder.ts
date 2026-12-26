/**
 * A conversation as it is shown: its messages, and between them the rows that
 * are only for the reader (what Scribe is doing, and notices). It listens to an
 * agent run (`hooks`) and puts what happens in the order it should be read, for
 * every transcript there is: both apps' chats and ScribeBench's runs.
 */
import { ASK_USER_TOOL_NAME } from "../agent/ask.ts";
import type { AgentOptions } from "../agent/loop.ts";
import { toolLabel, toolPastLabel } from "../agent/tools/index.ts";
import type { ChatMessage } from "../provider/types.ts";

/** Anything but a message is UI-only: it reaches neither the model nor the log. */
export type TranscriptItem =
  | { kind: "message"; message: ChatMessage }
  | { kind: "activity"; activity: Activity }
  | { kind: "notice"; text: string; tone: "muted" | "danger" };

export interface Activity {
  present: string;
  past: string;
  startedAt: number;
  endedAt?: number;
  /** The reasoning streamed under a "thinking" row; grows in place. */
  reasoning: string;
  /** Shown only while it goes on: the row that follows it says what came of it. */
  transient?: boolean;
}

export type RecorderHooks = Required<
  Pick<AgentOptions, "onMessage" | "onText" | "onReasoning" | "onToolCallDelta" | "onTool" | "onToolEnd">
>;

export interface RecorderOptions {
  /** Called after every change, each streamed piece included. */
  onChange: () => void;
  /** What the rows of the model's own work say while they go on. */
  labels: { thinking: string; writing: string };
  now?: () => number;
}

export class TranscriptRecorder {
  /** The run's own message objects, which grow in place while they stream. */
  readonly messages: ChatMessage[] = [];
  /** In the order they appeared. Message items may hold messages since dropped: see `rows`. */
  private items: TranscriptItem[] = [];
  private live: Activity | null = null;
  /** `live` is a thinking row, which reasoning can stream under. */
  private thinking = false;
  private readonly now: () => number;

  constructor(private readonly options: RecorderOptions) {
    this.now = options.now ?? Date.now;
  }

  /** What to show, in order: messages dropped from `messages` left out. */
  rows(): TranscriptItem[] {
    const present = new Set(this.messages);
    return this.items.filter((item) => item.kind !== "message" || present.has(item.message));
  }

  /** Show another conversation in place of this one: a saved one, or none. */
  replace(messages: ChatMessage[]): void {
    this.messages.splice(0, this.messages.length, ...messages);
    this.items = messages.map((message) => ({ kind: "message", message }));
    this.live = null;
    this.thinking = false;
    this.options.onChange();
  }

  add(message: ChatMessage): void {
    this.messages.push(message);
    this.items.push({ kind: "message", message });
    this.options.onChange();
  }

  /** The same notice again while it is still the last row is shown once. */
  notice(text: string, tone: "muted" | "danger" = "muted"): void {
    const last = this.items.at(-1);
    if (last?.kind === "notice" && last.text === text && last.tone === tone) return;
    this.items.push({ kind: "notice", text, tone });
    this.options.onChange();
  }

  /** Whether a notice is the last thing that happened. */
  get endsInNotice(): boolean {
    return this.items.at(-1)?.kind === "notice";
  }

  /** The row that is going on, if any, is over. */
  endActivity(): void {
    const { live } = this;
    this.live = null;
    this.thinking = false;
    if (!live) return;
    live.endedAt = this.now();
    if (live.transient) this.items = this.items.filter((item) => item.kind !== "activity" || item.activity !== live);
    this.options.onChange();
  }

  /** For `runAgent`. A caller with something of its own to do wraps them. */
  readonly hooks: RecorderHooks = {
    // The run's own objects, so nothing is rebuilt when it ends.
    onMessage: (message) => {
      this.add(message);
      if (message.role === "assistant") this.beginThinking();
    },
    onText: (delta) => {
      this.endActivity();
      const last = this.messages.at(-1);
      if (last?.role !== "assistant") return;
      if (last.content.trim() === "") this.showLast(last);
      last.content += delta;
      this.options.onChange();
    },
    onReasoning: (delta) => {
      // Reasoning after the reply began gets a row of its own.
      if (!this.thinking) this.beginThinking();
      if (this.live) this.live.reasoning += delta;
      this.options.onChange();
    },
    // The model is writing a tool call, such as a whole plan to save: nothing else shows until it is done.
    onToolCallDelta: () => {
      if (!this.live?.transient) this.beginActivity(this.options.labels.writing, "Wrote", true);
    },
    onTool: (name) => {
      // The question and its answer row already stand for ask_user.
      if (name === ASK_USER_TOOL_NAME) this.endActivity();
      else this.beginActivity(toolLabel(name), toolPastLabel(name));
    },
    onToolEnd: () => this.endActivity(),
  };

  private beginActivity(present: string, past: string, transient = false): void {
    this.endActivity();
    this.live = { present, past, startedAt: this.now(), reasoning: "", ...(transient && { transient }) };
    this.items.push({ kind: "activity", activity: this.live });
    this.options.onChange();
  }

  private beginThinking(): void {
    this.beginActivity(this.options.labels.thinking, "Thought");
    this.thinking = true;
  }

  /**
   * A reply is announced empty, before the thinking that leads to it. Its row
   * goes last once it has text, so the thought reads above its reply.
   */
  private showLast(message: ChatMessage): void {
    const at = this.items.findLastIndex((item) => item.kind === "message" && item.message === message);
    if (at >= 0) this.items.push(...this.items.splice(at, 1));
  }
}
