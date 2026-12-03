import { describe, expect, it } from "vitest";
import { getAggregateOrganicFractionTier, getHhiBand, getPoolOrganicFractionTier } from "@shared/lib/classification";
import { makeDexLiquidityData } from "@/test/fixtures/dex-liquidity";
import {
  getConcentrationLabel,
  getLiquidityEvidenceLabel,
} from "@/components/liquidity/dex-liquidity-card-model";
import { buildLiquidityExitRouteModel, crowdingBand, throatLabelForCrowding } from "@/components/liquidity/exit-route-model";
import { DEX_GLOBAL_KEY, type DexLiquidityData } from "@shared/types/dex-liquidity";
import { compareLiquidityRows, computeDepthToMcapRatio, type LiquidityRow } from "@/components/liquidity/liquidity-table-logic";
import type { StablecoinClientMeta } from "@shared/types/stablecoin-client-meta";

describe("DEX liquidity verdict bands", () => {
  it.each([0, 0.1799, 0.18, 0.3499, 0.35, 1])(
    "uses one canonical HHI band at %s across card and exit-route surfaces",
    (hhi) => {
      const band = getHhiBand(hhi);

      expect(getConcentrationLabel(hhi)?.label).toBe(band?.concentrationLabel);
      expect(crowdingBand(hhi)).toBe(band?.key);
      expect(throatLabelForCrowding(hhi)).toBe(`Protocol crowding: ${band?.throatLabel}`);
    },
  );

  it("pins the reviewed HHI band thresholds at their boundaries (liquidity methodology v6.6)", () => {
    expect(getHhiBand(1)).toMatchObject({ key: "crowded", concentrationLabel: "High" });
    expect(getHhiBand(0.35)).toMatchObject({ key: "crowded", concentrationLabel: "High" });
    expect(getHhiBand(0.3499)).toMatchObject({ key: "visible", concentrationLabel: "Medium" });
    expect(getHhiBand(0.3)).toMatchObject({ key: "visible", concentrationLabel: "Medium" });
    expect(getHhiBand(0.18)).toMatchObject({ key: "visible", concentrationLabel: "Medium" });
    expect(getHhiBand(0.2)).toMatchObject({ key: "visible", concentrationLabel: "Medium" });
    expect(getHhiBand(0.1799)).toMatchObject({ key: "broad", concentrationLabel: "Low" });
    expect(getHhiBand(0)).toMatchObject({ key: "broad", concentrationLabel: "Low" });
  });

  it.each([NaN, Infinity, -Infinity, null, undefined, -0.01, 1.01])(
    "does not grant favorable crowding evidence to invalid HHI %s",
    (hhi) => {
      expect(getHhiBand(hhi)).toBeNull();
      expect(getConcentrationLabel(hhi)).toBeNull();
      expect(crowdingBand(hhi)).toBe("unknown");
      expect(throatLabelForCrowding(hhi)).toBe("Protocol crowding not scored");
    },
  );

  it("uses the canonical organic tiers for thresholds and mature low-organic pools", () => {
    expect(getAggregateOrganicFractionTier(0.7)).toMatchObject({ label: "Organic" });
    expect(getAggregateOrganicFractionTier(0.3)).toMatchObject({ label: "Mixed" });
    expect(getAggregateOrganicFractionTier(0.29)).toMatchObject({ label: "Incentivized" });
    expect(getPoolOrganicFractionTier(0.29, 365)).toMatchObject({ label: "Established" });
    expect(getAggregateOrganicFractionTier(0.7).summaryColor).toContain("emerald");
    expect(getAggregateOrganicFractionTier(0.3).summaryColor).toContain("amber");
    expect(getAggregateOrganicFractionTier(0.29).summaryColor).toContain("red");
  });

  it("keeps unavailable partial-measured coverage distinct from observed zero", () => {
    const partial = makeDexLiquidityData({
      liquidityEvidenceClass: "partial_measured", totalTvlUsd: 100, balanceMeasuredTvlUsd: null,
    });
    const unavailable = getLiquidityEvidenceLabel(partial);
    expect(unavailable).toMatch(/unavailable/i);
    expect(unavailable).not.toContain("0%");
    expect(getLiquidityEvidenceLabel({ ...partial, balanceMeasuredTvlUsd: 0 })).toContain("0%");
    expect(getLiquidityEvidenceLabel({ ...partial, balanceMeasuredTvlUsd: 25 })).toContain("25.0%");
  });
});

describe("buildLiquidityExitRouteModel", () => {
  it.each([NaN, Infinity, -Infinity, -0.01, 1.01])("leaves invalid HHI %s unscored in the model interpretation", (concentrationHhi) => {
    const model = buildLiquidityExitRouteModel({
      [DEX_GLOBAL_KEY]: makeDexLiquidityData({ totalTvlUsd: 10_000, concentrationHhi }),
    });
    expect(model?.interpretation).toBe("Route concentration is not scored for this snapshot.");
  });

  it("derives exit routes from the global DEX liquidity row", () => {
    const model = buildLiquidityExitRouteModel({
      [DEX_GLOBAL_KEY]: makeDexLiquidityData({
        totalTvlUsd: 10_000,
        totalVolume24hUsd: 2_500,
        protocolTvl: {
          curve: 5_000,
          fluid: 3_000,
          balancer: 2_000,
        },
        chainTvl: {
          ethereum: 6_000,
          arbitrum: 2_500,
          base: 1_500,
        },
        poolCount: 42,
        concentrationHhi: 0.24,
        weightedBalanceRatio: 0.72,
        organicFraction: 0.63,
      }),
    });

    expect(model).toMatchObject({
      totalTvlUsd: 10_000,
      totalVolume24hUsd: 2_500,
      protocolCount: 3,
      chainCount: 3,
      poolCount: 42,
      concentrationHhi: 0.24,
      weightedBalancePct: 72,
      organicPct: 63,
      interpretation: "Exit depth is usable, but route concentration is visible.",
    });
    expect(model?.topProtocol).toMatchObject({
      key: "curve",
      sharePct: 50,
      rank: 1,
    });
    expect(model?.topChain).toMatchObject({
      key: "ethereum",
      sharePct: 60,
      rank: 1,
    });
  });

  it("uses total DEX TVL as the route-share denominator when bucket totals drift", () => {
    const model = buildLiquidityExitRouteModel(
      {
        [DEX_GLOBAL_KEY]: makeDexLiquidityData({
          totalTvlUsd: 10_000,
          totalVolume24hUsd: 2_500,
          protocolTvl: {
            curve: 5_000,
            fluid: 3_000,
          },
          chainTvl: {
            ethereum: 4_000,
            base: 1_000,
          },
          poolCount: 42,
          concentrationHhi: null,
          weightedBalanceRatio: null,
          organicFraction: null,
        }),
      },
      { avgBalance: 71, avgOrganic: 54 },
    );

    expect(model?.topProtocol).toMatchObject({ key: "curve", sharePct: 50 });
    expect(model?.topChain).toMatchObject({ key: "ethereum", sharePct: 40 });
    expect(model).toMatchObject({
      weightedBalancePct: 71,
      organicPct: 54,
    });
  });

  it("aggregates non-top exit routes into a visible other bucket", () => {
    const model = buildLiquidityExitRouteModel({
      [DEX_GLOBAL_KEY]: makeDexLiquidityData({
        totalTvlUsd: 10_000,
        totalVolume24hUsd: 2_500,
        protocolTvl: {
          curve: 3_000,
          fluid: 2_000,
          balancer: 1_500,
          orca: 1_000,
          raydium: 900,
          aerodrome: 700,
          quickswap: 400,
        },
        chainTvl: {
          ethereum: 6_000,
          base: 2_000,
          arbitrum: 1_000,
        },
        poolCount: 42,
      }),
    });

    expect(model?.protocolRoutes.map((route) => route.key)).toEqual([
      "curve",
      "fluid",
      "balancer",
      "orca",
      "raydium",
      "_other-routes",
    ]);
    expect(model?.protocolRoutes.at(-1)).toMatchObject({
      label: "Other routes",
      valueUsd: 1_100,
      sharePct: 11,
      isOther: true,
    });
    // The ledger names the tail the map folds into "Other routes".
    expect(model?.protocolTail).toEqual([
      { key: "aerodrome", label: "Aerodrome", valueUsd: 700 },
      { key: "quickswap", label: "QuickSwap", valueUsd: 400 },
    ]);
    expect(model?.chainTail).toEqual([]);
  });

  it("carries the chain registry's dark-invert flag onto lane logos", () => {
    const model = buildLiquidityExitRouteModel({
      [DEX_GLOBAL_KEY]: makeDexLiquidityData({
        totalTvlUsd: 10_000,
        protocolTvl: { curve: 10_000 },
        chainTvl: { robinhood: 6_000, ethereum: 4_000 },
      }),
    });
    expect(model?.chainRoutes.find((route) => route.key === "robinhood")?.logoDarkInvert).toBe(true);
    expect(model?.chainRoutes.find((route) => route.key === "ethereum")?.logoDarkInvert).toBeFalsy();
  });

  it("does not build an exit map without global TVL", () => {
    expect(buildLiquidityExitRouteModel({})).toBeNull();
    expect(
      buildLiquidityExitRouteModel({
        [DEX_GLOBAL_KEY]: makeDexLiquidityData({ totalTvlUsd: 0 }),
      }),
    ).toBeNull();
    expect(
      buildLiquidityExitRouteModel({
        [DEX_GLOBAL_KEY]: makeDexLiquidityData({ totalTvlUsd: 10_000, unavailableReason: "invalid-coverage-evidence" }),
      }),
    ).toBeNull();
  });

});

function makeRow(overrides: Partial<DexLiquidityData> = {}, mcapUsd?: number | null): LiquidityRow {
  return {
    meta: { id: "usdc", symbol: "USDC", name: "USD Coin", listingClass: "core-stablecoin" } as StablecoinClientMeta,
    liq: makeDexLiquidityData(overrides),
    ...(mcapUsd !== undefined ? { mcapUsd } : {}),
  };
}

describe("compareLiquidityRows", () => {
  it.each(["asc", "desc"] as const)("sorts NR after observed zero scores (%s)", (direction) => {
    const missing = makeRow({ liquidityScore: null });
    const zero = makeRow({ liquidityScore: 0 });
    expect(compareLiquidityRows(missing, zero, { key: "score", direction })).toBeGreaterThan(0);
    expect(compareLiquidityRows(zero, missing, { key: "score", direction })).toBeLessThan(0);
  });

  it.each(["volume", "volume7d", "vtRatio"] as const)(
    "sorts unavailable %s after a measured zero in both directions",
    (key) => {
      const unavailable = makeRow({ totalTvlUsd: 1_000, totalVolume24hUsd: null, totalVolume7dUsd: null });
      const measuredZero = makeRow({ totalTvlUsd: 1_000, totalVolume24hUsd: 0, totalVolume7dUsd: 0 });
      expect(compareLiquidityRows(unavailable, measuredZero, { key, direction: "desc" })).toBeGreaterThan(0);
      expect(compareLiquidityRows(unavailable, measuredZero, { key, direction: "asc" })).toBeGreaterThan(0);
    },
  );

  it.each([
    ["tvlTrend", "tvlChange7d"],
    ["balance", "weightedBalanceRatio"],
    ["organic", "organicFraction"],
    ["durability", "durabilityScore"],
  ] as const)("sorts unavailable %s last within both rating groups", (key, field) => {
    for (const liquidityScore of [null, 50]) {
      const rows = [null, 0, 0.5, -0.5].map((value) => makeRow({ liquidityScore, [field]: value }));
      for (const direction of ["asc", "desc"] as const) {
        const sorted = [...rows].sort((a, b) => compareLiquidityRows(a, b, { key, direction }));
        expect(sorted.map(({ liq }) => liq[field])).toEqual(
          direction === "asc" ? [-0.5, 0, 0.5, null] : [0.5, 0, -0.5, null],
        );
        expect(compareLiquidityRows(rows[0], rows[0], { key, direction })).toBe(0);
      }
    }
  });

  it("sorts volume/TVL ratios rather than absolute volume", () => {
    const highRatio = makeRow({ totalVolume24hUsd: 100, totalTvlUsd: 200 });
    const lowRatio = makeRow({ totalVolume24hUsd: 200, totalTvlUsd: 1_000 });
    expect(compareLiquidityRows(highRatio, lowRatio, { key: "vtRatio", direction: "desc" })).toBeLessThan(0);
  });

  it.each(["asc", "desc"] as const)("keeps NR rows after rated rows on every column (%s)", (direction) => {
    const deepNr = makeRow({ liquidityScore: null, totalTvlUsd: 1_000_000 });
    const shallowRated = makeRow({ liquidityScore: 10, totalTvlUsd: 1 });
    expect(compareLiquidityRows(deepNr, shallowRated, { key: "tvl", direction })).toBeGreaterThan(0);
    expect(compareLiquidityRows(shallowRated, deepNr, { key: "tvl", direction })).toBeLessThan(0);
    const smallerNr = makeRow({ liquidityScore: null, totalTvlUsd: 10 });
    expect(Math.sign(compareLiquidityRows(deepNr, smallerNr, { key: "tvl", direction }))).toBe(direction === "desc" ? -1 : 1);
    for (const key of [
      "score", "tvl", "depthRatio", "tvlTrend", "volume", "volume7d", "vtRatio",
      "pools", "chains", "balance", "organic", "durability",
    ] as const) {
      expect(compareLiquidityRows(deepNr, shallowRated, { key, direction })).toBeGreaterThan(0);
      expect(compareLiquidityRows(shallowRated, deepNr, { key, direction })).toBeLessThan(0);
    }
  });

  it("computes null-safe Depth/MCap ratios and sorts unavailable ratios last in both directions", () => {
    expect(computeDepthToMcapRatio(250, 1_000)).toBeCloseTo(0.25);
    expect(computeDepthToMcapRatio(250, null)).toBeNull();
    expect(computeDepthToMcapRatio(250, 0)).toBeNull();
    expect(computeDepthToMcapRatio(250, -50)).toBeNull();

    const high = makeRow({ liquidityScore: 50, totalTvlUsd: 300 }, 1_000);
    const low = makeRow({ liquidityScore: 50, totalTvlUsd: 50 }, 1_000);
    const missing = makeRow({ liquidityScore: 50, totalTvlUsd: 500 }, null);
    for (const direction of ["asc", "desc"] as const) {
      const sorted = [missing, low, high].sort((a, b) => compareLiquidityRows(a, b, { key: "depthRatio", direction }));
      expect(sorted[2]).toBe(missing);
    }
  });

  it("treats zero TVL as a zero ratio", () => {
    const positive = makeRow({ totalVolume24hUsd: 100, totalTvlUsd: 1_000 });
    const zeroTvl = makeRow({ totalVolume24hUsd: 100, totalTvlUsd: 0 });
    expect(compareLiquidityRows(positive, zeroTvl, { key: "vtRatio", direction: "desc" })).toBeLessThan(0);
  });

});
