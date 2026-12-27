/**
 * Core's `ScribeFs` over the user's private Space: one record per file, the
 * web's twin of the terminal app's `node-fs.ts`. The five stores are prefixes
 * of one Space (`campaigns/…`, `oneshots/…`, `sources/…`, `bench/…`,
 * `config/…`), and share one in-memory index built from a single listing, so
 * reads, listings and existence checks never touch the network. Only blob
 * bytes are fetched, once, and kept in a `BlobCache`.
 *
 * - A record's key is derived from its full path (`recordKeyFor`), so "must
 *   not exist" is an atomic `create`: a second create at the key fails.
 * - A file's version is its record's CID.
 * - Folders are implied by the paths of the files under them; `makeDir`
 *   writes a folder marker (`dir: true`) so an empty folder still lists.
 * - Text up to `INLINE_TEXT_LIMIT` UTF-8 bytes is stored in the record; larger
 *   text and every `writeBytes` go in a blob.
 *
 * Writes from this page run one at a time, so two of its own check-and-writes
 * can't both pass. Another device is not coordinated: `refresh()` re-lists the
 * Space to pick up its changes, and a check-and-write re-reads its record from
 * the server just before writing, as a move does before it moves.
 */
import {
  ConflictError,
  UnsafePathError,
  joinPath,
  pathSegments,
  type FsEntry,
  type ScribeFs,
  type Workspace,
  type WriteOptions,
} from "@scribe/core/platform/fs.ts";
import { log } from "@scribe/core/platform/logger.ts";
import { makeSerial } from "@scribe/core/serial.ts";
import { isTrashed } from "@scribe/core/store/files.ts";
import { memoryBlobCache, type BlobCache } from "./blob-cache.ts";
import { INLINE_TEXT_LIMIT } from "./nsid.ts";
import { RecordExistsError, RecordMissingError, type FileRecord, type RecordWrite, type SpaceRecords, type StoredRecord } from "./records.ts";

/** The stores of a workspace, each the prefix of its records' paths. */
export const STORE_PREFIXES = ["campaigns", "oneshots", "sources", "bench", "config"] as const;
export type StorePrefix = (typeof STORE_PREFIXES)[number];

export interface SpaceWorkspaceOptions {
  /** Where blob bytes are kept once fetched. Default: in memory for the life of the page. */
  blobCache?: BlobCache;
  /**
   * `Workspace.readPromptOverride`. The web has no override files, so the
   * default reads nothing; tests pass one that reads the config store.
   */
  readPromptOverride?: (ref: string, workspace: Workspace) => Promise<string | null>;
}

export interface SpaceWorkspace {
  workspace: Workspace;
  /** List the Space again and replace the index, to see what other devices changed. */
  refresh(): Promise<void>;
  /** What the trash folders of every store hold, as last listed. */
  trash(): { files: number; bytes: number };
  /** Delete what `trash` counts at the call, for good. What is put there after that stays. */
  emptyTrash(): Promise<void>;
  /** Delete the Space with every file in it, and this device's cached copies. The workspace is useless afterward. */
  deleteAll(): Promise<void>;
}

/** The most writes the Space takes in one batch. */
const MAX_BATCH_WRITES = 200;
/** The most text put in one batch, as JSON: a request over about 1 MB is refused. */
const MAX_BATCH_BYTES = 700 * 1024;
/** How often to go on emptying the trash when files in it keep going by themselves. */
const EMPTY_TRIES = 3;
/** Room for the rest of a record in a batch: its path, dates, and blob reference. */
const RECORD_OVERHEAD = 1024;

const encoder = new TextEncoder();
// ignoreBOM keeps a leading byte-order mark in the text, so blob text round-trips exactly.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * The record key for a full path (store prefix included): the first 32 hex
 * characters of its SHA-256. Every writer derives the same key from the same
 * path, which is what makes an exclusive create atomic across devices.
 */
export async function recordKeyFor(path: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(path)));
  return [...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface Indexed {
  rkey: string;
  /** The record's CID: the file's version. */
  cid: string;
  record: FileRecord;
}

/** A listed record the store can use: in one of the stores, under a well-formed path, at its own key. */
async function usable(stored: StoredRecord): Promise<boolean> {
  const { path, size, modifiedAt } = stored.value;
  if (typeof path !== "string" || typeof size !== "number" || typeof modifiedAt !== "string") return false;
  const slash = path.indexOf("/");
  if (slash === -1 || !(STORE_PREFIXES as readonly string[]).includes(path.slice(0, slash))) return false;
  try {
    pathSegments(path);
  } catch {
    return false;
  }
  // A record under some other key wasn't written by this scheme, and writing
  // its path would land beside it rather than on it.
  return stored.rkey === (await recordKeyFor(path));
}

async function loadIndex(records: SpaceRecords): Promise<Map<string, Indexed>> {
  const index = new Map<string, Indexed>();
  for await (const stored of records.listAll()) {
    if (await usable(stored)) index.set(stored.value.path, { rkey: stored.rkey, cid: stored.cid, record: stored.value });
  }
  return index;
}

/**
 * Open the Space as a `Workspace`: list it once, then answer every read from
 * the index. The returned `refresh` re-lists it.
 */
export async function openSpaceWorkspace(records: SpaceRecords, options: SpaceWorkspaceOptions = {}): Promise<SpaceWorkspace> {
  const cache = options.blobCache ?? memoryBlobCache();
  let index = await loadIndex(records);

  /** Mutations run one at a time, in call order; a failed one doesn't stop the next. */
  const serial = makeSerial();

  /** A blob fetch in flight, by record CID, so two reads of one blob download it once. */
  const fetching = new Map<string, Promise<Uint8Array>>();

  function blobBytes(entry: Indexed): Promise<Uint8Array> {
    const { cid, record } = entry;
    let pending = fetching.get(cid);
    if (!pending) {
      pending = (async () => {
        const cached = await cache.get(cid);
        if (cached) return cached;
        const bytes = await records.getBlob(record.blob!);
        await cache.put(cid, bytes);
        return bytes;
      })().finally(() => fetching.delete(cid));
      fetching.set(cid, pending);
    }
    // Each reader gets its own copy: the store may hand the bytes on.
    return pending.then((bytes) => new Uint8Array(bytes));
  }

  /** Bring one index entry in line with what the server just said is at its key. */
  function adopt(path: string, stored: StoredRecord | null): void {
    if (!stored) index.delete(path);
    else if (stored.value.path === path) index.set(path, { rkey: stored.rkey, cid: stored.cid, record: stored.value });
  }

  /** Look again at a key after a refused write; failing to is no worse than not knowing. */
  async function recheck(path: string, rkey: string): Promise<StoredRecord | null | undefined> {
    try {
      const stored = await records.get(rkey);
      adopt(path, stored);
      return stored;
    } catch {
      return undefined;
    }
  }

  /** Record a completed write in the index and the cache; returns the new version. */
  async function settle(path: string, rkey: string, cid: string, record: FileRecord, bytes?: Uint8Array): Promise<string> {
    const previous = index.get(path);
    index.set(path, { rkey, cid, record });
    if (previous?.record.blob && previous.cid !== cid) await cache.delete(previous.cid);
    if (bytes) await cache.put(cid, bytes);
    return cid;
  }

  /** Record a completed move in the index and the cache, whose bytes are kept by version. */
  async function settleMove(from: string, source: Indexed, to: string, rkey: string, cid: string | undefined, record: FileRecord): Promise<void> {
    if (cid === undefined) throw new Error(`The Space didn't say what it stored at ${to}`);
    index.delete(from);
    await settle(to, rkey, cid, record);
    if (source.record.blob) {
      const bytes = await cache.get(source.cid);
      if (bytes) await cache.put(cid, bytes);
      await cache.delete(source.cid);
    }
  }

  /** The record for new content at `path`, uploading a blob when it doesn't go inline. */
  async function contentRecord(path: string, content: string | Uint8Array): Promise<{ record: FileRecord; bytes?: Uint8Array }> {
    const modifiedAt = new Date().toISOString();
    let bytes: Uint8Array;
    if (typeof content === "string") {
      bytes = encoder.encode(content);
      if (bytes.length <= INLINE_TEXT_LIMIT) return { record: { path, text: content, size: bytes.length, modifiedAt } };
    } else {
      // A plain copy: the caller may reuse what it passed.
      bytes = new Uint8Array(content);
    }
    const blob = await records.uploadBlob(bytes);
    return { record: { path, blob, size: bytes.length, modifiedAt }, bytes };
  }

  function makeStore(prefix: StorePrefix): ScribeFs {
    const full = (path: string): string => joinPath(prefix, path);

    function isDir(path: string): boolean {
      if (index.get(path)?.record.dir) return true;
      const inside = `${path}/`;
      for (const key of index.keys()) if (key.startsWith(inside)) return true;
      return false;
    }

    /** Refuse a path whose parent chain runs through a file. */
    function checkParents(segments: string[]): void {
      for (let i = 1; i < segments.length; i++) {
        const parent = index.get(full(segments.slice(0, i).join("/")));
        if (parent && !parent.record.dir) throw new UnsafePathError(`${segments[i - 1]} is not a safe directory.`);
      }
    }

    /** The file at `path`, null when nothing is there, or `UnsafePathError` for a folder or a bad path. */
    function fileAt(path: string): Indexed | null {
      const segments = pathSegments(path);
      if (segments.length === 0) throw new UnsafePathError("the folder itself is not a file");
      checkParents(segments);
      const entry = index.get(full(path));
      if (entry && !entry.record.dir) return entry;
      if (entry || isDir(full(path))) throw new UnsafePathError(`${segments.at(-1)} is not a regular file`);
      return null;
    }

    async function write(path: string, content: string | Uint8Array, opts: WriteOptions = {}): Promise<string> {
      const name = full(path);

      if (opts.expected === null) {
        const segments = pathSegments(path);
        if (segments.length === 0) throw new UnsafePathError("the folder itself is not a file");
        checkParents(segments);
        // Anything at the name, a folder included, takes it.
        if (index.has(name) || isDir(name)) throw new ConflictError(`${path} already exists`);
        const rkey = await recordKeyFor(name);
        const { record, bytes } = await contentRecord(name, content);
        let cid: string;
        try {
          cid = await records.create(rkey, record);
        } catch (error) {
          if (!(error instanceof RecordExistsError)) throw error;
          // Another device got there first.
          await recheck(name, rkey);
          throw new ConflictError(`${path} already exists`);
        }
        return settle(name, rkey, cid, record, bytes);
      }

      const current = fileAt(path);

      if (typeof opts.expected === "string") {
        if (current?.cid !== opts.expected) {
          log("space.conflict", { rkey: current?.rkey, seen: "index" });
          throw new ConflictError(`${path} changed since it was read`);
        }
        // Upload first, so the gap between the re-read and the write is as short as it can be.
        const { record, bytes } = await contentRecord(name, content);
        // Spaces have no compare-and-swap (a stale `swapRecord` is accepted and
        // ignored), so this re-read is the check. A write from another device
        // that lands between it and the `put` below is overwritten without a
        // conflict: inside that window, about one request long, last write wins.
        const stored = await records.get(current.rkey);
        if (stored?.cid !== opts.expected) {
          adopt(name, stored);
          log("space.conflict", { rkey: current.rkey, seen: "server" });
          throw new ConflictError(`${path} changed since it was read`);
        }
        const cid = await records.put(current.rkey, record);
        return settle(name, current.rkey, cid, record, bytes);
      }

      const rkey = current?.rkey ?? (await recordKeyFor(name));
      const { record, bytes } = await contentRecord(name, content);
      const cid = await records.put(rkey, record);
      return settle(name, rkey, cid, record, bytes);
    }

    return {
      async readText(path) {
        const entry = fileAt(path);
        if (!entry) return null;
        const text = entry.record.blob ? decoder.decode(await blobBytes(entry)) : (entry.record.text ?? "");
        return { text, version: entry.cid };
      },

      async readBytes(path) {
        const entry = fileAt(path);
        if (!entry) return null;
        return entry.record.blob ? blobBytes(entry) : encoder.encode(entry.record.text ?? "");
      },

      writeText(path, text, opts) {
        return serial(() => write(path, text, opts));
      },

      writeBytes(path, bytes, opts) {
        return serial(() => write(path, bytes, opts));
      },

      async list(dir) {
        const segments = pathSegments(dir);
        // The folder itself counts as a parent: a file there is not a folder.
        checkParents([...segments, "_"]);
        const inside = `${full(dir)}/`;
        const entries = new Map<string, FsEntry>();
        for (const [path, { record }] of index) {
          if (!path.startsWith(inside)) continue;
          const rest = path.slice(inside.length);
          const slash = rest.indexOf("/");
          if (slash === -1 && !record.dir) {
            entries.set(rest, { name: rest, kind: "file", size: record.size, modified: record.modifiedAt });
          } else {
            const child = slash === -1 ? rest : rest.slice(0, slash);
            if (!entries.has(child)) entries.set(child, { name: child, kind: "dir" });
          }
        }
        return [...entries.values()];
      },

      makeDir(dir) {
        return serial(async () => {
          const segments = pathSegments(dir);
          checkParents([...segments, "_"]);
          if (segments.length === 0) return;
          const name = full(dir);
          if (index.get(name)?.record.dir) return;
          // A marker even when files already imply the folder, so it outlives
          // them as a folder on disk would.
          const rkey = await recordKeyFor(name);
          const record: FileRecord = { path: name, dir: true, size: 0, modifiedAt: new Date().toISOString() };
          try {
            await settle(name, rkey, await records.create(rkey, record), record);
          } catch (error) {
            if (!(error instanceof RecordExistsError)) throw error;
            // Another device wrote at this name first: fine if it made the
            // folder too. A create never replaces, so a file there survives.
            const stored = await recheck(name, rkey);
            if (stored && !stored.value.dir) throw new UnsafePathError(`${segments.at(-1)} is not a safe directory.`);
          }
        });
      },

      move(from, to) {
        return serial(async () => {
          const listed = fileAt(from);
          if (!listed) throw new Error(`${from} doesn't exist`);
          const target = fileAt(to);
          const fromName = full(from);
          const toName = full(to);
          if (fromName === toName) return;
          // The batch writes a copy and deletes the original, so the copy must
          // be of what is there now: another device may have written since the
          // listing. As with a check-and-write, one that lands between this
          // look and the batch is missed.
          adopt(fromName, await records.get(listed.rkey));
          const source = fileAt(from);
          if (!source) throw new ConflictError(`${from} changed since it was read`);
          // Keeps the time it was written, as a rename keeps a file's mtime.
          const record: FileRecord = { ...source.record, path: toName };
          const rkey = target?.rkey ?? (await recordKeyFor(toName));
          const writes: RecordWrite[] = [
            target ? { op: "update", rkey, value: record } : { op: "create", rkey, value: record },
            { op: "delete", rkey: source.rkey },
          ];
          let cids: Map<string, string>;
          try {
            // All or nothing: a failure leaves both paths as they were.
            cids = await records.applyWrites(writes);
          } catch (error) {
            if (error instanceof RecordExistsError) {
              await recheck(toName, rkey);
              throw new ConflictError(`${to} already exists`);
            }
            if (error instanceof RecordMissingError) {
              // Another device removed the source (or the file being replaced).
              await recheck(fromName, source.rkey);
              if (target) await recheck(toName, rkey);
              throw new ConflictError(`${from} changed since it was read`);
            }
            throw error;
          }
          await settleMove(fromName, source, toName, rkey, cids.get(rkey), record);
          if (listed.record.blob && listed.cid !== source.cid) await cache.delete(listed.cid);
        });
      },

      moveDir(from, to) {
        return serial(async () => {
          for (const path of [from, to]) {
            const segments = pathSegments(path);
            if (segments.length === 0) throw new UnsafePathError("the folder itself can't be moved");
            checkParents(segments);
          }
          const fromName = full(from);
          const toName = full(to);
          // As a move looks at its file: what other devices wrote in the folder
          // since goes along. One listing, rather than a request for each file.
          index = await loadIndex(records);
          const folder = index.get(fromName);
          if (folder && !folder.record.dir) throw new UnsafePathError(`${from} is not a folder`);
          if (!isDir(fromName)) throw new ConflictError(`${from} is no longer there`);
          if (index.has(toName) || isDir(toName)) throw new ConflictError(`${to} already exists`);

          const inside = `${fromName}/`;
          const depth = (path: string): number => path.split("/").length;
          const moves = await Promise.all(
            [...index]
              .filter(([path]) => path === fromName || path.startsWith(inside))
              .sort(([a], [b]) => depth(a) - depth(b))
              .map(async ([path, source]) => {
                const target = toName + path.slice(fromName.length);
                return { path, source, target, rkey: await recordKeyFor(target), record: { ...source.record, path: target } };
              }),
          );
          const batches: Array<typeof moves> = [];
          let bytes = 0;
          for (const move of moves) {
            const size = encoder.encode(JSON.stringify(move.record.text ?? "")).length + RECORD_OVERHEAD;
            const batch = batches.at(-1);
            // Each file is two writes: its copy, and the original's end.
            if (batch && (batch.length + 1) * 2 <= MAX_BATCH_WRITES && bytes + size <= MAX_BATCH_BYTES) {
              batch.push(move);
              bytes += size;
            } else {
              batches.push([move]);
              bytes = size;
            }
          }
          for (const batch of batches) {
            let cids: Map<string, string>;
            try {
              cids = await records.applyWrites(
                batch.flatMap(({ source, rkey, record }): RecordWrite[] => [
                  { op: "create", rkey, value: record },
                  { op: "delete", rkey: source.rkey },
                ]),
              );
            } catch (error) {
              // Another device got in between, or only the reply was lost: learn what is there now, if that can be asked.
              index = await loadIndex(records).catch(() => index);
              if (error instanceof RecordExistsError) throw new ConflictError(`${to} already exists`);
              if (error instanceof RecordMissingError) throw new ConflictError(`${from} changed while it was being moved`);
              throw error;
            }
            for (const { path, source, target, rkey, record } of batch) {
              await settleMove(path, source, target, rkey, cids.get(rkey), record);
            }
          }
        });
      },

      remove(path) {
        return serial(async () => {
          const entry = fileAt(path);
          if (!entry) return;
          await records.delete(entry.rkey);
          index.delete(full(path));
          if (entry.record.blob) await cache.delete(entry.cid);
        });
      },

      describe(path) {
        return joinPath(prefix, path);
      },
    };
  }

  /** Everything in a trash, folder markers included, by full path. */
  const trashed = (): Array<[string, Indexed]> => [...index].filter(([path]) => isTrashed(path.slice(path.indexOf("/") + 1)));

  const readOverride = options.readPromptOverride;
  const workspace: Workspace = {
    campaigns: makeStore("campaigns"),
    oneshots: makeStore("oneshots"),
    sources: makeStore("sources"),
    bench: makeStore("bench"),
    config: makeStore("config"),
    readPromptOverride: (ref) => (readOverride ? readOverride(ref, workspace) : Promise.resolve(null)),
  };

  return {
    workspace,
    refresh: () =>
      serial(async () => {
        index = await loadIndex(records);
      }),
    trash() {
      const files = trashed().filter(([, { record }]) => !record.dir);
      return { files: files.length, bytes: files.reduce((sum, [, { record }]) => sum + record.size, 0) };
    },
    emptyTrash() {
      // Now, not in its turn: only what the user was told about, since it can't be brought back.
      const paths = trashed().map(([path]) => path);
      return serial(async () => {
        for (let tries = 1; ; tries++) {
          try {
            const left = paths.flatMap((path) => {
              const entry = index.get(path);
              return entry ? [{ path, entry }] : [];
            });
            for (let at = 0; at < left.length; at += MAX_BATCH_WRITES) {
              const batch = left.slice(at, at + MAX_BATCH_WRITES);
              await records.applyWrites(batch.map(({ entry }) => ({ op: "delete", rkey: entry.rkey })));
              for (const { path, entry } of batch) {
                index.delete(path);
                if (entry.record.blob) await cache.delete(entry.cid);
              }
            }
            return;
          } catch (error) {
            // One gone already refuses its whole batch, and a batch may have landed with only its reply lost: look again.
            index = await loadIndex(records).catch(() => index);
            if (!(error instanceof RecordMissingError)) throw error;
            if (tries === EMPTY_TRIES) throw new ConflictError("the trash is being changed on another device");
          }
        }
      });
    },
    deleteAll: () =>
      // After any write already on its way, so none lands behind the deletion.
      serial(async () => {
        await records.deleteSpace();
        index = new Map();
        await cache.clear();
      }),
  };
}
