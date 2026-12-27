/**
 * Production build into `dist/`, ready to serve as static files: the app, the
 * extraction worker, and Cloudflare's `_headers` (see `headers.ts`). Set
 * SCRIBE_WEB_ORIGIN to the address the app is served from (e.g.
 * https://scribe.example.com) to also write the OAuth client metadata
 * document, whose URL is the app's client id.
 */
import { rm } from "node:fs/promises";
import { buildExtractWorker } from "./extract-worker-build.ts";
import { KEPT_DIR, headersFile } from "./headers.ts";
import { OAUTH_SCOPE } from "./src/platform/nsid.ts";

/** The branch Cloudflare publishes from (README.md, "Deploying the web app"). */
const PRODUCTION_BRANCH = "web-release";

const outdir = `${import.meta.dir}/dist`;
await rm(outdir, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: [`${import.meta.dir}/src/index.html`],
  outdir,
  minify: true,
  sourcemap: "linked",
  // core loads pdf.js on demand, which the page never does: splitting keeps it out of the page's bundle.
  splitting: true,
  // Absolute asset addresses: every path serves the page, and a relative one would break below the root.
  publicPath: "/",
  // Browsers use what is in this folder without asking: headers.ts says why only these go there.
  naming: { asset: `${KEPT_DIR}/[name]-[hash].[ext]` },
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

await Bun.write(`${outdir}/_headers`, headersFile());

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
    console.error("SCRIBE_WEB_ORIGIN must be an https:// origin with no path, e.g. https://scribe.example.com");
    process.exit(1);
  }
  const metadata = {
    client_id: `${origin}/client-metadata.json`,
    client_name: "Scribe",
    client_uri: origin,
    policy_uri: `${origin}/privacy`,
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
} else if (process.env["WORKERS_CI_BRANCH"] === PRODUCTION_BRANCH) {
  // Cloudflare building the live site: without the metadata nobody could sign in.
  console.error(`SCRIBE_WEB_ORIGIN isn't set. Add it to the build variables in the Cloudflare dashboard, then build ${PRODUCTION_BRANCH} again.`);
  process.exit(1);
} else {
  console.log("SCRIBE_WEB_ORIGIN not set: no client metadata written (sign-in works only on 127.0.0.1).");
}
for (const output of [...result.outputs, ...worker.outputs]) console.log(`${output.path.replace(`${outdir}/`, "dist/")}  ${(output.size / 1024).toFixed(0)} KB`);
