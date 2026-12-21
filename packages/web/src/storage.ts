/**
 * Opens the signed-in user's Space as a core `Workspace`: the Space (created
 * on first sign-in) → `SpaceRecords` → the indexed `ScribeFs` stores.
 */
import type { OAuthSession } from "@atproto/oauth-client-browser";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import { openSpaceWorkspace } from "./platform/atproto-fs.ts";
import { openBlobCache } from "./platform/blob-cache.ts";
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

export async function openWorkspace(session: OAuthSession): Promise<OpenedSpace> {
  const records = await openSpaceRecords(session);
  return openSpaceWorkspace(records, { blobCache: openBlobCache(blobCacheName(session.did)) });
}

/**
 * Drop what this browser keeps of an account's Space (cached blobs). Called
 * whenever its session ends, however it ends, so nothing lingers on a shared
 * computer. Never throws.
 */
export async function forgetAccount(did: string): Promise<void> {
  await openBlobCache(blobCacheName(did)).clear();
}
