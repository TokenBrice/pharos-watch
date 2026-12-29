import { assessPoolRejectionCoverage, getDexPoolRejectionCandidates } from "./process-pools";
import type { PoolProcessingRejection } from "./process-pool-types";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { WORKER_ACTIVE_IDS, WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { DEX_VOLUME_COVERAGE_MIN, resolveVolumeActivityComponent } from "@shared/lib/dex-volume-availability";
import { DEX_LIQUIDITY_SCORING_STAGE_MAX_AGE_SEC } from "../../lib/dex-cron-constants";
import {
  DexLiquidityCleanReferenceSchema,
  DexLiquidityGuardReferenceSchema,
  type DexLiquidityCronMetadata,
  type DexLiquidityProtocolTvlQuarantine,
} from "../../lib/schemas";
import { DEX_LIQUIDITY_PUBLISHED_ROW_FILTER } from "../../lib/dex-liquidity";
import type { DexPriceObs, FullScoreResult, GlobalAgg, LiquidityMetrics } from "./types";
import { round4 } from "@shared/lib/math";
import { median } from "@shared/lib/stats";
import {
  DRIFT_WATCHLIST,
  REVIEWED_CHAIN_TVL_DISPOSITIONS,
  computeDexLiquidityDriftSummary,
  readPreviousDexLiquidityDriftCandidates,
  readPreviousDexLiquiditySummary,
  type DexLiquidityDriftCandidate,
  type DexLiquidityDriftSummary,
  type PreviousDexLiquiditySummary,
} from "./orchestrator-drift";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { DexLiquidityBaselineReadFailure } from "@shared/types/status/yield-liquidity";
import { LiquidityPoolSourceFamilySchema, LiquiditySourceMixSchema, type LiquiditySourceMix } from "@shared/types/dex-liquidity";
import { liquidityTvlBasisEpoch } from "@shared/lib/dex-liquidity-evidence";
import { LIQUIDITY_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/liquidity-score.generated";
import {
  DexLiquidityCronHistoryInconclusiveError,
  isProductiveCronRow,
  readDexLiquidityCronHistory,
  type ParsedPreviousCronRow,
} from "../../lib/dex-liquidity-cron-history";

type ValueBaselineSource = "dex_liquidity_global" | "cron_metadata_source_complete" | "none";

type ValueBaselineSelection = {
  previousGlobalTvl: number | null;
  minExpectedGlobalTvl: number | null;
  valueBaselineSource: ValueBaselineSource;
  valueBaselineGlobalTvl: number | null;
  ignoredPersistedGlobalTvl: number | null;
};

type TopCoverageRow = {
  stablecoin_id: string;
  total_tvl_usd: number;
  effective_tvl_usd?: number | null;
};

type PreviousCoinTvlRow = {
  liquidity_score: number | null;
  generation_id: string;
  coverage_class: string | null;
  methodology_version: string | null;
  stablecoin_id: string;
  total_tvl_usd: number;
  protocol_tvl_json: string | null;
  source_mix_json: string | null;
};

type CoverageClasses = {
  primary: number;
  mixed: number;
  fallback: number;
  legacy: number;
  unobserved: number;
};

/** Source: replay of the stage captured at 1797984600 under v7.67 and v7.68 rules; global and top-ten TVL in $M. */
const V768_GLOBAL_TVL_RATIO = 3_768.8 / 7_620.3;
const V768_TOP_TEN_TVL_RATIO = 4_421.2 / 8_183.3;

/** Keeps the value guards armed across the v7.68 correction; a row without a version predates it. */
function restatePreV768Tvl(tvlUsd: number, methodologyVersion: string | null | undefined, ratio: number): number {
  return liquidityTvlBasisEpoch(methodologyVersion) < liquidityTvlBasisEpoch("7.68") ? tvlUsd * ratio : tvlUsd;
}

function isCurrentTvlBasis(methodologyVersion: string | null | undefined): boolean {
  return liquidityTvlBasisEpoch(methodologyVersion) === liquidityTvlBasisEpoch(LIQUIDITY_METHODOLOGY_VERSION);
}

const MAJOR_COVERAGE_GUARD_RAW_TVL_MIN_USD = 100_000_000;
const MAJOR_COVERAGE_GUARD_MIN_EFFECTIVE_RATIO = 0.02;
/**
 * Coverage guards count rows that came from a score result. Since liquidity
 * methodology 6.9 an observed row may carry an NR composite (DEC-19: required
 * 24h activity unavailable), so a null score alone no longer marks a
 * placeholder; placeholders are the `unobserved` unscored rows.
 */
const DEX_LIQUIDITY_OBSERVED_ROW_FILTER =
  "(liquidity_score IS NOT NULL OR coverage_class != 'unobserved')";

function emptyCoverageClasses(): CoverageClasses {
  return {
    primary: 0,
    mixed: 0,
    fallback: 0,
    legacy: 0,
    unobserved: 0,
  };
}

function isFinitePositive(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPositiveCount(value: number | null | undefined): boolean {
  return isFinitePositive(value) && Number.isSafeInteger(value);
}

function isFiniteNonNegative(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isObservedBaselineRow(
  row: Pick<PreviousCoinTvlRow, "coverage_class" | "total_tvl_usd"> | undefined,
): boolean {
  return !!row?.coverage_class && row.coverage_class !== "unobserved" && isFiniteNonNegative(row.total_tvl_usd);
}

const REJECTION_BASELINE_WALKBACK_CHUNK_SIZE = 50;

/** A total measured on another TVL basis proves no loss, so the series restarts from zero as at bootstrap. */
function rejectionBaselineTvl(row: Pick<PreviousCoinTvlRow, "methodology_version" | "total_tvl_usd">): number {
  return isCurrentTvlBasis(row.methodology_version) ? row.total_tvl_usd : 0;
}

function computeMajorCoverageGuardTvl(totalTvl: number, effectiveTvl: number | null | undefined): number {
  if (!isFinitePositive(totalTvl)) return 0;
  if (!isFiniteNonNegative(effectiveTvl)) return totalTvl;

  const effectiveRatio = totalTvl > 0 ? effectiveTvl / totalTvl : 1;
  if (
    totalTvl >= MAJOR_COVERAGE_GUARD_RAW_TVL_MIN_USD &&
    effectiveRatio < MAJOR_COVERAGE_GUARD_MIN_EFFECTIVE_RATIO
  ) {
    return effectiveTvl;
  }

  return totalTvl;
}

function hasCriticalDlSourceFailure(metadata: DexLiquidityCronMetadata): boolean {
  const failed = new Set([...(metadata.failedSources ?? []), ...(metadata.sourceCoverage.sourceDegradedFamilies ?? [])]);
  return failed.has("defillama-yields") || failed.has("defillama-protocols");
}

function isSourceCompleteMetadata(metadata: DexLiquidityCronMetadata): boolean {
  return (
    metadata.quality?.degraded !== true &&
    (metadata.sourceMode === "native" ||
      ((metadata.sourceMode ?? "full") === "full" && metadata.sourceCoverage.dlYieldsAvailable === true)) &&
    metadata.sourceCoverage.dlProtocolsAvailable === true &&
    !hasCriticalDlSourceFailure(metadata) &&
    isFinitePositive(metadata.sourceCoverage.currentGlobalTvl)
  );
}

function isCleanPublication(row: ParsedPreviousCronRow): boolean {
  return row.status === "ok" && isProductiveCronRow(row) && isSourceCompleteMetadata(row.metadata);
}

/** Older publishers recorded totals without the cohort. Recover only that clean generation's rows. */
async function recoverCleanTopTen(
  db: D1Database,
  cleanRun: ParsedPreviousCronRow | undefined,
  activeIdsJson: string,
): Promise<TopCoverageRow[] | null> {
  const generationId = cleanRun?.metadata.persistence?.generationId;
  const coverage = cleanRun?.metadata.sourceCoverage.currentCoverage;
  if (!generationId || !isPositiveCount(coverage) || !cleanRun?.metadata.methodologyVersion) return null;
  try {
    const rows = await db.prepare(
      `SELECT r.stablecoin_id, r.total_tvl_usd, r.effective_tvl_usd, r.methodology_version,
              COUNT(*) OVER () AS observed_count
       FROM dex_liquidity_run_rows r
       JOIN dex_liquidity_publication_generations g ON g.generation_id = r.generation_id
       WHERE g.state = 'published' AND r.generation_id = ?
         AND r.stablecoin_id IN (SELECT value FROM json_each(?))
         AND ${DEX_LIQUIDITY_OBSERVED_ROW_FILTER}
       ORDER BY r.total_tvl_usd DESC, r.stablecoin_id LIMIT 10`,
    ).bind(generationId, activeIdsJson).all<TopCoverageRow & { methodology_version: string; observed_count: number }>();
    // Ten survivors of a partially pruned generation cannot establish its original top ten.
    if (!rows.success || rows.results[0]?.observed_count !== coverage ||
        !rows.results.every((row) => row.methodology_version === cleanRun.metadata.methodologyVersion)) return null;
    return DexLiquidityCleanReferenceSchema.shape.topTen.safeParse(rows.results).data ?? null;
  } catch (error) {
    logWorkerEventArgs("handler", "warn", "[dex-liquidity] clean top-ten baseline unavailable:", toErrorMessage(error));
    return null;
  }
}

/** `chain_tvl_json` is written by persistence; malformed/absent history skips the cohort comparison. */
function parsePreviousChainTvl(value: string | null | undefined): Record<string, number> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (entries.length === 0) return null;
    if (!entries.every(([, tvl]) => typeof tvl === "number" && Number.isFinite(tvl) && tvl >= 0)) return null;
    return Object.fromEntries(entries) as Record<string, number>;
  } catch {
    return null;
  }
}

type ChainTvlBaselineHeldReason =
  | "previous-run-degraded"
  | "previous-run-missing"
  | "previous-chain-tvl-unreadable"
  | "settled-chain-tvl-read-failed";

/** Flag vocabulary of the per-chain series in `orchestrator-drift.ts`. */
const CHAIN_TVL_DROP_FLAG_PREFIX = "chain-tvl-drop:";

type CleanChainTvl = NonNullable<DexLiquidityCronMetadata["sourceCoverage"]["cleanChainTvl"]>;

/** Only an exact, clean native generation can establish the new chain TVL baseline. */
async function readSettledChainTvl(
  db: D1Database,
  published: { publication_generation_id?: string | null; chain_tvl_json: string | null },
  history: ParsedPreviousCronRow[],
): Promise<{ heldReason: ChainTvlBaselineHeldReason | null; snapshot?: CleanChainTvl }> {
  const matching = published.publication_generation_id
    ? history.find((row) => row.metadata.persistence?.generationId === published.publication_generation_id)
    : undefined;
  let heldReason: ChainTvlBaselineHeldReason | null = !matching ? "previous-run-missing"
    : matching.metadata.sourceMode !== "native" || !isCleanPublication(matching) ? "previous-run-degraded" : null;
  let detail: unknown = published.publication_generation_id ?? null;
  const tvl = heldReason ? null : parsePreviousChainTvl(published.chain_tvl_json);
  if (tvl && published.publication_generation_id) {
    return { heldReason: null, snapshot: { generationId: published.publication_generation_id, tvl } };
  }
  heldReason ??= "previous-chain-tvl-unreadable";
  // A degraded run can transport the last verified snapshot, never its own candidate.
  // This survives even when the originating run has left the history window.
  const prior = matching?.metadata.sourceCoverage.cleanChainTvl;
  if (heldReason !== "previous-run-missing" && prior && prior.generationId !== published.publication_generation_id) {
    logWorkerEventArgs("handler", "warn", `[dex-liquidity] chain TVL baseline held: ${heldReason}:`, detail);
    return { heldReason, snapshot: prior };
  }
  let snapshot: CleanChainTvl | undefined;
  try {
    const carried = await db.prepare(
      `SELECT json_extract(metadata, '$.sourceCoverage.settledChainTvl') AS settled_chain_tvl,
              json_extract(metadata, '$.persistence.generationId') AS generation_id
       FROM cron_runs WHERE status = 'ok' AND id IN (SELECT value FROM json_each(?))
       ORDER BY started_at DESC, id DESC`,
    ).bind(JSON.stringify(history.filter((row) => row.metadata.sourceMode === "native" && isCleanPublication(row)).map((row) => row.id)))
      .all<{ settled_chain_tvl: string | null; generation_id: string | null }>();
    for (const row of carried.results) {
      const settled = parsePreviousChainTvl(row.settled_chain_tvl);
      if (settled && row.generation_id) {
        snapshot = { generationId: row.generation_id, tvl: settled };
        break;
      }
    }
  } catch (err) {
    heldReason = "settled-chain-tvl-read-failed";
    detail = toErrorMessage(err);
  }
  logWorkerEventArgs("handler", "warn", `[dex-liquidity] chain TVL baseline held: ${heldReason}:`, detail);
  return { heldReason, snapshot };
}

/** Trailing window (productive published runs) used for the coverage/value guard baselines. */
const GUARD_BASELINE_RUNS = 6;

/**
 * Median of the newest `GUARD_BASELINE_RUNS` values, most recent first. The
 * guards used to compare against the immediately previous run only, so a 20%
 * slide spread over six runs never crossed a 20% single-run bound and those
 * runs published as `ok`; a trailing median sees the decay while still ignoring
 * one noisy hour.
 */
function medianOfRecentRuns(values: number[]): number | null {
  return median(values.slice(0, GUARD_BASELINE_RUNS));
}

function readLatestProductiveDexLiquidityBaseline(rows: ParsedPreviousCronRow[]): {
  summary: PreviousDexLiquiditySummary | null;
  candidates: DexLiquidityDriftCandidate[];
} {
  const latestProductiveRow = rows.find(
    (row) =>
      isProductiveCronRow(row) &&
      [
        row.metadata.stagedPoolsMerged,
        row.metadata.stagedPoolsSkipped,
        row.metadata.sourceCoverage.priceObservationCoins,
        row.metadata.sourceCoverage.measuredBalanceCoveragePct,
        row.metadata.sourceCoverage.weakCoverageCoins,
      ].every((value) => typeof value === "number" && Number.isFinite(value)),
  );
  const metadata = isCurrentTvlBasis(latestProductiveRow?.metadata.methodologyVersion)
    ? latestProductiveRow!.metadata : null;
  return {
    summary: readPreviousDexLiquiditySummary(metadata),
    candidates: readPreviousDexLiquidityDriftCandidates(metadata),
  };
}

function isApproxSameTvl(left: number | null, right: number | null): boolean {
  if (!isFinitePositive(left) || !isFinitePositive(right)) return false;
  const scale = Math.max(1, Math.abs(left), Math.abs(right));
  return Math.abs(left - right) / scale <= 0.0001;
}

function findPersistedCronMetadata(
  rows: ParsedPreviousCronRow[],
  persistedUpdatedAt: number | null,
  persistedGlobalTvl: number | null,
): ParsedPreviousCronRow | null {
  for (const row of rows) {
    const rowGlobalTvl = row.metadata.sourceCoverage.currentGlobalTvl ?? null;
    const timestampMatches =
      persistedUpdatedAt != null && row.startedAt != null && Math.abs(row.startedAt - persistedUpdatedAt) <= 5;
    if (timestampMatches || isApproxSameTvl(rowGlobalTvl, persistedGlobalTvl)) {
      return row;
    }
  }
  return null;
}

function selectValueBaseline(params: {
  persistedGlobalTvl: number | null;
  persistedSourceIncomplete: boolean;
  trailingSourceCompleteGlobalTvl: number | null;
}): ValueBaselineSelection {
  // The persisted `__global__` row is the most recent published baseline, so it
  // is the anchor of the guard window unless it came from a source-incomplete
  // run. Either way the trailing source-complete median smooths the comparison.
  const usesPersistedRow = !params.persistedSourceIncomplete && params.persistedGlobalTvl != null;
  const baseline = usesPersistedRow
    ? params.trailingSourceCompleteGlobalTvl ?? params.persistedGlobalTvl
    : params.trailingSourceCompleteGlobalTvl;

  return {
    previousGlobalTvl: baseline,
    minExpectedGlobalTvl: baseline != null ? baseline * 0.6 : null,
    valueBaselineSource:
      baseline == null ? "none" : usesPersistedRow ? "dex_liquidity_global" : "cron_metadata_source_complete",
    valueBaselineGlobalTvl: baseline,
    ignoredPersistedGlobalTvl: params.persistedSourceIncomplete ? params.persistedGlobalTvl : null,
  };
}

export interface DexLiquidityPostScoreAnalysis {
  currentCoverage: number;
  previousCoverage: number | null;
  previousCoverageBaselineAvailable: boolean;
  minExpectedCoverage: number | null;
  currentGlobalTvl: number;
  previousGlobalTvl: number | null;
  minExpectedGlobalTvl: number | null;
  valueBaselineSource: ValueBaselineSource;
  valueBaselineGlobalTvl: number | null;
  ignoredPersistedGlobalTvl: number | null;
  currentTop10CoveredTvl: number | null;
  previousTop10CoveredTvl: number | null;
  currentTop10GuardTvl: number | null;
  previousTop10GuardTvl: number | null;
  requiredBaselineUnavailable: boolean;
  nearCoverageGuard: boolean;
  nearValueGuard: boolean;
  hardValueGuard: boolean;
  nearMajorCoverageGuard: boolean;
  hardMajorCoverageGuard: boolean;
  hardCoverageGuard: boolean;
  sourceCoverage: {
    cleanReference?: DexLiquidityCronMetadata["sourceCoverage"]["cleanReference"];
    guardReference?: DexLiquidityCronMetadata["sourceCoverage"]["guardReference"];
    publicationFloorFailures: string[];
    ratedCoverage: number;
    activityCoverage: number | null;
    dlProtocolsAvailable: boolean;
    currentCoverage: number;
    previousCoverage: number | null;
    previousCoverageBaselineAvailable: boolean;
    minExpectedCoverage: number | null;
    nearCoverageGuard: boolean;
    hardCoverageGuard: boolean;
    currentGlobalTvl: number;
    previousGlobalTvl: number | null;
    minExpectedGlobalTvl: number | null;
    valueBaselineSource: ValueBaselineSource;
    valueBaselineGlobalTvl: number | null;
    ignoredPersistedGlobalTvl: number | null;
    nearValueGuard: boolean;
    poolRejectionCoverage: NonNullable<DexLiquidityCronMetadata["sourceCoverage"]["poolRejectionCoverage"]>;
    coinTvlStepCount150: number;
    coinTvlStepCount25: number;
    coinTvlStepIds150: string[];
    coinTvlStepIds150Omitted: number;
    coinTvlStepIds25: string[];
    coinTvlStepIds25Omitted: number;
    coinTvlStepComparisons: number;
    coinTvlStepMissingBaseline: number;
    coinTvlStepMissingCurrent: number;
    coinTvlStepBaselineUnavailable: boolean;
    coinTvlStepTop: Array<{
      stablecoinId: string;
      previousTvlUsd: number;
      currentTvlUsd: number;
      ratio: number;
      protocol: string | null;
      protocolDeltaUsd: number | null;
    }>;
    currentTop10CoveredTvl: number | null;
    previousTop10CoveredTvl: number | null;
    currentTop10GuardTvl: number | null;
    previousTop10GuardTvl: number | null;
    nearMajorCoverageGuard: boolean;
    currentCoverageClasses: CoverageClasses;
    previousCoverageClasses: CoverageClasses | null;
    baselineReadFailures: DexLiquidityBaselineReadFailure[];
    /** Why the previous chain TVL was not adopted as a new drift baseline; null when it was eligible. */
    chainTvlBaselineHeldReason: ChainTvlBaselineHeldReason | null;
    /** Last confirmed clean generation, independent of this run's eventual terminal status. */
    cleanChainTvl?: CleanChainTvl;
    /** Whole-dollar chain TVL of the newest settled run up to this one, for runs whose predecessor is held. */
    settledChainTvl: Record<string, number> | null;
    /** Chain drops this run seemed to recover from, kept open because its own pool identities were unsettled. */
    chainTvlRecoveryHeldFlags: string[];
    priceObservationCoins: number;
    weakCoverageCoins: number;
    measuredBalanceCoveragePct: number;
    syntheticOnlyCoins: number;
    coinsWithoutMeasuredBalances: number;
    coinsGtOnly: number;
    coinsCrawlerOnly: number;
    coinsPriceOnlyNoMeasuredLiquidity: number;
    retainedPoolCountBySourceFamily: Record<string, number>;
    measuredBalanceTvlBySourceFamily: Record<string, number>;
    priceObservationCoinsBySourceFamily: Record<string, number>;
    sourceDegradedFamilies: string[];
    globalProtocolOverCapUsd: number;
    protocolTvlQuarantine: DexLiquidityProtocolTvlQuarantine;
  } & DexLiquidityDriftSummary;
}

export async function analyzeDexLiquidityPostScoring(params: {
  db: D1Database;
  currentGenerationId?: string;
  sourceSlotStartedAt?: number;
  registryRowsRead?: number;
  directPoolsAccepted?: number;
  poolRejections?: PoolProcessingRejection[];
  scoreResults: Map<string, FullScoreResult>;
  globalAgg: GlobalAgg;
  retainedPoolsByStablecoin: Map<string, LiquidityMetrics["topPools"]>;
  priceObservations: Map<string, DexPriceObs[]>;
  diagnostics: {
    globalProtocolOverCapUsd: number;
    protocolTvlQuarantine: DexLiquidityProtocolTvlQuarantine;
  };
  stagedMergedCount: number;
  stagedSkippedCount: number;
  weakCoverageCoinsBeforeFallback: number;
  dlProtocolsAvailable: boolean;
  criticalSourceFailures: string[];
}): Promise<DexLiquidityPostScoreAnalysis> {
  const currentCoverage = params.scoreResults.size;
  const activeIdsJson = JSON.stringify([...WORKER_ACTIVE_IDS]);
  const [
    coverageRead,
    globalRead,
    classesRead,
    topTenRead,
    historyRead,
    watchlistRead,
    coinTvlRead,
  ] = await Promise.allSettled([
    params.db
      .prepare(
        `SELECT COUNT(*) as cnt FROM dex_liquidity
         WHERE stablecoin_id != '__global__'
           AND stablecoin_id IN (SELECT value FROM json_each(?))
           AND ${DEX_LIQUIDITY_OBSERVED_ROW_FILTER}
           AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}
           AND NOT (
             json_valid(source_mix_json)
             AND COALESCE(json_extract(source_mix_json, '$.cg_tickers.tvlUsd'), 0) > 0
             AND total_tvl_usd <= COALESCE(json_extract(source_mix_json, '$.cg_tickers.tvlUsd'), 0)
           )`,
      )
      .bind(activeIdsJson)
      .first<{ cnt: number }>(),
    params.db
      .prepare(
        `SELECT total_tvl_usd, updated_at, chain_tvl_json, methodology_version, publication_generation_id FROM dex_liquidity WHERE stablecoin_id = '__global__' AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}`,
      )
      .first<{
        total_tvl_usd: number | null;
        chain_tvl_json: string | null;
        updated_at: number | null;
        methodology_version: string | null;
        publication_generation_id?: string | null;
      }>(),
    params.db
      .prepare(
        `SELECT coverage_class, COUNT(*) as cnt
         FROM dex_liquidity
         WHERE stablecoin_id != '__global__'
           AND stablecoin_id IN (SELECT value FROM json_each(?))
           AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}
         GROUP BY coverage_class`,
      )
      .bind(activeIdsJson)
      .all<{ coverage_class: string | null; cnt: number }>(),
    params.db
      .prepare(
        `SELECT stablecoin_id, total_tvl_usd, effective_tvl_usd
         FROM dex_liquidity
         WHERE stablecoin_id != '__global__'
           AND stablecoin_id IN (SELECT value FROM json_each(?))
           AND ${DEX_LIQUIDITY_OBSERVED_ROW_FILTER}
           AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}
         ORDER BY total_tvl_usd DESC, stablecoin_id
         LIMIT 10`,
      )
      .bind(activeIdsJson)
      .all<TopCoverageRow>(),
    readDexLiquidityCronHistory(params.db),
    params.db
      .prepare(
        `SELECT stablecoin_id, pool_count, coverage_confidence, total_tvl_usd, balance_measured_tvl_usd
         FROM dex_liquidity
         WHERE stablecoin_id IN (${DRIFT_WATCHLIST.map(() => "?").join(", ")})
           AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}`,
      )
      .bind(...DRIFT_WATCHLIST)
      .all<{
        stablecoin_id: string;
        pool_count: number;
        coverage_confidence: number | null;
        total_tvl_usd: number;
        balance_measured_tvl_usd: number;
      }>(),
    params.db
      .prepare(
        `SELECT r.stablecoin_id, r.total_tvl_usd, r.protocol_tvl_json, r.source_mix_json, r.generation_id, r.coverage_class, r.methodology_version, r.liquidity_score
         FROM dex_liquidity_run_rows r
         JOIN dex_liquidity_publication_generations g ON g.generation_id = r.generation_id
         WHERE g.state = 'published' AND r.stablecoin_id != '__global__'
           AND r.stablecoin_id IN (SELECT value FROM json_each(?))
           AND r.generation_id = (
             SELECT generation_id FROM dex_liquidity_publication_generations
             WHERE state = 'published' AND (? IS NULL OR generation_id != ?)
             ORDER BY started_at DESC, generation_id DESC
             LIMIT 1
           )`,
      )
      .bind(activeIdsJson, params.currentGenerationId ?? null, params.currentGenerationId ?? null)
      .all<PreviousCoinTvlRow>(),
  ]);
  // Fulfilled empty reads are bootstrap evidence; rejected reads are unavailable,
  // never an empty population. Class counts remain optional telemetry.
  const baselineReadFailures: DexLiquidityBaselineReadFailure[] = [];
  const reads = [
    ["coverage-count-read-failed", coverageRead],
    ["global-tvl-read-failed", globalRead],
    ["coverage-classes-read-failed", classesRead],
    ["top-ten-read-failed", topTenRead],
    ["cron-history-read-failed", historyRead],
    ["watchlist-read-failed", watchlistRead],
    ["coin-tvl-read-failed", coinTvlRead],
  ] as const;
  for (const [reason, read] of reads) {
    if (read.status === "rejected" || (read.value && "success" in read.value && !read.value.success)) {
      baselineReadFailures.push(reason);
      logWorkerEventArgs("handler", "warn", `[dex-liquidity] ${reason}:`,
        read.status === "rejected" ? toErrorMessage(read.reason) : "D1 read unsuccessful");
    }
  }
  const previousCoverageRow = coverageRead.status === "fulfilled" ? coverageRead.value : null;
  const previousGlobalRow = globalRead.status === "fulfilled" ? globalRead.value : null;
  const previousCoverageClassRows = classesRead.status === "fulfilled" ? classesRead.value.results : null;
  const previousTopCoverageRows = topTenRead.status === "fulfilled" ? topTenRead.value.results : null;
  const parsedPreviousCronRows = historyRead.status === "fulfilled" ? historyRead.value : [];
  // A correction of the TVL basis is not a loss: drift series restart after one instead of comparing across it.
  // Cohort series never rebaseline, so they also wait until every run read here is on the current basis:
  // remembered pools reach the new basis only as discovery reads them again.
  const previousOnCurrentBasis = previousGlobalRow == null || isCurrentTvlBasis(previousGlobalRow.methodology_version);
  const cohortsComparable = previousOnCurrentBasis &&
    parsedPreviousCronRows.every((row) => isCurrentTvlBasis(row.metadata.methodologyVersion));
  const { heldReason: chainTvlBaselineHeldReason, snapshot: cleanChainTvl } = cohortsComparable && previousGlobalRow
    ? await readSettledChainTvl(params.db, previousGlobalRow, parsedPreviousCronRows)
    : { heldReason: null };
  const previousChainTvl = cleanChainTvl?.tvl ?? null;
  const previousWatchlistRows = previousOnCurrentBasis && watchlistRead.status === "fulfilled"
    ? watchlistRead.value.results : [];
  const publishedCoinTvlRows = coinTvlRead.status === "fulfilled" ? coinTvlRead.value.results : [];
  const previousCoinTvlRows = publishedCoinTvlRows.filter((row) => isCurrentTvlBasis(row.methodology_version));
  const coinTvlStepBaselineUnavailable = coinTvlRead.status === "rejected" ||
    previousCoinTvlRows.length < publishedCoinTvlRows.length;
  const previousCoinIds = new Set((previousCoinTvlRows ?? []).map((row) => row.stablecoin_id));
  let previousSourceMixById: Map<string, LiquiditySourceMix> | null =
    coinTvlRead.status === "fulfilled" && coinTvlRead.value.success &&
    previousCoinIds.size === WORKER_ACTIVE_IDS.size && [...WORKER_ACTIVE_IDS].every((id) => previousCoinIds.has(id))
      ? new Map() : null;
  for (const row of previousCoinTvlRows ?? []) {
    if (previousSourceMixById == null) break;
    // Published zero-TVL placeholders have no source mix or retained liquidity.
    if (row.source_mix_json == null && row.total_tvl_usd === 0) continue;
    try {
      const mix = LiquiditySourceMixSchema.parse(JSON.parse(row.source_mix_json ?? ""));
      const entries = Object.values(mix);
      const mixTvl = entries.reduce((sum, entry) => sum + entry.tvlUsd, 0);
      // Family grouping and pool-by-pool totals have different floating-point accumulation.
      const tolerance = 2 * Number.EPSILON * Math.max(1, row.total_tvl_usd) *
        Math.max(1, entries.reduce((sum, entry) => sum + entry.poolCount, 0));
      if (!Number.isFinite(row.total_tvl_usd) || row.total_tvl_usd < 0 || !Number.isFinite(mixTvl) ||
        Math.abs(mixTvl - row.total_tvl_usd) > tolerance ||
        entries.some((entry) => entry.tvlUsd < 0 || !Number.isSafeInteger(entry.poolCount) || entry.poolCount < 0)) {
        previousSourceMixById = null;
        break;
      }
      previousSourceMixById.set(row.stablecoin_id, mix);
    } catch {
      previousSourceMixById = null;
      break;
    }
  }

  const previousProductive = parsedPreviousCronRows.find(isProductiveCronRow)?.metadata;
  const rejectionAnchorsComparable = isCurrentTvlBasis(previousProductive?.methodologyVersion);
  const previousRejectionCoverage = previousProductive?.sourceCoverage.poolRejectionCoverage;
  const nowMs = Date.now();
  const carriedRejectionCoverage = previousRejectionCoverage == null || (previousRejectionCoverage.reason === null
    && Object.keys(previousRejectionCoverage.baselineTvlUsdByCoin).length === 0) ? undefined : {
    ...previousRejectionCoverage,
    baselineTvlUsdByCoin: Object.fromEntries(Object.entries(previousRejectionCoverage.baselineTvlUsdByCoin)
      .filter(([id]) => rejectionAnchorsComparable && WORKER_ACTIVE_IDS.has(id))),
  };
  const rejectionBaselineBeforeSec = carriedRejectionCoverage?.baselineBeforeSec ?? Math.floor(nowMs / 1000);
  let isBootstrapBaseline = coinTvlRead.status === "fulfilled" && coinTvlRead.value.success
    && publishedCoinTvlRows.length === 0
    && globalRead.status === "fulfilled" && previousGlobalRow == null;
  let walkbackBeforeSec: number | null = null;
  let rejectionBaseline: Map<string, number> | null = coinTvlRead.status === "fulfilled" && coinTvlRead.value.success
    && publishedCoinTvlRows.every((row) => isFiniteNonNegative(row.total_tvl_usd))
    && (publishedCoinTvlRows.length > 0 || isBootstrapBaseline)
    ? new Map(publishedCoinTvlRows.filter(isObservedBaselineRow).map((row) => [row.stablecoin_id, rejectionBaselineTvl(row)]))
    : null;
  const rejectionCandidates = getDexPoolRejectionCandidates(params.poolRejections ?? []);
  const attributedRejections = rejectionCandidates.some((row) => Object.keys(row.tvlUsdByStablecoin ?? {}).length > 0);
  // At rollout the latest publication may already exclude the rejected pools.
  // Only a retained accepted, rejection-free generation can recover that lost anchor.
  if (Object.values(carriedRejectionCoverage?.baselineTvlUsdByCoin ?? {}).some((tvl) => tvl === null)
    || (attributedRejections && !Object.keys(carriedRejectionCoverage?.baselineTvlUsdByCoin ?? {}).length
      && (previousProductive == null || (previousProductive.poolRejectionMateriality?.candidateRejectedPoolCount ?? previousProductive.rowsDropped) !== 0))) {
    rejectionBaseline = null;
    isBootstrapBaseline = false;
    walkbackBeforeSec = rejectionBaselineBeforeSec;
    try {
      const clean = await runWithOverloadRetry(() => params.db.prepare(
        `SELECT r.stablecoin_id, r.total_tvl_usd, r.coverage_class, r.methodology_version, g.started_at AS generation_started_at
         FROM dex_liquidity_run_rows r
         JOIN dex_liquidity_publication_generations g ON g.generation_id = r.generation_id
         WHERE r.stablecoin_id != '__global__' AND r.generation_id = (
           SELECT g.generation_id FROM cron_runs c
           JOIN dex_liquidity_publication_generations g
             ON g.generation_id = json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata ELSE '{}' END, '$.persistence.generationId')
           WHERE c.job = 'sync-dex-liquidity' AND c.status IN ('ok', 'degraded') AND g.state = 'published'
             AND c.started_at < ?
             AND COALESCE(
               json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata ELSE '{}' END, '$.poolRejectionMateriality.candidateRejectedPoolCount'),
               json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata ELSE '{}' END, '$.rowsDropped')
             ) = 0
             AND json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata ELSE '{}' END, '$.persistence.skipped') = 0
           ORDER BY c.started_at DESC LIMIT 1
         )`,
      ).bind(rejectionBaselineBeforeSec).all<{
        stablecoin_id: string;
        total_tvl_usd: number;
        coverage_class: string | null;
        methodology_version: string | null;
        generation_started_at?: number | null;
      }>());
      if (clean.success && clean.results.length > 0 && clean.results.every((row) => isFiniteNonNegative(row.total_tvl_usd))) {
        const cleanStartedAt = clean.results[0]?.generation_started_at;
        if (typeof cleanStartedAt === "number" && Number.isFinite(cleanStartedAt)) {
          walkbackBeforeSec = Math.min(rejectionBaselineBeforeSec, cleanStartedAt);
        }
        rejectionBaseline = new Map(clean.results.filter(isObservedBaselineRow).map((row) => [row.stablecoin_id, rejectionBaselineTvl(row)]));
      }
    } catch (err) {
      logWorkerEventArgs("handler", "warn", "[dex-liquidity] rejection coverage baseline unavailable:", toErrorMessage(err));
    }
  }
  const carriedAnchors = carriedRejectionCoverage?.baselineTvlUsdByCoin ?? {};
  const baselineLookupIds = [...new Set([
    ...rejectionCandidates.flatMap((row) => Object.keys(row.tvlUsdByStablecoin ?? {})),
    ...Object.entries(carriedAnchors)
      .filter(([, tvl]) => tvl === null)
      .map(([id]) => id),
  ])].filter((id) => carriedAnchors[id] == null);
  if (!isBootstrapBaseline && rejectionBaseline != null) {
    const walkbackIds = baselineLookupIds.filter((id) => !rejectionBaseline!.has(id));
    if (walkbackIds.length > 0) {
      try {
        for (let offset = 0; offset < walkbackIds.length; offset += REJECTION_BASELINE_WALKBACK_CHUNK_SIZE) {
          const chunk = walkbackIds.slice(offset, offset + REJECTION_BASELINE_WALKBACK_CHUNK_SIZE);
          const walkback = await runWithOverloadRetry(() => params.db.prepare(
            `SELECT stablecoin_id, total_tvl_usd, methodology_version
             FROM (
               SELECT r.stablecoin_id, r.total_tvl_usd, r.methodology_version,
                      ROW_NUMBER() OVER (PARTITION BY r.stablecoin_id ORDER BY g.started_at DESC, g.generation_id DESC) AS rn
               FROM dex_liquidity_run_rows r
               JOIN dex_liquidity_publication_generations g ON g.generation_id = r.generation_id
               WHERE g.state = 'published'
                 AND (? IS NULL OR r.generation_id != ?)
                 AND (? IS NULL OR g.started_at < ?)
                 AND r.stablecoin_id IN (SELECT value FROM json_each(?))
                 AND r.coverage_class IS NOT NULL
                 AND r.coverage_class != 'unobserved'
             )
             WHERE rn = 1`,
          ).bind(
            params.currentGenerationId ?? null,
            params.currentGenerationId ?? null,
            walkbackBeforeSec,
            walkbackBeforeSec,
            JSON.stringify(chunk),
          ).all<{ stablecoin_id: string; total_tvl_usd: number; methodology_version: string | null }>());
          if (!walkback.success || !walkback.results.every((row) => isFiniteNonNegative(row.total_tvl_usd))) {
            rejectionBaseline = null;
            break;
          }
          for (const row of walkback.results) {
            rejectionBaseline.set(row.stablecoin_id, rejectionBaselineTvl(row));
          }
        }
      } catch (err) {
        rejectionBaseline = null;
        logWorkerEventArgs("handler", "warn", "[dex-liquidity] rejection coverage baseline walk-back unavailable:", toErrorMessage(err));
      }
      // A non-bootstrap run whose walk-back recovered zero observed rows must
      // fail closed instead of handing an empty map (interpreted as bootstrap 0).
      if (rejectionBaseline != null && rejectionBaseline.size === 0) {
        rejectionBaseline = null;
      }
    }
  }
  const poolRejectionCoverage = assessPoolRejectionCoverage(
    params.poolRejections ?? [], rejectionBaseline,
    new Map([...params.scoreResults].map(([id, score]) => [id, score.tvl])),
    carriedRejectionCoverage, rejectionBaselineBeforeSec,
  );

  const currentGlobalTvl = params.globalAgg.totalTvl;
  const persistedGlobalTvl = previousGlobalRow?.total_tvl_usd ?? null;
  const generationId = previousGlobalRow?.publication_generation_id;
  // Only an exact match can establish the clean publication reference.
  const persistedRun = generationId
    ? parsedPreviousCronRows.find((row) => isProductiveCronRow(row) && row.metadata.persistence?.generationId === generationId)
    : findPersistedCronMetadata(parsedPreviousCronRows, previousGlobalRow?.updated_at ?? null, persistedGlobalTvl);
  // A failed retention step does not invalidate the measured table values, but
  // the degraded publication cannot establish a new clean reference.
  const priorPublication = previousGlobalRow != null || isFinitePositive(previousCoverageRow?.cnt) ||
    publishedCoinTvlRows.length > 0 || parsedPreviousCronRows.some(isProductiveCronRow);
  const persistedSourceIncomplete = persistedRun != null
    ? !isSourceCompleteMetadata(persistedRun.metadata) : !!generationId;
  const needsCleanHistory = persistedSourceIncomplete || persistedRun?.status === "degraded";
  const sourceCompleteRuns = parsedPreviousCronRows.filter(isCleanPublication);
  const currentBasisRuns = sourceCompleteRuns.filter((row) => isCurrentTvlBasis(row.metadata.methodologyVersion));
  // The table may already be native after a degraded publish. Only a clean
  // run can retire the previous basis from the coverage and value windows.
  const guardRuns = currentBasisRuns.length > 0 ? currentBasisRuns : sourceCompleteRuns;

  const ratedCoverage = [...params.scoreResults.values()].filter((row) => isFiniteNonNegative(row.score)).length;
  const priorRatedCoverage = previousCoinTvlRows.filter((row) => isFiniteNonNegative(row.liquidity_score)).length;
  const priorWatchlist = Object.fromEntries(previousWatchlistRows.map((row) => [row.stablecoin_id, row.total_tvl_usd]));
  const exactGeneration = !!generationId && !!persistedRun?.metadata.methodologyVersion &&
    persistedRun.metadata.methodologyVersion === previousGlobalRow.methodology_version;
  const matchingGeneration = exactGeneration && previousOnCurrentBasis;
  const freshReferenceReadable = matchingGeneration && !needsCleanHistory &&
    isFinitePositive(previousCoverageRow?.cnt) &&
    isFinitePositive(persistedGlobalTvl) && previousTopCoverageRows?.length === 10 &&
    topTenRead.status === "fulfilled" && topTenRead.value.success &&
    watchlistRead.status === "fulfilled" && watchlistRead.value.success &&
    coinTvlRead.status === "fulfilled" && coinTvlRead.value.success &&
    previousCoinTvlRows.filter(isObservedBaselineRow).length === previousCoverageRow.cnt && priorRatedCoverage > 0 &&
    previousCoinTvlRows.every((row) => row.generation_id === generationId &&
      (row.liquidity_score === null || isFiniteNonNegative(row.liquidity_score))) &&
    DRIFT_WATCHLIST.every((id) => isFinitePositive(priorWatchlist[id]));
  // Read the previous clean generation once, then carry its exact cohort and denominators unchanged.
  // Never adopt today's candidate before the publication outcome is known.
  const priorReference = exactGeneration && needsCleanHistory
    ? persistedRun.metadata.sourceCoverage.cleanReference : undefined;
  const carriedReference = priorReference?.generationId !== generationId ? priorReference : undefined;
  const cleanReference = freshReferenceReadable
    ? DexLiquidityCleanReferenceSchema.safeParse({
        generationId, coverage: previousCoverageRow.cnt, ratedCoverage: priorRatedCoverage,
        globalTvl: persistedGlobalTvl, topTen: previousTopCoverageRows, watchlistTvl: priorWatchlist,
      }).data
    : matchingGeneration ? carriedReference : undefined;
  // A historical outage may already have outlived all clean cron rows. Stamp
  // that reference with its original basis once, never with the carrier's.
  const priorGuard = exactGeneration && needsCleanHistory
    ? persistedRun.metadata.sourceCoverage.guardReference : undefined;
  const carriedGuard = priorGuard && priorGuard.generationId !== generationId &&
    !isCurrentTvlBasis(priorGuard.methodologyVersion) ? priorGuard : undefined;
  const recoveredRun = guardRuns[0];
  const crossBasis = !cleanReference && currentBasisRuns.length === 0;
  const priorTotals = cleanReference ?? (crossBasis ? carriedGuard ?? carriedReference : undefined);
  const referenceTopTen = needsCleanHistory
    ? priorTotals?.topTen ?? await recoverCleanTopTen(params.db, recoveredRun, activeIdsJson)
    : previousTopCoverageRows;
  let guardReference: DexLiquidityCronMetadata["sourceCoverage"]["guardReference"];
  if (crossBasis) {
    if (carriedGuard) {
      guardReference = carriedGuard;
    } else if (carriedReference) {
      guardReference = DexLiquidityGuardReferenceSchema.safeParse({
        ...carriedReference, methodologyVersion: persistedRun?.metadata.methodologyVersion,
      }).data;
    } else {
      // The retained cohort and the totals must come from the same publication.
      const recovered = needsCleanHistory ? recoveredRun?.metadata : undefined;
      guardReference = DexLiquidityGuardReferenceSchema.safeParse({
        generationId: recovered ? recovered.persistence?.generationId : generationId,
        methodologyVersion: recovered ? recovered.methodologyVersion : previousGlobalRow?.methodology_version,
        coverage: recovered ? recovered.sourceCoverage.currentCoverage : previousCoverageRow?.cnt,
        globalTvl: recovered ? recovered.sourceCoverage.currentGlobalTvl : persistedGlobalTvl,
        topTen: referenceTopTen,
      }).data;
    }
  }
  const totalsReference = cleanReference ?? guardReference;
  // A same-basis clean generation must enable every relative floor. Never
  // mistake missing watchlist or rated-coin evidence for the first native run.
  const nativeReferenceUnavailable = !cleanReference && (
    (matchingGeneration && !needsCleanHistory) ||
    currentBasisRuns.some((run) => run.metadata.sourceMode === "native") ||
    (priorPublication && previousOnCurrentBasis && !guardReference &&
      (baselineReadFailures.includes("watchlist-read-failed") || baselineReadFailures.includes("coin-tvl-read-failed")))
  );

  // Compare observed coverage on the price-only ticker policy. The current
  // published rows can be normalized exactly from their scored source mix;
  // old ticker-bearing cron counts cannot, so don't mix those policy epochs
  // into the trailing window. Real non-ticker losses still use the same gates.
  const coverageBaselineWindow = [
    ...(needsCleanHistory ? (totalsReference ? [totalsReference.coverage] : [])
      : previousCoverageRow != null && (!priorPublication || isFinitePositive(previousCoverageRow.cnt))
        ? [previousCoverageRow.cnt] : []),
    ...guardRuns
      .filter((row) =>
        isFinitePositive(row.metadata.sourceCoverage.currentCoverage) &&
        row.metadata.sourceCoverage.retainedPoolCountBySourceFamily != null &&
        (row.metadata.sourceCoverage.retainedPoolCountBySourceFamily.cg_tickers ?? 0) === 0)
      .map((row) => row.metadata.sourceCoverage.currentCoverage!),
  ];
  const coverageBaseline = coverageRead.status === "fulfilled" && historyRead.status === "fulfilled"
    ? medianOfRecentRuns(coverageBaselineWindow) ?? (priorPublication ? null : 0) : null;
  const previousCoverageBaselineAvailable = coverageBaseline != null;
  const previousCoverage = coverageBaseline;
  const minExpectedCoverage = previousCoverage != null ? Math.max(1, Math.floor(previousCoverage * 0.6)) : null;
  const hardCoverageGuard =
    previousCoverage != null && previousCoverage >= 10 && currentCoverage < minExpectedCoverage!;
  const nearCoverageGuard =
    previousCoverage != null && previousCoverage >= 10 && currentCoverage < Math.floor(previousCoverage * 0.8);

  const trailingSourceCompleteGlobalTvl = medianOfRecentRuns(
    guardRuns
      .map((row) => restatePreV768Tvl(
        row.metadata.sourceCoverage.currentGlobalTvl!, row.metadata.methodologyVersion, V768_GLOBAL_TVL_RATIO,
      )),
  );
  const valueBaseline = selectValueBaseline({
    // Keep the table guard diagnostic when the SQL read succeeded but its metadata was inconclusive.
    persistedGlobalTvl: globalRead.status === "fulfilled" &&
      (historyRead.status === "fulfilled" || historyRead.reason instanceof DexLiquidityCronHistoryInconclusiveError) &&
      persistedGlobalTvl != null
      ? restatePreV768Tvl(persistedGlobalTvl, previousGlobalRow?.methodology_version, V768_GLOBAL_TVL_RATIO) : null,
    persistedSourceIncomplete,
    trailingSourceCompleteGlobalTvl: globalRead.status === "fulfilled" && historyRead.status === "fulfilled"
      ? trailingSourceCompleteGlobalTvl ?? cleanReference?.globalTvl ??
        (guardReference ? restatePreV768Tvl(guardReference.globalTvl, guardReference.methodologyVersion, V768_GLOBAL_TVL_RATIO) : null) : null,
  });
  const previousGlobalTvl = valueBaseline.previousGlobalTvl;
  // Only a genuinely empty installation may bootstrap. Once a publication
  // exists, exhausted or unreadable history must hold the generation.
  const requiredBaselineUnavailable = [coverageRead, globalRead, historyRead].some((read) => read.status === "rejected") ||
    nativeReferenceUnavailable ||
    (!totalsReference && (topTenRead.status === "rejected" || !topTenRead.value.success)) ||
    (needsCleanHistory && !referenceTopTen) ||
    (priorPublication && (coverageBaseline == null || !isFinitePositive(previousGlobalTvl)));
  const minExpectedGlobalTvl = valueBaseline.minExpectedGlobalTvl;
  const nearValueGuard =
    previousGlobalTvl != null && previousGlobalTvl >= 10_000_000 && currentGlobalTvl < previousGlobalTvl * 0.85;
  const hardValueGuard =
    previousGlobalTvl != null && previousGlobalTvl >= 10_000_000 && currentGlobalTvl < previousGlobalTvl * 0.6;

  const topTenBasis = needsCleanHistory ? guardReference?.methodologyVersion ?? LIQUIDITY_METHODOLOGY_VERSION
    : previousGlobalRow?.methodology_version;
  const restateTopTen = (tvlUsd: number) => previousGlobalRow == null ? tvlUsd
    : restatePreV768Tvl(tvlUsd, topTenBasis, V768_TOP_TEN_TVL_RATIO);
  const previousTop10CoveredTvl = referenceTopTen?.reduce(
    (sum, row) => sum + restateTopTen(row.total_tvl_usd),
    0,
  ) ?? null;
  const currentTop10CoveredTvl = referenceTopTen?.reduce(
    (sum, row) => sum + (params.scoreResults.get(row.stablecoin_id)?.tvl ?? 0),
    0,
  ) ?? null;
  const previousTop10GuardTvl = referenceTopTen?.reduce(
    (sum, row) => sum + restateTopTen(computeMajorCoverageGuardTvl(row.total_tvl_usd, row.effective_tvl_usd)),
    0,
  ) ?? null;
  const currentTop10GuardTvl = referenceTopTen?.reduce((sum, row) => {
    const current = params.scoreResults.get(row.stablecoin_id);
    return sum + (current ? computeMajorCoverageGuardTvl(current.tvl, current.effectiveTvl) : 0);
  }, 0) ?? null;
  const nearMajorCoverageGuard =
    previousTop10GuardTvl != null && currentTop10GuardTvl != null &&
    previousTop10GuardTvl >= 5_000_000 && currentTop10GuardTvl < previousTop10GuardTvl * 0.85;
  const hardMajorCoverageGuard =
    previousTop10GuardTvl != null && currentTop10GuardTvl != null &&
    previousTop10GuardTvl >= 5_000_000 &&
    currentTop10GuardTvl < previousTop10GuardTvl * 0.6;

  const currentCoverageClasses: CoverageClasses = {
    ...emptyCoverageClasses(),
    unobserved: WORKER_ACTIVE_STABLECOINS.length - currentCoverage,
  };
  for (const row of params.scoreResults.values()) {
    currentCoverageClasses[row.coverageClass] += 1;
  }

  const measuredBalanceCoveragePct =
    params.scoreResults.size > 0
      ? Math.round(
          (Array.from(params.scoreResults.values()).reduce((sum, row) => {
            if (row.tvl <= 0) return sum;
            return sum + Math.max(0, Math.min(1, (row.balanceMeasuredTvlUsd ?? 0) / row.tvl));
          }, 0) /
            params.scoreResults.size) *
            10000,
        ) / 10000
      : 0;

  const syntheticOnlyCoins = Array.from(params.scoreResults.values()).filter((row) => {
    const totalTvl = Object.values(row.sourceMix ?? {}).reduce((sum, entry) => sum + (entry?.tvlUsd ?? 0), 0);
    const primaryTvl = (row.sourceMix?.dl?.tvlUsd ?? 0) + (row.sourceMix?.direct_api?.tvlUsd ?? 0);
    return totalTvl > 0 && primaryTvl <= 0 && row.coverageClass === "fallback";
  }).length;

  const previousCoverageClasses = previousCoverageClassRows == null ? null : emptyCoverageClasses();
  for (const row of previousCoverageClassRows ?? []) {
    const key = row.coverage_class;
    if (previousCoverageClasses && key && key in previousCoverageClasses) {
      previousCoverageClasses[key as keyof CoverageClasses] = row.cnt;
    }
  }

  const previousDriftBaseline = readLatestProductiveDexLiquidityBaseline(parsedPreviousCronRows);
  const watchlistPreviousById = new Map((previousWatchlistRows ?? []).map((row) => [row.stablecoin_id, row]));

  const retainedPoolCountBySourceFamily: Record<string, number> = {};
  const measuredBalanceTvlBySourceFamily: Record<string, number> = {};
  const priceObservationCoinsBySourceFamily: Record<string, number> = {};
  const retainedStablecoinProtocolTvl = new Map<string, Record<string, number>>();
  let liveDirectEvidence = false;
  let independentRegistryEvidence = false;
  let coinsWithoutMeasuredBalances = 0;
  let coinsCrawlerOnly = 0;
  let coinsGtOnly = 0;
  let coinsPriceOnlyNoMeasuredLiquidity = 0;

  for (const [stablecoinId, pools] of params.retainedPoolsByStablecoin) {
    const sourceFamilies = new Set<string>();
    let hasPrimaryLiquidity = false;
    let hasGeckoTerminalLiquidity = false;
    let hasMeasuredBalanceLiquidity = false;
    const stablecoinProtocolTvl: Record<string, number> = {};

    for (const pool of pools) {
      retainedPoolCountBySourceFamily[pool.source] = (retainedPoolCountBySourceFamily[pool.source] ?? 0) + 1;
      sourceFamilies.add(pool.source);
      const measurement = pool.extra?.measurement;
      if (isFinitePositive(pool.tvlUsd) && measurement?.tvlMeasured === true && measurement.synthetic === false) {
        if (pool.source === "direct_api") {
          if (pool.liveDirectApi === true && measurement.decayed !== true) liveDirectEvidence = true;
        } else if (measurement.decayed === false && pool.source !== "dl" && pool.source !== "cg_tickers" &&
            LiquidityPoolSourceFamilySchema.options.includes(pool.source)) {
          independentRegistryEvidence = true;
        }
      }
      // A remembered direct row (decayed staged backfill) is inventory, not a this-run
      // observation: it must not hide a total primary-lane outage from coverage classification.
      if (pool.source === "direct_api" && pool.extra?.measurement?.decayed !== true) {
        hasPrimaryLiquidity = true;
      }
      if (pool.source === "gecko_terminal") hasGeckoTerminalLiquidity = true;
      if (pool.extra?.measurement?.balanceMeasured) {
        hasMeasuredBalanceLiquidity = true;
        measuredBalanceTvlBySourceFamily[pool.source] = round4(
          (measuredBalanceTvlBySourceFamily[pool.source] ?? 0) + pool.tvlUsd,
        );
      }

      const protocol = pool.project;
      stablecoinProtocolTvl[protocol] = (stablecoinProtocolTvl[protocol] ?? 0) + pool.tvlUsd;
    }

    retainedStablecoinProtocolTvl.set(stablecoinId, stablecoinProtocolTvl);
    if (pools.length > 0 && !hasMeasuredBalanceLiquidity) coinsWithoutMeasuredBalances++;
    if (pools.length > 0 && !hasPrimaryLiquidity) coinsCrawlerOnly++;
    if (pools.length > 0 && sourceFamilies.size === 1 && hasGeckoTerminalLiquidity) coinsGtOnly++;
    if (
      pools.length > 0 &&
      !hasMeasuredBalanceLiquidity &&
      (params.priceObservations.get(stablecoinId)?.length ?? 0) > 0
    ) {
      coinsPriceOnlyNoMeasuredLiquidity++;
    }
  }

  let coinTvlStepCount150 = 0;
  let coinTvlStepCount25 = 0;
  let coinTvlStepMissingBaseline = 0;
  let coinTvlStepMissingCurrent = 0;
  const positiveBaselineIds = new Set<string>();
  const coinTvlSteps: DexLiquidityPostScoreAnalysis["sourceCoverage"]["coinTvlStepTop"] = [];
  for (const previous of previousCoinTvlRows ?? []) {
    const current = params.scoreResults.get(previous.stablecoin_id);
    if (!isFinitePositive(previous.total_tvl_usd)) continue;
    positiveBaselineIds.add(previous.stablecoin_id);
    if (!current) {
      coinTvlStepMissingCurrent++;
      continue;
    }
    if (!isFiniteNonNegative(current.tvl)) continue;
    const ratio = current.tvl / previous.total_tvl_usd;
    if (ratio > 1.5 || ratio < 0.5) coinTvlStepCount150++;
    if (ratio >= 1.25 || ratio <= 0.8) coinTvlStepCount25++;
    let protocol: string | null = null;
    let protocolDeltaUsd: number | null = null;
    const currentProtocols = retainedStablecoinProtocolTvl.get(previous.stablecoin_id);
    if (currentProtocols && previous.protocol_tvl_json) {
      try {
        const previousProtocols: unknown = JSON.parse(previous.protocol_tvl_json);
        if (
          previousProtocols != null &&
          typeof previousProtocols === "object" &&
          !Array.isArray(previousProtocols) &&
          Object.values(previousProtocols).every(isFiniteNonNegative)
        ) {
          const baseline = previousProtocols as Record<string, number>;
          for (const name of new Set([...Object.keys(baseline), ...Object.keys(currentProtocols)])) {
            const delta = (currentProtocols[name] ?? 0) - (baseline[name] ?? 0);
            if (
              protocolDeltaUsd == null ||
              Math.abs(delta) > Math.abs(protocolDeltaUsd) ||
              (Math.abs(delta) === Math.abs(protocolDeltaUsd) && name < protocol!)
            ) {
              protocol = name;
              protocolDeltaUsd = delta;
            }
          }
        }
      } catch {
        // Missing or malformed historical detail must not discard the total-TVL comparison.
      }
    }
    coinTvlSteps.push({
      stablecoinId: previous.stablecoin_id,
      previousTvlUsd: previous.total_tvl_usd,
      currentTvlUsd: current.tvl,
      ratio,
      protocol,
      protocolDeltaUsd,
    });
  }
  if (!coinTvlStepBaselineUnavailable) {
    for (const stablecoinId of params.scoreResults.keys()) {
      if (!positiveBaselineIds.has(stablecoinId)) coinTvlStepMissingBaseline++;
    }
  }
  coinTvlSteps.sort((left, right) =>
    Math.abs(right.currentTvlUsd - right.previousTvlUsd) - Math.abs(left.currentTvlUsd - left.previousTvlUsd) ||
    left.stablecoinId.localeCompare(right.stablecoinId),
  );
  const coinTvlStepIds150 = coinTvlSteps
    .filter((step) => step.ratio > 1.5 || step.ratio < 0.5)
    .slice(0, 50)
    .map((step) => step.stablecoinId);
  const coinTvlStepIds25 = coinTvlSteps
    .filter((step) => step.ratio >= 1.25 || step.ratio <= 0.8)
    .slice(0, 50)
    .map((step) => step.stablecoinId);
  const coinTvlStepTop = coinTvlSteps.slice(0, 5);

  for (const [_stablecoinId, observations] of params.priceObservations) {
    const families = new Set(
      observations
        .map((obs) => (typeof obs.sourceFamily === "string" && obs.sourceFamily.length > 0 ? obs.sourceFamily : null))
        .filter((family): family is string => family != null),
    );
    for (const family of families) {
      priceObservationCoinsBySourceFamily[family] = (priceObservationCoinsBySourceFamily[family] ?? 0) + 1;
    }
  }

  const summarizeDrift = (
    previousCandidates: DexLiquidityDriftCandidate[],
    currentChainTvl: Record<string, number>,
    chainTvlDispositions = REVIEWED_CHAIN_TVL_DISPOSITIONS,
  ) => computeDexLiquidityDriftSummary({
    chainTvlDispositions,
    previousSummary: previousDriftBaseline.summary,
    previousCandidates,
    priceObservations: params.priceObservations,
    stagedMergedCount: params.stagedMergedCount,
    stagedSkippedCount: params.stagedSkippedCount,
    weakCoverageCoinsBeforeFallback: params.weakCoverageCoinsBeforeFallback,
    measuredBalanceCoveragePct,
    watchlistPreviousById,
    scoreResults: params.scoreResults,
    previousMajorTvlById: new Map(
      // Material coins remain monitored after leaving the top ten or accepting
      // a lasting cliff. The prior published generation owns the new baseline.
      [...(previousOnCurrentBasis ? previousTopCoverageRows ?? [] : []), ...previousCoinTvlRows]
        .map((row) => [row.stablecoin_id, row.total_tvl_usd]),
    ),
    previousChainTvl,
    currentChainTvl,
    previousSourceFamilyPools: cohortsComparable
      ? previousDriftBaseline.summary?.retainedPoolCountBySourceFamily ?? null : null,
    currentSourceFamilyPools: retainedPoolCountBySourceFamily,
    previousSourceMixById,
  });
  let driftSummary = summarizeDrift(previousDriftBaseline.candidates, params.globalAgg.chainTvl);
  const sourcesComplete = params.dlProtocolsAvailable && params.criticalSourceFailures.length === 0;
  const heldRecoveries = sourcesComplete ? [] : previousDriftBaseline.candidates.filter(({ flag }) =>
    flag.startsWith(CHAIN_TVL_DROP_FLAG_PREFIX) &&
    ![...driftSummary.qualityDriftCandidates, ...driftSummary.qualityDriftRebaselined].some((entry) => entry.flag === flag));
  if (heldRecoveries.length > 0) {
    // An incomplete run cannot establish a recovery. Carry the prior observation without advancing its count.
    // A review accepts only a level this run observed, so a replayed value never matches one.
    driftSummary = summarizeDrift(
      previousDriftBaseline.candidates.map((candidate) => heldRecoveries.includes(candidate)
        ? { ...candidate, consecutiveRuns: candidate.consecutiveRuns - 1 } : candidate),
      { ...params.globalAgg.chainTvl, ...Object.fromEntries(heldRecoveries.map(({ flag, observedValue }) =>
        [flag.slice(CHAIN_TVL_DROP_FLAG_PREFIX.length), observedValue])) },
      REVIEWED_CHAIN_TVL_DISPOSITIONS.filter((review) => !heldRecoveries.some(({ flag }) => flag === review.flag)),
    );
  }
  // A settled run becomes the newest baseline; any other hands on the one it was compared with.
  const nextChainTvl = sourcesComplete && cohortsComparable ? params.globalAgg.chainTvl : previousChainTvl;
  const settledChainTvl = nextChainTvl && Object.fromEntries(Object.entries(nextChainTvl).map(([chain, tvl]) =>
    // A reviewed level replaces the baseline it retired.
    [chain, Math.round(driftSummary.qualityDriftRebaselined
      .find(({ flag }) => flag === `${CHAIN_TVL_DROP_FLAG_PREFIX}${chain}`)?.acceptedValue ?? tvl)]));

  const activity = params.globalAgg.volumeAvailability?.["24h"];
  const publicationFloorFailures: string[] = [];
  if (nativeReferenceUnavailable) publicationFloorFailures.push("native-reference-unavailable");
  const ageSec = params.sourceSlotStartedAt == null ? null : Math.floor(Date.now() / 1000) - params.sourceSlotStartedAt;
  if (!isFiniteNonNegative(ageSec) || ageSec > DEX_LIQUIDITY_SCORING_STAGE_MAX_AGE_SEC) {
    publicationFloorFailures.push("stage-stale");
  }
  if (params.dlProtocolsAvailable !== true) publicationFloorFailures.push("dl-protocols-unavailable");
  if (!isPositiveCount(params.registryRowsRead) || !isPositiveCount(params.stagedMergedCount) || !independentRegistryEvidence) {
    publicationFloorFailures.push("registry-evidence-missing");
  }
  if (!isPositiveCount(params.directPoolsAccepted) || !liveDirectEvidence) publicationFloorFailures.push("direct-evidence-missing");
  // The first native publication cannot have a same-basis reference. The
  // ordinary coverage, global and top-ten guards above still span the cutover.
  if (!isPositiveCount(ratedCoverage) || (cleanReference && ratedCoverage < cleanReference.ratedCoverage * 0.9)) {
    publicationFloorFailures.push("rated-coverage");
  }
  if (!isFinitePositive(currentGlobalTvl) || (cleanReference && currentGlobalTvl < cleanReference.globalTvl * 0.85)) {
    publicationFloorFailures.push("global-tvl");
  }
  if (cleanReference) {
    if (!isFinitePositive(previousTop10GuardTvl) || !isFinitePositive(currentTop10GuardTvl) ||
        currentTop10GuardTvl < previousTop10GuardTvl * 0.85) publicationFloorFailures.push("top-ten-tvl");
    for (const id of DRIFT_WATCHLIST) {
      const previous = cleanReference.watchlistTvl[id];
      const current = params.scoreResults.get(id)?.tvl;
      if (!isFinitePositive(previous) || !isFinitePositive(current) || current < previous * 0.6) {
        publicationFloorFailures.push(`watchlist-tvl:${id}`);
      }
    }
  } else {
    // A first clean native generation must form a valid clean reference on the
    // following run (10 observed top rows and positive TVL for every watchlist asset).
    const observedTopRows = [...params.scoreResults.values()].filter(
      (row) => isFinitePositive(row.tvl) && isFiniteNonNegative(row.effectiveTvl),
    ).length;
    if (observedTopRows < 10) publicationFloorFailures.push("top-ten-tvl");
    for (const id of DRIFT_WATCHLIST) {
      if (!isFinitePositive(params.scoreResults.get(id)?.tvl)) {
        publicationFloorFailures.push(`watchlist-tvl:${id}`);
      }
    }
  }
  if (!isFinitePositive(activity?.volumeCoverage) || activity.volumeCoverage < DEX_VOLUME_COVERAGE_MIN ||
      resolveVolumeActivityComponent(activity).status !== "measured") publicationFloorFailures.push("activity-coverage");

  return {
    currentCoverage,
    requiredBaselineUnavailable,
    previousCoverage,
    previousCoverageBaselineAvailable,
    minExpectedCoverage,
    currentGlobalTvl,
    previousGlobalTvl,
    minExpectedGlobalTvl,
    valueBaselineSource: valueBaseline.valueBaselineSource,
    valueBaselineGlobalTvl: valueBaseline.valueBaselineGlobalTvl,
    ignoredPersistedGlobalTvl: valueBaseline.ignoredPersistedGlobalTvl,
    currentTop10CoveredTvl,
    previousTop10CoveredTvl,
    currentTop10GuardTvl,
    previousTop10GuardTvl,
    nearCoverageGuard,
    hardCoverageGuard,
    nearValueGuard,
    hardValueGuard,
    nearMajorCoverageGuard,
    hardMajorCoverageGuard,
    sourceCoverage: {
      cleanReference,
      guardReference,
      publicationFloorFailures,
      ratedCoverage,
      activityCoverage: activity?.volumeCoverage ?? null,
      dlProtocolsAvailable: params.dlProtocolsAvailable,
      currentCoverage,
      previousCoverage,
      previousCoverageBaselineAvailable,
      minExpectedCoverage,
      nearCoverageGuard,
      hardCoverageGuard,
      currentGlobalTvl,
      previousGlobalTvl,
      minExpectedGlobalTvl,
      valueBaselineSource: valueBaseline.valueBaselineSource,
      valueBaselineGlobalTvl: valueBaseline.valueBaselineGlobalTvl,
      ignoredPersistedGlobalTvl: valueBaseline.ignoredPersistedGlobalTvl,
      nearValueGuard,
      poolRejectionCoverage,
      coinTvlStepCount150,
      coinTvlStepCount25,
      coinTvlStepIds150,
      coinTvlStepIds150Omitted: coinTvlStepCount150 - coinTvlStepIds150.length,
      coinTvlStepIds25,
      coinTvlStepIds25Omitted: coinTvlStepCount25 - coinTvlStepIds25.length,
      coinTvlStepComparisons: coinTvlSteps.length,
      coinTvlStepMissingBaseline,
      coinTvlStepMissingCurrent,
      coinTvlStepBaselineUnavailable,
      coinTvlStepTop,
      currentTop10CoveredTvl,
      previousTop10CoveredTvl,
      currentTop10GuardTvl,
      previousTop10GuardTvl,
      nearMajorCoverageGuard,
      currentCoverageClasses,
      previousCoverageClasses,
      baselineReadFailures,
      chainTvlBaselineHeldReason,
      cleanChainTvl,
      settledChainTvl,
      chainTvlRecoveryHeldFlags: heldRecoveries.map(({ flag }) => flag),
      priceObservationCoins: params.priceObservations.size,
      weakCoverageCoins: params.weakCoverageCoinsBeforeFallback,
      measuredBalanceCoveragePct,
      syntheticOnlyCoins,
      coinsWithoutMeasuredBalances,
      coinsGtOnly,
      coinsCrawlerOnly,
      coinsPriceOnlyNoMeasuredLiquidity,
      retainedPoolCountBySourceFamily,
      measuredBalanceTvlBySourceFamily,
      priceObservationCoinsBySourceFamily,
      sourceDegradedFamilies: [...new Set(params.criticalSourceFailures)],
      globalProtocolOverCapUsd: params.diagnostics.globalProtocolOverCapUsd,
      protocolTvlQuarantine: { ...params.diagnostics.protocolTvlQuarantine },
      qualityDriftFlags: driftSummary.qualityDriftFlags,
      cohortDriftFlags: driftSummary.cohortDriftFlags,
      qualityDriftCandidates: driftSummary.qualityDriftCandidates,
      qualityDriftAccepted: driftSummary.qualityDriftAccepted,
      qualityDriftRebaselined: driftSummary.qualityDriftRebaselined,
      qualityDriftSeverity: driftSummary.qualityDriftSeverity,
      qualityDriftMetrics: driftSummary.qualityDriftMetrics,
      topAssetCoverageDeltas: driftSummary.topAssetCoverageDeltas,
      majorTvlCliffs: driftSummary.majorTvlCliffs,
    },
  };
}
