import {
  BoxRenderable,
  MarkdownRenderable,
  TextAttributes,
  TextRenderable,
  type CliRenderer,
  type SyntaxStyle,
} from "@opentui/core";
import { theme } from "../theme.ts";
import { formatDuration, truncate } from "@scribe/core/format.ts";
import { makeAccentPanel } from "./ui.ts";
import { makeShimmerText, type ShimmerText } from "./shimmer-text.ts";
import { ASK_USER_TOOL_NAME, parseAskResult } from "@scribe/core/agent/ask.ts";
import { toolCallIds } from "@scribe/core/agent/loop.ts";
import type { TranscriptItem } from "@scribe/core/chat/recorder.ts";
import { cutOffNote } from "@scribe/core/provider/finish.ts";
import type { ChatMessage } from "@scribe/core/provider/types.ts";

export interface TranscriptOptions {
  /** Shared markdown theme. The caller owns it, including destroying it. */
  syntaxStyle: SyntaxStyle;
  /** Whether reasoning attached to activity rows shows; `setShowReasoning` changes it. Default true. */
  showReasoning?: boolean;
}

/** The row of an activity that is going on. */
interface ActivityRow {
  finish(endedAt: number): void;
  /**
   * The model's reasoning so far (the whole text each time, not a delta). The
   * row shows its headline (`reasoningHeadline`), dimmed after the label, and
   * its last few lines beneath (`reasoningTail`), both kept after `finish` so
   * the transcript doesn't jump. Hidden or shown with the rest by `setShowReasoning`.
   */
  setReasoning(text: string): void;
  /** Take the row away, and its block with it when nothing else is in it. */
  remove(): void;
}

/** A bold line on its own: how OpenAI-family models title each part of their reasoning summary. */
const TITLE_LINE = /^\*\*((?:(?!\*\*).)+)\*\*$/;

/** Drops markdown emphasis and code marks and folds whitespace, for a one-line label. */
function plainLine(text: string): string {
  return text.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
}

/** The title `line` is, or null when it is anything else ("**Goal:** draft it" included). */
function titleOf(line: string): string | null {
  const match = TITLE_LINE.exec(line.trim());
  return match ? plainLine(match[1]!) : null;
}

/** A line that has opened a bold run whose closing stars haven't arrived: a title still streaming in. */
function isOpenTitle(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("**") && !trimmed.slice(2).includes("**");
}

/** The first sentence of the first line, end stop dropped; nothing while that line is an unfinished title. */
function firstSentence(text: string): string {
  const start = text.search(/\S/);
  if (start < 0) return "";
  const end = text.indexOf("\n", start);
  const first = text.slice(start, end < 0 ? undefined : end);
  if (end < 0 && isOpenTitle(first)) return "";
  return plainLine(/^(.*?)[.!?](\s|$)/.exec(first)?.[1] ?? first);
}

/**
 * Reads an activity's headline as its reasoning grows: the latest complete
 * title, when the model writes them, else the first sentence. Lines already
 * read are never read again, so a long stream costs no more per delta than a
 * short one. Each call's text must extend the last one's — reasoning only
 * grows — and a shorter text starts over.
 */
export function makeHeadlineReader(): (text: string) => string {
  /** Where the lines not yet read begin; everything before ends in a newline. */
  let read = 0;
  /** The latest title among the lines already read. */
  let title: string | null = null;
  return (text) => {
    if (text.length < read) {
      read = 0;
      title = null;
    }
    for (let end = text.indexOf("\n", read); end >= 0; end = text.indexOf("\n", read)) {
      title = titleOf(text.slice(read, end)) ?? title;
      read = end + 1;
    }
    // The line still streaming counts once it is a whole title.
    return titleOf(text.slice(read)) ?? title ?? firstSentence(text);
  };
}

/** `makeHeadlineReader` for one whole text. A title still streaming shows nothing rather than a stub. */
export function reasoningHeadline(text: string): string {
  return makeHeadlineReader()(text);
}

/** How many lines of reasoning a live thinking row shows beneath itself. */
export const REASONING_TAIL_ROWS = 3;

/** Word-wraps one line to `width` columns, splitting a word longer than that. */
function wrapLine(line: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const word of line.split(" ")) {
    row = row === "" ? word : row.length + 1 + word.length <= width ? `${row} ${word}` : (rows.push(row), word);
    while (row.length > width) {
      rows.push(row.slice(0, width));
      row = row.slice(width);
    }
  }
  if (row !== "") rows.push(row);
  return rows;
}

/**
 * The last `rows` lines of reasoning as they'd wrap at `width`, without its
 * titles (the headline has those) or blank lines. Works back from the end and
 * stops once it has enough, so it reads only the lines it shows; a long
 * paragraph is wrapped whole, so its breaks don't shift as it grows.
 */
export function reasoningTail(text: string, width: number, rows: number = REASONING_TAIL_ROWS): string[] {
  if (width < 1 || rows < 1) return [];
  const tail: string[] = [];
  let end = text.length;
  while (end >= 0 && tail.length < rows) {
    const start = end > 0 ? text.lastIndexOf("\n", end - 1) + 1 : 0;
    const line = text.slice(start, end);
    const streamingTitle = end === text.length && isOpenTitle(line);
    if (titleOf(line) === null && !streamingTitle) {
      const plain = plainLine(line);
      if (plain !== "") tail.unshift(...wrapLine(plain, width));
    }
    end = start - 1;
  }
  return tail.slice(-rows);
}

export interface Transcript {
  node: BoxRenderable;
  /**
   * Show these rows, all of them each time (a `TranscriptRecorder`'s): the ones
   * already up are kept and brought up to date. Consecutive activities share a
   * block until a message or notice arrives.
   */
  show(rows: readonly TranscriptItem[]): void;
  /** Show or hide every activity's reasoning, earlier ones included. */
  setShowReasoning(show: boolean): void;
  reset(): void;
}

// sync reconciles messages but leaves pinned rows in place.
type Entry =
  | { kind: "message"; msg: ChatMessage; node: BoxRenderable; update: () => void }
  | { kind: "pinned"; node: BoxRenderable };

export function makeTranscript(renderer: CliRenderer, options: TranscriptOptions): Transcript {
  const node = new BoxRenderable(renderer, {
    width: "100%",
    flexDirection: "column",
    paddingRight: "1%",
  });
  const entries: Entry[] = [];
  const liveShimmers = new Set<ShimmerText>();
  let showReasoning = options.showReasoning ?? true;
  /** Each activity's reasoning view, repainted when `showReasoning` changes. */
  const reasoningViews = new Set<() => void>();

  let openGroup: BoxRenderable | null = null;

  // Derive ask_user results from call IDs without changing the wire/log format.
  // Cache by message count because streaming deltas only change final content.
  let cachedAskIds = new Set<string>();
  let cachedAt = -1;

  function askCallIds(messages: readonly ChatMessage[]): Set<string> {
    if (cachedAt === messages.length) return cachedAskIds;
    cachedAskIds = toolCallIds(messages, ASK_USER_TOOL_NAME);
    cachedAt = messages.length;
    return cachedAskIds;
  }

  /**
   * Empty assistant messages must stay hidden: `runAgent` announces them before
   * opening activity rows, and rendering one would split each activity block.
   */
  function visibleMessages(messages: readonly ChatMessage[]): ChatMessage[] {
    const askIds = askCallIds(messages);
    return messages.filter((msg) => {
      if (msg.role === "user" || msg.role === "assistant") return msg.content.trim() !== "";
      if (msg.role !== "tool") return false;
      return (
        msg.tool_call_id !== undefined &&
        askIds.has(msg.tool_call_id) &&
        parseAskResult(msg.content) !== null
      );
    });
  }

  function makeQuietBlock(): { node: BoxRenderable; body: BoxRenderable } {
    const blockNode = new BoxRenderable(renderer, {
      width: "100%",
      flexShrink: 0,
      marginTop: 1,
      border: ["left"],
      borderColor: theme.textMuted,
    });
    const body = new BoxRenderable(renderer, {
      width: "100%",
      flexDirection: "column",
      paddingLeft: 2,
      paddingRight: 2,
    });
    blockNode.add(body);
    return { node: blockNode, body };
  }

  function makeMessageEntry(msg: ChatMessage): Entry {
    if (msg.role === "tool") return makeAskEntry(msg);

    // Known only once the reply has ended.
    const cutOff = new TextRenderable(renderer, { content: "", fg: theme.danger, marginTop: 1, visible: false });
    const md = new MarkdownRenderable(renderer, {
      content: msg.content,
      width: "100%",
      syntaxStyle: options.syntaxStyle,
      fg: theme.text,
      internalBlockMode: "top-level",
      tableOptions: { style: "grid" },
      // Keep this on: disabling it waits for async highlighting and briefly blanks rows.
      streaming: true,
    });
    const update = (): void => {
      md.content = msg.content;
      if (msg.cutOff) cutOff.content = cutOffNote(msg.cutOff);
      cutOff.visible = msg.cutOff !== undefined;
    };
    if (msg.role === "user") {
      const { node: panelNode, panel } = makeAccentPanel(renderer);
      panel.add(md);
      return { kind: "message", msg, node: panelNode, update };
    }
    const rowNode = new BoxRenderable(renderer, { width: "100%", flexShrink: 0, marginTop: 1, flexDirection: "column" });
    rowNode.add(md);
    rowNode.add(cutOff);
    return { kind: "message", msg, node: rowNode, update };
  }

  function makeAskEntry(msg: ChatMessage): Entry {
    const parsed = parseAskResult(msg.content);
    const { node: blockNode, body } = makeQuietBlock();
    body.add(new TextRenderable(renderer, { content: parsed?.question ?? "", fg: theme.textMuted }));
    body.add(new TextRenderable(renderer, { content: `→ ${parsed?.answer ?? ""}`, fg: theme.accent }));
    return { kind: "message", msg, node: blockNode, update: () => {} };
  }

  function removeEntry(index: number): void {
    const entry = entries[index]!;
    node.remove(entry.node);
    entry.node.destroyRecursively();
    entries.splice(index, 1);
  }

  function pin(row: BoxRenderable): void {
    entries.push({ kind: "pinned", node: row });
    node.add(row);
  }

  function beginActivity(present: string, past: string, startedAt: number): ActivityRow {
    if (!openGroup) {
      const { node: blockNode, body } = makeQuietBlock();
      openGroup = body;
      pin(blockNode);
    }
    const shimmer = makeShimmerText(renderer, {
      text: `${present}…`,
      baseColor: theme.textMuted,
      edgeColor: theme.textDim,
      highlightColor: theme.flameCore,
    });
    // A column: the row, then the live tail of the reasoning under it.
    const activityNode = new BoxRenderable(renderer, { width: "100%", flexDirection: "column", flexShrink: 0 });
    // The label keeps its width; the reasoning's headline beside it is cut to fit
    // at its end (OpenTUI's own truncation cuts out the middle).
    const row = new BoxRenderable(renderer, { width: "100%", flexDirection: "row", flexShrink: 0 });
    shimmer.node.flexShrink = 0;
    row.add(shimmer.node);
    const headline = new TextRenderable(renderer, {
      content: "",
      fg: theme.textMuted,
      attributes: TextAttributes.ITALIC,
      flexShrink: 1,
      minWidth: 0,
      wrapMode: "none",
      visible: false,
    });
    row.add(headline);
    activityNode.add(row);
    // Indented by a padded box: a margin on the text itself mismeasures it.
    // Wrapped here rather than by OpenTUI, which can't show a text's last lines.
    const tailBox = new BoxRenderable(renderer, { width: "100%", paddingLeft: 2, flexShrink: 0, visible: false });
    const tailText = new TextRenderable(renderer, {
      content: "",
      fg: theme.textMuted,
      attributes: TextAttributes.ITALIC,
      wrapMode: "none",
    });
    tailBox.add(tailText);
    activityNode.add(tailBox);
    const group = openGroup;
    group.add(activityNode);
    liveShimmers.add(shimmer);

    let label = `${present}…`;
    let reasoningText = "";
    let title = "";
    const readHeadline = makeHeadlineReader();
    let settled = false;
    function paint(): void {
      if (activityNode.isDestroyed) return;
      headline.content = title ? truncate(` — ${title}`, Math.max(0, row.width - label.length)) : "";
      headline.visible = showReasoning && title !== "";
      const tail = showReasoning ? reasoningTail(reasoningText, activityNode.width - 2) : [];
      tailText.content = tail.join("\n");
      tailBox.visible = tail.length > 0;
    }
    // The row is laid out after its column, so each repaints what it measures.
    activityNode.onSizeChange = paint;
    row.onSizeChange = paint;
    reasoningViews.add(paint);

    return {
      finish(endedAt): void {
        if (settled) return;
        settled = true;
        liveShimmers.delete(shimmer);
        label = `${past} · ${formatDuration(endedAt - startedAt)}`;
        shimmer.stop(label);
        paint();
      },
      setReasoning(text): void {
        // `show` sends the whole text every time.
        if (activityNode.isDestroyed || text === reasoningText) return;
        reasoningText = text;
        title = readHeadline(text);
        paint();
      },
      remove(): void {
        if (activityNode.isDestroyed) return;
        settled = true;
        liveShimmers.delete(shimmer);
        shimmer.stop();
        reasoningViews.delete(paint);
        group.remove(activityNode);
        activityNode.destroyRecursively();
        if (group.getChildrenCount() > 0) return;
        if (openGroup === group) openGroup = null;
        removeEntry(entries.findIndex((entry) => entry.node === group.parent));
      },
    };
  }

  function setShowReasoning(show: boolean): void {
    showReasoning = show;
    for (const paint of reasoningViews) paint();
  }

  function addNotice(text: string, tone: "muted" | "danger"): void {
    openGroup = null;
    const { node: blockNode, body } = makeQuietBlock();
    body.add(
      new TextRenderable(renderer, {
        content: text,
        fg: tone === "danger" ? theme.danger : theme.textMuted,
      }),
    );
    pin(blockNode);
  }

  function reset(): void {
    openGroup = null;
    pinned.clear();
    live.clear();
    for (const shimmer of liveShimmers) shimmer.stop();
    liveShimmers.clear();
    reasoningViews.clear();
    for (let i = entries.length - 1; i >= 0; i--) removeEntry(i);
  }

  function nextMessageIndex(from: number): number {
    for (let i = from; i < entries.length; i++) {
      if (entries[i]!.kind === "message") return i;
    }
    return entries.length;
  }

  /**
   * Messages append or truncate and the visibility filter preserves order, so
   * surviving rows never need reordering. A previously empty assistant can
   * become visible later, which is why insertion is not always at the tail.
   */
  function sync(messages: readonly ChatMessage[]): void {
    const visible = visibleMessages(messages);
    const alive = new Set(visible);

    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.kind === "message" && !alive.has(entry.msg)) removeEntry(i);
    }

    let cursor = 0;
    for (const msg of visible) {
      const slot = nextMessageIndex(cursor);
      const held = entries[slot];
      if (held?.kind === "message" && held.msg === msg) {
        cursor = slot + 1;
        continue;
      }
      openGroup = null;
      const entry = makeMessageEntry(msg);
      if (slot === entries.length) {
        entries.push(entry);
        node.add(entry.node);
      } else {
        entries.splice(slot, 0, entry);
        node.insertBefore(entry.node, entries[slot + 1]?.node);
      }
      cursor = slot + 1;
    }

    for (const entry of entries) {
      if (entry.kind === "message") entry.update();
    }
  }

  /** The notices and activities that have a row, and those rows while they can still change. */
  const pinned = new Set<TranscriptItem>();
  const live = new Map<TranscriptItem, ActivityRow>();

  function show(rows: readonly TranscriptItem[]): void {
    const shown = new Set(rows);
    for (const [item, row] of live) {
      if (shown.has(item)) continue;
      row.remove();
      live.delete(item);
      pinned.delete(item);
    }
    // Settled rows never go one by one: the conversation was cleared or reloaded.
    if (rows.length === 0 || [...pinned].some((item) => !shown.has(item))) reset();
    const messages: ChatMessage[] = [];
    for (const item of rows) {
      if (item.kind === "message") {
        messages.push(item.message);
        continue;
      }
      if (!pinned.has(item)) {
        pinned.add(item);
        // Rows append at the end, so the messages above this one go in first.
        sync(messages);
        if (item.kind === "notice") addNotice(item.text, item.tone);
        else live.set(item, beginActivity(item.activity.present, item.activity.past, item.activity.startedAt));
      }
      const row = live.get(item);
      if (item.kind === "notice" || !row) continue;
      row.setReasoning(item.activity.reasoning);
      if (item.activity.endedAt !== undefined) {
        row.finish(item.activity.endedAt);
        live.delete(item);
      }
    }
    sync(messages);
  }

  return { node, show, setShowReasoning, reset };
}
