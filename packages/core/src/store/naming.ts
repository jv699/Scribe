import { ConflictError, joinPath, type ScribeFs } from "../platform/fs.ts";

export function sanitizeFolderName(name: string): string {
  const cleaned = name
    .replace(/[<>:"\/\\|?*\x00-\x1f]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  // Dot-only names can escape the campaign directory.
  return /^\.*$/.test(cleaned) ? "Campaign" : cleaned;
}

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function today(): string {
  return localDate(new Date());
}

/**
 * `date`'s calendar day where the user is, as `YYYY-MM-DD`. Not
 * `toISOString()`, which is the UTC day: in the evening west of Greenwich
 * (or the morning east of it) that is already tomorrow (or still yesterday).
 */
export function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * What a name comes down to on a disk that ignores letter case and Unicode
 * form (macOS, Windows) or drops trailing dots (Windows): there, two names
 * that come down to the same are one file.
 */
export function nameOnDisk(name: string): string {
  return name.normalize("NFD").toUpperCase().toLowerCase().normalize("NFC").replace(/[. ]+$/, "");
}

/** Keeps `ext` after any collision suffix so the resulting extension remains valid. */
export function uniqueName(
  desired: string,
  existing: readonly string[],
  opts: { ext?: string; separator?: string } = {},
): string {
  const { ext = "", separator = " " } = opts;
  const taken = new Set(existing.map(nameOnDisk));
  if (!taken.has(nameOnDisk(desired + ext))) return desired + ext;
  for (let i = 2; ; i++) {
    const candidate = `${desired}${separator}${i}${ext}`;
    if (!taken.has(nameOnDisk(candidate))) return candidate;
  }
}

/**
 * Create `<stem>.md` in `dir`, or `<stem>-2.md`, `-3`… if taken. Each is an
 * exclusive create, so concurrent writers each get their own name and
 * anything already at a name (a symlink, someone else's file) is left alone.
 * Returns the logical path written, and the file's version.
 */
export async function createUniqueMarkdown(
  fs: ScribeFs,
  dir: string,
  stem: string,
  content: string,
): Promise<{ path: string; version: string }> {
  for (let suffix = 1; ; suffix++) {
    const path = joinPath(dir, suffix === 1 ? `${stem}.md` : `${stem}-${suffix}.md`);
    try {
      return { path, version: await fs.writeText(path, content, { expected: null }) };
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
    }
  }
}
