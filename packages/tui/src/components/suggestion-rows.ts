/**
 * The rows inside both suggestion popups (the prompt's completions and the
 * form fields' dropdowns): how they look, and which part of a long list shows.
 * What is suggested, where the popup sits and what the keys do stay with each.
 */
import { BoxRenderable, TextRenderable, type RenderContext } from "@opentui/core";
import { theme } from "../theme.ts";

export interface Suggestion {
  label: string;
  description?: string | undefined;
}

export interface SuggestionRows {
  /** Show the part of `items` that holds `selected`, in at most `limit` rows. Returns how many show. */
  paint(items: readonly Suggestion[], selected: number, limit?: number): number;
  /** Hide every row, and start the next list from its top. */
  clear(): void;
}

export function makeSuggestionRows(ctx: RenderContext, popup: BoxRenderable, maxRows: number): SuggestionRows {
  // Allocated once and refilled as the list filters or scrolls, so typing
  // doesn't churn the renderable tree on every keystroke.
  const rows = Array.from({ length: maxRows }, () => {
    const node = new BoxRenderable(ctx, {
      width: "100%",
      // One line each: a wrapped row would push the last ones out of the popup.
      height: 1,
      flexDirection: "row",
      paddingLeft: 1,
      paddingRight: 1,
      backgroundColor: theme.surfaceRaised,
      visible: false,
    });
    const label = new TextRenderable(ctx, {
      content: "",
      fg: theme.textDim,
      flexShrink: 0,
      maxWidth: "100%",
      wrapMode: "none",
      truncate: true,
    });
    const description = new TextRenderable(ctx, {
      content: "",
      fg: theme.textMuted,
      flexShrink: 1,
      wrapMode: "none",
      truncate: true,
    });
    node.add(label);
    node.add(description);
    popup.add(node);
    return { node, label, description };
  });

  let offset = 0;

  return {
    paint(items, selected, limit = maxRows) {
      const room = Math.max(1, Math.min(maxRows, limit));
      const shown = Math.min(room, items.length);

      // Scroll only enough to keep the selection visible.
      if (selected < offset) offset = selected;
      else if (selected >= offset + room) offset = selected - room + 1;
      // A limit that grew since the last paint (a resize, the form scrolled) would
      // otherwise leave the window hanging past the end of the list.
      offset = Math.max(0, Math.min(offset, items.length - shown));

      // The whole list's width, so the description column does not shift while scrolling.
      const labelWidth = items.reduce((widest, item) => Math.max(widest, Bun.stringWidth(item.label)), 0);
      for (const [i, row] of rows.entries()) {
        const item = i < shown ? items[offset + i] : undefined;
        row.node.visible = item !== undefined;
        if (!item) continue;
        const active = offset + i === selected;
        row.node.backgroundColor = active ? theme.accent : theme.surfaceRaised;
        row.label.width = labelWidth;
        row.label.content = item.label;
        row.label.fg = active ? theme.text : theme.textDim;
        row.description.content = item.description ? `  ${item.description}` : "";
        row.description.fg = active ? theme.text : theme.textMuted;
      }
      return shown;
    },
    clear() {
      offset = 0;
      for (const row of rows) row.node.visible = false;
    },
  };
}
