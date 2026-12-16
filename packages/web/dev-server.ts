/**
 * Development server: Bun bundles the app from `src/index.html` on request,
 * with hot reload. It binds to 127.0.0.1 because AT Protocol's development
 * sign-in only accepts IP loopback addresses.
 */
import index from "./src/index.html";
import liveCheck from "./dev/live-check.html";

const port = Number(process.env["PORT"] ?? 8101);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  // Every path serves the app, so the OAuth callback and a reload on any screen work.
  routes: {
    // Development only: storage checks against the real Space (see dev/live-check.ts).
    "/live-check": liveCheck,
    "/*": index,
  },
  development: { hmr: true, console: true },
});
console.log(`Scribe web: ${server.url}`);
