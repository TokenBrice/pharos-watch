#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { runLocalTrustedGitleaks } from "../ci/run-gitleaks.ts";
import { assertPinnedRuntime, readRuntimeVersions, type RuntimeVersions } from "../lib/runtime-guard.mts";
import { firstActionableError } from "../lib/gate-lanes.mts";
import { buildPrStaticCheckPlan, createPrStaticLeafCommand, prStaticLeafArgs } from "./run-pr-static-checks.ts";
import { collectPrTestPaths, selectPlanTestFiles } from "./run-pr-tests.ts";
import { createPrTestPlan } from "../lib/pr-test-plan.mts";
import { classifyChangedFiles, type DeployClassification } from "../ci/classify-deploy-changes.ts";
import { selectChangedGeneratedArtifactIds } from "../ci/select-generated-artifacts.mts";
import { collectChangedFiles, parseChangedFileArgs } from "../lib/changed-files.mts";
import {
  createSpawnCommand,
  runSpawnCommand,
  type CommandImplementation,
  type CommandResult,
  type SpawnCommand,
} from "../lib/command-runner.mts";
import {
  reportGateResult,
  type OutputWriter,
} from "../lib/report-violations.mts";
import { PR_DOC_COMMANDS, PR_LOCAL_V9_RESOURCE_COMMAND, PR_PREPARE_COMMANDS, buildPrLaneCommandArgs, getPrLane, selectInlineDocCommands } from "../lib/pr-lanes.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const DOC_CHECK_LANES = PR_DOC_COMMANDS.map((command) => command.id as PrCheckLane);
const PREPARE_LANES = PR_PREPARE_COMMANDS.map((command) => command.id as PrCheckLane);
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface PrCheckFlags {
  help?: boolean;
  json?: boolean;
  forwardedTestArgs: string[];
  noFetch: boolean;
  /** Opt in to the CI-owned pages-artifact lane locally. */
  withPages: boolean;
  plan: boolean;
}

export type PrCheckLane =
  | typeof PR_PREPARE_COMMANDS[number]["id"]
  | "classifier-smoke"
  | "gitleaks"
  | "verified-doc-links"
  | "agent-guides"
  | "doc-corpus-budget"
  | "route-context-budgets"
  | "doc-sync"
  | "doc-ownership-invariants"
  | "doc-artifacts"
  | "pr-static"
  | "pr-tests"
  | "v9-resource"
  | "pages-artifact";

export type PrCheckClassification = Pick<
  DeployClassification,
  "docsChanged" | "docsOnly" | "pagesArtifactRequired" | "pagesChanged"
> & Partial<Pick<DeployClassification, "v9ResourceRequired">>;

interface LocalLeaf {
  id: string;
  command: string;
  status: "passed" | "failed" | "not-selected" | "deferred-to-ci";
  durationMs: number;
  firstError?: string;
}

interface PrCheckCommand extends SpawnCommand {
  extraEnv?: Record<string, string>;
  lane: string;
}

export interface RunPrChecksOptions {
  now?: () => number;
  runCommandImpl?: CommandImplementation<SpawnCommand>;
  stderr?: OutputWriter;
  stdout?: OutputWriter;
  repoRoot?: string;
  runtimeVersions?: () => RuntimeVersions;
  inspectCheckout?: (base: string, head: string) => { headSha: string; requestedHeadSha: string; mergeBase: string; treeClean: boolean };
  selectPlanTestFiles?: (base: string, changedFiles: readonly string[], env: NodeJS.ProcessEnv) => string[] | Promise<string[]>;
  runSecrets?: typeof runLocalTrustedGitleaks;
}

export function extractPrCheckFlags(rest: readonly string[]): PrCheckFlags {
  // Vitest owns the remaining arguments, including its own --name=value options.
  const runner = (arg: string) => /^(?:-h|--(?:help|no-fetch|with-pages|plan|json)(?:=|$))/.test(arg);
  const { values } = parseStrictCliArgs(rest.filter(runner), { options: {
    "no-fetch": { type: "boolean" }, "with-pages": { type: "boolean" },
    plan: { type: "boolean" }, json: { type: "boolean" },
  } });
  return {
    forwardedTestArgs: rest.filter((arg) => !runner(arg)),
    noFetch: values["no-fetch"] === true,
    withPages: values["with-pages"] === true,
    plan: values.plan === true,
    json: values.json === true,
    help: values.help === true,
  };
}

export function buildPrCheckPlan(
  changedFiles: readonly string[],
  classification: PrCheckClassification,
  flags: Pick<PrCheckFlags, "withPages">,
): PrCheckLane[] {
  // Select the manifest before automatic drift filtering excludes it.
  const manifestSelected = selectChangedGeneratedArtifactIds(changedFiles).includes("safety-score-v9-evaluation-build");
  const lanes: PrCheckLane[] = PREPARE_LANES.filter((lane) => lane !== "safety-score-v9-evaluation-build" || manifestSelected);
  lanes.push("classifier-smoke", "gitleaks");

  if (classification.docsOnly) {
    return [...lanes, ...selectInlineDocCommands(changedFiles).map((command) => command.id as PrCheckLane)];
  }

  lanes.push("pr-static", "pr-tests");
  if (classification.v9ResourceRequired !== false) lanes.push("v9-resource");
  if (classification.pagesArtifactRequired && flags.withPages) lanes.push("pages-artifact");

  return lanes;
}

function normalizeCommandResult(result: number | CommandResult): CommandResult {
  return typeof result === "number" ? { status: result, aborted: false } : result;
}

function formatAge(ageMs: number): string {
  const totalMinutes = Math.max(0, Math.floor(ageMs / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

async function resolveBaseSha(
  base: string,
  env: NodeJS.ProcessEnv,
  runCommandImpl: CommandImplementation<SpawnCommand>,
  now: () => number,
  { log = console.log, warn = console.warn }: {
    log?: (message: string) => void;
    warn?: (message: string) => void;
  } = {},
): Promise<string> {
  try {
    const resolveResult = normalizeCommandResult(await runCommandImpl({
      ...createSpawnCommand("git", ["rev-parse", "--verify", base]),
      captureOutput: true,
    }, env as Record<string, string>));
    const sha = resolveResult.output?.trim();
    if (resolveResult.status !== 0 || !sha) {
      warn(`[check:pr] Warning: could not resolve base ref ${base}; continuing with the ref name.`);
      return base;
    }

    const timestampResult = normalizeCommandResult(await runCommandImpl({
      ...createSpawnCommand("git", ["show", "-s", "--format=%ct", sha]),
      captureOutput: true,
    }, env as Record<string, string>));
    const timestampSeconds = Number.parseInt(timestampResult.output?.trim() ?? "", 10);
    if (timestampResult.status !== 0 || !Number.isFinite(timestampSeconds)) {
      log(`[check:pr] Base ${base} resolved to ${sha} (commit age unavailable).`);
      warn(`[check:pr] Warning: could not determine the age of base commit ${sha}.`);
      return sha;
    }

    const ageMs = Math.max(0, now() - timestampSeconds * 1000);
    log(`[check:pr] Base ${base} resolved to ${sha} (commit age ${formatAge(ageMs)}).`);
    if (ageMs > ONE_DAY_MS) {
      warn(`[check:pr] Warning: base commit ${sha} is older than 24h.`);
    }
    return sha;
  } catch (error) {
    warn(
      `[check:pr] Warning: could not inspect base ref ${base}; continuing with the ref name (${error instanceof Error ? error.message : String(error)}).`,
    );
    return base;
  }
}

export function createLaneCommand(
  lane: PrCheckLane,
  { base, docCommands = PR_DOC_COMMANDS, forwardedTestArgs, head, resolvedBaseSha }: {
    base: string;
    docCommands?: typeof PR_DOC_COMMANDS;
    forwardedTestArgs: readonly string[];
    head: string;
    resolvedBaseSha: string;
  },
): PrCheckCommand {
  const withLane = (command: SpawnCommand, extraEnv?: Record<string, string>): PrCheckCommand => ({
    ...command,
    ...(extraEnv ? { extraEnv } : {}),
    lane,
  });

  // Local check:pr runs the ungrouped static and combined V9 resource commands, preserving their full plans.
  const manifestCommand = PR_PREPARE_COMMANDS.find((command) => command.id === lane) ?? (lane === "pr-static"
    ? { ...getPrLane("static-compile").commands[0], id: "pr-static", args: ["run", "check:pr:static", "--"] }
    : lane === "v9-resource"
      ? PR_LOCAL_V9_RESOURCE_COMMAND
      : (lane === "doc-artifacts" || DOC_CHECK_LANES.includes(lane) ? docCommands : getPrLane(
          ["classifier-smoke", "gitleaks"].includes(lane)
            ? "preflight"
            : lane === "pr-tests"
              ? "tests"
              : "pages-artifact",
        ).commands).find((command) => command.id === lane));
  if (!manifestCommand) throw new Error(`Missing PR lane command: ${lane}`);
  const command = manifestCommand.program === "npm"
    ? createSpawnCommand("npm", buildPrLaneCommandArgs(manifestCommand, {
        base: PREPARE_LANES.includes(lane) ? resolvedBaseSha : base,
        forwardedTestArgs,
        head,
      }))
    : createSpawnCommand("node", buildPrLaneCommandArgs(manifestCommand));

  switch (lane) {
    case "classifier-smoke":
      return withLane({
        ...command,
        captureOutput: true,
      }, {
        DEPLOY_BASE_SHA: base,
        DEPLOY_HEAD_SHA: head,
        DEPLOY_EVENT_NAME: "push",
      });
    case "gitleaks":
      return withLane(createSpawnCommand("node", [
        "--import", "tsx", "scripts/ci/run-gitleaks.ts", "--local-trusted",
        `--base=${resolvedBaseSha}`, `--head=${head}`,
      ]));
    case "verified-doc-links":
    case "agent-guides":
    case "doc-corpus-budget":
    case "route-context-budgets":
    case "doc-sync":
    case "doc-ownership-invariants":
    case "doc-artifacts":
      return withLane(command, { PR_BASE_SHA: resolvedBaseSha, PR_HEAD_SHA: head });
    case "pr-static":
    case "test-corpus-budget":
    case "incident-review-keys":
    case "new-asset-evidence-packet":
    case "safety-score-v9-evaluation-build":
    case "v9-resource":
    case "pages-artifact":
      return withLane(command);
    case "pr-tests":
      return withLane(command, {
        PHAROS_V9_RESOURCE_LANE: "0",
      });
  }
}

export function inspectPrCheckout(base: string, head: string, repoRoot = process.cwd()) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
  return {
    headSha: git("rev-parse", "--verify", "HEAD^{commit}"),
    requestedHeadSha: git("rev-parse", "--verify", `${head}^{commit}`),
    mergeBase: git("merge-base", base, head),
    treeClean: git("status", "--porcelain", "--untracked-files=all").length === 0,
  };
}

function expandStaticLeaves(
  commands: readonly PrCheckCommand[], changedFiles: readonly string[], base: string, head: string,
): PrCheckCommand[] {
  return commands.flatMap((command) => command.lane !== "pr-static" ? [command] :
    buildPrStaticCheckPlan(changedFiles).commands.map((leaf) => ({
      ...createPrStaticLeafCommand(leaf, prStaticLeafArgs(leaf, { base, head })),
      lane: `pr-static:${leaf.name}`,
      extraEnv: { PR_BASE_SHA: base, PR_HEAD_SHA: head },
    })));
}

export async function runPrChecks(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  {
    now = Date.now,
    runCommandImpl = runSpawnCommand,
    stderr = process.stderr,
    stdout = process.stdout,
    repoRoot = process.cwd(),
    runtimeVersions = readRuntimeVersions,
    inspectCheckout: inspect = (base, head) => inspectPrCheckout(base, head, repoRoot),
    selectPlanTestFiles: selectTests = async (base, files, env) => (await selectPlanTestFiles(base, files, env)).files,
    runSecrets = runLocalTrustedGitleaks,
  }: RunPrChecksOptions = {},
): Promise<number> {
  const { base, head, rest, staged } = parseChangedFileArgs(argv, env);
  const flags = extractPrCheckFlags(rest);
  if (writeCliHelpIfRequested(flags, "Usage: npm run check:pr -- [--base ref] [--head ref] [--no-fetch] [--with-pages] [--plan] [--json] [Vitest args]", stdout)) return 0;
  const startedAt = now();
  const incompleteReasons: string[] = [];
  const leaves: LocalLeaf[] = [];
  const json = flags.json === true;
  const log = (message: string) => (json ? stderr : stdout).write(`${message}\n`);
  const warn = (message: string) => stderr.write(`${message}\n`);
  try {
    const runtime = runtimeVersions();
    assertPinnedRuntime(runtime, repoRoot);
    if (staged) throw new Error("check:pr tests the checkout; use check:focused --staged for index-selected iteration.");
    if (flags.forwardedTestArgs.length) incompleteReasons.push("forwarded-test-args");
    if (flags.forwardedTestArgs.some((arg) => /^--plan(?:-out|-only)?(?:=|$)/.test(arg))) {
      throw new Error("Test plan-only flags do not execute checks. Use check:pr --plan for a non-executing runner-wide plan.");
    }
    let baseUnverified = false;
    const noFetch = flags.noFetch || env.PHAROS_PR_NO_FETCH === "1";
    if (base === "origin/main" && !noFetch && !flags.plan) {
      try {
        const result = normalizeCommandResult(await runCommandImpl({
          ...createSpawnCommand("git", ["fetch", "--no-tags", "origin", "main:refs/remotes/origin/main"]),
          captureOutput: true,
        }, env as Record<string, string>));
        baseUnverified = result.status !== 0;
      } catch {
        baseUnverified = true;
      }
      if (baseUnverified) warn("[check:pr] Warning: could not refresh origin/main; local diagnostics use the available base.");
    }
    let staleBase = false;
    const baseSha = await resolveBaseSha(base, env, runCommandImpl, now, {
      log,
      warn: (message) => {
        if (/older than 24h|could not/.test(message)) staleBase = true;
        warn(message);
      },
    });
    const checkout = inspect(baseSha, head);
    const { headSha, treeClean } = checkout;
    if (!treeClean) {
      incompleteReasons.push("dirty-worktree");
      warn("[check:pr] WARNING: dirty-worktree — tracked or untracked edits are outside the committed range. Checks provide authoring feedback; hosted CI is the readiness authority.");
    }
    if (checkout.requestedHeadSha !== headSha) {
      throw new Error(`--head=${head} resolves to ${checkout.requestedHeadSha}, not checked-out HEAD ${headSha}. Tests inspect the checkout; check out the requested commit first.`);
    }
    if (baseUnverified) incompleteReasons.push("base-refresh-failed");
    if (noFetch && staleBase) incompleteReasons.push("stale-base");
    const changedFiles = collectChangedFiles({ base: baseSha, head: headSha, cwd: repoRoot });
    const classification = classifyChangedFiles(changedFiles);
    const lanes = buildPrCheckPlan(changedFiles, classification, flags);
    const docCommands = classification.docsOnly ? selectInlineDocCommands(changedFiles) : PR_DOC_COMMANDS;
    const context = { base: baseSha, docCommands, forwardedTestArgs: flags.forwardedTestArgs, head: headSha, resolvedBaseSha: baseSha };
    const commands = expandStaticLeaves(lanes.map((lane) => createLaneCommand(lane, context)), changedFiles, baseSha, headSha);
    // Keep omissions explicit without inventing an executed parent static leaf.
    // The selected Pages lane stays required on GitHub when not opted into locally.
    for (const lane of [...DOC_CHECK_LANES, "pr-tests", "v9-resource", "pages-artifact"] as const) {
      // Mixed-PR docs checks are represented by their expanded static leaves.
      if (classification.docsChanged && !classification.docsOnly && DOC_CHECK_LANES.includes(lane)) continue;
      if (!lanes.includes(lane)) leaves.push({
        id: lane, command: createLaneCommand(lane, context).cmd,
        status: lane === "pages-artifact" && classification.pagesArtifactRequired ? "deferred-to-ci" : "not-selected",
        durationMs: 0,
      });
    }
    log(`[check:pr] Runtime: Node ${runtime.node}, npm ${runtime.npm}`);
    log(`[check:pr] Refs: base=${baseSha}, head=${headSha}, merge-base=${checkout.mergeBase}; tree=${treeClean ? "clean" : "dirty"}`);
    if (flags.plan) {
      log(`[check:pr] Selected lanes: ${lanes.join(", ")}`);
      for (const command of commands) log(`[check:pr] ${command.lane}: ${command.cmd}`);
      let testFiles: string[] = [];
      if (lanes.includes("pr-tests")) {
        const testPaths = collectPrTestPaths(changedFiles, { cwd: repoRoot });
        const plan = createPrTestPlan(baseSha, await selectTests(baseSha, testPaths, env));
        testFiles = plan.shards.flat();
        log(`[check:pr] Selected test files (${plan.fileCount}):\n${plan.shards.flat().join("\n")}`);
        log(`[check:pr] CI partitions (${plan.shardCount}; local tests are unsharded): ${JSON.stringify(plan.shards)}`);
      } else log("[check:pr] Selected test files/partitions: none (docs-only).");
      for (const leaf of leaves.filter((candidate) => candidate.status === "deferred-to-ci")) {
        log(`[check:pr] ${leaf.id}: deferred to the GitHub PR gate (run locally with --with-pages).`);
      }
      if (json) stdout.write(`${JSON.stringify({ status: "plan", base: baseSha, head: headSha, lanes, commands, testFiles, incompleteReasons })}\n`);
      log("[check:pr] PLAN ONLY: no checks executed; not readiness proof. Test discovery may import modules. No fetch, clean install/bootstrap assertion, merge checkout, CI artifact transport or production acceptance.");
      return 0;
    }
    const runLeaf = async (command: PrCheckCommand): Promise<LocalLeaf> => {
      log(`[check:pr] ${command.cmd}`);
      const leafStarted = now();
      let result: CommandResult;
      try {
        if (command.lane === "gitleaks") {
          const scan = await runSecrets({ baseSha, headSha, repoRoot });
          result = { status: scan.exitCode, aborted: false, output: scan.summary };
        } else {
          result = normalizeCommandResult(await runCommandImpl(
            { ...command, captureOutput: true }, { ...(env as Record<string, string>), ...command.extraEnv },
          ));
        }
      } catch (error) {
        result = { status: 1, aborted: false, error: error instanceof Error ? error : new Error(String(error)) };
      }
      const failed = result.status !== 0 || Boolean(result.error);
      log(`[check:pr] ${failed ? "failed" : "passed"}: ${command.lane}`);
      if (result.output) log(result.output.trimEnd());
      if (failed && command.lane === "safety-score-v9-evaluation-build") {
        log("[check:pr] Remedy: npm run generate:safety-score-v9-evaluation-build");
      }
      return {
        id: command.lane, command: command.cmd, status: failed ? "failed" : "passed",
        durationMs: Math.max(0, now() - leafStarted),
        ...(failed ? { firstError: firstActionableError(result.output, result.error?.message ?? `Command exited ${result.status}${result.signal ? ` (${result.signal})` : ""}`) } : {}),
      };
    };
    // Prepare settles first; all independent leaves execute after failures.
    // Vitest lanes and the read-only secret/docs/static leaves run as two
    // concurrent serial tracks. pages-artifact overlays release data into the
    // checkout and deletes .next/out, so it runs alone after both finish.
    const executed = new Map<PrCheckCommand, LocalLeaf>();
    const runTrack = async (track: readonly PrCheckCommand[]) => {
      for (const command of track) executed.set(command, await runLeaf(command));
    };
    const testTrack = commands.filter((command) => command.lane === "pr-tests" || command.lane === "v9-resource");
    const pagesTrack = commands.filter((command) => command.lane === "pages-artifact");
    const prepareTrack = commands.filter((command) => PREPARE_LANES.includes(command.lane as PrCheckLane));
    await runTrack(prepareTrack);
    await Promise.all([
      runTrack(testTrack),
      runTrack(commands.filter((command) => !prepareTrack.includes(command) && !testTrack.includes(command) && !pagesTrack.includes(command))),
    ]);
    await runTrack(pagesTrack);
    leaves.push(...commands.map((command) => executed.get(command)!));
    log("[check:pr] Final leaf summary (status | milliseconds | command | first actionable error):");
    for (const leaf of leaves) log(`${leaf.status} | ${leaf.durationMs} | ${leaf.command}${leaf.firstError ? ` | ${leaf.firstError}` : ""}`);
    const outcome = leaves.some((leaf) => leaf.status === "failed") ? "failed" : incompleteReasons.length ? "incomplete" : "passed";
    reportGateResult({
      base: baseSha, head: headSha, changedFiles, classification,
      lanes: leaves.filter((leaf) => leaf.status !== "not-selected" && leaf.status !== "deferred-to-ci").map((leaf) => ({
        ...leaf, status: leaf.status as "passed" | "failed" | "skipped", failureTail: leaf.firstError ?? "",
      })),
      status: outcome, incompleteReasons, durationMs: Math.max(0, now() - startedAt),
    }, { json, label: "check:pr", stdout, stderr });
    log(`[check:pr] Outcome: ${outcome}${outcome === "incomplete" ? " (limited local diagnostic coverage)" : ""}`);
    return outcome === "failed" ? 1 : 0;
  } catch (error) {
    const firstError = error instanceof Error ? error.message : String(error);
    warn(`[check:pr] ${firstError}`);
    return 1;
  }
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runPrChecks();
});
