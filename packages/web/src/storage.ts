/**
 * Opens the signed-in user's Space as a core `Workspace`: the Space (created
 * on first sign-in) → `SpaceRecords` → the indexed `ScribeFs` stores.
 */
import type { OAuthSession } from "@atproto/oauth-client-browser";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import { openSpaceWorkspace } from "./platform/atproto-fs.ts";
import { closableCache, openBlobCache } from "./platform/blob-cache.ts";
import { closableRecords } from "./platform/closable-records.ts";
import { loggedRecords } from "./platform/logged-records.ts";
import { openSpaceRecords } from "./platform/space-records.ts";

export interface OpenedSpace {
  workspace: Workspace;
  /** Re-read the Space, to pick up changes made on another device. */
  refresh(): Promise<void>;
  /** What is in the trash, as last listed. */
  trash(): { files: number; bytes: number };
  /** Delete what `trash` counts, for good. */
  emptyTrash(): Promise<void>;
  /** Delete the Space and everything in it, for good. Sign out afterward: the workspace is useless. */
  deleteAll(): Promise<void>;
}

/** One cache per account: IndexedDB is shared by everyone who signs in on this browser. */
export function blobCacheName(did: string): string {
  return `scribe-blobs:${did}`;
}

/** Closes what this page has open of each account, by DID, for `forgetAccount`. */
const openSpaces = new Map<string, Array<() => void>>();

export async function openWorkspace(session: OAuthSession): Promise<OpenedSpace> {
  const cache = closableCache(openBlobCache(blobCacheName(session.did)));
  let closed = false;
  const close = () => {
    closed = true;
    cache.close();
  };
  openSpaces.set(session.did, [...(openSpaces.get(session.did) ?? []), close]);
  const records = await openSpaceRecords(session);
  return openSpaceWorkspace(closableRecords(loggedRecords(records), () => closed), { blobCache: cache });
}

/**
 * Drop what this browser keeps of an account's Space (cached blobs). Called
 * whenever its session ends, however it ends, so nothing lingers on a shared
 * computer. What is open of it closes first: a download still running must not
 * store its file after the clearing, and a page still up must not make requests
 * with a session that is over (see `closableRecords`). Never throws.
 */
export async function forgetAccount(did: string): Promise<void> {
  for (const close of openSpaces.get(did) ?? []) close();
  openSpaces.delete(did);
  await openBlobCache(blobCacheName(did)).clear();
}
