import type { MarkdownRenderer } from "@scribe/core/pdf.ts";

/** Bun's built-in markdown parser, which core's PDF export is driven by. */
export const bunMarkdown: MarkdownRenderer = (source, callbacks) => Bun.markdown.render(source, callbacks);
