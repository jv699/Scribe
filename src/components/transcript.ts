import {
  BoxRenderable,
  MarkdownRenderable,
  TextAttributes,
  TextRenderable,
  type CliRenderer,
  type SyntaxStyle,
} from "@opentui/core";
import { theme } from "../theme.ts";
import { formatDuration, truncate } from "../format.ts";
import { makeAccentPanel } from "./ui.ts";
import { makeShimmerText, type ShimmerText } from "./shimmer-text.ts";
import { ASK_USER_TOOL_NAME, parseAskResult } from "../agent/ask.ts";
import { toolCallIds } from "../agent/loop.ts";
import type { ChatMessage } from "../provider/types.ts";

export interface TranscriptOptions {
  /** Shared markdown theme. The caller owns it, including destroying it. */
  syntaxStyle: SyntaxStyle;
  /** Whether reasoning attached to activity rows shows; `setShowReasoning` changes it. Default true. */
  showReasoning?: boolean;
}

export interface TranscriptActivity {
  /** `endedAt` lets a replayed activity keep its real duration. */
  finish(endedAt?: number): void;
  /**
   * The model's reasoning so far (the whole text each time, not a delta). The
   * row shows its headline (`reasoningHeadline`), dimmed after the label, and
   * its last few lines beneath (`reasoningTail`), both kept after `finish` so
   * the transcript doesn't jump. Hidden or shown with the rest by `setShowReasoning`.
   */
  setReasoning(text: string): void;
}

/** A bold line on its own: how OpenAI-family models title each part of their reasoning summary. */
const TITLE_LINE = /^[ \t]*\*\*(.+?)\*\*[ \t]*$/gm;

/** Drops markdown emphasis and code marks and folds whitespace, for a one-line label. */
function plainLine(text: string): string {
  return text.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
}

/**
 * The one line an activity row shows for its reasoning: the latest complete
 * bold title, when the model writes them, else the first sentence (its end
 * stop dropped). A title still streaming shows nothing rather than a stub.
 */
export function reasoningHeadline(text: string): string {
  const titles = [...text.matchAll(TITLE_LINE)];
  const title = titles.at(-1)?.[1];
  if (title !== undefined) return plainLine(title);
  const first = text.trim().split("\n")[0] ?? "";
  if (first.startsWith("**")) return "";
  const sentence = /^(.*?)[.!?](\s|$)/.exec(first)?.[1] ?? first;
  return plainLine(sentence);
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
 * titles (the headline has those) or blank lines. Works back from the end, so
 * a long stream costs no more per delta than a short one.
 */
export function reasoningTail(text: string, width: number, rows: number = REASONING_TAIL_ROWS): string[] {
  if (width < 1 || rows < 1) return [];
  const lines = text.split("\n");
  const tail: string[] = [];
  for (let i = lines.length - 1; i >= 0 && tail.length < rows; i--) {
    const raw = lines[i]!.trim();
    // A title, finished or still streaming in.
    if (raw.startsWith("**") && (i === lines.length - 1 || /^\*\*.+\*\*$/.test(raw))) continue;
    const line = plainLine(raw);
    if (line !== "") tail.unshift(...wrapLine(line, width));
  }
  return tail.slice(-rows);
}

export interface Transcript {
  node: BoxRenderable;
  sync(messages: readonly ChatMessage[]): void;
  /** Groups consecutive activities until a message or notice arrives. UI-only. */
  /** `startedAt` lets a replay (e.g. a ScribeBench run opened mid-way) show true durations. */
  beginActivity(present: string, past: string, startedAt?: number): TranscriptActivity;
  addNotice(text: string, tone?: "muted" | "danger"): void;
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
    };
    if (msg.role === "user") {
      const { node: panelNode, panel } = makeAccentPanel(renderer);
      panel.add(md);
      return { kind: "message", msg, node: panelNode, update };
    }
    const rowNode = new BoxRenderable(renderer, { width: "100%", flexShrink: 0, marginTop: 1 });
    rowNode.add(md);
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

  function pin(pinned: BoxRenderable): void {
    entries.push({ kind: "pinned", node: pinned });
    node.add(pinned);
  }

  function beginActivity(present: string, past: string, startedAt: number = Date.now()): TranscriptActivity {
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
    openGroup.add(activityNode);
    liveShimmers.add(shimmer);

    let label = `${present}…`;
    let reasoningText = "";
    let title = "";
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
      finish(endedAt: number = Date.now()): void {
        if (settled) return;
        settled = true;
        liveShimmers.delete(shimmer);
        label = `${past} · ${formatDuration(endedAt - startedAt)}`;
        shimmer.stop(label);
        paint();
      },
      setReasoning(text: string): void {
        // A replay re-sends the whole text on every refresh.
        if (activityNode.isDestroyed || text === reasoningText) return;
        reasoningText = text;
        title = reasoningHeadline(text);
        paint();
      },
    };
  }

  function setShowReasoning(show: boolean): void {
    showReasoning = show;
    for (const paint of reasoningViews) paint();
  }

  /** Suppresses duplicate notices only while the matching notice remains last. */
  let lastNotice: { text: string; node: BoxRenderable } | null = null;

  function addNotice(text: string, tone: "muted" | "danger" = "muted"): void {
    if (lastNotice?.text === text && entries[entries.length - 1]?.node === lastNotice.node) return;
    openGroup = null;
    const { node: blockNode, body } = makeQuietBlock();
    body.add(
      new TextRenderable(renderer, {
        content: text,
        fg: tone === "danger" ? theme.danger : theme.textMuted,
      }),
    );
    pin(blockNode);
    lastNotice = { text, node: blockNode };
  }

  function reset(): void {
    openGroup = null;
    lastNotice = null;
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

  return { node, sync, beginActivity, addNotice, setShowReasoning, reset };
}
