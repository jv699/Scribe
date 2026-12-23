/** The typeface: what would leave the live site in its fallback font without anything failing. */
import { expect, test } from "bun:test";
import { CSP } from "../headers.ts";
import { FONT_FAMILY } from "../src/font.ts";

const src = `${import.meta.dir}/../src`;
const css = await Bun.file(`${src}/styles.css`).text();

test("the stylesheet asks for the font the page loads, and the policy allows it", () => {
  expect(css).toContain(`"${FONT_FAMILY}"`);
  expect(CSP["font-src"]).toBe("'self'");
});

test("the stylesheet names no files, which Bun could turn into data: addresses the policy refuses", () => {
  expect(css).not.toContain("url(");
});

test("the font ships with its license beside it", async () => {
  expect(await Bun.file(`${src}/assets/paper-mono-LICENSE.txt`).text()).toContain("SIL OPEN FONT LICENSE Version 1.1");
});
