/**
 * A minimal zip writer: files stored as they are (no compression), names in
 * UTF-8. Enough for an export any unzip tool opens, without a dependency.
 */

export interface ZipEntry {
  /** Path inside the archive, `/`-separated; a folder ends with `/`. */
  path: string;
  /** Empty for a folder. */
  bytes: Uint8Array;
  modified: Date;
}

/** The format's limits without its 64-bit extension, which this doesn't write. */
const MAX_ENTRIES = 0xffff;
const MAX_BYTES = 0xffffffff;

// Marked as made on Unix: command-line `unzip` garbles UTF-8 names marked as
// made on DOS. That makes the Unix permissions (the high 16 bits) count too:
// rw-r--r-- for a file, rwxr-xr-x for a folder (whose low bits say so to Windows).
const MADE_BY_UNIX = (3 << 8) | 20;
const FILE_MODE = (0o100644 << 16) >>> 0;
const FOLDER_MODE = ((0o040755 << 16) | 0x10) >>> 0;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  return c;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff]!;
  return (crc ^ 0xffffffff) >>> 0;
}

/** Local time in the format's two 16-bit fields: two-second steps, from 1980. */
function dosTime(date: Date): { time: number; day: number } {
  const year = date.getFullYear();
  if (!(year >= 1980 && year <= 2107)) return { time: 0, day: (1 << 5) | 1 };
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/** Little-endian fields, each a value and its width in bytes. */
function fields(...parts: Array<[value: number, width: 2 | 4]>): Uint8Array<ArrayBuffer> {
  const out = new DataView(new ArrayBuffer(parts.reduce((sum, [, width]) => sum + width, 0)));
  let at = 0;
  for (const [value, width] of parts) {
    if (width === 2) out.setUint16(at, value, true);
    else out.setUint32(at, value, true);
    at += width;
  }
  return new Uint8Array(out.buffer);
}

/** The archive as consecutive pieces, ready for a `Blob`, so the files' bytes aren't copied again. */
export function zipParts(entries: ZipEntry[]): Uint8Array[] {
  if (entries.length > MAX_ENTRIES) throw new Error(`Too many files for one zip (${entries.length}).`);
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;

  for (const { path, bytes, modified } of entries) {
    const name = encoder.encode(path);
    const { time, day } = dosTime(modified);
    // What the local header and the directory entry share, from "version needed" on.
    // Flag bit 11 says the name is UTF-8.
    const common: Array<[number, 2 | 4]> = [
      [20, 2],
      [0x0800, 2],
      [0, 2],
      [time, 2],
      [day, 2],
      [crc32(bytes), 4],
      [bytes.length, 4],
      [bytes.length, 4],
      [name.length, 2],
      [0, 2],
    ];
    const isFolder = path.endsWith("/");
    directory.push(
      fields([0x02014b50, 4], [MADE_BY_UNIX, 2], ...common, [0, 2], [0, 2], [0, 2], [isFolder ? FOLDER_MODE : FILE_MODE, 4], [offset, 4]),
      name,
    );
    const local = fields([0x04034b50, 4], ...common);
    parts.push(local, name, bytes);
    offset += local.length + name.length + bytes.length;
    if (offset > MAX_BYTES) throw new Error("Your files are too big for one zip (over 4 GB).");
  }

  const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
  if (offset + directorySize > MAX_BYTES) throw new Error("Your files are too big for one zip (over 4 GB).");
  const end = fields(
    [0x06054b50, 4],
    [0, 2],
    [0, 2],
    [entries.length, 2],
    [entries.length, 2],
    [directorySize, 4],
    [offset, 4],
    [0, 2],
  );
  return [...parts, ...directory, end];
}
