import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { errorMessage } from "../format.ts";
import { isReasoningEffort, type ReasoningEffort } from "../provider/types.ts";

export interface Settings {
  /** One folder per campaign. */
  campaignsDir: string;
  oneshotsDir: string;
  /** Source PDFs organized by system folder. */
  sourcesDir: string;
  /** ScribeBench runs; unlike the others, created by the first run rather than at startup. */
  benchDir: string;
  baseUrl?: string;
  model?: string;
  /** Name of the env var holding the API key — never the key itself. */
  apiKeyEnv?: string;
  /**
   * Sent with every chat request; unset sends nothing and leaves it to the
   * provider. Changed with /effort in a chat rather than on the Settings screen.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * Name of the env var holding a Behind the Name key, for real-world names.
   * Unset means DEFAULT_NAMES_KEY_ENV; an unset variable means offline names.
   */
  namesApiKeyEnv?: string;
  /**
   * Advanced, config-file only: path to a file replacing the built-in campaign
   * core prompt. Campaign context and the user's instructions still apply.
   */
  systemPromptOverride?: string;
  /** Advanced, config-file only: same, for the one-shot core prompt. */
  oneshotPromptOverride?: string;
  /** Show the model's reasoning in campaign session chats. Unset means shown. */
  showThinkingCampaign?: boolean;
  /** Same, in the Drafting Table. */
  showThinkingOneshot?: boolean;
  /** Same, in ScribeBench run transcripts. */
  showThinkingBench?: boolean;
}

/** The parts of the app with their own "show thinking" setting. */
export type ThinkingMode = "campaign" | "oneshot" | "bench";

const THINKING_SETTINGS = {
  campaign: "showThinkingCampaign",
  oneshot: "showThinkingOneshot",
  bench: "showThinkingBench",
} as const satisfies Record<ThinkingMode, keyof Settings>;

/** Whether `mode` shows the model's reasoning; on unless turned off. */
export function showsThinking(settings: Settings, mode: ThinkingMode): boolean {
  return settings[THINKING_SETTINGS[mode]] ?? true;
}

/** `settings` with `mode`'s thinking setting changed. */
export function withThinking(settings: Settings, mode: ThinkingMode, show: boolean): Settings {
  return { ...settings, [THINKING_SETTINGS[mode]]: show };
}

const DEFAULT_SETTINGS: Settings = {
  campaignsDir: join(homedir(), "Scribe"),
  oneshotsDir: join(homedir(), "Scribe", "One-Shots"),
  sourcesDir: join(homedir(), "Scribe", "Sources"),
  benchDir: join(homedir(), "Scribe", "Bench"),
};

const DIR_SETTINGS = ["campaignsDir", "oneshotsDir", "sourcesDir", "benchDir"] as const satisfies readonly (keyof Settings)[];
/** Config-file paths to prompt files; `~` is expanded like the directories. */
const PATH_SETTINGS = ["systemPromptOverride", "oneshotPromptOverride"] as const satisfies readonly (keyof Settings)[];

const OPTIONAL_STRING_SETTINGS = [
  "baseUrl",
  "model",
  "apiKeyEnv",
  "namesApiKeyEnv",
  "systemPromptOverride",
  "oneshotPromptOverride",
] as const satisfies readonly (keyof Settings)[];

/** Accept only well-typed values from hand-edited config. */
function settingsFromJson(raw: Record<string, unknown>): Settings {
  const settings: Settings = { ...DEFAULT_SETTINGS };

  for (const key of [...DIR_SETTINGS, ...OPTIONAL_STRING_SETTINGS]) {
    const candidate = raw[key];
    if (typeof candidate === "string" && candidate.trim() !== "") settings[key] = candidate;
  }
  // Anything but a known level (a typo, a level from another tool) means unset, not an error.
  if (isReasoningEffort(raw["reasoningEffort"])) settings.reasoningEffort = raw["reasoningEffort"];
  for (const key of Object.values(THINKING_SETTINGS)) {
    const candidate = raw[key];
    if (typeof candidate === "boolean") settings[key] = candidate;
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

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function abbreviateHome(path: string): string {
  if (path === homedir()) return "~";
  if (path.startsWith(homedir() + "/")) return "~" + path.slice(homedir().length);
  return path;
}

/** How the config file was found: `created` on a first run, when the defaults were just written. */
export type ConfigStatus = "loaded" | "created";

/** The config file's object, or null when the text isn't a JSON object. */
function parseConfigObject(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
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
 */
export async function loadSettingsWithStatus(
  configPath: string = defaultConfigPath(),
): Promise<{ settings: Settings; status: ConfigStatus }> {
  const raw = await readConfig(configPath);
  let settings: Settings = { ...DEFAULT_SETTINGS };
  if (raw !== null) {
    const config = parseConfigObject(raw);
    if (!config) {
      throw new Error(
        `${abbreviateHome(configPath)} isn't valid JSON. Fix it, or move it aside and Scribe will start with fresh settings.`,
      );
    }
    settings = settingsFromJson(config);
  }

  for (const key of DIR_SETTINGS) settings[key] = expandHome(settings[key]);
  for (const key of PATH_SETTINGS) {
    const path = settings[key];
    if (path) settings[key] = expandHome(path);
  }

  if (raw === null) await writeConfig(settings, configPath);
  await ensureDirs(settings);

  return { settings, status: raw === null ? "created" : "loaded" };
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
