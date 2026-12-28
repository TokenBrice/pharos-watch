import { describe, it, expect } from "vitest";
import { computePriceConsensus, type SourcePrice } from "../price-consensus";

const q = (source: string, price: number, weight = 1, observedAt?: number | null,
  observedAtMode?: SourcePrice["observedAtMode"], upstreamKeys?: string[]): SourcePrice =>
  ({ source, price, weight, observedAt, observedAtMode, upstreamKeys });

const consensusFor = (sources: SourcePrice[], peg: number | null = 1, options?: Parameters<typeof computePriceConsensus>[3]) =>
  computePriceConsensus(sources, peg, 50, options);

describe("computePriceConsensus", () => {
  it.each([["PAXG", "okx", 3000], ["EURC", "gate", 1.1], ["USDe", "bitget", 1]] as const)(
    "preserves independent upstream clocks for %s", (_, venue, price) => {
      const cl = q("chainlink-market", price, 2, 200, "upstream");
      const local = q(venue, price, 2, 50, "local_fetch");
      expect(consensusFor([cl, local], price)?.observedAtMode).toBe("local_fetch");
      expect(consensusFor([cl, local, q("kraken", price, 2, 100, "upstream")], price))
        .toMatchObject({ observedAt: 100, observedAtMode: "upstream" });
      expect(consensusFor([cl, { ...local, price: price / 2 }], price)?.source).toBe(venue);
    });
  it.each([["kraken", 50, "coinbase"], ["curve-dex", 50, "coinbase"], ["okx", null, "coinbase"], ["okx", 50, "defillama-list"]] as const)(
    "keeps conservative clocks with %s at %s and %s", (venue, at, other) => {
      expect(consensusFor([q("coingecko", 1, 1, 200, "upstream"), q(other, 1, 1, 100, "upstream"),
        q(venue, 1, 1, at, "local_fetch")])).toMatchObject({ observedAt: at, observedAtMode: "local_fetch" });
    });
  it.each([[2.25, 0.98662, "hive-native-cg"], [0.98663, 0.98662, "coingecko"], [1, 0.9, "coingecko"], [1, 1, "coingecko"]])("reduces direct CG %s and derived native %s to one conservative family", (cg, native, source) => {
    const result = consensusFor([
      q("coingecko", Number(cg), 2),
      q("hive-native-cg", Number(native), 2),
    ]);
    expect(result).toMatchObject({ source, confidence: "single-source" });
  });

  it("allows an actually independent venue to corroborate the derived quote", () => {
    const result = consensusFor([
      q("coingecko", 2.25, 2),
      q("hive-native-cg", 0.98662, 2),
      q("kraken", 0.98663, 2),
    ]);
    expect(result?.confidence).toBe("high");
    expect(result?.agreeSources).toEqual(["hive-native-cg", "kraken"]);
  });
  it("returns high confidence when 2+ sources agree within threshold", () => {
    const result = consensusFor([
      q("coingecko", 1.0001),
      q("defillama", 1.0003),
    ]);
    expect(result!.confidence).toBe("high");
    expect(result!.price).toBeCloseTo(1.0002, 6);
    expect(result!.selectedSource).toBe("coingecko");
    expect(result!.source).toContain("coingecko");
  });

  it("publishes the six-source methodology example's exact midpoint and Curve provenance", () => {
    const sources = [
      q("coingecko", 1.0001, 2),
      q("defillama", 0.9999),
      q("binance", 1.0001, 2),
      q("kraken", 1.0000, 2),
      q("coinbase", 0.9998, 2),
      q("curve-onchain", 1.0003, 3),
    ];

    const consensus = consensusFor(sources);

    expect(consensus).toMatchObject({
      price: (1.0000 + 1.0001) / 2, confidence: "high", selectedSource: "curve-onchain",
    });
    expect(consensus!.agreeSources.sort()).toEqual(sources.map(({ source }) => source).sort());
  });

  it.each([
    ["trust before proximity", [q("coingecko", 1.001, 2), q("binance", 0.985, 2)], "low", "binance", 0.985],
    ["sole source", [q("pyth", 0.999)], "single-source", "pyth", 0.999],
    ["weight before proximity", [q("coingecko", 1), q("defillama", 1.0002), q("curve", 0.994, 3), q("pyth", 0.9942, 3)], "high", "curve+pyth", 0.9941],
  ] as const)("%s", (_, sources, confidence, source, price) => {
    expect(consensusFor([...sources])).toMatchObject({ confidence, source, price });
  });

  it("collapses repeated deployment quotes from one provider before consensus", () => {
    const sources = [
      q("alchemy-address", 0.999, 1, 1_700_000_000),
      q("alchemy-address", 1.0, 1, 1_700_000_010),
      q("alchemy-address", 1.001, 1, 1_700_000_020),
    ];

    const result = consensusFor(sources);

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
    const result = consensusFor([
      q("alchemy-address", 0.998),
      q("alchemy-address", 0.999),
      q("alchemy-address", 1.0),
      q("coingecko", 1.002, 2),
    ]);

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
    const result = consensusFor([q("coingecko", coingeckoPrice, 2), q(source, price, weight)]);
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
    const result = consensusFor([
      q("pyth", pythPrice, 1),
      q(selected, selectedPrice, weight),
    ]);
    expect(result!.price).toBe(price);
    expect(result!.selectedSource).toBe(selected);
  });

  it("uses majority when 3+ sources and 2 agree", () => {
    const result = consensusFor([
      q("coingecko", 1.0001),
      q("defillama", 1.0002),
      q("pyth", 0.97),
    ]);
    expect(result!.confidence).toBe("high");
    expect(result!.price).toBeCloseTo(1.0001, 3);
  });

  it("requires fully pairwise agreement instead of chaining through a middle source", () => {
    const result = consensusFor([
      q("coingecko", 1.0, 3),
      q("defillama", 1.004),
      q("pyth", 1.008, 2),
    ]);

    expect(result!.confidence).toBe("high");
    expect(result!.source).toBe("coingecko+defillama");
    expect(result!.agreeSources).toEqual(expect.arrayContaining(["coingecko", "defillama"]));
    expect(result!.agreeSources).not.toContain("pyth");
    expect(result!.disagreeSources).toContain("pyth");
    expect(result!.price).toBe(1.002);
    expect(result!.selectedSource).toBe("coingecko");
  });

  it("prefers hard-tier cluster over equal-size-equal-weight soft cluster", () => {
    const consensus = consensusFor([
      q("coingecko", 1.0, 2),
      q("defillama-list", 1.0),
      q("pyth", 0.992, 2),
      q("binance", 0.992),
    ], 1.0, { mode: "fixed" });
    expect(consensus!.agreeSources.sort()).toEqual(["binance", "pyth"]);
    expect(consensus!.price).toBeCloseTo(0.992, 5);
  });

  it("returns null for empty sources", () => {
    expect(consensusFor([])).toBeNull();
  });

  it("uses the median price for agreeing NAV sources with equal weights", () => {
    const result = consensusFor([
      q("coingecko", 1.12),
      q("defillama", 1.15),
    ], null);
    expect(result!.confidence).toBe("high");
    // Equal weight — tie broken by proximity to cluster median (1.135)
    expect(result!.price).toBeCloseTo(1.135, 6);
  });

  it("keeps fixed-peg clustering rules even when peg reference is temporarily unavailable", () => {
    const result = consensusFor([
      q("coingecko", 1.0, 2),
      q("defillama", 1.008),
    ], null, { mode: "fixed" });

    expect(result).toMatchObject({ confidence: "low", source: "coingecko", price: 1 });
  });

  it.each([
    ["breaks weight tie by choosing source closest to peg reference", 1.002, "redstone", 1.0, "pyth", 1.003, 1.001],
    ["resolves equal-weight NAV source selection by trust before distance", 1.11, "binance", null, "coingecko", 1.12, 1.1],
  ] as const)("%s", (_title, price, selected, reference, source, sourcePrice, selectedPrice) => {
    const result = consensusFor([
      q(source, sourcePrice, 2),
      q(selected, selectedPrice, 2),
      q("defillama", price),
    ], reference);
    expect(result!.confidence).toBe("high");
    expect(result!.price).toBe(price);
    expect(result!.selectedSource).toBe(selected);
  });

  it.each([
    [400.999, "high"],
    [401, "high"],
    [401.001, "low"],
  ] as const)("classifies midpoint divergence at price %s as %s", (price, confidence) => {
    const result = consensusFor([
      q("coingecko", 399),
      q("defillama", price),
    ], 400);
    expect(result!.confidence).toBe(confidence);
  });

  it("includes all agree sources in the source label", () => {
    const sources = [
      q("coingecko", 1.0001, 2),
      q("binance", 1.0002, 2),
      q("pyth", 1.0001, 2),
      q("redstone", 1.0003),
    ];
    const result = consensusFor(sources);
    for (const { source } of sources) expect(result!.source).toContain(source);
    expect(result!.source).not.toContain("more");
  });

  it("publishes conservative cluster provenance without using an outlier's older timestamp", () => {
    const result = consensusFor([
      q("pyth", 1, 2, 200, "upstream"),
      q("redstone", 1.001, 1, 100, "local_fetch"),
      q("binance", 1.1, 1, 50, "unknown"),
    ]);
    expect(result).toMatchObject({ observedAt: 100, observedAtMode: "local_fetch", selectedSource: "pyth" });
    expect(result!.observedAtBySource).toEqual({ pyth: 200, redstone: 100, binance: 50 });
  });

  it("preserves mixed observation modes when repeated provider quotes collapse", () => {
    const result = consensusFor([
      q("alchemy-address", 1, 1, 100, "upstream", ["venue:kraken"]),
      q("alchemy-address", 1.002, 1, 200, "local_fetch", ["venue:coinbase"]),
    ]);
    expect(result).toMatchObject({
      confidence: "single-source", observedAt: 100, observedAtMode: "unknown",
      observedAtModeBySource: { "alchemy-address": "unknown" },
      upstreamKeysBySource: { "alchemy-address": ["venue:kraken", "venue:coinbase"] },
    });
  });

  it("uses a sole undated trade as a display mark with no invented clock", () => {
    expect(consensusFor([
      { source: "coingecko", price: 0.98, weight: 1, nonVotingReason: "undated-trade" },
      { source: "uniswap-v4-dex", price: 1, weight: 1, nonVotingReason: "unproven-pool-independence" },
    ])).toMatchObject({
      price: 0.98, selectedSource: "coingecko", observedAt: null, diagnosticPrices: { "uniswap-v4-dex": 1 },
    });
  });

  it("uses only the chosen source's provenance for low-confidence publication", () => {
    expect(consensusFor([
      q("pyth", 0.98, 1, 200, "upstream"),
      q("binance", 1, 1, 100, "local_fetch"),
    ])).toMatchObject({
      confidence: "low", selectedSource: "pyth", observedAt: 200, observedAtMode: "upstream",
    });
  });

  it.each([
    { name: "spread before peg distance", prices: [1, 1.002, 0.98, 0.98], peg: 1, expected: "charlie+delta" },
    { name: "alphabetical label after equal spread and distance", prices: [99, 99, 101, 101], peg: 100, expected: "alpha+bravo" },
    { name: "alphabetical source when nothing agrees", prices: [97, 99, 101, 103], peg: 100, expected: "bravo" },
  ])("resolves equal-size/weight/trust clusters by $name independently of input order", ({ prices, peg, expected }) => {
    const sources = ["alpha", "bravo", "charlie", "delta"].map((source, index) => ({ source, price: prices[index]!, weight: 1 }));
    for (const ordered of [sources, [...sources].reverse()]) {
      expect(consensusFor(ordered, peg)!.source).toBe(expected);
    }
  });

  it("separates a numerically agreeing source that shares a cluster member's venue from a price outlier", () => {
    expect(consensusFor([
      q("curve-onchain", 1, 3, 100, "upstream", ["venue:bitstamp"]),
      q("pyth", 1.0005, 2),
      q("bitstamp", 1.0005, 2, 100, "upstream", ["venue:bitstamp"]),
      q("binance", 0.9, 2),
    ])).toMatchObject({
      confidence: "high", source: "curve-onchain+pyth",
      lineageConflictSources: ["bitstamp"], disagreeSources: ["binance"],
    });
  });

  it("fails closed on undated clocks, ranks soft above fallback, separates lineageConflictSources, and prefers curve-onchain over curve-oracle", () => {
    expect(consensusFor([q("pyth", 1, 2, 100, "upstream"), q("binance", 1.001, 2, null, "unknown")])).toMatchObject({ confidence: "high", observedAt: null, observedAtMode: "unknown" });
    expect(consensusFor([q("alchemy-address", 1, 1, 100, "upstream"), q("alchemy-address", 1.001, 1, null, "unknown")])).toMatchObject({ observedAt: null, observedAtMode: "unknown" });
    expect(consensusFor([q("coingecko", 0.98, 1, 100, "upstream"), q("dexscreener", 1, 1, 100, "local_fetch")])).toMatchObject({ confidence: "low", selectedSource: "coingecko" });
    expect(consensusFor([q("curve-onchain", 1, 2, 100, "upstream", ["venue:bitstamp"]), q("bitstamp", 1.0005, 2, 100, "upstream", ["venue:bitstamp"])]))
      .toMatchObject({ confidence: "low", disagreeSources: [], lineageConflictSources: expect.arrayContaining([expect.stringMatching(/^(bitstamp|curve-onchain)$/)]) });
    expect(consensusFor([q("curve-oracle", 1, 2, 100, "upstream"), q("curve-onchain", 0.96, 2, 100, "upstream")])).toMatchObject({ selectedSource: "curve-onchain", price: 0.96, diagnosticPrices: { "curve-oracle": 1 } });
  });
});
