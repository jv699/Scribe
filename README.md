<p align="center">
  <img src="packages/tui/src/scribe-logo.gif" alt="The Scribe logo dissolving into view" width="800">
</p>

# Scribe

A bring-your-own-model TTRPG campaign builder and organizer for the terminal.
You create campaigns for any system, plan sessions with an LLM agent in a chat,
and run them at the table from the markdown notes it writes. Afterwards you add
what happened to the campaign's running summary, the agent's memory for
planning the next session.

The core loop:

```
plan → play from the notes (offline, at the table) → record what happened → plan next
```

Everything Scribe writes is a plain markdown file in a folder you own. There is
no database and no account. (An early [browser version](#the-web-app) keeps the
same files in your own AT Protocol account.)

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

```bash
tar -xzf scribe-darwin-arm64.tar.gz
./scribe
```

The binaries are not signed with a developer certificate or notarized. On
macOS, a downloaded binary is quarantined and Gatekeeper will refuse to open it
until you clear the flag:

```bash
xattr -d com.apple.quarantine ./scribe
```

Each release includes a `SHA256SUMS` file if you want to verify a download.
The macOS Apple Silicon build is the one tested by hand; the others are built
and published but have had less use — please open an issue if one misbehaves.

Scribe is an interactive app and needs a real terminal, except in print mode:
`scribe -p "<prompt>"` sends one prompt to the agent, prints the answer, and
exits. `scribe --help` lists all the options.

### From source

Requires [Bun](https://bun.sh) v1.3+.

```bash
git clone https://github.com/jv699/Scribe.git
cd Scribe
bun install
bun start
```

## Quick start

### 1. Point Scribe at a model

Scribe talks to any OpenAI-compatible chat API. Open **Settings** from the main
menu and fill in the base URL, the model, and the *name* of the environment
variable that holds your API key. Scribe never stores the key itself — it reads
that variable each time it makes a request, so export it in the shell you
launch Scribe from.

| Provider   | Base URL                       | Example model       | API key env var      |
| ---------- | ------------------------------ | ------------------- | -------------------- |
| OpenAI     | `https://api.openai.com/v1`    | `gpt-4o-mini`       | `OPENAI_API_KEY`     |
| OpenRouter | `https://openrouter.ai/api/v1` | any model it lists  | `OPENROUTER_API_KEY` |
| Ollama     | `http://localhost:11434/v1`    | a model you pulled  | leave blank          |
| LM Studio  | `http://localhost:1234/v1`     | the loaded model    | leave blank          |

The model field lists what your provider offers once the base URL and key are
set. The env var name is yours to choose; the ones above are just conventions.

```bash
export OPENAI_API_KEY=sk-...
scribe
```

**Optional: real-world names.** Scribe gives the agent a name generator so
plans don't keep reusing the same handful of names. Fantasy styles (elvish,
dwarvish, orcish, …) are generated offline. For real and historical cultures
(Welsh, Japanese, Ancient Roman, Norse mythology, …), get a free key from
[Behind the Name](https://www.behindthename.com/api/) and export it as
`BEHINDTHENAME_API_KEY`, or name a different variable under **Names key env
var** in Settings. Without a key, cultures close to an offline style (Irish,
Icelandic, Italian, …) are generated in that style instead.

### 2. Run a campaign

1. **Campaigns → create a campaign.** Give it a name and a system.
2. **+ New Session**, then chat with the agent to plan it. The agent drafts
   the session notes into a markdown file in the campaign folder.
3. Run the session at the table from that file — open it in any editor, print
   it, or put it on a tablet.
4. Come back and write what happened in **Story So Far**, at the bottom of the
   campaign's sidebar. The agent reads it when you plan the next session. (It
   doesn't write there itself yet: reporting a session to the agent is being
   redesigned.)

In the chat, type `/` for commands and `@` to mention a session or source.

### One-shots

The **Drafting Table** plans a standalone session with no campaign behind it.
`/save` saves the plan to your one-shots folder, `/map` draws a full-page ASCII
map of it, and `/pdf` makes a printable PDF of both. Saved drafts can be
reopened and continued.

## Rulebooks as sources

Put PDFs in `~/Scribe/Sources/<System>/`, one folder per system, where the
folder name matches the campaign's **System** field. Scribe extracts the text
on launch and the agent can search and cite pages while planning.

Extraction reads the PDF's text layer only. A scanned, image-only PDF indexes
as empty; there is no OCR.

## Where your data lives

```
~/Scribe/
  Curse of Strahd/
    campaign.md          # frontmatter: name, system, created, nextSession
                          # body: ## Background … ## The Story So Far
    sessions/
      001-death-house.md # frontmatter: number, title, status, dates
      002-village-of-barovia.md
    .scribe/              # conversation logs (resumable), hidden
  One-Shots/               # saved standalone session plans
  Sources/
    Shadowdark/
      Shadowdark Core Rules.pdf
      extracted/          # cached extracted text, visible
  Bench/                   # ScribeBench: one prompt's answers from several models
```

The campaigns folder and the other three can each be moved from the Settings
screen. App settings live in
`~/.config/scribe/config.json`; set `SCRIBE_CONFIG_DIR` to keep them somewhere
else.

## The web app

There is also a browser version, in early form, at
[scribe.josh.rodeo](https://scribe.josh.rodeo) (`packages/web`). It has the
same campaigns, planning chats, Drafting Table and rulebook search, and there
is still no Scribe server: your files live in a private space in your own
[AT Protocol](https://atproto.com) account (such as a Bluesky account), and
your browser talks to your model provider directly. It holds an API key in the
tab's memory only, so a reload means connecting again.

Private spaces are a beta feature of the AT Protocol, and your account's host
can read what is stored in one. **Your data** in the app downloads everything
as a zip, empties the trash, or deletes all of it. To carry on in the terminal
app, put the zip's `Scribe` folder in your home folder; if you already have one,
move what is inside it across instead of replacing it.

A saved plan's page at the Drafting Table has a button that downloads it as a
printable PDF, drawn map included, and one that deletes it. A deleted plan moves
to `.scribe/trash` in your one-shots, which **Your data** includes. A session's
chat has the same button: its notes and conversation move to the campaign's
`.scribe/trash`. **Campaign settings** can delete the whole campaign, which moves
to `.scribe/trash` beside your campaigns. **Your data** can empty all of these for
good.

Not in the web app: ScribeBench and real-world names from Behind the Name.

```bash
bun run web        # development server on http://127.0.0.1:8101
bun run build:web  # production build into packages/web/dist
```

The development server logs what the page does (sign-in, storage, chat turns
and saves, model requests, uploads, errors) to its terminal, the browser's
console, and `packages/web/logs/web.log`; the run before is kept as
`web.previous.log`. The log leaves out keys and your campaign's text, so it can
go in a bug report. `bun run web --debug=verbose` adds file paths, tool
arguments and full error messages, which do hold campaign text. The live site
logs nothing.

### Deploying the web app

The build is static files. [Cloudflare Workers](https://developers.cloudflare.com/workers/static-assets/)
serves them, set up by `wrangler.jsonc`, and Cloudflare's own Git integration
builds them, so GitHub holds no deploy workflow or secrets. The live site
follows the `web-release` branch: merge `main` into it to publish.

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

## Debug logs

When something misbehaves, run `scribe --debug` (or set `SCRIBE_DEBUG=1`).
Scribe then writes what it does to `~/.config/scribe/logs/<date>.log`: each
model request and how it ended, each tool call and how long it took, which
source the name generator used and why, and any error the app didn't handle. The path is printed
when you quit. Logs are kept for a week.

The debug log never contains API keys or your campaign text, so it is safe to
attach to a bug report. Error messages that could quote your text (a
provider's moderation error, a failed tool call) are left out too.
`--debug=verbose` also records shortened tool arguments and results, and those
messages. That is useful when the content is the question, but
it puts pieces of your campaign in the file.

## Known limitations

- This is a 0.x release: the on-disk layout and config format may change
  between versions. See [CHANGELOG.md](CHANGELOG.md).
- Only OpenAI-compatible APIs are supported.
- A long-running campaign's summary is not yet compressed, so it can outgrow a
  small model's context window.
- Scribe doesn't watch your files. The agent reads a campaign's files again
  before each message, and a campaign view when you open it, but session files
  you add or remove yourself show up only when you open the campaign again.
- Maps are available in the Drafting Table only, not in campaign sessions.

## Contributing

`bun test` runs the tests, `bun run typecheck` type-checks, and `bun run build`
produces a standalone binary in `dist/`.

- [CLAUDE.md](CLAUDE.md) — the authoritative map of the codebase: what holds
  everywhere and how releases are cut. Each package has its own beside its code
  ([core](packages/core/CLAUDE.md), [tui](packages/tui/CLAUDE.md),
  [web](packages/web/CLAUDE.md)), with per-module notes, invariants and gotchas.
- [PLAN-WEB.md](PLAN-WEB.md) — the web app's design and progress.
- [PLAN.md](PLAN.md) — product design, domain model, and roadmap.

## License

[AGPL-3.0](LICENSE). If you host a modified version for other people, offer them
its source code: in the web app, point the "Source code" link
([SourceLink.tsx](packages/web/src/ui/SourceLink.tsx)) at yours. Versions up to
0.2.0 were released under the GPL-3.0.
