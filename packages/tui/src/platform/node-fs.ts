/**
 * The terminal app's `ScribeFs`: a folder on disk. Confinement lives here.
 * Every path is checked as a logical path (nothing absolute, no `..`, and on
 * Windows no backslash or colon in a name), and every folder between the
 * root and the file is `lstat`-checked to be a real directory — a symlinked
 * folder found there is refused rather than followed out of the root. The
 * root itself is the user's choice and may be a symlink (a `~/Scribe` in a
 * synced folder).
 *
 * The folder check is a check, not a lock: the file is then opened by its
 * full path, so another local process that swaps a checked folder for a
 * symlink between the check and the open can still redirect it. That is no
 * worse than the store before this backend, and it takes a process already
 * running as the user; it is not defended against here.
 *
 * Files are opened with O_NOFOLLOW (unless a read asks to follow a link at
 * the file's own name) and checked to be regular files, reads use O_NONBLOCK
 * so a FIFO can't hang them, an unconditional write replaces the file
 * atomically through an exclusively created sibling temporary (rename
 * replaces a symlink rather than following it), an `expected: null` write is
 * an exclusive create, and an `expected` version write checks and rewrites
 * the file in place through one descriptor, so the file can't be swapped
 * between the check and the write. A version is the SHA-256 of the file's
 * bytes.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  ConflictError,
  UnsafePathError,
  pathSegments,
  type FsEntry,
  type PathOptions,
  type ScribeFs,
  type WriteOptions,
} from "@scribe/core/platform/fs.ts";
import { abbreviateHome } from "./home.ts";

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function versionOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fileSegments(path: string, opts: PathOptions): { parents: string[]; name: string } {
  const segments = pathSegments(path, opts);
  const name = segments.pop();
  if (name === undefined) throw new UnsafePathError("the folder itself is not a file");
  return { parents: segments, name };
}

/** Open a regular file without following a symlink at its name (unless `follow`). */
async function openRegular(path: string, name: string, flags: number, mode?: number, follow = false): Promise<FileHandle> {
  let file: FileHandle;
  try {
    file = await open(path, follow ? flags : flags | constants.O_NOFOLLOW, mode);
  } catch (error) {
    // ELOOP/EMLINK: O_NOFOLLOW refused a symlink. The system's own message
    // ("ELOOP: too many symbolic links encountered, open '<path>'") is what
    // the store always showed for one, so it is kept.
    const code = errorCode(error);
    if (code === "ELOOP" || code === "EMLINK") throw new UnsafePathError((error as Error).message);
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) throw new UnsafePathError(`${name} is not a regular file`);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** Write all of `bytes` at the start of an open, already truncated file. */
async function writeAll(file: FileHandle, bytes: Uint8Array, name: string): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
    if (bytesWritten === 0) throw new Error(`could not finish writing ${name}`);
    offset += bytesWritten;
  }
}

export interface NodeFs extends ScribeFs {
  /** The folder this store is rooted at. */
  readonly root: string;
}

export interface NodeFsOptions {
  /**
   * Read a file through a symlink at its name. Only for the config folder,
   * which holds the user's own files (instructions kept in a dotfiles repo
   * are commonly linked in) and nothing the model can address. Folders are
   * still checked, and writes never follow a link.
   */
  readThroughLinks?: boolean;
  /**
   * Refuse the names Windows reads as path syntax (`pathSegments`' `windows`).
   * Defaults to whether this is Windows; tests turn it on elsewhere.
   */
  windowsNames?: boolean;
}

export function makeNodeFs(root: string, options: NodeFsOptions = {}): NodeFs {
  const pathOptions: PathOptions = { windows: options.windowsNames ?? process.platform === "win32" };

  /**
   * The real directory `segments` name under the root, or null when one of
   * them doesn't exist (and `create` is off). Anything in the way that isn't
   * a real directory — a symlink, a file — is refused.
   */
  async function directory(segments: readonly string[], create: boolean): Promise<string | null> {
    if (create) await mkdir(root, { recursive: true });
    let dir = root;
    for (const segment of segments) {
      dir = join(dir, segment);
      let stats: Stats;
      try {
        stats = await lstat(dir);
      } catch (error) {
        if (errorCode(error) === "ENOTDIR") throw new UnsafePathError(`${segment} is not a safe directory.`);
        if (errorCode(error) !== "ENOENT") throw error;
        if (!create) return null;
        await mkdir(dir).catch((mkdirError: unknown) => {
          if (errorCode(mkdirError) !== "EEXIST") throw mkdirError;
        });
        stats = await lstat(dir);
      }
      if (!stats.isDirectory()) throw new UnsafePathError(`${segment} is not a safe directory.`);
    }
    return dir;
  }

  async function read(path: string, followLink = false): Promise<Buffer | null> {
    const { parents, name } = fileSegments(path, pathOptions);
    const dir = await directory(parents, false);
    if (dir === null) return null;
    let file: FileHandle;
    try {
      // O_NONBLOCK: a FIFO swapped in after discovery can't block the read.
      file = await openRegular(
        join(dir, name),
        name,
        constants.O_RDONLY | constants.O_NONBLOCK,
        undefined,
        options.readThroughLinks || followLink,
      );
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
    try {
      return await file.readFile();
    } finally {
      await file.close();
    }
  }

  async function write(path: string, bytes: Uint8Array, opts: WriteOptions = {}): Promise<string> {
    const { parents, name } = fileSegments(path, pathOptions);
    // A check-and-write needs the file, so it never creates the folders it was in.
    const dir = await directory(parents, typeof opts.expected !== "string");
    if (dir === null) throw new ConflictError(`${name} is no longer there`);
    const target = join(dir, name);

    if (opts.expected === null) {
      let file: FileHandle;
      try {
        // O_EXCL refuses anything already at the name, a symlink included.
        file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666);
      } catch (error) {
        if (errorCode(error) === "EEXIST") throw new ConflictError(`${name} already exists`);
        throw error;
      }
      try {
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
      return versionOf(bytes);
    }

    if (typeof opts.expected === "string") {
      let file: FileHandle;
      try {
        file = await openRegular(target, name, constants.O_RDWR);
      } catch (error) {
        if (errorCode(error) === "ENOENT") throw new ConflictError(`${name} is no longer there`);
        throw error;
      }
      try {
        // One descriptor for the check and the write: nothing can be swapped in between.
        const before = await file.readFile();
        if (versionOf(before) !== opts.expected) throw new ConflictError(`${name} changed since it was read`);
        try {
          await file.truncate(0);
          await writeAll(file, bytes, name);
        } catch (error) {
          // A full disk, say. What was there still fits; if even this fails, the first error is the one to tell.
          await file.truncate(0).then(() => writeAll(file, before, name)).catch(() => {});
          throw error;
        }
        return versionOf(bytes);
      } finally {
        await file.close();
      }
    }

    const temporary = join(dir, `.${name}.${process.pid}-${randomUUID()}.tmp`);
    let file: FileHandle | undefined;
    try {
      file = await openRegular(temporary, name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o666);
      await file.writeFile(bytes);
      await file.close();
      file = undefined;
      // rename replaces a destination symlink instead of following it.
      await rename(temporary, target);
      return versionOf(bytes);
    } finally {
      await file?.close();
      await unlink(temporary).catch(() => {});
    }
  }

  return {
    root,

    async readText(path, opts) {
      const bytes = await read(path, opts?.followLink);
      return bytes === null ? null : { text: bytes.toString("utf8"), version: versionOf(bytes) };
    },

    async readBytes(path) {
      const bytes = await read(path);
      return bytes === null ? null : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },

    writeText(path, text, opts) {
      return write(path, Buffer.from(text, "utf8"), opts);
    },

    writeBytes(path, bytes, opts) {
      return write(path, bytes, opts);
    },

    async list(dirPath) {
      const dir = await directory(pathSegments(dirPath, pathOptions), false);
      if (dir === null) return [];
      let dirents;
      try {
        dirents = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (errorCode(error) === "ENOENT") return [];
        if (errorCode(error) === "ENOTDIR") throw new UnsafePathError(`${dirPath || root} is not a safe directory.`);
        throw error;
      }
      const entries: FsEntry[] = [];
      for (const dirent of dirents) {
        if (dirent.isDirectory()) {
          entries.push({ name: dirent.name, kind: "dir" });
        } else if (dirent.isFile()) {
          let stats: Stats;
          try {
            stats = await lstat(join(dir, dirent.name));
          } catch (error) {
            if (errorCode(error) === "ENOENT") continue; // Gone since the listing.
            throw error;
          }
          entries.push(
            stats.isFile()
              ? { name: dirent.name, kind: "file", size: stats.size, modified: String(stats.mtimeMs) }
              : { name: dirent.name, kind: stats.isDirectory() ? "dir" : "other" },
          );
        } else {
          entries.push({ name: dirent.name, kind: "other" });
        }
      }
      return entries;
    },

    async makeDir(dirPath) {
      await directory(pathSegments(dirPath, pathOptions), true);
    },

    async move(from, to) {
      const source = fileSegments(from, pathOptions);
      const destination = fileSegments(to, pathOptions);
      const fromDir = await directory(source.parents, false);
      // A missing folder means a missing file: lstat says so the way rename would.
      const sourcePath = join(fromDir ?? join(root, ...source.parents), source.name);
      if (!(await lstat(sourcePath)).isFile()) throw new UnsafePathError(`${source.name} is not a regular file`);
      const toDir = (await directory(destination.parents, true))!;
      await rename(sourcePath, join(toDir, destination.name));
    },

    async remove(path) {
      const { parents, name } = fileSegments(path, pathOptions);
      const dir = await directory(parents, false);
      if (dir === null) return;
      try {
        await unlink(join(dir, name));
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    },

    describe(path) {
      return abbreviateHome(path === "" ? root : join(root, ...pathSegments(path, pathOptions)));
    },
  };
}
