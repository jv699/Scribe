/**
 * What the web app's log calls share. They go through core's logger, which
 * does nothing until one is installed, and only the dev server's page installs
 * one (`dev/log.ts`): the live site logs nothing.
 *
 * The rules are core's (`platform/logger.ts`): no campaign text, titles or
 * file paths unless `logContent()` says so, and never a key.
 */
import { logContent } from "@scribe/core/platform/logger.ts";

/**
 * An error's kind, which is always safe to log, and its message only where it
 * can't quote content: the browser's own type and network errors, or any
 * error once content is allowed. A store's message can name a campaign.
 */
export function errorFields(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { errorName: typeof error, ...(logContent() && { error: String(error) }) };
  // An XRPC error's code (`RecordNotFound`) and status, as `LexError` carries them.
  const { error: code, status } = error as { error?: unknown; status?: unknown };
  const plain = error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError;
  return {
    errorName: error.name,
    ...(typeof code === "string" && { code }),
    ...(typeof status === "number" && { status }),
    ...((plain || logContent()) && { error: error.message }),
  };
}
