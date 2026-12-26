/**
 * The settings every host has, and the pure helpers around them. Where they
 * are kept, and any a host adds of its own, are the host's business: the
 * terminal app's config file and folders are in
 * `packages/tui/src/platform/settings-file.ts`.
 */
import { isReasoningEffort, type ReasoningEffort } from "../provider/types.ts";

export interface Settings {
  baseUrl?: string;
  model?: string;
  /** Name of the env var holding the API key — never the key itself. */
  apiKeyEnv?: string;
  /**
   * Sent with every chat request; unset sends nothing and leaves it to the
   * provider. Changed with /effort in a chat rather than on the Settings screen.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * Name of the env var holding a Behind the Name key, for real-world names.
   * Unset means DEFAULT_NAMES_KEY_ENV; an unset variable means offline names.
   */
  namesApiKeyEnv?: string;
  /**
   * Advanced, config-file only: path to a file replacing the built-in campaign
   * core prompt. Campaign context and the user's instructions still apply.
   */
  systemPromptOverride?: string;
  /** Advanced, config-file only: same, for the one-shot core prompt. */
  oneshotPromptOverride?: string;
  /** Show the model's reasoning in campaign session chats. Unset means shown. */
  showThinkingCampaign?: boolean;
  /** Same, in the Drafting Table. */
  showThinkingOneshot?: boolean;
  /** Same, in ScribeBench run transcripts. */
  showThinkingBench?: boolean;
}

/** The parts of the app with their own "show thinking" setting. */
export type ThinkingMode = "campaign" | "oneshot" | "bench";

export const THINKING_SETTINGS = {
  campaign: "showThinkingCampaign",
  oneshot: "showThinkingOneshot",
  bench: "showThinkingBench",
} as const satisfies Record<ThinkingMode, keyof Settings>;

/** Whether `mode` shows the model's reasoning; on unless turned off. */
export function showsThinking(settings: Settings, mode: ThinkingMode): boolean {
  return settings[THINKING_SETTINGS[mode]] ?? true;
}

/** `settings` with `mode`'s thinking setting changed. */
export function withThinking<S extends Settings>(settings: S, mode: ThinkingMode, show: boolean): S {
  return { ...settings, [THINKING_SETTINGS[mode]]: show };
}

const STRING_SETTINGS = [
  "baseUrl",
  "model",
  "apiKeyEnv",
  "namesApiKeyEnv",
  "systemPromptOverride",
  "oneshotPromptOverride",
] as const satisfies readonly (keyof Settings)[];

/** A setting's text; a blank one, or anything but text, is unset. */
export function textSetting(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Accept only well-typed values from a hand-edited config; the rest are unset. */
export function settingsFromConfig(raw: Record<string, unknown>): Settings {
  const settings: Settings = {};
  for (const key of STRING_SETTINGS) {
    const text = textSetting(raw[key]);
    if (text !== undefined) settings[key] = text;
  }
  // Anything but a known level (a typo, a level from another tool) means unset, not an error.
  if (isReasoningEffort(raw["reasoningEffort"])) settings.reasoningEffort = raw["reasoningEffort"];
  for (const key of Object.values(THINKING_SETTINGS)) {
    const candidate = raw[key];
    if (typeof candidate === "boolean") settings[key] = candidate;
  }
  return settings;
}

/** The config's object, or null when the text isn't a JSON object. */
export function parseConfigObject(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}
