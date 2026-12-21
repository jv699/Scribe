/**
 * The real `SpaceRecords`: the user's private Space through `@atproto/lex-space`.
 * The one file that touches the (beta) Spaces API; everything above it talks
 * to the `SpaceRecords` interface, and tests use a fake of it.
 */
import { Client, getBlobCid, l, type AccountAgent, type BlobRef as LexBlobRef } from "@atproto/lex";
import { SpaceClient, SpaceManager, personalspace } from "@atproto/lex-space";
import { FILE_COLLECTION, SPACE_TYPE } from "./nsid.ts";
import {
  DeleteNotAllowedError,
  RecordExistsError,
  RecordMissingError,
  type BlobRef,
  type FileRecord,
  type RecordWrite,
  type SpaceRecords,
  type StoredRecord,
} from "./records.ts";

/** The schema of a file record; matches `FileRecord`. */
export const fileRecordSchema = l.record(
  "any",
  FILE_COLLECTION,
  l.object({
    path: l.string(),
    dir: l.optional(l.boolean()),
    text: l.optional(l.string()),
    blob: l.optional(l.blob()),
    size: l.integer(),
    modifiedAt: l.string(),
  }),
);

/** The Space type: one per account (`literal:self`), holding file records. */
export const spaceSchema = l.space("literal:self", SPACE_TYPE, [fileRecordSchema]);

export type ScribeSpace = SpaceClient<typeof spaceSchema>;

/** Page size for listing the Space. */
const LIST_PAGE = 100;

/**
 * Whether `error` is the XRPC error `code` (e.g. `RecordAlreadyExists`). Read
 * off the error's `error` field, as `LexError` carries it, rather than by
 * `instanceof`, which a second copy of the library in a bundle would defeat.
 */
function isXrpcError(error: unknown, code: string): boolean {
  return error instanceof Error && "error" in error && error.error === code;
}

/**
 * The signed-in user's Space, created on first use. `agent` is the OAuth
 * session (anything with the user's `did` and a `fetchHandler`). Creating is
 * also how an existing Space is found: `createSpace` answers
 * `SpaceAlreadyExists`, and it is opened by its authority instead, which
 * needs no listing (listing would need `spaceDid` set to the user's DID, or
 * an `authority=*` scope the app doesn't ask for).
 */
export async function openUserSpace(agent: AccountAgent): Promise<ScribeSpace> {
  try {
    return await SpaceClient.createSpace(agent, spaceSchema, { policy: personalspace.policy.$build({}) });
  } catch (error) {
    if (!isXrpcError(error, "SpaceAlreadyExists")) throw error;
    return SpaceClient.openSpace(spaceSchema, { authority: agent.did }, { agent });
  }
}

/** What a listed or fetched record value says, as a `FileRecord`. */
function fromLex(value: {
  path: string;
  dir?: boolean | undefined;
  text?: string | undefined;
  blob?: LexBlobRef | undefined;
  size: number;
  modifiedAt: string;
}): FileRecord {
  const record: FileRecord = { path: value.path, size: value.size, modifiedAt: value.modifiedAt };
  if (value.dir !== undefined) record.dir = value.dir;
  if (value.text !== undefined) record.text = value.text;
  // Opaque above this file: the store only hands it back to `getBlob`.
  if (value.blob !== undefined) record.blob = value.blob as unknown as BlobRef;
  return record;
}

/** A `FileRecord` as a record of the file collection, ready to write. */
function toLex(record: FileRecord) {
  return fileRecordSchema.$build({
    path: record.path,
    size: record.size,
    modifiedAt: record.modifiedAt,
    ...(record.dir !== undefined && { dir: record.dir }),
    ...(record.text !== undefined && { text: record.text }),
    ...(record.blob !== undefined && { blob: record.blob as unknown as LexBlobRef }),
  });
}

/** `SpaceRecords` over an opened Space. */
export function spaceRecords(space: ScribeSpace): SpaceRecords {
  const client = new Client(space.agent);

  return {
    async *listAll() {
      for await (const item of space.listAll(FILE_COLLECTION, { limit: LIST_PAGE })) {
        // A record that doesn't match the schema isn't one of ours to read.
        if (!item.valid) continue;
        yield { rkey: item.rkey, cid: String(item.cid), value: fromLex(item.value) };
      }
    },

    async get(rkey): Promise<StoredRecord | null> {
      try {
        const { cid, value } = await space.get(FILE_COLLECTION, { rkey });
        return { rkey, cid: String(cid), value: fromLex(value) };
      } catch (error) {
        if (isXrpcError(error, "RecordNotFound")) return null;
        throw error;
      }
    },

    async create(rkey, value) {
      try {
        return String((await space.create(toLex(value), { rkey })).cid);
      } catch (error) {
        if (isXrpcError(error, "RecordAlreadyExists")) throw new RecordExistsError(rkey);
        throw error;
      }
    },

    async put(rkey, value) {
      return String((await space.put(toLex(value), { rkey })).cid);
    },

    async delete(rkey) {
      try {
        await space.delete(FILE_COLLECTION, { rkey });
      } catch (error) {
        if (!isXrpcError(error, "RecordNotFound")) throw error;
      }
    },

    async applyWrites(writes: RecordWrite[]) {
      let response;
      try {
        response = await space.applyWrites((op) =>
          writes.map((write) =>
            write.op === "create"
              ? op.create(toLex(write.value), { rkey: write.rkey })
              : write.op === "update"
                ? op.update(toLex(write.value), { rkey: write.rkey })
                : op.delete(FILE_COLLECTION, { rkey: write.rkey }),
          ),
        );
      } catch (error) {
        if (isXrpcError(error, "RecordAlreadyExists")) {
          throw new RecordExistsError(writes.find((write) => write.op === "create")?.rkey ?? "");
        }
        if (isXrpcError(error, "RecordNotFound")) throw new RecordMissingError(error instanceof Error ? error.message : "");
        throw error;
      }
      // Results come back in the order of the writes.
      const results = response.body.results ?? [];
      const cids = new Map<string, string>();
      writes.forEach((write, i) => {
        const result = results[i];
        if (write.op !== "delete" && result && "cid" in result) cids.set(write.rkey, String(result.cid));
      });
      return cids;
    },

    async uploadBlob(bytes) {
      const response = await client.uploadBlob(bytes, { encoding: "application/octet-stream" });
      return response.body.blob as unknown as BlobRef;
    },

    async getBlob(ref) {
      const response = await space.getBlob({ cid: getBlobCid(ref as unknown as LexBlobRef) });
      const body: unknown = response.body;
      if (body instanceof Uint8Array) return body;
      return new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
    },

    async deleteSpace() {
      try {
        await new SpaceManager(space.agent, space.ref).deleteSpace();
      } catch (error) {
        if (isXrpcError(error, "SpaceNotFound")) return;
        if (isXrpcError(error, "ScopeMissingError")) throw new DeleteNotAllowedError();
        throw error;
      }
    },
  };
}

/** Open the signed-in user's Space (creating it on first use) as `SpaceRecords`. */
export async function openSpaceRecords(agent: AccountAgent): Promise<SpaceRecords> {
  return spaceRecords(await openUserSpace(agent));
}
