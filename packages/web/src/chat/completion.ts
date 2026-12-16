/**
 * Which completion the prompt is in, and what picking an item does to the
 * text: the terminal app's `components/autocomplete.ts` rules, without the
 * widget. A trigger counts at the start of the text or after whitespace
 * (`atStartOnly` sources only at the very start), and the query runs from
 * the trigger to the cursor with no whitespace in it.
 */
import type { CompletionItem, CompletionSource } from "@scribe/core/completions.ts";

export interface ActiveCompletion {
  source: CompletionSource;
  /** Where the trigger character is. */
  start: number;
  /** The cursor: the query is `text.slice(start + trigger.length, end)`. */
  end: number;
  query: string;
}

export function activeCompletion(text: string, cursor: number, sources: readonly CompletionSource[]): ActiveCompletion | null {
  const before = text.slice(0, cursor);
  const tokenStart = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\n"), before.lastIndexOf("\t")) + 1;
  const token = before.slice(tokenStart);
  for (const source of sources) {
    if (!token.startsWith(source.trigger)) continue;
    if (source.atStartOnly && tokenStart !== 0) continue;
    return { source, start: tokenStart, end: cursor, query: token.slice(source.trigger.length) };
  }
  return null;
}

/**
 * Apply a picked item: an item that runs takes its trigger and query back
 * out of the text; one that inserts replaces them (with a space after).
 * Returns the new text and cursor.
 */
export function applyCompletion(text: string, active: ActiveCompletion, item: CompletionItem): { text: string; cursor: number } {
  const head = text.slice(0, active.start);
  const tail = text.slice(active.end);
  if (item.run) return { text: head + tail, cursor: head.length };
  const insert = `${item.insert ?? item.label} `;
  return { text: head + insert + tail.replace(/^ /, ""), cursor: head.length + insert.length };
}
