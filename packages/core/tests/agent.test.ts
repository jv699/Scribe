import { beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { toolsFor, type AgentId } from "../src/agent/agents.ts";
import { CALL_CUT_OFF, runAgent, type AgentTool, type ToolOutcome } from "../src/agent/loop.ts";
import {
  ASK_DECLINED,
  formatAskResult,
  makeAskChannel,
  parseAskResult,
  type AskAnswer,
  type AskChannel,
  type AskQuestion,
} from "../src/agent/ask.ts";
import { registry, resolveTools, toolLabel, toolPastLabel, type ToolName } from "../src/agent/tools/index.ts";
import { EmptyReplyError } from "../src/provider/finish.ts";
import type { ChatEvent, ChatMessage, ChatProvider } from "../src/provider/types.ts";
import { createCampaign, loadCampaign, type Campaign } from "../src/store/campaigns.ts";
import { saveOneshot } from "../src/store/oneshots.ts";
import { createSession, listSessions } from "../src/store/sessions.ts";
import type { ActiveOneshot } from "../src/agent/tools/types.ts";
import { bunMarkdown } from "./helpers/platform.ts";
import { makeMemoryWorkspace, type MemoryFs, type MemoryWorkspace } from "./helpers/memory-fs.ts";
import { namesIn, textOf } from "./helpers/store-contract.ts";

// --- fake provider helpers ---

const text = (delta: string): ChatEvent => ({ type: "text", delta });

function toolCallDelta(index: number, id: string, name: string, args: string): ChatEvent {
  return { type: "tool_call", toolCall: { index, id, name, arguments: args } };
}

/** A provider that replies with tool calls, then (after results come back) text. */
function makeToolProvider(): ChatProvider & { received: ChatMessage[][] } {
  const received: ChatMessage[][] = [];
  return {
    received,
    async *streamChat(messages) {
      received.push([...messages]);
      const hasToolResult = messages.some((m) => m.role === "tool");
      if (hasToolResult) {
        yield text("Plan written to session notes.");
        return;
      }
      yield toolCallDelta(0, "call_1", "echo", '{"word":"hello"}');
    },
  };
}

const echoTool: AgentTool = {
  definition: {
    type: "function",
    function: {
      name: "echo",
      description: "Echoes its input back.",
      parameters: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
    },
  },
  execute: (args) => `echoed: ${String(args["word"])}`,
};

// --- store setup ---

let campaignDir: string;
let campaign: Campaign;
let workspace: MemoryWorkspace;
let campaigns: MemoryFs;
let oneshots: MemoryFs;
/** No PDFs by default — enough for the decline/grant assertions; sources tests populate it themselves. */
let sources: MemoryFs;

beforeEach(async () => {
  workspace = makeMemoryWorkspace();
  ({ campaigns, oneshots, sources } = workspace);
  campaign = await createCampaign(campaigns, { name: "CoS", system: "5e", description: "Gothic horror." });
  campaignDir = campaign.dir;
  await createSession(campaigns, campaign, "Death House");
});

/** A file's bytes as one-byte characters, the way a PDF is inspected. */
async function latin1Of(fs: MemoryFs, path: string): Promise<string> {
  const bytes = await fs.readBytes(path);
  if (!bytes) throw new Error(`${path} doesn't exist`);
  return Buffer.from(bytes).toString("latin1");
}


/**
 * A channel whose UI always picks `answers`, so tool-level tests don't need a
 * renderer. `asked` records what the widget would have been shown.
 */
function stubAskChannel(answers: string[] | null): AskChannel & { asked: AskQuestion[] } {
  const channel = makeAskChannel();
  const asked: AskQuestion[] = [];
  channel.attach(async (question) => {
    asked.push(question);
    return answers === null ? null : { question: question.question, answers };
  });
  return Object.assign(channel, { asked });
}

/**
 * A context with everything available, so `toolsFor` resolves a full grant.
 * Individual tests narrow it to assert the decline paths.
 */
const fullContext = () => ({
  campaign,
  workspace,
  ask: stubAskChannel(["ok"]),
  activeOneshot: { current: null } satisfies ActiveOneshot,
  renderMarkdown: bunMarkdown,
  defaultSystem: campaign.system,
});

/** Resolve an agent's tools against the fixture campaign and pick one by name. */
function grantedTool(agent: AgentId, name: string): AgentTool {
  const tool = toolsFor(agent, fullContext()).find((t) => t.definition.function.name === name);
  if (!tool) throw new Error(`"${name}" is not granted to the "${agent}" agent`);
  return tool;
}

/** Names an agent actually resolves to, for access-control assertions. */
function grantedNames(agent: AgentId): string[] {
  return toolsFor(agent, fullContext()).map((t) => t.definition.function.name);
}

describe("agent loop", () => {
  test("executes tool calls and feeds results back until a text answer", async () => {
    const provider = makeToolProvider();
    const result = await runAgent(
      { provider, systemPrompt: "You are a planner.", tools: [echoTool], onTool: () => {} },
      [{ role: "user", content: "Plan session 1" }],
    );

    expect(result.answer).toBe("Plan written to session notes.");
    expect(provider.received.length).toBe(2);

    // First turn: system + user, tool calls requested via options
    expect(provider.received[0]![0]).toEqual({ role: "system", content: "You are a planner." });
    // Second turn includes assistant tool_call + tool result messages
    const second = provider.received[1]!;
    const assistant = second.find((m) => m.role === "assistant");
    expect(assistant?.tool_calls?.[0]?.function.name).toBe("echo");
    const toolMsg = second.find((m) => m.role === "tool");
    expect(toolMsg?.tool_call_id).toBe("call_1");
    expect(toolMsg?.content).toBe("echoed: hello");
  });

  // The seam the chat transcript grows through: without it a tool result only
  // reaches the screen when the whole turn resolves.
  test("hands over each message as it is created, and by reference", async () => {
    const provider = makeToolProvider();
    const seen: ChatMessage[] = [];
    /** What each message held at hand-over time, before any later mutation. */
    const atHandover: string[] = [];

    const result = await runAgent(
      {
        provider,
        tools: [echoTool],
        onMessage: (message) => {
          seen.push(message);
          atHandover.push(`${message.role}:${message.content}`);
        },
      },
      [{ role: "user", content: "Plan session 1" }],
    );

    // Assistant announced empty (nothing streamed yet), then its tool result,
    // then the final assistant message — all before runAgent resolved.
    expect(atHandover).toEqual([
      "assistant:",
      "tool:echoed: hello",
      "assistant:",
    ]);
    // Same objects, so a caller mirroring them ends up element-identical to the
    // result and doesn't have to rebuild anything.
    const fromResult = result.messages.filter((m) => m.role !== "user");
    expect(fromResult).toHaveLength(seen.length);
    for (const [i, message] of fromResult.entries()) expect(message).toBe(seen[i]!);
    expect(seen[0]!.tool_calls?.[0]?.function.name).toBe("echo");
    expect(seen[2]!.content).toBe("Plan written to session notes.");
  });

  test("feeds unknown and failing tool results back so the model can recover", async () => {
    const provider: ChatProvider = {
      async *streamChat(messages) {
        if (messages.some((m) => m.role === "tool")) {
          yield text("done");
          return;
        }
        yield toolCallDelta(0, "c1", "missing_tool", "{}");
        yield toolCallDelta(1, "c2", "echo", "{}");
      },
    };
    const failingTool: AgentTool = {
      ...echoTool,
      execute: () => { throw new Error("write failed"); },
    };
    const failed: boolean[] = [];
    const onToolEnd = (outcome: ToolOutcome) => void failed.push(outcome.failed);
    const result = await runAgent({ provider, tools: [failingTool], onToolEnd }, [{ role: "user", content: "hi" }]);
    expect(failed).toEqual([true, true]);
    expect(result.messages.filter((m) => m.role === "tool").map((m) => m.content)).toEqual([
      "Unknown tool: missing_tool",
      "Tool error: write failed",
    ]);
    expect(result.answer).toBe("done");
  });

  test("a tool whose result only reads like a failure didn't fail", async () => {
    const failed: boolean[] = [];
    await runAgent(
      {
        provider: makeToolProvider(),
        tools: [{ ...echoTool, execute: () => "Tool error: is the title of chapter two" }],
        onToolEnd: (outcome) => void failed.push(outcome.failed),
      },
      [{ role: "user", content: "hi" }],
    );
    expect(failed).toEqual([false]);
  });

  test("a reply cut off at the length limit is the answer, marked as cut off; a finished one isn't", async () => {
    const replying = (reason: string): ChatProvider => ({
      async *streamChat() {
        yield text("Act one: the");
        yield { type: "finish", reason };
      },
    });
    const ask = (reason: string) => runAgent({ provider: replying(reason), tools: [] }, [{ role: "user", content: "plan" }]);
    const cut = await ask("length");
    expect(cut).toMatchObject({ answer: "Act one: the", cutOff: "length" });
    expect(cut.messages.at(-1)).toEqual({ role: "assistant", content: "Act one: the", cutOff: "length" });
    expect((await ask("content_filter")).cutOff).toBe("filter");
    const whole = await ask("stop");
    expect(whole).not.toHaveProperty("cutOff");
    expect(whole.messages.at(-1)).toEqual({ role: "assistant", content: "Act one: the" });
  });

  test("a reply with nothing in it is an error that says why, not an answer", async () => {
    const replying = (events: ChatEvent[]): ChatProvider => ({
      async *streamChat() {
        yield* events;
      },
    });
    const ask = (events: ChatEvent[]) => runAgent({ provider: replying(events), tools: [] }, [{ role: "user", content: "plan" }]);
    await expect(ask([])).rejects.toBeInstanceOf(EmptyReplyError);
    await expect(ask([text(" \n"), { type: "finish", reason: "stop" }])).rejects.toThrow("empty reply");
    await expect(ask([{ type: "reasoning", delta: "Hmm" }, { type: "finish", reason: "length" }])).rejects.toThrow("length limit");
  });

  test("an empty reply after tools ran says their work is kept, and doesn't ask for the message again", async () => {
    let turn = 0;
    const provider: ChatProvider = {
      async *streamChat() {
        if (++turn === 1) yield toolCallDelta(0, "c1", "echo", '{"word":"one"}');
      },
    };
    const error = await runAgent({ provider, tools: [echoTool] }, [{ role: "user", content: "save it" }]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmptyReplyError);
    expect((error as Error).message).toContain("What it did before that is kept");
    expect((error as Error).message).not.toMatch(/send your message again/i);
  });

  test("a call the reply was cut off in isn't run, and the model is told why; the whole ones before it are", async () => {
    let turn = 0;
    const provider: ChatProvider = {
      async *streamChat() {
        if (++turn > 1) {
          yield text("done");
          return;
        }
        yield toolCallDelta(0, "c1", "echo", '{"word":"one"}');
        yield toolCallDelta(1, "c2", "echo", '{"word":"tw');
        yield { type: "finish", reason: "length" };
      },
    };
    const failed: boolean[] = [];
    const result = await runAgent(
      { provider, tools: [echoTool], onToolEnd: (outcome) => void failed.push(outcome.failed) },
      [{ role: "user", content: "hi" }],
    );
    expect(result.messages.filter((m) => m.role === "tool").map((m) => m.content)).toEqual(["echoed: one", CALL_CUT_OFF]);
    expect(failed).toEqual([false, true]);
    // The answer itself came whole.
    expect(result).not.toHaveProperty("cutOff");
  });

  test("a call without an id still runs, under an id of its own", async () => {
    let turn = 0;
    const provider: ChatProvider = {
      async *streamChat() {
        if (turn++ < 2) yield { type: "tool_call", toolCall: { index: 0, name: "echo", arguments: '{"word":"hi"}' } };
        else yield text("done");
      },
    };
    const result = await runAgent({ provider, tools: [echoTool] }, [{ role: "user", content: "go" }]);
    const results = result.messages.filter((m) => m.role === "tool");
    expect(results.map((m) => m.content)).toEqual(["echoed: hi", "echoed: hi"]);
    const ids = result.messages.flatMap((m) => m.tool_calls ?? []).map((call) => call.id);
    expect(results.map((m) => m.tool_call_id)).toEqual(ids);
    expect(new Set(ids).size).toBe(2);
  });

  test("null arguments mean none, and other non-objects are refused", async () => {
    async function run(args: string): Promise<string | undefined> {
      let called = false;
      const provider: ChatProvider = {
        async *streamChat() {
          if (called) yield text("done");
          else yield toolCallDelta(0, "c", "echo", args);
          called = true;
        },
      };
      const result = await runAgent({ provider, tools: [echoTool] }, [{ role: "user", content: "go" }]);
      return result.messages.find((m) => m.role === "tool")?.content;
    }
    expect(await run("null")).toBe("echoed: undefined");
    expect(await run("[1]")).toContain("must be a JSON object");
    expect(await run("3")).toContain("must be a JSON object");
  });

  test("returns a plain text answer with no tool calls", async () => {
    const provider: ChatProvider = {
      async *streamChat() {
        yield text("Just talking.");
      },
    };
    const result = await runAgent({ provider, tools: [] }, [{ role: "user", content: "hi" }]);
    expect(result.answer).toBe("Just talking.");
    expect(result.messages).toHaveLength(2); // user + assistant
  });

  test("sends the run's reasoning effort with every turn, and none when it has none", async () => {
    const seen: (string | undefined)[] = [];
    const inner = makeToolProvider();
    const provider: ChatProvider = {
      streamChat(messages, options) {
        seen.push(options?.reasoningEffort);
        return inner.streamChat(messages, options);
      },
    };
    await runAgent({ provider, tools: [echoTool], reasoningEffort: "high" }, [{ role: "user", content: "go" }]);
    // Both the tool-call turn and the answer after it.
    expect(seen).toEqual(["high", "high"]);

    seen.length = 0;
    await runAgent({ provider, tools: [echoTool] }, [{ role: "user", content: "go" }]);
    expect(seen).toEqual([undefined, undefined]);
  });

  test("user-driven tool calls don't burn the runaway-loop budget", async () => {
    // A long question-and-answer exchange is gated by the user's keystrokes, so
    // it can't be a runaway loop — the budget must not cut the turn short.
    let asks = 0;
    const provider: ChatProvider = {
      async *streamChat() {
        if (asks < 5) {
          asks++;
          yield toolCallDelta(0, `c${asks}`, "ask", "{}");
          return;
        }
        yield text("decided");
      },
    };
    const askish: AgentTool = {
      definition: {
        type: "function",
        function: { name: "ask", description: "asks", parameters: { type: "object", properties: {} } },
      },
      userDriven: true,
      execute: () => "answered",
    };

    const result = await runAgent({ provider, tools: [askish], maxIterations: 2 }, [
      { role: "user", content: "hi" },
    ]);
    expect(result.answer).toBe("decided");
    expect(asks).toBe(5);
  });

  test("a mix of user-driven and model-driven calls still counts", async () => {
    // Only turns made up *entirely* of user-driven calls are free; otherwise a
    // model could hide real work behind one ask per turn and loop forever.
    const provider: ChatProvider = {
      async *streamChat() {
        yield toolCallDelta(0, "c1", "ask", "{}");
        yield toolCallDelta(1, "c2", "echo", '{"word":"x"}');
      },
    };
    const askish: AgentTool = {
      definition: {
        type: "function",
        function: { name: "ask", description: "asks", parameters: { type: "object", properties: {} } },
      },
      userDriven: true,
      execute: () => "answered",
    };
    await expect(
      runAgent({ provider, tools: [askish, echoTool], maxIterations: 2 }, [{ role: "user", content: "hi" }]),
    ).rejects.toThrow(/exceeded/);
  });

  test("throws when the model loops too many times", async () => {
    const provider: ChatProvider = {
      async *streamChat() {
        yield toolCallDelta(0, "c1", "echo", '{"word":"x"}');
      },
    };
    await expect(
      runAgent({ provider, tools: [echoTool], maxIterations: 2 }, [{ role: "user", content: "hi" }]),
    ).rejects.toThrow(/exceeded/);
  });

  test("an abort between tool calls stops the run before the next tool starts", async () => {
    const controller = new AbortController();
    const provider: ChatProvider = {
      async *streamChat() {
        yield toolCallDelta(0, "c1", "echo", '{"word":"a"}');
        yield toolCallDelta(1, "c2", "echo", '{"word":"b"}');
      },
    };
    const ran: string[] = [];
    const tool: AgentTool = {
      ...echoTool,
      execute: (args) => {
        ran.push(String(args["word"]));
        controller.abort();
        return "ok";
      },
    };
    await expect(
      runAgent({ provider, tools: [tool], signal: controller.signal }, [{ role: "user", content: "hi" }]),
    ).rejects.toThrow();
    expect(ran).toEqual(["a"]);
  });

  test("passes the abort signal to the provider", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const provider: ChatProvider = {
      async *streamChat(_messages, options) {
        seen = options?.signal;
        yield text("done");
      },
    };
    await runAgent({ provider, tools: [echoTool], signal: controller.signal }, [{ role: "user", content: "hi" }]);
    expect(seen).toBe(controller.signal);
  });

  test("reports usage per turn via onUsage", async () => {
    const provider: ChatProvider = {
      async *streamChat(messages) {
        if (messages.some((m) => m.role === "tool")) {
          yield { type: "usage", usage: { promptTokens: 120, completionTokens: 10, totalTokens: 130 } };
          yield text("done");
          return;
        }
        yield { type: "usage", usage: { promptTokens: 50, completionTokens: 5, totalTokens: 55 } };
        yield toolCallDelta(0, "c1", "echo", '{"word":"x"}');
      },
    };
    const usages: { promptTokens: number; completionTokens: number; totalTokens: number }[] = [];
    const result = await runAgent(
      { provider, tools: [echoTool], onUsage: (usage) => usages.push(usage) },
      [{ role: "user", content: "hi" }],
    );
    expect(result.answer).toBe("done");
    expect(usages).toEqual([
      { promptTokens: 50, completionTokens: 5, totalTokens: 55 },
      { promptTokens: 120, completionTokens: 10, totalTokens: 130 },
    ]);
  });

  test("streams reasoning through onReasoning and keeps each turn's on its assistant message", async () => {
    const reasoning = (delta: string): ChatEvent => ({ type: "reasoning", delta });
    const provider: ChatProvider = {
      async *streamChat(messages) {
        if (messages.some((m) => m.role === "tool")) {
          yield text("done");
          return;
        }
        yield reasoning("Should ");
        yield reasoning("echo.");
        yield toolCallDelta(0, "c1", "echo", '{"word":"x"}');
      },
    };
    const deltas: string[] = [];
    const result = await runAgent(
      { provider, tools: [echoTool], onReasoning: (delta) => deltas.push(delta) },
      [{ role: "user", content: "hi" }],
    );
    expect(deltas).toEqual(["Should ", "echo."]);
    const assistants = result.messages.filter((m) => m.role === "assistant");
    expect(assistants[0]?.reasoning).toBe("Should echo.");
    // A turn with no reasoning carries no field at all, so logs stay as they were.
    expect(assistants[1]).not.toHaveProperty("reasoning");
  });
});

test("onToolCallDelta reports a tool call as it is written, before it runs", async () => {
  const provider: ChatProvider = {
    async *streamChat(messages) {
      if (messages.some((m) => m.role === "tool")) {
        yield text("done");
        return;
      }
      yield toolCallDelta(0, "c1", "echo", '{"word":');
      yield toolCallDelta(0, "c1", "echo", '"x"}');
    },
  };
  const seen: string[] = [];
  await runAgent(
    { provider, tools: [echoTool], onToolCallDelta: () => seen.push("delta"), onTool: (name) => seen.push(name) },
    [{ role: "user", content: "hi" }],
  );
  expect(seen).toEqual(["delta", "delta", "echo"]);
});

describe("campaign tools", () => {
  /** From one agent's tools, which share what the model has read. */
  function notesTools(): { read: AgentTool; update: AgentTool } {
    const tools = toolsFor("planning", fullContext());
    const named = (name: string) => tools.find((tool) => tool.definition.function.name === name)!;
    return { read: named("read_session_notes"), update: named("update_session_notes") };
  }

  test("update_session_notes writes the session file body", async () => {
    const { read, update } = notesTools();
    await read.execute({ number: 1 });
    const res = await update.execute({ number: 1, content: "## Plan\n\nAmbush!" });
    expect(res).toContain("Updated notes");

    const fresh = (await loadCampaign(campaigns, campaignDir))!;
    const sessions = await listSessions(campaigns, fresh);
    const raw = await textOf(campaigns, sessions[0]!.path);
    expect(raw).toContain("Ambush!");
    expect(raw).toContain("title: Death House"); // frontmatter preserved
  });

  test("update_session_notes rejects empty content without erasing the plan", async () => {
    const update = grantedTool("planning", "update_session_notes");
    const sessions = await listSessions(campaigns, campaign);
    const before = await textOf(campaigns, sessions[0]!.path);

    expect(await update.execute({ number: 1, content: "   " })).toBe("(content cannot be empty)");
    expect(await update.execute({ number: 1 })).toBe("(content cannot be empty)");
    expect(await textOf(campaigns, sessions[0]!.path)).toBe(before);
  });

  test("rejects non-numeric session numbers", async () => {
    const update = grantedTool("planning", "update_session_notes");
    expect(await update.execute({ number: 999, content: "x" })).toBe("(session not found)");
    expect(await update.execute({ number: 0, content: "x" })).toBe("(session not found)");
    expect(await update.execute({ number: "abc", content: "x" })).toBe("(session not found)");
    expect(await update.execute({ number: "", content: "x" })).toBe("(session not found)");
    expect(await update.execute({ number: 1.5, content: "x" })).toBe("(session not found)");
  });

  // Local models routinely send numbers as strings; numberArg coerces them for
  // the same reason boolArg accepts "true"/"false".
  test("accepts a session number sent as a string", async () => {
    const { read, update } = notesTools();
    await read.execute({ number: "1" });
    expect(await update.execute({ number: "1", content: "## Plan\n\nFrom a string." })).toContain(
      "Updated notes",
    );
  });

  test("read_session_notes sees writes made earlier in the same run", async () => {
    // The agent drafts, then re-reads to refine — the read must not be served
    // from the campaign snapshot captured when tools were resolved.
    const { read, update } = notesTools();
    await read.execute({ number: 1 });
    await update.execute({ number: 1, content: "## Plan\n\nThe windmill." });
    expect(await read.execute({ number: 1 })).toContain("The windmill.");
  });

  test("list_sessions returns formatted entries", async () => {
    const list = grantedTool("planning", "list_sessions");
    expect(await list.execute({})).toContain('1. "Death House" [planning]');
  });

  test("append_campaign_summary writes to the story so far", async () => {
    const append = grantedTool("report", "append_campaign_summary");
    expect(await append.execute({ entry: "They defeated the vampire spawn." })).toContain("Appended");

    const fresh = (await loadCampaign(campaigns, campaignDir))!;
    expect(fresh.storySoFar).toContain("They defeated the vampire spawn.");
  });

  test("append_campaign_summary rejects an empty entry", async () => {
    const append = grantedTool("report", "append_campaign_summary");
    expect(await append.execute({ entry: "   " })).toBe("(entry cannot be empty)");
    expect(await append.execute({})).toBe("(entry cannot be empty)");
  });

  test("read_campaign_summary reflects an append from the same run", async () => {
    const append = grantedTool("report", "append_campaign_summary");
    const read = grantedTool("report", "read_campaign_summary");
    expect(await read.execute({})).toBe("(no story yet)");
    await append.execute({ entry: "Strahd showed himself." });
    expect(await read.execute({})).toContain("Strahd showed himself.");
  });
});

describe("save_session tool", () => {
  test("writes the one-shot file with frontmatter and returns the abbreviated path", async () => {
    const tool = toolsFor("oneshot", { workspace })[0]!;
    const res = await tool.execute({
      title: "Lighthouse Siege",
      system: "5e",
      content: "## Hook\n\nA ghost crew attacks the harbor at dusk.",
    });

    expect(res).toContain('Saved one-shot "Lighthouse Siege"');
    expect(res).toContain("lighthouse-siege"); // the file name shows in the result

    const raw = await textOf(oneshots, "lighthouse-siege.md");
    expect(raw).toContain("title: Lighthouse Siege");
    expect(raw).toContain("system: 5e");
    expect(raw).toContain("## Hook");
    expect(raw).toContain("A ghost crew attacks the harbor at dusk.");
  });

  test("empty title or content is rejected without writing a file", async () => {
    const tool = toolsFor("oneshot", { workspace })[0]!;
    expect(await tool.execute({ title: "   ", content: "x" })).toBe("(title and content cannot be empty)");
    expect(await tool.execute({ title: "T", content: "" })).toBe("(title and content cannot be empty)");
    expect(await namesIn(oneshots, "")).toEqual([]);
  });
});

describe("draw_map tool", () => {
  const schematic = "## Map\n\n```text\n[1 Gate]---[2 Hall]\n```\n\n### 1. Gate\n\n### 2. Hall";
  const layout = {
    title: "Abbey",
    locations: [
      { id: 1, name: "Gate", column: 1, row: 1 },
      { id: 2, name: "Hall", column: 2, row: 1 },
    ],
    connections: [{ from: 1, to: 2, type: "door" }],
  };

  function oneshotTools(active: ActiveOneshot) {
    const tools = toolsFor("oneshot", { workspace, activeOneshot: active, renderMarkdown: bunMarkdown });
    return (name: string) => tools.find((tool) => tool.definition.function.name === name)!;
  }

  test("needs a saved plan with a ## Map schematic before drawing anything", async () => {
    const active: ActiveOneshot = { current: null };
    const pick = oneshotTools(active);
    expect(await pick("draw_map").execute(layout)).toBe(
      "(no map drawn: save the plan with save_session, or open one with read_oneshot, first)",
    );

    await saveOneshot(oneshots, { title: "Abbey", content: "## Hook\n\nNo map yet." });
    await pick("read_oneshot").execute({ document: "abbey" });
    expect(await pick("draw_map").execute(layout)).toBe(
      '(no map drawn: "Abbey" has no "## Map" schematic yet; offer to add one first)',
    );
    expect(await namesIn(oneshots, "")).toEqual(["abbey.md"]);
  });

  test("sees a schematic added since the plan was read", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: "No map yet." });
    const active: ActiveOneshot = { current: null };
    const pick = oneshotTools(active);
    await pick("read_oneshot").execute({ document: "abbey" });
    await oneshots.writeText("abbey.md", `---\ntitle: Abbey\n---\n${schematic}`);

    expect(String(await pick("draw_map").execute(layout))).toStartWith('Drew the full-page map for "Abbey"');
  });

  test("draws the map into <slug>.map.md beside the plan", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: schematic });
    const active: ActiveOneshot = { current: null };
    const pick = oneshotTools(active);
    await pick("read_oneshot").execute({ document: "abbey" });

    const result = String(await pick("draw_map").execute(layout));
    expect(result).toContain("abbey.map.md (2 locations, 1 connections)");
    const map = await textOf(oneshots, "abbey.map.md");
    expect(map).toContain("plan: abbey");
    expect(map).toContain("ABBEY");
    expect(map).toMatch(/Gate +\|-+D-+\|/);
    // The plan is left as it was.
    expect(await textOf(oneshots, "abbey.md")).toContain(schematic);
  });

  test("hands layout problems back so the model can retry", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: schematic });
    const active: ActiveOneshot = { current: null };
    const pick = oneshotTools(active);
    await pick("read_oneshot").execute({ document: "abbey" });

    const result = await pick("draw_map").execute({
      ...layout,
      locations: [layout.locations[0], { ...layout.locations[1], column: 1 }],
    });
    expect(result).toBe(
      "(no map drawn; fix the layout and call draw_map again:\n" +
        "- location 2: column 1, row 1 is already taken by location 1)",
    );
    expect(await namesIn(oneshots, "")).toEqual(["abbey.md"]);
  });

  test("save_session makes the saved plan the active one", async () => {
    let selected = "";
    const active: ActiveOneshot = { current: null, onChange: (oneshot) => (selected = oneshot?.displayName ?? "") };
    const pick = oneshotTools(active);
    await pick("save_session").execute({ title: "Abbey", content: schematic });

    expect(active.current?.slug).toBe("abbey");
    expect(selected).toBe("Abbey");
    expect(String(await pick("draw_map").execute(layout))).toStartWith("Drew the full-page map");
  });
});

describe("saved one-shot tools", () => {
  test("list, read, and update share one active document and preserve frontmatter", async () => {
    await saveOneshot(oneshots, { title: "Lighthouse Siege", system: "5e", content: "old lighthouse" });
    await saveOneshot(oneshots, { title: "Moon Ritual", content: "old ritual" });
    let readName = "";
    const active: ActiveOneshot = { current: null, onChange: (oneshot) => (readName = oneshot?.displayName ?? "") };
    const tools = toolsFor("oneshot", { workspace, activeOneshot: active });
    const pick = (name: string) => tools.find((tool) => tool.definition.function.name === name)!;

    expect(String(await pick("list_oneshots").execute({}))).toContain("Lighthouse Siege (slug: lighthouse-siege)");
    expect(await pick("update_oneshot").execute({ content: "too soon" })).toBe(
      "(read a one-shot before updating it)",
    );
    expect(await pick("read_oneshot").execute({ document: "../../etc/passwd" })).toBe(
      "(one-shot not found or ambiguous)",
    );
    expect(active.current).toBeNull();

    const read = String(await pick("read_oneshot").execute({ document: "lighthouse-siege" }));
    expect(read).toContain("Saved one-shot metadata:\ntitle: Lighthouse Siege");
    expect(read).toContain("system: 5e");
    expect(read).toContain("Saved one-shot body:\nold lighthouse");
    expect(readName).toBe("Lighthouse Siege");
    expect(await pick("update_oneshot").execute({ content: "## Revised\n\nNew lighthouse." })).toBe(
      'Updated saved one-shot "Lighthouse Siege".',
    );
    const lighthouse = await textOf(oneshots, "lighthouse-siege.md");
    expect(lighthouse).toContain("title: Lighthouse Siege");
    expect(lighthouse).toContain("system: 5e");
    expect(lighthouse).toContain("## Revised\n\nNew lighthouse.");

    await pick("read_oneshot").execute({ document: "Moon Ritual" });
    await pick("update_oneshot").execute({ content: "new ritual" });
    expect(await textOf(oneshots, "moon-ritual.md")).toContain("new ritual");
    expect(await textOf(oneshots, "lighthouse-siege.md")).not.toContain("new ritual");
  });

  test("rejects empty replacement content without changing the active file", async () => {
    await saveOneshot(oneshots, { title: "Ritual", content: "original" });
    const active: ActiveOneshot = { current: null };
    const tools = toolsFor("oneshot", { workspace, activeOneshot: active });
    const read = tools.find((tool) => tool.definition.function.name === "read_oneshot")!;
    const update = tools.find((tool) => tool.definition.function.name === "update_oneshot")!;
    await read.execute({ document: "ritual" });

    expect(await update.execute({ content: "   " })).toBe("(content cannot be empty)");
    expect(await textOf(oneshots, "ritual.md")).toContain("original");
  });

  test("the saved-document tools are granted only to the one-shot agent", () => {
    const names = ["list_oneshots", "read_oneshot", "update_oneshot", "draw_map", "export_pdf"];
    expect(grantedNames("oneshot")).toEqual(expect.arrayContaining(names));
    for (const agent of ["planning", "report"] as const) {
      for (const name of names) expect(grantedNames(agent)).not.toContain(name);
    }
  });
});

describe("export_pdf tool", () => {
  const schematic = "## Map\n\n```text\n[1 Gate]---[2 Hall]\n```\n\n### 1. Gate\n\n### 2. Hall";
  const layout = {
    title: "Abbey",
    locations: [
      { id: 1, name: "Gate", column: 1, row: 1 },
      { id: 2, name: "Hall", column: 2, row: 1 },
    ],
    connections: [{ from: 1, to: 2, type: "door" }],
  };

  function oneshotTools(active: ActiveOneshot) {
    const tools = toolsFor("oneshot", { workspace, activeOneshot: active, renderMarkdown: bunMarkdown });
    return (name: string) => tools.find((tool) => tool.definition.function.name === name)!;
  }

  test("needs a saved or opened plan", async () => {
    const pick = oneshotTools({ current: null });
    await expect(pick("export_pdf").execute({})).rejects.toThrow("save the plan with save_session, or open one with read_oneshot, first");
    expect(await namesIn(oneshots, "")).toEqual([]);
  });

  test("writes <slug>.pdf beside the plan, adding the map page once one is drawn", async () => {
    const pick = oneshotTools({ current: null });
    await pick("save_session").execute({ title: "Abbey", content: schematic });

    expect(await pick("export_pdf").execute({})).toBe(
      `Saved a PDF of "Abbey" to oneshots:/abbey.pdf (1 page). Tell the user where it is.`,
    );
    const pdf = await latin1Of(oneshots, "abbey.pdf");
    expect(pdf).toStartWith("%PDF-1.4");

    await pick("draw_map").execute(layout);
    expect(String(await pick("export_pdf").execute({}))).toContain("(2 pages, including the map)");
    expect(await namesIn(oneshots, "")).toEqual(["abbey.map.md", "abbey.md", "abbey.pdf"]);
  });

  test("won't replace a PDF Scribe didn't make", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: "plan" });
    await oneshots.writeBytes("abbey.pdf", new TextEncoder().encode("%PDF-1.7 the user's own scan"));
    const pick = oneshotTools({ current: null });
    await pick("read_oneshot").execute({ document: "abbey" });

    await expect(pick("export_pdf").execute({})).rejects.toThrow(
      "abbey.pdf already exists and wasn't made by Scribe; rename or move it to export a PDF",
    );
    expect(await latin1Of(oneshots, "abbey.pdf")).toBe("%PDF-1.7 the user's own scan");
  });

  test("prints the plan as it is on disk", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: "Old text." });
    const pick = oneshotTools({ current: null });
    await pick("read_oneshot").execute({ document: "abbey" });
    await oneshots.writeText("abbey.md", "---\ntitle: Abbey\n---\nEdited outside.");

    await pick("export_pdf").execute({});
    const pdf = await latin1Of(oneshots, "abbey.pdf");
    expect(pdf).toContain("(Edited outside.)");
    expect(pdf).not.toContain("Old text");
  });
});

describe("source-document tools", () => {
  const FIXTURES = join(import.meta.dir, "fixtures");
  const RULES = readFile(join(FIXTURES, "rules.pdf"));
  const BESTIARY = readFile(join(FIXTURES, "bestiary.pdf"));

  test("granted to planning and oneshot but not report", () => {
    expect(grantedNames("planning")).toEqual(
      expect.arrayContaining(["list_sources", "search_sources", "read_source_pages"]),
    );
    const oneshotNames = toolsFor("oneshot", { workspace }).map(
      (t) => t.definition.function.name,
    );
    expect(oneshotNames).toEqual(
      expect.arrayContaining(["list_sources", "search_sources", "read_source_pages"]),
    );
    for (const name of ["list_sources", "search_sources", "read_source_pages"]) {
      expect(grantedNames("report")).not.toContain(name);
    }
  });

  test("all three tools decline a context with no workspace", () => {
    const names = toolsFor("planning", { campaign, ask: stubAskChannel(["ok"]) }).map(
      (t) => t.definition.function.name,
    );
    expect(names).not.toContain("list_sources");
    expect(names).not.toContain("search_sources");
    expect(names).not.toContain("read_source_pages");
  });

  test("end-to-end over the wave-1 fixtures: list, search, and read a page", async () => {
    await sources.writeBytes("Shadowdark/rules.pdf", await RULES);
    await sources.writeBytes("Shadowdark/bestiary.pdf", await BESTIARY);

    const list = grantedTool("planning", "list_sources");
    const listing = String(await list.execute({}));
    expect(listing).toContain("Shadowdark:");
    expect(listing).toContain("rules");
    expect(listing).toContain("bestiary");

    // The fixture campaign's system is "5e", but the fixtures live under
    // "Shadowdark" — search across everything rather than the (mismatched)
    // default scope; that scoping is exercised separately below.
    const search = grantedTool("planning", "search_sources");
    const hits = String(await search.execute({ query: "grapple", all_systems: true }));
    expect(hits).toContain("p.2");
    expect(hits.toLowerCase()).toContain("grapple");
    expect(hits).toContain("read_source_pages");

    const slugMatch = hits.match(/^\[([^\]]+)\]/);
    expect(slugMatch).not.toBeNull();
    const slug = slugMatch![1]!;

    const read = grantedTool("planning", "read_source_pages");
    const page = String(await read.execute({ document: slug, from: 2 }));
    expect(page.toLowerCase()).toContain("grapple");
  });

  test("an explicit system scopes search and does not widen", async () => {
    await sources.writeBytes("Shadowdark/rules.pdf", await RULES);
    await sources.writeBytes("Knave/bestiary.pdf", await BESTIARY);

    const search = grantedTool("planning", "search_sources");
    // "grapple" lives only in the Shadowdark rulebook.
    expect(await search.execute({ query: "grapple", system: "Knave" })).toBe('(no matches for "grapple")');
  });

  test("a defaultSystem that matches no folder widens the search and says so", async () => {
    await sources.writeBytes("Shadowdark/rules.pdf", await RULES);

    // Campaigns store the system as free text ("D&D 5e"), which need not match
    // a folder name — the tool falls back to the whole library rather than
    // reporting a miss the user can't diagnose.
    const context = { campaign, workspace, ask: stubAskChannel(["ok"]), defaultSystem: "D&D 5e" };
    const search = toolsFor("planning", context).find((t) => t.definition.function.name === "search_sources")!;

    const hits = String(await search.execute({ query: "grapple" }));
    expect(hits).toContain("searched every system instead");
    expect(hits).toContain("p.2");
  });

  test("read_source_pages reports an unknown document without throwing", async () => {
    const read = grantedTool("planning", "read_source_pages");
    expect(await read.execute({ document: "nope", from: 1 })).toBe(
      "(no such source document — call list_sources to see what is available)",
    );
  });
});

describe("ask channel", () => {
  test("declines when no UI is attached", async () => {
    const channel = makeAskChannel();
    expect(channel.available).toBe(false);
    expect(await channel.ask({ question: "Which?", options: [{ label: "A" }] })).toBeNull();
  });

  test("detaching settles a question still on screen", async () => {
    // The property that stops a turn hanging when the user leaves the chat
    // mid-question: nothing ever resolves the widget, so detach must.
    const channel = makeAskChannel();
    const detach = channel.attach(() => new Promise<AskAnswer | null>(() => {}));
    const pending = channel.ask({ question: "Which?", options: [{ label: "A" }] });
    detach();
    expect(await pending).toBeNull();
    expect(channel.available).toBe(false);
  });

  test("a handler that throws reads as a decline, not an error", async () => {
    const channel = makeAskChannel();
    channel.attach(() => Promise.reject(new Error("widget exploded")));
    expect(await channel.ask({ question: "Which?", options: [{ label: "A" }] })).toBeNull();
  });

  test("attaching replaces the previous handler", async () => {
    const channel = makeAskChannel();
    channel.attach(async () => ({ question: "q", answers: ["first"] }));
    channel.attach(async () => ({ question: "q", answers: ["second"] }));
    const answer = await channel.ask({ question: "q", options: [{ label: "x" }] });
    expect(answer?.answers).toEqual(["second"]);
  });

  test("a stale detach does not cancel a replacement handler's question", async () => {
    const channel = makeAskChannel();
    const detachFirst = channel.attach(() => new Promise<AskAnswer | null>(() => {}));
    const detachSecond = channel.attach(() => new Promise<AskAnswer | null>(() => {}));
    const question = channel.ask({ question: "Which?", options: [{ label: "A" }] });

    detachFirst();
    const outcome = await Promise.race([
      question.then(() => "settled" as const),
      Bun.sleep(10).then(() => "waiting" as const),
    ]);
    expect(outcome).toBe("waiting");
    expect(channel.available).toBe(true);
    expect(channel.pendingCount).toBe(1);

    detachSecond();
    expect(await question).toBeNull();
    expect(channel.available).toBe(false);
  });

  test("pending queue does not grow across sequential answered questions", async () => {
    // Regression: a resolver was previously only ever removed from `pending`
    // by the bulk clear in `detach`, so a resolver whose question was
    // answered normally sat in the array for the life of the chat session —
    // an unbounded leak over a long conversation.
    const channel = makeAskChannel();
    channel.attach(async (question) => ({ question: question.question, answers: ["ok"] }));

    for (let i = 0; i < 3; i++) {
      const answer = await channel.ask({ question: `q${i}`, options: [{ label: "x" }] });
      expect(answer?.answers).toEqual(["ok"]);
      expect(channel.pendingCount).toBe(0);
    }
  });
});

describe("ask_user tool", () => {
  const askTool = (channel: AskChannel): AgentTool => {
    const tool = toolsFor("planning", { campaign, ask: channel }).find(
      (t) => t.definition.function.name === "ask_user",
    );
    if (!tool) throw new Error("ask_user was not granted");
    return tool;
  };

  test("declines a context with no ask channel", () => {
    // Same shape as the campaign tools' decline: headless runs get no tool
    // rather than a call that blocks forever.
    expect(grantedNames("planning")).toContain("ask_user");
    expect(toolsFor("planning", { campaign }).map((t) => t.definition.function.name)).not.toContain(
      "ask_user",
    );
  });

  test("is marked user-driven so it can't be mistaken for a runaway loop", () => {
    expect(askTool(stubAskChannel(["A"])).userDriven).toBe(true);
  });

  test("passes the question through and formats the answer as the result", async () => {
    const channel = stubAskChannel(["The missing bell-ringer"]);
    const result = await askTool(channel).execute({
      question: "Which hook should drive session 2?",
      header: "Session hook",
      options: [{ label: "The missing bell-ringer", description: "A quiet disappearance" }],
    });

    expect(channel.asked[0]?.question).toBe("Which hook should drive session 2?");
    expect(channel.asked[0]?.header).toBe("Session hook");
    expect(channel.asked[0]?.options[0]?.description).toBe("A quiet disappearance");
    expect(result).toBe("Asked: Which hook should drive session 2?\nAnswer: The missing bell-ringer");
    // The result is also what the transcript renders, so it must parse back.
    expect(parseAskResult(String(result))?.answer).toBe("The missing bell-ringer");
  });

  test("a question or an answer of several lines reads back whole", () => {
    const answer = { question: "Which way?\n\n1. The mill\n2. The abbey", answers: ["The mill,\nat night"] };
    expect(parseAskResult(formatAskResult(answer))).toEqual({ question: answer.question, answer: "The mill,\nat night" });
  });

  test("joins multiple answers", async () => {
    const result = await askTool(stubAskChannel(["Rain", "Fog"])).execute({
      question: "Which omens?",
      options: [{ label: "Rain" }, { label: "Fog" }],
      multiple: true,
    });
    expect(result).toBe("Asked: Which omens?\nAnswer: Rain, Fog");
  });

  test("a dismissed question is a normal result, not an error", async () => {
    const result = await askTool(stubAskChannel(null)).execute({
      question: "Which?",
      options: [{ label: "A" }],
    });
    expect(result).toBe(ASK_DECLINED);
  });

  test("accepts plain-string options, dedupes, and caps at nine", async () => {
    // Models ignore the object schema often enough that strings must work.
    const channel = stubAskChannel(["A"]);
    await askTool(channel).execute({
      question: "Which?",
      options: ["A", "A", "  ", "B", ...Array.from({ length: 12 }, (_, i) => `Opt ${i}`)],
    });
    const labels = channel.asked[0]!.options.map((o) => o.label);
    expect(labels.slice(0, 3)).toEqual(["A", "B", "Opt 0"]);
    expect(labels).toHaveLength(9);
    expect(new Set(labels).size).toBe(9);
  });

  test("drops model-supplied placeholders for the widget's custom row", async () => {
    const channel = stubAskChannel(["A"]);
    await askTool(channel).execute({
      question: "Which?",
      options: [
        "A",
        "Otherworldly patron",
        { label: "Custom", description: "Describe what you want" },
        "Other",
        "Something else…",
        "Type your own answer...",
      ],
    });

    expect(channel.asked[0]?.options).toEqual([{ label: "A" }, { label: "Otherworldly patron" }]);
    expect(channel.asked[0]?.custom).toBe(true);
  });

  test("preserves fallback options when the widget's custom row is disabled", async () => {
    const channel = stubAskChannel(["Other"]);
    await askTool(channel).execute({
      question: "Which?",
      options: ["A", "Other"],
      custom: false,
    });

    expect(channel.asked[0]?.options).toEqual([{ label: "A" }, { label: "Other" }]);
    expect(channel.asked[0]?.custom).toBe(false);
  });

  test("coerces string booleans, which models emit for flags", async () => {
    const channel = stubAskChannel(["A"]);
    await askTool(channel).execute({
      question: "Which?",
      options: ["A"],
      multiple: "true",
      custom: "false",
    });
    expect(channel.asked[0]?.multiple).toBe(true);
    expect(channel.asked[0]?.custom).toBe(false);
  });

  test("rejects an empty question or missing options without asking", async () => {
    const channel = stubAskChannel(["A"]);
    const tool = askTool(channel);
    expect(await tool.execute({ question: "  ", options: ["A"] })).toBe("(question cannot be empty)");
    expect(await tool.execute({ question: "Which?", options: [] })).toBe("(provide at least one option)");
    expect(await tool.execute({ question: "Which?" })).toBe("(provide at least one option)");
    expect(channel.asked).toEqual([]);
  });
});

describe("bench agent", () => {
  test("can only read sources: it never asks, saves, or touches a campaign", () => {
    expect(grantedNames("bench")).toEqual(["list_sources", "search_sources", "read_source_pages"]);
  });
});

describe("tool registry", () => {
  test("every spec's name matches its registry key and definition", () => {
    for (const [key, spec] of Object.entries(registry)) {
      expect(spec.name).toBe(key);
      expect(spec.definition.function.name).toBe(key);
    }
  });

  test("toolLabel and toolPastLabel fall back to the raw name for unknown tools", () => {
    expect(toolLabel("list_sessions")).toBe(registry.list_sessions.label);
    expect(toolLabel("not_a_tool")).toBe("not_a_tool");
    expect(toolPastLabel("list_sessions")).toBe(registry.list_sessions.pastLabel);
    expect(toolPastLabel("not_a_tool")).toBe("not_a_tool");
  });

  test("campaign tools decline a context with no campaign", () => {
    // The property the Drafting Table depends on: resolving is safe, not fatal.
    expect(resolveTools(Object.keys(registry) as ToolName[], {})).toEqual([]);
  });
});

describe("agent gateway", () => {
  test("planning cannot append to the campaign summary", () => {
    expect(grantedNames("planning")).not.toContain("append_campaign_summary");
  });

  test("report can append to the campaign summary", () => {
    expect(grantedNames("report")).toContain("append_campaign_summary");
  });

  test("oneshot resolves directory tools and binds read/write when active state is available", () => {
    // The workspace carries the source library too, so its tools come along with the one-shots store.
    const sourceTools = ["list_sources", "search_sources", "read_source_pages"];
    expect(toolsFor("oneshot", { workspace }).map((t) => t.definition.function.name)).toEqual([
      "save_session",
      "list_oneshots",
      ...sourceTools,
    ]);
    expect(
      toolsFor("oneshot", { workspace, activeOneshot: { current: null }, renderMarkdown: bunMarkdown }).map(
        (t) => t.definition.function.name,
      ),
    ).toEqual(["save_session", "list_oneshots", "read_oneshot", "update_oneshot", "draw_map", "export_pdf", ...sourceTools]);
    // Declines without a workspace — plain streaming remains the fallback.
    expect(toolsFor("oneshot", {})).toEqual([]);
    expect(toolsFor("oneshot", { campaign })).toEqual([]);
  });
});

// Prompt assembly (core + context + user instructions) lives in tests/context.test.ts.
