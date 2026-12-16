import { describe, expect, test } from "bun:test";
import type { CompletionSource } from "@scribe/core/completions.ts";
import { activeCompletion, applyCompletion } from "../src/chat/completion.ts";

const slash: CompletionSource = { trigger: "/", atStartOnly: true, items: () => [] };
const at: CompletionSource = { trigger: "@", items: () => [] };
const sources = [slash, at];

describe("which completion the prompt is in", () => {
  test("a slash command only at the very start", () => {
    expect(activeCompletion("/cl", 3, sources)).toMatchObject({ source: slash, start: 0, query: "cl" });
    expect(activeCompletion("see /cl", 7, sources)).toBeNull();
  });

  test("a mention anywhere after whitespace, up to the cursor", () => {
    expect(activeCompletion("read @bell tower", 10, sources)).toMatchObject({ source: at, start: 5, end: 10, query: "bell" });
    expect(activeCompletion("line\n@ses", 9, sources)).toMatchObject({ source: at, start: 5, query: "ses" });
    expect(activeCompletion("mail me@example", 15, sources)).toBeNull();
    expect(activeCompletion("read @bell tower", 16, sources)).toBeNull();
  });
});

describe("picking an item", () => {
  test("inserts in place of the trigger and query", () => {
    const active = activeCompletion("read @bel now", 9, sources)!;
    expect(applyCompletion("read @bel now", active, { label: "The Bell", insert: 'session 3 ("The Bell")' })).toEqual({
      text: 'read session 3 ("The Bell") now',
      cursor: 28,
    });
  });

  test("a command takes its text back out", () => {
    const active = activeCompletion("/cle", 4, sources)!;
    expect(applyCompletion("/cle", active, { label: "/clear", run: () => {} })).toEqual({ text: "", cursor: 0 });
  });
});
