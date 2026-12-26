import { afterEach, describe, expect, it, vi } from "vitest";
import { DEX_FRESHNESS_SEC, DEX_PROTOCOL_SOURCE_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { D1Database } from "@shared/types/cloudflare-runtime";
import { matchRows, mockD1, type MockD1Database } from "@shared/test-utils/mock-d1";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { buildStoredChallengerPoolsJson, publishDexPriceChallengerSnapshots, selectDexPriceChallengerRowsFromPools } from "../challenger-publish";
import { loadPublishedDexPoolChallengers } from "../../../lib/dex-liquidity-challengers/load";
import { CHALLENGER_LINEAGE_PRICE } from "../../../lib/dex-liquidity-challengers/types";
import { buildStoredTopPoolsJson } from "../persistence";
import { loadDexPoolChallengers } from "../../../lib/depeg-helpers";
import { normalizeTopPools } from "../../../lib/dex-liquidity-response";
import { POOL_CHALLENGE_MIN_TVL } from "../../../lib/price-depeg-voting-policy";
import { filterRetainedPools } from "../scoring-helpers";
import { seedPublishedDexGeneration } from "./scoring-test-support";
import { scorePoolGraph } from "./scoring-test-builders";
import { CURVE_NAV_SPOT_QUOTE_POLICY, type PoolEntry } from "../types";
import { makeClockedCurveNavPool } from "./fixtures/curve-stableswap-ng-fixtures";

const loaderFixtures = createLatestSchemaFixtureTracker();
function loaderScenario(snapshotAt = 100, hasRows = 1) {
  const h = loaderFixtures.open();
  h.sqlite.prepare("INSERT INTO dex_price_challenger_snapshots (stablecoin_id, snapshot_at, published_at, has_rows, source_coverage_complete) VALUES ('coin-a', ?, 110, ?, 1)").run(snapshotAt, hasRows);
  h.sqlite.prepare("INSERT INTO dex_prices (stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl, price_sources_json, updated_at) VALUES ('coin-a', 'A', 0.98, 1, 50000, ?, 1100)").run(JSON.stringify([{ protocol: "legacy", chain: "Base", price: 0.98, tvl: 50_000 }]));
  const payload = (gen: number, poolId: string, price = 1, tvl = 20_000) => {
    h.sqlite.prepare("INSERT INTO dex_price_challengers (stablecoin_id, snapshot_at, pool_id, chain, protocol, source_family, price_usd, tvl_usd) VALUES ('coin-a', ?, ?, 'Ethereum', 'curve', 'published', ?, ?)").run(gen, poolId, price, tvl);
  };
  return { ...h, payload };
}
afterEach(() => loaderFixtures.closeAll());

const SNAPSHOT = 1_700_000_000, COIN = ACTIVE_STABLECOINS[0]!.id;
const publicationInput = (generationId: string, pools = challengerPools(1), snapshotAt = SNAPSHOT, coin = COIN) => ({
  generationId, snapshotAt, retainedPoolsByStablecoin: new Map([[coin, pools]]), minPoolTvlUsd: 20_000, admissionNowSec: snapshotAt,
});
const readPublishedPools = (db: D1Database, now: number) => loadPublishedDexPoolChallengers(db, 20_000, 1_000, now);
const publishedPoolIds = (r: Awaited<ReturnType<typeof readPublishedPools>>, coin: string) => r.challengersByStablecoin.get(coin)?.map((row) => row.poolId);
const loadedPools = async (db: D1Database, coin = COIN) => publishedPoolIds(await readPublishedPools(db, SNAPSHOT + 100), coin);
const challengerPools = (count: number): PoolEntry[] => Array.from({ length: count }, (_, i) => ({
  poolId: `pool-${String(i).padStart(2, "0")}`, project: "curve", chain: "Ethereum", tvlUsd: 100_000, symbol: "USDT-USDC",
  volumeUsd1d: 10_000, volumeUsd7d: 70_000, poolType: "curve-stableswap", source: "dl", price: 1 + i / 100_000, priceObservedAt: SNAPSHOT - 60,
}));
const challengerCounterparty = (source: string, priceUsd: number, observedAtSec = SNAPSHOT - 60) => ({ stablecoinId: "usdc-circle", source, priceUsd, observedAtSec });
const lineagePoolId = (i: number) => `ethereum:0x${String(i + 1).repeat(40)}`;
const setChallengerFallback = (sqlite: ReturnType<typeof seedPublishedDexGeneration>["sqlite"], topPools: string, challengerJson: string | null = null) => {
  sqlite.prepare("UPDATE dex_liquidity SET top_pools_json = ?, challenger_pools_json = ? WHERE stablecoin_id = ?").run(topPools, challengerJson, COIN);
  sqlite.prepare("UPDATE dex_price_challenger_heads_v2 SET source_coverage_complete = 0 WHERE stablecoin_id = ?").run(COIN);
};

describe("challenger publish", () => {
  it("bounds cross-source quote support before admission, dedupe, ranking and storage", () => {
    const crossSource = {...challengerPools(1)[0]!, tvlUsd: 1_000_000, priceEvidenceTvlUsd: 10_000, priceSource: "cg_onchain" as const };
    expect(selectDexPriceChallengerRowsFromPools(COIN, [crossSource], 20_000, SNAPSHOT)).toEqual([]);
    expect(selectDexPriceChallengerRowsFromPools(COIN, [crossSource], 5_000, SNAPSHOT)).toEqual([
      expect.objectContaining({ sourceFamily: "cg_onchain", tvlUsd: 10_000, priceObservedAt: SNAPSHOT - 60 }),
    ]);
    const sameSource = { ...crossSource, tvlUsd: 30_000, priceEvidenceTvlUsd: undefined, priceSource: undefined };
    expect(selectDexPriceChallengerRowsFromPools(COIN, [crossSource, sameSource], 5_000, SNAPSHOT)).toEqual([expect.objectContaining({ sourceFamily: "dl", tvlUsd: 30_000 })]);
  });

  it("excludes blocked dead DEX pools from challenger selection", () => {
    const base = { ...challengerPools(1)[0]!, symbol: "USR-USDC", poolType: "generic" as const, priceObservedAt: undefined };
    const rows = selectDexPriceChallengerRowsFromPools("usr-resolv", [
      { ...base, poolId: "ethereum:bunni-1", project: "bunni-ethereum", tvlUsd: 1_451_774, source: "gecko_terminal", price: 0.9993 },
      { ...base, poolId: "ethereum:curve-1", project: "curve", tvlUsd: 64_711, poolType: "curve-stableswap", source: "dl", price: 0.1152 },
    ], 20_000);
    expect(rows).toEqual([expect.objectContaining({ poolId: "ethereum:curve-1", protocol: "curve", priceUsd: 0.1152, tvlUsd: 64_711 })]);
  });

  it("retains a qualifying minority protocol before applying the TVL coverage cutoff", () => {
    const mk = (poolId: string, project: string, tvlUsd: number, price: number): PoolEntry => ({
      ...challengerPools(1)[0]!, poolId, project, chain: "MegaETH", tvlUsd, symbol: "USDm-pair", poolType: "generic", source: "gecko_terminal", price, priceObservedAt: undefined,
    });
    const rows = selectDexPriceChallengerRowsFromPools("usdm-mega", [
      mk("megaeth:kumbaya-btc", "kumbaya", 2_737_890, 0.99911), mk("megaeth:kumbaya-mega", "kumbaya", 665_442, 1.00165),
      mk("megaeth:kumbaya-stcusd", "kumbaya", 431_793, 1.00091), mk("megaeth:kumbaya-usdt0", "kumbaya", 194_442, 1.0013),
      mk("megaeth:prism-usdt0", "prism-megaeth", 173_064, 1.0013),
    ], 100_000);
    expect(rows.map((r) => r.poolId)).toContain("megaeth:prism-usdt0");
    expect(new Set(rows.map((r) => r.protocol))).toEqual(new Set(["kumbaya", "prism-megaeth"]));
  });

  it("caps protocol representatives deterministically when more than 50 protocols qualify", () => {
    const pools = challengerPools(55).map((p, i): PoolEntry => ({
      ...p, project: `protocol-${String(i).padStart(2, "0")}`, tvlUsd: 1_000_000 - i * 1_000, poolType: "generic", source: "gecko_terminal", price: 1, priceObservedAt: undefined,
    }));
    const rows = selectDexPriceChallengerRowsFromPools("test-coin", pools, 100_000);
    expect(rows).toHaveLength(50);
    expect(rows.map((r) => r.protocol)).toEqual(Array.from({ length: 50 }, (_, i) => `protocol-${String(i).padStart(2, "0")}`));
  });

  it("packs independent representatives first and retains alternate receipts in both wire formats", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    const coin = "usg-tangent";
    const [first, duplicate, independent, legacy] = challengerPools(4).map((pool, index): PoolEntry => ({
      ...pool,
      poolId: lineagePoolId(index),
      project: ["uniswap-v3", "balancer", "curve", "sushiswap"][index]!,
      price: 0.92,
      ...(index < 3 && { source: "direct_api", priceCounterparty: challengerCounterparty(index === 2 ? "binance" : "kraken", 0.92, SNAPSHOT - 30) }),
    }));
    first!.priceObservedAt = SNAPSHOT - 30;
    duplicate!.tvlUsd = 1_000_000;
    const pools = [duplicate!, independent!, first!, legacy!];
    const expected = pools.map(({ poolId }) => poolId).sort();
    try {
      expect(selectDexPriceChallengerRowsFromPools(coin, [duplicate!, first!], 20_000, SNAPSHOT).map((row) => row.poolId)).toEqual([first!.poolId, duplicate!.poolId]);
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, pools, SNAPSHOT, coin));
      expect((await loadedPools(db, coin))?.sort()).toEqual(expected);
      const stored = JSON.parse(buildStoredChallengerPoolsJson(coin, pools, 20_000, SNAPSHOT)!);
      expect(stored.map((row: { poolId: string }) => row.poolId).sort()).toEqual(expected);
      const topPools = buildStoredTopPoolsJson(coin, pools, SNAPSHOT);
      expect(JSON.parse(topPools).filter((row: { price?: number }) => row.price !== undefined).map((row: { poolId: string }) => row.poolId)).toEqual([legacy!.poolId]);
      expect(normalizeTopPools(topPools).map((row) => row.price)).toEqual([0.92, 0.92, 0.92, 0.92]);
    } finally { sqlite.close(); }
  });

  it("stores NULL and omits both lineage keys when a pool has no proven counterparty", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId));
      expect(sqlite.prepare("SELECT price_lineage_json FROM dex_price_challenger_payloads_v2").get()).toEqual({ price_lineage_json: null });
      const [row] = (await loadDexPoolChallengers(db, 20_000, 1_000, SNAPSHOT + 100)).get(COIN)!;
      expect(row).not.toHaveProperty("pricePoolKeys");
      expect(row).not.toHaveProperty("upstreamKeys");
    } finally { sqlite.close(); }
  });

  it("exposes a complete $6M receipt only to lineage-aware readers and excludes incomplete evidence", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    const pools = ["bitstamp+coingecko", "bitstamp+kraken"].map((source, index): PoolEntry => ({
      ...challengerPools(1)[0]!, chain: "ethereum", poolId: lineagePoolId(index),
      project: "uniswap-v3", price: 0.98, source: "direct_api", tvlUsd: 6_000_000,
      priceCounterparty: challengerCounterparty(source, 0.98),
    }));
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, pools));
      expect(await loadedPools(db)).toEqual([pools[1]!.poolId]);
      expect(sqlite.prepare("SELECT typeof(price_usd) AS price_type FROM dex_price_challenger_payloads_v2").all()).toEqual([expect.objectContaining({ price_type: "text" })]);
      const topPools = buildStoredTopPoolsJson(COIN, pools, SNAPSHOT);
      expect(normalizeTopPools(topPools).map(({ price }) => price)).toEqual([0.98, 0.98]);
      expect(JSON.parse(topPools).map((pool: { price?: number }) => pool.price)).toEqual([undefined, undefined]);
      const challengerJson = buildStoredChallengerPoolsJson(COIN, pools, 20_000, SNAPSHOT)!;
      expect(JSON.parse(challengerJson)).toEqual([expect.objectContaining({ lineagePriceUsd: 0.98 })]);
      expect(JSON.parse(challengerJson)[0]).not.toHaveProperty("priceUsd");
      setChallengerFallback(sqlite, topPools, challengerJson);
      expect(await loadedPools(db)).toEqual([pools[1]!.poolId]);
    } finally { sqlite.close(); }
  });

  it("admits independent quotes before packing when an expired conversion overlaps both", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    const pools = ["kraken", "binance", "kraken+binance"].map((source, index): PoolEntry => {
      const at = SNAPSHOT - (index === 2 ? 90 * 60 : 12);
      return {
        ...challengerPools(1)[0]!, chain: "ethereum", poolId: lineagePoolId(index),
        project: ["uniswap-v3", "balancer", "curve"][index]!, source: "direct_api",
        price: 0.92, tvlUsd: 1_000_000, priceObservedAt: at,
        priceCounterparty: challengerCounterparty(source, 0.92, at),
      };
    });
    try {
      const expected = pools.slice(0, 2).map(({ poolId }) => poolId);
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, pools));
      expect(await loadedPools(db)).toEqual(expected);
      const topPools = buildStoredTopPoolsJson(COIN, pools, SNAPSHOT);
      setChallengerFallback(sqlite, topPools);
      expect(await loadedPools(db)).toEqual(expected);
      expect(normalizeTopPools(topPools).map(({ price }) => price)).toEqual([0.92, 0.92, 0.92]);
    } finally { sqlite.close(); }
  });

  it("uses bounded quote support under an incomplete head while retaining displayed inventory", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    const pool = { ...challengerPools(1)[0]!, tvlUsd: 6_000_000, price: 0.92 };
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, []));
      for (const support of [60_000, 200_000]) {
        const topPools = buildStoredTopPoolsJson(COIN, [{ ...pool, priceEvidenceTvlUsd: support }], SNAPSHOT);
        setChallengerFallback(sqlite, topPools);
        expect(JSON.parse(topPools)[0]).not.toHaveProperty("price");
        expect(normalizeTopPools(topPools)[0]).toMatchObject({ price: 0.92, tvlUsd: 6_000_000 });
        const actual = await loadDexPoolChallengers(db, POOL_CHALLENGE_MIN_TVL, 1_000, SNAPSHOT + 100);
        expect(actual.get(COIN)?.map(({ tvlUsd }) => tvlUsd)).toEqual(support < POOL_CHALLENGE_MIN_TVL ? undefined : [support]);
      }
    } finally { sqlite.close(); }
  });

  it.each(["current", "pre-migration", "old writer", "invalid receipt", "empty envelope"] as const)(
    "round-trips the price-forming pool and conversion venue through %s storage", async (mode) => {
      const { db, sqlite, generationId } = seedPublishedDexGeneration();
      try {
        if (mode === "pre-migration") sqlite.exec("ALTER TABLE dex_price_challenger_payloads_v2 DROP COLUMN price_lineage_json");
        const pool: PoolEntry = {...challengerPools(1)[0]!, poolId: lineagePoolId(0), source: "direct_api", priceCounterparty: challengerCounterparty("bitstamp", 1) };
        const independentCoin = "eurc-circle";
        await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, [pool], SNAPSHOT, independentCoin));
        if (mode === "old writer") sqlite.exec("UPDATE dex_price_challenger_payloads_v2 SET price_lineage_json = NULL, price_usd = 1");
        if (mode === "invalid receipt") sqlite.exec("UPDATE dex_price_challenger_payloads_v2 SET price_lineage_json = 'garbage'");
        if (mode === "empty envelope") sqlite.exec("UPDATE dex_price_challenger_payloads_v2 SET price_lineage_json = '{}'");
        const loaded = (await loadDexPoolChallengers(db, 20_000, 1_000, SNAPSHOT + 100)).get(independentCoin)?.[0];
        expect(loaded?.upstreamKeys).toEqual(mode === "current" ? [pool.poolId, "venue:bitstamp"] : undefined);
        expect(loaded?.price).toEqual(mode === "current" || mode === "old writer" ? 1 : undefined);
      } finally { sqlite.close(); }
    },
  );

  it("stores the actual cross-source support and original quote clock, not retained inventory value", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    const cross = [{ ...challengerPools(1)[0]!, tvlUsd: 1_000_000, priceEvidenceTvlUsd: 10_000, priceSource: "cg_onchain" as const }];
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, cross));
      expect(await loadedPools(db)).toEqual([]);
      await publishDexPriceChallengerSnapshots(db, { ...publicationInput(generationId, cross), minPoolTvlUsd: 5_000 });
      const loaded = await loadPublishedDexPoolChallengers(db, 5_000, 1_000, SNAPSHOT + 100);
      expect(loaded.challengersByStablecoin.get(COIN)).toEqual([expect.objectContaining({ sourceFamily: "cg_onchain", tvlUsd: 10_000, priceObservedAt: SNAPSHOT - 60 })]);
    } finally { sqlite.close(); }
  });

  it("publishes exact shrinking and empty replacements at an unchanged source clock", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, challengerPools(3)));
      expect(await loadedPools(db)).toEqual(["pool-00", "pool-01", "pool-02"]);
      const first = sqlite.prepare("SELECT publication_id FROM dex_price_challenger_heads_v2 WHERE stablecoin_id = ?").get(COIN);
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId));
      expect(await loadedPools(db)).toEqual(["pool-00"]);
      const second = sqlite.prepare("SELECT publication_id FROM dex_price_challenger_heads_v2 WHERE stablecoin_id = ?").get(COIN);
      expect(Number(second?.publication_id)).toBeGreaterThan(Number(first?.publication_id));
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, []));
      expect(await loadedPools(db)).toEqual([]);
      expect(sqlite.prepare("SELECT has_rows FROM dex_price_challenger_heads_v2 WHERE stablecoin_id = ?").get(COIN)).toEqual({ has_rows: 0 });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_challenger_payloads_v2").get()).toEqual({ count: 0 });
    } finally { sqlite.close(); }
  });

  it("publishes the complete active inventory, bounded payloads and authoritative empty members", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    const pools = challengerPools(60);
    const input = { ...publicationInput(generationId, pools), consumeRetainedPools: true };
    try {
      const result = await publishDexPriceChallengerSnapshots(db, input);
      expect(result).toEqual({ publishedStablecoins: ACTIVE_STABLECOINS.length, skippedStablecoins: 0 });
      expect(await loadedPools(db)).toHaveLength(50);
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_challenger_heads_v2 WHERE has_rows = 0").get()).toEqual({ count: ACTIVE_STABLECOINS.length - 1 });
      expect(input.retainedPoolsByStablecoin.size).toBe(0);
      expect(pools).toEqual([]);
    } finally { sqlite.close(); }
  });

  it("keeps interrupted and failed later staging private", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    const bulk = { ...publicationInput(generationId), retainedPoolsByStablecoin: new Map(ACTIVE_STABLECOINS.slice(0, 8).map((c) => [c.id, challengerPools(60)])) };
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId));
      const controller = new AbortController();
      let n = 0, b = 0;
      const interrupted = { ...db, batch: async <T>(s: D1PreparedStatement[]) => { const r = await db.batch<T>(s); if (++n === 1) controller.abort(new Error("interrupted staging")); return r; } };
      await expect(publishDexPriceChallengerSnapshots(interrupted, bulk, controller.signal)).rejects.toThrow("interrupted staging");
      expect(await loadedPools(db)).toEqual(["pool-00"]);
      const failed = { ...db, batch: async <T>(s: D1PreparedStatement[]) => { if (++b === 2) throw new Error("later payload failed"); return db.batch<T>(s); } };
      await expect(publishDexPriceChallengerSnapshots(failed, bulk)).rejects.toThrow("later payload failed");
      expect(await loadedPools(db)).toEqual(["pool-00"]);
    } finally { sqlite.close(); }
  });

  it.each([false, true])("rejects interleaved same-clock losers without exposing a payload union (empty winner: %s)", async (emptyWinner) => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId));
      let interposed = false;
      const racing = { ...db, batch: async <T>(s: D1PreparedStatement[]) => {
        const r = await db.batch<T>(s);
        if (!interposed) { interposed = true; expect(await loadedPools(db)).toEqual(["pool-00"]); await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, emptyWinner ? [] : [{ ...challengerPools(1)[0]!, poolId: "winner" }])); }
        return r;
      } };
      expect(await publishDexPriceChallengerSnapshots(racing, publicationInput(generationId, [{ ...challengerPools(1)[0]!, poolId: "loser" }]))).toEqual({ publishedStablecoins: 0, skippedStablecoins: ACTIVE_STABLECOINS.length });
      expect(await loadedPools(db)).toEqual(emptyWinner ? [] : ["winner"]);
    } finally { sqlite.close(); }
  });

  it("preserves newer old-Worker snapshots until a nonregressing first v2 publication", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    try {
      sqlite.prepare("INSERT INTO dex_price_challenger_snapshots (stablecoin_id, snapshot_at, published_at, has_rows, source_coverage_complete) VALUES (?, ?, ?, 0, 1)").run(COIN, SNAPSHOT + 1, SNAPSHOT + 1);
      expect((await publishDexPriceChallengerSnapshots(db, publicationInput(generationId))).skippedStablecoins).toBe(1);
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_challenger_heads_v2 WHERE stablecoin_id = ?").get(COIN)).toEqual({ count: 0 });
      expect(await loadedPools(db)).toEqual([]);
      sqlite.prepare("UPDATE dex_liquidity SET updated_at = ?").run(SNAPSHOT + 1);
      expect((await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, challengerPools(1), SNAPSHOT + 1))).skippedStablecoins).toBe(0);
      expect(await loadedPools(db)).toEqual(["pool-00"]);
    } finally { sqlite.close(); }
  });

  it("refuses superseded liquidity generations and lower source clocks", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId));
      expect((await publishDexPriceChallengerSnapshots(db, publicationInput("not-current", []))).publishedStablecoins).toBe(0);
      sqlite.prepare("UPDATE dex_liquidity SET updated_at = ?").run(SNAPSHOT - 1);
      expect(await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, [], SNAPSHOT - 1))).toEqual({ publishedStablecoins: 0, skippedStablecoins: ACTIVE_STABLECOINS.length });
      expect(await loadedPools(db)).toEqual(["pool-00"]);
    } finally { sqlite.close(); }
  });

  it("rolls back pointer acceptance and retries without changing the allocated payload", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId));
      let attempts = 0;
      const retrying = { ...db, batch: async <T>(s: D1PreparedStatement[]) => {
        if (s.length === 4 && ++attempts === 1) { await expect(db.batch([...s, db.prepare("SELECT * FROM missing_pointer_retry_fixture")])).rejects.toThrow(); expect(await loadedPools(db)).toEqual(["pool-00"]); throw new Error("D1 DB is overloaded during pointer batch"); }
        return db.batch<T>(s);
      } };
      await publishDexPriceChallengerSnapshots(retrying, publicationInput(generationId, [{ ...challengerPools(1)[0]!, poolId: "replacement" }]));
      expect(attempts).toBe(2);
      expect(await loadedPools(db)).toEqual(["replacement"]);
    } finally { sqlite.close(); }
  });

  it("reclaims interrupted staging in bounded passes after the writer-age bound while protecting heads and live writers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(SNAPSHOT * 1000);
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    const insPayload = "INSERT INTO dex_price_challenger_payloads_v2 (publication_id, stablecoin_id, pool_id, chain, protocol, source_family, price_usd, tvl_usd)";
    const livePools = () => sqlite.prepare("SELECT pool_id FROM dex_price_challenger_payloads_v2 WHERE publication_id IN (1, 3, 4) ORDER BY publication_id").all();
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, []));
      sqlite.exec(`INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES ('outside-active', 1, 1);
        ${insPayload} VALUES (1, 'outside-active', 'protected', 'Ethereum', 'curve', 'dl', 1, 100000);`);
      const failed = { ...db, batch: async <T>(s: D1PreparedStatement[]) => { await db.batch<T>(s); throw new Error("interrupted after durable staging"); } };
      await expect(publishDexPriceChallengerSnapshots(failed, { ...publicationInput(generationId), retainedPoolsByStablecoin: new Map(ACTIVE_STABLECOINS.slice(0, 8).map((c) => [c.id, challengerPools(60)])) })).rejects.toThrow("interrupted after durable staging");
      const staged = Number(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_challenger_payloads_v2 WHERE publication_id = 2").get()?.count);
      expect(staged).toBeGreaterThan(0);
      sqlite.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?) ${insPayload} SELECT 2, 'bulk', 'pool-' || n, 'Ethereum', 'curve', 'dl', 1, 100000 FROM seq`).run(1301 - staged);
      sqlite.prepare("INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at) VALUES (3, ?, 1, ?), (4, ?, 1, ?)").run(generationId, SNAPSHOT + 1, generationId, SNAPSHOT + 1801);
      sqlite.exec(`${insPayload} VALUES (3, 'boundary', 'boundary', 'Ethereum', 'curve', 'dl', 1, 100000), (4, 'live', 'live', 'Ethereum', 'curve', 'dl', 1, 100000);`);
      vi.setSystemTime((SNAPSHOT + 1801) * 1000);
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, []));
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dex_price_challenger_payloads_v2 WHERE publication_id = 2").get()).toEqual({ count: 51 });
      expect(sqlite.prepare("SELECT sealed FROM dex_price_challenger_publications_v2 WHERE publication_id = 2").get()).toEqual({ sealed: 0 });
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, []));
      expect(sqlite.prepare("SELECT publication_id FROM dex_price_challenger_publications_v2 WHERE publication_id = 2").get()).toBeUndefined();
      expect(livePools()).toEqual([{ pool_id: "protected" }, { pool_id: "boundary" }, { pool_id: "live" }]);
      vi.setSystemTime((SNAPSHOT + 1802) * 1000);
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, []));
      expect(livePools()).toEqual([{ pool_id: "protected" }, { pool_id: "live" }]);
    } finally { sqlite.close(); vi.useRealTimers(); }
  });

  it("rolls back pointer acceptance if its associated cleanup fails", async () => {
    const { db, sqlite, generationId } = seedPublishedDexGeneration();
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId));
      sqlite.exec(`CREATE TEMP TRIGGER fail_challenger_cleanup BEFORE DELETE ON dex_price_challenger_payloads_v2
        BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END`);
      await expect(publishDexPriceChallengerSnapshots(db, publicationInput(generationId, []))).rejects.toThrow("cleanup failed");
      expect(await loadedPools(db)).toEqual(["pool-00"]);
    } finally { sqlite.close(); }
  });
});

describe("challenger load", () => {
  it("expires dated pool votes independently of the head and fences its undated fallback", async () => {
    const { db, sqlite } = loaderScenario(SNAPSHOT), observedAt = SNAPSHOT - 28 * 60;
    sqlite.prepare("UPDATE dex_prices SET updated_at = ? WHERE stablecoin_id = 'coin-a'").run(SNAPSHOT);
    sqlite.exec(`INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed) VALUES (1, 'liquidity', ${SNAPSHOT}, ${SNAPSHOT}, 1);
      INSERT INTO dex_price_challenger_payloads_v2 (publication_id, stablecoin_id, pool_id, chain, protocol, source_family, price_usd, tvl_usd, price_observed_at)
      VALUES (1, 'coin-a', 'aero', 'Base', 'aero', 'direct_api', 0.92, 1000000, ${observedAt}), (1, 'coin-a', 'aerodrome', 'Base', 'aerodrome', 'direct_api', 0.92, 1000000, ${observedAt});
      INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES ('coin-a', 1, 1);`);
    const read = (now: number) => loadDexPoolChallengers(db, 20_000, DEX_FRESHNESS_SEC, now);
    expect((await read(observedAt + DEX_PROTOCOL_SOURCE_FRESHNESS_SEC)).get("coin-a")).toHaveLength(2);
    expect((await read(SNAPSHOT + 60 * 60)).get("coin-a")).toEqual([]);
    sqlite.exec("UPDATE dex_price_challenger_heads_v2 SET source_coverage_complete = 0");
    expect((await read(SNAPSHOT + 60 * 60)).get("coin-a")).toBeUndefined();
    sqlite.prepare("UPDATE dex_prices SET updated_at = ?, price_sources_json = ?").run(SNAPSHOT + 60, JSON.stringify([{ protocol: "aero", chain: "Base", price: 0.92, tvl: 1_000_000, observedAt }]));
    expect((await read(SNAPSHOT + 60 * 60)).get("coin-a")).toBeUndefined();
  });

  it("reports unusable and aged qualifying rows beside valid ones instead of dropping them", async () => {
    const { db, sqlite } = loaderScenario(SNAPSHOT);
    sqlite.exec(`INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed) VALUES (1, 'liquidity', ${SNAPSHOT}, ${SNAPSHOT}, 1);
      INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES ('coin-a', 1, 1);`);
    const read = async (rows: Array<[string, number | string, number | string, number]>) => {
      sqlite.exec("DELETE FROM dex_price_challenger_payloads_v2");
      for (const [pool, price, tvl, age] of rows) sqlite.prepare("INSERT INTO dex_price_challenger_payloads_v2 (publication_id, stablecoin_id, pool_id, chain, protocol, source_family, price_usd, tvl_usd, price_observed_at) VALUES (1, 'coin-a', ?, 'Base', ?, 'direct_api', ?, ?, ?)").run(pool, pool, price, tvl, SNAPSHOT - age);
      const u = new Set<string>(), ex = new Map();
      const pools = await loadDexPoolChallengers(db, 50_000, DEX_FRESHNESS_SEC, SNAPSHOT, u, ex);
      return { valid: pools.get("coin-a")?.length, unreadable: u.has("coin-a"), excluded: ex.get("coin-a") };
    };
    const valid: [string, number, number, number] = ["aero", 0.97, 90_000, 60];
    expect(await read([valid, ["curve", CHALLENGER_LINEAGE_PRICE, 80_000, 60]])).toEqual({ valid: 1, unreadable: true, excluded: undefined });
    expect(await read([valid, ["curve", CHALLENGER_LINEAGE_PRICE, 49_999, 60]])).toEqual({ valid: 1, unreadable: false, excluded: undefined });
    expect(await read([valid, ["curve", 1, 80_000, 3_600]])).toEqual({ valid: 1, unreadable: false, excluded: [{ price: 1, tvlUsd: 80_000, observedAt: SNAPSHOT - 3_600 }] });
    expect(await read([valid, ["curve", 1, 80_000, DEX_FRESHNESS_SEC + 1]])).toEqual({ valid: 1, unreadable: true, excluded: undefined });
    expect(await read([["curve", 1, "bad", 60]])).toEqual({ valid: 0, unreadable: true, excluded: undefined });
    expect(await read([["curve", 1, -1, 60]])).toEqual({ valid: 0, unreadable: true, excluded: undefined });
  });

  it("keeps stale head and stale legacy-only pools unreadable, and handles malformed legacy top/challenger entries per coin", async () => {
    const { sqlite, db } = loaderFixtures.open(), staleAt = SNAPSHOT - DEX_FRESHNESS_SEC - 60, freshAt = SNAPSHOT - 60;
    const putLiq = (id: string, top: unknown, chal: unknown, at = freshAt) =>
      sqlite.prepare("INSERT OR REPLACE INTO dex_liquidity (stablecoin_id, symbol, total_tvl_usd, pool_count, top_pools_json, challenger_pools_json, updated_at) VALUES (?, ?, 80000, 1, ?, ?, ?)").run(id, id, top == null ? null : JSON.stringify(top), chal == null ? null : JSON.stringify(chal), at);
    const load = async (id: string) => {
      const u = new Set<string>(), pools = await loadDexPoolChallengers(db, 50_000, DEX_FRESHNESS_SEC, SNAPSHOT, u);
      return { ids: pools.get(id)?.map((p) => p.protocol), unreadable: u.has(id) };
    };
    sqlite.exec(`INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed) VALUES (1, 'liq', ${staleAt}, ${staleAt}, 1);
      INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES ('coin-a', 1, 1);
      INSERT INTO dex_price_challenger_payloads_v2 (publication_id, stablecoin_id, pool_id, chain, protocol, source_family, price_usd, tvl_usd, price_observed_at) VALUES (1, 'coin-a', 'eth:curve', 'Ethereum', 'curve', 'direct_api', 1, 80000, ${staleAt});`);
    putLiq("coin-a", null, [{ poolId: "base:aero", chain: "Base", protocol: "aero", priceUsd: 0.96, tvlUsd: 80_000, priceObservedAt: freshAt }]);
    expect(await load("coin-a")).toEqual({ ids: ["aero"], unreadable: true });
    putLiq("coin-a", null, [{ poolId: "eth:curve", chain: "Ethereum", protocol: "curve", priceUsd: 0.96, tvlUsd: 80_000, priceObservedAt: freshAt }]);
    expect(await load("coin-a")).toEqual({ ids: ["curve"], unreadable: false });
    putLiq("coin-stale", [{ poolId: "eth:curve", chain: "Ethereum", project: "curve", price: 1, tvlUsd: 80_000, priceObservedAt: staleAt }], null, staleAt);
    putLiq("coin-dust", [{ poolId: "eth:dust", chain: "Ethereum", project: "curve", price: 1, tvlUsd: 49_999, priceObservedAt: staleAt }], null, staleAt);
    expect(await load("coin-stale")).toEqual({ ids: undefined, unreadable: true });
    expect(await load("coin-dust")).toEqual({ ids: undefined, unreadable: false });
    putLiq("coin-bad-top", [{ poolId: "p1", chain: "Base", project: "curve", price: "bad", tvlUsd: 80_000 }, { poolId: "p2", chain: "Base", project: "aero", price: 0.98, tvlUsd: 80_000, priceObservedAt: freshAt }], null);
    putLiq("coin-null", null, [null, { poolId: "p3", chain: "Base", protocol: "aero", priceUsd: 0.98, tvlUsd: 80_000, priceObservedAt: freshAt }]);
    putLiq("coin-only-null", null, [null]);
    expect(await load("coin-bad-top")).toEqual({ ids: ["aero"], unreadable: true });
    expect(await load("coin-null")).toEqual({ ids: ["aero"], unreadable: true });
    expect(await load("coin-only-null")).toEqual({ ids: undefined, unreadable: true });
  });

  it("reads v2 head and exact payload coherently despite same-clock replacement and old-writer skew", async () => {
    const { db, sqlite, payload } = loaderScenario();
    payload(100, "old-worker");
    sqlite.exec(`INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed) VALUES (1, 'liquidity', 100, 110, 1), (2, 'liquidity', 100, 120, 1);
      INSERT INTO dex_price_challenger_payloads_v2 (publication_id, stablecoin_id, pool_id, chain, protocol, source_family, price_usd, tvl_usd, price_observed_at)
      VALUES (1, 'coin-a', 'accepted', 'Ethereum', 'curve', 'cg_onchain', 1, 20000, 90), (2, 'coin-a', 'staged', 'Base', 'balancer', 'dl', 0.9, 30000, 95);
      INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES ('coin-a', 1, 1);`);
    let switched = false;
    const reader = { ...db, prepare(sql: string) {
      const s = db.prepare(sql);
      if (!sql.includes("SELECT heads.stablecoin_id")) return s;
      const all = s.all.bind(s);
      s.all = async <T>() => { const r = await all<T>(); if (!switched) { sqlite.exec("UPDATE dex_price_challenger_heads_v2 SET publication_id = 2; DELETE FROM dex_price_challenger_payloads_v2 WHERE publication_id = 1; UPDATE dex_price_challenger_snapshots SET snapshot_at = 200;"); payload(200, "new-old-worker"); switched = true; } return r; };
      return s;
    } } as D1Database;
    expect((await loadPublishedDexPoolChallengers(reader, 20_000, 1_000, 220)).challengersByStablecoin.get("coin-a")).toEqual([expect.objectContaining({ poolId: "accepted", sourceFamily: "cg_onchain", priceObservedAt: 90, snapshotAt: 100 })]);
    const next = await loadPublishedDexPoolChallengers(db, 20_000, 1_000, 220);
    expect(publishedPoolIds(next, "coin-a")).toEqual(["staged"]);
    expect((await loadDexPoolChallengers(db, 20_000, 1_000, 220)).get("coin-a")?.[0]?.observedAt).toBe(95);
    sqlite.exec("UPDATE dex_price_challenger_payloads_v2 SET price_observed_at = NULL WHERE publication_id = 2");
    expect((await loadDexPoolChallengers(db, 20_000, 1_000, 220)).get("coin-a")?.[0]?.observedAt).toBeUndefined();
    expect(next.diagnostics.legacyFallbackCoins).toEqual([]);
  });

  it("keeps v2 empty authoritative over old-writer rows, while missing, stale and incomplete v2 use explicit legacy fallback", async () => {
    const { db, sqlite, payload } = loaderScenario();
    payload(100, "old-worker");
    sqlite.exec("INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed) VALUES (1, 'liquidity', 100, 110, 1); INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES ('coin-a', 1, 0);");
    const empty = await readPublishedPools(db, 1_100);
    expect(empty.challengersByStablecoin.get("coin-a")).toEqual([]);
    expect(empty.diagnostics.emptyPublishedCoins).toEqual(["coin-a"]);
    sqlite.exec("UPDATE dex_price_challenger_heads_v2 SET has_rows = 1");
    expect(publishedPoolIds(await readPublishedPools(db, 1_100), "coin-a")).toEqual(["coin-a:legacy:Base"]);
    sqlite.exec("UPDATE dex_price_challenger_heads_v2 SET has_rows = 0, source_coverage_complete = 0");
    const incomplete = await readPublishedPools(db, 1_100);
    expect(incomplete.diagnostics.incompletePublishedCoins).toEqual(["coin-a"]);
    expect(publishedPoolIds(incomplete, "coin-a")).toEqual(["coin-a:legacy:Base"]);
    const stale = await readPublishedPools(db, 1_101);
    expect(stale.diagnostics.staleSnapshotCoins).toEqual(["coin-a"]);
    expect(publishedPoolIds(stale, "coin-a")).toEqual(["coin-a:legacy:Base"]);
  });

  it("keeps a coherent generation when publication switches pointers and cleans old payloads", async () => {
    const { db, sqlite, payload } = loaderScenario();
    payload(100, "old");
    let published = false;
    const reader = { ...db, prepare(sql: string) {
      const s = db.prepare(sql);
      if (!sql.includes("FROM dex_price_challenger_snapshots")) return s;
      const all = s.all.bind(s);
      s.all = async <T>() => { const r = await all<T>(); if (!published) { payload(200, "new"); sqlite.exec("UPDATE dex_price_challenger_snapshots SET snapshot_at = 200, published_at = 210; DELETE FROM dex_price_challengers WHERE snapshot_at = 100"); published = true; } return r; };
      return s;
    } } as D1Database;
    const result = await loadPublishedDexPoolChallengers(reader, 20_000, 1_000, 220);
    expect(published).toBe(true);
    expect(publishedPoolIds(result, "coin-a")).toEqual(["old"]);
    expect(result.diagnostics).toMatchObject({ mode: "published", legacyFallbackCoins: [] });
    expect(publishedPoolIds(await loadPublishedDexPoolChallengers(db, 20_000, 1_000, 220), "coin-a")).toEqual(["new"]);
  });

  it("serves the exact freshness boundary but falls back one second later", async () => {
    const { db, payload } = loaderScenario();
    payload(100, "current");
    const fresh = await readPublishedPools(db, 1_100), stale = await readPublishedPools(db, 1_101);
    expect(publishedPoolIds(fresh, "coin-a")).toEqual(["current"]);
    expect(fresh.diagnostics.staleSnapshotCoins).toEqual([]);
    expect(publishedPoolIds(stale, "coin-a")).toEqual(["coin-a:legacy:Base"]);
    expect(stale.diagnostics.staleSnapshotCoins).toEqual(["coin-a"]);
  });

  it("serves only the generation selected by the published pointer", async () => {
    const { db, payload } = loaderScenario();
    payload(99, "old", 0.5, 90_000); payload(100, "current"); payload(101, "unpublished", 1.5, 100_000);
    expect(publishedPoolIds(await readPublishedPools(db, 1_100), "coin-a")).toEqual(["current"]);
  });

  it("falls back for a missing payload generation but keeps an empty pointer authoritative", async () => {
    const { db, sqlite, payload } = loaderScenario();
    payload(99, "old");
    expect(publishedPoolIds(await readPublishedPools(db, 1_100), "coin-a")).toEqual(["coin-a:legacy:Base"]);
    sqlite.prepare("UPDATE dex_price_challenger_snapshots SET has_rows = 0").run();
    const empty = await readPublishedPools(db, 1_100);
    expect(empty.challengersByStablecoin.get("coin-a")).toEqual([]);
    expect(empty.diagnostics.legacyFallbackCoins).toEqual([]);
  });

  it("filters invalid economics without replacing a complete generation with legacy data", async () => {
    const { db, sqlite, payload } = loaderScenario();
    payload(100, "zero", 0); payload(100, "negative", -1); payload(100, "nonfinite", Infinity); payload(100, "below-minimum", 1, 19_999); payload(100, "at-minimum", 1, 20_000);
    expect(publishedPoolIds(await readPublishedPools(db, 1_100), "coin-a")).toEqual(["at-minimum"]);
    sqlite.prepare("DELETE FROM dex_price_challengers WHERE pool_id = 'at-minimum'").run();
    const filtered = await readPublishedPools(db, 1_100);
    expect(filtered.challengersByStablecoin.get("coin-a")).toEqual([]);
    expect(filtered.diagnostics).toMatchObject({ legacyFallbackCoins: [], mode: "published" });
  });

  const makeSnapRow = (id: string, o: Record<string, unknown> = {}) => ({
    stablecoin_id: id, snapshot_at: 100, published_at: 110, has_rows: 1, source_coverage_complete: 1,
    pool_id: `${id}:published`, chain: "Ethereum", protocol: "published-protocol", source_family: "published", price_usd: 0.998, tvl_usd: 50_000, ...o,
  });
  const makeLegacyTopRow = (id: string, chain: string, tvlUsd: number, price: number) => ({
    stablecoin_id: id, top_pools_json: JSON.stringify([{ poolId: `${id}:legacy-top`, chain, project: "legacy-top", tvlUsd, price }]), updated_at: 100,
  });

  it("does not run the full legacy JSON load when published snapshots cover", async () => {
    const db = mockD1([
      { match: "SELECT stablecoin_id\n     FROM dex_liquidity", rows: [] },
      { match: "SELECT stablecoin_id\n     FROM dex_prices", rows: [] },
      { match: "FROM dex_price_challenger_snapshots", rows: [makeSnapRow("coin-a")] },
    ], { assertMatchesUsed: true }) as MockD1Database;
    const result = await loadPublishedDexPoolChallengers(db, 20_000, 1_000, 120);
    expect(result.diagnostics).toMatchObject({ mode: "published", legacyFallbackCoins: [] });
    expect(result.challengersByStablecoin.get("coin-a")).toEqual([expect.objectContaining({ stablecoinId: "coin-a", poolId: "coin-a:published", sourceFamily: "published", priceUsd: 0.998, tvlUsd: 50_000 })]);
    expect(db.getHistory().some((e) => e.sql.includes("SELECT stablecoin_id, top_pools_json") || e.sql.includes("SELECT stablecoin_id, price_sources_json"))).toBe(false);
  });

  it("loads published challenger snapshots when present, falls back per coin, and keeps empty snapshots authoritative", async () => {
    const db = mockD1([
      matchRows("FROM dex_price_challenger_snapshots", [makeSnapRow("coin-a"), { stablecoin_id: "coin-b", snapshot_at: 100, published_at: 110, has_rows: 0, source_coverage_complete: 1, pool_id: null }, makeSnapRow("coin-c", { source_coverage_complete: 0, chain: "Solana", price_usd: 0.996, tvl_usd: 30_000 })]),
      matchRows("FROM dex_liquidity", [makeLegacyTopRow("coin-b", "Base", 45_000, 0.991), makeLegacyTopRow("coin-c", "Solana", 35_000, 0.988), makeLegacyTopRow("coin-d", "Ethereum", 25_000, 0.985)]),
      matchRows("FROM dex_prices", [{ stablecoin_id: "coin-e", price_sources_json: JSON.stringify([{ protocol: "legacy-source", chain: "Arbitrum", price: 0.982, tvl: 60_000 }]), updated_at: 100 }]),
    ], { assertMatchesUsed: true });

    const result = await loadPublishedDexPoolChallengers(db, 20_000, 1_000, 120);

    expect(result.diagnostics.mode).toBe("mixed");
    expect(result.diagnostics.emptyPublishedCoins).toEqual(["coin-b"]);
    expect(result.diagnostics.incompletePublishedCoins).toEqual(["coin-c"]);
    expect(new Set(result.diagnostics.legacyFallbackCoins)).toEqual(new Set(["coin-c", "coin-d", "coin-e"]));
    expect(result.challengersByStablecoin.get("coin-b")).toEqual([]);

    for (const expected of [
      { stablecoinId: "coin-a", poolId: "coin-a:published", sourceFamily: "published", priceUsd: 0.998, tvlUsd: 50_000, snapshotAt: 100, publishedAt: 110 },
      { stablecoinId: "coin-c", poolId: "coin-c:legacy-top", sourceFamily: "legacy-top-pools", priceUsd: 0.988, tvlUsd: 35_000, snapshotAt: 100, publishedAt: 100 },
      { stablecoinId: "coin-d", poolId: "coin-d:legacy-top", sourceFamily: "legacy-top-pools", priceUsd: 0.985, tvlUsd: 25_000, snapshotAt: 100, publishedAt: 100 },
      { stablecoinId: "coin-e", poolId: "coin-e:legacy-source:Arbitrum", sourceFamily: "legacy-price-sources", priceUsd: 0.982, tvlUsd: 60_000, snapshotAt: 100, publishedAt: 100 },
    ]) {
      expect(result.challengersByStablecoin.get(expected.stablecoinId)).toEqual([expect.objectContaining(expected)]);
    }
  });

  it("keeps a qualifying large pool with no observed 24h flow when the published challenger snapshot is stale", async () => {
    const { sqlite, db } = loaderFixtures.open(), staleSnapshotAt = SNAPSHOT - DEX_FRESHNESS_SEC - 60;
    const mk = (o: Partial<PoolEntry> & Pick<PoolEntry, "poolId" | "project" | "tvlUsd">): PoolEntry => ({
      chain: "Base", symbol: "USDC/USDT", volumeUsd1d: 500_000, volumeUsd7d: 3_500_000, poolType: "balancer-stable", source: "dl", price: 1, priceObservedAt: SNAPSHOT - 60, priceSource: "dl", ...o,
    });
    const livePools = Array.from({ length: 10 }, (_, i) => mk({ poolId: `base:0xlive${i}`, project: `live-dex-${i}`, tvlUsd: 300_000, volumeUsd1d: 600_000 - i * 10_000, price: 0.9995 }));
    const dormantPool = mk({ poolId: "base:0xaero-dormant", project: "aerodrome-slipstream", tvlUsd: 50_000_000, volumeUsd1d: null, volumeUsd7d: null, poolType: "aerodrome-slipstream", source: "direct_api", price: 0.9, priceSource: "direct_api" });
    const retainedPools = filterRetainedPools([...livePools, dormantPool]);
    expect(retainedPools.map((e) => e.poolId)).toContain(dormantPool.poolId);
    const metrics = scorePoolGraph({ stablecoinId: "coin-a", symbol: "COINA", pools: retainedPools });
    sqlite.prepare("INSERT INTO dex_liquidity (stablecoin_id, symbol, total_tvl_usd, pool_count, top_pools_json, challenger_pools_json, updated_at) VALUES ('coin-a', 'COINA', ?, ?, ?, ?, ?)").run(
      53_000_000, 11, JSON.stringify(metrics.topPools.map(({ volumeReading: _v, ...e }) => e)), buildStoredChallengerPoolsJson("coin-a", retainedPools, POOL_CHALLENGE_MIN_TVL, SNAPSHOT), SNAPSHOT - 60,
    );
    sqlite.prepare("INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed) VALUES (1, 'liquidity', ?, ?, 1)").run(staleSnapshotAt, staleSnapshotAt + 30);
    sqlite.prepare("INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows, source_coverage_complete) VALUES ('coin-a', 1, 1, 1)").run();
    const challengers = await loadDexPoolChallengers(db, POOL_CHALLENGE_MIN_TVL, DEX_FRESHNESS_SEC, SNAPSHOT);
    expect(challengers.get("coin-a")).toEqual(expect.arrayContaining([expect.objectContaining({ protocol: "aerodrome-slipstream", chain: "Base", price: 0.9, tvlUsd: 50_000_000 })]));
  });

  it("surfaces a missing mandatory challenger snapshot table", async () => {
    const throwError = new Error("no such table: dex_price_challenger_snapshots");
    const db = mockD1([matchRows("FROM dex_price_challenger_snapshots", [], { throwError })], { assertMatchesUsed: true });
    await expect(loadPublishedDexPoolChallengers(db, 20_000, 1_000, 120)).rejects.toThrow(throwError.message);
  });

  it("skips malformed legacy challenger JSON payloads", async () => {
    const db = mockD1([
      { match: "SELECT stablecoin_id\n     FROM dex_liquidity", rows: [{ stablecoin_id: "coin-z" }] },
      { match: "FROM dex_price_challenger_snapshots", rows: [] },
      matchRows("SELECT stablecoin_id, top_pools_json", [{ stablecoin_id: "coin-z", top_pools_json: "{bad-json", updated_at: 100 }]),
      matchRows("SELECT stablecoin_id, price_sources_json", [
        { stablecoin_id: "coin-y", price_sources_json: "{bad-json", updated_at: 100 },
        { stablecoin_id: "clock-only", price_sources_json: JSON.stringify({ aggregateObservedAt: 100, sources: [] }), updated_at: 100 },
      ]),
    ], { assertMatchesUsed: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await loadPublishedDexPoolChallengers(db, 20_000, 1_000, 120);
      expect(result.diagnostics.mode).toBe("absent");
      expect(result.challengersByStablecoin.size).toBe(0);
      expect(new Set(result.diagnostics.unreadableAtMinTvlCoins)).toEqual(new Set(["coin-z", "coin-y"]));
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("enforces Curve NAV 600s/601s capture age, rejection quarantine, and <4500s expiry across challenger publish and load", async () => {
    const coin = "stusds-sky", ratioAt600 = SNAPSHOT - CURVE_NAV_SPOT_QUOTE_POLICY.captureMaxAgeSec, markAt = SNAPSHOT - 300;
    const priceCounterparty = { stablecoinId: "usdc-circle", priceUsd: 1, observedAtSec: markAt, observedAtMode: "upstream" as const, source: "kraken" };
    const mk = (at: number) => makeClockedCurveNavPool(SNAPSHOT, { price: 1.07, priceCounterparty, quoteOverrides: { poolRatioObservedAt: at, quoteMarkObservedAt: markAt, captureEvaluatedAtSec: at } });
    const at600 = mk(ratioAt600), admitted = selectDexPriceChallengerRowsFromPools(coin, [at600], 20_000, SNAPSHOT);
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toMatchObject({ poolId: at600.poolId, priceUsd: 1.07, quotePublishedAtSec: SNAPSHOT, quoteExpiresAtSec: Math.min(ratioAt600, markAt, SNAPSHOT) + DEX_FRESHNESS_SEC });
    expect(selectDexPriceChallengerRowsFromPools(coin, [mk(ratioAt600 - 1)], 20_000, SNAPSHOT)).toEqual([]);
    const dlCopy: PoolEntry = { ...challengerPools(1)[0]!, poolId: at600.poolId, project: "curve", chain: "ethereum", tvlUsd: 2_500_000, price: 0.99, priceObservedAt: SNAPSHOT - 30 };
    expect(selectDexPriceChallengerRowsFromPools(coin, [dlCopy], 20_000, SNAPSHOT, [{ poolKey: at600.poolId, reason: "insufficient-support" }])).toEqual([]);
    const { db, sqlite, generationId } = seedPublishedDexGeneration({ nowSec: SNAPSHOT });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(SNAPSHOT * 1000);
    try {
      await publishDexPriceChallengerSnapshots(db, publicationInput(generationId, [at600], SNAPSHOT, coin));
      const expiresAt = admitted[0]!.quoteExpiresAtSec!;
      expect((await loadPublishedDexPoolChallengers(db, 20_000, 10_000, expiresAt - 1)).challengersByStablecoin.get(coin)).toHaveLength(1);
      expect((await loadPublishedDexPoolChallengers(db, 20_000, 10_000, expiresAt)).challengersByStablecoin.get(coin)).toEqual([]);
    } finally { nowSpy.mockRestore(); sqlite.close(); }
  });
});
