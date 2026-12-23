/**
 * Turns logging on in the dev server's page: `dev/index.html` loads this
 * before the app, so it is running before a key or a provider exists. The live
 * site's page (`src/index.html`) has no such line, so it logs nothing.
 */
import { log, setLogger } from "@scribe/core/platform/logger.ts";
import { errorFields } from "../src/log.ts";
import { makeBrowserLogger, stackFrames } from "./browser-log.ts";
import { DEV_LOG_PATH } from "./log-path.ts";

const logger = makeBrowserLogger({
  print: (line) => console.log(line),
  send: (body) => fetch(DEV_LOG_PATH, { method: "POST", body }),
});
setLogger(logger);

// Off until the server says otherwise, which is long before there is anything to say.
void fetch(DEV_LOG_PATH)
  .then((response) => response.json())
  .then((level: { verbose?: unknown }) => logger.setVerbose(level.verbose === true))
  .catch(() => {});

window.addEventListener("pagehide", () => {
  const lines = logger.take();
  if (lines !== "") navigator.sendBeacon(DEV_LOG_PATH, lines);
});

// Recorded only: the browser still reports them as it always does.
window.addEventListener("error", (event) => log("app.uncaught-error", { ...errorFields(event.error), at: stackFrames(event.error) }));
window.addEventListener("unhandledrejection", (event) => log("app.unhandled-rejection", { ...errorFields(event.reason), at: stackFrames(event.reason) }));

// The path only: a sign-in on its way back has its one-time code in the rest of the address.
log("app.start", { path: location.pathname, browser: navigator.userAgent, window: `${innerWidth}x${innerHeight}` });
