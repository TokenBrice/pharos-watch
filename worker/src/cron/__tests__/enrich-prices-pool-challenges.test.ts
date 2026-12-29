import { afterEach, describe, expect, it, vi } from "vitest";
import { DEX_PROTOCOL_SOURCE_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import {
  cleanupEnrichMissingPricesTest,
  installPrimaryPriceRoutes,
  makePoolChallengeInputs,
  makePrimaryPriceResults,
  makePriceConsensusResult as consensusResult,
  makePriceValidationStats,
  makePrimaryPricingDb,
} from "./enrich-prices.test-support";
import { fetchPrimaryPrices } from "../sync-stablecoins/enrich-prices";
import {
  applyListAggregatorDowngrade,
  applyPoolChallenge,
  applyPrimaryPostConsensusHardening,
} from "../sync-stablecoins/enrich-prices-primary-hardening";
import type { PriceValidationContext, PriceValidationReferences } from "../../lib/price-validation";
import { makePeggedAsset } from "../sync-stablecoins/__tests__/_fixtures";

import { selectDexPriceChallengerRowsFromPools } from "../dex-liquidity/challenger-publish";
import type { PoolEntry } from "../dex-liquidity/types";
import type { PrimaryPriceResult } from "../sync-stablecoins/enrich-prices-shared";

function ethereumPool(price: number, tvlUsd: number, protocol: string, observedAt?: number) {
  return { price, tvlUsd, protocol, chain: "ethereum", ...(observedAt === undefined ? {} : { observedAt }) };
}


function challenge(input: Parameters<typeof makePoolChallengeInputs>[0]) {
  const { results, pools, pegTypes, stats } = makePoolChallengeInputs(input);
  const downgrades = applyPoolChallenge(results, pools, pegTypes, stats);
  return { results, pools, pegTypes, stats, downgrades };
}

function expectPoolFallback(result: PrimaryPriceResult, price: number, digits: number, observedAt: number) {
  expect(result.confidence).toBe("low");
  expect(result.source).toBe("pool-tvl-weighted");
  expect(result.price).toBeCloseTo(price, digits);
  expect(result.allPrices).toEqual({ "pool-tvl-weighted": result.price });
  expect(result.observedAt).toBe(observedAt);
}

describe("pool challenge — soft-only high confidence downgrade", () => {
  afterEach(() => {
    cleanupEnrichMissingPricesTest();
    vi.restoreAllMocks();
  });

  function makePoolChallengeDb(
    pools: Array<{ protocol: string; chain: string; price: number; tvl: number }>, snapshotAt: number, observedAt = snapshotAt,
  ) {
    return makePrimaryPricingDb([{
      match: "FROM dex_price_challenger_heads_v2",
      rows: pools.map(({ protocol, chain, price, tvl }) => ({
        stablecoin_id: id, snapshot_at: snapshotAt, published_at: snapshotAt, has_rows: 1, source_coverage_complete: 1,
        pool_id: protocol, protocol, chain, source_family: protocol, price_usd: price, tvl_usd: tvl, price_observed_at: observedAt,
      })),
    }]);
  }

  const id = "dola-inverse-finance";
  async function fetchPoolChallenge(
    sources: Array<{ protocol: string; chain: string; price: number; tvl: number }>,
  ) {
    const assets = [makePeggedAsset({ id, name: "Dola", symbol: "DOLA", geckoId: "dola-usd" })];
    const observedAt = Math.floor(Date.now() / 1000) - 60;
    installPrimaryPriceRoutes({ coingecko: { body: { "dola-usd": { usd: 0.995, last_updated_at: observedAt } } } });
    const db = makePoolChallengeDb(sources, observedAt);
    const dlListPrices = new Map([
      [id, { price: 0.994, observedAt, observedAtMode: "upstream" as const }],
    ]);
    return fetchPrimaryPrices(assets, db, undefined, undefined, undefined, undefined, dlListPrices);
  }

  it("replaces price when ≥2 protocols diverge from soft consensus", async () => {
    // CG = $0.995, DL-list = $0.994 → agree within 50bps → high confidence
    // Two protocols (curve and balancer) show diverging prices → replace with TVL-weighted mean
    const { results, stats } = await fetchPoolChallenge([
      { protocol: "uniswap-v3", chain: "ethereum", price: 1.0, tvl: 1_480_000 },
      { protocol: "curve", chain: "ethereum", price: 0.8, tvl: 849_000 },
      { protocol: "balancer", chain: "ethereum", price: 0.82, tvl: 967_000 },
    ]);

    expect(results.size).toBe(1);
    const result = results.get(id)!;
    expect(result.confidence).toBe("low");
    expect(stats.low).toBe(1);
    expect(stats.high).toBe(0);

    // ≥2 protocols (curve + balancer) diverge → price replaced with the
    // protocol-aware weighted median of corroborating divergent groups.
    expect(result.source).toBe("pool-tvl-weighted");
    expect(result.price).toBeCloseTo(0.82, 6);
  });

  it("downgrades but preserves price when only single protocol diverges", async () => {
    // CG = $0.995, DL-list = $0.994 → agree within 50bps → high confidence
    // Only one protocol (curve) diverges → downgrade confidence but keep consensus price
    const { results } = await fetchPoolChallenge([
      { protocol: "uniswap-v3", chain: "ethereum", price: 1.0, tvl: 1_480_000 },
      { protocol: "curve", chain: "ethereum", price: 0.8, tvl: 849_000 },
    ]);

    expect(results.size).toBe(1);
    const result = results.get(id)!;
    expect(result.confidence).toBe("low");
    // Single protocol diverges → price preserved (not replaced)
    expect(result.source).not.toBe("pool-tvl-weighted");
  });

  it("does NOT downgrade via pool challenge when pool divergence is <500bps", async () => {
    const { results } = await fetchPoolChallenge([
      { protocol: "curve", chain: "ethereum", price: 0.97, tvl: 500_000 },
    ]);

    expect(results.size).toBe(1);
    // Pool challenge doesn't fire (<500bps), but CG+DL-only downgrade applies
    expect(results.get(id)!.confidence).toBe("single-source");
    expect(results.get(id)!.source).not.toBe("pool-tvl-weighted");
  });

  it.each([[0, 0.92], [1, 1]])("checks the DOLA pool observation deadline (%ss past)", async (offset, expected) => {
    const nowSec = 1_700_000_000;
    const sources = ["curve", "balancer"].map((protocol) => ({ protocol, chain: "ethereum", price: 0.92, tvl: 1e6 }));
    const db = makePoolChallengeDb(sources, nowSec - 60, nowSec - DEX_PROTOCOL_SOURCE_FRESHNESS_SEC - offset);
    const { results, stats } = makePoolChallengeInputs({
      assetId: id, result: consensusResult({ observedAt: nowSec - 30 }),
    });
    await applyPrimaryPostConsensusHardening({ db, candidates: [makePeggedAsset({ id })], results, stats, nowSec });
    expect(results.get(id)).toMatchObject(expected === 1
      ? { price: 1, confidence: "single-source", observedAt: nowSec - 30 }
      : { price: expected, source: "pool-tvl-weighted" });
  });
});

function challengeApxusd({
  result, pools, stats,
}: Omit<Parameters<typeof makePoolChallengeInputs>[0], "assetId" | "pegType">) {
  const { results, pools: poolMap, pegTypes, stats: validationStats } = makePoolChallengeInputs({
    assetId: "apxusd-apyx",
    result: consensusResult({ selectedSource: "coingecko", priceEstimator: "cluster_median", ...result }),
    pools,
    stats,
  });
  const downgrades = applyPoolChallenge(results, poolMap, pegTypes, validationStats);
  return { downgrades, result: results.get("apxusd-apyx")! };
}

function challengeCoingeckoQuote({ assetId, pegType, price, rate, pools: observations, stats: statOverrides, context }: {
  assetId: string; pegType: string; price: number; rate: number;
  context: Pick<PriceValidationContext, "pegCurrency" | "pegClass" | "commodityOunces">;
} & Pick<Parameters<typeof makePoolChallengeInputs>[0], "pools" | "stats">) {
  const { results, pools, pegTypes, stats } = makePoolChallengeInputs({
    assetId, pegType, pools: observations,
    result: {
      price, source: "coingecko", selectedSource: "coingecko", confidence: "single-source",
      cgPrice: price, candidateSources: ["coingecko"], agreeSources: ["coingecko"],
    },
    stats: { high: 0, singleSource: 1, ...statOverrides },
  });
  const references: PriceValidationReferences = {
    rates: { [pegType]: rate }, type: "fresh", updatedAt: Math.floor(Date.now() / 1000),
  };
  const downgrades = applyPoolChallenge(results, pools, pegTypes, stats, references, undefined, new Map([
    [assetId, { stablecoinId: assetId, pegType, navToken: false, tracked: true, ...context }],
  ]));
  return { downgrades, stats, result: results.get(assetId)! };
}

describe("applyPoolChallenge", () => {
  it("counts two pool protocols only when their known USD conversions are disjoint", () => {
    const firstPool = "base:0x0000000000000000000000000000000000000001";
    const secondPool = "base:0x0000000000000000000000000000000000000002";
    const first = { price: 0.92, tvlUsd: 1_000_000, protocol: "aerodrome", chain: "base" };
    const second = { ...first, protocol: "aero" };
    const withLineage = (pool: typeof first, poolKey: string, venue: string) => ({
      ...pool, pricePoolKeys: [poolKey], upstreamKeys: [poolKey, venue],
    });
    const bitstamp = withLineage(first, firstPool, "venue:bitstamp");
    for (const { offered, expected } of [
      { offered: [bitstamp], expected: 1 },
      { offered: [bitstamp, withLineage(second, secondPool, "venue:bitstamp")], expected: 1 },
      { offered: [bitstamp, { ...second, pricePoolKeys: [], upstreamKeys: [] }], expected: 1 },
      { offered: [bitstamp, second], expected: 0.92 },
      { offered: [bitstamp, withLineage(second, secondPool, "venue:kraken")], expected: 0.92 },
      { offered: [first, second], expected: 0.92 },
    ]) {
      const { results, pegTypes, stats } = makePoolChallengeInputs({
        assetId: "dola-inverse-finance", result: consensusResult(),
      });
      applyPoolChallenge(results, new Map([["dola-inverse-finance", offered]]), pegTypes, stats);
      expect(results.get("dola-inverse-finance")?.price).toBe(expected);
    }
  });

  it("uses the selected primary receipt to exclude a pool, independent of configured routes", () => {
    const coin = "usg-tangent";
    const offered = ["bitstamp", "kraken"].map((venue, index) => {
      const poolKey = `ethereum:0x${String(index + 1).repeat(40)}`;
      return {
        price: 0.92, tvlUsd: 1_000_000, protocol: ["uniswap-v3", "balancer"][index]!, chain: "ethereum",
        pricePoolKeys: [poolKey], upstreamKeys: [poolKey, `venue:${venue}`],
      };
    });
    for (const result of [
      consensusResult(),
      consensusResult({ upstreamKeys: offered[0]!.upstreamKeys, pricePoolKeys: offered[0]!.pricePoolKeys }),
    ]) {
      const { results, pegTypes, stats } = makePoolChallengeInputs({ assetId: coin, result });
      const expected = result.upstreamKeys ? 1 : 0.92;
      applyPoolChallenge(results, new Map([[coin, offered]]), pegTypes, stats);
      expect(results.get(coin)?.price).toBe(expected);
    }
  });

  it("uses bounded price evidence rather than unrelated retained TVL for conflicting protocol medians", () => {
    const pool = (poolId: string, project: string, price: number, tvlUsd: number, priceEvidenceTvlUsd?: number): PoolEntry => ({
      poolId, project, price, tvlUsd, priceEvidenceTvlUsd,
      priceSource: priceEvidenceTvlUsd == null ? undefined : "cg_onchain",
      chain: "Ethereum", symbol: "TEST-USDC", source: "dl", poolType: "generic",
      volumeUsd1d: 10_000, volumeUsd7d: 70_000,
    });
    const rows = selectDexPriceChallengerRowsFromPools("dusd-test", [
      pool("curve-low", "curve", 0.8, 1_000_000),
      pool("curve-high", "curve", 1, 100_000_000, 300_000),
      pool("balancer", "balancer", 0.8, 1_000_000),
    ], 100_000);
    const { results } = challenge({
      assetId: "dusd-test",
      result: consensusResult(),
      pools: rows.map((row) => ({
        price: row.priceUsd, tvlUsd: row.tvlUsd, protocol: row.protocol, chain: row.chain,
      })),
    });
    expect(results.get("dusd-test")).toMatchObject({ source: "pool-tvl-weighted", price: 0.8, confidence: "low" });
    expect(rows.find((row) => row.poolId === "curve-high")).toMatchObject({ sourceFamily: "cg_onchain", tvlUsd: 300_000 });
  });

  it("replaces a bad soft price when a dominant and minority DEX protocol agree", () => {
    const makePool = (poolId: string, project: string, tvlUsd: number, price: number): PoolEntry => ({
      poolId,
      project,
      chain: "MegaETH",
      tvlUsd,
      symbol: "USDm-pair",
      volumeUsd1d: 10_000,
      volumeUsd7d: 70_000,
      poolType: "generic",
      source: "gecko_terminal",
      price,
    });
    const selectedRows = selectDexPriceChallengerRowsFromPools(
      "usdm-mega",
      [
        makePool("megaeth:kumbaya-btc", "kumbaya", 2_737_890, 0.99911),
        makePool("megaeth:kumbaya-mega", "kumbaya", 665_442, 1.00165),
        makePool("megaeth:kumbaya-stcusd", "kumbaya", 431_793, 1.00091),
        makePool("megaeth:kumbaya-usdt0", "kumbaya", 194_442, 1.0013),
        makePool("megaeth:prism-usdt0", "prism-megaeth", 173_064, 1.0013),
      ],
      100_000,
    );
    const { results, pools, pegTypes, stats } = makePoolChallengeInputs({
      assetId: "usdm-mega",
      result: {
          price: 0.94012,
          source: "coingecko",
          selectedSource: "coingecko",
          priceEstimator: "selected_source",
          confidence: "low",
          dlPrice: null,
          cgPrice: 0.94012,
          candidateSources: ["coingecko", "dex-promoted"],
          agreeSources: ["coingecko"],
          disagreeSources: ["dex-promoted"],
          allPrices: { coingecko: 0.94012, "dex-promoted": 0.99911 },
      },
      pools: selectedRows.map((row) => ({
        price: row.priceUsd,
        tvlUsd: row.tvlUsd,
        protocol: row.protocol,
        chain: row.chain,
      })),
      stats: { high: 0, low: 1 },
    });

    const downgrades = applyPoolChallenge(
      results,
      pools,
      pegTypes,
      stats,
    );

    expect(downgrades).toBe(1);
    expect(results.get("usdm-mega")).toMatchObject({
      source: "pool-tvl-weighted",
      price: 0.99911,
      confidence: "low",
    });
  });

  it("stays at the boundary: replacement still fires when diverging protocols are not outnumbered", () => {
    const { results } = challenge({
      assetId: "dusd-test",
      result: consensusResult(),
      pools: [
        ethereumPool(0.8, 500_000, "curve"),
        ethereumPool(0.82, 300_000, "uniswap"),
        ethereumPool(0.999, 400_000, "balancer"),
        ethereumPool(1.001, 200_000, "uniswap-v3"),
      ],
    });

    // Two diverging protocols against two corroborating ones still replaces:
    // the precedence guard only blocks a diverging minority.
    expect(results.get("dusd-test")!.source).toBe("pool-tvl-weighted");
    expect(results.get("dusd-test")!.price).toBeCloseTo(0.8, 6);
  });

  it("does NOT replace a consensus that a larger set of independent protocols corroborates", () => {
    const { downgrades, result } = challengeCoingeckoQuote({
      assetId: "vchf-vnx", pegType: "peggedCHF", price: 1.2193769497121019, rate: 1.2152292529985782,
      context: { pegCurrency: "CHF", pegClass: "fiat_fx" },
      // Celo uniswap-v3 and ICP kongswap last traded 2026-03-15 and 0-volume
      // respectively while carrying large provider-reported reserves; the other
      // four protocols sit on the ECB CHF rate.
      pools: [
        { price: 1.2887194119, tvlUsd: 4_712_969.3671, protocol: "uniswap-v3", chain: "celo" },
        { price: 1.2745982598, tvlUsd: 380_730.3996, protocol: "kongswap", chain: "icp" },
        { price: 1.2130161427, tvlUsd: 524_244.1538, protocol: "icpswap", chain: "icp" },
        { price: 1.2211210441086737, tvlUsd: 414_750.15, protocol: "raydium", chain: "solana" },
        { price: 1.2180939432328262, tvlUsd: 184_761.44573944493, protocol: "aerodrome", chain: "base" },
        { price: 1.2000335351, tvlUsd: 130_340.6422, protocol: "meteora", chain: "solana" },
      ],
    });

    // Two dormant protocols diverge against four live ones: the diverging
    // minority is strictly outvoted, so neither the price nor the confidence
    // tier moves (the downgrade only tracks unresolved divergence).
    expect(downgrades).toBe(0);
    expect(result.confidence).toBe("single-source");
    expect(result.price).toBe(1.2193769497121019);
    expect(result.source).toBe("coingecko");
    expect(result.agreeSources).toEqual(["coingecko"]);
  });

  it.each([
    {
      title: "still downgrades when one diverging protocol is not strictly outvoted",
      assetId: "dusd-test",
      // A 1-vs-1 split keeps the downgrade but cannot replace the price.
      pools: [ethereumPool(0.8, 500_000, "curve"), ethereumPool(1.0005, 300_000, "uniswap")],
    },
    {
      title: "does NOT replace price when multiple pools from SAME protocol diverge",
      assetId: "xusd-test",
      // Massive TVL from a single protocol cannot replace the price.
      pools: [ethereumPool(0.8, 12_000_000, "balancer"), ethereumPool(0.82, 12_000_000, "balancer")],
    },
  ])("$title", ({ assetId, pools: observations }) => {
    const { results, downgrades } = challenge({
      assetId, result: consensusResult(), pools: observations,
    });
    const result = results.get(assetId)!;

    expect(downgrades).toBe(1);
    expect(result.confidence).toBe("low");
    expect(result.price).toBe(1.0);
    expect(result.source).not.toBe("pool-tvl-weighted");
  });

  it("replaces recovered soft consensus when a high-TVL DEX protocol agrees with a hard depeg candidate", () => {
    const { downgrades, result } = challengeApxusd({
      result: {
        price: 0.995975,
        source: "coingecko+defillama-list+uniswap-v4-dex",
        confidence: "high",
        dlPrice: 0.9959,
        cgPrice: 0.9958,
        candidateSources: ["coingecko", "defillama-list", "curve-onchain", "curve-dex", "uniswap-v4-dex"],
        agreeSources: ["coingecko", "defillama-list", "uniswap-v4-dex"],
        disagreeSources: ["curve-onchain", "curve-dex"],
        allPrices: {
          coingecko: 0.9958,
          "defillama-list": 0.9959,
          "curve-onchain": 0.9577061374623745,
          "curve-dex": 0.9577061374623745,
          "uniswap-v4-dex": 1.0002443828,
        },
      },
      pools: [
          ethereumPool(0.9577061374623745, 50_206_292, "curve", 1_780_641_624),
          ethereumPool(1.0002443828, 1_936_131, "uniswap-v4", 1_780_641_624),
      ],
    });

    expect(downgrades).toBe(1);
    expect(result.confidence).toBe("low");
    expect(result.source).toBe("pool-tvl-weighted");
    expect(result.price).toBeCloseTo(0.9577061374623745, 9);
    expect(result.agreeSources).toEqual(["pool-tvl-weighted"]);
    expect(result.observedAt).toBe(1_780_641_624);
  });

  it("replaces depeg-sized soft consensus when a high-TVL DEX protocol agrees with a hard depeg candidate", () => {
    const { downgrades, result } = challengeApxusd({
      result: {
        price: 0.9207390119709549,
        source: "alchemy-address+coingecko+curve-dex",
        confidence: "low",
        dlPrice: 0.9029027110580571,
        cgPrice: 0.920669,
        candidateSources: [
          "coingecko",
          "defillama-list",
          "curve-onchain",
          "alchemy-address",
          "curve-dex",
          "uniswap-v4-dex",
        ],
        agreeSources: ["coingecko", "alchemy-address", "curve-dex"],
        disagreeSources: ["defillama-list", "curve-onchain", "uniswap-v4-dex"],
        allPrices: {
          coingecko: 0.920669,
          "defillama-list": 0.9029027110580571,
          "curve-onchain": 0.9096446090435735,
          "alchemy-address": 0.9207390119709549,
          "curve-dex": 0.9207390119709549,
          "uniswap-v4-dex": 1.0001161257,
        },
      },
      pools: [
          ethereumPool(0.9096446090435735, 17_862_827, "curve", 1_780_760_659),
          ethereumPool(1.0001161257, 1_328_507, "uniswap-v4", 1_780_760_659),
      ],
      stats: { high: 0, low: 1 },
    });

    expect(downgrades).toBe(1);
    expectPoolFallback(result, 0.9096446090435735, 9, 1_780_760_659);
  });

  it("replaces recovered soft consensus when multiple high-TVL DEX protocols directionally corroborate a depeg", () => {
    const { results, downgrades } = challenge({
      assetId: "apxusd-apyx",
      result: consensusResult({
        price: 0.9996,
        selectedSource: "coingecko",
        priceEstimator: "cluster_median",
        dlPrice: 0.9995,
        cgPrice: 0.9996,
        candidateSources: ["coingecko", "defillama-list", "curve-dex", "uniswap-v4-dex"],
        disagreeSources: ["curve-dex", "uniswap-v4-dex"],
        allPrices: {
          coingecko: 0.9996,
          "defillama-list": 0.9995,
          "curve-dex": 0.9344,
          "uniswap-v4-dex": 0.9551,
        },
      }),
      pools: [
          ethereumPool(0.9344, 13_500_000, "curve", 1_780_700_000),
          ethereumPool(0.9551, 7_500_000, "uniswap-v4", 1_780_700_020),
      ],
    });
    const result = results.get("apxusd-apyx")!;

    expect(downgrades).toBe(1);
    expectPoolFallback(result, 0.9344, 6, 1_780_700_000);
  });

  it("ignores incoherent high-TVL outliers when coherent DEX protocols directionally corroborate a depeg", () => {
    const { results, downgrades } = challenge({
      assetId: "dusd-test",
      result: consensusResult({
        selectedSource: "coingecko",
        priceEstimator: "cluster_median",
        candidateSources: ["coingecko", "defillama-list", "curve-dex", "uniswap-v4-dex", "balancer-dex"],
        disagreeSources: ["curve-dex", "uniswap-v4-dex", "balancer-dex"],
        allPrices: {
          coingecko: 1.0,
          "defillama-list": 1.0,
          "curve-dex": 0.985,
          "uniswap-v4-dex": 0.986,
          "balancer-dex": 0.93,
        },
      }),
      pools: [
          ethereumPool(0.985, 6_000_000, "curve", 1_780_700_000),
          ethereumPool(0.986, 6_000_000, "uniswap-v4", 1_780_700_020),
          ethereumPool(0.93, 6_000_000, "balancer", 1_780_700_040),
      ],
    });
    const result = results.get("dusd-test")!;

    expect(downgrades).toBe(1);
    expectPoolFallback(result, 0.985, 6, 1_780_700_000);
  });

  it("does not replace with high-TVL DEX protocols that disagree directionally or incoherently", () => {
    const { results, downgrades } = challenge({
      assetId: "dusd-test",
      result: consensusResult(),
      pools: [
          ethereumPool(0.8, 7_000_000, "curve"),
          ethereumPool(0.955, 7_000_000, "uniswap-v4"),
      ],
    });
    const result = results.get("dusd-test")!;

    expect(downgrades).toBe(1);
    expect(result.confidence).toBe("low");
    expect(result.price).toBe(1.0);
    expect(result.source).not.toBe("pool-tvl-weighted");
  });

  it("treats promoted DEX sources as pool-challenge eligible when no exempt hard source agrees", () => {
    const { results, downgrades } = challenge({
      assetId: "dusd-test",
      result: consensusResult({
        source: "balancer-dex+coingecko",
        candidateSources: ["coingecko", "balancer-dex"],
        agreeSources: ["coingecko", "balancer-dex"],
      }),
      pools: [
          ethereumPool(0.8, 500_000, "curve"),
          ethereumPool(0.82, 300_000, "uniswap"),
      ],
    });

    expect(downgrades).toBe(1);
    expect(results.get("dusd-test")).toMatchObject({ confidence: "low", source: "pool-tvl-weighted" });
  });

  it("uses protocol-level medians before cross-protocol replacement", () => {
    const { results } = challenge({
      assetId: "dusd-test",
      result: consensusResult(),
      pools: [
          ethereumPool(0.79, 200_000, "curve"),
          ethereumPool(0.81, 600_000, "curve"),
          ethereumPool(0.84, 300_000, "uniswap"),
      ],
    });

    expect(results.get("dusd-test")!.source).toBe("pool-tvl-weighted");
    expect(results.get("dusd-test")!.price).toBeCloseTo(0.81, 6);
  });

  it("ignores inverse commodity protocol medians before pool challenge replacement", () => {
    const { downgrades, stats, result } = challengeCoingeckoQuote({
      assetId: "xaum-matrixdock", pegType: "peggedGOLD", price: 4_170, rate: 4_220,
      context: { pegCurrency: "GOLD", pegClass: "commodity", commodityOunces: 1 },
      stats: { cgOnly: 1 },
      pools: [
          ethereumPool(1 / 4_229, 800_000, "curve"),
          ethereumPool(1 / 4_180, 600_000, "balancer"),
          ethereumPool(4_229, 399_000, "uniswap-v3"),
      ],
    });

    expect(downgrades).toBe(0);
    expect(result).toMatchObject({ price: 4_170, source: "coingecko", confidence: "single-source" });
    expect(stats.singleSource).toBe(1);
    expect(stats.low).toBe(0);
  });

  it.each([undefined, { pyth: ["oracle:pyth"], coingecko: ["venue:kraken"] }])("preserves corroborated severe downside with lineage %j", (upstreamKeysBySource) => {
    const { results, stats, downgrades } = challenge({
      assetId: "usr-resolv",
      result: consensusResult({
        price: 0.1525,
        confidence: "single-source",
        dlPrice: 0.1524,
        cgPrice: 0.1525,
        candidateSources: ["coingecko", "defillama-list", "pyth", "dex-promoted"],
        upstreamKeysBySource,
        allPrices: {
          coingecko: 0.1525,
          "defillama-list": 0.1524,
          pyth: 0.151,
          "dex-promoted": 1.0007,
        },
      }),
      pools: [
          { price: 1.0007, tvlUsd: 1_460_000, protocol: "pancakeswap", chain: "bsc" },
          { price: 0.9942, tvlUsd: 46_000, protocol: "uniswap-v2", chain: "bsc" },
          ethereumPool(0.3017, 790_000, "uniswap-v4"),
      ],
      stats: { high: 0, singleSource: 1 },
    });
    const result = results.get("usr-resolv")!;

    expect(downgrades).toBe(1);
    expect(result.confidence).toBe("low");
    expect(result.price).toBe(0.1525);
    expect(result.source).toBe("coingecko+defillama-list");
    expect(result.source).not.toBe("pool-tvl-weighted");
    expect(stats.singleSource).toBe(0);
    expect(stats.low).toBe(1);
  });

  it.each([
    ["two fresh protocols", [["curve", 0.4, 200_000, 60], ["balancer", 0.402, 300_000, 90]], 0.402],
    ["one high-TVL protocol", [["curve", 0.4, 5_000_000, 60]], 0.4],
    ["one low-TVL protocol", [["curve", 0.4, 4_999_999, 60]], undefined],
    ["a stale second protocol", [["curve", 0.4, 200_000, 60], ["balancer", 0.4, 300_000, 4_501]], undefined],
  ] as const)("records severe-downside pool corroboration without voting: %s", (_label, offered, support) => {
    const { results, pegTypes, stats } = makePoolChallengeInputs({ assetId: "dusd-test", result: consensusResult({ price: 0.4 }) });
    const now = 1_780_700_000;
    const pools = offered.map(([protocol, price, tvlUsd, age], index) => {
      const poolKey = `ethereum:0x${String(index + 1).repeat(40)}`;
      return { ...ethereumPool(price, tvlUsd, protocol, now - age), pricePoolKeys: [poolKey], upstreamKeys: [poolKey] };
    });
    expect(applyPoolChallenge(results, new Map([["dusd-test", pools]]), pegTypes, stats, undefined, undefined, undefined, now)).toBe(0);
    const result = results.get("dusd-test")!;
    expect(result).toMatchObject({ price: 0.4, confidence: "high", agreeSources: ["coingecko", "defillama-list"] });
    expect(result.allPrices?.["pool-tvl-weighted"]).toBe(support);
    if (support === undefined) return;
    expect(result.upstreamKeysBySource).toEqual({ "pool-tvl-weighted": pools.flatMap((pool) => pool.upstreamKeys) });
    expect(result.observedAtBySource).toEqual({ "pool-tvl-weighted": Math.min(...pools.map((pool) => pool.observedAt!)) });
    expect(result.observedAtModeBySource).toEqual({ "pool-tvl-weighted": "upstream" });
  });

  it.each([[0.89, 0, 0.95], [1.01, 1, 1.01]])("keeps a lone depegged CoinGecko quote only when pools sit further from peg (%s)", (poolPrice, downgraded, price) => {
    const { results, downgrades } = challenge({
      assetId: "dusd-test",
      result: consensusResult({ price: 0.95, source: "coingecko", agreeSources: ["coingecko"], confidence: "single-source" }),
      pools: [ethereumPool(poolPrice, 600_000, "curve"), ethereumPool(poolPrice, 400_000, "uniswap")],
      stats: { high: 0, singleSource: 1 },
    });
    expect(downgrades).toBe(downgraded);
    expect(results.get("dusd-test")).toMatchObject({ price, confidence: downgraded ? "low" : "single-source" });
  });

  it("does NOT count a protocol as diverging when its protocol-level median still agrees", () => {
    const { results, downgrades } = challenge({
      assetId: "usr-test",
      result: consensusResult({ price: 0.125 }),
      pools: [
          ethereumPool(0.9993, 1_451_774, "bunni"),
          ethereumPool(0.1273, 373_555, "uniswap"),
          ethereumPool(0.1293, 296_968, "uniswap"),
          ethereumPool(0.4233, 142_247, "uniswap"),
          ethereumPool(0.1294, 72_578, "curve"),
      ],
    });

    // The uniswap group's outlier pool does not make it diverging: bunni is the
    // only diverging protocol, and uniswap's median plus curve strictly outvote
    // it, so the consensus keeps its tier (and would be replaced if the grouping
    // were wrong and two protocols diverged).
    expect(downgrades).toBe(0);
    expect(results.get("usr-test")!.confidence).toBe("high");
    expect(results.get("usr-test")!.price).toBe(0.125);
    expect(results.get("usr-test")!.source).not.toBe("pool-tvl-weighted");
  });

  it("skips results with hard sources in agreeSources", () => {
    const { downgrades } = challenge({
      assetId: "usdt-tether",
      result: consensusResult({
        source: "coingecko+binance",
        candidateSources: ["coingecko", "binance"],
        agreeSources: ["coingecko", "binance"],
      }),
      pools: [ethereumPool(0.8, 500_000, "curve")],
    });

    expect(downgrades).toBe(0); // binance is a hard source
  });

  it("does NOT downgrade NAV tokens even when pool prices diverge", () => {
    const { results, pools, pegTypes, stats } = makePoolChallengeInputs({
      assetId: "ousg-ondo-finance",
      result: consensusResult({ price: 110.15, dlPrice: 110.15, cgPrice: 110.15 }),
      pools: [ethereumPool(100.0, 500_000, "curve")],
    });
    const navTokenAssetIds = new Set(["ousg-ondo-finance"]);

    const downgrades = applyPoolChallenge(results, pools, pegTypes, stats, undefined, navTokenAssetIds);

    expect(downgrades).toBe(0);
    expect(results.get("ousg-ondo-finance")!.confidence).toBe("high");
    expect(results.get("ousg-ondo-finance")!.price).toBe(110.15);
  });

  it.each([
    ["USD below", "peggedUSD", 41 / 64, 39 / 64 + 1e-10, 0],
    ["USD exact", "peggedUSD", 41 / 64, 39 / 64, 1],
    ["USD above", "peggedUSD", 41 / 64, 39 / 64 - 1e-10, 1],
    ["JPY below", "peggedJPY", 203 / 32768, 197 / 32768 + 1e-12, 0],
    ["JPY exact", "peggedJPY", 203 / 32768, 197 / 32768, 1],
    ["JPY above", "peggedJPY", 203 / 32768, 197 / 32768 - 1e-12, 1],
  ])("applies the inclusive pool threshold: %s", (_label, pegType, price, poolPrice, expected) => {
    const { results, pools, pegTypes, stats } = makePoolChallengeInputs({
      assetId: "boundary-test",
      pegType,
      result: consensusResult({ price }),
      pools: [ethereumPool(poolPrice, 500_000, "curve")],
    });
    expect(applyPoolChallenge(results, pools, pegTypes, stats)).toBe(expected);
    expect(results.get("boundary-test")).toMatchObject({
      price,
      source: "coingecko+defillama-list",
      confidence: expected ? "low" : "high",
    });
  });

  it("replaces price when exactly 2 independent protocols hit the boundary", () => {
    // Two protocols each at ~500 bps → divergingProtocolGroups.length >= 2 → TVL-weighted median.
    const { results, downgrades } = challenge({
      assetId: "dusd-test",
      result: consensusResult(),
      pools: [
          ethereumPool(0.9512, 600_000, "curve"),
          ethereumPool(0.95, 400_000, "uniswap"),
      ],
    });

    expect(downgrades).toBe(1);
    expect(results.get("dusd-test")).toMatchObject({ confidence: "low", source: "pool-tvl-weighted" });
    // Weighted median across {0.9512 @ 600k, 0.95 @ 400k} → higher-weight point sorted first.
    expect(results.get("dusd-test")!.price).toBeCloseTo(0.9512, 6);
  });

  it("propagates result.observedAt = min(poolObservedAts) after replacement", () => {
    const first = "ethereum:0x0000000000000000000000000000000000000001";
    const second = "ethereum:0x0000000000000000000000000000000000000002";
    const observations = [
      { price: 0.8, tvlUsd: 500_000, protocol: "curve", chain: "ethereum", observedAt: 1_200,
        pricePoolKeys: [first], upstreamKeys: [first, "venue:bitstamp"] },
      { price: 0.82, tvlUsd: 300_000, protocol: "uniswap", chain: "ethereum", observedAt: 800,
        pricePoolKeys: [second], upstreamKeys: [second, "venue:kraken"] },
    ];
    const { results } = challenge({
      assetId: "dusd-test",
      result: consensusResult({ observedAt: 5_000, observedAtMode: "upstream" }),
      pools: observations,
    });

    const updated = results.get("dusd-test")!;
    expect(updated.source).toBe("pool-tvl-weighted");
    // Top-level observedAt = min across diverging protocol groups' observedAts.
    expect(updated.observedAt).toBe(800);
    expect(updated.observedAtMode).toBe("upstream");
    expect(updated.observedAtBySource).toEqual({ "pool-tvl-weighted": 800 });
    expect(updated.observedAtModeBySource).toEqual({ "pool-tvl-weighted": "upstream" });
    expect(updated.upstreamKeys).toEqual([first, second, "venue:bitstamp", "venue:kraken"]);
    expect(updated.pricePoolKeys).toEqual([first, second]);
  });

  it("does not list a co-leg-held lane as disagreeing after replacement", () => {
    // curve-dex was read this run but held out of the vote by the co-leg budget
    // (v6.68), so it has no pre-replacement price. A non-voting candidate cannot
    // disagree with the replacement.
    const { results } = challenge({
      assetId: "dusd-test",
      result: consensusResult({
        candidateSources: ["coingecko", "defillama-list", "curve-dex"],
        agreeSources: ["coingecko", "defillama-list"],
        allPrices: { coingecko: 1, "defillama-list": 1 },
      }),
      pools: [
        ethereumPool(0.8, 500_000, "curve"),
        ethereumPool(0.82, 500_000, "balancer"),
      ],
    });

    const updated = results.get("dusd-test")!;
    expect(updated.source).toBe("pool-tvl-weighted");
    expect(updated.candidateSources).toContain("curve-dex");
    expect(updated.disagreeSources).toEqual(["coingecko", "defillama-list"]);
    expect(updated.disagreeSources).not.toContain("curve-dex");
  });
});

describe("applyListAggregatorDowngrade", () => {
  it.each([
    ...["defillama-list", "defillama", "coinmarketcap"].map((other) => (
      { title: `downgrades coingecko + ${other}`, sources: ["coingecko", other], composite: false, downgraded: true }
    )),
    { title: "normalizes composite agree source labels before applying list-aggregator downgrade",
      sources: ["coingecko", "defillama-list"], composite: true, downgraded: true },
    { title: "does NOT downgrade when cluster includes a non-list-aggregator source (binance)",
      sources: ["binance", "coingecko"], composite: false, downgraded: false },
    { title: "does NOT downgrade 3-source list-aggregator clusters",
      sources: ["coingecko", "defillama", "defillama-list"], composite: false, downgraded: false },
  ])("$title", ({ sources, composite, downgraded }) => {
    const results = makePrimaryPriceResults("usdt-tether", {
      source: sources.join("+"), dlPrice: 1, cgPrice: 1, candidateSources: sources,
      agreeSources: composite ? [sources.join("+")] : sources,
    });
    const stats = makePriceValidationStats();
    applyListAggregatorDowngrade(results, stats);
    expect(results.get("usdt-tether")!.confidence).toBe(downgraded ? "single-source" : "high");
    expect(stats).toMatchObject(downgraded ? { high: 0, singleSource: 1 } : { high: 1, singleSource: 0 });
  });
});
