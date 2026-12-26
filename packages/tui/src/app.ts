/**
 * The terminal app once its settings are loaded and the terminal is its own:
 * which screen shows, what connects the screens to the stores and the
 * settings, and how it all ends. `index.ts` starts it, and so do the tests.
 */
import type { CliRenderer, KeyEvent, Renderable } from "@opentui/core";
import { join } from "node:path";
import { makeAskChannel } from "@scribe/core/agent/ask.ts";
import { setActivePlan } from "@scribe/core/agent/tools/shared.ts";
import type { ActiveOneshot } from "@scribe/core/agent/tools/types.ts";
import { makeNames, oneshotSetup, sessionChatLog, sessionSetup } from "@scribe/core/chat-setup.ts";
import type { ChatEffort, ChatModel } from "@scribe/core/chat/controller.ts";
import { UnsentText } from "@scribe/core/chat/unsent.ts";
import { oneshotCommands, thinkingCommand, type ChatThinkingMode, type ThinkingSetting } from "@scribe/core/commands.ts";
import { campaignCompletions, oneshotCompletions } from "@scribe/core/completions.ts";
import { errorMessage, plural } from "@scribe/core/format.ts";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import { modelInfoFor } from "@scribe/core/provider/model-info.ts";
import { createProvider, resolveProvider } from "@scribe/core/provider/openai.ts";
import type { ReasoningEffort } from "@scribe/core/provider/types.ts";
import { createCampaign, listCampaigns, loadCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import type { Session } from "@scribe/core/store/sessions.ts";
import { showsThinking, withThinking, type Settings } from "@scribe/core/store/settings.ts";
import { indexSources } from "@scribe/core/store/sources.ts";
import { makeCampaignDialog } from "./components/campaign-dialog.ts";
import { makeQuitGuard } from "./components/confirm-dialog.ts";
import { errorFields, log } from "./log.ts";
import { bunMarkdown } from "./platform/index.ts";
import { nodeWorkspace } from "./platform/node-workspace.ts";
import { defaultConfigDir, folderProblem, saveReasoningEffort, saveSettings, saveThinking, type LoadedSettings, type TerminalSettings } from "./platform/settings-file.ts";
import { makeBenchScreen } from "./screens/bench.ts";
import { makeCampaignWorkspaceScreen, sessionChatTitle, type SessionChatHost } from "./screens/campaign-workspace.ts";
import { makeChatScreen, type ChatScreen } from "./screens/chat.ts";
import { makeMainMenuScreen, type MainMenuView } from "./screens/main-menu.ts";
import type { Screen } from "./screens/screen.ts";
import { makeSessionChats } from "./screens/session-chats.ts";
import { makeSettingsScreen } from "./screens/settings.ts";

/** How long quitting waits for a chat's last save. */
const QUIT_SAVE_MS = 2000;

const DRAFTING_TABLE = "Drafting Table";

export interface AppOptions {
  loaded: LoadedSettings;
  /** The screen is gone and the last saves are done: end the process. */
  onExit: () => void;
  /** The folder of `config.json` and the instruction files. */
  configDir?: string;
  /** Defaults to true; the tests skip it. */
  playIntro?: boolean;
  /** What a chat runs on under these settings; injectable for tests. */
  chatModel?: (settings: Settings) => ChatModel;
}

export interface App {
  /** What shows now. */
  readonly screen: Screen | null;
  /** Put `screen` in place of what shows. */
  show(screen: Screen): void;
  /** These resolve once the screen shows, or a later navigation has taken over. */
  showMenu(view?: MainMenuView): Promise<void>;
  openCampaign(campaign: Campaign): Promise<void>;
  quit(): Promise<void>;
}

/** The provider and model Settings name. */
function defaultChatModel(settings: Settings): ChatModel {
  return {
    provider: createProvider(settings),
    model: resolveProvider(settings).model,
    modelInfo: modelInfoFor(settings),
  };
}

function withEffort(from: TerminalSettings, effort: ReasoningEffort | undefined): TerminalSettings {
  const { reasoningEffort: _before, ...rest } = from;
  return effort ? { ...rest, reasoningEffort: effort } : rest;
}

export async function startApp(renderer: CliRenderer, options: AppOptions): Promise<App> {
  const { loaded, configDir = defaultConfigDir(), chatModel = defaultChatModel } = options;
  const configPath = join(configDir, "config.json");
  let settings: TerminalSettings = loaded.settings;
  /** What the config file holds, as far as this run knows: `settings`, less a /thinking whose save failed. */
  let savedSettings: TerminalSettings = settings;

  /** The stores for the folders the settings name now: Settings can change them. */
  const workspace = (): ReturnType<typeof nodeWorkspace> => nodeWorkspace(settings, configDir);

  // Warm the cache without letting indexing failures block startup.
  void indexSources(workspace().sources).catch((error: unknown) => log("sources.index-failed", errorFields(error)));

  let current: Screen | null = null;

  /** Session chats, which can work on while another screen shows. */
  const sessionChats = makeSessionChats(renderer);
  /** Prompts typed and not sent in chats that have closed, until they open again. */
  const unsent = new UnsentText();

  function discard(screen: Screen): void {
    screen.dispose?.();
    screen.node.destroyRecursively();
  }

  function show(screen: Screen): void {
    if (current) {
      renderer.root.remove(current.node);
      discard(current);
    }
    current = screen;
    renderer.root.add(screen.node);
    screen.focus?.();
  }

  let navigations = 0;

  /**
   * Show the screen `make` makes, unless something else was asked for while it
   * loaded: the last request wins, not the last to finish. A failure is
   * reported in the menu, since console output is hidden behind the screen.
   */
  async function navigate(make: () => Promise<Screen>): Promise<void> {
    const mine = ++navigations;
    let screen: Screen;
    try {
      screen = await make();
    } catch (error) {
      log("app.navigation-failed", errorFields(error));
      if (mine === navigations) await showMenu("root", `Navigation failed: ${errorMessage(error)}`);
      return;
    }
    if (mine === navigations) {
      show(screen);
      return;
    }
    discard(screen);
    // Some screens take the focus as they are made.
    if (!renderer.isDestroyed && !renderer.currentFocusedRenderable) current?.focus?.();
  }

  async function quit(): Promise<void> {
    // Let the caller finish: a dialog that asked first still has itself to close.
    await Promise.resolve();
    // Nothing still loading may show any more.
    navigations++;
    // The screen first: it leaves its chat, which is then closed with the ones left before it.
    const saved = Promise.all([current?.dispose?.(), sessionChats.dispose()]);
    renderer.destroy();
    // The process takes a save still on its way with it.
    await Promise.race([saved, new Promise((resolve) => setTimeout(resolve, QUIT_SAVE_MS))]);
    options.onExit();
  }

  /** What had the keyboard when the question below came up. */
  let quitReturnTo: Renderable | null = null;
  let askingToQuit = false;
  /**
   * A chat out of sight says nothing when quitting stops it, so the app asks.
   * The one in use shows its reply, and has its own double press.
   */
  const guardQuit = makeQuitGuard(renderer, {
    isDirty: () => sessionChats.working().some(({ inUse }) => !inUse),
    question: () => ({
      title: "Quit before Scribe has finished?",
      body: `Scribe is still at work in ${plural(sessionChats.working().length, "session")}, and will be stopped. What it has done so far is kept.`,
      confirmLabel: "Stop and quit",
    }),
    onOpen: () => {
      askingToQuit = true;
      quitReturnTo = renderer.currentFocusedRenderable;
    },
    onClose: () => {
      askingToQuit = false;
      // A question from Scribe may have taken the keyboard meanwhile.
      if (renderer.currentFocusedRenderable) return;
      if (quitReturnTo && !quitReturnTo.isDestroyed) quitReturnTo.focus();
      else current?.focus?.();
    },
  });

  /** Quit, once whatever would be lost out of sight has been agreed to. */
  async function requestQuit(): Promise<void> {
    // A screen's own question still has itself to close, and hands back the focus as it does.
    await Promise.resolve();
    if (guardQuit(() => void quit()) === "quit") await quit();
  }

  renderer.keyInput.on("keypress", (key: KeyEvent): void => {
    if (key.name !== "c" || !key.ctrl || key.shift || key.meta || key.option) return;

    // Keep Ctrl+C out of the focused textarea/dialog. A held key should not
    // count as the deliberate second press when the terminal can identify it.
    key.preventDefault();
    key.stopPropagation();
    if (key.eventType === "repeat" || key.repeated) return;

    if (!askingToQuit && current?.handleInterrupt?.(() => void requestQuit()) === "handled") return;
    void requestQuit();
  });

  let playIntro = options.playIntro ?? true;

  async function makeMenu(initialView: MainMenuView, error?: string): Promise<Screen> {
    const { campaigns: store } = workspace();
    let campaigns: Campaign[] = [];
    // Checked first: a folder that isn't there lists as empty, and "No campaigns yet"
    // is no thing to say about a drive that is unplugged.
    let unreadable = await folderProblem(settings.campaignsDir);
    try {
      if (!unreadable) campaigns = await listCampaigns(store);
    } catch (listError) {
      // The menu still has to show: Settings, where the folder can be changed, is behind it.
      log("campaigns.list-failed", errorFields(listError));
      unreadable = `Couldn't read your campaigns folder, ${store.describe("")} (${errorMessage(listError)}).`;
    }
    if (unreadable) unreadable += " You can choose another in Settings.";
    const intro = playIntro;
    playIntro = false;
    return makeMainMenuScreen(renderer, {
      campaigns,
      initialView,
      error: [error, unreadable].filter(Boolean).join("\n") || undefined,
      playIntro: intro,
      onCreateCampaign: () => campaignDialog.open(),
      onSelectCampaign: (campaign) => void openCampaign(campaign),
      onSettings: () => void navigate(makeSettings),
      onOneshotPlanner: () => void navigate(makeOneshotPlanner),
      onBench: () =>
        void navigate(() => makeBenchScreen(renderer, { settings, workspace: workspace(), onBack: () => void showMenu() })),
      onQuit: () => void requestQuit(),
    });
  }

  function showMenu(view: MainMenuView = "root", error?: string): Promise<void> {
    return navigate(() => makeMenu(view, error));
  }

  function makeSettings(): Promise<Screen> {
    return makeSettingsScreen(renderer, {
      settings,
      onSaved: async (next) => {
        await saveSettings(next, savedSettings, configPath);
        settings = savedSettings = next;
        for (const chat of sessionChats.all()) chat.setModel(chatModel(settings));
      },
      onBack: () => void showMenu(),
    });
  }

  /** App-wide, like the model: /effort in any chat changes it for all of them. */
  const reasoningEffort: ChatEffort = {
    get: () => settings.reasoningEffort,
    set: async (effort) => {
      const change = { from: settings.reasoningEffort ?? null, to: effort ?? null };
      try {
        // Only this key is written: the rest of the file stays as it is on disk.
        await saveReasoningEffort(effort, savedSettings, configPath);
      } catch (error) {
        log("settings.effort-failed", { ...change, ...errorFields(error) });
        throw error;
      }
      log("settings.effort", change);
      settings = withEffort(settings, effort);
      savedSettings = withEffort(savedSettings, effort);
    },
  };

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
          await saveThinking(mode, show, savedSettings, configPath);
        } catch (error) {
          log("settings.thinking-failed", { mode, show, ...errorFields(error) });
          throw error;
        }
        savedSettings = withThinking(savedSettings, mode, show);
        log("settings.thinking", { mode, show });
      },
    };
  }

  async function makeOneshotPlanner(): Promise<Screen> {
    const ask = makeAskChannel();
    const activeOneshot: ActiveOneshot = { current: null };
    const work = workspace();
    // Made once per chat, outside loadTurnContext, so it remembers names across turns.
    const names = makeNames(settings);
    const screen = await makeChatScreen(renderer, {
      ...chatModel(settings),
      effort: reasoningEffort,
      title: DRAFTING_TABLE,
      showThinking: showsThinking(settings, "oneshot"),
      emptyHint:
        "Plan a one-shot or brainstorm an idea: describe what you have in mind and Scribe will help shape it.\n\n" +
        "Type / for commands (/save keeps the plan, /map draws it) and @ to bring in a saved one-shot or a source.",
      loadTurnContext: () => oneshotSetup(work, settings, activeOneshot, { ask, names, renderMarkdown: bunMarkdown }),
      ask,
      completions: oneshotCompletions(work),
      commands: [
        ...oneshotCommands(work, activeOneshot, bunMarkdown),
        thinkingCommand(thinkingSetting("oneshot")),
      ],
      onClear: () => setActivePlan(activeOneshot, null),
      unsent: unsent.of(DRAFTING_TABLE),
      onBack: () => void showMenu(),
    });
    activeOneshot.onChange = (oneshot) => screen.setTitle(oneshot ? `${DRAFTING_TABLE} • ${oneshot.displayName}` : DRAFTING_TABLE);
    return screen;
  }

  function openCampaign(campaign: Campaign): Promise<void> {
    return navigate(async () => {
      const work = workspace();
      const { campaigns } = work;
      // Re-read from disk so external edits (and our own changes) are reflected.
      const fresh = (await loadCampaign(campaigns, campaign.dir)) ?? campaign;
      return makeCampaignWorkspaceScreen(renderer, {
        campaign: fresh,
        campaigns,
        onBack: () => void showMenu("campaigns"),
        sessionChats,
        makeSessionChat: (session, host) => makeCampaignSessionChat(work, fresh, session, host),
      });
    });
  }

  async function makeCampaignSessionChat(
    work: Workspace,
    campaign: Campaign,
    session: Session,
    host: SessionChatHost,
  ): Promise<ChatScreen> {
    const ask = makeAskChannel();
    // Made once per chat, outside loadTurnContext, so it remembers names across turns.
    const names = makeNames(settings);
    return makeChatScreen(renderer, {
      ...chatModel(settings),
      effort: reasoningEffort,
      title: sessionChatTitle(session),
      showThinking: showsThinking(settings, "campaign"),
      emptyHint:
        "Plan this session with Scribe: describe what you want to happen and it will draft the notes.\n\n" +
        "Type @ to bring in a past session, the story so far, or a source, and / for commands.",
      loadTurnContext: () => sessionSetup(work, settings, campaign, session, { ask, names }),
      chatLog: sessionChatLog(work, campaign, session, names),
      unsent: unsent.of(work.campaigns.describe(session.path)),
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
      void openCampaign(campaign);
    },
    onCancel: () => current?.focus?.(),
  });
  renderer.root.add(campaignDialog.layer);

  // What is wrong with the settings is raised at once. The menu itself speaks for the campaigns folder.
  const { keyProblems, folderProblems } = loaded;
  const problems = [keyProblems.apiKeyEnv ?? keyProblems.namesApiKeyEnv, folderProblems.oneshotsDir, folderProblems.sourcesDir];
  await showMenu("root", problems.filter(Boolean).join("\n") || undefined);

  return {
    get screen() {
      return current;
    },
    show,
    showMenu: (view) => showMenu(view),
    openCampaign,
    quit,
  };
}
