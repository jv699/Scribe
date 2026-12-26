/**
 * What the pages share around a chat: the panel shown in the prompt's place
 * when no model is usable, what leaving the page asks first, and the mark a
 * hidden chat shows elsewhere.
 */
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import type { LeaveCheck, OpenPage } from "../chat/leave.ts";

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
 * Tell the app what leaving this page would lose (by the sidebar, signing out,
 * closing the tab) while the page is mounted. `check` is read at the moment of
 * leaving, so it may close over refs.
 */
export function useLeaveCheck(page: OpenPage, check: LeaveCheck): void {
  const latest = useRef(check);
  latest.current = check;
  useEffect(
    () => page.open({ questions: () => latest.current.questions(), unsaved: () => latest.current.unsaved() }),
    [page],
  );
}

/** Ask the questions in order; true once the user has agreed to every one. */
export function agreesTo(questions: string[]): boolean {
  return questions.every((question) => window.confirm(question));
}

/** While a chat is out of sight: whether Scribe is working or waiting on an answer. */
export function ChatActivity({ chat }: { chat: ChatController }) {
  const state = useSyncExternalStore(chat.subscribe, () => chat.state);
  if (state === "working") return <span className="session-activity">working…</span>;
  if (state === "awaiting-answer") return <span className="session-activity">needs your answer</span>;
  return null;
}
