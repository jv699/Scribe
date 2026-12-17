/** Compact token counts: 128000 -> "128k", 950 -> "950". */
export function formatTokenCount(n: number): string {
  if (n < 1000) return String(n);
  const thousands = n / 1000;
  return `${thousands % 1 === 0 ? thousands.toFixed(0) : thousands.toFixed(1)}k`;
}

/** Compact elapsed time, floored at 0.1s to avoid displaying instant work as 0.0s. */
export function formatDuration(ms: number): string {
  // Round before rollover to avoid "60.0s" or "1m 60s".
  const tenths = Math.max(1, Math.round(ms / 100));
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.round(tenths / 10);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatDollars(amount: number): string {
  return `$${amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;
}

/** Cut `text` to at most `max` columns, ending in "…" when anything was dropped. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return max <= 1 ? "…".slice(0, max) : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** What went wrong, in words: an Error's message, or anything else thrown as a string. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "1 page", "3 pages": `count` with `noun`, pluralized by adding "s". */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/**
 * A file size the way a file browser shows one, in powers of 1000: "512 B",
 * "4.2 MB", "78 MB" (one decimal below 10, whole numbers above).
 */
export function formatBytes(bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  let shown = value < 10 ? value.toFixed(1) : value.toFixed(0);
  // Rounding can reach the next unit: 999,999 bytes is "1.0 MB", not "1000 KB".
  if (Number(shown) >= 1000 && unit < BYTE_UNITS.length - 1) {
    unit++;
    shown = (Number(shown) / 1000).toFixed(1);
  }
  return `${shown.replace(/\.0$/, "")} ${BYTE_UNITS[unit]}`;
}
