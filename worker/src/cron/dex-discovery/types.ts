import { BPS_PER_UNIT } from "@shared/lib/math";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import type { DexDiscoveryProvider } from "@shared/lib/dex-deployment-coverage";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";

/** Producer-owned admission marker; legacy Tezos staging requires a fresh identity review. */
export const TEZOS_POOL_IDENTITY_REVIEW_VERSION = "tezos-reviewed-v1";
/**
 * Factory-read identity plus the independent pool value of liquidity v7.68.
 * Remembered rows of these direct families without it can carry a spot-priced TVL.
 */
export const DIRECT_POOL_REVIEW_VERSION = "direct-pool-v2";
export const REVIEWED_DIRECT_POOL_TYPE_PATTERN = /slipstream|^raydium-|^aero-/;
/**
 * Rows are stamped with the run's start, and the Aero sweep reads its block
 * later in the same run, so a window end can follow `refreshedAt` by up to a run.
 */
export const AERO_WINDOW_END_MAX_LEAD_SEC = HOUR_SECONDS;
/** Reviewed large CoinGecko reserves and corroborated sub-floor retirement readings. */
export const CG_POOL_REVIEW_VERSION = "cg-pool-v1";

/** Bounded kv_config queue of exact-ID live pools still lacking 24h volume after the hourly merge. */
export const DEX_UNREAD_VOLUME_CANDIDATES_KEY = "dex_unread_volume_candidates";
export const DEX_UNREAD_VOLUME_CANDIDATES_MAX_ENTRIES = 300;
export const DEX_UNREAD_VOLUME_CANDIDATES_MAX_AGE_SEC = 2 * 3600;

export interface DexUnreadVolumeCandidate {
  poolId: string;
  chain: string;
  stablecoinIds: string[];
  tvlUsd: number;
  observedAt: number;
}

/**
 * Raw pool observation written to dex_pool_registry, one row per (stablecoin, pool, source). Discovery owns its own families;
 * `dl` and `direct_api` rows are the live-lane write-back from the `:10`
 * source stage, never discovery output.
 */
export interface StagedPool {
  poolId: string;
  stablecoinId: string;
  source:
    | "dl"
    | "direct_api"
    | "cg_onchain"
    | "gecko_terminal"
    | "dexscreener"
    | "cg_tickers"
    | "horizon"
    | "aquarius"
    | "tezos"
    | "icon-balanced"
    | "kava-swap"
    | "osmosis-sqs"
    | "noble-swap"
    | "sundaeswap";
  chain: string;
  protocol: string;
  dexId: string | null;
  symbol: string;
  tvlUsd: number | null;
  volume24h: number | null;
  qualityMultiplier: number | null;
  poolType: string | null;
  feeTier: number | null;
  balanceRatio: number | null;
  isStable: boolean | null;
  baseToken: string | null;
  quoteToken: string | null;
  quoteSymbol: string | null;
  priceUsd: number | null;
  lockedLiqPct: number | null;
  rawJson: string | null;
  discoveredAt: number;
  refreshedAt: number;
}

/** Backoff state per stablecoin, read from dex_discovery_meta. */
export interface DiscoveryMeta {
  stablecoinId: string;
  consecutiveMisses: number;
  lastCrawlAt: number;
  lastHitAt: number | null;
}

export type DiscoveryCrawlTier = "refresh" | "t1" | "t2" | "t3" | "dormant";

/** The admitted cohort remains fixed until its bounded cron slices finish. */
export interface DiscoveryRunCheckpoint {
  runSeq: number;
  /** The writing run has not refreshed stale pools. Kept for older readers; every run refreshes. */
  refreshPending: boolean;
  pendingCandidates: Array<{ stablecoinId: string; tier: DiscoveryCrawlTier }>;
}

export type DexDeploymentProviderCheckStatus = "success" | "failure" | "degraded";

export interface DexDeploymentProviderCheck {
  chain: string;
  address: string;
  provider: DexDiscoveryProvider;
  status: DexDeploymentProviderCheckStatus;
  observedPoolCount?: number;
  /**
   * Rows the provider returned for the tracked deployment before Pharos's own
   * admission gates. A positive count beside an empty admitted census means
   * Pharos rejected the provider's pools, not that the provider went empty.
   */
  providerReturnedRows?: number;
  /** The provider returned a pool whose value could not be read, so no empty answer certifies the scope. */
  withheldPools?: boolean;
  /** Timeout, 429, or other transport miss — do not persist as a hard provider outage. */
  retryable?: boolean;
  /**
   * Run-scoped pagination contiguity claim. Providers registered
   * `paginated-exhaustive` must report it before the census can certify an
   * empty scope; a capped or truncated scan reports `false`.
   */
  paginationComplete?: boolean;
}

export function makeDexDeploymentProviderCheck(
  target: Pick<ContractDeployment, "chain" | "address">,
  provider: DexDeploymentProviderCheck["provider"],
  status: DexDeploymentProviderCheck["status"],
  extras?: Pick<DexDeploymentProviderCheck, "observedPoolCount" | "providerReturnedRows" | "withheldPools" | "retryable" | "paginationComplete">,
): DexDeploymentProviderCheck {
  return {
    chain: target.chain,
    address: target.address,
    provider,
    status,
    ...(extras?.observedPoolCount !== undefined ? { observedPoolCount: extras.observedPoolCount } : {}),
    ...(extras?.providerReturnedRows !== undefined ? { providerReturnedRows: extras.providerReturnedRows } : {}),
    ...(extras?.withheldPools ? { withheldPools: true } : {}),
    ...(extras?.retryable === true ? { retryable: true } : {}),
    ...(extras?.paginationComplete !== undefined ? { paginationComplete: extras.paginationComplete } : {}),
  };
}

/**
 * Chain modules publish swap fees as a decimal fraction string ("0.0005").
 * Reject anything that is not a bounded, fixed-shape fraction below 1 rather
 * than coercing a malformed value into a fee tier.
 */
export function parseDecimalFractionBasisPoints(value: unknown): number | null {
  if (
    typeof value !== "string" ||
    // eslint-disable-next-line security/detect-unsafe-regex -- anchored fixed-shape decimal check; finite quantifiers, no backtracking ambiguity.
    !/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value)
  ) {
    return null;
  }
  const fee = Number(value);
  if (!Number.isFinite(fee) || fee < 0 || fee >= 1) return null;
  const feeTierBp = Math.round(fee * BPS_PER_UNIT);
  return Number.isSafeInteger(feeTierBp) ? feeTierBp : null;
}

/**
 * Max TVL for a staged secondary-source pool. Anything above this is treated as
 * malformed upstream data rather than a valid DEX venue.
 */
export const STAGED_POOL_MAX_TVL_USD = 10_000_000_000;

/**
 * Defaults applied when staged pools lack fields that primary sources expose.
 * The scoring merge should stay aligned with these values instead of inlining its own.
 */
export const STAGED_POOL_DEFAULTS = {
  organicFraction: 0.5,
  balanceRatioFallback: 1.0,
  lockedLiquidityFallback: null as number | null,
} as const;

/**
 * Staged rows are trusted at full weight for one day: hourly observation is the
 * norm, so a single missed run costs nothing. Beyond that the weight ramps
 * linearly to zero at the confidence horizon, sized from the measured census
 * revisit tail (p95 in the 7–14 day band on 2026-09-10) so a slow rotating
 * crawl no longer drops pools it simply has not revisited yet.
 */
export const STAGED_POOL_FRESH_HOURS = 24;
export const STAGED_POOL_CONFIDENCE_HORIZON_HOURS = 14 * 24;

/**
 * Confidence decay for staged pool freshness: 1.0 through the fresh window,
 * then linear to 0 at the confidence horizon.
 */
export function stagedPoolConfidence(ageHours: number): number {
  ageHours = Math.max(0, ageHours);
  if (ageHours <= STAGED_POOL_FRESH_HOURS) return 1;
  if (ageHours >= STAGED_POOL_CONFIDENCE_HORIZON_HOURS) return 0;
  return (STAGED_POOL_CONFIDENCE_HORIZON_HOURS - ageHours) / (STAGED_POOL_CONFIDENCE_HORIZON_HOURS - STAGED_POOL_FRESH_HOURS);
}

/**
 * Estimate maturity as days since discovery, capped to avoid overstating durability.
 */
export function stagedPoolMaturityDays(discoveredAt: number, now: number): number {
  const days = (now - discoveredAt) / DAY_SECONDS;
  return Math.min(Math.max(0, days), 30);
}

export { DISCOVERY_TIERS } from "../../lib/dex-deployment-census-coverage";
