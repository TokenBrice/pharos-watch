#!/usr/bin/env node
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  CRITICAL_COVERAGE_LINE_FLOORS,
  CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS,
  CRITICAL_COVERAGE_WAIVERS,
  CRITICAL_FILES,
  collectCriticalCoverageWaiverReviewQueue,
  collectCriticalCoverageCandidates,
  findCriticalCoverageCandidatesMissingEnrollment,
  findCoverageFor,
  findStaleCriticalCoverageWaivers,
  normalizePath,
  parseLcov,
  validateCriticalCoverageWaiverMetadata,
  validateCriticalOwnershipWaiverMetadata,
  selectChangedCriticalSources,
} from "../lib/critical-coverage.mjs";
import {
  CRITICAL_OWNERSHIP_WAIVERS,
  type CriticalOwnershipWaiver,
  deriveCriticalOwnership,
  deriveBaseCriticalOwnership,
  type BaseBlobExec,
  findCriticalOwnershipGaps,
  type CriticalOwnership,
} from "../lib/critical-ownership.mts";
import { collectGitPaths, parseChangedFileArgs } from "../lib/changed-files.mts";
import { isDirectRun } from "../lib/smoke-runtime.mjs";
import { collectTestTierViolations, type TestTierViolation } from "./check-test-tier";

const WAIVER_REVIEW_HARD_FAIL_AGE_DAYS = 30;
const WAIVER_REVIEW_PRINT_LIMIT = 10;

export const DEFAULT_CRITICAL_COVERAGE_THRESHOLD = 75;
const LCOV_PATH = "coverage/lcov.info";

type CoverageWaivers = Record<string, {
  reviewAfter: string;
  reason: string;
  owner: string;
  ownerTest: string;
}>;
type ExitFunction = (code?: string | number | null) => never;
type GitExec = BaseBlobExec;

interface CoverageConsole {
  error(...data: unknown[]): void;
  log(...data: unknown[]): void;
}

interface CoverageFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
}

interface CompletenessOptions {
  candidateFiles?: string[];
  criticalFiles?: string[];
  waivers?: CoverageWaivers;
  nonCriticalExclusions?: Readonly<Record<string, { reason: string; reviewAfter: string }>>;
  ownership?: CriticalOwnership;
  ownershipWaivers?: Readonly<Record<string, CriticalOwnershipWaiver>>;
  reviewToday?: Date;
  consoleImpl?: CoverageConsole;
  exit?: ExitFunction;
}

interface CriticalCoverageCheckOptions {
  env?: NodeJS.ProcessEnv;
  fsImpl?: CoverageFs;
  execFile?: GitExec;
  consoleImpl?: CoverageConsole;
  completenessOptions?: Omit<CompletenessOptions, "consoleImpl" | "exit">;
  /** Nightly-tier violations; defaults to the checkout scan (`check-test-tier.ts`). */
  testTierViolations?: readonly TestTierViolation[];
  exit?: ExitFunction;
}

// Explicit 40% branch floors across the 70 core invariant modules (proxy,
// authentication, scoring, depeg resolution, DEWS, pricing, and publication
// boundaries). Every enrolled member is empirically verified >= 75% lines and
// >= 40% branches; these catch untaken error paths that line coverage misses.
export const CRITICAL_COVERAGE_BRANCH_FLOORS: Record<string, number> = {
  "functions/lib/proxy-utils.ts": 40,
  "functions/lib/upstream-proxy.ts": 40,
  "shared/lib/api-freshness-age.ts": 40,
  "shared/lib/depeg-resolver/current-verdict.ts": 40,
  "shared/lib/depeg-resolver/forecast-readiness.ts": 40,
  "shared/lib/depeg-resolver/hash.ts": 40,
  "shared/lib/depeg-resolver/incident-groups.ts": 40,
  "shared/lib/depeg-resolver/public-contract.ts": 40,
  "shared/lib/depeg-resolver/resolution.ts": 40,
  "shared/lib/depeg-resolver/strata.ts": 40,
  "shared/lib/peg-score.ts": 40,
  "shared/lib/psi-contribution.ts": 40,
  "shared/lib/psi-policy.ts": 40,
  "shared/lib/safety-score-v9/aggregation.ts": 40,
  "shared/lib/safety-score-v9/archetypes/algorithmic.ts": 40,
  "shared/lib/safety-score-v9/archetypes/cdp.ts": 40,
  "shared/lib/safety-score-v9/archetypes/evaluation.ts": 40,
  "shared/lib/safety-score-v9/archetypes/rwa-credit-fund.ts": 40,
  "shared/lib/safety-score-v9/archetypes/synthetic-delta-neutral.ts": 40,
  "shared/lib/safety-score-v9/backing.ts": 40,
  "shared/lib/safety-score-v9/compile.ts": 40,
  "shared/lib/safety-score-v9/contagion.ts": 40,
  "shared/lib/safety-score-v9/control.ts": 40,
  "shared/lib/safety-score-v9/dependencies.ts": 40,
  "shared/lib/safety-score-v9/evaluate-asset.ts": 40,
  "shared/lib/safety-score-v9/evaluate-set.ts": 40,
  "shared/lib/safety-score-v9/evidence.ts": 40,
  "shared/lib/safety-score-v9/exit.ts": 40,
  "shared/lib/safety-score-v9/formula.ts": 40,
  "shared/lib/safety-score-v9/grade-hysteresis.ts": 40,
  "shared/lib/safety-score-v9/public.ts": 40,
  "shared/lib/safety-score-v9/reserve-admission.ts": 40,
  "shared/lib/safety-score-v9/reserve-provenance.ts": 40,
  "shared/lib/safety-score-v9/scoped-risk.ts": 40,
  "shared/lib/safety-score-v9/score.ts": 40,
  "shared/lib/safety-score-v9/wrapper-risk.ts": 40,
  "worker/src/api/health.ts": 40,
  "worker/src/api/stablecoin-detail.ts": 40,
  "worker/src/api/status.ts": 40,
  "worker/src/cron/confirm-pending-depegs.ts": 40,
  "worker/src/cron/daily-digest.ts": 40,
  "worker/src/cron/depeg-detection/decision-engine.ts": 40,
  "worker/src/cron/depeg-detection/escalation.ts": 40,
  "worker/src/cron/depeg-detection/hydration.ts": 40,
  "worker/src/cron/depeg-detection/native-quote-policy.ts": 40,
  "worker/src/cron/depeg-detection/persistence.ts": 40,
  "worker/src/cron/depeg-detection/reference-policy.ts": 40,
  "worker/src/cron/depeg-detection/repair.ts": 40,
  "worker/src/cron/detect-depegs.ts": 40,
  "worker/src/cron/dex-liquidity/orchestrator.ts": 40,
  "worker/src/cron/sync-live-reserves.ts": 40,
  "worker/src/cron/sync-stablecoins.ts": 40,
  "worker/src/handlers/scheduled.ts": 40,
  "worker/src/lib/api-pagination.ts": 40,
  "worker/src/lib/auth.ts": 40,
  "worker/src/lib/dews/evidence-policy.ts": 40,
  "worker/src/lib/dews/input-assembly.ts": 40,
  "worker/src/lib/dews/persistence.ts": 40,
  "worker/src/lib/dews/reference-evidence.ts": 40,
  "worker/src/lib/dews/scoring.ts": 40,
  "worker/src/lib/dews/service.ts": 40,
  "worker/src/lib/dews/signal-families.ts": 40,
  "worker/src/lib/evm-rpc.ts": 40,
  "worker/src/lib/price-consensus.ts": 40,
  "worker/src/lib/price-publication-state.ts": 40,
  "worker/src/lib/price-publish-policy.ts": 40,
  "worker/src/lib/publication-contract.ts": 40,
  "worker/src/lib/safety-scores.ts": 40,
  "worker/src/lib/stablecoins-cache.ts": 40,
  "worker/src/lib/stress-signals-current-rows.ts": 40,
};

export function parseCoveragePercentage(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw.trim());
  if (raw.trim() === "" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`${name} must be a number between 0 and 100`);
  }
  return value;
}

export function parseChangedFilesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.CRITICAL_COVERAGE_CHANGED_FILES;
  if (!raw) return [];
  return raw
    .split(/\r?\n|,/g)
    .map((line) => normalizePath(line.trim()))
    .filter(Boolean);
}

export function isAllZeroSha(ref: string): boolean {
  return /^0+$/.test(ref);
}

export function getChangedFilesFromGit(
  ref: string,
  { execFile = execFileSync as GitExec, consoleImpl = console }: { execFile?: GitExec; consoleImpl?: CoverageConsole } = {},
): string[] {
  if (!ref || isAllZeroSha(ref)) return [];
  try {
    return collectGitPaths({ kind: "range", base: ref, head: "HEAD" }, { execFile: (file, args, options) => execFile(file, args, options).toString() });
  } catch (err) {
    const message = `[coverage] Could not diff against explicit ref "${ref}": ${String(err).slice(0, 200)}`;
    consoleImpl.error(message);
    throw new Error(message, { cause: err });
  }
}

export function runCriticalCoverageCompletenessGuard({
  candidateFiles = collectCriticalCoverageCandidates(),
  criticalFiles = CRITICAL_FILES,
  waivers = CRITICAL_COVERAGE_WAIVERS,
  nonCriticalExclusions = CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS,
  ownership = deriveCriticalOwnership({ sourceFiles: criticalFiles }),
  ownershipWaivers = CRITICAL_OWNERSHIP_WAIVERS,
  reviewToday = new Date(),
  consoleImpl = console,
  exit = process.exit,
}: CompletenessOptions = {}): boolean {
  const waiverErrors = [
    ...validateCriticalCoverageWaiverMetadata(waivers, {
      candidateFiles,
      criticalFiles,
      ownership,
    }),
    ...validateCriticalOwnershipWaiverMetadata(ownershipWaivers, {
      candidateFiles,
      criticalFiles,
    }),
  ];
  const staleWaivers = [...new Set([
    ...findStaleCriticalCoverageWaivers(candidateFiles, waivers),
    ...findStaleCriticalCoverageWaivers(candidateFiles, ownershipWaivers),
  ])].sort();
  const missingEnrollment = findCriticalCoverageCandidatesMissingEnrollment(candidateFiles, {
    criticalFiles,
    waivers,
    ownershipWaivers,
  });
  const missingOwnership = findCriticalOwnershipGaps(criticalFiles, ownership, ownershipWaivers);
  const waiverReviewQueue = collectCriticalCoverageWaiverReviewQueue(
    { ...waivers, ...ownershipWaivers },
    {
      candidateFiles,
      today: reviewToday,
      alwaysInclude: nonCriticalExclusions,
    },
  );
  const reviewGroups: Array<[string, Array<{ file: string; reviewAfter: string }>]> = [
    ["due or overdue", waiverReviewQueue.due],
    ["due soon", waiverReviewQueue.upcoming],
  ];
  for (const [label, rows] of reviewGroups) {
    if (rows.length === 0) continue;
    consoleImpl.log(`[coverage] Critical coverage waiver reviews ${label}:`);
    consoleImpl.log(`[coverage] ${rows.length} waiver review(s) ${label}`);
    for (const waiver of rows.slice(0, WAIVER_REVIEW_PRINT_LIMIT)) {
      consoleImpl.log(`  ${waiver.file} reviewAfter=${waiver.reviewAfter}`);
    }
    if (rows.length > WAIVER_REVIEW_PRINT_LIMIT) {
      consoleImpl.log(`  ... ${rows.length - WAIVER_REVIEW_PRINT_LIMIT} more`);
    }
  }

  const reviewCutoff = new Date(reviewToday);
  reviewCutoff.setUTCHours(0, 0, 0, 0);
  reviewCutoff.setUTCDate(reviewCutoff.getUTCDate() - WAIVER_REVIEW_HARD_FAIL_AGE_DAYS);
  const reviewCutoffDate = reviewCutoff.toISOString().slice(0, 10);
  const lapsedWaivers = waiverReviewQueue.due.filter((waiver) => waiver.reviewAfter < reviewCutoffDate);

  if (
    waiverErrors.length === 0
    && staleWaivers.length === 0
    && missingEnrollment.length === 0
    && missingOwnership.length === 0
    && lapsedWaivers.length === 0
  ) {
    return true;
  }

  consoleImpl.error("[coverage] Critical coverage candidate completeness failed.");
  if (waiverErrors.length > 0) {
    consoleImpl.error("[coverage] Invalid critical-coverage waivers:");
    for (const error of waiverErrors) {
      consoleImpl.error(`  ${error}`);
    }
  }
  if (lapsedWaivers.length > 0) {
    consoleImpl.error(
      `[coverage] ${lapsedWaivers.length} critical-coverage waiver review(s) are more than ${WAIVER_REVIEW_HARD_FAIL_AGE_DAYS} days overdue:`,
    );
    for (const waiver of lapsedWaivers.slice(0, WAIVER_REVIEW_PRINT_LIMIT)) {
      consoleImpl.error(`  ${waiver.file} reviewAfter=${waiver.reviewAfter}`);
    }
    if (lapsedWaivers.length > WAIVER_REVIEW_PRINT_LIMIT) {
      consoleImpl.error(`  ... ${lapsedWaivers.length - WAIVER_REVIEW_PRINT_LIMIT} more`);
    }
  }
  if (staleWaivers.length > 0) {
    consoleImpl.error("[coverage] Stale critical-coverage waivers:");
    for (const file of staleWaivers) {
      consoleImpl.error(`  ${file}`);
    }
  }
  if (missingEnrollment.length > 0) {
    consoleImpl.error("[coverage] High-stakes candidates missing critical coverage enrollment or waiver:");
    for (const file of missingEnrollment) {
      consoleImpl.error(`  ${file}`);
    }
  }
  if (missingOwnership.length > 0) {
    consoleImpl.error("[coverage] Enrolled critical sources missing importing owner tests:");
    for (const file of missingOwnership) {
      consoleImpl.error(`  ${file}`);
    }
  }
  consoleImpl.error(
    "[coverage] Add an exact-source importing behavioral contract and measure coverage enrollment; do not extend the historical cutover-waiver set.",
  );
  exit(1);
  return false;
}

/**
 * The nightly tier's structural contract (`check-test-tier.ts`) rides the
 * completeness gate: it runs on every non-doc PR, and a tier move that leaves
 * the PR tier without a named owner is a coverage gap, not a test-selection
 * detail. It keeps its own label so the owner stays visible.
 */
function reportTestTierViolations(
  violations: readonly TestTierViolation[],
  consoleImpl: CoverageConsole,
  exit: ExitFunction,
): boolean {
  if (violations.length === 0) return true;
  consoleImpl.error("[test-tier] Nightly test tier violations:");
  for (const violation of violations) consoleImpl.error(`  ${violation.kind}: ${violation.message}`);
  consoleImpl.error(
    "[test-tier] Name the PR-tier test or guard in the nightly file header; move the case back to the PR tier instead of relaxing a safety net.",
  );
  exit(1);
  return false;
}

export function runCriticalCoverageCompletenessCheck({
  consoleImpl = console,
  completenessOptions = {},
  testTierViolations,
  exit = process.exit,
}: CriticalCoverageCheckOptions = {}): boolean {
  if (!reportTestTierViolations(testTierViolations ?? collectTestTierViolations(), consoleImpl, exit)) return false;
  if (!runCriticalCoverageCompletenessGuard({ ...completenessOptions, consoleImpl, exit })) return false;
  consoleImpl.log("[coverage] Critical coverage completeness passed (no coverage measurement).");
  return true;
}

export function runCriticalCoverageCheck({
  env = process.env,
  fsImpl = fs,
  execFile = execFileSync as GitExec,
  consoleImpl = console,
  completenessOptions = {},
  testTierViolations,
  exit = process.exit,
}: CriticalCoverageCheckOptions = {}): void {
  let threshold: number;
  try {
    threshold = parseCoveragePercentage(env, "CRITICAL_COVERAGE_THRESHOLD", DEFAULT_CRITICAL_COVERAGE_THRESHOLD);
  } catch (error) {
    consoleImpl.error(`[coverage] Invalid coverage environment: ${error instanceof Error ? error.message : String(error)}`);
    exit(1);
    return;
  }
  const compareRef = (env.CRITICAL_COVERAGE_COMPARE_REF ?? "").trim();
  const checkAll = env.CRITICAL_COVERAGE_RATCHET_ALL === "1" || (!compareRef && parseChangedFilesFromEnv(env).length === 0);

  if (!reportTestTierViolations(testTierViolations ?? collectTestTierViolations(), consoleImpl, exit)) return;
  if (!runCriticalCoverageCompletenessGuard({ ...completenessOptions, consoleImpl, exit })) {
    return;
  }

  if (!fsImpl.existsSync(LCOV_PATH)) {
    consoleImpl.error(`[coverage] Missing ${LCOV_PATH}. Run vitest with --coverage first.`);
    exit(1);
    return;
  }

  const lcov = fsImpl.readFileSync(LCOV_PATH, "utf8");
  const parsed = parseLcov(lcov);
  const enrolledFiles = completenessOptions.criticalFiles ?? CRITICAL_FILES;

  let coverageScope: readonly string[] = enrolledFiles;
  if (!checkAll) {
    const changedFromEnv = parseChangedFilesFromEnv(env);
    let changedFiles = changedFromEnv;
    if (changedFiles.length === 0) {
      if (env.CI) {
        const { base, head } = parseChangedFileArgs([], env);
        changedFiles = collectGitPaths(
          { kind: "range", base: compareRef || base, head, noRenames: true },
          { execFile: (file, args, options) => execFile(file, args, options).toString() },
        );
      } else {
        try {
          changedFiles = getChangedFilesFromGit(compareRef, { execFile, consoleImpl });
        } catch {
          exit(1);
          return;
        }
      }
    }
    const ownershipBase = compareRef || env.PR_BASE_SHA;
    const baseOwnership = ownershipBase ? deriveBaseCriticalOwnership(ownershipBase, changedFiles, execFile) : new Map();
    const touchedCritical = selectChangedCriticalSources(changedFiles, baseOwnership);
    coverageScope = touchedCritical.length === 0 ? enrolledFiles : touchedCritical;
  }

  let failed = false;
  consoleImpl.log(
    `[coverage] Critical file fixed line floor: ${threshold.toFixed(1)}% default (${coverageScope.length} file(s) checked)`,
  );

  for (const file of coverageScope) {
    const cov = findCoverageFor(file, parsed);
    if (!cov) {
      failed = true;
      consoleImpl.error(`[coverage] MISSING: ${file} (not found in lcov)`);
      continue;
    }

    const fileThreshold = CRITICAL_COVERAGE_LINE_FLOORS[file] ?? threshold;
    const line = `${cov.pct.toFixed(1)}% (${cov.lh}/${cov.lf})`;
    if (cov.pct < fileThreshold) {
      failed = true;
      consoleImpl.error(`[coverage] FAIL ${file}: ${line} < ${fileThreshold.toFixed(1)}%`);
    } else {
      consoleImpl.log(`[coverage] PASS ${file}: ${line} (floor ${fileThreshold.toFixed(1)}%)`);
    }

    const branchThreshold = CRITICAL_COVERAGE_BRANCH_FLOORS[file];
    if (Number.isFinite(branchThreshold)) {
      if (!Number.isFinite(cov.branchPct)) {
        failed = true;
        consoleImpl.error(`[coverage] MISSING BRANCH COVERAGE: ${file}`);
      } else if (cov.branchPct < branchThreshold) {
        failed = true;
        consoleImpl.error(
          `[coverage] BRANCH FAIL ${file}: ${cov.branchPct.toFixed(1)}% (${cov.brh}/${cov.brf}) < ${branchThreshold.toFixed(1)}%`,
        );
      } else {
        consoleImpl.log(
          `[coverage] BRANCH PASS ${file}: ${cov.branchPct.toFixed(1)}% (${cov.brh}/${cov.brf}) (floor ${branchThreshold.toFixed(1)}%)`,
        );
      }
    }
  }

  if (failed) {
    exit(1);
    return;
  }
  consoleImpl.log("[coverage] Critical coverage gate passed.");
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  // Enrollment, waivers, and nightly-tier checks need no LCOV report,
  // so this guard runs on every non-doc PR static validation path.
  if (process.argv.slice(2).includes("--completeness")) {
    runCriticalCoverageCompletenessCheck();
  } else {
    runCriticalCoverageCheck();
  }
}
