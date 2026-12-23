/**
 * One log event as a line of JSON that is safe to write: secrets masked, long
 * text shortened, nothing JSON can't hold. The parts of a log every host
 * shares; where the line goes is the host's (`logger.ts`).
 */
const MAX_STRING = 500;

/** Cut long text for the log, saying how long it was. */
export function shorten(text: string, max = MAX_STRING): string {
  return text.length <= max ? text : `${text.slice(0, max)}… (${text.length} chars)`;
}

export interface LogFormatter {
  /** Mask this value in every line from now on. Short values aren't keys and would mask too much. */
  registerSecret(value: string): void;
  /** The event as one line of JSON, without a line break. Never throws. */
  line(event: string, fields: Record<string, unknown>): string;
}

export function makeLogFormatter(): LogFormatter {
  /** Longest first: a key registered half-typed must not leave the rest of the whole one readable. */
  let secrets: string[] = [];

  function mask(text: string): string {
    let out = text;
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.split(secret).join("[redacted]");
    }
    return out;
  }

  /**
   * Make a value safe to write: strings masked and shortened at every depth,
   * arrays capped, nothing JSON can't hold, and nothing deeper than a few
   * levels (which also stops a circular value).
   */
  function clean(value: unknown, depth = 0): unknown {
    if (typeof value === "string") return shorten(mask(value));
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (value instanceof Error) return clean({ name: value.name, message: value.message }, depth);
    if (typeof value !== "object") return shorten(mask(String(value))); // bigint, symbol, function
    if (depth >= 4) return "[nested]";
    if (Array.isArray(value)) return value.slice(0, 50).map((item) => clean(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = clean(item, depth + 1);
    }
    return out;
  }

  return {
    registerSecret(value) {
      if (value.length < 8 || secrets.includes(value)) return;
      secrets = [...secrets, value].sort((a, b) => b.length - a.length);
    },
    line(event, fields) {
      const time = new Date().toISOString();
      try {
        return JSON.stringify({ time, event, ...(clean(fields) as object) });
      } catch {
        // One unwritable value costs its own event, not the rest of the log.
        return JSON.stringify({ time, event, unloggable: true });
      }
    },
  };
}
