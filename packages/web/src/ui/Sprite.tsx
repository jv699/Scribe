/**
 * One picture from the sprite sheet (`art/`, built by `bun run sprites`),
 * at a whole-number scale so its pixels stay square.
 *
 * The sheet is imported here rather than named in the stylesheet: Bun writes
 * a small image named in CSS into the stylesheet as a `data:` address, which
 * the site's Content-Security-Policy refuses.
 */
import sheet from "../assets/sprites.png";
import { SHEET, SPRITES } from "../assets/sprites.ts";

export interface SpriteProps {
  name: keyof typeof SPRITES;
  scale?: number;
  /** What it says to someone who can't see it; leave it out for an icon beside its own words. */
  label?: string;
  className?: string;
}

export function Sprite({ name, scale = 1, label, className }: SpriteProps) {
  const { x, y, width, height } = SPRITES[name];
  return (
    <span
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      className={className ? `sprite ${className}` : "sprite"}
      style={{
        width: width * scale,
        height: height * scale,
        backgroundImage: `url("${sheet}")`,
        backgroundPosition: `${-x * scale}px ${-y * scale}px`,
        backgroundSize: `${SHEET.width * scale}px ${SHEET.height * scale}px`,
      }}
    />
  );
}
