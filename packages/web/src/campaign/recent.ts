/**
 * The campaigns opened last, newest first: what the home page continues, and
 * whose tents stand by its fire. Kept in the user's Space beside the settings,
 * so it follows the account and nothing about it stays on a shared computer.
 */
import { errorFields, log } from "@scribe/core/platform/logger.ts";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";
import { parseConfigObject } from "@scribe/core/store/settings.ts";

const RECENT_FILE = "recent.json";

/** How many are kept: as many as the camp has room for. */
const RECENT_CAMPAIGNS = 4;

/** What this tab opened, newest first: known at once, while a save is a request that may still be on its way, or fail. */
const openedHere = new WeakMap<Workspace, string[]>();

/** Folder names, newest first, as saved. Anything unreadable is no history: it only orders things. */
async function savedCampaigns(workspace: Workspace): Promise<string[]> {
  const file = await workspace.config.readText(RECENT_FILE).catch(() => null);
  const saved = file && parseConfigObject(file.text)?.["campaigns"];
  return Array.isArray(saved) ? saved.filter((dir): dir is string => typeof dir === "string") : [];
}

/** `dirs` with those opened in this tab in front. */
const withOpenedHere = (workspace: Workspace, dirs: string[]) =>
  [...new Set([...(openedHere.get(workspace) ?? []), ...dirs])].slice(0, RECENT_CAMPAIGNS);

/** Note that a campaign was opened. Never throws: a campaign opens just as well without it. */
export async function rememberCampaign(workspace: Workspace, dir: string): Promise<void> {
  openedHere.set(workspace, [...new Set([dir, ...(openedHere.get(workspace) ?? [])])]);
  try {
    const saved = await savedCampaigns(workspace);
    // Opening the same one again changes nothing, and a save is a request.
    if (saved[0] === dir) return;
    const campaigns = withOpenedHere(workspace, saved);
    await workspace.config.writeText(RECENT_FILE, `${JSON.stringify({ campaigns }, null, 2)}\n`);
  } catch (error) {
    log("campaign.remember-failed", errorFields(error));
  }
}

/** `campaigns` (oldest first, as they are listed) with those opened last in front, then the newest made. */
export async function byRecency(workspace: Workspace, campaigns: Campaign[]): Promise<Campaign[]> {
  const recent = withOpenedHere(workspace, await savedCampaigns(workspace));
  const opened = recent.flatMap((dir) => campaigns.find((campaign) => campaign.dir === dir) ?? []);
  return [...opened, ...campaigns.filter((campaign) => !opened.includes(campaign)).reverse()];
}
