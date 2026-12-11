// Mentions insert plain-language references that the agent's tools can resolve.
import { plural } from "./format.ts";
import type { ScribeFs } from "./platform/fs.ts";
import { loadCampaign, type Campaign } from "./store/campaigns.ts";
import { listOneshots } from "./store/oneshots.ts";
import { listSessions } from "./store/sessions.ts";
import { listSources } from "./store/sources.ts";

export interface CompletionItem {
  label: string;
  description?: string;
  /** Text substituted for the trigger and query. Defaults to `label`. */
  insert?: string;
  /** Runs after removing the trigger/query; overrides insertion. */
  run?: () => void;
}

export interface CompletionSource {
  trigger: string;
  atStartOnly?: boolean;
  items(query: string): CompletionItem[] | Promise<CompletionItem[]>;
}

export function filterCompletions(items: CompletionItem[], query: string): CompletionItem[] {
  const needle = query.toLowerCase();
  if (needle === "") return items;
  return items.filter((item) => `${item.label} ${item.description ?? ""}`.toLowerCase().includes(needle));
}

export async function sourceItems(sourcesDir: string): Promise<CompletionItem[]> {
  const docs = await listSources(sourcesDir);
  return docs.map((doc) => ({
    label: `@${doc.slug}`,
    description: `${doc.system} · ${plural(doc.pages, "page")}`,
    insert: `the "${doc.title}" source document`,
  }));
}

/** Re-read libraries per keystroke so new files appear without reopening chat. */
export function oneshotCompletions(oneshots: ScribeFs, sourcesDir: string): CompletionSource[] {
  return [
    {
      trigger: "@",
      items: async (query) => {
        const drafts = await listOneshots(oneshots);
        const items: CompletionItem[] = [
          ...drafts.map((draft) => ({
            label: `@oneshot-${draft.slug}`,
            description: `${draft.displayName} · saved one-shot`,
            insert: `the saved one-shot "${draft.slug}"`,
          })),
          ...(await sourceItems(sourcesDir)),
        ];
        return filterCompletions(items, query);
      },
    },
  ];
}

/** Re-read campaign data per keystroke to include sessions added or edited on disk. */
export function campaignCompletions(campaigns: ScribeFs, campaign: Campaign, sourcesDir: string): CompletionSource[] {
  return [
    {
      trigger: "@",
      items: async (query) => {
        const fresh = (await loadCampaign(campaigns, campaign.dir)) ?? campaign;
        const sessions = await listSessions(campaigns, fresh);
        const items: CompletionItem[] = [
          {
            label: "@background",
            description: "The campaign premise",
            insert: "the campaign background",
          },
          {
            label: "@story-so-far",
            description: "The running campaign summary",
            insert: "the campaign's story so far",
          },
          ...sessions.map((session) => ({
            label: `@session-${session.number}`,
            description: `${session.title} · ${session.status}`,
            insert: `session ${session.number} ("${session.title}")`,
          })),
          ...(await sourceItems(sourcesDir)),
        ];

        return filterCompletions(items, query);
      },
    },
  ];
}
