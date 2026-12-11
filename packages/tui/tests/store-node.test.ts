/**
 * The store on the terminal app's filesystem backend: the shared store
 * contract, then what only a real filesystem can do — symlinks planted where
 * the store looks, and files swapped after they were read.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeStoreContract } from "@scribe/core/testing/store-contract.ts";
import { createCampaign, listCampaigns } from "@scribe/core/store/campaigns.ts";
import { createCharacter, listCharacters, trashCharacter, updateCharacter } from "@scribe/core/store/characters.ts";
import { createSession, listSessions, readSessionNotes } from "@scribe/core/store/sessions.ts";
import { findOneshot, listOneshots, saveOneshot, writeOneshot, writeOneshotMap } from "@scribe/core/store/oneshots.ts";
import { makeNodeFs, type NodeFs } from "../src/platform/node-fs.ts";
import { nodeWorkspace } from "../src/platform/node-workspace.ts";

/** A workspace whose folders all sit in one fresh temp folder. */
async function tempWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), "scribe-store-node-"));
  const workspace = nodeWorkspace(
    {
      campaignsDir: join(dir, "Campaigns"),
      oneshotsDir: join(dir, "One-Shots"),
      sourcesDir: join(dir, "Sources"),
      benchDir: join(dir, "Bench"),
    },
    join(dir, "config"),
  );
  return { dir, workspace };
}

describeStoreContract("node", async () => {
  const { dir, workspace } = await tempWorkspace();
  return { workspace, cleanup: () => rm(dir, { recursive: true, force: true }) };
});

let dir: string;
/** The campaigns store, rooted at `campaignsDir`. */
let fs: NodeFs;
let campaignsDir: string;
let oneshots: NodeFs;
let oneshotsDir: string;

beforeEach(async () => {
  const temp = await tempWorkspace();
  dir = temp.dir;
  fs = temp.workspace.campaigns;
  campaignsDir = fs.root;
  oneshots = temp.workspace.oneshots;
  oneshotsDir = oneshots.root;
  await mkdir(campaignsDir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("characters on disk", () => {
  test.each(["characters", "campaign"])("refuses discovery, updates, and removal after the %s directory becomes a symlink", async (target) => {
    const campaign = await createCampaign(fs, { name: "Company", system: "5e", description: "" });
    const character = await createCharacter(fs, campaign, { name: "Mara", className: "Rogue", description: "Original" });
    const campaignDir = join(campaignsDir, campaign.dir);
    const characterPath = join(campaignsDir, character.path);
    const original = await readFile(characterPath, "utf8");
    const linkedDir = target === "characters" ? join(campaignDir, "characters") : campaignDir;
    const outside = join(dir, "outside");
    await rename(linkedDir, outside);
    await symlink(outside, linkedDir);

    expect(await listCharacters(fs, campaign)).toEqual([]);
    await expect(updateCharacter(fs, campaign, character, { ...character, description: "Changed" })).rejects.toThrow(
      target === "characters" ? "characters is not a safe directory." : "Campaign folder is unavailable.",
    );
    await expect(trashCharacter(fs, campaign, character)).rejects.toThrow();
    expect(await readFile(characterPath, "utf8")).toBe(original);
    expect(await readdir(join(campaignDir, ".scribe"))).toEqual([]);
  });

  test("refuses symlinked character directories", async () => {
    const campaign = await createCampaign(fs, { name: "Unsafe", system: "5e", description: "" });
    const outside = join(dir, "outside");
    await mkdir(outside);
    await symlink(outside, join(campaignsDir, campaign.dir, "characters"));
    await expect(createCharacter(fs, campaign, { name: "Escape", className: "", description: "" })).rejects.toThrow("safe directory");
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("campaigns and sessions on disk", () => {
  test("a symlinked campaign folder isn't listed", async () => {
    const outside = join(dir, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "campaign.md"), "---\nname: Elsewhere\n---\n", "utf8");
    await symlink(outside, join(campaignsDir, "Elsewhere"));
    await createCampaign(fs, { name: "Here", system: "", description: "" });
    expect((await listCampaigns(fs)).map((campaign) => campaign.name)).toEqual(["Here"]);
  });

  test("session discovery and reads refuse symlinks", async () => {
    const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
    const outside = join(dir, "outside.md");
    await writeFile(outside, "private notes", "utf8");
    await symlink(outside, join(campaignsDir, "CoS", "sessions", "001-linked.md"));

    expect(await listSessions(fs, campaign)).toEqual([]);
    await expect(
      readSessionNotes(fs, { number: 1, title: "Linked", status: "planning", created: "", path: "CoS/sessions/001-linked.md" }),
    ).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("private notes");
  });

  test("a session name taken by a symlink is skipped, not written through", async () => {
    const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
    const outside = join(dir, "outside.md");
    await writeFile(outside, "must stay untouched", "utf8");
    await symlink(outside, join(campaignsDir, "CoS", "sessions", "001-death-house.md"));

    const session = await createSession(fs, campaign, "Death House");
    expect(session.path).toBe("CoS/sessions/001-death-house-2.md");
    expect(await readFile(outside, "utf8")).toBe("must stay untouched");
  });

  test("a symlinked sessions folder is refused", async () => {
    const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
    const outside = join(dir, "outside");
    await mkdir(outside);
    await rm(join(campaignsDir, "CoS", "sessions"), { recursive: true });
    await symlink(outside, join(campaignsDir, "CoS", "sessions"));

    expect(await listSessions(fs, campaign)).toEqual([]);
    await expect(createSession(fs, campaign, "Escape")).rejects.toThrow("sessions is not a safe directory.");
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("one-shots on disk", () => {
  test("a symlink occupying a save candidate is preserved and the next suffix is used", async () => {
    const outside = join(dir, "outside.md");
    await mkdir(oneshotsDir);
    await writeFile(outside, "must stay untouched", "utf8");
    await symlink(outside, join(oneshotsDir, "ritual.md"));

    const path = await saveOneshot(oneshots, { title: "Ritual", content: "new plan" });

    expect(path).toBe("ritual-2.md");
    expect(await readFile(outside, "utf8")).toBe("must stay untouched");
    expect(await readFile(join(oneshotsDir, path), "utf8")).toContain("new plan");
  });

  test("creates a missing target directory", async () => {
    const target = makeNodeFs(join(dir, "nested", "plans"));
    const path = await saveOneshot(target, { title: "Ritual", content: "x" });
    expect(path).toBe("ritual.md");
    expect(await readFile(join(dir, "nested", "plans", "ritual.md"), "utf8")).toContain("title: Ritual");
  });

  test("a symlinked plan is not listed and its target is never read", async () => {
    await saveOneshot(oneshots, { title: "Ash Vault", content: "a" });
    const outside = join(dir, "outside.md");
    await writeFile(outside, "outside secret", "utf8");
    await symlink(outside, join(oneshotsDir, "linked.md"));

    const listed = await listOneshots(oneshots);
    expect(listed.map(({ slug }) => slug)).toEqual(["ash-vault"]);
    expect(listed.every(({ body }) => body !== "outside secret")).toBe(true);
    expect(await findOneshot(oneshots, "linked")).toBeNull();
  });

  test("refuses to follow a symlink swapped in after discovery", async () => {
    const path = await saveOneshot(oneshots, { title: "Ritual", content: "original" });
    const saved = await findOneshot(oneshots, "ritual");
    expect(saved).not.toBeNull();

    const outside = join(dir, "outside.md");
    await writeFile(outside, "must stay untouched", "utf8");
    await unlink(join(oneshotsDir, path));
    await symlink(outside, join(oneshotsDir, path));

    await expect(writeOneshot(oneshots, saved!, "replacement")).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("must stay untouched");
  });

  test("won't replace a symlink at the map's name", async () => {
    await saveOneshot(oneshots, { title: "Sunken Abbey", content: "## Map" });
    const outside = join(dir, "outside.md");
    await writeFile(outside, "must stay untouched", "utf8");
    await symlink(outside, join(oneshotsDir, "sunken-abbey.map.md"));

    await expect(
      writeOneshotMap(oneshots, (await findOneshot(oneshots, "sunken-abbey"))!, "Sunken Abbey", "map"),
    ).rejects.toThrow("isn't this plan's map");
    expect(await readFile(outside, "utf8")).toBe("must stay untouched");
  });
});
