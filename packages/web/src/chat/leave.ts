/**
 * What to ask before leaving a page, with no DOM. The page that is open sets
 * the app's `LeaveCheck`, since only it knows what leaving would lose; the
 * sidebar's destinations, signing out, and closing the tab all ask through it.
 */

/** What the open page would lose. */
export interface LeaveCheck {
  /** The questions to ask, in order, before leaving it; empty when nothing would be lost. */
  questions(): string[];
  /**
   * Whether it shows text that is saved nowhere: unsaved edits, a prompt not
   * sent, a conversation its log doesn't hold. More than `questions` asks
   * about, since the user leaves by choice but a sign-in ends by itself.
   */
  unsaved(): boolean;
}

/**
 * Whether the page stays up when its account's sign-in ends, so its unsaved
 * text can be copied. Never after a sign-out, in whichever tab: that may be a
 * shared computer.
 */
export function staysAfterSignInEnds(page: LeaveCheck | null, signedOut: boolean): boolean {
  return !signedOut && page !== null && page.unsaved();
}

/** In a chat on a page that stayed up after its sign-in ended. */
export const CHAT_ENDED = "Your sign-in has ended, so this conversation can't go on.";

/** Before leaving a page that stayed up after its sign-in ended. */
export const LEAVE_ENDED = "Leave this page? The text on it that isn't saved will be gone.";

/** Before leaving a chat on such a page for another one. */
export const LEAVE_ENDED_CHAT = "Leave this conversation? What isn't saved of it will be gone.";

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
