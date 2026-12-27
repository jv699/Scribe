/**
 * The file interface the store talks to. Paths are **logical**: POSIX-style,
 * relative to the store's root, with no empty, `.`, or `..` segments (`""` is
 * the root itself, for `list` and `makeDir`). The store builds them from its
 * own sanitized names; a backend resolves them, and is where confinement
 * lives — the terminal app's backend refuses anything that would leave its
 * folder, symlinks included; a record store has no filesystem to leave.
 *
 * Kept small enough to implement over a key-value record store with no
 * directories and no atomic rename: directories may be implied by the paths
 * of the files under them, `makeDir` may do nothing, and `expected` may be a
 * re-read-then-compare just before the write.
 */

/** One entry of a directory listing. */
export interface FsEntry {
  name: string;
  /** `other` is anything that is neither (a symlink, a FIFO): never read or written, but its name is taken. */
  kind: "file" | "dir" | "other";
  /** Files only: size in bytes. */
  size?: number;
  /**
   * Files only: an opaque stamp that changes when the file does (the terminal
   * app's: the modification time in milliseconds, as a decimal string).
   */
  modified?: string;
}

export interface WriteOptions {
  /**
   * `null`: the file must not exist yet (an exclusive create). A version from
   * `readText` or an earlier write: the file must still be at that version.
   * Omitted: write whatever is there. A failed check throws `ConflictError`
   * and changes nothing.
   */
  expected?: string | null;
}

export interface ReadOptions {
  /**
   * Read through a link at the file's own name (folders on the way are still
   * checked, and the target must still be a regular file). For the few files
   * the user is known to keep elsewhere and link in; a backend without links
   * ignores it. Never affects writes: a write refuses or replaces a link.
   */
  followLink?: boolean;
}

export interface ScribeFs {
  /** The file's text and its current version, or null when nothing is there. */
  readText(path: string, opts?: ReadOptions): Promise<{ text: string; version: string } | null>;
  /** The file's bytes, or null when nothing is there. */
  readBytes(path: string): Promise<Uint8Array | null>;
  /** Write (creating missing parent directories) and return the new version. */
  writeText(path: string, text: string, opts?: WriteOptions): Promise<string>;
  writeBytes(path: string, bytes: Uint8Array, opts?: WriteOptions): Promise<string>;
  /** The directory's entries in no particular order; `[]` when it doesn't exist. */
  list(dir: string): Promise<FsEntry[]>;
  /** Make sure a directory exists. A backend without directories may do nothing. */
  makeDir(dir: string): Promise<void>;
  /** Move a file, replacing any file at `to` and creating its parent directories. */
  move(from: string, to: string): Promise<void>;
  /**
   * Move a folder with everything in it to a name nothing has yet
   * (`ConflictError` when something does, or when `from` isn't there). A
   * backend that can't do it in one step moves the files directly in the folder
   * first, so a failure part-way leaves only what is deeper in it behind.
   */
  moveDir(from: string, to: string): Promise<void>;
  /** Remove a file; nothing there is not an error. */
  remove(path: string): Promise<void>;
  /** Where `path` is, for people: the terminal app shows the real path (`~/…`), a web app a name. */
  describe(path: string): string;
}

/** A write's `expected` check failed: the file changed (or appeared, or vanished) since it was read. */
export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/**
 * A path the backend won't touch: one that would leave the root, a parent
 * that isn't a real directory (a symlink, a file), or an entry that isn't a
 * regular file (a symlink, a FIFO, a directory) where a file was expected.
 */
export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

export function isConflict(error: unknown): error is ConflictError {
  return error instanceof ConflictError;
}

export function isUnsafePath(error: unknown): error is UnsafePathError {
  return error instanceof UnsafePathError;
}

export interface PathOptions {
  /**
   * Also refuse what Windows reads as path syntax inside a name: a backslash
   * (a separator there, so `a\..\..\x` would climb out), a colon (a drive
   * or an alternate data stream), and a name of only dots and spaces (Windows
   * trims trailing dots and spaces from names, so no file there has one, and
   * what it trims to is not worth guessing). None of these can name a file on
   * Windows, so refusing them hides nothing there. Off elsewhere, because
   * on Linux and macOS these are ordinary characters in names people give
   * their own files (macOS stores a `/` typed in Finder as `:`), and refusing
   * them would hide those files from listings.
   */
  windows?: boolean;
}

/**
 * A logical path's segments, or a thrown `UnsafePathError` when it isn't one:
 * absolute, with an empty, `.` or `..` segment, or holding a NUL (and, with
 * `windows`, the names Windows treats as path syntax). `""` is the root and
 * has no segments. Every backend checks paths through this.
 */
export function pathSegments(path: string, opts: PathOptions = {}): string[] {
  if (path === "") return [];
  const segments = path.split("/");
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\0") ||
      (opts.windows && (segment.includes("\\") || segment.includes(":") || /^[. ]+$/.test(segment)))
    ) {
      throw new UnsafePathError(`"${path}" is not a path inside the folder`);
    }
  }
  return segments;
}

/** Join logical path parts, skipping empty ones (the root). */
export function joinPath(...parts: string[]): string {
  return parts.filter((part) => part !== "").join("/");
}

/** The last segment of a logical path, without `ext` when it ends with it (and is more than it). */
export function baseName(path: string, ext?: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return ext && name.endsWith(ext) && name !== ext ? name.slice(0, -ext.length) : name;
}

/** Everything before the last segment; `""` for a top-level entry. */
export function dirName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** A file name's extension, dot included (`.pdf`), or `""`; a leading dot alone isn't one. */
export function extName(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot);
}

/**
 * One store per kind of data. The terminal app roots each at its configured
 * folder (`config` at its config folder); a web app would give each a prefix
 * in one record store.
 */
export interface Workspace {
  campaigns: ScribeFs;
  oneshots: ScribeFs;
  /** Source documents and their extracted text. */
  sources: ScribeFs;
  bench: ScribeFs;
  /** The user's instruction files. */
  config: ScribeFs;
  /**
   * The text of a core-prompt override file the settings name (the
   * config-file-only `systemPromptOverride` / `oneshotPromptOverride`), or
   * null when it can't be read. The terminal app reads the path as given.
   */
  readPromptOverride(ref: string): Promise<string | null>;
}
