import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { getListingClass } from "@shared/lib/stablecoins/listing-governance";
import { logWorkerEventArgs } from "../lib/structured-log";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { YieldRankingsResponseSchema, type YieldRankingsResponse } from "@shared/types/yield";
import { YIELD_SUMMARY_QUERY } from "@shared/lib/api-endpoints/queries";
import { projectYieldRankingsSummary } from "@shared/lib/yield-rankings-summary";
import type { YieldRankingsSummaryResponse } from "@shared/types/yield-summary";
import { isDefiLlamaDataSource, STALE_THRESHOLD_MS } from "../lib/yield-ranking-helpers";
import { addFreshnessHeaders, buildFreshnessMeta } from "../lib/api-freshness";
import { createCacheHandler } from "../lib/api-cache-read";
import { yieldEnvelope } from "./methodology-envelopes";
import { errorResponse, jsonResponseWithHeaders } from "../lib/api-response";
import { loadActiveSafetyScoreIndex, type ActiveSafetyScoreIndex } from "../lib/safety-score-index";
import { isReviewedPublishedYieldSourceExcluded } from "../lib/yield-config/yield-opportunity-exclusions";
import { readYieldRankingsCache } from "../lib/yield-rankings-coin-cache";
import {
  admitYieldPublication,
  getDefiLlamaDeliveryAt,
  ageYieldRankings,
  resolveYieldCohortExpiry,
} from "./yield-rankings-cache-freshness";
import { resolveDegradedYieldRankings, hydrateYieldPayload } from "./yield-rankings-cache-hydration";

const YIELD_RANKINGS_MAX_AGE_SEC = CRON_INTERVALS["sync-yield-data"];

export function buildYieldRankingsResponse(
  payload: YieldRankingsResponse | YieldRankingsSummaryResponse,
  cached: { updatedAt: number },
  warningReasons: string[],
  cacheValidUntil: number,
): Response {
  const freshness = buildFreshnessMeta(cached.updatedAt, YIELD_RANKINGS_MAX_AGE_SEC, "yield-data");
  const poolDeliveryAt = getDefiLlamaDeliveryAt(payload, freshness.assessedAt);
  if (poolDeliveryAt != null && payload.rankings.some(row => row.pharosYieldScore != null
    && row.provenance?.sourceFreshness === "unknown" && row.dataSource != null && isDefiLlamaDataSource(row.dataSource))) {
    cacheValidUntil = Math.min(cacheValidUntil, poolDeliveryAt + STALE_THRESHOLD_MS / 1000);
  }
  const warning =
    warningReasons.length > 0 ? `199 - "Yield safety hydration degraded: ${warningReasons.join(",")}"` : null;
  const headers = addFreshnessHeaders(
    {
      "Content-Type": "application/json",
      "Cache-Control": CACHE_PROFILES.standard,
      ...(warning ? { Warning: warning } : {}),
    },
    cached.updatedAt,
    YIELD_RANKINGS_MAX_AGE_SEC,
    { ...freshness, cacheValidUntil },
  );
  const publicationFutureSkewed = freshness.ageSeconds == null;
  if (freshness.status !== "fresh" && !publicationFutureSkewed) {
    headers["X-Data-Freshness-Reason"] = "yield-publication-age";
    headers.Warning = `110 - "Yield publication ${freshness.status} (${freshness.ageSeconds}s old, fresh budget ${freshness.freshBudgetSec}s)"`;
    headers["Cache-Control"] = "no-store";
  }
  if (warning && headers.Warning && !headers.Warning.includes(warning)) {
    headers.Warning = `${headers.Warning}, ${warning}`;
  }
  return jsonResponseWithHeaders(
    {
      ...payload,
      ...(payload.methodology ? {
        methodology: yieldEnvelope(
          payload.methodology.asOf,
          payload.methodology.version,
          payload.methodology.versionLabel,
          payload.methodology.changelogPath,
        ),
      } : {}),
      _meta: {
        ...freshness,
        reason: publicationFutureSkewed ? "future-timestamp"
          : freshness.status !== "fresh" ? "yield-publication-age"
          : warningReasons.length > 0 ? warningReasons.join(",") : null,
      },
    },
    headers,
  );
}

export function applyReviewedYieldHolds<T extends YieldRankingsResponse>(payload: T): T {
  const rankings = payload.rankings.flatMap((row) => {
    if (isReviewedPublishedYieldSourceExcluded(row.id, row.provenance?.sourceKey, row.yieldSource)) return [];

    const held = (key: string | null | undefined) => isReviewedPublishedYieldSourceExcluded(row.id, key);
    const altSources = row.altSources.filter((source) => !held(source.sourceKey));
    const { alternateSummary, decisionLedger } = row;
    const hideSummary = altSources.length !== row.altSources.length
      || held(alternateSummary?.bestAlternateByApy?.sourceKey)
      || held(alternateSummary?.bestRiskAdjustedAlternate?.sourceKey);
    return [{
      ...row,
      listingClass: getListingClass(row.id),
      altSources,
      ...(hideSummary ? { alternateSummary: null } : {}),
      ...(decisionLedger ? { decisionLedger: {
        ...decisionLedger,
        alternatives: decisionLedger.alternatives.filter((source) => !held(source.sourceKey)),
      } } : {}),
    }];
  });
  if (rankings.length === payload.rankings.length) return { ...payload, rankings };
  // Cached movement compares ranks in the original cohort.
  return {
    ...payload,
    rankings: rankings.map(({ rankChangeAttribution: _cachedAttribution, ...row }) => row),
    medianApy: null,
  };
}

/**
 * GET /api/yield-rankings
 * Returns cached yield rankings with values hydrated only from the exact,
 * complete published compact Safety Score snapshot.
 */
function createYieldRankingsCacheHandler(
  projection: "detailed" | "legacy-summary" | "summary",
) {
  const endpoint = projection === "detailed" ? "yield-rankings" : "yield-rankings-summary";
  const project = (payload: YieldRankingsResponse) => projection === "detailed"
    ? payload : projectYieldRankingsSummary(payload, projection === "summary");

  return createCacheHandler(endpoint, "yield-rankings", CACHE_PROFILES.standard, YIELD_RANKINGS_MAX_AGE_SEC, {
    readCache: readYieldRankingsCache,
    schema: YieldRankingsResponseSchema,
    malformedMessage: "Cached yield-rankings payload is malformed",
    transform: async (payload, { db, cached }) => {
      const published = applyReviewedYieldHolds(payload as YieldRankingsResponse);
      if (!admitYieldPublication(published, cached.updatedAt)) {
        return errorResponse(503, "Cached yield-rankings payload is malformed", { noStore: true });
      }
      let active: ActiveSafetyScoreIndex | null = null;
      let hydrated: ReturnType<typeof hydrateYieldPayload>;
      let now: number;
      try {
        active = await loadActiveSafetyScoreIndex(db);
        now = Math.floor(Date.now() / 1000);
        hydrated = hydrateYieldPayload(ageYieldRankings(published, cached.updatedAt, now), cached, active, now);
      } catch (err) {
        logWorkerEventArgs("api", "warn", "[yield-rankings] Live safety hydration failed:", err instanceof Error ? err.message : err);
        now = Math.floor(Date.now() / 1000);
        hydrated = resolveDegradedYieldRankings(ageYieldRankings(published, cached.updatedAt, now), cached, "safety-hydration-error", {
          source: "safety-score-v9-publication", safetyScoreIdentity: null, publicationGenerationId: null,
          methodologyVersion: null, publishedAt: null, degradationReasons: ["safety-hydration-error"],
        }, now);
      }
      // Use original clocks, before aging or summary projection can discard evidence.
      const { validUntil } = resolveYieldCohortExpiry(published, cached.updatedAt, now, active);
      return buildYieldRankingsResponse(project(hydrated.payload), cached, hydrated.degradationReasons, validUntil);
    },
  });
}

const handleDetailedYieldRankings = createYieldRankingsCacheHandler("detailed");
const handleLegacySummary = createYieldRankingsCacheHandler("legacy-summary");
const handleSummaryYieldRankings = createYieldRankingsCacheHandler("summary");

export async function handleYieldRankings(db: D1Database, url?: URL): Promise<Response> {
  for (const [name, expected] of Object.entries(YIELD_SUMMARY_QUERY)) {
    const values = url?.searchParams.getAll(name) ?? [];
    if (values.length > 1 || (values.length === 1 && values[0] !== expected)) {
      return errorResponse(400, `Invalid ${name} parameter: expected "${expected}"`, { noStore: true });
    }
  }
  if (!url?.searchParams.has("projection")) return handleDetailedYieldRankings(db);
  return url.searchParams.has("sourceClock") ? handleSummaryYieldRankings(db) : handleLegacySummary(db);
}
