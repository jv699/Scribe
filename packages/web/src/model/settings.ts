/**
 * The web app's settings: a core `Settings`, kept as `settings.json` in the
 * workspace's `config` store, so they live in the user's Space and follow the
 * account to any browser. Only the settings the web uses are written, and
 * keys never are: `apiKeyEnv` holds a key *reference* (`keys.ts`), and the
 * key itself stays in the tab's memory.
 */
import { keyFor } from "@scribe/core/platform/keys.ts";
import { isConflict, type Workspace } from "@scribe/core/platform/fs.ts";
import { baseUrlProblem } from "@scribe/core/provider/check.ts";
import { hostOf } from "@scribe/core/provider/openai.ts";
import { makeSerial } from "@scribe/core/serial.ts";
import { parseConfigObject, settingsFromConfig, type Settings } from "@scribe/core/store/settings.ts";
import { hasKey, KEY_REFS, OPENROUTER_KEY_REF } from "./keys.ts";

export const WEB_SETTINGS_FILE = "settings.json";

/**
 * The defaults. The four folder settings mean nothing on the web — the stores
 * are prefixes of the Space, fixed by the backend — but `Settings` requires
 * them, so they hold fixed logical placeholders that are never shown, saved,
 * or used as paths.
 */
export const WEB_DEFAULTS: Settings = Object.freeze({
  campaignsDir: "campaigns",
  oneshotsDir: "oneshots",
  sourcesDir: "sources",
  benchDir: "bench",
});

/** The settings the web app uses, and the only keys it writes. */
export const WEB_SETTING_KEYS = [
  "baseUrl",
  "model",
  "apiKeyEnv",
  "reasoningEffort",
  "showThinkingCampaign",
  "showThinkingOneshot",
] as const satisfies readonly (keyof Settings)[];

export type WebSettingKey = (typeof WEB_SETTING_KEYS)[number];

/** A change to the web settings: a key set to `undefined` is removed (back to its default). */
export type WebSettingsPatch = { [K in WebSettingKey]?: Settings[K] | undefined };

export interface LoadedWebSettings {
  settings: Settings;
  /** The file's version, for a check-and-write; null when there is no file yet. */
  version: string | null;
}

/** The web keys of `raw`, well-typed, with `apiKeyEnv` dropped unless it is one of the web's key references. */
function webSettingsFrom(raw: Record<string, unknown>): Settings {
  const all = settingsFromConfig(raw, WEB_DEFAULTS);
  const settings: Settings = { ...WEB_DEFAULTS };
  for (const key of WEB_SETTING_KEYS) {
    if (all[key] !== undefined) (settings as unknown as Record<string, unknown>)[key] = all[key];
  }
  // A hand-edited value that isn't one of ours (a variable name, or worse, a key) references nothing here.
  if (settings.apiKeyEnv !== undefined && !KEY_REFS.includes(settings.apiKeyEnv)) delete settings.apiKeyEnv;
  return settings;
}

/**
 * The saved settings, or the defaults when there are none yet. A file that
 * isn't a JSON object reads as the defaults too (the next save replaces it),
 * since there is no hand-editing a Space record to fix it.
 */
export async function loadWebSettings(workspace: Workspace): Promise<LoadedWebSettings> {
  const file = await workspace.config.readText(WEB_SETTINGS_FILE);
  if (!file) return { settings: { ...WEB_DEFAULTS }, version: null };
  const raw = parseConfigObject(file.text);
  return { settings: raw ? webSettingsFrom(raw) : { ...WEB_DEFAULTS }, version: file.version };
}

function applyPatch(settings: Settings, patch: WebSettingsPatch): Settings {
  const next: Record<string, unknown> = { ...settings };
  for (const key of WEB_SETTING_KEYS) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as unknown as Settings;
}

/** The file's text: only the web keys that are set. */
function serialize(settings: Settings): string {
  const saved: Record<string, unknown> = {};
  for (const key of WEB_SETTING_KEYS) if (settings[key] !== undefined) saved[key] = settings[key];
  return `${JSON.stringify(saved, null, 2)}\n`;
}

/**
 * Change some settings and save them; returns the settings as saved. Writes
 * against the version it read, and when another tab or device wrote in
 * between, re-reads and applies just this patch once more, so two changes to
 * different settings both land. Throws on a patch whose `apiKeyEnv` isn't one
 * of the web's key references (never a key), or when the save fails.
 */
export async function updateWebSettings(workspace: Workspace, patch: WebSettingsPatch): Promise<Settings> {
  const ref = patch.apiKeyEnv;
  if (ref !== undefined && !KEY_REFS.includes(ref)) {
    throw new Error(`"apiKeyEnv" must be a key reference (${KEY_REFS.join(" or ")}), never a key.`);
  }
  for (let attempt = 0; ; attempt++) {
    const { settings, version } = await loadWebSettings(workspace);
    const next = applyPatch(settings, patch);
    try {
      await workspace.config.writeText(WEB_SETTINGS_FILE, serialize(next), { expected: version });
      return next;
    } catch (error) {
      if (attempt === 0 && isConflict(error)) continue;
      throw error;
    }
  }
}

/**
 * The signed-in account's settings, as this tab uses them: the one place they
 * are read from and changed through.
 */
export class AccountSettings {
  /** Changes in use here that couldn't be saved (yet): the next save tries them again. */
  private unsaved: WebSettingsPatch = {};
  private readonly listeners = new Set<() => void>();
  /** In call order, so two quick changes of one setting can't land the wrong way round. */
  private readonly queue = makeSerial();

  constructor(
    private readonly workspace: Workspace,
    private current: Settings,
  ) {}

  static async open(workspace: Workspace): Promise<AccountSettings> {
    return new AccountSettings(workspace, (await loadWebSettings(workspace)).settings);
  }

  readonly get = (): Settings => this.current;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Change some settings: in use once they are saved. Rejects, with nothing changed, when they can't be. */
  update(patch: WebSettingsPatch): Promise<void> {
    return this.save(patch);
  }

  /** Change some settings at once, then save them. When that fails it rejects, and they stay as set until the page is reloaded. */
  updateNow(patch: WebSettingsPatch): Promise<void> {
    this.unsaved = { ...this.unsaved, ...patch };
    this.use(applyPatch(this.current, patch));
    return this.save({});
  }

  private save(patch: WebSettingsPatch): Promise<void> {
    return this.queue(async () => {
      const held = this.unsaved;
      const sent = { ...held, ...patch };
      // The save before this one took it along.
      if (Object.keys(sent).length === 0) return;
      const saved = await updateWebSettings(this.workspace, sent);
      // What was changed again while this saved is still to be saved.
      const left = WEB_SETTING_KEYS.filter((key) => Object.hasOwn(this.unsaved, key) && !(Object.hasOwn(held, key) && this.unsaved[key] === held[key]));
      this.unsaved = Object.fromEntries(left.map((key) => [key, this.unsaved[key]]));
      this.use(applyPatch(saved, this.unsaved));
    });
  }

  private use(settings: Settings): void {
    this.current = settings;
    for (const listener of [...this.listeners]) listener();
  }
}

/** Whether these settings point at OpenRouter's sign-in key. */
export function usesOpenRouter(settings: Settings): boolean {
  return settings.apiKeyEnv === OPENROUTER_KEY_REF;
}

/**
 * Why a chat can't run on these settings right now, in words for the web, or
 * null when it can: a base URL and model must be chosen, and the key they
 * reference (if any) must be in this tab's memory, for that address.
 */
export function providerProblem(settings: Settings): string | null {
  if (!settings.baseUrl?.trim() || !settings.model?.trim()) return "Choose a model first.";
  const urlProblem = baseUrlProblem(settings.baseUrl);
  if (urlProblem) return urlProblem;
  const ref = settings.apiKeyEnv;
  if (ref && keyFor(ref, settings.baseUrl) === undefined) {
    if (hasKey(ref)) return `Enter the API key for ${hostOf(settings.baseUrl)}: the one in this tab is for another provider.`;
    return ref === OPENROUTER_KEY_REF
      ? "Connect OpenRouter first: the key is kept only in this tab, so connect again after a reload."
      : "Enter the API key again: keys aren't kept after a reload.";
  }
  return null;
}

/** Whether a chat can run on these settings right now. */
export function providerReady(settings: Settings): boolean {
  return providerProblem(settings) === null;
}
