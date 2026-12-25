import { baseName, dirName, joinPath, UnsafePathError, type ScribeFs } from "../platform/fs.ts";
import type { ChatMessage } from "../provider/types.ts";
import { assertCampaignFolder } from "./campaigns.ts";

export type ChatLogMode = "plan" | "report";

/** The log's logical path in the campaigns store. */
export function chatLogPath(campaignDir: string, sessionNumber: number, mode: ChatLogMode): string {
  return joinPath(campaignDir, ".scribe", `${mode}-session-${String(sessionNumber).padStart(3, "0")}.jsonl`);
}

/**
 * Ignores corrupt lines. Reads through a link at the log's name (a log kept
 * elsewhere and linked in), as the store always has; `saveChatLog` refuses
 * to replace one.
 *
 * Empty when there is no log, or something there that Scribe won't open (which
 * `saveChatLog` won't replace either). Any other failure throws: shown as an
 * empty conversation, it would be replaced by the next message.
 */
export async function loadChatLog(
  fs: ScribeFs,
  campaignDir: string,
  sessionNumber: number,
  mode: ChatLogMode,
): Promise<ChatMessage[]> {
  let raw: string;
  try {
    const read = await fs.readText(chatLogPath(campaignDir, sessionNumber, mode), { followLink: true });
    if (!read) return [];
    raw = read.text;
  } catch (error) {
    if (error instanceof UnsafePathError) return [];
    throw error;
  }
  const messages: ChatMessage[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      messages.push(JSON.parse(line) as ChatMessage);
    } catch {
      // Preserve the rest of a partially corrupt log.
    }
  }
  return messages;
}

/**
 * Replaces the log with `messages`. Throws, writing nothing, when the
 * campaign folder is gone (a save never brings a deleted campaign back) or
 * when something other than a regular file is at the log's name — a link
 * above all, which `loadChatLog` read through: replacing it would cut the
 * history it points to down to this conversation. The write is checked
 * against what was just read (that version, or an exclusive create when
 * there was nothing), so a link put there meanwhile is refused too rather
 * than replaced.
 */
export async function saveChatLog(
  fs: ScribeFs,
  campaignDir: string,
  sessionNumber: number,
  mode: ChatLogMode,
  messages: ChatMessage[],
): Promise<void> {
  const path = chatLogPath(campaignDir, sessionNumber, mode);
  await assertCampaignFolder(fs, { dir: campaignDir });
  const entry = (await fs.list(dirName(path))).find((candidate) => candidate.name === baseName(path));
  if (entry && entry.kind !== "file") {
    throw new Error(
      `${fs.describe(path)} is a link or isn't a regular file, so Scribe won't replace it. ` +
        "Move it aside, or copy what it points to into its place, to keep saving this conversation.",
    );
  }
  const current = await fs.readText(path);
  const raw = messages.map((m) => JSON.stringify(m)).join("\n");
  await fs.writeText(path, raw + (raw ? "\n" : ""), { expected: current ? current.version : null });
}

export async function clearChatLog(
  fs: ScribeFs,
  campaignDir: string,
  sessionNumber: number,
  mode: ChatLogMode,
): Promise<void> {
  await fs.remove(chatLogPath(campaignDir, sessionNumber, mode));
}
