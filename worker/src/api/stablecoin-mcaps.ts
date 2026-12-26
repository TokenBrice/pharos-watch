import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { StablecoinMcapsResponseSchema } from "@shared/types/supply";
import { addFreshnessHeaders, buildFreshnessMeta } from "../lib/api-freshness";
import { errorResponse, jsonResponse } from "../lib/api-response";
import { loadStablecoinsCache, type LoadStablecoinsCacheOptions } from "../lib/stablecoins-cache";

export async function handleStablecoinMcaps(
  db: D1Database,
  overrides: Pick<LoadStablecoinsCacheOptions, "readCache"> = {},
): Promise<Response> {
  const cached = await loadStablecoinsCache(db, { mode: "strict", readCache: overrides.readCache });
  if (cached.kind !== "ok") {
    return errorResponse(503, cached.reason === "missing-cache" ? "Data not yet available" : "Cached stablecoins data is corrupt");
  }
  const mcaps: Record<string, number | null> = {};
  for (const asset of cached.payload.peggedAssets) {
    mcaps[asset.id] = getCirculatingRawOrNull(asset);
  }
  const payload = StablecoinMcapsResponseSchema.parse({ mcaps, updatedAt: cached.updatedAt });
  const freshness = buildFreshnessMeta(cached.updatedAt, API_FRESHNESS_MAX_AGE_SEC.stablecoins, "stablecoins");
  const headers = addFreshnessHeaders(
    { "Cache-Control": CACHE_PROFILES.producerBacked },
    cached.updatedAt,
    API_FRESHNESS_MAX_AGE_SEC.stablecoins,
    freshness,
  );
  return jsonResponse({ ...payload, _meta: freshness }, { headers });
}
