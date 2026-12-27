import { describe, expect, test } from "bun:test";
import { createCampaign, listCampaigns } from "@scribe/core/store/campaigns.ts";
import { saveOneshot, listOneshots } from "@scribe/core/store/oneshots.ts";
import { createSession } from "@scribe/core/store/sessions.ts";
import { listSources, saveUploadedSource } from "@scribe/core/store/sources.ts";
import { makeMemoryWorkspace } from "@scribe/core/testing/memory-fs.ts";
import { deleteConfirmed, emptyTrashQuestion } from "../src/data/delete.ts";
import { exportFileName, exportWorkspace } from "../src/data/export.ts";
import { crc32, zipParts, type ZipEntry } from "../src/data/zip.ts";
import { openSpaceWorkspace } from "../src/platform/atproto-fs.ts";
import { closableCache, memoryBlobCache } from "../src/platform/blob-cache.ts";
import { INLINE_TEXT_LIMIT } from "../src/platform/nsid.ts";
import { DeleteNotAllowedError } from "../src/platform/records.ts";
import { makeFakeSpace } from "./helpers/fake-space.ts";

const text = (value: string) => new TextEncoder().encode(value);

/** Reads an archive back through its directory, checking each file against its local header and checksum. */
async function unzip(parts: Uint8Array[]): Promise<Map<string, string>> {
  const bytes = new Uint8Array(await new Blob(parts as Uint8Array<ArrayBuffer>[]).arrayBuffer());
  const view = new DataView(bytes.buffer);
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const files = new Map<string, string>();
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < view.getUint16(end + 10, true); i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const [crc, size, nameLength, local] = [
      view.getUint32(at + 16, true),
      view.getUint32(at + 24, true),
      view.getUint16(at + 28, true),
      view.getUint32(at + 42, true),
    ];
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    expect(new TextDecoder().decode(bytes.subarray(local + 30, local + 30 + nameLength))).toBe(name);
    const content = bytes.subarray(local + 30 + nameLength, local + 30 + nameLength + size);
    expect(crc32(content)).toBe(crc);
    files.set(name, new TextDecoder().decode(content));
    at += 46 + nameLength;
  }
  expect(at).toBe(end);
  return files;
}

describe("the zip writer", () => {
  test("matches the format's published checksum", () => {
    expect(crc32(text("123456789"))).toBe(0xcbf43926);
  });

  test("round-trips files, folders, empty files, and names outside ASCII", async () => {
    const modified = new Date(2026, 11, 21, 18, 30, 10);
    const entries: ZipEntry[] = [
      { path: "Scribe/", bytes: new Uint8Array(), modified },
      { path: "Scribe/Château d’Amberville.md", bytes: text("naïve — ok"), modified },
      { path: "Scribe/empty.md", bytes: new Uint8Array(), modified: new Date(1970, 0, 1) },
    ];
    expect([...(await unzip(zipParts(entries)))]).toEqual([
      ["Scribe/", ""],
      ["Scribe/Château d’Amberville.md", "naïve — ok"],
      ["Scribe/empty.md", ""],
    ]);
    expect(await unzip(zipParts([]))).toEqual(new Map());
  });
});

describe("downloading everything", () => {
  test("lays the files out as the terminal app keeps them", async () => {
    const records = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(records);
    const campaign = await createCampaign(workspace.campaigns, { name: "Curse of Strahd", system: "D&D 5e", description: "Mists." });
    await createSession(workspace.campaigns, campaign, "Death House");
    await saveOneshot(workspace.oneshots, { title: "The Salt Mine", system: "Knave", content: "# Plan" });
    const page = "torches ".repeat(INLINE_TEXT_LIMIT / 8 + 1);
    await saveUploadedSource(workspace.sources, { system: "Shadowdark", fileName: "Core.pdf", size: 9, sha256: "ab", pages: [page] });
    await workspace.config.writeText("settings.json", "{}");

    const { entries, files, failed } = await exportWorkspace(workspace);
    expect(failed).toEqual([]);
    const zip = await unzip(zipParts(entries));
    expect([...zip.keys()].filter((path) => !path.endsWith("/")).sort()).toEqual([
      "Scribe/Curse of Strahd/campaign.md",
      "Scribe/Curse of Strahd/sessions/001-death-house.md",
      "Scribe/One-Shots/the-salt-mine.md",
      "Scribe/Sources/Shadowdark/extracted/core.md",
      "web-settings/settings.json",
    ]);
    expect(files).toBe(5);
    // Kept as a blob in the Space; whole in the zip.
    expect(zip.get("Scribe/Sources/Shadowdark/extracted/core.md")).toContain(page.trim());

    // Unpacked on another host, the stores find everything.
    const disk = makeMemoryWorkspace();
    for (const [path, content] of zip) {
      const [, folder, rest] = /^Scribe\/(One-Shots|Sources)\/(.+)$/.exec(path) ?? [null, "", path.slice("Scribe/".length)];
      if (path.endsWith("/") || !path.startsWith("Scribe/")) continue;
      const store = folder === "One-Shots" ? disk.oneshots : folder === "Sources" ? disk.sources : disk.campaigns;
      await store.writeText(rest!, content);
    }
    expect((await listCampaigns(disk.campaigns)).map((c) => c.name)).toEqual(["Curse of Strahd"]);
    expect(await listOneshots(disk.oneshots)).toHaveLength(1);
    expect((await listSources(disk.sources)).map((d) => [d.system, d.slug])).toEqual([["Shadowdark", "core"]]);
  });

  test("a campaign named like one of the app's folders doesn't land inside it", async () => {
    const { workspace } = await openSpaceWorkspace(makeFakeSpace());
    await workspace.campaigns.writeText("Sources/campaign.md", "a campaign");
    await workspace.campaigns.writeText("Sources campaign/campaign.md", "another");
    await workspace.sources.writeText("Knave/extracted/core.md", "a book");
    const { entries } = await exportWorkspace(workspace);
    const zip = await unzip(zipParts(entries));
    expect(zip.get("Scribe/Sources campaign campaign/campaign.md")).toBe("a campaign");
    expect(zip.get("Scribe/Sources campaign/campaign.md")).toBe("another");
    expect(zip.get("Scribe/Sources/Knave/extracted/core.md")).toBe("a book");
  });

  test("names a disk would treat as one come out apart", async () => {
    const { workspace } = await openSpaceWorkspace(makeFakeSpace());
    await createCampaign(workspace.campaigns, { name: "Strahd", system: "5e", description: "first" });
    // Not through createCampaign, which now steps around such a name; an older version, or another device, could.
    await workspace.campaigns.writeText("strahd/campaign.md", "second");
    // The same letters in two Unicode forms, and a name the numbering must step around.
    await workspace.campaigns.writeText("Caf\u00e9/campaign.md", "composed");
    await workspace.campaigns.writeText("Cafe\u0301/campaign.md", "decomposed");
    await workspace.campaigns.writeText("STRAHD 2/campaign.md", "third");
    await workspace.campaigns.writeText("sources/campaign.md", "lower");
    await workspace.campaigns.writeText("Sources/campaign.md", "upper");
    await workspace.oneshots.writeText("Plan.md", "a");
    await workspace.oneshots.writeText("plan.md", "b");

    const { entries, files } = await exportWorkspace(workspace);
    const paths = entries.map((entry) => entry.path);
    expect(new Set(paths.map((path) => path.normalize("NFC").toLowerCase())).size).toBe(paths.length);
    expect(files).toBe(9);
    const zip = await unzip(zipParts(entries));
    expect(zip.get("Scribe/Strahd/campaign.md")).toContain("first");
    expect(zip.get("Scribe/strahd 3/campaign.md")).toBe("second");
    expect(zip.get("Scribe/STRAHD 2/campaign.md")).toBe("third");
    expect([zip.get("Scribe/One-Shots/Plan.md"), zip.get("Scribe/One-Shots/plan-2.md")]).toEqual(["a", "b"]);
  });

  test("stops when the page is left", async () => {
    const records = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(records);
    await workspace.campaigns.writeText("A/note.md", "note");
    const controller = new AbortController();
    controller.abort(new Error("left"));
    await expect(exportWorkspace(workspace, controller.signal)).rejects.toThrow("left");
  });

  test("a file still downloading when the account is forgotten isn't kept in the browser", async () => {
    const records = makeFakeSpace();
    const seed = await openSpaceWorkspace(records);
    await seed.workspace.sources.writeBytes("Knave/extracted/book.md", text("a rulebook"));

    const kept = memoryBlobCache();
    const cache = closableCache(kept);
    let arrive = () => {};
    const held = new Promise<void>((resolve) => (arrive = resolve));
    let asked = () => {};
    const fetching = new Promise<void>((resolve) => (asked = resolve));
    const keys: string[] = [];
    const slow = {
      ...records,
      getBlob: async (ref: Parameters<typeof records.getBlob>[0]) => {
        asked();
        await held;
        return records.getBlob(ref);
      },
    };
    const { workspace } = await openSpaceWorkspace(slow, {
      blobCache: { ...cache, put: (key, bytes) => (keys.push(key), cache.put(key, bytes)) },
    });
    const exporting = exportWorkspace(workspace);
    await fetching;
    // What `forgetAccount` does when the account signs out.
    cache.close();
    await cache.clear();
    arrive();
    await exporting;
    expect(keys).toHaveLength(1);
    expect(await kept.get(keys[0]!)).toBeNull();
  });

  test("keeps empty folders, and one unreadable file doesn't lose the rest", async () => {
    const records = makeFakeSpace();
    const { workspace } = await openSpaceWorkspace(records, { blobCache: { ...memoryBlobCache(), get: async () => null } });
    await workspace.campaigns.makeDir("Empty/sessions");
    await workspace.campaigns.writeBytes("A/big.md", text("blob"));
    await workspace.campaigns.writeText("B/note.md", "note");
    records.failNext("getBlob", new Error("offline"));
    const { entries, files, failed } = await exportWorkspace(workspace);
    expect(files).toBe(1);
    expect(failed).toEqual(["campaigns/A/big.md: offline"]);
    expect(entries.map((entry) => entry.path)).toEqual(["Scribe/A/", "Scribe/B/", "Scribe/B/note.md", "Scribe/Empty/", "Scribe/Empty/sessions/"]);
  });

  test("is named for the user's own day", () => {
    expect(exportFileName(new Date(2026, 11, 21, 23, 30))).toBe("scribe-2026-12-21.zip");
  });
});

describe("deleting everything", () => {
  test("waits for a write on its way, then deletes the Space and the cached copies", async () => {
    const records = makeFakeSpace();
    const cleared: string[] = [];
    const cache = memoryBlobCache();
    const space = await openSpaceWorkspace(records, {
      blobCache: { ...cache, clear: async () => void cleared.push("cache") },
    });
    const write = space.workspace.campaigns.writeText("Late/campaign.md", "still saving");
    await space.deleteAll();
    await write;
    expect(records.calls.deleteSpace).toBe(1);
    expect(records.snapshot()).toEqual([]);
    expect(await space.workspace.campaigns.list("")).toEqual([]);
    expect(cleared).toEqual(["cache"]);
  });

  test("a refused delete changes nothing", async () => {
    const records = makeFakeSpace();
    const space = await openSpaceWorkspace(records);
    await space.workspace.campaigns.writeText("Kept/campaign.md", "text");
    records.failNext("deleteSpace", new DeleteNotAllowedError());
    await expect(space.deleteAll()).rejects.toThrow("Sign out, sign in again");
    expect((await space.workspace.campaigns.readText("Kept/campaign.md"))?.text).toBe("text");
    expect(records.snapshot()).toHaveLength(1);
  });

  test("needs the word typed", () => {
    expect(deleteConfirmed(" Delete ")).toBe(true);
    expect(deleteConfirmed("")).toBe(false);
    expect(deleteConfirmed("delete it")).toBe(false);
  });
});

test("emptying the trash asks with how much goes, and that it can't be undone", () => {
  expect(emptyTrashQuestion({ files: 1, bytes: 900 })).toBe("Permanently delete the 1 file in the trash (900 B)? This can't be undone.");
  expect(emptyTrashQuestion({ files: 14, bytes: 120_000 })).toBe("Permanently delete the 14 files in the trash (120 KB)? This can't be undone.");
});
