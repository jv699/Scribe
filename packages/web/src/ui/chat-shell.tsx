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
 * Tell the app what leaving this page would lose (by any link, Back, signing out,
 * closing the tab) while the page is mounted. `check` is read at the moment of
 * leaving, so it may close over refs.
 */
export function useLeaveCheck(page: OpenPage, check: LeaveCheck): void {
  const latest = useRef(check);
  latest.current = check;
  useEffect(
    () => page.open({ questions: (next) => latest.current.questions(next), unsaved: () => latest.current.unsaved() }),
    [page],
  );
}

/** Whether the component is still on the page, for what comes back after a wait. */
export function useMounted(): { readonly current: boolean } {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/**
 * Put the focus in a chat that has just come up, or asked something, unless
 * the user is busy elsewhere: in a field, or in what is marked
 * `data-keeps-focus` (a view beside the chat, an open menu). What they type
 * there mustn't go on into the chat, where Enter sends it.
 */
export function offerFocus(element: HTMLElement | null | undefined): void {
  if (document.activeElement?.closest("input, textarea, select, [data-keeps-focus]")) return;
  element?.focus();
}

/** Ask the questions in order; true once the user has agreed to every one. */
export function agreesTo(questions: string[]): boolean {
  return questions.every((question) => window.confirm(question));
}

/** For where a chat's page is named while the chat is out of sight: whether Scribe is working or waiting on an answer. */
export function ChatActivity({ chat }: { chat: ChatController }) {
  const state = useSyncExternalStore(chat.subscribe, () => chat.state);
  if (state === "working") return <span className="session-activity">working…</span>;
  if (state === "awaiting-answer") return <span className="session-activity">needs your answer</span>;
  return null;
}
