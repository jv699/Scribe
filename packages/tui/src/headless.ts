/**
 * `scribe -p`: one agent turn with no UI. The same prompts and tools as the
 * app (through `chat-setup.ts`), set up unattended: no `ask_user`, and prompts
 * that tell the agent to state its assumptions rather than ask. Renderer-free, so it can be tested
 * with a fake provider and run where there is no terminal.
 */
import { AgentLimitError, dropUnfinishedAssistant, runAgent } from "@scribe/core/agent/loop.ts";
import { toolLabel } from "@scribe/core/agent/tools/index.ts";
import type { ActiveOneshot } from "@scribe/core/agent/tools/types.ts";
import { makeNames, oneshotSetup, sessionChatLog, sessionSetup, type AgentSetup } from "@scribe/core/chat-setup.ts";
import { combinePrompt, type OutputFormat } from "./cli.ts";
import { errorMessage, plural } from "@scribe/core/format.ts";
import { log, since } from "./log.ts";
import { bunMarkdown } from "./platform/markdown.ts";
import { nodeWorkspace } from "./platform/node-workspace.ts";
import type { ScribeFs, Workspace } from "@scribe/core/platform/fs.ts";
import { baseUrlProblem, keyVarUnsetProblem } from "@scribe/core/provider/check.ts";
import { cutOffNote, type CutOff } from "@scribe/core/provider/finish.ts";
import { createProviderFromSettings, resolveProvider } from "@scribe/core/provider/openai.ts";
import type { ChatLogStore } from "@scribe/core/chat/controller.ts";
import type { ChatMessage, ChatProvider, UsageInfo } from "@scribe/core/provider/types.ts";
import { listCampaigns, type Campaign } from "@scribe/core/store/campaigns.ts";
import { listSessions, type Session } from "@scribe/core/store/sessions.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import { abbreviateHome, defaultConfigPath, type ConfigStatus } from "./platform/settings-file.ts";

export interface PrintRequest {
  /** The prompt argument; null when there was none. */
  prompt: string | null;
  /** Anything piped in, added below the prompt. */
  piped?: string;
  campaign?: string;
  session?: number;
  output: OutputFormat;
}

export interface PrintDeps {
  settings: Settings;
  /** How the settings were loaded; anything but "loaded" means the user never chose them. Default "loaded". */
  configStatus?: ConfigStatus;
  /** Why the config's API key setting had to be ignored, if it was. */
  keyProblem?: string | undefined;
  /** Defaults to the provider Settings describe. */
  provider?: ChatProvider;
  /** Defaults to the folders Settings name. */
  workspace?: Workspace;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Show each tool call on stderr as it starts (text output only). */
  progress?: boolean;
}

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_FAILED = 2;
export const EXIT_LIMIT = 3;

export type PrintStatus = "done" | "invalid" | "failed" | "limit";

const EXIT_CODES: Record<PrintStatus, number> = {
  done: EXIT_OK,
  invalid: EXIT_INVALID,
  failed: EXIT_FAILED,
  limit: EXIT_LIMIT,
};

/** What `--output json` prints: one object, whatever happened. */
export interface PrintResult {
  status: PrintStatus;
  /** The agent's final reply; empty unless status is "done". */
  answer: string;
  /** Why the answer stops before its end, when it does. */
  cutOff?: CutOff;
  error?: string;
  model: string;
  agent: "oneshot" | "planning";
  campaign?: string;
  session?: number;
  tools: { name: string; ms: number; failed: boolean }[];
  usage: UsageInfo;
}

/** A setup problem: worded for the person at the shell, exit code 1. */
class InvalidRequest extends Error {}

interface Target {
  agent: PrintResult["agent"];
  setup: AgentSetup;
  chatLog?: ChatLogStore;
  campaign?: Campaign;
  session?: Session;
}

export async function runPrint(request: PrintRequest, deps: PrintDeps): Promise<number> {
  const started = performance.now();
  const result: PrintResult = {
    status: "done",
    answer: "",
    model: resolveProvider(deps.settings).model,
    agent: request.campaign === undefined ? "oneshot" : "planning",
    tools: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  };

  const finish = (status: PrintStatus, error?: string): number => {
    result.status = status;
    if (error !== undefined) result.error = error;
    log("print.done", { agent: result.agent, status, ms: since(started), tools: result.tools.length });
    if (request.output === "json") deps.stdout(`${JSON.stringify(result, null, 2)}\n`);
    else if (error !== undefined) deps.stderr(`${error}\n`);
    else if (result.answer !== "") deps.stdout(result.answer.endsWith("\n") ? result.answer : `${result.answer}\n`);
    return EXIT_CODES[status];
  };

  // Slash commands act on a chat screen; sent as text they'd only confuse the
  // model. Only the typed argument counts: piped text may well start with "/".
  if (request.prompt !== null && SLASH_COMMAND.test(request.prompt.trimStart())) {
    return finish("invalid", "Slash commands aren't available with -p. Ask in words instead (\"save this plan\").");
  }
  const prompt = combinePrompt(request.prompt, request.piped ?? "");
  if (prompt === null) return finish("invalid", 'No prompt. Pass one (scribe -p "...") or pipe it in.');

  let provider: ChatProvider;
  let target: Target;
  const messages: ChatMessage[] = [];
  try {
    const configProblem = settingsProblem(deps.settings, deps.configStatus ?? "loaded") ?? deps.keyProblem;
    if (configProblem) throw new InvalidRequest(configProblem);
    if (!deps.provider && keyVarUnsetProblem(deps.settings.apiKeyEnv ?? "")) {
      throw new InvalidRequest(
        `The environment variable ${deps.settings.apiKeyEnv?.trim()} (your API key, per Settings) is not set. Export it and run again.`,
      );
    }
    provider = deps.provider ?? createProviderFromSettings(deps.settings);
    target = await resolveTarget(request, deps.settings, deps.workspace ?? nodeWorkspace(deps.settings));
    if (target.chatLog) messages.push(...(await target.chatLog.load()));
  } catch (error) {
    if (error instanceof InvalidRequest) return finish("invalid", error.message);
    return finish("failed", errorMessage(error));
  }
  if (target.campaign) result.campaign = target.campaign.name;
  if (target.session) result.session = target.session.number;
  messages.push({ role: "user", content: prompt });

  let toolStarted = 0;
  let status: PrintStatus = "done";
  let failure: string | undefined;
  try {
    const reasoningEffort = deps.settings.reasoningEffort;
    const run = await runAgent(
      {
        provider,
        systemPrompt: target.setup.systemPrompt,
        tools: target.setup.tools,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        // Mirrored like the chat screen, so a failed run still records how far it got.
        onMessage: (message) => {
          messages.push(message);
        },
        onTool: (name) => {
          toolStarted = performance.now();
          result.tools.push({ name, ms: 0, failed: false });
          if (deps.progress && request.output === "text") deps.stderr(`· ${toolLabel(name)}\n`);
        },
        onToolEnd: ({ failed }) => {
          const last = result.tools.at(-1);
          if (last) Object.assign(last, { ms: since(toolStarted), failed });
        },
        onUsage: (usage) => {
          result.usage.promptTokens += usage.promptTokens;
          result.usage.completionTokens += usage.completionTokens;
          result.usage.totalTokens += usage.totalTokens;
        },
      },
      messages.slice(),
    );
    result.answer = run.answer;
    if (run.cutOff) {
      result.cutOff = run.cutOff;
      if (request.output === "text") deps.stderr(`${cutOffNote(run.cutOff)}\n`);
    }
  } catch (error) {
    dropUnfinishedAssistant(messages);
    status = error instanceof AgentLimitError ? "limit" : "failed";
    failure = error instanceof AgentLimitError
      ? `Stopped: the agent made ${plural(error.maxIterations, "round")} of tool calls without finishing.`
      : errorMessage(error);
  }

  if (target.chatLog) {
    try {
      await target.chatLog.save(messages);
    } catch (error) {
      deps.stderr(`Couldn't save the session's chat log: ${errorMessage(error)}\n`);
    }
  }
  return finish(status, failure);
}

/**
 * Settings print mode won't run on. The app shows the first-run defaults or a
 * bad field on its Settings screen; here they'd only surface as a misleading
 * provider error (a 401 from a default provider the user never picked).
 */
function settingsProblem(settings: Settings, status: ConfigStatus): string | null {
  const config = abbreviateHome(defaultConfigPath());
  if (status === "created") {
    return `Scribe isn't set up yet. Run scribe and choose a provider in Settings (${config} now holds the defaults).`;
  }
  const url = baseUrlProblem(settings.baseUrl ?? "");
  if (!url) return null;
  // Quoted only when it can't hold a password or a key.
  const quoted = /[@?#]/.test(settings.baseUrl!) ? "" : `: "${settings.baseUrl}"`;
  return `${url}${quoted} (baseUrl in ${config}).`;
}

/** "/save", "/pdf now" — but not "/r/DnD says…". */
const SLASH_COMMAND = /^\/[a-z][a-z-]*(\s|$)/i;

/** How long piped input gets to start arriving when a prompt was also given. */
export const PIPED_WAIT_MS = 3000;

/**
 * Read piped input. With `firstChunkMs` set (a prompt argument was given), a
 * stdin that stays silent that long is taken to be an open pipe nobody will
 * write to — a parent process that never closes it — rather than waited on
 * forever. Without it (the pipe is the whole prompt), wait as long as it takes.
 */
export async function readPiped(
  stream: ReadableStream<Uint8Array>,
  firstChunkMs: number | null,
  warn: (text: string) => void,
): Promise<string> {
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    if (firstChunkMs !== null) timer = setTimeout(() => resolve("timeout"), firstChunkMs);
  });
  const first = await Promise.race([reader.read(), timeout]);
  clearTimeout(timer);
  if (first === "timeout") {
    void reader.cancel().catch(() => {});
    warn(`No piped input arrived within ${firstChunkMs! / 1000}s; going on without it. Redirect stdin from /dev/null to skip the wait.\n`);
    return "";
  }
  const decoder = new TextDecoder();
  let text = "";
  for (let chunk = first; !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value, { stream: true });
  return text + decoder.decode();
}

async function resolveTarget(request: PrintRequest, settings: Settings, workspace: Workspace): Promise<Target> {
  const names = makeNames(settings);
  if (request.campaign === undefined) {
    const activeOneshot: ActiveOneshot = { current: null };
    return {
      agent: "oneshot",
      setup: await oneshotSetup(workspace, settings, activeOneshot, { names, renderMarkdown: bunMarkdown }),
    };
  }

  const { campaigns } = workspace;
  const campaign = await findCampaign(campaigns, request.campaign);
  const session = await findSession(campaigns, campaign, request.session);
  return {
    agent: "planning",
    setup: await sessionSetup(workspace, settings, campaign, session, { names }),
    chatLog: sessionChatLog(workspace, campaign, session, names),
    campaign,
    session,
  };
}

/** By name, ignoring case — never a path. */
async function findCampaign(store: ScribeFs, name: string): Promise<Campaign> {
  const campaigns = await listCampaigns(store);
  const wanted = name.trim().toLowerCase();
  const found = campaigns.find((campaign) => campaign.name.trim().toLowerCase() === wanted);
  if (found) return found;
  if (campaigns.length === 0) throw new InvalidRequest(`There are no campaigns yet, so there is no "${name}".`);
  throw new InvalidRequest(
    `No campaign named "${name}". Campaigns: ${campaigns.map((campaign) => campaign.name).join(", ")}.`,
  );
}

/** The numbered session, or the newest one. */
async function findSession(campaigns: ScribeFs, campaign: Campaign, number: number | undefined): Promise<Session> {
  const sessions = await listSessions(campaigns, campaign);
  if (sessions.length === 0) {
    throw new InvalidRequest(`"${campaign.name}" has no sessions yet. Create one in Scribe first.`);
  }
  if (number === undefined) return sessions.at(-1)!;
  const found = sessions.find((session) => session.number === number);
  if (found) return found;
  throw new InvalidRequest(
    `"${campaign.name}" has no session ${number}. Sessions: ${sessions.map((session) => session.number).join(", ")}.`,
  );
}
