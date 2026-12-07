import { getCache } from "./db-cache";
import { parseObjectMetadata } from "./json-metadata";
import { parseRiskFreeRatesCache } from "./yield-cache-readers";

export const RISK_FREE_RATES_CACHE_KEY = "risk_free_rates";
export const GBP_RETAINED_FALLBACK_STREAK_CACHE_KEY = "fetch-tbill-rate:gbp-retained-fallback-streak";
export const USD_FRESH_STREAK_CACHE_KEY = "fetch-tbill-rate:usd-fresh-streak";
export const REQUIRED_BENCHMARK_FRESH_PUBLICATIONS = 2;

/**
 * Read-side publication state for the `yield-usd-benchmark-current` canary: the
 * benchmark registry row plus the fresh-publication streak the producer monitor
 * wrote for the same generation.
 */
export async function readBenchmarkMonitorPublication(
  db: D1Database,
  currency: "GBP" | "USD",
  observedAt: number,
) {
  const ratesCache = await getCache(db, RISK_FREE_RATES_CACHE_KEY);
  if (!ratesCache) return null;
  const registry = parseRiskFreeRatesCache(ratesCache.value, ratesCache.updatedAt, observedAt);
  const registryMetadata = parseObjectMetadata(ratesCache.value);
  const generationId = typeof registryMetadata?.generationId === "string" && registryMetadata.generationId.length > 0
    ? registryMetadata.generationId
    : null;
  const benchmark = registry?.[currency] ?? null;
  const streakCacheKey = currency === "GBP" ? GBP_RETAINED_FALLBACK_STREAK_CACHE_KEY : USD_FRESH_STREAK_CACHE_KEY;
  const streakCache = generationId == null ? null : await getCache(db, streakCacheKey);
  const streak = parseObjectMetadata(streakCache?.value ?? null);
  const streakGenerationId = typeof streak?.generationId === "string" ? streak.generationId : null;
  const consecutiveFreshRuns = typeof streak?.consecutiveFreshRuns === "number"
    && Number.isSafeInteger(streak.consecutiveFreshRuns) && streak.consecutiveFreshRuns >= 0
    ? streak.consecutiveFreshRuns
    : null;
  return { registry, benchmark, generationId, streakGenerationId, consecutiveFreshRuns };
}
