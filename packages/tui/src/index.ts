import { createCliRenderer, type KeyEvent } from "@opentui/core";
import { theme } from "./theme.ts";
import { makeCampaignDialog } from "./components/campaign-dialog.ts";
import { makeMainMenuScreen, type MainMenuView } from "./screens/main-menu.ts";
import { makeCampaignWorkspaceScreen, sessionChatTitle, type SessionChatHost } from "./screens/campaign-workspace.ts";
import { makeSessionChats } from "./screens/session-chats.ts";
import { makeSettingsScreen } from "./screens/settings.ts";
import { makeBenchScreen } from "./screens/bench.ts";
import { makeChatScreen } from "./screens/chat.ts";
import type { ChatEffort, ChatModel } from "@scribe/core/chat/controller.ts";
import type { Screen } from "./screens/screen.ts";
import { showsThinking, withThinking, type Settings } from "@scribe/core/store/settings.ts";
import { loadSettingsWithStatus, saveReasoningEffort, saveSettings, saveThinking } from "./platform/settings-file.ts";
import { createCampaign, listCampaigns, loadCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import { apiKeyFrom, createProviderFromSettings, hostOf, listModelInfos, resolveProvider } from "@scribe/core/provider/openai.ts";
import { errorMessage } from "@scribe/core/format.ts";
import type { ModelInfo, ReasoningEffort } from "@scribe/core/provider/types.ts";
import { setActivePlan } from "@scribe/core/agent/tools/shared.ts";
import type { ActiveOneshot } from "@scribe/core/agent/tools/types.ts";
import { makeAskChannel } from "@scribe/core/agent/ask.ts";
import { DEFAULT_NAMES_KEY_ENV } from "@scribe/core/names/behind-the-name.ts";
import type { Session } from "@scribe/core/store/sessions.ts";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import { indexSources } from "@scribe/core/store/sources.ts";
import { campaignCompletions, oneshotCompletions } from "@scribe/core/completions.ts";
import { oneshotCommands, thinkingCommand, type ChatThinkingMode, type ThinkingSetting } from "@scribe/core/commands.ts";
import { logsDir, parseCli } from "./cli.ts";
import { EXIT_FAILED, PIPED_WAIT_MS, readPiped, runPrint } from "./headless.ts";
import { makeNames, oneshotSetup, sessionChatLog, sessionSetup } from "@scribe/core/chat-setup.ts";
import { configureLogging, errorFields, log, loggingEnabled, logLevelFrom, stackFrames } from "./log.ts";
import { VERSION } from "./version.ts";
import { bunMarkdown, installNodePlatform } from "./platform/index.ts";
import { nodeWorkspace } from "./platform/node-workspace.ts";

// Core reads keys and logs only through what the host installs.
installNodePlatform();

// Answer --help/--version and refuse non-terminals before taking over the screen.
const cli = parseCli(Bun.argv.slice(2), process.stdout.isTTY === true && process.stdin.isTTY === true);
if (cli.kind === "exit") {
  (cli.exitCode === 0 ? console.log : console.error)(cli.output);
  process.exit(cli.exitCode);
}

const logLevel = logLevelFrom(Bun.argv.slice(2), process.env);
const logFile = configureLogging({ level: logLevel, dir: logsDir() });
// Said now, while the terminal is still ours to print to.
if (logLevel !== "off" && !logFile) console.error(`Couldn't start the debug log in ${logsDir()}; continuing without it.`);

// Before the renderer takes the terminal, so a failure can be read.
const loaded = await loadSettingsWithStatus().catch((error: unknown) => {
  console.error(`Scribe couldn't start: ${errorMessage(error)}`);
  process.exit(1);
});
let settings: Settings = loaded.settings;
/** What the config file holds, as far as this run knows: `settings`, less a /thinking whose save failed. */
let savedSettings: Settings = settings;

// Print mode never starts the renderer: one turn, printed, then exit.
if (cli.kind === "print") {
  // No OpenTUI here to catch these, so a stray error must end the run rather than leave it hanging.
  const fatal = (kind: string) => (error: unknown) => {
    log(kind, { ...errorFields(error), at: stackFrames(error) });
    console.error(`Scribe stopped: ${errorMessage(error)}`);
    process.exit(EXIT_FAILED);
  };
  process.on("uncaughtException", fatal("app.uncaught-error"));
  process.on("unhandledRejection", fatal("app.unhandled-rejection"));
  logStart(null);
  // Only names are at stake, so the run goes on; the provider's problem stops it (`keyProblem`).
  if (loaded.keyProblems.namesApiKeyEnv) console.error(loaded.keyProblems.namesApiKeyEnv);
  const piped = process.stdin.isTTY
    ? ""
    : await readPiped(Bun.stdin.stream(), cli.prompt === null ? null : PIPED_WAIT_MS, (text) =>
        process.stderr.write(text),
      );
  let output: Promise<unknown> = Promise.resolve();
  const code = await runPrint(
    {
      prompt: cli.prompt,
      piped,
      output: cli.output,
      ...(cli.campaign !== undefined ? { campaign: cli.campaign } : {}),
      ...(cli.session !== undefined ? { session: cli.session } : {}),
    },
    {
      settings,
      configStatus: loaded.status,
      keyProblem: loaded.keyProblems.apiKeyEnv,
      // Writes keep their order, so the last one's callback means all of them are out.
      stdout: (text) => void (output = new Promise((resolve) => process.stdout.write(text, () => resolve(undefined)))),
      stderr: (text) => process.stderr.write(text),
      progress: process.stderr.isTTY === true,
    },
  );
  // process.exit drops whatever a pipe hasn't taken yet (a big answer into a
  // slow reader came out cut at 8 KiB), so wait for the last write to finish.
  await output;
  process.exit(code);
}

const renderer = await createCliRenderer({
  // Chat requires a second Ctrl+C to quit; other screens quit immediately.
  exitOnCtrlC: false,
});
renderer.setBackgroundColor(theme.background);

renderer.setTerminalTitle("Scribe");

logStart(`${renderer.width}x${renderer.height}`);

/** What a bug report needs to know about this setup: which key variables are set, never keys. */
function logStart(terminal: string | null): void {
  if (!logFile) return;
  const isSet = (name: string | undefined): boolean => !!apiKeyFrom(name);
  // A setting that names nothing may be a key pasted there by mistake, of a kind
  // `keyVarProblem` can't tell from a name, so only a variable that is set is named.
  const nameOf = (name: string | undefined): string | null => (!name ? null : isSet(name) ? name : "(names no set variable)");
  const provider = resolveProvider(settings);
  log("app.start", {
    version: VERSION,
    bun: Bun.version,
    platform: `${process.platform}-${process.arch}`,
    mode: terminal === null ? "print" : "ui",
    terminal,
    // Not the whole URL: its query or userinfo can hold a credential.
    host: hostOf(provider.baseUrl),
    model: provider.model,
    reasoningEffort: settings.reasoningEffort ?? null,
    apiKeyEnv: nameOf(settings.apiKeyEnv),
    apiKeySet: isSet(settings.apiKeyEnv),
    namesKeyEnv: nameOf(settings.namesApiKeyEnv),
    namesKeySet: isSet(settings.namesApiKeyEnv ?? DEFAULT_NAMES_KEY_ENV),
    campaignsDir: settings.campaignsDir,
    oneshotsDir: settings.oneshotsDir,
    sourcesDir: settings.sourcesDir,
    benchDir: settings.benchDir,
  });
  // Print mode has handlers of its own that end the run.
  if (terminal === null) return;
  // OpenTUI already catches these and keeps the app running, where they
  // vanish with the screen. Record them only: debugging must not change
  // what happens to an error, or it changes the bug being chased.
  const record = (kind: string) => (error: unknown) => {
    log(kind, { ...errorFields(error), at: stackFrames(error) });
  };
  process.on("uncaughtException", record("app.uncaught-error"));
  process.on("unhandledRejection", record("app.unhandled-rejection"));
}

// Warm the cache without letting indexing failures block startup.
void indexSources(workspace().sources).catch((error: unknown) => log("sources.index-failed", errorFields(error)));

let currentScreen: Screen | null = null;

/** Session chats, which can work on while another screen shows. */
const sessionChats = makeSessionChats(renderer);

/** How long quitting waits for a chat's last save. */
const QUIT_SAVE_MS = 2000;

async function quitApp(): Promise<void> {
  // Let the caller finish: a dialog that asked first still has itself to close.
  await Promise.resolve();
  // The screen first: it leaves its chat, which is then closed with the ones left before it.
  const saved = Promise.all([currentScreen?.dispose?.(), sessionChats.dispose()]);
  renderer.destroy();
  // The process takes a save still on its way with it.
  await Promise.race([saved, new Promise((resolve) => setTimeout(resolve, QUIT_SAVE_MS))]);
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

/** Shown once, on the next menu: a failed navigation falls back to it, and a bad key setting is raised at startup. */
let pendingError: string | undefined = loaded.keyProblems.apiKeyEnv ?? loaded.keyProblems.namesApiKeyEnv;

// Report failures in the menu: console output is hidden behind the alt screen.
function navigate(fn: () => Promise<unknown>): void {
  void fn().catch((err: unknown) => {
    pendingError = `Navigation failed: ${errorMessage(err)}`;
    void showMainMenu();
  });
}

async function showMainMenu(initialView: MainMenuView = "root"): Promise<void> {
  const campaigns = await listCampaigns(workspace().campaigns);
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

/** The stores for the folders the settings name now: Settings can change them. */
function workspace(): ReturnType<typeof nodeWorkspace> {
  return nodeWorkspace(settings);
}

async function showSettingsScreen(): Promise<void> {
  showScreen(
    await makeSettingsScreen(renderer, {
      settings,
      onSaved: async (next) => {
        await saveSettings(next, savedSettings);
        settings = savedSettings = next;
        for (const chat of sessionChats.all()) chat.setModel(makeChatModel());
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

function withEffort(from: Settings, effort: ReasoningEffort | undefined): Settings {
  const { reasoningEffort: _before, ...rest } = from;
  return effort ? { ...rest, reasoningEffort: effort } : rest;
}

/** App-wide, like the model: /effort in any chat changes it for all of them. */
const reasoningEffort: ChatEffort = {
  get: () => settings.reasoningEffort,
  set: async (effort) => {
    const change = { from: settings.reasoningEffort ?? null, to: effort ?? null };
    try {
      // Only this key is written: the rest of the file stays as it is on disk.
      await saveReasoningEffort(effort, savedSettings);
    } catch (error) {
      log("settings.effort-failed", { ...change, ...errorFields(error) });
      throw error;
    }
    log("settings.effort", change);
    settings = withEffort(settings, effort);
    savedSettings = withEffort(savedSettings, effort);
  },
};

/** The model Settings name now. */
function makeChatModel(): ChatModel {
  const { model } = resolveProvider(settings);
  return { provider: createProviderFromSettings(settings), model, modelInfo: fetchModelInfo(model) };
}

/**
 * A mode's "show thinking" setting for /thinking: changed here at once (so it
 * holds for the rest of the run even if the save fails), then only its key is
 * written, like /effort's.
 */
function thinkingSetting(mode: ChatThinkingMode): ThinkingSetting {
  return {
    mode,
    get: () => showsThinking(settings, mode),
    set: async (show) => {
      settings = withThinking(settings, mode, show);
      try {
        await saveThinking(mode, show, savedSettings);
      } catch (error) {
        log("settings.thinking-failed", { mode, show, ...errorFields(error) });
        throw error;
      }
      savedSettings = withThinking(savedSettings, mode, show);
      log("settings.thinking", { mode, show });
    },
  };
}

const DRAFTING_TABLE = "Drafting Table";

async function showOneshotPlanner(): Promise<void> {
  const ask = makeAskChannel();
  const activeOneshot: ActiveOneshot = { current: null };
  const work = workspace();
  const screen = await makeChatScreen(renderer, {
    ...makeChatModel(),
    effort: reasoningEffort,
    title: DRAFTING_TABLE,
    showThinking: showsThinking(settings, "oneshot"),
    emptyHint:
      "Plan a one-shot or brainstorm an idea: describe what you have in mind and Scribe will help shape it.\n\n" +
      "Type / for commands (/save keeps the plan, /map draws it) and @ to bring in a saved one-shot or a source.",
    ...(await oneshotSetup(work, settings, activeOneshot, { ask, names: makeNames(settings), renderMarkdown: bunMarkdown })),
    ask,
    completions: oneshotCompletions(work),
    commands: [
      ...oneshotCommands(work, activeOneshot, bunMarkdown),
      thinkingCommand(thinkingSetting("oneshot")),
    ],
    onClear: () => setActivePlan(activeOneshot, null),
    onBack: () => navigate(showMainMenu),
  });
  activeOneshot.onChange = (oneshot) => screen.setTitle(oneshot ? `${DRAFTING_TABLE} • ${oneshot.displayName}` : DRAFTING_TABLE);
  showScreen(screen);
}

async function showBench(): Promise<void> {
  showScreen(await makeBenchScreen(renderer, { settings, workspace: workspace(), onBack: () => navigate(showMainMenu) }));
}

async function showCampaignWorkspace(campaign: Campaign): Promise<void> {
  const work = workspace();
  const { campaigns } = work;
  // Re-read from disk so external edits (and our own changes) are reflected.
  const fresh = (await loadCampaign(campaigns, campaign.dir)) ?? campaign;
  showScreen(
    await makeCampaignWorkspaceScreen(renderer, {
      campaign: fresh,
      campaigns,
      onBack: () => navigate(() => showMainMenu("campaigns")),
      sessionChats,
      makeSessionChat: (session, host) => makeCampaignSessionChat(work, fresh, session, host),
    }),
  );
}

async function makeCampaignSessionChat(
  work: Workspace,
  campaign: Campaign,
  session: Session,
  host: SessionChatHost,
): Promise<Awaited<ReturnType<typeof makeChatScreen>>> {
  const ask = makeAskChannel();
  // Made once per chat, outside loadTurnContext, so it remembers names across turns.
  const names = makeNames(settings);
  return makeChatScreen(renderer, {
    ...makeChatModel(),
    effort: reasoningEffort,
    title: sessionChatTitle(session),
    showThinking: showsThinking(settings, "campaign"),
    emptyHint:
      "Plan this session with Scribe: describe what you want to happen and it will draft the notes.\n\n" +
      "Type @ to bring in a past session, the story so far, or a source, and / for commands.",
    loadTurnContext: () => sessionSetup(work, settings, campaign, session, { ask, names }),
    chatLog: sessionChatLog(work, campaign, session, names),
    ask,
    completions: campaignCompletions(work, campaign),
    commands: [thinkingCommand(thinkingSetting("campaign"))],
    isInputActive: host.isInputActive,
    onInputFocus: host.onInputFocus,
    onStateChange: host.onStateChange,
    onBack: host.onBack,
  });
}

const campaignDialog = makeCampaignDialog(renderer, {
  onSubmit: async (input) => {
    const campaign = await createCampaign(workspace().campaigns, input);
    // It exists now, so failing to open it is the menu's to say, not a reason to fill the form in again.
    navigate(() => showCampaignWorkspace(campaign));
  },
  onCancel: () => currentScreen?.focus?.(),
});
renderer.root.add(campaignDialog.layer);

await showMainMenu();
