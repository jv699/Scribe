<h1 align="center">
  <img src="docs/logo.gif" alt="Scribe" width="800">
</h1>

Scribe is a bring-your-own-model TTRPG campaign builder and organizer for the
terminal, for any system. You plan a session by chatting with an LLM agent, run
it at the table from the markdown notes it writes, then record what happened so
the agent can plan the next one.

Everything it writes is a plain markdown file in a folder you own. There is no
database and no account. An early [browser version](#the-web-app) is live at
[scribe.josh.rodeo](https://scribe.josh.rodeo).

## Install

Download the archive for your platform from the
[latest release](https://github.com/jv699/Scribe/releases/latest), unpack it,
and put `scribe` somewhere on your `PATH`.

| Platform              | File                         |
| --------------------- | ---------------------------- |
| macOS (Apple Silicon) | `scribe-darwin-arm64.tar.gz` |
| macOS (Intel)         | `scribe-darwin-x64.tar.gz`   |
| Linux (x64)           | `scribe-linux-x64.tar.gz`    |
| Linux (arm64)         | `scribe-linux-arm64.tar.gz`  |
| Windows (x64)         | `scribe-windows-x64.zip`     |

The binaries aren't signed with a developer certificate, so macOS refuses to
open a downloaded one until you clear its quarantine flag:

```bash
xattr -d com.apple.quarantine ./scribe
```

Each release includes a `SHA256SUMS` file to verify a download. Only the macOS
Apple Silicon build is tested by hand; please open an issue if another one
misbehaves.

### From source

Requires [Bun](https://bun.sh) 1.4.4 or later.

```bash
git clone https://github.com/jv699/Scribe.git
cd Scribe
bun install
bun start
```

## Quick start

### 1. Point Scribe at a model

Scribe talks to any OpenAI-compatible chat API. Open **Settings** and fill in
the base URL, the *name* of the environment variable that holds your API key,
and the model. Scribe never stores the key itself, so export it in the shell you
launch Scribe from:

```bash
export OPENAI_API_KEY=sk-...
scribe
```

| Provider   | Base URL                       | Example model       | API key env var      |
| ---------- | ------------------------------ | ------------------- | -------------------- |
| OpenAI     | `https://api.openai.com/v1`    | `gpt-4o-mini`       | `OPENAI_API_KEY`     |
| OpenRouter | `https://openrouter.ai/api/v1` | any model it lists  | `OPENROUTER_API_KEY` |
| Ollama     | `http://localhost:11434/v1`    | a model you pulled  | leave blank          |
| LM Studio  | `http://localhost:1234/v1`     | the loaded model    | leave blank          |

### 2. Run a campaign

1. **Campaigns → Create Campaign.** Give it a name and a system.
2. **+ New Session**, then chat with the agent to plan it. It drafts the
   session's notes into a markdown file in the campaign's folder.
3. Run the session from that file: open it in any editor, print it, or put it
   on a tablet.
4. Write what happened in **Story So Far**, at the bottom of the campaign's
   sidebar. The agent reads it when you plan the next session.

In the chat, type `/` for commands and `@` to mention a session or source.

## More you can do

- **Plan a one-shot.** The **Drafting Table** plans a standalone session with no
  campaign behind it. `/save` keeps the plan, `/map` draws an ASCII map of it,
  and `/pdf` makes a printable PDF of both.
- **Use your rulebooks.** Put PDFs in `~/Scribe/Sources/<System>/`, where the
  folder name matches the campaign's **System** field. The agent can search them
  and cite pages. Scanned, image-only PDFs won't work: there is no OCR.
- **Get better names.** Fantasy names (elvish, dwarvish, orcish, …) are
  generated offline. For real and historical cultures, export a free
  [Behind the Name](https://www.behindthename.com/api/) key as
  `BEHINDTHENAME_API_KEY`.
- **Compare models.** **ScribeBench** runs one prompt on several models at once
  and saves their answers, with the time and tokens each took.
- **Skip the UI.** `scribe -p "<prompt>"` prints one answer and exits.
  `scribe --help` lists all the options.

## Where your data lives

```
~/Scribe/
  Curse of Strahd/
    campaign.md               # name, system, background, the story so far
    sessions/
      001-death-house.md      # one file of notes per session
      002-village-of-barovia.md
    .scribe/                  # conversation logs, hidden
  One-Shots/                  # saved Drafting Table plans
  Sources/
    Shadowdark/
      Shadowdark Core Rules.pdf
      extracted/              # the text Scribe read from your PDFs
  Bench/                      # ScribeBench results
```

Settings can move the campaigns folder and the other three (one-shots, sources
and bench). The settings themselves are in `~/.config/scribe/config.json`; set
`SCRIBE_CONFIG_DIR` to keep them somewhere else.

## The web app

[scribe.josh.rodeo](https://scribe.josh.rodeo) has the same campaigns, planning
chats, Drafting Table and rulebook search, but not ScribeBench or Behind the
Name. There is still no Scribe server:

- **Your files** live in a private space in your own
  [AT Protocol](https://atproto.com) account, such as a Bluesky account. Private
  spaces are a beta feature, and your account's host can read what is in one.
- **Your model** is called straight from your browser. Your API key stays in the
  tab's memory only, so a reload means connecting again.
- **Your data**, a page in the app, downloads everything as a zip, empties the
  trash, or deletes all of it. To carry on in the terminal app, put the zip's
  `Scribe` folder in your home folder; if you already have one, move what is
  inside it across instead of replacing it.

## Troubleshooting

`scribe --debug` logs model requests, tool calls and errors to
`~/.config/scribe/logs/`, and keeps a week of them. The log never contains API
keys or your campaign text, so it is safe to attach to a bug report.
`--debug=verbose` adds tool arguments, results and full error messages, which
**do** include pieces of your campaign.

Known limitations:

- This is a 0.x release: the on-disk layout and config format may change
  between versions. See [CHANGELOG.md](CHANGELOG.md).
- A long campaign's summary isn't compressed yet, so it can outgrow a small
  model's context window.
- Session files you add or remove yourself show up only when you open the
  campaign again.
- Maps are available at the Drafting Table only, not in campaign sessions.

## Contributing

```bash
bun test           # run the tests
bun run typecheck  # type-check
bun run build      # standalone binary in dist/
bun run web        # the web app, on http://127.0.0.1:8101
```

The web app's development server logs to `packages/web/logs/web.log`, with the
same rules as `--debug` and the same `--debug=verbose`.

- [CLAUDE.md](CLAUDE.md): the map of the codebase, and how releases are cut.
  Each package has its own ([core](packages/core/CLAUDE.md),
  [tui](packages/tui/CLAUDE.md), [web](packages/web/CLAUDE.md)).
- [PLAN.md](PLAN.md) and [PLAN-WEB.md](PLAN-WEB.md): design and roadmap, for
  Scribe and its web app.
- [docs/DEPLOYING-WEB.md](docs/DEPLOYING-WEB.md): hosting the web app on
  Cloudflare.

## License

[AGPL-3.0](LICENSE). If you host a modified version for other people, offer them
its source code: in the web app, point the "Source code" link
([SourceLink.tsx](packages/web/src/ui/SourceLink.tsx)) at yours. Versions up to
0.2.0 were released under the GPL-3.0.
