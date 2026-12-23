/** What the campaign list says about each campaign, beyond its name and system. */
import type { ScribeFs } from "@scribe/core/platform/fs.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";
import { latestSession } from "@scribe/core/store/sessions.ts";
import { webMarkdown } from "../platform/markdown.ts";

/**
 * The campaign's newest session, in a line. Long notes have to be downloaded,
 * so the list shows without waiting for this; "" when they couldn't be read.
 */
export async function latestLine(fs: ScribeFs, campaign: Campaign): Promise<string> {
  try {
    const session = await latestSession(fs, campaign);
    return session ? `Session ${session.number}: ${session.title}` : "No sessions yet";
  } catch {
    return "";
  }
}

/** Its short description, or how its background begins: the first paragraph with words in it, as plain text. The card cuts it to fit. */
export function campaignBlurb(campaign: Pick<Campaign, "shortDescription" | "description">): string {
  const nothing = () => "";
  const same = (text: string) => text;
  const paragraphs = webMarkdown(campaign.shortDescription.trim() || campaign.description, {
    paragraph: (text) => `${text}\0`,
    // Keeps a sentence that opens with a number ("1923. A cold winter."), which markdown reads as a list.
    list: (text, { ordered, start }) => (ordered ? `${start ?? 1}. ${text}` : text),
    listItem: same,
    blockquote: same,
    strong: same,
    emphasis: same,
    strikethrough: same,
    codespan: same,
    link: same,
    heading: nothing,
    code: nothing,
    html: nothing,
    hr: nothing,
    table: nothing,
    tr: nothing,
    th: nothing,
    td: nothing,
    image: nothing,
  }).split("\0");
  return (paragraphs.find((text) => /\p{L}/u.test(text)) ?? "").replace(/\s+/g, " ").trim();
}
