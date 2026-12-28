import { describe, expect, test } from "bun:test";
import { ConflictError, type Workspace } from "@scribe/core/platform/fs.ts";
import { describeScribeFsContract } from "@scribe/core/testing/fs-contract.ts";
import { describeStoreContract } from "@scribe/core/testing/store-contract.ts";
import { createCampaign, listCampaigns, loadCampaign, readCampaign, trashCampaign } from "@scribe/core/store/campaigns.ts";
import { createCharacter, trashCharacter } from "@scribe/core/store/characters.ts";
import { openChatLog } from "@scribe/core/store/chat-log.ts";
import { listOneshots, saveOneshot, trashOneshot } from "@scribe/core/store/oneshots.ts";
import { countUnread, createSession, listSessions, readSessionNotes, trashSession, writeSessionNotes } from "@scribe/core/store/sessions.ts";
import { openSpaceWorkspace, recordKeyFor } from "../src/platform/atproto-fs.ts";
import { memoryBlobCache } from "../src/platform/blob-cache.ts";
import { INLINE_TEXT_LIMIT } from "../src/platform/nsid.ts";
import { makeFakeSpace } from "./helpers/fake-space.ts";

/** Prompt overrides read from the config store, as the memory workspace does. */
const overridesFromConfig = async (ref: string, workspace: Workspace): Promise<string | null> =>
  (await workspace.config.readText(ref).catch(() => null))?.text ?? null;

describeScribeFsContract("atproto (fake Space)", async () => {
  const { workspace } = await openSpaceWorkspace(makeFakeSpace());
  return { fs: workspace.campaigns };
});

describeStoreContract("atproto (fake Space)", async () => {
  const { workspace } = await openSpaceWorkspace(makeFakeSpace(), { readPromptOverride: overridesFromConfig });
  let count = 0;
  return {
    workspace,
    placeOverride: async (text) => {
      const ref = `overrides/core-${++count}.md`;
      await workspace.config.writeText(ref, text);
      return ref;
    },
  };
});

describe("atproto backend", () => {
  test("another device changing a file after open makes a check-and-write a conflict that changes nothing", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    const version = await fs.writeText("CoS/campaign.md", "mine");
    await space.otherDevice.writeText("campaigns/CoS/campaign.md", "theirs");
    const before = space.snapshot();

    await expect(fs.writeText("CoS/campaign.md", "stale edit", { expected: version })).rejects.toBeInstanceOf(ConflictError);
    expect(space.snapshot()).toEqual(before);
    expect(space.calls.uploadBlob + space.calls.put + space.calls.create).toBe(1);
    // The refused write looked, so the next read shows what is there now.
    expect((await fs.readText("CoS/campaign.md"))?.text).toBe("theirs");
  });

  test("another device deleting a file after open makes a check-and-write a conflict that recreates nothing", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    const version = await fs.writeText("CoS/campaign.md", "mine");
    await space.otherDevice.remove("campaigns/CoS/campaign.md");

    await expect(fs.writeText("CoS/campaign.md", "edit", { expected: version })).rejects.toBeInstanceOf(ConflictError);
    expect(space.snapshot()).toEqual([]);
    expect(await fs.readText("CoS/campaign.md")).toBeNull();
  });

  test("another device creating at the same name makes an exclusive create a conflict", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    await space.otherDevice.writeText("oneshots/ritual.md", "theirs");

    // The index hasn't seen it, so only the atomic create can catch it.
    await expect(workspace.oneshots.writeText("ritual.md", "mine", { expected: null })).rejects.toBeInstanceOf(ConflictError);
    expect(space.snapshot().map(({ path, record }) => [path, record.text])).toEqual([["oneshots/ritual.md", "theirs"]]);
    expect((await workspace.oneshots.readText("ritual.md"))?.text).toBe("theirs");
  });

  test("deleting takes along what another device wrote since, short or long", async () => {
    for (const theirs of ["Two pages of new notes.", "x".repeat(INLINE_TEXT_LIMIT + 1)]) {
      const space = makeFakeSpace();
      const { workspace } = await openSpaceWorkspace(space);
      const fs = workspace.campaigns;
      const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
      const session = await createSession(fs, campaign, "One");
      // Read here first, so this page holds the older copy.
      await fs.readText(session.path);
      await space.otherDevice.writeText(`campaigns/${session.path}`, theirs);

      await trashSession(fs, campaign, session);
      expect(await listSessions(fs, campaign)).toEqual([]);
      expect((await fs.readText("CoS/.scribe/trash/001-one.md"))?.text).toBe(theirs);
      const reloaded = (await openSpaceWorkspace(space)).workspace.campaigns;
      expect((await reloaded.readText("CoS/.scribe/trash/001-one.md"))?.text).toBe(theirs);
    }
  });

  test("a move that can't look at the server first changes nothing", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    await workspace.campaigns.writeText("a.md", "text");
    const before = space.snapshot();
    space.failNext("get", new Error("network down"));
    await expect(workspace.campaigns.move("a.md", "b.md")).rejects.toThrow("network down");
    expect(space.snapshot()).toEqual(before);
    expect((await workspace.campaigns.readText("a.md"))?.text).toBe("text");
  });

  test("a conversation that couldn't be downloaded is an error, and is whole again once it can be", async () => {
    const space = makeFakeSpace();
    const messages = [{ role: "user" as const, content: "x".repeat(INLINE_TEXT_LIMIT + 1) }];
    const first = (await openSpaceWorkspace(space)).workspace.campaigns;
    const campaign = await createCampaign(first, { name: "CoS", system: "5e", description: "" });
    await openChatLog(first, campaign.dir, 1, "plan").save(messages);

    const fs = (await openSpaceWorkspace(space)).workspace.campaigns;
    space.failNext("getBlob", new Error("network down"));
    await expect(openChatLog(fs, campaign.dir, 1, "plan").load()).rejects.toThrow("network down");
    expect(await openChatLog(fs, campaign.dir, 1, "plan").load()).toEqual(messages);
  });

  test("a save whose reply was lost doesn't pass for another device's", async () => {
    const space = makeFakeSpace();
    const fs = (await openSpaceWorkspace(space)).workspace.campaigns;
    const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
    const log = openChatLog(fs, campaign.dir, 1, "plan");
    const said = (...contents: string[]) => contents.map((content) => ({ role: "user" as const, content }));
    space.loseReply("create", new Error("connection reset"));
    await expect(log.save(said("one"))).rejects.toThrow("connection reset");
    space.loseReply("put", new Error("connection reset"));
    await expect(log.save(said("one", "two"))).rejects.toThrow("connection reset");
    await log.save(said("one", "two", "three"));

    // The other device's save is still told from this page's own.
    const theirs = openChatLog((await openSpaceWorkspace(space)).workspace.campaigns, campaign.dir, 1, "plan");
    await theirs.load();
    await theirs.save(said("one", "two", "three", "theirs"));
    await expect(log.save(said("one", "two", "three", "mine"))).rejects.toThrow("changed somewhere else");
    // No refresh is needed to see it.
    expect(await log.load()).toEqual(said("one", "two", "three", "theirs"));
  });

  test("sessions made on two devices, or after a lost reply, get their own numbers", async () => {
    const space = makeFakeSpace();
    const mine = (await openSpaceWorkspace(space)).workspace.campaigns;
    const campaign = await createCampaign(mine, { name: "CoS", system: "5e", description: "" });
    const theirs = (await openSpaceWorkspace(space)).workspace.campaigns;
    const theirCampaign = (await loadCampaign(theirs, campaign.dir))!;

    expect((await createSession(theirs, theirCampaign, "Theirs")).number).toBe(1);
    expect((await createSession(mine, campaign, "Mine")).number).toBe(2);

    // The number was taken, but this page never heard: trying again takes the next.
    space.loseReply("put", new Error("connection reset"));
    await expect(createSession(mine, campaign, "Lost")).rejects.toThrow("connection reset");
    expect((await createSession(mine, campaign, "Lost")).number).toBe(4);
    // The session was made, but this page never heard.
    space.loseReply("create", new Error("connection reset"));
    await expect(createSession(mine, campaign, "Unheard")).rejects.toThrow("connection reset");
    expect((await createSession(mine, campaign, "Unheard")).number).toBe(6);

    const all = (await openSpaceWorkspace(space)).workspace.campaigns;
    expect((await listSessions(all, campaign)).map((session) => session.number)).toEqual([1, 2, 4, 5, 6]);
  });

  test("deleting a session takes along notes and a conversation too long to be inline, without downloading them", async () => {
    const space = makeFakeSpace();
    const long = "x".repeat(INLINE_TEXT_LIMIT + 1);
    const first = (await openSpaceWorkspace(space)).workspace.campaigns;
    const campaign = await createCampaign(first, { name: "CoS", system: "5e", description: "" });
    const session = await createSession(first, campaign, "One");
    await writeSessionNotes(first, session, long, await readSessionNotes(first, session));
    await openChatLog(first, campaign.dir, 1, "plan").save([{ role: "user", content: long }]);

    // A new page: nothing is cached, and every download would fail.
    const { workspace } = await openSpaceWorkspace(space);
    space.getBlob = () => Promise.reject(new Error("network down"));
    await trashSession(workspace.campaigns, campaign, session);
    expect((await workspace.campaigns.list("CoS/.scribe")).map((entry) => entry.name)).toEqual(["trash"]);
    expect((await workspace.campaigns.list("CoS/.scribe/trash")).map((entry) => entry.name).sort()).toEqual([
      "001-one.md",
      "plan-session-001.jsonl",
    ]);
  });

  test("large text goes to a blob and round-trips; text at the limit stays inline", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.sources;
    const large = `${"é".repeat(INLINE_TEXT_LIMIT / 2)}tail\n`;
    const atLimit = "x".repeat(INLINE_TEXT_LIMIT);

    const version = await fs.writeText("5e/extracted/phb.md", large);
    await fs.writeText("5e/extracted/small.md", atLimit);
    const [big, small] = space.snapshot();
    expect(big?.record.text).toBeUndefined();
    expect(big?.record.blob).toBeDefined();
    expect(small?.record.text).toBe(atLimit);
    expect(space.calls.uploadBlob).toBe(1);

    expect(await fs.readText("5e/extracted/phb.md")).toEqual({ text: large, version });
    expect(new TextDecoder().decode((await fs.readBytes("5e/extracted/phb.md"))!)).toBe(large);
    const entry = (await fs.list("5e/extracted")).find((e) => e.name === "phb.md");
    expect(entry?.size).toBe(new TextEncoder().encode(large).length);

    // A reload reads it from the blob.
    const reloaded = await openSpaceWorkspace(space);
    expect((await reloaded.workspace.sources.readText("5e/extracted/phb.md"))?.text).toBe(large);
  });

  test("a reload sees every file, empty folders included, with the same versions and stamps", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    await workspace.campaigns.writeText("CoS/campaign.md", "c");
    await workspace.campaigns.makeDir("CoS/sessions");
    await workspace.campaigns.makeDir("CoS/.scribe");
    await workspace.sources.writeBytes("5e/phb.pdf", new Uint8Array([37, 80, 68, 70, 0, 255]));
    await workspace.config.writeText("instructions.md", "Be brief.");

    const reloaded = (await openSpaceWorkspace(space)).workspace;
    for (const [store, dir] of [
      ["campaigns", ""],
      ["campaigns", "CoS"],
      ["campaigns", "CoS/sessions"],
      ["sources", "5e"],
      ["config", ""],
    ] as const) {
      const sorted = async (ws: Workspace) => (await ws[store].list(dir)).sort((a, b) => a.name.localeCompare(b.name));
      expect(await sorted(reloaded)).toEqual(await sorted(workspace));
    }
    expect((await reloaded.campaigns.list("CoS")).map((e) => e.name).sort()).toEqual([".scribe", "campaign.md", "sessions"]);
    expect(await reloaded.campaigns.readText("CoS/campaign.md")).toEqual((await workspace.campaigns.readText("CoS/campaign.md"))!);
    expect(await reloaded.sources.readBytes("5e/phb.pdf")).toEqual(new Uint8Array([37, 80, 68, 70, 0, 255]));
  });

  test("reads and listings make no Space calls after open", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    await workspace.campaigns.writeText("CoS/campaign.md", "c");
    await workspace.campaigns.writeBytes("CoS/map.pdf", new Uint8Array([1, 2, 3]));

    const reloaded = (await openSpaceWorkspace(space)).workspace;
    space.resetCalls();
    await reloaded.campaigns.readText("CoS/campaign.md");
    await reloaded.campaigns.readBytes("CoS/campaign.md");
    await reloaded.campaigns.readText("CoS/missing.md");
    await reloaded.campaigns.list("");
    await reloaded.campaigns.list("CoS");
    await reloaded.campaigns.list("nowhere");
    await reloaded.oneshots.list("");
    expect(space.totalCalls()).toBe(0);

    // A blob is the one thing a read fetches.
    await reloaded.campaigns.readBytes("CoS/map.pdf");
    expect(space.calls.getBlob).toBe(1);
    expect(space.totalCalls()).toBe(1);
  });

  test("notes and a campaign whose download fails aren't taken for gone", async () => {
    const space = makeFakeSpace();
    const first = (await openSpaceWorkspace(space)).workspace.campaigns;
    const campaign = await createCampaign(first, { name: "CoS", system: "", description: "x".repeat(INLINE_TEXT_LIMIT + 1) });
    await createSession(first, campaign, "Short");
    const long = await createSession(first, campaign, "Long");
    await writeSessionNotes(first, long, "x".repeat(INLINE_TEXT_LIMIT + 1), await readSessionNotes(first, long));

    const fs = (await openSpaceWorkspace(space)).workspace.campaigns;
    space.failNext("getBlob", new Error("offline"));
    await expect(readCampaign(fs, "CoS")).rejects.toThrow("offline");
    expect((await readCampaign(fs, "CoS"))?.name).toBe("CoS");
    expect(await readCampaign(fs, "Nowhere")).toBeNull();

    space.failNext("getBlob", new Error("offline"));
    const listed = await listSessions(fs, campaign);
    expect([listed.map(({ title }) => title), await countUnread(fs, campaign, listed)]).toEqual([["Short"], 1]);
    const again = await listSessions(fs, campaign);
    expect([again.length, await countUnread(fs, campaign, again)]).toEqual([2, 0]);
  });

  test("a cached blob isn't fetched twice, and a blob written here isn't fetched at all", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    await workspace.sources.writeBytes("5e/phb.pdf", new Uint8Array([9, 8, 7]));
    await workspace.sources.readBytes("5e/phb.pdf");
    expect(space.calls.getBlob).toBe(0);

    const cache = memoryBlobCache();
    const reloaded = (await openSpaceWorkspace(space, { blobCache: cache })).workspace;
    await Promise.all([reloaded.sources.readBytes("5e/phb.pdf"), reloaded.sources.readBytes("5e/phb.pdf")]);
    await reloaded.sources.readBytes("5e/phb.pdf");
    expect(space.calls.getBlob).toBe(1);

    // The cache outlives the page's index: a reload sharing it fetches nothing.
    const again = (await openSpaceWorkspace(space, { blobCache: cache })).workspace;
    expect(await again.sources.readBytes("5e/phb.pdf")).toEqual(new Uint8Array([9, 8, 7]));
    expect(space.calls.getBlob).toBe(1);
  });

  test("a move is one batch, and a failed one leaves both paths as they were", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    await fs.writeText("CoS/sessions/001-a.md", "session");
    await fs.writeText("CoS/.scribe/trash/001-a.md", "older trash");
    const before = space.snapshot();
    const listings = async () => [await fs.list("CoS/sessions"), await fs.list("CoS/.scribe/trash")];
    const listedBefore = await listings();

    space.failNext("applyWrites", new Error("network down"));
    await expect(fs.move("CoS/sessions/001-a.md", "CoS/.scribe/trash/001-a.md")).rejects.toThrow("network down");
    expect(space.snapshot()).toEqual(before);
    expect(await listings()).toEqual(listedBefore);
    expect((await fs.readText("CoS/sessions/001-a.md"))?.text).toBe("session");
    expect((await fs.readText("CoS/.scribe/trash/001-a.md"))?.text).toBe("older trash");

    space.resetCalls();
    await fs.move("CoS/sessions/001-a.md", "CoS/.scribe/trash/001-a.md");
    // One look at what is there now, then the batch.
    expect(space.calls.get).toBe(1);
    expect(space.totalCalls()).toBe(2);
    expect(space.calls.applyWrites).toBe(1);
    expect(space.snapshot().map(({ path, record }) => [path, record.text])).toEqual([["campaigns/CoS/.scribe/trash/001-a.md", "session"]]);
  });

  test("moving a file kept in a blob takes the blob along, without uploading it again", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const large = "x".repeat(INLINE_TEXT_LIMIT + 1);
    await workspace.sources.writeText("5e/phb.md", large);

    await workspace.sources.move("5e/phb.md", "5e/extracted/phb.md");
    expect(space.calls.uploadBlob).toBe(1);
    const reloaded = (await openSpaceWorkspace(space)).workspace.sources;
    expect((await reloaded.readText("5e/extracted/phb.md"))?.text).toBe(large);
    expect(await reloaded.readText("5e/phb.md")).toBeNull();
  });

  test("a move onto a name another device just took is a conflict, and changes nothing", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    await fs.writeText("a.md", "mine");
    await space.otherDevice.writeText("campaigns/b.md", "theirs");
    const before = space.snapshot();

    await expect(fs.move("a.md", "b.md")).rejects.toBeInstanceOf(ConflictError);
    expect(space.snapshot()).toEqual(before);
    expect((await fs.readText("a.md"))?.text).toBe("mine");
    expect((await fs.readText("b.md"))?.text).toBe("theirs");
  });

  test("moving a file another device just removed is a conflict, and the index learns it's gone", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    await fs.writeText("CoS/sessions/001-a.md", "session");
    await space.otherDevice.remove("campaigns/CoS/sessions/001-a.md");

    await expect(fs.move("CoS/sessions/001-a.md", "CoS/.scribe/trash/001-a.md")).rejects.toBeInstanceOf(ConflictError);
    expect(await fs.readText("CoS/sessions/001-a.md")).toBeNull();
    expect(space.snapshot()).toEqual([]);
  });

  test("moving a folder is one listing and one batch, and takes along what another device wrote in it", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    const large = "x".repeat(INLINE_TEXT_LIMIT + 1);
    await fs.writeText("CoS/campaign.md", "campaign");
    await fs.writeText("CoS/.scribe/plan.jsonl", large);
    await space.otherDevice.writeText("campaigns/CoS/sessions/001-a.md", "from my phone");

    space.resetCalls();
    await fs.moveDir("CoS", ".scribe/trash/CoS");
    expect(space.calls).toMatchObject({ listAll: 1, applyWrites: 1 });
    expect(space.totalCalls()).toBe(2);
    const paths = [".scribe/plan.jsonl", "campaign.md", "sessions/001-a.md"].map((path) => `campaigns/.scribe/trash/CoS/${path}`);
    expect(space.snapshot().map(({ path }) => path).sort()).toEqual(paths);
    const reloaded = (await openSpaceWorkspace(space)).workspace.campaigns;
    expect((await reloaded.readText(".scribe/trash/CoS/.scribe/plan.jsonl"))?.text).toBe(large);
  });

  test("a folder too big for one batch goes in several, each within what the Space takes", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    const campaign = await createCampaign(fs, { name: "CoS", system: "", description: "" });
    for (let i = 0; i < 120; i++) await fs.writeText(`CoS/sessions/${i}.md`, "short");
    // Every quote is two bytes in a request.
    for (let i = 0; i < 5; i++) await fs.writeText(`CoS/.scribe/${i}.jsonl`, '"'.repeat(200 * 1024));

    const batches: Array<{ writes: number; bytes: number; paths: string[] }> = [];
    const { applyWrites } = space;
    space.applyWrites = (writes) => {
      batches.push({
        writes: writes.length,
        bytes: new TextEncoder().encode(JSON.stringify(writes)).length,
        paths: writes.flatMap((write) => (write.op === "delete" ? [] : [write.value.path])),
      });
      return applyWrites(writes);
    };
    await trashCampaign(fs, campaign);
    expect(batches.length).toBeGreaterThan(2);
    for (const { writes, bytes } of batches) {
      expect(writes).toBeLessThanOrEqual(200);
      expect(bytes).toBeLessThan(900 * 1024);
    }
    // What makes it a campaign goes first.
    expect(batches[0]!.paths).toContain("campaigns/.scribe/trash/CoS/campaign.md");
    expect(space.snapshot().every(({ path }) => path.startsWith("campaigns/.scribe/trash/CoS"))).toBe(true);
  });

  /** A Space with something deleted of every kind, and something like it kept. */
  async function withTrash() {
    const space = makeFakeSpace();
    const blobCache = memoryBlobCache();
    const opened = await openSpaceWorkspace(space, { blobCache });
    const { campaigns, oneshots } = opened.workspace;
    const kept = await createCampaign(campaigns, { name: "Trash", system: "", description: "" });
    await openChatLog(campaigns, kept.dir, (await createSession(campaigns, kept, "Kept")).number, "plan").save([{ role: "user", content: "hi" }]);
    await createCharacter(campaigns, kept, { name: "Ismark", className: "", description: "" });
    await saveOneshot(oneshots, { title: "Kept", content: "Kept." });
    const before = space.snapshot().map(({ path }) => path);

    const session = await createSession(campaigns, kept, "Gone");
    await openChatLog(campaigns, kept.dir, session.number, "plan").save([{ role: "user", content: "x".repeat(INLINE_TEXT_LIMIT) }]);
    await trashSession(campaigns, kept, session);
    await trashCharacter(campaigns, kept, await createCharacter(campaigns, kept, { name: "Mara", className: "", description: "" }));
    await saveOneshot(oneshots, { title: "Gone", content: "Gone." });
    await trashOneshot(oneshots, (await listOneshots(oneshots)).find(({ slug }) => slug === "gone")!);
    await trashCampaign(campaigns, await createCampaign(campaigns, { name: "Gone", system: "", description: "" }));
    return { space, blobCache, before, ...opened };
  }

  test("emptying the trash deletes everything that was deleted, and nothing else", async () => {
    const { space, blobCache, before, workspace, trash, emptyTrash } = await withTrash();
    const inTrash = space.snapshot().filter(({ path }) => !before.includes(path));
    const long = inTrash.find(({ record }) => record.blob)!;
    await workspace.campaigns.readText(long.path.slice("campaigns/".length));
    expect(await blobCache.get(long.cid)).not.toBeNull();
    // The session, its chat, the character, the plan and the campaign; folder markers aren't files.
    expect(trash()).toEqual({ files: 5, bytes: inTrash.reduce((sum, { record }) => sum + record.size, 0) });

    await emptyTrash();
    expect(space.snapshot().map(({ path }) => path)).toEqual(before);
    expect(await workspace.campaigns.list(".scribe/trash")).toEqual([]);
    expect(await blobCache.get(long.cid)).toBeNull();
    expect(trash()).toEqual({ files: 0, bytes: 0 });

    space.resetCalls();
    await emptyTrash();
    expect(space.totalCalls()).toBe(0);
  });

  test("emptying the trash goes on when another device got to some of it, and leaves what that device adds", async () => {
    const { space, before, emptyTrash } = await withTrash();
    await space.otherDevice.remove("campaigns/.scribe/trash/Gone/campaign.md");
    await space.otherDevice.writeText("campaigns/.scribe/trash/New/campaign.md", "not asked about");
    await emptyTrash();
    expect(space.snapshot().map(({ path }) => path)).toEqual([...before, "campaigns/.scribe/trash/New/campaign.md"].sort((a, b) => a.localeCompare(b)));
  });

  test("emptying the trash leaves what was still on its way there when it was asked for", async () => {
    const { space, before, workspace, emptyTrash } = await withTrash();
    const moving = workspace.oneshots.move("kept.md", ".scribe/trash/kept.md");
    await Promise.all([moving, emptyTrash()]);
    const expected = before.map((path) => (path === "oneshots/kept.md" ? "oneshots/.scribe/trash/kept.md" : path));
    expect(space.snapshot().map(({ path }) => path).sort()).toEqual(expected.sort());
  });

  test("a big trash goes in batches the Space takes; one that fails says so, and what is left can be emptied", async () => {
    const space = makeFakeSpace();
    const { workspace, trash, emptyTrash } = await openSpaceWorkspace(space);
    for (let i = 0; i < 450; i++) await workspace.campaigns.writeText(`CoS/.scribe/trash/${i}.md`, "old");
    const sizes: number[] = [];
    const { applyWrites } = space;
    space.applyWrites = async (writes) => {
      sizes.push(writes.length);
      if (sizes.length === 2) throw new Error("offline");
      return applyWrites(writes);
    };
    await expect(emptyTrash()).rejects.toThrow("offline");
    expect(trash().files).toBe(250);
    await emptyTrash();
    expect(space.snapshot()).toEqual([]);
    expect(sizes).toEqual([200, 200, 200, 50]);
  });

  test("a campaign whose deletion fails at the start is as it was; one that fails later is deleted", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    const campaign = await createCampaign(fs, { name: "CoS", system: "", description: "" });
    for (let i = 0; i < 120; i++) await fs.writeText(`CoS/sessions/${i}.md`, "short");
    const before = space.snapshot();

    space.failNext("applyWrites", new Error("network down"));
    await expect(trashCampaign(fs, campaign)).rejects.toThrow("network down");
    expect(space.snapshot()).toEqual(before);
    expect((await listCampaigns(fs)).map((left) => left.name)).toEqual(["CoS"]);

    const { applyWrites } = space;
    space.applyWrites = async (writes) => {
      const cids = await applyWrites(writes);
      space.failNext("applyWrites", new Error("network down"));
      return cids;
    };
    await trashCampaign(fs, campaign);
    expect(await listCampaigns(fs)).toEqual([]);
    // Nothing is lost: what couldn't follow is still there to download.
    expect(space.snapshot()).toHaveLength(before.length);
  });

  test("a deletion whose reply was lost still counts", async () => {
    const space = makeFakeSpace();
    const fs = (await openSpaceWorkspace(space)).workspace.campaigns;
    const campaign = await createCampaign(fs, { name: "CoS", system: "", description: "" });
    const { applyWrites } = space;
    space.applyWrites = async (writes) => {
      await applyWrites(writes);
      throw new Error("connection reset");
    };
    await trashCampaign(fs, campaign);
    expect(await listCampaigns(fs)).toEqual([]);
    expect((await fs.readText(".scribe/trash/CoS/campaign.md"))?.text).toContain("CoS");
  });

  test("refresh picks up what other devices changed", async () => {
    const space = makeFakeSpace();
    const handle = await openSpaceWorkspace(space);
    const fs = handle.workspace.campaigns;
    await fs.writeText("gone.md", "x");
    await space.otherDevice.writeText("campaigns/new/campaign.md", "from my phone");
    await space.otherDevice.makeDir("campaigns/empty");
    await space.otherDevice.remove("campaigns/gone.md");
    expect((await fs.list("")).map((e) => e.name)).toEqual(["gone.md"]);

    await handle.refresh();
    expect((await fs.list("")).map((e) => e.name).sort()).toEqual(["empty", "new"]);
    expect((await fs.readText("new/campaign.md"))?.text).toBe("from my phone");
  });

  test("stores are separate prefixes of one Space, and describe names the file", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    await workspace.campaigns.writeText("Curse of Strahd/campaign.md", "c");
    expect(await workspace.oneshots.list("")).toEqual([]);
    expect(await workspace.oneshots.readText("Curse of Strahd/campaign.md")).toBeNull();
    expect(space.snapshot().map((r) => r.path)).toEqual(["campaigns/Curse of Strahd/campaign.md"]);
    expect(workspace.campaigns.describe("Curse of Strahd/campaign.md")).toBe("campaigns/Curse of Strahd/campaign.md");
    expect(await workspace.readPromptOverride("anything.md")).toBeNull();
  });

  test("a record key is the path's SHA-256, cut to 32 hex characters", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    await workspace.campaigns.writeText("CoS/campaign.md", "c");
    const digest = new Bun.CryptoHasher("sha256").update("campaigns/CoS/campaign.md").digest("hex");
    expect(await recordKeyFor("campaigns/CoS/campaign.md")).toBe(digest.slice(0, 32));
    expect((await space.get(digest.slice(0, 32)))?.value.text).toBe("c");
  });

  test("records outside the stores, under bad paths or under a key not their path's are ignored", async () => {
    const space = makeFakeSpace();
    const modifiedAt = new Date().toISOString();
    await space.put(await recordKeyFor("elsewhere/a.md"), { path: "elsewhere/a.md", text: "x", size: 1, modifiedAt });
    await space.put(await recordKeyFor("campaigns/../x.md"), { path: "campaigns/../x.md", text: "x", size: 1, modifiedAt });
    await space.put("3jzfcijpj2z2a", { path: "campaigns/tid.md", text: "x", size: 1, modifiedAt });
    await space.put(await recordKeyFor("campaigns/ok.md"), { path: "campaigns/ok.md", text: "ok", size: 2, modifiedAt });

    const { workspace } = await openSpaceWorkspace(space);
    expect((await workspace.campaigns.list("")).map((e) => e.name)).toEqual(["ok.md"]);
  });

  test("makeDir writes one marker and is idempotent without calls; a file in the way is refused", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    await workspace.campaigns.makeDir("CoS/sessions");
    await workspace.campaigns.makeDir("CoS/sessions");
    expect(space.calls.create).toBe(1);
    expect(space.snapshot().map(({ path, record }) => [path, record.dir])).toEqual([["campaigns/CoS/sessions", true]]);

    await space.otherDevice.writeText("campaigns/CoS/notes", "a file");
    await expect(workspace.campaigns.makeDir("CoS/notes")).rejects.toThrow("not a safe directory");
    expect(space.snapshot().find((r) => r.path === "campaigns/CoS/notes")?.record.text).toBe("a file");
  });

  test("writes from one page run in order, so two check-and-writes of one version can't both land", async () => {
    const space = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(space);
    const fs = workspace.campaigns;
    const version = await fs.writeText("doc.md", "original");
    const results = await Promise.allSettled([
      fs.writeText("doc.md", "first", { expected: version }),
      fs.writeText("doc.md", "second", { expected: version }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((await fs.readText("doc.md"))?.text).toBe("first");
  });
});
