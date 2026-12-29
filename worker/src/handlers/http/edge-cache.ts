import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { findDynamicEndpointDescriptor } from "@shared/lib/api-endpoints/dynamic";
import { getEndpointCacheKeyQueryParams } from "@shared/lib/api-endpoints/definitions";
import { YIELD_SUMMARY_QUERY } from "@shared/lib/api-endpoints/queries";
import { YIELD_METHODOLOGY_VERSION_LABEL } from "@shared/lib/methodology-versions/yield.generated";
import { isCacheableGetRequest } from "./cache-eligibility";
import { logWorkerEvent } from "../../lib/structured-log";
import { isResponseWithinFreshLifetime } from "../../lib/api-response";
interface EdgeCacheContext {
  cacheKey: Request;
  skipCache: boolean;
}

export const EDGE_CACHE_NAMESPACE = "/__edge-cache";

const YIELD_CACHE_PATHS = new Set([
  API_PATHS.yieldRankings(), API_PATHS.yieldRankingsCoin(), API_PATHS.yieldHistoryBase(),
]);

const SORTED_CSV_CACHE_QUERY_PARAMS: Readonly<Record<string, ReadonlySet<string>>> = {
  // Only routes whose handler dedupes and sorts these lists itself, so every
  // reordering of one request yields the same body. /api/resolve keeps input order.
  [API_PATHS.riskCheck()]: new Set(["ids", "contracts"]),
};

/**
 * Names a handler reads with `getAll()`: every value, in request order, is
 * identity. Repeatable `/api/events` filters keep their ordered values; a
 * rejecting singleton keeps its duplicate so the 400 request can never read
 * (or share) the valid single-value entry.
 */
const MULTI_VALUE_CACHE_QUERY_PARAMS: Readonly<Record<string, ReadonlySet<string>>> = {
  [API_PATHS.events()]: new Set(["type", "class", "coin"]),
  [API_PATHS.yieldRankings()]: new Set(["projection", "sourceClock"]),
  [API_PATHS.dexLiquidityCoin()]: new Set(["stablecoin"]),
  [API_PATHS.yieldRankingsCoin()]: new Set(["stablecoin"]),
  [API_PATHS.redemptionBackstopCoin()]: new Set(["stablecoin"]),
};

function canonicalizeCsvQueryValue(raw: string): string {
  return [...new Set(raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0))]
    .sort()
    .join(",");
}

function createCacheKeyRequest(request: Request, url: URL): Request {
  const canonicalUrl = new URL(request.url);
  // A separate path keeps older keys with arbitrary query strings out of the new namespace.
  if (YIELD_CACHE_PATHS.has(url.pathname)) {
    // Summaries without the clock opt-in cached before negotiation may include keys older clients reject.
    const legacy = url.pathname === API_PATHS.yieldRankings()
      && url.searchParams.get("projection") === YIELD_SUMMARY_QUERY.projection
      && !url.searchParams.has("sourceClock");
    canonicalUrl.pathname = `${EDGE_CACHE_NAMESPACE}/${YIELD_METHODOLOGY_VERSION_LABEL}${legacy ? "/legacy" : ""}${url.pathname}`;
  }
  // A bare GET strips Range and all conditionals. Cache API must return the
  // complete stored 200 so our own lifetime admission precedes any 304 decision.
  const allowedQueryParams =
    getEndpointCacheKeyQueryParams(url.pathname)
    ?? findDynamicEndpointDescriptor(url.pathname)?.cacheKeyQueryParams
    ?? null;
  if (allowedQueryParams) {
    // Mirror the handler's reads: first value unless the handler reads them all;
    // other duplicates and unknown names cannot mint fresh cache keys.
    canonicalUrl.search = "";
    canonicalUrl.hash = "";
    const sortedCsvParams = SORTED_CSV_CACHE_QUERY_PARAMS[url.pathname];
    const multiValueParams = MULTI_VALUE_CACHE_QUERY_PARAMS[url.pathname];
    for (const name of [...allowedQueryParams].sort()) {
      if (multiValueParams?.has(name)) {
        for (const value of url.searchParams.getAll(name)) canonicalUrl.searchParams.append(name, value);
        continue;
      }
      const value = url.searchParams.get(name);
      if (value !== null) {
        canonicalUrl.searchParams.set(
          name,
          sortedCsvParams?.has(name) ? canonicalizeCsvQueryValue(value) : value,
        );
      }
    }
    return new Request(canonicalUrl.toString(), { method: "GET" });
  }

  return new Request(canonicalUrl.toString(), { method: "GET" });
}

export function createEdgeCacheContext(request: Request, url: URL): EdgeCacheContext {
  return {
    cacheKey: createCacheKeyRequest(request, url),
    skipCache: !isCacheableGetRequest(request, url),
  };
}

export async function readEdgeCache(context: EdgeCacheContext): Promise<Response | null> {
  if (context.skipCache) return null;
  let response: Response | undefined;
  try {
    response = await caches.default.match(context.cacheKey);
  } catch (error) {
    logWorkerEvent({
      scope: "http", level: "warn", event: "edge_cache_read_failed",
      route: new URL(context.cacheKey.url).pathname, message: "Edge cache read failed", error,
    });
    return null;
  }
  if (!response) return null;
  // Retain the original assessment Date/Age, including multi-producer bounds.
  if (response.status !== 200 ||
      /\b(?:no-store|no-cache|private)\b/i.test(response.headers.get("Cache-Control") ?? "") ||
      !isResponseWithinFreshLifetime(response)) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  return response;
}

export function writeEdgeCache(
  context: EdgeCacheContext,
  response: Response,
  execCtx: ExecutionContext,
): void {
  if (context.skipCache || response.status !== 200) return;
  const cacheControl = response.headers.get("Cache-Control")?.toLowerCase() ?? "";
  if (
    cacheControl.includes("no-store") ||
    cacheControl.includes("no-cache") ||
    cacheControl.includes("private")
  ) {
    return;
  }
  execCtx.waitUntil(
    caches.default.put(context.cacheKey, response.clone()).catch((err) => {
      logWorkerEvent({
        scope: "http",
        level: "warn",
        event: "edge_cache_write_failed",
        route: new URL(context.cacheKey.url).pathname,
        message: "Edge cache write failed",
        error: err,
      });
    }),
  );
}
