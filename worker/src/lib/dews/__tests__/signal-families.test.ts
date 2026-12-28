import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  computeBlacklistSignal,
  computeDivergSignal,
  computeFlowSignal,
  computeLiquiditySignal,
  computePoolSignal,
  computePriceSignal,
  computeSupplySignal,
  computeYieldSignal,
  YIELD_WARNING_SCORES,
} from "../signal-families";
import { YIELD_WARNING_SIGNAL_KEYS } from "@shared/types/yield";
import { makeDewsInput } from "../../__tests__/dews.test-support";
import type { CronProgressReporter, CronResult } from "../../cron-logger";
import type {
  StablecoinsDependencyDiagnostics,
  DewsComputedRow,
  DewsSourceState,
  MalformedPersistedInput,
  PersistedJsonDecodeReason,
} from "../contracts";
import { buildStablecoinsCacheFailureResult, reportDewsProgress } from "../progress";
import { DEWS_THREAT_BANDS, EVIDENCE_STRESS_THRESHOLD, type DewsSignalKey } from "@shared/lib/dews-config";
import { getThreatBand, piecewiseLinear } from "../compatibility";
import * as dewsContracts from "../contracts";
import { classifyEvidenceKinds } from "../evidence-policy";
import { malformedInputDegradesRun } from "../malformed-input";
import { decodeLegacyStressSignals } from "../source-state/legacy-bridge";
import type { SignalResult } from "../types";

describe("DEWS signal family curves", () => {
  it("pins supply availability and blended contraction interpolation", () => {
    expect(computeSupplySignal(makeDewsInput({
      circulatingPrevDayAvailable: false,
      circulatingPrevWeekAvailable: false,
    }))).toEqual({
      value: 0,
      available: false,
      componentCoverage: 0,
      delta1d: null,
      delta7d: null,
      unavailableReason: "supply-history-anchors-missing",
    });

    const result = computeSupplySignal(makeDewsInput({
      // Keep the signal-family fixture's one-billion baseline explicit.
      mcapUsd: 1_000_000_000,
      circulatingCurrent: 98,
      circulatingPrevDay: 100,
      circulatingPrevWeek: 100,
    }));

    expect(result.available).toBe(true);
    expect(result.value).toBeCloseTo(20.5, 5);
    expect(result.delta1d).toBe(-2);
    expect(result.delta7d).toBe(-2);
    expect(result.sizeFactor).toBe(1);
    expect(result.componentCoverage).toBe(1);
  });

  it.each([
    [true, false, 0.6, 27.5, -2, null],
    [false, true, 0.4, 10, null, -2],
  ] as const)("renormalizes supply with day=%s week=%s readable", (day, week, coverage, value, delta1d, delta7d) => {
    const input = makeDewsInput({
      mcapUsd: 1_000_000_000, circulatingCurrent: 98, circulatingPrevDay: 100, circulatingPrevWeek: 100,
      circulatingPrevDayAvailable: day, circulatingPrevWeekAvailable: week,
    });
    const result = computeSupplySignal(input);
    expect(result).toMatchObject({ available: true, componentCoverage: coverage, delta1d, delta7d });
    expect(result.value).toBeCloseTo(value, 5);
    const measuredCalm = computeSupplySignal({
      ...input, circulatingPrevDayAvailable: true, circulatingPrevWeekAvailable: true,
      circulatingPrevDay: day ? 100 : 98, circulatingPrevWeek: week ? 100 : 98,
    });
    expect(measuredCalm.componentCoverage).toBe(1);
    expect(result.value).toBeGreaterThan(measuredCalm.value);
    expect(computeSupplySignal({ ...input, mcapUsd: 10_000_000 }).value).toBeCloseTo(value / 3, 5);
  });

  it("pins pool blend, TVL floor, and smoothing behavior", () => {
    expect(computePoolSignal(makeDewsInput({ weightedBalanceRatio: null, avgPoolStress: 20 }))).toEqual({
      value: 0,
      available: false,
    });

    const result = computePoolSignal(makeDewsInput({
      weightedBalanceRatio: 0.8,
      avgPoolStress: 40,
      topPools: [
        { tvlUsd: 50_000, balanceRatio: 0.1 },
        { tvlUsd: 500_000, balanceRatio: 0.5 },
      ],
      prevPoolValue: 45,
      prevPoolAvailable: true,
      prevPoolComponentCoverage: 1,
    }));

    expect(result.available).toBe(true);
    expect(result.value).toBeCloseTo(39.75, 5);
    expect(result.worstPool).toBe(50);

    // Cycle 1 had no pool evidence, so it persisted `{value: 0, available:
    // false}`. Cycle 2's fresh reading must pass through un-smoothed rather
    // than being averaged with that phantom zero.
    const afterUnavailableCycle = computePoolSignal(makeDewsInput({
      weightedBalanceRatio: 0.8,
      avgPoolStress: 40,
      topPools: [
        { tvlUsd: 50_000, balanceRatio: 0.1 },
        { tvlUsd: 500_000, balanceRatio: 0.5 },
      ],
      prevPoolValue: 0,
      prevPoolAvailable: false,
    }));
    expect(afterUnavailableCycle.value).toBeCloseTo(34.5, 5);
    expect(afterUnavailableCycle.smoothing).toBe("previous-unavailable");
  });

  it("reweights over readable pool components and never publishes unreadable detail as measured calm", () => {
    // balance .5 -> 50 stress, avg stress 50: both required components read 50.
    const base = { weightedBalanceRatio: 0.5, avgPoolStress: 50 };

    const unreadable = computePoolSignal(makeDewsInput({
      ...base, topPools: null, topPoolsUnavailableReason: "top-pools-json-parse-failed",
    }));
    expect(unreadable).toMatchObject({
      available: true,
      value: 50,
      worstPool: null,
      worstPoolStatus: "unavailable",
      worstPoolUnavailableReason: "top-pools-json-parse-failed",
      componentCoverage: 0.75,
    });

    // Eligible pools without a balance measurement are unmeasured, not perfectly balanced.
    const unmeasured = computePoolSignal(makeDewsInput({
      ...base, topPools: [{ tvlUsd: 1_000_000, balanceRatio: null }],
    }));
    expect(unmeasured).toMatchObject({
      value: 50, worstPool: null, worstPoolStatus: "unavailable",
      worstPoolUnavailableReason: "top-pools-balance-unmeasured", componentCoverage: 0.75,
    });

    // A readable list with no eligible (>= $100K) pool is an observed empty set: a measured zero.
    const empty = computePoolSignal(makeDewsInput({ ...base, topPools: [{ tvlUsd: 50_000, balanceRatio: 0.1 }] }));
    expect(empty).toMatchObject({ value: 37.5, worstPool: 0, worstPoolStatus: "empty", componentCoverage: 1 });
    expect(empty).not.toHaveProperty("worstPoolUnavailableReason");

    const balanced = computePoolSignal(makeDewsInput({ ...base, topPools: [{ tvlUsd: 1_000_000, balanceRatio: 1 }] }));
    expect(balanced).toMatchObject({ value: 37.5, worstPool: 0, worstPoolStatus: "observed", componentCoverage: 1 });

    const imbalanced = computePoolSignal(makeDewsInput({
      ...base,
      topPools: [{ tvlUsd: 1_000_000, balanceRatio: 0.5 }, { tvlUsd: 2_000_000, balanceRatio: null }],
    }));
    expect(imbalanced).toMatchObject({ value: 50, worstPool: 50, worstPoolStatus: "observed", componentCoverage: 1 });

    // Losing the pool detail can no longer lower stress below the imbalanced observation.
    expect(unreadable.value).toBeGreaterThanOrEqual(balanced.value);
  });

  it("smooths only against a previous pool reading with the same component coverage", () => {
    const current = { weightedBalanceRatio: 0.5, avgPoolStress: 50, topPools: null, prevPoolValue: 10, prevPoolAvailable: true };

    const sameCoverage = computePoolSignal(makeDewsInput({ ...current, prevPoolComponentCoverage: 0.75 }));
    expect(sameCoverage).toMatchObject({ value: 30, smoothing: "applied" });

    const changedCoverage = computePoolSignal(makeDewsInput({ ...current, prevPoolComponentCoverage: 1 }));
    expect(changedCoverage).toMatchObject({ value: 50, smoothing: "coverage-changed" });

    // Legacy previous rows never recorded coverage, so they cannot vouch for the same blend.
    const legacyPrevious = computePoolSignal(makeDewsInput({ ...current, prevPoolComponentCoverage: null }));
    expect(legacyPrevious).toMatchObject({ value: 50, smoothing: "previous-coverage-unknown" });

    expect(computePoolSignal(makeDewsInput({ weightedBalanceRatio: 0.5, avgPoolStress: 50, topPools: [] })).smoothing)
      .toBe("no-previous");
  });

  it("pins liquidity score and TVL erosion curves", () => {
    expect(computeLiquiditySignal(makeDewsInput({
      liquidityScore: null,
      liquidityScore7dAgo: 100,
      tvlCurrent: 75,
      tvl7dAgo: 100,
    }))).toEqual({ value: 0, available: false, componentCoverage: 0, scoreDelta7d: null, tvlDelta7d: null, liquidityScore: null });

    const result = computeLiquiditySignal(makeDewsInput({
      liquidityScore: 80,
      liquidityScore7dAgo: 100,
      tvlCurrent: 75,
      tvl7dAgo: 100,
    }));

    expect(result.available).toBe(true);
    expect(result.value).toBe(45);
    expect(result.scoreDelta7d).toBe(-20);
    expect(result.tvlDelta7d).toBe(-25);
    expect(result.componentCoverage).toBe(1);
  });

  it.each([
    [null, 100, 40, null, -25],
    [100, null, 50, -20, null],
    [0, 100, 40, null, -25],
    [100, 0, 50, -20, null],
    [Number.NaN, 100, 40, null, -25],
  ])("renormalizes liquidity score anchor %s and TVL anchor %s", (scoreAnchor, tvlAnchor, value, scoreDelta7d, tvlDelta7d) => {
    const input = makeDewsInput({
      liquidityScore: 80, liquidityScore7dAgo: scoreAnchor, tvlCurrent: 75, tvl7dAgo: tvlAnchor,
    });
    const result = computeLiquiditySignal(input);
    expect(result).toMatchObject({ available: true, componentCoverage: 0.5, value, scoreDelta7d, tvlDelta7d });
    const measuredCalm = computeLiquiditySignal({
      ...input, liquidityScore7dAgo: scoreDelta7d === null ? 80 : 100, tvl7dAgo: tvlDelta7d === null ? 75 : 100,
    });
    expect(measuredCalm.componentCoverage).toBe(1);
    expect(measuredCalm.value).toBe(value! / 2);
  });

  it("publishes explicit unavailable liquidity coverage and null deltas when neither leg is readable", () => {
    expect(computeLiquiditySignal(makeDewsInput({
      liquidityScore: 80, liquidityScore7dAgo: null, tvlCurrent: null, tvl7dAgo: null,
    }))).toEqual({ value: 0, available: false, componentCoverage: 0, scoreDelta7d: null, tvlDelta7d: null });
  });

  it("pins price confidence scores and transition bonus exceptions", () => {
    expect(computePriceSignal(makeDewsInput({ price: null, priceConfidence: null }))).toEqual({
      value: 100,
      available: true,
      confidence: null,
    });
    expect(computePriceSignal(makeDewsInput({ priceConfidence: "low", prevPriceConfidence: "high" })).value).toBe(75);
    expect(computePriceSignal(makeDewsInput({ priceConfidence: "single-source", prevPriceConfidence: "high" })).value).toBe(25);
    expect(computePriceSignal(makeDewsInput({ priceConfidence: "fallback" })).value).toBe(80);

    // An absent or unrecognised tier is unvalidated evidence, so it scores as
    // the worst known tier instead of the best one.
    const missing = computePriceSignal(makeDewsInput({ priceConfidence: null }));
    expect(missing.value).toBe(80);
    expect(missing.warnings).toEqual(["price-confidence-unmapped"]);
    expect(computePriceSignal(makeDewsInput({ priceConfidence: "  " })).value).toBe(80);
    expect(computePriceSignal(makeDewsInput({ priceConfidence: "brand-new-tier" })).value).toBe(80);
  });

  it("pins divergence curve anchors, non-USD damping, smoothing, and unavailable peg references", () => {
    expect(computeDivergSignal(makeDewsInput({
      pegReferenceAvailable: false,
      pegReferenceUnavailableReason: "thin-reference",
    }))).toEqual({
      value: 0,
      available: false,
      unavailableReason: "thin-reference",
    });

    const usd = computeDivergSignal(makeDewsInput({ price: 0.9925 }));
    expect(usd.available).toBe(true);
    expect(usd.value).toBeCloseTo(50, 5);
    expect(usd.primaryDevBps).toBe(75);

    const eur = computeDivergSignal(makeDewsInput({ pegType: "peggedEUR", price: 0.9925 }));
    expect(eur.value).toBeCloseTo(35, 5);

    const smoothed = computeDivergSignal(makeDewsInput({
      price: 0.9925,
      prevDivergValue: 10,
      prevDivergAvailable: true,
    }));
    expect(smoothed.value).toBeCloseTo(30, 5);

    const afterUnavailableCycle = computeDivergSignal(makeDewsInput({
      price: 0.9925,
      prevDivergValue: 0,
      prevDivergAvailable: false,
    }));
    expect(afterUnavailableCycle.value).toBeCloseTo(50, 5);
  });

  it.each([
    [null, 1, true, 0],
    [null, 0.9, true, 100],
    [0.9, null, true, 100],
    [null, null, false, 0],
    [0, -1, false, 0],
    [Number.NaN, Number.POSITIVE_INFINITY, false, 0],
    [0, 0.9, true, 100],
  ])("admits primary %s and independent DEX %s legs separately", (price, dexPriceUsd, available, value) => {
    const result = computeDivergSignal(makeDewsInput({ price, dexPriceUsd }));
    expect(result.available).toBe(available);
    expect(result.value).toBe(value);
  });

  it("fails closed on a non-positive price instead of publishing zero divergence", () => {
    // A zero/negative price is not "no divergence": the canonical derivation
    // returns null for it, and coercing that to 0 would report calm on a price
    // that cannot be a price.
    expect(computeDivergSignal(makeDewsInput({ price: 0 }))).toEqual({
      value: 0,
      available: false,
      unavailableReason: "invalid-price",
    });
    expect(computeDivergSignal(makeDewsInput({ price: -1 }))).toEqual({
      value: 0,
      available: false,
      unavailableReason: "invalid-price",
    });

    // A bad DEX price is dropped from the cross-source legs; the valid primary
    // deviation still reports rather than being diluted by a coerced zero.
    const badDex = computeDivergSignal(makeDewsInput({ price: 0.9925, dexPriceUsd: 0 }));
    expect(badDex.available).toBe(true);
    expect(badDex.primaryDevBps).toBe(75);
    expect(badDex.dexDevBps).toBeUndefined();
    expect(badDex.spreadBps).toBe(75);
  });

  it("pins blacklist count and spike multiplier curves", () => {
    expect(computeBlacklistSignal(makeDewsInput({ hasBlacklistTracking: false }))).toEqual({
      value: 0,
      available: false,
    });

    const result = computeBlacklistSignal(makeDewsInput({
      hasBlacklistTracking: true,
      blacklistEvents24h: 10,
      blacklistEvents7d: 14,
    }));

    expect(result.available).toBe(true);
    expect(result.value).toBe(66);
    expect(result.events24h).toBe(10);
    expect(result.events7d).toBe(14);
    expect(result.spikeRatio).toBe(5);
  });

  it("pins mint-burn flow fallbacks and burn pressure curves", () => {
    expect(computeFlowSignal(makeDewsInput({
      burnVolume24hUsd: 1_000_000,
      mintVolume24hUsd: 0,
      burnBaseline30dUsd: 100_000,
      flowBaselineDays: 3,
      flowDataAgeDays: 0.1,
    }))).toEqual({
      value: 0,
      available: false,
      baselineDays: 3,
      unavailableReason: "mint-burn-baseline-too-short",
    });
    expect(computeFlowSignal(makeDewsInput({
      burnVolume24hUsd: 1_000_000,
      mintVolume24hUsd: 0,
      burnBaseline30dUsd: 100_000,
      flowBaselineDays: 14,
      flowDataAgeDays: 3,
    }))).toEqual({
      value: 0,
      available: false,
      baselineDays: 14,
      unavailableReason: "mint-burn-stale",
    });

    const result = computeFlowSignal(makeDewsInput({
      burnVolume24hUsd: 2_000_000,
      mintVolume24hUsd: 0,
      burnBaseline30dUsd: 0,
      flowDataAgeDays: 0.1,
      flowBaselineDays: 14,
    }));

    expect(result.available).toBe(true);
    expect(result.burnSurge).toBe(5);
    expect(result.burnToMintRatio).toBeUndefined();
    expect(result.burnToMintRatioUnavailableReason).toBe("zero-mint-volume");
    expect(result.value).toBe(85);
    expect(result.net24hUsd).toBe(-2_000_000);
    expect(result.baselineDays).toBe(14);
  });

  it("withholds isolated flow with no net outflow", () => {
    expect(computeFlowSignal(makeDewsInput({
      flowIsolated: true,
      burnVolume24hUsd: 1_000_000,
      mintVolume24hUsd: 1_000_000,
      burnBaseline30dUsd: 100_000,
      flowBaselineDays: 30,
    }))).toEqual({
      value: 0,
      available: false,
      baselineDays: 30,
      flowScope: "isolated-canonical-leg",
      burnVolume24hUsd: 1_000_000,
      mintVolume24hUsd: 1_000_000,
      unavailableReason: "mint-burn-isolated-no-outflow",
    });
  });

  it.each([
    [1, 33_170_000, 50_000, 0.002],
    [95.485278, 33_170_000, 50_000, 0.190970556],
    [500_000, 5e9, 500_000, 100],
    [500_000, 100e9, 1_000_000, 50],
  ])("tapers both stress ratios for $%s in burns at $%s market cap", (burn, mcapUsd, threshold, stress) => {
    const result = computeFlowSignal(makeDewsInput({ mcapUsd, burnVolume24hUsd: burn, mintVolume24hUsd: 0,
      burnBaseline30dUsd: burn / 30, flowBaselineDays: 30 }));
    expect(result).toMatchObject({ available: true, burnMaterialityUsd: threshold, burnVolume24hUsd: burn, net24hUsd: -burn });
    expect(result.value).toBeCloseTo(stress, 6);
    expect(computeFlowSignal(makeDewsInput({ mcapUsd, burnVolume24hUsd: burn, mintVolume24hUsd: 0,
      burnBaseline30dUsd: burn / 30, flowBaselineDays: 30, flowEpochIssue: undefined })).value).toBe(100);
  });

  it.each([
    ["mint-burn-current-accounting-transition", false, 0],
    ["mint-burn-baseline-accounting-transition", true, 5],
    ["mint-burn-accounting-epoch-missing", true, 5],
    [undefined, true, 5],
    [null, true, 5],
  ] as const)("scores only comparable flow components (%s)", (flowEpochIssue, available, value) => {
    const result = computeFlowSignal(makeDewsInput({ mcapUsd: 1e9, burnVolume24hUsd: 100_000, mintVolume24hUsd: 100_000,
      burnBaseline30dUsd: flowEpochIssue ? 23_333 : 100_000, flowBaselineDays: 30, flowEpochIssue }));
    expect(result).toMatchObject({ value, available, burnVolume24hUsd: 100_000, mintVolume24hUsd: 100_000 });
    if (flowEpochIssue == null) expect(result.burnSurge).toBe(1);
    else expect(result.burnSurge).toBeUndefined();
    if (available && flowEpochIssue != null) expect(result).toMatchObject({
      burnSurgeUnavailableReason: flowEpochIssue, componentCoverage: 0.4,
    });
    if (!available) {
      expect(result.unavailableReason).toBe(flowEpochIssue);
      expect(result.burnToMintRatio).toBeUndefined();
    }
  });

  it("never scores flow from valuation that missing prices could alter", () => {
    const scored = { burnVolume24hUsd: 1_000_000, mintVolume24hUsd: 0, burnBaseline30dUsd: 100_000, flowBaselineDays: 14, flowDataAgeDays: 0.1 };
    const unavailable = (unavailableReason: string) => ({ value: 0, available: false, baselineDays: 14, unavailableReason });
    // Mixed 24h window (unpriced mint beside priced burns) cannot read as a burn surge.
    expect(computeFlowSignal(makeDewsInput({ ...scored, flowValuation24h: "partial" })))
      .toEqual(unavailable("mint-burn-valuation-partial"));
    // Legacy 24h buckets with unrecorded coverage are unknown, never complete.
    expect(computeFlowSignal(makeDewsInput({ ...scored, flowValuation24h: "unknown" })))
      .toEqual(unavailable("mint-burn-valuation-unknown"));
    // Unpriced baseline burns understate the baseline and would overstate the surge.
    expect(computeFlowSignal(makeDewsInput({ ...scored, flowBurnBaselineValuation: "partial" })))
      .toMatchObject(unavailable("mint-burn-baseline-valuation-partial"));
    // A historical baseline cannot authorize a score without complete valuation.
    expect(computeFlowSignal(makeDewsInput({ ...scored, flowBurnBaselineValuation: "unknown" })))
      .toMatchObject(unavailable("mint-burn-baseline-valuation-unknown"));
    // Genuine empty activity stays a measured zero.
    expect(computeFlowSignal(makeDewsInput({ ...scored, burnVolume24hUsd: 0 }))).toMatchObject({ available: true, value: 0 });
  });

  it("pins legacy yield warning scores", () => {
    expect(computeYieldSignal(makeDewsInput())).toEqual({ value: 0, available: false });

    const result = computeYieldSignal(makeDewsInput({
      yieldWarnings: ["yield-spike", "yield-divergence", "tvl-outflow"],
    }));

    expect(result.available).toBe(true);
    expect(result.value).toBe(90);
    expect(result.warnings).toEqual(["yield-spike", "yield-divergence", "tvl-outflow"]);
  });

  it("publishes no yield verdict when every warning carries zero scored stress", () => {
    const zeroYield = computeYieldSignal(makeDewsInput({ yieldWarnings: ["zero-yield"] }));
    expect(zeroYield.available).toBe(false);
    expect(zeroYield.value).toBe(0);
    expect(zeroYield.warnings).toEqual(["zero-yield"]);

    expect(computeYieldSignal(makeDewsInput({ yieldWarnings: ["not-a-real-signal"] })).available).toBe(false);

    // A scored key alongside an unscored one still has a verdict.
    const mixed = computeYieldSignal(makeDewsInput({ yieldWarnings: ["zero-yield", "yield-spike"] }));
    expect(mixed.available).toBe(true);
    expect(mixed.value).toBe(30);
  });

  it("scores every warning key the yield producer can emit", () => {
    for (const key of YIELD_WARNING_SIGNAL_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(YIELD_WARNING_SCORES, key), key).toBe(true);
    }
  });

  it("counts a reward-heavy venue once and keeps both recorded attributions", () => {
    expect(computeYieldSignal(makeDewsInput({ yieldWarnings: ["reward-heavy"],
      yieldSourceRisk: { rewardShare: 0.9 } }))).toMatchObject({
      value: 20, available: true, warnings: ["reward-heavy", "structured-reward-heavy"],
    });
  });

  it.each([
    ["structured-reward-heavy", { yieldSourceRisk: { rewardShare: 0.6 } }, 20],
    ["structured-thin-source-depth", { yieldSourceRisk: { sourceDepthRatio: 0.0005 } }, 35],
    ["structured-stale-source", { yieldSourceOverdue: true, yieldSourceRisk: { sourceAgeSeconds: 7 * 60 * 60 } }, 15],
    ["structured-source-switch", { yieldSourceRisk: { sourceSwitchCount30d: 1 } }, 20],
    ["structured-source-risk-penalty", { yieldSourceRisk: { sourceRiskPenalty: 1.5 } }, 20],
    ["structured-medium-risk-venue", { yieldSourceRisk: { venueRiskTier: "medium" } }, 10],
    ["structured-high-risk-venue", { yieldSourceRisk: { venueRiskTier: "high" } }, 25],
    ["structured-rank-source-switch", { yieldRankChangeAttribution: { primaryDriver: "source-switch" } }, 20],
    ["structured-rank-source-risk", { yieldRankChangeAttribution: { primaryDriver: "source-risk" } }, 20],
  ] as const)("pins structured yield branch %s", (warning, override, value) => {
    const result = computeYieldSignal(makeDewsInput(override));

    expect(result.available).toBe(true);
    expect(result.value).toBe(value);
    expect(result.warnings).toContain(warning);
  });

  it("counts a static branch and its rank-attribution twin once (B31)", () => {
    const switched = computeYieldSignal(makeDewsInput({
      yieldSourceRisk: { sourceSwitchCount30d: 1 },
      yieldRankChangeAttribution: { primaryDriver: "source-switch" },
    }));
    expect(switched.value).toBe(20);
    expect(switched.warnings).toEqual(["structured-source-switch"]);

    const penalised = computeYieldSignal(makeDewsInput({
      yieldSourceRisk: { sourceRiskPenalty: 1.5 },
      yieldRankChangeAttribution: { primaryDriver: "source-risk" },
    }));
    expect(penalised.value).toBe(20);
    expect(penalised.warnings).toEqual(["structured-source-risk-penalty"]);

    // The driver branch still carries rows the static line cannot see: a 1.2
    // penalty drove the rank move but sits below the static 1.5 threshold.
    const driverOnly = computeYieldSignal(makeDewsInput({
      yieldSourceRisk: { sourceRiskPenalty: 1.2 },
      yieldRankChangeAttribution: { primaryDriver: "source-risk" },
    }));
    expect(driverOnly.value).toBe(20);
    expect(driverOnly.warnings).toEqual(["structured-rank-source-risk"]);
  });
});

describe("reportDewsProgress", () => {
  it("does nothing when no progress reporter is configured", async () => {
    await expect(reportDewsProgress(undefined, "scoring", { validationFailures: 0 })).resolves.toBeUndefined();
  });

  it("forwards the stage, DEWS-prefixed message, and metadata exactly once", async () => {
    const reporter = vi.fn<CronProgressReporter>(async () => {});
    const metadata = { rowsComputed: 12, rowsWritten: 10, sourceFailures: 2, validationFailures: 1 };

    await reportDewsProgress(reporter, "persistence", metadata);

    expect(reporter).toHaveBeenCalledTimes(1);
    expect(reporter).toHaveBeenCalledWith({ stage: "persistence", message: "DEWS persistence", metadata });
  });

  it("propagates a reporter failure instead of hiding it", async () => {
    const failure = new Error("progress write failed");
    const reporter = async () => {
      throw failure;
    };

    await expect(reportDewsProgress(reporter, "scoring", { validationFailures: 0 })).rejects.toBe(failure);
  });
});

describe("buildStablecoinsCacheFailureResult", () => {
  const stablecoins: StablecoinsDependencyDiagnostics = {
    generationId: "stablecoins-cache:1791991846",
    updatedAt: 1_791_991_846,
    ageSeconds: 1539,
    freshnessBudgetSec: 1380,
    reason: "stale-generation",
  };

  function parseMetadata(result: CronResult): Record<string, unknown> {
    return JSON.parse(result.metadata ?? "{}") as Record<string, unknown>;
  }

  it("withholds publication and names the unavailable stablecoins cohort", () => {
    const result = buildStablecoinsCacheFailureResult("cohort-age-1539s-exceeds-1380s", stablecoins);

    expect(result.itemCount).toBe(0);
    expect(result.status).toBe("degraded");
    expect(result.productivity).toEqual({
      productive: false,
      reason: "dews-generation-withheld-degraded",
      publications: [],
    });
    expect(parseMetadata(result)).toEqual({
      rowsRead: 0,
      rowsWritten: 0,
      rowsDropped: 0,
      reason: "dews-cohort-dependency-unavailable",
      dependencies: { stablecoins },
      degradedSources: ["stablecoins-cache"],
      publicationPointerWritten: false,
      freshnessSentinelPublished: false,
      sourceCoverage: { stablecoins: 0 },
      sourceFailures: [{ source: "stablecoins-cache", reason: "cohort-age-1539s-exceeds-1380s" }],
      fallbackMode: "stablecoins-cache-unavailable",
      validationFailures: 1,
    });
  });

  it("records the caller's dependency read instead of inventing a fresh cohort", () => {
    const readFailed: StablecoinsDependencyDiagnostics = {
      generationId: null,
      updatedAt: null,
      ageSeconds: null,
      freshnessBudgetSec: 1380,
      reason: "read-failed",
    };

    const metadata = parseMetadata(buildStablecoinsCacheFailureResult("read-failed", readFailed));

    expect(metadata.dependencies).toEqual({ stablecoins: readFailed });
    expect(metadata.sourceFailures).toEqual([{ source: "stablecoins-cache", reason: "read-failed" }]);
  });
});

describe("piecewiseLinear", () => {
  const anchors: [number, number][] = [
    [0, 0],
    [1, 15],
    [3, 40],
    [5, 65],
    [10, 85],
    [20, 100],
  ];

  it("returns 0 at lower bound", () => {
    expect(piecewiseLinear(0, anchors)).toBe(0);
  });

  it("returns exact anchor value", () => {
    expect(piecewiseLinear(3, anchors)).toBe(40);
  });

  it("interpolates between anchors", () => {
    // Between [1, 15] and [3, 40]: at 2, expect 15 + (40-15) * (2-1)/(3-1) = 27.5
    expect(piecewiseLinear(2, anchors)).toBeCloseTo(27.5, 1);
  });

  it("clamps at maximum anchor", () => {
    expect(piecewiseLinear(30, anchors)).toBe(100);
  });

  it("returns last anchor value for Infinity input", () => {
    expect(piecewiseLinear(Infinity, anchors)).toBe(100);
  });

  it("returns first anchor value for -Infinity input", () => {
    expect(piecewiseLinear(-Infinity, anchors)).toBe(0);
  });

  it("returns 0 for an empty anchor set instead of throwing", () => {
    expect(piecewiseLinear(50, [])).toBe(0);
    expect(piecewiseLinear(-1, [])).toBe(0);
  });

  it("clamps at both anchors exactly and interpolates uneven segments", () => {
    const uneven: [number, number][] = [
      [10, 5],
      [20, 50],
      [40, 100],
    ];
    expect(piecewiseLinear(0, uneven)).toBe(5);
    expect(piecewiseLinear(10, uneven)).toBe(5);
    expect(piecewiseLinear(15, uneven)).toBeCloseTo(27.5, 5);
    expect(piecewiseLinear(30, uneven)).toBeCloseTo(75, 5);
    expect(piecewiseLinear(40, uneven)).toBe(100);
    expect(piecewiseLinear(41, uneven)).toBe(100);
  });

  it("holds a single anchor constant across the whole domain", () => {
    const single: [number, number][] = [[10, 7]];
    expect(piecewiseLinear(-5, single)).toBe(7);
    expect(piecewiseLinear(10, single)).toBe(7);
    expect(piecewiseLinear(100, single)).toBe(7);
  });

  it("maps NaN to 0 rather than to the first anchor value", () => {
    const uneven: [number, number][] = [
      [10, 5],
      [20, 50],
    ];
    expect(piecewiseLinear(Number.NaN, uneven)).toBe(0);
  });
});

describe("getThreatBand", () => {
  // Threshold-independent pins only: the band edges are derived from
  // DEWS_THREAT_BANDS below, so retuning a band does not restate it here.
  it.each([
    [0, "CALM"],
    [100, "DANGER"],
  ] as const)("score %d => %s", (score, band) => {
    expect(getThreatBand(score)).toBe(band);
  });

  it("treats every configured band upper as an inclusive boundary", () => {
    for (let index = 0; index < DEWS_THREAT_BANDS.length; index++) {
      const band = DEWS_THREAT_BANDS[index];
      expect(getThreatBand(band.upper)).toBe(band.band);
    }
    for (let index = 0; index < DEWS_THREAT_BANDS.length - 1; index++) {
      expect(getThreatBand(DEWS_THREAT_BANDS[index].upper + 1)).toBe(DEWS_THREAT_BANDS[index + 1].band);
    }
  });

  it("falls through to DANGER above the final configured upper", () => {
    const last = DEWS_THREAT_BANDS[DEWS_THREAT_BANDS.length - 1];
    expect(getThreatBand(last.upper + 1)).toBe("DANGER");
    expect(getThreatBand(1000)).toBe("DANGER");
  });

  it("keeps negative scores in CALM and admits fractional scores", () => {
    expect(getThreatBand(-1)).toBe("CALM");
    expect(getThreatBand(15.5)).toBe("WATCH");
  });
});

// Type assertions are checked by `npm run typecheck:tests:worker`; Vitest transpiles
// them away. The namespace import is the executable owner of this type-only
// contract module, and its emptiness below is the runtime half of the same
// boundary: wire contracts may not grow runtime state or side effects.
expectTypeOf<PersistedJsonDecodeReason>().toEqualTypeOf<"missing" | "json-parse-failed" | "invalid-shape"
  | "aggregate-clock-unavailable" | "aggregate-clock-invalid" | "aggregate-clock-future">();
expectTypeOf<MalformedPersistedInput["degradesRun"]>().toEqualTypeOf<boolean>();
expectTypeOf<MalformedPersistedInput["reason"]>().toEqualTypeOf<PersistedJsonDecodeReason>();
expectTypeOf<StablecoinsDependencyDiagnostics["reason"]>().toEqualTypeOf<string | null>();
expectTypeOf<DewsComputedRow["stablecoinId"]>().toEqualTypeOf<string>();
expectTypeOf<DewsSourceState["dependencyDiagnostics"]>().toHaveProperty("psi");

describe("DEWS wire contracts", () => {
  it("stays a type-only module with no runtime exports", () => {
    expect(Object.keys(dewsContracts)).toEqual([]);
  });
});

function observed(value: number): SignalResult {
  return { value, available: true };
}

function unavailable(value = 0): SignalResult {
  return { value, available: false };
}

function withSignals(overrides: Partial<Record<DewsSignalKey, SignalResult>>): Record<DewsSignalKey, SignalResult> {
  return {
    supply: unavailable(),
    pool: unavailable(),
    liq: unavailable(),
    price: unavailable(),
    diverg: unavailable(),
    black: unavailable(),
    flow: unavailable(),
    yield: unavailable(),
    ...overrides,
  };
}

describe("classifyEvidenceKinds", () => {
  it("ignores unavailable readings even when their values clear the threshold", () => {
    const signals = withSignals({
      diverg: unavailable(100),
      pool: unavailable(100),
      liq: unavailable(100),
      flow: unavailable(100),
      black: unavailable(100),
      yield: unavailable(100),
    });
    expect(classifyEvidenceKinds(signals, 1)).toEqual([]);
  });

  it("requires an available divergence value at or above the evidence threshold", () => {
    expect(classifyEvidenceKinds(withSignals({ diverg: observed(EVIDENCE_STRESS_THRESHOLD - 0.01) }), 1)).toEqual([]);
    expect(classifyEvidenceKinds(withSignals({ diverg: observed(EVIDENCE_STRESS_THRESHOLD) }), 1)).toEqual([
      "market-price",
    ]);
  });

  it("groups pool or liquidity stress under one dex-liquidity kind", () => {
    expect(classifyEvidenceKinds(withSignals({ pool: observed(EVIDENCE_STRESS_THRESHOLD) }), 1)).toEqual([
      "dex-liquidity",
    ]);
    expect(classifyEvidenceKinds(withSignals({ liq: observed(EVIDENCE_STRESS_THRESHOLD) }), 1)).toEqual([
      "dex-liquidity",
    ]);
    expect(
      classifyEvidenceKinds(
        withSignals({ pool: observed(100), liq: observed(100) }),
        1,
      ),
    ).toEqual(["dex-liquidity"]);
  });

  it("maps flow, issuer-control, and yield without borrowing supply or price evidence", () => {
    const signals = withSignals({
      supply: observed(100),
      price: observed(100),
      flow: observed(EVIDENCE_STRESS_THRESHOLD),
      black: observed(EVIDENCE_STRESS_THRESHOLD),
      yield: observed(EVIDENCE_STRESS_THRESHOLD),
    });
    expect(classifyEvidenceKinds(signals, 1)).toEqual(["flow", "issuer-control", "yield"]);
  });

  it("adds systemic evidence only for a PSI amplifier strictly above one", () => {
    expect(classifyEvidenceKinds(withSignals({}), 0.5)).toEqual([]);
    expect(classifyEvidenceKinds(withSignals({}), 1)).toEqual([]);
    expect(classifyEvidenceKinds(withSignals({}), 1.001)).toEqual(["systemic"]);
  });

  it("returns all kinds in canonical order", () => {
    const signals = withSignals({
      diverg: observed(EVIDENCE_STRESS_THRESHOLD),
      pool: observed(EVIDENCE_STRESS_THRESHOLD),
      flow: observed(EVIDENCE_STRESS_THRESHOLD),
      black: observed(EVIDENCE_STRESS_THRESHOLD),
      yield: observed(EVIDENCE_STRESS_THRESHOLD),
    });
    expect(classifyEvidenceKinds(signals, 1.2)).toEqual([
      "market-price",
      "dex-liquidity",
      "flow",
      "issuer-control",
      "yield",
      "systemic",
    ]);
  });
});

describe("malformedInputDegradesRun", () => {
  it("degrades the run only for aggregate-scope malformed input", () => {
    expect(malformedInputDegradesRun(true, "aggregate")).toBe(true);
  });

  it("treats a missing stablecoin id as aggregate scope", () => {
    expect(malformedInputDegradesRun(true, "")).toBe(true);
  });

  it("quarantines an asset-scoped malformed input without degrading the run", () => {
    expect(malformedInputDegradesRun(true, "usdc-circle")).toBe(false);
  });

  it("never degrades when the caller did not classify the input as run-degrading", () => {
    expect(malformedInputDegradesRun(false, "aggregate")).toBe(false);
    expect(malformedInputDegradesRun(false, "usdc-circle")).toBe(false);
  });
});

const COMPUTED_AT = 1_700_000_000;

describe("decodeLegacyStressSignals", () => {
  it.each([false, true])("retains readable composite coverage in flat/enveloped rows (wrapped=%s)", (wrapped) => {
    const signals = {
      supply: { value: 65, available: true, componentCoverage: 0.6, delta1d: -5, delta7d: null },
      liq: { value: 0, available: false, componentCoverage: 0, scoreDelta7d: null, tvlDelta7d: null },
      pool: { value: 25, available: true, componentCoverage: 1 },
    };
    expect(decodeLegacyStressSignals(JSON.stringify(wrapped ? { signals } : signals), COMPUTED_AT))
      .toEqual({ ok: true, payload: signals });
  });

  it.each([null, "1", -0.5, 2])("keeps invalid or unknown coverage %s unknown rather than full or calm", (coverage) => {
    expect(decodeLegacyStressSignals(JSON.stringify({
      supply: { value: 10, available: true, componentCoverage: coverage },
    }), COMPUTED_AT)).toEqual({
      ok: true, payload: { supply: { value: 10, available: true, componentCoverage: null } },
    });
  });

  it("passes a pre-envelope flat signals map through unchanged", () => {
    const legacy = {
      supply: { value: 5, available: true },
      pool: { value: 12, delta1d: -0.04 },
    };

    expect(decodeLegacyStressSignals(JSON.stringify(legacy), COMPUTED_AT)).toEqual({
      ok: true,
      payload: legacy,
    });
  });

  it("unwraps the envelope signals and never treats envelope metadata as a signal", () => {
    const wrapped = {
      signals: { supply: { value: 8, available: false } },
      amplifiers: { psi: 1.2, contagion: 1.1 },
      baseScore: 30,
      finalScore: 42,
      evidenceKinds: ["market-price"],
    };

    expect(decodeLegacyStressSignals(JSON.stringify(wrapped), COMPUTED_AT)).toEqual({
      ok: true,
      payload: { supply: { value: 8, available: false } },
    });
  });

  it("reports a missing blob distinctly from a failed parse", () => {
    expect(decodeLegacyStressSignals(null, COMPUTED_AT)).toEqual({ ok: false, reason: "missing" });
    expect(decodeLegacyStressSignals("", COMPUTED_AT)).toEqual({ ok: false, reason: "json-parse-failed" });
    expect(decodeLegacyStressSignals("{not-json", COMPUTED_AT)).toEqual({ ok: false, reason: "json-parse-failed" });
  });

  it.each(["[]", "\"signals\"", "3", "null"])("rejects the non-record root %s as an invalid shape", (payload) => {
    expect(decodeLegacyStressSignals(payload, COMPUTED_AT)).toEqual({ ok: false, reason: "invalid-shape" });
  });

  it("drops malformed signal entries while keeping readable siblings", () => {
    const payload = {
      supply: { value: 5, available: true },
      pool: "unavailable",
      liq: { value: "9" },
      flow: { value: 3, burnSurge: 1.4, warnings: ["partial-coverage"] },
    };

    expect(decodeLegacyStressSignals(JSON.stringify(payload), COMPUTED_AT)).toEqual({
      ok: true,
      payload: {
        supply: { value: 5, available: true },
        flow: { value: 3, burnSurge: 1.4, warnings: ["partial-coverage"] },
      },
    });
  });

  it("drops a non-finite value read from JSON instead of hydrating it", () => {
    expect(decodeLegacyStressSignals('{"supply":{"value":1e400},"pool":{"value":4}}', COMPUTED_AT)).toEqual({
      ok: true,
      payload: { pool: { value: 4 } },
    });
  });

  it("falls back to the flat interpretation when the envelope signals member is not an object", () => {
    expect(decodeLegacyStressSignals(JSON.stringify({ signals: 3 }), COMPUTED_AT)).toEqual({ ok: true, payload: {} });
  });
});
