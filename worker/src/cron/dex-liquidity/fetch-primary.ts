import { z } from "zod";
import { CURVE_LITE_DEPLOYMENTS } from "@shared/lib/dex-deployment-coverage";
import { canonicalExitRouteChain } from "@shared/types/exit-route-identity";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { mapWithConcurrency } from "../../lib/concurrency";
import { getCache, setCache } from "../../lib/db-cache";
import { USER_AGENT, CIRCUIT_SOURCE } from "../../lib/constants";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import { buildDlStablecoinPoolsCache, createDlStablecoinPoolsCacheRowPredicate } from "../yield-sync/cache";
import { normalizeDexSymbol, trackedSideBalanceRatio } from "../../lib/dex-cron-constants";
import type {
  LlamaPool,
  CurveApiPayload,
  CurveIdentityAttachment,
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
} from "./constants";
import {
  normalizeProtocol,
  classifyPoolType,
  isCryptoSwap,
  buildPoolFingerprint,
} from "./pool-helpers";
import { resolvePermanentLiquidity } from "./permanent-liquidity";
import { resolveCurveBasePoolOverlap } from "./process-pool-protocol-enrichment";
import { isPlausibleDexObservationPrice } from "../../lib/dex-liquidity-price-sanity";
import type { PriceValidationReferences } from "../../lib/price-validation";
import {
  buildDexPriceObservationIdentity,
  buildPoolIdentity,
  buildPrimaryPoolKey,
  samePrimaryPoolObservation,
  createKnownPoolIdentityIndex,
  isTrustworthyExactPoolId,
  registerKnownPoolIdentity,
  type KnownPoolIdentityIndex,
} from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { resolveTrackedStablecoinId } from "../../lib/dex-liquidity-token-resolution";
import { tryParseJson } from "../../lib/json-parse";
import { toErrorMessage } from "@shared/lib/error-utils";
import { isRecord } from "@shared/lib/type-guards";
import { resolveLlamaPoolStablecoinMatches } from "./pool-match-resolution";
import { logWorkerEvent } from "../../lib/structured-log";
import { shouldRetainCurveCompositePoolIdentity } from "@shared/lib/curve-composite-policies";
import {
  attachDefiLlamaPoolIdentities,
  DEFILLAMA_POOL_IDENTITIES_MAX_RESPONSE_BYTES,
  defiLlamaPoolIdentitiesUrl,
} from "./defillama-v4-identity";
import {
  attachDefiLlamaCurvePoolIdentities,
  DEFILLAMA_CURVE_IDENTITIES_MAX_RESPONSE_BYTES,
  DEFILLAMA_CURVE_IDENTITIES_TIMEOUT_MS,
  DEFILLAMA_CURVE_IDENTITIES_URL,
} from "./defillama-curve-identity";
import { recordPoolRejection } from "./process-pools";
import { requirePoolIdentity } from "./process-pool-admission-identity";
import { ExpectedPoolInputError, POOL_REJECTION_POOL_ID_LIMIT, type PoolProcessingRejection } from "./process-pool-types";
import { attachReviewedQuoterV2SourcePoolIdentities } from "../../lib/dex-liquidity-pool-identity/pool-identity";

import { curveApiCoinBalance, curveApiTotalBalance } from "./curve-api-balances";
import { parseStrictFiniteDecimal } from "./direct-api-json";
import { DEX_CURVE_FETCH_CONCURRENCY } from "@shared/lib/cron-jobs";
const PRIMARY_SOURCE_JSON_TIMEOUT_MS = 30_000;
const POOL_IDENTITY_PHASE_BUDGET_MS = 30_000;
/** DeFiLlama pool UUID → physical pool id. Cached projects refresh via deterministic hourly rotation. */
const POOL_IDENTITIES_CACHE_KEY = "dex-defillama-pool-identities";
const POOL_IDENTITIES_CACHE_LIMIT = 10_000;
const POOL_IDENTITY_REFRESH_PERIOD_HOURS = 24;
const PoolIdentitiesSchema = z.record(z.string(), z.string());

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
  retainedPoolCount: number;
  skippedUntrackedCount: number;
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
  let rejectedPoolCount = 0;
  let rejectedPoolTvlUsd = 0;
  const rejectionMap = new Map<string, PoolProcessingRejection>();
  for (const pool of pools) {
    try {
      requirePoolIdentity(pool);
      if (resolveLlamaPoolStablecoinMatches(pool, lookups).matchedIds.size > 0) {
        retainedPools.push(pool);
      }
    } catch (error) {
      if (!(error instanceof ExpectedPoolInputError)) throw error;
      recordPoolRejection(rejectionMap, pool, error, lookups);
      rejectedPoolCount++;
      const rejectedTvl = pool != null && typeof pool === "object" ? (pool as Partial<LlamaPool>).tvlUsd : undefined;
      if (typeof rejectedTvl === "number" && Number.isFinite(rejectedTvl) && rejectedTvl > 0) {
        rejectedPoolTvlUsd += rejectedTvl;
      }
      continue;
    }
  }

  return {
    pools: retainedPools,
    rawPoolCount: pools.length,
    retainedPoolCount: retainedPools.length,
    skippedUntrackedCount: pools.length - retainedPools.length - rejectedPoolCount,
    rejectedPoolCount,
    rejectedPoolTvlUsd,
    rejectedPoolIds: [...new Set([...rejectionMap.values()].flatMap((row) => row.poolIds))].slice(0, POOL_REJECTION_POOL_ID_LIMIT),
    rejections: [...rejectionMap.values()],
  };
}

function isEligibleForPoolIdentityFetch(pool: LlamaPool, dexProjects: ReadonlySet<string>): boolean {
  return dexProjects.has(pool.project) && pool.exposure !== "single" &&
    pool.tvlUsd >= DEX_LIQUIDITY_POOL_MIN_TVL_USD &&
    pool.project !== "curve-dex" && pool.project !== "uniswap-v4" &&
    !isTrustworthyExactPoolId(pool.pool, pool.project);
}

/**
 * Name the physical pool behind every other DEX project's opaque provider UUID,
 * so exact-id dedupe sees one pool per coin. Runs before the Curve fan-out at
 * the same declared width and consumes each body as it arrives. Rows of a
 * project whose read failed keep their UUID; the project is returned.
 */
async function attachRemainingPoolIdentities(
  pools: LlamaPool[],
  dexProjects: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<string[]> {
  const projects = [...new Set(pools
    .filter((pool) => isEligibleForPoolIdentityFetch(pool, dexProjects))
    .map((pool) => pool.project))];
  if (projects.length === 0) return [];
  const deadlineMs = Date.now() + POOL_IDENTITY_PHASE_BUDGET_MS;
  let attachedPoolCount = 0;
  const read = await mapWithConcurrency(projects, DEX_CURVE_FETCH_CONCURRENCY, async (project) => {
    if (Date.now() >= deadlineMs) return false;
    const identities = await fetchJsonWithRetry<unknown>(
      defiLlamaPoolIdentitiesUrl(project),
      { headers: { "User-Agent": USER_AGENT }, signal },
      0,
      { timeoutMs: 10_000, maxResponseBytes: DEFILLAMA_POOL_IDENTITIES_MAX_RESPONSE_BYTES },
    );
    const rows = isRecord(identities?.body) ? identities.body.data : null;
    if (!identities?.response.ok || !Array.isArray(rows) || rows.length === 0) return false;
    attachedPoolCount += attachDefiLlamaPoolIdentities(pools, project, identities.body);
    return true;
  });
  const failedProjects = projects.filter((_, index) => !read[index]);
  logWorkerEvent({
    scope: "lib", job: "sync-dex-liquidity", level: failedProjects.length === 0 ? "info" : "warn",
    event: "defillama-pool-identities", message: "Joined exact DeFiLlama pool identities",
    metadata: { projectCount: projects.length, attachedPoolCount, failedProjects },
  });
  return failedProjects;
}

/**
 * Load cached DefiLlama UUID -> physical pool mappings before querying
 * `poolsPro?project=...`, skipping fetches for projects whose UUIDs are all
 * known except one project per run selected by deterministic hourly rotation
 * so cached mappings refresh periodically without re-fetching every project.
 * Curve and Uniswap V4 keep their own fresh joins and holds.
 */
async function loadCachedPoolIdentities(
  db: D1Database,
  pools: LlamaPool[],
  uuids: readonly string[],
  dexProjects: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const cached = await getCache(db, POOL_IDENTITIES_CACHE_KEY, signal);
  const known = PoolIdentitiesSchema.catch({}).parse(tryParseJson(cached?.value, "dex pool identities"));
  const projectHasUnknown = new Map<string, boolean>();
  pools.forEach((pool, index) => {
    if (!isEligibleForPoolIdentityFetch(pool, dexProjects)) return;
    const uuid = uuids[index]!;
    projectHasUnknown.set(pool.project, (projectHasUnknown.get(pool.project) ?? false) || !known[uuid]);
  });
  const cachedOnlyProjects = [...projectHasUnknown.entries()]
    .filter(([, hasUnknown]) => !hasUnknown)
    .map(([project]) => project)
    .sort();
  const refreshSlot = Math.floor(Date.now() / 3_600_000) % Math.max(cachedOnlyProjects.length, POOL_IDENTITY_REFRESH_PERIOD_HOURS);
  const refreshProject = cachedOnlyProjects[refreshSlot] ?? null;
  pools.forEach((pool, index) => {
    const uuid = uuids[index]!;
    if (
      pool.pool === uuid &&
      pool.project !== "curve-dex" &&
      pool.project !== "uniswap-v4" &&
      pool.project !== refreshProject &&
      !projectHasUnknown.get(pool.project) &&
      known[uuid]
    ) {
      pool.pool = known[uuid]!;
    }
  });
  return known;
}

/**
 * Name any remaining pools from the cache (e.g. a failed Uniswap V4 join) and
 * persist newly resolved non-Curve UUID -> physical pool mappings.
 */
async function persistPoolIdentities(
  db: D1Database,
  known: Record<string, string>,
  pools: LlamaPool[],
  uuids: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const current = new Map<string, string>();
  let changed = false;
  pools.forEach((pool, index) => {
    const uuid = uuids[index]!;
    if (pool.pool === uuid && pool.project !== "curve-dex") pool.pool = known[uuid] ?? uuid;
    // Curve has its own join and outage hold.
    if (pool.pool === uuid || pool.project === "curve-dex") return;
    current.set(uuid, pool.pool);
    changed ||= known[uuid] !== pool.pool;
  });
  if (!changed) return;
  try {
    await setCache(db, POOL_IDENTITIES_CACHE_KEY, JSON.stringify(Object.fromEntries([
      // A pool can leave the listing for some runs, so names stay until newer ones need the room.
      ...Object.entries(known).filter(([uuid]) => !current.has(uuid)), ...current,
    ].slice(-POOL_IDENTITIES_CACHE_LIMIT))), signal);
  } catch (cacheError) {
    if (signal?.aborted) throw cacheError;
    // Non-critical: this run already has the names it needs, and the next one writes again.
  }
}

/** Fetch DeFiLlama Yields, Protocols list, and Curve API data. Returns null only on truly catastrophic failure. */
export async function fetchDataSources(
  graphApiKey: string | null,
  db: D1Database,
  lookups: Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds">,
  signal?: AbortSignal,
): Promise<DataSources | null> {
  const dlYieldsAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.DL_YIELDS);
  const dlProtocolsAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.DL_PROTOCOLS);

  // Fetch DL first, consume bodies immediately to release connections before Curve batch.
  // Jobs on this trigger run sequentially; consume early to stay within the
  // repo's six-request budget during the Curve parallel phase that follows.
  let [llamaResult, protocolsResult] = await Promise.all([
    dlYieldsAllowed
      ? fetchJsonWithRetry<unknown>(
          DEFILLAMA_YIELDS_URL,
          { headers: { "User-Agent": USER_AGENT }, signal },
          2,
          { timeoutMs: PRIMARY_SOURCE_JSON_TIMEOUT_MS, maxResponseBytes: DEFILLAMA_YIELDS_MAX_RESPONSE_BYTES },
        )
      : Promise.resolve(null),
    dlProtocolsAllowed
      ? fetchJsonWithRetry<unknown>(DEFILLAMA_PROTOCOLS_URL, { headers: { "User-Agent": USER_AGENT }, signal }, 2, {
          timeoutMs: PRIMARY_SOURCE_JSON_TIMEOUT_MS,
          maxResponseBytes: DEFILLAMA_PROTOCOLS_MAX_RESPONSE_BYTES,
        })
      : Promise.resolve(null),
  ]);

  // --- DL Yields (consume body to release connection) ---
  let pools: LlamaPool[] = [];
  let rawPoolCount = 0;
  const poolRejections: PoolProcessingRejection[] = [];
  const fallbackDexProjects = new Set<string>();
  let dlYieldsAvailable = false;

  if (dlYieldsAllowed) {
    if (llamaResult?.response.ok) {
      try {
        const llamaPayload = DefiLlamaYieldsPayloadSchema.safeParse(llamaResult.body);
        const llamaData = llamaPayload.success ? llamaPayload.data : null;
        if (llamaData?.data && llamaData.data.length >= 1000) {
          const rawPools = llamaData.data;
          rawPoolCount = rawPools.length;
          for (const pool of rawPools) {
            if (pool == null || typeof pool !== "object") continue;
            const candidate = pool as { project?: unknown; exposure?: unknown };
            if (typeof candidate.project !== "string" || candidate.exposure === "single") continue;
            fallbackDexProjects.add(candidate.project);
          }
          logWorkerEvent({
            scope: "lib",
            job: "sync-dex-liquidity",
            level: "info",
            event: "defillama-yields-loaded",
            message: "Got pools from DeFiLlama yields",
            metadata: { rawPoolCount },
          });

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
            await setCache(db, "dl-stablecoin-pools", buildDlStablecoinPoolsCache(minimalPools));
          } catch (e) {
            logWorkerEvent({
              scope: "lib",
              job: "sync-dex-liquidity",
              level: "warn",
              event: "yield-pool-cache-failed",
              message: "Failed to cache stablecoin pools for yield sync",
              error: e,
            });
          }

          const compacted = compactPrimaryPoolsForTrackedStablecoins(rawPools, lookups);
          if (compacted.rejectedPoolCount > 0) {
            poolRejections.push(...compacted.rejections);
          }
          await recordOutcome(db, CIRCUIT_SOURCE.DL_YIELDS, true);
          // A `fables` row is the staked share of a Uniswap V4 pool that is already
          // counted whole under its own pool id.
          pools = compacted.pools.filter((pool) => pool.project !== "fables");
          attachReviewedQuoterV2SourcePoolIdentities(pools);
          dlYieldsAvailable = true;
          if (compacted.rejectedPoolCount > 0) {
            logWorkerEvent({
              scope: "lib",
              job: "sync-dex-liquidity",
              level: "warn",
              event: "defillama-pools-quarantined",
              message: "Quarantined malformed DeFiLlama pool identities",
              metadata: {
                reason: "invalid-pool-identity",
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
          await recordOutcome(db, CIRCUIT_SOURCE.DL_YIELDS, false);
          const issue = llamaPayload.success ? null : llamaPayload.error.issues[0];
          logWorkerEvent({
            scope: "lib",
            job: "sync-dex-liquidity",
            level: "warn",
            event: "defillama-yields-degraded",
            message: issue
              ? `DeFiLlama yields payload failed schema validation at ${issue.path.join(".") || "root"}: ${issue.message}`
              : "DeFiLlama returned too few pools",
            metadata: { poolCount: llamaData?.data?.length ?? 0 },
          });
        }
      } catch (e) {
        pools = [];
        rawPoolCount = 0;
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
        await recordOutcome(db, CIRCUIT_SOURCE.DL_YIELDS, false);
      }
    } else {
      logWorkerEvent({
        scope: "lib",
        job: "sync-dex-liquidity",
        level: "warn",
        event: "defillama-yields-fetch-failed",
        message: "DeFiLlama yields fetch failed; CG/GT will be the primary pool source",
      });
      await recordOutcome(db, CIRCUIT_SOURCE.DL_YIELDS, false);
    }
  } else {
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
  const poolIdentityFailedProjects: string[] = [];
  // One bounded serial identity request after both DL bodies have been consumed.
  // DL rounds V4 fee metadata (5 pips becomes "0.00%"); UUID joins recover
  // physical pool IDs without guessing fees, ticks, hooks, or pool measurements.
  if (pools.some((pool) => pool.project === "uniswap-v4")) {
    const identities = await fetchJsonWithRetry<unknown>(
      defiLlamaPoolIdentitiesUrl("uniswap-v4"),
      { headers: { "User-Agent": USER_AGENT }, signal },
      0,
      { timeoutMs: 10_000, maxResponseBytes: 4 * 1024 * 1024 },
    );
    const attachedPoolCount = identities?.response.ok
      ? attachDefiLlamaPoolIdentities(pools, "uniswap-v4", identities.body)
      : 0;
    if (attachedPoolCount === 0) poolIdentityFailedProjects.push("uniswap-v4");
    logWorkerEvent({
      scope: "lib", job: "sync-dex-liquidity", level: attachedPoolCount > 0 ? "info" : "warn",
      event: "defillama-v4-identities", message: "Joined exact DeFiLlama V4 pool identities",
      metadata: { attachedPoolCount },
    });
  }

  // Serial exact-address identity join for compacted Curve rows after both DL
  // bodies have been consumed and before Curve's 4-wide chain fan-out (#2260).
  const curvePoolCount = pools.filter((pool) => pool.project === "curve-dex").length;
  let curveIdentityAttachment: CurveIdentityAttachment = {
    curvePoolCount,
    attachedPoolCount: 0,
    unmatchedPoolCount: 0,
    status: "ok",
  };
  if (curvePoolCount > 0) {
    const curveIdentities = await fetchJsonWithRetry<unknown>(
      DEFILLAMA_CURVE_IDENTITIES_URL,
      { headers: { "User-Agent": USER_AGENT }, signal },
      0,
      {
        timeoutMs: DEFILLAMA_CURVE_IDENTITIES_TIMEOUT_MS,
        maxResponseBytes: DEFILLAMA_CURVE_IDENTITIES_MAX_RESPONSE_BYTES,
      },
    );
    const attachedPoolCount = curveIdentities?.response.ok
      ? attachDefiLlamaCurvePoolIdentities(pools, curveIdentities.body)
      : 0;
    const unmatchedPoolCount = curvePoolCount - attachedPoolCount;
    const status: CurveIdentityAttachment["status"] =
      !curveIdentities?.response.ok || attachedPoolCount === 0
        ? "unavailable"
        : attachedPoolCount < curvePoolCount
          ? "partial"
          : "ok";
    curveIdentityAttachment = { curvePoolCount, attachedPoolCount, unmatchedPoolCount, status };
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      level: attachedPoolCount === curvePoolCount ? "info" : "warn",
      event: "defillama-curve-identities",
      message: "Joined exact DeFiLlama Curve pool identities",
      metadata: { attachedPoolCount, curvePoolCount, unmatchedPoolCount },
    });
  }

  // --- DL Protocols (consume body to release connection) ---
  const dexProjects = new Set<string>();
  const nonDexProjects = new Set<string>();
  const protocolTvlCaps = new Map<string, number>();
  let dlProtocolsAvailable = false;

  if (dlProtocolsAllowed) {
    if (protocolsResult?.response.ok) {
      try {
        if (!Array.isArray(protocolsResult.body)) {
          throw new Error("DefiLlama protocols payload is not an array");
        }
        const protocols = protocolsResult.body as DefiLlamaProtocolRow[];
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
          if (p.deadFrom || p.rugged || p.deprecated) continue;
          dexProjects.add(p.slug);
          // Store TVL cap keyed by normalized protocol name for CG/GT pool sanity checks
          if (p.tvl && p.tvl > 0) {
            const norm = normalizeProtocol(p.slug);
            protocolTvlCaps.set(norm, (protocolTvlCaps.get(norm) ?? 0) + p.tvl);
          }
        }
        dlProtocolsAvailable = dexProjects.size > 0;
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
  protocolsResult = null;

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

  const knownPoolIdentities = await loadCachedPoolIdentities(db, pools, uuids, dexProjects, signal);
  poolIdentityFailedProjects.push(...await attachRemainingPoolIdentities(pools, dexProjects, signal));
  await persistPoolIdentities(db, knownPoolIdentities, pools, uuids, signal);

  // DeFiLlama bodies are consumed before Curve opens its bounded request batch.
  let curvePayloads: (CurveApiPayload | null)[];
  let curveFailedChains: string[];
  const curveCircuitAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.CURVE_LIQUIDITY_API);

  if (curveCircuitAllowed) {
    const curveResults = await mapWithConcurrency(CURVE_CHAINS, DEX_CURVE_FETCH_CONCURRENCY, async (chain) => {
      const readStartedAtSec = Math.floor(Date.now() / 1000);
      const result = await fetchJsonWithRetry<unknown>(
        curvePoolsApiUrl(chain),
        { headers: { "User-Agent": USER_AGENT }, signal },
        2,
        { timeoutMs: PRIMARY_SOURCE_JSON_TIMEOUT_MS, maxResponseBytes: CURVE_MAX_RESPONSE_BYTES },
      );
      const payload = result && CurveApiPayloadSchema.safeParse(result.body);
      if (!payload?.success || !payload.data.data?.poolData) return null;
      return {
        generatedTimeMs: payload.data.generatedTimeMs,
        data: { poolData: payload.data.data.poolData },
        readStartedAtSec,
      };
    });
    curvePayloads = curveResults;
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

  // Only abort if BOTH DL sources AND Curve all failed (truly catastrophic)
  if (!dlYieldsAvailable && curvePayloads.every((payload) => payload == null)) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-dex-liquidity",
      event: "all-pool-sources-failed",
      message: "All pool data sources failed; aborting",
    });
    return null;
  }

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
    graphApiKey,
    dlYieldsAvailable,
    dlProtocolsAvailable,
  };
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
    for (const pool of curvePools as CurvePool[]) {
      // v2: skip broken/deprecated pools before active-pool field validation.
      if (pool != null && typeof pool === "object" && (pool as { isBroken?: unknown }).isBroken === true) continue;
      if (isMalformedCurveApiRow(pool)) {
        quarantineRow(chain);
        continue;
      }
      // Everything is derived before any lookup map is mutated, so a row that
      // throws mid-way never leaves a partial address/symbol/fingerprint trace.
      let prepared: {
        entry: CurvePoolEntry;
        lowerAddress: string;
        coinSymbols: string;
        fingerprintKey: string | null;
        observations: [string, DexPriceObs][];
      };
      try {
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
        const lowerAddress = pool.address.toLowerCase();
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
        prepared = { entry, lowerAddress, coinSymbols, fingerprintKey, observations };
      } catch (err) {
        quarantineRow(chain, err);
        continue;
      }
      const { entry, lowerAddress, coinSymbols, fingerprintKey, observations } = prepared;
      curvePoolMap.set(`${chain}:${lowerAddress}`, entry);
      // A row without a complete coin-address set never enters the fingerprint
      // census, so no sibling on its chain can be proven unique by coin set.
      if (!fingerprintKey) curveIncompleteCensusChains.add(canonicalExitRouteChain(chain));
      if (fingerprintKey) {
        const targetAddressesByFp = pool.usdTotal >= DEX_LIQUIDITY_POOL_MIN_TVL_USD
          ? aboveFloorAddressesByFp
          : belowFloorAddressesByFp;
        const addresses = targetAddressesByFp.get(fingerprintKey) ?? new Set<string>();
        addresses.add(lowerAddress);
        targetAddressesByFp.set(fingerprintKey, addresses);
      }
      if (
        fingerprintKey &&
        pool.usdTotal >= DEX_LIQUIDITY_POOL_MIN_TVL_USD &&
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
      } else if (fingerprintKey && pool.usdTotal >= DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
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
      if (pool.usdTotal >= DEX_LIQUIDITY_POOL_MIN_TVL_USD) {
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
  const primaryByKey = new Map<string, LlamaPool>();
  const conflictingKeys = new Set<string>();
  for (const pool of pools) {
    const key = buildPrimaryPoolKey(pool.chain, pool.pool, pool.project);
    const previous = primaryByKey.get(key);
    if (previous && !samePrimaryPoolObservation(previous, pool)) conflictingKeys.add(key);
    else if (!previous) primaryByKey.set(key, pool);
  }
  // UUID-only DeFiLlama pools use derived candidates, never physical exact keys.
  for (const [key, pool] of primaryByKey) {
    if (conflictingKeys.has(key)) continue;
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
