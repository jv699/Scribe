import { errorMessage } from "../format.ts";
import { isScribePlanPdf } from "../pdf.ts";
import { UnsafePathError, baseName, dirName, joinPath, type ScribeFs } from "../platform/fs.ts";
import { parseFrontmatter, serializeFrontmatter, updateFrontmatterFile } from "./frontmatter.ts";
import { createUniqueMarkdown, slugify, today, uniqueName } from "./naming.ts";

/**
 * A plan's full-page map lives beside it as `<slug>.map.md`, marked by a
 * `plan: <slug>` frontmatter field. The marker, not the name, is what makes it
 * a map: the user owns this folder, so a `.map.md` file they wrote is still a
 * plan to list and never a map to overwrite.
 */
export const ONESHOT_MAP_SUFFIX = ".map.md";

function isOneshotMap(fileName: string, data: Record<string, string>): boolean {
  return fileName.endsWith(ONESHOT_MAP_SUFFIX) && data["plan"] === fileName.slice(0, -ONESHOT_MAP_SUFFIX.length);
}

const TRASH_DIR = ".scribe/trash";

export interface OneshotInput {
  title: string;
  system?: string;
  content: string;
}

export interface SavedOneshot {
  /** File name without `.md`; the stable identity exposed to the agent. */
  slug: string;
  displayName: string;
  /** Logical path in the one-shots store, resolved by the store rather than model input. */
  path: string;
  data: Record<string, string>;
  body: string;
}

export function unslugOneshot(fileName: string): string {
  const words = fileName
    .replace(/\.md$/i, "")
    .replace(/-+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return words.replace(/(^|\s)\S/g, (match) => match.toUpperCase());
}

export async function listOneshots(fs: ScribeFs): Promise<SavedOneshot[]> {
  let entries;
  try {
    entries = await fs.list("");
  } catch {
    return [];
  }

  const oneshots: SavedOneshot[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file" || !entry.name.endsWith(".md")) continue;
    const path = entry.name;

    try {
      // The read checks the entry again: the listing can be stale.
      const read = await fs.readText(path);
      if (!read) continue;
      const { data, body } = parseFrontmatter(read.text);
      if (isOneshotMap(entry.name, data)) continue;
      oneshots.push({
        slug: entry.name.slice(0, -3),
        displayName: unslugOneshot(entry.name),
        path,
        data,
        body,
      });
    } catch {
      // Keep readable documents when one entry fails.
    }
  }
  return oneshots.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.slug.localeCompare(b.slug));
}

/**
 * Resolve an exact slug or display name from the scanned library. Ambiguous
 * display names fail closed, and model input is never joined into a path.
 */
export async function findOneshot(fs: ScribeFs, identity: string): Promise<SavedOneshot | null> {
  const needle = identity.trim().toLowerCase();
  if (needle === "") return null;
  const oneshots = await listOneshots(fs);
  const slugMatches = oneshots.filter((oneshot) => oneshot.slug.toLowerCase() === needle);
  if (slugMatches.length !== 0) return slugMatches.length === 1 ? slugMatches[0]! : null;
  const displayMatches = oneshots.filter((oneshot) => oneshot.displayName.toLowerCase() === needle);
  return displayMatches.length === 1 ? displayMatches[0]! : null;
}

export async function writeOneshot(fs: ScribeFs, saved: SavedOneshot, body: string): Promise<SavedOneshot> {
  const next = await updateFrontmatterFile(fs, saved.path, (data) => ({ data, body }));
  return { ...saved, data: next.data, body: next.body };
}

/** A file kept beside the plan under its slug: `<slug>.map.md`, `<slug>.pdf`. */
function besidePlan(saved: SavedOneshot, suffix: string): string {
  return joinPath(dirName(saved.path), `${saved.slug}${suffix}`);
}

/**
 * The plan must still be there before a file is written beside it: a map or
 * PDF of a plan deleted meanwhile would be an orphan, and the write would
 * create the one-shots folder again if that went too.
 */
async function assertPlanExists(fs: ScribeFs, saved: SavedOneshot): Promise<void> {
  if (!(await fs.readText(saved.path))) throw new Error(`${baseName(saved.path)} is no longer in the one-shots folder`);
}

/**
 * What is at `path` before a write replaces it: its text, null when nothing
 * is there, or "" when it isn't a regular file (a symlink, a folder) — which
 * is never ours to replace. Any other failure to read it (permissions, I/O)
 * throws with the real cause instead of passing for someone else's file.
 */
async function readExisting(fs: ScribeFs, path: string): Promise<string | null> {
  try {
    return (await fs.readText(path))?.text ?? null;
  } catch (error) {
    if (error instanceof UnsafePathError) return "";
    const code = (error as { code?: unknown } | null)?.code;
    throw new Error(`couldn't read the existing ${baseName(path)} to check it (${typeof code === "string" ? code : errorMessage(error)})`);
  }
}

/**
 * Write (or redraw) the plan's map file; `map` is the rendered page, fenced
 * here. Refuses to replace a file at that name that isn't this plan's map.
 * Returns the map file's logical path.
 */
export async function writeOneshotMap(fs: ScribeFs, saved: SavedOneshot, title: string, map: string): Promise<string> {
  const path = besidePlan(saved, ONESHOT_MAP_SUFFIX);
  const existing = await readExisting(fs, path);
  if (existing !== null && !isOneshotMap(baseName(path), parseFrontmatter(existing).data)) {
    throw new Error(`${baseName(path)} already exists and isn't this plan's map; rename or move it to draw one`);
  }
  const content = serializeFrontmatter({ title, plan: saved.slug, updated: today() }, `\`\`\`text\n${map}\n\`\`\`\n`);
  await assertPlanExists(fs, saved);
  await fs.writeText(path, content);
  return path;
}

/**
 * The plan's map page, if `<slug>.map.md` is this plan's map (by its `plan:`
 * marker): the fenced text `writeOneshotMap` wrote, or null.
 */
export async function readOneshotMap(fs: ScribeFs, saved: SavedOneshot): Promise<string | null> {
  const path = besidePlan(saved, ONESHOT_MAP_SUFFIX);
  let content: string;
  try {
    const read = await fs.readText(path);
    if (!read) return null;
    content = read.text;
  } catch {
    return null;
  }
  const { data, body } = parseFrontmatter(content);
  if (!isOneshotMap(baseName(path), data)) return null;
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```/m.exec(body);
  return fenced ? fenced[1]! : null;
}

/**
 * A plan's printable copy lives beside it as `<slug>.pdf`. Like the map, it
 * is only ever replaced when it is Scribe's own printout of this plan (by the
 * marker `renderPlanPdf` records from `slug`): a PDF the user put there under
 * that name is refused rather than overwritten.
 */
export async function writeOneshotPdf(fs: ScribeFs, saved: SavedOneshot, bytes: Uint8Array): Promise<string> {
  const path = besidePlan(saved, ".pdf");
  const existing = await readExisting(fs, path);
  if (existing !== null && !isScribePlanPdf(existing, saved.slug)) {
    throw new Error(`${baseName(path)} already exists and wasn't made by Scribe; rename or move it to export a PDF`);
  }
  await assertPlanExists(fs, saved);
  await fs.writeBytes(path, bytes);
  return path;
}

/**
 * Soft-delete a plan, with the map and PDF Scribe made of it: left behind, a
 * map would show up on the next plan saved under the same name. Each deletion
 * gets a folder of its own, `.scribe/trash/<slug>/` (or `-2`, `-3`…), so the
 * files keep their names and moving them back restores the plan, map included.
 * Files at those names that aren't Scribe's stay where they are. The plan goes
 * last, so a failure part-way leaves it listed and the deletion can be retried.
 */
export async function trashOneshot(fs: ScribeFs, saved: SavedOneshot): Promise<void> {
  await assertPlanExists(fs, saved);
  const moving: string[] = [];
  const mapPath = besidePlan(saved, ONESHOT_MAP_SUFFIX);
  const map = await readExisting(fs, mapPath);
  if (map !== null && isOneshotMap(baseName(mapPath), parseFrontmatter(map).data)) moving.push(mapPath);
  const pdfPath = besidePlan(saved, ".pdf");
  const pdf = await readExisting(fs, pdfPath);
  if (pdf !== null && isScribePlanPdf(pdf, saved.slug)) moving.push(pdfPath);
  moving.push(saved.path);

  const trashed = (await fs.list(TRASH_DIR)).map((entry) => entry.name);
  const folder = joinPath(TRASH_DIR, uniqueName(saved.slug, trashed, { separator: "-" }));
  for (const path of moving) await fs.move(path, joinPath(folder, baseName(path)));
}

/** Save a new plan as `<slug>.md` (or `-2`, `-3`…); returns its logical path. */
export async function saveOneshot(fs: ScribeFs, input: OneshotInput): Promise<string> {
  const slug = slugify(input.title) || "oneshot";
  const data: Record<string, string> = {
    title: input.title,
    created: today(),
  };
  if (input.system) data["system"] = input.system;
  const content = serializeFrontmatter(data, input.content);

  // Exclusive creation handles concurrent saves and refuses symlink targets.
  return createUniqueMarkdown(fs, "", slug, content);
}
