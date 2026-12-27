import { logWorkerEventArgs } from "../lib/structured-log";
import { readRecord } from "@shared/lib/type-guards";
import { parseJson } from "../lib/json-parse";
import { runFencedBestEffort } from "../lib/db";
import { claimDetailCacheGeneration } from "../lib/detail-cache-generation";
import { getCache } from "../lib/db-cache";
import { errorResponse } from "../lib/api-response";
import { WORKER_TRACKED_META_BY_ID as TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { buildFreshnessMeta } from "../lib/api-freshness";
import { assessFreshnessTimestamp } from "../lib/api-freshness-age";
import {
  CACHE_TTL_SECONDS,
  DETAIL_STALE_CACHE_MAX_AGE_SECONDS,
  admitCommodityDetailCache,
  createDetailHistoryUnavailableResponse,
  createDetailResponseHelpers,
  createFreshCacheHitHeaders,
  createStaleCacheHitHeaders,
  logUpstreamException,
} from "./stablecoin-detail/shared";
import { applyCuratedDetailAddress, resetDefiLlamaDetailStateForTests } from "./stablecoin-detail/defillama";
import { routeStablecoinDetail } from "./stablecoin-detail/router";
import { detailResponse, resolveDetailOverlay, type ResolvedDetail } from "./stablecoin-detail/price";

interface SharedDetailRefreshResponse {
  published?: Promise<boolean>;
  body: ArrayBuffer;
  status: number;
  statusText: string;
  headers: [string, string][];
}

// This Map deduplicates within an isolate. The D1 lease protects stale
// refreshes across isolates until publication succeeds or the lease expires.
// Store bytes instead of Response objects so overlapping consumers never share a live body stream.
let detailRefreshesInFlight = new Map<string, Promise<SharedDetailRefreshResponse>>();

/** @internal Reset isolate-local single-flight coordination so test files can share a process. */
export function resetStablecoinDetailStateForTests(): void {
  detailRefreshesInFlight = new Map<string, Promise<SharedDetailRefreshResponse>>();
  resetDefiLlamaDetailStateForTests();
}

function responseStatusForbidsBody(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304;
}

async function materializeSharedResponse(response: Response, published?: Promise<boolean>): Promise<SharedDetailRefreshResponse> {
  return {
    published,
    body: await response.arrayBuffer(),
    status: response.status,
    statusText: response.statusText,
    headers: Array.from(response.headers.entries()),
  };
}

// Undefined distinguishes malformed JSON from a valid but schema-invalid value (including null).
function parseDetail(body: string): unknown {
  const parsed = parseJson(body);
  return parsed.ok ? parsed.value : undefined;
}

function readSharedDetail(response: SharedDetailRefreshResponse): ResolvedDetail | Response {
  const { status, statusText, body } = response;
  const headers = new Headers(response.headers);
  const original = () => new Response(responseStatusForbidsBody(status) ? null : body.slice(0), {
    status, statusText, headers,
  });
  if (status < 200 || status >= 300) return original();
  // Parse the shared bytes per reader. Never share a mutable overlay or a body stream.
  return { detail: parseDetail(new TextDecoder().decode(body)), status, statusText, headers, original };
}

function startStablecoinDetailRefresh(config: {
  db: D1Database;
  id: string;
  pegType: string;
  cached: { value: string; updatedAt: number } | null;
  refreshing?: boolean;
  ctx: ExecutionContext;
  coingeckoApiKey?: string | null;
}): Promise<SharedDetailRefreshResponse> {
  const cacheKey = `detail:${config.id}`;
  const refreshesInFlight = detailRefreshesInFlight;
  const existing = refreshesInFlight.get(cacheKey);
  if (existing) return existing;

  const refresh = (async () => {
    let published: Promise<boolean> | undefined;
    // Reserve the generation before provider I/O. A lease can expire mid-fetch,
    // and a slow former owner must never reclaim publication on completion.
    // Cold misses keep their existing claim-on-success policy.
    const generation = config.refreshing
      ? await claimDetailCacheGeneration(config.db, config.id).catch((error: unknown) =>
        error instanceof Error ? error : new Error(String(error)))
      : undefined;
    const detail = createDetailResponseHelpers({
      generation,
      db: config.db,
      stablecoinId: config.id,
      pegType: config.pegType,
      cached: config.cached,
      execCtx: config.ctx,
      onPublication: (pending) => { published = pending; },
    });
    const response = await routeStablecoinDetail(
      {
        db: config.db,
        stablecoinId: config.id,
        pegType: config.pegType,
        coingeckoApiKey: config.coingeckoApiKey,
      },
      detail,
    );
    return materializeSharedResponse(response, published);
  })().finally(() => {
    refreshesInFlight.delete(cacheKey);
  });

  refreshesInFlight.set(cacheKey, refresh);
  return refresh;
}

const DETAIL_REFRESH_LEASE_PREFIX = "detail-refresh:";
const DETAIL_REFRESH_LEASE_TTL_SECONDS = 60;

interface DetailRefreshLease {
  key: string;
  owner: string;
}

type DetailRefreshLeaseClaim =
  | { state: "claimed"; lease: DetailRefreshLease }
  | { state: "busy" }
  | { state: "unavailable" };

function detailRefreshLeaseKey(id: string): string {
  return `${DETAIL_REFRESH_LEASE_PREFIX}${id}`;
}

function createDetailRefreshOwner(id: string): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const suffix = cryptoObj?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${detailRefreshLeaseKey(id)}:${suffix}`;
}

/**
 * Cross-isolate single-flight for provider detail refreshes. The in-memory Map
 * above only dedupes one isolate; this short D1 lease also supplies a cooldown
 * after a failed refresh, so a cache-busting caller cannot force provider work
 * on every request. The lease value is stored in its own cache key; the
 * authoritative detail cache entry is never touched.
 */
async function claimDetailRefreshLease(db: D1Database, id: string): Promise<DetailRefreshLeaseClaim> {
  const key = detailRefreshLeaseKey(id);
  const owner = createDetailRefreshOwner(id);
  const now = Math.floor(Date.now() / 1000);
  try {
    const claimed = await db
      .prepare(
        `INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         WHERE NOT json_valid(cache.value) OR COALESCE(json_extract(cache.value, '$.leaseUntil'), 0) <= ?
         RETURNING key`,
      )
      .bind(key, JSON.stringify({ owner, leaseUntil: now + DETAIL_REFRESH_LEASE_TTL_SECONDS }), now, now)
      .first<{ key: string }>();
    return claimed ? { state: "claimed", lease: { key, owner } } : { state: "busy" };
  } catch (err) {
    // A lease write failure must not turn a servable detail read into an error.
    logWorkerEventArgs("api", "warn",
      `[detail] refresh lease unavailable stablecoin=${id} error=${String(err).slice(0, 300)}`,
    );
    return { state: "unavailable" };
  }
}

async function releaseDetailRefreshLease(db: D1Database, lease: DetailRefreshLease): Promise<void> {
  try {
    await runFencedBestEffort(
      db.prepare("DELETE FROM cache WHERE key = ? AND json_valid(value) AND json_extract(value, '$.owner') = ?")
        .bind(lease.key, lease.owner),
      "owner-scoped-cleanup",
    );
  } catch (err) {
    // The lease expires on its own; release is only a fast-path cleanup.
    logWorkerEventArgs("api", "warn",
      `[detail] refresh lease release failed key=${lease.key} error=${String(err).slice(0, 300)}`,
    );
  }
}

function releaseAfterDetailPublication(
  refresh: Promise<SharedDetailRefreshResponse>,
  db: D1Database,
  lease: DetailRefreshLease,
): Promise<void> {
  return refresh.then(async ({ published }) => {
    if (await published) await releaseDetailRefreshLease(db, lease);
  });
}

function scheduleStablecoinDetailRefresh(config: {
  db: D1Database;
  id: string;
  pegType: string;
  cached: { value: string; updatedAt: number };
  ctx: ExecutionContext;
  coingeckoApiKey?: string | null;
}, lease?: DetailRefreshLease): void {
  const refresh = startStablecoinDetailRefresh({ ...config, refreshing: true });
  const settled = lease ? releaseAfterDetailPublication(refresh, config.db, lease) : refresh;
  config.ctx.waitUntil(
    settled.catch((err) => {
      logWorkerEventArgs("api", "warn",
        `[detail] background refresh failed stablecoin=${config.id} error=${String(err).slice(0, 300)}`,
      );
    }),
  );
}

async function readStablecoinDetail(
  db: D1Database, id: string, ctx: ExecutionContext, coingeckoApiKey?: string | null,
): Promise<ResolvedDetail | Response> {
  const cacheKey = `detail:${id}`;
  const cached = await getCache(db, cacheKey);
  const meta = TRACKED_META_BY_ID.get(id);
  // Preserve the legacy provider lookup for unknown IDs, but never schedule
  // new collection for a known non-active catalog record.
  const providerRefreshAllowed = meta == null || isActiveStablecoinMeta(meta);
  const pegType = `pegged${meta?.flags.pegCurrency ?? "USD"}`;
  const cacheTimestamp = assessFreshnessTimestamp(Math.floor(Date.now() / 1000), cached?.updatedAt);
  const parsed = cached && cacheTimestamp.reason == null ? parseDetail(cached.value) : undefined;
  const record = readRecord(parsed);
  if (cached && record && cacheTimestamp.ageSeconds != null && admitCommodityDetailCache(id, cached, record)) {
    const age = cacheTimestamp.ageSeconds;
    const detail = applyCuratedDetailAddress(record, meta);
    const corrected = detail !== parsed;
    const headers = age < CACHE_TTL_SECONDS
      ? createFreshCacheHitHeaders(age, cached.updatedAt)
      : createStaleCacheHitHeaders(age, cached.updatedAt);
    const hit: ResolvedDetail = {
      detail, headers, status: 200, statusText: "",
      original: corrected ? undefined : () => new Response(cached.value, { headers }),
    };
    if (age < CACHE_TTL_SECONDS || !providerRefreshAllowed) return hit;
    const withinStaleWindow = age < DETAIL_STALE_CACHE_MAX_AGE_SECONDS;
    const refreshCache = () => corrected ? { ...cached, value: JSON.stringify(detail) } : cached;
    const freshness = buildFreshnessMeta(cached.updatedAt, API_FRESHNESS_MAX_AGE_SEC.stablecoins, "stablecoin-detail");
    if (freshness.status !== "fresh") {
      const leaseClaim = await claimDetailRefreshLease(db, id);
      if (leaseClaim.state === "busy") {
        if (withinStaleWindow) return hit;
        // The owner may be this isolate, so share its result. Otherwise serve D1 history without hitting the provider.
        const inFlight = detailRefreshesInFlight.get(cacheKey);
        if (inFlight) return readSharedDetail(await inFlight);
        try {
          const fallback = await createDetailResponseHelpers({
            db, stablecoinId: id, pegType, cached: null, execCtx: ctx,
          }).trySupplyHistoryFallback("detail-refresh-busy");
          if (fallback) return readSharedDetail(await materializeSharedResponse(fallback));
        } catch (err) {
          logUpstreamException("supply-history", id, err);
        }
        return createDetailHistoryUnavailableResponse("detail-refresh-busy");
      }
      logWorkerEventArgs("api", "warn",
        `[detail] cache past freshness budget stablecoin=${id} age=${age}; refreshing synchronously`,
      );
      const refresh = startStablecoinDetailRefresh({
        db,
        id,
        pegType,
        refreshing: true,
        cached: withinStaleWindow ? refreshCache() : null,
        ctx,
        coingeckoApiKey,
      });
      const response = await refresh;
      if (leaseClaim.state === "claimed" && response.published) {
        ctx.waitUntil(releaseAfterDetailPublication(refresh, db, leaseClaim.lease));
      }
      return readSharedDetail(response);
    }
    const leaseClaim = await claimDetailRefreshLease(db, id);
    if (leaseClaim.state === "busy") return hit;
    scheduleStablecoinDetailRefresh(
      { db, id, pegType, cached: refreshCache(), ctx, coingeckoApiKey },
      leaseClaim.state === "claimed" ? leaseClaim.lease : undefined,
    );
    return hit;
  }

  if (!providerRefreshAllowed) {
    return errorResponse(404, "Live detail data is unavailable for this inactive catalog record");
  }

  const response = await startStablecoinDetailRefresh({
    db,
    id,
    pegType,
    cached: null,
    ctx,
    coingeckoApiKey,
  });
  return readSharedDetail(response);
}

export async function resolveStablecoinDetail(
  db: D1Database, id: string, ctx: ExecutionContext, coingeckoApiKey?: string | null,
): Promise<ResolvedDetail | Response> {
  const source = await readStablecoinDetail(db, id, ctx, coingeckoApiKey);
  const meta = TRACKED_META_BY_ID.get(id);
  return resolveDetailOverlay(db, id, source, meta != null && isActiveStablecoinMeta(meta));
}

export async function handleStablecoinDetail(
  db: D1Database, id: string, ctx: ExecutionContext, coingeckoApiKey?: string | null,
): Promise<Response> {
  return detailResponse(await resolveStablecoinDetail(db, id, ctx, coingeckoApiKey));
}
