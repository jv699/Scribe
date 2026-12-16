/**
 * The web app's colors, from the one palette every front end shares
 * (`@scribe/core/theme.ts`): each color becomes a CSS custom property on the
 * page (`accentHover` → `--accent-hover`), which `styles.css` uses. The
 * stylesheet holds no color values of its own.
 */
import { theme } from "@scribe/core/theme.ts";

/** `accentHover` → `--accent-hover`. */
export function cssVariable(name: string): string {
  return `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

export function applyTheme(root: HTMLElement = document.documentElement): void {
  for (const [name, color] of Object.entries(theme)) root.style.setProperty(cssVariable(name), color);
}
