/**
 * The dev server's half of the web app's log: appends what the page sends to
 * `packages/web/logs/web.log` (git-ignored). Each run of the server begins a
 * new file and keeps the one before as `web.previous.log`, but only once its
 * page sends something: a second server that can't start (the port is taken)
 * must not move the log the first is still writing.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

const isLoopback = (hostname: string): boolean => hostname === "127.0.0.1" || hostname === "localhost";

/** Far more than a batch of events; a page sending more isn't ours. */
const MAX_BODY = 1_000_000;

/** Whether to log campaign text too: `--debug=verbose` or SCRIBE_DEBUG=verbose, as in the terminal app. */
export function wantsContent(args: readonly string[], env: Record<string, string | undefined>): boolean {
  if (args.includes("--debug=verbose")) return true;
  return !args.includes("--debug") && env["SCRIBE_DEBUG"]?.trim().toLowerCase() === "verbose";
}

export interface DevLog {
  file: string;
  /** GET: whether to log content. POST: lines to append. */
  handle(request: Request): Promise<Response>;
}

export function openDevLog(dir: string, verbose: boolean): DevLog {
  const file = join(dir, "web.log");
  let begun = false;
  const begin = (): void => {
    mkdirSync(dir, { recursive: true });
    if (existsSync(file)) renameSync(file, join(dir, "web.previous.log"));
    begun = true;
  };

  return {
    file,
    async handle(request) {
      if (request.method === "GET") return Response.json({ verbose });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      // Any site open in the browser can post to a loopback address: only this server's own page may.
      // Its name must be a loopback one too, since a site can point a name of its own here.
      const { origin, hostname } = new URL(request.url);
      if (request.headers.get("origin") !== origin || !isLoopback(hostname)) return new Response(null, { status: 403 });
      const body = await request.text();
      if (body.length > MAX_BODY) return new Response(null, { status: 413 });
      if (!begun) begin();
      appendFileSync(file, body);
      return new Response(null, { status: 204 });
    },
  };
}
