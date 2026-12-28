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

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectGitPaths, normalizeRepoPaths, splitNullDelimited } from "../lib/changed-files.mts";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { declaresNightlyTag, isNightlyTestFile } from "../lib/nightly-test-tier.mts";
import { readTestTimings } from "../lib/pr-test-plan.mts";
import { escapeGithubCommandData, escapeGithubCommandProperty } from "../lib/report-violations.mts";
import { SLOW_TEST_FILE_SECONDS } from "../maintenance/report-ci-weekly.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const MAX_TEST_DURATION_MS = SLOW_TEST_FILE_SECONDS * 1000;
export const MAX_NEW_BLOB_BYTES = 500 * 1024;
const LS_TREE_PATH_CHUNK_SIZE = 200;
const GIT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const MEDIA_BLOB_PATTERN = /\.(?:png|jpe?g|webp|gif|avif|ico|svg|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|pdf)$/iu;

function assertSafeGitRef(ref: string, label: "base" | "head"): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new CliUsageError(`Invalid git ${label} ref: ${JSON.stringify(ref)}`);
  }
  return trimmed;
}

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
  readonly code: "slow-test-file" | "large-new-blob";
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
  collectBlobs?: typeof collectLargeNewBlobs;
}

/** Added and modified PR-tier test files in the given range. */
export function collectTouchedPrTestFiles({
  root = ROOT,
  base,
  head = "HEAD",
}: { root?: string; base: string; head?: string }): string[] {
  const safeBase = assertSafeGitRef(base, "base");
  const safeHead = assertSafeGitRef(head, "head");
  return collectGitPaths({ kind: "range", base: safeBase, head: safeHead, noRenames: true, diffFilter: "AM" }, { cwd: root })
    .filter((file) => TEST_FILE_PATTERN.test(file) && !isNightlyTestFile(file));
}

/** Newly added (`--diff-filter=A` with rename detection `-M`) non-media blobs exceeding MAX_NEW_BLOB_BYTES. */
export function collectLargeNewBlobs({
  root = ROOT,
  base,
  head = "HEAD",
}: { root?: string; base: string; head?: string }): TestCorpusFinding[] {
  const safeBase = assertSafeGitRef(base, "base");
  const safeHead = assertSafeGitRef(head, "head");
  const addedRaw = execFileSync(
    "git",
    ["--literal-pathspecs", "diff", "-M", "--name-only", "--diff-filter=A", "-z", `${safeBase}...${safeHead}`, "--"],
    { cwd: root, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES },
  );
  const added = [...new Set(normalizeRepoPaths(splitNullDelimited(addedRaw)))]
    .filter((file) => !MEDIA_BLOB_PATTERN.test(file))
    .sort();
  if (added.length === 0) return [];
  const findings: TestCorpusFinding[] = [];
  for (let offset = 0; offset < added.length; offset += LS_TREE_PATH_CHUNK_SIZE) {
    const chunk = added.slice(offset, offset + LS_TREE_PATH_CHUNK_SIZE);
    const raw = execFileSync(
      "git",
      ["--literal-pathspecs", "ls-tree", "-r", "-l", "-z", safeHead, "--", ...chunk],
      { cwd: root, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER_BYTES },
    );
    for (const entry of raw.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab === -1) continue;
      const size = Number(entry.slice(0, tab).trim().split(/\s+/)[3]);
      const file = entry.slice(tab + 1);
      if (!Number.isFinite(size) || size <= MAX_NEW_BLOB_BYTES) continue;
      findings.push({
        code: "large-new-blob",
        file,
        detail: `${file}: ${(size / 1024).toFixed(1)} KiB > ${MAX_NEW_BLOB_BYTES / 1024} KiB (newly added non-media blob).`,
      });
    }
  }
  return findings.sort((a, b) => a.file.localeCompare(b.file));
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
  collectBlobs = collectLargeNewBlobs,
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
  const safeBase = assertSafeGitRef(base, "base");
  const safeHead = assertSafeGitRef(head, "head");
  const singleLine = (text: string) => text.replace(/[\r\n]+/g, " ");

  const touched = collectTouchedPrTestFiles({ root, base: safeBase, head: safeHead });
  let blobFindings: TestCorpusFinding[] = [];
  try {
    blobFindings = collectBlobs({ root, base: safeBase, head: safeHead });
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    stdout.write(`large new blobs: unavailable — ${singleLine(reason)}\n`);
  }
  const timingsPath = typeof values.timings === "string"
    ? values.timings
    : existsSync(resolve(root, ".tmp/test-timings.json"))
      ? ".tmp/test-timings.json"
      : ".ci/test-timings.json";
  const findings = checkTestDurations(root, timingsPath, touched, stdout);

  if (blobFindings.length > 0) {
    stdout.write("Large newly added non-media blob warnings (advisory; always exit 0):\n\n");
    for (const finding of blobFindings) {
      if (!strict && env.GITHUB_ACTIONS === "true") {
        const escapedFile = escapeGithubCommandProperty(finding.file);
        const escapedMessage = escapeGithubCommandData(`[${finding.code}] ${finding.detail}`);
        stdout.write(`::warning file=${escapedFile}::${escapedMessage}\n`);
      } else {
        stdout.write(`  - [${finding.code}] ${singleLine(finding.detail)}\n`);
      }
    }
    stdout.write(`\n${blobFindings.length} large new blob warning(s) found.\n`);
  }

  if (findings.length === 0) {
    stdout.write("test durations: OK\n");
    return 0;
  }
  const sink = strict ? stderr : stdout;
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
