/**
 * The extraction worker: a PDF in, its SHA-256 and page text out, a page at a
 * time with progress. Run off the page because pdf.js would otherwise freeze
 * it for the whole book. Built as its own file (`extract-worker.js`, see
 * `build.ts`), so pdf.js loads only when someone uploads.
 */
import { extractPdfPagesFrom } from "@scribe/core/store/sources.ts";
import { extractFailure, type ExtractReply, type ExtractRequest } from "./messages.ts";

/** The worker's own scope, typed by hand: the web package's types are the page's (DOM), not a worker's. */
const scope = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: ExtractReply): void;
};

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

scope.onmessage = (event) => {
  const request = event.data as Partial<ExtractRequest> | null;
  if (request?.type !== "scribe-extract" || !(request.file instanceof Blob)) return;
  const file = request.file;
  void (async () => {
    try {
      const bytes = await file.arrayBuffer();
      // Hash first: the parser may take the buffer over.
      const sha256 = hex(await crypto.subtle.digest("SHA-256", bytes));
      if (sha256 === request.unlessSha256) {
        // Already in the library: no need to read a page.
        scope.postMessage({ type: "scribe-done", sha256, size: file.size, pages: null });
        return;
      }
      const { pages } = await extractPdfPagesFrom(new Uint8Array(bytes), (done, total) =>
        scope.postMessage({ type: "scribe-progress", done, total }),
      );
      scope.postMessage({ type: "scribe-done", sha256, size: file.size, pages });
    } catch (error) {
      scope.postMessage({ type: "scribe-failed", message: extractFailure(error, file.name) });
    }
  })();
};
