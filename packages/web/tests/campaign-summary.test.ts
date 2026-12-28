import { describe, expect, test } from "bun:test";
import { createCampaign } from "@scribe/core/store/campaigns.ts";
import { createSession } from "@scribe/core/store/sessions.ts";
import { makeMemoryFs } from "@scribe/core/testing/memory-fs.ts";
import { campaignBlurb, lastChapter, latestLine, sessionDate } from "../src/campaign/summary.ts";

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

describe("where the story left off", () => {
  test("is its last part under a heading, with that part's own subheadings", () => {
    const story = "They met.\n\n### Session 1\n\nMists.\n\n### Session 2\n\nThe bell.\n\n#### Loot\n\nA compass.";
    expect(lastChapter(story)).toBe("### Session 2\n\nThe bell.\n\n#### Loot\n\nA compass.");
  });

  test("passes over a heading with nothing under it yet", () => {
    expect(lastChapter("### Session 1\n\nMists.\n\n### Session 2\n")).toBe("### Session 1\n\nMists.\n\n### Session 2");
  });

  test("passes over several of them, too", () => {
    expect(lastChapter("### 1\n\nMists.\n\n### 2\n\n### 3")).toBe("### 1\n\nMists.\n\n### 2\n\n### 3");
  });

  test("looks below a title over the whole story", () => {
    expect(lastChapter("### The Story\n\n#### 1\n\nMists.\n\n#### 2\n\nThe bell.")).toBe("#### 2\n\nThe bell.");
    // A part that opens on a subheading is no title, even when the next one is still empty.
    expect(lastChapter("### 1\n\n#### Dawn\n\nMists.\n\n#### Dusk\n\nThe bell.\n\n### 2")).toStartWith("### 1\n\n#### Dawn");
    expect(lastChapter("### 1\n\nMists.\n\n### 2\n\n#### Dawn\n\nThe bell.")).toBe("### 2\n\n#### Dawn\n\nThe bell.");
  });

  test("is the last few paragraphs of a story without headings", () => {
    expect(lastChapter("One.\n\nTwo.\n\nThree.\n \nFour.\n")).toBe("Two.\n\nThree.\n\nFour.");
    expect(lastChapter("One.")).toBe("One.");
    expect(lastChapter("  \n")).toBe("");
  });
});

test("a session's date is the day it was made, wherever it is read, with the year once that isn't this one", () => {
  const now = new Date(2026, 11, 28);
  expect(sessionDate("2026-12-01", now, "en-GB")).toBe("1 Dec");
  expect(sessionDate("2025-12-01", now, "en-GB")).toBe("1 Dec 2025");
  expect([sessionDate("", now), sessionDate("last Tuesday", now)]).toEqual(["", ""]);
});
