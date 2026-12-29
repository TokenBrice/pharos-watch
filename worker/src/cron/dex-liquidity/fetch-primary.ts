import { z } from "zod";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import type { NativePoolCandidate } from "./native-scoring-pools";
import { admitDlYieldsFetch, MIN_DL_YIELDS_DISTINCT_POOLS } from "../../lib/dl-yields-policy";
import { CHAIN_META } from "@shared/types/chain-identity";
import { CURVE_LITE_DEPLOYMENTS } from "@shared/lib/dex-deployment-coverage";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { isRecord } from "@shared/lib/type-guards";
import { canonicalExitRouteChain, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { FetchRequestNotStartedError, throwIfAborted } from "../../lib/abort";
import { fetchJsonWithRetry, type FetchWithRetryBodyResult } from "../../lib/fetch-retry";
import { isResponseBodyTooLargeError } from "../../lib/response-body";
import { mapWithConcurrency } from "../../lib/concurrency";
import { getCache, setCache } from "../../lib/db-cache";
import { USER_AGENT, CIRCUIT_SOURCE } from "../../lib/constants";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import {
  buildDlStablecoinPoolsCache, canonicalDlPoolRow, createDlStablecoinPoolsCacheRowPredicate,
  createYieldRelevantDlPoolPredicate, filterValidDlPools,
} from "../../lib/dl-yield-pools-cache";
import { normalizeDexSymbol, trackedSideBalanceRatio } from "../../lib/dex-cron-constants";
import type {
  LlamaPool,
  CurveApiPayload,
  CurveIdentityAttachment,
  PoolIdentitySummary,
  CurvePool,
  CurvePoolEntry,
  DexPriceObs,
  DataSources,
  CurveLookups,
  SymbolLookups,
} from "./types";
import {
  DEFILLAMA_YIELDS_URL,
  DEFILLAMA_PROTOCOLS_URL,
  curvePoolsApiUrl,
  CURVE_CHAINS,
  DEX_LIQUIDITY_POOL_MIN_TVL_USD,
  recordBelowFloorReserve,
  type BelowFloorReserveMap,
} from "./constants";
import {
  classifyPoolType,
  isCryptoSwap,
} from "./pool-helpers";
import { buildPoolFingerprint } from "../../lib/dex-market-primitives/pool-normalization";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { resolvePermanentLiquidity } from "./permanent-liquidity";
import { resolveCurveBasePoolOverlap } from "./process-pool-protocol-enrichment";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import type { PriceValidationReferences } from "../../lib/price-validation";
import {
  buildDexPriceObservationIdentity,
  buildPoolIdentity,
  createPrimaryPoolObservationIndex,
  withReviewedQuoterV2SourcePoolIdentity,
  createKnownPoolIdentityIndex,
  isTrustworthyExactPoolId,
  registerKnownPoolIdentity,
  type KnownPoolIdentityIndex,
} from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { resolveTrackedStablecoinId } from "../../lib/dex-liquidity-token-resolution";
import { tryParseJson } from "../../lib/json-parse";
import { toErrorMessage } from "@shared/lib/error-utils";
import { resolveLlamaPoolStablecoinMatches } from "./pool-match-resolution";
import { logWorkerEvent } from "../../lib/structured-log";
import { shouldRetainCurveCompositePoolIdentity } from "@shared/lib/curve-composite-policies";
import {
  attachDefiLlamaPoolIdentities,
  DEFILLAMA_POOL_IDENTITIES_MAX_RESPONSE_BYTES,
  DEFILLAMA_POOL_IDENTITIES_TIMEOUT_MS,
  defiLlamaPoolEnrichedUrl,
  isDefiLlamaPoolIdentityExcluded,
  parseDefiLlamaEnrichedPoolPayload,
  poolIdentityTokenSet,
  type NonCurveCachedIdentity,
} from "./defillama-v4-identity";
import {
  attachDefiLlamaCurvePoolIdentities,
  curveTokenSet,
  type CurveCacheEntry,
  type CurveCachedIdentity,
  type CurveNegativeCachedIdentity,
} from "./defillama-curve-identity";
import { recordPoolRejection } from "./process-pools";
import { hasPoolMatchInputs, isDexPoolCandidate, requirePoolIdentity, requirePoolValues } from "./process-pool-admission-identity";
import { ExpectedPoolInputError, POOL_REJECTION_POOL_ID_LIMIT, type PoolProcessingRejection } from "./process-pool-types";

import {
  curveApiCoinBalance, curveApiTotalBalance, sameCurveApiValuation, sameCurveReserves, type NativeCurveCandidate,
} from "./curve-api-balances";
import { parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import { DEX_CURVE_FETCH_CONCURRENCY } from "@shared/lib/cron-jobs";
const PRIMARY_SOURCE_JSON_TIMEOUT_MS = 30_000;
const POOL_IDENTITY_PHASE_BUDGET_MS = 30_000;
/** DeFiLlama pool UUID → physical pool id. Cached mappings refresh via deterministic hourly slices. */
const POOL_IDENTITIES_CACHE_KEY = "dex-defillama-pool-identities";
const POOL_IDENTITIES_CACHE_LIMIT = 10_000;
/** DeFiLlama Curve pool UUID → verified `{ poolAddress, chain, tokens }`. */
const CURVE_IDENTITIES_CACHE_KEY = "dex-defillama-curve-identities";
const CURVE_IDENTITIES_CACHE_LIMIT = 2_000;
const POOL_IDENTITY_REFRESH_PERIOD_HOURS = 24;
const POOL_IDENTITY_REFRESH_SLICE_MAX = 16;
const POOL_IDENTITY_REFRESH_UNCACHED_SKIP_THRESHOLD = 64;
const POOL_IDENTITY_REFRESH_RESERVE_MIN = 4;
const POOL_IDENTITY_TAIL_RESERVE_MAX = 24;
const POOL_IDENTITY_NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Shared per-run cap on `poolsEnriched` lookups across Curve + non-Curve (Curve runs first). */
const MAX_POOL_IDENTITY_LOOKUPS_PER_RUN = 300;
/** Per-phase cap on non-Curve `poolsEnriched` lookups so a cold cache stays well inside Cloudflare's subrequest ceiling. */
const MAX_NON_CURVE_POOL_IDENTITY_LOOKUPS_PER_RUN = 200;

interface PoolIdentityFetchBudget {
  remaining: number;
  summary: PoolIdentitySummary;
  deferredProjects: Set<string>;
}

function deferIdentity(budget: PoolIdentityFetchBudget, project: string) {
  budget.summary.deferred++;
  budget.deferredProjects.add(project);
  budget.summary.deferredProjects = budget.deferredProjects.size;
}

/** Record only attempted reads as provider failures. The retry helper drains non-OK responses and can return null. */
async function fetchIdentity(
  uuid: string, budget: PoolIdentityFetchBudget, deadlineMs: number, signal?: AbortSignal,
) {
  throwIfAborted(signal);
  const remainingMs = deadlineMs - Date.now();
  if (budget.summary.rateLimitedStatus != null || budget.remaining <= 0 || remainingMs <= 0) return "deferred";
  budget.remaining--;
  let status: number | undefined;
  let res: FetchWithRetryBodyResult<unknown> | null;
  try {
    res = await fetchJsonWithRetry<unknown>(
      defiLlamaPoolEnrichedUrl(uuid), { headers: { "User-Agent": USER_AGENT }, signal }, 0,
      {
        timeoutMs: Math.min(DEFILLAMA_POOL_IDENTITIES_TIMEOUT_MS, remainingMs), deadlineMs,
        maxResponseBytes: DEFILLAMA_POOL_IDENTITIES_MAX_RESPONSE_BYTES,
        throwOnFinalNetworkError: true,
        beforeRequest: () => budget.summary.rateLimitedStatus == null,
        onResponse: (response) => {
          status = response.status;
          if (status === 402 || status === 410 || status === 429) budget.summary.rateLimitedStatus ??= status;
        },
      },
    );
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof FetchRequestNotStartedError && error.attemptsStarted === 0) {
      budget.remaining++;
      return "deferred";
    }
    return error instanceof SyntaxError || isResponseBodyTooLargeError(error) ? "malformed" : "transport";
  }
  status ??= res?.response.status;
  if (status === 402 || status === 410 || status === 429) budget.summary.rateLimitedStatus ??= status;
  if (!res?.response.ok) {
    if (status != null && status >= 400 && status < 500) return "refusal";
    return "transport";
  }
  const parsed = parseDefiLlamaEnrichedPoolPayload(res.body, uuid);
  return parsed.ok ? parsed.row : "malformed";
}

function parseCurveIdentityCache(raw: unknown): Record<string, CurveCacheEntry> {
  if (!isRecord(raw)) return {};
  const parsed: Record<string, CurveCacheEntry> = {};
  for (const [uuid, value] of Object.entries(raw)) {
    if (!isRecord(value) || typeof value.chain !== "string" || typeof value.tokens !== "string") continue;
    if (value.poolAddress === null) {
      if (typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)) {
        parsed[uuid] = { poolAddress: null, chain: value.chain, tokens: value.tokens, updatedAt: value.updatedAt };
      }
      continue;
    }
    if (typeof value.poolAddress === "string") {
      const normalized = canonicalEvmAddress(value.poolAddress);
      if (normalized && normalized === value.poolAddress) {
        parsed[uuid] = { poolAddress: normalized, chain: value.chain, tokens: value.tokens };
      }
    }
  }
  return parsed;
}

function parseNonCurveIdentityCache(raw: unknown): Record<string, NonCurveCachedIdentity | string> {
  const rawKnown: Record<string, NonCurveCachedIdentity | string> = {};
  if (!isRecord(raw)) return rawKnown;
  for (const [uuid, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      // Legacy bare-string entry: retain unlisted entries on write, but never trust as validated.
      rawKnown[uuid] = value;
      continue;
    }
    if (
      !isRecord(value) ||
      typeof value.project !== "string" ||
      typeof value.chain !== "string" ||
      typeof value.tokens !== "string" ||
      typeof value.updatedAt !== "number" ||
      !Number.isFinite(value.updatedAt)
    ) {
      continue;
    }
    if (value.id !== null && (typeof value.id !== "string" || value.id.length === 0)) continue;
    const entry: NonCurveCachedIdentity = {
      id: value.id,
      project: value.project,
      chain: value.chain,
      tokens: value.tokens,
      updatedAt: value.updatedAt,
    };
    rawKnown[uuid] = entry;
  }
  return rawKnown;
}

/**
 * Per-source body caps for the primary DEX sources. Measured 2026-09-23 against
 * the same public endpoints (see
 * `docs/worker-and-api-limits.md#response-body-limits`):
 *
 * - DeFiLlama yields: 11,816,252 B / 17,188 pools.
 * - DeFiLlama protocols: 8,911,702 B / 8,339 rows.
 * - Curve `getPools/all`: largest single chain body 4,806,780 B (ethereum);
 *   the fourteen chain bodies total ~14.5 MB and are fetched four at a time.
 *
 * The caps sit deliberately at ~1.4-1.75x the measured maximum. These bodies
 * are parsed into the largest trees the stage holds, so an anomaly is rejected
 * as that source's failure and the stage degrades to its documented fallback
 * (`CG/GT will be the primary pool source`) instead of risking the isolate.
 */
const DEFILLAMA_YIELDS_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFILLAMA_PROTOCOLS_MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const CURVE_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Yields and Curve rows are screened one by one downstream (`requirePoolIdentity`,
 * `isDlStablecoinPoolsCacheRow`, and `isMalformedCurveApiRow` quarantine malformed
 * rows while keeping the rest of the payload per R8), so the payload schemas validate
 * only the outer containers and keep row elements `unknown` until per-row admission.
 */
const DefiLlamaYieldsPayloadSchema = z.object({
  data: z.array(z.unknown()).nullable().optional(),
});

const CurveApiPayloadSchema = z.object({
  success: z.boolean().optional(),
  generatedTimeMs: z.unknown().optional(),
  data: z.object({ poolData: z.array(z.unknown()).nullable().optional() }).nullable().optional(),
});

interface DefiLlamaProtocolRow {
  slug?: string;
  category?: string;
  tvl?: number | null;
  deadFrom?: number | null;
  rugged?: boolean | null;
  deprecated?: boolean | null;
}

function buildProtocolCategoryCachePayload(protocols: DefiLlamaProtocolRow[]): string {
  const compactProtocols = protocols
    .filter((protocol) => typeof protocol.slug === "string" && typeof protocol.category === "string")
    .map((protocol) => ({
      slug: protocol.slug,
      category: protocol.category,
    }));

  return JSON.stringify({ protocols: compactProtocols });
}

export interface PrimaryPoolCompactionResult {
  pools: LlamaPool[];
  rawPoolCount: number;
  distinctPoolCount: number;
  retainedPoolCount: number;
  skippedUntrackedCount: number;
  rejectedUntrackedCount: number;
  rejectedPoolCount: number;
  rejectedPoolTvlUsd: number;
  rejectedPoolIds: string[];
  rejections: PoolProcessingRejection[];
}

function compactPrimaryPoolsForTrackedStablecoins(
  pools: unknown[],
  lookups: Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds">,
): PrimaryPoolCompactionResult {
  const retainedPools: LlamaPool[] = [];
  const index = createPrimaryPoolObservationIndex();
  const observations: Array<{ pool: LlamaPool; key: string; providerKey: string }> = [];
  const rejectionMap = new Map<string, PoolProcessingRejection>();
  let rejectedUntrackedCount = 0;
  function reject(pool: unknown, error: unknown) {
    if (!(error instanceof ExpectedPoolInputError)) throw error;
    // A known untracked pair affects the census, but cannot represent lost stablecoin coverage.
    if (hasPoolMatchInputs(pool) && resolveLlamaPoolStablecoinMatches(pool, lookups).matchedIds.size === 0) {
      rejectedUntrackedCount++;
      return;
    }
    recordPoolRejection(rejectionMap, pool, error, lookups);
  }

  for (const pool of pools) {
    try {
      requirePoolIdentity(pool);
    } catch (error) {
      index.invalidateRaw(pool);
      reject(pool, error);
      continue;
    }
    const canonical = canonicalDlPoolRow(pool);
    const resolved = withReviewedQuoterV2SourcePoolIdentity(canonical);
    try {
      requirePoolValues(canonical);
    } catch (error) {
      // Retract any twin, even if the valid observation arrived first or used a physical alias.
      index.invalidate(canonical, resolved.pool);
      reject(pool, error);
      continue;
    }
    observations.push({ pool: resolved, ...index.observe(canonical, resolved.pool) });
  }

  const distinct = new Set<string>();
  for (const observation of observations) {
    const { key, pool } = observation;
    if (index.conflicts(observation)) {
      reject(pool, new ExpectedPoolInputError("conflicting-pool-observations"));
      continue;
    }
    if (distinct.has(key)) continue;
    distinct.add(key);
    if (resolveLlamaPoolStablecoinMatches(pool, lookups).matchedIds.size > 0) retainedPools.push(pool);
  }

  const rejections = [...rejectionMap.values()];
  return {
    pools: retainedPools,
    rawPoolCount: pools.length,
    distinctPoolCount: distinct.size,
    retainedPoolCount: retainedPools.length,
    skippedUntrackedCount: distinct.size - retainedPools.length,
    rejectedUntrackedCount,
    rejectedPoolCount: rejections.reduce((total, row) => total + row.count, 0),
    rejectedPoolTvlUsd: rejections.reduce((total, row) => total + row.tvlUsd, 0),
    rejectedPoolIds: [...new Set(rejections.flatMap((row) => row.poolIds))].slice(0, POOL_REJECTION_POOL_ID_LIMIT),
    rejections,
  };
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x || 1;
}

function rotateSlice<T>(items: readonly T[], offset: number): T[] {
  if (items.length <= 1) return [...items];
  const shift = ((offset % items.length) + items.length) % items.length;
  if (shift === 0) return [...items];
  return [...items.slice(shift), ...items.slice(0, shift)];
}

function maxHourlyRefreshSliceSize(itemCount: number, maxSlice: number): number {
  if (itemCount === 0 || maxSlice <= 0) return 0;
  return itemCount >= POOL_IDENTITY_REFRESH_PERIOD_HOURS
    ? Math.min(maxSlice, Math.ceil(itemCount / POOL_IDENTITY_REFRESH_PERIOD_HOURS))
    : 1;
}

function selectHourlyRefreshSlice<T>(sortedItems: readonly T[], maxSlice: number, nowMs: number): T[] {
  const sliceSize = maxHourlyRefreshSliceSize(sortedItems.length, maxSlice);
  if (sliceSize === 0) return [];
  const hour = Math.floor(nowMs / 3_600_000);
  const slotCount = Math.max(Math.ceil(sortedItems.length / sliceSize), POOL_IDENTITY_REFRESH_PERIOD_HOURS);
  const slot = ((hour % slotCount) + slotCount) % slotCount;
  const pass = Math.floor(hour / slotCount);
  // Rotate starting offset within each repeating slot so deadline clipping cannot starve elements after index 0.
  return rotateSlice(sortedItems.slice(slot * sliceSize, (slot + 1) * sliceSize), pass);
}

function selectBoundedIdentityTargets<T>(
  uncachedSorted: readonly T[],
  cachedSorted: readonly T[],
  budgetLimit: number,
  nowMs: number,
): { selected: T[]; selectedRefreshCount: number; deferredUncached: T[] } {
  if (budgetLimit <= 0) {
    return { selected: [], selectedRefreshCount: 0, deferredUncached: [...uncachedSorted] };
  }
  // Rotate across all cached entries using the effective cap so backlog throttling never skips bucket tails.
  const effectiveRefreshCap = Math.min(
    budgetLimit,
    uncachedSorted.length < POOL_IDENTITY_REFRESH_UNCACHED_SKIP_THRESHOLD
      ? POOL_IDENTITY_REFRESH_SLICE_MAX
      : POOL_IDENTITY_REFRESH_RESERVE_MIN,
  );
  const maxScheduledRefresh = maxHourlyRefreshSliceSize(cachedSorted.length, effectiveRefreshCap);
  const selectedRefresh = selectHourlyRefreshSlice(cachedSorted, effectiveRefreshCap, nowMs);
  // Keep head/overflow boundary invariant to sparse/empty refresh slots; fill any unused refresh
  // capacity after the rotating tail so overflow rotation stays fair across all hours.
  const stableUncachedBudget = Math.max(0, budgetLimit - maxScheduledRefresh);
  const unusedRefreshBudget = Math.max(0, maxScheduledRefresh - selectedRefresh.length);

  let head: T[];
  const tail: T[] = [];
  let bonusOverflow: T[] = [];
  let deferredUncached: T[] = [];
  if (uncachedSorted.length <= stableUncachedBudget) {
    head = [...uncachedSorted];
  } else if (stableUncachedBudget === 0) {
    head = [];
    const overflow = uncachedSorted;
    const hour = Math.floor(nowMs / 3_600_000);
    const slotCount = Math.max(Math.ceil(cachedSorted.length / maxScheduledRefresh), POOL_IDENTITY_REFRESH_PERIOD_HOURS);
    const cycle = Math.floor(hour / slotCount);
    const slot = ((hour % slotCount) + slotCount) % slotCount;
    const sparePerCycle = slotCount * maxScheduledRefresh - cachedSorted.length;
    const spareBeforeHour = cycle * sparePerCycle + Math.max(0, slot * maxScheduledRefresh - cachedSorted.length);
    const cyclePeriod = sparePerCycle > 0 ? overflow.length / gcd(overflow.length, sparePerCycle) : 1;
    const spareStart = (((spareBeforeHour + Math.floor(cycle / cyclePeriod)) % overflow.length) + overflow.length) % overflow.length;
    const spareCount = Math.min(unusedRefreshBudget, overflow.length);
    const selectedSpareIndexes = new Set<number>();
    for (let i = 0; i < spareCount; i++) {
      const idx = (spareStart + i) % overflow.length;
      selectedSpareIndexes.add(idx);
      tail.push(overflow[idx]!);
    }
    deferredUncached = overflow.filter((_, idx) => !selectedSpareIndexes.has(idx));
  } else {
    // Reserve at least one rotating tail position whenever oversubscribed so persistently
    // unresolvable high-priority UUIDs can never starve the deferred tail even at tiny remaining budgets.
    const tailCount = Math.min(
      uncachedSorted.length - 1,
      Math.max(1, Math.min(POOL_IDENTITY_TAIL_RESERVE_MAX, Math.floor(stableUncachedBudget / 8))),
    );
    const headCount = stableUncachedBudget - tailCount;
    head = uncachedSorted.slice(0, headCount);
    const overflow = uncachedSorted.slice(headCount);
    const hour = Math.floor(nowMs / 3_600_000);
    const windowSize = Math.min(tailCount, overflow.length);
    const tailPeriod = windowSize > 0 ? overflow.length / gcd(windowSize, overflow.length) : 1;
    const tailStart = windowSize > 0
      ? (((hour * windowSize) % overflow.length) + overflow.length) % overflow.length
      : 0;
    const tailPass = Math.floor(hour / tailPeriod);
    const selectedTailIndexes = new Set<number>();
    const rawTail: T[] = [];
    for (let i = 0; i < windowSize; i++) {
      const idx = (tailStart + i) % overflow.length;
      selectedTailIndexes.add(idx);
      rawTail.push(overflow[idx]!);
    }
    // Rotate starting offset within each repeating tail window so deadline clipping visits every overflow item.
    tail.push(...rotateSlice(rawTail, tailPass));
    const remainingOverflow = overflow.filter((_, idx) => !selectedTailIndexes.has(idx));
    bonusOverflow = remainingOverflow.slice(0, unusedRefreshBudget);
    deferredUncached = remainingOverflow.slice(bonusOverflow.length);
  }

  // Interleave reserved refresh + tail items early before the main head backlog so
  // deadline or rate-limit clipping cannot starve refreshes or tail UUIDs across cycles.
  const selected: T[] = [];
  const frontCount = Math.max(selectedRefresh.length, tail.length);
  for (let i = 0; i < frontCount; i++) {
    if (i < selectedRefresh.length) selected.push(selectedRefresh[i]!);
    if (i < tail.length) selected.push(tail[i]!);
    if (i < head.length) selected.push(head[i]!);
  }
  for (let i = frontCount; i < head.length; i++) {
    selected.push(head[i]!);
  }
  selected.push(...bonusOverflow);
  return { selected, selectedRefreshCount: selectedRefresh.length, deferredUncached };
}

function isEligibleForPoolIdentityFetch(pool: LlamaPool, dexProjects: ReadonlySet<string>): boolean {
  return (pool.project === "uniswap-v4" || dexProjects.has(pool.project)) &&
    pool.exposure !== "single" &&
    pool.tvlUsd >= DEX_LIQUIDITY_POOL_MIN_TVL_USD &&
    !isTrustworthyExactPoolId(pool.pool, pool.project);
}

function poolIdentityLookupPriority(project: string): number {
  if (project === "fluid-dex") return 0;
  if (project === "uniswap-v4") return 1;
  return 2;
}

interface IdentityTarget {
  uuid: string;
  project: string;
  chain: string;
  tokens: string;
  tvlUsd: number;
}

type IdentityEntry = CurveCacheEntry | NonCurveCachedIdentity;

function physicalId(entry: IdentityEntry) {
  return "poolAddress" in entry ? entry.poolAddress : entry.id;
}

function sameIdentity(left: IdentityEntry, right: IdentityEntry) {
  return left.chain === right.chain && left.tokens === right.tokens &&
    ("project" in left ? left.project : "curve-dex") === ("project" in right ? right.project : "curve-dex") &&
    physicalId(left) === physicalId(right);
}

/** Keep both wire formats, including unlisted legacy strings, without renewing positive entries on every read. */
async function persistIdentityCache(
  db: D1Database, key: string, limit: number, cache: Record<string, IdentityEntry | string>,
  evicted: Set<string>, writes: Map<string, IdentityEntry>, nowMs: number, signal?: AbortSignal,
) {
  let changed = false;
  for (const [uuid, entry] of writes) {
    evicted.delete(uuid);
    const prev = cache[uuid];
    if (!prev || typeof prev === "string" || physicalId(entry) === null || !sameIdentity(prev, entry)) changed = true;
  }
  if (!changed && ![...evicted].some((uuid) => Object.hasOwn(cache, uuid))) return;

  const keep = Object.entries(cache).filter(([uuid, entry]) => {
    if (evicted.has(uuid) || writes.has(uuid)) return false;
    return typeof entry === "string" || physicalId(entry) !== null ||
      ("updatedAt" in entry && nowMs - entry.updatedAt < POOL_IDENTITY_NEGATIVE_CACHE_TTL_MS);
  });
  try {
    await setCache(db, key, JSON.stringify(Object.fromEntries([...keep, ...writes].slice(-limit))), signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    // This run already has the identities. A later run can retry the cache write.
  }
}

/** Check cached claims before spending either phase's shared lookup budget. */
async function resolveIdentityTargets<T>(
  eligible: Map<string, IdentityTarget>,
  readCache: (target: IdentityTarget) => { id: string; value: T } | { id: null; updatedAt: number } | undefined,
  budget: PoolIdentityFetchBudget, phaseCap: number, nowMs: number, signal?: AbortSignal,
) {
  const positive = new Map<string, T>();
  const claimants = new Map<string, string>();
  const collisions = new Set<string>();
  const uncached: IdentityTarget[] = [];
  for (const target of eligible.values()) {
    const cached = readCache(target);
    if (!cached || cached.id === null) {
      if (!cached || nowMs - cached.updatedAt >= POOL_IDENTITY_NEGATIVE_CACHE_TTL_MS) uncached.push(target);
      continue;
    }
    const key = `${target.project}:${target.chain}:${cached.id}`;
    const previous = claimants.get(key);
    if (previous !== undefined) {
      collisions.add(previous);
      collisions.add(target.uuid);
    } else {
      claimants.set(key, target.uuid);
    }
    positive.set(target.uuid, cached.value);
  }
  for (const uuid of collisions) {
    positive.delete(uuid);
    uncached.push(eligible.get(uuid)!);
  }
  uncached.sort((a, b) => poolIdentityLookupPriority(a.project) - poolIdentityLookupPriority(b.project) ||
    b.tvlUsd - a.tvlUsd || a.uuid.localeCompare(b.uuid));
  const cached = [...positive.keys()].sort().map((uuid) => eligible.get(uuid)!);
  const { selected, selectedRefreshCount, deferredUncached } = selectBoundedIdentityTargets(
    uncached, cached, budget.summary.rateLimitedStatus == null ? Math.min(phaseCap, budget.remaining) : 0, nowMs,
  );

  const failedProjects = new Set<string>();
  const rowsByProject = new Map<string, unknown[]>();
  let skippedFetchCount = 0;
  let failedFetchCount = 0;
  for (const target of deferredUncached) deferIdentity(budget, target.project);
  const deadlineMs = Date.now() + POOL_IDENTITY_PHASE_BUDGET_MS;
  await mapWithConcurrency(selected, DEX_CURVE_FETCH_CONCURRENCY, async (target) => {
    const outcome = await fetchIdentity(target.uuid, budget, deadlineMs, signal);
    if (outcome === "deferred") {
      skippedFetchCount++;
      deferIdentity(budget, target.project);
    } else if (typeof outcome === "string") {
      budget.summary[outcome]++;
      failedFetchCount++;
      failedProjects.add(target.project);
    } else {
      const rows = rowsByProject.get(target.project) ?? [];
      rows.push(outcome);
      rowsByProject.set(target.project, rows);
    }
  });

  return {
    positive, rowsByProject, failedProjects, collisions, failedFetchCount,
    metadata: {
      fetchedCount: selected.length - skippedFetchCount,
      skippedFetchCount,
      deferredCount: deferredUncached.length,
      cachedCount: cached.length - selectedRefreshCount,
      ...(budget.summary.rateLimitedStatus != null ? { rateLimitedStatus: budget.summary.rateLimitedStatus } : {}),
    },
  };
}

/**
 * Resolve Curve exact physical pool addresses via free per-pool
 * `yields.llama.fi/poolsEnriched?pool=<uuid>` backed by D1 cache
 * (`dex-defillama-curve-identities`). Cached entries are re-verified against
 * chain, sorted EVM token set, and unified cross-UUID injectivity on every run.
 */
async function attachCurvePoolIdentities(
  db: D1Database,
  pools: LlamaPool[],
  budget: PoolIdentityFetchBudget,
  signal?: AbortSignal,
): Promise<CurveIdentityAttachment> {
  // Only a known non-EVM chain is out of scope. Unknown chains and malformed EVM tokens still count as misses.
  let unsupportedChain = 0;
  const curvePools = pools.filter((pool) => {
    if (pool.project !== "curve-dex") return false;
    const chain = CHAIN_META[canonicalExitRouteChain(pool.chain)];
    if (!chain || chain.type === "evm") return true;
    unsupportedChain++;
    return false;
  });
  budget.summary.unsupportedChain = unsupportedChain;
  const curvePoolCount = curvePools.length;
  if (curvePoolCount === 0) {
    return { failedFetchCount: 0, unsupportedChain, curvePoolCount: 0, attachedPoolCount: 0, unmatchedPoolCount: 0, status: "ok" };
  }

  const nowMs = Date.now();
  const cachedRow = await getCache(db, CURVE_IDENTITIES_CACHE_KEY, signal);
  const rawCachedByUuid = parseCurveIdentityCache(tryParseJson(cachedRow?.value, "dex curve pool identities"));

  // Partition EVM-eligible Curve pools into valid positive cache, fresh negative cache, vs uncached.
  const eligibleByUuid = new Map<string, IdentityTarget>();
  for (const pool of curvePools) {
    const tokens = curveTokenSet(pool.underlyingTokens);
    if (tokens === null) continue;
    const chain = canonicalExitRouteChain(pool.chain);
    const existing = eligibleByUuid.get(pool.pool);
    if (!existing || pool.tvlUsd > existing.tvlUsd) {
      eligibleByUuid.set(pool.pool, { uuid: pool.pool, project: pool.project, chain, tokens, tvlUsd: pool.tvlUsd });
    }
  }
  const { positive, rowsByProject, collisions, failedFetchCount, metadata } = await resolveIdentityTargets<CurveCachedIdentity>(
    eligibleByUuid, (target) => {
      const entry = rawCachedByUuid[target.uuid];
      if (!entry || entry.chain !== target.chain || entry.tokens !== target.tokens) return;
      return entry.poolAddress === null ? { id: null, updatedAt: entry.updatedAt } : { id: entry.poolAddress, value: entry };
    }, budget, budget.remaining, nowMs, signal,
  );

  const freshValidByUuid = new Map<string, CurveCachedIdentity>();
  const cleanNonMatchByUuid = new Map<string, CurveNegativeCachedIdentity>();
  const evictedUuids = new Set(collisions);
  const attachedPoolCount = attachDefiLlamaCurvePoolIdentities(curvePools, { data: rowsByProject.get("curve-dex") ?? [] }, {
    cachedByUuid: Object.fromEntries(positive),
    nowMs,
    out: { freshValidByUuid, cleanNonMatchByUuid, evictedUuids, collisions },
  });
  budget.summary.collision += collisions.size;
  await persistIdentityCache(db, CURVE_IDENTITIES_CACHE_KEY, CURVE_IDENTITIES_CACHE_LIMIT, rawCachedByUuid,
    evictedUuids, new Map<string, CurveCacheEntry>([...freshValidByUuid, ...cleanNonMatchByUuid]), nowMs, signal);

  const unmatchedPoolCount = curvePoolCount - attachedPoolCount;
  const status: CurveIdentityAttachment["status"] =
    attachedPoolCount === 0
      ? "unavailable"
      : attachedPoolCount < curvePoolCount
        ? "partial"
        : "ok";
  logWorkerEvent({
    scope: "lib",
    job: "sync-dex-liquidity",
    level: attachedPoolCount === curvePoolCount && failedFetchCount === 0 ? "info" : "warn",
    event: "defillama-curve-identities",
    message: "Joined exact DeFiLlama Curve pool identities",
    metadata: {
      attachedPoolCount,
      curvePoolCount,
      unsupportedChain,
      unmatchedPoolCount,
      ...metadata,
      failedFetchCount,
    },
  });
  return { failedFetchCount, unsupportedChain, curvePoolCount, attachedPoolCount, unmatchedPoolCount, status };
}

/**
 * Name the physical pool behind every non-Curve DEX project's opaque provider
 * UUID via cached mappings (`dex-defillama-pool-identities`) plus bounded
 * per-pool `yields.llama.fi/poolsEnriched?pool=<uuid>` lookups. Runs after DL
 * bodies release and before the Curve chain fan-out at the same 4-wide ceiling.
 */
async function attachNonCurvePoolIdentities(
  db: D1Database,
  pools: LlamaPool[],
  uuids: readonly string[],
  dexProjects: ReadonlySet<string>,
  budget: PoolIdentityFetchBudget,
  signal?: AbortSignal,
): Promise<string[]> {
  const nowMs = Date.now();
  const cached = await getCache(db, POOL_IDENTITIES_CACHE_KEY, signal);
  const rawKnown = parseNonCurveIdentityCache(
    tryParseJson(cached?.value, "dex pool identities"),
  );

  const excludedCachedUuids = new Set<string>();
  const eligibleByUuid = new Map<string, IdentityTarget>();
  pools.forEach((pool, index) => {
    const uuid = uuids[index]!;
    if (pool.project === "curve-dex") return;
    if (isDefiLlamaPoolIdentityExcluded(pool.project, pool.chain)) {
      if (Object.prototype.hasOwnProperty.call(rawKnown, uuid)) {
        excludedCachedUuids.add(uuid);
      }
      return;
    }
    if (!isEligibleForPoolIdentityFetch(pool, dexProjects)) return;
    const chain = canonicalExitRouteChain(pool.chain);
    const tokens = poolIdentityTokenSet(pool.project, chain, pool.underlyingTokens);
    if (!tokens) return;
    const existing = eligibleByUuid.get(uuid);
    if (!existing || pool.tvlUsd > existing.tvlUsd) {
      eligibleByUuid.set(uuid, { uuid, project: pool.project, chain, tokens, tvlUsd: pool.tvlUsd });
    }
  });

  const { positive, rowsByProject, failedProjects, collisions, metadata } = await resolveIdentityTargets<NonCurveCachedIdentity & { id: string }>(
    eligibleByUuid, (target) => {
      const entry = rawKnown[target.uuid];
      if (!entry || typeof entry === "string" || entry.project !== target.project ||
          entry.chain !== target.chain || entry.tokens !== target.tokens) return;
      return entry.id === null ? { id: null, updatedAt: entry.updatedAt } : { id: entry.id, value: { ...entry, id: entry.id } };
    }, budget, MAX_NON_CURVE_POOL_IDENTITY_LOOKUPS_PER_RUN, nowMs, signal,
  );

  // Apply eligibility/exclusions and cached fallback FIRST, then run ONE unified
  // per-project injectivity pass over ALL fresh + cached candidates before persisting.
  const eligibleUuids = new Set(eligibleByUuid.keys());
  const eligibleProjects = new Set<string>();
  for (const target of eligibleByUuid.values()) eligibleProjects.add(target.project);

  const freshValidByUuid = new Map<string, NonCurveCachedIdentity & { id: string }>();
  const cleanNonMatchByUuid = new Map<string, NonCurveCachedIdentity>();
  const evictedUuids = new Set<string>([...excludedCachedUuids, ...collisions]);
  let attachedPoolCount = 0;
  for (const project of eligibleProjects) {
    attachedPoolCount += attachDefiLlamaPoolIdentities(
      pools,
      project,
      { data: rowsByProject.get(project) ?? [] },
      {
        eligibleUuids,
        cachedByUuid: positive,
        nowMs,
        out: { freshValidByUuid, cleanNonMatchByUuid, evictedUuids, collisions },
      },
    );
  }
  budget.summary.collision += collisions.size;
  await persistIdentityCache(db, POOL_IDENTITIES_CACHE_KEY, POOL_IDENTITIES_CACHE_LIMIT, rawKnown,
    evictedUuids, new Map<string, NonCurveCachedIdentity>([...freshValidByUuid, ...cleanNonMatchByUuid]), nowMs, signal);

  const failedList = [...failedProjects].sort();
  if (metadata.fetchedCount || metadata.skippedFetchCount || metadata.deferredCount) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: failedList.length === 0 ? "info" : "warn",
      event: "defillama-pool-identities",
      message: "Joined exact DeFiLlama pool identities",
      metadata: {
        ...metadata,
        attachedPoolCount,
        failedProjects: failedList,
      },
    });
  }
  return failedList;
}

export interface PrimaryDataSources extends DataSources {
  dlYieldsFailureReason?: string;
  /** Bounded reason the Protocols index is unavailable; absent when it loaded. */
  dlProtocolsFailureReason?: string;
}

/** Names the failure class only; provider text never reaches run metadata. */
function classifyPrimaryReadError(error: unknown): string {
  if (isResponseBodyTooLargeError(error)) return "body-over-cap";
  const name = error instanceof Error ? error.name : typeof error;
  return name === "TimeoutError" ? "timeout" : `error:${name.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "unknown"}`;
}

/** The retry helper returns null for a final HTTP error, so its status comes from the observer. */
async function fetchDefiLlamaProtocols(
  signal?: AbortSignal,
): Promise<{ result: FetchWithRetryBodyResult<unknown> | null; failureReason?: string }> {
  let status: number | undefined;
  try {
    const result = await fetchJsonWithRetry<unknown>(
      DEFILLAMA_PROTOCOLS_URL,
      { headers: { "User-Agent": USER_AGENT }, signal },
      2,
      {
        timeoutMs: PRIMARY_SOURCE_JSON_TIMEOUT_MS,
        maxResponseBytes: DEFILLAMA_PROTOCOLS_MAX_RESPONSE_BYTES,
        throwOnFinalNetworkError: true,
        onResponse: (response) => {
          status = response.status;
        },
      },
    );
    if (result?.response.ok) return { result };
    return { result: null, failureReason: status == null ? "no-response" : `http-${status}` };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { result: null, failureReason: classifyPrimaryReadError(error) };
  }
}

/** Load independent sources. Only the consumer can evaluate the direct and registry evidence. */
export async function fetchDataSources(
  graphApiKey: string | null,
  db: D1Database,
  lookups: Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds">,
  signal?: AbortSignal,
  disabled = false,
): Promise<PrimaryDataSources> {
  throwIfAborted(signal);
  let yieldsStatus: number | undefined;
  let dlYieldsFailureReason: string | undefined = disabled ? "disabled" : undefined;
  const dlProtocolsAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.DL_PROTOCOLS, { signal });
  const yieldsAdmission = disabled ? null : await admitDlYieldsFetch(db, signal);

  // Fetch DL first, consume bodies immediately to release connections before Curve batch.
  // Jobs on this trigger run sequentially; consume early to stay within the
  // repo's six-request budget during the Curve parallel phase that follows.
  let [llamaResult, protocolsRead] = await Promise.all([
    yieldsAdmission
      ? fetchJsonWithRetry<unknown>(
          DEFILLAMA_YIELDS_URL,
          { headers: { "User-Agent": USER_AGENT }, signal },
          2,
          {
            timeoutMs: PRIMARY_SOURCE_JSON_TIMEOUT_MS,
            maxResponseBytes: DEFILLAMA_YIELDS_MAX_RESPONSE_BYTES,
            throwOnFinalNetworkError: true,
            onResponse: (response) => { yieldsStatus = response.status; },
          },
        ).catch((error: unknown) => {
          throwIfAborted(signal);
          dlYieldsFailureReason = classifyPrimaryReadError(error);
          return null;
        })
      : Promise.resolve(null),
    dlProtocolsAllowed ? fetchDefiLlamaProtocols(signal) : Promise.resolve(null),
  ]).catch(async (error: unknown) => {
    await yieldsAdmission?.cancel();
    throw error;
  });

  if (signal?.aborted) await yieldsAdmission?.cancel();
  throwIfAborted(signal);
  // Index active projects before admitting a Yields census. Missing Protocols remains a separate veto.
  const dexProjects = new Set<string>();
  if (Array.isArray(protocolsRead?.result?.body)) {
    const rows: unknown[] = protocolsRead.result.body;
    for (const row of rows) {
      if (isRecord(row) && typeof row.slug === "string" && row.category === "Dexs" &&
          !row.deadFrom && !row.rugged && !row.deprecated) {
        dexProjects.add(row.slug);
      }
    }
  }
  // --- DL Yields (consume body to release connection) ---
  let pools: LlamaPool[] = [];
  let rawPoolCount = 0;
  const poolRejections: PoolProcessingRejection[] = [];
  const fallbackDexProjects = new Set<string>();
  let dlYieldsAvailable = false;

  if (yieldsAdmission) {
    if (llamaResult?.response.ok) {
      try {
        const llamaPayload = DefiLlamaYieldsPayloadSchema.safeParse(llamaResult.body);
        const llamaData = llamaPayload.success ? llamaPayload.data : null;
        const validated = llamaData?.data && filterValidDlPools(llamaData.data, "DEX DeFiLlama yields fetch");
        if (llamaData?.data && validated && validated.pools.length >= MIN_DL_YIELDS_DISTINCT_POOLS) {
          const rawPools = llamaData.data;
          rawPoolCount = rawPools.length;
          for (const pool of rawPools) {
            if (pool == null || typeof pool !== "object") continue;
            const candidate = pool as { project?: unknown; exposure?: unknown };
            if (typeof candidate.project !== "string" || candidate.exposure === "single") continue;
            fallbackDexProjects.add(candidate.project);
          }
          const compacted = compactPrimaryPoolsForTrackedStablecoins(rawPools, lookups);
          logWorkerEvent({
            scope: "lib",
            job: "sync-dex-liquidity",
            level: "info",
            event: "defillama-yields-loaded",
            message: "Got pools from DeFiLlama yields",
            metadata: {
              rawPoolCount,
              distinctPoolCount: compacted.distinctPoolCount,
              rejectedUntrackedCount: compacted.rejectedUntrackedCount,
            },
          });

          // The Yield projection omits DEX-only fields such as volume. Disagreements
          // there also invalidate the observation before it can prove availability.
          if (compacted.distinctPoolCount < MIN_DL_YIELDS_DISTINCT_POOLS) {
            dlYieldsFailureReason = "short-payload";
            throw new Error("Too few distinct valid DEX observations in Yields payload");
          }
          // A `fables` row is the staked share of a Uniswap V4 pool that is already
          // counted whole under its own pool id.
          pools = compacted.pools.filter((pool) => pool.project !== "fables");
          // Only validated, tracked rows that could enter DEX scoring prove the feed is usable.
          const projects = dexProjects.size ? dexProjects : fallbackDexProjects;
          if (!pools.some((pool) => pool.exposure === "multi" && isDexPoolCandidate(pool, projects))) {
            dlYieldsFailureReason = "no-usable-tracked-pools";
            throw new Error("No usable tracked DEX pools in Yields payload");
          }
          poolRejections.push(...compacted.rejections);
          await yieldsAdmission.settle(true);
          dlYieldsAvailable = true;
          // Cache minimal stablecoin pool data for yield sync (avoids redundant 13MB re-fetch).
          // Every identifiable row the reader's `filterValidDlPools` rejects (malformed
          // symbol, TVL, exposure, ...) stays in the payload, so the cached path names
          // the same unavailable pin ids as a direct fetch instead of the pin vanishing
          // here and reading as dead (R2/R6).
          try {
            const minimalPools = rawPools.filter(createDlStablecoinPoolsCacheRowPredicate()).map((p) => ({
              pool: p.pool,
              chain: p.chain,
              project: p.project,
              symbol: p.symbol,
              poolMeta: p.poolMeta ?? null,
              tvlUsd: p.tvlUsd,
              apy: p.apy,
              apyBase: p.apyBase,
              apyReward: p.apyReward,
              apyMean30d: p.apyMean30d ?? p.apy,
              stablecoin: p.stablecoin,
              exposure: p.exposure,
              underlyingTokens: p.underlyingTokens ?? null,
            }));
            if (validated.pools.some(createYieldRelevantDlPoolPredicate())) {
              await setCache(db, "dl-stablecoin-pools", buildDlStablecoinPoolsCache(minimalPools), signal);
            }
          } catch (e) {
            throwIfAborted(signal);
            logWorkerEvent({
              scope: "lib",
              job: "sync-dex-liquidity",
              level: "warn",
              event: "yield-pool-cache-failed",
              message: "Failed to cache stablecoin pools for yield sync",
              error: e,
            });
          }
          if (compacted.rejectedPoolCount > 0) {
            logWorkerEvent({
              scope: "lib",
              job: "sync-dex-liquidity",
              level: "warn",
              event: "defillama-pools-quarantined",
              message: "Quarantined malformed DeFiLlama pool rows",
              metadata: {
                reason: compacted.rejections.length === 1 ? compacted.rejections[0]!.reason : "invalid-pool-rows",
                rejectedPoolCount: compacted.rejectedPoolCount,
                poolIds: compacted.rejectedPoolIds,
              },
            });
          }
          if (compacted.skippedUntrackedCount > 0) {
            logWorkerEvent({
              scope: "lib",
              job: "sync-dex-liquidity",
              level: "info",
              event: "defillama-pools-compacted",
              message: "Retained DeFiLlama pools with tracked tokens",
              metadata: {
                retainedPoolCount: compacted.retainedPoolCount,
                skippedUntrackedCount: compacted.skippedUntrackedCount,
              },
            });
          }
        } else {
          await yieldsAdmission.settle(false);
          dlYieldsFailureReason = llamaPayload.success ? "short-payload" : "invalid-payload";
          const issue = llamaPayload.success ? null : llamaPayload.error.issues[0];
          logWorkerEvent({
            scope: "lib",
            job: "sync-dex-liquidity",
            level: "warn",
            event: "defillama-yields-degraded",
            message: issue
              ? `DeFiLlama yields payload failed schema validation at ${issue.path.join(".") || "root"}: ${issue.message}`
              : "DeFiLlama returned too few pools",
            metadata: { poolCount: llamaData?.data?.length ?? 0, distinctPoolCount: validated?.pools.length ?? 0 },
          });
        }
      } catch (e) {
        throwIfAborted(signal);
        dlYieldsFailureReason ??= classifyPrimaryReadError(e);
        pools = [];
        rawPoolCount = 0;
        poolRejections.length = 0;
        fallbackDexProjects.clear();
        dlYieldsAvailable = false;
        logWorkerEvent({
          scope: "lib",
          job: "sync-dex-liquidity",
          level: "warn",
          event: "defillama-yields-parse-failed",
          message: "DeFiLlama yields response parse failed",
          error: toErrorMessage(e),
        });
        await yieldsAdmission.settle(false);
      }
    } else {
      logWorkerEvent({
        scope: "lib",
        job: "sync-dex-liquidity",
        level: "warn",
        event: "defillama-yields-fetch-failed",
        message: "DeFiLlama yields fetch failed; CG/GT will be the primary pool source",
      });
      yieldsStatus ??= llamaResult?.response.status;
      dlYieldsFailureReason ??= yieldsStatus == null ? "no-response" : `http-${yieldsStatus}`;
      await yieldsAdmission.settle(false, yieldsStatus);
    }
  } else if (!disabled) {
    dlYieldsFailureReason = "circuit-open";
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: "warn",
      event: "defillama-yields-circuit-open",
      message: "DL yields circuit open; CG/GT will be the primary pool source",
    });
  }
  llamaResult = null;

  const uuids = pools.map((pool) => pool.pool);

  // --- DL Protocols (consume body to release connection) ---
  const nonDexProjects = new Set<string>();
  const protocolTvlCaps = new Map<string, number>();
  let dlProtocolsAvailable = false;
  let dlProtocolsFailureReason = protocolsRead ? protocolsRead.failureReason : "circuit-open";

  if (dlProtocolsAllowed) {
    if (protocolsRead?.result) {
      try {
        if (!Array.isArray(protocolsRead.result.body)) {
          dlProtocolsFailureReason = "invalid-payload";
          throw new Error("DefiLlama protocols payload is not an array");
        }
        const protocols = protocolsRead.result.body as DefiLlamaProtocolRow[];
        try {
          await setCache(db, CIRCUIT_SOURCE.DL_PROTOCOLS, buildProtocolCategoryCachePayload(protocols), signal);
        } catch (cacheError) {
          if (signal?.aborted) {
            throw cacheError;
          }
          // Non-critical: the run has already loaded the categories it needs.
        }
        for (const p of protocols) {
          if (typeof p.slug !== "string") continue;
          if (p.category !== "Dexs") {
            if (typeof p.category === "string" && p.category.trim()) nonDexProjects.add(p.slug);
            continue;
          }
          if (!dexProjects.has(p.slug)) continue;
          // Store TVL cap keyed by normalized protocol name for CG/GT pool sanity checks
          if (p.tvl && p.tvl > 0) {
            const norm = normalizeProtocol(p.slug);
            protocolTvlCaps.set(norm, (protocolTvlCaps.get(norm) ?? 0) + p.tvl);
          }
        }
        dlProtocolsAvailable = dexProjects.size > 0;
        if (!dlProtocolsAvailable) dlProtocolsFailureReason = "no-active-dex-projects";
        await recordOutcome(db, CIRCUIT_SOURCE.DL_PROTOCOLS, dlProtocolsAvailable);
        if (dlProtocolsAvailable) {
          logWorkerEvent({
            scope: "lib",
            level: "info",
            event: "active_dex_projects_loaded",
            job: "sync-dex-liquidity",
            provider: "defillama",
            message: "Active DEX projects loaded",
            metadata: { projectCount: dexProjects.size, tvlCapCount: protocolTvlCaps.size },
          });
        } else {
          logWorkerEvent({
            scope: "lib",
            job: "sync-dex-liquidity",
            level: "warn",
            event: "defillama-protocols-empty",
            message: "DeFiLlama protocols response had zero active DEX projects",
          });
        }
      } catch (e) {
        if (!dlProtocolsAvailable) dlProtocolsFailureReason ??= classifyPrimaryReadError(e);
        logWorkerEvent({
          scope: "lib",
          job: "sync-dex-liquidity",
          level: "warn",
          event: "defillama-protocols-parse-failed",
          message: "DeFiLlama protocols response parse failed",
          error: toErrorMessage(e),
        });
        await recordOutcome(db, CIRCUIT_SOURCE.DL_PROTOCOLS, false);
      }
    } else {
      logWorkerEvent({
        scope: "lib",
        job: "sync-dex-liquidity",
        level: "warn",
        event: "defillama-protocols-fetch-failed",
        message: "DeFiLlama protocols fetch failed; dead-protocol filtering is degraded",
        metadata: { reason: dlProtocolsFailureReason },
      });
      await recordOutcome(db, CIRCUIT_SOURCE.DL_PROTOCOLS, false);
    }
  } else {
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: "warn",
      event: "defillama-protocols-circuit-open",
      message: "DL protocols circuit open; dead-protocol filtering is degraded",
    });
  }
  protocolsRead = null;

  if (dexProjects.size === 0 && fallbackDexProjects.size > 0) {
    for (const project of fallbackDexProjects) dexProjects.add(project);
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: "warn",
      event: "fallback-dex-projects",
      message: "Using fallback DEX project set from yields because the protocol index is unavailable",
      metadata: { projectCount: dexProjects.size },
    });
  }

  // Both DL bodies have been released. Resolve Curve exact identities first
  // (deduplicated + D1-cached), then non-Curve DEX pool identities (Fluid, V4,
  // and remaining DEX projects) under a shared lookup budget and 402/410/429 stop,
  // before Curve's 4-wide chain fan-out.
  const poolIdentityBudget: PoolIdentityFetchBudget = {
    remaining: MAX_POOL_IDENTITY_LOOKUPS_PER_RUN,
    deferredProjects: new Set(),
    summary: { deferred: 0, deferredProjects: 0, transport: 0, refusal: 0, malformed: 0, collision: 0, unsupportedChain: 0 },
  };
  const curveIdentityAttachment = dlYieldsAvailable
    ? await attachCurvePoolIdentities(db, pools, poolIdentityBudget, signal) : undefined;
  const poolIdentityFailedProjects = dlYieldsAvailable
    ? await attachNonCurvePoolIdentities(db, pools, uuids, dexProjects, poolIdentityBudget, signal) : [];

  // DeFiLlama bodies are consumed before Curve opens its bounded request batch.
  let curvePayloads: (CurveApiPayload | null)[];
  let curveFailedChains: string[];
  const curveCircuitAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.CURVE_LIQUIDITY_API);

  if (curveCircuitAllowed) {
    curvePayloads = await fetchCurveCensus(signal);
    curveFailedChains = CURVE_CHAINS.filter((_, index) => curvePayloads[index] == null);
    await recordOutcome(db, CIRCUIT_SOURCE.CURVE_LIQUIDITY_API, curveFailedChains.length === 0);
  } else {
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: "warn",
      event: "curve-liquidity-circuit-open",
      message: "Curve liquidity API circuit open; skipping Curve pool data",
    });
    curvePayloads = CURVE_CHAINS.map(() => null);
    // The circuit skipped the fan-out; nothing was read, so no chain failed.
    curveFailedChains = [];
  }

  throwIfAborted(signal);
  return {
    pools,
    rawPoolCount,
    poolRejections,
    dexProjects,
    nonDexProjects,
    protocolTvlCaps,
    curvePayloads,
    curveFailedChains,
    curveIdentityAttachment,
    poolIdentityFailedProjects,
    poolIdentity: poolIdentityBudget.summary,
    graphApiKey,
    dlYieldsAvailable,
    dlYieldsFailureReason,
    dlProtocolsAvailable,
    ...(dlProtocolsFailureReason == null ? {} : { dlProtocolsFailureReason }),
  };
}

/** Shared body-bounded census for the live lane and read-only replay. */
export async function fetchCurveCensus(signal?: AbortSignal): Promise<(CurveApiPayload | null)[]> {
  return mapWithConcurrency(CURVE_CHAINS, DEX_CURVE_FETCH_CONCURRENCY, async (chain) => {
    const readStartedAtSec = Math.floor(Date.now() / 1000);
    const result = await fetchJsonWithRetry<unknown>(
      curvePoolsApiUrl(chain),
      { headers: { "User-Agent": USER_AGENT }, signal },
      2,
      { timeoutMs: PRIMARY_SOURCE_JSON_TIMEOUT_MS, maxResponseBytes: CURVE_MAX_RESPONSE_BYTES },
    ).catch(() => {
      throwIfAborted(signal);
      return null;
    });
    const payload = result && CurveApiPayloadSchema.safeParse(result.body);
    if (!payload?.success || !payload.data.data?.poolData) return null;
    return {
      success: payload.data.success,
      generatedTimeMs: payload.data.generatedTimeMs,
      data: { poolData: payload.data.data.poolData },
      readStartedAtSec,
    };
  });
}

function parseCurveAmplification(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return parseStrictFiniteDecimal(value);
}

/**
 * Full row validation that runs before any lookup map is touched: a row that
 * could change pool identity or coin-set uniqueness is quarantined whole and
 * marks its chain census incomplete instead of being skipped silently.
 */
function isMalformedCurveApiRow(pool: unknown): boolean {
  const isObjectArray = (value: unknown) =>
    Array.isArray(value) && value.every((entry) => entry != null && typeof entry === "object");
  const optional = (value: unknown, type: "string" | "number" | "boolean") =>
    value == null || typeof value === type;
  if (pool == null || typeof pool !== "object") return true;
  const row = pool as Partial<Record<keyof CurvePool, unknown>>;
  return (
    typeof row.address !== "string" ||
    row.address.trim().length === 0 ||
    !isObjectArray(row.coins) ||
    (row.coins as unknown[]).length < 2 ||
    (row.coins as Record<string, unknown>[]).some(
      (coin) => typeof coin.symbol !== "string" || !optional(coin.address, "string"),
    ) ||
    (row.underlyingCoins != null && !isObjectArray(row.underlyingCoins)) ||
    parseCurveAmplification(row.amplificationCoefficient) == null ||
    typeof row.usdTotal !== "number" ||
    !Number.isFinite(row.usdTotal) ||
    !optional(row.registryId, "string") ||
    !optional(row.isMetaPool, "boolean") ||
    !optional(row.isBroken, "boolean") ||
    !optional(row.basePoolAddress, "string") ||
    !optional(row.creationTs, "number")
  );
}

/** Parse Curve API responses into pool lookup maps and per-token price observations. */
export async function buildCurveLookups(
  curvePayloads: (CurveApiPayload | null)[],
  symbolToIds: Map<string, string[]>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  chainAddressToId: Map<string, string>,
  references?: PriceValidationReferences,
): Promise<CurveLookups> {
  const curvePoolMap = new Map<string, CurvePoolEntry>();
  const nativeCandidates: NativePoolCandidate[] = [];
  const belowFloorKeys: BelowFloorReserveMap = new Map();
  const curvePoolCandidatesByFingerprint = new Map<string, CurvePoolEntry[]>();
  const priceObservations = new Map<string, DexPriceObs[]>();
  // DeFiLlama yields rows carry UUID pool ids, so the address key alone never
  // matches them; the coin-set fingerprint gives an address-grade join. Two
  // physical pools sharing an identical coin set are ambiguous and fail
  // closed to the weaker symbol path.
  const ambiguousFingerprints = new Set<string>();
  const ambiguousSymbolKeys = new Set<string>();
  const aboveFloorAddressesByFp = new Map<string, Set<string>>();
  const belowFloorAddressesByFp = new Map<string, Set<string>>();

  // A chain whose census lost a row cannot prove a coin-set fingerprint is
  // unique, so consumers must not infer a physical pool from it.
  const curveIncompleteCensusChains = new Set<string>();
  const quarantinedRowsByChain: Record<string, number> = {};
  const parseErrorLoggedChains = new Set<string>();
  const quarantineRow = (chain: string, error?: unknown) => {
    curveIncompleteCensusChains.add(canonicalExitRouteChain(chain));
    quarantinedRowsByChain[chain] = (quarantinedRowsByChain[chain] ?? 0) + 1;
    // One sample error per chain; the census summary below carries the counts.
    if (error !== undefined && !parseErrorLoggedChains.has(chain)) {
      parseErrorLoggedChains.add(chain);
      logWorkerEvent({
        scope: "lib",
        job: "sync-dex-liquidity",
        level: "warn",
        event: "curve-pool-row-parse-failed",
        message: "Quarantined a Curve pool row that failed to parse",
        metadata: { chain },
        error,
      });
    }
  };

  for (let i = 0; i < CURVE_CHAINS.length; i++) {
    const json = curvePayloads[i];
    if (!json) continue;
    const chain = CURVE_CHAINS[i];
    const curvePools: unknown = json.data?.poolData;
    if (!Array.isArray(curvePools)) {
      quarantineRow(chain);
      continue;
    }
    // Registry aliases must agree on physical reserves and pool shape. A later
    // malformed, broken or below-floor twin cannot leave the first row live.
    const generated = json.generatedTimeMs;
    const nowMs = Date.now();
    // This clock attests the census only. REST token marks still lack a price clock.
    const freshCensus = json.success === true && typeof generated === "number" &&
      Number.isSafeInteger(generated) && generated > 0 && generated <= nowMs &&
      nowMs - generated <= DEX_FRESHNESS_SEC * 1000;
    const nativeByAddress = new Map<string, NativeCurveCandidate | null>();
    const reserveTotalByAddress = new Map<string, number>();
    const firstAliasByAddress = new Map<string, CurvePool>();
    const conflictingAliases = new Set<string>();
    const prepared: {
      entry: CurvePoolEntry;
      lowerAddress: string;
      coinSymbols: string;
      fingerprintKey: string | null;
      observations: [string, DexPriceObs][];
    }[] = [];
    for (const pool of curvePools as CurvePool[]) {
      const physicalId = canonicalEvmAddress(pool?.address, { allowZero: false });
      const prior = physicalId ? nativeByAddress.get(physicalId) : undefined;
      if (physicalId) nativeByAddress.set(physicalId, null);
      // v2: skip broken/deprecated pools before active-pool field validation.
      if (pool != null && typeof pool === "object" && (pool as { isBroken?: unknown }).isBroken === true) continue;
      if (isMalformedCurveApiRow(pool)) {
        quarantineRow(chain);
        continue;
      }
      // Everything is derived before any lookup map is mutated, so a row that
      // throws mid-way never leaves a partial address/symbol/fingerprint trace.
      try {
        // Keep the first valuation even if an intervening row disqualifies the native candidate.
        const lowerAddress = physicalId ?? pool.address.toLowerCase();
        const firstAlias = firstAliasByAddress.get(lowerAddress);
        if (!firstAlias) firstAliasByAddress.set(lowerAddress, pool);
        else if (!sameCurveApiValuation(firstAlias, pool)) {
          conflictingAliases.add(lowerAddress);
          quarantineRow(chain);
          continue;
        }
        const A = parseCurveAmplification(pool.amplificationCoefficient);
        if (A == null) {
          quarantineRow(chain);
          continue;
        }

        const lite = CURVE_LITE_DEPLOYMENTS.has(chain);
        const coinBalances = pool.coins.map(curveApiCoinBalance);
        const totalUsd = curveApiTotalBalance(coinBalances);
        const balanceComplete = Number.isFinite(totalUsd);
        let balanceRatio: number | null = null;
        if (balanceComplete) {
          const minBal = coinBalances.reduce((m, { usdBalance }) => Math.min(m, usdBalance!), Infinity);
          const maxBal = coinBalances.reduce((m, { usdBalance }) => Math.max(m, usdBalance!), -Infinity);
          balanceRatio = maxBal > 0 ? minBal / maxBal : 0;
        }
        const balanceDetails = balanceComplete
          ? coinBalances.map(({ coin, usdBalance }) => ({
              symbol: coin.symbol,
              balancePct: totalUsd > 0 ? Math.round((usdBalance! / totalUsd) * 1000) / 10 : 0,
              isTracked: symbolToIds.has(normalizeDexSymbol(coin.symbol)),
            }))
          : undefined;
        // v7.2: each tracked coin is penalised only for its own excess.
        let balanceRatioById: Record<string, number> | undefined;
        if (balanceComplete && totalUsd > 0) {
          const sides = new Map<string, { share: number; coins: number }>();
          for (const { coin, usdBalance } of coinBalances) {
            const resolved = resolveTrackedStablecoinId(
              { chain, address: typeof coin.address === "string" ? coin.address : "", symbol: coin.symbol },
              { chainAddressToId, symbolToChainScopedIds },
            );
            if (resolved.status !== "matched" || !resolved.stablecoinId) continue;
            const side = sides.get(resolved.stablecoinId) ?? { share: 0, coins: 0 };
            side.share += usdBalance! / totalUsd;
            side.coins += 1;
            sides.set(resolved.stablecoinId, side);
          }
          for (const [id, side] of sides) {
            const ratio = trackedSideBalanceRatio(side.share, side.coins / pool.coins.length);
            if (ratio != null) (balanceRatioById ??= {})[id] = ratio;
          }
        }

        const coinSymbols = pool.coins
          .map((c) => normalizeDexSymbol(c.symbol))
          .sort()
          .join("-");
        const tokenPrices: Record<string, number> = {};
        // Exact physical coin identity is retained for reviewed direct-quote
        // adapters, including the base LP leg of a metapool. Reserve
        // simulation remains limited to complete non-meta, non-LP rows.
        const poolCoins = coinBalances.map(({ coin, decimals }) => {
          if (
            !coin.address?.trim() ||
            decimals == null ||
            !Number.isInteger(decimals) ||
            decimals < 0 ||
            decimals > 255 ||
            !Number.isFinite(coin.usdPrice) || !(coin.usdPrice > 0)
          ) {
            return null;
          }
          return {
            address: coin.address,
            symbol: coin.symbol,
            decimals,
            usdPrice: coin.usdPrice,
            isBasePoolLpToken: coin.isBasePoolLpToken === true,
          };
        });
        const executionCoins = coinBalances.map(({ raw, usdBalance }, index) => {
          const identity = poolCoins[index];
          const balance = identity != null && raw != null ? raw / 10 ** identity.decimals : null;
          if (
            identity == null ||
            identity.isBasePoolLpToken ||
            balance == null || !Number.isFinite(balance) ||
            usdBalance == null || !Number.isFinite(usdBalance) ||
            balance <= 0
          ) return null;
          return {
            address: identity.address,
            symbol: identity.symbol,
            decimals: identity.decimals,
            balance,
            usdPrice: identity.usdPrice,
          };
        });
        const poolIdentityComplete = poolCoins.every((coin) => coin !== null);
        const retainCompositePoolIdentity = shouldRetainCurveCompositePoolIdentity(
          chain,
          pool.address,
        );
        const underlyingCoins = pool.underlyingCoins?.map((coin) => {
          const decimals = parseStrictFiniteDecimal(coin.decimals);
          if (
            !coin.address?.trim() ||
            !coin.symbol?.trim() ||
            decimals == null ||
            !Number.isInteger(decimals) ||
            decimals < 0 ||
            decimals > 255 ||
            !Number.isFinite(coin.usdPrice) || !(coin.usdPrice > 0)
          ) return null;
          return {
            address: coin.address,
            symbol: coin.symbol,
            decimals,
            usdPrice: coin.usdPrice,
          };
        });
        const underlyingIdentityComplete =
          underlyingCoins != null &&
          underlyingCoins.length >= 2 &&
          underlyingCoins.length <= 8 &&
          underlyingCoins.every((coin) => coin !== null);
        const executionComplete =
          pool.isMetaPool !== true &&
          pool.coins.length >= 2 &&
          pool.coins.length <= 8 &&
          executionCoins.every((coin) => coin !== null);

        const liteNgCoins = !executionComplete && lite && !pool.isMetaPool &&
          pool.registryId === "factory-stable-ng" && coinBalances.every(({ coin, decimals }) =>
            !coin.isBasePoolLpToken && decimals != null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36)
          ? coinBalances.map(({ coin, decimals }) => ({ address: coin.address, symbol: coin.symbol, decimals: decimals! }))
          : undefined;
        const permanentLiquidity = resolvePermanentLiquidity(chain, pool.address, pool.totalSupply);
        const curveBasePoolOverlap = resolveCurveBasePoolOverlap(chain, pool, coinBalances);
        const entry: CurvePoolEntry = {
          poolAddress: pool.address,
          apiIsBroken: false,
          A,
          balanceRatio,
          ...(balanceRatioById ? { balanceRatioById } : {}),
          // A metapool's TVL includes its base-LP leg: that leg is the counterparty
          // depth, and no tracked coin is credited with it through this pool.
          tvl: pool.usdTotal,
          registryId: pool.registryId ?? "",
          isMetaPool: pool.isMetaPool ?? false,
          ...(pool.basePoolAddress && retainCompositePoolIdentity
            ? { basePoolAddress: pool.basePoolAddress }
            : {}),
          creationTs: pool.creationTs ?? 0,
          balanceDetails,
          tokenPrices,
          ...(permanentLiquidity ? { permanentLiquidity } : {}),
          ...(curveBasePoolOverlap ? { curveBasePoolOverlap } : {}),
          priceObservedAt: null,
          ...(poolIdentityComplete && retainCompositePoolIdentity
            ? { poolCoins: poolCoins as NonNullable<CurvePoolEntry["poolCoins"]> }
            : {}),
          ...(underlyingIdentityComplete && retainCompositePoolIdentity
            ? {
                underlyingCoins:
                  underlyingCoins as NonNullable<CurvePoolEntry["underlyingCoins"]>,
              }
            : {}),
          ...(liteNgCoins ? { liteNgCoins } : {}),
          ...(executionComplete
            ? { executionCoins: executionCoins as NonNullable<CurvePoolEntry["executionCoins"]> }
            : {}),
        };
        const curveCoinAddresses = pool.coins.map((coin) => coin.address);
        const hasCompleteCurveCoinAddresses = curveCoinAddresses.every(
          (address): address is string => typeof address === "string" && address.trim().length > 0,
        );
        const fingerprintKey = hasCompleteCurveCoinAddresses
          ? buildPoolFingerprint(chain, "curve", curveCoinAddresses)
          : null;
        const observations: [string, DexPriceObs][] = [];
        // Extract per-token price observations for DEX cross-validation
        // Filter: pool TVL >= $50K, balance ratio >= 0.3, coin has valid usdPrice
        // API Core can infer its USD prices from this same pool, without an observation clock.
        if (!lite && pool.usdTotal >= DEX_PRICE_OBSERVATION_MIN_TVL_USD && balanceRatio != null && balanceRatio >= 0.3) {
          const identity = buildPoolIdentity({
            chain,
            protocol: "curve",
            poolAddressOrId: pool.address,
            tokenAddresses: hasCompleteCurveCoinAddresses ? curveCoinAddresses : [],
            poolType: isCryptoSwap(pool.registryId ?? "") ? "curve-cryptoswap" : "curve-stableswap",
            isStable: true,
          });
          for (const coin of pool.coins) {
            if (!coin.usdPrice || coin.usdPrice <= 0) continue;
            const resolved = resolveTrackedStablecoinId(
              { chain, address: typeof coin.address === "string" ? coin.address : "", symbol: coin.symbol },
              { chainAddressToId, symbolToChainScopedIds },
            );
            if (resolved.status !== "matched" || !resolved.stablecoinId) continue;
            if (!isPlausibleDexObservationPrice(resolved.stablecoinId, coin.usdPrice, references)) continue;
            tokenPrices[resolved.stablecoinId] = coin.usdPrice;
            observations.push([resolved.stablecoinId, {
              price: coin.usdPrice,
              observedAt: null,
              tvl: pool.usdTotal,
              chain,
              protocol: "curve",
              ...buildDexPriceObservationIdentity(identity),
              sourceFamily: "dl",
            }]);
          }
        }
        if (physicalId && prior !== null && poolIdentityComplete && balanceComplete &&
            pool.usdTotal >= 0 && pool.registryId?.trim() &&
            curveCoinAddresses.every((address) => canonicalEvmAddress(address) != null) &&
            new Set(curveCoinAddresses.map((address) => address.toLowerCase())).size === curveCoinAddresses.length &&
            coinBalances.some(({ coin }) => chainAddressToId.has(`${chain}:${coin.address.toLowerCase()}`))) {
          const candidate: NativePoolCandidate = {
            chain, physicalId, protocol: "curve", curve: entry,
            tokens: poolCoins.map((coin) => ({ ...coin!, address: coin!.address.toLowerCase() })),
            balances: coinBalances.map(({ raw, decimals }) => raw! / 10 ** decimals!),
            tvlUsd: Math.min(pool.usdTotal, totalUsd),
            creationTs: Number.isSafeInteger(pool.creationTs) && pool.creationTs > 0 ? pool.creationTs : null,
            indexedAtSec: null,
          };
          if (!prior || sameCurveReserves(prior, candidate)) {
            nativeByAddress.set(physicalId, candidate);
            reserveTotalByAddress.set(physicalId, totalUsd);
          } else {
            conflictingAliases.add(physicalId);
            quarantineRow(chain);
          }
        }
        prepared.push({ entry, lowerAddress, coinSymbols, fingerprintKey, observations });
      } catch (err) {
        quarantineRow(chain, err);
      }
    }
    // Project only after comparing every alias, so no arrival order can leak
    // a conflicting reserve, mark or fingerprint into Yields enrichment.
    for (const { entry, lowerAddress, coinSymbols, fingerprintKey, observations } of prepared) {
      if (conflictingAliases.has(lowerAddress)) continue;
      curvePoolMap.set(`${chain}:${lowerAddress}`, entry);
      // A row without a complete coin-address set never enters the fingerprint
      // census, so no sibling on its chain can be proven unique by coin set.
      if (!fingerprintKey) curveIncompleteCensusChains.add(canonicalExitRouteChain(chain));
      if (fingerprintKey) {
        const targetAddressesByFp = entry.tvl >= DEX_LIQUIDITY_POOL_MIN_TVL_USD
          ? aboveFloorAddressesByFp
          : belowFloorAddressesByFp;
        const addresses = targetAddressesByFp.get(fingerprintKey) ?? new Set<string>();
        addresses.add(lowerAddress);
        targetAddressesByFp.set(fingerprintKey, addresses);
      }
      if (
        fingerprintKey &&
        entry.tvl >= DEX_LIQUIDITY_POOL_MIN_TVL_USD &&
        !ambiguousFingerprints.has(fingerprintKey)
      ) {
        const candidates = curvePoolCandidatesByFingerprint.get(fingerprintKey) ?? [];
        const existingPhysicalPoolIndex = candidates.findIndex(
          (candidate) => candidate.poolAddress?.toLowerCase() === lowerAddress,
        );
        if (existingPhysicalPoolIndex >= 0) {
          // Curve may expose one physical pool through more than one registry
          // view. Keep the latest address-key winner as one candidate instead
          // of turning registry aliases into a false coin-set collision.
          candidates[existingPhysicalPoolIndex] = entry;
        } else {
          candidates.push(entry);
        }
        curvePoolCandidatesByFingerprint.set(fingerprintKey, candidates);
        if (existingPhysicalPoolIndex >= 0) {
          curvePoolMap.set(fingerprintKey, entry);
        } else if (curvePoolMap.has(fingerprintKey)) {
          curvePoolMap.delete(fingerprintKey);
          ambiguousFingerprints.add(fingerprintKey);
        } else {
          curvePoolMap.set(fingerprintKey, entry);
        }
      } else if (fingerprintKey && entry.tvl >= DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
        const candidates = curvePoolCandidatesByFingerprint.get(fingerprintKey) ?? [];
        const existingPhysicalPoolIndex = candidates.findIndex(
          (candidate) => candidate.poolAddress?.toLowerCase() === lowerAddress,
        );
        if (existingPhysicalPoolIndex >= 0) candidates[existingPhysicalPoolIndex] = entry;
        else candidates.push(entry);
        curvePoolCandidatesByFingerprint.set(fingerprintKey, candidates);
      }
      // Only >=$10k pools may populate symbol fallback; distinct >=$10k pools
      // sharing a symbol key fail closed so dust clones never overwrite live pools.
      if (entry.tvl >= DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
        const symbolKey = `${chain}:${coinSymbols}`;
        if (!ambiguousSymbolKeys.has(symbolKey)) {
          const existingSymEntry = curvePoolMap.get(symbolKey);
          if (!existingSymEntry || existingSymEntry.poolAddress?.toLowerCase() === lowerAddress) {
            curvePoolMap.set(symbolKey, entry);
          } else {
            curvePoolMap.delete(symbolKey);
            ambiguousSymbolKeys.add(symbolKey);
          }
        }
      }

      for (const [stablecoinId, observation] of observations) {
        const obs = priceObservations.get(stablecoinId) ?? [];
        obs.push(observation);
        priceObservations.set(stablecoinId, obs);
      }
    }
    // Positive proof and conclusive negative observations require the same census clock.
    if (!freshCensus) continue;
    for (const candidate of nativeByAddress.values()) {
      if (!candidate || conflictingAliases.has(candidate.physicalId)) continue;
      if (candidate.tvlUsd < DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
        const reserveTotalUsd = reserveTotalByAddress.get(candidate.physicalId);
        if (reserveTotalUsd != null && reserveTotalUsd < DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
          recordBelowFloorReserve(belowFloorKeys, canonicalExitRouteScopedKey(chain, candidate.physicalId), reserveTotalUsd);
        }
        continue;
      }
      candidate.curve.censusReservesConfirmed = true;
      nativeCandidates.push(candidate);
    }
  }
  if (curveIncompleteCensusChains.size > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: "warn",
      event: "curve-census-incomplete",
      message: "Quarantined malformed Curve rows; coin-set fingerprint joins are suppressed on these chains",
      metadata: { quarantinedRowsByChain },
    });
  }
  const curveBelowFloorTwinFingerprints = new Set<string>();
  for (const [fingerprintKey, belowAddresses] of belowFloorAddressesByFp) {
    const aboveAddresses = aboveFloorAddressesByFp.get(fingerprintKey);
    if (!aboveAddresses || aboveAddresses.size === 0) continue;
    for (const belowAddress of belowAddresses) {
      if (!aboveAddresses.has(belowAddress)) {
        curveBelowFloorTwinFingerprints.add(fingerprintKey);
        break;
      }
    }
  }
  logWorkerEvent({
    scope: "lib",
    job: "sync-dex-liquidity",
    level: "info",
    event: "curve-pools-indexed",
    message: "Indexed Curve pools and price observations",
    metadata: { curvePoolCount: curvePoolMap.size, priceObservationCount: priceObservations.size },
  });

  return {
    nativeCandidates,
    belowFloorKeys,
    curvePoolMap,
    curvePoolCandidatesByFingerprint,
    curveBelowFloorTwinFingerprints,
    curveIncompleteCensusChains,
    priceObservations,
  };
}

/** Collect all pool addresses from existing sources for dedup against GT */
export function buildKnownPoolAddresses(
  pools: LlamaPool[],
  dexProjects: Set<string>,
  curvePoolMap: Map<string, CurvePoolEntry>,
  uniV3PoolFees: Map<string, number>,
): KnownPoolIdentityIndex {
  const known = createKnownPoolIdentityIndex();
  let derivedCount = 0;
  const enforceDexProjectFilter = dexProjects.size > 0;

  // Repeated provider observations must not make a unique candidate ambiguous.
  // Conflicts are reported by processPoolMetrics and contribute no known identity.
  const index = createPrimaryPoolObservationIndex();
  const observations = pools.map((pool) => ({ pool, ...index.observe(pool) }));
  const seen = new Set<string>();
  // UUID-only DeFiLlama pools use derived candidates, never physical exact keys.
  for (const observation of observations) {
    const { key, pool } = observation;
    if (index.conflicts(observation) || seen.has(key)) continue;
    seen.add(key);
    if (!pool.tvlUsd || pool.tvlUsd < DEX_LIQUIDITY_POOL_MIN_TVL_USD) continue;
    if (enforceDexProjectFilter && !dexProjects.has(pool.project)) continue;
    if (pool.exposure === "single") continue;
    const identity = buildPoolIdentity({
      chain: pool.chain,
      protocol: pool.project,
      poolAddressOrId: pool.pool,
      tokenAddresses: pool.underlyingTokens ?? [],
      poolType: classifyPoolType(pool.project, pool.poolMeta),
      isStable: pool.stablecoin,
    });
    if (identity.derivedMatchKey) derivedCount++;
    registerKnownPoolIdentity(known, identity);
  }

  // Curve pools (keyed as chain:address in the map)
  for (const key of curvePoolMap.keys()) {
    const [chain, poolAddress] = key.split(":");
    if (!poolAddress || !poolAddress.includes("0x")) continue;
    registerKnownPoolIdentity(
      known,
      buildPoolIdentity({
        chain,
        protocol: "curve",
        poolAddressOrId: poolAddress,
        tokenAddresses: [],
        poolType: "curve-stableswap",
        isStable: true,
      }),
    );
  }

  // UniV3 pools (keyed as chain:address in the fees map)
  for (const key of uniV3PoolFees.keys()) {
    const [chain, poolAddress] = key.split(":");
    if (!poolAddress) continue;
    registerKnownPoolIdentity(
      known,
      buildPoolIdentity({
        chain,
        protocol: "uniswap-v3",
        poolAddressOrId: poolAddress,
        tokenAddresses: [],
      }),
    );
  }

  logWorkerEvent({
    scope: "lib",
    job: "sync-dex-liquidity",
    level: "info",
    event: "known-pool-identity-index-built",
    message: "Built known pool identity index",
    metadata: { exactKeyCount: known.exactKeys.size, derivedDlKeyCount: derivedCount },
  });
  return known;
}
