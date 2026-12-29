import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import { cleanupStaging, upsertStagedPools } from "../../dex-discovery/persistence";
import { mergeStagedPools } from "../staging-merge";
import { processPoolMetrics } from "../process-pools";
import { captureObservedPoolPrices } from "../price-refresh";
import {
  buildDexPriceObservationsFromRetainedPools, netGlobalCurveBaseLpOverlap,
  accumulateGlobalAggregate, type GlobalPoolAggregateEntry,
} from "../scoring-helpers";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { createConcentratedFeeTierIndex, createKnownPoolIdentityIndex } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { computeUniswapV4PoolId, UNISWAP_V4_HOOK_FREE_ADDRESS } from "../../measured-execution/uniswap-v4";
import { CURVE_CHAINS, UNIV3_SUBGRAPHS, UNISWAP_V4_SUBGRAPHS } from "../constants";
import { buildCurveLookups } from "../fetch-primary";
import { fetchUniV3Data, fetchUniswapV4Data } from "../subgraph-source-families";
import {
  accumulateNativeScoringPools, boundNativeScoringPools, type NativePoolCandidate, type NativeScoringPool,
} from "../native-scoring-pools";
import { applyCompletedDays, applyCurveBulkVolume, populateNativeVolume } from "../native-pool-volume";
import { buildStagedPoolWriteback } from "../staged-pool-writeback";
import { getRegistryPriceObservedAt, getRegistryVolumeObservedAt, hasVerifiedRegistryReserves } from "../registry-writeback-evidence";
import type { SourcePoolGraph } from "../types";

const fixtures = setupSqliteFixtures(afterEach);
const now = Math.floor(Date.now() / 1000);
const end = Math.floor(now / DAY_SECONDS) * DAY_SECONDS;
const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const usdt = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const address = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
const usdcId = "usdc-circle";
const usdtId = "usdt-tether";
const chainAddressToId = new Map([[`ethereum:${usdc}`, usdcId], [`ethereum:${usdt}`, usdtId]]);
const stablecoinPriceById = new Map([[usdcId, 1], [usdtId, 1]]);
const symbolToChainScopedIds = new Map<string, Map<string, string[]>>();
const curve = {
  address: address(42), amplificationCoefficient: "500", registryId: "factory-stable-ng", usdTotal: 200_000,
  creationTs: now - 100 * DAY_SECONDS, isMetaPool: false,
  coins: [
    { symbol: "USDC", address: usdc, poolBalance: "120000000000", decimals: "6", usdPrice: 1 },
    { symbol: "USDT", address: usdt, poolBalance: "80000000000", decimals: "6", usdPrice: 1 },
  ],
};
const readCurve = (poolData: unknown[]) =>
  buildCurveLookups([{ success: true, generatedTimeMs: Date.now(), data: { poolData } }], new Map(), symbolToChainScopedIds, chainAddressToId);

async function bound(candidates: NativePoolCandidate[], belowFloorKeys?: Map<string, number>) {
  return boundNativeScoringPools({
    candidates, belowFloorKeys, chainAddressToId, stablecoinPriceById, db: makeNoopD1(), deadlineMs: Date.now() + 10_000,
  });
}

function score(pools: NativeScoringPool[]) {
  const metrics = new Map<string, SourcePoolGraph>();
  const known = createKnownPoolIdentityIndex();
  accumulateNativeScoringPools({
    pools, chainAddressToId, stablecoinPriceById, symbolToChainScopedIds, measuredTargetCapturedAt: now,
    metrics, known, fees: createConcentratedFeeTierIndex(),
  });
  return { known, metrics, entries: metrics.get(usdcId)?.pools ?? [] };
}

const v3 = {
  id: address(1), feeTier: "100", liquidity: "123456", createdAtTimestamp: String(now - 60 * DAY_SECONDS),
  token0: { id: usdc, symbol: "USDC", decimals: "6" }, token1: { id: usdt, symbol: "USDT", decimals: "6" },
  totalValueLockedToken0: "100000", totalValueLockedToken1: "100000", totalValueLockedUSD: "200000",
  token0Price: "1", token1Price: "1",
};
const primaryPool = {
  pool: "d0c42a48-871a-4e83-9ef2-b3f60b3e0e90", chain: "ethereum", project: "uniswap-v3",
  symbol: "USDC-USDT", poolMeta: "0.049%", underlyingTokens: [usdc, usdt], tvlUsd: 200_000,
  volumeUsd1d: 40_000, volumeUsd7d: 280_000, stablecoin: true, apy: 1, apyReward: 0, apyBase: 1,
  sigma: 0, exposure: "multi", count: 100,
};
const primaryInput = {
  dexProjects: new Set(["curve", "uniswap-v3"]), chainAddressToId, symbolToChainScopedIds,
  curvePoolMap: new Map(), uniV3PoolFees: new Map(), uniV3SymbolFees: new Map(), volumeObservedAtSec: now,
};
const v4 = {
  ...v3, id: computeUniswapV4PoolId({
    currency0: usdc, currency1: usdt, feePips: 100, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
  }), hooks: UNISWAP_V4_HOOK_FREE_ADDRESS, tickSpacing: "1",
};
const days = Array.from({ length: 7 }, (_, i) => ({ date: end - (7 - i) * DAY_SECONDS, volume: i * 100 }));
const meta = { block: { timestamp: Math.max(end, now - 5) } };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("native primary inventory", () => {
  it("keeps exact Curve identity, ordered reserves, asymmetric balances, maturity and the original clocks", async () => {
    const result = await readCurve([curve, { ...curve }]);
    expect(result.nativeCandidates).toHaveLength(1);
    expect(result.nativeCandidates![0]).toMatchObject({ balances: [120_000, 80_000], tokens: [{ address: usdc }, { address: usdt }] });
    expect(result.priceObservations.get(usdcId)?.[0]).toMatchObject({ observedAt: null, sourceFamily: "dl" });
    const pools = await bound(result.nativeCandidates!);
    applyCurveBulkVolume(pools, { success: true, generatedTimeMs: (now - 80) * 1000,
      data: { pools: [{ address: curve.address.toUpperCase(), volumeUSD: 0 }] } }, now * 1000);
    applyCompletedDays(pools[0]!, days, end);
    const { metrics, entries, known } = score(pools);
    expect(known.exactKeys.has(`ethereum:${curve.address}`)).toBe(true);
    expect(entries[0]).toMatchObject({
      poolId: `ethereum:${curve.address}`, project: "curve", source: "direct_api", reserveVerified: true,
      poolType: "curve-stableswap-high-a", tvlUsd: 200_000, priceObservedAt: null,
      extra: { amplificationCoefficient: 500, balanceRatio: 0.67, maturityDays: 100, registryId: "factory-stable-ng" },
      volumeReading: { volume24hUsd: 0, observedAtSec: now - 80, volume7dUsd: 2100, volume7dObservedAtSec: end },
    });
    expect(metrics.get(usdtId)?.pools[0]?.extra?.balanceRatio).toBe(1);
    const row = buildStagedPoolWriteback(metrics, now).pools[0]!;
    expect(hasVerifiedRegistryReserves(row)).toBe(true);
    expect(getRegistryPriceObservedAt(row)).toBeNull();
    expect(getRegistryVolumeObservedAt(row)).toBe(now - 80);
  });

  it("requires a successful, fresh Curve census independently of the price clock", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    for (const evidence of [
      { success: true }, { success: false, generatedTimeMs: now * 1000 }, { generatedTimeMs: now * 1000 },
      ...[1, NaN, Infinity, (now - DEX_FRESHNESS_SEC - 1) * 1000, now * 1000 + 1].map((generatedTimeMs) =>
        ({ success: true, generatedTimeMs })),
    ]) {
      const result = await buildCurveLookups([{ ...evidence, data: { poolData: [curve] } }],
        new Map(), symbolToChainScopedIds, chainAddressToId);
      expect(result.nativeCandidates).toEqual([]);
    }
  });

  it("retains matched Curve DL marks without promoting Curve or assumed-dollar V3 fallbacks", async () => {
    const lookups = await readCurve([curve]);
    mockFetch([{ match: "gateway.thegraph.com", respond: async (request) => ({
      body: { data: { _meta: meta, pools: request.url.endsWith(UNIV3_SUBGRAPHS.ethereum) ? [v3] : [], liquidityPools: [] } },
    }) }]);
    const uni = await fetchUniV3Data("key", symbolToChainScopedIds, chainAddressToId);
    const { metrics } = processPoolMetrics({ ...primaryInput, curvePoolMap: lookups.curvePoolMap, pools: [
      { ...primaryPool, pool: curve.address, project: "curve" }, { ...primaryPool, pool: v3.id },
    ] });
    const pools = metrics.get(usdcId)!.pools;
    const observations = [...lookups.priceObservations.get(usdcId)!, ...uni.uniV3PriceObs.get(usdcId)!];
    expect(pools).toHaveLength(2);
    expect(observations.map((o) => o.poolKey).sort()).toEqual(pools.map((pool) => pool.poolId).sort());
    const priceObservations = new Map([[usdcId, observations]]);
    const curveRow = pools.find((pool) => pool.project === "curve")!;
    expect(curveRow).toMatchObject({ price: 1, priceObservedAt: null, source: "dl",
      extra: { measurement: { priceMeasured: true } } });
    expect(curveRow.priceSource).toBeUndefined();
    expect(buildDexPriceObservationsFromRetainedPools(new Map([[usdcId, pools]]), priceObservations).get(usdcId))
      .toMatchObject([{ poolKey: curveRow.poolId, price: 1, observedAt: null, sourceFamily: "dl" }]);
    const unmatched = processPoolMetrics({ ...primaryInput, pools: [
      { ...primaryPool, pool: curve.address, project: "curve" }, { ...primaryPool, pool: v3.id },
    ] }).metrics.get(usdcId)!.pools;
    expect(buildDexPriceObservationsFromRetainedPools(new Map([[usdcId, unmatched]]), priceObservations).size).toBe(0);
    expect(captureObservedPoolPrices({ metrics, priceObservations }, now - 60).size).toBe(0);
  });

  it.each([
    { success: false, generatedTimeMs: Date.now(), verified: false },
    { success: true, generatedTimeMs: 1000, verified: false },
    { success: true, generatedTimeMs: Date.now(), verified: true },
  ])("requires successful, fresh full-mode Curve reserve proof through writeback ($success, $generatedTimeMs)", async ({
    success, generatedTimeMs, verified,
  }) => {
    const quiet = { ...curve, usdTotal: 20e6, coins: curve.coins.map((coin) => ({ ...coin, poolBalance: "10000000000000" })) };
    const { curvePoolMap } = await buildCurveLookups([{ success, generatedTimeMs, data: { poolData: [quiet] } }],
      new Map(), symbolToChainScopedIds, chainAddressToId);
    const { metrics } = processPoolMetrics({ ...primaryInput, curvePoolMap, pools: [{
      ...primaryPool, pool: curve.address, project: "curve", tvlUsd: 20e6, volumeUsd1d: 0,
    }] });
    const pool = metrics.get(usdcId)!.pools[0]!;
    expect(pool.tvlUsd).toBe(20e6);
    expect(pool.reserveVerified === true).toBe(verified);
    const rows = buildStagedPoolWriteback(metrics, now).pools;
    expect(rows).toHaveLength(2);
    expect(rows.map(hasVerifiedRegistryReserves)).toEqual([verified, verified]);
  });

  it.each([[600, "300000000"], [0, "0"], [200_000, "0"]] as const)(
    "retains only the exact negative for a complete $%d Curve report with raw balances %s", async (usdTotal, poolBalance) => {
      const dust = { ...curve, usdTotal, coins: curve.coins.map((coin) => ({ ...coin, poolBalance })) };
      const result = await readCurve([dust]);
      expect(result.nativeCandidates).toEqual([]);
      expect([...result.belowFloorKeys!.keys()]).toEqual([`ethereum:${curve.address}`]);
      for (const rows of [[dust, curve], [curve, dust], [{ ...dust, coins: [dust.coins[0], { ...dust.coins[1], poolBalance: null }] }]]) {
        const quarantined = await readCurve(rows);
        expect(quarantined.belowFloorKeys?.size).toBe(0);
        expect(quarantined.nativeCandidates).toEqual([]);
      }
      // A stale usdTotal: 0 on a >=$10k pool with live reserves must not emit a false veto.
      const zeroReported = await readCurve([{ ...curve, usdTotal: 0 }]);
      expect(zeroReported.nativeCandidates).toEqual([]);
      expect(zeroReported.belowFloorKeys?.size).toBe(0);
      // A real $6k Curve pool records its live reserve total so honest <$10k fallback rows survive.
      const small = await readCurve([{ ...curve, usdTotal: 6_000, coins: curve.coins.map((c) => ({ ...c, poolBalance: "3000000000" })) }]);
      expect(small.belowFloorKeys?.get(`ethereum:${curve.address}`)).toBe(6_000);
    },
  );

  it("keeps agreeing full-mode marks when a missing registry prevents native admission", async () => {
    const unregistered = { ...curve, registryId: undefined };
    for (const rows of [[curve, unregistered], [unregistered, curve]]) {
      const result = await readCurve(rows);
      expect(result.nativeCandidates).toEqual([]);
      expect(result.curvePoolMap.get(`ethereum:${curve.address}`)?.tokenPrices[usdcId]).toBe(1);
    }
  });

  it.each([
    { scenario: "complete aliases", registryId: curve.registryId, middle: [] },
    { scenario: "missing registry", registryId: undefined, middle: [] },
    { scenario: "intervening incomplete row", registryId: curve.registryId,
      middle: [{ ...curve, coins: [curve.coins[0], { ...curve.coins[1], poolBalance: null }] }] },
    { scenario: "intervening malformed row", registryId: curve.registryId, middle: [{ ...curve, coins: [] }] },
  ])("rejects conflicting Curve marks in both orders with $scenario", async ({ registryId, middle }) => {
    // The two sets of marks imply the same total USD value.
    const other = { ...curve, registryId,
      coins: curve.coins.map((coin, i) => ({ ...coin, usdPrice: i === 0 ? 1.02 : 0.97 })) };
    for (const rows of [[curve, ...middle, other], [other, ...middle, curve]]) {
      const result = await readCurve(rows);
      const { metrics } = processPoolMetrics({ ...primaryInput, ...result, pools: [
        { ...primaryPool, pool: curve.address, project: "curve" },
      ] });
      expect(metrics.get(usdcId)?.pools.map((pool) => pool.price)).toEqual([undefined]);
      expect(result.nativeCandidates).toEqual([]);
      expect(result.curvePoolMap.size).toBe(0);
      expect(result.priceObservations.size).toBe(0);
      expect([...result.curvePoolCandidatesByFingerprint.values()].flat()).toEqual([]);
      expect(result.belowFloorKeys?.size).toBe(0);
    }
  });

  it("vetoes remembered $200k inventory when complete current reserves cap it to $600", async () => {
    const { db } = fixtures.open();
    const candidates = (await readCurve([curve])).nativeCandidates!;
    const { metrics } = score(await bound(candidates));
    await upsertStagedPools(db, buildStagedPoolWriteback(metrics, now - 300).pools);
    const belowFloorKeys = new Map<string, number>();
    const dust = { ...candidates[0]!, balances: [300, 300] };
    expect(await bound([{ ...dust, balances: [NaN, 300] }], belowFloorKeys)).toEqual([]);
    expect(belowFloorKeys.size).toBe(0);
    expect(await bound([dust], belowFloorKeys)).toEqual([]);
    expect([...belowFloorKeys.entries()]).toEqual([[`ethereum:${curve.address}`, 600]]);
    for (const admit of [undefined, () => true]) {
      const out = new Map<string, SourcePoolGraph>();
      const result = await mergeStagedPools(db, out, createKnownPoolIdentityIndex(), now, chainAddressToId,
        undefined, undefined, undefined, undefined, undefined, undefined, now, { belowFloorKeys, admit });
      expect(result).toMatchObject({ mergedCount: 0, skippedCount: 2 });
      expect(out.size).toBe(0);
    }
  });

  it("nets a capped LUSD/3Crv LP leg once after dual-registry admission and cleanup", async () => {
    const { db } = fixtures.open();
    const lusd = "0x5f98805a4e8be255a32880fdec7f6728c6568ba0";
    const lp = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
    const base = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
    const metapool = {
      ...curve, address: "0xed279fdd11ca84beef15af5d39bb4d4bee23f0ca", registryId: "main",
      isMetaPool: true, basePoolAddress: base, usdTotal: 1_000_000,
      coins: [
        { symbol: "LUSD", address: lusd, poolBalance: "100000000000000000000000", decimals: "18", usdPrice: 1 },
        { symbol: "3Crv", address: lp, poolBalance: "900000000000000000000000", decimals: "18", usdPrice: 1, isBasePoolLpToken: true },
      ],
    };
    const ids = new Map([[`ethereum:${lusd}`, "lusd-liquity"]]);
    const prices = new Map([["lusd-liquity", 1]]);
    const result = await buildCurveLookups([{ success: true, generatedTimeMs: Date.now(),
      data: { poolData: [metapool, { ...metapool, registryId: "factory" }] } }], new Map(), symbolToChainScopedIds, ids);
    expect(result.nativeCandidates).toHaveLength(1);
    const alias = result.nativeCandidates![0]!;
    if (alias.protocol !== "curve") throw new Error("expected Curve");
    result.nativeCandidates!.push({ ...alias, curve: { ...alias.curve, registryId: "main" } });
    mockFetch([{ match: "coins.llama.fi", body: { coins: { [`ethereum:${lp}`]: { price: 0.2, timestamp: now, confidence: 1 } } } }]);
    const pools = await boundNativeScoringPools({ candidates: result.nativeCandidates!, chainAddressToId: ids,
      stablecoinPriceById: prices, db, deadlineMs: Date.now() + 10_000 });
    const metrics = new Map<string, SourcePoolGraph>();
    accumulateNativeScoringPools({ pools, metrics, chainAddressToId: ids, stablecoinPriceById: prices,
      symbolToChainScopedIds, measuredTargetCapturedAt: now, known: createKnownPoolIdentityIndex(), fees: createConcentratedFeeTierIndex() });
    const row = metrics.get("lusd-liquity")!.pools[0]!;
    expect(row).toMatchObject({ tvlUsd: 280_000, curveBasePoolOverlap: { lpLegTvlUsd: 180_000 } });
    await upsertStagedPools(db, buildStagedPoolWriteback(metrics, now).pools);
    const later = now + 5 * 3600;
    expect((await cleanupStaging(db, later)).error).toBeNull();
    metrics.clear();
    await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), later, ids,
      undefined, undefined, undefined, undefined, undefined, undefined, later);
    const replayed = metrics.get("lusd-liquity")!.pools[0]!;
    const seen = new Map<string, GlobalPoolAggregateEntry>();
    const protocols = {}, chains = {};
    const basePool = { ...row, poolId: `ethereum:${base}`, tvlUsd: 2_000_000, curveBasePoolOverlap: undefined };
    accumulateGlobalAggregate([replayed, basePool], protocols, chains, new Set(), seen);
    expect(netGlobalCurveBaseLpOverlap(seen, protocols, chains)).toBe(180_000);
  });

  it("quarantines conflicting physical aliases, broken pools, incomplete valuations and dust", async () => {
    for (const other of [{ ...curve, usdTotal: 55_000 }, { ...curve, isBroken: true }, { ...curve, coins: [] },
      { ...curve, registryId: "main" }, { ...curve, registryId: "factory-crypto" },
      { ...curve, isMetaPool: true }, { ...curve, creationTs: now }, { ...curve, amplificationCoefficient: "501" },
      { ...curve, coins: [...curve.coins].reverse() }, { ...curve, coins: [curve.coins[0], { ...curve.coins[1], poolBalance: "80000000001" }] }]) {
      expect((await readCurve([curve, other])).nativeCandidates).toHaveLength(0);
      expect((await readCurve([other, curve])).nativeCandidates).toHaveLength(0);
    }
    const incomplete = { ...curve, coins: [curve.coins[0], { ...curve.coins[1], usdPrice: null }] };
    expect((await readCurve([incomplete, { ...curve, address: address(43), usdTotal: 9_999 }])).nativeCandidates).toHaveLength(0);
    const lite = CURVE_CHAINS.indexOf("monad");
    const payloads = Array.from({ length: CURVE_CHAINS.length }, (_, index) =>
      index === lite ? { data: { poolData: [incomplete] } } : null);
    expect(lite).toBeGreaterThan(0);
    expect((await buildCurveLookups(payloads, new Map(), new Map(), new Map([[`monad:${usdc}`, usdcId]]))).nativeCandidates).toEqual([]);
  });

  it.each([["factory", "499", "curve-stableswap", 0.85], ["factory-tricrypto", "600", "curve-cryptoswap", 0.5]] as const)(
    "preserves the %s multiplier", async (registryId, amplificationCoefficient, poolType, multiplier) => {
      const result = await readCurve([{ ...curve, registryId, amplificationCoefficient }]);
      const { metrics } = score(await bound(result.nativeCandidates!));
      expect(metrics.get(usdtId)?.pools[0]).toMatchObject({ poolType, extra: { qualityAdjustedTvl: multiplier * 200_000 } });
    },
  );

  it("ignores invalid, conflicting and future bulk readings without substituting a measured zero", async () => {
    const pools = await bound((await readCurve([curve])).nativeCandidates!);
    for (const rows of [[-1], [90, 99], [null], ["10"]]) {
      applyCurveBulkVolume(pools, { success: true, generatedTimeMs: now * 1000,
        data: { pools: rows.map((volumeUSD) => ({ address: curve.address, volumeUSD })) } }, now * 1000);
    }
    applyCurveBulkVolume(pools, { success: true, generatedTimeMs: now * 1000 + 1,
      data: { pools: [{ address: curve.address, volumeUSD: 1 }] } }, now * 1000);
    expect(pools[0]!.volumeReading.volume24hUsd).toBeNull();
    for (const incomplete of [days.slice(1), [...days, days[0]!], [...days, { ...days[0]!, volume: -1 }]]) {
      applyCompletedDays(pools[0]!, incomplete, end);
      expect(pools[0]!.volumeReading).toMatchObject({ volume24hUsd: 600, volume7dUsd: null, volume7dObservedAtSec: null });
    }
  });

  it("uses only fresh V3 pages, exact fee pips and the indexed price clock, keeping BSC execution-only", async () => {
    const rows = [100, 500, 3000].map((fee, i) => ({ ...v3, id: address(i + 1), feeTier: String(fee) }));
    mockFetch([{ match: "gateway.thegraph.com", respond: async (request) => {
      const live = request.url.endsWith(UNIV3_SUBGRAPHS.ethereum) || request.url.endsWith(UNIV3_SUBGRAPHS.bsc);
      return { body: { data: { _meta: live ? meta : null,
        pools: [...rows, { ...v3, id: address(4), liquidity: "0" }, { ...v3, id: address(5), totalValueLockedToken0: "-2" }],
        liquidityPools: [] } } };
    } }]);
    const tracked = new Map(chainAddressToId);
    tracked.set(`bsc:${usdc}`, usdcId);
    tracked.set(`base:${usdc}`, usdcId);
    const result = await fetchUniV3Data("key", symbolToChainScopedIds, tracked);
    expect(result.nativeCandidates).toHaveLength(3);
    expect([...result.uniV3ExecutionCandidates.values()].flat().some((p) => p.chain === "bsc")).toBe(true);
    expect(result.uniV3PriceObs.get(usdcId)?.find((obs) => obs.chain === "ethereum"))
      .toMatchObject({ sourceFamily: "dl", observedAt: meta.block.timestamp });
    const pools = await bound(result.nativeCandidates!);
    const { entries, metrics } = score(pools);
    expect(entries.map((entry) => [entry.source, entry.feeTierPips, entry.extra?.qualityAdjustedTvl])).toEqual([
      ["direct_api", 100, 220_000], ["direct_api", 500, 170_000], ["direct_api", 3000, 80_000],
    ]);
    expect(entries.every((entry) => entry.extra?.maturityDays === 60 && entry.reserveVerified === true)).toBe(true);
    const stored = buildStagedPoolWriteback(metrics, now).pools[0]!;
    expect(getRegistryPriceObservedAt(stored)).toBe(meta.block.timestamp);
    const carried = result.nativeCandidates![0]!;
    if (carried.protocol === "curve") throw new Error("expected Uni V3");
    carried.target.carriedFromSnapshot = true;
    expect(await bound([carried])).toEqual([]);
  });

  it.each([5, 25])("matches a Yields UUID at 490 pips after %ih, including when CG wins TVL", async (hours) => {
    const { db } = fixtures.open();
    mockFetch([{ match: "gateway.thegraph.com", respond: async (request) => ({
      body: { data: { _meta: meta, pools: request.url.endsWith(UNIV3_SUBGRAPHS.ethereum)
        ? [{ ...v3, feeTier: "490" }] : [], liquidityPools: [] } },
    }) }]);
    const native = await fetchUniV3Data("key", symbolToChainScopedIds, chainAddressToId);
    const { metrics } = score(await bound(native.nativeCandidates!));
    const staged = await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), now - 300, chainAddressToId,
      undefined, undefined, undefined, undefined, undefined, undefined, now);
    const row = staged.stagedWriteback.pools[0]!;
    expect(row).toMatchObject({ baseToken: usdc, quoteToken: usdt, refreshedAt: now, feeTier: 5, priceUsd: 1 });
    expect(getRegistryPriceObservedAt(row)).toBe(meta.block.timestamp);
    await upsertStagedPools(db, staged.stagedWriteback.pools);
    const later = now + hours * 3600;
    if (hours === 25) {
      await upsertStagedPools(db, staged.stagedWriteback.pools.map((r) => ({
        ...r, source: "cg_onchain" as const, refreshedAt: later - 60, rawJson: null, priceUsd: null,
        baseToken: usdt, quoteToken: usdc, symbol: "USDT / USDC", feeTier: 5,
      })));
    }
    expect((await cleanupStaging(db, later)).error).toBeNull();
    if (hours === 5) {
      const exact = processPoolMetrics({ ...primaryInput, pools: [{ ...primaryPool, pool: v3.id }] });
      const result = await mergeStagedPools(db, exact.metrics, createKnownPoolIdentityIndex(), later, chainAddressToId,
        undefined, undefined, undefined, undefined, undefined, exact.concentratedFeeTiers, later);
      expect(result.mergedCount).toBe(0);
      expect(result.priceObservations.size).toBe(0);
      expect(buildDexPriceObservationsFromRetainedPools(new Map([[usdcId, exact.metrics.get(usdcId)!.pools]]),
        result.priceObservations).size).toBe(0);
    }
    for (const [poolMeta, total] of [["0.049%", 200_000], ["0.05%", 400_000]] as const) {
      const full = processPoolMetrics({ ...primaryInput, pools: [{ ...primaryPool, poolMeta }] });
      const merged = await mergeStagedPools(db, full.metrics, createKnownPoolIdentityIndex(), later, chainAddressToId,
        undefined, undefined, undefined, undefined, undefined, full.concentratedFeeTiers, later);
      expect(merged.registryFamilyBySource).toEqual(hours === 25 ? { cg_onchain: 2 } : { direct_api: 2 });
      expect(merged.mergedCount).toBe(total === 200_000 ? 0 : 2);
      for (const id of [usdcId, usdtId]) {
        expect(full.metrics.get(id)!.pools.reduce((sum, pool) => sum + pool.tvlUsd, 0)).toBe(total);
      }
    }
  });

  it("recomputes V4 PoolId, rejects wrong order, tick spacing, hooks and inactive rows, and caps bloated TVL", async () => {
    const rows = [{ ...v4, totalValueLockedUSD: "20000000" }, { ...v4, tickSpacing: "10" }, { ...v4, hooks: address(8) },
      { ...v4, feeTier: "500" }, { ...v4, liquidity: "0" }, { ...v4, token0: v4.token1, token1: v4.token0 },
      { ...v4, totalValueLockedToken1: undefined }];
    mockFetch([{ match: "gateway.thegraph.com", respond: async (request) => ({
      body: { data: { _meta: meta, pools: request.url.endsWith(UNISWAP_V4_SUBGRAPHS.ethereum) ? rows : [] } },
    }) }]);
    const result = await fetchUniswapV4Data("key", new Map(), undefined, chainAddressToId);
    expect(result.nativeCandidates).toHaveLength(1);
    const { entries } = score(await bound(result.nativeCandidates!));
    expect(entries[0]).toMatchObject({
      poolId: `ethereum:${v4.id}`, source: "direct_api", poolType: "generic", tvlUsd: 200_000,
      reserveVerified: true, feeTierPips: 100, extra: { qualityAdjustedTvl: 60_000 },
    });
  });

  it("bounds the Graph queue to four concurrent reads and twelve requests, including V4 days and expired deadlines", async () => {
    mockFetch([{ match: "gateway.thegraph.com", respond: (request) => ({
      body: { data: { _meta: meta, pools: request.url.endsWith(UNISWAP_V4_SUBGRAPHS.ethereum) ? [v4] : [] } },
    }) }]);
    const result = await fetchUniswapV4Data("key", new Map(), undefined, chainAddressToId);
    const template = (await bound(result.nativeCandidates!))[0]!;
    const rows = Array.from({ length: 12 * 140 + 1 }, (_, index) => ({
      ...template, physicalId: `0x${String(index).padStart(64, "0")}`, volumeReading: { ...template.volumeReading },
    }));
    let active = 0;
    let peak = 0;
    const reads = mockFetch([{ match: UNISWAP_V4_SUBGRAPHS.ethereum, respond: async (request) => {
      peak = Math.max(peak, ++active);
      const { query } = await request.json() as { query: string };
      const id = query.match(/0x[a-f0-9]{64}/)?.[0];
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      const poolDayDatas = days.map(({ date, volume }) => ({ date, pool: { id }, volumeUSD: String(volume) }));
      return { body: { data: { _meta: meta, poolDayDatas } } };
    } }], { requireMatch: true });
    await populateNativeVolume(rows, "key", Date.now() - 1);
    expect(reads).not.toHaveBeenCalled();
    await populateNativeVolume(rows, "key", Date.now() + 10_000);
    expect(peak).toBe(4);
    expect(reads).toHaveBeenCalledTimes(12);
    expect(rows.filter((row) => row.volumeReading.volume7dUsd === 2100)).toHaveLength(12);
    expect(rows.at(-1)?.volumeReading.volume24hUsd).toBeNull();
    await expect(populateNativeVolume(rows, "key", Date.now() + 10_000, AbortSignal.abort())).rejects.toThrow();
    expect(reads).toHaveBeenCalledTimes(12);
  });

  it.each(["taiko", "plasma"])("uses the Curve Core origin for %s bulk volume", async (chain) => {
    const pools = await bound((await readCurve([curve])).nativeCandidates!);
    pools[0]!.chain = chain;
    mockFetch([
      { match: `https://api-core.curve.finance/v1/getVolumes/${chain}`, body: { success: true, generatedTimeMs: now * 1000,
        data: { pools: [{ address: curve.address, volumeUSD: 75 }] } } },
      { match: "prices.curve.finance", body: {} },
    ], { requireMatch: true });
    await populateNativeVolume(pools, null, Date.now() + 10_000);
    expect(pools[0]!.volumeReading.volume24hUsd).toBe(75);
  });

  it("uses a completed day at the pinned replay clock when the rolling Curve volume is newer", async () => {
    const pools = await bound((await readCurve([curve])).nativeCandidates!);
    mockFetch([
      { match: "api.curve.finance", body: { success: true, generatedTimeMs: (end + 1) * 1000,
        data: { pools: [{ address: curve.address, volumeUSD: 701 }] } } },
      { match: "prices.curve.finance", body: { chain: "ethereum", address: curve.address,
        data: days.map(({ date, volume }) => ({ timestamp: date, volume })) } },
    ], { requireMatch: true });
    await populateNativeVolume(pools, null, Date.now() + 10_000, undefined, end);
    expect(pools[0]?.volumeReading).toMatchObject({
      volume24hUsd: 600, volume7dUsd: 2100, observedAtSec: end, volume7dObservedAtSec: end,
    });
  });

  it("batches Graph days, rejects partial GraphQL errors by chain, and preserves the independent Curve bulk clock", async () => {
    const template = (await bound((await readCurve([curve])).nativeCandidates!))[0]!;
    const create = (chain: string, id: number) => ({
      ...template, protocol: "uniswap-v3", chain, physicalId: address(id), volumeReading: { ...template.volumeReading },
      feePips: 100, activeLiquidity: "100", target: {
        chain, poolAddress: address(id), tvlUsd: template.tvlUsd, feePips: 100, token0Price: 1, token1Price: 1,
        tokens: [template.tokens[0]!, template.tokens[1]!],
      },
    } satisfies NativeScoringPool);
    const eth = Array.from({ length: 141 }, (_, index) => create("ethereum", index + 100));
    const failed = create("base", 1);
    const queries: string[] = [];
    const fetcher = mockFetch([
      { match: "api.curve.finance", body: { success: true, generatedTimeMs: (now - 60) * 1000,
        data: { pools: [{ address: curve.address, volumeUSD: 701 }] } } },
      { match: "prices.curve.finance", body: { chain: "ethereum", address: curve.address,
        data: days.map(({ date, volume }) => ({ timestamp: date, volume })) } },
      { match: "gateway.thegraph.com", respond: async (request) => {
        const { query } = await request.json() as { query: string };
        queries.push(query);
        const ids = query.match(/0x[a-f0-9]{40}/g) ?? [];
        const poolDayDatas = ids.flatMap((id) => days.map(({ date, volume }) => ({ date, volumeUSD: String(volume), pool: { id } })));
        if (request.url.endsWith(UNIV3_SUBGRAPHS.base)) return { body: { errors: [{ message: "unknown field" }], data: { _meta: meta, poolDayDatas } } };
        return { body: { data: { _meta: meta, poolDayDatas } } };
      } },
    ], { requireMatch: true });
    await populateNativeVolume([template, ...eth, failed], "key", Date.now() + 10_000);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(queries.every((query) => query.includes("poolDayDatas(first: 1000") &&
      query.includes(`date_gte: ${end - 7 * DAY_SECONDS}, date_lt: ${end}`))).toBe(true);
    expect(eth.every((pool) => pool.volumeReading.volume24hUsd === 600 && pool.volumeReading.volume7dUsd === 2100)).toBe(true);
    expect(failed.volumeReading.volume24hUsd).toBeNull();
    expect(template.volumeReading).toMatchObject({ volume24hUsd: 701, observedAtSec: now - 60, volume7dObservedAtSec: end });
  });
});
