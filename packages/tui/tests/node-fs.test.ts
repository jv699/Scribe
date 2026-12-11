import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ConflictError, UnsafePathError } from "@scribe/core/platform/fs.ts";
import { describeScribeFsContract } from "@scribe/core/testing/fs-contract.ts";
import { makeNodeFs, type NodeFs } from "../src/platform/node-fs.ts";

describeScribeFsContract("node", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scribe-nodefs-contract-"));
  return { fs: makeNodeFs(join(dir, "root")), cleanup: () => rm(dir, { recursive: true, force: true }) };
});

describe("node ScribeFs", () => {
  let dir: string;
  let root: string;
  let fs: NodeFs;
  /** A file outside the root that nothing may read or change. */
  let outside: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "scribe-nodefs-"));
    root = join(dir, "root");
    await mkdir(root);
    fs = makeNodeFs(root);
    outside = join(dir, "outside.md");
    await writeFile(outside, "must stay untouched", "utf8");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe("a symlink at a file's name", () => {
    beforeEach(async () => {
      await symlink(outside, join(root, "linked.md"));
    });

    test("is never read through", async () => {
      await expect(fs.readText("linked.md")).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.readBytes("linked.md")).rejects.toBeInstanceOf(UnsafePathError);
    });

    test("is listed as something other than a file", async () => {
      expect(await fs.list("")).toEqual([{ name: "linked.md", kind: "other" }]);
    });

    test("is replaced, not written through, by an unconditional write", async () => {
      await fs.writeText("linked.md", "replacement");
      expect((await lstat(join(root, "linked.md"))).isSymbolicLink()).toBe(false);
      expect(await readFile(join(root, "linked.md"), "utf8")).toBe("replacement");
      expect(await readFile(outside, "utf8")).toBe("must stay untouched");
    });

    test("takes the name for an exclusive create", async () => {
      await expect(fs.writeText("linked.md", "x", { expected: null })).rejects.toBeInstanceOf(ConflictError);
      expect((await lstat(join(root, "linked.md"))).isSymbolicLink()).toBe(true);
      expect(await readFile(outside, "utf8")).toBe("must stay untouched");
    });

    test("swapped in after a read, refuses the in-place write", async () => {
      await rm(join(root, "linked.md"));
      const version = await fs.writeText("doc.md", "original");
      await rm(join(root, "doc.md"));
      await symlink(outside, join(root, "doc.md"));
      await expect(fs.writeText("doc.md", "replacement", { expected: version })).rejects.toBeInstanceOf(UnsafePathError);
      expect(await readFile(outside, "utf8")).toBe("must stay untouched");
    });

    test("is not moved, and remove takes the link away without touching its target", async () => {
      await expect(fs.move("linked.md", "moved.md")).rejects.toBeInstanceOf(UnsafePathError);
      await fs.remove("linked.md");
      expect(await readdir(root)).toEqual([]);
      expect(await readFile(outside, "utf8")).toBe("must stay untouched");
    });
  });

  describe("a symlinked folder inside the root", () => {
    let elsewhere: string;

    beforeEach(async () => {
      elsewhere = join(dir, "elsewhere");
      await mkdir(elsewhere);
      await writeFile(join(elsewhere, "secret.md"), "private", "utf8");
      await mkdir(join(root, "Campaign"));
      await symlink(elsewhere, join(root, "Campaign", "characters"));
    });

    test("refuses every operation that would pass through it", async () => {
      const inside = "Campaign/characters/secret.md";
      await expect(fs.readText(inside)).rejects.toThrow("characters is not a safe directory.");
      await expect(fs.readBytes(inside)).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.list("Campaign/characters")).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.writeText("Campaign/characters/new.md", "x")).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.writeText("Campaign/characters/new.md", "x", { expected: null })).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.makeDir("Campaign/characters/sub")).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.remove(inside)).rejects.toBeInstanceOf(UnsafePathError);
      await expect(fs.move(inside, "Campaign/stolen.md")).rejects.toBeInstanceOf(UnsafePathError);
      await fs.writeText("Campaign/mine.md", "mine");
      await expect(fs.move("Campaign/mine.md", "Campaign/characters/mine.md")).rejects.toBeInstanceOf(UnsafePathError);

      expect((await readdir(elsewhere)).sort()).toEqual(["secret.md"]);
      expect(await readFile(join(elsewhere, "secret.md"), "utf8")).toBe("private");
    });

    test("is listed as something other than a folder", async () => {
      expect(await fs.list("Campaign")).toEqual([{ name: "characters", kind: "other" }]);
    });

    test("refuses a campaign folder that has become a symlink", async () => {
      await rm(join(root, "Campaign"), { recursive: true });
      await symlink(elsewhere, join(root, "Campaign"));
      await expect(fs.readText("Campaign/secret.md")).rejects.toThrow("Campaign is not a safe directory.");
    });
  });

  test("a root that is itself a symlink is followed: it is the user's choice", async () => {
    const real = join(dir, "real");
    await mkdir(real);
    await symlink(real, join(dir, "link"));
    const linked = makeNodeFs(join(dir, "link"));
    await linked.writeText("a/b.md", "through the link");
    expect(await readFile(join(real, "a", "b.md"), "utf8")).toBe("through the link");
    expect((await linked.list("a")).map((entry) => entry.name)).toEqual(["b.md"]);
  });

  test("a missing root is made by the first write and reads as empty until then", async () => {
    const later = makeNodeFs(join(dir, "not", "yet"));
    expect(await later.list("")).toEqual([]);
    expect(await later.readText("x.md")).toBeNull();
    await later.writeText("x.md", "now");
    expect(await readFile(join(dir, "not", "yet", "x.md"), "utf8")).toBe("now");
  });

  test("a FIFO can't hang a read, is listed as other, and isn't rewritten in place", async () => {
    const fifo = join(root, "pipe.md");
    if (spawnSync("mkfifo", [fifo]).status !== 0) return; // No mkfifo here.
    await expect(fs.readText("pipe.md")).rejects.toBeInstanceOf(UnsafePathError);
    expect(await fs.list("")).toEqual([{ name: "pipe.md", kind: "other" }]);
    await expect(fs.writeText("pipe.md", "x", { expected: "anything" })).rejects.toBeInstanceOf(UnsafePathError);
    expect((await stat(fifo)).isFIFO()).toBe(true);
  });

  test("an in-place write keeps the file itself: its permissions and identity", async () => {
    const version = await fs.writeText("doc.md", "original");
    await chmod(join(root, "doc.md"), 0o600);
    const before = await stat(join(root, "doc.md"));
    await fs.writeText("doc.md", "edited", { expected: version });
    const after = await stat(join(root, "doc.md"));
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);
  });

  test("an unconditional write leaves no temporary file behind, even when it fails", async () => {
    await fs.writeText("doc.md", "one");
    await fs.writeText("doc.md", "two");
    await mkdir(join(root, "folder.md"));
    await expect(fs.writeText("folder.md", "can't replace a folder")).rejects.toThrow();
    expect((await readdir(root)).sort()).toEqual(["doc.md", "folder.md"]);
  });

  test("the version is the content's, so an unchanged file keeps it and any edit changes it", async () => {
    const version = await fs.writeText("doc.md", "same");
    expect((await fs.readText("doc.md"))?.version).toBe(version);
    await writeFile(join(root, "doc.md"), "same", "utf8");
    expect((await fs.readText("doc.md"))?.version).toBe(version);
    await writeFile(join(root, "doc.md"), "changed outside", "utf8");
    await expect(fs.writeText("doc.md", "mine", { expected: version })).rejects.toBeInstanceOf(ConflictError);
    expect(await readFile(join(root, "doc.md"), "utf8")).toBe("changed outside");
  });

  test("a listed file carries its size and modification time", async () => {
    await writeFile(join(root, "a.pdf"), "12345");
    const stats = await stat(join(root, "a.pdf"));
    expect(await fs.list("")).toEqual([{ name: "a.pdf", kind: "file", size: 5, modified: String(stats.mtimeMs) }]);
  });

  test("describe shows the real path, under ~ when it's in the home folder", () => {
    expect(fs.describe("sessions/001-a.md")).toBe(join(root, "sessions", "001-a.md"));
    expect(fs.describe("")).toBe(root);
    expect(makeNodeFs(join(homedir(), "Scribe")).describe("One-Shots/x.md")).toBe("~/Scribe/One-Shots/x.md");
  });
});
