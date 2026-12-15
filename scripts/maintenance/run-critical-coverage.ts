#!/usr/bin/env node

import { availableParallelism } from "node:os";
import { getChangedFilesFromGit, parseChangedFilesFromEnv, runCriticalCoverageCheck } from "../ci/check-critical-coverage.ts";
import { mergeCriticalCoverage, readCriticalCoverageMaps } from "../lib/critical-coverage-shards.mts";
import { buildCriticalCoverageArgs } from "../lib/critical-test-files.mts";
import { createLocalVitestCommand, runSpawnCommand } from "../lib/command-runner.mts";

// With a compare ref and no ratchet-all, the checker enforces only touched
// critical sources, so measure only those.
// buildCriticalCoverageArgs widens to every enrolled source whenever the
// touched set cannot be isolated (test-file or plumbing changes).
const compareRef = (process.env.CRITICAL_COVERAGE_COMPARE_REF ?? "").trim();
const touchedScope = compareRef !== "" && process.env.CRITICAL_COVERAGE_RATCHET_ALL !== "1";
const explicitChanged = parseChangedFilesFromEnv();
const changedFiles = !touchedScope ? undefined : explicitChanged.length > 0 ? explicitChanged : getChangedFilesFromGit(compareRef);
// CI runners keep the calibrated cap of 4. Workstations use half their cores,
// bounded to 4..8; 8 workers passed repeated same-HEAD runs on a 16-core host.
const maxWorkers = process.env.CI ? undefined : Math.min(8, Math.max(4, Math.floor(availableParallelism() / 2)));

async function main() {
  const shard = process.env.CRITICAL_COVERAGE_SHARD;
  const extraArgs = process.argv.slice(2);
  if (shard !== undefined && (process.env.CRITICAL_COVERAGE_RATCHET_ALL !== "1" || extraArgs.length)) {
    throw new Error("Sharded coverage requires CRITICAL_COVERAGE_RATCHET_ALL=1 and no extra Vitest arguments");
  }
  if (shard === "merge") {
    await mergeCriticalCoverage(readCriticalCoverageMaps());
  } else {
    const args = buildCriticalCoverageArgs(extraArgs, { changedFiles, baseRef: touchedScope ? compareRef : undefined, maxWorkers, shard });
    const result = await runSpawnCommand(createLocalVitestCommand(args), {
      PHAROS_V9_RESOURCE_LANE: "0", PHAROS_CRITICAL_COVERAGE_FILTER: "1",
    });
    if (result.error) throw result.error;
    if (result.status !== 0 || shard !== undefined) {
      process.exitCode = result.status;
      return;
    }
  }
  runCriticalCoverageCheck();
}

void main();
