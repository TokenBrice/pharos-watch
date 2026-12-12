import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  TEZOS_POOL_IDENTITY_REVIEW_VERSION,
  SLIPSTREAM_POOL_IDENTITY_REVIEW_VERSION,
  STAGED_POOL_CONFIDENCE_HORIZON_HOURS,
  STAGED_POOL_MAX_TVL_USD,
  stagedPoolConfidence,
  stagedPoolMaturityDays,
  type StagedPool,
} from "../../dex-discovery/types";
import { STAGED_POOL_PRICE_MAX_AGE_HOURS } from "../../../lib/dex-cron-constants";
import { cleanupStaging, upsertStagedPools } from "../../dex-discovery/persistence";
import { mergeStagedPools, type StagedPoolRow } from "../staging-merge";
import { buildKnownPoolAddresses } from "../fetch-primary";
import {
  accumulateGlobalAggregate,
  applyPoolVolumeEligibility,
  filterRetainedPools,
  netGlobalCurveBaseLpOverlap,
  summarizeRetainedPoolVolume,
  type GlobalPoolAggregateEntry,
} from "../scoring-helpers";
import { computeLiquidityScore, initLiquidityFallbackCounters, initSourcePoolGraph } from "../pool-helpers";
import { buildPoolFingerprint } from "../pool-normalization";
import { buildStagedPoolWriteback } from "../staged-pool-writeback";
import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/dex-volume-availability";
import type { DexPriceObs, GtNewPool, LiquidityMetrics, PoolEntry, SourcePoolGraph } from "../types";
import { makeGtPool, makePool, scorePoolGraph } from "./scoring-test-builders";
import { mergeGtPools } from "../fetch-crawlers";
import type { AuthoritativeStagedPoolConfirmationIndex } from "../orchestrator-phases/authoritative";
import {
  buildPoolIdentity,
  createKnownPoolIdentityIndex,
  registerKnownPoolExactStablecoin,
  registerKnownPoolIdentity,
  createConcentratedFeeTierIndex,
  registerConcentratedFeeTier,
  type ConcentratedFeeTierIndex,
  type KnownPoolIdentityIndex,
} from "../pool-identity";
import { makeStagedPoolRow as staged } from "./staging-merge.test-support";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import * as cronLogger from "../../../lib/cron-logger";

function stagedBalancerPool(tvl_usd: number, volume_24h: number) {
  return staged({ protocol: "balancer", dex_id: "balancer_ethereum", tvl_usd, volume_24h, pool_type: "stable", fee_tier: null });
}

const NOW = 1_710_000_000;
const hex = (tail: string) => `0x${tail.padStart(40, "0")}`;
const EXACT_ADDR = hex("abc");
const SECOND_ADDR = hex("def");
const NEW_ADDR = hex("fed");
const BASE_TOKEN = hex("b1");
const QUOTE_TOKEN = hex("c2");
const ORDERBOOK_RAW = JSON.stringify({ orderbookTvlBasis: "coingecko-depth-2pct-capped-by-volume", orderbookDepthUsd: 500_000, orderbookDepthUpUsd: 700_000 });
const confidenceCases = [[0, 1], [24, 1], [180, 0.5], [336, 0], [400, 0], [-5, 1]] as const;
const maturityCases = [[86400 * 10, 10], [86400 * 60, 30], [-1000, 0]] as const;

function createMockDb(results: unknown[] | (() => Promise<{ results: unknown[] }>)): D1Database {
  return makeNoopD1({ prepare: () => ({ bind: () => ({ all: typeof results === "function" ? results : async () => ({ results }) }) }) });
}

function makeKnownPoolIndex(entries: string[] = [], exactStablecoinId?: string): KnownPoolIdentityIndex {
  const known = createKnownPoolIdentityIndex();
  for (const entry of entries) {
    if (entry.startsWith("derived:")) {
      const [, chain, protocol, b, q, poolType, fee, stable] = entry.split(":");
      registerKnownPoolIdentity(known, buildPoolIdentity({
        chain, protocol, tokenAddresses: [b ?? "", q ?? ""],
        poolType: poolType === "na" ? null : poolType, feeTierBps: fee === "na" ? null : Number(fee), isStable: stable === "na" ? null : stable === "stable",
      }));
      continue;
    }
    const [chain, poolAddressOrId] = entry.split(":");
    const identity = buildPoolIdentity({ chain, protocol: "test", poolAddressOrId, tokenAddresses: [] });
    registerKnownPoolIdentity(known, identity);
    if (exactStablecoinId) registerKnownPoolExactStablecoin(known, identity, exactStablecoinId);
  }
  return known;
}

function makeAuthIndex(entries: Array<{ protocol: string; chains: string[]; exactPoolKeys?: string[] }>): AuthoritativeStagedPoolConfirmationIndex {
  return {
    enforcedChainsByProtocol: new Map(entries.map((e) => [e.protocol, new Set(e.chains)])),
    confirmedExactKeysByProtocol: new Map(entries.map((e) => [e.protocol, new Set(e.exactPoolKeys ?? [])])),
  };
}

function makeUv4Known(): KnownPoolIdentityIndex {
  const known = createKnownPoolIdentityIndex();
  registerKnownPoolIdentity(known, buildPoolIdentity({
    chain: "Ethereum", protocol: "uniswap-v4", poolAddressOrId: "d0c42a48-871a-4e83-9ef2-b3f60b3e0e90",
    tokenAddresses: [BASE_TOKEN, QUOTE_TOKEN], poolType: "generic", isStable: true,
  }));
  return known;
}

function makeOrderbookRow(overrides: Partial<StagedPoolRow> = {}): StagedPoolRow {
  return staged({
    pool_id: "orderbook:binance:usdt-tether", source: "cg_tickers", chain: "orderbook", protocol: "binance", dex_id: "binance",
    symbol: "USDT/USD", tvl_usd: 500_000, volume_24h: 1_000_000, fee_tier: null, is_stable: 0, base_token: null, quote_token: null,
    quote_symbol: "USD", price_usd: 1.0001, raw_json: ORDERBOOK_RAW, discovered_at: NOW - 86_400 * 5, ...overrides,
  });
}

async function runMerge(
  rows: unknown[] | (() => Promise<{ results: unknown[] }>),
  opts: { metrics?: Map<string, SourcePoolGraph>; prices?: Map<string, DexPriceObs[]>; known?: KnownPoolIdentityIndex; now?: number; tracked?: Map<string, string>; auth?: AuthoritativeStagedPoolConfirmationIndex; counters?: ReturnType<typeof initLiquidityFallbackCounters>; tiers?: ConcentratedFeeTierIndex } = {},
) {
  const metrics = opts.metrics ?? new Map<string, SourcePoolGraph>();
  const known = opts.known ?? makeKnownPoolIndex();
  const result = await mergeStagedPools(createMockDb(rows), metrics, known, opts.now ?? NOW, opts.tracked ?? new Map(), undefined, opts.auth, opts.counters, undefined, opts.prices, opts.tiers);
  return { result, metrics, known };
}

function makePoolEntry(poolId: string): PoolEntry {
  return { poolId, project: "uniswap-v3", chain: "Ethereum", tvlUsd: 100_000, symbol: "USDC / USDT", volumeUsd1d: 10_000, poolType: "uniswap-v3-5bp", source: "direct_api" };
}

describe("stagedPoolConfidence", () => {
  it.each(confidenceCases)("scores age %d hours as %d", (ageHours, expected) => { expect(stagedPoolConfidence(ageHours)).toBe(expected); });
});

describe("stagedPoolMaturityDays", () => {
  it.each(maturityCases)("bounds discovery offset %d to %d days", (offset, expected) => { expect(stagedPoolMaturityDays(NOW - offset, NOW)).toBe(expected); });
});

describe("mergeStagedPools", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([null, 0])("preserves paired CG/GT projections and merge events for volume %s", async (volume) => {
    const now = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const log = vi.spyOn(cronLogger, "logCronEvent").mockImplementation(async (_db, event) => ({
      ...event, event: "cron_event", severity: event.severity ?? "info", recordedAt: now,
    }));
    const outputs = [];
    for (const source of ["cg_onchain", "gecko_terminal"] as const) {
      const { result, metrics } = await runMerge([
        staged({ source, price_usd: null, volume_24h: volume, balance_ratio: 0, fee_tier: 5.5, refreshed_at: now }),
        staged({ source: "dexscreener", price_usd: 0.998, tvl_usd: 80_000, volume_24h: null, refreshed_at: now - 3600 }),
      ], { now });
      const pool = metrics.get("usdt-tether")!.pools[0];
      expect(pool).toMatchObject({
        source, price: 0.998, priceObservedAt: now - 3600,
        priceSource: "dexscreener", priceEvidenceTvlUsd: 80_000,
        volumeReading: { volume24hUsd: volume, observedAtSec: volume == null ? null : now },
        extra: {
          balanceRatio: 0,
          measurement: {
            tvlMeasured: true, volumeMeasured: volume != null, balanceMeasured: true,
            maturityMeasured: false, priceMeasured: true, synthetic: false, decayed: false,
          },
        },
      });
      expect(pool.extra?.feeTier).toBe(source === "cg_onchain" ? 6 : undefined);
      expect(result.priceObservations.get("usdt-tether")).toEqual([
        expect.objectContaining({ price: 0.998, observedAt: now - 3600, sourceFamily: "dexscreener" }),
      ]);
      outputs.push({ ...pool, source: undefined, extra: { ...pool.extra, feeTier: undefined } });
    }
    expect(outputs[0]).toEqual(outputs[1]);
    expect(log.mock.calls.map(([, event]) => event)).toEqual([
      {
        job: "sync-dex-liquidity", eventType: "cg-pools-merged", severity: "info",
        message: "Merged CoinGecko pools into liquidity metrics.",
        metadata: { merged: 1, stablecoins: 1, withBalance: 1 },
      },
      {
        job: "sync-dex-liquidity", eventType: "gt-pools-merged", severity: "info",
        message: "Merged GeckoTerminal-compatible pools into liquidity metrics.",
        metadata: { merged: 1, stablecoins: 1 },
      },
    ]);
  });

  it.each(["cg_onchain", "gecko_terminal"] as const)(
    "keeps a September %s zero unavailable at current publication",
    async (source) => {
      const now = 1_800_000_000;
      vi.spyOn(Date, "now").mockReturnValue(now * 1000);
      const { metrics } = await runMerge([
        staged({ source: "dl", volume_24h: null, refreshed_at: now }),
        staged({ source, volume_24h: 0, refreshed_at: 1_790_580_553 }),
      ], { now });
      const pools = metrics.get("usdt-tether")!.pools;
      applyPoolVolumeEligibility(pools, { asOfSec: now, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC });
      expect(pools[0]).toMatchObject({
        volumeUsd1d: null, volumeObservation: { status: "stale", observedAtSec: 1_790_580_553 },
        extra: { measurement: { volumeMeasured: false } },
      });
    },
  );

  it("carries cross-source price provenance through the merged pool", async () => {
    const { result, metrics } = await runMerge([
      staged({ source: "dl", tvl_usd: 200_000, price_usd: null }),
      staged({ source: "cg_onchain", price_usd: 0.998, refreshed_at: NOW - 6 * 3600 }),
    ]);

    expect(result.mergedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(metrics.get("usdt-tether")?.pools[0]).toMatchObject({
      source: "dl", tvlUsd: 200_000, price: 0.998, priceSource: "cg_onchain",
      priceObservedAt: NOW - 6 * 3600, priceEvidenceTvlUsd: 100_000,
    });
    expect(result.priceObservations.get("usdt-tether")?.[0]).toMatchObject({
      sourceFamily: "cg_onchain", observedAt: NOW - 6 * 3600,
    });
  });

  it("drops an implausible cross-source price without discarding the trusted value row", async () => {
    const { result, metrics } = await runMerge([
      staged({ stablecoin_id: "usdc-circle", source: "dl", tvl_usd: 200_000, price_usd: null }),
      staged({ stablecoin_id: "usdc-circle", source: "cg_onchain", price_usd: 0.005 }),
    ]);

    expect(result.mergedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(result.skipDimensions).toEqual([]);
    const pool = metrics.get("usdc-circle")?.pools[0];
    expect(pool).toMatchObject({ source: "dl", tvlUsd: 200_000 });
    expect(pool?.price).toBeUndefined();
    expect(pool?.extra?.measurement?.priceMeasured).toBe(false);
  });

  it("retains case-distinct Solana staged pools as separate identities", async () => {
    const upperPool = "9j7M8s9d5M5x6o8N9vQm3P4r5T6u7V8w9X1y2Z3a4Bc";
    const lowerPool = "9j7m8s9d5M5x6o8N9vQm3P4r5T6u7V8w9X1y2Z3a4Bc";
    const makeRow = (poolId: string) => staged({
      pool_id: `solana:${poolId}`, stablecoin_id: "usdc-circle", chain: "solana",
      protocol: "raydium", dex_id: "raydium", balance_ratio: 1, quote_symbol: "USDT",
      base_token: "EPjFWdd5AufqSSqeM2qA5N8Y7W5a4d8nQv1F6P5a6X1",
      quote_token: "Es9vMFrzaCERmJfrF4H2FY6q2JvE4YJzS83p2wM8wus",
    });
    const { result, metrics } = await runMerge([makeRow(upperPool), makeRow(lowerPool)]);

    expect(result.mergedCount).toBe(2);
    expect(result.skippedCount).toBe(0);
    expect(metrics.get("usdc-circle")?.pools.map((p) => p.poolId)).toEqual([
      `solana:${upperPool}`, `solana:${lowerPool}`,
    ]);
  });

  it("supersedes an older legacy-lowercase Solana row with its corrected identity", async () => {
    const correctedPool = "9j7M8s9d5M5x6o8N9vQm3P4r5T6u7V8w9X1y2Z3a4Bc";
    const correctedBase = "EPjFWdd5AufqSSqeM2qA5N8Y7W5a4d8nQv1F6P5a6X1";
    const correctedQuote = "Es9vMFrzaCERmJfrF4H2FY6q2JvE4YJzS83p2wM8wus";
    const makeRow = (poolId: string, base: string, quote: string, refreshedAt: number, source: StagedPoolRow["source"] = "gecko_terminal") =>
      staged({
        pool_id: `solana:${poolId}`, stablecoin_id: "usdc-circle", source, chain: "solana",
        protocol: "raydium", dex_id: "raydium", balance_ratio: 1,
        base_token: base, quote_token: quote, quote_symbol: "USDT", refreshed_at: refreshedAt,
      });
    const { result, metrics } = await runMerge([
      makeRow(correctedPool.toLowerCase(), correctedBase.toLowerCase(), correctedQuote.toLowerCase(), NOW - 60),
      makeRow(correctedPool, correctedBase, correctedQuote, NOW),
      makeRow(correctedPool, correctedBase, correctedQuote, NOW, "dl"),
    ]);

    expect(result.mergedCount).toBe(1);
    expect(result.skippedCount).toBe(1);
    expect(result.skipDimensions).toContainEqual(
      expect.objectContaining({ reason: "legacy_lowercase_identity_superseded", count: 1 }),
    );
    expect(metrics.get("usdc-circle")?.pools.map((p) => p.poolId)).toEqual([`solana:${correctedPool}`]);
  });

  it("does not modify metrics when staging table is empty", async () => {
    const graph = initSourcePoolGraph("test-coin", "TEST");
    const originalPools = graph.pools;
    const { result, metrics } = await runMerge([], { metrics: new Map([[graph.stablecoinId, graph]]) });

    expect(result).toMatchObject({
      mergedCount: 0, skippedCount: 0, skippedByExactIdentityCount: 0, skippedByUniqueDerivedIdentityCount: 0,
    });
    expect(metrics.get("test-coin")?.pools).toBe(originalPools);
  });

  it("streams a production-sized fixture in row order and releases each consumed D1 row", async () => {
    const rowCount = 4_357;
    const poolAddress = (i: number) => `0x${(i + 1).toString(16).padStart(40, "0")}`;
    const rows = Array.from({ length: rowCount }, (_, i) => staged({
      pool_id: `ethereum:${poolAddress(i)}`, tvl_usd: 100_000 + i, fee_tier: null, price_usd: null,
    }));
    let nextReleasedIndex = 0;
    let releasedInOrder = true;
    const trackedRows = new Proxy<Array<(typeof rows)[number] | undefined>>(rows, {
      set(target, prop, value, receiver) {
        if (value === undefined && typeof prop === "string" && /^\d+$/.test(prop)) {
          releasedInOrder &&= Number(prop) === nextReleasedIndex;
          nextReleasedIndex++;
        }
        return Reflect.set(target, prop, value, receiver);
      },
    });
    const { result, metrics, known } = await runMerge(trackedRows);
    const topPools = metrics.get("usdt-tether")!.pools;

    expect(result.mergedCount).toBe(rowCount);
    expect(result.skippedCount).toBe(0);
    expect(topPools).toHaveLength(rowCount);
    expect(topPools.every((p, i) => p.poolId === `ethereum:${poolAddress(i)}`)).toBe(true);
    expect(known.exactKeys.size).toBe(rowCount);
    expect(nextReleasedIndex).toBe(rowCount);
    expect(releasedInOrder).toBe(true);
    expect(rows).toHaveLength(0);
  });

  it("skips pools that exist in knownPoolAddrs", async () => {
    const { result } = await runMerge([staged({ protocol: "pancakeswap-v3" })], {
      known: makeKnownPoolIndex([`ethereum:${EXACT_ADDR}`], "usdt-tether"),
    });

    expect(result).toMatchObject({
      skippedCount: 1, skippedByExactIdentityCount: 1, skippedByUniqueDerivedIdentityCount: 0, mergedCount: 0,
    });
    expect(result.skipDimensions).toEqual([
      { reason: "duplicate_exact_identity", protocol: "pancakeswap-v3", chain: "ethereum", count: 1, conflict: "exact" },
    ]);
  });

  it("skips staged pools with impossible TVL values", async () => {
    const { result } = await runMerge([staged({
      pool_id: `ethereum:${NEW_ADDR}`, source: "cg_onchain", symbol: "USDT/WETH",
      tvl_usd: STAGED_POOL_MAX_TVL_USD + 1, pool_type: "cg-cl-30bp", fee_tier: 30, is_stable: null, quote_symbol: "WETH",
    })]);

    expect(result.skippedCount).toBe(1);
    expect(result.mergedCount).toBe(0);
    expect(result.skipDimensions).toEqual([
      { reason: "invalid_tvl", protocol: "uniswap-v3", chain: "ethereum", count: 1, threshold: STAGED_POOL_MAX_TVL_USD },
    ]);
  });

  it("skips staged pools with implausible tracked token prices", async () => {
    const { result } = await runMerge([staged({
      pool_id: `ethereum:${NEW_ADDR}`, stablecoin_id: "xaut-tether", source: "cg_onchain",
      protocol: "carbon-defi-ethereum", dex_id: "carbon-defi-ethereum", symbol: "XAUt / sUSDS",
      tvl_usd: 2_020_820_673, volume_24h: 1_035_914_339, quality_multiplier: 0.8, pool_type: "cg-amm",
      is_stable: null, base_token: "0x68749665ff8d2d112fa859aa293f07a622782f38",
      quote_token: "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd", quote_symbol: null, price_usd: 76259889535.2567,
    })]);

    expect(result.skippedCount).toBe(1);
    expect(result.mergedCount).toBe(0);
    expect(result.priceObservations.size).toBe(0);
    expect(result.skipDimensions).toEqual([
      { reason: "invalid_price", protocol: "carbon-defi-ethereum", chain: "ethereum", count: 1 },
    ]);
  });

  it("does not let stale zero-confidence rows make fresh duplicate fingerprints ambiguous", async () => {
    const staleAddr = "0x0000000000000000000000000000000000000999";
    const base = { protocol: "pancakeswap", dex_id: "pancakeswap-v3", quality_multiplier: 0.5, fee_tier: null, discovered_at: NOW - 100_000 };
    const { result, metrics } = await runMerge([
      staged({ ...base, pool_id: `ethereum:${NEW_ADDR}` }),
      staged({ ...base, pool_id: `ethereum:${staleAddr}`, refreshed_at: NOW - STAGED_POOL_CONFIDENCE_HORIZON_HOURS * 3600 - 30 }),
    ], { known: makeKnownPoolIndex([`derived:ethereum:pancakeswap-v3:${BASE_TOKEN}:${QUOTE_TOKEN}:gt-concentrated:na:stable`]) });

    expect(result).toMatchObject({ skippedCount: 2, skippedByUniqueDerivedIdentityCount: 1, mergedCount: 0 });
    expect(metrics.size).toBe(0);
    expect(result.skipDimensions).toEqual(expect.arrayContaining([
      { reason: "duplicate_unique_derived_identity", protocol: "pancakeswap", chain: "ethereum", count: 1, conflict: "derived_unique" },
      { reason: "stale_confidence_zero", protocol: "pancakeswap", chain: "ethereum", count: 1, threshold: STAGED_POOL_CONFIDENCE_HORIZON_HOURS },
    ]));
  });

  it("counts a multi-source view once when matching an identity-poor DL row", async () => {
    const poolId = "ethereum:0x5d0ed52610c76d7bf729130ce7ddc0488b2f4bd0a0db1f12adbe6a32deaff893";
    const uv4 = { pool_id: poolId, stablecoin_id: "bold-liquity", protocol: "uniswap-v4", dex_id: "uniswap-v4-ethereum", fee_tier: null, is_stable: null };
    const { result, metrics } = await runMerge([
      staged({
        ...uv4, source: "cg_onchain", symbol: "BOLD / USDC 0.05%", tvl_usd: 2_700_000, volume_24h: 260_000,
        quality_multiplier: 0.3, pool_type: "cg-concentrated", balance_ratio: 1, price_usd: 1.001, discovered_at: NOW - 3600,
      }),
      staged({ ...uv4, source: "gecko_terminal" }),
    ], { known: makeUv4Known() });

    expect(result).toMatchObject({ skippedCount: 1, skippedByOptionalWildcardIdentityCount: 1, mergedCount: 0 });
    expect(metrics.size).toBe(0);
    expect(result.priceObservations.get("bold-liquity")).toHaveLength(1);
    expect(result.skipDimensions).toEqual([
      { reason: "duplicate_optional_wildcard_identity", protocol: "uniswap-v4", chain: "ethereum", count: 1, conflict: "derived_optional_wildcard" },
    ]);
  });

  it("keeps staged exact-pool-id same-pair pools when the incoming wildcard bucket is ambiguous", async () => {
    const uv4Base = {
      stablecoin_id: "bold-liquity", source: "cg_onchain" as const, protocol: "uniswap-v4",
      dex_id: "uniswap-v4-ethereum", quality_multiplier: 0.3, pool_type: "cg-concentrated",
      fee_tier: null, balance_ratio: 1, is_stable: null, discovered_at: NOW - 3600,
    };
    const { result, metrics } = await runMerge([
      staged({ ...uv4Base, pool_id: "ethereum:0x5d0ed52610c76d7bf729130ce7ddc0488b2f4bd0a0db1f12adbe6a32deaff893", symbol: "BOLD / USDC 0.05%", tvl_usd: 2_700_000, volume_24h: 260_000, price_usd: 1.001 }),
      staged({ ...uv4Base, pool_id: "ethereum:0x395f91b34aa34a477ce3bc6505639a821b286a62b1a164fc1887fa3a5ef713a5", symbol: "BOLD / USDC 0.01%", tvl_usd: 400_000, volume_24h: 20_000, price_usd: 1.0005 }),
    ], { known: makeUv4Known() });

    expect(result.skippedByOptionalWildcardIdentityCount).toBe(0);
    expect(result.mergedCount).toBe(2);
    expect(metrics.get("bold-liquity")?.pools).toHaveLength(2);
  });

  it.each([
    ["0.01%", true, "eurc-circle", [["0.01%", 1], ["0.05%", null]], [SECOND_ADDR]],
    ["0.01%", true, "eurc-circle", [["0.01%", null], ["0.05%", null]], [SECOND_ADDR]],
    ["0.02%", true, "eurc-circle", [["0.05%", 5]], [EXACT_ADDR]],
    ["0.02%", false, "eurc-circle", [["0.05%", 5, 0]], [EXACT_ADDR]],
    ["0.01%", false, "eurc-circle", [["0.01%", 1, 0], ["0.01%", 1, 1]], [EXACT_ADDR, SECOND_ADDR]],
    ["0.05%", false, "eurc-circle", [["", 5, 0]], [EXACT_ADDR]],
    ["0.05%", false, "eurc-circle", [["", 5, null]], [EXACT_ADDR]],
    ["0.01%", false, "usdt-tether", [["0.01%", 1, 0]], [EXACT_ADDR]],
  ] as const)("dedupes staged v3 pools against the exact DL fee tier %s only (stable %s, coin %s, %j)", async (poolMeta, stablecoin, primaryCoin, tiers, retained) => {
    // G1: EURC 0x6d07 (EUROC/EURCV 0.01%) was retained from both DL and CoinGecko onchain.
    const dl = { pool: "037ed84a-815a-478f-a4c8-e54f375372ea", chain: "Ethereum", project: "uniswap-v3", symbol: "EUROC-EURCV",
      poolMeta, tvlUsd: 5_424_633, volumeUsd1d: 0, volumeUsd7d: 0, underlyingTokens: [BASE_TOKEN, QUOTE_TOKEN],
      stablecoin, apyBase: null, apyReward: null, apy: 0, sigma: 0, exposure: "multi", count: 1 };
    const feeTiers: ConcentratedFeeTierIndex = createConcentratedFeeTierIndex();
    registerConcentratedFeeTier(feeTiers, primaryCoin, dl);
    const { metrics } = await runMerge(tiers.map(([fee, feeTier, isStable], index) => staged({
      stablecoin_id: "eurc-circle", source: "cg_onchain", protocol: "uniswap-v3", dex_id: "uniswap_v3", is_stable: isStable ?? null,
      base_token: BASE_TOKEN, quote_token: QUOTE_TOKEN, discovered_at: NOW - 3600, pool_id: `ethereum:${[EXACT_ADDR, SECOND_ADDR][index]}`,
      symbol: fee ? `EUROC / EURCV ${fee}` : "EUROC / EURCV", tvl_usd: 1_000_000, pool_type: feeTier ? `cg-cl-${feeTier}bp` : "cg-concentrated", fee_tier: feeTier,
    })), { known: buildKnownPoolAddresses([dl], new Set(), new Map(), new Map()), tiers: feeTiers });

    expect(metrics.get("eurc-circle")?.pools.map((pool) => pool.poolId).sort()).toEqual(retained.map((address) => `ethereum:${address}`));
  });

  it("surfaces a missing mandatory staging table", async () => {
    await expect(runMerge(async () => {
      throw new Error("no such table: dex_pool_registry");
    })).rejects.toThrow("no such table: dex_pool_registry");
  });

  it("merges GT-style staged pools with confidence decay and GT dex quality", async () => {
    const decay = stagedPoolConfidence(150);
    const { result, metrics } = await runMerge([staged({
      pool_id: "bsc:0xpool1", chain: "bsc", protocol: "pancakeswap-v3",
      dex_id: undefined as unknown as string, quality_multiplier: null, pool_type: undefined as unknown as string,
      fee_tier: null, base_token: "0xbase", quote_token: "0xquote",
      discovered_at: NOW - 86400 * 10, refreshed_at: NOW - 3600 * 150,
    })]);
    const metric = scorePoolGraph(metrics.get("usdt-tether")!);

    expect(result).toMatchObject({ mergedCount: 1, skippedCount: 0, skippedByExactIdentityCount: 0, skippedByUniqueDerivedIdentityCount: 0 });
    expect(result.priceObservations.get("usdt-tether")).toBeUndefined();
    expect(metric.totalTvlUsd).toBeCloseTo(100_000 * decay, 6);
    expect(metric.topPools[0]?.volumeReading).toMatchObject({ volume24hUsd: 50_000, observedAtSec: NOW - 3600 * 150 });
    expect(metric.poolCount).toBe(1);
    expect(metric.qualityAdjustedTvl).toBe(Math.round(100_000 * decay * 0.5));
    expect(metric.protocolTvl.pancakeswap).toBeCloseTo(100_000 * decay, 6);
    expect(metric.topPools).toHaveLength(1);
    expect(metric.topPools[0]).toMatchObject({ source: "gecko_terminal", poolId: "bsc:0xpool1" });
  });

  it("keeps decayed TVL but withholds price evidence past the price window", async () => {
    const mergeAtAge = async (ageHours: number) => {
      const { result, metrics } = await runMerge([staged({ refreshed_at: NOW - ageHours * 3600 })]);
      return { result, metric: scorePoolGraph(metrics.get("usdt-tether")!) };
    };

    const fresh = await mergeAtAge(STAGED_POOL_PRICE_MAX_AGE_HOURS - 1);
    expect(fresh.metric.totalTvlUsd).toBe(100_000);
    expect(fresh.metric.topPools[0]?.extra?.measurement).toMatchObject({ priceMeasured: true });
    expect(fresh.result.priceObservations.get("usdt-tether")).toHaveLength(1);

    const aged = await mergeAtAge(STAGED_POOL_PRICE_MAX_AGE_HOURS + 1);
    expect(aged.metric.totalTvlUsd).toBeLessThan(100_000);
    expect(aged.metric.totalTvlUsd).toBeCloseTo(100_000 * stagedPoolConfidence(STAGED_POOL_PRICE_MAX_AGE_HOURS + 1), 6);
    expect(aged.metric.topPools[0]?.price ?? 0).toBe(0);
    expect(aged.metric.topPools[0]?.extra?.measurement).toMatchObject({ priceMeasured: false, decayed: true });
    expect(aged.result.priceObservations.get("usdt-tether")).toBeUndefined();
  });

  it("retires rows past the confidence horizon and keeps rows inside it", async () => {
    const insideAddr = "0x0000000000000000000000000000000000000aaa";
    const pastAddr = "0x0000000000000000000000000000000000000bbb";
    const { result, metrics } = await runMerge([
      staged({ pool_id: `ethereum:${insideAddr}`, refreshed_at: NOW - 300 * 3600 }),
      staged({ pool_id: `ethereum:${pastAddr}`, refreshed_at: NOW - 337 * 3600 }),
    ]);
    const metric = scorePoolGraph(metrics.get("usdt-tether")!);

    expect(result.mergedCount).toBe(1);
    expect(result.skippedCount).toBe(1);
    expect(result.skipDimensions).toEqual([
      { reason: "stale_confidence_zero", protocol: "uniswap-v3", chain: "ethereum", count: 1, threshold: STAGED_POOL_CONFIDENCE_HORIZON_HOURS },
    ]);
    expect(metric.poolCount).toBe(1);
    expect(metric.topPools).toHaveLength(1);
    expect(metric.topPools[0]?.poolId).toBe(`ethereum:${insideAddr}`);
    expect(metric.totalTvlUsd).toBeCloseTo(100_000 * stagedPoolConfidence(300), 6);
    expect(result.priceObservations.get("usdt-tether")).toBeUndefined();
  });

  it("retains Horizon as the source family for a priced Stellar pool", async () => {
    const poolId = "328306d8d623aa358415f29fca051afbbe8f0c591c28bbcb78e80907deffb2a7";
    const eurcIssuer = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";
    const usdcIssuer = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const { result, metrics } = await runMerge([staged({
      pool_id: `stellar:${poolId}`, stablecoin_id: "eurc-circle", source: "horizon", chain: "stellar",
      protocol: "stellar-sdex", dex_id: "stellar-sdex", symbol: "EURC / USDC", tvl_usd: 220, volume_24h: null,
      quality_multiplier: null, pool_type: "stellar-constant-product", fee_tier: 30, is_stable: null,
      base_token: `EURC-${eurcIssuer}`,
      quote_token: `USDC-${usdcIssuer}`,
      price_usd: 1.1, raw_json: JSON.stringify({ valuation: { kind: "market", observedAtSec: NOW - 90 } }), discovered_at: NOW,
    })]);

    expect(result.mergedCount).toBe(1);
    expect(metrics.get("eurc-circle")?.pools).toHaveLength(1);
    expect(metrics.get("eurc-circle")?.pools[0]).toMatchObject({
      poolId: `stellar:${poolId}`, source: "horizon", tvlUsd: 220, priceObservedAt: NOW - 90,
    });
  });

  it.each([
    { source: "aquarius", chain: "stellar" },
    { source: "tezos", chain: "tezos" },
    { source: "icon-balanced", chain: "icon" },
    { source: "kava-swap", chain: "kava" },
  ] as const)("preserves $source as its explicit source family", async ({ source, chain }) => {
    const { result, metrics } = await runMerge([staged({
      pool_id: `${chain}:${source}-pool`, source, chain, protocol: source, dex_id: source, symbol: `${source}/USD`,
      raw_json: source === "tezos" ? JSON.stringify({ identityReviewVersion: TEZOS_POOL_IDENTITY_REVIEW_VERSION }) : null,
      price_usd: null,
    })]);

    expect(result.mergedCount).toBe(1);
    expect(metrics.get("usdt-tether")?.pools[0]).toMatchObject({ source });
  });

  it.each([null, "{}", "{", JSON.stringify({ reserves: [{ identityReviewVersion: TEZOS_POOL_IDENTITY_REVIEW_VERSION }] })])(
    "rejects legacy or unreviewed Tezos staging: %s",
    async (raw_json) => {
      const { result, metrics } = await runMerge([staged({ source: "tezos", chain: "tezos", raw_json })]);
      expect(result.mergedCount).toBe(0);
      expect(result.skippedCount).toBe(1);
      expect(metrics.size).toBe(0);
    },
  );

  it.each([
    { scope: "tezos:", poolType: "tezos-stable-swap", protocol: "tezos-amm" },
    { scope: "", poolType: "tezos-constant-product", protocol: "vortex" },
  ])("keeps reviewed Youves TVL without a ratio price for legacy $poolType rows", async ({ scope, poolType, protocol }) => {
    const address = "KT1JeWiS8j1kic4PHx7aTnEr9p4xVtJNzk5b";
    const { result, metrics } = await runMerge([staged({
      pool_id: `${scope}${address}`, stablecoin_id: "uusd-youves", source: "tezos", chain: "tezos",
      protocol, dex_id: protocol, pool_type: poolType, symbol: "uUSD/wUSDC",
      base_token: "KT1XRPEPXbZK25r3Htzp2o1x7xdMMmfocKNW", quote_token: "KT18fp5rcTW7mbWDmzFwjLDUhs5MeJmagDSZ",
      price_usd: 0.99, raw_json: JSON.stringify({ identityReviewVersion: TEZOS_POOL_IDENTITY_REVIEW_VERSION }),
    })]);
    const retained = metrics.get("uusd-youves")?.pools[0];
    expect(result.mergedCount).toBe(1);
    expect(retained).toMatchObject({
      poolId: `tezos:${address}`, tvlUsd: 100_000,
      extra: { measurement: { tvlMeasured: true, priceMeasured: false } },
    });
    expect(retained?.price).toBeUndefined();
    expect(retained?.priceObservedAt).toBeUndefined();
    expect(result.priceObservations.has("uusd-youves")).toBe(false);
  });

  it.each([
    null, "{}", "{",
    JSON.stringify({ nested: { identityReviewVersion: SLIPSTREAM_POOL_IDENTITY_REVIEW_VERSION } }),
    JSON.stringify({ identityReviewVersion: SLIPSTREAM_POOL_IDENTITY_REVIEW_VERSION }),
  ])("only replays factory-reviewed Slipstream writeback: %s", async (raw_json) => {
    const { result } = await runMerge([staged({
      source: "direct_api", protocol: "aerodrome", pool_type: "aerodrome-slipstream-1bp", raw_json,
    })]);
    expect(result.mergedCount).toBe(raw_json === JSON.stringify({ identityReviewVersion: SLIPSTREAM_POOL_IDENTITY_REVIEW_VERSION }) ? 1 : 0);
  });

  it("retains exact pool attribution for cross-asset fixtures", async () => {
    const evmAddr = "0x0000000000000000000000000000000000000456";
    const solAddr = "9j7M8s9d5M5x6o8N9vQm3P4r5T6u7V8w9X1y2Z3a4Bc";
    const fixtures = [
      { stablecoinId: "aznd-mu-digital", chain: "ethereum", poolAddress: evmAddr },
      { stablecoinId: "isc-international-stable-currency", chain: "solana", poolAddress: solAddr },
    ] as const;
    const rows = fixtures.map((f) => {
      const sol = f.chain === "solana";
      return staged({
        pool_id: `${f.chain}:${f.poolAddress}`, stablecoin_id: f.stablecoinId, chain: f.chain,
        protocol: sol ? "orca" : "uniswap-v3", dex_id: sol ? "orca" : "uniswap-v3",
        symbol: sol ? "FIXTURE/USDC" : "FIXTURE/USDT", tvl_usd: 180_000, volume_24h: 90_000,
        pool_type: sol ? "orca-whirlpool" : "gt-concentrated", fee_tier: sol ? 1 : 5,
        base_token: sol ? "EPjFWdd5AufqSSqeM2qA5N8Y7W5a4d8nQv1F6P5a6X1" : BASE_TOKEN,
        quote_token: sol ? "Es9vMFrzaCERmJfrF4H2FY6q2JvE4YJzS83p2wM8wus" : QUOTE_TOKEN,
        quote_symbol: sol ? "USDC" : "USDT", price_usd: null,
      });
    });
    const seedMetrics = new Map([
      ["fixture-evm-owner", { pools: [{ poolId: `ethereum:${evmAddr}`, chain: "Ethereum", project: "uniswap-v3" }] }],
      ["fixture-solana-owner", { pools: [{ poolId: `solana:${solAddr}`, chain: "Solana", project: "orca" }] }],
    ]) as unknown as Map<string, SourcePoolGraph>;

    const { result, metrics, known } = await runMerge(rows, {
      metrics: seedMetrics,
      known: makeKnownPoolIndex([`ethereum:${evmAddr}`, `solana:${solAddr}`]),
    });

    expect(result.mergedCount).toBe(fixtures.length);
    expect(result.skippedByExactIdentityCount).toBe(0);
    for (const f of fixtures) expect(metrics.get(f.stablecoinId)?.pools).toHaveLength(1);
    expect(known.exactStablecoinIdsByKey.get(`ethereum:${evmAddr}`)).toEqual(new Set(["fixture-evm-owner", "aznd-mu-digital"]));
    expect(known.exactStablecoinIdsByKey.get(`solana:${solAddr}`)).toEqual(new Set(["fixture-solana-owner", "isc-international-stable-currency"]));
  });

  it("credits the same exact staged pool to each tracked stablecoin row", async () => {
    const sharedAddr = "0x0000000000000000000000000000000000000123";
    const shared = { pool_id: `ethereum:${sharedAddr}`, tvl_usd: 180_000, volume_24h: 90_000, fee_tier: null, discovered_at: NOW - 86400 * 2 };
    const { result, metrics, known } = await runMerge([
      staged(shared),
      staged({ ...shared, stablecoin_id: "usdc-circle", symbol: "USDC/USDT", quote_symbol: "USDT" }),
    ]);

    expect(result).toMatchObject({ mergedCount: 2, skippedCount: 0, skippedByExactIdentityCount: 0 });
    expect(metrics.get("usdt-tether")?.pools).toHaveLength(1);
    expect(metrics.get("usdc-circle")?.pools).toHaveLength(1);
    expect(metrics.get("usdt-tether")?.pools[0]?.poolId).toBe(`ethereum:${sharedAddr}`);
    expect(metrics.get("usdc-circle")?.pools[0]?.poolId).toBe(`ethereum:${sharedAddr}`);
    expect(known.exactKeys.has(`ethereum:${sharedAddr}`)).toBe(true);
  });

  it("skips staged pools that claim an authoritative protocol without authoritative exact-id confirmation", async () => {
    const { result, metrics } = await runMerge([
      stagedBalancerPool(2_250_000, 0),
      staged({
        pool_id: "sonic:0x615a8330c9bd50d8ee73a8a9588915b135aba93c", stablecoin_id: "scusd-rings",
        source: "cg_onchain", chain: "sonic", protocol: "beets-v3-sonic", dex_id: "beets-v3-sonic", tvl_usd: 15_980.44, volume_24h: 0,
      }),
    ], { auth: makeAuthIndex([{ protocol: "balancer", chains: ["ethereum", "sonic"] }]) });

    expect(result).toMatchObject({ mergedCount: 0, skippedCount: 2, skippedByAuthoritativeProtocolCount: 2 });
    expect(metrics.size).toBe(0);
    expect(result.priceObservations.get("usdt-tether")).toBeUndefined();
    expect(result.skipDimensions).toEqual([
      { reason: "authoritative_confirmation_missing", protocol: "beets-v3-sonic", chain: "sonic", count: 1 },
      { reason: "authoritative_confirmation_missing", protocol: "balancer", chain: "ethereum", count: 1 },
    ]);
  });

  it("does not apply Slipstream confirmation to classic Aerodrome staged pools", async () => {
    const poolAddress = "0xffdf1e3160b60c2e499fa25e51b5c192b9b15e3b";
    const { result, metrics } = await runMerge([staged({
      pool_id: `base:${poolAddress}`, stablecoin_id: "bd-basedollar", source: "cg_onchain", chain: "base",
      protocol: "aerodrome", dex_id: "aerodrome-base", symbol: "BD/USDC", tvl_usd: 83_019.74, volume_24h: 27_452.2,
      quality_multiplier: 0.3, pool_type: "cg-amm", fee_tier: null, is_stable: null, price_usd: 1.0047, discovered_at: NOW - 60,
      base_token: "0x252d36f435582ecb01686448d21e8c9ea0b2ca65", quote_token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    })], { auth: makeAuthIndex([{ protocol: "aerodrome", chains: ["base"] }]) });

    expect(result.mergedCount).toBe(1);
    expect(result.skippedByAuthoritativeProtocolCount).toBe(0);
    expect(metrics.get("bd-basedollar")?.pools[0]).toMatchObject({ poolId: `base:${poolAddress}`, project: "aerodrome" });
  });

  it("still requires exact confirmation for staged Aerodrome Slipstream pools", async () => {
    const { result, metrics } = await runMerge([staged({
      pool_id: "base:0x1111111111111111111111111111111111111111", stablecoin_id: "bd-basedollar", source: "cg_onchain",
      chain: "base", protocol: "aerodrome", dex_id: "aerodrome-slipstream", symbol: "BD/USDC", volume_24h: 30_000,
      quality_multiplier: 0.7, pool_type: "cg-cl-1bp", fee_tier: 1, is_stable: null, price_usd: 1.0047, discovered_at: NOW - 60,
      base_token: "0x252d36f435582ecb01686448d21e8c9ea0b2ca65", quote_token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    })], { auth: makeAuthIndex([{ protocol: "aerodrome", chains: ["base"] }]) });

    expect(result.mergedCount).toBe(0);
    expect(result.skippedByAuthoritativeProtocolCount).toBe(1);
    expect(metrics.size).toBe(0);
    expect(result.skipDimensions).toContainEqual({
      reason: "authoritative_confirmation_missing", protocol: "aerodrome", chain: "base", count: 1,
    });
  });

  it("fails open for staged pools when authoritative confirmation is unavailable", async () => {
    const { result, metrics } = await runMerge([stagedBalancerPool(547_760, 20_190)]);

    expect(result.mergedCount).toBe(1);
    expect(result.skippedByAuthoritativeProtocolCount).toBe(0);
    expect(scorePoolGraph(metrics.get("usdt-tether")!).protocolTvl.balancer).toBe(547_760);
  });

  it("retains staged pools that sit below the direct-API census TVL floor", async () => {
    const orcaPool = "EJ3FwL8D2PkAaHmj1vawbR7fiUhXomt7vJhAaTBW4dnH";
    const raydiumPool = "6GGYCNjZ5jqNFRfjJqCRdYiiTZY47LfweYAA4RRsYb4A";
    const solCg = { source: "cg_onchain" as const, chain: "solana", quality_multiplier: 0.3, pool_type: "cg-amm", fee_tier: null, is_stable: null };
    const { result, metrics } = await runMerge([
      staged({
        ...solCg, pool_id: `solana:${orcaPool}`, stablecoin_id: "qcad-stablecorp", protocol: "orca", dex_id: "orca",
        symbol: "USDC / QCAD", tvl_usd: 1_736.8361, volume_24h: 12, quote_symbol: "QCAD", price_usd: 0.72,
        base_token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", quote_token: "EeBX9JLdvsp4HnBbMgC1HnAjBkBQxgxtWxspcCLtT6ci",
      }),
      staged({
        ...solCg, pool_id: `solana:${raydiumPool}`, stablecoin_id: "susd-solayer", protocol: "raydium", dex_id: "raydium-clmm",
        symbol: "sUSD / USDC", tvl_usd: 7_834.2681, volume_24h: 340, price_usd: 1.0002,
        base_token: "susdabGDNbhrnCa6ncrYo81u4s9GM8ecK2UwMyZiq4X", quote_token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      }),
    ], { auth: makeAuthIndex([{ protocol: "orca", chains: ["solana"] }, { protocol: "raydium", chains: ["solana"] }]) });

    expect(result.skippedByAuthoritativeProtocolCount).toBe(0);
    expect(result.mergedCount).toBe(2);
    expect(metrics.get("qcad-stablecorp")?.pools[0]?.poolId).toBe(`solana:${orcaPool}`);
    expect(metrics.get("susd-solayer")?.pools[0]?.poolId).toBe(`solana:${raydiumPool}`);
  });

  it("still requires confirmation for staged pools at or above the census TVL floor", async () => {
    const { result } = await runMerge([staged({
      pool_id: "solana:2D9mokxthTheNAU6hCWGRXdNmhNQoypHs1JcRCbwkgLL", stablecoin_id: "qcad-stablecorp",
      source: "cg_onchain", chain: "solana", protocol: "orca", dex_id: "orca", symbol: "USDC / QCAD",
      tvl_usd: 10_000, volume_24h: 900, quality_multiplier: 0.3, pool_type: "cg-amm", fee_tier: null, is_stable: null,
      base_token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", quote_token: "EeBX9JLdvsp4HnBbMgC1HnAjBkBQxgxtWxspcCLtT6ci",
      quote_symbol: "QCAD", price_usd: 0.72,
    })], { auth: makeAuthIndex([{ protocol: "orca", chains: ["solana"] }]) });

    expect(result.mergedCount).toBe(0);
    expect(result.skippedByAuthoritativeProtocolCount).toBe(1);
  });

  it("does not apply Pancake V3 authority to an exact Pancake V2 pool", async () => {
    const poolAddress = "0x108752b2a22c731ede3edac2205c63ae553e221a";
    const { result, metrics } = await runMerge([staged({
      pool_id: `bsc:${poolAddress}`, stablecoin_id: "u-united-stables", source: "dexscreener", chain: "bsc",
      protocol: "pancakeswap", dex_id: "pancakeswap", symbol: "U/WBNB", tvl_usd: 150_000, volume_24h: 25_000,
      quality_multiplier: 0.5, pool_type: "ds-amm", fee_tier: null, is_stable: null, quote_symbol: "WBNB",
      base_token: "0xce24439f2d9c6a2289f741120fe202248b666666", quote_token: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
    })], { auth: makeAuthIndex([{ protocol: "pancakeswap", chains: ["bsc"] }]) });

    expect(result.mergedCount).toBe(1);
    expect(result.skippedByAuthoritativeProtocolCount).toBe(0);
    expect(metrics.get("u-united-stables")?.pools[0]?.extra?.evmV2ExecutionCandidate).toMatchObject({
      source: "pancakeswap-v2", poolAddress,
    });
  });

  it("merges CG staged pools and preserves balance ratio and locked liquidity", async () => {
    const { result, metrics } = await runMerge([staged({
      pool_id: "ethereum:0xcgpool", source: "cg_onchain", protocol: "pancakeswap-v3",
      dex_id: undefined as unknown as string, quality_multiplier: null, pool_type: undefined as unknown as string,
      balance_ratio: 0.8, base_token: "0xbase", quote_token: "0xquote", locked_liq_pct: 90, discovered_at: NOW - 86400 * 10,
    })]);
    const metric = scorePoolGraph(metrics.get("usdt-tether")!);

    expect(result).toMatchObject({ mergedCount: 1, skippedCount: 0, skippedByExactIdentityCount: 0, skippedByUniqueDerivedIdentityCount: 0 });
    expect(result.priceObservations.get("usdt-tether")).toHaveLength(1);
    expect(metric).toMatchObject({
      totalTvlUsd: 100_000, totalTvlForBalance: 100_000, balanceRatioWeightedSum: 80_000,
      totalTvlForLocked: 100_000, lockedLiqWeightedSum: 90_000,
    });
    expect(metric.topPools).toHaveLength(1);
    expect(metric.topPools[0]).toMatchObject({
      source: "cg_onchain", volumeReading: { volume24hUsd: 50_000, observedAtSec: NOW },
      extra: { balanceRatio: 0.8, feeTier: 5 },
    });
  });

  it("extracts price observations from pools skipped by address dedup", async () => {
    const { result, metrics } = await runMerge([staged({
      pool_id: `ethereum:${SECOND_ADDR}`, source: "cg_onchain", dex_id: "uniswap_v3",
      price_usd: 0.9998, discovered_at: NOW - 86400 * 10,
    })], { known: makeKnownPoolIndex([`ethereum:${SECOND_ADDR}`], "usdt-tether") });

    expect(result).toMatchObject({ skippedCount: 1, skippedByExactIdentityCount: 1, mergedCount: 0 });
    expect(metrics.size).toBe(0);
    expect(result.priceObservations.get("usdt-tether")).toEqual([
      expect.objectContaining({ price: 0.9998, tvl: 100_000, chain: "ethereum" }),
    ]);
  });

  it("extracts price observations from pools skipped by fingerprint dedup", async () => {
    const { result, metrics } = await runMerge([staged({
      pool_id: `ethereum:${NEW_ADDR}`, protocol: "pancakeswap", dex_id: "pancakeswap-v3",
      tvl_usd: 80_000, volume_24h: 40_000, quality_multiplier: 0.5, fee_tier: null,
      price_usd: 1.0001, raw_json: ORDERBOOK_RAW, discovered_at: NOW - 86400 * 5,
    })], { known: makeKnownPoolIndex([`derived:ethereum:pancakeswap-v3:${BASE_TOKEN}:${QUOTE_TOKEN}:gt-concentrated:na:stable`]) });

    expect(result).toMatchObject({ skippedCount: 1, skippedByUniqueDerivedIdentityCount: 1, mergedCount: 0 });
    expect(metrics.size).toBe(0);
    expect(result.priceObservations.get("usdt-tether")).toEqual([
      expect.objectContaining({ price: 1.0001, tvl: 80_000 }),
    ]);
  });

  it("does NOT extract price observation from deduped pool with sub-threshold TVL", async () => {
    const { result } = await runMerge([staged({
      pool_id: `ethereum:${SECOND_ADDR}`, source: "cg_onchain", dex_id: "uniswap_v3",
      tvl_usd: 30_000, volume_24h: 5_000, discovered_at: NOW - 86400 * 10,
    })], { known: makeKnownPoolIndex([`ethereum:${SECOND_ADDR}`], "usdt-tether") });

    expect(result.skippedCount).toBe(1);
    expect(result.priceObservations.get("usdt-tether")).toBeUndefined();
  });

  it.each([null, 500_000])("keeps ticker prices but no liquidity for stored TVL %s", async (tvl_usd) => {
    const { result, metrics } = await runMerge([makeOrderbookRow({ tvl_usd })]);

    expect(result.mergedCount).toBe(0);
    expect(metrics.has("usdt-tether")).toBe(false);
    expect(result.registryFamilyBySource).toEqual({});
    expect(result.priceObservations.get("usdt-tether")).toEqual([
      expect.objectContaining({ price: 1.0001, tvl: 0, observedVolumeUsd: 1_000_000, sourceFamily: "cg_tickers" }),
    ]);
  });

  it("keeps legacy ticker price identity separate across stablecoins without scoring pools", async () => {
    const { result, metrics } = await runMerge([
      makeOrderbookRow({ pool_id: "orderbook:binance", stablecoin_id: "usdt-tether", symbol: "USDT/USD" }),
      makeOrderbookRow({ pool_id: "orderbook:binance", stablecoin_id: "usdc-circle", symbol: "USDC/USD" }),
    ]);

    expect(result).toMatchObject({ mergedCount: 0, skippedCount: 0, skippedByExactIdentityCount: 0 });
    expect(metrics.size).toBe(0);
    expect(result.priceObservations.get("usdt-tether")?.[0].poolKey).toBe("orderbook:binance:usdt-tether");
    expect(result.priceObservations.get("usdc-circle")?.[0].poolKey).toBe("orderbook:binance:usdc-circle");
  });

  it("removes only ticker liquidity from a mixed coin", async () => {
    const { result, metrics } = await runMerge([
      staged({ source: "cg_onchain", tvl_usd: 100_000, price_usd: 1 }),
      makeOrderbookRow({ tvl_usd: 30_000_000, volume_24h: 10_000_000, price_usd: 1 }),
    ]);
    const metric = scorePoolGraph(metrics.get("usdt-tether")!);
    expect(result.mergedCount).toBe(1);
    expect(metric.totalTvlUsd).toBe(100_000);
    expect(metrics.get("usdt-tether")?.pools).toHaveLength(1);
    expect(metrics.get("usdt-tether")?.pools[0].source).toBe("cg_onchain");
    expect(result.priceObservations.get("usdt-tether")).toHaveLength(2);
  });

  it.each([
    { age: 24 * 3600 + 1, volume: 100_000 },
    { age: -1, volume: 100_000 },
    { age: 0, volume: null },
    { age: 0, volume: 999 },
  ])("does not admit unusable ticker price evidence %j", async ({ age, volume }) => {
    const { result, metrics } = await runMerge([makeOrderbookRow({
      tvl_usd: 30_000_000, volume_24h: volume, price_usd: 1, refreshed_at: NOW - age,
    })]);
    expect(metrics.size).toBe(0);
    expect(result.priceObservations.size).toBe(0);
  });

  it("resolves two sources to one pool while keeping value family and price provenance independent", async () => {
    const { result, metrics } = await runMerge([
      staged({ source: "dl", tvl_usd: 200_000, price_usd: null, base_token: null, quote_token: null }),
      staged({ source: "cg_onchain", tvl_usd: 100_000, price_usd: 0.999 }),
    ]);
    expect(result).toMatchObject({
      mergedCount: 1, skippedCount: 0, registryRowsRead: 2, registryMultiSourcePools: 1, registryFamilyBySource: { dl: 1 },
    });
    expect(metrics.get("usdt-tether")?.pools[0]).toMatchObject({ source: "dl", tvlUsd: 200_000 });
    expect(result.priceObservations.get("usdt-tether")?.[0]).toMatchObject({ sourceFamily: "cg_onchain", price: 0.999 });
  });

  it("applies an authoritative census veto to the whole multi-source view", async () => {
    const { result, metrics } = await runMerge([
      staged({ source: "dl", protocol: "pancakeswap", dex_id: "pancakeswap-v3" }),
      staged({ source: "cg_onchain", protocol: "pancakeswap", dex_id: "pancakeswap-v3" }),
    ], { auth: makeAuthIndex([{ protocol: "pancakeswap", chains: ["ethereum"], exactPoolKeys: [] }]) });
    expect(result.mergedCount).toBe(0);
    expect(result.skippedByAuthoritativeProtocolCount).toBe(1);
    expect(result.priceObservations.size).toBe(0);
    expect(metrics.size).toBe(0);
  });
});

describe("mergeStagedPools dead-pool floor (v6.92)", () => {
  const DEAD_NOW = 1_800_000_000;
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(DEAD_NOW * 1000);
  });
  afterEach(() => vi.restoreAllMocks());
  const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const USDT = "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2";
  const JUNK = "0x4c3f33fd2f6cf46dd53940eba9b7d0b16cef4e7b";
  const makeTracked = (extra: Array<[string, string]> = []) => new Map<string, string>([
    [`base:${USDC}`, "usdc-circle"], [`base:${USDT}`, "usdt-tether"], ...extra,
  ]);
  const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
  const cgZeroRow = (n: number, overrides: Partial<StagedPoolRow> = {}) => staged({
    pool_id: `base:${address(n)}`, stablecoin_id: "usdc-circle", source: "cg_onchain", chain: "base",
    protocol: "uniswap-v3", dex_id: "uniswap_v3_base", symbol: "JUNK / USDC",
    tvl_usd: 5_000_000, volume_24h: 0, base_token: JUNK, quote_token: USDC, refreshed_at: DEAD_NOW - 3600,
    ...overrides,
  });
  const scoreRetained = (metric: SourcePoolGraph) => {
    applyPoolVolumeEligibility(metric.pools, { asOfSec: DEAD_NOW, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC });
    return filterRetainedPools(metric.pools).map((pool) => pool.poolId);
  };

  it("excludes blocked pools before resolving trades, prices and metadata", async () => {
    const blocked = { dex_id: "balancer-v3-base", protocol: "balancer", volume_24h: 10 };
    const id = "usdc-circle";
    const graph = initSourcePoolGraph(id, "USDC");
    graph.pools.push(makePool({ chain: "Base", poolId: EXACT_ADDR }));
    const prices = new Map([[id, [{ chain: "base", protocol: "balancer", poolKey: `base:${EXACT_ADDR}`, price: 1, tvl: 1e6 }]]]);
    const { result, metrics } = await runMerge([
      cgZeroRow(0xabc, { source: "direct_api", dex_id: "balancer" }),
      cgZeroRow(0xabc, { ...blocked, pool_id: EXACT_ADDR.toUpperCase(), refreshed_at: DEAD_NOW - 7 * 86400 }),
      cgZeroRow(0xabc, { stablecoin_id: "usdt-tether", source: "dl" }),
      cgZeroRow(2, blocked),
      cgZeroRow(3, { protocol: "bunni-v2", volume_24h: 1 }),
      cgZeroRow(4, { ...blocked, refreshed_at: DEAD_NOW + 1 }),
      cgZeroRow(4, { ...blocked, source: "dl", tvl_usd: -1 }),
      cgZeroRow(4, { ...blocked, source: "dexscreener", price_usd: 1e9 }),
      cgZeroRow(4, { source: "gecko_terminal", dex_id: "balancer-v2" }),
      cgZeroRow(5),
      cgZeroRow(0xabc, { chain: "ethereum", pool_id: EXACT_ADDR, dex_id: "balancer_ethereum" }),
      cgZeroRow(7, { chain: "ethereum", pool_id: address(7), dex_id: "balancer-v3-ethereum" }),
      cgZeroRow(7, { chain: "ethereum", pool_id: address(7), source: "direct_api", dex_id: "balancer" }),
      cgZeroRow(6, { chain: "sonic", pool_id: address(6), dex_id: "beets-v3-sonic" }),
    ], { now: DEAD_NOW, tracked: makeTracked(), metrics: new Map([[id, graph]]), prices });
    const kept = [`base:${address(4)}`, `base:${address(5)}`, `ethereum:${EXACT_ADDR}`, `sonic:${address(6)}`];
    expect(result).toMatchObject({ mergedCount: 4, skippedCount: 10, registryMultiSourcePools: 0 });
    expect(result.skipDimensions).toContainEqual(expect.objectContaining({ reason: "blocked_dex" }));
    expect(result.stagedWriteback.pools).toEqual([]);
    expect(prices.size).toBe(0);
    expect(metrics.size).toBe(1);
    expect(metrics.get(id)?.pools.map((p) => p.poolId).sort()).toEqual(kept);
    expect(result.priceObservations.get(id)?.map((p) => p.poolKey).sort()).toEqual(kept);
  });

  it("isolates malformed venue evidence from eligible reports", async () => {
    const pairs = [["sonic", EXACT_ADDR], ["ethereum", "opaque"], ["ethereum", `base:${EXACT_ADDR}`]];
    const { metrics } = await runMerge([
      cgZeroRow(9, { source: "cg_onchain", dex_id: "balancer-v3-base", stablecoin_id: " " }),
      cgZeroRow(9, { source: "dl" }),
      cgZeroRow(10, { pool_id: "provider-id", protocol: "bunni-v2" }),
      cgZeroRow(10, { pool_id: "provider-id", source: "dl" }),
      ...pairs.flatMap(([chain, pool_id]) => [
        cgZeroRow(8, { chain, pool_id, dex_id: "balancer-v3-ethereum" }),
        cgZeroRow(8, { chain, pool_id, source: "direct_api", dex_id: chain === "sonic" ? "beets-v3-sonic" : "balancer_ethereum" }),
      ]),
    ], { now: DEAD_NOW });
    expect(metrics.get("usdc-circle")?.pools).toHaveLength(5);
  });

  it("signs only trade-verified zeros against untracked counter-tokens and withholds their prices", async () => {
    const counters = initLiquidityFallbackCounters();
    const { result, metrics } = await runMerge([
      cgZeroRow(1),
      cgZeroRow(2, { base_token: USDT, symbol: "USDT / USDC" }),
      cgZeroRow(3, { source: "gecko_terminal" }),
      cgZeroRow(4, { refreshed_at: DEAD_NOW - 6 * 3600 - 60 }),
      cgZeroRow(5, { volume_24h: 12 }),
      cgZeroRow(6, { tvl_usd: 999_999 }),
      cgZeroRow(7, { base_token: null }),
    ], { now: DEAD_NOW, tracked: makeTracked(), counters });

    const metric = metrics.get("usdc-circle")!;
    const signed = metric.pools.filter((p) => p.volumeReading?.deadPoolSignature).map((p) => p.poolId);
    expect(signed.sort()).toEqual([1, 4, 6].map((n) => `base:${address(n)}`));
    expect(result.priceObservations.get("usdc-circle")?.map((o) => o.poolKey).sort()).toEqual(
      [2, 3, 5, 6, 7].map((n) => `base:${address(n)}`),
    );
    expect(counters.stagedDeadPoolPriceObservationExcluded).toBe(2);
    expect(scoreRetained(metric).sort()).toEqual([2, 3, 5, 6, 7].map((n) => `base:${address(n)}`));
    expect(result.untrackedCounterpartyPoolKeys.has(`base:${address(1)}`)).toBe(true);
    expect(result.untrackedCounterpartyPoolKeys.has(`base:${address(2)}`)).toBe(false);
    expect(result.untrackedCounterpartyPoolKeys.has(`base:${address(7)}`)).toBe(false);
  });

  it("signs no zero on a chain where CoinGecko reports no positive in-window volume", async () => {
    const hydrationRow = (n: number, overrides: Partial<StagedPoolRow> = {}) =>
      cgZeroRow(n, { pool_id: `hydration:${address(n)}`, chain: "hydration", protocol: "hydration-dex", dex_id: "hydration-dex", ...overrides });
    const { result, metrics } = await runMerge([
      cgZeroRow(11),
      cgZeroRow(12, { volume_24h: 12 }),
      hydrationRow(13),
      hydrationRow(14, { tvl_usd: 2_000_000 }),
      cgZeroRow(15, { chain: "moonriver", pool_id: `moonriver:${address(15)}`, volume_24h: 900, refreshed_at: DEAD_NOW - DEX_VOLUME_OBSERVATION_MAX_AGE_SEC - 1 }),
      cgZeroRow(16, { chain: "moonriver", pool_id: `moonriver:${address(16)}` }),
    ], { now: DEAD_NOW, tracked: makeTracked([[`hydration:${USDC}`, "usdc-circle"], [`moonriver:${USDC}`, "usdc-circle"]]) });

    const signed = metrics.get("usdc-circle")!.pools.filter((p) => p.volumeReading?.deadPoolSignature).map((p) => p.poolId);
    expect(signed).toEqual([`base:${address(11)}`]);
    expect(result.deadPoolUnindexedChainSkips).toEqual({
      hydration: { poolCount: 2, tvlUsd: 7_000_000 },
      moonriver: { poolCount: 1, tvlUsd: 5_000_000 },
    });
  });

  it("hands a live pool without volume the trade-verified zero of the registry view it dedup-skips", async () => {
    const slipstream = `base:${address(8)}`;
    const quiet = `base:${address(9)}`;
    const metric = initSourcePoolGraph("usdc-circle", "USDC");
    const livePool = makePool({
      poolId: slipstream, project: "aerodrome", chain: "base", tvlUsd: 23_667_525,
      volumeUsd1d: null, volumeUsd7d: null,
      volumeReading: { volume24hUsd: null, volume7dUsd: null, observedAtSec: null },
      poolType: "aerodrome-slipstream-100bp", source: "direct_api", price: 1,
    });
    const measuredPool = makePool({
      poolId: quiet, project: "aerodrome", chain: "base", tvlUsd: 2_000_000, volumeUsd1d: 40_000,
      volumeReading: { volume24hUsd: 40_000, volume7dUsd: null, observedAtSec: DEAD_NOW }, source: "direct_api",
    });
    metric.pools.push(livePool, measuredPool);
    const counters = initLiquidityFallbackCounters();
    const slipstreamRow = {
      stablecoin_id: "usdc-circle", source: "direct_api" as const, chain: "base", protocol: "aerodrome",
      dex_id: "aerodrome", pool_type: "aerodrome-slipstream-100bp", volume_24h: null, base_token: null,
      quote_token: null, refreshed_at: DEAD_NOW - 600,
      raw_json: JSON.stringify({ identityReviewVersion: SLIPSTREAM_POOL_IDENTITY_REVIEW_VERSION }),
    };

    const { result } = await runMerge([
      staged({ ...slipstreamRow, pool_id: slipstream, tvl_usd: 23_667_525 }),
      cgZeroRow(8, { dex_id: "aerodrome-slipstream", protocol: "aerodrome", tvl_usd: 22_551_139, refreshed_at: DEAD_NOW - 4 * 3600 }),
      staged({ ...slipstreamRow, pool_id: quiet, tvl_usd: 2_000_000 }),
      cgZeroRow(9, { dex_id: "aerodrome-slipstream", protocol: "aerodrome", tvl_usd: 2_000_000, volume_24h: 30_000 }),
    ], { metrics: new Map([["usdc-circle", metric]]), known: createKnownPoolIdentityIndex(), now: DEAD_NOW, tracked: makeTracked(), counters });

    expect(result.skippedByExactIdentityCount).toBe(2);
    expect(counters.stagedLiveVolumeBackfill).toBe(1);
    expect(livePool.volumeReading).toEqual({
      volume24hUsd: 0, volume7dUsd: null, observedAtSec: DEAD_NOW - 4 * 3600, deadPoolSignature: true,
    });
    expect(measuredPool.volumeReading).toEqual({ volume24hUsd: 40_000, volume7dUsd: null, observedAtSec: DEAD_NOW });
    expect(result.priceObservations.get("usdc-circle")?.map((o) => o.poolKey)).toEqual([quiet]);
    expect(scoreRetained(metric)).toEqual([quiet]);
  });
});

describe("secondary DEX pool merges", () => {
  it("retains duplicate execution evidence through the indexed merge path", async () => {
    const metrics = new Map<string, SourcePoolGraph>();
    const basePool = makeGtPool(`0x${"1".repeat(40)}`);
    const executionModel: NonNullable<GtNewPool["ammExecutionModel"]> = {
      source: "raydium", invariant: "constant-product", trackedTokenIndex: 0, feeRate: 0.0025,
      tokens: [
        { address: "UsdcMint", symbol: "USDC", decimals: 6, balance: 100_000, referencePriceUsd: 1, referencePriceSource: "tracked-market", trackedAssetId: "usdc-circle" },
        { address: "UsdtMint", symbol: "USDT", decimals: 6, balance: 100_000, referencePriceUsd: 1, referencePriceSource: "tracked-market", trackedAssetId: "usdt-tether" },
      ],
    };

    await mergeGtPools(metrics, new Map([["usdc-circle", [basePool]]]));
    await mergeGtPools(metrics, new Map([["usdc-circle", [{ ...basePool, ammExecutionModel: executionModel }]]]));

    const result = metrics.get("usdc-circle");
    expect(result?.pools).toHaveLength(1);
    expect(result?.pools[0]?.extra?.ammExecutionModel).toEqual(executionModel);
  });

  it("indexes existing pool identities once for a large per-coin batch", async () => {
    const existingCount = 128;
    const metrics = initSourcePoolGraph("usdc-circle", "USDC");
    let poolIdReads = 0;

    for (let i = 0; i < existingCount; i++) {
      const entry = makePoolEntry("");
      Object.defineProperty(entry, "poolId", {
        enumerable: true,
        get: () => {
          poolIdReads++;
          return `ethereum:0x${i.toString(16).padStart(40, "0")}`;
        },
      });
      metrics.pools.push(entry);
    }

    const incoming = Array.from({ length: existingCount }, (_, i) =>
      makeGtPool(`0x${(i + existingCount).toString(16).padStart(40, "0")}`),
    );
    await mergeGtPools(new Map([["usdc-circle", metrics]]), new Map([["usdc-circle", incoming]]));

    expect(poolIdReads).toBe(existingCount);
    expect(metrics.pools).toHaveLength(existingCount * 2);
  });
});

describe("buildStagedPoolWriteback", () => {
  const CURVE_POOL = "0x00000000000000000000000000000000000000a1";
  const OTHER_POOL = "0x00000000000000000000000000000000000000a2";
  const CG_ONCHAIN_POOL = "0x00000000000000000000000000000000000000a3";
  const GECKO_POOL = "0x00000000000000000000000000000000000000a4";
  const DIRECT_API_POOL = "0x00000000000000000000000000000000000000a5";
  const BACKFILLED_POOL = "base:0x00000000000000000000000000000000000000b2";
  const USDC_TOKEN = "0x00000000000000000000000000000000000000b1";
  const USDT_TOKEN = "0x00000000000000000000000000000000000000c2";
  const fixtures = createLatestSchemaFixtureTracker();
  afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); });

  function makeWritebackPoolEntry(overrides: Partial<PoolEntry> = {}): PoolEntry {
    return {
      poolId: `ethereum:${CURVE_POOL}`,
      project: "curve",
      chain: "Ethereum",
      tvlUsd: 1_000_000,
      symbol: "USDC / USDT",
      volumeUsd1d: 250_000,
      poolType: "curve-stableswap-high-a",
      source: "dl",
      extra: {},
      ...overrides,
    };
  }

  function makeMetrics(stablecoinId: string, pools: PoolEntry[]): SourcePoolGraph {
    const metric = initSourcePoolGraph(stablecoinId, "USDC");
    metric.pools.push(...pools);
    return metric;
  }

  /** Project a write-back row onto the persisted column shape the merge reads. */
  function toStagedPoolRow(pool: StagedPool): StagedPoolRow {
    return staged({
      pool_id: pool.poolId,
      stablecoin_id: pool.stablecoinId,
      source: pool.source,
      chain: pool.chain,
      protocol: pool.protocol,
      dex_id: pool.dexId,
      symbol: pool.symbol,
      tvl_usd: pool.tvlUsd,
      volume_24h: pool.volume24h,
      quality_multiplier: pool.qualityMultiplier,
      pool_type: pool.poolType,
      fee_tier: pool.feeTier,
      balance_ratio: pool.balanceRatio,
      is_stable: pool.isStable ? 1 : 0,
      base_token: pool.baseToken,
      quote_token: pool.quoteToken,
      quote_symbol: pool.quoteSymbol,
      price_usd: pool.priceUsd,
      locked_liq_pct: pool.lockedLiqPct,
      raw_json: pool.rawJson,
      discovered_at: pool.discoveredAt,
      refreshed_at: pool.refreshedAt,
    });
  }

  it("maps a live-lane observation onto the persisted staging row", () => {
    const metrics = new Map([["usdc-circle", makeMetrics("usdc-circle", [makeWritebackPoolEntry()])]]);

    const result = buildStagedPoolWriteback(metrics, NOW);

    expect(result.skippedUntrustedIds).toBe(0);
    expect(result.pools).toEqual([
      {
        poolId: `ethereum:${CURVE_POOL}`,
        stablecoinId: "usdc-circle",
        source: "dl",
        chain: "ethereum",
        protocol: "curve",
        dexId: "curve",
        symbol: "USDC / USDT",
        tvlUsd: 1_000_000,
        volume24h: 250_000,
        qualityMultiplier: 1,
        poolType: "curve-stableswap-high-a",
        feeTier: null,
        balanceRatio: null,
        isStable: true,
        baseToken: null,
        quoteToken: null,
        quoteSymbol: null,
        priceUsd: null,
        lockedLiqPct: null,
        rawJson: null,
        discoveredAt: NOW,
        refreshedAt: NOW,
      },
    ]);
  });

  it("marks only fresh live Slipstream observations as factory-reviewed", () => {
    const fresh = makeWritebackPoolEntry({ source: "direct_api", project: "aerodrome", poolType: "aerodrome-slipstream-1bp" });
    const metrics = new Map([["usdc-circle", makeMetrics("usdc-circle", [fresh])]]);
    expect(JSON.parse(buildStagedPoolWriteback(metrics, NOW).pools[0]!.rawJson!)).toEqual({ identityReviewVersion: SLIPSTREAM_POOL_IDENTITY_REVIEW_VERSION });
    fresh.extra = { measurement: { decayed: true } };
    expect(buildStagedPoolWriteback(metrics, NOW).pools).toEqual([]);
  });

  it("carries measured extras and a price only when the entry measured one", () => {
    const measured = makeWritebackPoolEntry({
      price: 0.9998,
      priceObservedAt: NOW - 60,
      extra: {
        feeTier: 5,
        balanceRatio: 0.98,
        lockedLiquidityPct: 12,
        measurement: { priceMeasured: true },
      },
    });
    const unmeasuredPrice = makeWritebackPoolEntry({
      poolId: `ethereum:${OTHER_POOL}`,
      price: 0.9998,
      extra: { measurement: { priceMeasured: false } },
    });
    const flagless = makeWritebackPoolEntry({
      poolId: `ethereum:${DIRECT_API_POOL}`,
      source: "direct_api",
      project: "uniswap-v3",
      poolType: "uniswap-v3-5bp",
      price: 0.9998,
    });

    const result = buildStagedPoolWriteback(
      new Map([["usdc-circle", makeMetrics("usdc-circle", [measured, unmeasuredPrice, flagless])]]),
      NOW,
    );

    expect(result.pools.map((pool) => [pool.poolId, pool.priceUsd])).toEqual([
      [`ethereum:${CURVE_POOL}`, 0.9998],
      [`ethereum:${OTHER_POOL}`, null],
      [`ethereum:${DIRECT_API_POOL}`, null],
    ]);
    expect(result.pools[0]).toMatchObject({
      feeTier: 5,
      balanceRatio: 0.98,
      lockedLiqPct: 12,
    });
    // The direct-API lane round-trips as its own family, not as a discovery one.
    expect(result.pools[2]).toMatchObject({ source: "direct_api", isStable: false });
  });

  it("skips derived-only ids and counts them as untrusted", () => {
    const derivedId = buildPoolFingerprint("ethereum", "curve", [USDC_TOKEN, USDT_TOKEN]);
    const metrics = new Map([
      [
        "usdc-circle",
        makeMetrics("usdc-circle", [makeWritebackPoolEntry({ poolId: derivedId! }), makeWritebackPoolEntry()]),
      ],
    ]);

    const result = buildStagedPoolWriteback(metrics, NOW);

    expect(result.pools.map((pool) => pool.poolId)).toEqual([`ethereum:${CURVE_POOL}`]);
    expect(result.skippedUntrustedIds).toBe(1);
  });

  it("excludes decayed entries and rows discovery already owns", () => {
    const pools = [
      makeWritebackPoolEntry({ poolId: `ethereum:${OTHER_POOL}`, extra: { measurement: { decayed: true } } }),
      makeWritebackPoolEntry({ poolId: `ethereum:${CG_ONCHAIN_POOL}`, source: "cg_onchain" }),
      makeWritebackPoolEntry({ poolId: `ethereum:${GECKO_POOL}`, source: "gecko_terminal" }),
    ];

    const result = buildStagedPoolWriteback(
      new Map([["usdc-circle", makeMetrics("usdc-circle", pools)]]),
      NOW,
    );

    expect(result.pools).toEqual([]);
    expect(result.skippedUntrustedIds).toBe(0);
  });

  it("dedupes by pool id and stablecoin", () => {
    const observed = makeWritebackPoolEntry();
    const metrics = new Map([
      ["usdc-circle", makeMetrics("usdc-circle", [observed, { ...observed }])],
      ["usdt-tether", makeMetrics("usdt-tether", [observed])],
    ]);

    const result = buildStagedPoolWriteback(metrics, NOW);

    expect(result.pools.map((pool) => [pool.stablecoinId, pool.poolId])).toEqual([
      ["usdc-circle", `ethereum:${CURVE_POOL}`],
      ["usdt-tether", `ethereum:${CURVE_POOL}`],
    ]);
  });

  it.each([
    { observedAt: NOW - 60, eligible: true, legacy: false },
    { observedAt: NOW - 24 * 3600, eligible: false, legacy: false },
    { observedAt: null, eligible: false, legacy: false },
    { observedAt: null, eligible: false, legacy: true },
  ])("keeps Curve TVL on replay without manufacturing a constituent clock ($observedAt, legacy=$legacy)", async ({
    observedAt, eligible, legacy,
  }) => {
    const replayAt = NOW + 5 * 3600;
    vi.spyOn(Date, "now").mockReturnValue(replayAt * 1000);
    const { db } = fixtures.open();
    const livePool = makeWritebackPoolEntry({ price: 0.9998, priceObservedAt: observedAt, extra: { measurement: { priceMeasured: true } } });
    const writeback = buildStagedPoolWriteback(
      new Map([["usdc-circle", makeMetrics("usdc-circle", [livePool])]]),
      NOW,
    );
    expect(writeback.pools[0]!.priceUsd).toBe(observedAt == null ? null : livePool.price);
    await upsertStagedPools(db, writeback.pools.map((row) => legacy ? { ...row, priceUsd: 10_000 } : row));
    expect((await cleanupStaging(db, replayAt)).error).toBeNull();
    const outageMetrics = new Map<string, SourcePoolGraph>();
    const merged = await mergeStagedPools(db, outageMetrics, createKnownPoolIdentityIndex(), replayAt, new Map());
    expect(merged.mergedCount).toBe(1);
    const pool = outageMetrics.get("usdc-circle")?.pools[0];
    expect(pool).toMatchObject({ poolId: livePool.poolId, source: "dl", tvlUsd: livePool.tvlUsd });
    expect(pool?.price).toBe(eligible ? livePool.price : undefined);
    expect(merged.priceObservations.get("usdc-circle")?.[0]?.observedAt ?? null).toBe(eligible ? observedAt : null);
  });

  it.each([
    { windowEnd: NOW, legacy: false, useAlternate: false },
    { windowEnd: null, legacy: true, useAlternate: false },
    { windowEnd: NOW - 25 * 3600, legacy: false, useAlternate: true },
  ])("backfills a failed Pancake V3 hourly query only from a verified window ($windowEnd, legacy=$legacy)", async ({
    windowEnd, legacy, useAlternate,
  }) => {
    const refreshedAt = NOW + 600;
    const replayAt = refreshedAt + 5 * 3600;
    const { db } = fixtures.open();
    vi.spyOn(Date, "now").mockReturnValue(replayAt * 1000);
    const observed = makeWritebackPoolEntry({
      project: "pancakeswap", poolType: "pancakeswap-v3-5bp", source: "direct_api",
      volumeReading: { volume24hUsd: 250_000, volume7dUsd: null, observedAtSec: windowEnd },
    });
    const writeback = buildStagedPoolWriteback(new Map([["usdc-circle", makeMetrics("usdc-circle", [observed])]]), refreshedAt);
    const [row] = writeback.pools;
    expect(row!.volume24h).toBe(windowEnd == null ? null : 250_000);
    const alternateAt = replayAt - 20 * 3600;
    await upsertStagedPools(db, [
      legacy ? { ...row!, volume24h: 250_000 } : row!,
      ...(useAlternate ? [{ ...row!, source: "cg_onchain" as const, volume24h: 90_000, refreshedAt: alternateAt, rawJson: null }] : []),
    ]);
    expect((await cleanupStaging(db, replayAt)).error).toBeNull();
    const unread = { ...observed, volumeUsd1d: null, volumeReading: { volume24hUsd: null, volume7dUsd: null, observedAtSec: null } };
    const metrics = new Map([["usdc-circle", makeMetrics("usdc-circle", [unread])]]);
    const replay = await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), replayAt, new Map());
    expect(replay.skippedByExactIdentityCount).toBe(1);
    expect(metrics.get("usdc-circle")?.pools).toEqual([unread]);
    expect(unread.tvlUsd).toBe(observed.tvlUsd);
    expect(unread.volumeReading).toEqual({
      volume24hUsd: useAlternate ? 90_000 : legacy ? null : 250_000,
      volume7dUsd: null, observedAtSec: useAlternate ? alternateAt : windowEnd,
    });
  });

  it("preserves SundaeSwap volume window clock past raw-payload cleanup and rejects legacy rows without it", async () => {
    const windowEnd = Math.floor(NOW / 3600) * 3600;
    const refreshedAt = windowEnd + 600;
    const replayAt = refreshedAt + 5 * 3600;
    const { sqlite, db } = fixtures.open();
    vi.spyOn(Date, "now").mockReturnValue(replayAt * 1000);
    await upsertStagedPools(db, [
      {
        poolId: "cardano:062ed6", stablecoinId: "usdrf-realfi", source: "sundaeswap", chain: "cardano",
        protocol: "sundaeswap", dexId: "sundaeswap", symbol: "USDCx / USDrf", tvlUsd: 800_000, volume24h: 6_557.4,
        qualityMultiplier: null, poolType: "sundaeswap-constant-sum", feeTier: 5, balanceRatio: null,
        isStable: true, baseToken: "usdcx", quoteToken: "usdrf", quoteSymbol: "USDrf", priceUsd: null,
        lockedLiqPct: null, rawJson: JSON.stringify({ sundaeswapVolumeWindowEndSec: windowEnd, extra: "prune" }),
        discoveredAt: refreshedAt, refreshedAt,
      },
      {
        poolId: "cardano:legacy01", stablecoinId: "usdrf-realfi", source: "sundaeswap", chain: "cardano",
        protocol: "sundaeswap", dexId: "sundaeswap", symbol: "USDCx / USDrf", tvlUsd: 100_000, volume24h: 1_234,
        qualityMultiplier: null, poolType: "sundaeswap-stableswap", feeTier: 5, balanceRatio: null,
        isStable: true, baseToken: "usdcx", quoteToken: "usdrf", quoteSymbol: "USDrf", priceUsd: null,
        lockedLiqPct: null, rawJson: JSON.stringify({ id: "legacy01" }),
        discoveredAt: refreshedAt, refreshedAt,
      },
    ]);
    expect(await cleanupStaging(db, replayAt)).toMatchObject({ rawJsonClearedRows: 2, error: null });
    expect(sqlite.prepare("SELECT pool_id, raw_json FROM dex_pool_registry ORDER BY pool_id").all()).toEqual([
      { pool_id: "cardano:062ed6", raw_json: JSON.stringify({ sundaeswapVolumeWindowEndSec: windowEnd }) },
      { pool_id: "cardano:legacy01", raw_json: null },
    ]);
    const metrics = new Map<string, SourcePoolGraph>();
    await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), replayAt, new Map());
    const byId = new Map((metrics.get("usdrf-realfi")?.pools ?? []).map((p) => [p.poolId, p]));
    expect(byId.get("cardano:062ed6")?.volumeReading).toEqual({ volume24hUsd: 6_557.4, volume7dUsd: null, observedAtSec: windowEnd });
    expect(byId.get("cardano:legacy01")?.volumeReading).toEqual({ volume24hUsd: null, volume7dUsd: null, observedAtSec: null });
  });

  it("nets decayed registry metapool LP claims against a live Curve base pool", async () => {
    const basePoolKey = "ethereum:0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
    const meta = makeWritebackPoolEntry({
      poolId: "ethereum:0xed279fdd11ca84beef15af5d39bb4d4bee23f0ca",
      symbol: "LUSD/3CRV", tvlUsd: 12_900_000, curveBasePoolOverlap: { basePoolKey, lpLegTvlUsd: 8_600_000 },
    });
    const replayAt = NOW + 48 * 3600;
    const { db } = fixtures.open();
    vi.spyOn(Date, "now").mockReturnValue(replayAt * 1000);
    const stored = buildStagedPoolWriteback(new Map([["lusd-liquity", makeMetrics("lusd-liquity", [meta])]]), NOW).pools[0]!;
    const rawEvidence = JSON.parse(stored.rawJson!);
    await upsertStagedPools(db, [{ ...stored, rawJson: JSON.stringify({ ...rawEvidence, feedPayload: [1, 2, 3] }) }]);
    expect(await cleanupStaging(db, replayAt)).toMatchObject({ rawJsonClearedRows: 1, error: null });

    const base = makeWritebackPoolEntry({ poolId: basePoolKey, tvlUsd: 20_000_000 });
    const metrics = new Map([["usdc-circle", makeMetrics("usdc-circle", [base])]]);
    const replay = await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), replayAt, new Map());
    expect(replay.mergedCount).toBe(1);
    const retained = metrics.get("lusd-liquity")!.pools[0]!;
    const confidence = stagedPoolConfidence(48);
    const protocols: Record<string, number> = {};
    const chains: Record<string, number> = {};
    const seen = new Map<string, GlobalPoolAggregateEntry>();
    const gross = accumulateGlobalAggregate([retained, base], protocols, chains, new Set(), seen);
    const deducted = netGlobalCurveBaseLpOverlap(seen, protocols, chains);
    expect(deducted).toBeCloseTo(8_600_000 * confidence, 6);
    expect(protocols.curve).toBeCloseTo(gross.totalTvl - deducted, 6);
    expect(chains.ethereum).toBeCloseTo(base.tvlUsd + 4_300_000 * confidence, 6);
    expect(retained.tvlUsd).toBeCloseTo(meta.tvlUsd * confidence, 6);
  });

  it("keeps direct inventory without redating a live or legacy direct price", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const livePool = makeWritebackPoolEntry({ source: "direct_api", price: 1, priceObservedAt: NOW - 60,
      extra: { measurement: { tvlMeasured: true, priceMeasured: true } },
    });
    const metrics = new Map([["usdc-circle", makeMetrics("usdc-circle", [livePool])]]);
    const [row] = buildStagedPoolWriteback(metrics, NOW).pools;
    expect(row).toMatchObject({ priceUsd: null, tvlUsd: livePool.tvlUsd });
    const outageMetrics = new Map<string, SourcePoolGraph>();
    const legacyRow = { ...toStagedPoolRow(row!), price_usd: 1 };
    const result = await mergeStagedPools(createMockDb([legacyRow]), outageMetrics, createKnownPoolIdentityIndex(), NOW, new Map());
    expect(outageMetrics.get("usdc-circle")?.pools[0]?.tvlUsd).toBe(livePool.tvlUsd);
    expect(outageMetrics.get("usdc-circle")?.pools[0]?.price).toBeUndefined();
    expect(result.priceObservations.has("usdc-circle")).toBe(false);
  });

  it.each(["dl", "direct_api"] as const)(
    "preserves measured balance, locks, and canonical pair quality when remembering %s pools",
    async (source) => {
      vi.spyOn(Date, "now").mockReturnValue((NOW + 3_600) * 1000);
      const results: LiquidityMetrics[] = [];
      for (const symbol of ["USDC / USDT", "USDC-USDT", "3pool"]) {
        const writeback = buildStagedPoolWriteback(
          new Map([["usdc-circle", makeMetrics("usdc-circle", [makeWritebackPoolEntry({
            source,
            symbol,
            poolType: "curve-stableswap",
            extra: { balanceRatio: 0.2, lockedLiquidityPct: 80 },
          })])]]),
          NOW,
        );
        const metrics = new Map<string, SourcePoolGraph>();
        const merged = await mergeStagedPools(
          createMockDb(writeback.pools.map(toStagedPoolRow)),
          metrics, createKnownPoolIdentityIndex(), NOW + 3_600, new Map(),
        );
        expect(merged.mergedCount).toBe(1);
        const metric = scorePoolGraph(metrics.get("usdc-circle")!);
        expect(writeback.pools[0]!.qualityMultiplier).toBe(0.85);
        expect(metric.topPools[0]).toMatchObject({
          source, symbol,
          extra: {
            balanceRatio: 0.2, lockedLiquidityPct: 80, pairQuality: 1,
            qualityAdjustedTvl: 76_026,
            effectiveTvl: 76_026,
            measurement: { balanceMeasured: true, decayed: false },
          },
        });
        metric.volumeAvailability = summarizeRetainedPoolVolume(
          metric.topPools.map((pool) => ({ reading: pool.volumeReading, tvlUsd: pool.tvlUsd })),
          { asOfSec: NOW + 3_600, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC },
        ).volumeAvailability;
        expect(metric.qualityAdjustedTvl).toBe(76_026);
        expect(metric.effectiveTvl).toBe(76_026);
        expect(metric.totalTvlForBalance).toBe(1_000_000);
        expect(metric.lockedLiqWeightedSum / metric.totalTvlForLocked).toBe(0.8);
        results.push(metric);
      }
      const baseline = results[0]!;
      expect(computeLiquidityScore(baseline, 50, 1_000_000_000).score).not.toBeNull();
      for (const metric of results.slice(1)) {
        expect(metric.stressWeightedSum).toBe(baseline.stressWeightedSum);
        expect(computeLiquidityScore(metric, 50, 1_000_000_000)).toEqual(
          computeLiquidityScore(baseline, 50, 1_000_000_000),
        );
      }
    },
  );

  it("never writes back a row the merge itself backfilled", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const metrics = new Map([["usdc-circle", makeMetrics("usdc-circle", [makeWritebackPoolEntry()])]]);

    // Production order: snapshot before the merge, upsert after it.
    const writebackBeforeMerge = buildStagedPoolWriteback(metrics, NOW);

    const merged = await mergeStagedPools(
      createMockDb([
        staged({
          pool_id: BACKFILLED_POOL,
          stablecoin_id: "usdc-circle",
          source: "cg_onchain",
          chain: "base",
          protocol: "uniswap-v3",
          dex_id: "uniswap-v3",
          price_usd: null,
          refreshed_at: NOW - 48 * 3_600,
          discovered_at: NOW - 96 * 3_600,
        }),
      ]),
      metrics,
      createKnownPoolIdentityIndex(),
      NOW,
    new Map(),
    );

    const backfilled = metrics
      .get("usdc-circle")
      ?.pools.find((pool) => pool.poolId === BACKFILLED_POOL);
    expect(merged.mergedCount).toBe(1);
    expect(backfilled?.extra?.measurement?.decayed).toBe(true);

    expect(writebackBeforeMerge.pools.map((pool) => pool.poolId)).toEqual([`ethereum:${CURVE_POOL}`]);
    // Building after the merge must exclude the backfill too, or an aged row
    // would take a fresh refreshed_at every hour and never decay.
    expect(
      buildStagedPoolWriteback(metrics, NOW).pools.map((pool) => pool.poolId),
    ).toEqual([`ethereum:${CURVE_POOL}`]);
  });
});
