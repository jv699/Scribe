import { describe, expect, test } from "bun:test";
import {
  campaignDetails,
  characterDirty,
  characterDraft,
  characterProblem,
  cleanCharacter,
  cleanDetails,
  detailsDirty,
  detailsProblem,
  storyDirty,
} from "../src/campaign-edits.ts";
import { createCampaign } from "../src/store/campaigns.ts";
import { makeMemoryFs } from "./helpers/memory-fs.ts";

describe("unsaved edits", () => {
  test("a character draft is dirty only when a trimmed field differs", () => {
    const baseline = characterDraft({ name: "Ireena", className: "Noble", description: "Haunted.", path: "x", revision: "1" });
    expect(characterDirty({ ...baseline, name: " Ireena " }, baseline)).toBe(false);
    expect(characterDirty({ ...baseline, description: "Haunted.\n\n" }, baseline)).toBe(false);
    expect(characterDirty({ ...baseline, className: "Cleric" }, baseline)).toBe(true);
  });

  test("a new character starts empty and is dirty once anything is typed", () => {
    const baseline = characterDraft(null);
    expect(baseline).toEqual({ name: "", className: "", description: "" });
    expect(characterDirty(baseline, baseline)).toBe(false);
    expect(characterDirty({ ...baseline, description: "x" }, baseline)).toBe(true);
  });

  test("a character needs a name", () => {
    expect(characterProblem({ name: "  ", className: "", description: "" })).toBe("Give the character a name.");
    expect(characterProblem({ name: "Van Richten", className: "", description: "" })).toBeNull();
    expect(cleanCharacter({ name: " A ", className: " B ", description: "\nC\n" })).toEqual({ name: "A", className: "B", description: "C" });
  });

  test("the story is dirty when it differs beyond surrounding whitespace", () => {
    expect(storyDirty("The party arrived.\n", "The party arrived.")).toBe(false);
    expect(storyDirty("The party left.", "The party arrived.")).toBe(true);
  });

  test("campaign details are dirty when any trimmed field differs, and need a name", async () => {
    const campaign = await createCampaign(makeMemoryFs(), { name: "Curse of Strahd", system: "5e", description: "Mists." });
    const baseline = campaignDetails(campaign);
    expect(detailsDirty({ ...baseline, name: `${baseline.name} ` }, baseline)).toBe(false);
    expect(detailsDirty({ ...baseline, planningPreferences: "Short sessions." }, baseline)).toBe(true);
    expect(detailsProblem({ ...baseline, name: " " })).toBe("Give the campaign a name.");
    expect(cleanDetails({ ...baseline, system: " 5e " }).system).toBe("5e");
  });

  test("the cover counts as an edit only where it is edited", async () => {
    const campaign = await createCampaign(makeMemoryFs(), { name: "Curse of Strahd", system: "5e", description: "Mists." });
    const { cover, ...without } = campaignDetails({ ...campaign, cover: "camp dusk" });
    expect(cover).toBe("camp dusk");
    expect(detailsDirty(without, without)).toBe(false);
    expect("cover" in cleanDetails(without)).toBe(false);
    expect(detailsDirty({ ...without, cover: "" }, { ...without, cover })).toBe(true);
  });
});
