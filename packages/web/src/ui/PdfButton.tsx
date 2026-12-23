/**
 * Downloads a saved plan as a printable PDF, the one `/pdf` makes in the
 * terminal app. It is made here in the browser and goes straight to the
 * user's downloads: nothing is added to their account.
 */
import { printPlan } from "@scribe/core/agent/tools/export-pdf.ts";
import type { SavedOneshot } from "@scribe/core/store/oneshots.ts";
import { webMarkdown } from "../platform/markdown.ts";
import { IconAction } from "./IconAction.tsx";
import { saveFile } from "./save-file.ts";

/** A page with an arrow into it. */
const DOWNLOAD_PAGE = "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M12 11v6M9.5 14.5 12 17l2.5-2.5";

export function PdfButton({ plan, map }: { plan: SavedOneshot; map: string | null }) {
  return (
    <IconAction
      label="Download plan as PDF"
      icon={DOWNLOAD_PAGE}
      done="PDF downloaded"
      failed="Couldn't make the PDF"
      run={() => saveFile(`${plan.slug}.pdf`, [printPlan(plan, map, webMarkdown).bytes], "application/pdf")}
    />
  );
}
