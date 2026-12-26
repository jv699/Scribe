/**
 * The terminal app's implementations of core's platform interfaces
 * (`@scribe/core/platform/`): keys from the environment, what to tell the user
 * about them, the log file, Bun's markdown parser, and the filesystem.
 */
import { setProviderAdvice } from "@scribe/core/platform/advice.ts";
import { setKeySource } from "@scribe/core/platform/keys.ts";
import { setLogger } from "@scribe/core/platform/logger.ts";
import { fileLogger } from "../log.ts";
import { SETTINGS_ADVICE } from "./advice.ts";
import { envKeySource } from "./keys.ts";

export { bunMarkdown } from "./markdown.ts";
export { envKeySource } from "./keys.ts";

/** Install the terminal app's key source, provider advice and logger as core's. Call before anything builds a provider. */
export function installNodePlatform(): void {
  setKeySource(envKeySource);
  setProviderAdvice(SETTINGS_ADVICE);
  setLogger(fileLogger);
}
