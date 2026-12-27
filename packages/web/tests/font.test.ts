/** The typefaces: what would leave the live site in its fallback font without anything failing. */
import { afterEach, describe, expect, test } from "bun:test";
import { CSP } from "../headers.ts";
import { FONT_FAMILY, loadFont, TITLE_DIGITS_FAMILY, TITLE_FAMILY } from "../src/font.ts";

const src = `${import.meta.dir}/../src`;
const css = await Bun.file(`${src}/styles.css`).text();

test("the stylesheet asks for the fonts the page loads, and the policy allows it", () => {
  expect(css).toContain(`"${FONT_FAMILY}"`);
  expect(css).toContain(`--title-font: "${TITLE_FAMILY}", "${TITLE_DIGITS_FAMILY}", "${FONT_FAMILY}"`);
  expect(CSP["font-src"]).toBe("'self'");
});

test("the stylesheet names no files, which Bun could turn into data: addresses the policy refuses", () => {
  expect(css).not.toContain("url(");
});

test("titles are lettered in one place", () => {
  expect(css.split(`"${TITLE_FAMILY}"`)).toHaveLength(2);
});

test("each font ships with its license beside it", async () => {
  for (const font of ["paper-mono", "jacquard-24"])
    expect(await Bun.file(`${src}/assets/${font}-LICENSE.txt`).text()).toMatch(/SIL Open Font License,? Version 1\.1/i);
});

describe("waiting for the fonts", () => {
  const real = globalThis.FontFace;
  afterEach(() => void (globalThis.FontFace = real));

  /** Fonts that load when the test says so. */
  function fakeFonts() {
    const loading: { family: string; done: () => void; fail: () => void }[] = [];
    globalThis.FontFace = class {
      constructor(readonly family: string) {}
      load() {
        return new Promise<void>((done, reject) => loading.push({ family: this.family, done, fail: () => reject(new Error("no font")) }));
      }
    } as unknown as typeof FontFace;
    return { loading, set: { add() {} } as unknown as FontFaceSet };
  }

  test("a page's text and titles are fetched at once, and it is ready when all of them are in", async () => {
    const { loading, set } = fakeFonts();
    let ready = false;
    const fonts = loadFont(set, 60_000).then(() => (ready = true));
    expect(loading.map(({ family }) => family)).toEqual([FONT_FAMILY, TITLE_FAMILY, TITLE_DIGITS_FAMILY]);
    loading[0]!.done();
    loading[2]!.done();
    await Bun.sleep(1);
    expect(ready).toBe(false);
    loading[1]!.done();
    await fonts;
  });

  test("a font that can't be loaded, or is slow, doesn't keep the page away", async () => {
    const failing = fakeFonts();
    const failed = loadFont(failing.set, 60_000);
    for (const { fail } of failing.loading) fail();
    await failed;
    await loadFont(fakeFonts().set, 1);
  });
});
