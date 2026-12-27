/**
 * What the stores that keep one markdown file per thing (sessions, characters,
 * one-shots) all do with a folder of them: read it, pick a free name in it,
 * and move a file out of it to the trash. Where the trash is, too.
 */
import { baseName, joinPath, type ScribeFs } from "../platform/fs.ts";
import { uniqueName } from "./naming.ts";

/** Where a soft delete puts things: in the campaign they were in, or at the top of the store for a whole campaign or a plan. */
export const TRASH_DIR = ".scribe/trash";

/** Whether `path` is something in a trash: the store's own, or that of a folder at its top (a campaign's). */
export function isTrashed(path: string): boolean {
  const inside = `${TRASH_DIR}/`;
  return path.startsWith(inside) || path.slice(path.indexOf("/") + 1).startsWith(inside);
}

export interface MarkdownFile {
  /** The file's name, `.md` included. */
  name: string;
  /** Logical path in the store. */
  path: string;
  text: string;
  version: string;
}

/** The names of the markdown files in `dir`, in no particular order. Links and folders aren't files. */
export async function markdownNames(fs: ScribeFs, dir: string): Promise<string[]> {
  return (await fs.list(dir)).filter((entry) => entry.kind === "file" && entry.name.endsWith(".md")).map((entry) => entry.name);
}

/**
 * Every markdown file in `dir`, in no particular order. One that can't be read
 * is left out rather than costing the others, and a folder that can't be read
 * is empty.
 */
export async function readMarkdownFiles(fs: ScribeFs, dir: string): Promise<MarkdownFile[]> {
  const files: MarkdownFile[] = [];
  for (const name of await markdownNames(fs, dir).catch(() => [])) {
    const path = joinPath(dir, name);
    // The read checks the file again: the listing can be stale.
    const read = await fs.readText(path).catch(() => null);
    if (read) files.push({ name, path, ...read });
  }
  return files;
}

/** `stem` + `ext`, or `<stem>-2`, `-3`… when something in `dir` has that name. */
export async function freeName(fs: ScribeFs, dir: string, stem: string, ext = ""): Promise<string> {
  const taken = (await fs.list(dir)).map((entry) => entry.name);
  return uniqueName(stem, taken, { ext, separator: "-" });
}

/** Move a file into `trashDir` under its own name, numbered when the trash already has one. */
export async function moveToTrash(fs: ScribeFs, path: string, trashDir: string): Promise<void> {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  await fs.move(path, joinPath(trashDir, await freeName(fs, trashDir, stem, ext)));
}
