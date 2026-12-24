/**
 * Screen-specific slash commands handed to the chat screen. Like
 * `completions.ts`, this lives outside `screens/` so it can be tested without
 * a renderer, and keeps the chat screen ignorant of the store.
 */
import { mapReadiness } from "./agent/tools/draw-map.ts";
import { describePdf, exportActivePdf } from "./agent/tools/export-pdf.ts";
import { activePlan, planMissing } from "./agent/tools/shared.ts";
import type { ActiveOneshot } from "./agent/tools/types.ts";
import { errorMessage } from "./format.ts";
import type { MarkdownRenderer } from "./pdf.ts";
import type { Workspace } from "./platform/fs.ts";
import type { ThinkingMode } from "./store/settings.ts";

/** What a slash command can do to the chat it runs in. */
export interface ChatCommandContext {
  /** Submit `text` as a user turn, as if typed. */
  send(text: string): void;
  notice(text: string, tone?: "muted" | "danger"): void;
  /** Whether the conversation has anything in it yet. */
  hasMessages(): boolean;
  /** Show or hide the model's reasoning in this chat, earlier turns included. */
  setShowThinking(show: boolean): void;
}

export interface ChatCommand {
  name: string;
  description: string;
  /** Run even while a turn is in flight; otherwise the command is refused. */
  whileBusy?: boolean;
  run(chat: ChatCommandContext): void | Promise<void>;
}

/** The chats with /thinking, and where each says its setting applies. */
const THINKING_PLACES = {
  campaign: "campaign sessions",
  oneshot: "the Drafting Table",
} as const satisfies Partial<Record<ThinkingMode, string>>;

export type ChatThinkingMode = keyof typeof THINKING_PLACES;

/** A "show thinking" setting as /thinking sees it: which one, and how to read and save it. */
export interface ThinkingSetting {
  mode: ChatThinkingMode;
  get(): boolean;
  /**
   * Takes effect at once for the whole app (later chats too), then saves;
   * rejects if it couldn't be saved, leaving the change in place until restart.
   */
  set(show: boolean): Promise<void>;
}

/**
 * /thinking flips this chat's "show thinking" setting: the open transcript
 * shows or hides the reasoning at once (earlier turns too), and the setting
 * is saved, so it holds for later chats of the same kind. Allowed mid-turn,
 * since a reply's reasoning is exactly what someone may want to hide.
 */
export function thinkingCommand(setting: ThinkingSetting): ChatCommand {
  const where = THINKING_PLACES[setting.mode];
  return {
    name: "thinking",
    description: "Show or hide the model's reasoning",
    whileBusy: true,
    run: async (chat) => {
      const show = !setting.get();
      chat.setShowThinking(show);
      const state = show ? "shown" : "hidden";
      try {
        await setting.set(show);
        chat.notice(`Thinking is now ${state} in ${where}.`);
      } catch (error) {
        chat.notice(
          `Thinking is now ${state} in ${where} until Scribe restarts — the setting couldn't be saved: ${errorMessage(error)}`,
          "danger",
        );
      }
    },
  };
}

export const SAVE_REQUEST = "Save this plan.";
export const MAP_REQUEST = "Draw the full-page map for this plan.";

export function saveUpdateRequest(displayName: string): string {
  return `Save the latest version of this plan to "${displayName}".`;
}

/**
 * The Drafting Table's commands. /save and /map turn into plain-language
 * requests the agent acts on with its tools, after checking locally whatever
 * they can, so a request that can't succeed costs no model turn. /pdf needs no
 * agent at all and runs here; without a markdown parser (the web app) there is
 * no /pdf, as there is no export_pdf.
 */
export function oneshotCommands(
  { oneshots }: Workspace,
  active: ActiveOneshot,
  renderMarkdown?: MarkdownRenderer,
): ChatCommand[] {
  const commands: ChatCommand[] = [
    {
      name: "save",
      description: "Save the plan, or save changes to the open one",
      /**
       * An explicit request, which is what save_session waits for. A plan
       * that is already saved or open gets its changes saved in place, so
       * saving twice doesn't leave a second copy behind.
       */
      run: async (chat) => {
        if (!chat.hasMessages()) {
          chat.notice("Nothing to save yet — plan something first.");
          return;
        }
        // Re-read so a plan deleted outside the app is saved afresh.
        const saved = await activePlan(oneshots, active);
        chat.send(saved.ok ? saveUpdateRequest(saved.plan.displayName) : SAVE_REQUEST);
      },
    },
    {
      name: "map",
      description: "Draw a full-page map of the saved plan",
      /**
       * Only once the plan is fully planned — saved or opened, with a
       * `## Map` schematic. draw_map enforces the same gate on its own.
       */
      run: async (chat) => {
        const readiness = await mapReadiness(oneshots, active);
        if (readiness.ok) {
          chat.send(MAP_REQUEST);
          return;
        }
        switch (readiness.problem) {
          case "unsaved":
            chat.notice("Save the plan first — /map draws from a saved plan's ## Map schematic.");
            return;
          case "missing":
            chat.notice(`${planMissing(readiness.name)}.`, "danger");
            return;
          case "no-schematic":
            chat.notice(`"${readiness.name}" has no ## Map schematic yet — ask Scribe to add one, then try /map again.`);
            return;
        }
      },
    },
  ];
  if (!renderMarkdown) return commands;
  commands.push({
    name: "pdf",
    description: "Save a printable PDF of the saved plan",
    /**
     * Runs here rather than as a model turn: the PDF is a printout of the
     * saved markdown, so there is nothing for the agent to decide.
     */
    run: async (chat) => {
      try {
        const result = await exportActivePdf(oneshots, active, renderMarkdown);
        if (result.ok) {
          chat.notice(`Saved a PDF to ${describePdf(result)}.`);
        } else if (result.problem === "unsaved") {
          chat.notice("Save the plan first — /pdf prints the saved plan.");
        } else {
          chat.notice(`${planMissing(result.name)}.`, "danger");
        }
      } catch (error) {
        chat.notice(`Couldn't save the PDF: ${errorMessage(error)}`, "danger");
      }
    },
  });
  return commands;
}
