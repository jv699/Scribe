import { describe, expect, test } from "bun:test";
import { ChatController } from "@scribe/core/chat/controller.ts";
import type { ChatMessage, ChatProvider } from "@scribe/core/provider/types.ts";
import { CHAT_ENDED, ONESHOT_LEAVE, ONESHOT_LEAVE_MID_TURN, oneshotLeaveQuestions, OpenPage } from "../src/chat/leave.ts";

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

/** A promise to settle by hand. */
function held() {
  let resolve = () => {};
  let reject = (_: Error) => {};
  const promise = new Promise<void>((yes, no) => ([resolve, reject] = [yes, no]));
  return { promise, resolve, reject };
}

/** Whether `promise` has settled by now. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  const mark = () => void (done = true);
  promise.then(mark, mark);
  await Bun.sleep(5);
  return done;
}

/** A chat in the middle of a reply, whose save takes until `saving` is let go. */
async function busyChat() {
  const saving = held();
  const saves: ChatMessage[][] = [];
  const provider: ChatProvider = {
    async *streamChat(_messages, options) {
      yield { type: "text", delta: "Once upon a" };
      await new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)));
    },
  };
  const chat = new ChatController({
    provider,
    chatLog: {
      load: async () => [],
      save: async (messages) => {
        await saving.promise;
        saves.push(messages.map((message) => ({ ...message })));
      },
    },
  });
  await chat.start();
  chat.setDraft("a story");
  chat.send();
  while (chat.messages.at(-1)?.content !== "Once upon a") await Bun.sleep(1);
  return { chat, saving, saves };
}

describe("the open page", () => {
  const check = (questions: string[], unsaved = questions.length > 0) => ({ questions: () => questions, unsaved: () => unsaved });

  test("asks what the page that is up asks, and nothing once it has gone", () => {
    const page = new OpenPage();
    expect([page.questions(), page.unsaved()]).toEqual([[], false]);
    const close = page.open(check(["Leave?"]));
    expect([page.questions(), page.unsaved()]).toEqual([["Leave?"], true]);
    // React puts the next page up before it takes the last one down.
    page.open(check([]));
    close();
    page.open(check(["Next?"]));
    close();
    expect(page.questions()).toEqual(["Next?"]);
  });

  test("closing the tab warns while a save is on its way, and about unsaved text once the sign-in is over", async () => {
    const page = new OpenPage();
    const save = held();
    expect(page.losesOnClose(false)).toBe(false);
    const landing = page.land(save.promise);
    expect(page.losesOnClose(false)).toBe(true);
    save.reject(new Error("offline"));
    await expect(landing).rejects.toThrow("offline");
    await page.landed();
    expect(page.losesOnClose(false)).toBe(false);

    page.open(check([], true));
    expect([page.losesOnClose(false), page.losesOnClose(true)]).toEqual([false, true]);
  });

  test("signing out just after leaving a chat waits for what it still has to save", async () => {
    const page = new OpenPage();
    const { chat, saving, saves } = await busyChat();
    page.chat = chat;
    page.closeChat(chat, "campaign#1");
    expect(page.chat).toBeNull();
    expect(page.losesOnClose(false)).toBe(true);

    const finished = page.finish();
    expect(await settled(finished)).toBe(false);
    saving.resolve();
    await finished;
    expect(saves.at(-1)?.map((message) => message.content)).toEqual(["a story", "Once upon a"]);
    expect(page.losesOnClose(false)).toBe(false);
  });

  test("signing out stops the open chat, and waits for its save", async () => {
    const page = new OpenPage();
    const { chat, saving, saves } = await busyChat();
    page.chat = chat;
    const finished = page.finish();
    expect(await settled(finished)).toBe(false);
    saving.resolve();
    await finished;
    expect(saves.length).toBeGreaterThan(0);
  });

  test("a save that never answers doesn't keep the user signed in", async () => {
    const page = new OpenPage();
    void page.land(new Promise(() => {}));
    await page.finish(20);
  });

  test("opening a conversation waits for its own last save, not another's", async () => {
    const page = new OpenPage();
    const [mine, other] = [held(), held()];
    void page.land(mine.promise, "campaign#1");
    void page.land(other.promise, "campaign#2");
    const landed = page.landed("campaign#1");
    expect(await settled(landed)).toBe(false);
    mine.resolve();
    expect(await settled(landed)).toBe(true);
    expect(await settled(page.landed("campaign#3"))).toBe(true);
    expect(await settled(page.landed())).toBe(false);
  });

  test("when the sign-in ends, a page with unsaved text stays up to be copied, and its chat is ended", async () => {
    const page = new OpenPage();
    const { chat, saving } = await busyChat();
    saving.resolve();
    page.chat = chat;
    // Even one that asks nothing when left.
    page.open(check([], true));
    expect(page.sessionEnded(false)).toBe(true);
    expect(chat.ended).toBe(CHAT_ENDED);
  });

  test("a page with nothing to copy goes, as does having no page", () => {
    const page = new OpenPage();
    expect(page.sessionEnded(false)).toBe(false);
    page.open(check([]));
    expect(page.sessionEnded(false)).toBe(false);
  });

  test("a sign-out clears everything, whatever is unsaved, and the next account waits for none of it", async () => {
    const page = new OpenPage();
    void page.land(new Promise(() => {}), "campaign#1");
    page.open(check([], true));
    expect(page.sessionEnded(true)).toBe(false);
    expect(await settled(page.landed("campaign#1"))).toBe(true);
  });
});
