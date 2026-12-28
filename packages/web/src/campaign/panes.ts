/**
 * The campaign workspace's views (Characters, Story So Far, campaign
 * settings) with no DOM: what a refused save shows, what to ask before
 * leaving, and reloading the campaign. The React panes in
 * `ui/CampaignPanes.tsx` render these. What counts as an edit, and what a
 * conflict says, are core's (`campaign-edits.ts`), shared with the terminal app.
 */
import type { ChatLogStore } from "@scribe/core/chat/controller.ts";
import { conflictMessage, type ConflictWording } from "@scribe/core/campaign-edits.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { isConflict } from "@scribe/core/platform/fs.ts";
import { rereadCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import type { Session } from "@scribe/core/store/sessions.ts";
import { LEAVE_ENDED_CHAT, LEAVE_MID_TURN } from "../chat/leave.ts";
import type { PaneName, View } from "../navigation.ts";
import type { OpenedSpace } from "../storage.ts";

/** What each view is called on its tab's page and in every question about it. */
export const PANE_LABELS: Record<PaneName, string> = {
  characters: "Characters",
  story: "Story So Far",
  settings: "Campaign settings",
};

type CampaignPlace = Extract<View, { kind: "campaign" }>;

/**
 * What going from a place in a campaign to `next` takes off the page: the
 * view shown there (`pane`, with its edits), and the chat, of session
 * `chatOf`, which stays, hidden, until another session or page is opened.
 */
export function moveLoses(from: CampaignPlace, next: View | undefined, chatOf: string | null): { pane: boolean; chat: boolean } {
  if (next?.kind !== "campaign" || next.id !== from.id) return { pane: true, chat: chatOf !== null };
  // A view on the campaign's page and the same one beside a chat are two of them.
  const samePlace = (next.session === undefined) === (from.session === undefined);
  return { pane: !samePlace || next.pane !== from.pane, chat: chatOf !== null && next.session !== undefined && next.session !== chatOf };
}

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

/** What becomes of what is deleted. */
const toTrash = (what: string): string =>
  `${what} move to a trash folder in your account. The only way to get them back is to download everything from Your data.`;

/** What to ask before deleting a session, whose chat a delete stops first. */
export function deleteSessionQuestion(session: Pick<Session, "number" | "title">, chatBusy: boolean): string {
  return [
    `Delete session ${session.number}, "${session.title}"?`,
    ...(chatBusy ? ["Scribe is still working in it, and will be stopped."] : []),
    toTrash("Its notes and conversation"),
    `Anything already added to ${PANE_LABELS.story} stays there.`,
  ].join(" ");
}

/** What to ask before deleting a whole campaign, whose open chat a delete stops first. */
export function deleteCampaignQuestion(campaign: Pick<Campaign, "name">, chatBusy: boolean): string {
  return [
    `Delete the campaign "${campaign.name}"?`,
    ...(chatBusy ? ["Scribe is still working in it, and will be stopped."] : []),
    toTrash("All its sessions, conversations, characters and settings"),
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
 * A refused save or removal, worded for the person. `what` names the thing,
 * capitalized ("The story", "This character", "The campaign settings").
 * Anything else — the store's "use ### headings" guidance above all — is
 * shown as the store worded it.
 */
export function saveFailure(error: unknown, what: string, wording: ConflictWording = {}): SaveFailure {
  if (isConflict(error)) return { conflict: true, message: conflictMessage(what, wording) };
  return { conflict: false, message: `Not ${wording.action ?? "saved"}: ${errorMessage(error)}` };
}

/** How a view's save, removal or reload stands. */
export interface PaneStatus {
  busy: boolean;
  failure: SaveFailure | null;
  /** What it did, once it is done. */
  notice: string | null;
}

export const PANE_IDLE: PaneStatus = { busy: false, failure: null, notice: null };

/**
 * Run a view's save, removal or reload, showing how it stands: busy while it
 * runs, then what it did (`work` says) or why it was refused. `shown` stays up
 * meanwhile: a reload keeps the conflict it is for.
 */
export async function runEdit(
  show: (status: PaneStatus) => void,
  work: () => Promise<string>,
  refused: (error: unknown) => SaveFailure,
  shown: PaneStatus = PANE_IDLE,
): Promise<void> {
  show({ ...shown, busy: true });
  try {
    const notice = await work();
    show({ ...PANE_IDLE, notice });
  } catch (error) {
    show({ ...PANE_IDLE, failure: refused(error) });
  }
}

/** A reload that failed: what it was for still stands, so it can be tried again. */
export function reloadFailure(error: unknown): SaveFailure {
  return { conflict: true, message: `Couldn't reload: ${errorMessage(error)}` };
}

// Re-reading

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
  if (!(await rereadCampaign(space.workspace.campaigns, campaign))) throw new Error(CAMPAIGN_GONE);
}
