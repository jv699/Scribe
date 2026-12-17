/**
 * What the page and the extraction worker say to each other. Every message
 * carries a `type` because pdf.js posts messages of its own from inside any
 * worker; anything without one of these types is ignored.
 */

/** Page → worker: read this PDF. The worker reads the `File` itself, so the page never holds its bytes. */
export interface ExtractRequest {
  type: "scribe-extract";
  file: File;
  /** Stop after hashing when the PDF's SHA-256 is this (the library already has it): `pages` comes back null. */
  unlessSha256?: string;
}

export type ExtractReply =
  | { type: "scribe-progress"; done: number; total: number }
  | { type: "scribe-done"; sha256: string; size: number; pages: string[] | null }
  | { type: "scribe-failed"; message: string };

/** What a failed read says: pdf.js's own wording where it is clear, ours where it isn't. */
export function extractFailure(error: unknown, fileName: string): string {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "PasswordException") {
    return `${fileName} is password-protected. Save a copy without the password and upload that.`;
  }
  if (name === "InvalidPDFException") return `${fileName} isn't a PDF Scribe can read; it may be damaged.`;
  return error instanceof Error ? error.message : String(error);
}

export function isExtractReply(data: unknown): data is ExtractReply {
  const type = (data as { type?: unknown } | null)?.type;
  return type === "scribe-progress" || type === "scribe-done" || type === "scribe-failed";
}
