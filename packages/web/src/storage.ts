/**
 * Opens the signed-in user's Space as a core `Workspace`: the Space (created
 * on first sign-in) → `SpaceRecords` → the indexed `ScribeFs` stores.
 */
import type { OAuthSession } from "@atproto/oauth-client-browser";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import { openSpaceWorkspace } from "./platform/atproto-fs.ts";
import { closableCache, openBlobCache, type ClosableCache } from "./platform/blob-cache.ts";
import { loggedRecords } from "./platform/logged-records.ts";
import { openSpaceRecords } from "./platform/space-records.ts";

export interface OpenedSpace {
  workspace: Workspace;
  /** Re-read the Space, to pick up changes made on another device. */
  refresh(): Promise<void>;
  /** Delete the Space and everything in it, for good. Sign out afterward: the workspace is useless. */
  deleteAll(): Promise<void>;
}

/** One cache per account: IndexedDB is shared by everyone who signs in on this browser. */
export function blobCacheName(did: string): string {
  return `scribe-blobs:${did}`;
}

/** The caches this page has open, by account, so `forgetAccount` can close them. */
const openCaches = new Map<string, ClosableCache[]>();

export async function openWorkspace(session: OAuthSession): Promise<OpenedSpace> {
  const cache = closableCache(openBlobCache(blobCacheName(session.did)));
  openCaches.set(session.did, [...(openCaches.get(session.did) ?? []), cache]);
  const records = await openSpaceRecords(session);
  return openSpaceWorkspace(loggedRecords(records), { blobCache: cache });
}

/**
 * Drop what this browser keeps of an account's Space (cached blobs). Called
 * whenever its session ends, however it ends, so nothing lingers on a shared
 * computer. The open caches close first: a download still running must not
 * store its file after the clearing. Never throws.
 */
export async function forgetAccount(did: string): Promise<void> {
  for (const cache of openCaches.get(did) ?? []) cache.close();
  openCaches.delete(did);
  await openBlobCache(blobCacheName(did)).clear();
}
