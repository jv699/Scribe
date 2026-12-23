/**
 * The browser's `MarkdownRenderer`, which core's PDF writer is driven by. It
 * walks the tree remark parses, the same parser (and GFM extension) that
 * `react-markdown` shows a plan with, so the PDF reads a plan the way the page
 * does, and nothing is added to the bundle for it.
 */
import type { Definition, Nodes, Parents, Table } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { MarkdownRenderer } from "@scribe/core/pdf.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

export const webMarkdown: MarkdownRenderer = (source, callbacks) => {
  const root = parser.parse(source);

  // A reference can come before its definition; the first definition of a name wins.
  const definitions = new Map<string, Definition>();
  const collect = (node: Nodes) => {
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node);
    if ("children" in node) node.children.forEach(collect);
  };
  collect(root);

  const inside = (node: Parents): string => node.children.map((child) => show(child, node)).join("");

  const link = (children: string, url: string): string =>
    // A bare "www.example.com" is its own address: don't spell it out twice.
    callbacks.link(children, { href: url === `http://${children}` ? children : url });

  const table = (node: Table): string =>
    callbacks.table(
      node.children
        .map((row, index) =>
          callbacks.tr(
            // Remark keeps cells past the header's last column; the page drops them.
            row.children
              .slice(0, node.align?.length)
              .map((cell, column) => {
                const meta = { align: node.align?.[column] ?? undefined };
                return index === 0 ? callbacks.th(inside(cell), meta) : callbacks.td(inside(cell), meta);
              })
              .join(""),
          ),
        )
        .join(""),
    );

  const show = (node: Nodes, parent: Parents): string => {
    switch (node.type) {
      case "text":
        return node.value;
      case "break":
        return "\n";
      case "heading":
        return callbacks.heading(inside(node), { level: node.depth });
      case "paragraph":
        return callbacks.paragraph(inside(node));
      case "blockquote":
        return callbacks.blockquote(inside(node));
      case "code":
        // Like Bun's, a block's text ends with the newline of its last line.
        return callbacks.code(`${node.value}\n`);
      case "html":
        // Within a line, tags are text, as the page shows them.
        return parent.type === "root" || parent.type === "blockquote" || parent.type === "listItem"
          ? callbacks.html(`${node.value}\n`)
          : node.value;
      case "thematicBreak":
        return callbacks.hr();
      case "list":
        return callbacks.list(inside(node), { ordered: node.ordered === true, start: node.start ?? undefined });
      case "listItem":
        return callbacks.listItem(inside(node), { checked: node.checked ?? undefined });
      case "table":
        return table(node);
      case "strong":
        return callbacks.strong(inside(node));
      case "emphasis":
        return callbacks.emphasis(inside(node));
      case "delete":
        return callbacks.strikethrough(inside(node));
      case "inlineCode":
        return callbacks.codespan(node.value);
      case "link":
        return link(inside(node), node.url);
      case "linkReference":
        return link(inside(node), definitions.get(node.identifier)?.url ?? "");
      case "image":
      case "imageReference":
        return callbacks.image(node.alt ?? "");
      case "footnoteReference":
        return `[${node.label ?? node.identifier}]`;
      case "footnoteDefinition":
        return callbacks.paragraph(`[${node.label ?? node.identifier}]`) + inside(node);
      case "definition":
        return "";
      default:
        return "children" in node ? inside(node) : "";
    }
  };

  return inside(root);
};
