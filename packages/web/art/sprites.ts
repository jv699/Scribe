/**
 * Scribe's pixel art: each sprite is a text file in `art/sprites/`, one
 * character per pixel, `.` for nothing and the rest from `PALETTE`.
 * `art/build.ts` packs them into the sheet the app loads.
 */
import { deflateSync, inflateSync } from "node:zlib";
import { theme } from "@scribe/core/theme.ts";

/** Every color a sprite may use. Light comes from the top left; outlines are ink, one pixel, never smoothed. */
export const PALETTE: Record<string, string> = {
  // The theme's fire, coolest to hottest.
  b: theme.flameEmber,
  o: theme.accent,
  h: theme.accentHover,
  y: theme.flameCore,
  // The art's own.
  k: "#140C0A", // ink
  e: "#5A1F00", // deep ember
  r: "#8C6A42", // leather, writing on a page
  q: "#C4A46E", // parchment in shade
  p: "#EAD9AC", // parchment
  w: "#FFF1C9", // white heat
};

export interface Bitmap {
  width: number;
  height: number;
  /** RGBA, row by row. */
  pixels: Uint8Array;
}

export function parseSprite(name: string, text: string): Bitmap {
  const rows = text.trimEnd().split("\n");
  const width = rows[0]!.length;
  const bitmap = blank(width, rows.length);
  rows.forEach((row, y) => {
    if (row.length !== width) throw new Error(`${name}: row ${y + 1} is ${row.length} wide, not ${width}.`);
    [...row].forEach((letter, x) => {
      if (letter === ".") return;
      const color = PALETTE[letter];
      if (!color) throw new Error(`${name}: row ${y + 1} uses "${letter}", which isn't in the palette.`);
      bitmap.pixels.set(rgba(color), (y * width + x) * 4);
    });
  });
  return bitmap;
}

export function blank(width: number, height: number, color?: string): Bitmap {
  const pixels = new Uint8Array(width * height * 4);
  if (color) for (let i = 0; i < pixels.length; i += 4) pixels.set(rgba(color), i);
  return { width, height, pixels };
}

/** Draws `from` onto `to` with each pixel `scale` wide: whole numbers only, so pixels stay square. */
export function draw(to: Bitmap, from: Bitmap, left: number, top: number, scale = 1): void {
  for (let y = 0; y < from.height * scale; y++) {
    for (let x = 0; x < from.width * scale; x++) {
      const at = (Math.floor(y / scale) * from.width + Math.floor(x / scale)) * 4;
      if (from.pixels[at + 3]) to.pixels.set(from.pixels.subarray(at, at + 4), ((top + y) * to.width + left + x) * 4);
    }
  }
}

export interface Place {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One sheet of every sprite, stacked with a clear row between them so a neighbor never shows at a scaled edge. */
export function packSheet<Name extends string>(sprites: Record<Name, Bitmap>): { sheet: Bitmap; places: Record<Name, Place> } {
  const entries = Object.entries(sprites) as [Name, Bitmap][];
  const width = Math.max(...entries.map(([, s]) => s.width));
  const height = entries.reduce((sum, [, s]) => sum + s.height + 1, -1);
  const sheet = blank(width, height);
  const places = {} as Record<Name, Place>;
  let y = 0;
  for (const [name, sprite] of entries) {
    draw(sheet, sprite, 0, y);
    places[name] = { x: 0, y, width: sprite.width, height: sprite.height };
    y += sprite.height + 1;
  }
  return { sheet, places };
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function encodePng({ width, height, pixels }: Bitmap): Uint8Array {
  const stride = width * 4;
  // Each row starts with its filter: 0, none.
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits a channel, RGBA
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", new Uint8Array())]);
}

/** Reads back what `encodePng` writes, and only that: the tests compare pixels, since compressed bytes can differ between Bun versions. */
export function decodePng(bytes: Uint8Array): Bitmap {
  const file = Buffer.from(bytes);
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const data = 8 + 25; // the signature, then the header's chunk
  const raw = inflateSync(file.subarray(data + 8, data + 8 + file.readUInt32BE(data)));
  const bitmap = blank(width, height);
  const stride = width * 4;
  for (let y = 0; y < height; y++) bitmap.pixels.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
  return bitmap;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  out.set(data, 8);
  out.writeUInt32BE(Bun.hash.crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

function rgba(color: string): number[] {
  return [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16)).concat(255);
}
