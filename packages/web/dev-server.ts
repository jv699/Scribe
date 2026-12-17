/**
 * Development server: Bun bundles the app from `src/index.html` on request,
 * with hot reload. It binds to 127.0.0.1 because AT Protocol's development
 * sign-in only accepts IP loopback addresses.
 */
import { buildExtractWorker } from "./extract-worker-build.ts";
import index from "./src/index.html";
import liveCheck from "./dev/live-check.html";
import spaceFiles from "./dev/space-files.html";

const port = Number(process.env["PORT"] ?? 8101);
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
    "/*": index,
  },
  development: { hmr: true, console: true },
});
console.log(`Scribe web: ${server.url}`);
