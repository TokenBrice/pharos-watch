#!/usr/bin/env tsx
/**
 * Per-file runtime advisory for touched PR tests.
 *
 * Flags added or modified PR-tier test files whose recorded nightly duration
 * exceeds SLOW_TEST_FILE_SECONDS (10 s). Because nightly timings come from
 * `main` before the PR's tests execute, this check is advisory by default
 * (emits GitHub Actions warnings without deadlocking PRs that edit or speed up
 * an already-slow file); pass `--strict` to exit nonzero on violations.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectGitPaths } from "../lib/changed-files.mts";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { declaresNightlyTag, isNightlyTestFile } from "../lib/nightly-test-tier.mts";
import { readTestTimings } from "../lib/pr-test-plan.mts";
import { escapeGithubCommandData, escapeGithubCommandProperty } from "../lib/report-violations.mts";
import { SLOW_TEST_FILE_SECONDS } from "../maintenance/report-ci-weekly.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const MAX_TEST_DURATION_MS = SLOW_TEST_FILE_SECONDS * 1000;

/** Executable test files: the same pattern `critical-ownership.mts` selects with. */
export const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const USAGE = `Usage: npm run check:test-corpus-budget -- [options]

Per-file runtime advisory for touched PR test files (limit ${MAX_TEST_DURATION_MS} ms).

Options:
      --base=<ref>      Frozen PR base for touched test discovery (default: PR_BASE_SHA, GITHUB_BASE_SHA)
      --head=<ref>      Head under test (default: PR_HEAD_SHA, GITHUB_HEAD_SHA, HEAD)
      --timings=<path>  Nightly timings for touched PR tests (default: .tmp/test-timings.json if present, then .ci/test-timings.json)
      --strict          Exit 1 when any touched PR test file exceeds ${MAX_TEST_DURATION_MS} ms (default: advisory warning)
  -h, --help            Show this help

Exit codes: 0 advisory/within limit, 1 slow-test-file violation under --strict, 2 usage error.`;

export interface TestCorpusFinding {
  readonly code: "slow-test-file";
  readonly file: string;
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
      file,
      detail: `${file}: ${duration} ms > ${MAX_TEST_DURATION_MS} ms. Split or optimize the test, or move slow cases to .nightly.test.ts.`,
    });
  }
  stdout.write(`test durations: ${recorded}/${touched.length} touched file(s) recorded at ${generatedAt} (limit ${MAX_TEST_DURATION_MS} ms)\n`);
  return findings;
}

/**
 * CLI entry. Returns 0 by default (advisory warnings for slow files recorded
 * on main before this PR ran), 1 under `--strict`, or throws `CliUsageError`
 * (exit 2) on invalid flags / missing PR base.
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
      strict: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE, stdout)) return 0;

  const optionBase = typeof values.base === "string" ? values.base : undefined;
  const optionHead = typeof values.head === "string" ? values.head : undefined;
  const strict = values.strict === true;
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
  const sink = strict ? stderr : stdout;
  const singleLine = (text: string) => text.replace(/[\r\n]+/g, " ");
  sink.write(strict ? "Slow PR test file violations:\n\n" : "Slow PR test file warnings (advisory; nightly main baseline):\n\n");
  for (const finding of findings) {
    if (!strict && env.GITHUB_ACTIONS === "true") {
      const escapedFile = escapeGithubCommandProperty(finding.file);
      const escapedMessage = escapeGithubCommandData(`[${finding.code}] ${finding.detail}`);
      sink.write(`::warning file=${escapedFile}::${escapedMessage}\n`);
    } else {
      sink.write(`  - [${finding.code}] ${singleLine(finding.detail)}\n`);
    }
  }
  sink.write(`\n${findings.length} ${strict ? "violation(s)" : "warning(s)"} found.\n`);
  return strict ? 1 : 0;
}

runDirectCli(
  import.meta.url,
  () => {
    process.exitCode = runTestCorpusBudgetCheck();
  },
  { label: "test-corpus-budget", usage: USAGE },
);
