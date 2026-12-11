/**
 * What each kind of chat runs with — system prompt, tools, names, chat log —
 * built in one place so the interactive app and `scribe -p` can't drift apart.
 * Renderer-free: the screens take these values, they don't build them.
 */
import { toolsFor } from "./agent/agents.ts";
import type { AskChannel } from "./agent/ask.ts";
import { buildOneshotSystemPrompt, buildPlanningSystemPrompt } from "./agent/context.ts";
import { UNATTENDED_RULES } from "./agent/prompts.ts";
import type { AgentTool } from "./agent/loop.ts";
import { namesInConversation } from "./agent/tools/generate-names.ts";
import type { ActiveOneshot } from "./agent/tools/types.ts";
import { DEFAULT_NAMES_KEY_ENV } from "./names/behind-the-name.ts";
import { makeNameService, type NameService } from "./names/index.ts";
import type { MarkdownRenderer } from "./pdf.ts";
import type { Workspace } from "./platform/fs.ts";
import type { ChatMessage } from "./provider/types.ts";
import { loadCampaign, type Campaign } from "./store/campaigns.ts";
import { loadChatLog, saveChatLog } from "./store/chat-log.ts";
import type { Session } from "./store/sessions.ts";
import type { Settings } from "./store/settings.ts";

export interface AgentSetup {
  systemPrompt: string;
  tools: AgentTool[];
}

/**
 * Without `ask` the chat is unattended (print mode): ask_user drops out, the
 * one-shot core delivers instead of exploring, and UNATTENDED_RULES is
 * appended last to every prompt.
 */
export interface SetupDeps {
  names: NameService;
  ask?: AskChannel;
  /** The host's markdown parser for PDF export; without one, export_pdf drops out. */
  renderMarkdown?: MarkdownRenderer;
}

export interface ChatLog {
  load(): Promise<ChatMessage[]>;
  save(messages: ChatMessage[]): Promise<void>;
}

/**
 * A chat's name source: Behind the Name when its key variable is set, the
 * offline generator otherwise. Make one per chat — it remembers what it gave out.
 */
export function makeNames(settings: Settings): NameService {
  return makeNameService({ apiKeyEnv: settings.namesApiKeyEnv ?? DEFAULT_NAMES_KEY_ENV });
}

/** The Drafting Table. `activeOneshot` is the plan the tools act on, shared with the screen's commands. */
export async function oneshotSetup(
  workspace: Workspace,
  settings: Settings,
  activeOneshot: ActiveOneshot,
  deps: SetupDeps,
): Promise<AgentSetup> {
  return {
    systemPrompt: unattendedIfNoAsk(await buildOneshotSystemPrompt(workspace, settings, !deps.ask), deps),
    tools: toolsFor("oneshot", {
      oneshots: workspace.oneshots,
      activeOneshot,
      sourcesDir: settings.sourcesDir,
      names: deps.names,
      ...(deps.ask ? { ask: deps.ask } : {}),
      ...(deps.renderMarkdown ? { renderMarkdown: deps.renderMarkdown } : {}),
    }),
  };
}

/** A campaign session's planning chat, re-reading the campaign so each turn sees the latest edits. */
export async function sessionSetup(
  workspace: Workspace,
  settings: Settings,
  campaign: Campaign,
  session: Session,
  deps: SetupDeps,
): Promise<AgentSetup> {
  const fresh = (await loadCampaign(workspace.campaigns, campaign.dir)) ?? campaign;
  return {
    systemPrompt: unattendedIfNoAsk(await buildPlanningSystemPrompt(workspace, fresh, session, settings), deps),
    tools: toolsFor("planning", {
      campaign: fresh,
      campaigns: workspace.campaigns,
      session,
      sourcesDir: settings.sourcesDir,
      defaultSystem: fresh.system,
      names: deps.names,
      ...(deps.ask ? { ask: deps.ask } : {}),
    }),
  };
}

/** Last, after the user's instructions, so nothing earlier can tell the model to ask. */
function unattendedIfNoAsk(prompt: string, deps: SetupDeps): string {
  return deps.ask ? prompt : `${prompt.trimEnd()}\n\n${UNATTENDED_RULES}`;
}

/** A session's planning conversation on disk. Loading it also tells `names` what it already offered. */
export function sessionChatLog(workspace: Workspace, campaign: Campaign, session: Session, names: NameService): ChatLog {
  const campaigns = workspace.campaigns;
  return {
    load: async () => {
      const messages = await loadChatLog(campaigns, campaign.dir, session.number, "plan");
      names.exclude(namesInConversation(messages));
      return messages;
    },
    save: (messages) => saveChatLog(campaigns, campaign.dir, session.number, "plan", messages),
  };
}
