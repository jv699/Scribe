import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listModelInfos } from "@scribe/core/provider/openai.ts";
import { log, NO_LOGGER, registerSecret, setLogger } from "@scribe/core/platform/logger.ts";
import { makeBrowserLogger, stackFrames, type BrowserLogger } from "../dev/browser-log.ts";
import { openDevLog, wantsContent } from "../dev/log-file.ts";
import { ChatController } from "@scribe/core/chat/controller.ts";
import { openSpaceWorkspace } from "../src/platform/atproto-fs.ts";
import { loggedRecords } from "../src/platform/logged-records.ts";
import { makeFakeSpace } from "./helpers/fake-space.ts";

afterEach(() => setLogger(NO_LOGGER));

/** Install the page's logger with its lines captured. */
function capture(verbose = false): { logger: BrowserLogger; lines: string[]; events: () => Record<string, unknown>[] } {
  const lines: string[] = [];
  const logger = makeBrowserLogger({ print: (line) => lines.push(line), send: async () => {} });
  logger.setVerbose(verbose);
  setLogger(logger);
  return { logger, lines, events: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

describe("the page's logger", () => {
  test("sends events in order, one batch at a time, and outlives a failed batch", async () => {
    const sent: string[] = [];
    let fail = true;
    const logger = makeBrowserLogger({
      print: () => {},
      send: async (lines) => {
        if (fail) throw new Error("server stopped");
        sent.push(lines);
      },
    });
    logger.log("lost", {});
    await Bun.sleep(250);
    fail = false;
    logger.log("first", { n: 1 });
    logger.log("second", {});
    await Bun.sleep(250);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.trimEnd().split("\n").map((line) => JSON.parse(line).event)).toEqual(["first", "second"]);
    // What is still waiting when the page goes is handed over once.
    logger.log("last", {});
    expect(logger.take()).toContain('"last"');
    expect(logger.take()).toBe("");
  });

  test("masks keys", () => {
    const { lines } = capture(true);
    registerSecret("or-key-0123456789");
    log("x", { error: "Bearer or-key-0123456789 refused" });
    expect(lines[0]).toContain("Bearer [redacted] refused");
  });

  test("masks a whole key even when part of it was registered first, as it was typed", () => {
    const { lines } = capture(true);
    registerSecret("or-key-01234");
    registerSecret("or-key-0123456789");
    log("x", { error: "or-key-0123456789" });
    expect(lines[0]).toContain('"[redacted]"');
  });

  test("masks a key that has only listed models, when the provider's refusal repeats it", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) => Response.json({ error: { message: `Bad key: ${request.headers.get("authorization")}` } }, { status: 401 }),
    });
    try {
      const { lines, events } = capture(true);
      await expect(listModelInfos({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "pasted-key-abcdef42" })).rejects.toThrow("Bad key");
      expect(events()[0]).toMatchObject({ event: "models.failed", detail: expect.stringContaining("Bearer [redacted]") });
      expect(lines.join("")).not.toContain("pasted-key");
    } finally {
      server.stop(true);
    }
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
});

describe("what the web app logs", () => {
  test("storage: each request with its record key, and the path only as content", async () => {
    for (const verbose of [false, true]) {
      const { lines, events } = capture(verbose);
      const space = makeFakeSpace();
      const { workspace } = await openSpaceWorkspace(loggedRecords(space));
      const version = await workspace.campaigns.writeText("Curse of Strahd/campaign.md", "The vampire waits.", { expected: null });
      await workspace.campaigns.writeText("Curse of Strahd/campaign.md", "He is awake.", { expected: version });
      await expect(workspace.campaigns.writeText("Curse of Strahd/campaign.md", "Stale.", { expected: version })).rejects.toThrow("changed");

      expect(events().map((event) => event["event"])).toEqual(["space.list", "space.create", "space.get", "space.put", "space.conflict"]);
      expect(events()[1]).toMatchObject({ bytes: 18, rkey: expect.any(String) });
      expect(lines.join("")).not.toContain("vampire");
      expect(lines.join("").includes("Strahd")).toBe(verbose);
    }
  });

  test("storage: a failed request says so and still fails", async () => {
    const { lines, events } = capture();
    const records = loggedRecords({ ...makeFakeSpace(), get: () => Promise.reject(Object.assign(new Error("about Strahd"), { error: "UpstreamFailure", status: 502 })) });
    await expect(records.get("abc")).rejects.toThrow("about Strahd");
    expect(events()[0]).toMatchObject({ event: "space.get", rkey: "abc", failed: true, code: "UpstreamFailure", status: 502 });
    expect(lines.join("")).not.toContain("Strahd");
  });

  test("a chat's last save failing as it is left, which nothing on screen can show", async () => {
    const { lines, events } = capture();
    let broken = false;
    const chat = new ChatController({
      provider: { async *streamChat() { yield { type: "text", delta: "The vampire waits." }; } },
      chatLog: {
        load: async () => [],
        save: async () => {
          if (broken) throw new Error("no Strahd here");
        },
      },
    });
    await chat.start();
    chat.setDraft("hello vampire");
    broken = true;
    chat.send();
    while (chat.isBusy) await Bun.sleep(1);
    await chat.stop();

    expect(events().map((event) => event["event"])).toEqual(["chat.turn-start", "agent.turn", "chat.turn-end", "chat.save-failed", "chat.save-failed"]);
    expect(events()[2]).toMatchObject({ outcome: "done", messages: 2 });
    expect(events()[4]).toMatchObject({ leaving: true, errorName: "Error" });
    expect(lines.join("")).not.toMatch(/vampire|Strahd/);
  });
});

describe("the dev server's log file", () => {
  test("appends what its own page sends, refuses other sites, and keeps the run before", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scribe-web-log-"));
    try {
      const url = "http://127.0.0.1:8101/dev-log";
      const post = (devLog: ReturnType<typeof openDevLog>, origin: string, body: string) =>
        devLog.handle(new Request(url, { method: "POST", headers: { origin }, body }));
      const first = openDevLog(join(dir, "logs"), true);
      expect(await (await first.handle(new Request(url))).json()).toEqual({ verbose: true });
      expect((await post(first, "http://127.0.0.1:8101", "one\n")).status).toBe(204);
      expect((await post(first, "http://127.0.0.1:8101", "two\n")).status).toBe(204);
      expect((await post(first, "https://evil.example", "planted\n")).status).toBe(403);
      const rebound = new Request("http://evil.example:8101/dev-log", { method: "POST", headers: { origin: "http://evil.example:8101" }, body: "planted\n" });
      expect((await first.handle(rebound)).status).toBe(403);
      expect(readFileSync(first.file, "utf8")).toBe("one\ntwo\n");

      // A second start leaves the log alone until its own page logs: it may have failed, the port being taken.
      const second = openDevLog(join(dir, "logs"), false);
      expect(readFileSync(first.file, "utf8")).toBe("one\ntwo\n");
      expect(existsSync(join(dir, "logs", "web.previous.log"))).toBe(false);
      await post(second, "http://127.0.0.1:8101", "three\n");
      expect(readFileSync(second.file, "utf8")).toBe("three\n");
      expect(readFileSync(join(dir, "logs", "web.previous.log"), "utf8")).toBe("one\ntwo\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("content only when asked for", () => {
    expect(wantsContent([], {})).toBe(false);
    expect(wantsContent(["--debug=verbose"], {})).toBe(true);
    expect(wantsContent([], { SCRIBE_DEBUG: "Verbose" })).toBe(true);
    expect(wantsContent([], { SCRIBE_DEBUG: "1" })).toBe(false);
    expect(wantsContent(["--debug"], { SCRIBE_DEBUG: "verbose" })).toBe(false);
  });
});

test("the dev page is the live page plus the logger, which the live page never loads", () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
  const live = read("src/index.html");
  const dev = read("dev/index.html")
    .replace(/ *<!--.*-->\n/, "")
    .replace('    <script type="module" src="./log.ts"></script>\n', "")
    .replaceAll('"../src/', '"./');
  expect(dev).toBe(live);
  expect(live).not.toContain("log");
});
