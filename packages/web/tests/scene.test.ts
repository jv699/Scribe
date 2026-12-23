import { describe, expect, test } from "bun:test";
import { campaignCover, coverText, drawScene, PLACES, SKY_NAMES } from "../src/scene.ts";
import { SKIES } from "../src/theme.ts";

describe("a campaign's cover", () => {
  test("is the one chosen, and otherwise its folder's, whatever it is renamed to", () => {
    const own = campaignCover({ dir: "Curse of Strahd", cover: "" });
    expect(campaignCover({ dir: "Curse of Strahd", cover: "" })).toEqual(own);
    for (const place of PLACES)
      for (const sky of SKY_NAMES)
        expect(campaignCover({ dir: "Curse of Strahd", cover: coverText({ place, sky }) })).toEqual({ seed: "Curse of Strahd", place, sky });
  });

  test("a cover line that isn't ours reads as unset", () => {
    const own = campaignCover({ dir: "Hollow Crown", cover: "" });
    for (const cover of ["mountains", "sea", "sea puce", "camp ember", "toString constructor", "art/cover.png"])
      expect(campaignCover({ dir: "Hollow Crown", cover })).toEqual(own);
  });

  test("different campaigns get different places and skies", () => {
    const covers = Array.from({ length: 200 }, (_, i) => campaignCover({ dir: `Campaign ${i}`, cover: "" }));
    expect(new Set(covers.map(coverText)).size).toBe(PLACES.length * SKY_NAMES.length);
  });
});

test("a scene is the same every time, fills its box, and keeps to its sky's colors", () => {
  for (const place of [...PLACES, "camp"] as const)
    for (const sky of SKY_NAMES)
      for (const [width, height] of [[128, 48], [64, 36], [7, 5]] as const) {
        const scene = { seed: "The Salt Road", place, sky };
        const pixels = drawScene(scene, width, height);
        expect(pixels).toHaveLength(width * height * 4);
        expect(pixels).toEqual(drawScene(scene, width, height));
        const used = new Set<string>();
        for (let i = 0; i < pixels.length; i += 4) used.add(`#${Buffer.from(pixels.slice(i, i + 3)).toString("hex").toUpperCase()}`);
        expect([...used].filter((color) => !(SKIES[sky] as readonly string[]).includes(color))).toEqual([]);
      }
});
