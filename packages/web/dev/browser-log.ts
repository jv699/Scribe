/**
 * The browser half of the dev server's log: core's `Logger`, printing each
 * event to the console and sending it to the dev server's log file
 * (`log-file.ts`) in small batches. Never built into the live site.
 */
import { makeLogFormatter } from "@scribe/core/platform/log-format.ts";
import type { Logger } from "@scribe/core/platform/logger.ts";

/** How long events wait for company before they are sent. */
const BATCH_MS = 200;

export interface BrowserLogDeps {
  print: (line: string) => void;
  /** Send lines to the log file. A rejection costs that batch, nothing else. */
  send: (lines: string) => Promise<unknown>;
}

export interface BrowserLogger extends Logger {
  /** Allow content (campaign text, titles, error messages) from now on. */
  setVerbose(verbose: boolean): void;
  /** The lines not sent yet, handed over: for a page on its way out. */
  take(): string;
}

export function makeBrowserLogger({ print, send }: BrowserLogDeps): BrowserLogger {
  const format = makeLogFormatter();
  let verbose = false;
  let waiting: string[] = [];
  /** One batch at a time, so the file keeps the order things happened in. */
  let sending: Promise<unknown> = Promise.resolve();
  let scheduled = false;

  const take = (): string => {
    const lines = waiting.map((line) => `${line}\n`).join("");
    waiting = [];
    return lines;
  };
  const flush = (): void => {
    scheduled = false;
    sending = sending.then(() => {
      const lines = take();
      return lines === "" ? undefined : send(lines);
    }).catch(() => {});
  };

  return {
    log(event, fields) {
      const line = format.line(event, fields);
      print(line);
      waiting.push(line);
      if (scheduled) return;
      scheduled = true;
      setTimeout(flush, BATCH_MS);
    },
    logContent: () => verbose,
    registerSecret: (value) => format.registerSecret(value),
    setVerbose: (next) => void (verbose = next),
    take,
  };
}

/** `at name (address:line:column)`, as Chrome writes a stack's frames. */
const CHROME_FRAME = /^at (?:async )?(?:.+ \()?\S+:\d+:\d+\)?$/;
/** `name@address:line:column`, as Firefox and Safari do. */
const FIREFOX_FRAME = /^[^\s@]*@\S+:\d+:\d+$/;

/**
 * Where an error was thrown, without its message, which can quote anything.
 * Chrome's stack opens with the message, so it is cut off first; if it can't
 * be found there, nothing of the stack is safe to show.
 */
export function stackFrames(error: unknown): string[] {
  if (!(error instanceof Error) || !error.stack) return [];
  let stack = error.stack;
  let frame = FIREFOX_FRAME;
  if (!frame.test(stack.split("\n")[0]!)) {
    const at = stack.indexOf(error.message);
    if (at < 0) return [];
    stack = stack.slice(at + error.message.length);
    frame = CHROME_FRAME;
  }
  return stack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => frame.test(line))
    // An address's query can hold a one-time sign-in code.
    .map((line) => line.replace(/[?#]\S*?(?=:\d+:\d+\)?$)/, ""))
    .slice(0, 8);
}
