# Deploying the web app

The build is static files. [Cloudflare Workers](https://developers.cloudflare.com/workers/static-assets/)
serves them, set up by [`wrangler.jsonc`](../wrangler.jsonc), and Cloudflare's
own Git integration builds them, so GitHub holds no deploy workflow or secrets.
The live site follows the `web-release` branch: merge `main` into it to publish.

To set it up once:

1. Create the `web-release` branch from `main` and push it.
2. In the Cloudflare dashboard, under **Workers & Pages**, choose **Create
   application**, then **GitHub**, and pick the repository. The project name
   must match `name` in `wrangler.jsonc`.
3. Set the build command to `bun run build:web`. Leave the path at the
   repository root and the deploy and preview commands at their defaults
   (`npx wrangler deploy` and `npx wrangler preview`).
4. In the project's **Domains** tab, add the address as a custom domain, for
   production only. Its domain has to be on the same Cloudflare account. In
   that domain's **SSL/TLS → Edge Certificates**, turn on **Always Use HTTPS**
   (it covers every subdomain): the app can't run over plain http.
5. In the project's **Settings → Build**, set the production branch to
   `web-release`, turn on preview builds if you want an address for every other
   branch, and add a build variable for production: `SCRIBE_WEB_ORIGIN`, the
   site's full address, `https://` included, with no slash at the end. (A
   runtime variable won't do: the build can't see those.)
6. Push to `web-release` to build it. `<address>/client-metadata.json` should
   now show a few lines of JSON with that address in them, and sign-in should
   work.

Sign-in belongs to that one address, so preview addresses load the app but
can't sign in. Changing the address means changing `SCRIBE_WEB_ORIGIN`, and
everyone signs in again.
