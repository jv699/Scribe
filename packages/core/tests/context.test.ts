import { beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  buildBenchSystemPrompt,
  buildOneshotSystemPrompt,
  buildPlanningSystemPrompt,
  buildReportSystemPrompt,
} from "../src/agent/context.ts";
import { CORE_BENCH_PROMPT, CORE_CAMPAIGN_PROMPT, CORE_ONESHOT_PROMPT } from "../src/agent/prompts.ts";
import { makeNames, oneshotSetup } from "../src/chat-setup.ts";
import { makeAskChannel } from "../src/agent/ask.ts";
import { bunMarkdown } from "./helpers/platform.ts";
import type { Campaign } from "../src/store/campaigns.ts";
import { createCharacter } from "../src/store/characters.ts";
import { readSessionNotes, type Session } from "../src/store/sessions.ts";
import type { Settings } from "../src/store/settings.ts";
import { makeMemoryWorkspace, type MemoryWorkspace } from "./helpers/memory-fs.ts";

let workspace: MemoryWorkspace;
let settings: Settings;
let campaign: Campaign;
let session: Session;

/** Instruction files live in the config store; the memory workspace reads overrides from it too. */
async function writeConfigFile(name: string, content: string): Promise<string> {
  await workspace.config.writeText(name, content);
  return name;
}

beforeEach(async () => {
  // The folders are the workspace's business; the prompts read only the overrides from settings.
  settings = { campaignsDir: "/unused", oneshotsDir: "/unused", sourcesDir: "/unused", benchDir: "/unused" };

  campaign = {
    name: "Curse of Strahd",
    system: "D&D 5e",
    shortDescription: "A gothic horror campaign.",
    description: "Gothic horror in Barovia.",
    storySoFar: "The party arrived in Vallaki.",
    planningPreferences: "Keep the pressure high.",
    created: "2026-01-01",
    nextSession: 4,
  cover: "",
    dir: "Curse of Strahd",
  };

  workspace = makeMemoryWorkspace();
  session = {
    number: 3,
    title: "The Feast of St. Andral",
    status: "planning",
    created: "2026-01-02",
    path: "Curse of Strahd/sessions/003-the-feast.md",
  };
  await workspace.campaigns.writeText(session.path, "---\nnumber: 3\n---\n# Draft\n\nThe bones are missing.\n");
});

describe("prompt assembly", () => {
  test("planning prompt is core + campaign context, with no instructions file", async () => {
    await createCharacter(workspace.campaigns, campaign, {
      name: "Ireena",
      className: "Noble",
      description: "Determined to escape Strahd.",
    });
    const prompt = await buildPlanningSystemPrompt(workspace, campaign, session, await readSessionNotes(workspace.campaigns, session), settings);
    expect(prompt).toContain(CORE_CAMPAIGN_PROMPT.trim());
    expect(prompt).toContain("Curse of Strahd");
    expect(prompt).toContain("The party arrived in Vallaki.");
    expect(prompt).toContain("The bones are missing.");
    expect(prompt).toContain("A gothic horror campaign.");
    expect(prompt).toContain("Ireena — Noble");
    expect(prompt).toContain("Determined to escape Strahd.");
    expect(prompt).toContain("Keep the pressure high.");
    expect(prompt).not.toContain("# User Instructions");
  });

  test("user instructions are appended after the campaign context", async () => {
    await writeConfigFile("instructions.md", "Always address the user as Game Master.\n");
    const prompt = await buildPlanningSystemPrompt(workspace, campaign, session, await readSessionNotes(workspace.campaigns, session), settings);

    expect(prompt).toContain("# User Instructions");
    expect(prompt).toContain("Always address the user as Game Master.");
    // Last layer wins: instructions must come after core and campaign context.
    expect(prompt.indexOf("# User Instructions")).toBeGreaterThan(prompt.indexOf("# Campaign"));
    expect(prompt.indexOf("# Campaign")).toBeGreaterThan(prompt.indexOf("You are Scribe"));
  });

  test("report prompt carries the same core, context, and instructions", async () => {
    await writeConfigFile("instructions.md", "Keep summaries to five bullets.\n");
    const prompt = await buildReportSystemPrompt(workspace, campaign, session, settings);

    expect(prompt).toContain(CORE_CAMPAIGN_PROMPT.trim());
    expect(prompt).toContain("The party arrived in Vallaki.");
    expect(prompt).toContain("append_campaign_summary");
    expect(prompt).toContain("Keep summaries to five bullets.");
  });

  test("report prompt does not advertise source tools it cannot call", async () => {
    await workspace.sources.writeBytes("5e/Rules.pdf", await readFile(join(import.meta.dir, "fixtures", "rules.pdf")));

    const report = await buildReportSystemPrompt(workspace, campaign, session, settings);
    const planning = await buildPlanningSystemPrompt(workspace, campaign, session, await readSessionNotes(workspace.campaigns, session), settings);

    expect(report).not.toContain("# Source Documents");
    expect(report).not.toContain("search_sources");
    expect(planning).toContain("# Source Documents");
    expect(planning).toContain("search_sources");
  });

  test("only the planning prompt tells the model to use generate_names", async () => {
    const report = await buildReportSystemPrompt(workspace, campaign, session, settings);
    const planning = await buildPlanningSystemPrompt(workspace, campaign, session, await readSessionNotes(workspace.campaigns, session), settings);

    expect(planning).toContain("generate_names");
    expect(report).not.toContain("generate_names");
  });

  test("one-shot prompt uses the one-shot core and its own instructions file", async () => {
    await writeConfigFile("instructions.md", "CAMPAIGN ONLY.\n");
    await writeConfigFile("oneshot-instructions.md", "Prefer four-hour adventures.\n");
    const prompt = await buildOneshotSystemPrompt(workspace, settings);

    expect(prompt).toContain(CORE_ONESHOT_PROMPT.trim());
    expect(prompt).toContain("Prefer four-hour adventures.");
    // The campaign instructions layer must not leak into one-shot mode.
    expect(prompt).not.toContain("CAMPAIGN ONLY.");
    expect(prompt).not.toContain("# Campaign");
  });

  test("without a markdown parser the agent has no PDF export and points at the download button", async () => {
    const deps = { ask: makeAskChannel(), names: makeNames(settings) };
    const withPdf = await oneshotSetup(workspace, settings, { current: null }, { ...deps, renderMarkdown: bunMarkdown });
    const without = await oneshotSetup(workspace, settings, { current: null }, deps);

    expect(withPdf.systemPrompt).toContain("export_pdf");
    expect(withPdf.tools.map((tool) => tool.definition.function.name)).toContain("export_pdf");
    expect(without.systemPrompt).not.toContain("export_pdf");
    expect(without.systemPrompt).not.toContain("/pdf");
    expect(without.systemPrompt).toContain("use the PDF button");
    expect(without.tools.map((tool) => tool.definition.function.name)).not.toContain("export_pdf");
    // Everything else about saving and maps is unchanged.
    expect(without.systemPrompt).toContain("save_session");
    expect(without.systemPrompt).toContain("draw_map");
  });

  test("bench prompt forbids questions, keeps the one-shot craft and instructions, and ignores overrides", async () => {
    await writeConfigFile("oneshot-instructions.md", "Prefer four-hour adventures.\n");
    // Every model must see the same core: the bench never asks for an override.
    let askedForOverride = false;
    const prompt = await buildBenchSystemPrompt({
      ...workspace,
      readPromptOverride: async () => {
        askedForOverride = true;
        return "You are a terse assistant.\n";
      },
    });
    expect(askedForOverride).toBe(false);

    expect(prompt).toContain(CORE_BENCH_PROMPT.trim());
    expect(prompt).toContain("Do not ask the user anything.");
    expect(prompt).toContain("Making plans runnable:");
    expect(prompt).toContain("Prefer four-hour adventures.");
    expect(prompt).not.toContain("You are a terse assistant.");
    // Nothing to save with, so none of the saving rules.
    expect(prompt).not.toContain("save_session");
    expect(prompt).not.toContain("ask_user");
  });

  test("override replaces the core but keeps context and instructions", async () => {
    const overridePath = await writeConfigFile("my-core.md", "You are a terse assistant.\n");
    await writeConfigFile("instructions.md", "Always address the user as Game Master.\n");

    const prompt = await buildPlanningSystemPrompt(workspace, campaign, session, await readSessionNotes(workspace.campaigns, session), {
      ...settings,
      systemPromptOverride: overridePath,
    });

    expect(prompt).toContain("You are a terse assistant.");
    expect(prompt).not.toContain("You are Scribe");
    expect(prompt).toContain("Curse of Strahd");
    expect(prompt).toContain("Always address the user as Game Master.");
  });

  test("an unreadable override falls back to the built-in core", async () => {
    const prompt = await buildPlanningSystemPrompt(workspace, campaign, session, await readSessionNotes(workspace.campaigns, session), {
      ...settings,
      systemPromptOverride: "does-not-exist.md",
    });
    expect(prompt).toContain(CORE_CAMPAIGN_PROMPT.trim());
  });
});
