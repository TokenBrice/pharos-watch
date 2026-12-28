import { argv as processArgv } from "node:process";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  CliUsageError,
  parseCliInteger,
  parseStrictCliArgs,
  runCliEntrypoint,
  runDirectCli,
} from "../lib/cli-args.mjs";

describe("strict operator CLI arguments", () => {
  it.each([
    [["--unknown"], "Unknown option"], [["unexpected"], "Unexpected argument"],
    [["--name"], "argument missing"], [["--name="], "--name requires a non-empty value"],
    [["--name", "one", "--name", "two"], "may only be specified once"],
  ] as const)("rejects unsafe input %j", (argv, message) => {
    expect(() => parseStrictCliArgs(argv, { options: { name: { type: "string" } } })).toThrow(message);
  });

  it("rejects declared option conflicts", () => {
    expect(() =>
      parseStrictCliArgs(["--check", "--dry-run"], {
        conflicts: [["check", "dry-run"]],
        options: {
          check: { type: "boolean" },
          "dry-run": { type: "boolean" },
        },
      }),
    ).toThrow("--check and --dry-run cannot be used together");
  });

  it("parses bounded integers without accepting numeric prefixes", () => {
    expect(parseCliInteger("12", { name: "--attempts", min: 1, max: 20 })).toBe(12);
    expect(() => parseCliInteger("12oops", { name: "--attempts", min: 1 })).toThrow(
      "--attempts must be an integer",
    );
    expect(() => parseCliInteger("0", { name: "--attempts", min: 1 })).toThrow(
      "--attempts must be between",
    );
  });

  it.each([
    ["file:///not-the-entrypoint.mjs", false],
    [pathToFileURL(processArgv[1]!).href, true],
  ] as const)("runs %s only if invoked directly", async (importMetaUrl, direct) => {
    const action = vi.fn();
    const previousExitCode = process.exitCode;
    try {
      expect(runDirectCli(importMetaUrl, action)).toBe(direct);
      await Promise.resolve();
      expect(action).toHaveBeenCalledTimes(direct ? 1 : 0);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    { label: "success", action: async () => undefined, expectedExitCode: 0 },
    { label: "usage failure", action: async () => { throw new CliUsageError("bad option"); }, expectedExitCode: 2 },
    { label: "runtime failure", action: async () => { throw new Error("network down"); }, expectedExitCode: 1 },
  ])("maps $label to exit code $expectedExitCode", async ({ action, expectedExitCode, label }) => {
    const previousExitCode = process.exitCode;
    const stderr = { write: vi.fn() };
    try {
      process.exitCode = 0;
      await runCliEntrypoint(action, { label: "tool", usage: "Usage: tool", stderr });
      expect(process.exitCode, label).toBe(expectedExitCode);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

it("requires opt-in before registration and rejects contradictory plans", async () => {
  const { parseTelegramRegistrationArgs: parse } = await import("../maintenance/register-telegram");
  for (const args of [[], ["--dry-run"], ["--check"]]) expect(parse(args, {}).dryRun).toBe(true);
  expect(parse(["--execute"], {}).dryRun).toBe(false);
  expect(() => parse(["--execute", "--check"], {})).toThrow(CliUsageError);
});

it("rejects missing and orphan script catalog entries", async () => {
  const { scriptCatalogErrors } = await import("../lib/script-catalog-manifest.mjs");
  expect(scriptCatalogErrors({ added: "" }, { removed: {} })).toEqual([
    "Missing script catalog entry: added", "Orphan script catalog entry: removed",
  ]);
  expect(scriptCatalogErrors({})).toContain("Orphan script catalog entry: agent:scripts");
});
