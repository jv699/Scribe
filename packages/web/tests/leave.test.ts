import { describe, expect, test } from "bun:test";
import { ONESHOT_LEAVE, ONESHOT_LEAVE_MID_TURN, oneshotLeaveQuestions, staysAfterSignInEnds } from "../src/chat/leave.ts";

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

describe("when the sign-in ends", () => {
  const page = (unsaved: boolean) => ({ questions: () => [], unsaved: () => unsaved });

  test("a page with unsaved text stays up to be copied, even one that asks nothing when left", () => {
    expect(staysAfterSignInEnds(page(true), false)).toBe(true);
  });

  test("a page with nothing to copy goes, as does having no page", () => {
    expect(staysAfterSignInEnds(page(false), false)).toBe(false);
    expect(staysAfterSignInEnds(null, false)).toBe(false);
  });

  test("a sign-out clears everything, whatever is unsaved", () => {
    expect(staysAfterSignInEnds(page(true), true)).toBe(false);
  });
});
