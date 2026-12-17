/**
 * What the page and the extraction worker say to each other. Every message
 * carries a `type` because pdf.js posts messages of its own from inside any
 * worker; anything without one of these types is ignored.
 */

/** Page → worker: read this PDF. The worker reads the `File` itself, so the page never holds its bytes. */
export interface ExtractRequest {
  type: "scribe-extract";
  file: File;
}

export type ExtractReply =
  | { type: "scribe-progress"; done: number; total: number }
  | { type: "scribe-done"; sha256: string; size: number; pages: string[] }
  | { type: "scribe-failed"; message: string };

export function isExtractReply(data: unknown): data is ExtractReply {
  const type = (data as { type?: unknown } | null)?.type;
  return type === "scribe-progress" || type === "scribe-done" || type === "scribe-failed";
}
