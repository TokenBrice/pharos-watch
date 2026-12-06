import { describe, it, expect } from "vitest";
import { aggregateChains, type ChainAggregatorInput } from "../chains/aggregator";
import { CLIENT_TRACKED_META_BY_ID } from "../stablecoins/client-registry";
import { evaluateReferenceAdmission } from "../reference-admission";
import { asRawDeviationBps } from "../../types/reference-admission";
import { TRACKED_STABLECOINS } from "../stablecoins/registry";
import { makeChainLeg } from "../../test-utils/stablecoin";

type PeggedAsset = ChainAggregatorInput["peggedAssets"][number];
const flatLeg = (v: number) => makeChainLeg(v, v, v, v);
const usdBucket = (v: number) => ({ peggedUSD: v });
const asset = (id: string, symbol: string, chainCirculating: PeggedAsset["chainCirculating"], over: Partial<PeggedAsset> = {}): PeggedAsset =>
  ({ id, symbol, price: 1, pegType: "peggedUSD", chainCirculating, ...over });

function makeInput(overrides: Partial<ChainAggregatorInput> = {}): ChainAggregatorInput {
  return {
    peggedAssets: [
      asset("usdt-tether", "USDT", { ethereum: makeChainLeg(300, 295, 280, 250), bsc: flatLeg(200) }, { name: "Tether" }),
      asset("usdc-circle", "USDC", { ethereum: makeChainLeg(250, 248, 240, 230) }, { name: "USD Coin", price: 0.999 }),
    ],
    safetyScores: { "usdt-tether": 75, "usdc-circle": 88 },
    pegRates: { peggedUSD: 1 },
    updatedAt: 1_752_560_000,
    ...overrides,
  };
}

const agg = (overrides: Partial<ChainAggregatorInput> = {}) => aggregateChains(makeInput(overrides));
const findChain = (r: ReturnType<typeof aggregateChains>, id: string) => r.chains.find((c) => c.id === id);

describe("aggregateChains", () => {
  it("preserves the complete chain metadata field contract in the compact list projection", () => {
    expect([...CLIENT_TRACKED_META_BY_ID.keys()]).toEqual(TRACKED_STABLECOINS.map((c) => c.id));
    for (const coin of TRACKED_STABLECOINS) {
      const projected = CLIENT_TRACKED_META_BY_ID.get(coin.id)!;
      expect(projected.flags.backing, `${coin.id}.backing`).toBe(coin.flags.backing);
      expect(projected.commodityOunces, `${coin.id}.commodityOunces`).toBe(coin.commodityOunces);
    }
  });

  it("aggregates chain totals and computes deltas", () => {
    const eth = findChain(agg(), "ethereum");
    expect(eth).toBeDefined();
    expect(eth).toMatchObject({ totalUsd: 550, stablecoinCount: 2 });
    expect(eth!.change24h).toBeCloseTo(7);
  });

  it("pairs 30d deltas only across assets with a previous-month value", () => {
    const result = agg({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: { current: 100 } }, { circulating: usdBucket(100), circulatingPrevMonth: null }),
        asset("usdc-circle", "USDC", { ethereum: { current: 50, circulatingPrevMonth: 40 } }, { circulating: usdBucket(50), circulatingPrevMonth: usdBucket(40) }),
      ],
    });
    const ethereum = findChain(result, "ethereum")!;
    expect(result.globalTotalUsd).toBe(150);
    expect(result.globalChange30dPct).toBeCloseTo(0.25);
    expect(ethereum.change30d).toBe(10);
    expect(ethereum.change30dPct).toBeCloseTo(0.25);
  });

  it("publishes the caller's source generation timestamp, never wall-clock time", () => {
    expect(agg({ updatedAt: 1_234_567 }).updatedAt).toBe(1_234_567);
  });

  it("applies one prev-month rule to chain and per-coin 30d deltas when duplicate labels resolve to one chain", () => {
    const result = agg({
      detailChainId: "ethereum",
      peggedAssets: [asset("usdt-tether", "USDT", { ethereum: { current: 100, circulatingPrevMonth: 50 }, Ethereum: { current: 20 } })],
    });
    expect(findChain(result, "ethereum")).toMatchObject({ change30d: null, change30dPct: null });
    expect(result.chainDetail?.coins[0]?.change30d).toBeNull();
  });

  it("keeps missing history unknown and pairs only known supply, including explicit zero", () => {
    const input = makeInput({
      detailChainId: "ethereum",
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: { current: 100 } }, { pegType: undefined }),
        asset("usdc-circle", "USDC", { ethereum: makeChainLeg(50, 0, 40, 25) }, { pegType: undefined }),
      ],
    });
    const allNullChanges = { change24h: null, change24hPct: null, change7d: null, change7dPct: null, change30d: null, change30dPct: null };
    const result = aggregateChains(input);
    expect(result.chains[0]).toMatchObject({ totalUsd: 150, change24h: 50, change7d: 10, change7dPct: 0.25, change30d: 25, change30dPct: 1 });
    expect(result.globalChange7dPct).toBe(0.25);
    expect(result.chainDetail?.coins[0]).toMatchObject(allNullChanges);
    expect(result.chainDetail?.coins[1]).toMatchObject({ change24h: 50, change7d: 10, change7dPct: 0.25 });

    const unknown = aggregateChains({ ...input, peggedAssets: input.peggedAssets.slice(0, 1) });
    expect(unknown.chains[0]).toMatchObject(allNullChanges);
    expect(unknown).toMatchObject({ globalChange24hPct: null, globalChange7dPct: null, globalChange30dPct: null });
  });

  it("never manufactures chain mints or redemptions from unavailable observations; numeric zero still counts", () => {
    const usdc = asset("usdc-circle", "USDC", { ethereum: { current: 50, circulatingPrevDay: 50 } }, { pegType: undefined });
    const run = (leg: NonNullable<PeggedAsset["chainCirculating"]>[string]) =>
      findChain(agg({ peggedAssets: [asset("usdt-tether", "USDT", { ethereum: leg }, { pegType: undefined }), usdc] }), "ethereum");
    expect(run({ current: null, circulatingPrevDay: 100 })).toMatchObject({ totalUsd: 50, change24h: 0, change24hPct: 0 });
    expect(run({ current: 150, circulatingPrevDay: null, circulatingPrevWeek: null, circulatingPrevMonth: null })).toMatchObject({ totalUsd: 200, change24h: 0 });
    expect(run({ current: 0, circulatingPrevDay: 100 })).toMatchObject({ totalUsd: 50, change24h: -100 });
  });

  it("excludes absent aggregate buckets from global supply while counting an observed zero", () => {
    const result = agg({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: { current: 100 } }, { pegType: undefined, circulating: {}, circulatingPrevDay: usdBucket(40) }),
        asset("usdc-circle", "USDC", {}, { pegType: undefined, circulating: usdBucket(0), circulatingPrevDay: usdBucket(20) }),
        asset("dai-makerdao", "DAI", { ethereum: { current: 60 } }, { pegType: undefined, circulating: usdBucket(60), circulatingPrevDay: usdBucket(60) }),
      ],
    });
    expect(result.globalTotalUsd).toBe(60);
    expect(result.globalChange24hPct).toBeCloseTo(-0.25);
  });

  it("pairs global production supply only with assets that have historical anchors", () => {
    const result = agg({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: { current: 100 } }, { pegType: undefined, circulating: usdBucket(100) }),
        asset("usdc-circle", "USDC", { ethereum: makeChainLeg(50, 40, 40, 40) }, {
          pegType: undefined, circulating: usdBucket(50), circulatingPrevDay: usdBucket(40), circulatingPrevWeek: usdBucket(40), circulatingPrevMonth: usdBucket(40),
        }),
      ],
    });
    expect(result).toMatchObject({ globalTotalUsd: 150, globalChange24hPct: 0.25, globalChange7dPct: 0.25, globalChange30dPct: 0.25 });
  });

  it.each([true, false])("keeps growth ratios unknown from observed zero baselines (aggregate supply: %s)", (aggregateSupply) => {
    const result = agg({
      detailChainId: "ethereum",
      peggedAssets: [asset("usdc-circle", "USDC", { ethereum: makeChainLeg(100, 0, 0, 0) }, {
        pegType: undefined,
        ...(aggregateSupply ? { circulating: usdBucket(100), circulatingPrevDay: usdBucket(0), circulatingPrevWeek: usdBucket(0), circulatingPrevMonth: usdBucket(0) } : {}),
      })],
    });
    const changes = { change24h: 100, change24hPct: null, change7d: 100, change7dPct: null, change30d: 100, change30dPct: null };
    expect(result.chains[0]).toMatchObject(changes);
    expect(result.chainDetail?.coins[0]).toMatchObject(changes);
    expect(result).toMatchObject({ globalChange24hPct: null, globalChange7dPct: null, globalChange30dPct: null });
  });

  it.each([true, false])("retains fully redeemed rows in paired history (aggregate supply: %s)", (aggregateSupply) => {
    const buckets = (c: number, p?: number) => aggregateSupply ? {
      circulating: usdBucket(c),
      ...(p === undefined ? {} : { circulatingPrevDay: usdBucket(p), circulatingPrevWeek: usdBucket(p), circulatingPrevMonth: usdBucket(p) }),
    } : {};
    const input = makeInput({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: makeChainLeg(0, 100, 100, 100) }, { pegType: undefined, ...buckets(0, 100) }),
        asset("usdc-circle", "USDC", { ethereum: flatLeg(50) }, { pegType: undefined, ...buckets(50, 50) }),
      ],
    });
    const result = aggregateChains(input);
    expect(result.chains[0]).toMatchObject({ totalUsd: 50, stablecoinCount: 1, change24h: -100, change7d: -100, change30d: -100 });
    expect(result.globalChange24hPct).toBeCloseTo(-100 / 150);
    expect(result.globalChange7dPct).toBeCloseTo(-100 / 150);
    expect(result.globalChange30dPct).toBeCloseTo(-100 / 150);

    input.peggedAssets[1] = asset("usdc-circle", "USDC", { ethereum: { current: 50 } }, { pegType: undefined, ...buckets(50) });
    const redeemed = aggregateChains(input);
    expect(redeemed.chains[0]).toMatchObject({ change24h: -100, change24hPct: -1, change7d: -100, change7dPct: -1, change30d: -100, change30dPct: -1 });
    expect(redeemed).toMatchObject({ globalChange24hPct: -1, globalChange7dPct: -1, globalChange30dPct: -1 });

    expect(aggregateChains({ ...input, peggedAssets: input.peggedAssets.slice(0, 1) }))
      .toMatchObject({ globalTotalUsd: 0, globalChange24hPct: -1, globalChange7dPct: -1, globalChange30dPct: -1 });

    input.peggedAssets[0] = asset("usdt-tether", "USDT", { ethereum: flatLeg(0) }, { pegType: undefined, ...buckets(0, 0) });
    const zero = aggregateChains(input);
    expect(zero.chains[0]).toMatchObject({ change24h: 0, change24hPct: 0, change7d: 0, change7dPct: 0, change30d: 0, change30dPct: 0 });
    expect(zero).toMatchObject({ globalChange24hPct: 0, globalChange7dPct: 0, globalChange30dPct: 0 });
  });

  it("sorts by totalUsd descending", () => {
    expect(agg().chains.map((c) => c.id)).toEqual(["ethereum", "bsc"]);
  });

  it("excludes chains with zero total supply", () => {
    expect(findChain(agg({ peggedAssets: [asset("usdt-tether", "USDT", { ethereum: flatLeg(100), bsc: flatLeg(0) })] }), "bsc")).toBeUndefined();
  });

  it("skips chains not in CHAIN_META", () => {
    expect(findChain(agg({ peggedAssets: [asset("usdt-tether", "USDT", { ethereum: flatLeg(50), "unknown-chain-xyz": flatLeg(50) })] }), "unknown-chain-xyz")).toBeUndefined();
  });

  it("computes globalTotalUsd across all chains", () => {
    expect(agg()).toMatchObject({ globalTotalUsd: 750, chainAttributedTotalUsd: 750, unattributedTotalUsd: 0 });
  });

  it("computes dominanceShare", () => {
    expect(findChain(agg(), "ethereum")!.dominanceShare).toBeCloseTo(550 / 750, 4);
  });

  it("uses all tracked supply for the global total while preserving chain-attributed supply", () => {
    const result = agg({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: makeChainLeg(300, 295, 280, 250), bsc: flatLeg(200) }, {
          name: "Tether", circulating: usdBucket(700), circulatingPrevDay: usdBucket(680), circulatingPrevWeek: usdBucket(650), circulatingPrevMonth: usdBucket(600),
        }),
        asset("usdc-circle", "USDC", { ethereum: makeChainLeg(250, 248, 240, 230) }, {
          name: "USD Coin", price: 0.999, circulating: usdBucket(300), circulatingPrevDay: usdBucket(290), circulatingPrevWeek: usdBucket(285), circulatingPrevMonth: usdBucket(260),
        }),
      ],
    });
    expect(result).toMatchObject({
      globalTotalUsd: 1000, chainAttributedTotalUsd: 750, unattributedTotalUsd: 250, attributionDiscrepancyUsd: -250, dominanceGeometryTotalUsd: 1000,
    });
    expect(result.globalChange7dPct).toBeCloseTo((1000 - 935) / 935, 4);
    expect(findChain(result, "ethereum")!.dominanceShare).toBeCloseTo(550 / 1000, 4);
  });

  it("publishes raw over-attribution as a signed discrepancy instead of capping chain shares", () => {
    const result = agg({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: { current: 90 } }, { circulating: usdBucket(60) }),
        asset("usdc-circle", "USDC", { base: { current: 60 } }, { circulating: usdBucket(40) }),
      ],
    });
    expect(result).toMatchObject({
      globalTotalUsd: 100, chainAttributedTotalUsd: 150, attributionDiscrepancyUsd: 50, unattributedTotalUsd: 0, dominanceGeometryTotalUsd: 150,
    });
    expect(result.chainAttributedTotalUsd).toBe(result.chains.reduce((sum, c) => sum + c.totalUsd, 0));
    expect(findChain(result, "ethereum")?.dominanceShare).toBeCloseTo(0.9);
    expect(findChain(result, "base")?.dominanceShare).toBeCloseTo(0.6);
    for (const c of result.chains) expect(c.totalUsd / result.dominanceGeometryTotalUsd!).toBeLessThanOrEqual(1);
  });

  it("discloses unobserved aggregate and chain supply instead of silently dropping it", () => {
    const result = agg({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: { current: 60 }, tron: { current: null } }, { circulating: usdBucket(100) }),
        asset("usdc-circle", "USDC", { ethereum: { current: null }, bsc: { current: 30 } }, { circulating: {} }),
      ],
    });
    expect(result.supplyCoverage).toEqual({
      aggregateUnavailableAssetCount: 1, chainUnavailableObservationCount: 2, chainIdsWithUnavailableObservations: ["ethereum", "tron"],
    });
    expect(findChain(result, "tron")).toBeUndefined();
    expect(findChain(result, "ethereum")).toMatchObject({ totalUsd: 60, unavailableSupplyObservationCount: 1 });
    expect(findChain(result, "bsc")?.unavailableSupplyObservationCount).toBe(0);
  });

  it("publishes unavailable totals and accounting as null, never a fabricated zero (K-029)", () => {
    const allNull = { globalTotalUsd: null, chainAttributedTotalUsd: null, unattributedTotalUsd: null, attributionDiscrepancyUsd: null, dominanceGeometryTotalUsd: null };
    expect(agg({ peggedAssets: [] })).toMatchObject({ ...allNull, chains: [] });
    expect(agg({ peggedAssets: [asset("usdt-tether", "USDT", {}, { pegType: undefined, circulating: {} })] })).toMatchObject(allNull);
    expect(agg({ peggedAssets: [asset("usdt-tether", "USDT", { ethereum: { current: Number.NaN } }, { pegType: undefined, circulating: usdBucket(-5) })] })).toMatchObject(allNull);
    expect(agg({ peggedAssets: [asset("usdt-tether", "USDT", { ethereum: { current: 0 } }, { pegType: undefined, circulating: usdBucket(0) })] }))
      .toMatchObject({ globalTotalUsd: 0, chainAttributedTotalUsd: 0, unattributedTotalUsd: 0, attributionDiscrepancyUsd: 0, dominanceGeometryTotalUsd: 0 });
    expect(agg({ peggedAssets: [asset("usdt-tether", "USDT", {}, { pegType: undefined, circulating: usdBucket(100) })] }))
      .toMatchObject({ ...allNull, globalTotalUsd: 100 });
    expect(agg({ peggedAssets: [asset("usdt-tether", "USDT", { ethereum: { current: 100 } }, { pegType: undefined, circulating: {} })] }))
      .toMatchObject({ globalTotalUsd: 100, chainAttributedTotalUsd: 100, unattributedTotalUsd: 0, attributionDiscrepancyUsd: 0, dominanceGeometryTotalUsd: 100 });
  });

  it("withholds shares over a zero global denominator while keeping raw over-attribution", () => {
    const result = agg({
      peggedAssets: [asset("usdt-tether", "USDT", { ethereum: { current: 100, circulatingPrevDay: 100 } }, { pegType: undefined, circulating: usdBucket(0) })],
    });
    expect(result).toMatchObject({
      globalTotalUsd: 0, chainAttributedTotalUsd: 100, attributionDiscrepancyUsd: 100,
      unattributedTotalUsd: 0, dominanceGeometryTotalUsd: 100, updatedAt: 1_752_560_000,
    });
    expect(findChain(result, "ethereum")?.dominanceShare).toBeNull();
  });

  it("keeps a full redemption numeric when a mixed cohort has unobserved members", () => {
    const result = agg({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: { current: 0, circulatingPrevDay: 50 } }, { pegType: undefined, circulating: usdBucket(0), circulatingPrevDay: usdBucket(50) }),
        asset("usdc-circle", "USDC", { ethereum: { current: null } }, { pegType: undefined, circulating: {} }),
      ],
    });
    expect(result).toMatchObject({
      chains: [], globalTotalUsd: 0, chainAttributedTotalUsd: 0, attributionDiscrepancyUsd: 0,
      globalChange24hPct: -1, supplyCoverage: { aggregateUnavailableAssetCount: 1, chainUnavailableObservationCount: 1 },
    });
  });

  it("includes the top stablecoins per chain by local supply", () => {
    expect(findChain(agg(), "ethereum")!.topStablecoins).toEqual([
      { id: "usdt-tether", symbol: "USDT", share: 300 / 550, supplyUsd: 300 },
      { id: "usdc-circle", symbol: "USDC", share: 250 / 550, supplyUsd: 250 },
    ]);
  });

  it("rewards diversified holdings with identical total supply and coin quality", () => {
    const input = makeInput({ safetyScores: { "usdt-tether": 80, "usdc-circle": 80 } });
    for (const c of input.peggedAssets) c.price = 1;
    const diversified = findChain(aggregateChains(input), "ethereum")!;
    input.peggedAssets[0].chainCirculating = { ethereum: { current: 550 } };
    input.peggedAssets[1].chainCirculating = { ethereum: { current: 0 } };
    const concentrated = findChain(aggregateChains(input), "ethereum")!;
    expect(diversified.totalUsd).toBe(concentrated.totalUsd);
    expect(diversified.healthFactors).toMatchObject({ concentration: 50, quality: concentrated.healthFactors.quality, pegStability: concentrated.healthFactors.pegStability });
    expect(concentrated.healthFactors.concentration).toBe(0);
    expect(diversified.healthScore).toBeGreaterThan(concentrated.healthScore!);
  });

  it("propagates independent safety-score and price deterioration into health", () => {
    const input = makeInput();
    const baseline = findChain(aggregateChains(input), "ethereum")!;
    const lowerQuality = findChain(aggregateChains({ ...input, safetyScores: { "usdt-tether": 20, "usdc-circle": 30 } }), "ethereum")!;
    expect(baseline).toMatchObject({ healthFactors: { quality: 81 }, healthBand: "healthy" });
    expect(lowerQuality).toMatchObject({ healthFactors: { quality: 25, pegStability: baseline.healthFactors.pegStability }, healthBand: "mixed" });
    expect(lowerQuality.healthScore).toBeLessThan(baseline.healthScore!);
    input.peggedAssets[0].price = 0.9;
    const depegged = findChain(aggregateChains(input), "ethereum")!;
    expect(depegged.healthFactors.quality).toBe(baseline.healthFactors.quality);
    expect(depegged.healthFactors.pegStability).toBeLessThan(baseline.healthFactors.pegStability!);
    expect(depegged.healthScore).toBeLessThan(baseline.healthScore!);
  });

  it("withholds composite health when rated supply is unavailable", () => {
    expect(findChain(agg({ safetyScores: {} }), "ethereum")).toMatchObject({ healthFactors: { quality: null }, healthScore: null, healthBand: null });
  });

  it("uses supplied legacy cohort rates only when the per-asset peg block is absent", () => {
    const input = makeInput({ pegRates: { peggedEUR: 1.1 } });
    const coin = input.peggedAssets[0];
    Object.assign(coin, { id: "eurc-circle", pegType: "peggedEUR", price: 1.1 });
    const cov = () => findChain(aggregateChains(input), "bsc")!.pegStabilityCoverage;
    expect(cov()).toMatchObject({ observedSupplyUsd: 200, observedScore: 100 });
    coin.currentPeg = { pegReference: null, pegReferenceUnavailable: true, currentPriceUnavailable: false };
    expect(cov()).toMatchObject({ observedSupplyUsd: 0, noPegReferenceSupplyUsd: 200 });
  });

  it("uses the legacy EUR rate only until the publisher explicitly withholds the reading", () => {
    const input = makeInput({
      peggedAssets: [asset("eurc-circle", "EURC", { ethereum: { current: 50_000_000 } }, { price: 1.078, pegType: "peggedEUR" })],
      safetyScores: { "eurc-circle": 90 }, pegRates: { peggedEUR: 1.1 },
    });
    expect(aggregateChains(input).chains[0]).toMatchObject({ healthFactors: { pegStability: 60 }, pegStabilityCoverage: { observedSupplyUsd: 50_000_000 } });
    input.peggedAssets[0].currentPeg = {
      currentDeviationBps: null, pegReference: { source: "fx", valueUsd: 1.1, contributorCount: 0, asOf: input.updatedAt },
      pegReferenceUnavailable: false, currentPriceUnavailable: false,
    };
    expect(aggregateChains(input).chains[0]).toMatchObject({ healthScore: null, pegStabilityCoverage: { observedSupplyUsd: 0, eligibleSupplyUsd: 50_000_000 } });
  });

  it("keeps held allocations in the peg denominator and releases the composite on matching admission", () => {
    const observe = (date: string, legacy = false) => {
      const observedAt = Date.parse(date) / 1000;
      const deviation = asRawDeviationBps(-900);
      const verdict = evaluateReferenceAdmission({
        kind: "fx", observation: { pegKey: "peggedEUR", usdPerUnit: 1.1, source: "openExchangeRates", cadence: "intraday", observedAtSec: observedAt },
        quoteObservedAtSec: observedAt, decisionAtSec: observedAt, rawDeviationBps: deviation, preCloseUsdPerUnit: 1.09,
      });
      const input = makeInput();
      input.peggedAssets[0] = asset("eurc-circle", "EURC", { ethereum: { current: 300 } }, {
        pegType: "peggedEUR", price: 1.001, priceSource: "coingecko", priceObservedAt: observedAt, priceObservedAtMode: "upstream",
        currentPeg: {
          pegReference: { source: "fx", valueUsd: 1.1, contributorCount: 0, asOf: observedAt },
          pegReferenceUnavailable: !legacy && verdict.status !== "admitted", currentPriceUnavailable: false,
          ...(!legacy && { referenceAdmission: verdict, admittedDeviationBps: verdict.status === "admitted" ? deviation : null }),
        },
      });
      input.peggedAssets[1].price = 1;
      return findChain(aggregateChains({ ...input, updatedAt: observedAt, safetyScores: { "eurc-circle": 75, "usdc-circle": 88 } }), "ethereum")!;
    };
    const [held, admitted, legacy] = [observe("2026-11-14T15:00:00Z"), observe("2026-11-13T15:00:00Z"), observe("2026-11-14T15:00:00Z", true)];
    expect(legacy.healthScore).toBe(admitted.healthScore);
    expect(legacy.pegStabilityCoverage).toEqual(admitted.pegStabilityCoverage);
    expect(held).toMatchObject({
      healthFactors: { pegStability: 100 }, healthScore: null, healthBand: null,
      pegStabilityCoverage: { status: "partial", observedSupplyUsd: 250, eligibleSupplyUsd: 550, noPegReferenceSupplyUsd: 300, neutralImputedSupplyUsd: 0, observedScore: 100 },
    });
    expect(admitted.pegStabilityCoverage).toMatchObject({ status: "complete", observedSupplyUsd: 550, eligibleSupplyUsd: 550, noPegReferenceSupplyUsd: 0 });
    expect(admitted.healthFactors.pegStability).toBeLessThan(100);
    expect(admitted.healthScore).not.toBeNull();
  });

  it("keeps nominal-only supply unobserved and mixed nominal supply in the peg denominator", () => {
    const input = makeInput();
    Object.assign(input.peggedAssets[0], { priceSource: "protocol-par", priceObservedAtMode: "nominal_reference" });
    const result = aggregateChains(input);
    expect(findChain(result, "bsc")).toMatchObject({
      healthFactors: { pegStability: null }, healthScore: null,
      pegStabilityCoverage: { status: "unavailable", eligibleSupplyUsd: 200, observedSupplyUsd: 0, noUsablePriceSupplyUsd: 200 },
    });
    expect(findChain(result, "ethereum")).toMatchObject({
      healthFactors: { pegStability: 98 }, healthScore: null, healthBand: null,
      pegStabilityCoverage: { status: "partial", eligibleSupplyUsd: 550, observedSupplyUsd: 250, noUsablePriceSupplyUsd: 300 },
    });
  });

  it("excludes NAV tokens from peg deviation and its coverage universe", () => {
    const navAsset = asset("usdy-ondo-finance", "USDY", { ethereum: { current: 900_000_000 } }, {
      name: "Ondo US Dollar Yield", price: 1.15, priceSource: "coingecko", priceObservedAtMode: "upstream",
    });
    const ethereum = findChain(agg({
      peggedAssets: [asset("usdc-circle", "USDC", { ethereum: { current: 26_000_000_000 } }, { name: "USD Coin", priceSource: "coingecko", priceObservedAtMode: "upstream" }), navAsset],
      safetyScores: { "usdc-circle": 88, "usdy-ondo-finance": 85 },
    }), "ethereum")!;
    expect(ethereum).toMatchObject({ healthFactors: { pegStability: 100 }, pegStabilityCoverage: { status: "complete", observedSupplyUsd: 26_000_000_000, observedScore: 100 } });
    expect(ethereum.healthScore).not.toBeNull();

    const plume = findChain(agg({
      peggedAssets: [{ ...navAsset, chainCirculating: { plume: { current: 120_000_000 } } }],
      safetyScores: { "usdy-ondo-finance": 85 },
    }), "plume")!;
    expect(plume).toMatchObject({ healthFactors: { pegStability: null }, pegStabilityCoverage: { status: "unavailable" }, healthScore: null, healthBand: null });
  });

  it("publishes the composite at 95%+ partial peg coverage and withholds it below (DEC-04 owner threshold)", () => {
    const withUnpriced = (observedUsd: number, unpricedUsd: number) => findChain(agg({
      peggedAssets: [
        asset("usdt-tether", "USDT", { ethereum: { current: observedUsd } }),
        asset("tiny-unpriced", "TINY", { ethereum: { current: unpricedUsd } }, { price: null }),
      ],
      safetyScores: { "usdt-tether": 75, "tiny-unpriced": 60 },
    }), "ethereum")!;

    const ethereumShaped = withUnpriced(148_694_100_000, 5_900_000);
    expect(ethereumShaped.pegStabilityCoverage).toMatchObject({ status: "partial", noUsablePriceSupplyUsd: 5_900_000 });
    expect(ethereumShaped.pegStabilityCoverage!.coverage).toBeCloseTo(0.99996, 5);
    expect(ethereumShaped.healthScore).toEqual(expect.any(Number));
    expect(ethereumShaped.healthBand).not.toBeNull();

    const hemiShaped = withUnpriced(159, 841);
    expect(hemiShaped.healthFactors.quality).not.toBeNull();
    expect(hemiShaped).toMatchObject({ healthFactors: { pegStability: 100 }, pegStabilityCoverage: { status: "partial", coverage: 0.159 }, healthScore: null, healthBand: null });
  });

  it("publishes NR factor and composite when every price is missing", () => {
    const input = makeInput();
    for (const c of input.peggedAssets) c.price = null;
    const eth = findChain(aggregateChains(input), "ethereum")!;
    expect(eth).toMatchObject({ healthFactors: { pegStability: null }, healthScore: null, healthBand: null });
    expect(eth.pegStabilityCoverage).toEqual({
      status: "unavailable", observedSupplyUsd: 0, eligibleSupplyUsd: 550, coverage: 0,
      noUsablePriceSupplyUsd: 550, noPegReferenceSupplyUsd: 0, neutralImputedSupplyUsd: 0, observedScore: null,
    });
  });

  it("keeps the fixed USD reference when the published quote is unavailable", () => {
    const supplyUsd = 100_000_000;
    const { chains: [chain] } = agg({
      peggedAssets: [asset("usdc-circle", "USDC", { ethereum: { current: supplyUsd } }, {
        price: null, currentPeg: { currentDeviationBps: null, pegReference: null, pegReferenceUnavailable: true, currentPriceUnavailable: true },
      })],
    });
    expect(chain.pegStabilityCoverage).toMatchObject({ noUsablePriceSupplyUsd: supplyUsd, noPegReferenceSupplyUsd: 0, observedSupplyUsd: 0, observedScore: null });
    expect(chain.healthFactors.pegStability).toBeNull();
  });

  it("assigns tier 1 chain environment to ethereum", () => {
    const eth = findChain(agg(), "ethereum")!;
    expect(eth.healthFactors.chainEnvironment).toBe(100);
    expect(eth.chainEnvironmentEvidence).toEqual({ source: "pharos-chain-tier", score: 100, resilienceTier: 1 });
  });

  it("uses L2BEAT chain environment scoring for matched chains", () => {
    const base = findChain(agg({
      peggedAssets: [asset("usdc-circle", "USDC", { base: flatLeg(100) })],
      safetyScores: { "usdc-circle": 88 },
    }), "base")!;
    expect(base.healthFactors.chainEnvironment).toBe(82);
    expect(base.chainEnvironmentEvidence).toMatchObject({
      source: "l2beat", projectId: "base", stage: "Stage 1", stageScore: 80, riskScore: 84, score: 82,
      snapshot: { source: "https://l2beat.com/api/scaling/summary", fetchedAt: "2026-06-12" },
    });
  });

  it("resolves DL chain names to CHAIN_META IDs", () => {
    const result = agg({
      peggedAssets: [asset("usdt-tether", "USDT", { BSC: makeChainLeg(100, 90, 80, 70), Ethereum: makeChainLeg(200, 190, 180, 170) })],
    });
    expect(result.chains).toHaveLength(2);
    expect(findChain(result, "bsc")).toMatchObject({ totalUsd: 100 });
    expect(findChain(result, "ethereum")).toMatchObject({ totalUsd: 200 });
  });

  it("excludes unclassified coins from backing distribution used in health score", () => {
    const result = agg({
      peggedAssets: [
        asset("dai-makerdao", "DAI", { ethereum: flatLeg(500) }),
        asset("unknown-coin", "UNK", { ethereum: flatLeg(500) }),
      ],
      safetyScores: { "dai-makerdao": 60 },
    });
    expect(findChain(result, "ethereum")!.healthFactors.backingDiversity).toBe(0);
  });

  it("deduplicates alias chains (hyperliquid)", () => {
    const hl = agg({ peggedAssets: [asset("usdt-tether", "USDT", { hyperliquid: flatLeg(60), "hyperliquid-l1": flatLeg(40) })] })
      .chains.filter((c) => c.name === "Hyperliquid L1");
    expect(hl).toHaveLength(1);
    expect(hl[0].totalUsd).toBe(100);
  });
});
