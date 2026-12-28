/**
 * Pixel landscapes drawn by code: campaign covers and the big scenes. Pure and
 * repeatable (the same seed is always the same picture), so nothing is stored
 * but the choice of place and sky, and no image is ever loaded.
 */
import { SKIES } from "./theme.ts";

export const PLACES = ["peaks", "sea", "city", "forest"] as const;
export type Place = (typeof PLACES)[number];
export type Sky = keyof typeof SKIES;
export const SKY_NAMES = Object.keys(SKIES) as Sky[];

export interface Scene {
  /** Decides everything the place and sky leave open: the ridges, the moon, the lit windows. */
  seed: string;
  /** `camp` is the app's own: pines, peaks and a tower. */
  place: Place | "camp";
  sky: Sky;
}

/** What `campaign.md`'s `cover` line holds: `<place> <sky>`. */
export function coverText({ place, sky }: { place: Place; sky: Sky }): string {
  return `${place} ${sky}`;
}

/**
 * A campaign's cover: the one chosen in its settings, or else one its folder
 * name decides (not its name, so renaming a campaign keeps its cover). A
 * `cover` line that isn't ours reads as unset.
 */
export function campaignCover(campaign: { dir: string; cover: string }): Scene & { place: Place } {
  const [place, sky] = campaign.cover.split(" ");
  const seed = campaign.dir;
  const by = hash(seed);
  if (isPlace(place) && isSky(sky)) return { seed, place, sky };
  return { seed, place: PLACES[(by >>> 8) % PLACES.length]!, sky: SKY_NAMES[by % SKY_NAMES.length]! };
}

const isPlace = (value: string | undefined): value is Place => PLACES.some((place) => place === value);
const isSky = (value: string | undefined): value is Sky => SKY_NAMES.some((sky) => sky === value);

/** Also what a campaign goes by in an address (`navigation.ts`). */
export function hash(text: string): number {
  let h = 2166136261;
  for (const letter of text) h = Math.imul(h ^ letter.codePointAt(0)!, 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return (h ^ (h >>> 13)) >>> 0;
}

/** Numbers in [0, 1), the same ones for the same seed (mulberry32). */
export function randomFrom(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Ordered dithering: how far between two shades each pixel of a 4×4 block turns to the brighter one. */
const DITHER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((n) => (n + 0.5) / 16);
export const dither = (x: number, y: number) => DITHER[(y % 4) * 4 + (x % 4)]!;

/** The scene as RGBA pixels, row by row. The size is part of the picture: another size moves the moon. */
export function drawScene({ sky, ...scene }: Scene, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  return colorShades(sceneShades(scene, width, height), sky);
}

/** Shades as RGBA pixels in a sky's colors. */
export function colorShades(shades: Uint8Array, sky: Sky): Uint8ClampedArray<ArrayBuffer> {
  const colors = SKIES[sky].map(rgb);
  const pixels = new Uint8ClampedArray(shades.length * 4);
  shades.forEach((shade, i) => pixels.set([...colors[shade]!, 255], i * 4));
  return pixels;
}

/** `#RRGGBB` as its three numbers. */
export function rgb(color: string): [number, number, number] {
  const at = (start: number) => parseInt(color.slice(start, start + 2), 16);
  return [at(1), at(3), at(5)];
}

/** The scene before its sky colors it: a shade for each pixel, 0 the darkest, 6 the brightest. */
export function sceneShades({ seed, place }: Omit<Scene, "sky">, width: number, height: number): Uint8Array {
  const random = randomFrom(hash(seed));
  const shades = new Uint8Array(width * height);
  const dot = (x: number, y: number, shade: number) => {
    if (x >= 0 && x < width && y >= 0 && y < height) shades[y * width + x] = shade;
  };
  const box = (left: number, top: number, w: number, h: number, shade: number) => {
    const [x0, y0] = [Math.round(left), Math.round(top)];
    for (let y = y0; y < y0 + Math.round(h); y++) for (let x = x0; x < x0 + Math.round(w); x++) dot(x, y, shade);
  };

  const horizon = Math.round(height * (place === "sea" ? 0.62 : 0.74));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const light = Math.pow(Math.min(1, y / horizon), 1.5) * 5;
      dot(x, y, Math.min(5, Math.floor(light) + (light % 1 > dither(x, y) ? 1 : 0)));
    }
  for (let i = 0; i < (width * height) / 420; i++)
    dot(Math.floor(random() * width), Math.floor(random() * horizon * 0.45), random() > 0.7 ? 6 : 4);

  const moon = {
    x: Math.round(width * (0.2 + random() * 0.6)),
    y: Math.round(horizon * (place === "sea" ? 0.72 : 0.5)),
    r: Math.round(height * (0.12 + random() * 0.06)),
  };
  for (let y = -moon.r; y <= moon.r; y++)
    for (let x = -moon.r; x <= moon.r; x++)
      if (x * x + y * y <= moon.r * moon.r + 1) dot(moon.x + x, moon.y + y, y > moon.r * 0.35 && (y + moon.y) % 2 ? 5 : 6);
  /** Where a landmark goes: across from the moon. */
  const across = (left: number, right: number) => Math.round(width * (moon.x > width / 2 ? left : right));

  /** A line of hills filled to the bottom; returns its top at each column. `jag` above 1 makes peaks. */
  const ridge = (base: number, rough: number, shade: number, jag = 1): number[] => {
    const waves = Array.from({ length: 5 }, (_, i) => ({
      turn: (i + 1) * (0.7 + random()) * jag * ((2 * Math.PI) / 160),
      start: random() * 2 * Math.PI,
      size: rough / (i + 1),
    }));
    return Array.from({ length: width }, (_, x) => {
      let top = base;
      for (const { turn, start, size } of waves) {
        const wave = Math.sin(x * turn + start);
        top -= size * (jag > 1 ? 1 - Math.abs(wave) * 1.6 : wave);
      }
      top = Math.round(top);
      box(x, top, 1, height - top, shade);
      return top;
    });
  };
  const tower = (x: number, foot: number, w: number, h: number, shade: number) => {
    box(x, foot - h, w, h + 6, shade);
    box(x - 1, foot - h - 2, w + 2, 3, shade);
    for (let i = -1; i < w + 1; i += 2) dot(x + i, foot - h - 3, shade);
    box(x + Math.floor(w / 2), foot - h + 3, 1, 2, 5);
  };
  const pine = (x: number, foot: number, size: number, shade: number) => {
    for (let i = 0; i < size; i++) {
      const half = Math.floor((i % 4) / 2 + i / 3.2);
      box(x - half, foot - size + i, half * 2 + 1, 1, shade);
    }
    box(x, foot, 1, 3, shade);
  };

  if (place === "sea") {
    for (let y = horizon; y < height; y++)
      for (let x = 0; x < width; x++) {
        const depth = (y - horizon) / (height - horizon);
        const glint = Math.abs(x - moon.x) < moon.r * (0.5 + depth) && random() > 0.45 && y % 2 === 0;
        dot(x, y, glint ? 5 : Math.max(0, 3 - Math.floor(depth * 2.9 + dither(x, y) * 0.9 - 0.3)));
      }
    const ship = across(0.24, 0.7);
    box(ship - 9, horizon + 1, 19, 2, 0);
    box(ship - 7, horizon + 3, 15, 2, 0);
    box(ship, horizon - 15, 1, 16, 0);
    for (let i = 0; i < 11; i++) {
      box(ship + 2, horizon - 13 + i, Math.round(i * 0.7) + 1, 1, 1);
      box(ship - 1 - Math.round(i * 0.5), horizon - 12 + i, Math.round(i * 0.5) + 1, 1, 1);
    }
    dot(ship + 8, horizon, 6);
    const shore = ridge(height + 1, height * 0.05, 0);
    const light = Math.round(width * 0.9);
    tower(light, shore[light]! + 1, 4, Math.round(height * 0.26), 0);
  } else {
    const jagged = place === "peaks" || place === "camp";
    const wooded = place === "forest" || place === "camp";
    ridge(horizon, height * 0.17, 3, place === "peaks" ? 2.2 : 1);
    const middle = ridge(horizon + height * 0.09, height * 0.1, 2, place === "peaks" ? 1.8 : 1);
    if (jagged) {
      const x = across(0.28, 0.68);
      const foot = middle[x]!;
      tower(x, foot, 5, Math.round(height * 0.24), 1);
      tower(x + 8, foot + 2, 4, Math.round(height * 0.14), 1);
      box(x, foot - 5, 11, 12, 1);
      dot(x + 9, foot - 1, 5);
    }
    if (place === "city") {
      for (let x = 2; x < width - 4; ) {
        const [w, h] = [5 + Math.floor(random() * 8), height * (0.12 + random() * 0.34)];
        const top = Math.round(horizon + height * 0.12 - h);
        box(x, top, w, height - top, 1);
        if (random() > 0.6) box(x + Math.floor(w / 2), top - 4, 1, 4, 1);
        for (let y = top + 3; y < height * 0.86; y += 3)
          for (let at = x + 1; at < x + w - 1; at += 2) if (random() > 0.72) dot(at, y, random() > 0.5 ? 5 : 4);
        x += w + (random() > 0.7 ? 3 : 0);
      }
    }
    if (wooded) {
      for (let x = 0; x < width; x += 4 + Math.floor(random() * 5))
        pine(x, Math.round(horizon + height * 0.14), Math.round(height * (0.16 + random() * 0.14)), 1);
      box(0, horizon + height * 0.14, width, height, 1);
    }
    const near = ridge(height * 0.95, height * 0.045, 0);
    if (wooded)
      for (const at of [0.03, 0.09, 0.17, 0.88, 0.95]) {
        const x = Math.round(width * at);
        pine(x, near[x]! + 2, Math.round(height * (0.35 + random() * 0.25)), 0);
      }
  }

  return shades;
}
