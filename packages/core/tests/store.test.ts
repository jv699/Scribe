import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, readdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";

import { parseFrontmatter, serializeFrontmatter, updateFrontmatterFile } from "../src/store/frontmatter.ts";
import {
  loadSettings,
  loadSettingsWithStatus,
  saveReasoningEffort,
  saveSettings,
  saveThinking,
  showsThinking,
  withThinking,
} from "../src/store/settings.ts";
import {
  createCampaign,
  listCampaigns,
  loadCampaign,
  updateCampaignMeta,
  appendStorySoFar,
  replaceStorySoFar,
  updateCampaignDetails,
} from "../src/store/campaigns.ts";
import {
  createCharacter,
  listCharacters,
  trashCharacter,
  updateCharacter,
} from "../src/store/characters.ts";
import { createSession, listSessions, readSessionNotes, setSessionStatus, trashSession } from "../src/store/sessions.ts";
import { loadChatLog, saveChatLog, clearChatLog, chatLogPath } from "../src/store/chat-log.ts";
import { loadInstructions, loadOneshotInstructions, loadPromptOverride } from "../src/store/instructions.ts";
import {
  findOneshot,
  listOneshots,
  saveOneshot,
  unslugOneshot,
  writeOneshot,
  writeOneshotMap,
} from "../src/store/oneshots.ts";
import { sanitizeFolderName, uniqueName } from "../src/store/naming.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scribe-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("frontmatter", () => {
  test("round-trips flat key:value data", () => {
    const doc = serializeFrontmatter({ name: "Strahd", system: "D&D 5e" }, "## Background\n\nhi\n");
    const { data, body } = parseFrontmatter(doc);
    expect(data["name"]).toBe("Strahd");
    expect(data["system"]).toBe("D&D 5e");
    expect(body).toBe("## Background\n\nhi\n");
  });

  test("parses values containing colons", () => {
    const { data } = parseFrontmatter("---\nurl: http://x:8080/y\n---\nbody");
    expect(data["url"]).toBe("http://x:8080/y");
  });

  test("serializing collapses multiline values so they cannot escape frontmatter", () => {
    const raw = serializeFrontmatter(
      { title: "First line\n---\n## Injected", created: "2026-08-14" },
      "## Real body\n",
    );
    const { data, body } = parseFrontmatter(raw);

    expect(data["title"]).toBe("First line --- ## Injected");
    expect(data["created"]).toBe("2026-08-14");
    expect(body).toBe("## Real body\n");
  });

  test("no frontmatter returns empty data and full body", () => {
    const { data, body } = parseFrontmatter("just text\nmore");
    expect(data).toEqual({});
    expect(body).toBe("just text\nmore");
  });

  test("unclosed frontmatter treated as body", () => {
    const { data, body } = parseFrontmatter("---\nname: x\nno fence");
    expect(data).toEqual({});
    expect(body).toBe("---\nname: x\nno fence");
  });

  test("updateFrontmatterFile reads, transforms, and writes back", async () => {
    const path = join(dir, "doc.md");
    await Bun.write(path, serializeFrontmatter({ name: "Strahd", status: "planning" }, "## Body\n\nhi\n"));

    const result = await updateFrontmatterFile(path, (data, body) => ({
      data: { ...data, status: "ready" },
      body: body + "more\n",
    }));
    expect(result.data["status"]).toBe("ready");
    expect(result.data["name"]).toBe("Strahd");
    expect(result.body).toBe("## Body\n\nhi\nmore\n");

    const raw = await readFile(path, "utf8");
    const reparsed = parseFrontmatter(raw);
    expect(reparsed.data["status"]).toBe("ready");
    expect(reparsed.data["name"]).toBe("Strahd");
    expect(reparsed.body).toBe("## Body\n\nhi\nmore\n");
  });
});

describe("settings", () => {
  test("creates config with defaults when missing", async () => {
    const configPath = join(dir, "cfg", "config.json");
    const settings = await loadSettings(configPath);
    expect(settings).toEqual({
      campaignsDir: join(homedir(), "Scribe"),
      oneshotsDir: join(homedir(), "Scribe", "One-Shots"),
      sourcesDir: join(homedir(), "Scribe", "Sources"),
      benchDir: join(homedir(), "Scribe", "Bench"),
    });

    const written = JSON.parse(await readFile(configPath, "utf8"));
    expect(written).toEqual(settings);
  });

  test("reads existing config and expands ~", async () => {
    const configPath = join(dir, "config.json");
    // Exercise expansion through config loading, keeping all created folders in the fixture.
    const homeRelativeDir = `~/${relative(homedir(), dir)}`;
    await Bun.write(configPath, JSON.stringify({
      campaignsDir: `${homeRelativeDir}/campaigns`,
      oneshotsDir: `${homeRelativeDir}/one-shots`,
      sourcesDir: `${homeRelativeDir}/sources`,
      benchDir: `${homeRelativeDir}/bench`,
    }));
    const settings = await loadSettings(configPath);
    expect(settings).toEqual({
      campaignsDir: join(dir, "campaigns"),
      oneshotsDir: join(dir, "one-shots"),
      sourcesDir: join(dir, "sources"),
      benchDir: join(dir, "bench"),
    });
  });

  test("a config from before ScribeBench gets the default bench folder", async () => {
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ campaignsDir: join(dir, "campaigns") }));
    const settings = await loadSettings(configPath);
    expect(settings.benchDir).toBe(join(homedir(), "Scribe", "Bench"));
  });

  test("says whether this was a first run", async () => {
    const configPath = join(dir, "status", "config.json");
    expect((await loadSettingsWithStatus(configPath)).status).toBe("created");
    await Bun.write(configPath, JSON.stringify({ campaignsDir: join(dir, "campaigns") }));
    expect((await loadSettingsWithStatus(configPath)).status).toBe("loaded");
  });

  test("a config that isn't a JSON object stops startup and is left for the user to fix", async () => {
    // Starting on defaults hid the problem, and saving Settings then wrote them over the file.
    const configPath = join(dir, "config.json");
    for (const corrupt of ['{"model": "mine",}', "[1]", "null", ""]) {
      await Bun.write(configPath, corrupt);
      await expect(loadSettings(configPath)).rejects.toThrow(/config\.json isn't valid JSON\. Fix it, or move it aside/);
      expect(await readFile(configPath, "utf8")).toBe(corrupt);
    }
  });

  test("a config that exists but can't be read is reported, not replaced", async () => {
    // A symlink loop fails to read with something other than "missing", even for root.
    const configPath = join(dir, "config.json");
    await symlink(configPath, configPath);
    await expect(loadSettings(configPath)).rejects.toThrow(/couldn't read .*ELOOP/);

    const unreadable = join(dir, "unreadable.json");
    await Bun.write(unreadable, '{"model":"mine"}');
    await chmod(unreadable, 0o200);
    if (process.getuid?.() !== 0) await expect(loadSettings(unreadable)).rejects.toThrow(/EACCES/);
    await chmod(unreadable, 0o600);
    expect(await readFile(unreadable, "utf8")).toBe('{"model":"mine"}');
  });

  test("saveSettings persists and round-trips", async () => {
    const configPath = join(dir, "config.json");
    const settings = await loadSettings(configPath);
    await saveSettings(
      { ...settings, baseUrl: "http://localhost:1234/v1", model: "my-model", apiKeyEnv: "MY_KEY" },
      configPath,
    );
    const reloaded = await loadSettings(configPath);
    expect(reloaded.baseUrl).toBe("http://localhost:1234/v1");
    expect(reloaded.model).toBe("my-model");
    expect(reloaded.apiKeyEnv).toBe("MY_KEY");
    expect(reloaded.campaignsDir).toBe(settings.campaignsDir);
  });

  test("reasoning effort round-trips, and Default is stored as nothing at all", async () => {
    const configPath = join(dir, "config.json");
    const dirs = {
      campaignsDir: join(dir, "campaigns"),
      oneshotsDir: join(dir, "one-shots"),
      sourcesDir: join(dir, "sources"),
      benchDir: join(dir, "bench"),
    };
    await saveSettings({ ...dirs, reasoningEffort: "high" }, configPath);
    expect((await loadSettings(configPath)).reasoningEffort).toBe("high");

    await saveSettings(dirs, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).not.toHaveProperty("reasoningEffort");
    expect((await loadSettings(configPath)).reasoningEffort).toBeUndefined();
  });

  test("/effort's save changes only that key, leaving the rest of the file as it is on disk", async () => {
    const configPath = join(dir, "config.json");
    // A hand edit made while Scribe runs, ~ paths, and a key this version doesn't know.
    const onDisk = { campaignsDir: "~/Elsewhere", model: "edited-by-hand", futureSetting: [1, 2] };
    await Bun.write(configPath, JSON.stringify(onDisk));

    await saveReasoningEffort("medium", configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...onDisk, reasoningEffort: "medium" });

    await saveReasoningEffort(undefined, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(onDisk);
    // No folders are made for it, so an unreachable data folder can't make it fail.
    expect(await readdir(dir)).toEqual(["config.json"]);
  });

  test("/effort's save refuses a corrupt config rather than replacing it", async () => {
    const configPath = join(dir, "config.json");
    for (const corrupt of ['{"model": "mine",}', "[1]", "null"]) {
      await Bun.write(configPath, corrupt);
      await expect(saveReasoningEffort("high", configPath)).rejects.toThrow(/isn't valid JSON/);
      expect(await readFile(configPath, "utf8")).toBe(corrupt);
    }
  });

  test("an unknown reasoning effort in a hand-edited config reads as unset", async () => {
    const configPath = join(dir, "config.json");
    for (const reasoningEffort of ["HIGH", "maximum", 3, null]) {
      await Bun.write(configPath, JSON.stringify({
        campaignsDir: join(dir, "campaigns"),
        oneshotsDir: join(dir, "one-shots"),
        sourcesDir: join(dir, "sources"),
        reasoningEffort,
      }));
      expect((await loadSettings(configPath)).reasoningEffort).toBeUndefined();
    }
  });

  test("prompt overrides round-trip and expand ~", async () => {
    const configPath = join(dir, "config.json");
    const settings = await loadSettings(configPath);
    await saveSettings(
      { ...settings, systemPromptOverride: "~/my-core.md", oneshotPromptOverride: "/abs/oneshot.md" },
      configPath,
    );
    const reloaded = await loadSettings(configPath);
    expect(reloaded.systemPromptOverride?.startsWith("~")).toBe(false);
    expect(reloaded.systemPromptOverride?.endsWith("/my-core.md")).toBe(true);
    expect(reloaded.oneshotPromptOverride).toBe("/abs/oneshot.md");
  });

  test("saveSettings creates every configured data directory", async () => {
    const settings: Parameters<typeof saveSettings>[0] = {
      campaignsDir: join(dir, "new", "campaigns"),
      oneshotsDir: join(dir, "new", "oneshots"),
      sourcesDir: join(dir, "new", "sources"),
      benchDir: join(dir, "new", "bench"),
    };
    await saveSettings(settings, join(dir, "config", "config.json"));

    for (const path of [settings.campaignsDir, settings.oneshotsDir, settings.sourcesDir]) {
      expect(await readdir(path)).toEqual([]);
    }
    // The bench folder is made by the first run that writes to it.
    expect(await readdir(settings.benchDir).catch(() => null)).toBeNull();
  });

  test("well-formed JSON with invalid field types falls back safely", async () => {
    const configPath = join(dir, "config.json");
    await Bun.write(
      configPath,
      JSON.stringify({
        campaignsDir: null,
        oneshotsDir: join(dir, "oneshots"),
        sourcesDir: join(dir, "sources"),
        model: 42,
      }),
    );

    const settings = await loadSettings(configPath);
    expect(settings.campaignsDir).toBe(join(homedir(), "Scribe"));
    expect(settings.oneshotsDir).toBe(join(dir, "oneshots"));
    expect(settings.model).toBeUndefined();
  });

  /** Every folder inside the fixture, so loading creates nothing in the real home. */
  const tempDirs = () => ({
    campaignsDir: join(dir, "campaigns"),
    oneshotsDir: join(dir, "oneshots"),
    sourcesDir: join(dir, "sources"),
    benchDir: join(dir, "bench"),
  });

  test("thinking shows everywhere unless turned off, and each mode round-trips on its own", async () => {
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify(tempDirs()));
    const settings = await loadSettings(configPath);
    expect(["campaign", "oneshot", "bench"].map((mode) => showsThinking(settings, mode as "campaign"))).toEqual([
      true,
      true,
      true,
    ]);

    await saveSettings(withThinking(withThinking(settings, "oneshot", false), "bench", true), configPath);
    const reloaded = await loadSettings(configPath);
    expect(showsThinking(reloaded, "campaign")).toBe(true);
    expect(showsThinking(reloaded, "oneshot")).toBe(false);
    expect(showsThinking(reloaded, "bench")).toBe(true);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({ showThinkingOneshot: false, showThinkingBench: true });
  });

  test("saves started together land in the order they were made, even after one fails", async () => {
    const configPath = join(dir, "config.json");
    const base = tempDirs();
    // The first one makes the most folders, so unqueued it would finish last and win.
    const deep = { ...base, campaignsDir: join(dir, "a", "b", "c", "d", "e", "f", "g") };
    const failing = { ...base, sourcesDir: join(dir, "config.json", "under-a-file") };
    const first = saveSettings({ ...deep, showThinkingCampaign: false }, configPath);
    const broken = saveSettings(failing, configPath);
    const last = saveSettings({ ...base, showThinkingCampaign: true }, configPath);
    await first;
    await expect(broken).rejects.toThrow();
    await last;
    expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({ showThinkingCampaign: true });
  });

  test("/thinking's save changes only its mode's key, leaving the rest of the file as it is", async () => {
    const configPath = join(dir, "config.json");
    const onDisk = { campaignsDir: "~/Elsewhere", reasoningEffort: "low", futureSetting: { a: 1 } };
    await Bun.write(configPath, JSON.stringify(onDisk));
    await saveThinking("oneshot", false, configPath);
    await saveThinking("campaign", true, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
      ...onDisk,
      showThinkingOneshot: false,
      showThinkingCampaign: true,
    });
    expect(await readdir(dir)).toEqual(["config.json"]);
  });

  test("a key-only save waits for a whole-settings save started before it", async () => {
    const configPath = join(dir, "config.json");
    // Many folders to make, so unqueued the Settings save would finish last and drop the key.
    const settingsSave = saveSettings({ ...tempDirs(), campaignsDir: join(dir, "a", "b", "c", "d", "e", "f") }, configPath);
    const thinkingSave = saveThinking("bench", false, configPath);
    await Promise.all([settingsSave, thinkingSave]);
    const saved = JSON.parse(await readFile(configPath, "utf8"));
    expect(saved.showThinkingBench).toBe(false);
    expect(saved.campaignsDir).toBe(join(dir, "a", "b", "c", "d", "e", "f"));
  });

  test("a thinking setting that isn't true or false reads as unset", async () => {
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ ...tempDirs(), showThinkingCampaign: "false" }));
    const settings = await loadSettings(configPath);
    expect(settings.showThinkingCampaign).toBeUndefined();
    expect(showsThinking(settings, "campaign")).toBe(true);
  });
});

describe("user instructions", () => {
  test("missing instructions read as empty and are never created", async () => {
    const path = join(dir, "instructions.md");
    expect(await loadInstructions(path)).toBe("");
    // The whole point of the rework: no file is written, so nothing can go stale.
    expect(await Bun.file(path).exists()).toBe(false);
  });

  test("missing one-shot instructions read as empty and are never created", async () => {
    const path = join(dir, "oneshot-instructions.md");
    expect(await loadOneshotInstructions(path)).toBe("");
    expect(await Bun.file(path).exists()).toBe(false);
  });

  test("reads an existing instructions file verbatim", async () => {
    const path = join(dir, "instructions.md");
    await Bun.write(path, "Always speak like a pirate.\n");
    expect(await loadInstructions(path)).toBe("Always speak like a pirate.\n");
  });

  test("prompt override reads the file, or null when unset/missing/blank", async () => {
    const path = join(dir, "core.md");
    await Bun.write(path, "You are a minimal assistant.\n");
    expect(await loadPromptOverride(path)).toBe("You are a minimal assistant.\n");

    expect(await loadPromptOverride(undefined)).toBeNull();
    expect(await loadPromptOverride(join(dir, "nope.md"))).toBeNull();

    const blank = join(dir, "blank.md");
    await Bun.write(blank, "   \n");
    expect(await loadPromptOverride(blank)).toBeNull();
  });
});

describe("campaigns", () => {
  const input = { name: "Curse of Strahd", system: "D&D 5e", description: "Gothic horror." };

  test("createCampaign writes campaign.md with frontmatter and body", async () => {
    const campaign = await createCampaign(dir, input);
    expect(campaign.dir).toBe(join(dir, "Curse of Strahd"));
    const raw = await readFile(join(campaign.dir, "campaign.md"), "utf8");

    expect(raw).toContain("name: Curse of Strahd");
    expect(raw).toContain("system: D&D 5e");
    expect(raw).toContain("nextSession: 1");
    expect(raw).toContain("## Background");
    expect(raw).toContain("Gothic horror.");
    expect(raw).toContain("## The Story So Far");
    expect(campaign.nextSession).toBe(1);
  });

  test("duplicate names get a unique folder", async () => {
    await createCampaign(dir, input);
    const second = await createCampaign(dir, input);
    expect(second.dir).toBe(join(dir, "Curse of Strahd 2"));
  });

  test("listCampaigns round-trips data and sections", async () => {
    await createCampaign(dir, input);
    await createCampaign(dir, { name: "ToA", system: "D&D 5e", description: "Dinosaurs." });

    const campaigns = await listCampaigns(dir);
    expect(campaigns).toHaveLength(2);
    const strahd = campaigns.find((c) => c.name === "Curse of Strahd")!;
    expect(strahd.system).toBe("D&D 5e");
    expect(strahd.description).toBe("Gothic horror.");
    expect(strahd.storySoFar).toBe("");
    expect(strahd.shortDescription).toBe("");
    expect(strahd.planningPreferences).toBe("");
    expect(strahd.nextSession).toBe(1);
  });

  test("loads legacy campaign files without the new optional sections", async () => {
    const campaignDir = join(dir, "Legacy");
    await mkdir(campaignDir, { recursive: true });
    await writeFile(
      join(campaignDir, "campaign.md"),
      serializeFrontmatter(
        { name: "Legacy", system: "B/X", created: "2025-01-01", nextSession: "2" },
        "## Background\n\nAn old campaign.\n\n## The Story So Far\n\nThey entered the dungeon.\n",
      ),
    );

    const campaign = (await loadCampaign(campaignDir))!;
    expect(campaign.shortDescription).toBe("");
    expect(campaign.description).toBe("An old campaign.");
    expect(campaign.storySoFar).toBe("They entered the dungeon.");
    expect(campaign.planningPreferences).toBe("");
  });

  test("folders without campaign.md are ignored", async () => {
    await createCampaign(dir, input);
    await Bun.write(join(dir, "random-file.txt"), "hi");
    await Bun.write(join(dir, "random-folder", "x.txt"), "hi");
    expect(await listCampaigns(dir)).toHaveLength(1);
  });

  test("updateCampaignMeta bumps nextSession without touching body", async () => {
    const campaign = await createCampaign(dir, input);
    await updateCampaignMeta(campaign, { nextSession: 3 });
    const reloaded = await loadCampaign(campaign.dir);
    expect(reloaded?.nextSession).toBe(3);
    expect(reloaded?.description).toBe("Gothic horror.");
  });

  test("appendStorySoFar appends to the summary and updates in-memory state", async () => {
    const campaign = await createCampaign(dir, input);
    await appendStorySoFar(campaign, "The party met Strahd at the gates.");
    await appendStorySoFar(campaign, "They escaped the manor alive.");

    const reloaded = (await loadCampaign(campaign.dir))!;
    expect(reloaded.storySoFar).toContain("The party met Strahd at the gates.");
    expect(reloaded.storySoFar).toContain("They escaped the manor alive.");
    // both entries present in order, section preserved
    const idx1 = reloaded.storySoFar.indexOf("Strahd");
    const idx2 = reloaded.storySoFar.indexOf("escaped");
    expect(idx1).toBeGreaterThanOrEqual(0);
    expect(idx2).toBeGreaterThan(idx1);
    // background section untouched
    expect(reloaded.description).toBe("Gothic horror.");
    expect(campaign.storySoFar).toBe(reloaded.storySoFar);
  });

  test("appendStorySoFar inserts before a later H2 section", async () => {
    const campaign = await createCampaign(dir, input);
    const path = join(campaign.dir, "campaign.md");
    const { data } = parseFrontmatter(await readFile(path, "utf8"));
    await writeFile(
      path,
      serializeFrontmatter(
        data,
        "## Background\n\nGothic horror.\n\n## The Story So Far\n\nOld event.\n\n## NPCs\n\nIreena.\n",
      ),
      "utf8",
    );

    await appendStorySoFar(campaign, "New event.");

    const raw = await readFile(path, "utf8");
    expect(raw.indexOf("New event.")).toBeLessThan(raw.indexOf("## NPCs"));
    expect((await loadCampaign(campaign.dir))?.storySoFar).toBe("Old event.\n\nNew event.");
    expect(campaign.storySoFar).toBe("Old event.\n\nNew event.");
  });

  test("section headings match exactly while allowing trailing whitespace", async () => {
    const campaign = await createCampaign(dir, input);
    const path = join(campaign.dir, "campaign.md");
    const { data } = parseFrontmatter(await readFile(path, "utf8"));
    await writeFile(
      path,
      serializeFrontmatter(
        data,
        "## The Story So Far Extended\n\nNot the story.\n\n## The Story So Far \t\n\nOld event.\n\n## Notes\n\nKeep me.\n",
      ),
      "utf8",
    );

    expect((await loadCampaign(campaign.dir))?.storySoFar).toBe("Old event.");
    await appendStorySoFar(campaign, "New event.");

    const raw = await readFile(path, "utf8");
    expect(raw).toContain("## The Story So Far Extended\n\nNot the story.");
    expect(raw).toContain("Old event.\n\nNew event.\n\n## Notes\n\nKeep me.");
  });

  test("appendStorySoFar synchronizes memory when it creates a missing section", async () => {
    const campaign = await createCampaign(dir, input);
    const path = join(campaign.dir, "campaign.md");
    const { data } = parseFrontmatter(await readFile(path, "utf8"));
    await writeFile(path, serializeFrontmatter(data, "## Background\n\nGothic horror.\n"), "utf8");

    await appendStorySoFar(campaign, "The story begins.");

    expect(campaign.storySoFar).toBe("The story begins.");
    expect((await loadCampaign(campaign.dir))?.storySoFar).toBe("The story begins.");
  });

  test("updates editable details and story while preserving unrelated sections", async () => {
    const campaign = await createCampaign(dir, input);
    const path = join(campaign.dir, "campaign.md");
    await writeFile(path, (await readFile(path, "utf8")).trimEnd() + "\n\n## Notes\n\nKeep me.\n", "utf8");
    const expected = {
      name: campaign.name,
      system: campaign.system,
      shortDescription: campaign.shortDescription,
      description: campaign.description,
      planningPreferences: campaign.planningPreferences,
    };
    await updateCampaignDetails(campaign, {
      name: "Barovia After Dark",
      system: "D&D 5e 2024",
      shortDescription: "Heroes trapped in the mists.",
      description: "### Premise\n\nGothic horror with doomed allies.",
      planningPreferences: "Favor difficult bargains.",
    }, expected);
    await replaceStorySoFar(campaign, "### Arrival\n\nThe party reached Vallaki.", "");

    const reloaded = (await loadCampaign(campaign.dir))!;
    expect(reloaded.name).toBe("Barovia After Dark");
    expect(reloaded.shortDescription).toBe("Heroes trapped in the mists.");
    expect(reloaded.description).toContain("### Premise");
    expect(reloaded.planningPreferences).toBe("Favor difficult bargains.");
    expect(reloaded.storySoFar).toContain("### Arrival");
    expect(await readFile(path, "utf8")).toContain("## Notes\n\nKeep me.");
  });

  test("refuses to overwrite campaign sections changed since editing began", async () => {
    const campaign = await createCampaign(dir, input);
    const stale = { name: campaign.name, system: campaign.system, shortDescription: "", description: campaign.description, planningPreferences: "" };
    await replaceStorySoFar(campaign, "A newer event.", "");
    await expect(replaceStorySoFar(campaign, "Stale replacement.", "")).rejects.toThrow("changed on disk");
    await updateCampaignDetails(campaign, { ...stale, description: "A newer background." }, stale);
    await expect(updateCampaignDetails(campaign, stale, stale)).rejects.toThrow("changed on disk");
  });

  test("rejects section-separator headings before changing files or in-memory campaign data", async () => {
    const campaign = await createCampaign(dir, input);
    const path = join(campaign.dir, "campaign.md");
    const original = await readFile(path, "utf8");
    const baseline = { ...campaign };
    const content = "Opening\n\n## Session 1\n\nThe party arrived.";
    for (const invalid of [content, "  ## Session 1\n\nThe party arrived."]) {
      await expect(replaceStorySoFar(campaign, invalid, "")).rejects.toThrow("Use ###");
      await expect(appendStorySoFar(campaign, invalid)).rejects.toThrow("Use ###");
      for (const field of ["description", "shortDescription", "planningPreferences"] as const) {
        await expect(updateCampaignDetails(campaign, { ...campaign, [field]: invalid }, campaign)).rejects.toThrow("Use ###");
      }
    }
    expect(await readFile(path, "utf8")).toBe(original);
    expect(campaign).toEqual(baseline);

    const accepted = content.replace("## Session", "### Session");
    await replaceStorySoFar(campaign, accepted, "");
    await appendStorySoFar(campaign, "### Session 2\n\nThey returned.");
    const details = { ...campaign, description: accepted, planningPreferences: accepted };
    await updateCampaignDetails(campaign, details, campaign);
    await updateCampaignDetails(campaign, { ...details, name: "Renamed" }, details);
    const reloaded = (await loadCampaign(campaign.dir))!;
    expect(reloaded.description).toBe(accepted);
    expect(reloaded.planningPreferences).toBe(accepted);
    expect(reloaded.storySoFar).toBe(`${accepted}\n\n### Session 2\n\nThey returned.`);
    expect(reloaded.name).toBe("Renamed");
  });

  test("rejects ambiguous campaign backgrounds before creating a campaign folder", async () => {
    await expect(createCampaign(dir, { ...input, description: "## Premise\n\nA campaign." })).rejects.toThrow("Use ###");
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("characters", () => {
  test.each(["characters", "campaign"])("refuses discovery, updates, and removal after the %s directory becomes a symlink", async (target) => {
    const campaign = await createCampaign(dir, { name: "Company", system: "5e", description: "" });
    const character = await createCharacter(campaign, { name: "Mara", className: "Rogue", description: "Original" });
    const original = await readFile(character.path, "utf8");
    const linkedDir = target === "characters" ? join(campaign.dir, "characters") : campaign.dir;
    const outside = join(dir, "outside");
    await rename(linkedDir, outside);
    await symlink(outside, linkedDir);

    expect(await listCharacters(campaign)).toEqual([]);
    await expect(updateCharacter(campaign, character, { ...character, description: "Changed" })).rejects.toThrow();
    await expect(trashCharacter(campaign, character)).rejects.toThrow();
    expect(await readFile(character.path, "utf8")).toBe(original);
    expect(await readdir(join(campaign.dir, ".scribe"))).toEqual([]);
  });

  test("creates, lists, updates, and trashes markdown character records", async () => {
    const campaign = await createCampaign(dir, { name: "Company", system: "Shadowdark", description: "" });
    const first = await createCharacter(campaign, {
      name: "Mara",
      className: "Fighter",
      description: "Carries the broken crown.",
    });
    const duplicate = await createCharacter(campaign, {
      name: "Mara",
      className: "Wizard",
      description: "Knows the old road.",
    });
    expect(first.path).not.toBe(duplicate.path);
    expect((await listCharacters(campaign)).map((character) => character.className)).toEqual(["Fighter", "Wizard"]);

    const renamed = await updateCharacter(campaign, first, {
      name: "Mara Voss",
      className: "Knight",
      description: "### Bond\n\nProtects the heir.",
    });
    expect(renamed.path).toBe(first.path);
    expect(renamed.description).toContain("### Bond");
    await trashCharacter(campaign, renamed);
    expect((await listCharacters(campaign)).map((character) => character.className)).toEqual(["Wizard"]);
    expect(await readdir(join(campaign.dir, ".scribe", "trash", "characters"))).toHaveLength(1);
  });

  test("detects character conflicts and refuses symlinked character directories", async () => {
    const campaign = await createCampaign(dir, { name: "Company", system: "5e", description: "" });
    const character = await createCharacter(campaign, { name: "Mara", className: "Rogue", description: "Old" });
    await writeFile(character.path, serializeFrontmatter({ name: "Mara", class: "Rogue" }, "External edit\n"));
    await expect(updateCharacter(campaign, character, { name: "Mara", className: "Rogue", description: "Mine" })).rejects.toThrow("changed on disk");

    const second = await createCampaign(dir, { name: "Unsafe", system: "5e", description: "" });
    const outside = join(dir, "outside");
    await mkdir(outside);
    await symlink(outside, join(second.dir, "characters"));
    await expect(createCharacter(second, { name: "Escape", className: "", description: "" })).rejects.toThrow("safe directory");
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("naming", () => {
  test("sanitizeFolderName replaces dot-only names that would escape the folder", () => {
    expect(sanitizeFolderName(".")).toBe("Campaign");
    expect(sanitizeFolderName("..")).toBe("Campaign");
    expect(sanitizeFolderName("  ..  ")).toBe("Campaign");
    expect(sanitizeFolderName("")).toBe("Campaign");
    // ordinary names, including ones merely containing dots, are untouched
    expect(sanitizeFolderName("Curse of Strahd")).toBe("Curse of Strahd");
    expect(sanitizeFolderName("Vol. 2")).toBe("Vol. 2");
  });

  test("uniqueName keeps the extension last when disambiguating", () => {
    expect(uniqueName("001-a", ["001-a.md"], { ext: ".md", separator: "-" })).toBe("001-a-2.md");
    expect(uniqueName("Strahd", ["Strahd"])).toBe("Strahd 2");
  });

  test("uniqueName returns the desired name untouched when there is no collision", () => {
    expect(uniqueName("rules", [])).toBe("rules");
    expect(uniqueName("rules", ["other.md"], { ext: ".md" })).toBe("rules.md");
  });

  test("uniqueName walks past multiple collisions to find a free slot", () => {
    expect(
      uniqueName("rules", ["rules", "rules-2", "rules-3"], { separator: "-" }),
    ).toBe("rules-4");
  });

  test("a campaign named '..' stays inside the campaigns folder", async () => {
    const campaign = await createCampaign(dir, { name: "..", system: "5e", description: "" });
    // The campaign dir must be a child of `dir`, not `dir` itself or its parent.
    expect(campaign.dir.startsWith(dir + "/")).toBe(true);
    expect(await readdir(dir)).toEqual(["Campaign"]);
  });
});

describe("sessions", () => {
  test("a colliding session file keeps its .md extension and stays listable", async () => {
    const campaign = await createCampaign(dir, { name: "CoS", system: "5e", description: "" });
    await createSession(campaign, "Death House");
    // Rewind the counter so the next create collides on both number and slug.
    await updateCampaignMeta(campaign, { nextSession: 1 });
    campaign.nextSession = 1;
    const dup = await createSession(campaign, "Death House");

    expect(dup.path.endsWith(".md")).toBe(true);
    const sessions = await listSessions(campaign);
    expect(sessions.map((s) => s.path)).toContain(dup.path);
  });

  test("createSession writes 001-slug.md and bumps nextSession", async () => {
    const campaign = await createCampaign(dir, { name: "CoS", system: "5e", description: "" });
    const session = await createSession(campaign, "Death House");

    expect(session.number).toBe(1);
    expect(session.status).toBe("planning");
    expect(session.path.endsWith(join("sessions", "001-death-house.md"))).toBe(true);

    const raw = await readFile(session.path, "utf8");
    expect(raw).toContain("title: Death House");
    expect(raw).toContain("status: planning");
    expect(raw).toContain("## Plan");
    expect(raw).toContain("## Outcome");

    expect((await loadCampaign(campaign.dir))?.nextSession).toBe(2);
  });

  test("listSessions sorts by number", async () => {
    const campaign = await createCampaign(dir, { name: "CoS", system: "5e", description: "" });
    await createSession(campaign, "One");
    await createSession(campaign, "Two");
    const sessions = await listSessions(campaign);
    expect(sessions.map((s) => s.title)).toEqual(["One", "Two"]);
    expect(sessions.map((s) => s.number)).toEqual([1, 2]);
  });

  test("session discovery and reads refuse symlinks", async () => {
    const campaign = await createCampaign(dir, { name: "CoS", system: "5e", description: "" });
    const outside = join(dir, "outside.md");
    await writeFile(outside, "private notes", "utf8");
    const linkedPath = join(campaign.dir, "sessions", "001-linked.md");
    await symlink(outside, linkedPath);

    expect(await listSessions(campaign)).toEqual([]);
    await expect(
      readSessionNotes({ number: 1, title: "Linked", status: "planning", created: "", path: linkedPath }),
    ).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("private notes");
  });

  test("setSessionStatus updates frontmatter and stamps dates", async () => {
    const campaign = await createCampaign(dir, { name: "CoS", system: "5e", description: "" });
    const session = await createSession(campaign, "One");

    await setSessionStatus(session, "ready");
    let raw = await readFile(session.path, "utf8");
    expect(raw).toContain("status: ready");
    expect(parseFrontmatter(raw).data["ready"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    await setSessionStatus(session, "played");
    raw = await readFile(session.path, "utf8");
    expect(raw).toContain("status: played");
    expect(parseFrontmatter(raw).data["played"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(session.status).toBe("played");
  });

  test("trashSession moves the file into .scribe/trash", async () => {
    const campaign = await createCampaign(dir, { name: "CoS", system: "5e", description: "" });
    const session = await createSession(campaign, "One");

    await trashSession(campaign, session);
    expect(await listSessions(campaign)).toHaveLength(0);

    const trashed = await readdir(join(campaign.dir, ".scribe", "trash"));
    expect(trashed).toEqual(["001-one.md"]);
  });
});

describe("chat log", () => {
  async function setup() {
    return createCampaign(dir, { name: "CoS", system: "5e", description: "" });
  }

  test("save/load round-trips messages; subsequent saves replace the log and clear deletes it", async () => {
    const campaign = await setup();
    await saveChatLog(campaign.dir, 1, "plan", [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);

    const loaded = await loadChatLog(campaign.dir, 1, "plan");
    expect(loaded).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);

    await saveChatLog(campaign.dir, 1, "plan", [{ role: "user", content: "replacement" }]);
    expect(await loadChatLog(campaign.dir, 1, "plan")).toEqual([{ role: "user", content: "replacement" }]);
    await clearChatLog(campaign.dir, 1, "plan");
    expect(await loadChatLog(campaign.dir, 1, "plan")).toEqual([]);
  });

  test("loads empty when no log exists", async () => {
    const campaign = await setup();
    expect(await loadChatLog(campaign.dir, 1, "report")).toEqual([]);
  });

  test("skips corrupt lines", async () => {
    const campaign = await setup();
    const path = chatLogPath(campaign.dir, 1, "plan");
    await Bun.write(path, '{"role":"user","content":"ok"}\nnot json\n');
    const loaded = await loadChatLog(campaign.dir, 1, "plan");
    expect(loaded).toEqual([{ role: "user", content: "ok" }]);
  });

  test("logs are separate per session and mode", async () => {
    const campaign = await setup();
    await saveChatLog(campaign.dir, 1, "plan", [{ role: "user", content: "plan msg" }]);
    await saveChatLog(campaign.dir, 1, "report", [{ role: "user", content: "same session report" }]);
    await saveChatLog(campaign.dir, 2, "report", [{ role: "user", content: "report msg" }]);

    expect(await loadChatLog(campaign.dir, 1, "plan")).toEqual([{ role: "user", content: "plan msg" }]);
    expect(await loadChatLog(campaign.dir, 1, "report")).toEqual([{ role: "user", content: "same session report" }]);
    expect(await loadChatLog(campaign.dir, 2, "plan")).toEqual([]);
    expect(await loadChatLog(campaign.dir, 2, "report")).toHaveLength(1);
  });
});

describe("saveOneshot", () => {
  test("writes a markdown file with frontmatter and body", async () => {
    const path = await saveOneshot(dir, {
      title: "Lighthouse Siege",
      system: "D&D 5e",
      content: "## Plan\n\nThe keep burns at dawn.",
    });

    expect(path).toBe(join(dir, "lighthouse-siege.md"));
    const raw = await readFile(path, "utf8");
    expect(raw).toContain("title: Lighthouse Siege");
    expect(raw).toContain("system: D&D 5e");
    expect(raw).toContain("created: ");
    expect(raw).toContain("## Plan");
    expect(raw).toContain("The keep burns at dawn.");
  });

  test("slugifies the filename", async () => {
    const path = await saveOneshot(dir, { title: "Lighthouse Siege!", content: "boom" });
    expect(path).toBe(join(dir, "lighthouse-siege.md"));
  });

  test("a second save with the same title writes to -2, leaving the original untouched", async () => {
    const first = await saveOneshot(dir, { title: "Lighthouse Siege", content: "original plan" });
    const second = await saveOneshot(dir, { title: "Lighthouse Siege", content: "second plan" });

    expect(first).toBe(join(dir, "lighthouse-siege.md"));
    expect(second).toBe(join(dir, "lighthouse-siege-2.md"));
    expect(await readFile(first, "utf8")).toContain("original plan");
    expect(await readFile(second, "utf8")).toContain("second plan");
  });

  test("concurrent saves with the same title create distinct files without losing content", async () => {
    const contents = Array.from({ length: 8 }, (_, index) => `plan ${index + 1}`);
    const paths = await Promise.all(
      contents.map((content) => saveOneshot(dir, { title: "Lighthouse Siege", content })),
    );

    expect(new Set(paths).size).toBe(contents.length);
    expect(paths.toSorted()).toEqual(
      Array.from({ length: contents.length }, (_, index) =>
        join(dir, index === 0 ? "lighthouse-siege.md" : `lighthouse-siege-${index + 1}.md`),
      ).toSorted(),
    );

    const saved = await Promise.all(paths.map((path) => readFile(path, "utf8")));
    for (const content of contents) {
      expect(saved.filter((document) => document.endsWith(content))).toHaveLength(1);
    }
  });

  test("a symlink occupying a save candidate is preserved and the next suffix is used", async () => {
    const outside = join(dir, "outside.md");
    const oneshotsDir = join(dir, "One-Shots");
    await mkdir(oneshotsDir);
    await writeFile(outside, "must stay untouched", "utf8");
    await symlink(outside, join(oneshotsDir, "ritual.md"));

    const path = await saveOneshot(oneshotsDir, { title: "Ritual", content: "new plan" });

    expect(path).toBe(join(oneshotsDir, "ritual-2.md"));
    expect(await readFile(outside, "utf8")).toBe("must stay untouched");
    expect(await readFile(path, "utf8")).toContain("new plan");
  });

  test("creates a missing target directory", async () => {
    const target = join(dir, "nested", "plans");
    const path = await saveOneshot(target, { title: "Ritual", content: "x" });
    expect(path).toBe(join(target, "ritual.md"));
    expect(await readFile(path, "utf8")).toContain("title: Ritual");
  });

  test("punctuation-only title falls back to oneshot.md", async () => {
    const path = await saveOneshot(dir, { title: "!!!", content: "x" });
    expect(path).toBe(join(dir, "oneshot.md"));
  });

  test("lists regular markdown files in display-name order and unslugs their names", async () => {
    const oneshotsDir = join(dir, "One-Shots");
    const outside = join(dir, "outside.md");
    await saveOneshot(oneshotsDir, { title: "Ziggurat Run", content: "z" });
    await saveOneshot(oneshotsDir, { title: "Ash Vault", content: "a" });
    await writeFile(join(oneshotsDir, "notes.txt"), "ignore me", "utf8");
    await mkdir(join(oneshotsDir, "nested.md"));
    await writeFile(outside, "outside secret", "utf8");
    await symlink(outside, join(oneshotsDir, "linked.md"));

    const listed = await listOneshots(oneshotsDir);
    expect(listed.map(({ slug, displayName }) => ({ slug, displayName }))).toEqual([
      { slug: "ash-vault", displayName: "Ash Vault" },
      { slug: "ziggurat-run", displayName: "Ziggurat Run" },
    ]);
    expect(listed.every(({ body }) => body !== "outside secret")).toBe(true);
    expect(unslugOneshot("lighthouse-siege-2.md")).toBe("Lighthouse Siege 2");
  });

  test("resolves exact slugs or display names without treating input as a path", async () => {
    await saveOneshot(dir, { title: "Lighthouse Siege", content: "plan" });
    expect((await findOneshot(dir, "lighthouse-siege"))?.displayName).toBe("Lighthouse Siege");
    expect((await findOneshot(dir, "Lighthouse Siege"))?.slug).toBe("lighthouse-siege");
    expect(await findOneshot(dir, "../../etc/passwd")).toBeNull();
  });

  test("rejects an ambiguous unslugged display name", async () => {
    await writeFile(join(dir, "foo-bar.md"), "one", "utf8");
    await writeFile(join(dir, "foo--bar.md"), "two", "utf8");
    expect(await findOneshot(dir, "Foo Bar")).toBeNull();
    expect((await findOneshot(dir, "foo--bar"))?.body).toBe("two");
  });

  test("replaces the body while preserving every frontmatter field", async () => {
    const path = await saveOneshot(dir, { title: "Ritual", system: "Shadowdark", content: "old" });
    const saved = await findOneshot(dir, "ritual");
    expect(saved).not.toBeNull();
    await writeOneshot(saved!, "## Revised\n\nNew plan.");

    const { data, body } = parseFrontmatter(await readFile(path, "utf8"));
    expect(data["title"]).toBe("Ritual");
    expect(data["system"]).toBe("Shadowdark");
    expect(data["created"]).not.toBe("");
    expect(body).toBe("## Revised\n\nNew plan.");
  });

  test("refuses to follow a symlink swapped in after discovery", async () => {
    const oneshotsDir = join(dir, "One-Shots");
    const path = await saveOneshot(oneshotsDir, { title: "Ritual", content: "original" });
    const saved = await findOneshot(oneshotsDir, "ritual");
    expect(saved).not.toBeNull();

    const outside = join(dir, "outside.md");
    await writeFile(outside, "must stay untouched", "utf8");
    await unlink(path);
    await symlink(outside, path);

    await expect(writeOneshot(saved!, "replacement")).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("must stay untouched");
  });
});

describe("one-shot map files", () => {
  test("write beside the plan as <slug>.map.md, and redraws replace them", async () => {
    await saveOneshot(dir, { title: "Sunken Abbey", content: "## Map" });
    const saved = (await findOneshot(dir, "sunken-abbey"))!;

    const path = await writeOneshotMap(saved, "Sunken Abbey", "+--+\n|  |\n+--+");
    expect(path).toBe(join(dir, "sunken-abbey.map.md"));
    const { data, body } = parseFrontmatter(await readFile(path, "utf8"));
    expect(data).toMatchObject({ title: "Sunken Abbey", plan: "sunken-abbey" });
    expect(body).toBe("```text\n+--+\n|  |\n+--+\n```\n");

    await writeOneshotMap(saved, "Sunken Abbey", "redrawn");
    expect(await readFile(path, "utf8")).toContain("```text\nredrawn\n```");
    // The plan itself is untouched.
    expect((await findOneshot(dir, "sunken-abbey"))!.body).toBe("## Map");
  });

  test("are not listed or resolvable as plans", async () => {
    await saveOneshot(dir, { title: "Sunken Abbey", content: "## Map" });
    await writeOneshotMap((await findOneshot(dir, "sunken-abbey"))!, "Sunken Abbey", "map");

    expect((await listOneshots(dir)).map((oneshot) => oneshot.slug)).toEqual(["sunken-abbey"]);
    expect(await findOneshot(dir, "sunken-abbey.map")).toBeNull();
  });

  test("a .map.md file the user wrote stays a plan and is never overwritten", async () => {
    await saveOneshot(dir, { title: "Sunken Abbey", content: "## Map" });
    const theirs = join(dir, "sunken-abbey.map.md");
    await writeFile(theirs, "My own hand-drawn map notes.", "utf8");

    expect((await listOneshots(dir)).map((oneshot) => oneshot.slug)).toEqual(["sunken-abbey", "sunken-abbey.map"]);
    await expect(writeOneshotMap((await findOneshot(dir, "sunken-abbey"))!, "Sunken Abbey", "map")).rejects.toThrow(
      "sunken-abbey.map.md already exists and isn't this plan's map",
    );
    expect(await readFile(theirs, "utf8")).toBe("My own hand-drawn map notes.");
  });

  test("won't replace a symlink at the map's name", async () => {
    const oneshotsDir = join(dir, "One-Shots");
    await saveOneshot(oneshotsDir, { title: "Sunken Abbey", content: "## Map" });
    const outside = join(dir, "outside.md");
    await writeFile(outside, "must stay untouched", "utf8");
    await symlink(outside, join(oneshotsDir, "sunken-abbey.map.md"));

    await expect(
      writeOneshotMap((await findOneshot(oneshotsDir, "sunken-abbey"))!, "Sunken Abbey", "map"),
    ).rejects.toThrow("isn't this plan's map");
    expect(await readFile(outside, "utf8")).toBe("must stay untouched");
  });
});
