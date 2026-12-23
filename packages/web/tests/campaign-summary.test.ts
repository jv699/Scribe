import { describe, expect, test } from "bun:test";
import { createCampaign, listCampaigns } from "@scribe/core/store/campaigns.ts";
import { createSession } from "@scribe/core/store/sessions.ts";
import { makeMemoryFs } from "@scribe/core/testing/memory-fs.ts";
import { campaignBlurb, campaignSummaries } from "../src/campaign/summary.ts";

describe("campaign cards", () => {
  test("say the newest session", async () => {
    const fs = makeMemoryFs();
    const played = await createCampaign(fs, { name: "Curse of Strahd", system: "5e", description: "Mists." });
    await createCampaign(fs, { name: "Hollow Crown", system: "", description: "" });
    await createSession(fs, played, "Arrival");
    await createSession(fs, played, "The Bell Tower");
    const cards = await campaignSummaries(fs, await listCampaigns(fs));
    expect(Object.fromEntries(cards.map((card) => [card.campaign.name, [card.blurb, card.latest]]))).toEqual({
      "Curse of Strahd": ["Mists.", "Session 2: The Bell Tower"],
      "Hollow Crown": ["", "No sessions yet"],
    });
  });

  test("the blurb is the short description, or the background's first words, as plain text", () => {
    const blurb = (shortDescription: string, description = "") => campaignBlurb({ shortDescription, description });
    expect(blurb("Gothic horror.", "Long.")).toBe("Gothic horror.");
    expect(blurb("", "### Premise\n\nThe **mists** close\nover _Barovia_.\n\nMore.")).toBe("The mists close over Barovia.");
    expect(blurb("", "### Premise\nThe mists close.")).toBe("The mists close.");
    expect(blurb("", "- See [the map](https://example.com/map)")).toBe("See the map");
    expect(blurb("Files named snake_case stay.")).toBe("Files named snake_case stay.");
    expect(blurb("", "")).toBe("");
  });
});
