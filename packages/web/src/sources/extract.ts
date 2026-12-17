/**
 * Reading a PDF in the extraction worker, from the page: one worker per file,
 * ended when it is done (which also frees pdf.js's memory), or when the
 * caller gives up.
 */
import { isExtractReply, type ExtractRequest } from "./messages.ts";

/** Where the built worker is served (`build.ts`, `dev-server.ts`). */
export const EXTRACT_WORKER_URL = "/extract-worker.js";

export interface ExtractedPdf {
  sha256: string;
  size: number;
  /** Null when the hash was `unlessSha256`, so nothing was read. */
  pages: string[] | null;
}

/**
 * Read a PDF's text: what `uploadSource` needs. With `unlessSha256`, stop
 * after hashing when the PDF's SHA-256 is that one (pages null); a reader may
 * ignore it and read anyway. Tests pass their own.
 */
export type ExtractPdf = (
  file: File,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal,
  unlessSha256?: string,
) => Promise<ExtractedPdf>;

export const extractInWorker: ExtractPdf = (file, onProgress, signal, unlessSha256) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const worker = new Worker(EXTRACT_WORKER_URL, { type: "module" });
    const finish = () => {
      worker.terminate();
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      finish();
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = (event) => {
      const reply = event.data;
      if (!isExtractReply(reply)) return; // pdf.js's own messages.
      if (reply.type === "scribe-progress") {
        onProgress(reply.done, reply.total);
      } else if (reply.type === "scribe-done") {
        finish();
        resolve({ sha256: reply.sha256, size: reply.size, pages: reply.pages });
      } else {
        finish();
        reject(new Error(reply.message));
      }
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || "The PDF reader stopped unexpectedly."));
    };
    const request: ExtractRequest = { type: "scribe-extract", file, ...(unlessSha256 ? { unlessSha256 } : {}) };
    worker.postMessage(request);
  });
