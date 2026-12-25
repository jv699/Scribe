/**
 * The terminal app's settings: a JSON config file (default
 * `~/.config/scribe/config.json`, moved with `SCRIBE_CONFIG_DIR`), `~`
 * expansion, and the folders the settings name. The `Settings` shape and its
 * pure helpers live in core (`@scribe/core/store/settings.ts`).
 */
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { errorMessage } from "@scribe/core/format.ts";
import { keyFor } from "@scribe/core/platform/keys.ts";
import { keyVarProblem } from "@scribe/core/provider/check.ts";
import type { ReasoningEffort } from "@scribe/core/provider/types.ts";
import {
  DIR_SETTINGS,
  parseConfigObject,
  PATH_SETTINGS,
  settingsFromConfig,
  THINKING_SETTINGS,
  type Settings,
  type ThinkingMode,
} from "@scribe/core/store/settings.ts";
import { abbreviateHome, expandHome } from "./home.ts";

export { abbreviateHome, expandHome };

const DEFAULT_SETTINGS: Settings = {
  campaignsDir: join(homedir(), "Scribe"),
  oneshotsDir: join(homedir(), "Scribe", "One-Shots"),
  sourcesDir: join(homedir(), "Scribe", "Sources"),
  benchDir: join(homedir(), "Scribe", "Bench"),
};

export function defaultConfigDir(): string {
  // Relocates config and instruction files together.
  const override = process.env["SCRIBE_CONFIG_DIR"];
  if (override && override.trim() !== "") return expandHome(override);
  return join(homedir(), ".config", "scribe");
}

export function defaultConfigPath(): string {
  return join(defaultConfigDir(), "config.json");
}

/** How the config file was found: `created` on a first run, when the defaults were just written. */
export type ConfigStatus = "loaded" | "created";

/** The settings that name a variable holding a key. */
const KEY_SETTINGS = ["apiKeyEnv", "namesApiKeyEnv"] as const satisfies readonly (keyof Settings)[];

/** What to tell the user about a key setting that had to be ignored. Never quotes it: it may be a key. */
export type KeyProblems = { [K in (typeof KEY_SETTINGS)[number]]?: string };

export interface LoadedSettings {
  settings: Settings;
  status: ConfigStatus;
  keyProblems: KeyProblems;
}

/**
 * Load settings, creating the config file (and campaigns dir) with defaults
 * on first run. `configPath` is injectable for tests.
 */
export async function loadSettings(configPath: string = defaultConfigPath()): Promise<Settings> {
  return (await loadSettingsWithStatus(configPath)).settings;
}

/**
 * `loadSettings`, also saying whether this was a first run. The UI shows the
 * defaults on its Settings screen; print mode has no screen, so it refuses to
 * run on settings the user never chose.
 *
 * A config that isn't a JSON object throws, like one that can't be read:
 * starting on defaults hid the problem, and saving Settings then wrote the
 * defaults over the user's file. Scribe only writes valid JSON, so a broken
 * file was hand-edited, and whoever edited it can fix it.
 *
 * A key pasted where a variable's name goes is dropped here, before anything
 * can log it, print it or send it back in an error (`keyProblems`).
 */
export async function loadSettingsWithStatus(
  configPath: string = defaultConfigPath(),
): Promise<LoadedSettings> {
  const raw = await readConfig(configPath);
  let settings: Settings = { ...DEFAULT_SETTINGS };
  if (raw !== null) {
    const config = parseConfigObject(raw);
    if (!config) {
      throw new Error(
        `${abbreviateHome(configPath)} isn't valid JSON. Fix it, or move it aside and Scribe will start with fresh settings.`,
      );
    }
    settings = settingsFromConfig(config, DEFAULT_SETTINGS);
  }

  for (const key of DIR_SETTINGS) settings[key] = expandHome(settings[key]);
  for (const key of PATH_SETTINGS) {
    const path = settings[key];
    if (path) settings[key] = expandHome(path);
  }

  const keyProblems = dropBadKeyVars(settings, configPath);

  if (raw === null) await writeConfig(settings, configPath);
  await ensureDirs(settings);

  return { settings, status: raw === null ? "created" : "loaded", keyProblems };
}

function dropBadKeyVars(settings: Settings, configPath: string): KeyProblems {
  const problems: KeyProblems = {};
  for (const key of KEY_SETTINGS) {
    const value = settings[key]?.trim();
    // Whatever a variable is called, one that is set works.
    if (!value || keyFor(value) !== undefined || !keyVarProblem(value)) continue;
    delete settings[key];
    problems[key] =
      `"${key}" in ${abbreviateHome(configPath)} doesn't look like an environment variable's name, and none by that name is set, so it was ignored. ` +
      "If it is a key, take it out of that file: put it in a variable, and give the variable's name instead.";
  }
  return problems;
}

/**
 * The config file's text, or null when there is none. Only a missing file is
 * a first run: defaults written over a config that exists but can't be read
 * would lose the user's settings.
 */
async function readConfig(configPath: string): Promise<string | null> {
  try {
    return await readFile(configPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`couldn't read ${abbreviateHome(configPath)} (${code ?? errorMessage(error)})`);
  }
}

/** The folders the app expects to exist. Not the bench folder: its first run makes it. */
async function ensureDirs(settings: Settings): Promise<void> {
  for (const dir of [settings.campaignsDir, settings.oneshotsDir, settings.sourcesDir]) {
    await mkdir(dir, { recursive: true });
  }
}

async function writeConfig(settings: Settings, configPath: string): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
}

/** The write in flight, if any: saves queue behind it. */
let lastSave: Promise<void> = Promise.resolve();

/**
 * Runs config writes one at a time in call order, so two quick ones
 * (/thinking pressed twice, or /effort during a Settings save) can't land out
 * of order and leave the file holding the older value. A failed write doesn't
 * block the next one.
 */
function queueSave(write: () => Promise<void>): Promise<void> {
  const save = lastSave.catch(() => {}).then(write);
  lastSave = save;
  return save;
}

/** Write `settings` to the config file, through the save queue. */
export function saveSettings(settings: Settings, configPath: string = defaultConfigPath()): Promise<void> {
  return queueSave(async () => {
    await ensureDirs(settings);
    await writeConfig(settings, configPath);
  });
}

/**
 * Change only the given keys in the file (`undefined` removes one), leaving
 * everything else as it is on disk: hand edits made while Scribe runs and keys
 * this version doesn't know survive, and no folders are created. A file that
 * isn't a JSON object — broken by hand since Scribe started — is refused
 * rather than replaced.
 */
function saveConfigKeys(
  changes: { [K in keyof Settings]?: Settings[K] | undefined },
  configPath: string,
): Promise<void> {
  return queueSave(async () => {
    const raw = await readConfig(configPath);
    let config: Record<string, unknown> = {};
    if (raw !== null) {
      const parsed = parseConfigObject(raw);
      if (!parsed) throw new Error(`${abbreviateHome(configPath)} isn't valid JSON; fix or remove it first`);
      config = parsed;
    }
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete config[key];
      else config[key] = value;
    }
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  });
}

/** Save only `reasoningEffort` (unset removes it); see `saveConfigKeys`. */
export function saveReasoningEffort(
  effort: ReasoningEffort | undefined,
  configPath: string = defaultConfigPath(),
): Promise<void> {
  return saveConfigKeys({ reasoningEffort: effort }, configPath);
}

/** Save only `mode`'s "show thinking" setting; see `saveConfigKeys`. */
export function saveThinking(mode: ThinkingMode, show: boolean, configPath: string = defaultConfigPath()): Promise<void> {
  return saveConfigKeys({ [THINKING_SETTINGS[mode]]: show }, configPath);
}
