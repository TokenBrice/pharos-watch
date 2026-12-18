import { describe, it, expect, afterEach, vi } from "vitest";
import {
  PYS_APY_SANITY_MAX,
  PYS_MAX_SOURCE_RISK_PENALTY,
  computePysComponents,
  computePysRewardShare,
  computePYS,
  computePYSFromComponents,
  computeSourceRiskScoreFromPenalty,
  computeVenuePenaltyFromWeighted,
  computeVenueRiskWeighted,
  derivePysSourceRiskPenalty,
  deriveVenueRiskTier,
  resolvePysSourceRiskPenalty,
  yieldStabilityToApyVarianceScore,
} from "../yield-scoring";
import { SOURCE_RISK_GOLDEN_ROWS } from "@shared/test-utils/yield-source-risk-golden-fixtures";
import { YIELD_BENCHMARK_SCORE_TTL_SEC } from "@shared/lib/status-thresholds";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import {
  YIELD_BENCHMARK_RECORD_MAX_AGE_SEC,
  assessYieldBenchmarkRate,
  benchmarkRecordAgeSeconds,
  classifyYieldBenchmarkFreshness,
  getYieldBenchmarkRecordMaxAgeSeconds,
  isYieldBenchmarkRatePlausible,
} from "@shared/lib/yield-benchmark-freshness";

const scoringGoldenRows = SOURCE_RISK_GOLDEN_ROWS.map((row) =>
  row.label === "stale-source-age" ? { ...row, input: { sourceOverdue: true } } : row,
);

describe("computeSourceRiskScoreFromPenalty", () => {
  it("returns null for missing or non-finite penalties", () => {
    expect(computeSourceRiskScoreFromPenalty(null)).toBeNull();
    expect(computeSourceRiskScoreFromPenalty(undefined)).toBeNull();
    expect(computeSourceRiskScoreFromPenalty(Number.NaN)).toBeNull();
    expect(computeSourceRiskScoreFromPenalty(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("maps neutral penalty (1) to 0 and max penalty (2.5) to 100", () => {
    expect(computeSourceRiskScoreFromPenalty(1)).toBe(0);
    expect(computeSourceRiskScoreFromPenalty(PYS_MAX_SOURCE_RISK_PENALTY)).toBe(100);
  });

  it("scales midpoints linearly between neutral and max", () => {
    expect(computeSourceRiskScoreFromPenalty(1.75)).toBe(50);
    expect(computeSourceRiskScoreFromPenalty(1.375)).toBe(25);
  });

  it("clamps below-neutral and above-max penalties to the 0-100 range", () => {
    expect(computeSourceRiskScoreFromPenalty(0)).toBe(0);
    expect(computeSourceRiskScoreFromPenalty(5)).toBe(100);
  });
});

describe("resolvePysSourceRiskPenalty", () => {
  it("keeps missing and invalid penalties neutral", () => {
    expect(resolvePysSourceRiskPenalty(null)).toEqual({
      penalty: 1,
      reason: "missing-neutral",
      provided: false,
    });
    expect(resolvePysSourceRiskPenalty(Number.NaN)).toEqual({
      penalty: 1,
      reason: "invalid-neutral",
      provided: false,
    });
  });

  it("clamps explicit penalties to the supported range", () => {
    expect(resolvePysSourceRiskPenalty(0.25)).toEqual({
      penalty: 1,
      reason: "below-min-clamped",
      provided: true,
    });
    expect(resolvePysSourceRiskPenalty(3)).toEqual({
      penalty: PYS_MAX_SOURCE_RISK_PENALTY,
      reason: "above-max-clamped",
      provided: true,
    });
  });
});

describe("computePysRewardShare", () => {
  it("publishes the raw reward ratio even when rewards exceed net APY", () => {
    expect(computePysRewardShare(12, 8)).toBe(1.5);
    expect(computePysRewardShare(4, 8)).toBe(0.5);
  });

  it("caps the reward penalty without capping the measurement", () => {
    expect(derivePysSourceRiskPenalty({ rewardShare: computePysRewardShare(12, 8) })).toBe(1.5);
    expect(derivePysSourceRiskPenalty({ rewardShare: 1 })).toBe(1.5);
  });

  it("keeps invalid or non-positive current APY unmeasured", () => {
    expect(computePysRewardShare(null, 8)).toBeNull();
    expect(computePysRewardShare(1, 0)).toBeNull();
    expect(computePysRewardShare(-1, 8)).toBeNull();
  });
});

describe("derivePysSourceRiskPenalty", () => {
  it("keeps unknown source-risk inputs neutral", () => {
    expect(derivePysSourceRiskPenalty({})).toBe(1);
    expect(derivePysSourceRiskPenalty({ sourceAgeSeconds: 24 * 60 * 60 })).toBe(1);
  });

  it("matches source-risk golden row penalties", () => {
    for (const row of scoringGoldenRows) {
      expect(derivePysSourceRiskPenalty(row.input), row.label).toBeCloseTo(row.expectedDerivedPenalty, 6);
    }
  });

  it("adds measured reward, depth, freshness, switch, bootstrap, and venue penalties", () => {
    expect(derivePysSourceRiskPenalty({
      rewardShare: 0.8,
      sourceDepthRatio: 0.0005,
      sourceOverdue: true,
      sourceSwitchCount30d: 2,
      observationCount30d: 3,
      venueRiskTier: "medium",
    })).toBeCloseTo(2.45, 6);
  });
});

describe("PYS source-risk golden rows", () => {
  it("never improves PYS from source-risk penalty alone", () => {
    for (const row of scoringGoldenRows) {
      const apy30d = row.apy30d ?? 8;
      const safetyScore = row.safetyScore === undefined ? 80 : row.safetyScore;
      const neutral = computePYS({
        apy30d,
        safetyScore,
        apyVarianceScore: 0.1,
        scalingFactor: 8,
        sourceRiskPenalty: 1,
      });
      const penalized = computePYS({
        apy30d,
        safetyScore,
        apyVarianceScore: 0.1,
        scalingFactor: 8,
        sourceRiskPenalty: derivePysSourceRiskPenalty(row.input),
      });

      expect(penalized, row.label).toBeLessThanOrEqual(neutral);
    }
  });

  it("keeps missing source-risk evidence neutral and caps extreme derived penalties", () => {
    expect(derivePysSourceRiskPenalty({
      rewardShare: null,
      sourceDepthRatio: null,
      sourceAgeSeconds: null,
      sourceSwitchCount30d: null,
      observationCount30d: null,
      venueRiskTier: "unknown",
    })).toBe(1);
    expect(derivePysSourceRiskPenalty({
      rewardShare: 1,
      sourceDepthRatio: 0.0001,
      sourceOverdue: true,
      sourceSwitchCount30d: 10,
      observationCount30d: 1,
      venueRiskTier: "high",
    })).toBe(PYS_MAX_SOURCE_RISK_PENALTY);
  });

});

describe("venue-risk rubric (yield v8.3)", () => {
  it("weights the five category sub-scores per the Yearn rubric", () => {
    expect(
      computeVenueRiskWeighted({ audits: 5, centralization: 5, fundsManagement: 5, liquidity: 5, operational: 5 }),
    ).toBeCloseTo(5, 6);
    expect(
      computeVenueRiskWeighted({ audits: 1, centralization: 1, fundsManagement: 1, liquidity: 1, operational: 1 }),
    ).toBeCloseTo(1, 6);
    // 0.2*2 + 0.3*4 + 0.3*3 + 0.15*2 + 0.05*2 = 2.9 (morpho-blue shape)
    expect(
      computeVenueRiskWeighted({ audits: 2, centralization: 4, fundsManagement: 3, liquidity: 2, operational: 2 }),
    ).toBeCloseTo(2.9, 6);
  });

  it("maps weighted scores to the coarse tier (Minimal+Low→low, Medium→medium, Elevated+High→high)", () => {
    expect(deriveVenueRiskTier(1.3)).toBe("low");
    expect(deriveVenueRiskTier(2.49)).toBe("low");
    expect(deriveVenueRiskTier(2.5)).toBe("medium");
    expect(deriveVenueRiskTier(2.4999)).toBe("medium");
    expect(deriveVenueRiskTier(3.49)).toBe("medium");
    expect(deriveVenueRiskTier(3.5)).toBe("high");
    expect(deriveVenueRiskTier(3.4999)).toBe("high");
    expect(deriveVenueRiskTier(4.7)).toBe("high");
    expect(deriveVenueRiskTier(null)).toBe("unknown");
    expect(deriveVenueRiskTier(Number.NaN)).toBe("unknown");
  });

  it("applies a continuous, calibration-preserving penalty curve", () => {
    expect(computeVenuePenaltyFromWeighted(1.5)).toBe(0); // blue-chip no-op
    expect(computeVenuePenaltyFromWeighted(2.0)).toBe(0); // threshold
    expect(computeVenuePenaltyFromWeighted(3.0)).toBeCloseTo(0.15, 6); // legacy medium
    expect(computeVenuePenaltyFromWeighted(4.0)).toBeCloseTo(0.3, 6);
    expect(computeVenuePenaltyFromWeighted(5.0)).toBeCloseTo(0.45, 6);
    expect(computeVenuePenaltyFromWeighted(null)).toBe(0);
  });

  it("prefers the weighted curve over the legacy tier branch when a weighted score is present", () => {
    // weighted 4.4 (clearpool) → +0.36 even though tier would coarsely be "high"
    expect(derivePysSourceRiskPenalty({ venueRiskWeighted: 4.4 })).toBeCloseTo(1.36, 6);
    expect(derivePysSourceRiskPenalty({ venueRiskWeighted: 2, venueRiskTier: "high" })).toBe(1);
    expect(derivePysSourceRiskPenalty({ venueRiskWeighted: Number.NaN, venueRiskTier: "high" })).toBeCloseTo(1.35, 6);
    // absent weighted → legacy tier branch still applies (rollback-safe)
    expect(derivePysSourceRiskPenalty({ venueRiskTier: "high" })).toBeCloseTo(1.35, 6);
    expect(derivePysSourceRiskPenalty({ venueRiskTier: "medium" })).toBeCloseTo(1.15, 6);
  });

  it("adds reviewer-set dependency-concentration penalties", () => {
    expect(derivePysSourceRiskPenalty({ dependencyConcentrationSeverity: "low" })).toBe(1);
    expect(derivePysSourceRiskPenalty({ dependencyConcentrationSeverity: "medium" })).toBeCloseTo(1.1, 6);
    expect(derivePysSourceRiskPenalty({ dependencyConcentrationSeverity: "high" })).toBeCloseTo(1.2, 6);
  });
});

describe("computePysComponents", () => {
  it("computes riskPenalty from safety score", () => {
    const result = computePysComponents({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0.2 });
    expect(result.riskPenalty).toBeCloseTo((101 - 80) / 20);
  });

  it("raises the risk penalty by the configured exponent before computing yield efficiency", () => {
    const result = computePysComponents({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0.2 });
    expect(result.adjustedRiskPenalty).toBeCloseTo(Math.pow(1.05, 1.75), 6);
    expect(result.yieldEfficiency).toBeCloseTo(5 / Math.pow(1.05, 1.75), 6);
  });

  it("adds a weighted slice of benchmark spread to the effective yield", () => {
    const result = computePysComponents({ apy30d: 4.1, benchmarkRate: 1.9358, safetyScore: 68, apyVarianceScore: 0.09 });
    expect(result.benchmarkSpread).toBeCloseTo(2.1642, 4);
    expect(result.benchmarkAdjustment).toBeCloseTo(2.1642 * 0.25, 4);
    expect(result.effectiveYield).toBeCloseTo(4.1 + 2.1642 * 0.25, 4);
  });

  it("floors riskPenalty at 0.5", () => {
    const result = computePysComponents({ apy30d: 5, safetyScore: 100, apyVarianceScore: 0 });
    expect(result.riskPenalty).toBe(0.5); // (101-100)/20 = 0.05, floored to 0.5
  });

  it("defaults null safetyScore to 40", () => {
    const result = computePysComponents({ apy30d: 5, safetyScore: null, apyVarianceScore: 0 });
    expect(result.riskPenalty).toBeCloseTo((101 - 40) / 20);
  });

  it("floors sustainabilityMultiplier at 0.3", () => {
    const result = computePysComponents({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0.9 });
    expect(result.sustainabilityMultiplier).toBe(0.3); // 1.0 - 0.9 = 0.1, floored
  });

  it("applies explicit source-risk penalty after effective yield and before safety scaling", () => {
    const neutral = computePysComponents({ apy30d: 8, safetyScore: 80, apyVarianceScore: 0.1 });
    const penalized = computePysComponents({
      apy30d: 8,
      safetyScore: 80,
      apyVarianceScore: 0.1,
      sourceRiskPenalty: 2,
    });

    expect(neutral.sourceRiskPenalty).toBe(1);
    expect(neutral.sourceRiskPenaltyReason).toBe("missing-neutral");
    expect(penalized.sourceRiskPenalty).toBe(2);
    expect(penalized.rowUtility).toBeCloseTo(neutral.effectiveYield / 2, 6);
    expect(penalized.yieldEfficiency).toBeCloseTo(neutral.yieldEfficiency / 2, 6);
  });
});

describe("computePYS", () => {
  it("returns 0 for non-positive APY", () => {
    expect(computePYS({ apy30d: 0, safetyScore: 80, apyVarianceScore: 0, scalingFactor: 1 })).toBe(0);
    expect(computePYS({ apy30d: -1, safetyScore: 80, apyVarianceScore: 0, scalingFactor: 1 })).toBe(0);
    expect(computePYS({ apy30d: Number.NaN, safetyScore: 80, apyVarianceScore: 0, scalingFactor: 1 })).toBe(0);
  });

  it("caps at 100", () => {
    const result = computePYS({ apy30d: 250, safetyScore: 100, apyVarianceScore: 0, scalingFactor: 10 });
    expect(result).toBe(100);
  });

  it("keeps missing source-risk neutral and applies capped explicit penalties", () => {
    const neutral = computePYS({ apy30d: 12, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 8 });
    const missing = computePYS({
      apy30d: 12,
      safetyScore: 80,
      apyVarianceScore: 0.1,
      scalingFactor: 8,
      sourceRiskPenalty: null,
    });
    const penalized = computePYS({
      apy30d: 12,
      safetyScore: 80,
      apyVarianceScore: 0.1,
      scalingFactor: 8,
      sourceRiskPenalty: 2.5,
    });
    const overCap = computePYS({
      apy30d: 12,
      safetyScore: 80,
      apyVarianceScore: 0.1,
      scalingFactor: 8,
      sourceRiskPenalty: 99,
    });

    expect(missing).toBe(neutral);
    expect(penalized).toBeLessThan(neutral);
    expect(overCap).toBe(penalized);
  });

  it("rewards rows that outperform their benchmark", () => {
    const base = computePYS({ apy30d: 4.1, safetyScore: 68, apyVarianceScore: 0.09, scalingFactor: 8 });
    const benchmarkAware = computePYS({
      apy30d: 4.1,
      safetyScore: 68,
      apyVarianceScore: 0.09,
      scalingFactor: 8,
      benchmarkRate: 1.9358,
    });
    expect(benchmarkAware).toBeGreaterThan(base);
  });

  it("drops to zero when benchmark adjustment makes effective yield non-positive", () => {
    const result = computePYS({
      apy30d: 1,
      safetyScore: 80,
      apyVarianceScore: 0,
      scalingFactor: 8,
      benchmarkRate: 8,
    });
    expect(result).toBe(0);
  });

  describe("USD hurdle re-base (v8.43)", () => {
    const usdBenchmarkRate = 3.95;
    const common = { safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 8, usdBenchmarkRate };

    it("scores equal excess over the local hurdle identically in every currency", () => {
      const usdRow = computePYS({ ...common, apy30d: 4.95, benchmarkRate: usdBenchmarkRate });
      const tryRow = computePYS({ ...common, apy30d: 37.86, benchmarkRate: 36.86 });
      const chfRow = computePYS({ ...common, apy30d: 0.95, benchmarkRate: -0.05 });
      expect(tryRow).toBe(usdRow);
      expect(chfRow).toBe(usdRow);
    });

    it("does not credit a high-rate peg's policy rate as yield", () => {
      const tryAtHurdle = computePYS({ ...common, apy30d: 36.86, benchmarkRate: 36.86 });
      const usdAtHurdle = computePYS({ ...common, apy30d: usdBenchmarkRate, benchmarkRate: usdBenchmarkRate });
      expect(tryAtHurdle).toBe(usdAtHurdle);
    });

    it("leaves USD-benchmarked rows identical to the pre-v8.43 score", () => {
      const input = { apy30d: 8.4, safetyScore: 72, apyVarianceScore: 0.18, scalingFactor: 8, benchmarkRate: usdBenchmarkRate };
      expect(computePYS({ ...input, usdBenchmarkRate })).toBe(computePYS(input));
    });

    it("falls back to the row's own hurdle when the reference rate is absent", () => {
      const withoutReference = computePysComponents({ apy30d: 37.86, benchmarkRate: 36.86, safetyScore: 80, apyVarianceScore: 0.1 });
      expect(withoutReference.hurdleRebase).toBe(0);
      expect(withoutReference.effectiveYield).toBeCloseTo(37.86 + 0.25, 6);
    });

    it("stops crediting a same-currency USD benchmark basis as excess yield (B24)", () => {
      const input = {
        apy30d: 5,
        safetyScore: 80,
        apyVarianceScore: 0.1,
        scalingFactor: 8,
        benchmarkRate: 3.63,
        usdBenchmarkRate: 3.95,
      };
      const effrRowed = computePYS({ ...input, benchmarkCurrency: "USD" });
      expect(effrRowed).toBeLessThan(computePYS(input));
      expect(
        computePysComponents({ ...input, benchmarkCurrency: "USD" }).hurdleRebase,
      ).toBe(0);
      expect(
        computePysComponents({ ...input, benchmarkCurrency: "TRY" }).hurdleRebase,
      ).toBeCloseTo(0.32, 6);
    });

    it("floors the re-based effective yield at zero when a high-rate row misses its hurdle badly", () => {
      expect(computePYS({ ...common, apy30d: 30, benchmarkRate: 36.86 })).toBe(0);
    });
  });

  describe("non-finite measurement guards (B12/B25)", () => {
    it("keeps missing and non-finite variance unavailable", () => {
      for (const apyVarianceScore of [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(computePysComponents({ apy30d: 5, safetyScore: 80, apyVarianceScore }).sustainabilityMultiplier).toBeNull();
        expect(computePYS({ apy30d: 8, safetyScore: 80, apyVarianceScore, scalingFactor: 8 })).toBe(0);
      }
    });

    it("retains full credit for genuinely measured zero variance", () => {
      expect(computePysComponents({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0 }).sustainabilityMultiplier).toBe(1);
    });

    it("preserves unavailable stability while bounding finite measurements", () => {
      expect(yieldStabilityToApyVarianceScore(null)).toBeNull();
      expect(yieldStabilityToApyVarianceScore(undefined)).toBeNull();
      expect(yieldStabilityToApyVarianceScore(Number.NaN)).toBeNull();
      expect(yieldStabilityToApyVarianceScore(Number.POSITIVE_INFINITY)).toBeNull();
      expect(yieldStabilityToApyVarianceScore(0.32)).toBeCloseTo(0.68, 6);
      expect(yieldStabilityToApyVarianceScore(1.4)).toBe(0);
      expect(yieldStabilityToApyVarianceScore(-0.4)).toBe(1);
    });

    it("returns 0 above the absolute APY envelope instead of a perfect score", () => {
      for (const apy30d of [PYS_APY_SANITY_MAX + 1, 1e3, 1e6, 1e308]) {
        expect(computePYS({ apy30d, safetyScore: 100, apyVarianceScore: 0, scalingFactor: 10 })).toBe(0);
      }
      expect(computePYS({ apy30d: PYS_APY_SANITY_MAX, safetyScore: 100, apyVarianceScore: 0, scalingFactor: 10 })).toBe(
        100,
      );
    });

    it("rejects a non-finite effective yield in the component entrypoint", () => {
      const components = computePysComponents({
        apy30d: 8.4,
        benchmarkRate: 4.25,
        safetyScore: 72,
        apyVarianceScore: 0.18,
      });
      for (const effectiveYield of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(computePYSFromComponents(8.4, 8, { ...components, effectiveYield })).toBe(0);
      }
    });
  });

  it("returns 0 for non-positive or invalid scaling", () => {
    expect(computePYS({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0, scalingFactor: 0 })).toBe(0);
    expect(computePYS({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0, scalingFactor: Number.NaN })).toBe(0);
  });

  it("applies scaling factor", () => {
    const base = computePYS({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 1 });
    const scaled = computePYS({ apy30d: 5, safetyScore: 80, apyVarianceScore: 0.1, scalingFactor: 2 });
    expect(scaled).toBeGreaterThan(base);
  });

  it("matches the published methodology example for benchmark-aware source-risk PYS", () => {
    expect(computePYS({
      apy30d: 8.4,
      benchmarkRate: 4.25,
      safetyScore: 72,
      sourceRiskPenalty: 1.2,
      apyVarianceScore: 0.18,
      scalingFactor: 8,
    })).toBe(27);
  });
});

describe("computePYSFromComponents", () => {
  const components = computePysComponents({
    apy30d: 8.4,
    benchmarkRate: 4.25,
    safetyScore: 72,
    sourceRiskPenalty: 1.2,
    apyVarianceScore: 0.18,
  });

  it("matches the published score through the worker entrypoint", () => {
    expect(computePYSFromComponents(8.4, 8, components)).toBe(27);
  });

  it("rejects invalid raw APY even with positive yield components", () => {
    for (const apy of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computePYSFromComponents(apy, 8, components)).toBe(0);
    }
  });

  it("rejects invalid scaling independently of APY and components", () => {
    for (const scaling of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computePYSFromComponents(8.4, scaling, components)).toBe(0);
    }
  });
});

const NOW_SEC = Date.UTC(2026, 8, 12, 12, 0, 0) / 1000;
const healthyMeta = { ageSeconds: 3_600, isFallback: false, fallbackMode: null };

describe("classifyYieldBenchmarkFreshness", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("goes stale past the fetch-age TTL regardless of the observation date", () => {
    expect(classifyYieldBenchmarkFreshness({ ...healthyMeta, ageSeconds: YIELD_BENCHMARK_SCORE_TTL_SEC + 1 })).toBe("stale");
    expect(classifyYieldBenchmarkFreshness({ ...healthyMeta, ageSeconds: null })).toBe("stale");
    expect(classifyYieldBenchmarkFreshness({ ...healthyMeta, ageSeconds: -DAY_SECONDS })).toBe("stale");
  });

  it("goes stale when the observation itself is older than the key's bound, even on a fresh fetch", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SEC * 1000);
    const nineDaysAgo = new Date((NOW_SEC - 9 * DAY_SECONDS) * 1000).toISOString().slice(0, 10);
    expect(
      classifyYieldBenchmarkFreshness(healthyMeta, { recordDate: nineDaysAgo, maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.USD }),
    ).toBe("stale");
    expect(
      classifyYieldBenchmarkFreshness(healthyMeta, { recordDate: nineDaysAgo, maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.RUB }),
    ).toBe("healthy");
  });

  it("admits the Thursday EUR print through Easter Tuesday only", () => {
    const state = (date: string, recordDate = "2026-04-02") => classifyYieldBenchmarkFreshness(
      { ...healthyMeta, key: "EUR" }, { recordDate, nowSec: Date.parse(date) / 1000 },
    );
    expect(state("2026-03-31T23:59Z", "2026-03-26")).toBe("stale");
    expect(state("2026-04-07T23:59Z")).toBe("healthy");
    expect(state("2026-04-08T00:01Z")).toBe("stale");
  });

  it("fails closed when bounded observation evidence is missing, unparseable, or future-dated", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SEC * 1000);
    const bounded = { maxRecordAgeSec: YIELD_BENCHMARK_RECORD_MAX_AGE_SEC.USD };
    expect(classifyYieldBenchmarkFreshness(healthyMeta, { ...bounded, recordDate: null })).toBe("stale");
    expect(classifyYieldBenchmarkFreshness(healthyMeta, { ...bounded, recordDate: "not-a-date" })).toBe("stale");
    expect(classifyYieldBenchmarkFreshness(healthyMeta, { ...bounded, recordDate: "2099-01-01" })).toBe("stale");
  });

  it.each([
    ["2026-11-05", "2026-11-13T12:00:00Z"],
    ["2026-03-26", "2026-04-02T12:00:00Z"],
    ["2026-04-01", "2026-04-10T12:00:00Z"],
  ])("keeps CETES placement %s current through %s, subject to fetch TTL", (recordDate, deadline) => {
    const nowSec = Date.parse(deadline) / 1_000;
    const mxnMeta = { ...healthyMeta, key: "MXN" as const };
    const ageBudget = getYieldBenchmarkRecordMaxAgeSeconds("MXN", recordDate);
    expect(ageBudget).toBe(benchmarkRecordAgeSeconds(recordDate, nowSec));
    expect(classifyYieldBenchmarkFreshness(mxnMeta, { recordDate, nowSec })).toBe("healthy");
    expect(classifyYieldBenchmarkFreshness(mxnMeta, { recordDate, nowSec: nowSec + 1 })).toBe("stale");
    expect(classifyYieldBenchmarkFreshness(
      { ...mxnMeta, ageSeconds: YIELD_BENCHMARK_SCORE_TTL_SEC + 1 }, { recordDate, nowSec },
    )).toBe("stale");
  });

  it.each([
    ["2026-11-12T05:59:59Z", "stale"],
    ["2026-11-12T06:00:00Z", "healthy"],
  ])("uses the Mexico City effective date boundary at %s", (now, expected) => {
    expect(classifyYieldBenchmarkFreshness({ ...healthyMeta, key: "MXN" }, {
      recordDate: "2026-11-12",
      nowSec: Date.parse(now) / 1_000,
    })).toBe(expected);
  });

  it("degrades on feed fallback but not on documented proxy selection alone", () => {
    expect(classifyYieldBenchmarkFreshness({ ...healthyMeta, isFallback: true })).toBe("degraded");
    expect(classifyYieldBenchmarkFreshness({ ...healthyMeta, fallbackMode: "retained" })).toBe("degraded");
    expect(classifyYieldBenchmarkFreshness(healthyMeta)).toBe("healthy");
    expect(classifyYieldBenchmarkFreshness(healthyMeta, { selectionMode: "fallback-usd" })).toBe("degraded");
  });
});

describe("benchmarkRecordAgeSeconds", () => {
  it("returns negative age for far-future observations and rejects unparseable dates", () => {
    expect(benchmarkRecordAgeSeconds("2099-01-01", NOW_SEC)).toBeLessThan(0);
    expect(benchmarkRecordAgeSeconds("not-a-date", NOW_SEC)).toBeNull();
    expect(benchmarkRecordAgeSeconds(null, NOW_SEC)).toBeNull();
    expect(benchmarkRecordAgeSeconds("2026-09-10", NOW_SEC)).toBe(2 * DAY_SECONDS + 12 * 3600);
  });
});

describe("isYieldBenchmarkRatePlausible", () => {
  it("rejects a unit-scale drift even inside the provider's broad range", () => {
    expect(isYieldBenchmarkRatePlausible("USD", 0.43, 4.3)).toBe(false);
    expect(isYieldBenchmarkRatePlausible("TRY", 4, 40)).toBe(false);
    expect(isYieldBenchmarkRatePlausible("EUR", 0.9, 1.9)).toBe(false);
  });

  it("rejects a 100x unit drift for the wide-band policy keys", () => {
    for (const [next, previous] of [[0.004, 0.4], [0.4, 0.004], [-0.004, -0.4]]) {
      expect(isYieldBenchmarkRatePlausible("EUR", next, previous)).toBe(false);
    }
    expect(isYieldBenchmarkRatePlausible("TRY", 0.4, 40)).toBe(false);
    expect(isYieldBenchmarkRatePlausible("RUB", 0.16, 16)).toBe(false);
    expect(isYieldBenchmarkRatePlausible("MXN", 0.07, 7)).toBe(false);
    expect(isYieldBenchmarkRatePlausible("BRL", 0.14, 14)).toBe(false);
    expect(isYieldBenchmarkRatePlausible("TRY", 0, 40)).toBe(false);
  });

  it("admits ordinary moves inside each key's band", () => {
    expect(isYieldBenchmarkRatePlausible("USD", 3.72, 4.33)).toBe(true);
    expect(isYieldBenchmarkRatePlausible("TRY", 42, 40)).toBe(true);
    expect(isYieldBenchmarkRatePlausible("CHF", -0.05, -0.02)).toBe(true);
  });

  it.each([[0.0003, 0.0043, true], [-0.04, -0.005, true], [0.25, 0.05, false], [0.4, 0.004, false]])(
    "checks CHF moves near zero (%s to %s)", (prev, next, ok) => {
      expect(isYieldBenchmarkRatePlausible("CHF", next, prev)).toBe(ok);
    },
  );

  it("admits ordinary moves of up to 50 bp, including sign crossings", () => {
    expect(isYieldBenchmarkRatePlausible("USD", 0.5, 1.0)).toBe(true);
    expect(isYieldBenchmarkRatePlausible("CAD", 0.5, 1.0)).toBe(true);
    expect(isYieldBenchmarkRatePlausible("AUD", 0.25, 0.75)).toBe(true);
    expect(isYieldBenchmarkRatePlausible("CHF", -0.75, -0.25)).toBe(true);
    expect(isYieldBenchmarkRatePlausible("EUR", 0.0, -0.5)).toBe(true);
  });

  it("cannot grade without a finite previous market observation", () => {
    expect(isYieldBenchmarkRatePlausible("USD", 3.72, null)).toBe(true);
    expect(isYieldBenchmarkRatePlausible("USD", 3.72, 0)).toBe(true);
    expect(isYieldBenchmarkRatePlausible("USD", Number.NaN, 3.72)).toBe(false);
  });
});

describe("assessYieldBenchmarkRate", () => {
  const confirmation = {
    recordDate: "2026-09-11",
    nowSec: NOW_SEC,
    previousRejection: { rate: 6, recordDate: "2026-09-10", fetchedAt: Date.UTC(2026, 8, 10, 12) / 1_000 },
  };

  it.each([
    ["2026-09-11", true],
    ["2026-09-10", false],
    ["2026-09-09", false],
    ["2026-09-13", false],
    ["2026-09-31", false],
  ])("confirms a pending September 10 shift only on a later effective fixing (%s)", (recordDate, confirmed) => {
    expect(assessYieldBenchmarkRate("USD", 6.1, 4, { ...confirmation, recordDate })).toEqual({
      accepted: confirmed,
      rejection: confirmed ? null : "relative-band",
      confirmedLevelShift: confirmed,
    });
  });

  it("rejects a one-off spike or a pending level without matching dated evidence", () => {
    expect(assessYieldBenchmarkRate("USD", 6, 4)).toMatchObject({
      accepted: false,
      rejection: "relative-band",
      confirmedLevelShift: false,
    });
    for (const previousRejection of [
      { ...confirmation.previousRejection, rate: 7 },
      { ...confirmation.previousRejection, recordDate: null },
      { ...confirmation.previousRejection, fetchedAt: Date.UTC(2026, 8, 9, 12) / 1_000 },
    ]) {
      expect(assessYieldBenchmarkRate("USD", 6, 4, { ...confirmation, previousRejection })).toMatchObject({
        accepted: false,
        rejection: "relative-band",
        confirmedLevelShift: false,
      });
    }
  });

  it("never confirms a persistent unit-scale drift", () => {
    expect(assessYieldBenchmarkRate("TRY", 0.4, 40, {
      ...confirmation, previousRejection: { ...confirmation.previousRejection, rate: 0.4 },
    })).toEqual({
      accepted: false,
      rejection: "unit-scale",
      confirmedLevelShift: false,
    });
    expect(assessYieldBenchmarkRate("USD", 0.43, 4.3, {
      ...confirmation, previousRejection: { ...confirmation.previousRejection, rate: 0.43 },
    })).toMatchObject({
      accepted: false,
      rejection: "unit-scale",
      confirmedLevelShift: false,
    });
    expect(assessYieldBenchmarkRate("USD", 19.9, 4, {
      ...confirmation, previousRejection: { ...confirmation.previousRejection, rate: 20 },
    })).toMatchObject({ accepted: false, rejection: "relative-band", confirmedLevelShift: false });
  });
});
