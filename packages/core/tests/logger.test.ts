/** What is safe to log about an error, whichever host writes it. */
import { afterEach, describe, expect, test } from "bun:test";
import { errorFields, NO_LOGGER, setLogger, stackFrames } from "../src/platform/logger.ts";

afterEach(() => setLogger(NO_LOGGER));

describe("logging an error", () => {
  test("gives its kind and code, and its message only when that can't quote content or content is allowed", () => {
    const store = Object.assign(new Error("no such file: Curse of Strahd/campaign.md"), { code: "ENOENT" });
    expect(errorFields(store)).toEqual({ errorName: "Error", code: "ENOENT" });
    expect(errorFields("Strahd")).toEqual({ errorName: "string" });
    expect(errorFields(new TypeError("x is undefined"))).toEqual({ errorName: "TypeError", error: "x is undefined" });
    // An XRPC error, as the web's account requests throw them.
    expect(errorFields(Object.assign(new Error("Strahd"), { error: "RecordNotFound", status: 400 }))).toEqual({
      errorName: "Error",
      code: "RecordNotFound",
      status: 400,
    });

    setLogger({ ...NO_LOGGER, logContent: () => true });
    expect(errorFields(store)).toMatchObject({ error: "no such file: Curse of Strahd/campaign.md" });
  });

  test("an error's frames never carry its message or an address's query", () => {
    const message = "Flagged:\nat the gate, the vampire waits\nhttp://me@host:80:80\nat gate (vampire:1:2)";
    const chrome = Object.assign(new Error(message), {
      stack: `Error: ${message}\n    at save (http://127.0.0.1:8101/app.js?code=ONETIME:3:14)\n    at async http://127.0.0.1:8101/app.js:9:1`,
    });
    expect(stackFrames(chrome)).toEqual(["at save (http://127.0.0.1:8101/app.js:3:14)", "at async http://127.0.0.1:8101/app.js:9:1"]);
    // The message changed since: what the stack opens with can't be told from its frames.
    expect(stackFrames(Object.assign(new Error("new"), { stack: chrome.stack }))).toEqual([]);
    const firefox = Object.assign(new Error(message), { stack: "save@http://127.0.0.1:8101/app.js:3:14\n@http://127.0.0.1:8101/app.js:9:1\n" });
    expect(stackFrames(firefox)).toEqual(["save@http://127.0.0.1:8101/app.js:3:14", "@http://127.0.0.1:8101/app.js:9:1"]);
    expect(stackFrames("not an error")).toEqual([]);
  });

  test("a real error's frames say where it was thrown", () => {
    const frames = stackFrames(new Error("Strahd"));
    expect(frames[0]).toContain("logger.test.ts");
    expect(frames.join("")).not.toContain("Strahd");
  });
});
