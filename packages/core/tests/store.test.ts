import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, readdir, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";

import { parseFrontmatter, serializeFrontmatter } from "../src/store/frontmatter.ts";
import {
  loadSettings,
  loadSettingsWithStatus,
  saveReasoningEffort,
  saveSettings,
  saveThinking,
  showsThinking,
  withThinking,
} from "../src/store/settings.ts";
import { loadInstructions, loadOneshotInstructions, loadPromptOverride } from "../src/store/instructions.ts";
import { sanitizeFolderName, uniqueName } from "../src/store/naming.ts";
import { makeMemoryWorkspace } from "./helpers/memory-fs.ts";
import { describeStoreContract } from "./helpers/store-contract.ts";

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
});

describeStoreContract("memory", async () => ({ workspace: makeMemoryWorkspace() }));
