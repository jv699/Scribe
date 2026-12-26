/**
 * The store on the terminal app's filesystem backend: the shared store
 * contract, then what only a real filesystem can do — symlinks planted where
 * the store looks, and files swapped after they were read.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeStoreContract } from "@scribe/core/testing/store-contract.ts";
import {
  appendStorySoFar,
  createCampaign,
  listCampaigns,
  loadCampaign,
  replaceStorySoFar,
  updateCampaignDetails,
} from "@scribe/core/store/campaigns.ts";
import { openChatLog } from "@scribe/core/store/chat-log.ts";
import { createCharacter, listCharacters, trashCharacter, updateCharacter } from "@scribe/core/store/characters.ts";
import { createSession, listSessions, readSessionNotes } from "@scribe/core/store/sessions.ts";
import { findOneshot, listOneshots, saveOneshot, writeOneshot, writeOneshotMap } from "@scribe/core/store/oneshots.ts";
import { loadInstructions, loadOneshotInstructions, loadPromptOverride } from "@scribe/core/store/instructions.ts";
import { indexSources } from "@scribe/core/store/sources.ts";
import { parseFrontmatter } from "@scribe/core/store/frontmatter.ts";
import { toolsFor } from "@scribe/core/agent/agents.ts";
import type { ActiveOneshot } from "@scribe/core/agent/tools/types.ts";
import { oneshotCommands } from "@scribe/core/commands.ts";
import { abbreviateHome } from "../src/platform/home.ts";
import { bunMarkdown } from "../src/platform/markdown.ts";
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
  let count = 0;
  return {
    workspace,
    // An override is a path the user put in config.json: anywhere at all.
    placeOverride: async (text) => {
      const path = join(dir, `core-${++count}.md`);
      await writeFile(path, text, "utf8");
      return path;
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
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

describe("user instructions on disk", () => {
  test("are read from the config folder, and through a symlink, as before", async () => {
    const temp = await tempWorkspace();
    const config = join(temp.dir, "config");
    await mkdir(config);
    const dotfiles = join(temp.dir, "dotfiles-instructions.md");
    await writeFile(dotfiles, "Linked from my dotfiles.\n", "utf8");
    await symlink(dotfiles, join(config, "instructions.md"));
    await writeFile(join(config, "oneshot-instructions.md"), "Plain file.\n", "utf8");

    expect(await loadInstructions(temp.workspace.config)).toBe("Linked from my dotfiles.\n");
    expect(await loadOneshotInstructions(temp.workspace.config)).toBe("Plain file.\n");
    await rm(temp.dir, { recursive: true, force: true });
  });

  test("an override path is read as given, through links and outside every folder", async () => {
    const outside = join(dir, "elsewhere", "core.md");
    await mkdir(join(dir, "elsewhere"));
    await writeFile(outside, "You are a minimal assistant.\n", "utf8");
    const linked = join(dir, "linked-core.md");
    await symlink(outside, linked);
    const workspace = nodeWorkspace({ campaignsDir: campaignsDir, oneshotsDir, sourcesDir: dir, benchDir: dir }, dir);
    expect(await loadPromptOverride(workspace, outside)).toBe("You are a minimal assistant.\n");
    expect(await loadPromptOverride(workspace, linked)).toBe("You are a minimal assistant.\n");
  });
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
    expect((await loadCampaign(fs, "CoS"))?.nextSession).toBe(1);
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("a campaign.md kept elsewhere and linked in", () => {
  const original = "---\nname: Linked\nsystem: 5e\ncreated: 2026-01-01\nnextSession: 1\n---\n## Background\n\nKept in a synced folder.\n";
  let target: string;

  beforeEach(async () => {
    await mkdir(join(dir, "synced"));
    target = join(dir, "synced", "campaign.md");
    await writeFile(target, original, "utf8");
    await mkdir(join(campaignsDir, "Linked", "sessions"), { recursive: true });
    await symlink(target, join(campaignsDir, "Linked", "campaign.md"));
  });

  test("is listed and read through the link, as before", async () => {
    const [campaign] = await listCampaigns(fs);
    expect(campaign).toMatchObject({ name: "Linked", system: "5e", description: "Kept in a synced folder.", dir: "Linked" });
    expect((await loadCampaign(fs, "Linked"))?.name).toBe("Linked");
  });

  test("refuses updates with the message it always gave, and never writes through the link", async () => {
    const campaign = (await loadCampaign(fs, "Linked"))!;
    const message = `ELOOP: too many symbolic links encountered, open '${join(campaignsDir, "Linked", "campaign.md")}'`;
    await expect(appendStorySoFar(fs, campaign, "The party arrived.")).rejects.toThrow(message);
    await expect(replaceStorySoFar(fs, campaign, "Rewritten.")).rejects.toThrow(message);
    await expect(
      updateCampaignDetails(fs, campaign, { name: "Renamed", system: "5e", shortDescription: "", description: "", planningPreferences: "" }),
    ).rejects.toThrow(message);
    // A new session takes its number from campaign.md first, so its file is never written.
    await expect(createSession(fs, campaign, "One")).rejects.toThrow(message);
    expect(await readdir(join(campaignsDir, "Linked", "sessions"))).toEqual([]);
    expect(await readFile(target, "utf8")).toBe(original);
    expect((await lstat(join(campaignsDir, "Linked", "campaign.md"))).isSymbolicLink()).toBe(true);
  });

  test("is not listed when the link leads to a folder, a FIFO, or nothing, and listing never blocks", async () => {
    await rm(join(campaignsDir, "Linked", "campaign.md"));
    await symlink(join(dir, "synced"), join(campaignsDir, "Linked", "campaign.md"));
    await mkdir(join(campaignsDir, "Dangling"));
    await symlink(join(dir, "nowhere.md"), join(campaignsDir, "Dangling", "campaign.md"));
    const fifo = join(dir, "pipe");
    if (spawnSync("mkfifo", [fifo]).status === 0) {
      await mkdir(join(campaignsDir, "Piped"));
      await symlink(fifo, join(campaignsDir, "Piped", "campaign.md"));
    }
    await createCampaign(fs, { name: "Here", system: "", description: "" });
    expect((await listCampaigns(fs)).map((campaign) => campaign.name)).toEqual(["Here"]);
  });
});

describe("a chat log kept elsewhere and linked in", () => {
  const history = '{"role":"user","content":"earlier"}\n{"role":"assistant","content":"kept"}\n';
  let target: string;
  let link: string;

  beforeEach(async () => {
    await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
    target = join(dir, "logs", "plan.jsonl");
    await mkdir(join(dir, "logs"));
    await writeFile(target, history, "utf8");
    link = join(campaignsDir, "CoS", ".scribe", "plan-session-001.jsonl");
    await symlink(target, link);
  });

  test("loads its history through the link", async () => {
    expect(await openChatLog(fs, "CoS", 1, "plan").load()).toEqual([
      { role: "user", content: "earlier" },
      { role: "assistant", content: "kept" },
    ]);
  });

  test("refuses a save in plain words instead of replacing the link, and leaves the history alone", async () => {
    const messages = [...(await openChatLog(fs, "CoS", 1, "plan").load()), { role: "user" as const, content: "new turn" }];
    await expect(openChatLog(fs, "CoS", 1, "plan").save(messages)).rejects.toThrow(
      `${abbreviateHome(link)} is a link or isn't a regular file, so Scribe won't replace it.`,
    );
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe(history);
  });

  test("a dangling link loads as no history, and a save still refuses rather than replacing it", async () => {
    await rm(target);
    expect(await openChatLog(fs, "CoS", 1, "plan").load()).toEqual([]);
    await expect(openChatLog(fs, "CoS", 1, "plan").save([{ role: "user", content: "hi" }])).rejects.toThrow("won't replace it");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readdir(join(dir, "logs"))).toEqual([]);
  });

  test("a link to a FIFO loads as no history without blocking, and a save refuses", async () => {
    await rm(link);
    const fifo = join(dir, "pipe");
    if (spawnSync("mkfifo", [fifo]).status !== 0) return; // No mkfifo here.
    await symlink(fifo, link);
    expect(await openChatLog(fs, "CoS", 1, "plan").load()).toEqual([]);
    await expect(openChatLog(fs, "CoS", 1, "plan").save([{ role: "user", content: "hi" }])).rejects.toThrow("won't replace it");
    expect((await lstat(fifo)).isFIFO()).toBe(true);
  });

  test("a symlinked .scribe folder is still refused, for loads and saves", async () => {
    await rm(join(campaignsDir, "CoS", ".scribe"), { recursive: true });
    await symlink(join(dir, "logs"), join(campaignsDir, "CoS", ".scribe"));
    await writeFile(join(dir, "logs", "plan-session-001.jsonl"), history, "utf8");
    expect(await openChatLog(fs, "CoS", 1, "plan").load()).toEqual([]);
    await expect(openChatLog(fs, "CoS", 1, "plan").save([{ role: "user", content: "hi" }])).rejects.toThrow(".scribe is not a safe directory.");
    expect(await readFile(join(dir, "logs", "plan-session-001.jsonl"), "utf8")).toBe(history);
  });
});

describe("one-shots on disk", () => {
  test("tools and /pdf name the real file, as the terminal app always showed it", async () => {
    const workspace = nodeWorkspace(
      { campaignsDir, oneshotsDir, sourcesDir: join(dir, "Sources"), benchDir: join(dir, "Bench") },
      join(dir, "config"),
    );
    const active: ActiveOneshot = { current: null };
    const tools = toolsFor("oneshot", { workspace, activeOneshot: active, renderMarkdown: bunMarkdown });
    const save = tools.find((tool) => tool.definition.function.name === "save_session")!;
    expect(await save.execute({ title: "Abbey", content: "## Hook\n\nBells." })).toBe(
      `Saved one-shot "Abbey" to ${abbreviateHome(join(oneshotsDir, "abbey.md"))}`,
    );
    const pdf = oneshotCommands(workspace, active, bunMarkdown).find((command) => command.name === "pdf")!;
    const notices: string[] = [];
    await pdf.run({ send: () => {}, notice: (text) => void notices.push(text), hasMessages: () => true, setShowThinking: () => {} });
    expect(notices).toEqual([`Saved a PDF to ${abbreviateHome(join(oneshotsDir, "abbey.pdf"))} (1 page).`]);
  });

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

describe("sources on disk", () => {
  const RULES_PDF = join(import.meta.dir, "..", "..", "core", "tests", "fixtures", "rules.pdf");
  let sourcesDir: string;
  let sources: NodeFs;

  beforeEach(async () => {
    sourcesDir = join(dir, "Sources");
    await mkdir(sourcesDir);
    sources = makeNodeFs(sourcesDir);
  });

  test("replaces a cache symlink without overwriting its target", async () => {
    await copyFile(RULES_PDF, join(sourcesDir, "rules.pdf"));
    await mkdir(join(sourcesDir, "extracted"));
    const victim = join(dir, "victim.txt");
    await writeFile(victim, "must stay untouched", "utf8");
    const cachePath = join(sourcesDir, "extracted", "rules.md");
    await symlink(victim, cachePath);

    const [doc] = await indexSources(sources);

    expect(await readFile(victim, "utf8")).toBe("must stay untouched");
    expect((await lstat(cachePath)).isSymbolicLink()).toBe(false);
    expect(await readFile(join(sourcesDir, doc!.cachePath), "utf8")).toContain("<!-- page 1 -->");
  });

  test("refuses to write through a symlinked extracted directory", async () => {
    await copyFile(RULES_PDF, join(sourcesDir, "rules.pdf"));
    const outside = join(dir, "outside");
    await mkdir(outside);
    await symlink(outside, join(sourcesDir, "extracted"));

    const [doc] = await indexSources(sources);

    expect(doc!.pages).toBe(0);
    expect(await readdir(outside)).toEqual([]);
  });

  test("symlinked PDFs and system folders are not part of the library", async () => {
    const outside = join(dir, "outside");
    await mkdir(join(outside, "Linked"), { recursive: true });
    await copyFile(RULES_PDF, join(outside, "Linked", "rules.pdf"));
    await symlink(join(outside, "Linked"), join(sourcesDir, "Linked"));
    await symlink(join(outside, "Linked", "rules.pdf"), join(sourcesDir, "loose.pdf"));

    expect(await indexSources(sources)).toEqual([]);
    expect(await readdir(join(outside, "Linked"))).toEqual(["rules.pdf"]);
  });

  test("a cache is reused until the PDF's size or modification time changes", async () => {
    const pdf = join(sourcesDir, "doc.pdf");
    await copyFile(RULES_PDF, pdf);
    const [first] = await indexSources(sources);
    expect(first!.pages).toBe(3);
    const cache = join(sourcesDir, first!.cachePath);
    const before = (await stat(cache)).mtimeMs;

    await new Promise((resolve) => setTimeout(resolve, 20));
    await indexSources(sources);
    expect((await stat(cache)).mtimeMs).toBe(before);

    // The same bytes, touched: modified differs, so the cache is rebuilt.
    const future = new Date(Date.now() + 5000);
    await utimes(pdf, future, future);
    const [touched] = await indexSources(sources);
    expect(touched!.pages).toBe(3);
    const { data } = parseFrontmatter(await readFile(cache, "utf8"));
    expect(Number(data["mtime"])).toBe((await stat(pdf)).mtimeMs);
  });
});
