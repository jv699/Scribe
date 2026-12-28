import { LEAVE_ENDED_CHAT, LEAVE_MID_TURN } from "../src/chat/leave.ts";
import { describe, expect, test } from "bun:test";
import { ConflictError, isConflict } from "@scribe/core/platform/fs.ts";
import {
  createCampaign,
  loadCampaign,
  replaceStorySoFar,
  rereadCampaign,
  updateCampaignDetails,
  type Campaign,
} from "@scribe/core/store/campaigns.ts";
import { campaignDetails } from "@scribe/core/campaign-edits.ts";
import { createCharacter, updateCharacter } from "@scribe/core/store/characters.ts";
import {
  CAMPAIGN_GONE,
  deleteCampaignQuestion,
  deleteSessionQuestion,
  discardQuestion,
  leaveQuestions,
  moveLoses,
  PANE_IDLE,
  relistOnReload,
  reloadCampaign,
  reloadFailure,
  runEdit,
  saveFailure,
  type PaneStatus,
} from "../src/campaign/panes.ts";
import { openChatLog } from "@scribe/core/store/chat-log.ts";
import { INLINE_TEXT_LIMIT } from "../src/platform/nsid.ts";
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

describe("deleting a campaign", () => {
  test("names the campaign, says where it goes, and mentions a turn only when one is running", () => {
    const idle = deleteCampaignQuestion({ name: "Curse of Strahd" }, false);
    expect(idle).toStartWith('Delete the campaign "Curse of Strahd"? All its sessions');
    expect(idle).toContain("move to a trash folder in your account");
    expect(idle).not.toContain("still working");
    expect(deleteCampaignQuestion({ name: "Curse of Strahd" }, true)).toContain("Scribe is still working in it");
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

  test("once the sign-in has ended, replacing a chat says what goes with it, never that it is kept", () => {
    expect(leaveQuestions({ unsaved: "Characters", stopsChat: true, chatBusy: true, chatLost: true })).toEqual([
      discardQuestion("Characters"),
      LEAVE_ENDED_CHAT,
    ]);
    expect(leaveQuestions({ unsaved: null, stopsChat: false, chatBusy: true, chatLost: true })).toEqual([]);
  });
});

describe("what a move takes off a campaign's page", () => {
  const at = (rest: { session?: string; pane?: "characters" | "story" | "settings" } = {}) => ({ kind: "campaign" as const, id: "abc", ...rest });

  test("the chat stays for the campaign's page and its views, and goes for another session", () => {
    for (const next of [at(), at({ pane: "settings" }), at({ session: "s3" }), at({ session: "s3", pane: "story" })])
      expect(moveLoses(at({ session: "s3" }), next, "s3").chat).toBe(false);
    expect(moveLoses(at({ session: "s3" }), at({ session: "s4" }), "s3").chat).toBe(true);
    // From the campaign's page, where it is out of sight.
    expect(moveLoses(at(), at({ session: "s4" }), "s3").chat).toBe(true);
    expect(moveLoses(at(), at({ session: "s4" }), null).chat).toBe(false);
  });

  test("a view stays beside the chat from one session to another, and its edits go with it otherwise", () => {
    const beside = at({ session: "s3", pane: "characters" });
    expect(moveLoses(beside, at({ session: "s4", pane: "characters" }), "s3").pane).toBe(false);
    for (const next of [at({ session: "s3" }), at({ session: "s3", pane: "story" }), at({ pane: "characters" }), at()])
      expect(moveLoses(beside, next, "s3").pane).toBe(true);
  });

  test("leaving the campaign, or the app, takes both", () => {
    for (const next of [undefined, { kind: "home" } as const, { ...at({ session: "s3" }), id: "xyz" }])
      expect(moveLoses(at({ session: "s3" }), next, "s3")).toEqual({ pane: true, chat: true });
  });
});

describe("refused saves", () => {
  test("a conflict says nothing was saved, offers a reload, and warns it replaces the draft", () => {
    const failure = saveFailure(new ConflictError("changed"), "The campaign settings");
    expect(failure.conflict).toBe(true);
    expect(failure.message).toStartWith("The campaign settings changed somewhere else");
    expect(failure.message).toContain("nothing was saved");
    expect(failure.message).toContain("Reloading replaces your edits here");
  });

  test("a refused removal says so, with no draft to warn about", () => {
    const failure = saveFailure(new ConflictError("changed"), "This character", {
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

describe("a view's save, removal or reload", () => {
  const refused = (error: unknown) => saveFailure(error, "The story");

  test("is busy with the last result put away, then says what it did", async () => {
    const shown: PaneStatus[] = [];
    await runEdit((status) => shown.push(status), async () => "Saved.", refused);
    expect(shown).toEqual([
      { busy: true, failure: null, notice: null },
      { busy: false, failure: null, notice: "Saved." },
    ]);
  });

  test("refused, it is free again and says why", async () => {
    const shown: PaneStatus[] = [];
    await runEdit((status) => shown.push(status), () => Promise.reject(new ConflictError("changed")), refused);
    expect(shown.at(-1)).toEqual({ busy: false, failure: refused(new ConflictError("changed")), notice: null });
  });

  test("a reload keeps the conflict up while it runs, and offers itself again when it fails", async () => {
    const shown: PaneStatus[] = [];
    const conflict: PaneStatus = { ...PANE_IDLE, failure: refused(new ConflictError("changed")) };
    await runEdit((status) => shown.push(status), () => Promise.reject(new Error("offline")), reloadFailure, conflict);
    expect(shown).toEqual([
      { ...conflict, busy: true },
      { busy: false, failure: { conflict: true, message: "Couldn't reload: offline" }, notice: null },
    ]);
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
    const { fs, campaign } = await openCampaign();
    const elsewhere = (await loadCampaign(fs, campaign.dir))!;
    await replaceStorySoFar(fs, elsewhere, "Appended by the agent.", "");
    expect(campaign.storySoFar).toBe("");
    expect(await rereadCampaign(fs, campaign)).toBe(true);
    expect(campaign.storySoFar).toBe("Appended by the agent.");
  });

  test("a campaign deleted elsewhere can't be reloaded, and says so", async () => {
    const { fake, space, campaign } = await openCampaign();
    await fake.otherDevice.remove(`campaigns/${campaign.dir}/campaign.md`);
    await expect(reloadCampaign(space, campaign)).rejects.toThrow(CAMPAIGN_GONE);
  });

  test("a campaign whose file couldn't be downloaded isn't taken for a deleted one", async () => {
    const { fake, campaign } = await openCampaign();
    await storyFromElsewhere(fake, campaign, "x".repeat(INLINE_TEXT_LIMIT));
    const space = await openSpaceWorkspace(fake);
    fake.failNext("getBlob", new Error("network down"));
    await expect(rereadCampaign(space.workspace.campaigns, campaign)).rejects.toThrow("network down");
    expect(campaign.name).toBe("Curse of Strahd");
    expect(await rereadCampaign(space.workspace.campaigns, campaign)).toBe(true);
  });

  test("a reloaded conversation is the one saved now, not the one this page last listed", async () => {
    const { fake, space, fs, campaign } = await openCampaign();
    const said = (...contents: string[]) => contents.map((content) => ({ role: "user" as const, content }));
    const mine = relistOnReload(openChatLog(fs, campaign.dir, 1, "plan"), space.refresh);
    expect(await mine.load()).toEqual([]);
    const theirs = openChatLog((await openSpaceWorkspace(fake)).workspace.campaigns, campaign.dir, 1, "plan");
    await theirs.save(said("one"));
    expect(isConflict(await mine.save(said("mine")).catch((e: unknown) => e))).toBe(true);
    // The other device goes on after the refusal.
    await theirs.save(said("one", "two"));
    expect(await mine.load()).toEqual(said("one", "two"));
    await mine.save(said("one", "two", "mine"));
    expect(await theirs.load().then(() => fake.snapshot().find((r) => r.path.endsWith(".jsonl"))!.record.text)).toContain("mine");
  });
});
