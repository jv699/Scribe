import { createCliRenderer, type KeyEvent } from "@opentui/core";
import { theme } from "./theme.ts";
import { makeCampaignDialog } from "./components/campaign-dialog.ts";
import { makeMainMenuScreen, type MainMenuView } from "./screens/main-menu.ts";
import { makeCampaignWorkspaceScreen, sessionChatTitle, type SessionChatHost } from "./screens/campaign-workspace.ts";
import { makeSettingsScreen } from "./screens/settings.ts";
import { makeBenchScreen } from "./screens/bench.ts";
import { makeChatScreen, type ChatEffort, type ChatLogStore } from "./screens/chat.ts";
import type { Screen } from "./screens/screen.ts";
import { loadSettings, saveReasoningEffort, saveSettings, type Settings } from "./store/settings.ts";
import { createCampaign, listCampaigns, loadCampaign, type Campaign } from "./store/campaigns.ts";
import { createProviderFromSettings, hostOf, listModelInfos, resolveProvider } from "./provider/openai.ts";
import { errorMessage } from "./format.ts";
import type { ChatProvider, ModelInfo } from "./provider/types.ts";
import { toolsFor } from "./agent/agents.ts";
import type { ActiveOneshot } from "./agent/tools/types.ts";
import { makeAskChannel } from "./agent/ask.ts";
import { makeNameService, type NameService } from "./names/index.ts";
import { namesInConversation } from "./agent/tools/generate-names.ts";
import { DEFAULT_NAMES_KEY_ENV } from "./names/behind-the-name.ts";
import { buildOneshotSystemPrompt, buildPlanningSystemPrompt } from "./agent/context.ts";
import type { Session } from "./store/sessions.ts";
import { loadChatLog, saveChatLog } from "./store/chat-log.ts";
import { indexSources } from "./store/sources.ts";
import { campaignCompletions, oneshotCompletions } from "./completions.ts";
import { oneshotCommands } from "./commands.ts";
import { cliExit, logsDir } from "./cli.ts";
import { configureLogging, log, logError, loggingEnabled, logLevelFrom } from "./log.ts";
import { VERSION } from "./version.ts";

// Answer --help/--version and refuse non-terminals before taking over the screen.
const exit = cliExit(Bun.argv.slice(2), process.stdout.isTTY === true && process.stdin.isTTY === true);
if (exit) {
  (exit.exitCode === 0 ? console.log : console.error)(exit.output);
  process.exit(exit.exitCode);
}

const logLevel = logLevelFrom(Bun.argv.slice(2), process.env);
const logFile = configureLogging({ level: logLevel, dir: logsDir() });
// Said now, while the terminal is still ours to print to.
if (logLevel !== "off" && !logFile) console.error(`Couldn't start the debug log in ${logsDir()}; continuing without it.`);

// Before the renderer takes the terminal, so a failure can be read.
let settings: Settings = await loadSettings().catch((error: unknown) => {
  console.error(`Scribe couldn't start: ${errorMessage(error)}`);
  process.exit(1);
});

const renderer = await createCliRenderer({
  // Chat requires a second Ctrl+C to quit; other screens quit immediately.
  exitOnCtrlC: false,
});
renderer.setBackgroundColor(theme.background);

renderer.setTerminalTitle("Scribe");

logStart();

/** What a bug report needs to know about this setup: names of key variables and whether they are set, never keys. */
function logStart(): void {
  if (!logFile) return;
  const isSet = (name: string | undefined): boolean => !!name && !!process.env[name];
  const namesKeyEnv = settings.namesApiKeyEnv ?? DEFAULT_NAMES_KEY_ENV;
  const provider = resolveProvider(settings);
  log("app.start", {
    version: VERSION,
    bun: Bun.version,
    platform: `${process.platform}-${process.arch}`,
    terminal: `${renderer.width}x${renderer.height}`,
    // Not the whole URL: its query or userinfo can hold a credential.
    host: hostOf(provider.baseUrl),
    model: provider.model,
    reasoningEffort: settings.reasoningEffort ?? null,
    apiKeyEnv: settings.apiKeyEnv ?? null,
    apiKeySet: isSet(settings.apiKeyEnv),
    namesKeyEnv,
    namesKeySet: isSet(namesKeyEnv),
    campaignsDir: settings.campaignsDir,
    oneshotsDir: settings.oneshotsDir,
    sourcesDir: settings.sourcesDir,
    benchDir: settings.benchDir,
  });
  // OpenTUI already catches these and keeps the app running, where they
  // vanish with the screen. Record them only: debugging must not change
  // what happens to an error, or it changes the bug being chased.
  const record = (kind: string) => (error: unknown) => {
    logError(kind, error, { stack: error instanceof Error ? error.stack : undefined });
  };
  process.on("uncaughtException", record("app.uncaught-error"));
  process.on("unhandledRejection", record("app.unhandled-rejection"));
}

// Warm the cache without letting indexing failures block startup.
void indexSources(settings.sourcesDir).catch((error: unknown) => logError("sources.index-failed", error));

let currentScreen: Screen | null = null;

function quitApp(): void {
  currentScreen?.dispose?.();
  renderer.destroy();
  log("app.quit");
  // Only if it is still running: a failed write switches logging off.
  if (logFile && loggingEnabled()) console.log(`Debug log: ${logFile}`);
  process.exit(0);
}

const onAppKeypress = (key: KeyEvent): void => {
  if (key.name !== "c" || !key.ctrl || key.shift || key.meta || key.option) return;

  // Keep Ctrl+C out of the focused textarea/dialog. A held key should not
  // count as the deliberate second press when the terminal can identify it.
  key.preventDefault();
  key.stopPropagation();
  if (key.eventType === "repeat" || key.repeated) return;

  if (currentScreen?.handleInterrupt?.(quitApp) === "handled") return;
  quitApp();
};
renderer.keyInput.on("keypress", onAppKeypress);

function showScreen(screen: Screen): void {
  if (currentScreen) {
    currentScreen.dispose?.();
    renderer.root.remove(currentScreen.node);
    currentScreen.node.destroyRecursively();
  }
  currentScreen = screen;
  renderer.root.add(screen.node);
  screen.focus?.();
}

let introPlayed = false;

/** Set by a failed navigation, shown once on the menu it falls back to. */
let pendingError: string | undefined;

// Report failures in the menu: console output is hidden behind the alt screen.
function navigate(fn: () => Promise<unknown>): void {
  void fn().catch((err: unknown) => {
    pendingError = `Navigation failed: ${errorMessage(err)}`;
    void showMainMenu();
  });
}

async function showMainMenu(initialView: MainMenuView = "root"): Promise<void> {
  const campaigns = await listCampaigns(settings.campaignsDir);
  const error = pendingError;
  pendingError = undefined;
  showScreen(
    makeMainMenuScreen(renderer, {
      campaigns,
      initialView,
      error,
      playIntro: !introPlayed,
      onCreateCampaign: () => campaignDialog.open(),
      onSelectCampaign: (campaign) => navigate(() => showCampaignWorkspace(campaign)),
      onSettings: () => navigate(showSettingsScreen),
      onOneshotPlanner: () => navigate(showOneshotPlanner),
      onBench: () => navigate(showBench),
      onQuit: quitApp,
    }),
  );
  introPlayed = true;
}

async function showSettingsScreen(): Promise<void> {
  showScreen(
    await makeSettingsScreen(renderer, {
      settings,
      onSaved: async (next) => {
        await saveSettings(next);
        settings = next;
      },
      onBack: () => navigate(showMainMenu),
    }),
  );
}

/** Failed or unsupported metadata lookups leave the header showing the model ID. */
async function fetchModelInfo(model: string): Promise<ModelInfo | undefined> {
  try {
    const infos = await listModelInfos(resolveProvider(settings));
    return infos.find((info) => info.id === model);
  } catch {
    return undefined;
  }
}

/** App-wide, like the model: /effort in any chat changes it for all of them. */
const reasoningEffort: ChatEffort = {
  get: () => settings.reasoningEffort,
  set: async (effort) => {
    const change = { from: settings.reasoningEffort ?? null, to: effort ?? null };
    try {
      // Only this key is written: the rest of the file stays as it is on disk.
      await saveReasoningEffort(effort);
    } catch (error) {
      logError("settings.effort-failed", error, change);
      throw error;
    }
    log("settings.effort", change);
    const next: Settings = { ...settings };
    if (effort) next.reasoningEffort = effort;
    else delete next.reasoningEffort;
    settings = next;
  },
};

function makeChatOptions(): {
  provider: ChatProvider;
  model: string;
  modelInfo: Promise<ModelInfo | undefined>;
  effort: ChatEffort;
} {
  const { model } = resolveProvider(settings);
  return {
    provider: createProviderFromSettings(settings),
    model,
    modelInfo: fetchModelInfo(model),
    effort: reasoningEffort,
  };
}

/** A chat's name source: Behind the Name when its key variable is set, the offline generator otherwise. */
function makeNames(): NameService {
  return makeNameService({ apiKeyEnv: settings.namesApiKeyEnv ?? DEFAULT_NAMES_KEY_ENV });
}

async function showOneshotPlanner(): Promise<void> {
  const ask = makeAskChannel();
  const activeOneshot: ActiveOneshot = { current: null };
  const screen = await makeChatScreen(renderer, {
    ...makeChatOptions(),
    title: "Drafting Table",
    emptyHint:
      "Plan a one-shot or brainstorm an idea: describe what you have in mind and Scribe will help shape it.\n\n" +
      "Type / for commands (/save keeps the plan, /map draws it) and @ to bring in a saved one-shot or a source.",
    systemPrompt: await buildOneshotSystemPrompt(settings),
    tools: toolsFor("oneshot", {
      oneshotsDir: settings.oneshotsDir,
      activeOneshot,
      sourcesDir: settings.sourcesDir,
      ask,
      names: makeNames(),
    }),
    ask,
    completions: oneshotCompletions(settings.oneshotsDir, settings.sourcesDir),
    commands: oneshotCommands(settings.oneshotsDir, activeOneshot),
    onBack: () => navigate(showMainMenu),
  });
  activeOneshot.onRead = (oneshot) => screen.setTitle(`Drafting Table • ${oneshot.displayName}`);
  showScreen(screen);
}

async function showBench(): Promise<void> {
  showScreen(await makeBenchScreen(renderer, { settings, onBack: () => navigate(showMainMenu) }));
}

async function showCampaignWorkspace(campaign: Campaign): Promise<void> {
  // Re-read from disk so external edits (and our own changes) are reflected.
  const fresh = (await loadCampaign(campaign.dir)) ?? campaign;
  showScreen(
    await makeCampaignWorkspaceScreen(renderer, {
      campaign: fresh,
      onBack: () => navigate(() => showMainMenu("campaigns")),
      makeSessionChat: (session, host) => makeCampaignSessionChat(fresh, session, host),
    }),
  );
}

async function makeCampaignSessionChat(
  campaign: Campaign,
  session: Session,
  host: SessionChatHost,
): Promise<Awaited<ReturnType<typeof makeChatScreen>>> {
  const ask = makeAskChannel();
  // Made once per chat, outside loadTurnContext, so it remembers names across turns.
  const names = makeNames();
  return makeChatScreen(renderer, {
    ...makeChatOptions(),
    title: sessionChatTitle(session),
    emptyHint:
      "Plan this session with Scribe: describe what you want to happen and it will draft the notes.\n\n" +
      "Type @ to bring in a past session, the story so far, or a source, and / for commands.",
    loadTurnContext: async () => {
      const fresh = (await loadCampaign(campaign.dir)) ?? campaign;
      return {
        systemPrompt: await buildPlanningSystemPrompt(fresh, session, settings),
        tools: toolsFor("planning", {
          campaign: fresh,
          session,
          ask,
          sourcesDir: settings.sourcesDir,
          defaultSystem: fresh.system,
          names,
        }),
      };
    },
    chatLog: makeChatLog(campaign, session, names),
    ask,
    completions: campaignCompletions(campaign, settings.sourcesDir),
    isInputActive: host.isInputActive,
    onInputFocus: host.onInputFocus,
    onStateChange: host.onStateChange,
    onBack: host.onBack,
  });
}

function makeChatLog(campaign: Campaign, session: Session, names: NameService): ChatLogStore {
  return {
    load: async () => {
      const messages = await loadChatLog(campaign.dir, session.number, "plan");
      // A resumed chat still shouldn't offer names it already offered.
      names.exclude(namesInConversation(messages));
      return messages;
    },
    save: (messages) => saveChatLog(campaign.dir, session.number, "plan", messages),
  };
}

const campaignDialog = makeCampaignDialog(renderer, {
  onSubmit: (input) => {
    navigate(async () => {
      const campaign = await createCampaign(settings.campaignsDir, input);
      await showCampaignWorkspace(campaign);
    });
  },
  onCancel: () => currentScreen?.focus?.(),
});
renderer.root.add(campaignDialog.layer);

await showMainMenu();
