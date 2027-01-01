/**
 * The README's logo: the wordmark over the home page's campfire, as a GIF that
 * loops without a seam. `art/build.ts` writes it to `docs/logo.gif`.
 *
 * The fire loops because its random numbers do: each frame starts them afresh
 * from its place in the loop, and nothing on screen remembers further back than
 * `WARM_UP` frames. Only the firelight's flicker keeps time of its own, so
 * `FRAMES` has to be close to a whole number of its turns.
 */
import { Campfire, FRAME_MS, PIXEL, type CampLayout } from "../src/campfire.ts";
import { randomFrom } from "../src/scene.ts";
import { blank, type Bitmap } from "./sprites.ts";

/** In art pixels, like the rest. The landscape is wider than the logo and cut down to it, or its moon would sit behind the S. */
const VIEW = { left: 51, width: 200 };
const FIRE = { x: VIEW.left + VIEW.width / 2, y: 84 };
const CAMP: CampLayout = {
  width: 260,
  height: 96,
  fire: FIRE,
  tents: [-26, 26, -47, 47].map((place) => ({ x: FIRE.x + place, y: FIRE.y + 1 })),
};
const WORDMARK_TOP = 7;
/** The flame that dots the wordmark's i, in the wordmark's own pixels. */
const DOT = { left: 48, right: 62, height: 12 };
/** About six seconds. A multiple of 5, for the smoke's puffs, and ten turns of the flicker (one is 6.98 frames). */
const FRAMES = 70;
/** Longer than a puff of smoke lasts, the longest-lived thing in the picture. */
const WARM_UP = FRAMES;
/** When in the loop a star falls: this frame's numbers bring it down in the clear sky past the e, and no others' send a second. */
const STAR_AT = 30;

export function logoFrames(wordmark: Bitmap): Bitmap[] {
  let random = randomFrom(0);
  const fire = new Campfire(CAMP, "tide", () => random());
  const frames: Bitmap[] = [];
  for (let i = 0; i < WARM_UP + FRAMES; i++) {
    const at = i % FRAMES;
    random = randomFrom(at * 7919 + 8);
    if (at === STAR_AT) fire.shootStar();
    fire.step();
    if (i < WARM_UP) continue;
    const frame = view(fire.draw());
    drawWordmark(frame, wordmark, at);
    frames.push(frame);
  }
  return frames;
}

/** The part of the camp the logo shows. */
function view(pixels: Uint8ClampedArray): Bitmap {
  const cut = blank(VIEW.width, CAMP.height);
  for (let y = 0; y < cut.height; y++) {
    const from = (y * CAMP.width + VIEW.left) * 4;
    cut.pixels.set(pixels.subarray(from, from + cut.width * 4), y * cut.width * 4);
  }
  return cut;
}

/** The wordmark in the middle, its flame leaning more the higher up it is. */
function drawWordmark(to: Bitmap, wordmark: Bitmap, at: number): void {
  const left = Math.round((to.width - wordmark.width) / 2);
  const turn = (times: number) => Math.sin((at / FRAMES) * 2 * Math.PI * times);
  for (let y = 0; y < wordmark.height; y++) {
    const up = Math.max(0, DOT.height - 3 - y) / DOT.height;
    const lean = Math.round((turn(5) + turn(8) * 0.7) * up * 1.3);
    for (let x = 0; x < wordmark.width; x++) {
      const from = (y * wordmark.width + x) * 4;
      if (!wordmark.pixels[from + 3]) continue;
      const shift = y < DOT.height && x >= DOT.left && x <= DOT.right ? lean : 0;
      to.pixels.set(wordmark.pixels.subarray(from, from + 4), ((WORDMARK_TOP + y) * to.width + left + x + shift) * 4);
    }
  }
}

export function buildLogo(wordmark: Bitmap): Uint8Array {
  return encodeGif(logoFrames(wordmark), PIXEL, FRAME_MS);
}

/** A GIF that loops forever, each pixel `scale` wide. After the first frame, each holds only the box that changed, clear where it didn't. */
function encodeGif(frames: Bitmap[], scale: number, frameMs: number): Uint8Array {
  const { width, height } = frames[0]!;
  const colors = new Map<number, number>();
  const indexed = frames.map(({ pixels }) => {
    const out = new Uint8Array(width * height);
    for (let i = 0; i < out.length; i++) {
      const color = (pixels[i * 4]! << 16) | (pixels[i * 4 + 1]! << 8) | pixels[i * 4 + 2]!;
      // 0 is kept for "as it was".
      if (!colors.has(color)) colors.set(color, colors.size + 1);
      out[i] = colors.get(color)!;
    }
    return out;
  });
  const bits = Math.max(2, Math.ceil(Math.log2(colors.size + 1)));
  if (bits > 8) throw new Error(`A GIF holds 255 colors beside the clear one, not ${colors.size}.`);

  const bytes: number[] = [];
  const word = (n: number) => bytes.push(n & 255, n >> 8);
  const ascii = (text: string) => bytes.push(...Buffer.from(text, "latin1"));
  ascii("GIF89a");
  word(width * scale);
  word(height * scale);
  bytes.push(0xf0 | (bits - 1), 0, 0, 0, 0, 0);
  for (const color of colors.keys()) bytes.push(color >> 16, (color >> 8) & 255, color & 255);
  for (let i = colors.size + 1; i < 1 << bits; i++) bytes.push(0, 0, 0);
  bytes.push(0x21, 0xff, 11);
  ascii("NETSCAPE2.0");
  bytes.push(3, 1, 0, 0, 0);

  indexed.forEach((frame, n) => {
    const before = indexed[n - 1];
    const box = before ? changedBox(before, frame, width) : { left: 0, top: 0, right: width - 1, bottom: height - 1 };
    const [w, h] = [(box.right - box.left + 1) * scale, (box.bottom - box.top + 1) * scale];
    const data = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const at = (box.top + Math.floor(y / scale)) * width + box.left + Math.floor(x / scale);
        data[y * w + x] = before?.[at] === frame[at] ? 0 : frame[at]!;
      }
    // Times are in hundredths of a second: rounding each end, not each length, keeps the whole loop true.
    const delay = Math.round(((n + 1) * frameMs) / 10) - Math.round((n * frameMs) / 10);
    bytes.push(0x21, 0xf9, 4, 0x05);
    word(delay);
    bytes.push(0, 0, 0x2c);
    for (const number of [box.left * scale, box.top * scale, w, h]) word(number);
    bytes.push(0, bits);
    const packed = lzw(data, bits);
    for (let at = 0; at < packed.length; at += 255) {
      const block = packed.slice(at, at + 255);
      bytes.push(block.length, ...block);
    }
    bytes.push(0);
  });
  bytes.push(0x3b);
  return Uint8Array.from(bytes);
}

/** The smallest box around what differs; one pixel when nothing does, since a frame can't be empty. */
function changedBox(before: Uint8Array, after: Uint8Array, width: number) {
  let [left, top, right, bottom] = [width, Infinity, -1, -1];
  after.forEach((color, i) => {
    if (color === before[i]) return;
    const [x, y] = [i % width, Math.floor(i / width)];
    [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)];
  });
  return right < 0 ? { left: 0, top: 0, right: 0, bottom: 0 } : { left, top, right, bottom };
}

/** GIF's compression: codes of a growing width, least significant bit first. */
function lzw(data: Uint8Array, bits: number): number[] {
  const clear = 1 << bits;
  const out: number[] = [];
  let [held, count] = [0, 0];
  let size = bits + 1;
  const write = (code: number) => {
    held |= code << count;
    for (count += size; count >= 8; count -= 8) {
      out.push(held & 255);
      held >>>= 8;
    }
  };
  let codes = new Map<number, number>();
  let next = clear + 2;
  write(clear);
  let run = data[0]!;
  for (let i = 1; i < data.length; i++) {
    const longer = (run << 8) | data[i]!;
    const known = codes.get(longer);
    if (known !== undefined) {
      run = known;
      continue;
    }
    write(run);
    run = data[i]!;
    if (next === 4096) {
      write(clear);
      codes = new Map();
      next = clear + 2;
      size = bits + 1;
      continue;
    }
    codes.set(longer, next);
    if (next++ === 1 << size) size++;
  }
  write(run);
  write(clear + 1);
  if (count) out.push(held & 255);
  return out;
}
