import { describe, expect, test } from "bun:test";
import { createCampaign } from "@scribe/core/store/campaigns.ts";
import { createSession } from "@scribe/core/store/sessions.ts";
import { makeMemoryFs } from "@scribe/core/testing/memory-fs.ts";
import { campaignBlurb, latestLine } from "../src/campaign/summary.ts";

describe("campaign cards", () => {
  test("say the newest session, reading only its file", async () => {
    const fs = makeMemoryFs();
    const campaign = await createCampaign(fs, { name: "Curse of Strahd", system: "5e", description: "Mists." });
    expect(await latestLine(fs, campaign)).toBe("No sessions yet");
    await createSession(fs, campaign, "Arrival");
    const { path } = await createSession(fs, campaign, "The Bell Tower");

    const read = fs.readText.bind(fs);
    const reads: string[] = [];
    fs.readText = (file, options) => (reads.push(file), read(file, options));
    expect(await latestLine(fs, campaign)).toBe("Session 2: The Bell Tower");
    expect(reads).toEqual([path]);

    // Notes that can't be downloaded aren't missing, and an older session isn't the newest.
    fs.readText = () => Promise.reject(new Error("offline"));
    expect(await latestLine(fs, campaign)).toBe("");
  });

  test("the blurb is the short description, or the background's first words, as plain text", () => {
    const blurb = (shortDescription: string, description = "") => campaignBlurb({ shortDescription, description });
    expect(blurb("Gothic horror.", "Long.")).toBe("Gothic horror.");
    expect(blurb("", "### Premise\n\nThe **mists** close\nover _Barovia_.\n\nMore.")).toBe("The mists close over Barovia.");
    expect(blurb("", "### Premise\nThe mists close.")).toBe("The mists close.");
    expect(blurb("", "- See [the map](https://example.com/map)")).toBe("See the map");
    expect(blurb("Files named snake_case stay.")).toBe("Files named snake_case stay.");
    expect(blurb("", "---\n\nThe mists close.")).toBe("The mists close.");
    expect(blurb("", "***\n\nText")).toBe("Text");
    expect(blurb("", "![map](x.png)\n\n<!-- draft -->\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\nThe mists.")).toBe("The mists.");
    expect(blurb("1923. A cold winter.")).toBe("1923. A cold winter.");
    expect(blurb("~50 souls live here")).toBe("~50 souls live here");
    expect(blurb("", "")).toBe("");
  });
});
