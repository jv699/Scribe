/**
 * Exports the active one-shot as a printable PDF, `<slug>.pdf` beside the
 * plan, with its full-page map (if one has been drawn) on a landscape page at
 * the end. The PDF is a printout of the saved markdown, which stays the real
 * copy, so a plan must be saved (or opened) first. `/pdf` in the Drafting
 * Table runs the same export directly, without a model turn.
 */
import { renderPlanPdf, type MarkdownRenderer } from "../../pdf.ts";
import { errorMessage, plural } from "../../format.ts";
import { readOneshotMap, writeOneshotPdf, type SavedOneshot } from "../../store/oneshots.ts";
import { abbreviateHome } from "../../store/settings.ts";
import { activePlan, PLAN_UNSAVED, planMissing, planTitle, type ActivePlan } from "./shared.ts";
import type { ActiveOneshot, ToolSpec } from "./types.ts";

export type PdfExport =
  | { ok: true; plan: SavedOneshot; path: string; pages: number; withMap: boolean }
  | Extract<ActivePlan, { ok: false }>;

/**
 * Renders the active plan as it is on disk (re-read, so edits made outside
 * the app are printed) and writes its PDF. Throws when a file Scribe didn't
 * make is in the way.
 */
export async function exportActivePdf(
  oneshotsDir: string,
  active: ActiveOneshot,
  renderMarkdown: MarkdownRenderer,
): Promise<PdfExport> {
  const found = await activePlan(oneshotsDir, active);
  if (!found.ok) return found;
  const { plan } = found;
  const map = await readOneshotMap(plan);
  const pdf = renderPlanPdf({
    title: planTitle(plan),
    body: plan.body,
    slug: plan.slug,
    ...(map ? { map } : {}),
    ...(plan.data["system"] ? { subtitle: plan.data["system"] } : {}),
  }, renderMarkdown);
  const path = await writeOneshotPdf(plan, pdf.bytes);
  return { ok: true, plan, path, pages: pdf.pages, withMap: map !== null };
}

/** "3 pages, including the map" — shared wording for the tool and /pdf. */
export function describePdf(result: Extract<PdfExport, { ok: true }>): string {
  return `${abbreviateHome(result.path)} (${plural(result.pages, "page")}${result.withMap ? ", including the map" : ""})`;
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
  create({ oneshotsDir, activeOneshot, renderMarkdown }) {
    if (!oneshotsDir || !activeOneshot || !renderMarkdown) return null;
    return {
      definition: exportPdfTool.definition,
      execute: async () => {
        let result: PdfExport;
        try {
          result = await exportActivePdf(oneshotsDir, activeOneshot, renderMarkdown);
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
