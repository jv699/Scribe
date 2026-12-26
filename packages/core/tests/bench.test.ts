import { beforeEach, describe, expect, test } from "bun:test";

import { minimumCost, startBench, type BenchModel, type BenchRun } from "../src/bench/run.ts";
import { ProviderHttpError } from "../src/provider/openai.ts";
import type { ChatEvent, ChatMessage, ChatProvider } from "../src/provider/types.ts";
import { createBenchRunFolder, writeBenchResult } from "../src/store/bench.ts";
import { parseFrontmatter } from "../src/store/frontmatter.ts";
import { makeMemoryWorkspace, type MemoryFs, type MemoryWorkspace } from "./helpers/memory-fs.ts";
import { namesIn, textOf } from "./helpers/store-contract.ts";

let workspace: MemoryWorkspace;
/** The bench store results are saved in. */
let results: MemoryFs;

beforeEach(() => {
  workspace = makeMemoryWorkspace();
  results = workspace.bench;
});

let nextId = 1;
function model(name: string, extra: Partial<BenchModel> = {}): BenchModel {
  return { id: nextId++, baseUrl: "http://localhost:1/v1", apiKeyEnv: "", model: name, check: "ready", ...extra };
}

const text = (delta: string): ChatEvent => ({ type: "text", delta });

/** Replies with `reply` after `delayMs`, recording the systems prompts it saw. */
function replying(reply: string, delayMs = 0, seen?: string[]): ChatProvider {
  return {
    async *streamChat(messages: ChatMessage[], options) {
      seen?.push(messages[0]?.content ?? "");
      if (delayMs > 0) await Bun.sleep(delayMs);
      options?.signal?.throwIfAborted();
      yield { type: "usage", usage: { promptTokens: 1000, completionTokens: 100, totalTokens: 1100 } };
      yield text(reply);
    },
  };
}

/** Never answers until aborted. */
const hanging: ChatProvider = {
  async *streamChat(_messages, options) {
    await new Promise<void>((_, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal!.reason));
    });
    yield text("unreachable");
  },
};

function waitFor(run: BenchRun, predicate: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (predicate()) return resolve();
    const stop = run.subscribe(() => {
      if (predicate()) {
        stop();
        resolve();
      }
    });
  });
}

describe("bench store", () => {
  test("a run folder holds the prompt, and the same model twice gets two files", async () => {
    const folder = await createBenchRunFolder(results, "Plan a heist on a sky-barge!", 2);
    expect(folder).toContain("plan-a-heist-on-a-sky-barge");
    const second = await createBenchRunFolder(results, "Plan a heist on a sky-barge!", 2);
    expect(second).not.toBe(folder);

    const prompt = parseFrontmatter(await textOf(results, `${folder}/prompt.md`));
    expect(prompt.data["models"]).toBe("2");
    expect(prompt.body.trim()).toBe("Plan a heist on a sky-barge!");

    const result = {
      model: "openai/gpt-4o",
      baseUrl: "https://openrouter.ai/api/v1",
      status: "done",
      durationMs: 1234.4,
      promptTokens: 10,
      completionTokens: 5,
      cost: 0.0012,
      toolCalls: 2,
      body: "# The Sky-Barge Job",
    };
    const first = await writeBenchResult(results, folder, result);
    const again = await writeBenchResult(results, folder, result);
    expect(first).not.toBe(again);
    const parsed = parseFrontmatter(await textOf(results, first));
    expect(parsed.data).toMatchObject({ model: "openai/gpt-4o", status: "done", durationMs: "1234", cost: "0.001200" });
    expect(parsed.body.trim()).toBe("# The Sky-Barge Job");
  });

  test("a model named 'prompt' can't overwrite the run's prompt file", async () => {
    const folder = await createBenchRunFolder(results, "x", 1);
    const path = await writeBenchResult(results, folder, {
      model: "prompt",
      baseUrl: "",
      status: "done",
      durationMs: 0,
      promptTokens: 0,
      completionTokens: 0,
      toolCalls: 0,
      body: "answer",
    });
    expect(path).not.toBe(`${folder}/prompt.md`);
    expect(await textOf(results, `${folder}/prompt.md`)).toContain("x");
  });
});

describe("bench runs", () => {
  test("every model runs in parallel on the same system prompt and writes its result", async () => {
    const seen: string[] = [];
    const providers = new Map<string, ChatProvider>([
      ["a", replying("Answer A", 40, seen)],
      ["b", replying("Answer B", 40, seen)],
    ]);
    const started = Date.now();
    const bench = startBench({ workspace,
      prompt: "Plan a one-shot",
      models: [model("a", { info: { id: "a", pricing: { promptPerToken: 0.000001, completionPerToken: 0.000002 } } }), model("b")],
      createProvider: (m) => providers.get(m.model)!,
    });
    expect(bench.runs.map((run) => run.status)).toEqual(["queued", "queued"]);
    await bench.done;

    // Sequential runs would take at least 80 ms.
    expect(Date.now() - started).toBeLessThan(80 + 200);
    expect(bench.runs.map((run) => run.status)).toEqual(["done", "done"]);
    expect(bench.runs.map((run) => run.answer)).toEqual(["Answer A", "Answer B"]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]!);
    expect(seen[0]).toContain("Do not ask the user anything.");

    expect(bench.runs[0]!.cost).toBeCloseTo(1000 * 0.000001 + 100 * 0.000002);
    expect(bench.runs[1]!.cost).toBeUndefined();

    const folder = bench.folder()!;
    const files = await namesIn(results, folder);
    expect(files).toEqual(["a.md", "b.md", "prompt.md"]);
    expect(await textOf(results, `${folder}/a.md`)).toContain("Answer A");
  });

  test("a cut-off answer has its own status, and is saved as far as it goes", async () => {
    const provider: ChatProvider = {
      async *streamChat() {
        yield { type: "text", delta: "Act one: the" };
        yield { type: "finish", reason: "length" };
      },
    };
    const bench = startBench({ workspace, prompt: "hi", models: [model("a")], createProvider: () => provider });
    await bench.done;
    expect(bench.runs[0]).toMatchObject({ status: "cut-off", answer: "Act one: the", error: null });
    const saved = await textOf(results, `${bench.folder()}/a.md`);
    expect(saved).toContain("status: cut-off");
    expect(saved).toContain("Act one: the");
  });

  test("the reply shows only after the Thought row it followed", async () => {
    const bench = startBench({ workspace, prompt: "hi", models: [model("a")], createProvider: () => replying("Hello") });
    await bench.done;
    const kinds = bench.runs[0]!.rows().map((entry) =>
      entry.kind === "activity" ? `activity:${entry.activity.past}` : `${entry.kind}:${"message" in entry ? entry.message.role : ""}`,
    );
    expect(kinds).toEqual(["message:user", "activity:Thought", "message:assistant"]);
    const thought = bench.runs[0]!.rows()[1];
    expect(thought?.kind === "activity" && thought.activity.endedAt !== undefined).toBe(true);
  });

  test("reasoning grows on the Thought row it streamed under, and stays on the reply's message", async () => {
    const provider: ChatProvider = {
      async *streamChat() {
        yield { type: "reasoning", delta: "Sky, " };
        yield { type: "reasoning", delta: "barge." };
        yield text("Hello");
      },
    };
    const bench = startBench({ workspace, prompt: "hi", models: [model("a")], createProvider: () => provider });
    await bench.done;
    const run = bench.runs[0]!;
    const thoughts = run.rows().flatMap((entry) => (entry.kind === "activity" ? [entry.activity] : []));
    expect(thoughts.map((activity) => [activity.past, activity.reasoning])).toEqual([["Thought", "Sky, barge."]]);
    expect(run.messages.at(-1)).toMatchObject({ role: "assistant", content: "Hello", reasoning: "Sky, barge." });
  });

  test("reasoning in the middle of a reply gets its own row, closed when the reply resumes", async () => {
    const provider: ChatProvider = {
      async *streamChat() {
        yield { type: "reasoning", delta: "Plan it." };
        yield text("Part one. ");
        yield { type: "reasoning", delta: "Now the ending." };
        yield text("Part two.");
      },
    };
    const bench = startBench({ workspace, prompt: "hi", models: [model("a")], createProvider: () => provider });
    const run = bench.runs[0]!;
    // Whenever the run says it's writing, no thinking row may still be open.
    let openWhileWriting = false;
    run.subscribe(() => {
      const last = run.rows().findLast((entry) => entry.kind === "activity");
      if (run.status === "writing" && last?.kind === "activity" && last.activity.endedAt === undefined) openWhileWriting = true;
    });
    await bench.done;
    expect(openWhileWriting).toBe(false);
    const reasoning = run.rows().flatMap((entry) => (entry.kind === "activity" ? [entry.activity.reasoning] : []));
    expect(reasoning).toEqual(["Plan it.", "Now the ending."]);
    expect(run.answer).toBe("Part one. Part two.");
  });

  test("a tool call being written says so, with the status to match, and leaves no row behind", async () => {
    let turn = 0;
    const provider: ChatProvider = {
      async *streamChat() {
        if (turn++ === 0) yield { type: "tool_call", toolCall: { index: 0, id: "c1", name: "list_sources", arguments: "{}" } };
        else yield text("Done.");
      },
    };
    const bench = startBench({ workspace, prompt: "hi", models: [model("a")], createProvider: () => provider });
    const run = bench.runs[0]!;
    const seen = new Set<string>();
    run.subscribe(() => {
      const last = run.rows().at(-1);
      if (last?.kind === "activity" && last.activity.transient) seen.add(`${last.activity.present}: ${run.status}`);
    });
    await bench.done;
    expect([...seen]).toEqual(["Writing: writing"]);
    expect(run.rows().some((row) => row.kind === "activity" && row.activity.transient)).toBe(false);
  });

  test("tool calls record activity rows with the tool's labels", async () => {
    let turn = 0;
    const provider: ChatProvider = {
      async *streamChat() {
        if (turn++ === 0) {
          yield { type: "tool_call", toolCall: { index: 0, id: "c1", name: "list_sources", arguments: "{}" } };
          return;
        }
        yield text("Done.");
      },
    };
    const bench = startBench({ workspace, prompt: "hi", models: [model("a")], createProvider: () => provider });
    await bench.done;
    const run = bench.runs[0]!;
    expect(run.status).toBe("done");
    expect(run.toolCalls).toBe(1);
    const pasts = run.rows().flatMap((entry) => (entry.kind === "activity" ? [entry.activity.past] : []));
    expect(pasts).toEqual(["Thought", expect.not.stringMatching(/^list_sources$/), "Thought"]);
  });

  test("cancelling one run leaves the others running", async () => {
    const bench = startBench({ workspace,
      prompt: "hi",
      models: [model("slow"), model("fast")],
      createProvider: (m) => (m.model === "slow" ? hanging : replying("Fast", 20)),
    });
    const slow = bench.runs[0]!;
    await waitFor(slow, () => slow.status === "thinking");
    slow.cancel();
    await bench.done;
    expect(slow.status).toBe("cancelled");
    expect(bench.runs[1]!.status).toBe("done");
    expect(await textOf(results, `${bench.folder()!}/slow.md`)).toContain("status: cancelled");
  });

  test("cancelling before anything starts settles every run without a request", async () => {
    let requests = 0;
    const bench = startBench({ workspace,
      prompt: "hi",
      models: [model("a"), model("b")],
      createProvider: () => {
        requests++;
        return replying("x");
      },
    });
    bench.cancelAll();
    await bench.done;
    expect(bench.runs.map((run) => run.status)).toEqual(["cancelled", "cancelled"]);
    expect(requests).toBe(0);
  });

  test("a model whose provider can't be created fails alone; the rest still run", async () => {
    const bench = startBench({ workspace,
      prompt: "hi",
      models: [model("broken"), model("fine")],
      createProvider: (m) => {
        if (m.model === "broken") throw new Error("no such provider");
        return replying("Fine");
      },
    });
    await bench.done;
    const [broken, fine] = bench.runs;
    expect(broken!.status).toBe("failed");
    expect(broken!.error).toBe("Couldn't start: no such provider");
    expect(broken!.rows().at(-1)).toEqual({ kind: "notice", text: "Couldn't start: no such provider", tone: "danger" });
    expect(fine!.status).toBe("done");
  });

  test("a prebuilt system prompt is used as given", async () => {
    const seen: string[] = [];
    const bench = startBench({ workspace,
      prompt: "hi",
      systemPrompt: "PREBUILT",
      models: [model("a")],
      createProvider: () => replying("ok", 0, seen),
    });
    await bench.done;
    expect(seen).toEqual(["PREBUILT"]);
  });

  test("a run past its timeout is stopped and marked timed out", async () => {
    const bench = startBench({ workspace, prompt: "hi", models: [model("a")], createProvider: () => hanging, timeoutMs: 30 });
    await bench.done;
    expect(bench.runs[0]!.status).toBe("timed-out");
    expect(bench.runs[0]!.error).toContain("Stopped after");
  });

  test("a 429 shows as rate limited, other failures as failed", async () => {
    const failing = (error: Error): ChatProvider => ({
      async *streamChat() {
        throw error;
      },
    });
    const bench = startBench({ workspace,
      prompt: "hi",
      models: [model("limited"), model("broken")],
      createProvider: (m) =>
        failing(m.model === "limited" ? new ProviderHttpError("Chat request failed (429): slow down", 429) : new Error("boom")),
    });
    await bench.done;
    expect(bench.runs.map((run) => run.status)).toEqual(["rate-limited", "failed"]);
    expect(bench.runs[1]!.rows().at(-1)).toEqual({ kind: "notice", text: "boom", tone: "danger" });
  });

  test("the minimum cost is the first request's input at the prompt price", () => {
    expect(minimumCost(model("a", { info: { id: "a", pricing: { promptPerToken: 0.000002 } } }), 4000)).toBeCloseTo(0.002);
    expect(minimumCost(model("b"), 4000)).toBeUndefined();
  });
});
