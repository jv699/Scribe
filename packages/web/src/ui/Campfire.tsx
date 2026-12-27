/**
 * The home page's fire (`campfire.ts`) on a canvas behind the page, and what
 * can be clicked in it: the fire, and a campaign's tent. The canvas fills the
 * positioned box around it; the fire is laid in the `clearing`, the part of
 * that box the page's words leave free, wherever the stylesheet puts it.
 */
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Campfire, FRAME_MS, layOutCamp, PIXEL, skyAt, type CampLayout } from "../campfire.ts";
import type { Campaign } from "@scribe/core/store/campaigns.ts";

const STILL = "(prefers-reduced-motion: reduce)";
function onStillChange(changed: () => void): () => void {
  const query = window.matchMedia(STILL);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}

/** What of the drawing can be clicked, in art pixels: a little more than the tent and the flames. */
const TENT_SPOT = { width: 21, height: 17 };
const FIRE_SPOT = { width: 19, height: 24 };

/** A `.spot` over something that stands at a point, in screen pixels. */
const placeOf = ({ x, y }: { x: number; y: number }, { width, height }: { width: number; height: number }) => ({
  left: x * PIXEL,
  top: y * PIXEL,
  width: width * PIXEL,
  height: height * PIXEL,
});

export function CampfireScene({
  campaigns,
  lighting,
  onOpen,
}: {
  /** Nearest the fire first; only as many as fit have a tent. */
  campaigns: Campaign[];
  /** The app has just loaded: the fire catches from embers. */
  lighting: boolean;
  onOpen: (campaign: Campaign) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const clearing = useRef<HTMLDivElement>(null);
  const fire = useRef<Campfire | null>(null);
  const [camp, setCamp] = useState<CampLayout | null>(null);
  /** The user asked for less motion: one picture, which nothing changes. */
  const still = useSyncExternalStore(onStillChange, () => window.matchMedia(STILL).matches);
  const count = campaigns.length;

  useLayoutEffect(() => {
    const [picture, area] = [canvas.current, clearing.current];
    const context = picture?.getContext("2d");
    if (!picture || !area || !context) return;
    const sky = skyAt(new Date().getHours());
    let shown = "";
    /** Only the first one catches: a camp that moves has a fire already. */
    let embers = lighting && !still;
    const paint = () => {
      if (!fire.current) return;
      const { width, height } = fire.current.layout;
      context.putImageData(new ImageData(fire.current.draw(), width, height), 0, 0);
    };
    const lay = () => {
      const [page, box] = [picture.getBoundingClientRect(), area.getBoundingClientRect()];
      const layout = layOutCamp(page, { left: box.left - page.left, width: box.width, bottom: box.bottom - page.top }, count);
      // Drawing the landscape again is only for a camp that moved.
      if (JSON.stringify(layout) === shown) return;
      shown = JSON.stringify(layout);
      picture.width = layout.width;
      picture.height = layout.height;
      fire.current = new Campfire(layout, sky, Math.random, embers);
      embers = false;
      setCamp(layout);
      paint();
    };
    lay();
    const sizes = new ResizeObserver(lay);
    sizes.observe(picture);
    sizes.observe(area);
    const timer = still
      ? undefined
      : setInterval(() => {
          fire.current?.step();
          paint();
        }, FRAME_MS);
    return () => {
      clearInterval(timer);
      sizes.disconnect();
    };
  }, [count, lighting, still]);

  return (
    <>
      <canvas ref={canvas} className="scene backdrop-scene" aria-hidden="true" />
      <div ref={clearing} className="clearing">
        {camp && !still && (
          <button type="button" className="spot fire" style={placeOf(camp.fire, FIRE_SPOT)} onClick={() => fire.current?.stoke()}>
            <span className="tag">Stoke the fire</span>
          </button>
        )}
        {camp?.tents.map((tent, i) => {
          const campaign = campaigns[i];
          return (
            campaign && (
              <button key={campaign.dir} type="button" className={i < 2 ? "spot" : tent.x < camp.fire.x ? "spot outer left" : "spot outer right"} style={placeOf(tent, TENT_SPOT)} onClick={() => onOpen(campaign)}>
                <span className="tag">{campaign.name}</span>
              </button>
            )
          );
        })}
      </div>
    </>
  );
}
