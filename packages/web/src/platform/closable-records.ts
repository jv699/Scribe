/**
 * `SpaceRecords` that refuses everything once its account's session has ended.
 * A page kept up after that (so what is typed on it can be copied) must not go
 * on asking with the dead session: the sign-in library looks the session up by
 * account, so once the user has signed in again in another tab, a request from
 * this one would use, and could end, that new session.
 */
import type { SpaceRecords } from "./records.ts";

export const SIGN_IN_ENDED = "Your sign-in has ended, so nothing more can be loaded or saved here.";

export function closableRecords(records: SpaceRecords, closed: () => boolean): SpaceRecords {
  const unlessClosed = async <T>(run: () => Promise<T>): Promise<T> => {
    if (closed()) throw new Error(SIGN_IN_ENDED);
    return run();
  };
  return {
    async *listAll() {
      if (closed()) throw new Error(SIGN_IN_ENDED);
      yield* records.listAll();
    },
    get: (rkey) => unlessClosed(() => records.get(rkey)),
    create: (rkey, value) => unlessClosed(() => records.create(rkey, value)),
    put: (rkey, value) => unlessClosed(() => records.put(rkey, value)),
    delete: (rkey) => unlessClosed(() => records.delete(rkey)),
    applyWrites: (writes) => unlessClosed(() => records.applyWrites(writes)),
    uploadBlob: (bytes) => unlessClosed(() => records.uploadBlob(bytes)),
    getBlob: (ref) => unlessClosed(() => records.getBlob(ref)),
    deleteSpace: () => unlessClosed(() => records.deleteSpace()),
  };
}
