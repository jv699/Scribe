/** What the campaign list and the home page say about a campaign, beyond its name and system. */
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

/**
 * Where the Story So Far left off, as markdown: its last part under a heading
 * (one of its topmost kind, so a part keeps its own subheadings), or the last
 * few paragraphs of a story without any.
 */
export function lastChapter(story: string): string {
  const text = story.trim();
  const headings = [...text.matchAll(/^(#{1,6}) .*$/gm)].map((match) => {
    const rest = text.slice(match.index + match[0].length).trim();
    return { level: match[1]!.length, start: match.index, rest, next: /^(#{1,6}) /.exec(rest)?.[1]?.length };
  });
  // One with nothing under it yet says nothing.
  const parts = headings.filter(({ level, rest, next }) => rest !== "" && (next === undefined || next > level));
  // A title over the whole story isn't a part of it.
  const [title, ...others] = headings;
  if (title?.start === 0 && title === parts[0] && title.next !== undefined && parts.length > 1 && others.every(({ level }) => level > title.level)) parts.shift();
  const top = Math.min(...parts.map(({ level }) => level));
  const last = parts.findLast(({ level }) => level === top);
  return last ? text.slice(last.start) : text.split(/\n\s*\n/).slice(-3).join("\n\n");
}

/** The day a session was made (`2026-12-17`), as its row says it: the year only when it isn't this one. "" for none, or one that isn't a date. */
export function sessionDate(created: string, now: Date = new Date(), locale?: string): string {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(created) ?? [];
  if (!year) return "";
  // From its parts: a bare date parses as midnight in London, the day before in Chicago.
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  return date.toLocaleDateString(locale, { day: "numeric", month: "short", ...(date.getFullYear() !== now.getFullYear() && { year: "numeric" }) });
}
