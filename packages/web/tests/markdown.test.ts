import { describe, expect, test } from "bun:test";
import { printPlan } from "@scribe/core/agent/tools/export-pdf.ts";
import { parseMarkdown } from "@scribe/core/pdf.ts";
import { findOneshot, saveOneshot } from "@scribe/core/store/oneshots.ts";
import { makeMemoryFs } from "@scribe/core/testing/memory-fs.ts";
import { bunMarkdown } from "@scribe/core/testing/platform.ts";
import { webMarkdown } from "../src/platform/markdown.ts";

const PLAN = `# The Abbey

**Hook:**  
The bell rings *by itself*.\\
Nobody knows ~~who~~ why. See [the wiki](https://example.com/x) or [notes][n].

[n]: https://example.com/notes "Notes"

## Scenes

1. Gate
   - Guards, \`AC 12\`
   - [x] bribed
   - [ ] asleep

     They wake at a shout.
2. Hall

3) other
4) list

> Read aloud: **cold air** &amp; dust.
>
> - a quoted list

| Creature | HP | Notes |
|:--|--:|:-:|
| Ghoul | 22 | **bites** \\| claws |
| Monk | 9 | <br>x |
| Abbot | 30 | prays | extra |

---

\`\`\`text
[1 Gate]  
    |
[2 Hall]\\

\`\`\`

    indented  
    code

<div>
block
</div>

A <b>tag</b> and ![a map](map.png).

Setext
======
www.example.com and https://example.com  
end`;

describe("webMarkdown", () => {
  test("reads a plan into the same blocks as the terminal app's parser", () => {
    expect(parseMarkdown(PLAN, webMarkdown)).toEqual(parseMarkdown(PLAN, bunMarkdown));
  });

  test("a saved plan prints the same PDF as in the terminal app", async () => {
    const fs = makeMemoryFs();
    const path = await saveOneshot(fs, { title: "The Abbey", system: "Shadowdark", content: PLAN });
    const plan = (await findOneshot(fs, path.replace(/\.md$/, "")))!;
    const map = "+--+\n|1 |\n+--+";
    const web = printPlan(plan, map, webMarkdown);
    expect(web.pages).toBe(2);
    expect(web.bytes).toEqual(printPlan(plan, map, bunMarkdown).bytes);
  });

  test("a footnote keeps its mark and its text", () => {
    const text = JSON.stringify(parseMarkdown("The bell[^1] rings.\n\n[^1]: Cast in 1312.", webMarkdown));
    expect(text).toContain("The bell[1] rings.");
    expect(text).toContain("Cast in 1312.");
  });

  test("characters written as entities can't pose as the PDF writer's markup", () => {
    const text = JSON.stringify(parseMarkdown("a&#1;b&#14;0&#15;c", webMarkdown));
    expect(text).toContain("a\ufffdb\ufffd0\ufffdc");
  });
});
