#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { classifyChangedFilesDetailed, normalizeExplicitFiles, readChangedFiles, type ChangeContract } from "../lib/change-contract-routing.ts";
import { createPrStaticLeafCommand, selectPrBaselineChecks, selectPrStructuralChecks, selectsRootTypecheck } from "./run-pr-static-checks.ts";
import { selectLintableFiles } from "../ci/run-changed-eslint.ts";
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
import {
  findMissingBootstrapArtifacts,
  formatMissingArtifactsError,
  type MissingArtifactEntry,
  type MissingArtifactPreflightResult,
} from "../lib/missing-artifact-preflight.mts";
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
  "  --file <path>          Route an explicit file; repeatable",
  "  --staged               Route staged files",
  "  --base, --base-ref <ref> Route files changed from the ref",
  "  --head, --head-ref <ref> Compare to this head (default HEAD)",
  "  --plan-only            Print the routed check plan without running it",
  "  --allow-full-fallback  Allow execution when import-graph fallback widens tests or generated artifacts are missing",
  "  --include-live         Include live pricing-provider audits",
  "  --verbose              Print the full plan and command output",
  "  --json                 Emit the result as JSON on stdout",
  "  -h, --help             Show this help",
].join("\n");

const COMPACT_PLAN_SUITE_PREVIEW = 5;
const COMPACT_PLAN_SUITE_THRESHOLD = 10;
const GRAPH_CACHE_VERSION = 3;
const GRAPH_CACHE_RELATIVE_PATH = ".cache/pr-import-graph.json";
const GRAPH_CACHE_CONFIG_FILES = [
  "vitest.config.ts",
  "tsconfig.json",
  "tsconfig.base.json",
  "tsconfig.worker.json",
  "worker/tsconfig.json",
  "package.json",
  "worker/package.json",
  "docs/doc-ownership.json",
] as const;
const GRAPH_CACHE_SCAN_ROOTS = ["src", "shared", "worker", "functions", "scripts"] as const;
// Match test-file discovery exclusions (never skip legitimate source dirs like src/lib/coverage).
const GRAPH_CACHE_SKIP_DIRS = new Set([
  "node_modules", ".git", ".next", "out", ".cache", ".wrangler", "dist", ".worktrees",
]);

export interface FocusedCheckArgs {
  allowFullFallback: boolean;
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
  classification: ChangeContract;
  fallbackOnlyPaths: number;
  testSelectionFallback?: string;
  testSuiteCount: number;
}

export interface FocusedCheck {
  command: string;
  source: string;
  argv?: readonly string[];
}

export interface FocusedCheckReport {
  changedFiles: string[];
  checks: FocusedCheck[];
  classification: ChangeContract;
  durationMs: number;
  fallbackOnlyPaths: number;
  lanes: GateLaneReport[];
  missingBootstrapArtifacts?: MissingArtifactEntry[];
  planOnly: boolean;
  status: "failed" | "passed" | "planned" | "intentional-no-check";
  testSelectionFallback?: string;
  testSuiteCount: number;
}

export interface RunFocusedChecksOptions {
  argv?: readonly string[];
  checkBootstrapArtifacts?: (cwd: string) => MissingArtifactPreflightResult;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  graph?: PrImportGraph;
  now?: () => number;
  runCommandImpl?: CommandImplementation<SpawnCommand>;
  stderr?: OutputWriter;
  stdout?: OutputWriter;
}

interface SerializedPrImportGraphCache {
  version: number;
  cwd: string;
  gitHead: string | null;
  dirMtimes: Record<string, number | null>;
  fileStats: Record<string, [number, number] | null>;
  graph: {
    testFiles: string[];
    dependencies: Array<[string, string[]]>;
    importers: Array<[string, string[]]>;
    forceRerunFiles: string[];
    workerSharedInputs: string[];
    unresolved: string[];
  };
}

interface GraphCacheEntry {
  cwd: string;
  fromDisk: boolean;
  gitHead: string | null;
  dirMtimes: Record<string, number | null>;
  fileStats: Record<string, [number, number] | null>;
  graph: PrImportGraph;
}

function readPackedRefSha(commonDir: string, refRel: string): string | null {
  const packedPath = resolve(commonDir, "packed-refs");
  if (!existsSync(packedPath)) return null;
  const content = readFileSync(packedPath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const space = line.indexOf(" ");
    if (space > 0 && line.slice(space + 1).trim() === refRel) {
      return line.slice(0, space).trim();
    }
  }
  return null;
}

function readGitHeadMarker(cwd: string): string | null {
  try {
    const gitPath = resolve(cwd, ".git");
    if (!existsSync(gitPath)) return null;
    const st = statSync(gitPath);
    let gitDir = gitPath;
    if (st.isFile()) {
      const pointer = readFileSync(gitPath, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(pointer);
      if (!match) return null;
      gitDir = resolve(cwd, match[1].trim());
    }
    const commonDirPath = resolve(gitDir, "commondir");
    const commonDir = existsSync(commonDirPath)
      ? resolve(gitDir, readFileSync(commonDirPath, "utf8").trim())
      : gitDir;
    const headPath = resolve(gitDir, "HEAD");
    if (!existsSync(headPath)) return null;
    const head = readFileSync(headPath, "utf8").trim();
    if (head.startsWith("ref:")) {
      const refRel = head.slice("ref:".length).trim();
      for (const dir of [gitDir, commonDir]) {
        const refPath = resolve(dir, refRel);
        if (existsSync(refPath)) return `${head}:${readFileSync(refPath, "utf8").trim()}`;
      }
      const packed = readPackedRefSha(commonDir, refRel);
      if (packed) return `${head}:${packed}`;
      try {
        const oid = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (oid) return `${head}:${oid}`;
      } catch {
        // Fall through to symbolic ref marker when repository has no commits yet.
      }
    }
    return head;
  } catch {
    return null;
  }
}

function collectWatchedDirectoryMtimes(cwd: string): Record<string, number | null> {
  const dirMtimes: Record<string, number | null> = {};
  const walk = (relDir: string, recordIfMissing = false) => {
    const absDir = resolve(cwd, relDir);
    if (!existsSync(absDir)) {
      if (recordIfMissing) dirMtimes[relDir] = null;
      return;
    }
    let st;
    try {
      st = statSync(absDir);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;
    dirMtimes[relDir] = Math.trunc(st.mtimeMs);
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || GRAPH_CACHE_SKIP_DIRS.has(entry.name)) continue;
      walk(join(relDir, entry.name).replace(/\\/g, "/"));
    }
  };
  for (const root of GRAPH_CACHE_SCAN_ROOTS) walk(root, true);
  return dirMtimes;
}

function captureGraphCacheSnapshot(cwd: string, graph: PrImportGraph): GraphCacheEntry {
  const trackedFiles = new Set<string>([
    ...GRAPH_CACHE_CONFIG_FILES,
    ...graph.testFiles,
    ...graph.dependencies.keys(),
    ...graph.forceRerunFiles,
  ]);
  const fileStats: Record<string, [number, number] | null> = {};
  for (const relFile of trackedFiles) {
    const absFile = resolve(cwd, relFile);
    if (!existsSync(absFile)) {
      fileStats[relFile] = null;
      continue;
    }
    const st = statSync(absFile);
    fileStats[relFile] = st.isFile() ? [Math.trunc(st.mtimeMs), st.size] : null;
  }
  const dirMtimes = collectWatchedDirectoryMtimes(cwd);
  // Also track parent dirs of any non-scan-root tracked files (e.g. data/generated).
  for (const relFile of trackedFiles) {
    let parent = dirname(relFile).replace(/\\/g, "/");
    while (parent && parent !== "." && !Object.hasOwn(dirMtimes, parent)) {
      const absParent = resolve(cwd, parent);
      if (existsSync(absParent)) {
        const st = statSync(absParent);
        if (st.isDirectory()) dirMtimes[parent] = Math.trunc(st.mtimeMs);
      }
      const next = dirname(parent).replace(/\\/g, "/");
      if (next === parent) break;
      parent = next;
    }
  }
  return {
    cwd,
    fromDisk: false,
    gitHead: readGitHeadMarker(cwd),
    dirMtimes,
    fileStats,
    graph,
  };
}

function isGraphCacheFresh(cwd: string, entry: Pick<GraphCacheEntry, "cwd" | "gitHead" | "dirMtimes" | "fileStats">): boolean {
  if (entry.cwd !== cwd) return false;
  if (entry.gitHead !== readGitHeadMarker(cwd)) return false;
  for (const [relDir, expectedMtime] of Object.entries(entry.dirMtimes)) {
    const absDir = resolve(cwd, relDir);
    if (expectedMtime === null) {
      if (existsSync(absDir)) return false;
      continue;
    }
    if (!existsSync(absDir)) return false;
    if (Math.trunc(statSync(absDir).mtimeMs) !== expectedMtime) return false;
  }
  for (const [relFile, expectedStat] of Object.entries(entry.fileStats)) {
    const absFile = resolve(cwd, relFile);
    if (expectedStat === null) {
      if (existsSync(absFile)) return false;
      continue;
    }
    if (!existsSync(absFile)) return false;
    const st = statSync(absFile);
    if (!st.isFile() || Math.trunc(st.mtimeMs) !== expectedStat[0] || st.size !== expectedStat[1]) return false;
  }
  return true;
}

function tryReadDiskGraphCache(cwd: string): GraphCacheEntry | null {
  const cachePath = resolve(cwd, GRAPH_CACHE_RELATIVE_PATH);
  if (!existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as SerializedPrImportGraphCache;
    if (parsed.version !== GRAPH_CACHE_VERSION || parsed.graph.unresolved.length > 0) return null;
    if (!isGraphCacheFresh(cwd, parsed)) return null;
    const graph: PrImportGraph = {
      cwd,
      testFiles: parsed.graph.testFiles,
      testFileSet: new Set(parsed.graph.testFiles),
      dependencies: new Map(parsed.graph.dependencies),
      importers: new Map(parsed.graph.importers),
      forceRerunFiles: new Set(parsed.graph.forceRerunFiles),
      workerSharedInputs: new Set(parsed.graph.workerSharedInputs),
      unresolved: parsed.graph.unresolved,
    };
    return {
      cwd,
      fromDisk: true,
      gitHead: parsed.gitHead,
      dirMtimes: parsed.dirMtimes,
      fileStats: parsed.fileStats,
      graph,
    };
  } catch {
    return null;
  }
}

function tryWriteDiskGraphCache(entry: GraphCacheEntry): void {
  if (entry.graph.unresolved.length > 0) return;
  try {
    const cachePath = resolve(entry.cwd, GRAPH_CACHE_RELATIVE_PATH);
    const payload: SerializedPrImportGraphCache = {
      version: GRAPH_CACHE_VERSION,
      cwd: entry.cwd,
      gitHead: entry.gitHead,
      dirMtimes: entry.dirMtimes,
      fileStats: entry.fileStats,
      graph: {
        testFiles: [...entry.graph.testFiles],
        dependencies: [...entry.graph.dependencies.entries()].map(([k, v]) => [k, [...v]]),
        importers: [...entry.graph.importers.entries()].map(([k, v]) => [k, [...v]]),
        forceRerunFiles: [...entry.graph.forceRerunFiles],
        workerSharedInputs: [...entry.graph.workerSharedInputs],
        unresolved: [...entry.graph.unresolved],
      },
    };
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(payload), "utf8");
  } catch {
    // Disk caching is strictly best-effort and never breaks routing.
  }
}

// The router and unit tests can request many plans for the same checkout in
// one process; keep CI=true strictly off disk cache while still reusing an
// in-process graph whose file/directory/HEAD snapshot remains fresh.
let cachedGraph: GraphCacheEntry | undefined;

export function loadPrImportGraph({
  cwd = process.cwd(),
  env = process.env,
  graph: providedGraph,
}: {
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  graph?: PrImportGraph;
} = {}): PrImportGraph {
  if (providedGraph) return providedGraph;
  const diskCacheAllowed = env.CI !== "true";
  if (cachedGraph && (diskCacheAllowed || !cachedGraph.fromDisk) && isGraphCacheFresh(cwd, cachedGraph)) {
    return cachedGraph.graph;
  }
  if (diskCacheAllowed) {
    const fromDisk = tryReadDiskGraphCache(cwd);
    if (fromDisk) {
      cachedGraph = fromDisk;
      return fromDisk.graph;
    }
  }
  const built = buildPrImportGraph({ cwd });
  if (built.unresolved.length === 0) {
    const entry = captureGraphCacheSnapshot(cwd, built);
    cachedGraph = entry;
    if (diskCacheAllowed) tryWriteDiskGraphCache(entry);
  } else {
    cachedGraph = undefined;
  }
  return built;
}

export function clearInMemoryPrImportGraphCache(): void {
  cachedGraph = undefined;
}

function stringValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" ? [value] : [];
}

export function parseFocusedCheckArgs(argv: readonly string[] = []): FocusedCheckArgs {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["file", "staged", "base", "base-ref"], ["base", "base-ref"], ["head", "head-ref"]],
    options: {
      "allow-full-fallback": { type: "boolean" },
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
    allowFullFallback: values["allow-full-fallback"] === true,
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

interface FocusedTestSelection {
  tests: string[];
  fallback?: string;
}

function selectFocusedTests(
  files: readonly string[],
  explicit: Set<string>,
  docsChanged: boolean,
  { cwd = process.cwd(), env = process.env, graph: providedGraph }: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    graph?: PrImportGraph;
  } = {},
): FocusedTestSelection {
  const graph = loadPrImportGraph({ cwd, env, graph: providedGraph });
  const selection = planPrTestSelection(files, { graph });
  // Explicit/staged paths need not describe a Git range. If the graph is
  // incomplete, record the fallback reason explicitly rather than silently
  // widening to the full PR universe.
  const affected = selection.fallback ? graph.testFiles : selection.files;
  const edited = files.filter((file) => graph.testFileSet.has(file));
  const tests = selectPrTestFiles([...affected, ...edited], [...explicit], files, undefined, existsSync, { docsChanged, allowEmpty: true });
  return {
    tests,
    ...(selection.fallback ? { fallback: selection.fallback } : {}),
  };
}

export function buildFocusedCheckPlan(
  changedFiles: readonly string[],
  { cwd = process.cwd(), env = process.env, graph, includeLive = false }: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    graph?: PrImportGraph;
    includeLive?: boolean;
  } = {},
): FocusedCheckPlan {
  // Single-pass family classification shared with change-contract-routing.ts.
  const { contract: classification, fallbackOnlyPaths, selectedFamilies } = classifyChangedFilesDetailed(changedFiles);
  const selectedFamilyIds = new Set(selectedFamilies.map((family) => family.id));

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
  if (selectsRootTypecheck(files, cwd)) {
    checks.push({ command: "npm run typecheck", source: "baseline" });
  }
  if (files.some((file) => CRITICAL_FILES.includes(file) || CRITICAL_TEST_FILES.includes(file))) {
    add(["npm", "run", "check:critical-coverage-completeness"]);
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

  // Share path-scoped PR structural guards with run-pr-static-checks.ts so
  // local focused verification closes local-vs-CI structural guard blind spots.
  for (const structural of selectPrStructuralChecks(files)) {
    const argv = ["npm", "run", structural.name, ...(structural.args?.length ? ["--", ...structural.args] : [])];
    const cmd = createSpawnCommand(argv[0], argv.slice(1)).cmd;
    if (seenChecks.has(cmd)) continue;
    seenChecks.add(cmd);
    add(argv, "structural");
  }

  const explicitTests = new Set<string>();
  for (const family of selectedFamilies) {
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
  let testSelectionFallback: string | undefined;
  let testSuiteCount = baselineTests.size;
  if (files.length) {
    const selected = selectFocusedTests(files, explicitTests, deploy.docsChanged, { cwd, env, graph });
    testSelectionFallback = selected.fallback;
    const tests = selected.tests.filter((file) => !baselineTests.has(file));
    testSuiteCount += tests.length;
    if (tests.length) {
      add(["npx", "vitest", "run", ...tests, ...PR_TIER_VITEST_ARGS], "pr-test-selection");
    } else if (selectedFamilyIds.has("frontend-routes")) {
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
    ...(testSelectionFallback ? { testSelectionFallback } : {}),
    testSuiteCount,
  };
}

function writeLine(output: OutputWriter, line: string): void {
  output.write(line + "\n");
}

function formatPlanCheck(check: FocusedCheck, verbose: boolean): string {
  if (!verbose && check.source === "pr-test-selection") {
    const suites = check.argv?.filter((arg) => TEST_FILE_PATTERN.test(arg)) ?? [];
    if (suites.length > COMPACT_PLAN_SUITE_THRESHOLD) {
      const preview = suites.slice(0, COMPACT_PLAN_SUITE_PREVIEW).join(", ");
      const remaining = suites.length - COMPACT_PLAN_SUITE_PREVIEW;
      return `npx vitest run (${suites.length} suites: ${preview}, ... +${remaining} more) ${PR_TIER_VITEST_ARGS.join(" ")}`;
    }
  }
  return check.command;
}

function formatPlan(plan: FocusedCheckPlan, { verbose = false } = {}): string {
  const changedFiles = plan.changedFiles.length > 0
    ? plan.changedFiles.map((file) => "- " + file)
    : ["- No changed files detected."];
  const checks = plan.checks.length > 0
    ? plan.checks.map((check) => `- ${formatPlanCheck(check, verbose)}  (${check.source})`)
    : ["- No focused checks selected."];
  const lines = ["Focused check plan:", "", "Changed files:", ...changedFiles, "", "Checks:", ...checks];
  if (plan.testSelectionFallback) {
    lines.push(
      "",
      `WARNING: Test selection fell back to full PR universe (${plan.testSuiteCount} suites): ${plan.testSelectionFallback}`,
      "Hint: Run `npm run bootstrap:generated` if generated artifacts are missing, or pass --allow-full-fallback to run the full fallback explicitly.",
    );
  }
  if (plan.fallbackOnlyPaths > 0) lines.push("", `Fallback-only paths: ${plan.fallbackOnlyPaths}`);
  return lines.join("\n");
}

function checksRequireBootstrapArtifacts(checks: readonly FocusedCheck[]): boolean {
  return checks.some((check) => !/^npm run lint:(?:typed:)?changed\b/.test(check.command));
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

export async function runFocusedChecks({
  argv = process.argv.slice(2),
  checkBootstrapArtifacts = (cwd) => findMissingBootstrapArtifacts({ cwd }),
  cwd = process.cwd(),
  env = process.env,
  graph,
  now = Date.now,
  runCommandImpl = runSpawnCommand,
  stderr = process.stderr,
  stdout = process.stdout,
}: RunFocusedChecksOptions = {}): Promise<number> {
  const args = parseFocusedCheckArgs(argv);
  if (writeCliHelpIfRequested(args, USAGE, stdout)) return 0;

  const plan = buildFocusedCheckPlan(selectFocusedFiles(args), { ...args, cwd, env, graph });
  if (args.json) {
    writeLine(stderr, "[check:focused] " + plan.checks.length + " focused check(s) selected.");
  } else if (args.planOnly || args.verbose) {
    writeLine(stdout, formatPlan(plan, { verbose: args.verbose }));
  }

  const startedAt = now();
  const plannedLanes = plan.checks.map(makeLane);
  if (args.planOnly || plan.checks.length === 0) {
    const report: FocusedCheckReport = {
      changedFiles: plan.changedFiles,
      checks: plan.checks,
      classification: plan.classification,
      durationMs: Math.max(0, now() - startedAt),
      fallbackOnlyPaths: plan.fallbackOnlyPaths,
      lanes: plannedLanes,
      planOnly: args.planOnly,
      status: plan.checks.length === 0 ? "intentional-no-check" : "planned",
      ...(plan.testSelectionFallback ? { testSelectionFallback: plan.testSelectionFallback } : {}),
      testSuiteCount: plan.testSuiteCount,
    };
    if (args.json) writeJsonReport(report, stdout);
    else writeLine(stdout, `[check:focused] ${report.status}`);
    return 0;
  }

  const preflight = checksRequireBootstrapArtifacts(plan.checks)
    ? checkBootstrapArtifacts(cwd)
    : { ok: true, missing: [] as MissingArtifactEntry[], remediation: "npm run bootstrap:generated" };

  if (!preflight.ok) {
    const message = formatMissingArtifactsError("check:focused", preflight);
    if (!args.allowFullFallback) {
      writeLine(stderr, `${message} Pass --allow-full-fallback to run without bootstrapping.`);
      if (args.json) {
        writeJsonReport({
          changedFiles: plan.changedFiles,
          checks: plan.checks,
          classification: plan.classification,
          durationMs: Math.max(0, now() - startedAt),
          fallbackOnlyPaths: plan.fallbackOnlyPaths,
          lanes: plannedLanes,
          missingBootstrapArtifacts: preflight.missing,
          planOnly: false,
          status: "failed",
          ...(plan.testSelectionFallback ? { testSelectionFallback: plan.testSelectionFallback } : {}),
          testSuiteCount: plan.testSuiteCount,
        }, stdout);
      }
      return 1;
    }
    writeLine(stderr, `[check:focused] WARNING (--allow-full-fallback): ${message}`);
  }

  if (plan.testSelectionFallback) {
    const fallbackMessage =
      `Test selection fell back to full PR universe (${plan.testSuiteCount} suites): ${plan.testSelectionFallback}`;
    if (!args.allowFullFallback) {
      writeLine(
        stderr,
        `[check:focused] FAILED: ${fallbackMessage}. Run \`npm run bootstrap:generated\` if generated artifacts are missing, or pass --allow-full-fallback to execute the full fallback explicitly.`,
      );
      if (args.json) {
        writeJsonReport({
          changedFiles: plan.changedFiles,
          checks: plan.checks,
          classification: plan.classification,
          durationMs: Math.max(0, now() - startedAt),
          fallbackOnlyPaths: plan.fallbackOnlyPaths,
          lanes: plannedLanes,
          planOnly: false,
          status: "failed",
          testSelectionFallback: plan.testSelectionFallback,
          testSuiteCount: plan.testSuiteCount,
        }, stdout);
      }
      return 1;
    }
    writeLine(stderr, `[check:focused] WARNING (--allow-full-fallback): ${fallbackMessage}`);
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
      if (result.status === 0) {
        writeLine(log, `[check:focused] PASS: ${shortCommand(check)}`);
      } else {
        writeLine(stderr, `[check:focused] FAILED: ${shortCommand(check)}`);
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
    status: failed ? "failed" : "passed",
    ...(plan.testSelectionFallback ? { testSelectionFallback: plan.testSelectionFallback } : {}),
    testSuiteCount: plan.testSuiteCount,
  };
  if (args.json) writeJsonReport(report, stdout);
  return failed ? 1 : 0;
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runFocusedChecks();
}, { label: "check:focused", usage: USAGE });
