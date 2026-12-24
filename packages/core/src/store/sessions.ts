import { baseName, dirName, joinPath, type ScribeFs } from "../platform/fs.ts";
import { log } from "../platform/logger.ts";
import { chatLogPath, type ChatLogMode } from "./chat-log.ts";
import { freeName, markdownNames, moveToTrash, readMarkdownFiles } from "./files.ts";
import { parseFrontmatter, serializeFrontmatter, updateFrontmatterFile } from "./frontmatter.ts";
import { slugify, today } from "./naming.ts";
import { assertCampaignUpdatable, updateCampaignMeta, type Campaign } from "./campaigns.ts";

export type SessionStatus = "planning" | "ready" | "played";

export interface Session {
  number: number;
  title: string;
  status: SessionStatus;
  created: string;
  /** The session file, a logical path in the campaigns store (runtime only, not persisted). */
  path: string;
}

const SESSIONS_DIR = "sessions";
const TRASH_DIR = ".scribe/trash";
const LOG_MODES: readonly ChatLogMode[] = ["plan", "report"];
const VALID_STATUSES: readonly SessionStatus[] = ["planning", "ready", "played"];

function sessionFromMarkdown(path: string, content: string): Session {
  const { data } = parseFrontmatter(content);
  const status = VALID_STATUSES.includes(data["status"] as SessionStatus)
    ? (data["status"] as SessionStatus)
    : "planning";
  return {
    // Session numbering starts at 1 even with malformed frontmatter.
    number: Math.max(1, Number.parseInt(data["number"] ?? "1", 10) || 1),
    title: data["title"] ?? baseName(path, ".md"),
    status,
    created: data["created"] ?? "",
    path,
  };
}

/** Writes nothing when the campaign is gone, or when its `campaign.md` couldn't take the `nextSession` bump. */
export async function createSession(fs: ScribeFs, campaign: Campaign, title: string): Promise<Session> {
  await assertCampaignUpdatable(fs, campaign);
  const number = campaign.nextSession;
  const sessionsDir = joinPath(campaign.dir, SESSIONS_DIR);
  const fileName = await freeName(fs, sessionsDir, `${String(number).padStart(3, "0")}-${slugify(title)}`, ".md");
  const path = joinPath(sessionsDir, fileName);

  const body = `# ${title}\n\n## Plan\n\n\n## Outcome\n`;
  const markdown = serializeFrontmatter(
    { number: String(number), title, status: "planning", created: today() },
    body,
  );
  await fs.writeText(path, markdown, { expected: null });
  await updateCampaignMeta(fs, campaign, { nextSession: number + 1 });
  campaign.nextSession = number + 1;

  return { number, title, status: "planning", created: today(), path };
}

export async function listSessions(fs: ScribeFs, campaign: Campaign): Promise<Session[]> {
  const files = await readMarkdownFiles(fs, joinPath(campaign.dir, SESSIONS_DIR));
  const sessions = files.map((file) => sessionFromMarkdown(file.path, file.text));
  return sessions.sort((a, b) => a.number - b.number);
}

/**
 * The newest session, or null when there is none. It reads that one file, where
 * `listSessions` reads them all, so it goes by the number the file name starts
 * with; a file that can't be read is an error, not a missing session.
 */
export async function latestSession(fs: ScribeFs, campaign: Campaign): Promise<Session | null> {
  const sessionsDir = joinPath(campaign.dir, SESSIONS_DIR);
  const numberOf = (name: string) => Number.parseInt(name, 10) || 0;
  const [newest] = (await markdownNames(fs, sessionsDir)).sort((a, b) => numberOf(b) - numberOf(a) || (a < b ? 1 : -1));
  if (newest === undefined) return null;
  const path = joinPath(sessionsDir, newest);
  const read = await fs.readText(path);
  if (!read) throw new Error(`${fs.describe(path)} is no longer there.`);
  return sessionFromMarkdown(path, read.text);
}

export async function setSessionStatus(fs: ScribeFs, session: Session, status: SessionStatus): Promise<void> {
  await updateFrontmatterFile(fs, session.path, (data, body) => {
    const patch: Record<string, string> = { status };
    if (status === "ready" && !data["ready"]) patch["ready"] = today();
    if (status === "played" && !data["played"]) patch["played"] = today();
    return { data: { ...data, ...patch }, body };
  });
  session.status = status;
}

export async function readSessionNotes(fs: ScribeFs, session: Session): Promise<string> {
  const read = await fs.readText(session.path);
  if (!read) throw new Error(`${baseName(session.path)} doesn't exist`);
  return parseFrontmatter(read.text).body;
}

export async function writeSessionNotes(fs: ScribeFs, session: Session, body: string): Promise<void> {
  await updateFrontmatterFile(fs, session.path, (data) => ({ data, body }));
}

/**
 * Soft-delete a session with its conversations, into the campaign's trash.
 * The notes go first: they are what makes it a session. A conversation that
 * can't follow (a linked log, a dropped connection) stays in `.scribe/`,
 * where nothing shows it, since a session number is never given out twice.
 * Conversations are stored by number, so one that another session shares (two
 * files hand-edited to the same number) stays with that session.
 */
export async function trashSession(fs: ScribeFs, campaign: Campaign, session: Session): Promise<void> {
  // By listing, not reading: a long file can be a download, which could fail half-way through a delete.
  const isFile = async (path: string) =>
    (await fs.list(dirName(path))).some((entry) => entry.kind === "file" && entry.name === baseName(path));
  if (!(await isFile(session.path))) throw new Error(`${baseName(session.path)} doesn't exist`);
  const trashDir = joinPath(campaign.dir, TRASH_DIR);

  await moveToTrash(fs, session.path, trashDir);
  if ((await listSessions(fs, campaign)).some((other) => other.number === session.number)) return;
  for (const mode of LOG_MODES) {
    try {
      const path = chatLogPath(campaign.dir, session.number, mode);
      if (await isFile(path)) await moveToTrash(fs, path, trashDir);
    } catch (error) {
      log("session.trash-chat-failed", { session: session.number, mode, errorName: error instanceof Error ? error.name : "unknown" });
    }
  }
}
