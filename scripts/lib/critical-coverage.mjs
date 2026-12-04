import { existsSync } from "node:fs";
import { relative } from "node:path";

import { isValidIsoDateOnly } from "../../shared/types/date-primitives.ts";
import {
  CRITICAL_OWNERSHIP_WAIVERS,
  deriveCriticalOwnership,
  deriveBaseCriticalOwnership,
} from "./critical-ownership.mts";
import { collectSourceFilesUnderRoot } from "./source-files.mts";

const HIGH_STAKES_COVERAGE_SCAN_ROOTS = [
  "worker/src/cron",
  "worker/src/lib",
  "shared/lib",
  "worker/src/api",
  "worker/src/handlers",
  "functions/lib",
];
const HIGH_STAKES_COVERAGE_SCAN_EXTENSIONS = new Set([".ts"]);
const HIGH_STAKES_COVERAGE_SCAN_EXCLUDED_DIRS = new Set();
const HIGH_STAKES_COVERAGE_CANDIDATE_PREFIXES = [
  "worker/src/cron/sync-stablecoins/",
  "worker/src/cron/depeg-detection/",
  "worker/src/cron/depeg-resolver/",
  "worker/src/lib/address-price-providers/",
  "worker/src/lib/authoritative-price-sources/",
  "worker/src/lib/depeg-resolver-",
  "worker/src/lib/dews/",
  "shared/lib/safety-score-v9/",
  "shared/lib/depeg-resolver/",
  "shared/lib/depeg-resolver-review/",
];
const HIGH_STAKES_COVERAGE_CANDIDATE_FILES = new Set([
  "worker/src/cron/sync-stablecoins.ts",
  "worker/src/cron/detect-depegs.ts",
  "worker/src/cron/confirm-pending-depegs.ts",
  "worker/src/cron/pending-depeg-confirmation.ts",
  "worker/src/cron/pending-depeg-confirmation-decision.ts",
  "worker/src/cron/pending-depeg-confirmation-evidence.ts",
  "worker/src/cron/compute-depeg-resolver.ts",
  "worker/src/cron/compute-depeg-resolver-review.ts",
  "worker/src/cron/reserve-adapters/cap-vault.ts",
  "worker/src/cron/sync-live-reserves.ts",
  "worker/src/lib/stress-signals-current-rows.ts",
]);
const HIGH_STAKES_COVERAGE_CANDIDATE_PATTERNS = [
  /^worker\/src\/cron\/sync-live-reserves-[a-z0-9-]+\.ts$/,
  /^worker\/src\/lib\/[^/]*(price|pricing)[^/]*\.ts$/,
  /^worker\/src\/lib\/live-reserves\/[^/]+\.ts$/,
  /^worker\/src\/lib\/(?:auth|evm-rpc)\.ts$/,
  /^worker\/src\/lib\/(?!(?:[^/]*-(?:version|colors))\.ts$)[^/]*(score|scoring|freshness|publication|psi)[^/]*\.ts$/,
  /^worker\/src\/lib\/safety-score-v9\/[^/]+\.ts$/,
  /^worker\/src\/api\/[^/]*(score|scoring|freshness|publication|psi)[^/]*\.ts$/,
  /^shared\/lib\/(?!(?:[^/]*-(?:version|colors))\.ts$)[^/]*(score|scoring|freshness|publication|psi)[^/]*\.ts$/,
  /^functions\/lib\/[^/]*proxy[^/]*\.ts$/,
];

// Named reliability minima also enroll their sources in discovery and measurement.
/** @type {Record<string, number>} */
export const CRITICAL_COVERAGE_LINE_FLOORS = {
  "worker/src/lib/stablecoins-cache.ts": 50,
  "worker/src/lib/auth.ts": 70,
  "worker/src/lib/evm-rpc.ts": 70,
  "worker/src/lib/safety-scores.ts": 40,
  "worker/src/handlers/scheduled.ts": 40,
  "worker/src/cron/daily-digest.ts": 40,
  "worker/src/api/stablecoin-detail.ts": 30,
  "worker/src/api/health.ts": 60,
  "worker/src/api/status.ts": 40,
  "worker/src/cron/dex-liquidity/orchestrator.ts": 55,
  "worker/src/lib/api-pagination.ts": 70,
};

// Reviewed denominator exclusions, not a backlog of substantive untested logic.
// Every facade names an enrolled implementation and its executable importing
// contract. Runtime decisions belong in coverage even when extracted from a
// previously excluded path. Review dates are not automatically renewed.
/** @type {Record<string, { reviewAfter: string, reason: string, owner: string, ownerTest: string }>} */
export const CRITICAL_COVERAGE_WAIVERS = {
  "worker/src/cron/sync-stablecoins/tracked-asset-overrides.ts": {
    reviewAfter: "2026-12-15",
    reason: "Static reviewed address overrides only; phase-helpers applies them to admitted assets and its contract checks the m-m0 consumer override.",
    owner: "worker/src/cron/sync-stablecoins/phase-helpers.ts",
    ownerTest: "worker/src/cron/__tests__/sync-stablecoins-stages.test.ts",
  },
  "worker/src/lib/authoritative-price-sources.ts": {
    reviewAfter: "2026-12-15",
    reason: "One-line export facade with no local runtime decisions; historical provider replay directly exercises the defining index implementation.",
    owner: "worker/src/lib/authoritative-price-sources/index.ts",
    ownerTest: "worker/src/lib/__tests__/authoritative-price-sources-replay.test.ts",
  },
  "worker/src/lib/live-reserves/store.ts": {
    reviewAfter: "2026-12-15",
    reason: "Export-only reserve-store facade; overview and freshness admission are exercised through direct defining-module imports, with separate read/write/history contracts.",
    owner: "worker/src/lib/live-reserves/store-overview.ts",
    ownerTest: "worker/src/lib/__tests__/live-reserves-store.test.ts",
  },
  "shared/lib/psi-eligible-client.ts": {
    reviewAfter: "2026-12-15",
    reason: "Slim client metadata projection only, with no PSI scoring decisions; the eligibility contract checks exact parity with the server monitoring universe.",
    owner: "shared/lib/psi-eligible.ts",
    ownerTest: "shared/lib/__tests__/psi-eligible.test.ts",
  },
};

/** @type {Readonly<Record<string, { reason: string, reviewAfter: string }>>} */
export const CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS = Object.freeze({
  "shared/lib/psi-beacon-geometry.ts": {
    reason: "Hero SVG geometry and projection coordinates used by the PSI beacon component.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/psi-beacon.ts": {
    reason: "Presentation mapping for the PSI lighthouse. Score formulas, band thresholds and caps are defined elsewhere.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/psi-events.ts": {
    reason: "Static links and metadata for historical chart annotations.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/psi-historical-assets.ts": {
    reason: "Static two-entry registry of historical PSI assets.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/liquidity-score-weights.ts": {
    reason: "Static methodology weight constants consumed by Worker liquidity scoring.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/safety-score-capture-archive.ts": {
    reason: "Single numeric archive retention-window constant.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/safety-score-v9-capacity-limits.ts": {
    reason: "Two static numeric capacity limits.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/safety-score-v9-publication-limits.ts": {
    reason: "Static numeric publication byte limits with read/write equality pinned in the publication tests.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/safety-score-v9-research.ts": {
    reason: "Offline research and verification seam without a production runtime consumer.",
    reviewAfter: "2027-03-03",
  },
  "worker/src/lib/safety-score-v9/publication-cache-keys.ts": {
    reason: "One-line re-export of the canonical publication cache keys.",
    reviewAfter: "2027-03-03",
  },
  "worker/src/lib/safety-score-v9/lane-emitter-catalog.ts": {
    reason: "Loads the static generated JSON in one call to the shared catalog adapter.",
    reviewAfter: "2027-03-03",
  },
  "worker/src/cron/depeg-resolver/mint-burn-coverage.ts": {
    reason: "Set derived directly from configured mint/burn coin IDs.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/depeg-resolver/inputs.ts": {
    reason: "Type-only resolver engine input interfaces with no executable statements.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/safety-score-v9/stress.ts": {
    reason: "Diagnostic retained-stress record constructor; nothing it builds feeds a score, cap or published field.",
    reviewAfter: "2027-03-03",
  },
  "shared/lib/status-dataset-freshness.ts": {
    reason: "Static dataset-to-cron owner map plus Math.min cadence lookup consumed by /status UI and Worker derived-data freshness checks.",
    reviewAfter: "2027-03-03",
  },
});
assertCriticalCoverageNonCriticalExclusionsValid();

export const CRITICAL_OWNERSHIP = deriveCriticalOwnership();
export const CRITICAL_FILES = collectCriticalCoverageCandidates()
  .filter((file) => (CRITICAL_OWNERSHIP.get(file)?.length ?? 0) > 0 && !Object.hasOwn(CRITICAL_COVERAGE_WAIVERS, file));
assertCriticalCoverageLineFloorsEnrolled(CRITICAL_FILES);

/** @param {Readonly<Record<string, { reason?: unknown, reviewAfter?: unknown }>>} [exclusions] */
export function assertCriticalCoverageNonCriticalExclusionsValid(exclusions = CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS) {
  for (const [file, exclusion] of Object.entries(exclusions)) {
    if (normalizePath(file) !== file || file.startsWith("/") || file.split("/").includes("..") || file.split("/").includes(".")) {
      throw new Error(`${file}: non-critical exclusion path must be repo-relative and normalized`);
    }
    if (
      Object.hasOwn(CRITICAL_COVERAGE_LINE_FLOORS, file) ||
      HIGH_STAKES_COVERAGE_CANDIDATE_FILES.has(file) ||
      Object.hasOwn(CRITICAL_COVERAGE_WAIVERS, file) ||
      Object.hasOwn(CRITICAL_OWNERSHIP_WAIVERS, file)
    ) {
      throw new Error(`${file}: non-critical exclusion conflicts with a named floor, explicit candidate, or coverage waiver`);
    }
    if (
      !HIGH_STAKES_COVERAGE_SCAN_ROOTS.some((root) => file.startsWith(`${root}/`)) ||
      !file.endsWith(".ts") ||
      shouldSkipCriticalCoverageScanFile(file) ||
      !matchesBroadHighStakesRule(file)
    ) {
      throw new Error(`${file}: non-critical exclusion does not match any broad candidate rule`);
    }
    if (!existsSync(new URL(`../../${file}`, import.meta.url))) {
      throw new Error(`${file}: non-critical exclusion source does not exist`);
    }
    if (typeof exclusion?.reason !== "string" || exclusion.reason.trim() === "") {
      throw new Error(`${file}: missing non-critical exclusion reason`);
    }
    if (!isValidIsoDateOnly(exclusion.reviewAfter)) {
      throw new Error(`${file}: missing or invalid non-critical exclusion reviewAfter`);
    }
  }
}

/** @param {readonly string[]} criticalFiles @param {Record<string, number>} [lineFloors] */
export function assertCriticalCoverageLineFloorsEnrolled(criticalFiles, lineFloors = CRITICAL_COVERAGE_LINE_FLOORS) {
  const unenrolled = Object.keys(lineFloors).filter((file) => !criticalFiles.includes(file));
  if (unenrolled.length > 0) {
    throw new Error(`Named critical coverage floors outside the enrolled universe: ${unenrolled.join(", ")}`);
  }
}

/**
 * @param {readonly string[]} changedFiles
 * @param {ReadonlyMap<string, readonly string[]>} [baseOwnership]
 * @param {ReadonlyMap<string, readonly string[]>} [ownership]
 */
export function selectChangedCriticalSources(changedFiles, baseOwnership = new Map(), ownership = CRITICAL_OWNERSHIP) {
  const changed = new Set(changedFiles);
  const candidates = collectCriticalCoverageCandidates().filter((file) => !Object.hasOwn(CRITICAL_COVERAGE_WAIVERS, file));
  return candidates.filter((file) => (CRITICAL_FILES.includes(file) && changed.has(file))
    || (ownership.get(file) ?? []).some((test) => changed.has(test))
    || (baseOwnership.get(file) ?? []).some((test) => changed.has(test)));
}

export function criticalCoverageFilesForChanges(changedFiles, baseRef) {
  if (!changedFiles) return CRITICAL_FILES;
  const baseOwnership = baseRef ? deriveBaseCriticalOwnership(baseRef, changedFiles) : new Map();
  const affected = selectChangedCriticalSources(changedFiles, baseOwnership);
  return [...new Set([...CRITICAL_FILES, ...affected])];
}

export function normalizePath(value) {
  return value.replaceAll("\\", "/");
}

export function parseLcov(content) {
  const blocks = content.split("end_of_record\n");
  const map = new Map();

  for (const block of blocks) {
    const lines = block.trim().split("\n").filter(Boolean);
    if (lines.length === 0) continue;

    const sf = lines.find((line) => line.startsWith("SF:"));
    if (!sf) continue;
    const file = normalizePath(sf.slice(3));

    let lf = null;
    let lh = 0;
    let brf = null;
    let brh = null;
    for (const line of lines) {
      if (line.startsWith("LF:")) lf = Number.parseInt(line.slice(3), 10);
      if (line.startsWith("LH:")) lh = Number.parseInt(line.slice(3), 10);
      if (line.startsWith("BRF:")) brf = Number.parseInt(line.slice(4), 10);
      if (line.startsWith("BRH:")) brh = Number.parseInt(line.slice(4), 10);
    }

    // A type-only module reports an explicit `LF:0` record. It has no
    // executable line that could be uncovered, so it is fully covered rather
    // than absent; a record without an `LF:` line is still skipped.
    if (lf !== null && Number.isFinite(lf) && lf >= 0) {
      map.set(file, {
        lf,
        lh,
        pct: lf === 0 ? 100 : (lh / lf) * 100,
        brf,
        brh,
        branchPct: Number.isFinite(brf) && brf > 0 && Number.isFinite(brh) ? (brh / brf) * 100 : null,
      });
    }
  }

  return map;
}

export function findCoverageFor(file, map) {
  for (const [key, value] of map.entries()) {
    if (key.endsWith(file)) return { key, ...value };
  }
  return null;
}

/**
 * @param {Record<string, unknown>} baseline
 * @param {readonly string[]} criticalFiles
 * @param {(file: string) => number} thresholdForFile
 */
export function validateCriticalCoverageBaseline(baseline, criticalFiles, thresholdForFile) {
  const errors = [];
  const enrolled = new Set(criticalFiles);
  for (const file of Object.keys(baseline)) {
    // A deleted or unenrolled source drops its key in the same change.
    if (!enrolled.has(file)) errors.push(`${file}: orphan baseline key; source is deleted or no longer enrolled`);
  }
  for (const file of criticalFiles) {
    const value = baseline[file];
    const threshold = thresholdForFile(file);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
      errors.push(`${file}: baseline must be a finite number between 0 and 100`);
    } else if (value < threshold) {
      errors.push(`${file}: baseline ${value.toFixed(1)}% is below enforced floor ${threshold.toFixed(1)}%`);
    }
  }
  return errors;
}

export function collectCriticalCoverageCandidates({
  cwd = process.cwd(),
  sourceFiles = collectCriticalCoverageSourceFiles(cwd),
} = {}) {
  return sourceFiles
    .map(normalizePath)
    .filter((file) => !shouldSkipCriticalCoverageScanFile(file))
    .filter(isHighStakesCoverageCandidate)
    .sort();
}

export function findCriticalCoverageCandidatesMissingEnrollment(
  candidateFiles,
  {
    criticalFiles = CRITICAL_FILES,
    waivers = CRITICAL_COVERAGE_WAIVERS,
    ownershipWaivers = CRITICAL_OWNERSHIP_WAIVERS,
  } = {},
) {
  const criticalSet = new Set(criticalFiles);
  const waiverSet = new Set([...Object.keys(waivers), ...Object.keys(ownershipWaivers)]);
  return candidateFiles.filter((file) => !criticalSet.has(file) && !waiverSet.has(file));
}

/** @param {string[]} candidateFiles @param {Record<string, unknown>} [waivers] */
export function findStaleCriticalCoverageWaivers(candidateFiles, waivers = CRITICAL_COVERAGE_WAIVERS) {
  const candidateSet = new Set(candidateFiles);
  return Object.keys(waivers).filter((file) => !candidateSet.has(file));
}

/**
 * @param {Record<string, { reviewAfter?: unknown, reason?: unknown, owner?: unknown, ownerTest?: unknown }>} waivers
 * @param {{ candidateFiles?: string[], criticalFiles?: string[], ownership?: ReadonlyMap<string, readonly string[]> }} [options]
 */
export function validateCriticalCoverageWaiverMetadata(
  waivers,
  {
    candidateFiles,
    criticalFiles = CRITICAL_FILES,
    ownership = CRITICAL_OWNERSHIP,
  } = {},
) {
  const errors = [];
  const candidateSet = candidateFiles ? new Set(candidateFiles) : null;
  const criticalSet = new Set(criticalFiles);

  for (const [file, waiver] of Object.entries(waivers)) {
    if (candidateSet && !candidateSet.has(file)) continue;
    if (criticalSet.has(file)) {
      errors.push(`${file}: already enrolled in critical coverage; remove waiver`);
    }
    if (!waiver || typeof waiver !== "object" || !isValidIsoDateOnly(waiver.reviewAfter)) {
      errors.push(`${file}: missing or invalid waiver reviewAfter`);
    }
    if (!waiver || typeof waiver !== "object" || typeof waiver.reason !== "string" || waiver.reason.trim() === "") {
      errors.push(`${file}: missing coverage waiver reason`);
    }
    if (!waiver || typeof waiver !== "object" || typeof waiver.owner !== "string" || !criticalSet.has(waiver.owner)) {
      errors.push(`${file}: coverage waiver owner is not an enrolled implementation`);
    } else if (typeof waiver.ownerTest !== "string" || !(ownership.get(waiver.owner) ?? []).includes(waiver.ownerTest)) {
      errors.push(`${file}: coverage waiver ownerTest does not import its implementation owner`);
    }
  }

  return errors;
}

/**
 * @param {Record<string, { reviewAfter?: unknown, reason?: unknown }>} waivers
 * @param {{ candidateFiles?: string[], criticalFiles?: string[] }} [options]
 */
export function validateCriticalOwnershipWaiverMetadata(
  waivers,
  {
    candidateFiles,
    criticalFiles = CRITICAL_FILES,
  } = {},
) {
  const errors = [];
  const candidateSet = candidateFiles ? new Set(candidateFiles) : null;
  const criticalSet = new Set(criticalFiles);

  for (const [file, waiver] of Object.entries(waivers)) {
    if (candidateSet && !candidateSet.has(file)) continue;
    if (criticalSet.has(file)) {
      errors.push(`${file}: already enrolled in critical coverage; remove ownership waiver`);
    }
    if (!waiver || typeof waiver !== "object" || !isValidIsoDateOnly(waiver.reviewAfter)) {
      errors.push(`${file}: missing or invalid ownership waiver reviewAfter`);
    }
    if (!waiver || typeof waiver !== "object" || typeof waiver.reason !== "string" || waiver.reason.trim() === "") {
      errors.push(`${file}: missing ownership waiver reason`);
    }
  }

  return errors;
}

/**
 * @param {Record<string, { reviewAfter?: unknown }>} waivers
 * @param {{ today?: Date, lookaheadDays?: number, candidateFiles?: string[], alwaysInclude?: Readonly<Record<string, { reviewAfter?: unknown }>> }} [options]
 */
export function collectCriticalCoverageWaiverReviewQueue(
  waivers,
  {
    today = new Date(),
    lookaheadDays = 14,
    candidateFiles,
    alwaysInclude = {},
  } = {},
) {
  const candidateSet = candidateFiles ? new Set(candidateFiles) : null;
  const todayString = toUtcDateOnly(today);
  const lookahead = new Date(`${todayString}T00:00:00.000Z`);
  lookahead.setUTCDate(lookahead.getUTCDate() + lookaheadDays);
  const lookaheadString = toUtcDateOnly(lookahead);
  const due = [];
  const upcoming = [];

  const rows = [
    ...Object.entries(waivers).map(([file, review]) => ({ file, review, requireCandidate: true })),
    ...Object.entries(alwaysInclude).map(([file, review]) => ({ file, review, requireCandidate: false })),
  ];
  for (const { file, review, requireCandidate } of rows) {
    if (requireCandidate && candidateSet && !candidateSet.has(file)) continue;
    const reviewAfter = review?.reviewAfter;
    if (!isValidIsoDateOnly(reviewAfter)) continue;
    const row = { file, reviewAfter };
    if (reviewAfter <= todayString) {
      due.push(row);
    } else if (reviewAfter <= lookaheadString) {
      upcoming.push(row);
    }
  }

  const sortByReviewDate = (left, right) =>
    left.reviewAfter.localeCompare(right.reviewAfter) || left.file.localeCompare(right.file);

  return {
    due: due.sort(sortByReviewDate),
    upcoming: upcoming.sort(sortByReviewDate),
  };
}

function collectCriticalCoverageSourceFiles(cwd) {
  return HIGH_STAKES_COVERAGE_SCAN_ROOTS.flatMap((root) =>
    collectSourceFilesUnderRoot(root, cwd, {
      extensions: HIGH_STAKES_COVERAGE_SCAN_EXTENSIONS,
      excludedDirs: HIGH_STAKES_COVERAGE_SCAN_EXCLUDED_DIRS,
      skipDotEntries: true,
    }),
  )
    .map((absPath) => normalizePath(relative(cwd, absPath)))
    .filter((relPath) => !shouldSkipCriticalCoverageScanFile(relPath))
    .sort();
}

function shouldSkipCriticalCoverageScanFile(relPath) {
  return (
    relPath.endsWith(".d.ts") ||
    relPath.includes("/__tests__/") ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(relPath) ||
    relPath.endsWith("/types.ts") ||
    relPath.endsWith("-types.ts")
  );
}

function matchesBroadHighStakesRule(file) {
  return (
    HIGH_STAKES_COVERAGE_CANDIDATE_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    HIGH_STAKES_COVERAGE_CANDIDATE_PATTERNS.some((pattern) => pattern.test(file))
  );
}

function isHighStakesCoverageCandidate(file) {
  return !Object.hasOwn(CRITICAL_COVERAGE_NON_CRITICAL_EXCLUSIONS, file) && (
    Object.hasOwn(CRITICAL_COVERAGE_LINE_FLOORS, file) ||
    HIGH_STAKES_COVERAGE_CANDIDATE_FILES.has(file) ||
    matchesBroadHighStakesRule(file)
  );
}

function toUtcDateOnly(date) {
  return date.toISOString().slice(0, 10);
}
