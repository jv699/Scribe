import { baseName, ConflictError, dirName, joinPath, type ScribeFs } from "../platform/fs.ts";
import { errorFields, log } from "../platform/logger.ts";
import { freeName, TRASH_DIR } from "./files.ts";
import { parseFrontmatter, serializeFrontmatter, updateFrontmatterFile } from "./frontmatter.ts";
import { sanitizeFolderName, today, uniqueName } from "./naming.ts";

export interface Campaign {
  name: string;
  system: string;
  /** A short premise used in listings and agent context. */
  shortDescription: string;
  /** The longer campaign background/backstory. */
  description: string;
  storySoFar: string;
  planningPreferences: string;
  created: string;
  nextSession: number;
  /** The web app's choice of cover picture (its `scene.ts` reads it), or "" for none. The terminal app shows no covers. */
  cover: string;
  /** The campaign folder, a logical path in the campaigns store (runtime only, not persisted). */
  dir: string;
}

export interface NewCampaign {
  name: string;
  system: string;
  description: string;
}

const CAMPAIGN_FILE = "campaign.md";
const DESCRIPTION_HEADING = "## Description";
const BACKGROUND_HEADING = "## Background";
const STORY_HEADING = "## The Story So Far";
const PREFERENCES_HEADING = "## Planning Preferences";

function validateSectionContent(content: string): void {
  // H2 headings delimit campaign fields, including user-owned custom sections.
  if (/^## /m.test(content.trim())) {
    throw new Error("Use ### or deeper headings within campaign content; ## headings separate campaign sections.");
  }
}

function buildCampaignMarkdown(campaign: NewCampaign & { created: string; nextSession: number }): string {
  const body = `${DESCRIPTION_HEADING}\n\n\n${BACKGROUND_HEADING}\n\n${campaign.description.trim()}\n\n${STORY_HEADING}\n\n\n${PREFERENCES_HEADING}\n`;
  return serializeFrontmatter(
    {
      name: campaign.name,
      system: campaign.system,
      created: campaign.created,
      nextSession: String(campaign.nextSession),
    },
    body,
  );
}

interface SectionBounds {
  headingStart: number;
  contentStart: number;
  contentEnd: number;
}

function sectionBounds(body: string, heading: string): SectionBounds | null {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headingStart = new RegExp(`^${escaped}[ \\t]*$`, "m").exec(body)?.index;
  if (headingStart === undefined) return null;

  const contentStart = headingStart + heading.length;
  const nextHeadingOffset = body.slice(contentStart).search(/^## /m);
  return {
    headingStart,
    contentStart,
    contentEnd: nextHeadingOffset === -1 ? body.length : contentStart + nextHeadingOffset,
  };
}

function extractSection(body: string, heading: string): string {
  const bounds = sectionBounds(body, heading);
  return bounds ? body.slice(bounds.contentStart, bounds.contentEnd).trim() : "";
}

function nextSessionIn(data: Record<string, string>): number {
  return Math.max(1, Number.parseInt(data["nextSession"] ?? "1", 10) || 1);
}

function campaignFromMarkdown(dir: string, content: string): Campaign {
  const { data, body } = parseFrontmatter(content);
  return {
    name: data["name"] ?? "(unnamed campaign)",
    system: data["system"] ?? "",
    shortDescription: extractSection(body, DESCRIPTION_HEADING),
    description: extractSection(body, BACKGROUND_HEADING),
    storySoFar: extractSection(body, STORY_HEADING),
    planningPreferences: extractSection(body, PREFERENCES_HEADING),
    created: data["created"] ?? "",
    nextSession: nextSessionIn(data),
    cover: data["cover"] ?? "",
    dir,
  };
}

export async function createCampaign(fs: ScribeFs, input: NewCampaign): Promise<Campaign> {
  validateSectionContent(input.description);
  const taken = (await fs.list("")).map((entry) => entry.name);

  const created = today();
  const markdown = buildCampaignMarkdown({ ...input, created, nextSession: 1 });
  // campaign.md first: it is what makes the folder a campaign. Folders written
  // first would leave a hidden, nameless one that takes the name.
  let dir: string;
  for (;;) {
    dir = uniqueName(sanitizeFolderName(input.name), taken);
    try {
      await fs.writeText(joinPath(dir, CAMPAIGN_FILE), markdown, { expected: null });
      break;
    } catch (error) {
      // Another window or device took the name since the listing.
      if (!(error instanceof ConflictError)) throw error;
      taken.push(dir);
    }
  }
  // The campaign exists now, and its folders are made when they're needed. Failing
  // here (on the web each is a network request) would have it created again.
  for (const folder of ["sessions", ".scribe"]) {
    await fs.makeDir(joinPath(dir, folder)).catch((error: unknown) => log("campaign.folder-failed", errorFields(error)));
  }

  return {
    ...input,
    shortDescription: "",
    storySoFar: "",
    planningPreferences: "",
    created,
    nextSession: 1,
    cover: "",
    dir,
  };
}

/**
 * The campaign's folder must still be a real folder. Anything that creates a
 * file in a campaign checks this first, because a write creates missing
 * parent folders and would otherwise bring back a campaign deleted while it
 * was open, as a folder with no `campaign.md`.
 */
export async function assertCampaignFolder(fs: ScribeFs, campaign: Pick<Campaign, "dir">): Promise<void> {
  const entries = await fs.list(dirName(campaign.dir)).catch(() => []);
  if (!entries.some((entry) => entry.name === baseName(campaign.dir) && entry.kind === "dir")) {
    throw new Error("Campaign folder is unavailable.");
  }
}

/**
 * Reads `campaign.md` through a link at its name, as the store always has (a
 * campaign file kept in a synced or dotfiles folder). Updates don't follow it:
 * they refuse a linked `campaign.md`. Null when there is none there, and an
 * error when there is one that can't be read.
 */
export async function readCampaign(fs: ScribeFs, dir: string): Promise<Campaign | null> {
  const read = await fs.readText(joinPath(dir, CAMPAIGN_FILE), { followLink: true });
  return read && campaignFromMarkdown(dir, read.text);
}

/** The campaign in a folder, or null when there is none there that can be read. */
export async function loadCampaign(fs: ScribeFs, dir: string): Promise<Campaign | null> {
  return readCampaign(fs, dir).catch(() => null);
}

/**
 * Read an open campaign again into the same object, which the rest of the app
 * holds. False when it is gone, and an error when it is there but can't be
 * read. An editor does this as it opens, so nothing is edited from a copy that
 * the agent, a hand edit or another device has since left behind.
 */
export async function rereadCampaign(fs: ScribeFs, campaign: Campaign): Promise<boolean> {
  const fresh = await readCampaign(fs, campaign.dir);
  if (!fresh) return false;
  Object.assign(campaign, fresh);
  return true;
}

/** Returns campaigns oldest first. */
export async function listCampaigns(fs: ScribeFs): Promise<Campaign[]> {
  const entries = await fs.list("");
  const campaigns: Campaign[] = [];
  for (const entry of entries) {
    if (entry.kind !== "dir" || entry.name.startsWith(".")) continue;
    const campaign = await loadCampaign(fs, entry.name);
    if (campaign) campaigns.push(campaign);
  }
  return campaigns.sort((a, b) => a.created.localeCompare(b.created));
}

/**
 * Soft-delete a campaign with everything in it, into the trash beside the
 * campaigns, numbered when the trash already has one of that name. It is
 * deleted once its `campaign.md` has moved: what a backend that moves a folder
 * in parts couldn't take along after that stays behind, listed nowhere.
 */
export async function trashCampaign(fs: ScribeFs, campaign: Pick<Campaign, "dir">): Promise<void> {
  const to = joinPath(TRASH_DIR, await freeName(fs, TRASH_DIR, campaign.dir));
  try {
    await fs.moveDir(campaign.dir, to);
  } catch (error) {
    const moved = await fs.readText(joinPath(to, CAMPAIGN_FILE)).catch(() => null);
    if (!moved || (await loadCampaign(fs, campaign.dir))) throw error;
    log("campaign.trash-incomplete", errorFields(error));
  }
}

/** How often to look again when `campaign.md` keeps changing under a claim. */
const CLAIM_TRIES = 5;

/**
 * Take the next session number, `atLeast` or higher, by moving the counter in
 * `campaign.md` past it. The file decides, not this copy of the campaign,
 * which another window or device may have left behind. Losing a race for a
 * number means taking the one after it.
 */
export async function claimSessionNumber(fs: ScribeFs, campaign: Campaign, atLeast: number): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    let number = 0;
    try {
      await updateFrontmatterFile(fs, joinPath(campaign.dir, CAMPAIGN_FILE), (data, body) => {
        number = Math.max(nextSessionIn(data), atLeast);
        return { data: { ...data, nextSession: String(number + 1) }, body };
      });
    } catch (error) {
      if (error instanceof ConflictError && attempt < CLAIM_TRIES) continue;
      throw error;
    }
    campaign.nextSession = number + 1;
    return number;
  }
}

function replaceSection(body: string, heading: string, content: string, beforeHeading?: string): string {
  const bounds = sectionBounds(body, heading);
  const section = `${heading}\n\n${content.trim()}\n`;
  if (!bounds) {
    const before = beforeHeading ? sectionBounds(body, beforeHeading) : null;
    if (before) {
      const prefix = body.slice(0, before.headingStart).trimEnd();
      return `${prefix ? `${prefix}\n\n` : ""}${section}\n${body.slice(before.headingStart).replace(/^\n+/, "")}`;
    }
    return `${body.trimEnd()}\n\n${section}`;
  }

  const following = body.slice(bounds.contentEnd).replace(/^\n+/, "");
  return `${body.slice(0, bounds.headingStart)}${section}${following ? `\n${following}` : ""}`;
}

export interface CampaignDetails {
  name: string;
  system: string;
  shortDescription: string;
  description: string;
  planningPreferences: string;
  /** Left out, the campaign's cover is neither checked nor changed. */
  cover?: string;
}

/** Replace user-editable campaign details while preserving all unrelated sections, if they are still as `expected` (a `ConflictError` otherwise). */
export async function updateCampaignDetails(
  fs: ScribeFs,
  campaign: Campaign,
  details: CampaignDetails,
  expected?: CampaignDetails,
): Promise<void> {
  validateSectionContent(details.shortDescription);
  validateSectionContent(details.description);
  validateSectionContent(details.planningPreferences);
  const filePath = joinPath(campaign.dir, CAMPAIGN_FILE);
  let nextBody = "";
  await updateFrontmatterFile(fs, filePath, (data, body) => {
    const current = campaignFromMarkdown(campaign.dir, serializeFrontmatter(data, body));
    if (
      expected &&
      (current.name !== expected.name ||
        current.system !== expected.system ||
        current.shortDescription !== expected.shortDescription ||
        current.description !== expected.description ||
        current.planningPreferences !== expected.planningPreferences ||
        (expected.cover !== undefined && current.cover !== expected.cover))
    ) {
      throw new ConflictError("Campaign details changed on disk; reload before saving.");
    }
    nextBody = replaceSection(body, DESCRIPTION_HEADING, details.shortDescription, BACKGROUND_HEADING);
    nextBody = replaceSection(nextBody, BACKGROUND_HEADING, details.description);
    nextBody = replaceSection(nextBody, PREFERENCES_HEADING, details.planningPreferences);
    const nextData: Record<string, string> = { ...data, name: details.name, system: details.system };
    if (details.cover) nextData["cover"] = details.cover;
    else if (details.cover === "") delete nextData["cover"];
    return { data: nextData, body: nextBody };
  });
  Object.assign(campaign, details);
}

/** Replace the running story without affecting other sections, if it is still as `expected` (a `ConflictError` otherwise). */
export async function replaceStorySoFar(
  fs: ScribeFs,
  campaign: Campaign,
  story: string,
  expected?: string,
): Promise<void> {
  validateSectionContent(story);
  const filePath = joinPath(campaign.dir, CAMPAIGN_FILE);
  let nextBody = "";
  await updateFrontmatterFile(fs, filePath, (data, body) => {
    const current = extractSection(body, STORY_HEADING);
    if (expected !== undefined && current !== expected) {
      throw new ConflictError("The story changed on disk; reload before saving.");
    }
    nextBody = replaceSection(body, STORY_HEADING, story);
    return { data, body: nextBody };
  });
  campaign.storySoFar = extractSection(nextBody, STORY_HEADING);
}

/** Also updates the in-memory campaign. */
export async function appendStorySoFar(fs: ScribeFs, campaign: Campaign, entry: string): Promise<void> {
  validateSectionContent(entry);
  const filePath = joinPath(campaign.dir, CAMPAIGN_FILE);
  let newBody = "";
  await updateFrontmatterFile(fs, filePath, (data, body) => {
    const bounds = sectionBounds(body, STORY_HEADING);
    if (!bounds) {
      newBody = `${body.trimEnd()}\n\n${STORY_HEADING}\n\n${entry.trim()}\n`;
      return { data, body: newBody };
    }

    const currentStory = body.slice(bounds.contentStart, bounds.contentEnd).trim();
    const followingSections = body.slice(bounds.contentEnd).replace(/^\n+/, "");
    newBody = `${body.slice(0, bounds.contentStart)}\n\n${currentStory ? `${currentStory}\n\n` : ""}${entry.trim()}\n`;
    if (followingSections !== "") newBody += `\n${followingSections}`;
    return { data, body: newBody };
  });
  campaign.storySoFar = extractSection(newBody, STORY_HEADING);
}
