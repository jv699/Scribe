/**
 * The campaign workspace's views (Characters, Story So Far, campaign
 * settings) with no DOM: how a refused save is worded, what to ask before
 * leaving, and re-reading the campaign. The React panes in
 * `ui/CampaignPanes.tsx` render these. What counts as an edit is core's
 * (`campaign-edits.ts`), shared with the terminal app.
 */
import type { ChatLogStore } from "@scribe/core/chat/controller.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { ConflictError } from "@scribe/core/platform/fs.ts";
import { loadCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import type { Session } from "@scribe/core/store/sessions.ts";
import { LEAVE_ENDED_CHAT, LEAVE_MID_TURN } from "../chat/leave.ts";
import type { OpenedSpace } from "../storage.ts";

export type PaneName = "characters" | "story" | "settings";

/** What each view is called in the sidebar and in every question about it. */
export const PANE_LABELS: Record<PaneName, string> = {
  characters: "Characters",
  story: "Story So Far",
  settings: "Campaign settings",
};

export function discardQuestion(label: string): string {
  return `Discard your unsaved changes to ${label}?`;
}

/**
 * The questions to ask, in order, before a move inside the campaign: one
 * about the open view's unsaved edits, then one about the chat when the move
 * replaces it (another session, or out of the campaign) while it is
 * mid-turn, or holds what can't be saved any more (`chatLost`, once the
 * sign-in has ended). A view over a hidden chat leaves the chat running, so
 * showing a view never asks about it.
 */
export function leaveQuestions(options: { unsaved: string | null; stopsChat: boolean; chatBusy: boolean; chatLost?: boolean }): string[] {
  const questions: string[] = [];
  if (options.unsaved) questions.push(discardQuestion(options.unsaved));
  if (options.stopsChat && options.chatLost) questions.push(LEAVE_ENDED_CHAT);
  else if (options.stopsChat && options.chatBusy) questions.push(LEAVE_MID_TURN);
  return questions;
}

/** What to ask before deleting a session, whose chat a delete stops first. */
export function deleteSessionQuestion(session: Pick<Session, "number" | "title">, chatBusy: boolean): string {
  return [
    `Delete session ${session.number}, "${session.title}"?`,
    ...(chatBusy ? ["Scribe is still working in it, and will be stopped."] : []),
    "Its notes and conversation move to a trash folder in your account. The only way to get them back is to download everything from Your data.",
    `Anything already added to ${PANE_LABELS.story} stays there.`,
  ].join(" ");
}

// Saving

export interface SaveFailure {
  message: string;
  /**
   * The file changed elsewhere since this view read it. Nothing was
   * written; the view offers to reload rather than save over it.
   */
  conflict: boolean;
}

/**
 * The store refuses a stale save two ways: the backend's `ConflictError`
 * (the file changed or went between read and write), and the store's own
 * "changed on disk; reload before …" check against what the view started
 * from.
 */
export function isConflict(error: unknown): boolean {
  return error instanceof ConflictError || /changed on disk; reload before/i.test(errorMessage(error));
}

export interface SaveFailureOptions {
  /** Default "saved". */
  action?: "saved" | "removed";
  /** Reloading puts the current version in place of the draft (default true): say so. */
  replacesEdits?: boolean;
}

/**
 * A refused save or removal, worded for the person. `what` names the thing,
 * capitalized ("The story", "This character", "The campaign settings").
 * Anything else — the store's "use ### headings" guidance above all — is
 * shown as the store worded it.
 */
export function saveFailure(error: unknown, what: string, options: SaveFailureOptions = {}): SaveFailure {
  const action = options.action ?? "saved";
  if (isConflict(error)) {
    const replaces = options.replacesEdits ?? true;
    return {
      conflict: true,
      message:
        `${what} changed somewhere else (another tab or device, or Scribe in a chat) since you opened it, so nothing was ${action}. ` +
        `Reload to see it as it is now.${replaces ? " Reloading replaces your edits here, so copy anything you want to keep first." : ""}`,
    };
  }
  return { conflict: false, message: `Not ${action}: ${errorMessage(error)}` };
}

// Re-reading

/**
 * Re-read the campaign from the Space's index (no network) into the same
 * object, which the rest of the page holds; false when it is gone, and an
 * error when it is there but can't be read. Views
 * call it when they open, so a story the agent appended to since the
 * campaign list loaded isn't edited from a stale copy.
 */
export async function rereadCampaign(space: OpenedSpace, campaign: Campaign): Promise<boolean> {
  const { campaigns } = space.workspace;
  const fresh = await loadCampaign(campaigns, campaign.dir);
  if (!fresh) {
    // A long campaign file is a download, which can fail with the campaign still there.
    if ((await campaigns.list(campaign.dir)).some((entry) => entry.name === "campaign.md")) {
      throw new Error("its file couldn't be downloaded.");
    }
    return false;
  }
  Object.assign(campaign, fresh);
  return true;
}

/**
 * List the Space again as a page opens, for what other devices did since.
 * Null, or what to say when that fails: the page then shows what it has.
 */
export async function refreshProblem(space: OpenedSpace): Promise<string | null> {
  try {
    await space.refresh();
    return null;
  } catch (error) {
    return `Couldn't check for changes from your other devices: ${errorMessage(error)}`;
  }
}

/**
 * A conversation loaded again after it was changed elsewhere is read as it is
 * saved now, not as this page last listed it: the other device may have gone on.
 */
export function relistOnReload(chatLog: ChatLogStore, refresh: () => Promise<void>): ChatLogStore {
  let loaded = false;
  return {
    load: async () => {
      if (loaded) await refresh();
      const messages = await chatLog.load();
      loaded = true;
      return messages;
    },
    save: chatLog.save,
  };
}

export const CAMPAIGN_GONE = "This campaign isn't in your account any more. Go back to Campaigns and refresh.";

/** After a conflict: list the Space again (other devices' changes), then re-read the campaign. */
export async function reloadCampaign(space: OpenedSpace, campaign: Campaign): Promise<void> {
  await space.refresh();
  if (!(await rereadCampaign(space, campaign))) throw new Error(CAMPAIGN_GONE);
}
