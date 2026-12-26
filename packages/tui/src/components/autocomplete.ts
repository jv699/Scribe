/**
 * Prompt-anchored completion popup. Absolute positioning keeps it attached to
 * a growing prompt without measuring layout or displacing the transcript.
 */
import {
  BoxRenderable,
  type KeyEvent,
  type RenderContext,
  type TextareaRenderable,
} from "@opentui/core";
import { theme } from "../theme.ts";
import { makeSuggestionRows } from "./suggestion-rows.ts";
import { activeCompletion, applyCompletion } from "@scribe/core/chat/completion.ts";
import type { CompletionItem, CompletionSource } from "@scribe/core/completions.ts";

export interface AutocompleteOptions {
  input: TextareaRenderable;
  /** Popup parent; `bottom: "100%"` aligns it with this box's top edge. */
  anchor: BoxRenderable;
  sources: CompletionSource[];
  maxRows?: number;
}

export interface Autocomplete {
  readonly visible: boolean;
  /** Returns whether the key was consumed. */
  handleKey(key: KeyEvent): boolean;
  close(): void;
  dispose(): void;
}

export function makeAutocomplete(ctx: RenderContext, options: AutocompleteOptions): Autocomplete {
  const { input, anchor, sources } = options;
  const maxRows = Math.max(1, options.maxRows ?? 8);

  const popup = new BoxRenderable(ctx, {
    position: "absolute",
    bottom: "100%",
    // Absolute offsets use the padding box; pull left to align both borders.
    left: -1,
    width: "100%",
    zIndex: 100,
    flexDirection: "column",
    backgroundColor: theme.surfaceRaised,
    border: ["left"],
    borderColor: theme.accent,
    visible: false,
  });
  anchor.add(popup);

  const rows = makeSuggestionRows(ctx, popup, maxRows);

  let items: CompletionItem[] = [];
  let selected = 0;
  let open = false;
  let substituting = false;
  let generation = 0;
  let destroyed = false;

  function paint(): void {
    popup.height = rows.paint(items, selected);
  }

  function show(next: CompletionItem[]): void {
    items = next;
    selected = 0;
    rows.clear();
    open = true;
    popup.visible = true;
    paint();
  }

  function close(): void {
    // Invalidate in-flight results even if the popup is already closed.
    generation++;
    if (!open) return;
    open = false;
    items = [];
    popup.visible = false;
  }

  async function refresh(): Promise<void> {
    if (substituting || destroyed) return;
    const match = activeCompletion(input.plainText, input.cursorOffset, sources);
    if (!match) {
      close();
      return;
    }

    const mine = ++generation;
    let resolved: CompletionItem[];
    try {
      resolved = await match.source.items(match.query);
    } catch {
      // Completion failures must not break typing.
      if (mine === generation) close();
      return;
    }
    if (mine !== generation) return;

    if (resolved.length === 0) {
      close();
      return;
    }
    show(resolved);
  }

  // This component owns the input's content-change hook until disposal.
  input.onContentChange = () => void refresh();

  function pick(): void {
    const item = items[selected];
    if (!item) return;

    // Async candidates may resolve after the buffer has changed.
    const text = input.plainText;
    const match = activeCompletion(text, input.cursorOffset, sources);
    close();
    if (!match) return;

    const next = applyCompletion(text, match, item);
    substitute(next.text, next.cursor);
    item.run?.();
  }

  function substitute(text: string, cursor: number): void {
    // replaceText fires onContentChange; avoid reopening during substitution.
    substituting = true;
    try {
      input.replaceText(text);
      input.cursorOffset = cursor;
    } finally {
      substituting = false;
    }
  }

  function move(delta: number): void {
    if (items.length === 0) return;
    selected = (selected + delta + items.length) % items.length;
    paint();
  }

  return {
    get visible() {
      return open;
    },

    handleKey: (key) => {
      if (!open) return false;
      switch (key.name) {
        case "up":
          key.preventDefault();
          move(-1);
          return true;
        case "down":
          key.preventDefault();
          move(1);
          return true;
        case "return":
        case "kpenter":
        case "tab":
          key.preventDefault();
          pick();
          return true;
        case "escape":
          key.preventDefault();
          close();
          return true;
        default:
          return false;
      }
    },

    close,

    dispose: () => {
      destroyed = true;
      close();
      input.onContentChange = undefined;
      anchor.remove(popup);
      popup.destroyRecursively();
    },
  };
}
