#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assertCliUsage, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { collectChangedFiles } from "../lib/changed-files.mts";
import { classifyDeployChanges } from "../ci/classify-deploy-changes.ts";
import { hasOnlyInternalDocsImpact } from "../lib/deploy-impact.mts";
import { sanitizeSummaryText } from "../ci/diff-pages-dom-manifest.ts";
import type { PrImportGraph } from "../lib/pr-import-graph.mts";
import type { PrTestPlan } from "../lib/pr-test-plan.mts";
import {
  OG_RENDER_CHECK_OUT_DIR,
  PR_LANES,
  selectInlineDocCommands,
  buildPrLaneCommandArgs,
  getPrLane,
  isPrLaneSelected,
  requiresIncidentReviewKeysCheck,
  requiresNewAssetEvidencePacketCheck,
  type PrLaneId,
  type PrLaneSelection,
} from "../lib/pr-lanes.mts";

const LOCKFILE_AND_MANIFEST_PATHS = new Set([
  "package.json",
  "package-lock.json",
  "worker/package.json",
  "shared/contracts/package.json",
  ".npmrc",
]);

const ROOT_HISTORY_WIDENED_TRIGGERS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)package\.json$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /^next\.config\.[^/]+$/,
  // eslint-disable-next-line security/detect-unsafe-regex -- the optional extension cannot consume the dot separating the final suffix
  /\.d(?:\.[^./]+)?\.[cm]?ts$/,
  /^src\/generated\//,
];
const ROOT_HISTORY_CODE_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ROOT_HISTORY_CODE_ROOTS = /^(?:src|shared|functions|scripts)\//;

/**
 * Dependency-free predicate for whether root or root-test typecheck could
 * observe `changedFiles` (and therefore require history-derived declarations).
 * Runs before `setup-workspace` when `node_modules` / `typescript` are absent,
 * failing closed on widened triggers, root-workspace code files, or deleted code.
 */
function hasDependencyFreeRootTypecheckImpact(changedFiles: readonly string[], cwd: string): boolean {
  for (const file of changedFiles) {
    if (ROOT_HISTORY_WIDENED_TRIGGERS.some((pattern) => pattern.test(file))) return true;
    if (!ROOT_HISTORY_CODE_EXTENSIONS.test(file)) continue;
    if (ROOT_HISTORY_CODE_ROOTS.test(file)) return true;
    if (!existsSync(resolve(cwd, file))) return true;
  }
  return false;
}

/**
 * Derive prepare-only workspace optimization flags from a classified PR diff.
 * Fails closed whenever the changed file list is empty or unavailable.
 */
export function computePrepareWorkspaceFlags(
  changedFiles: readonly string[],
  classification: { pagesChanged: boolean; pagesArtifactRequired: boolean },
  cwd = process.cwd(),
): { lockfileChanged: boolean; bootstrapHistoryRequired: boolean } {
  if (changedFiles.length === 0) {
    return { lockfileChanged: true, bootstrapHistoryRequired: true };
  }
  const lockfileChanged = changedFiles.some((file) => LOCKFILE_AND_MANIFEST_PATHS.has(file));
  const bootstrapHistoryRequired =
    classification.pagesChanged
    || classification.pagesArtifactRequired
    || hasDependencyFreeRootTypecheckImpact(changedFiles, cwd);
  return { lockfileChanged, bootstrapHistoryRequired };
}

export interface WorkflowMatrixEntry {
  lane: PrLaneId;
  shard?: number;
  shardCount?: number;
  timeout: number;
}

export interface PersistedPrTestPlan extends PrTestPlan {
  requiresHistoryBootstrap: boolean;
}

export function buildPrWorkflowMatrix(selection: PrLaneSelection): { include: WorkflowMatrixEntry[] } {
  const include: WorkflowMatrixEntry[] = [];
  if (selection.docsOnly) return { include };
  for (const lane of PR_LANES) {
    if (["preflight", "pages-artifact", "gate"].includes(lane.id) || !isPrLaneSelected(lane, selection)) continue;
    const shards = lane.id === "tests" ? selection.testShards ?? 4 : 1;
    if (!Number.isInteger(shards) || shards < 1 || (lane.shards !== undefined && shards > lane.shards)) {
      throw new Error(`Invalid shard count for ${lane.id}: ${shards}`);
    }
    for (let shard = 1; shard <= shards; shard += 1) {
      include.push({
        lane: lane.id,
        ...(lane.shards ? { shard, shardCount: shards } : {}),
        timeout: lane.timeoutMinutes,
      });
    }
  }
  return { include };
}

export function formatPrWorkflowOutputs(selection: PrLaneSelection): string {
  return `matrix=${JSON.stringify(buildPrWorkflowMatrix(selection))}\n`;
}

function bool(value: string | undefined): boolean {
  return value === "true";
}

function runLane(laneId: PrLaneId | "docs-inline", env: NodeJS.ProcessEnv): number {
  const commands = laneId === "docs-inline"
    ? selectInlineDocCommands(collectChangedFiles({ base: env.PR_BASE_SHA, head: env.PR_HEAD_SHA }))
    : getPrLane(laneId).commands;
  const shard = env.PR_LANE_SHARD ? Number(env.PR_LANE_SHARD) : undefined;
  const shardCount = env.PR_LANE_SHARD_COUNT ? Number(env.PR_LANE_SHARD_COUNT) : undefined;
  const cleanOgOutDir = laneId === "og-render-check";
  if (cleanOgOutDir) rmSync(OG_RENDER_CHECK_OUT_DIR, { recursive: true, force: true });
  try {
    for (const command of commands) {
      const program = command.program === "npm" ? "npm" : process.execPath;
      const result = spawnSync(program, buildPrLaneCommandArgs(command, {
        base: env.PR_BASE_SHA,
        head: env.PR_HEAD_SHA,
        shard,
        shardCount,
      }), { env, stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0) return result.status ?? 1;
    }
    return 0;
  } finally {
    if (cleanOgOutDir) rmSync(OG_RENDER_CHECK_OUT_DIR, { recursive: true, force: true });
  }
}

/**
 * Dependency-free precheck run before `setup-workspace` (when `node_modules`
 * and generated outputs are absent). Uses pure path rules only so internal
 * docs-only PRs can skip the 28-generator bootstrap while full `--classify`
 * runs after `setup-workspace`. Fails closed to `docs_only=false` on empty or
 * unreadable diffs.
 */
export function runPrecheck(env: NodeJS.ProcessEnv, cwd = process.cwd()): number {
  const outputPath = env.GITHUB_OUTPUT;
  if (!outputPath) throw new Error("GITHUB_OUTPUT is required for precheck");
  let docsOnly = false;
  try {
    const base = env.DEPLOY_BASE_SHA || env.PR_BASE_SHA || env.GITHUB_BASE_SHA;
    const head = env.DEPLOY_HEAD_SHA || env.PR_HEAD_SHA || env.GITHUB_HEAD_SHA || "HEAD";
    if (base) {
      const changedFiles = collectChangedFiles({ base, head, cwd });
      docsOnly = hasOnlyInternalDocsImpact(changedFiles);
    }
  } catch {
    docsOnly = false;
  }
  appendFileSync(outputPath, `docs_only=${docsOnly ? "true" : "false"}\n`);
  return 0;
}

export function runClassify(env: NodeJS.ProcessEnv): number {
  const parsed = classifyDeployChanges({
    baseSha: env.DEPLOY_BASE_SHA,
    eventName: env.DEPLOY_EVENT_NAME,
    headSha: env.DEPLOY_HEAD_SHA,
  });
  const { lockfileChanged, bootstrapHistoryRequired } = computePrepareWorkspaceFlags(
    parsed.changedFiles,
    parsed,
  );
  const incidentReviewKeysRequired = requiresIncidentReviewKeysCheck(parsed.changedFiles);
  const newAssetEvidencePacketRequired = requiresNewAssetEvidencePacketCheck(parsed.changedFiles);
  const domainTier = parsed.domainTier ?? "none";
  const domainReasons = parsed.domainReasons ?? [];
  const outputPath = env.GITHUB_OUTPUT;
  if (!outputPath) throw new Error("GITHUB_OUTPUT is required for classification");
  const flag = (value: boolean) => (value ? "true" : "false");
  appendFileSync(
    outputPath,
    [
      `docs_only=${flag(parsed.docsOnly)}`,
      `domain_tier=${domainTier}`,
      `pages_artifact_required=${flag(parsed.pagesArtifactRequired)}`,
      `pages_critical_css_full_pass=${flag(parsed.pagesCriticalCssFullPass)}`,
      `pages_deploy_required=${flag(parsed.pagesDeployRequired)}`,
      `pages_og_render_check=${flag(parsed.pagesOgRenderCheck)}`,
      `v9_contagion_required=${flag(parsed.v9ContagionRequired)}`,
      `v9_resource_required=${flag(parsed.v9ResourceRequired)}`,
      `worker_deploy_required=${flag(parsed.workerDeployRequired)}`,
      `lockfile_changed=${flag(lockfileChanged)}`,
      `bootstrap_history_required=${flag(bootstrapHistoryRequired)}`,
      `incident_review_keys_required=${flag(incidentReviewKeysRequired)}`,
      `new_asset_evidence_packet_required=${flag(newAssetEvidencePacketRequired)}`,
    ].join("\n") + "\n",
  );
  if (domainTier !== "none" && !parsed.pagesArtifactRequired && env.GITHUB_STEP_SUMMARY) {
    const headline = domainTier === "sizeable-public-change"
      ? "Sizeable public-facing domain change detected"
      : "Public-facing domain change notification";
    const lines = [
      `## Operator Visibility Report — ${headline}`,
      "",
      "> **Pause before merging:** Show the plain-language impact summary to the Operator and wait for explicit approval before merging.",
      "",
      `- **Domain tier:** \`${domainTier}\``,
      ...domainReasons.map((reason) => `- Domain: ${sanitizeSummaryText(reason)}`),
      "",
    ];
    appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  }
  return 0;
}

/**
 * Plan PR tests and persist `requiresHistoryBootstrap` into the plan artifact
 * while sharing ONE `PrImportGraph` across test selection and history-bootstrap
 * analysis, so `bootstrap-history` never rebuilds the import graph a second time.
 */
export async function planPrTests({
  base,
  head = "HEAD",
  planOut,
  timingsPath,
  env = process.env,
  cwd = process.cwd(),
  changedFiles: suppliedChangedFiles,
  graph: suppliedGraph,
  buildGraph,
  spawn = spawnSync,
}: {
  base: string;
  head?: string;
  planOut: string;
  timingsPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  changedFiles?: readonly string[];
  graph?: PrImportGraph;
  buildGraph?: () => PrImportGraph;
  spawn?: typeof spawnSync;
}): Promise<PersistedPrTestPlan> {
  const [
    { buildPrImportGraph, planPrTestSelection, testsRequireHistoryBootstrap },
    { createPrTestPlan, readTestTimings },
    { collectPrTestPaths, selectPlanTestFiles },
    { selectsRootTypecheck, selectsTestTypecheck },
  ] = await Promise.all([
    import("../lib/pr-import-graph.mts"),
    import("../lib/pr-test-plan.mts"),
    import("./run-pr-tests.ts"),
    import("./run-pr-static-checks.ts"),
  ]);

  const changedFiles = suppliedChangedFiles
    ? [...suppliedChangedFiles]
    : collectPrTestPaths(collectChangedFiles({ base, head, cwd }), { cwd });
  const graph = suppliedGraph ?? (buildGraph ? buildGraph() : buildPrImportGraph({ cwd }));
  let hadFallback = false;
  const selection = await selectPlanTestFiles(base, changedFiles, env, {
    head,
    spawn,
    planSelection: (files, options) => {
      const result = planPrTestSelection(files, { ...options, cwd, graph });
      if (result.fallback) hadFallback = true;
      return result;
    },
  });
  const requiresHistoryBootstrap =
    hadFallback
    || testsRequireHistoryBootstrap(selection.files, graph)
    || selectsRootTypecheck(changedFiles, cwd)
    || selectsTestTypecheck(changedFiles, cwd);
  const loaded = timingsPath ? readTestTimings(timingsPath) : undefined;
  if (loaded && !loaded.ok) {
    process.stderr.write(`[pr-tests] ignoring test timings ${timingsPath}: ${loaded.reason}\n`);
  }
  const basePlan = createPrTestPlan(base, selection.files, loaded?.ok ? { timings: loaded.timings } : {});
  const plan: PersistedPrTestPlan = { ...basePlan, requiresHistoryBootstrap };
  mkdirSync(dirname(planOut), { recursive: true });
  writeFileSync(planOut, `${JSON.stringify(plan, null, 2)}\n`);
  process.stderr.write(
    `[pr-tests] ${selection.mode} selection: ${plan.fileCount} files in ${plan.shardCount} shard(s), ` +
    `${plan.partitionMode} partition, requiresHistoryBootstrap=${plan.requiresHistoryBootstrap}\n`,
  );
  return plan;
}

async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["matrix", "precheck", "classify", "plan", "run"]],
    options: {
      matrix: { type: "boolean" },
      precheck: { type: "boolean" },
      classify: { type: "boolean" },
      plan: { type: "boolean" },
      run: { type: "boolean" },
      base: { type: "string" },
      head: { type: "string" },
      "plan-out": { type: "string" },
      timings: { type: "string" },
    },
  });
  const selectedModes = [values.matrix, values.precheck, values.classify, values.plan, values.run].filter(Boolean);
  assertCliUsage(selectedModes.length === 1, "Exactly one of --matrix, --precheck, --classify, --plan, or --run is required");
  if (!values.plan) {
    assertCliUsage(
      values.base === undefined && values.head === undefined && values["plan-out"] === undefined && values.timings === undefined,
      "--base, --head, --plan-out, and --timings are only valid with --plan",
    );
  }
  if (values.precheck) return runPrecheck(env);
  if (values.matrix) {
    const docsOnly = bool(env.DOCS_ONLY);
    let testShards: number | undefined;
    if (!docsOnly) {
      const { PR_TEST_PLAN_PATH, readPrTestPlan } = await import("../lib/pr-test-plan.mts");
      testShards = readPrTestPlan(PR_TEST_PLAN_PATH).shardCount;
    }
    const outputs = formatPrWorkflowOutputs({
      docsOnly,
      ogRenderCheckRequired: bool(env.PAGES_OG_RENDER_CHECK),
      pagesArtifactRequired: bool(env.PAGES_ARTIFACT_REQUIRED),
      v9ResourceRequired: env.V9_RESOURCE_REQUIRED !== "false",
      ...(testShards !== undefined ? { testShards } : {}),
    });
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, outputs);
    else process.stdout.write(outputs);
    return 0;
  }
  if (values.classify) return runClassify(env);
  if (values.plan) {
    const { PR_TEST_PLAN_PATH } = await import("../lib/pr-test-plan.mts");
    const base = typeof values.base === "string" ? values.base : env.PR_BASE_SHA || env.GITHUB_BASE_SHA || "origin/main";
    const head = typeof values.head === "string" ? values.head : env.PR_HEAD_SHA || env.GITHUB_HEAD_SHA || "HEAD";
    const planOut = typeof values["plan-out"] === "string" ? values["plan-out"] : PR_TEST_PLAN_PATH;
    const timingsPath = typeof values.timings === "string" ? values.timings : undefined;
    await planPrTests({ base, head, planOut, timingsPath, env });
    return 0;
  }
  return runLane(env.PR_LANE_ID as PrLaneId | "docs-inline", env);
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await main();
}, { label: "[pr-workflow]" });
