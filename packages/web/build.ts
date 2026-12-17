/**
 * Production build into `dist/`. Set SCRIBE_WEB_ORIGIN to the address the app
 * is served from (e.g. https://scribe.example.workers.dev) to also write the
 * OAuth client metadata document, whose URL is the app's client id.
 */
import { rm } from "node:fs/promises";
import { buildExtractWorker } from "./extract-worker-build.ts";
import { OAUTH_SCOPE } from "./src/platform/nsid.ts";

const outdir = `${import.meta.dir}/dist`;
await rm(outdir, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [`${import.meta.dir}/src/index.html`],
  outdir,
  minify: true,
  sourcemap: "linked",
  // core loads pdf.js on demand, which the page never does: splitting keeps it out of the page's bundle.
  splitting: true,
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// The PDF extraction worker, at the fixed address the page starts it from
// (src/sources/extract.ts). Bun doesn't bundle a `new Worker(new URL(...))`
// target by itself, so it is its own build.
const worker = await buildExtractWorker({ outdir, minify: true });
if (!worker.success) {
  for (const log of worker.logs) console.error(log);
  process.exit(1);
}

const origin = process.env["SCRIBE_WEB_ORIGIN"]?.replace(/\/+$/, "");
if (origin) {
  // The app finds its client id at `${location.origin}/client-metadata.json`,
  // so it must be served from the root of an origin: no path.
  let url: URL | null = null;
  try {
    url = new URL(origin);
  } catch {
    // Reported below.
  }
  if (!url || url.protocol !== "https:" || url.origin !== origin) {
    console.error("SCRIBE_WEB_ORIGIN must be an https:// origin with no path, e.g. https://scribe.example.workers.dev");
    process.exit(1);
  }
  const metadata = {
    client_id: `${origin}/client-metadata.json`,
    client_name: "Scribe",
    client_uri: origin,
    redirect_uris: [`${origin}/`],
    scope: OAUTH_SCOPE,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "web",
    dpop_bound_access_tokens: true,
  };
  await Bun.write(`${outdir}/client-metadata.json`, `${JSON.stringify(metadata, null, 2)}\n`);
  console.log(`Wrote client metadata for ${origin}`);
} else {
  console.log("SCRIBE_WEB_ORIGIN not set: no client metadata written (sign-in works only on 127.0.0.1).");
}
for (const output of [...result.outputs, ...worker.outputs]) console.log(`${output.path.replace(`${outdir}/`, "dist/")}  ${(output.size / 1024).toFixed(0)} KB`);
