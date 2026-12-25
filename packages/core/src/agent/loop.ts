import type {
  ChatMessage,
  ChatProvider,
  ReasoningEffort,
  ToolCall,
  ToolDefinition,
  UsageInfo,
} from "../provider/types.ts";
import { errorMessage } from "../format.ts";
import { cutOffFrom, EmptyReplyError, type CutOff } from "../provider/finish.ts";
import { log, logContent, since } from "../platform/logger.ts";

export interface AgentTool {
  definition: ToolDefinition;
  /** What the model is told. A tool that couldn't do what it was asked because something went wrong throws instead. */
  execute: (args: Record<string, unknown>) => string | Promise<string>;
  /**
   * Blocks on user input. Turns using only these tools skip the model runaway
   * budget but still count toward HARD_MAX_ITERATIONS.
   */
  userDriven?: boolean;
}

export interface AgentOptions {
  provider: ChatProvider;
  systemPrompt?: string;
  tools: AgentTool[];
  onText?: (delta: string) => void;
  /** The model's reasoning as it streams, before (or between) its text. */
  onReasoning?: (delta: string) => void;
  /**
   * Each piece of a tool call as the model writes it, which for a whole plan
   * takes a while and streams nothing else. `onTool` follows once it runs.
   */
  onToolCallDelta?: () => void;
  onTool?: (name: string) => void;
  /**
   * Paired with every `onTool`, including unknown or failed tools. Tools run
   * serially, so no name is needed.
   */
  onToolEnd?: (outcome: ToolOutcome) => void;
  onUsage?: (usage: UsageInfo) => void;
  /**
   * Receives each live message object as it joins the conversation. Assistant
   * messages arrive empty before streaming and are mutated in place; the same
   * objects are returned in `AgentResult.messages`.
   */
  onMessage?: (message: ChatMessage) => void;
  maxIterations?: number;
  /** Aborting rejects the run: the request in flight is cancelled and no further turn or tool starts. */
  signal?: AbortSignal;
  /** Sent with every request of the run; omitted, the provider decides. */
  reasoningEffort?: ReasoningEffort;
}

export interface ToolOutcome {
  /** The tool threw, there is no such tool, or its call never arrived whole. */
  failed: boolean;
}

export interface AgentResult {
  messages: ChatMessage[];
  answer: string;
  /** Set when the answer stops before its end. */
  cutOff?: CutOff;
}

const DEFAULT_MAX_ITERATIONS = 20;

/** The run spent its model-driven turn budget (or the hard ceiling) without settling on an answer. */
export class AgentLimitError extends Error {
  constructor(readonly maxIterations: number) {
    super(`Agent exceeded ${maxIterations} tool iterations`);
    this.name = "AgentLimitError";
  }
}

/** Absolute ceiling on all turns, including user-driven ones. */
const HARD_MAX_ITERATIONS = 100;

export async function runAgent(
  options: AgentOptions,
  initialMessages: ChatMessage[],
): Promise<AgentResult> {
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const toolDefs = options.tools.map((t) => t.definition);
  const messages: ChatMessage[] =
    options.systemPrompt && options.systemPrompt.trim() !== ""
      ? [{ role: "system", content: options.systemPrompt }, ...initialMessages]
      : [...initialMessages];

  // Two budgets: `spent` tracks model-driven iterations (the runaway guard),
  // `turns` bounds the loop overall. See AgentTool.userDriven.
  let spent = 0;
  for (let turns = 0; spent < maxIterations && turns < HARD_MAX_ITERATIONS; turns++) {
    // Announced before the request so a UI has somewhere to stream into, but
    // deliberately not in `messages` yet: an empty assistant turn must not be
    // sent to the provider. It is filled in and pushed once the stream ends.
    options.signal?.throwIfAborted();
    const assistant: ChatMessage = { role: "assistant", content: "" };
    options.onMessage?.(assistant);

    const turnStarted = performance.now();
    const { content, reasoning, toolCalls, usage, finish } = await streamTurn(options, messages, toolDefs);
    log("agent.turn", {
      turn: turns + 1,
      ms: since(turnStarted),
      replyChars: content.length,
      reasoningChars: reasoning.length,
      toolCalls: toolCalls.map((call) => call.function.name),
      ...(finish ? { finish } : {}),
      ...(usage ? { usage } : {}),
    });
    const cutOff = cutOffFrom(finish);
    if (toolCalls.length === 0 && content.trim() === "") throw new EmptyReplyError(cutOff, turns > 0);
    // Assign because a mirroring caller may already hold the streamed content.
    assistant.content = content;
    if (reasoning !== "") assistant.reasoning = reasoning;
    if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
    messages.push(assistant);

    if (toolCalls.length === 0) {
      if (cutOff) assistant.cutOff = cutOff;
      return { messages, answer: content, ...(cutOff ? { cutOff } : {}) };
    }

    let userDrivenOnly = true;
    for (const call of toolCalls) {
      const tool = options.tools.find((t) => t.definition.function.name === call.function.name);
      // An unknown tool is a model mistake, so it counts against the budget.
      if (!tool?.userDriven) userDrivenOnly = false;
      options.signal?.throwIfAborted();
      options.onTool?.(call.function.name);
      const toolStarted = performance.now();
      // Only the last call can be the one the reply stopped in.
      const { result, failed } =
        cutOff && call === toolCalls.at(-1) && !hasWholeArguments(call)
          ? { result: CALL_CUT_OFF, failed: true }
          : await runTool(tool, call);
      options.onToolEnd?.({ failed });
      logTool(call, result, since(toolStarted), failed);
      const toolMessage: ChatMessage = { role: "tool", tool_call_id: call.id, content: result };
      messages.push(toolMessage);
      options.onMessage?.(toolMessage);
    }
    if (!userDrivenOnly) spent++;
  }

  log("agent.limit", { maxIterations });
  throw new AgentLimitError(maxIterations);
}

/**
 * One line per tool call. By default only what can't hold campaign text: the
 * tool, its argument names, sizes, and whether it failed. Verbose logging adds
 * the shortened arguments and result, which is where a failure's text is.
 */
function logTool(call: ToolCall, result: string, ms: number, failed: boolean): void {
  let argNames: string[] = [];
  try {
    argNames = Object.keys(parseArguments(call));
  } catch {
    argNames = ["(unparseable)"];
  }
  log("agent.tool", {
    tool: call.function.name,
    ms,
    args: argNames,
    argsChars: call.function.arguments.length,
    resultChars: result.length,
    failed,
    // A tool error can quote the model's arguments (a JSON parse error), so even it is content.
    ...(logContent() ? { arguments: call.function.arguments, result } : {}),
  });
}

interface Accum {
  id: string;
  name: string;
  args: string;
}

async function streamTurn(
  options: AgentOptions,
  messages: ChatMessage[],
  tools: ToolDefinition[],
): Promise<{ content: string; reasoning: string; toolCalls: ToolCall[]; usage?: UsageInfo; finish?: string }> {
  let content = "";
  let reasoning = "";
  let usage: UsageInfo | undefined;
  let finish: string | undefined;
  const acc = new Map<number, Accum>();

  for await (const event of options.provider.streamChat(messages, {
    tools,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
  })) {
    if (event.type === "text") {
      content += event.delta;
      options.onText?.(event.delta);
      continue;
    }
    if (event.type === "reasoning") {
      reasoning += event.delta;
      options.onReasoning?.(event.delta);
      continue;
    }
    if (event.type === "usage") {
      usage = event.usage;
      options.onUsage?.(event.usage);
      continue;
    }
    if (event.type === "finish") {
      finish = event.reason;
      continue;
    }
    const delta = event.toolCall;
    const call = acc.get(delta.index) ?? { id: "", name: "", args: "" };
    if (delta.id) call.id = delta.id;
    if (delta.name) call.name = delta.name;
    if (delta.arguments) call.args += delta.arguments;
    acc.set(delta.index, call);
    options.onToolCallDelta?.();
  }

  const toolCalls: ToolCall[] = [...acc.values()]
    .filter((c) => c.name !== "")
    // Some local servers send no id. A made-up one must be unique in the whole
    // conversation, because results are matched to calls by id.
    .map((c) => ({ id: c.id || `call_${crypto.randomUUID()}`, type: "function", function: { name: c.name, arguments: c.args } }));

  return { content, reasoning, toolCalls, ...(usage ? { usage } : {}), ...(finish ? { finish } : {}) };
}

/** A call's arguments; models send nothing, or `null`, for a tool that needs none. Throws on anything but an object. */
function parseArguments(call: ToolCall): Record<string, unknown> {
  const text = call.function.arguments.trim();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  if (parsed === null) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the arguments must be a JSON object");
  return parsed as Record<string, unknown>;
}

/** Whether a call's arguments arrived to the end; none at all can't be told from ones that never began. */
function hasWholeArguments(call: ToolCall): boolean {
  try {
    return Object.keys(parseArguments(call)).length > 0;
  } catch {
    return false;
  }
}

/** The ids of every call to `toolName` in a conversation, for finding that tool's results. */
export function toolCallIds(messages: readonly ChatMessage[], toolName: string): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      if (call.function.name === toolName) ids.add(call.id);
    }
  }
  return ids;
}

/**
 * Drop the trailing assistant message of a turn that failed before producing
 * anything: announced through `onMessage`, never filled in.
 */
export function dropUnfinishedAssistant(messages: ChatMessage[]): void {
  const last = messages[messages.length - 1];
  if (last?.role === "assistant" && last.content.trim() === "" && !last.tool_calls?.length) messages.pop();
}

/** The tool result for a call the model never finished writing. */
export const CALL_CUT_OFF =
  "Not run: your reply was cut off before this call was complete. Send less at once: a shorter text, or the work in smaller steps.";

/** The tool result recorded for a call a stopped turn never ran. */
export const CALL_NOT_RUN = "Not run: the turn was stopped before this call.";

/** The same for a chat that was left while its turn went on, where nobody knows yet. */
export const CALL_UNFINISHED = "No result: the chat was left before this call finished. It may still have run.";

/**
 * Give every call in the trailing assistant message that has no result one
 * that says so (`result`: by default, that it never ran). A run aborted between its tool calls leaves some
 * unanswered, and providers refuse a conversation in which a call has no
 * result, so a resumed chat would fail on its next turn without this.
 */
export function answerUnfinishedCalls(messages: ChatMessage[], result = CALL_NOT_RUN): void {
  let index = messages.length - 1;
  while (index >= 0 && messages[index]!.role === "tool") index--;
  const calls = messages[index]?.role === "assistant" ? (messages[index]!.tool_calls ?? []) : [];
  const answered = new Set(messages.slice(index + 1).map((message) => message.tool_call_id));
  for (const call of calls) {
    if (!answered.has(call.id)) messages.push({ role: "tool", tool_call_id: call.id, content: result });
  }
}

async function runTool(tool: AgentTool | undefined, call: ToolCall): Promise<ToolOutcome & { result: string }> {
  if (!tool) return { result: `Unknown tool: ${call.function.name}`, failed: true };
  try {
    return { result: String(await tool.execute(parseArguments(call))), failed: false };
  } catch (err) {
    return { result: `Tool error: ${errorMessage(err)}`, failed: true };
  }
}
