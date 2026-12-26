import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Prose } from "../src/ui/Prose.tsx";

const html = (markdown: string) => renderToStaticMarkup(<Prose>{markdown}</Prose>);

test("a web link opens in a new tab, and tells the other site nothing about this one", () => {
  for (const markdown of ["[the map](https://example.com/map)", "https://example.com/map", "See <https://example.com/map>."]) {
    expect(html(markdown)).toContain('<a href="https://example.com/map" target="_blank" rel="noreferrer">');
  }
});

test("a link that would lead inside the app, or nowhere, is only its text", () => {
  for (const address of ["/privacy", "session-3.md", "#map", "//example.com", "javascript:alert(1)", "mailto:a@example.com"]) {
    expect(html(`[there](${address})`)).toBe("<p>there</p>");
  }
});

test("an image is its alt text: its address is never asked for", () => {
  const shown = html("![a crypt](https://example.com/x.png?story=secret)");
  expect(shown).toContain("[image: a crypt]");
  expect(shown).not.toContain("example.com");
});
