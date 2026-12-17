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
  pages: string[];
}

/** Read a PDF's text: what `uploadSource` needs. Tests pass their own. */
export type ExtractPdf = (file: File, onProgress: (done: number, total: number) => void, signal?: AbortSignal) => Promise<ExtractedPdf>;

export const extractInWorker: ExtractPdf = (file, onProgress, signal) =>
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
    const request: ExtractRequest = { type: "scribe-extract", file };
    worker.postMessage(request);
  });
