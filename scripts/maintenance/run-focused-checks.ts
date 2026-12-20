#!/usr/bin/env node

import { existsSync } from "node:fs";

import { classifyChangedFiles, normalizeExplicitFiles, readChangedFiles } from "../lib/change-contract-routing.ts";
import { createPrStaticLeafCommand, selectPrBaselineChecks } from "./run-pr-static-checks.ts";
import { selectLintableFiles } from "../ci/run-changed-eslint.ts";
import { classifyTestCorpusPath, TEST_CORPUS_BUDGET_PATH } from "../ci/check-test-corpus-budget.ts";
import {
  parseStrictCliArgs,
  runDirectCli,
  writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";
import {
  createSpawnCommand,
  runSpawnCommand,
  type CommandImplementation,
  type SpawnCommand,
} from "../lib/command-runner.mts";
import { appendGateSummary, runGateLanes } from "../lib/gate-lanes.mts";
import { CRITICAL_FILES } from "../lib/critical-coverage.mjs";
import { CRITICAL_TEST_FILES } from "../lib/critical-test-files.mts";
import { PR_TIER_VITEST_ARGS } from "../lib/nightly-test-tier.mts";
import { buildPrImportGraph, planPrTestSelection, TEST_FILE_PATTERN, type PrImportGraph } from "../lib/pr-import-graph.mts";
import { selectPrTestFiles } from "../lib/pr-test-selection.mts";
import { matchesOwnershipGlob, PATH_FAMILIES, type PathFamily } from "../lib/doc-ownership-registry.mts";
import {
  formatFailureTail,
  writeJsonReport,
  type GateLaneReport,
  type OutputWriter,
} from "../lib/report-violations.mts";

const USAGE = [
  "Usage: npm run check:focused -- [options]",
  "",
  "Route a path or the current diff through the Pharos change contract and run its focused checks.",
  "",
  "Options:",
  "  --file <path>       Route an explicit file; repeatable",
  "  --staged            Route staged files",
  "  --base, --base-ref <ref> Route files changed from the ref",
  "  --head, --head-ref <ref> Compare to this head (default HEAD)",
  "  --plan-only         Print the routed check plan without running it",
  "  --include-live      Include live pricing-provider audits",
  "  --verbose           Print the full plan and command output",
  "  --json              Emit the result as JSON on stdout",
  "  -h, --help          Show this help",
].join("\n");

export interface FocusedCheckArgs {
  base?: string;
  files: string[];
  head?: string;
  help: boolean;
  includeLive: boolean;
  verbose: boolean;
  json: boolean;
  planOnly: boolean;
  staged: boolean;
}

export interface FocusedCheckPlan {
  changedFiles: string[];
  checks: FocusedCheck[];
  classification: ReturnType<typeof classifyChangedFiles>;
  fallbackOnlyPaths: number;
}

export interface FocusedCheck {
  command: string;
  source: string;
  argv?: readonly string[];
}


export interface FocusedCheckReport {
  changedFiles: string[];
  checks: FocusedCheck[];
  classification: ReturnType<typeof classifyChangedFiles>;
  durationMs: number;
  fallbackOnlyPaths: number;
  lanes: GateLaneReport[];
  planOnly: boolean;
  unmappedPaths: string[];
  status: "failed" | "passed" | "planned" | "routing-incomplete" | "intentional-no-check";
}

export interface RunFocusedChecksOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  runCommandImpl?: CommandImplementation<SpawnCommand>;
  stderr?: OutputWriter;
  stdout?: OutputWriter;
}

function stringValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" ? [value] : [];
}

export function parseFocusedCheckArgs(argv: readonly string[] = []): FocusedCheckArgs {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["file", "staged", "base", "base-ref"], ["base", "base-ref"], ["head", "head-ref"]],
    options: {
      base: { type: "string" },
      "base-ref": { type: "string" },
      head: { type: "string" },
      "head-ref": { type: "string" },
      file: { multiple: true, type: "string" },
      "include-live": { type: "boolean" },
      verbose: { type: "boolean" },
      json: { type: "boolean" },
      "plan-only": { type: "boolean" },
      staged: { type: "boolean" },
    },
  });

  return {
    base: (values.base ?? values["base-ref"]) as string | undefined,
    head: (values.head ?? values["head-ref"]) as string | undefined,
    files: stringValues(values.file),
    help: values.help === true,
    includeLive: values["include-live"] === true,
    verbose: values.verbose === true,
    json: values.json === true,
    planOnly: values["plan-only"] === true,
    staged: values.staged === true,
  };
}

function selectFocusedFiles(args: FocusedCheckArgs): string[] {
  if (args.files.length > 0) {
    return normalizeExplicitFiles(args.files);
  }

  return readChangedFiles({ baseRef: args.base, headRef: args.head, staged: args.staged });
}

// The router can request many plans for the same checkout in one process.
let cachedGraph: { cwd: string; graph: PrImportGraph } | undefined;

function selectFocusedTests(files: readonly string[], explicit: Set<string>, docsChanged: boolean): string[] {
  const cwd = process.cwd();
  if (cachedGraph?.cwd !== cwd) cachedGraph = { cwd, graph: buildPrImportGraph({ cwd }) };
  const { graph } = cachedGraph;
  const selection = planPrTestSelection(files, { graph });
  // Explicit/staged paths need not describe a Git range. If the graph is
  // incomplete, keep the full PR universe rather than guessing a diff.
  const affected = selection.fallback ? graph.testFiles : selection.files;
  const edited = files.filter((file) => graph.testFileSet.has(file));
  return selectPrTestFiles([...affected, ...edited], [...explicit], files, undefined, existsSync, { docsChanged, allowEmpty: true });
}

export function buildFocusedCheckPlan(
  changedFiles: readonly string[],
  { includeLive = false, base = "origin/main" } = {},
): FocusedCheckPlan {
  const classification = classifyChangedFiles(changedFiles);
  const familyOrder = new Map(classification.mappings.map((mapping, index) => [mapping.id, index]));
  const selectedFamilies = new Map<string, PathFamily>();
  let fallbackOnlyPaths = 0;

  for (const file of classification.changedFiles) {
    const matchedFamilies = PATH_FAMILIES.filter((family) =>
      family.sourceGlobs.some((glob) => matchesOwnershipGlob(file, glob)),
    );
    const specificFamilies = matchedFamilies.filter((family) => family.tier !== "fallback");
    const familiesForPath = specificFamilies.length > 0
      ? specificFamilies
      : matchedFamilies.filter((family) => family.tier === "fallback");
    if (specificFamilies.length === 0 && familiesForPath.length > 0) fallbackOnlyPaths += 1;
    for (const family of familiesForPath) selectedFamilies.set(family.id, family);
  }

  const checks: FocusedCheck[] = [];
  const files = classification.changedFiles;
  const { classification: deploy, commands: baselineChecks } = selectPrBaselineChecks(files);
  const add = (argv: string[], source = "baseline") => {
    checks.push({ command: createSpawnCommand(argv[0], argv.slice(1)).cmd, argv, source });
  };
  const lintFiles = selectLintableFiles(files);
  if (lintFiles.length > 0) {
    const args = lintFiles.flatMap((file) => ["--file", file]);
    add(["npm", "run", "lint:changed", "--", ...args]);
    if (lintFiles.some((file) => /\.[cm]?tsx?$/.test(file))) add(["npm", "run", "lint:typed:changed", "--", ...args]);
  }
  if (deploy.pagesChanged || files.some((file) => file.startsWith("scripts/") && /\.[cm]?[jt]sx?$/.test(file))) {
    checks.push({ command: "npm run typecheck", source: "baseline" });
  }
  if (files.some((file) => CRITICAL_FILES.includes(file) || CRITICAL_TEST_FILES.includes(file))) {
    add(["npm", "run", "check:critical-coverage-completeness"]);
  }
  if (files.some((file) => classifyTestCorpusPath(file) !== null)) {
    add(["npm", "run", "check:test-corpus-budget", "--", `--base=${base}`]);
  } else if (files.includes(TEST_CORPUS_BUDGET_PATH)) {
    add(["npm", "run", "check:test-corpus-budget", "--", "--metrics-only"]);
  }
  if (files.some((file) => file === "scripts/maintenance/verify-coingecko-ids.py"
    || file === "scripts/maintenance/__tests__/test_verify_coingecko_ids.py")) {
    add(["python3", "-m", "unittest", "discover", "-s", "scripts/maintenance/__tests__", "-p", "test_*.py"]);
  }
  const baselineTests = new Set<string>();
  for (const command of baselineChecks) {
    const spawn = createPrStaticLeafCommand(command, command.args ?? []);
    const argv = [spawn.executable, ...spawn.args];
    if (argv.includes("vitest")) {
      for (const file of argv.filter((arg) => TEST_FILE_PATTERN.test(arg))) baselineTests.add(file);
      argv.push(...PR_TIER_VITEST_ARGS);
    }
    add(argv);
  }
  const seenChecks = new Set(checks.map((check) => check.command));
  const explicitTests = new Set<string>();
  const families = [...selectedFamilies.values()]
    .sort((a, b) => (familyOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (familyOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  for (const family of families) {
    for (const command of family.checks) {
      if (command.startsWith("npx vitest run ")) {
        // Keep named suites (including mixed directory/file commands). The
        // graph and declared source owners replace every directory sweep.
        for (const file of command.split(/\s+/).slice(3)) {
          if (TEST_FILE_PATTERN.test(file)) explicitTests.add(file);
        }
        continue;
      }
      if (!includeLive && command === "npm run audit:pricing-providers") continue;
      if (seenChecks.has(command)) continue;
      seenChecks.add(command);
      checks.push({ command, source: family.id });
    }
  }
  if (files.length && !classification.unmappedPaths.length) {
    const tests = selectFocusedTests(files, explicitTests, deploy.docsChanged).filter((file) => !baselineTests.has(file));
    if (tests.length) {
      add(["npx", "vitest", "run", ...tests, ...PR_TIER_VITEST_ARGS], "pr-test-selection");
    } else if (selectedFamilies.has("frontend-routes")) {
      const inputs = files.filter((file) => file.startsWith("src/") && /\.[cm]?[jt]sx?$/.test(file) && existsSync(file));
      if (inputs.length) add(["npx", "vitest", "related", "--run", "--passWithNoTests=false",
        "--exclude=**/*.nightly.test.*", ...inputs, ...PR_TIER_VITEST_ARGS], "frontend-routes");
    }
  }

  return {
    changedFiles: classification.changedFiles,
    checks,
    classification,
    fallbackOnlyPaths,
  };
}

function writeLine(output: OutputWriter, line: string): void {
  output.write(line + "\n");
}

function formatPlan(plan: FocusedCheckPlan): string {
  const changedFiles = plan.changedFiles.length > 0
    ? plan.changedFiles.map((file) => "- " + file)
    : ["- No changed files detected."];
  const checks = plan.checks.length > 0
    ? plan.checks.map((check) => `- ${check.command}  (${check.source})`)
    : ["- No focused checks selected."];
  const lines = ["Focused check plan:", "", "Changed files:", ...changedFiles, "", "Checks:", ...checks];
  if (plan.fallbackOnlyPaths > 0) lines.push("", `Fallback-only paths: ${plan.fallbackOnlyPaths}`);
  return lines.join("\n");
}

function createCheckCommand(check: FocusedCheck): SpawnCommand {
  const tokens = check.argv ? [...check.argv] : check.command.trim().split(/\s+/);
  const executable = tokens.shift();
  if (!executable) throw new Error("Focused check registry contains an empty command.");
  return { ...createSpawnCommand(executable, tokens), captureOutput: true };
}

function makeLane(check: FocusedCheck): GateLaneReport {
  return {
    id: check.command,
    command: check.command,
    status: "skipped",
    durationMs: 0,
    failureTail: "",
  };
}

function shortCommand(check: FocusedCheck): string {
  if (check.source === "pr-test-selection") {
    return `vitest (${check.argv?.filter((arg) => TEST_FILE_PATTERN.test(arg)).length} suites)`;
  }
  return check.command.split(" -- --file ")[0];
}

function corpusHeadroom(output: string): string {
  const metrics = /^test corpus: (.+) \(budget (.+)\)$/m.exec(output);
  if (!metrics) return "";
  // The budget guard compares each ceiling with the frozen tree size and uses the larger limit.
  const parse = (line: string) => new Map([...line.matchAll(/(\w+) (\d+)/g)].map(([, key, value]) => [key, Number(value)]));
  const budget = parse(metrics[2]);
  const base = parse(/^frozen base [^:]+: ([^(]+)/m.exec(output)?.[1] ?? "");
  const room = [...parse(metrics[1])].flatMap(([key, count]) => {
    const ceiling = budget.get(key);
    return ceiling === undefined ? [] : [`${key} ${Math.max(ceiling, base.get(key) ?? ceiling) - count}`];
  });
  return room.length ? ` (headroom: ${room.join(", ")})` : "";
}

export async function runFocusedChecks({
  argv = process.argv.slice(2),
  env = process.env,
  now = Date.now,
  runCommandImpl = runSpawnCommand,
  stderr = process.stderr,
  stdout = process.stdout,
}: RunFocusedChecksOptions = {}): Promise<number> {
  const args = parseFocusedCheckArgs(argv);
  if (writeCliHelpIfRequested(args, USAGE, stdout)) return 0;

  const plan = buildFocusedCheckPlan(selectFocusedFiles(args), args);
  const routingIncomplete = plan.classification.unmappedPaths.length > 0;
  if (args.json) {
    writeLine(stderr, "[check:focused] " + plan.checks.length + " focused check(s) selected.");
  } else if (args.planOnly || args.verbose || routingIncomplete) {
    writeLine(stdout, formatPlan(plan));
  }

  const startedAt = now();
  const plannedLanes = plan.checks.map(makeLane);
  if (routingIncomplete || args.planOnly || plan.checks.length === 0) {
    const report: FocusedCheckReport = {
      changedFiles: plan.changedFiles,
      checks: plan.checks,
      classification: plan.classification,
      durationMs: Math.max(0, now() - startedAt),
      fallbackOnlyPaths: plan.fallbackOnlyPaths,
      lanes: plannedLanes,
      planOnly: args.planOnly,
      unmappedPaths: plan.classification.unmappedPaths,
      status: routingIncomplete ? "routing-incomplete" : plan.checks.length === 0 ? "intentional-no-check" : "planned",
    };
    if (args.json) writeJsonReport(report, stdout);
    else writeLine(routingIncomplete ? stderr : stdout, routingIncomplete
      ? `[check:focused] routing-incomplete: no ownership mapping for ${report.unmappedPaths.join(", ")}. Route these paths before running focused checks.`
      : `[check:focused] ${report.status}`);
    return routingIncomplete ? 1 : 0;
  }

  const lanes = await runGateLanes(plan.checks, {
    command: (check) => check.command,
    failureTail: (result) => result.status === 0 ? "" : formatFailureTail(result.output || result.error?.message || `Exit ${result.status}`),
    id: (check) => check.command,
    now,
    run: (check) => runCommandImpl(createCheckCommand(check), {
      ...env,
      ...(check.command === "npm run check:critical-coverage-completeness"
        ? { CRITICAL_COVERAGE_COMPARE_REF: args.base ?? env.CRITICAL_COVERAGE_COMPARE_REF ?? env.PR_BASE_SHA ?? "origin/main" }
        : {}),
    } as Record<string, string>),
    onResult: (result, check, lane) => {
      const output = result.output ?? "";
      const log = args.json ? stderr : stdout;
      if (args.verbose && output) writeLine(log, output.trimEnd());
      const headroom = check.argv?.[2] === "check:test-corpus-budget" ? corpusHeadroom(output) : "";
      if (result.status === 0) {
        writeLine(log, `[check:focused] PASS: ${shortCommand(check)}${headroom}`);
      } else {
        writeLine(stderr, `[check:focused] FAILED: ${shortCommand(check)}${headroom}`);
        if (!args.verbose || !output) writeLine(stderr, lane.failureTail);
      }
    },
    status: (result) => result.status === 0 ? "passed" : "failed",
  });
  if (env.GITHUB_STEP_SUMMARY) {
    appendGateSummary(env.GITHUB_STEP_SUMMARY, lanes.map((lane, index) => ({ ...lane, id: shortCommand(plan.checks[index]) })));
  }
  const failed = lanes.some((lane) => lane.status === "failed");

  const report: FocusedCheckReport = {
    changedFiles: plan.changedFiles,
    checks: plan.checks,
    classification: plan.classification,
    durationMs: Math.max(0, now() - startedAt),
    fallbackOnlyPaths: plan.fallbackOnlyPaths,
    lanes,
    planOnly: false,
    unmappedPaths: plan.classification.unmappedPaths,
    status: failed ? "failed" : "passed",
  };
  if (args.json) writeJsonReport(report, stdout);
  return failed ? 1 : 0;
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runFocusedChecks();
}, { label: "check:focused", usage: USAGE });
