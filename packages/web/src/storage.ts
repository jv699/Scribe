/**
 * Opens the signed-in user's Space as a core `Workspace`: the Space (created
 * on first sign-in) → `SpaceRecords` → the indexed `ScribeFs` stores.
 */
import type { OAuthSession } from "@atproto/oauth-client-browser";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import { openSpaceWorkspace } from "./platform/atproto-fs.ts";
import { openBlobCache, type BlobCache } from "./platform/blob-cache.ts";
import { openSpaceRecords } from "./platform/space-records.ts";

export interface OpenedSpace {
  workspace: Workspace;
  /** Re-read the Space, to pick up changes made on another device. */
  refresh(): Promise<void>;
  /** Drop what this browser keeps of the Space (cached blobs), for sign-out. */
  forget(): Promise<void>;
}

/** One cache per account: IndexedDB is shared by everyone who signs in on this browser. */
export function blobCacheName(did: string): string {
  return `scribe-blobs:${did}`;
}

export async function openWorkspace(session: OAuthSession): Promise<OpenedSpace> {
  const records = await openSpaceRecords(session);
  const blobCache: BlobCache = openBlobCache(blobCacheName(session.did));
  const { workspace, refresh } = await openSpaceWorkspace(records, { blobCache });
  return { workspace, refresh, forget: () => blobCache.clear() };
}
