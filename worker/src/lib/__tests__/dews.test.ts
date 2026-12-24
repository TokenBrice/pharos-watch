import { describe, it, expect } from "vitest";
import { computeDEWS } from "../dews";
import { WATCH_MAX_SCORE } from "@shared/lib/dews-config";
import type { DEWSInput } from "../dews";
import { makeDewsInput } from "./dews.test-support";

function computeDews(input: DEWSInput) {
  const result = computeDEWS(input);
  expect(result).not.toBeNull();
  return result!;
}

describe("computeDEWS", () => {
  const broker = { price: 0.98, priceSource: "mento-broker", priceConfidence: "fallback", circulatingCurrent: 5e9, circulatingPrevWeek: 5e9 };
  it.each([[0, 1_000_000, true], [0, 100, false], [0, 0, false], [100, 0, false], [1, 2, false]])(
    "isolated flow cannot lower stress (%s/%s)", (mint, burn, admitted) => {
      const input = makeDewsInput({ price: null, flowIsolated: true, mintVolume24hUsd: mint, burnVolume24hUsd: burn,
        burnBaseline30dUsd: 10, flowBaselineDays: 30 });
      const base = computeDews({ ...input, burnVolume24hUsd: null });
      const result = computeDews(input);
      expect(result.signals.flow.available).toBe(admitted);
      expect(result.baseScore).toBeGreaterThanOrEqual(base.baseScore);
      expect(result.score).toBeGreaterThanOrEqual(base.score);
      expect(result.signals.flow.net24hUsd).toBeUndefined();
      expect(result.signals.flow.flowScope).toBe("isolated-canonical-leg");
    });
  it.each([
    ["uncorroborated", {}, false],
    ["market-price", { dexPriceUsd: 0.9 }, true],
    ["broker", broker, false],
    ["confirmed", { ...broker, dexPriceUsd: 0.98, independentDexPrices: [0.98] }, true],
    ["raw", { ...broker, dexPriceUsd: 0.98 }, false],
    ["quiet", { ...broker, price: 1, independentDexPrices: [0.98] }, false],
    ["par", { ...broker, dexPriceUsd: 1, independentDexPrices: [1], prevDivergValue: 100, prevDivergAvailable: true }, false],
    ["agree", { ...broker, agreeSources: ["kraken"] }, true],
    ["same", { ...broker, priceSource: "mento-broker+mento-fpmm" }, false],
    ["other-fallback", { ...broker, priceSource: "curve-thin-onchain" }, true],
    ["issuer-control", { hasBlacklistTracking: true, blacklistEvents24h: 20, blacklistEvents7d: 20 }, true],
  ] as const)("applies the methodology WATCH ceiling and evidence overrides for %s evidence", (_kind, overrides, bypass) => {
    const result = computeDews(makeDewsInput({
      circulatingCurrent: 4e9, circulatingPrevDay: 5e9, circulatingPrevWeek: 5.5e9,
      price: null, priceConfidence: null, ...overrides,
    }));

    if (_kind !== "quiet") expect(result.baseScore * result.amplifiers.psi * result.amplifiers.contagion).toBeGreaterThan(WATCH_MAX_SCORE);
    expect(result.finalScore > WATCH_MAX_SCORE).toBe(bypass);
    if (!bypass && _kind !== "quiet") expect(result.finalScore).toBe(WATCH_MAX_SCORE);
    if (_kind === "quiet") expect(result.insufficientEvidenceReason).toBe("data_quality_only");
    if (_kind === "uncorroborated") {
      expect(result.band).toBe("WATCH");
      expect(result.dataQualityScore).toBe(100);
      expect(result.evidenceKinds).not.toContain("dex-liquidity");
    }
    if ("priceSource" in overrides) expect(result.signals.diverg.primaryDevBps).toBe(_kind === "quiet" ? 0 : 200);
    expect(result.evidenceKinds.includes("market-price")).toBe(_kind !== "issuer-control" && bypass);
    if (_kind === "market-price") {
      expect(result.signals.diverg).toMatchObject({ available: true, dexDevBps: 1000 });
      expect(result.insufficientEvidenceReason).toBeNull();
    }
  });

  it("returns CALM for a healthy large-cap coin with all signals available", () => {
    const result = computeDews(
      makeDewsInput({
        weightedBalanceRatio: 0.97,
        avgPoolStress: 2,
        topPools: [],
        liquidityScore: 80,
        liquidityScore7dAgo: 78,
        tvlCurrent: 1e8,
        tvl7dAgo: 9.5e7,
      }),
    );
    expect(result.band).toBe("CALM");
    expect(result.score).toBeLessThanOrEqual(15);
    expect(result.signals.supply.available).toBe(true);
    expect(result.signals.pool.available).toBe(true);
  });

  it("produces a non-zero score when supply and price are available", () => {
    // Supply always available (from cache), price always available
    const result = computeDews(makeDewsInput({ price: null, priceConfidence: null }));
    // S_price = 100 for null price, S_supply = 0 (no change)
    // Data-quality-only stress is capped at WATCH without market/liquidity evidence.
    expect(result.score).toBeGreaterThan(0);
    expect(result.band).toBe("WATCH");
    expect(result.insufficientEvidenceReason).toBe("data_quality_only");
    expect(result.dataQualityScore).toBe(100);
  });

  it("detects supply velocity stress", () => {
    const result = computeDews(
      makeDewsInput({
        circulatingCurrent: 4.5e9, // -10% from prev day
        circulatingPrevDay: 5e9,
        circulatingPrevWeek: 5.5e9, // -18% from prev week
      }),
    );
    expect(result.signals.supply.value).toBeGreaterThan(50);
    expect(result.band).not.toBe("CALM");
    expect(result.score).toBeLessThanOrEqual(35);
    expect(result.insufficientEvidenceReason).toBe("missing_market_or_liquidity_evidence");
  });

  it("marks supply unavailable when both prior supply anchors are missing", () => {
    const result = computeDews(
      makeDewsInput({
        circulatingPrevDayAvailable: false,
        circulatingPrevWeekAvailable: false,
        weightedBalanceRatio: 0.98,
        avgPoolStress: 0,
        topPools: [],
      }),
    );
    expect(result.signals.supply).toMatchObject({
      available: false,
      componentCoverage: 0,
      delta1d: null,
      delta7d: null,
      unavailableReason: "supply-history-anchors-missing",
    });
    expect(result.effectiveWeights.supply).toBeUndefined();
    expect(result.availableWeight).toBeCloseTo(0.5);
  });

  it("keeps explicit zero prior supply anchors available without a percentage delta", () => {
    const result = computeDews(
      makeDewsInput({
        circulatingPrevDay: 0,
        circulatingPrevWeek: 0,
        circulatingPrevDayAvailable: true,
        circulatingPrevWeekAvailable: true,
      }),
    );
    expect(result.signals.supply).toMatchObject({
      available: true,
      value: 0,
      delta1d: null,
      delta7d: null,
      componentCoverage: 1,
    });
    expect(result.effectiveWeights.supply).toBeGreaterThan(0);
  });

  it("passes through renormalized one-anchor supply stress rather than a measured calm missing leg", () => {
    const input = makeDewsInput({
      mcapUsd: 1e9, circulatingCurrent: 95, circulatingPrevDay: 100,
      circulatingPrevWeek: 95, circulatingPrevWeekAvailable: false,
    });
    const partial = computeDews(input);
    const full = computeDews({ ...input, circulatingPrevWeekAvailable: true });
    expect(partial.signals.supply).toMatchObject({
      value: 65, available: true, componentCoverage: 0.6, delta1d: -5, delta7d: null,
    });
    expect(full.signals.supply).toMatchObject({ value: 39, componentCoverage: 1, delta7d: 0 });
    expect(partial.effectiveWeights.supply).toBe(full.effectiveWeights.supply);
    expect(partial.baseScore).toBeGreaterThan(full.baseScore);
  });

  it("dampens supply velocity for small coins", () => {
    const large = computeDews(
      makeDewsInput({
        mcapUsd: 5e9,
        circulatingCurrent: 4.75e9,
        circulatingPrevDay: 5e9,
      }),
    );
    const small = computeDews(
      makeDewsInput({
        mcapUsd: 10e6,
        circulatingCurrent: 9.5e6,
        circulatingPrevDay: 10e6,
      }),
    );
    expect(large.signals.supply.value).toBeGreaterThan(small.signals.supply.value);
  });

  it("detects pool balance drift", () => {
    const result = computeDews(
      makeDewsInput({
        weightedBalanceRatio: 0.45,
        avgPoolStress: 70,
        topPools: [{ tvlUsd: 5e6, balanceRatio: 0.3 }],
      }),
    );
    expect(result.signals.pool.available).toBe(true);
    expect(result.signals.pool.value).toBeGreaterThan(50);
  });

  it.each(["weightedBalanceRatio", "avgPoolStress"] as const)("treats NaN %s as unavailable", (field) => {
    const result = computeDews(makeDewsInput({ weightedBalanceRatio: 0.95, avgPoolStress: 0, topPools: [], [field]: NaN }));
    expect(result.signals.pool.available).toBe(false);
  });

  it("detects cross-source price divergence", () => {
    const result = computeDews(
      makeDewsInput({
        price: 0.995, // 50bps off peg
        dexPriceUsd: 0.99, // 100bps off peg
      }),
    );
    expect(result.signals.diverg.available).toBe(true);
    expect(result.signals.diverg.value).toBeGreaterThan(25);
    expect(result.evidenceKinds).toContain("market-price");
  });

  it("redistributes blacklist weight when the tracked source failed", () => {
    const observedZero = computeDews(makeDewsInput({
      hasBlacklistTracking: true,
      blacklistSourceOk: true,
    }));
    const sourceFailed = computeDews(makeDewsInput({
      hasBlacklistTracking: true,
      blacklistSourceOk: false,
    }));

    expect(observedZero.signals.black).toMatchObject({ value: 0, available: true });
    expect(sourceFailed.signals.black).toMatchObject({
      value: 0,
      available: false,
      unavailableReason: "blacklist-source-failed",
    });
    expect(sourceFailed.availableWeight).toBeCloseTo(observedZero.availableWeight - 0.1);
    expect(sourceFailed.effectiveWeights.black).toBeUndefined();

    const observedSupplyWeight = observedZero.effectiveWeights.supply;
    const failedSupplyWeight = sourceFailed.effectiveWeights.supply;
    if (observedSupplyWeight == null || failedSupplyWeight == null) {
      throw new Error("Expected available supply weights");
    }
    expect(failedSupplyWeight).toBeGreaterThan(observedSupplyWeight);
  });

  it("integrates mint/burn flow signal when available", () => {
    const result = computeDews(
      makeDewsInput({
        burnVolume24hUsd: 5e8,
        mintVolume24hUsd: 1e7,
        burnBaseline30dUsd: 1e8,
        flowDataAgeDays: 0.1,
        flowBaselineDays: 14,
      }),
    );
    expect(result.signals.flow.available).toBe(true);
    expect(result.signals.flow.value).toBeGreaterThan(40);
    expect(result.signals.flow.baselineDays).toBe(14);
  });

  it("marks flow unavailable when no mint/burn data", () => {
    const result = computeDews(makeDewsInput());
    expect(result.signals.flow.available).toBe(false);
  });

  it("treats a mature baseline with zero recent mint/burn flow as available", () => {
    const result = computeDews(
      makeDewsInput({
        burnVolume24hUsd: 0,
        mintVolume24hUsd: 0,
        burnBaseline30dUsd: 5e8,
        flowDataAgeDays: 0.1,
        flowBaselineDays: 14,
      }),
    );

    expect(result.signals.flow.available).toBe(true);
    expect(result.signals.flow.value).toBe(0);
    expect(result.signals.flow.burnSurge).toBe(0);
    expect(result.signals.flow.burnToMintRatio).toBeUndefined();
    expect(result.signals.flow.burnToMintRatioUnavailableReason).toBe("zero-mint-volume");
  });

  it("computes yield anomaly signal from warning strings", () => {
    const result = computeDews(
      makeDewsInput({
        yieldWarnings: ["yield-spike", "tvl-outflow"],
      }),
    );
    expect(result.signals.yield.available).toBe(true);
    // yield-spike=30, tvl-outflow=35 => 65
    expect(result.signals.yield.value).toBe(65);
  });

  it("treats missing structured yield-risk fields as the legacy warning-only path", () => {
    const result = computeDews(
      makeDewsInput({
        yieldWarnings: [],
        yieldSourceRisk: null,
        yieldRankChangeAttribution: null,
      }),
    );

    expect(result.signals.yield).toEqual({ value: 0, available: false });
  });

  it("scores structured yield-risk and rank-attribution inputs when populated", () => {
    const legacy = computeDews(makeDewsInput({ yieldWarnings: [] }));
    const structured = computeDews(
      makeDewsInput({
        yieldWarnings: [],
        yieldSourceOverdue: true,
        yieldSourceRisk: {
          sourceRiskPenalty: 1.5,
          rewardShare: 0.9,
          sourceAgeSeconds: 10 * 24 * 60 * 60,
          venueRiskTier: "high",
          investabilityFlags: ["reward-heavy", "stale-source"],
        },
        yieldRankChangeAttribution: {
          rankDelta: -25,
          pysDelta: -18,
          primaryDriver: "source-risk",
          driverContributions: { sourceRisk: -18 },
        },
      }),
    );

    expect(structured.signals.yield.available).toBe(true);
    // B31: reward-heavy 20 + stale-source 15 + source-risk-penalty 20 +
    // high-risk-venue 25 = 80. The rank attribution's `source-risk` driver is the
    // same condition as the counted penalty, so it adds no increment and emits no
    // `structured-rank-source-risk` warning.
    expect(structured.signals.yield.value).toBe(80);
    expect(structured.signals.yield.warnings).toEqual(
      expect.arrayContaining([
        "structured-reward-heavy",
        "structured-stale-source",
        "structured-source-risk-penalty",
        "structured-high-risk-venue",
      ]),
    );
    expect(structured.score).toBeGreaterThan(legacy.score);
  });

  it("marks liquidity signal unavailable when liquidityScore7dAgo is null and tvl delta cannot be computed", () => {
    const result = computeDEWS(
      makeDewsInput({
        liquidityScore: 72,
        liquidityScore7dAgo: null,
        tvlCurrent: null,
        tvl7dAgo: null,
      }),
    );
    expect(result?.signals.liq).toMatchObject({
      available: false, componentCoverage: 0, scoreDelta7d: null, tvlDelta7d: null,
    });
  });

  it("keeps liquidity signal available when only one of the two 7d anchors is present", () => {
    const result = computeDEWS(
      makeDewsInput({
        liquidityScore: 72,
        liquidityScore7dAgo: null,
        tvlCurrent: 1e9,
        tvl7dAgo: 1.5e9,
      }),
    );
    expect(result?.signals.liq).toMatchObject({
      available: true, componentCoverage: 0.5, scoreDelta7d: null, tvlDelta7d: -33.33,
    });
    expect(result?.signals.liq.value).toBeCloseTo(50, 5);
    const measuredCalm = computeDews(makeDewsInput({
      liquidityScore: 72, liquidityScore7dAgo: 72, tvlCurrent: 1e9, tvl7dAgo: 1.5e9,
    }));
    expect(measuredCalm.signals.liq.value).toBeCloseTo(25, 5);
  });
});

describe("DEWS scoring boundaries", () => {
  it("rejects price-only evidence with both supply history anchors missing", () => {
    expect(computeDEWS(makeDewsInput({
      circulatingPrevDayAvailable: false,
      circulatingPrevWeekAvailable: false,
      pegReferenceAvailable: false,
    }))).toBeNull();
  });

  it("accepts exactly 0.30 available weight from price and divergence", () => {
    expect(computeDEWS(makeDewsInput({
      circulatingPrevDayAvailable: false,
      circulatingPrevWeekAvailable: false,
      dexPriceUsd: 1,
    }))).toMatchObject({ availableWeight: 0.3, score: 0 });
  });

  it.each([[75, 1], [74, 1.004]] as const)("applies the PSI boundary at %s to nonzero stress", (psiScore, amplifier) => {
    const result = computeDEWS(makeDewsInput({
      circulatingPrevDayAvailable: false,
      circulatingPrevWeekAvailable: false,
      price: 0.99,
      dexPriceUsd: 0.99,
      psiScore,
    }));
    expect(result).not.toBeNull();
    expect(result!.baseScore).toBe(37.5);
    expect(result!.amplifiers.psi).toBe(amplifier);
    expect(result!.score).toBe(38);
    expect(result!.insufficientEvidenceReason).toBeNull();
  });

  it("flow signal is unavailable at flowBaselineDays === 6 and available at 7 when fresh", () => {
    const resultAt6 = computeDEWS(
      makeDewsInput({
        burnVolume24hUsd: 1e6,
        mintVolume24hUsd: 0,
        burnBaseline30dUsd: 1e5,
        flowDataAgeDays: 0.1,
        flowBaselineDays: 6,
      }),
    );
    expect(resultAt6?.signals.flow.available).toBe(false);
    const resultAt7 = computeDEWS(
      makeDewsInput({
        burnVolume24hUsd: 1e6,
        mintVolume24hUsd: 0,
        burnBaseline30dUsd: 1e5,
        flowDataAgeDays: 0.1,
        flowBaselineDays: 7,
      }),
    );
    expect(resultAt7?.signals.flow.available).toBe(true);
  });

  it("blacklist signal handles a zero 7d baseline without division by zero", () => {
    const result = computeDEWS(
      makeDewsInput({
        hasBlacklistTracking: true,
        blacklistEvents24h: 3,
        blacklistEvents7d: 0,
      }),
    );
    expect(result?.signals.black.available).toBe(true);
    expect(Number.isFinite(result?.signals.black.value ?? NaN)).toBe(true);
    expect(result?.signals.black.spikeRatio).toBe(3); // falls back to raw 24h count
  });

  it("allows supply contraction plus market divergence to produce elevated risk", () => {
    const result = computeDEWS(
      makeDewsInput({
        circulatingCurrent: 4e9,
        circulatingPrevDay: 5e9,
        circulatingPrevWeek: 5.5e9,
        price: 0.94,
        dexPriceUsd: 0.94,
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.score).toBeGreaterThan(35);
    expect(result!.evidenceKinds).toContain("market-price");
    expect(result!.insufficientEvidenceReason).toBeNull();
  });

  it("allows severe issuer-control evidence to elevate even when market data is sparse", () => {
    const result = computeDEWS(
      makeDewsInput({
        price: null,
        priceConfidence: null,
        hasBlacklistTracking: true,
        blacklistEvents24h: 20,
        blacklistEvents7d: 20,
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.score).toBeGreaterThan(35);
    expect(result!.evidenceKinds).toContain("issuer-control");
    expect(result!.insufficientEvidenceReason).toBeNull();
  });

  it("marks divergence unavailable when the peg reference is not trusted", () => {
    const result = computeDEWS(
      makeDewsInput({
        pegType: "peggedEUR",
        pegRef: 0,
        pegReferenceAvailable: false,
        pegReferenceUnavailableReason: "peg-reference-untrusted",
        price: 1.05,
        dexPriceUsd: 1.04,
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.signals.diverg.available).toBe(false);
    expect(result!.signals.diverg.unavailableReason).toBe("peg-reference-untrusted");
    expect(result!.evidenceKinds).not.toContain("market-price");
  });

  it("surfaces available weight, effective weights, and top contributors", () => {
    const result = computeDEWS(
      makeDewsInput({
        price: 0.94,
        dexPriceUsd: 0.94,
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.availableWeight).toBeGreaterThan(0);
    expect(result!.effectiveWeights.supply).toBeGreaterThan(0);
    expect(result!.topContributors[0]).toEqual(
      expect.objectContaining({
        key: "diverg",
        label: "Cross-Source Divergence",
      }),
    );
  });
});

describe("DEWS contagion amplifier", () => {
  it("defaults to 1.0 when contagionAmplifier is undefined", () => {
    const result = computeDEWS(makeDewsInput());
    expect(result?.amplifiers.contagion).toBe(1);
  });

  it("is clamped to the [1, 1.2] range", () => {
    const high = computeDEWS(makeDewsInput({ contagionAmplifier: 2.0 }));
    expect(high?.amplifiers.contagion).toBe(1.2);
    const low = computeDEWS(makeDewsInput({ contagionAmplifier: 0.5 }));
    expect(low?.amplifiers.contagion).toBe(1);
  });

  it("multiplies on top of PSI amplifier", () => {
    // Use an input with real stress signal so PSI + contagion actually change the score.
    const stressed = (contagionAmplifier: number) =>
      computeDEWS(
        makeDewsInput({
          circulatingCurrent: 4.5e9,
          circulatingPrevDay: 5e9,
          circulatingPrevWeek: 5e9,
          price: 0.99,
          dexPriceUsd: 0.99,
          psiScore: 50,
          contagionAmplifier,
        }),
      );

    const base = stressed(1);
    const amplified = stressed(1.15);
    expect(amplified!.score).toBeGreaterThan(base!.score);
    expect(amplified!.amplifiers.psi).toBeGreaterThan(1);
    expect(amplified!.amplifiers.contagion).toBe(1.15);
  });

  it("preserves 0 score when baseline weighted sum is 0", () => {
    // With all stress signals at 0 (default baseline), amplifying 0 is still 0.
    const result = computeDEWS(makeDewsInput({ contagionAmplifier: 1.2 }));
    expect(result?.score).toBe(0);
  });
});
