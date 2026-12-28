#!/usr/bin/env tsx
/**
 * Per-file runtime guard for touched PR tests.
 *
 * Rejects added or modified PR-tier test files whose recorded nightly duration
 * exceeds SLOW_TEST_FILE_SECONDS (10 s). Byte/file corpus ceilings were retired;
 * slow suites belong in `*.nightly.test.ts` or split/optimized in place.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectGitPaths } from "../lib/changed-files.mts";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { declaresNightlyTag, isNightlyTestFile } from "../lib/nightly-test-tier.mts";
import { readTestTimings } from "../lib/pr-test-plan.mts";
import { SLOW_TEST_FILE_SECONDS } from "../maintenance/report-ci-weekly.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const MAX_TEST_DURATION_MS = SLOW_TEST_FILE_SECONDS * 1000;

/** Executable test files: the same pattern `critical-ownership.mts` selects with. */
export const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const USAGE = `Usage: npm run check:test-corpus-budget -- [options]

Per-file runtime guard for touched PR test files (limit ${MAX_TEST_DURATION_MS} ms).

Options:
      --base=<ref>      Frozen PR base for touched test discovery (default: PR_BASE_SHA, GITHUB_BASE_SHA)
      --head=<ref>      Head under test (default: PR_HEAD_SHA, GITHUB_HEAD_SHA, HEAD)
      --timings=<path>  Nightly timings for touched PR tests (default: .tmp/test-timings.json if present, then .ci/test-timings.json)
  -h, --help            Show this help

Exit codes: 0 within limit, 1 slow-test-file violation, 2 usage error.`;

export interface TestCorpusFinding {
  readonly code: "slow-test-file";
  readonly detail: string;
}

export interface TestCorpusWriter {
  write(value: string): unknown;
}

export interface TestCorpusCheckOptions {
  argv?: readonly string[];
  root?: string;
  stdout?: TestCorpusWriter;
  stderr?: TestCorpusWriter;
  env?: NodeJS.ProcessEnv;
}

/** Added and modified PR-tier test files in the given range. */
export function collectTouchedPrTestFiles({
  root = ROOT,
  base,
  head = "HEAD",
}: { root?: string; base: string; head?: string }): string[] {
  return collectGitPaths({ kind: "range", base, head, noRenames: true, diffFilter: "AM" }, { cwd: root })
    .filter((file) => TEST_FILE_PATTERN.test(file) && !isNightlyTestFile(file));
}

function checkTestDurations(
  root: string,
  path: string,
  touched: readonly string[],
  stdout: TestCorpusWriter,
): TestCorpusFinding[] {
  if (touched.length === 0) {
    stdout.write("test durations: no touched PR test files\n");
    return [];
  }
  const result = readTestTimings(resolve(root, path));
  if (!result.ok) {
    stdout.write(`test durations: unavailable for ${touched.length} touched file(s) — ${result.reason}\n`);
    return [];
  }
  const { files, prFiles, generatedAt } = result.timings;
  const findings: TestCorpusFinding[] = [];
  let recorded = 0;
  for (const file of touched) {
    // Match the weekly report's summed assertions, excluding import and setup.
    const measuredPr = prFiles?.[file];
    const duration = measuredPr ?? files[file];
    if (duration === undefined) continue;
    if (measuredPr === undefined && declaresNightlyTag(readFileSync(resolve(root, file), "utf8"))) {
      stdout.write(`test durations: ${file}: PR-tier duration unavailable in legacy timing data\n`);
      continue;
    }
    recorded++;
    if (duration <= MAX_TEST_DURATION_MS) continue;
    findings.push({
      code: "slow-test-file",
      detail: `${file}: ${duration} ms > ${MAX_TEST_DURATION_MS} ms. Split or optimize the test, or move slow cases to .nightly.test.ts.`,
    });
  }
  stdout.write(`test durations: ${recorded}/${touched.length} touched file(s) recorded at ${generatedAt} (limit ${MAX_TEST_DURATION_MS} ms)\n`);
  return findings;
}

/**
 * CLI entry. Returns the process exit code: 0 within limit, 1 violation,
 * 2 usage error (thrown as `CliUsageError` for the shared wrapper).
 */
export function runTestCorpusBudgetCheck({
  argv = process.argv.slice(2),
  root = ROOT,
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
}: TestCorpusCheckOptions = {}): number {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      base: { type: "string" },
      head: { type: "string" },
      timings: { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE, stdout)) return 0;

  const optionBase = typeof values.base === "string" ? values.base : undefined;
  const optionHead = typeof values.head === "string" ? values.head : undefined;
  const base = optionBase ?? env.PR_BASE_SHA ?? env.GITHUB_BASE_SHA;
  const head = optionHead ?? env.PR_HEAD_SHA ?? env.GITHUB_HEAD_SHA ?? "HEAD";
  if (base === undefined || base.trim() === "") {
    throw new CliUsageError(
      "PR test duration check needs the frozen PR base: pass --base=<ref> or set PR_BASE_SHA",
    );
  }

  const touched = collectTouchedPrTestFiles({ root, base, head });
  const timingsPath = typeof values.timings === "string"
    ? values.timings
    : existsSync(resolve(root, ".tmp/test-timings.json"))
      ? ".tmp/test-timings.json"
      : ".ci/test-timings.json";
  const findings = checkTestDurations(root, timingsPath, touched, stdout);

  if (findings.length === 0) {
    stdout.write("test durations: OK\n");
    return 0;
  }
  stderr.write("Slow PR test file violations:\n\n");
  for (const finding of findings) stderr.write(`  - [${finding.code}] ${finding.detail}\n`);
  stderr.write(`\n${findings.length} violation(s) found.\n`);
  return 1;
}

runDirectCli(
  import.meta.url,
  () => {
    process.exitCode = runTestCorpusBudgetCheck();
  },
  { label: "test-corpus-budget", usage: USAGE },
);
