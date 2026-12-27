/**
 * What was typed in chats and not sent, kept in memory while the chats
 * themselves come and go. It is one person's: a host that can change accounts
 * makes one for each.
 */
import type { ChatDraft } from "./controller.ts";

export class UnsentText {
  private readonly texts = new Map<string, string>();

  /** The place for one conversation's, by any name that is only its own. */
  of(conversation: string): ChatDraft {
    return {
      get: () => this.texts.get(conversation) ?? "",
      set: (text) => {
        if (text === "") this.texts.delete(conversation);
        else this.texts.set(conversation, text);
      },
    };
  }

  /** Drop the text of every conversation `gone` picks, by name: what they were about is deleted. */
  forget(gone: (conversation: string) => boolean): void {
    for (const conversation of [...this.texts.keys()]) if (gone(conversation)) this.texts.delete(conversation);
  }
}
