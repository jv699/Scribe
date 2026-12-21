/**
 * The PDF extraction worker's build, shared by `build.ts` (written to
 * `dist/extract-worker.js`) and `dev-server.ts` (built on request). Its
 * address is `EXTRACT_WORKER_URL` in `src/sources/extract.ts`.
 */
export function buildExtractWorker(options: { outdir?: string; minify?: boolean } = {}) {
  return Bun.build({
    entrypoints: [`${import.meta.dir}/src/sources/extract-worker.ts`],
    target: "browser",
    naming: "[name].[ext]",
    sourcemap: options.outdir ? "linked" : "inline",
    ...options,
  });
}
