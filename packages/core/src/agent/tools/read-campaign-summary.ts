import { freshCampaign } from "./shared.ts";
import type { ToolSpec } from "./types.ts";

export const readCampaignSummaryTool: ToolSpec = {
  name: "read_campaign_summary",
  label: "Reading the campaign summary",
  pastLabel: "Read the campaign summary",
  definition: {
    type: "function",
    function: {
      name: "read_campaign_summary",
      description:
        "Read the campaign's running summary ('The Story So Far') — the accumulated record of what has happened in previous sessions.",
      parameters: { type: "object", properties: {} },
    },
  },
  create({ campaign, workspace }) {
    if (!campaign || !workspace) return null;
    const { campaigns } = workspace;
    return {
      definition: readCampaignSummaryTool.definition,
      execute: async () => (await freshCampaign(campaigns, campaign)).storySoFar || "(no story yet)",
    };
  },
};
