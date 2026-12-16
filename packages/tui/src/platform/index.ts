/**
 * The terminal app's implementations of core's platform interfaces
 * (`@scribe/core/platform/`): keys from the environment, the log file, Bun's
 * markdown parser, and the filesystem.
 */
import { setKeySource } from "@scribe/core/platform/keys.ts";
import { setLogger } from "@scribe/core/platform/logger.ts";
import { fileLogger } from "../log.ts";
import { envKeySource } from "./keys.ts";

export { bunMarkdown } from "./markdown.ts";
export { envKeySource } from "./keys.ts";

/** Install the terminal app's key source and logger as core's. Call before anything builds a provider. */
export function installNodePlatform(): void {
  setKeySource(envKeySource);
  setLogger(fileLogger);
}
