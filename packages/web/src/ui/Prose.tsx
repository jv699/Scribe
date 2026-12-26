/**
 * Finished writing as markdown: Scribe's replies, plans, the Story So Far.
 * All of it may hold text a model wrote, steered by text it read (a source, a
 * shared campaign), so nothing in it loads by itself, and no link in it leads
 * the app's own tab away.
 */
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const COMPONENTS: Components = {
  // Its alt text: an image's address could send conversation content out.
  img: ({ alt }) => <span className="muted">[image{alt ? `: ${alt}` : ""}]</span>,
  // In a new tab: leaving the app stops its chat and forgets its key. An address
  // inside the app or on the user's disk leads nowhere here, so it is only text.
  a: ({ href, children }) =>
    /^https?:\/\//i.test(href ?? "") ? (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
};

export function Prose({ children }: { children: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
      {children}
    </Markdown>
  );
}
