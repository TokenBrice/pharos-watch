import { afterEach, describe, it, expect, vi } from "vitest";
import {
  cleanupStaging,
  hasValidStagedPoolTvl,
  incrementRunSeq,
  isValidStagedPoolId,
  readDiscoveryCensusSummaries,
  readDiscoveryDeploymentOutcomes,
  readDiscoveryMeta,
  readDiscoveryRunCheckpoint,
  readDiscoveryTargetCursors,
  recordDiscoveryAttemptFence,
  updateDiscoveryMeta,
  upsertStagedPools,
  writeDiscoveryRunCheckpoint,
} from "../persistence";
import { STAGED_POOL_CONFIDENCE_HORIZON_HOURS, STAGED_POOL_MAX_TVL_USD, TEZOS_POOL_IDENTITY_REVIEW_VERSION, CG_POOL_REVIEW_VERSION, DIRECT_POOL_REVIEW_VERSION, type DiscoveryRunCheckpoint } from "../types";
import { makeNoopD1, makeRunCountingNoopD1 } from "../../../test-helpers/noop-d1";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { stagedPool } from "./discovery.test-support";
import { mergeStagedPools } from "../../dex-liquidity/staging-merge";
import { createKnownPoolIdentityIndex } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { boundedWindowWait } from "../../../lib/d1-overload-retry";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); vi.useRealTimers(); });

// Rows survive one day past the confidence horizon so the stale_confidence_zero grace window still finds them.
const STAGING_DELETE_TTL_SEC = (STAGED_POOL_CONFIDENCE_HORIZON_HOURS + 24) * 60 * 60;

describe("isValidStagedPoolId", () => {
  it("accepts EVM chain:address lowercased form", () => {
    expect(isValidStagedPoolId("ethereum:0x1234567890abcdef1234567890abcdef12345678")).toBe(true);
    expect(isValidStagedPoolId("base:0xabcdef")).toBe(true);
  });

  it("accepts Solana mixed-case base58 addresses", () => {
    expect(isValidStagedPoolId("solana:HTvjzsfX3yU6BUodCjZ5vZkUrAxMDTrBs3CJaq43ashR")).toBe(true);
  });

  it("accepts orderbook synthetic form with extra coin segment", () => {
    expect(isValidStagedPoolId("orderbook:kinesis:usdc-circle")).toBe(true);
  });

  it("rejects poolIds missing the colon separator", () => {
    expect(isValidStagedPoolId("eth0x1234")).toBe(false);
  });

  it("rejects uppercase chain slug", () => {
    expect(isValidStagedPoolId("ETHEREUM:0x123")).toBe(false);
  });

});

describe("hasValidStagedPoolTvl", () => {
  it("accepts null and finite TVL values inside the staging cap", () => {
    expect(hasValidStagedPoolTvl({ tvlUsd: null })).toBe(true);
    expect(hasValidStagedPoolTvl({ tvlUsd: 0 })).toBe(true);
    expect(hasValidStagedPoolTvl({ tvlUsd: STAGED_POOL_MAX_TVL_USD })).toBe(true);
  });

  it("rejects non-finite, negative, and over-cap TVL values", () => {
    expect(hasValidStagedPoolTvl({ tvlUsd: Number.NaN })).toBe(false);
    expect(hasValidStagedPoolTvl({ tvlUsd: Number.POSITIVE_INFINITY })).toBe(false);
    expect(hasValidStagedPoolTvl({ tvlUsd: -1 })).toBe(false);
    expect(hasValidStagedPoolTvl({ tvlUsd: STAGED_POOL_MAX_TVL_USD + 1 })).toBe(false);
  });
});

describe("upsertStagedPools", () => {
  it("packs live writeback into bounded batches with the same complete rows as serial upserts", async () => {
    const bulk = fixtures.open();
    const serial = fixtures.open();
    const widths: number[] = [];
    const db = makeNoopD1({
      prepare: bulk.db.prepare.bind(bulk.db),
      batch: async <T>(statements: D1PreparedStatement[]) => {
        widths.push(statements.length);
        return bulk.db.batch<T>(statements);
      },
    });
    const rows = Array.from({ length: 803 }, (_, index) => stagedPool({
      poolId: `ethereum:0xpool${index}`, source: index % 2 === 0 ? "dl" : "direct_api",
      tvlUsd: index, volume24h: index % 3 === 0 ? null : index * 10,
      priceUsd: index % 7 === 0 ? null : 1,
    }));
    expect(await upsertStagedPools(db, rows)).toBe(rows.length);
    for (const row of rows) await upsertStagedPools(serial.db, [row]);
    expect(widths).toEqual([50, 50, 50, 50, 1]);
    const sql = "SELECT * FROM dex_pool_registry ORDER BY stablecoin_id, pool_id, source";
    expect(bulk.sqlite.prepare(sql).all()).toEqual(serial.sqlite.prepare(sql).all());
  });

  it("preserves duplicate order, null overwrites and legacy cleanup inside packed writes", async () => {
    const bulk = fixtures.open();
    const serial = fixtures.open();
    const base = stagedPool({ discoveredAt: 1_000, refreshedAt: 2_000 });
    const rows = [
      base,
      { ...base, tvlUsd: null, volume24h: null, priceUsd: null, refreshedAt: 3_000 },
      { ...base, tvlUsd: 99_000, refreshedAt: 2_500 },
      stagedPool({ poolId: "orderbook:exchange", source: "cg_tickers" }),
      stagedPool({ poolId: "orderbook:exchange:usdc-circle", source: "cg_tickers", stablecoinId: "usdc-circle" }),
      stagedPool({ poolId: "orderbook:exchange", source: "cg_tickers" }),
    ];
    await upsertStagedPools(bulk.db, rows, undefined, { minRefreshGapSec: 500 });
    for (const row of rows) await upsertStagedPools(serial.db, [row], undefined, { minRefreshGapSec: 500 });
    const sql = "SELECT * FROM dex_pool_registry ORDER BY stablecoin_id, pool_id, source";
    expect(bulk.sqlite.prepare(sql).all()).toEqual(serial.sqlite.prepare(sql).all());
  });

  it("stores source observations independently without relabeling or clearing another source's price", async () => {
    const { sqlite, db } = fixtures.open();
    const nowSec = 1_710_000_000;
    const pool = stagedPool({ source: "cg_onchain", priceUsd: 1.01, refreshedAt: nowSec });

    await upsertStagedPools(db, [pool]);
    await upsertStagedPools(db, [
      { ...pool, source: "dl", priceUsd: null, tvlUsd: 25_000, refreshedAt: nowSec - 60 },
    ], undefined, { minRefreshGapSec: 4 * 3600 });
    await upsertStagedPools(db, [
      { ...pool, priceUsd: 0.5, refreshedAt: nowSec - 120 },
    ]);

    expect(sqlite.prepare("SELECT source, tvl_usd, price_usd, refreshed_at FROM dex_pool_registry ORDER BY source").all()).toEqual([
      { source: "cg_onchain", tvl_usd: pool.tvlUsd, price_usd: 1.01, refreshed_at: nowSec },
      { source: "dl", tvl_usd: 25_000, price_usd: null, refreshed_at: nowSec - 60 },
    ]);
  });

  it("deletes the same-coin legacy exchange-only orderbook row before upserting suffixed ids", async () => {
    const { sqlite, db } = fixtures.open();

    const nowSec = 1710000000;
    const pool = stagedPool({
      poolId: "orderbook:kinesis:usdc-circle", stablecoinId: "usdc-circle", source: "cg_tickers",
      chain: "orderbook", protocol: "kinesis", dexId: "kinesis", symbol: "USDC / USD",
      tvlUsd: 60_000, volume24h: 30_000, qualityMultiplier: 0.6, poolType: "orderbook",
      quoteToken: null, quoteSymbol: "USD", discoveredAt: nowSec, refreshedAt: nowSec,
    });

    await upsertStagedPools(db, [{ ...pool, discoveredAt: nowSec - 100, refreshedAt: nowSec - 100 }]);
    await upsertStagedPools(db, [
      { ...pool, poolId: "orderbook:kinesis" },
      { ...pool, poolId: "orderbook:kinesis", stablecoinId: "other-coin" },
    ]);
    await upsertStagedPools(db, [pool]);

    expect(sqlite.prepare("SELECT pool_id, stablecoin_id, discovered_at, refreshed_at FROM dex_pool_registry ORDER BY stablecoin_id").all()).toEqual([
      { pool_id: "orderbook:kinesis", stablecoin_id: "other-coin", discovered_at: nowSec, refreshed_at: nowSec },
      { pool_id: pool.poolId, stablecoin_id: pool.stablecoinId, discovered_at: nowSec - 100, refreshed_at: nowSec },
    ]);
  });

  it("leaves a stored row untouched when the incoming write is older", async () => {
    const { sqlite, db } = fixtures.open();
    const nowSec = 1_710_000_000;
    const pool = stagedPool({ discoveredAt: nowSec - 7200, refreshedAt: nowSec - 7200 });

    await upsertStagedPools(db, [pool]);
    await upsertStagedPools(db, [
      { ...pool, tvlUsd: 99_000, volume24h: 88_000, priceUsd: 0.5, refreshedAt: nowSec - 10_800 },
    ]);

    expect(sqlite.prepare("SELECT tvl_usd, volume_24h, price_usd, refreshed_at FROM dex_pool_registry").get()).toEqual({
      tvl_usd: 10_000,
      volume_24h: 1_000,
      price_usd: 1,
      refreshed_at: nowSec - 7200,
    });
  });

  it("overwrites stored tvl and volume with NULL when a degraded write omits them, while still advancing refreshed_at", async () => {
    const { sqlite, db } = fixtures.open();
    const nowSec = 1_710_000_000;
    const pool = stagedPool({ discoveredAt: nowSec - 3600, refreshedAt: nowSec - 3600 });

    await upsertStagedPools(db, [pool]);
    await upsertStagedPools(db, [{ ...pool, tvlUsd: null, volume24h: null, refreshedAt: nowSec }]);

    expect(sqlite.prepare("SELECT tvl_usd, volume_24h, refreshed_at FROM dex_pool_registry").get()).toEqual({
      tvl_usd: null,
      volume_24h: null,
      refreshed_at: nowSec,
    });
  });

  it("overwrites the stored price with NULL when a write has no price", async () => {
    const { sqlite, db } = fixtures.open();
    const nowSec = 1_710_000_000;
    const pool = stagedPool({ discoveredAt: nowSec - 3600, refreshedAt: nowSec - 3600 });

    await upsertStagedPools(db, [pool]);
    await upsertStagedPools(db, [{ ...pool, priceUsd: null, refreshedAt: nowSec }]);

    expect(sqlite.prepare("SELECT price_usd, refreshed_at FROM dex_pool_registry").get()).toEqual({
      price_usd: null,
      refreshed_at: nowSec,
    });
  });

  it("minRefreshGapSec skips rows refreshed within the gap but updates older rows", async () => {
    const { sqlite, db } = fixtures.open();
    const nowSec = 1_710_000_000;
    const hour = 3_600;
    const fresh = stagedPool({ poolId: "ethereum:0xfresh", discoveredAt: nowSec - hour, refreshedAt: nowSec - hour });
    const stale = stagedPool({ poolId: "ethereum:0xstale", discoveredAt: nowSec - 5 * hour, refreshedAt: nowSec - 5 * hour });

    await upsertStagedPools(db, [fresh, stale]);
    await upsertStagedPools(
      db,
      [
        { ...fresh, tvlUsd: 12_000, refreshedAt: nowSec },
        { ...stale, tvlUsd: 23_000, refreshedAt: nowSec },
      ],
      undefined,
      { minRefreshGapSec: 4 * hour },
    );

    expect(sqlite.prepare("SELECT pool_id, tvl_usd, refreshed_at FROM dex_pool_registry ORDER BY pool_id").all()).toEqual([
      { pool_id: "ethereum:0xfresh", tvl_usd: 10_000, refreshed_at: nowSec - hour },
      { pool_id: "ethereum:0xstale", tvl_usd: 23_000, refreshed_at: nowSec },
    ]);
  });

  it("still updates a row refreshed an hour ago on the default discovery path", async () => {
    const { sqlite, db } = fixtures.open();
    const nowSec = 1_710_000_000;
    const pool = stagedPool({ discoveredAt: nowSec - 3600, refreshedAt: nowSec - 3600 });

    await upsertStagedPools(db, [pool]);
    await upsertStagedPools(db, [{ ...pool, tvlUsd: 15_000, refreshedAt: nowSec }]);

    expect(sqlite.prepare("SELECT tvl_usd, refreshed_at FROM dex_pool_registry").get()).toEqual({
      tvl_usd: 15_000,
      refreshed_at: nowSec,
    });
  });
});

describe("discovery persistence D1 retry coverage", () => {
  it("retries discovery meta writes on transient D1 overload", async () => {
    vi.useFakeTimers();
    const db = makeRunCountingNoopD1((attempt) =>
      attempt === 1 ? new Error("D1 DB is overloaded") : null,
    );

    const pending = updateDiscoveryMeta(db, "usdc-circle", 2, 1_710_000_000);
    await vi.runAllTimersAsync();
    await pending;

    expect(db.getRunCount()).toBe(2);
  });

  it("does not retry miss-counter arithmetic after an ambiguous D1 overload", async () => {
    const db = makeRunCountingNoopD1(() => new Error("D1 DB storage operation exceeded timeout"));

    await expect(updateDiscoveryMeta(db, "usdc-circle", 0, 1_710_000_000)).rejects.toThrow(
      "D1 DB storage operation exceeded timeout",
    );

    expect(db.getRunCount()).toBe(1);
  });

  it("uses bounded oldest-first staging cleanup past the merge horizon and retries transient D1 overload", async () => {
    vi.useFakeTimers();
    const { sqlite } = fixtures.open();
    await upsertStagedPools(createSqliteD1(sqlite), Array.from({ length: 2003 }, (_, i) => stagedPool({
      poolId: `ethereum:${i}`, refreshedAt: i < 1001 ? 1 : i < 2002 ? 1_709_985_000 : 1_710_000_000,
      rawJson: i < 1001 ? null : "{}",
    })));
    let runs = 0;
    const db = createSqliteD1(sqlite, { onRun: () => {
      if (++runs === 1) throw new Error("Requests queued for too long");
    } });
    const pending = cleanupStaging(db, 1_710_000_000);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({
      deletedRows: 1000, rawJsonClearedRows: 1000,
      oldestRemainingAt: 1, oldestRawJsonRemainingAt: 1_709_985_000, error: null,
    });
    expect(runs).toBe(3);
    expect(sqlite.prepare("SELECT pool_id FROM dex_pool_registry WHERE refreshed_at = 1").all()).toEqual([{ pool_id: "ethereum:1000" }]);
    expect(sqlite.prepare("SELECT pool_id FROM dex_pool_registry WHERE raw_json IS NOT NULL ORDER BY pool_id").all())
      .toEqual([{ pool_id: "ethereum:2001" }, { pool_id: "ethereum:2002" }]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM dex_pool_registry").get()).toEqual({ n: 1003 });
  });

  it.each([[60_000, null], [5_000, "10 second window"], [null, "10 second window"]] as const)(
    "waits out a D1 resource window during cleanup only with deadline headroom (%s ms left)", async (leftMs, error) => {
      vi.useFakeTimers();
      const { sqlite } = fixtures.open();
      const clearsAtMs = Date.now() + 9_000;
      const db = createSqliteD1(sqlite, { onRun: () => {
        if (Date.now() < clearsAtMs) throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
      } });
      const pending = cleanupStaging(db, 1_710_000_000, undefined, boundedWindowWait(leftMs && Date.now() + leftMs));
      await vi.runAllTimersAsync();
      expect((await pending).error).toEqual(error && expect.stringContaining(error));
    },
  );

  it("keeps staging rows one hour inside the delete TTL and deletes rows one hour past it", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_710_000_000;
    const insert = sqlite.prepare(`INSERT INTO dex_pool_registry
      (pool_id, stablecoin_id, source, chain, protocol, symbol, discovered_at, refreshed_at)
      VALUES (?, ?, 'dexscreener', 'ethereum', 'test', 'TEST / USDC', ?, ?)`);
    insert.run("ethereum:0xkeep", "usdc-circle", now, now - STAGING_DELETE_TTL_SEC + 60 * 60);
    insert.run("ethereum:0xdrop", "usdc-circle", now, now - STAGING_DELETE_TTL_SEC - 60 * 60);

    const cleanup = await cleanupStaging(db, now);

    expect(cleanup.deletedRows).toBe(1);
    expect(sqlite.prepare("SELECT pool_id FROM dex_pool_registry").all()).toEqual([
      { pool_id: "ethereum:0xkeep" },
    ]);
  });

  it("clears legacy ticker depth payloads after the same four-hour TTL as other raw payloads", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_710_000_000;
    const insert = sqlite.prepare(`INSERT INTO dex_pool_registry
      (pool_id, stablecoin_id, source, chain, protocol, symbol, raw_json, discovered_at, refreshed_at)
      VALUES (?, 'kag-kinesis', ?, 'orderbook', ?, 'KAG / USDC', '{"orderbookDepthUsd":1000}', ?, ?)`);
    // Price-only ticker evidence lives in normalized columns, not raw depth.
    insert.run("orderbook:kinesis:kag-kinesis", "cg_tickers", "kinesis", now, now - 5 * 60 * 60);
    insert.run("orderbook:kinesis:kag-older", "cg_tickers", "kinesis", now, now - 25 * 60 * 60);
    sqlite.prepare(`INSERT INTO dex_pool_registry
      (pool_id, stablecoin_id, source, chain, protocol, symbol, raw_json, discovered_at, refreshed_at)
      VALUES ('ethereum:0xother', 'kag-kinesis', 'cg_onchain', 'ethereum', 'test', 'KAG / USDC',
              '{"volume_usd":{"h24":1}}', ?, ?)`).run(now, now - 5 * 60 * 60);

    const cleanup = await cleanupStaging(db, now);

    expect(cleanup.rawJsonClearedRows).toBe(3);
    expect(sqlite.prepare("SELECT pool_id, raw_json FROM dex_pool_registry ORDER BY pool_id").all())
      .toEqual([
        { pool_id: "ethereum:0xother", raw_json: null },
        { pool_id: "orderbook:kinesis:kag-kinesis", raw_json: null },
        { pool_id: "orderbook:kinesis:kag-older", raw_json: null },
      ]);
  });

  it.each([
    { source: "tezos", chain: "tezos", protocol: "quipuswap", poolType: "amm", version: TEZOS_POOL_IDENTITY_REVIEW_VERSION },
    { source: "direct_api", chain: "base", protocol: "aerodrome", poolType: "aerodrome-slipstream-1bp", version: DIRECT_POOL_REVIEW_VERSION },
    { source: "direct_api", chain: "base", protocol: "raydium", poolType: "raydium-clmm", version: DIRECT_POOL_REVIEW_VERSION },
    { source: "cg_onchain", chain: "base", protocol: "uniswap-v3", poolType: "cg-cl-1bp", version: CG_POOL_REVIEW_VERSION },
  ] as const)("keeps reviewed $source pools mergeable after raw payload expiry", async ({ source, chain, protocol, poolType, version }) => {
    const { sqlite, db } = fixtures.open();
    const now = 1_710_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const refreshedAt = now - 5 * 3600;
    await upsertStagedPools(db, [stagedPool({
      stablecoinId: "usdt-tether", source, chain, protocol, poolType,
      poolId: `${chain}:0x1111111111111111111111111111111111111111`,
      priceUsd: null, discoveredAt: refreshedAt - 3600, refreshedAt,
      rawJson: JSON.stringify({ identityReviewVersion: version, reserves: ["bulky".repeat(1000)] }),
    })]);
    expect((await mergeStagedPools(db, new Map(), createKnownPoolIdentityIndex(), now, new Map())).mergedCount).toBe(1);
    const cleanup = await cleanupStaging(db, now);
    expect(cleanup).toMatchObject({ rawJsonClearedRows: 1, oldestRawJsonRemainingAt: null, error: null });
    expect(sqlite.prepare("SELECT raw_json, discovered_at, refreshed_at FROM dex_pool_registry").get()).toEqual({
      raw_json: JSON.stringify({ identityReviewVersion: version }), discovered_at: refreshedAt - 3600, refreshed_at: refreshedAt,
    });
    expect((await mergeStagedPools(db, new Map(), createKnownPoolIdentityIndex(), now, new Map())).mergedCount).toBe(1);
    expect((await cleanupStaging(db, now)).rawJsonClearedRows).toBe(0);
  });

  it.each(["{", "{}", '{"identityReviewVersion":"wrong"}', '{"nested":{"identityReviewVersion":"tezos-reviewed-v1"}}', '{"identityReviewVersion":"tezos-reviewed-v1","identityReviewVersion":"wrong"}'])(
    "does not manufacture review identity while pruning %s", async (rawJson) => {
      const { sqlite, db } = fixtures.open();
      const now = 1_710_000_000;
      await upsertStagedPools(db, [stagedPool({ source: "tezos", rawJson, refreshedAt: now - 5 * 3600 })]);
      expect((await cleanupStaging(db, now)).error).toBeNull();
      expect(sqlite.prepare("SELECT raw_json FROM dex_pool_registry").get()).toEqual({ raw_json: null });
    },
  );

  it("preserves exact fractional reserveVerifiedTvlUsd across repeated cleanups and rejects string tokens", async () => {
    const { sqlite, db } = fixtures.open();
    const now = 1_710_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const refreshedAt = now - 5 * 3600;
    const fractionalTvl = 25000000.427413225;
    await upsertStagedPools(db, [
      stagedPool({
        stablecoinId: "usdt-tether",
        source: "cg_onchain",
        chain: "base",
        protocol: "uniswap-v3",
        poolType: "cg-cl-1bp",
        poolId: "base:0x2222222222222222222222222222222222222222",
        tvlUsd: fractionalTvl,
        volume24h: 500,
        priceUsd: null,
        discoveredAt: refreshedAt - 3600,
        refreshedAt,
        rawJson: JSON.stringify({
          identityReviewVersion: CG_POOL_REVIEW_VERSION,
          reserveVerified: true,
          reserveVerifiedTvlUsd: fractionalTvl,
          junk: "prune-me",
        }),
      }),
      stagedPool({
        stablecoinId: "usdt-tether",
        source: "direct_api",
        chain: "solana",
        protocol: "orca",
        poolType: "orca-whirlpool",
        poolId: "solana:11111111111111111111111111111112",
        tvlUsd: fractionalTvl,
        volume24h: 500,
        priceUsd: null,
        discoveredAt: refreshedAt - 3600,
        refreshedAt,
        rawJson: JSON.stringify({
          reserveVerified: true,
          reserveVerifiedTvlUsd: String(fractionalTvl),
        }),
      }),
    ]);

    const first = await cleanupStaging(db, now);
    expect(first).toMatchObject({ rawJsonClearedRows: 2, oldestRawJsonRemainingAt: null, error: null });
    const cgRowAfterFirst = sqlite
      .prepare("SELECT raw_json FROM dex_pool_registry WHERE source = 'cg_onchain'")
      .get() as { raw_json: string | null };
    expect(cgRowAfterFirst.raw_json).toBe(
      `{"identityReviewVersion":"${CG_POOL_REVIEW_VERSION}","reserveVerified":true,"reserveVerifiedTvlUsd":25000000.427413225}`,
    );
    const directStringRow = sqlite
      .prepare("SELECT raw_json FROM dex_pool_registry WHERE source = 'direct_api'")
      .get() as { raw_json: string | null };
    expect(directStringRow.raw_json).toBeNull();

    // A second cleanup must keep the fractional proof intact (0 rows rewritten, proof still valid).
    const second = await cleanupStaging(db, now);
    expect(second).toMatchObject({ rawJsonClearedRows: 0, oldestRawJsonRemainingAt: null, error: null });
    const cgRowAfterSecond = sqlite
      .prepare("SELECT raw_json FROM dex_pool_registry WHERE source = 'cg_onchain'")
      .get() as { raw_json: string | null };
    expect(cgRowAfterSecond.raw_json).toBe(cgRowAfterFirst.raw_json);

    const metrics = new Map();
    const merged = await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), now, new Map(),
      undefined, undefined, undefined, undefined, undefined, undefined, now, { mode: "yields-absent" });
    expect(merged.mergedCount).toBe(1);
    expect(metrics.get("usdt-tether")?.pools[0]?.reserveVerified).toBe(true);
  });

  it("reports staging cleanup errors without throwing", async () => {
    const db = makeNoopD1({
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error("staging retention unavailable");
          },
        }),
      }),
    });

    const cleanup = await cleanupStaging(db, 1_710_000_000);

    expect(cleanup.deletedRows).toBe(0);
    expect(cleanup.rawJsonClearedRows).toBe(0);
    expect(cleanup.error).toBe("staging retention unavailable");
  });

  it("retries discovery meta reads and maps rows", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const db = makeNoopD1({
      prepare: () => ({
        all: async () => {
          attempts++;
          if (attempts === 1) throw new Error("D1 DB storage operation exceeded timeout");
          return {
            results: [{
              stablecoin_id: "usdc-circle",
              consecutive_misses: 3,
              last_crawl_at: 1_710_000_000,
              last_hit_at: 1_709_900_000,
            }],
          };
        },
      }),
    });

    const pending = readDiscoveryMeta(db);
    await vi.runAllTimersAsync();
    const rows = await pending;

    expect(attempts).toBe(2);
    expect(rows.get("usdc-circle")).toEqual({
      stablecoinId: "usdc-circle",
      consecutiveMisses: 3,
      lastCrawlAt: 1_710_000_000,
      lastHitAt: 1_709_900_000,
    });
  });

  it("aggregates the deployment census per coin and excludes unsupported chains", async () => {
    const { sqlite, db } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO dex_deployment_outcomes
      (stablecoin_id, chain, contract_address, outcome, provider_set_json, reason, observed_at)
      VALUES (?, ?, ?, ?, ?, 'fixture', 100)`);
    insert.run("coin-a", "ethereum", "0xa", "verified_no_pools", '["curve"]');
    insert.run("coin-a", "ethereum", "0xb", "observed_pools", '["curve"]');
    insert.run("coin-a", "ethereum", "0xc", "provider_inaccessible", '["curve"]');
    insert.run("coin-a", "ethereum", "0xd", "provider_inaccessible", "[]");
    insert.run("coin-b", "ethereum", "0xa", "provider_inaccessible", "[]");
    // A provider-less chain stays a standing unsupported remainder instead of
    // counting as a remapped row due for re-attempt.
    insert.run("coin-b", "secret", "secret1unsupported", "provider_inaccessible", "[]");
    expect(await readDiscoveryCensusSummaries(db)).toEqual(new Map([
      ["coin-a", { verifiedNoPoolsCount: 1, observedPoolsCount: 1, providerSupportedInaccessibleCount: 1, remappedUnsupportedCount: 1 }],
      ["coin-b", { verifiedNoPoolsCount: 0, observedPoolsCount: 0, providerSupportedInaccessibleCount: 0, remappedUnsupportedCount: 1 }],
    ]));
  });

  it("reads only complete outcomes inside the revisit cutoff, with their attempt fence", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec(`INSERT INTO dex_discovery_meta
      (stablecoin_id, consecutive_misses, last_crawl_at, last_hit_at, deployment_fence_attribution_at)
      VALUES ('coin-a', 0, 200, NULL, 200), ('coin-b', 0, 200, NULL, 200);
      INSERT INTO dex_deployment_outcomes
      (stablecoin_id, chain, contract_address, outcome, provider_set_json, reason,
       observed_pool_count, observed_at, last_attempt_at)
      VALUES ('coin-a', 'ethereum', '0xabc', 'verified_no_pools', '["coingecko"]', 'empty', 0, 100, 100),
        ('coin-a', 'ethereum', '0xdef', 'observed_pools', '["curve"]', 'pools', 2, 120, 120),
        ('coin-a', 'ethereum', '0xold', 'verified_no_pools', '["curve"]', 'empty', 0, 50, 50),
        ('coin-b', 'ethereum', '0xabc', 'provider_inaccessible', '["curve"]', 'outage', 0, 150, 150)`);

    const rows = await readDiscoveryDeploymentOutcomes(db, 100);

    expect(rows).toHaveLength(2);
    expect(rows.sort((left, right) => left.contract_address.localeCompare(right.contract_address))).toEqual([
      {
        stablecoin_id: "coin-a", chain: "ethereum", contract_address: "0xabc",
        outcome: "verified_no_pools", provider_set_json: '["coingecko"]', reason: "empty",
        observed_pool_count: 0, observed_at: 100, deployment_last_attempt_at: 100,
        discovery_last_crawl_at: 200, deployment_fence_attribution_at: 200,
      },
      {
        stablecoin_id: "coin-a", chain: "ethereum", contract_address: "0xdef",
        outcome: "observed_pools", provider_set_json: '["curve"]', reason: "pools",
        observed_pool_count: 2, observed_at: 120, deployment_last_attempt_at: 120,
        discovery_last_crawl_at: 200, deployment_fence_attribution_at: 200,
      },
    ]);
  });

  it("atomically round-trips the cohort checkpoint and deployment-window cursor map", async () => {
    const { db } = fixtures.open();
    const batch = vi.spyOn(db, "batch");
    const cursors = new Map([
      ["coin-a", "ethereum:0xaaa"],
      ["coin-b", "osmosis:ibc/BBB"],
    ]);
    const checkpoint: DiscoveryRunCheckpoint = {
      runSeq: 17,
      refreshPending: false,
      pendingCandidates: [{ stablecoinId: "coin-b", tier: "t2" }],
    };

    expect(await readDiscoveryRunCheckpoint(db)).toBeNull();
    await writeDiscoveryRunCheckpoint(db, checkpoint, cursors);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]?.[0]).toHaveLength(2);
    expect(await readDiscoveryTargetCursors(db)).toEqual(cursors);
    expect(await readDiscoveryRunCheckpoint(db)).toEqual(checkpoint);

    await writeDiscoveryRunCheckpoint(db, null, null);
    expect(await readDiscoveryRunCheckpoint(db)).toBeNull();
    expect(await readDiscoveryTargetCursors(db)).toEqual(cursors);
  });

  it.each([
    "{broken",
    JSON.stringify({ runSeq: 0, refreshPending: false, pendingCandidates: [] }),
    JSON.stringify({ runSeq: 1, refreshPending: false, pendingCandidates: [{ stablecoinId: "coin-a", tier: "skip" }] }),
    JSON.stringify({ runSeq: 1, refreshPending: false, pendingCandidates: [
      { stablecoinId: "coin-a", tier: "t1" }, { stablecoinId: "coin-a", tier: "t2" },
    ] }),
  ])("rejects a malformed checkpoint instead of treating it as a completed cohort: %s", async (value) => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare("INSERT INTO kv_config (key, value) VALUES ('discovery_run_checkpoint', ?)").run(value);
    await expect(readDiscoveryRunCheckpoint(db)).rejects.toThrow();
  });

  it("records an attempt fence without changing existing backoff counters", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.exec(`INSERT INTO dex_discovery_meta
      (stablecoin_id, consecutive_misses, last_crawl_at, last_hit_at, deployment_fence_attribution_at)
      VALUES ('coin-a', 7, 100, 80, 100), ('coin-b', 9, 90, 70, 90);
      INSERT INTO dex_deployment_outcomes
      (stablecoin_id, chain, contract_address, outcome, reason, observed_at, last_attempt_at)
      VALUES ('coin-a', 'ethereum', '0xabc', 'verified_no_pools', 'fixture', 100, 100),
        ('coin-a', 'ethereum', '0xdef', 'verified_no_pools', 'fixture', 100, 100),
        ('coin-b', 'ethereum', '0xabc', 'verified_no_pools', 'fixture', 90, 90)`);
    await recordDiscoveryAttemptFence(db, "coin-a", [{ chain: "ethereum", address: "0xABC", decimals: 18 }], 200);
    expect(sqlite.prepare("SELECT stablecoin_id, contract_address, last_attempt_at FROM dex_deployment_outcomes ORDER BY stablecoin_id, contract_address").all()).toEqual([
      { stablecoin_id: "coin-a", contract_address: "0xabc", last_attempt_at: 200 },
      { stablecoin_id: "coin-a", contract_address: "0xdef", last_attempt_at: 100 },
      { stablecoin_id: "coin-b", contract_address: "0xabc", last_attempt_at: 90 },
    ]);
    expect(await readDiscoveryMeta(db)).toEqual(new Map([
      ["coin-a", { stablecoinId: "coin-a", consecutiveMisses: 7, lastCrawlAt: 200, lastHitAt: 80 }],
      ["coin-b", { stablecoinId: "coin-b", consecutiveMisses: 9, lastCrawlAt: 90, lastHitAt: 70 }],
    ]));
  });

  it("honors abort signals before incrementing the run sequence", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop-discovery"));
    const prepare = vi.fn();
    const db = makeNoopD1({
      prepare,
      batch: async () => [],
    });

    await expect(incrementRunSeq(db, controller.signal)).rejects.toThrow("stop-discovery");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("does not retry the discovery run sequence increment after an ambiguous D1 overload", async () => {
    let attempts = 0;
    const db = makeNoopD1({
      prepare: () => ({
        bind: () => ({}),
      }),
      batch: async () => {
        attempts++;
        throw new Error("Requests queued for too long");
      },
    });

    await expect(incrementRunSeq(db)).rejects.toThrow("Requests queued for too long");
    expect(attempts).toBe(1);
  });
});
