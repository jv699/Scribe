/**
 * Paper Mono (paper.design/mono), the web app's one typeface: a variable font,
 * weights 100 to 800, with no italic of its own (the browser slants it).
 *
 * It is loaded here rather than by an `@font-face` in the stylesheet: Bun can
 * write a file named in CSS into the stylesheet as a `data:` address, which
 * the site's Content-Security-Policy refuses. Its license must stay beside it
 * (assets/paper-mono-LICENSE.txt).
 */
import file from "./assets/paper-mono.woff2";

/** The name `styles.css` asks for. */
export const FONT_FAMILY = "Paper Mono";

export function loadFont(fonts: FontFaceSet = document.fonts): void {
  const face = new FontFace(FONT_FAMILY, `url("${file}") format("woff2")`, { weight: "100 800", display: "swap" });
  fonts.add(face);
  // Without it the page stays in the stylesheet's fallback, which is readable: nothing to report.
  face.load().catch(() => {});
}
