import { describe, expect, it } from "vitest";
import { deriveOnChainRateObservation } from "../yield-sync/resolve-returns";
import { enforceExternalOpportunityTvlEligibility, getLendingOpportunityAbsoluteTvlFloor, getRequiredLendingOpportunityTvlUsd, scanForNewVariants } from "../yield-sync/resolve-pools";
import type { DlPool, ResolvedYield, ResolvedYieldEntry } from "../yield-sync/types";
import type { YieldType } from "@shared/types/yield-vocabulary";
import { makeDlYieldPool } from "./yield-resolve.test-support";

it("rejects the Dec 19 sUSDat rate jump over the producer interval", () => {
  const recordedAt = Date.parse("2026-12-11T18:55:48Z") / 1000;
  expect(deriveOnChainRateObservation({
    id: "susdat-saturn", symbol: "sUSDat", rate: 1.021170, previousRate: { exchangeRate: 0.990602, recordedAt },
    sourceObservedAt: Date.parse("2026-12-19T08:55:48Z") / 1000, nativePoolId: null, sourceTvlUsd: null,
  })).toMatchObject({ source: null, rejection: { rejectionReason: "apy-sanity-envelope", anchorObservedAt: recordedAt,
    computedApy: expect.closeTo(332.24, 2) } });
});

describe("lending opportunity TVL floors", () => {
  it("uses chain-specific floors and keeps unknown chains on the default floor", () => {
    expect(getLendingOpportunityAbsoluteTvlFloor("Monad")).toBe(25_000);
    expect(getLendingOpportunityAbsoluteTvlFloor("Stellar")).toBe(25_000);
    expect(getLendingOpportunityAbsoluteTvlFloor("unknown-chain")).toBe(100_000);
  });

  it("keeps the stablecoin-supply-relative gate above the chain floor", () => {
    expect(
      getRequiredLendingOpportunityTvlUsd({
        stablecoinId: "usdc-circle",
        poolChain: "Monad",
        stablecoinSupplyById: new Map([["usdc-circle", 500_000_000]]),
        stablecoinSupplyMapState: "ok",
      }),
    ).toBe(500_000);
  });

  it("applies the supply-share floor to GOLD/SILVER pegs (no metal bypass)", () => {
    expect(
      getRequiredLendingOpportunityTvlUsd({
        stablecoinId: "paxg-paxos",
        poolChain: "ethereum",
        stablecoinSupplyById: new Map([["paxg-paxos", 1_960_000_000]]),
        stablecoinSupplyMapState: "ok",
      }),
    ).toBe(1_960_000);
  });

  it("uses the absolute floor when a coin is absent from an otherwise valid supply map", () => {
    expect(
      getRequiredLendingOpportunityTvlUsd({
        stablecoinId: "usdc-circle",
        poolChain: "ethereum",
        stablecoinSupplyById: new Map(),
        stablecoinSupplyMapState: "ok",
      }),
    ).toBe(100_000);
  });

  it.each(["missing", "malformed"] as const)("fails closed when the bulk supply map is %s", (state) => {
    expect(
      getRequiredLendingOpportunityTvlUsd({
        stablecoinId: "usdc-circle",
        poolChain: "ethereum",
        stablecoinSupplyById: new Map(),
        stablecoinSupplyMapState: state,
      }),
    ).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("enforceExternalOpportunityTvlEligibility", () => {
  function makeYield(overrides: Partial<ResolvedYield> & { yieldType: YieldType; sourceKey: string }): ResolvedYield {
    return {
      currentApy: 4,
      apyBase: 4,
      apyReward: null,
      sourcePool: "pool-1",
      sourceTvlUsd: 1_000_000,
      dataSource: "protocol-api",
      exchangeRate: null,
      chain: "ethereum",
      ...overrides,
    };
  }

  function makeEntry(
    id: string,
    symbol: string,
    yieldOverrides: Partial<ResolvedYield> & { yieldType: YieldType; sourceKey: string },
  ): ResolvedYieldEntry {
    return { id, symbol, yield: makeYield(yieldOverrides) };
  }

  it("drops a GOLD-pegged large-cap external venue below the supply-share floor (paxg-like)", () => {
    const resolved: ResolvedYieldEntry[] = [
      makeEntry("paxg-paxos", "PAXG", {
        yieldType: "lending-opportunity",
        sourceKey: "protocol-api:ember:ethereum:paxg",
        sourceTvlUsd: 366_835,
      }),
    ];

    const drops = enforceExternalOpportunityTvlEligibility(
      resolved,
      new Map([["paxg-paxos", 1_960_000_000]]),
    );

    expect(drops).toEqual({ "tvl-null": 0, "tvl-thin": 1, "supply-unavailable": 0 });
    expect(resolved).toHaveLength(0);
  });

  it("keeps a small-cap external venue above the absolute floor (DUSD-like)", () => {
    const resolved: ResolvedYieldEntry[] = [
      makeEntry("dusd-example", "DUSD", {
        yieldType: "lending-opportunity",
        sourceKey: "defillama-auto:dusd:ethereum",
        sourceTvlUsd: 240_000,
      }),
    ];

    const drops = enforceExternalOpportunityTvlEligibility(
      resolved,
      new Map([["dusd-example", 900_000]]),
    );

    expect(drops).toEqual({ "tvl-null": 0, "tvl-thin": 0, "supply-unavailable": 0 });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.yield?.sourceKey).toBe("defillama-auto:dusd:ethereum");
  });

  it("drops null-TVL lending-opportunity while leaving null-TVL nav-appreciation and anchor-only seeds intact", () => {
    const resolved: ResolvedYieldEntry[] = [
      makeEntry("usde-ethena", "USDe", {
        yieldType: "lending-opportunity",
        sourceKey: "protocol-api:maple:usde",
        sourceTvlUsd: null,
      }),
      makeEntry("deuro-deuro", "dEURO", {
        yieldType: "lending-opportunity",
        sourceKey: "onchain:deuro-deuro",
        sourceTvlUsd: null,
        dataSource: "onchain",
        observationKind: "anchor-only",
        exchangeRate: 2.1178,
      }),
      makeEntry("sdai-maker", "sDAI", {
        yieldType: "nav-appreciation",
        sourceKey: "protocol-api:sdai-native",
        sourceTvlUsd: null,
        dataSource: "onchain",
      }),
    ];

    const drops = enforceExternalOpportunityTvlEligibility(
      resolved,
      new Map([
        ["usde-ethena", 5_000_000_000],
        ["deuro-deuro", 916_000],
        ["sdai-maker", 3_000_000_000],
      ]),
    );

    expect(drops).toEqual({ "tvl-null": 1, "tvl-thin": 0, "supply-unavailable": 0 });
    expect(resolved).toHaveLength(2);
    expect(resolved[0]).toMatchObject({
      id: "deuro-deuro",
      yield: { observationKind: "anchor-only", sourceTvlUsd: null },
    });
    expect(resolved[1]).toMatchObject({
      id: "sdai-maker",
      yield: { yieldType: "nav-appreciation", sourceTvlUsd: null },
    });
  });

  it("drops structured-tranche candidates below the supply-share floor", () => {
    const resolved: ResolvedYieldEntry[] = [
      makeEntry("usdc-circle", "USDC", {
        yieldType: "structured-tranche",
        sourceKey: "protocol-api:royco:usdc-senior",
        sourceTvlUsd: 500_000,
      }),
    ];

    // 500M supply → 500K share floor; 500K is not strictly below, use thinner TVL
    resolved[0]!.yield!.sourceTvlUsd = 499_999;

    const drops = enforceExternalOpportunityTvlEligibility(
      resolved,
      new Map([["usdc-circle", 500_000_000]]),
    );

    expect(drops).toEqual({ "tvl-null": 0, "tvl-thin": 1, "supply-unavailable": 0 });
    expect(resolved).toHaveLength(0);
  });

  it("removes a coin when its only candidate is dropped and keeps alternate candidates", () => {
    const resolved: ResolvedYieldEntry[] = [
      makeEntry("thin-only", "THIN", {
        yieldType: "fixed-yield",
        sourceKey: "protocol-api:pendle:thin",
        sourceTvlUsd: 10_000,
      }),
      makeEntry("has-alts", "ALTS", {
        yieldType: "lending-opportunity",
        sourceKey: "protocol-api:aave:thin",
        sourceTvlUsd: 50_000,
      }),
      makeEntry("has-alts", "ALTS", {
        yieldType: "lending-opportunity",
        sourceKey: "protocol-api:aave:deep",
        sourceTvlUsd: 5_000_000,
      }),
      makeEntry("has-alts", "ALTS", {
        yieldType: "governance-set",
        sourceKey: "protocol-api:native",
        sourceTvlUsd: null,
        dataSource: "onchain",
      }),
    ];

    const drops = enforceExternalOpportunityTvlEligibility(
      resolved,
      new Map([
        ["thin-only", 2_000_000_000],
        ["has-alts", 2_000_000_000],
      ]),
    );

    expect(drops).toEqual({ "tvl-null": 0, "tvl-thin": 2, "supply-unavailable": 0 });
    expect(resolved.map((entry) => entry.yield?.sourceKey)).toEqual([
      "protocol-api:aave:deep",
      "protocol-api:native",
    ]);
    expect(resolved.some((entry) => entry.id === "thin-only")).toBe(false);
  });

  it("drops external venues when supply is unavailable (never absolute-floor alone)", () => {
    const resolved: ResolvedYieldEntry[] = [
      makeEntry("unknown-supply", "UNK", {
        yieldType: "lending-opportunity",
        sourceKey: "protocol-api:aave:ok",
        sourceTvlUsd: 150_000,
      }),
      makeEntry("zero-supply", "ZERO", {
        yieldType: "fixed-yield",
        sourceKey: "protocol-api:pendle:zero",
        sourceTvlUsd: 5_000_000,
      }),
      makeEntry("native-ok", "NAV", {
        yieldType: "nav-appreciation",
        sourceKey: "protocol-api:native",
        sourceTvlUsd: null,
        dataSource: "onchain",
      }),
    ];

    const drops = enforceExternalOpportunityTvlEligibility(
      resolved,
      new Map([["zero-supply", 0]]),
    );

    expect(drops).toEqual({ "tvl-null": 0, "tvl-thin": 0, "supply-unavailable": 2 });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.yield?.sourceKey).toBe("protocol-api:native");
  });
});

describe("scanForNewVariants", () => {
  const knownVariants = new Set(["SUSDE", "SDAI", "SUSDS"]);

  it("requires minimum TVL to avoid noise", () => {
    const pools: DlPool[] = [{
      pool: "tiny", chain: "Ethereum", project: "unknown",
      symbol: "sUSDC", tvlUsd: 1_000, apy: 10, apyBase: 10,
      apyReward: null, apyMean30d: 10, stablecoin: false,
      exposure: "single", underlyingTokens: null,
    }];
    const trackedSymbols = new Set(["USDC"]);
    const results = scanForNewVariants(pools, trackedSymbols, knownVariants);
    expect(results).toEqual([]);
  });

  it("discovers suffix variants at the TVL boundary and deduplicates mixed case", () => {
    // C20 — the duplicate that survives is the deepest pool, not DeFiLlama's first row.
    const results = scanForNewVariants([
      makeDlYieldPool({ pool: "smaller", symbol: "USDCEarn", tvlUsd: 500_000 }),
      makeDlYieldPool({ pool: "larger", symbol: "usdceARN", tvlUsd: 900_000 }),
    ], new Set(["USDC"]), knownVariants);
    expect(results).toEqual([{
      baseSymbol: "USDC", variantSymbol: "usdceARN", poolId: "larger",
      chain: "Ethereum", project: "maker", tvlUsd: 900_000, apy: 5,
    }]);
  });
});
