import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMockKeys, type TestRenderer } from "@opentui/core/testing";
import { setupRenderer, wait } from "./helpers/renderer.ts";
import { BoxRenderable, MarkdownRenderable, TextareaRenderable, type Renderable } from "@opentui/core";
import { openChatLog } from "@scribe/core/store/chat-log.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import type { ChatEffort, ChatLogStore } from "@scribe/core/chat/controller.ts";
import { makeChatScreen, type ChatScreen } from "../src/screens/chat.ts";
import type { Screen } from "../src/screens/screen.ts";
import type { ChatEvent, ChatMessage, ChatProvider, ReasoningEffort } from "@scribe/core/provider/types.ts";
import { CALL_UNFINISHED, type AgentTool } from "@scribe/core/agent/loop.ts";
import { makeAskChannel } from "@scribe/core/agent/ask.ts";
import { resolveTools } from "@scribe/core/agent/tools/index.ts";
import type { CompletionItem, CompletionSource } from "@scribe/core/completions.ts";
import { filterCompletions } from "@scribe/core/completions.ts";
import { makeHeadlineReader, reasoningHeadline, reasoningTail } from "../src/components/transcript.ts";

let renderer: TestRenderer;
let captureCharFrame: () => string;
let renderOnce: () => Promise<void>;
let keys: ReturnType<typeof createMockKeys>;
let current: Screen | null = null;
let wentBack = false;

const okProvider: ChatProvider = {
  async *streamChat() {
    for (const chunk of ["Hel", "lo ", "world"]) yield { type: "text", delta: chunk };
  },
};

const errorProvider: ChatProvider = {
  async *streamChat() {
    throw new Error("connection refused");
  },
};


beforeEach(async () => {
  ({ renderer, keys, captureCharFrame, renderOnce } = await setupRenderer({ width: 80, height: 24 }));
  current = null;
  wentBack = false;
});

afterEach(() => {
  current?.dispose?.();
  renderer.destroy();
});

async function open(provider: ChatProvider): Promise<void> {
  current = await makeChatScreen(renderer, {
    provider,
    onBack: () => {
      wentBack = true;
    },
  });
  renderer.root.add(current.node);
  current.focus?.();
  await renderOnce();
}

describe("chat screen", () => {
  test("an empty conversation shows its hint until the first message", async () => {
    current = await makeChatScreen(renderer, {
      provider: okProvider,
      emptyHint: "Describe a one-shot to get started.",
      onBack: () => {},
    });
    renderer.root.add(current.node);
    current.focus?.();
    await renderOnce();
    expect(captureCharFrame()).toContain("Describe a one-shot to get started.");

    await keys.typeText("hi", 2);
    keys.pressEnter();
    await wait();
    await renderOnce();
    expect(captureCharFrame()).not.toContain("Describe a one-shot");
    expect(captureCharFrame()).toContain("Hello world");
  });

  test("the header gives the title its room and drops a model it can only show as a stub", async () => {
    const longTitle = "Session 002 — The Drowned Bell Tower and Its Many Secrets Below · ready";
    current = await makeChatScreen(renderer, {
      provider: okProvider,
      title: longTitle,
      model: "openrouter/anthropic/claude-sonnet-4",
      onBack: () => {},
    });
    renderer.root.add(current.node);
    await renderOnce();
    await renderOnce();
    let header = captureCharFrame().split("\n")[1]!;
    expect(header).toContain("Session 002");
    expect(header).toContain("· ready");
    expect(header).not.toContain("openrouter");

    // With a short title there is room for both, kept apart.
    (current as ChatScreen).setTitle("Drafting Table");
    await renderOnce();
    await renderOnce();
    header = captureCharFrame().split("\n")[1]!;
    expect(header).toMatch(/Drafting Table {2,}openrouter\/anthropic\/claude-sonnet-4/);
  });

  test.each(["resolve", "reject"])("leaving while turn context loads safely handles a later %s", async (outcome) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let requests = 0;
    const states: string[] = [];
    current = await makeChatScreen(renderer, {
      provider: {
        async *streamChat() {
          requests++;
          yield { type: "text", delta: "Should not be requested" };
        },
      },
      loadTurnContext: async () => {
        await pending;
        if (outcome === "reject") throw new Error("context unavailable");
        return { systemPrompt: "fresh" };
      },
      onStateChange: (state) => states.push(state),
      onBack: () => {},
    });
    renderer.root.add(current.node);
    current.focus?.();
    await keys.typeText("plan", 1);
    keys.pressEnter();
    await wait(20);
    expect(states.at(-1)).toBe("working");
    current.dispose?.();
    renderer.root.remove(current.node);
    current.node.destroyRecursively();
    current = null;
    release();
    await wait(40);
    expect(requests).toBe(0);
    expect(states).toEqual(["idle", "working"]);
  });

  test("reloads turn context before every submission", async () => {
    const systemPrompts: string[] = [];
    let context = "first campaign context";
    const states: string[] = [];
    current = await makeChatScreen(renderer, {
      provider: {
        async *streamChat(messages) {
          systemPrompts.push(messages[0]?.content ?? "");
          yield { type: "text", delta: "done" };
        },
      },
      loadTurnContext: async () => ({ systemPrompt: context }),
      onStateChange: (state) => states.push(state),
      onBack: () => {},
    });
    renderer.root.add(current.node);
    current.focus?.();

    await keys.typeText("one", 3);
    keys.pressEnter();
    await wait();
    context = "second campaign context";
    await keys.typeText("two", 3);
    keys.pressEnter();
    await wait();

    expect(systemPrompts).toEqual(["first campaign context", "second campaign context"]);
    expect(states).toEqual(["idle", "working", "idle", "working", "idle"]);
  });

  test("keeps the prompt intact when loading turn context fails", async () => {
    let fail = true;
    let requests = 0;
    current = await makeChatScreen(renderer, {
      provider: {
        async *streamChat() {
          requests++;
          yield { type: "text", delta: "sent" };
        },
      },
      loadTurnContext: async () => {
        if (fail) throw new Error("campaign file is busy");
        return { systemPrompt: "fresh" };
      },
      onBack: () => {},
    });
    renderer.root.add(current.node);
    current.focus?.();
    await keys.typeText("keep this draft", 2);
    keys.pressEnter();
    await wait(60);
    await renderOnce();
    expect(captureCharFrame()).toContain("keep this draft");
    expect(captureCharFrame()).toContain("campaign file is busy");
    expect(requests).toBe(0);

    fail = false;
    keys.pressEnter();
    await wait();
    expect(requests).toBe(1);
  });

  test("streams an assistant reply into the transcript", async () => {
    await open(okProvider);
    await keys.typeText("hello", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();

    const frame = captureCharFrame();
    expect(frame.includes("hello")).toBe(true);
    expect(frame.includes("world")).toBe(true);
    // names are stripped from the transcript
    expect(frame.includes("You:")).toBe(false);
    expect(frame.includes("Scribe:")).toBe(false);
  });

  test("a reply that was cut off says so below itself", async () => {
    await open({
      async *streamChat() {
        yield { type: "text", delta: "Act one: the" };
        yield { type: "finish", reason: "length" };
      },
    });
    await keys.typeText("plan", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();
    const lines = captureCharFrame().split("\n");
    const reply = lines.findIndex((line) => line.includes("Act one: the"));
    expect(reply).toBeGreaterThan(0);
    expect(lines.findIndex((line) => line.includes("Cut off: the reply reached"))).toBe(reply + 2);
  });

  test("multi-line input: Shift+Enter adds a line, Enter sends it", async () => {
    // Modifiers need the kitty-keyboard mock to round-trip.
    const kitty = createMockKeys(renderer, { kittyKeyboard: true });
    const submitted: string[] = [];
    await open({
      async *streamChat(messages) {
        submitted.push(messages.findLast((message) => message.role === "user")!.content);
        yield { type: "text", delta: "Got both lines." };
      },
    });
    await kitty.typeText("first line", 5);
    kitty.pressEnter({ shift: true });
    await kitty.typeText("second line", 5);
    expect(submitted).toEqual([]);
    kitty.pressEnter();
    await wait();
    await renderOnce();

    const frame = captureCharFrame();
    expect(submitted).toEqual(["first line\nsecond line"]);
    expect(frame.includes("first line")).toBe(true);
    expect(frame.includes("second line")).toBe(true);
    // both lines landed in a single message (adjacent rows inside one box, no blank line between)
    expect(/first line[^\n]*\n *│ +second line/.test(frame)).toBe(true);
    expect((frame.match(/first line/g) ?? []).length).toBe(1);
    expect((frame.match(/second line/g) ?? []).length).toBe(1);
  });

  test("surfaces provider errors as an inline notice", async () => {
    await open(errorProvider);
    await keys.typeText("hi", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();

    expect(captureCharFrame().includes("Error: connection refused")).toBe(true);
  });

  test("failed agent turns do not persist an empty assistant message", async () => {
    let stored: ChatMessage[] = [];
    const chatLog: ChatLogStore = {
      load: async () => stored,
      save: async (messages) => {
        stored = [...messages];
      },
    };
    const tools: AgentTool[] = [
      {
        definition: {
          type: "function",
          function: { name: "noop", description: "noop", parameters: { type: "object", properties: {} } },
        },
        execute: () => "ok",
      },
    ];
    current = await makeChatScreen(renderer, { provider: errorProvider, loadTurnContext: async () => ({ tools }), chatLog, onBack: () => {} });
    renderer.root.add(current.node);
    current.focus?.();

    await keys.typeText("hi", 5);
    keys.pressEnter();
    await wait();

    expect(stored).toEqual([{ role: "user", content: "hi" }]);
  });

  test("Escape warns first, then goes back on a quick second press", async () => {
    await open(okProvider);
    await keys.typeText("unfinished thought", 5);
    keys.pressKey("ESCAPE");
    await wait(100);
    await renderOnce();
    expect(wentBack).toBe(false);
    const frame = captureCharFrame();
    expect(frame.includes("Press Escape again to go back")).toBe(true);
    expect(frame.includes("unfinished thought")).toBe(true);

    keys.pressKey("ESCAPE");
    await wait(100);
    expect(wentBack).toBe(true);
  });

  describe("Escape while Scribe is replying", () => {
    let release: () => void;
    let held: Promise<void>;
    /** Writes, then waits for `release` or for its request to be aborted. */
    const slow: ChatProvider = {
      async *streamChat(_messages, options) {
        yield { type: "text", delta: "Once upon a" };
        await Promise.race([
          held,
          new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason))),
        ]);
        yield { type: "text", delta: " time." };
      },
    };
    const escape = async (): Promise<string> => {
      keys.pressKey("ESCAPE");
      await wait(60);
      await renderOnce();
      return captureCharFrame();
    };
    beforeEach(() => {
      held = new Promise((resolve) => (release = resolve));
    });

    async function ask(): Promise<string> {
      await keys.typeText("a story", 2);
      keys.pressEnter();
      await wait(40);
      await renderOnce();
      return captureCharFrame();
    }

    test("interrupts on the second press and stays; then it goes back again", async () => {
      await open(slow);
      expect(await ask()).toContain("Esc twice to interrupt");
      let frame = await escape();
      expect(frame).toContain("Press Escape again to interrupt");
      expect(frame).not.toContain("Interrupted.");
      frame = await escape();
      expect(frame).toContain("Once upon a");
      expect(frame).toContain("Interrupted. What should Scribe do next?");
      expect(frame).toContain("Esc twice to go back");
      expect(wentBack).toBe(false);

      // This conversation has no log, so leaving it still says so.
      expect(await escape()).toContain("Press Escape again to leave it.");
      await escape();
      expect(wentBack).toBe(true);
    });

    test("a reply that ends between the two presses doesn't turn the second into leaving", async () => {
      await open(slow);
      await ask();
      await escape();
      release();
      await wait(30);
      await renderOnce();
      expect(captureCharFrame()).not.toContain("again to interrupt");
      const frame = await escape();
      expect(frame).toContain("Once upon a time.");
      expect(frame).not.toContain("Interrupted.");
      expect(frame).not.toContain("Press Escape again");
      expect(wentBack).toBe(false);
    });

    test("another key cancels the first press", async () => {
      await open(slow);
      await ask();
      await escape();
      await keys.typeText("x", 1);
      expect(await escape()).toContain("Press Escape again to interrupt");
      expect(captureCharFrame()).not.toContain("Interrupted.");
    });

    test("says it is stopping while a tool that was running finishes", async () => {
      const provider: ChatProvider = {
        async *streamChat() {
          yield { type: "tool_call", toolCall: { index: 0, id: "c1", name: "echo", arguments: "{}" } };
        },
      };
      const tools: AgentTool[] = [
        {
          definition: { type: "function", function: { name: "echo", description: "echo", parameters: { type: "object", properties: {} } } },
          execute: async () => (await held, "ok"),
        },
      ];
      current = await makeChatScreen(renderer, { provider, loadTurnContext: async () => ({ tools }), onBack: () => {} });
      renderer.root.add(current.node);
      current.focus?.();
      await ask();
      await escape();
      expect(await escape()).toContain("Stopping…");
      release();
      await wait(30);
      await renderOnce();
      const frame = captureCharFrame();
      expect(frame).toContain("Interrupted. What should Scribe do next?");
      expect(frame).not.toContain("Stopping…");
    });
  });

  test("updates the Drafting Table title in place", async () => {
    const screen = await makeChatScreen(renderer, { provider: okProvider, onBack: () => {} });
    current = screen;
    renderer.root.add(screen.node);
    screen.focus?.();
    await renderOnce();
    expect(captureCharFrame().includes("Drafting Table • Lighthouse Siege")).toBe(false);

    screen.setTitle("Drafting Table • Lighthouse Siege");
    await renderOnce();
    expect(captureCharFrame().includes("Drafting Table • Lighthouse Siege")).toBe(true);
  });

  // Regression: an agent turn outlives the screen. dispose() destroys the
  // SyntaxStyle every transcript row is built from, so a turn that finished
  // after the user left used to throw "NativeSyntaxStyle is destroyed" while
  // building rows for the messages runAgent handed back. Tools mode is what
  // reproduces it: it swaps the whole message list at the end of the turn, so
  // every row is rebuilt rather than updated in place. Bun fails the test on
  // the unhandled error, which is the assertion here.
  test("leaving while a turn is in flight does not throw", async () => {
    const slowToolProvider: ChatProvider = {
      async *streamChat(messages): AsyncGenerator<ChatEvent> {
        await new Promise((r) => setTimeout(r, 120));
        if (messages.some((m) => m.role === "tool")) {
          yield { type: "text", delta: "## Done\n\n- **finished** late" };
          return;
        }
        yield { type: "tool_call", toolCall: { index: 0, id: "c1", name: "echo", arguments: "{}" } };
      },
    };
    const tools: AgentTool[] = [
      {
        definition: {
          type: "function",
          function: { name: "echo", description: "echo", parameters: { type: "object", properties: {} } },
        },
        execute: () => "ok",
      },
    ];

    current = await makeChatScreen(renderer, {
      provider: slowToolProvider,
      loadTurnContext: async () => ({ tools }),
      onBack: () => {
        wentBack = true;
      },
    });
    renderer.root.add(current.node);
    current.focus?.();
    await renderOnce();
    await keys.typeText("hi", 5);
    keys.pressEnter();
    await wait(60); // still mid-turn

    await keys.typeText("/back", 5);
    keys.pressEnter();
    await wait(30);
    expect(wentBack).toBe(true);
    // Navigation owners dispose after handling the request; the chat no
    // longer destroys itself because campaign chats can stay mounted while
    // their sibling sidebar has focus.
    current.dispose?.();
    renderer.root.remove(current.node);
    current.node.destroyRecursively();
    current = null;
    await wait(600); // long enough for the turn to finish after we're gone
  });

  describe("leaving while a tool runs", () => {
    /** A session's saved conversation; `open` gives each chat its own hold on it, as opening the session does. */
    async function sharedLog(): Promise<{ open: () => ChatLogStore; messages: () => Promise<ChatMessage[]> }> {
      const { campaigns } = makeMemoryWorkspace();
      await campaigns.makeDir("CoS");
      const open = () => openChatLog(campaigns, "CoS", 1, "plan");
      return { open, messages: () => open().load() };
    }

    /** A chat left while its tool is held; `finish` lets the turn end. */
    async function leaveMidTool(chatLog: ChatLogStore): Promise<{ finish: () => Promise<void> }> {
      let release = (): void => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const provider: ChatProvider = {
        async *streamChat(messages): AsyncGenerator<ChatEvent> {
          if (messages.some((m) => m.role === "tool")) yield { type: "text", delta: "Notes updated." };
          else yield { type: "tool_call", toolCall: { index: 0, id: "c1", name: "slow", arguments: "{}" } };
        },
      };
      const slow: AgentTool = {
        definition: { type: "function", function: { name: "slow", description: "slow", parameters: { type: "object", properties: {} } } },
        execute: async () => {
          await held;
          return "wrote the notes";
        },
      };
      const chat = await makeChatScreen(renderer, { provider, loadTurnContext: async () => ({ tools: [slow] }), chatLog, onBack: () => {} });
      renderer.root.add(chat.node);
      chat.focus?.();
      await keys.typeText("plan it");
      keys.pressEnter();
      await wait();
      chat.dispose?.();
      renderer.root.remove(chat.node);
      chat.node.destroyRecursively();
      await wait();
      return {
        finish: async () => {
          release();
          await wait();
        },
      };
    }

    const contents = (messages: ChatMessage[]): string[] => messages.map((message) => message.content);

    test("closing the chat says when what it did so far is saved, without waiting for the turn", async () => {
      const log = await sharedLog();
      let land = (): void => {};
      const landing = new Promise<void>((resolve) => (land = resolve));
      const opened = log.open();
      const store: ChatLogStore = {
        load: opened.load,
        save: async (messages) => {
          const copy = structuredClone(messages);
          await landing;
          await opened.save(copy);
        },
      };
      const provider: ChatProvider = {
        async *streamChat(): AsyncGenerator<ChatEvent> {
          yield { type: "text", delta: "Half a" };
          await new Promise(() => {});
        },
      };
      const chat = await makeChatScreen(renderer, { provider, chatLog: store, onBack: () => {} });
      renderer.root.add(chat.node);
      chat.focus?.();
      await keys.typeText("plan it");
      keys.pressEnter();
      await wait();
      const closed = chat.dispose?.();
      renderer.root.remove(chat.node);
      chat.node.destroyRecursively();
      expect(await log.messages()).toEqual([]);
      land();
      await closed;
      expect(contents(await log.messages())).toEqual(["plan it", "Half a"]);
    });

    test("the turn's outcome is saved once it finishes", async () => {
      const log = await sharedLog();
      const { finish } = await leaveMidTool(log.open());
      // Resumable even if the app quits now: the call has a result.
      expect(contents(await log.messages())).toEqual(["plan it", "", CALL_UNFINISHED]);
      await finish();
      expect(contents(await log.messages())).toEqual(["plan it", "", "wrote the notes", "Notes updated."]);
    });

    test("it never replaces what was said in the session since", async () => {
      const log = await sharedLog();
      const { finish } = await leaveMidTool(log.open());
      current = await makeChatScreen(renderer, { provider: okProvider, chatLog: log.open(), onBack: () => {} });
      renderer.root.add(current.node);
      current.focus?.();
      await keys.typeText("back again");
      keys.pressEnter();
      await wait();
      await finish();
      expect(contents(await log.messages())).toEqual(["plan it", "", CALL_UNFINISHED, "back again", "Hello world"]);
    });

    test("a conversation changed there meanwhile is shown as it is now after /reload, notices gone", async () => {
      const log = await sharedLog();
      current = await makeChatScreen(renderer, { provider: okProvider, chatLog: log.open(), onBack: () => {} });
      renderer.root.add(current.node);
      current.focus?.();
      await log.open().save([{ role: "user", content: "from the other window" }]);
      await keys.typeText("from here");
      keys.pressEnter();
      await wait();
      expect(captureCharFrame()).toContain("changed somewhere else");
      await keys.typeText("/reload");
      keys.pressEnter();
      await wait();
      const frame = captureCharFrame();
      expect(frame).toContain("from the other window");
      expect(frame).not.toContain("from here");
      expect(frame).not.toContain("changed somewhere else");
      await keys.typeText("and on");
      keys.pressEnter();
      await wait();
      expect(contents(await log.messages())).toEqual(["from the other window", "and on", "Hello world"]);
    });

    test("only looking at the session again doesn't undo it", async () => {
      const log = await sharedLog();
      const { finish } = await leaveMidTool(log.open());
      current = await makeChatScreen(renderer, { provider: okProvider, chatLog: log.open(), onBack: () => {} });
      await finish();
      current.dispose?.();
      current = null;
      await wait();
      expect(contents(await log.messages())).toEqual(["plan it", "", "wrote the notes", "Notes updated."]);
    });
  });

  test("streaming mode without tools prepends the system prompt", async () => {
    let received: ChatMessage[] = [];
    const captureProvider: ChatProvider = {
      async *streamChat(messages) {
        received = [...messages];
        yield { type: "text", delta: "ok" };
      },
    };

    current = await makeChatScreen(renderer, {
      provider: captureProvider,
      loadTurnContext: async () => ({ systemPrompt: "You are a one-shot planner." }),
      onBack: () => {},
    });
    renderer.root.add(current.node);
    current.focus?.();
    await renderOnce();

    await keys.typeText("plan an encounter", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();

    expect(received[0]).toEqual({ role: "system", content: "You are a one-shot planner." });
    expect(received[1]!.content).toBe("plan an encounter");
    // the system prompt must not leak into the transcript
    expect(captureCharFrame().includes("one-shot planner")).toBe(false);
  });

  test("planning mode runs tools and streams the final answer", async () => {
    const toolProvider: ChatProvider = {
      async *streamChat(messages): AsyncGenerator<ChatEvent> {
        if (messages.some((m) => m.role === "tool")) {
          yield { type: "text", delta: "All set." };
          return;
        }
        yield {
          type: "tool_call",
          toolCall: { index: 0, id: "c1", name: "echo", arguments: '{"word":"hi"}' },
        };
      },
    };
    const tools: AgentTool[] = [
      {
        definition: {
          type: "function",
          function: { name: "echo", description: "echo", parameters: { type: "object", properties: {} } },
        },
        execute: () => "ok",
      },
    ];

    current = await makeChatScreen(renderer, {
      provider: toolProvider,
      loadTurnContext: async () => ({ systemPrompt: "You plan.", tools }),
      onBack: () => {},
    });
    renderer.root.add(current.node);
    current.focus?.();
    await renderOnce();

    await keys.typeText("do it", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();

    const frame = captureCharFrame();
    expect(frame.includes("do it")).toBe(true);
    expect(frame.includes("All set.")).toBe(true);
    // exactly one assistant reply, no duplicate/empty lines
    expect((frame.match(/All set\./g) ?? []).length).toBe(1);
    expect(frame.includes("Scribe:")).toBe(false);
  });

  describe("activity rows", () => {
    /**
     * Calls a *registered* tool name so the real label lookup is exercised,
     * with a local stub standing in for the tool's body.
     */
    function activityProvider(): ChatProvider {
      return {
        async *streamChat(messages): AsyncGenerator<ChatEvent> {
          // Keyed off the *last* message, not "any tool message", so a second
          // user turn calls the tool again instead of replying straight away.
          if (messages[messages.length - 1]?.role === "tool") {
            yield { type: "text", delta: "All set." };
            return;
          }
          yield {
            type: "tool_call",
            toolCall: { index: 0, id: "c1", name: "list_sessions", arguments: "{}" },
          };
        },
      };
    }

    const stubTools: AgentTool[] = [
      {
        definition: {
          type: "function",
          function: { name: "list_sessions", description: "list", parameters: { type: "object", properties: {} } },
        },
        execute: () => "none yet",
      },
    ];

    async function runTurn(): Promise<string> {
      current = await makeChatScreen(renderer, {
        provider: activityProvider(),
        loadTurnContext: async () => ({ tools: stubTools }),
        onBack: () => {},
      });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();
      await keys.typeText("what happened last time?", 5);
      keys.pressEnter();
      await wait();
      await renderOnce();
      return captureCharFrame();
    }

    test("activities settle with durations in one block above the reply", async () => {
      const frame = await runTurn();
      // Thinking, the tool, then thinking again before the reply streamed.
      expect(/Thought · \d+\.\d+s/.test(frame)).toBe(true);
      expect(/Looked over the sessions · \d+\.\d+s/.test(frame)).toBe(true);
      // Nothing is left running once the turn is over.
      expect(frame.includes("Scribe is thinking…")).toBe(false);
      expect(frame.includes("Looking over the sessions…")).toBe(false);
      // No blank line between them: they share a single muted-rule block.
      expect(/Thought ·[^\n]*\n *│ +Looked over the sessions ·/.test(frame)).toBe(true);
      // And the block sits above the prose it produced.
      expect(frame.indexOf("Looked over the sessions")).toBeLessThan(frame.indexOf("All set."));
    });

    test("Scribe is writing shows while a tool call streams in, then makes way for the tool", async () => {
      let release = (): void => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const provider: ChatProvider = {
        async *streamChat(messages): AsyncGenerator<ChatEvent> {
          if (messages[messages.length - 1]?.role === "tool") {
            yield { type: "text", delta: "All set." };
            return;
          }
          yield { type: "text", delta: "Let me look." };
          yield { type: "tool_call", toolCall: { index: 0, id: "c1", name: "list_sessions", arguments: "{" } };
          await held;
          yield { type: "tool_call", toolCall: { index: 0, id: "", name: "", arguments: "}" } };
        },
      };
      current = await makeChatScreen(renderer, { provider, loadTurnContext: async () => ({ tools: stubTools }), onBack: () => {} });
      renderer.root.add(current.node);
      current.focus?.();
      await keys.typeText("what happened?", 5);
      keys.pressEnter();
      await wait();
      await renderOnce();
      expect(captureCharFrame()).toMatch(/Let me look\.[^\n]*\n\s*\n *│ +Scribe is writing…/);

      release();
      await wait();
      await renderOnce();
      const frame = captureCharFrame();
      expect(frame).not.toContain("Scribe is writing");
      // The block it had to itself went with it: one blank row, then the tool's own.
      expect(frame).toMatch(/Let me look\.[^\n]*\n\s*\n *│ +Looked over the sessions ·/);
    });

    test("a new user message starts a fresh block rather than growing the old one", async () => {
      await runTurn();
      await keys.typeText("and now?", 5);
      keys.pressEnter();
      await wait();
      await renderOnce();

      // The second turn's activity lands *below* the new user message rather
      // than joining the block from the first turn. Checked against the last
      // occurrence, since the earlier rows may have scrolled out of view.
      const frame = captureCharFrame();
      expect(frame.lastIndexOf("Looked over the sessions")).toBeGreaterThan(frame.indexOf("and now?"));
    });
  });

  describe("reasoningHeadline", () => {
    test("takes the latest complete bold title, without its stars", () => {
      expect(reasoningHeadline("**Planning a collaboration**\n\nI need to ask.\n\n**Developing `haunted` choices**\n\nMore."))
        .toBe("Developing haunted choices");
    });

    test("a title still streaming shows nothing rather than a stub, then the last whole one", () => {
      expect(reasoningHeadline("**Planning a coll")).toBe("");
      expect(reasoningHeadline("**Planning**\n\nText.\n\n**Develop")).toBe("Planning");
    });

    test("reasoning that opens with a bold label isn't a title, so it reads as a sentence", () => {
      expect(reasoningHeadline("**Goal:** draft three NPCs for the tavern.\nThen check the notes.")).toBe(
        "Goal: draft three NPCs for the tavern",
      );
      expect(reasoningHeadline("**Goal:** draft three")).toBe("Goal: draft three");
    });

    test("read delta by delta, it gives what reading the whole text at each point would", () => {
      const text =
        "Hmm, a heist. **Big** one.\n\n**Reading the room**\n\nThe table wants a twist.\n**Goal:** a vault.\n\n**Picking a vault**\nSky barge.";
      for (const size of [1, 2, 3, 7]) {
        const read = makeHeadlineReader();
        for (let end = size; end < text.length + size; end += size) {
          const sofar = text.slice(0, end);
          expect(read(sofar)).toBe(reasoningHeadline(sofar));
        }
      }
      // A text that doesn't continue the last one starts over.
      const read = makeHeadlineReader();
      read("**Old title**\nMore and more text.");
      expect(read("Fresh start.")).toBe("Fresh start");
    });

    test("untitled reasoning gives its first sentence, end stop dropped", () => {
      expect(reasoningHeadline("  Okay, the user wants a heist. Let me think.")).toBe("Okay, the user wants a heist");
      expect(reasoningHeadline("Hmm, *three* players\nso balance")).toBe("Hmm, three players");
      expect(reasoningHeadline("Still going")).toBe("Still going");
      expect(reasoningHeadline("   ")).toBe("");
    });
  });

  describe("reasoningTail", () => {
    test("the last lines as they'd wrap, without titles, blank lines, or markdown", () => {
      const text = "**Reading the room**\n\nThe table wants a *heist* with a twist.\n\n**Picking a vault**\n\nA sky barge.";
      expect(reasoningTail(text, 20)).toEqual(["The table wants a", "heist with a twist.", "A sky barge."]);
      expect(reasoningTail(text, 80, 2)).toEqual(["The table wants a heist with a twist.", "A sky barge."]);
    });

    test("a title still streaming in is left out, and a word wider than the row is split", () => {
      expect(reasoningTail("Some thought.\n\n**Picking a va", 40)).toEqual(["Some thought."]);
      expect(reasoningTail("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    });

    test("a line that only opens with bold stays, even as the last one", () => {
      expect(reasoningTail("Plan the tavern.\n**Note:** keep it short.", 80)).toEqual([
        "Plan the tavern.",
        "Note: keep it short.",
      ]);
    });

    test("nothing fits nowhere", () => {
      expect(reasoningTail("Some thought.", 0)).toEqual([]);
      expect(reasoningTail("", 40)).toEqual([]);
    });
  });

  describe("thinking", () => {
    /** Reasons, calls a tool, then reasons again before replying. */
    function thinkingProvider(): ChatProvider {
      return {
        async *streamChat(messages): AsyncGenerator<ChatEvent> {
          if (messages[messages.length - 1]?.role === "tool") {
            yield { type: "reasoning", delta: "Nothing yet, " };
            yield { type: "reasoning", delta: "so say so." };
            yield { type: "text", delta: "All set." };
            return;
          }
          yield { type: "reasoning", delta: "Check the sessions first." };
          yield { type: "tool_call", toolCall: { index: 0, id: "c1", name: "list_sessions", arguments: "{}" } };
        },
      };
    }
    const stubTools: AgentTool[] = [
      {
        definition: {
          type: "function",
          function: { name: "list_sessions", description: "list", parameters: { type: "object", properties: {} } },
        },
        execute: () => "none yet",
      },
    ];

    async function runTurn(
      options: { provider?: ChatProvider; tools?: AgentTool[]; showThinking?: boolean; command?: boolean } = {},
    ): Promise<string> {
      current = await makeChatScreen(renderer, {
        provider: options.provider ?? thinkingProvider(),
        loadTurnContext: async () => ({ tools: options.tools ?? stubTools }),
        ...(options.showThinking !== undefined ? { showThinking: options.showThinking } : {}),
        // Stands in for /thinking, without its settings file.
        commands: [{ name: "thinking", description: "", whileBusy: true, run: (chat) => chat.setShowThinking(true) }],
        onBack: () => {},
      });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();
      await keys.typeText("what happened last time?", 5);
      keys.pressEnter();
      await wait();
      await renderOnce();
      return captureCharFrame();
    }

    test("each Thought row ends with its reasoning's headline, the activity block left whole", async () => {
      const frame = await runTurn();
      // A headline per thinking row, on the row itself.
      expect(frame).toMatch(/Thought · [\d.]+s — Check the sessions first *\n/);
      expect(frame).toMatch(/Thought · [\d.]+s — Nothing yet, so say so *\n/);
      // In order, above the reply they led to.
      expect(frame.indexOf("Check the sessions first")).toBeLessThan(frame.indexOf("Looked over the sessions"));
      expect(frame.indexOf("Nothing yet, so say so")).toBeLessThan(frame.indexOf("All set."));
      // Still one block under the muted rule, each thought's lines beneath its row.
      expect(frame).toMatch(/Check the sessions first *\n *│ {4}Check the sessions first\. *\n *│ +Looked over the sessions ·/);
    });

    test("a model's bold titles become the headline, the latest one winning while it thinks", async () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const frame = await runTurn({
        provider: {
          async *streamChat(): AsyncGenerator<ChatEvent> {
            yield { type: "reasoning", delta: "**Reading the room**\n\nThe table wants a heist. " };
            yield { type: "reasoning", delta: "\n\n**Picking a vault**" };
            await released;
            yield { type: "text", delta: "The Sky-Barge Job" };
          },
        },
      });
      expect(frame).toContain("Scribe is thinking… — Picking a vault");
      expect(frame).not.toContain("Reading the room");
      expect(frame).not.toContain("**");
      // While it thinks, its latest lines show indented under the row.
      expect(frame).toMatch(/Picking a vault *\n *│ {4}The table wants a heist\./);
      release();
      await wait();
      await renderOnce();
      const settled = captureCharFrame();
      expect(settled).toMatch(/Thought · [\d.]+s — Picking a vault/);
      // The lines stay once the thought ends, so nothing jumps.
      expect(settled).toMatch(/Picking a vault *\n *│ {4}The table wants a heist\./);
    });

    test("a long headline is cut to the row, never wrapped", async () => {
      const long = "Weighing every possible ending for the haunted toy workshop ".repeat(3);
      const frame = await runTurn({
        provider: {
          async *streamChat(): AsyncGenerator<ChatEvent> {
            yield { type: "reasoning", delta: `**${long.trim()}**` };
            yield { type: "text", delta: "Done." };
          },
        },
      });
      const lines = frame.split("\n");
      const row = lines.findIndex((line) => line.includes("Thought ·"));
      // Cut at its end, not out of the middle, and still on the row.
      expect(lines[row]).toMatch(/— Weighing every possible ending .*…/);
      expect(lines[row]).not.toContain("...");
      // The next line is the reply's gap, not the rest of the headline.
      expect(lines[row + 1]).not.toContain("workshop");
    });

    test("turned off, only the Thought rows show; turning it on shows the earlier headlines too", async () => {
      const frame = await runTurn({ showThinking: false });
      expect(frame).toMatch(/Thought · [\d.]+s *\n/);
      expect(frame).not.toContain("Check the sessions first");
      expect(frame).toContain("All set.");

      await keys.typeText("/thinking", 5);
      await wait(60);
      keys.pressEnter();
      await wait(100);
      await renderOnce();
      expect(captureCharFrame()).toContain("— Check the sessions first");
    });

    test("plain streaming (no tools) shows reasoning too, and keeps it on the reply for the log", async () => {
      const saved: ChatMessage[][] = [];
      current = await makeChatScreen(renderer, {
        provider: {
          async *streamChat(): AsyncGenerator<ChatEvent> {
            yield { type: "reasoning", delta: "A greeting." };
            yield { type: "text", delta: "Hello!" };
          },
        },
        chatLog: { load: async () => [], save: async (messages) => void saved.push(structuredClone(messages)) },
        onBack: () => {},
      });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();
      await keys.typeText("hi", 5);
      keys.pressEnter();
      await wait();
      await renderOnce();
      const frame = captureCharFrame();
      expect(frame.indexOf("Thought")).toBeGreaterThan(-1);
      expect(frame).toMatch(/Thought · [\d.]+s — A greeting *\n/);
      expect(frame.indexOf("A greeting")).toBeLessThan(frame.indexOf("Hello!"));
      expect(saved.at(-1)?.at(-1)).toEqual({ role: "assistant", content: "Hello!", reasoning: "A greeting." });
    });
  });

  // Regression: OpenTUI clips *text* to the scroll viewport but draws a box's
  // own border and background unclipped, so a transcript row straddling the top
  // edge used to paint its left rule over the title bar and the blank row above
  // it. The title bar covers both rows with an opaque band — see chat.ts.
  test("a transcript row scrolled past the top never paints over the header", async () => {
    let calls = 0;
    // Enough tool calls that the activity block is taller than the viewport, so
    // it is guaranteed to straddle the top edge once the turn settles.
    const chattyProvider: ChatProvider = {
      async *streamChat(): AsyncGenerator<ChatEvent> {
        if (calls++ >= 20) {
          yield { type: "text", delta: "All set." };
          return;
        }
        yield {
          type: "tool_call",
          toolCall: { index: 0, id: `c${calls}`, name: "echo", arguments: "{}" },
        };
      },
    };
    const tools: AgentTool[] = [
      {
        definition: {
          type: "function",
          function: { name: "echo", description: "echo", parameters: { type: "object", properties: {} } },
        },
        execute: () => "ok",
      },
    ];

    current = await makeChatScreen(renderer, {
      provider: chattyProvider,
      loadTurnContext: async () => ({ systemPrompt: "You plan.", tools }),
      model: "test-model",
      onBack: () => {},
    });
    renderer.root.add(current.node);
    current.focus?.();
    await renderOnce();
    await keys.typeText("overflow-marker", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();

    const rows = captureCharFrame().split("\n");
    expect(rows[0]!.trim()).toBe("");
    expect(rows[1]!).toContain("Drafting Table");
    expect(rows[1]!).toContain("test-model");
    // The transcript really did overflow, so the assertions above mean
    // something: the user message has scrolled out of view.
    expect(rows.join("\n").includes("overflow-marker")).toBe(false);
  });

  // Regression: MarkdownRenderable only builds a synchronous first paint while
  // `streaming` is on. With it off, blocks wait on an async tree-sitter highlight
  // and paint blank for a frame — a visible flicker mid-conversation and a blank
  // first frame for rows built from existing content. See makeRow in chat.ts.
  describe("markdown never blanks out", () => {
    const MARKDOWN = "Here you go:\n\n- **System** (D&D 5e)\n- **Party size**\n\nWhat do you have in mind?";

    /** Every MarkdownRenderable currently in the tree. */
    function markdownRows(node: Renderable = renderer.root): MarkdownRenderable[] {
      const found = node instanceof MarkdownRenderable ? [node] : [];
      for (const child of node.getChildren()) found.push(...markdownRows(child));
      return found;
    }

    test("transcript rows are never taken out of streaming mode", async () => {
      const chunkedProvider: ChatProvider = {
        async *streamChat(): AsyncGenerator<ChatEvent> {
          for (const chunk of MARKDOWN.match(/[\s\S]{1,8}/g) ?? []) {
            await new Promise((r) => setTimeout(r, 2));
            yield { type: "text", delta: chunk };
          }
        },
      };
      await open(chunkedProvider);
      await keys.typeText("hi", 5);
      keys.pressEnter();
      await wait();
      await renderOnce();

      expect(captureCharFrame().includes("What do you have in mind?")).toBe(true);
      const rows = markdownRows();
      expect(rows.length).toBe(2);
      // Turning this off rebuilds every block without a synchronous first paint,
      // which blanks the whole transcript for a frame.
      expect(rows.map((r) => r.streaming)).toEqual([true, true]);
    });

    test("a resumed transcript paints on its very first frame", async () => {
      const chatLog: ChatLogStore = {
        load: async () => [
          { role: "user", content: "previous question" },
          { role: "assistant", content: MARKDOWN },
        ],
        save: async () => {},
      };

      current = await makeChatScreen(renderer, { provider: okProvider, chatLog, onBack: () => {} });
      renderer.root.add(current.node);
      current.focus?.();
      // No settling delay: the first painted frame must already have the text.
      await renderOnce();

      const frame = captureCharFrame();
      expect(frame.includes("previous question")).toBe(true);
      expect(frame.includes("What do you have in mind?")).toBe(true);
    });
  });

  // The ask_user widget: the agent puts a question where the prompt box was,
  // the turn blocks on it, and the settled exchange stays in the transcript.
  // These drive the real tool through a real AskChannel, so the wiring between
  // gateway, tool, channel and screen is covered end to end.
  describe("ask_user questions", () => {
    const PROMPT_HINT = "Enter to send";
    const ONE_OF_TWO = JSON.stringify({
      question: "Which hook drives session 2?",
      header: "Session hook",
      options: [{ label: "The missing bell-ringer" }, { label: "A caravan gone silent" }],
    });

    /** Counts turns so we can tell the loop actually resumed after an answer. */
    let turns = 0;

    /**
     * Calls ask_user on the first turn, then answers once a result comes back.
     * `replyDelay` stalls that final reply, so a test can look at the screen
     * while the turn is still in flight.
     */
    function askingProvider(args: string, replyDelay = 0): ChatProvider {
      return {
        async *streamChat(messages): AsyncGenerator<ChatEvent> {
          turns++;
          if (messages.some((m) => m.role === "tool")) {
            if (replyDelay > 0) await new Promise((r) => setTimeout(r, replyDelay));
            yield { type: "text", delta: "Locked in." };
            return;
          }
          yield { type: "tool_call", toolCall: { index: 0, id: "c1", name: "ask_user", arguments: args } };
        },
      };
    }

    /** Open a chat wired for ask_user and send a message so the question appears. */
    async function ask(args: string, chatLog?: ChatLogStore, replyDelay = 0): Promise<void> {
      turns = 0;
      const channel = makeAskChannel();
      current = await makeChatScreen(renderer, {
        provider: askingProvider(args, replyDelay),
        loadTurnContext: async () => ({ tools: resolveTools(["ask_user"], { ask: channel }) }),
        ask: channel,
        ...(chatLog ? { chatLog } : {}),
        onBack: () => {
          wentBack = true;
        },
      });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();
      await keys.typeText("plan it", 5);
      keys.pressEnter();
      await wait();
      await renderOnce();
    }

    test("a question takes the prompt box's place", async () => {
      await ask(ONE_OF_TWO);
      const frame = captureCharFrame();
      expect(frame.includes("Which hook drives session 2?")).toBe(true);
      expect(frame.includes("SESSION HOOK")).toBe(true);
      expect(frame.includes("The missing bell-ringer")).toBe(true);
      expect(frame.includes("A caravan gone silent")).toBe(true);
      // The prompt is hidden while the question is up, not merely covered.
      expect(frame.includes(PROMPT_HINT)).toBe(false);
      // The widget is its own indicator: ask_user gets no activity row, so
      // nothing announces the wait a second time.
      expect(frame.includes("Waiting for your answer")).toBe(false);
      // Still mid-turn: the tool result hasn't gone back to the model yet.
      expect(turns).toBe(1);
    });

    test("a question arriving while embedded chat is hidden does not steal focus", async () => {
      let active = true;
      const states: string[] = [];
      const channel = makeAskChannel();
      current = await makeChatScreen(renderer, {
        provider: askingProvider(ONE_OF_TWO),
        loadTurnContext: async () => ({ tools: resolveTools(["ask_user"], { ask: channel }) }),
        ask: channel,
        isInputActive: () => active,
        onStateChange: (state) => states.push(state),
        onBack: () => {},
      });
      renderer.root.add(current.node);
      current.focus?.();
      await keys.typeText("plan it", 3);
      keys.pressEnter();
      active = false;
      const outside = new BoxRenderable(renderer, { width: 1, height: 1, focusable: true });
      renderer.root.add(outside);
      outside.focus();
      await wait(80);

      expect(states).toContain("awaiting-answer");
      expect(renderer.currentFocusedRenderable).toBe(outside);
      active = true;
      current.focus?.();
      keys.pressKey("1");
      await wait();
      expect(states.at(-1)).toBe("idle");
    });

    test("a digit picks an option, and the turn resumes with the answer", async () => {
      await ask(ONE_OF_TWO);
      keys.pressKey("2");
      await wait();
      await renderOnce();

      const frame = captureCharFrame();
      expect(turns).toBe(2);
      expect(frame.includes("Locked in.")).toBe(true);
      // The settled exchange stays visible as a compact Q&A row...
      expect(frame.includes("→ A caravan gone silent")).toBe(true);
      // ...and the prompt box comes back.
      expect(frame.includes(PROMPT_HINT)).toBe(true);
    });

    // Regression: the thinking row used to be opened when the question widget
    // closed, which is before the answered exchange reaches the transcript.
    // Pinned rows land at the end, so it appeared *above* the answer it
    // followed. It is opened when the next model turn is announced instead.
    test("the answer appears before the model replies, with subsequent thinking below it", async () => {
      await ask(ONE_OF_TWO, undefined, 300);
      keys.pressKey("2");
      await wait(80); // answered, reply still stalled, so the row is live
      await renderOnce();

      const midTurn = captureCharFrame();
      expect(midTurn).toContain("→ A caravan gone silent");
      expect(midTurn).not.toContain("Locked in.");
      expect(midTurn.includes("Scribe is thinking…")).toBe(true);
      expect(midTurn.indexOf("Scribe is thinking…")).toBeGreaterThan(
        midTurn.indexOf("→ A caravan gone silent"),
      );

      await wait(400);
      await renderOnce();
      const settled = captureCharFrame();
      expect(settled).toContain("Locked in.");
      expect((settled.match(/→ A caravan gone silent/g) ?? []).length).toBe(1);
      // And it settles rather than sitting there present-tense forever.
      expect(settled.includes("Scribe is thinking…")).toBe(false);
      expect(settled.lastIndexOf("Thought ·")).toBeGreaterThan(
        settled.indexOf("→ A caravan gone silent"),
      );
    });

    test("arrows move the selection and Enter chooses it", async () => {
      await ask(ONE_OF_TWO);
      keys.pressArrow("down");
      await renderOnce();
      keys.pressEnter();
      await wait();
      await renderOnce();
      expect(captureCharFrame().includes("→ A caravan gone silent")).toBe(true);
    });

    test("Escape dismisses the question without leaving the chat", async () => {
      // Escape normally exits the chat screen. While a question is up it must
      // mean "skip this question" — otherwise leaving would strand the turn.
      await ask(ONE_OF_TWO);
      keys.pressKey("ESCAPE");
      await wait(500);
      await renderOnce();

      expect(wentBack).toBe(false);
      // The agent was told, and carried on.
      expect(turns).toBe(2);
      const frame = captureCharFrame();
      expect(frame.includes("Locked in.")).toBe(true);
      expect(frame.includes(PROMPT_HINT)).toBe(true);
      // A skipped fork isn't part of the story, so it leaves no row.
      expect(frame.includes("Which hook drives session 2?")).toBe(false);

      // And Escape goes back to meaning "confirm leaving" again.
      keys.pressKey("ESCAPE");
      await wait(100);
      expect(wentBack).toBe(false);
      keys.pressKey("ESCAPE");
      await wait(100);
      expect(wentBack).toBe(true);
    });

    test("Space toggles and Enter confirms in multi-select", async () => {
      await ask(
        JSON.stringify({
          question: "Which omens appear?",
          options: [{ label: "Blood rain" }, { label: "Silent bells" }, { label: "Dead crows" }],
          multiple: true,
          custom: false,
        }),
      );
      expect(captureCharFrame().includes("[ ]")).toBe(true);

      keys.pressKey(" ");
      keys.pressArrow("down");
      keys.pressArrow("down");
      keys.pressKey(" ");
      await renderOnce();
      keys.pressEnter();
      await wait();
      await renderOnce();

      // Only selected options are emitted.
      expect(captureCharFrame().includes("→ Blood rain, Dead crows")).toBe(true);
    });

    test("confirming nothing in multi-select nudges instead of answering blank", async () => {
      await ask(
        JSON.stringify({
          question: "Which omens appear?",
          options: [{ label: "Blood rain" }],
          multiple: true,
        }),
      );
      keys.pressEnter();
      await renderOnce();
      expect(captureCharFrame().includes("Pick at least one option")).toBe(true);
      expect(turns).toBe(1); // still waiting
    });

    test("the user can type an answer none of the options cover", async () => {
      await ask(ONE_OF_TWO);
      // Row 3 is the "type your own answer" row.
      keys.pressKey("3");
      await renderOnce();
      await keys.typeText("A funeral that won't end", 3);
      keys.pressEnter();
      await wait();
      await renderOnce();

      const frame = captureCharFrame();
      expect(frame.includes("→ A funeral that won't end")).toBe(true);
      expect(frame.includes("Locked in.")).toBe(true);
    });

    test("refocusing the chat preserves an in-progress custom answer", async () => {
      await ask(ONE_OF_TWO);
      keys.pressKey("3");
      await renderOnce();

      // Campaign workspace reselection calls ChatScreen.focus(). The visible
      // ask editor, not the hidden normal prompt, must retain keyboard focus.
      current?.focus?.();
      await keys.typeText("A masked envoy", 3);
      keys.pressEnter();
      await wait();
      await renderOnce();

      const frame = captureCharFrame();
      expect(frame).toContain("→ A masked envoy");
      expect(frame).toContain("Locked in.");
    });

    test("a typed answer can be combined with picked options", async () => {
      await ask(
        JSON.stringify({
          question: "Which omens appear?",
          options: [{ label: "Blood rain" }, { label: "Silent bells" }],
          multiple: true,
        }),
      );
      keys.pressKey(" "); // toggle "Blood rain"
      keys.pressArrow("down");
      keys.pressArrow("down"); // the "type your own" row
      keys.pressEnter(); // opens the editor
      await renderOnce();
      await keys.typeText("A second moon", 3);
      keys.pressEnter(); // adds it to the selection, back to the list
      await renderOnce();
      expect(captureCharFrame().includes("[x] A second moon")).toBe(true);

      keys.pressEnter(); // confirm
      await wait();
      await renderOnce();
      expect(captureCharFrame().includes("→ Blood rain, A second moon")).toBe(true);
    });

    test("custom answers can be turned off", async () => {
      await ask(
        JSON.stringify({
          question: "Which omens appear?",
          options: [{ label: "Blood rain" }],
          custom: false,
        }),
      );
      expect(captureCharFrame().includes("Type your own answer")).toBe(false);
    });

    test("an answered question is restored from a saved conversation", async () => {
      // Rendering is derived from the assistant's tool_calls plus the tool
      // result, both of which the log already stores — so resume needs no
      // extra persistence and no migration.
      const chatLog: ChatLogStore = {
        load: async () => [
          { role: "user", content: "plan it" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              { id: "c1", type: "function", function: { name: "ask_user", arguments: "{}" } },
              { id: "c2", type: "function", function: { name: "list_sessions", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "c1", content: "Asked: Which hook?\nAnswer: The bell-ringer" },
          { role: "tool", tool_call_id: "c2", content: "1. \"Death House\" [planning]" },
          { role: "assistant", content: "Locked in." },
        ],
        save: async () => {},
      };

      current = await makeChatScreen(renderer, { provider: okProvider, chatLog, onBack: () => {} });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();

      const frame = captureCharFrame();
      expect(frame.includes("Which hook?")).toBe(true);
      expect(frame.includes("→ The bell-ringer")).toBe(true);
      // Only ask_user results surface; other tool output stays out of the transcript.
      expect(frame.includes("Death House")).toBe(false);
    });

    test("leaving mid-question doesn't strand the turn", async () => {
      // Nothing on screen will ever resolve the question once the screen is
      // gone, so disposing has to settle it as a decline.
      await ask(ONE_OF_TWO);
      expect(turns).toBe(1);

      current?.dispose?.();
      current = null;
      await wait();

      // The loop got its result and finished rather than awaiting forever.
      expect(turns).toBe(2);
    });

    test("Ctrl+C arms quit without dismissing an active question", async () => {
      await ask(ONE_OF_TWO);
      expect(current?.handleInterrupt?.(() => {})).toBe("handled");
      await renderOnce();
      expect(captureCharFrame().includes("Which hook drives session 2?")).toBe(true);

      expect(current?.handleInterrupt?.(() => {})).toBe("quit");
      await renderOnce();
      expect(captureCharFrame().includes("Which hook drives session 2?")).toBe(true);
    });
  });

  // The prompt-anchored completion popup: a list that opens off the top edge of
  // the chat box. It overlays the transcript rather than displacing it, and it
  // borrows the keyboard from the prompt without taking focus.
  describe("completion popup", () => {
    const PROMPT_HINT = "Enter to send";

    /** Mentions with descriptions, to exercise matching on both fields. */
    const mentions: CompletionSource = {
      trigger: "@",
      items: (query) => {
        const all: CompletionItem[] = [
          { label: "@session-1", description: "Death House · planning", insert: 'session 1 ("Death House")' },
          { label: "@session-2", description: "The Bell Tower · ready", insert: 'session 2 ("The Bell Tower")' },
          { label: "@background", description: "The campaign premise", insert: "the campaign background" },
        ];
        return filterCompletions(all, query);
      },
    };

    async function openWithCompletions(): Promise<void> {
      current = await makeChatScreen(renderer, {
        provider: okProvider,
        completions: [mentions],
        onBack: () => {
          wentBack = true;
        },
      });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();
    }

    /** The prompt textarea, so tests can assert what substitution produced. */
    function promptText(): string {
      const find = (node: Renderable): TextareaRenderable | null => {
        if (node instanceof TextareaRenderable) return node;
        for (const child of node.getChildren()) {
          const found = find(child);
          if (found) return found;
        }
        return null;
      };
      return find(renderer.root)?.plainText ?? "";
    }

    describe("Ctrl+C", () => {
      test("first press clears the prompt, closes completions, and restores the hint after the window", async () => {
        await openWithCompletions();
        await keys.typeText("sent message", 5);
        keys.pressEnter();
        await wait();
        await renderOnce();
        expect(captureCharFrame().includes("Hello world")).toBe(true);

        await keys.typeText("draft @", 5);
        await wait(60);
        await renderOnce();
        expect(captureCharFrame().includes("@session-1")).toBe(true);

        expect(current?.handleInterrupt?.(() => {})).toBe("handled");
        await wait(60);
        await renderOnce();
        let frame = captureCharFrame();
        expect(promptText()).toBe("");
        expect(frame.includes("@session-1")).toBe(false);
        expect(frame.includes("Press Ctrl+C again to quit")).toBe(true);
        expect(frame.includes("Hello world")).toBe(true);

        await wait(750);
        await renderOnce();
        frame = captureCharFrame();
        expect(frame.includes("Press Ctrl+C again to quit")).toBe(false);
        expect(frame.includes(PROMPT_HINT)).toBe(true);
      });

      test("second press inside the window requests quit", async () => {
        await openWithCompletions();
        expect(current?.handleInterrupt?.(() => {})).toBe("handled");
        expect(current?.handleInterrupt?.(() => {})).toBe("quit");
        await renderOnce();
        expect(captureCharFrame().includes(PROMPT_HINT)).toBe(true);
      });

      test("another key cancels the pending exit", async () => {
        await openWithCompletions();
        expect(current?.handleInterrupt?.(() => {})).toBe("handled");
        keys.pressKey("x");
        await wait(30);

        // This is a new first press: it clears the intervening input rather
        // than returning the app-level quit request.
        expect(current?.handleInterrupt?.(() => {})).toBe("handled");
        expect(promptText()).toBe("");
      });

      test("a press after the window starts a fresh sequence", async () => {
        await openWithCompletions();
        expect(current?.handleInterrupt?.(() => {})).toBe("handled");
        await wait(780);
        expect(current?.handleInterrupt?.(() => {})).toBe("handled");
      });
    });

    test("typing @ opens the popup above the chat box", async () => {
      await openWithCompletions();
      await keys.typeText("look at @", 5);
      await wait(60);
      await renderOnce();

      const frame = captureCharFrame();
      const lines = frame.split("\n");
      expect(frame.includes("@session-1")).toBe(true);
      expect(frame.includes("The Bell Tower")).toBe(true);
      // It sits above the prompt, not below it, and the prompt is still there:
      // the popup overlays the transcript rather than replacing the chat box.
      const popupLine = lines.findIndex((l) => l.includes("@session-1"));
      const hintLine = lines.findIndex((l) => l.includes(PROMPT_HINT));
      expect(popupLine).toBeGreaterThan(-1);
      expect(hintLine).toBeGreaterThan(popupLine);
    });

    test("the query filters on labels and descriptions alike", async () => {
      await openWithCompletions();
      await keys.typeText("@bell", 5);
      await wait(60);
      await renderOnce();

      const frame = captureCharFrame();
      // Matched by title, which the label alone would have missed.
      expect(frame.includes("@session-2")).toBe(true);
      expect(frame.includes("@session-1")).toBe(false);
      expect(frame.includes("@background")).toBe(false);
    });

    test("Enter picks the highlighted item instead of sending", async () => {
      await openWithCompletions();
      await keys.typeText("look at @sess", 5);
      await wait(60);
      keys.pressArrow("down"); // second match
      await renderOnce();
      keys.pressEnter();
      await wait(60);
      await renderOnce();

      // The trigger and query were replaced, and a trailing space added.
      expect(promptText()).toBe('look at session 2 ("The Bell Tower") ');
      // Enter completed rather than submitting, so nothing was sent.
      expect(captureCharFrame().includes("world")).toBe(false);
      // And the popup closed behind it.
      expect(captureCharFrame()).not.toContain("@session-1");
    });

    test("Tab completes too", async () => {
      await openWithCompletions();
      await keys.typeText("@back", 5);
      await wait(60);
      keys.pressTab();
      await wait(60);
      await renderOnce();
      expect(promptText()).toBe("the campaign background ");
    });

    test("Escape closes the popup but stays in the chat", async () => {
      await openWithCompletions();
      await keys.typeText("@", 5);
      await wait(60);
      await renderOnce();
      expect(captureCharFrame().includes("@session-1")).toBe(true);

      keys.pressKey("ESCAPE");
      await wait(500);
      await renderOnce();
      expect(captureCharFrame().includes("@session-1")).toBe(false);
      expect(wentBack).toBe(false);

      // Escape means "confirm leaving" again now the list is gone.
      keys.pressKey("ESCAPE");
      await wait(100);
      expect(wentBack).toBe(false);
      keys.pressKey("ESCAPE");
      await wait(100);
      expect(wentBack).toBe(true);
    });

    test("a space closes the popup, and Enter sends again", async () => {
      await openWithCompletions();
      await keys.typeText("@session-1 hello", 5);
      await wait(60);
      await renderOnce();
      expect(captureCharFrame().includes("Death House · planning")).toBe(false);

      keys.pressEnter();
      await wait();
      await renderOnce();
      expect(captureCharFrame().includes("world")).toBe(true);
    });

    test("a mid-word @ is left alone", async () => {
      // Email addresses and handles shouldn't summon a session list.
      await openWithCompletions();
      await keys.typeText("mail me at scribe@", 5);
      await wait(60);
      await renderOnce();
      expect(captureCharFrame().includes("@session-1")).toBe(false);
    });

    test("a list longer than the window scrolls to follow the selection", async () => {
      const many: CompletionSource = {
        trigger: "@",
        items: () =>
          Array.from({ length: 14 }, (_, i) => ({
            label: `@session-${i + 1}`,
            insert: `s${i + 1}`,
          })),
      };
      current = await makeChatScreen(renderer, {
        provider: okProvider,
        completions: [many],
        onBack: () => {},
      });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();

      await keys.typeText("@", 5);
      await wait(60);
      await renderOnce();
      // Eight rows by default, so the tail of the list starts off-screen.
      expect(captureCharFrame().includes("@session-8")).toBe(true);
      expect(captureCharFrame().includes("@session-9")).toBe(false);

      for (let i = 0; i < 9; i++) keys.pressArrow("down");
      await renderOnce();
      const scrolled = captureCharFrame();
      // Scrolled by the minimum needed rather than recentring.
      expect(scrolled.includes("@session-10")).toBe(true);
      expect(scrolled.includes("@session-3")).toBe(true);
      expect(scrolled.includes("@session-2")).toBe(false);

      // Selection wraps, and the window follows it back to the top.
      for (let i = 0; i < 5; i++) keys.pressArrow("down");
      await renderOnce();
      expect(captureCharFrame().includes("@session-1")).toBe(true);

      keys.pressEnter();
      await wait(60);
      expect(promptText()).toBe("s1 ");
    });

    test("no matches means no popup", async () => {
      await openWithCompletions();
      await keys.typeText("@zzz", 5);
      await wait(60);
      await renderOnce();
      expect(captureCharFrame().includes("@session")).toBe(false);
    });

    test("a rejected completion lookup closes quietly", async () => {
      const failing: CompletionSource = {
        trigger: "@",
        items: async () => {
          throw new Error("source directory unreadable");
        },
      };
      current = await makeChatScreen(renderer, {
        provider: okProvider,
        completions: [failing],
        onBack: () => {},
      });
      renderer.root.add(current.node);
      current.focus?.();

      await keys.typeText("@", 5);
      await wait(60);
      await renderOnce();

      expect(promptText()).toBe("@");
      expect(captureCharFrame().includes("source directory unreadable")).toBe(false);
    });

    describe("slash commands", () => {
      test("/ lists the chat's own commands", async () => {
        await openWithCompletions();
        await keys.typeText("/", 5);
        await wait(60);
        await renderOnce();
        const frame = captureCharFrame();
        expect(frame.includes("/clear")).toBe(true);
        expect(frame.includes("/back")).toBe(true);
      });

      test("only at the start of the prompt", async () => {
        // Dates and fractions are not commands.
        await openWithCompletions();
        await keys.typeText("on 3/", 5);
        await wait(60);
        await renderOnce();
        expect(captureCharFrame().includes("/clear")).toBe(false);
      });

      test("/back leaves the chat", async () => {
        await openWithCompletions();
        await keys.typeText("/back", 5);
        await wait(60);
        keys.pressEnter();
        await wait(200);
        expect(wentBack).toBe(true);
      });

      test("/clear asks first, and clearing empties the transcript and the log", async () => {
        let stored: ChatMessage[] = [
          { role: "user", content: "previous question" },
          { role: "assistant", content: "previous answer" },
        ];
        const chatLog: ChatLogStore = {
          load: async () => stored,
          save: async (m) => {
            stored = [...m];
          },
        };
        current = await makeChatScreen(renderer, {
          provider: okProvider,
          chatLog,
          onBack: () => {
            wentBack = true;
          },
        });
        renderer.root.add(current.node);
        current.focus?.();
        await renderOnce();
        expect(captureCharFrame().includes("previous answer")).toBe(true);

        await keys.typeText("/clear", 5);
        await wait(60);
        keys.pressEnter();
        await wait(100);
        await renderOnce();

        // Confirmation first — the history is still there.
        expect(captureCharFrame().includes("Clear this conversation?")).toBe(true);
        expect(stored).toHaveLength(2);

        // Cancel is focused by default; Tab moves to Clear.
        keys.pressTab();
        keys.pressEnter();
        await wait(200);
        await renderOnce();

        const frame = captureCharFrame();
        expect(frame.includes("previous answer")).toBe(false);
        expect(frame.includes("Clear this conversation?")).toBe(false);
        expect(stored).toEqual([]);
        // The command text was taken back out of the prompt.
        expect(promptText()).toBe("");
      });

      // Regression: the refusal is a transcript notice now, not an overwriting
      // status line, so repeating it while nothing else has happened used to
      // stack identical blocks down the screen.
      test("/clear while busy refuses once, however many times it is asked", async () => {
        const stalled: ChatProvider = {
          async *streamChat(): AsyncGenerator<ChatEvent> {
            await wait(600);
            yield { type: "text", delta: "done" };
          },
        };
        current = await makeChatScreen(renderer, {
          provider: stalled,
          completions: [mentions],
          onBack: () => {},
        });
        renderer.root.add(current.node);
        current.focus?.();
        await renderOnce();

        await keys.typeText("hi", 5);
        keys.pressEnter();
        await wait(60); // in flight, so /clear is refused

        for (let i = 0; i < 3; i++) {
          await keys.typeText("/clear", 5);
          await wait(60);
          keys.pressEnter();
          await wait(60);
        }
        await renderOnce();

        const frame = captureCharFrame();
        const refusals = (frame.match(/Can't run \/clear while Scribe is working/g) ?? []).length;
        expect(refusals).toBe(1);
        // Refused, not asked: the confirmation never came up.
        expect(frame.includes("Clear this conversation?")).toBe(false);
      });

      test("screen commands list after the built-ins and can start a turn", async () => {
        const sent: ChatMessage[][] = [];
        const provider: ChatProvider = {
          async *streamChat(messages) {
            sent.push([...messages]);
            yield { type: "text", delta: "Map drawn." };
          },
        };
        current = await makeChatScreen(renderer, {
          provider,
          commands: [{ name: "map", description: "Draw a full-page map", run: (chat) => chat.send("Draw the map.") }],
          onBack: () => {},
        });
        renderer.root.add(current.node);
        current.focus?.();
        await renderOnce();

        await keys.typeText("/", 5);
        await wait(60);
        await renderOnce();
        const frame = captureCharFrame();
        expect(frame.indexOf("/map")).toBeGreaterThan(frame.indexOf("/back"));

        await keys.typeText("ma", 5);
        await wait(60);
        keys.pressEnter();
        await wait(150);
        await renderOnce();

        expect(sent).toHaveLength(1);
        expect(sent[0]).toContainEqual({ role: "user", content: "Draw the map." });
        expect(captureCharFrame().includes("Map drawn.")).toBe(true);
        expect(promptText()).toBe("");
      });

      test("a screen command can answer with a notice instead of a turn", async () => {
        let turns = 0;
        const provider: ChatProvider = {
          async *streamChat() {
            turns++;
            yield { type: "text", delta: "unused" };
          },
        };
        current = await makeChatScreen(renderer, {
          provider,
          commands: [
            {
              name: "map",
              description: "Draw a full-page map",
              run: async (chat) => chat.notice("Save the plan first."),
            },
            {
              name: "broken",
              description: "Always fails",
              run: async () => {
                throw new Error("disk on fire");
              },
            },
          ],
          onBack: () => {},
        });
        renderer.root.add(current.node);
        current.focus?.();
        await renderOnce();

        for (const command of ["/map", "/broken"]) {
          await keys.typeText(command, 5);
          await wait(60);
          keys.pressEnter();
          await wait(60);
        }
        await renderOnce();

        const frame = captureCharFrame();
        expect(frame.includes("Save the plan first.")).toBe(true);
        expect(frame.includes("/broken failed: disk on fire")).toBe(true);
        expect(turns).toBe(0);
      });

      test("a screen command can see whether the conversation has started", async () => {
        const seen: boolean[] = [];
        current = await makeChatScreen(renderer, {
          provider: okProvider,
          commands: [{ name: "peek", description: "Peek", run: (chat) => void seen.push(chat.hasMessages()) }],
          onBack: () => {},
        });
        renderer.root.add(current.node);
        current.focus?.();
        await renderOnce();

        const peek = async () => {
          await keys.typeText("/peek", 5);
          await wait(60);
          keys.pressEnter();
          await wait(60);
        };
        await peek();
        await keys.typeText("hi", 5);
        keys.pressEnter();
        await wait(150);
        await peek();

        expect(seen).toEqual([false, true]);
      });

      test("screen commands are refused while Scribe is working", async () => {
        let ran = false;
        const stalled: ChatProvider = {
          async *streamChat(): AsyncGenerator<ChatEvent> {
            await wait(600);
            yield { type: "text", delta: "done" };
          },
        };
        current = await makeChatScreen(renderer, {
          provider: stalled,
          commands: [{ name: "map", description: "Draw a full-page map", run: () => void (ran = true) }],
          onBack: () => {},
        });
        renderer.root.add(current.node);
        current.focus?.();
        await renderOnce();

        await keys.typeText("hi", 5);
        keys.pressEnter();
        await wait(60);
        await keys.typeText("/map", 5);
        await wait(60);
        keys.pressEnter();
        await wait(60);
        await renderOnce();

        expect(captureCharFrame().includes("Can't run /map while Scribe is working")).toBe(true);
        expect(ran).toBe(false);
      });

      test("/back still leaves while Scribe is working", async () => {
        const stalled: ChatProvider = {
          async *streamChat(): AsyncGenerator<ChatEvent> {
            await wait(600);
            yield { type: "text", delta: "done" };
          },
        };
        current = await makeChatScreen(renderer, {
          provider: stalled,
          onBack: () => {
            wentBack = true;
          },
        });
        renderer.root.add(current.node);
        current.focus?.();
        await renderOnce();

        await keys.typeText("hi", 5);
        keys.pressEnter();
        await wait(60);
        await keys.typeText("/back", 5);
        await wait(60);
        keys.pressEnter();
        await wait(60);
        await renderOnce();

        expect(wentBack).toBe(true);
        expect(captureCharFrame().includes("Can't run /back")).toBe(false);
      });

      test("Escape in the clear dialog cancels without leaving the chat", async () => {
        await openWithCompletions();
        await keys.typeText("/clear", 5);
        await wait(60);
        keys.pressEnter();
        await wait(100);
        await renderOnce();
        expect(captureCharFrame().includes("Clear this conversation?")).toBe(true);

        keys.pressKey("ESCAPE");
        await wait(500);
        await renderOnce();
        expect(captureCharFrame().includes("Clear this conversation?")).toBe(false);
        expect(wentBack).toBe(false);
      });

      test("Ctrl+C arms quit without dismissing the clear dialog", async () => {
        await openWithCompletions();
        await keys.typeText("/clear", 5);
        await wait(60);
        keys.pressEnter();
        await wait(100);
        await renderOnce();

        expect(current?.handleInterrupt?.(() => {})).toBe("handled");
        await renderOnce();
        expect(captureCharFrame().includes("Clear this conversation?")).toBe(true);
        expect(current?.handleInterrupt?.(() => {})).toBe("quit");
      });
    });
  });

  test("resumes a saved conversation and persists new messages", async () => {
    let stored: ChatMessage[] = [
      { role: "user", content: "previous question" },
      { role: "assistant", content: "previous answer" },
    ];
    const chatLog: ChatLogStore = {
      load: async () => stored,
      save: async (m) => {
        stored = [...m];
      },
    };

    current = await makeChatScreen(renderer, { provider: okProvider, chatLog, onBack: () => {} });
    renderer.root.add(current.node);
    current.focus?.();
    await renderOnce();
    let frame = captureCharFrame();
    expect(frame.includes("previous question")).toBe(true);
    expect(frame.includes("previous answer")).toBe(true);

    // sending a message persists it through the chat log
    await keys.typeText("new msg", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();
    expect(stored.some((m) => m.content === "new msg")).toBe(true);
  });

  test("a history that can't be saved says so in the transcript, and the chat carries on", async () => {
    const chatLog: ChatLogStore = {
      load: async () => [],
      save: async () => {
        throw new Error("plan.jsonl is a link or isn't a regular file, so Scribe won't replace it.");
      },
    };
    current = await makeChatScreen(renderer, { provider: okProvider, chatLog, onBack: () => {} });
    renderer.root.add(current.node);
    current.focus?.();
    await renderOnce();

    await keys.typeText("new msg", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("Couldn't save this conversation: plan.jsonl is a link");
    expect(frame).toContain("new msg");
  });
  describe("message queuing", () => {
    /**
     * Each request waits for `release()` (tests decide when a turn ends instead
     * of racing a timer) and fails when `fail` says so.
     */
    function gatedProvider(fail: (call: number) => boolean = () => false) {
      const calls: ChatMessage[][] = [];
      const gates: (() => void)[] = [];
      const provider: ChatProvider = {
        async *streamChat(messages): AsyncGenerator<ChatEvent> {
          calls.push([...messages]);
          const call = calls.length;
          await new Promise<void>((resolve) => gates.push(resolve));
          if (fail(call)) throw new Error("connection refused");
          yield { type: "text", delta: `reply ${call}` };
        },
      };
      const release = async (): Promise<void> => {
        gates.shift()?.();
        await wait(30);
        await renderOnce();
      };
      return { provider, calls, release };
    }

    const lastUser = (messages: ChatMessage[] | undefined): string | undefined =>
      messages?.findLast((m) => m.role === "user")?.content;

    function promptValue(): string {
      const find = (node: Renderable): TextareaRenderable | null => {
        if (node instanceof TextareaRenderable) return node;
        for (const child of node.getChildren()) {
          const found = find(child);
          if (found) return found;
        }
        return null;
      };
      return find(renderer.root)?.plainText ?? "";
    }

    async function sendText(text: string): Promise<void> {
      await keys.typeText(text, 2);
      keys.pressEnter();
      await wait(20);
      await renderOnce();
    }

    test("a message sent mid-turn is queued, shown, and sent when the turn ends", async () => {
      const { provider, calls, release } = gatedProvider();
      await open(provider);
      await sendText("first");
      await sendText("follow up");

      expect(promptValue()).toBe("");
      expect(captureCharFrame().includes("Queued: follow up")).toBe(true);
      expect(calls.length).toBe(1);

      await release();
      expect(calls.length).toBe(2);
      expect(lastUser(calls[1])).toBe("follow up");
      expect(captureCharFrame().includes("Queued:")).toBe(false);
      await release();
    });

    test("several queued messages go out together as one turn", async () => {
      const { provider, calls, release } = gatedProvider();
      await open(provider);
      await sendText("first");
      await sendText("one");
      await sendText("two");
      expect(captureCharFrame().includes("(+1 more)")).toBe(true);

      await release();
      await release();
      expect(calls.length).toBe(2);
      expect(lastUser(calls[1])).toBe("one\n\ntwo");
    });

    test("Up on an empty prompt takes the queue back for editing", async () => {
      const { provider, calls, release } = gatedProvider();
      await open(provider);
      await sendText("first");
      await sendText("one");
      await sendText("two");

      keys.pressArrow("up");
      await renderOnce();
      expect(promptValue()).toBe("one\n\ntwo");
      expect(captureCharFrame().includes("Queued:")).toBe(false);

      await release();
      expect(calls.length).toBe(1);
      expect(promptValue()).toBe("one\n\ntwo");
    });

    test("a failed turn returns the queue to the prompt instead of sending it", async () => {
      const { provider, calls, release } = gatedProvider((call) => call === 1);
      await open(provider);
      await sendText("first");
      await sendText("follow up");

      await release();
      expect(calls.length).toBe(1);
      expect(promptValue()).toBe("follow up");
      expect(captureCharFrame().includes("Queued:")).toBe(false);
    });

    test("taking the queue back while the turn is saving sends nothing", async () => {
      const { provider, calls, release } = gatedProvider();
      let finishSave!: () => void;
      let saving = false;
      const chatLog: ChatLogStore = {
        load: async () => [],
        save: () => {
          saving = true;
          return new Promise<void>((resolve) => { finishSave = resolve; });
        },
      };
      current = await makeChatScreen(renderer, { provider, chatLog, onBack: () => {} });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();

      await sendText("first");
      await sendText("follow up");
      await release();
      expect(saving).toBe(true);

      keys.pressArrow("up");
      finishSave();
      await wait(30);
      expect(calls.length).toBe(1);
      expect(promptValue()).toBe("follow up");
    });

    test("a message sent while the turn is saving queues behind the earlier one", async () => {
      const { provider, calls, release } = gatedProvider();
      let finishSave: (() => void) | null = null;
      const chatLog: ChatLogStore = {
        load: async () => [],
        save: () => (finishSave ? Promise.resolve() : new Promise<void>((resolve) => { finishSave = resolve; })),
      };
      current = await makeChatScreen(renderer, { provider, chatLog, onBack: () => {} });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();

      await sendText("first");
      await sendText("A");
      await release();
      await sendText("B");
      finishSave!();
      await wait(30);
      expect(calls.length).toBe(2);
      expect(lastUser(calls[1])).toBe("A\n\nB");
      await release();
    });

    test("a second Enter while the turn context loads doesn't queue a copy", async () => {
      const { provider, calls, release } = gatedProvider();
      let finishLoad!: () => void;
      current = await makeChatScreen(renderer, {
        provider,
        loadTurnContext: () => new Promise((resolve) => { finishLoad = () => resolve({}); }),
        onBack: () => {},
      });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();

      await sendText("first");
      keys.pressEnter();
      await wait(20);
      await renderOnce();
      expect(captureCharFrame().includes("Queued:")).toBe(false);

      finishLoad();
      await wait(20);
      await release();
      expect(calls.length).toBe(1);
    });

    test("when a queued turn's context fails to load, it and anything queued since return to the prompt", async () => {
      const { provider, calls, release } = gatedProvider();
      let loads = 0;
      let failLoad!: () => void;
      current = await makeChatScreen(renderer, {
        provider,
        loadTurnContext: () => {
          loads += 1;
          if (loads === 1) return Promise.resolve({});
          return new Promise((_, reject) => { failLoad = () => reject(new Error("disk gone")); });
        },
        onBack: () => {},
      });
      renderer.root.add(current.node);
      current.focus?.();
      await renderOnce();

      await sendText("first");
      await sendText("A");
      await release(); // drains A; its context load hangs
      expect(loads).toBe(2);
      await sendText("C");
      failLoad();
      await wait(20);
      await renderOnce();

      expect(calls.length).toBe(1);
      expect(promptValue()).toBe("A\n\nC");
      expect(captureCharFrame().includes("Queued:")).toBe(false);
    });

    test("leaving with a queued message doesn't throw or send it", async () => {
      const { provider, calls, release } = gatedProvider();
      await open(provider);
      await sendText("first");
      await sendText("follow up");

      current?.dispose?.();
      renderer.root.remove(current!.node);
      current = null;
      await release();
      expect(calls.length).toBe(1);
    });
  });
});

describe("reasoning effort", () => {
  /** Answers every request, recording the effort it was sent with. */
  function recordingProvider(): ChatProvider & { efforts: (string | undefined)[] } {
    const efforts: (string | undefined)[] = [];
    return {
      efforts,
      async *streamChat(_messages, options) {
        efforts.push(options?.reasoningEffort);
        yield { type: "text", delta: "ok" };
      },
    };
  }

  /** An in-memory setting, as src/index.ts keeps it in the config. */
  function memoryEffort(initial?: ReasoningEffort): ChatEffort & { saves: (ReasoningEffort | undefined)[] } {
    let value = initial;
    const saves: (ReasoningEffort | undefined)[] = [];
    return {
      saves,
      get: () => value,
      set: async (next) => {
        saves.push(next);
        value = next;
      },
    };
  }

  async function openWith(provider: ChatProvider, effort?: ChatEffort): Promise<void> {
    current = await makeChatScreen(renderer, {
      provider,
      model: "test-model",
      ...(effort ? { effort } : {}),
      onBack: () => {},
    });
    renderer.root.add(current.node);
    current.focus?.();
    // The header fits itself to the width the first pass lays out.
    await renderOnce();
    await renderOnce();
  }

  async function say(text: string): Promise<void> {
    await keys.typeText(text, 5);
    keys.pressEnter();
    await wait(100);
    await renderOnce();
  }

  async function runEffortCommand(): Promise<void> {
    await keys.typeText("/effort", 5);
    await wait(60);
    keys.pressEnter();
    await wait(100);
    await renderOnce();
  }

  test("each turn is sent with the effort set, and the header says which", async () => {
    const provider = recordingProvider();
    await openWith(provider, memoryEffort("high"));
    expect(captureCharFrame()).toContain("test-model  |  high effort");

    await say("hello");
    expect(provider.efforts).toEqual(["high"]);
  });

  test("Default sends no effort and shows none", async () => {
    const provider = recordingProvider();
    await openWith(provider, memoryEffort());
    expect(captureCharFrame()).not.toContain("effort");

    await say("hello");
    expect(provider.efforts).toEqual([undefined]);
  });

  test("a chat without an effort setting has no /effort", async () => {
    await openWith(recordingProvider());
    await keys.typeText("/", 5);
    await wait(60);
    await renderOnce();
    expect(captureCharFrame()).toContain("/clear");
    expect(captureCharFrame()).not.toContain("/effort");
  });

  test("/effort opens on the current level, and Escape changes nothing", async () => {
    const effort = memoryEffort("medium");
    await openWith(recordingProvider(), effort);
    await runEffortCommand();
    const frame = captureCharFrame();
    expect(frame).toContain("Reasoning effort");
    for (const label of ["Default", "Low", "Medium", "High"]) expect(frame).toContain(label);

    // Enter on the focused button keeps what is set.
    keys.pressEnter();
    await wait(100);
    await renderOnce();
    expect(captureCharFrame()).not.toContain("How long the model thinks");
    expect(effort.saves).toEqual([]);

    await runEffortCommand();
    keys.pressEscape();
    await wait(100);
    await renderOnce();
    expect(captureCharFrame()).not.toContain("How long the model thinks");
    expect(effort.saves).toEqual([]);
  });

  test("picking a level saves it, updates the header, and the next turn sends it", async () => {
    const provider = recordingProvider();
    const effort = memoryEffort("medium");
    await openWith(provider, effort);
    await runEffortCommand();

    // Default, Low, [Medium], High: one step back is Low.
    keys.pressTab({ shift: true });
    keys.pressEnter();
    await wait(100);
    await renderOnce();

    expect(effort.saves).toEqual(["low"]);
    const frame = captureCharFrame();
    expect(frame).toContain("low effort");
    expect(frame).toContain("Reasoning effort set to low for every chat.");

    // The prompt has the keyboard back.
    await say("hello");
    expect(provider.efforts).toEqual(["low"]);
  });

  test("picking Default clears it", async () => {
    const provider = recordingProvider();
    const effort = memoryEffort("high");
    await openWith(provider, effort);
    await runEffortCommand();

    // Default, Low, Medium, [High]: Tab wraps round to Default.
    keys.pressTab();
    keys.pressEnter();
    await wait(100);
    await renderOnce();

    expect(effort.saves).toEqual([undefined]);
    expect(captureCharFrame()).not.toContain("high effort");
    await say("hello");
    expect(provider.efforts).toEqual([undefined]);
  });

  test("nothing is sent at the old level while a pick is still saving", async () => {
    const provider = recordingProvider();
    let value: ReasoningEffort | undefined = "medium";
    let finishSave = (): void => {};
    await openWith(provider, {
      get: () => value,
      set: (next) =>
        new Promise<void>((resolve) => {
          finishSave = () => {
            value = next;
            resolve();
          };
        }),
    });
    await runEffortCommand();
    keys.pressTab(); // [High]
    keys.pressEnter();
    await wait(50);

    // The save is still going: the prompt doesn't have the keyboard yet.
    await keys.typeText("too soon", 5);
    keys.pressEnter();
    await wait(50);
    expect(provider.efforts).toEqual([]);

    finishSave();
    await wait(50);
    await say("hello");
    expect(provider.efforts).toEqual(["high"]);
  });

  test("a failed save says so and leaves the effort as it was", async () => {
    const provider = recordingProvider();
    await openWith(provider, {
      get: () => "high",
      set: async () => {
        throw new Error("disk full");
      },
    });
    await runEffortCommand();
    keys.pressTab({ shift: true });
    keys.pressEnter();
    await wait(100);
    await renderOnce();

    const frame = captureCharFrame();
    expect(frame).toContain("Couldn't save the reasoning effort: disk full");
    expect(frame).toContain("high effort");
  });
});
