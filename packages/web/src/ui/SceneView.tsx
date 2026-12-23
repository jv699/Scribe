/** A pixel landscape (`scene.ts`), stretched to its box by the stylesheet with its pixels kept sharp. Decoration: it has no name. */
import { useLayoutEffect, useRef } from "react";
import { campaignCover, drawScene, type Scene } from "../scene.ts";

export function SceneView({ scene, width, height, className }: { scene: Scene; width: number; height: number; className: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { seed, place, sky } = scene;
  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    context?.putImageData(new ImageData(drawScene({ seed, place, sky }, width, height), width, height), 0, 0);
  }, [seed, place, sky, width, height]);
  return <canvas ref={canvas} className={`scene ${className}`} width={width} height={height} aria-hidden="true" />;
}

/**
 * A campaign's cover. It is always drawn at this one size and cropped to its
 * box, so it is the same picture on its card, in the sidebar and in the picker:
 * a scene drawn at another size is another scene.
 */
export function CoverView({ campaign, className }: { campaign: { dir: string; cover: string }; className: string }) {
  return <SceneView scene={campaignCover(campaign)} width={128} height={48} className={className} />;
}
