/**
 * Prompts are assembled in precedence order: code-owned core, mode context,
 * then user instructions. Core overrides replace only the first layer.
 */
import { baseName, type ScribeFs, type Workspace } from "../platform/fs.ts";
import type { Campaign } from "../store/campaigns.ts";
import { listCharacters } from "../store/characters.ts";
import { loadInstructions, loadOneshotInstructions, loadPromptOverride } from "../store/instructions.ts";
import type { Session } from "../store/sessions.ts";
import type { Settings } from "../store/settings.ts";
import { listSources } from "../store/sources.ts";
import {
  CORE_BENCH_PROMPT,
  CORE_CAMPAIGN_PROMPT,
  NAMING_RULE,
  oneshotCorePrompt,
} from "./prompts.ts";

/** Omit the source section when no library is configured or indexed. */
async function sourcesSection(sources: ScribeFs): Promise<string> {
  const docs = await listSources(sources);
  if (docs.length === 0) return "";

  const bySystem = new Map<string, string[]>();
  for (const doc of docs) {
    const titles = bySystem.get(doc.system);
    if (titles) titles.push(doc.title);
    else bySystem.set(doc.system, [doc.title]);
  }

  const lines: string[] = [];
  for (const [system, titles] of bySystem) {
    lines.push(`- ${system}: ${titles.join(", ")}`);
  }

  return `
# Source Documents

The user has these reference PDFs available. Consult them via search_sources
for system-specific rules rather than inventing them.

${lines.join("\n")}
`;
}

async function core(workspace: Workspace, builtIn: string, overridePath: string | undefined): Promise<string> {
  return (await loadPromptOverride(workspace, overridePath)) ?? builtIn;
}

function instructionsSection(text: string): string {
  if (text.trim() === "") return "";
  return `
# User Instructions

The user configured these preferences. Follow them for tone, style, and table
house rules. They do not replace the rules above.

${text.trim()}
`;
}

async function campaignSection(campaigns: ScribeFs, campaign: Campaign): Promise<string> {
  const characters = await listCharacters(campaigns, campaign);
  const party = characters.length === 0
    ? "(none saved)"
    : characters
        .map((character) => {
          const className = character.className ? ` — ${character.className}` : "";
          const description = character.description ? `\n${character.description}` : "";
          return `### ${character.name}${className}${description}`;
        })
        .join("\n\n");
  return `
# Campaign

Name: ${campaign.name}
System: ${campaign.system || "(not set)"}

## Description

${campaign.shortDescription.trim() || "(none)"}

## Background

${campaign.description.trim() || "(none)"}

## The Story So Far

${campaign.storySoFar.trim() || "(nothing yet)"}

## Party Characters

${party}

## Planning Preferences

${campaign.planningPreferences.trim() || "(none)"}
`;
}

/** Report mode omits sources because it has no source tools. */
async function campaignLayers(
  workspace: Workspace,
  settings: Settings,
  includeSources: boolean,
): Promise<{ base: string; sources: string; instructions: string }> {
  const base = await core(workspace, CORE_CAMPAIGN_PROMPT, settings.systemPromptOverride);
  const sources = includeSources ? await sourcesSection(workspace.sources) : "";
  const instructions = instructionsSection(await loadInstructions(workspace.config));
  return { base, sources, instructions };
}

export async function buildPlanningSystemPrompt(
  workspace: Workspace,
  campaign: Campaign,
  session: Session,
  /** The session's notes as they are now; its caller also tells the tools what the prompt shows. */
  notes: string,
  settings: Settings,
): Promise<string> {
  const { base, sources, instructions } = await campaignLayers(workspace, settings, true);

  return `${base}${await campaignSection(workspace.campaigns, campaign)}${sources}

# Current Session

You are planning session ${session.number} — "${session.title}".
Its notes file is ${baseName(session.path)}.

${NAMING_RULE}
Current notes:
${notes.trim() || "(empty)"}
${instructions}`;
}

export async function buildReportSystemPrompt(
  workspace: Workspace,
  campaign: Campaign,
  session: Session,
  settings: Settings,
): Promise<string> {
  const { base, instructions } = await campaignLayers(workspace, settings, false);

  return `${base}${await campaignSection(workspace.campaigns, campaign)}

# Session Report

The user just played session ${session.number} — "${session.title}".
Ask what happened (they can give you the highlights), then append a concise
summary of the session's events to the campaign's story so far using the
append_campaign_summary tool. The summary should record what the party did and
anything that will matter for future sessions.
${instructions}`;
}

/** `unattended` (print mode) uses the core that delivers a finished plan instead of exploring one. */
export async function buildOneshotSystemPrompt(
  workspace: Workspace,
  settings: Settings,
  /** `unattended` for print mode; `pdf: false` where there is no PDF export (see `oneshotCorePrompt`). */
  options: { unattended?: boolean; pdf?: boolean } = {},
): Promise<string> {
  const base = await core(workspace, oneshotCorePrompt(options), settings.oneshotPromptOverride);
  const sources = await sourcesSection(workspace.sources);
  const instructions = instructionsSection(await loadOneshotInstructions(workspace.config));
  return `${base}${sources}${instructions}`;
}

/**
 * ScribeBench shares the one-shot user instructions (house rules apply to any
 * plan) but takes no override file: every model must see the same core.
 */
export async function buildBenchSystemPrompt(workspace: Workspace): Promise<string> {
  const sources = await sourcesSection(workspace.sources);
  const instructions = instructionsSection(await loadOneshotInstructions(workspace.config));
  return `${CORE_BENCH_PROMPT}${sources}${instructions}`;
}
