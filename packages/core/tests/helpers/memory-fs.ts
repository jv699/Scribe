/**
 * An in-memory `ScribeFs`, shaped like the record store a browser backend
 * would be: files keyed by path, directories only implied by the files under
 * them (or recorded by `makeDir`), versions that are opaque counters.
 */
import {
  ConflictError,
  UnsafePathError,
  joinPath,
  pathSegments,
  type FsEntry,
  type ScribeFs,
  type Workspace,
  type WriteOptions,
} from "../../src/platform/fs.ts";

interface MemoryFile {
  bytes: Uint8Array;
  version: string;
  modified: string;
}

export interface MemoryFs extends ScribeFs {
  /** Every file path, sorted, for assertions. */
  paths(): string[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function makeMemoryFs(name = "memory"): MemoryFs {
  const files = new Map<string, MemoryFile>();
  const dirs = new Set<string>();
  let counter = 0;

  const stamp = (): string => String(++counter);

  function isDir(path: string): boolean {
    if (path === "" || dirs.has(path)) return true;
    const prefix = `${path}/`;
    for (const key of files.keys()) if (key.startsWith(prefix)) return true;
    for (const dir of dirs) if (dir.startsWith(prefix)) return true;
    return false;
  }

  /** Refuse a path whose parent chain runs through a file. */
  function checkParents(segments: string[]): void {
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join("/");
      if (files.has(parent)) throw new UnsafePathError(`${segments[i - 1]} is not a safe directory.`);
    }
  }

  function fileAt(path: string): MemoryFile | null {
    const segments = pathSegments(path);
    if (segments.length === 0) throw new UnsafePathError("the folder itself is not a file");
    checkParents(segments);
    const file = files.get(path);
    if (file) return file;
    if (isDir(path)) throw new UnsafePathError(`${segments.at(-1)} is not a regular file`);
    return null;
  }

  function write(path: string, bytes: Uint8Array, opts: WriteOptions = {}): string {
    if (opts.expected === null) {
      const segments = pathSegments(path);
      checkParents(segments);
      // Anything at the name, a folder included, takes it.
      if (files.has(path) || isDir(path)) throw new ConflictError(`${path} already exists`);
    }
    const current = fileAt(path);
    if (typeof opts.expected === "string" && current?.version !== opts.expected) {
      throw new ConflictError(`${path} changed since it was read`);
    }
    const version = stamp();
    // A plain copy: a Buffer's slice() shares memory, and a caller may reuse what it passed.
    files.set(path, { bytes: new Uint8Array(bytes), version, modified: version });
    return version;
  }

  return {
    async readText(path) {
      const file = fileAt(path);
      return file ? { text: decoder.decode(file.bytes), version: file.version } : null;
    },
    async readBytes(path) {
      const file = fileAt(path);
      return file ? new Uint8Array(file.bytes) : null;
    },
    async writeText(path, text, opts) {
      return write(path, encoder.encode(text), opts);
    },
    async writeBytes(path, bytes, opts) {
      return write(path, bytes, opts);
    },
    async list(dir) {
      const segments = pathSegments(dir);
      checkParents([...segments, "_"]);
      if (files.has(dir)) throw new UnsafePathError(`${segments.at(-1)} is not a safe directory.`);
      const prefix = dir === "" ? "" : `${dir}/`;
      const entries = new Map<string, FsEntry>();
      for (const [path, file] of files) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash === -1) entries.set(rest, { name: rest, kind: "file", size: file.bytes.length, modified: file.modified });
        else entries.set(rest.slice(0, slash), { name: rest.slice(0, slash), kind: "dir" });
      }
      for (const path of dirs) {
        if (!path.startsWith(prefix)) continue;
        const name = path.slice(prefix.length).split("/")[0]!;
        if (!entries.has(name)) entries.set(name, { name, kind: "dir" });
      }
      return [...entries.values()];
    },
    async makeDir(dir) {
      const segments = pathSegments(dir);
      checkParents([...segments, "_"]);
      if (files.has(dir)) throw new UnsafePathError(`${segments.at(-1)} is not a safe directory.`);
      for (let i = 1; i <= segments.length; i++) dirs.add(segments.slice(0, i).join("/"));
    },
    async move(from, to) {
      const file = fileAt(from);
      if (!file) throw new Error(`${from} doesn't exist`);
      fileAt(to);
      files.delete(from);
      files.set(to, { ...file, version: stamp() });
    },
    async moveDir(from, to) {
      for (const path of [from, to]) {
        const segments = pathSegments(path);
        if (segments.length === 0) throw new UnsafePathError("the folder itself can't be moved");
        checkParents(segments);
      }
      if (files.has(from)) throw new UnsafePathError(`${from} is not a folder`);
      if (!isDir(from)) throw new ConflictError(`${from} is no longer there`);
      if (files.has(to) || isDir(to)) throw new ConflictError(`${to} already exists`);
      const inside = `${from}/`;
      for (const [path, file] of [...files]) {
        if (!path.startsWith(inside)) continue;
        files.delete(path);
        files.set(to + path.slice(from.length), { ...file, version: stamp() });
      }
      for (const dir of [...dirs]) {
        if (dir !== from && !dir.startsWith(inside)) continue;
        dirs.delete(dir);
        dirs.add(to + dir.slice(from.length));
      }
    },
    async remove(path) {
      if (fileAt(path)) files.delete(path);
    },
    describe(path) {
      return joinPath(`${name}:`, path);
    },
    paths() {
      return [...files.keys()].sort();
    },
  };
}

export interface MemoryWorkspace extends Workspace {
  campaigns: MemoryFs;
  oneshots: MemoryFs;
  sources: MemoryFs;
  bench: MemoryFs;
  config: MemoryFs;
}

/** A workspace of memory stores; prompt overrides are read from `config`. */
export function makeMemoryWorkspace(): MemoryWorkspace {
  const config = makeMemoryFs("config");
  return {
    campaigns: makeMemoryFs("campaigns"),
    oneshots: makeMemoryFs("oneshots"),
    sources: makeMemoryFs("sources"),
    bench: makeMemoryFs("bench"),
    config,
    readPromptOverride: async (ref) => (await config.readText(ref).catch(() => null))?.text ?? null,
  };
}
