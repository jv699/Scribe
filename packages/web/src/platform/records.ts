/**
 * What the web's `ScribeFs` needs from the user's private Space, and nothing
 * more: one record per file (or folder marker), addressed by a record key the
 * backend derives from the file's path. `space-records.ts` implements it over
 * `@atproto/lex-space`; tests use an in-memory fake with the same behavior.
 *
 * Kept this small so the backend can be tested without a network, and so the
 * beta Spaces API is touched in exactly one file.
 */

/** A stored file, or a folder marker. The path includes the store's prefix (`campaigns/…`). */
export interface FileRecord {
  /** Logical path from the Space's root, e.g. `campaigns/Curse of Strahd/campaign.md`. */
  path: string;
  /** A folder marker: no `text` or `blob`, `size` 0. Lets an empty folder be listed. */
  dir?: boolean;
  /** The file's text, when it fits inline (see `INLINE_TEXT_LIMIT` in `nsid.ts`). */
  text?: string;
  /** The file's bytes, stored as a blob: binary files, and text too big to inline. */
  blob?: BlobRef;
  /** Size in bytes (UTF-8 for text). */
  size: number;
  /** ISO time of the write that made this version. */
  modifiedAt: string;
}

/** A blob reference as the PDS returns it from `uploadBlob`; opaque to the backend. */
export type BlobRef = { readonly $type?: "blob" } & Record<string, unknown>;

export interface StoredRecord {
  rkey: string;
  /** The record's CID: its version. */
  cid: string;
  value: FileRecord;
}

export type RecordWrite =
  | { op: "create"; rkey: string; value: FileRecord }
  | { op: "update"; rkey: string; value: FileRecord }
  | { op: "delete"; rkey: string };

/** `create` found a record at the key already. */
export class RecordExistsError extends Error {
  constructor(rkey: string) {
    super(`A record already exists at ${rkey}`);
    this.name = "RecordExistsError";
  }
}

/**
 * A batch updated or deleted a record that isn't there (another device removed
 * it). Verified live: the Space refuses the whole batch with `RecordNotFound`.
 */
export class RecordMissingError extends Error {
  constructor(detail: string) {
    super(`A record the batch changes is gone: ${detail}`);
    this.name = "RecordMissingError";
  }
}

/** The sign-in doesn't cover deleting the Space: it was made before the app asked for that. */
export class DeleteNotAllowedError extends Error {
  constructor() {
    super("This sign-in doesn't include permission to delete your space. Sign out, sign in again, and then delete.");
    this.name = "DeleteNotAllowedError";
  }
}

export interface SpaceRecords {
  /** Every record, in pages. Called once when the store opens, and again to refresh. */
  listAll(): AsyncIterable<StoredRecord>;
  /** One record as it is on the server now, or null. */
  get(rkey: string): Promise<StoredRecord | null>;
  /** Create at `rkey`; throws `RecordExistsError` when something is there. Returns the CID. */
  create(rkey: string, value: FileRecord): Promise<string>;
  /** Create or replace at `rkey`. Returns the CID. */
  put(rkey: string, value: FileRecord): Promise<string>;
  /** Delete at `rkey`; nothing there is fine. */
  delete(rkey: string): Promise<void>;
  /**
   * Several writes at once, all or none. Returns the new CID of each
   * create/update, by record key. A create over an existing record throws
   * `RecordExistsError`, and an update or delete of a missing record
   * `RecordMissingError`; either way nothing is applied.
   */
  applyWrites(writes: RecordWrite[]): Promise<Map<string, string>>;
  /** Upload bytes for a record to reference. */
  uploadBlob(bytes: Uint8Array): Promise<BlobRef>;
  /** The bytes of a blob a record references. */
  getBlob(ref: BlobRef): Promise<Uint8Array>;
  /**
   * Delete the whole Space and everything in it, for good. Already gone is
   * fine; `DeleteNotAllowedError` when the sign-in lacks the permission.
   */
  deleteSpace(): Promise<void>;
}
