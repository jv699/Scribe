/**
 * "Download everything": the whole Space as a zip laid out the way the
 * terminal app keeps it on disk. Its `Scribe` folder unzips to `~/Scribe`, so
 * a web user can move to the terminal app, or just keep a copy.
 */
import { errorMessage } from "@scribe/core/format.ts";
import { joinPath, type ScribeFs, type Workspace } from "@scribe/core/platform/fs.ts";
import { localDate } from "@scribe/core/store/naming.ts";
import type { ZipEntry } from "./zip.ts";

/** Where each store goes: the terminal app's default folders. Settings are the web app's own, so they stay outside. */
const FOLDERS = [
  ["campaigns", "Scribe"],
  ["oneshots", "Scribe/One-Shots"],
  ["sources", "Scribe/Sources"],
  ["bench", "Scribe/Bench"],
  ["config", "web-settings"],
] as const satisfies ReadonlyArray<readonly [keyof Workspace, string]>;

/** Folders that sit beside the campaigns on disk; in the Space each has a store of its own. */
const TAKEN = new Set(["one-shots", "sources", "bench"]);

export interface Export {
  entries: ZipEntry[];
  /** How many files are in it (folders not counted). */
  files: number;
  /** Files that couldn't be read, as "path: why". The rest are still in the export. */
  failed: string[];
}

export function exportFileName(now: Date): string {
  return `scribe-${localDate(now)}.zip`;
}

/** Read every file of every store. One unreadable file doesn't cost the user the others. */
export async function exportWorkspace(workspace: Workspace): Promise<Export> {
  const result: Export = { entries: [], files: 0, failed: [] };

  async function walk(fs: ScribeFs, dir: string, target: string): Promise<void> {
    const listed = (await fs.list(dir)).sort((a, b) => (a.name < b.name ? -1 : 1));
    const names = new Set(listed.map((entry) => entry.name.toLowerCase()));
    for (const entry of listed) {
      const path = joinPath(dir, entry.name);
      if (entry.kind === "dir") {
        let name = entry.name;
        // A campaign called "Sources" would land inside the Sources folder. Its
        // name is in campaign.md, so its folder can be called something else.
        if (target === "Scribe" && TAKEN.has(name.toLowerCase())) {
          do name += " campaign";
          while (names.has(name.toLowerCase()));
        }
        // Folders get entries of their own, so an empty one survives.
        result.entries.push({ path: `${target}/${name}/`, bytes: new Uint8Array(), modified: new Date() });
        await walk(fs, path, `${target}/${name}`);
      } else if (entry.kind === "file") {
        try {
          const bytes = await fs.readBytes(path);
          if (!bytes) continue; // Deleted while the export ran.
          const written = new Date(entry.modified ?? "");
          result.entries.push({
            path: `${target}/${entry.name}`,
            bytes,
            modified: Number.isNaN(written.getTime()) ? new Date() : written,
          });
          result.files++;
        } catch (error) {
          result.failed.push(`${fs.describe(path)}: ${errorMessage(error)}`);
        }
      }
    }
  }

  for (const [store, folder] of FOLDERS) await walk(workspace[store], "", folder);
  return result;
}
