import { expect, test } from "bun:test";

import { TranscriptRecorder } from "../src/chat/recorder.ts";
import type { ChatMessage } from "../src/provider/types.ts";

function makeRecorder() {
  let time = 0;
  let changes = 0;
  const recorder = new TranscriptRecorder({
    onChange: () => changes++,
    labels: { thinking: "Thinking", writing: "Writing" },
    now: () => ++time,
  });
  /** Each row in a few words. An activity that is going on ends in "…". */
  const shown = (): string[] =>
    recorder.rows().map((row) => {
      if (row.kind === "message") return `${row.message.role}: ${row.message.content}`;
      if (row.kind === "notice") return `! ${row.text}`;
      const { present, past, endedAt, reasoning } = row.activity;
      return `${endedAt === undefined ? `${present}…` : past}${reasoning && ` (${reasoning})`}`;
    });
  const reply = (): ChatMessage => ({ role: "assistant", content: "" });
  return { recorder, hooks: recorder.hooks, shown, reply, changes: () => changes };
}

test("a reply reads below the thought it came from, and later reasoning gets a row of its own", () => {
  const { recorder, hooks, shown, reply } = makeRecorder();
  recorder.add({ role: "user", content: "hi" });
  hooks.onMessage(reply());
  hooks.onReasoning("Plan ");
  hooks.onReasoning("it.");
  expect(shown()).toEqual(["user: hi", "assistant: ", "Thinking… (Plan it.)"]);
  hooks.onText("One. ");
  expect(shown()).toEqual(["user: hi", "Thought (Plan it.)", "assistant: One. "]);
  hooks.onReasoning("The end.");
  hooks.onText("Two.");
  expect(shown()).toEqual(["user: hi", "Thought (Plan it.)", "assistant: One. Two.", "Thought (The end.)"]);
});

test("writing a tool call shows until the tool runs, and ask_user has no row", () => {
  const { hooks, shown, reply } = makeRecorder();
  hooks.onMessage(reply());
  hooks.onToolCallDelta();
  hooks.onToolCallDelta();
  expect(shown()).toEqual(["assistant: ", "Thought", "Writing…"]);
  hooks.onTool("list_sources");
  expect(shown()).toHaveLength(3);
  expect(shown()).not.toContain("Writing…");
  hooks.onToolEnd({ failed: false });
  const settled = shown();
  hooks.onToolCallDelta();
  hooks.onTool("ask_user");
  expect(shown()).toEqual(settled);
});

test("a dropped message loses its row, and a notice repeated while last shows once", () => {
  const { recorder, hooks, shown, reply, changes } = makeRecorder();
  hooks.onMessage(reply());
  recorder.endActivity();
  recorder.messages.pop();
  recorder.notice("Failed.");
  const before = changes();
  recorder.notice("Failed.");
  expect(changes()).toBe(before);
  expect(shown()).toEqual(["Thought", "! Failed."]);
  expect(recorder.endsInNotice).toBe(true);
  hooks.onMessage(reply());
  recorder.replace([{ role: "user", content: "saved" }]);
  expect(shown()).toEqual(["user: saved"]);
  // The thought that was open belonged to the conversation before.
  hooks.onReasoning("New.");
  expect(shown()).toEqual(["user: saved", "Thinking… (New.)"]);
});
