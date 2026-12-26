import type { CutOff } from "./finish.ts";

export type ChatRole = "system" | "user" | "assistant" | "tool";

/**
 * How long a reasoning model thinks before it answers. Only the three levels
 * every provider that takes effort agrees on; no effort means the provider's
 * own default, and nothing is sent.
 */
export const REASONING_EFFORTS = ["low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (REASONING_EFFORTS as readonly unknown[]).includes(value);
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Assistant messages that made tool calls must carry them for the next turn. */
  tool_calls?: ToolCall[];
  /** Present on role "tool" messages, linking the result to its call. */
  tool_call_id?: string;
  /**
   * The model's reasoning before an assistant reply, when the provider
   * streamed it. Shown and logged, but never sent back: providers disagree on
   * whether (and under which name) they accept it.
   */
  reasoning?: string;
  /** An assistant reply that stopped before its end, and why. Shown and logged, never sent. */
  cutOff?: CutOff;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    /** JSON Schema for the arguments. */
    parameters: Record<string, unknown>;
  };
}

export interface ChatOptions {
  tools?: ToolDefinition[];
  /** Aborting cancels the request, including a stream already under way. */
  signal?: AbortSignal;
  /** Sent in the provider's own field; omitted, the provider decides. */
  reasoningEffort?: ReasoningEffort;
}

export interface ToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  arguments?: string;
}

export interface UsageInfo {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type ChatEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call"; toolCall: ToolCallDelta }
  | { type: "usage"; usage: UsageInfo }
  /** Why the reply ended, in the provider's own word ("stop", "length"…). Not every provider says. */
  | { type: "finish"; reason: string };

/** Per-token prices in US dollars. */
export interface ModelPricing {
  promptPerToken?: number;
  completionPerToken?: number;
}

/**
 * Model metadata from a provider's `GET /models` listing. Only `id` is
 * guaranteed by the OpenAI schema — the rest are populated opportunistically
 * when a provider includes them (OpenRouter does; OpenAI/Ollama/LM Studio
 * generally don't).
 */
export interface ModelInfo {
  id: string;
  name?: string;
  contextLength?: number;
  pricing?: ModelPricing;
}

export interface ChatProvider {
  streamChat(messages: ChatMessage[], options?: ChatOptions): AsyncIterable<ChatEvent>;
}
