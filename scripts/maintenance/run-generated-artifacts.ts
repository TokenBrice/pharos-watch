#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, globSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";
import { collectModuleSpecifiers, resolveModulePattern, resolveModuleSpecifier } from "../lib/pr-import-graph.mts";
import { stablecoinWorkspaceDigest } from "../test/ensure-fresh-stablecoin-artifacts";
import {
  createExecutionUnit,
  runExecutionUnit,
  runShellCommand,
  runSpawnCommand,
  type CommandImplementation,
} from "../lib/command-runner.mts";
import { buildGeneratedArtifactPhases, GENERATED_ARTIFACT_REGISTRY, selectCheckableArtifactIds } from "../lib/automation-registry.mjs";
import { selectChangedGeneratedArtifactIds } from "../ci/select-generated-artifacts.mts";
import { collectChangedFiles, collectGitPaths, collectStagedFiles } from "../lib/changed-files.mts";
import { DRIFT_PREFIX } from "../lib/generated-artifacts";
import { CliUsageError, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { cachedGlobMatcher } from "../lib/glob-matcher.mts";

// Artifacts run through a topological ready-queue DAG scheduler respecting
// declared `dependsOn` edges plus plan-order edges between artifacts whose
// paths overlap (see buildOverlapRunAfter). Four-way concurrency keeps heavy
// builders from stacking up on constrained runners.
export const GENERATED_ARTIFACTS_MAX_PARALLEL = 4;

interface GeneratedArtifactOptions {
  automatic?: boolean;
  bootstrap?: boolean;
  buildLifecycles?: readonly string[];
  check?: boolean;
  cwd?: string;
  includeHistory?: boolean;
  integrityOnly?: boolean;
  only?: readonly string[];
  phases?: readonly number[];
  requireFresh?: boolean;
  skipExistingDeps?: boolean;
}

interface GeneratedArtifactDefinition {
  id: string;
  command: string;
  script?: string;
  bootstrap?: boolean;
  buildLifecycle?: string;
  dependsOn?: string[];
  outputPaths?: string[];
  requiresGitHistory?: boolean;
  sourcePaths?: string[];
}

interface GeneratedArtifactPhase {
  phase: number;
  artifacts: GeneratedArtifactDefinition[];
}

interface ArtifactExecutionUnit {
  id: string;
  commands: string[];
  dependsOn?: string[];
  runAfter?: string[];
}

interface ArtifactExecutionPhase {
  phase: number;
  units: ArtifactExecutionUnit[];
}

interface RunnerUnitResult {
  output?: string;
  status: number;
  failedCmd: string | null;
  aborted: boolean;
  error?: Error;
  durationMs: number;
  index: number;
  unit: ArtifactExecutionUnit;
}

interface ArtifactRunResult extends RunnerUnitResult {
  id: string;
  phase: number;
  statusLabel: "passed" | "tainted" | "failed";
  taintedBy: string[];
}

interface GeneratedArtifactsResult {
  status: number;
  failedCmd: string | null;
  aborted: boolean;
  error?: Error;
  failures: RunnerUnitResult[];
  results: ArtifactRunResult[];
}

const OUTPUT_GLOB_PATTERN = /[*?[\]{}]/;

function hasExistingOutputs(outputPaths: readonly string[] | undefined, cwd: string): boolean {
  if (!outputPaths || outputPaths.length === 0) return false;
  for (const outputPath of outputPaths) {
    if (!outputPath || OUTPUT_GLOB_PATTERN.test(outputPath)) return false;
    const fullPath = resolve(cwd, outputPath);
    if (!existsSync(fullPath)) return false;
    if (statSync(fullPath).isDirectory() && readdirSync(fullPath).length === 0) return false;
  }
  return true;
}

// Hash at dispatch, after producers have finished. Include filenames, boundaries
// and directory membership so deletions, additions and same-size edits invalidate.
function digestPaths(cwd: string, paths: Iterable<string>): string {
  const hash = createHash("sha256");
  function visit(path: string) {
    const absolute = resolve(cwd, path);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    hash.update(JSON.stringify([path, stat?.isDirectory() ? "dir" : stat?.size ?? null]));
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const name of readdirSync(absolute).sort()) visit(join(path, name));
    } else if (stat.isFile()) {
      hash.update(readFileSync(absolute));
    } else {
      throw new Error(`Cannot cache non-regular path: ${path}`);
    }
  }
  for (const path of [...new Set(paths)].sort()) visit(path);
  return hash.digest("hex");
}

function bootstrapInputDigest(cwd: string, artifact: GeneratedArtifactDefinition, command: string) {
  const paths = new Set(["package.json", "package-lock.json", "tsconfig.json", "tsconfig.base.json"]);
  if (!artifact.script) return null;
  const pending = [artifact.script];
  while (pending.length) {
    const file = pending.pop()!;
    if (paths.has(file)) continue;
    paths.add(file);
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const source = readFileSync(resolve(cwd, file), "utf8");
    // Dynamic/CJS requires or template-interpolated imports bypass static module discovery: fail closed.
    if (/\brequire\s*\(/.test(source) || /`[^`]*\$\{[^`]*\b(?:import|require)\b/.test(source)) return null;
    const imports = collectModuleSpecifiers(source);
    if (imports.unterminated) return null;
    for (const specifier of imports.specifiers) {
      const dependency = resolveModuleSpecifier(specifier, file, { cwd });
      if (dependency.kind === "unresolved") return null;
      if (dependency.kind === "file") pending.push(dependency.file);
    }
    for (const pattern of imports.patterns) {
      const expansion = resolveModulePattern(pattern, file, { cwd });
      if (expansion.unresolved) return null;
      pending.push(...expansion.files);
    }
  }
  for (const path of artifact.sourcePaths ?? []) {
    if (!OUTPUT_GLOB_PATTERN.test(path)) paths.add(path);
    else for (const match of globSync(path, { cwd })) {
      if (statSync(resolve(cwd, match)).isFile()) paths.add(match);
    }
  }
  for (const id of artifact.dependsOn ?? []) {
    const dependency = GENERATED_ARTIFACT_REGISTRY.find((entry) => entry.id === id);
    for (const path of dependency?.outputPaths ?? []) paths.add(path);
  }
  // A source glob can also cover its own output (changelogs/index.ts).
  for (const path of artifact.outputPaths ?? []) paths.delete(path);
  const publicationDay = artifact.id === "llms-txt" ? new Date().toISOString().slice(0, 10) : null;
  return createHash("sha256").update(JSON.stringify([
    process.version, command, publicationDay, artifact.sourcePaths, digestPaths(cwd, paths),
  ])).digest("hex");
}

function cachedBootstrapCommand(
  run: CommandImplementation, cwd: string, units: ArtifactExecutionUnit[], skippedIds: string[],
): CommandImplementation {
  const byCommand = new Map<string, string | undefined>();
  for (const { commands: [command], id } of units) {
    byCommand.set(command, byCommand.has(command) ? undefined : id);
  }
  return async (command, env, options) => {
    const id = byCommand.get(command);
    const artifact: (GeneratedArtifactDefinition & { stampCacheable?: boolean }) | undefined = GENERATED_ARTIFACT_REGISTRY.find((entry) => entry.id === id);
    if (!artifact?.outputPaths?.length || artifact.requiresGitHistory || artifact.stampCacheable === false) {
      return run(command, env, options);
    }
    const outputs = artifact.outputPaths;
    const stamp = resolve(cwd, ".cache/generated-artifacts", artifact.id + ".stamp");
    const output = () => hasExistingOutputs(outputs, cwd) ? digestPaths(cwd, outputs) : null;
    let inputs: string | null;
    try {
      inputs = bootstrapInputDigest(cwd, artifact, command);
      const existing = inputs && existsSync(stamp) ? output() : null;
      if (existing && readFileSync(stamp, "utf8") === inputs + "\n" + existing) {
        skippedIds.push(artifact.id);
        return 0;
      }
    } catch {
      // A missing import or unreadable stamp must fall back to the generator.
      inputs = null;
    }
    const result = await run(command, env, options);
    if (inputs && (typeof result === "number" ? result === 0 : !result.aborted && result.status === 0)) {
      try {
        const digest = output();
        if (digest && inputs === bootstrapInputDigest(cwd, artifact, command)) {
          mkdirSync(dirname(stamp), { recursive: true });
          atomicWriteFileSync(stamp, inputs + "\n" + digest);
        }
      } catch {
        // Local cache failures cannot invalidate a successful build.
      }
    }
    return result;
  };
}

function globPrefix(pattern: string): string {
  const index = pattern.search(OUTPUT_GLOB_PATTERN);
  return index < 0 ? pattern : pattern.slice(0, index);
}

// Conservative: a directory contains its paths, and two globs overlap when one
// static prefix contains the other.
function pathsOverlap(left: string, right: string): boolean {
  const leftIsGlob = OUTPUT_GLOB_PATTERN.test(left);
  const rightIsGlob = OUTPUT_GLOB_PATTERN.test(right);
  if (leftIsGlob && rightIsGlob) {
    const leftPrefix = globPrefix(left);
    const rightPrefix = globPrefix(right);
    return leftPrefix.startsWith(rightPrefix) || rightPrefix.startsWith(leftPrefix);
  }
  if (leftIsGlob || rightIsGlob) {
    const [path, pattern] = leftIsGlob ? [right, left] : [left, right];
    return cachedGlobMatcher(pattern)(path) || globPrefix(pattern).startsWith(`${path}/`);
  }
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/**
 * Phase barriers once ordered every cross-phase pair, so a lower-phase consumer
 * read the previous on-disk output before a later-phase producer rewrote it.
 * Keep that plan order (phase, then registry order) for any two artifacts where
 * one writes a path the other reads or writes, even without a declared
 * `dependsOn` edge. These edges only order work: they neither select artifacts
 * nor taint results.
 */
function buildOverlapRunAfter(artifacts: readonly GeneratedArtifactDefinition[]): Map<string, string[]> {
  const runAfter = new Map<string, string[]>();
  artifacts.forEach((later, index) => {
    const laterOutputs = later.outputPaths ?? [];
    const laterPaths = [...(later.sourcePaths ?? []), ...laterOutputs];
    runAfter.set(later.id, artifacts.slice(0, index)
      .filter((earlier) =>
        (earlier.outputPaths ?? []).some((path) => laterPaths.some((other) => pathsOverlap(path, other)))
        || (earlier.sourcePaths ?? []).some((path) => laterOutputs.some((other) => pathsOverlap(path, other))))
      .map(({ id }) => id));
  });
  return runAfter;
}

function planGeneratedArtifactExecutionPhases({
  automatic = false,
  bootstrap = false,
  buildLifecycles = [],
  check = false,
  cwd = process.cwd(),
  includeHistory = false,
  integrityOnly = false,
  only = [],
  phases = [],
  requireFresh = false,
  skipExistingDeps = false,
}: GeneratedArtifactOptions = {}): { executionPhases: ArtifactExecutionPhase[]; skippedIds: string[] } {
  if (integrityOnly && !check) throw new CliUsageError("--integrity-only requires --check");
  if (requireFresh && !check) throw new CliUsageError("--require-fresh requires --check");
  if (integrityOnly && requireFresh) throw new CliUsageError("--integrity-only cannot be combined with --require-fresh");
  if (includeHistory && (check || !bootstrap)) {
    throw new CliUsageError("--include-history requires --bootstrap (and cannot be combined with --check)");
  }
  const registryPhases: GeneratedArtifactPhase[] = buildGeneratedArtifactPhases({
    bootstrap,
    buildLifecycles: [...buildLifecycles],
    check,
    includeHistory,
    integrityOnly,
    only: [...only],
    phases: [...phases],
    requireFresh,
  });
  if (!automatic && only.length > 0 && registryPhases.length === 0) {
    const filters = [
      check && "--check",
      bootstrap && "--bootstrap",
      buildLifecycles.length && `--build-lifecycle=${buildLifecycles.join(",")}`,
      phases.length && `--phase=${phases.join(",")}`,
    ].filter(Boolean).join(" ");
    const runner = check ? "npm run check:generated-artifacts --" : "node --import tsx scripts/maintenance/run-generated-artifacts.ts";
    throw new CliUsageError(
      `--only=${only.join(",")} selects no artifacts with ${filters}. Try ${runner} --only=${only.join(",")}.`,
    );
  }
  const runAfterById = buildOverlapRunAfter(registryPhases.flatMap(({ artifacts }) => artifacts));

  const skippedIds: string[] = [];
  const effectiveSkipExistingDeps = skipExistingDeps && !check && (only.length > 0 || buildLifecycles.length > 0);
  if (!effectiveSkipExistingDeps) {
    return {
      executionPhases: registryPhases.map(({ phase, artifacts }) => ({
        phase,
        units: artifacts.map<ArtifactExecutionUnit>((artifact) =>
          createExecutionUnit([artifact.command], {
            dependsOn: artifact.dependsOn ?? [],
            id: artifact.id,
            runAfter: runAfterById.get(artifact.id) ?? [],
          }),
        ),
      })),
      skippedIds,
    };
  }

  const onlySet = new Set(only);
  const buildLifecycleSet = new Set(buildLifecycles);
  const phaseSet = new Set(phases);
  const artifactById = new Map<string, GeneratedArtifactDefinition>();
  const directTargetIds = new Set<string>();

  for (const { phase, artifacts } of registryPhases) {
    for (const artifact of artifacts) {
      artifactById.set(artifact.id, artifact);
      const isDirectTarget =
        (!bootstrap || artifact.bootstrap === true || (includeHistory && artifact.requiresGitHistory === true))
        && (buildLifecycleSet.size === 0 || (artifact.buildLifecycle !== undefined && buildLifecycleSet.has(artifact.buildLifecycle)))
        && (onlySet.size === 0 || onlySet.has(artifact.id))
        && (phaseSet.size === 0 || phaseSet.has(phase));
      if (isDirectTarget) directTargetIds.add(artifact.id);
    }
  }

  const skipDecision = new Map<string, boolean>();
  const visiting = new Set<string>();
  const canSkipArtifact = (id: string): boolean => {
    const cached = skipDecision.get(id);
    if (cached !== undefined) return cached;
    if (directTargetIds.has(id) || visiting.has(id)) {
      skipDecision.set(id, false);
      return false;
    }
    const artifact = artifactById.get(id);
    if (!artifact || !hasExistingOutputs(artifact.outputPaths, cwd)) {
      skipDecision.set(id, false);
      return false;
    }
    visiting.add(id);
    let allDepsSkipped = true;
    for (const depId of artifact.dependsOn ?? []) {
      if (!artifactById.has(depId)) continue;
      if (!canSkipArtifact(depId)) {
        allDepsSkipped = false;
        break;
      }
    }
    visiting.delete(id);
    skipDecision.set(id, allDepsSkipped);
    return allDepsSkipped;
  };

  const executionPhases: ArtifactExecutionPhase[] = [];
  for (const { phase, artifacts } of registryPhases) {
    const units: ArtifactExecutionUnit[] = [];
    for (const artifact of artifacts) {
      if (canSkipArtifact(artifact.id)) {
        skippedIds.push(artifact.id);
        continue;
      }
      units.push(
        createExecutionUnit([artifact.command], {
          dependsOn: artifact.dependsOn ?? [],
          id: artifact.id,
          runAfter: runAfterById.get(artifact.id) ?? [],
        }),
      );
    }
    if (units.length > 0) {
      executionPhases.push({ phase, units });
    }
  }
  return { executionPhases, skippedIds };
}

export function buildGeneratedArtifactExecutionUnits(options: GeneratedArtifactOptions = {}): ArtifactExecutionUnit[] {
  return buildGeneratedArtifactExecutionPhases(options).flatMap(({ units }) => units);
}

export function buildGeneratedArtifactExecutionPhases(options: GeneratedArtifactOptions = {}): ArtifactExecutionPhase[] {
  return planGeneratedArtifactExecutionPhases(options).executionPhases;
}

function parseListValue(value: string): string[] {
  const list = value.split(",").map((item) => item.trim());
  if (list.includes("")) throw new CliUsageError("Expected a comma-separated list of non-empty values");
  return list;
}

function parseOnly(value: string | undefined): string[] {
  const ids = (value ?? "").split(",").map((item) => item.trim());
  if (ids.some((id) => !id || id.startsWith("-"))) {
    throw new CliUsageError("--only requires a comma-separated list of non-empty artifact IDs");
  }
  return ids;
}

function parsePhaseList(value: string): number[] {
  return parseListValue(value).map((phase) => {
    if (!/^\d+$/.test(phase)) {
      throw new CliUsageError(`Invalid generated artifact phase: ${phase}`);
    }
    return Number.parseInt(phase, 10);
  });
}

export function parseGeneratedArtifactsArgs(argv: readonly string[] = []) {
  const flag = { type: "boolean" } as const;
  const list = { type: "string", multiple: true } as const;
  const { values } = parseStrictCliArgs(argv, {
    options: {
      bootstrap: flag, "include-history": flag, check: flag, "integrity-only": flag, "require-fresh": flag,
      "continue-on-error": flag, "dry-run": flag, "skip-existing-deps": flag,
      "build-lifecycle": list, phase: list, only: list, changed: flag, staged: flag,
      base: { type: "string" }, fix: flag, json: flag,
    },
    conflicts: [
      ["changed", "base", "staged", "only"],
      ["fix", "bootstrap"],
      ["fix", "integrity-only"],
      ["integrity-only", "require-fresh"],
    ],
  });
  const check = values.check === true || values.fix === true;
  const bootstrap = !check && values.bootstrap === true;
  const includeHistory = values["include-history"] === true;
  const integrityOnly = values["integrity-only"] === true;
  const requireFresh = values["require-fresh"] === true;
  if (integrityOnly && !check) throw new CliUsageError("--integrity-only requires --check");
  if (requireFresh && !check) throw new CliUsageError("--require-fresh requires --check");
  if (includeHistory && !bootstrap) {
    throw new CliUsageError("--include-history requires --bootstrap (and cannot be combined with --check)");
  }
  const base = typeof values.base === "string" ? values.base : undefined;
  if (base?.startsWith("-")) throw new CliUsageError("Invalid --base ref");
  const strings = (name: string) => (values[name] ?? []) as string[];
  return {
    check, bootstrap, includeHistory, integrityOnly, requireFresh, base,
    changed: values.changed === true, staged: values.staged === true,
    fix: values.fix === true, json: values.json === true,
    help: values.help === true, dryRun: values["dry-run"] === true,
    skipExistingDeps: values["skip-existing-deps"] === true,
    continueOnError: values["continue-on-error"] === true,
    only: [...new Set(strings("only").flatMap(parseOnly))],
    buildLifecycles: [...new Set(strings("build-lifecycle").flatMap(parseListValue))],
    phases: [...new Set(strings("phase").flatMap(parsePhaseList))].sort((a, b) => a - b),
  };
}

export function printGeneratedArtifactsHelp(log = console.log) {
  log(
    "Usage: node --import tsx scripts/maintenance/run-generated-artifacts.ts [--bootstrap [--include-history]|--check [--integrity-only|--require-fresh]] [--build-lifecycle name[,name]] [--continue-on-error] [--skip-existing-deps] [--only id[,id]|--changed|--staged|--base ref] [--phase n[,n]] [--fix] [--json] [--dry-run|--help]",
  );
  log("");
  log("Options:");
  log("  --bootstrap          Run only bootstrap-safe generators (ignored in --check mode).");
  log("  --include-history    With --bootstrap, also run git-history-derived projections in the same DAG.");
  log("  --check              Verify generated artifacts instead of writing them.");
  log("  --integrity-only     With --check, explicitly waive public dataset maximum age (default for --check).");
  log("  --require-fresh      With --check, enforce public dataset maximum age (release freshness checks).");
  log("  --build-lifecycle <names>  Run artifacts in one or more declared build lifecycle groups.");
  log("  --continue-on-error  Diagnostic mode: retain all failures and continue through dependency graph.");
  log("  --skip-existing-deps Skip transitive dependencies whose declared outputs already exist on disk");
  log("                       (also enabled by PHAROS_GENERATED_SKIP_EXISTING_DEPS=1; ignored in --check mode).");
  log("  --only <ids>         Run one or more artifact ids and their declared dependencies.");
  log("  --phase <phases>     Run artifacts in one or more numeric dependency phases.");
  log("  --changed            Select working tree changes (including staged and untracked paths).");
  log("  --staged             Select index changes only.");
  log("  --base <ref>         Select changes from the merge base of <ref> and HEAD to HEAD.");
  log("  --fix                Diagnose, regenerate confirmed drift and recheck the selection.");
  log("  --json               Report status, drifted paths and per-artifact commands as JSON.");
  log("  --dry-run            Print the resolved command plan without executing commands.");
  log("  --help, -h           Print this help text.");
}

interface ScheduledArtifact {
  index: number;
  phase: number;
  unit: ArtifactExecutionUnit;
}

async function runGeneratedArtifactDag(
  executionPhases: readonly ArtifactExecutionPhase[],
  {
    continueOnError,
    label,
    maxParallel,
    quiet,
    runCommandImpl,
  }: {
    continueOnError: boolean;
    label: string;
    maxParallel: number;
    quiet: boolean;
    runCommandImpl: CommandImplementation;
  },
): Promise<GeneratedArtifactsResult> {
  const scheduled: ScheduledArtifact[] = [];
  for (const { phase, units } of executionPhases) {
    for (const unit of units) {
      scheduled.push({ index: scheduled.length, phase, unit });
    }
  }
  if (scheduled.length === 0) {
    return { status: 0, failedCmd: null, aborted: false, failures: [], results: [] };
  }

  const scheduledById = new Map<string, ScheduledArtifact>(scheduled.map((item) => [item.unit.id, item]));
  const remainingDeps = new Map<string, number>();
  const dependents = new Map<string, ScheduledArtifact[]>();
  const readyQueue: ScheduledArtifact[] = [];

  for (const item of scheduled) {
    const inPlanDeps = [...new Set([...(item.unit.dependsOn ?? []), ...(item.unit.runAfter ?? [])]
      .filter((depId) => scheduledById.has(depId)))];
    remainingDeps.set(item.unit.id, inPlanDeps.length);
    if (inPlanDeps.length === 0) {
      readyQueue.push(item);
      continue;
    }
    for (const depId of inPlanDeps) {
      const list = dependents.get(depId);
      if (list) list.push(item);
      else dependents.set(depId, [item]);
    }
  }

  if (readyQueue.length === 0) {
    throw new Error(`Circular dependency detected among generated artifacts: ${scheduled.map((item) => item.unit.id).join(", ")}`);
  }

  const concurrency = Math.max(1, Math.min(maxParallel, scheduled.length));
  const activeControllers = new Set<AbortController>();
  const results: Array<ArtifactRunResult | undefined> = new Array(scheduled.length);
  const failures: ArtifactRunResult[] = [];
  const failedArtifactIds = new Set<string>();
  const taintByArtifactId = new Map<string, string[]>();
  let inFlight = 0;
  let completedCount = 0;
  let aborting = false;

  const abortActive = () => {
    aborting = true;
    readyQueue.length = 0;
    for (const controller of activeControllers) controller.abort();
  };

  if (!quiet) console.log(`[${label}] Running ${scheduled.length} generated artifact(s) with max parallel ${concurrency}.`);

  await new Promise<void>((resolveDag, rejectDag) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) rejectDag(error);
      else resolveDag();
    };

    const maybeFinish = () => {
      if (inFlight > 0) return;
      if (readyQueue.length > 0 && (continueOnError || !aborting)) return;
      if (!aborting && completedCount < scheduled.length) {
        const remainingIds = scheduled
          .filter((item) => results[item.index] == null)
          .map((item) => item.unit.id);
        finish(new Error(`Unresolvable dependency cycle among generated artifacts: ${remainingIds.join(", ")}`));
        return;
      }
      finish();
    };

    const schedule = () => {
      while (inFlight < concurrency && readyQueue.length > 0 && (continueOnError || !aborting)) {
        const item = readyQueue.shift()!;
        const taintedBySet = new Set<string>();
        for (const dependencyId of item.unit.dependsOn ?? []) {
          if (failedArtifactIds.has(dependencyId)) taintedBySet.add(dependencyId);
          for (const inheritedId of taintByArtifactId.get(dependencyId) ?? []) taintedBySet.add(inheritedId);
        }
        const taintedBy = [...taintedBySet].sort();
        taintByArtifactId.set(item.unit.id, taintedBy);

        const controller = new AbortController();
        activeControllers.add(controller);
        inFlight += 1;
        const startedAt = Date.now();
        const unitLabel = `${label}:phase-${item.phase}`;

        void runExecutionUnit(item.unit, {
          label: unitLabel,
          reporter: quiet ? {} : undefined,
          runCommandImpl,
          signal: controller.signal,
        }).then((result) => {
          activeControllers.delete(controller);
          inFlight -= 1;
          completedCount += 1;

          const artifactResult: ArtifactRunResult = {
            ...result,
            durationMs: Date.now() - startedAt,
            index: item.index,
            unit: item.unit,
            id: item.unit.id,
            phase: item.phase,
            statusLabel: result.status === 0 ? (taintedBy.length > 0 ? "tainted" : "passed") : "failed",
            taintedBy,
          };
          results[item.index] = artifactResult;

          if (result.status !== 0) {
            if (!result.aborted) {
              failedArtifactIds.add(item.unit.id);
              failures.push(artifactResult);
              if (!quiet) console.error(
                `[${unitLabel}] FAILED: ${result.failedCmd} exited with status ${result.status}${result.error ? `: ${result.error.message}` : ""}`,
              );
            }
            if (!continueOnError) {
              abortActive();
            }
          }

          if (continueOnError || !aborting) {
            for (const dependent of dependents.get(item.unit.id) ?? []) {
              const nextRemaining = (remainingDeps.get(dependent.unit.id) ?? 1) - 1;
              remainingDeps.set(dependent.unit.id, nextRemaining);
              if (nextRemaining === 0) {
                readyQueue.push(dependent);
              }
            }
            schedule();
          }

          maybeFinish();
        }, (error) => {
          activeControllers.delete(controller);
          inFlight -= 1;
          abortActive();
          finish(error instanceof Error ? error : new Error(String(error)));
        });
      }
      maybeFinish();
    };

    schedule();
  });

  const allResults = results.filter((result): result is ArtifactRunResult => result != null);
  if (failures.length > 0) {
    const first = failures[0];
    return {
      status: first.status,
      failedCmd: first.failedCmd,
      aborted: false,
      ...(first.error ? { error: first.error } : {}),
      failures,
      results: allResults,
    };
  }

  const firstAborted = allResults.find((result) => result.aborted);
  const aborted = firstAborted != null || completedCount < scheduled.length;
  return {
    status: firstAborted?.status ?? (aborted ? 130 : 0),
    failedCmd: firstAborted?.failedCmd ?? null,
    aborted,
    failures: [],
    results: allResults,
  };
}

// Capture both streams so children cannot corrupt a JSON document on stdout.
function artifactCommand(capture: boolean): CommandImplementation {
  return (command, env, options) => {
    if (!capture) return runShellCommand(command, env, options);
    return runSpawnCommand({ cmd: command, executable: "bash", args: ["-c", command], captureOutput: true },
      { ...env, PHAROS_REPORT_ARTIFACT_DRIFT: "1" }, options);
  };
}

function describeFailure(
  { id, output = "", error }: ArtifactRunResult,
  { requireFresh = false }: { requireFresh?: boolean } = {},
) {
  const marker = output.split("\n").find((line) => line.startsWith(DRIFT_PREFIX));
  const declared: string[] = GENERATED_ARTIFACT_REGISTRY.find((entry) => entry.id === id)?.outputPaths ?? [];
  // Legacy checkers report their own file names. Never turn a runtime failure
  // into a repair or present an entire output glob as a measured difference.
  const drift = !!marker || /(?:is|are) (?:stale|out of date)\b|mirrors failed validation|Run node --import tsx scripts\/maintenance\/generate-doc-contracts/.test(output);
  let paths: string[] = [];
  if (marker) paths = JSON.parse(marker.slice(DRIFT_PREFIX.length));
  else if (drift && !output.includes(", or ")) {
    paths = declared.filter((path) => !OUTPUT_GLOB_PATTERN.test(path) && (declared.length === 1 || output.includes(path)));
    if (id === "public-datasets" && /latest\.json points to|rewrite|retired public route redirects/.test(output)) {
      paths.push("public/_redirects");
    }
    for (const [file] of output.matchAll(/public\/(?:datasets|logos\/compact|chains\/compact)\/[\w./-]+/g)) {
      if (declared.some((pattern) => cachedGlobMatcher(pattern)(file))) paths.push(file);
    }
  }
  return {
    id, drift, paths: [...new Set(paths)],
    checkCommand: `npm run check:generated-artifacts -- --only=${id}${requireFresh ? " --require-fresh" : ""}`,
    repairCommand: `npm run generated:write -- --only=${id}`,
    ...(!marker ? { reason: error?.message ?? (output.trim() || "Command failed without output") } : {}),
  };
}

export async function runGeneratedArtifacts({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  env = process.env,
  log = console.log,
  runCommandImpl,
}: {
  argv?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => unknown;
  runCommandImpl?: CommandImplementation;
} = {}): Promise<GeneratedArtifactsResult> {
  const options = parseGeneratedArtifactsArgs(argv);
  const empty = { status: 0, failedCmd: null, aborted: false };
  if (options.help) {
    printGeneratedArtifactsHelp(log);
    return { ...empty, failures: [], results: [] };
  }

  const { bootstrap, check, json, dryRun, fix, staged, changed, base } = options;
  const automatic = changed || staged || !!base;
  if (automatic) {
    const files = staged ? collectStagedFiles({ cwd })
      : base ? collectChangedFiles({ base, cwd })
      : collectGitPaths({ kind: "working", noRenames: true, includeUntracked: true }, { cwd });
    const selected = selectChangedGeneratedArtifactIds(files);
    options.only = check ? selectCheckableArtifactIds(selected) : selected;
  }
  const { executionPhases, skippedIds } = automatic && !options.only.length
    ? { executionPhases: [], skippedIds: [] }
    : planGeneratedArtifactExecutionPhases({
      ...options, cwd, automatic, skipExistingDeps: options.skipExistingDeps || env.PHAROS_GENERATED_SKIP_EXISTING_DEPS === "1",
    });
  const deploy = env.GITHUB_WORKFLOW_REF?.includes("deploy-cloudflare.yml")
    || env.GITHUB_WORKFLOW === "deploy-cloudflare.yml" || env.GITHUB_WORKFLOW === "Deploy to Cloudflare";
  // PR prepare publishes a run-scoped digest for exactly this catalog closure.
  // It never authorizes omitting an explicitly requested check or any other output.
  if (!deploy && check && !fix && !dryRun && options.only.length && env.GITHUB_EVENT_NAME === "pull_request"
      && env.PHAROS_STABLECOIN_WORKSPACE_DIGEST && cwd === process.cwd()) {
    const prepared = buildGeneratedArtifactExecutionUnits({ only: ["stablecoin-client-registry"] })
      .filter(({ id }) => !options.only.includes(id)
        && GENERATED_ARTIFACT_REGISTRY.some((entry) => entry.id === id && entry.ciDriftCheck === false));
    const eligible = new Set(prepared.map(({ id }) => id));
    if (executionPhases.some(({ units }) => units.some(({ id }) => eligible.has(id)))) {
      try {
        if (stablecoinWorkspaceDigest() === env.PHAROS_STABLECOIN_WORKSPACE_DIGEST) {
          for (const phase of executionPhases) {
            phase.units = phase.units.filter(({ id }) => {
              if (!eligible.has(id)) return true;
              skippedIds.push(id);
              return false;
            });
          }
        }
      } catch {
        // Missing or unreadable prepared outputs go through the normal checks.
      }
    }
  }
  const units = executionPhases.flatMap(({ units }) => units);
  const selected = units.map(({ id }) => id);
  if (!json && skippedIds.length) {
    log(`[generated-artifacts] Skipping ${skippedIds.length} existing transitive dependency artifact(s): ${skippedIds.join(", ")}`);
  }
  if (!units.length || dryRun) {
    if (json) {
      const plan = units.map(({ id, commands }) => ({ id, commands }));
      log(JSON.stringify({ status: 0, aborted: false, selected, skippedIds, dryRun, drifted: [], repaired: false, failures: [], plan }));
    } else if (!units.length) log("[generated-artifacts] No eligible generated artifacts selected; skipping (no checks executed).");
    else {
      log(`[generated-artifacts] Dry run enabled; ${units.length} command(s) will not execute.`);
      log("[generated-artifacts] Command plan:");
      for (const { phase, units } of executionPhases) {
        log(`phase ${phase}:`);
        units.forEach((unit, i) => log(`  ${i + 1}. ${unit.commands[0]}`));
      }
    }
    return { ...empty, failures: [], results: [] };
  }

  const diagnose = check && (json || fix);
  const localBootstrap = bootstrap && !check && !deploy && !env.GITHUB_ACTIONS && (!env.CI || env.CI === "false")
    && !options.continueOnError && env.GENERATED_ARTIFACTS_CONTINUE_ON_ERROR !== "1";

  const run = (phases: ArtifactExecutionPhase[], checking: boolean) => runGeneratedArtifactDag(phases, {
    continueOnError: (checking && diagnose) || options.continueOnError || env.GENERATED_ARTIFACTS_CONTINUE_ON_ERROR === "1",
    label: checking ? "generated-artifacts:check" : bootstrap ? "generated-artifacts:bootstrap" : "generated-artifacts",
    maxParallel: GENERATED_ARTIFACTS_MAX_PARALLEL,
    quiet: json,
    runCommandImpl: localBootstrap
      ? cachedBootstrapCommand(runCommandImpl ?? artifactCommand(json), cwd, units, skippedIds)
      : runCommandImpl ?? artifactCommand(json || (checking && fix)),
  });
  const failures = (result: GeneratedArtifactsResult) => result.results
    .filter((item) => item.status !== 0 && !item.aborted)
    .map((item) => describeFailure(item, { requireFresh: options.requireFresh }));
  let result = await run(executionPhases, check);
  if (localBootstrap && !json && skippedIds.length) log(`[generated-artifacts] Reused ${skippedIds.length} bootstrap artifact(s).`);
  const initial = failures(result);
  let finalFailures = initial;
  const drifted = check ? initial.filter(({ drift }) => drift) : [];
  let repaired = false;
  if (fix && !result.aborted && drifted.length && drifted.length === initial.length) {
    const only = drifted.map(({ id }) => id);
    result = await run(buildGeneratedArtifactExecutionPhases({ only, cwd }), false);
    if (!result.status) {
      result = await run(executionPhases, true);
      repaired = result.status === 0;
    }
    finalFailures = failures(result);
  }
  if (json) {
    log(JSON.stringify({ status: result.status, aborted: result.aborted, selected, skippedIds, dryRun, drifted, repaired, failures: finalFailures }));
  } else if (fix) {
    for (const failure of finalFailures) log(failure.reason ?? failure.repairCommand);
  }
  return result;
}

runDirectCli(import.meta.url, async () => {
  const result = await runGeneratedArtifacts();
  if (result.status !== 0 && result.failedCmd?.match(/generate-(?:sitemap-dates|docs-metadata)\.ts(?:\s|$)/)) {
    console.error(
      `[generated-artifacts] ${result.failedCmd} targets a build-time, Git-history-derived artifact marked checkable: false. ` +
        "This is expected when the checkout is shallow or required history is missing. " +
        "Fetch full Git history, then run `npm run bootstrap:generated:history`; do not retry the same history-derived check until history is available.",
    );
  }
  process.exitCode = result.status;
}, { label: "[generated-artifacts] FAILED" });
