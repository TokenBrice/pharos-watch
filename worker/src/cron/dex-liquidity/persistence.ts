import { logWorkerEventArgs } from "../../lib/structured-log";
import {
  WORKER_ACTIVE_IDS,
  WORKER_ACTIVE_STABLECOINS,
  WORKER_TRACKED_IDS,
  WORKER_TRACKED_META_BY_ID,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import { LIQUIDITY_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/constants";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import {
  ExitRouteObservationCoverageSchema,
  ExitRouteObservationSchema,
  type ExitRouteObservation,
  type ExitRouteObservationCoverage,
} from "@shared/types/exit-route";
import {
  type DexVolumeAvailability,
  type DexVolumeAvailabilityRecord,
} from "@shared/types/dex-liquidity";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { batchExecute, executeAtomicBatch, prepareMultiRowInsertStatements } from "../../lib/db";
import { buildFreshnessSentinelEntry } from "../../lib/db-cache";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { POOL_CHALLENGE_MIN_TVL } from "../../lib/price-depeg-voting-policy";
import { logWorkerEvent } from "../../lib/structured-log";
import { tryParseJson } from "../../lib/json-parse";
import { createDexGenerationStore } from "./generation-store";
import { createDexRouteObservationPacking, publishedDexRouteCounts } from "./dex-route-observation-selection";
import type { CurveIdentityAttachment, LiquidityMetrics, FullScoreResult, GlobalAgg } from "./types";
import { summarizeRetainedPoolVolume, type CurveNavQuoteRejectionRecord } from "./scoring-helpers";
import { normalizeProtocol } from "./pool-helpers";
import { resolveChainId } from "@shared/types/chain-identity";
import { getReferenceMarket, getReferenceMarketClosureStart } from "@shared/lib/reference-market-hours";
import { getDexMeasuredExecutionFreshnessMaxSec } from "@shared/types/measured-execution";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import {
  DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE, DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE, getCurveFiatMarketAssetId,
} from "../measured-execution/valuation-admission";
import { isOperationalDexMeasuredFailure } from "../measured-execution/evidence-reader";
import { buildStoredChallengerPoolsJson, evaluateDexPriceChallengerPoolAdmission } from "./challenger-publish";
import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/dex-volume-availability";
import { toErrorMessage } from "@shared/lib/error-utils";
import {
  buildDexDeploymentCensusDetail,
  buildDexPlaceholderScoreDetailsJson,
  classifyDexPlaceholderCoverage,
  DEX_DEPLOYMENT_CENSUS_MAX_AGE_SEC,
  type DexDeploymentCensusDetailParams,
  type DexDeploymentCensusRow,
} from "./deployment-census-coverage";
import { addDexRouteTurnover, buildDexRouteTurnover, incrementReason, type DexRouteRemovalEvidence, type ExitRouteContinuity, type ExitRouteSelection } from "./route-telemetry";

const DEX_AGGREGATE_PRESERVE_IDS = new Set(["__global__"]);
/** Retain one complete scoring window plus one missed half-hour producer cycle. */
const DEX_LIQUIDITY_GENERATION_RETENTION_SEC = 3 * 60 * 60;
/** Bound each prune pass so a retention shortening drains gradually instead of one oversized D1 delete in the cron tail. */
const DEX_LIQUIDITY_PRUNE_MAX_GENERATIONS_PER_RUN = 16;
const DEX_LIQUIDITY_HISTORY_RETENTION_SEC = 365 * DAY_SECONDS;
const DEX_ROUTE_SET_HOLD_MAX_AGE_SEC = 60 * 60;
const DEX_ROUTE_SET_HOLD_MIN_PRIOR_CAPACITY_USD = 100_000;
const DEX_ROUTE_SET_HOLD_MAX_CAPACITY_RATIO = 0.5;
const DEX_ROUTE_ADMISSION_POLICY_VERSION = 1;
/** Bound in-memory row payloads while amortizing D1 statements and round trips. */
export const DEX_LIQUIDITY_PERSISTENCE_BATCH_SIZE = 15;
const DEX_LIQUIDITY_HISTORY_INSERT_SQL = `INSERT INTO dex_liquidity_history
  (stablecoin_id, total_tvl_usd, total_volume_24h_usd, liquidity_score, snapshot_date,
   coverage_class, coverage_confidence, source_mix_json, methodology_version,
   exit_route_summary_json, volume_availability_json)`;

export function buildStoredTopPoolsJson(
  stablecoinId: string,
  topPools: LiquidityMetrics["topPools"],
  nowSec = Math.floor(Date.now() / 1000),
  curveNavRejections?: readonly CurveNavQuoteRejectionRecord[],
  retainedPools: LiquidityMetrics["topPools"] = topPools,
): string {
  const evaluationPools = retainedPools === topPools
    ? topPools
    : [...new Set([...retainedPools, ...topPools])];
  const { rowsByPool } = evaluateDexPriceChallengerPoolAdmission(
    stablecoinId,
    evaluationPools,
    POOL_CHALLENGE_MIN_TVL,
    nowSec,
    curveNavRejections,
  );
  return JSON.stringify(topPools.map((entry) => {
    const {
      volumeReading: _volumeReading,
      verifiedMeasuredPhysicalPoolId: _verifiedMeasuredPhysicalPoolId,
      price,
      ...pool
    } = entry;
    const challenger = rowsByPool.get(entry) ?? null;
    if (entry.curveNavSpotQuote !== undefined && !challenger) {
      // Never store a Curve NAV displayPrice when full-set challenger admission rejected the quote.
      return { ...pool };
    }
    if (challenger && !challenger.upstreamKeys && !challenger.curveNavSpotQuote && challenger.tvlUsd === pool.tvlUsd) {
      return { ...pool, price };
    }
    // Main weights the top-pool price by total inventory, regardless of its receipt.
    return {
      ...pool,
      displayPrice: price,
      ...(challenger && {
        challengerTvlUsd: challenger.tvlUsd,
        upstreamKeys: challenger.upstreamKeys,
        pricePoolKeys: challenger.pricePoolKeys,
        ...(challenger.curveNavSpotQuote
          ? {
              quotePublishedAtSec: challenger.quotePublishedAtSec,
              quoteExpiresAtSec: challenger.quoteExpiresAtSec,
            }
          : {}),
      }),
    };
  }));
}

const DEX_LIQUIDITY_ROW_COLUMNS = [
  "stablecoin_id",
  "symbol",
  "total_tvl_usd",
  "total_volume_24h_usd",
  "total_volume_7d_usd",
  "total_volume_7d_measured",
  "volume_availability_json",
  "pool_count",
  "pair_count",
  "chain_count",
  "protocol_tvl_json",
  "chain_tvl_json",
  "top_pools_json",
  "challenger_pools_json",
  "liquidity_score",
  "concentration_hhi",
  "avg_pool_stress",
  "weighted_balance_ratio",
  "organic_fraction",
  "effective_tvl_usd",
  "durability_score",
  "score_components_json",
  "locked_liquidity_pct",
  "coverage_class",
  "coverage_confidence",
  "source_mix_json",
  "balance_measured_tvl_usd",
  "organic_measured_tvl_usd",
  "methodology_version",
  "depth_stability",
  "updated_at",
] as const;

const DEX_LIQUIDITY_ROW_COLUMN_SQL = DEX_LIQUIDITY_ROW_COLUMNS.join(", ");
const DEX_LIQUIDITY_PUBLISH_CURRENT_SET_SQL = DEX_LIQUIDITY_ROW_COLUMNS.filter((column) => column !== "stablecoin_id")
  .map((column) => `${column} = excluded.${column}`)
  .join(",\n  ");

/**
 * DEC-19 storage projection for a legacy NOT NULL volume column: the complete
 * measured sum, else the labelled in-budget partial gross, else 0. Readers
 * publish the column as measured only when `volume_availability_json` records
 * that window as `complete` (shared/lib/dex-volume-availability.ts).
 */
function storedDexVolumeUsd(measuredUsd: number | null, availability: DexVolumeAvailability | undefined): number {
  return measuredUsd ?? availability?.partialGrossUsd ?? 0;
}

/** `total_volume_24h_usd`, `total_volume_7d_usd`, `total_volume_7d_measured`, `volume_availability_json`. */
function buildStoredDexVolumeColumns(
  measured24hUsd: number | null,
  measured7dUsd: number | null,
  record: DexVolumeAvailabilityRecord,
): [number, number, 0 | 1, string] {
  return [
    storedDexVolumeUsd(measured24hUsd, record["24h"]),
    storedDexVolumeUsd(measured7dUsd, record["7d"]),
    record["7d"]?.completeness === "complete" ? 1 : 0,
    JSON.stringify(record),
  ];
}

/**
 * A rated score or an NR composite (DEC-19) with observed coverage counts as
 * observed. A scored result that retained no pools is still unobserved, just
 * like a placeholder; score-map membership alone is not evidence.
 */
function hasObservedDexEvidence(liquidityScore: number | null, coverageClass: string | null): boolean {
  return liquidityScore != null || (coverageClass != null && coverageClass !== "unobserved");
}

const DEX_LIQUIDITY_CURRENT_PUBLISHED_FILTER =
  "(publication_generation_id IS NULL OR publication_generation_id IN (SELECT generation_id FROM dex_liquidity_publication_generations WHERE state = 'published'))";

const dexLiquidityGenerationStore = createDexGenerationStore({
  manifestTable: "dex_liquidity_publication_generations",
  childTable: "dex_liquidity_run_rows",
  columns: { generationId: "generation_id", state: "state", createdAt: "started_at", failureReason: "failure_reason", failedAt: "failed_at" },
  terminalStates: ["staged", "published", "failed"],
  failureState: "failed",
  failureReasonMaxLength: 240,
  failureTransitionWhere: ({ state }) => `${state} != 'published'`,
  retentionSeconds: DEX_LIQUIDITY_GENERATION_RETENTION_SEC,
  maxGenerationsPerRun: DEX_LIQUIDITY_PRUNE_MAX_GENERATIONS_PER_RUN,
  resultKeys: { child: "deletedRunRows", manifest: "deletedGenerationRows" },
  prune: {
    childExtraWhere: `AND EXISTS (
      SELECT 1 FROM dex_liquidity_run_rows candidate_row
       WHERE candidate_row.generation_id = dex_liquidity_publication_generations.generation_id
    )
    AND generation_id NOT IN (
      SELECT publication_generation_id
        FROM dex_liquidity
       WHERE stablecoin_id = '__global__'
         AND publication_state = 'published'
         AND publication_generation_id IS NOT NULL
    )`,
    manifestExtraWhere: (alias) => `AND ${alias}.generation_id NOT IN (
      SELECT publication_generation_id
        FROM dex_liquidity
       WHERE publication_generation_id IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM dex_liquidity_run_rows r
       WHERE r.generation_id = ${alias}.generation_id
    )`,
    childOrderBy: "started_at ASC",
    manifestOrderBy: "candidate.started_at ASC, candidate.generation_id ASC",
    oldestRequiresChildRows: true,
  },
});

type ActiveStablecoinMeta = (typeof WORKER_ACTIVE_STABLECOINS)[number];

type P4aFullScoreResult = FullScoreResult & {
  exitRouteObservations?: ExitRouteObservation[];
  exitRouteObservationCoverage?: ExitRouteObservationCoverage;
};

interface CurrentDexRouteSetRow {
  stablecoin_id: string;
  score_components_json: string | null;
}

interface HeldDexRouteSet {
  observations: ExitRouteObservation[];
  coverage: ExitRouteObservationCoverage;
  previousBestCapacityUsd: number;
  candidateBestCapacityUsd: number;
}

interface DexRouteClosureValuation {
  stablecoinId: string;
  rejectedAssetIds: ReadonlySet<string>;
  poolReasons?: ReadonlyMap<string, string>;
  omittedRouteIds?: ReadonlySet<string>;
  /** DEC-20261225-4 D18 (I2): run-level upstream read failures/degradations permitting the 1h route-set hold. */
  upstreamReadFailures?: readonly string[];
}

function affectedClosureStarts(route: ExitRouteObservation, valuation: DexRouteClosureValuation, nowSec: number, poolReason?: string): number[] {
  return [valuation.stablecoinId, ...(route.output.trackedAssetIds ?? [])]
    .filter((id) => poolReason === DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE || valuation.rejectedAssetIds.has(id))
    .map((id) => getReferenceMarketClosureStart(getReferenceMarket(WORKER_TRACKED_META_BY_ID.get(id)?.flags.pegCurrency), nowSec))
    .filter((clock): clock is number => clock !== null);
}

const UPSTREAM_FAILURE_ROUTE_SCOPE: Readonly<Record<string, { protocols: readonly string[]; fixedChain?: string }>> = {
  "curve-api": { protocols: ["curve"] },
  "curve-liquidity-api": { protocols: ["curve"] },
  "defillama-curve-identities": { protocols: ["curve"] },
  "fluid-dex-api": { protocols: ["fluid"] },
  "pancakeswap-api": { protocols: ["pancakeswap"] },
  "meteora-api": { protocols: ["meteora"], fixedChain: "solana" },
  "raydium-api": { protocols: ["raydium"], fixedChain: "solana" },
  "orca-api": { protocols: ["orca"], fixedChain: "solana" },
  "aerodrome-slipstream-api": { protocols: ["aerodrome"], fixedChain: "base" },
  "aero-slipstream-api": { protocols: ["aero", "aerodrome", "velodrome"] },
  "aero-basic-api": { protocols: ["aero", "aerodrome", "velodrome"] },
  "uniswap-v3-bsc-shadow": { protocols: ["uniswap-v3"], fixedChain: "bsc" },
  "univ3-subgraph": { protocols: ["uniswap-v3"] },
  "uniswap-v4-subgraph": { protocols: ["uniswap-v4"] },
};

function normalizeRouteChain(chain: string): string {
  return (resolveChainId(chain) ?? chain).toLowerCase();
}

function upstreamReadFailureMatchesRoute(failure: string, route: ExitRouteObservation): boolean {
  if (route.scope.kind !== "chain-contract") return false;
  const routeProtocol = normalizeProtocol(route.scope.protocol);
  if (failure.startsWith("defillama-pool-identities:")) {
    const project = failure.slice("defillama-pool-identities:".length);
    return project.length > 0 && normalizeProtocol(project) === routeProtocol;
  }
  const sep = failure.indexOf(":");
  const sourceKey = (sep === -1 ? failure : failure.slice(0, sep)).toLowerCase();
  const failureChain = sep === -1 ? null : failure.slice(sep + 1).toLowerCase();
  const scope = UPSTREAM_FAILURE_ROUTE_SCOPE[sourceKey];
  if (!scope || !scope.protocols.includes(routeProtocol)) return false;
  const routeChain = normalizeRouteChain(route.scope.chain);
  if (scope.fixedChain !== undefined && scope.fixedChain !== routeChain) return false;
  if (failureChain !== null && normalizeRouteChain(failureChain) !== routeChain) return false;
  return true;
}

function stressCapacityUsd(observation: ExitRouteObservation): number {
  return observation.capacityCurve?.find(
    (point) =>
      point.requestedNotionalUsd === 25_000_000 &&
      point.maxCostBps === 200,
  )?.executableUsd ?? 0;
}

function parseCurrentDexRouteSet(raw: string | null): {
  observations: ExitRouteObservation[];
  coverage: ExitRouteObservationCoverage;
  currentAdmissionPolicy: boolean;
} | null {
  if (raw === null) return null;
  const parsed = tryParseJson(raw, "dex liquidity previous route set");
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const parsedRouteSet = parsed as {
    exitRouteObservations?: unknown;
    exitRouteObservationCoverage?: unknown;
    exitRouteAdmissionPolicyVersion?: unknown;
  };
  if (parsedRouteSet.exitRouteAdmissionPolicyVersion !== undefined &&
    parsedRouteSet.exitRouteAdmissionPolicyVersion !== DEX_ROUTE_ADMISSION_POLICY_VERSION) return null;
  const observations = ExitRouteObservationSchema.array().safeParse(
    parsedRouteSet.exitRouteObservations,
  );
  const coverage = ExitRouteObservationCoverageSchema.safeParse(
    parsedRouteSet.exitRouteObservationCoverage,
  );
  return observations.success && coverage.success
    ? {
        observations: observations.data,
        coverage: coverage.data,
        currentAdmissionPolicy: parsedRouteSet.exitRouteAdmissionPolicyVersion === DEX_ROUTE_ADMISSION_POLICY_VERSION,
      }
    : null;
}

interface PriorPopulatedEmptyCoverage {
  coverage: ExitRouteObservationCoverage;
  censusDetail: Record<string, unknown> | null;
  oldestObservedAtSec: number | null;
  publishedAtSec: number | null;
}

function parsePriorPopulatedEmptyCoverage(raw: string | null): PriorPopulatedEmptyCoverage | null {
  if (raw === null) return null;
  const parsed = tryParseJson(raw, "dex liquidity previous empty coverage");
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as {
    exitRouteObservationCoverage?: unknown;
    dexDeploymentCensus?: unknown;
  };
  const coverage = ExitRouteObservationCoverageSchema.safeParse(record.exitRouteObservationCoverage);
  if (
    !coverage.success ||
    coverage.data.status !== "populated" ||
    coverage.data.retainedPoolCount !== 0 ||
    coverage.data.unsupportedPoolCount !== 0
  ) {
    return null;
  }
  const rawCensus = record.dexDeploymentCensus;
  let censusDetail: Record<string, unknown> | null = null;
  let oldestObservedAtSec: number | null = null;
  let publishedAtSec: number | null = null;
  if (rawCensus !== null && typeof rawCensus === "object" && !Array.isArray(rawCensus)) {
    const censusObj = rawCensus as Record<string, unknown>;
    const rawOldest = censusObj.oldestObservedAtSec;
    const rawPublished = censusObj.publishedAtSec;
    if (typeof rawOldest === "number" && Number.isInteger(rawOldest) && rawOldest > 0) {
      oldestObservedAtSec = rawOldest;
    }
    if (typeof rawPublished === "number" && Number.isInteger(rawPublished) && rawPublished > 0) {
      publishedAtSec = rawPublished;
    }
    if (
      censusObj.state === "complete-empty" &&
      publishedAtSec !== null &&
      (rawOldest === null || oldestObservedAtSec !== null)
    ) {
      censusDetail = censusObj;
    }
  }
  return {
    coverage: coverage.data,
    censusDetail,
    oldestObservedAtSec,
    publishedAtSec,
  };
}

function resolveZeroPoolCensusDetail(params: {
  assetId: string;
  deployments: readonly ContractDeployment[];
  outcomeRows: readonly DexDeploymentCensusRow[];
  nowSec: number;
  censusReadCompletedAtSec: number;
  censusAvailable: boolean;
  previousRaw: string | null;
  generationId: string;
}): DexDeploymentCensusDetailParams {
  const classification = classifyDexPlaceholderCoverage({
    deployments: params.deployments,
    outcomeRows: params.outcomeRows,
    nowSec: params.censusReadCompletedAtSec,
    censusAvailable: params.censusAvailable,
  });
  const prior = parsePriorPopulatedEmptyCoverage(params.previousRaw);
  if (!params.censusAvailable && prior !== null && prior.censusDetail !== null) {
    const referenceAtSec = prior.oldestObservedAtSec ?? prior.publishedAtSec;
    if (
      referenceAtSec !== null &&
      referenceAtSec <= params.nowSec &&
      params.nowSec - referenceAtSec <= DEX_DEPLOYMENT_CENSUS_MAX_AGE_SEC
    ) {
      return {
        classification: {
          ...classification,
          state: "complete-empty",
          coverage: prior.coverage,
        },
        generationId: params.generationId,
        publishedAtSec: params.nowSec,
        preservedCensusDetail: prior.censusDetail,
      };
    }
  }
  if (prior !== null && classification.coverage.status === "unknown") {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dex_liquidity_empty_coverage_regression",
      job: "sync-dex-liquidity",
      message: "Previously populated empty DEX coverage regressed to unknown",
      metadata: {
        assetId: params.assetId,
        state: classification.state,
        reasonCounts: classification.coverage.unsupportedReasons,
        oldestObservedAtSec: classification.census.oldestObservedAtSec ?? prior.oldestObservedAtSec,
      },
    });
  }
  return {
    classification,
    generationId: params.generationId,
    publishedAtSec: params.nowSec,
  };
}

/** @internal Exported for focused route-churn containment tests. */
export function selectStillFreshDexRouteSetHold(
  candidate: FullScoreResult,
  previousRaw: string | null,
  nowSec: number,
  onDecision?: (reason: string) => void,
  valuation?: DexRouteClosureValuation,
): HeldDexRouteSet | null {
  const candidateP4 = candidate as P4aFullScoreResult;
  const candidateObservations = candidateP4.exitRouteObservations ?? [];
  const previous = parseCurrentDexRouteSet(previousRaw);
  if (previous === null) {
    onDecision?.(previousRaw === null ? "empty-previous" : "invalid-previous");
    return null;
  }
  if (previous.observations.length === 0) {
    onDecision?.("empty-previous");
    return null;
  }
  const candidateById = new Map(candidateObservations.map((route) => [route.routeId, route]));
  const candidateIds = new Set(candidateById.keys());
  const isRejectedFiatPool = (route: ExitRouteObservation) =>
    route.scope.kind === "chain-contract" &&
    valuation?.poolReasons?.get(canonicalExitRouteScopedKey(route.scope.chain, route.scope.contractOrPoolId)) ===
      DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE;
  const isCarryVetoedPoolReason = (reason: string | undefined): boolean =>
    reason === "token-reference-price-mismatch" ||
    (reason != null &&
      reason !== DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE &&
      reason !== DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE &&
      reason !== "target-missing" &&
      reason !== "quote-stale" &&
      !reason.startsWith("invalid-model:") &&
      !isOperationalDexMeasuredFailure(reason));
  const isCarryVetoedPool = (route: ExitRouteObservation) =>
    route.scope.kind === "chain-contract" &&
    isCarryVetoedPoolReason(
      valuation?.poolReasons?.get(canonicalExitRouteScopedKey(route.scope.chain, route.scope.contractOrPoolId)),
    );
  const cannotCarryFiatRoute = (route: ExitRouteObservation) => {
    if (route.scope.kind !== "chain-contract") return false;
    const { chain, contractOrPoolId: poolId } = route.scope;
    // Prior public observations have no valuation proof, including pools absent from this inventory.
    return isRejectedFiatPool(route) ||
      getCurveFiatMarketAssetId({ adapterProfileId: route.adapterProfileId ?? "", chain, poolId }) != null;
  };
  if (previous.observations.some((route) => route.scope.kind === "chain-contract" &&
    normalizeProtocol(route.scope.protocol) === "fluid" && !candidateIds.has(route.routeId))) {
    onDecision?.("fluid-route-no-longer-admitted");
    return null;
  }
  const previousBestCapacityUsd = Math.max(0, ...previous.observations.map(stressCapacityUsd));
  const candidateBestCapacityUsd = Math.max(0, ...candidateObservations.map(stressCapacityUsd));
  if (valuation && (valuation.rejectedAssetIds.size > 0 || valuation.poolReasons?.size)) {
    const { selected: observations, add } = createDexRouteObservationPacking();
    for (const route of candidateObservations) add(route, true);
    let hasClosureAffectedRoute = false;
    const budget = getDexMeasuredExecutionFreshnessMaxSec();
    for (const route of previous.observations) {
      if (route.evidenceKind !== "measured-executable-depth" || cannotCarryFiatRoute(route) || isCarryVetoedPool(route)) continue;
      const poolReason = route.scope.kind === "chain-contract" ? valuation.poolReasons?.get(
        canonicalExitRouteScopedKey(route.scope.chain, route.scope.contractOrPoolId),
      ) : undefined;
      const closures = affectedClosureStarts(route, valuation, nowSec, poolReason);
      if (closures.length === 0) continue;
      hasClosureAffectedRoute = true;
      if (candidateIds.has(route.routeId) || valuation.omittedRouteIds?.has(route.routeId)) continue;
      if (poolReason && poolReason !== DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE) continue;
      if (closures.some((start) => route.observedAt > start || start - route.observedAt > budget)) continue;
      const end = route.observationHistory?.observationWindowEndedAt;
      if (end !== undefined && (end > nowSec || nowSec - end > budget)) continue;
      add(route);
    }
    if (hasClosureAffectedRoute) {
      const currentCoverage = candidateP4.exitRouteObservationCoverage;
      if (observations.length === candidateObservations.length || !currentCoverage) {
        onDecision?.("no-closure-carry");
        return null;
      }
      const coverage: ExitRouteObservationCoverage = {
        ...currentCoverage, status: "populated", ...publishedDexRouteCounts(observations),
        // Only the current census establishes which of its physical pools supplied a quote.
        scoreEligiblePoolCount: currentCoverage.scoreEligiblePoolCount,
      };
      onDecision?.("held");
      return { observations, coverage, previousBestCapacityUsd, candidateBestCapacityUsd };
    }
  }
  const carriedNonFiat = previous.observations.filter((route) => !cannotCarryFiatRoute(route) && !isCarryVetoedPool(route));
  if (carriedNonFiat.length === 0) {
    const vetoed = previous.observations.find(isCarryVetoedPool);
    const vetoReason = vetoed?.scope.kind === "chain-contract"
      ? valuation?.poolReasons?.get(canonicalExitRouteScopedKey(vetoed.scope.chain, vetoed.scope.contractOrPoolId))
      : undefined;
    onDecision?.(vetoReason ?? DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE);
    return null;
  }
  if ((candidate.effectiveDepth?.unknownPoolCount ?? 0) > 0) {
    // The old coverage denominator cannot certify this generation's unresolved Fluid venues.
    onDecision?.("fluid-swap-state-unavailable");
    return null;
  }
  if (candidateObservations.length === 0) {
    onDecision?.("empty-candidate");
    return null;
  }
  if (!previous.currentAdmissionPolicy && previous.observations.some((route) =>
    route.evidenceKind === "reserve-based-amm-simulation" && route.scope.kind === "chain-contract" &&
    normalizeProtocol(route.scope.protocol) === "curve")) {
    onDecision?.("incompatible-curve-route-policy");
    return null;
  }
  if (!previous.currentAdmissionPolicy && previous.observations.some((route) => route.evidenceKind === "measured-executable-depth")) {
    onDecision?.("incompatible-measured-route-policy");
    return null;
  }
  // Decline the hold if it would drop a newly admitted Curve fiat route absent from previous;
  // appending one cannot prove prior denominator/packing invariants.
  const previousRouteIds = new Set(previous.observations.map((route) => route.routeId));
  if (candidateObservations.some((route) =>
    !previousRouteIds.has(route.routeId) && cannotCarryFiatRoute(route) && !isRejectedFiatPool(route)
  )) {
    onDecision?.("newly-admitted-fiat-route");
    return null;
  }
  // Never carry a prior Curve fiat or vetoed observation: replace same-ID routes in place or drop absent ones.
  const heldObservations = previous.observations.flatMap((route) => {
    if (isCarryVetoedPool(route)) {
      const current = candidateById.get(route.routeId);
      return current ? [current] : [];
    }
    if (!cannotCarryFiatRoute(route)) return [route];
    const current = candidateById.get(route.routeId);
    return current && !isRejectedFiatPool(route) ? [current] : [];
  });
  const routeSetChanged = carriedNonFiat.some((route) => !candidateIds.has(route.routeId));
  if (!routeSetChanged) {
    onDecision?.("ids-unchanged");
    return null;
  }

  const carriedBestCapacityUsd = Math.max(0, ...carriedNonFiat.map(stressCapacityUsd));
  // DEC-20261225-4 D18 (I5): enforce the 1-hour hold clock across every carried route, not only the best-capacity route.
  if (carriedNonFiat.some((observation) => observation.observedAt > nowSec)) {
    onDecision?.("prior-future");
    return null;
  }
  if (carriedNonFiat.some((observation) => nowSec - observation.observedAt > DEX_ROUTE_SET_HOLD_MAX_AGE_SEC)) {
    onDecision?.("prior-too-old");
    return null;
  }
  if (
    carriedBestCapacityUsd < DEX_ROUTE_SET_HOLD_MIN_PRIOR_CAPACITY_USD ||
    candidateBestCapacityUsd > carriedBestCapacityUsd * DEX_ROUTE_SET_HOLD_MAX_CAPACITY_RATIO
  ) {
    onDecision?.(carriedBestCapacityUsd < DEX_ROUTE_SET_HOLD_MIN_PRIOR_CAPACITY_USD ? "capacity-below-floor" : "not-collapsed");
    return null;
  }
  // DEC-20261225-4 D18 (I2): require explicit upstream read-failure evidence matching a missing/dropped
  // route's provider and chain (or pool reason) that explains the >=50% capacity collapse.
  const hasUpstreamReadFailure = carriedNonFiat.some((route) => {
    if (candidateIds.has(route.routeId) || route.scope.kind !== "chain-contract") return false;
    const priorCap = stressCapacityUsd(route);
    if (priorCap < DEX_ROUTE_SET_HOLD_MIN_PRIOR_CAPACITY_USD || candidateBestCapacityUsd > priorCap * DEX_ROUTE_SET_HOLD_MAX_CAPACITY_RATIO) {
      return false;
    }
    const reason = valuation?.poolReasons?.get(
      canonicalExitRouteScopedKey(route.scope.chain, route.scope.contractOrPoolId),
    );
    if (isOperationalDexMeasuredFailure(reason)) return true;
    return (valuation?.upstreamReadFailures ?? []).some((failure) => upstreamReadFailureMatchesRoute(failure, route));
  });
  if (!hasUpstreamReadFailure) {
    onDecision?.("no-read-failure-evidence");
    return null;
  }
  const heldSetModified = heldObservations.length !== previous.observations.length ||
    heldObservations.some((route, index) => route !== previous.observations[index]);
  onDecision?.("held");
  return {
    observations: heldObservations,
    coverage: heldSetModified ? { ...previous.coverage, ...publishedDexRouteCounts(heldObservations) } : previous.coverage,
    previousBestCapacityUsd: carriedBestCapacityUsd,
    candidateBestCapacityUsd,
  };
}

/**
 * @internal Exported for focused persistence tests.
 *
 * A scored asset whose route surface retained no pool carries the same evidence
 * question as a placeholder row, so it publishes the deployment census too: its
 * producer coverage would otherwise be an `unknown` status with an empty
 * `unsupportedReasons` map, which no downstream reader can classify.
 */
export function buildDexScoreDetailsJson(
  scoreResult: FullScoreResult,
  census: DexDeploymentCensusDetailParams | null = null,
): string {
  const p4aResult = scoreResult as P4aFullScoreResult;
  const coverage = p4aResult.exitRouteObservations?.length
    ? p4aResult.exitRouteObservationCoverage
    : census?.classification.coverage ?? p4aResult.exitRouteObservationCoverage;
  return JSON.stringify({
    ...scoreResult.components,
    ...(scoreResult.effectiveDepth ? { effectiveDepth: scoreResult.effectiveDepth } : {}),
    ...(scoreResult.liquidityScoreUnavailableReason != null
      ? { liquidityScoreUnavailableReason: scoreResult.liquidityScoreUnavailableReason }
      : {}),
    ...(p4aResult.exitRouteObservations != null ? {
      exitRouteObservations: p4aResult.exitRouteObservations,
      exitRouteAdmissionPolicyVersion: DEX_ROUTE_ADMISSION_POLICY_VERSION,
    } : {}),
    ...(coverage != null ? { exitRouteObservationCoverage: coverage } : {}),
    ...(census != null ? { dexDeploymentCensus: buildDexDeploymentCensusDetail(census) } : {}),
  });
}

/**
 * Compute the set of stablecoin ids whose DEX rows should be deleted.
 * Preserves rows for any tracked coin (active OR frozen) plus the
 * `__global__` aggregate sentinel. Only orphaned ids that no longer
 * exist in the registry get pruned.
 */
export function computeDexPruneSet(allDbIds: Set<string>, trackedIds: ReadonlySet<string> = WORKER_TRACKED_IDS): Set<string> {
  const prune = new Set<string>();
  for (const id of allDbIds) {
    if (trackedIds.has(id)) continue;
    if (DEX_AGGREGATE_PRESERVE_IDS.has(id)) continue;
    prune.add(id);
  }
  return prune;
}

/** Gate shared by the liquidity upsert and manifest publication: this attempt's fence passed. */
const DEX_PUBLICATION_FENCED_SQL = `EXISTS (
  SELECT 1 FROM dex_liquidity_publication_generations fenced
   WHERE fenced.generation_id = ? AND fenced.state = 'staged'
     AND json_extract(fenced.metadata_json, '$.publicationAttemptId') = ?)`;

/** Gate for the price and freshness cutover: this attempt published the generation and it is still live. */
const DEX_PUBLICATION_CUT_OVER_SQL = `EXISTS (
  SELECT 1 FROM dex_liquidity_publication_generations cut
    JOIN dex_liquidity live_global
      ON live_global.stablecoin_id = '__global__' AND live_global.publication_generation_id = cut.generation_id
   WHERE cut.generation_id = ? AND cut.state = 'published'
     AND json_extract(cut.metadata_json, '$.publicationAttemptId') = ?)`;

const DEX_LIQUIDITY_RUN_ROW_INSERT_SQL = `INSERT OR REPLACE INTO dex_liquidity_run_rows
  (generation_id, ${DEX_LIQUIDITY_ROW_COLUMN_SQL})`;

const DEX_LIQUIDITY_PUBLISH_CURRENT_SQL = `INSERT INTO dex_liquidity
  (${DEX_LIQUIDITY_ROW_COLUMN_SQL}, publication_generation_id, publication_state)
SELECT ${DEX_LIQUIDITY_ROW_COLUMN_SQL}, generation_id, 'published'
FROM dex_liquidity_run_rows
WHERE generation_id = ? AND ${DEX_PUBLICATION_FENCED_SQL}
ON CONFLICT(stablecoin_id) DO UPDATE SET
  ${DEX_LIQUIDITY_PUBLISH_CURRENT_SET_SQL},
  publication_generation_id = excluded.publication_generation_id,
  publication_state = excluded.publication_state
WHERE dex_liquidity.updated_at <= excluded.updated_at`;

export function buildDexLiquidityPublicationGenerationId(startSec: number): string {
  return `dex-liquidity-${startSec}`;
}

export interface PersistScoresResult {
  generationId?: string | null;
  expectedRowCount?: number;
  candidateRowsWritten?: number;
  currentGenerationRows?: number;
  placeholderCount: number;
  inactiveMetricRowsSkipped: number;
  inactiveMetricIdsSkipped?: string[];
  orphanRowsDeleted: number;
  orphanCleanupFailed: boolean;
  retention?: DexLiquidityGenerationRetentionResult;
  skipped?: boolean;
  skippedReason?: string | null;
  exitRouteSelection?: ExitRouteSelection;
  exitRouteContinuity?: ExitRouteContinuity;
}

export interface DexLiquidityGenerationRetentionResult {
  cutoff: number;
  deletedRows: number;
  deletedRunRows: number;
  deletedGenerationRows: number;
  oldestRemainingAt: number | null;
  durationMs: number;
  error: string | null;
}

export interface HistoricalSnapshotWriteResult {
  snapshotRowsWritten: number;
  skipped: boolean;
  writeFailed: boolean;
  historyRowsPruned: number;
  retentionPruneFailed: boolean;
}

interface CandidateGenerationCoverage {
  rowCount: number;
  activeAssetRows: number;
  globalRows: number;
}

interface HistoricalSnapshotRow {
  id: number;
  stablecoin_id: string;
  total_tvl_usd: number;
  total_volume_24h_usd: number;
  liquidity_score: number | null;
  snapshot_date: number;
  coverage_class: string;
  coverage_confidence: number;
  source_mix_json: string | null;
  methodology_version: string;
  exit_route_summary_json: string | null;
  /** Migration 0249; NULL on legacy snapshots whose completeness was never recorded. */
  volume_availability_json: string | null;
}

/** @internal */
function buildDexExitRouteHistoryJson(scoreResult: FullScoreResult): string | null {
  const p4aResult = scoreResult as P4aFullScoreResult;
  if (p4aResult.exitRouteObservations == null && p4aResult.exitRouteObservationCoverage == null) {
    return null;
  }
  return JSON.stringify({
    observations: p4aResult.exitRouteObservations ?? [],
    coverage: p4aResult.exitRouteObservationCoverage ?? null,
  });
}

const activeMetaById = new Map<string, ActiveStablecoinMeta>(
  WORKER_ACTIVE_STABLECOINS.map((meta) => [meta.id, meta]),
);

function censusDeployments(meta: ActiveStablecoinMeta | undefined): ContractDeployment[] {
  return meta === undefined ? [] : [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])];
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function canReuseHistoricalSnapshot(
  rows: readonly HistoricalSnapshotRow[],
  expectedActiveIds: ReadonlySet<string>,
  expectedObservedIds: ReadonlySet<string>,
  incomingRouteHistoryIds: ReadonlySet<string>,
): boolean {
  // `idx_dex_hist_coin_date_unique` makes (stablecoin_id, snapshot_date) unique, so the row
  // list for one snapshot date is already one row per identity.
  const activeIds = new Set(rows.map((row) => row.stablecoin_id));
  if (!setsEqual(activeIds, expectedActiveIds)) return false;

  const observedIds = new Set(rows
    .filter((row) => hasObservedDexEvidence(row.liquidity_score, row.coverage_class))
    .map((row) => row.stablecoin_id));
  if (!setsEqual(observedIds, expectedObservedIds)) return false;

  const existingRouteHistoryIds = new Set(
    rows.filter((row) => row.exit_route_summary_json != null).map((row) => row.stablecoin_id),
  );
  for (const id of incomingRouteHistoryIds) {
    if (!existingRouteHistoryIds.has(id)) return false;
  }
  return true;
}

async function stageDexLiquidityPublicationGeneration(
  db: D1Database,
  params: {
    generationId: string;
    nowSec: number;
    expectedRowCount: number;
    metricsCount: number;
    scoredCount: number;
    activeMetricsCount: number;
    activeScoredCount: number;
    inactiveMetricRowsSkipped: number;
    inactiveMetricIdsSkipped: string[];
    curveIdentityStatus?: CurveIdentityAttachment["status"];
    signal?: AbortSignal;
  },
): Promise<void> {
  throwIfAborted(params.signal);
  await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `INSERT INTO dex_liquidity_publication_generations (
             generation_id, started_at, state, expected_row_count, written_row_count,
             current_row_count, metadata_json, created_at, published_at, failed_at, failure_reason
           ) VALUES (?, ?, 'staged', ?, 0, NULL, ?, ?, NULL, NULL, NULL)
           ON CONFLICT(generation_id) DO UPDATE SET
             started_at = excluded.started_at,
             state = CASE
               WHEN dex_liquidity_publication_generations.state = 'published' THEN dex_liquidity_publication_generations.state
               ELSE 'staged'
             END,
             expected_row_count = excluded.expected_row_count,
             written_row_count = CASE
               WHEN dex_liquidity_publication_generations.state = 'published' THEN dex_liquidity_publication_generations.written_row_count
               ELSE 0
             END,
             current_row_count = CASE
               WHEN dex_liquidity_publication_generations.state = 'published' THEN dex_liquidity_publication_generations.current_row_count
               ELSE NULL
             END,
             metadata_json = excluded.metadata_json,
             created_at = CASE
               WHEN dex_liquidity_publication_generations.state = 'published' THEN dex_liquidity_publication_generations.created_at
               ELSE excluded.created_at
             END,
             published_at = CASE
               WHEN dex_liquidity_publication_generations.state = 'published' THEN dex_liquidity_publication_generations.published_at
               ELSE NULL
             END,
             failed_at = CASE
               WHEN dex_liquidity_publication_generations.state = 'published' THEN dex_liquidity_publication_generations.failed_at
               ELSE NULL
             END,
             failure_reason = CASE
               WHEN dex_liquidity_publication_generations.state = 'published' THEN dex_liquidity_publication_generations.failure_reason
               ELSE NULL
             END`,
        )
        .bind(
          params.generationId,
          params.nowSec,
          params.expectedRowCount,
          JSON.stringify({
            methodologyVersion: LIQUIDITY_METHODOLOGY_VERSION,
            activeStablecoinCount: WORKER_ACTIVE_STABLECOINS.length,
            metricsCount: params.metricsCount,
            scoredCount: params.scoredCount,
            activeMetricsCount: params.activeMetricsCount,
            activeScoredCount: params.activeScoredCount,
            inactiveMetricRowsSkipped: params.inactiveMetricRowsSkipped,
            inactiveMetricIdsSkipped: params.inactiveMetricIdsSkipped.slice(0, 25),
            ...(params.curveIdentityStatus ? { curveIdentityStatus: params.curveIdentityStatus } : {}),
          }),
          params.nowSec,
        )
        .run(),
    3,
    params.signal,
  );
}

async function loadCandidateGenerationCoverage(
  db: D1Database,
  generationId: string,
  signal?: AbortSignal,
): Promise<CandidateGenerationCoverage> {
  throwIfAborted(signal);
  const row = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `SELECT
             COUNT(*) AS row_count,
             SUM(CASE WHEN stablecoin_id != '__global__' THEN 1 ELSE 0 END) AS active_asset_rows,
             SUM(CASE WHEN stablecoin_id = '__global__' THEN 1 ELSE 0 END) AS global_rows
           FROM dex_liquidity_run_rows
           WHERE generation_id = ?`,
        )
        .bind(generationId)
        .first<{
          row_count: number | null;
          active_asset_rows: number | null;
          global_rows: number | null;
        }>(),
    3,
    signal,
  );
  throwIfAborted(signal);
  return {
    rowCount: row?.row_count ?? 0,
    activeAssetRows: row?.active_asset_rows ?? 0,
    globalRows: row?.global_rows ?? 0,
  };
}

function assertCandidateGenerationComplete(coverage: CandidateGenerationCoverage, expectedRowCount: number): void {
  if (
    coverage.rowCount !== expectedRowCount ||
    coverage.activeAssetRows !== WORKER_ACTIVE_STABLECOINS.length ||
    coverage.globalRows !== 1
  ) {
    throw new Error(
      `Incomplete DEX liquidity generation: rows=${coverage.rowCount}/${expectedRowCount}, active=${coverage.activeAssetRows}/${WORKER_ACTIVE_STABLECOINS.length}, global=${coverage.globalRows}`,
    );
  }
}

export interface DexPublicationCommitResult {
  /** `already-published`: an earlier attempt published this generation; this attempt changed nothing. */
  outcome: "published" | "already-published";
  currentGenerationRows: number;
}

/**
 * Cut the staged liquidity and price generations over together in one D1
 * transaction. The fence stamps a per-attempt id only when both stages are
 * complete and no live liquidity, price or freshness row is newer; every later
 * statement is gated on that stamp, so a failed fence changes nothing and the
 * HTTP reader never sees liquidity from one generation beside prices from
 * another. Tracked frozen rows are not staged and so are never touched.
 */
export async function commitDexLiquidityPublication(
  db: D1Database,
  params: { generationId: string; nowSec: number; priceRowCount: number; signal?: AbortSignal },
): Promise<DexPublicationCommitResult> {
  const { generationId: g, nowSec, priceRowCount, signal } = params;
  const expectedRowCount = WORKER_ACTIVE_STABLECOINS.length + 1;
  const attemptId = crypto.randomUUID();
  const sentinel = buildFreshnessSentinelEntry("dex-liquidity", nowSec, g);
  throwIfAborted(signal);
  const results = await executeAtomicBatch(db, [
    db.prepare(
      `/* pharos:dex-liquidity:publication-fence */
       UPDATE dex_liquidity_publication_generations
          SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.publicationAttemptId', ?)
        WHERE generation_id = ? AND state = 'staged' AND expected_row_count = ?
          AND (SELECT COUNT(*) FROM dex_liquidity_run_rows staged WHERE staged.generation_id = ?) = ?
          AND (SELECT COUNT(*) FROM dex_liquidity_run_rows staged
                WHERE staged.generation_id = ? AND staged.stablecoin_id = '__global__') = 1
          AND (SELECT COUNT(*) FROM dex_price_run_rows price_stage WHERE price_stage.generation_id = ?) = ?
          AND NOT EXISTS (
            SELECT 1 FROM dex_liquidity live
              JOIN dex_liquidity_run_rows staged ON staged.stablecoin_id = live.stablecoin_id
             WHERE staged.generation_id = ? AND live.updated_at > ?)
          AND NOT EXISTS (SELECT 1 FROM dex_prices live_price WHERE live_price.updated_at > ?)
          AND NOT EXISTS (SELECT 1 FROM cache WHERE cache.key = ? AND cache.updated_at > ?)`,
    ).bind(attemptId, g, expectedRowCount, g, expectedRowCount, g, g, priceRowCount, g, nowSec, nowSec, sentinel.key, nowSec),
    db.prepare(DEX_LIQUIDITY_PUBLISH_CURRENT_SQL).bind(g, g, attemptId),
    db.prepare(
      `UPDATE dex_liquidity_publication_generations
          SET state = 'published', published_at = ?, failed_at = NULL, failure_reason = NULL,
              written_row_count = (SELECT COUNT(*) FROM dex_liquidity_run_rows WHERE generation_id = ?),
              current_row_count = (SELECT COUNT(*) FROM dex_liquidity
                                    WHERE publication_generation_id = ? AND publication_state = 'published')
        WHERE generation_id = ? AND ${DEX_PUBLICATION_FENCED_SQL}
          AND (SELECT COUNT(*) FROM dex_liquidity
                WHERE publication_generation_id = ? AND publication_state = 'published') = expected_row_count`,
    ).bind(nowSec, g, g, g, g, attemptId, g),
    db.prepare(`DELETE FROM dex_prices WHERE ${DEX_PUBLICATION_CUT_OVER_SQL}`).bind(g, attemptId),
    db.prepare(
      `INSERT INTO dex_prices
         (stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl,
          deviation_from_primary_bps, primary_price_at_calc, price_sources_json, updated_at)
       SELECT stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl,
              deviation_from_primary_bps, primary_price_at_calc, price_sources_json, updated_at
         FROM dex_price_run_rows staged_price
        WHERE staged_price.generation_id = ? AND ${DEX_PUBLICATION_CUT_OVER_SQL}
        ORDER BY staged_price.stablecoin_id`,
    ).bind(g, g, attemptId),
    db.prepare(
      `INSERT INTO cache (key, value, updated_at)
       SELECT ?, ?, ? WHERE ${DEX_PUBLICATION_CUT_OVER_SQL}
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE cache.updated_at <= excluded.updated_at`,
    ).bind(sentinel.key, sentinel.value, nowSec, g, attemptId),
  ], { signal, returnResults: true });
  const changes = (index: number) => Number(results[index]?.meta?.changes ?? 0);
  if (changes(0) === 1 && changes(2) === 1) return { outcome: "published", currentGenerationRows: expectedRowCount };

  // A rejected fence or a replayed batch: read what this generation's manifest now says.
  const manifest = await db
    .prepare(
      `SELECT state, current_row_count, json_extract(metadata_json, '$.publicationAttemptId') AS attempt_id
         FROM dex_liquidity_publication_generations WHERE generation_id = ?`,
    )
    .bind(g)
    .first<{ state: string; current_row_count: number | null; attempt_id: string | null }>();
  throwIfAborted(signal);
  if (manifest?.state === "published") {
    return {
      outcome: manifest.attempt_id === attemptId ? "published" : "already-published",
      currentGenerationRows: manifest.current_row_count ?? 0,
    };
  }
  throw new Error(
    `DEX publication fence rejected generation ${g} (state=${manifest?.state ?? "missing"}, prices=${priceRowCount}):` +
      " the staged cohort is incomplete or newer live DEX data exists",
  );
}

/** Best-effort failure stamp; a published generation is never demoted. */
export async function markDexLiquidityGenerationFailed(
  db: D1Database,
  generationId: string,
  error: unknown,
  failedAt: number,
): Promise<void> {
  try {
    await dexLiquidityGenerationStore.markFailed(db, generationId, error, { failedAt });
  } catch {
    // Diagnostics only; preserve the original publication error.
  }
}

export async function pruneOldDexLiquidityGenerations(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<DexLiquidityGenerationRetentionResult> {
  return dexLiquidityGenerationStore.prune(db, { nowSec, signal });
}

async function pruneOldDexLiquidityHistory(db: D1Database, nowSec: number, signal?: AbortSignal): Promise<number> {
  throwIfAborted(signal);
  const cutoff = nowSec - DEX_LIQUIDITY_HISTORY_RETENTION_SEC;
  const result = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `/* pharos:dex-liquidity:history-retention-delete */
           DELETE FROM dex_liquidity_history
           WHERE snapshot_date < ?`,
        )
        .bind(cutoff)
        .run(),
    3,
    signal,
  );
  throwIfAborted(signal);
  return Number(result?.meta?.changes ?? 0);
}

/**
 * Stage liquidity scores (data rows, zero-score placeholders and the global
 * row) as a candidate generation. Nothing live changes here:
 * `computeDexPrices()` stages the matching prices and
 * `commitDexLiquidityPublication()` cuts both over in one transaction.
 */
export async function persistScores(
  db: D1Database,
  metrics: Map<string, LiquidityMetrics>,
  scoreResults: Map<string, FullScoreResult>,
  globalAgg: GlobalAgg,
  nowSec: number,
  tvlStabilityMap: ReadonlyMap<string, number>,
  signal?: AbortSignal,
  routeRemovalEvidence?: Map<string, DexRouteRemovalEvidence>,
  retainedPoolsByStablecoin?: ReadonlyMap<string, LiquidityMetrics["topPools"]>,
  curveIdentityStatus?: CurveIdentityAttachment["status"],
  curveNavRejectionsByStablecoin?: ReadonlyMap<string, ReadonlyArray<CurveNavQuoteRejectionRecord>>,
  upstreamReadFailures?: readonly string[],
): Promise<PersistScoresResult> {
  let placeholderCount = 0;
  let orphanRowsDeleted = 0;
  let orphanCleanupFailed = false;
  const generationId = buildDexLiquidityPublicationGenerationId(nowSec);
  const challengerNowSec = Math.max(nowSec, Math.floor(Date.now() / 1000));
  const expectedRowCount = WORKER_ACTIVE_STABLECOINS.length + 1;
  const inactiveMetricIdsSkipped = [...metrics.keys()].filter((id) => !WORKER_ACTIVE_IDS.has(id)).sort();
  let activeMetricsCount = 0;
  let activeScoredCount = 0;
  for (const id of metrics.keys()) {
    if (WORKER_ACTIVE_IDS.has(id)) activeMetricsCount++;
  }
  for (const id of scoreResults.keys()) {
    if (WORKER_ACTIVE_IDS.has(id)) activeScoredCount++;
  }
  const currentRouteSets = new Map<string, string | null>();
  const exitRouteSelection: ExitRouteSelection = {
    baselineAvailable: true, baselineUnavailableReason: null, comparedCoins: 0, unavailableCoins: 0,
    changedCoins: 0, routesAdded: 0, routesRemoved: 0, removalReasons: {}, topCoins: [], topCoinsOmitted: 0,
  };
  const exitRouteContinuity: ExitRouteContinuity = {
    baselineAvailable: true, held: 0, heldCoins: [], heldCoinsOmitted: 0, refused: 0, refusedReasons: {},
  };
  const recordTurnover = (id: string, observations: readonly ExitRouteObservation[]): void => {
    if (!exitRouteSelection.baselineAvailable) return;
    const raw = currentRouteSets.get(id);
    const previous = raw === undefined ? { observations: [] } : parseCurrentDexRouteSet(raw);
    if (previous === null) { exitRouteSelection.unavailableCoins++; return; }
    addDexRouteTurnover(exitRouteSelection, buildDexRouteTurnover(id, previous.observations, observations, routeRemovalEvidence?.get(id)));
  };
  try {
    const currentRows = await db
      .prepare(
        `SELECT stablecoin_id, score_components_json
           FROM dex_liquidity
          WHERE stablecoin_id != '__global__'
            AND ${DEX_LIQUIDITY_CURRENT_PUBLISHED_FILTER}`,
      )
      .all<CurrentDexRouteSetRow>();
    for (const row of currentRows.results ?? []) {
      currentRouteSets.set(row.stablecoin_id, row.score_components_json);
    }
  } catch (error) {
    exitRouteSelection.baselineAvailable = false;
    exitRouteSelection.baselineUnavailableReason = "previous-route-read-failed";
    exitRouteContinuity.baselineAvailable = false;
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dex_route_set_hold_load_failed",
      job: "sync-dex-liquidity",
      message: "Could not load current DEX route sets for churn containment",
      error: toErrorMessage(error),
    });
  }
  const deploymentCensusById = new Map<string, DexDeploymentCensusRow[]>();
  let deploymentCensusAvailable = true;
  // This snapshot is read during publication, independently of the older
  // scoring stage. Never judge live discovery rows against the quote clock.
  let deploymentCensusReadCompletedAtSec: number;
  try {
    throwIfAborted(signal);
    const censusRows = await db
      .prepare(
        `SELECT outcome.stablecoin_id, outcome.chain, outcome.contract_address,
                outcome.outcome, outcome.provider_set_json, outcome.reason,
                outcome.observed_pool_count, outcome.observed_at,
                meta.last_crawl_at AS discovery_last_crawl_at,
                outcome.last_attempt_at AS deployment_last_attempt_at,
                meta.deployment_fence_attribution_at
           FROM dex_deployment_outcomes outcome
           LEFT JOIN dex_discovery_meta meta
             ON meta.stablecoin_id = outcome.stablecoin_id
          ORDER BY outcome.stablecoin_id, outcome.chain, outcome.contract_address`,
      )
      .all<DexDeploymentCensusRow>();
    deploymentCensusReadCompletedAtSec = Math.floor(Date.now() / 1000);
    throwIfAborted(signal);
    for (const row of censusRows.results ?? []) {
      const rows = deploymentCensusById.get(row.stablecoin_id) ?? [];
      rows.push(row);
      deploymentCensusById.set(row.stablecoin_id, rows);
    }
  } catch (error) {
    rethrowIfAborted(error, signal);
    deploymentCensusAvailable = false;
    deploymentCensusReadCompletedAtSec = Math.floor(Date.now() / 1000);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dex_deployment_census_load_failed",
      job: "sync-dex-liquidity",
      message: "Publishing fail-closed placeholder coverage because the DEX deployment census could not be loaded",
      error: toErrorMessage(error),
    });
  }

  await stageDexLiquidityPublicationGeneration(db, {
    generationId,
    nowSec,
    expectedRowCount,
    metricsCount: metrics.size,
    scoredCount: scoreResults.size,
    activeMetricsCount,
    activeScoredCount,
    inactiveMetricRowsSkipped: inactiveMetricIdsSkipped.length,
    inactiveMetricIdsSkipped,
    curveIdentityStatus,
    signal,
  });

  const pendingRunRows: unknown[][] = [];
  const flushPendingRunRows = async (): Promise<void> => {
    if (pendingRunRows.length === 0) return;
    let rows: unknown[][] | null = pendingRunRows.splice(0, pendingRunRows.length);
    try {
      const statements = prepareMultiRowInsertStatements(
        db,
        DEX_LIQUIDITY_RUN_ROW_INSERT_SQL,
        rows,
      );
      await batchExecute(db, statements, {
        chunkSize: DEX_LIQUIDITY_PERSISTENCE_BATCH_SIZE,
        signal,
      });
    } finally {
      rows = null;
    }
  };
  const queueRunRow = async (row: unknown[]): Promise<void> => {
    pendingRunRows.push(row);
    if (pendingRunRows.length >= DEX_LIQUIDITY_PERSISTENCE_BATCH_SIZE) {
      await flushPendingRunRows();
    }
  };
  const pendingCleanupStatements: D1PreparedStatement[] = [];
  const flushPendingCleanupStatements = async (): Promise<void> => {
    if (pendingCleanupStatements.length === 0) return;
    let batch: D1PreparedStatement[] | null = pendingCleanupStatements.splice(
      0,
      pendingCleanupStatements.length,
    );
    try {
      await batchExecute(db, batch, {
        chunkSize: DEX_LIQUIDITY_PERSISTENCE_BATCH_SIZE,
        signal,
      });
    } finally {
      batch = null;
    }
  };
  const queueCleanupStatement = async (statement: D1PreparedStatement): Promise<void> => {
    pendingCleanupStatements.push(statement);
    if (pendingCleanupStatements.length >= DEX_LIQUIDITY_PERSISTENCE_BATCH_SIZE) {
      await flushPendingCleanupStatements();
    }
  };

  let candidateRowsWritten = 0;
  try {
    for (const [id, m] of metrics) {
      throwIfAborted(signal);
      if (!WORKER_ACTIVE_IDS.has(id)) continue;
      const sr = scoreResults.get(id);
      if (!sr) continue;
      const removal = routeRemovalEvidence?.get(id);
      const heldRouteSet = selectStillFreshDexRouteSetHold(
        sr,
        currentRouteSets.get(id) ?? null,
        nowSec,
        (reason) => {
          if (!exitRouteContinuity.baselineAvailable) return;
          if (reason === "held") {
            exitRouteContinuity.held++;
            if (exitRouteContinuity.heldCoins.length < 25) exitRouteContinuity.heldCoins.push(id);
            else exitRouteContinuity.heldCoinsOmitted++;
          } else {
            exitRouteContinuity.refused++;
            incrementReason(exitRouteContinuity.refusedReasons, reason);
          }
        },
        removal || (upstreamReadFailures?.length ?? 0) > 0 ? {
          stablecoinId: id, rejectedAssetIds: removal?.closureValuationRejectedAssetIds ?? new Set(),
          poolReasons: removal?.poolReasons, omittedRouteIds: removal?.omittedRouteIds,
          ...(upstreamReadFailures?.length ? { upstreamReadFailures } : {}),
        } : undefined,
      );
      const persistedScoreResult: FullScoreResult =
        heldRouteSet === null
          ? sr
          : {
              ...sr,
              exitRouteObservations: heldRouteSet.observations,
              exitRouteObservationCoverage: heldRouteSet.coverage,
            } as FullScoreResult;
      const previousScoreDetailsRaw = currentRouteSets.get(id) ?? null;
      recordTurnover(id, (persistedScoreResult as P4aFullScoreResult).exitRouteObservations ?? []);
      currentRouteSets.delete(id);
      // A scored row that retained no pool never reaches the placeholder loop,
      // so classify its deployment census here instead of publishing coverage
      // that carries no reason at all.
      const scoredCoverage = (persistedScoreResult as P4aFullScoreResult).exitRouteObservationCoverage;
      const scoredCensus: DexDeploymentCensusDetailParams | null =
        scoredCoverage != null && scoredCoverage.retainedPoolCount === 0
          ? resolveZeroPoolCensusDetail({
              assetId: id,
              deployments: censusDeployments(activeMetaById.get(id)),
              outcomeRows: deploymentCensusById.get(id) ?? [],
              nowSec,
              censusReadCompletedAtSec: deploymentCensusReadCompletedAtSec,
              censusAvailable: deploymentCensusAvailable,
              previousRaw: previousScoreDetailsRaw,
              generationId,
            })
          : null;
      if (heldRouteSet !== null) scoreResults.set(id, persistedScoreResult);
      if (heldRouteSet !== null) {
        logWorkerEvent({
          scope: "lib",
          level: "warn",
          event: "dex_route_set_churn_held",
          job: "sync-dex-liquidity",
          message: "Carried prior DEX route observations into the published asset route set",
          metadata: {
            stablecoinId: id,
            previousBestCapacityUsd: heldRouteSet.previousBestCapacityUsd,
            candidateBestCapacityUsd: heldRouteSet.candidateBestCapacityUsd,
          },
        });
      }

      const retainedPools = retainedPoolsByStablecoin?.get(id);
      const coinCurveNavRejections = curveNavRejectionsByStablecoin?.get(id);
      await queueRunRow([
        generationId,
        id,
        m.symbol,
        m.totalTvlUsd,
        ...buildStoredDexVolumeColumns(m.totalVolume24hUsd, m.totalVolume7dUsd, sr.volumeAvailability),
        m.poolCount,
        m.pairs.size,
        m.chains.size,
        JSON.stringify(m.protocolTvl),
        JSON.stringify(m.chainTvl),
        // `volumeReading` is producer-internal raw evidence (aged readings included); never published.
        buildStoredTopPoolsJson(id, m.topPools, challengerNowSec, coinCurveNavRejections, retainedPools ?? m.topPools),
        retainedPools == null
          ? null
          : buildStoredChallengerPoolsJson(id, retainedPools, POOL_CHALLENGE_MIN_TVL, challengerNowSec, coinCurveNavRejections),
        sr.score,
        sr.hhi,
        sr.avgStress,
        sr.weightedBalanceRatio,
        sr.organicFrac,
        Math.round(m.effectiveTvl),
        sr.durability,
        buildDexScoreDetailsJson(persistedScoreResult, scoredCensus),
        sr.lockedLiqPct,
        sr.coverageClass,
        sr.coverageConfidence,
        JSON.stringify(sr.sourceMix),
        sr.balanceMeasuredTvlUsd,
        sr.organicMeasuredTvlUsd,
        LIQUIDITY_METHODOLOGY_VERSION,
        tvlStabilityMap.get(id) ?? null,
        nowSec,
      ]);
    }

    // Write placeholder rows for tracked stablecoins with no DEX presence.
    // liquidity_score = NULL so report cards treat them as NR (not rated). They
    // retain no pool, so their volume windows are the vacuous complete-zero
    // summary at the run's volume clock.
    const placeholderVolume = summarizeRetainedPoolVolume([], {
      asOfSec: globalAgg.volumeAvailability["24h"].asOfSec ?? nowSec,
      maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC,
    });
    const placeholderVolumeColumns = buildStoredDexVolumeColumns(
      placeholderVolume.totalVolume24hUsd,
      placeholderVolume.totalVolume7dUsd,
      placeholderVolume.volumeAvailability,
    );
    const unscoredTail = (scoreDetails: string | null, stability: number | null) => [
      null, null, null, null, null, null, null, 0, null, scoreDetails,
      null, "unobserved", 0, null, 0, 0, LIQUIDITY_METHODOLOGY_VERSION, stability, nowSec,
    ];
    for (const meta of WORKER_ACTIVE_STABLECOINS) {
      throwIfAborted(signal);
      if (!metrics.has(meta.id)) {
        placeholderCount++;
        recordTurnover(meta.id, []);
        if (exitRouteContinuity.baselineAvailable) {
          exitRouteContinuity.refused++;
          incrementReason(exitRouteContinuity.refusedReasons, "empty-candidate");
        }
        const previousPlaceholderRaw = currentRouteSets.get(meta.id) ?? null;
        currentRouteSets.delete(meta.id);
        const placeholderCensus = resolveZeroPoolCensusDetail({
          assetId: meta.id,
          deployments: censusDeployments(meta),
          outcomeRows: deploymentCensusById.get(meta.id) ?? [],
          nowSec,
          censusReadCompletedAtSec: deploymentCensusReadCompletedAtSec,
          censusAvailable: deploymentCensusAvailable,
          previousRaw: previousPlaceholderRaw,
          generationId,
        });
        deploymentCensusById.delete(meta.id);
        await queueRunRow([
          generationId,
          meta.id,
          meta.symbol,
          0,
          ...placeholderVolumeColumns,
          0,
          0,
          0,
          null,
          null,
          ...unscoredTail(buildDexPlaceholderScoreDetailsJson(placeholderCensus), tvlStabilityMap.get(meta.id) ?? null),
        ]);
      }
    }
    deploymentCensusById.clear();

    // Persist one deduped retained population for headline, breakdowns and volume
    // denominators; external protocol over-cap observations never rewrite it.
    await queueRunRow([
      generationId,
      "__global__",
      "__global__",
      globalAgg.totalTvl,
      ...buildStoredDexVolumeColumns(globalAgg.totalVol24h, globalAgg.totalVol7d, globalAgg.volumeAvailability),
      globalAgg.poolCount,
      0,
      globalAgg.chainCount,
      JSON.stringify(globalAgg.protocolTvl),
      JSON.stringify(globalAgg.chainTvl),
      ...unscoredTail(null, null),
    ]);
    await flushPendingRunRows();

    // Preserve historical rows for the complete tracked catalog while pruning orphans.
    const DEX_LIQUIDITY_TABLES = ["dex_liquidity", "dex_liquidity_history", "dex_discovery_meta"] as const;
    try {
      for (const table of DEX_LIQUIDITY_TABLES) {
        throwIfAborted(signal);
        const existingRows = await db
          // SAFETY: validated against DEX_LIQUIDITY_TABLES allowlist above.
          .prepare(
            table === "dex_liquidity"
              ? `SELECT DISTINCT stablecoin_id FROM ${table} WHERE ${DEX_LIQUIDITY_CURRENT_PUBLISHED_FILTER}`
              : `SELECT DISTINCT stablecoin_id FROM ${table}`,
          )
          .all<{ stablecoin_id: string }>();
        throwIfAborted(signal);
        const tableIds = new Set((existingRows.results ?? []).map((row) => row.stablecoin_id));
        const pruneIds = computeDexPruneSet(tableIds);
        for (const id of pruneIds) {
          orphanRowsDeleted++;
          await queueCleanupStatement(
            // SAFETY: validated against DEX_LIQUIDITY_TABLES allowlist above.
            db.prepare(`DELETE FROM ${table} WHERE stablecoin_id = ?`).bind(id),
          );
        }
      }
      await flushPendingCleanupStatements();
    } catch (err) {
      rethrowIfAborted(err, signal);
      orphanCleanupFailed = true;
      logWorkerEventArgs("handler", "warn", "[dex-liquidity] Failed to check for orphaned rows:", err);
    }

    throwIfAborted(signal);
    const coverage = await loadCandidateGenerationCoverage(db, generationId, signal);
    assertCandidateGenerationComplete(coverage, expectedRowCount);
    candidateRowsWritten = coverage.rowCount;
  } catch (err) {
    if (!signal?.aborted) await markDexLiquidityGenerationFailed(db, generationId, err, nowSec);
    rethrowIfAborted(err, signal);
    throw err;
  }
  const retention = await pruneOldDexLiquidityGenerations(db, nowSec, signal);

  logWorkerEventArgs("handler", "info",
    `[dex-liquidity] Staged ${candidateRowsWritten} candidate rows for ${generationId} (${activeMetricsCount} active with data, ${placeholderCount} zero, ${inactiveMetricIdsSkipped.length} inactive skipped, 1 global)`,
  );
  return {
    generationId,
    expectedRowCount,
    candidateRowsWritten,
    placeholderCount,
    inactiveMetricRowsSkipped: inactiveMetricIdsSkipped.length,
    inactiveMetricIdsSkipped,
    orphanRowsDeleted,
    orphanCleanupFailed,
    retention,
    exitRouteSelection,
    exitRouteContinuity,
  };
}

/** Write daily snapshot rows (first sync invocation after UTC midnight). */
export async function writeHistoricalSnapshots(
  db: D1Database,
  scoreMap: Map<string, FullScoreResult>,
  signal?: AbortSignal,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<HistoricalSnapshotWriteResult> {
  const todayMidnight = bucketUnixSecondsToUtcDay(nowSec);
  const expectedActiveIds = new Set(WORKER_ACTIVE_STABLECOINS.map((coin) => coin.id));
  const activeScoreMap = new Map([...scoreMap].filter(([id]) => expectedActiveIds.has(id)));
  // Match the predicate used on stored rows. Counting an empty scored result
  // here makes the reuse target impossible to satisfy after writing it.
  const incomingObservedIds = new Set<string>();
  for (const [id, scoreResult] of activeScoreMap) {
    if (hasObservedDexEvidence(scoreResult.score, scoreResult.coverageClass)) incomingObservedIds.add(id);
  }
  const incomingRouteHistoryIds = new Set(
    [...activeScoreMap]
      .filter(([, scoreResult]) => buildDexExitRouteHistoryJson(scoreResult) != null)
      .map(([id]) => id),
  );
  let historyRowsPruned = 0;
  let retentionPruneFailed = false;
  const pruneHistory = async (): Promise<void> => {
    try {
      historyRowsPruned = await pruneOldDexLiquidityHistory(db, nowSec, signal);
    } catch (err) {
      rethrowIfAborted(err, signal);
      retentionPruneFailed = true;
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "dex_liquidity_history_retention_prune_failed",
        job: "sync-dex-liquidity",
        source: "dex-liquidity-history",
        message: "Daily DEX liquidity snapshot retention prune failed",
        error: err,
      });
    }
  };

  try {
    throwIfAborted(signal);
    const existing = await db
      .prepare(
        `SELECT id, stablecoin_id, total_tvl_usd, total_volume_24h_usd, liquidity_score,
                snapshot_date, coverage_class, coverage_confidence, source_mix_json,
                methodology_version, exit_route_summary_json, volume_availability_json
         FROM dex_liquidity_history
         WHERE snapshot_date = ?
         ORDER BY stablecoin_id, id`,
      )
      .bind(todayMidnight)
      .all<HistoricalSnapshotRow>();
    const existingRows = existing.results ?? [];
    const existingCount = existingRows.length;
    const existingObserved = existingRows
      .filter((row) => hasObservedDexEvidence(row.liquidity_score, row.coverage_class)).length;
    const incomingObserved = incomingObservedIds.size;
    throwIfAborted(signal);

    // Same-day observed rows (rated or DEC-19 NR) survive a run that lacks the
    // coin; each copy keeps its own availability record, so a copied
    // non-complete day never becomes a legacy (unknown) number.
    const existingObservedRows = new Map<string, HistoricalSnapshotRow>();
    for (const row of existingRows) {
      if (expectedActiveIds.has(row.stablecoin_id) && hasObservedDexEvidence(row.liquidity_score, row.coverage_class)) {
        existingObservedRows.set(row.stablecoin_id, row);
      }
    }
    const targetObservedIds = new Set([...existingObservedRows.keys(), ...incomingObservedIds]);

    if (canReuseHistoricalSnapshot(existingRows, expectedActiveIds, targetObservedIds, incomingRouteHistoryIds)) {
      await pruneHistory();
      return {
        snapshotRowsWritten: 0,
        skipped: true,
        writeFailed: false,
        historyRowsPruned,
        retentionPruneFailed,
      };
    }

    const placeholderVolumeAvailabilityJson = JSON.stringify(
      summarizeRetainedPoolVolume([], { asOfSec: nowSec, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC })
        .volumeAvailability,
    );
    const snapshotRows: unknown[][] = [];
    for (const meta of WORKER_ACTIVE_STABLECOINS) {
      const data = activeScoreMap.get(meta.id);
      const existingData = existingObservedRows.get(meta.id);
      const incomingExitRouteHistoryJson = data ? buildDexExitRouteHistoryJson(data) : null;
      snapshotRows.push(
        data
          ? [
              meta.id,
              data.tvl,
              storedDexVolumeUsd(data.vol24h, data.volumeAvailability["24h"]),
              data.score,
              todayMidnight,
              data.coverageClass,
              data.coverageConfidence,
              JSON.stringify(data.sourceMix),
              LIQUIDITY_METHODOLOGY_VERSION,
              incomingExitRouteHistoryJson ?? existingData?.exit_route_summary_json ?? null,
              JSON.stringify(data.volumeAvailability),
            ]
          : existingData
            ? [
                meta.id,
                existingData.total_tvl_usd,
                existingData.total_volume_24h_usd,
                existingData.liquidity_score,
                todayMidnight,
                existingData.coverage_class,
                existingData.coverage_confidence,
                existingData.source_mix_json,
                existingData.methodology_version,
                existingData.exit_route_summary_json,
                existingData.volume_availability_json,
              ]
            : [
                meta.id, 0, 0, null, todayMidnight, "unobserved", 0, null, LIQUIDITY_METHODOLOGY_VERSION, null,
                placeholderVolumeAvailabilityJson,
              ],
      );
    }

    const replacementStatements = [
      db
        .prepare(
          `/* pharos:dex-liquidity:history-date-replace */
           DELETE FROM dex_liquidity_history
           WHERE snapshot_date = ?`,
        )
        .bind(todayMidnight),
      ...prepareMultiRowInsertStatements(db, DEX_LIQUIDITY_HISTORY_INSERT_SQL, snapshotRows),
    ];
    await executeAtomicBatch(db, replacementStatements, { signal });
    await pruneHistory();
    logWorkerEventArgs("handler", "info",
      `[dex-liquidity] Reconciled daily snapshot (${existingCount}/${existingObserved} -> ${snapshotRows.length}/${targetObservedIds.size}, incoming=${incomingObserved}) for ${new Date(todayMidnight * 1000).toISOString().slice(0, 10)}`,
    );
    return {
      snapshotRowsWritten: snapshotRows.length,
      skipped: false,
      writeFailed: false,
      historyRowsPruned,
      retentionPruneFailed,
    };
  } catch (err) {
    rethrowIfAborted(err, signal);
    logWorkerEventArgs("handler", "warn", "[dex-liquidity] Daily snapshot failed:", err);
    return {
      snapshotRowsWritten: 0,
      skipped: false,
      writeFailed: true,
      historyRowsPruned,
      retentionPruneFailed,
    };
  }
}
