import { describe, it, expect } from "vitest";
import { computePriceConsensus, type SourcePrice } from "../price-consensus";

describe("computePriceConsensus", () => {
  it.each([[2.25, 0.98662, "hive-native-cg"], [0.98663, 0.98662, "coingecko"], [1, 0.9, "coingecko"], [1, 1, "coingecko"]])("reduces direct CG %s and derived native %s to one conservative family", (cg, native, source) => {
    const result = computePriceConsensus([
      { source: "coingecko", price: Number(cg), weight: 2 },
      { source: "hive-native-cg", price: Number(native), weight: 2 },
    ], 1, 50);
    expect(result).toMatchObject({ source, confidence: "single-source" });
  });

  it("allows an actually independent venue to corroborate the derived quote", () => {
    const result = computePriceConsensus([
      { source: "coingecko", price: 2.25, weight: 2 },
      { source: "hive-native-cg", price: 0.98662, weight: 2 },
      { source: "kraken", price: 0.98663, weight: 2 },
    ], 1, 50);
    expect(result?.confidence).toBe("high");
    expect(result?.agreeSources).toEqual(["hive-native-cg", "kraken"]);
  });
  it("returns high confidence when 2+ sources agree within threshold", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.0001, weight: 1 },
      { source: "defillama", price: 1.0003, weight: 1 },
    ];
    const result = computePriceConsensus(sources, 1.0, 50);
    expect(result!.confidence).toBe("high");
    expect(result!.price).toBeCloseTo(1.0002, 6);
    expect(result!.selectedSource).toBe("coingecko");
    expect(result!.source).toContain("coingecko");
  });

  it("publishes the six-source methodology example's exact midpoint and Curve provenance", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.0001, weight: 2 },
      { source: "defillama", price: 0.9999, weight: 1 },
      { source: "binance", price: 1.0001, weight: 2 },
      { source: "kraken", price: 1.0000, weight: 2 },
      { source: "coinbase", price: 0.9998, weight: 2 },
      { source: "curve-onchain", price: 1.0003, weight: 3 },
    ];

    const consensus = computePriceConsensus(sources, 1, 50);

    expect(consensus).not.toBeNull();
    expect(consensus!.price).toBe((1.0000 + 1.0001) / 2);
    expect(consensus!.price).toBeCloseTo(1.00005, 12);
    expect(consensus!.confidence).toBe("high");
    expect(consensus!.agreeSources).toHaveLength(6);
    expect(consensus!.agreeSources).toEqual(expect.arrayContaining(sources.map(({ source }) => source)));
    expect(consensus!.selectedSource).toBe("curve-onchain");
  });

  it("chooses trust tier before peg proximity for divergent fixed-peg sources", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.001, weight: 2 },
      { source: "binance", price: 0.985, weight: 2 },
    ];

    const result = computePriceConsensus(sources, 1.0, 50);

    expect(result!.confidence).toBe("low");
    expect(result!.source).toBe("binance");
    expect(result!.price).toBe(0.985);
  });

  it("returns single-source when only one source available", () => {
    const sources: SourcePrice[] = [{ source: "pyth", price: 0.999, weight: 1 }];
    const result = computePriceConsensus(sources, 1.0, 50);
    expect(result!.confidence).toBe("single-source");
    expect(result!.price).toBe(0.999);
  });

  it("collapses repeated deployment quotes from one provider before consensus", () => {
    const sources: SourcePrice[] = [
      { source: "alchemy-address", price: 0.999, weight: 1, observedAt: 1_700_000_000 },
      { source: "alchemy-address", price: 1.0, weight: 1, observedAt: 1_700_000_010 },
      { source: "alchemy-address", price: 1.001, weight: 1, observedAt: 1_700_000_020 },
    ];

    const result = computePriceConsensus(sources, 1.0, 50);

    expect(result).toMatchObject({
      price: 1,
      source: "alchemy-address",
      confidence: "single-source",
      agreeSources: ["alchemy-address"],
      allPrices: { "alchemy-address": 1 },
      observedAt: 1_700_000_000,
    });
  });

  it("does not let repeated provider deployments outweigh an independent source", () => {
    const sources: SourcePrice[] = [
      { source: "alchemy-address", price: 0.998, weight: 1 },
      { source: "alchemy-address", price: 0.999, weight: 1 },
      { source: "alchemy-address", price: 1.0, weight: 1 },
      { source: "coingecko", price: 1.002, weight: 2 },
    ];

    const result = computePriceConsensus(sources, 1.0, 50);

    expect(result).toMatchObject({
      price: 1.0005,
      confidence: "high",
    });
    expect(result?.agreeSources.sort()).toEqual(["alchemy-address", "coingecko"]);
  });

  it.each([
    ["treats CoinGecko list and ticker quotes as one independent family", 0.9999, "cg-ticker", 1.0002, "cg-ticker", 2],
    ["treats CoinGecko list and onchain address quotes as one independent family", 0.38, "coingecko", 0.38, "coingecko-onchain-address", 1],
  ] as const)("%s", (_title, price, selected, coingeckoPrice, source, weight) => {
    const result = computePriceConsensus(
      [
        { source: "coingecko", price: coingeckoPrice, weight: 2 },
        { source, price, weight },
      ],
      1.0,
      50,
    );

    expect(result).toMatchObject({
      price,
      source: selected,
      selectedSource: selected,
      confidence: "single-source",
      agreeSources: [selected],
    });
  });

  it.each([
    ["selects price closest to peg reference when diverging", 1.001, "redstone", 1.05, 1.001, 1],
    ["prefers higher-weight source when multiple agree", 1.00015, "binance", 1.0001, 1.0002, 2],
  ] as const)("%s", (_title, price, selected, pythPrice, selectedPrice, weight) => {
    const sources: SourcePrice[] = [
      { source: "pyth", price: pythPrice, weight: 1 },
      { source: selected, price: selectedPrice, weight },
    ];
    const result = computePriceConsensus(sources, 1.0, 50);
    expect(result!.price).toBe(price);
    expect(result!.selectedSource).toBe(selected);
  });

  it("uses majority when 3+ sources and 2 agree", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.0001, weight: 1 },
      { source: "defillama", price: 1.0002, weight: 1 },
      { source: "pyth", price: 0.97, weight: 1 },
    ];
    const result = computePriceConsensus(sources, 1.0, 50);
    expect(result!.confidence).toBe("high");
    expect(result!.price).toBeCloseTo(1.0001, 3);
  });

  it("requires fully pairwise agreement instead of chaining through a middle source", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.0, weight: 3 },
      { source: "defillama", price: 1.004, weight: 1 },
      { source: "pyth", price: 1.008, weight: 2 },
    ];

    const result = computePriceConsensus(sources, 1.0, 50);

    expect(result!.confidence).toBe("high");
    expect(result!.source).toBe("coingecko+defillama");
    expect(result!.agreeSources).toEqual(expect.arrayContaining(["coingecko", "defillama"]));
    expect(result!.agreeSources).not.toContain("pyth");
    expect(result!.disagreeSources).toContain("pyth");
    expect(result!.price).toBe(1.002);
    expect(result!.selectedSource).toBe("coingecko");
  });

  it("breaks equal-size cluster ties by total cluster weight before peg proximity", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.0, weight: 1 },
      { source: "defillama", price: 1.0002, weight: 1 },
      { source: "curve", price: 0.994, weight: 3 },
      { source: "pyth", price: 0.9942, weight: 3 },
    ];

    const result = computePriceConsensus(sources, 1.0, 50);

    expect(result!.confidence).toBe("high");
    expect(result!.source).toBe("curve+pyth");
    expect(result!.price).toBe(0.9941);
  });

  it("prefers hard-tier cluster over equal-size-equal-weight soft cluster", () => {
    // Two clusters of exactly size 2 and total weight 3 each:
    //   soft: coingecko(w=2)+defillama-list(w=1)  at 1.000
    //   hard: pyth(w=2)+binance(w=1)              at 0.992
    // Equal size AND equal weight → tiebreak: hard tier wins.
    const softA: SourcePrice = { source: "coingecko", price: 1.0, weight: 2 };
    const softB: SourcePrice = { source: "defillama-list", price: 1.0, weight: 1 };
    const hardA: SourcePrice = { source: "pyth", price: 0.992, weight: 2 };
    const hardB: SourcePrice = { source: "binance", price: 0.992, weight: 1 };
    const consensus = computePriceConsensus([softA, softB, hardA, hardB], 1.0, 50, { mode: "fixed" });
    expect(consensus!.agreeSources.sort()).toEqual(["binance", "pyth"]);
    expect(consensus!.agreeSources).not.toContain("coingecko");
    expect(consensus!.agreeSources).not.toContain("defillama-list");
    expect(consensus!.price).toBeCloseTo(0.992, 5);
  });

  it("returns null for empty sources", () => {
    const result = computePriceConsensus([], 1.0, 50);
    expect(result).toBeNull();
  });

  it("uses the median price for agreeing NAV sources with equal weights", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.12, weight: 1 },
      { source: "defillama", price: 1.15, weight: 1 },
    ];
    const result = computePriceConsensus(sources, null, 50);
    expect(result!.confidence).toBe("high");
    // Equal weight — tie broken by proximity to cluster median (1.135)
    expect(result!.price).toBeCloseTo(1.135, 6);
  });

  it("keeps fixed-peg clustering rules even when peg reference is temporarily unavailable", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.0, weight: 2 },
      { source: "defillama", price: 1.008, weight: 1 },
    ];

    const result = computePriceConsensus(sources, null, 50, { mode: "fixed" });

    expect(result!.confidence).toBe("low");
    expect(result!.source).toBe("coingecko");
    expect(result!.price).toBe(1.0);
  });

  it.each([
    ["breaks weight tie by choosing source closest to peg reference", 1.002, "redstone", 1.0, "pyth", 1.003, 1.001],
    ["resolves equal-weight NAV source selection by trust before distance", 1.11, "binance", null, "coingecko", 1.12, 1.1],
  ] as const)("%s", (_title, price, selected, reference, source, sourcePrice, selectedPrice) => {
    const sources: SourcePrice[] = [
      { source, price: sourcePrice, weight: 2 },
      { source: selected, price: selectedPrice, weight: 2 },
      { source: "defillama", price, weight: 1 },
    ];
    const result = computePriceConsensus(sources, reference, 50);
    expect(result!.confidence).toBe("high");
    expect(result!.price).toBe(price);
    expect(result!.selectedSource).toBe(selected);
  });

  it.each([
    [400.999, "high"],
    [401, "high"],
    [401.001, "low"],
  ] as const)("classifies midpoint divergence at price %s as %s", (price, confidence) => {
    const result = computePriceConsensus([
      { source: "coingecko", price: 399, weight: 1 },
      { source: "defillama", price, weight: 1 },
    ], 400, 50);
    expect(result!.confidence).toBe(confidence);
  });

  it("includes all agree sources in the source label", () => {
    const sources: SourcePrice[] = [
      { source: "coingecko", price: 1.0001, weight: 2 },
      { source: "binance", price: 1.0002, weight: 2 },
      { source: "pyth", price: 1.0001, weight: 2 },
      { source: "redstone", price: 1.0003, weight: 1 },
    ];
    const result = computePriceConsensus(sources, 1.0, 50);
    // All 4 sources agree within 50 bps — label should include all
    expect(result!.source).toContain("coingecko");
    expect(result!.source).toContain("binance");
    expect(result!.source).toContain("pyth");
    expect(result!.source).toContain("redstone");
    expect(result!.source).not.toContain("more");
  });

  it("publishes conservative cluster provenance without using an outlier's older timestamp", () => {
    const result = computePriceConsensus([
      { source: "pyth", price: 1, weight: 2, observedAt: 200, observedAtMode: "upstream" },
      { source: "redstone", price: 1.001, weight: 1, observedAt: 100, observedAtMode: "local_fetch" },
      { source: "binance", price: 1.1, weight: 1, observedAt: 50, observedAtMode: "unknown" },
    ], 1, 50);
    expect(result).toMatchObject({ observedAt: 100, observedAtMode: "local_fetch", selectedSource: "pyth" });
    expect(result!.observedAtBySource).toEqual({ pyth: 200, redstone: 100, binance: 50 });
  });

  it("preserves mixed observation modes when repeated provider quotes collapse", () => {
    const result = computePriceConsensus([
      { source: "alchemy-address", price: 1, weight: 1, observedAt: 100, observedAtMode: "upstream", upstreamKeys: ["venue:kraken"] },
      { source: "alchemy-address", price: 1.002, weight: 1, observedAt: 200, observedAtMode: "local_fetch", upstreamKeys: ["venue:coinbase"] },
    ], 1, 50);
    expect(result).toMatchObject({
      confidence: "single-source", observedAt: 100, observedAtMode: "unknown",
      observedAtModeBySource: { "alchemy-address": "unknown" },
      upstreamKeysBySource: { "alchemy-address": ["venue:kraken", "venue:coinbase"] },
    });
  });

  it("uses a sole undated trade as a display mark with no invented clock", () => {
    expect(computePriceConsensus([
      { source: "coingecko", price: 0.98, weight: 1, nonVotingReason: "undated-trade" },
      { source: "uniswap-v4-dex", price: 1, weight: 1, nonVotingReason: "unproven-pool-independence" },
    ], 1, 50)).toMatchObject({
      price: 0.98, selectedSource: "coingecko", observedAt: null, diagnosticPrices: { "uniswap-v4-dex": 1 },
    });
  });

  it("uses only the chosen source's provenance for low-confidence publication", () => {
    expect(computePriceConsensus([
      { source: "pyth", price: 0.98, weight: 1, observedAt: 200, observedAtMode: "upstream" },
      { source: "binance", price: 1, weight: 1, observedAt: 100, observedAtMode: "local_fetch" },
    ], 1, 50)).toMatchObject({
      confidence: "low", selectedSource: "pyth", observedAt: 200, observedAtMode: "upstream",
    });
  });

  it.each([
    { name: "spread before peg distance", prices: [1, 1.002, 0.98, 0.98], peg: 1, expected: "charlie+delta" },
    { name: "alphabetical label after equal spread and distance", prices: [99, 99, 101, 101], peg: 100, expected: "alpha+bravo" },
  ])("resolves equal-size/weight/trust clusters by $name independently of input order", ({ prices, peg, expected }) => {
    const sources = ["alpha", "bravo", "charlie", "delta"].map((source, index) => ({ source, price: prices[index]!, weight: 1 }));
    for (const ordered of [sources, [...sources].reverse()]) {
      expect(computePriceConsensus(ordered, peg, 50)!.source).toBe(expected);
    }
  });

  it("fails closed to null clock when any contributing or repeated quote is undated", () => {
    const composite = computePriceConsensus([
      { source: "pyth", price: 1, weight: 2, observedAt: 100, observedAtMode: "upstream" },
      { source: "binance", price: 1.001, weight: 2, observedAt: null, observedAtMode: "unknown" },
    ], 1, 50);
    expect(composite).toMatchObject({ confidence: "high", observedAt: null, observedAtMode: "unknown" });

    const repeated = computePriceConsensus([
      { source: "alchemy-address", price: 1, weight: 1, observedAt: 100, observedAtMode: "upstream" },
      { source: "alchemy-address", price: 1.001, weight: 1, observedAt: null, observedAtMode: "unknown" },
    ], 1, 50);
    expect(repeated).toMatchObject({ observedAt: null, observedAtMode: "unknown" });
  });

  it("ranks soft_aggregator above fallback_search, separates lineageConflictSources, and prefers curve-onchain over curve-oracle", () => {
    const softVsFallback = computePriceConsensus([
      { source: "coingecko", price: 0.98, weight: 1, observedAt: 100, observedAtMode: "upstream" },
      { source: "dexscreener", price: 1.0, weight: 1, observedAt: 100, observedAtMode: "local_fetch" },
    ], 1, 50);
    expect(softVsFallback).toMatchObject({ confidence: "low", selectedSource: "coingecko" });

    const lineageConflict = computePriceConsensus([
      { source: "curve-onchain", price: 1.0, weight: 2, observedAt: 100, observedAtMode: "upstream", upstreamKeys: ["venue:bitstamp"] },
      { source: "bitstamp", price: 1.0005, weight: 2, observedAt: 100, observedAtMode: "upstream", upstreamKeys: ["venue:bitstamp"] },
    ], 1, 50);
    expect(lineageConflict).toMatchObject({
      confidence: "low",
      disagreeSources: [],
      lineageConflictSources: expect.arrayContaining([expect.stringMatching(/^(bitstamp|curve-onchain)$/)]),
    });

    const curveFamily = computePriceConsensus([
      { source: "curve-oracle", price: 1.0, weight: 2, observedAt: 100, observedAtMode: "upstream" },
      { source: "curve-onchain", price: 0.96, weight: 2, observedAt: 100, observedAtMode: "upstream" },
    ], 1, 50);
    expect(curveFamily).toMatchObject({
      selectedSource: "curve-onchain",
      price: 0.96,
      diagnosticPrices: { "curve-oracle": 1.0 },
    });
  });
});
