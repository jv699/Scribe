import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UNATTENDED_RULES } from "@scribe/core/agent/prompts.ts";
import { readPiped, runPrint, type PrintDeps, type PrintRequest, type PrintResult } from "../src/headless.ts";
import type { ChatEvent, ChatMessage, ChatProvider, ToolDefinition } from "@scribe/core/provider/types.ts";
import { createCampaign, type Campaign } from "@scribe/core/store/campaigns.ts";
import { openChatLog } from "@scribe/core/store/chat-log.ts";
import { createSession, listSessions, readSessionNotes } from "@scribe/core/store/sessions.ts";
import type { TerminalSettings } from "../src/platform/settings-file.ts";
import { installNodePlatform } from "../src/platform/index.ts";
import { makeNodeFs } from "../src/platform/node-fs.ts";

// The terminal app's keys and log, as src/index.ts installs them.
installNodePlatform();

const text = (delta: string): ChatEvent => ({ type: "text", delta });
const call = (id: string, name: string, args: unknown): ChatEvent => ({
  type: "tool_call",
  toolCall: { index: 0, id, name, arguments: JSON.stringify(args) },
});
const usage = (promptTokens: number, completionTokens: number): ChatEvent => ({
  type: "usage",
  usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
});

/** Replies with each script entry in turn; the last one repeats. Records what it was sent. */
function scriptedProvider(script: ChatEvent[][]): ChatProvider & {
  received: ChatMessage[][];
  tools: ToolDefinition[][];
} {
  const received: ChatMessage[][] = [];
  const tools: ToolDefinition[][] = [];
  return {
    received,
    tools,
    async *streamChat(messages, options) {
      received.push(structuredClone(messages));
      tools.push(options?.tools ?? []);
      yield* script[Math.min(received.length - 1, script.length - 1)]!;
    },
  };
}

let dir: string;
let settings: TerminalSettings;
let realConfigDir: string | undefined;
let stdout: string;
let stderr: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scribe-print-"));
  realConfigDir = process.env["SCRIBE_CONFIG_DIR"];
  // Instruction files are read from the config dir; keep the real ones out.
  process.env["SCRIBE_CONFIG_DIR"] = join(dir, "config");
  settings = {
    campaignsDir: join(dir, "Campaigns"),
    oneshotsDir: join(dir, "One-Shots"),
    sourcesDir: join(dir, "Sources"),
    benchDir: join(dir, "Bench"),
    model: "fake-model",
    // An unset key variable would be refused; no key at all is fine (local providers).
    namesApiKeyEnv: "SCRIBE_TEST_NO_NAMES_KEY",
  };
  await mkdir(settings.oneshotsDir, { recursive: true });
  await mkdir(settings.campaignsDir, { recursive: true });
  stdout = "";
  stderr = "";
});

afterEach(async () => {
  if (realConfigDir === undefined) delete process.env["SCRIBE_CONFIG_DIR"];
  else process.env["SCRIBE_CONFIG_DIR"] = realConfigDir;
  await rm(dir, { recursive: true, force: true });
});

function deps(provider?: ChatProvider, extra: Partial<PrintDeps> = {}): PrintDeps {
  return {
    settings,
    ...(provider ? { provider } : {}),
    stdout: (out) => (stdout += out),
    stderr: (err) => (stderr += err),
    ...extra,
  };
}

function print(prompt: string, extra: Partial<PrintRequest> = {}): PrintRequest {
  return { prompt, output: "text", ...extra };
}

/** The campaigns store print mode reads, on disk where Settings say. */
function campaigns() {
  return makeNodeFs(settings.campaignsDir);
}

async function makeCampaign(sessions: string[]): Promise<Campaign> {
  const campaign = await createCampaign(campaigns(), {
    name: "Curse of the Vale",
    system: "5e",
    description: "A haunted valley.",
  });
  for (const title of sessions) await createSession(campaigns(), campaign, title);
  return campaign;
}

describe("the Drafting Table", () => {
  test("prints the answer and exits 0", async () => {
    const provider = scriptedProvider([[text("A heist "), text("in three acts.")]]);
    const code = await runPrint(print("Draft a heist"), deps(provider));

    expect(code).toBe(0);
    expect(stdout).toBe("A heist in three acts.\n");
    expect(stderr).toBe("");
    const sent = provider.received[0]!;
    expect(sent[0]?.role).toBe("system");
    expect(sent[0]?.content).toContain("one-shots");
    expect(sent.at(-1)).toEqual({ role: "user", content: "Draft a heist" });
  });

  test("gets the one-shot tools, without ask_user: there is nobody to ask", async () => {
    const provider = scriptedProvider([[text("ok")]]);
    await runPrint(print("hi"), deps(provider));
    const names = provider.tools[0]!.map((tool) => tool.function.name);
    expect(names).toContain("save_session");
    expect(names).toContain("generate_names");
    expect(names).not.toContain("ask_user");
  });

  test("shows each tool call on stderr when asked for progress", async () => {
    const provider = scriptedProvider([[call("c1", "list_oneshots", {})], [text("None saved yet.")]]);
    await runPrint(print("What have I saved?"), deps(provider, { progress: true }));
    expect(stderr).toContain("· ");
    expect(stdout).toBe("None saved yet.\n");
  });

  test("a cut-off answer is printed with a warning beside it, and an empty one fails", async () => {
    const cut = (): ChatEvent[] => [text("Act one: the"), { type: "finish", reason: "length" }];
    expect(await runPrint(print("Draft a heist"), deps(scriptedProvider([cut()])))).toBe(0);
    expect(stdout).toBe("Act one: the\n");
    expect(stderr).toContain("Cut off");

    stdout = stderr = "";
    await runPrint(print("Draft a heist", { output: "json" }), deps(scriptedProvider([cut()])));
    expect(JSON.parse(stdout)).toMatchObject({ status: "done", answer: "Act one: the", cutOff: "length" });
    expect(stderr).toBe("");

    stdout = "";
    expect(await runPrint(print("Draft a heist"), deps(scriptedProvider([[]])))).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("empty reply");
  });

  test("--output json says a PDF that couldn't be made failed", async () => {
    const provider = scriptedProvider([[call("c1", "export_pdf", {})], [text("Save it first.")]]);
    await runPrint(print("Make a PDF", { output: "json" }), deps(provider));
    expect((JSON.parse(stdout) as PrintResult).tools).toMatchObject([{ name: "export_pdf", failed: true }]);
  });

  test("--output json reports the answer, tools, and summed usage", async () => {
    const provider = scriptedProvider([
      [call("c1", "list_oneshots", {}), usage(100, 5)],
      [call("c2", "no_such_tool", {}), usage(120, 5)],
      [text("Nothing saved."), usage(140, 10)],
    ]);
    const code = await runPrint(print("List them", { output: "json" }), deps(provider));

    expect(code).toBe(0);
    const result = JSON.parse(stdout) as PrintResult;
    expect(result).toMatchObject({
      status: "done",
      answer: "Nothing saved.",
      model: "fake-model",
      agent: "oneshot",
      usage: { promptTokens: 360, completionTokens: 20, totalTokens: 380 },
    });
    expect(result.tools.map(({ name, failed }) => ({ name, failed }))).toEqual([
      { name: "list_oneshots", failed: false },
      { name: "no_such_tool", failed: true },
    ]);
    expect(result.tools[0]!.ms).toBeGreaterThanOrEqual(0);
  });
});

describe("a campaign session", () => {
  test("plans in the newest session by default, writes its notes, and keeps the chat log", async () => {
    const campaign = await makeCampaign(["Arrival", "The Mill"]);
    const provider = scriptedProvider([
      [call("c1", "update_session_notes", { number: 2, content: "## Plan\n\nThe miller lies." })],
      [text("Drafted session 2.")],
    ]);
    const code = await runPrint(
      print("Plan the mill", { campaign: "curse of the vale", output: "json" }),
      deps(provider),
    );

    expect(code).toBe(0);
    const result = JSON.parse(stdout) as PrintResult;
    expect(result).toMatchObject({ agent: "planning", campaign: "Curse of the Vale", session: 2 });
    expect(provider.received[0]![0]?.content).toContain("Curse of the Vale");
    expect(provider.tools[0]!.map((tool) => tool.function.name)).not.toContain("ask_user");

    const session = (await listSessions(campaigns(), campaign)).find((s) => s.number === 2)!;
    expect(await readSessionNotes(campaigns(), session)).toContain("The miller lies.");
    // On disk, where the campaign folder is.
    expect(await readFile(join(settings.campaignsDir, session.path), "utf8")).toContain("The miller lies.");
    const logged = await openChatLog(campaigns(), campaign.dir, 2, "plan").load();
    expect(logged.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(logged.at(-1)?.content).toBe("Drafted session 2.");
  });

  test("a session used in the app meanwhile keeps what was said there, and the run says so", async () => {
    const campaign = await makeCampaign(["Arrival"]);
    const inApp = [{ role: "user" as const, content: "said in the app" }];
    const provider: ChatProvider = {
      async *streamChat() {
        await openChatLog(campaigns(), campaign.dir, 1, "plan").save(inApp);
        yield text("Here's a plan.");
      },
    };
    expect(await runPrint(print("Plan it", { campaign: campaign.name }), deps(provider))).toBe(0);
    expect(stdout).toBe("Here's a plan.\n");
    expect(stderr).toContain("Couldn't save the session's chat log: it was changed somewhere else");
    expect(await openChatLog(campaigns(), campaign.dir, 1, "plan").load()).toEqual(inApp);
  });

  test("a later run resumes the session's conversation", async () => {
    const campaign = await makeCampaign(["Arrival"]);
    await runPrint(print("First", { campaign: campaign.name }), deps(scriptedProvider([[text("One.")]])));
    const provider = scriptedProvider([[text("Two.")]]);
    await runPrint(print("Second", { campaign: campaign.name, session: 1 }), deps(provider));

    const sent = provider.received[0]!.filter((m) => m.role !== "system");
    expect(sent.map((m) => m.content)).toEqual(["First", "One.", "Second"]);
    expect(stdout).toBe("One.\nTwo.\n");
  });

  test("an unknown campaign exits 1 and names the ones there are", async () => {
    await makeCampaign(["Arrival"]);
    const provider = scriptedProvider([[text("never")]]);
    const code = await runPrint(print("hi", { campaign: "Nope" }), deps(provider));
    expect(code).toBe(1);
    expect(stderr).toContain('No campaign named "Nope"');
    expect(stderr).toContain("Curse of the Vale");
    expect(provider.received).toHaveLength(0);
  });

  test("a campaign without sessions, or without that session, exits 1", async () => {
    const campaign = await makeCampaign([]);
    expect(await runPrint(print("hi", { campaign: campaign.name }), deps(scriptedProvider([[]])))).toBe(1);
    expect(stderr).toContain("has no sessions yet");

    await createSession(campaigns(), campaign, "Arrival");
    stderr = "";
    expect(await runPrint(print("hi", { campaign: campaign.name, session: 4 }), deps(scriptedProvider([[]])))).toBe(1);
    expect(stderr).toContain("has no session 4. Sessions: 1.");
  });

  test("a failed run exits 2 and still logs the prompt and how far it got", async () => {
    const campaign = await makeCampaign(["Arrival"]);
    let calls = 0;
    const provider: ChatProvider = {
      async *streamChat() {
        calls++;
        if (calls === 1) {
          yield call("c1", "list_sessions", {});
          return;
        }
        yield text("half a rep");
        throw new Error("Chat request failed (500): upstream exploded");
      },
    };
    const code = await runPrint(print("Plan it", { campaign: campaign.name }), deps(provider));

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("upstream exploded");
    const logged = await openChatLog(campaigns(), campaign.dir, 1, "plan").load();
    expect(logged.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });
});

test("an agent that never stops calling tools exits 3", async () => {
  const provider = scriptedProvider([[call("c1", "list_oneshots", {})]]);
  const code = await runPrint(print("Loop", { output: "json" }), deps(provider));
  expect(code).toBe(3);
  const result = JSON.parse(stdout) as PrintResult;
  expect(result.status).toBe("limit");
  expect(result.answer).toBe("");
  expect(result.error).toContain("without finishing");
});

test("a slash command is refused before anything is sent", async () => {
  const provider = scriptedProvider([[text("never")]]);
  expect(await runPrint(print("/save"), deps(provider))).toBe(1);
  expect(await runPrint(print("/pdf now"), deps(provider))).toBe(1);
  expect(stderr).toContain("Slash commands");
  expect(provider.received).toHaveLength(0);
});

test("text that merely starts with a slash goes through, typed or piped", async () => {
  const provider = scriptedProvider([[text("ok")]]);
  expect(await runPrint(print("/r/DnD says hi"), deps(provider))).toBe(0);
  expect(await runPrint({ prompt: null, piped: "/save the date: notes", output: "text" }, deps(provider))).toBe(0);
  expect(provider.received[1]!.at(-1)?.content).toBe("/save the date: notes");
});

test("piped input lands below the prompt", async () => {
  const provider = scriptedProvider([[text("ok")]]);
  await runPrint({ prompt: "Summarize", piped: "The miller lies.\n", output: "text" }, deps(provider));
  expect(provider.received[0]!.at(-1)?.content).toBe("Summarize\n\nThe miller lies.");
});

test("no prompt at all is invalid, and json output still prints one object", async () => {
  expect(await runPrint({ prompt: null, piped: "  ", output: "json" }, deps(scriptedProvider([[]])))).toBe(1);
  const result = JSON.parse(stdout) as PrintResult;
  expect(result.status).toBe("invalid");
  expect(result.error).toContain("No prompt");
});

test("the agent is told nobody is there to answer, after everything else", async () => {
  const provider = scriptedProvider([[text("ok")]]);
  await runPrint(print("hi"), deps(provider));
  const system = provider.received[0]![0]!.content;
  expect(system.trimEnd().endsWith(UNATTENDED_RULES.trimEnd())).toBe(true);
  // The one-shot core's "explore together" section outweighed a note at the end, so it is swapped out.
  expect(system).not.toContain("Ask one focused question");
  expect(system).toContain("even a short seed, as a request for the finished plan");
  // The rest of the core is still there.
  expect(system).toContain("Making plans runnable:");
  expect(system).toContain("Saving plans:");
});

test("a campaign session gets the note too", async () => {
  const campaign = await makeCampaign(["Arrival"]);
  const provider = scriptedProvider([[text("ok")]]);
  await runPrint(print("hi", { campaign: campaign.name }), deps(provider));
  expect(provider.received[0]![0]!.content.trimEnd().endsWith(UNATTENDED_RULES.trimEnd())).toBe(true);
});

describe("readPiped", () => {
  const streamOf = (chunks: string[], delayMs = 0) =>
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const chunk of chunks) {
          if (delayMs) await Bun.sleep(delayMs);
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    });

  test("reads everything, however it is chunked", async () => {
    expect(await readPiped(streamOf(["a ", "b", "\u00e9"]), 50, () => {})).toBe("a b\u00e9");
    expect(await readPiped(streamOf([]), 50, () => {})).toBe("");
  });

  test("an open pipe nobody writes to is given up on, with a warning", async () => {
    let warning = "";
    const silent = new ReadableStream<Uint8Array>({ start() {} });
    expect(await readPiped(silent, 20, (text) => (warning += text))).toBe("");
    expect(warning).toContain("/dev/null");
  });

  test("without a prompt it waits as long as the pipe takes", async () => {
    expect(await readPiped(streamOf(["late"], 40), null, () => {})).toBe("late");
  });
});

describe("settings the user never chose", () => {
  test("a first run (no config until now) is refused before any request", async () => {
    const provider = scriptedProvider([[text("never")]]);
    expect(await runPrint(print("hi"), deps(provider, { configStatus: "created" }))).toBe(1);
    expect(stderr).toContain("isn't set up yet");
    expect(stderr).toContain("config.json");
    expect(provider.received).toHaveLength(0);
  });

  test("a key pasted into the config is refused before any request", async () => {
    const provider = scriptedProvider([[text("never")]]);
    expect(await runPrint(print("hi"), deps(provider, { keyProblem: "That isn't a variable's name." }))).toBe(1);
    expect(stderr).toBe("That isn't a variable's name.\n");
    expect(provider.received).toHaveLength(0);
  });

  test("a hand-edited base URL without a scheme is named, not reported as unreachable", async () => {
    settings.baseUrl = "openrouter.ai/api/v1";
    const provider = scriptedProvider([[text("never")]]);
    expect(await runPrint(print("hi"), deps(provider))).toBe(1);
    expect(stderr).toContain("http:// or https://");
    expect(stderr).toContain("baseUrl in ");
  });

  test("a hand-edited base URL holding a password or a key is refused without repeating it", async () => {
    for (const baseUrl of ["https://me:hunter2@proxy.example/v1", "me:hunter2@proxy.example/v1", "https://proxy.example/v1?key=hunter2", "sk-hunter2"]) {
      settings.baseUrl = baseUrl;
      stdout = stderr = "";
      expect(await runPrint(print("hi", { output: "json" }), deps(scriptedProvider([[text("never")]])))).toBe(1);
      expect(stdout).toContain("The base URL");
      expect(stdout + stderr).not.toContain("hunter2");
    }
  });
});

test("an unset key variable exits 1 without a request", async () => {
  settings.apiKeyEnv = "SCRIBE_TEST_UNSET_KEY_VAR";
  expect(await runPrint(print("hi", { output: "json" }), deps())).toBe(1);
  const result = JSON.parse(stdout) as PrintResult;
  expect(result.status).toBe("invalid");
  expect(result.error).toContain("SCRIBE_TEST_UNSET_KEY_VAR");
  expect(result.error).toContain("run again");
});

describe("scribe -p as a process", () => {
  /** A tool call the fake server streams instead of text. */
  interface FakeToolCall {
    id: string;
    name: string;
    args: unknown;
  }

  /**
   * A fake OpenAI-compatible server that streams each reply in turn as SSE (the last one repeats) and
   * records the request bodies. A reply is text, or a tool call.
   */
  function fakeServer(...replies: (string | FakeToolCall)[]) {
    const bodies: { messages: ChatMessage[]; model: string }[] = [];
    const event = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
        bodies.push((await req.json()) as (typeof bodies)[number]);
        const reply = replies[Math.min(bodies.length - 1, replies.length - 1)]!;
        const chunks =
          typeof reply === "string"
            ? reply.split(/(?<= )/).map((content) => event({ content }))
            : [
                event({
                  tool_calls: [
                    {
                      index: 0,
                      id: reply.id,
                      type: "function",
                      function: { name: reply.name, arguments: JSON.stringify(reply.args) },
                    },
                  ],
                }),
              ];
        return new Response([...chunks, "data: [DONE]\n\n"].join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    return { server, bodies };
  }

  async function writeConfig(baseUrl: string, extra: Record<string, unknown> = {}): Promise<string> {
    const configDir = join(dir, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.json"),
      JSON.stringify({ ...settings, baseUrl, model: "fake-model", ...extra }),
    );
    return configDir;
  }

  async function scribe(args: string[], configDir: string, stdin?: string) {
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "index.ts"), ...args], {
      env: { ...process.env, SCRIBE_CONFIG_DIR: configDir, SCRIBE_DEBUG: "" },
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out, err, code };
  }

  test("a key pasted into the config reaches neither the output nor the debug log", async () => {
    const { server, bodies } = fakeServer("never");
    try {
      // The second is no known key's shape, so only its not being set gives it away.
      for (const apiKeyEnv of ["sk-test-0123456789abcdef", "zq0123456789"]) {
        const configDir = await writeConfig(`http://localhost:${server.port}/v1`, { apiKeyEnv, namesApiKeyEnv: "nm0123456789" });
        const { out, err, code } = await scribe(["--debug", "-p", "hi", "--output", "json"], configDir);
        expect(code).toBe(1);
        const [logName] = await readdir(join(configDir, "logs"));
        const log = await readFile(join(configDir, "logs", logName!), "utf8");
        expect(log).toContain('"event":"app.start"');
        expect(log).not.toContain("0123456789");
        if (apiKeyEnv.startsWith("sk-")) expect(out + err).not.toContain("0123456789");
      }
      expect(bodies).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });

  test("streams a reply from a real HTTP provider, with piped input below the prompt", async () => {
    const { server, bodies } = fakeServer("A haunted mill, three rooms deep.");
    try {
      const configDir = await writeConfig(`http://localhost:${server.port}/v1`);
      const { out, err, code } = await scribe(["-p", "Draft from these notes"], configDir, "The miller lies.\n");

      expect(err).toBe("");
      expect(code).toBe(0);
      expect(out).toBe("A haunted mill, three rooms deep.\n");
      expect(bodies[0]?.model).toBe("fake-model");
      expect(bodies[0]?.messages.at(-1)).toEqual({
        role: "user",
        content: "Draft from these notes\n\nThe miller lies.",
      });
    } finally {
      server.stop(true);
    }
  });

  test("writes a session's notes to disk through a real HTTP provider", async () => {
    const campaign = await makeCampaign(["Arrival", "The Mill"]);
    const { server, bodies } = fakeServer(
      { id: "c1", name: "update_session_notes", args: { number: 2, content: "## Plan\n\nThe miller lies." } },
      "Drafted session 2.",
    );
    try {
      const configDir = await writeConfig(`http://localhost:${server.port}/v1`);
      const { out, err, code } = await scribe(
        ["-p", "Plan the mill", "--campaign", "curse of the vale"],
        configDir,
      );

      expect(err).toBe("");
      expect(code).toBe(0);
      expect(out).toBe("Drafted session 2.\n");
      expect(bodies).toHaveLength(2);
      expect(bodies[1]?.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1" });
      const session = (await listSessions(campaigns(), campaign)).find((s) => s.number === 2)!;
      expect(await readFile(join(settings.campaignsDir, session.path), "utf8")).toContain("The miller lies.");
      const logged = await openChatLog(campaigns(), campaign.dir, 2, "plan").load();
      expect(logged.at(-1)?.content).toBe("Drafted session 2.");
    } finally {
      server.stop(true);
    }
  });

  test("a usage problem exits 1 with JSON on stdout", async () => {
    const { server, bodies } = fakeServer("never");
    try {
      const configDir = await writeConfig(`http://localhost:${server.port}/v1`);
      const { out, code } = await scribe(["-p", "hi", "--campaign", "Nope", "--output=json"], configDir);
      expect(code).toBe(1);
      expect((JSON.parse(out) as PrintResult).status).toBe("invalid");
      expect(bodies).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  });

  test("a corrupt config stops the run before any request, and is left alone", async () => {
    const { server, bodies } = fakeServer("never");
    try {
      const configDir = await writeConfig(`http://localhost:${server.port}/v1`);
      await writeFile(join(configDir, "config.json"), '{ "model": "mine", ');
      const { err, code } = await scribe(["-p", "hi"], configDir);
      expect(code).toBe(1);
      expect(err).toContain("isn't valid JSON");
      expect(bodies).toHaveLength(0);
      expect(await Bun.file(join(configDir, "config.json")).text()).toBe('{ "model": "mine", ');
    } finally {
      server.stop(true);
    }
  });

  test("without a prompt or piped input it says so", async () => {
    const configDir = await writeConfig("http://localhost:1/v1");
    const { err, code } = await scribe(["-p"], configDir);
    expect(code).toBe(1);
    expect(err).toContain("No prompt");
  });

});
