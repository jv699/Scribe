import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BoxRenderable, SelectRenderable } from "@opentui/core";
import { createMockMouse, type TestRenderer } from "@opentui/core/testing";

import { makeCampaignWorkspaceScreen, type SessionChatHost } from "../src/screens/campaign-workspace.ts";
import { makeChatScreen, type ChatScreen } from "../src/screens/chat.ts";
import { makeSessionChats, type SessionChats } from "../src/screens/session-chats.ts";
import type { Screen } from "../src/screens/screen.ts";
import { CALL_UNFINISHED } from "@scribe/core/agent/loop.ts";
import { makeAskChannel } from "@scribe/core/agent/ask.ts";
import { resolveTools } from "@scribe/core/agent/tools/index.ts";
import type { ScribeFs } from "@scribe/core/platform/fs.ts";
import type { ChatEvent, ChatMessage } from "@scribe/core/provider/types.ts";
import { createCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import { openChatLog } from "@scribe/core/store/chat-log.ts";
import { createSession } from "@scribe/core/store/sessions.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import { setupRenderer, wait } from "./helpers/renderer.ts";

const question: ChatEvent = {
  type: "tool_call",
  toolCall: {
    index: 0,
    id: "q1",
    name: "ask_user",
    arguments: JSON.stringify({ question: "Which road?", options: [{ label: "Forest" }, { label: "Coast" }] }),
  },
};

describe("a session chat left while Scribe is working", () => {
  let renderer: TestRenderer;
  let keys: Awaited<ReturnType<typeof setupRenderer>>["keys"];
  let captureCharFrame: () => string;
  let renderOnce: () => Promise<void>;
  let campaigns: ScribeFs;
  let campaign: Campaign;
  let chats: SessionChats;
  let screen: Screen | null = null;
  let made: string[];
  /** What the model does, given the conversation; each test sets it. */
  let reply: (messages: ChatMessage[]) => AsyncGenerator<ChatEvent>;
  /** Lets a held reply go on. */
  let release: () => void;
  let held: Promise<void>;

  beforeEach(async () => {
    ({ renderer, keys, captureCharFrame, renderOnce } = await setupRenderer({ width: 100, height: 30 }));
    ({ campaigns } = makeMemoryWorkspace());
    campaign = await createCampaign(campaigns, { name: "Vale", system: "", description: "" });
    await createSession(campaigns, campaign, "First");
    await createSession(campaigns, campaign, "Second");
    chats = makeSessionChats(renderer);
    made = [];
    held = new Promise((resolve) => (release = resolve));
    reply = async function* () {
      yield { type: "text", delta: "The road " };
      await held;
      yield { type: "text", delta: "forks here." };
    };
    await openWorkspace();
  });

  afterEach(async () => {
    release();
    closeScreen();
    await chats.dispose();
    renderer.destroy();
  });

  function closeScreen(): void {
    if (!screen) return;
    screen.dispose?.();
    renderer.root.remove(screen.node);
    screen.node.destroyRecursively();
    screen = null;
  }

  /** As the app opens a campaign: a new workspace, on its newest session. */
  async function openWorkspace(): Promise<void> {
    screen = await makeCampaignWorkspaceScreen(renderer, {
      campaigns,
      campaign,
      onBack: () => {},
      sessionChats: chats,
      makeSessionChat: (session, host) => {
        made.push(session.title);
        const ask = makeAskChannel();
        return makeChatScreen(renderer, {
          ...host,
          title: session.title,
          ask,
          tools: resolveTools(["ask_user"], { ask }),
          chatLog: openChatLog(campaigns, campaign.dir, session.number, "plan"),
          provider: { streamChat: (messages) => reply(messages) },
        });
      },
    });
    renderer.root.add(screen.node);
    screen.focus?.();
  }

  async function frame(): Promise<string> {
    await wait(40);
    await renderOnce();
    return captureCharFrame();
  }

  async function click(label: string): Promise<string> {
    const lines = (await frame()).split("\n");
    const y = lines.findIndex((line) => line.slice(0, 31).includes(label));
    await createMockMouse(renderer).click(lines[y]!.indexOf(label), y);
    return frame();
  }

  async function say(text: string): Promise<string> {
    await keys.typeText(text, 1);
    keys.pressEnter();
    return frame();
  }

  const saved = async (number: number): Promise<string[]> =>
    (await openChatLog(campaigns, campaign.dir, number, "plan").load()).map((message) => message.content);

  test("comes back as it was, and its reply streams on", async () => {
    expect(await say("plan")).toContain("… 002 Second");
    await keys.typeText("half a thought", 1);

    // The other session opens, and this one's row says Scribe is still at it.
    expect(await click("001 First")).toContain("… 002 Second");
    // What is typed now goes to the chat that shows.
    await keys.typeText("elsewhere", 1);

    const back = await click("002 Second");
    expect(made).toEqual(["Second", "First"]);
    expect(back).toContain("The road");
    expect(back).toContain("half a thought");
    expect(back).not.toContain("elsewhere");

    release();
    const done = await frame();
    expect(done).toContain("The road forks here.");
    expect(done).not.toContain("… 002 Second");
    expect(done).toContain("half a thought");
    expect(await saved(2)).toEqual(["plan", "The road forks here."]);
  });

  test("still has its question after a trip to the campaign list, and the turn takes the answer", async () => {
    reply = async function* (messages) {
      if (messages.some((message) => message.role === "tool")) yield { type: "text", delta: "Forest it is." };
      else yield question;
    };
    expect(await say("plan")).toContain("Which road?");
    closeScreen();
    await wait(20);

    await openWorkspace();
    const back = await frame();
    expect(back).toContain("Which road?");
    expect(back).toContain("? 002 Second");
    keys.pressEnter();
    expect(await frame()).toContain("Forest it is.");
    expect(await saved(2)).toEqual(["plan", "", "Asked: Which road?\nAnswer: Forest", "Forest it is."]);
    expect(made).toEqual(["Second"]);
  });

  test("a question asked while it is away shows in the sidebar, and doesn't take the keys", async () => {
    reply = async function* () {
      await held;
      yield question;
    };
    await say("plan");
    await click("001 First");
    release();
    expect(await frame()).toContain("? 002 Second");
    await keys.typeText("1 more thing", 1);
    expect(await frame()).toContain("1 more thing");
    expect(await click("002 Second")).toContain("Which road?");
    // The question has the keyboard now: a key it doesn't use mustn't reach the sidebar.
    expect(renderer.currentFocusedRenderable).not.toBeInstanceOf(SelectRenderable);
  });

  test("a question asked while the sidebar has the keys leaves them there until it is clicked", async () => {
    reply = async function* (messages) {
      if (messages.some((message) => message.role === "tool")) {
        yield { type: "text", delta: "Coast it is." };
        return;
      }
      await held;
      yield question;
    };
    await say("plan");
    keys.pressKey("ESCAPE");
    await wait(30);
    keys.pressKey("ESCAPE");
    await wait(30);
    release();
    const lines = (await frame()).split("\n");
    expect(renderer.currentFocusedRenderable).toBeInstanceOf(SelectRenderable);
    const y = lines.findIndex((line) => line.includes("Which road?"));
    await createMockMouse(renderer).click(lines[y]!.indexOf("Which road?"), y);
    expect(renderer.currentFocusedRenderable).not.toBeInstanceOf(SelectRenderable);
    keys.pressKey("ARROW_DOWN");
    await wait(10);
    keys.pressEnter();
    expect(await frame()).toContain("Coast it is.");
  });

  test("a click on \"Type your own answer\" can be typed into, and a click on an option leaves the prompt ready", async () => {
    reply = async function* (messages) {
      const answers = messages.filter((message) => message.role === "tool").length;
      if (answers < 2) yield { ...question, toolCall: { ...question.toolCall, id: `q${answers}` } } as ChatEvent;
      else yield { type: "text", delta: "Off you go." };
    };
    const clickRight = async (label: string): Promise<void> => {
      const lines = (await frame()).split("\n");
      const y = lines.findLastIndex((line) => line.includes(label));
      await createMockMouse(renderer).click(lines[y]!.indexOf(label), y);
    };
    await say("plan");
    await clickRight("Type your own answer");
    await keys.typeText("The river", 1);
    keys.pressEnter();
    expect(await frame()).toContain("The river");
    await clickRight("2. Coast");
    expect(await frame()).toContain("Off you go.");
    await keys.typeText("thanks", 1);
    expect(await frame()).toContain("thanks");
  });

  test("a question's text, and a typed answer, can be selected with the mouse", async () => {
    reply = async function* () {
      yield question;
    };
    await say("plan");
    const drag = async (label: string): Promise<string | undefined> => {
      const lines = (await frame()).split("\n");
      const y = lines.findLastIndex((line) => line.includes(label));
      const x = lines[y]!.indexOf(label);
      await createMockMouse(renderer).drag(x, y, x + label.length, y);
      return renderer.getSelection()?.getSelectedText();
    };
    expect(await drag("Which road?")).toContain("Which road");
    keys.pressKey("3");
    await keys.typeText("The river", 1);
    expect(await drag("The river")).toContain("The rive");
  });

  test("shows again when it was left from behind a campaign view", async () => {
    await say("plan");
    expect(await click("Characters")).not.toContain("The road");
    await click("001 First");
    expect(await click("002 Second")).toContain("The road");

    await click("Characters");
    closeScreen();
    await openWorkspace();
    expect(await frame()).toContain("The road");
    expect(made).toEqual(["Second", "First"]);
  });

  test("goes once its turn has ended, and the session opens from what it saved", async () => {
    await say("plan");
    await click("001 First");
    release();
    expect(await frame()).not.toContain("… 002 Second");
    expect(await saved(2)).toEqual(["plan", "The road forks here."]);
    expect(await click("002 Second")).toContain("The road forks here.");
    expect(made).toEqual(["Second", "First", "Second"]);
  });

  test("a turn that failed meanwhile still says so", async () => {
    reply = async function* () {
      await held;
      throw new Error("the provider hung up");
    };
    await say("plan");
    await click("001 First");
    release();
    await frame();
    expect(await click("002 Second")).toContain("the provider hung up");
    expect(made).toEqual(["Second", "First"]);
  });

  test("quitting saves it so that it can be carried on, along with the open one", async () => {
    reply = async function* () {
      yield question;
    };
    await say("plan the second");
    await click("001 First");
    reply = async function* () {
      yield { type: "text", delta: "Half a" };
      await held;
    };
    await say("plan the first");
    // As the app does it: the screen, then the chats.
    closeScreen();
    // Off the screen, its prompt no longer takes keys.
    expect(renderer.currentFocusedRenderable).toBeNull();
    await chats.dispose();
    expect(await saved(1)).toEqual(["plan the first", "Half a"]);
    expect(await saved(2)).toEqual(["plan the second", "", CALL_UNFINISHED]);
  });
});

test("opening a chat again before the first open is done keeps it, whoever asked first", async () => {
  const { renderer } = await setupRenderer({ width: 40, height: 10 });
  const chats = makeSessionChats(renderer);
  const host = (): SessionChatHost => ({ onBack: () => {}, isInputActive: () => true, onInputFocus: () => {}, onStateChange: () => {} });
  let disposed = 0;
  let finish!: () => void;
  const loading = new Promise<void>((resolve) => (finish = resolve));
  const make = async (): Promise<ChatScreen> => {
    await loading;
    return { node: new BoxRenderable(renderer, {}), setTitle: () => {}, setModel: () => {}, settled: true, dispose: () => void disposed++ };
  };
  const [first, second] = [host(), host()];
  const opening = [chats.open("one", first, make), chats.open("one", second, make)];
  finish();
  const [a, b] = await Promise.all(opening);
  expect(a).toBe(b!);
  // The first request was overtaken, so giving its chat back mustn't close the second's.
  await chats.leave(first);
  expect(disposed).toBe(0);
  await chats.leave(second);
  expect(disposed).toBe(1);
  renderer.destroy();
});
