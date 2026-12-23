/**
 * `SpaceRecords` that logs each request it passes on: what it was, how long it
 * took, and how it failed. A file is named by its record key, a hash of its
 * path; the path itself holds campaign names, so it is logged only as content.
 */
import { log, logContent, since } from "@scribe/core/platform/logger.ts";
import { errorFields } from "../log.ts";
import type { FileRecord, SpaceRecords } from "./records.ts";

async function timed<T>(op: string, about: Record<string, unknown>, run: () => Promise<T>, found?: (result: T) => Record<string, unknown>): Promise<T> {
  const started = performance.now();
  try {
    const result = await run();
    log(`space.${op}`, { ...about, ms: since(started), ...found?.(result) });
    return result;
  } catch (error) {
    log(`space.${op}`, { ...about, ms: since(started), failed: true, ...errorFields(error) });
    throw error;
  }
}

/** What to say of a record being written. */
function of(rkey: string, value: FileRecord): Record<string, unknown> {
  return { rkey, bytes: value.size, ...(value.dir && { dir: true }), ...(value.blob && { blob: true }), ...(logContent() && { path: value.path }) };
}

export function loggedRecords(records: SpaceRecords): SpaceRecords {
  return {
    async *listAll() {
      const started = performance.now();
      let count = 0;
      try {
        for await (const stored of records.listAll()) {
          count++;
          yield stored;
        }
      } catch (error) {
        log("space.list", { records: count, ms: since(started), failed: true, ...errorFields(error) });
        throw error;
      }
      log("space.list", { records: count, ms: since(started) });
    },
    get: (rkey) => timed("get", { rkey }, () => records.get(rkey), (stored) => ({ found: stored !== null })),
    create: (rkey, value) => timed("create", of(rkey, value), () => records.create(rkey, value)),
    put: (rkey, value) => timed("put", of(rkey, value), () => records.put(rkey, value)),
    delete: (rkey) => timed("delete", { rkey }, () => records.delete(rkey)),
    applyWrites: (writes) =>
      timed("batch", { writes: writes.map((write) => `${write.op} ${write.rkey}`) }, () => records.applyWrites(writes)),
    uploadBlob: (bytes) => timed("upload-blob", { bytes: bytes.length }, () => records.uploadBlob(bytes)),
    getBlob: (ref) => timed("get-blob", {}, () => records.getBlob(ref), (bytes) => ({ bytes: bytes.length })),
    deleteSpace: () => timed("delete-space", {}, () => records.deleteSpace()),
  };
}
