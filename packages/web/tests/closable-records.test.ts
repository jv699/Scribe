import { expect, test } from "bun:test";
import { openSpaceWorkspace } from "../src/platform/atproto-fs.ts";
import { closableRecords, SIGN_IN_ENDED } from "../src/platform/closable-records.ts";
import type { FileRecord } from "../src/platform/records.ts";
import { makeFakeSpace } from "./helpers/fake-space.ts";

const file: FileRecord = { path: "campaigns/a.md", text: "hi", size: 2, modifiedAt: "2026-01-01T00:00:00Z" };

test("a closed Space refuses every request without making it", async () => {
  const fake = makeFakeSpace();
  let closed = false;
  const records = closableRecords(fake, () => closed);
  const { workspace, refresh } = await openSpaceWorkspace(records);
  await workspace.campaigns.writeText("a.md", "saved");
  closed = true;
  fake.resetCalls();

  // What the page already has can still be read, to be copied.
  expect((await workspace.campaigns.readText("a.md"))?.text).toBe("saved");
  const refused: Array<() => Promise<unknown>> = [
    () => workspace.campaigns.writeText("a.md", "again"),
    () => workspace.campaigns.writeText("b.md", "new", { expected: null }),
    () => refresh(),
    () => records.get("k"),
    () => records.create("k", file),
    () => records.put("k", file),
    () => records.delete("k"),
    () => records.applyWrites([{ op: "delete", rkey: "k" }]),
    () => records.uploadBlob(new Uint8Array(1)),
    () => records.getBlob({} as never),
    () => records.deleteSpace(),
  ];
  for (const request of refused) expect(await request().then(() => "done", (error: Error) => error.message)).toBe(SIGN_IN_ENDED);
  expect(fake.totalCalls()).toBe(0);
});
