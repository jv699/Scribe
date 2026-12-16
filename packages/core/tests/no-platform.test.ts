/**
 * Core runs on any host, so its source may not reach for one: no `node:`
 * modules, no `Bun.` or `process.` globals, no OpenTUI. What core needs from
 * the host arrives through `src/platform/` (ScribeFs, Workspace, KeySource,
 * Logger, a markdown parser). tsconfig.json checks the same thing by type
 * (web types only); this checks the text, comments included, so a mention
 * that would mislead the next reader can't creep back in either.
 */
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "..", "src");

const FORBIDDEN: readonly { name: string; pattern: RegExp }[] = [
  { name: "a node: import", pattern: /node:/ },
  { name: "a Bun global", pattern: /\bBun\./ },
  { name: "a process global", pattern: /\bprocess\./ },
  { name: "OpenTUI", pattern: /@opentui/ },
];

async function sourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(path);
  }
  return files;
}

/** Every line of core's source that names a host. */
function platformHits(text: string, file: string): string[] {
  const hits: string[] = [];
  text.split("\n").forEach((line, index) => {
    for (const { name, pattern } of FORBIDDEN) {
      if (pattern.test(line)) hits.push(`${file}:${index + 1} [${name}] ${line.trim()}`);
    }
  });
  return hits;
}

describe("core is platform-free", () => {
  test("no source file names node:, Bun., process., or @opentui", async () => {
    const files = await sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(50);
    const hits: string[] = [];
    for (const file of files) hits.push(...platformHits(await readFile(file, "utf8"), relative(SRC, file)));
    expect(hits).toEqual([]);
  });

  test("the check catches each kind of hit", () => {
    const sample = [
      'import { join } from "node:path";',
      "const key = process.env.KEY;",
      "await Bun.sleep(10);",
      'import { BoxRenderable } from "@opentui/core";',
      "const fine = subprocess.run; // a word ending in process is fine",
    ].join("\n");
    expect(platformHits(sample, "x.ts").map((hit) => /\[(.+?)\]/.exec(hit)?.[1])).toEqual([
      "a node: import",
      "a process global",
      "a Bun global",
      "OpenTUI",
    ]);
  });
});
