/**
 * Blob bytes kept on this device, keyed by a content address (the web store
 * uses the record's CID), so a blob is downloaded once and a reload doesn't
 * fetch it again. What a key names never changes, so nothing here goes stale.
 *
 * A cache, not storage: every failure (no IndexedDB, private browsing, a full
 * quota) reads as a miss or a write that didn't happen, and the caller fetches
 * the bytes again. The data stays in this browser after sign-out until
 * `clear()` is called, so signing out should call it. Implementations never
 * throw: the store calls them after a write has already landed.
 */

export interface BlobCache {
  /** The bytes stored under `key`, or null. */
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  /** Forget everything (on sign-out). */
  clear(): Promise<void>;
}

/** A cache that lasts as long as the page: tests, and browsers without IndexedDB. */
export function memoryBlobCache(): BlobCache {
  const entries = new Map<string, Uint8Array>();
  return {
    async get(key) {
      const bytes = entries.get(key);
      return bytes ? new Uint8Array(bytes) : null;
    },
    async put(key, bytes) {
      entries.set(key, new Uint8Array(bytes));
    },
    async delete(key) {
      entries.delete(key);
    },
    async clear() {
      entries.clear();
    },
  };
}

export interface ClosableCache extends BlobCache {
  /** Stop keeping anything: from now on nothing is found and nothing is stored. Clearing still works. */
  close(): void;
}

/**
 * `cache`, able to be closed for good. A download still running when the
 * account signs out finishes after its cache was cleared, and would store the
 * file again.
 */
export function closableCache(cache: BlobCache): ClosableCache {
  let closed = false;
  return {
    get: async (key) => (closed ? null : cache.get(key)),
    put: async (key, bytes) => {
      if (!closed) await cache.put(key, bytes);
    },
    delete: (key) => cache.delete(key),
    clear: () => cache.clear(),
    close: () => {
      closed = true;
    },
  };
}

const STORE = "blobs";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * IndexedDB when the browser has it, otherwise `memoryBlobCache()`. `name` is
 * the database; give each account its own (e.g. with its DID in the name) so
 * one account's cache is never another's.
 */
export function openBlobCache(name = "scribe-blobs"): BlobCache {
  const factory: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB;
  if (!factory) return memoryBlobCache();

  let db: Promise<IDBDatabase | null> | undefined;
  const open = (): Promise<IDBDatabase | null> =>
    (db ??= new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = factory.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }));

  async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
    try {
      const database = await open();
      if (!database) return null;
      return await request(action(database.transaction(STORE, mode).objectStore(STORE)));
    } catch {
      return null;
    }
  }

  return {
    async get(key) {
      const value: unknown = await run("readonly", (store) => store.get(key));
      return value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : null;
    },
    async put(key, bytes) {
      await run("readwrite", (store) => store.put(new Uint8Array(bytes), key));
    },
    async delete(key) {
      await run("readwrite", (store) => store.delete(key));
    },
    async clear() {
      await run("readwrite", (store) => store.clear());
    },
  };
}
