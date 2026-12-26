/**
 * The rules in the CLAUDE.md files that text can show, for the whole
 * repository: which file may use what, that the notes name files that exist,
 * and that nothing is exported for tests alone. (`no-platform.test.ts` keeps
 * core free of its hosts.)
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");

async function textsOf(...patterns: string[]): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const pattern of patterns) {
    for await (const path of new Bun.Glob(pattern).scan({ cwd: ROOT })) {
      if (/(^|\/)(node_modules|dist|logs)\//.test(path)) continue;
      texts.set(path, await Bun.file(join(ROOT, path)).text());
    }
  }
  return texts;
}

/** Source without its comments (roughly: a `//` inside a string goes too, but not one in an address). */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

const source = await textsOf("packages/*/{src,dev,art}/**/*.{ts,tsx}", "packages/web/*.ts");

/** What only some files may do: `where` it is looked for, and the files `allowed` to. */
const RULES: readonly { rule: string; pattern: RegExp; where: RegExp; allowed: readonly string[] }[] = [
  {
    rule: "unpdf is imported by the source library alone",
    pattern: /["']unpdf["']/,
    where: /./,
    allowed: ["packages/core/src/store/sources.ts"],
  },
  {
    rule: "the Spaces beta is touched by one file",
    pattern: /["']@atproto\/lex-space["']/,
    where: /^packages\/web\/src\//,
    allowed: ["packages/web/src/platform/space-records.ts"],
  },
  {
    rule: "the terminal app's colors come from the theme",
    pattern: /["'`]#[0-9a-f]{3,8}["'`]|\brgba?\(/i,
    where: /^packages\/tui\/src\//,
    allowed: [],
  },
  {
    rule: "nothing prints while the terminal UI is up",
    pattern: /\bconsole\./,
    where: /^packages\/(core|tui)\/src\//,
    allowed: ["packages/tui/src/index.ts"],
  },
  {
    rule: "single-line fields are made with makeTextField",
    pattern: /new InputRenderable\(/,
    where: /^packages\/tui\/src\//,
    allowed: ["packages/tui/src/components/ui.ts"],
  },
  {
    rule: "raw HTML is never rendered: a key sits in the page's memory",
    pattern: /dangerouslySetInnerHTML|\binnerHTML\b|rehype-raw/,
    where: /^packages\/web\/src\//,
    allowed: [],
  },
  {
    rule: "nothing is kept in localStorage or a cookie",
    pattern: /\blocalStorage\b|document\.cookie/,
    where: /^packages\/web\/src\//,
    allowed: [],
  },
];

describe("which file may do what", () => {
  for (const { rule, pattern, where, allowed } of RULES) {
    test(rule, () => {
      const looked = [...source].filter(([path]) => where.test(path));
      expect(looked.length).toBeGreaterThan(20);
      expect(looked.filter(([, text]) => pattern.test(code(text))).map(([path]) => path)).toEqual([...allowed]);
    });
  }

  test("every text area can select all with Ctrl+A", () => {
    const areas = [...source].filter(([, text]) => text.includes("new TextareaRenderable("));
    expect(areas.length).toBeGreaterThan(2);
    const count = (text: string, part: string) => text.split(part).length - 1;
    const without = areas.filter(([, text]) => {
      const bound = count(text, "keyBindings: TEXT_FIELD_KEYS") + count(text, "...TEXT_FIELD_KEYS");
      return bound < count(text, "new TextareaRenderable(");
    });
    expect(without.map(([path]) => path)).toEqual([]);
  });
});

/** Exports only tests use, and why each stays. Anything else tests alone use is dead code. */
const FOR_TESTS: Readonly<Record<string, string>> = {
  buildReportSystemPrompt: "session reporting, parked until its screen is redesigned (PLAN.md)",
  setSessionStatus: "session reporting, as above",
  HELP_WIDTH: "the width every help line must fit",
  decodePng: "reads the built sprites back to compare them",
  loadSettings: "the settings without how they were found",
  reasoningHeadline: "one text's headline, without a reader",
  seeded: "makes the name generator's output repeatable",
};

test("nothing is exported for tests alone", () => {
  const words = new Map([...source].map(([path, text]) => [path, code(text).match(/[\w$]+/g) ?? []]));
  const uses = new Map<string, number>();
  for (const list of words.values()) for (const word of list) uses.set(word, (uses.get(word) ?? 0) + 1);

  const unused: string[] = [];
  for (const text of source.values()) {
    for (const match of code(text).matchAll(/^export (?:async )?(?:function\*?|const|let|class|interface|type) ([\w$]+)/gm)) {
      if (uses.get(match[1]!) === 1) unused.push(match[1]!);
    }
  }
  expect(unused.sort()).toEqual(Object.keys(FOR_TESTS).sort());
});

describe("the notes", async () => {
  const notes = await textsOf("CLAUDE.md", "packages/*/CLAUDE.md");
  const files = [...(await textsOf("packages/**/*.{ts,tsx,css}")).keys()];

  test("each package has its own", () => {
    expect([...notes.keys()].sort()).toEqual([
      "CLAUDE.md",
      "packages/core/CLAUDE.md",
      "packages/tui/CLAUDE.md",
      "packages/web/CLAUDE.md",
    ]);
  });

  test("name source files that exist", () => {
    const missing: string[] = [];
    for (const [path, text] of notes) {
      // A name in code marks, with or without its folder: `store/files.ts`, `loop.ts`.
      for (const match of text.matchAll(/`(?:\.\/)?((?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|css))`/g)) {
        const name = match[1]!;
        if (!existsSync(join(ROOT, name)) && !files.some((file) => file.endsWith(`/${name}`))) missing.push(`${path}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
