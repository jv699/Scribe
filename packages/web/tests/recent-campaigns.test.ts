import { expect, test } from "bun:test";
import { createCampaign, listCampaigns } from "@scribe/core/store/campaigns.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import { byRecency, rememberCampaign } from "../src/campaign/recent.ts";

async function campaigns(...names: string[]) {
  const workspace = makeMemoryWorkspace();
  for (const name of names) await createCampaign(workspace.campaigns, { name, system: "", description: "" });
  const order = async () => (await byRecency(workspace, await listCampaigns(workspace.campaigns))).map(({ name }) => name);
  return { workspace, order };
}

test("the campaign opened last comes first, then the ones before it, then the newest made", async () => {
  const { workspace, order } = await campaigns("A", "B", "C", "D");
  expect(await order()).toEqual(["D", "C", "B", "A"]);
  await rememberCampaign(workspace, "A");
  await rememberCampaign(workspace, "C");
  expect(await order()).toEqual(["C", "A", "D", "B"]);
  await rememberCampaign(workspace, "A");
  expect(await order()).toEqual(["A", "C", "D", "B"]);
});

test("a campaign that is gone only loses its place", async () => {
  const { workspace, order } = await campaigns("A", "B");
  await rememberCampaign(workspace, "A");
  await rememberCampaign(workspace, "Deleted");
  expect(await order()).toEqual(["A", "B"]);
});

test("the order another visit saved is read back, and a file that isn't ours is no history", async () => {
  const { workspace, order } = await campaigns("A", "B");
  const orderWith = async (text: string) => {
    await workspace.config.writeText("recent.json", text);
    return order();
  };
  expect(await orderWith('{"campaigns":["A"]}')).toEqual(["A", "B"]);
  expect(await orderWith('{"campaigns":[3,"A"]}')).toEqual(["A", "B"]);
  for (const text of ["{ not json", "[]", '{"campaigns":"A"}']) expect(await orderWith(text)).toEqual(["B", "A"]);
});

test("opening the same one again saves nothing", async () => {
  const { workspace } = await campaigns("A", "B");
  await rememberCampaign(workspace, "A");
  const saved = (await workspace.config.readText("recent.json"))?.version;
  await rememberCampaign(workspace, "A");
  expect((await workspace.config.readText("recent.json"))?.version).toBe(saved!);
});

test("one opened a moment ago comes first before its save lands, and when it never does", async () => {
  const { workspace, order } = await campaigns("A", "B", "C");
  const write = workspace.config.writeText;
  let fail = (_: Error) => {};
  workspace.config.writeText = () => new Promise((_, reject) => (fail = reject));
  const saving = rememberCampaign(workspace, "A");
  expect(await order()).toEqual(["A", "C", "B"]);
  fail(new Error("offline"));
  await saving;
  expect(await order()).toEqual(["A", "C", "B"]);
  // The next save takes it along.
  workspace.config.writeText = write;
  await rememberCampaign(workspace, "B");
  expect(JSON.parse((await workspace.config.readText("recent.json"))!.text)).toEqual({ campaigns: ["B", "A"] });
});
