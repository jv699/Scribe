# Architecture audit

Started 2026-12-23, against `main` at `180f039` (PR 83 merged). This file is the
working record: the rules the code is held to, what was found, and what was
decided and fixed. Delete this file once every finding is closed.

## Checklist

1. **Right layer.** Rules and behavior live in `packages/core`; the apps own
   layout, input and host access. Nothing in core knows which app it is in.
2. **One owner per rule.** A decision (what counts as a conflict, when a save is
   needed, what a command does) is made in one place and called from the others.
3. **Generic where it needs to be.** Code doing the same job in two places is
   shared. Code that only looks alike stays apart: no sharing for its own sake,
   and no option or interface with a single real use.
4. **Honest interfaces.** A type fits every caller without casts, placeholder
   values or fields only one host understands. Host needs arrive through
   `core/src/platform`.
5. **Errors have a kind.** Callers branch on error types, not message text.
   Failures reach the user or the log; none vanish by accident.
6. **State has one home.** No copies that can drift, clear ownership and
   cleanup, and async work that can't land on a screen that has moved on.
7. **Modules do one job.** Size alone isn't a finding; several unrelated reasons
   to change is.
8. **Risk is tested.** Behavior that could lose data, spend money or leak a key
   has a test that would fail if it broke.
9. **Docs match code.** `CLAUDE.md` and the plans describe what is there.

The locked decisions in `PLAN.md` and `PLAN-WEB.md` are not up for change. Where
one causes a problem, it is recorded as a note, not a fix.

## Ranking

- **High**: can lose data, spend money, leak something private, or will force
  the same change in several places again soon.
- **Medium**: makes ordinary changes slower or riskier.
- **Low**: tidy-up.

Effort is S (under an hour or so of change), M (one pull request) or L (several).

## Findings

Five area reviews and a comparison of the two apps. Every High finding was checked
by the lead, by running it or by reading the code, as each row says.

### Summary

The structure holds: core stays platform-free, both apps share one chat
controller, one set of tools and one store, and there is little copied code. The
problems sit at the edges, in four patterns:

1. **Writes that don't check what the person or model last saw:** S1, S3, S4, S5,
   X1, X4, M3.
2. **State that outlives what it describes:** C1, C3, M2, W3.
3. **Failures that look like "nothing there" or "done":** S2, C5, M7.
4. **Screens that let go of typed text too early:** X2, W1, W2.

45 separate findings (S6 repeats X4): 13 High, 16 Medium, 16 Low. C8 and T8 were found while fixing the others.

**High:** S1, S2, S3, S4, S5, C1, C3, C8, X2, W1, W2, M1, M2.

### Order of work

The High findings came first, in five pull requests, tests included. All are in
`main`. The rest followed.

| PR | Work | Findings | Status |
|---|---|---|---|
| 1 | Storage | S2, S3, S4 (with part of S8 and S9) | Fixed |
| 2 | Keys and `/clear` | M1, M2, C1 (with C2) | Fixed |
| 3 | Save conflicts | S1, S5 | Fixed |
| 4 | Terminal | X2, C3 | Fixed |
| 5 | Web | W1, W2 (with C8) | Fixed |
| 6 | Shared conflict handling, terminal write safety | X4 (S6), X1, S7 | Fixed |
| 7 | Chat and tools | C5, C6, C7, half of C4 | Fixed |
| 8 | Settings and logging | M3, M6, M7, M8, M9 | Fixed |
| 9 | Terminal | T2, T1, T3-T8, X5, rest of S8 | Fixed |
| 10 | Web | W3-W6, X3, M10 | Fixed |
| 11 | Interrupting a reply | none (decision D5) | Built |
| 12 | Structure | rest of C4, M4, M5 | Fixed |
| 13 | Unsent prompts, and quitting while a reply is running | none (decisions D9, D10) | Built |
| 14 | Docs, unused exports, and checks that keep the rules | rest of S9, N1-N3 (decision D12) | Done |

PRs 1 to 3 go in order, since they share core files. 4 and 5 can run side by side.
A lower finding joins one of these only when a High fix needs it.

A finding's row says **Fixed** once its fix is in, with what was done. "Fix:" in the
other rows is still a proposal.

That is everything in this audit. What is left is outside it: designing session
reporting's return (D12), and running the extended `/live-check` signed in (S9).

### Cross-app comparison

| # | Finding | Impact | Effort | Evidence |
|---|---|---|---|---|
| X1 | **Terminal: an outside edit blocks campaign saves until the campaign is reopened.** The workspace keeps the campaign it loaded on opening (`tui/src/index.ts`, `showCampaignWorkspace`). After `campaign.md` changes elsewhere, Story and Settings show the old text and refuse every save with "reload before saving", but the terminal has no reload. The web re-reads when a view opens and offers Reload (`web/src/campaign/panes.ts`). **Fixed (PR 6):** `rereadCampaign` and the wording of a conflict (`conflictMessage`) are in core and used by both apps. The terminal reads the campaign again as a view opens, and a save or removal refused because of someone else's change asks "Reload" or "Not now", which keeps what was typed. Characters get the same. | Medium | M | Reproduced in the real screens; now tested there |
| X2 | **Terminal: a refused New Campaign loses what was typed.** The dialog closes before the campaign is created (`tui/src/components/campaign-dialog.ts`, `submit`), so a background with a `##` heading is refused and the text is gone. The web form stays open. **Fixed (PR 4):** the form closes only once the campaign exists; until then it keeps what was typed and says why. New Session shares the form and the fault, and got the same fix. | High | S | Reproduced in the real app; now tested, and checked there |
| X3 | **Web: `/thinking` sticks after a failed save.** `ThinkingSetting.set` promises the change holds until restart even when saving fails. The terminal does that; the web's `updateSettings` (`web/src/ui/App.tsx`) applies only what was saved, so the notice is wrong and the next `/thinking` changes nothing. **Fixed (PR 10):** the web's settings have one owner (`AccountSettings`), which uses such a change at once, keeps it when its save fails, and sends it with the next save. | Low | S | Reproduced with the real command and each app's `set` logic copied; now tested, and checked in a browser |
| X4 | **Conflicts are recognized by wording.** Three store checks throw a plain `Error` saying "changed on disk; reload before" (`store/campaigns.ts`, `store/characters.ts`), and the web matches that text with a regular expression. **Fixed (PR 6):** all three throw `ConflictError`, and the web's own `isConflict` is gone. | Medium | S | Read; now tested |
| X5 | **Terminal: leaving the Drafting Table doesn't say the conversation will be lost.** The web asks in those words; the terminal says only "Press Escape again to go back". **Fixed (PR 9):** once there is a conversation, the first Escape says it isn't saved, and the second gets longer to follow. | Low | S | Read; now tested |

**Shared already, and sound:** the chat controller, prompts and tools, slash
commands, completions, campaign edit rules, and print mode's chat set-up.

**Alike but rightly separate:** the campaign panes. Little of their text repeats
(at most 14 matching lines within a file, 10 between the apps); what is left is
layout, focus and React state. The missing shared piece is X1 and X4, not the
panes themselves.

### Storage

S1 to S5 can each lose user data. All were reproduced twice, by the reviewer and
again by the lead, with the real store code on the memory backend or the fake
Space. Nothing was run against a real account.

| # | Finding | Impact | Effort | Evidence |
|---|---|---|---|---|
| S1 | **A refused chat save overwrites the other conversation on the next message.** `saveChatLog` (`core/src/store/chat-log.ts`) reads the version as it saves, so it can't tell the log changed since this chat loaded it. On the web, with one session open in two tabs, the first save is refused with a notice and the second replaces the other tab's messages silently. The terminal and print mode replaced on the first save. **Fixed (PR 3):** each open chat remembers the version it loaded or last saved (`openChatLog`). When the conversation was changed elsewhere, that chat can't save, send or clear until it is reloaded (`/reload`, or a button on the web), as D1 says. The web lists the account again when a campaign or the Drafting Table opens (D11). Left: the chat learns of the change only when it saves, so the reply just made there has to be copied by hand; and the web's one-request gap (see S3). | High | M | Reproduced; now tested on every backend |
| S2 | **A chat log that fails to load looks empty, and the next message replaces it.** `loadChatLog` turns every read error into an empty conversation. On the web a log over 256 KiB is a download, so one network failure is enough. **Fixed (PR 1):** only a missing log, or something there Scribe won't open and won't replace, reads as empty. Any other failure is shown and the chat doesn't open; the web offers Try again there, with the session's delete button still in reach. | High | S | Reproduced; now tested on every backend |
| S3 | **Two sessions can get the same number.** `createSession` numbers from the campaign in memory and writes the file before moving the counter on. Two windows, two tabs, or a retry after a failed request all do it. Twins share one conversation, and `update_session_notes` writes to the first. **Fixed (PR 1):** the number is claimed in `campaign.md` first (`claimSessionNumber`), above any session already there; a lost race takes the next. A create that fails half-way skips a number. Left: on the web, two devices claiming within about one request of each other can still match, since Spaces has no compare-and-swap. Sessions that already share a number are not repaired. | High | S-M | Reproduced, wrong-session write included; now tested on every backend |
| S4 | **Deleting on the web can trash an old copy and lose the newer one.** `move` (`web/src/platform/atproto-fs.ts`) writes the copy this tab last listed and deletes whatever the server has. Another device's later edits are then nowhere. **Fixed (PR 1):** `move` reads the record again and moves what is there now. Left: the same one-request gap as S3. | High | S | Reproduced for a session and a character; now tested, short and long files |
| S5 | **The agent can overwrite hand edits to a plan or session notes.** Both writes replaced the whole body without checking it is what the model last read. **Fixed (PR 3):** they compare the file with the text the model last read or wrote, and refuse with "read it again" when it differs, as D2 says. Notes the model hasn't read in that turn are refused too. | High | S-M | Reproduced for both; now tested |
| S6 | **Conflicts are signalled two ways.** Same as X4. **Fixed (PR 6).** | Medium | S | Read |
| S7 | **Terminal: a checked write isn't safe against a second write or a crash.** It empties the file, then writes (`tui/src/platform/node-fs.ts`). Two at once both succeeded in 195 of 200 tries, and 81 left mixed text. No ordinary flow inside one app does this; two windows, or the app beside `scribe -p`, can. A crash at the wrong moment would leave the file empty or cut short. **Fixed (PR 6):** a checked write goes to a temporary file that is renamed over the old one, as D3 says, so a crash leaves one or the other whole; permissions, and Finder tags on a Mac, are kept. Changes inside one app run one at a time. Left: two processes saving within half a millisecond of each other can both succeed, and the later one wins, whole (before: 166 of 300 such pairs left mixed text; now none). Closing that needs lock files, which a crash can leave behind. Creating a new file isn't covered: a crash then can leave it cut short. | Medium | S | Race reproduced and measured before and after; now tested |
| S8 | **Sessions, characters and campaigns choose a free name their own way,** trying once where the other stores move to the next name. Creating "strahd" beside "Strahd" on a Mac always fails with a raw error. **Fixed (PR 1 for sessions, PR 9 for the rest):** characters use `createUniqueMarkdown`, and a campaign, whose folder is what must be free, tries the next name the same way. Names that differ only in letter case count as the same everywhere, on the web too. | Low | S | Campaign case reproduced; now tested |
| S9 | **Test gaps behind S1 to S4:** the fake Space can't lose a reply after saving, or write a large file from another device, and `/live-check` never moves a large file. **Fake Space fixed (PR 1).** **`/live-check` extended (PR 14):** it now moves a large file and reads it back, and a test does the same on the fake Space. Left: running it, which needs a real account. | Low | S | Read |

### Chat and agent

"Reproduced" means the lead reran the reviewer's probe against the real core code
with a scripted model.

| # | Finding | Impact | Effort | Evidence |
|---|---|---|---|---|
| C1 | **After `/clear`, `/save` writes the new plan over the old one.** The active plan lives beside the controller, and nothing resets it on a clear. Plan an abbey, save, clear, plan a heist, save: `abbey.md` holds the heist, with no copy of the abbey. Both apps. **Fixed (PR 2):** the controller reports a clear (`onClear`), and both Drafting Tables drop the active plan and its title through `setActivePlan`. | High | S | Reproduced; now tested, and checked in both apps with a scripted model |
| C2 | **Web: confirming Clear after sending a message brings the history back.** The prompt stays usable under the Clear question. When the turn ends, the old conversation is saved again and the screen shows nothing. **Fixed (PR 2):** the controller refuses to clear while a turn runs. It joined C1 because a turn finishing after a clear could make its plan the active one again. | Medium | S | Controller reproduced, now tested; web screen read |
| C3 | **Terminal: reopening a session before its turn finishes can lose the result.** The reopened chat never learns the old turn saved, so its next save replaces the reply. **Fixed (PR 3 and PR 4):** PR 3 has that save refused. Now a session chat left while Scribe is working or waiting on an answer is kept (`tui/src/screens/session-chats.ts`) and is what the session opens on, as D4 says. | High | M | Reproduced; now tested, and checked in the real app with a scripted model |
| C4 | **The controller has a second way to run a turn that no app uses.** The plain path (no tools) runs only in tests, so turn changes are made twice. **This half is fixed (PR 7):** every turn runs the agent loop. Fixed prompt options had one user, the terminal Drafting Table, which therefore missed edited instructions until reopened. **Now fixed (PR 12):** `loadTurnContext` is the one way in, and the Drafting Table reads its prompt before every message as the other chats do. | Medium | M | Read; now tested |
| C5 | **An empty or cut-off reply counts as finished.** Nothing reads `finish_reason`. An empty reply shows nothing, is saved, and is sent with every later request; a cut-off one looks complete, and ScribeBench marks it done. **Fixed (PR 7):** the reason a reply ended is read. An empty one is an error that says why, isn't kept, and one in an older conversation is no longer sent. A cut-off one is marked, on screen in both apps, in the saved conversation, in print mode and in ScribeBench (D7). A tool call the reply was cut off in isn't run, and the model is told. | Medium | M | Reproduced, now tested; that some providers refuse empty messages is assumed |
| C6 | **Whether a tool failed is read from its text,** in `loop.ts` and `headless.ts`, and `export_pdf` hides its failures from it. **Fixed (PR 7):** the loop passes the outcome (`onToolEnd`), and `export_pdf` throws like any other tool. | Low | S | Read; now tested |
| C7 | **Small ones:** the answer to a question with a line break is missing from the transcript; context use stays after `/clear`; replies that finish before prices load are never counted in the cost; `ToolContext.session` is read by no tool. **Fixed (PR 7),** all four; a cost is now shown even before the context use is known. | Low | S | First three reproduced, now tested |
| C8 | **Text typed just after sending is dropped.** The prompt is emptied when the turn starts, not when Enter is pressed, so what is typed while the turn is prepared goes too. Both apps. Found while fixing W2. **Fixed (PR 5):** only what was sent is taken out. | High by the scale, small in practice | S | Reproduced; now tested |

This review found S2 and S5 independently, and reproduced S5 for session notes as
well as plans.

### Models, settings, keys and ScribeBench

| # | Finding | Impact | Effort | Evidence |
|---|---|---|---|---|
| M1 | **Terminal: a key pasted into `apiKeyEnv` in the config file is logged and printed.** Only the forms check the field. Plain `--debug` logs it whole, in the log documented as safe to attach to a bug report. **Fixed (PR 2):** a value that can't be a variable's name is dropped when the config loads and reported without being quoted: on the menu, or as print mode's refusal. The log names only variables that are set, which also covers keys no pattern recognizes. Left: a key of an unrecognized shape can still be shown on the user's own screen, as the name of a variable that isn't set. | High | S | Reproduced with a fake key; now tested through the real entry point |
| M2 | **Web: the pasted key can be sent to another provider.** The tab doesn't record which address the key was for. If another device changes provider, this tab can send the old key and the chat to the new address. Typing a new address in the form also lists its models with the old key. **Fixed (PR 2):** each key is held with its address, and core asks for a key by address, so no request elsewhere can get it. The form's key field empties when the address changes. | High | S-M | Two-device case reproduced; now tested, and the form checked in a browser over fake storage |
| M3 | **Terminal: saving Settings overwrites the whole config file,** dropping hand edits made since startup and replacing a broken file. (It is also emptied and then written, as S7's files were; it may be a link to a file kept elsewhere, which a rename would replace.) `/effort` and `/thinking` already change only their own key. **Fixed (PR 8):** Settings writes only what was changed on its screen, and refuses a file broken by hand. Every config save is now crash-safe, and goes through a link to the file it points at. | Medium | S | Reproduced; now tested |
| M4 | **`Settings` makes every host carry the terminal's folders,** which core only parses. **Fixed (PR 12):** core's `Settings` holds only what every host has. The terminal adds its folders in `TerminalSettings`, and the web's placeholder folders are gone. | Medium | M | Read; now checked by the types |
| M5 | **ScribeBench has a second version of the chat's transcript model.** The two have begun to differ. **Fixed (PR 12):** both keep their transcript in one `TranscriptRecorder` (`core/src/chat/recorder.ts`), and the terminal draws both with one function. ScribeBench gains the row shown while a model writes a tool call. See decision D6. | Medium | M | Read; now tested |
| M6 | **Web: opening a chat before choosing a provider contacts OpenAI,** which the privacy page doesn't mention. No key or campaign text is sent. **Fixed (PR 8):** nothing is listed until a provider is chosen. | Medium | S | Reproduced; now tested |
| M7 | **Two ways to log an error, and the older one can log campaign text.** `logError` always writes the message; `errorFields` is careful. A failed bench save logs a folder named after the prompt. **Fixed (PR 8):** `logError` is gone, and `errorFields` is the one way to log an error. It now gives the system's code (`ENOENT`) too. The terminal's log of an uncaught error also held its stack, which opens with the message; it keeps only the frames, as the web's did. | Medium | S | Bench case reproduced; now tested |
| M8 | **Listing models has no time limit,** so a hung `/models` leaves a ScribeBench model stuck on "checking". **Fixed (PR 8):** a listing gives up after 20 seconds, body included. | Low | S | Read; now tested |
| M9 | **A password inside a base URL is accepted,** saved, and written to bench results. **Fixed (PR 8):** refused, as is anything after a `?` or `#`, and neither print mode nor a "Couldn't reach" error repeats what such an address holds. Neither worked for chats: requests carry their own `Authorization`, and add their path at the end. | Low | S | Reproduced; now tested |
| M10 | **Small ones:** the web chat header can name a model it isn't using; "Connected" survives a changed key; terminal wording is the default advice in core; two identical provider builders; quitting as a bench run ends can lose its result file. **Fixed (PR 10):** a chat moves to the model the settings name and shows that one; a changed key clears the verdict; each app installs its own advice; one builder, `createProvider`; quitting waits for the result files. | Low | S | Read; now tested, the verdict checked in a browser |

### Web app

| # | Finding | Impact | Effort | Evidence |
|---|---|---|---|---|
| W1 | **When the sign-in ends, unsaved text is destroyed, even the text being saved.** Any session end replaces the page with the sign-in screen (`web/src/ui/App.tsx`). The sign-in library reports the end before the failed save returns, so a long story edit goes with it. `PLAN-WEB.md` says to keep the draft. **Fixed (PR 5):** as D8 says. When a sign-in expires or is revoked, a page holding unsaved text stays up under a notice: a campaign view's edits, a new campaign's form, a prompt not sent, a reply cut off, the Drafting Table's conversation. The chat stops, and nothing more is asked of the account. A sign-out in any tab still clears every tab at once. | High | M | Reproduced in the app over a stand-in sign-in and account; its rules are tested, the screens checked by hand |
| W2 | **Text typed while a campaign view is saving is dropped.** Buttons are disabled during a save, but the fields aren't, and the editor then closes. All three editors. **Fixed (PR 5):** a field takes no text while its form saves, in the editors and in the New campaign and New session forms. It didn't need W4's shared hook, which stays open. | High by the scale, small in practice | S | Reproduced in a browser, and checked there |
| W3 | **Leaving is one question but several mechanisms.** Signing out or closing the tab right after leaving a chat can cut off its last save, though the app says the work is kept. The New campaign form is never asked about (since PR 5 it does survive an expired sign-in). **Fixed (PR 10):** one registry, `OpenPage`, holds what the open page would lose, its chat, and every save still on its way. Closing the tab warns while there is one, signing out waits for them (10 s at most), and New campaign asks. | Medium | M | Read; now tested, and checked in a browser |
| W4 | **The three campaign editors repeat one save, conflict and reload flow.** **Fixed (PR 10):** one `useEditor` hook; each view keeps its fields, store calls and wording. | Medium | S-M | Read; the flow is tested, the views checked in a browser |
| W5 | **Links in replies, plans and the story open in the same tab,** which leaves the app and forgets the key. **Fixed (PR 10):** web links open in a new tab; any other link is only its text. | Medium | S | Markup reproduced; now tested |
| W6 | **Small ones:** the plan reader's Reload doesn't check the account for changes; signing out at one narrow moment can bring the signed-in screen back; settings are saved through two paths; `isSettled` in `sources/queue.ts` is unused. **Fixed (PR 10):** all four. | Low | S | Read; the first two checked in a browser |

This review also found S1, X4, C2, M2 and part of M10 independently. It adds one
route to M2: the form puts a new key in memory before the save succeeds, so after
a failed save the new key can go to the old provider. For S1 it adds a second
part: list the account again when a campaign or the Drafting Table opens.

**Tests.** W3, W4 and what happens when a session ends are in plain modules since
PR 10, which `bun:test` covers with no new dependency. The rest of the session
steps in `App.tsx`, and the screens themselves, are still checked only by hand. A
DOM library isn't recommended yet.

### Terminal app

The review found X1, X2 and C3 independently.

| # | Finding | Impact | Effort | Evidence |
|---|---|---|---|---|
| T1 | **If the campaigns folder can't be read, there is no menu and no way to Settings,** where the folder could be changed. `navigate` handles a failure by opening the menu, which fails the same way. Also, of two overlapping navigations the last to finish wins. **Fixed (PR 9):** the menu shows without the campaigns and says why, and the last navigation asked for wins. A folder that couldn't be made at all (an unplugged drive) stopped the app before the menu; it no longer does, nor does it keep other settings from being saved. | Medium | S | Startup case reproduced by the reviewer; now tested |
| T2 | **Navigation and app wiring can't be tested, so the tests use a copy.** Importing `index.ts` starts the app, so `ui.test.ts` holds its own version of the navigation. X2 and T1 sit in the part the copy leaves out. **Fixed (PR 9):** `tui/src/app.ts` holds everything after start-up, and `ui.test.ts` runs it instead of its copy. | Medium | M | Read |
| T3 | **Escape during a Settings save leaves its question on top of the next screen.** **Fixed (PR 9):** nothing is asked while a save is under way. | Low | S | Reproduced; now tested |
| T4 | **The two suggestion lists have drifted.** Long names wrap in the `@` list but not in the Settings one. **Fixed (PR 9):** the rows are shared (`tui/src/components/suggestion-rows.ts`); what each list suggests, and its keys, stay its own. | Low | S-M | Reproduced; now tested |
| T5 | **Returning to an open question leaves the sidebar focused,** so keys go to both. **Fixed (PR 9):** the question takes the focus itself. | Low | S | Reproduced; now tested |
| T6 | **ScribeBench shows nothing while it indexes new PDFs,** so Run looks broken. **Fixed (PR 9):** it says it is getting ready, and Escape leaves. | Low | S | Read; now tested |
| T7 | **Small duplications:** ScribeBench rebuilds the shared quit question; both apps look up a model's name and prices, and only the web remembers the list. **Fixed (PR 9):** `makeQuitGuard` takes the question to ask, and both apps look models up through core's `provider/model-info.ts`, which remembers the list. | Low | S | Read; now tested |
| T8 | **A question opened by clicking a button doesn't have the keyboard.** The click focuses the button after the question has taken the focus, so Tab and Enter act on the button behind it first; Escape and the mouse work. Found while testing X1. **Fixed (PR 9):** in `makeButton`, once; the menus' lists had the same fault and share the fix. | Low | S | Reproduced; now tested |

### Decisions

Decided 2026-12-23, each as recommended: D1, D2, D4, D8, D11. Decided 2026-12-25, as
recommended: D3, D6, D7, D9, D10, D12; and D5, in another form than recommended.

- **D1 (S1). Decided.** When a conversation changed elsewhere: refuse every save until it
  is reloaded, with a Reload action (recommended), or keep both copies.
- **D2 (S5). Decided.** When notes changed during a turn: refuse and have the model read
  them again (recommended), or put the replaced version in the trash.
- **D3 (S7). Decided.** Terminal writes: write a temporary file and rename it, which
  survives a crash (recommended), or keep writing in place, which keeps the same
  file on disk.
- **D4 (C3). Decided.** Leaving a terminal chat mid-turn: keep the running chat and return
  to it on reopening (recommended), or stop the turn as the web does.
- **D5. Decided.** Neither app could stop a turn without leaving or quitting. Rather
  than a stop command (recommended): Escape twice while Scribe is replying
  interrupts it and stays in the chat, in both apps, with a Stop button as well on
  the web. In the terminal, leaving with the reply carrying on is now `/back` or
  the sidebar. Built in PR 11.
- **D6 (M5). Decided.** Share the transcript recorder after the fixes (recommended), or
  wait until transcripts next change. Built in PR 12.
- **D7 (C5). Decided.** In ScribeBench, a cut-off reply gets its own status, rather than
  counting as done with a mark. Built in PR 7.
- **D8 (W1). Decided.** When the sign-in expires with unsaved text: keep the page up for
  copying (recommended), but clear it at once after a sign-out in another tab,
  since that may be a shared computer.
- **D9. Decided.** A prompt typed but not sent is lost on leaving a web chat, or an idle
  terminal one. Keep it for the session in memory (recommended), or leave it. Built in
  PR 13: on the web it goes with the sign-in, since that may be a shared computer.
- **D10. Decided.** Ctrl+C in the terminal while a reply is running behind another view, or
  since PR 4 in a session that isn't open, quits at once. Ask first, as
  ScribeBench does (recommended), or leave it. Built in PR 13,
  for the menu's Quit too.
- **D11 (S1). Decided.** When the web picks up other devices' changes: on opening a
  campaign or the Drafting Table (recommended), or only with a Refresh button.
- **D12 (N1). Decided.** Session reporting: correct the README now and design its return
  separately (recommended), or bring it back as part of this work. README and
  `PLAN.md` corrected in PR 14.

### Notes

- **N1.** Session reporting has a full back end (report agent, prompt,
  `append_campaign_summary`, `setSessionStatus`) and no screen in either app.
  `PLAN.md` says this is deliberate while the workflow is redesigned, but its
  roadmap still marks it done and the README describes it as working. Until it
  returns, the Story So Far grows only by hand. **Corrected (PR 14):** both say so,
  and `CLAUDE.md` says the back end is parked, not dead.
- **N2.** Four exports have no use outside tests, apart from the parked report
  code: `providerReady`, `clearChatLog`, `toolNames`, `CORE_ONESHOT_PROMPT`. The
  models review adds `listModels` in `provider/openai.ts`. **Removed (PR 14)**, with
  `CORE_ONESHOT_UNATTENDED_PROMPT`, which nothing used at all. A test now fails on
  an export that only tests use, but for a short list with reasons.
- **N3.** 21 lines of `CLAUDE.md` hold 56,000 of its 131,000 characters. The file
  names it mentions in code marks all exist. **Split (PR 14):** by then the file was
  149,000 characters, all loaded in every session. Each package now has its own
  `CLAUDE.md`, loaded when that package is worked on, and the root one keeps what
  holds everywhere (12,000). The longest entries are broken into parts, and a test
  checks that the source files the notes name exist.
