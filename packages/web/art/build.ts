/**
 * Builds the art the app loads from the sprites in `art/sprites/`
 * (`bun run sprites`). Its output, in `src/assets/`, is committed, so neither
 * the dev server nor the site's build has to run it; `tests/sprites.test.ts`
 * fails when it is out of date. The README's logo is made here too, into
 * `docs/`, since the app has no use for it.
 */
import { theme } from "../src/theme.ts";
import { buildLogo } from "./logo.ts";
import { blank, draw, encodePng, packSheet, parseSprite, type Bitmap } from "./sprites.ts";

const read = async (name: string) => parseSprite(name, await Bun.file(`${import.meta.dir}/sprites/${name}.txt`).text());

/** The sidebar's 16px icons, by the destination or campaign view each marks: `icon-<name>.txt`. */
const ICONS = ["campaigns", "oneshot", "sources", "model", "characters", "story", "settings"];

/** Every generated file by name: a bitmap for a PNG, or text. And the README's logo, a GIF. */
export async function buildArt(): Promise<{ images: Record<string, Bitmap>; code: Record<string, string>; logo: Uint8Array }> {
  const wordmark = await read("wordmark");
  const candle = await read("candle-32");
  const candleSmall = await read("candle-16");
  const icons: Record<string, Bitmap> = {};
  for (const name of ICONS) icons[name] = await read(`icon-${name}`);
  const { sheet, places } = packSheet({ wordmark, candle, ...icons });

  // A phone's home screen: it shows no transparency, and crops the corners.
  const touch = blank(180, 180, theme.background);
  draw(touch, candle, 10, 14, 5);

  const lines = Object.entries(places).map(([name, p]) => `  ${name}: { x: ${p.x}, y: ${p.y}, width: ${p.width}, height: ${p.height} },`);
  return {
    // The tab icon has a size of its own rather than being shrunk: 16px is drawn by hand.
    images: { "sprites.png": sheet, "icon-16.png": candleSmall, "icon-32.png": candle, "touch-icon.png": touch },
    code: {
      "sprites.ts": `// Written by \`bun run sprites\` from art/sprites/: don't edit it by hand.
export const SHEET = { width: ${sheet.width}, height: ${sheet.height} };

export const SPRITES = {
${lines.join("\n")}
};
`,
    },
    logo: buildLogo(wordmark),
  };
}

if (import.meta.main) {
  const { images, code, logo } = await buildArt();
  const out = `${import.meta.dir}/../src/assets`;
  for (const [name, image] of Object.entries(images)) await Bun.write(`${out}/${name}`, encodePng(image));
  for (const [name, text] of Object.entries(code)) await Bun.write(`${out}/${name}`, text);
  await Bun.write(`${import.meta.dir}/../../../docs/logo.gif`, logo);
  console.log(`Wrote ${[...Object.keys(images), ...Object.keys(code)].join(", ")} to packages/web/src/assets, and docs/logo.gif.`);
}
