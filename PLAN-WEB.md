# Scribe Web — refactor and web interface plan

This plan splits Scribe into three packages (core, terminal UI, web) and adds a
browser app that stores a user's campaigns in their AT Protocol account. It is
written for an implementing agent. Read `CLAUDE.md` and `PLAN.md` first; this
document only says what changes.

Work one phase per pull request (or several small ones). Every phase ends with
`bun run typecheck` and `bun test` green and the terminal app behaving exactly
as before. Do not start a phase before the previous one's exit check passes.

## Decisions (made by the owner, do not revisit without asking)

| Topic | Decision |
|---|---|
| Layout | Bun workspaces monorepo: `packages/core`, `packages/tui`, `packages/web` |
| Terminal app storage | Unchanged: local markdown files. No atproto in the TUI in this plan |
| Web runtime | Browser only. The agent loop, tools, and provider client run client-side. No Scribe server holds user data or keys. Keep storage and provider access behind interfaces so a backend could be added later |
| Web storage | The user's AT Protocol account, in a **personal (one-member) atproto Space**, unencrypted. Private from the public; readable by the user's PDS host |
| Web sign-in | AT Protocol OAuth (handle → PDS authorization → back to Scribe) |
| Web model access | "Sign in with OpenRouter" (OAuth PKCE) as the main path, plus an advanced form for any OpenAI-compatible base URL + key |
| Source documents on web | The PDF is read in the browser. Only extracted page text is uploaded. The PDF itself never leaves the device |
| Ruled out | Reusing ChatGPT/Claude consumer subscriptions; a Scribe-paid subscription; client-side encryption; public atproto records |

Defaults chosen by the planner (the owner may change them; ask if unsure):

- Web UI: React + Vite, plain CSS. Its colors were ported from the terminal
  app's until the visual refresh ("Look: Hearth" below) gave it its own.
- **The web app began as a proof of concept, function over polish** (owner's
  direction). On 2026-12-22 the owner asked for a visual refresh and chose its
  look: see "Look: Hearth" below. Mobile-friendly
  layout is wanted eventually but is not required now: avoid choices that
  would make it hard later (no fixed pixel widths, no hover-only controls),
  and otherwise design for a desktop browser.
- Web v1 scope: campaigns, session chat, Characters, Story So Far, campaign
  settings, Drafting Table, sources, maps. **Deferred on web:** ScribeBench,
  PDF export (since built for saved plans: "Web PDF export" below), debug
  logging, print mode.

### Look: Hearth (chosen by the owner, 2026-12-22)

Picked from three clickable directions: the wordmark's world at night. Pixel
frames, pixel icons and landscapes drawn by code around the app; the chat kept
quiet; finished writing (the Story So Far, saved plans) on parchment. Each
campaign has a cover, given by its folder name until one is picked in its
settings. Titles are in Jacquard 24, a pixel blackletter the owner may still
swap (one variable, `--title-font`). It is plain CSS, with no UI framework.
The logo is the name in the same lettering with a flame for the i's dot, and a
candle is the icon (the owner's pick of six, 2026-12-23).
The terminal app keeps its own look.

## Research the plan rests on (December 2026)

- **Spaces** (atproto permissioned data) entered public beta on 2026-12-01 and
  is enabled on Bluesky-hosted accounts and updated self-hosted PDSes. A
  one-member space for an app's private data is a documented use case. The
  creator is the space authority. It is access control, not encryption.
  Guides: `atproto.com/guides/spaces`, `/guides/spaces-data`,
  `/guides/permission-requests`, `/specs/space`.
- **Packages:** `@atproto/lex` and `@atproto/lex-space` (`SpaceClient.createSpace`
  / `openSpace`, then `space.create` / `put` / `get` / `list` / `delete` /
  `getBlob`). A lexicon with `"key": "literal:self"` gives one space per account.
- **Scopes:** `space:<nsid>?manage=create` to create the space, `action=`
  values for read/create/update/delete, and a separate `blob:*/*` scope that
  must be requested on its own (not inside a permission set).
- **Sizes:** keep records well under 1 MiB (recommended CBOR maximum). Larger
  content goes in a blob. Blobs work in spaces ("uploaded as normal, then
  referenced from a space record"). No space-specific limit is published; the
  per-blob cap is per PDS (50 MB in Bluesky's docs, newer sources say 100–300
  MB, advertised through `describeServer`).
- **OpenRouter OAuth PKCE:** send the user to `https://openrouter.ai/auth` with
  `callback_url` and an S256 `code_challenge`; exchange the returned `code` at
  `POST https://openrouter.ai/api/v1/auth/keys` with the `code_verifier` for a
  key that spends the user's credits until revoked. Guide:
  `openrouter.ai/docs/guides/overview/auth/oauth`.

**Not confirmed by the docs** (Phase 0 settles each):

1. Whether a browser-only public OAuth client (`@atproto/oauth-client-browser`)
   can create and use a space.
2. Whether `space.put` supports a compare-and-swap on the record's CID.
3. Actual blob limit on bsky.social today.
4. Whether `unpdf` extracts a large rulebook in a browser tab in acceptable
   time and memory.

## Prerequisites from the owner

The implementing agent cannot supply these. Ask before Phase 3 if still open:

- A **stable HTTPS address and a record-type name**. The address hosts the app
  and the OAuth client metadata JSON (the atproto `client_id` is that URL); a
  free Cloudflare subdomain works. The lexicon NSID is reverse-DNS of a domain
  the owner controls (e.g. `com.example.scribe.*`) and every stored record
  carries it, so changing it later means migrating users' data. A custom
  domain is therefore only needed before real users; the proof of concept may
  use a provisional NSID, kept in one constant. This plan writes `<nsid>`.
  **Chosen (owner, 2026-12-22):** the address `https://scribe.josh.rodeo` and
  the NSID `rodeo.josh.scribe`.
- A test atproto account and an OpenRouter account for the spikes.
- Static hosting choice (any static host works).
- ~~Sign-off on amending the "never store keys" rule for the web.~~ Not
  needed: the owner chose memory only (2026-12-15), so the rule holds on the
  web too. A key is never stored, never written to the PDS, and never sent
  anywhere but the provider.

## Target layout

```
package.json                 # workspaces: ["packages/*"]; root scripts fan out
packages/
  core/                      # no OpenTUI, no node:*, no Bun.*, no process.*
    src/
      agent/  provider/  names/  bench/  store/
      map.ts  pdf.ts  format.ts  commands.ts  completions.ts  chat-setup.ts
      platform/              # the interfaces core needs from its host
    tests/
  node/                      # optional: only if tui and a future server share it
  tui/                       # everything OpenTUI + the CLI + the fs backend
    src/
      index.ts  cli.ts  headless.ts  log.ts  theme.ts  intro.ts  consts.ts
      markdown-style.ts  version.ts
      screens/  components/
      platform/              # node implementations of core's interfaces
    tests/
  web/
    src/
      platform/              # atproto + browser implementations
      auth/  ui/  lexicons/
    public/client-metadata.json
```

Start without `packages/node`; put the node implementations in
`packages/tui/src/platform/`. Split it out only when a second consumer exists.

Packages reference each other through workspace dependencies
(`"@scribe/core": "workspace:*"`) and import TypeScript sources directly — no
build step for core. Keep `.ts` import extensions.

## What "core" must stop doing

Today these non-UI modules reach the platform directly. Each becomes an
injected dependency defined in `packages/core/src/platform/`:

| Today | Where | Becomes |
|---|---|---|
| `node:fs`, `node:path`, `node:os`, `node:crypto` | all of `src/store/` | `ScribeFs` (below) + pure path helpers in core |
| `process.env[name]` | `provider/openai.ts` (`apiKeyFrom`), `provider/check.ts` | `KeySource`: `get(ref: string): string \| undefined`. TUI: env var lookup. Web: browser storage lookup |
| `SCRIBE_CONFIG_DIR`, `homedir()` | `store/settings.ts` | stay in the TUI; core gets a `SettingsStore` interface and the `Settings` type |
| `appendFileSync` etc. | `log.ts` | `log.ts` moves to the TUI; core calls a `Logger` (`log`, `logContent`, `registerSecret`) defaulting to no-op |
| `Bun.markdown.render` | `pdf.ts` | `pdf.ts` takes the renderer as a parameter; the TUI passes Bun's. the web passes remark, which its page already uses (`packages/web/src/platform/markdown.ts`) |
| `Bun.sleep` | `names/behind-the-name.ts` | `setTimeout` promise |
| `unpdf` import | `store/sources.ts` | stays in core (it runs in browsers), still imported by that one file only. Split "bytes → page text" from "where the cache lives" |
| type imports from UI | `commands.ts` → `screens/chat.ts`; `completions.ts` → `components/autocomplete.ts` | move `ChatCommand`, `ChatCommandContext`, `CompletionItem`, `CompletionSource` type definitions into core; the UI imports them from there |

`theme.ts`, `intro.ts`, `consts.ts`, `markdown-style.ts`, `cli.ts`,
`headless.ts`, `index.ts`, `version.ts` go to the TUI. `format.ts` goes to core.

### `ScribeFs`

The store keeps its markdown logic and stops calling the OS. It talks to a
small file interface over **logical POSIX-style paths relative to a root**:

```ts
interface ScribeFs {
  readText(path: string): Promise<{ text: string; version: string } | null>;
  readBytes(path: string): Promise<Uint8Array | null>;
  /** expected: a version from readText, or null for "must not exist". */
  writeText(path: string, text: string, opts?: { expected?: string | null }): Promise<string>;
  writeBytes(path: string, bytes: Uint8Array, opts?: { expected?: string | null }): Promise<string>;
  list(dir: string): Promise<Array<{ name: string; kind: "file" | "dir"; size?: number; modified?: string }>>;
  move(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}
```

- A failed `expected` check throws a typed `ConflictError`. This replaces the
  store's current expected-value and exclusive-create checks one for one, so
  keep their user-facing messages.
- Core gets a `Workspace`: one `ScribeFs` each for `campaigns`, `oneshots`,
  `sources`, `bench`, and `config` (instruction files, prompt overrides). The
  TUI builds them from the configured directories; the web from fixed roots.
- `Campaign.dir`, `Session.path` and similar fields become logical paths.
  Anything shown to the user (the `/pdf` notice, `save_session` result) goes
  through a `describePath` the host supplies, so the TUI still prints real
  paths and the web prints a name.
- **Security invariant, restated:** tools still never take paths from the
  model. Confinement moves into the backend: the node one keeps every
  no-follow, regular-file, and real-directory check now in `safe-files.ts`
  and must reject any path that escapes its root; the atproto one has no
  filesystem to escape. Port the existing symlink and FIFO tests to the node
  backend.
- Add an in-memory `ScribeFs` in core's tests. Move the store's tests to a
  **contract suite** that runs against any backend; run it against memory and
  node in CI, and against the atproto backend with a fake `SpaceClient`.

## The atproto backend (web)

One lexicon, one record per file. The markdown file *is* the record, which
keeps "the files the agent reads are the files the user owns" true on the web.

- Space type `<nsid>.space` with `"key": "literal:self"` and the
  `personalspace` policy: one private space per account.
- Record `<nsid>.file`: `path` (string, the logical path including root, e.g.
  `campaigns/Curse of Strahd/sessions/001-death-house.md`), `text` (string,
  optional), `blob` (blob ref, optional), `size`, `modifiedAt`. Exactly one of
  `text`/`blob`. Record key: a TID.
- Inline `text` up to 256 KiB (UTF-8 bytes); above that, upload as a blob.
  This one rule covers long chat logs and extracted source text.
- `version` is the record CID. Use swap-on-CID if Phase 0 shows it exists;
  otherwise re-read and compare immediately before writing, and document the
  remaining race.
- On sign-in, page through `space.list` once and build a path → `{rkey, cid,
  size}` index in memory. `list(dir)` and existence checks answer from the
  index. Cache record bodies in IndexedDB keyed by CID, so a reload costs one
  listing. Directories are implied by paths.
- `move` is put-new-then-delete-old. `remove` deletes the record (and lets the
  PDS collect the blob). The store's trash folders keep working because trash
  is a `move`.
- Two tabs or devices are not coordinated. A CID mismatch surfaces as the same
  conflict message the editors already show.
- Never write a key, token, or code verifier to the space.

## Phases

### Phase 0 — Spikes (throwaway code, nothing merged but findings)

Build four tiny static pages outside `packages/`, run them against real
accounts, and record the answers in a "Spike results" section at the end of
this file. This phase can run in parallel with Phases 1–2.

1. atproto browser OAuth → create personal space → put/get/list/delete a
   record → upload and fetch a 5 MB blob. Record the exact scope string that
   worked, session lifetime, and whether CID swap exists.
2. `describeServer` blob limit on bsky.social.
3. OpenRouter PKCE from a static page, then a streamed chat completion with
   tool calls straight from the browser (confirms CORS).
4. `unpdf` on a 300+ page rulebook in a tab: time and peak memory; try a Web
   Worker.

**Gate:** if spike 1 fails for a browser-only client, stop and ask the owner.
The fallback is a minimal backend-for-frontend that only holds the atproto
session; nothing else in this plan changes.

### Phase 1 — Monorepo move, no behavior change

- Create the workspace root and `packages/core`, `packages/tui`. Move files
  with `git mv` so history follows. No logic edits beyond import paths.
- Temporarily allow core to keep its `node:` imports; this phase is only the
  move. Files that import OpenTUI all land in `tui`.
- Split `tests/` by package. `tests/helpers/renderer.ts` goes to the TUI. Keep
  the gotcha in mind: headless OpenTUI tests must run from inside the package
  that depends on `@opentui/core`.
- Update root scripts (`start`, `dev`, `typecheck`, `test`, `build`), both
  workflows (the compile entry point becomes `packages/tui/src/index.ts`; the
  version still comes from one `package.json` — keep the root's as the source
  and have `version.ts` read it), and one `tsconfig` per package extending a
  shared base (core's drops `"types": ["bun"]` in Phase 2).
- **Exit check:** tests green; `bun run build` produces a binary that runs
  from outside the repo; `scribe -p` works against a scratch config.

### Phase 2 — Make core platform-free

Do it in this order, one PR each, tests green after each:

1. Move the UI-owned types into core (`ChatCommand`, completion types).
2. `KeySource`, `Logger`, the pdf renderer parameter, `Bun.sleep`.
3. `ScribeFs`, the memory backend, the node backend, and the contract suite.
4. Port the store module by module onto `ScribeFs`: `frontmatter` →
   `campaigns` → `sessions` → `characters` → `chat-log` → `oneshots` →
   `bench` → `instructions` → `sources`. `settings.ts` splits: type and pure
   helpers (`showsThinking`, `withThinking`) to core, file handling to the TUI.
5. Thread `Workspace` through `ToolContext`, `chat-setup.ts`, the context
   builders, and `bench/run.ts` in place of directory strings.
6. Add a guard test in core that fails on any `node:`, `Bun.`, `process.`, or
   `@opentui` in `packages/core/src`, and set core's tsconfig to
   `"lib": ["ESNext", "DOM"]` with no Bun types so the compiler enforces it.

- **Exit check:** guard test passes; the TUI and print mode behave as before;
  on-disk files written by the new code are byte-identical to the old code for
  the same operations (assert this in the node backend tests with fixtures).
- Update `CLAUDE.md` module paths and `PLAN.md`'s layout as part of this phase.

### Phase 3 — Web shell and storage

- `packages/web` with Vite + React. Theme tokens ported from the TUI palette.
- atproto sign-in: handle entry, redirect, callback, session restore, sign out.
  `public/client-metadata.json` with the scope string from spike 1.
- Lexicon files under `src/lexicons/`, the `AtprotoFs` backend, the IndexedDB
  cache, and the contract suite running against a fake `SpaceClient`.
- First run creates the space; later runs open it.
- Screens: sign-in, campaign list, create campaign.
- **Exit check:** sign in with a real account, create a campaign, reload the
  page, see it; a second browser signed in as someone else cannot read it.

### Phase 4 — Model access and chat

- "Sign in with OpenRouter" (PKCE), key kept **in memory only** (see the
  decision in spike 3's results): reconnect after a reload; a "disconnect"
  that forgets it. Advanced form: base URL + key +
  model, with the same `baseUrlProblem` check and the `/models` listing. State
  plainly in the form that a provider must allow browser requests (CORS), and
  that a local Ollama needs its allowed origins set.
- The web `KeySource` returns those keys; `ProviderFields.apiKeyEnv` carries
  an opaque reference on the web (e.g. `openrouter`), so core is unchanged.
- Chat screen driven by `runAgent` exactly as `screens/chat.ts` does it:
  mirror `onMessage` by reference, activity rows from `onTool`/`onToolEnd`,
  reasoning rows, queueing while busy, `/` commands, `@` completions, the
  `ask_user` widget in the prompt's slot, resume from the chat log, `/effort`,
  `/thinking`. Read `screens/chat.ts` and its tests as the specification; port
  the behaviors, not the widget code.
- Pass an `AbortSignal` so leaving the page or the chat stops the request (a
  browser turn cannot outlive its tab; say so when the user navigates away
  mid-turn).
- **Exit check:** plan a session end to end on the web; the notes record
  matches what the TUI would have written for the same tool calls.

### Phase 5 — Campaign workspace and Drafting Table

- Two-pane workspace: session sidebar, session chat, Characters, Story So Far,
  campaign settings, with the same explicit-save and conflict behavior.
- Drafting Table with `/save` and `/map`; maps render in a monospace block.
  `/pdf` and `export_pdf` are not granted on the web yet: give the web its own
  agent entry or a context flag so the tool drops out through `create`
  returning `null`, and remove the PDF sentence from the web's prompt.
- Web settings (model, effort, thinking toggles) saved as a `config` file
  record so they follow the account; keys stay device-local.
- **Exit check:** every campaign view round-trips on a desktop browser.

### Phase 6 — Sources

- Upload flow: pick PDFs and a system name → extract in a Web Worker with
  `unpdf` → write `sources/<System>/extracted/<slug>.md` through `AtprotoFs`
  (a blob, by the size rule). Show progress and the uploaded size.
- Staleness on the web is the PDF's name + size + a content hash stored in the
  extracted file's frontmatter, since there is no PDF on the server to `stat`.
- `indexSources` on the web lists what is extracted; it never looks for PDFs.
  `list_sources` / `search_sources` / `read_source_pages` work unchanged.
- A sources screen: list, delete, re-upload. Tell the user the PDF stays on
  their device and only its text is stored in their account.
- **Exit check:** a rulebook uploaded on one device is searchable by the agent
  on another.

### Phase 7 — Ship

- **Deploy on Cloudflare** (owner's choice) as a static site: Cloudflare's own
  Git integration (the owner connects the repository in the Cloudflare
  dashboard, as for their other site), so Cloudflare builds and publishes on
  every push to a dedicated production branch (`web-release`; main stays the
  development branch and the owner promotes by merging main into it) and
  gives other branches and pull requests preview URLs. No deploy workflow
  and no secrets in GitHub. The agent's part is making the build work there:
  a root script that builds only the web package (e.g. `bun run build:web`),
  a documented build command and output directory
  (`packages/web/dist`), a pinned Bun version the Cloudflare build image
  honors, and a build that does not need the TUI's native OpenTUI package.
  The existing CI still runs tests on pull requests and on main, so what
  gets promoted to the production branch has already been checked. Configure single-page-app fallback routing, serve
  `client-metadata.json` with `application/json`, and set the
  Content-Security-Policy through a `_headers` file. A free `*.workers.dev` /
  `*.pages.dev` address is enough for the proof of concept. Cloudflare also
  leaves room for a small Worker later (the session-holding fallback), but
  build none now.
- Client metadata reachable at its final URL.
- A short privacy page: what is stored where, that the PDS host can read it,
  that Spaces is in beta, how to delete everything (delete the space).
- Export: download all files as a zip in the on-disk layout, so a web user can
  move to the TUI. (Import from a local folder is the natural next step.)
- README and `CLAUDE.md` sections for the web package.

## Later (not in this plan)

TUI sync to atproto; folder import on the web; ScribeBench on the web; shared campaigns (multi-member spaces); client-side encryption.

## Risks

- **Spaces is beta.** Pin `@atproto/lex-space`, keep every call behind
  `AtprotoFs`, and keep the export path working from the first release.
- **Browser OAuth sessions are short-lived for public clients.** Handle expiry
  mid-turn: fail the turn with a sign-in prompt and keep the draft.
- **Listing cost grows with the account.** One paged listing per load is fine
  for hundreds of files; revisit if chat logs push it into thousands.
- **Keys in browser storage are exposed to any script on the origin.** Ship no
  third-party scripts, set a strict Content-Security-Policy, and never log
  request headers.
- **CORS** limits which "own key" providers work. This is a documented limit,
  not a bug to work around with a proxy.

## Spike results

### From source reading, 2026-12-11 (nothing run against a live account yet)

Read from the npm packages (`@atproto/lex` 0.8.3, `@atproto/lex-space` 0.1.2,
`@atproto/oauth-client-browser` 0.6.0), the `bluesky-social/atproto` repo, and
proposal 0016. These replace the matching "not confirmed" items above; the live
spikes still have to prove them end to end.

- **Browser-only looks feasible.** `SpaceClient` takes any agent with a `did`
  and a `fetchHandler`, which the browser OAuth session provides. A personal
  space needs no confidential client, service DID, or server. Not yet run
  against a live PDS, and not confirmed that bsky.social itself has spaces
  switched on.
- **Scopes:** `atproto`, `blob:*/*` (or narrower), and
  `space:<nsid>.space?collection=<nsid>.file&manage=create`. Naming the
  collection means the authorization server does not need a published
  space-type lexicon.
- **No compare-and-swap exists** on any space write (`putRecord`,
  `deleteRecord`, `applyWrites` take no CID). `AtprotoFs` therefore implements
  `expected` as re-read-then-compare just before the write, and "must not
  exist" with `createRecord` (which fails with `RecordAlreadyExists`) where the
  record key can be derived from the path. Two devices writing the same file
  within that window are last-write-wins; accept and document it.
- **Sessions last two weeks, fixed.** A public client's refresh token is not
  extended by use, so every user signs in again about every 14 days. Design the
  expiry path as a normal event: keep drafts and the local cache, prompt, and
  resume.
- **Limits:** request body about 1 MB per record write (the 256 KiB inline
  rule stays well inside it); `applyWrites` up to 200 writes; space writes
  rate-limited at 5000 points/hour and 35000/day (create 3, put 2, delete 1);
  1000 blob uploads/day. No record-count limit found.
- **Blobs:** uploaded with the ordinary `com.atproto.repo.uploadBlob`, made
  permanent when a space record references them, fetched with
  `com.atproto.space.getBlob` (auth required; not served by the public blob
  endpoint — untested live). Downloads are buffered whole in memory. The limit
  is per host: one Bluesky PDS host advertises `blobUploadLimit` 314572800 (300
  MiB) in `describeServer`; the reference default is 5 MiB; the field can be
  absent. Read it from the user's own PDS and refuse an oversized upload with
  a clear message.

### Notes for Phase 3 from the Phase 2 review, 2026-12-11

Phases 1 and 2 are done on local branches `refactor/monorepo` and
`refactor/platform-free-core`. The final `ScribeFs` differs from the sketch
above (it adds `makeDir`, `describe`, an `"other"` entry kind, and writes
return the new version); `CLAUDE.md`'s "Platform seams" section on that branch
is the reference. The web backend must plan for:

- **`listSources` reads every extracted cache in full** to get a page count,
  on every `@` keystroke and every turn. Over a network that is megabytes per
  keystroke. Either keep page count and title in the file record (or a small
  index record) so listing needs no body read, or memoize in `AtprotoFs` by
  CID. Fix this in core before wiring sources on the web.
- **`list` must report a stable `modified` (and `size`) per file version**, or
  every source cache looks stale and the library re-extracts on each tool
  call. Use the record's `modifiedAt`.
- **Install the web `Logger` and `KeySource` before building any provider.**
  Both are process-wide singletons, and a secret registered before the logger
  is installed is not masked.
- **`makeDir` is a no-op** on a record store; nothing in core depends on empty
  folders being listable.
- **`Workspace.readPromptOverride`** has no meaning on the web; return `null`.
- **`settingsFromConfig(raw)`** reads only the settings every host has; the
  folders are the terminal app's own.

### Phase 3 status, 2026-12-15

Built on `feature/web-shell`: `packages/web` with AT Protocol sign-in, the
Space-backed `ScribeFs` (`atproto-fs.ts`), and the campaign list and create
screens. It passes core's file and store contract suites over a fake Space,
and a development-only `/live-check` page passed against the test account.
A campaign created on the web survives a reload. Differences from the plan:

- Bun bundles the app (dev server and build) instead of Vite: one less
  dependency, the same runtime as the rest of the repo.
- `makeDir` writes a folder-marker record, because the contract requires an
  empty folder to stay listable.
- Record keys are derived from the path rather than TIDs, so an exclusive
  create is atomic (see spike 1).
- Every open makes one failing `createSpace` call (`SpaceAlreadyExists`) to
  find the Space; harmless, but it shows as a 400 in the console.

Still to do for the exit check: confirm a different signed-in account cannot
read the Space (needs a second test account).

### Phase 4 status, 2026-12-15

Built on `feature/web-chat`. The exit check passed live: session 1 of the test
campaign was planned on the web with OpenRouter (Claude Haiku), and the Space
then held `sessions/001-into-the-abbey.md` (flat frontmatter and the planning
sections, as the terminal app writes them) and `.scribe/plan-session-001.jsonl`,
which resumed in a second browser. `config/settings.json` held only the key
reference. Differences from the plan:

- Keys are kept in memory only (decided above), so each connect makes a new
  OpenRouter key; the sign-in link suggests a one-day expiry.
- Web settings (model, effort, thinking) moved here from Phase 5: a chat needs
  a saved model.
- A minimal campaign page (session list, new session, the session's chat)
  stands in for Phase 5's workspace.
- Leaving a chat mid-turn asks, then stops the turn (the terminal app lets it
  run on); what it did is saved, and calls it never reached are recorded as
  not run.
- The production bundle is about 2.8 MB minified, largely `unpdf`'s PDF.js,
  which Phase 6 needs; worth splitting out then.

Not yet checked: Safari and Firefox, phones, a provider other than OpenRouter
from the advanced form, and OpenRouter's redirect when the user declines.

### Web PDF export, 2026-12-22

Deferred from v1 only because `pdf.ts` needed a browser markdown parser. The
plan reader now has a PDF button beside Copy: remark, already in the page for
`react-markdown`, drives the same writer the terminal app uses, and the file
goes straight to the user's downloads. Nothing is stored in the Space, so
`/pdf` and `export_pdf` (which save a file beside the plan) stay out of the web
app, and the agent points at the button instead. Campaign session notes have no
PDF in either app (`PLAN.md`, deferred).

### Phase 5 status, 2026-12-16

Built on `feature/web-workspace`. The exit check passed live in the browser
pane: a character added, the Story So Far edited (a `##` heading refused with
the store's guidance, then saved as `###`) and the campaign's description and
planning preferences changed all landed in the Space in the terminal app's
layout and read back after a reload. Leaving a view with unsaved edits asks
first, from the sidebar and from the header. Differences from the plan:

- PDF export drops out through the existing seam rather than a web agent
  entry: `oneshotSetup` and `oneshotCommands` without a markdown renderer
  leave out `export_pdf`, `/pdf`, and the prompt's PDF rules (replaced by a
  line saying PDFs aren't available). The terminal app's prompts are
  unchanged byte for byte.
- The Drafting Table has a saved-plans list and a plan reader (the plan as
  markdown, its drawn map in a monospace block), because a web user has no
  file to open.
- The keyboard model (double Escape, Tab between lists) isn't ported; the web
  uses ordinary focus and buttons.

Not yet checked live: a one-shot planned, saved and mapped on the web (needs
an OpenRouter connection), and a save refused because another device changed
the file (covered by tests on the fake Space).

### Navigation, 2026-12-28

The owner found picking sessions and campaign views in the sidebar a poor
experience (on a laptop, two to five of fourteen sessions were in sight), and
chose among prototypes. It replaces the session sidebar of Phase 5:

- The sidebar holds the app's destinations and nothing of the open page.
- A campaign has a page of its own: its cover, and tabs for Sessions,
  Characters, Story So Far and Settings. Every way into a campaign lands
  there, not in its newest session.
- A session's chat goes over that page. Its title switches sessions, and
  Characters or the story open beside it.
- The Drafting Table's saved plans are a tab, too.
- Back, Forward and reload work inside the app, asking before they lose
  anything. Addresses are fragments that name campaigns by a code
  (`packages/web/src/navigation.ts`).

### Phase 6 status, 2026-12-16

Built on `feature/web-sources`. Checked live in the browser pane with a small
test PDF (the repo's own fixture, so no rulebook text went to Bluesky's
servers): the extraction worker read it, the Space holds
`sources/Shadowdark/extracted/rules.md` with the PDF's SHA-256 and the same
page text the terminal app extracts, a fresh page load lists it, and
uploading the same file again changes nothing. The production page no longer
carries pdf.js (its bundle went from 2.8 MB to 1.26 MB); the worker is its own
file. Differences from the plan:

- An upload is marked in its extracted file (`origin: upload`, with the PDF's
  name, size and SHA-256) rather than judged stale: it is the document itself,
  never re-extracted. `indexSources` still looks for PDFs, so the same core
  serves both apps, and an exported web library works in the terminal app (a
  PDF of the same name there takes its cache over).
- Listing the library no longer reads every extracted file: parsed
  frontmatter is remembered while a file's listed size and stamp hold. This
  also speeds up the terminal app's `@` list and source tools.
- Bun doesn't bundle a `new Worker(new URL(...))` target, so the worker has its
  own build entry (`extract-worker-build.ts`) and a fixed address.
- Several PDFs upload in one go, one at a time, with Stop; leaving mid-upload
  asks first. PDFs the terminal app put in the library are listed but can't
  be removed from the web.

Not yet checked live: the agent searching an upload in a chat (needs an
OpenRouter connection; the search on a second device is covered by a test on
the fake Space), and a rulebook-sized PDF (the Shadowdark PDF was not
uploaded, pending the owner's choice).

### Phase 7 status, 2026-12-21

Built, except the parts that need the owner's Cloudflare account:

- **Workers static assets, not Pages.** Cloudflare recommends Workers for new
  static sites; the Git integration, previews and `_headers` work the same.
  The address is `https://<name>.<subdomain>.workers.dev`. `wrangler.jsonc`
  holds the site's settings and `docs/DEPLOYING-WEB.md` the dashboard steps.
- **The Bun version comes from `packageManager` in `package.json`.** Cloudflare
  doesn't read `.bun-version`; a test keeps the two the same.
- The build pulls in nothing from the terminal app or OpenTUI, and CI now runs
  it on every pull request. Cloudflare still *installs* the whole workspace.
- **Content-Security-Policy** checked in Chromium on a build served by
  `wrangler dev`: the app, its styles, the PDF worker reading a PDF, and
  requests to bsky.social and OpenRouter work; an inline script and a plain
  http request are blocked.
- **Delete everything** deletes the Space itself, so the sign-in scope now
  includes `manage=delete`. That changes the scope everyone signs in with, so
  earlier sign-ins have to be made again.
- **Export** was unpacked with `unzip` and macOS's `ditto` and read by the
  terminal app's store: campaigns, sessions, one-shots and uploaded sources
  all load.

Not yet checked: anything signed in under the new scope and policy (the test
account's sign-in had expired), deleting a real Space from the app (the call
itself passed in the Phase 0 spike), the live address with its client metadata
and two-week sessions, and Safari, Firefox and phones.

**Live, 2026-12-22**, at `https://scribe.josh.rodeo`: Cloudflare builds
`web-release`, the client metadata names that address, the headers are served,
and the page and the PDF worker load without errors. The provisional NSID
(`social.bsky.scribetest`) became `rodeo.josh.scribe`, so campaigns the test
account made before then are no longer shown: they sit in its old Space, which
"Delete everything" doesn't reach. Everything behind sign-in is still to check
there.

### Live spikes, 2026-12-15

**1. Browser-only private Space: passed, so the Phase 0 gate is clear.** Run
from a static page on `http://127.0.0.1` with `@atproto/oauth-client-browser`
0.6.0 and `@atproto/lex-space` 0.1.2 against a bsky.social account. No server
was involved.

- **Scope string that worked:** `atproto blob:*/*
  space:<nsid>.space?collection=<nsid>.file&manage=create&manage=delete`. The
  server narrows it to the signed-in account (`authority=<did>`). No published
  lexicon was needed; writes come back with `validationStatus: "unknown"`.
- **`listSpaces` must pass `spaceDid: <own did>`.** Without it the call needs
  `authority=*` and fails with 403 `ScopeMissingError`. Opening the space
  directly (`literal:self`) needs no listing; `createSpace` on an existing
  space fails with `SpaceAlreadyExists`, which is the "open it" signal.
- **Create, put, get, paged list, batch create, delete, delete space:** all
  work. Single calls took roughly 50–200 ms.
- **`create` with a record key derived from the path** (a hash) is refused the
  second time with `RecordAlreadyExists`, so "must not exist" is atomic. This
  replaces the TID record keys in "The atproto backend" above.
- **No compare-and-swap, confirmed:** a `putRecord` carrying a stale
  `swapRecord` was accepted and the field ignored.
- **Sizes:** 256 KiB and 900 KiB inline records round-trip; 1100 KiB is refused
  with 413 `PayloadTooLargeError`. A 5 MB blob uploaded in 0.6 s and came back
  byte-identical in 0.7 s through `space.getBlob`.
- **Privacy:** a signed-out record read gets 401, and the public
  `sync.getBlob` endpoint answers `BlobNotFound` for the space's blob. A read
  by a *different signed-in account* was not tried (Phase 3's exit check).
- **Session:** restored after a page reload, and a forced refresh works. The
  two-week lifetime is **not** confirmed: localhost clients get about a day, so
  check it once the app has its HTTPS address.

**2. Blob limit: 300 MiB.** The test account's PDS advertises
`blobUploadLimit` 314572800.

**3. OpenRouter from the browser: passed.** PKCE sign-in from a static
localhost page, then a streamed chat with a tool call, the tool run in the
page, and a streamed final answer (first event in about 0.3 s).

- The code exchange is readable cross-origin and returns `key` and `user_id`.
  `state` comes back on the callback. Callback URLs may be localhost on any port.
- `limit`, `expiration`, and `key_label` on the sign-in URL prefill the approval
  form, where the user can change them. Read the real values back from
  `/api/v1/key`; ours came back as a $1 limit and a one-day expiry.
- Aborting the request stopped the stream at once. What an aborted request
  costs is unknown: the key's `usage` still read 0 right after paid requests,
  so don't use it as a live meter. The docs say aborting stops billing only
  for some providers.
- Bad codes and keys give readable 4xx replies. `/models` needs no key.
- Cloudflare's check blocked the sign-in inside the Claude desktop app's
  browser pane; it worked in a normal browser. Automated tests of this step
  need a fake.
- **Decided (owner, 2026-12-15): keys are kept in memory only.** OpenRouter's
  docs say never to persist the key in browser storage (`localStorage`,
  `sessionStorage`, IndexedDB), so the web app never writes a key anywhere: a
  reload or a new tab means connecting again (a redirect and one approval),
  and chats resume from the Space. A pasted key for another provider is held
  the same way. Revisit before real users (browser storage with a spending
  limit and expiry is the fallback); a Scribe server stays ruled out.

**4. PDF extraction in a tab: passed.** A 332-page, 78 MB rulebook with `unpdf`
1.8.0 in desktop Chromium on an Apple M5: about 0.3 s in a foreground tab and
2–3 s in a background one, 208–273 MB peak for the tab process, and text
identical to the TUI's extraction on all 332 pages. Not tried: Safari, Firefox,
phones, slow machines, a real file-picker upload, scanned PDFs.

- `extractText` on the main thread freezes the page for the whole run. Use a
  worker, and go page by page (`getDocumentProxy`, then `getTextContent`): same
  text and speed, lower memory, and per-page progress.
- Supply our own worker; `unpdf` needs no `workerSrc`. Import it only there
  (about 500 KB gzipped).
- pdf.js posts its own `ready` message from inside any worker. Tag our messages
  with a `type` and ignore the rest.
- Pass the `File` to the worker and read it there. `extractPdfPages` in core
  copies the bytes first, which would add the PDF's size to the peak.
