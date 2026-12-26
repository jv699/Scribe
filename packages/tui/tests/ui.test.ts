import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMockMouse, type createMockKeys, type TestRenderer } from "@opentui/core/testing";
import { setupRenderer, wait } from "./helpers/renderer.ts";
import { RGBA, TextareaRenderable, TextRenderable, type KeyEvent } from "@opentui/core";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeButton } from "../src/components/ui.ts";
import { makeAutocomplete } from "../src/components/autocomplete.ts";
import { makeCombobox } from "../src/components/combobox.ts";
import { makePrompt } from "../src/components/prompt.ts";
import { theme } from "../src/theme.ts";
import { makeCampaignDialog } from "../src/components/campaign-dialog.ts";
import { makeMainMenuScreen } from "../src/screens/main-menu.ts";
import { makeCampaignWorkspaceScreen, sessionChatTitle } from "../src/screens/campaign-workspace.ts";
import { makeSessionChats } from "../src/screens/session-chats.ts";
import { makeChatScreen } from "../src/screens/chat.ts";
import { startApp, type App, type AppOptions } from "../src/app.ts";
import type { LoadedSettings } from "../src/platform/settings-file.ts";
import type { TerminalSettings } from "../src/platform/settings-file.ts";
import type { ChatProvider } from "@scribe/core/provider/types.ts";
import { createCampaign, listCampaigns, loadCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import { openChatLog } from "@scribe/core/store/chat-log.ts";
import { createSession, setSessionStatus } from "@scribe/core/store/sessions.ts";
import { listCharacters } from "@scribe/core/store/characters.ts";
import { showConfirmDialog } from "../src/components/confirm-dialog.ts";
import { BoxRenderable, SelectRenderable, type Renderable } from "@opentui/core";
import { makeNodeFs, type NodeFs } from "../src/platform/node-fs.ts";

/**
 * End-to-end UI flow test — must live inside the project so @opentui/core
 * resolves to a single module instance (see the gotchas in this package's CLAUDE.md).
 */

/** This test's scratch folder; nothing outside it is touched. */
let home: string;
let settings: TerminalSettings;
let campaignsDir: string;
/** The campaigns store, rooted at `campaignsDir`. */
let fs: NodeFs;
let renderer: TestRenderer;
let keys: ReturnType<typeof createMockKeys>;
let captureCharFrame: () => string;
let cellAt: Awaited<ReturnType<typeof setupRenderer>>["cellAt"];
let renderOnce: () => Promise<void>;
let app: App;
/** What the app was told to do once it had quit. */
let exits: number;

const provider: ChatProvider = {
  async *streamChat() {
    yield { type: "text", delta: "Ready to plan." };
  },
};

/** The app itself, on scratch folders and a provider that costs nothing. */
async function start(overrides: Partial<LoadedSettings> = {}, options: Partial<AppOptions> = {}): Promise<App> {
  return startApp(renderer, {
    loaded: { settings, status: "loaded", keyProblems: {}, folderProblems: {}, ...overrides },
    configDir: join(home, "config"),
    playIntro: false,
    onExit: () => exits++,
    chatModel: () => ({ provider, model: "test-model", modelInfo: Promise.resolve(undefined) }),
    ...options,
  });
}

beforeEach(async () => {
  exits = 0;
  home = await mkdtemp(join(tmpdir(), "scribe-ui-test-"));
  campaignsDir = join(home, "Scribe");
  await mkdir(campaignsDir);
  settings = {
    campaignsDir,
    oneshotsDir: join(home, "One-Shots"),
    sourcesDir: join(home, "Sources"),
    benchDir: join(home, "Bench"),
    model: "test-model",
  };
  fs = makeNodeFs(campaignsDir);
  ({ renderer, keys, captureCharFrame, cellAt, renderOnce } = await setupRenderer({ width: 100, height: 30 }));
  app = await start();
});

afterEach(async () => {
  app.screen?.dispose?.();
  renderer.destroy();
  await rm(home, { recursive: true, force: true });
});

describe("campaign workspace flow", () => {
  test.each(["Characters", "Story So Far", "Settings"])("clicking back into %s restores editor keyboard navigation", async (destination) => {
    const campaign = await createCampaign(fs, { name: "Focus", system: "5e", description: "" });
    await app.openCampaign(campaign);
    await renderOnce();
    const lines = captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes(destination));
    const mouse = createMockMouse(renderer);
    await mouse.click(lines[y]!.indexOf(destination), y);
    await wait(40);
    if (destination !== "Settings") {
      keys.pressEnter(); // Add character / Add campaign history
      await wait(20);
    }
    await renderOnce();
    const editor = renderer.currentFocusedRenderable!;
    if (destination !== "Settings") {
      // Escape backs the editor out to its list or reading view, then to the sidebar.
      keys.pressKey("ESCAPE");
      await wait(20);
      expect(editor.isDestroyed).toBe(true);
      keys.pressKey("ESCAPE");
      await wait(20);
      await renderOnce();
      expect(renderer.currentFocusedRenderable?.constructor.name).toBe("SelectRenderable");
      // Clicking the pane's add control reopens an editor with keyboard navigation.
      const label = destination === "Characters" ? "+ Add Character" : "Add campaign history";
      const frame = captureCharFrame().split("\n");
      const addY = frame.findIndex((line) => line.includes(label));
      await mouse.click(frame[addY]!.indexOf(label), addY);
      await wait(20);
      const reopened = renderer.currentFocusedRenderable!;
      expect(reopened.constructor.name).not.toBe("SelectRenderable");
      await keys.pressKeys(["TAB"], 20);
      expect(renderer.currentFocusedRenderable === reopened).toBe(false);
      expect(renderer.currentFocusedRenderable?.constructor.name).not.toBe("SelectRenderable");
      keys.pressTab({ shift: true });
      await wait(20);
      expect(renderer.currentFocusedRenderable === reopened).toBe(true);
      return;
    }
    keys.pressKey("ESCAPE");
    await wait(20);
    await renderOnce();
    expect(renderer.currentFocusedRenderable?.constructor.name).toBe("SelectRenderable");
    await mouse.click(editor.x + 1, editor.y);
    expect(renderer.currentFocusedRenderable === editor).toBe(true);
    await keys.pressKeys(["TAB"], 20);
    expect(renderer.currentFocusedRenderable === editor).toBe(false);
    expect(renderer.currentFocusedRenderable?.constructor.name).not.toBe("SelectRenderable");
    keys.pressTab({ shift: true });
    await wait(20);
    expect(renderer.currentFocusedRenderable === editor).toBe(true);
    if (destination === "Settings") {
      await renderOnce();
      const frame = captureCharFrame().split("\n");
      const cancelY = frame.findIndex((line) => line.includes("Cancel"));
      await mouse.click(frame[cancelY]!.indexOf("Cancel"), cancelY);
      await keys.pressKeys(["TAB"], 20);
      expect(renderer.currentFocusedRenderable?.constructor.name).toBe("SelectRenderable");
    }
  });

  test("a rejected story heading leaves the draft available to correct and save", async () => {
    const campaign = await createCampaign(fs, { name: "History", system: "", description: "" });
    await app.openCampaign(campaign);
    await renderOnce();
    const lines = captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes("Story So Far"));
    await createMockMouse(renderer).click(lines[y]!.indexOf("Story So Far"), y);
    await wait(20);
    keys.pressEnter();
    await wait(20);
    const editor = renderer.currentFocusedRenderable as TextareaRenderable;
    const draft = "Opening\n\n## Session 1\n\nThe party arrived.";
    editor.setText(draft);
    await keys.pressKeys(["TAB"], 20);
    keys.pressEnter();
    await wait(40);
    await renderOnce();
    expect(captureCharFrame()).toContain("Use ###");
    expect(editor.plainText).toBe(draft);
    expect((await loadCampaign(fs, campaign.dir))?.storySoFar).toBe("");
    editor.focus();
    editor.setText(draft.replace("## Session", "### Session"));
    expect(editor.plainText).toBe(draft.replace("## Session", "### Session"));
    await keys.pressKeys(["TAB"], 20);
    keys.pressEnter();
    await wait(40);
    expect((await loadCampaign(fs, campaign.dir))?.storySoFar).toBe(draft.replace("## Session", "### Session"));
  });

  test("repeatedly discarding campaign settings restores multiline fields each time", async () => {
    const campaign = await createCampaign(fs, { name: "Discard", system: "5e", description: "Original background" });
    await app.openCampaign(campaign);
    await renderOnce();
    const lines = captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes("Settings"));
    await createMockMouse(renderer).click(lines[y]!.indexOf("Settings"), y);
    await wait(30);
    for (const text of ["First draft", "Second draft"]) {
      await keys.pressKeys(["TAB", "TAB", "TAB"], 10);
      const background = renderer.currentFocusedRenderable as TextareaRenderable;
      background.setText(text);
      keys.pressKey("ESCAPE");
      await wait(20);
      await keys.pressKeys(["TAB"], 10); // Cancel -> Discard
      keys.pressEnter();
      await wait(20);
      expect(background.plainText).toBe("Original background");
      expect(renderer.currentFocusedRenderable?.constructor.name).toBe("SelectRenderable");
      keys.pressEnter(); // Return to the same editor.
      await wait(20);
    }
    expect((await loadCampaign(fs, campaign.dir))?.description).toBe("Original background");
  });

  test("create campaign -> create session -> chat -> sidebar -> persistence", async () => {
    // Campaigns is the initially selected, live main-menu destination.
    keys.pressEnter();
    await renderOnce();
    let frame = captureCharFrame();
    expect(frame.includes("Back") && frame.includes("Create Campaign")).toBe(true);

    // With no campaigns, Create Campaign is the first row.
    keys.pressEnter();
    await wait(100);
    await keys.typeText("Curse of Strahd", 5);
    await keys.pressKeys(["TAB"], 20);
    await keys.typeText("D&D 5e", 5);
    await keys.pressKeys(["TAB"], 20);
    await keys.typeText("Gothic horror.", 5);
    await keys.pressKeys(["TAB"], 20);
    keys.pressEnter();
    await wait();
    await renderOnce();

    frame = captureCharFrame();
    expect(frame.includes("Curse of Strahd")).toBe(true);
    expect(frame.includes("D&D 5e")).toBe(true);
    expect(frame.includes("No sessions yet")).toBe(true);
    expect(frame.includes("Settings")).toBe(true);

    const onDisk = await listCampaigns(fs);
    expect(onDisk.length).toBe(1);
    const rawMd = await readFile(join(campaignsDir, onDisk[0]!.dir, "campaign.md"), "utf8");
    expect(rawMd.includes("system: D&D 5e") && rawMd.includes("nextSession: 1")).toBe(true);

    // create a session (Enter submits directly)
    keys.pressEnter();
    await wait(100);
    await keys.typeText("Death House", 5);
    keys.pressEnter();
    await wait();
    await renderOnce();
    frame = captureCharFrame();
    expect(frame.includes("001 Death House")).toBe(true);
    expect(frame.includes("Session 001 — Death House")).toBe(true);
    expect(frame.includes("Mark Ready")).toBe(false);
    expect(frame.includes("Report outcome")).toBe(false);
    expect(frame.includes("Move to Trash")).toBe(false);

    // First Escape warns; the chat keeps focus and the workspace remains.
    keys.pressKey("ESCAPE");
    await wait(100);
    await renderOnce();
    expect(captureCharFrame().includes("Session 001 — Death House")).toBe(true);
    expect(captureCharFrame().includes("Press Escape again to go back")).toBe(true);

    // A quick second Escape moves from chat to the sidebar.
    keys.pressKey("ESCAPE");
    await wait(100);

    // Escape from the sidebar returns to the campaign submenu.
    keys.pressKey("ESCAPE");
    await wait(300);
    await renderOnce();
    frame = captureCharFrame();
    expect(frame.includes("Create Campaign")).toBe(true);
    expect(frame.includes("Curse of Strahd")).toBe(true);

    // The saved campaign is now the first row; reopen it from disk.
    keys.pressEnter();
    await wait();
    await renderOnce();
    frame = captureCharFrame();
    expect(frame.includes("Curse of Strahd")).toBe(true);
    expect(frame.includes("D&D 5e")).toBe(true);
    expect(frame.includes("Session 001 — Death House")).toBe(true);
  }, 15000);

  test("opens the newest session and keeps legacy statuses display-only", async () => {
    const campaign = await createCampaign(fs, {
      name: "Long Road",
      system: "Shadowdark",
      description: "",
    });
    const first = await createSession(fs, campaign, "The Gate");
    const second = await createSession(fs, campaign, "The Keep");
    await setSessionStatus(fs, first, "ready");
    await setSessionStatus(fs, second, "played");

    const opened: number[] = [];
    const fresh = (await loadCampaign(fs, campaign.dir)) ?? campaign;
    app.show(
      await makeCampaignWorkspaceScreen(renderer, {
        campaigns: fs,
        campaign: fresh,
        onBack: () => {},
        sessionChats: makeSessionChats(renderer),
        makeSessionChat: async (session, host) => {
          opened.push(session.number);
          return makeChatScreen(renderer, {
            provider,
            title: sessionChatTitle(session),
            chatLog: {
              load: async () => [{ role: "assistant", content: `History for ${session.title}` }],
              save: async () => {},
            },
            isInputActive: host.isInputActive,
            onInputFocus: host.onInputFocus,
            onBack: host.onBack,
          });
        },
      }),
    );
    await renderOnce();

    let frame = captureCharFrame();
    expect(opened).toEqual([2]);
    // Statuses move out of the narrow sidebar into the open session's header.
    expect(frame).toContain("001 The Gate");
    expect(frame).not.toContain("[ready]");
    expect(frame).toContain("Session 002 — The Keep · played");
    expect(frame).toContain("History for The Keep");
    expect(frame).not.toContain("Report outcome");

    // Double Escape hands control to the selected sidebar row; choose the prior one.
    keys.pressKey("ESCAPE");
    await wait(30);
    keys.pressKey("ESCAPE");
    await wait(30);
    await keys.pressKeys(["ARROW_UP"], 20);
    keys.pressEnter();
    await wait(100);
    await renderOnce();
    frame = captureCharFrame();
    expect(opened).toEqual([2, 1]);
    expect(frame).toContain("Session 001 — The Gate · ready");
    expect(frame).toContain("History for The Gate");
  });

  test("a slower session load cannot replace a newer selection", async () => {
    const campaign = await createCampaign(fs, {
      name: "Crossroads",
      system: "5e",
      description: "",
    });
    await createSession(fs, campaign, "Slow Road");
    await createSession(fs, campaign, "Fast Road");
    const disposedSessions: number[] = [];
    let fastLoads = 0;

    app.show(
      await makeCampaignWorkspaceScreen(renderer, {
        campaigns: fs,
        campaign,
        onBack: () => {},
        sessionChats: makeSessionChats(renderer),
        makeSessionChat: async (session, host) => {
          if (session.number === 1) await wait(120);
          if (session.number === 2 && fastLoads++ > 0) await wait(10);
          const chat = await makeChatScreen(renderer, {
            provider,
            title: `Session ${String(session.number).padStart(3, "0")} — ${session.title}`,
            isInputActive: host.isInputActive,
            onInputFocus: host.onInputFocus,
            onBack: host.onBack,
          });
          const dispose = chat.dispose;
          chat.dispose = () => {
            disposedSessions.push(session.number);
            dispose?.();
          };
          return chat;
        },
      }),
    );

    // Start loading session 1, then select session 2 before the first load
    // resolves. Session 1's eventual chat must be discarded as stale.
    keys.pressKey("ESCAPE");
    await wait(30);
    keys.pressKey("ESCAPE");
    await wait(30);
    await keys.pressKeys(["ARROW_UP"], 10);
    keys.pressEnter();
    await keys.pressKeys(["ARROW_DOWN"], 10);
    keys.pressEnter();
    await wait(180);
    await renderOnce();

    const frame = captureCharFrame();
    expect(frame).toContain("Session 002 — Fast Road");
    expect(frame).not.toContain("Session 001 — Slow Road");
    expect(disposedSessions).toContain(1);
  });

  test("creates a character and edits story and campaign details from sidebar destinations", async () => {
    const campaign = await createCampaign(fs, {
      name: "Ember Company",
      system: "Shadowdark",
      description: "A dangerous frontier.",
    });
    await app.openCampaign(campaign);
    await renderOnce();

    // The session list contains only + New Session. Down crosses into the
    // pinned campaign destinations and selects Characters.
    keys.pressKey("ARROW_DOWN");
    keys.pressEnter();
    await wait(80);
    await renderOnce();
    expect(captureCharFrame()).toContain("No party characters yet");

    keys.pressEnter(); // + Add Character
    await wait(30);
    await keys.typeText("Mara", 3);
    await keys.pressKeys(["TAB"], 20);
    await keys.typeText("Fighter", 3);
    await keys.pressKeys(["TAB"], 20);
    await keys.typeText("Carries the broken crown.", 2);
    await keys.pressKeys(["TAB"], 20);
    keys.pressEnter(); // Save
    await wait(100);
    await renderOnce();
    expect(captureCharFrame()).toContain("Mara — Fighter");
    expect((await listCharacters(fs, campaign))[0]?.description).toBe("Carries the broken crown.");

    keys.pressKey("ESCAPE"); // back to destination list
    await wait(20);
    keys.pressKey("ARROW_DOWN");
    keys.pressEnter(); // Story So Far
    await wait(60);
    await renderOnce();
    expect(captureCharFrame()).toContain("Nothing has been recorded yet");
    keys.pressEnter(); // Add campaign history
    await keys.typeText("The company opened the ash gate.", 2);
    await keys.pressKeys(["TAB"], 20);
    keys.pressEnter(); // Save
    await wait(80);
    await renderOnce();
    expect(captureCharFrame()).toContain("company opened the ash gate");

    keys.pressKey("ESCAPE");
    await wait(20);
    keys.pressKey("ARROW_DOWN");
    keys.pressEnter(); // Campaign Settings
    await wait(60);
    await renderOnce();
    expect(captureCharFrame()).toContain("Campaign Settings");
    await keys.typeText(" Revised", 2);
    await keys.pressKeys(["TAB", "TAB"], 20);
    await keys.typeText("Heroes against the dying light.", 2);
    await keys.pressKeys(["TAB", "TAB"], 20);
    await keys.typeText("Favor hard choices.", 2);
    await keys.pressKeys(["TAB"], 20);
    keys.pressEnter();
    await wait(100);

    const saved = (await loadCampaign(fs, campaign.dir))!;
    expect(saved.name).toBe("Ember Company Revised");
    expect(saved.shortDescription).toBe("Heroes against the dying light.");
    expect(saved.planningPreferences).toBe("Favor hard choices.");
    expect(saved.storySoFar).toBe("The company opened the ash gate.");
    await renderOnce();
    expect(captureCharFrame()).toContain("Ember Company Revised");
  }, 15000);

  test("keeps a session chat and its draft alive while campaign sections are open", async () => {
    const campaign = await createCampaign(fs, {
      name: "Crossroads",
      system: "5e",
      description: "",
    });
    await createSession(fs, campaign, "The Gate");
    app.show(
      await makeCampaignWorkspaceScreen(renderer, {
        campaigns: fs,
        campaign,
        onBack: () => {},
        sessionChats: makeSessionChats(renderer),
        makeSessionChat: (session, host) => makeChatScreen(renderer, {
          provider: {
            async *streamChat() {
              await wait(220);
              yield { type: "text", delta: "The reply finished in the background." };
            },
          },
          title: session.title,
          isInputActive: host.isInputActive,
          onInputFocus: host.onInputFocus,
          onStateChange: host.onStateChange,
          onBack: host.onBack,
        }),
      }),
    );
    await keys.typeText("keep this draft", 2);

    // Hand control to the sidebar, cross + New Session, and open Characters.
    keys.pressKey("ESCAPE");
    await wait(20);
    keys.pressKey("ESCAPE");
    await wait(20);
    keys.pressKey("ARROW_DOWN");
    keys.pressKey("ARROW_DOWN");
    keys.pressEnter();
    await wait(70);
    keys.pressKey("ESCAPE");
    await wait(20);
    keys.pressKey("ARROW_UP");
    keys.pressKey("ARROW_UP");
    keys.pressEnter();
    await wait(40);
    await renderOnce();
    expect(captureCharFrame()).toContain("keep this draft");

    // Send it, then visit Characters while the provider is still streaming.
    keys.pressEnter();
    await wait(20);
    keys.pressKey("ESCAPE");
    await wait(20);
    keys.pressKey("ESCAPE");
    await wait(20);
    keys.pressKey("ARROW_DOWN");
    keys.pressKey("ARROW_DOWN");
    keys.pressEnter();
    await wait(60);
    await renderOnce();
    expect(captureCharFrame()).toContain("… 001 The Gate");

    await wait(240);
    const mouse = createMockMouse(renderer);
    const lines = captureCharFrame().split("\n");
    const sessionY = lines.findIndex((line) => line.includes("001 The Gate"));
    expect(sessionY).toBeGreaterThanOrEqual(0);
    await mouse.click(lines[sessionY]!.indexOf("001 The Gate"), sessionY);
    await wait(50);
    await renderOnce();
    expect(captureCharFrame()).toContain("reply finished in the background");
  }, 15000);

  test("guards unsaved campaign-view edits before returning to the sidebar", async () => {
    const campaign = await createCampaign(fs, {
      name: "Unwritten",
      system: "",
      description: "",
    });
    await app.openCampaign(campaign);
    keys.pressKey("ARROW_DOWN");
    keys.pressEnter();
    await wait(60);
    keys.pressEnter();
    await keys.typeText("Unsaved Hero", 2);
    keys.pressKey("ESCAPE");
    await wait(40);
    await renderOnce();
    expect(captureCharFrame()).toContain("Discard character changes?");

    keys.pressKey("ESCAPE"); // Cancel the discard dialog.
    await wait(30);
    await renderOnce();
    expect(captureCharFrame()).toContain("Unsaved Hero");
    keys.pressKey("ESCAPE");
    await wait(20);
    await keys.pressKeys(["TAB"], 20); // Cancel -> Discard
    keys.pressEnter();
    await wait(40);
    expect(await listCharacters(fs, campaign)).toEqual([]);
    await renderOnce();
    expect(captureCharFrame()).not.toContain("Unsaved Hero");
  });
});

describe("campaign workspace focus and quitting", () => {
  const bgAt = (text: string): RGBA => cellAt(text).bg;

  function selects(): SelectRenderable[] {
    const found: SelectRenderable[] = [];
    const visit = (node: Renderable): void => {
      if (node instanceof SelectRenderable) found.push(node);
      for (const child of node.getChildren()) visit(child as Renderable);
    };
    if (app.screen) visit(app.screen.node as Renderable);
    return found;
  }

  test("only the focused sidebar list wears the accent, and a left list points back at what is open", async () => {
    const campaign = await createCampaign(fs, { name: "Bars", system: "", description: "" });
    await createSession(fs, campaign, "First");
    await createSession(fs, campaign, "Second");
    await app.openCampaign(campaign);
    keys.pressKey("ESCAPE");
    await wait(30);
    keys.pressKey("ESCAPE");
    await wait(30);
    await renderOnce();
    const accent = RGBA.fromHex(theme.accent);
    expect(bgAt("002 Second").equals(accent)).toBe(true);
    expect(bgAt("Characters").equals(accent)).toBe(false);

    // Arrow past "+ New Session" into the destinations.
    await keys.pressKeys(["ARROW_DOWN", "ARROW_DOWN"], 20);
    await renderOnce();
    expect(bgAt("Characters").equals(accent)).toBe(true);
    expect(bgAt("+ New Session").equals(accent)).toBe(false);
    // The session list now quietly marks the open session, not the row last passed over.
    expect(selects()[0]!.getSelectedIndex()).toBe(1);
    expect(bgAt("002 Second").equals(RGBA.fromHex(theme.surfaceActive))).toBe(true);
  });

  test("Ctrl+C with an unsaved character asks first; a second Ctrl+C quits", async () => {
    const campaign = await createCampaign(fs, { name: "Quitter", system: "", description: "" });
    await app.openCampaign(campaign);
    keys.pressKey("ARROW_DOWN");
    keys.pressEnter();
    await wait(60);
    keys.pressEnter();
    await keys.typeText("Unsaved Hero", 2);
    let quits = 0;
    const quit = (): void => {
      quits++;
    };
    expect(app.screen?.handleInterrupt?.(quit)).toBe("handled");
    await renderOnce();
    expect(captureCharFrame()).toContain("Quit without saving?");

    // Escape cancels the question and leaves the draft where it was.
    keys.pressKey("ESCAPE");
    await wait(30);
    await renderOnce();
    expect(captureCharFrame()).not.toContain("Quit without saving?");
    expect(captureCharFrame()).toContain("Unsaved Hero");
    expect(quits).toBe(0);

    expect(app.screen?.handleInterrupt?.(quit)).toBe("handled");
    expect(app.screen?.handleInterrupt?.(quit)).toBe("quit");
  });

  test("Ctrl+C with nothing unsaved in a campaign view quits at once", async () => {
    const campaign = await createCampaign(fs, { name: "Clean", system: "", description: "" });
    await app.openCampaign(campaign);
    keys.pressKey("ARROW_DOWN");
    keys.pressEnter();
    await wait(60);
    expect(app.screen?.handleInterrupt?.(() => {})).toBe("quit");
  });
});

describe("dialogs", () => {
  test("a dialog is framed so the screen behind it can't run into its text", async () => {
    showConfirmDialog(renderer, { title: "Discard changes?", confirmLabel: "Discard", onConfirm: () => {} });
    await renderOnce();
    const lines = captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes("Discard changes?"));
    const x = lines[y]!.indexOf("Discard changes?");
    // A border column sits between the title and anything to its left.
    expect(lines[y]!.slice(0, x).trimEnd().endsWith("│")).toBe(true);
    expect(lines.some((line) => line.includes("┌"))).toBe(true);
  });
});

describe("campaign workspace failures", () => {
  test("a failed session creation keeps the form and its title, and cancelling returns focus to the session menu", async () => {
    const campaign = await createCampaign(fs, {
      name: "Broken Campaign",
      system: "5e",
      description: "",
    });
    // A file where the sessions folder should be: no session can be written.
    await rm(join(campaignsDir, campaign.dir, "sessions"), { recursive: true });
    await writeFile(join(campaignsDir, campaign.dir, "sessions"), "not a folder");
    await app.openCampaign(campaign);

    keys.pressEnter(); // + New Session
    await wait(60);
    await keys.typeText("Lost Session", 3);
    keys.pressEnter();
    await wait(100);
    await renderOnce();
    expect(captureCharFrame()).toContain("sessions is not a safe directory.");
    expect(captureCharFrame()).toContain("Lost Session");
    keys.pressKey("ESCAPE");
    await wait(60);
    await renderOnce();
    expect(captureCharFrame()).not.toContain("New Session 1");

    // Enter should operate the menu again, reopening the form. Previously the
    // hidden title input kept focus and swallowed it.
    keys.pressEnter();
    await wait(60);
    await renderOnce();
    expect(captureCharFrame()).toContain("New Session 1");
  });
});

describe("select mouse support", () => {
  /** Terminal coordinates of a rendered row, found by its label in the frame. */
  function locate(label: string): { x: number; y: number } {
    const lines = captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes(label));
    expect(y).toBeGreaterThanOrEqual(0);
    return { x: lines[y]!.indexOf(label), y };
  }

  test("clicking a main-menu row runs that row's action", async () => {
    let settings = 0;
    let quits = 0;
    app.show(
      makeMainMenuScreen(renderer, {
        campaigns: [],
        playIntro: false,
        onCreateCampaign: () => {},
        onSelectCampaign: () => {},
        onSettings: () => settings++,
        onOneshotPlanner: () => {},
        onBench: () => {},
        onQuit: () => quits++,
      }),
    );
    await renderOnce();

    const mouse = createMockMouse(renderer);
    const quit = locate("Quit");
    await mouse.click(quit.x, quit.y);
    expect(quits).toBe(1);
    expect(settings).toBe(0);

    const settingsRow = locate("Settings");
    await mouse.click(settingsRow.x, settingsRow.y);
    expect(settings).toBe(1);
    expect(quits).toBe(1);
  });

  test("the Campaigns entry opens the campaign list with keyboard and mouse", async () => {
    let creates = 0;
    app.show(
      makeMainMenuScreen(renderer, {
        campaigns: [],
        playIntro: false,
        onCreateCampaign: () => creates++,
        onSelectCampaign: () => {},
        onSettings: () => {},
        onOneshotPlanner: () => {},
        onBench: () => {},
        onQuit: () => {},
      }),
    );
    await renderOnce();

    const mouse = createMockMouse(renderer);
    const campaigns = locate("Campaigns");
    await mouse.click(campaigns.x, campaigns.y);
    await renderOnce();
    expect(captureCharFrame().includes("Create Campaign")).toBe(true);

    // Back follows Create Campaign in an empty campaign list.
    await keys.pressKeys(["ARROW_DOWN"], 20);
    keys.pressEnter();
    await renderOnce();
    expect(captureCharFrame().includes("Drafting Table")).toBe(true);
    keys.pressEnter();
    await renderOnce();
    expect(captureCharFrame().includes("Create Campaign")).toBe(true);
    expect(creates).toBe(0);
  });

  test("hovering a main-menu row moves the selection", async () => {
    await renderOnce();
    const mouse = createMockMouse(renderer);
    const quit = locate("Quit");
    await mouse.moveTo(quit.x, quit.y);
    await renderOnce();
    // The selection indicator sits just left of the hovered row's label.
    expect(captureCharFrame().split("\n")[quit.y]).toContain("▶ Quit");
  });
});

describe("two-stage main menu", () => {
  test("a long campaign list fits the screen: the logo steps aside and long names end in an ellipsis", async () => {
    const campaigns = Array.from({ length: 14 }, (_, i) => ({
      name: i === 0 ? `The ${"Very ".repeat(30)}Long Campaign` : `Campaign ${i + 1}`,
      system: "",
    })) as unknown as Campaign[];
    app.show(
      makeMainMenuScreen(renderer, {
        campaigns,
        initialView: "campaigns",
        playIntro: false,
        onCreateCampaign: () => {},
        onSelectCampaign: () => {},
        onSettings: () => {},
        onOneshotPlanner: () => {},
        onBench: () => {},
        onQuit: () => {},
      }),
    );
    await renderOnce();
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).not.toContain("▄████▄");
    expect(frame).toContain("Campaign 14");
    expect(frame).toContain("← Back");
    const lines = frame.split("\n");
    expect(lines.find((line) => line.includes("The Very"))!.trimEnd().endsWith("…")).toBe(true);
    // The whole list sits above the version in the corner.
    expect(lines.findIndex((line) => line.includes("← Back"))).toBeLessThan(
      lines.findIndex((line) => line.includes("v0.")),
    );
  });

  test("an empty campaign list says so, and campaign rows show their system", async () => {
    await app.showMenu("campaigns");
    await renderOnce();
    expect(captureCharFrame()).toContain("No campaigns yet");

    await createCampaign(fs, { name: "Curse of Strahd", system: "D&D 5e", description: "" });
    await createCampaign(fs, { name: "Dolmenwood", system: "", description: "" });
    await app.showMenu("campaigns");
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).not.toContain("No campaigns yet");
    expect(frame).toMatch(/Curse of Strahd {2,}D&D 5e/);
    expect(frame).toContain("Dolmenwood");
  });

  test("Enter in the new campaign form moves to the next field instead of creating", async () => {
    await app.showMenu("campaigns");
    keys.pressEnter(); // Create Campaign
    await wait(60);
    await keys.typeText("Strahd", 3);
    keys.pressEnter();
    await wait(20);
    await keys.typeText("5e", 3);
    keys.pressEnter();
    await wait(40);
    expect(await listCampaigns(fs)).toEqual([]);
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("Game system");
    expect(frame).toMatch(/Name\s/);
    // Tab from the background reaches Create.
    await keys.pressKeys(["TAB"], 20);
    keys.pressEnter();
    await wait(100);
    const created = await listCampaigns(fs);
    expect(created.map((campaign) => [campaign.name, campaign.system])).toEqual([["Strahd", "5e"]]);
  });

  test("a short campaign list keeps the logo", async () => {
    await app.showMenu("campaigns");
    await renderOnce();
    expect(captureCharFrame()).toContain("▄████▄");
  });

  test("campaign rows select their matching campaigns before Create and Back", async () => {
    const first = await createCampaign(fs, { name: "First Campaign", system: "5e", description: "" });
    const second = await createCampaign(fs, { name: "Second Campaign", system: "5e", description: "" });
    const selected: Campaign[] = [];
    app.show(makeMainMenuScreen(renderer, {
      campaigns: [first, second],
      initialView: "campaigns",
      playIntro: false,
      onCreateCampaign: () => {},
      onSelectCampaign: (campaign) => selected.push(campaign),
      onSettings: () => {},
      onOneshotPlanner: () => {},
      onBench: () => {},
      onQuit: () => {},
    }));
    await renderOnce();

    keys.pressEnter();
    await keys.pressKeys(["ARROW_DOWN"], 20);
    keys.pressEnter();
    expect(selected).toEqual([first, second]);
  });

  test("disposing the first menu cancels its intro animations", async () => {
    const intro = makeMainMenuScreen(renderer, {
      campaigns: [],
      playIntro: true,
      onCreateCampaign: () => {},
      onSelectCampaign: () => {},
      onSettings: () => {},
      onOneshotPlanner: () => {},
      onBench: () => {},
      onQuit: () => {},
    });
    renderer.root.add(intro.node);

    intro.dispose?.();
    renderer.root.remove(intro.node);
    intro.node.destroyRecursively();
    await wait(150);

    expect(intro.node.isDestroyed).toBe(true);
  });

  test("Back and Escape both return the campaign stage to the root", async () => {
    await renderOnce();
    const rootLines = captureCharFrame().split("\n");
    const rootOrder = ["Campaigns", "Drafting Table", "Settings", "Quit"].map((label) =>
      rootLines.findIndex((line) => line.includes(label)),
    );
    expect(rootOrder.every((row, index) => index === 0 || row > rootOrder[index - 1]!)).toBe(true);
    expect(rootLines.find((line) => line.includes("Campaigns"))).toContain("▶ Campaigns");

    await app.showMenu("campaigns");
    await renderOnce();
    expect(captureCharFrame().includes("Create Campaign")).toBe(true);

    await keys.pressKeys(["ARROW_DOWN"], 20);
    keys.pressEnter();
    await renderOnce();
    expect(captureCharFrame().includes("Drafting Table")).toBe(true);
    expect(captureCharFrame().includes("Create Campaign")).toBe(false);

    await app.showMenu("campaigns");
    await renderOnce();
    keys.pressKey("ESCAPE");
    await wait(100);
    await renderOnce();
    expect(captureCharFrame().includes("Drafting Table")).toBe(true);
    expect(captureCharFrame().includes("Create Campaign")).toBe(false);
  });

  test("cancelling campaign creation stays in the campaign stage", async () => {
    await app.showMenu("campaigns");
    await renderOnce();
    keys.pressEnter();
    await wait(100);
    await renderOnce();
    expect(captureCharFrame()).toContain("New Campaign");

    keys.pressKey("ESCAPE");
    await wait(100);
    await renderOnce();
    expect(captureCharFrame().includes("New Campaign")).toBe(false);
    expect(captureCharFrame().includes("Create Campaign")).toBe(true);
    expect(captureCharFrame().includes("Drafting Table")).toBe(false);
  });
});

describe("New Campaign", () => {
  /** Fill the form in, then press Create. */
  async function fillIn(name: string, background: string): Promise<void> {
    await app.showMenu("campaigns");
    keys.pressEnter(); // Create Campaign
    await wait(20);
    await keys.typeText(name);
    await keys.pressKeys(["TAB", "TAB"], 10);
    await keys.typeText(background);
    await keys.pressKeys(["TAB"], 10);
    keys.pressEnter();
    await wait(80);
    await renderOnce();
  }

  test("a refused campaign keeps the form and what was typed, says why, and can be sent again", async () => {
    await fillIn("Vale", "## The Vale");
    const frame = captureCharFrame();
    expect(frame).toContain("New Campaign");
    expect(frame).toContain("## The Vale");
    // The whole reason, though it is longer than the form is wide.
    expect(frame.replace(/[^\w#.;-]+/g, " ")).toContain("Use ### or deeper headings within campaign content; ## headings separate campaign sections.");
    expect(await listCampaigns(fs)).toEqual([]);

    keys.pressKey("TAB", { shift: true });
    keys.pressKey("HOME");
    await keys.typeText("#");
    await keys.pressKeys(["TAB"], 10);
    keys.pressEnter();
    await wait(150);
    await renderOnce();
    expect(captureCharFrame()).not.toContain("New Campaign");
    expect((await listCampaigns(fs))[0]?.description).toBe("### The Vale");
  });

  test("a second press while it is being created doesn't make two", async () => {
    let submits = 0;
    let done!: () => void;
    const dialog = makeCampaignDialog(renderer, {
      onSubmit: () => {
        submits++;
        return new Promise<void>((resolve) => (done = resolve));
      },
      onCancel: () => {},
    });
    renderer.root.add(dialog.layer);
    dialog.open();
    await keys.typeText("Vale");
    await keys.pressKeys(["TAB", "TAB", "TAB"], 10);
    keys.pressEnter();
    keys.pressEnter();
    await wait(20);
    expect(submits).toBe(1);
    // Neither can it be cancelled half way.
    keys.pressKey("ESCAPE");
    await wait(60);
    expect(dialog.layer.visible).toBe(true);
    done();
    await wait(20);
    expect(dialog.layer.visible).toBe(false);
  });
});

describe("makeButton", () => {
  test("destroys cleanly while focused", () => {
    const button = makeButton(renderer, { label: "Back" });
    renderer.root.add(button);
    button.focus();

    expect(() => button.destroyRecursively()).not.toThrow();
  });

  // OpenTUI's own focused border is blue; a tabbed-to button must match hover.
  test("keyboard focus uses the hover color for the border", () => {
    const button = makeButton(renderer, { label: "Back" });
    renderer.root.add(button);
    button.focus();

    const hover = RGBA.fromHex(theme.flameCore);
    expect(button.focusedBorderColor.equals(hover)).toBe(true);
    expect(button.borderColor.equals(hover)).toBe(true);
  });

  // Numpad Enter is a distinct key name from Return; every other Enter-sensitive
  // widget accepts both, and makeButton backs every button in the app.
  test("activates on both Return and numpad Enter", () => {
    let clicks = 0;
    const button = makeButton(renderer, { label: "Go", onClick: () => clicks++ });
    renderer.root.add(button);

    button.onKeyDown?.({ name: "return" } as KeyEvent);
    expect(clicks).toBe(1);

    button.onKeyDown?.({ name: "kpenter" } as KeyEvent);
    expect(clicks).toBe(2);

    button.onKeyDown?.({ name: "a" } as KeyEvent);
    expect(clicks).toBe(2);
  });
});

describe("clicking a button", () => {
  async function clickOn(label: string): Promise<void> {
    await renderOnce();
    const lines = captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.includes(label));
    await createMockMouse(renderer).click(lines[y]!.indexOf(label), y);
  }

  function place(button: ReturnType<typeof makeButton>): void {
    const top = new BoxRenderable(renderer, { position: "absolute", top: 0, left: 0 });
    top.add(button);
    renderer.root.add(top);
  }

  test("a dialog keeps its keys from whatever else is listening, but for Ctrl+C", async () => {
    const heard: string[] = [];
    // One listener from before the dialog and one from after it.
    renderer.keyInput.on("keypress", (key) => heard.push(key.name));
    let closed = 0;
    let confirmed = 0;
    const ask = (): void =>
      showConfirmDialog(renderer, { title: "Really?", confirmLabel: "Yes", onConfirm: () => confirmed++, onClose: () => closed++ });
    ask();
    renderer.keyInput.on("keypress", (key) => heard.push(key.name));
    await keys.pressKeys(["TAB"], 10);
    keys.pressEnter();
    await wait(10);
    expect([confirmed, closed, heard]).toEqual([1, 1, []]);
    ask();
    keys.pressKey("ESCAPE");
    await wait(40);
    expect([confirmed, closed, heard]).toEqual([1, 2, []]);
    ask();
    // The app's, which quits from the menu.
    keys.pressCtrlC();
    await wait(10);
    expect(exits).toBe(1);
  });

  test("a dialog takes the keyboard back from a screen that took it, before it acts on a key", async () => {
    let confirmed = 0;
    const beneath = new BoxRenderable(renderer, { focusable: true });
    renderer.root.add(beneath);
    showConfirmDialog(renderer, { title: "Really?", confirmLabel: "Yes", onConfirm: () => confirmed++ });
    await keys.pressKeys(["TAB"], 10);
    const yes = renderer.currentFocusedRenderable;
    beneath.focus();
    keys.pressEnter();
    await wait(10);
    expect(confirmed).toBe(0);
    expect(renderer.currentFocusedRenderable).toBe(yes);
    keys.pressEnter();
    await wait(10);
    expect(confirmed).toBe(1);
  });

  test("leaves the keyboard with the question it opened", async () => {
    let clicks = 0;
    let deleted = 0;
    const button = makeButton(renderer, {
      label: "Delete it",
      onClick: () => {
        clicks++;
        showConfirmDialog(renderer, { title: "Really?", confirmLabel: "Yes", onConfirm: () => deleted++ });
      },
    });
    place(button);
    await clickOn("Delete it");
    expect(button.focused).toBe(false);
    await keys.pressKeys(["TAB"], 10); // Cancel -> Yes
    keys.pressEnter();
    expect([clicks, deleted]).toEqual([1, 1]);
  });

  test("focuses the button when the click moved the focus nowhere", async () => {
    const button = makeButton(renderer, { label: "Go now", onClick: () => {} });
    place(button);
    await clickOn("Go now");
    expect(button.focused).toBe(true);
  });
});

describe("prompt hint", () => {
  test("a prompt too narrow for the full hint shows the short one instead of wrapping", async () => {
    const narrow = new BoxRenderable(renderer, { width: 44 });
    const prompt = makePrompt(renderer, { onSubmit: () => {} });
    narrow.add(prompt.node);
    renderer.root.add(narrow);
    await renderOnce();
    await renderOnce();
    let frame = captureCharFrame();
    expect(frame).toContain("Enter to send · Esc twice to go back");
    expect(frame).not.toContain("Shift+Enter");

    prompt.setHint("Press Escape again to go back");
    await renderOnce();
    expect(captureCharFrame()).toContain("Press Escape again to go back");
    prompt.setHint();
    await renderOnce();
    frame = captureCharFrame();
    expect(frame).toContain("Enter to send · Esc twice to go back");
  });

  test("a wide prompt shows the full hint", async () => {
    const prompt = makePrompt(renderer, { onSubmit: () => {} });
    renderer.root.add(prompt.node);
    await renderOnce();
    await renderOnce();
    expect(captureCharFrame()).toContain("Shift+Enter for a new line");
  });
});

describe("combobox", () => {
  test("a dropdown given more room fills it instead of leaving rows blank past the end", () => {
    let room = 2;
    const items = Array.from({ length: 10 }, (_, i) => ({ value: `item-${i}` }));
    const combobox = makeCombobox(renderer, { loadItems: () => items, roomBelow: () => room });
    renderer.root.add(combobox.node);
    combobox.input.focus();
    // Screens push keys in; the combobox has no listener of its own.
    const press = (name: string): boolean =>
      combobox.handleKey({ name, shift: false, preventDefault: () => {} } as unknown as KeyEvent);
    const popup = combobox.node.getChildren()[1]!;
    const shown = (): string[] =>
      popup
        .getChildren()
        .slice(1) // the message line
        .filter((row) => row.visible)
        .map((row) => (row.getChildren()[0] as TextRenderable).plainText.trim());

    press("down"); // browse, on item-0
    for (let i = 0; i < 9; i++) press("down"); // -> item-9
    expect(shown()).toEqual(["item-8", "item-9"]);

    room = 8; // the terminal grew
    press("up"); // -> item-8, repainting with the new room
    expect(shown()).toEqual(["item-2", "item-3", "item-4", "item-5", "item-6", "item-7", "item-8", "item-9"]);
  });
});

describe("suggestion lists", () => {
  test("a long name takes one row in the @ list and in a field's, with every other row still there", async () => {
    const names = [`The ${"Very ".repeat(30)}Long Name`, "Second", "Third"];
    const box = new BoxRenderable(renderer, { position: "absolute", top: 12, left: 0, width: 60 });
    const prompt = makePrompt(renderer, { onSubmit: () => {} });
    box.add(prompt.node);
    renderer.root.add(box);
    const autocomplete = makeAutocomplete(renderer, {
      input: prompt.input,
      anchor: prompt.node,
      sources: [{ trigger: "@", items: () => names.map((label) => ({ label, description: `about ${label}`, insert: label })) }],
    });
    prompt.input.focus();
    await keys.typeText("@", 1);
    await wait(20);
    const rowsOf = async (): Promise<number[]> => {
      await renderOnce();
      await renderOnce();
      const lines = captureCharFrame().split("\n");
      return ["The Very", "Second", "Third"].map((name) => lines.findIndex((line) => line.slice(0, 60).includes(name)));
    };
    const [first, second, third] = await rowsOf();
    expect(first).toBeGreaterThan(0);
    expect([second, third]).toEqual([first! + 1, first! + 2]);
    autocomplete.dispose();
    box.destroyRecursively();

    const combobox = makeCombobox(renderer, { loadItems: () => names.map((value) => ({ value, description: `about ${value}` })) });
    const field = new BoxRenderable(renderer, { position: "absolute", top: 0, left: 0, width: 60 });
    field.add(combobox.node);
    renderer.root.add(field);
    combobox.input.focus();
    combobox.handleKey({ name: "down", shift: false, preventDefault: () => {} } as unknown as KeyEvent);
    expect(await rowsOf()).toEqual([1, 2, 3]);
  });
});

describe("select all", () => {
  test("Ctrl+A in a single-line field selects the text so one key replaces it", () => {
    const combobox = makeCombobox(renderer, { value: "https://api.openai.com/v1", loadItems: () => [] });
    renderer.root.add(combobox.node);
    combobox.input.focus();

    keys.pressKey("a", { ctrl: true });
    expect(combobox.input.getSelectedText()).toBe("https://api.openai.com/v1");

    keys.pressBackspace();
    expect(combobox.input.value).toBe("");
  });

  test("Ctrl+A in the prompt selects every line and leaves Enter submitting", async () => {
    const sent: string[] = [];
    const prompt = makePrompt(renderer, { onSubmit: () => sent.push(prompt.input.plainText) });
    renderer.root.add(prompt.node);
    prompt.input.setText("first line\nsecond line");
    prompt.input.focus();
    await renderOnce();

    keys.pressKey("a", { ctrl: true });
    expect(prompt.input.getSelectedText()).toBe("first line\nsecond line");

    keys.pressKey("x");
    expect(prompt.input.plainText).toBe("x");

    keys.pressEnter();
    expect(sent).toEqual(["x"]);
  });
});

describe("the app", () => {
  /** What shows once things have settled. */
  async function frame(ms = 40): Promise<string> {
    await wait(ms);
    await renderOnce();
    return captureCharFrame();
  }

  async function click(label: string): Promise<string> {
    const lines = (await frame()).split("\n");
    const y = lines.findIndex((line) => line.includes(label));
    expect(y).toBeGreaterThanOrEqual(0);
    await createMockMouse(renderer).click(lines[y]!.indexOf(label), y);
    return frame();
  }

  /** Start again on a terminal of its own, with these settings. */
  async function restart(...args: Parameters<typeof start>): Promise<void> {
    app.screen?.dispose?.();
    renderer.destroy();
    ({ renderer, keys, captureCharFrame, cellAt, renderOnce } = await setupRenderer({ width: 100, height: 40 }));
    app = await start(...args);
  }

  test("a campaigns folder that can't be read still opens on the menu, says so, and can be changed in Settings", async () => {
    const good = join(home, "Elsewhere");
    await createCampaign(makeNodeFs(good), { name: "Vale", system: "", description: "" });
    const broken = join(home, "not-a-folder");
    await writeFile(broken, "");
    await restart({ settings: { ...settings, campaignsDir: broken } });
    const menu = await frame();
    expect(menu).toContain("Couldn't open or create the folder");
    expect(menu.replace(/\s+/g, " ")).toContain("You can choose another in Settings.");
    expect(menu).toContain("Drafting Table");

    await click("Settings");
    await click("not-a-folder");
    keys.pressKey("a", { ctrl: true });
    await keys.typeText(good, 1);
    await click("Save");
    expect(await frame(80)).not.toContain("Couldn't");
    expect(await click("Campaigns")).toContain("Vale");
    expect(JSON.parse(await readFile(join(home, "config", "config.json"), "utf8")).campaignsDir).toBe(good);
  });

  test("a campaigns folder that is there but can't be listed says so too", async () => {
    await chmod(campaignsDir, 0o000);
    try {
      await app.showMenu();
      const menu = await frame();
      expect(menu).toContain("Couldn't read your campaigns folder");
      expect(menu).toContain("Settings");
    } finally {
      await chmod(campaignsDir, 0o755);
    }
  });

  test("of two overlapping navigations the last one asked for shows, not the last to finish", async () => {
    const campaign = await createCampaign(fs, { name: "Vale", system: "", description: "" });
    await createSession(fs, campaign, "First");
    await Promise.all([app.openCampaign(campaign), app.showMenu("campaigns")]);
    expect(await frame()).toContain("Create Campaign");
    // The menu has the keys, not the screen that came too late.
    keys.pressKey("ESCAPE");
    expect(await frame()).toContain("Drafting Table");

    await Promise.all([app.showMenu(), app.openCampaign(campaign)]);
    expect(await frame()).toContain("Session 001 — First");
  });

  test("a screen that can't open is said in the menu", async () => {
    await restart({}, {
      chatModel: () => {
        throw new Error("no such model");
      },
    });
    expect(await click("Drafting Table")).toContain("Navigation failed: no such model");
  });

  test("a key setting that had to be dropped is said on the first menu only", async () => {
    await restart({ keyProblems: { apiKeyEnv: "That looks like a key." } });
    expect(await frame()).toContain("That looks like a key.");
    await app.showMenu();
    expect(await frame()).not.toContain("That looks like a key.");
  });

  test("leaving the Drafting Table says the conversation will be lost, once there is one", async () => {
    await click("Drafting Table");
    keys.pressKey("ESCAPE");
    expect(await frame()).toContain("Press Escape again to go back");
    await wait(800);
    await keys.typeText("a heist", 1);
    keys.pressEnter();
    expect(await frame()).toContain("Ready to plan.");
    keys.pressKey("ESCAPE");
    expect(await frame()).toContain("This conversation isn't saved. Press Escape again to leave it.");
    // Long enough to read it before deciding.
    await wait(900);
    keys.pressKey("ESCAPE");
    expect(await frame(80)).toContain("ScribeBench");
  });

  test("instructions edited while the Drafting Table is open count from the next message", async () => {
    const prompts: string[] = [];
    await restart({}, {
      chatModel: () => ({
        provider: {
          async *streamChat(messages) {
            prompts.push(messages[0]?.content ?? "");
            yield { type: "text", delta: `Reply ${prompts.length}.` };
          },
        },
        model: "test-model",
        modelInfo: Promise.resolve(undefined),
      }),
    });
    await click("Drafting Table");
    await keys.typeText("a heist", 1);
    keys.pressEnter();
    expect(await frame()).toContain("Reply 1.");
    await mkdir(join(home, "config"), { recursive: true });
    await writeFile(join(home, "config", "oneshot-instructions.md"), "Always include a goose.");
    await keys.typeText("another", 1);
    keys.pressEnter();
    expect(await frame()).toContain("Reply 2.");
    expect(prompts.map((prompt) => prompt.includes("Always include a goose."))).toEqual([false, true]);
  });

  test("a session's conversation is kept, so leaving it doesn't say otherwise", async () => {
    const campaign = await createCampaign(fs, { name: "Vale", system: "", description: "" });
    await createSession(fs, campaign, "First");
    await app.openCampaign(campaign);
    await keys.typeText("plan", 1);
    keys.pressEnter();
    expect(await frame()).toContain("Ready to plan.");
    keys.pressKey("ESCAPE");
    expect(await frame()).toContain("Press Escape again to go back");
  });

  test("a prompt not sent is there when its chat opens again, in this chat only", async () => {
    const campaign = await createCampaign(fs, { name: "Vale", system: "", description: "" });
    await createSession(fs, campaign, "First");
    await createSession(fs, campaign, "Second");
    await app.openCampaign(campaign);
    await keys.typeText("an ambush at dusk", 1);
    expect(await click("001 First")).not.toContain("an ambush at dusk");
    await app.showMenu();
    await click("Drafting Table");
    await keys.typeText("a heist", 1);
    expect(await frame()).toContain("a heist");
    await app.openCampaign(campaign);
    const session = await frame();
    expect(session).toContain("an ambush at dusk");
    expect(session).not.toContain("a heist");
    // The cursor is at its end, and the prompt has the keyboard.
    await keys.typeText(", in the rain", 1);
    expect(await frame()).toContain("an ambush at dusk, in the rain");
    await app.showMenu();
    expect(await click("Drafting Table")).toContain("a heist");
  });

  describe("quitting while Scribe is at work", () => {
    const QUESTION = "Quit before Scribe has finished?";

    /** A campaign open on its one session, whose reply never ends. */
    async function working(): Promise<Campaign> {
      await restart({}, {
        chatModel: () => ({
          provider: {
            async *streamChat() {
              yield { type: "text", delta: "The road" };
              await new Promise(() => {});
            },
          },
          model: "test-model",
          modelInfo: Promise.resolve(undefined),
        }),
      });
      const campaign = await createCampaign(fs, { name: "Vale", system: "", description: "" });
      await createSession(fs, campaign, "First");
      await app.openCampaign(campaign);
      await keys.typeText("plan", 1);
      keys.pressEnter();
      expect(await frame()).toContain("The road");
      return campaign;
    }

    async function ctrlC(): Promise<string> {
      keys.pressCtrlC();
      await wait(40);
      return renderer.isDestroyed ? "gone" : frame();
    }

    test("asks from the campaign list, where Escape only closes the question, and a second Ctrl+C quits", async () => {
      await working();
      await app.showMenu("campaigns");
      expect(await ctrlC()).toContain(QUESTION);
      expect(exits).toBe(0);
      keys.pressKey("ESCAPE");
      const after = await frame();
      expect(after).not.toContain(QUESTION);
      // Escape there would have gone back to the root menu, and the list has the keyboard again.
      expect(after).toContain("Create Campaign");
      expect(renderer.currentFocusedRenderable).toBeInstanceOf(SelectRenderable);
      expect(await ctrlC()).toContain("1 session,");
      expect(await ctrlC()).toBe("gone");
      expect(exits).toBe(1);
      // What it had done is saved.
      const campaign = (await listCampaigns(fs))[0]!;
      expect((await openChatLog(fs, campaign.dir, 1, "plan").load()).map((message) => message.content)).toEqual(["plan", "The road"]);
    });

    test("asks from the menu's Quit, and from the sidebar beside the chat", async () => {
      const campaign = await working();
      await keys.typeText("/back", 1);
      keys.pressEnter();
      await frame();
      expect(await ctrlC()).toContain(QUESTION);
      keys.pressKey("ESCAPE");
      await frame();
      await app.showMenu();
      expect(await click("Quit")).toContain(QUESTION);
      keys.pressKey("ESCAPE");
      await frame();
      await app.openCampaign(campaign);
      // In the chat itself, which shows its reply, the double press is enough.
      expect(await ctrlC()).not.toContain(QUESTION);
      expect(await ctrlC()).toBe("gone");
    });

    test("asks from another chat, after its own double press", async () => {
      const campaign = await working();
      await createSession(fs, campaign, "Second");
      await app.openCampaign(campaign);
      expect(await frame()).toContain("… 001 First");
      expect(await ctrlC()).not.toContain(QUESTION);
      expect(await ctrlC()).toContain(QUESTION);
      expect(await ctrlC()).toBe("gone");
    });

    test("comes after a screen's own question, which can be gone back to", async () => {
      const campaign = await working();
      await click("Settings");
      await keys.typeText("X", 1);
      expect(await ctrlC()).toContain("Quit without saving?");
      expect(await ctrlC()).toContain(QUESTION);
      keys.pressKey("ESCAPE");
      const back = await frame();
      expect(back).not.toContain(QUESTION);
      expect(back).toContain("Quit without saving?");
      // Confirming that one asks the next.
      await keys.pressKeys(["TAB"], 10);
      keys.pressEnter();
      expect(await frame()).toContain(QUESTION);
      await keys.pressKeys(["TAB"], 10);
      keys.pressEnter();
      await wait(40);
      expect(exits).toBe(1);
      expect((await loadCampaign(fs, campaign.dir))?.name).toBe("Vale");
    });

    test("over an open form, leaves what was typed in it", async () => {
      await working();
      await app.showMenu("campaigns");
      await click("Create Campaign");
      await keys.typeText("Barrow", 1);
      expect(await ctrlC()).toContain(QUESTION);
      keys.pressKey("ESCAPE");
      const form = await frame();
      expect(form).not.toContain(QUESTION);
      await keys.typeText("moor", 1);
      expect(await frame()).toContain("Barrowmoor");
    });
  });

  test("Ctrl+C on the menu quits, once the screen is gone", async () => {
    keys.pressCtrlC();
    await wait(40);
    expect(renderer.isDestroyed).toBe(true);
    expect(exits).toBe(1);
  });
});
