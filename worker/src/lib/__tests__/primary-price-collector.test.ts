import { describe, it, expect } from "vitest";
import { directUsdVenueKeys } from "../../cron/dex-liquidity/price-lineage";
import { buildPrimarySourceCandidates, type PrimaryCollectedQuotes } from "../primary-price-collector";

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
const BASE_TS = 1_700_000_000;
const protocol = (protocol: string, price: number, tvl: number, updatedAt = BASE_TS, chain = "ethereum") => ({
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
  it.each([
    [undefined, true], [[], false], [[directPoolKey], false], [["ethereum:unknown-pool"], false],
    [["eth:0x0000000000000000000000000000000000000002"], false],
    [["solana:fake-pool"], false], [[`solana:${"Z".repeat(44)}`], false],
    [["ethereum:0x0000000000000000000000000000000000000002"], true],
    [["solana:11111111111111111111111111111112"], true],
    [["sui:0x" + "2".repeat(64)], true], [["sui:0x2"], false],
    [["tron:0x0000000000000000000000000000000000000002"], true],
    [["ethereum:0x" + "ab".repeat(32)], true], [["ethereum:0x" + "0".repeat(64)], false],
    [["ethereum:0x" + "AB".repeat(32)], false],
  ] as const)(
    "checks DEX aggregate pool provenance alongside Curve when supplied (%j)", (pricePoolKeys, independent) => {
      const { sources } = collect({
        curvePrice: 1, curveObservedAt: BASE_TS, curvePricePoolKeys: [directPoolKey],
        dexAggregateQuote: { ...aggregate(1, 2, 2_000_000), pricePoolKeys },
      }, { nowSec: BASE_TS }, { id: "gusd-gemini", symbol: "GUSD" });
      const dex = sources.find(({ source }) => source === "dex-promoted");
      expect(dex?.price).toBe(1);
      expect(dex?.nonVotingReason).toBe(independent ? undefined : "unproven-pool-independence");
    },
  );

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

  it.each([
    [
      "withholds the aggregate DEX promotion when the only protocol candidate lacks hard corroboration",
      { cgPrice: 1.0, cgObservedAt: BASE_TS, protocolSources: [protocol("balancer", 1.0, 500_000)], dexAggregateQuote: aggregate(1.0, 3, 500_000) },
      BASE_TS + 30, ["coingecko"], true,
      [{ stablecoinId: "dusd-test", sourceKey: "balancer-dex", status: "excluded", reason: "lacked_corroboration" }],
    ],
    [
      "rejects a lone promoted DEX protocol when no validated source can corroborate it",
      { protocolSources: [protocol("balancer", 1.0, 500_000)] },
      BASE_TS + 30, [], undefined,
      [{ sourceKey: "balancer-dex", status: "excluded", reason: "lacked_corroboration" }],
    ],
    [
      "records explicit exclusion reasons for unmapped and below-threshold DEX protocol candidates",
      { protocolSources: [protocol("unknown-protocol", 1.0, 500_000), protocol("balancer", 1.0, 49_999)] },
      BASE_TS + 30, [], undefined,
      [
        { sourceKey: "unknown-protocol-dex", status: "excluded", reason: "missing_registry_mapping" },
        { sourceKey: "balancer-dex", status: "excluded", reason: "below_tvl_threshold", thresholdTvlUsd: 50_000 },
      ],
    ],
    [
      "records invalid-price telemetry for mapped fresh DEX protocol candidates",
      { protocolSources: [protocol("balancer", Number.NaN, 500_000)] },
      BASE_TS + 30, [], undefined,
      [{ sourceKey: "balancer-dex", price: null, status: "excluded", reason: "invalid_price" }],
    ],
    [
      "rejects stale per-protocol DEX lanes even when other live sources exist",
      { binancePrice: 1.0, binanceObservedAt: BASE_TS, protocolSources: [protocol("balancer", 1.0, 500_000, 1_699_995_400)] },
      BASE_TS, ["binance"], undefined,
      [{ sourceKey: "balancer-dex", status: "excluded", reason: "stale_source_age" }],
    ],
    [
      "rejects future-skewed CEX, aggregator, and DEX observations",
      { cgPrice: 1.0, cgObservedAt: 1_700_001_000, cgObservedAtMode: "upstream" as const, coinbasePrice: 1.0, coinbaseObservedAt: 1_700_001_000, protocolSources: [protocol("balancer", 1.0, 500_000, 1_700_001_000)] },
      BASE_TS, [], undefined,
      [{ sourceKey: "balancer-dex", status: "excluded", reason: "future_source_timestamp" }],
    ],
  ])("%s", (_label, patch, nowSec, expectedSources, expectedPromoted, expectedTelemetry) => {
    const res = collect(patch, { nowSec });
    if (expectedPromoted !== undefined) expect(res.hasPromotedDexProtocolSource).toBe(expectedPromoted);
    expect(res.sources.some((s) => s.source.endsWith("-dex"))).toBe(false);
    expect(res.sources.map((s) => s.source)).toEqual(expectedSources);
    expect(res.dexCandidateTelemetry).toMatchObject(expectedTelemetry);
    expect(res.priceSourceConfidenceProfile).toBeNull();
  });

  it.each([
    [
      "accepts a single promoted DEX protocol when a hard CEX source agrees and withholds the aggregate",
      DUSD, protocol("balancer", 1.0, 500_000), aggregate(1.0, 4, 900_000), "balancer-dex", true,
    ],
    [
      "promotes an Aero protocol lane as aero-dex when a hard CEX source agrees",
      DUSD, protocol("aero", 1.0, 500_000, BASE_TS, "base"), undefined, "aero-dex", false,
    ],
    [
      "admits mapped Uniswap DEX protocol lanes and withholds the aggregate",
      { id: "susde-ethena", symbol: "sUSDe" }, protocol("uniswap-v4", 1.0001, 55_000_000), aggregate(1.0001, 6, 55_000_000), "uniswap-v4-dex", true,
    ],
  ])("%s", (_label, asset, proto, agg, expectedKey, checkProfile) => {
    const res = collect({ binancePrice: 1.0, binanceObservedAt: BASE_TS, protocolSources: [proto], ...(agg ? { dexAggregateQuote: agg } : {}) }, { nowSec: BASE_TS + 30 }, asset);
    expect(res.hasPromotedDexProtocolSource).toBe(true);
    expect(res.sources.map((s) => s.source)).toEqual(["binance", expectedKey]);
    expect(res.dexCandidateTelemetry).toMatchObject([{ stablecoinId: asset.id, sourceKey: expectedKey, status: "accepted" }]);
    if (checkProfile) {
      expect(res.priceSourceConfidenceProfile).toEqual({ activeDexLanes: 1, freshestDexLaneAgeSec: 30, aggregateLaneOnly: false });
    }
  });

  it("accepts multiple promoted DEX protocols and withholds the aggregate", () => {
    const { sources, dexCandidateTelemetry, priceSourceConfidenceProfile } = collect({
      protocolSources: [protocol("balancer", 1.0001, 500_000), protocol("uniswap-v3", 1.0002, 1_500_000, BASE_TS, "base")],
      dexAggregateQuote: aggregate(1.00015, 7, 2_000_000),
    }, { nowSec: BASE_TS + 30 }, { id: "usdc-circle", symbol: "USDC" });
    expect(sources.map((s) => s.source)).toEqual(["balancer-dex", "uniswap-v3-dex"]);
    expect(dexCandidateTelemetry).toMatchObject([{ sourceKey: "balancer-dex", status: "accepted" }, { sourceKey: "uniswap-v3-dex", status: "accepted" }]);
    expect(priceSourceConfidenceProfile).toEqual({ activeDexLanes: 2, freshestDexLaneAgeSec: 30, aggregateLaneOnly: false });
  });

  it("admits only the promoted DEX lane corroborated by a hard source", () => {
    const { sources, dexCandidateTelemetry } = collect({
      binancePrice: 1, binanceObservedAt: BASE_TS,
      protocolSources: [protocol("curve", 1.0001, 2_000_000), protocol("balancer", 0.9, 2_000_000), protocol("uniswap-v3", 1.1, 2_000_000, BASE_TS, "base")],
    }, { nowSec: BASE_TS + 30 }, { id: "usdc-circle", symbol: "USDC" });
    expect(sources.map((s) => s.source)).toEqual(["binance", "curve-dex"]);
    expect(dexCandidateTelemetry).toMatchObject([
      { sourceKey: "curve-dex", status: "accepted" },
      { sourceKey: "balancer-dex", status: "excluded", reason: "lacked_corroboration" },
      { sourceKey: "uniswap-v3-dex", status: "excluded", reason: "lacked_corroboration" },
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
      expect(collect({ dexAggregateQuote: { ...aggregate(1, 3, 2_000_000), aggregateObservedAt } }, { nowSec: BASE_TS }, { id: "test", symbol: "TEST" }).sources).toEqual([]);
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
      protocol: "curve", price: 0.53416, tvl: 7_684_693, updatedAt: nowSec - ageSec, chain: "ethereum",
      pricePoolKeys: ["ethereum:0x0000000000000000000000000000000000000001"],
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
      expect(dexCandidateTelemetry).toMatchObject([{ sourceKey: "curve-dex", status: "excluded", reason: "outside_co_leg_budget", coLegBudgetSec: 120, ageSec: 2_071 }]);
      expect(priceSourceConfidenceProfile).toBeNull();
    });

    it("admits a lane exactly at the co-leg budget and holds one a second past it", () => {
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
        cgPrice: 1.0, cgObservedAt: BASE_TS, cgObservedAtMode: "upstream",
        protocolSources: [protocol("balancer", 1.0001, 500_000, BASE_TS - 60), protocol("uniswap-v3", 1.0002, 500_000, BASE_TS - 1_000, "base")],
      }, { nowSec: BASE_TS, freshLegsAgree: () => false });
      expect(sources.map((s) => s.source)).toEqual(["coingecko"]);
      expect(dexCandidateTelemetry).toMatchObject([
        { sourceKey: "balancer-dex", status: "excluded", reason: "lacked_corroboration" },
        { sourceKey: "uniswap-v3-dex", status: "excluded", reason: "outside_co_leg_budget", coLegBudgetSec: 720, ageSec: 1_000 },
      ]);
    });
  });

  it("keeps protocol lanes that are the only legs on their own freshness window", () => {
    const { sources } = collect({
      protocolSources: [protocol("balancer", 1.0001, 500_000, BASE_TS - 2_000), protocol("uniswap-v3", 1.0002, 1_500_000, BASE_TS - 2_000, "base")],
    }, { nowSec: BASE_TS }, { id: "usdc-circle", symbol: "USDC" });
    expect(sources.map((s) => s.source)).toEqual(["balancer-dex", "uniswap-v3-dex"]);
  });

  it("records missing and invalid DEX observation timestamps as explicit exclusions", () => {
    for (const [updatedAt, reason] of [[null, "missing_observed_at"], [-1, "invalid_observed_at"]] as const) {
      const res = collect({ protocolSources: [protocol("balancer", 1.0, 500_000, updatedAt as number)] });
      expect(res.sources).toEqual([]);
      expect(res.dexCandidateTelemetry).toMatchObject([{ sourceKey: "balancer-dex", status: "excluded", reason }]);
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
