/**
 * The Drafting Table: the campaign-free one-shot planner, with `/save` and
 * `/map`, and the saved plans on a tab beside the conversation's. On disk a plan and its map
 * are files the user opens; here the plan reader is how they see them, and its
 * PDF button downloads one to print. `/pdf` and `export_pdf` put a PDF beside
 * the plan's file, which nobody could open here, so the setup gets no
 * `renderMarkdown` and both drop out.
 *
 * Like the terminal app's, the conversation lives only as long as the page:
 * what lasts is the saved plan. So leaving one that has begun asks first.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { setActivePlan } from "@scribe/core/agent/tools/shared.ts";
import type { ActiveOneshot } from "@scribe/core/agent/tools/types.ts";
import { oneshotSetup } from "@scribe/core/chat-setup.ts";
import { oneshotCommands } from "@scribe/core/commands.ts";
import { oneshotCompletions } from "@scribe/core/completions.ts";
import { errorMessage } from "@scribe/core/format.ts";
import { findOneshot, listOneshots, readOneshotMap, trashOneshot, type SavedOneshot } from "@scribe/core/store/oneshots.ts";
import type { ChatController } from "@scribe/core/chat/controller.ts";
import { refreshProblem } from "../campaign/panes.ts";
import { oneshotLeaveQuestions, type OpenPage } from "../chat/leave.ts";
import { addressId, type View } from "../navigation.ts";
import type { OpenedSpace } from "../storage.ts";
import type { Go } from "./App.tsx";
import { ChatActivity, useLeaveCheck, useMounted } from "./chat-shell.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { DeleteButton } from "./DeleteButton.tsx";
import { PdfButton } from "./PdfButton.tsx";
import { Prose } from "./Prose.tsx";
import { ScribeChat, type ChatPageProps } from "./ScribeChat.tsx";
import { Tabs } from "./Tabs.tsx";

const TITLE = "Drafting Table";

export interface DraftingTableProps extends ChatPageProps {
  space: OpenedSpace;
  at: Extract<View, { kind: "oneshot" }>;
  go: Go;
}

export function DraftingTable({ space, at, go, settings, modelProblem, page, unsent, ended, onOpenModel, onBack }: DraftingTableProps) {
  const fs = space.workspace.oneshots;
  const [plans, setPlans] = useState<SavedOneshot[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  /** The account was listed again: a plan that isn't there now is gone. */
  const [checked, setChecked] = useState(false);
  /** The plan the conversation is working on (read or saved by the agent), by display name. */
  const [active, setActive] = useState<SavedOneshot | null>(null);
  /** The conversation once it has loaded. */
  const [chat, setChat] = useState<ChatController | null>(null);

  // The conversation has no log: leaving one that has begun loses it, so every way out asks first.
  useLeaveCheck(page, {
    // Its plans are on this page: the conversation stays, out of sight.
    questions: (next) =>
      next?.kind === "oneshot" ? [] : oneshotLeaveQuestions({ hasMessages: (page.chat?.messages.length ?? 0) > 0, busy: page.chat?.isBusy ?? false }),
    unsaved: () => page.chat?.unsaved ?? false,
  });

  const load = useCallback(async () => {
    try {
      setPlans(await listOneshots(fs));
      setListError(null);
    } catch (e) {
      setListError(`Couldn't list your saved plans: ${errorMessage(e)}`);
    }
  }, [fs]);

  /** List the plans again with what other devices did since the account was last listed. */
  const relist = useCallback(async () => {
    const problem = await refreshProblem(space);
    await load();
    if (problem) setListError(problem);
  }, [load, space]);

  useEffect(() => {
    void load()
      .then(relist)
      .then(() => setChecked(true));
  }, [load, relist]);

  const talking = !at.plans && at.plan === undefined;
  const toPlans = () => go({ kind: "oneshot", plans: true });
  const reading = at.plan === undefined ? undefined : plans?.find(({ slug }) => addressId(slug) === at.plan);

  // The views share one scrolling box: each starts at its top.
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    box.current?.scrollTo(0, 0);
  }, [at]);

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
  const mounted = useMounted();
  const shown = useRef(at.plan);
  shown.current = at.plan;
  const onDeleted = (slug: string) => {
    setActive((current) => (current?.slug === slug ? null : current));
    // Before listing, which can fail: it is gone either way.
    setPlans((now) => now?.filter((plan) => plan.slug !== slug) ?? null);
    void load();
    // Unless the user went elsewhere meanwhile.
    if (mounted.current && addressId(slug) === shown.current) go({ kind: "oneshot", plans: true }, "replace");
  };

  return (
    <div className="drafting-table">
      <Tabs
        label={TITLE}
        tabs={[
          { name: "Conversation", icon: "oneshot", current: talking, onOpen: () => go({ kind: "oneshot" }), mark: !talking && chat && <ChatActivity chat={chat} /> },
          { name: "Saved plans", icon: "story", current: !talking, onOpen: toPlans },
        ]}
      />
      <div className="workspace" ref={box}>
        {listError && <p className="error">{listError}</p>}
        {/* The conversation stays mounted while a plan is read, so a turn, a question, and the draft survive. */}
        <div className="chat-pane" hidden={!talking}>
          <OneshotChat
            space={space}
            settings={settings}
            page={page}
            unsent={unsent}
            ended={ended}
            onChat={setChat}
            modelProblem={modelProblem}
            title={active ? `${TITLE} • ${active.displayName}` : TITLE}
            onActive={onActive}
            onOpenModel={onOpenModel}
            onBack={onBack}
          />
        </div>
        {!talking && plans === null && !listError && <p className="muted">Loading…</p>}
        {at.plans && plans && <Plans plans={plans} active={active} onRead={(slug) => go({ kind: "oneshot", plan: addressId(slug) })} />}
        {/* Not from an old copy: only once the account has been listed again. */}
        {reading && checked && (
          <PlanReader key={reading.slug} space={space} slug={reading.slug} page={page} relist={relist} onClose={toPlans} onDeleted={onDeleted} />
        )}
        {at.plan !== undefined && plans && !(reading && checked) && (
          <section className="plan-reader">
            <div className="buttons">
              <button type="button" className="ghost" onClick={toPlans}>
                ← Saved plans
              </button>
            </div>
            {checked ? <p className="error">This plan isn't in your account any more.</p> : <p className="muted">Loading…</p>}
          </section>
        )}
      </div>
    </div>
  );
}

function Plans({ plans, active, onRead }: { plans: SavedOneshot[]; /** The one the conversation is working on. */ active: SavedOneshot | null; onRead: (slug: string) => void }) {
  if (plans.length === 0) return <p className="muted plans">None yet. In the conversation, ask Scribe to save a plan, or type /save.</p>;
  return (
    <ul className="entries plans">
      {plans.map((plan) => (
        <li key={plan.slug}>
          <button type="button" className="row" onClick={() => onRead(plan.slug)}>
            <span className="name">{plan.displayName}</span>
            <span className="details">{active?.slug === plan.slug ? "open in the conversation" : plan.data["system"]}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function OneshotChat({
  space,
  unsent,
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
          unsent: unsent.of(TITLE),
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
  page,
  relist,
  onClose,
  onDeleted,
}: {
  space: OpenedSpace;
  slug: string;
  page: OpenPage;
  /** Check the account for changes; the page says when it couldn't. */
  relist: () => Promise<void>;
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
      await page.land(trashOneshot(fs, plan));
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
          ← Saved plans
        </button>
        <button type="button" className="ghost" onClick={() => void relist().then(load)}>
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
            <Prose>{state.plan.body}</Prose>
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
