/**
 * What every chat page shares around its `ChatController`: the model's
 * metadata for the header, the panel shown in the prompt's place when no model
 * is usable, the page's question before it is left, and the mark a hidden
 * chat shows elsewhere.
 */
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { listModelInfos, resolveProvider } from "@scribe/core/provider/openai.ts";
import type { ModelInfo } from "@scribe/core/provider/types.ts";
import { errorFields, log } from "@scribe/core/platform/logger.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import type { LeaveCheck } from "../chat/leave.ts";

/** Model metadata for the header (name, context size, prices), fetched once per provider. */
const listings = new Map<string, Promise<ModelInfo[]>>();
export function modelInfoFor(settings: Settings): Promise<ModelInfo | undefined> {
  // Blank means OpenAI in core, which nobody chose here.
  if (!settings.baseUrl?.trim()) return Promise.resolve(undefined);
  const { baseUrl, apiKey, model } = resolveProvider(settings);
  let listing = listings.get(baseUrl);
  if (!listing) {
    listing = listModelInfos({ baseUrl, apiKey }).catch((error: unknown) => {
      // The header just goes without the name and prices, so only the log says why.
      log("models.listing-failed", errorFields(error));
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

/**
 * Make `check` the app's question before leaving this page (the sidebar,
 * signing out, closing the tab) while the page is mounted. `check` is read
 * at the moment of leaving, so it may close over refs.
 */
export function useLeaveCheck(leaveRef: { current: LeaveCheck | null }, check: LeaveCheck): void {
  const latest = useRef(check);
  latest.current = check;
  useEffect(() => {
    const current: LeaveCheck = { questions: () => latest.current.questions(), unsaved: () => latest.current.unsaved() };
    leaveRef.current = current;
    return () => {
      if (leaveRef.current === current) leaveRef.current = null;
    };
  }, [leaveRef]);
}

/** While a chat is out of sight: whether Scribe is working or waiting on an answer. */
export function ChatActivity({ chat }: { chat: ChatController }) {
  const state = useSyncExternalStore(chat.subscribe, () => chat.state);
  if (state === "working") return <span className="session-activity">working…</span>;
  if (state === "awaiting-answer") return <span className="session-activity">needs your answer</span>;
  return null;
}
