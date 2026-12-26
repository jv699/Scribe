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

/**
 * What to log about any caught error: its kind, which is always safe, and its
 * message only where that can't quote content: the language's own type errors
 * (network errors among them), or any error once content is allowed. A store's
 * message can name a campaign.
 */
export function errorFields(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { errorName: typeof error, ...(logContent() && { error: String(error) }) };
  // The system's code (`ENOENT`), or an XRPC error's (`RecordNotFound`) with its status, as `LexError` carries them.
  const { code: system, error: xrpc, status } = error as { code?: unknown; error?: unknown; status?: unknown };
  const code = typeof system === "string" ? system : xrpc;
  const plain = error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError;
  return {
    errorName: error.name,
    ...(typeof code === "string" && { code }),
    ...(typeof status === "number" && { status }),
    ...((plain || logContent()) && { error: error.message }),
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
