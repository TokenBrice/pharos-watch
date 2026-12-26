import { describe, it, expect } from "vitest";
import { directUsdVenueKeys } from "../dex-liquidity-price-lineage";
import { buildPrimarySourceCandidates, getDexCoLegBudgetSec, isDexLegWithinCoLegBudget, type PrimaryCollectedQuotes } from "../primary-price-collector";

const makeCollected = (overrides: Partial<PrimaryCollectedQuotes> = {}): PrimaryCollectedQuotes => ({
  cgPrice: null, cgObservedAt: null, cgObservedAtMode: null,
  binancePrice: null, binanceObservedAt: null,
  krakenPrice: null, krakenObservedAt: null,
  bitstampPrice: null, bitstampObservedAt: null,
  coinbasePrice: null, coinbaseObservedAt: null,
  curvePrice: null, curveObservedAt: null,
  curveOraclePrice: null, curveOracleObservedAt: null,
  ...overrides,
});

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
) => buildPrimarySourceCandidates(asset, makeCollected(patch), opts);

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
    [["sui:0x" + "2".repeat(64)], true], [["sui:0x2"], false],
    [[`tron:${otherPool}`], true],
    [["ethereum:0x" + "ab".repeat(32)], true], [["ethereum:0x" + "0".repeat(64)], false],
    [["ethereum:0x" + "AB".repeat(32)], false],
  ] as const)(
    "checks DEX aggregate pool provenance alongside Curve when supplied (%j)", (pricePoolKeys, independent) => {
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
    const lane = { ...protocol("curve"), pricePoolKeys: [directPoolKey] };
    const result = collect({ ...directCurve, protocolSources: [lane] }, clock);
    expect(result.sources).toMatchObject([
      { source: "curve-onchain" }, { source: "curve-dex", nonVotingReason: "unproven-pool-independence" },
    ]);
    expect(result.dexCandidateTelemetry).toMatchObject([excluded("unproven_pool_independence", "curve-dex")]);
  });

  it.each([
    [BASE_TS, "venue-mirror", undefined],
    [undefined, undefined, "undated-trade"],
  ] as const)("does not double count Kraken and its AUDX mirror at %s", (krakenMarketObservedAt, mirror, trade) => {
    const { sources } = collect({ ...cg, krakenPrice: 1, krakenQuoteBasis: "last-trade", krakenMarketObservedAt },
      clock, { id: "audx-aussie-dollar-token", symbol: "AUDX" });
    expect(sources.map(s => [s.source, s.nonVotingReason])).toEqual([["coingecko", mirror], ["kraken", trade]]);
  });

  it("admits only fresh typed native HBD quotes and does not create a DEX confidence profile", () => {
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
      "withholds the aggregate when the only protocol lacks hard corroboration",
      { cgPrice: 1, cgObservedAt: BASE_TS, protocolSources: [balancer], dexAggregateQuote: aggregate(1, 3, 500_000) },
      30, ["coingecko"], true, [{ ...excluded("lacked_corroboration"), stablecoinId: DUSD.id }],
    ],
    [
      "rejects a lone DEX protocol", { protocolSources: [balancer] },
      30, [], true, [excluded("lacked_corroboration")],
    ],
    [
      "reports unmapped and below-threshold protocols",
      { protocolSources: [protocol("unknown-protocol"), protocol("balancer", 1, 49_999)] },
      30, [], false, [excluded("missing_registry_mapping", "unknown-protocol-dex"),
        { ...excluded("below_tvl_threshold"), thresholdTvlUsd: 50_000 }],
    ],
    [
      "reports invalid prices on fresh mapped protocols", { protocolSources: [protocol("balancer", Number.NaN)] },
      30, [], false, [{ ...excluded("invalid_price"), price: null }],
    ],
    [
      "rejects stale DEX lanes beside a live exchange",
      { binancePrice: 1, binanceObservedAt: BASE_TS, protocolSources: [{ ...balancer, updatedAt: BASE_TS - 4_600 }] },
      0, ["binance"], false, [excluded("stale_source_age")],
    ],
    [
      "rejects future CEX, aggregator and DEX clocks",
      { ...cg, cgObservedAt: future, coinbasePrice: 1, coinbaseObservedAt: future, protocolSources: [{ ...balancer, updatedAt: future }] },
      0, [], false, [excluded("future_source_timestamp")],
    ],
  ])("%s", (_label, patch, elapsed, expectedSources, promoted, telemetry) => {
    const res = collect(patch, { nowSec: BASE_TS + elapsed });
    expect(res.hasPromotedDexProtocolSource).toBe(promoted);
    expect(res.sources.some((s) => s.source.endsWith("-dex"))).toBe(false);
    expect(res.sources.map((s) => s.source)).toEqual(expectedSources);
    expect(res.dexCandidateTelemetry).toMatchObject(telemetry);
    expect(res.priceSourceConfidenceProfile).toBeNull();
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
    expect(res.sources.map((s) => s.source)).toEqual(["binance", sourceKey]);
    expect(res.dexCandidateTelemetry).toMatchObject([{ stablecoinId: asset.id, sourceKey, status: "accepted" }]);
    expect(res.priceSourceConfidenceProfile).toEqual({ activeDexLanes: 1, freshestDexLaneAgeSec: 30, aggregateLaneOnly: false });
  });

  it("accepts multiple promoted DEX protocols and withholds the aggregate", () => {
    const { sources, dexCandidateTelemetry, priceSourceConfidenceProfile } = collect({
      protocolSources: [protocol("balancer", 1.0001), protocol("uniswap-v3", 1.0002, 1_500_000, BASE_TS, "base")],
      dexAggregateQuote: aggregate(1.00015, 7, 2_000_000),
    }, undefined, USDC);
    expect(sources.map((s) => s.source)).toEqual(["balancer-dex", "uniswap-v3-dex"]);
    expect(dexCandidateTelemetry).toMatchObject([{ sourceKey: "balancer-dex", status: "accepted" }, { sourceKey: "uniswap-v3-dex", status: "accepted" }]);
    expect(priceSourceConfidenceProfile).toEqual({ activeDexLanes: 2, freshestDexLaneAgeSec: 30, aggregateLaneOnly: false });
  });

  it("admits only the promoted DEX lane corroborated by a hard source", () => {
    const { sources, dexCandidateTelemetry } = collect({
      binancePrice: 1, binanceObservedAt: BASE_TS,
      protocolSources: [protocol("curve", 1.0001, 2_000_000), protocol("balancer", 0.9, 2_000_000), protocol("uniswap-v3", 1.1, 2_000_000, BASE_TS, "base")],
    }, undefined, USDC);
    expect(sources.map((s) => s.source)).toEqual(["binance", "curve-dex"]);
    expect(dexCandidateTelemetry).toMatchObject([
      { sourceKey: "curve-dex", status: "accepted" },
      excluded("lacked_corroboration"),
      excluded("lacked_corroboration", "uniswap-v3-dex"),
    ]);
  });

  it("profiles aggregate-only DEX promotion without counting it as an active protocol lane", () => {
    const { sources, priceSourceConfidenceProfile } = collect({ dexAggregateQuote: aggregate(1.0, 3, 250_000) }, { nowSec: BASE_TS + 100 });
    expect(sources.map((s) => s.source)).toEqual(["dex-promoted"]);
    expect(sources[0]?.observedAt).toBe(BASE_TS);
    expect(priceSourceConfidenceProfile).toEqual({ activeDexLanes: 0, freshestDexLaneAgeSec: 100, aggregateLaneOnly: true });
  });

  it.each([null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, BASE_TS + 1, BASE_TS - 21_600])(
    "cannot renew aggregate clock %s through fresh publication", (aggregateObservedAt) => {
      expect(collect({ dexAggregateQuote: { ...aggregate(1, 3, 2_000_000), aggregateObservedAt } }, clock, { id: "test", symbol: "TEST" }).sources).toEqual([]);
    },
  );

  it("preserves Binance overlap suppression even without an accepted protocol DEX lane", () => {
    const { sources, hasPromotedDexProtocolSource, priceSourceConfidenceProfile } = collect({
      binancePrice: 0.9995, binanceObservedAt: BASE_TS,
      protocolSources: [protocol("binance", 0.9995, 8_000_000, BASE_TS, "cex")],
      dexAggregateQuote: aggregate(0.9995, 2, 8_000_000),
    }, { nowSec: BASE_TS + 100 }, { id: "bfusd-binance", symbol: "BFUSD" });
    expect(sources.map((s) => s.source)).toEqual(["binance"]);
    expect(hasPromotedDexProtocolSource).toBe(false);
    expect(priceSourceConfidenceProfile).toBeNull();
  });

  it("admits fresh reserve NAV telemetry as a hard protocol source", () => {
    const { sources } = collect({
      navQuote: { source: "chainlink-nav", price: 1.1248, observedAt: BASE_TS, observedAtMode: "upstream" },
    }, { nowSec: BASE_TS + 100 }, { id: "usyc-hashnote", symbol: "USYC" });
    expect(sources).toMatchObject([{ source: "chainlink-nav", price: 1.1248, observedAt: BASE_TS, observedAtMode: "upstream", weight: 3 }]);
  });

  it.each([
    ["bitstamp", { bitstampPrice: 0.9999, bitstampObservedAt: 1_776_439_395 }, 1_776_439_400, 1_776_439_395],
    ["coinbase", { coinbasePrice: 0.9998, coinbaseObservedAt: 1_776_439_504 }, 1_776_439_510, 1_776_439_504],
  ] as const)('stamps %s source with observedAtMode="upstream" when upstream observed-at is supplied', (source, patch, nowSec, expectedTs) => {
    const entry = collect(patch, { nowSec }, USDT).sources.find((s) => s.source === source);
    expect(entry).toBeDefined();
    expect(entry?.observedAt).toBe(expectedTs);
    expect(entry?.observedAtMode).toBe("upstream");
  });

  it("rejects DefiLlama list prices without observed-at metadata", () => {
    const { sources } = collect({ dlListQuote: { price: 1.0001, observedAt: null, observedAtMode: "unknown" } }, { nowSec: 1_776_439_510 }, USDT);
    expect(sources.some((s) => s.source === "defillama-list")).toBe(false);
  });

  it("rejects stale Bitstamp and Coinbase upstream observations before hard-market admission", () => {
    const { sources } = collect({
      bitstampPrice: 0.9999, bitstampObservedAt: 1_776_438_000,
      coinbasePrice: 0.9998, coinbaseObservedAt: 1_776_438_050,
    }, { nowSec: 1_776_439_000 }, USDT);
    expect(sources.some((s) => s.source === "bitstamp")).toBe(false);
    expect(sources.some((s) => s.source === "coinbase")).toBe(false);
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

    it("keeps a lane past the strictest co-leg window out and records its budget and age", () => {
      const { sources, hasPromotedDexProtocolSource, coLegHeldDexSources, dexCandidateTelemetry, priceSourceConfidenceProfile } =
        buildPmusd(2_071, 0.534161, () => true);
      expect(sources.map((s) => s.source)).toEqual(["coingecko", "curve-onchain"]);
      expect(hasPromotedDexProtocolSource).toBe(true);
      expect(coLegHeldDexSources).toEqual(["curve-dex"]);
      expect(dexCandidateTelemetry).toMatchObject([{ ...excluded("outside_co_leg_budget", "curve-dex"), coLegBudgetSec: 120, ageSec: 2_071 }]);
      expect(priceSourceConfidenceProfile).toBeNull();
    });

    it("admits a lane exactly at the co-leg budget and holds one a second past it", () => {
      const legs = [{ source: "coingecko" }];
      expect(getDexCoLegBudgetSec(legs)).toBe(720);
      expect(isDexLegWithinCoLegBudget(nowSec - 720, legs, nowSec)).toBe(true);
      expect(isDexLegWithinCoLegBudget(nowSec - 721, legs, nowSec)).toBe(false);
      expect(buildPmusd(120, 0.534161, () => true).sources.map((s) => s.source)).toEqual(["coingecko", "curve-onchain", "curve-dex"]);
      const held = buildPmusd(121, 0.534161, () => true);
      expect(held.sources.map((s) => s.source)).toEqual(["coingecko", "curve-onchain"]);
      expect(held.dexCandidateTelemetry).toMatchObject([{ reason: "outside_co_leg_budget", coLegBudgetSec: 120, ageSec: 121 }]);
    });

    it("lets a lane inside the primary budget rejoin when the fresh legs cannot agree", () => {
      const admitted = buildPmusd(1_800, null, () => false);
      expect(admitted.sources.map((s) => s.source)).toEqual(["curve-onchain", "curve-dex"]);
      expect(admitted.sources.find((s) => s.source === "curve-dex")?.observedAt).toBe(nowSec - 1_800);
      expect(admitted.coLegHeldDexSources).toEqual([]);
      expect(admitted.dexCandidateTelemetry).toMatchObject([{ sourceKey: "curve-dex", status: "accepted" }]);
      const tooOld = buildPmusd(1_801, null, () => false);
      expect(tooOld.sources.map((s) => s.source)).toEqual(["curve-onchain"]);
      expect(tooOld.dexCandidateTelemetry).toMatchObject([{ reason: "outside_co_leg_budget", ageSec: 1_801 }]);
    });

    it("never lets an older lane rejoin without a consensus authority or a hard leg to agree with", () => {
      expect(buildPmusd(1_500, null).sources.map((s) => s.source)).toEqual(["curve-onchain"]);
      const softOnly = collect({ cgPrice: 0.53416, cgObservedAt: nowSec - 20, cgObservedAtMode: "upstream", protocolSources: [curveLane(1_500)] },
        { nowSec, freshLegsAgree: () => false }, pmusd);
      expect(softOnly.sources.map((s) => s.source)).toEqual(["coingecko"]);
    });

    it("does not let a lane outside the budget corroborate one inside it", () => {
      const { sources, dexCandidateTelemetry } = collect({
        ...cg,
        protocolSources: [protocol("balancer", 1.0001, 500_000, BASE_TS - 60), protocol("uniswap-v3", 1.0002, 500_000, BASE_TS - 1_000, "base")],
      }, { nowSec: BASE_TS, freshLegsAgree: () => false });
      expect(sources.map((s) => s.source)).toEqual(["coingecko"]);
      expect(dexCandidateTelemetry).toMatchObject([
        excluded("lacked_corroboration"),
        { ...excluded("outside_co_leg_budget", "uniswap-v3-dex"), coLegBudgetSec: 720, ageSec: 1_000 },
      ]);
    });
  });

  it("keeps protocol lanes that are the only legs on their own freshness window", () => {
    const { sources } = collect({
      protocolSources: [protocol("balancer", 1.0001, 500_000, BASE_TS - 2_000), protocol("uniswap-v3", 1.0002, 1_500_000, BASE_TS - 2_000, "base")],
    }, clock, USDC);
    expect(sources.map((s) => s.source)).toEqual(["balancer-dex", "uniswap-v3-dex"]);
  });

  it("records missing and invalid DEX observation timestamps as explicit exclusions", () => {
    for (const [updatedAt, reason] of [[null, "missing_observed_at"], [-1, "invalid_observed_at"]] as const) {
      const res = collect({ protocolSources: [{ ...balancer, updatedAt: updatedAt as number }] });
      expect(res.sources).toEqual([]);
      expect(res.dexCandidateTelemetry).toMatchObject([excluded(reason)]);
    }
  });

  it("normalizes mixed-case symbols in directUsdVenueKeys and primary source lineage", () => {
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
