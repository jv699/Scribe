import { describe, expect, test } from "bun:test";
import { makeAskChannel, ASK_USER_TOOL_NAME } from "../src/agent/ask.ts";
import { CALL_NOT_RUN, CALL_UNFINISHED, type AgentTool } from "../src/agent/loop.ts";
import type { ChatEvent, ChatMessage, ChatOptions, ChatProvider, ModelInfo } from "../src/provider/types.ts";
import { ChatController, INTERRUPTED, type ChatControllerOptions, type ChatTurnContext } from "../src/chat/controller.ts";
import { UnsentText } from "../src/chat/unsent.ts";
import { toolsFor } from "../src/agent/agents.ts";
import { setActivePlan } from "../src/agent/tools/shared.ts";
import type { ActiveOneshot } from "../src/agent/tools/types.ts";
import { ConflictError } from "../src/platform/fs.ts";
import { oneshotCommands, SAVE_REQUEST } from "../src/commands.ts";
import { listOneshots } from "../src/store/oneshots.ts";
import { makeMemoryWorkspace } from "./helpers/memory-fs.ts";

/** One scripted reply per request; a reply is a list of events, or an error to throw. */
type Reply = ChatEvent[] | Error | ((options: ChatOptions | undefined) => AsyncIterable<ChatEvent>);

function scriptedProvider(replies: Reply[]): ChatProvider & { requests: ChatMessage[][] } {
  const requests: ChatMessage[][] = [];
  return {
    requests,
    streamChat(messages, options) {
      requests.push(messages.map((m) => ({ ...m })));
      const reply = replies.shift();
      if (!reply) throw new Error("no scripted reply left");
      if (typeof reply === "function") return reply(options);
      return (async function* () {
        if (reply instanceof Error) throw reply;
        for (const event of reply) yield event;
      })();
    },
  };
}

const text = (delta: string): ChatEvent => ({ type: "text", delta });
const callTool = (id: string, name: string, args = "{}", index = 0): ChatEvent => ({
  type: "tool_call",
  toolCall: { index, id, name, arguments: args },
});

function tool(name: string, execute: AgentTool["execute"] = () => `${name} done`, userDriven = false): AgentTool {
  return {
    definition: { type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } },
    execute,
    ...(userDriven ? { userDriven } : {}),
  };
}

function memoryLog(initial: ChatMessage[] = []) {
  const log = { saved: initial.map((m) => ({ ...m })), saves: 0 };
  return {
    log,
    store: {
      load: async () => log.saved.map((m) => ({ ...m })),
      save: async (messages: ChatMessage[]) => {
        log.saves++;
        log.saved = messages.map((m) => ({ ...m }));
      },
    },
  };
}

/** Wait until the controller is idle again (or `until` holds). */
async function settle(chat: ChatController, until: () => boolean = () => chat.state === "idle" && !chat.isBusy): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (until()) return;
    await Bun.sleep(1);
  }
  throw new Error("controller never settled");
}

/** `tools` and `systemPrompt` are the same for every turn; a test about loading them gives `loadTurnContext`. */
async function makeChat({
  tools = [tool("read_session_notes")],
  systemPrompt,
  ...options
}: Partial<ChatControllerOptions> & ChatTurnContext & { provider: ChatProvider }): Promise<ChatController> {
  const chat = new ChatController({ loadTurnContext: async () => ({ tools, ...(systemPrompt !== undefined ? { systemPrompt } : {}) }), ...options });
  await chat.start();
  return chat;
}

function type(chat: ChatController, text: string): void {
  chat.setDraft(text);
  chat.send();
}

describe("a turn", () => {
  test("only the reply being written is streaming: not one waiting on its tools, nor any once the turn ends", async () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    let returnTool = () => {};
    const toolHeld = new Promise<string>((resolve) => (returnTool = () => resolve("notes")));
    const provider = scriptedProvider([
      [text("Let me look."), callTool("a", "read_session_notes")],
      async function* () {
        yield text("Here's ");
        await held;
        yield text("the plan.");
      },
    ]);
    const chat = await makeChat({ provider, tools: [tool("read_session_notes", () => toolHeld)] });
    const streaming = () => chat.messages.filter((m) => chat.isStreaming(m)).map((m) => m.content);

    type(chat, "Plan session 2");
    await settle(chat, () => chat.messages[1]?.tool_calls !== undefined);
    expect(streaming()).toEqual([]);

    returnTool();
    await settle(chat, () => chat.messages[3]?.content === "Here's ");
    expect(streaming()).toEqual(["Here's "]);

    finish();
    await settle(chat);
    expect(streaming()).toEqual([]);
  });

  test("runs the agent, mirrors its messages, and records activity rows", async () => {
    const provider = scriptedProvider([[callTool("a", "read_session_notes")], [text("Here's "), text("the plan.")]]);
    const { log, store } = memoryLog();
    const chat = await makeChat({ provider, chatLog: store, now: () => 1000 });

    type(chat, "Plan session 2");
    await settle(chat);
    expect(chat.draft).toBe("");

    expect(chat.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(chat.messages[3]!.content).toBe("Here's the plan.");
    const rows = chat.rows();
    expect(rows.filter((r) => r.kind === "activity").map((r) => r.kind === "activity" && r.activity.past)).toEqual([
      "Thought",
      "Read the session notes",
      "Thought",
    ]);
    // Every message row is the very object in `messages`.
    const shown = rows.flatMap((r) => (r.kind === "message" ? [r.message] : []));
    expect(shown).toEqual(chat.messages);
    expect(shown.every((m, i) => m === chat.messages[i])).toBe(true);
    expect(log.saved).toEqual(chat.messages);
  });

  test("each thought sits above the reply or tool call it led to", async () => {
    const reasoning = (delta: string): ChatEvent => ({ type: "reasoning", delta });
    const rows = (chat: ChatController) =>
      chat.rows().flatMap((r) => (r.kind === "activity" ? [r.activity.past] : r.kind === "message" && r.message.content ? [`${r.message.role}: ${r.message.content}`] : []));
    const replies = (): Reply[] => [
      [reasoning("Check first."), text("\n"), text("Let me look."), callTool("a", "read_session_notes")],
      [reasoning("Now answer."), text("The "), text("plan.")],
    ];

    const chat = await makeChat({ provider: scriptedProvider(replies()) });
    type(chat, "Plan it");
    await settle(chat);
    expect(rows(chat)).toEqual([
      "user: Plan it",
      "Thought",
      "assistant: \nLet me look.",
      "Read the session notes",
      "tool: read_session_notes done",
      "Thought",
      "assistant: The plan.",
    ]);

    const plain = await makeChat({ provider: scriptedProvider(replies().slice(1)), tools: [] });
    type(plain, "Hi");
    await settle(plain);
    expect(rows(plain)).toEqual(["user: Hi", "Thought", "assistant: The plan."]);
  });

  test("says Scribe is writing while a tool call streams in, and the row makes way for what follows", async () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    const activity = (chat: ChatController) =>
      chat.rows().flatMap((r) => (r.kind === "activity" ? [r.activity.endedAt === undefined ? `${r.activity.present}…` : r.activity.past] : []));
    const writes = (last: ChatEvent | Error): Reply[] => [
      async function* () {
        yield text("Saving it now.");
        yield callTool("a", "read_session_notes", '{"notes":');
        await held;
        if (last instanceof Error) throw last;
        yield last;
      },
      [text("Saved.")],
    ];

    const chat = await makeChat({ provider: scriptedProvider(writes(callTool("a", "read_session_notes", '"x"}'))) });
    type(chat, "Save it");
    await settle(chat, () => activity(chat).length === 2);
    expect(activity(chat)).toEqual(["Thought", "Scribe is writing…"]);
    finish();
    await settle(chat);
    expect(activity(chat)).toEqual(["Thought", "Read the session notes", "Thought"]);

    // A reply that breaks off mid-call leaves no row behind either.
    const broken = await makeChat({ provider: scriptedProvider(writes(new Error("cut off"))) });
    type(broken, "Save it");
    await settle(broken);
    expect(activity(broken)).toEqual(["Thought"]);
  });

  test("resumes the saved conversation", async () => {
    const { store } = memoryLog([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
    const provider = scriptedProvider([[text("again")]]);
    const chat = await makeChat({ provider, chatLog: store });
    expect(chat.rows()).toHaveLength(2);
    type(chat, "more");
    await settle(chat);
    expect(provider.requests[0]!.filter((m) => m.role !== "system").map((m) => m.content)).toEqual(["hi", "hello", "more"]);
  });

  test("a failed request says so and drops the empty reply", async () => {
    const provider = scriptedProvider([new Error("401 bad key")]);
    const chat = await makeChat({ provider });
    type(chat, "hi");
    await settle(chat);
    expect(chat.messages.map((m) => m.role)).toEqual(["user"]);
    const notices = chat.rows().filter((r) => r.kind === "notice");
    expect(notices).toEqual([{ kind: "notice", text: "Error: 401 bad key", tone: "danger" }]);
  });

  test("without tools it streams plainly behind the system prompt", async () => {
    const provider = scriptedProvider([[text("plain")]]);
    const chat = await makeChat({ provider, tools: [], systemPrompt: "be brief" });
    type(chat, "hi");
    await settle(chat);
    expect(provider.requests[0]![0]).toEqual({ role: "system", content: "be brief" });
    expect(chat.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "plain" },
    ]);
  });

  test("the turn context is reloaded before every turn", async () => {
    let loads = 0;
    const provider = scriptedProvider([[text("one")], [text("two")]]);
    const chat = await makeChat({
      provider,
      loadTurnContext: async () => ({ systemPrompt: `prompt ${++loads}`, tools: [tool("read_session_notes")] }),
    });
    type(chat, "a");
    await settle(chat);
    type(chat, "b");
    await settle(chat);
    expect(provider.requests.map((r) => r[0]!.content)).toEqual(["prompt 1", "prompt 2"]);
  });

  test("a turn context that fails to load keeps the draft and says why", async () => {
    const provider = scriptedProvider([]);
    const chat = await makeChat({ provider, loadTurnContext: async () => Promise.reject(new Error("campaign gone")) });
    type(chat, "plan it");
    await settle(chat);
    expect(chat.draft).toBe("plan it");
    expect(chat.messages).toEqual([]);
    expect(chat.rows().at(-1)).toEqual({ kind: "notice", text: "Couldn't prepare this turn: campaign gone", tone: "danger" });
  });

  test("usage and cost add up from the model's prices", async () => {
    const usage = { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 };
    const provider = scriptedProvider([[text("x"), { type: "usage", usage }]]);
    const chat = await makeChat({
      provider,
      modelInfo: Promise.resolve({ id: "m", name: "Model", pricing: { promptPerToken: 0.000001, completionPerToken: 0.000002 } }),
    });
    await Bun.sleep(0);
    type(chat, "hi");
    await settle(chat);
    expect(chat.lastUsage).toEqual(usage);
    expect(chat.cost).toBeCloseTo(0.002, 6);

    // What was spent stays spent; the context starts over.
    chat.clearConversation();
    expect(chat.lastUsage).toBeNull();
    expect(chat.cost).toBeCloseTo(0.002, 6);
  });

  test("a reply that ends before its model's prices are known is costed when they are, whatever model is in use by then", async () => {
    const usage = { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 };
    const reply = (): Reply => [text("x"), { type: "usage", usage }];
    let priced!: (info: ModelInfo) => void;
    const chat = await makeChat({
      provider: scriptedProvider([reply(), reply()]),
      modelInfo: new Promise((resolve) => (priced = resolve)),
    });
    for (const message of ["one", "two"]) {
      type(chat, message);
      await settle(chat);
    }
    expect(chat.cost).toBe(0);
    const free = { id: "free", pricing: { promptPerToken: 0, completionPerToken: 0 } };
    chat.setModel({ provider: scriptedProvider([reply()]), model: "free", modelInfo: Promise.resolve(free) });
    type(chat, "three");
    await settle(chat);
    priced({ id: "m", pricing: { promptPerToken: 0.000001, completionPerToken: 0.000002 } });
    await Bun.sleep(0);
    expect(chat.cost).toBeCloseTo(0.004, 6);
    expect(chat.modelInfo).toEqual(free);
  });

  test("an empty reply says so, and is neither kept nor saved", async () => {
    const { log, store } = memoryLog();
    const provider = scriptedProvider([[text("\n"), { type: "finish", reason: "stop" }], [text("Here.")]]);
    const chat = await makeChat({ provider, chatLog: store });
    type(chat, "plan it");
    await settle(chat);
    expect(chat.rows().at(-1)).toMatchObject({ kind: "notice", text: expect.stringContaining("empty reply"), tone: "danger" });
    expect(log.saved).toEqual([{ role: "user", content: "plan it" }]);
    type(chat, "again");
    await settle(chat);
    expect(provider.requests[1]!.map((m) => m.role)).toEqual(["user", "user"]);
  });

  test("a reply that was cut off is saved as one", async () => {
    const { log, store } = memoryLog();
    const chat = await makeChat({ provider: scriptedProvider([[text("Act one: the"), { type: "finish", reason: "length" }]]), chatLog: store });
    type(chat, "plan it");
    await settle(chat);
    expect(log.saved.at(-1)).toEqual({ role: "assistant", content: "Act one: the", cutOff: "length" });
  });
});

test("text typed while a turn is prepared stays in the prompt", async () => {
  for (const [typed, left] of [["plan", ""], ["plan\nand a map", "and a map"], ["another idea", "another idea"]] as const) {
    let ready!: () => void;
    const prepared = new Promise<void>((resolve) => (ready = resolve));
    const chat = await makeChat({
      provider: scriptedProvider([[text("ok")]]),
      loadTurnContext: () => prepared.then(() => ({ tools: [tool("list_sessions")] })),
    });
    type(chat, "plan");
    chat.setDraft(typed);
    ready();
    await settle(chat);
    expect([chat.messages[0]?.content, chat.draft]).toEqual(["plan", left]);
  }
});

describe("the queue", () => {
  test("messages sent mid-turn go out together when it ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const provider = scriptedProvider([
      () =>
        (async function* () {
          await gate;
          yield text("first answer");
        })(),
      [text("second answer")],
    ]);
    const chat = await makeChat({ provider });
    type(chat, "first");
    await settle(chat, () => chat.state === "working");
    type(chat, "also this");
    type(chat, "and this");
    expect(chat.queued).toEqual(["also this", "and this"]);
    release();
    await settle(chat, () => provider.requests.length === 2 && chat.state === "idle" && !chat.isBusy);
    expect(chat.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["first", "also this\n\nand this"]);
  });

  test("Up takes the queue back, and a failed turn returns it to the prompt", async () => {
    let fail!: () => void;
    const gate = new Promise<void>((resolve) => (fail = resolve));
    const provider = scriptedProvider([
      () =>
        (async function* () {
          await gate;
          throw new Error("down");
        })(),
    ]);
    const chat = await makeChat({ provider });
    type(chat, "first");
    await settle(chat, () => chat.state === "working");
    type(chat, "queued one");
    expect(chat.editQueue()).toBe(true);
    expect(chat.draft).toBe("queued one");
    chat.send();
    chat.setDraft("draft");
    fail();
    await settle(chat);
    expect(chat.draft).toBe("queued one\n\ndraft");
  });
});

describe("commands", () => {
  test("typing a command runs it instead of sending it", async () => {
    const provider = scriptedProvider([]);
    const chat = await makeChat({ provider });
    type(chat, "/clear");
    expect(chat.dialog).toEqual({ kind: "confirm-clear" });
    expect(provider.requests).toHaveLength(0);
  });

  test("/clear empties the conversation and its log once confirmed", async () => {
    const { log, store } = memoryLog([{ role: "user", content: "old" }]);
    const chat = await makeChat({ provider: scriptedProvider([]), chatLog: store });
    type(chat, "/clear");
    chat.clearConversation();
    await Bun.sleep(0);
    expect(chat.rows()).toEqual([]);
    expect(log.saved).toEqual([]);
  });

  test("/clear tells the chat's owner, but only once it is confirmed", async () => {
    let cleared = 0;
    const chat = await makeChat({ provider: scriptedProvider([]), onClear: () => cleared++ });
    type(chat, "/clear");
    chat.closeDialog();
    expect(cleared).toBe(0);
    type(chat, "/clear");
    chat.clearConversation();
    expect(cleared).toBe(1);
  });

  test("a turn sent under the open Clear question isn't cleared from under itself", async () => {
    let cleared = 0;
    const chat = await makeChat({ provider: scriptedProvider([[text("Hello.")]]), onClear: () => cleared++ });
    type(chat, "/clear");
    type(chat, "Hi");
    chat.clearConversation();
    expect(chat.dialog).toBeNull();
    await Bun.sleep(5);
    await settle(chat);
    expect(cleared).toBe(0);
    expect(chat.messages.map((m) => m.content)).toEqual(["Hi", "Hello."]);
  });

  test("after /clear, /save on the Drafting Table keeps the plan saved before it", async () => {
    const workspace = makeMemoryWorkspace();
    const active: ActiveOneshot = { current: null };
    const save = (title: string) => [callTool(title, "save_session", JSON.stringify({ title, content: `The ${title} plan.` }))];
    const provider = scriptedProvider([[text("An abbey.")], save("Abbey"), [text("Saved.")], [text("A heist.")], save("Heist"), [text("Saved.")]]);
    const chat = await makeChat({
      provider,
      tools: toolsFor("oneshot", { workspace, activeOneshot: active }),
      commands: oneshotCommands(workspace, active),
      onClear: () => setActivePlan(active, null),
    });
    for (const line of ["Plan an abbey", "/save"]) {
      type(chat, line);
      await Bun.sleep(5);
      await settle(chat);
    }
    expect(active.current?.slug).toBe("abbey");
    type(chat, "/clear");
    chat.clearConversation();
    expect(active.current).toBeNull();
    for (const line of ["Plan a heist", "/save"]) {
      type(chat, line);
      await Bun.sleep(5);
      await settle(chat);
    }
    // Asked to save a new plan, not to update the abbey.
    expect(provider.requests.at(-1)!.filter((m) => m.role === "user").at(-1)!.content).toBe(SAVE_REQUEST);
    expect((await listOneshots(workspace.oneshots)).map((plan) => [plan.slug, plan.body.trim()]).sort()).toEqual([
      ["abbey", "The Abbey plan."],
      ["heist", "The Heist plan."],
    ]);
  });

  test("a command that isn't allowed mid-turn is refused, once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const provider = scriptedProvider([
      () =>
        (async function* () {
          await gate;
          yield text("done");
        })(),
    ]);
    const chat = await makeChat({ provider });
    type(chat, "hi");
    await settle(chat, () => chat.state === "working");
    type(chat, "/clear");
    type(chat, "/clear");
    const refusals = chat.rows().filter((r) => r.kind === "notice");
    expect(refusals).toHaveLength(1);
    expect(chat.dialog).toBeNull();
    release();
    await settle(chat);
  });

  test("/effort saves the pick and says so", async () => {
    let level: "low" | "medium" | "high" | undefined;
    const chat = await makeChat({
      provider: scriptedProvider([]),
      effort: { get: () => level, set: async (next) => void (level = next) },
    });
    type(chat, "/effort");
    expect(chat.dialog).toEqual({ kind: "effort", current: undefined });
    await chat.chooseEffort("high");
    expect(level).toBe("high");
    expect(chat.dialog).toBeNull();
    expect(chat.rows().at(-1)).toMatchObject({ kind: "notice", text: "Reasoning effort set to high for every chat." });
  });

  test("slash completions list the commands and run them", async () => {
    const chat = await makeChat({ provider: scriptedProvider([]) });
    const [slash] = chat.completionSources();
    const items = await slash!.items("cl");
    expect(items.map((i) => i.label)).toEqual(["/clear"]);
    items[0]!.run!();
    await Bun.sleep(0);
    expect(chat.dialog).toEqual({ kind: "confirm-clear" });
  });
});

describe("questions", () => {
  test("ask_user waits for the answer and the turn carries on", async () => {
    const ask = makeAskChannel();
    const askTool: AgentTool = {
      ...tool(ASK_USER_TOOL_NAME),
      userDriven: true,
      execute: async () => {
        const answer = await ask.ask({ question: "Tone?", options: [{ label: "Grim" }, { label: "Light" }] });
        return answer ? `Answer: ${answer.answers.join(", ")}` : "declined";
      },
    };
    const provider = scriptedProvider([[callTool("q", ASK_USER_TOOL_NAME)], [text("Grim it is.")]]);
    const chat = await makeChat({ provider, ask, tools: [askTool] });
    type(chat, "plan");
    await settle(chat, () => chat.question !== null);
    expect(chat.state).toBe("awaiting-answer");
    chat.answer({ question: "Tone?", answers: ["Grim"] });
    await settle(chat);
    expect(chat.question).toBeNull();
    expect(chat.messages.find((m) => m.role === "tool")!.content).toBe("Answer: Grim");
  });
});

describe("interrupting a turn", () => {
  /** A reply that writes `said`, then waits until its request is aborted. */
  const endless = (said: string): Reply => (options) =>
    (async function* () {
      if (said) yield text(said);
      await new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)));
    })();
  const notices = (chat: ChatController) => chat.rows().flatMap((row) => (row.kind === "notice" ? [row.text] : []));

  test("keeps and saves the reply so far, says so, and the chat goes on from there", async () => {
    const provider = scriptedProvider([endless("Once upon a"), [text("Darker, then.")]]);
    const { log, store } = memoryLog();
    const chat = await makeChat({ provider, chatLog: store });
    expect(chat.interruptible).toBe(false);
    type(chat, "a story");
    await settle(chat, () => chat.messages.at(-1)?.content === "Once upon a");
    expect(chat.interruptible).toBe(true);
    chat.interrupt();
    expect([chat.interruptible, chat.stopping]).toEqual([false, true]);
    await settle(chat);
    expect(chat.stopping).toBe(false);
    expect(chat.rows().at(-1)).toEqual({ kind: "notice", text: INTERRUPTED, tone: "muted" });
    expect(notices(chat)).toEqual([INTERRUPTED]);
    expect(log.saved.map((m) => m.content)).toEqual(["a story", "Once upon a"]);

    type(chat, "darker");
    await settle(chat);
    expect(provider.requests[1]!.map((m) => m.content)).toEqual(["a story", "Once upon a", "darker"]);
    expect(chat.messages.at(-1)!.content).toBe("Darker, then.");
  });

  test("before the reply has begun, leaves no empty one behind", async () => {
    const chat = await makeChat({ provider: scriptedProvider([endless("")]) });
    type(chat, "a story");
    await settle(chat, () => chat.messages.length === 2);
    chat.interrupt();
    await settle(chat);
    expect(chat.messages.map((m) => m.role)).toEqual(["user"]);
    expect(notices(chat)).toEqual([INTERRUPTED]);
  });

  test("a running tool finishes, nothing after it runs, and what is sent meanwhile goes out next", async () => {
    const ran: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const provider = scriptedProvider([
      [callTool("a", "read_session_notes", "{}", 0), callTool("b", "update_session_notes", "{}", 1)],
      [text("Right.")],
    ]);
    const chat = await makeChat({
      provider,
      tools: [
        tool("read_session_notes", async () => (ran.push("read"), await gate, "notes")),
        tool("update_session_notes", () => (ran.push("update"), "saved")),
      ],
    });
    type(chat, "plan");
    await settle(chat, () => ran.length === 1);
    chat.interrupt();
    type(chat, "do this instead");
    expect(chat.stopping).toBe(true);
    release();
    await settle(chat);
    expect(ran).toEqual(["read"]);
    expect(chat.messages.map((m) => m.content)).toEqual(["plan", "", "notes", CALL_NOT_RUN, "do this instead", "Right."]);
    expect(chat.draft).toBe("");
  });

  test("what was queued comes back to the prompt at once, ahead of the draft", async () => {
    const provider = scriptedProvider([endless("Once")]);
    const chat = await makeChat({ provider });
    type(chat, "a story");
    await settle(chat, () => chat.messages.at(-1)?.content === "Once");
    type(chat, "with a dragon");
    chat.setDraft("and a");
    chat.interrupt();
    expect([chat.queued, chat.draft]).toEqual([[], "with a dragon\n\nand a"]);
    await settle(chat);
    expect(provider.requests).toHaveLength(1);
  });

  test("while the turn is prepared, sends nothing and leaves the message in the prompt", async () => {
    let ready!: () => void;
    const prepared = new Promise<void>((resolve) => (ready = resolve));
    const provider = scriptedProvider([[text("ok")]]);
    const chat = await makeChat({ provider, loadTurnContext: () => prepared.then(() => ({})) });
    type(chat, "a story");
    chat.interrupt();
    ready();
    await settle(chat);
    expect([provider.requests.length, chat.messages.length, chat.draft]).toEqual([0, 0, "a story"]);
    expect(notices(chat)).toEqual([INTERRUPTED]);
    chat.send();
    await settle(chat, () => chat.messages.at(-1)?.content === "ok");
  });

  test("dismisses an open question, and asks the model nothing more", async () => {
    const ask = makeAskChannel();
    const askTool: AgentTool = {
      ...tool(ASK_USER_TOOL_NAME),
      userDriven: true,
      execute: async () => ((await ask.ask({ question: "Tone?", options: [{ label: "Grim" }, { label: "Light" }] })) ? "answered" : "declined"),
    };
    const provider = scriptedProvider([[callTool("q", ASK_USER_TOOL_NAME)]]);
    const chat = await makeChat({ provider, ask, tools: [askTool] });
    type(chat, "plan");
    await settle(chat, () => chat.question !== null);
    chat.interrupt();
    await settle(chat);
    expect([chat.question, provider.requests.length, chat.messages.at(-1)!.content]).toEqual([null, 1, "declined"]);
  });

  test("a turn that is over and only being saved can't be interrupted, and what is queued still goes", async () => {
    let land!: () => void;
    const gate = new Promise<void>((resolve) => (land = resolve));
    const provider = scriptedProvider([[text("Done.")], [text("Next.")]]);
    const chat = await makeChat({ provider, chatLog: { load: async () => [], save: () => gate } });
    type(chat, "first");
    await settle(chat, () => chat.isBusy && !chat.interruptible && chat.messages.at(-1)?.content === "Done.");
    type(chat, "second");
    chat.interrupt();
    land();
    await settle(chat, () => chat.messages.at(-1)?.content === "Next.");
    expect(notices(chat)).toEqual([]);
  });
});

describe("what was typed and not sent", () => {
  test("is there when the conversation is opened again, and only there, until it is sent", async () => {
    const unsent = new UnsentText();
    const open = (name: string) => makeChat({ provider: scriptedProvider([[text("Ok.")]]), unsent: unsent.of(name) });
    const first = await open("one");
    first.setDraft("half a thought");
    first.dispose();

    const other = await open("two");
    expect(other.draft).toBe("");
    other.dispose();

    const again = await open("one");
    expect(again.draft).toBe("half a thought");
    again.send();
    await settle(again);
    again.dispose();
    expect((await open("one")).draft).toBe("");
  });

  test("includes what was queued behind a reply, in the order it was typed", async () => {
    const unsent = new UnsentText().of("one");
    const endless: Reply = async function* () {
      yield text("Ok");
      await new Promise(() => {});
    };
    const chat = await makeChat({ provider: scriptedProvider([endless]), unsent });
    chat.setDraft("first");
    chat.send();
    await settle(chat, () => chat.messages.at(-1)?.content === "Ok");
    chat.setDraft("second");
    chat.send();
    chat.setDraft("third");
    chat.dispose();
    expect(unsent.get()).toBe("second\n\nthird");
  });

  test("includes a message whose turn was still being prepared", async () => {
    const unsent = new UnsentText().of("one");
    const provider = scriptedProvider([]);
    const chat = await makeChat({ provider, unsent, loadTurnContext: () => new Promise(() => {}) });
    chat.setDraft("the message");
    chat.send();
    chat.dispose();
    expect(unsent.get()).toBe("the message");
    expect(provider.requests).toEqual([]);
  });

  test("includes one that was queued, once its own turn is being prepared", async () => {
    const unsent = new UnsentText().of("one");
    let finish = () => {};
    const held: Reply = async function* () {
      yield text("Ok.");
      await new Promise<void>((resolve) => (finish = resolve));
    };
    let turns = 0;
    const provider = scriptedProvider([held]);
    const loadTurnContext = async () => (++turns === 1 ? {} : new Promise<never>(() => {}));
    const chat = await makeChat({ provider, unsent, loadTurnContext });
    chat.setDraft("first");
    chat.send();
    await settle(chat, () => chat.messages.at(-1)?.content === "Ok.");
    chat.setDraft("second");
    chat.send();
    chat.setDraft("third");
    finish();
    await settle(chat, () => turns === 2);
    expect(chat.queued).toEqual([]);
    chat.dispose();
    expect(unsent.get()).toBe("second\n\nthird");
  });

  test("outlives an opening that failed", async () => {
    const unsent = new UnsentText().of("one");
    unsent.set("half a thought");
    const chatLog = { load: () => Promise.reject(new Error("offline")), save: async () => {} };
    const chat = new ChatController({ provider: scriptedProvider([]), chatLog, unsent });
    await expect(chat.start()).rejects.toThrow("offline");
    chat.dispose();
    expect(unsent.get()).toBe("half a thought");
  });

  test("is forgotten for the conversations that are deleted, and no others", () => {
    const unsent = new UnsentText();
    for (const name of ["CoS#1", "CoS#12", "CoS-2#1"]) unsent.of(name).set(name);
    unsent.forget((name) => name.startsWith("CoS#"));
    expect(["CoS#1", "CoS#12", "CoS-2#1"].map((name) => unsent.of(name).get())).toEqual(["", "", "CoS-2#1"]);
  });
});

describe("leaving mid-turn", () => {
  test("stops the request, keeps what was done, and records the calls it never ran", async () => {
    let aborted = false;
    const ran: string[] = [];
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => (releaseTool = resolve));
    const provider = scriptedProvider([
      [callTool("a", "read_session_notes", "{}", 0), callTool("b", "update_session_notes", "{}", 1)],
      (options) => {
        options?.signal?.addEventListener("abort", () => (aborted = true));
        return (async function* () {
          yield text("never");
        })();
      },
    ]);
    const { log, store } = memoryLog();
    const chat = await makeChat({
      provider,
      chatLog: store,
      tools: [
        tool("read_session_notes", async () => {
          ran.push("read");
          await toolGate;
          return "notes";
        }),
        tool("update_session_notes", () => {
          ran.push("update");
          return "saved";
        }),
      ],
    });
    type(chat, "plan");
    await settle(chat, () => ran.length === 1);
    chat.dispose();
    releaseTool();
    await settle(chat, () => log.saves > 0);

    expect(ran).toEqual(["read"]);
    expect(aborted).toBe(false);
    expect(provider.requests).toHaveLength(1);
    expect(log.saved.map((m) => (m.role === "tool" ? `${m.tool_call_id}:${m.content}` : m.role))).toEqual([
      "user",
      "assistant",
      "a:notes",
      `b:${CALL_NOT_RUN}`,
    ]);
  });

  test("stop() resolves once the stopped turn's save has landed", async () => {
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => (releaseTool = resolve));
    const { log, store } = memoryLog();
    const chat = await makeChat({
      provider: scriptedProvider([[callTool("a", "read_session_notes")]]),
      chatLog: store,
      tools: [tool("read_session_notes", async () => (await toolGate, "notes"))],
    });
    type(chat, "plan");
    await settle(chat, () => chat.rows().some((r) => r.kind === "activity" && r.activity.past === "Read the session notes"));
    let stopped = false;
    const stopping = chat.stop().then(() => (stopped = true));
    await Bun.sleep(5);
    expect(stopped).toBe(false);
    releaseTool();
    await stopping;
    expect(log.saved.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });

  test("leaving a chat with nothing new doesn't write its log again", async () => {
    const { log, store } = memoryLog([{ role: "user", content: "old" }, { role: "assistant", content: "reply" }]);
    const chat = await makeChat({ provider: scriptedProvider([[text("new")]]), chatLog: store });
    await chat.stop();
    expect(log.saves).toBe(0);

    const again = await makeChat({ provider: scriptedProvider([[text("new")]]), chatLog: store });
    type(again, "more");
    await settle(again);
    expect(log.saves).toBe(1);
    await again.stop();
    expect(log.saves).toBe(1);
  });

  test("a save that failed is tried again on the way out", async () => {
    const { log, store } = memoryLog();
    let failing = true;
    const chat = await makeChat({
      provider: scriptedProvider([[text("a plan")]]),
      chatLog: { load: store.load, save: async (messages) => (failing ? Promise.reject(new Error("offline")) : store.save(messages)) },
    });
    type(chat, "plan");
    await settle(chat);
    expect(chat.rows().at(-1)).toMatchObject({ text: "Couldn't save this conversation: offline" });
    failing = false;
    await chat.stop();
    expect(log.saved.map((m) => m.content)).toEqual(["plan", "a plan"]);
  });

  test("with finishAfterLeaving the turn carries on, and what came of it is saved", async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const { log, store } = memoryLog();
    const chat = await makeChat({
      finishAfterLeaving: true,
      provider: scriptedProvider([[callTool("a", "read_session_notes")], [text("Done.")]]),
      chatLog: store,
      tools: [tool("read_session_notes", async () => (await held, "notes"))],
    });
    type(chat, "plan");
    await settle(chat, () => chat.rows().some((r) => r.kind === "activity" && r.activity.past === "Read the session notes"));
    chat.dispose();
    await chat.saved();
    expect(log.saved.map((m) => m.content)).toEqual(["plan", "", CALL_UNFINISHED]);
    finish();
    await chat.stop();
    expect(log.saved.map((m) => m.content)).toEqual(["plan", "", "notes", "Done."]);
  });

  test("a model set mid-turn takes over once the turn has ended, for what was queued too", async () => {
    let reply!: () => void;
    const replying = new Promise<void>((resolve) => (reply = resolve));
    const info = (name: string) => Promise.resolve({ id: name, name });
    const first = scriptedProvider([() => (async function* () { yield text("old"); await replying; })()]);
    const second = scriptedProvider([[text("new")]]);
    const chat = await makeChat({ provider: first, model: "a", modelInfo: info("Model A") });
    type(chat, "one");
    await settle(chat, () => first.requests.length === 1);
    type(chat, "two");
    chat.setModel({ provider: second, model: "b", modelInfo: info("Model B") });
    expect([chat.model, chat.modelInfo?.name]).toEqual(["a", "Model A"]);
    reply();
    await settle(chat);
    expect([first.requests.length, second.requests.length]).toEqual([1, 1]);
    expect(chat.messages.map((m) => m.content)).toEqual(["one", "old", "two", "new"]);
    expect([chat.model, chat.modelInfo?.name]).toEqual(["b", "Model B"]);
  });

  test("is settled only when its saved conversation holds everything it shows", async () => {
    const { store } = memoryLog();
    let failing = false;
    let reply!: () => void;
    const replying = new Promise<void>((resolve) => (reply = resolve));
    const slow: Reply = () => (async function* () { yield text("a plan"); await replying; })();
    const chat = await makeChat({
      provider: scriptedProvider([slow, [text("more")], [text("again")]]),
      chatLog: { load: store.load, save: async (messages) => (failing ? Promise.reject(new Error("offline")) : store.save(messages)) },
    });
    expect(chat.settled).toBe(true);
    type(chat, "plan");
    expect(chat.settled).toBe(false);
    reply();
    await settle(chat);
    expect(chat.settled).toBe(true);
    chat.setDraft("half a thought");
    expect(chat.settled).toBe(false);
    chat.setDraft("");
    failing = true;
    type(chat, "more");
    await settle(chat);
    expect(chat.settled).toBe(false);
    failing = false;
    type(chat, "again");
    await settle(chat);
    expect(chat.settled).toBe(true);
  });

  describe("a conversation that can't go on", () => {
    const ENDED = "Your sign-in ended.";

    test("stays as it was, with what was typed, and sends and saves nothing more", async () => {
      const { log, store } = memoryLog([{ role: "user", content: "hi" }]);
      const provider = scriptedProvider([[text("never")]]);
      const chat = await makeChat({ provider, chatLog: store });
      expect(chat.unsaved).toBe(false);
      chat.setDraft("half a thought");
      expect(chat.unsaved).toBe(true);
      let seen = 0;
      chat.subscribe(() => seen++);
      chat.end(ENDED);
      expect(seen).toBeGreaterThan(0);
      expect(chat.ended).toBe(ENDED);
      chat.send();
      expect(chat.draft).toBe("half a thought");
      expect(chat.messages.map((m) => m.content)).toEqual(["hi"]);
      expect(chat.rows().at(-1)).toEqual({ kind: "notice", text: ENDED, tone: "danger" });
      await chat.stop();
      expect([provider.requests.length, log.saves]).toEqual([0, 0]);
    });

    test("stops the turn in flight, keeping the reply so far and what was queued", async () => {
      const { log, store } = memoryLog();
      const streaming: Reply = (options) =>
        (async function* () {
          yield text("Once upon a");
          await new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)));
        })();
      const provider = scriptedProvider([streaming, [text("never")]]);
      const chat = await makeChat({ provider, chatLog: store });
      type(chat, "a story");
      await settle(chat, () => chat.messages.at(-1)?.content === "Once upon a");
      type(chat, "and a dragon");
      chat.end(ENDED);
      await settle(chat);
      expect(chat.messages.map((m) => m.content)).toEqual(["a story", "Once upon a"]);
      expect(chat.draft).toBe("and a dragon");
      expect(chat.rows().filter((row) => row.kind === "activity" && row.activity.endedAt === undefined)).toEqual([]);
      expect(chat.unsaved).toBe(true);
      expect([provider.requests.length, log.saves]).toEqual([1, 0]);
    });

    test("a turn still being prepared sends nothing, and gives the message back", async () => {
      const provider = scriptedProvider([[text("never")]]);
      let ready!: () => void;
      const prepared = new Promise<void>((resolve) => (ready = resolve));
      const chat = await makeChat({ provider, loadTurnContext: () => prepared.then(() => ({ tools: [tool("list_sessions")] })) });
      type(chat, "plan");
      chat.end(ENDED);
      ready();
      await settle(chat);
      expect(chat.draft).toBe("plan");
      expect(provider.requests.length).toBe(0);
    });

    test("an open question keeps its place, and answering it goes no further", async () => {
      const ask = makeAskChannel();
      const provider = scriptedProvider([[callTool("q", ASK_USER_TOOL_NAME, JSON.stringify({ question: "Which?", options: [{ label: "A" }, { label: "B" }] }))], [text("never")]]);
      const chat = await makeChat({ provider, ask, tools: toolsFor("planning", { ask }) });
      type(chat, "plan");
      await settle(chat, () => chat.question !== null);
      type(chat, "also this");
      chat.end(ENDED);
      expect([chat.queued, chat.draft]).toEqual([[], "also this"]);
      expect([chat.question?.question, chat.unsaved]).toEqual(["Which?", true]);
      chat.answer({ question: "Which?", answers: ["A"] });
      await settle(chat);
      expect(provider.requests.length).toBe(1);
    });
  });

  describe("a conversation changed somewhere else", () => {
    /** A chat whose next save finds that another one has saved "theirs". */
    async function conflicted(options: Partial<ChatControllerOptions> = {}) {
      const theirs: ChatMessage[] = [{ role: "user", content: "theirs" }];
      const { log, store } = memoryLog();
      let seen = true;
      const chat = await makeChat({
        provider: scriptedProvider([[text("mine")]]),
        chatLog: {
          load: async () => ((seen = true), store.load()),
          save: async (messages) => (seen ? store.save(messages) : Promise.reject(new ConflictError("changed"))),
        },
        ...options,
      });
      const change = () => {
        seen = false;
        log.saved = theirs;
      };
      return { chat, log, change };
    }
    const contents = (chat: ChatController) => chat.messages.map((m) => m.content);

    test("stops the chat until it is reloaded, and loses nothing typed", async () => {
      let reply!: () => void;
      const replying = new Promise<void>((resolve) => (reply = resolve));
      const slow: Reply = () => (async function* () { yield text("mine"); await replying; })();
      const provider = scriptedProvider([slow, [text("after")]]);
      const { chat, log, change } = await conflicted({ provider });
      expect(chat.commands.map((c) => c.name)).not.toContain("reload");
      change();
      type(chat, "plan");
      await settle(chat, () => provider.requests.length === 1);
      type(chat, "and another");
      expect(chat.queued).toEqual(["and another"]);
      reply();
      await settle(chat);
      expect(chat.changedElsewhere).toBe(true);
      expect(chat.rows().at(-1)).toMatchObject({ kind: "notice", tone: "danger", text: expect.stringContaining("/reload") });
      // What was queued isn't sent, nor is it when sent by hand; no model is paid for a reply that can't be kept.
      expect(chat.draft).toBe("and another");
      chat.send();
      await settle(chat);
      expect(provider.requests).toHaveLength(1);
      expect(chat.draft).toBe("and another");
      expect(contents(chat)).toEqual(["plan", "mine"]);

      chat.clearConversation();
      expect(contents(chat)).toEqual(["plan", "mine"]);
      expect(log.saves).toBe(0);

      await chat.runCommand(chat.commands.find((c) => c.name === "reload")!);
      expect(chat.changedElsewhere).toBe(false);
      expect(chat.rows()).toEqual([{ kind: "message", message: { role: "user", content: "theirs" } }]);
      expect(chat.draft).toBe("and another");
      chat.send();
      await settle(chat);
      expect(log.saved.map((m) => m.content)).toEqual(["theirs", "and another", "after"]);
    });

    test("a reload that fails says so, and the chat stays stopped", async () => {
      let offline = false;
      const { chat, change } = await conflicted({
        chatLog: {
          load: async () => (offline ? Promise.reject(new Error("offline")) : []),
          save: async () => Promise.reject(new ConflictError("changed")),
        },
      });
      change();
      type(chat, "plan");
      await settle(chat);
      offline = true;
      await chat.reload();
      expect(chat.rows().at(-1)).toMatchObject({ text: "Couldn't reload this conversation: offline" });
      expect(chat.changedElsewhere).toBe(true);
      expect(contents(chat)).toEqual(["plan", "mine"]);
    });

    test("leaving doesn't try to save over it", async () => {
      const { chat, log, change } = await conflicted();
      change();
      type(chat, "plan");
      await settle(chat);
      await chat.stop();
      expect(log.saved.map((m) => m.content)).toEqual(["theirs"]);
    });
  });

  test("each question gets its own id, even a repeated one", async () => {
    const ask = makeAskChannel();
    const askTool: AgentTool = {
      ...tool(ASK_USER_TOOL_NAME),
      userDriven: true,
      execute: async () => String((await ask.ask({ question: "Tone?", options: [{ label: "Grim" }, { label: "Light" }] }))?.answers),
    };
    const provider = scriptedProvider([[callTool("q1", ASK_USER_TOOL_NAME)], [callTool("q2", ASK_USER_TOOL_NAME)], [text("ok")]]);
    const chat = await makeChat({ provider, ask, tools: [askTool] });
    type(chat, "plan");
    await settle(chat, () => chat.question !== null);
    const first = chat.questionId;
    chat.answer({ question: "Tone?", answers: ["Grim"] });
    await settle(chat, () => chat.question !== null && chat.questionId !== first);
    expect(chat.questionId).toBe(first + 1);
    chat.answer({ question: "Tone?", answers: ["Light"] });
    await settle(chat);
  });

  test("dismisses an open question", async () => {
    const ask = makeAskChannel();
    let answered: unknown = "pending";
    const askTool: AgentTool = {
      ...tool(ASK_USER_TOOL_NAME),
      userDriven: true,
      execute: async () => {
        answered = await ask.ask({ question: "Tone?", options: [{ label: "Grim" }, { label: "Light" }] });
        return "declined";
      },
    };
    const { log, store } = memoryLog();
    const chat = await makeChat({ provider: scriptedProvider([[callTool("q", ASK_USER_TOOL_NAME)]]), ask, tools: [askTool], chatLog: store });
    type(chat, "plan");
    await settle(chat, () => chat.question !== null);
    chat.dispose();
    await settle(chat, () => log.saves > 0);
    expect(answered).toBeNull();
    expect(ask.pendingCount).toBe(0);
  });
});
