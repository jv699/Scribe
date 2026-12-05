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
function settingsFromJson(value: unknown): Settings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ...DEFAULT_SETTINGS };
  const raw = value as Record<string, unknown>;
  const settings: Settings = { ...DEFAULT_SETTINGS };

  for (const key of [...DIR_SETTINGS, ...OPTIONAL_STRING_SETTINGS]) {
    const candidate = raw[key];
    if (typeof candidate === "string" && candidate.trim() !== "") settings[key] = candidate;
  }
  // Anything but a known level (a typo, a level from another tool) means unset, not an error.
  if (isReasoningEffort(raw["reasoningEffort"])) settings.reasoningEffort = raw["reasoningEffort"];
  return settings;
}

export function defaultConfigDir(): string {
  // Relocates config and instruction files together.
  const override = process.env["SCRIBE_CONFIG_DIR"];
  if (override && override.trim() !== "") return expandHome(override);
  return join(homedir(), ".config", "scribe");
}

function defaultConfigPath(): string {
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

/**
 * Load settings, creating the config file (and campaigns dir) with defaults
 * on first run. `configPath` is injectable for tests.
 */
export async function loadSettings(configPath: string = defaultConfigPath()): Promise<Settings> {
  let raw: string | null = null;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    // Only a missing file is a first run: defaults written over a config that
    // exists but can't be read would lose the user's settings.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw new Error(`couldn't read ${abbreviateHome(configPath)} (${code ?? errorMessage(error)})`);
  }

  let settings: Settings = { ...DEFAULT_SETTINGS };
  if (raw !== null) {
    try {
      settings = settingsFromJson(JSON.parse(raw) as unknown);
    } catch {
      // Corrupt config — keep defaults rather than crash at startup.
    }
  }

  for (const key of DIR_SETTINGS) settings[key] = expandHome(settings[key]);
  for (const key of PATH_SETTINGS) {
    const path = settings[key];
    if (path) settings[key] = expandHome(path);
  }

  if (raw === null) await writeConfig(settings, configPath);
  await ensureDirs(settings);

  return settings;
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

export async function saveSettings(settings: Settings, configPath: string = defaultConfigPath()): Promise<void> {
  await ensureDirs(settings);
  await writeConfig(settings, configPath);
}
