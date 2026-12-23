import { describe, expect, test } from "bun:test";
import { buildArt } from "../art/build.ts";
import { blank, decodePng, encodePng, packSheet, parseSprite } from "../art/sprites.ts";

const src = `${import.meta.dir}/../src`;

describe("the pixel art", () => {
  test("the committed images are what the sprites build to (if not: bun run sprites)", async () => {
    const { images, code } = await buildArt();
    for (const [name, image] of Object.entries(images)) {
      const committed = decodePng(await Bun.file(`${src}/assets/${name}`).bytes());
      expect([name, committed.width, committed.height]).toEqual([name, image.width, image.height]);
      expect(Buffer.from(committed.pixels).equals(Buffer.from(image.pixels))).toBe(true);
    }
    for (const [name, text] of Object.entries(code)) expect(await Bun.file(`${src}/assets/${name}`).text()).toBe(text);
  });

  test("a sprite that isn't a rectangle or leaves the palette says where", () => {
    expect(() => parseSprite("quill", "kk\nk\n")).toThrow("quill: row 2 is 1 wide, not 2.");
    expect(() => parseSprite("quill", "kk\nkZ\n")).toThrow('quill: row 2 uses "Z", which isn\'t in the palette.');
  });

  test("sprites on the sheet keep their pixels and never touch", () => {
    const { sheet, places } = packSheet({ a: parseSprite("a", "ky"), b: parseSprite("b", "w\nw") });
    expect([sheet.width, sheet.height]).toEqual([2, 4]);
    expect(places).toEqual({ a: { x: 0, y: 0, width: 2, height: 1 }, b: { x: 0, y: 2, width: 1, height: 2 } });
    expect([...sheet.pixels.subarray(2 * 4, 4 * 4)]).toEqual(Array(8).fill(0));
    expect([...sheet.pixels.subarray(4 * 4, 4 * 4 + 4)]).toEqual([0xff, 0xf1, 0xc9, 255]);
  });

  test("a PNG reads back as it was", () => {
    const image = blank(3, 2, "#CC5500");
    expect(decodePng(encodePng(image))).toEqual(image);
  });

  test("the stylesheet names no images: Bun could inline one, and the live site's policy refuses that", async () => {
    expect(await Bun.file(`${src}/styles.css`).text()).not.toContain("url(");
  });
});
