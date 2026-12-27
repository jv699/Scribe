/**
 * The living campfire on the home page, with no DOM: where things stand, and
 * the picture one frame at a time. Everything is worked out in art pixels, each
 * `PIXEL` screen pixels wide, like the still landscapes (`scene.ts`).
 *
 * A frame is painted back to front onto a copy of the landscape, which is drawn
 * once: firelight on the ground, tents, smoke, logs, flames, sparks, and now
 * and then a shooting star. `step` moves it all along by one frame; `draw`
 * only paints, so the same moment always looks the same.
 */
import { colorShades, dither, randomFrom, rgb, sceneShades, type Sky } from "./scene.ts";
import { SKIES, TENT, theme } from "./theme.ts";

/** Screen pixels to one art pixel. */
export const PIXEL = 4;
/** About twelve frames a second: slow enough to look drawn. */
export const FRAME_MS = 85;

/** From the fire, in the order they are taken: nearest first. */
const TENT_PLACES = [-26, 26, -47, 47];
const TENT_HEIGHT = 15;
const TENT_HALF_WIDTH = 14;
/** The ground in front of the fire. */
const FOREGROUND = 21;
/** The landscape is drawn no taller than this, under open sky: its tower and pines grow with its height. */
const LANDSCAPE_HEIGHT = 140;

interface Point {
  x: number;
  y: number;
}

/** Where things stand, in art pixels. */
export interface CampLayout {
  width: number;
  height: number;
  /** The foot of the fire, at its middle. */
  fire: Point;
  /** The foot of each tent, at its middle. */
  tents: Point[];
}

/**
 * Pitch camp on a page: the fire in the middle of its `clearing`, what the
 * page's words leave free, and a tent for each campaign that fits beside it.
 * Sizes are in screen pixels, the clearing's from the page's corner.
 */
export function layOutCamp(
  page: { width: number; height: number },
  clearing: { left: number; width: number; bottom: number },
  campaigns: number,
): CampLayout {
  const fire = {
    x: Math.round((clearing.left + clearing.width / 2) / PIXEL),
    y: Math.round(clearing.bottom / PIXEL) - FOREGROUND,
  };
  const room = clearing.width / PIXEL / 2 - TENT_HALF_WIDTH;
  return {
    width: Math.max(1, Math.ceil(page.width / PIXEL)),
    height: Math.max(1, Math.ceil(page.height / PIXEL)),
    fire,
    tents: TENT_PLACES.slice(0, campaigns)
      .filter((place) => Math.abs(place) <= room)
      .map((place) => ({ x: fire.x + place, y: fire.y + 1 })),
  };
}

/** The sky at an hour of the day (0 to 23). */
export function skyAt(hour: number): Sky {
  if (hour < 5 || hour >= 21) return "tide";
  if (hour < 9) return "dusk";
  return hour < 17 ? "bone" : "ember";
}

type Color = readonly [number, number, number];

const EMBER = SKIES.ember.map(rgb);
const WHITE_HOT = EMBER[6]!;
/** Coolest to hottest. */
const FLAMES: Color[] = [EMBER[2]!, rgb(theme.flameEmber), rgb(theme.accent), rgb(theme.accentHover), rgb(theme.flameCore), WHITE_HOT];
/** On the ground, from its edge in. */
const FIRELIGHT = { edge: EMBER[1]!, middle: EMBER[2]!, heart: EMBER[3]! };
const SMOKE = { young: rgb(SKIES.bone[3]), old: rgb(SKIES.bone[2]) };
const LOGS = { front: rgb(theme.surfaceActive), back: rgb(theme.line) };
const CLOTH = {
  canvas: rgb(TENT.canvas),
  dim: rgb(TENT.dim),
  lit: rgb(TENT.lit),
  seam: rgb(theme.parchmentMuted),
  door: rgb(theme.parchmentStrong),
  pole: rgb(theme.line),
};
const STAR = { bright: WHITE_HOT, faint: rgb(theme.textDim) };

const FLAME_WIDTH = 17;
const FLAME_HEIGHT = 24;
const FLAME_MIDDLE = (FLAME_WIDTH - 1) / 2;
/** Catching from embers: how many times faster than usual the flames climb, over how many frames, and how much of its heat and light it starts with. */
const CATCH_SPEED = 2;
const CATCH_FRAMES = 10;
const EMBERS = 0.3;

/** How far a shooting star goes in a frame, and how long its tail is. */
const STAR_SPEED = { x: 5, y: 2.5 };
const STAR_TAIL = 7;
/** The fewest frames it flies. */
const STAR_FLIGHT = 4;
/** Its end, frame by frame: how long the arms of the twinkle are. It flares, dips, glints once more, and is gone. */
const TWINKLE = [1, 2, 4, 3, 1, 2, 1, 0];

interface Spark extends Point {
  vx: number;
  vy: number;
  life: number;
}

interface ShootingStar extends Point {
  /** Frames it still flies. */
  flight: number;
  /** Frames since it stopped, twinkling. */
  twinkle: number;
}

export class Campfire {
  private readonly landscape: Uint8ClampedArray<ArrayBuffer>;
  private readonly pixels: Uint8ClampedArray<ArrayBuffer>;
  /** How hot each pixel of the flames is, 0 to 1, row by row; the bottom row is the fuel. */
  private heat = new Float32Array(FLAME_WIDTH * FLAME_HEIGHT);
  private sparks: Spark[] = [];
  private smoke: (Point & { life: number })[] = [];
  private star: ShootingStar | null = null;
  private ticks = 0;
  /** How bright the fire burns this frame, around 0.5. */
  private flicker = 0.5;
  /** How far it has caught: 1 is a fire that burns as it always does. */
  private caught = 1;

  /** `embers`: it has yet to catch, which takes it about a second. */
  constructor(
    readonly layout: CampLayout,
    sky: Sky,
    private readonly random: () => number = Math.random,
    embers = false,
  ) {
    this.landscape = colorShades(landscapeShades(layout), sky);
    this.pixels = new Uint8ClampedArray(this.landscape.length);
    if (embers) this.caught = 0;
    // It has been burning for a while, if only low: embers give no smoke.
    for (let i = 0; i < 40; i++) {
      this.burn();
      if (!embers) this.driftSmoke();
    }
  }

  /** One frame later. */
  step(): void {
    const catching = this.caught < 1;
    if (catching) this.caught = Math.min(1, this.caught + 1 / CATCH_FRAMES);
    for (let i = 0; i < (catching ? CATCH_SPEED : 1); i++) this.burn();
    if (!catching) this.driftSmoke();
    this.flySparks();
    if (!catching) this.flyStar();
  }

  /** Throw on some wood: a burst of sparks. */
  stoke(): void {
    for (let i = 0; i < 26; i++) this.addSpark(2.4, 1.4 + this.random() * 1.8, 16 + this.random() * 16);
  }

  /** A shooting star, which ends in a twinkle: in open sky, not at the edge, nor on the moon, where nobody would see it. */
  shootStar(): void {
    const { width, fire } = this.layout;
    const x = Math.round(this.random() * width * 0.6);
    const y = Math.round(fire.y * (0.04 + this.random() * 0.12));
    const wanted = 9 + Math.floor(this.random() * 8);
    // Room for the twinkle's arms at the end, and above the hills.
    let flight = Math.min(wanted, Math.floor((width - 6 - x) / STAR_SPEED.x), Math.floor((fire.y * 0.45 - y) / STAR_SPEED.y));
    while (flight >= STAR_FLIGHT && this.onMoon(x + flight * STAR_SPEED.x, y + flight * STAR_SPEED.y)) flight--;
    // Too short a streak to be worth looking up for: another time.
    if (flight >= STAR_FLIGHT) this.star = { x, y, flight, twinkle: 0 };
  }

  /** Whether a twinkle here would touch the moon: the one thing in the sky as bright as it, and bigger than a star. */
  private onMoon(x: number, y: number): boolean {
    const { width, height } = this.layout;
    const reach = Math.max(...TWINKLE);
    let bright = 0;
    for (let row = Math.max(0, Math.round(y) - reach); row <= Math.min(height - 1, Math.round(y) + reach); row++)
      for (let column = Math.max(0, x - reach); column <= Math.min(width - 1, x + reach); column++)
        if (WHITE_HOT.every((part, i) => this.landscape[(row * width + column) * 4 + i] === part)) bright++;
    return bright > 4;
  }

  /**
   * Fire as old games drew it. The bottom row is always hot; every other pixel
   * takes the heat of one just below it, a step to either side by chance, and
   * loses a little, more towards the edges. That alone makes tongues of flame.
   */
  private burn(): void {
    this.ticks++;
    const fuel = this.strength();
    this.flicker = 0.5 + Math.sin(this.ticks * 0.9) * 0.2 + this.random() * 0.3;
    const next = new Float32Array(this.heat.length);
    for (let x = 0; x < FLAME_WIDTH; x++) {
      const edge = Math.abs(x - FLAME_MIDDLE) / FLAME_MIDDLE;
      next[(FLAME_HEIGHT - 1) * FLAME_WIDTH + x] = edge < 0.85 ? (1 - edge * 0.45 * this.random()) * fuel : 0;
      for (let y = 0; y < FLAME_HEIGHT - 1; y++) {
        const from = Math.min(FLAME_WIDTH - 1, Math.max(0, x + Math.floor(this.random() * 3) - 1));
        const below = this.heat[(y + 1) * FLAME_WIDTH + from]!;
        next[y * FLAME_WIDTH + x] = Math.max(0, below - this.random() * (0.075 + edge * 0.11));
      }
    }
    this.heat = next;
  }

  /** Of its full heat and light, how much it has so far. */
  private strength(): number {
    return EMBERS + (1 - EMBERS) * this.caught;
  }

  private driftSmoke(): void {
    const { x, y } = this.layout.fire;
    if (this.ticks % 5 === 0) this.smoke.push({ x: x + (this.random() - 0.5) * 4, y: y - FLAME_HEIGHT, life: 44 });
    for (const puff of this.smoke) {
      puff.x += 0.25 + this.random() * 0.4;
      puff.y -= 1;
      puff.life--;
    }
    this.smoke = this.smoke.filter((puff) => puff.life > 0);
  }

  private flySparks(): void {
    if (this.random() < 0.12) this.addSpark(0.8, 1 + this.random(), 18);
    for (const spark of this.sparks) {
      spark.x += spark.vx;
      spark.y += spark.vy;
      spark.vy += 0.03;
      spark.life--;
    }
    this.sparks = this.sparks.filter((spark) => spark.life > 0);
  }

  private addSpark(spread: number, rise: number, life: number): void {
    const { x, y } = this.layout.fire;
    this.sparks.push({ x: x + (this.random() - 0.5) * 8, y: y - 12, vx: (this.random() - 0.5) * spread, vy: -rise, life });
  }

  private flyStar(): void {
    if (!this.star) {
      // One every twenty seconds or so.
      if (this.random() < 0.004) this.shootStar();
    } else if (this.star.flight > 0) {
      this.star.x += STAR_SPEED.x;
      this.star.y += STAR_SPEED.y;
      this.star.flight--;
    } else if (++this.star.twinkle >= TWINKLE.length) {
      this.star = null;
    }
  }

  /** This moment, as RGBA pixels, row by row. The next call paints over them. */
  draw(): Uint8ClampedArray<ArrayBuffer> {
    this.pixels.set(this.landscape);
    this.drawFirelight();
    for (const tent of this.layout.tents) this.drawTent(tent);
    for (const { x, y, life } of this.smoke) {
      // It thins out before it goes.
      if (life > 14 || life % 2) this.box(x, y, life > 20 ? 2 : 1, 1, life > 26 ? SMOKE.young : SMOKE.old);
    }
    const { x, y } = this.layout.fire;
    this.box(x - 9, y + 1, 19, 2, LOGS.front);
    this.box(x - 6, y - 1, 13, 2, LOGS.back);
    this.heat.forEach((heat, i) => {
      if (heat <= 0.12) return;
      const flame = FLAMES[Math.min(FLAMES.length - 1, Math.floor(heat * FLAMES.length))]!;
      this.box(x - FLAME_MIDDLE + (i % FLAME_WIDTH), y - FLAME_HEIGHT + 1 + Math.floor(i / FLAME_WIDTH), 1, 1, flame);
    });
    for (const spark of this.sparks) this.box(spark.x, spark.y, 1, 1, spark.life > 8 ? FLAMES[4]! : FLAMES[3]!);
    if (this.star) this.drawStar(this.star);
    return this.pixels;
  }

  /** Dithered like the sky: the nearer the fire, the more of the pixels catch its light. */
  private drawFirelight(): void {
    const { fire } = this.layout;
    const glow = this.strength();
    const [across, deep] = [(62 + this.flicker * 8) * glow, (13 + this.flicker * 2) * glow];
    // Only the ground: the light starts just behind the fire.
    for (let y = fire.y - 2; y < fire.y + 3 + deep; y++)
      for (let x = Math.ceil(fire.x - across); x < fire.x + across; x++) {
        const near = 1 - Math.hypot((x - fire.x) / across, (y - fire.y - 3) / deep);
        if (x < 0 || y < 0 || near <= dither(x, y)) continue;
        this.box(x, y, 1, 1, near > 0.62 ? FIRELIGHT.heart : near > 0.35 ? FIRELIGHT.middle : FIRELIGHT.edge);
      }
  }

  private drawTent({ x, y }: Point): void {
    const fireIsRight = x < this.layout.fire.x;
    const top = y - TENT_HEIGHT;
    this.box(x, top - 2, 1, 2, CLOTH.pole);
    for (let row = 0; row < TENT_HEIGHT; row++) {
      const half = Math.round(row * 0.85) + 1;
      this.box(x - half, top + row, half * 2 + 1, 1, row % 5 === 4 ? CLOTH.seam : CLOTH.canvas);
      this.box(fireIsRight ? x + Math.round(half * 0.35) : x - half, top + row, Math.ceil(half * 0.65), 1, this.flicker > 0.5 ? CLOTH.lit : CLOTH.dim);
      const door = Math.round((row - 5) * 0.3);
      if (row > 5) this.box(x - door, top + row, door * 2 + 1, 1, CLOTH.door);
    }
  }

  private drawStar({ x, y, flight, twinkle }: ShootingStar): void {
    // Once it stops, its tail runs into it.
    const tail = flight > 0 ? STAR_TAIL : STAR_TAIL - 1 - twinkle * 3;
    for (let i = tail - 1; i > 0; i--) this.box(x - i * 2, y - i, 1, 1, i < 2 ? STAR.bright : STAR.faint);
    const arms = flight > 0 ? 0 : TWINKLE[twinkle]!;
    for (let i = arms; i > 0; i--) {
      const color = i > arms / 2 ? STAR.faint : STAR.bright;
      for (const [dx, dy] of [[i, 0], [-i, 0], [0, i], [0, -i]] as const) this.box(x + dx, y + dy, 1, 1, color);
    }
    this.box(x, y, 1, 1, STAR.bright);
  }

  private box(left: number, top: number, w: number, h: number, [r, g, b]: Color): void {
    const { width, height } = this.layout;
    const [x0, y0] = [Math.round(left), Math.round(top)];
    for (let y = Math.max(0, y0); y < Math.min(height, y0 + h); y++)
      for (let x = Math.max(0, x0); x < Math.min(width, x0 + w); x++) {
        const at = (y * width + x) * 4;
        this.pixels[at] = r;
        this.pixels[at + 1] = g;
        this.pixels[at + 2] = b;
      }
  }
}

/** The app's own landscape under a taller sky, with level ground for the camp and nothing but ground below it. */
function landscapeShades({ width, height, fire }: CampLayout): Uint8Array {
  const shades = new Uint8Array(width * height);
  const bottom = Math.min(height, Math.max(1, fire.y + FOREGROUND));
  const top = Math.max(0, bottom - LANDSCAPE_HEIGHT);
  shades.set(sceneShades({ seed: "hearth", place: "camp" }, width, bottom - top), top * width);
  const random = randomFrom(7);
  for (let i = 0; i < (width * top) / 420; i++)
    shades[Math.floor(random() * top) * width + Math.floor(random() * width)] = random() > 0.7 ? 6 : 4;
  let ground = fire.y - 7;
  for (let x = 0; x < width; x++) {
    ground = Math.min(fire.y - 4, Math.max(fire.y - 10, ground + (random() - 0.5) * 0.7));
    for (let y = Math.max(0, Math.round(ground)); y < bottom; y++) shades[y * width + x] = 0;
  }
  return shades;
}
