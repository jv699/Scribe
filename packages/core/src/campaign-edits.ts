/**
 * Editing a campaign in either app's views (Characters, Story So Far, campaign
 * settings), with no UI: what a form starts from, what a save sends, what
 * counts as an unsaved edit, what must be filled in, and what a save refused
 * because of someone else's change says. Edits that differ
 * only in surrounding whitespace are no edits: that is all a save would change.
 */
import type { Campaign, CampaignDetails } from "./store/campaigns.ts";
import type { Character, CharacterInput } from "./store/characters.ts";

export interface ConflictWording {
  /** Default "saved". */
  action?: "saved" | "removed";
  /** Reloading puts the current version in place of what was typed (default true): say so. */
  replacesEdits?: boolean;
}

/**
 * What to say when the store refuses a save or a removal with a
 * `ConflictError`: nothing was written, and the way on is to reload. `what`
 * names the thing, capitalized ("The story", "This character").
 */
export function conflictMessage(what: string, { action = "saved", replacesEdits = true }: ConflictWording = {}): string {
  return (
    `${what} changed somewhere else (another window, tab or device, or Scribe in a chat) since you opened it, so nothing was ${action}. ` +
    `Reload to see it as it is now.${replacesEdits ? " Reloading replaces your edits here, so copy anything you want to keep first." : ""}`
  );
}

// Characters

export function characterDraft(character: Character | null): CharacterInput {
  return {
    name: character?.name ?? "",
    className: character?.className ?? "",
    description: character?.description ?? "",
  };
}

/** What a save sends. */
export function cleanCharacter(draft: CharacterInput): CharacterInput {
  return { name: draft.name.trim(), className: draft.className.trim(), description: draft.description.trim() };
}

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

/** Every detail, the cover included. An app that doesn't edit the cover leaves it out, and so never changes it. */
export function campaignDetails(campaign: Campaign): Required<CampaignDetails> {
  return {
    name: campaign.name,
    system: campaign.system,
    shortDescription: campaign.shortDescription,
    description: campaign.description,
    planningPreferences: campaign.planningPreferences,
    cover: campaign.cover,
  };
}

/** What a save sends. The cover is a choice, not typed, so it stays as it is. */
export function cleanDetails<T extends CampaignDetails>(draft: T): T {
  return {
    ...draft,
    name: draft.name.trim(),
    system: draft.system.trim(),
    shortDescription: draft.shortDescription.trim(),
    description: draft.description.trim(),
    planningPreferences: draft.planningPreferences.trim(),
  };
}

const DETAIL_KEYS = ["name", "system", "shortDescription", "description", "planningPreferences", "cover"] as const satisfies ReadonlyArray<
  keyof CampaignDetails
>;

export function detailsDirty(draft: CampaignDetails, baseline: CampaignDetails): boolean {
  const a = cleanDetails(draft);
  const b = cleanDetails(baseline);
  return DETAIL_KEYS.some((key) => a[key] !== b[key]);
}

export function detailsProblem(draft: CampaignDetails): string | null {
  return draft.name.trim() === "" ? "Give the campaign a name." : null;
}
