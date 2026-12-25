/**
 * The Drafting Table: the campaign-free one-shot planner, with `/save` and
 * `/map`, with the saved plans in the app's sidebar. On disk a plan and its map
 * are files the user opens; here the plan reader is how they see them, and its
 * PDF button downloads one to print. `/pdf` and `export_pdf` put a PDF beside
 * the plan's file, which nobody could open here, so the setup gets no
 * `renderMarkdown` and both drop out.
 *
 * Like the terminal app's, the conversation lives only as long as the page:
 * what lasts is the saved plan. So leaving one that has begun asks first.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { setActivePlan } from "@scribe/core/agent/tools/shared.ts";
import type { ActiveOneshot } from "@scribe/core/agent/tools/types.ts";
import { oneshotSetup } from "@scribe/core/chat-setup.ts";
import { oneshotCommands } from "@scribe/core/commands.ts";
import { oneshotCompletions } from "@scribe/core/completions.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { findOneshot, listOneshots, readOneshotMap, trashOneshot, type SavedOneshot } from "@scribe/core/store/oneshots.ts";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import { refreshProblem } from "../campaign/panes.ts";
import { oneshotLeaveQuestions, type LeaveCheck } from "../chat/leave.ts";
import type { OpenedSpace } from "../storage.ts";
import { MARKDOWN_COMPONENTS } from "./Chat.tsx";
import { ChatActivity, useLeaveCheck } from "./chat-shell.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { DeleteButton } from "./DeleteButton.tsx";
import { PdfButton } from "./PdfButton.tsx";
import { ScribeChat, type ChatPageProps } from "./ScribeChat.tsx";
import { SidebarSection, TopBarStatus, useCloseDrawer } from "./Shell.tsx";

const TITLE = "Drafting Table";

export interface DraftingTableProps extends ChatPageProps {
  space: OpenedSpace;
  /** Set while mounted to what leaving would lose, so the app's buttons and the tab ask first. */
  leaveRef: { current: LeaveCheck | null };
}

export function DraftingTable({ space, settings, updateSettings, modelProblem, chatRef, leaveRef, ended, onOpenModel, onBack }: DraftingTableProps) {
  const fs = space.workspace.oneshots;
  const closeDrawer = useCloseDrawer();
  const [plans, setPlans] = useState<SavedOneshot[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  /** The plan being read, by slug, or null for the conversation. */
  const [reading, setReading] = useState<string | null>(null);
  /** The plan the conversation is working on (read or saved by the agent), by display name. */
  const [active, setActive] = useState<SavedOneshot | null>(null);
  /** The conversation once it has loaded. */
  const [chat, setChat] = useState<ChatController | null>(null);
  const chatNow = useRef(chat);
  chatNow.current = chat;

  /** The conversation has no log: leaving one that has begun loses it, so every way out asks first. */
  const leaveQuestions = useCallback(
    () =>
      oneshotLeaveQuestions({
        hasMessages: (chatNow.current?.messages.length ?? 0) > 0,
        busy: chatNow.current?.isBusy ?? false,
      }),
    [],
  );
  useLeaveCheck(leaveRef, { questions: leaveQuestions, unsaved: () => chatNow.current?.unsaved ?? false });

  const load = useCallback(async () => {
    try {
      setPlans(await listOneshots(fs));
      setListError(null);
    } catch (e) {
      setListError(`Couldn't list your saved plans: ${errorMessage(e)}`);
    }
  }, [fs]);

  useEffect(() => {
    void (async () => {
      await load();
      // Then again with what other devices did since the account was last listed.
      const problem = await refreshProblem(space);
      await load();
      if (problem) setListError(problem);
    })();
  }, [load, space]);

  /** Pick from the sidebar: a plan by slug, or null for the conversation. */
  const read = (slug: string | null) => {
    closeDrawer();
    setReading(slug);
  };

  /** Back to the campaign list (/back), asking first. */
  const back = () => {
    for (const question of leaveQuestions()) if (!window.confirm(question)) return;
    onBack();
  };

  const onActive = useCallback(
    (plan: SavedOneshot | null) => {
      setActive(plan);
      // A save makes a new plan active: list it.
      if (plan) void load();
    },
    [load],
  );

  /**
   * The conversation stays, and no longer names the plan as open. Its tools
   * and /save re-read the plan, so they find it gone and save afresh.
   */
  const onDeleted = (slug: string) => {
    setReading((current) => (current === slug ? null : current));
    setActive((current) => (current?.slug === slug ? null : current));
    void load();
  };

  return (
    <>
      <SidebarSection label={TITLE}>
        <ul className="rows">
          <li>
            <button type="button" className="row" aria-current={reading === null ? "true" : undefined} onClick={() => read(null)}>
              Conversation
              {reading !== null && chat && <ChatActivity chat={chat} />}
            </button>
          </li>
        </ul>
        <h2 className="plans-heading">Saved plans</h2>
        {plans === null && !listError && <p className="muted">Loading…</p>}
        {plans?.length === 0 && <p className="muted">None yet. Ask Scribe to save a plan, or type /save.</p>}
        {plans && plans.length > 0 && (
          <ul className="rows session-list">
            {plans.map((plan) => (
              <li key={plan.slug}>
                <button
                  type="button"
                  className="row"
                  aria-current={reading === plan.slug ? "true" : undefined}
                  onClick={() => read(plan.slug)}
                >
                  {plan.displayName}
                  {active?.slug === plan.slug && <span className="muted"> · open in chat</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </SidebarSection>
      {reading !== null && chat && (
        <TopBarStatus>
          <ChatActivity chat={chat} />
        </TopBarStatus>
      )}
      <div className="workspace">
        {/* Here rather than beside the list: on a narrow screen the sidebar is closed. */}
        {listError && <p className="error">{listError}</p>}
        {/* The conversation stays mounted while a plan is read, so a turn, a question, and the draft survive. */}
        <div className="chat-pane" hidden={reading !== null}>
          <OneshotChat
            space={space}
            settings={settings}
            updateSettings={updateSettings}
            chatRef={chatRef}
            ended={ended}
            onChat={setChat}
            modelProblem={modelProblem}
            title={active ? `${TITLE} • ${active.displayName}` : TITLE}
            onActive={onActive}
            onOpenModel={onOpenModel}
            onBack={back}
          />
        </div>
        {reading !== null && (
          <PlanReader key={reading} space={space} slug={reading} onClose={() => setReading(null)} onDeleted={onDeleted} />
        )}
      </div>
    </>
  );
}

function OneshotChat({
  space,
  onActive,
  ...page
}: ChatPageProps & {
  space: OpenedSpace;
  onChat: Dispatch<SetStateAction<ChatController | null>>;
  title: string;
  onActive: (plan: SavedOneshot | null) => void;
}) {
  const { workspace } = space;
  return (
    <ScribeChat
      {...page}
      mode="oneshot"
      setup={({ settings, names, ask }) => {
        const activeOneshot: ActiveOneshot = { current: null, onChange: onActive };
        return {
          // No renderMarkdown: export_pdf, /pdf, and the prompt's PDF rules drop out.
          loadTurnContext: () => oneshotSetup(workspace, settings(), activeOneshot, { ask, names }),
          completions: oneshotCompletions(workspace),
          commands: oneshotCommands(workspace, activeOneshot),
          onClear: () => setActivePlan(activeOneshot, null),
        };
      }}
      emptyHint="Describe what you have in mind and Scribe will help shape it. Type / for commands (/save keeps the plan in your account, /map draws it) and @ to bring in a saved plan."
      loading="Loading…"
      failed="Couldn't start the Drafting Table"
    />
  );
}

/** A saved plan as it is in the account now, with its drawn map if it has one. */
function PlanReader({
  space,
  slug,
  onClose,
  onDeleted,
}: {
  space: OpenedSpace;
  slug: string;
  onClose: () => void;
  onDeleted: (slug: string) => void;
}) {
  const fs = space.workspace.oneshots;
  const [state, setState] = useState<
    { kind: "loading" } | { kind: "missing" } | { kind: "failed"; message: string } | { kind: "ready"; plan: SavedOneshot; map: string | null }
  >({ kind: "loading" });
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const plan = await findOneshot(fs, slug);
      if (!plan) {
        setState({ kind: "missing" });
        return;
      }
      setState({ kind: "ready", plan, map: await readOneshotMap(fs, plan) });
    } catch (e) {
      setState({ kind: "failed", message: errorMessage(e) });
    }
  }, [fs, slug]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (plan: SavedOneshot, hasMap: boolean) => {
    const [what, it] = hasMap ? ["The plan and its map move", "them"] : ["The plan moves", "it"];
    const question = `Delete "${plan.displayName}"? ${what} to a trash folder in your account. The only way to get ${it} back is to download everything from Your data.`;
    if (!window.confirm(question)) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await trashOneshot(fs, plan);
      onDeleted(plan.slug);
    } catch (e) {
      setDeleteError(`Couldn't delete this plan: ${errorMessage(e)}`);
      setDeleting(false);
    }
  };

  return (
    <section className="plan-reader">
      <div className="buttons">
        <button type="button" className="ghost" onClick={onClose}>
          ← Back to the conversation
        </button>
        <button type="button" className="ghost" onClick={() => void load()}>
          Reload
        </button>
        {/* Up here because a plan is long. Copying takes the plan as its file holds it, without the frontmatter. */}
        {state.kind === "ready" && (
          <>
            <CopyButton text={state.plan.body} label="Copy plan as markdown" />
            <PdfButton plan={state.plan} map={state.map} />
            <DeleteButton label="Delete plan" disabled={deleting} onClick={() => void remove(state.plan, state.map !== null)} />
          </>
        )}
      </div>
      {deleteError && <p className="error">{deleteError}</p>}
      {state.kind === "loading" && <p className="muted">Loading…</p>}
      {state.kind === "missing" && <p className="error">This plan isn't in your account any more.</p>}
      {state.kind === "failed" && <p className="error">Couldn't read this plan: {state.message}</p>}
      {state.kind === "ready" && (
        <>
          <h1>{state.plan.displayName}</h1>
          <div className="msg assistant plan-body">
            <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>
              {state.plan.body}
            </Markdown>
          </div>
          {state.map !== null && (
            <>
              <h2>Full-page map</h2>
              <pre className="plan-map">{state.map}</pre>
            </>
          )}
        </>
      )}
    </section>
  );
}
