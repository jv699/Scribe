/**
 * Opt-in debug logging. The TUI owns the terminal, so nothing can go to
 * stdout: with `--debug` (or SCRIBE_DEBUG=1) events are appended as JSON lines
 * to `<config dir>/logs/<date>.log`. Off by default, and every call is a no-op
 * then.
 *
 * Two levels:
 * - "debug": what happened and how long it took — requests, statuses, tool
 *   names, sizes, which name source answered. No campaign or prompt text.
 * - "verbose" (`--debug=verbose`): also shortened tool arguments and results,
 *   for when the shape of the content is the question. Opt in knowingly: the
 *   log then holds pieces of your campaign.
 *
 * Keys never reach the file. Callers don't log them, and as a second line of
 * defence every key Scribe actually sends (the chat provider and the Behind
 * the Name client register theirs with `registerSecret`) is masked in any
 * string before writing.
 *
 * Logging must never break the app: a failed write turns logging off.
 *
 * Core logs through the `Logger` it is given (`@scribe/core/platform/logger.ts`);
 * importing this module installs `fileLogger` as that logger, so core's events
 * land in the same file under the same rules.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeLogFormatter } from "@scribe/core/platform/log-format.ts";
import { setLogger, type Logger } from "@scribe/core/platform/logger.ts";

export { shorten } from "@scribe/core/platform/log-format.ts";
export { since } from "@scribe/core/platform/logger.ts";

export type LogLevel = "off" | "debug" | "verbose";

/** How many days of log files to keep. */
export const LOG_RETENTION_DAYS = 7;
const LOG_NAME = /^(\d{4}-\d{2}-\d{2})\.log$/;

let level: LogLevel = "off";
let file: string | null = null;
const appendLine = (path: string, line: string): void => appendFileSync(path, line);
let write = appendLine;
const format = makeLogFormatter();

/** The level asked for on the command line, or else by SCRIBE_DEBUG. */
export function logLevelFrom(args: readonly string[], env: Record<string, string | undefined>): LogLevel {
  // Any flag beats the environment, and verbose beats plain debug.
  if (args.includes("--debug=verbose")) return "verbose";
  if (args.includes("--debug")) return "debug";
  const value = env["SCRIBE_DEBUG"]?.trim().toLowerCase() ?? "";
  if (value === "verbose") return "verbose";
  // Only values that clearly mean "on": SCRIBE_DEBUG=no must not start a log.
  return ["1", "true", "yes", "on", "debug"].includes(value) ? "debug" : "off";
}

function localDate(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Keep the last LOG_RETENTION_DAYS days of `<date>.log` files, today included; leave anything else alone. */
function prune(dir: string, now: Date): void {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - (LOG_RETENTION_DAYS - 1));
  const oldest = localDate(cutoff);
  for (const name of readdirSync(dir)) {
    const date = LOG_NAME.exec(name)?.[1];
    if (date !== undefined && date < oldest) rmSync(join(dir, name), { force: true });
  }
}

export interface LoggingOptions {
  level: LogLevel;
  /** Where log files go: `<config dir>/logs`. */
  dir: string;
  now?: Date;
  /** For tests. */
  write?: (path: string, line: string) => void;
}

/** Start (or stop) logging. Returns the file being written, or null when off or it couldn't be set up. */
export function configureLogging(options: LoggingOptions): string | null {
  level = "off";
  file = null;
  write = options.write ?? appendLine;
  if (options.level === "off") return null;
  const now = options.now ?? new Date();
  try {
    mkdirSync(options.dir, { recursive: true });
    prune(options.dir, now);
  } catch {
    return null;
  }
  level = options.level;
  file = join(options.dir, `${localDate(now)}.log`);
  return file;
}

export function loggingEnabled(): boolean {
  return level !== "off";
}

/** Whether content (tool arguments and results) may be logged. */
export function logContent(): boolean {
  return level === "verbose";
}

/** Mask this value wherever it would appear in the log. Short values aren't keys and would mask too much. */
export function registerSecret(value: string): void {
  format.registerSecret(value);
}

/** Append one event. A no-op unless logging is on. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  if (level === "off" || file === null) return;
  try {
    write(file, format.line(event, fields) + "\n");
  } catch {
    // A full disk or a vanished folder must not take the app down with it.
    level = "off";
  }
}

/** Log a failure with the error's message (masked like everything else). */
export function logError(event: string, error: unknown, fields: Record<string, unknown> = {}): void {
  if (level === "off") return;
  const detail = error instanceof Error ? { error: error.message, errorName: error.name } : { error: String(error) };
  log(event, { ...fields, ...detail });
}

/** This module as core's logger. */
export const fileLogger: Logger = { log, logContent, registerSecret };

setLogger(fileLogger);
