/**
 * Tools combine a model-facing definition with a context-bound factory.
 * Model arguments must identify resources, never supply filesystem paths;
 * tools resolve them through `src/store/`, onto the workspace's stores, and
 * the backend behind each store confines every path to its root.
 */
import type { ToolDefinition } from "../../provider/types.ts";
import type { Campaign } from "../../store/campaigns.ts";
import type { Session } from "../../store/sessions.ts";
import type { SavedOneshot } from "../../store/oneshots.ts";
import type { AskChannel } from "../ask.ts";
import type { NameService } from "../../names/index.ts";
import type { AgentTool } from "../loop.ts";
import type { MarkdownRenderer } from "../../pdf.ts";
import type { Workspace } from "../../platform/fs.ts";

export type { AgentTool, ToolDefinition };

export interface ActiveOneshot {
  current: SavedOneshot | null;
  /**
   * Called when a plan becomes active (read with read_oneshot, or saved with
   * save_session), and with null when none is any more. See `setActivePlan`.
   */
  onChange?: (oneshot: SavedOneshot | null) => void;
}

/**
 * Session notes as the model last saw them, by the session's path: what
 * `update_session_notes` checks the file against before replacing it.
 */
export type SeenNotes = Map<string, string>;

/** Fields are optional so context-free tools can resolve without a campaign. */
export interface ToolContext {
  /**
   * Where everything lives: campaign tools use its `campaigns` store, the
   * Drafting Table's its `oneshots`, the source tools its `sources`. Without
   * one, every tool that reads or writes files is omitted.
   */
  workspace?: Workspace;
  campaign?: Campaign;
  session?: Session;
  /** What the prompt already showed of the notes. Omitted, nothing: `resolveTools` starts one. */
  seenNotes?: SeenNotes;
  activeOneshot?: ActiveOneshot;
  defaultSystem?: string;
  /** Without a channel, ask_user is omitted. */
  ask?: AskChannel;
  /** Without a service, generate_names is omitted. One per chat: it remembers names already given. */
  names?: NameService;
  /** The host's markdown parser, which PDF export needs; without one, export_pdf is omitted. */
  renderMarkdown?: MarkdownRenderer;
}

export interface ToolSpec {
  /** Must match `definition.function.name` and the registry key. */
  name: string;
  /** Present-tense activity label; UI-only. */
  label: string;
  /** Past-tense activity label; UI-only. */
  pastLabel: string;
  definition: ToolDefinition;
  /** Return null to omit the tool when required context is missing. */
  create(ctx: ToolContext): AgentTool | null;
}
