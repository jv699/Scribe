/**
 * What every `ScribeFs` backend must do, as one suite any backend runs:
 * core runs it against the memory backend, the terminal app against its
 * filesystem backend, and a browser backend would run it against a fake
 * record store. Backend-specific behavior (symlinks, FIFOs) is tested beside
 * each backend, not here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConflictError, UnsafePathError, type ScribeFs } from "../../src/platform/fs.ts";

export interface ContractFixture {
  fs: ScribeFs;
  /** The backend refuses the names Windows reads as path syntax (`pathSegments`' `windows`). */
  windowsNames?: boolean;
  cleanup?: () => Promise<void>;
}

const sorted = <T extends { name: string }>(entries: T[]): T[] => entries.toSorted((a, b) => a.name.localeCompare(b.name));

export function describeScribeFsContract(backend: string, make: () => Promise<ContractFixture>): void {
  describe(`ScribeFs contract: ${backend}`, () => {
    let fs: ScribeFs;
    let windowsNames: boolean | undefined;
    let cleanup: (() => Promise<void>) | undefined;

    beforeEach(async () => {
      ({ fs, windowsNames, cleanup } = await make());
    });

    afterEach(async () => {
      await cleanup?.();
    });

    test("a missing file reads as null and an empty or missing folder lists as nothing", async () => {
      expect(await fs.readText("nope.md")).toBeNull();
      expect(await fs.readBytes("nope.pdf")).toBeNull();
      expect(await fs.readText("no/such/folder/file.md")).toBeNull();
      expect(await fs.list("no/such/folder")).toEqual([]);
      expect(await fs.list("")).toEqual([]);
    });

    test("text round-trips byte for byte, and the write returns the version a read reports", async () => {
      const text = "---\ntitle: Café\n---\nünïcödé — \r\n\ttabs\n";
      const version = await fs.writeText("notes.md", text);
      const read = await fs.readText("notes.md");
      expect(read).toEqual({ text, version });
      expect(new TextDecoder().decode((await fs.readBytes("notes.md"))!)).toBe(text);
    });

    test("bytes round-trip, and binary files list their size in bytes", async () => {
      const bytes = new Uint8Array([0, 1, 2, 255, 254, 37, 80, 68, 70]);
      await fs.writeBytes("a.pdf", bytes);
      expect(await fs.readBytes("a.pdf")).toEqual(bytes);
      await fs.writeText("b.md", "é");
      const entries = sorted(await fs.list(""));
      expect(entries.map(({ name, kind, size }) => ({ name, kind, size }))).toEqual([
        { name: "a.pdf", kind: "file", size: 9 },
        { name: "b.md", kind: "file", size: 2 },
      ]);
      expect(typeof entries[0]!.modified).toBe("string");
    });

    test("writes create missing parent folders, and listings show folders and files", async () => {
      await fs.writeText("Campaign/sessions/001-a.md", "one");
      await fs.writeText("Campaign/campaign.md", "c");
      expect(sorted(await fs.list("")).map(({ name, kind }) => ({ name, kind }))).toEqual([{ name: "Campaign", kind: "dir" }]);
      expect(sorted(await fs.list("Campaign")).map(({ name, kind }) => ({ name, kind }))).toEqual([
        { name: "campaign.md", kind: "file" },
        { name: "sessions", kind: "dir" },
      ]);
      expect((await fs.list("Campaign/sessions")).map((entry) => entry.name)).toEqual(["001-a.md"]);
    });

    test("makeDir is idempotent and leaves an empty folder listable", async () => {
      await fs.makeDir("Campaign/.scribe");
      await fs.makeDir("Campaign/.scribe");
      expect(await fs.list("Campaign/.scribe")).toEqual([]);
      await fs.writeText("Campaign/.scribe/log.jsonl", "x");
      expect((await fs.list("Campaign/.scribe")).map((entry) => entry.name)).toEqual(["log.jsonl"]);
    });

    test("an unconditional write replaces the file and changes its version", async () => {
      const first = await fs.writeText("doc.md", "one");
      const second = await fs.writeText("doc.md", "two, longer");
      expect(second).not.toBe(first);
      expect(await fs.readText("doc.md")).toEqual({ text: "two, longer", version: second });
      expect((await fs.list("")).find((entry) => entry.name === "doc.md")?.size).toBe(11);
    });

    test("expected null creates a new file but refuses an existing one", async () => {
      await fs.writeText("plan.md", "mine", { expected: null });
      await expect(fs.writeText("plan.md", "theirs", { expected: null })).rejects.toBeInstanceOf(ConflictError);
      await expect(fs.writeBytes("plan.md", new Uint8Array([1]), { expected: null })).rejects.toBeInstanceOf(ConflictError);
      expect((await fs.readText("plan.md"))?.text).toBe("mine");

      // A folder takes the name too.
      await fs.makeDir("taken.md");
      await fs.writeText("taken.md/inside.md", "x");
      await expect(fs.writeText("taken.md", "x", { expected: null })).rejects.toBeInstanceOf(ConflictError);
    });

    test("an expected version writes only over that version", async () => {
      const version = await fs.writeText("doc.md", "original");
      const next = await fs.writeText("doc.md", "edited by me", { expected: version });
      expect((await fs.readText("doc.md"))?.text).toBe("edited by me");

      // Someone else wrote since `next` was read; the stale version is refused.
      await fs.writeText("doc.md", "edited elsewhere");
      await expect(fs.writeText("doc.md", "stale", { expected: next })).rejects.toBeInstanceOf(ConflictError);
      expect((await fs.readText("doc.md"))?.text).toBe("edited elsewhere");

      // A version of a file that has since gone is a conflict too, and recreates nothing.
      const gone = (await fs.readText("doc.md"))!.version;
      await fs.remove("doc.md");
      await expect(fs.writeText("doc.md", "back", { expected: gone })).rejects.toBeInstanceOf(ConflictError);
      expect(await fs.readText("doc.md")).toBeNull();
    });

    test("a check-and-write can shrink a file", async () => {
      const version = await fs.writeText("doc.md", "a long original body");
      await fs.writeText("doc.md", "short", { expected: version });
      expect((await fs.readText("doc.md"))?.text).toBe("short");
    });

    test("move carries a file to a new folder, replacing whatever file was there", async () => {
      await fs.writeText("sessions/001-a.md", "session");
      await fs.writeText(".scribe/trash/001-a.md", "older trash");
      await fs.move("sessions/001-a.md", ".scribe/trash/001-a.md");
      expect(await fs.readText("sessions/001-a.md")).toBeNull();
      expect((await fs.readText(".scribe/trash/001-a.md"))?.text).toBe("session");

      await fs.move(".scribe/trash/001-a.md", "deeper/new/home.md");
      expect((await fs.readText("deeper/new/home.md"))?.text).toBe("session");
      await expect(fs.move("missing.md", "elsewhere.md")).rejects.toThrow();
      expect(await fs.readText("elsewhere.md")).toBeNull();
    });

    test("moveDir carries a folder with everything in it, empty folders too", async () => {
      await fs.writeText("CoS/campaign.md", "campaign");
      await fs.writeText("CoS/.scribe/trash/001-a.md", "older");
      await fs.makeDir("CoS/sessions");
      await fs.writeText("CoS 2/campaign.md", "another");

      await fs.moveDir("CoS", ".scribe/trash/CoS");
      expect((await fs.list("")).map((entry) => entry.name).sort()).toEqual([".scribe", "CoS 2"]);
      expect((await fs.list(".scribe/trash/CoS")).map((entry) => entry.name).sort()).toEqual([".scribe", "campaign.md", "sessions"]);
      expect((await fs.readText(".scribe/trash/CoS/campaign.md"))?.text).toBe("campaign");
      expect((await fs.readText(".scribe/trash/CoS/.scribe/trash/001-a.md"))?.text).toBe("older");
      // The name is free again.
      await fs.writeText("CoS/campaign.md", "new", { expected: null });
    });

    test("moveDir refuses a name that is taken, a file, and a folder that isn't there, changing nothing", async () => {
      await fs.writeText("a/doc.md", "a");
      await fs.writeText("b/doc.md", "b");
      await fs.makeDir("empty");
      await fs.writeText("file.md", "f");
      for (const taken of ["b", "empty", "file.md"]) await expect(fs.moveDir("a", taken)).rejects.toBeInstanceOf(ConflictError);
      await expect(fs.moveDir("missing", "c")).rejects.toBeInstanceOf(ConflictError);
      await expect(fs.moveDir("file.md", "c")).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.moveDir("", "c")).rejects.toBeInstanceOf(UnsafePathError);
      expect((await fs.readText("a/doc.md"))?.text).toBe("a");
      expect((await fs.readText("b/doc.md"))?.text).toBe("b");
      expect(await fs.list("c")).toEqual([]);
    });

    test("remove deletes a file, and removing nothing is fine", async () => {
      await fs.writeText("log.jsonl", "x");
      await fs.remove("log.jsonl");
      expect(await fs.readText("log.jsonl")).toBeNull();
      await fs.remove("log.jsonl");
      await fs.remove("no/such/file");
    });

    test("a folder is not a file", async () => {
      await fs.writeText("Campaign/campaign.md", "c");
      await expect(fs.readText("Campaign")).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.writeText("Campaign/campaign.md/inside.md", "x")).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.list("Campaign/campaign.md")).rejects.toBeInstanceOf(UnsafePathError);
    });

    test("paths that would leave the folder are refused everywhere", async () => {
      for (const path of ["../outside.md", "/etc/passwd", "a/../../b.md", "a//b.md", "./a.md", "a/.", "nul\0.md"]) {
        await expect(fs.readText(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.readBytes(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.writeText(path, "x")).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.writeBytes(path, new Uint8Array([1]))).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.list(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.makeDir(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.remove(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.move(path, "in.md")).rejects.toBeInstanceOf(UnsafePathError);
      }
      await fs.writeText("in.md", "x");
      await expect(fs.move("in.md", "../out.md")).rejects.toBeInstanceOf(UnsafePathError);
      await fs.makeDir("in");
      await expect(fs.moveDir("in", "../out")).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.moveDir("../out", "moved")).rejects.toBeInstanceOf(UnsafePathError);
      expect((await fs.readText("in.md"))?.text).toBe("x");
    });

    test("a check-and-write on a file whose folder has gone creates nothing", async () => {
      const version = await fs.writeText("Gone/doc.md", "x");
      await fs.remove("Gone/doc.md");
      await expect(fs.writeText("Gone/deeper/doc.md", "back", { expected: version })).rejects.toBeInstanceOf(ConflictError);
      expect(await fs.list("Gone/deeper")).toEqual([]);
      expect((await fs.list("Gone")).map((entry) => entry.name)).toEqual([]);
    });

    // A backslash or colon is path syntax on Windows (`a\..\..\x` climbs out of
    // the root there); on Linux and macOS it is part of a name people give files.
    const windowsSyntax = ["a\\..\\..\\x.md", "C:\\x.md", "C:x.md", "notes.md:stream", "a/.. /b.md", "..."];

    test("names Windows reads as path syntax are refused where the backend is Windows-like", async () => {
      if (!windowsNames) return;
      for (const path of windowsSyntax) {
        await expect(fs.readText(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.readBytes(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.writeText(path, "x")).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.writeText(path, "x", { expected: null })).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.writeBytes(path, new Uint8Array([1]))).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.list(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.makeDir(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.remove(path)).rejects.toBeInstanceOf(UnsafePathError);
        await expect(fs.move(path, "in.md")).rejects.toBeInstanceOf(UnsafePathError);
      }
      await fs.writeText("in.md", "x");
      await expect(fs.move("in.md", "a\\..\\..\\out.md")).rejects.toBeInstanceOf(UnsafePathError);
      expect((await fs.list("")).map((entry) => entry.name)).toEqual(["in.md"]);
    });

    test("elsewhere, a backslash or colon is an ordinary character in a name", async () => {
      if (windowsNames) return;
      await fs.writeText("Strahd: Reloaded/campaign.md", "colon");
      await fs.writeText("back\\slash.md", "backslash");
      expect(sorted(await fs.list("")).map(({ name, kind }) => ({ name, kind }))).toEqual([
        { name: "back\\slash.md", kind: "file" },
        { name: "Strahd: Reloaded", kind: "dir" },
      ]);
      expect((await fs.readText("Strahd: Reloaded/campaign.md"))?.text).toBe("colon");
      expect((await fs.readText("back\\slash.md"))?.text).toBe("backslash");
    });

    test("describe names a path for people", () => {
      expect(fs.describe("sessions/001-a.md")).toContain("001-a.md");
    });
  });
}
