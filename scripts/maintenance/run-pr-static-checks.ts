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
import { resolveScriptImportClosure } from "../lib/automation-registry.mjs";
import {
  STATIC_GUARD_MANIFEST, STRUCTURAL_GUARDS,
  type PrStaticCheckGroup, type StaticGuard,
} from "../lib/static-guard-manifest.mts";

export { PR_D1_WRITE_FENCING_RULES, type PrStaticCheckGroup } from "../lib/static-guard-manifest.mts";

const BY_NAME = new Map(STATIC_GUARD_MANIFEST.map((guard) => [guard.scriptName, guard]));
const PR_GUARDS = STATIC_GUARD_MANIFEST.filter((guard) => guard.tiers.includes("pr"));
const NIGHTLY_STRUCTURAL = STRUCTURAL_GUARDS.filter((guard) => guard.tiers.includes("nightly"));
export const STRUCTURAL_CHECKS = NIGHTLY_STRUCTURAL.map((guard) => guard.scriptName);

const STRUCTURAL_TEST_PATH_PATTERNS = [
  /(^|\/)__tests__(?:\/|$)/,
  /\.test\.tsx?$/,
  /(^|\/)test-utils(?:\/|$)/,
  /(^|\/)test-helpers(?:\/|$)/,
  /(^|\/)__mocks__(?:\/|$)/,
  /(^|\/)fixtures(?:\/|$)/,
];
const DEFAULT_STRUCTURAL_CONCURRENCY = 3;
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

export interface PrStaticCheckCommand {
  name: string;
  args?: string[];
  manifestCommand?: PrLaneCommandDefinition;
}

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
    ROOT_TYPECHECK_WIDENED_TRIGGERS.some((pattern) => pattern.test(file)))) {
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
    NIGHTLY_STRUCTURAL.map((guard) => createExecutionUnit([{
      ...createNpmScriptCommand(guard.scriptName, [...(guard.args ?? [])]),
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

function matchesInputs(guard: StaticGuard, changedFiles: readonly string[]): boolean {
  return changedFiles.some((file) => {
    if (guard.productionOnly && isTestLikePath(file)) return guard.fixtures?.includes(file) ?? false;
    return (guard.watchEntry && file === guard.entry)
      || guard.roots.some((prefix) => file.startsWith(prefix))
      || guard.extraInputs.some((input) => typeof input === "string" ? file === input : input.test(file));
  });
}

// Import edges supplement pinned triggers (including deleted inputs, fixtures
// and non-imported data). They must never replace a declared input. Any
// unexpected unresolved local import or unreadable root fails closed.
interface StructuralImportClosure {
  readonly files: ReadonlySet<string>;
  readonly failClosed: boolean;
}
const structuralImports = new Map<string, StructuralImportClosure>();
type ImportClosureOptions = Parameters<typeof resolveScriptImportClosure>[1];
function importsFor(guard: StaticGuard, options?: ImportClosureOptions): StructuralImportClosure {
  if (!options) {
    const cached = structuralImports.get(guard.id);
    if (cached) return cached;
  }
  let closure: StructuralImportClosure;
  const dynamicTargets = guard.dynamicImportTargets ?? [];
  const roots = [guard.entry, ...dynamicTargets.map(({ target }) => target)];
  const allowed = new Set(dynamicTargets.map(({ diagnostic }) => diagnostic));
  try {
    const resolved = resolveScriptImportClosure(roots, options);
    const unexpectedUnresolved = resolved.unresolved.some((entry) => !allowed.has(entry));
    closure = { files: new Set(resolved.files), failClosed: unexpectedUnresolved };
  } catch {
    closure = { files: new Set(), failClosed: true };
  }
  if (!options) structuralImports.set(guard.id, closure);
  return closure;
}

function commandFor(guard: StaticGuard, args = guard.args): PrStaticCheckCommand {
  return args ? { name: guard.scriptName, args: [...args] } : { name: guard.scriptName };
}

function requireGuard(name: string): StaticGuard {
  const guard = BY_NAME.get(name);
  if (!guard) {
    throw new Error(`Unregistered PR static check "${name}" is missing from STATIC_GUARD_MANIFEST.`);
  }
  return guard;
}

export function selectPrStructuralChecks(
  changedFiles: readonly string[],
  options?: ImportClosureOptions,
): PrStaticCheckCommand[] {
  const prod = changedFiles.filter((file) => !isTestLikePath(file));
  return STRUCTURAL_GUARDS.filter((guard) => {
    if (!guard.tiers.includes("pr")) return false;
    if (matchesInputs(guard, changedFiles)) return true;
    if (prod.length === 0) return false;
    const closure = importsFor(guard, options);
    return closure.failClosed || prod.some((file) => closure.files.has(file));
  }).map((guard) => commandFor(guard));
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
    const guard = requireGuard(command.name);
    if (guard.sequential) {
      sequential.push(command);
    } else {
      parallel.push({
        command,
        index,
        weight: guard.weight,
      });
    }
  }
  parallel.sort((left, right) => right.weight - left.weight || left.index - right.index);
  return {
    sequential,
    parallel: parallel.map(({ command }) => command),
  };
}

function coverageArgs(guard: StaticGuard, changedFiles: readonly string[]): string[] {
  const coverageInputs = changedFiles.filter((file) =>
    /^(?:shared|worker|scripts)\//.test(file) && !isTestLikePath(file));
  const catalogChanged = matchesInputs(guard, coverageInputs);
  const domains = [
    ["oracle-risk", /oracle-risk/],
    ["mechanism-archetype", /mechanism-archetype/],
    ["redemption-backstops", /redemption-backstop|^shared\/(?:types\/redemption|lib\/live-reserve-adapters)/],
  ] as const;
  return domains.filter(([, pattern]) => catalogChanged || coverageInputs.some((file) => pattern.test(file)))
    .map(([domain]) => `--domain=${domain}`);
}

const additionalWorkerGuards = PR_GUARDS
  .filter((guard) => guard.prOnlyInputs)
  .sort((a, b) => a.prOnlyInputs!.order - b.prOnlyInputs!.order);

function selectAdditionalWorkerGuards(changedFiles: readonly string[], cwd: string): PrStaticCheckCommand[] {
  return additionalWorkerGuards.filter((guard) => {
    const { sourceRoots, includeBaselines } = guard.prOnlyInputs!;
    return matchesInputs(guard, changedFiles) || changedFiles.some((file) =>
      (includeBaselines && hasStaticGuardBaselineEntry(file, cwd))
      || (sourceRoots?.some((root) => file.startsWith(root)) && ROOT_TYPECHECK_SOURCE_EXTENSIONS.test(file) && !isTestLikePath(file)));
  }).map((guard) => commandFor(guard));
}

export function buildPrStaticCheckPlan(
  changedFiles: readonly string[],
  { cwd = process.cwd(), group, plannedTests }: { cwd?: string; group?: PrStaticCheckGroup; plannedTests?: ReadonlySet<string> } = {},
) {
  const { classification, commands: baselineChecks } = selectPrBaselineChecks(changedFiles, plannedTests);
  const commands: PrStaticCheckCommand[] = [];
  const typedPatterns = !group || group === "typed-lint" ? readTypedLintPatterns() : [];
  const exists = (file: string) => existsSync(resolve(cwd, file));
  function selectDirect(guard: StaticGuard): boolean {
    switch (guard.when) {
      case "always": return true;
      case "git": return changedFiles.length > 0 && exists(".git");
      case "changed-lint": return !commands.some(({ name }) => name === "lint");
      case "changed-typed-lint":
        if (commands.some(({ name }) => name === "lint:typed")) return false;
        // Out-of-scope sources may still have in-scope direct importers.
        return selectTypedLintFiles(changedFiles, { exists, patterns: typedPatterns }).length > 0
          || changedFiles.some((file) => ROOT_TYPECHECK_SOURCE_EXTENSIONS.test(file) && !isTestLikePath(file) && exists(file));
      case "root-program": return selectsRootTypecheck(changedFiles, cwd);
      case "test-program": return selectsTestTypecheck(changedFiles, cwd);
      case "worker": return classification.workerChanged || matchesInputs(guard, changedFiles);
      case "sensitive-copy": return matchesInputs(guard, changedFiles) || changedFiles.some((file) =>
        SENSITIVE_COPY_ROOTS.some((root) => file === root || file.startsWith(`${root}/`)));
      case "homepage": return changedFiles.some(isHomepageCopyPath);
      case undefined: return matchesInputs(guard, changedFiles);
      default:
        throw new Error(`Unsupported direct guard selector "${String(guard.when)}" for "${guard.scriptName}".`);
    }
  }

  for (const guard of PR_GUARDS) {
    if (guard.phase === "direct" && (!group || guard.group === group) && selectDirect(guard)) {
      commands.push(commandFor(guard));
    }
  }
  if (!group || group === "guards") {
    if (!classification.workerChanged) commands.push(...selectAdditionalWorkerGuards(changedFiles, cwd));
    for (const guard of PR_GUARDS.filter(({ phase }) => phase === "coverage")) {
      const args = coverageArgs(guard, changedFiles);
      if (args.length) commands.push(commandFor(guard, args));
    }
  }
  for (const command of baselineChecks) {
    const guard = requireGuard(command.name);
    if (!group || guard.group === group) commands.push(command);
  }
  if (!group || group === "guards") {
    const seen = new Set(commands.map(({ name }) => name));
    for (const command of selectPrStructuralChecks(changedFiles)) {
      if (!seen.has(command.name)) commands.push(command);
    }
  }
  return { classification, commands };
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
    for (const guard of PR_GUARDS) {
      if (guard.when === "owned-docs") commands.push(commandFor(guard));
    }
  }

  for (const guard of PR_GUARDS) {
    if (guard.phase !== "baseline") continue;
    switch (guard.when) {
      case "artifacts": {
        const args = prArtifactCheckArgs(changedFiles);
        if (args.length) commands.push(commandFor(guard, args));
        break;
      }
      case "pages":
        if (classification.pagesChanged || (!guard.prOnlyInputs && matchesInputs(guard, changedFiles))) {
          commands.push(commandFor(guard));
        }
        break;
      case "worker":
        if (classification.workerChanged || (!guard.prOnlyInputs && matchesInputs(guard, changedFiles))) {
          commands.push(commandFor(guard));
        }
        break;
      case undefined:
        if (!guard.prOnlyInputs && matchesInputs(guard, changedFiles)) commands.push(commandFor(guard));
        break;
      default:
        throw new Error(`Unsupported baseline guard selector "${String(guard.when)}" for "${guard.scriptName}".`);
    }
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
