/**
 * Exports the active one-shot as a printable PDF, `<slug>.pdf` beside the
 * plan, with its full-page map (if one has been drawn) on a landscape page at
 * the end. The PDF is a printout of the saved markdown, which stays the real
 * copy, so a plan must be saved (or opened) first. `/pdf` in the Drafting
 * Table runs the same export directly, without a model turn.
 */
import { renderPlanPdf, type MarkdownRenderer, type PlanPdf } from "../../pdf.ts";
import type { ScribeFs } from "../../platform/fs.ts";
import { errorMessage, plural } from "../../format.ts";
import { readOneshotMap, writeOneshotPdf, type SavedOneshot } from "../../store/oneshots.ts";
import { activePlan, PLAN_UNSAVED, planMissing, planTitle, type ActivePlan } from "./shared.ts";
import type { ActiveOneshot, ToolSpec } from "./types.ts";

export type PdfExport =
  /** `where` is the PDF's location for people (the store's `describe`). */
  | { ok: true; plan: SavedOneshot; where: string; pages: number; withMap: boolean }
  | Extract<ActivePlan, { ok: false }>;

/** A saved plan's printout, with its drawn map if it has one: the same whoever asks for it. */
export function printPlan(plan: SavedOneshot, map: string | null, renderMarkdown: MarkdownRenderer): PlanPdf {
  return renderPlanPdf({
    title: planTitle(plan),
    body: plan.body,
    slug: plan.slug,
    ...(map ? { map } : {}),
    ...(plan.data["system"] ? { subtitle: plan.data["system"] } : {}),
  }, renderMarkdown);
}

/**
 * Renders the active plan as it is on disk (re-read, so edits made outside
 * the app are printed) and writes its PDF. Throws when a file Scribe didn't
 * make is in the way.
 */
export async function exportActivePdf(
  oneshots: ScribeFs,
  active: ActiveOneshot,
  renderMarkdown: MarkdownRenderer,
): Promise<PdfExport> {
  const found = await activePlan(oneshots, active);
  if (!found.ok) return found;
  const { plan } = found;
  const map = await readOneshotMap(oneshots, plan);
  const pdf = printPlan(plan, map, renderMarkdown);
  const path = await writeOneshotPdf(oneshots, plan, pdf.bytes);
  return { ok: true, plan, where: oneshots.describe(path), pages: pdf.pages, withMap: map !== null };
}

/** "3 pages, including the map" — shared wording for the tool and /pdf. */
export function describePdf(result: Extract<PdfExport, { ok: true }>): string {
  return `${result.where} (${plural(result.pages, "page")}${result.withMap ? ", including the map" : ""})`;
}

export const exportPdfTool: ToolSpec = {
  name: "export_pdf",
  label: "Making the PDF",
  pastLabel: "Made the PDF",
  definition: {
    type: "function",
    function: {
      name: "export_pdf",
      description:
        "Make a printable PDF of the saved one-shot selected by read_oneshot or save_session, saved beside the " +
        "plan as a US Letter PDF. Its full-page map, if one has been drawn, is included on its own page. The PDF " +
        "is made from the saved markdown, so save any changes first; call again to refresh it after edits.",
      parameters: { type: "object", properties: {} },
    },
  },
  create({ workspace, activeOneshot, renderMarkdown }) {
    if (!workspace || !activeOneshot || !renderMarkdown) return null;
    const { oneshots } = workspace;
    return {
      definition: exportPdfTool.definition,
      execute: async () => {
        let result: PdfExport;
        try {
          result = await exportActivePdf(oneshots, activeOneshot, renderMarkdown);
        } catch (error) {
          return `(no PDF made: ${errorMessage(error)})`;
        }
        if (!result.ok) {
          return `(no PDF made: ${result.problem === "unsaved" ? PLAN_UNSAVED : planMissing(result.name)})`;
        }
        return `Saved a PDF of "${result.plan.displayName}" to ${describePdf(result)}. Tell the user where it is.`;
      },
    };
  },
};
