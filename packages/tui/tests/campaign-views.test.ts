/** The campaign views when the campaign's files change while it is open, in the smallest terminal Scribe is laid out for. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { InputRenderable, TextareaRenderable } from "@opentui/core";
import { createMockMouse, type TestRenderer } from "@opentui/core/testing";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCampaign, loadCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import { createCharacter, listCharacters, type Character } from "@scribe/core/store/characters.ts";
import { makeNodeFs, type NodeFs } from "../src/platform/node-fs.ts";
import { makeCampaignWorkspaceScreen } from "../src/screens/campaign-workspace.ts";
import type { Screen } from "../src/screens/screen.ts";
import { makeSessionChats } from "../src/screens/session-chats.ts";
import { setupRenderer, wait, type RendererHarness } from "./helpers/renderer.ts";

let renderer: TestRenderer;
let keys: RendererHarness["keys"];
let captureCharFrame: () => string;
let renderOnce: () => Promise<void>;
let testDir: string;
let fs: NodeFs;
let campaign: Campaign;
let screen: Screen;

beforeEach(async () => {
  ({ renderer, keys, captureCharFrame, renderOnce } = await setupRenderer({ width: 80, height: 24 }));
  testDir = await mkdtemp(join(tmpdir(), "scribe-campaign-views-"));
  fs = makeNodeFs(testDir);
  campaign = await createCampaign(fs, { name: "Strahd", system: "5e", description: "Mists." });
  await editByHand((text) => text.replace("## The Story So Far\n", "## The Story So Far\n\nThe first night.\n"));
  campaign = (await loadCampaign(fs, campaign.dir))!;
  screen = await makeCampaignWorkspaceScreen(renderer, {
    campaigns: fs,
    campaign,
    onBack: () => {},
    sessionChats: makeSessionChats(renderer),
    makeSessionChat: () => Promise.reject(new Error("no sessions here")),
  });
  renderer.root.add(screen.node);
});

afterEach(async () => {
  await screen.dispose?.();
  renderer.destroy();
  await rm(testDir, { recursive: true, force: true });
});

/** The frame, with the text wrapped inside a dialog or a pane put back on one line. */
async function frame(): Promise<string> {
  await wait(30);
  await renderOnce();
  return captureCharFrame().replace(/[│┃▌▐█]/g, " ").replace(/\s+/g, " ");
}

async function click(text: string): Promise<string> {
  await frame();
  const lines = captureCharFrame().split("\n");
  // The last one: a dialog's button is below the text that names it.
  const y = lines.findLastIndex((line) => line.includes(text));
  if (y < 0) throw new Error(`"${text}" is not on screen:\n${lines.join("\n")}`);
  await createMockMouse(renderer).click(lines[y]!.lastIndexOf(text), y);
  return frame();
}

async function editByHand(change: (text: string) => string, path = `${campaign.dir}/campaign.md`): Promise<void> {
  const file = join(testDir, path);
  await writeFile(file, change(await readFile(file, "utf8")), "utf8");
}

const story = async (): Promise<string | undefined> => (await loadCampaign(fs, campaign.dir))?.storySoFar;

test("a view shows the campaign as its file is when the view opens, not as it was when the campaign did", async () => {
  await editByHand((text) => text.replace("The first night.", "They reached Vallaki.").replace("name: Strahd", "name: Barovia"));
  const shown = await click("Story So Far");
  expect(shown).toContain("They reached Vallaki.");
  expect(shown).toContain("Barovia");

  await click("Edit");
  (renderer.currentFocusedRenderable as TextareaRenderable).setText("They reached Vallaki. Then Krezk.");
  await click("Save");
  expect(await story()).toBe("They reached Vallaki. Then Krezk.");
});

test("a campaign whose file has gone says so instead of opening a view of it", async () => {
  await rm(join(testDir, campaign.dir), { recursive: true });
  expect(await click("Story So Far")).toContain("This campaign isn't there any more.");
  expect(renderer.currentFocusedRenderable?.constructor.name).toBe("SelectRenderable");
});

describe("a story changed while it is being edited", () => {
  let editor: TextareaRenderable;

  beforeEach(async () => {
    await click("Story So Far");
    await click("Edit");
    editor = renderer.currentFocusedRenderable as TextareaRenderable;
    editor.setText("My version.");
    await editByHand((text) => text.replace("The first night.", "Their version."));
  });

  test("is never saved over, and Not now keeps what was typed", async () => {
    const asked = await click("Save");
    expect(asked).toContain("The story changed somewhere else (another window, tab or device, or Scribe in a chat)");
    expect(asked).toContain("nothing was saved");
    expect(asked).toContain("copy anything you want to keep first");

    const kept = await click("Not now");
    expect(kept).toContain("Not saved: changed somewhere else.");
    expect(editor.plainText).toBe("My version.");
    expect(renderer.currentFocusedRenderable === editor).toBe(true);
    expect(await story()).toBe("Their version.");
    // Saving again asks again.
    expect(await click("Save")).toContain("nothing was saved");
  });

  test("shows the version in the file after Reload, which can then be edited and saved", async () => {
    await click("Save");
    const reloaded = await click("Reload");
    expect(reloaded).toContain("Their version.");
    expect(reloaded).not.toContain("My version.");

    await click("Edit");
    (renderer.currentFocusedRenderable as TextareaRenderable).setText("Their version, and mine.");
    await click("Save");
    expect(await story()).toBe("Their version, and mine.");
  });

  test("keeps what was typed when the campaign has gone by the time of the reload", async () => {
    await click("Save");
    await rm(join(testDir, campaign.dir), { recursive: true });
    expect(await click("Reload")).toContain("Couldn't reload:");
    expect(editor.plainText).toBe("My version.");
  });
});

test("campaign settings changed elsewhere reload into the form, and into the sidebar", async () => {
  await click("Settings");
  const name = renderer.currentFocusedRenderable as InputRenderable;
  name.value = "Mine";
  await editByHand((text) => text.replace("name: Strahd", "name: Theirs"));
  expect(await click("Save")).toContain("The campaign settings changed somewhere else");
  const reloaded = await click("Reload");
  expect(reloaded).toContain("These are the settings as they are now.");
  expect(name.value).toBe("Theirs");
  expect(campaign.name).toBe("Theirs");

  name.value = "Agreed";
  await click("Save");
  expect((await loadCampaign(fs, campaign.dir))?.name).toBe("Agreed");
});

describe("a character changed elsewhere", () => {
  let mara: Character;

  beforeEach(async () => {
    mara = await createCharacter(fs, campaign, { name: "Mara", className: "Rogue", description: "Old" });
    await click("Characters");
  });

  const levelUp = (): Promise<void> => editByHand((text) => text.replace("class: Rogue", "class: Wizard"), mara.path);

  test("while being edited, is offered as it is now", async () => {
    await click("Edit");
    (renderer.currentFocusedRenderable as InputRenderable).value = "Mara the Bold";
    await levelUp();
    expect(await click("Save")).toContain("This character changed somewhere else");
    const reloaded = await click("Reload");
    expect(reloaded).toContain("Wizard");
    expect(reloaded).not.toContain("the Bold");
    expect((renderer.currentFocusedRenderable as InputRenderable).value).toBe("Mara");

    (renderer.currentFocusedRenderable as InputRenderable).value = "Mara the Bold";
    await click("Save");
    expect(await listCharacters(fs, campaign)).toMatchObject([{ name: "Mara the Bold", className: "Wizard" }]);
  });

  test("and removed, goes back to the list", async () => {
    await click("Edit");
    (renderer.currentFocusedRenderable as InputRenderable).value = "Mara the Bold";
    await rm(join(testDir, mara.path));
    await click("Save");
    expect(await click("Reload")).toContain("That character was removed somewhere else.");
  });

  test("isn't removed until it has been seen as it is now", async () => {
    const remove = async (): Promise<string> => {
      // By keyboard: the list, Edit, Remove; then in the question Cancel, Remove.
      await keys.pressKeys(["TAB", "TAB", "RETURN", "TAB", "RETURN"], 20);
      return frame();
    };
    await levelUp();
    expect(await remove()).toContain("nothing was removed");
    const reloaded = await click("Reload");
    expect(reloaded).toContain("Mara — Wizard");
    expect(reloaded).not.toContain("Not removed");
    await remove();
    expect(await listCharacters(fs, campaign)).toEqual([]);
  });
});
