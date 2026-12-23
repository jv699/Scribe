/** The typefaces: what would leave the live site in its fallback font without anything failing. */
import { expect, test } from "bun:test";
import { CSP } from "../headers.ts";
import { FONT_FAMILY, TITLE_DIGITS_FAMILY, TITLE_FAMILY } from "../src/font.ts";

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
