import { beforeEach, describe, expect, test } from "bun:test";

import { MAP_REQUEST, SAVE_REQUEST, oneshotCommands, saveUpdateRequest, thinkingCommand } from "../src/commands.ts";
import type { ActiveOneshot } from "../src/agent/tools/types.ts";
import type { ChatCommandContext } from "../src/commands.ts";
import { findOneshot, saveOneshot } from "../src/store/oneshots.ts";
import { bunMarkdown } from "./helpers/platform.ts";
import { makeMemoryWorkspace, type MemoryFs, type MemoryWorkspace } from "./helpers/memory-fs.ts";

let workspace: MemoryWorkspace;
let oneshots: MemoryFs;

beforeEach(() => {
  workspace = makeMemoryWorkspace();
  oneshots = workspace.oneshots;
});

/** Runs a Drafting Table command against a recording chat, returning what it sent and said. */
async function runCommand(name: string, active: ActiveOneshot, { hasMessages = true } = {}) {
  const sent: string[] = [];
  const notices: { text: string; tone: string | undefined }[] = [];
  const chat: ChatCommandContext = {
    send: (text) => void sent.push(text),
    notice: (text, tone) => void notices.push({ text, tone }),
    hasMessages: () => hasMessages,
    setShowThinking: () => {},
  };
  const command = oneshotCommands(workspace, active, bunMarkdown).find((candidate) => candidate.name === name)!;
  await command.run(chat);
  return { sent, notices };
}

const runMap = (active: ActiveOneshot) => runCommand("map", active);

describe("/save", () => {
  test("asks to save a new plan when none is open", async () => {
    expect(await runCommand("save", { current: null })).toEqual({ sent: [SAVE_REQUEST], notices: [] });
  });

  test("asks to save changes in place once the plan is saved or open", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: "plan" });
    const result = await runCommand("save", { current: await findOneshot(oneshots, "abbey") });
    expect(result).toEqual({ sent: [saveUpdateRequest("Abbey")], notices: [] });
    expect(result.sent[0]).toBe('Save the latest version of this plan to "Abbey".');
  });

  test("saves afresh when the open plan was deleted outside the app", async () => {
    const path = await saveOneshot(oneshots, { title: "Abbey", content: "plan" });
    const active: ActiveOneshot = { current: await findOneshot(oneshots, "abbey") };
    await oneshots.remove(path);
    expect((await runCommand("save", active)).sent).toEqual([SAVE_REQUEST]);
  });

  test("has nothing to save in an empty conversation, without a model turn", async () => {
    expect(await runCommand("save", { current: null }, { hasMessages: false })).toEqual({
      sent: [],
      notices: [{ text: "Nothing to save yet — plan something first.", tone: undefined }],
    });
  });

  test("lists before /map and /pdf", () => {
    expect(oneshotCommands(workspace, { current: null }, bunMarkdown).map((command) => command.name)).toEqual(["save", "map", "pdf"]);
  });

  test("there is no /pdf without a markdown parser to print with", () => {
    expect(oneshotCommands(workspace, { current: null }).map((command) => command.name)).toEqual(["save", "map"]);
  });
});

describe("/map", () => {
  test("asks for the map once the plan is saved with a ## Map schematic", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: "## Map\n\n[1 Gate]" });
    const result = await runMap({ current: await findOneshot(oneshots, "abbey") });
    expect(result).toEqual({ sent: [MAP_REQUEST], notices: [] });
  });

  test("says to save first when no plan is active, without a model turn", async () => {
    const result = await runMap({ current: null });
    expect(result.sent).toEqual([]);
    expect(result.notices).toEqual([
      { text: "Save the plan first — /map draws from a saved plan's ## Map schematic.", tone: undefined },
    ]);
  });

  test("asks for a schematic when the saved plan has none", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: "## Hook\n\nNo map." });
    const result = await runMap({ current: await findOneshot(oneshots, "abbey") });
    expect(result.sent).toEqual([]);
    expect(result.notices[0]?.text).toBe(
      '"Abbey" has no ## Map schematic yet — ask Scribe to add one, then try /map again.',
    );
  });

  test("notices a plan deleted outside the app", async () => {
    const path = await saveOneshot(oneshots, { title: "Abbey", content: "## Map" });
    const active: ActiveOneshot = { current: await findOneshot(oneshots, "abbey") };
    await oneshots.remove(path);
    const result = await runMap(active);
    expect(result.sent).toEqual([]);
    expect(result.notices).toEqual([{ text: '"Abbey" is no longer in the one-shots folder.', tone: "danger" }]);
  });
});

describe("/pdf", () => {
  test("saves the PDF beside the open plan without a model turn", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: "## Hook\n\nBells at midnight." });
    const result = await runCommand("pdf", { current: await findOneshot(oneshots, "abbey") });
    expect(result).toEqual({
      sent: [],
      notices: [{ text: "Saved a PDF to oneshots:/abbey.pdf (1 page).", tone: undefined }],
    });
    expect(new TextDecoder().decode((await oneshots.readBytes("abbey.pdf"))!)).toStartWith("%PDF-1.4");
  });

  test("says to save first when no plan is active", async () => {
    expect(await runCommand("pdf", { current: null })).toEqual({
      sent: [],
      notices: [{ text: "Save the plan first — /pdf prints the saved plan.", tone: undefined }],
    });
  });

  test("reports a plan deleted outside the app", async () => {
    const path = await saveOneshot(oneshots, { title: "Abbey", content: "plan" });
    const active: ActiveOneshot = { current: await findOneshot(oneshots, "abbey") };
    await oneshots.remove(path);
    expect((await runCommand("pdf", active)).notices).toEqual([
      { text: '"Abbey" is no longer in the one-shots folder.', tone: "danger" },
    ]);
  });

  test("reports a file in the way as a danger notice", async () => {
    await saveOneshot(oneshots, { title: "Abbey", content: "plan" });
    await oneshots.writeText("abbey.pdf", "not ours");
    const result = await runCommand("pdf", { current: await findOneshot(oneshots, "abbey") });
    expect(result.notices).toEqual([
      {
        text: "Couldn't save the PDF: abbey.pdf already exists and wasn't made by Scribe; rename or move it to export a PDF",
        tone: "danger",
      },
    ]);
  });
});

describe("/thinking", () => {
  /** Runs /thinking against a recording chat and an in-memory setting. */
  async function runThinking(initial: boolean, save: () => Promise<void> = async () => {}) {
    let value = initial;
    const shown: boolean[] = [];
    const notices: { text: string; tone: string | undefined }[] = [];
    const chat: ChatCommandContext = {
      send: () => {},
      notice: (text, tone) => void notices.push({ text, tone }),
      hasMessages: () => true,
      setShowThinking: (show) => void shown.push(show),
    };
    const command = thinkingCommand({
      where: "campaign sessions",
      get: () => value,
      set: async (show) => {
        value = show;
        await save();
      },
    });
    await command.run(chat);
    return { value: () => value, shown, notices, command };
  }

  test("flips the setting, applies it to the open chat, and says where it holds", async () => {
    const off = await runThinking(true);
    expect(off.value()).toBe(false);
    expect(off.shown).toEqual([false]);
    expect(off.notices).toEqual([{ text: "Thinking is now hidden in campaign sessions.", tone: undefined }]);

    const on = await runThinking(false);
    expect(on.shown).toEqual([true]);
    expect(on.notices[0]?.text).toBe("Thinking is now shown in campaign sessions.");
  });

  test("works mid-turn", async () => {
    expect((await runThinking(true)).command.whileBusy).toBe(true);
  });

  test("a failed save still makes the change, and says it won't outlast a restart", async () => {
    const result = await runThinking(true, async () => {
      throw new Error("disk full");
    });
    expect(result.shown).toEqual([false]);
    expect(result.notices).toEqual([
      {
        text: "Thinking is now hidden in campaign sessions until Scribe restarts — the setting couldn't be saved: disk full",
        tone: "danger",
      },
    ]);
  });
});
