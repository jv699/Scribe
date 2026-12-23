/**
 * Uploading several PDFs from the Sources page, with no DOM: one file at a
 * time, in the order picked, each with a status the page shows. A file that
 * fails doesn't stop the next; stopping (the signal) ends the file being read
 * and leaves the rest unstarted. Files that are already saved stay saved.
 */
import { errorMessage } from "@scribe/core/format.ts";
import type { ScribeFs } from "@scribe/core/platform/fs.ts";
import { log, since } from "@scribe/core/platform/logger.ts";
import { errorFields } from "../log.ts";
import type { ExtractPdf } from "./extract.ts";
import { pdfProblem, uploadSource } from "./upload.ts";

export type UploadStatus =
  | { kind: "waiting" }
  /** `total` is 0 until the reader knows the page count. */
  | { kind: "reading"; done: number; total: number }
  | { kind: "saving" }
  | { kind: "done"; outcome: "added" | "replaced" | "unchanged" }
  | { kind: "failed"; message: string }
  /** Stopped by the user: while it was being read (`started`), or before its turn came. */
  | { kind: "stopped"; started: boolean };

export interface UploadItem {
  name: string;
  /** The PDF's size in bytes. */
  size: number;
  status: UploadStatus;
}

/** What the page shows for a status. */
export function statusText(status: UploadStatus): string {
  switch (status.kind) {
    case "waiting":
      return "Waiting";
    case "reading":
      return status.total > 0 ? `Reading page ${status.done} of ${status.total}` : "Reading…";
    case "saving":
      return "Saving…";
    case "done":
      if (status.outcome === "added") return "Added";
      if (status.outcome === "replaced") return "Replaced the earlier upload";
      return "Already in your library — nothing changed";
    case "failed":
      return status.message;
    case "stopped":
      return status.started ? "Stopped" : "Not started";
  }
}

/** How the status reads: good news, bad news, or neither. */
export function statusTone(status: UploadStatus): "ok" | "error" | "muted" {
  if (status.kind === "done") return "ok";
  if (status.kind === "failed") return "error";
  return "muted";
}

/** True once nothing more will happen to the file. */
export function isSettled(status: UploadStatus): boolean {
  return status.kind === "done" || status.kind === "failed" || status.kind === "stopped";
}

/** The run's starting list: a file that isn't a usable PDF has failed already, without reading it. */
export function queueItems(files: readonly File[]): UploadItem[] {
  return files.map((file) => {
    const problem = pdfProblem(file);
    return { name: file.name, size: file.size, status: problem ? { kind: "failed", message: problem } : { kind: "waiting" } };
  });
}

export interface RunDeps {
  extract: ExtractPdf;
  signal?: AbortSignal;
  /** Every change, as a new array (items are replaced, never mutated). */
  onChange: (items: UploadItem[]) => void;
  /** After each file that changed the library. */
  onSaved?: () => void;
}

/** Upload `files` to `system` in order; resolves with the final statuses. */
export async function runUploads(fs: ScribeFs, files: readonly File[], system: string, deps: RunDeps): Promise<UploadItem[]> {
  let items = queueItems(files);
  const set = (index: number, status: UploadStatus) => {
    items = items.map((item, i) => (i === index ? { ...item, status } : item));
    deps.onChange(items);
  };
  deps.onChange(items);

  for (const [index, file] of files.entries()) {
    if (items[index]!.status.kind !== "waiting") continue; // Refused up front.
    if (deps.signal?.aborted) {
      set(index, { kind: "stopped", started: false });
      continue;
    }
    set(index, { kind: "reading", done: 0, total: 0 });
    let reading = true;
    const started = performance.now();
    const about = { bytes: file.size };
    try {
      const result = await uploadSource(
        fs,
        { file, system },
        {
          extract: async (pdf, onProgress, signal, unlessSha256) => {
            const extracted = await deps.extract(pdf, onProgress, signal, unlessSha256);
            reading = false;
            set(index, { kind: "saving" });
            return extracted;
          },
          onProgress: (done, total) => set(index, { kind: "reading", done, total }),
          ...(deps.signal ? { signal: deps.signal } : {}),
        },
      );
      const outcome = result.kind === "unchanged" ? "unchanged" : result.replaced ? "replaced" : "added";
      set(index, { kind: "done", outcome });
      log("source.upload", { ...about, outcome, ms: since(started) });
      if (outcome !== "unchanged") deps.onSaved?.();
    } catch (error) {
      // Stopped while reading; a file stopped mid-save finishes saving and counts as done.
      const stopped = deps.signal?.aborted === true && reading;
      if (stopped) set(index, { kind: "stopped", started: true });
      else set(index, { kind: "failed", message: errorMessage(error) });
      log("source.upload", { ...about, outcome: stopped ? "stopped" : "failed", reading, ms: since(started), ...(!stopped && errorFields(error)) });
    }
  }
  return items;
}
