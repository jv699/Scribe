import { expect, test } from "bun:test";
import { checkProvider } from "@scribe/core/provider/check.ts";
import { installNodePlatform } from "../src/platform/index.ts";

installNodePlatform();

test("a refused key and an unreachable provider point at Settings and the variable's name", async () => {
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: { message: "No" } }, { status: 401 }) });
  const baseUrl = `${server.url}v1`;
  expect(await checkProvider({ baseUrl, model: "m" })).toMatch(/^No API key is configured\. Open Settings .*401/);
  process.env["SCRIBE_ADVICE_TEST_KEY"] = "k";
  try {
    expect(await checkProvider({ baseUrl, model: "m", apiKeyEnv: "SCRIBE_ADVICE_TEST_KEY" })).toMatch(
      /^The provider rejected the API key from SCRIBE_ADVICE_TEST_KEY\. .*Settings.*401/,
    );
  } finally {
    delete process.env["SCRIBE_ADVICE_TEST_KEY"];
  }
  // Port 1 is reserved and never listening.
  expect(await checkProvider({ baseUrl: "http://127.0.0.1:1/v1", model: "m" })).toBe(
    "Couldn't reach http://127.0.0.1:1/v1. Check the base URL in Settings and that the provider is running.",
  );
});
