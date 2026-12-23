/**
 * Development server: Bun bundles the app from `src/index.html` on request,
 * with hot reload. It binds to 127.0.0.1 because AT Protocol's development
 * sign-in only accepts IP loopback addresses.
 *
 * The page logs what it does here, and only here: to the browser's console, to
 * this terminal, and to `logs/web.log`. `--debug=verbose` (or
 * SCRIBE_DEBUG=verbose) adds campaign text and full error messages.
 */
import { buildExtractWorker } from "./extract-worker-build.ts";
import index from "./dev/index.html";
import liveCheck from "./dev/live-check.html";
import { openDevLog, wantsContent } from "./dev/log-file.ts";
import { DEV_LOG_PATH } from "./dev/log-path.ts";
import spaceFiles from "./dev/space-files.html";

const port = Number(process.env["PORT"] ?? 8101);
const verbose = wantsContent(process.argv, process.env);
const devLog = openDevLog(`${import.meta.dir}/logs`, verbose);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  // Every path serves the app, so the OAuth callback and a reload on any screen work.
  routes: {
    // Development only: storage checks against the real Space (see dev/live-check.ts).
    "/live-check": liveCheck,
    // Development only: a read-only view of the Space's files (see dev/space-files.ts).
    "/space-files": spaceFiles,
    // The PDF extraction worker, rebuilt on each request so edits show up.
    "/extract-worker.js": async () => {
      const built = await buildExtractWorker();
      const [output] = built.outputs;
      if (!built.success || !output) return new Response(built.logs.join("\n"), { status: 500 });
      return new Response(await output.text(), { headers: { "content-type": "text/javascript; charset=utf-8" } });
    },
    // Development only: the page's log (see dev/log.ts).
    [DEV_LOG_PATH]: (request) => devLog.handle(request),
    "/*": index,
  },
  development: { hmr: true, console: true },
});
console.log(`Scribe web: ${server.url}`);
console.log(`Log: ${devLog.file}${verbose ? " (with campaign text)" : ""}`);
