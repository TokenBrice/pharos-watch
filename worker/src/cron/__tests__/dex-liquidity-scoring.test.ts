import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import * as database from "../../lib/db";
import {
  makeUsdPricePools,
  seedPublishedDexGeneration,
  DEX_PRICE_SCENARIOS,
  insertPublicPrice,
  readPublicPriceRows,
  readPublicPrices,
  type PriceScenario,
  type PublicPriceRow,
  type SeedGenerationOptions,
} from "../dex-liquidity/__tests__/scoring-test-support";
import { buildDexPriceObservationsFromRetainedPools } from "../dex-liquidity/scoring-helpers";
import type { FluidSwapStatus } from "@shared/types/dex-liquidity";
import { initSourcePoolGraph } from "../dex-liquidity/pool-helpers";
import {
  makePool,
  makeObservationMap,
  makePricePoolMap,
  initMetrics,
} from "../dex-liquidity/__tests__/scoring-test-builders";
import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC, summarizeDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import {
  computeDexPrices,
  computeSeriesStability,
  computeStablecoinScores,
  DEX_LIQUIDITY_SCORING_BATCH_SIZE,
  loadConfidentHistoryStability,
  DEX_PRICE_STAGE_RETENTION_GENERATIONS_PER_RUN,
  pruneExpiredDexPriceStages,
} from "../dex-liquidity/scoring";
import type { PoolEntry, SourcePoolGraph, DexPriceObs } from "../dex-liquidity/types";
import type { DatabaseSync } from "node:sqlite";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isTrustedDexPriceRow } from "../../lib/depeg-trust-policy";
import { persistScores, writeHistoricalSnapshots } from "../dex-liquidity/persistence";
import { makeCompleteVolumeAvailability, makeFullScoreResult } from "./dex-liquidity-persistence.test-support";

const SCORING_CLOCK_SEC = 1_800_000_000;

function withReadings<T extends PoolEntry>(pools: T[], ageSec = 60): T[] {
  for (const pool of pools) {
    pool.volumeReading = {
      volume24hUsd: pool.volumeUsd1d,
      volume7dUsd: pool.volumeUsd7d ?? null,
      observedAtSec: SCORING_CLOCK_SEC - ageSec,
    };
  }
  return pools;
}

const fixtures = createLatestSchemaFixtureTracker();

function makeQueryDb(overrides: MockTableConfig[] = []): D1Database {
  const { db } = fixtures.open();
  if (!overrides.length) return db;
  const reads = mockD1(overrides);
  return {
    ...db,
    prepare: (sql) => (overrides.some(({ match }) => sql.includes(match)) ? reads : db).prepare(sql),
  };
}

function poolEntry(overrides: Partial<PoolEntry> = {}): PoolEntry {
  return {
    poolId: "ethereum:0xabc", project: "curve", chain: "Ethereum", tvlUsd: 100_000,
    symbol: "USDC-USDT", volumeUsd1d: 20_000, poolType: "curve-stableswap", source: "dl",
    ...overrides,
  };
}

function graphFor(id: string, symbol: string, pools: PoolEntry[]): [string, SourcePoolGraph] {
  const graph = initSourcePoolGraph(id, symbol);
  graph.pools = pools;
  return [id, graph];
}

function scoreOne(
  id: string,
  symbol: string,
  pools: PoolEntry[],
  opts: {
    db?: D1Database;
    caps?: Map<string, number>;
    nowSec?: number;
  } = {},
) {
  return computeStablecoinScores(
    opts.db ?? makeQueryDb(),
    new Map([graphFor(id, symbol, pools)]),
    opts.caps ?? new Map(),
    undefined,
    opts.nowSec,
  );
}

describe("dex-liquidity scoring", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    fixtures.closeAll();
  });

  it("preserves gross Fluid inventory and volumes while scoring only usable swaps", async () => {
    const address = "0x97f32e5091d0e6aee24beb398e6592ae111dee9c";
    const clock = { poolAddress: address, checkedAtSec: SCORING_CLOCK_SEC - 10, maxAgeSec: 3600 };
    const paused: FluidSwapStatus = { ...clock, status: "paused", reason: "fluid-swaps-paused" };
    const active: FluidSwapStatus = { ...clock, status: "active", reason: "fluid-swaps-active" };
    const fluid = (fluidSwapStatus?: FluidSwapStatus) => makePool({ project: "fluid", poolType: "fluid-dex", source: "dl",
      poolId: "ethereum:defillama:e3a3baab-c962-525b-a9a7-231325714c8b", price: 1, tvlUsd: 2_593_517,
      volumeUsd1d: 0, volumeUsd7d: 2_770_982,
      extra: { effectiveTvl: 2_204_489, qualityAdjustedTvl: 2_204_489, balanceRatio: 1, stressIndex: 0, fluidSwapStatus } });
    const other = () => makePool({ poolId: "other", tvlUsd: 60_000, price: 0.998, volumeUsd1d: 61_000,
      extra: { effectiveTvl: 5_000, balanceRatio: 0.23, stressIndex: 85 } });
    const score = (pools: PoolEntry[]) => scoreOne("trusd-tori", "trUSD", withReadings(pools), { nowSec: SCORING_CLOCK_SEC });
    const before = await score([other()]);
    const result = await score([other(), fluid(paused)]);
    const value = result.scores.get("trusd-tori")!;
    expect(value).toMatchObject({ tvl: 2_653_517, effectiveTvl: 5_000, vol24h: 61_000,
      effectiveDepth: { coverage: "complete", amountUsd: 5_000, pausedPoolCount: 1, unknownPoolCount: 0 },
      components: before.scores.get("trusd-tori")!.components, weightedBalanceRatio: 0.23, avgStress: 85,
      exitRouteObservationCoverage: { unsupportedReasons: { "fluid-swaps-paused": 1 } } });
    const retained = result.retainedPoolsByStablecoin.get("trusd-tori")!;
    expect(retained[1]).toMatchObject({ volumeUsd7d: 2_770_982, extra: { effectiveTvl: 0 } });
    expect(buildDexPriceObservationsFromRetainedPools(result.retainedPoolsByStablecoin, new Map([["trusd-tori", [{
      protocol: "fluid", chain: "ethereum", price: 1, tvl: 2_593_517, poolKey: retained[1]!.poolId,
      identityConfidence: "exact", sourceFamily: "direct_api",
    }, {
      protocol: "cg-ticker-fluid-ethereum", chain: "orderbook", price: 1, tvl: 0,
      observedVolumeUsd: 10_000_000, sourceFamily: "cg_tickers",
    }]]]), true, SCORING_CLOCK_SEC).get("trusd-tori")?.map((row) => row.protocol)).toEqual(["balancer-v3"]);
    const stale = fluid({ ...active, checkedAtSec: SCORING_CLOCK_SEC - 3600 });
    const partial = (await score([other(), stale])).scores.get("trusd-tori")!;
    expect(partial.effectiveDepth).toMatchObject({ amountUsd: 5_000, coverage: "partial", unknownPoolCount: 1 });
    expect(stale.extra).not.toHaveProperty("effectiveTvl");
    expect(stale.extra?.fluidSwapStatus?.reason).toBe("fluid-swap-state-expired");
    expect((await score([fluid()])).scores.get("trusd-tori")).toMatchObject({ score: null, hhi: null, durability: null,
      liquidityScoreUnavailableReason: "swap-availability-unverified",
      effectiveDepth: { coverage: "unavailable", reason: "swap-availability-unverified", amountUsd: null } });
    expect((await score([fluid(paused)])).scores.get("trusd-tori")).toMatchObject({ score: 0, hhi: null,
      effectiveDepth: { coverage: "complete", amountUsd: 0 } });
    expect((await score([fluid(active)])).scores.get("trusd-tori")!.effectiveTvl).toBe(2_204_489);
  });

  it("retains original price clocks while scoring a mixed-age pool graph", async () => {
    const result = await scoreOne("usdc-circle", "USDC", withReadings([
      makePool({ poolId: "base:old", price: 0.998, priceObservedAt: SCORING_CLOCK_SEC - 6 * 3600 }),
      makePool({ poolId: "base:fresh", price: 1, priceObservedAt: SCORING_CLOCK_SEC - 60 }),
    ]), { nowSec: SCORING_CLOCK_SEC });
    expect(result.retainedPoolsByStablecoin.get("usdc-circle")?.map((p) => p.priceObservedAt)).toEqual([
      SCORING_CLOCK_SEC - 6 * 3600, SCORING_CLOCK_SEC - 60,
    ]);
  });

  it.each([0, 8, 512, 1_024, 1_025])("preserves ordered history and stability over %i rows", async (count) => {
    vi.spyOn(Date, "now").mockReturnValue(SCORING_CLOCK_SEC * 1000);
    const fixtures = createLatestSchemaFixtureTracker();
    const { sqlite } = fixtures.open();
    const cutoff = Math.floor(SCORING_CLOCK_SEC / 86_400) * 86_400 - 30 * 86_400;
    const split = count === 1_024 ? 512 : 700;
    try {
      const insert = sqlite.prepare(`INSERT INTO dex_liquidity_history
        (stablecoin_id, snapshot_date, total_tvl_usd, total_volume_24h_usd, coverage_class, coverage_confidence)
        VALUES (?, ?, ?, ?, 'primary', ?)`);
      for (const id of ["aaa-expired", "usdc-circle", "usdd-expired", "zzzz-expired"])
        insert.run(id, cutoff - 1, 1_000_000_000, 1, 1);
      for (let i = 0; i < count; i++) {
        const tvl = i < split ? 1_000_000 : 2_000_000;
        const rejected = [7, 511, 512].includes(i);
        insert.run(i < split ? "usdc-circle" : "zz-history-only", cutoff + (i < split ? i : i - split),
          rejected ? 1_000_000_000 : tvl, tvl / 10, rejected ? (i === 512 ? 0.74 : 1.1) : 1);
      }
      const scan = async (legacy: boolean) => {
        const rows: unknown[] = [], pages: number[] = [];
        const db = makeNoopD1({ prepare: (sql: string) => ({
          bind: (since: number, coin: string, date: number, limit: number) => ({ all: async () => {
            const query = legacy ? `SELECT stablecoin_id, snapshot_date, total_tvl_usd,
              total_volume_24h_usd, coverage_class, coverage_confidence, volume_availability_json, methodology_version
              FROM dex_liquidity_history WHERE snapshot_date >= ?1
              AND (stablecoin_id > ?2 OR (stablecoin_id = ?2 AND snapshot_date > ?3))
              ORDER BY stablecoin_id, snapshot_date LIMIT ?4` : sql;
            const args = [since, coin, date, limit];
            if (!legacy) expect(sqlite.prepare("EXPLAIN QUERY PLAN " + query).all(...args).map((row) => row.detail))
              .toEqual(expect.arrayContaining([
                "SEARCH dex_liquidity_history USING INDEX idx_dex_hist_coin_date_unique (stablecoin_id=? AND snapshot_date>?)",
                "SEARCH dex_liquidity_history USING COVERING INDEX idx_dex_hist_coin_date_unique (stablecoin_id=? AND snapshot_date>?)",
              ]));
            const results = sqlite.prepare(query).all(...args);
            rows.push(...results);
            pages.push(results.length);
            return { results, success: true, meta: {} };
          } }),
        }) });
        return { stability: await loadConfidentHistoryStability(db), rows, pages };
      };
      const current = await scan(false);
      expect(current).toEqual(await scan(true));
      expect(current.rows).toHaveLength(count);
      expect(current.pages).toEqual([...Array(Math.floor(count / 512)).fill(512), count % 512]);
      const expected = new Map(count ? [["usdc-circle", 1], ...(count > split ? [["zz-history-only", 1] as const] : [])] : []);
      expect(current.stability.tvlStabilityMap).toEqual(expected);
      expect(current.stability.volumeStabilityMap).toEqual(expected);
    } finally { fixtures.closeAll(); }
  });

  it("feeds coverage-qualified admitted turnover into volume consistency and skips days below the floor", async () => {
    const asOfSec = 1_790_000_000;
    const record = (pools: Array<{ volumeUsd: number | null; tvlUsd: number }>) => JSON.stringify({
      "24h": summarizeDexVolumeWindow(
        pools.map((p) => ({ ...p, observedAtSec: p.volumeUsd == null ? null : asOfSec - 60 })),
        "24h",
        { asOfSec, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC },
      ).availability,
    });
    const complete = record([{ volumeUsd: 100_000, tvlUsd: 1_000_000 }]);
    const qualified = record([{ volumeUsd: 60_000, tvlUsd: 600_000 }, { volumeUsd: null, tvlUsd: 400_000 }]);
    const belowFloor = record([{ volumeUsd: 4_000, tvlUsd: 400_000 }, { volumeUsd: null, tvlUsd: 600_000 }]);
    const row = (id: string, day: number, vol: number, json: string | null) => ({
      stablecoin_id: id, snapshot_date: day, total_tvl_usd: 1_000_000, total_volume_24h_usd: vol,
      coverage_confidence: 1, coverage_class: "primary", volume_availability_json: json,
    });
    const db = makeQueryDb([{
      match: "FROM dex_liquidity_history",
      rows: [
        ...Array.from({ length: 3 }, (_, i) => row("usdc-circle", i + 1, 100_000, null)),
        row("usdc-circle", 4, 100_000, complete),
        ...Array.from({ length: 3 }, (_, i) => row("usdc-circle", i + 5, 60_000, qualified)),
        row("usdc-circle", 8, 4_000, belowFloor),
        ...Array.from({ length: 3 }, (_, i) => row("usdt-tether", i + 1, 100_000, null)),
        ...Array.from({ length: 5 }, (_, i) => row("usdt-tether", i + 4, 4_000, belowFloor)),
      ],
    }]);

    const result = await loadConfidentHistoryStability(db);
    expect(result.volumeStabilityMap).toEqual(new Map([["usdc-circle", 1]]));
    expect(result.tvlStabilityMap).toEqual(new Map([["usdc-circle", 1], ["usdt-tether", 1]]));
  });

  it("keeps TVL and turnover stability inside one TVL-measurement epoch", async () => {
    const row = (id: string, day: number, tvl: number, methodologyVersion: string | null) => ({
      stablecoin_id: id, snapshot_date: day, total_tvl_usd: tvl, total_volume_24h_usd: tvl / 10,
      coverage_confidence: 1, coverage_class: "primary", volume_availability_json: null, methodology_version: methodologyVersion,
    });
    const db = makeQueryDb([{
      match: "FROM dex_liquidity_history",
      rows: [
        ...Array.from({ length: 10 }, (_, d) => row("paxg-paxos", d + 1, 160_000_000, null)),
        ...Array.from({ length: 9 }, (_, d) => row("paxg-paxos", d + 11, 160_000_000, "6.9")),
        row("paxg-paxos", 20, 160_000_000, "6.91"),
        ...Array.from({ length: 7 }, (_, d) => row("paxg-paxos", d + 21, 50_000_000, "6.92")),
        ...Array.from({ length: 9 }, (_, d) => row("usdb-blast", d + 1, 11_000_000, "6.8")),
        ...Array.from({ length: 6 }, (_, d) => row("usdb-blast", d + 10, 2_700_000, "6.92")),
        row("jpyc-jpyc", 1, 31_000_000, "6.9"),
        row("jpyc-jpyc", 2, 2_600_000, "6.92"),
      ],
    }]);

    const result = await loadConfidentHistoryStability(db);
    expect(result.tvlStabilityMap).toEqual(new Map([["paxg-paxos", 1], ["usdb-blast", 1]]));
    expect(result.volumeStabilityMap).toEqual(new Map([["paxg-paxos", 1], ["usdb-blast", 1]]));
  });

  it("filters and quarantines pools, truncates visible pools, and computes deduped global aggregates", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
    const db = makeQueryDb([
      { match: "depth_stability", rows: [{ stablecoin_id: "usdt-tether", depth_stability: 0.9 }, { stablecoin_id: "usdc-circle", depth_stability: 0.8 }] },
      {
        match: "FROM dex_liquidity_history",
        rows: [
          ...Array.from({ length: 7 }, () => ({ stablecoin_id: "usdt-tether", total_volume_24h_usd: 100 })),
          ...Array.from({ length: 7 }, () => ({ stablecoin_id: "usdc-circle", total_volume_24h_usd: 0 })),
        ],
      },
    ]);

    const usdtPools = withReadings([
      poolEntry({
        poolId: "ethereum:shared", chain: "ethereum", symbol: "USDT-USDC", volumeUsd1d: 50_000, volumeUsd7d: 35_000,
        extra: { qualityAdjustedTvl: 95_000, effectiveTvl: 90_000, balanceRatio: 0.75, organicFraction: 0.625, hasMeasuredOrganicFraction: true, stressIndex: 0, maturityDays: 500, lockedLiquidityPct: 50 },
      }),
      poolEntry({ poolId: "ethereum:sushi-dl", project: "sushiswap", chain: "ethereum", tvlUsd: 20_000, symbol: "USDT-USDE", volumeUsd1d: 5_000, volumeUsd7d: 3_500, poolType: "generic" }),
      poolEntry({ poolId: "ethereum:sushi-cg", project: "sushiswap", chain: "ethereum", tvlUsd: 80_000, symbol: "USDT-USDC", volumeUsd1d: 40_000, volumeUsd7d: 28_000, poolType: "generic", source: "cg_onchain", extra: { effectiveTvl: 80_000 } }),
      poolEntry({ poolId: "arbitrum:sushi-gt", project: "sushiswap", chain: "arbitrum", tvlUsd: 70_000, symbol: "USDT-USDC", volumeUsd1d: 35_000, volumeUsd7d: 24_500, poolType: "generic", source: "gecko_terminal", extra: { effectiveTvl: 70_000 } }),
      poolEntry({ poolId: "ethereum:bad-ratio", chain: "ethereum", tvlUsd: 1_000, symbol: "USDT-USDC", volumeUsd1d: 100_000, volumeUsd7d: 700_000 }),
      poolEntry({ poolId: "base:fake-tvl", project: "dnax", chain: "base", tvlUsd: 150_000_000, symbol: "USDT-USDC", volumeUsd1d: 10_000, volumeUsd7d: 70_000, poolType: "generic", source: "gecko_terminal" }),
      ...Array.from({ length: 9 }, (_, i) => poolEntry({
        poolId: `ethereum:extra-${i + 1}`, chain: "ethereum", tvlUsd: 10_000,
        symbol: `USDT-PAIR-${i + 1}`, volumeUsd1d: 30_000 - i * 1_000, volumeUsd7d: 21_000 - i * 1_000,
      })),
    ]);
    const usdcPools = withReadings([
      poolEntry({ poolId: "ethereum:shared", chain: "ethereum", volumeUsd1d: 50_000, volumeUsd7d: 35_000 }),
      poolEntry({ poolId: "base:sushi-unique", project: "sushiswap", chain: "base", tvlUsd: 90_000, symbol: "USDC-USDE", volumeUsd1d: 30_000, volumeUsd7d: 21_000, poolType: "generic", source: "gecko_terminal", extra: { effectiveTvl: 90_000 } }),
      poolEntry({ poolId: "base:curve-unique", chain: "base", tvlUsd: 40_000, symbol: "USDC-DAI", volumeUsd1d: 10_000, volumeUsd7d: 7_000 }),
    ]);

    const { scores, globalAgg } = await computeStablecoinScores(
      db, new Map([graphFor("usdt-tether", "USDT", usdtPools), graphFor("usdc-circle", "USDC", usdcPools)]),
      new Map([["sushiswap", 100_000]]), undefined, SCORING_CLOCK_SEC,
    );

    const usdtScore = scores.get("usdt-tether");
    expect(usdtScore).toMatchObject({
      tvl: 210_000, vol24h: 289_000, weightedBalanceRatio: 0.75, organicFrac: 0.625, avgStress: 0, lockedLiqPct: 0.5,
    });
    expect(usdtScore?.hhi).toBeCloseTo(0.2562, 4);
    expect(globalAgg).toMatchObject({
      poolCount: 13, totalVol24h: 329_000, totalVol7d: 219_500,
      protocolTvl: { sushiswap: 110_000 }, chainTvl: { ethereum: 210_000, base: 130_000 },
    });
    expect(globalAgg.totalTvl).toBeCloseTo(340_000, 6);
    expect(globalAgg.chainTvl.arbitrum ?? 0).toBe(0);
  });

  describe("locked-liquidity TVL-weighted average", () => {
    const cgPool = (poolId: string, tvlUsd: number, lockedLiquidityPct: number): PoolEntry => poolEntry({
      poolId, project: "uniswap-v3", chain: "ethereum", tvlUsd, volumeUsd1d: tvlUsd / 2, volumeUsd7d: tvlUsd * 3.5,
      poolType: "cg-cl-5bp", source: "cg_onchain", extra: { lockedLiquidityPct },
      volumeReading: { volume24hUsd: tvlUsd / 2, volume7dUsd: tvlUsd * 3.5, observedAtSec: SCORING_CLOCK_SEC - 60 },
    });
    const scoreLockedPools = async (pools: PoolEntry[]) => {
      const { scores } = await scoreOne("usdt-tether", "USDT", pools, { nowSec: SCORING_CLOCK_SEC });
      return scores.get("usdt-tether")?.lockedLiqPct;
    };

    it("keeps a measured 0% pool in the denominator instead of weighting only the positive pool", async () => {
      expect(await scoreLockedPools([cgPool("ethereum:0xunlocked", 1_000_000, 0), cgPool("ethereum:0xhalf-locked", 1_000, 50)])).toBe(0.0005);
    });

    it("publishes a measured zero, not unavailable, when every retained pool reports 0% locked", async () => {
      expect(await scoreLockedPools([cgPool("ethereum:0xunlocked-a", 1_000_000, 0), cgPool("ethereum:0xunlocked-b", 250_000, 0)])).toBe(0);
    });
  });

  it("excludes inactive tracked metrics from scores, retained pools, and global aggregates", async () => {
    const active = withReadings([poolEntry({ poolId: "ethereum:active", symbol: "USDT-USDC", volumeUsd1d: 10_000, volumeUsd7d: 70_000 })]);
    const inactive = withReadings([poolEntry({ poolId: "ethereum:inactive", tvlUsd: 900_000, symbol: "USR-USDC", volumeUsd1d: 90_000, volumeUsd7d: 630_000 })]);
    const result = await computeStablecoinScores(
      makeQueryDb(), new Map([graphFor("usdt-tether", "USDT", active), graphFor("usr-resolv", "USR", inactive)]),
      new Map(), undefined, SCORING_CLOCK_SEC,
    );

    expect(result.scores.has("usdt-tether")).toBe(true);
    expect(result.scores.has("usr-resolv")).toBe(false);
    expect(result.retainedPoolsByStablecoin.has("usr-resolv")).toBe(false);
    expect(result.globalAgg).toMatchObject({ totalTvl: 100_000, totalVol24h: 10_000, totalVol7d: 70_000, poolCount: 1 });
  });

  it("drops NEAR Intents rows from coin scoring and the global aggregate while other NEAR venues count", async () => {
    const p = (poolId: string, project: string, chain: string, tvlUsd: number, volumeUsd1d: number, source: PoolEntry["source"]) =>
      poolEntry({ poolId, project, chain, tvlUsd, symbol: "FRAX-X", volumeUsd1d, volumeUsd7d: volumeUsd1d * 7, poolType: "cg-amm", source });
    const result = await scoreOne("frax-frax", "FRAX", withReadings([
      p("near:intents-wnear", "near-intents", "near", 90_000_000, 3, "cg_onchain"),
      p("near:refv1-4525", "rhea-finance", "near", 250_000, 35_000, "cg_onchain"),
      p("ethereum:curve-frax", "curve", "Ethereum", 1_000_000, 100_000, "dl"),
    ]), { nowSec: SCORING_CLOCK_SEC });

    expect(result.retainedPoolsByStablecoin.get("frax-frax")?.map((r) => r.poolId).sort()).toEqual(["ethereum:curve-frax", "near:refv1-4525"]);
    expect(result.scoredMetrics.get("frax-frax")!.totalTvlUsd).toBe(1_250_000);
    expect(result.scoredMetrics.get("frax-frax")!.protocolTvl).toEqual({ "rhea-finance": 250_000, curve: 1_000_000 });
    expect(result.globalAgg).toMatchObject({ totalTvl: 1_250_000, poolCount: 2, chainTvl: { near: 250_000 } });
    expect(result.globalAgg.protocolTvl["near-intents"]).toBeUndefined();
    expect(result.diagnostics.fallbackCounters.retainedExclusionBlockedDex).toBe(1);
  });

  it("publishes NR instead of a default-built score when every retained pool is excluded", async () => {
    const scenarios = [
      {
        pool: makePool({
          poolId: "ethereum:0x3crv-dormant", project: "curve", chain: "Ethereum", poolType: "curve-stableswap",
          tvlUsd: 120_000_000, volumeUsd1d: 20_000,
          volumeReading: { volume24hUsd: 20_000, volume7dUsd: 140_000, observedAtSec: SCORING_CLOCK_SEC - DEX_VOLUME_OBSERVATION_MAX_AGE_SEC - 3_600 },
        }),
        expectExcluded: (r: Awaited<ReturnType<typeof computeStablecoinScores>>) => {
          expect(r.diagnostics.fallbackCounters.retainedExclusionLargePoolLowVolume).toBe(1);
          expect(r.diagnostics.deadPoolExclusions.poolCount).toBe(0);
        },
      },
      {
        pool: makePool({
          poolId: "ethereum:0xdead-3crv", project: "curve", chain: "Ethereum", poolType: "curve-stableswap",
          tvlUsd: 1_200_000, volumeUsd1d: 0,
          volumeReading: { volume24hUsd: 0, volume7dUsd: 0, observedAtSec: SCORING_CLOCK_SEC - 60, deadPoolSignature: true },
        }),
        expectExcluded: (r: Awaited<ReturnType<typeof computeStablecoinScores>>) => {
          expect(r.diagnostics.deadPoolExclusions).toMatchObject({
            reason: "dead-pool-zero-trade-untracked-counter", poolCount: 1, tvlUsd: 1_200_000,
          });
          expect(r.diagnostics.fallbackCounters.retainedExclusionLargePoolLowVolume).toBe(0);
        },
      },
    ];

    for (const { pool, expectExcluded } of scenarios) {
      const result = await scoreOne("frax-frax", "FRAX", [pool], { nowSec: SCORING_CLOCK_SEC });
      expectExcluded(result);
      expect(result.scoredMetrics.get("frax-frax")).toMatchObject({ totalTvlUsd: 0, poolCount: 0 });
      expect(result.scores.get("frax-frax")).toMatchObject({
        coverageClass: "unobserved", score: null, liquidityScoreUnavailableReason: "no-retained-pools",
      });
    }
  });

  it("gates activity on admitted-TVL coverage and publishes global observed volume with its coverage", async () => {
    const p = (poolId: string, tvlUsd: number, volumeUsd1d: number | null, ageSec: number | null) => poolEntry({
      poolId, chain: "ethereum", tvlUsd, symbol: "USD-USD", volumeUsd1d,
      ...(ageSec == null ? {} : { volumeReading: { volume24hUsd: volumeUsd1d, volume7dUsd: null, observedAtSec: SCORING_CLOCK_SEC - ageSec } }),
    });
    const { scores, globalAgg } = await computeStablecoinScores(
      makeQueryDb(),
      new Map([
        graphFor("usdt-tether", "USDT", [p("ethereum:admitted", 600_000, 30_000, 3_600), p("ethereum:stale", 400_000, 400_000, 72 * 3600 + 1)]),
        graphFor("usdc-circle", "USDC", [p("ethereum:boundary", 400_000, 20_000, 72 * 3600), p("ethereum:missing", 600_000, null, null)]),
      ]),
      new Map(), undefined, SCORING_CLOCK_SEC,
    );

    const usdt = scores.get("usdt-tether");
    expect(usdt?.components.volumeActivity).toBe(65);
    expect(usdt?.score).toEqual(expect.any(Number));
    expect(usdt?.vol24h).toBeNull();
    expect(usdt?.volumeAvailability["24h"]).toMatchObject({
      completeness: "partial", partialGrossUsd: 30_000, admittedTvlUsd: 600_000, retainedTvlUsd: 1_000_000, volumeCoverage: 0.6,
    });
    expect(scores.get("usdc-circle")).toMatchObject({
      score: null, components: { volumeActivity: null },
      volumeAvailability: { "24h": { partialGrossUsd: 20_000, volumeCoverage: 0.4 } },
    });
    expect(globalAgg.totalVol24h).toBeNull();
    expect(globalAgg.volumeAvailability["24h"]).toMatchObject({
      completeness: "partial", partialGrossUsd: 50_000, admittedTvlUsd: 1_000_000, retainedTvlUsd: 2_000_000,
      volumeCoverage: 0.5, maxObservationAgeSec: 72 * 3600,
    });
  });

  it("surfaces a missing mandatory liquidity-history table", async () => {
    const db = makeQueryDb([
      { match: "depth_stability", rows: [], throwError: new Error("no such table: dex_liquidity") },
      { match: "FROM dex_liquidity_history", rows: [], throwError: new Error("no such table: dex_liquidity_history") },
    ]);
    await expect(scoreOne("usdt-tether", "USDT", [poolEntry({ poolId: "ethereum:only", tvlUsd: 25_000, symbol: "USDT-USDC" })], { db }))
      .rejects.toThrow("no such table: dex_liquidity_history");
  });

  it("keeps trusted raw TVL and quarantines the fallback group instead of scaling quality/effective values", async () => {
    const pools = [
      poolEntry({ poolId: "base:orca-direct", project: "orca", chain: "solana", tvlUsd: 150_000, symbol: "USDC / USDT", poolType: "orca-whirlpool", source: "direct_api" }),
      poolEntry({ poolId: "base:orca-gt", project: "orca", chain: "solana", tvlUsd: 80_000, symbol: "USDC / USDT", volumeUsd1d: 15_000, poolType: "orca-whirlpool", source: "gecko_terminal", extra: { effectiveTvl: 80_000 } }),
    ];
    const result = await scoreOne("usdc-circle", "USDC", pools, { caps: new Map([["orca", 180_000]]) });
    const scored = result.scoredMetrics.get("usdc-circle")!;
    expect(scored.totalTvlUsd).toBe(150_000);
    expect(scored.topPools).toHaveLength(1);
    expect(scored.topPools[0]?.tvlUsd).toBe(150_000);
    expect(pools[1].tvlUsd).toBe(80_000);
    expect(pools[1].extra?.effectiveTvl).toBe(80_000);
    expect(result.diagnostics.protocolTvlQuarantine).toEqual({
      reason: "fallback-protocol-tvl-exceeds-headroom", poolCount: 1, protocolCount: 1, tvlUsd: 80_000,
    });
  });

  it.each([true, false])("keeps global retained TVL coherent above protocol caps (complete volume: %s)", async (complete) => {
    const [ethereum, base] = withReadings([
      makePool({ poolId: "ethereum:trusted", project: "curve", chain: "ethereum", tvlUsd: 80_000_000, source: "dl" }),
      makePool({ poolId: "base:trusted", project: "curve", chain: "base", tvlUsd: 80_000_000, source: "direct_api" }),
    ]);
    if (!complete) base!.volumeReading = undefined;
    const usdcPools = [ethereum!, base!, ...withReadings([
      makePool({ poolId: "ethereum:blocked", project: "near-intents", tvlUsd: 20_000_000 }),
      makePool({ poolId: "base:low-flow", project: "curve", chain: "base", tvlUsd: 120_000_000, volumeUsd1d: 1 }),
    ])];

    const result = await computeStablecoinScores(
      makeQueryDb(),
      new Map([graphFor("usdc-circle", "USDC", usdcPools), graphFor("usdt-tether", "USDT", [{ ...ethereum! }])]),
      new Map([["curve", 100_000_000]]), undefined, SCORING_CLOCK_SEC,
    );

    expect(result.globalAgg).toMatchObject({
      totalTvl: 160_000_000, totalVol24h: complete ? 2_000_000 : null, poolCount: 2, chainCount: 2,
      protocolTvl: { curve: 160_000_000 }, chainTvl: { ethereum: 80_000_000, base: 80_000_000 },
    });
    expect(result.globalAgg.volumeAvailability["24h"]).toMatchObject({
      retainedTvlUsd: 160_000_000, admittedTvlUsd: complete ? 160_000_000 : 80_000_000,
      partialGrossUsd: complete ? 2_000_000 : 1_000_000, volumeCoverage: complete ? 1 : 0.5,
    });
    expect(result.retainedPoolsByStablecoin.get("usdc-circle")?.map((p) => p.tvlUsd)).toEqual([80_000_000, 80_000_000]);
    expect(result.diagnostics.globalProtocolOverCapUsd).toBe(60_000_000);
    expect(result.diagnostics.protocolTvlQuarantine.tvlUsd).toBe(0);
    expect(result.diagnostics.fallbackCounters).toMatchObject({
      retainedExclusionBlockedDex: 1, retainedExclusionLargePoolLowVolume: 1,
    });
  });

  it("quarantines oversized Carbon DeFi chain-suffixed fallback observations without rewriting them", async () => {
    const pools = withReadings([poolEntry({
      poolId: "ethereum:0xc537e898cd774e2dcba3b14ea6f34c93d5ea45e1-2236", project: "carbon-defi-ethereum",
      chain: "ethereum", tvlUsd: 2_000_000_000, symbol: "XAUt / sUSDS", volumeUsd1d: 1_000_000,
      poolType: "cg-amm", source: "cg_onchain", extra: { effectiveTvl: 480_000_000 },
    })]);
    const result = await scoreOne("xaut-tether", "XAUT", pools, { caps: new Map([["carbon-defi", 3_500_000]]), nowSec: SCORING_CLOCK_SEC });

    expect(result.scoredMetrics.get("xaut-tether")!).toMatchObject({ totalTvlUsd: 0, topPools: [] });
    expect(result.globalAgg.protocolTvl["carbon-defi"]).toBeUndefined();
    expect(pools[0].tvlUsd).toBe(2_000_000_000);
    expect(pools[0].extra?.effectiveTvl).toBe(480_000_000);
    expect(result.diagnostics.protocolTvlQuarantine).toEqual({
      reason: "fallback-protocol-tvl-exceeds-headroom", poolCount: 1, protocolCount: 1, tvlUsd: 2_000_000_000,
    });
  });

  it("stops constructing DEX prices after a bounded write aborts", async () => {
    const controller = new AbortController();
    const abortReason = new Error("DEX price publication timed out");
    const { db, sqlite } = seedPublishedDexGeneration();
    onTestFinished(() => sqlite.close());
    const retainedPools = makeUsdPricePools(30);
    const primaryPrices = new Map([...retainedPools.keys()].map((id) => [id, 1]));
    const writeBatch = vi.spyOn(database, "batchExecute").mockImplementationOnce(async (_db, statements) => {
      controller.abort(abortReason);
      return statements.length;
    });

    await expect(computeDexPrices({
      db, retainedPoolsByStablecoin: retainedPools, nowSec: 1_700_000_000, signal: controller.signal, primaryPrices,
    })).rejects.toThrow("DEX price publication timed out");

    expect(writeBatch).toHaveBeenCalledTimes(1);
    expect(writeBatch.mock.calls[0]?.[1]).toHaveLength(DEX_LIQUIDITY_SCORING_BATCH_SIZE);
  });
});

describe("computeSeriesStability", () => {
  it.each([
    { label: "returns null for fewer than 7 values", values: [1, 2, 3, 4, 5, 6] },
    { label: "returns null when fewer than 7 finite values remain after filtering", values: [100, NaN, NaN, NaN, NaN, NaN, NaN, NaN, 101] },
    { label: "returns null for all-zero values", values: [0, 0, 0, 0, 0, 0, 0] },
  ])("$label", ({ values }) => {
    expect(computeSeriesStability(values)).toBeNull();
  });

  it.each([
    { label: "returns a stability score for 7+ valid values", values: [100, 101, 99, 100, 102, 98, 100] },
    { label: "filters out NaN values before computing", values: [100, NaN, 101, 99, NaN, 100, 102, 98, 100] },
  ])("$label", ({ values }) => {
    const result = computeSeriesStability(values);
    expect(result).toBeTypeOf("number");
    expect(result!).toBeGreaterThan(0.9);
  });

  it("returns low stability for maximally volatile series", () => {
    const result = computeSeriesStability([1, 1000, 1, 1000, 1, 1000, 1]);
    expect(result).toBeTypeOf("number");
    expect(result!).toBeLessThanOrEqual(0.01);
  });
});

const NOW_SEC = 1_700_000_000;
const GENERATION_ID = `dex-liquidity-${NOW_SEC}`;
const EXPECTED_GENERATION_ROWS = ACTIVE_STABLECOINS.length + 1;
const openSqlite: DatabaseSync[] = [];

// The publisher fails closed without a trusted primary (P8): staging fixtures
// that expect rows must supply one explicitly for every staged coin.
const USD_POOL_PRIMARY_PRICES = new Map(
  [...makeUsdPricePools(30).keys()].map((id) => [id, 1] as const),
);

function openPublishedDexGeneration(options: SeedGenerationOptions = {}): {
  sqlite: import("node:sqlite").DatabaseSync;
  db: D1Database;
  generationId: string;
} {
  const fixture = seedPublishedDexGeneration(options);
  openSqlite.push(fixture.sqlite);
  return fixture;
}

function failAfterSuccessfulBatches(db: D1Database, successfulBatchLimit: number): D1Database {
  let successfulBatches = 0;
  return makeNoopD1({
    prepare: (sql: string) => db.prepare(sql),
    batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
      if (successfulBatches >= successfulBatchLimit) {
        throw new Error("injected D1 batch failure");
      }
      const result = await db.batch<T>(statements);
      successfulBatches++;
      return result;
    },
  });
}

function atPublication(
  db: D1Database,
  timing: "before" | "after",
  inject: () => void,
) {
  const statementsBySql = new WeakMap<D1PreparedStatement, string>();
  const injections: string[] = [];
  const track = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    statementsBySql.set(statement, sql);
    const bind = statement.bind.bind(statement);
    statement.bind = (...args: unknown[]) => track(bind(...args), sql);
    return statement;
  };
  return {
    injections,
    db: makeNoopD1({
      prepare: (sql: string) => track(db.prepare(sql), sql),
      batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
        const publication = statements.some((statement) => {
          const sql = statementsBySql.get(statement) ?? "";
          return sql.includes("pharos:dex-scoring:price-publication-fence");
        });
        const fire = () => {
          if (!publication || injections.length > 0) return;
          injections.push(`price:${timing}`);
          inject();
        };
        if (timing === "before") fire();
        const result = await db.batch<T>(statements);
        if (timing === "after") fire();
        return result;
      },
    }),
  };
}

function supersedeBeforePublication(
  db: D1Database,
  sqlite: DatabaseSync,
) {
  return atPublication(db, "before", () => {
        const nextGenerationId = `${GENERATION_ID}-superseding`;
        sqlite.exec("BEGIN IMMEDIATE");
        try {
          sqlite
            .prepare(
              `INSERT INTO dex_liquidity_publication_generations
                (generation_id, started_at, state, expected_row_count, written_row_count,
                 current_row_count, created_at, published_at)
               VALUES (?, ?, 'published', ?, ?, ?, ?, ?)`,
            )
            .run(
              nextGenerationId,
              NOW_SEC + 1,
              EXPECTED_GENERATION_ROWS,
              EXPECTED_GENERATION_ROWS,
              EXPECTED_GENERATION_ROWS,
              NOW_SEC + 1,
              NOW_SEC + 1,
            );
          sqlite
            .prepare("UPDATE dex_liquidity_run_rows SET generation_id = ? WHERE generation_id = ?")
            .run(nextGenerationId, GENERATION_ID);
          sqlite
            .prepare("UPDATE dex_liquidity SET publication_generation_id = ?")
            .run(nextGenerationId);
          sqlite.exec("COMMIT");
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
  });
}

function computePriceGeneration(
  db: D1Database,
  retainedPools: Map<string, PoolEntry[]>,
  nowSec: number,
  generationId = `dex-liquidity-${nowSec}`,
  primaryPrices: ReadonlyMap<string, number> = new Map(),
  exactPriceEvidence?: Map<string, DexPriceObs[]>,
) {
  return computeDexPrices({
    db,
    retainedPoolsByStablecoin: retainedPools,
    nowSec,
    primaryPrices,
    exactPriceEvidenceByStablecoin: exactPriceEvidence,
    generationId,
  });
}

function publishLiquidity(db: D1Database, stability: ReadonlyMap<string, number>) {
  const metrics = initMetrics("usdt-tether", "USDT");
  metrics.totalTvlUsd = 1_000_000;
  return persistScores(db, new Map([["usdt-tether", metrics]]),
    new Map([["usdt-tether", makeFullScoreResult({ score: 78 })]]), {
      totalTvl: 1_000_000, totalVol24h: 0, totalVol7d: 0,
      volumeAvailability: makeCompleteVolumeAvailability(0, 0),
      poolCount: 0, chainCount: 0, protocolTvl: {}, chainTvl: {},
    }, NOW_SEC + 1, stability);
}

function expectPriceStageEmpty(sqlite: import("node:sqlite").DatabaseSync, generationId: string): void {
  expect(
    sqlite
      .prepare("SELECT COUNT(*) AS count FROM dex_price_run_rows WHERE generation_id = ?")
      .get(generationId),
  ).toEqual({ count: 0 });
}

async function runPriceScenario(scenario: PriceScenario): Promise<{
  sqlite: import("node:sqlite").DatabaseSync;
  db: D1Database;
  generationId: string;
  steps: Array<{ rows: PublicPriceRow[]; diagnostics: unknown }>;
}> {
  const fixture = openPublishedDexGeneration({ nowSec: scenario.nowSec });
  for (const row of scenario.existingPrices ?? []) {
    insertPublicPrice(fixture.sqlite, row.stablecoinId, row.symbol, row.price, row.updatedAt ?? scenario.nowSec - 1);
  }
  if (scenario.cacheValue !== undefined) {
    fixture.sqlite
      .prepare("INSERT INTO cache (key, value, updated_at) VALUES ('stablecoins', ?, ?)")
      .run(scenario.cacheValue, scenario.nowSec - 1);
  }

  const belowPriceFloor = scenario.label === "does not publish retained priced pools below the DEX price observation floor";
  const steps: Array<{ rows: PublicPriceRow[]; diagnostics: unknown }> = [];
  for (const step of scenario.steps) {
    const stepNowSec = step.nowSec ?? scenario.nowSec;
    const retainedPools = step.retainedPools ?? [];
    const diagnostics = await computePriceGeneration(
      fixture.db,
      makePricePoolMap(belowPriceFloor ? retainedPools.map((pool) => ({ ...pool, tvlUsd: 49_999 })) : retainedPools),
      stepNowSec,
      fixture.generationId,
      new Map(step.primaryPrices ?? (belowPriceFloor ? [["usdt-tether", 1]] : [])),
      step.exactPriceEvidence === undefined ? undefined : makeObservationMap(step.exactPriceEvidence),
    );
    steps.push({ rows: readPublicPriceRows(fixture.sqlite), diagnostics });
  }
  return { ...fixture, steps };
}

function expectCompleteGeneration(
  sqlite: import("node:sqlite").DatabaseSync,
  generationId: string,
  expected: PriceScenario["expectedGeneration"],
): void {
  if (!expected) return;
  expect(
    sqlite
      .prepare("SELECT state, expected_row_count, current_row_count FROM dex_liquidity_publication_generations WHERE generation_id = ?")
      .get(generationId),
  ).toEqual(expected);
}

describe("DEX scoring publication atomicity", () => {
  afterEach(() => {
    while (openSqlite.length > 0) openSqlite.pop()?.close();
  });

  it("publishes a ticker-only price without claiming pool TVL", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    await computePriceGeneration(db, new Map(), NOW_SEC, GENERATION_ID,
      new Map([["usdc-circle", 1]]), new Map([["usdc-circle", [{
        price: 1.001, tvl: 0, observedVolumeUsd: 100_000, chain: "orderbook",
        protocol: "cg-ticker-example", sourceFamily: "cg_tickers", poolKey: "orderbook:example:usdc-circle",
      }]]]));
    const row = sqlite.prepare("SELECT dex_price_usd, source_total_tvl, price_sources_json FROM dex_prices WHERE stablecoin_id = 'usdc-circle'").get() as
      { dex_price_usd: number; source_total_tvl: number; price_sources_json: string };
    expect(row.dex_price_usd).toBe(1.001);
    expect(row.source_total_tvl).toBe(0);
    expect(isTrustedDexPriceRow({ updated_at: NOW_SEC, source_total_tvl: row.source_total_tvl }, NOW_SEC, "ui")).toBe(false);
    expect(isTrustedDexPriceRow({ updated_at: NOW_SEC, source_total_tvl: row.source_total_tvl }, NOW_SEC, "depeg")).toBe(false);
    expect(JSON.parse(row.price_sources_json)).toEqual({
      aggregateObservedAt: null, aggregateContributors: [], sources: [
        { protocol: "cg-ticker-example", chain: "orderbook", price: 1.001, tvl: 0, sourceFamily: "cg_tickers" },
      ],
    });
  });

  it("uses observed ticker flow rather than synthetic TVL in a mixed price median", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    await computePriceGeneration(db, makePricePoolMap([{
      stablecoinId: "usdc-circle", poolId: "ethereum:pool", project: "curve", chain: "ethereum",
      tvlUsd: 100_000, price: 0.999, source: "direct_api",
    }]), NOW_SEC, GENERATION_ID, new Map([["usdc-circle", 1]]),
    new Map([["usdc-circle", [{
      price: 1.001, tvl: 0, observedVolumeUsd: 200_000, chain: "orderbook",
      protocol: "cg-ticker-example", sourceFamily: "cg_tickers",
    }]]]));
    expect(sqlite.prepare("SELECT dex_price_usd, source_total_tvl FROM dex_prices WHERE stablecoin_id = 'usdc-circle'").get())
      .toEqual({ dex_price_usd: 1.001, source_total_tvl: 100_000 });
  });

  it("keeps the previous dex_prices generation when a later staging batch fails", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    const before = readPublicPrices(sqlite);

    await expect(
      computePriceGeneration(failAfterSuccessfulBatches(db, 1), makeUsdPricePools(30), NOW_SEC, undefined, USD_POOL_PRIMARY_PRICES),
    ).rejects.toThrow("injected D1 batch failure");

    expect(readPublicPrices(sqlite)).toEqual(before);
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_run_rows WHERE generation_id = ?").get(GENERATION_ID),
    ).toEqual({ count: 25 });
  });

  it("keeps the previous dex_prices generation when the final atomic batch fails", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    const before = readPublicPrices(sqlite);
    const fault = atPublication(db, "before", () => {
      throw new Error("injected publication failure");
    });

    await expect(
      computePriceGeneration(fault.db, makeUsdPricePools(30), NOW_SEC, undefined, USD_POOL_PRIMARY_PRICES),
    ).rejects.toThrow("injected publication failure");
    expect(fault.injections).toEqual(["price:before"]);

    expect(readPublicPrices(sqlite)).toEqual(before);
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_run_rows WHERE generation_id = ?").get(GENERATION_ID),
    ).toEqual({ count: 30 });
  });

  it("replays an ambiguous post-commit publication without emptying dex_prices", async () => {
    const { sqlite, db } = openPublishedDexGeneration();

    const fault = atPublication(db, "after", () => {
      throw new Error("D1_ERROR: internal error; reference injected-post-commit");
    });
    await computePriceGeneration(fault.db, makeUsdPricePools(30), NOW_SEC, undefined, USD_POOL_PRIMARY_PRICES);
    expect(fault.injections).toEqual(["price:after"]);

    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dex_prices WHERE updated_at = ?").get(NOW_SEC),
    ).toEqual({ count: 30 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_prices").get()).toEqual({ count: 30 });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_run_rows WHERE generation_id = ?").get(GENERATION_ID),
    ).toEqual({ count: 0 });
  });

  it("rejects publication when a newer generation becomes current before the atomic write", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    const before = readPublicPrices(sqlite);
    const fault = supersedeBeforePublication(db, sqlite);

    await expect(
      computePriceGeneration(fault.db, makeUsdPricePools(30), NOW_SEC, undefined, USD_POOL_PRIMARY_PRICES),
    ).rejects.toThrow("price publication fence/replacement changed 0 rows");
    expect(fault.injections).toEqual(["price:before"]);

    expect(readPublicPrices(sqlite)).toEqual(before);
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_run_rows WHERE generation_id = ?").get(GENERATION_ID),
    ).toEqual({ count: 30 });
  });

  it("republishes prices against a complete generation from a pre-roster-change deploy", async () => {
    // Regression: 2026-08-18 23:16Z — a coin quarantine deployed between the
    // even-hour publication and the odd-hour reuse slot shrank the active
    // roster by one, and the completeness guard compared the (internally
    // consistent) published generation against the new bundle's roster count
    // and threw "is not the complete current publication". The guard must
    // compare the generation against its own recorded expectation instead.
    const { sqlite, db } = openPublishedDexGeneration();
    const retiredCoinId = "roster-drift-retired-coin";
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite
        .prepare(
          `INSERT INTO dex_liquidity_run_rows
            (generation_id, stablecoin_id, symbol, depth_stability, updated_at)
           VALUES (?, ?, 'RETD', 0.25, ?)`,
        )
        .run(GENERATION_ID, retiredCoinId, NOW_SEC);
      sqlite
        .prepare(
          `INSERT INTO dex_liquidity
            (stablecoin_id, symbol, depth_stability, updated_at, publication_generation_id, publication_state)
           VALUES (?, 'RETD', 0.25, ?, ?, 'published')`,
        )
        .run(retiredCoinId, NOW_SEC, GENERATION_ID);
      sqlite
        .prepare(
          `UPDATE dex_liquidity_publication_generations
           SET expected_row_count = ?, written_row_count = ?, current_row_count = ?
           WHERE generation_id = ?`,
        )
        .run(
          EXPECTED_GENERATION_ROWS + 1,
          EXPECTED_GENERATION_ROWS + 1,
          EXPECTED_GENERATION_ROWS + 1,
          GENERATION_ID,
        );
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }

    await computePriceGeneration(db, makeUsdPricePools(30), NOW_SEC, undefined, USD_POOL_PRIMARY_PRICES);

    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dex_prices WHERE updated_at = ?").get(NOW_SEC),
    ).toEqual({ count: 30 });
  });

  it("publishes liquidity and available depth together, clearing missing history", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    const stability = new Map([["usdt-tether", 0.9], ["usdc-circle", 0]]);
    await publishLiquidity(db, stability);
    expect(sqlite.prepare(
      `SELECT stablecoin_id, depth_stability FROM dex_liquidity ORDER BY stablecoin_id`,
    ).all()).toEqual(
      [...ACTIVE_STABLECOINS.map((coin) => ({
        stablecoin_id: coin.id, depth_stability: stability.get(coin.id) ?? null,
      })), { stablecoin_id: "__global__", depth_stability: null }]
        .sort((a, b) => a.stablecoin_id.localeCompare(b.stablecoin_id)),
    );
    expect(sqlite.prepare(
      `SELECT total_tvl_usd, liquidity_score, depth_stability, publication_generation_id
       FROM dex_liquidity WHERE stablecoin_id = 'usdt-tether'`,
    ).get()).toEqual({
      total_tvl_usd: 1_000_000, liquidity_score: 78, depth_stability: 0.9,
      publication_generation_id: `dex-liquidity-${NOW_SEC + 1}`,
    });
    expect(sqlite.prepare(
      `SELECT COUNT(*) AS count FROM dex_liquidity_run_rows
       WHERE generation_id = ? AND depth_stability IS NOT NULL`,
    ).get(`dex-liquidity-${NOW_SEC + 1}`)).toEqual({ count: 2 });
  });

  it("never backfills an intentionally missing primary from the stablecoins cache", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('stablecoins', ?, ?)")
      .run(JSON.stringify({ peggedAssets: [{ id: "usdt-tether", price: 1 }] }), NOW_SEC);
    const cacheReads: string[] = [];
    const guarded = makeNoopD1({
      prepare: (sql: string) => {
        if (/\bFROM cache\b/i.test(sql)) cacheReads.push(sql);
        return db.prepare(sql);
      },
      batch: <T = unknown>(statements: D1PreparedStatement[]) => db.batch<T>(statements),
    });
    const primaryPrices = new Map([["usdc-circle", 1]]);
    const diagnostics = await computePriceGeneration(guarded, makePricePoolMap([{
      stablecoinId: "usdt-tether", poolId: "ethereum:trusted", project: "curve",
      chain: "ethereum", tvlUsd: 100_000, price: 1, source: "dl",
    }]), NOW_SEC, GENERATION_ID, primaryPrices);
    expect(cacheReads).toEqual([]);
    expect(readPublicPrices(sqlite)).toEqual([]);
    expect(diagnostics.withheldByStablecoin).toEqual([{
      stablecoinId: "usdt-tether", reason: "primary-missing", observationCount: 1, totalTvlUsd: 100_000,
    }]);
    expect([...primaryPrices]).toEqual([["usdc-circle", 1]]);
  });

  for (const scenario of DEX_PRICE_SCENARIOS) {
    it(scenario.label, async () => {
      const result = await runPriceScenario(scenario);
      for (const [index, step] of scenario.steps.entries()) {
        const actual = result.steps[index];
        expect(actual?.rows).toEqual(step.expectedRows);
        expectPriceStageEmpty(result.sqlite, result.generationId);
        if (step.expectedDiagnostics !== undefined) {
          const expected = step.expectedDiagnostics as {
            retention?: { durationMs?: unknown };
          };
          expect(actual?.diagnostics).toEqual(
            expected.retention
              ? {
                  ...expected,
                  retention: {
                    ...expected.retention,
                    durationMs: expect.any(Number),
                  },
                }
              : expected,
          );
        }
      }
      expectCompleteGeneration(result.sqlite, result.generationId, scenario.expectedGeneration);
    });
  }

  it("prunes only a bounded set of expired failed stages and protects live generations", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    const explicitlyProtected = `${GENERATION_ID}-in-flight`;
    const insertStage = sqlite.prepare(
      `INSERT INTO dex_price_run_rows
        (generation_id, stablecoin_id, symbol, dex_price_usd, source_pool_count,
         source_total_tvl, updated_at)
       VALUES (?, ?, 'TST', 1, 1, 100000, ?)`,
    );
    for (let index = 0; index < 10; index++) {
      insertStage.run(`failed-${index}`, `failed-coin-${index}`, NOW_SEC - 10 * 24 * 60 * 60 + index);
    }
    insertStage.run("recent-failed", "recent-coin", NOW_SEC - 60);
    insertStage.run("at-cutoff", "boundary-coin", NOW_SEC - 3 * 60 * 60);
    insertStage.run(GENERATION_ID, "live-coin", NOW_SEC - 30 * 24 * 60 * 60);
    insertStage.run(explicitlyProtected, "in-flight-coin", NOW_SEC - 30 * 24 * 60 * 60);
    sqlite.prepare(
      `INSERT INTO dex_liquidity_publication_generations (
         generation_id, started_at, state, expected_row_count, written_row_count, created_at
       ) VALUES ('active-staged', ?, 'staged', 1, 1, ?)`,
    ).run(NOW_SEC - 30 * 24 * 60 * 60, NOW_SEC - 30 * 24 * 60 * 60);
    insertStage.run("active-staged", "active-coin", NOW_SEC - 30 * 24 * 60 * 60);

    const retention = await pruneExpiredDexPriceStages(db, explicitlyProtected, NOW_SEC);

    expect(retention.deletedRows).toBe(DEX_PRICE_STAGE_RETENTION_GENERATIONS_PER_RUN);
    expect(retention.cutoff).toBe(NOW_SEC - 3 * 60 * 60);
    expect(retention.error).toBeNull();
    expect(
      sqlite
        .prepare("SELECT generation_id FROM dex_price_run_rows ORDER BY generation_id")
        .all()
        .map((row) => row.generation_id),
    ).toEqual([
      GENERATION_ID,
      "active-staged",
      "at-cutoff",
      explicitlyProtected,
      "failed-8",
      "failed-9",
      "recent-failed",
    ].sort());
  });

  it("reports price-stage cleanup errors without throwing", async () => {
    const db = makeNoopD1({
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error("price-stage retention unavailable");
          },
        }),
      }),
    });

    const retention = await pruneExpiredDexPriceStages(db, GENERATION_ID, NOW_SEC);

    expect(retention.deletedRows).toBe(0);
    expect(retention.error).toBe("price-stage retention unavailable");
  });

  it("keeps prior liquidity and depth together when a later staging batch fails", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    const before = sqlite.prepare("SELECT * FROM dex_liquidity ORDER BY stablecoin_id").all();
    await expect(publishLiquidity(failAfterSuccessfulBatches(db, 1), new Map([["usdt-tether", 0.9]])))
      .rejects.toThrow("injected D1 batch failure");
    expect(sqlite.prepare("SELECT * FROM dex_liquidity ORDER BY stablecoin_id").all()).toEqual(before);
  });

  it("keeps prior liquidity and depth together when generation acceptance fails", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    const before = sqlite.prepare("SELECT * FROM dex_liquidity ORDER BY stablecoin_id").all();
    sqlite.exec(`CREATE TRIGGER fail_generation_acceptance BEFORE UPDATE ON dex_liquidity_publication_generations
      WHEN NEW.generation_id = 'dex-liquidity-${NOW_SEC + 1}' AND NEW.state = 'published'
      BEGIN SELECT RAISE(ABORT, 'injected generation acceptance failure'); END`);
    await expect(publishLiquidity(db, new Map([["usdt-tether", 0.9]])))
      .rejects.toThrow("injected generation acceptance failure");
    expect(sqlite.prepare("SELECT * FROM dex_liquidity ORDER BY stablecoin_id").all()).toEqual(before);
  });

  it("retains complete new liquidity and depth when later prices and history fail", async () => {
    const { sqlite, db } = openPublishedDexGeneration();
    const { generationId } = await publishLiquidity(db, new Map([["usdt-tether", 0.9]]));
    assert(typeof generationId === "string", "liquidity publication must return its accepted generation");
    const accepted = sqlite.prepare("SELECT * FROM dex_liquidity ORDER BY stablecoin_id").all();
    await expect(computePriceGeneration(failAfterSuccessfulBatches(db, 0), makeUsdPricePools(30),
      NOW_SEC + 1, generationId, USD_POOL_PRIMARY_PRICES)).rejects.toThrow("injected D1 batch failure");
    sqlite.exec(`CREATE TRIGGER fail_history BEFORE INSERT ON dex_liquidity_history
      BEGIN SELECT RAISE(ABORT, 'injected history failure'); END`);
    expect(await writeHistoricalSnapshots(db, new Map(), undefined, NOW_SEC + 1))
      .toMatchObject({ writeFailed: true });
    expect(sqlite.prepare("SELECT * FROM dex_liquidity ORDER BY stablecoin_id").all()).toEqual(accepted);
    expect(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM dex_liquidity WHERE publication_generation_id = ?",
    ).get(generationId)).toEqual({ count: EXPECTED_GENERATION_ROWS });
  });
});
