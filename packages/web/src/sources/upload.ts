/**
 * Adding a rulebook on the web: the PDF is read in this browser (the
 * extraction worker) and only its page text goes to the Space, through core's
 * `saveUploadedSource`. The PDF itself never leaves the device.
 */
import { dirName, type ScribeFs } from "@scribe/core/platform/fs.ts";
import { listSources, resolveUploadFolder, saveUploadedSource, type SourceDoc } from "@scribe/core/store/sources.ts";
import type { ExtractPdf } from "./extract.ts";

export type UploadResult =
  /** Saved: new, or `replaced` the text of an earlier upload of a file with this name. */
  | { kind: "saved"; doc: SourceDoc; replaced: boolean }
  /** This very file (same name, system, and contents) is already in the library: nothing was written. */
  | { kind: "unchanged"; doc: SourceDoc };

/** Why a picked file can't be uploaded, or null. */
export function pdfProblem(file: { name: string; type: string; size: number }): string | null {
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return `${file.name} isn't a PDF.`;
  if (file.size === 0) return `${file.name} is empty.`;
  return null;
}

/** The upload of `fileName` already in `folder` (as `resolveUploadFolder` gives it), if any. */
export function earlierUpload(docs: readonly SourceDoc[], folder: string, fileName: string): SourceDoc | undefined {
  return docs.find((doc) => doc.origin === "upload" && doc.sourceName === fileName && dirName(dirName(doc.cachePath)) === folder);
}

export async function uploadSource(
  fs: ScribeFs,
  input: { file: File; system: string },
  deps: {
    extract: ExtractPdf;
    onProgress?: (done: number, total: number) => void;
    signal?: AbortSignal;
    /** Told of the save, which must land even if the page goes. Reading isn't: that stops with the page. */
    land?: <T>(save: Promise<T>) => Promise<T>;
  },
): Promise<UploadResult> {
  const { file, system } = input;
  const problem = pdfProblem(file);
  if (problem) throw new Error(problem);
  const folder = await resolveUploadFolder(fs, system); // Throws for a system name the library can't hold.
  // Known before reading, so the reader can stop at the hash when it is this very file.
  const earlier = earlierUpload(await listSources(fs), folder, file.name);

  const extracted = await deps.extract(file, deps.onProgress ?? (() => {}), deps.signal, earlier?.sha256);
  if (earlier && earlier.sha256 === extracted.sha256) return { kind: "unchanged", doc: earlier };
  if (extracted.pages === null) throw new Error(`Couldn't read ${file.name}.`); // Skipped for a hash we didn't ask about.
  if (extracted.pages.every((page) => page.trim() === "")) {
    throw new Error(`No text found in ${file.name}. It may be scanned page images, which Scribe can't read.`);
  }

  const saving = saveUploadedSource(fs, {
    system: folder,
    fileName: file.name,
    size: extracted.size,
    sha256: extracted.sha256,
    pages: extracted.pages,
  });
  const doc = await (deps.land ? deps.land(saving) : saving);
  return { kind: "saved", doc, replaced: earlier !== undefined };
}
