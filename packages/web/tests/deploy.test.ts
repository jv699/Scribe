/** What the Cloudflare deploy depends on and nothing else would notice breaking. */
import { describe, expect, test } from "bun:test";
import { CSP, headersFile } from "../headers.ts";

const root = `${import.meta.dir}/../../..`;

describe("the Cloudflare deploy", () => {
  test("Cloudflare builds with the Bun version CI tests with", async () => {
    // Cloudflare reads package.json's packageManager; CI and releases read .bun-version.
    const { packageManager } = await Bun.file(`${root}/package.json`).json();
    expect(packageManager).toBe(`bun@${(await Bun.file(`${root}/.bun-version`).text()).trim()}`);
  });

  test("the policy lets only the site's own scripts run, and fits Cloudflare's limits", () => {
    expect(CSP["default-src"]).toBe("'none'");
    expect(CSP["script-src"]).toBe("'self'");
    const file = headersFile();
    expect(file).not.toContain("unsafe-");
    expect(file).toMatch(/^\/\*\n/);
    expect(file).toContain("\n  Content-Security-Policy: default-src 'none'; ");
    expect(file).toContain("\n  Strict-Transport-Security: max-age=31536000\n");
    expect(file).toContain("/client-metadata.json\n  Content-Type: application/json\n");
    for (const line of file.split("\n")) expect(line.length).toBeLessThan(2000);
  });
});
