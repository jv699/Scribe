/**
 * The chat view: renders a `ChatController` and sends it what the user does.
 * Behavior lives in the controller; this file only lays it out.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { ASK_USER_TOOL_NAME, parseAskResult, type AskQuestion } from "@scribe/core/agent/ask.ts";
import { toolCallIds } from "@scribe/core/agent/loop.ts";
import type { CompletionItem } from "@scribe/core/completions.ts";
import { formatDollars, formatTokenCount } from "@scribe/core/format.ts";
import { cutOffNote, type CutOff } from "@scribe/core/provider/finish.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "@scribe/core/provider/types.ts";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import type { TranscriptItem } from "@scribe/core/chat/recorder.ts";
import { activeCompletion, applyCompletion, type ActiveCompletion } from "@scribe/core/chat/completion.ts";
import { offerFocus } from "./chat-shell.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { Prose } from "./Prose.tsx";

export interface ChatProps {
  chat: ChatController;
  /** Shown while the conversation is empty. */
  emptyHint?: string;
  /** Shown in the prompt's place when no turn can run (no model, no key): the conversation stays readable. */
  blocked?: ReactNode;
}

/** The line above a conversation. Also shown without one, while it loads or when it couldn't be. */
export function ChatHeader({ title, chat, actions }: { title: ReactNode; chat: ChatController | null; /** Buttons at its end. */ actions?: ReactNode }) {
  return (
    <div className="chat-header">
      <div className="chat-title">{title}</div>
      <span className="chat-side">
        {chat && <ModelLine chat={chat} />}
        {actions}
      </span>
    </div>
  );
}

/** What goes under the header, in the same `.chat` box. */
export function Chat({ chat, emptyHint, blocked }: ChatProps) {
  useSyncExternalStore(chat.subscribe, chat.getVersion);
  const rows = chat.rows();
  const askIds = toolCallIds(chat.messages, ASK_USER_TOOL_NAME);

  return (
    <>
      <Transcript chat={chat} rows={rows} askIds={askIds} emptyHint={emptyHint} />
      {chat.queued.length > 0 && (
        <p className="queued muted">
          Queued: {(chat.queued[0] ?? "").split("\n")[0]}
          {chat.queued.length > 1 ? ` (+${chat.queued.length - 1} more)` : ""}
          {chat.question ? "" : " · ↑ to edit"}
        </p>
      )}
      {chat.changedElsewhere && chat.ended === null && (
        <div className="panel chat-dialog">
          <p>Reload this conversation to go on.</p>
          <div className="buttons">
            <button type="button" onClick={() => void chat.reload()}>
              Reload conversation
            </button>
          </div>
        </div>
      )}
      {chat.dialog?.kind === "confirm-clear" && (
        <div className="panel chat-dialog" role="dialog" aria-label="Clear this conversation?">
          <p>
            <strong>Clear this conversation?</strong> The saved history is deleted. This can't be undone.
          </p>
          <div className="buttons">
            <button type="button" className="ghost" autoFocus onClick={() => chat.closeDialog()}>
              Cancel
            </button>
            <button type="button" onClick={() => chat.clearConversation()}>
              Clear
            </button>
          </div>
        </div>
      )}
      {chat.dialog?.kind === "effort" && (
        <EffortDialog chat={chat} current={chat.dialog.current} />
      )}
      {chat.ended !== null && <Ended why={chat.ended} draft={chat.draft} />}
      {chat.question ? (
        <AskPanel key={chat.questionId} chat={chat} question={chat.question} />
      ) : chat.ended !== null ? null : blocked ? (
        blocked
      ) : (
        <Prompt chat={chat} />
      )}
    </>
  );
}

/** In the prompt's place once the conversation can't go on: why, and what was typed but never sent. */
function Ended({ why, draft }: { why: string; draft: string }) {
  return (
    <div className="panel">
      <p>{why}</p>
      {draft !== "" && (
        <div className="field">
          <label htmlFor="unsent">Not sent</label>
          <textarea id="unsent" readOnly rows={3} value={draft} />
        </div>
      )}
    </div>
  );
}

function EffortDialog({ chat, current }: { chat: ChatController; current: ReasoningEffort | undefined }) {
  return (
        <div className="panel chat-dialog" role="dialog" aria-label="Reasoning effort">
          <p>
            <strong>Reasoning effort</strong>: how long the model thinks before answering, for every chat.
          </p>
          <div className="buttons">
            {[undefined, ...REASONING_EFFORTS].map((level) => (
              <button
                key={level ?? "default"}
                type="button"
                className={level === current ? "" : "ghost"}
                autoFocus={level === current}
                onClick={() => void chat.chooseEffort(level)}
              >
                {level ?? "Default"}
              </button>
            ))}
            <button type="button" className="ghost" onClick={() => chat.closeDialog()}>
              Cancel
            </button>
          </div>
        </div>
  );
}

function ModelLine({ chat }: { chat: ChatController }) {
  useSyncExternalStore(chat.subscribe, chat.getVersion);
  const line = modelLine(chat);
  return line ? <span className="chat-model">{line}</span> : null;
}

/** The model answering this chat, its effort, and what it has used; no name while none is chosen. */
function modelLine(chat: ChatController): string {
  const model = chat.modelInfo?.name ?? chat.model;
  const parts = model ? [model] : [];
  if (chat.effort) parts.push(`${chat.effort} effort`);
  const usage = chat.lastUsage;
  if (usage) {
    const context = chat.modelInfo?.contextLength;
    parts.push(
      context
        ? `${formatTokenCount(usage.totalTokens)}/${formatTokenCount(context)} ctx (${Math.min(100, Math.round((usage.totalTokens / context) * 100))}%)`
        : `${formatTokenCount(usage.totalTokens)} tokens`,
    );
  }
  if (chat.cost > 0) parts.push(formatDollars(chat.cost));
  return parts.join("  |  ");
}

function Transcript({
  chat,
  rows,
  askIds,
  emptyHint,
}: {
  chat: ChatController;
  rows: TranscriptItem[];
  askIds: Set<string>;
  emptyHint: string | undefined;
}) {
  const box = useRef<HTMLDivElement>(null);
  /** Follow new output only while the reader is at the bottom. */
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  });
  // The transcript's height follows the window: a shorter one must not hide the newest lines.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className="transcript"
      ref={box}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {chat.messages.length === 0 && emptyHint && <p className="muted">{emptyHint}</p>}
      {rows.map((row, index) => (
        <Row
          key={rowKey(row, index)}
          row={row}
          askIds={askIds}
          showThinking={chat.showThinking}
          streaming={row.kind === "message" && chat.isStreaming(row.message)}
        />
      ))}
    </div>
  );
}

/** Stable keys: a row's object identity, numbered on first sight. */
const keys = new WeakMap<object, number>();
let nextKey = 0;
function rowKey(row: TranscriptItem, index: number): string | number {
  const target = row.kind === "message" ? row.message : row.kind === "activity" ? row.activity : null;
  if (!target) return `notice-${index}`;
  let key = keys.get(target);
  if (key === undefined) keys.set(target, (key = nextKey++));
  return key;
}

/**
 * One transcript row. The controller mutates messages and activities in place
 * while they stream, so each row is memoized on the primitive values it shows
 * (the content string, the reasoning, the end time): a keystroke in the prompt
 * or a delta into the last reply leaves every other row, and its markdown, alone.
 */
function Row({
  row,
  askIds,
  showThinking,
  streaming,
}: {
  row: TranscriptItem;
  askIds: Set<string>;
  showThinking: boolean;
  streaming: boolean;
}) {
  if (row.kind === "notice") return <p className={`notice ${row.tone === "danger" ? "error" : "muted"}`}>{row.text}</p>;
  if (row.kind === "activity") {
    const { activity } = row;
    return (
      <ActivityRow
        present={activity.present}
        past={activity.past}
        startedAt={activity.startedAt}
        endedAt={activity.endedAt}
        reasoning={showThinking ? activity.reasoning : ""}
      />
    );
  }
  const message = row.message;
  if (message.role === "user") return <UserRow content={message.content} />;
  if (message.role === "assistant") return <AssistantRow content={message.content} cutOff={message.cutOff} streaming={streaming} />;
  if (message.role === "tool" && message.tool_call_id && askIds.has(message.tool_call_id)) return <AnswerRow content={message.content} />;
  return null;
}

const UserRow = memo(function UserRow({ content }: { content: string }) {
  return <div className="msg user">{content}</div>;
});

/** A reply, and once it is all there, what can be done with it. Copying takes the markdown the model wrote. */
const AssistantRow = memo(function AssistantRow({
  content,
  cutOff,
  streaming,
}: {
  content: string;
  cutOff: CutOff | undefined;
  streaming: boolean;
}) {
  if (content.trim() === "") return null;
  return (
    <div className="msg assistant">
      <Prose>{content}</Prose>
      {cutOff && <p className="error">{cutOffNote(cutOff)}</p>}
      {!streaming && (
        <div className="msg-actions">
          <CopyButton text={content} label="Copy reply as markdown" />
        </div>
      )}
    </div>
  );
});

const AnswerRow = memo(function AnswerRow({ content }: { content: string }) {
  const qa = parseAskResult(content);
  if (!qa) return null;
  return (
    <div className="msg qa muted">
      <div>Asked: {qa.question}</div>
      <div className="answer">Answer: {qa.answer}</div>
    </div>
  );
});

const ActivityRow = memo(function ActivityRow({
  present,
  past,
  startedAt,
  endedAt,
  reasoning,
}: {
  present: string;
  past: string;
  startedAt: number;
  endedAt: number | undefined;
  /** Empty when thinking is hidden. */
  reasoning: string;
}) {
  const live = endedAt === undefined;
  const label = live ? `${present}…` : `${past} · ${((endedAt - startedAt) / 1000).toFixed(1)}s`;
  const shown = reasoning.trim();
  return (
    <div className={`activity${live ? " live" : ""}`}>
      <div>{label}</div>
      {shown && (
        <details open={live}>
          <summary>Reasoning</summary>
          <div className="reasoning">{shown}</div>
        </details>
      )}
    </div>
  );
});

/** How soon the second Escape must follow the first to interrupt a reply, as in the terminal app. */
const DOUBLE_PRESS_MS = 750;

function Prompt({ chat }: { chat: ChatController }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState(0);
  const [items, setItems] = useState<CompletionItem[]>([]);
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const sources = useMemo(() => chat.completionSources(), [chat]);
  const active = activeCompletion(chat.draft, cursor, sources);
  const activeKey = active ? `${active.start}:${chat.draft.slice(active.start, active.end)}` : null;
  const open = active !== null && activeKey !== dismissed && items.length > 0;

  // Items for the current query; a slower, older lookup never lands over a newer one.
  useEffect(() => {
    if (!active) {
      setItems([]);
      return;
    }
    let current = true;
    void Promise.resolve(active.source.items(active.query)).then((found) => {
      if (!current) return;
      setItems(found);
      setSelected(0);
    });
    return () => {
      current = false;
    };
    // Keyed on the trigger and query only: the item list depends on nothing else.
  }, [activeKey]);

  // At the end of what is there already, typed before the chat was last left.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    offerFocus(el);
    el.setSelectionRange(el.value.length, el.value.length);
    setCursor(el.value.length);
  }, []);

  /** Escape was pressed once while Scribe was replying. */
  const [escaped, setEscaped] = useState(false);
  useEffect(() => {
    if (!escaped) return;
    const timer = setTimeout(() => setEscaped(false), DOUBLE_PRESS_MS);
    return () => clearTimeout(timer);
  }, [escaped]);

  const pick = (item: CompletionItem, completion: ActiveCompletion) => {
    const next = applyCompletion(chat.draft, completion, item);
    chat.setDraft(next.text);
    setItems([]);
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.cursor, next.cursor);
      setCursor(next.cursor);
    });
    item.run?.();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open && active) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setSelected((index) => (index + step + items.length) % items.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const item = items[selected];
        if (item) pick(item, active);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(activeKey);
        return;
      }
    }
    // A held key isn't a second press, and Escape may belong to an input method.
    if (event.key === "Escape" && !event.repeat && !event.nativeEvent.isComposing) {
      setEscaped(!escaped && chat.interruptible);
      if (escaped) chat.interrupt();
      return;
    }
    if (escaped && !event.repeat) setEscaped(false);
    if (event.key === "ArrowUp" && chat.draft === "" && chat.queued.length > 0) {
      event.preventDefault();
      chat.editQueue();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      chat.send();
    }
  };

  return (
    <div className="prompt">
      {open && active && (
        <ul className="completions" role="listbox">
          {items.slice(0, 8).map((item, index) => (
            <li
              key={`${item.label}-${index}`}
              role="option"
              aria-selected={index === selected}
              className={index === selected ? "selected" : ""}
              onMouseDown={(event) => {
                event.preventDefault();
                pick(item, active);
              }}
            >
              <span className="label">{item.label}</span>
              {item.description && <span className="description">{item.description}</span>}
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={input}
        aria-label="Message"
        value={chat.draft}
        placeholder={chat.state === "idle" ? "Message Scribe — / for commands, @ to mention" : "Scribe is working — you can queue a message"}
        onChange={(event) => {
          chat.setDraft(event.target.value);
          setCursor(event.target.selectionStart);
        }}
        onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        rows={3}
      />
      <div className="prompt-foot">
        <p className="hint">
          {escaped && chat.interruptible
            ? "Press Escape again to interrupt"
            : `Enter sends · Shift+Enter for a new line${chat.interruptible ? " · Esc twice to interrupt" : ""}`}
        </p>
        {(chat.interruptible || chat.stopping) && (
          <button
            type="button"
            className="ghost"
            disabled={chat.stopping}
            onClick={() => {
              chat.interrupt();
              input.current?.focus();
            }}
          >
            {chat.stopping ? "Stopping…" : "Stop"}
          </button>
        )}
      </div>
    </div>
  );
}

function AskPanel({ chat, question }: { chat: ChatController; question: AskQuestion }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [own, setOwn] = useState("");
  const multiple = question.multiple ?? false;
  const custom = question.custom ?? true;
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => offerFocus(first.current), []);

  const toggle = (label: string) =>
    setChosen((current) =>
      multiple ? (current.includes(label) ? current.filter((l) => l !== label) : [...current, label]) : [label],
    );
  // One choice means one answer: typing your own replaces the picked option.
  const answers = multiple ? [...chosen, ...(own.trim() ? [own.trim()] : [])] : own.trim() ? [own.trim()] : chosen;

  return (
    <form
      className="panel ask"
      onSubmit={(event) => {
        event.preventDefault();
        if (answers.length > 0) chat.answer({ question: question.question, answers });
      }}
    >
      {question.header && <p className="muted">{question.header}</p>}
      <p className="question">{question.question}</p>
      <fieldset>
        <legend className="muted">{multiple ? "Choose any" : "Choose one"}</legend>
        {question.options.map((option, index) => (
          <label key={option.label} className="option">
            <input
              type={multiple ? "checkbox" : "radio"}
              name="ask"
              checked={chosen.includes(option.label)}
              ref={index === 0 ? first : undefined}
              onChange={() => toggle(option.label)}
            />
            <span>
              {option.label}
              {option.description && <span className="muted"> — {option.description}</span>}
            </span>
          </label>
        ))}
      </fieldset>
      {custom && (
        <div className="field">
          <label htmlFor="ask-own">Or your own answer</label>
          <input id="ask-own" value={own} onChange={(event) => setOwn(event.target.value)} />
        </div>
      )}
      <div className="buttons">
        <button type="submit" disabled={answers.length === 0}>
          Answer
        </button>
        <button type="button" className="ghost" onClick={() => chat.answer(null)}>
          Dismiss
        </button>
      </div>
    </form>
  );
}
