/**
 * A scripted stand-in for a model, for the relay (`model-relay.ts`): the same
 * request always gets the same reply, at no cost. It keeps no state; what to do
 * comes from the last user message, and a tool's result is answered in the next
 * turn. The words it knows are in `SCRIPT`.
 */
import { MAP_REQUEST, SAVE_REQUEST } from "@scribe/core/commands.ts";

export const FAKE_MODEL = "fake/scribe";

/** What to type to get what, for whoever is testing. */
export const SCRIPT = [
  ["/save, then /save again", "saves a plan, then updates it"],
  ["/map", "draws the saved plan's map"],
  ["plan session 2", "writes that session's notes"],
  ["search grapple", "searches the source books for the word"],
  ["ask", "asks a question with options"],
  ["long", "a slow reply of about 20 seconds, to stop, queue behind, or leave"],
  ["fail 429 (or any 4xx/5xx)", "refuses the request with that status"],
  ["fail midway", "starts a reply, then reports an error"],
  ["anything else", "a short reply that uses every kind of markdown"],
] as const;

export interface WireMessage {
  role: string;
  content?: string | null;
}

export interface FakeRequest {
  messages: WireMessage[];
  tools?: { function?: { name?: string } }[];
}

export type FakeReply =
  | { kind: "text"; text: string; delayMs?: number; failAfter?: boolean }
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "refuse"; status: number };

export const FAKE_PLAN = `# The Empty Cup

A short one-shot from the fake model.

## Hook

**Ossa** the innkeeper offers *40 gold* to whoever finds the missing cup.

## Locations

1. **Cellar** - damp, with a loose stone.
2. **Tunnel** - narrow; one goblin on watch.
3. **Shrine** - the cup sits on the altar.

## Map

\`\`\`
[1 Cellar]--[2 Tunnel]
                |
            [3 Shrine]
\`\`\`
`;

export const FAKE_MAP = {
  title: "The Empty Cup",
  locations: [
    { id: 1, name: "Cellar", column: 1, row: 1, size: "medium" },
    { id: 2, name: "Tunnel", column: 2, row: 1, size: "small" },
    { id: 3, name: "Shrine", column: 2, row: 2, size: "large" },
  ],
  connections: [
    { from: 1, to: 2, type: "secret" },
    { from: 2, to: 3, type: "door" },
  ],
};

export const FAKE_MARKDOWN = `## A fake reply

Some **bold**, some *italic*, and some \`code\`.

- a list item
- another, with a [link](https://example.com)

| Name | Role |
| --- | --- |
| Ossa | Innkeeper |

> A quote with an accent: café.

\`\`\`
a code block
\`\`\`
`;

export function fakeReply({ messages, tools = [] }: FakeRequest): FakeReply {
  const last = messages.at(-1);
  if (last?.role === "tool") return { kind: "text", text: `The tool answered:\n\n> ${(last.content ?? "").trim().replaceAll("\n", "\n> ")}` };

  const said = (last?.content ?? "").trim();
  const offered = new Set(tools.map((tool) => tool.function?.name));
  const call = (name: string, args: Record<string, unknown>): FakeReply =>
    offered.has(name) ? { kind: "tool", name, args } : { kind: "text", text: `(fake model: this chat doesn't offer ${name})` };

  if (said === SAVE_REQUEST) return call("save_session", { title: "The Empty Cup", content: FAKE_PLAN, system: "Shadowdark" });
  if (/^save the latest version/i.test(said)) return call("update_oneshot", { content: `${FAKE_PLAN}\n## Changes\n\nSaved again.\n` });
  if (said === MAP_REQUEST) return call("draw_map", FAKE_MAP);

  const session = /^plan session (\d+)/i.exec(said);
  if (session) return call("update_session_notes", { number: Number(session[1]), content: FAKE_PLAN });
  const search = /^search (.+)/i.exec(said);
  if (search) return call("search_sources", { query: search[1] });
  if (/^ask\b/i.test(said)) {
    return call("ask_user", {
      question: "Where should the session open?",
      header: "Opening",
      options: [{ label: "The inn", description: "Quiet, then trouble" }, { label: "The shrine" }],
    });
  }

  const fail = /^fail ([45]\d\d)\b/i.exec(said);
  if (fail) return { kind: "refuse", status: Number(fail[1]) };
  if (/^fail midway/i.test(said)) return { kind: "text", text: "This reply stops half", failAfter: true };
  if (/^long\b/i.test(said)) {
    const lines = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long, slow reply.`);
    return { kind: "text", text: lines.join("\n\n"), delayMs: 70 };
  }
  return { kind: "text", text: FAKE_MARKDOWN };
}

/** The reply as an OpenAI-style response, streamed a word at a time. */
export function fakeResponse(request: FakeRequest): Response {
  const reply = fakeReply(request);
  if (reply.kind === "refuse") {
    return Response.json({ error: { message: `Fake refusal with status ${reply.status}.` } }, { status: reply.status });
  }

  const deltas: unknown[] = [{ reasoning: "**Following the script**\n\nThis is fake reasoning." }];
  if (reply.kind === "text") for (const content of reply.text.split(/(?<=\s)(?=\S)/)) deltas.push({ content });
  else {
    const [args, id] = [JSON.stringify(reply.args), `fake_${request.messages.length}`];
    const half = Math.floor(args.length / 2);
    // In two pieces, as real providers send arguments.
    deltas.push({ tool_calls: [{ index: 0, id, type: "function", function: { name: reply.name, arguments: args.slice(0, half) } }] });
    deltas.push({ tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] });
  }
  const events: unknown[] = deltas.map((delta) => ({ choices: [{ delta }] }));
  events.push(
    reply.kind === "text" && reply.failAfter
      ? { error: { code: 502, message: "Fake failure in the middle of a reply." } }
      : { choices: [], usage: { prompt_tokens: 100, completion_tokens: deltas.length, total_tokens: 100 + deltas.length } },
  );

  const delayMs = reply.kind === "text" ? (reply.delayMs ?? 5) : 5;
  const encoder = new TextEncoder();
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (next === events.length) {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
        return;
      }
      if (next > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[next++])}\n\n`));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
