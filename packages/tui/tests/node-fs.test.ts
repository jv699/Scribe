import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ConflictError, UnsafePathError } from "@scribe/core/platform/fs.ts";
import { describeScribeFsContract } from "@scribe/core/testing/fs-contract.ts";
import { makeNodeFs, retryWhileHeld, type NodeFs } from "../src/platform/node-fs.ts";

describeScribeFsContract("node", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scribe-nodefs-contract-"));
  return {
    fs: makeNodeFs(join(dir, "root")),
    windowsNames: process.platform === "win32",
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});

// What the Windows build does with names, checked on whatever runs the tests.
describeScribeFsContract("node with Windows names", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scribe-nodefs-contract-"));
  return {
    fs: makeNodeFs(join(dir, "root"), { windowsNames: true }),
    windowsNames: true,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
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

  test("a check-and-write that fails part way never touches the file, and can be tried again", async () => {
    const version = await fs.writeText("log.jsonl", "what was there", { expected: null });
    const handle = await open(join(root, "log.jsonl"));
    const prototype = Object.getPrototypeOf(handle) as typeof handle;
    await handle.close();
    const real = prototype.writeFile as (...args: unknown[]) => Promise<unknown>;
    let during = "";
    // The disk fills after five bytes.
    const write = spyOn(prototype, "writeFile").mockImplementation(async function (this: unknown, bytes: unknown) {
      await real.call(this, (bytes as Buffer).subarray(0, 5));
      during = await readFile(join(root, "log.jsonl"), "utf8");
      throw new Error("ENOSPC: no space left on device");
    } as never);
    try {
      await expect(fs.writeText("log.jsonl", "something longer than before", { expected: version })).rejects.toThrow("ENOSPC");
    } finally {
      write.mockRestore();
    }
    expect(during).toBe("what was there");
    expect(await fs.readText("log.jsonl")).toEqual({ text: "what was there", version });
    expect(await readdir(root)).toEqual(["log.jsonl"]);
    await fs.writeText("log.jsonl", "tried again", { expected: version });
    expect(await readFile(join(root, "log.jsonl"), "utf8")).toBe("tried again");
  });

  test("a file whose name is as long as the disk allows can be saved again", async () => {
    const name = `${"a".repeat(252)}.md`;
    const version = await fs.writeText(name, "one", { expected: null });
    await fs.writeText(name, "two", { expected: version });
    await fs.writeText(name, "three");
    expect((await fs.readText(name))?.text).toBe("three");
  });

  test("a file held by another program is tried again for a while, and any other failure isn't", async () => {
    const failing = (code: string, times: number) => {
      const replace = mock(async () => {
        if (replace.mock.calls.length <= times) throw Object.assign(new Error(code), { code });
      });
      return replace;
    };
    const freed = failing("EPERM", 2);
    await retryWhileHeld(freed, [0, 0, 0]);
    expect(freed).toHaveBeenCalledTimes(3);
    const held = failing("EBUSY", 9);
    await expect(retryWhileHeld(held, [0, 0, 0])).rejects.toThrow("EBUSY");
    expect(held).toHaveBeenCalledTimes(4);
    const full = failing("ENOSPC", 9);
    await expect(retryWhileHeld(full, [0, 0, 0])).rejects.toThrow("ENOSPC");
    expect(full).toHaveBeenCalledTimes(1);
  });

  test("of two saves over one version at once, one wins and the other is told, whichever store each came through", async () => {
    const other = makeNodeFs(root);
    for (let i = 0; i < 20; i++) {
      const version = await fs.writeText("doc.md", `start ${i}`);
      const saves = await Promise.allSettled([
        fs.writeText("doc.md", "mine ".repeat(2000), { expected: version }),
        other.writeText("doc.md", "theirs ".repeat(1000), { expected: version }),
      ]);
      expect(saves.map((save) => save.status)).toEqual(["fulfilled", "rejected"]);
      expect((saves[1] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
      expect((await fs.readText("doc.md"))?.text).toBe("mine ".repeat(2000));
    }
  });

  test("a save at the same time as a move doesn't bring the moved file back", async () => {
    const version = await fs.writeText("001-a.md", "notes");
    const moved = fs.move("001-a.md", ".scribe/trash/001-a.md");
    await expect(fs.writeText("001-a.md", "late", { expected: version })).rejects.toBeInstanceOf(ConflictError);
    await moved;
    expect(await fs.readText("001-a.md")).toBeNull();
  });

  test("moveDir refuses a linked folder, and a linked trash", async () => {
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "linked"));
    await expect(fs.moveDir("linked", "moved")).rejects.toBeInstanceOf(UnsafePathError);
    await expect(fs.moveDir("real", "linked/inside")).rejects.toBeInstanceOf(UnsafePathError);
    await expect(fs.moveDir("real", "linked")).rejects.toBeInstanceOf(ConflictError);
    expect((await fs.list("")).map((entry) => entry.name).sort()).toEqual(["linked", "real"]);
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

    test("swapped in after a read, refuses the check-and-write", async () => {
      await rm(join(root, "linked.md"));
      const version = await fs.writeText("doc.md", "original");
      await rm(join(root, "doc.md"));
      await symlink(outside, join(root, "doc.md"));
      await expect(fs.writeText("doc.md", "replacement", { expected: version })).rejects.toBeInstanceOf(UnsafePathError);
      expect(await readFile(outside, "utf8")).toBe("must stay untouched");
    });

    test("is refused with the system's message, as the store always showed it", async () => {
      await expect(fs.readText("linked.md")).rejects.toThrow(`ELOOP: too many symbolic links encountered, open '${join(root, "linked.md")}'`);
    });

    test("is read through when the read asks to follow it, and still never written through", async () => {
      expect((await fs.readText("linked.md", { followLink: true }))?.text).toBe("must stay untouched");
      await expect(fs.writeText("linked.md", "x", { expected: null })).rejects.toBeInstanceOf(ConflictError);
      const { version } = (await fs.readText("linked.md", { followLink: true }))!;
      await expect(fs.writeText("linked.md", "x", { expected: version })).rejects.toBeInstanceOf(UnsafePathError);
      expect(await readFile(outside, "utf8")).toBe("must stay untouched");
      expect((await lstat(join(root, "linked.md"))).isSymbolicLink()).toBe(true);
    });

    test("is not moved, and remove takes the link away without touching its target", async () => {
      await expect(fs.move("linked.md", "moved.md")).rejects.toBeInstanceOf(UnsafePathError);
      await fs.remove("linked.md");
      expect(await readdir(root)).toEqual([]);
      expect(await readFile(outside, "utf8")).toBe("must stay untouched");
    });
  });

  describe("a read that follows a link at the file's name", () => {
    test("refuses a link to a folder, and reads a dangling link as nothing", async () => {
      await mkdir(join(dir, "folder"));
      await symlink(join(dir, "folder"), join(root, "to-folder.md"));
      await symlink(join(dir, "nowhere.md"), join(root, "dangling.md"));
      await expect(fs.readText("to-folder.md", { followLink: true })).rejects.toBeInstanceOf(UnsafePathError);
      expect(await fs.readText("dangling.md", { followLink: true })).toBeNull();
      await expect(fs.readText("dangling.md")).rejects.toBeInstanceOf(UnsafePathError);
    });

    test("refuses a link to a FIFO without blocking", async () => {
      const fifo = join(dir, "pipe");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return; // No mkfifo here.
      await symlink(fifo, join(root, "to-pipe.md"));
      await expect(fs.readText("to-pipe.md", { followLink: true })).rejects.toBeInstanceOf(UnsafePathError);
    });

    test("refuses a link to a device", async () => {
      if (process.platform === "win32") return;
      await symlink("/dev/null", join(root, "to-null.md"));
      await expect(fs.readText("to-null.md", { followLink: true })).rejects.toBeInstanceOf(UnsafePathError);
    });

    test("still refuses a symlinked folder on the way", async () => {
      await mkdir(join(dir, "elsewhere"));
      await writeFile(join(dir, "elsewhere", "secret.md"), "private", "utf8");
      await symlink(join(dir, "elsewhere"), join(root, "Campaign"));
      await expect(fs.readText("Campaign/secret.md", { followLink: true })).rejects.toThrow("Campaign is not a safe directory.");
    });
  });

  test("a check-and-write never brings back a deleted folder", async () => {
    const version = await fs.writeText("Campaign/sessions/001-a.md", "notes");
    await rm(join(root, "Campaign"), { recursive: true });
    await expect(fs.writeText("Campaign/sessions/001-a.md", "edited", { expected: version })).rejects.toBeInstanceOf(ConflictError);
    expect(await readdir(root)).toEqual([]);
  });

  test("on Linux and macOS, names with a backslash or colon list and read as before", async () => {
    if (process.platform === "win32") return;
    await mkdir(join(root, "Strahd: Reloaded"));
    await writeFile(join(root, "Strahd: Reloaded", "campaign.md"), "colon", "utf8");
    await writeFile(join(root, "PHB\\2024.pdf"), "backslash", "utf8");
    expect((await fs.list("")).map((entry) => entry.name).sort()).toEqual(["PHB\\2024.pdf", "Strahd: Reloaded"]);
    expect((await fs.readText("Strahd: Reloaded/campaign.md"))?.text).toBe("colon");
    expect((await fs.readText("PHB\\2024.pdf"))?.text).toBe("backslash");

    // The Windows rule refuses them, which on Linux would hide them: it is for Windows only.
    const windowsLike = makeNodeFs(root, { windowsNames: true });
    await expect(windowsLike.readText("Strahd: Reloaded/campaign.md")).rejects.toBeInstanceOf(UnsafePathError);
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

  test("a FIFO can't hang a read, is listed as other, and isn't replaced", async () => {
    const fifo = join(root, "pipe.md");
    if (spawnSync("mkfifo", [fifo]).status !== 0) return; // No mkfifo here.
    await expect(fs.readText("pipe.md")).rejects.toBeInstanceOf(UnsafePathError);
    expect(await fs.list("")).toEqual([{ name: "pipe.md", kind: "other" }]);
    await expect(fs.writeText("pipe.md", "x", { expected: "anything" })).rejects.toBeInstanceOf(UnsafePathError);
    expect((await stat(fifo)).isFIFO()).toBe(true);
  });

  test("a check-and-write keeps the file's permissions, and refuses a read-only file", async () => {
    const version = await fs.writeText("doc.md", "original");
    await chmod(join(root, "doc.md"), 0o600);
    const edited = await fs.writeText("doc.md", "edited", { expected: version });
    expect((await stat(join(root, "doc.md"))).mode & 0o777).toBe(0o600);

    if (process.getuid?.() === 0) return; // Root may write anything.
    await chmod(join(root, "doc.md"), 0o400);
    await expect(fs.writeText("doc.md", "again", { expected: edited })).rejects.toThrow("EACCES");
    expect((await fs.readText("doc.md"))?.text).toBe("edited");
    expect(await readdir(root)).toEqual(["doc.md"]);
  });

  test("on a Mac, a check-and-write keeps the file's Finder tags", async () => {
    if (process.platform !== "darwin") return;
    const tags = "com.apple.metadata:_kMDItemUserTags";
    const version = await fs.writeText("doc.md", "original");
    spawnSync("xattr", ["-w", tags, "Red", join(root, "doc.md")]);
    await fs.writeText("doc.md", "edited", { expected: version });
    expect(spawnSync("xattr", ["-p", tags, join(root, "doc.md")]).stdout.toString().trim()).toBe("Red");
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
