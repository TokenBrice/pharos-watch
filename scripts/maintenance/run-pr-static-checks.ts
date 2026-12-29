#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { classifyChangedFiles } from "../ci/classify-deploy-changes.ts";
import { readTypedLintPatterns, selectTypedLintFiles } from "../ci/run-changed-eslint.ts";
import { collectChangedFiles, parseChangedFileArgs } from "../lib/changed-files.mts";
import {
  createExecutionUnit,
  createNpmScriptCommand,
  createSpawnCommand,
  runParallelExecutionUnits,
  runSpawnCommand,
  type CommandImplementation,
  type ExecutionResult,
  type NpmScriptCommand,
} from "../lib/command-runner.mts";
import { appendGateSummary, gateFailure, type GateLeaf } from "../lib/gate-lanes.mts";
import {
  formatFailureTail,
  reportGateResult,
  type GateReport,
  type OutputWriter,
} from "../lib/report-violations.mts";
import { PATH_FAMILIES, matchesOwnershipGlob } from "../lib/doc-ownership-registry.mts";
import { hasStaticGuardBaselineEntry } from "../lib/static-guard-baseline.mjs";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { readPrTestPlan } from "../lib/pr-test-plan.mts";
import { GIT_IGNORED_TRACKED_COMMAND, remainingDocCommands, prArtifactCheckArgs, type PrLaneCommandDefinition } from "../lib/pr-lanes.mts";
import { SENSITIVE_COPY_ROOTS } from "../ci/check-sensitive-page-copy.ts";
import { isHomepageCopyPath } from "../ci/check-homepage-health-copy.ts";

const ROOT_DEPENDENCY_PATHS = new Set(["package.json", "package-lock.json"]);
const REVIEWED_DEPENDENCY_AUDIT_PATHS: Record<string, true> = {
  "package.json": true,
  "package-lock.json": true,
  ".npmrc": true,
  "scripts/ci/verify-dependency-audit.ts": true,
  "scripts/ci/dependency-audit-exceptions.json": true,
};
const RESERVE_FIXTURE_PREFIX = "worker/src/cron/reserve-adapters/__tests__/fixtures/";
const STRUCTURAL_TEST_PATH_PATTERNS = [
  /(^|\/)__tests__(?:\/|$)/,
  /\.test\.tsx?$/,
  /(^|\/)test-utils(?:\/|$)/,
  /(^|\/)test-helpers(?:\/|$)/,
  /(^|\/)__mocks__(?:\/|$)/,
  /(^|\/)fixtures(?:\/|$)/,
];
const DEFAULT_STRUCTURAL_CONCURRENCY = 3;
// Full ESLint runs when a file that defines the flat config's rules changes;
// `lint:changed` would only re-lint the config module itself.
const FULL_LINT_TRIGGER_PATHS = new Set([
  "eslint.config.mjs",
  "scripts/lib/static-guard-baseline.mjs",
  ".ci/static-guard-baselines.json",
]);
// `check:worker-config` also pins the workflow origin literals it cannot import
// to `runtime-origins.json`, so those inputs select it outside Worker changes.
const WORKER_CONFIG_TRIGGER_PATHS = new Set([
  ".github/workflows/deploy-cloudflare.yml",
  ".github/workflows/production-canaries.yml",
  "shared/lib/runtime-origins.json",
  "shared/lib/runtime-origins.ts",
  "scripts/ci/check-worker-wrangler-config.ts",
  "scripts/lib/wrangler-toml.mjs",
]);
// Registries the frozen-invariant guard cross-checks; lifecycle state lives in
// the catalog data and its registry owner.
const FROZEN_INVARIANT_TRIGGER_PATHS = new Set([
  "scripts/ci/check-frozen-invariants.ts",
  "shared/data/dead-stablecoins.json",
  "shared/lib/dead-stablecoins.ts",
  "shared/lib/blacklist-contract-specs.ts",
  "worker/src/lib/mint-burn-contracts-data.ts",
  "worker/src/lib/blacklist-contracts.ts",
  "src/lib/compare-pages.ts",
  "src/lib/compare-pairs.ts",
]);
const STABLECOIN_CATALOG_PREFIXES = ["shared/lib/stablecoins/", "shared/data/stablecoins/"];
const FAILURE_SCENARIO_TRIGGER_PATHS = new Set([
  "scripts/ci/check-failure-scenarios.ts",
  "data/failure-scenarios.json",
  "shared/lib/failure-scenarios.ts",
  "shared/types/failure-scenarios.ts",
]);
// The typed config, its parser projects' tsconfig chain, the manifest and
// lockfile that define `lint:typed` and pin its parser and rules, and the
// contracts manifest whose exports in-scope consumers resolve can move the
// verdict of any in-scope file, so a change to one runs the full `lint:typed`.
const TYPED_LINT_CONFIG_INPUTS = new Set([
  "eslint.typed.config.mjs",
  "scripts/lib/typed-lint-scope.mjs",
  "package.json",
  "package-lock.json",
  "shared/contracts/package.json",
  "tsconfig.base.json",
  "tsconfig.json",
  "tsconfig.typecheck.json",
  "worker/tsconfig.json",
]);
// Config, dependency and generated inputs can change what `tsconfig.typecheck.json`
// resolves even when no changed source file is part of its current program.
const ROOT_TYPECHECK_WIDENED_TRIGGERS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)package\.json$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /^next\.config\.[^/]+$/,
  /\.d\.[cm]?ts$|\.d\.[^/]+\.ts$/,
  /^src\/generated\//,
];
const ROOT_TYPECHECK_SOURCE_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ROOT_TYPECHECK_SOURCE_ROOTS = /^(?:src|shared|functions|scripts)\//;
const ROOT_TYPECHECK_EXCLUDED_PATH =
  /(^|\/)(?:__tests__|__mocks__)(?:\/|$)|\.test\.tsx?$|^(?:worker|node_modules|coverage|out|worktrees|\.worktrees)\//;

interface PrStaticCheckOptions {
  argv?: readonly string[];
  changedFiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
  runCommandImpl?: CommandImplementation<NpmScriptCommand>;
  stderr?: OutputWriter;
  stdout?: OutputWriter;
}

interface PrStaticCheckCommand {
  name: string;
  args?: string[];
  manifestCommand?: PrLaneCommandDefinition;
}

export type PrStaticCheckGroup = "compile" | "guards" | "typed-lint";

const COMPILE_STATIC_CHECKS: Record<string, true> = {
  lint: true,
  "lint:changed": true,
  typecheck: true,
  "typecheck:worker": true,
  "typecheck:tests:root": true,
  "typecheck:tests:worker": true,
  "typecheck:guards": true,
  "typecheck:contracts": true,
};

const TYPED_LINT_STATIC_CHECKS: Record<string, true> = {
  "lint:typed": true,
  "lint:typed:changed": true,
};

// The cached ESLint lanes stay on the dedicated sequential track so `compile`
// runs them alongside the compiler pool (`typecheck`, `typecheck:worker` and the
// uncached typed lint, which builds TypeScript programs). Every `guards` check runs
// in the worker pool and is read-only over repository state, writing only its own
// isolated temp or `.cache/release-check/worker-bundle-*` directory, except
// `doc-ownership-invariants`: its pharos-change-contract suite briefly creates and
// removes a uniquely named `.pharos-policy-*` directory in the repo root.
const SEQUENTIAL_STATIC_CHECKS = new Set([
  "lint",
  "lint:changed",
]);

// Estimated hosted CI wall-time weights (seconds on 4-vCPU runners) for
// Longest-Processing-Time-First (LPT) scheduling of the parallel worker pool.
// Heavy poles launch at t=0 so short checks backfill idle slots without
// stranding guards in a single sequential chain; unknown checks default to 1
// and ties preserve declaration order.
const PARALLEL_STATIC_CHECK_WEIGHTS = new Map<string, number>([
  // Hosted nightly `lint:typed` took 99 s on 2026-11-26 (0.65x local); a
  // changed-file run builds one or both parser programs (local 26-53 s).
  ["lint:typed", 99],
  ["check:structural", 75],
  ["check:dependency-audit", 63],
  ["doc-ownership-invariants", 40],
  ["check:generated-artifacts", 38],
  ["check:env-contract", 25],
  ["lint:typed:changed", 35],
  ["typecheck", 20],
  ["typecheck:tests:root", 18],
  ["typecheck:tests:worker", 16],
  ["check:critical-coverage-completeness", 15],
  ["check:worker-package", 13],
  ["check:verified-doc-links", 12],
  ["check:provider-resilience", 10],
  ["check:fetch-body-timeouts", 10],
  ["check:runtime-reachability", 8],
  ["check:architecture-boundaries", 8],
  ["check:dependency-review-gaps", 8],
  ["check:d1-write-fencing", 6],
  ["check:editorial-content", 6],
  ["typecheck:worker", 8],
  ["check:stablecoin-data", 5],
  ["check:script-entrypoints", 4],
  ["check:migrations", 3],
  ["audit:deps", 3],
  ["check:sql-safety", 2],
  ["check:doc-sync", 2],
  ["check:agent-guides", 1],
  ["check:agent-skills", 2],
  ["check:safety-score-v9-data", 2],
  ["check:entity-registry", 2],
  ["check:review-registry-wiring", 1],
  ["check:html-fixture-metadata", 1],
  ["check:sensitive-page-copy", 1],
  ["check:homepage-health-copy", 1],
  ["check:frozen-invariants", 3],
  ["check:worker-config", 1],
  ["check:failure-scenarios", 1],
  ["check:cron-connections", 1],
  ["check:site-csp-sync", 1],
]);

export const STRUCTURAL_CHECKS = [
  "check:provider-resilience",
  "check:fetch-body-timeouts",
  "check:runtime-reachability",
  "check:architecture-boundaries",
  "check:script-entrypoints",
  "check:dependency-review-gaps",
  "check:editorial-content",
  "check:agent-skills",
  "check:agent-guides",
  "check:safety-score-v9-data",
  "check:entity-registry",
  "check:review-registry-wiring",
  "check:d1-write-fencing",
] as const;

export const PR_D1_WRITE_FENCING_RULES = "discarded-cas,unproven-disposition";

function resolveStructuralConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number.parseInt(env.PHAROS_STRUCTURAL_CONCURRENCY ?? "", 10);
  if (!Number.isFinite(configured) || configured < 1) return DEFAULT_STRUCTURAL_CONCURRENCY;
  return Math.min(configured, STRUCTURAL_CHECKS.length);
}

interface RootTypecheckSources {
  /** Files the config's `include`/`exclude` selection names. */
  included: ReadonlySet<string>;
  /** Memoized program membership; null when the program cannot be built. */
  programFiles: () => ReadonlySet<string> | null;
}

const tsconfigSourceCache = new Map<string, RootTypecheckSources | null>();

/** The include set is not the program `tsc -p <config>` compiles:
 * `allowJs` adds imported `.js`/`.mjs` modules the include globs never match, and
 * module resolution adds the files they import. Selection must test the program,
 * so it is built lazily — once per process, only when a changed file is not
 * already known to belong. */
function tsconfigSources(configFilename: string, cwd: string): RootTypecheckSources | null {
  const key = `${cwd}\u0000${configFilename}`;
  if (tsconfigSourceCache.has(key)) return tsconfigSourceCache.get(key) ?? null;
  let sources: RootTypecheckSources | null = null;
  try {
    // Keep the static plan and workspace flag selectors synchronous for their CLI callers.
    const ts: typeof import("typescript") = createRequire(import.meta.url)("typescript");
    const configPath = resolve(cwd, configFilename);
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    if (!config.error) {
      const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, cwd, undefined, configPath);
      if (parsed.errors.length === 0) {
        const rootNames = [...parsed.fileNames];
        let programFiles: ReadonlySet<string> | null | undefined;
        sources = {
          included: new Set(rootNames.map((file) => resolve(file))),
          programFiles: () => {
            if (programFiles === undefined) {
              try {
                const program = ts.createProgram(rootNames, parsed.options);
                programFiles = new Set(program.getSourceFiles().map((sourceFile) => resolve(sourceFile.fileName)));
              } catch {
                programFiles = null;
              }
            }
            return programFiles;
          },
        };
      }
    }
  } catch {
    sources = null;
  }
  tsconfigSourceCache.set(key, sources);
  return sources;
}

/** Root typing is skipped only for a known-irrelevant change set; a missing or
 * unreadable config, a typed source the program cannot classify (a deleted file,
 * or a JS/TS module under the typed roots the program never reaches) and every
 * config/dependency/generated input keep today's run. */
export function selectsRootTypecheck(changedFiles: readonly string[], cwd = process.cwd()): boolean {
  if (changedFiles.some((file) => ROOT_TYPECHECK_WIDENED_TRIGGERS.some((pattern) => pattern.test(file)))) {
    return true;
  }
  const sources = tsconfigSources("tsconfig.typecheck.json", cwd);
  if (sources === null) return true;
  const needsProgram: string[] = [];
  for (const file of changedFiles) {
    const absolute = resolve(cwd, file);
    if (sources.included.has(absolute)) return true;
    if (!ROOT_TYPECHECK_SOURCE_ROOTS.test(file) || !ROOT_TYPECHECK_SOURCE_EXTENSIONS.test(file)) continue;
    if (ROOT_TYPECHECK_EXCLUDED_PATH.test(file)) continue;
    // A deleted typed source belongs to no program; keep today's run rather
    // than treating it as untyped.
    if (!existsSync(absolute)) return true;
    needsProgram.push(file);
  }
  if (needsProgram.length === 0) return false;
  const programFiles = sources.programFiles();
  if (programFiles === null) return true;
  return needsProgram.some((file) => programFiles.has(resolve(cwd, file)));
}

/**
 * Test typing (`tsconfig.test-typecheck.json`) compiles root/shared/functions/
 * scripts tests and their transitive imports (which exclude almost all of
 * `worker/`, covered independently by `typecheck:worker` and
 * `typecheck:tests:worker`). Skip `typecheck:tests:root` only when every
 * changed code file exists and is absent from that program; missing/unreadable
 * configs, deleted TS/JS files, and compiler/manifest edits fail closed.
 */
export function selectsTestTypecheck(changedFiles: readonly string[], cwd = process.cwd()): boolean {
  if (changedFiles.length === 0) return false;
  if (changedFiles.some((file) =>
    ROOT_DEPENDENCY_PATHS.has(file)
    || file === "tsconfig.base.json"
    || /(?:^|\/)tsconfig[^/]*\.json$/.test(file)
    || ROOT_TYPECHECK_WIDENED_TRIGGERS.some((pattern) => pattern.test(file)))) {
    return true;
  }
  const codeCandidates = changedFiles.filter((file) =>
    /\.[cm]?tsx?$|\.(?:test|spec)\.[cm]?jsx?$/.test(file) || ROOT_TYPECHECK_SOURCE_EXTENSIONS.test(file));
  if (codeCandidates.length === 0) return false;
  const sources = tsconfigSources("tsconfig.test-typecheck.json", cwd);
  if (sources === null) return true;
  const needsProgram: string[] = [];
  for (const file of codeCandidates) {
    const absolute = resolve(cwd, file);
    if (sources.included.has(absolute)) return true;
    if (!existsSync(absolute)) return true;
    needsProgram.push(file);
  }
  if (needsProgram.length === 0) return false;
  const programFiles = sources.programFiles();
  if (programFiles === null) return true;
  return needsProgram.some((file) => programFiles.has(resolve(cwd, file)));
}

function staticLeaf(command: NpmScriptCommand, result: ExecutionResult & { durationMs: number }): GateLeaf {
  return {
    id: command.scriptName,
    command: command.cmd,
    durationMs: result.durationMs,
    exitCode: result.status,
    status: result.aborted ? "skipped" : result.status === 0 ? "passed" : "failed",
    failureTail: result.status === 0 || result.aborted ? "" : formatFailureTail(
      result.output || result.error?.message || formatNpmFailure(result),
    ),
    ...(result.status !== 0 && !result.aborted ? { firstError: gateFailure(result) } : {}),
  };
}

async function runStructuralChecks({
  env = process.env,
  runCommandImpl = runSpawnCommand,
  stdout = process.stdout,
}: Pick<PrStaticCheckOptions, "env" | "runCommandImpl" | "stdout"> = {}): Promise<number> {
  const log = (message: string) => stdout.write(`[check:structural] ${message}\n`);
  const result = await runParallelExecutionUnits(
    STRUCTURAL_CHECKS.map((name) => createExecutionUnit([{
      ...createNpmScriptCommand(name, name === "check:d1-write-fencing" ? [`--rule=${PR_D1_WRITE_FENCING_RULES}`] : []),
      captureOutput: Boolean(env.GITHUB_STEP_SUMMARY),
    }])),
    {
      continueOnError: true,
      maxParallel: resolveStructuralConcurrency(env),
      reporter: { start: (command) => log(command) },
      runCommandImpl,
    },
  );
  appendGateSummary(env.GITHUB_STEP_SUMMARY, result.results.map((outcome) => staticLeaf(outcome.unit.commands[0], outcome)));
  for (const outcome of result.results) {
    if (outcome.output) stdout.write(outcome.output);
    const command = outcome.unit.commands[0];
    log(`${command.scriptName}: ${outcome.status === 0 ? "passed" : formatNpmFailure(outcome)}`);
  }
  log(`${result.results.filter((outcome) => outcome.status === 0).length}/${STRUCTURAL_CHECKS.length} guards passed.`);
  return result.status === 0 ? 0 : 1;
}

const isTestLikePath = (file: string) => STRUCTURAL_TEST_PATH_PATTERNS.some((pattern) => pattern.test(file));

/**
 * Path-scoped PR structural guard selection. Nightly runs the complete
 * `STRUCTURAL_CHECKS` suite via `npm run check:structural` unconditionally.
 */
function selectPrStructuralChecks(changedFiles: readonly string[]): PrStaticCheckCommand[] {
  const prod = changedFiles.filter((file) => !isTestLikePath(file));
  const selected: PrStaticCheckCommand[] = [];
  const hasProd = (pattern: RegExp) => prod.some((file) => pattern.test(file));
  const sharedGuardInfra = hasProd(/^scripts\/lib\/(?:source-files\.mts|report-violations\.mts|cli-args\.mjs)$/);

  if (sharedGuardInfra || hasProd(/^(?:worker\/src|functions|shared\/lib)\/|^scripts\/(?:ci\/check-provider-resilience\.ts|lib\/(?:provider-resilience-registry\.mjs|ts-ast\.mts))$/)) {
    selected.push({ name: "check:provider-resilience" });
  }
  if (sharedGuardInfra || hasProd(/^(?:worker\/src|functions|shared\/lib)\/|^scripts\/(?:ci\/check-fetch-body-timeouts\.ts|lib\/ts-ast\.mts)$/)) {
    selected.push({ name: "check:fetch-body-timeouts" });
  }
  if (sharedGuardInfra || hasProd(/^(?:worker\/src|functions|src|shared)\/|^package\.json$|^worker\/wrangler|^scripts\/(?:ci\/check-runtime-reachability\.ts|lib\/(?:runtime-reachability-policies\.mts|ts-ast\.mts|package-imports\.mts|wrangler-toml\.mjs|missing-artifact-preflight\.mts))$/)) {
    selected.push({ name: "check:runtime-reachability" });
  }
  if (sharedGuardInfra || hasProd(/^(?:src|shared|worker\/src|functions)\/|^package\.json$|^scripts\/(?:ci\/check-architecture-boundaries\.ts|lib\/(?:ts-ast\.mts|package-imports\.mts|homepage-copy-policy\.mjs|automation-registry\.mjs|typed-lint-scope\.mjs|missing-artifact-preflight\.mts))$/)) {
    selected.push({ name: "check:architecture-boundaries" });
  }
  if (sharedGuardInfra || hasProd(/^(?:scripts|worker\/scripts|\.github|docs)\/|^(?:worker\/)?package\.json$|^(?:\.agents|\.codex)\/skills\//)) {
    selected.push({ name: "check:script-entrypoints" });
  }
  if (hasProd(/^shared\/data\/(?:stablecoins|coverage-dispositions)\/|^shared\/lib\/(?:stablecoins|dependency|live-reserve|redemption|reserve-symbol-matchers|chains\/l2beat-audit|methodology-versions\/(?:metadata\.mts|redemption-backstop\.generated\.ts))|^shared\/types\/(?:dependency|reserves|stablecoin-meta)|^worker\/src\/(?:cron\/reserve-adapters|lib\/live-reserves)\/|^scripts\/(?:ci\/check-dependency-review-gaps\.ts|lib\/dependency-coverage-audit\.ts)$/)) {
    selected.push({ name: "check:dependency-review-gaps" });
  }
  if (
    sharedGuardInfra
    || hasProd(/^(?:data|shared\/data|src\/data|src\/content|public\/datasets)\/|^src\/lib\/(?:compare|selector|case-studies|mechanism-explainers|methodology-content|dependency-exposure-content\.json|public-route-inventory)|^src\/app\/(?:dependency-map\/content\.json|screener\/picker\/|methodology\/sections\/)|^src\/components\/selector\/|^shared\/lib\/(?:selector|editorial-style|methodology-versions|stablecoins\/(?:registry|by-mechanism)|classification\/resolve-mechanism-archetype)|^shared\/types\/(?:editorial-content|stablecoin-taxonomy|date-primitives)|^scripts\/(?:ci\/check-editorial-content\.ts|lib\/(?:editorial-content|ts-ast\.mts|missing-artifact-preflight\.mts))/)
    || changedFiles.includes("scripts/fixtures/selector-editorial-examples.md")
  ) {
    selected.push({ name: "check:editorial-content" });
  }
  if (hasProd(/^(?:\.agents|\.claude|\.codex)\/|^scripts\/(?:maintenance\/sync-agent-skills\.mjs|ci\/check-verified-doc-links\.ts|lib\/cli-args\.mjs)$|^package\.json$/)) {
    selected.push({ name: "check:agent-skills" });
  }
  if (sharedGuardInfra || hasProd(/(?:^|\/)AGENTS\.md$|^(?:CLAUDE|CONTRIBUTING)\.md$|^scripts\/(?:ci\/check-agent-guides\.ts|lib\/(?:doc-files|doc-markdown)\.mts)$/)) {
    selected.push({ name: "check:agent-guides" });
  }
  if (sharedGuardInfra || hasProd(/^shared\/(?:data\/(?:safety-score-v9|stablecoins)|lib\/(?:safety-score-v9|stablecoin-id|type-guards)|types\/(?:safety-score-v9|date-primitives))|^scripts\/(?:ci\/check-safety-score-v9-data\.ts|build-data\/build-safety-score-v9-sharded-registries\.ts|lib\/(?:safety-score-v9-[^/]+|cdp-collateralization-drift|generated-artifacts)\.ts)$/)) {
    selected.push({ name: "check:safety-score-v9-data" });
  }
  if (sharedGuardInfra || hasProd(/^shared\/(?:data\/(?:entities|loan-collateral-exposure|stablecoins|safety-score-v9\/lender-collateral-classes-v1\.json)|lib\/(?:entit(?:y|ies)|stablecoins\/status)|types\/(?:entit(?:y|ies)|loan-collateral-exposure|safety-score-v9-lender-book))|^scripts\/(?:ci\/check-entity-registry\.ts|build-data\/build-(?:entity-registry|loan-collateral-exposure)\.ts)$/)) {
    selected.push({ name: "check:entity-registry" });
  }
  if (hasProd(/^(?:shared|worker\/src)\/|^scripts\/(?:maintenance\/weekly-curation-digest\.mjs|ci\/check-review-registry-wiring\.ts|lib\/cli-args\.mjs)$/)) {
    selected.push({ name: "check:review-registry-wiring" });
  }
  if (sharedGuardInfra || hasProd(/^(?:worker\/src|functions|shared\/lib)\/|^scripts\/(?:ci\/check-d1-write-fencing\.ts|lib\/static-guard-baseline\.)|^\.ci\/static-guard-baselines\.json$/)) {
    selected.push({ name: "check:d1-write-fencing", args: [`--rule=${PR_D1_WRITE_FENCING_RULES}`] });
  }

  return selected;
}

function formatNpmFailure(result: ExecutionResult): string {
  const name = result.failedCmd?.match(/^npm run (\S+)/)?.[1] ?? "unknown";
  return `npm run ${name} failed (${result.signal ? `signal ${result.signal}` : `exit ${result.status}`}).`;
}

export function hasOwnedDocsImpact(changedFiles: readonly string[]): boolean {
  return changedFiles.some((file) => {
    if (file.startsWith("docs/") || file === "README.md" || file === "CLAUDE.md") return false;
    return PATH_FAMILIES.some((family) => family.sourceGlobs.some((glob) => matchesOwnershipGlob(file, glob)));
  });
}

// Typed lint runs in its own matrix lane (`static-typed-lint`) with a full
// 16 GB runner heap. In `static-compile`, `lint` / `lint:changed` already runs
// concurrently on the sequential track, so cap the compiler pool at 1 active
// typechecker (`typecheck:worker` peaks ~9.5 GiB; overlapping it with
// `typecheck:tests:root` or `typecheck:tests:worker` + ESLint OOM-kills 16 GiB
// hosted runners with exit 143).
const COMPILE_MAX_PARALLEL = 1;

export function resolvePrStaticMaxParallel(
  _parallel: readonly PrStaticCheckCommand[],
  configured: number,
  group?: PrStaticCheckGroup,
): number {
  if (group === "compile") {
    return Math.min(configured, COMPILE_MAX_PARALLEL);
  }
  return configured;
}

export function partitionPrStaticCheckPlan(commands: readonly PrStaticCheckCommand[]) {
  const sequential: PrStaticCheckCommand[] = [];
  const parallel: Array<{ command: PrStaticCheckCommand; index: number; weight: number }> = [];
  for (const [index, command] of commands.entries()) {
    if (SEQUENTIAL_STATIC_CHECKS.has(command.name)) {
      sequential.push(command);
    } else {
      parallel.push({
        command,
        index,
        weight: PARALLEL_STATIC_CHECK_WEIGHTS.get(command.name) ?? 1,
      });
    }
  }
  parallel.sort((left, right) => right.weight - left.weight || left.index - right.index);
  return {
    sequential,
    parallel: parallel.map(({ command }) => command),
  };
}


export function buildPrStaticCheckPlan(
  changedFiles: readonly string[],
  { cwd = process.cwd(), group, plannedTests }: { cwd?: string; group?: PrStaticCheckGroup; plannedTests?: ReadonlySet<string> } = {},
) {
  const { classification, commands: baselineChecks } = selectPrBaselineChecks(changedFiles, plannedTests);
  const commands: PrStaticCheckCommand[] = [
    {
      name: changedFiles.some((file) => FULL_LINT_TRIGGER_PATHS.has(file) || file.startsWith("scripts/lib/eslint-rules/"))
        ? "lint"
        : "lint:changed",
    },
  ];
  if (!group || group === "typed-lint") {
    // Changed files inside the `lint:typed` globs get the typed config on the PR
    // tier (#2423); the full run stays nightly unless a typed-config input
    // changes. Out-of-scope modules may still have in-scope direct importers.
    // Validate the typed scope before either lane is chosen: a glob-less script fails closed.
    const typedLintPatterns = readTypedLintPatterns();
    if (changedFiles.some((file) => TYPED_LINT_CONFIG_INPUTS.has(file))) {
      commands.push({ name: "lint:typed" });
    } else if (selectTypedLintFiles(changedFiles, { exists: (file) => existsSync(resolve(cwd, file)), patterns: typedLintPatterns }).length > 0
      || changedFiles.some((file) => ROOT_TYPECHECK_SOURCE_EXTENSIONS.test(file)
        && !STRUCTURAL_TEST_PATH_PATTERNS.some((pattern) => pattern.test(file))
        && existsSync(resolve(cwd, file)))) {
      commands.push({ name: "lint:typed:changed" });
    }
  }
  const compile = !group || group === "compile";
  if (compile && selectsRootTypecheck(changedFiles, cwd)) commands.push({ name: "typecheck" });
  const compilerChanged = changedFiles.some((file) => ROOT_DEPENDENCY_PATHS.has(file) || file === "tsconfig.base.json");
  if (compile && selectsTestTypecheck(changedFiles, cwd)) {
    commands.push({ name: "typecheck:tests:root" });
  }
  if (
    classification.workerChanged
    || compilerChanged
    || changedFiles.some((file) =>
      file === "worker/tsconfig.json"
      || file === "worker/tsconfig.tests.json"
      || file.startsWith("shared/test-utils/"))
  ) {
    commands.push({ name: "typecheck:tests:worker" });
  }
  if (compilerChanged || changedFiles.some((file) => file === "tsconfig.guards.json" || /^scripts\/.*\.mjs$/.test(file))) {
    commands.push({ name: "typecheck:guards" });
  }
  if (compilerChanged || changedFiles.some((file) => file.startsWith("shared/contracts/"))) {
    commands.push({ name: "typecheck:contracts" });
  }
  if (changedFiles.length && existsSync(resolve(cwd, ".git"))) {
    commands.push({ name: "git:diff-check" }, { name: "git:ignored-tracked" });
  }

  // This lane has no head-bound LCOV artifact. For 1–5 directly edited critical
  // sources run CRITICAL_COVERAGE_COMPARE_REF=<frozen base> npm run coverage:critical
  // on the PR head in the test workspace. It generates fresh LCOV then invokes
  // check-critical-coverage.ts with the same range. Test/plumbing edits may
  // expand to the full corpus, so never run that producer or trust stale local
  // coverage/lcov.info here. Completeness is mandatory on every PR.
  commands.push(
    { name: "check:env-contract" },
    { name: "check:critical-coverage-completeness" },
  );

  // Both audits stay: `audit:deps` reports any pre-existing production
  // high/critical finding, while the reviewed delta only rejects new
  // production+dev pairs since the frozen base. Neither covers the other.
  if (changedFiles.some((file) => ROOT_DEPENDENCY_PATHS.has(file))) {
    commands.push({ name: "audit:deps" });
  }

  if (changedFiles.some((file) => Object.hasOwn(REVIEWED_DEPENDENCY_AUDIT_PATHS, file))) {
    commands.push({ name: "check:dependency-audit" });
  }
  if (changedFiles.some((file) =>
    (file.startsWith(RESERVE_FIXTURE_PREFIX) && /\.(html|json|txt)(\.gz)?$/.test(file)) ||
    file === "scripts/ci/check-html-fixture-age.ts" ||
    file === "scripts/maintenance/refresh-reserve-html-fixtures.ts"
  )) {
    commands.push({ name: "check:html-fixture-metadata" });
  }
  if (changedFiles.some((file) =>
    SENSITIVE_COPY_ROOTS.some((root) => file === root || file.startsWith(`${root}/`)) ||
    file === "scripts/ci/check-sensitive-page-copy.ts"
  )) {
    commands.push({ name: "check:sensitive-page-copy" });
  }
  if (changedFiles.some(isHomepageCopyPath)) {
    commands.push({ name: "check:homepage-health-copy" });
  }
  const hasSqlSafetyScriptTrigger = changedFiles.some((file) =>
    file === "scripts/ci/check-sql-interpolation-safety.ts"
    || file === "scripts/lib/static-guard-baseline.mjs"
    || file === "scripts/lib/static-guard-baseline.d.mts"
    || file === ".ci/static-guard-baselines.json"
    || hasStaticGuardBaselineEntry(file, cwd)
    || (/^(?:scripts|worker\/scripts|functions)\//.test(file)
      && ROOT_TYPECHECK_SOURCE_EXTENSIONS.test(file)
      && !STRUCTURAL_TEST_PATH_PATTERNS.some((pattern) => pattern.test(file))),
  );
  if (hasSqlSafetyScriptTrigger && !baselineChecks.some((command) => command.name === "check:sql-safety")) {
    commands.push({ name: "check:sql-safety" });
  }
  const hasCronGuardScriptTrigger = changedFiles.some((file) =>
    file === "scripts/ci/check-cron-schedule-sync.ts"
    || file === "scripts/ci/check-cron-connection-budget.ts"
    || file === "scripts/lib/ts-ast.mts",
  );
  if (hasCronGuardScriptTrigger && !baselineChecks.some((command) => command.name === "check:cron-connections")) {
    commands.push({ name: "check:cron-connections" });
  }
  const coverageInputs = changedFiles.filter((file) =>
    /^(?:shared|worker|scripts)\//.test(file) && !STRUCTURAL_TEST_PATH_PATTERNS.some((pattern) => pattern.test(file)));
  const catalogChanged = coverageInputs.some((file) =>
    STABLECOIN_CATALOG_PREFIXES.some((prefix) => file.startsWith(prefix))
    || file === "shared/lib/stablecoins.ts"
    || file.startsWith("shared/types/stablecoin-meta")
    || file === "scripts/lib/stablecoin-catalog-sources.ts"
    || file === "scripts/maintenance/run-coverage-audit.ts");
  const domains = [
    ["oracle-risk", /oracle-risk/],
    ["mechanism-archetype", /mechanism-archetype/],
    ["redemption-backstops", /redemption-backstop|^shared\/(?:types\/redemption|lib\/(?:live-reserve-adapters|methodology-versions\/constants))/],
  ] as const;
  const args = domains.filter(([, pattern]) => catalogChanged || coverageInputs.some((file) => pattern.test(file)))
    .map(([domain]) => `--domain=${domain}`);
  if (args.length) commands.push({ name: "audit:coverage", args });
  commands.push(...baselineChecks);


  const seenNames = new Set(commands.map((command) => command.name));
  for (const structuralCommand of selectPrStructuralChecks(changedFiles)) {
    if (seenNames.has(structuralCommand.name)) continue;
    seenNames.add(structuralCommand.name);
    commands.push(structuralCommand);
  }


  // Baseline commands include worker typing, so filter the shared inventory too.
  return {
    classification,
    commands: group
      ? commands.filter((command) => {
        if (group === "typed-lint") return Boolean(TYPED_LINT_STATIC_CHECKS[command.name]);
        if (group === "compile") return Boolean(COMPILE_STATIC_CHECKS[command.name]);
        return !COMPILE_STATIC_CHECKS[command.name] && !TYPED_LINT_STATIC_CHECKS[command.name];
      })
      : commands,
  };
}

/** Shared selector inventory for PR and focused authoring checks; never includes structural guards. */
export function selectPrBaselineChecks(changedFiles: readonly string[], plannedTests: ReadonlySet<string> = new Set()) {
  const classification = classifyChangedFiles(changedFiles);
  const commands: PrStaticCheckCommand[] = [];
  if (classification.docsChanged) {
    commands.push(...remainingDocCommands(plannedTests).map((command) => ({
      name: command.args[0] === "run" ? command.args[1] : command.id,
      manifestCommand: command,
    })));
  } else if (hasOwnedDocsImpact(changedFiles)) {
    commands.push({ name: "check:doc-sync" });
  }

  if (classification.pagesChanged) {
    commands.push({ name: "check:site-csp-sync" });
  }
  // The catalog guard also consumes Worker matcher definitions and canonical-chain pins (#2855).
  if (classification.pagesChanged || changedFiles.some(file =>
    file === "worker/scripts/lib/mint-burn-bridge-coverage.ts" ||
    file === "scripts/lib/ts-ast.mts" ||
    /^worker\/src\/lib\/mint-burn-(?:contracts|canonical-chain|bridge-classifier)[\w-]*\.ts$/.test(file))) {
    commands.push({ name: "check:stablecoin-data" });
  }
  const artifactArgs = prArtifactCheckArgs(changedFiles);
  if (artifactArgs.length) commands.push({ name: "check:generated-artifacts", args: artifactArgs });
  if (classification.workerChanged) {
    commands.push(
      { name: "typecheck:worker" },
      { name: "check:cron-connections" },
      { name: "check:migrations" },
      { name: "check:sql-safety" },
      { name: "check:worker-config" },
      { name: "check:worker-package" },
    );
  } else if (changedFiles.some((file) => WORKER_CONFIG_TRIGGER_PATHS.has(file))) {
    commands.push({ name: "check:worker-config" });
  }
  const isProductionInput = (file: string) => !STRUCTURAL_TEST_PATH_PATTERNS.some((pattern) => pattern.test(file));
  if (changedFiles.some((file) => isProductionInput(file) && (
    FROZEN_INVARIANT_TRIGGER_PATHS.has(file) ||
    STABLECOIN_CATALOG_PREFIXES.some((prefix) => file.startsWith(prefix))
  ))) {
    commands.push({ name: "check:frozen-invariants" });
  }
  if (changedFiles.some((file) => FAILURE_SCENARIO_TRIGGER_PATHS.has(file))) {
    commands.push({ name: "check:failure-scenarios" });
  }
  return { classification, commands };
}

export function resolvePrDependencyAuditBase(
  env: NodeJS.ProcessEnv,
  head: string,
  execGit: (args: string[]) => string = (args) => execFileSync("git", args, { encoding: "utf8" }),
): string {
  if (env.PR_BASE_SHA) return env.PR_BASE_SHA;
  try {
    const baseSha = execGit(["merge-base", head, "origin/main"]).trim();
    if (!/^[a-f0-9]{40}$/i.test(baseSha)) throw new Error("merge-base did not return a commit SHA");
    return baseSha;
  } catch {
    throw new Error("Cannot resolve dependency-audit base; fetch origin/main or set the frozen PR_BASE_SHA.");
  }
}

/** Binds frozen refs into the static leaves that need them. Every runner that
 * expands the static plan (check:pr:static, check:pr) uses this one
 * owner, so a leaf cannot silently lose its range or audit base. */
export function prStaticLeafArgs(
  command: { name: string; args?: readonly string[] },
  refs: { base: string; head: string; auditBase?: () => string },
): string[] {
  if (command.name === "git:diff-check") return ["diff", "--check", "--end-of-options", `${refs.base}...${refs.head}`, "--"];
  if (command.name === "lint:changed" || command.name === "lint:typed:changed") {
    return [`--base=${refs.base}`, `--head=${refs.head}`];
  }
  if (command.name === "check:dependency-audit") return [`--new-since=${refs.auditBase ? refs.auditBase() : refs.base}`];
  return [...(command.args ?? [])];
}

/** Preserve direct npm exec docs checks alongside npm-script static leaves. */
export function createPrStaticLeafCommand(command: PrStaticCheckCommand, args: readonly string[]): NpmScriptCommand {
  if (command.name === "git:diff-check") return { ...createSpawnCommand("git", args), scriptName: command.name };
  if (command.name === "git:ignored-tracked") {
    return {
      ...createSpawnCommand("node", GIT_IGNORED_TRACKED_COMMAND.args),
      scriptName: command.name,
    };
  }
  if (command.name === "typecheck:guards" || command.name === "typecheck:contracts") {
    const config = command.name === "typecheck:guards" ? "tsconfig.guards.json" : "shared/contracts/tsconfig.json";
    return { ...createSpawnCommand("node", ["node_modules/typescript-7/bin/tsc", "-p", config]), scriptName: command.name };
  }
  if (command.manifestCommand) {
    return { ...createSpawnCommand("npm", command.manifestCommand.args), scriptName: command.name };
  }
  return createNpmScriptCommand(command.name, args);
}

export async function runPrStaticChecks({
  argv = process.argv.slice(2),
  changedFiles: suppliedChangedFiles,
  env = process.env,
  runCommandImpl = runSpawnCommand,
  stderr = process.stderr,
  stdout = process.stdout,
}: PrStaticCheckOptions = {}): Promise<number> {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      base: { type: "string" }, head: { type: "string" }, group: { type: "string" },
      json: { type: "boolean" }, staged: { type: "boolean" }, structural: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, "Usage: npm run check:pr:static -- [--structural | --group=compile|guards|typed-lint --base <ref> --head <ref> --json]", stdout)) return 0;
  if (values.structural) {
    if (argv.length !== 1) throw new Error("--structural cannot be combined with other options.");
    return runStructuralChecks({ env, runCommandImpl, stdout });
  }
  const startedAt = Date.now();
  const defaults = parseChangedFileArgs([], env);
  const base = typeof values.base === "string" ? values.base : defaults.base;
  const head = typeof values.head === "string" ? values.head : defaults.head;
  if (values.staged) throw new Error("check:pr:static requires a --base/--head range; use check:focused --staged for index-selected checks.");
  const json = values.json === true;
  const groupValue = values.group;
  if (groupValue !== undefined && groupValue !== "compile" && groupValue !== "guards" && groupValue !== "typed-lint") {
    throw new Error(`Unknown --group value: ${groupValue}. Expected compile, guards, or typed-lint.`);
  }
  const group: PrStaticCheckGroup | undefined = groupValue;
  const changedFiles = suppliedChangedFiles ? [...suppliedChangedFiles] : collectChangedFiles({ base, head });
  const plannedTests = group === "guards" && env.PR_TEST_PLAN_FILE
    ? new Set(readPrTestPlan(env.PR_TEST_PLAN_FILE, base).shards.flat())
    : undefined;
  const { classification, commands } = buildPrStaticCheckPlan(changedFiles, { group, plannedTests });
  const logOutput = json ? stderr : stdout;
  const log = (message: string) => logOutput.write(message + "\n");
  log(
    `[check:pr:static] ${changedFiles.length} changed file(s); ` +
      `pages=${classification.pagesChanged}, worker=${classification.workerChanged}` +
      `${group ? `, group=${group}` : ""}.`,
  );
  const runnableCommands = commands.map((command) => ({
    ...command,
    args: prStaticLeafArgs(command, { base, head, auditBase: () => resolvePrDependencyAuditBase(env, head) }),
  }));
  const { sequential, parallel } = partitionPrStaticCheckPlan(runnableCommands);
  const configuredParallel = Number.parseInt(env.PR_STATIC_MAX_PARALLEL ?? "3", 10);
  const maxParallel = resolvePrStaticMaxParallel(
    parallel,
    Number.isFinite(configuredParallel) && configuredParallel > 0 ? configuredParallel : 3,
    group,
  );
  const reporter = {
    start: (cmd: string) => log(`[check:pr:static] ${cmd}`),
  };
  // Each leaf is independent. Preserve the separate lint lane and bounded
  // compile pool, collecting outcomes in plan order even after a failure.
  const runPool = (pool: readonly PrStaticCheckCommand[], concurrency: number) =>
    runParallelExecutionUnits(pool.map((command) => createExecutionUnit([{
      ...createPrStaticLeafCommand(command, command.args ?? []),
      captureOutput: json || Boolean(env.GITHUB_STEP_SUMMARY),
    }], { command })), {
      continueOnError: true,
      getCommandEnv: () => ({ ...env, PR_BASE_SHA: base, PR_HEAD_SHA: head }) as Record<string, string>,
      maxParallel: concurrency,
      reporter,
      runCommandImpl,
    });
  const pools = await Promise.all([runPool(sequential, 1), runPool(parallel, maxParallel)]);
  const outcomes = new Map(pools.flatMap((pool) => pool.results.map((result) => [result.unit.command, result] as const)));
  const laneReports = runnableCommands.map((command) => {
    const outcome = outcomes.get(command);
    if (!outcome) throw new Error(`Missing static result for ${command.name}`);
    if (!json && outcome.output) stdout.write(outcome.output);
    return staticLeaf(outcome.unit.commands[0], outcome);
  });
  appendGateSummary(env.GITHUB_STEP_SUMMARY, laneReports);
  const failed = pools.some((pool) => pool.status !== 0);
  const report: GateReport<typeof classification> = {
    base,
    head,
    changedFiles,
    classification,
    lanes: laneReports,
    status: failed ? "failed" : "passed",
    durationMs: Math.max(0, Date.now() - startedAt),
  };
  if (!json) {
    for (const lane of laneReports) {
      const message = `[check:pr:static] ${lane.status}: ${lane.command} (${lane.durationMs} ms)`;
      if (lane.status === "passed") log(message);
      else stderr.write(`${message} — ${lane.firstError ?? "cancelled"}\n`);
    }
  }
  reportGateResult(report, { json, label: "check:pr:static", stderr, stdout });
  return failed ? 1 : 0;
}

runDirectCli(import.meta.url, () => runPrStaticChecks().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`[check:pr:static] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
));
