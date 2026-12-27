import { describe, expect, test } from "bun:test";
import { cssVariable, theme } from "../src/theme.ts";

const css = await Bun.file(`${import.meta.dir}/../src/styles.css`).text();

describe("web colors come from the web palette", () => {
  test("palette names become CSS custom properties", () => {
    expect(cssVariable("accentHover")).toBe("--accent-hover");
    expect(cssVariable("text")).toBe("--text");
  });

  test("the stylesheet writes no color values of its own", () => {
    expect(css.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/gi)).toBeNull();
  });

  test("a page waiting for its script is already the palette's background", async () => {
    const ground = await Bun.file(`${import.meta.dir}/../src/ground.css`).text();
    expect(ground.match(/--[a-z-]+: #[0-9a-f]+/gi)).toEqual([`--background: ${theme.background}`]);
  });

  test("every custom property the stylesheet uses is a palette color or its own", () => {
    const own = [...css.matchAll(/^\s*(--[a-z-]+):/gm)].map((m) => m[1]!);
    const defined = new Set([...Object.keys(theme).map(cssVariable), ...own]);
    const used = [...css.matchAll(/var\((--[a-z-]+)\)/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((name) => !defined.has(name))).toEqual([]);
  });

  test("text is readable on everything it sits on", () => {
    const { background, surface, surfaceRaised, surfaceActive, well, parchment } = theme;
    const pairs: [keyof typeof theme, string[]][] = [
      ["text", [background, surface, surfaceRaised, surfaceActive, well]],
      ["textDim", [background, surface, surfaceRaised, surfaceActive]],
      ["textMuted", [background, surface, surfaceRaised, well]],
      ["gold", [background, surface]],
      ["flameCore", [background, surface, surfaceRaised, surfaceActive]],
      ["danger", [background, surface, surfaceRaised, surfaceActive]],
      ["success", [background, surface]],
      ["textOnAccent", [theme.accent]],
      ["parchmentInk", [parchment]],
      ["parchmentMuted", [parchment]],
      ["rubric", [parchment]],
    ];
    const low = pairs.flatMap(([text, grounds]) =>
      grounds.filter((ground) => contrast(theme[text], ground) < 4.5).map((ground) => `${text} on ${ground}`),
    );
    expect(low).toEqual([]);
  });
});

/** WCAG's contrast ratio. */
function contrast(one: string, other: string): number {
  const luminance = (color: string) => {
    const [r, g, b] = [1, 3, 5].map((at) => {
      const value = parseInt(color.slice(at, at + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [dark, light] = [luminance(one), luminance(other)].sort((a, b) => a - b);
  return (light! + 0.05) / (dark! + 0.05);
}
