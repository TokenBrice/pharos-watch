import type { YieldBenchmarkKey } from "@shared/types/yield";
import { YIELD_BENCHMARK_RECORD_MAX_AGE_SEC, YIELD_BENCHMARK_RETAINED_RETRY_SEC, benchmarkRecordAgeSeconds } from "@shared/lib/yield-benchmark-freshness";
import { assessFreshnessTimestamp } from "../../lib/api-freshness-age";
import type { ParsedYieldBenchmarkMeta, ParsedYieldBenchmarkRegistry } from "../../lib/yield-config/benchmarks";
import { isBenchmarkRecordNearingBound, type BenchmarkProviderKey } from "./shared";
import { BENCHMARK_METADATA_DESCRIPTORS, BENCHMARK_DEGRADATION_DESCRIPTORS } from "./providers";
import type { ResolvedBenchmarkProvider } from "./resolve";
// Series whose next print lands after the 08:00 UTC fetch of the day it is due.
const REFRESH_AHEAD_BENCHMARK_KEYS: readonly YieldBenchmarkKey[] = ["USD", "USD_EFFR", "EUR", "GBP"];

export function getBenchmarkRetryKeys(registry: ParsedYieldBenchmarkRegistry): YieldBenchmarkKey[] {
  return BENCHMARK_DEGRADATION_DESCRIPTORS.filter(({ key }) => registry[key] == null
    || registry[key]?.fallbackMode?.endsWith("-retained")).map(({ key }) => key);
}

export function buildMetadata(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}


function buildFallbackBenchmarkMetadata(benchmarks: ParsedYieldBenchmarkRegistry): Array<Record<string, unknown>> {
  return BENCHMARK_METADATA_DESCRIPTORS.flatMap(({ key }) => {
    const benchmark = benchmarks[key];
    if (!benchmark?.isFallback) return [];
    return [
      {
        key,
        source: benchmark.source,
        fallbackMode: benchmark.fallbackMode,
        fetchedAt: benchmark.fetchedAt,
        retained: typeof benchmark.fallbackMode === "string" && benchmark.fallbackMode.endsWith("-retained"),
      },
    ];
  });
}

/**
 * Decide whether the hourly yield-lane retry has to refresh the benchmark
 * registry. The age is measured from the newest *market* observation in the
 * registry, not from the cache row's write time: a run whose providers all
 * failed still rewrites the row with retained fallbacks, so a row-age test would
 * let two consecutive failures reach the 48h NR cliff. USD is evaluated on its
 * own because it is the reference hurdle every non-USD row is scored against —
 * a healthy peg feed must not mask a USD outage.
 *
 * FRED DGS3MO, NY Fed EFFR, and FRED's SONIA index publish a business day's
 * print after the next business day's 08:00 UTC fetch, so an ordinary Friday
 * print is still the newest one into Wednesday. The ECB publishes the 3-month
 * €STR rate minutes after the 08:00 fetch. Those series refresh in every yield
 * slot once their observation is within a day of its record bound, picking up
 * the next print as soon as it is published instead of first crossing the bound.
 *
 * `urgent` separates a refresh that protects published scores (every full
 * refresh, and the retry of any missing or retained benchmark that is in the
 * last day of its record bound or of the 48h fetch TTL, or past either) from a
 * retained-descriptor retry whose evidence is still comfortably current. Only
 * the latter may wait behind the catch-up.
 */
export function resolveBenchmarkRefreshNeed(params: {
  registry: ParsedYieldBenchmarkRegistry;
  nowSec: number;
  minRegistryAgeSec: number;
  lastAttemptAtSec?: number | null;
}): { refresh: boolean; urgent: boolean; retainedRetryKeys: YieldBenchmarkKey[]; newestMarketAgeSec: number | null; usdMarketAgeSec: number | null } {
  const { registry, nowSec, minRegistryAgeSec } = params;
  const marketFetchedAt: number[] = [];
  let usdMarketFetchedAt: number | null = null;
  let expiredUsdObservation = false;
  let nearingRecordBound = false;
  for (const [key, benchmark] of Object.entries(registry) as Array<[YieldBenchmarkKey, ParsedYieldBenchmarkMeta | null | undefined]>) {
    if (!benchmark?.lastMarketFetchedAt) continue;
    const observationAge = benchmarkRecordAgeSeconds(benchmark.lastMarketRecordDate, nowSec);
    if (key === "USD" && observationAge != null && observationAge > YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.USD) {
      expiredUsdObservation = true;
    }
    if (
      REFRESH_AHEAD_BENCHMARK_KEYS.includes(key)
      && isBenchmarkRecordNearingBound(key, benchmark.lastMarketRecordDate, nowSec)
    ) {
      nearingRecordBound = true;
    }
    marketFetchedAt.push(benchmark.lastMarketFetchedAt);
    if (benchmark.key === "USD") usdMarketFetchedAt = benchmark.lastMarketFetchedAt;
  }
  const newest = marketFetchedAt.length > 0 ? Math.max(...marketFetchedAt) : null;
  // A future-dated market clock is inadmissible (null), which fails closed into refreshAll.
  const newestMarketAgeSec = assessFreshnessTimestamp(nowSec, newest).ageSeconds;
  const usdMarketAgeSec = assessFreshnessTimestamp(nowSec, usdMarketFetchedAt).ageSeconds;
  const refreshAll =
      expiredUsdObservation
      || nearingRecordBound
      || newestMarketAgeSec == null
      || newestMarketAgeSec > minRegistryAgeSec
      || usdMarketAgeSec == null
      || usdMarketAgeSec > minRegistryAgeSec;
  const retainedRetryKeys = !refreshAll && params.lastAttemptAtSec != null
    && nowSec - params.lastAttemptAtSec >= YIELD_BENCHMARK_RETAINED_RETRY_SEC
    ? getBenchmarkRetryKeys(registry) : [];
  // Each benchmark expires on its own clocks: a fresh USD fetch says nothing about a retained CAD one.
  const isExpiring = (key: YieldBenchmarkKey) => {
    const fetchAgeSec = assessFreshnessTimestamp(nowSec, registry[key]?.lastMarketFetchedAt ?? null).ageSeconds;
    return fetchAgeSec == null || fetchAgeSec > minRegistryAgeSec
      || isBenchmarkRecordNearingBound(key, registry[key]?.lastMarketRecordDate, nowSec);
  };
  return {
    refresh: refreshAll || retainedRetryKeys.length > 0,
    urgent: refreshAll || retainedRetryKeys.some(isExpiring),
    retainedRetryKeys,
    newestMarketAgeSec,
    usdMarketAgeSec,
  };
}

export function buildBenchmarkRunMetadata(params: {
  fallbackMode: string | null;
  benchmarks: ParsedYieldBenchmarkRegistry;
  includeDetails?: boolean;
  extraFields?: Record<string, unknown>;
}): string {
  const fields: Record<string, unknown> = { fallbackMode: params.fallbackMode };
  const fallbackBenchmarks = buildFallbackBenchmarkMetadata(params.benchmarks);
  const retainedFallbackBenchmarks = fallbackBenchmarks.filter((entry) => entry.retained === true);
  fields.fallbackBenchmarkCount = fallbackBenchmarks.length;
  fields.retainedFallbackBenchmarkCount = retainedFallbackBenchmarks.length;
  fields.fallbackBenchmarks = fallbackBenchmarks.filter((entry) => entry.retained !== true);
  fields.retainedFallbackBenchmarks = retainedFallbackBenchmarks;
  for (const { key, metadataPrefix: prefix } of BENCHMARK_METADATA_DESCRIPTORS) {
    const benchmark = params.benchmarks[key];
    fields[`${prefix}Source`] = benchmark?.source ?? null;
    if (params.includeDetails) {
      fields[`${prefix}Rate`] = benchmark?.rate ?? null;
      fields[`${prefix}RecordDate`] = benchmark?.recordDate ?? null;
    }
  }
  Object.assign(fields, params.extraFields);
  return buildMetadata(fields);
}

export function buildBenchmarkDegradationReasons(
  usdMeta: ParsedYieldBenchmarkMeta,
  resolvedByKey: Record<BenchmarkProviderKey, ResolvedBenchmarkProvider>,
): string[] {
  const degradationReasons: string[] = [];
  for (const descriptor of BENCHMARK_DEGRADATION_DESCRIPTORS) {
    if (descriptor.key === "USD") {
      if (usdMeta.isFallback) degradationReasons.push(`usd:${usdMeta.fallbackMode}`);
      continue;
    }
    const failureMode = resolvedByKey[descriptor.key as BenchmarkProviderKey].failureMode;
    if (failureMode) degradationReasons.push(`${descriptor.key.toLowerCase()}:${failureMode}`);
  }
  return degradationReasons;
}

export function buildGbpResponseDiagnosticMetadata(resolved: ResolvedBenchmarkProvider): Record<string, unknown> {
  const attempts = resolved.responseDiagnostics ?? [];
  return {
    gbpResponseAttemptCount: attempts.length,
    gbpResponseAttempts: attempts,
    gbpResponseResolvedProvider: resolved.parsed?.source ?? null,
  };
}

export function buildFailedBenchmarkResponseDiagnostics(
  resolved: ResolvedBenchmarkProvider[],
) {
  const failed = resolved.flatMap((entry) => {
    if (entry.parsed || !entry.failureMode) return [];
    const attempts = entry.responseDiagnostics ?? [];
    const retained = attempts.slice(-3).map(({ provider, status, failure, recordDate }) => ({
      provider: provider.slice(0, 80), status, failure,
      ...(failure === "stale-record" || failure === "future-record" ? { recordDate } : {}),
    }));
    return [{ key: entry.key, failureMode: entry.failureMode, attempts: retained,
      ...(attempts.length > retained.length ? {
        attemptCount: attempts.length, omittedAttemptCount: attempts.length - retained.length,
      } : {}),
    }];
  });
  return failed.length > 0 ? { failedBenchmarkResponseAttempts: failed } : {};
}
