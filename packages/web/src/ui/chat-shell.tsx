/**
 * What every chat page shares around its `ChatController`: the model's
 * metadata for the header, the panel shown in the prompt's place when no model
 * is usable, and the warning before closing the tab mid-turn.
 */
import { useEffect, type ReactNode } from "react";
import { listModelInfos, resolveProvider } from "@scribe/core/provider/openai.ts";
import type { ModelInfo } from "@scribe/core/provider/types.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import type { ChatController } from "../chat/controller.ts";

/** Model metadata for the header (name, context size, prices), fetched once per provider. */
const listings = new Map<string, Promise<ModelInfo[]>>();
export function modelInfoFor(settings: Settings): Promise<ModelInfo | undefined> {
  const { baseUrl, apiKey, model } = resolveProvider(settings);
  let listing = listings.get(baseUrl);
  if (!listing) {
    listing = listModelInfos({ baseUrl, apiKey }).catch(() => {
      listings.delete(baseUrl);
      return [];
    });
    listings.set(baseUrl, listing);
  }
  return listing.then((models) => models.find((info) => info.id === model));
}

/** In the prompt's place while no model is usable: why, and the way to fix it. The conversation stays readable. */
export function modelBlocked(problem: string | null, onOpenModel: () => void): ReactNode {
  if (!problem) return null;
  return (
    <div className="panel">
      <p>{problem}</p>
      <div className="buttons">
        <button type="button" onClick={onOpenModel}>
          Choose a model
        </button>
      </div>
    </div>
  );
}

/** A browser turn can't outlive its tab: warn before closing or reloading mid-turn. */
export function useWarnBeforeUnload(chatRef: { current: ChatController | null }): void {
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (chatRef.current?.isBusy) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [chatRef]);
}
