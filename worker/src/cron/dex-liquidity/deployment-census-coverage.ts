import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import type { ExitRouteObservationCoverage } from "@shared/types/exit-route";
import type { LiquidityScoreUnavailableReason } from "@shared/types/dex-liquidity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { DEX_ROUTE_CAPABILITY_MATRIX_VERSION } from "@shared/lib/p4-exit-route-capability-policy";
import {
  getDexDiscoveryProviders,
  isCensusProviderSetSupersededByRegistry,
} from "@shared/lib/dex-deployment-coverage";
import {
  parseProviderSet,
  resolveDexDeploymentAttemptFence,
  resolveDexDeploymentCensusMaxAgeSec,
  type DexDeploymentCensusRow,
} from "../../lib/dex-deployment-census-coverage";
import {
  classifyStoredDexCensusState,
  isStoredDexCensusEvidenceStale,
} from "../../lib/dex-census-state-machine";

export {
  DEX_DEPLOYMENT_CENSUS_MAX_AGE_SEC,
  parseProviderSet,
  resolveDexDeploymentAttemptFence,
  type DexDeploymentCensusRow,
} from "../../lib/dex-deployment-census-coverage";

export type DexPlaceholderCoverageState =
  | "complete-empty"
  | "pools-lost-before-scoring"
  | "provider-outage"
  | "unsupported-method"
  | "discovery-deferral"
  | "validation-failure";

export interface DexPlaceholderCoverageClassification {
  state: DexPlaceholderCoverageState;
  coverage: ExitRouteObservationCoverage;
  census: {
    censusReadCompletedAtSec: number;
    expectedDeploymentCount: number;
    reviewedDeploymentCount: number;
    verifiedNoPoolsCount: number;
    observedPoolsCount: number;
    providerInaccessibleCount: number;
    missingOutcomeCount: number;
    staleOutcomeCount: number;
    supersededOutcomeCount: number;
    invalidOutcomeCount: number;
    unsupportedChainDeploymentCount: number;
    unsupportedChains: string[];
    oldestObservedAtSec: number | null;
    newestObservedAtSec: number | null;
    maxAgeSec: number;
    reasonCounts: Record<string, number>;
  };
}

function deploymentKey(chain: string, address: string): string {
  return canonicalExitRouteAssetKey(chain, address);
}

function increment(
  counts: Record<string, number>,
  reason: string,
  amount = 1,
): void {
  if (amount <= 0) return;
  counts[reason] = (counts[reason] ?? 0) + amount;
}

function buildCoverage(
  status: ExitRouteObservationCoverage["status"],
  reasonCounts: Record<string, number>,
): ExitRouteObservationCoverage {
  return {
    status,
    capabilityMatrixVersion: DEX_ROUTE_CAPABILITY_MATRIX_VERSION,
    retainedPoolCount: 0,
    observationCount: 0,
    scoreEligibleObservationCount: 0,
    scoreEligiblePoolCount: 0,
    scoreEligibleCapabilityPoolCount: 0,
    unsupportedPoolCount: 0,
    evidenceCounts: {},
    unsupportedReasons: reasonCounts,
  };
}

/**
 * Classify a zero-scoring-pool publication row against the exact active
 * deployment census. Only a complete, fresh, all-successful reviewed scope can
 * become known-empty. Every other shape remains explicit unknown evidence.
 * Freshness uses this coin's own bound (`resolveDexDeploymentCensusMaxAgeSec`),
 * which is the global bound for every footprint the crawl finishes in one run.
 *
 * The census reports per chain (owner ruling R1-D, 2026-07-29). A deployment on
 * a chain with no registered discovery provider is a standing scope limit, not a
 * failed observation, so it is carried as an explicit unsupported remainder
 * instead of poisoning the provider-supported chains of the same asset. An asset
 * whose whole footprint is unsupported stays unknown exactly as before.
 */
export function classifyDexPlaceholderCoverage(params: {
  deployments: readonly ContractDeployment[];
  outcomeRows: readonly DexDeploymentCensusRow[];
  /** The census snapshot's read-completed clock, not the quote stage clock. */
  nowSec: number;
  censusAvailable?: boolean;
}): DexPlaceholderCoverageClassification {
  const reasonCounts: Record<string, number> = {};
  // Freshness is per coin: a windowed footprint cannot refresh every row inside
  // the global bound, so it is judged against its own sweep period.
  const maxAgeSec = resolveDexDeploymentCensusMaxAgeSec(params.deployments);
  const unsupportedChainByKey = new Map<string, string>();
  const expectedKeys = new Set<string>();
  for (const deployment of params.deployments) {
    const key = deploymentKey(deployment.chain, deployment.address);
    if (getDexDiscoveryProviders(deployment.chain, deployment.address).length === 0) {
      unsupportedChainByKey.set(key, deployment.chain);
    } else {
      expectedKeys.add(key);
    }
  }
  const unsupportedChains = [...new Set(unsupportedChainByKey.values())].sort();
  const rowsByKey = new Map<string, DexDeploymentCensusRow[]>();
  for (const row of params.outcomeRows) {
    const key = deploymentKey(row.chain, row.contract_address);
    if (!expectedKeys.has(key)) continue;
    const rows = rowsByKey.get(key) ?? [];
    rows.push(row);
    rowsByKey.set(key, rows);
  }

  let verifiedNoPoolsCount = 0;
  let observedPoolsCount = 0;
  let providerInaccessibleCount = unsupportedChainByKey.size;
  let unsupportedMethodOutcomeCount = 0;
  let missingOutcomeCount = 0;
  let staleOutcomeCount = 0;
  let supersededOutcomeCount = 0;
  let invalidOutcomeCount = 0;
  let oldestObservedAtSec: number | null = null;
  let newestObservedAtSec: number | null = null;

  // The unsupported remainder is a registry fact, so it is reported whether or
  // not the census table could be read.
  increment(
    reasonCounts,
    "deploymentCensusUnsupportedMethod",
    unsupportedChainByKey.size,
  );

  if (params.censusAvailable === false) {
    missingOutcomeCount = expectedKeys.size;
    increment(reasonCounts, "deploymentCensusUnavailable");
  } else if (expectedKeys.size === 0) {
    if (unsupportedChainByKey.size === 0) {
      increment(reasonCounts, "deploymentCensusNoReviewedScope");
    }
  } else {
    for (const key of expectedKeys) {
      const rows = rowsByKey.get(key) ?? [];
      if (rows.length === 0) {
        missingOutcomeCount++;
        continue;
      }
      if (rows.length !== 1) {
        invalidOutcomeCount += rows.length;
        continue;
      }
      const row = rows[0]!;
      if (
        !Number.isInteger(row.observed_at) ||
        row.observed_at <= 0 ||
        !Number.isInteger(row.observed_pool_count) ||
        row.observed_pool_count < 0
      ) {
        invalidOutcomeCount++;
        continue;
      }
      oldestObservedAtSec =
        oldestObservedAtSec === null
          ? row.observed_at
          : Math.min(oldestObservedAtSec, row.observed_at);
      newestObservedAtSec =
        newestObservedAtSec === null
          ? row.observed_at
          : Math.max(newestObservedAtSec, row.observed_at);
      const isStale = isStoredDexCensusEvidenceStale({
        observedAt: row.observed_at,
        nowSec: params.nowSec,
        maxAgeSec,
      });
      if (isStale) staleOutcomeCount++;
      const providerSet = parseProviderSet(row.provider_set_json);
      if (providerSet === null) {
        invalidOutcomeCount++;
        continue;
      }
      const providerCount = providerSet.length;
      const providerSetSuperseded = isCensusProviderSetSupersededByRegistry(
        row.chain,
        row.contract_address,
        providerSet,
      );
      const censusState = classifyStoredDexCensusState({
        outcome: row.outcome,
        reason: row.reason,
        observedPoolCount: row.observed_pool_count,
        observedAt: row.observed_at,
        discoveryLastCrawlAt: resolveDexDeploymentAttemptFence(row),
        providerCount,
        nowSec: params.nowSec,
        maxAgeSec,
        providerSetSuperseded,
      });
      switch (censusState.disposition) {
        case "verified-no-pools":
          verifiedNoPoolsCount++;
          break;
        case "observed-pools":
          observedPoolsCount++;
          break;
        case "superseded":
          // A later attempt fence or a provider-registry change outranks this
          // row. Discovery fences before network work and updates its backoff
          // counters only after a completed crawl, so an in-flight, aborted or
          // discarded attempt must not leave the older empty result current.
          supersededOutcomeCount++;
          break;
        case "unsupported-scope":
          providerInaccessibleCount++;
          unsupportedMethodOutcomeCount++;
          increment(reasonCounts, "deploymentCensusUnsupportedMethod");
          break;
        case "bounded-pending":
          // Transport/budget misses stay a discovery deferral. Treating them as
          // a provider outage published "a data feed failed" for healthy
          // GeckoTerminal/DexScreener chains the crawl simply did not finish.
          missingOutcomeCount++;
          break;
        case "provider-outage":
          providerInaccessibleCount++;
          // A successful supplemental empty response is a reader-scope limit,
          // not evidence that the provider failed. It still cannot prove absence.
          increment(
            reasonCounts,
            censusState.attemptResult === "provider_non_exhaustive"
              ? "deploymentCensusNonExhaustiveProvider"
              : "deploymentCensusProviderOutage",
          );
          break;
        case "invalid":
          invalidOutcomeCount++;
          break;
      }
    }
  }

  increment(reasonCounts, "deploymentCensusMissingOutcome", missingOutcomeCount);
  increment(reasonCounts, "deploymentCensusStaleOutcome", staleOutcomeCount);
  increment(
    reasonCounts,
    "deploymentCensusSupersededOutcome",
    supersededOutcomeCount,
  );
  increment(reasonCounts, "deploymentCensusInvalidOutcome", invalidOutcomeCount);
  increment(
    reasonCounts,
    "deploymentCensusObservedPoolsWithoutScoredPool",
    observedPoolsCount,
  );

  const reviewedDeploymentCount =
    verifiedNoPoolsCount + observedPoolsCount + providerInaccessibleCount;
  let state: DexPlaceholderCoverageState;
  if (observedPoolsCount > 0) {
    state = "pools-lost-before-scoring";
  } else if (invalidOutcomeCount > 0) {
    state = "validation-failure";
  } else if (supersededOutcomeCount > 0) {
    state = "discovery-deferral";
  } else if (reasonCounts.deploymentCensusProviderOutage) {
    state = "provider-outage";
  } else if (unsupportedMethodOutcomeCount > 0) {
    // A provider-supported chain whose census row reports no provider is a
    // reviewable-scope defect, so it still poisons the asset.
    state = "unsupported-method";
  } else if (
    params.censusAvailable === false ||
    missingOutcomeCount > 0 ||
    staleOutcomeCount > 0 ||
    reasonCounts.deploymentCensusNonExhaustiveProvider
  ) {
    state = "discovery-deferral";
  } else if (expectedKeys.size === 0) {
    // Nothing reviewable: either an unsupported-only footprint or no registered
    // deployment at all.
    state = "unsupported-method";
  } else {
    // Every reviewable deployment is a fresh verified-empty result. Any
    // unsupported-chain remainder stays reported in `unsupportedReasons` and the
    // census counters instead of demoting the reviewed scope (R1-D).
    state = "complete-empty";
  }

  return {
    state,
    coverage: buildCoverage(
      state === "complete-empty" ? "populated" : "unknown",
      reasonCounts,
    ),
    census: {
      censusReadCompletedAtSec: params.nowSec,
      expectedDeploymentCount: expectedKeys.size + unsupportedChainByKey.size,
      reviewedDeploymentCount,
      verifiedNoPoolsCount,
      observedPoolsCount,
      providerInaccessibleCount,
      missingOutcomeCount,
      staleOutcomeCount,
      supersededOutcomeCount,
      invalidOutcomeCount,
      unsupportedChainDeploymentCount: unsupportedChainByKey.size,
      unsupportedChains,
      oldestObservedAtSec,
      newestObservedAtSec,
      maxAgeSec,
      reasonCounts,
    },
  };
}

export interface DexDeploymentCensusDetailParams {
  classification: DexPlaceholderCoverageClassification;
  generationId: string;
  publishedAtSec: number;
  /** When carrying a prior fresh complete-empty census on read error, emit verbatim without rewriting clocks (R6). */
  preservedCensusDetail?: Record<string, unknown>;
}

/** The published census block, shared by placeholder and zero-pool scored rows. */
export function buildDexDeploymentCensusDetail(
  params: DexDeploymentCensusDetailParams,
): Record<string, unknown> {
  if (params.preservedCensusDetail !== undefined) {
    return params.preservedCensusDetail;
  }
  return {
    schemaVersion: 1,
    state: params.classification.state,
    generationId: params.generationId,
    publishedAtSec: params.publishedAtSec,
    quoteSourceAtSec: params.publishedAtSec,
    ...params.classification.census,
  };
}

export function buildDexPlaceholderScoreDetailsJson(
  params: DexDeploymentCensusDetailParams,
): string {
  return JSON.stringify({
    // A placeholder retains no pool, so its LiquidityScore is NR for that reason.
    liquidityScoreUnavailableReason: "no-retained-pools" satisfies LiquidityScoreUnavailableReason,
    exitRouteObservations: [],
    exitRouteObservationCoverage: params.classification.coverage,
    dexDeploymentCensus: buildDexDeploymentCensusDetail(params),
  });
}
