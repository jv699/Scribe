/**
 * The source-document library: PDFs in the sources store, `<System>/Book.pdf`
 * (loose ones filed under "Unsorted"), each with a page-text cache beside it
 * in `extracted/`. Callers identify documents by slug or title, never path.
 *
 * Two parts: `extractPdfPages` turns PDF bytes into page text (this module is
 * the only one that imports `unpdf`), and the rest decides where the cache
 * lives and when it is stale, through `ScribeFs` alone.
 */
import { extractText } from "unpdf";
import { baseName, dirName, extName, isUnsafePath, joinPath, type FsEntry, type ScribeFs } from "../platform/fs.ts";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter.ts";
import { slugify, uniqueName } from "./naming.ts";

export interface SourceDoc {
  slug: string;
  title: string;
  system: string;
  /** Logical paths in the sources store. */
  pdfPath: string;
  cachePath: string;
  pages: number;
  /** The PDF as `ScribeFs.list` reported it when the library was scanned: what staleness is judged by. */
  size: number;
  modified: string;
}

export interface SourceHit {
  doc: SourceDoc;
  page: number;
  score: number;
  snippet: string;
}

const EXTRACTED_DIR = "extracted";
const UNSORTED = "Unsorted";
const MAX_PAGE_SPAN = 10;
const EXTRACT_CONCURRENCY = 3;

/** A PDF's page text, page 1 first. Throws when the bytes aren't a PDF it can read. */
export async function extractPdfPages(bytes: Uint8Array): Promise<{ totalPages: number; pages: string[] }> {
  // A copy: the parser may take over (detach) the buffer it is given.
  const extracted = await extractText(new Uint8Array(bytes), { mergePages: false });
  return { totalPages: extracted.totalPages, pages: extracted.text };
}

/** The cache file's text, or null when there is none (or it can't be read safely). */
async function readCache(fs: ScribeFs, path: string): Promise<string | null> {
  try {
    return (await fs.readText(path))?.text ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether a cache was made from the PDF as it is now: the same size and
 * modification stamp. Stamps compare as text, or as numbers when both are
 * (a stamp written as `1767323045000` matches one listed as `1767323045000.0`).
 */
function cacheMatchesPdf(data: Record<string, string>, pdf: { size: number; modified: string }): boolean {
  const cachedSize = Number(data["size"]);
  const cachedMtime = data["mtime"];
  if (!Number.isFinite(cachedSize) || cachedSize !== pdf.size) return false;
  // A backend that reports no stamp never has a fresh cache.
  if (cachedMtime === undefined || pdf.modified === "") return false;
  if (cachedMtime === pdf.modified) return true;
  const cachedNumber = Number(cachedMtime);
  const listedNumber = Number(pdf.modified);
  return cachedMtime.trim() !== "" && Number.isFinite(cachedNumber) && cachedNumber === listedNumber;
}

async function readFreshCache(fs: ScribeFs, doc: SourceDoc): Promise<ReturnType<typeof parseFrontmatter> | null> {
  const cache = await readCache(fs, doc.cachePath);
  if (cache === null) return null;
  const parsed = parseFrontmatter(cache);
  return cacheMatchesPdf(parsed.data, doc) ? parsed : null;
}

function isPdf(name: string): boolean {
  return extName(name).toLowerCase() === ".pdf";
}

interface DiscoveredPdf {
  system: string;
  pdfPath: string;
  fileName: string;
  size: number;
  modified: string;
}

/** A folder's entries in name order, or none when it can't be listed. */
async function sortedEntries(fs: ScribeFs, dir: string): Promise<FsEntry[] | null> {
  try {
    return (await fs.list(dir)).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
}

function discovered(system: string, dir: string, entry: FsEntry): DiscoveredPdf {
  return {
    system,
    pdfPath: joinPath(dir, entry.name),
    fileName: entry.name,
    size: entry.size ?? 0,
    modified: entry.modified ?? "",
  };
}

async function discoverPdfs(fs: ScribeFs): Promise<DiscoveredPdf[]> {
  const topEntries = await sortedEntries(fs, "");
  if (!topEntries) return [];

  const results: DiscoveredPdf[] = [];

  for (const entry of topEntries) {
    if (entry.kind === "file" && isPdf(entry.name)) results.push(discovered(UNSORTED, "", entry));
  }

  for (const entry of topEntries) {
    if (entry.kind !== "dir" || entry.name.startsWith(".") || entry.name === EXTRACTED_DIR) continue;
    const subEntries = await sortedEntries(fs, entry.name);
    if (!subEntries) continue;
    for (const sub of subEntries) {
      if (sub.kind === "file" && isPdf(sub.name)) results.push(discovered(entry.name, entry.name, sub));
    }
  }

  return results;
}

/**
 * Assigns globally unique, deterministic slugs before filtering by system, so
 * scoped and unscoped calls agree on document identity.
 */
async function buildIndex(fs: ScribeFs, systemFilter?: string): Promise<SourceDoc[]> {
  const found = await discoverPdfs(fs);
  const assigned: string[] = [];
  const docs: SourceDoc[] = [];

  for (const pdf of found) {
    const containerDir = dirName(pdf.pdfPath);
    const title = baseName(pdf.fileName, extName(pdf.fileName));
    const desired = slugify(title) || "document";
    const slug = uniqueName(desired, assigned, { separator: "-" });
    assigned.push(slug);

    docs.push({
      slug,
      title,
      system: pdf.system,
      pdfPath: pdf.pdfPath,
      cachePath: joinPath(containerDir, EXTRACTED_DIR, `${slug}.md`),
      pages: 0,
      size: pdf.size,
      modified: pdf.modified,
    });
  }

  if (!systemFilter) return docs;
  return docs.filter((doc) => doc.system.toLowerCase() === systemFilter.toLowerCase());
}

export async function listSystems(fs: ScribeFs): Promise<string[]> {
  const docs = await buildIndex(fs);
  const systems = new Set<string>();
  for (const doc of docs) systems.add(doc.system);
  return Array.from(systems).sort((a, b) => a.localeCompare(b));
}

/** Reads page counts from fresh caches without extracting PDFs. */
export async function listSources(fs: ScribeFs, system?: string): Promise<SourceDoc[]> {
  const docs = await buildIndex(fs, system);
  for (const doc of docs) {
    const fresh = await readFreshCache(fs, doc);
    if (fresh) {
      const { data } = fresh;
      const pages = Number(data["pages"]);
      doc.pages = Number.isFinite(pages) ? pages : 0;
    }
  }
  return docs.sort((a, b) => a.title.localeCompare(b.title));
}

async function mapWithConcurrency<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]!);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
}

async function indexOne(fs: ScribeFs, doc: SourceDoc): Promise<void> {
  const cache = await readCache(fs, doc.cachePath);
  const cached = cache === null ? null : parseFrontmatter(cache).data;
  if (cached && cacheMatchesPdf(cached, doc)) {
    const pages = Number(cached["pages"]);
    doc.pages = Number.isFinite(pages) ? pages : 0;
    return;
  }

  let totalPages: number;
  let pages: string[];
  try {
    const bytes = await fs.readBytes(doc.pdfPath);
    if (bytes === null) return; // The PDF may vanish after discovery.
    ({ totalPages, pages } = await extractPdfPages(bytes));
  } catch {
    // Keep the old cache as recoverable derived data, but mark this document
    // unavailable until a later extraction refreshes its source fingerprint.
    doc.pages = 0;
    return;
  }

  const body = pages.map((text, i) => `<!-- page ${i + 1} -->\n${text.trim()}`).join("\n\n") + "\n";
  const frontmatter = {
    source: baseName(doc.pdfPath),
    slug: doc.slug,
    title: doc.title,
    system: doc.system,
    pages: String(totalPages),
    size: String(doc.size),
    mtime: doc.modified,
  };

  try {
    // An unconditional write replaces the cache whole, so a failed refresh can't truncate a good one.
    await fs.writeText(doc.cachePath, serializeFrontmatter(frontmatter, body));
  } catch (error) {
    // An `extracted` that isn't a real folder: leave the document unavailable.
    if (isUnsafePath(error)) return;
    throw error;
  }
  doc.pages = totalPages;
}

/** Refreshes stale caches with bounded concurrency. */
export async function indexSources(fs: ScribeFs, system?: string): Promise<SourceDoc[]> {
  const docs = await buildIndex(fs, system);
  await mapWithConcurrency(docs, EXTRACT_CONCURRENCY, (doc) => indexOne(fs, doc));
  return docs.sort((a, b) => a.title.localeCompare(b.title));
}

function splitCachePages(body: string): { page: number; text: string }[] {
  const chunks = body.split(/(?=<!-- page \d+ -->)/).filter((chunk) => chunk.trim() !== "");
  const pages: { page: number; text: string }[] = [];
  for (const chunk of chunks) {
    const match = chunk.match(/^<!-- page (\d+) -->\n?([\s\S]*)$/);
    if (!match) continue;
    pages.push({ page: Number(match[1]), text: (match[2] ?? "").trim() });
  }
  return pages;
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
}

function buildSnippet(text: string, terms: readonly string[]): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const lower = collapsed.toLowerCase();

  let matchPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (matchPos === -1 || idx < matchPos)) matchPos = idx;
  }

  const width = 240;
  if (matchPos === -1) {
    return collapsed.length > width ? `${collapsed.slice(0, width).trim()}…` : collapsed;
  }

  const half = Math.floor(width / 2);
  let start = Math.max(0, matchPos - half);
  const end = Math.min(collapsed.length, start + width);
  start = Math.max(0, end - width);

  let snippet = collapsed.slice(start, end).trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < collapsed.length) snippet = `${snippet}…`;
  return snippet;
}

export async function searchSources(
  fs: ScribeFs,
  query: string,
  opts?: { system?: string; limit?: number },
): Promise<SourceHit[]> {
  const limit = opts?.limit ?? 8;
  const queryTerms = Array.from(new Set(tokenize(query)));
  if (queryTerms.length === 0) return [];

  // Avoid reopening each cache through listSources before reading its body.
  const docs = await buildIndex(fs, opts?.system);
  docs.sort((a, b) => a.title.localeCompare(b.title));

  interface PageEntry {
    doc: SourceDoc;
    page: number;
    text: string;
    tokens: string[];
  }
  const allPages: PageEntry[] = [];
  for (const doc of docs) {
    const fresh = await readFreshCache(fs, doc);
    if (!fresh) continue;
    const { data, body } = fresh;
    const pages = Number(data["pages"]);
    doc.pages = Number.isFinite(pages) ? pages : 0;
    for (const p of splitCachePages(body)) {
      allPages.push({ doc, page: p.page, text: p.text, tokens: tokenize(p.text) });
    }
  }

  const totalPagesInCorpus = allPages.length;
  if (totalPagesInCorpus === 0) return [];

  const documentFrequency = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const page of allPages) {
      if (page.tokens.includes(term)) count++;
    }
    documentFrequency.set(term, count);
  }

  interface Scored {
    doc: SourceDoc;
    page: number;
    text: string;
    score: number;
  }
  const scored: Scored[] = [];
  for (const page of allPages) {
    const pageLength = page.tokens.length || 1;
    let scoreSum = 0;
    let distinctMatches = 0;

    for (const term of queryTerms) {
      const tf = page.tokens.filter((t) => t === term).length;
      if (tf === 0) continue;
      distinctMatches++;
      const pagesContainingTerm = documentFrequency.get(term) ?? 0;
      if (pagesContainingTerm === 0) continue;
      const idf = Math.log(totalPagesInCorpus / pagesContainingTerm);
      scoreSum += (tf / pageLength) * idf;
    }

    if (distinctMatches === 0) continue;
    const coOccurrenceMultiplier = 1 + (distinctMatches - 1) * 0.5;
    scored.push({ doc: page.doc, page: page.page, text: page.text, score: scoreSum * coOccurrenceMultiplier });
  }

  scored.sort((a, b) => b.score - a.score);

  const perDocCount = new Map<string, number>();
  const capped: Scored[] = [];
  for (const hit of scored) {
    const count = perDocCount.get(hit.doc.cachePath) ?? 0;
    if (count >= 3) continue;
    perDocCount.set(hit.doc.cachePath, count + 1);
    capped.push(hit);
  }

  return capped.slice(0, limit).map((hit) => ({
    doc: hit.doc,
    page: hit.page,
    score: hit.score,
    snippet: buildSnippet(hit.text, queryTerms),
  }));
}

export async function readSourcePages(
  fs: ScribeFs,
  slug: string,
  from: number,
  to: number,
): Promise<{ doc: SourceDoc; text: string } | null> {
  const docs = await listSources(fs);
  const doc = docs.find((d) => d.slug === slug) ?? docs.find((d) => d.title.toLowerCase() === slug.toLowerCase());
  if (!doc || doc.pages < 1) return null;

  const fresh = await readFreshCache(fs, doc);
  if (!fresh) return null;
  const { body } = fresh;
  const pages = splitCachePages(body);

  const clampedFrom = Math.max(1, Math.min(from, doc.pages));
  let clampedTo = Math.max(clampedFrom, Math.min(to, doc.pages));
  if (clampedTo - clampedFrom + 1 > MAX_PAGE_SPAN) clampedTo = clampedFrom + MAX_PAGE_SPAN - 1;
  clampedTo = Math.min(clampedTo, doc.pages);

  const selected = pages.filter((p) => p.page >= clampedFrom && p.page <= clampedTo);
  const text = selected.map((p) => `<!-- page ${p.page} -->\n${p.text}`).join("\n\n");
  return { doc, text };
}
