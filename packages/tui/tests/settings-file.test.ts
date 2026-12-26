/**
 * The terminal app's settings file: defaults on a first run, `~` expansion,
 * hand-edited and broken configs, and the save queue.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, readdir, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";

import { showsThinking, withThinking } from "@scribe/core/store/settings.ts";
import {
  loadSettings,
  loadSettingsWithStatus,
  saveReasoningEffort,
  saveSettings,
  saveThinking,
} from "../src/platform/settings-file.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scribe-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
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

  test("a folder that can't be made is reported, and doesn't stop startup", async () => {
    const configPath = join(dir, "config.json");
    const file = join(dir, "a-file");
    await Bun.write(file, "");
    await Bun.write(configPath, JSON.stringify({ campaignsDir: join(file, "Scribe"), oneshotsDir: join(dir, "one"), sourcesDir: file }));
    const { settings, folderProblems } = await loadSettingsWithStatus(configPath);
    expect(settings.campaignsDir).toBe(join(file, "Scribe"));
    expect(Object.keys(folderProblems)).toEqual(["campaignsDir", "sourcesDir"]);
    expect(folderProblems.campaignsDir).toContain(join(file, "Scribe"));
    // It doesn't keep another setting from being saved, but choosing such a folder is refused.
    await saveSettings({ ...settings, model: "new" }, settings, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("new");
    await expect(saveSettings({ ...settings, oneshotsDir: file }, settings, configPath)).rejects.toThrow("Couldn't open or create the folder");
    expect(JSON.parse(await readFile(configPath, "utf8")).oneshotsDir).toBe(join(dir, "one"));
  });

  test("says whether this was a first run", async () => {
    const configPath = join(dir, "status", "config.json");
    expect((await loadSettingsWithStatus(configPath)).status).toBe("created");
    await Bun.write(configPath, JSON.stringify({ campaignsDir: join(dir, "campaigns") }));
    expect((await loadSettingsWithStatus(configPath)).status).toBe("loaded");
  });

  test("a key pasted where a key variable's name goes is ignored, and never repeated", async () => {
    const configPath = join(dir, "config.json");
    const [api, names] = ["sk-test-0123456789abcdef", "pk-names-0123456789"];
    await Bun.write(configPath, JSON.stringify({ campaignsDir: join(dir, "campaigns"), model: "mine", apiKeyEnv: api, namesApiKeyEnv: names }));
    const { settings, keyProblems } = await loadSettingsWithStatus(configPath);
    expect(settings.apiKeyEnv).toBeUndefined();
    expect(settings.namesApiKeyEnv).toBeUndefined();
    expect(settings.model).toBe("mine");
    expect(keyProblems.apiKeyEnv).toContain("apiKeyEnv");
    expect(keyProblems.apiKeyEnv).toContain("config.json");
    expect(keyProblems.namesApiKeyEnv).toContain("namesApiKeyEnv");
    expect(JSON.stringify({ settings, keyProblems })).not.toMatch(/0123456789/);
  });

  test("a key variable's name is kept, set or not", async () => {
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ campaignsDir: join(dir, "campaigns"), apiKeyEnv: "XAI_TEST_UNSET_KEY" }));
    const { settings, keyProblems } = await loadSettingsWithStatus(configPath);
    expect(settings.apiKeyEnv).toBe("XAI_TEST_UNSET_KEY");
    expect(keyProblems).toEqual({});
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
      settings,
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
    await saveSettings({ ...dirs, reasoningEffort: "high" }, dirs, configPath);
    expect((await loadSettings(configPath)).reasoningEffort).toBe("high");

    await saveSettings(dirs, { ...dirs, reasoningEffort: "high" }, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).not.toHaveProperty("reasoningEffort");
    expect((await loadSettings(configPath)).reasoningEffort).toBeUndefined();
  });

  test("/effort's save changes only that key, leaving the rest of the file as it is on disk", async () => {
    const configPath = join(dir, "config.json");
    // A hand edit made while Scribe runs, ~ paths, and a key this version doesn't know.
    const onDisk = { campaignsDir: "~/Elsewhere", model: "edited-by-hand", futureSetting: [1, 2] };
    await Bun.write(configPath, JSON.stringify(onDisk));

    await saveReasoningEffort("medium", tempDirs(), configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...onDisk, reasoningEffort: "medium" });

    await saveReasoningEffort(undefined, tempDirs(), configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(onDisk);
    // No folders are made for it, so an unreachable data folder can't make it fail.
    expect(await readdir(dir)).toEqual(["config.json"]);
  });

  test("/effort's save refuses a corrupt config rather than replacing it", async () => {
    const configPath = join(dir, "config.json");
    for (const corrupt of ['{"model": "mine",}', "[1]", "null"]) {
      await Bun.write(configPath, corrupt);
      await expect(saveReasoningEffort("high", tempDirs(), configPath)).rejects.toThrow(/isn't valid JSON/);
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
      settings,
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
    await saveSettings(settings, settings, join(dir, "config", "config.json"));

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

    await saveSettings(withThinking(withThinking(settings, "oneshot", false), "bench", true), settings, configPath);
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
    const first = saveSettings({ ...deep, showThinkingCampaign: false }, base, configPath);
    const broken = saveSettings(failing, base, configPath);
    const last = saveSettings({ ...base, showThinkingCampaign: true }, base, configPath);
    await first;
    await expect(broken).rejects.toThrow();
    await last;
    expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({ showThinkingCampaign: true });
  });

  test("/thinking's save changes only its mode's key, leaving the rest of the file as it is", async () => {
    const configPath = join(dir, "config.json");
    const onDisk = { campaignsDir: "~/Elsewhere", reasoningEffort: "low", futureSetting: { a: 1 } };
    await Bun.write(configPath, JSON.stringify(onDisk));
    await saveThinking("oneshot", false, tempDirs(), configPath);
    await saveThinking("campaign", true, tempDirs(), configPath);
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
    const settingsSave = saveSettings({ ...tempDirs(), campaignsDir: join(dir, "a", "b", "c", "d", "e", "f") }, tempDirs(), configPath);
    const thinkingSave = saveThinking("bench", false, tempDirs(), configPath);
    await Promise.all([settingsSave, thinkingSave]);
    const saved = JSON.parse(await readFile(configPath, "utf8"));
    expect(saved.showThinkingBench).toBe(false);
    expect(saved.campaignsDir).toBe(join(dir, "a", "b", "c", "d", "e", "f"));
  });

  test("saving Settings writes only what changed on the screen, leaving hand edits made meanwhile", async () => {
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ ...tempDirs(), model: "old", namesApiKeyEnv: "NAMES" }));
    const settings = await loadSettings(configPath);
    const edited = { ...tempDirs(), campaignsDir: "~/Elsewhere", model: "old", namesApiKeyEnv: "NAMES", oneshotPromptOverride: "~/mine.md", futureSetting: [1] };
    await Bun.write(configPath, JSON.stringify(edited));

    const { namesApiKeyEnv: _cleared, ...next } = { ...settings, model: "new" };
    await saveSettings(next, settings, configPath);
    const { namesApiKeyEnv: _gone, ...kept } = edited;
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...kept, model: "new" });
  });

  test("saving Settings refuses a config broken by hand since, and writes a missing one whole", async () => {
    const configPath = join(dir, "config.json");
    const settings = { ...tempDirs(), model: "mine" };
    await Bun.write(configPath, '{"model": "mine",}');
    await expect(saveSettings({ ...settings, model: "new" }, settings, configPath)).rejects.toThrow(/isn't valid JSON/);
    expect(await readFile(configPath, "utf8")).toBe('{"model": "mine",}');

    await rm(configPath);
    await saveSettings({ ...settings, apiKeyEnv: "MY_KEY" }, settings, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...settings, apiKeyEnv: "MY_KEY" });
  });

  test("saving Settings takes a pasted key that was ignored on loading out of the file", async () => {
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ ...tempDirs(), apiKeyEnv: "sk-pasted-0123456789" }));
    const settings = await loadSettings(configPath);
    await saveSettings({ ...settings, model: "new" }, settings, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...tempDirs(), model: "new" });
  });

  test("a linked config is written where it really is, keeping its permissions, and stays linked", async () => {
    const configPath = join(dir, "config.json");
    const real = join(dir, "dotfiles", "scribe.json");
    await Bun.write(real, JSON.stringify(tempDirs()));
    await chmod(real, 0o600);
    await symlink(join("dotfiles", "scribe.json"), configPath);
    const settings = await loadSettings(configPath);
    await saveSettings({ ...settings, model: "new" }, settings, configPath);
    await saveReasoningEffort("low", tempDirs(), configPath);
    expect((await lstat(configPath)).isSymbolicLink()).toBe(true);
    expect((await lstat(real)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(real, "utf8"))).toEqual({ ...tempDirs(), model: "new", reasoningEffort: "low" });
    expect(await readdir(join(dir, "dotfiles"))).toEqual(["scribe.json"]);
  });

  test("a link to a config that isn't there yet is a first run, written through it", async () => {
    const configPath = join(dir, "config.json");
    await symlink(join("dotfiles", "scribe.json"), configPath);
    expect((await loadSettingsWithStatus(configPath)).status).toBe("created");
    expect(JSON.parse(await readFile(join(dir, "dotfiles", "scribe.json"), "utf8"))).toHaveProperty("campaignsDir");
    expect((await lstat(configPath)).isSymbolicLink()).toBe(true);
  });

  test("a chain of links, and a link inside a linked folder, are followed to where they really lead", async () => {
    const real = join(dir, "dotfiles", "scribe");
    await mkdir(real, { recursive: true });
    await symlink(real, join(dir, "config"));
    await symlink("../first.json", join(real, "config.json"));
    await symlink("kept.json", join(dir, "dotfiles", "first.json"));
    const configPath = join(dir, "config", "config.json");
    expect((await loadSettingsWithStatus(configPath)).status).toBe("created");
    expect(await readdir(join(dir, "dotfiles"))).toEqual(expect.arrayContaining(["first.json", "kept.json", "scribe"]));
    expect((await loadSettingsWithStatus(configPath)).status).toBe("loaded");
  });

  test("/effort and /thinking write every setting when the file has gone, so a later save loses none", async () => {
    const configPath = join(dir, "config.json");
    const settings = { ...tempDirs(), baseUrl: "https://mine.example/v1", model: "mine" };
    await saveReasoningEffort("high", settings, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...settings, reasoningEffort: "high" });
    await rm(configPath);
    await saveThinking("oneshot", false, settings, configPath);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...settings, showThinkingOneshot: false });
  });

  test("a thinking setting that isn't true or false reads as unset", async () => {
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify({ ...tempDirs(), showThinkingCampaign: "false" }));
    const settings = await loadSettings(configPath);
    expect(settings.showThinkingCampaign).toBeUndefined();
    expect(showsThinking(settings, "campaign")).toBe(true);
  });
});
