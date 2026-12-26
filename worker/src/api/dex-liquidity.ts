import { logWorkerEventArgs } from "../lib/structured-log";
import { safeJsonParse } from "../lib/api-cache-read";
import { addFreshnessHeaders, buildCronFreshnessHeaders, getLatestSuccessfulCronTimestampResult } from "../lib/api-freshness";
import { jsonResponseWithHeaders } from "../lib/api-response";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { isMissingTableError } from "../lib/db";
import {
  DEX_LIQUIDITY_PUBLISHED_ROW_FILTER,
  dexLiquidityPublishedRowFilter,
  normalizeDexLiquidityEvidence,
  type DexLiquidityRow,
  type NormalizedDexLiquidityEvidence,
} from "../lib/dex-liquidity";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import {
  admitDexPriceRow,
  boundCacheControlMaxAge,
  DEX_TVL_NULL_EFFECTIVE_SEC,
  dexTvlCacheValidUntil,
  buildDexLiquidityWarning,
  getDexTvlObservedAt,
  getDexLiquidityTrendTolerances,
  normalizeDexScoreDetails,
  normalizeTopPools,
  selectObservedTrendBaseline,
  buildDexDeploymentCoverage,
  type DexLiquidityCronRow,
  type DexDeploymentOutcomeRow,
  type DexHistoryRow,
  type DexPriceRow,
} from "../lib/dex-liquidity-response";
import { toErrorMessage } from "@shared/lib/error-utils";
import { parseDexVolumeAvailabilityRecord, readStoredDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import { comparableWeeklyExitBaselines } from "../lib/dex-history-routes";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { DAY_SECONDS, unixNowSec, WEEK_SECONDS } from "@shared/lib/time-constants";
import { readCoinProjectionId } from "../lib/api-coin-projection";
import type { DexLiquidityData, DexLiquidityTableMap } from "@shared/types/dex-liquidity";
import { getDexPriceSourceEntries } from "../lib/depeg-trust-policy";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";

/** Per-coin history lookback before the coin's own published `updated_at`. */
const DEX_HISTORY_READ_WINDOW_SEC = 10 * DAY_SECONDS;

export const handleDexLiquidity = async (
  db: D1Database,
  stablecoinId?: string,
  tableProjection = false,
  clock = unixNowSec,
): Promise<Response> => {
  const coinFilter = stablecoinId ? " AND stablecoin_id = ?" : "";
  const coinBindings = stablecoinId ? [stablecoinId] : [];
  const liquidityRead = db
    .prepare(
      // SAFETY: projections, FROM/join shape, aliases and filters are fixed internal SQL; coin values are bound.
      `SELECT ${tableProjection
        ? "stablecoin_id, total_tvl_usd, liquidity_score, updated_at, coverage_class, coverage_confidence, methodology_version"
        : "stablecoin_id, total_tvl_usd, total_volume_24h_usd, total_volume_7d_usd, total_volume_7d_measured, volume_availability_json, pool_count, pair_count, chain_count, protocol_tvl_json, chain_tvl_json, top_pools_json, liquidity_score, concentration_hhi, depth_stability, updated_at, effective_tvl_usd, avg_pool_stress, weighted_balance_ratio, organic_fraction, durability_score, score_components_json, locked_liquidity_pct, coverage_class, coverage_confidence, source_mix_json, balance_measured_tvl_usd, organic_measured_tvl_usd, methodology_version"}
       , publication_generation_id${stablecoinId ? ", dataset.totalCount AS projection_total_count" : ""}
       FROM ${stablecoinId ? `(SELECT COUNT(*) AS totalCount FROM dex_liquidity
         WHERE ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}) dataset
         LEFT JOIN dex_liquidity ON ${dexLiquidityPublishedRowFilter("dex_liquidity")}${coinFilter}` :
         `dex_liquidity WHERE ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}`}
       ORDER BY liquidity_score DESC`,
    )
    .bind(...coinBindings);
  // Each published coin reads only its own 10-day window before its own
  // `updated_at` (the 7d baseline needs observedAt - 7d - 36h tolerance).
  // A cohort-wide MIN(updated_at) let one stale published row drag every
  // request back months; CROSS JOIN keeps the published rows as the outer
  // loop so each window seeks idx_dex_hist_coin_date_unique.
  const historyRead = db
    .prepare(
      `SELECT h.stablecoin_id, h.total_tvl_usd, h.snapshot_date, h.coverage_class, h.coverage_confidence,
              h.methodology_version, h.volume_availability_json
       ${stablecoinId ? `, CASE WHEN h.snapshot_date = (
         SELECT updated_at / ${DAY_SECONDS} * ${DAY_SECONDS} - ${WEEK_SECONDS} FROM dex_liquidity
         WHERE stablecoin_id = ? AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}
       ) THEN h.exit_route_summary_json END AS exit_route_summary_json` : ""}
       FROM dex_liquidity d
       CROSS JOIN dex_liquidity_history h
       WHERE ${dexLiquidityPublishedRowFilter("d")}${stablecoinId ? " AND d.stablecoin_id = ?" : ""}
         AND h.stablecoin_id = d.stablecoin_id
         AND h.snapshot_date >= d.updated_at - ${DEX_HISTORY_READ_WINDOW_SEC}
       ORDER BY h.snapshot_date DESC, h.stablecoin_id`,
    )
    .bind(...coinBindings, ...coinBindings);
  const priceRead = db
    .prepare(
      `SELECT stablecoin_id, dex_price_usd, deviation_from_primary_bps, source_pool_count, source_total_tvl, price_sources_json, updated_at FROM dex_prices WHERE 1 = 1${coinFilter}`,
    )
    .bind(...coinBindings);
  const [liquidityReads, deploymentResult, cronRead] = await Promise.all([
    readDexLiquiditySnapshot(db, tableProjection ? [liquidityRead] : [liquidityRead, historyRead, priceRead]),
    tableProjection ? Promise.resolve({ results: [] as DexDeploymentOutcomeRow[] }) : db
      .prepare(
        `SELECT stablecoin_id, chain, contract_address, outcome, provider_set_json, reason,
              observed_pool_count, observed_at, waiver_owner, waiver_reason, waiver_expires_at
         FROM dex_deployment_outcomes
        WHERE 1 = 1${coinFilter}
        ORDER BY stablecoin_id, chain, contract_address`,
      )
      .bind(...coinBindings)
      .all<DexDeploymentOutcomeRow>()
      .catch((err) => {
        if (isMissingTableError(err)) return { results: [] as DexDeploymentOutcomeRow[] };
        throw err;
      }),
    db
      .prepare(
        `SELECT status, metadata
         FROM cron_runs
         WHERE job = 'sync-dex-liquidity'
           AND status IN ('ok', 'degraded', 'error')
           AND COALESCE(CASE WHEN json_valid(metadata)
             THEN json_extract(metadata, '$.persistence.skippedReason') END, '') != 'liquidity-cadence-reuse'
         ORDER BY started_at DESC
         LIMIT 1`,
      )
      .first<DexLiquidityCronRow>()
      .then((value) => ({ kind: "ok" as const, value }))
      .catch((error) => {
        logWorkerEventArgs("api", "warn", "[dex-liquidity] Producer advisory read failed:", toErrorMessage(error));
        return { kind: "unavailable" as const, reason: "dex-advisory-read-failed" as const };
      }),
  ]);
  const [result, histResult = { results: [] as DexHistoryRow[] }, priceResult = { results: [] as DexPriceRow[] }] = liquidityReads as [
    D1Result<DexLiquidityRow & { publication_generation_id: string | null; projection_total_count?: number }>,
    D1Result<DexHistoryRow>?,
    D1Result<DexPriceRow>?,
  ];
  const latestCron = cronRead.kind === "ok" ? cronRead.value : null;
  const advisoryUnavailableReason = cronRead.kind === "unavailable" ? cronRead.reason : null;
  const advisoryUnavailableWarning = advisoryUnavailableReason
    ? '199 - "DEX producer advisory unavailable (dex-advisory-read-failed)"'
    : null;

  const dexPriceById = new Map<string, DexPriceRow>();
  for (const row of priceResult.results ?? []) {
    dexPriceById.set(row.stablecoin_id, row);
  }

  // Build historical TVL lookup: stablecoin_id → sorted snapshots (newest first).
  // Rows arrive date-ordered (newest first) from per-coin bounded windows.
  const histByCoin = new Map<string, DexHistoryRow[]>();
  for (const row of histResult.results ?? []) {
    const arr = histByCoin.get(row.stablecoin_id) ?? [];
    arr.push(row);
    histByCoin.set(row.stablecoin_id, arr);
  }

  const nowSec = clock();
  const deploymentCoverageById = buildDexDeploymentCoverage(deploymentResult.results ?? [], nowSec);
  const { day: trend24hToleranceSec, week: trend7dToleranceSec } = getDexLiquidityTrendTolerances();
  // A missing coin still carries the census selected in the same SQL snapshot.
  const selectedRows = result.results ?? [];
  // List projections carry the active roster and the global row. A coin read stays
  // available for frozen detail pages.
  const rows = selectedRows.filter((row) => row.stablecoin_id != null
    && (stablecoinId != null || row.stablecoin_id === "__global__" || WORKER_ACTIVE_IDS.has(row.stablecoin_id)));
  const cacheControl = advisoryUnavailableReason ? CACHE_PROFILES.noStore : CACHE_PROFILES.custom;
  // Cohort freshness follows the newest published producer row, as before the
  // compact projections. Individual rows retain their own clocks and warnings.
  const datasetUpdatedAt = rows.length > 0 ? Math.max(...rows.map((row) => row.updated_at)) : null;
  const headers: Record<string, string> = datasetUpdatedAt != null
    ? addFreshnessHeaders(
        cacheControl,
        datasetUpdatedAt,
        API_FRESHNESS_MAX_AGE_SEC.dexLiquidity,
        { cacheValidUntil: dexTvlCacheValidUntil(nowSec) },
      )
    : stablecoinId ? { "Cache-Control": CACHE_PROFILES.noStore } : buildCronFreshnessHeaders(
        await getLatestSuccessfulCronTimestampResult(db, "sync-dex-liquidity"),
        API_FRESHNESS_MAX_AGE_SEC.dexLiquidity,
        cacheControl,
        { cacheValidUntil: dexTvlCacheValidUntil(nowSec) },
      );
  if (tableProjection) {
    const table: DexLiquidityTableMap = {};
    for (const row of rows) {
      let unavailableReason: "invalid-coverage-evidence" | null = null;
      try { normalizeDexLiquidityEvidence(row); } catch { unavailableReason = "invalid-coverage-evidence"; }
      table[row.stablecoin_id] = {
        liquidityScore: unavailableReason ? null : row.liquidity_score,
        warning: [addFreshnessHeaders({}, row.updated_at, API_FRESHNESS_MAX_AGE_SEC.dexLiquidity).Warning, advisoryUnavailableWarning, buildDexLiquidityWarning(latestCron,
          row.stablecoin_id === "__global__" ? { scope: "global" } : { scope: "coin", stablecoinId: row.stablecoin_id },
        )].filter(Boolean).join(", ") || null,
        unavailableReason,
        advisoryUnavailableReason,
        updatedAt: row.updated_at,
        methodologyVersion: row.methodology_version,
      };
    }
    const warning = advisoryUnavailableWarning ?? buildDexLiquidityWarning(latestCron, { scope: "global" });
    if (warning) headers.Warning = [headers.Warning, warning].filter(Boolean).join(", ");
    return jsonResponseWithHeaders(table, headers);
  }

  // Normalizers intentionally retain raw diagnostic fields until wire-schema admission.
  const map: Record<string, unknown> = {};
  let coinUnavailableReason: "invalid-coverage-evidence" | null = null;
  let earliestClockedNavRemainingSec: number | null = null;
  for (const row of rows) {
    const id = row.stablecoin_id;
    const currentTvl = row.total_tvl_usd;

    const history = histByCoin.get(id) ?? [];
    const volumeRecord = parseDexVolumeAvailabilityRecord(row.volume_availability_json);
    const observedAt = getDexTvlObservedAt(volumeRecord, nowSec);
    const baseline24h = selectObservedTrendBaseline(history, observedAt, 86_400, trend24hToleranceSec, row.methodology_version);
    const baseline7d = selectObservedTrendBaseline(history, observedAt, 7 * 86_400, trend7dToleranceSec, row.methodology_version);
    const tvlChange24h = baseline24h
      ? ((currentTvl - baseline24h.total_tvl_usd) / baseline24h.total_tvl_usd) * 100
      : null;
    const tvlChange7d = baseline7d ? ((currentTvl - baseline7d.total_tvl_usd) / baseline7d.total_tvl_usd) * 100 : null;

    // Prices are a separate publication; liquidity's clock cannot admit them.
    const priceRow = dexPriceById.get(id);
    const {
      pricePayload,
      priceAgeSeconds,
      priceMaxAgeSec,
      unavailableReason: priceUnavailableReason,
      clockedCurveNav,
      priceRemainingSec,
      quotePublishedAtSec,
      clockedCurveNavPoolIds,
    } = admitDexPriceRow(priceRow, row.updated_at, nowSec, `dex-liquidity:${id}:price_sources_json`);
    const dexPrice = priceUnavailableReason == null ? priceRow : undefined;
    const recordClockedNavRemaining = (remainingSec: number) => {
      earliestClockedNavRemainingSec = earliestClockedNavRemainingSec == null
        ? remainingSec
        : Math.min(earliestClockedNavRemainingSec, remainingSec);
    };
    if (clockedCurveNav && priceUnavailableReason == null && priceRemainingSec != null) {
      recordClockedNavRemaining(priceRemainingSec);
    }
    let evidence: NormalizedDexLiquidityEvidence | null = null;
    try {
      evidence = normalizeDexLiquidityEvidence(row);
    } catch (error) {
      logWorkerEventArgs("api", "error", `[dex-liquidity] Quarantining malformed evidence row for ${id}:`, error);
    }
    if (id === stablecoinId) coinUnavailableReason = evidence == null ? "invalid-coverage-evidence" : null;
    const withholdTvl = evidence == null && nowSec >= DEX_TVL_NULL_EFFECTIVE_SEC;
    const scoreDetails = normalizeDexScoreDetails(
      row.score_components_json,
      `dex-liquidity:${id}:score_components_json`,
    );

    const normalizedTopPools = normalizeTopPools(
      row.top_pools_json,
      `dex-liquidity:${id}:top_pools_json`,
      {
        nowSec,
        publicationUpdatedAt: priceUnavailableReason === "publication-mismatch"
          ? row.updated_at
          : (priceRow?.updated_at ?? row.updated_at),
        quotePublishedAtSec,
        parentHasPriceRow: priceRow != null && priceUnavailableReason !== "publication-mismatch",
        parentClockedNav: clockedCurveNav,
        parentClockedNavUnavailable: clockedCurveNav && priceUnavailableReason != null,
        parentClockedNavPoolIds: clockedCurveNavPoolIds,
        onClockedNavRemainingSec: recordClockedNavRemaining,
      },
    );
    const parseOk = normalizedTopPools !== null;
    const topPools = normalizedTopPools ?? [];
    const inferred7dMeasured =
      parseOk && (
        topPools.length === 0 ||
        topPools.every((pool) => typeof pool.volumeUsd7d === "number" && Number.isFinite(pool.volumeUsd7d))
      );
    const totalVolume7dMeasured = row.total_volume_7d_measured != null
      ? row.total_volume_7d_measured === 1
      : inferred7dMeasured;
    // DEC-19 availability record (migration 0249). Legacy rows keep today's
    // numbers with unrecorded completeness; recorded non-complete windows
    // publish no measured total.
    const volume24h = readStoredDexVolumeWindow(row.total_volume_24h_usd, volumeRecord, "24h");
    const volume7d = readStoredDexVolumeWindow(row.total_volume_7d_usd, volumeRecord, "7d", totalVolume7dMeasured);

    const weeklyExitRouteBaselines = stablecoinId && evidence && scoreDetails.exitRouteObservations?.length
      ? comparableWeeklyExitBaselines(stablecoinId, scoreDetails, row.methodology_version, row.updated_at,
          history.find((point) => point.snapshot_date === bucketUnixSecondsToUtcDay(row.updated_at) - WEEK_SECONDS))
      : [];
    map[id] = {
      unavailableReason: evidence == null ? "invalid-coverage-evidence" : null,
      advisoryUnavailableReason,
      warning: [addFreshnessHeaders({}, row.updated_at, API_FRESHNESS_MAX_AGE_SEC.dexLiquidity).Warning, advisoryUnavailableWarning, buildDexLiquidityWarning(
        latestCron,
        id === "__global__" ? { scope: "global" } : { scope: "coin", stablecoinId: id },
      )]
        .filter(Boolean).join(", ") || null,
      totalTvlUsd: withholdTvl ? null : currentTvl,
      totalVolume24hUsd: volume24h.measuredUsd,
      totalVolume7dUsd: volume7d.measuredUsd,
      ...(volume24h.availability ? { volume24hAvailability: volume24h.availability } : {}),
      ...(volume7d.availability ? { volume7dAvailability: volume7d.availability } : {}),
      poolCount: row.pool_count,
      pairCount: row.pair_count,
      chainCount: row.chain_count,
      protocolTvl: safeJsonParse<Record<string, number>>(
        row.protocol_tvl_json,
        {},
        `dex-liquidity:${id}:protocol_tvl_json`,
      ),
      chainTvl: safeJsonParse<Record<string, number>>(row.chain_tvl_json, {}, `dex-liquidity:${id}:chain_tvl_json`),
      topPools,
      liquidityScore: evidence == null ? null : row.liquidity_score,
      // The reason comes from whoever nulled the score: this publisher's
      // quarantine, else the producer's decision. Swap-state NR is carried in
      // effectiveDepth.reason so strict clients can still read the legacy enum.
      liquidityScoreUnavailableReason: evidence == null
        ? "invalid-coverage-evidence"
        : row.liquidity_score == null && scoreDetails.liquidityScoreUnavailableReason !== "swap-availability-unverified"
          ? scoreDetails.liquidityScoreUnavailableReason : null,
      concentrationHhi: row.concentration_hhi,
      depthStability: row.depth_stability,
      // A trend needs two trend-bearing observations: a zero-pool placeholder is
      // unobserved depth, not a measured total loss.
      tvlChange24h: evidence?.trendworthy === true && tvlChange24h != null ? Math.round(tvlChange24h * 100) / 100 : null,
      tvlChange7d: evidence?.trendworthy === true && tvlChange7d != null ? Math.round(tvlChange7d * 100) / 100 : null,
      updatedAt: row.updated_at,
      dexPriceUpdatedAt: priceRow && Number.isFinite(priceRow.updated_at) && priceRow.updated_at >= 0
        ? priceRow.updated_at : null,
      dexPriceAgeSeconds: priceAgeSeconds,
      dexPriceMaxAgeSec: priceMaxAgeSec,
      dexPriceUnavailableReason: priceUnavailableReason,
      dexPriceUsd: dexPrice?.dex_price_usd ?? null,
      dexDeviationBps: dexPrice?.deviation_from_primary_bps ?? null,
      priceSourceCount: dexPrice?.source_pool_count ?? null,
      priceSourceTvl: dexPrice?.source_total_tvl ?? null,
      priceSources: (dexPrice ? getDexPriceSourceEntries(pricePayload, "display") : null) as DexLiquidityData["priceSources"],
      effectiveTvlUsd: withholdTvl ? null : evidence?.effectiveTvlUsd ?? row.effective_tvl_usd ?? 0,
      ...(evidence && scoreDetails.effectiveDepth ? { effectiveDepth: scoreDetails.effectiveDepth } : {}),
      avgPoolStress: row.avg_pool_stress ?? null,
      weightedBalanceRatio: row.weighted_balance_ratio ?? null,
      organicFraction: row.organic_fraction ?? null,
      durabilityScore: row.durability_score ?? null,
      coverageClass: evidence?.coverageClass ?? null,
      coverageConfidence: evidence?.coverageConfidence ?? null,
      liquidityEvidenceClass: evidence?.liquidityEvidenceClass ?? null,
      hasMeasuredLiquidityEvidence: evidence?.hasMeasuredLiquidityEvidence ?? false,
      trendworthy: evidence?.trendworthy ?? false,
      sourceMix: safeJsonParse<Record<string, { poolCount: number; tvlUsd: number }>>(
        row.source_mix_json,
        {},
        `dex-liquidity:${id}:source_mix_json`,
      ),
      balanceMeasuredTvlUsd: evidence?.balanceMeasuredTvlUsd ?? row.balance_measured_tvl_usd ?? null,
      organicMeasuredTvlUsd: evidence?.organicMeasuredTvlUsd ?? row.organic_measured_tvl_usd ?? null,
      scoreComponents: evidence == null || scoreDetails.effectiveDepth?.coverage === "unavailable"
        ? null : scoreDetails.scoreComponents,
      lockedLiquidityPct: row.locked_liquidity_pct ?? null,
      methodologyVersion: row.methodology_version,
      deploymentCoverage: deploymentCoverageById.get(id) ?? null,
      exitRouteObservations: evidence == null ? null : scoreDetails.exitRouteObservations,
      ...(weeklyExitRouteBaselines?.length ? { weeklyExitRouteBaselines } : {}),
      ...(evidence == null ? {} : { exitRouteObservationCoverage: scoreDetails.exitRouteObservationCoverage }),
    };
  }

  if (earliestClockedNavRemainingSec != null && headers["Cache-Control"]) {
    headers["Cache-Control"] = boundCacheControlMaxAge(headers["Cache-Control"], earliestClockedNavRemainingSec);
  }

  const degradedWarning = advisoryUnavailableWarning ?? buildDexLiquidityWarning(latestCron, { scope: "global" });
  if (degradedWarning) {
    headers.Warning = headers.Warning ? `${headers.Warning}, ${degradedWarning}` : degradedWarning;
  }

  return jsonResponseWithHeaders(stablecoinId ? {
    coins: map,
    projection: {
      stablecoinId,
      generationId: rows[0]?.publication_generation_id ?? null,
      updatedAt: rows[0]?.updated_at ?? null,
      totalCount: selectedRows[0]?.projection_total_count ?? 0,
      unavailableReason: rows.length === 0 ? "row-not-published" : coinUnavailableReason,
    },
  } : map, headers);
};

/**
 * Live liquidity, its history window and live prices come from one D1 batch,
 * so a reader never pairs liquidity from one generation with prices from
 * another while the producer's atomic cutover lands. A not-yet-deployed
 * `dex_prices` table is read as "no prices"; any other failure stays fatal.
 */
async function readDexLiquiditySnapshot(db: D1Database, reads: D1PreparedStatement[]): Promise<D1Result[]> {
  try {
    return await db.batch(reads);
  } catch (err) {
    if (reads.length < 3 || !isMissingTableError(err)) throw err;
    try {
      return await db.batch(reads.slice(0, 2));
    } catch {
      throw err;
    }
  }
}

export async function handleDexLiquidityCoin(db: D1Database, url: URL): Promise<Response> {
  const id = readCoinProjectionId(url);
  return id instanceof Response ? id : handleDexLiquidity(db, id);
}

export async function handleDexLiquidityTable(db: D1Database): Promise<Response> {
  return handleDexLiquidity(db, undefined, true);
}
