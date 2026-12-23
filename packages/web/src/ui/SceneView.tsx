/** A pixel landscape (`scene.ts`), stretched to its box by the stylesheet with its pixels kept sharp. Decoration: it has no name. */
import { useLayoutEffect, useRef } from "react";
import { drawScene, type Scene } from "../scene.ts";

export function SceneView({ scene, width, height, className }: { scene: Scene; width: number; height: number; className: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { seed, place, sky } = scene;
  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    context?.putImageData(new ImageData(drawScene({ seed, place, sky }, width, height), width, height), 0, 0);
  }, [seed, place, sky, width, height]);
  return <canvas ref={canvas} className={`scene ${className}`} width={width} height={height} aria-hidden="true" />;
}
