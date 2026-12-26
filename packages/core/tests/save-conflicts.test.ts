/**
 * What was changed somewhere else is never written over: a conversation open
 * in two places, and notes or plans edited by hand while Scribe works on them.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { toolsFor } from "../src/agent/agents.ts";
import type { ActiveOneshot, AgentTool } from "../src/agent/tools/types.ts";
import { sessionChatLog, sessionSetup } from "../src/chat-setup.ts";
import { makeNameService } from "../src/names/index.ts";
import type { Workspace } from "../src/platform/fs.ts";
import type { ChatMessage } from "../src/provider/types.ts";
import { createCampaign, type Campaign } from "../src/store/campaigns.ts";
import { findOneshot, saveOneshot } from "../src/store/oneshots.ts";
import { createSession, readSessionNotes, type Session } from "../src/store/sessions.ts";
import { makeMemoryWorkspace } from "./helpers/memory-fs.ts";

const names = makeNameService();
const settings = {} as Parameters<typeof sessionSetup>[1];
const said = (...contents: string[]): ChatMessage[] => contents.map((content) => ({ role: "user", content }));

let workspace: Workspace;
let campaign: Campaign;
let session: Session;

beforeEach(async () => {
  workspace = makeMemoryWorkspace();
  campaign = await createCampaign(workspace.campaigns, { name: "CoS", system: "5e", description: "" });
  session = await createSession(workspace.campaigns, campaign, "Death House");
});

/** The session's conversation as one chat holds it: each window or tab has its own. */
const openLog = () => sessionChatLog(workspace, campaign, session, names);

describe("a conversation open in two places", () => {
  test("is never replaced by the one that didn't see the other's messages, however often it tries", async () => {
    const [mine, theirs] = [openLog(), openLog()];
    await mine.load();
    await theirs.load();
    await theirs.save(said("theirs"));
    await expect(mine.save(said("mine"))).rejects.toThrow("changed somewhere else");
    await expect(mine.save(said("mine", "mine again"))).rejects.toThrow("changed somewhere else");
    expect(await openLog().load()).toEqual(said("theirs"));
  });

  test("saves again once it is reloaded", async () => {
    const [mine, theirs] = [openLog(), openLog()];
    await mine.load();
    await theirs.save(said("theirs"));
    await expect(mine.save(said("mine"))).rejects.toThrow();
    expect(await mine.load()).toEqual(said("theirs"));
    await mine.save(said("theirs", "mine"));
    expect(await openLog().load()).toEqual(said("theirs", "mine"));
  });

  test("isn't brought back when it was deleted there", async () => {
    const log = openLog();
    await log.save(said("one"));
    await workspace.campaigns.remove("CoS/.scribe/plan-session-001.jsonl");
    await expect(log.save(said("one", "two"))).rejects.toThrow("changed somewhere else");
    expect(await openLog().load()).toEqual([]);
  });

  test("one chat's own saves follow each other, even when they overlap", async () => {
    const log = openLog();
    await log.load();
    const messages = said("one");
    const first = log.save(messages);
    messages.push(...said("two"));
    await Promise.all([first, log.save(messages)]);
    await log.save(said("one", "two", "three"));
    expect(await openLog().load()).toEqual(said("one", "two", "three"));
  });
});

const pick = (tools: AgentTool[], name: string) => tools.find((tool) => tool.definition.function.name === name)!;

describe("session notes edited while Scribe works", () => {
  const handEdit = async (path: string, from: string, to: string, fs = workspace.campaigns) =>
    fs.writeText(path, (await fs.readText(path))!.text.replace(from, to));

  test("are not replaced until Scribe has read them again", async () => {
    const { tools } = await sessionSetup(workspace, settings, campaign, session, { names });
    const update = pick(tools, "update_session_notes");
    await handEdit(session.path, "## Plan\n", "## Plan\n\nMy own scene.\n");

    expect(await update.execute({ number: 1, content: "# Scribe's plan" })).toContain("read_session_notes");
    expect(await update.execute({ number: 1, content: "# Scribe's plan" })).toContain("read_session_notes");
    expect(await readSessionNotes(workspace.campaigns, session)).toContain("My own scene.");

    expect(await pick(tools, "read_session_notes").execute({ number: 1 })).toContain("My own scene.");
    expect(await update.execute({ number: 1, content: "# Both\n\nMy own scene." })).toContain("Updated notes");
    expect(await readSessionNotes(workspace.campaigns, session)).toBe("# Both\n\nMy own scene.");
  });

  test("the notes in the prompt count as read, and so does what Scribe wrote itself", async () => {
    const { tools } = await sessionSetup(workspace, settings, campaign, session, { names });
    const update = pick(tools, "update_session_notes");
    // Leading blank lines and Windows line ends don't make its own text look like someone else's.
    expect(await update.execute({ number: 1, content: "\n\n# Draft\r\n\r\nOne.\n" })).toContain("Updated notes");
    expect(await update.execute({ number: 1, content: "# Draft\n\nTwo." })).toContain("Updated notes");
    expect(await readSessionNotes(workspace.campaigns, session)).toBe("# Draft\n\nTwo.");
  });

  test("another session's notes have to be read before they are replaced", async () => {
    const other = await createSession(workspace.campaigns, campaign, "Barovia");
    const { tools } = await sessionSetup(workspace, settings, campaign, session, { names });
    const update = pick(tools, "update_session_notes");
    const before = await readSessionNotes(workspace.campaigns, other);
    expect(await update.execute({ number: 2, content: "blind" })).toContain("read_session_notes");
    expect(await readSessionNotes(workspace.campaigns, other)).toBe(before);
    await pick(tools, "read_session_notes").execute({ number: 2 });
    expect(await update.execute({ number: 2, content: "seen" })).toContain("Updated notes");
  });

  test("a change to the frontmatter alone doesn't get in the way", async () => {
    const { tools } = await sessionSetup(workspace, settings, campaign, session, { names });
    await handEdit(session.path, "status: planning", "status: ready");
    expect(await pick(tools, "update_session_notes").execute({ number: 1, content: "new" })).toContain("Updated notes");
    expect((await workspace.campaigns.readText(session.path))!.text).toContain("status: ready");
  });
});

describe("a saved plan edited while Scribe works", () => {
  test("is not replaced until Scribe has read it again", async () => {
    const { oneshots } = workspace;
    const active: ActiveOneshot = { current: null };
    const tools = toolsFor("oneshot", { workspace, activeOneshot: active });
    const update = pick(tools, "update_oneshot");
    await pick(tools, "save_session").execute({ title: "Abbey", content: "Scribe's plan." });
    const path = active.current!.path;
    await oneshots.writeText(path, (await oneshots.readText(path))!.text.replace("Scribe's plan.", "My own ending."));

    expect(await update.execute({ content: "Scribe's second plan." })).toContain("read_oneshot");
    expect((await findOneshot(oneshots, "abbey"))!.body).toBe("My own ending.");

    await pick(tools, "read_oneshot").execute({ document: "abbey" });
    expect(await update.execute({ content: "\nBoth endings.\n" })).toContain("Updated saved one-shot");
    expect(await update.execute({ content: "Both, polished." })).toContain("Updated saved one-shot");
    expect((await findOneshot(oneshots, "abbey"))!.body).toBe("Both, polished.");
  });

  test("deleted meanwhile, it isn't brought back", async () => {
    const { oneshots } = workspace;
    const path = await saveOneshot(oneshots, { title: "Abbey", content: "Plan." });
    const active: ActiveOneshot = { current: await findOneshot(oneshots, "abbey") };
    await oneshots.remove(path);
    const update = pick(toolsFor("oneshot", { workspace, activeOneshot: active }), "update_oneshot");
    await expect(Promise.resolve(update.execute({ content: "Back." }))).rejects.toThrow("doesn't exist");
    expect(await oneshots.readText(path)).toBeNull();
  });
});
