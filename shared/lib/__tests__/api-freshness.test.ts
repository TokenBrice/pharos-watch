import { describe, expect, it } from "vitest";
import {
  API_FRESHNESS_MAX_AGE_SEC,
  CACHE_AVAILABILITY_MAX_AGE_SEC,
  CACHE_FRESHNESS_LANES,
  FRESHNESS_SENTINEL_CACHE_KEYS,
  STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC,
  getCacheFreshnessLane,
} from "../api-freshness";
import { isFreshnessWarningHeader, isScheduledRefreshWarning } from "../warning-headers";
import { CRON_INTERVALS } from "../cron-jobs";
import {
  API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC,
  assessFreshnessTimestamp,
  assessFreshnessTimestampMs,
  measureFreshnessAge,
} from "../api-freshness-age";

describe("api-freshness", () => {
  it("keeps DEWS endpoint and availability freshness at 2x compute cadence with decoupled 4h degraded cutoff", () => {
    expect(API_FRESHNESS_MAX_AGE_SEC.stressSignals).toBe(2 * CRON_INTERVALS["compute-dews"]);
    expect(CACHE_AVAILABILITY_MAX_AGE_SEC.dews).toBe(2 * CRON_INTERVALS["compute-dews"]);
    expect(CACHE_FRESHNESS_LANES.dews.producerIntervalSec).toBe(CRON_INTERVALS["compute-dews"]);
    expect(CACHE_FRESHNESS_LANES.dews.endpointMaxAgeSec).toBe(2 * CRON_INTERVALS["compute-dews"]);
    expect(CACHE_FRESHNESS_LANES.dews.availabilityMaxAgeSec).toBe(2 * CRON_INTERVALS["compute-dews"]);
    expect(STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC).toBe(4 * 3600);
  });

  it("preserves intentional endpoint-vs-availability budget differences", () => {
    expect(CACHE_FRESHNESS_LANES.dexLiquidity.endpointMaxAgeSec).toBe(4 * 3600);
    expect(CACHE_FRESHNESS_LANES.dexLiquidity.availabilityMaxAgeSec).toBe(12 * 3600);
  });

  it("keeps stablecoins on its existing stricter public freshness contract", () => {
    expect(API_FRESHNESS_MAX_AGE_SEC.stablecoins).toBe(600);
    expect(CACHE_AVAILABILITY_MAX_AGE_SEC.stablecoins).toBe(600);
    expect(CACHE_FRESHNESS_LANES.stablecoins.producerIntervalSec).toBe(CRON_INTERVALS["sync-stablecoins"]);
  });

  it("declares producer jobs for sentinel-backed freshness lanes", () => {
    expect(FRESHNESS_SENTINEL_CACHE_KEYS).toEqual(["dex-liquidity", "yield-data", "dews"]);
    for (const cacheKey of FRESHNESS_SENTINEL_CACHE_KEYS) {
      const lane = Object.values(CACHE_FRESHNESS_LANES).find((entry) => entry.cacheKey === cacheKey);
      const sentinelKey = lane && "freshnessSentinelKey" in lane ? lane.freshnessSentinelKey : null;
      expect(sentinelKey).toBe(`freshness:${cacheKey}`);
      expect(lane?.producerJob).toBeTruthy();
    }
  });
});

describe("getCacheFreshnessLane", () => {
  it("returns the freshness lane registered for a cache key", () => {
    expect(getCacheFreshnessLane("dex-liquidity")).toBe(CACHE_FRESHNESS_LANES.dexLiquidity);
    expect(getCacheFreshnessLane("dews")?.producerJob).toBe("compute-dews");
  });

  it("returns null for cache keys without a freshness lane", () => {
    expect(getCacheFreshnessLane("not-a-lane")).toBeNull();
  });
});

describe("isFreshnessWarningHeader", () => {
  it("flags warn-code 110 at the start of any comma-separated Warning element", () => {
    expect(isFreshnessWarningHeader('110 - "Revalidation failed"')).toBe(true);
    expect(isFreshnessWarningHeader('199 - "Misc", 110 - "Revalidation failed"')).toBe(true);
  });

  it("flags the shared degraded/stale warning texts case-insensitively", () => {
    expect(isFreshnessWarningHeader('Response is stale')).toBe(true);
    expect(isFreshnessWarningHeader('Response is DEGRADED')).toBe(true);
  });

  it("ignores other warn codes and unrelated warning text", () => {
    expect(isFreshnessWarningHeader('199 - "Misc warning"')).toBe(false);
    expect(isFreshnessWarningHeader('1100 - "not warn-code 110"')).toBe(false);
    expect(isFreshnessWarningHeader("Response is fresh")).toBe(false);
  });
});

describe("isScheduledRefreshWarning", () => {
  it.each([
    '110 - "Stablecoin detail cache is stale; refresh scheduled"',
    '110 - "Stablecoin detail cache is stale; refresh failed"',
    '199 - "Stablecoin detail cache stale; background refresh queued"',
    '110 - "STABLECOIN   DETAIL CACHE is\nstale; refresh   scheduled"',
  ])("recognizes stale detail-cache refresh warnings: %s", (warningHeader) => {
    expect(isScheduledRefreshWarning(warningHeader)).toBe(true);
  });

  it.each([
    '110 - "Stablecoin detail cache is stale"',
    '110 - "Stablecoin detail cache is fresh; refresh scheduled"',
    '110 - "Stablecoins cache is stale; refresh scheduled"',
    '199 - "Unrelated warning"',
  ])("ignores warnings outside stale detail-cache refreshes: %s", (warningHeader) => {
    expect(isScheduledRefreshWarning(warningHeader)).toBe(false);
  });
});

describe("api-freshness-age", () => {
  it("measures nonnegative age and future skew seconds and validates inputs", () => {
    expect(measureFreshnessAge(1_000.9, 950.2, 60)).toEqual({ ageSeconds: 50, futureSkewSeconds: 0 });
    expect(measureFreshnessAge(1_000, 1_045, 60)).toEqual({ ageSeconds: 0, futureSkewSeconds: 45 });
    expect(() => measureFreshnessAge(Number.NaN, 1_000, 60)).toThrow(TypeError);
    expect(() => measureFreshnessAge(1_000, Number.POSITIVE_INFINITY, 60)).toThrow(TypeError);
    expect(() => measureFreshnessAge(1_000, 999, -1)).toThrow(RangeError);
    expect(() => measureFreshnessAge(1_000, 999, Number.NaN)).toThrow(RangeError);
  });

  it("assesses second-precision timestamps and fails closed on missing, invalid, or excessive future skew", () => {
    expect(assessFreshnessTimestamp(1_000, null)).toEqual({ ageSeconds: null, reason: "missing-timestamp" });
    expect(assessFreshnessTimestamp(1_000, undefined)).toEqual({ ageSeconds: null, reason: "missing-timestamp" });
    expect(assessFreshnessTimestamp(Number.NaN, 1_000)).toEqual({ ageSeconds: null, reason: "invalid-timestamp" });
    expect(assessFreshnessTimestamp(1_000, Number.POSITIVE_INFINITY)).toEqual({ ageSeconds: null, reason: "invalid-timestamp" });
    expect(assessFreshnessTimestamp(1_000, 1_000 + API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC)).toEqual({
      ageSeconds: 0,
      reason: null,
    });
    expect(assessFreshnessTimestamp(1_000, 1_000 + API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC + 1)).toEqual({
      ageSeconds: null,
      reason: "future-timestamp",
    });
    expect(assessFreshnessTimestamp(1_000, 925)).toEqual({ ageSeconds: 75, reason: null });
  });

  it("assesses millisecond-precision timestamps and fails closed on missing, invalid, or excessive future skew", () => {
    const allowedMs = API_FRESHNESS_ALLOWED_FUTURE_SKEW_SEC * 1_000;
    expect(assessFreshnessTimestampMs(100_000, null)).toEqual({ ageMs: null, reason: "missing-timestamp" });
    expect(assessFreshnessTimestampMs(100_000, undefined)).toEqual({ ageMs: null, reason: "missing-timestamp" });
    expect(assessFreshnessTimestampMs(Number.NaN, 100_000)).toEqual({ ageMs: null, reason: "invalid-timestamp" });
    expect(assessFreshnessTimestampMs(100_000, Number.NEGATIVE_INFINITY)).toEqual({ ageMs: null, reason: "invalid-timestamp" });
    expect(() => assessFreshnessTimestampMs(100_000, 100_000, -1)).toThrow(RangeError);
    expect(assessFreshnessTimestampMs(100_000, 100_000 + allowedMs)).toEqual({ ageMs: 0, reason: null });
    expect(assessFreshnessTimestampMs(100_000, 100_000 + allowedMs + 1)).toEqual({
      ageMs: null,
      reason: "future-timestamp",
    });
    expect(assessFreshnessTimestampMs(100_000, 98_500)).toEqual({ ageMs: 1_500, reason: null });
  });
});
