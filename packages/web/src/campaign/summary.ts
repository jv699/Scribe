/** What the campaign list says about each campaign, beyond its name and system. */
import type { ScribeFs } from "@scribe/core/platform/fs.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";
import { listSessions } from "@scribe/core/store/sessions.ts";

export interface CampaignSummary {
  campaign: Campaign;
  /** Its short description, or how its background begins. */
  blurb: string;
  /** Its newest session. */
  latest: string;
}

export async function campaignSummaries(fs: ScribeFs, campaigns: Campaign[]): Promise<CampaignSummary[]> {
  return Promise.all(
    campaigns.map(async (campaign) => {
      const newest = (await listSessions(fs, campaign)).at(-1);
      const latest = newest ? `Session ${newest.number}: ${newest.title}` : "No sessions yet";
      return { campaign, blurb: campaignBlurb(campaign), latest };
    }),
  );
}

/** One line of plain text: the first paragraph that isn't a heading, without its markdown marks. The card cuts it to fit. */
export function campaignBlurb(campaign: Pick<Campaign, "shortDescription" | "description">): string {
  const text = campaign.shortDescription.trim() || campaign.description;
  const paragraph = text
    .split(/\n\s*\n/)
    .map((part) => part.split("\n").filter((line) => !/^\s*#{1,6}\s/.test(line)).join(" ").trim())
    .find((part) => part !== "");
  return (paragraph ?? "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`~]+|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .replace(/^\s*(?:[-+>]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}
