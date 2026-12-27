import { describe, expect, test } from "bun:test";
import { Campfire, FRAME_MS, layOutCamp, skyAt } from "../src/campfire.ts";
import { randomFrom } from "../src/scene.ts";
import { SKIES, TENT, theme } from "../src/theme.ts";

/** A desktop page, whose words take the left of it, and a phone's, whose words are below. */
const DESKTOP = layOutCamp({ width: 1088, height: 850 }, { left: 520, width: 568, bottom: 850 }, 4);
const PHONE = layOutCamp({ width: 390, height: 780 }, { left: 16, width: 358, bottom: 520 }, 4);

const colorsOf = (pixels: Uint8ClampedArray) => {
  const colors = new Set<string>();
  for (let i = 0; i < pixels.length; i += 4) colors.add(`#${Buffer.from(pixels.slice(i, i + 3)).toString("hex").toUpperCase()}`);
  return colors;
};

describe("the camp", () => {
  test("is pitched in the clearing, with as many tents as fit in it", () => {
    expect(DESKTOP.fire).toEqual({ x: 201, y: 192 });
    expect(DESKTOP.tents.map(({ x }) => x - DESKTOP.fire.x)).toEqual([-26, 26, -47, 47]);
    expect(PHONE.fire).toEqual({ x: 49, y: 109 });
    expect(PHONE.tents.map(({ x }) => x - PHONE.fire.x)).toEqual([-26, 26]);
    expect(layOutCamp({ width: 200, height: 400 }, { left: 0, width: 120, bottom: 300 }, 4).tents).toEqual([]);
  });

  test("has a tent for each campaign, the first nearest the fire", () => {
    const tents = (campaigns: number) => layOutCamp({ width: 1088, height: 850 }, { left: 520, width: 568, bottom: 850 }, campaigns).tents;
    expect(tents(0)).toEqual([]);
    expect(tents(1)).toEqual(DESKTOP.tents.slice(0, 1));
    expect(tents(12)).toEqual(DESKTOP.tents);
  });

  test("lies under a sky for every hour", () => {
    expect([0, 4, 5, 8, 9, 16, 17, 20, 21, 23].map(skyAt)).toEqual(["tide", "tide", "dusk", "dusk", "bone", "bone", "ember", "ember", "tide", "tide"]);
  });
});

describe("the fire", () => {
  test("moves with every step, and drawing it changes nothing", () => {
    const fire = new Campfire(DESKTOP, "ember", randomFrom(1));
    const first = fire.draw().slice();
    expect(fire.draw()).toEqual(first);
    fire.step();
    expect(fire.draw()).not.toEqual(first);
    const twin = new Campfire(DESKTOP, "ember", randomFrom(1));
    twin.step();
    expect(twin.draw()).toEqual(fire.draw());
  });

  test("can catch from embers: within about a second it is most of its usual height", () => {
    const { x, y } = DESKTOP.fire;
    /** How far above its foot the fire's own orange reaches. */
    const height = (fire: Campfire) => {
      const pixels = fire.draw();
      const orange = Buffer.from(theme.accent.slice(1), "hex");
      for (let up = 30; up > 0; up--)
        for (let at = x - 8; at <= x + 8; at++) {
          const start = ((y - up) * DESKTOP.width + at) * 4;
          if (orange.every((part, i) => pixels[start + i] === part)) return up;
        }
      return 0;
    };
    /** Flames leap about: their height over two dozen frames. */
    const usual = (fire: Campfire) => {
      let sum = 0;
      for (let i = 0; i < 24; i++, fire.step()) sum += height(fire);
      return sum / 24;
    };
    const catching = new Campfire(DESKTOP, "tide", randomFrom(3), true);
    const full = usual(new Campfire(DESKTOP, "tide", randomFrom(4)));
    expect(height(catching)).toBeLessThan(full / 2);
    for (let i = 0; i < 1000 / FRAME_MS; i++) catching.step();
    expect(usual(catching)).toBeGreaterThan(full * 0.6);
  });

  test("keeps to the palette and inside its picture, however small that is", () => {
    const known = new Set([...Object.values(theme), ...Object.values(TENT), ...SKIES.ember, ...SKIES.bone, ...SKIES.tide].map((color) => color.toUpperCase()));
    const small = layOutCamp({ width: 20, height: 12 }, { left: 0, width: 20, bottom: 12 }, 4);
    const none = layOutCamp({ width: 0, height: 0 }, { left: 0, width: 0, bottom: 0 }, 1);
    for (const layout of [DESKTOP, PHONE, small, none]) {
      const fire = new Campfire(layout, "tide", randomFrom(2));
      fire.stoke();
      fire.shootStar();
      for (let i = 0; i < 30; i++) {
        fire.step();
        const pixels = fire.draw();
        expect(pixels).toHaveLength(layout.width * layout.height * 4);
        expect([...colorsOf(pixels)].filter((color) => !known.has(color))).toEqual([]);
      }
    }
  });
});

describe("a shooting star", () => {
  /** What it adds to the sky, frame by frame: the pixels that differ from the same night without one. */
  function frames(layout: typeof DESKTOP, seed: number): { x: number; y: number }[][] {
    // Halves: no star of its own accord, and both fires burn the same.
    const [night, starry] = [new Campfire(layout, "tide", () => 0.5), new Campfire(layout, "tide", () => 0.5)];
    const random = randomFrom(seed);
    Object.assign(starry, { random });
    starry.shootStar();
    Object.assign(starry, { random: () => 0.5 });
    const seen = [];
    for (let i = 0; i < 40; i++) {
      const [a, b] = [night.draw().slice(), starry.draw()];
      const lit = [];
      for (let at = 0; at < a.length; at += 4)
        if (a[at] !== b[at] || a[at + 1] !== b[at + 1] || a[at + 2] !== b[at + 2]) lit.push({ x: (at / 4) % layout.width, y: Math.floor(at / 4 / layout.width) });
      seen.push(lit);
      night.step();
      starry.step();
    }
    return seen;
  }

  test("ends in a twinkle that can be seen whole, in open sky, and is gone", () => {
    for (const layout of [DESKTOP, PHONE]) {
      const nights = Array.from({ length: 40 }, (_, seed) => frames(layout, seed)).filter((seen) => seen[0]!.length > 0);
      // Now and then there is no room for one.
      expect(nights.length).toBeGreaterThan(20);
      for (const seen of nights) {
        expect(seen.at(-1)).toEqual([]);
        // At its biggest it is a cross, its arms as long all four ways: found by the tip of its left one.
        const whole = seen.some((lit) => {
          const isLit = (x: number, y: number) => lit.some((pixel) => pixel.x === x && pixel.y === y);
          return lit.some(({ x, y }) => isLit(x + 8, y) && isLit(x + 4, y - 4) && isLit(x + 4, y + 4));
        });
        expect(whole).toBe(true);
      }
    }
  });
});
