import { plural } from "../../format.ts";
import { indexSources, listSources } from "../../store/sources.ts";
import { stringArg } from "./shared.ts";
import type { ToolSpec } from "./types.ts";

export const listSourcesTool: ToolSpec = {
  name: "list_sources",
  label: "Browsing the source library",
  pastLabel: "Browsed the source library",
  definition: {
    type: "function",
    function: {
      name: "list_sources",
      description:
        "List the user's reference PDFs (rulebooks, bestiaries, adventures) available in their source library, grouped by game system. Consult these — via search_sources — for system-specific rules instead of guessing.",
      parameters: {
        type: "object",
        properties: {
          system: { type: "string", description: "Only list documents for this game system, if given" },
        },
        required: [],
      },
    },
  },
  create({ workspace }) {
    if (!workspace) return null;
    const { sources } = workspace;
    return {
      definition: listSourcesTool.definition,
      execute: async (args) => {
        await indexSources(sources);
        const system = stringArg(args, "system").trim();
        const docs = await listSources(sources, system !== "" ? system : undefined);
        if (docs.length === 0) return "(no source documents — the user can add rulebook PDFs to their source library under Sources)";

        const bySystem = new Map<string, typeof docs>();
        for (const doc of docs) {
          const group = bySystem.get(doc.system);
          if (group) group.push(doc);
          else bySystem.set(doc.system, [doc]);
        }

        const lines: string[] = [];
        for (const [groupSystem, group] of bySystem) {
          lines.push(`${groupSystem}:`);
          for (const doc of group) {
            lines.push(`  [${doc.slug}] ${doc.title} — ${plural(doc.pages, "page")}`);
          }
        }
        return lines.join("\n");
      },
    };
  },
};
