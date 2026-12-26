import { createCliRenderer } from "@opentui/core";
import { errorMessage } from "@scribe/core/format.ts";
import { DEFAULT_NAMES_KEY_ENV } from "@scribe/core/names/behind-the-name.ts";
import { apiKeyFrom, hostOf, resolveProvider } from "@scribe/core/provider/openai.ts";
import { startApp } from "./app.ts";
import { logsDir, parseCli } from "./cli.ts";
import { EXIT_FAILED, PIPED_WAIT_MS, readPiped, runPrint } from "./headless.ts";
import { configureLogging, errorFields, log, loggingEnabled, logLevelFrom, stackFrames } from "./log.ts";
import { installNodePlatform } from "./platform/index.ts";
import { loadSettingsWithStatus } from "./platform/settings-file.ts";
import { theme } from "./theme.ts";
import { VERSION } from "./version.ts";

// Core reads keys and logs only through what the host installs.
installNodePlatform();

// Answer --help/--version and refuse non-terminals before taking over the screen.
const cli = parseCli(Bun.argv.slice(2), process.stdout.isTTY === true && process.stdin.isTTY === true);
if (cli.kind === "exit") {
  (cli.exitCode === 0 ? console.log : console.error)(cli.output);
  process.exit(cli.exitCode);
}

const logLevel = logLevelFrom(Bun.argv.slice(2), process.env);
const logFile = configureLogging({ level: logLevel, dir: logsDir() });
// Said now, while the terminal is still ours to print to.
if (logLevel !== "off" && !logFile) console.error(`Couldn't start the debug log in ${logsDir()}; continuing without it.`);

// Before the renderer takes the terminal, so a failure can be read.
const loaded = await loadSettingsWithStatus().catch((error: unknown) => {
  console.error(`Scribe couldn't start: ${errorMessage(error)}`);
  process.exit(1);
});
const { settings } = loaded;

// Print mode never starts the renderer: one turn, printed, then exit.
if (cli.kind === "print") {
  // No OpenTUI here to catch these, so a stray error must end the run rather than leave it hanging.
  const fatal = (kind: string) => (error: unknown) => {
    log(kind, { ...errorFields(error), at: stackFrames(error) });
    console.error(`Scribe stopped: ${errorMessage(error)}`);
    process.exit(EXIT_FAILED);
  };
  process.on("uncaughtException", fatal("app.uncaught-error"));
  process.on("unhandledRejection", fatal("app.unhandled-rejection"));
  logStart(null);
  // Only names are at stake, so the run goes on; the provider's problem stops it (`keyProblem`).
  if (loaded.keyProblems.namesApiKeyEnv) console.error(loaded.keyProblems.namesApiKeyEnv);
  for (const problem of Object.values(loaded.folderProblems)) console.error(problem);
  const piped = process.stdin.isTTY
    ? ""
    : await readPiped(Bun.stdin.stream(), cli.prompt === null ? null : PIPED_WAIT_MS, (text) =>
        process.stderr.write(text),
      );
  let output: Promise<unknown> = Promise.resolve();
  const code = await runPrint(
    {
      prompt: cli.prompt,
      piped,
      output: cli.output,
      ...(cli.campaign !== undefined ? { campaign: cli.campaign } : {}),
      ...(cli.session !== undefined ? { session: cli.session } : {}),
    },
    {
      settings,
      configStatus: loaded.status,
      keyProblem: loaded.keyProblems.apiKeyEnv,
      // Writes keep their order, so the last one's callback means all of them are out.
      stdout: (text) => void (output = new Promise((resolve) => process.stdout.write(text, () => resolve(undefined)))),
      stderr: (text) => process.stderr.write(text),
      progress: process.stderr.isTTY === true,
    },
  );
  // process.exit drops whatever a pipe hasn't taken yet (a big answer into a
  // slow reader came out cut at 8 KiB), so wait for the last write to finish.
  await output;
  process.exit(code);
}

const renderer = await createCliRenderer({
  // Chat requires a second Ctrl+C to quit; other screens quit immediately.
  exitOnCtrlC: false,
});
renderer.setBackgroundColor(theme.background);

renderer.setTerminalTitle("Scribe");

logStart(`${renderer.width}x${renderer.height}`);

/** What a bug report needs to know about this setup: which key variables are set, never keys. */
function logStart(terminal: string | null): void {
  if (!logFile) return;
  const isSet = (name: string | undefined): boolean => !!apiKeyFrom(name);
  // A setting that names nothing may be a key pasted there by mistake, of a kind
  // `keyVarProblem` can't tell from a name, so only a variable that is set is named.
  const nameOf = (name: string | undefined): string | null => (!name ? null : isSet(name) ? name : "(names no set variable)");
  const provider = resolveProvider(settings);
  log("app.start", {
    version: VERSION,
    bun: Bun.version,
    platform: `${process.platform}-${process.arch}`,
    mode: terminal === null ? "print" : "ui",
    terminal,
    // Not the whole URL: its query or userinfo can hold a credential.
    host: hostOf(provider.baseUrl),
    model: provider.model,
    reasoningEffort: settings.reasoningEffort ?? null,
    apiKeyEnv: nameOf(settings.apiKeyEnv),
    apiKeySet: isSet(settings.apiKeyEnv),
    namesKeyEnv: nameOf(settings.namesApiKeyEnv),
    namesKeySet: isSet(settings.namesApiKeyEnv ?? DEFAULT_NAMES_KEY_ENV),
    campaignsDir: settings.campaignsDir,
    oneshotsDir: settings.oneshotsDir,
    sourcesDir: settings.sourcesDir,
    benchDir: settings.benchDir,
  });
  // Print mode has handlers of its own that end the run.
  if (terminal === null) return;
  // OpenTUI already catches these and keeps the app running, where they
  // vanish with the screen. Record them only: debugging must not change
  // what happens to an error, or it changes the bug being chased.
  const record = (kind: string) => (error: unknown) => {
    log(kind, { ...errorFields(error), at: stackFrames(error) });
  };
  process.on("uncaughtException", record("app.uncaught-error"));
  process.on("unhandledRejection", record("app.unhandled-rejection"));
}

await startApp(renderer, {
  loaded,
  onExit: () => {
    log("app.quit");
    // Only if it is still running: a failed write switches logging off.
    if (logFile && loggingEnabled()) console.log(`Debug log: ${logFile}`);
    process.exit(0);
  },
});
