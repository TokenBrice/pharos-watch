import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { localBin } from "../lib/local-bin.mts";
import { collectChangedFiles, collectGitPaths, parseChangedFileArgs } from "../lib/changed-files.mts";
import { withPrTierVitestArgs } from "../lib/nightly-test-tier.mts";
import type { planPrTestSelection } from "../lib/pr-import-graph.mts";
import { createPrTestPlan, partitionTestFiles, readPrTestPlan, readTestTimings, takeTestShard } from "../lib/pr-test-plan.mts";
import { withCiVitestArgs } from "../lib/vitest-ci-args.mts";
import { runDirectCli } from "../lib/cli-args.mjs";

interface RunPrTestsOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawnSync;
  /** Affected-test selector; defaults to the static import graph with its `vitest list` fallback. */
  planSelection?: typeof planPrTestSelection;
}

function collectChangedFilePaths(
  base: string,
  head: string,
  env: NodeJS.ProcessEnv,
  spawn: typeof spawnSync,
): string[] {
  const execFile = (file: string, args: readonly string[]) => {
    const result = spawn(file, [...args], { env });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Git change selection failed: ${String(result.stderr ?? "").trim()}`);
    return String(result.stdout ?? "");
  };
  return collectPrTestPaths(collectChangedFiles({ base, head, execFile }), { execFile });
}

/** Vitest's --changed includes uncommitted edits alongside the frozen range. */
export function collectPrTestPaths(committed: readonly string[], options: Parameters<typeof collectGitPaths>[1]): string[] {
  return [...new Set([
    ...committed,
    ...collectGitPaths({ kind: "working", includeUntracked: true }, options),
  ])].sort();
}

/** Remove a `--name value` / `--name=value` path option from the forwarded Vitest args. */
function takePathOption(args: readonly string[], name: string): { args: string[]; value?: string } {
  const index = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (index < 0) return { args: [...args] };
  const arg = args[index];
  const value = arg === name ? args[index + 1] : arg.slice(name.length + 1);
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a path`);
  return { args: args.filter((_, position) => position !== index && (arg !== name || position !== index + 1)), value };
}

/** Both the hosted plan and local check:pr --plan must display the final union. */
export async function selectPlanTestFiles(
  base: string,
  changedFiles: readonly string[],
  env: NodeJS.ProcessEnv,
  { spawn = spawnSync, planSelection, head = env.PR_HEAD_SHA || env.GITHUB_HEAD_SHA || "HEAD" }:
    Pick<RunPrTestsOptions, "spawn" | "planSelection"> & { head?: string } = {},
) {
  // Discovery scans the entire repository. Frozen shards need only plan validation.
  const { hasDocsChanges, planPrTestSelection } = await import("../lib/pr-import-graph.mts");
  const { parseVitestFileList, selectPrTestFiles } = await import("../lib/pr-test-selection.mts");
  const selection = (planSelection ?? planPrTestSelection)(changedFiles, { baseSha: base, headSha: head });
  let affected: string[];
  if (selection.fallback) {
    process.stderr.write(`[pr-tests] static import graph unavailable, using \`vitest list --changed\`: ${selection.fallback}\n`);
    const listResult = spawn(localBin("vitest"), ["list", "--changed", base, "--filesOnly"], { encoding: "utf8", env });
    if (listResult.error) throw listResult.error;
    if (listResult.status !== 0) {
      process.stderr.write(listResult.stderr ?? "");
      throw new Error(`Vitest could not resolve tests changed since ${base}.`);
    }
    affected = [...selection.files, ...parseVitestFileList(listResult.stdout)];
  } else {
    affected = selection.files;
  }
  const files = selectPrTestFiles(affected, undefined, changedFiles, undefined, undefined, {
    docsChanged: hasDocsChanges(changedFiles),
  });
  return { files, mode: selection.mode };
}

export async function runPrTests({
  argv = process.argv.slice(2),
  env = process.env,
  spawn = spawnSync,
  planSelection,
}: RunPrTestsOptions = {}): Promise<number> {
  const { base, head, rest } = parseChangedFileArgs(argv, env);
  const planOut = takePathOption(rest, "--plan-out");
  const timings = takePathOption(planOut.args, "--timings");
  if (timings.value && !planOut.value) throw new Error("--timings requires --plan-out");
  const { args, shard } = takeTestShard(timings.args);
  const vitest = localBin("vitest");
  let files: string[];
  if (env.PR_TEST_PLAN_FILE && !planOut.value) {
    if (!shard) throw new Error("PR_TEST_PLAN_FILE requires --shard=i/k");
    const plan = readPrTestPlan(env.PR_TEST_PLAN_FILE, base);
    if (plan.shardCount !== shard.shardCount) throw new Error(`PR test plan shard count ${plan.shardCount} does not match ${shard.shardCount}`);
    files = plan.shards[shard.shard - 1];
  } else {
    const changedFiles = collectChangedFilePaths(base, head, env, spawn);
    const selection = await selectPlanTestFiles(base, changedFiles, env, { spawn, planSelection, head });
    files = selection.files;
    if (planOut.value) {
      if (shard) throw new Error("--plan-out cannot be combined with --shard");
      const loaded = timings.value ? readTestTimings(timings.value) : undefined;
      if (loaded && !loaded.ok) process.stderr.write(`[pr-tests] ignoring test timings ${timings.value}: ${loaded.reason}\n`);
      const plan = createPrTestPlan(base, files, loaded?.ok ? { timings: loaded.timings } : {});
      mkdirSync(dirname(planOut.value), { recursive: true });
      writeFileSync(planOut.value, `${JSON.stringify(plan, null, 2)}\n`);
      process.stderr.write(`[pr-tests] ${selection.mode} selection: ${plan.fileCount} files in ${plan.shardCount} shard(s), ${plan.partitionMode} partition\n`);
      return 0;
    }
    if (shard) files = partitionTestFiles(files, shard.shardCount)[shard.shard - 1];
  }
  // An empty explicit shard must not turn into Vitest's unrestricted full run.
  if (files.length === 0) return 0;
  // `npm test` and the nightly shards keep the nightly tier; the PR runner is
  // the one invocation that filters it out (`scripts/lib/nightly-test-tier.mts`).
  const vitestArgs = withPrTierVitestArgs(withCiVitestArgs(["run", ...files, ...args], env));
  const result = spawn(vitest, vitestArgs, {
    // Suites exercising static guards must not consume their parent shard's plan.
    env: { ...env, PR_TEST_PLAN_FILE: undefined, PHAROS_V9_RESOURCE_LANE: "0" },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runPrTests();
});
