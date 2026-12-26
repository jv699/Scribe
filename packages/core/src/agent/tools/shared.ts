import type { ScribeFs } from "../../platform/fs.ts";
import { loadCampaign, type Campaign } from "../../store/campaigns.ts";
import { findOneshot, type SavedOneshot } from "../../store/oneshots.ts";
import { listSessions, type Session } from "../../store/sessions.ts";
import type { ActiveOneshot } from "./types.ts";

export function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value : "";
}

/** Accept numeric strings because models emit them despite the schema. */
export function numberArg(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

/** Accept "true"/"false" because models emit strings despite the schema. */
export function boolArg(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

/** Re-read from disk so the agent sees its own writes within a turn. */
export async function findSession(campaigns: ScribeFs, campaignDir: string, number: number): Promise<Session | null> {
  if (!Number.isInteger(number) || number <= 0) return null;
  const campaign = await loadCampaign(campaigns, campaignDir);
  if (!campaign) return null;
  const sessions = await listSessions(campaigns, campaign);
  return sessions.find((s) => s.number === number) ?? null;
}

export async function freshCampaign(campaigns: ScribeFs, campaign: Campaign): Promise<Campaign> {
  return (await loadCampaign(campaigns, campaign.dir)) ?? campaign;
}

/**
 * Make `plan` the one the tools and commands act on. Null when the
 * conversation it belonged to is cleared: /save updates the active plan, so
 * one left behind would be replaced by whatever is planned next.
 */
export function setActivePlan(active: ActiveOneshot, plan: SavedOneshot | null): void {
  active.current = plan;
  active.onChange?.(plan);
}

/** A write refused because the user, or another chat, edited the file after the model last read it. */
export function changedSinceRead(what: string, readTool: string): string {
  return `(not written: ${what} changed since your last read. Read again with ${readTool}, keep what was changed, and then write)`;
}

/** The Drafting Table's active plan, or why there isn't one to act on. */
export type ActivePlan =
  | { ok: true; plan: SavedOneshot }
  | { ok: false; problem: "unsaved" }
  | { ok: false; problem: "missing"; name: string };

/**
 * Re-reads the active plan from disk, so whatever acts on it (a map, a PDF)
 * sees edits made outside the app and notices a plan deleted under it.
 */
export async function activePlan(oneshots: ScribeFs, active: ActiveOneshot): Promise<ActivePlan> {
  const current = active.current;
  if (!current) return { ok: false, problem: "unsaved" };
  const plan = await findOneshot(oneshots, current.slug);
  return plan ? { ok: true, plan } : { ok: false, problem: "missing", name: current.displayName };
}

/** A plan's title for anything drawn or printed from it: its own, or its file's name. */
export function planTitle(plan: SavedOneshot): string {
  return plan.data["title"] || plan.displayName;
}

/** For tool results only: it names tools, which mean nothing to the user. */
export const PLAN_UNSAVED = "save the plan with save_session, or open one with read_oneshot, first";

/** For tool results and the user's command notices alike. */
export function planMissing(name: string): string {
  return `"${name}" is no longer in the one-shots folder`;
}
