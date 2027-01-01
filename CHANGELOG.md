# Changelog

All notable changes to Scribe are recorded here. Versions follow
[Semantic Versioning](https://semver.org/); while Scribe is 0.x, the on-disk
layout and config format may still change between minor versions.

## Unreleased

### License

- Scribe is now licensed under the GNU Affero General Public License v3.0
  (AGPL-3.0) instead of the GPL-3.0. What's new: anyone who modifies Scribe and
  lets others use it over a network must offer them the modified source. Versions
  up to 0.2.0 stay available under the GPL-3.0.
- The web app links to its source code, under the sign-in page and in the
  account menu.

## 0.2.0 — 12/21/2026

### Security

- Scribe is now built with Bun 1.4.5. Binaries built with Bun 1.4.3 or earlier
  accept certificates forged with the eMudhra keys stolen in October 2026, so
  someone able to intercept your connection could pose as your model provider
  and read your API key and messages
  ([advisory](https://github.com/oven-sh/bun/security/advisories/GHSA-26q8-h657-pf84)).
  Replace any older binary with this version.

### Web app (early)

- A browser version of Scribe that keeps your campaigns in a private space in
  your own AT Protocol account, with planning chats, the Drafting Table and
  rulebook search. "Your data" downloads everything as a zip the terminal app
  can open, or deletes it all. See the README.

### Reasoning effort

- `/effort` in any chat sets how long a reasoning model thinks before it
  answers: Low, Medium, High, or Default (leave it to the provider). It
  applies to every chat, is saved with your settings, and shows in the chat
  header. Scribe sends it as the provider's own effort setting
  (`reasoning_effort`, or `reasoning.effort` on OpenRouter) and sends nothing
  on Default. A model that rejects it says so, and Settings' connection check
  uses it too.

### Print mode

- `scribe -p "<prompt>"` sends one prompt to the agent without opening the
  UI, prints the answer, and exits. It plans at the Drafting Table by
  default, or in a campaign session with `--campaign <name>` (and
  `--session <n>`, else the newest). The session's conversation picks up where
  the app left it, and the app picks up where print mode left it. Piped input
  is added below the prompt. `--output json` prints the answer with the tools
  called and the tokens used. The exit code tells a bad command (1), a provider
  or agent error (2), and an agent that hit its tool-call limit (3) apart. The
  agent can't ask questions here, so it works from its own assumptions and
  says what it assumed. Before Scribe has been set up, print mode says so instead
  of trying a request.

### Thinking

- Models that stream their reasoning (DeepSeek, and reasoning models through
  OpenRouter, Ollama, LM Studio, or vLLM) now show what they're thinking
  about as it arrives: a one-line title on the "Thought" row it belongs to
  (`Thought · 3.0s — Planning a collaboration`), with its latest three lines
  beneath. OpenAI's own API doesn't send reasoning, so nothing changes there.
- Settings has a "Show thinking" switch for each of campaign sessions, the
  Drafting Table, and ScribeBench, all on by default. `/thinking` flips it from
  inside a session or the Drafting Table, earlier turns included, and saves
  the change.
- Settings now scrolls when the terminal is too short to show every field;
  the Save, Test connection, and Cancel buttons stay on screen.

### Fixes

- The agent may now take 20 rounds of tool calls in a turn, up from 10,
  before Scribe stops it.
- An error a provider sends partway through a reply is now shown, instead of
  the reply just stopping. ScribeBench marks that run failed or rate limited.
- Tool calls work with providers that leave out their index or id, or send
  `null` for no arguments, and a reply's last piece is no longer lost when the
  provider ends the stream abruptly.
- A config file that exists but can't be read, or isn't valid JSON, stops
  Scribe with a message instead of being replaced with defaults. Before,
  a typo in a hand-edited config started Scribe on default settings without a
  word, and saving Settings then wrote them over the file.
- Undoing an edit in Settings brings the connection check's result back.
- The debug log no longer holds credentials that are part of a base URL.

### Debug logs

- `scribe --debug` (or `SCRIBE_DEBUG=1`) writes a log of model requests,
  tool calls, name sources, and unhandled errors to `~/.config/scribe/logs/`, one file
  per day, kept for a week. It never holds API keys or campaign text;
  `--debug=verbose` adds shortened tool arguments and results.

### Names

- Scribe now asks a name generator for NPCs, places, taverns, and factions
  instead of inventing them, so plans stop reusing the same few names. Fantasy
  styles (elvish, dwarvish, orcish, halfling, infernal, draconic, and a
  generic common style) work offline, and no name is offered twice in a chat.
- With a free [Behind the Name](https://www.behindthename.com/api/) key in
  `BEHINDTHENAME_API_KEY` (or a variable you name in Settings), real and
  historical cultures get real names. If Behind the Name can't be reached,
  Scribe falls back to the offline generator and says so.

### Printable PDFs

- `/pdf` in the Drafting Table saves a print-ready US Letter PDF beside the
  saved plan (`<plan>.pdf`). Headings, lists, checkboxes, tables, and the
  `## Map` schematic keep their layout, and a drawn full-page map gets its
  own landscape page sized to fit, so it no longer wraps or breaks the way
  it does in online converters.
- Asking Scribe to "save this to a file" without naming a format now gets a
  question: markdown to keep editing, or a printable PDF. Asking for a PDF
  saves the markdown plan too, which stays the real copy.
- Scribe only ever replaces PDFs it made; a PDF of your own with the same
  name is left alone.

### ScribeBench

- A new main-menu destination for comparing models: line up several models
  from any OpenAI-compatible providers, each checked when you save it, then
  run one prompt on all of them at once. Live tiles show each model's
  progress, time, and cost; each model's transcript opens from the sidebar.
- A confirmation before every run lists each model's pricing (where the
  provider publishes it) and a minimum cost. Runs can be cancelled one at a
  time or all at once, stop after 10 minutes, and are stopped if you leave.
- Results are saved as markdown under `~/Scribe/Bench/` (changeable in
  Settings), and the Flight Deck shows the run's total cost when it ends.

## 0.1.0 — 10/08/2026

The first release.

### Campaigns

- Create and manage campaigns for any system; each campaign is a folder of
  plain markdown files you own (default `~/Scribe`).
- Plan sessions with an LLM agent in a chat harness, export the session notes
  as markdown to run at the table, then report what happened so the agent
  appends to the campaign's running summary.
- Conversations are saved per session and resume where you left off.

### Drafting Table

- Plan standalone one-shots without a campaign, save them with `/save`, and
  continue saved drafts later.
- Full-page ASCII maps for one-shot plans with `/map`.

### Sources

- Drop rulebook PDFs into `~/Scribe/Sources/<System>/`; Scribe extracts the
  text and the agent can search and cite pages while planning.

### Models

- Works with any OpenAI-compatible chat API (OpenAI, OpenRouter, Ollama,
  LM Studio, …) via a configurable base URL and model, with an in-app model
  picker.
- API keys are never stored: settings hold the name of an environment
  variable, read at request time.

### Chat

- The agent can ask you multiple-choice questions mid-turn.
- `/` commands and `@` mentions with a completion popup.
- Context usage display.

### Distribution

- Standalone binaries for macOS, Linux, and Windows; no runtime to install.
- `scribe --version` and `scribe --help`.
