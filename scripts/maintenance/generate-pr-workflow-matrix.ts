#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { appendFileSync, rmSync } from "node:fs";
import { assertCliUsage, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { collectChangedFiles } from "../lib/changed-files.mts";
import { PR_TEST_PLAN_PATH, readPrTestPlan } from "../lib/pr-test-plan.mts";
import { sanitizeSummaryText } from "../ci/diff-pages-dom-manifest.ts";
import { selectsRootTypecheck, selectsTestTypecheck } from "./run-pr-static-checks.ts";
import {
  OG_RENDER_CHECK_OUT_DIR,
  PR_LANES,
  selectInlineDocCommands,
  buildPrLaneCommandArgs,
  getPrLane,
  isPrLaneSelected,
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
    || selectsRootTypecheck(changedFiles, cwd)
    || selectsTestTypecheck(changedFiles, cwd);
  return { lockfileChanged, bootstrapHistoryRequired };
}

export interface WorkflowMatrixEntry {
  lane: PrLaneId;
  shard?: number;
  shardCount?: number;
  timeout: number;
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

function runClassify(env: NodeJS.ProcessEnv): number {
  const [classifier] = getPrLane("preflight").commands;
  const jsonResult = spawnSync(process.execPath, [...classifier.args, "--json"], { env, encoding: "utf8" });
  if (jsonResult.error) throw jsonResult.error;
  if (jsonResult.stderr) process.stderr.write(jsonResult.stderr);
  if (jsonResult.status !== 0) return jsonResult.status ?? 1;
  const parsed = JSON.parse(jsonResult.stdout) as {
    changedFiles: string[];
    docsOnly: boolean;
    domainReasons?: string[];
    domainTier?: "none" | "notify" | "sizeable-public-change";
    pagesArtifactRequired: boolean;
    pagesChanged: boolean;
    pagesCriticalCssFullPass: boolean;
    pagesDeployRequired: boolean;
    pagesOgRenderCheck: boolean;
    playwrightFirefoxRequired: boolean;
    v9ContagionRequired: boolean;
    v9ResourceRequired: boolean;
    workerDeployRequired: boolean;
  };
  const { lockfileChanged, bootstrapHistoryRequired } = computePrepareWorkspaceFlags(
    parsed.changedFiles,
    parsed,
  );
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
      `playwright_firefox_required=${flag(parsed.playwrightFirefoxRequired)}`,
      `v9_contagion_required=${flag(parsed.v9ContagionRequired)}`,
      `v9_resource_required=${flag(parsed.v9ResourceRequired)}`,
      `worker_deploy_required=${flag(parsed.workerDeployRequired)}`,
      `lockfile_changed=${flag(lockfileChanged)}`,
      `bootstrap_history_required=${flag(bootstrapHistoryRequired)}`,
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

function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): number {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["matrix", "classify", "run"]],
    options: {
      matrix: { type: "boolean" },
      classify: { type: "boolean" },
      run: { type: "boolean" },
    },
  });
  const selectedModes = [values.matrix, values.classify, values.run].filter(Boolean);
  assertCliUsage(selectedModes.length === 1, "Exactly one of --matrix, --classify, or --run is required");
  if (values.matrix) {
    const docsOnly = bool(env.DOCS_ONLY);
    const outputs = formatPrWorkflowOutputs({
      docsOnly,
      ogRenderCheckRequired: bool(env.PAGES_OG_RENDER_CHECK),
      pagesArtifactRequired: bool(env.PAGES_ARTIFACT_REQUIRED),
      v9ResourceRequired: env.V9_RESOURCE_REQUIRED !== "false",
      ...(docsOnly ? {} : { testShards: readPrTestPlan(PR_TEST_PLAN_PATH).shardCount }),
    });
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, outputs);
    else process.stdout.write(outputs);
    return 0;
  }
  if (values.classify) return runClassify(env);
  return runLane(env.PR_LANE_ID as PrLaneId | "docs-inline", env);
}

runDirectCli(import.meta.url, () => {
  process.exitCode = main();
}, { label: "[pr-workflow]" });
