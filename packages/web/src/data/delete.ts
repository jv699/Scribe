/** "Delete everything": the wording and the typed confirmation, with no DOM. */

/** What the user types to confirm. */
export const DELETE_WORD = "delete";

export function deleteConfirmed(typed: string): boolean {
  return typed.trim().toLowerCase() === DELETE_WORD;
}

/** Shown on the sign-in page afterward: deleting also signs out. */
export const DELETED = "Everything Scribe stored in your account is deleted, and you're signed out.";
