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
