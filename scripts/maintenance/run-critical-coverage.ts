#!/usr/bin/env node

import { appendFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { getChangedFilesFromGit, parseChangedFilesFromEnv, runCriticalCoverageCheck } from "../ci/check-critical-coverage.ts";
import { mergeCriticalCoverage, readCriticalCoverageMaps } from "../lib/critical-coverage-shards.mts";
import { selectChangedCriticalSources } from "../lib/critical-coverage.mjs";
import { deriveBaseCriticalOwnership } from "../lib/critical-ownership.mts";
import { buildCriticalCoverageArgs, buildTouchedCoverageArgs } from "../lib/critical-test-files.mts";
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

/**
 * CRITICAL_COVERAGE_TOUCHED_ONLY=1 (advisory PR lane). A changed test counts as
 * a change to every critical source it owns at the base or at the head, so a
 * test-only diff is measured without widening to all enrolled sources.
 */
async function measureTouched() {
  if (!touchedScope || !changedFiles) throw new Error("Touched-only coverage requires CRITICAL_COVERAGE_COMPARE_REF without CRITICAL_COVERAGE_RATCHET_ALL");
  const startedAt = Date.now();
  const report = (line: string) => {
    console.log(`[coverage] ${line}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  };
  const sources = selectChangedCriticalSources(changedFiles, deriveBaseCriticalOwnership(compareRef, changedFiles));
  if (sources.length === 0) return report("No touched critical source or owning test; nothing measured.");
  const viaTests = sources.filter((file) => !changedFiles.includes(file)).length;
  const { args, tests } = buildTouchedCoverageArgs(sources, { maxWorkers });
  const result = await runSpawnCommand(createLocalVitestCommand(args), {
    PHAROS_V9_RESOURCE_LANE: "0", PHAROS_CRITICAL_COVERAGE_FILTER: "1",
  });
  if (result.error) throw result.error;
  const scope = `${sources.length} touched critical source(s), ${viaTests} only through a changed test; ${tests.length} importing test file(s)`;
  if (result.status !== 0) {
    process.exitCode = result.status;
    return report(`${scope}: the tests failed, so nothing was measured.`);
  }
  runCriticalCoverageCheck({
    env: { ...process.env, CRITICAL_COVERAGE_CHANGED_FILES: changedFiles.join("\n") },
    exit: ((code) => { process.exitCode = Number(code ?? 0); }) as typeof process.exit,
  });
  report(`${scope}: ${process.exitCode ? "BELOW a floor with importing tests alone; weekly also counts indirect tests" : "all at or above their floors"} (${Math.round((Date.now() - startedAt) / 1000)} s).`);
}

async function main() {
  if (process.env.CRITICAL_COVERAGE_TOUCHED_ONLY === "1") return measureTouched();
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
