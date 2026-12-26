/**
 * The web app's colors: the wordmark's own world (ink, leather, parchment,
 * gold, fire) at night. They are the web app's alone; the terminal app keeps
 * `@scribe/core/theme.ts`, whose fire the two share. Each color becomes a CSS
 * custom property on the page (`accentHover` → `--accent-hover`), which
 * `styles.css` uses. The stylesheet holds no color values of its own.
 */
import { theme as shared } from "@scribe/core/theme.ts";

export const theme = {
  background: "#15100D",
  /** The sidebar, panels and cards. */
  surface: "#1D1511",
  /** Quiet buttons, the user's messages, popups. */
  surfaceRaised: "#281D16",
  /** What is open or under the pointer. */
  surfaceActive: "#3B2A1E",
  /** Fields: deeper than the page. */
  well: "#0F0B09",
  /** Outlines and hard shadows. */
  ink: "#0A0605",

  text: "#F5E8C8",
  textDim: "#CFBE9A",
  textMuted: "#A08C6D",
  /** Text on an accent background. */
  textOnAccent: "#FFF8E6",

  /** Pixel frames and dotted rules. */
  line: "#5E4830",
  gold: "#C4A46E",

  accent: "#BF4F00",
  accentHover: shared.accentHover,
  flameEmber: shared.flameEmber,
  flameCore: shared.flameCore,

  /** Finished writing (a saved plan, the Story So Far) sits on parchment. */
  parchment: "#EAD9AC",
  parchmentEdge: "#C4A46E",
  parchmentInk: "#2B1B11",
  parchmentStrong: "#1F120C",
  parchmentMuted: "#6B5233",
  rubric: "#8A3000",

  danger: "#FF7A66",
  success: "#8FBF6A",
  scrim: shared.scrim,
} as const;

/** The skies campaign covers and the big landscapes are drawn in, darkest to brightest (`scene.ts`). */
export const SKIES = {
  ember: ["#140C0A", "#2B120A", "#5A1F00", "#A63B00", "#E86A1C", "#FFB84D", "#FFF1C9"],
  tide: ["#0A1214", "#0F2226", "#17403F", "#2C6B62", "#6FA58A", "#CFC98F", "#FFF1C9"],
  dusk: ["#120C16", "#23142B", "#432044", "#7A3350", "#BD5A4A", "#EDA466", "#FFF1C9"],
  moss: ["#0D110A", "#1A2212", "#33401C", "#5F6B2B", "#9C9440", "#D9C06C", "#FFF1C9"],
  bone: ["#100E0D", "#211C19", "#40362D", "#6E5B46", "#A68A62", "#D8BF8C", "#FFF1C9"],
} as const;

/** The tents by the home page's fire (`campfire.ts`): their canvas, and the side the fire lights as it flickers. */
export const TENT = { canvas: "#8A6A40", dim: "#B08F5C", lit: theme.gold } as const;

/** `accentHover` → `--accent-hover`. */
export function cssVariable(name: string): string {
  return `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

export function applyTheme(root: HTMLElement = document.documentElement): void {
  for (const [name, color] of Object.entries(theme)) root.style.setProperty(cssVariable(name), color);
}
