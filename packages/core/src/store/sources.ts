/**
 * The source-document library: PDFs in the sources store, `<System>/Book.pdf`
 * (loose ones filed under "Unsorted"), each with a page-text cache beside it
 * in `extracted/`. Callers identify documents by slug or title, never path.
 *
 * A document can also be an **upload** (the web app): its PDF stayed on the
 * user's device and only the extracted file was stored, marked
 * `origin: upload`, with the PDF's name, size and SHA-256. Such a file is the
 * document itself: never stale, never re-extracted. Uploads and PDFs share
 * one library and one slug space, so an exported web library reads the same
 * in the terminal app (a PDF of the same name there takes its cache over).
 *
 * Two parts: `extractPdfPages` / `extractPdfPagesFrom` turn PDF bytes into
 * page text (this module is the only one that imports `unpdf`, and only on
 * demand, so a bundle that never extracts can leave it out), and the rest
 * decides where the cache lives and when it is stale, through `ScribeFs` alone.
 */
import { baseName, dirName, extName, isUnsafePath, joinPath, type FsEntry, type ScribeFs } from "../platform/fs.ts";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter.ts";
import { createUniqueMarkdown, sanitizeFolderName, slugify, uniqueName } from "./naming.ts";

export interface SourceDoc {
  slug: string;
  title: string;
  system: string;
  /** `pdf`: a PDF in the store with a cache beside it. `upload`: only the extracted file, made from a PDF elsewhere. */
  origin: "pdf" | "upload";
  /** Logical paths in the sources store; `pdfPath` is "" for an upload. */
  pdfPath: string;
  cachePath: string;
  pages: number;
  /**
   * The PDF as `ScribeFs.list` reported it when the library was scanned: what
   * staleness is judged by. For an upload, the size of the PDF it was made
   * from and no stamp.
   */
  size: number;
  modified: string;
  /** For an upload: the PDF's file name and SHA-256 (hex), which tell a re-upload of the same file. */
  sourceName?: string;
  sha256?: string;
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
/** The frontmatter `origin` of an extracted file that is an upload. */
const UPLOAD_ORIGIN = "upload";

/** A PDF's page text, page 1 first. Throws when the bytes aren't a PDF it can read. */
export async function extractPdfPages(bytes: Uint8Array): Promise<{ totalPages: number; pages: string[] }> {
  const { extractText } = await import("unpdf");
  // A copy: the parser may take over (detach) the buffer it is given.
  const extracted = await extractText(new Uint8Array(bytes), { mergePages: false });
  return { totalPages: extracted.totalPages, pages: extracted.text };
}

/**
 * The same page text as `extractPdfPages`, a page at a time with progress, and
 * without copying `data` first: the parser may detach it, so a caller that is
 * done with the bytes (the web's extraction worker) saves the PDF's size in
 * peak memory.
 */
export async function extractPdfPagesFrom(
  data: Uint8Array,
  onPage?: (done: number, total: number) => void,
): Promise<{ totalPages: number; pages: string[] }> {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(data);
  try {
    const pages: string[] = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const content = await (await pdf.getPage(number)).getTextContent();
      // As unpdf's extractText joins a page, so both paths give the same text.
      pages.push(
        content.items
          .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
          .join(""),
      );
      onPage?.(number, pdf.numPages);
    }
    return { totalPages: pdf.numPages, pages };
  } finally {
    await pdf.loadingTask.destroy();
  }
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

/** Whether an extracted file's frontmatter serves `doc`: an upload's own file, or a cache made from the PDF as it is now. */
function cacheServes(data: Record<string, string>, doc: SourceDoc): boolean {
  return doc.origin === "upload" ? data["origin"] === UPLOAD_ORIGIN : cacheMatchesPdf(data, doc);
}

async function readFreshCache(fs: ScribeFs, doc: SourceDoc): Promise<ReturnType<typeof parseFrontmatter> | null> {
  const cache = await readCache(fs, doc.cachePath);
  if (cache === null) return null;
  const parsed = parseFrontmatter(cache);
  return cacheServes(parsed.data, doc) ? parsed : null;
}

/**
 * Parsed frontmatter of extracted files, per store and path, kept while the
 * file's listed size and stamp stay the same. Listing the library (every `@`
 * keystroke, every source tool call) then reads no file whose listing hasn't
 * changed: on the web a read can be a whole rulebook's text.
 */
const frontmatterMemo = new WeakMap<ScribeFs, Map<string, { stamp: string; data: Record<string, string> }>>();

/** Size and stamp as one key, or null when the backend gives no stamp (then nothing is remembered). */
function stampOf(entry: FsEntry): string | null {
  return entry.modified ? `${entry.size ?? 0}:${entry.modified}` : null;
}

async function cacheFrontmatter(fs: ScribeFs, path: string, entry: FsEntry): Promise<Record<string, string> | null> {
  const stamp = stampOf(entry);
  let memo = frontmatterMemo.get(fs);
  const known = stamp === null ? undefined : memo?.get(path);
  if (known && known.stamp === stamp) return known.data;
  const text = await readCache(fs, path);
  if (text === null) return null;
  const { data } = parseFrontmatter(text);
  if (stamp !== null) {
    if (!memo) {
      memo = new Map();
      frontmatterMemo.set(fs, memo);
    }
    memo.set(path, { stamp, data });
  }
  return data;
}

function pagesOf(data: Record<string, string>): number {
  const pages = Number(data["pages"]);
  return Number.isFinite(pages) ? pages : 0;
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

/** An extracted file as listed: in `<dir>/extracted/` (`dir` "" for Unsorted's). */
interface ListedCache {
  dir: string;
  path: string;
  entry: FsEntry;
}

/** Every PDF, and every file in an `extracted/` folder, in a stable order. */
async function discover(fs: ScribeFs): Promise<{ pdfs: DiscoveredPdf[]; caches: ListedCache[] }> {
  const pdfs: DiscoveredPdf[] = [];
  const caches: ListedCache[] = [];
  const topEntries = await sortedEntries(fs, "");
  if (!topEntries) return { pdfs, caches };

  const listCaches = async (dir: string) => {
    const extracted = joinPath(dir, EXTRACTED_DIR);
    for (const entry of (await sortedEntries(fs, extracted)) ?? []) {
      if (entry.kind === "file" && extName(entry.name).toLowerCase() === ".md") {
        caches.push({ dir, path: joinPath(extracted, entry.name), entry });
      }
    }
  };

  for (const entry of topEntries) {
    if (entry.kind === "file" && isPdf(entry.name)) pdfs.push(discovered(UNSORTED, "", entry));
  }
  if (topEntries.some((entry) => entry.kind === "dir" && entry.name === EXTRACTED_DIR)) await listCaches("");

  for (const entry of topEntries) {
    if (entry.kind !== "dir" || entry.name.startsWith(".") || entry.name === EXTRACTED_DIR) continue;
    const subEntries = await sortedEntries(fs, entry.name);
    if (!subEntries) continue;
    for (const sub of subEntries) {
      if (sub.kind === "file" && isPdf(sub.name)) pdfs.push(discovered(entry.name, entry.name, sub));
    }
    if (subEntries.some((sub) => sub.kind === "dir" && sub.name === EXTRACTED_DIR)) await listCaches(entry.name);
  }

  return { pdfs, caches };
}

interface Library {
  docs: SourceDoc[];
  /** Listed extracted files by path. */
  caches: Map<string, FsEntry>;
}

/**
 * Assigns globally unique, deterministic slugs before filtering by system, so
 * scoped and unscoped calls agree on document identity. PDFs get theirs
 * first, so an upload never changes a PDF's slug or cache path.
 */
async function buildIndex(fs: ScribeFs, systemFilter?: string): Promise<SourceDoc[]> {
  return (await scanLibrary(fs, systemFilter)).docs;
}

async function scanLibrary(fs: ScribeFs, systemFilter?: string): Promise<Library> {
  const { pdfs: found, caches: listed } = await discover(fs);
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
      origin: "pdf",
      pdfPath: pdf.pdfPath,
      cachePath: joinPath(containerDir, EXTRACTED_DIR, `${slug}.md`),
      pages: 0,
      size: pdf.size,
      modified: pdf.modified,
    });
  }

  // Uploads: extracted files marked as such that no PDF here claims.
  const claimed = new Set(docs.map((doc) => doc.cachePath));
  for (const cache of listed) {
    if (claimed.has(cache.path)) continue;
    const data = await cacheFrontmatter(fs, cache.path, cache.entry);
    if (data?.["origin"] !== UPLOAD_ORIGIN) continue;
    const stem = baseName(cache.path, ".md");
    // The slug chosen when it was saved, so adding another book never renames it;
    // a number only if a PDF (the terminal app) or another device got there first.
    const stored = data["slug"] && slugify(data["slug"]) === data["slug"] ? data["slug"] : slugify(stem) || "document";
    const slug = uniqueName(stored, assigned, { separator: "-" });
    assigned.push(slug);
    const size = Number(data["size"]);
    docs.push({
      slug,
      title: data["title"] || stem,
      system: cache.dir === "" ? UNSORTED : cache.dir,
      origin: "upload",
      pdfPath: "",
      cachePath: cache.path,
      pages: pagesOf(data),
      size: Number.isFinite(size) ? size : 0,
      modified: "",
      ...(data["source"] ? { sourceName: data["source"] } : {}),
      ...(data["sha256"] ? { sha256: data["sha256"] } : {}),
    });
  }

  const caches = new Map(listed.map((cache) => [cache.path, cache.entry]));
  if (!systemFilter) return { docs, caches };
  return { docs: docs.filter((doc) => doc.system.toLowerCase() === systemFilter.toLowerCase()), caches };
}

export async function listSystems(fs: ScribeFs): Promise<string[]> {
  const docs = await buildIndex(fs);
  const systems = new Set<string>();
  for (const doc of docs) systems.add(doc.system);
  return Array.from(systems).sort((a, b) => a.localeCompare(b));
}

/** Page counts from fresh caches, without extracting PDFs or reading a cache whose listing hasn't changed. */
export async function listSources(fs: ScribeFs, system?: string): Promise<SourceDoc[]> {
  const { docs, caches } = await scanLibrary(fs, system);
  for (const doc of docs) {
    if (doc.origin === "upload") continue; // Counted from its own file when found.
    const entry = caches.get(doc.cachePath);
    const data = entry ? await cacheFrontmatter(fs, doc.cachePath, entry) : null;
    if (data && cacheMatchesPdf(data, doc)) doc.pages = pagesOf(data);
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

async function indexOne(fs: ScribeFs, doc: SourceDoc, entry: FsEntry | undefined): Promise<void> {
  // An upload is its own text: nothing to extract.
  if (doc.origin === "upload") return;
  const cached = entry ? await cacheFrontmatter(fs, doc.cachePath, entry) : null;
  if (cached && cacheMatchesPdf(cached, doc)) {
    doc.pages = pagesOf(cached);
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

  const body = pageBody(pages);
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
  const { docs, caches } = await scanLibrary(fs, system);
  await mapWithConcurrency(docs, EXTRACT_CONCURRENCY, (doc) => indexOne(fs, doc, caches.get(doc.cachePath)));
  return docs.sort((a, b) => a.title.localeCompare(b.title));
}

/** A PDF read elsewhere (the web app's browser), to be kept as its extracted text alone. */
export interface SourceUpload {
  /** The game system it belongs to, as typed: "" (or "Unsorted") for none. */
  system: string;
  /** The PDF's file name, e.g. "Core Rules.pdf". */
  fileName: string;
  /** The PDF's size in bytes and SHA-256 (hex): what tells a re-upload of the same file. */
  size: number;
  sha256: string;
  /** Page text, page 1 first, as `extractPdfPagesFrom` gives it. */
  pages: string[];
}

/**
 * The folder an upload for `system` goes in: "" for Unsorted (whose files sit
 * at the top, as loose PDFs do). Throws for a name the library can't hold.
 */
export function uploadFolder(system: string): string {
  // Only dots and spaces ("..", ". ."): no name at all.
  if (/^[.\s]*$/.test(system)) return "";
  // Leading dots would hide the folder from discovery, which skips dot-folders.
  const name = sanitizeFolderName(system).replace(/^[.\s]+/, "").trim();
  if (name === "" || name.toLowerCase() === UNSORTED.toLowerCase()) return "";
  if (name.toLowerCase() === EXTRACTED_DIR) throw new Error(`"${system.trim()}" can't be a system name here; choose another.`);
  return name;
}

/**
 * `uploadFolder`, matched to a system folder already in the library whatever
 * its letter case ("shadowdark" → "Shadowdark"), so a re-upload typed
 * differently replaces the earlier text instead of starting a second copy.
 */
export async function resolveUploadFolder(fs: ScribeFs, system: string): Promise<string> {
  const folder = uploadFolder(system);
  if (folder === "") return "";
  const existing = (await sortedEntries(fs, ""))?.find(
    (entry) => entry.kind === "dir" && entry.name.toLowerCase() === folder.toLowerCase(),
  );
  return existing?.name ?? folder;
}

/**
 * A new upload's slug, chosen once and kept in its file so it never changes
 * while the document exists: its title's, or, when another book already has
 * that, the system's and title's together ("shadowdark-core-rules"), so the
 * model can tell same-named books apart; a number only as a last resort.
 */
function uploadSlug(title: string, system: string, library: readonly SourceDoc[]): string {
  const taken = library.map((doc) => doc.slug);
  const plain = slugify(title) || "document";
  if (!taken.includes(plain)) return plain;
  return uniqueName(slugify(`${system} ${title}`) || plain, taken, { separator: "-" });
}

function pageBody(pages: readonly string[]): string {
  return pages.map((text, i) => `<!-- page ${i + 1} -->\n${text.trim()}`).join("\n\n") + "\n";
}

/**
 * Keep an uploaded PDF's text as a document of the library:
 * `<System>/extracted/<slug>.md`, marked `origin: upload`. Uploading a file of
 * the same name to the same system again replaces its text (the PDF changed,
 * or the user wants it read again); anything else gets a name of its own, by
 * exclusive create, so nothing already there is overwritten. Returns the
 * document as the library now lists it.
 */
export async function saveUploadedSource(fs: ScribeFs, upload: SourceUpload): Promise<SourceDoc> {
  const dir = await resolveUploadFolder(fs, upload.system);
  const system = dir === "" ? UNSORTED : dir;
  const extracted = joinPath(dir, EXTRACTED_DIR);
  const title = baseName(upload.fileName, extName(upload.fileName)).replace(/\s+/g, " ").trim() || "Document";
  const library = await listSources(fs);
  const content = (slug: string) =>
    serializeFrontmatter(
      {
        origin: UPLOAD_ORIGIN,
        source: upload.fileName,
        slug,
        title,
        system,
        pages: String(upload.pages.length),
        size: String(upload.size),
        sha256: upload.sha256,
      },
      pageBody(upload.pages),
    );

  let path: string | null = null;
  for (const entry of (await sortedEntries(fs, extracted)) ?? []) {
    if (entry.kind !== "file" || extName(entry.name).toLowerCase() !== ".md") continue;
    const candidate = joinPath(extracted, entry.name);
    // The remembered frontmatter finds it without reading every upload in full.
    const known = await cacheFrontmatter(fs, candidate, entry);
    if (known?.["origin"] !== UPLOAD_ORIGIN || known["source"] !== upload.fileName) continue;
    const read = await fs.readText(candidate);
    if (!read) continue;
    const { data } = parseFrontmatter(read.text);
    if (data["origin"] !== UPLOAD_ORIGIN || data["source"] !== upload.fileName) continue;
    // The same file uploaded again: replace it, keeping its slug, unless it changed meanwhile.
    const slug = library.find((doc) => doc.cachePath === candidate)?.slug ?? uploadSlug(title, system, library);
    await fs.writeText(candidate, content(slug), { expected: read.version });
    path = candidate;
    break;
  }
  path ??= (await createUniqueMarkdown(fs, extracted, slugify(title) || "document", content(uploadSlug(title, system, library)))).path;

  const doc = (await listSources(fs)).find((candidate) => candidate.cachePath === path);
  if (!doc) throw new Error(`Saved ${upload.fileName}, but the library doesn't list it.`);
  return doc;
}

/**
 * Delete an uploaded document: its extracted text is all there is (the PDF
 * stayed on the device it came from). A PDF's cache is never removed here;
 * the terminal app rebuilds it from the PDF.
 */
export async function removeUploadedSource(fs: ScribeFs, doc: SourceDoc): Promise<void> {
  if (doc.origin !== "upload") throw new Error(`${doc.title} is a PDF in your library, not an upload; remove the PDF instead.`);
  const read = await fs.readText(doc.cachePath);
  if (!read) return; // Already gone.
  if (parseFrontmatter(read.text).data["origin"] !== UPLOAD_ORIGIN) {
    throw new Error(`${fs.describe(doc.cachePath)} isn't an uploaded document any more; nothing was removed.`);
  }
  await fs.remove(doc.cachePath);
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
    doc.pages = pagesOf(data);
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
