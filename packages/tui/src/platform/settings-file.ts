/**
 * The terminal app's settings: a JSON config file (default
 * `~/.config/scribe/config.json`, moved with `SCRIBE_CONFIG_DIR`), `~`
 * expansion, and the folders they name, which only this app has. The settings
 * every host shares live in core (`@scribe/core/store/settings.ts`).
 */
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { mkdir, readlink, realpath } from "node:fs/promises";
import { errorMessage } from "@scribe/core/format.ts";
import { keyFor } from "@scribe/core/platform/keys.ts";
import { keyVarProblem } from "@scribe/core/provider/check.ts";
import type { ReasoningEffort } from "@scribe/core/provider/types.ts";
import { makeSerial } from "@scribe/core/serial.ts";
import {
  parseConfigObject,
  settingsFromConfig,
  textSetting,
  THINKING_SETTINGS,
  type Settings,
  type ThinkingMode,
} from "@scribe/core/store/settings.ts";
import { errorFields, log } from "../log.ts";
import { abbreviateHome, expandHome } from "./home.ts";
import { makeNodeFs } from "./node-fs.ts";

export { abbreviateHome, expandHome };

/** Where each kind of file is kept. */
export interface FolderSettings {
  /** One folder per campaign. */
  campaignsDir: string;
  oneshotsDir: string;
  /** Source PDFs organized by system folder. */
  sourcesDir: string;
  /** ScribeBench runs; unlike the others, created by the first run rather than at startup. */
  benchDir: string;
}

export interface TerminalSettings extends Settings, FolderSettings {}

const DEFAULT_FOLDERS: FolderSettings = {
  campaignsDir: join(homedir(), "Scribe"),
  oneshotsDir: join(homedir(), "Scribe", "One-Shots"),
  sourcesDir: join(homedir(), "Scribe", "Sources"),
  benchDir: join(homedir(), "Scribe", "Bench"),
};

/** Paths to prompt files; `~` is expanded in them as in the folders. */
const PATH_SETTINGS = ["systemPromptOverride", "oneshotPromptOverride"] as const satisfies readonly (keyof Settings)[];

/** The settings a config file holds, with its `~` expanded and the default for each folder it doesn't name. */
function terminalSettings(config: Record<string, unknown>): TerminalSettings {
  const settings: TerminalSettings = { ...DEFAULT_FOLDERS, ...settingsFromConfig(config) };
  for (const key of Object.keys(DEFAULT_FOLDERS) as (keyof FolderSettings)[]) {
    settings[key] = expandHome(textSetting(config[key]) ?? DEFAULT_FOLDERS[key]);
  }
  for (const key of PATH_SETTINGS) {
    const path = settings[key];
    if (path) settings[key] = expandHome(path);
  }
  return settings;
}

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
  settings: TerminalSettings;
  status: ConfigStatus;
  keyProblems: KeyProblems;
  folderProblems: FolderProblems;
}

/**
 * Load settings, creating the config file (and campaigns dir) with defaults
 * on first run. `configPath` is injectable for tests.
 */
export async function loadSettings(configPath: string = defaultConfigPath()): Promise<TerminalSettings> {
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
  const file = await openConfig(configPath);
  const config = file.text === null ? {} : parseConfigObject(file.text);
  if (!config) {
    throw new Error(
      `${abbreviateHome(configPath)} isn't valid JSON. Fix it, or move it aside and Scribe will start with fresh settings.`,
    );
  }
  const settings = terminalSettings(config);
  const keyProblems = dropBadKeyVars(settings, configPath);

  if (file.text === null) await file.replace(settings);
  // A folder that can't be made (an unplugged drive) mustn't keep the user from Settings, where it can be changed.
  const folderProblems: FolderProblems = {};
  for (const key of FOLDER_SETTINGS) {
    const problem = await folderProblem(settings[key]);
    if (problem) folderProblems[key] = problem;
  }

  return { settings, status: file.text === null ? "created" : "loaded", keyProblems, folderProblems };
}

/** Whether a key setting can't be a variable's name, and so may be a key. Whatever a variable is called, one that is set works. */
function isBadKeyVar(setting: unknown): boolean {
  const value = typeof setting === "string" ? setting.trim() : "";
  return value !== "" && keyFor(value) === undefined && keyVarProblem(value) !== null;
}

function dropBadKeyVars(settings: TerminalSettings, configPath: string): KeyProblems {
  const problems: KeyProblems = {};
  for (const key of KEY_SETTINGS) {
    if (!isBadKeyVar(settings[key])) continue;
    delete settings[key];
    problems[key] =
      `"${key}" in ${abbreviateHome(configPath)} doesn't look like an environment variable's name, and none by that name is set, so it was ignored. ` +
      "If it is a key, take it out of that file: put it in a variable, and give the variable's name instead.";
  }
  return problems;
}

interface ConfigFile {
  /** Null when there is no file. */
  text: string | null;
  /** Put `config` in the file's place: whole or not at all, and never over an edit made since it was opened. */
  replace(config: object): Promise<void>;
}

/**
 * The config file, through a link at its name: one kept with the user's
 * dotfiles stays there and stays linked. Only a missing file is a first run:
 * defaults written over a config that exists but can't be read would lose the
 * user's settings.
 */
async function openConfig(configPath: string): Promise<ConfigFile> {
  try {
    const target = await configTarget(configPath);
    const fs = makeNodeFs(dirname(target));
    const name = basename(target);
    const file = await fs.readText(name);
    return {
      text: file?.text ?? null,
      replace: async (config) => {
        await fs.writeText(name, JSON.stringify(config, null, 2) + "\n", file ? { expected: file.version } : {});
      },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`couldn't read ${abbreviateHome(configPath)} (${code ?? errorMessage(error)})`);
  }
}

/** Where the config really is, or will be: a link, or a chain of them, may point at a file that isn't there yet. */
async function configTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    // A loop is ELOOP, so following links by hand always ends.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const link = await readlink(path).catch(() => null);
    if (link === null) return path;
    // A link is relative to the folder it is really in, which may itself be reached through one.
    return configTarget(resolve(await realpath(dirname(path)), link));
  }
}

/** The folders the app expects to exist. Not the bench folder: its first run makes it. */
const FOLDER_SETTINGS = ["campaignsDir", "oneshotsDir", "sourcesDir"] as const satisfies readonly (keyof FolderSettings)[];

/** Why a folder the settings name can't be used, for each that can't. */
export type FolderProblems = Partial<Record<(typeof FOLDER_SETTINGS)[number], string>>;

/** Makes them, refusing a changed one that can't be made. One that was there before mustn't keep other settings from being saved. */
async function ensureDirs(next: TerminalSettings, saved: TerminalSettings): Promise<void> {
  for (const key of FOLDER_SETTINGS) {
    const problem = await folderProblem(next[key]);
    if (problem && next[key] !== saved[key]) throw new Error(problem);
  }
}

/** Makes the folder if it isn't there; null once it is, else what to tell the user. */
export async function folderProblem(dir: string): Promise<string | null> {
  try {
    await mkdir(dir, { recursive: true });
    return null;
  } catch (error) {
    log("settings.folder-failed", errorFields(error));
    return `Couldn't open or create the folder ${abbreviateHome(dir)} (${errorMessage(error)}).`;
  }
}

/**
 * Runs config writes one at a time in call order, so two quick ones
 * (/thinking pressed twice, or /effort during a Settings save) can't land out
 * of order and leave the file holding the older value.
 */
const queueSave = makeSerial();

/**
 * Save the settings that differ between `next` and `saved`, what the file held
 * as far as this run knows. Everything else stays as it is on disk, as in
 * `saveConfigKeys`. With no file there (any more), `next` is written whole.
 */
export function saveSettings(next: TerminalSettings, saved: TerminalSettings, configPath: string = defaultConfigPath()): Promise<void> {
  return queueSave(async () => {
    await ensureDirs(next, saved);
    const changes: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(saved), ...Object.keys(next)]) as Set<keyof TerminalSettings>) {
      if (next[key] !== saved[key]) changes[key] = next[key];
    }
    await editConfig(configPath, (config) => {
      if (config === null) return { ...next };
      // Ignored when it was loaded, so the user sees a blank field: saving that takes the key out of the file.
      for (const key of KEY_SETTINGS) if (isBadKeyVar(config[key])) delete config[key];
      return withChanges(config, changes);
    });
  });
}

/**
 * Change only the given keys in the file (`undefined` removes one), leaving
 * everything else as it is on disk: hand edits made while Scribe runs and keys
 * this version doesn't know survive, and no folders are created. With no file
 * there any more, `saved` is written with them: a file holding only these keys
 * would pass for the user's whole configuration.
 */
function saveConfigKeys(
  changes: { [K in keyof TerminalSettings]?: TerminalSettings[K] | undefined },
  saved: TerminalSettings,
  configPath: string,
): Promise<void> {
  return queueSave(() => editConfig(configPath, (config) => withChanges(config ?? { ...saved }, changes)));
}

function withChanges(config: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
  const next = { ...config };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
}

/**
 * Replace the file's object with `edit` of it (null when there is no file). A
 * file that isn't a JSON object, broken by hand since Scribe started, is
 * refused rather than replaced.
 */
async function editConfig(
  configPath: string,
  edit: (config: Record<string, unknown> | null) => Record<string, unknown>,
): Promise<void> {
  const file = await openConfig(configPath);
  const config = file.text === null ? null : parseConfigObject(file.text);
  if (file.text !== null && !config) throw new Error(`${abbreviateHome(configPath)} isn't valid JSON; fix or remove it first`);
  await file.replace(edit(config));
}

/** Save only `reasoningEffort` (unset removes it); see `saveConfigKeys`. */
export function saveReasoningEffort(
  effort: ReasoningEffort | undefined,
  saved: TerminalSettings,
  configPath: string = defaultConfigPath(),
): Promise<void> {
  return saveConfigKeys({ reasoningEffort: effort }, saved, configPath);
}

/** Save only `mode`'s "show thinking" setting; see `saveConfigKeys`. */
export function saveThinking(
  mode: ThinkingMode,
  show: boolean,
  saved: TerminalSettings,
  configPath: string = defaultConfigPath(),
): Promise<void> {
  return saveConfigKeys({ [THINKING_SETTINGS[mode]]: show }, saved, configPath);
}
