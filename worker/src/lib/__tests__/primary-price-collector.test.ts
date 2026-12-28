import { describe, it, expect } from "vitest";
import { configuredPrimaryUpstreamKeys, admitsRollbackDexVote, directUsdVenueKeys, getDexGroupLineage, readDexPriceLineage, selectIndependentChallengerPools, USDS_UNISWAP_V4_POOL_KEY, USDS_UNISWAP_V4_UPSTREAM_KEYS } from "../dex-liquidity-price-lineage";
import { evaluateQuietChainlinkCorroboration as check, buildPrimarySourceCandidates, getDexCoLegBudgetSec, isDexLegWithinCoLegBudget, type PrimaryCollectedQuotes } from "../primary-price-collector";

const emptyQuotes: PrimaryCollectedQuotes = {
  cgPrice: null, cgObservedAt: null, cgObservedAtMode: null,
  binancePrice: null, binanceObservedAt: null,
  krakenPrice: null, krakenObservedAt: null,
  bitstampPrice: null, bitstampObservedAt: null,
  coinbasePrice: null, coinbaseObservedAt: null,
  curvePrice: null, curveObservedAt: null,
  curveOraclePrice: null, curveOracleObservedAt: null,
};

const DUSD = { id: "dusd-test", symbol: "DUSD" };
const USDT = { id: "usdt-test", symbol: "USDT" };
const USDC = { id: "usdc-circle", symbol: "USDC" };
const BASE_TS = 1_700_000_000;
const protocol = (protocol: string, price = 1, tvl = 500_000, updatedAt = BASE_TS, chain = "ethereum") => ({
  protocol, price, tvl, updatedAt, chain,
});
const aggregate = (price: number, pools: number, tvl: number, aggregateObservedAt: number | null = BASE_TS) => ({
  dex_price_usd: price, source_pool_count: pools, source_total_tvl: tvl, updated_at: BASE_TS, aggregateObservedAt,
});
const collect = (
  patch: Partial<PrimaryCollectedQuotes>,
  opts: Parameters<typeof buildPrimarySourceCandidates>[2] = { nowSec: BASE_TS + 30 },
  asset = DUSD,
) => buildPrimarySourceCandidates(asset, { ...emptyQuotes, ...patch }, opts);

function expectSources(sources: { source: string }[], expected: readonly string[]) {
  expect(sources.map(s => s.source)).toEqual(expected);
}

describe("buildPrimarySourceCandidates", () => {
  const directPoolKey = "ethereum:0x0000000000000000000000000000000000000001";
  const otherPool = "0x0000000000000000000000000000000000000002";
  const directCurve = { curvePrice: 1, curveObservedAt: BASE_TS, curvePricePoolKeys: [directPoolKey] };
  const clock = { nowSec: BASE_TS };
  const cg = { cgPrice: 1, cgObservedAt: BASE_TS, cgObservedAtMode: "upstream" as const };
  const balancer = protocol("balancer");
  const excluded = (reason: string, sourceKey = "balancer-dex") => ({ sourceKey, status: "excluded", reason });

  it.each([
    [undefined, true], [[], false], [[directPoolKey], false], [["ethereum:unknown-pool"], false],
    [[`eth:${otherPool}`], false],
    [["solana:fake-pool"], false], [[`solana:${"Z".repeat(44)}`], false],
    [[`ethereum:${otherPool}`], true],
    [["solana:11111111111111111111111111111112"], true],
    [["solana:" + "1".repeat(32)], false],
    [["sui:0x" + "2".repeat(64)], true], [["sui:0x2"], false],
    [[`tron:${otherPool}`], true],
    [["ethereum:0x" + "ab".repeat(32)], true], [["ethereum:0x" + "0".repeat(64)], false],
    [["ethereum:0x" + "AB".repeat(32)], false],
  ] as const)(
    "checks aggregate pool provenance against Curve (%j)", (pricePoolKeys, independent) => {
      const { sources } = collect({
        ...directCurve,
        dexAggregateQuote: { ...aggregate(1, 2, 2_000_000), pricePoolKeys },
      }, clock, { id: "gusd-gemini", symbol: "GUSD" });
      const dex = sources.find(({ source }) => source === "dex-promoted");
      expect(dex?.price).toBe(1);
      expect(dex?.nonVotingReason).toBe(independent ? undefined : "unproven-pool-independence");
    },
  );

  it("keeps a repeated Curve pool visible without an independent vote", () => {
    const lane = protocol("curve");
    const lineage = getDexGroupLineage([{
      ...lane, poolKey: directPoolKey, identityConfidence: "exact", sourceFamily: "direct_api", observedAt: BASE_TS,
      counterpartyPrice: { stablecoinId: USDC.id, source: "bitstamp", priceUsd: 1, observedAtSec: BASE_TS },
    }])!;
    expect(lineage.aggregateContributors).toEqual([{ providerFamily: "bitstamp", venueFamily: "dex:curve" }]);
    const { sources, dexCandidateTelemetry } = collect({ ...directCurve, protocolSources: [{ ...lane, ...lineage }] }, clock);
    expect(sources).toMatchObject([
      { source: "curve-onchain" }, { source: "curve-dex", nonVotingReason: "unproven-pool-independence" },
    ]);
    expect(dexCandidateTelemetry).toMatchObject([excluded("unproven_pool_independence", "curve-dex")]);
    expect(selectIndependentChallengerPools(sources)).toEqual([sources[0]]);
    expect(admitsRollbackDexVote(lineage.upstreamKeys, new Set([directPoolKey]))).toBe(false);
    expect(readDexPriceLineage({ ...lineage, pricePoolKeys: [] })).toEqual({ upstreamKeys: [], pricePoolKeys: [] });
  });

  it.each([[USDS_UNISWAP_V4_POOL_KEY, "venue:kraken", false], [directPoolKey, "venue:bitstamp", false], [directPoolKey, "venue:kraken", true]])(
    "counts a DEX lane beside the USDS v4 quote only with its own pool and USD venue (%s, %s)", (pool, venue, independent) => {
      const uniswapV4OnchainQuote = { price: 1, observedAt: BASE_TS, blockNumber: 1, tvlUsd: 5e7, poolKey: USDS_UNISWAP_V4_POOL_KEY, upstreamKeys: USDS_UNISWAP_V4_UPSTREAM_KEYS };
      const { sources } = collect({ ...cg, uniswapV4OnchainQuote, protocolSources: [{ ...protocol("balancer"), pricePoolKeys: [pool], upstreamKeys: [pool, venue] }] }, clock, { id: "usds-sky", symbol: "USDS" });
      expect(sources.map((s) => [s.source, s.nonVotingReason])).toEqual([["coingecko", undefined], ["uniswap-v4-onchain", undefined], ["balancer-dex", independent ? undefined : "unproven-pool-independence"]]);
    });

  it.each([
    [BASE_TS, "venue-mirror", undefined],
    [undefined, undefined, "undated-trade"],
  ] as const)("does not double count Kraken and its AUDX mirror at %s", (krakenMarketObservedAt, mirror, trade) => {
    const { sources } = collect({ ...cg, krakenPrice: 1, krakenQuoteBasis: "last-trade", krakenMarketObservedAt },
      clock, { id: "audx-aussie-dollar-token", symbol: "AUDX" });
    expect(sources.map(s => [s.source, s.nonVotingReason])).toEqual([["coingecko", mirror], ["kraken", trade]]);
  });

  it("dates votes only with fresh rounds and checks quiet feeds after selection", () => {
    const quote = { stablecoinId: DUSD.id, chainId: "ethereum", proxyAddress: otherPool, price: 1,
      updatedAt: BASE_TS - 2000, blockTimestamp: BASE_TS, heartbeatSec: 3600, deviationBps: 100,
      mode: "quiet", upstreamKey: "oracle:test" } as const;
    const fresh = { ...quote, mode: "fresh", updatedAt: BASE_TS - 5 } as const;
    expect(collect({ chainlinkMarketQuote: fresh }).sources).toMatchObject([{ source: "chainlink-market",
      weight: 2, observedAt: fresh.updatedAt, observedAtMode: "upstream", upstreamKeys: [quote.upstreamKey] }]);
    expect(collect({ ...cg, chainlinkMarketQuote: quote }).sources).toEqual(collect(cg).sources);
    expect(collect({ chainlinkMarketQuote: { ...fresh, updatedAt: BASE_TS + 31 } }, clock).sources).toEqual([]);
    expect(check({ ...quote, deviationBps: 10 }, 0.996, BASE_TS).status).toBe("agrees");
    expect(check(quote, 0.993, BASE_TS)).toMatchObject({ status: "agrees", check: {
      kind: "chainlink-heartbeat", observedAt: quote.updatedAt, checkedAt: BASE_TS, freshnessBudgetSec: 3900 } });
    expect(check(quote, 0.8, BASE_TS).status).toBe("suspect-frozen");
    expect(check({ ...fresh, updatedAt: BASE_TS + 30 }, 1, BASE_TS).status).toBe("agrees");
    for (const [patch, primaryPrice, reason] of [
      [{}, 0, "invalid-price"], [{ price: Number.NaN }, 1, "invalid-price"],
      [{ heartbeatSec: 0 }, 1, "invalid-feed-policy"], [{ deviationBps: 0 }, 1, "invalid-feed-policy"],
      [{ updatedAt: BASE_TS - 3901 }, 1, "outside-heartbeat"],
    ] as const) {
      expect(check({ ...quote, ...patch }, primaryPrice, BASE_TS)).toEqual({ status: "excluded", reason });
    }
    const kraken = { krakenPrice: 1, krakenMarketObservedAt: BASE_TS };
    for (const [age, legs] of [[329, {}], [700, kraken], [1000, cg], [1500, { ...cg, ...kraken }]] as const) {
      const chainlinkMarketQuote = { ...fresh, stablecoinId: USDC.id, updatedAt: BASE_TS - age, heartbeatSec: age === 329 ? 27 : 3600 };
      expect(collect({ ...legs, chainlinkMarketQuote }, clock, USDC).sources).toEqual(collect(legs, clock, USDC).sources);
      expect(check(chainlinkMarketQuote, 1, BASE_TS).status).toBe(age === 329 ? "excluded" : "agrees");
    }
  });

  it("collapses only admitted venue mirrors", () => {
    const q = { source: "okx", price: 1, observedAt: BASE_TS, observedAtMode: "local_fetch",
      upstreamKeys: ["venue:okx"], isCoingeckoMirror: true } as const;
    const { isCoingeckoMirror: _, ...vote } = q;
    expect(collect({ ...cg, additionalCexQuotes: [q] }).sources).toMatchObject([{ nonVotingReason: "venue-mirror" }, vote]);
    expect(collect({ ...cg, additionalCexQuotes: [{ ...q, upstreamKeys: [] }] }).sources).toEqual(collect(cg).sources);
  });

  it("admits only fresh native HBD quotes without a DEX profile", () => {
    const nowSec = 1_800_000_000;
    const hbd = { id: "hbd-hive", symbol: "HBD" };
    const patch = { hiveNativeQuote: { price: 0.98662, observedAt: nowSec - 4, observedAtMode: "local_fetch" as const } };
    const result = collect(patch, { nowSec }, hbd);
    expect(result.sources).toMatchObject([{ source: "hive-native-cg", price: 0.98662, weight: 2, observedAt: nowSec - 4, observedAtMode: "local_fetch" }]);
    expect(result.priceSourceConfidenceProfile).toBeNull();
    expect(collect(patch, { nowSec }, { id: "other", symbol: "HBD" }).sources).toEqual([]);
    expect(collect(patch, { nowSec: nowSec + 901 }, hbd).sources).toEqual([]);
    expect(collect({}, { nowSec }, hbd).sources).toEqual([]);
  });

  const future = BASE_TS + 1_000;
  it.each([
    [
      "admits the aggregate when the only protocol lacks hard corroboration",
      { cgPrice: 1, cgObservedAt: BASE_TS, protocolSources: [balancer], dexAggregateQuote: aggregate(1, 3, 500_000) },
      30, ["coingecko", "dex-promoted"], false, [{ ...excluded("lacked_corroboration"), stablecoinId: DUSD.id }],
      { activeDexLanes: 0, freshestDexLaneAgeSec: 30, aggregateLaneOnly: true },
    ],
    [
      "rejects a lone DEX protocol", { protocolSources: [balancer] },
      30, [], false, [excluded("lacked_corroboration")], null,
    ],
    [
      "reports unmapped and below-threshold protocols",
      { protocolSources: [protocol("unknown-protocol"), protocol("balancer", 1, 49_999)] },
      30, [], false, [excluded("missing_registry_mapping", "unknown-protocol-dex"),
        { ...excluded("below_tvl_threshold"), thresholdTvlUsd: 50_000 }], null,
    ],
    [
      "reports invalid prices on fresh mapped protocols", { protocolSources: [protocol("balancer", Number.NaN)] },
      30, [], false, [{ ...excluded("invalid_price"), price: null }], null,
    ],
    [
      "rejects stale DEX lanes beside a live exchange",
      { binancePrice: 1, binanceObservedAt: BASE_TS, protocolSources: [{ ...balancer, updatedAt: BASE_TS - 4_600 }] },
      0, ["binance"], false, [excluded("stale_source_age")], null,
    ],
    [
      "rejects future CEX, aggregator and DEX clocks",
      { ...cg, cgObservedAt: future, coinbasePrice: 1, coinbaseObservedAt: future, protocolSources: [{ ...balancer, updatedAt: future }] },
      0, [], false, [excluded("future_source_timestamp")], null,
    ],
  ])("%s", (_label, patch, elapsed, expectedSources, promoted, telemetry, expectedProfile) => {
    const res = collect(patch, { nowSec: BASE_TS + elapsed });
    expect(res.hasPromotedDexProtocolSource).toBe(promoted);
    expect(res.sources.some((s) => s.source.endsWith("-dex"))).toBe(false);
    expectSources(res.sources, expectedSources);
    expect(res.dexCandidateTelemetry).toMatchObject(telemetry);
    expect(res.priceSourceConfidenceProfile).toEqual(expectedProfile);
  });

  it.each([
    ["balancer-dex", DUSD, balancer, aggregate(1, 4, 900_000)],
    ["aero-dex", DUSD, protocol("aero", 1, 500_000, BASE_TS, "base"), undefined],
    ["uniswap-v4-dex", { id: "susde-ethena", symbol: "sUSDe" },
      protocol("uniswap-v4", 1.0001, 55_000_000), aggregate(1.0001, 6, 55_000_000)],
  ] as const)("admits %s with Binance support and holds back the aggregate", (sourceKey, asset, lane, dexAggregateQuote) => {
    const res = collect({
      binancePrice: 1, binanceObservedAt: BASE_TS, protocolSources: [lane], dexAggregateQuote,
    }, undefined, asset);
    expect(res.hasPromotedDexProtocolSource).toBe(true);
    expectSources(res.sources, ["binance", sourceKey]);
    expect(res.dexCandidateTelemetry).toMatchObject([{ stablecoinId: asset.id, sourceKey, status: "accepted" }]);
    expect(res.priceSourceConfidenceProfile).toEqual({ activeDexLanes: 1, freshestDexLaneAgeSec: 30, aggregateLaneOnly: false });
  });

  it("accepts multiple promoted DEX protocols and withholds the aggregate", () => {
    const { sources, dexCandidateTelemetry, priceSourceConfidenceProfile } = collect({
      protocolSources: [protocol("balancer", 1.0001), protocol("uniswap-v3", 1.0002, 1_500_000, BASE_TS, "base")],
      dexAggregateQuote: aggregate(1.00015, 7, 2_000_000),
    }, undefined, USDC);
    expectSources(sources, ["balancer-dex", "uniswap-v3-dex"]);
    expect(dexCandidateTelemetry).toMatchObject([{ sourceKey: "balancer-dex", status: "accepted" }, { sourceKey: "uniswap-v3-dex", status: "accepted" }]);
    expect(priceSourceConfidenceProfile).toEqual({ activeDexLanes: 2, freshestDexLaneAgeSec: 30, aggregateLaneOnly: false });
  });

  it("admits only the promoted DEX lane corroborated by a hard source", () => {
    const { sources, dexCandidateTelemetry } = collect({
      binancePrice: 1, binanceObservedAt: BASE_TS,
      protocolSources: [protocol("curve", 1.0001, 2_000_000), protocol("balancer", 0.9, 2_000_000), protocol("uniswap-v3", 1.1, 2_000_000, BASE_TS, "base")],
    }, undefined, USDC);
    expectSources(sources, ["binance", "curve-dex"]);
    expect(dexCandidateTelemetry).toMatchObject([
      { sourceKey: "curve-dex", status: "accepted" },
      excluded("lacked_corroboration"),
      excluded("lacked_corroboration", "uniswap-v3-dex"),
    ]);
  });

  it("profiles aggregate-only DEX promotion without counting it as an active protocol lane", () => {
    const { sources, priceSourceConfidenceProfile } = collect({ dexAggregateQuote: aggregate(1.0, 3, 250_000) }, { nowSec: BASE_TS + 100 });
    expectSources(sources, ["dex-promoted"]);
    expect(sources[0]?.observedAt).toBe(BASE_TS);
    expect(priceSourceConfidenceProfile).toEqual({ activeDexLanes: 0, freshestDexLaneAgeSec: 100, aggregateLaneOnly: true });
  });

  it.each([null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, BASE_TS + 1, BASE_TS - 21_600])(
    "cannot renew aggregate clock %s through fresh publication", (aggregateObservedAt) => {
      expect(collect({ dexAggregateQuote: { ...aggregate(1, 3, 2_000_000), aggregateObservedAt } }, clock, { id: "test", symbol: "TEST" }).sources).toEqual([]);
    },
  );

  it("suppresses Binance overlap without an admitted DEX lane", () => {
    const { sources, hasPromotedDexProtocolSource, priceSourceConfidenceProfile } = collect({
      binancePrice: 0.9995, binanceObservedAt: BASE_TS,
      protocolSources: [protocol("binance", 0.9995, 8_000_000, BASE_TS, "cex")],
      dexAggregateQuote: aggregate(0.9995, 2, 8_000_000),
    }, { nowSec: BASE_TS + 100 }, { id: "bfusd-binance", symbol: "BFUSD" });
    expectSources(sources, ["binance"]);
    expect(hasPromotedDexProtocolSource).toBe(false);
    expect(priceSourceConfidenceProfile).toBeNull();
  });

  it("admits fresh reserve NAV telemetry as a hard protocol source", () => {
    const navQuote = { source: "chainlink-nav", price: 1.1248, observedAt: BASE_TS, observedAtMode: "upstream" } as const;
    const { sources } = collect({ navQuote }, { nowSec: BASE_TS + 100 }, { id: "usyc-hashnote", symbol: "USYC" });
    expect(sources).toMatchObject([{ ...navQuote, weight: 3 }]);
  });

  it.each([
    ["bitstamp", { bitstampPrice: 0.9999, bitstampObservedAt: 1_776_439_395 }, 1_776_439_400, 1_776_439_395],
    ["coinbase", { coinbasePrice: 0.9998, coinbaseObservedAt: 1_776_439_504 }, 1_776_439_510, 1_776_439_504],
  ] as const)('keeps the upstream %s clock', (source, patch, nowSec, expectedTs) => {
    expect(collect(patch, { nowSec }, USDT).sources).toMatchObject([{ source, observedAt: expectedTs, observedAtMode: "upstream" }]);
  });

  it("rejects DefiLlama list prices without observed-at metadata", () => {
    const dlListQuote = { price: 1.0001, observedAt: null, observedAtMode: "unknown" } as const;
    expect(collect({ dlListQuote }, { nowSec: 1_776_439_510 }, USDT).sources).toEqual([]);
  });

  it("rejects stale Bitstamp and Coinbase upstream observations before hard-market admission", () => {
    const { sources } = collect({
      bitstampPrice: 0.9999, bitstampObservedAt: 1_776_438_000,
      coinbasePrice: 0.9998, coinbaseObservedAt: 1_776_438_050,
    }, { nowSec: 1_776_439_000 }, USDT);
    expect(sources).toEqual([]);
  });

  describe("co-leg budget for protocol lanes", () => {
    const nowSec = 1_793_601_977;
    const pmusd = { id: "pmusd-precious-metals", symbol: "pmUSD" };
    const curveLane = (ageSec: number) => ({
      ...protocol("curve", 0.53416, 7_684_693, nowSec - ageSec),
      pricePoolKeys: [directPoolKey],
    });
    const freshLegs = (cgPrice: number | null) => ({
      cgPrice, cgObservedAt: cgPrice == null ? null : nowSec - 20, cgObservedAtMode: cgPrice == null ? null : "upstream" as const,
      curvePrice: 0.53416, curveObservedAt: nowSec - 30, curvePricePoolKeys: ["ethereum:0xecb0f0d68c19bdaadaebe24f6752a4db34e2c2cb"],
    });
    const buildPmusd = (ageSec: number, cgPrice: number | null, freshLegsAgree?: () => boolean) =>
      collect({ ...freshLegs(cgPrice), protocolSources: [curveLane(ageSec)] }, { nowSec, ...(freshLegsAgree ? { freshLegsAgree } : {}) }, pmusd);

    it("reports the budget and age of a held lane", () => {
      const { sources, hasPromotedDexProtocolSource, coLegHeldDexSources, dexCandidateTelemetry, priceSourceConfidenceProfile } =
        buildPmusd(2_071, 0.534161, () => true);
      expectSources(sources, ["coingecko", "curve-onchain"]);
      expect(hasPromotedDexProtocolSource).toBe(false);
      expect(coLegHeldDexSources).toEqual(["curve-dex"]);
      expect(dexCandidateTelemetry).toMatchObject([{ ...excluded("outside_co_leg_budget", "curve-dex"), coLegBudgetSec: 120, ageSec: 2_071 }]);
      expect(priceSourceConfidenceProfile).toBeNull();
    });

    it("admits the exact co-leg cutoff and holds the next second", () => {
      const legs = [{ source: "coingecko" }];
      expect(getDexCoLegBudgetSec(legs)).toBe(720);
      expect(isDexLegWithinCoLegBudget(nowSec - 720, legs, nowSec)).toBe(true);
      expect(isDexLegWithinCoLegBudget(nowSec - 721, legs, nowSec)).toBe(false);
      expectSources(buildPmusd(120, 0.534161, () => true).sources, ["coingecko", "curve-onchain", "curve-dex"]);
      const held = buildPmusd(121, 0.534161, () => true);
      expectSources(held.sources, ["coingecko", "curve-onchain"]);
      expect(held.dexCandidateTelemetry).toMatchObject([{ reason: "outside_co_leg_budget", coLegBudgetSec: 120, ageSec: 121 }]);
    });

    it("readmits a fresh enough lane if the fresh legs disagree", () => {
      const admitted = buildPmusd(1_800, null, () => false);
      expectSources(admitted.sources, ["curve-onchain", "curve-dex"]);
      expect(admitted.sources.find((s) => s.source === "curve-dex")?.observedAt).toBe(nowSec - 1_800);
      expect(admitted.coLegHeldDexSources).toEqual([]);
      expect(admitted.dexCandidateTelemetry).toMatchObject([{ sourceKey: "curve-dex", status: "accepted" }]);
      const tooOld = buildPmusd(1_801, null, () => false);
      expectSources(tooOld.sources, ["curve-onchain"]);
      expect(tooOld.dexCandidateTelemetry).toMatchObject([{ reason: "outside_co_leg_budget", ageSec: 1_801 }]);
    });

    it("requires consensus and hard support for readmission", () => {
      expectSources(buildPmusd(1_500, null).sources, ["curve-onchain"]);
      const softOnly = collect({ cgPrice: 0.53416, cgObservedAt: nowSec - 20, cgObservedAtMode: "upstream", protocolSources: [curveLane(1_500)] },
        { nowSec, freshLegsAgree: () => false }, pmusd);
      expectSources(softOnly.sources, ["coingecko"]);
    });

    it("does not let a lane outside the budget corroborate one inside it", () => {
      const { sources, dexCandidateTelemetry } = collect({
        ...cg,
        protocolSources: [protocol("balancer", 1.0001, 500_000, BASE_TS - 60), protocol("uniswap-v3", 1.0002, 500_000, BASE_TS - 1_000, "base")],
      }, { nowSec: BASE_TS, freshLegsAgree: () => false });
      expectSources(sources, ["coingecko"]);
      expect(dexCandidateTelemetry).toMatchObject([
        excluded("lacked_corroboration"),
        { ...excluded("outside_co_leg_budget", "uniswap-v3-dex"), coLegBudgetSec: 720, ageSec: 1_000 },
      ]);
    });
  });

  it("applies protocol freshness windows to DEX-only quotes", () => {
    const { sources } = collect({
      protocolSources: [protocol("balancer", 1.0001, 500_000, BASE_TS - 2_000), protocol("uniswap-v3", 1.0002, 1_500_000, BASE_TS - 2_000, "base")],
    }, clock, USDC);
    expectSources(sources, ["balancer-dex", "uniswap-v3-dex"]);
  });

  it("records missing and invalid DEX observation timestamps as explicit exclusions", () => {
    for (const [updatedAt, reason] of [[null, "missing_observed_at"], [-1, "invalid_observed_at"]] as const) {
      const res = collect({ protocolSources: [{ ...balancer, updatedAt: updatedAt as number }] });
      expect(res.sources).toEqual([]);
      expect(res.dexCandidateTelemetry).toMatchObject([excluded(reason)]);
    }
  });

  it("normalizes mixed-case symbols in directUsdVenueKeys and primary source lineage", () => {
    const id = "fdusd-first-digital", upstreamKeys = directUsdVenueKeys("chainlink-market", "FDUSD", id)!;
    expect(readDexPriceLineage({ upstreamKeys })).toEqual({ upstreamKeys });
    expect(readDexPriceLineage({ upstreamKeys: [upstreamKeys[0] + "0"] }).upstreamKeys).toEqual([]);
    expect([...configuredPrimaryUpstreamKeys(id)]).toEqual(expect.arrayContaining([...upstreamKeys, "venue:gate"]));
    expect([configuredPrimaryUpstreamKeys(id).has("venue:coinbase"), configuredPrimaryUpstreamKeys("europ-schuman").has("venue:kraken")]).toEqual([false, true]);
    expect([...configuredPrimaryUpstreamKeys("usds-sky")]).toEqual(expect.arrayContaining([...USDS_UNISWAP_V4_UPSTREAM_KEYS]));
    for (const [venue, sym, id, expected] of [
      ["coinbase", "tGBP", undefined, ["venue:coinbase", "venue:bitstamp"]],
      ["kraken", "tGBP", undefined, ["venue:kraken"]],
      ["kraken", "USDsui", undefined, ["venue:kraken"]],
      ["coinbase", "EURC", undefined, ["venue:coinbase", "venue:bitstamp"]],
      ["kraken", "OUSD", "ousd-open-standard", ["venue:kraken"]],
      ["kraken", "OUSD", "ousd-origin-protocol", undefined],
      ["kraken", "OUSD", undefined, undefined],
      ["kraken", "USDS", "usds-sky", ["venue:kraken"]],
      ["coinbase", "USDS", "usds-sky", ["venue:coinbase"]],
      ["kraken", "USDS", "usds-arq", undefined],
      ["coinbase", "USDS", "usds-arq", undefined],
      ["kraken", "USDS", undefined, undefined],
      ["coinbase", "USDS", undefined, undefined],
    ] as const) {
      expect(directUsdVenueKeys(venue, sym, id)).toEqual(expected);
    }

    const nowSec = 1_800_000_000;
    const { sources } = collect({
      coinbasePrice: 1.308, coinbaseObservedAt: nowSec - 10,
      krakenPrice: 1.3081, krakenMarketObservedAt: nowSec - 15, krakenQuoteBasis: "bid-ask-midpoint",
    }, { nowSec }, { id: "tgbp-tokenised", symbol: "tGBP" });
    expect(sources.find((s) => s.source === "coinbase")?.upstreamKeys).toEqual(["venue:coinbase", "venue:bitstamp"]);
    expect(sources.find((s) => s.source === "kraken")?.upstreamKeys).toEqual(["venue:kraken"]);
  });
});
