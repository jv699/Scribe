import { LEAVE_MID_TURN } from "../src/chat/controller.ts";
import { describe, expect, test } from "bun:test";
import { ConflictError } from "@scribe/core/platform/fs.ts";
import {
  createCampaign,
  loadCampaign,
  replaceStorySoFar,
  updateCampaignDetails,
  type Campaign,
} from "@scribe/core/store/campaigns.ts";
import { createCharacter, updateCharacter } from "@scribe/core/store/characters.ts";
import {
  CAMPAIGN_GONE,
  campaignDetails,
  characterDirty,
  characterDraft,
  characterProblem,
  cleanCharacter,
  cleanDetails,
  detailsDirty,
  detailsProblem,
  deleteSessionQuestion,
  discardQuestion,
  isConflict,
  leaveQuestions,
  reloadCampaign,
  rereadCampaign,
  saveFailure,
  storyDirty,
} from "../src/campaign/panes.ts";
import { openSpaceWorkspace } from "../src/platform/atproto-fs.ts";
import { makeFakeSpace } from "./helpers/fake-space.ts";

async function openCampaign() {
  const fake = makeFakeSpace();
  const space = await openSpaceWorkspace(fake);
  const fs = space.workspace.campaigns;
  const campaign = await createCampaign(fs, { name: "Curse of Strahd", system: "5e", description: "Mists." });
  return { fake, space, fs, campaign };
}

/** What another device writes: the campaign file with a different story. */
async function storyFromElsewhere(fake: ReturnType<typeof makeFakeSpace>, campaign: Campaign, story: string) {
  const current = (await (await openSpaceWorkspace(fake)).workspace.campaigns.readText(`${campaign.dir}/campaign.md`))!.text;
  const changed = current.replace(/## The Story So Far\n\n/, `## The Story So Far\n\n${story}\n`);
  await fake.otherDevice.writeText(`campaigns/${campaign.dir}/campaign.md`, changed);
}

describe("deleting a session", () => {
  test("names the session, and says what happens to a turn only when one is running", () => {
    const idle = deleteSessionQuestion({ number: 3, title: "The Bell Tower" }, false);
    expect(idle).toStartWith('Delete session 3, "The Bell Tower"? Its notes and conversation move to a trash folder');
    expect(idle).toContain("Story So Far stays");
    expect(deleteSessionQuestion({ number: 3, title: "The Bell Tower" }, true)).toContain("Scribe is still working in it");
  });
});

describe("leaving a view or the chat", () => {
  test("nothing unsaved and no turn running: nothing to ask", () => {
    expect(leaveQuestions({ unsaved: null, stopsChat: true, chatBusy: false })).toEqual([]);
  });

  test("unsaved edits are asked about first, naming the view", () => {
    expect(leaveQuestions({ unsaved: "Story So Far", stopsChat: false, chatBusy: true })).toEqual([
      "Discard your unsaved changes to Story So Far?",
    ]);
  });

  test("a move that replaces a busy chat also asks about the turn, after the edits", () => {
    expect(leaveQuestions({ unsaved: "Characters", stopsChat: true, chatBusy: true })).toEqual([
      discardQuestion("Characters"),
      LEAVE_MID_TURN,
    ]);
  });

  test("showing a view over a busy chat doesn't ask: the chat keeps running, hidden", () => {
    expect(leaveQuestions({ unsaved: null, stopsChat: false, chatBusy: true })).toEqual([]);
  });
});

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
    const { campaign } = await openCampaign();
    const baseline = campaignDetails(campaign);
    expect(detailsDirty({ ...baseline, name: `${baseline.name} ` }, baseline)).toBe(false);
    expect(detailsDirty({ ...baseline, planningPreferences: "Short sessions." }, baseline)).toBe(true);
    expect(detailsProblem({ ...baseline, name: " " })).toBe("Give the campaign a name.");
    expect(cleanDetails({ ...baseline, system: " 5e " }).system).toBe("5e");
  });
});

describe("refused saves", () => {
  test("a store's stale-copy refusal and a backend conflict are both conflicts", () => {
    expect(isConflict(new ConflictError("x changed"))).toBe(true);
    expect(isConflict(new Error("The story changed on disk; reload before saving."))).toBe(true);
    expect(isConflict(new Error("Character changed on disk; reload before removing."))).toBe(true);
    expect(isConflict(new Error("Campaign folder is unavailable."))).toBe(false);
  });

  test("a conflict says nothing was saved, offers a reload, and warns it replaces the draft", () => {
    const failure = saveFailure(new Error("Campaign details changed on disk; reload before saving."), "The campaign settings");
    expect(failure.conflict).toBe(true);
    expect(failure.message).toStartWith("The campaign settings changed somewhere else");
    expect(failure.message).toContain("nothing was saved");
    expect(failure.message).toContain("Reloading replaces your edits here");
  });

  test("a refused removal says so, with no draft to warn about", () => {
    const failure = saveFailure(new Error("Character changed on disk; reload before removing."), "This character", {
      action: "removed",
      replacesEdits: false,
    });
    expect(failure.message).toContain("nothing was removed");
    expect(failure.message).not.toContain("replaces your edits");
  });

  test("the store's heading guidance is shown as the store words it", async () => {
    const { fs, campaign } = await openCampaign();
    const error = await replaceStorySoFar(fs, campaign, "Opening\n\n## Session 1", campaign.storySoFar).catch((e: unknown) => e);
    const failure = saveFailure(error, "The story");
    expect(failure.conflict).toBe(false);
    expect(failure.message).toBe("Not saved: Use ### or deeper headings within campaign content; ## headings separate campaign sections.");
  });
});

describe("conflicts end to end on the Space backend", () => {
  test("a story changed on another device refuses the save, and a reload shows theirs", async () => {
    const { fake, space, fs, campaign } = await openCampaign();
    const baseline = campaign.storySoFar;
    await storyFromElsewhere(fake, campaign, "They reached Vallaki.");

    const error = await replaceStorySoFar(fs, campaign, "Mine.", baseline).catch((e: unknown) => e);
    expect(saveFailure(error, "The story").conflict).toBe(true);
    // Nothing of ours was written.
    expect((await loadCampaign(fs, campaign.dir))?.storySoFar).toBe("They reached Vallaki.");

    await reloadCampaign(space, campaign);
    expect(campaign.storySoFar).toBe("They reached Vallaki.");
    // Saving from the reloaded story now works.
    await replaceStorySoFar(fs, campaign, "They reached Vallaki. Then Krezk.", campaign.storySoFar);
    expect(campaign.storySoFar).toBe("They reached Vallaki. Then Krezk.");
  });

  test("settings saved against a stale copy are refused; reloading picks up the other device's", async () => {
    const { fake, space, fs, campaign } = await openCampaign();
    const baseline = campaignDetails(campaign);
    // Another device renames it.
    const text = (await fs.readText(`${campaign.dir}/campaign.md`))!.text.replace("name: Curse of Strahd", "name: Death House");
    await fake.otherDevice.writeText(`campaigns/${campaign.dir}/campaign.md`, text);
    await space.refresh();

    const error = await updateCampaignDetails(fs, campaign, { ...baseline, system: "5e (2024)" }, baseline).catch((e: unknown) => e);
    expect(saveFailure(error, "The campaign settings").conflict).toBe(true);
    expect(campaign.name).toBe("Curse of Strahd");

    await reloadCampaign(space, campaign);
    expect(campaign.name).toBe("Death House");
  });

  test("a character changed on another device refuses the edit as a conflict", async () => {
    const { fake, fs, campaign } = await openCampaign();
    const ireena = await createCharacter(fs, campaign, { name: "Ireena", className: "", description: "" });
    await fake.otherDevice.writeText(`campaigns/${ireena.path}`, "---\nname: Ireena Kolyana\nclass:\n---\n");

    const error = await updateCharacter(fs, campaign, ireena, { name: "Ireena", className: "Noble", description: "" }).catch(
      (e: unknown) => e,
    );
    expect(isConflict(error)).toBe(true);
  });

  test("re-reading updates the same campaign object the page holds", async () => {
    const { space, fs, campaign } = await openCampaign();
    const elsewhere = (await loadCampaign(fs, campaign.dir))!;
    await replaceStorySoFar(fs, elsewhere, "Appended by the agent.", "");
    expect(campaign.storySoFar).toBe("");
    expect(await rereadCampaign(space, campaign)).toBe(true);
    expect(campaign.storySoFar).toBe("Appended by the agent.");
  });

  test("a campaign deleted elsewhere can't be reloaded, and says so", async () => {
    const { fake, space, campaign } = await openCampaign();
    await fake.otherDevice.remove(`campaigns/${campaign.dir}/campaign.md`);
    await expect(reloadCampaign(space, campaign)).rejects.toThrow(CAMPAIGN_GONE);
  });
});
