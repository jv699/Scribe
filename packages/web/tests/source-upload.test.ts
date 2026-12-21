import { describe, expect, test } from "bun:test";
import { listSources, searchSources } from "@scribe/core/store/sources.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import { openSpaceWorkspace } from "../src/platform/atproto-fs.ts";
import type { ExtractPdf } from "../src/sources/extract.ts";
import { extractFailure, isExtractReply } from "../src/sources/messages.ts";
import { pdfProblem, uploadSource } from "../src/sources/upload.ts";
import { makeFakeSpace } from "./helpers/fake-space.ts";

/** Stands in for the worker: "reads" the file's text as one page per line. */
const fakeExtract: ExtractPdf = async (file, onProgress) => {
  const pages = (await file.text()).split("\n");
  pages.forEach((_, i) => onProgress(i + 1, pages.length));
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return { sha256, size: file.size, pages };
};

const pdf = (name: string, text: string) => new File([text], name, { type: "application/pdf" });

describe("uploading a source", () => {
  test("refuses what isn't a PDF, an empty file, and a PDF with no text", async () => {
    const fs = makeMemoryWorkspace().sources;
    expect(pdfProblem({ name: "notes.txt", type: "text/plain", size: 3 })).toBe("notes.txt isn't a PDF.");
    expect(pdfProblem({ name: "x.PDF", type: "", size: 0 })).toBe("x.PDF is empty.");
    expect(pdfProblem({ name: "scan", type: "application/pdf", size: 9 })).toBeNull();
    await expect(uploadSource(fs, { file: pdf("scan.pdf", " \n "), system: "Knave" }, { extract: fakeExtract })).rejects.toThrow(
      "No text found in scan.pdf",
    );
    expect(await listSources(fs)).toEqual([]);
  });

  test("saves the text, reports progress, and skips an identical re-upload", async () => {
    const fs = makeMemoryWorkspace().sources;
    const progress: string[] = [];
    const first = await uploadSource(fs, { file: pdf("Core.pdf", "Torches burn\nGrapple checks"), system: "Shadowdark" }, {
      extract: fakeExtract,
      onProgress: (done, total) => progress.push(`${done}/${total}`),
    });
    expect(progress).toEqual(["1/2", "2/2"]);
    expect(first).toMatchObject({ kind: "saved", replaced: false, doc: { slug: "core", pages: 2, system: "Shadowdark" } });

    const same = await uploadSource(fs, { file: pdf("Core.pdf", "Torches burn\nGrapple checks"), system: "Shadowdark" }, { extract: fakeExtract });
    expect(same.kind).toBe("unchanged");

    const changed = await uploadSource(fs, { file: pdf("Core.pdf", "Torches burn\nGrapple checks\nErrata"), system: "Shadowdark" }, { extract: fakeExtract });
    expect(changed).toMatchObject({ kind: "saved", replaced: true, doc: { slug: "core", pages: 3 } });

    // The same name in another system is another book.
    const other = await uploadSource(fs, { file: pdf("Core.pdf", "Knave rules"), system: "Knave" }, { extract: fakeExtract });
    expect(other).toMatchObject({ kind: "saved", replaced: false, doc: { system: "Knave", cachePath: "Knave/extracted/core.md" } });
    // Slugs are unique across the library and named for the system when a title repeats.
    expect((await listSources(fs)).map((doc) => [doc.system, doc.slug])).toEqual([
      ["Knave", "knave-core"],
      ["Shadowdark", "core"],
    ]);
  });

  test("an unchanged re-upload stops at the hash; a re-upload typed in another case replaces", async () => {
    const fs = makeMemoryWorkspace().sources;
    const file = () => pdf("Core.pdf", "Torches burn\nGrapple checks");
    await uploadSource(fs, { file: file(), system: "Shadowdark" }, { extract: fakeExtract });

    const asked: (string | undefined)[] = [];
    const hashOnly: ExtractPdf = async (f, onProgress, signal, unlessSha256) => {
      asked.push(unlessSha256);
      const read = await fakeExtract(f, onProgress, signal);
      return read.sha256 === unlessSha256 ? { ...read, pages: null } : read;
    };
    const same = await uploadSource(fs, { file: file(), system: "shadowdark" }, { extract: hashOnly });
    expect(same.kind).toBe("unchanged");
    expect(asked[0]).toMatch(/^[0-9a-f]{64}$/);

    const changed = await uploadSource(fs, { file: pdf("Core.pdf", "Errata"), system: "SHADOWDARK" }, { extract: hashOnly });
    expect(changed).toMatchObject({ kind: "saved", replaced: true, doc: { system: "Shadowdark", slug: "core", pages: 1 } });
    expect(await listSources(fs)).toHaveLength(1);
  });

  test("password-protected and damaged PDFs say so", () => {
    const named = (name: string) => Object.assign(new Error("No password given"), { name });
    expect(extractFailure(named("PasswordException"), "Core.pdf")).toBe(
      "Core.pdf is password-protected. Save a copy without the password and upload that.",
    );
    expect(extractFailure(named("InvalidPDFException"), "Core.pdf")).toContain("may be damaged");
    expect(extractFailure(new Error("boom"), "Core.pdf")).toBe("boom");
  });

  test("an upload on one device is searchable on another", async () => {
    const space = makeFakeSpace();
    const here = await openSpaceWorkspace(space);
    await uploadSource(here.workspace.sources, { file: pdf("Core.pdf", "Torches burn for an hour\nA grapple check uses STR"), system: "Shadowdark" }, { extract: fakeExtract });

    const there = await openSpaceWorkspace(space);
    const hits = await searchSources(there.workspace.sources, "grapple");
    expect(hits[0]).toMatchObject({ page: 2, doc: { title: "Core", system: "Shadowdark", origin: "upload" } });
  });

  test("messages without Scribe's type (pdf.js's own) are ignored", () => {
    expect(isExtractReply({ type: "ready" })).toBe(false);
    expect(isExtractReply(null)).toBe(false);
    expect(isExtractReply({ type: "scribe-progress", done: 1, total: 2 })).toBe(true);
  });
});
