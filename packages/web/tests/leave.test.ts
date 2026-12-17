import { describe, expect, test } from "bun:test";
import { ONESHOT_LEAVE, ONESHOT_LEAVE_MID_TURN, oneshotLeaveQuestions } from "../src/chat/leave.ts";

describe("leaving the Drafting Table", () => {
  test("an empty conversation leaves without a question", () => {
    expect(oneshotLeaveQuestions({ hasMessages: false, busy: false })).toEqual([]);
  });

  test("a conversation that has begun asks, and says it won't be kept", () => {
    expect(oneshotLeaveQuestions({ hasMessages: true, busy: false })).toEqual([ONESHOT_LEAVE]);
    expect(ONESHOT_LEAVE).toContain("isn't saved");
  });

  test("mid-turn it asks once, about stopping and losing the conversation", () => {
    expect(oneshotLeaveQuestions({ hasMessages: true, busy: true })).toEqual([ONESHOT_LEAVE_MID_TURN]);
    expect(ONESHOT_LEAVE_MID_TURN).toContain("stop it");
    expect(ONESHOT_LEAVE_MID_TURN).not.toContain("is kept.");
  });
});
