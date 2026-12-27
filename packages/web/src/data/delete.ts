/** The Your data page's deletions: their wording and the typed confirmation, with no DOM. */
import { formatBytes, plural } from "@scribe/core/format.ts";

/** What to ask before emptying the trash. */
export function emptyTrashQuestion({ files, bytes }: { files: number; bytes: number }): string {
  return `Permanently delete the ${plural(files, "file")} in the trash (${formatBytes(bytes)})? This can't be undone.`;
}

/** What the user types to confirm. */
export const DELETE_WORD = "delete";

export function deleteConfirmed(typed: string): boolean {
  return typed.trim().toLowerCase() === DELETE_WORD;
}

/** Shown on the sign-in page when the session ended while deleting, so its result never came. */
export const DELETE_UNKNOWN =
  "Your sign-in ended while Scribe was deleting everything, so it may not have finished. Sign in again and look: if your files are still there, delete them again.";

/** Shown on the sign-in page afterward: deleting also signs out. */
export const DELETED = "Everything Scribe stored in your account is deleted, and you're signed out.";
