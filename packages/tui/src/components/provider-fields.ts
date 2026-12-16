/**
 * The pieces of a provider form (base URL, key variable, model, verdict) that
 * Settings and ScribeBench's model entries both show, so the two forms suggest
 * the same providers, refuse the same fields, and word a check the same way.
 * Each screen still owns its own layout, focus, and status line.
 */
import type { InputRenderable, RenderContext, TextRenderable } from "@opentui/core";
import { keyVarProblem, looksLikeApiKey, type CheckState } from "@scribe/core/provider/check.ts";
import { DEFAULT_BASE_URL } from "@scribe/core/provider/openai.ts";
import { PROVIDER_PRESETS } from "@scribe/core/provider/presets.ts";
import { theme } from "../theme.ts";
import { makeCombobox, type Combobox } from "./combobox.ts";

/** The base URL field: free-form, suggesting the built-in providers by name or URL. */
export function makeBaseUrlCombobox(
  ctx: RenderContext,
  options: { value: string; onChange: () => void; roomBelow?: () => number },
): Combobox {
  return makeCombobox(ctx, {
    value: options.value,
    ...(options.roomBelow ? { roomBelow: options.roomBelow } : {}),
    placeholder: DEFAULT_BASE_URL,
    maxRows: PROVIDER_PRESETS.length,
    loadItems: () =>
      PROVIDER_PRESETS.map((preset) => ({ value: preset.baseUrl, label: preset.name, description: preset.baseUrl })),
    onChange: options.onChange,
  });
}

/**
 * Why the key-variable field can't be used as it stands, or null. A pasted key
 * is taken off the screen before the answer comes back: it is never kept, and
 * would only be refused again. A bad name stays to be fixed.
 */
export function refuseKeyVar(input: InputRenderable): string | null {
  const name = input.value.trim();
  const problem = keyVarProblem(name);
  if (problem && looksLikeApiKey(name)) input.value = "";
  return problem;
}

const VERDICTS: Record<CheckState, { content: string; fg: string }> = {
  unchecked: { content: "", fg: theme.textMuted },
  checking: { content: "checking…", fg: theme.textMuted },
  ready: { content: "✓ connected", fg: theme.success },
  failed: { content: "✗ failed", fg: theme.danger },
};

/** Show a connection check's verdict beside the model it is about. */
export function showVerdict(mark: TextRenderable, state: CheckState): void {
  if (mark.isDestroyed) return;
  mark.content = VERDICTS[state].content;
  mark.fg = VERDICTS[state].fg;
}
