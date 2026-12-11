import { join } from "node:path";
import { abbreviateHome, defaultConfigDir } from "@scribe/core/store/settings.ts";
import { VERSION } from "./version.ts";
import { LOG_RETENTION_DAYS } from "@scribe/core/log.ts";

/** Where debug logs go: beside config.json, so SCRIBE_CONFIG_DIR moves them too. */
export function logsDir(): string {
  return join(defaultConfigDir(), "logs");
}

const DEBUG_FLAGS = new Set(["--debug", "--debug=verbose"]);

export type OutputFormat = "text" | "json";
const OUTPUT_FORMATS: readonly OutputFormat[] = ["text", "json"];

/** `scribe -p`: one agent turn, printed, with no UI. */
export interface PrintOptions {
  /** Null when only piped input will make up the prompt. */
  prompt: string | null;
  /** A campaign name; with it the turn runs in a session's planning chat instead of the Drafting Table. */
  campaign?: string;
  /** A session number; omitted means the newest session. */
  session?: number;
  output: OutputFormat;
}

export type CliAction =
  | { kind: "exit"; output: string; exitCode: number }
  | { kind: "ui" }
  | ({ kind: "print" } & PrintOptions);

/** Options that only mean something with -p. */
const PRINT_OPTIONS = ["--campaign", "--session", "--output"] as const;

function helpText(): string {
  const configPath = abbreviateHome(join(defaultConfigDir(), "config.json"));
  const logsPath = abbreviateHome(logsDir());
  return [
    `Scribe ${VERSION} — a bring-your-own-model TTRPG campaign builder for the terminal.`,
    "",
    "Usage: scribe [options]",
    '       scribe -p "<prompt>" [--campaign <name> [--session <n>]] [--output text|json]',
    "",
    "Options:",
    "  -h, --help         Show this help",
    "  -v, --version      Show the version",
    "  --debug            Write a debug log (no campaign text) while Scribe runs",
    "  --debug=verbose    Also log shortened tool arguments and results",
    "",
    "Print mode (no UI):",
    "  -p, --print        Send one prompt to the agent, print its answer, and exit.",
    "                     Piped input is added below the prompt; pass - as the",
    "                     prompt to send only what is piped in.",
    "  --campaign <name>  Plan in that campaign's session instead of the Drafting Table",
    "  --session <n>      Which session (default: the newest)",
    "  --output <format>  text (the answer only) or json (answer, tools, usage)",
    "                     Exit codes: 0 done, 1 bad usage or setup, 2 provider or",
    "                     agent error, 3 the agent hit its tool-call limit.",
    "",
    "Run with no options to open the interactive UI.",
    "",
    `Settings:   ${configPath}`,
    "            Set SCRIBE_CONFIG_DIR to keep settings somewhere else.",
    `Debug logs: ${logsPath}/<date>.log, kept ${LOG_RETENTION_DAYS} days.`,
    "            SCRIBE_DEBUG=1 (or verbose) turns them on like --debug.",
    "Campaigns:  ~/Scribe by default; change it from the Settings screen.",
    "",
    "Scribe talks to any OpenAI-compatible API. Set the base URL, model, and the",
    "name of the environment variable holding your API key in Settings.",
  ].join("\n");
}

function usageError(message: string): CliAction {
  return { kind: "exit", output: `${message}\nRun "scribe --help" for usage.`, exitCode: 1 };
}

/** Decide what to run: an early exit (help, version, a usage error), the UI, or print mode. */
export function parseCli(args: readonly string[], isTTY: boolean): CliAction {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--version" || arg === "-v") return { kind: "exit", output: VERSION, exitCode: 0 };
    if (arg === "--help" || arg === "-h") return { kind: "exit", output: helpText(), exitCode: 0 };
  }

  let print = false;
  const values: Partial<Record<(typeof PRINT_OPTIONS)[number], string>> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (DEBUG_FLAGS.has(arg)) continue;
    if (arg === "-p" || arg === "--print") {
      print = true;
      continue;
    }
    const [name, inline] = arg.startsWith("--") && arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, undefined];
    const option = PRINT_OPTIONS.find((known) => known === name);
    if (option) {
      const next = inline === undefined ? args[i + 1] : undefined;
      // A flag after it means the value was left out, not that the flag is the value.
      const value = inline ?? (next !== undefined && !next.startsWith("-") ? (i++, next) : undefined);
      if (value === undefined || value.trim() === "") return usageError(`${option} needs a value.`);
      values[option] = value;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") return usageError(`Unknown option: ${arg}`);
    positionals.push(arg);
  }

  if (!print) {
    const printOnly = PRINT_OPTIONS.find((option) => values[option] !== undefined);
    if (printOnly) return usageError(`${printOnly} only works with -p.`);
    if (positionals.length > 0) return usageError(`Unexpected argument: ${positionals[0]!}`);
    if (!isTTY) {
      return {
        kind: "exit",
        output:
          'Scribe is an interactive terminal app and needs a real terminal. Use -p to run one prompt without it, or "scribe --help" for usage.',
        exitCode: 1,
      };
    }
    return { kind: "ui" };
  }

  if (positionals.length > 1) return usageError("Pass the prompt as one argument (quote it).");
  const output = values["--output"] ?? "text";
  if (!OUTPUT_FORMATS.includes(output as OutputFormat)) {
    return usageError(`--output must be one of: ${OUTPUT_FORMATS.join(", ")}.`);
  }
  let session: number | undefined;
  if (values["--session"] !== undefined) {
    if (values["--campaign"] === undefined) return usageError("--session needs --campaign.");
    session = Number(values["--session"]);
    if (!Number.isInteger(session) || session < 1) return usageError("--session must be a session number.");
  }
  // "-" is the usual "read standard input" placeholder: no prompt argument.
  const first = positionals[0];
  const prompt = first !== undefined && first !== "-" && first.trim() !== "" ? first : null;
  return {
    kind: "print",
    prompt,
    output: output as OutputFormat,
    ...(values["--campaign"] !== undefined ? { campaign: values["--campaign"] } : {}),
    ...(session !== undefined ? { session } : {}),
  };
}

/** The prompt print mode sends: the argument, then anything piped in below it. */
export function combinePrompt(prompt: string | null, piped: string): string | null {
  const parts = [prompt?.trim() ?? "", piped.trim()].filter((part) => part !== "");
  return parts.length > 0 ? parts.join("\n\n") : null;
}
