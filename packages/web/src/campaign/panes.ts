/**
 * The campaign workspace's views (Characters, Story So Far, campaign
 * settings) with no DOM: what counts as an unsaved edit, how a refused save
 * is worded, what to ask before leaving, and re-reading the campaign. The
 * React panes in `ui/CampaignPanes.tsx` render these; the terminal app's
 * `screens/campaign-views.ts` is the behavior they port.
 */
import { errorMessage } from "@scribe/core/format.ts";
import { ConflictError } from "@scribe/core/platform/fs.ts";
import { loadCampaign, type Campaign, type CampaignDetails } from "@scribe/core/store/campaigns.ts";
import type { Character, CharacterInput } from "@scribe/core/store/characters.ts";
import type { Session } from "@scribe/core/store/sessions.ts";
import { LEAVE_MID_TURN } from "../chat/controller.ts";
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
 * mid-turn. A view over a hidden chat leaves the chat running, so showing a
 * view never asks about it.
 */
export function leaveQuestions(options: { unsaved: string | null; stopsChat: boolean; chatBusy: boolean }): string[] {
  const questions: string[] = [];
  if (options.unsaved) questions.push(discardQuestion(options.unsaved));
  if (options.stopsChat && options.chatBusy) questions.push(LEAVE_MID_TURN);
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

// Characters

export function characterDraft(character: Character | null): CharacterInput {
  return {
    name: character?.name ?? "",
    className: character?.className ?? "",
    description: character?.description ?? "",
  };
}

/** What a save sends: fields trimmed, as the terminal app does. */
export function cleanCharacter(draft: CharacterInput): CharacterInput {
  return { name: draft.name.trim(), className: draft.className.trim(), description: draft.description.trim() };
}

/** Edits that differ only in surrounding whitespace are no edits: that is all a save would change. */
export function characterDirty(draft: CharacterInput, baseline: CharacterInput): boolean {
  const a = cleanCharacter(draft);
  const b = cleanCharacter(baseline);
  return a.name !== b.name || a.className !== b.className || a.description !== b.description;
}

export function characterProblem(draft: CharacterInput): string | null {
  return draft.name.trim() === "" ? "Give the character a name." : null;
}

// Story So Far

export function storyDirty(draft: string, baseline: string): boolean {
  return draft.trim() !== baseline.trim();
}

// Campaign settings

export const DETAIL_KEYS = ["name", "system", "shortDescription", "description", "planningPreferences", "cover"] as const satisfies ReadonlyArray<
  keyof CampaignDetails
>;

/** The settings view edits every detail, the cover included. */
export type EditedDetails = Required<CampaignDetails>;

export function campaignDetails(campaign: Campaign): EditedDetails {
  return {
    name: campaign.name,
    system: campaign.system,
    shortDescription: campaign.shortDescription,
    description: campaign.description,
    planningPreferences: campaign.planningPreferences,
    cover: campaign.cover,
  };
}

export function cleanDetails(draft: EditedDetails): EditedDetails {
  return {
    name: draft.name.trim(),
    system: draft.system.trim(),
    shortDescription: draft.shortDescription.trim(),
    description: draft.description.trim(),
    planningPreferences: draft.planningPreferences.trim(),
    cover: draft.cover,
  };
}

export function detailsDirty(draft: EditedDetails, baseline: EditedDetails): boolean {
  const a = cleanDetails(draft);
  const b = cleanDetails(baseline);
  return DETAIL_KEYS.some((key) => a[key] !== b[key]);
}

export function detailsProblem(draft: EditedDetails): string | null {
  return draft.name.trim() === "" ? "Give the campaign a name." : null;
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
 * object, which the rest of the page holds; false when it is gone. Views
 * call it when they open, so a story the agent appended to since the
 * campaign list loaded isn't edited from a stale copy.
 */
export async function rereadCampaign(space: OpenedSpace, campaign: Campaign): Promise<boolean> {
  const fresh = await loadCampaign(space.workspace.campaigns, campaign.dir);
  if (!fresh) return false;
  Object.assign(campaign, fresh);
  return true;
}

export const CAMPAIGN_GONE = "This campaign isn't in your account any more. Go back to Campaigns and refresh.";

/** After a conflict: list the Space again (other devices' changes), then re-read the campaign. */
export async function reloadCampaign(space: OpenedSpace, campaign: Campaign): Promise<void> {
  await space.refresh();
  if (!(await rereadCampaign(space, campaign))) throw new Error(CAMPAIGN_GONE);
}
