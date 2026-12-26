import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  RenderableEvents,
  ScrollBoxRenderable,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
  type Renderable,
} from "@opentui/core";
import { isAbsolute } from "node:path";
import { makeActionDialog } from "../components/action-dialog.ts";
import { makeQuitGuard } from "../components/confirm-dialog.ts";
import { makeModelCombobox } from "../components/model-combobox.ts";
import { makeBaseUrlCombobox, refuseKeyVar, showVerdict } from "../components/provider-fields.ts";
import { makeButton, makeButtonRow, makeFormRows, makeTextField, makeToggle, tabWalk, type Toggle } from "../components/ui.ts";
import { theme } from "../theme.ts";
import { showsThinking, withThinking, type ThinkingMode } from "@scribe/core/store/settings.ts";
import { abbreviateHome, defaultConfigDir, expandHome, type TerminalSettings } from "../platform/settings-file.ts";
import {
  baseUrlProblem,
  checkProvider,
  keyVarProblem,
  keyVarUnsetProblem,
  type CheckState,
} from "@scribe/core/provider/check.ts";
import { DEFAULT_MODEL, listModelInfos, resolveProvider } from "@scribe/core/provider/openai.ts";
import { DEFAULT_NAMES_KEY_ENV } from "@scribe/core/names/behind-the-name.ts";
import type { Screen } from "./screen.ts";

export interface SettingsScreenOptions {
  settings: TerminalSettings;
  onSaved: (next: TerminalSettings) => void | Promise<void>;
  onBack: () => void;
}

/**
 * The help line under the form, per focused control. It is one row high, so
 * each must fit an 80-column terminal less the screen's padding.
 */
export const HELP_WIDTH = 78;
export const HELP = {
  baseUrl: "Any OpenAI-compatible endpoint. Type a provider name, or press ↓ to browse.",
  apiKeyEnv: "The name of the environment variable holding your key, never the key itself.",
  model: "Type to search the provider's models, or ↓ to browse. Picking one tests it.",
  campaignsDir: "One folder per campaign lives here. Changing it does not move existing ones.",
  oneshotsDir: "Plans saved from the Drafting Table live here. Changing it does not move them.",
  sourcesDir: "Reference PDFs live here, one folder per system. Changing it won't move them.",
  benchDir: "ScribeBench saves each run here. Changing it does not move earlier runs.",
  namesApiKeyEnv: "Optional: the variable with your Behind the Name key, for real-world names.",
  showThinkingCampaign: "Show the model's reasoning in campaign session chats. /thinking toggles it.",
  showThinkingOneshot: "Show the model's reasoning at the Drafting Table. /thinking toggles it.",
  showThinkingBench: "Show the model's reasoning in ScribeBench run transcripts.",
  save: "Saves these settings and returns to the menu.",
  test: "Sends a one-line message to the model using the values above, saved or not.",
  cancel: "Returns to the menu without saving.",
} as const;

const LABEL_WIDTH = 22;
const CHECK_WIDTH = 13;
export async function makeSettingsScreen(
  renderer: CliRenderer,
  options: SettingsScreenOptions,
): Promise<Screen> {
  let saving = false;
  let disposed = false;
  let modalOpen = false;
  // Which part of the screen wrote the status line, so each can retract only its own message.
  let statusOwner: "listing" | "check" | null = null;
  const container = new BoxRenderable(renderer, {
    width: "100%",
    height: "100%",
    padding: 1,
    // The status line is last and can wrap; the bottom row is its room, not padding.
    paddingBottom: 0,
    flexDirection: "column",
  });
  const titleRow = new BoxRenderable(renderer, {
    flexDirection: "row",
    justifyContent: "space-between",
    width: "100%",
    // The form scrolls instead; the title never gives up its row.
    flexShrink: 0,
  });
  titleRow.add(new TextRenderable(renderer, { content: "Settings", fg: theme.accent }));
  titleRow.add(new TextRenderable(renderer, { content: abbreviateHome(defaultConfigDir()), fg: theme.textMuted }));
  container.add(titleRow);

  const hint = new TextRenderable(renderer, { content: "", fg: theme.textMuted, height: 1, flexShrink: 0 });

  // Only the settings scroll: the title above and the help line, buttons, and
  // status below stay put, so Save is on screen however short the terminal.
  const form = new ScrollBoxRenderable(renderer, { width: "100%", flexGrow: 1, flexShrink: 1, scrollY: true });
  container.add(form);
  const addFormRow = makeFormRows(renderer, form.content, { labelWidth: LABEL_WIDTH });
  function addRow(
    label: string,
    control: Renderable,
    focusTarget: Renderable,
    help: string,
    trailing?: Renderable,
  ): void {
    addFormRow(label, control, trailing);
    showHintFor(focusTarget, help);
  }
  function showHintFor(target: Renderable, help: string): void {
    target.on(RenderableEvents.FOCUSED, () => {
      if (!disposed) hint.content = help;
    });
  }
  /** Rows of the form's visible area below `field`: all a dropdown under it can show. */
  const roomBelow = (field: Renderable): number => form.viewport.y + form.viewport.height - (field.y + field.height);
  /** A focused control inside the form scrolls into view, whether Tab or a click got it there. */
  function scrollIntoViewOnFocus(target: Renderable): void {
    target.on(RenderableEvents.FOCUSED, () => {
      if (!disposed) form.scrollChildIntoView(target.id);
    });
  }
  const addField = (label: string, value: string, placeholder: string, help: string): InputRenderable => {
    const input = makeTextField(renderer, { value, placeholder, marginBottom: 1 });
    addRow(label, input, input, help);
    return input;
  };

  const baseUrlCombobox = makeBaseUrlCombobox(renderer, {
    value: options.settings.baseUrl ?? "",
    onChange: () => {
      modelCombobox.invalidate();
      onFieldsEdited();
    },
    roomBelow: () => roomBelow(baseUrlInput),
  });
  const baseUrlInput = baseUrlCombobox.input;
  addRow(
    "Base URL",
    baseUrlCombobox.node,
    baseUrlInput,
    HELP.baseUrl,
  );

  // The key comes before the model: listing models needs it.
  const keyInput = addField(
    "API key env var",
    options.settings.apiKeyEnv ?? "",
    "OPENAI_API_KEY",
    HELP.apiKeyEnv,
  );

  const modelCombobox = makeModelCombobox(renderer, {
    value: options.settings.model ?? "",
    placeholder: DEFAULT_MODEL,
    roomBelow: () => roomBelow(modelInput),
    loadModels: () => listModelInfos(resolveProvider({ baseUrl: baseUrlInput.value, apiKeyEnv: keyInput.value })),
    onError: (message) => {
      if (message === "") retractStatus("listing");
      else setStatus(message, "error", "listing");
    },
    onChange: () => onFieldsEdited(),
    // Picking a model is the moment to find out whether it answers.
    onPick: () => void checkConnection("auto"),
  });
  const modelInput = modelCombobox.input;
  // The connection check's verdict, beside the model it is about.
  const checkMark = new TextRenderable(renderer, {
    content: "",
    fg: theme.textMuted,
    width: CHECK_WIDTH,
    flexShrink: 0,
    marginLeft: 1,
  });
  addRow(
    "Model",
    modelCombobox.node,
    modelInput,
    HELP.model,
    checkMark,
  );

  const dirInput = addField(
    "Campaigns directory",
    abbreviateHome(options.settings.campaignsDir),
    "~/Scribe",
    HELP.campaignsDir,
  );
  const oneshotsInput = addField(
    "One-shots directory",
    abbreviateHome(options.settings.oneshotsDir),
    "~/Scribe/One-Shots",
    HELP.oneshotsDir,
  );
  const sourcesInput = addField(
    "Sources directory",
    abbreviateHome(options.settings.sourcesDir),
    "~/Scribe/Sources",
    HELP.sourcesDir,
  );
  const benchInput = addField(
    "Bench directory",
    abbreviateHome(options.settings.benchDir),
    "~/Scribe/Bench",
    HELP.benchDir,
  );
  const namesKeyInput = addField(
    "Names key env var",
    options.settings.namesApiKeyEnv ?? "",
    DEFAULT_NAMES_KEY_ENV,
    HELP.namesApiKeyEnv,
  );

  // One row per mode, under a single label.
  const thinkingRows: { mode: ThinkingMode; label: string; help: string }[] = [
    { mode: "campaign", label: "Campaign sessions", help: HELP.showThinkingCampaign },
    { mode: "oneshot", label: "Drafting Table", help: HELP.showThinkingOneshot },
    { mode: "bench", label: "ScribeBench", help: HELP.showThinkingBench },
  ];
  const toggles: { mode: ThinkingMode; toggle: Toggle }[] = thinkingRows.map(({ mode, label, help }, index) => {
    const toggle = makeToggle(renderer, { label, value: showsThinking(options.settings, mode) });
    addRow(index === 0 ? "Show thinking" : "", toggle.node, toggle.node, help);
    return { mode, toggle };
  });
  // The gap the text fields carry below them, before the help line.
  toggles[toggles.length - 1]!.toggle.node.marginBottom = 1;

  container.add(hint);
  // Last on the screen, so a long provider error can wrap without moving anything.
  // Two rows held for it, so a two-line error moves nothing either.
  const status = new TextRenderable(renderer, { content: "", fg: theme.danger, wrapMode: "word", minHeight: 2, flexShrink: 0 });

  function setStatus(message: string, tone: "error" | "info" = "error", owner: typeof statusOwner = null): void {
    if (disposed) return;
    statusOwner = message === "" ? null : owner;
    status.content = message;
    status.fg = tone === "error" ? theme.danger : theme.textMuted;
  }
  /** Clear the status line only if `owner` wrote what is on it. */
  function retractStatus(owner: NonNullable<typeof statusOwner>): void {
    if (statusOwner === owner) setStatus("");
  }

  const saveButton = makeButton(renderer, { label: "Save", variant: "primary", onClick: () => void save() });
  const testButton = makeButton(renderer, { label: "Test connection", onClick: () => void checkConnection("manual") });
  const cancelButton = makeButton(renderer, { label: "Cancel", onClick: requestLeave });
  container.add(makeButtonRow(renderer, [saveButton, testButton, cancelButton]));
  container.add(status);
  showHintFor(saveButton, HELP.save);
  showHintFor(testButton, HELP.test);
  showHintFor(cancelButton, HELP.cancel);

  const inputs = [baseUrlInput, keyInput, modelInput, dirInput, oneshotsInput, sourcesInput, benchInput, namesKeyInput];
  const toggleNodes = toggles.map(({ toggle }) => toggle.node);
  const focusChain: Renderable[] = [...inputs, ...toggleNodes, saveButton, testButton, cancelButton];
  for (const target of [...inputs, ...toggleNodes]) scrollIntoViewOnFocus(target);
  // What is on disk: the baseline for "unsaved", and what a save builds on.
  const saved = options.settings;
  const savedValues = inputs.map((input) => input.value);
  const savedToggles = toggles.map(({ toggle }) => toggle.value);
  const isDirty = (): boolean =>
    inputs.some((input, index) => input.value !== savedValues[index]) ||
    toggles.some(({ toggle }, index) => toggle.value !== savedToggles[index]);

  function reject(input: InputRenderable, message: string): void {
    setStatus(message);
    input.focus();
  }

  /** The base URL (blank means the default), or null after refusing one no request could use. */
  function readBaseUrl(): string | null {
    const problem = baseUrlProblem(baseUrlInput.value);
    if (problem) {
      reject(baseUrlInput, problem);
      return null;
    }
    return baseUrlInput.value.trim();
  }

  /** An absolute directory path, or null after refusing a blank or relative one. */
  function readDir(input: InputRenderable, name: string): string | null {
    const dir = expandHome(input.value.trim());
    if (dir === "") {
      reject(input, `${name} directory is required`);
      return null;
    }
    // A relative path would resolve against wherever Scribe was launched from.
    if (!isAbsolute(dir)) {
      reject(input, `${name} directory must be a full path, starting with / or ~/`);
      return null;
    }
    return dir;
  }

  /** A key variable's name, or null after refusing one that can't be saved or used. */
  function readKeyVar(input: InputRenderable = keyInput): string | null {
    const problem = refuseKeyVar(input);
    if (problem) {
      reject(input, problem);
      return null;
    }
    return input.value.trim();
  }

  // A connection check sends the request a chat would make, with what is in
  // the fields now, saved or not. Each one is a real (if tiny) model request,
  // so "auto" checks run only when a model is picked or an edited model field
  // is left, never per keystroke. The verdict shows only while the fields
  // hold what was checked: an edit hides it, undoing the edit brings it back,
  // and a newer check supersedes an older one in flight.
  let checkGeneration = 0;
  // What the last check was about, so leaving the field after a pick doesn't repeat it.
  let lastChecked = "";
  /** How the last check is going, or went. */
  let outcome: { state: CheckState; message?: string } = { state: "unchecked" };
  let outcomeShown = false;
  let modelOnFocus = modelInput.value;
  const checkSubject = (): string => [baseUrlInput.value, keyInput.value, modelInput.value].join("\n");

  function showOutcome(): void {
    if (disposed) return;
    outcomeShown = checkSubject() === lastChecked;
    showVerdict(checkMark, outcomeShown ? outcome.state : "unchecked");
    if (outcomeShown && outcome.message !== undefined) setStatus(outcome.message, "error", "check");
    else retractStatus("check");
  }
  function setOutcome(state: CheckState, message?: string): void {
    outcome = message === undefined ? { state } : { state, message };
    showOutcome();
  }

  /** The provider fields changed. The edit buffer reports its starting text as a change; that changes nothing. */
  function onFieldsEdited(): void {
    if ((checkSubject() === lastChecked) !== outcomeShown) showOutcome();
  }

  async function checkConnection(mode: "auto" | "manual"): Promise<void> {
    if (disposed) return;
    lastChecked = checkSubject();
    const mine = ++checkGeneration;
    // Whatever the last verdict was, it no longer stands; a refusal below leaves no verdict at all.
    setOutcome("unchecked");
    const fail = (message: string): void => setOutcome("failed", message);

    let baseUrl: string | null;
    let apiKeyEnv: string | null;
    if (mode === "manual") {
      // An explicit test points at whatever is in the way.
      baseUrl = readBaseUrl();
      if (baseUrl === null) return;
      apiKeyEnv = readKeyVar();
      if (apiKeyEnv === null) return;
    } else {
      // An automatic one never moves focus or edits a field under the user.
      baseUrl = baseUrlInput.value.trim();
      apiKeyEnv = keyInput.value.trim();
      const problem = baseUrlProblem(baseUrl) ?? keyVarProblem(apiKeyEnv);
      if (problem) {
        fail(problem);
        return;
      }
    }
    const unset = keyVarUnsetProblem(apiKeyEnv);
    if (unset) {
      fail(unset);
      if (mode === "manual") keyInput.focus();
      return;
    }

    setOutcome("checking");
    // The effort chats send, so "connected" means chats will work, not just that the key does.
    const failure = await checkProvider(
      { baseUrl, apiKeyEnv, model: modelInput.value },
      { reasoningEffort: saved.reasoningEffort },
    );
    if (mine !== checkGeneration) return;
    if (failure === null) setOutcome("ready");
    else fail(failure);
  }

  async function save(): Promise<void> {
    if (disposed || saving) return;
    const baseUrl = readBaseUrl();
    if (baseUrl === null) return;
    const apiKeyEnv = readKeyVar();
    if (apiKeyEnv === null) return;
    const campaignsDir = readDir(dirInput, "Campaigns");
    if (campaignsDir === null) return;
    const oneshotsDir = readDir(oneshotsInput, "One-shots");
    if (oneshotsDir === null) return;
    const sourcesDir = readDir(sourcesInput, "Sources");
    if (sourcesDir === null) return;
    const benchDir = readDir(benchInput, "Bench");
    if (benchDir === null) return;
    const namesApiKeyEnv = readKeyVar(namesKeyInput);
    if (namesApiKeyEnv === null) return;
    let next: TerminalSettings = { ...saved, campaignsDir, oneshotsDir, sourcesDir, benchDir };
    // One left alone stays unset, or the save would count it as changed.
    for (const { mode, toggle } of toggles) if (toggle.value !== showsThinking(saved, mode)) next = withThinking(next, mode, toggle.value);
    if (baseUrl !== "") next.baseUrl = baseUrl;
    else delete next.baseUrl;
    const model = modelInput.value.trim();
    if (model !== "") next.model = model;
    else delete next.model;
    if (apiKeyEnv !== "") next.apiKeyEnv = apiKeyEnv;
    else delete next.apiKeyEnv;
    // Blank means the default variable name, so only a different one is stored.
    if (namesApiKeyEnv !== "") next.namesApiKeyEnv = namesApiKeyEnv;
    else delete next.namesApiKeyEnv;

    saving = true;
    setStatus("Saving...", "info");
    try {
      await options.onSaved(next);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Failed to save settings");
      return;
    } finally {
      saving = false;
    }
    leave();
  }

  const onKeypress = (key: KeyEvent): void => {
    // The discard dialog owns the keyboard while it is up.
    if (modalOpen) return;
    if (baseUrlCombobox.handleKey(key) || modelCombobox.handleKey(key)) return;
    if (key.name === "escape") {
      key.preventDefault();
      requestLeave();
      return;
    }
    tabWalk(renderer, focusChain, key);
  };

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    baseUrlCombobox.dispose();
    modelCombobox.dispose();
    keyInput.onContentChange = undefined;
    modelInput.off(RenderableEvents.FOCUSED, onModelFocus);
    modelInput.off(RenderableEvents.BLURRED, onModelBlur);
    renderer.keyInput.off("keypress", onKeypress);
  }
  function leave(): void {
    dispose();
    options.onBack();
  }
  function requestLeave(): void {
    // A save under way leaves by itself, and would leave its question behind.
    if (disposed || modalOpen || saving) return;
    if (!isDirty()) {
      leave();
      return;
    }
    const returnTo = renderer.currentFocusedRenderable;
    modalOpen = true;
    const dialog = makeActionDialog(renderer, {
      width: 54,
      onClose: () => {
        modalOpen = false;
        if (!disposed) (returnTo ?? baseUrlInput).focus();
      },
    });
    dialog.content.add(new TextRenderable(renderer, { content: "Save changes to settings?", fg: theme.text }));
    dialog.content.add(
      new TextRenderable(renderer, {
        content: "Your edits haven't been saved yet.",
        fg: theme.textMuted,
        marginBottom: 1,
      }),
    );
    // Keep editing first, so the safe choice holds focus.
    dialog.addButton("Keep editing", "ghost", () => dialog.close());
    dialog.addButton("Discard", "ghost", () => {
      dialog.close();
      leave();
    });
    dialog.addButton("Save", "primary", () => {
      // Closing first hands focus back, so a refused field can take it from there.
      dialog.close();
      void save();
    });
  }

  let quitReturnTo: Renderable | null = null;
  const handleInterrupt = makeQuitGuard(renderer, {
    isDirty,
    isBlocked: () => modalOpen || saving,
    onOpen: () => {
      quitReturnTo = renderer.currentFocusedRenderable;
      modalOpen = true;
    },
    onClose: () => {
      modalOpen = false;
      if (!disposed) (quitReturnTo ?? baseUrlInput).focus();
    },
  });

  const advance = (from: Renderable): void => {
    const index = focusChain.indexOf(from);
    focusChain[index + 1]?.focus();
  };
  for (const input of inputs) {
    input.on(InputRenderableEvents.ENTER, () => advance(input));
  }
  keyInput.onContentChange = () => {
    modelCombobox.invalidate();
    onFieldsEdited();
  };
  // Leaving a model field that was typed into (rather than picked) checks it too.
  const onModelFocus = (): void => {
    modelOnFocus = modelInput.value;
  };
  const onModelBlur = (): void => {
    if (modalOpen || modelInput.value === modelOnFocus || checkSubject() === lastChecked) return;
    void checkConnection("auto");
  };
  modelInput.on(RenderableEvents.FOCUSED, onModelFocus);
  modelInput.on(RenderableEvents.BLURRED, onModelBlur);

  renderer.keyInput.on("keypress", onKeypress);
  baseUrlInput.focus();

  return { node: container, focus: () => baseUrlInput.focus(), handleInterrupt, dispose };
}
