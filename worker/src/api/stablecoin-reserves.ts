import { jsonResponseWithHeaders, errorResponse } from "../lib/api-response";
import { addFreshnessHeaders } from "../lib/api-freshness-headers";
import { WORKER_READABLE_IDS, WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { ReservePresentationMode, StablecoinReservesResponse } from "@shared/types/live-reserves";
import { resolveReserveResult } from "../lib/live-reserves/store-views";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";

export function reserveCacheControlForMode(
  mode: ReservePresentationMode,
  sync?: StablecoinReservesResponse["sync"],
): string {
  if (mode === "live") {
    if (sync && (sync.status !== "ok" || sync.uncertainWrite === true)) {
      return CACHE_PROFILES.reserveFallback;
    }
    return CACHE_PROFILES.reserveLive;
  }
  if (mode === "live-stale") return CACHE_PROFILES.reserveLiveStale;
  return CACHE_PROFILES.reserveFallback;
}

/**
 * Live modes serve the admitted fetch generation, so the binding producer clock
 * and its own budget own the verdict (ADR-30): the fetch clock and route fetch
 * budget, or the disclosure clock and source-age budget once that alone is
 * spent. A live source deadline still bounds the cache runway. Curated and
 * template fallbacks carry no producer clock.
 */
function reserveResponseHeaders(
  mode: ReservePresentationMode,
  cacheControl: string,
  freshness: NonNullable<StablecoinReservesResponse["sync"]>["freshness"],
): Record<string, string> {
  if ((mode !== "live" && mode !== "live-stale") || !freshness) return { "Cache-Control": cacheControl };
  if (freshness.fetchedAt == null || freshness.staleReasons.includes("invalid-fetch-clock")) {
    return {
      "Cache-Control": CACHE_PROFILES.noStore,
      "X-Data-Updated-At": "unknown",
      "X-Data-Age": "unavailable",
      "X-Data-Freshness": "unknown",
      "X-Data-Freshness-Reason": "invalid-fetch-clock",
    };
  }
  const source = freshness.sourceTimestamp != null && freshness.sourceAgeBudgetSec != null
    ? { updatedAt: freshness.sourceTimestamp, budgetSec: freshness.sourceAgeBudgetSec }
    : null;
  const sourceBinding = source != null && freshness.staleReasons[0] === "source-age";
  const clock = sourceBinding ? source : { updatedAt: freshness.fetchedAt, budgetSec: freshness.fetchBudgetSec };
  return addFreshnessHeaders({
    "Cache-Control": cacheControl,
    ...(freshness.stale ? { "X-Data-Freshness-Reason": freshness.staleReasons[0] ?? "fetch-age" } : {}),
  }, clock.updatedAt, clock.budgetSec, {
    assessedAt: freshness.assessedAt,
    freshBudgetSec: clock.budgetSec,
    // A live-stale presentation is stale, never an intermediate band.
    degradedBudgetSec: clock.budgetSec,
    cacheValidUntil: source ? source.updatedAt + source.budgetSec : undefined,
  });
}

export const handleStablecoinReserves = async (
  db: D1Database,
  stablecoinId: string,
): Promise<Response> => {
  if (!WORKER_READABLE_IDS.has(stablecoinId)) {
    return errorResponse(404, "Not found");
  }

  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  if (!meta?.liveReservesConfig) {
    return errorResponse(404, "Not found");
  }
  const lifecycle = meta.status ?? "active";
  if (lifecycle === "pre-launch" || meta.liveReservesConfig.suspended) {
    return errorResponse(404, "Not found");
  }

  const resolved = await resolveReserveResult(db, stablecoinId);
  if (!resolved) {
    return errorResponse(404, "Not found");
  }

  const body: StablecoinReservesResponse = {
    stablecoinId,
    mode: resolved.mode,
    reserves: resolved.reserves.map(({ selfReferential: _selfReferential, ...slice }) => slice),
    estimated: resolved.estimated,
    ...(resolved.liveAt != null ? { liveAt: resolved.liveAt } : {}),
    ...(resolved.source ? { source: resolved.source } : {}),
    ...(resolved.displayUrl ? { displayUrl: resolved.displayUrl } : {}),
    ...(resolved.evidenceUrls ? { evidenceUrls: resolved.evidenceUrls } : {}),
    ...(resolved.displayBadge ? { displayBadge: resolved.displayBadge } : {}),
    ...(resolved.metadata ? { metadata: resolved.metadata } : {}),
    ...(resolved.provenance ? { provenance: resolved.provenance } : {}),
    ...(resolved.sync ? { sync: {
      ...resolved.sync,
      collectionEligibility: {
        scheduled: lifecycle === "active",
        reason: lifecycle,
      },
    } } : {}),
  };

  return jsonResponseWithHeaders(body, reserveResponseHeaders(
    resolved.mode,
    reserveCacheControlForMode(resolved.mode, resolved.sync),
    resolved.sync?.freshness,
  ));
};
