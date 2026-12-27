/**
 * Development-only check of the storage layer against a real Space: the
 * adapter cases the fake can only assume, and the main `ScribeFs` operations
 * end to end. Served by `dev-server.ts` at /live-check, never built.
 * Re-run it after upgrading `@atproto/lex-space`.
 */
import { isConflict } from "@scribe/core/platform/fs.ts";
import { makeOAuthClient, resumeSession } from "../src/auth.ts";
import { openSpaceWorkspace, recordKeyFor } from "../src/platform/atproto-fs.ts";
import { memoryBlobCache } from "../src/platform/blob-cache.ts";
import { RecordExistsError, type FileRecord, type SpaceRecords } from "../src/platform/records.ts";
import { openSpaceRecords } from "../src/platform/space-records.ts";

type Row = { step: string; ok: boolean; detail: unknown };
const rows: Row[] = [];
(window as unknown as { liveCheck: Row[] }).liveCheck = rows;
const log = document.getElementById("log")!;
const status = document.getElementById("status")!;

function show(step: string, ok: boolean, detail: unknown): void {
  rows.push({ step, ok, detail });
  const item = document.createElement("li");
  item.className = ok ? "ok" : "error";
  item.textContent = `${ok ? "PASS" : "FAIL"} ${step}: ${JSON.stringify(detail)}`;
  log.append(item);
}

function describeError(error: unknown) {
  const e = error as { name?: string; error?: string; status?: number; message?: string };
  return { name: e?.name, error: e?.error, status: e?.status, message: String(e?.message ?? error).slice(0, 300) };
}

async function check(step: string, run: () => Promise<{ ok?: boolean; detail?: unknown } | void>): Promise<void> {
  try {
    const result = (await run()) ?? {};
    show(step, result.ok ?? true, result.detail ?? "ok");
  } catch (error) {
    show(step, false, describeError(error));
  }
}

const ROOT = "bench/.live-check";
const now = () => new Date().toISOString();
const textRecord = (path: string, text: string): FileRecord => ({ path, text, size: new TextEncoder().encode(text).length, modifiedAt: now() });

async function adapterChecks(records: SpaceRecords): Promise<string[]> {
  const keys: string[] = [];
  const key = async (name: string) => {
    const k = await recordKeyFor(`${ROOT}/raw/${name}`);
    keys.push(k);
    return k;
  };
  const missing = await key("missing");

  await check("get of a missing record is null", async () => {
    const got = await records.get(missing);
    return { ok: got === null, detail: got };
  });
  await check("delete of a missing record is fine", async () => {
    await records.delete(missing);
  });

  const a = await key("a");
  await check("create, then a second create at the key is RecordExistsError", async () => {
    await records.create(a, textRecord(`${ROOT}/raw/a`, "one"));
    try {
      await records.create(a, textRecord(`${ROOT}/raw/a`, "two"));
      return { ok: false, detail: "second create succeeded" };
    } catch (error) {
      return { ok: error instanceof RecordExistsError, detail: describeError(error) };
    }
  });

  const b = await key("b");
  const c = await key("c");
  await check("applyWrites returns a CID for each create and update, matching get", async () => {
    await records.create(c, textRecord(`${ROOT}/raw/c`, "to delete"));
    const cids = await records.applyWrites([
      { op: "create", rkey: b, value: textRecord(`${ROOT}/raw/b`, "bee") },
      { op: "update", rkey: a, value: textRecord(`${ROOT}/raw/a`, "updated") },
      { op: "delete", rkey: c },
    ]);
    const [gotA, gotB, gotC] = await Promise.all([records.get(a), records.get(b), records.get(c)]);
    return {
      ok: cids.get(a) === gotA?.cid && cids.get(b) === gotB?.cid && gotC === null && !cids.has(c),
      detail: { returned: Object.fromEntries(cids), a: gotA?.cid, b: gotB?.cid, cDeleted: gotC === null },
    };
  });

  const ghost = await key("ghost");
  await check("applyWrites with an update of a missing record (behavior, either is acceptable)", async () => {
    try {
      const cids = await records.applyWrites([{ op: "update", rkey: ghost, value: textRecord(`${ROOT}/raw/ghost`, "boo") }]);
      return { detail: { outcome: "accepted: update creates", cid: cids.get(ghost) } };
    } catch (error) {
      return { detail: { outcome: "refused", ...describeError(error) } };
    }
  });
  await check("applyWrites with a delete of a missing record (behavior, either is acceptable)", async () => {
    try {
      await records.applyWrites([{ op: "delete", rkey: missing }]);
      return { detail: "accepted" };
    } catch (error) {
      return { detail: { outcome: "refused", ...describeError(error) } };
    }
  });
  await check("a failed batch applies nothing", async () => {
    const d = await key("d");
    try {
      await records.applyWrites([
        { op: "create", rkey: d, value: textRecord(`${ROOT}/raw/d`, "should not stay") },
        { op: "create", rkey: a, value: textRecord(`${ROOT}/raw/a`, "clash") },
      ]);
      return { ok: false, detail: "clashing batch succeeded" };
    } catch (error) {
      const left = await records.get(d);
      return { ok: error instanceof RecordExistsError && left === null, detail: { error: describeError(error), dLeft: left !== null } };
    }
  });

  await check("a blob uploads, is referenced, and downloads byte for byte", async () => {
    const bytes = new Uint8Array(300 * 1024);
    crypto.getRandomValues(bytes.subarray(0, 65536));
    bytes.set(bytes.subarray(0, 65536), 65536);
    const blob = await records.uploadBlob(bytes);
    const k = await key("blob");
    await records.put(k, { path: `${ROOT}/raw/blob`, blob, size: bytes.length, modifiedAt: now() });
    const stored = await records.get(k);
    const back = await records.getBlob(stored!.value.blob!);
    const same = back.length === bytes.length && back.every((byte, i) => byte === bytes[i]);
    return { ok: same, detail: { length: back.length, same } };
  });
  return keys;
}

async function storeChecks(records: SpaceRecords): Promise<void> {
  const opened = await openSpaceWorkspace(records, { blobCache: memoryBlobCache() });
  const fs = opened.workspace.bench;
  const dir = ".live-check/store";
  let version = "";

  await check("exclusive create, then read back", async () => {
    version = await fs.writeText(`${dir}/notes.md`, "# Notes\n", { expected: null });
    const read = await fs.readText(`${dir}/notes.md`);
    return { ok: read?.text === "# Notes\n" && read.version === version, detail: read };
  });
  await check("check-and-write with the read version", async () => {
    version = await fs.writeText(`${dir}/notes.md`, "# Notes\n\nmore\n", { expected: version });
  });
  await check("check-and-write with a stale version is a conflict", async () => {
    try {
      await fs.writeText(`${dir}/notes.md`, "lost", { expected: "bafy-stale" });
      return { ok: false, detail: "stale write succeeded" };
    } catch (error) {
      return { ok: isConflict(error), detail: describeError(error) };
    }
  });
  const big = "the quick brown fox\n".repeat(16 * 1024);
  await check("text over 256 KiB goes in a blob and round-trips", async () => {
    await fs.writeText(`${dir}/big.md`, big);
    const reopened = await openSpaceWorkspace(records, { blobCache: memoryBlobCache() });
    const read = await reopened.workspace.bench.readText(`${dir}/big.md`);
    return { ok: read?.text === big, detail: { bytes: big.length, matched: read?.text === big } };
  });
  await check("makeDir leaves an empty folder that a reload still lists", async () => {
    await fs.makeDir(`${dir}/empty`);
    const reopened = await openSpaceWorkspace(records, { blobCache: memoryBlobCache() });
    const entries = await reopened.workspace.bench.list(dir);
    return { ok: entries.some((e) => e.name === "empty" && e.kind === "dir"), detail: entries.map((e) => `${e.kind}:${e.name}`) };
  });
  await check("move carries a file into a new folder in one batch", async () => {
    await fs.move(`${dir}/notes.md`, `${dir}/moved/notes.md`);
    const reopened = await openSpaceWorkspace(records, { blobCache: memoryBlobCache() });
    const there = await reopened.workspace.bench.readText(`${dir}/moved/notes.md`);
    const gone = await reopened.workspace.bench.readText(`${dir}/notes.md`);
    return { ok: there?.text === "# Notes\n\nmore\n" && gone === null, detail: { there: there?.text, gone: gone === null } };
  });
  await check("move carries a file kept in a blob, whose text still downloads", async () => {
    await fs.move(`${dir}/big.md`, `${dir}/moved-big/big.md`);
    // A fresh cache, so the text comes from the blob the moved record points at.
    const reopened = await openSpaceWorkspace(records, { blobCache: memoryBlobCache() });
    const there = await reopened.workspace.bench.readText(`${dir}/moved-big/big.md`);
    const gone = await reopened.workspace.bench.readText(`${dir}/big.md`);
    return { ok: there?.text === big && gone === null, detail: { matched: there?.text === big, gone: gone === null } };
  });
  await check("moveDir carries a folder whose files take more than one batch", async () => {
    // Every quote is two bytes in a request, so these fill batches as far as they go.
    const quotes = '"'.repeat(200 * 1024);
    for (const n of [1, 2, 3]) await fs.writeText(`${dir}/folder/deep/${n}.md`, quotes);
    await fs.writeText(`${dir}/folder/top.md`, "top");
    await fs.moveDir(`${dir}/folder`, `${dir}/trash/folder`);
    const reopened = (await openSpaceWorkspace(records, { blobCache: memoryBlobCache() })).workspace.bench;
    const deep = await Promise.all([1, 2, 3].map((n) => reopened.readText(`${dir}/trash/folder/deep/${n}.md`)));
    const top = await reopened.readText(`${dir}/trash/folder/top.md`);
    const left = await reopened.list(`${dir}/folder`);
    const whole = top?.text === "top" && deep.every((read) => read?.text === quotes);
    return { ok: whole && left.length === 0, detail: { whole, left: left.length } };
  });
  await check("a reload reports the same versions and modified stamps", async () => {
    const before = await fs.list(`${dir}/moved`);
    const reopened = await openSpaceWorkspace(records, { blobCache: memoryBlobCache() });
    const after = await reopened.workspace.bench.list(`${dir}/moved`);
    const v1 = (await fs.readText(`${dir}/moved/notes.md`))?.version;
    const v2 = (await reopened.workspace.bench.readText(`${dir}/moved/notes.md`))?.version;
    return { ok: JSON.stringify(before) === JSON.stringify(after) && v1 === v2, detail: { before, after, sameVersion: v1 === v2 } };
  });
}

async function cleanUp(records: SpaceRecords, rawKeys: string[]): Promise<void> {
  await check("clean up every test record", async () => {
    let removed = 0;
    for await (const stored of records.listAll()) {
      if (stored.value.path.startsWith(`${ROOT}/`)) {
        await records.delete(stored.rkey);
        removed++;
      }
    }
    for (const k of rawKeys) await records.delete(k);
    const left: string[] = [];
    for await (const stored of records.listAll()) if (stored.value.path.startsWith(`${ROOT}/`)) left.push(stored.value.path);
    return { ok: left.length === 0, detail: { removed, left } };
  });
}

document.getElementById("run")!.addEventListener("click", async () => {
  rows.length = 0;
  log.replaceChildren();
  const client = await makeOAuthClient(() => (status.textContent = "Sign-in was lost."));
  const session = await resumeSession(client);
  if (!session) {
    status.textContent = "Not signed in: sign in on the app's home page, then come back.";
    return;
  }
  status.textContent = `Running as ${session.did}…`;
  const records = await openSpaceRecords(session);
  let rawKeys: string[] = [];
  try {
    rawKeys = await adapterChecks(records);
    await storeChecks(records);
  } finally {
    await cleanUp(records, rawKeys);
  }
  const failed = rows.filter((row) => !row.ok).length;
  status.textContent = failed ? `Done: ${failed} failed.` : `Done: all ${rows.length} passed.`;
});
