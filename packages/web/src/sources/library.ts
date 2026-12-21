/**
 * The Sources page's library, with no DOM: documents grouped by system, how
 * each is described, and the wording of the page's questions. `ui/Sources.tsx`
 * renders these.
 */
import { formatBytes, plural } from "@scribe/core/format.ts";
import { uploadFolder, type SourceDoc } from "@scribe/core/store/sources.ts";

export interface SystemGroup {
  system: string;
  docs: SourceDoc[];
}

/** Documents by system, systems and titles in alphabetical order. */
export function groupBySystem(docs: readonly SourceDoc[]): SystemGroup[] {
  const groups = new Map<string, SourceDoc[]>();
  for (const doc of docs) {
    const group = groups.get(doc.system);
    if (group) group.push(doc);
    else groups.set(doc.system, [doc]);
  }
  return Array.from(groups, ([system, list]) => ({ system, docs: [...list].sort((a, b) => a.title.localeCompare(b.title)) })).sort(
    (a, b) => a.system.localeCompare(b.system),
  );
}

/** One line under a document's title: its pages and where it came from. */
export function docDetails(doc: SourceDoc): string {
  const pages = doc.pages > 0 ? plural(doc.pages, "page") : "not read yet";
  if (doc.origin === "upload") {
    const from = doc.sourceName ? `${doc.sourceName}, ${formatBytes(doc.size)}` : formatBytes(doc.size);
    return `${pages} · uploaded from ${from}`;
  }
  return `${pages} · PDF from the terminal app`;
}

/** Why a typed system name can't hold uploads, or null ("" is fine: Unsorted). */
export function systemProblem(system: string): string | null {
  try {
    uploadFolder(system);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Asked before removing an upload. */
export function removeQuestion(doc: SourceDoc): string {
  return `Remove "${doc.title}"? Its text is deleted from your Scribe space, so chats can no longer search it. The PDF on your device isn't touched.`;
}

/** Asked before leaving the page while an upload runs. */
export const UPLOAD_LEAVE = "An upload is still running. Leave and stop it? Files already added are kept.";

export function uploadLeaveQuestions(running: boolean): string[] {
  return running ? [UPLOAD_LEAVE] : [];
}
