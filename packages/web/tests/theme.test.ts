import { describe, expect, test } from "bun:test";
import { theme } from "@scribe/core/theme.ts";
import { cssVariable } from "../src/theme.ts";

const css = await Bun.file(`${import.meta.dir}/../src/styles.css`).text();

describe("web colors come from the shared palette", () => {
  test("palette names become CSS custom properties", () => {
    expect(cssVariable("accentHover")).toBe("--accent-hover");
    expect(cssVariable("text")).toBe("--text");
  });

  test("the stylesheet writes no color values of its own", () => {
    expect(css.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/gi)).toBeNull();
  });

  test("every custom property the stylesheet uses is a palette color", () => {
    const defined = new Set(Object.keys(theme).map(cssVariable));
    const used = [...css.matchAll(/var\((--[a-z-]+)\)/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((name) => !defined.has(name))).toEqual([]);
  });
});
