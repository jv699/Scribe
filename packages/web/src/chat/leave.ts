/**
 * Leaving a page, with no DOM: what to ask first, and what still has to be
 * saved. The app holds one `OpenPage`; the page that is open tells it what
 * leaving would lose, since only the page knows, and which chat is its own.
 * Every move in the app, Back and Forward too, signing out, and closing the tab
 * all go by it.
 */
import type { ChatController } from "@scribe/core/chat/controller.ts";
import type { View } from "../navigation.ts";

/** What the open page would lose. */
export interface LeaveCheck {
  /**
   * The questions to ask, in order, before going to `next`, or before leaving
   * the app when there is none; empty when nothing would be lost. A move within
   * the page (a campaign's session to its characters) may lose less, or nothing.
   */
  questions(next?: View): string[];
  /**
   * Whether it shows text that is saved nowhere: unsaved edits, a prompt not
   * sent, a conversation its log doesn't hold. More than `questions` asks
   * about, since the user leaves by choice but a sign-in ends by itself.
   */
  unsaved(): boolean;
}

/** How long `finish` waits for saves: one that never answers mustn't keep a shared computer signed in, or a deletion from starting. */
const FINISH_SAVE_MS = 10_000;

/** The page that is open, and the saves of the ones before it that haven't landed yet. */
export class OpenPage implements LeaveCheck {
  private check: LeaveCheck | null = null;
  /** The page's conversation, once it has loaded. It counts while it is hidden behind a view, too. */
  chat: ChatController | null = null;
  private readonly landing = new Set<{ name: string | undefined; done: Promise<unknown> }>();

  /** A page is up. Returns what takes it down. */
  open(check: LeaveCheck): () => void {
    this.check = check;
    return () => {
      if (this.check === check) this.check = null;
    };
  }

  questions(next?: View): string[] {
    return this.check?.questions(next) ?? [];
  }

  unsaved(): boolean {
    return this.check?.unsaved() ?? false;
  }

  /** Leave a chat. What it still has to save is waited for, by whoever opens the same conversation (`savedAs`) above all. */
  closeChat(chat: ChatController, savedAs?: string): void {
    if (this.chat === chat) this.chat = null;
    void this.land(chat.stop(), savedAs);
  }

  /** Something is being saved that must land even if its page goes. Returns it: a failure is its owner's to show. */
  land<T>(save: Promise<T>, name?: string): Promise<T> {
    const entry: { name: string | undefined; done: Promise<unknown> } = { name, done: save.catch(() => {}).then(() => this.landing.delete(entry)) };
    this.landing.add(entry);
    return save;
  }

  /** Resolves once what is being saved as `name` has landed or failed; without a name, everything. */
  async landed(name?: string): Promise<void> {
    await Promise.all([...this.landing].filter((save) => name === undefined || save.name === name).map((save) => save.done));
  }

  /** Whether closing the tab now would lose something. `ended`: the sign-in is over, so what isn't saved never will be. */
  losesOnClose(ended: boolean): boolean {
    return this.landing.size > 0 || this.questions().length > 0 || (ended && this.unsaved());
  }

  /** Before signing out, deleting the campaign, or emptying the trash, while there is still somewhere to save: stop the chat, and wait for every save. */
  async finish(limitMs = FINISH_SAVE_MS): Promise<void> {
    const saved = (async () => {
      await this.chat?.stop();
      await this.landed();
    })();
    await Promise.race([saved, new Promise((resolve) => setTimeout(resolve, limitMs))]);
  }

  /**
   * The account's session is over. Returns whether the page stays up, so its
   * unsaved text can be copied. Never after a sign-out, in whichever tab: that
   * may be a shared computer.
   */
  sessionEnded(signedOut: boolean): boolean {
    const stays = !signedOut && this.unsaved();
    // Now, not once the page hears of it: a turn whose save just failed would go on to send what is queued.
    if (stays) this.chat?.end(CHAT_ENDED);
    else {
      this.chat?.dispose();
      // Nothing of this account's can land any more, and the next account's chats mustn't wait for it.
      this.landing.clear();
    }
    return stays;
  }
}

/** In a chat on a page that stayed up after its sign-in ended. */
export const CHAT_ENDED = "Your sign-in has ended, so this conversation can't go on.";

/** Before leaving a page that stayed up after its sign-in ended. */
export const LEAVE_ENDED = "Leave this page? The text on it that isn't saved will be gone.";

/** Before leaving a chat on such a page for another one. */
export const LEAVE_ENDED_CHAT = "Leave this conversation? What isn't saved of it will be gone.";

/** Asked before any way out of a chat while a turn is in flight. */
export const LEAVE_MID_TURN = "Scribe is still replying. Leave and stop it? What it has done so far is kept.";

/** Before leaving a New campaign form with something in it. */
export const LEAVE_NEW_CAMPAIGN = "Leave without creating this campaign? What you typed will be gone.";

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
