/**
 * An in-memory `SpaceRecords` that behaves like the real one where the backend
 * can tell: a fresh CID on every write, `RecordExistsError` on a create over
 * an existing key, all-or-nothing `applyWrites`, and blobs. It counts calls so
 * tests can prove reads stay off the network, can fail an operation on cue,
 * and has an `otherDevice` that changes records behind the backend's back
 * (uncounted, as another device's requests would be).
 */
import { recordKeyFor } from "../../src/platform/atproto-fs.ts";
import { INLINE_TEXT_LIMIT } from "../../src/platform/nsid.ts";
import {
  RecordExistsError,
  RecordMissingError,
  type BlobRef,
  type FileRecord,
  type RecordWrite,
  type SpaceRecords,
  type StoredRecord,
} from "../../src/platform/records.ts";

export type SpaceOperation = "listAll" | "get" | "create" | "put" | "delete" | "applyWrites" | "uploadBlob" | "getBlob" | "deleteSpace";

export interface FakeSpace extends SpaceRecords {
  /** Calls made through the `SpaceRecords` interface, by operation. */
  calls: Record<SpaceOperation, number>;
  /** All counted calls. */
  totalCalls(): number;
  resetCalls(): void;
  /** Make the next call of `operation` throw `error` (before it changes anything). */
  failNext(operation: SpaceOperation, error: Error): void;
  /** Every stored record by full path, sorted, for assertions. */
  snapshot(): Array<{ path: string; cid: string; record: FileRecord }>;
  /** Let the next `create` or `put` land, then throw `error`: the reply was lost on its way back. */
  loseReply(operation: "create" | "put", error: Error): void;
  /** Writes from another device: same key scheme, blobs past the inline limit, no counted calls. */
  otherDevice: {
    writeText(path: string, text: string): Promise<string>;
    makeDir(path: string): Promise<string>;
    remove(path: string): Promise<void>;
  };
}

const copy = <T>(value: T): T => structuredClone(value);

export function makeFakeSpace(): FakeSpace {
  const records = new Map<string, { cid: string; value: FileRecord }>();
  const blobs = new Map<string, Uint8Array>();
  let counter = 0;
  const failures = new Map<SpaceOperation, Error>();
  const lostReplies = new Map<SpaceOperation, Error>();

  const operations: SpaceOperation[] = ["listAll", "get", "create", "put", "delete", "applyWrites", "uploadBlob", "getBlob", "deleteSpace"];
  const calls = Object.fromEntries(operations.map((op) => [op, 0])) as Record<SpaceOperation, number>;

  function call(operation: SpaceOperation): void {
    calls[operation]++;
    const failure = failures.get(operation);
    if (failure) {
      failures.delete(operation);
      throw failure;
    }
  }

  /** Throw in place of the reply to a write that landed, when a test asked for that. */
  function reply(operation: SpaceOperation, cid: string): string {
    const lost = lostReplies.get(operation);
    lostReplies.delete(operation);
    if (lost) throw lost;
    return cid;
  }

  function storeBlob(bytes: Uint8Array): BlobRef {
    const ref = `blob${++counter}`;
    blobs.set(ref, new Uint8Array(bytes));
    return { $type: "blob", ref, size: bytes.length };
  }

  const freshCid = (): string => `bafyfake${++counter}`;

  function store(rkey: string, value: FileRecord): string {
    const cid = freshCid();
    records.set(rkey, { cid, value: copy(value) });
    return cid;
  }

  const stored = (rkey: string): StoredRecord | null => {
    const found = records.get(rkey);
    return found ? { rkey, cid: found.cid, value: copy(found.value) } : null;
  };

  const space: FakeSpace = {
    calls,
    totalCalls: () => Object.values(calls).reduce((sum, n) => sum + n, 0),
    resetCalls() {
      for (const op of operations) calls[op] = 0;
    },
    failNext(operation, error) {
      failures.set(operation, error);
    },
    loseReply(operation, error) {
      lostReplies.set(operation, error);
    },
    snapshot() {
      return [...records.values()]
        .map(({ cid, value }) => ({ path: value.path, cid, record: copy(value) }))
        .sort((a, b) => a.path.localeCompare(b.path));
    },

    async *listAll() {
      call("listAll");
      // Like listRecords: by key, from a snapshot taken when the listing starts.
      for (const rkey of [...records.keys()].sort()) {
        const record = stored(rkey);
        if (record) yield record;
      }
    },
    async get(rkey) {
      call("get");
      return stored(rkey);
    },
    async create(rkey, value) {
      call("create");
      if (records.has(rkey)) throw new RecordExistsError(rkey);
      return reply("create", store(rkey, value));
    },
    async put(rkey, value) {
      call("put");
      return reply("put", store(rkey, value));
    },
    async delete(rkey) {
      call("delete");
      records.delete(rkey);
    },
    async applyWrites(writes: RecordWrite[]) {
      call("applyWrites");
      // Check everything first, so a refused batch applies nothing.
      for (const write of writes) {
        if (write.op === "create" && records.has(write.rkey)) throw new RecordExistsError(write.rkey);
        if (write.op !== "create" && !records.has(write.rkey)) throw new RecordMissingError(write.rkey);
      }
      const cids = new Map<string, string>();
      for (const write of writes) {
        if (write.op === "delete") records.delete(write.rkey);
        else cids.set(write.rkey, store(write.rkey, write.value));
      }
      return cids;
    },
    async uploadBlob(bytes) {
      call("uploadBlob");
      return storeBlob(bytes);
    },
    async getBlob(ref: BlobRef) {
      call("getBlob");
      const bytes = blobs.get(String(ref["ref"]));
      if (!bytes) throw new Error("BlobNotFound");
      return new Uint8Array(bytes);
    },

    async deleteSpace() {
      call("deleteSpace");
      records.clear();
      blobs.clear();
    },

    otherDevice: {
      async writeText(path, text) {
        const bytes = new TextEncoder().encode(text);
        const content = bytes.length > INLINE_TEXT_LIMIT ? { blob: storeBlob(bytes) } : { text };
        return store(await recordKeyFor(path), { path, ...content, size: bytes.length, modifiedAt: new Date().toISOString() });
      },
      async makeDir(path) {
        return store(await recordKeyFor(path), { path, dir: true, size: 0, modifiedAt: new Date().toISOString() });
      },
      async remove(path) {
        records.delete(await recordKeyFor(path));
      },
    },
  };
  return space;
}
