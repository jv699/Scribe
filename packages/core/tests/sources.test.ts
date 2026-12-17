/**
 * The source library on the memory backend. The node backend's own cases
 * (symlinks at the cache, a symlinked extracted/ folder) live beside it, in
 * packages/tui/tests/store-node.test.ts.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  extractPdfPages,
  extractPdfPagesFrom,
  indexSources,
  listSources,
  listSystems,
  readSourcePages,
  removeUploadedSource,
  resolveUploadFolder,
  saveUploadedSource,
  searchSources,
  uploadFolder,
  type SourceUpload,
} from "../src/store/sources.ts";
import { parseFrontmatter } from "../src/store/frontmatter.ts";
import { makeMemoryWorkspace, type MemoryFs } from "./helpers/memory-fs.ts";
import { namesIn, textOf } from "./helpers/store-contract.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const RULES_PDF = join(FIXTURES, "rules.pdf");
const BESTIARY_PDF = join(FIXTURES, "bestiary.pdf");

const RULES = new Uint8Array(await readFile(RULES_PDF));
const BESTIARY = new Uint8Array(await readFile(BESTIARY_PDF));

/** The sources store. */
let fs: MemoryFs;

beforeEach(() => {
  fs = makeMemoryWorkspace().sources;
});

/** Build a small uncompressed multi-page PDF, one line of text per page. */
function buildPdf(pages: string[]): Buffer {
  const pageObjStart = 3;
  const contentObjStart = pageObjStart + pages.length;
  const fontObjNum = contentObjStart + pages.length;
  const kids = pages.map((_, i) => `${pageObjStart + i} 0 R`).join(" ");

  const objs: string[] = [
    `1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj`,
    `2 0 obj<</Type/Pages/Kids[${kids}]/Count ${pages.length}>>endobj`,
  ];
  pages.forEach((_, i) => {
    const pageNum = pageObjStart + i;
    const contentNum = contentObjStart + i;
    objs.push(
      `${pageNum} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 150]/Contents ${contentNum} 0 R/Resources<</Font<</F1 ${fontObjNum} 0 R>>>>>>endobj`,
    );
  });
  pages.forEach((text, i) => {
    const contentNum = contentObjStart + i;
    const stream = `BT /F1 12 Tf 20 100 Td (${text.replace(/[()\\]/g, "")}) Tj ET`;
    objs.push(`${contentNum} 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream\nendobj`);
  });
  objs.push(`${fontObjNum} 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj`);

  return Buffer.from(`%PDF-1.4\n${objs.join("\n")}\ntrailer<</Root 1 0 R>>`, "latin1");
}

describe("discovery", () => {
  test("finds PDFs nested under system folders", async () => {
    await fs.makeDir("Shadowdark");
    await fs.writeBytes("Shadowdark/rules.pdf", RULES);
    await fs.makeDir("Knave");
    await fs.writeBytes("Knave/bestiary.pdf", BESTIARY);

    const docs = await listSources(fs);
    expect(docs).toHaveLength(2);
    const bySystem = Object.fromEntries(docs.map((d) => [d.title, d.system]));
    expect(bySystem["rules"]).toBe("Shadowdark");
    expect(bySystem["bestiary"]).toBe("Knave");

    expect((await listSystems(fs)).sort()).toEqual(["Knave", "Shadowdark"]);
  });

  test("loose PDFs at the top level get system Unsorted", async () => {
    await fs.writeBytes("rules.pdf", RULES);
    const docs = await listSources(fs);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.system).toBe("Unsorted");
    expect(await listSystems(fs)).toEqual(["Unsorted"]);
  });

  test("extracted/ and dotfolders are skipped", async () => {
    await fs.makeDir("Shadowdark/extracted");
    await fs.writeBytes("Shadowdark/rules.pdf", RULES);
    // A stray PDF sitting inside extracted/ must not be picked up as a document.
    await fs.writeBytes("Shadowdark/extracted/sneaky.pdf", BESTIARY);
    await fs.makeDir(".hidden");
    await fs.writeBytes(".hidden/bestiary.pdf", BESTIARY);

    const docs = await listSources(fs);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.title).toBe("rules");
    expect(await listSystems(fs)).toEqual(["Shadowdark"]);
  });

  test("empty folders are ignored", async () => {
    await fs.makeDir("EmptySystem");
    expect(await listSources(fs)).toHaveLength(0);
    expect(await listSystems(fs)).toEqual([]);
  });

  test("listSources does not trigger extraction — pages is 0 with no cache", async () => {
    await fs.writeBytes("rules.pdf", RULES);
    const docs = await listSources(fs);
    expect(docs[0]!.pages).toBe(0);
    // no extracted/ dir should have been created
    expect(await namesIn(fs, "")).toEqual(["rules.pdf"]);
  });

  test("two PDFs slugifying identically in the same folder get distinct slugs", async () => {
    await fs.writeBytes("Rules.pdf", RULES);
    await fs.writeBytes("Rules!.pdf", BESTIARY);
    const docs = await listSources(fs);
    const slugs = docs.map((d) => d.slug).sort();
    expect(new Set(slugs).size).toBe(2);
    expect(slugs).toContain("rules");
  });
});

describe("cache round-trip", () => {
  test("indexSources writes frontmatter and page-marked body", async () => {
    await fs.makeDir("Shadowdark");
    await fs.writeBytes("Shadowdark/rules.pdf", RULES);

    const [doc] = await indexSources(fs);
    expect(doc!.pages).toBe(3);

    const raw = await textOf(fs, doc!.cachePath);
    const { data, body } = parseFrontmatter(raw);
    expect(data["source"]).toBe("rules.pdf");
    expect(data["slug"]).toBe("rules");
    expect(data["title"]).toBe("rules");
    expect(data["system"]).toBe("Shadowdark");
    expect(Number(data["pages"])).toBe(3);
    expect(Number(data["size"])).toBeGreaterThan(0);
    expect(Number(data["mtime"])).toBeGreaterThan(0);

    expect(body).toContain("<!-- page 1 -->");
    expect(body).toContain("<!-- page 2 -->");
    expect(body).toContain("<!-- page 3 -->");
    expect(body).toContain("grapple");
  });
});

describe("idempotent re-index", () => {
  test("a second indexSources does not rewrite an up-to-date cache", async () => {
    await fs.writeBytes("rules.pdf", RULES);
    const [first] = await indexSources(fs);
    const before = (await fs.readText(first!.cachePath))!.version;

    const [second] = await indexSources(fs);
    const after = (await fs.readText(second!.cachePath))!.version;

    expect(after).toBe(before);
  });
});

describe("staleness", () => {
  test("rewriting the PDF causes the cache to regenerate", async () => {
    await fs.writeBytes("doc.pdf", RULES);
    const [first] = await indexSources(fs);
    expect(first!.pages).toBe(3);

    // Replace with a differently-shaped PDF (2 pages instead of 3); writing it changes its stamp.
    await fs.writeBytes("doc.pdf", buildPdf(["Only one page now", "And a second page"]));

    const [second] = await indexSources(fs);
    expect(second!.pages).toBe(2);
  });

  test("a failed refresh preserves but does not serve the stale cache", async () => {
    const pdfPath = "doc.pdf";
    await fs.writeBytes(pdfPath, RULES);
    const [first] = await indexSources(fs);
    const cachedBefore = await textOf(fs, first!.cachePath);
    expect(await searchSources(fs, "grapple")).not.toEqual([]);

    await fs.writeText(pdfPath, "not a PDF");
    const [failed] = await indexSources(fs);

    expect(failed!.pages).toBe(0);
    expect(await textOf(fs, first!.cachePath)).toBe(cachedBefore);
    expect((await listSources(fs))[0]!.pages).toBe(0);
    expect(await searchSources(fs, "grapple")).toEqual([]);
    expect(await readSourcePages(fs, first!.slug, 1, 1)).toBeNull();
  });
});

describe("search", () => {
  async function setup(): Promise<void> {
    await fs.makeDir("Shadowdark");
    await fs.writeBytes("Shadowdark/rules.pdf", RULES);
    await fs.makeDir("Knave");
    await fs.writeBytes("Knave/bestiary.pdf", BESTIARY);
    await indexSources(fs);
  }

  test("a phrase ranks its matching page ahead of single-term repetition", async () => {
    await setup();
    const hits = await searchSources(fs, "grapple check");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.doc.title).toBe("rules");
    expect(hits[0]!.page).toBe(2);
    const page1 = hits.find((h) => h.page === 1 && h.doc.title === "rules");
    expect(page1).toBeDefined();
    expect(hits[0]!.score).toBeGreaterThan(page1!.score);
  });

  test("caps at 3 hits per document", async () => {
    // 5-page doc where every page contains "widget".
    await fs.writeBytes("many.pdf", buildPdf(["widget one here", "widget two here", "widget three here", "widget four here", "widget five here"]),
    );
    await indexSources(fs);

    const hits = await searchSources(fs, "widget", { limit: 20 });
    const fromMany = hits.filter((h) => h.doc.title === "many");
    expect(fromMany.length).toBe(3);
  });

  test("system scoping excludes other folders", async () => {
    await setup();
    const hits = await searchSources(fs, "grapple", { system: "Knave" });
    expect(hits.every((h) => h.doc.system === "Knave")).toBe(true);
    expect(hits.find((h) => h.doc.title === "rules")).toBeUndefined();
  });

  test("no match returns an empty array", async () => {
    await setup();
    expect(await searchSources(fs, "nonexistentxyzzy")).toEqual([]);
  });
});

describe("readSourcePages", () => {
  async function setup(): Promise<string> {
    await fs.writeBytes("rules.pdf", RULES);
    const [doc] = await indexSources(fs);
    return doc!.slug;
  }

  test("clamps from/to to the document's page range", async () => {
    const slug = await setup();
    const result = await readSourcePages(fs, slug, -5, 999);
    expect(result).not.toBeNull();
    expect(result!.text).toContain("<!-- page 1 -->");
    expect(result!.text).toContain("<!-- page 3 -->");
    expect(result!.text).not.toContain("<!-- page 4 -->");
  });

  test("caps the span at 10 pages", async () => {
    const pages = Array.from({ length: 15 }, (_, i) => `Page number ${i + 1} content marker`);
    await fs.writeBytes("big.pdf", buildPdf(pages));
    const [doc] = await indexSources(fs);
    expect(doc!.pages).toBe(15);

    const result = await readSourcePages(fs, doc!.slug, 1, 15);
    expect(result).not.toBeNull();
    expect(result!.text).toContain("<!-- page 1 -->");
    expect(result!.text).toContain("<!-- page 10 -->");
    expect(result!.text).not.toContain("<!-- page 11 -->");
  });

  test("unknown slug returns null", async () => {
    await setup();
    expect(await readSourcePages(fs, "does-not-exist", 1, 1)).toBeNull();
  });

  test("path-traversal-shaped slug returns null, not a file read", async () => {
    await setup();
    expect(await readSourcePages(fs, "../../etc/passwd", 1, 1)).toBeNull();
  });
});

describe("uploads (the web app: the PDF stays on the device, its text is stored)", () => {
  function upload(fields: Partial<SourceUpload> = {}): SourceUpload {
    return {
      system: "Shadowdark",
      fileName: "Core Rules.pdf",
      size: 1234,
      sha256: "ab".repeat(32),
      pages: ["Torches burn for one hour of real time.", "A grapple check uses STR."],
      ...fields,
    };
  }

  test("page-by-page extraction gives the same text as extractPdfPages", async () => {
    const whole = await extractPdfPages(RULES);
    const progress: number[] = [];
    const paged = await extractPdfPagesFrom(new Uint8Array(RULES), (done) => progress.push(done));
    expect(paged).toEqual(whole);
    expect(progress).toEqual(whole.pages.map((_, i) => i + 1));
  });

  test("an upload is a document: listed, searchable, and readable, with no PDF", async () => {
    const doc = await saveUploadedSource(fs, upload());
    expect(doc).toMatchObject({
      slug: "core-rules",
      title: "Core Rules",
      system: "Shadowdark",
      origin: "upload",
      pdfPath: "",
      cachePath: "Shadowdark/extracted/core-rules.md",
      pages: 2,
      size: 1234,
      sourceName: "Core Rules.pdf",
      sha256: "ab".repeat(32),
    });
    expect(await listSystems(fs)).toEqual(["Shadowdark"]);
    expect((await indexSources(fs)).map((d) => [d.slug, d.pages])).toEqual([["core-rules", 2]]);

    const hits = await searchSources(fs, "grapple", { system: "Shadowdark" });
    expect(hits[0]).toMatchObject({ page: 2, doc: { slug: "core-rules" } });
    const read = await readSourcePages(fs, "core-rules", 1, 1);
    expect(read?.text).toBe("<!-- page 1 -->\nTorches burn for one hour of real time.");

    const { data } = parseFrontmatter(await textOf(fs, doc.cachePath));
    expect(data).toMatchObject({ origin: "upload", source: "Core Rules.pdf", system: "Shadowdark", pages: "2", size: "1234" });
  });

  test("indexing never rewrites an upload", async () => {
    const doc = await saveUploadedSource(fs, upload());
    const before = await fs.readText(doc.cachePath);
    await indexSources(fs);
    expect((await fs.readText(doc.cachePath))?.version).toBe(before!.version);
  });

  test("no system, or Unsorted, files it with the loose PDFs", async () => {
    expect(uploadFolder("")).toBe("");
    expect(uploadFolder("  unsorted ")).toBe("");
    expect(uploadFolder("..")).toBe("");
    expect(uploadFolder(". .")).toBe("");
    expect(uploadFolder(" .. . ")).toBe("");
    expect(uploadFolder(". hidden")).toBe("hidden");
    expect(uploadFolder(".hidden")).toBe("hidden");
    expect(() => uploadFolder("Extracted")).toThrow("can't be a system name");
    const doc = await saveUploadedSource(fs, upload({ system: "" }));
    expect(doc).toMatchObject({ system: "Unsorted", cachePath: "extracted/core-rules.md" });
  });

  test("the same file name again replaces its text; another file gets a name of its own", async () => {
    const first = await saveUploadedSource(fs, upload());
    const again = await saveUploadedSource(fs, upload({ pages: ["Revised."], sha256: "cd".repeat(32) }));
    expect(again.cachePath).toBe(first.cachePath);
    expect(again).toMatchObject({ pages: 1, sha256: "cd".repeat(32) });

    const other = await saveUploadedSource(fs, upload({ fileName: "core rules!.pdf" }));
    expect(other.cachePath).toBe("Shadowdark/extracted/core-rules-2.md");
    expect((await listSources(fs)).map((d) => d.slug)).toEqual(["core-rules", "shadowdark-core-rules"]);
  });

  test("uploads never change a PDF's slug, and a PDF of the same name takes its cache over", async () => {
    await fs.makeDir("Shadowdark");
    await fs.writeBytes("Shadowdark/rules.pdf", RULES);
    await indexSources(fs);
    await saveUploadedSource(fs, upload({ system: "Knave", fileName: "rules.pdf" }));
    const docs = await listSources(fs);
    expect(docs.map((d) => [d.slug, d.system, d.origin])).toEqual([
      ["rules", "Shadowdark", "pdf"],
      ["knave-rules", "Knave", "upload"],
    ]);

    // The terminal app with the PDF beside an exported upload: the PDF wins and re-extracts.
    const uploaded = await saveUploadedSource(fs, upload({ fileName: "bestiary.pdf" }));
    await fs.writeBytes("Shadowdark/bestiary.pdf", BESTIARY);
    const [bestiary] = (await indexSources(fs)).filter((d) => d.title === "bestiary");
    expect(bestiary).toMatchObject({ origin: "pdf", cachePath: uploaded.cachePath });
    expect(parseFrontmatter(await textOf(fs, uploaded.cachePath)).data["origin"]).toBeUndefined();
  });

  test("a system typed in another letter case goes to the folder already there", async () => {
    const first = await saveUploadedSource(fs, upload());
    expect(await resolveUploadFolder(fs, "  SHADOWDARK ")).toBe("Shadowdark");
    expect(await resolveUploadFolder(fs, "Knave")).toBe("Knave");
    const again = await saveUploadedSource(fs, upload({ system: "shadowdark", pages: ["Revised."] }));
    expect(again).toMatchObject({ cachePath: first.cachePath, system: "Shadowdark", pages: 1 });
    expect(await listSources(fs)).toHaveLength(1);
  });

  test("an upload's slug is chosen once and never changes as books are added", async () => {
    const knave = await saveUploadedSource(fs, upload({ system: "Knave", fileName: "Core.pdf" }));
    const shadowdark = await saveUploadedSource(fs, upload({ system: "Shadowdark", fileName: "Core.pdf" }));
    // Cairn sorts first and would have taken "core" when slugs came from folder order.
    const cairn = await saveUploadedSource(fs, upload({ system: "Cairn", fileName: "Core.pdf" }));
    expect([knave.slug, shadowdark.slug, cairn.slug]).toEqual(["core", "shadowdark-core", "cairn-core"]);
    expect(Object.fromEntries((await listSources(fs)).map((d) => [d.system, d.slug]))).toEqual({
      Cairn: "cairn-core",
      Knave: "core",
      Shadowdark: "shadowdark-core",
    });
    expect((await readSourcePages(fs, "core", 1, 1))?.doc.system).toBe("Knave");

    // Replacing the text keeps the slug.
    const replaced = await saveUploadedSource(fs, upload({ system: "Shadowdark", fileName: "Core.pdf", pages: ["New."] }));
    expect(replaced.slug).toBe("shadowdark-core");
  });

  test("removing an upload deletes its text; a PDF's document can't be removed this way", async () => {
    const doc = await saveUploadedSource(fs, upload());
    await removeUploadedSource(fs, doc);
    expect(await listSources(fs)).toEqual([]);
    await removeUploadedSource(fs, doc); // Already gone: fine.

    await fs.writeBytes("rules.pdf", RULES);
    const [pdf] = await indexSources(fs);
    await expect(removeUploadedSource(fs, pdf!)).rejects.toThrow("not an upload");
  });

  test("listing reads no extracted file whose listing hasn't changed", async () => {
    await saveUploadedSource(fs, upload());
    await fs.writeBytes("rules.pdf", RULES);
    await indexSources(fs);
    let reads = 0;
    const counting = { ...fs, readText: (...args: Parameters<MemoryFs["readText"]>) => (reads++, fs.readText(...args)) };
    await listSources(counting);
    const first = reads;
    reads = 0;
    await listSources(counting);
    await listSystems(counting);
    expect(first).toBeGreaterThan(0);
    expect(reads).toBe(0);

    // A changed file is read again.
    await saveUploadedSource(fs, upload({ pages: ["Changed."] }));
    await listSources(counting);
    expect(reads).toBe(1);
  });
});
