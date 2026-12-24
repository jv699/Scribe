/**
 * What to ask before leaving a page, with no DOM. The page that is open sets
 * the app's `LeaveCheck`, since only it knows what leaving would lose; the
 * sidebar's destinations, signing out, and closing the tab all ask through it.
 */

/** The questions to ask, in order, before leaving the open page; empty when nothing would be lost. */
export type LeaveCheck = () => string[];

/** Asked before any way out of a chat while a turn is in flight. */
export const LEAVE_MID_TURN = "Scribe is still replying. Leave and stop it? What it has done so far is kept.";

/** Before leaving the Drafting Table mid-turn: its conversation has no log, so stopping loses all of it. */
export const ONESHOT_LEAVE_MID_TURN =
  "Scribe is still replying. Leave the Drafting Table and stop it? This conversation isn't saved and will be gone; saved plans are kept.";

/** Before leaving a Drafting Table conversation. */
export const ONESHOT_LEAVE = "Leave the Drafting Table? This conversation isn't saved and will be gone; saved plans are kept.";

/**
 * The Drafting Table's conversation lives only as long as the page (like the
 * terminal app's): leaving one that has begun asks first, in words that say
 * it won't be kept. One question, never two.
 */
export function oneshotLeaveQuestions({ hasMessages, busy }: { hasMessages: boolean; busy: boolean }): string[] {
  if (busy) return [ONESHOT_LEAVE_MID_TURN];
  if (hasMessages) return [ONESHOT_LEAVE];
  return [];
}
