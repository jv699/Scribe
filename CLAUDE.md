# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository. With the `CLAUDE.md` in each package it is the authoritative map of this codebase: here, what holds everywhere; there, per-module notes, invariants, and gotchas. Keep them current when the code changes.

A small Bun + TypeScript terminal UI project, laid out as a Bun workspaces monorepo (`packages/core`, `packages/tui`, and the browser app `packages/web`). Keep it simple.

## What Scribe is

Scribe is (becoming) a bring-your-own-model TTRPG campaign builder and
organizer: users create campaigns for any system, plan sessions with an LLM
agent in a chat-like harness, run sessions from generated markdown notes, then
record what happened in a running campaign summary the agent uses to plan
future sessions. That summary is written by hand for now: reporting a session
to the agent has its back end in core (the `report` agent, its prompt,
`append_campaign_summary`, `setSessionStatus`) and no screen in either app
until it is redesigned (`PLAN.md`), so that code is parked, not dead. **Read `PLAN.md` before making architectural decisions**
— it contains the full design and roadmap.

Locked design decisions (don't revisit without asking):

- **Persistence is markdown-first**: campaign data lives in user-visible
  markdown files with frontmatter (default `~/Scribe`), not a database. The
  files the agent reads/writes are the same files the user owns.
- **Frontmatter is flat `key: value` lines**, parsed by a tiny hand-rolled
  parser (`packages/core/src/store/frontmatter.ts`) — do not add a YAML dependency.
- **Model access is OpenAI-compatible only** (configurable `baseUrl`/`model`,
  covers OpenAI/OpenRouter/Ollama/LM Studio). API keys are referenced by env
  var name in `~/.config/scribe/config.json` — never store keys.
- **Tools never accept filesystem paths from the model.** Resources are
  addressed by identity (session number, active campaign) and resolved through
  `packages/core/src/store/` onto a `ScribeFs` store, whose backend confines
  every path to its root. See the tool security invariant in
  `packages/core/CLAUDE.md`.
- **Core is platform-free.** `packages/core/src` imports no `node:` module and
  touches no `Bun.`/`process.` global and no OpenTUI; what it needs from the
  host arrives through `packages/core/src/platform/`. A guard test and a
  web-types-only `tsconfig.json` enforce it. See "Platform seams" in
  `packages/core/CLAUDE.md`.
- Current roadmap phase: **roadmap complete (phases 0–6), but for report mode's screen** — see
  `PLAN.md` for deferred/future ideas. The web app has its own plan,
  `PLAN-WEB.md` (its decisions table is locked the same way); Phases 3
  (sign-in and storage), 4 (model access and session chat), 5 (campaign
  workspace and Drafting Table), 6 (source uploads) and 7 (ship) are built;
  the site is live at https://scribe.josh.rodeo, and what is left of 7 is
  checking it signed in (`PLAN-WEB.md`, "Phase 7 status").

## Project basics

- **Runtime**: Bun (`bun` v1.3+). The Bun version CI and releases run on is pinned in one place, the root `.bun-version` file (read by every `setup-bun` step through `bun-version-file`). Cloudflare's build image doesn't read that file, only `packageManager` in the root `package.json`, so bump both together (`packages/web/tests/deploy.test.ts` fails when they differ). Never below 1.4.4: earlier versions trust certificates forged with stolen eMudhra keys (GHSA-26q8-h657-pf84), and compiled binaries carry that with them.
- **Entry point**: `packages/tui/src/index.ts`.
- **Packages**: Bun workspaces (`"workspaces": ["packages/*"]` in the root `package.json`). `packages/core` (`@scribe/core`) holds everything without a UI or a host — `agent/`, `chat/`, `provider/`, `names/`, `bench/`, `store/`, `platform/` (the host interfaces), `map.ts`, `pdf.ts`, `format.ts`, `theme.ts` (the terminal app's color palette), `commands.ts`, `completions.ts`, `chat-setup.ts`. `packages/tui` (`@scribe/tui`) holds everything that imports `@opentui/core`, the CLI, print mode, `version.ts`, `log.ts`, and `platform/` (the node implementations of core's interfaces: the filesystem backend, the settings file, env keys, `Bun.markdown`). Core never imports from the TUI. The TUI depends on `"@scribe/core": "workspace:*"` and imports its TypeScript sources directly by subpath — `@scribe/core/agent/loop.ts`, mapped by core's `"exports": { "./*": "./src/*" }` — with no build step; inside a package, imports stay relative. Bun installs workspaces with its isolated linker, so a package can only import what its own `package.json` lists.
- **Only dependencies** (terminal app and core): `@opentui/core` (TUI component library, a `packages/tui` dependency) and `unpdf` (a `packages/core` dependency: PDF text extraction — imported by `packages/core/src/store/sources.ts` and nowhere else). PDF *writing* (`packages/core/src/pdf.ts`) uses no dependency: the host's markdown parser (Bun's built-in `Bun.markdown`, passed in from `packages/tui/src/platform/markdown.ts`) parses and the PDF is written by hand.
- **Web dependencies** (`packages/web` only, pinned exactly): React (`react`, `react-dom`), `@atproto/oauth-client-browser`, `@atproto/lex`, `@atproto/lex-space` for sign-in and storage, and `react-markdown` + `remark-gfm` for the model's replies (they build React elements and never render raw HTML from the model — keep it that way: a key sits in the page's memory), and `unified` + `remark-parse`, the parser `react-markdown` itself runs on, used directly by `src/platform/markdown.ts` for PDFs (keep their versions the ones `react-markdown` resolves to, or the page ships two parsers). Spaces is a beta API, so `@atproto/lex-space` is touched only by `packages/web/src/platform/space-records.ts`. No bundler dependency: Bun bundles `src/index.html` itself, for the dev server and the build.
- **Tests**: `bun:test` in each package's `tests/` (`packages/core/tests`, `packages/tui/tests`, `packages/web/tests`); `bun test` from the root runs them all. Test fixtures live beside the tests that use them (`packages/core/tests/fixtures`, `packages/tui/tests/fixtures`). Core's test helpers are importable from the TUI's tests as `@scribe/core/testing/<file>` (core's `"exports"` maps `./testing/*` to `./tests/helpers/*`): the memory backend, the `ScribeFs` contract, and the store contract. No lint or formatter. CI (`.github/workflows/ci.yml`) runs the type check and tests on every push and PR. Headless UI tests share `packages/tui/tests/helpers/renderer.ts` (`setupRenderer` + `wait`; Ctrl+C is left to the app, as `index.ts` does: OpenTUI's own default quits); destructure it in `beforeEach` so tests keep referring to bare `renderer`/`keys`/`captureCharFrame`/`renderOnce`. Its `cellAt(text, columns?)` returns the fg/bg of the cell where `text` starts — use it for color assertions rather than walking `captureSpans` by hand. After anything that writes a file, wait with its `saved()` (until no "Saving…" is on screen) or `shown(text)`, which return the frame, never a fixed `wait`: a save is flushed to the disk, and a slow one outlasts any guess, then breaks the tests after it too.

## Common commands

```bash
# Install dependencies
bun install

# Run the app (interactive terminal UI)
bun run start        # = bun packages/tui/src/index.ts

# Watch mode during dev
bun run dev          # = bun --watch packages/tui/src/index.ts

# Type check (no emit; tsconfig.base.json sets "noEmit": true): core's source
# with web types only, core's tests with Bun's, the TUI, then the web app's
# source (browser types only) and its tests and scripts (Bun's)
bun run typecheck    # = tsc -p packages/core, -p packages/core/tsconfig.test.json, -p packages/tui, -p packages/web, -p packages/web/tsconfig.test.json

# Web app (packages/web): dev server on http://127.0.0.1:8101 with hot reload,
# and the production build into packages/web/dist (set SCRIBE_WEB_ORIGIN to
# the https address it will be served from to also write client-metadata.json)
bun run web
bun run build:web

# Rebuild the web app's pixel art (packages/web/src/assets) and the README's logo
# (docs/logo.gif) after editing packages/web/art or the campfire
bun run sprites

# Run tests (store unit tests + headless UI flow test)
bun test

# Build a standalone binary for this machine into dist/ (from packages/tui/src/index.ts)
bun run build
```

## Releasing

Releases are standalone binaries built with `bun build --compile`. To cut one: bump `version` in the root `package.json` (the packages carry no version), add the matching `## <version>` entry to `CHANGELOG.md`, merge, then push a `v<version>` tag. `.github/workflows/release.yml` re-runs the checks, builds every platform, and opens a **draft** GitHub Release with the changelog entry as notes; publishing the draft is a manual step. The workflow fails if the tag and the root `package.json` disagree or the changelog entry is missing.

- OpenTUI's native library lives in a per-platform optional package (`@opentui/core-<os>-<cpu>`). Cross-compiling needs the *target's* package installed (`bun install --os=<os> --cpu=<cpu>`, run from the root so it covers every workspace), which is why each build job installs separately.
- `bun build --compile` embeds the native library, the tree-sitter worker, and the grammar assets on its own — no extra entrypoints or `OTUI_*` defines are needed as of `@opentui/core` 0.5.1. If highlighting ever breaks only in the binary, that is the first thing to recheck.
- The release workflow signs both macOS binaries ad hoc (`codesign --force --sign -`) and verifies them before packaging: `bun build --compile` leaves the x64 one with Bun's own signature, broken by the code added to it. That is why they build on a macOS runner.
- Always test a binary from **outside** the repo, or it can quietly resolve files from `node_modules`.

## TypeScript / Bun specifics

- `tsconfig.base.json` (root) holds the compiler options and targets Bun: `"types": ["bun"]`, `"module": "Preserve"`, `"moduleResolution": "bundler"`, `"noEmit": true`. `packages/tui/tsconfig.json` extends it and includes `src` and `tests`. Core has two: `packages/core/tsconfig.json` checks **only `src`**, with `"lib": ["ESNext", "DOM"]` and `"types": []` — so a `Bun.`/`process.`/`node:` use in core's source fails to type-check, not just the guard test — and `packages/core/tsconfig.test.json` checks `src` + `tests` with Bun's types (the tests use `bun:test`, `node:fs` for fixtures, and `Bun.markdown`). The root `typecheck` script runs all three, and the web app's two (`packages/web/CLAUDE.md`).
- Strict mode is on, including `noUncheckedIndexedAccess` and `noImplicitOverride`.
- Imports use `.ts` extensions (e.g., `./ui.ts`, `./consts.ts`); this is required by `allowImportingTsExtensions`.

## Where the rest is

Each package has its own notes: per module, what it is for, the rules that hold it together, and what has gone wrong before. Claude Code loads them when it works in that folder; read them yourself before changing a package from outside it, and put new notes there rather than here.

- `packages/core/CLAUDE.md`: the host interfaces ("Platform seams"), chats, agents and tools, the provider client, names, ScribeBench's engine, maps and PDFs, and the store.
- `packages/tui/CLAUDE.md`: start-up, print mode, screens, components, the settings file, the debug log, and OpenTUI's gotchas.
- `packages/web/CLAUDE.md`: storage in the account's Space, sign-in, model access and keys, uploads, screens and styles, art and fonts, the dev server and its tools, and deploying.

`packages/core/tests/repo-rules.test.ts` checks the rules that text can show: which file may import what, that these notes name files that exist, and that nothing is exported for tests alone.

## Gotchas

- The app is an interactive TUI. In a non-TTY context it prints a message and exits 1 (`packages/tui/src/cli.ts`) rather than hanging — unless run with `-p`, which needs no terminal. To try a prompt or tool change end to end without the UI, use `bun packages/tui/src/index.ts -p "..."` (with `SCRIBE_CONFIG_DIR` pointing at a scratch config if it shouldn't touch real campaigns); note it calls the configured provider for real.
- `bun run` without a script name is not configured; use `bun run packages/tui/src/index.ts` or `bun packages/tui/src/index.ts`.
