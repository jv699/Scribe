/**
 * The response headers the site is served with, written by `build.ts` as
 * Cloudflare's `_headers` file. The policy is the backstop for what the app
 * already does by hand: a model's API key sits in this page's memory, so
 * nothing but Scribe's own files may run here.
 */

/** Content-Security-Policy, one entry per directive. */
export const CSP: Record<string, string> = {
  "default-src": "'none'",
  "script-src": "'self'",
  // The PDF extraction worker (extract-worker.js).
  "worker-src": "'self'",
  "style-src": "'self'",
  "img-src": "'self'",
  "font-src": "'self'",
  // Any https address: the account's own host and the model provider are both
  // the user's choice. Loopback http is a model on their own machine (Ollama,
  // LM Studio). This does not limit where a script could send data; keeping
  // foreign scripts out is what `script-src` is for.
  "connect-src": "'self' https: http://localhost:* http://127.0.0.1:*",
  "base-uri": "'none'",
  "form-action": "'none'",
  "frame-ancestors": "'none'",
};

const EVERYWHERE: Record<string, string> = {
  // Once a browser has seen the site over https, it never tries plain http
  // again. This site only: other subdomains aren't Scribe's to decide for.
  "Strict-Transport-Security": "max-age=31536000",
  "Content-Security-Policy": Object.entries(CSP)
    .map(([directive, value]) => `${directive} ${value}`)
    .join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
};

/**
 * Where `build.ts` puts the fonts and images, whose names carry a hash of what
 * is in them. Not the scripts and styles, though theirs do too: a missing file
 * is answered with the page (wrangler.jsonc), so one asked for in the middle of
 * a deploy leaves that browser holding a page in its place. For a picture that
 * is a blank until the copy runs out; for a script it is no app.
 */
export const KEPT_DIR = "assets";

/** The `_headers` file: a path pattern, then its headers, indented. */
export function headersFile(): string {
  const block = (path: string, headers: Record<string, string>) =>
    [path, ...Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`)].join("\n");
  // A browser uses its copy without asking, so these are there for a page's first picture; a day at most before it
  // asks again, never `immutable`, so that a wrong copy (see KEPT_DIR) doesn't last. Everything else keeps Cloudflare's
  // default, which asks each time. That default is taken off first: two values would be joined into one.
  const kept = `/${KEPT_DIR}/*\n  ! Cache-Control\n  Cache-Control: public, max-age=86400, stale-while-revalidate=604800`;
  return `${block("/*", EVERYWHERE)}\n\n${kept}\n\n${block("/client-metadata.json", { "Content-Type": "application/json" })}\n`;
}
