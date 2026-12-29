import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { TEZOS_POOL_IDENTITY_REVIEW_VERSION, DIRECT_POOL_REVIEW_VERSION, STAGED_POOL_CONFIDENCE_HORIZON_HOURS, STAGED_POOL_MAX_TVL_USD, stagedPoolConfidence, stagedPoolMaturityDays, type StagedPool } from "../../dex-discovery/types";
import { STAGED_POOL_PRICE_MAX_AGE_HOURS } from "../../../lib/dex-cron-constants";
import { cleanupStaging, upsertStagedPools } from "../../dex-discovery/persistence";
import { mergeStagedPools, type StagedPoolRow } from "../staging-merge";
import { accumulateGlobalAggregate, applyPoolVolumeEligibility, filterRetainedPools, netGlobalCurveBaseLpOverlap, summarizeRetainedPoolVolume, type GlobalPoolAggregateEntry } from "../scoring-helpers";
import { computeLiquidityScore, initLiquidityFallbackCounters, initSourcePoolGraph } from "../pool-helpers";
import { buildPoolFingerprint } from "../../../lib/dex-market-primitives/pool-normalization";
import { buildStagedPoolWriteback } from "../staged-pool-writeback";
import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/dex-volume-availability";
import type { DexPriceObs, GtNewPool, LiquidityMetrics, PoolEntry, SourcePoolGraph } from "../types";
import { makeGtPool, makePool, scorePoolGraph } from "./scoring-test-builders";
import { mergeGtPools } from "../fetch-crawlers";
import type { AuthoritativeStagedPoolConfirmationIndex } from "../orchestrator-phases/authoritative";
import { buildPoolIdentity, createKnownPoolIdentityIndex, registerKnownPoolExactStablecoin, registerKnownPoolIdentity, createConcentratedFeeTierIndex, registerConcentratedFeeTier, type ConcentratedFeeTierIndex, type KnownPoolIdentityIndex } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { makeStagedPoolRow as staged } from "./staging-merge.test-support";
import { CURVE_THREE_POOL, REF_FINANCE_VIEW_CAPTURES, REGISTRY_FEE_CAPTURES } from "./fixtures/pool-value-captures";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import * as cronLogger from "../../../lib/cron-logger";

function stagedBalancerPool(tvl_usd: number, volume_24h: number) { return staged({ protocol: "balancer", dex_id: "balancer_ethereum", tvl_usd, volume_24h, pool_type: "stable", fee_tier: null }); }

const USDC_ID = "usdc-circle", USDT_ID = "usdt-tether", NOW = 1_710_000_000;
const hex = (tail: string) => `0x${tail.padStart(40, "0")}`, address = (n: number) => hex(n.toString(16));
const [EXACT_ADDR, SECOND_ADDR, NEW_ADDR, BASE_TOKEN, QUOTE_TOKEN] = ["abc", "def", "fed", "b1", "c2"].map(hex);
const directReview = { identityReviewVersion: DIRECT_POOL_REVIEW_VERSION };
const ORDERBOOK_RAW = JSON.stringify({ orderbookTvlBasis: "coingecko-depth-2pct-capped-by-volume", orderbookDepthUsd: 5e5, orderbookDepthUpUsd: 7e5 });
const confidenceCases = [[0, 1], [24, 1], [180, 0.5], [336, 0], [400, 0], [-5, 1]] as const;
const maturityCases = [[86400 * 10, 10], [86400 * 60, 30], [-1000, 0]] as const;
const createMockDb = (results: unknown[] | (() => Promise<{ results: unknown[] }>)): D1Database =>
  makeNoopD1({ prepare: () => ({ bind: () => ({ all: typeof results === "function" ? results : async () => ({ results }) }) }) });

function makeKnownPoolIndex(entries: string[] = [], exactStablecoinId?: string): KnownPoolIdentityIndex {
  const known = createKnownPoolIdentityIndex();
  for (const entry of entries) {
    const [chain, poolAddressOrId] = entry.split(":"), id = buildPoolIdentity({ chain, protocol: "test", poolAddressOrId, tokenAddresses: [] }); registerKnownPoolIdentity(known, id);
    if (exactStablecoinId) registerKnownPoolExactStablecoin(known, id, exactStablecoinId);
  }
  return known;
}
function knownPancakePair() {
  const known = createKnownPoolIdentityIndex(); registerKnownPoolIdentity(known, buildPoolIdentity({ chain: "ethereum", protocol: "pancakeswap-v3", tokenAddresses: [BASE_TOKEN, QUOTE_TOKEN], poolType: "gt-concentrated", feeTierBps: null, isStable: true })); return known;
}
function unconfirmed(protocol: string | string[], ...chains: string[]): AuthoritativeStagedPoolConfirmationIndex {
  const ps = [protocol].flat(); return { enforcedChainsByProtocol: new Map(ps.map((n) => [n, new Set(chains)])), confirmedExactKeysByProtocol: new Map(ps.map((n) => [n, new Set<string>()])) };
}
const setClock = (s: number) => vi.spyOn(Date, "now").mockReturnValue(s * 1000);
function makeUv4Known(): KnownPoolIdentityIndex {
  const known = createKnownPoolIdentityIndex(); registerKnownPoolIdentity(known, buildPoolIdentity({ chain: "Ethereum", protocol: "uniswap-v4", poolAddressOrId: "d0c42a48-871a-4e83-9ef2-b3f60b3e0e90", tokenAddresses: [BASE_TOKEN, QUOTE_TOKEN], poolType: "generic", isStable: true })); return known;
}
const makeOrderbookRow = (overrides: Partial<StagedPoolRow> = {}): StagedPoolRow => staged({
  pool_id: "orderbook:binance:usdt-tether", source: "cg_tickers", chain: "orderbook", protocol: "binance", dex_id: "binance",
  symbol: "USDT/USD", tvl_usd: 5e5, volume_24h: 1e6, fee_tier: null, is_stable: 0, base_token: null, quote_token: null,
  quote_symbol: "USD", price_usd: 1.0001, raw_json: ORDERBOOK_RAW, discovered_at: NOW - 86_400 * 5, ...overrides,
});
async function runMerge(
  rows: unknown[] | (() => Promise<{ results: unknown[] }>),
  opts: { metrics?: Map<string, SourcePoolGraph>; prices?: Map<string, DexPriceObs[]>; known?: KnownPoolIdentityIndex; now?: number; tracked?: Map<string, string>; auth?: AuthoritativeStagedPoolConfirmationIndex; counters?: ReturnType<typeof initLiquidityFallbackCounters>; tiers?: ConcentratedFeeTierIndex; options?: Parameters<typeof mergeStagedPools>[12] } = {},
) {
  const metrics = opts.metrics ?? new Map<string, SourcePoolGraph>(), known = opts.known ?? makeKnownPoolIndex(); const result = await mergeStagedPools(createMockDb(rows), metrics, known, opts.now ?? NOW, opts.tracked ?? new Map(), undefined, opts.auth, opts.counters, undefined, opts.prices, opts.tiers, undefined, opts.options); return { result, metrics, known, usdtPrices: result.priceObservations.get(USDT_ID), usdt: metrics.get(USDT_ID) };
}
const noIdentitySkips = (mergedCount: number) => ({ mergedCount, skippedCount: 0, skippedByExactIdentityCount: 0, skippedByUniqueDerivedIdentityCount: 0 });
const missingConfirmation = (protocol: string, chain: string) => ({ reason: "authoritative_confirmation_missing", protocol, chain, count: 1 });
const volumeReading = (volume24hUsd: number | null, observedAtSec: number | null) => ({ volume24hUsd, volume7dUsd: null, observedAtSec });
const makePoolEntry = (poolId: string): PoolEntry => ({ poolId, project: "uniswap-v3", chain: "Ethereum", tvlUsd: 1e5, symbol: "USDC / USDT", volumeUsd1d: 1e4, poolType: "uniswap-v3-5bp", source: "direct_api" });

describe("stagedPoolConfidence", () => { it.each(confidenceCases)("scores age %d hours as %d", (a, e) => { expect(stagedPoolConfidence(a)).toBe(e); }); });
describe("stagedPoolMaturityDays", () => { it.each(maturityCases)("bounds discovery offset %d to %d days", (o, e) => { expect(stagedPoolMaturityDays(NOW - o, NOW)).toBe(e); }); });

describe("mergeStagedPools", () => {
  beforeEach(() => { setClock(NOW); }); afterEach(() => { vi.restoreAllMocks(); });

  it("preserves paired CG/GT projections and merge events for volume %s", async () => {
    const now = 1.8e9; setClock(now); const log = vi.spyOn(cronLogger, "logCronEvent").mockImplementation(async (_db, e) => ({ ...e, event: "cron_event", severity: e.severity ?? "info", recordedAt: now }));
    for (const volume of [null, 0] as const) {
      log.mockClear(); const outputs = [];
      for (const source of ["cg_onchain", "gecko_terminal"] as const) {
        const { usdtPrices, usdt } = await runMerge([staged({ source, price_usd: null, volume_24h: volume, balance_ratio: 0, fee_tier: 5.5, refreshed_at: now }), staged({ source: "dexscreener", price_usd: 0.998, tvl_usd: 8e4, volume_24h: null, refreshed_at: now - 3600 })], { now }); const pool = usdt!.pools[0];
        expect(pool).toMatchObject({ source, price: 0.998, priceObservedAt: now - 3600, priceSource: "dexscreener", priceEvidenceTvlUsd: 8e4, volumeReading: { volume24hUsd: volume, observedAtSec: volume == null ? null : now }, extra: { balanceRatio: 0, measurement: { tvlMeasured: true, volumeMeasured: volume != null, balanceMeasured: true, maturityMeasured: false, priceMeasured: true, synthetic: false, decayed: false } } });
        expect([pool.extra?.feeTier, pool.reserveVerified, usdtPrices]).toEqual([
          source === "cg_onchain" ? 6 : undefined,
          undefined,
          [expect.objectContaining({ price: 0.998, observedAt: now - 3600, sourceFamily: "dexscreener" })],
        ]);
        outputs.push({ ...pool, source: undefined, reserveVerified: undefined, extra: { ...pool.extra, feeTier: undefined } });
      }
      expect(outputs[0]).toEqual(outputs[1]);
      expect(log.mock.calls.map(([, e]) => e)).toEqual([
        { job: "sync-dex-liquidity", eventType: "cg-pools-merged", severity: "info", message: "Merged CoinGecko pools into liquidity metrics.", metadata: { merged: 1, stablecoins: 1, withBalance: 1 } },
        { job: "sync-dex-liquidity", eventType: "gt-pools-merged", severity: "info", message: "Merged GeckoTerminal-compatible pools into liquidity metrics.", metadata: { merged: 1, stablecoins: 1 } },
      ]);
    }
  });

  it.each(["cg_onchain", "gecko_terminal"] as const)("keeps a September %s zero unavailable at current publication", async (source) => {
    const now = 1_800_000_000; setClock(now); const { usdt } = await runMerge([staged({ source: "direct_api", volume_24h: null, refreshed_at: now }), staged({ source, volume_24h: 0, refreshed_at: 1_790_580_553 })], { now });
    applyPoolVolumeEligibility(usdt!.pools, { asOfSec: now, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC }); expect(usdt!.pools[0]).toMatchObject({ volumeUsd1d: null, volumeObservation: { status: "stale", observedAtSec: 1_790_580_553 }, extra: { measurement: { volumeMeasured: false } } });
  });

  it("carries cross-source price provenance through the merged pool", async () => {
    const { result, usdtPrices, usdt } = await runMerge([staged({ source: "direct_api", tvl_usd: 2e5, price_usd: null }), staged({ source: "cg_onchain", price_usd: 0.998, refreshed_at: NOW - 6 * 3600 })]); expect(result).toMatchObject({ mergedCount: 1, skippedCount: 0 });
    expect(usdt?.pools[0]).toMatchObject({ source: "direct_api", tvlUsd: 2e5, price: 0.998, priceSource: "cg_onchain", priceObservedAt: NOW - 6 * 3600, priceEvidenceTvlUsd: 1e5 }); expect(usdtPrices?.[0]).toMatchObject({ sourceFamily: "cg_onchain", observedAt: NOW - 6 * 3600 });
  });

  it("drops an implausible cross-source price without discarding the trusted value row", async () => {
    const { result, metrics } = await runMerge([staged({ stablecoin_id: USDC_ID, source: "direct_api", tvl_usd: 2e5, price_usd: null }), staged({ stablecoin_id: USDC_ID, source: "cg_onchain", price_usd: 0.005 })]); expect(result).toMatchObject({ mergedCount: 1, skippedCount: 0, skipDimensions: [] }); const pool = metrics.get(USDC_ID)?.pools[0]; expect(pool).toMatchObject({ source: "direct_api", tvlUsd: 2e5 });
    expect(pool?.price).toBeUndefined(); expect(pool?.extra?.measurement?.priceMeasured).toBe(false);
  });

  const correctedPool = "9j7M8s9d5M5x6o8N9vQm3P4r5T6u7V8w9X1y2Z3a4Bc"; const correctedBase = "EPjFWdd5AufqSSqeM2qA5N8Y7W5a4d8nQv1F6P5a6X1"; const correctedQuote = "Es9vMFrzaCERmJfrF4H2FY6q2JvE4YJzS83p2wM8wus";
  function raydium(poolId: string, overrides: Partial<StagedPoolRow> = {}) { return staged({ pool_id: `solana:${poolId}`, stablecoin_id: USDC_ID, chain: "solana", protocol: "raydium", dex_id: "raydium", balance_ratio: 1, quote_symbol: "USDT", base_token: correctedBase, quote_token: correctedQuote, ...overrides }); }

  it("retains case-distinct Solana staged pools as separate identities", async () => {
    const lowerPool = "9j7m8s9d5M5x6o8N9vQm3P4r5T6u7V8w9X1y2Z3a4Bc", { result, metrics } = await runMerge([raydium(correctedPool), raydium(lowerPool)]); expect(result).toMatchObject({ mergedCount: 2, skippedCount: 0 }); expect(metrics.get(USDC_ID)?.pools.map((p) => p.poolId)).toEqual([`solana:${correctedPool}`, `solana:${lowerPool}`]);
  });

  it("supersedes an older legacy-lowercase Solana row with its corrected identity", async () => {
    const { result, metrics } = await runMerge([raydium(correctedPool.toLowerCase(), { base_token: correctedBase.toLowerCase(), quote_token: correctedQuote.toLowerCase(), refreshed_at: NOW - 60 }), raydium(correctedPool, { refreshed_at: NOW }), raydium(correctedPool, { refreshed_at: NOW, source: "direct_api" })]); expect(result).toMatchObject({ mergedCount: 1, skippedCount: 1 });
    expect(result.skipDimensions).toContainEqual(expect.objectContaining({ reason: "legacy_lowercase_identity_superseded", count: 1 })); expect(metrics.get(USDC_ID)?.pools.map((p) => p.poolId)).toEqual([`solana:${correctedPool}`]);
  });

  it("streams a production-sized fixture in row order and releases each consumed D1 row", async () => {
    const n = 4_357, pa = (i: number) => address(i + 1), rows = Array.from({ length: n }, (_, i) => staged({ pool_id: `ethereum:${pa(i)}`, tvl_usd: 1e5 + i, fee_tier: null, price_usd: null })); let next = 0, inOrder = true;
    const tracked = new Proxy<Array<(typeof rows)[number] | undefined>>(rows, { set(t, p, v, r) { if (v === undefined && typeof p === "string" && /^\d+$/.test(p)) { inOrder &&= Number(p) === next; next++; } return Reflect.set(t, p, v, r); } }); const { result, known, usdt } = await runMerge(tracked);
    expect(result).toMatchObject({ mergedCount: n, skippedCount: 0 }); expect([usdt!.pools.length, usdt!.pools.every((p, i) => p.poolId === `ethereum:${pa(i)}`), known.exactKeys.size, next, inOrder, rows.length]).toEqual([n, true, n, n, true, 0]);
  });

  const { THREE_POOL, DAI, USDC, USDT } = CURVE_THREE_POOL; const pairView = (quote_token: string, tvl_usd: number, extra: Partial<StagedPoolRow> = {}) => staged({ pool_id: `ethereum:${THREE_POOL}-${DAI}-${quote_token}`, stablecoin_id: "dai-makerdao", source: "dexscreener", protocol: "curve", dex_id: "curve", pool_type: "ds-amm", fee_tier: null, base_token: DAI, quote_token, tvl_usd, ...extra });
  const other = (pool_id: string, dex_id: string) => pairView(USDC, 1e5, { pool_id: `ethereum:${pool_id}`, protocol: dex_id, dex_id }); const EKUBO = "0x00000000000014aa86c5d3c41765bb24e11bd701";
  it.each<[string, StagedPoolRow[], string[], [string, number][]]>([
    ["drops pair rows of a live pool", [pairView(USDC, 46_326_396.35), pairView(USDT, 137_392_207.97)], [`ethereum:${THREE_POOL}`], []],
    ["prefers the whole-pool row", [pairView(USDT, 137_392_207.97), pairView(USDC, 161_708_819.69, { pool_id: `ethereum:${THREE_POOL}`, source: "cg_onchain", refreshed_at: NOW - 3600 })], [], [[`ethereum:${THREE_POOL}`, 161_708_819.69]]],
    ["keeps the largest pair as a lower bound", [pairView(USDC, 46_326_396.35), pairView(USDT, 137_392_207.97)], [], [[`ethereum:${THREE_POOL}`, 137_392_207.97]]],
    ["reads Ref Finance views as one pool", REF_FINANCE_VIEW_CAPTURES.map((row) => staged({ ...row, source: "cg_onchain" })), [], [["near:refv1-1910", 1_301_281.13]]],
    ["never folds a suffix that is not the row's own token", [pairView(USDC, 1e5, { quote_token: USDT })], [], [[`ethereum:${THREE_POOL}-${DAI}-${USDC}`, 1e5]]],
    ["keeps Carbon and Ekubo ids apart", ["1", "2"].flatMap((n) => [other(`0x6619871118d144c1c28ec3b23036fc1f0829ed3a-${n}`, "carbon-defi-celo"), other(`${EKUBO}-0x${n.repeat(64)}`, "ekubo")]), [], ["1", "2"].flatMap((n) => [[`ethereum:${EKUBO}-0x${n.repeat(64)}`, 1e5], [`ethereum:0x6619871118d144c1c28ec3b23036fc1f0829ed3a-${n}`, 1e5]] as [string, number][])],
  ])("%s", async (_name, rows, live, expected) => {
    const { metrics } = await runMerge(rows, { known: makeKnownPoolIndex(live, "dai-makerdao") }); const kept = (metrics.get("dai-makerdao")?.pools ?? []).map((pool) => [pool.poolId, pool.tvlUsd]); expect(kept.sort()).toEqual([...expected].sort());
  });

  it("skips staged pools with impossible TVL values", async () => {
    const { result } = await runMerge([staged({ pool_id: `ethereum:${NEW_ADDR}`, source: "cg_onchain", symbol: "USDT/WETH", tvl_usd: STAGED_POOL_MAX_TVL_USD + 1, pool_type: "cg-cl-30bp", fee_tier: 30, is_stable: null, quote_symbol: "WETH" })]);
    expect(result).toMatchObject({ skippedCount: 1, mergedCount: 0, skipDimensions: [{ reason: "invalid_tvl", protocol: "uniswap-v3", chain: "ethereum", count: 1, threshold: STAGED_POOL_MAX_TVL_USD }] });
  });

  it("skips staged pools with implausible tracked token prices", async () => {
    const { result } = await runMerge([staged({
      pool_id: `ethereum:${NEW_ADDR}`, stablecoin_id: "xaut-tether", source: "cg_onchain", protocol: "carbon-defi-ethereum", dex_id: "carbon-defi-ethereum", symbol: "XAUt / sUSDS",
      tvl_usd: 2_020_820_673, volume_24h: 1_035_914_339, quality_multiplier: 0.8, pool_type: "cg-amm", is_stable: null,
      base_token: "0x68749665ff8d2d112fa859aa293f07a622782f38", quote_token: "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd", quote_symbol: null, price_usd: 76259889535.2567,
    })]);
    expect(result).toMatchObject({ skippedCount: 1, mergedCount: 0, skipDimensions: [{ reason: "invalid_price", protocol: "carbon-defi-ethereum", chain: "ethereum", count: 1 }] }); expect(result.priceObservations.size).toBe(0);
  });

  it("does not let stale zero-confidence rows make fresh duplicate fingerprints ambiguous", async () => {
    const base = { protocol: "pancakeswap", dex_id: "pancakeswap-v3", quality_multiplier: 0.5, fee_tier: null, discovered_at: NOW - 1e5 }; const { result, metrics } = await runMerge([staged({ ...base, pool_id: `ethereum:${NEW_ADDR}` }), staged({ ...base, pool_id: `ethereum:${hex("999")}`, refreshed_at: NOW - STAGED_POOL_CONFIDENCE_HORIZON_HOURS * 3600 - 30 })], { known: knownPancakePair() });
    expect(result).toMatchObject({ skippedCount: 2, skippedByUniqueDerivedIdentityCount: 1, mergedCount: 0 }); expect(metrics.size).toBe(0);
    expect(result.skipDimensions).toEqual(expect.arrayContaining([{ reason: "duplicate_unique_derived_identity", protocol: "pancakeswap", chain: "ethereum", count: 1, conflict: "derived_unique" }, { reason: "stale_confidence_zero", protocol: "pancakeswap", chain: "ethereum", count: 1, threshold: STAGED_POOL_CONFIDENCE_HORIZON_HOURS }]));
  });

  const boldPair = { pool_id: "ethereum:0x5d0ed52610c76d7bf729130ce7ddc0488b2f4bd0a0db1f12adbe6a32deaff893", stablecoin_id: "bold-liquity", protocol: "uniswap-v4", dex_id: "uniswap-v4-ethereum", fee_tier: null, is_stable: null };
  const boldPool = (o: Partial<StagedPoolRow> = {}) => staged({ ...boldPair, source: "cg_onchain", symbol: "BOLD / USDC 0.05%", tvl_usd: 27e5, volume_24h: 26e4, quality_multiplier: 0.3, pool_type: "cg-concentrated", balance_ratio: 1, price_usd: 1.001, discovered_at: NOW - 3600, ...o });

  it("counts a multi-source view once when matching an identity-poor pool", async () => {
    const { result, metrics } = await runMerge([boldPool(), staged({ ...boldPair, source: "gecko_terminal" })], { known: makeUv4Known() }); expect(result).toMatchObject({ skippedCount: 1, skippedByOptionalWildcardIdentityCount: 1, mergedCount: 0, skipDimensions: [{ reason: "duplicate_optional_wildcard_identity", protocol: "uniswap-v4", chain: "ethereum", count: 1, conflict: "derived_optional_wildcard" }] });
    expect([metrics.size, result.priceObservations.get("bold-liquity")?.length]).toEqual([0, 1]);
  });

  it("keeps staged exact-pool-id same-pair pools when the incoming wildcard bucket is ambiguous", async () => {
    const { result, metrics } = await runMerge([boldPool(), boldPool({ pool_id: "ethereum:0x395f91b34aa34a477ce3bc6505639a821b286a62b1a164fc1887fa3a5ef713a5", symbol: "BOLD / USDC 0.01%", tvl_usd: 4e5, volume_24h: 2e4, price_usd: 1.0005 })], { known: makeUv4Known() }); expect([result.skippedByOptionalWildcardIdentityCount, result.mergedCount, metrics.get("bold-liquity")?.pools.length]).toEqual([0, 2, 2]);
  });

  it.each([
    ["0.01%", true, "eurc-circle", [["0.01%", 1], ["0.05%", null]], [SECOND_ADDR]],
    ["0.01%", true, "eurc-circle", [["0.01%", null], ["0.05%", null]], [SECOND_ADDR]],
    ["0.02%", true, "eurc-circle", [["0.05%", 5]], [EXACT_ADDR]],
    ["0.02%", false, "eurc-circle", [["0.05%", 5, 0]], [EXACT_ADDR]],
    ["0.01%", false, "eurc-circle", [["0.01%", 1, 0], ["0.01%", 1, 1]], [EXACT_ADDR, SECOND_ADDR]],
    ["0.05%", false, "eurc-circle", [["", 5, 0]], [EXACT_ADDR]],
    ["0.05%", false, "eurc-circle", [["", 5, null]], [EXACT_ADDR]],
    ["0.01%", false, USDT_ID, [["0.01%", 1, 0]], [EXACT_ADDR]],
  ] as const)("dedupes staged v3 pools against an exact fee tier %s only (stable %s, coin %s, %j)", async (poolMeta, stablecoin, primaryCoin, tiers, retained) => {
    // G1: EURC 0x6d07 (EUROC/EURCV 0.01%) was retained from both DL and CoinGecko onchain.
    const dl = { pool: "037ed84a-815a-478f-a4c8-e54f375372ea", chain: "Ethereum", project: "uniswap-v3", symbol: "EUROC-EURCV", poolMeta, tvlUsd: 5_424_633, volumeUsd1d: 0, volumeUsd7d: 0, underlyingTokens: [BASE_TOKEN, QUOTE_TOKEN], stablecoin, apyBase: null, apyReward: null, apy: 0, sigma: 0, exposure: "multi", count: 1 };
    const feeTiers: ConcentratedFeeTierIndex = createConcentratedFeeTierIndex(); registerConcentratedFeeTier(feeTiers, primaryCoin, dl);
    const known = createKnownPoolIdentityIndex();
    registerKnownPoolIdentity(known, buildPoolIdentity({ protocol: "uniswap-v3", chain: "ethereum",
      poolAddressOrId: dl.pool, tokenAddresses: dl.underlyingTokens, poolType: "uniswap-v3-5bp", isStable: stablecoin }));
    const { metrics } = await runMerge(tiers.map(([fee, feeTier, isStable], index) => staged({
      stablecoin_id: "eurc-circle", source: "cg_onchain", protocol: "uniswap-v3", dex_id: "uniswap_v3", is_stable: isStable ?? null,
      base_token: BASE_TOKEN, quote_token: QUOTE_TOKEN, discovered_at: NOW - 3600, pool_id: `ethereum:${[EXACT_ADDR, SECOND_ADDR][index]}`,
      symbol: fee ? `EUROC / EURCV ${fee}` : "EUROC / EURCV", tvl_usd: 1_000_000, pool_type: feeTier ? `cg-cl-${feeTier}bp` : "cg-concentrated", fee_tier: feeTier,
    })), { known, tiers: feeTiers });

    expect(metrics.get("eurc-circle")?.pools.map((pool) => pool.poolId).sort()).toEqual(retained.map((address) => `ethereum:${address}`));
  });

  it("surfaces a missing mandatory staging table", async () => { await expect(runMerge(async () => { throw new Error("no such table: dex_pool_registry"); })).rejects.toThrow("no such table: dex_pool_registry"); });

  const mergePancakeV3 = async (o: Partial<StagedPoolRow>) => {
    const { result, usdt, usdtPrices } = await runMerge([staged({ protocol: "pancakeswap-v3", base_token: "0xbase", quote_token: "0xquote", discovered_at: NOW - 86400 * 10, dex_id: undefined as unknown as string, quality_multiplier: null, pool_type: undefined as unknown as string, ...o })]); return { result, usdtPrices, metric: scorePoolGraph(usdt!) };
  };

  it("merges GT-style staged pools with confidence decay and GT dex quality", async () => {
    const decay = stagedPoolConfidence(150), { result, metric, usdtPrices } = await mergePancakeV3({ pool_id: "bsc:0xpool1", chain: "bsc", fee_tier: null, refreshed_at: NOW - 3600 * 150 }); expect(result).toMatchObject(noIdentitySkips(1)); expect([usdtPrices, metric.topPools.length]).toEqual([undefined, 1]); expect(metric.totalTvlUsd).toBeCloseTo(1e5 * decay, 6);
    expect(metric.protocolTvl.pancakeswap).toBeCloseTo(1e5 * decay, 6); expect(metric).toMatchObject({ poolCount: 1, qualityAdjustedTvl: Math.round(1e5 * decay * 0.5) }); expect(metric.topPools[0]).toMatchObject({ source: "gecko_terminal", poolId: "bsc:0xpool1", volumeReading: { volume24hUsd: 5e4, observedAtSec: NOW - 3600 * 150 } });
  });

  it("re-reads the multiplier of remembered rows stored without a fee and values the counterparty by address", async () => {
    const { usd1, uusd, ousd } = REGISTRY_FEE_CAPTURES, row = (o: Partial<StagedPoolRow>) => staged({ source: "cg_onchain", fee_tier: null, is_stable: null, ...o });
    const { metrics } = await runMerge([row({ ...usd1, pool_type: "cg-concentrated" }), row({ ...usd1, stablecoin_id: "usd1-world-liberty-financial", source: "gecko_terminal", symbol: "USD1/USDT", fee_tier: 1 }), row(uusd), row(ousd)], { tracked: new Map([[`base:${ousd.base_token}`, "ousd-open-standard"], [`base:${ousd.quote_token}`, USDC_ID]]) });
    const read = (id: string) => metrics.get(id)?.pools.map(({ poolType, extra }) => [poolType, extra?.feeTier, extra?.qualityAdjustedTvl, extra?.pairQuality]);
    expect([read(USDT_ID), read("usd1-world-liberty-financial"), read("uusd-anything-labs"), read(USDC_ID)]).toEqual([[["cg-cl-1bp", 1, 5_755_802, 1]], [["gt-concentrated", undefined, 5_755_802, 1]], [["cg-amm", undefined, 2_390_499, 0.3]], [["cg-cl-1bp", 1, 6_560_684, 1]]]);
  });

  it.each([false, true])("vetoes validated DexScreener Curve pair aliases before value, price or volume (replay=%s)", async (replay) => {
    const poolId = `ethereum:${EXACT_ADDR}`;
    const row = staged({ pool_id: `${poolId}-${BASE_TOKEN}-${QUOTE_TOKEN}`, source: "dexscreener",
      protocol: "curve", dex_id: "curve", base_token: QUOTE_TOKEN, quote_token: BASE_TOKEN, tvl_usd: 200_000,
      volume_24h: 20_000, price_usd: 1 });
    const options = { belowFloorKeys: new Map([[poolId, 600]]), admit: replay ? () => true : undefined };
    const { result, metrics } = await runMerge([row], { options });
    expect(result).toMatchObject({ mergedCount: 0, skippedCount: 1, skipDimensions: [{ reason: "below_reserve_floor" }] });
    expect(metrics.size).toBe(0);
    expect(result.priceObservations.size).toBe(0);
    const live = { ...makePoolEntry(poolId), volumeUsd1d: null, volumeReading: volumeReading(null, null) };
    await runMerge([row], { options, metrics: new Map([[USDT_ID, { stablecoinId: USDT_ID, symbol: "USDT", pools: [live] }]]) });
    expect(live.volumeReading.volume24hUsd).toBeNull();
    expect((await runMerge([{ ...row, quote_token: NEW_ADDR }], { options })).result.mergedCount).toBe(1);
    // Live reserves in [$1k, $10k) still veto >=$10k claims, while preserving honest <$10k fallback rows.
    const smallFallback = staged({ pool_id: poolId, source: "cg_onchain", protocol: "curve", dex_id: "curve", tvl_usd: 6_150, volume_24h: 900, price_usd: 1 });
    const midFloor = { belowFloorKeys: new Map([[poolId, 6_150]]), admit: replay ? () => true : undefined };
    expect((await runMerge([row], { options: midFloor })).result.mergedCount).toBe(0);
    expect((await runMerge([smallFallback], { options: midFloor })).result.mergedCount).toBe(1);
    expect((await runMerge([smallFallback], { options })).result.mergedCount).toBe(0);
  });

  it("stops counting every older row of a pool once CoinGecko reads it below the floor", async () => {
    const drained = `robinhood:${EXACT_ADDR}`, refilled = `robinhood:${NEW_ADDR}`, old = NOW - 48 * 3600; const row = (pool_id: string, source: StagedPoolRow["source"], tvl_usd: number, refreshed_at: number, stablecoin_id = USDC_ID) => staged({ pool_id, chain: "robinhood", source, tvl_usd, refreshed_at, stablecoin_id, price_usd: null });
    const prior = [USDC_ID, USDT_ID].map((id) => row(drained, "direct_api", 5e6, NOW - 1, id)); const kept = await runMerge([...prior, { ...row(drained, "cg_onchain", 123, NOW), raw_json: null }]);
    expect([...kept.metrics.values()].map((m) => m.pools[0]?.tvlUsd)).toEqual([5e6, 5e6]); const { result, metrics } = await runMerge([row(drained, "cg_onchain", 0, NOW), row(drained, "direct_api", 4e7, old), row(drained, "direct_api", 4e7, old, USDT_ID), row(`${drained}-${BASE_TOKEN}-${QUOTE_TOKEN}`, "dexscreener", 3e7, old), row(refilled, "cg_onchain", 32.5, old), row(refilled, "direct_api", 2e6, NOW)]);
    expect([[...metrics].map(([id, { pools }]) => [id, pools.map((p) => p.tvlUsd)]), result.skipDimensions.map(({ reason, count }) => [reason, count])]).toEqual([[[USDC_ID, [2e6]]], [["below_reserve_floor", 5]]]);
  });

  it("keeps decayed TVL but withholds price evidence past the price window", async () => {
    const mergeAtAge = async (h: number) => { const { result, metrics } = await runMerge([staged({ refreshed_at: NOW - h * 3600 })]); return { result, metric: scorePoolGraph(metrics.get(USDT_ID)!) }; }; const fresh = await mergeAtAge(STAGED_POOL_PRICE_MAX_AGE_HOURS - 1), aged = await mergeAtAge(STAGED_POOL_PRICE_MAX_AGE_HOURS + 1);
    expect([fresh.metric.totalTvlUsd, fresh.result.priceObservations.get(USDT_ID)?.length]).toEqual([1e5, 1]); expect(fresh.metric.topPools[0]?.extra?.measurement).toMatchObject({ priceMeasured: true });
    expect(aged.metric.totalTvlUsd).toBeCloseTo(1e5 * stagedPoolConfidence(STAGED_POOL_PRICE_MAX_AGE_HOURS + 1), 6); expect([aged.metric.topPools[0]?.price ?? 0, aged.result.priceObservations.get(USDT_ID)]).toEqual([0, undefined]); expect(aged.metric.topPools[0]?.extra?.measurement).toMatchObject({ priceMeasured: false, decayed: true });
  });

  it("rejects generic review markers, stale proof values, and direct rows without proof", async () => {
    const rows = [
      { source: "cg_onchain" as const, raw_json: JSON.stringify({ identityReviewVersion: "cg-pool-v1" }) },
      { source: "direct_api" as const, raw_json: null },
      { source: "direct_api" as const, raw_json: JSON.stringify({ reserveVerified: true, reserveVerifiedTvlUsd: 1e6 }) },
      { source: "gecko_terminal" as const, raw_json: JSON.stringify({ reserveVerified: true, reserveVerifiedTvlUsd: 25e6 }) },
    ].map((entry, i) => staged({ ...entry, pool_id: `ethereum:${address(i + 1)}`, tvl_usd: 25e6, volume_24h: 500 }));
    expect((await runMerge(rows)).result.mergedCount).toBe(0);
  });

  it("judges the two-tier large-pool volume floor on observed TVL, so no aging row decays past it", async () => {
    const row = (n: number, tvl_usd: number, volume_24h: number | null, ageHours: number, extra: Partial<StagedPoolRow> = {}) =>
      staged({ pool_id: `ethereum:${address(n)}`, source: "dexscreener", tvl_usd, volume_24h, refreshed_at: NOW - ageHours * 3600, ...extra });
    const cgReviewed = (tvl: number) => ({ source: "cg_onchain" as const, raw_json: JSON.stringify({
      identityReviewVersion: "cg-pool-v1", reserveVerified: true, reserveVerifiedTvlUsd: tvl,
    }) });
    // Unverified dexscreener rows face the $10M / $10K tier (and $50M / $50K global floor),
    // while reserve-verified cg-pool-v1 rows remain on the $50M / $50K global floor.
    const { result, usdt } = await runMerge([
      row(1, 2e9, 0.02, 330),
      row(2, 2e9, null, 330),
      row(3, 2e9, 6e4, 330),
      row(4, 117e6, 0.07, 71),
      row(5, 117e6, 5e4, 71),
      row(6, 5e7, null, 330, cgReviewed(5e7)), // reserve-verified at exact $50M global boundary passes
      row(7, 90.4e6, 120, 2, { chain: "ton", pool_id: "ton:EQPhantomDedustPepeUsdt", protocol: "dedust", dex_id: "dedust" }), // unverified $90.4M DeDust phantom rejected
      row(8, 25e6, 500, 2, cgReviewed(25e6)), // legitimate quiet reserve-verified pool passes with 0 false positives
      row(9, 25e6, 500, 2), // unverified $25M pool with $500 volume rejected by $10M/$10K tier
      row(10, 9.9e6, null, 330), // sub-$10M unverified passes
    ]);
    expect(usdt!.pools.map((p) => p.poolId).sort()).toEqual([
      `ethereum:${address(5)}`,
      `ethereum:${address(6)}`,
      `ethereum:${address(8)}`,
      `ethereum:${address(10)}`,
    ].sort());
    expect(result).toMatchObject({
      mergedCount: 4,
      skippedCount: 6,
      skipDimensions: expect.arrayContaining([
        { reason: "large_pool_low_volume", protocol: "uniswap-v3", chain: "ethereum", count: 5 },
        { reason: "large_pool_low_volume", protocol: "dedust", chain: "ton", count: 1 },
      ]),
    });
    // Reserve-verified staged rows carry `reserveVerified: true` so downstream filterRetainedPools keeps them too.
    expect(usdt!.pools.find((p) => p.poolId === `ethereum:${address(8)}`)?.reserveVerified).toBe(true);
    expect(filterRetainedPools(usdt!.pools).map((p) => p.poolId).sort()).toEqual([
      `ethereum:${address(5)}`,
      `ethereum:${address(6)}`,
      `ethereum:${address(8)}`,
      `ethereum:${address(10)}`,
    ].sort());
  });

  it("stages no price from a fresh pool the large-pool volume floor rejects", async () => {
    const row = (n: number, tvl_usd: number, volume_24h: number | null, extra: Partial<StagedPoolRow> = {}) =>
      staged({ pool_id: `ethereum:${address(n)}`, source: "dexscreener", tvl_usd, volume_24h, price_usd: 1, refreshed_at: NOW - 3600, ...extra });
    const { result, usdt, usdtPrices } = await runMerge([
      row(1, 2e9, 0.02),
      row(2, 117e6, null),
      row(3, 117e6, 5e4),
      row(4, 25e6, 10_000),
      row(5, 25e6, 9_999),
    ]);
    const kept = [3, 4].map((n) => `ethereum:${address(n)}`);
    expect([usdt!.pools.map((p) => p.poolId), usdtPrices?.map((o) => o.poolKey)]).toEqual([kept, kept]);
    expect(result.skipDimensions).toEqual([expect.objectContaining({ reason: "large_pool_low_volume", count: 3 })]);
  });

  it("allows positive daily volume backfill from GT/CG onto native DeDust direct_api pools with null 24h volume", async () => {
    const dedustPoolId = "ton:EQA-X_yo3fzzbDbJ_0bzFWKqtRuZFIRa1sJsveZJ1YpViO3r";
    const metric = initSourcePoolGraph(USDT_ID, "USDT");
    const liveDedust = makePool({
      poolId: dedustPoolId,
      project: "dedust",
      chain: "ton",
      tvlUsd: 3_500_000,
      volumeUsd1d: null,
      volumeUsd7d: null,
      volumeReading: { volume24hUsd: null, volume7dUsd: 2_500_000, observedAtSec: NOW, volume7dObservedAtSec: NOW - 60 },
      poolType: "dedust-stable",
      source: "direct_api",
    });
    metric.pools.push(liveDedust);
    const counters = initLiquidityFallbackCounters();
    await runMerge(
      [
        staged({
          pool_id: dedustPoolId,
          stablecoin_id: USDT_ID,
          source: "gecko_terminal",
          chain: "ton",
          protocol: "dedust",
          dex_id: "dedust",
          symbol: "USDT / TON",
          tvl_usd: 3_400_000,
          volume_24h: 420_000,
          refreshed_at: NOW - 3600,
        }),
      ],
      { metrics: new Map([[USDT_ID, metric]]), known: createKnownPoolIdentityIndex(), now: NOW, counters },
    );
    expect(counters.stagedLiveVolumeBackfill).toBe(1);
    expect(liveDedust.volumeReading).toEqual({
      volume24hUsd: 420_000,
      volume24hSource: "gecko_terminal",
      volume7dUsd: 2_500_000,
      observedAtSec: NOW - 3600,
      volume7dObservedAtSec: NOW - 60,
    });
  });

  it.each([[0, 1, []], [1, 0, [{ reason: "large_pool_low_volume", protocol: "uniswap-v3", chain: "ethereum", count: 1 }]]])(
    "admits a large pool's volume reading at exactly 72 hours, not later (+%d s)", async (extraSec, mergedCount, skipDimensions) => {
      const { result } = await runMerge([staged({ source: "dexscreener", tvl_usd: 117e6, volume_24h: 5e4, refreshed_at: NOW - 72 * 3600 - extraSec })]);
      expect(result).toMatchObject({ mergedCount, skipDimensions });
    });

  it("retains Horizon as the source family for a priced Stellar pool", async () => {
    const id = "328306d8d623aa358415f29fca051afbbe8f0c591c28bbcb78e80907deffb2a7"; const eurcIssuer = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2"; const usdcIssuer = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const { result, metrics } = await runMerge([staged({ pool_id: `stellar:${id}`, stablecoin_id: "eurc-circle", source: "horizon", chain: "stellar", protocol: "stellar-sdex", dex_id: "stellar-sdex", symbol: "EURC / USDC", tvl_usd: 220, volume_24h: null, quality_multiplier: null, pool_type: "stellar-constant-product", fee_tier: 30, is_stable: null, base_token: `EURC-${eurcIssuer}`, quote_token: `USDC-${usdcIssuer}`, price_usd: 1.1, raw_json: JSON.stringify({ valuation: { kind: "market", observedAtSec: NOW - 90 } }), discovered_at: NOW })]);
    const ps = metrics.get("eurc-circle")?.pools; expect([result.mergedCount, ps?.length]).toEqual([1, 1]); expect(ps?.[0]).toMatchObject({ poolId: `stellar:${id}`, source: "horizon", tvlUsd: 220, priceObservedAt: NOW - 90 });
  });

  const tzRev = JSON.stringify({ identityReviewVersion: TEZOS_POOL_IDENTITY_REVIEW_VERSION });
  it.each([["aquarius", "stellar"], ["tezos", "tezos"], ["icon-balanced", "icon"], ["kava-swap", "kava"]] as const)("preserves %s as its explicit source family", async (source, chain) => {
    const { result, usdt } = await runMerge([staged({ pool_id: `${chain}:${source}-pool`, source, chain, protocol: source, dex_id: source, symbol: `${source}/USD`, raw_json: source === "tezos" ? tzRev : null, price_usd: null })]); expect([result.mergedCount, usdt?.pools[0]?.source]).toEqual([1, source]);
  });

  it.each([null, "{}", "{", JSON.stringify({ reserves: [{ identityReviewVersion: TEZOS_POOL_IDENTITY_REVIEW_VERSION }] })])("rejects legacy or unreviewed Tezos staging: %s", async (raw_json) => {
    const { result, metrics } = await runMerge([staged({ source: "tezos", chain: "tezos", raw_json })]); expect([result.mergedCount, result.skippedCount, metrics.size]).toEqual([0, 1, 0]);
  });

  it("keeps reviewed Youves TVL without a ratio price for legacy $poolType rows", async () => {
    const addr = "KT1JeWiS8j1kic4PHx7aTnEr9p4xVtJNzk5b", cid = "uusd-youves";
    for (const [scope, pool_type, protocol] of [["tezos:", "tezos-stable-swap", "tezos-amm"], ["", "tezos-constant-product", "vortex"]] as const) {
      const { result, metrics } = await runMerge([staged({ pool_id: `${scope}${addr}`, stablecoin_id: cid, source: "tezos", chain: "tezos", protocol, dex_id: protocol, pool_type, symbol: "uUSD/wUSDC", base_token: "KT1XRPEPXbZK25r3Htzp2o1x7xdMMmfocKNW", quote_token: "KT18fp5rcTW7mbWDmzFwjLDUhs5MeJmagDSZ", price_usd: 0.99, raw_json: tzRev })]); const r = metrics.get(cid)?.pools[0];
      expect([result.mergedCount, r?.price, r?.priceObservedAt, result.priceObservations.has(cid)]).toEqual([1, undefined, undefined, false]); expect(r).toMatchObject({ poolId: `tezos:${addr}`, tvlUsd: 1e5, extra: { measurement: { tvlMeasured: true, priceMeasured: false } } });
    }
  });

  it.each([null, "{}", "{", JSON.stringify({ nested: directReview }), JSON.stringify(directReview)])("only replays reviewed Slipstream and Raydium writeback: %s", async (raw_json) => {
    const { result } = await runMerge([staged({ source: "direct_api", protocol: "aerodrome", pool_type: "aerodrome-slipstream-1bp", raw_json }), staged({ pool_id: `ethereum:${SECOND_ADDR}`, source: "direct_api", protocol: "raydium", pool_type: "raydium-clmm", raw_json })]); expect(result.mergedCount).toBe(raw_json === JSON.stringify(directReview) ? 2 : 0);
  });

  it("counts a large CoinGecko row without a value read for one day only", async () => {
    const row = (n: string, h: number, o: Partial<StagedPoolRow> = {}) => staged({ pool_id: `ethereum:${hex(n)}`, source: "cg_onchain", raw_json: null, refreshed_at: NOW - h * 3600, ...o }); const { usdt, result } = await runMerge([row("a1", 24), row("a2", 25), row("a3", 25, { tvl_usd: 99_999 }), row("a4", 25, { raw_json: JSON.stringify({ identityReviewVersion: "cg-pool-v1" }) })]);
    expect(usdt!.pools.map((p) => p.poolId)).toEqual(["a1", "a3", "a4"].map((n) => `ethereum:${hex(n)}`)); expect(result.skipDimensions).toEqual([expect.objectContaining({ reason: "unvalued_reserve", count: 1, threshold: 1e5 })]);
  });

  it("withholds other rows of an unreviewed direct pool and Tempo pairs that carry the whole exchange balance", async () => {
    const ugr = { pool_id: "solana:2uFEGLtjzyHoGXqVsZb4HmM7RZre2pSUdtzKPMfUYibX", stablecoin_id: USDC_ID, chain: "solana", protocol: "raydium", symbol: "UGR / USDC" }; const tempo = { source: "cg_onchain" as const, chain: "tempo", stablecoin_id: USDC_ID };
    const { result, metrics } = await runMerge([
      staged({ ...ugr, source: "direct_api", dex_id: "raydium", pool_type: "raydium-clmm", tvl_usd: 21_086.21 }),
      staged({ ...ugr, source: "cg_onchain", dex_id: "raydium-clmm", tvl_usd: 9_999_000_000 }),
      staged({ ...tempo, pool_id: `tempo:${hex("f1")}`, protocol: "tempo", dex_id: "tempo", tvl_usd: 4_811_326 }),
      staged({ ...tempo, pool_id: `tempo:${hex("f2")}`, protocol: "uniswap-v4", dex_id: "uniswap-v4-tempo", tvl_usd: 1_009_962 }),
    ]);
    expect([metrics.get(USDC_ID)?.pools.map((p) => p.tvlUsd), result.skipDimensions.map(({ reason, chain }) => [reason, chain])]).toEqual([[1_009_962], [["malformed_identity", "solana"], ["shared_exchange_balance", "tempo"], ["unreviewed_direct_value", "solana"]]]);
  });

  it("retains exact pool attribution for cross-asset fixtures", async () => {
    const evmAddr = hex("456"), solAddr = correctedPool; const fx = [{ id: "aznd-mu-digital", chain: "ethereum", addr: evmAddr }, { id: "isc-international-stable-currency", chain: "solana", addr: solAddr }] as const;
    const rows = fx.map(({ id, chain, addr }) => {
      const sol = chain === "solana";
      return staged({ pool_id: `${chain}:${addr}`, stablecoin_id: id, chain, protocol: sol ? "orca" : "uniswap-v3", dex_id: sol ? "orca" : "uniswap-v3", symbol: sol ? "FIXTURE/USDC" : "FIXTURE/USDT", tvl_usd: 18e4, volume_24h: 9e4, pool_type: sol ? "orca-whirlpool" : "gt-concentrated", fee_tier: sol ? 1 : 5, base_token: sol ? correctedBase : BASE_TOKEN, quote_token: sol ? correctedQuote : QUOTE_TOKEN, quote_symbol: sol ? "USDC" : "USDT", price_usd: null });
    });
    const seed = new Map([["fixture-evm-owner", { pools: [{ poolId: `ethereum:${evmAddr}`, chain: "Ethereum", project: "uniswap-v3" }] }], ["fixture-solana-owner", { pools: [{ poolId: `solana:${solAddr}`, chain: "Solana", project: "orca" }] }]]) as unknown as Map<string, SourcePoolGraph>;
    const { result, metrics, known } = await runMerge(rows, { metrics: seed, known: makeKnownPoolIndex([`ethereum:${evmAddr}`, `solana:${solAddr}`]) }); expect(result).toMatchObject({ mergedCount: 2, skippedByExactIdentityCount: 0 });
    for (const f of fx) expect(metrics.get(f.id)?.pools).toHaveLength(1);
    expect([known.exactStablecoinIdsByKey.get(`ethereum:${evmAddr}`), known.exactStablecoinIdsByKey.get(`solana:${solAddr}`)]).toEqual([new Set(["fixture-evm-owner", "aznd-mu-digital"]), new Set(["fixture-solana-owner", "isc-international-stable-currency"])]);
  });

  const mergeBaseDollar = (o: Partial<StagedPoolRow>) => runMerge([staged({ stablecoin_id: "bd-basedollar", source: "cg_onchain", chain: "base", protocol: "aerodrome", symbol: "BD/USDC", is_stable: null, price_usd: 1.0047, discovered_at: NOW - 60, base_token: "0x252d36f435582ecb01686448d21e8c9ea0b2ca65", quote_token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", ...o })], { auth: unconfirmed("aerodrome", "base") });

  it("applies Slipstream confirmation to Slipstream pools but not classic Aerodrome pools", async () => {
    const classic = "0xffdf1e3160b60c2e499fa25e51b5c192b9b15e3b"; const c = await mergeBaseDollar({ pool_id: `base:${classic}`, dex_id: "aerodrome-base", tvl_usd: 83_019.74, volume_24h: 27_452.2, quality_multiplier: 0.3, pool_type: "cg-amm", fee_tier: null });
    expect(c.result).toMatchObject({ mergedCount: 1, skippedByAuthoritativeProtocolCount: 0 }); expect(c.metrics.get("bd-basedollar")?.pools[0]).toMatchObject({ poolId: `base:${classic}`, project: "aerodrome" });
    const s = await mergeBaseDollar({ pool_id: "base:0x1111111111111111111111111111111111111111", dex_id: "aerodrome-slipstream", volume_24h: 3e4, quality_multiplier: 0.7, pool_type: "cg-cl-1bp", fee_tier: 1 }); expect(s.result).toMatchObject({ mergedCount: 0, skippedByAuthoritativeProtocolCount: 1 });
    expect(s.metrics.size).toBe(0); expect(s.result.skipDimensions).toContainEqual(missingConfirmation("aerodrome", "base"));
  });

  it("fails open for staged pools when authoritative confirmation is unavailable", async () => {
    const { result, usdt } = await runMerge([stagedBalancerPool(547_760, 20_190)]); expect([result.mergedCount, result.skippedByAuthoritativeProtocolCount, scorePoolGraph(usdt!).protocolTvl.balancer]).toEqual([1, 0, 547_760]);
  });

  const solanaAmm = () => ({ source: "cg_onchain" as const, chain: "solana", quality_multiplier: 0.3, pool_type: "cg-amm", fee_tier: null, is_stable: null });
  const orcaQcad = (addr: string, tvl_usd: number, volume_24h: number) => staged({...solanaAmm(), pool_id: `solana:${addr}`, stablecoin_id: "qcad-stablecorp", protocol: "orca", dex_id: "orca", symbol: "USDC / QCAD", tvl_usd, volume_24h, quote_symbol: "QCAD", price_usd: 0.72, base_token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", quote_token: "EeBX9JLdvsp4HnBbMgC1HnAjBkBQxgxtWxspcCLtT6ci" });

  it("retains staged pools that sit below the direct-API census TVL floor", async () => {
    const orcaPool = "EJ3FwL8D2PkAaHmj1vawbR7fiUhXomt7vJhAaTBW4dnH", raydiumPool = "6GGYCNjZ5jqNFRfjJqCRdYiiTZY47LfweYAA4RRsYb4A";
    const { result, metrics } = await runMerge([
      orcaQcad(orcaPool, 1_736.8361, 12),
      staged({ ...solanaAmm(), pool_id: `solana:${raydiumPool}`, stablecoin_id: "susd-solayer", protocol: "raydium", dex_id: "raydium-clmm", symbol: "sUSD / USDC", tvl_usd: 7_834.2681, volume_24h: 340, price_usd: 1.0002, base_token: "susdabGDNbhrnCa6ncrYo81u4s9GM8ecK2UwMyZiq4X", quote_token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }),
    ], { auth: unconfirmed(["orca", "raydium"], "solana") });
    expect([result.skippedByAuthoritativeProtocolCount, result.mergedCount, metrics.get("qcad-stablecorp")?.pools[0]?.poolId, metrics.get("susd-solayer")?.pools[0]?.poolId]).toEqual([0, 2, `solana:${orcaPool}`, `solana:${raydiumPool}`]);
  });

  it("exempts Orca pools with fresh positive cg_onchain volume from census veto and evicts zero/stale/absent ones", async () => {
    const a = "2D9mokxthTheNAU6hCWGRXdNmhNQoypHs1JcRCbwkgLL", b = "3qZa8bvh111111111111111111111111111111111111"; const c = "AxRXT1jt111111111111111111111111111111111111", d = "4xRXT1jt111111111111111111111111111111111111";
    const { result, metrics } = await runMerge([orcaQcad(a, 1e4, 0), orcaQcad(b, 39e3, 628), orcaQcad(c, 2e4, 500), staged({ ...orcaQcad(d, 2e4, 500), source: "direct_api", pool_type: "orca-whirlpool" })].map((r) => (r.pool_id === `solana:${c}` ? { ...r, refreshed_at: NOW - 25 * 3600 } : r)), { auth: unconfirmed("orca", "solana") });
    expect(result).toMatchObject({ mergedCount: 1, skippedByAuthoritativeProtocolCount: 3 }); expect(metrics.get("qcad-stablecorp")?.pools.map((p) => p.poolId)).toEqual([`solana:${b}`]);
  });

  it("applies PancakeSwap census only to direct_api v3 rows and keeps cg_onchain, v2, and Infinity/v4 pools", async () => {
    const row = (addr: string, overrides: Partial<StagedPoolRow>) => staged({ pool_id: `base:${addr}`, stablecoin_id: "u-united-stables", chain: "base", protocol: "pancakeswap", symbol: "U/USDC", tvl_usd: 15e4, volume_24h: 25e3, is_stable: null, ...overrides });
    const { result, metrics } = await runMerge([
      row("0x108752b2a22c731ede3edac2205c63ae553e221a", { source: "dexscreener", dex_id: "pancakeswap", pool_type: "ds-amm", base_token: "0xce24439f2d9c6a2289f741120fe202248b666666", quote_token: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c" }),
      row("0xd53ab34f00000000000000000000000000000001", { source: "direct_api", dex_id: "pancakeswap-v3", pool_type: "pancakeswap-v3-5bp" }),
      row("0xd53ab34f00000000000000000000000000000002", { source: "cg_onchain", dex_id: "pancakeswap-v3-base", pool_type: "cg-cl-5bp" }),
      row("0xd53ab34f00000000000000000000000000000003", { source: "direct_api", dex_id: "pancakeswap-infinity-base", pool_type: "pancakeswap-v4" }),
      ...(["direct_api", "cg_onchain"] as const).map((source, i) => row("0xd53ab34f00000000000000000000000000000004", { source, dex_id: "pancakeswap-v3-base", pool_type: i ? "cg-cl-5bp" : "pancakeswap-v3-5bp", refreshed_at: NOW - (1 - i) * 3600 })),
    ], { auth: unconfirmed("pancakeswap", "base") });
    expect(result).toMatchObject({ mergedCount: 4, skippedByAuthoritativeProtocolCount: 2 }); expect(metrics.get("u-united-stables")?.pools.find((p) => p.poolId.endsWith("4"))?.source).toBe("cg_onchain"); expect(metrics.get("u-united-stables")?.pools.map((p) => p.poolId)).not.toContain("base:0xd53ab34f00000000000000000000000000000001");
  });

  it("merges CG staged pools and preserves balance ratio and locked liquidity", async () => {
    const { result, metric, usdtPrices } = await mergePancakeV3({ pool_id: "ethereum:0xcgpool", source: "cg_onchain", balance_ratio: 0.8, locked_liq_pct: 90 }); expect(result).toMatchObject(noIdentitySkips(1));
    expect([usdtPrices?.length, metric.topPools.length]).toEqual([1, 1]); expect(metric).toMatchObject({ totalTvlUsd: 1e5, totalTvlForBalance: 1e5, balanceRatioWeightedSum: 8e4, totalTvlForLocked: 1e5, lockedLiqWeightedSum: 9e4 }); expect(metric.topPools[0]).toMatchObject({ source: "cg_onchain", volumeReading: { volume24hUsd: 5e4, observedAtSec: NOW }, extra: { balanceRatio: 0.8, feeTier: 5 } });
  });

  const mergeKnownUniswapPool = (overrides: Partial<StagedPoolRow>) => {
    const pool_id = `ethereum:${SECOND_ADDR}`; return runMerge([staged({ pool_id, source: "cg_onchain", dex_id: "uniswap_v3", discovered_at: NOW - 86400 * 10, ...overrides })], { known: makeKnownPoolIndex([pool_id], USDT_ID) });
  };

  it.each([
    ["address", { run: () => mergeKnownUniswapPool({ price_usd: 0.9998 }), skipped: { skippedByExactIdentityCount: 1 }, observation: { price: 0.9998, tvl: 1e5, chain: "ethereum" } }],
    ["fingerprint", { run: () => runMerge([staged({ pool_id: `ethereum:${NEW_ADDR}`, protocol: "pancakeswap", dex_id: "pancakeswap-v3", tvl_usd: 8e4, volume_24h: 4e4, quality_multiplier: 0.5, fee_tier: null, price_usd: 1.0001, raw_json: ORDERBOOK_RAW, discovered_at: NOW - 86400 * 5 })], { known: knownPancakePair() }), skipped: { skippedByUniqueDerivedIdentityCount: 1 }, observation: { price: 1.0001, tvl: 8e4 } }],
  ] as const)("extracts price observations from pools skipped by %s dedup", async (_d, { run, skipped, observation }) => {
    const { result, metrics, usdtPrices } = await run(); expect(result).toMatchObject({ skippedCount: 1, ...skipped, mergedCount: 0 }); expect([metrics.size, usdtPrices]).toEqual([0, [expect.objectContaining(observation)]]);
  });

  it("does NOT extract price observation from deduped pool with sub-threshold TVL", async () => {
    const { result, usdtPrices } = await mergeKnownUniswapPool({ tvl_usd: 3e4, volume_24h: 5e3 }); expect([result.skippedCount, usdtPrices]).toEqual([1, undefined]);
  });

  it.each([null, 5e5])("keeps ticker prices but no liquidity for stored TVL %s", async (tvl_usd) => {
    const { result, metrics, usdtPrices } = await runMerge([makeOrderbookRow({ tvl_usd })]); expect(result).toMatchObject({ mergedCount: 0, registryFamilyBySource: {} }); expect([metrics.has(USDT_ID), usdtPrices]).toEqual([false, [expect.objectContaining({ price: 1.0001, tvl: 0, observedVolumeUsd: 1e6, sourceFamily: "cg_tickers" })]]);
  });

  it("keeps legacy ticker price identity separate across stablecoins without scoring pools", async () => {
    const { result, metrics, usdtPrices } = await runMerge([makeOrderbookRow({ pool_id: "orderbook:binance", stablecoin_id: USDT_ID, symbol: "USDT/USD" }), makeOrderbookRow({ pool_id: "orderbook:binance", stablecoin_id: USDC_ID, symbol: "USDC/USD" })]); expect(result).toMatchObject({ mergedCount: 0, skippedCount: 0, skippedByExactIdentityCount: 0 });
    expect([metrics.size, usdtPrices?.[0].poolKey, result.priceObservations.get(USDC_ID)?.[0].poolKey]).toEqual([0, "orderbook:binance:usdt-tether", "orderbook:binance:usdc-circle"]);
  });

  it("removes only ticker liquidity from a mixed coin", async () => {
    const { result, usdtPrices, usdt } = await runMerge([staged({ source: "cg_onchain", tvl_usd: 1e5, price_usd: 1 }), makeOrderbookRow({ tvl_usd: 3e7, volume_24h: 1e7, price_usd: 1 })]); expect([result.mergedCount, scorePoolGraph(usdt!).totalTvlUsd, usdt?.pools.length, usdt?.pools[0].source, usdtPrices?.length]).toEqual([1, 1e5, 1, "cg_onchain", 2]);
  });

  it.each([{ age: 24 * 3600 + 1, volume: 1e5 }, { age: -1, volume: 1e5 }, { age: 0, volume: null }, { age: 0, volume: 999 }])(
    "does not admit unusable ticker price evidence %j",
    async ({ age, volume }) => {
      const { result, metrics } = await runMerge([makeOrderbookRow({ tvl_usd: 3e7, volume_24h: volume, price_usd: 1, refreshed_at: NOW - age })]); expect([metrics.size, result.priceObservations.size]).toEqual([0, 0]);
    },
  );

  it("resolves two sources to one pool while keeping value family and price provenance independent", async () => {
    const { result, usdtPrices, usdt } = await runMerge([staged({ source: "direct_api", tvl_usd: 2e5, price_usd: null, base_token: null, quote_token: null }), staged({ source: "cg_onchain", tvl_usd: 1e5, price_usd: 0.999 })]); expect(result).toMatchObject({ mergedCount: 1, skippedCount: 0, registryRowsRead: 2, registryMultiSourcePools: 1, registryFamilyBySource: { direct_api: 1 } });
    expect(usdt?.pools[0]).toMatchObject({ source: "direct_api", tvlUsd: 2e5 }); expect(usdtPrices?.[0]).toMatchObject({ sourceFamily: "cg_onchain", price: 0.999 });
  });

  it("applies an authoritative census veto to the whole multi-source view", async () => {
    const { result, metrics } = await runMerge([staged({ source: "direct_api", chain: "base", protocol: "aerodrome", dex_id: "aerodrome-slipstream", pool_type: "cg-cl-1bp" }), staged({ source: "cg_onchain", chain: "base", protocol: "aerodrome", dex_id: "aerodrome-slipstream", pool_type: "cg-cl-1bp" })], { auth: unconfirmed("aerodrome", "base") });
    expect(result).toMatchObject({ mergedCount: 0, skippedByAuthoritativeProtocolCount: 1 }); expect([result.priceObservations.size, metrics.size]).toEqual([0, 0]);
  });
});

describe("mergeStagedPools dead-pool floor (v6.92)", () => {
  const DEAD_NOW = 1_800_000_000; beforeEach(() => { setClock(DEAD_NOW); }); afterEach(() => vi.restoreAllMocks()); const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"; const USDT = "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2"; const JUNK = "0x4c3f33fd2f6cf46dd53940eba9b7d0b16cef4e7b";
  const baseKey = (index: number) => `base:${address(index)}`; const makeTracked = (extra: Array<[string, string]> = []) => new Map<string, string>([[`base:${USDC}`, USDC_ID], [`base:${USDT}`, USDT_ID], ...extra]);
  const cgZeroRow = (n: number, overrides: Partial<StagedPoolRow> = {}) => staged({ pool_id: `base:${address(n)}`, stablecoin_id: USDC_ID, source: "cg_onchain", chain: "base", protocol: "uniswap-v3", dex_id: "uniswap_v3_base", symbol: "JUNK / USDC", tvl_usd: 5_000_000, volume_24h: 0, base_token: JUNK, quote_token: USDC, refreshed_at: DEAD_NOW - 3600,...overrides });
  const signedPools = (metric: SourcePoolGraph) => metric.pools.filter((p) => p.volumeReading?.deadPoolSignature).map((p) => p.poolId);
  const scoreRetained = (metric: SourcePoolGraph) => {
    applyPoolVolumeEligibility(metric.pools, { asOfSec: DEAD_NOW, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC }); return filterRetainedPools(metric.pools).map((pool) => pool.poolId);
  };

  it("excludes blocked pools before resolving trades, prices and metadata", async () => {
    const blocked = { dex_id: "balancer-v3-base", protocol: "balancer", volume_24h: 10 }, id = USDC_ID, graph = initSourcePoolGraph(id, "USDC"); graph.pools.push(makePool({ chain: "Base", poolId: EXACT_ADDR })); const prices = new Map([[id, [{ chain: "base", protocol: "balancer", poolKey: `base:${EXACT_ADDR}`, price: 1, tvl: 1e6 }]]]);
    const { result, metrics } = await runMerge([
      cgZeroRow(0xabc, { source: "direct_api", dex_id: "balancer" }),
      cgZeroRow(0xabc, { ...blocked, pool_id: EXACT_ADDR.toUpperCase(), refreshed_at: DEAD_NOW - 7 * 86400 }),
      cgZeroRow(0xabc, { stablecoin_id: USDT_ID, source: "direct_api" }),
      cgZeroRow(2, blocked), cgZeroRow(3, { protocol: "bunni-v2", volume_24h: 1 }),
      cgZeroRow(4, { ...blocked, refreshed_at: DEAD_NOW + 1 }), cgZeroRow(4, { ...blocked, source: "direct_api", tvl_usd: -1 }),
      cgZeroRow(4, { ...blocked, source: "dexscreener", price_usd: 1e9 }), cgZeroRow(4, { source: "gecko_terminal", dex_id: "balancer-v2" }), cgZeroRow(5),
      cgZeroRow(0xabc, { chain: "ethereum", pool_id: EXACT_ADDR, dex_id: "balancer_ethereum" }),
      cgZeroRow(7, { chain: "ethereum", pool_id: address(7), dex_id: "balancer-v3-ethereum" }),
      cgZeroRow(7, { chain: "ethereum", pool_id: address(7), source: "direct_api", dex_id: "balancer" }),
      cgZeroRow(6, { chain: "sonic", pool_id: address(6), dex_id: "beets-v3-sonic" }),
    ], { now: DEAD_NOW, tracked: makeTracked(), metrics: new Map([[id, graph]]), prices });
    const kept = [baseKey(4), baseKey(5), `ethereum:${EXACT_ADDR}`, `sonic:${address(6)}`]; expect(result).toMatchObject({ mergedCount: 4, skippedCount: 10, registryMultiSourcePools: 0 });
    expect(result.skipDimensions).toContainEqual(expect.objectContaining({ reason: "blocked_dex" })); expect([result.stagedWriteback.pools, prices.size, metrics.size, metrics.get(id)?.pools.map((p) => p.poolId).sort(), result.priceObservations.get(id)?.map((p) => p.poolKey).sort()]).toEqual([[], 0, 1, kept, kept]);
  });

  it("isolates malformed venue evidence from eligible reports", async () => {
    const pairs = [["sonic", EXACT_ADDR], ["ethereum", "opaque"], ["ethereum", `base:${EXACT_ADDR}`]];
    const { metrics } = await runMerge([
      cgZeroRow(9, { source: "cg_onchain", dex_id: "balancer-v3-base", stablecoin_id: " " }), cgZeroRow(9, { source: "direct_api" }),
      cgZeroRow(10, { pool_id: "provider-id", protocol: "bunni-v2" }), cgZeroRow(10, { pool_id: "provider-id", source: "direct_api" }),
      ...pairs.flatMap(([chain, pool_id]) => [cgZeroRow(8, { chain, pool_id, dex_id: "balancer-v3-ethereum" }), cgZeroRow(8, { chain, pool_id, source: "direct_api", dex_id: chain === "sonic" ? "beets-v3-sonic" : "balancer_ethereum" })]),
    ], { now: DEAD_NOW });
    expect(metrics.get(USDC_ID)?.pools).toHaveLength(5);
  });

  it("signs only trade-verified zeros against untracked counter-tokens and withholds their prices", async () => {
    const counters = initLiquidityFallbackCounters();
    const { result, metrics } = await runMerge([cgZeroRow(1), cgZeroRow(2, { base_token: USDT, symbol: "USDT / USDC" }), cgZeroRow(3, { source: "gecko_terminal" }), cgZeroRow(4, { refreshed_at: DEAD_NOW - 6 * 3600 - 60 }), cgZeroRow(5, { volume_24h: 12 }), cgZeroRow(6, { tvl_usd: 999_999 }), cgZeroRow(7, { base_token: null })], { now: DEAD_NOW, tracked: makeTracked(), counters });
    const metric = metrics.get(USDC_ID)!;
    expect([signedPools(metric).sort(), result.priceObservations.get(USDC_ID)?.map((o) => o.poolKey).sort(), counters.stagedDeadPoolPriceObservationExcluded, scoreRetained(metric).sort(), [1, 2, 7].map((i) => result.untrackedCounterpartyPoolKeys.has(baseKey(i)))]).toEqual([[1, 4, 6].map(baseKey), [2, 3, 5, 6, 7].map(baseKey), 2, [2, 3, 5, 6, 7].map(baseKey), [true, false, false]]);
  });

  it("signs no zero on a chain where CoinGecko reports no positive in-window volume", async () => {
    const hydrationRow = (n: number, o: Partial<StagedPoolRow> = {}) => cgZeroRow(n, { pool_id: `hydration:${address(n)}`, chain: "hydration", protocol: "hydration-dex", dex_id: "hydration-dex", ...o });
    const { result, metrics } = await runMerge([
      cgZeroRow(11), cgZeroRow(12, { volume_24h: 12 }), hydrationRow(13), hydrationRow(14, { tvl_usd: 2e6 }),
      cgZeroRow(15, { chain: "moonriver", pool_id: `moonriver:${address(15)}`, volume_24h: 900, refreshed_at: DEAD_NOW - DEX_VOLUME_OBSERVATION_MAX_AGE_SEC - 1 }),
      cgZeroRow(16, { chain: "moonriver", pool_id: `moonriver:${address(16)}` }),
    ], { now: DEAD_NOW, tracked: makeTracked([[`hydration:${USDC}`, USDC_ID], [`moonriver:${USDC}`, USDC_ID]]) });
    expect([signedPools(metrics.get(USDC_ID)!), result.deadPoolUnindexedChainSkips]).toEqual([[baseKey(11)], { hydration: { poolCount: 2, tvlUsd: 7e6 }, moonriver: { poolCount: 1, tvlUsd: 5e6 } }]);
  });

  it("never signs a trade-verified daily zero on a direct pool with weekly activity", async () => {
    const metric = initSourcePoolGraph(USDC_ID, "USDC");
    const live = makePool({ poolId: baseKey(8), project: "aerodrome", chain: "base", tvlUsd: 2e6, volumeUsd1d: null,
      volumeReading: { volume24hUsd: null, volume7dUsd: 123, observedAtSec: DEAD_NOW }, source: "direct_api" });
    metric.pools.push(live);
    await runMerge([cgZeroRow(8, { dex_id: "aerodrome-slipstream", protocol: "aerodrome", tvl_usd: 2e6 })],
      { metrics: new Map([[USDC_ID, metric]]), known: createKnownPoolIdentityIndex(), now: DEAD_NOW, tracked: makeTracked() });
    expect(live.volumeReading?.volume24hUsd).toBe(0);
    expect(live.volumeReading?.deadPoolSignature).toBeUndefined();
  });

  it("hands a live pool without volume the trade-verified zero of the registry view it dedup-skips", async () => {
    const slipstream = baseKey(8), quiet = baseKey(9), metric = initSourcePoolGraph(USDC_ID, "USDC"); const live = makePool({ poolId: slipstream, project: "aerodrome", chain: "base", tvlUsd: 23_667_525, volumeUsd1d: null, volumeUsd7d: null, volumeReading: volumeReading(null, null), poolType: "aerodrome-slipstream-100bp", source: "direct_api", price: 1 });
    const measured = makePool({ poolId: quiet, project: "aerodrome", chain: "base", tvlUsd: 2e6, volumeUsd1d: 4e4, volumeReading: volumeReading(4e4, DEAD_NOW), source: "direct_api" }); const week = { volume24hUsd: null, volume7dUsd: 238.24, observedAtSec: DEAD_NOW };
    const weekPools = ["C", "D", "E"].map((f) => makePool({ poolId: `solana:${f}zfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE`, project: "orca", chain: "solana", tvlUsd: 119_831, volumeUsd1d: null, volumeReading: week, source: "direct_api" })); metric.pools.push(live, measured, ...weekPools);
    const counters = initLiquidityFallbackCounters(); const slip = { stablecoin_id: USDC_ID, source: "direct_api" as const, chain: "base", protocol: "aerodrome", dex_id: "aerodrome", pool_type: "aerodrome-slipstream-100bp", volume_24h: null, base_token: null, quote_token: null, refreshed_at: DEAD_NOW - 600, raw_json: JSON.stringify(directReview) };
    const { result } = await runMerge([
      staged({ ...slip, pool_id: slipstream, tvl_usd: 23_667_525 }), cgZeroRow(8, { dex_id: "aerodrome-slipstream", protocol: "aerodrome", tvl_usd: 22_551_139, refreshed_at: DEAD_NOW - 4 * 3600 }),
      staged({ ...slip, pool_id: quiet, tvl_usd: 2e6 }), cgZeroRow(9, { dex_id: "aerodrome-slipstream", protocol: "aerodrome", tvl_usd: 2e6, volume_24h: 3e4 }),
      ...[[6 * 3600, 0], [DEX_VOLUME_OBSERVATION_MAX_AGE_SEC + 1, 0], [6 * 3600, 65e5]].map(([age, volume_24h], i) => staged({ ...slip, chain: "solana", protocol: "orca", dex_id: "orca", pool_type: "orca-whirlpool", raw_json: null, pool_id: weekPools[i]!.poolId, tvl_usd: 119_835, volume_24h, refreshed_at: DEAD_NOW - age! })),
    ], { metrics: new Map([[USDC_ID, metric]]), known: createKnownPoolIdentityIndex(), now: DEAD_NOW, tracked: makeTracked(), counters });
    expect([result.skippedByExactIdentityCount, counters.stagedLiveVolumeBackfill, weekPools.map((p) => p.volumeReading), live.volumeReading, measured.volumeReading, result.priceObservations.get(USDC_ID)?.map((o) => o.poolKey), scoreRetained(metric)]).toEqual([
      5, 3, [
        { ...week, volume24hUsd: 0, observedAtSec: DEAD_NOW - 6 * 3600, volume7dObservedAtSec: DEAD_NOW },
        week,
        { ...week, volume24hUsd: 65e5, observedAtSec: DEAD_NOW - 6 * 3600, volume7dObservedAtSec: DEAD_NOW },
      ],
      { volume24hUsd: 0, volume24hSource: "cg_onchain", volume7dUsd: null, observedAtSec: DEAD_NOW - 4 * 3600, deadPoolSignature: true },
      { volume24hUsd: 4e4, volume7dUsd: null, observedAtSec: DEAD_NOW }, [quiet], [quiet, ...weekPools.slice(0, 2).map((p) => p.poolId)],
    ]);
  });

  it("isolates a sibling's zero during replay from its price, dead-pool signature and inventory", async () => {
    const live = makePool({ poolId: baseKey(20), project: "curve", chain: "base", source: "direct_api",
      tvlUsd: 500_000, volumeUsd1d: null, volumeReading: volumeReading(null, null) });
    const graph = initSourcePoolGraph(USDC_ID, "USDC");
    graph.pools.push(live);
    const metrics = new Map([[USDC_ID, graph]]);
    const db = createMockDb([
      cgZeroRow(20, { stablecoin_id: USDT_ID, base_token: USDT, quote_token: "0xuntracked", price_usd: 1 }),
      cgZeroRow(21, { stablecoin_id: USDT_ID, volume_24h: 50_000 }),
    ]);
    const result = await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), DEAD_NOW, makeTracked(),
      undefined, undefined, undefined, undefined, undefined, undefined, DEAD_NOW, { admit: () => false });
    expect(result).toMatchObject({ mergedCount: 0, siblingVolumeHandoffs: 1 });
    expect(result.priceObservations.size).toBe(0);
    expect(metrics.has(USDT_ID)).toBe(false);
    expect(live.volumeReading?.volume24hUsd).toBe(0);
    expect(live.volumeReading?.deadPoolSignature).toBeUndefined();
  });

  it("shares physical-pool volume across coins but no Solana CoinGecko zero, skips expired backfills, and queues unread pools under their own spelling", async () => {
    const [shared, stale, miss] = [baseKey(20), baseKey(21), baseKey(22)]; const nativePool = (poolId: string, tvlUsd: number) => makePool({ poolId, project: "curve", chain: "base", tvlUsd, volumeUsd1d: null, volumeReading: volumeReading(null, null), source: "direct_api" });
    const [usdcM, usdtM] = [initSourcePoolGraph(USDC_ID, "USDC"), initSourcePoolGraph(USDT_ID, "USDT")]; const [usdcS, usdtS, usdcStale, usdcMiss] = [nativePool(shared, 5e5), nativePool(shared, 5e5), nativePool(stale, 2e5), nativePool(miss, 9e5)];
    const [solana, ton] = ["solana:6iB84C8S111111111111111111111111111111111111", "ton:EQTonPoolAddress11111111111111111111111111111111"]; usdcM.pools.push(usdcS, usdcStale, usdcMiss, { ...nativePool(solana, 4e5), chain: "solana" }, { ...nativePool(ton, 1e5), chain: "ton" }); usdtM.pools.push(usdtS); const counters = initLiquidityFallbackCounters();
    const { result } = await runMerge([
      cgZeroRow(20, { stablecoin_id: USDT_ID, base_token: USDT, quote_token: "0xuntracked", volume_24h: 12_500, refreshed_at: DEAD_NOW - 3 * 3600 }),
      cgZeroRow(23, { stablecoin_id: USDT_ID, pool_id: solana, chain: "solana" }),
      cgZeroRow(21, { stablecoin_id: USDC_ID, volume_24h: 5_000, refreshed_at: DEAD_NOW - DEX_VOLUME_OBSERVATION_MAX_AGE_SEC - 60 }),
    ], { metrics: new Map([[USDC_ID, usdcM], [USDT_ID, usdtM]]), known: createKnownPoolIdentityIndex(), now: DEAD_NOW, tracked: makeTracked(), counters });
    const expected = { volume24hUsd: 12_500, volume24hSource: "cg_onchain", volume7dUsd: null, observedAtSec: DEAD_NOW - 3 * 3600 }; expect([usdtS.volumeReading, usdcS.volumeReading, usdcStale.volumeReading, counters.stagedLiveVolumeBackfill]).toEqual([expected, expected, volumeReading(null, null), 2]);
    expect(result.unreadVolumeCandidates).toEqual([
      { poolId: miss, chain: "base", stablecoinIds: [USDC_ID], tvlUsd: 9e5, observedAt: DEAD_NOW },
      { poolId: solana, chain: "solana", stablecoinIds: [USDC_ID], tvlUsd: 4e5, observedAt: DEAD_NOW },
      { poolId: stale, chain: "base", stablecoinIds: [USDC_ID], tvlUsd: 2e5, observedAt: DEAD_NOW },
      { poolId: ton, chain: "ton", stablecoinIds: [USDC_ID], tvlUsd: 1e5, observedAt: DEAD_NOW },
    ]);
  });
});

describe("secondary DEX pool merges", () => {
  it("retains duplicate execution evidence through the indexed merge path", async () => {
    const metrics = new Map<string, SourcePoolGraph>(), basePool = makeGtPool(`0x${"1".repeat(40)}`);
    const ammExecutionModel: NonNullable<GtNewPool["ammExecutionModel"]> = { source: "raydium", invariant: "constant-product", trackedTokenIndex: 0, feeRate: 0.0025, tokens: [{ address: "UsdcMint", symbol: "USDC", decimals: 6, balance: 1e5, referencePriceUsd: 1, referencePriceSource: "tracked-market", trackedAssetId: USDC_ID }, { address: "UsdtMint", symbol: "USDT", decimals: 6, balance: 1e5, referencePriceUsd: 1, referencePriceSource: "tracked-market", trackedAssetId: USDT_ID }] };
    await mergeGtPools(metrics, new Map([[USDC_ID, [basePool]]])); await mergeGtPools(metrics, new Map([[USDC_ID, [{ ...basePool, ammExecutionModel }]]])); expect([metrics.get(USDC_ID)?.pools.length, metrics.get(USDC_ID)?.pools[0]?.extra?.ammExecutionModel]).toEqual([1, ammExecutionModel]);
  });

  it("indexes existing pool identities once for a large per-coin batch", async () => {
    const n = 128, metrics = initSourcePoolGraph(USDC_ID, "USDC"); let reads = 0;
    for (let i = 0; i < n; i++) { const e = makePoolEntry(""); Object.defineProperty(e, "poolId", { enumerable: true, get: () => { reads++; return `ethereum:${address(i)}`; } }); metrics.pools.push(e); }
    await mergeGtPools(new Map([[USDC_ID, metrics]]), new Map([[USDC_ID, Array.from({ length: n }, (_, i) => makeGtPool(address(i + n)))]])); expect([reads, metrics.pools.length]).toEqual([n, n * 2]);
  });
});

describe("buildStagedPoolWriteback", () => {
  const [CURVE_POOL, OTHER_POOL, CG_ONCHAIN_POOL, GECKO_POOL, DIRECT_API_POOL] = ["a1", "a2", "a3", "a4", "a5"].map(hex); const BACKFILLED_POOL = "base:0x00000000000000000000000000000000000000b2"; const fixtures = createLatestSchemaFixtureTracker(); const writebackAtNow = (graphs: Map<string, SourcePoolGraph>) => buildStagedPoolWriteback(graphs, NOW);
  afterEach(() => { fixtures.closeAll(); vi.restoreAllMocks(); }); const makeWritebackPoolEntry = (overrides: Partial<PoolEntry> = {}): PoolEntry => ({ poolId: `ethereum:${CURVE_POOL}`, project: "curve", chain: "Ethereum", tvlUsd: 1e6, symbol: "USDC / USDT", volumeUsd1d: 25e4, poolType: "curve-stableswap-high-a", source: "direct_api", extra: {}, ...overrides });
  const openReplay = (replayAt: number) => { const f = fixtures.open(); setClock(replayAt); return f; }; const replayPools = (db: D1Database, metrics: Map<string, SourcePoolGraph>, replayAt: number) => mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), replayAt, new Map());
  const makeMetrics = (id: string, pools: PoolEntry[]): SourcePoolGraph => { const m = initSourcePoolGraph(id, "USDC"); m.pools.push(...pools); return m; }; const usdcMetrics = (...pools: PoolEntry[]) => new Map([[USDC_ID, makeMetrics(USDC_ID, pools)]]);
  it("retains a TVL-bound reserve proof through registry cleanup and replay", async () => {
    const replayAt = NOW + 48 * 3600;
    const { db } = openReplay(replayAt);
    const live = makeWritebackPoolEntry({ source: "direct_api", project: "orca", poolType: "orca-whirlpool",
      chain: "solana", poolId: "solana:11111111111111111111111111111112", tvlUsd: 25e6,
      volumeUsd1d: 500, reserveVerified: true });
    const row = writebackAtNow(usdcMetrics(live)).pools[0]!;
    expect(JSON.parse(row.rawJson!)).toMatchObject({ reserveVerified: true, reserveVerifiedTvlUsd: 25e6 });
    await upsertStagedPools(db, [{ ...row, rawJson: JSON.stringify({ ...JSON.parse(row.rawJson!), junk: true }) }]);
    expect((await cleanupStaging(db, replayAt)).error).toBeNull();
    const metrics = new Map<string, SourcePoolGraph>();
    await replayPools(db, metrics, replayAt);
    expect(metrics.get(USDC_ID)?.pools[0]?.reserveVerified).toBe(true);
  });

  it.each(["stonfi", "dedust"])("writes back a friendly TON %s address", (project) => {
    const poolId = "ton:EQA-X_yo3fzzbDbJ_0bzFWKqtRuZFIRa1sJsveZJ1YpViO3r";
    const entry = makeWritebackPoolEntry({ chain: "ton", poolId, project, poolType: "generic", source: "direct_api" });
    expect(writebackAtNow(usdcMetrics(entry))).toMatchObject({ skippedUntrustedIds: 0, pools: [{ poolId, chain: "ton" }] });
  });

  const toStagedPoolRow = (p: StagedPool): StagedPoolRow => staged({
    pool_id: p.poolId, stablecoin_id: p.stablecoinId, source: p.source, chain: p.chain, protocol: p.protocol, dex_id: p.dexId,
    symbol: p.symbol, tvl_usd: p.tvlUsd, volume_24h: p.volume24h, quality_multiplier: p.qualityMultiplier, pool_type: p.poolType,
    fee_tier: p.feeTier, balance_ratio: p.balanceRatio, is_stable: p.isStable ? 1 : 0, base_token: p.baseToken, quote_token: p.quoteToken,
    quote_symbol: p.quoteSymbol, price_usd: p.priceUsd, locked_liq_pct: p.lockedLiqPct, raw_json: p.rawJson,
    discovered_at: p.discoveredAt, refreshed_at: p.refreshedAt,
  });

  it("excludes retired registry rows before resolving TVL, volume and price or writing them back", async () => {
    const { db } = openReplay(NOW);
    const legacy = makeWritebackPoolEntry({ source: "dl" });
    expect(writebackAtNow(usdcMetrics(legacy)).pools).toEqual([]);
    const [row] = writebackAtNow(usdcMetrics(makeWritebackPoolEntry())).pools;
    await upsertStagedPools(db, [
      { ...row!, source: "dl", volume24h: 200_000, priceUsd: 1.04 },
      { ...row!, source: "cg_onchain", tvlUsd: 80_000, volume24h: null, priceUsd: null },
      { ...row!, poolId: `ethereum:${OTHER_POOL}`, source: "dl", protocol: "uniswap-v4" },
    ]);
    const out = new Map<string, SourcePoolGraph>();
    expect(await replayPools(db, out, NOW)).toMatchObject({ registryRowsRead: 1, registryMultiSourcePools: 0, mergedCount: 1 });
    expect(out.get(USDC_ID)?.pools).toMatchObject([{ source: "cg_onchain", tvlUsd: 80_000, volumeUsd1d: null }]);
    expect(out.get(USDC_ID)?.pools[0]?.price).toBeUndefined();
  });

  it("maps a live-lane observation onto the persisted staging row", () => {
    const result = writebackAtNow(usdcMetrics(makeWritebackPoolEntry())); expect(result.skippedUntrustedIds).toBe(0);
    expect(result.pools).toEqual([{
      poolId: `ethereum:${CURVE_POOL}`, stablecoinId: USDC_ID, source: "direct_api", chain: "ethereum", protocol: "curve", dexId: "curve",
      symbol: "USDC / USDT", tvlUsd: 1e6, volume24h: null, qualityMultiplier: 1, poolType: "curve-stableswap-high-a",
      feeTier: null, balanceRatio: null, isStable: true, baseToken: null, quoteToken: null, quoteSymbol: null,
      priceUsd: null, lockedLiqPct: null, rawJson: null, discoveredAt: NOW, refreshedAt: NOW,
    }]);
  });

  it("marks only fresh live Slipstream observations as factory-reviewed", () => {
    const fresh = makeWritebackPoolEntry({ source: "direct_api", project: "aerodrome", poolType: "aerodrome-slipstream-1bp" }), metrics = usdcMetrics(fresh); expect(JSON.parse(writebackAtNow(metrics).pools[0]!.rawJson!)).toEqual({ identityReviewVersion: DIRECT_POOL_REVIEW_VERSION }); fresh.extra = { measurement: { decayed: true } }; expect(writebackAtNow(metrics).pools).toEqual([]);
  });

  it("carries measured extras and a price only when the entry measured one", () => {
    const r = writebackAtNow(usdcMetrics(
      makeWritebackPoolEntry({ price: 0.9998, priceObservedAt: NOW - 60, extra: { feeTier: 5, balanceRatio: 0.98, lockedLiquidityPct: 12, measurement: { priceMeasured: true } } }),
      makeWritebackPoolEntry({ poolId: `ethereum:${OTHER_POOL}`, price: 0.9998, extra: { measurement: { priceMeasured: false } } }),
      makeWritebackPoolEntry({ poolId: `ethereum:${DIRECT_API_POOL}`, source: "direct_api", project: "uniswap-v3", poolType: "uniswap-v3-5bp", price: 0.9998 }),
    ));
    expect(r.pools.map((p) => [p.poolId, p.priceUsd])).toEqual([[`ethereum:${CURVE_POOL}`, 0.9998], [`ethereum:${OTHER_POOL}`, null], [`ethereum:${DIRECT_API_POOL}`, null]]); expect([r.pools[0], r.pools[2]]).toEqual([expect.objectContaining({ feeTier: 5, balanceRatio: 0.98, lockedLiqPct: 12 }), expect.objectContaining({ source: "direct_api", isStable: false })]);
  });

  it("skips derived-only ids and counts them as untrusted", () => {
    const r = writebackAtNow(usdcMetrics(makeWritebackPoolEntry({ poolId: buildPoolFingerprint("ethereum", "curve", [BASE_TOKEN, QUOTE_TOKEN])! }), makeWritebackPoolEntry())); expect([r.pools.map((p) => p.poolId), r.skippedUntrustedIds]).toEqual([[`ethereum:${CURVE_POOL}`], 1]);
  });

  it("excludes decayed entries and rows discovery already owns", () => {
    expect(writebackAtNow(usdcMetrics(
      makeWritebackPoolEntry({ poolId: `ethereum:${OTHER_POOL}`, extra: { measurement: { decayed: true } } }),
      makeWritebackPoolEntry({ poolId: `ethereum:${CG_ONCHAIN_POOL}`, source: "cg_onchain" }),
      makeWritebackPoolEntry({ poolId: `ethereum:${GECKO_POOL}`, source: "gecko_terminal" }),
      makeWritebackPoolEntry({ poolId: `ethereum:${DIRECT_API_POOL}`, project: "sushiswap", source: "dl" }),
    ))).toMatchObject({ pools: [], skippedUntrustedIds: 0 });
  });

  it("dedupes by pool id and stablecoin", () => {
    const obs = makeWritebackPoolEntry(); expect(writebackAtNow(new Map([[USDC_ID, makeMetrics(USDC_ID, [obs, { ...obs }])], [USDT_ID, makeMetrics(USDT_ID, [obs])]])).pools.map((p) => [p.stablecoinId, p.poolId])).toEqual([[USDC_ID, `ethereum:${CURVE_POOL}`], [USDT_ID, `ethereum:${CURVE_POOL}`]]);
  });

  it.each([{ observedAt: NOW - 60, eligible: true, legacy: false }, { observedAt: NOW - 24 * 3600, eligible: false, legacy: false }, { observedAt: null, eligible: false, legacy: false }, { observedAt: null, eligible: false, legacy: true }])("keeps Curve TVL on replay without manufacturing a constituent clock ($observedAt, legacy=$legacy)", async ({ observedAt, eligible, legacy }) => {
    const replayAt = NOW + 5 * 3600, { db } = openReplay(replayAt); const live = makeWritebackPoolEntry({ price: 0.9998, priceObservedAt: observedAt, extra: { measurement: { priceMeasured: true } } }), wb = writebackAtNow(usdcMetrics(live)); expect(wb.pools[0]!.priceUsd).toBe(observedAt == null ? null : live.price); await upsertStagedPools(db, wb.pools.map((row) => legacy ? { ...row, priceUsd: 1e4 } : row));
    expect((await cleanupStaging(db, replayAt)).error).toBeNull(); const out = new Map<string, SourcePoolGraph>(), merged = await replayPools(db, out, replayAt), pool = out.get(USDC_ID)?.pools[0]; expect(merged.mergedCount).toBe(1); expect(pool).toMatchObject({ poolId: live.poolId, source: "direct_api", tvlUsd: live.tvlUsd });
    expect([pool?.price, merged.priceObservations.get(USDC_ID)?.[0]?.observedAt ?? null]).toEqual([eligible ? live.price : undefined, eligible ? observedAt : null]);
  });

  it.each([{ windowEnd: NOW, legacy: false, useAlternate: false }, { windowEnd: null, legacy: true, useAlternate: false }, { windowEnd: NOW - 25 * 3600, legacy: false, useAlternate: true }])("backfills a failed Pancake V3 hourly query only from a verified window ($windowEnd, legacy=$legacy)", async ({ windowEnd, legacy, useAlternate }) => {
    const refreshedAt = NOW + 600, replayAt = refreshedAt + 5 * 3600, { db } = openReplay(replayAt), altAt = replayAt - 20 * 3600; const obs = makeWritebackPoolEntry({ project: "pancakeswap", poolType: "pancakeswap-v3-5bp", source: "direct_api", volumeReading: volumeReading(25e4, windowEnd) });
    const [row] = buildStagedPoolWriteback(usdcMetrics(obs), refreshedAt).pools; expect(row!.volume24h).toBe(windowEnd == null ? null : 25e4); await upsertStagedPools(db, [legacy ? { ...row!, volume24h: 25e4 } : row!, ...(useAlternate ? [{ ...row!, source: "cg_onchain" as const, volume24h: 9e4, refreshedAt: altAt, rawJson: null }] : [])]); expect((await cleanupStaging(db, replayAt)).error).toBeNull();
    const unread = { ...obs, volumeUsd1d: null, volumeReading: volumeReading(null, null) }, metrics = usdcMetrics(unread); const replay = await replayPools(db, metrics, replayAt);
    expect([replay.skippedByExactIdentityCount, metrics.get(USDC_ID)?.pools, unread.tvlUsd, unread.volumeReading]).toEqual([1, [unread], obs.tvlUsd, { ...(useAlternate ? { volume24hSource: "cg_onchain" } : {}), volume24hUsd: useAlternate ? 9e4 : legacy ? null : 25e4, volume7dUsd: null, observedAtSec: useAlternate ? altAt : windowEnd }]);
  });

  it.each([[72, "measured"], [73, "stale"], [null, "missing"]] as const)("keeps the native Aero window end through cleanup and replay (%s h old: %s)", async (ageHours, status) => {
    // The sweep reads after the run clock, so a window can end past `refreshedAt`; the 73h case refreshed the row only 71h ago.
    const end = NOW + 300, replayAt = end + (ageHours ?? 5) * 3600, { sqlite, db } = openReplay(replayAt), clock = ageHours == null ? null : end, volume = clock && 25e4; const live = makeWritebackPoolEntry({ source: "direct_api", project: "aero-slipstream", poolType: "aero-slipstream-1bp", volumeReading: volumeReading(25e4, clock) });
    const [row] = buildStagedPoolWriteback(usdcMetrics(live), ageHours === 73 ? NOW + 7200 : NOW).pools; await upsertStagedPools(db, [{ ...row!, volume24h: 25e4 }]);
    expect([row!.volume24h, (await cleanupStaging(db, replayAt)).error]).toEqual([volume, null]); expect(JSON.parse(String(sqlite.prepare("SELECT raw_json FROM dex_pool_registry").get()!.raw_json))).toEqual({ ...directReview, ...(clock && { aeroVolumeWindowEndSec: clock }) }); const metrics = new Map<string, SourcePoolGraph>(); await replayPools(db, metrics, replayAt); const pools = metrics.get(USDC_ID)!.pools;
    applyPoolVolumeEligibility(pools, { asOfSec: replayAt, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC }); expect(pools[0]).toMatchObject({ volumeUsd1d: status === "measured" ? 25e4 : null, volumeObservation: { status, observedAtSec: clock } });
  });

  it("preserves SundaeSwap volume window clock past raw-payload cleanup and rejects legacy rows without it", async () => {
    const windowEnd = Math.floor(NOW / 3600) * 3600, refreshedAt = windowEnd + 600, replayAt = refreshedAt + 5 * 3600, { sqlite, db } = openReplay(replayAt);
    const sundaePool = (id: string, type: string, tvlUsd: number, volume24h: number, raw: object): StagedPool => ({
      poolId: `cardano:${id}`, stablecoinId: "usdrf-realfi", source: "sundaeswap", chain: "cardano", protocol: "sundaeswap", dexId: "sundaeswap",
      symbol: "USDCx / USDrf", tvlUsd, volume24h, qualityMultiplier: null, poolType: `sundaeswap-${type}`, feeTier: 5, balanceRatio: null,
      isStable: true, baseToken: "usdcx", quoteToken: "usdrf", quoteSymbol: "USDrf", priceUsd: null, lockedLiqPct: null,
      rawJson: JSON.stringify(raw), discoveredAt: refreshedAt, refreshedAt,
    });
    await upsertStagedPools(db, [sundaePool("062ed6", "constant-sum", 8e5, 6_557.4, { sundaeswapVolumeWindowEndSec: windowEnd, extra: "prune" }), sundaePool("legacy01", "stableswap", 1e5, 1_234, { id: "legacy01" })]); expect(await cleanupStaging(db, replayAt)).toMatchObject({ rawJsonClearedRows: 2, error: null });
    expect(sqlite.prepare("SELECT pool_id, raw_json FROM dex_pool_registry ORDER BY pool_id").all()).toEqual([{ pool_id: "cardano:062ed6", raw_json: JSON.stringify({ sundaeswapVolumeWindowEndSec: windowEnd }) }, { pool_id: "cardano:legacy01", raw_json: null }]); const metrics = new Map<string, SourcePoolGraph>(); await replayPools(db, metrics, replayAt);
    const byId = new Map((metrics.get("usdrf-realfi")?.pools ?? []).map((p) => [p.poolId, p])); expect([byId.get("cardano:062ed6")?.volumeReading, byId.get("cardano:legacy01")?.volumeReading]).toEqual([{ volume24hUsd: 6_557.4, volume7dUsd: null, observedAtSec: windowEnd }, { volume24hUsd: null, volume7dUsd: null, observedAtSec: null }]);
  });

  it("validates native Curve clocks after the read and keeps original times through cleanup", async () => {
    const read = NOW + 180;
    const { db } = openReplay(read);
    const live = makeWritebackPoolEntry({ source: "direct_api", reserveVerified: true,
      price: 0.999, priceSource: "direct_api", priceObservedAt: NOW + 60,
      extra: { measurement: { priceMeasured: true } }, volumeReading: volumeReading(25e4, NOW + 120) });
    const merged = await mergeStagedPools(db, usdcMetrics(live), createKnownPoolIdentityIndex(), NOW, new Map());
    const row = merged.stagedWriteback.pools[0]!;
    expect(row).toMatchObject({ refreshedAt: read, volume24h: 25e4, priceUsd: 0.999 });
    const future = { ...live, priceObservedAt: read + 1, volumeReading: volumeReading(1, read + 1) };
    expect(buildStagedPoolWriteback(usdcMetrics(future), NOW, read).pools[0]).toMatchObject({ priceUsd: null, volume24h: null });
    await upsertStagedPools(db, [row]);
    const later = read + 5 * 3600;
    expect((await cleanupStaging(db, later)).error).toBeNull();
    const metrics = new Map<string, SourcePoolGraph>();
    await replayPools(db, metrics, later);
    expect(metrics.get(USDC_ID)?.pools[0]).toMatchObject({
      price: 0.999, priceObservedAt: NOW + 60, volumeReading: { observedAtSec: NOW + 120 },
    });
  });

  it("keeps indexed direct V3 price and volume clocks through registry cleanup", async () => {
    const replayAt = NOW + 5 * 3600;
    const { db } = openReplay(replayAt);
    const live = makeWritebackPoolEntry({
      project: "uniswap-v3", source: "direct_api", poolType: "uniswap-v3-1bp", reserveVerified: true,
      price: 0.999, priceSource: "direct_api", priceObservedAt: NOW - 90,
      extra: { measurement: { priceMeasured: true } }, volumeReading: volumeReading(25e4, NOW - 3600),
    });
    await upsertStagedPools(db, writebackAtNow(usdcMetrics(live)).pools);
    expect((await cleanupStaging(db, replayAt)).error).toBeNull();
    const out = new Map<string, SourcePoolGraph>();
    await replayPools(db, out, replayAt);
    expect(out.get(USDC_ID)?.pools[0]).toMatchObject({
      price: 0.999, priceObservedAt: NOW - 90, reserveVerified: true, volumeReading: { observedAtSec: NOW - 3600 },
    });
  });

  it.each(["direct_api"] as const)("nets decayed %s metapool LP claims against a live Curve base pool", async (source) => {
    const basePoolKey = "ethereum:0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7", replayAt = NOW + 48 * 3600, { db } = openReplay(replayAt); const meta = makeWritebackPoolEntry({ source, reserveVerified: true, volumeReading: volumeReading(25e4, NOW), poolId: "ethereum:0xed279fdd11ca84beef15af5d39bb4d4bee23f0ca", symbol: "LUSD/3CRV", tvlUsd: 129e5, curveBasePoolOverlap: { basePoolKey, lpLegTvlUsd: 86e5 } });
    const stored = buildStagedPoolWriteback(new Map([["lusd-liquity", makeMetrics("lusd-liquity", [meta])]]), NOW).pools[0]!; await upsertStagedPools(db, [{ ...stored, rawJson: JSON.stringify({ ...JSON.parse(stored.rawJson!), feedPayload: [1, 2, 3] }) }]);
    expect(await cleanupStaging(db, replayAt)).toMatchObject({ rawJsonClearedRows: 1, error: null }); const base = makeWritebackPoolEntry({ poolId: basePoolKey, tvlUsd: 2e7 }), metrics = usdcMetrics(base);
    expect((await replayPools(db, metrics, replayAt)).mergedCount).toBe(1); const retained = metrics.get("lusd-liquity")!.pools[0]!, conf = stagedPoolConfidence(48), protocols: Record<string, number> = {}, chains: Record<string, number> = {}, seen = new Map<string, GlobalPoolAggregateEntry>();
    const gross = accumulateGlobalAggregate([retained, base], protocols, chains, new Set(), seen), deducted = netGlobalCurveBaseLpOverlap(seen, protocols, chains); expect(deducted).toBeCloseTo(86e5 * conf, 6); expect(protocols.curve).toBeCloseTo(gross.totalTvl - deducted, 6); expect(chains.ethereum).toBeCloseTo(base.tvlUsd + 43e5 * conf, 6); expect(retained.tvlUsd).toBeCloseTo(meta.tvlUsd * conf, 6);
  });

  it("keeps direct inventory without redating a live or legacy direct price", async () => {
    setClock(NOW); const live = makeWritebackPoolEntry({ project: "orca", poolType: "orca-whirlpool", source: "direct_api", price: 1, priceObservedAt: NOW - 60, extra: { measurement: { tvlMeasured: true, priceMeasured: true } } }), [row] = writebackAtNow(usdcMetrics(live)).pools;
    expect(row).toMatchObject({ priceUsd: null, tvlUsd: live.tvlUsd }); const out = new Map<string, SourcePoolGraph>(), { result } = await runMerge([{ ...toStagedPoolRow(row!), price_usd: 1 }], { metrics: out }); expect([out.get(USDC_ID)?.pools[0]?.tvlUsd, out.get(USDC_ID)?.pools[0]?.price, result.priceObservations.has(USDC_ID)]).toEqual([live.tvlUsd, undefined, false]);
  });

  it.each(["direct_api"] as const)("preserves measured balance, locks, and canonical pair quality when remembering %s pools", async (source) => {
    setClock(NOW + 3600); const results: LiquidityMetrics[] = [];
    for (const symbol of ["USDC / USDT", "USDC-USDT", "3pool"]) {
      const wb = writebackAtNow(usdcMetrics(makeWritebackPoolEntry({ source, symbol, volumeReading: volumeReading(25e4, NOW), poolType: "curve-stableswap", extra: { balanceRatio: 0.2, lockedLiquidityPct: 80 } }))); const { result: merged, metrics } = await runMerge(wb.pools.map(toStagedPoolRow), { now: NOW + 3600 }), m = scorePoolGraph(metrics.get(USDC_ID)!);
      expect([merged.mergedCount, wb.pools[0]!.qualityMultiplier, m.qualityAdjustedTvl, m.effectiveTvl, m.totalTvlForBalance, m.lockedLiqWeightedSum / m.totalTvlForLocked]).toEqual([1, 0.85, 76_026, 76_026, 1e6, 0.8]);
      expect(m.topPools[0]).toMatchObject({ source, symbol, extra: { balanceRatio: 0.2, lockedLiquidityPct: 80, pairQuality: 1, qualityAdjustedTvl: 76_026, effectiveTvl: 76_026, measurement: { balanceMeasured: true, decayed: false } } });
      m.volumeAvailability = summarizeRetainedPoolVolume(m.topPools.map((p) => ({ reading: p.volumeReading, tvlUsd: p.tvlUsd })), { asOfSec: NOW + 3600, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC }).volumeAvailability; results.push(m);
    }
    const base = results[0]!; expect(computeLiquidityScore(base, 50, 1e9).score).not.toBeNull();
    for (const m of results.slice(1)) expect([m.stressWeightedSum, computeLiquidityScore(m, 50, 1e9)]).toEqual([base.stressWeightedSum, computeLiquidityScore(base, 50, 1e9)]);
  });

  it("never writes back a row the merge itself backfilled", async () => {
    setClock(NOW); const metrics = usdcMetrics(makeWritebackPoolEntry()), before = writebackAtNow(metrics); const { result: merged } = await runMerge([staged({ pool_id: BACKFILLED_POOL, stablecoin_id: USDC_ID, source: "cg_onchain", chain: "base", price_usd: null, refreshed_at: NOW - 48 * 3600, discovered_at: NOW - 96 * 3600 })], { metrics });
    expect([merged.mergedCount, metrics.get(USDC_ID)?.pools.find((p) => p.poolId === BACKFILLED_POOL)?.extra?.measurement?.decayed, before.pools.map((p) => p.poolId), writebackAtNow(metrics).pools.map((p) => p.poolId)]).toEqual([1, true, [`ethereum:${CURVE_POOL}`], [`ethereum:${CURVE_POOL}`]]);
  });
});
