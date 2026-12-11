import { joinPath, type ScribeFs } from "../platform/fs.ts";
import type { ChatMessage } from "../provider/types.ts";

export type ChatLogMode = "plan" | "report";

/** The log's logical path in the campaigns store. */
export function chatLogPath(campaignDir: string, sessionNumber: number, mode: ChatLogMode): string {
  return joinPath(campaignDir, ".scribe", `${mode}-session-${String(sessionNumber).padStart(3, "0")}.jsonl`);
}

/** Ignores corrupt lines. */
export async function loadChatLog(
  fs: ScribeFs,
  campaignDir: string,
  sessionNumber: number,
  mode: ChatLogMode,
): Promise<ChatMessage[]> {
  let raw: string;
  try {
    const read = await fs.readText(chatLogPath(campaignDir, sessionNumber, mode));
    if (!read) return [];
    raw = read.text;
  } catch {
    return [];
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

export async function saveChatLog(
  fs: ScribeFs,
  campaignDir: string,
  sessionNumber: number,
  mode: ChatLogMode,
  messages: ChatMessage[],
): Promise<void> {
  const raw = messages.map((m) => JSON.stringify(m)).join("\n");
  await fs.writeText(chatLogPath(campaignDir, sessionNumber, mode), raw + (raw ? "\n" : ""));
}

export async function clearChatLog(
  fs: ScribeFs,
  campaignDir: string,
  sessionNumber: number,
  mode: ChatLogMode,
): Promise<void> {
  await fs.remove(chatLogPath(campaignDir, sessionNumber, mode));
}
