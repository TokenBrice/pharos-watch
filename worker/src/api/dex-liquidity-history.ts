import { handleStablecoinHistoryRequest } from "../lib/api-history";
import { buildCronFreshnessHeaders, getLatestSuccessfulCronTimestampResult } from "../lib/api-freshness";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { dexTvlCacheValidUntil } from "../lib/dex-liquidity-response";
import { normalizeDexLiquidityEvidence, type DexLiquidityRow, type NormalizedDexLiquidityEvidence } from "../lib/dex-liquidity";
import { parseDexHistoryRouteSummary } from "../lib/dex-history-routes";
import { STABLECOIN_HISTORY_QUERY_CONTRACTS } from "@shared/lib/api-query-history";
import { parseDexVolumeAvailabilityRecord, readStoredDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import { matchReviewedDexHistoryDisposition } from "@shared/data/dex-liquidity/reviewed-history-dispositions";
import { logWorkerEventArgs } from "../lib/structured-log";
import { unixNowSec } from "@shared/lib/time-constants";

type LiquidityHistoryRow = Pick<
  DexLiquidityRow,
  | "total_tvl_usd"
  | "coverage_class"
  | "coverage_confidence"
> & {
  stablecoin_id: string;
  total_volume_24h_usd: number;
  liquidity_score: number | null;
  snapshot_date: number;
  methodology_version: string;
  exit_route_summary_json: string | null;
  /** Migration 0249; NULL marks a legacy snapshot whose completeness was never recorded. */
  volume_availability_json?: string | null;
};

async function handleLiquidityHistory(db: D1Database, url: URL, includeRouteSummary: boolean, clock = unixNowSec): Promise<Response> {
    const cacheValidUntil = dexTvlCacheValidUntil(clock());
    const withholdInvalidTvl = cacheValidUntil === undefined;
    return handleStablecoinHistoryRequest(db, url, {
      query: STABLECOIN_HISTORY_QUERY_CONTRACTS.dexLiquidity,
      cacheControl: CACHE_PROFILES.slow,
      fetchRows: async ({ db: database, stablecoinId, cutoff }) => {
        const result = await database
          .prepare(
            `SELECT stablecoin_id, total_tvl_usd, total_volume_24h_usd, liquidity_score, snapshot_date,
                  coverage_class, coverage_confidence, methodology_version
                  , ${includeRouteSummary ? "exit_route_summary_json" : "NULL AS exit_route_summary_json"}, volume_availability_json
           FROM dex_liquidity_history
           WHERE stablecoin_id = ? AND snapshot_date >= ?
           ORDER BY snapshot_date ASC`,
          )
          .bind(stablecoinId, cutoff)
          .all<LiquidityHistoryRow>();
        return result.results ?? [];
      },
      mapRow: (row) => {
        let evidence: NormalizedDexLiquidityEvidence | null = null;
        try {
          evidence = normalizeDexLiquidityEvidence(row);
        } catch (error) {
          logWorkerEventArgs("api", "error", `[dex-liquidity-history] Quarantining malformed evidence at ${row.snapshot_date}:`, error);
        }
        // Legacy snapshots keep their historical number with unknown
        // completeness (no availability emitted); recorded non-complete days
        // publish null beside their availability record.
        const volume24h = readStoredDexVolumeWindow(
          row.total_volume_24h_usd,
          parseDexVolumeAvailabilityRecord(row.volume_availability_json),
          "24h",
        );

        let reviewedDisposition: {
          disposition: "quarantine" | "annotate";
          cause: "valuation-fault" | "synthetic-source" | "collection-gap";
          reason: string;
        } | undefined;
        let quarantineWithheld = false;
        if (evidence != null) {
          const match = matchReviewedDexHistoryDisposition(
            row.stablecoin_id,
            row.snapshot_date,
            row.total_tvl_usd,
            row.methodology_version,
          );
          if (match.status === "fingerprint-mismatch") {
            logWorkerEventArgs(
              "api",
              "warn",
              `[dex-liquidity-history] Reviewed disposition fingerprint mismatch for ${row.stablecoin_id} at ${row.snapshot_date}:`,
              {
                expectedTvlUsd: match.entry.storedTvlUsd,
                actualTvlUsd: match.actualTvlUsd,
                expectedMethodologyVersion: match.entry.methodologyVersion,
                actualMethodologyVersion: match.actualMethodologyVersion,
              },
            );
          } else if (match.status === "matched") {
            reviewedDisposition = {
              disposition: match.entry.disposition,
              cause: match.entry.cause,
              reason: match.entry.reason,
            };
            quarantineWithheld = match.entry.disposition === "quarantine" && withholdInvalidTvl;
          }
        }

        const unavailableReason =
          evidence == null
            ? "invalid-coverage-evidence"
            : quarantineWithheld
              ? "reviewed-valuation-fault"
              : null;

        return {
          tvl: (evidence == null && withholdInvalidTvl) || quarantineWithheld ? null : row.total_tvl_usd,
          volume24h: volume24h.measuredUsd,
          ...(volume24h.availability ? { volume24hAvailability: volume24h.availability } : {}),
          score: evidence == null || quarantineWithheld ? null : row.liquidity_score,
          date: row.snapshot_date,
          unavailableReason,
          ...(reviewedDisposition ? { reviewedDisposition } : {}),
          coverageClass: evidence?.coverageClass ?? null,
          coverageConfidence: evidence?.coverageConfidence ?? null,
          liquidityEvidenceClass: evidence?.liquidityEvidenceClass ?? null,
          hasMeasuredLiquidityEvidence: evidence?.hasMeasuredLiquidityEvidence ?? false,
          trendworthy: quarantineWithheld ? false : (evidence?.trendworthy ?? false),
          methodologyVersion: row.methodology_version,
          ...(evidence == null || quarantineWithheld ? {} : parseDexHistoryRouteSummary(row.exit_route_summary_json ?? null)),
        };
      },
      // `sync-dex-liquidity` reconciles today's snapshot row on every confirmed run,
      // so the served history is dated by that producer, never by the request.
      buildHeaders: async ({ db: database }) => buildCronFreshnessHeaders(
        await getLatestSuccessfulCronTimestampResult(database, "sync-dex-liquidity"),
        API_FRESHNESS_MAX_AGE_SEC.dexLiquidity,
        CACHE_PROFILES.slow,
        { cacheValidUntil },
      ),
    });
}

export const handleDexLiquidityHistory = (db: D1Database, url: URL, clock?: () => number): Promise<Response> =>
  handleLiquidityHistory(db, url, true, clock);

/** The detail TVL chart does not consume multi-megabyte executable-route evidence. */
export const handleDexLiquidityChartHistory = (db: D1Database, url: URL, clock?: () => number): Promise<Response> =>
  handleLiquidityHistory(db, url, false, clock);
