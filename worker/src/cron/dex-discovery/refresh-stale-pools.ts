import { SLIPSTREAM_COLLECTION_DEPLOYMENTS } from "@shared/lib/dex-slipstream-deployments";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { DEX_VOLUME_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/dex-volume-availability";
import { CHAIN_META } from "@shared/types/chain-identity";
import { isScrollPublicObservationUnavailable } from "@shared/lib/chains/public-observation-cutoff";
import { canonicalExitRouteChain, canonicalExitRouteScopedId, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { rethrowIfAborted, sleepWithSignal, throwIfAborted } from "../../lib/abort";
import { CG_CHAIN_MAP } from "../../lib/chain-registry";
import { AERO_CHAINS } from "@shared/lib/dex-aero-deployments";
import { recordOutcome, shouldAttemptFetch } from "../../lib/circuit-breaker";
import {
  cgPoolVolume24hReading,
  CG_ONCHAIN_MIN_RESERVE_USD,
  CG_ONCHAIN_MULTI_POOL_MAX_ADDRESSES,
  fetchCgPoolsByAddressesWithStatus,
  fitsCgPoolBatch,
  type CgPool,
  type CgPoolsByAddressResult,
} from "../../lib/coingecko-onchain";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { buildInClause, chunkArray } from "../../lib/db";
import { isBlockedDexId } from "../../lib/dex-cron-constants";
import { tryParseJson } from "../../lib/json-parse";
import {
  buildPriceValidationContext,
  getFreshReferencePriceForContext,
  type PriceValidationReferences,
} from "../../lib/price-validation";
import { RATE_LIMITS } from "../../lib/rate-limit";
import { logWorkerEvent } from "../../lib/structured-log";
import { parseCgPool } from "../../lib/dex-market-primitives/coingecko-onchain-shared";
import type { ParsedPool } from "../../lib/dex-market-primitives/geckoterminal-shared";
import {
  createPoolPriceCoherenceAdmissionGate,
  type PoolPriceCoherenceAdmissionGate,
} from "../../lib/dex-market-primitives/pool-price-coherence";
import {
  admitCgOnchainPool,
  buildCgStagedPool,
  classifyCoinGeckoResult,
  classifyCoinGeckoThrownError,
  type CgOnchainPoolRejectReason,
} from "./crawl-coingecko-pools";
import {
  CG_POOL_VALUE_MIN_RESERVE_USD,
  cgTokenBalance,
  isBelowFloorReading,
  isEvmPair,
  isPriceStrippedSelfCustodyDexId,
  type CgPoolHeldBalances,
  type CgPoolValuer,
} from "./coingecko-pool-value";
import { hasValidStagedPoolTvl, isValidStagedPoolId, upsertStagedPools } from "./persistence";
import { buildStageSignal, DISCOVERY_STAGE_TIMEOUT_MS } from "./staged-pool";
import {
  AERO_WINDOW_END_MAX_LEAD_SEC,
  CG_POOL_REVIEW_VERSION,
  DEX_UNREAD_VOLUME_CANDIDATES_KEY,
  DEX_UNREAD_VOLUME_CANDIDATES_MAX_AGE_SEC,
  DEX_UNREAD_VOLUME_CANDIDATES_MAX_ENTRIES,
  STAGED_POOL_CONFIDENCE_HORIZON_HOURS,
  STAGED_POOL_FRESH_HOURS,
  type DexUnreadVolumeCandidate,
  type StagedPool,
} from "./types";

/**
 * Stale-first registry refresh. Coin-cohort discovery revisits most footprints
 * weekly, so a retained CoinGecko-onchain row outlives its 24h volume reading
 * long before its coin is crawled again. Sugar-backed Aerodrome Slipstream rows
 * carry no 24h volume, and Aero rows carry it only when the pool's onchain
 * window proves it. This pass re-reads those exact pools by address through CoinGecko's `/pools/multi` endpoint (same
 * provider, key, circuit and pacing as the discovery CG stage) and writes fresh
 * `cg_onchain` rows through the crawl's own admission policy and upsert path.
 */
export const STALE_POOL_REFRESH_POLICY = {
  /** A reading past this age no longer counts as in-window 24h volume. */
  staleAgeSec: STAGED_POOL_FRESH_HOURS * 3600,
  /**
   * Refresh two discovery ticks before expiry so a pool refreshed on one run
   * is re-read while its reading is still in-window, even if one run is capped.
   */
  dueAgeSec: STAGED_POOL_FRESH_HOURS * 3600 - 2 * CRON_INTERVALS["sync-dex-discovery"],
  /** Rows past the confidence horizon are no longer retained by the merge. */
  horizonSec: STAGED_POOL_CONFIDENCE_HORIZON_HOURS * 3600,
  addressesPerRequest: CG_ONCHAIN_MULTI_POOL_MAX_ADDRESSES,
  /**
   * 125 x 30 = 3,750 pools per run: sized so the 2026-09-28 backlog (~2,330
   * pools packing into ~122 requests) clears in one run. At the measured
   * ~0.5 s per paced request that is about a minute; `budgetMs` still bounds
   * a slow or failing provider.
   */
  maxRequestsPerRun: 125,
  /**
   * Cap on requests spent on F2 unread live-lane candidates + F3 remembered
   * non-CG rows combined, executed after expired CG-family rows so expired
   * CoinGecko readings are never displaced.
   */
  unreadMaxRequestsPerRun: 25,
  /** Wall-clock slice of the nine-minute discovery budget; cohort crawling keeps the rest. */
  budgetMs: 150_000,
  maxConsecutiveFailures: 3,
  requestTimeoutMs: DISCOVERY_STAGE_TIMEOUT_MS.cgOnchain,
  /**
   * A pool the provider answered for but that still could not be refreshed
   * (not returned, untracked legs, or refused by admission) waits this long
   * before its next attempt, doubling per consecutive miss up to
   * `backoffMaxSec`, so a dead or permanently rejected pool stops spending a
   * request slot and a `failed` count on every discovery run.
   */
  backoffBaseSec: 3 * CRON_INTERVALS["sync-dex-discovery"],
  /** Retry ceiling: a pool refused for days is still re-read every four days until it leaves the horizon. */
  backoffMaxSec: 4 * 24 * 3600,
  /**
   * Serialized backoff row ceiling, half of D1's 2 MB value limit. The due set
   * is uncapped (the 2026-09-28 horizon held ~7,700 CG-family and Slipstream
   * ids, ~0.9 MB if all were backed off), so the lowest-TVL entries are pruned
   * past it rather than letting the write fail.
   */
  backoffMaxRowBytes: 1_000_000,
} as const;

/** kv_config row holding the per-pool backoff map (one read and at most one write per run). */
const STALE_POOL_REFRESH_BACKOFF_KEY = "dex_stale_pool_refresh_backoff";

/**
 * CoinGecko Onchain `/pools/multi` network slugs scoped strictly to stale-pool
 * refresh so existing Arc, Soneium, and TON rows can refresh without altering
 * global `CG_CHAIN_MAP` (address pricing or cohort discovery).
 */
const STALE_REFRESH_CG_NETWORK_FALLBACKS: Readonly<Record<string, string>> = {
  arc: "arc",
  soneium: "soneium",
  ton: "ton",
};

/**
 * Why an attempted pool was not refreshed, in pipeline order: a pool with
 * several stablecoin attributions reports the furthest stage any of them
 * reached. `transport` (failed request, or a pool missing from a
 * schema-degraded answer) is a provider failure; neither it nor a locally
 * rejected `unaddressableId` backs a pool off.
 */
const STALE_POOL_REFRESH_FAILURE_REASONS = [
  "unaddressableId",
  "transport",
  "notReturned",
  "parseFailed",
  "poolIdMismatch",
  "untrackedToken",
  "blockedDex",
  "sharedExchangeBalance",
  "minTvl",
  "incoherentPrice",
  "implausiblePrice",
  "turnoverCeiling",
  "unverifiedZero",
  "invalidRow",
] as const;

export type StalePoolRefreshFailureReason = (typeof STALE_POOL_REFRESH_FAILURE_REASONS)[number];

const FAILURE_BY_ADMISSION_REJECT: Readonly<Record<CgOnchainPoolRejectReason, StalePoolRefreshFailureReason>> = {
  "blocked-dex": "blockedDex",
  "shared-exchange-balance": "sharedExchangeBalance",
  "untracked-leg": "untrackedToken",
  "min-tvl": "minTvl",
  "incoherent-price": "incoherentPrice",
  "implausible-price": "implausiblePrice",
  "turnover-ceiling": "turnoverCeiling",
  "value-unavailable": "transport",
};

function furtherFailure(
  a: StalePoolRefreshFailureReason,
  b: StalePoolRefreshFailureReason,
): StalePoolRefreshFailureReason {
  return STALE_POOL_REFRESH_FAILURE_REASONS.indexOf(b) > STALE_POOL_REFRESH_FAILURE_REASONS.indexOf(a) ? b : a;
}

interface StalePoolRefreshBackoffEntry {
  /** Consecutive attempted runs that ended without a refresh (transport and local ID rejection excluded). */
  misses: number;
  /** `nowSec` of the latest such attempt. */
  at: number;
  reason: StalePoolRefreshFailureReason;
}

/**
 * Direct-API families that can lack a 24h volume. Their exact pool ids are
 * refreshed through CoinGecko onchain so a same-id `cg_onchain` reading exists.
 * Aero rows whose own onchain window is still fresh are skipped.
 */
const SLIPSTREAM_REFRESH_SCOPES = [
  ...Object.entries(SLIPSTREAM_COLLECTION_DEPLOYMENTS).map(([poolTypePrefix, deployment]) => ({
    chain: deployment.chain, poolTypePrefix,
  })),
  // Aero Slipstream and basic pools (`aero-slipstream-*`, `aero-stable`, `aero-volatile`).
  ...AERO_CHAINS.map((chain) => ({ chain, poolTypePrefix: "aero-" })),
] as const;

const SLIPSTREAM_SCOPE_SQL = SLIPSTREAM_REFRESH_SCOPES
  .map(() => "(r.chain = ? AND r.pool_type LIKE ? || '%')")
  .join(" OR ");

const REMEMBERED_DIRECT_API_SCOPE_SQL =
  "(r.protocol IN ('meteora', 'pancakeswap') OR r.pool_type = 'orca-whirlpool' OR r.pool_type LIKE 'meteora-%' OR r.pool_type LIKE 'pancakeswap-%')";

const FRESH_AERO_VOLUME_SQL = `(CASE WHEN r.pool_type GLOB 'aero-*' AND r.volume_24h IS NOT NULL AND r.volume_24h >= 0
         AND json_valid(r.raw_json) = 1 AND json_type(r.raw_json, '$.aeroVolumeWindowEndSec') = 'integer'
         AND json_extract(r.raw_json, '$.aeroVolumeWindowEndSec') BETWEEN ? AND min(?, r.refreshed_at + ${AERO_WINDOW_END_MAX_LEAD_SEC})
         THEN 1 ELSE 0 END = 1)`;

// One row per stablecoin attribution whose CG-family reading is due, retained
// Slipstream/Aero rows lacking a fresh native or same-id CG-family reading, or remembered
// dexscreener/direct_api (meteora, pancakeswap, orca-whirlpool) rows older
// than 24h (or lacking volume) without a fresh <24h cg_onchain sibling. The
// NOT EXISTS probes ride the (stablecoin_id, pool_id, source) primary key.
const SELECT_REFRESH_CANDIDATES_SQL = `SELECT r.pool_id, r.stablecoin_id, r.source, r.chain, r.protocol, r.dex_id, r.pool_type, r.tvl_usd, r.volume_24h, r.refreshed_at
  FROM dex_pool_registry r
 WHERE r.refreshed_at >= ?
   AND (
     (
       (r.source IN ('cg_onchain', 'gecko_terminal')
         OR (r.source = 'direct_api' AND (${SLIPSTREAM_SCOPE_SQL}) AND NOT ${FRESH_AERO_VOLUME_SQL}))
       AND NOT EXISTS (
         SELECT 1 FROM dex_pool_registry f
          WHERE f.stablecoin_id = r.stablecoin_id
            AND f.pool_id = r.pool_id
            AND f.source IN ('cg_onchain', 'gecko_terminal')
            AND f.refreshed_at >= ?)
     )
     OR (
       (r.source = 'dexscreener'
         OR (r.source = 'direct_api' AND ${REMEMBERED_DIRECT_API_SCOPE_SQL}))
       AND (r.refreshed_at < ? OR r.volume_24h IS NULL)
       AND NOT EXISTS (
         SELECT 1 FROM dex_pool_registry f
          WHERE f.stablecoin_id = r.stablecoin_id
            AND f.pool_id = r.pool_id
            AND f.source = 'cg_onchain'
            AND f.refreshed_at >= ?)
     )
   )`;

interface RefreshCandidateRow {
  pool_id: string;
  stablecoin_id: string;
  source: string;
  chain: string;
  protocol: string;
  dex_id: string | null;
  pool_type: string | null;
  tvl_usd: number | null;
  volume_24h: number | null;
  refreshed_at: number;
}

export interface StalePoolRefreshCandidate {
  poolId: string;
  chain: string;
  network: string;
  address: string;
  /** Largest retained TVL across the pool's stablecoin attributions. */
  tvlUsd: number;
  /** No CG-family reading inside the 24h window (includes never-read Slipstream pools). */
  expired: boolean;
  stablecoinIds: string[];
  /** Coins whose own row for this pool is cg_onchain or gecko_terminal. */
  cgFamilyIds?: ReadonlySet<string>;
  /** Coins whose own cg_onchain or volume-less direct_api row allows a zero-only price-stripped refresh. */
  priceStrippedZeroIds?: ReadonlySet<string>;
}

interface StalePoolRefreshBatch {
  network: string;
  candidates: StalePoolRefreshCandidate[];
}

type StalePoolRefreshOutcome =
  | "completed"
  | "no-due-pools"
  | "skipped-no-api-key"
  | "skipped-circuit-open"
  | "skipped-insufficient-budget"
  | "stopped-budget"
  | "stopped-provider-failures"
  | "stopped-circuit-opened"
  | "failed";

export interface StalePoolRefreshSummary {
  outcome: StalePoolRefreshOutcome;
  /** Distinct tracked pools due for refresh this run (before backoff and the request cap). */
  poolsDue: number;
  /** Pools packed into this run's planned requests. */
  poolsSelected: number;
  requests: number;
  /** Pools with at least one admitted row persisted. */
  refreshed: number;
  /** Attempted pools not refreshed; always the sum of `failures`. */
  failed: number;
  /** Attempted pools not refreshed, by the furthest pipeline stage they reached. */
  failures: Record<StalePoolRefreshFailureReason, number>;
  /** Due pools skipped this run because an earlier attempt returned them unrefreshable. */
  backedOff: number;
  /** Largest retained attribution TVL summed over the backed-off pools. */
  backedOffTvl: number;
  /** Backoff entries dropped (lowest TVL first) to keep the state row under `backoffMaxRowBytes`. */
  backoffPruned: number;
  /** Eligible due pools not attempted this run; they stay due for the next run. */
  deferred: number;
  /** F2 unread live-lane + F3 remembered non-CG candidates packed into this run's batches. */
  unreadSelected: number;
  /** F2 + F3 candidates refreshed this run. */
  unreadRefreshed: number;
  /** Eligible F2 + F3 candidates not attempted this run (request cap or budget). */
  unreadDeferred: number;
  /** Set when the unread queue or its fresh siblings could not be read; saved backoff is then left as it was. */
  unreadQueueError?: string;
  rowsWritten: number;
  /** Due rows on chains without a CoinGecko onchain network (left to cohort discovery). */
  unsupportedPools: number;
  /** Due pools none of whose attributions is an active stablecoin deployed on the pool's chain. */
  untrackedPools: number;
  /** Expired pools (no in-window reading) still without one after this run, backed-off pools included. */
  stalePoolsRemaining: number;
  staleTvlRemaining: number;
  error?: string;
}

export interface StalePoolRefreshDependencies {
  shouldAttemptFetch: typeof shouldAttemptFetch;
  recordOutcome: typeof recordOutcome;
  fetchCgPoolsByAddressesWithStatus: typeof fetchCgPoolsByAddressesWithStatus;
  sleepWithSignal: typeof sleepWithSignal;
}

const defaultDependencies: StalePoolRefreshDependencies = {
  shouldAttemptFetch,
  recordOutcome,
  fetchCgPoolsByAddressesWithStatus,
  sleepWithSignal,
};

type RefreshStablecoin = {
  id: string;
  contracts?: readonly Pick<ContractDeployment, "chain" | "address">[];
  tradedContracts?: readonly Pick<ContractDeployment, "chain" | "address">[];
};

interface RefreshStalePoolsOptions {
  db: D1Database;
  cgApiKey: string | null;
  stablecoins: readonly RefreshStablecoin[];
  nowSec: number;
  /** Hard stop for this pass; the caller subtracts its own finalization reserve. */
  deadlineMs: number;
  signal?: AbortSignal;
  references?: PriceValidationReferences;
  valuePools?: CgPoolValuer;
  dependencies?: StalePoolRefreshDependencies;
}

type RankedCandidate = StalePoolRefreshCandidate & {
  backoff: StalePoolRefreshBackoffEntry | null;
  lane: "primary" | "unread";
  ageDistanceTo72hSec: number;
};

type AttemptOutcome = StalePoolRefreshFailureReason | "refreshed";

function deploymentKey(stablecoinId: string, chain: string): string {
  return `${stablecoinId}\u0000${chain}`;
}

function isSlipstreamDirectScope(chain: string, poolType: string | null): boolean {
  if (!poolType) return false;
  return SLIPSTREAM_REFRESH_SCOPES.some(
    (scope) => scope.chain === chain && poolType.startsWith(scope.poolTypePrefix),
  );
}

function isPrimaryRefreshRow(row: RefreshCandidateRow): boolean {
  return (
    row.source === "cg_onchain" ||
    row.source === "gecko_terminal" ||
    (row.source === "direct_api" && isSlipstreamDirectScope(row.chain, row.pool_type))
  );
}

async function readUnreadVolumeCandidates(
  db: D1Database,
  nowSec: number,
): Promise<DexUnreadVolumeCandidate[]> {
  const row = await db
    .prepare("SELECT value FROM kv_config WHERE key = ?")
    .bind(DEX_UNREAD_VOLUME_CANDIDATES_KEY)
    .first<{ value?: string }>();
  if (!row?.value) return [];
  const parsed = tryParseJson(row.value, "dex unread volume candidates");
  if (!Array.isArray(parsed)) return [];
  const candidates: DexUnreadVolumeCandidate[] = [];
  for (const item of parsed) {
    if (item == null || typeof item !== "object" || Array.isArray(item)) continue;
    const { poolId, chain, stablecoinIds, tvlUsd, observedAt } = item as Record<string, unknown>;
    if (
      typeof poolId !== "string" || !poolId.trim() ||
      typeof chain !== "string" || !chain.trim() ||
      !Array.isArray(stablecoinIds) ||
      typeof tvlUsd !== "number" || !Number.isFinite(tvlUsd) || tvlUsd < 0 ||
      typeof observedAt !== "number" || !Number.isFinite(observedAt)
    ) {
      continue;
    }
    if (observedAt > nowSec || nowSec - observedAt > DEX_UNREAD_VOLUME_CANDIDATES_MAX_AGE_SEC) {
      continue;
    }
    const validIds = stablecoinIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    if (validIds.length === 0) continue;
    candidates.push({
      poolId: poolId.trim(),
      chain: chain.trim(),
      stablecoinIds: validIds,
      tvlUsd,
      observedAt,
    });
    if (candidates.length >= DEX_UNREAD_VOLUME_CANDIDATES_MAX_ENTRIES) break;
  }
  return candidates;
}

async function readFreshCgOnchainPoolIds(
  db: D1Database,
  poolIds: readonly string[],
  freshCutoffSec: number,
): Promise<Set<string>> {
  const fresh = new Set<string>();
  if (poolIds.length === 0) return fresh;
  for (const chunk of chunkArray(poolIds, 80)) {
    const inClause = buildInClause(chunk);
    const result = await db
      .prepare(
        `SELECT DISTINCT pool_id FROM dex_pool_registry
          WHERE source = 'cg_onchain' AND refreshed_at >= ? AND pool_id IN (${inClause.sql})`,
      )
      .bind(freshCutoffSec, ...inClause.binds)
      .all<{ pool_id: string }>();
    for (const row of result.results ?? []) {
      fresh.add(row.pool_id);
    }
  }
  return fresh;
}

/**
 * Collapse due registry rows and fresh F2 unread live-lane candidates into one
 * candidate per physical pool id, split into:
 * - `primaryCandidates`: existing CG-family and Slipstream/Aero direct_api rows,
 *   ordered stale-first (expired before merely due), then retained TVL descending.
 * - `unreadCandidates`: F2 exact-ID live-lane unread pools + F3 remembered
 *   dexscreener/direct_api (meteora, pancakeswap, orca-whirlpool) rows,
 *   ordered by age nearest the 72h volume admission limit, then TVL descending.
 * Blocked DEX rows and attributions without an active deployment on the pool's
 * chain are dropped. Pools inside their backoff window return in `backedOff`.
 */
function buildStalePoolRefreshCandidates(
  rows: readonly RefreshCandidateRow[],
  unreadQueue: readonly DexUnreadVolumeCandidate[],
  freshCgPoolIds: ReadonlySet<string>,
  nowSec: number,
  deployments: ReadonlyMap<string, ReadonlySet<string>>,
  backoff: ReadonlyMap<string, StalePoolRefreshBackoffEntry>,
): {
  primaryCandidates: RankedCandidate[];
  unreadCandidates: RankedCandidate[];
  backedOff: RankedCandidate[];
  unsupportedPools: number;
  untrackedPools: number;
} {
  const policy = STALE_POOL_REFRESH_POLICY;
  const staleCutoff = nowSec - policy.staleAgeSec;
  type PoolAccumulator = StalePoolRefreshCandidate & {
    latestCgRefreshAt: number | null;
    latestRememberedRefreshAt: number | null;
    hasPrimaryRow: boolean;
    hasNullVolume: boolean;
    fromUnreadQueue: boolean;
    cgFamilyIds: Set<string>;
    priceStrippedZeroIds: Set<string>;
  };
  const byPoolId = new Map<string, PoolAccumulator>();
  const unsupported = new Set<string>();
  const untracked = new Set<string>();

  const ensureCandidate = (
    poolId: string,
    chain: string,
    stablecoinId: string,
    tvlUsd: number | null,
  ): PoolAccumulator | null => {
    if (isScrollPublicObservationUnavailable(nowSec) && canonicalExitRouteChain(chain) === "scroll") return null;
    const network =
      CG_CHAIN_MAP[chain] ??
      CHAIN_META[chain]?.providers?.coingecko ??
      STALE_REFRESH_CG_NETWORK_FALLBACKS[chain];
    const prefix = `${chain}:`;
    if (!network || !poolId.startsWith(prefix) || poolId.length === prefix.length) {
      unsupported.add(poolId);
      return null;
    }
    if (!deployments.has(deploymentKey(stablecoinId, chain))) {
      untracked.add(poolId);
      return null;
    }
    let candidate = byPoolId.get(poolId);
    if (!candidate) {
      candidate = {
        poolId,
        chain,
        network,
        address: poolId.slice(prefix.length),
        tvlUsd: 0,
        expired: true,
        stablecoinIds: [],
        latestCgRefreshAt: null,
        latestRememberedRefreshAt: null,
        hasPrimaryRow: false,
        hasNullVolume: false,
        fromUnreadQueue: false,
        cgFamilyIds: new Set(),
        priceStrippedZeroIds: new Set(),
      };
      byPoolId.set(poolId, candidate);
    }
    if (tvlUsd != null && Number.isFinite(tvlUsd)) {
      candidate.tvlUsd = Math.max(candidate.tvlUsd, tvlUsd);
    }
    if (!candidate.stablecoinIds.includes(stablecoinId)) candidate.stablecoinIds.push(stablecoinId);
    return candidate;
  };

  for (const row of rows) {
    if (isBlockedDexId(row.dex_id) || isBlockedDexId(row.protocol)) continue;
    const candidate = ensureCandidate(row.pool_id, row.chain, row.stablecoin_id, row.tvl_usd);
    if (!candidate) continue;
    if (isPrimaryRefreshRow(row)) {
      candidate.hasPrimaryRow = true;
    }
    if (row.source === "cg_onchain" || row.source === "gecko_terminal") {
      candidate.cgFamilyIds.add(row.stablecoin_id);
      candidate.latestCgRefreshAt = Math.max(candidate.latestCgRefreshAt ?? row.refreshed_at, row.refreshed_at);
    } else {
      candidate.latestRememberedRefreshAt = Math.max(
        candidate.latestRememberedRefreshAt ?? row.refreshed_at,
        row.refreshed_at,
      );
      if (row.volume_24h == null) candidate.hasNullVolume = true;
    }
    if (row.source === "cg_onchain" || (row.source === "direct_api" && row.volume_24h == null)) {
      candidate.priceStrippedZeroIds.add(row.stablecoin_id);
    }
  }

  for (const entry of unreadQueue) {
    if (freshCgPoolIds.has(entry.poolId)) continue;
    for (const stablecoinId of entry.stablecoinIds) {
      const candidate = ensureCandidate(entry.poolId, entry.chain, stablecoinId, entry.tvlUsd);
      if (!candidate) continue;
      candidate.fromUnreadQueue = true;
    }
  }

  const primaryRanked: RankedCandidate[] = [];
  const unreadRanked: RankedCandidate[] = [];
  for (const {
    latestCgRefreshAt,
    latestRememberedRefreshAt,
    hasPrimaryRow,
    hasNullVolume,
    fromUnreadQueue,
    ...candidate
  } of byPoolId.values()) {
    candidate.expired = latestCgRefreshAt == null || latestCgRefreshAt < staleCutoff;
    candidate.stablecoinIds.sort();
    const entry = backoff.get(candidate.poolId) ?? null;
    const current = entry && (latestCgRefreshAt == null || latestCgRefreshAt <= entry.at) ? entry : null;
    const lane: "primary" | "unread" = hasPrimaryRow ? "primary" : "unread";
    const ageDistanceTo72hSec =
      fromUnreadQueue || hasNullVolume || latestRememberedRefreshAt == null
        ? 0
        : Math.abs(Math.max(0, nowSec - latestRememberedRefreshAt) - DEX_VOLUME_OBSERVATION_MAX_AGE_SEC);
    const rankedItem: RankedCandidate = { ...candidate, backoff: current, lane, ageDistanceTo72hSec };
    if (lane === "primary") primaryRanked.push(rankedItem);
    else unreadRanked.push(rankedItem);
  }
  primaryRanked.sort((a, b) =>
    Number(b.expired) - Number(a.expired) ||
    b.tvlUsd - a.tvlUsd ||
    (a.poolId < b.poolId ? -1 : a.poolId > b.poolId ? 1 : 0));
  unreadRanked.sort((a, b) =>
    a.ageDistanceTo72hSec - b.ageDistanceTo72hSec ||
    b.tvlUsd - a.tvlUsd ||
    (a.poolId < b.poolId ? -1 : a.poolId > b.poolId ? 1 : 0));

  // Half a tick of slack so cron start jitter never pushes a retry one run late.
  const slackSec = CRON_INTERVALS["sync-dex-discovery"] / 2;
  const isDueNow = (candidate: RankedCandidate): boolean => {
    const entry = candidate.backoff;
    const retryAt = entry
      ? entry.at + Math.min(policy.backoffBaseSec * 2 ** (entry.misses - 1), policy.backoffMaxSec) - slackSec
      : nowSec;
    return nowSec >= retryAt;
  };
  const primaryCandidates: RankedCandidate[] = [];
  const unreadCandidates: RankedCandidate[] = [];
  const backedOff: RankedCandidate[] = [];
  for (const candidate of primaryRanked) {
    (isDueNow(candidate) ? primaryCandidates : backedOff).push(candidate);
  }
  for (const candidate of unreadRanked) {
    (isDueNow(candidate) ? unreadCandidates : backedOff).push(candidate);
  }
  for (const poolId of byPoolId.keys()) {
    unsupported.delete(poolId);
    untracked.delete(poolId);
  }
  return {
    primaryCandidates,
    unreadCandidates,
    backedOff,
    unsupportedPools: unsupported.size,
    untrackedPools: untracked.size,
  };
}

async function readStalePoolRefreshBackoff(
  db: D1Database,
): Promise<{ raw: string | null; entries: Map<string, StalePoolRefreshBackoffEntry> }> {
  const row = await db
    .prepare("SELECT value FROM kv_config WHERE key = ?")
    .bind(STALE_POOL_REFRESH_BACKOFF_KEY)
    .first<{ value?: string }>();
  const raw = row?.value ?? null;
  const entries = new Map<string, StalePoolRefreshBackoffEntry>();
  // A malformed payload degrades to "no backoff": every due pool is attempted once more.
  const parsed = tryParseJson(raw, "dex stale pool refresh backoff");
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return { raw, entries };
  for (const [poolId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value == null || typeof value !== "object") continue;
    const { misses, at, reason } = value as Record<string, unknown>;
    if (
      typeof misses === "number" && Number.isInteger(misses) && misses >= 1 &&
      typeof at === "number" && Number.isFinite(at) &&
      typeof reason === "string" && (STALE_POOL_REFRESH_FAILURE_REASONS as readonly string[]).includes(reason)
    ) {
      entries.set(poolId, { misses, at, reason: reason as StalePoolRefreshFailureReason });
    }
  }
  return { raw, entries };
}

/**
 * Pack prioritized candidates into per-network requests. A request opens at
 * its highest-priority member's rank, and lower-priority pools on the same
 * network ride along until the address ceiling, so the per-run cap spends
 * requests on the most valuable networks first without wasting address slots.
 */
export function planStalePoolRefreshBatches(
  candidates: readonly StalePoolRefreshCandidate[],
  maxRequests: number,
  addressesPerRequest: number = STALE_POOL_REFRESH_POLICY.addressesPerRequest,
): StalePoolRefreshBatch[] {
  const batches: StalePoolRefreshBatch[] = [];
  const openByNetwork = new Map<string, StalePoolRefreshBatch>();
  for (const candidate of candidates) {
    let batch = openByNetwork.get(candidate.network);
    if (!batch || batch.candidates.length >= addressesPerRequest ||
      !fitsCgPoolBatch(candidate.network, [...batch.candidates.map((row) => row.address), candidate.address])) {
      batch = { network: candidate.network, candidates: [] };
      batches.push(batch);
      openByNetwork.set(candidate.network, batch);
    }
    batch.candidates.push(candidate);
  }
  return batches.slice(0, Math.max(0, maxRequests));
}

/**
 * Plan up to `maxRequests` total batches in three tiers:
 * 1. Expired primary candidates (never displaced by unread/remembered pools).
 *    Merely-due primary candidates ride along in spare slots of already-open
 *    same-network expired batches at zero extra request cost.
 * 2. F2 unread + F3 remembered candidates, capped at `unreadMaxRequests`.
 * 3. Remaining merely-due primary candidates using whatever request headroom remains.
 */
function planPrioritizedRefreshBatches(
  primaryCandidates: readonly RankedCandidate[],
  unreadCandidates: readonly RankedCandidate[],
  maxRequests: number,
  unreadMaxRequests: number,
  addressesPerRequest: number = STALE_POOL_REFRESH_POLICY.addressesPerRequest,
): { batches: StalePoolRefreshBatch[]; unreadSelected: number } {
  const expiredPrimary = primaryCandidates.filter((candidate) => candidate.expired);
  const duePrimary = primaryCandidates.filter((candidate) => !candidate.expired);
  const expiredBatches = planStalePoolRefreshBatches(expiredPrimary, maxRequests, addressesPerRequest);
  const openExpiredByNetwork = new Map<string, StalePoolRefreshBatch>();
  for (const batch of expiredBatches) {
    openExpiredByNetwork.set(batch.network, batch);
  }
  const remainingDuePrimary: RankedCandidate[] = [];
  for (const candidate of duePrimary) {
    const open = openExpiredByNetwork.get(candidate.network);
    if (
      open &&
      open.candidates.length < addressesPerRequest &&
      fitsCgPoolBatch(candidate.network, [...open.candidates.map((row) => row.address), candidate.address])
    ) {
      open.candidates.push(candidate);
    } else {
      remainingDuePrimary.push(candidate);
    }
  }
  const afterExpiredBudget = Math.max(0, maxRequests - expiredBatches.length);
  const unreadBatches = planStalePoolRefreshBatches(
    unreadCandidates,
    Math.min(unreadMaxRequests, afterExpiredBudget),
    addressesPerRequest,
  );
  const unreadSelected = unreadBatches.reduce((total, batch) => total + batch.candidates.length, 0);
  const afterUnreadBudget = Math.max(0, afterExpiredBudget - unreadBatches.length);
  const duePrimaryBatches = planStalePoolRefreshBatches(
    remainingDuePrimary,
    afterUnreadBudget,
    addressesPerRequest,
  );
  return {
    batches: [...expiredBatches, ...unreadBatches, ...duePrimaryBatches],
    unreadSelected,
  };
}

function buildDeploymentIndex(stablecoins: readonly RefreshStablecoin[]): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const coin of stablecoins) {
    for (const { chain, address } of [...(coin.contracts ?? []), ...(coin.tradedContracts ?? [])]) {
      const key = deploymentKey(coin.id, chain);
      const addresses = index.get(key) ?? new Set<string>();
      addresses.add(canonicalExitRouteScopedId(chain, address));
      index.set(key, addresses);
    }
  }
  return index;
}

export async function refreshStaleRegistryPools({
  db,
  cgApiKey,
  stablecoins,
  nowSec,
  deadlineMs,
  signal,
  references,
  valuePools,
  dependencies = defaultDependencies,
}: RefreshStalePoolsOptions): Promise<StalePoolRefreshSummary> {
  const policy = STALE_POOL_REFRESH_POLICY;
  const summary: StalePoolRefreshSummary = {
    outcome: "completed",
    poolsDue: 0,
    poolsSelected: 0,
    requests: 0,
    refreshed: 0,
    failed: 0,
    failures: Object.fromEntries(STALE_POOL_REFRESH_FAILURE_REASONS.map((reason) => [reason, 0])) as Record<
      StalePoolRefreshFailureReason,
      number
    >,
    backedOff: 0,
    backedOffTvl: 0,
    backoffPruned: 0,
    deferred: 0,
    unreadSelected: 0,
    unreadRefreshed: 0,
    unreadDeferred: 0,
    rowsWritten: 0,
    unsupportedPools: 0,
    untrackedPools: 0,
    stalePoolsRemaining: 0,
    staleTvlRemaining: 0,
  };
  const apiKey = cgApiKey?.trim() ? cgApiKey : null;
  if (!apiKey) return { ...summary, outcome: "skipped-no-api-key" };

  const passDeadlineMs = Math.min(deadlineMs, Date.now() + policy.budgetMs);
  const coherence = createPoolPriceCoherenceAdmissionGate("dex-discovery", "CG onchain stale refresh");
  const deployments = buildDeploymentIndex(stablecoins);
  const attemptOutcomes = new Map<string, AttemptOutcome>();
  let primaryCandidates: RankedCandidate[] = [];
  let unreadCandidates: RankedCandidate[] = [];
  let backedOff: RankedCandidate[] = [];
  // Stays undefined until every candidate read succeeded, so a partial candidate set never rewrites it.
  let backoffRaw: string | null | undefined;

  try {
    const staleCutoff = nowSec - policy.staleAgeSec;
    const rows = await db
      .prepare(SELECT_REFRESH_CANDIDATES_SQL)
      .bind(
        nowSec - policy.horizonSec,
        ...SLIPSTREAM_REFRESH_SCOPES.flatMap((scope) => [scope.chain, scope.poolTypePrefix]),
        nowSec - policy.dueAgeSec,
        nowSec,
        nowSec - policy.dueAgeSec,
        staleCutoff,
        staleCutoff,
      )
      .all<RefreshCandidateRow>();
    const backoff = await readStalePoolRefreshBackoff(db);
    let unreadQueue: DexUnreadVolumeCandidate[] = [];
    let freshCgPoolIds: ReadonlySet<string> = new Set();
    try {
      const queued = await readUnreadVolumeCandidates(db, nowSec);
      freshCgPoolIds = await readFreshCgOnchainPoolIds(db, queued.map((entry) => entry.poolId), staleCutoff);
      unreadQueue = queued;
    } catch (err) {
      // The queue only adds pools, so its loss must not cost the registry refresh.
      rethrowIfAborted(err, signal);
      summary.unreadQueueError = err instanceof Error ? err.message : String(err);
      logWorkerEvent({
        scope: "lib",
        level: "warn",
        event: "dex_discovery.unread_volume_queue_read_failed",
        job: "sync-dex-discovery",
        message: "Unread volume queue was not read; registry refresh continues with its saved backoff",
        error: err,
      });
    }
    const built = buildStalePoolRefreshCandidates(
      rows.results ?? [],
      unreadQueue,
      freshCgPoolIds,
      nowSec,
      deployments,
      backoff.entries,
    );
    primaryCandidates = built.primaryCandidates;
    unreadCandidates = built.unreadCandidates;
    backedOff = built.backedOff;
    if (summary.unreadQueueError === undefined) backoffRaw = backoff.raw;
    const totalEligible = primaryCandidates.length + unreadCandidates.length;
    summary.unsupportedPools = built.unsupportedPools;
    summary.untrackedPools = built.untrackedPools;
    summary.poolsDue = totalEligible + backedOff.length;
    summary.backedOff = backedOff.length;
    summary.backedOffTvl = Math.round(backedOff.reduce((total, candidate) => total + candidate.tvlUsd, 0));

    if (totalEligible === 0) {
      summary.outcome = "no-due-pools";
    } else if (Date.now() + policy.requestTimeoutMs >= passDeadlineMs) {
      summary.outcome = "skipped-insufficient-budget";
    } else if (!(await dependencies.shouldAttemptFetch(db, CIRCUIT_SOURCE.CG_ONCHAIN))) {
      summary.outcome = "skipped-circuit-open";
    } else {
      const planned = planPrioritizedRefreshBatches(
        primaryCandidates,
        unreadCandidates,
        policy.maxRequestsPerRun,
        policy.unreadMaxRequestsPerRun,
      );
      const batches = planned.batches;
      summary.unreadSelected = planned.unreadSelected;
      summary.poolsSelected = batches.reduce((total, batch) => total + batch.candidates.length, 0);
      let consecutiveFailures = 0;

      for (const batch of batches) {
        throwIfAborted(signal);
        if (consecutiveFailures >= policy.maxConsecutiveFailures) {
          summary.outcome = "stopped-provider-failures";
          break;
        }
        if (Date.now() + policy.requestTimeoutMs >= passDeadlineMs) {
          summary.outcome = "stopped-budget";
          break;
        }
        if (summary.requests > 0) {
          await dependencies.sleepWithSignal(RATE_LIMITS.COINGECKO_ONCHAIN_MS, signal);
        }
        summary.requests += 1;

        let result: CgPoolsByAddressResult;
        let succeeded: boolean;
        try {
          result = await dependencies.fetchCgPoolsByAddressesWithStatus(
            batch.network,
            batch.candidates.map((candidate) => candidate.address),
            buildStageSignal(signal, passDeadlineMs, policy.requestTimeoutMs),
            apiKey,
            { maxRetries: 0, timeoutMs: policy.requestTimeoutMs },
          );
          const classification = classifyCoinGeckoResult(result);
          succeeded = classification.retryable !== true;
        } catch (err) {
          // Only the run's own abort escapes; a per-request timeout is a provider failure.
          if (signal?.aborted) throw err;
          result = { transportOk: false, schemaDegraded: false, pools: [] };
          succeeded = classifyCoinGeckoThrownError(err).retryable !== true;
        }
        if (result.rejectedAddresses?.length === batch.candidates.length) {
          summary.requests--;
          for (const candidate of batch.candidates) attemptOutcomes.set(candidate.poolId, "unaddressableId");
          continue;
        }
        const circuit = await dependencies.recordOutcome(db, CIRCUIT_SOURCE.CG_ONCHAIN, succeeded);
        consecutiveFailures = succeeded ? 0 : consecutiveFailures + 1;

        if (succeeded && result.transportOk) {
          // A schema-degraded answer dropped rows it could not validate, so a
          // missing pool there is unproven absence and must not back off.
          const classified = await classifyRefreshBatch(
            batch,
            result.pools,
            valuePools,
            result.schemaDegraded ? "transport" : "notReturned",
            deployments,
            nowSec,
            references,
            coherence,
            signal,
            passDeadlineMs,
          );
          if (classified.staged.length > 0) {
            summary.rowsWritten += await upsertStagedPools(db, classified.staged, signal);
          }
          for (const [poolId, outcome] of classified.outcomes) attemptOutcomes.set(poolId, outcome);
        } else {
          for (const candidate of batch.candidates) attemptOutcomes.set(candidate.poolId, "transport");
        }
        for (const candidate of batch.candidates) if (result.rejectedAddresses?.includes(candidate.address)) attemptOutcomes.set(candidate.poolId, "unaddressableId");
        if (circuit.after.state === "open") {
          summary.outcome = "stopped-circuit-opened";
          break;
        }
      }
    }
  } catch (err) {
    rethrowIfAborted(err, signal);
    summary.outcome = "failed";
    summary.error = err instanceof Error ? err.message : String(err);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dex_discovery.stale_pool_refresh_failed",
      job: "sync-dex-discovery",
      message: "Stale registry pool refresh failed; cohort discovery continues",
      error: err,
    });
  } finally {
    coherence.flush();
  }

  for (const outcome of attemptOutcomes.values()) {
    if (outcome === "refreshed") summary.refreshed += 1;
    else summary.failures[outcome] += 1;
  }
  const allCandidates = [...primaryCandidates, ...unreadCandidates];
  let unreadAttempted = 0;
  for (const candidate of unreadCandidates) {
    const outcome = attemptOutcomes.get(candidate.poolId);
    if (outcome !== undefined) {
      unreadAttempted += 1;
      if (outcome === "refreshed") summary.unreadRefreshed += 1;
    }
  }
  summary.unreadDeferred = unreadCandidates.length - unreadAttempted;
  summary.failed = attemptOutcomes.size - summary.refreshed;
  summary.deferred = allCandidates.length - attemptOutcomes.size;
  const duePools = [...allCandidates, ...backedOff];
  for (const candidate of duePools) {
    if (!candidate.expired || attemptOutcomes.get(candidate.poolId) === "refreshed") continue;
    summary.stalePoolsRemaining += 1;
    summary.staleTvlRemaining += candidate.tvlUsd;
  }
  summary.staleTvlRemaining = Math.round(summary.staleTvlRemaining);

  if (backoffRaw !== undefined) {
    summary.backoffPruned = await writeStalePoolRefreshBackoff(db, backoffRaw, duePools, attemptOutcomes, nowSec, signal);
  }
  return summary;
}

/** What both on-chain sides are worth at fresh references, or null while either side lacks one. */
function valueHeldSides(
  parsed: ParsedPool,
  held: readonly [number, number],
  chain: string,
  deployments: ReadonlyMap<string, ReadonlySet<string>>,
  references: PriceValidationReferences | undefined,
  nowSec: number,
): number | null {
  let totalUsd = 0;
  for (const [side, address] of [parsed.baseTokenAddress, parsed.quoteTokenAddress].entries()) {
    if (!Number.isFinite(held[side]) || held[side]! < 0) return null;
    if (held[side] === 0) continue;
    let priceUsd: number | null = null;
    for (const [key, addresses] of deployments) {
      const [stablecoinId, deployedOn] = key.split("\u0000");
      if (deployedOn !== chain || !addresses.has(address)) continue;
      priceUsd = getFreshReferencePriceForContext(buildPriceValidationContext({ stablecoinId: stablecoinId! }), references, nowSec);
      break;
    }
    if (priceUsd == null || !Number.isFinite(priceUsd) || priceUsd <= 0) return null;
    totalUsd += held[side]! * priceUsd;
  }
  return totalUsd;
}

/**
 * Match one `/pools/multi` answer back to its requested candidates and run each
 * returned pool through parse, pool-id key, tracked-leg and admission checks.
 * Every candidate gets exactly one outcome; admitted rows that
 * `upsertStagedPools` would drop count as `invalidRow`, never as refreshed.
 * A reading below the floor stays a `minTvl` refusal, but its row is written once
 * so that the merge stops counting the older value.
 * `absentOutcome` labels a requested pool missing from the answer.
 */
async function classifyRefreshBatch(
  batch: StalePoolRefreshBatch,
  pools: readonly CgPool[],
  valuePools: CgPoolValuer | undefined,
  absentOutcome: "notReturned" | "transport",
  deployments: ReadonlyMap<string, ReadonlySet<string>>,
  nowSec: number,
  references: PriceValidationReferences | undefined,
  coherence: PoolPriceCoherenceAdmissionGate,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<{ staged: StagedPool[]; outcomes: Map<string, AttemptOutcome> }> {
  const chain = batch.candidates[0]!.chain;
  const parsedByPoolId = new Map<string, { pool: CgPool; parsed: ParsedPool }>();
  // Raw provider address → pool, only to tell "not returned" from a pool that
  // came back unparseable or under a different canonical key.
  const returnedByAddress = new Map<string, CgPool>();
  const seen = new Set<string>();
  const invalid = new Set<string>();
  for (const pool of pools) {
    const address = pool.attributes.address?.trim().toLowerCase();
    if (address) returnedByAddress.set(address, pool);
    const id = canonicalExitRouteScopedKey(chain, pool.attributes.address);
    const parsed = parseCgPool(pool, chain);
    if (seen.has(id) || (parsed && parsed.baseTokenAddress === parsed.quoteTokenAddress)) {
      invalid.add(id);
      parsedByPoolId.delete(id);
    } else if (parsed) {
      parsedByPoolId.set(id, { pool, parsed });
    }
    seen.add(id);
  }
  const admittedPools = [...parsedByPoolId.values()].map(({ pool }) => pool);
  const values = admittedPools.length ? await valuePools?.(chain, admittedPools, signal, deadlineMs) : undefined;

  const staged: StagedPool[] = [];
  const outcomes = new Map<string, AttemptOutcome>();
  const pendingF6: Array<{
    candidate: StalePoolRefreshCandidate;
    pool: CgPool;
    parsed: ParsedPool;
    stablecoinId: string;
    trackedAddress: string;
    valueUsd: number | undefined;
    reason: "incoherent-price" | "implausible-price";
  }> = [];

  for (const candidate of batch.candidates) {
    if (invalid.has(candidate.poolId)) {
      outcomes.set(candidate.poolId, "invalidRow");
      continue;
    }
    const hit = parsedByPoolId.get(candidate.poolId);
    if (!hit) {
      const returned = returnedByAddress.get(candidate.address.toLowerCase());
      outcomes.set(
        candidate.poolId,
        !returned ? absentOutcome : parseCgPool(returned, chain) ? "poolIdMismatch" : "parseFailed",
      );
      continue;
    }
    const { pool, parsed } = hit;
    const valueUsd = values?.get(parsed.poolAddress);
    if (valueUsd === null) {
      // A failed independent price read says nothing about the pool: retry it next run.
      outcomes.set(candidate.poolId, "transport");
      continue;
    }
    let failure: StalePoolRefreshFailureReason = "untrackedToken";
    let admitted = false;
    for (const stablecoinId of candidate.stablecoinIds) {
      const tracked = deployments.get(deploymentKey(stablecoinId, candidate.chain));
      const trackedAddress = tracked?.has(parsed.baseTokenAddress)
        ? parsed.baseTokenAddress
        : tracked?.has(parsed.quoteTokenAddress)
          ? parsed.quoteTokenAddress
          : null;
      if (!trackedAddress) continue;
      const admission = admitCgOnchainPool({
        pool,
        parsed,
        poolId: candidate.poolId,
        chain: candidate.chain,
        trackedAddress,
        context: { stablecoinId, nowSec, references },
        coherence,
        valueUsd,
        reserveVerified: values?.reserveVerified?.has(parsed.poolAddress),
      });
      if (!("pool" in admission)) {
        if (
          (admission.reason === "incoherent-price" || admission.reason === "implausible-price") &&
          candidate.chain !== "solana" &&
          candidate.priceStrippedZeroIds?.has(stablecoinId) &&
          Number.isFinite(parsed.tvlUsd) &&
          parsed.tvlUsd >= CG_ONCHAIN_MIN_RESERVE_USD &&
          cgPoolVolume24hReading(pool.attributes) === 0
        ) {
          pendingF6.push({
            candidate,
            pool,
            parsed,
            stablecoinId,
            trackedAddress,
            valueUsd,
            reason: admission.reason,
          });
        }
        failure = furtherFailure(failure, FAILURE_BY_ADMISSION_REJECT[admission.reason]);
        if (admission.reason === "min-tvl" && candidate.tvlUsd >= CG_ONCHAIN_MIN_RESERVE_USD &&
          isBelowFloorReading(pool, parsed, trackedAddress, candidate.chain)) {
          staged.push(buildCgStagedPool(
            { pool, parsed, poolId: candidate.poolId, chain: candidate.chain, context: { stablecoinId, nowSec, references } },
            { tvlUsd: parsed.tvlUsd, volume24h: null, priceUsd: null },
          ));
        }
      } else if (
        // CoinGecko's Solana token balances are stale on drained pools, and this
        // pass has no Solana on-chain vault reader; refuse zero-volume admission
        // for a coin without its own CoinGecko row, whatever its siblings have.
        candidate.chain === "solana" &&
        !candidate.cgFamilyIds?.has(stablecoinId) &&
        cgPoolVolume24hReading(pool.attributes) === 0
      ) {
        failure = furtherFailure(failure, "unverifiedZero");
      } else if (!isValidStagedPoolId(admission.pool.poolId) || !hasValidStagedPoolTvl(admission.pool)) {
        failure = furtherFailure(failure, "invalidRow");
      } else {
        staged.push(admission.pool);
        admitted = true;
      }
    }
    outcomes.set(candidate.poolId, admitted ? "refreshed" : failure);
  }

  if (pendingF6.length > 0) {
    const selfCustodyByAddress = new Map<string, ParsedPool>();
    for (const entry of pendingF6) {
      if (isPriceStrippedSelfCustodyDexId(entry.parsed.dexId) && isEvmPair(entry.parsed) && !selfCustodyByAddress.has(entry.parsed.poolAddress)) {
        selfCustodyByAddress.set(entry.parsed.poolAddress, entry.parsed);
      }
    }
    const tombstones: StagedPool[] = [];
    let heldBalances: CgPoolHeldBalances | null = null;
    if (selfCustodyByAddress.size > 0 && valuePools?.readHeldBalances) {
      heldBalances = await valuePools.readHeldBalances(
        chain,
        [...selfCustodyByAddress.values()],
        signal,
        deadlineMs,
      );
    }

    const drainedPoolIds = new Set<string>();
    for (const entry of pendingF6) {
      const { candidate, pool, parsed, stablecoinId, trackedAddress, valueUsd } = entry;
      const input = { pool, parsed, poolId: candidate.poolId, chain, context: { stablecoinId, nowSec, references } };
      const held = heldBalances?.get(parsed.poolAddress);

      // One coin's side says nothing about the other's, and the merge ends the
      // pool for every coin on a below-floor row. Only the whole value may write one.
      const wholePoolUsd = valueUsd ?? (held && valueHeldSides(parsed, held, chain, deployments, references, nowSec));
      if (wholePoolUsd != null && wholePoolUsd < CG_ONCHAIN_MIN_RESERVE_USD) {
        drainedPoolIds.add(candidate.poolId);
        const tombstone = buildCgStagedPool(input, { tvlUsd: wholePoolUsd, volume24h: null, priceUsd: null });
        if (candidate.tvlUsd >= CG_ONCHAIN_MIN_RESERVE_USD &&
          isValidStagedPoolId(tombstone.poolId) && hasValidStagedPoolTvl(tombstone)) tombstones.push(tombstone);
        continue;
      }

      const refPriceUsd = getFreshReferencePriceForContext(buildPriceValidationContext({ stablecoinId }), references, nowSec);
      if (refPriceUsd == null || !Number.isFinite(refPriceUsd) || refPriceUsd <= 0) continue;
      const sideIndex = trackedAddress === parsed.baseTokenAddress ? 0 : 1;
      // An exchange whose pools hold their own tokens is read on chain or not at
      // all. Only the others, whose balances sit in a shared contract, keep CoinGecko's.
      const trackedBalance = isPriceStrippedSelfCustodyDexId(parsed.dexId)
        ? held?.[sideIndex] ?? Number.NaN
        : cgTokenBalance(sideIndex === 0 ? pool.attributes.base_token_balance : pool.attributes.quote_token_balance);
      const cappedTvlUsd = Math.min(parsed.tvlUsd, valueUsd ?? Number.POSITIVE_INFINITY, 2 * trackedBalance * refPriceUsd);
      // Below the floor only this coin's side is spent: leave its row out and the pool alone.
      if (!(cappedTvlUsd >= CG_ONCHAIN_MIN_RESERVE_USD)) continue;

      const priceStripped = buildCgStagedPool(input, { tvlUsd: cappedTvlUsd, volume24h: 0, priceUsd: null });
      priceStripped.rawJson = JSON.stringify({
        ...(parsed.tvlUsd >= CG_POOL_VALUE_MIN_RESERVE_USD ? { identityReviewVersion: CG_POOL_REVIEW_VERSION } : {}),
        ...(values?.reserveVerified?.has(parsed.poolAddress)
          ? { reserveVerified: true, reserveVerifiedTvlUsd: cappedTvlUsd } : {}),
        priceWithheldReason: entry.reason,
        tradeVerifiedZero: true,
      });
      if (isValidStagedPoolId(priceStripped.poolId) && hasValidStagedPoolTvl(priceStripped)) {
        staged.push(priceStripped);
        outcomes.set(candidate.poolId, "refreshed");
      } else {
        const current = outcomes.get(candidate.poolId);
        if (current && current !== "refreshed") outcomes.set(candidate.poolId, furtherFailure(current, "invalidRow"));
      }
    }
    // The merge would drop any sibling row of a drained pool, so none is written or reported.
    for (const poolId of drainedPoolIds) outcomes.set(poolId, "minTvl");
    return { staged: [...staged.filter((row) => !drainedPoolIds.has(row.poolId)), ...tombstones], outcomes };
  }

  return { staged, outcomes };
}

/**
 * Persist the next backoff map, keyed only by pools still due. A refreshed pool
 * leaves the map; a pool the provider answered for without a refresh records
 * one more miss; transport, local ID rejection or an unattempted pool keeps its entry
 * unchanged. The due set is not capped by the request budget, so a row over
 * `backoffMaxRowBytes` keeps the highest-TVL entries (pool id breaks ties) and
 * drops the rest, which are simply re-attempted next run. A write failure is
 * logged and never fails the pass: runs keep re-attempting every due pool
 * until a write succeeds. Returns the number of entries pruned.
 */
async function writeStalePoolRefreshBackoff(
  db: D1Database,
  previousRaw: string | null,
  duePools: readonly RankedCandidate[],
  attemptOutcomes: ReadonlyMap<string, AttemptOutcome>,
  nowSec: number,
  signal?: AbortSignal,
): Promise<number> {
  const entries: Array<{ candidate: RankedCandidate; entry: StalePoolRefreshBackoffEntry; bytes: number }> = [];
  // Pool ids are ASCII (isValidStagedPoolId), so string length equals UTF-8 bytes.
  let totalBytes = 2;
  for (const candidate of duePools) {
    const outcome = attemptOutcomes.get(candidate.poolId);
    if (outcome === "refreshed") continue;
    let entry: StalePoolRefreshBackoffEntry | null;
    if (outcome === undefined || outcome === "transport" || outcome === "unaddressableId") {
      entry = candidate.backoff;
    } else {
      entry = { misses: (candidate.backoff?.misses ?? 0) + 1, at: nowSec, reason: outcome };
    }
    if (!entry) continue;
    // `"id":{...}` plus its separating comma.
    const bytes = JSON.stringify(candidate.poolId).length + JSON.stringify(entry).length + 2;
    entries.push({ candidate, entry, bytes });
    totalBytes += bytes;
  }
  let kept = entries;
  if (totalBytes > STALE_POOL_REFRESH_POLICY.backoffMaxRowBytes) {
    const byValue = [...entries].sort((a, b) =>
      b.candidate.tvlUsd - a.candidate.tvlUsd ||
      (a.candidate.poolId < b.candidate.poolId ? -1 : a.candidate.poolId > b.candidate.poolId ? 1 : 0));
    const keep = new Set<string>();
    let bytes = 2;
    for (const item of byValue) {
      if (bytes + item.bytes > STALE_POOL_REFRESH_POLICY.backoffMaxRowBytes) break;
      bytes += item.bytes;
      keep.add(item.candidate.poolId);
    }
    kept = entries.filter((item) => keep.has(item.candidate.poolId));
  }
  const next: Record<string, StalePoolRefreshBackoffEntry> = {};
  for (const { candidate, entry } of kept) next[candidate.poolId] = entry;
  const pruned = entries.length - kept.length;
  const serialized = JSON.stringify(next);
  if (serialized === (previousRaw ?? "{}")) return pruned;
  try {
    throwIfAborted(signal);
    await db
      .prepare(
        `INSERT INTO kv_config (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .bind(STALE_POOL_REFRESH_BACKOFF_KEY, serialized)
      .run();
  } catch (err) {
    rethrowIfAborted(err, signal);
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dex_discovery.stale_pool_refresh_backoff_write_failed",
      job: "sync-dex-discovery",
      message: "Stale pool refresh backoff state was not saved; the next run retries those pools",
      error: err,
    });
  }
  return pruned;
}
