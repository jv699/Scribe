import { readFile } from "node:fs/promises";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import { defaultConfigDir } from "./settings-file.ts";
import { makeNodeFs, type NodeFs } from "./node-fs.ts";

export interface NodeWorkspace extends Workspace {
  campaigns: NodeFs;
  oneshots: NodeFs;
  sources: NodeFs;
  bench: NodeFs;
  config: NodeFs;
}

/**
 * The stores for the folders `settings` names, and the config folder for the
 * instruction files. Cheap: nothing is touched until a store is used, so
 * build one whenever the settings may have changed.
 */
export function nodeWorkspace(settings: Settings, configDir: string = defaultConfigDir()): NodeWorkspace {
  return {
    campaigns: makeNodeFs(settings.campaignsDir),
    oneshots: makeNodeFs(settings.oneshotsDir),
    sources: makeNodeFs(settings.sourcesDir),
    bench: makeNodeFs(settings.benchDir),
    // The user's instruction files, read as before: through a link if they are one.
    config: makeNodeFs(configDir, { readThroughLinks: true }),
    // A config-file path the user chose, read as given: it may live anywhere.
    readPromptOverride: (ref) => readFile(ref, "utf8").catch(() => null),
  };
}
