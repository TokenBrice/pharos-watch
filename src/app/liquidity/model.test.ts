import { describe, expect, it } from "vitest";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { DEX_GLOBAL_KEY, type DexLiquidityData, type DexLiquidityMap } from "@shared/types/dex-liquidity";
import { buildLiquidityMcapById, buildLiquidityViewModel, formatLiquidityWarningMessage } from "./model";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import { summarizeDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import { describeDexVolume } from "@/lib/dex-volume-display";
import { getLiquidityCoverageBadge } from "@/lib/liquidity-coverage";

function makeLiquidity(overrides: Partial<DexLiquidityData> = {}): DexLiquidityData {
  return {
    totalTvlUsd: 100, totalVolume24hUsd: 10, totalVolume7dUsd: 70, poolCount: 1, pairCount: 1, chainCount: 1,
    protocolTvl: {}, chainTvl: {}, topPools: [], liquidityScore: 50, concentrationHhi: null, depthStability: null,
    tvlChange24h: null, tvlChange7d: null, updatedAt: 1, dexPriceUsd: null, dexDeviationBps: null,
    priceSourceCount: null, priceSourceTvl: null, priceSources: null, effectiveTvlUsd: 100, avgPoolStress: null,
    weightedBalanceRatio: null, organicFraction: null, durabilityScore: null, coverageClass: "primary",
    coverageConfidence: 1, liquidityEvidenceClass: "measured", hasMeasuredLiquidityEvidence: true, trendworthy: true,
    sourceMix: {}, balanceMeasuredTvlUsd: 0, organicMeasuredTvlUsd: 0, scoreComponents: null, lockedLiquidityPct: null,
    methodologyVersion: "test", ...overrides,
  };
}

describe("liquidity page model", () => {
  it("shares HTTP warning decoding without changing liquidity-specific quality copy", () => {
    expect(formatLiquidityWarningMessage('199 - "Latest sync-dex-liquidity run shows high quality drift (assets=a,b)"'))
      .toBe("Some liquidity data is being re-verified");
    const warning = '199 - "Provider delayed,\nread retained", 110 - "Response is stale"';
    expect(formatLiquidityWarningMessage(warning)).toBe("Provider delayed,\nread retained Response is stale");
    expect(formatLiquidityWarningMessage(warning)).not.toContain("199 -");
  });

  it("keeps visible rows filtered while computing summary stats from the full liquidity map", () => {
    const [usdScored, usdUnrated] = ACTIVE_STABLECOINS.filter((coin) => coin.flags.pegCurrency === "USD");
    const eurScored = ACTIVE_STABLECOINS.find((coin) => coin.flags.pegCurrency === "EUR");
    if (!usdScored || !usdUnrated || !eurScored) {
      throw new Error("Expected USD and EUR stablecoins in active registry");
    }

    const liquidityMap: DexLiquidityMap = {
      [DEX_GLOBAL_KEY]: makeLiquidity({
        totalTvlUsd: 999,
        totalVolume24hUsd: 111,
      }),
      [usdScored.id]: makeLiquidity({
        liquidityScore: 80,
        coverageClass: "primary",
        totalTvlUsd: 110,
        tvlChange7d: 10,
        weightedBalanceRatio: 0.5,
        balanceMeasuredTvlUsd: 100,
        organicFraction: 0.8,
        organicMeasuredTvlUsd: 100,
      }),
      [eurScored.id]: makeLiquidity({
        liquidityScore: 20,
        coverageClass: "fallback",
        totalTvlUsd: 90,
        tvlChange7d: -10,
        weightedBalanceRatio: 1,
        balanceMeasuredTvlUsd: 300,
        organicFraction: 0.4,
        organicMeasuredTvlUsd: 100,
      }),
      [usdUnrated.id]: makeLiquidity({
        liquidityScore: null,
        coverageClass: "unobserved",
      }),
    };

    const model = buildLiquidityViewModel(liquidityMap, "USD", usdScored.name.toLowerCase());

    expect(model.rows.map((row) => row.meta.id)).toEqual([usdScored.id]);
    expect(model.leaderboardRows.map((row) => row.meta.id)).toEqual([usdScored.id]);
    expect(model.unobservedRows).toEqual([]);
    expect(model.summaryStats).toMatchObject({
      totalTracked: ACTIVE_STABLECOINS.length,
      totalTvl: 999,
      totalTvlUnavailableReason: null,
      totalVol: 111,
      ratedCount: 2,
      nrObservedCount: 0,
      withLiquidity: 2,
      highConfidenceCoverage: 1,
      fallbackCoverage: 1,
      agg7dChange: 0,
      avgBalance: 88,
      avgOrganic: 60,
    });
  });

  it("excludes partial-coverage supply denominators from Depth/MCap while admitting below-materiality guards", () => {
    const [partial, immaterial, complete] = ACTIVE_STABLECOINS;
    const chain = {
      chainId: "ethereum", chainLabel: "Ethereum", listCurrentUsd: 0, baselineUsd: 5_000_000,
      baselineObservedAt: 1_792_700_000, baselineSource: "state" as const, resolution: "unavailable" as const,
    };
    const guard = { reason: "supply-chain-dropout" as const, status: "chains-unavailable" as const, quarantinedSince: 1_792_800_000 };
    const mcapById = buildLiquidityMcapById([
      makeStablecoin({ id: partial.id, circulating: { peggedUSD: 95e6 }, supplyChainGuard: { ...guard, partialCoverage: true, chains: [chain] } }),
      makeStablecoin({ id: immaterial.id, circulating: { peggedUSD: 100e6 }, supplyChainGuard: { ...guard, chains: [{ ...chain, chainId: "base", chainLabel: "Base", baselineUsd: 1e5 }] } }),
      makeStablecoin({ id: complete.id, circulating: { peggedUSD: 50e6 } }),
    ]);
    expect([mcapById.get(partial.id), mcapById.get(immaterial.id), mcapById.get(complete.id)]).toEqual([null, 100e6, 50e6]);

    const model = buildLiquidityViewModel({
      [DEX_GLOBAL_KEY]: makeLiquidity({ totalTvlUsd: 25e6 }),
      [partial.id]: makeLiquidity({ totalTvlUsd: 10e6 }),
      [immaterial.id]: makeLiquidity({ totalTvlUsd: 15e6 }),
    }, "all", "", { mcapById });
    expect(model.summaryStats).toMatchObject({ aggDepthToMcapRatio: null, aggDepthToMcapObservedCount: 1 });
    expect(model.summaryStats?.medianDepthToMcapRatio).toBeCloseTo(0.15);
  });

  it("withholds the aggregate when a collapsed coin's prior value is non-invertible", () => {
    const [collapsed, growing] = ACTIVE_STABLECOINS;
    const withCollapse = buildLiquidityViewModel({
      [DEX_GLOBAL_KEY]: makeLiquidity({ totalTvlUsd: 999, totalVolume24hUsd: 111 }),
      [collapsed.id]: makeLiquidity({ totalTvlUsd: 10_000, tvlChange7d: -100 }),
      [growing.id]: makeLiquidity({ totalTvlUsd: 200, tvlChange7d: 100 }),
    }, "all", "");
    // Dropping the collapsed member would publish +100% over the survivors.
    expect(withCollapse.summaryStats?.agg7dChange).toBeNull();

    const collapsedOnly = buildLiquidityViewModel({
      [collapsed.id]: makeLiquidity({ totalTvlUsd: 10_000, tvlChange7d: -100 }),
    }, "all", "");
    expect(collapsedOnly.summaryStats?.agg7dChange).toBeNull();
  });

  it.each([null, 0, 100])("weights only members with both an observed ratio and weight (%s)", (weight) => {
    const [first, second, third, fourth] = ACTIVE_STABLECOINS;
    const map: DexLiquidityMap = {
      [first.id]: makeLiquidity({
        weightedBalanceRatio: 0.75, organicFraction: 0.5,
        balanceMeasuredTvlUsd: weight, organicMeasuredTvlUsd: weight,
      }),
      [second.id]: makeLiquidity({
        weightedBalanceRatio: null, organicFraction: null,
        balanceMeasuredTvlUsd: 1_000, organicMeasuredTvlUsd: 1_000,
      }),
      [third.id]: makeLiquidity({
        weightedBalanceRatio: 0, organicFraction: 0,
        balanceMeasuredTvlUsd: null, organicMeasuredTvlUsd: null,
      }),
      [fourth.id]: makeLiquidity({
        weightedBalanceRatio: null, organicFraction: null,
        balanceMeasuredTvlUsd: null, organicMeasuredTvlUsd: null,
      }),
    };
    expect(buildLiquidityViewModel(map, "all", "").summaryStats).toMatchObject({
      avgBalance: weight === 100 ? 75 : null, avgOrganic: weight === 100 ? 50 : null,
    });
    map[second.id] = makeLiquidity({
      weightedBalanceRatio: 0, organicFraction: 0, balanceMeasuredTvlUsd: 100, organicMeasuredTvlUsd: 100,
    });
    expect(buildLiquidityViewModel(map, "all", "").summaryStats).toMatchObject({
      avgBalance: weight === 100 ? 38 : 0, avgOrganic: weight === 100 ? 25 : 0,
    });
  });

  it("keeps observed NR rows in the leaderboard and folds unobserved coins", () => {
    const [first, second, third] = ACTIVE_STABLECOINS.filter((coin) => coin.flags.pegCurrency === "USD");
    if (!first || !second || !third) {
      throw new Error("Expected at least three USD stablecoins in active registry");
    }

    const model = buildLiquidityViewModel(
      {
        [first.id]: makeLiquidity({ liquidityScore: 70 }),
        [second.id]: makeLiquidity({ liquidityScore: null, liquidityScoreUnavailableReason: "activity-missing" }),
        [third.id]: makeLiquidity({
          liquidityScore: null, totalTvlUsd: 0, poolCount: 0, coverageClass: "unobserved",
          liquidityEvidenceClass: "unobserved", liquidityScoreUnavailableReason: "no-retained-pools",
        }),
      },
      "all",
      "",
    );

    expect(model.rows.map((row) => row.meta.id)).toEqual([first.id, second.id, third.id]);
    expect(model.leaderboardRows.map((row) => row.meta.id)).toEqual([first.id, second.id]);
    expect(model.unobservedRows.map((row) => row.meta.id)).toEqual([third.id]);
    expect(model.summaryStats).toMatchObject({ ratedCount: 1, nrObservedCount: 1, withLiquidity: 2 });
  });

  it.each([null, 99])("isolates positive-depth quarantines without admitting their score (%s)", (liquidityScore) => {
    const [rated, observedNr, unobserved, quarantined] = ACTIVE_STABLECOINS;
    const map: DexLiquidityMap = {
      [rated.id]: makeLiquidity({
        tvlChange7d: 0, weightedBalanceRatio: 0.5, balanceMeasuredTvlUsd: 100,
        organicFraction: 0.4, organicMeasuredTvlUsd: 100,
      }),
      [observedNr.id]: makeLiquidity({ liquidityScore: null, liquidityScoreUnavailableReason: "activity-missing" }),
      [unobserved.id]: makeLiquidity({
        liquidityScore: null, totalTvlUsd: 0, poolCount: 0, coverageClass: "unobserved",
        liquidityEvidenceClass: "unobserved", liquidityScoreUnavailableReason: "no-retained-pools",
      }),
      [quarantined.id]: makeLiquidity({
        liquidityScore, totalTvlUsd: 1_000_000, poolCount: 8,
        coverageClass: null, liquidityEvidenceClass: null,
        unavailableReason: "invalid-coverage-evidence", liquidityScoreUnavailableReason: "invalid-coverage-evidence",
        tvlChange7d: 100, weightedBalanceRatio: 1, balanceMeasuredTvlUsd: 1_000_000,
        organicFraction: 1, organicMeasuredTvlUsd: 1_000_000,
      }),
    };
    const model = buildLiquidityViewModel(map, "all", "");
    expect(model.leaderboardRows.map(({ meta }) => meta.id)).toEqual([rated.id, observedNr.id]);
    expect(model.unobservedRows.map(({ meta }) => meta.id)).toEqual([unobserved.id]);
    expect(model.unavailableRows.map(({ meta }) => meta.id)).toEqual([quarantined.id]);
    expect(model.unavailableRows[0].liq.unavailableReason).toBe("invalid-coverage-evidence");
    expect(model.summaryStats).toMatchObject({
      ratedCount: 1, nrObservedCount: 1, withLiquidity: 2,
      highConfidenceCoverage: 2, fallbackCoverage: 0, agg7dChange: 0, avgBalance: 50, avgOrganic: 40,
    });
    const filtered = buildLiquidityViewModel(map, quarantined.flags.pegCurrency, quarantined.name);
    expect(filtered.unavailableRows.map(({ meta }) => meta.id)).toEqual([quarantined.id]);
    expect(filtered.summaryStats).toEqual(model.summaryStats);
  });

  it("counts observed primary mixed and fallback NR markets independently of rated scores", () => {
    const [rated, primary, mixed, fallback, placeholder, unknown] = ACTIVE_STABLECOINS;
    const model = buildLiquidityViewModel({
      [rated.id]: makeLiquidity({ liquidityScore: 80 }),
      [primary.id]: makeLiquidity({ liquidityScore: null, coverageClass: "primary" }),
      [mixed.id]: makeLiquidity({
        liquidityScore: null, coverageClass: "mixed", liquidityEvidenceClass: "partial_measured",
      }),
      [fallback.id]: makeLiquidity({
        liquidityScore: null, coverageClass: "fallback", liquidityEvidenceClass: "observed_unmeasured",
        hasMeasuredLiquidityEvidence: false, trendworthy: false,
      }),
      [placeholder.id]: makeLiquidity({
        liquidityScore: null, totalTvlUsd: 0, poolCount: 0, coverageClass: "unobserved",
        liquidityEvidenceClass: "unobserved", hasMeasuredLiquidityEvidence: false, trendworthy: false,
      }),
      [unknown.id]: makeLiquidity({
        liquidityScore: null, coverageClass: null, liquidityEvidenceClass: null,
      }),
    }, "all", "");

    expect(model.summaryStats).toMatchObject({
      withLiquidity: 4, highConfidenceCoverage: 3, fallbackCoverage: 1, ratedCount: 1, nrObservedCount: 3,
    });
    expect(model.unavailableRows.map(({ meta }) => meta.id)).toEqual([unknown.id]);
    expect(model.unobservedRows.map(({ meta }) => meta.id)).toEqual([placeholder.id]);
  });

  it("preserves missing global TVL and an all-NR cohort as unavailable aggregates", () => {
    const model = buildLiquidityViewModel({
      [ACTIVE_STABLECOINS[0].id]: makeLiquidity({ liquidityScore: null }),
    }, "all", "");

    expect(model.summaryStats).toMatchObject({
      totalTvl: null, totalTvlUnavailableReason: "global-row-missing", ratedCount: 0, withLiquidity: 1,
    });
  });

  it("preserves a measured global zero TVL and a rated zero score as numeric aggregates", () => {
    const model = buildLiquidityViewModel({
      [DEX_GLOBAL_KEY]: makeLiquidity({ totalTvlUsd: 0 }),
      [ACTIVE_STABLECOINS[0].id]: makeLiquidity({ liquidityScore: 0 }),
    }, "all", "");

    expect(model.summaryStats).toMatchObject({ totalTvl: 0, ratedCount: 1 });
  });

  it("withholds a quarantined global row's depth and names its reason", () => {
    const model = buildLiquidityViewModel({
      [DEX_GLOBAL_KEY]: makeLiquidity({ totalTvlUsd: 999, unavailableReason: "invalid-coverage-evidence" }),
    }, "all", "");

    expect(model.summaryStats).toMatchObject({
      totalTvl: null, totalTvlUnavailableReason: "invalid-coverage-evidence", totalVol: null,
    });
    expect(model.summaryStats).not.toHaveProperty("totalVolAvailability");
  });

  it("computes median 7d change, null-safe Depth/MCap aggregate, triage filters, and exit-route filters", () => {
    const [deepCurve, thinFluid, nrOther] = ACTIVE_STABLECOINS;
    const map: DexLiquidityMap = {
      [DEX_GLOBAL_KEY]: makeLiquidity({ totalTvlUsd: 500, protocolTvl: { curve: 300, fluid: 100, aerodrome: 100 }, chainTvl: { ethereum: 400, base: 100 } }),
      [deepCurve.id]: makeLiquidity({ liquidityScore: 82, totalTvlUsd: 300, tvlChange7d: 10, protocolTvl: { curve: 300 }, chainTvl: { ethereum: 300 } }),
      [thinFluid.id]: makeLiquidity({ liquidityScore: 30, totalTvlUsd: 100, tvlChange7d: -100, protocolTvl: { fluid: 100 }, chainTvl: { ethereum: 100 } }),
      [nrOther.id]: makeLiquidity({ liquidityScore: null, totalTvlUsd: 100, tvlChange7d: 20, protocolTvl: { aerodrome: 100 }, chainTvl: { base: 100 } }),
    };
    const mcapById = new Map<string, number | null>([[deepCurve.id, 1_000], [thinFluid.id, 0], [nrOther.id, null]]);

    expect(buildLiquidityViewModel(map, "all", "", { mcapById }).summaryStats).toMatchObject({
      agg7dChange: null, median7dChange: 10, change7dCoinCount: 3,
      aggDepthToMcapRatio: null, medianDepthToMcapRatio: 0.3, aggDepthToMcapObservedCount: 1,
    });

    const overlapMap: DexLiquidityMap = {
      ...map,
      [deepCurve.id]: makeLiquidity({ liquidityScore: 82, totalTvlUsd: 300 }),
      [thinFluid.id]: makeLiquidity({ liquidityScore: 30, totalTvlUsd: 300 }),
      [nrOther.id]: makeLiquidity({ liquidityScore: null, totalTvlUsd: 300 }),
    };
    const completeMcap = new Map<string, number | null>([[deepCurve.id, 1_000], [thinFluid.id, 500], [nrOther.id, 500]]);
    expect(buildLiquidityViewModel(overlapMap, "all", "", { mcapById: completeMcap }).summaryStats).toMatchObject({
      aggDepthToMcapRatio: 0.25, medianDepthToMcapRatio: 0.6, aggDepthToMcapObservedCount: 3,
    });

    const thinOnly = buildLiquidityViewModel(map, "all", "", { mcapById, triageFilter: "thin" });
    expect(thinOnly.leaderboardRows.map((row) => row.meta.id)).toEqual([thinFluid.id]);

    const otherProtocols = buildLiquidityViewModel(map, "all", "", {
      mcapById,
      routeFilter: { kind: "protocol", key: "_other-routes", label: "Other routes" },
      routeNamedTopKeys: new Set(["curve", "fluid"]),
    });
    expect(otherProtocols.leaderboardRows.map((row) => row.meta.id)).toEqual([nrOther.id]);
  });
});

describe("describeDexVolume", () => {
  it("floors the coverage share so just under the rating floor never reads as 50%", () => {
    const asOfSec = 1_800_000_000;
    const { availability } = summarizeDexVolumeWindow(
      [
        { volumeUsd: 1_000, observedAtSec: asOfSec - 60, tvlUsd: 4_996 },
        { volumeUsd: null, observedAtSec: null, tvlUsd: 5_004 },
      ],
      "24h",
      { asOfSec, maxObservationAgeSec: 72 * 3600 },
    );
    expect(describeDexVolume(null, availability).title).toContain("over pools holding 49% of retained TVL");
  });

  it("does not print an uninformative zero partial bound", () => {
    const asOfSec = 1_800_000_000;
    const { availability } = summarizeDexVolumeWindow(
      [
        { volumeUsd: 0, observedAtSec: asOfSec - 60, tvlUsd: 5_000 },
        { volumeUsd: null, observedAtSec: null, tvlUsd: 5_000 },
      ],
      "24h",
      { asOfSec, maxObservationAgeSec: 72 * 3600 },
    );
    const display = describeDexVolume(null, availability);
    expect(display.detail).toBe("Partial coverage");
    expect(display.lowerBound).toBeNull();
    expect(display.title).toContain("admitted observations sum to $0.00");
  });
});

describe("liquidity coverage", () => {
  it("distinguishes invalid evidence from genuinely unobserved coverage", () => {
    expect(getLiquidityCoverageBadge(null, "invalid-coverage-evidence").label).toBe("Unavailable");
    expect(getLiquidityCoverageBadge("unobserved").label).toBe("NR");
  });
});
