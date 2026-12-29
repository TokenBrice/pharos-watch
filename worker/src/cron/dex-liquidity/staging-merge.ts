import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { isReviewedYouvesPoolAddress } from "../dex-discovery/crawl-tezos-pools";
import type { StagedPool } from "../dex-discovery/types";
import { CHAIN_META } from "@shared/types/chain-identity";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { canonicalExitRouteAssetKey, canonicalExitRouteChain, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { CG_POOL_VALUE_MIN_RESERVE_USD, isCgPoolRetirement } from "../dex-discovery/coingecko-pool-value";
import {
  CG_POOL_REVIEW_VERSION,
  DEX_UNREAD_VOLUME_CANDIDATES_MAX_ENTRIES,
  TEZOS_POOL_IDENTITY_REVIEW_VERSION,
  DIRECT_POOL_REVIEW_VERSION,
  REVIEWED_DIRECT_POOL_TYPE_PATTERN,
  STAGED_POOL_CONFIDENCE_HORIZON_HOURS,
  STAGED_POOL_FRESH_HOURS,
  STAGED_POOL_MAX_TVL_USD,
  stagedPoolConfidence,
  stagedPoolMaturityDays,
  type DexUnreadVolumeCandidate,
} from "../dex-discovery/types";
import { CG_ONCHAIN_MIN_RESERVE_USD } from "../../lib/coingecko-onchain";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD, isBlockedDexId, isSharedExchangeBalance } from "../../lib/dex-cron-constants";
import { DIRECT_API_POOL_MIN_TVL_USD } from "../../lib/dex-api-pool-shaping";
import { QUALITY_MULTIPLIERS, STAGED_POOL_PRICE_MAX_AGE_HOURS } from "../../lib/dex-cron-constants";
import { coerceFiniteNumber, readRecord } from "@shared/lib/type-guards";
import type { PriceValidationReferences } from "../../lib/price-validation";
import { mergeCgPools, mergeGtPools } from "./fetch-crawlers";
import { buildCgTickerPriceObservations } from "./coingecko-tickers-shared";
import type { AuthoritativeStagedPoolConfirmationIndex } from "./orchestrator-phases/authoritative";
import { classifyCgPool } from "../../lib/dex-market-primitives/coingecko-onchain-shared";
import { parsePoolSymbols } from "./pool-helpers";
import { getGtDexQuality } from "../../lib/dex-market-primitives/pool-normalization";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import type {
  CgNewPool,
  DexPoolVolumeReading,
  DexPriceObs,
  GtNewPool,
  LiquidityFallbackCounters,
  SourcePoolGraph,
  LiquidityPoolSourceFamily,
  PoolEntry,
} from "./types";
import {
  buildDexPriceObservationIdentity,
  buildPoolIdentity,
  createKnownPoolIdentityIndex,
  buildConcentratedFeeTierPairKey,
  getIdentityDedupReason,
  matchConcentratedFeeTier,
  parseTrailingFeePips,
  resolvePairViewPoolId,
  registerKnownPoolExactStablecoin,
  registerKnownPoolIdentity,
  type ConcentratedFeeTierIndex,
  type KnownPoolIdentityIndex,
} from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { attachEvmV2CandidateToRetainedPool, buildEvmV2ExecutionCandidate } from "./constant-product-v2";
import { resolveRegistryPools, sourceTier, type RegistryPoolView } from "./registry-resolver";
import {
  getHorizonValuationAt, getRegistryCurveOverlap, getRegistryPriceObservedAt, hasVerifiedRegistryReserves, isCurveWriteback, isPancakeV3Writeback,
} from "./registry-writeback-evidence";
import {
  DEX_LIQUIDITY_POOL_MIN_TVL_USD,
  DEX_VOLUME_TRADE_VERIFIED_ZERO_SOURCES,
  isPoolBelowReserveFloor,
  type ReadonlyBelowFloorReserveMap,
} from "./constants";
import { retainedPoolVolumeSanityRejection, type PoolVolumeMode } from "../../lib/dex-market-primitives/pool-volume-sanity";
import { isDeadPool } from "./scoring-helpers";
import { buildChainAddressKey } from "../../lib/dex-liquidity-token-resolution";
import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC, classifyDexPoolVolumeObservation } from "@shared/lib/dex-volume-availability";
import { buildStagedPoolWriteback, type StagedPoolWriteback } from "./staged-pool-writeback";
import { captureObservedPoolPrices } from "./price-refresh";

export interface StagedPoolRow {
  pool_id: string;
  stablecoin_id: string;
  source: StagedPool["source"];
  chain: string;
  protocol: string;
  dex_id: string | null;
  symbol: string;
  tvl_usd: number | null;
  volume_24h: number | null;
  quality_multiplier: number | null;
  pool_type: string | null;
  fee_tier: number | null;
  balance_ratio: number | null;
  is_stable: number | boolean | null;
  base_token: string | null;
  quote_token: string | null;
  quote_symbol: string | null;
  price_usd: number | null;
  locked_liq_pct: number | null;
  raw_json: string | null;
  discovered_at: number;
  refreshed_at: number;
}

export type StagedPoolSkipReason =
  | "unknown_source"
  | "future_observation"
  | "blocked_dex"
  | "malformed_identity"
  | "unreviewed_direct_value"
  | "shared_exchange_balance"
  | "unvalued_reserve"
  | "invalid_tvl"
  | "below_reserve_floor"
  | "invalid_price"
  | "stale_confidence_zero"
  | "large_pool_low_volume"
  | "legacy_lowercase_identity_superseded"
  | "authoritative_confirmation_missing"
  | "duplicate_exact_identity"
  | "duplicate_unique_derived_identity"
  | "duplicate_optional_wildcard_identity";

export interface StagedPoolSkipDimension {
  reason: StagedPoolSkipReason;
  protocol: string;
  chain: string;
  count: number;
  threshold?: number;
  conflict?: string;
}

function toBoolean(value: number | boolean | null): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  return null;
}

function toStagedPool(row: StagedPoolRow): StagedPool {
  const refreshedAt = coerceFiniteNumber(row.refreshed_at) ?? 0;
  const horizonMarketClock = row.source === "horizon" ? getHorizonValuationAt(row.raw_json, refreshedAt) : null;
  const poolId = canonicalExitRouteScopedKey(row.chain, row.pool_id);
  // Remembered rows are classed again from the pool name, which carries the fee even
  // where the endpoint omitted it, or else from the stored basis points, so every row
  // of one pool has the current class.
  const reclassified = row.source === "cg_onchain" || row.source === "gecko_terminal"
    ? classifyCgPool({ dexId: row.dex_id ?? row.protocol, poolName: row.symbol }, {
        pool_fee_percentage: row.fee_tier == null || row.symbol.endsWith("%") ? undefined : String(row.fee_tier / 100),
      })
    : null;
  const cgProfile = row.source === "cg_onchain" && row.fee_tier == null ? reclassified : null;
  const withholdTezosRatioPrice = row.source === "tezos" && (
    row.pool_type === "tezos-flat-curve" ||
    (poolId.startsWith("tezos:") && isReviewedYouvesPoolAddress(poolId.slice("tezos:".length)))
  );
  return {
    poolId,
    stablecoinId: row.stablecoin_id,
    source: row.source,
    chain: row.chain,
    protocol: row.protocol,
    dexId: row.dex_id,
    symbol: row.symbol,
    tvlUsd: row.source === "horizon" && horizonMarketClock == null ? null : coerceFiniteNumber(row.tvl_usd),
    volume24h: coerceFiniteNumber(row.volume_24h),
    qualityMultiplier: reclassified?.qualityMultiplier ?? coerceFiniteNumber(row.quality_multiplier),
    poolType: cgProfile?.poolType ?? row.pool_type,
    feeTier: cgProfile?.feePercentage != null
      ? Math.round(cgProfile.feePercentage * 100)
      : coerceFiniteNumber(row.fee_tier),
    balanceRatio: coerceFiniteNumber(row.balance_ratio),
    isStable: toBoolean(row.is_stable),
    baseToken: row.base_token,
    quoteToken: row.quote_token,
    quoteSymbol: row.quote_symbol,
    // Only native V3 and Curve have a dedicated price clock checked by the resolver.
    priceUsd: (row.source === "direct_api" && row.protocol !== "uniswap-v3" && row.protocol !== "curve") ||
      (row.source === "horizon" && horizonMarketClock == null) || withholdTezosRatioPrice
      ? null
      : coerceFiniteNumber(row.price_usd),
    lockedLiqPct: coerceFiniteNumber(row.locked_liq_pct),
    rawJson: row.raw_json ?? null,
    discoveredAt: coerceFiniteNumber(row.discovered_at) ?? 0,
    refreshedAt,
  };
}

/** Pair views must prove both suffixes before a negative observation can apply. */
function belowReserveFloorMeasuredTvl(pool: StagedPool, keys?: ReadonlyBelowFloorReserveMap): number | undefined {
  if (!keys?.size) return undefined;
  const exact = keys.get(pool.poolId);
  if (exact !== undefined) return exact;
  const pairOf = resolvePairViewPoolId(pool.chain, pool.poolId, pool.baseToken, pool.quoteToken);
  if (pairOf) return keys.get(canonicalExitRouteScopedKey(pool.chain, pairOf));
  if (canonicalExitRouteChain(pool.chain) !== "ton") return undefined;
  const { exactPoolKey } = buildPoolIdentity({
    chain: pool.chain, protocol: pool.protocol, poolAddressOrId: pool.poolId, tokenAddresses: [],
  });
  return exactPoolKey != null ? keys.get(exactPoolKey) : undefined;
}

function legacyLowercaseIdentityKey(row: StagedPoolRow): string | null {
  const chain = canonicalExitRouteChain(row.chain);
  if (CHAIN_META[chain]?.type === "evm" || chain === "orderbook") return null;
  return JSON.stringify([
    row.stablecoin_id,
    row.source,
    chain,
    canonicalExitRouteScopedKey(chain, row.pool_id).toLowerCase(),
    row.base_token?.trim().toLowerCase() ?? "",
    row.quote_token?.trim().toLowerCase() ?? "",
  ]);
}

function hasMixedCaseNativeIdentity(row: StagedPoolRow): boolean {
  const values = [canonicalExitRouteScopedKey(row.chain, row.pool_id), row.base_token ?? "", row.quote_token ?? ""];
  return values.some((value) => value !== value.toLowerCase());
}

function collectSupersededLegacyLowercaseRows(rows: readonly (StagedPoolRow | undefined)[], nowSec: number): WeakSet<StagedPoolRow> {
  const correctedByIdentity = new Map<string, number>();
  for (const row of rows) {
    if (!row || row.refreshed_at > nowSec) continue;
    const key = legacyLowercaseIdentityKey(row);
    if (!key || !hasMixedCaseNativeIdentity(row)) continue;
    correctedByIdentity.set(key, Math.max(correctedByIdentity.get(key) ?? Number.NEGATIVE_INFINITY, row.refreshed_at));
  }

  const supersededRows = new WeakSet<StagedPoolRow>();
  for (const row of rows) {
    if (!row) continue;
    const key = legacyLowercaseIdentityKey(row);
    if (!key || hasMixedCaseNativeIdentity(row)) continue;
    if ((correctedByIdentity.get(key) ?? Number.NEGATIVE_INFINITY) > row.refreshed_at) {
      supersededRows.add(row);
    }
  }
  return supersededRows;
}


/**
 * Remembered rows of a multi-token pool can each cover one token pair. Name the
 * physical pool, then keep its whole-pool rows for the coin; when only pair rows
 * exist, keep the largest, a lower bound, instead of summing overlapping pairs.
 * Returns the dropped rows.
 */
function collapsePairViews(observations: StagedPool[], nowSec: number): StagedPool[] {
  const pairViews = new Set<StagedPool>();
  const best = new Map<string, StagedPool>();
  const decayedTvl = (pool: StagedPool) => (pool.tvlUsd ?? 0) * stagedPoolConfidence((nowSec - pool.refreshedAt) / 3600);
  const key = (pool: StagedPool) => `${pool.stablecoinId}\u0000${pool.poolId}`;
  for (const pool of observations) {
    const poolId = resolvePairViewPoolId(pool.chain, pool.poolId, pool.baseToken, pool.quoteToken);
    if (!poolId) continue;
    pool.poolId = canonicalExitRouteScopedKey(pool.chain, poolId);
    pairViews.add(pool);
  }
  if (pairViews.size === 0) return [];
  for (const pool of observations) {
    const kept = best.get(key(pool));
    const whole = !pairViews.has(pool) && decayedTvl(pool) > 0;
    if (whole || !kept || (pairViews.has(kept) && decayedTvl(pool) > decayedTvl(kept))) best.set(key(pool), pool);
  }
  const dropped: StagedPool[] = [];
  removeBlockedRows(observations, (pool) => {
    if (!pairViews.has(pool) || best.get(key(pool)) === pool) return false;
    dropped.push(pool);
    return true;
  });
  return dropped;
}

/**
 * CoinGecko's reading below its reserve floor ends the pool: neither that row nor
 * any older row of it counts, for any coin, unless this run read the pool itself.
 * Returns the dropped rows.
 */
function dropPoolsBelowReserveFloor(observations: StagedPool[], knownPoolIndex: KnownPoolIdentityIndex): StagedPool[] {
  const readAtByPoolId = new Map<string, number>();
  for (const pool of observations) {
    // Older, uncorroborated dust rows are ineligible but cannot erase other observations.
    if (isCgPoolRetirement(pool) && hasReviewVersion(pool, CG_POOL_REVIEW_VERSION)) {
      readAtByPoolId.set(pool.poolId, Math.max(readAtByPoolId.get(pool.poolId) ?? 0, pool.refreshedAt));
    }
  }
  const dropped: StagedPool[] = [];
  removeBlockedRows(observations, (pool) => {
    if (isCgPoolRetirement(pool)) {
      dropped.push(pool);
      return true;
    }
    if (readAtByPoolId.size === 0) return false;
    const pairOf = resolvePairViewPoolId(pool.chain, pool.poolId, pool.baseToken, pool.quoteToken);
    const poolId = pairOf ? canonicalExitRouteScopedKey(pool.chain, pairOf) : pool.poolId;
    const superseded = pool.refreshedAt <= (readAtByPoolId.get(poolId) ?? Number.NEGATIVE_INFINITY) && !knownPoolIndex.exactKeys.has(poolId);
    if (!superseded) return false;
    dropped.push(pool);
    return true;
  });
  return dropped;
}

function pushPool<T>(poolMap: Map<string, T[]>, stablecoinId: string, pool: T): void {
  const existing = poolMap.get(stablecoinId) ?? [];
  existing.push(pool);
  poolMap.set(stablecoinId, existing);
}

function getStablecoinIdentityIndex(
  indexes: Map<string, KnownPoolIdentityIndex>,
  stablecoinId: string,
): KnownPoolIdentityIndex {
  const existing = indexes.get(stablecoinId);
  if (existing) return existing;
  const created = createKnownPoolIdentityIndex();
  indexes.set(stablecoinId, created);
  return created;
}

type StagedPoolIdentity = ReturnType<typeof buildPoolIdentity>;

function retainedPoolKey(stablecoinId: string, exactPoolKey: string): string {
  return `${stablecoinId}\u0000${exactPoolKey}`;
}

interface UnreadLivePoolTarget {
  stablecoinId: string;
  pool: PoolEntry;
}

function comparePhysicalVolumeCandidate(
  a: { source: StagedPool["source"]; observedAt: number },
  b: { source: StagedPool["source"]; observedAt: number },
  nowSec: number,
): number {
  const aFresh = nowSec - a.observedAt <= STAGED_POOL_FRESH_HOURS * 3600 ? 0 : 1;
  const bFresh = nowSec - b.observedAt <= STAGED_POOL_FRESH_HOURS * 3600 ? 0 : 1;
  if (aFresh !== bFresh) return aFresh - bFresh;
  const aTier = sourceTier(a.source);
  const bTier = sourceTier(b.source);
  if (aTier !== bTier) return aTier - bTier;
  if (a.observedAt !== b.observedAt) return b.observedAt - a.observedAt;
  return a.source < b.source ? -1 : a.source > b.source ? 1 : 0;
}

/**
 * Register every live-lane pool's exact identity for its coin and return the
 * pools that carry no 24h volume, keyed by physical exact pool key across all
 * coins sharing that pool, so an in-window registry reading stored under any
 * coin attribution can hand them its reading.
 */
function registerRetainedPoolExactStablecoins(
  knownPoolIndex: KnownPoolIdentityIndex,
  metrics: Map<string, SourcePoolGraph>,
): Map<string, UnreadLivePoolTarget[]> {
  const unreadLivePools = new Map<string, UnreadLivePoolTarget[]>();
  const seenTargets = new Set<string>();
  for (const [stablecoinId, metric] of metrics) {
    for (const pool of metric.pools ?? []) {
      const identity = buildPoolIdentity({
        chain: pool.chain,
        protocol: pool.project,
        poolAddressOrId: pool.poolId,
        tokenAddresses: [],
      });
      if (identity.exactPoolKey) knownPoolIndex.exactKeys.add(identity.exactPoolKey);
      registerKnownPoolExactStablecoin(knownPoolIndex, identity, stablecoinId);
      const reading = pool.volumeReading;
      if (identity.exactPoolKey && reading?.volume24hUsd == null) {
        const dedupeKey = retainedPoolKey(stablecoinId, identity.exactPoolKey);
        if (seenTargets.has(dedupeKey)) continue;
        seenTargets.add(dedupeKey);
        const targets = unreadLivePools.get(identity.exactPoolKey);
        if (targets) targets.push({ stablecoinId, pool });
        else unreadLivePools.set(identity.exactPoolKey, [{ stablecoinId, pool }]);
      }
    }
  }
  return unreadLivePools;
}

/**
 * Chains on which CoinGecko Onchain demonstrably indexes trades: at least one
 * registry row from a DEX_VOLUME_TRADE_VERIFIED_ZERO_SOURCES source on the chain
 * carries a positive 24h volume observed inside the admission window. CoinGecko
 * also publishes explicit zero volume with zero buys and sells for networks it
 * lists but does not index (Hydration on 2026-09-28: 15 of 15 rows zero while
 * DeFiLlama reported $3.3M of weekly volume), and such a zero is not evidence of
 * a pool that did not trade.
 */
/**
 * Views that carry the dead-pool signature and clear the dead-pool floor but sit
 * on a chain where CoinGecko Onchain shows no traded pool (so they are kept),
 * by canonical chain: pool count and decayed TVL. Run metadata only.
 */
export type DeadPoolUnindexedChainSkips = Record<string, { poolCount: number; tvlUsd: number }>;

function collectTradeIndexedChains(rows: readonly StagedPool[], nowSec: number): Set<string> {
  const chains = new Set<string>();
  for (const row of rows) {
    if (
      DEX_VOLUME_TRADE_VERIFIED_ZERO_SOURCES[row.source] === true &&
      row.volume24h != null && row.volume24h > 0 &&
      row.refreshedAt <= nowSec && nowSec - row.refreshedAt <= DEX_VOLUME_OBSERVATION_MAX_AGE_SEC
    ) {
      chains.add(canonicalExitRouteChain(row.chain));
    }
  }
  return chains;
}

/**
 * Liquidity v6.92 dead-pool signature of a resolved view, before the chain gate:
 * its 24h reading row (a usable reading, per the resolver) is a zero from a
 * DEX_VOLUME_TRADE_VERIFIED_ZERO_SOURCES source, the view's own coin owns one leg,
 * and no other leg is a tracked stablecoin deployment on the chain
 * (`trackedDeployments` is the pipeline's chain-address → stablecoin index).
 * Missing token identity or an unmapped own leg proves nothing, so the signature
 * is withheld. The caller signs only on chains in collectTradeIndexedChains.
 */
function hasDeadPoolSignature(view: RegistryPoolView, trackedDeployments: ReadonlyMap<string, string>): boolean {
  const row = view.volume;
  if (row?.volume24h !== 0 || DEX_VOLUME_TRADE_VERIFIED_ZERO_SOURCES[row.source] !== true) return false;
  const { chain, baseToken, quoteToken } = view.metadata;
  if (!baseToken || !quoteToken) return false;
  const legIds = [baseToken, quoteToken].map((token) => trackedDeployments.get(buildChainAddressKey(chain, token)));
  const ownLeg = legIds.indexOf(view.stablecoinId);
  return ownLeg >= 0 && legIds.every((id, index) => index === ownLeg || id === undefined);
}

/** The resolver's volume row as a raw DEC-19 reading, never scaled by TVL decay. */
function buildRegistryVolumeReading(view: RegistryPoolView, deadPoolSignature: boolean): DexPoolVolumeReading {
  return {
    volume24hUsd: view.volume?.volume24h ?? null,
    volume7dUsd: null,
    observedAtSec: view.volumeObservedAt,
    ...(deadPoolSignature ? { deadPoolSignature: true } : {}),
  };
}

/** Whether scoring will count this 24h reading at the merge clock. */
function isMeasuredReading(reading: DexPoolVolumeReading, nowSec: number): boolean {
  return classifyDexPoolVolumeObservation(
    { volumeUsd: reading.volume24hUsd, observedAtSec: reading.observedAtSec },
    { asOfSec: nowSec, maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC },
  ) === "measured";
}

/** The dead-pool predicate evaluated at the merge clock, as scoring will evaluate it. */
function isDeadRegistryPool(reading: DexPoolVolumeReading, tvlUsd: number, nowSec: number): boolean {
  return isDeadPool({ tvlUsd, volumeUsd1d: isMeasuredReading(reading, nowSec) ? reading.volume24hUsd : null, volumeReading: reading });
}

interface StagedPoolEntry {
  dexId: string;
  poolType: string;
  qualityMultiplier: number;
  identity: StagedPoolIdentity;
  feeTierPairKey: string | null;
  feePips: number | null;
  confidence: number;
}

/** Limits offline replay to eligible substitutes for removed stage identities. */
export type ReplayPoolAdmission = (pool: StagedPool, entry: StagedPoolEntry, counts: StagedPoolIdentityCounts) => boolean;

interface StagedPoolIdentityCounts {
  derived: Map<string, number>;
  wildcard: Map<string, number>;
  feeTier: Map<string, number>;
}

function poolIdentityRegistrationKey(identity: StagedPoolIdentity): string {
  return JSON.stringify([identity.exactPoolKey, identity.derivedMatchKey, identity.optionalWildcardKey]);
}

function resolveStagedPoolProfile(stagedPool: StagedPool): {
  dexId: string;
  poolType: string;
  qualityMultiplier: number;
} {
  const dexId = stagedPool.dexId ?? stagedPool.protocol;

  if (stagedPool.qualityMultiplier != null && stagedPool.poolType != null) {
    return {
      dexId,
      poolType: stagedPool.poolType,
      qualityMultiplier: stagedPool.qualityMultiplier,
    };
  }

  if (stagedPool.source === "cg_tickers") {
    return {
      dexId,
      poolType: stagedPool.poolType ?? "orderbook",
      qualityMultiplier: stagedPool.qualityMultiplier ?? QUALITY_MULTIPLIERS["orderbook"]!,
    };
  }

  if (stagedPool.source === "cg_onchain" && stagedPool.feeTier != null) {
    if (stagedPool.feeTier <= 1) {
      return {
        dexId,
        poolType: stagedPool.poolType ?? "cg-cl-1bp",
        qualityMultiplier: QUALITY_MULTIPLIERS["uniswap-v3-1bp"]!,
      };
    }
    if (stagedPool.feeTier <= 5) {
      return {
        dexId,
        poolType: stagedPool.poolType ?? "cg-cl-5bp",
        qualityMultiplier: QUALITY_MULTIPLIERS["uniswap-v3-5bp"]!,
      };
    }
    if (stagedPool.feeTier <= 30) {
      return {
        dexId,
        poolType: stagedPool.poolType ?? "cg-cl-30bp",
        qualityMultiplier: QUALITY_MULTIPLIERS["uniswap-v3-30bp"]!,
      };
    }
  }

  return {
    dexId,
    poolType: stagedPool.poolType ?? (stagedPool.isStable ? "stable" : "amm"),
    qualityMultiplier: stagedPool.qualityMultiplier ?? getGtDexQuality(dexId),
  };
}

function hasReviewVersion(pool: StagedPool, version: string): boolean {
  try {
    return readRecord(JSON.parse(pool.rawJson ?? "null"))?.identityReviewVersion === version;
  } catch {
    return false;
  }
}

function hasUnreviewedPoolIdentity(pool: StagedPool): boolean {
  const expectedVersion = pool.source === "tezos"
    ? TEZOS_POOL_IDENTITY_REVIEW_VERSION
    : pool.source === "direct_api" && REVIEWED_DIRECT_POOL_TYPE_PATTERN.test(pool.poolType ?? "")
      ? DIRECT_POOL_REVIEW_VERSION
      : null;
  return expectedVersion != null && !hasReviewVersion(pool, expectedVersion);
}

/** A large CoinGecko row from before the v7.68 value read counts for the one day in which discovery reads it again. */
function isUnvaluedReserve(pool: StagedPool, nowSec: number): boolean {
  return pool.source === "cg_onchain" && (pool.tvlUsd ?? 0) >= CG_POOL_VALUE_MIN_RESERVE_USD &&
    nowSec - pool.refreshedAt > STAGED_POOL_FRESH_HOURS * 3600 && !hasReviewVersion(pool, CG_POOL_REVIEW_VERSION);
}

function hasInvalidTvl(stagedPool: StagedPool): boolean {
  return (
    stagedPool.tvlUsd == null ||
    !Number.isFinite(stagedPool.tvlUsd) ||
    stagedPool.tvlUsd < 0 ||
    stagedPool.tvlUsd > STAGED_POOL_MAX_TVL_USD
  );
}

function hasInvalidPrice(pool: StagedPool, references?: PriceValidationReferences): boolean {
  return pool.priceUsd != null && pool.priceUsd > 0 &&
    !isPlausibleDexObservationPrice(pool.stablecoinId, pool.priceUsd, references);
}

// The label rejects its own observation. Require a physical identity before
// letting it suppress a different provider's report of the same pool.
function identifiesBlockedPool(pool: StagedPool, label: string | null): boolean {
  if (!label || !isBlockedDexId(label)) return false;
  const slug = label.trim().toLowerCase();
  const chain = canonicalExitRouteChain(pool.chain);
  const address = pool.poolId.slice(chain.length + 1);
  if (slug === "near-intents") return chain === "near" && address === "intents.near";
  if (slug.startsWith("balancer-v3-") && slug !== `balancer-v3-${chain}`) return false;
  return CHAIN_META[chain]?.type === "evm" && canonicalEvmAddress(address, { allowZero: false }) !== null;
}

function removeBlockedRows<T>(rows: T[], blocked: (row: T) => boolean): void {
  let kept = 0;
  for (const row of rows) {
    if (!blocked(row)) rows[kept++] = row;
  }
  rows.length = kept;
}

function buildStagedPoolEntry(stagedPool: StagedPool, nowSec: number, nativeV3FeePips?: number | null): StagedPoolEntry {
  const profile = resolveStagedPoolProfile(stagedPool);
  // Orderbook ids retain their prefix so downstream exact-key detection can
  // distinguish them from legacy exchange-only rows.
  const poolAddressOrId =
    stagedPool.chain === "orderbook"
      ? stagedPool.poolId
      : stagedPool.poolId.includes(":")
        ? stagedPool.poolId.split(":").slice(1).join(":")
        : stagedPool.poolId;
  const identity = buildPoolIdentity({
    chain: stagedPool.chain,
    protocol: profile.dexId,
    poolAddressOrId,
    tokenAddresses: [stagedPool.baseToken ?? "", stagedPool.quoteToken ?? ""],
    poolType: profile.poolType,
    feeTierBps: stagedPool.feeTier,
    isStable: stagedPool.isStable,
  });
  const ageHours = (nowSec - stagedPool.refreshedAt) / 3600;
  const tokens = [stagedPool.baseToken ?? "", stagedPool.quoteToken ?? ""];
  const feeTierPairKey = buildConcentratedFeeTierPairKey(stagedPool.chain, stagedPool.dexId ?? "", tokens);
  // Never recover exact pips from rounded basis points (0.049% -> 5).
  const feePips = nativeV3FeePips ?? parseTrailingFeePips(stagedPool.symbol);

  return {
    dexId: profile.dexId,
    poolType: profile.poolType,
    qualityMultiplier: profile.qualityMultiplier,
    identity,
    feeTierPairKey,
    feePips,
    confidence: stagedPoolConfidence(ageHours),
  };
}

function stagedFeeTierKey(entry: StagedPoolEntry): string | null {
  return entry.feeTierPairKey && entry.feePips ? `${entry.feeTierPairKey}|${entry.feePips}` : null;
}

function incrementStagedIdentityCounts(
  countsByStablecoin: Map<string, StagedPoolIdentityCounts>,
  stablecoinId: string,
  entry: StagedPoolEntry,
): void {
  const { identity } = entry;
  const counts = countsByStablecoin.get(stablecoinId) ?? {
    derived: new Map<string, number>(),
    wildcard: new Map<string, number>(),
    feeTier: new Map<string, number>(),
  };
  const feeTierKey = stagedFeeTierKey(entry);
  if (feeTierKey) counts.feeTier.set(feeTierKey, (counts.feeTier.get(feeTierKey) ?? 0) + 1);
  if (identity.derivedMatchKey) {
    counts.derived.set(identity.derivedMatchKey, (counts.derived.get(identity.derivedMatchKey) ?? 0) + 1);
  }
  if (identity.optionalWildcardKey) {
    counts.wildcard.set(identity.optionalWildcardKey, (counts.wildcard.get(identity.optionalWildcardKey) ?? 0) + 1);
  }
  countsByStablecoin.set(stablecoinId, counts);
}

function requiresAuthoritativeProtocolConfirmation(
  authoritativeConfirmation: AuthoritativeStagedPoolConfirmationIndex | undefined,
  protocol: string,
  chain: string,
  poolType: string,
  dexId: string,
  tvlUsd: number | null,
): boolean {
  if (!authoritativeConfirmation) return false;
  // Every direct-API census drops pools under DIRECT_API_POOL_MIN_TVL_USD before
  // it is ever read, so a smaller staged pool is outside the census's reach and
  // can never be confirmed. Demanding confirmation there deletes real liquidity
  // for exactly the assets whose only pools sit below the direct-source floor.
  if (tvlUsd == null || tvlUsd < DIRECT_API_POOL_MIN_TVL_USD) return false;
  const familyDescriptor = `${dexId} ${poolType}`.toLowerCase();
  // Judged row by row before resolution, in `isUnconfirmedPancakeSwapV3Row`.
  if (protocol === "pancakeswap") return false;
  if (protocol === "aerodrome") {
    // The protocol-native fetcher covers Slipstream only. Do not let a clean
    // concentrated-liquidity inventory veto classic v2 pools that are outside
    // that source's declared family; those remain eligible through exact-id
    // staged discovery. Slipstream claims still require exact confirmation.
    if (!/(slipstream|concentrated|\bclmm\b|\bcg-cl-)/.test(familyDescriptor)) return false;
  }
  const enforcedChains = authoritativeConfirmation.enforcedChainsByProtocol.get(protocol);
  return enforcedChains?.has(chain.toLowerCase()) ?? false;
}

/**
 * A remembered PancakeSwap v3 row that this run's census does not list. The
 * census covers only what its own fetcher writes, and it drops the row before
 * the resolver ranks sources, so another provider's reading of the pool counts.
 */
function isUnconfirmedPancakeSwapV3Row(
  pool: StagedPool,
  confirmation: AuthoritativeStagedPoolConfirmationIndex | undefined,
): boolean {
  return isPancakeV3Writeback(pool) &&
    pool.tvlUsd != null && pool.tvlUsd >= DIRECT_API_POOL_MIN_TVL_USD &&
    confirmation?.enforcedChainsByProtocol.get("pancakeswap")?.has(canonicalExitRouteChain(pool.chain)) === true &&
    confirmation.confirmedExactKeysByProtocol.get("pancakeswap")?.has(pool.poolId) !== true;
}

function incrementSkipDimension(
  dimensions: Map<string, StagedPoolSkipDimension>,
  reason: StagedPoolSkipReason,
  input: Pick<StagedPool, "protocol" | "chain"> | Pick<StagedPoolRow, "protocol" | "chain"> | null,
  details?: { threshold?: number; conflict?: string },
): void {
  const protocol = (input?.protocol || "unknown").toLowerCase();
  const chain = (input?.chain || "unknown").toLowerCase();
  const key = JSON.stringify({ reason, protocol, chain, threshold: details?.threshold, conflict: details?.conflict });
  const existing = dimensions.get(key);
  if (existing) {
    existing.count++;
    return;
  }
  dimensions.set(key, {
    reason,
    protocol,
    chain,
    count: 1,
    ...(details?.threshold != null ? { threshold: details.threshold } : {}),
    ...(details?.conflict ? { conflict: details.conflict } : {}),
  });
}

// Exhaustive staged-source → published source-family mapping: adding a staged
// source without a row fails this record's type. `dl` and `direct_api` rows are
// this repo's own live-lane write-back, so they map to their own family.
// D1 may contain other strings. Quarantine them before resolving any views.
const STAGED_SOURCE_FAMILY: Record<StagedPool["source"], LiquidityPoolSourceFamily> = {
  dl: "dl",
  direct_api: "direct_api",
  cg_onchain: "cg_onchain",
  gecko_terminal: "gecko_terminal",
  dexscreener: "dexscreener",
  cg_tickers: "cg_tickers",
  horizon: "horizon",
  aquarius: "aquarius",
  tezos: "tezos",
  "icon-balanced": "icon-balanced",
  "kava-swap": "kava-swap",
  "osmosis-sqs": "osmosis-sqs",
  "noble-swap": "noble-swap",
  sundaeswap: "sundaeswap",
};

/**
 * Read staged pools from dex_pool_registry that refreshed within
 * STAGED_POOL_CONFIDENCE_HORIZON_HOURS, convert to pool entries with confidence
 * decay and defaults, and merge into existing metrics. The horizon is inventory
 * memory only: price evidence is separately pinned to
 * STAGED_POOL_PRICE_MAX_AGE_HOURS, and volume carries its raw reading plus
 * observation clock so scoring counts it only inside
 * DEX_VOLUME_OBSERVATION_MAX_AGE_SEC (decay applies to TVL, never to flow).
 *
 * Liquidity v6.92: a view carrying the dead-pool signature stages no price
 * observation when its decayed TVL clears the dead-pool floor, and a live-lane
 * pool with no volume reading adopts the reading of the registry view it
 * dedup-skips (same coin, same exact pool id). `trackedDeployments` is the
 * chain-address → stablecoin index that decides whether a counter-token is a
 * tracked deployment. Only chains on which CoinGecko Onchain indexes trades
 * (collectTradeIndexedChains over the rows read here) can carry a signature.
 */
export async function mergeStagedPools(
  db: D1Database,
  metrics: Map<string, SourcePoolGraph>,
  knownPoolIndex: KnownPoolIdentityIndex,
  syncStartSec: number,
  trackedDeployments: ReadonlyMap<string, string>,
  references?: PriceValidationReferences,
  authoritativeConfirmation?: AuthoritativeStagedPoolConfirmationIndex,
  fallbackCounters?: LiquidityFallbackCounters,
  signal?: AbortSignal,
  livePriceObservations?: Map<string, DexPriceObs[]>,
  concentratedFeeTiers?: ConcentratedFeeTierIndex,
  evaluatedAtSecOverride?: number,
  options?: { mode?: PoolVolumeMode; admit?: ReplayPoolAdmission; belowFloorKeys?: ReadonlyBelowFloorReserveMap },
): Promise<{
  stagedWriteback: StagedPoolWriteback;
  observedThisRun: Set<string>;
  mergedCount: number;
  siblingVolumeHandoffs: number;
  skippedCount: number;
  skippedByExactIdentityCount: number;
  skippedByUniqueDerivedIdentityCount: number;
  skippedByOptionalWildcardIdentityCount: number;
  skippedByAuthoritativeProtocolCount: number;
  skipDimensions: StagedPoolSkipDimension[];
  priceObservations: Map<string, DexPriceObs[]>;
  registryEvaluatedAtSec: number;
  registryRowsRead: number;
  registryMultiSourcePools: number;
  registryFamilyBySource: Record<string, number>;
  deadPoolUnindexedChainSkips: DeadPoolUnindexedChainSkips;
  untrackedCounterpartyPoolKeys: Set<string>;
  unreadVolumeCandidates?: DexUnreadVolumeCandidate[];
}> {
  const result = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `SELECT pool_id, stablecoin_id, source, chain, protocol, dex_id, symbol,
                       tvl_usd, volume_24h, quality_multiplier, pool_type, fee_tier, balance_ratio, is_stable,
                       base_token, quote_token, quote_symbol, price_usd, locked_liq_pct,
                       raw_json, discovered_at, refreshed_at
                FROM dex_pool_registry WHERE refreshed_at >= ?`,
        )
        // Fetch a 60s grace beyond the confidence horizon so rows that have just
        // crossed it surface as stagedPoolConfidence === 0 and are recorded under
        // the stale_confidence_zero skip reason instead of silently never
        // appearing. Without the grace the read window and the zero gate align
        // exactly and the guard below is unreachable.
        .bind(syncStartSec - STAGED_POOL_CONFIDENCE_HORIZON_HOURS * 3600 - 60)
        .all<StagedPoolRow>(),
    3,
    signal,
  );
  const replay = options?.admit;
  // Capture only after the SELECT completes: discovery can refresh rows while
  // source staging is in flight. Persist this basis, never recapture at :46.
  const registryEvaluatedAtSec = evaluatedAtSecOverride ?? Math.floor(Date.now() / 1000);
  const rows: Array<StagedPoolRow | undefined> = result.results ?? [];
  const registryRowsRead = rows.length;

  const cgPoolMap = new Map<string, CgNewPool[]>();
  const gtPoolMap = new Map<string, GtNewPool[]>();
  const stagedPriceObs = new Map<string, DexPriceObs[]>();
  let skippedCount = 0;
  let exactIdentitySkipped = 0;
  let uniqueDerivedIdentitySkipped = 0;
  let optionalWildcardIdentitySkipped = 0;
  let authoritativeProtocolSkipped = 0;
  const skipDimensions = new Map<string, StagedPoolSkipDimension>();
  const supersededLegacyLowercaseRows = collectSupersededLegacyLowercaseRows(rows, registryEvaluatedAtSec);
  const stagedIdentityCountsByStablecoin = new Map<string, StagedPoolIdentityCounts>();
  const observations: StagedPool[] = [];
  const blockedPoolIds = new Set<string>();
  const unreviewedDirectPoolIds = new Set<string>();

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    rows[rowIndex] = undefined;
    if (!row) continue;
    if (!Object.prototype.hasOwnProperty.call(STAGED_SOURCE_FAMILY, row.source)) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "unknown_source", row);
      continue;
    }
    if (row.refreshed_at > registryEvaluatedAtSec) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "future_observation", row);
      continue;
    }
    if (supersededLegacyLowercaseRows.has(row)) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "legacy_lowercase_identity_superseded", row);
      continue;
    }
    const stagedPool = toStagedPool(row);
    const belowFloorLiveTvl = belowReserveFloorMeasuredTvl(stagedPool, options?.belowFloorKeys);
    if (isPoolBelowReserveFloor(stagedPool.tvlUsd, belowFloorLiveTvl)) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "below_reserve_floor", stagedPool, {
        threshold: belowFloorLiveTvl! < CG_ONCHAIN_MIN_RESERVE_USD
          ? CG_ONCHAIN_MIN_RESERVE_USD
          : DEX_LIQUIDITY_POOL_MIN_TVL_USD,
      });
      continue;
    }
    if (!stagedPool.poolId || !stagedPool.stablecoinId?.trim() || hasUnreviewedPoolIdentity(stagedPool)) {
      if (stagedPool.source === "direct_api") unreviewedDirectPoolIds.add(stagedPool.poolId);
      skippedCount++;
      incrementSkipDimension(skipDimensions, "malformed_identity", row);
      continue;
    }
    if (isSharedExchangeBalance(stagedPool.chain, stagedPool.dexId)) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "shared_exchange_balance", stagedPool);
      continue;
    }
    if (isUnvaluedReserve(stagedPool, registryEvaluatedAtSec)) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "unvalued_reserve", stagedPool, { threshold: CG_POOL_VALUE_MIN_RESERVE_USD });
      continue;
    }
    const ticker = stagedPool.source === "cg_tickers";
    if (!ticker && hasInvalidTvl(stagedPool)) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "invalid_tvl", stagedPool, { threshold: STAGED_POOL_MAX_TVL_USD });
      continue;
    }
    if (isBlockedDexId(stagedPool.dexId) || isBlockedDexId(stagedPool.protocol)) {
      const ageHours = (registryEvaluatedAtSec - stagedPool.refreshedAt) / 3600;
      if (!ticker && stagedPoolConfidence(ageHours) > 0 && !hasInvalidPrice(stagedPool, references) &&
        (identifiesBlockedPool(stagedPool, stagedPool.dexId) || identifiesBlockedPool(stagedPool, stagedPool.protocol))) {
        blockedPoolIds.add(stagedPool.poolId);
      }
      skippedCount++;
      incrementSkipDimension(skipDimensions, "blocked_dex", stagedPool);
      continue;
    }
    // Tickers are price-only, including pre-cutover rows with synthetic TVL.
    // Never enter the pool resolver, volume totals, caps, coverage or routes.
    if (ticker) {
      if (registryEvaluatedAtSec - stagedPool.refreshedAt <= STAGED_POOL_PRICE_MAX_AGE_HOURS * 3600) {
        const priceEvidence = buildCgTickerPriceObservations(stagedPool.stablecoinId, [{
          exchangeId: stagedPool.dexId ?? stagedPool.protocol,
          exchangeName: stagedPool.protocol,
          volumeUsd: stagedPool.volume24h ?? 0,
          priceUsd: stagedPool.priceUsd ?? 0,
          observedAt: stagedPool.refreshedAt,
        }], references);
        if (priceEvidence.length > 0) {
          const existing = stagedPriceObs.get(stagedPool.stablecoinId) ?? [];
          existing.push(...priceEvidence);
          stagedPriceObs.set(stagedPool.stablecoinId, existing);
        }
      }
      continue;
    }
    observations.push(stagedPool);
  }
  rows.length = 0;
  // Without this run's own read, another provider's row for a pool whose direct
  // value was never bounded can be just as inflated, so the whole pool waits.
  if (unreviewedDirectPoolIds.size) {
    removeBlockedRows(observations, (pool) => {
      if (!unreviewedDirectPoolIds.has(pool.poolId) || knownPoolIndex.exactKeys.has(pool.poolId)) return false;
      skippedCount++;
      incrementSkipDimension(skipDimensions, "unreviewed_direct_value", pool);
      return true;
    });
  }
  // A higher-trust alias can hide the blocked slug. Match only the same chain-scoped ID, across assets and sources.
  if (blockedPoolIds.size) {
    removeBlockedRows(observations, (pool) => {
      if (!blockedPoolIds.has(pool.poolId)) return false;
      skippedCount++;
      incrementSkipDimension(skipDimensions, "blocked_dex", pool);
      return true;
    });
    // Replay holds already-admitted stage pools fixed. Only a proposed backfill faces the registry again.
    if (!replay) {
      for (const [id, graph] of metrics) {
        const before = graph.pools.length;
        if (!before) continue;
        removeBlockedRows(graph.pools, (pool) => blockedPoolIds.has(canonicalExitRouteScopedKey(pool.chain, pool.poolId)));
        if (fallbackCounters) fallbackCounters.retainedExclusionBlockedDex += before - graph.pools.length;
        if (!graph.pools.length) metrics.delete(id);
      }
      for (const [id, prices] of livePriceObservations ?? []) {
        if (!prices.length) continue;
        removeBlockedRows(prices, (price) =>
          !!price.poolKey && blockedPoolIds.has(canonicalExitRouteScopedKey(price.chain, price.poolKey)));
        if (!prices.length) livePriceObservations?.delete(id);
      }
    }
  }
  // Backfilled registry rows must retain their original clocks and provenance.
  const stagedWriteback = buildStagedPoolWriteback(metrics, syncStartSec, registryEvaluatedAtSec);
  const observedThisRun = captureObservedPoolPrices({ metrics, priceObservations: livePriceObservations }, syncStartSec);
  const unreadLivePools = registerRetainedPoolExactStablecoins(knownPoolIndex, metrics);
  const tradeIndexedChains = collectTradeIndexedChains(observations, registryEvaluatedAtSec);
  for (const pool of dropPoolsBelowReserveFloor(observations, knownPoolIndex)) {
    skippedCount++;
    incrementSkipDimension(skipDimensions, "below_reserve_floor", pool, { threshold: CG_ONCHAIN_MIN_RESERVE_USD });
  }
  for (const pool of collapsePairViews(observations, registryEvaluatedAtSec)) {
    skippedCount++;
    exactIdentitySkipped++;
    incrementSkipDimension(skipDimensions, "duplicate_exact_identity", pool, { conflict: "pair_view" });
  }
  removeBlockedRows(observations, (pool) => {
    if (!isUnconfirmedPancakeSwapV3Row(pool, authoritativeConfirmation)) return false;
    skippedCount++;
    authoritativeProtocolSkipped++;
    incrementSkipDimension(skipDimensions, "authoritative_confirmation_missing", pool);
    return true;
  });
  const freshPositiveCgOnchainPoolKeys = new Set<string>();
  for (const obs of observations) {
    if (
      obs.source === "cg_onchain" &&
      obs.volume24h != null &&
      obs.volume24h > 0 &&
      obs.refreshedAt <= registryEvaluatedAtSec &&
      registryEvaluatedAtSec - obs.refreshedAt <= STAGED_POOL_FRESH_HOURS * 3600
    ) {
      const { exactPoolKey } = buildStagedPoolEntry(obs, registryEvaluatedAtSec).identity;
      if (exactPoolKey) freshPositiveCgOnchainPoolKeys.add(exactPoolKey);
    }
  }
  const views: Array<RegistryPoolView | undefined> = resolveRegistryPools(observations, registryEvaluatedAtSec);
  observations.length = 0;
  let registryMultiSourcePools = 0;
  const registryFamilyBySource: Record<string, number> = {};
  const deadPoolUnindexedChainSkips: DeadPoolUnindexedChainSkips = {};
  for (const view of views) {
    if (!view) continue;
    if (view.sources.length >= 2) registryMultiSourcePools++;
    registryFamilyBySource[view.value.source] = (registryFamilyBySource[view.value.source] ?? 0) + 1;
    const stagedPool = { ...view.value, ...view.metadata, discoveredAt: view.discoveredAt };
    const entry = buildStagedPoolEntry(stagedPool, registryEvaluatedAtSec, view.nativeV3FeePips);
    if (entry.confidence <= 0) continue;
    incrementStagedIdentityCounts(stagedIdentityCountsByStablecoin, stagedPool.stablecoinId, entry);
  }
  const acceptedStagedIndexesByStablecoin = new Map<string, KnownPoolIdentityIndex>();
  const acceptedStagedIdentities = new Map<
    string,
    { identity: StagedPoolIdentity; stablecoinIds: Set<string> }
  >();
  const trackedPairPoolKeys = new Set<string>();
  const untrackedPairPoolKeys = new Set<string>();
  /** Registry spelling of an unread live pool whose match key folds case (TON). */
  const casedPoolIdByKey = new Map<string, string>();
  const sameCoinVolumeByTargetKey = new Map<string, { reading: DexPoolVolumeReading; source: StagedPool["source"] }>();
  const physicalVolumeByPoolKey = new Map<
    string,
    { reading: DexPoolVolumeReading; source: StagedPool["source"]; observedAt: number }
  >();

  for (let viewIndex = 0; viewIndex < views.length; viewIndex++) {
    const view = views[viewIndex];
    views[viewIndex] = undefined;
    if (!view) continue;
    const undatedPrice = view.price == null && view.value.priceUsd != null &&
      (isCurveWriteback(view.value) || view.value.source === "direct_api") && getRegistryPriceObservedAt(view.value) == null;
    const stagedPool = {
      ...view.value,
      ...view.metadata,
      discoveredAt: view.discoveredAt,
      priceUsd: view.price?.priceUsd ?? (undatedPrice ? null : view.value.priceUsd),
    };
    // The resolver may pair a trusted value row with a price observed by a
    // different source (e.g. a remembered dl TVL row plus a fresh cg_onchain
    // price). That price keeps the value row's family for pool attribution,
    // but it must never inherit it for price confidence or weight.
    const crossSourcePrice = view.price != null && view.price.source !== view.value.source;

    const entry = buildStagedPoolEntry(stagedPool, registryEvaluatedAtSec, view.nativeV3FeePips);
    // Resolve across sources before limiting recovery. The full registry still supplies
    // trade-indexing evidence, retirement decisions, and ambiguity counts.
    const counts = stagedIdentityCountsByStablecoin.get(stagedPool.stablecoinId);
    const volumeOnly = replay && (!counts || !replay(stagedPool, entry, counts));
    if (volumeOnly && (!entry.identity.exactPoolKey || !unreadLivePools.has(entry.identity.exactPoolKey))) continue;
    const { dexId, poolType, qualityMultiplier, identity, confidence } = entry;
    const priceObservedAt = view.priceObservedAt;
    let priceEligible = !volumeOnly && priceObservedAt != null;
    const normalizedProtocol = normalizeProtocol(stagedPool.protocol || dexId);
    // Preserve the full suffix after the first colon. Orderbook ids and any colon-bearing
    // native ids stay intact. EVM/base58 addresses are colon-free so this is safe.
    const firstColonIndex = stagedPool.poolId.indexOf(":");
    const address = firstColonIndex >= 0 ? stagedPool.poolId.slice(firstColonIndex + 1) : stagedPool.poolId;
    const evmV2ExecutionCandidate = buildEvmV2ExecutionCandidate({
      chain: stagedPool.chain,
      protocol: dexId,
      poolType,
      poolAddress: address,
      tokenAddresses: [stagedPool.baseToken ?? "", stagedPool.quoteToken ?? ""],
      tokenSymbols: parsePoolSymbols(stagedPool.symbol),
    });

    // Compute confidence and adjusted TVL early — needed for price observation gate
    if (confidence === 0) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "stale_confidence_zero", stagedPool, {
        threshold: STAGED_POOL_CONFIDENCE_HORIZON_HOURS,
      });
      continue;
    }

    const adjustedTvl = (stagedPool.tvlUsd ?? 0) * confidence;
    if (hasInvalidPrice(stagedPool, references)) {
      if (crossSourcePrice) {
        // Only the fallback provider's price failed peg-aware sanity. Drop that
        // price and keep the independently selected value row instead of letting
        // one bad observation erase otherwise valid evidence (R8).
        stagedPool.priceUsd = null;
        priceEligible = false;
      } else {
        skippedCount++;
        incrementSkipDimension(skipDimensions, "invalid_price", stagedPool);
        continue;
      }
    }
    const crossSourcePriceProvenance = crossSourcePrice && priceEligible
      ? {
          priceSourceFamily: STAGED_SOURCE_FAMILY[view.price!.source],
          ...(view.price!.tvlUsd != null && Number.isFinite(view.price!.tvlUsd)
            ? { priceEvidenceTvlUsd: view.price!.tvlUsd }
            : {}),
        }
      : undefined;
    if (
      requiresAuthoritativeProtocolConfirmation(
        authoritativeConfirmation,
        normalizedProtocol,
        stagedPool.chain,
        poolType,
        dexId,
        stagedPool.tvlUsd,
      )
    ) {
      const confirmedExactKeys = authoritativeConfirmation?.confirmedExactKeysByProtocol.get(normalizedProtocol);
      const exemptByFreshCgOnchain =
        normalizedProtocol === "orca" &&
        identity.exactPoolKey != null &&
        freshPositiveCgOnchainPoolKeys.has(identity.exactPoolKey);
      if (!exemptByFreshCgOnchain && (!identity.exactPoolKey || !confirmedExactKeys?.has(identity.exactPoolKey))) {
        skippedCount++;
        authoritativeProtocolSkipped++;
        incrementSkipDimension(skipDimensions, "authoritative_confirmation_missing", stagedPool);
        continue;
      }
    }

    // DEC-19: the volume reading is the resolver's volume row as observed —
    // never scaled by the TVL confidence decay. Its observation clock decides at
    // scoring whether it is in-window (measured) or aged (stale, never counted).
    const signatureBeforeChainGate = hasDeadPoolSignature(view, trackedDeployments);
    const viewChain = canonicalExitRouteChain(stagedPool.chain);
    const chainTradeIndexed = tradeIndexedChains.has(viewChain);
    const registryReading = buildRegistryVolumeReading(view, signatureBeforeChainGate && chainTradeIndexed);
    const deadPool = isDeadRegistryPool(registryReading, adjustedTvl, registryEvaluatedAtSec);
    // Scoring applies the large-pool volume floor to decayed TVL, so an aging row
    // would escape it just by shrinking under the size bound. Judge the observed
    // TVL with the reading scoring will admit. The turnover limit stays with
    // scoring: decay only raises that ratio.
    const admittedVolumeUsd = isMeasuredReading(registryReading, registryEvaluatedAtSec) ? registryReading.volume24hUsd : null;
    const reserveVerified = hasVerifiedRegistryReserves(view.value);
    const largePoolLowVolume =
      retainedPoolVolumeSanityRejection(stagedPool.tvlUsd ?? 0, admittedVolumeUsd, {
        reserveVerified, mode: replay ? "replay" : options?.mode,
      }) === "large-pool-low-volume";
    if (
      signatureBeforeChainGate && !chainTradeIndexed &&
      isDeadRegistryPool(buildRegistryVolumeReading(view, true), adjustedTvl, registryEvaluatedAtSec)
    ) {
      // Would be dead but CoinGecko shows no traded pool on the chain: kept, and
      // counted so an indexing regression on a major chain stays visible.
      const skipped = deadPoolUnindexedChainSkips[viewChain] ?? { poolCount: 0, tvlUsd: 0 };
      skipped.poolCount++;
      skipped.tvlUsd += adjustedTvl;
      deadPoolUnindexedChainSkips[viewChain] = skipped;
    }

    // Extract price observations BEFORE dedup check.
    // DL yields pools provide pool metrics but never prices; CG/GT staged pools
    // carry priceUsd. These observations still feed diagnostics and later retained-
    // pool price eligibility, but dex_prices is now rebuilt only from the final
    // retained pool set after dedupe and filtering. A dead pool (v6.92) stages
    // no observation: its reserve-seeded price carries no traded evidence. Nor
    // does a pool the large-pool volume floor rejects (v7.75).
    if (deadPool && priceEligible && stagedPool.priceUsd != null && stagedPool.priceUsd > 0) {
      if (fallbackCounters) fallbackCounters.stagedDeadPoolPriceObservationExcluded++;
    } else if (
      !largePoolLowVolume &&
      // An indexed V3 mark can price its own retained pool. It assumes the
      // counterparty dollar and cannot supply independent evidence to Yields.
      !(view.price?.source === "direct_api" && view.price.protocol === "uniswap-v3") &&
      priceEligible &&
      stagedPool.priceUsd != null &&
      stagedPool.priceUsd > 0 &&
      adjustedTvl >= DEX_PRICE_OBSERVATION_MIN_TVL_USD
    ) {
      const obs = stagedPriceObs.get(stagedPool.stablecoinId) ?? [];
      obs.push({
        price: stagedPool.priceUsd,
        observedAt: priceObservedAt,
        tvl: adjustedTvl,
        chain: stagedPool.chain,
        protocol: dexId,
        ...buildDexPriceObservationIdentity(identity),
        sourceFamily: view.price!.source,
      });
      stagedPriceObs.set(stagedPool.stablecoinId, obs);
    }

    const stagedIdentityCounts = counts ?? {
      derived: new Map<string, number>(),
      wildcard: new Map<string, number>(),
      feeTier: new Map<string, number>(),
    };

    // DefiLlama Uniswap v3 rows carry opaque ids: a unique exact fee tier names
    // the pool for this coin; a conflicting or ambiguous tier vetoes every
    // fee-blind derived match while exact-address dedupe still applies.
    const feeTierEvidence = matchConcentratedFeeTier(
      concentratedFeeTiers, stagedPool.stablecoinId, entry.feeTierPairKey, entry.feePips, identity.exactPoolKey,
    );
    const feeTierVerdict = feeTierEvidence === "match" && stagedIdentityCounts.feeTier.get(stagedFeeTierKey(entry) ?? "") !== 1
      ? "veto"
      : feeTierEvidence;
    const knownIdentityReason = getIdentityDedupReason(
      identity,
      knownPoolIndex,
      {
        derived: identity.derivedMatchKey ? (stagedIdentityCounts.derived.get(identity.derivedMatchKey) ?? 0) : 0,
        wildcard: identity.optionalWildcardKey
          ? (stagedIdentityCounts.wildcard.get(identity.optionalWildcardKey) ?? 0)
          : 0,
      },
      { allowOptionalWildcard: true, stablecoinId: stagedPool.stablecoinId },
    );
    const knownDedupReason = feeTierVerdict === "veto"
      ? (knownIdentityReason === "exact" ? "exact" : null)
      : knownIdentityReason ?? (feeTierVerdict === "match" ? "derived_unique" : null);
    const stagedDedupReason = getIdentityDedupReason(
      identity,
      acceptedStagedIndexesByStablecoin.get(stagedPool.stablecoinId) ?? createKnownPoolIdentityIndex(),
      {
        derived: identity.derivedMatchKey ? (stagedIdentityCounts.derived.get(identity.derivedMatchKey) ?? 0) : 0,
        wildcard: identity.optionalWildcardKey
          ? (stagedIdentityCounts.wildcard.get(identity.optionalWildcardKey) ?? 0)
          : 0,
      },
      { allowOptionalWildcard: true },
    );
    if (identity.exactPoolKey && identity.exactPoolKey !== stagedPool.poolId && unreadLivePools.has(identity.exactPoolKey)) {
      casedPoolIdByKey.set(identity.exactPoolKey, stagedPool.poolId);
    }
    // Track in-window physical-pool volume readings so a fresh reading stored
    // under one coin can hand off to every live-lane coin entry sharing the same
    // physical pool. Never copy another coin's single-leg dead-pool signature.
    // CoinGecko's Solana zero is unproven for a coin it was not admitted for: its
    // balances there outlive a drained pool, so only the coin's own row may use it.
    const unverifiedSolanaZero = viewChain === "solana" && registryReading.volume24hUsd === 0 &&
      view.volume?.source !== "direct_api";
    if (
      identity.exactPoolKey &&
      unreadLivePools.has(identity.exactPoolKey) &&
      view.volume &&
      !unverifiedSolanaZero &&
      registryReading.observedAtSec != null &&
      isMeasuredReading(registryReading, registryEvaluatedAtSec)
    ) {
      const candidate = {
        reading: {
          volume24hUsd: registryReading.volume24hUsd,
          volume7dUsd: null,
          observedAtSec: registryReading.observedAtSec,
        },
        source: view.volume.source,
        observedAt: registryReading.observedAtSec,
      };
      const existing = physicalVolumeByPoolKey.get(identity.exactPoolKey);
      if (
        !existing ||
        comparePhysicalVolumeCandidate(candidate, existing, registryEvaluatedAtSec) < 0
      ) {
        physicalVolumeByPoolKey.set(identity.exactPoolKey, candidate);
      }
    }

    // A sibling can supply only the physical reading above. It cannot add a
    // pool, price, execution target or coin-specific dead-pool signature.
    if (volumeOnly) continue;
    const dedupReason = knownDedupReason ?? stagedDedupReason;
    if (dedupReason) {
      // The live lane already retained this exact pool for this coin. Keep the
      // coin's own measured reading (including any dead-pool signature proven on
      // this coin's legs) before falling back to a sibling coin's reading.
      if (
        knownDedupReason === "exact" &&
        identity.exactPoolKey &&
        view.volume &&
        isMeasuredReading(registryReading, registryEvaluatedAtSec)
      ) {
        const targetKey = retainedPoolKey(stagedPool.stablecoinId, identity.exactPoolKey);
        if (!sameCoinVolumeByTargetKey.has(targetKey)) {
          sameCoinVolumeByTargetKey.set(targetKey, { reading: registryReading, source: view.volume.source });
        }
      }
      if (evmV2ExecutionCandidate) {
        attachEvmV2CandidateToRetainedPool({
          metrics,
          stablecoinId: stagedPool.stablecoinId,
          chain: stagedPool.chain,
          candidate: evmV2ExecutionCandidate,
        });
      }
      skippedCount++;
      if (dedupReason === "exact") exactIdentitySkipped++;
      if (dedupReason === "derived_unique") uniqueDerivedIdentitySkipped++;
      if (dedupReason === "derived_optional_wildcard") optionalWildcardIdentitySkipped++;
      incrementSkipDimension(
        skipDimensions,
        dedupReason === "exact"
          ? "duplicate_exact_identity"
          : dedupReason === "derived_unique"
            ? "duplicate_unique_derived_identity"
            : "duplicate_optional_wildcard_identity",
        stagedPool,
        { conflict: dedupReason },
      );
      continue;
    }
    // Duplicates were handled above, so a live pool still gets this row's volume.
    if (largePoolLowVolume) {
      skippedCount++;
      incrementSkipDimension(skipDimensions, "large_pool_low_volume", stagedPool);
      continue;
    }
    registerKnownPoolIdentity(
      getStablecoinIdentityIndex(acceptedStagedIndexesByStablecoin, stagedPool.stablecoinId),
      identity,
    );
    const registrationKey = poolIdentityRegistrationKey(identity);
    const acceptedIdentity = acceptedStagedIdentities.get(registrationKey);
    if (acceptedIdentity) {
      acceptedIdentity.stablecoinIds.add(stagedPool.stablecoinId);
    } else {
      acceptedStagedIdentities.set(registrationKey, {
        identity,
        stablecoinIds: new Set([stagedPool.stablecoinId]),
      });
    }
    const exactEvmAddress = canonicalEvmAddress(address);
    const baseEvmAddress = canonicalEvmAddress(stagedPool.baseToken);
    const quoteEvmAddress = canonicalEvmAddress(stagedPool.quoteToken);
    if (exactEvmAddress && baseEvmAddress && quoteEvmAddress && baseEvmAddress !== quoteEvmAddress) {
      const canonicalChain = canonicalExitRouteChain(stagedPool.chain);
      const exactPoolKey = canonicalExitRouteAssetKey(canonicalChain, exactEvmAddress);
      const bothTracked =
        trackedDeployments.has(buildChainAddressKey(canonicalChain, baseEvmAddress)) &&
        trackedDeployments.has(buildChainAddressKey(canonicalChain, quoteEvmAddress));
      if (bothTracked) trackedPairPoolKeys.add(exactPoolKey);
      else untrackedPairPoolKeys.add(exactPoolKey);
    }

    const curveOverlap = getRegistryCurveOverlap(view.value);
    const pool: GtNewPool = {
      address,
      chain: stagedPool.chain,
      dexId,
      name: stagedPool.symbol,
      tvlUsd: adjustedTvl,
      ...(curveOverlap ? { curveBasePoolOverlap: { ...curveOverlap, lpLegTvlUsd: curveOverlap.lpLegTvlUsd * confidence } } : {}),
      volume24hUsd: registryReading.volume24hUsd,
      volumeObservedAtSec: registryReading.observedAtSec,
      ...(view.volume && view.volume.source !== stagedPool.source
        ? { volume24hSource: STAGED_SOURCE_FAMILY[view.volume.source] } : {}),
      ...(registryReading.deadPoolSignature ? { volumeDeadPoolSignature: true as const } : {}),
      qualityMultiplier,
      maturityDays: stagedPoolMaturityDays(stagedPool.discoveredAt, registryEvaluatedAtSec),
      poolType,
      // Prices must stay day-fresh even when decayed inventory TVL is older.
      price: priceEligible ? stagedPool.priceUsd ?? 0 : 0,
      priceObservedAt: priceEligible ? priceObservedAt : null,
      symbol: stagedPool.symbol,
      tokenIds: [stagedPool.baseToken, stagedPool.quoteToken].map((token) =>
        token ? trackedDeployments.get(buildChainAddressKey(stagedPool.chain, token)) : undefined),
      sourceFamily: STAGED_SOURCE_FAMILY[stagedPool.source],
      ...(crossSourcePriceProvenance ?? {}),
      balanceRatio: stagedPool.balanceRatio,
      lockedLiquidityPct: stagedPool.lockedLiqPct,
      ...(evmV2ExecutionCandidate ? { evmV2ExecutionCandidate } : {}),
      ...(reserveVerified ? { reserveVerified: true as const } : {}),
      measurement: {
        tvlMeasured: true,
        volumeMeasured: view.volume != null,
        balanceMeasured: stagedPool.balanceRatio != null,
        maturityMeasured: false,
        priceMeasured: priceEligible && stagedPool.priceUsd != null && stagedPool.priceUsd > 0,
        synthetic: false,
        decayed: confidence < 1,
      },
    };
    if (stagedPool.source === "cg_onchain") {
      pushPool(cgPoolMap, stagedPool.stablecoinId, {
        ...pool,
        feePercentage: stagedPool.feeTier ? stagedPool.feeTier / 100 : null,
      });
    } else {
      pushPool(gtPoolMap, stagedPool.stablecoinId, pool);
    }
  }
  views.length = 0;
  freshPositiveCgOnchainPoolKeys.clear();

  // Apply physical-pool volume handoffs to unread live-lane pools, then capture
  // any exact-ID pools still lacking 24h volume into the bounded refresh queue.
  let siblingVolumeHandoffs = 0;
  const unreadVolumeCandidates: DexUnreadVolumeCandidate[] = [];
  for (const [exactPoolKey, targets] of unreadLivePools) {
    const physicalCandidate = physicalVolumeByPoolKey.get(exactPoolKey);
    const remainingTargets: UnreadLivePoolTarget[] = [];
    for (const target of targets) {
      const handedOff =
        sameCoinVolumeByTargetKey.get(retainedPoolKey(target.stablecoinId, exactPoolKey)) ??
        physicalCandidate;
      const reading = handedOff?.reading;
      // DeFiLlama lists a quiet pool with its week and no day. Such a DL row takes
      // only an in-window zero, which no turnover or size guard can act on. Its
      // week keeps its own clock, and the pool never takes the dead-pool signature.
      // Native direct-API pools without 24h volume (e.g. DeDust) are never held to
      // that DL-only zero restriction and accept any in-window reading (positive or zero).
      // Rows without a week also require an in-window reading so an expired
      // (>72h) registry row never overwrites a live pool's clock.
      const priorReading = target.pool.volumeReading;
      const week = priorReading?.volume7dUsd == null ? null : priorReading;
      const dlWeekOnlyZeroGuard = target.pool.source === "dl" && week != null;
      const measured = reading != null && isMeasuredReading(reading, registryEvaluatedAtSec);
      const usable = measured && (!dlWeekOnlyZeroGuard || reading.volume24hUsd === 0);
      if (usable && reading) {
        if (handedOff === physicalCandidate) siblingVolumeHandoffs++;
        const daySource = handedOff && STAGED_SOURCE_FAMILY[handedOff.source];
        const dayIsDl = daySource === "dl" && target.pool.source !== "dl";
        const weekSource = week?.volume7dSource;
        const directReading =
          dayIsDl || weekSource === "dl"
            ? (priorReading?.directReading ?? (target.pool.source === "direct_api"
                ? {
                    volume24hUsd: priorReading?.volume24hUsd ?? null,
                    volume7dUsd: priorReading?.volume7dUsd ?? null,
                    observedAtSec: priorReading?.observedAtSec ?? null,
                    volume7dObservedAtSec: priorReading?.volume7dObservedAtSec,
                  }
                : undefined))
            : undefined;
        target.pool.volumeReading = !week
          ? {
              ...reading,
              ...(daySource && daySource !== target.pool.source ? { volume24hSource: daySource } : {}),
              ...(directReading ? { directReading } : {}),
            }
          : {
              volume24hUsd: reading.volume24hUsd,
              volume7dUsd: week.volume7dUsd,
              observedAtSec: reading.observedAtSec,
              volume7dObservedAtSec: week.volume7dObservedAtSec === undefined ? week.observedAtSec : week.volume7dObservedAtSec,
              ...(daySource && daySource !== target.pool.source ? { volume24hSource: daySource } : {}),
              ...(weekSource && weekSource !== target.pool.source ? { volume7dSource: weekSource } : {}),
              ...(directReading ? { directReading } : {}),
              ...(reading.deadPoolSignature && !dlWeekOnlyZeroGuard && week.volume7dUsd === 0 ? { deadPoolSignature: true as const } : {}),
            };
        target.pool.volumeUsd1d = reading.volume24hUsd;
        if (fallbackCounters) fallbackCounters.stagedLiveVolumeBackfill++;
      } else {
        remainingTargets.push(target);
      }
    }
    if (remainingTargets.length === 0) continue;
    const chain = canonicalExitRouteChain(remainingTargets[0]!.pool.chain);
    if (chain === "orderbook" || exactPoolKey.startsWith("orderbook:")) continue;
    const stablecoinIds = [...new Set(remainingTargets.map((target) => target.stablecoinId))].sort();
    const tvlUsd = remainingTargets.reduce(
      (max, target) => Math.max(max, Number.isFinite(target.pool.tvlUsd) ? target.pool.tvlUsd : 0),
      0,
    );
    unreadVolumeCandidates.push({
      // The match key folds TON case, which providers need: queue the live
      // spelling, or the registry's where DefiLlama itself published lowercase.
      poolId: remainingTargets.map((target) => canonicalExitRouteScopedKey(chain, target.pool.poolId))
        .find((id) => id !== exactPoolKey) ?? casedPoolIdByKey.get(exactPoolKey) ?? exactPoolKey,
      chain,
      stablecoinIds,
      tvlUsd,
      observedAt: registryEvaluatedAtSec,
    });
  }
  unreadVolumeCandidates.sort(
    (a, b) => b.tvlUsd - a.tvlUsd || (a.poolId < b.poolId ? -1 : a.poolId > b.poolId ? 1 : 0),
  );
  if (unreadVolumeCandidates.length > DEX_UNREAD_VOLUME_CANDIDATES_MAX_ENTRIES) {
    unreadVolumeCandidates.length = DEX_UNREAD_VOLUME_CANDIDATES_MAX_ENTRIES;
  }
  sameCoinVolumeByTargetKey.clear();
  physicalVolumeByPoolKey.clear();
  casedPoolIdByKey.clear();
  unreadLivePools.clear();

  if (uniqueDerivedIdentitySkipped > 0) {
    logWorkerEventArgs("handler", "info", `[dex-liquidity] Skipped ${uniqueDerivedIdentitySkipped} staged pools via unique derived identity`);
  }
  if (optionalWildcardIdentitySkipped > 0) {
    logWorkerEventArgs("handler", "info",
      `[dex-liquidity] Skipped ${optionalWildcardIdentitySkipped} staged pools via optional wildcard identity`,
    );
  }
  if (authoritativeProtocolSkipped > 0) {
    logWorkerEventArgs("handler", "info",
      `[dex-liquidity] Skipped ${authoritativeProtocolSkipped} staged pools missing authoritative protocol confirmation`,
    );
  }
  if (skipDimensions.size > 0) {
    logWorkerEventArgs("handler", "info", `[dex-liquidity] staged skip dimensions ${JSON.stringify([...skipDimensions.values()])}`);
  }

  let mergedCount = 0;
  for (const pools of cgPoolMap.values()) mergedCount += pools.length;
  for (const pools of gtPoolMap.values()) mergedCount += pools.length;

  for (const { identity, stablecoinIds } of acceptedStagedIdentities.values()) {
    registerKnownPoolIdentity(knownPoolIndex, identity);
    for (const stablecoinId of stablecoinIds) {
      registerKnownPoolExactStablecoin(knownPoolIndex, identity, stablecoinId);
    }
  }
  acceptedStagedIdentities.clear();
  acceptedStagedIndexesByStablecoin.clear();
  stagedIdentityCountsByStablecoin.clear();

  if (cgPoolMap.size > 0) {
    await mergeCgPools(metrics, cgPoolMap, replay ? undefined : db, fallbackCounters);
    cgPoolMap.clear();
  }
  if (gtPoolMap.size > 0) {
    await mergeGtPools(metrics, gtPoolMap, replay ? undefined : db, fallbackCounters);
    gtPoolMap.clear();
  }

  for (const key of trackedPairPoolKeys) untrackedPairPoolKeys.delete(key);
  trackedPairPoolKeys.clear();

  return {
    stagedWriteback,
    observedThisRun,
    mergedCount,
    siblingVolumeHandoffs,
    skippedCount,
    skippedByExactIdentityCount: exactIdentitySkipped,
    skippedByUniqueDerivedIdentityCount: uniqueDerivedIdentitySkipped,
    skippedByOptionalWildcardIdentityCount: optionalWildcardIdentitySkipped,
    skippedByAuthoritativeProtocolCount: authoritativeProtocolSkipped,
    skipDimensions: [...skipDimensions.values()],
    priceObservations: stagedPriceObs,
    registryEvaluatedAtSec,
    registryRowsRead,
    registryMultiSourcePools,
    registryFamilyBySource,
    deadPoolUnindexedChainSkips: Object.fromEntries(
      Object.entries(deadPoolUnindexedChainSkips).map(([chain, { poolCount, tvlUsd }]) => [
        chain,
        { poolCount, tvlUsd: Math.round(tvlUsd) },
      ]),
    ),
    untrackedCounterpartyPoolKeys: untrackedPairPoolKeys,
    unreadVolumeCandidates,
  };
}
