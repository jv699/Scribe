import { describe, expect, test } from "bun:test";
import { isLoopback, loopbackRedirect, makeSignOuts } from "../src/auth.ts";

describe("development sign-in addresses", () => {
  test("only loopback hosts use the metadata-free development client", () => {
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("[::1]")).toBe(true);
    expect(isLoopback("localhost")).toBe(true);
    expect(isLoopback("scribe.example.workers.dev")).toBe(false);
    expect(isLoopback("127.0.0.1.example.com")).toBe(false);
  });

  test("the redirect is an IP loopback address on the page's port, even when visited as localhost", () => {
    expect(loopbackRedirect(new URL("http://127.0.0.1:8101/anything?x=1"))).toBe("http://127.0.0.1:8101/");
    expect(loopbackRedirect(new URL("http://localhost:8101/"))).toBe("http://127.0.0.1:8101/");
    expect(loopbackRedirect(new URL("http://[::1]:9000/"))).toBe("http://[::1]:9000/");
    expect(loopbackRedirect(new URL("http://127.0.0.1/"))).toBe("http://127.0.0.1/");
  });
});

test("a sign-out is heard in the other tabs, and not in its own", async () => {
  const [mine, theirs]: string[][] = [[], []];
  const here = makeSignOuts((did) => mine!.push(did));
  makeSignOuts((did) => theirs!.push(did));
  here.announce("did:plc:one");
  for (let i = 0; i < 100 && theirs!.length === 0; i++) await Bun.sleep(5);
  expect([mine, theirs]).toEqual([[], ["did:plc:one"]]);
});
