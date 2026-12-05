import { expect, test } from "bun:test";
import { combinePrompt, parseCli, type CliAction } from "../src/cli.ts";
import { VERSION } from "../src/version.ts";

function exitOf(args: string[], isTTY = true): Extract<CliAction, { kind: "exit" }> {
  const action = parseCli(args, isTTY);
  if (action.kind !== "exit") throw new Error(`expected an exit, got ${action.kind}`);
  return action;
}

test("no arguments in a terminal starts the app", () => {
  expect(parseCli([], true)).toEqual({ kind: "ui" });
});

test("--version and -v print the package version", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  expect(exitOf(["--version"])).toEqual({ kind: "exit", output: VERSION, exitCode: 0 });
  expect(exitOf(["-v"], false)).toEqual({ kind: "exit", output: VERSION, exitCode: 0 });
});

test("--help describes usage, print mode, and where settings live", () => {
  const exit = exitOf(["--help"], false);
  expect(exit.exitCode).toBe(0);
  expect(exit.output).toContain("Usage: scribe");
  expect(exit.output).toContain("config.json");
  expect(exit.output).toContain("SCRIBE_CONFIG_DIR");
  expect(exit.output).toContain("-p, --print");
  expect(exit.output).toContain("Exit codes");
});

test("an unknown option fails with a pointer to --help", () => {
  const exit = exitOf(["--nope"]);
  expect(exit.exitCode).toBe(1);
  expect(exit.output).toContain("--nope");
  expect(exit.output).toContain("--help");
});

test("a non-terminal fails instead of hanging, and points at -p", () => {
  const exit = exitOf([], false);
  expect(exit.exitCode).toBe(1);
  expect(exit.output).toContain("terminal");
  expect(exit.output).toContain("-p");
});

test("--debug and --debug=verbose start the app, and help says where logs go", () => {
  expect(parseCli(["--debug"], true)).toEqual({ kind: "ui" });
  expect(parseCli(["--debug=verbose"], true)).toEqual({ kind: "ui" });
  expect(exitOf(["--debug", "--nope"]).output).toContain("--nope");
  expect(exitOf(["--debug=loud"]).exitCode).toBe(1);
  const help = exitOf(["--help"], false).output;
  expect(help).toContain("--debug");
  expect(help).toContain("logs/<date>.log");
});

test("-p runs print mode without a terminal, defaulting to text output", () => {
  expect(parseCli(["-p", "Draft a heist"], false)).toEqual({ kind: "print", prompt: "Draft a heist", output: "text" });
  expect(parseCli(["Draft a heist", "--print", "--debug"], false)).toEqual({
    kind: "print",
    prompt: "Draft a heist",
    output: "text",
  });
});

test("-p with no prompt argument leaves it to piped input", () => {
  expect(parseCli(["-p"], false)).toEqual({ kind: "print", prompt: null, output: "text" });
  expect(parseCli(["-p", "   "], false)).toEqual({ kind: "print", prompt: null, output: "text" });
});

test("print options take a following or an = value", () => {
  expect(parseCli(["-p", "hi", "--campaign", "Curse of the Vale", "--session=3", "--output", "json"], false)).toEqual({
    kind: "print",
    prompt: "hi",
    campaign: "Curse of the Vale",
    session: 3,
    output: "json",
  });
});

test("-- ends the options, so a prompt can start with a dash", () => {
  expect(parseCli(["-p", "--", "-- a list item"], false)).toEqual({
    kind: "print",
    prompt: "-- a list item",
    output: "text",
  });
  // A --help after -- is prompt text, not a request for help.
  expect(parseCli(["-p", "--", "--help"], false)).toMatchObject({ kind: "print", prompt: "--help" });
});

test("a lone - means the prompt comes from the pipe", () => {
  expect(parseCli(["-p", "-"], false)).toEqual({ kind: "print", prompt: null, output: "text" });
});

test("a flag where a value should be is a missing value, not the value", () => {
  expect(exitOf(["--campaign", "-p", "hi"]).output).toContain("--campaign needs a value");
  expect(exitOf(["-p", "hi", "--output", "--campaign", "A"]).output).toContain("--output needs a value");
  // The = form can carry anything.
  expect(parseCli(["-p", "hi", "--campaign=-odd-"], false)).toMatchObject({ campaign: "-odd-" });
});

test("print mode refuses bad values", () => {
  expect(exitOf(["-p", "hi", "--output", "yaml"]).output).toContain("--output must be one of");
  expect(exitOf(["-p", "hi", "--campaign"]).output).toContain("--campaign needs a value");
  expect(exitOf(["-p", "hi", "--session", "2"]).output).toContain("--session needs --campaign");
  expect(exitOf(["-p", "hi", "--campaign", "A", "--session", "two"]).output).toContain("session number");
  expect(exitOf(["-p", "hi", "--campaign", "A", "--session", "0"]).exitCode).toBe(1);
  expect(exitOf(["-p", "one", "two"]).output).toContain("one argument");
});

test("print-only options and stray arguments need -p", () => {
  expect(exitOf(["--campaign", "A"]).output).toContain("only works with -p");
  expect(exitOf(["hello"]).output).toContain("Unexpected argument: hello");
});

test("piped input lands below the prompt", () => {
  expect(combinePrompt("Summarize", "notes\n")).toBe("Summarize\n\nnotes");
  expect(combinePrompt(null, "just the pipe")).toBe("just the pipe");
  expect(combinePrompt("just the prompt", "  \n")).toBe("just the prompt");
  expect(combinePrompt(null, "")).toBeNull();
});
