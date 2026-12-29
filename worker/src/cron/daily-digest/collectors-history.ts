import { z } from "zod";
import { logWorkerEventArgs } from "../../lib/structured-log";
import type { DigestInputData } from "@shared/types/digest";
import {
  CORE_STABLECOIN_AGGREGATE_UNIVERSE,
  CoreStablecoinAggregateUniverseSchema,
} from "@shared/lib/stablecoins/aggregate-universe";
import { SUPPLY_PERIMETER_CHANGES, getLatestSupplyPerimeterChange, isAmbiguousSupplyPerimeterDay } from "@shared/lib/supply-perimeter-changes";
import { round1 } from "@shared/lib/math";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { getPsiBandStreak, type PsiHistoryPointLike } from "@shared/lib/psi-view-model";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import {
  NON_BLOCKED_DIGEST_SQL_FILTER,
  NON_INTERNAL_DIGEST_SQL_FILTER,
  NON_WEEKLY_DIGEST_SQL_FILTER,
} from "../../lib/digest-sql-filters";
import { isMissingNativeSupplyColumn } from "../../lib/supply-history/native-quantity";

/** Published daily editions only: blocked and internal rows never reached readers. */
const PUBLISHED_DAILY_DIGEST_SQL =
  `(${NON_WEEKLY_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER}) AND (${NON_INTERNAL_DIGEST_SQL_FILTER})`;
import {
  collectorDegraded,
  collectorOk,
  collectorResult,
  logCollectorParseFailure,
  type CollectorContext,
  type CollectorResult,
} from "./collectors-shared";

/**
 * `stability_index_samples.input_snapshot` envelope. Entries stay `unknown`
 * so a malformed element (including a primitive) is filtered individually
 * below without hiding its valid siblings; `id` and `ageDays` are not read.
 */
const PsiContributorSnapshotSchema = z.object({
  contributors: z.array(z.unknown()).optional(),
});

const PsiContributorSchema = z.object({
  symbol: z.string(),
  bps: z.number(),
  mcapUsd: z.number().positive(),
  factor: z.number().nonnegative(),
});

/** Root envelope for `daily_digest.input_data`; each trajectory validates its own fields independently. */
const CrossDayTrendRowSchema = z.record(z.string(), z.unknown());
const CrossDayStabilityIndexSchema = z.object({ score: z.number(), band: z.string() });
const CrossDaySupplyCoverageSchema = z.object({ complete: z.boolean() });
const CrossDayMintBurnFlowsSchema = z.object({ gaugeScore: z.number() });

export async function collectTotalMcapAth(
  ctx: CollectorContext,
): Promise<CollectorResult<DigestInputData["totalMcapAth"]>> {
  try {
    const row = await ctx.db
      .prepare(
        `SELECT CAST(json_extract(input_data, '$.totalMcapUsd') AS REAL) as ath_value, generated_at as ath_date
         FROM daily_digest
         WHERE ${PUBLISHED_DAILY_DIGEST_SQL}
           AND json_extract(input_data, '$.aggregateUniverse') = ?
           AND json_extract(input_data, '$.totalMcapUsd') IS NOT NULL
           AND json_extract(input_data, '$.supplyCoverage.complete') = 1
           AND generated_at >= ?
         ORDER BY CAST(json_extract(input_data, '$.totalMcapUsd') AS REAL) DESC
         LIMIT 1`,
      )
      .bind(CORE_STABLECOIN_AGGREGATE_UNIVERSE, getLatestSupplyPerimeterChange(0, ctx.nowSec) ?? 0)
      .first<{ ath_value: number | null; ath_date: number | null }>();
    if (!row || row.ath_value == null || row.ath_date == null || row.ath_value <= 0) return collectorOk(undefined);
    const dayTs = bucketUnixSecondsToUtcDay(row.ath_date);
    return collectorOk({
      value: row.ath_value,
      date: dayTs,
      daysAgo: Math.max(0, Math.round((ctx.todayTs - dayTs) / DAY_SECONDS)),
    });
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect total mcap ATH:", error);
    return collectorDegraded(undefined, "total-mcap-ath-query");
  }
}

export async function collectPsiContributors(
  ctx: CollectorContext,
): Promise<CollectorResult<DigestInputData["psiContributors"]>> {
  const degradedReasons: string[] = [];
  try {
    const latestSample = await ctx.db
      .prepare("SELECT input_snapshot, stored_at FROM stability_index_samples ORDER BY stored_at DESC LIMIT 1")
      .first<{ input_snapshot: string; stored_at: number }>();
    if (!latestSample || typeof latestSample.input_snapshot !== "string") return collectorOk(undefined);
    // A stale sample's per-coin attribution presented as current is worse
    // than no attribution at all; drop it and record the degradation.
    if (ctx.nowSec - latestSample.stored_at > 2 * HOUR_SECONDS) {
      degradedReasons.push("psi-contributors-stale");
      return collectorResult(undefined, degradedReasons);
    }

    const snapshot = PsiContributorSnapshotSchema.parse(JSON.parse(latestSample.input_snapshot) as unknown);
    if (!snapshot.contributors || snapshot.contributors.length === 0) return collectorOk(undefined);

    return collectorResult(snapshot.contributors
      .flatMap((contributor) => {
        const admitted = PsiContributorSchema.safeParse(contributor);
        return admitted.success ? [admitted.data] : [];
      })
      .map((contributor) => ({
        symbol: contributor.symbol,
        bps: contributor.bps,
        mcapUsd: contributor.mcapUsd,
        marketImpact: round1(((Math.abs(contributor.bps) * contributor.mcapUsd) / 1e9) * contributor.factor),
      }))
      .sort((a, b) => b.marketImpact - a.marketImpact)
      .slice(0, 3), degradedReasons);
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect PSI contributors:", error);
    degradedReasons.push("psi-contributors-query");
    return collectorResult(undefined, degradedReasons);
  }
}

export async function collectHistoricalContext(
  ctx: CollectorContext,
  displayScore: number | null,
  displayBand: string | null,
  currentComputedAt: number | null,
  biggestSupplyChange: DigestInputData["biggestSupplyChange"],
): Promise<CollectorResult<DigestInputData["historicalContext"]>> {
  const degradedReasons: string[] = [];
  try {
    const histDepth = await ctx.db.prepare("SELECT COUNT(*) as cnt FROM stability_index").first<{ cnt: number }>();

    const oldestDigest = await ctx.db
      .prepare(
        `SELECT MIN(generated_at) as oldest FROM daily_digest
         WHERE ${PUBLISHED_DAILY_DIGEST_SQL}
           AND json_extract(input_data, '$.aggregateUniverse') = ?`,
      )
      .bind(CORE_STABLECOIN_AGGREGATE_UNIVERSE)
      .first<{ oldest: number | null }>();
    // The tracking window must measure the same rows the precedent query
    // searches below: a record-low claim cannot span pre-cutover editions that
    // the core-universe comparison never read.
    const digestTrackingDays = oldestDigest?.oldest
      ? Math.round((ctx.todayTs - oldestDigest.oldest) / DAY_SECONDS)
      : 0;

    if (displayScore != null && displayBand && currentComputedAt != null && (histDepth?.cnt ?? 0) > 30) {
      const digestPrecedent = await ctx.db
        .prepare(
          `SELECT generated_at,
                  json_extract(input_data, '$.stabilityIndex.score') as psi_score,
                  json_extract(input_data, '$.stabilityIndex.band') as psi_band
           FROM daily_digest
           WHERE json_extract(input_data, '$.stabilityIndex.score') <= ?
             AND generated_at < ?
             AND ${PUBLISHED_DAILY_DIGEST_SQL}
             AND json_extract(input_data, '$.aggregateUniverse') = ?
           ORDER BY generated_at DESC LIMIT 1`,
        )
        .bind(displayScore, ctx.todayTs, CORE_STABLECOIN_AGGREGATE_UNIVERSE)
        .first<{ generated_at: number; psi_score: number; psi_band: string }>();

      let psiPrecedent: {
        lastSeenDate: number;
        lastSeenDaysAgo: number;
        lastSeenScore: number;
        lastSeenBand: string;
      } | null = null;

      if (digestPrecedent) {
        const dayTs = bucketUnixSecondsToUtcDay(digestPrecedent.generated_at);
        psiPrecedent = {
          lastSeenDate: dayTs,
          lastSeenDaysAgo: Math.round((ctx.todayTs - dayTs) / DAY_SECONDS),
          lastSeenScore: digestPrecedent.psi_score,
          lastSeenBand: digestPrecedent.psi_band,
        };
      }

      const bandHistory = await ctx.db
        .prepare(
          "SELECT computed_at AS date, score, band FROM stability_index WHERE computed_at <= ? ORDER BY computed_at DESC LIMIT 90",
        )
        .bind(currentComputedAt)
        .all<PsiHistoryPointLike>();

      const psiBandStreak = getPsiBandStreak(bandHistory.results ?? [], currentComputedAt, displayBand);

      let supplyMoverContext: NonNullable<DigestInputData["historicalContext"]>["supplyMoverContext"] = null;
      if (biggestSupplyChange) {
        const perimeterChangedAt = Math.max(0, ...SUPPLY_PERIMETER_CHANGES
          .filter((change) => change.stablecoinId === biggestSupplyChange.id && change.changedAt <= ctx.nowSec)
          .map((change) => change.changedAt));
        const athRow = await ctx.db
          .prepare(
            "SELECT circulating_usd AS ath_mcap, snapshot_date FROM supply_history WHERE stablecoin_id = ? AND snapshot_date >= ? ORDER BY circulating_usd DESC LIMIT 1",
          )
          .bind(biggestSupplyChange.id, perimeterChangedAt)
          .first<{ ath_mcap: number | null; snapshot_date: number }>();
        const athDate = athRow?.snapshot_date ?? 0;

        // Precedent windows end before today's window opens, so today's own
        // move cannot be its own record. Token-count change at the window's
        // valuation price is preferred over USD mcap, which moves with price.
        const readLargestChange = (native: boolean) => ctx.db
          .prepare(
            `SELECT s1.snapshot_date, ${native
              ? `CASE WHEN s1.circulating_native IS NOT NULL AND s2.circulating_native IS NOT NULL
                       AND s1.valuation_price_usd > 0
                     THEN ABS((s1.circulating_native - s2.circulating_native) * s1.valuation_price_usd)
                     ELSE ABS(s1.circulating_usd - s2.circulating_usd) END`
              : "ABS(s1.circulating_usd - s2.circulating_usd)"} as abs_change
             FROM supply_history s1
             JOIN supply_history s2
               ON s1.stablecoin_id = s2.stablecoin_id
               AND s2.snapshot_date = s1.snapshot_date - ?
             WHERE s1.stablecoin_id = ? AND s2.snapshot_date >= ? AND s1.snapshot_date <= ?
             ORDER BY abs_change DESC LIMIT 1`,
          )
          .bind(7 * DAY_SECONDS, biggestSupplyChange.id, perimeterChangedAt, ctx.todayTs - 7 * DAY_SECONDS)
          .first<{ snapshot_date: number; abs_change: number }>();
        const largestChangeRow = await readLargestChange(true).catch((error: unknown) => {
          if (isMissingNativeSupplyColumn(error)) return readLargestChange(false);
          throw error;
        });

        if (athRow?.ath_mcap && largestChangeRow
          && ![athDate, largestChangeRow.snapshot_date, largestChangeRow.snapshot_date - 7 * DAY_SECONDS]
            .some((date) => isAmbiguousSupplyPerimeterDay(biggestSupplyChange.id, date))) {
          supplyMoverContext = {
            allTimeHighMcap: athRow.ath_mcap,
            allTimeHighDate: athDate,
            largestWeeklyChange: largestChangeRow.abs_change,
            largestWeeklyChangeDate: largestChangeRow.snapshot_date,
            largestWeeklyChangeDaysAgo: Math.round((ctx.todayTs - largestChangeRow.snapshot_date) / DAY_SECONDS),
          };
        }
      }

      return collectorResult({ psiPrecedent, psiBandStreak, digestTrackingDays, supplyMoverContext }, degradedReasons);
    }
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect historical context:", error);
    degradedReasons.push("historical-context-query");
    return collectorResult(undefined, degradedReasons);
  }
  return collectorResult(undefined, degradedReasons);
}

export async function collectCrossDayTrends(
  ctx: CollectorContext,
): Promise<CollectorResult<DigestInputData["crossDayTrends"]>> {
  const degradedReasons: string[] = [];
  try {
    const rows = await ctx.db
      .prepare(
        `SELECT generated_at, input_data FROM daily_digest
         WHERE generated_at >= ?
           AND ${PUBLISHED_DAILY_DIGEST_SQL}
         ORDER BY generated_at DESC
         LIMIT 21`,
      )
      .bind(ctx.nowSec - 7 * DAY_SECONDS)
      .all<{ generated_at: number; input_data: string }>();

    // One point per UTC day (its latest published edition): a regenerated day
    // must not count twice toward a trajectory or its three-point minimum.
    const seenDays = new Set<number>();
    const entries = (rows.results ?? []).filter((row) => {
      const day = bucketUnixSecondsToUtcDay(row.generated_at);
      if (seenDays.has(day)) return false;
      seenDays.add(day);
      return true;
    }).slice(0, 7);
    const perimeterChangedAt = getLatestSupplyPerimeterChange(ctx.nowSec - 7 * DAY_SECONDS, ctx.nowSec);
    if (entries.length < 3) return collectorOk(undefined);

    const psiTrajectory: { date: string; score: number; band: string }[] = [];
    const mcapTrajectory: { date: string; mcapUsd: number }[] = [];
    const completeCoverageMcapTrajectory: { date: string; mcapUsd: number }[] = [];
    const gaugeTrajectory: { date: string; gaugeScore: number }[] = [];

    for (const row of entries) {
      try {
        const data = CrossDayTrendRowSchema.parse(JSON.parse(row.input_data) as unknown);
        const date = new Date(row.generated_at * 1000).toISOString().slice(0, 10);

        const stabilityIndex = CrossDayStabilityIndexSchema.safeParse(data.stabilityIndex);
        if (stabilityIndex.success) {
          psiTrajectory.push({ date, score: stabilityIndex.data.score, band: stabilityIndex.data.band });
        }
        const comparableSupply = perimeterChangedAt == null || row.generated_at >= perimeterChangedAt;
        const supplyCoverage = CrossDaySupplyCoverageSchema.safeParse(data.supplyCoverage);
        const aggregateUniverse = CoreStablecoinAggregateUniverseSchema.safeParse(data.aggregateUniverse);
        if (comparableSupply && typeof data.totalMcapUsd === "number" && Number.isFinite(data.totalMcapUsd) && supplyCoverage.success && supplyCoverage.data.complete === true) {
          if (aggregateUniverse.success && aggregateUniverse.data === CORE_STABLECOIN_AGGREGATE_UNIVERSE) {
            mcapTrajectory.push({ date, mcapUsd: data.totalMcapUsd });
          } else if (data.aggregateUniverse == null) {
            completeCoverageMcapTrajectory.push({ date, mcapUsd: data.totalMcapUsd });
          }
        }
        const mintBurnFlows = CrossDayMintBurnFlowsSchema.safeParse(data.mintBurnFlows);
        if (mintBurnFlows.success) {
          gaugeTrajectory.push({ date, gaugeScore: mintBurnFlows.data.gaugeScore });
        }
      } catch (error) {
        degradedReasons.push("cross-day-trend-input-json");
        logCollectorParseFailure("cross-day-trends", "input_data", error, { generatedAt: row.generated_at });
      }
    }

    psiTrajectory.reverse();
    if (mcapTrajectory.length === 0) {
      mcapTrajectory.push(...completeCoverageMcapTrajectory);
    }
    mcapTrajectory.reverse();
    gaugeTrajectory.reverse();

    return collectorResult({
      psiTrajectory,
      mcapTrajectory,
      gaugeTrajectory: gaugeTrajectory.length >= 3 ? gaugeTrajectory : null,
    }, degradedReasons);
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect cross-day trends:", error);
    degradedReasons.push("cross-day-trends-query");
    return collectorResult(undefined, degradedReasons);
  }
}
