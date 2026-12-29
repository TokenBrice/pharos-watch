import { YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC } from "@shared/lib/yield-safety-fallback";
import {
  YIELD_BENCHMARK_KEY_VALUES,
  type YieldRanking,
  type YieldRankingsResponse,
} from "@shared/types/yield";
import { numberValue as finiteNumber } from "@shared/lib/type-guards";
import {
  getRankingStaleThresholdMs,
  getRankingAgingThresholdMs,
  getComparisonAnchorStaleThresholdMs,
} from "../lib/yield-ranking-helpers";
import {
  benchmarkRecordObservedAtSeconds,
  classifyYieldBenchmarkFreshness,
  getYieldBenchmarkRecordMaxAgeSeconds,
  isYieldBenchmarkFixingEffective,
} from "@shared/lib/yield-benchmark-freshness";
import { getUsycNavReportWindow, isClocklessProviderSource, OPTIONAL_YIELD_SOURCES, USYC_NAV_FUTURE_SKEW_SEC } from "@shared/lib/yield-source-cadence";
import { unwrapLinkedVariantSourceKey } from "@shared/lib/yield-source-history";
import { API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC, assessFreshnessTimestamp } from "../lib/api-freshness-age";
import { type ActiveSafetyScoreIndex } from "../lib/safety-score-index";
import { resolveYieldBenchmarkDependencies } from "../lib/yield-config/yield-benchmark-dependencies";
import { YIELD_BENCHMARK_SCORE_TTL_SEC } from "@shared/lib/status-thresholds";

/** Only clockless protocol quotes can use their own fetch time in place of an observation. */
export function getRowDeliveryAt(row: Pick<YieldRanking, "dataSource" | "provenance">, now = Infinity): number | null {
  if (row.dataSource !== "protocol-api" || !isClocklessProviderSource(row.provenance?.sourceKey)) return null;
  const fetchedAt = finiteNumber(row.provenance?.sourceFetchedAt);
  return fetchedAt != null && fetchedAt > 0 && fetchedAt <= now ? fetchedAt : null;
}

export function resolvePublishedBenchmarks(payload: YieldRankingsResponse) {
  const legacy = payload.provenance?.benchmark;
  return payload.benchmarks ?? payload.provenance?.benchmarks ?? (legacy ? { [legacy.key ?? "USD"]: legacy } : {});
}

export function resolveHydratedBenchmarkFreshness(
  row: YieldRanking,
  benchmarks: ReturnType<typeof resolvePublishedBenchmarks>,
  now: number,
): "healthy" | "degraded" | "stale" {
  const key = row.benchmarkKey ?? row.provenance?.benchmarkKey;
  const meta = key ? benchmarks[key] : null;
  const assessed = meta && key ? classifyYieldBenchmarkFreshness({ ...meta, key }, {
    recordDate: meta.recordDate,
    maxRecordAgeSec: getYieldBenchmarkRecordMaxAgeSeconds(key, meta.recordDate, meta.maxRecordAgeSec),
    nowSec: now,
  }) : null;
  if (assessed === "stale" || row.warningSignals.includes("benchmark-stale")) return "stale";
  if (assessed === "degraded" || row.warningSignals.includes("benchmark-degraded")) return "degraded";
  return assessed ?? row.provenance?.benchmarkFreshness ?? "healthy";
}

function usycObservationAt(provenance: YieldRanking["provenance"], publishedAt: number): number | null {
  if (provenance?.sourceObservedAt !== undefined) return provenance.sourceObservedAt;
  const age = finiteNumber(provenance?.sourceAgeSeconds);
  return age != null && age >= 0 ? publishedAt - age : null;
}

/** Advance published evidence once, before choosing either safety branch. */
export function ageYieldRankings(payload: YieldRankingsResponse, publishedAt: number, now = Math.floor(Date.now() / 1000)): YieldRankingsResponse {
  const elapsed = assessFreshnessTimestamp(now, publishedAt).ageSeconds;
  const age = (observedAt: number | null | undefined, publishedAge: number | null | undefined) =>
    finiteNumber(observedAt) != null
      ? assessFreshnessTimestamp(now, observedAt).ageSeconds
      : elapsed != null && finiteNumber(publishedAge) != null ? Math.max(0, publishedAge!) + elapsed : null;
  const ageBenchmark = (meta: NonNullable<YieldRankingsResponse["benchmarks"]>["USD"]) => ({
    ...meta,
    ageSeconds: meta.fetchedAt == null ? age(undefined, meta.ageSeconds) : assessFreshnessTimestamp(now, meta.fetchedAt).ageSeconds,
  });
  const publishedBenchmarks = payload.benchmarks ?? payload.provenance?.benchmarks;
  const benchmarks = publishedBenchmarks
    ? Object.fromEntries(Object.entries(publishedBenchmarks).map(([key, meta]) => [key, meta ? ageBenchmark(meta) : meta])) as YieldRankingsResponse["benchmarks"]
    : undefined;
  return {
    ...payload,
    benchmarks,
    provenance: payload.provenance ? {
      selectionMethod: payload.provenance.selectionMethod,
      safetySnapshot: payload.provenance.safetySnapshot,
      liveSafetyHydration: payload.provenance.liveSafetyHydration,
      benchmark: ageBenchmark(payload.provenance.benchmark),
      ...(benchmarks ? { benchmarks } : {}),
    } : payload.provenance,
    rankings: payload.rankings.map((row) => {
      const sourceAgeSeconds = row.provenance
        ? age(row.provenance.sourceObservedAt, row.provenance.sourceAgeSeconds)
        : age(null, row.sourceRisk?.sourceAgeSeconds);
      return {
        ...row,
        sourceRisk: row.sourceRisk ? { ...row.sourceRisk, sourceAgeSeconds } : row.sourceRisk,
        altSources: row.altSources.map((source) => ({
          ...source,
          sourceRisk: source.sourceRisk ? {
            ...source.sourceRisk,
            sourceAgeSeconds: age(null, source.sourceRisk.sourceAgeSeconds),
          } : source.sourceRisk,
        })),
        provenance: row.provenance ? {
          ...row.provenance,
          ...(row.provenance.sourceKey === OPTIONAL_YIELD_SOURCES.hashnote.sourceKey
            ? { sourceObservedAt: usycObservationAt(row.provenance, publishedAt) } : {}),
          sourceAgeSeconds,
          comparisonAnchorAgeSeconds: age(row.provenance.comparisonAnchorObservedAt, row.provenance.comparisonAnchorAgeSeconds),
        } : row.provenance,
      };
    }),
  };
}

/** Comparator/coverage values are piecewise constant between evidence deadlines.
 * Ages themselves are still advanced from the original publication per coin. */
export function resolveYieldCohortExpiry(payload: YieldRankingsResponse, publishedAt: number, now: number, active: ActiveSafetyScoreIndex | null) {
  let validUntil = Number.MAX_SAFE_INTEGER;
  let validUntilBoundary: string | undefined;
  const transitionAt = (name: string, at: number) => {
    if (at > now && at < validUntil) {
      validUntil = at;
      validUntilBoundary = name;
    }
  };
  const boundary = (name: string, origin: number | null | undefined, budget: number | null | undefined) => {
    if (origin == null || budget == null || !Number.isFinite(origin)) return;
    transitionAt(name, Math.floor(origin + budget) + 1);
  };
  // Match ageYieldRankings: a future observation becomes usable at the
  // skew boundary, before the clock reaches its nominal observation time.
  const admission = (name: string, observedAt: number | null | undefined) => {
    if (observedAt != null && Number.isFinite(observedAt)) {
      transitionAt(name, Math.floor(observedAt) - API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC);
    }
  };
  const origin = (observedAt: number | null | undefined, age: number | null | undefined) =>
    finiteNumber(observedAt) ?? (finiteNumber(age) != null ? publishedAt - Math.max(0, age!) : null);
  const benchmarks = resolvePublishedBenchmarks(payload);
  for (const row of payload.rankings) {
    const sourceKey = row.provenance?.sourceKey;
    if (unwrapLinkedVariantSourceKey(sourceKey) === OPTIONAL_YIELD_SOURCES.hashnote.sourceKey) {
      const observedAt = usycObservationAt(row.provenance, publishedAt);
      const window = getUsycNavReportWindow(observedAt);
      if (window && observedAt != null) {
        transitionAt("usyc-nav-admission", observedAt - USYC_NAV_FUTURE_SKEW_SEC);
        transitionAt("usyc-nav-expected", window.expectedAtSec);
        transitionAt("usyc-nav-stale", window.staleAfterSec + 1);
      }
    } else {
      const productKey = row.dataSource === "rate-derived" ? resolveYieldBenchmarkDependencies({
        stablecoinId: row.id, dataSource: row.dataSource, sourceKey, benchmarks, benchmarkCurrency: null, nowSec: now,
      }).productKey : null;
      // The exact product's fixing and fetch deadlines are handled with the registry below.
      if (productKey == null) {
        const source = origin(row.provenance?.sourceObservedAt, row.provenance?.sourceAgeSeconds ?? row.sourceRisk?.sourceAgeSeconds);
        admission(`source-admission:${row.id}`, row.provenance?.sourceObservedAt);
        boundary(`source-aging:${row.id}`, source, getRankingAgingThresholdMs(row.dataSource, sourceKey) / 1000);
        const staleBudget = getRankingStaleThresholdMs(row.dataSource, sourceKey) / 1000;
        boundary(`source-stale:${row.id}`, source, staleBudget);
        const deliveryAt = source == null ? getRowDeliveryAt(row) : null;
        if (deliveryAt != null) {
          boundary(`delivery-stale:${row.id}`, deliveryAt, staleBudget);
          transitionAt(`delivery-admission:${row.id}`, Math.ceil(deliveryAt));
        }
      }
    }
    admission(`comparison-anchor-admission:${row.id}`, row.provenance?.comparisonAnchorObservedAt);
    boundary(`comparison-anchor-stale:${row.id}`, origin(row.provenance?.comparisonAnchorObservedAt, row.provenance?.comparisonAnchorAgeSeconds),
      getComparisonAnchorStaleThresholdMs(row.dataSource, sourceKey) / 1000);
  }
  for (const key of YIELD_BENCHMARK_KEY_VALUES) {
    const meta = benchmarks[key];
    if (!meta) continue;
    boundary(`benchmark-fetch-stale:${key}`, origin(meta.fetchedAt, meta.ageSeconds), YIELD_BENCHMARK_SCORE_TTL_SEC);
    admission(`benchmark-fetch-admission:${key}`, meta.fetchedAt);
    const recordAt = benchmarkRecordObservedAtSeconds(meta.recordDate);
    boundary(`benchmark-record-stale:${key}`, recordAt, getYieldBenchmarkRecordMaxAgeSeconds(key, meta.recordDate, meta.maxRecordAgeSec));
    // Invalid future-dated benchmark records can become admissible as time
    // advances. Do not retain their negative-age assessment across seconds.
    if (recordAt != null && (recordAt > now || (key === "MXN" && !isYieldBenchmarkFixingEffective(key, meta.recordDate, now)))) {
      transitionAt(`benchmark-record-recheck:${key}`, now + 1);
    }
  }
  const liveSafetyPublishedAt = active?.snapshot?.updatedAt;
  for (const [name, timestamp] of [
    ["yield-publication", publishedAt],
    ["published-safety-snapshot", payload.provenance?.safetySnapshot.publishedAt],
    ["live-safety-snapshot", liveSafetyPublishedAt],
  ] as const) {
    boundary(`${name}-stale`, timestamp, YIELD_SAFETY_STALE_COHERENT_MAX_AGE_SEC);
    if (timestamp != null && Number.isFinite(timestamp)) transitionAt(`${name}-admission`, Math.ceil(timestamp));
  }
  return { validUntil, validUntilBoundary };
}
