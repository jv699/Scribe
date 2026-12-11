/**
 * Optional user-authored prompt layers, read from the config store and the
 * workspace's prompt-override reader. These files are never created by Scribe.
 */
import type { ScribeFs, Workspace } from "../platform/fs.ts";

export const INSTRUCTIONS_FILE = "instructions.md";
export const ONESHOT_INSTRUCTIONS_FILE = "oneshot-instructions.md";

async function readOptional(config: ScribeFs, path: string): Promise<string> {
  try {
    return (await config.readText(path))?.text ?? "";
  } catch {
    return "";
  }
}

export async function loadInstructions(config: ScribeFs): Promise<string> {
  return readOptional(config, INSTRUCTIONS_FILE);
}

export async function loadOneshotInstructions(config: ScribeFs): Promise<string> {
  return readOptional(config, ONESHOT_INSTRUCTIONS_FILE);
}

/** Returns `null` for missing, unreadable, or blank overrides. */
export async function loadPromptOverride(workspace: Workspace, ref: string | undefined): Promise<string | null> {
  if (!ref) return null;
  try {
    const text = await workspace.readPromptOverride(ref);
    return text === null || text.trim() === "" ? null : text;
  } catch {
    return null;
  }
}
