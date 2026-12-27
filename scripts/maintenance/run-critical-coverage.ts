#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { getChangedFilesFromGit, parseChangedFilesFromEnv, runCriticalCoverageCheck } from "../ci/check-critical-coverage.ts";
import { mergeCriticalCoverage, readCriticalCoverageMaps, readCriticalCoverageReport } from "../lib/critical-coverage-shards.mts";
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
function measureTouched() {
  if (!touchedScope || !changedFiles) throw new Error("Touched-only coverage requires CRITICAL_COVERAGE_COMPARE_REF without CRITICAL_COVERAGE_RATCHET_ALL");
  const startedAt = Date.now();
  const report = (line: string) => {
    console.log(`[coverage] ${line}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  };
  const baseSha = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${compareRef}^{commit}`], { encoding: "utf8" }).trim();
  const baseOwnership = deriveBaseCriticalOwnership(baseSha, changedFiles);
  const sources = selectChangedCriticalSources(changedFiles, baseOwnership);
  if (!sources.length) return report("No touched critical source or owning test; nothing measured.");

  // Never switch the checkout under test. The disposable base uses its own
  // lockfile, generated inputs and Vitest config, including history-only inputs.
  const base = mkdtempSync(join(tmpdir(), "critical-base-"));
  try {
    execFileSync("git", ["clone", "--quiet", "--shared", "--no-checkout", process.cwd(), base]);
    execFileSync("git", ["checkout", "--quiet", "--detach", baseSha], { cwd: base });
    const plan = buildTouchedCoverageArgs(sources, {
      maxWorkers, baseOwnership,
      onBoth: (file) => existsSync(file) && existsSync(resolve(base, relative(process.cwd(), file))),
    });
    if (plan.excluded.length) report(`No paired measurement for one-sided sources or tests: ${plan.excluded.join(", ")}`);
    if (!plan.tests.length) return report("No common owning suites; coverage comparison unavailable.");

    report(`Measuring ${plan.files.length} touched critical sources with the same ${plan.tests.length} suites at ${baseSha} and HEAD.`);
    // Keep local npm prepare from bootstrapping twice or installing developer hooks.
    execFileSync("npm", ["ci", "--prefer-offline"], { cwd: base, stdio: "inherit", env: { ...process.env, CI: "true" } });
    execFileSync("npm", ["run", "bootstrap:generated:all"], { cwd: base, stdio: "inherit" });
    const measure = (cwd: string) => {
      const result = resolve(cwd, ".tmp/critical-coverage/touched.json");
      rmSync(result, { force: true });
      const { args } = createLocalVitestCommand([...plan.args, "--reporter=default", "--reporter=json",
        `--outputFile.json=${result}`, "--coverage.reporter=lcovonly"]);
      execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", ...args], {
        cwd, stdio: "inherit", env: { ...process.env, PHAROS_V9_RESOURCE_LANE: "0", PHAROS_CRITICAL_COVERAGE_FILTER: "1" },
      });
      readCriticalCoverageReport(result, plan.tests, plan.files, cwd);
    };
    measure(base);
    const baseLcov = readFileSync(join(base, "coverage/lcov.info"), "utf8");
    measure(process.cwd());
    runCriticalCoverageCheck({
      baseLcov,
      env: { ...process.env, CRITICAL_COVERAGE_COMPARE_REF: baseSha, CRITICAL_COVERAGE_CHANGED_FILES: plan.files.join("\n") },
      exit: ((code) => { process.exitCode = Number(code ?? 0); }) as typeof process.exit,
    });
    report(`Paired critical coverage ${process.exitCode ? "failed" : "passed"} (${Math.round((Date.now() - startedAt) / 1000)} s).`);
  } catch (error) {
    report("Paired critical coverage unavailable: base setup, suite execution or report validation failed.");
    throw error;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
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
