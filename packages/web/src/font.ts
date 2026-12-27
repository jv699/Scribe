/**
 * The web app's typefaces. Paper Mono (paper.design/mono) for everything that
 * is read: a variable font, weights 100 to 800, with no italic of its own (the
 * browser slants it). Jacquard 24, the pixel blackletter the wordmark is drawn from, for
 * titles; the stylesheet's `--title-font` is the one place that asks for it.
 *
 * They are loaded here rather than by an `@font-face` in the stylesheet: Bun
 * can write a file named in CSS into the stylesheet as a `data:` address, which
 * the site's Content-Security-Policy refuses. Each one's license must stay
 * beside it (assets/*-LICENSE.txt).
 */
import title from "./assets/jacquard-24.woff2";
import titleExtended from "./assets/jacquard-24-ext.woff2";
import text from "./assets/paper-mono.woff2";
import { within } from "./within.ts";

/** The names `styles.css` asks for. */
export const FONT_FAMILY = "Paper Mono";
export const TITLE_FAMILY = "Jacquard 24";
/** The digits in titles: a blackletter 5 reads as a letter, so they are Paper Mono's, brought down to its height. */
export const TITLE_DIGITS_FAMILY = "Title Digits";

/** Latin without its digits. */
export const TITLE_RANGE = "U+20-2F, U+3A-FF, U+131, U+152-153, U+2000-206F";
const TITLE_RANGE_EXTENDED = "U+100-130, U+132-151, U+154-2AF, U+1E00-1EFF";

/** `sizeAdjust` isn't in TypeScript's types; a browser without it shows the digits a little tall. */
type Descriptors = FontFaceDescriptors & { sizeAdjust?: string };

/** The longest a page waits for its fonts: on a slow connection, readable beats well lettered. */
const FONT_WAIT_MS = 1000;

/**
 * Start loading the typefaces. Resolves, never rejects, when a page can be
 * shown in them: a title drawn before its font is a different size, and what
 * is laid out around it moves when the font arrives.
 */
export async function loadFont(fonts: FontFaceSet = document.fonts, wait = FONT_WAIT_MS): Promise<void> {
  const add = (family: string, file: string, descriptors: Descriptors) => {
    const face = new FontFace(family, `url("${file}") format("woff2")`, { display: "swap", ...descriptors });
    fonts.add(face);
    return face;
  };
  const faces = [
    add(FONT_FAMILY, text, { weight: "100 800" }),
    add(TITLE_FAMILY, title, { unicodeRange: TITLE_RANGE }),
    add(TITLE_DIGITS_FAMILY, text, { weight: "100 800", unicodeRange: "U+30-39", sizeAdjust: "78%" }),
  ];
  // Few titles have such a letter: fetched when one first does.
  add(TITLE_FAMILY, titleExtended, { unicodeRange: TITLE_RANGE_EXTENDED });
  // Without one the page stays in the stylesheet's fallback, which is readable: nothing to report.
  await within(wait, Promise.allSettled(faces.map((face) => face.load())));
}
