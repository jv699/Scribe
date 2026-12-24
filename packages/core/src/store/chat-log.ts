import { baseName, ConflictError, dirName, isConflict, joinPath, UnsafePathError, type ScribeFs } from "../platform/fs.ts";
import type { ChatMessage } from "../provider/types.ts";
import { assertCampaignFolder } from "./campaigns.ts";

export type ChatLogMode = "plan" | "report";

/** The log's logical path in the campaigns store. */
export function chatLogPath(campaignDir: string, sessionNumber: number, mode: ChatLogMode): string {
  return joinPath(campaignDir, ".scribe", `${mode}-session-${String(sessionNumber).padStart(3, "0")}.jsonl`);
}

/** One session's saved conversation, as one chat holds it. */
export interface ChatLog {
  /**
   * Ignores corrupt lines. Reads through a link at the log's name (a log kept
   * elsewhere and linked in), as the store always has; `save` refuses to
   * replace one.
   *
   * Empty when there is no log, or something there that Scribe won't open
   * (which `save` won't replace either). Any other failure throws: shown as an
   * empty conversation, it would be replaced by the next message.
   */
  load(): Promise<ChatMessage[]>;
  /**
   * Replaces the log with `messages`, if it is still what this chat last loaded
   * or saved. A `ConflictError` otherwise, and from then on until `load`:
   * another window, tab or device has written to it, or deleted it.
   *
   * Also throws, writing nothing, when the campaign folder is gone (a save
   * never brings a deleted campaign back) or when something other than a
   * regular file is at the log's name — a link above all, which `load` read
   * through: replacing it would cut the history it points to down to this
   * conversation. Saves land in the order they were asked for.
   */
  save(messages: ChatMessage[]): Promise<void>;
}

/**
 * Make one per open chat: it remembers which version of the log the chat has
 * seen, which is how a change made somewhere else is told from its own.
 */
export function openChatLog(fs: ScribeFs, campaignDir: string, sessionNumber: number, mode: ChatLogMode): ChatLog {
  const path = chatLogPath(campaignDir, sessionNumber, mode);
  /** The version last loaded or saved here; null when there was no log. */
  let version: string | null = null;
  /** What failed saves tried to write since: on the web one can land and only its reply be lost. */
  const unsure = new Set<string>();
  let last: Promise<unknown> = Promise.resolve();

  /** One at a time: a save must know the version the one before it left. */
  function inTurn<T>(task: () => Promise<T>): Promise<T> {
    const run = last.then(task);
    last = run.catch(() => {});
    return run;
  }

  async function write(text: string, expected: string | null): Promise<string> {
    await assertCampaignFolder(fs, { dir: campaignDir });
    const entry = (await fs.list(dirName(path))).find((candidate) => candidate.name === baseName(path));
    if (entry && entry.kind !== "file") {
      throw new Error(
        `${fs.describe(path)} is a link or isn't a regular file, so Scribe won't replace it. ` +
          "Move it aside, or copy what it points to into its place, to keep saving this conversation.",
      );
    }
    try {
      return await fs.writeText(path, text, { expected });
    } catch (error) {
      if (!isConflict(error)) unsure.add(text);
      throw error;
    }
  }

  return {
    load: () =>
      inTurn(async () => {
        let read: { text: string; version: string } | null = null;
        try {
          read = await fs.readText(path, { followLink: true });
        } catch (error) {
          if (!(error instanceof UnsafePathError)) throw error;
        }
        version = read?.version ?? null;
        unsure.clear();
        return parseMessages(read?.text ?? "");
      }),

    save: (messages) => {
      // Now, not in its turn: the chat may have gone on by then.
      const text = messages.map((message) => `${JSON.stringify(message)}\n`).join("");
      return inTurn(async () => {
        for (;;) {
          try {
            version = await write(text, version);
            unsure.clear();
            return;
          } catch (error) {
            if (!isConflict(error)) throw error;
            const now = await fs.readText(path);
            if (!now || now.version === version || !unsure.has(now.text)) {
              throw new ConflictError("it was changed somewhere else (another window, tab or device) since it was opened here");
            }
            // Not someone else's: an earlier save of ours that landed after all. Go on from there.
            version = now.version;
          }
        }
      });
    },
  };
}

function parseMessages(text: string): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      messages.push(JSON.parse(line) as ChatMessage);
    } catch {
      // Preserve the rest of a partially corrupt log.
    }
  }
  return messages;
}

export async function clearChatLog(
  fs: ScribeFs,
  campaignDir: string,
  sessionNumber: number,
  mode: ChatLogMode,
): Promise<void> {
  await fs.remove(chatLogPath(campaignDir, sessionNumber, mode));
}
