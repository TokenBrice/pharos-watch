import { projectV9CompactPartialEvidence, projectV9EvidencePillars } from "@shared/types/safety-score-v9-causes";
import { logWorkerEventArgs } from "../../lib/structured-log";
import type { DigestInputData, DigestRedemptionBackstopContext } from "@shared/types/digest";
import { round1 } from "@shared/lib/math";
import { yieldExposureRank } from "../digest/editorial/yield-exposure";
import { selectInvestmentWarningSignals } from "@shared/lib/yield-warning-signals";
import { getCirculatingRawOrNull, isOutageFallbackCarry } from "@shared/lib/supply";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { DEWS_SIGNAL_LABELS, type DewsSignalKey } from "@shared/lib/dews-config";
import { THREAT_BAND_ORDER, isDewsAlertBand, isThreatBand } from "@shared/lib/classification/risk";
import type { SafetyScoreV9PublicationIdentity } from "@shared/types/safety-score-publication";
import {
  safetyScoreHistoryIdentityFromV2Row,
  type SafetyScoreHistoryV2Row,
} from "../../lib/safety-score-history-v2";
import { loadActiveSafetyScoreCohort, type ActiveSafetyScoreCohort } from "../../lib/safety-score-active-source";
import { digestSafetyContextFromSource } from "../../lib/digest-safety-context";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { isTrailingSevenDayReturn } from "../../lib/yield-utils";
import {
  collectorDegraded,
  collectorOk,
  collectorResult,
  logCollectorParseFailure,
  type CollectorContext,
  type CanonicalSafetyGradeRow,
  type CollectorResult,
  type SafetyScoresResult,
} from "./collectors-shared";
import { unwrapStressSignalsEnvelope } from "@shared/lib/stress-signals-envelope";
import { DEWS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { loadPublishedStressSignalGeneration } from "../../lib/stress-signals-current-rows";
import { logWorkerEvent } from "../../lib/structured-log";
import { YIELD_SERVED_CACHE_KEY_SQL, YIELD_SERVED_GENERATION_SQL } from "../../lib/yield-rankings-coin-cache";
import { loadRedemptionBackstopSnapshot } from "../../lib/redemption-backstops-store";
import { projectMentoMarketPhase } from "../../lib/redemption-backstop-capacity/mento-phase";

const dewsSignalLabel = (key: string): string =>
  key in DEWS_SIGNAL_LABELS ? DEWS_SIGNAL_LABELS[key as DewsSignalKey].toLowerCase() : key;

/**
 * The band-change driver is the signal that moved most in the change's
 * direction since the prior generation, not today's loudest standing signal.
 * Without prior signals the loudest current signal is the only honest proxy.
 */
function selectBandChangeDriver(
  today: Record<string, { value: number; available: boolean }>,
  prior: Record<string, { value: number; available: boolean }> | null,
  worsening: boolean,
): { topDriver: string; driverDelta: number | null } {
  let best: { key: string; delta: number } | null = null;
  for (const [key, signal] of Object.entries(prior ? today : {})) {
    const before = prior?.[key];
    if (!signal.available || !before?.available || !Number.isFinite(signal.value) || !Number.isFinite(before.value)) continue;
    const delta = signal.value - before.value;
    if (!best || (worsening ? delta > best.delta : delta < best.delta)) best = { key, delta };
  }
  if (best) return { topDriver: dewsSignalLabel(best.key), driverDelta: round1(best.delta) };
  let loudest: { key: string; value: number } | null = null;
  for (const [key, signal] of Object.entries(today)) {
    if (signal.available && (!loudest || signal.value > loudest.value)) loudest = { key, value: signal.value };
  }
  return { topDriver: loudest ? dewsSignalLabel(loudest.key) : "unknown", driverDelta: null };
}

function parseStressSignalsMap(signalsJson: string): Record<string, { value: number; available: boolean }> {
  const parsed = JSON.parse(signalsJson) as unknown;
  const unwrapped = unwrapStressSignalsEnvelope(parsed);
  return (unwrapped?.signals ?? {}) as Record<string, { value: number; available: boolean }>;
}

function projectV9Pillar(
  pillar: {
    score: number | null;
    evidenceLevel: string;
    freshness: string;
    reasons: readonly { code: string; message: string }[];
  },
) {
  return {
    score: pillar.score,
    evidenceLevel: pillar.evidenceLevel,
    freshness: pillar.freshness,
    reasons: pillar.reasons.map((reason) => ({ code: reason.code, message: reason.message })),
  };
}

function projectV9Cap(
  cap: { kind: string; limit: number; reason: string; binding: boolean },
) {
  return {
    kind: cap.kind,
    limit: cap.limit,
    reason: cap.reason,
    binding: cap.binding,
  };
}

export async function collectSafetyScores(
  ctx: CollectorContext,
  mentionedSymbols: Set<string>,
  /** The run's single cohort read, shared with flight-to-quality classification. */
  preloaded?: ActiveSafetyScoreCohort,
): Promise<CollectorResult<SafetyScoresResult>> {
  try {
    const source = preloaded ?? await loadActiveSafetyScoreCohort(ctx.db);
    const safetyContext = digestSafetyContextFromSource(source, ctx.nowSec);
    if (source.kind !== "v9" || safetyContext.status !== "available") {
      logWorkerEventArgs("handler", "error",
        `[daily-digest] Canonical Safety Score V9 unavailable (${safetyContext.reason}): ${source.kind !== "v9" ? source.detail : "accepted publication exceeds the consumer budget"}`,
      );
      return collectorDegraded({
        safetyScores: undefined,
        safetyGrades: undefined,
        safetyIdentity: undefined,
        safetyContext,
      }, "safety-canonical-snapshot");
    }

    const allGrades: CanonicalSafetyGradeRow[] = source.snapshot.cards
      .filter((card) => ctx.trackedStablecoinIds.has(card.id) && !isTokenizedFundId(card.id))
      .flatMap((card) => {
        if (card.ratingStatus === "pipeline-gap" || card.grade === null) return [];
        const pillars = projectV9EvidencePillars(card.pillars, card.scoreTrace.aggregation?.pricedUnknownPillars);
        return [{
        id: card.id,
        symbol: ctx.stablecoinAssetById.get(card.id)?.symbol ?? card.id,
        grade: card.grade,
        score: card.score,
        ratingStatus: card.ratingStatus,
        partialEvidence: projectV9CompactPartialEvidence(card.partialEvidence),
        pillars: {
          backing: { ...projectV9Pillar(card.pillars.backing), ...pillars.backing },
          exit: { ...projectV9Pillar(card.pillars.exit), ...pillars.exit },
          control: { ...projectV9Pillar(card.pillars.control), ...pillars.control },
        },
        reasonCodes: [...card.reasonCodes],
        caps: card.caps.map(projectV9Cap),
        bindingCap: card.bindingCap ? projectV9Cap(card.bindingCap) : null,
      }]; });

    const mentionedCoinGrades = allGrades.filter((grade) => mentionedSymbols.has(grade.symbol));
    const reportCoins = [...mentionedCoinGrades];
    const reportIds = new Set(reportCoins.map((grade) => grade.id));
    const worstGraded = allGrades
      .filter((grade) => {
        const mcapUsd = ctx.mcapById.get(grade.id);
        return !reportIds.has(grade.id) && mcapUsd !== undefined && mcapUsd > 10_000_000;
      })
      .filter((grade) => grade.score !== null)
      .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
      .slice(0, 3);
    for (const grade of worstGraded) {
      if (!reportIds.has(grade.id)) {
        reportCoins.push(grade);
        reportIds.add(grade.id);
      }
    }
    const fRated = allGrades.filter(
      (grade) => {
        const mcapUsd = ctx.mcapById.get(grade.id);
        return grade.grade === "F" && !reportIds.has(grade.id) && mcapUsd !== undefined && mcapUsd > 10_000_000;
      },
    );
    for (const grade of fRated) {
      reportCoins.push(grade);
      reportIds.add(grade.id);
    }

    const gradeDistribution: Record<string, number> = {};
    for (const grade of allGrades) {
      gradeDistribution[grade.grade] = (gradeDistribution[grade.grade] ?? 0) + 1;
    }
    return collectorOk({
      safetyScores: {
        model: "v9",
        mentionedCoins: reportCoins.map((grade) => ({
          stablecoinId: grade.id,
          symbol: grade.symbol,
          grade: grade.grade,
          score: grade.score,
          ratingStatus: grade.ratingStatus,
          partialEvidence: grade.partialEvidence,
          pillars: grade.pillars,
          reasonCodes: grade.reasonCodes,
          caps: grade.caps,
          bindingCap: grade.bindingCap,
        })),
        gradeDistribution,
        provenance: {
          ...source.snapshot.safetyScoreIdentity,
          publishedAt: source.snapshot.updatedAt,
        },
      },
      safetyGrades: allGrades,
      safetyIdentity: source.snapshot.safetyScoreIdentity,
      safetyContext,
    });
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to load canonical safety scores:", error);
    return collectorDegraded({
      safetyScores: undefined,
      safetyGrades: undefined,
      safetyIdentity: undefined,
      safetyContext: {
        status: "unavailable",
        expectedModel: "v9",
        identity: null,
        publishedAt: null,
        reason: "source-load-failed",
      },
    }, "safety-canonical-snapshot");
  }
}

export async function collectDewsStress(
  ctx: CollectorContext,
): Promise<CollectorResult<DigestInputData["dewsStress"]>> {
  const degradedReasons: string[] = [];
  try {
    const publishedDews = await loadPublishedStressSignalGeneration(ctx.db, ctx.nowSec);
    if (publishedDews.status !== "ok") {
      degradedReasons.push("dews-published-generation");
      logWorkerEvent({
        scope: "lib",
        level: "error",
        event: "daily_digest.dews_generation_unavailable",
        job: "daily-digest",
        message: "Published DEWS generation unavailable",
        metadata: { reason: publishedDews.reason },
      });
      return collectorResult(undefined, degradedReasons);
    }
    // The digest is a current-only consumer: an accepted generation past the
    // shared DEWS budget is unavailable, not today's distribution. Without this
    // gate a stalled compute-dews republished an arbitrarily old generation as
    // current and compared it with the day before as a "last 24h" change.
    if (ctx.nowSec - publishedDews.computedAt > DEWS_GENERATION_CONSUMER_MAX_AGE_SEC) {
      degradedReasons.push("dews-published-generation");
      logWorkerEvent({
        scope: "lib",
        level: "error",
        event: "daily_digest.dews_generation_stale",
        job: "daily-digest",
        message: "Published DEWS generation past the consumer budget",
        metadata: { computedAt: publishedDews.computedAt, ageSec: ctx.nowSec - publishedDews.computedAt },
      });
      return collectorResult(undefined, degradedReasons);
    }

    const todayRows = publishedDews.rows.filter((row) => ctx.trackedStablecoinIds.has(row.stablecoin_id));
    if (todayRows.length > 0) {
      // Each coin's newest published reading 24 hours ago. The day's close would hide a change
      // between a digest and midnight. A scored coin stores a row at least every third run, so
      // an older row belongs to a coin that was not scored at that time.
      const dayAgo = ctx.nowSec - DAY_SECONDS;
      const yesterdayDews = await ctx.db
        .prepare(`SELECT stablecoin_id, computed_at, score, band FROM stress_signals
          JOIN surface_publication_generations publication
            ON publication.surface = 'dews'
           AND publication.generation_id = 'dews:' || CAST(stress_signals.computed_at AS TEXT)
           AND publication.state = 'published'
         WHERE computed_at BETWEEN ? AND ? ORDER BY computed_at`)
        .bind(dayAgo - 3 * CRON_INTERVALS["compute-dews"], dayAgo)
        .all<{ stablecoin_id: string; computed_at: number; score: number; band: string }>();

      const yesterdayMap = new Map((yesterdayDews.results ?? [])
        .filter((row) => ctx.trackedStablecoinIds.has(row.stablecoin_id))
        .map((row) => [row.stablecoin_id, row]));
      const initCounts = () => ({ calm: 0, watch: 0, alert: 0, warning: 0, danger: 0 });
      const bandCounts = initCounts();
      // An absent prior generation is unavailable, not a day on which every
      // tracked coin was CALM: publish null rather than a zeroed distribution.
      const yesterdayBandCounts = yesterdayMap.size > 0 ? initCounts() : null;
      const comparedCount = todayRows.filter((row) => yesterdayMap.has(row.stablecoin_id)).length;

      for (const row of todayRows) {
        const key = row.band.toLowerCase() as keyof typeof bandCounts;
        if (key in bandCounts) bandCounts[key]++;
      }
      for (const row of yesterdayMap.values()) {
        const key = row.band.toLowerCase() as keyof typeof bandCounts;
        if (yesterdayBandCounts && key in yesterdayBandCounts) yesterdayBandCounts[key]++;
      }

      let alertPlusMcapUsd = 0;
      let observedCount = 0;
      let unavailableCount = 0;
      const carriedIds: string[] = [];
      for (const row of todayRows) {
        if (!isDewsAlertBand(row.band)) continue;
        const coin = ctx.stablecoinAssetById.get(row.stablecoin_id);
        const supply = coin ? getCirculatingRawOrNull(coin) : null;
        if (supply === null) {
          unavailableCount++;
        } else if (coin && isOutageFallbackCarry(coin)) {
          // An outage restore is a published weight, not this run's observation (R6).
          carriedIds.push(coin.id);
        } else {
          observedCount++;
          alertPlusMcapUsd += supply;
        }
      }

      const bandChanges: (NonNullable<DigestInputData["dewsStress"]>["bandChanges"][number] & { rankDelta: number })[] = [];
      const qualityReasons: string[] = comparedCount === 0 ? ["dews-prior-readings-unavailable"] : [];
      let bandChangeCount = 0;
      const malformedSignalsReason = "dews-stress-signals-json";
      const readSignals = (json: string | null, stablecoinId: string) => {
        if (json == null) return null;
        try {
          return parseStressSignalsMap(json);
        } catch (error) {
          degradedReasons.push(malformedSignalsReason);
          logCollectorParseFailure("dews-stress", "signals_json", error, { stablecoinId });
          return null;
        }
      };

      const rankOf = (band: string) => isThreatBand(band) ? THREAT_BAND_ORDER[band] : 0;
      const changedIds = todayRows.flatMap((row) => {
        const yesterday = yesterdayMap.get(row.stablecoin_id);
        return yesterday && rankOf(yesterday.band) !== rankOf(row.band) ? [row.stablecoin_id] : [];
      });
      // Prior signal vectors only for rank changes: the driver is the largest
      // move, and loading every coin's vector would carry unused bytes.
      const priorSignalsById = new Map<string, string | null>();
      if (changedIds.length > 0) {
        try {
          const prior = await ctx.db
            .prepare("SELECT stablecoin_id, signals_json FROM stress_signals WHERE (stablecoin_id, computed_at) IN (SELECT key, value FROM json_each(?))")
            .bind(JSON.stringify(Object.fromEntries(changedIds.map((id) => [id, yesterdayMap.get(id)?.computed_at]))))
            .all<{ stablecoin_id: string; signals_json?: string | null }>();
          for (const row of prior.results ?? []) priorSignalsById.set(row.stablecoin_id, row.signals_json ?? null);
        } catch (error) {
          qualityReasons.push("dews-prior-signals-unavailable");
          logWorkerEventArgs("handler", "warn", "[daily-digest] Failed to read prior DEWS signals:", error);
        }
      }

      for (const today of todayRows) {
        const yesterday = yesterdayMap.get(today.stablecoin_id);
        if (!yesterday || yesterday.band === today.band) continue;
        const yesterdayRank = rankOf(yesterday.band);
        const todayRank = rankOf(today.band);
        if (yesterdayRank === todayRank) continue;
        bandChangeCount++;

        const todaySignals = readSignals(today.signals_json, today.stablecoin_id);
        const priorSignals = readSignals(priorSignalsById.get(today.stablecoin_id) ?? null, today.stablecoin_id);
        const { topDriver, driverDelta } = todaySignals
          ? selectBandChangeDriver(todaySignals, priorSignals, todayRank > yesterdayRank)
          : { topDriver: "unknown", driverDelta: null };

        const coin = ctx.stablecoinAssetById.get(today.stablecoin_id);
        if (!coin) continue;
        const mcapUsd = getCirculatingRawOrNull(coin);
        bandChanges.push({
          stablecoinId: coin.id,
          symbol: coin.symbol,
          from: yesterday.band,
          to: today.band,
          score: today.score,
          topDriver,
          driverDelta,
          ...(mcapUsd === null ? {} : { mcapUsd }),
          rankDelta: todayRank - yesterdayRank,
        });
      }
      // Rank before slicing: worsening first, then market-weighted rank move.
      // Collector row order is alphabetical, which biased the top five to A-D.
      bandChanges.sort((a, b) =>
        Number(b.rankDelta > 0) - Number(a.rankDelta > 0)
        || Math.abs(b.rankDelta) * (b.mcapUsd ?? 0) - Math.abs(a.rankDelta) * (a.mcapUsd ?? 0)
        || b.score - a.score);

      const elevatedCoins = todayRows
        .filter((row) => isDewsAlertBand(row.band))
        .map((row) => {
          const coin = ctx.stablecoinAssetById.get(row.stablecoin_id);
          if (!coin) return null;

          const topSignals = Object.entries(readSignals(row.signals_json, row.stablecoin_id) ?? {})
            .filter(([, signal]) => signal.available && signal.value > 0)
            .sort(([, a], [, b]) => b.value - a.value)
            .slice(0, 3)
            .map(([key, signal]) => ({ name: dewsSignalLabel(key), value: Math.round(signal.value) }));

          const mcapUsd = getCirculatingRawOrNull(coin);
          if (mcapUsd === null) return null;
          const yScore = yesterdayMap.get(row.stablecoin_id)?.score;
          const changeFromYesterday = yScore != null ? row.score - yScore : undefined;
          return {
            stablecoinId: coin.id,
            symbol: coin.symbol,
            band: row.band,
            score: row.score,
            mcapUsd,
            topSignals,
            changeFromYesterday,
          };
        })
        .filter((row): row is NonNullable<typeof row> => row !== null && row.mcapUsd > 10_000_000)
        .sort((a, b) => {
          const aDelta = Math.abs(a.changeFromYesterday ?? 0) * a.mcapUsd;
          const bDelta = Math.abs(b.changeFromYesterday ?? 0) * b.mcapUsd;
          return bDelta - aDelta || b.score - a.score;
        })
        .slice(0, 5);

      if (ctx.evidence) {
        ctx.evidence.dews = todayRows.flatMap((row) => {
          const coin = ctx.stablecoinAssetById.get(row.stablecoin_id);
          return coin ? [{ stablecoinId: row.stablecoin_id, symbol: coin.symbol, band: row.band }] : [];
        });
      }
      return collectorResult({
        bandCounts,
        yesterdayBandCounts,
        alertPlusMcapUsd: observedCount > 0 || (unavailableCount === 0 && carriedIds.length === 0)
          ? alertPlusMcapUsd : null,
        alertPlusSupplyCoverage: {
          complete: unavailableCount === 0 && carriedIds.length === 0,
          observedCount,
          unavailableCount,
          ...(carriedIds.length > 0 ? { carriedCount: carriedIds.length, carriedIds: [...carriedIds].sort() } : {}),
        },
        bandChangeCount: comparedCount === 0 ? null : bandChangeCount,
        bandChangeCoverage: {
          complete: comparedCount === todayRows.length,
          observedCount: comparedCount,
          unavailableCount: todayRows.length - comparedCount,
        },
        bandChanges: bandChanges.slice(0, 5).map(({ rankDelta: _rankDelta, ...change }) => change),
        elevatedCoins,
      }, degradedReasons, qualityReasons);
    }
  } catch (error) {
    degradedReasons.push("dews-stress-query");
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect DEWS stress signals:", error);
    return collectorResult(undefined, degradedReasons);
  }
  return collectorResult(undefined, degradedReasons);
}

export async function collectGradeTransitions(
  ctx: CollectorContext,
  safetyGrades: CanonicalSafetyGradeRow[] | undefined,
  safetyIdentity: SafetyScoreV9PublicationIdentity | undefined,
): Promise<CollectorResult<Pick<DigestInputData, "gradeTransitions" | "gradeTransitionAccounting">>> {
  const window = { start: ctx.nowSec - 2 * DAY_SECONDS, end: ctx.nowSec };
  if (!safetyGrades || !safetyIdentity) {
    return collectorOk({
      gradeTransitionAccounting: { complete: false, window, reason: "safety-canonical-snapshot" },
    });
  }
  try {
    const gradeMap = new Map(safetyGrades.map((grade) => [grade.id, grade]));
    const eligibleIds = ctx.trackedStablecoinAssets
      .filter((coin) => {
        if (isTokenizedFundId(coin.id)) return false;
        const supply = getCirculatingRawOrNull(coin);
        return gradeMap.has(coin.id) && supply !== null && supply > 10_000_000;
      })
      .map((coin) => coin.id);
    const identityClause = `model = ? AND identity_schema_version = ?
      AND methodology_version = ? AND evaluation_build_digest = ?
      AND policy_id = ? AND policy_digest = ?`;
    const identityBinds = [
      safetyIdentity.model, safetyIdentity.schemaVersion, safetyIdentity.methodologyVersion,
      safetyIdentity.evaluationBuildDigest, safetyIdentity.policyId, safetyIdentity.policyDigest,
    ];
    // Keep bump detection unchanged, but apply its exclusions, exact identity and
    // materiality before every census/detail limit. One JSON bind avoids D1's
    // parameter ceiling as the tracked universe grows.
    const eligibleSql = `WITH bumps AS (
      SELECT recorded_at FROM safety_score_history_v2 INDEXED BY idx_safety_score_history_v2_recorded_at
      WHERE recorded_at >= ? AND recorded_at < ? AND ${identityClause}
        AND transition_kind = 'organic-grade-change'
      GROUP BY recorded_at
      HAVING COUNT(*) > 15 AND (
        1.0 * SUM(CASE WHEN score > prev_score THEN 1 ELSE 0 END) / COUNT(*) > 0.8
        OR 1.0 * SUM(CASE WHEN score < prev_score THEN 1 ELSE 0 END) / COUNT(*) > 0.8)
    )`;
    const eligibleWhere = `WHERE recorded_at >= ? AND recorded_at < ? AND ${identityClause}
      AND transition_kind = 'organic-grade-change' AND prev_grade IS NOT NULL
      AND stablecoin_id IN (SELECT value FROM json_each(?))
      AND recorded_at NOT IN (SELECT recorded_at FROM bumps)`;
    const binds = [
      window.start, window.end, ...identityBinds,
      window.start, window.end, ...identityBinds, JSON.stringify(eligibleIds),
    ];
    const aggregate = await ctx.db.prepare(
      `${eligibleSql} SELECT COUNT(DISTINCT history_id) AS count
       FROM safety_score_history_v2 INDEXED BY idx_safety_score_history_v2_recorded_at ${eligibleWhere}`,
    ).bind(...binds).first<{ count: number }>();
    if (!aggregate || !Number.isSafeInteger(aggregate.count) || aggregate.count < 0) {
      throw new Error("Organic transition COUNT unavailable");
    }
    const identities: { historyId: string; recordedAt: number }[] = [];
    const seen = new Set<string>();
    let cursor = { recordedAt: window.start, historyId: "" };
    while (true) {
      const page = await ctx.db.prepare(
        `${eligibleSql} SELECT history_id, recorded_at
         FROM safety_score_history_v2 INDEXED BY idx_safety_score_history_v2_recorded_at ${eligibleWhere}
           AND (recorded_at, history_id) > (?, ?)
         ORDER BY recorded_at, history_id LIMIT 500`,
      ).bind(...binds, cursor.recordedAt, cursor.historyId)
        .all<{ history_id: string; recorded_at: number }>();
      if (!page.success || !page.results) throw new Error("Organic transition page unavailable");
      for (const row of page.results) {
        if (row.recorded_at < window.start || row.recorded_at >= window.end ||
            row.recorded_at < cursor.recordedAt ||
            (row.recorded_at === cursor.recordedAt && row.history_id <= cursor.historyId) ||
            seen.has(row.history_id)) {
          throw new Error("Organic transition page did not advance distinct identities");
        }
        identities.push({ historyId: row.history_id, recordedAt: row.recorded_at });
        seen.add(row.history_id);
        cursor = { recordedAt: row.recorded_at, historyId: row.history_id };
      }
      if (page.results.length < 500) break;
    }
    if (seen.size !== aggregate.count) throw new Error("Organic transition census count mismatch");
    const details = await ctx.db.prepare(
      `${eligibleSql}
       SELECT history_id, stablecoin_id, recorded_at, model, identity_schema_version,
              methodology_version, policy_id, policy_digest, evaluation_build_digest,
              base_input_generation_id, model_publication_generation_id, transition_kind,
              grade, score, prev_grade, prev_score
       FROM safety_score_history_v2 INDEXED BY idx_safety_score_history_v2_recorded_at ${eligibleWhere}
       ORDER BY ABS(COALESCE(score, 0) - COALESCE(prev_score, 0)) DESC, history_id
       LIMIT 5`,
    ).bind(...binds).all<SafetyScoreHistoryV2Row>();
    if (!details.success || !details.results) throw new Error("Organic transition details unavailable");
    const gradeTransitions = details.results.map((row) => {
      if (!seen.has(row.history_id)) throw new Error("Organic transition detail absent from census");
      const coin = ctx.stablecoinAssetById.get(row.stablecoin_id)!;
      const currentGrade = gradeMap.get(row.stablecoin_id)!;
      const rowIdentity = safetyScoreHistoryIdentityFromV2Row(row);
      if (rowIdentity.model !== "v9") throw new Error("Canonical V9 transition query returned a non-V9 history row");
      return {
        historyId: row.history_id, recordedAt: row.recorded_at, stablecoinId: row.stablecoin_id, symbol: coin.symbol,
        fromGrade: row.prev_grade!, toGrade: row.grade, fromScore: row.prev_score, toScore: row.score,
        mcapUsd: getCirculatingRawOrNull(coin)!,
        model: "v9" as const, safetyScoreIdentity: rowIdentity,
        currentPillars: currentGrade.pillars, reasonCodes: currentGrade.reasonCodes,
        caps: currentGrade.caps, bindingCap: currentGrade.bindingCap,
      };
    });
    return collectorOk({
      ...(gradeTransitions.length > 0 ? { gradeTransitions } : {}),
      gradeTransitionAccounting: {
        complete: true, window, safetyScoreIdentity: safetyIdentity, count: aggregate.count, identities,
      },
    });
  } catch (error) {
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect grade transitions:", error);
    return collectorDegraded({
      gradeTransitionAccounting: { complete: false, window, reason: "grade-transitions-query" },
    }, "grade-transitions-query");
  }
}

/**
 * Where the published 7-day figure is a return, it equals the current APY and
 * cannot be its own cooling baseline. That baseline stays the mean of the
 * source's admitted samples over the last 7 days, without bootstrap seeds.
 */
async function loadSevenDaySampleAverages(
  ctx: CollectorContext,
  candidates: readonly { stablecoinId: string; returnSourceKey: string | null }[],
  degradedReasons: string[],
): Promise<Map<string, number>> {
  const targets = candidates.flatMap(({ stablecoinId, returnSourceKey }) =>
    returnSourceKey != null ? [{ id: stablecoinId, key: returnSourceKey }] : []);
  if (targets.length === 0) return new Map();
  try {
    const rows = await ctx.db
      .prepare(
        `SELECT /* pharos:daily-digest:yield-7d-average */ h.stablecoin_id, AVG(h.apy) AS average
         FROM json_each(?) AS targets
         CROSS JOIN yield_history h
           ON h.stablecoin_id = json_extract(targets.value, '$.id')
          AND h.source_key = json_extract(targets.value, '$.key')
          AND h.recorded_at >= ?
         WHERE (h.publication_generation_id IS NULL OR h.publication_state = 'published')
           AND NOT (h.exchange_rate IS NOT NULL AND h.apy = 0 AND h.apy_base IS NULL)
         GROUP BY h.stablecoin_id`,
      )
      .bind(JSON.stringify(targets), ctx.nowSec - 7 * DAY_SECONDS)
      .all<{ stablecoin_id: string; average: number }>();
    return new Map((rows.results ?? []).map((row) => [row.stablecoin_id, Math.round(row.average * 100) / 100]));
  } catch (error) {
    degradedReasons.push("yield-average-query");
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to read 7-day yield averages:", error);
    return new Map();
  }
}

export async function collectYieldAnomalies(
  ctx: CollectorContext,
): Promise<CollectorResult<DigestInputData["yieldAnomalies"]>> {
  const degradedReasons: string[] = [];
  try {
    const rows = await ctx.db
      .prepare(
        // Keep the served generation visible even when it has no eligible rows.
        // Rows older than 24h describe a market that may no longer exist;
        // stale anomaly prints repeated across editions were a corpus defect.
        `SELECT stablecoin_id, symbol, current_apy, apy_7d, apy_30d, warning_signals,
                yield_source, source_tvl_usd, apy_base, apy_reward, excess_yield,
                source_key, data_source, exchange_rate,
                (served.generation_id IS NULL OR trim(served.generation_id) = '') AS generation_unavailable,
                (withheld_apy_7d.withheld_id IS NOT NULL) AS apy_7d_unavailable
         FROM (SELECT ${YIELD_SERVED_GENERATION_SQL} AS generation_id) AS served
         LEFT JOIN (
           SELECT stablecoin_id, symbol, current_apy, apy_7d, apy_30d, warning_signals, publication_generation_id,
                  yield_source, source_tvl_usd, apy_base, apy_reward, excess_yield,
                  source_key, data_source, exchange_rate
           FROM yield_data
           WHERE is_best = 1 AND publication_state = 'published' AND updated_at > ?
         ) AS selected ON selected.publication_generation_id = served.generation_id
         LEFT JOIN (
           SELECT DISTINCT json_extract(r.value, '$.id') AS withheld_id
           FROM (SELECT ${YIELD_SERVED_CACHE_KEY_SQL} AS cache_key) AS served_key
           JOIN cache AS c ON c.key = served_key.cache_key
           JOIN json_each(
             CASE WHEN json_valid(c.value) AND json_type(c.value, '$.rankings') = 'array'
                  THEN c.value ELSE '{"rankings":[]}' END,
             '$.rankings'
           ) AS r
           WHERE json_type(r.value, '$.apy7d') = 'null'
         ) AS withheld_apy_7d ON withheld_apy_7d.withheld_id = selected.stablecoin_id
         ORDER BY current_apy DESC`,
      )
      .bind(ctx.nowSec - DAY_SECONDS)
      .all<{
        stablecoin_id: string;
        symbol: string;
        current_apy: number;
        apy_7d: number | null;
        apy_30d: number;
        warning_signals: string | null;
        yield_source: string | null;
        source_tvl_usd: number | null;
        apy_base: number | null;
        apy_reward: number | null;
        excess_yield: number | null;
        source_key: string;
        data_source: string;
        exchange_rate: number | null;
        generation_unavailable: 0 | 1;
        apy_7d_unavailable?: 0 | 1;
      } | { stablecoin_id: null; generation_unavailable: 0 | 1; apy_7d_unavailable?: 0 | 1 }>();

    if (rows.results?.[0]?.generation_unavailable === 1) {
      return collectorResult(undefined, ["yield-published-generation"]);
    }
    const observations = (rows.results ?? []).filter((row) => row.stablecoin_id !== null);

    if (ctx.evidence) {
      ctx.evidence.yields = observations
        .filter((row) => {
          const mcapUsd = ctx.mcapById.get(row.stablecoin_id);
          return ctx.trackedStablecoinIds.has(row.stablecoin_id)
            && mcapUsd !== undefined && mcapUsd >= 10_000_000
            && Number.isFinite(row.current_apy) && row.current_apy < 500;
        })
        .map((row) => ({ stablecoinId: row.stablecoin_id, symbol: row.symbol, currentApy: row.current_apy }));
    }
    const candidates = observations
      // A parent row projected from a linked variant repeats the variant's rate. The
      // variant has its own row and size, so the parent never carries that warning.
      .filter((row) => !row.source_key.startsWith("linked-variant:"))
      .map((row) => {
        let warnings: string[] = [];
        try {
          const parsed: unknown = JSON.parse(row.warning_signals ?? "[]");
          // Operational advisories are not investment warnings: drop them before the top-N cut.
          warnings = Array.isArray(parsed)
            ? selectInvestmentWarningSignals(parsed.filter((value): value is string => typeof value === "string"))
            : [];
        } catch (error) {
          degradedReasons.push("yield-warning-signals-json");
          logCollectorParseFailure("yield-anomalies", "warning_signals", error, { stablecoinId: row.stablecoin_id });
        }
        if (warnings.length === 0) return null;

        const mcapUsd = ctx.mcapById.get(row.stablecoin_id);
        if (mcapUsd === undefined || mcapUsd < 10_000_000 || row.current_apy >= 500) return null;

        const pct = (value: number | null | undefined) =>
          value != null && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
        const apy7d = row.apy_7d_unavailable === 1 ? null : pct(row.apy_7d);
        return {
          stablecoinId: row.stablecoin_id,
          symbol: row.symbol,
          currentApy: Math.round(row.current_apy * 100) / 100,
          apy7d,
          apy30d: Math.round(row.apy_30d * 100) / 100,
          warnings,
          mcapUsd,
          yieldSource: row.yield_source ?? null,
          sourceTvlUsd: row.source_tvl_usd != null && Number.isFinite(row.source_tvl_usd) && row.source_tvl_usd >= 0 ? row.source_tvl_usd : null,
          apyBase: pct(row.apy_base),
          apyReward: pct(row.apy_reward),
          excessYield: pct(row.excess_yield),
          returnSourceKey: apy7d != null && isTrailingSevenDayReturn({
            dataSource: row.data_source, exchangeRate: row.exchange_rate, apyReward: row.apy_reward, sourceKey: row.source_key,
          }) ? row.source_key : null,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => yieldExposureRank(b, b.warnings.length) - yieldExposureRank(a, a.warnings.length))
      .slice(0, 5);

    const averages = await loadSevenDaySampleAverages(ctx, candidates, degradedReasons);
    const anomalies = candidates.map(({ returnSourceKey, ...anomaly }) => ({
      ...anomaly,
      ...(returnSourceKey != null ? { apy7dAverage: averages.get(anomaly.stablecoinId) ?? null } : {}),
    }));
    return collectorResult(anomalies.length > 0 ? anomalies : undefined, degradedReasons);
  } catch (error) {
    degradedReasons.push("yield-anomalies-query");
    logWorkerEventArgs("handler", "error", "[daily-digest] Failed to collect yield anomalies:", error);
    return collectorResult(undefined, degradedReasons);
  }
}

/**
 * Exit context for stressed coins: the admitted redemption route plus the V9
 * Exit pillar already read this run (the backstop's own exit score is retired).
 * A failed read omits the context; it never implies an absent backstop.
 */
export async function collectRedemptionBackstops(
  ctx: CollectorContext,
  targets: ReadonlyMap<string, string>,
  safetyGrades: readonly CanonicalSafetyGradeRow[] | undefined,
): Promise<CollectorResult<DigestRedemptionBackstopContext[] | undefined>> {
  if (targets.size === 0) return collectorOk(undefined);
  try {
    const { map } = await loadRedemptionBackstopSnapshot(ctx.db);
    const exitScoreById = new Map(safetyGrades?.map((grade) => [grade.id, grade.pillars.exit.score]));
    const rows = [...targets].flatMap(([stablecoinId, symbol]): DigestRedemptionBackstopContext[] => {
      const rawEntry = map[stablecoinId];
      if (!rawEntry) return [];
      const entry = projectMentoMarketPhase(rawEntry, ctx.nowSec);
      const settlementDelaySec = entry.settlementDelaySec != null && entry.settlementDelaySec > 0
        ? entry.settlementDelaySec
        : undefined;
      return [{
        stablecoinId,
        symbol,
        effectiveExitScore: exitScoreById.get(stablecoinId) ?? null,
        immediateCapacityUsd: entry.immediateCapacityUsd,
        immediateCapacityRatio: entry.immediateCapacityRatio,
        queueEnabled: entry.queueEnabled,
        ...(settlementDelaySec != null ? { settlementDelaySec } : {}),
        feeBps: entry.feeBps,
        routeFamily: entry.routeFamily,
      }];
    });
    return collectorOk(rows.length > 0 ? rows : undefined);
  } catch (error) {
    // Enrichment only: a soft named finding, never a degraded run.
    logWorkerEventArgs("handler", "warn", "[daily-digest] Failed to load redemption backstops:", error);
    return collectorResult(undefined, [], ["redemption-backstop-query"]);
  }
}
