import { describe, expect, test } from "bun:test";
import { listSources, removeUploadedSource, type SourceDoc } from "@scribe/core/store/sources.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import type { ExtractPdf } from "../src/sources/extract.ts";
import { UPLOAD_LEAVE, docDetails, groupBySystem, systemProblem, uploadLeaveQuestions } from "../src/sources/library.ts";
import { runUploads, statusText, statusTone, type UploadItem } from "../src/sources/queue.ts";

/** Stands in for the worker: one page per line of the file's text. */
const fakeExtract: ExtractPdf = async (file, onProgress, signal) => {
  if (signal?.aborted) throw signal.reason;
  const pages = (await file.text()).split("\n");
  pages.forEach((_, i) => onProgress(i + 1, pages.length));
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return { sha256, size: file.size, pages };
};

const pdf = (name: string, text: string) => new File([text], name, { type: "application/pdf" });

const statuses = (items: readonly UploadItem[]) => items.map((item) => [item.name, statusText(item.status)]);

const doc = (fields: Partial<SourceDoc>): SourceDoc => ({
  slug: "x",
  title: "X",
  system: "Unsorted",
  origin: "upload",
  pdfPath: "",
  cachePath: "extracted/x.md",
  pages: 1,
  size: 0,
  modified: "",
  ...fields,
});

describe("the upload queue", () => {
  test("uploads in order, reporting each file's progress and outcome", async () => {
    const fs = makeMemoryWorkspace().sources;
    const seen: string[] = [];
    let saved = 0;
    const final = await runUploads(fs, [pdf("Core.pdf", "Torches\nGrapple"), pdf("Bestiary.pdf", "Goblins")], "Shadowdark", {
      extract: fakeExtract,
      onChange: (items) => seen.push(statusText(items[0]!.status)),
      onSaved: () => saved++,
    });
    expect(statuses(final)).toEqual([
      ["Core.pdf", "Added"],
      ["Bestiary.pdf", "Added"],
    ]);
    expect(seen.slice(0, 5)).toEqual(["Waiting", "Reading…", "Reading page 1 of 2", "Reading page 2 of 2", "Saving…"]);
    expect(saved).toBe(2);
    expect((await listSources(fs)).map((d) => d.title)).toEqual(["Bestiary", "Core"]);

    const again = await runUploads(fs, [pdf("Core.pdf", "Torches\nGrapple"), pdf("Bestiary.pdf", "Goblins\nOrcs")], "Shadowdark", {
      extract: fakeExtract,
      onChange: () => {},
      onSaved: () => saved++,
    });
    expect(statuses(again)).toEqual([
      ["Core.pdf", "Already in your library — nothing changed"],
      ["Bestiary.pdf", "Replaced the earlier upload"],
    ]);
    expect(saved).toBe(3);
  });

  test("a wrong file fails at once without being read, and a failed file doesn't stop the next", async () => {
    const fs = makeMemoryWorkspace().sources;
    const read: string[] = [];
    const extract: ExtractPdf = (file, onProgress, signal) => {
      read.push(file.name);
      return fakeExtract(file, onProgress, signal);
    };
    let first: UploadItem[] = [];
    const final = await runUploads(
      fs,
      [new File(["hi"], "notes.txt", { type: "text/plain" }), pdf("Scan.pdf", " "), pdf("Core.pdf", "Rules")],
      "",
      { extract, onChange: (items) => (first.length === 0 ? (first = items) : undefined) },
    );
    expect(statusText(first[0]!.status)).toBe("notes.txt isn't a PDF.");
    expect(read).toEqual(["Scan.pdf", "Core.pdf"]);
    expect(final.map((item) => statusTone(item.status))).toEqual(["error", "error", "ok"]);
    expect(statusText(final[1]!.status)).toContain("No text found in Scan.pdf");
    expect((await listSources(fs)).map((d) => [d.system, d.title])).toEqual([["Unsorted", "Core"]]);
  });

  test("stopping ends the file being read and leaves the rest unstarted; what was added stays", async () => {
    const fs = makeMemoryWorkspace().sources;
    const controller = new AbortController();
    const extract: ExtractPdf = async (file, onProgress, signal) => {
      if (file.name !== "Second.pdf") return fakeExtract(file, onProgress, signal);
      onProgress(1, 300);
      controller.abort();
      throw signal?.reason;
    };
    const final = await runUploads(fs, [pdf("First.pdf", "One"), pdf("Second.pdf", "Two"), pdf("Third.pdf", "Three")], "Knave", {
      extract,
      signal: controller.signal,
      onChange: () => {},
    });
    expect(statuses(final)).toEqual([
      ["First.pdf", "Added"],
      ["Second.pdf", "Stopped"],
      ["Third.pdf", "Not started"],
    ]);
    expect((await listSources(fs)).map((d) => d.title)).toEqual(["First"]);
  });

  test("each save is handed over as it begins, so signing out can wait for it; reading isn't", async () => {
    const fs = makeMemoryWorkspace().sources;
    const stages: string[] = [];
    let status = "";
    await runUploads(fs, [pdf("Core.pdf", "Rules"), pdf("Scan.pdf", " ")], "", {
      extract: fakeExtract,
      onChange: (items) => (status = statusText(items[0]!.status)),
      land: async (save) => {
        stages.push(status);
        const saved = await save;
        stages.push(`${(await listSources(fs)).length} saved`);
        return saved;
      },
    });
    expect(stages).toEqual(["Saving…", "1 saved"]);
  });

  test("a bad system name fails each file with the store's reason", async () => {
    const fs = makeMemoryWorkspace().sources;
    expect(systemProblem("extracted")).toContain("can't be a system name");
    expect(systemProblem("")).toBeNull();
    const final = await runUploads(fs, [pdf("Core.pdf", "Rules")], "extracted", { extract: fakeExtract, onChange: () => {} });
    expect(statusText(final[0]!.status)).toContain("can't be a system name");
  });
});

describe("the library", () => {
  test("groups documents by system, both sorted", () => {
    const groups = groupBySystem([
      doc({ title: "Monsters", system: "Shadowdark" }),
      doc({ title: "Core", system: "Shadowdark" }),
      doc({ title: "Rules", system: "Knave" }),
    ]);
    expect(groups.map((g) => [g.system, g.docs.map((d) => d.title)])).toEqual([
      ["Knave", ["Rules"]],
      ["Shadowdark", ["Core", "Monsters"]],
    ]);
  });

  test("describes an upload by its file and size, a PDF by where it lives", () => {
    expect(docDetails(doc({ pages: 12, sourceName: "Core Rules.pdf", size: 4_200_000 }))).toBe(
      "12 pages · uploaded from Core Rules.pdf, 4.2 MB",
    );
    expect(docDetails(doc({ origin: "pdf", pages: 0, pdfPath: "5e/PHB.pdf" }))).toBe("not read yet · PDF from the terminal app");
  });

  test("an upload removed is gone from the list; a PDF-backed one can't be removed here", async () => {
    const fs = makeMemoryWorkspace().sources;
    await runUploads(fs, [pdf("Core.pdf", "Rules")], "Knave", { extract: fakeExtract, onChange: () => {} });
    const [core] = await listSources(fs);
    await removeUploadedSource(fs, core!);
    expect(await listSources(fs)).toEqual([]);
    await expect(removeUploadedSource(fs, doc({ origin: "pdf", title: "PHB" }))).rejects.toThrow("not an upload");
  });

  test("leaving asks only while an upload runs", () => {
    expect(uploadLeaveQuestions(true)).toEqual([UPLOAD_LEAVE]);
    expect(uploadLeaveQuestions(false)).toEqual([]);
  });
});
