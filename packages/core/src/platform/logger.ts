/**
 * Core's side of debug logging. Core says what happened; the host decides
 * whether and where it is written (the terminal app's `log.ts` appends JSON
 * lines to a dated file). Until a host installs a logger every call is a no-op.
 *
 * The rules for what core logs are the host's rules too, since core can't see
 * the level: no campaign or prompt text unless `logContent()` says so (that
 * includes error text that can quote content), and never a key, URL query, or
 * header. Every key core actually sends is handed to `registerSecret`, so the
 * host can mask it wherever it would appear.
 */
export interface Logger {
  /** Record one event. Must never throw. */
  log(event: string, fields: Record<string, unknown>): void;
  /** Whether content (tool arguments and results, provider error text) may be logged. */
  logContent(): boolean;
  /** Mask this value wherever it would appear in the log. */
  registerSecret(value: string): void;
}

export const NO_LOGGER: Logger = {
  log: () => {},
  logContent: () => false,
  registerSecret: () => {},
};

let current: Logger = NO_LOGGER;

/** Install the host's logger. */
export function setLogger(logger: Logger): void {
  current = logger;
}

/** Record one event; a no-op unless the host logs. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  current.log(event, fields);
}

/** Record a failure with the error's message (masked by the host like everything else). */
export function logError(event: string, error: unknown, fields: Record<string, unknown> = {}): void {
  const detail = error instanceof Error ? { error: error.message, errorName: error.name } : { error: String(error) };
  current.log(event, { ...fields, ...detail });
}

/** Whether content (tool arguments and results) may be logged. */
export function logContent(): boolean {
  return current.logContent();
}

/** Mask this value wherever it would appear in the log. */
export function registerSecret(value: string): void {
  current.registerSecret(value);
}

/** Milliseconds since `start` (from `performance.now()`), rounded. */
export function since(start: number): number {
  return Math.round(performance.now() - start);
}
