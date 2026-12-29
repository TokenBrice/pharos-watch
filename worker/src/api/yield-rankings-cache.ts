import { createHash, randomUUID } from "node:crypto";
import { logWorkerEvent, logWorkerEventArgs } from "../lib/structured-log";
import { prepareCacheUpsert } from "../lib/db-cache";
import { safetyScorePublicationIdentitiesAreComparable } from "@shared/lib/safety-score-publication";
import { isYieldSafetyFallbackWithinWindow } from "@shared/lib/yield-safety-fallback";
import { YieldCoinCohortSchema, YieldRankingsResponseSchema, type YieldRankingsCoinResponse } from "@shared/types/yield";
import { YIELD_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/yield.generated";
import { jsonResponse } from "../lib/api-response";
import { sleep } from "../lib/abort";
import { loadActiveSafetyScoreIndex } from "../lib/safety-score-index";
import { YIELD_OPPORTUNITY_EXCLUSIONS } from "../lib/yield-config/yield-opportunity-exclusions";
import { readCoinProjectionId } from "../lib/api-coin-projection";
import {
  readYieldRankingsCache,
  readYieldRankingsCoinCache,
  readYieldCoinCohort,
  readYieldCoinCohortLease,
  claimYieldCoinCohort,
  publishYieldCoinCohort,
  releaseYieldCoinCohort,
  YIELD_COHORT_LAST_EXPIRY_CACHE_KEY,
} from "../lib/yield-rankings-coin-cache";
import { admitYieldPublication, ageYieldRankings, resolveYieldCohortExpiry } from "./yield-rankings-cache-freshness";
import { hydrateYieldPayload } from "./yield-rankings-cache-hydration";
import { buildYieldRankingsResponse, applyReviewedYieldHolds } from "./yield-rankings-cache-read";

export { admitYieldPublication } from "./yield-rankings-cache-freshness";
export { handleYieldRankings } from "./yield-rankings-cache-read";

const lastRecordedYieldCohortExpiryByDb = new WeakMap<D1Database, number>();

const YIELD_HOLD_SIGNATURE = createHash("sha256").update(JSON.stringify(
  YIELD_OPPORTUNITY_EXCLUSIONS.flatMap(({ assetSources }) => assetSources ? [assetSources] : []),
)).digest("hex");

function yieldCoinUnavailable(reason: string, retry = false): Response {
  return jsonResponse({ error: "Yield coin projection unavailable", reason }, {
    status: 503, noStore: true, ...(retry ? { retryAfterSec: 1 } : {}),
  });
}

export async function handleYieldRankingsCoin(db: D1Database, url: URL): Promise<Response> {
  const id = readCoinProjectionId(url);
  if (id instanceof Response) return id;
  try {
    // Only cold generation/eligibility transitions admit the full comparator
    // population. Other coin URLs validate, age and hydrate their row only.
    const [cached, active] = await Promise.all([readYieldRankingsCoinCache(db, id), loadActiveSafetyScoreIndex(db)]);
    if (!cached) return yieldCoinUnavailable("yield-rankings-unavailable");
    const selected = applyReviewedYieldHolds(YieldRankingsResponseSchema.parse(JSON.parse(cached.value)));
    if (!admitYieldPublication(selected, cached.updatedAt)) {
      return yieldCoinUnavailable("yield-rankings-malformed");
    }
    const signature = createHash("sha256").update(JSON.stringify([
      "yield-coin-cohort-v3", selected.publication, cached.updatedAt, YIELD_METHODOLOGY_VERSION,
      YIELD_HOLD_SIGNATURE,
      active.kind, active.kind === "error" ? active.reason : [active.snapshot.safetyScoreIdentity, active.snapshot.updatedAt, active.snapshot.publicationHealth],
      active.kind === "held" ? active.reason : null,
    ])).digest("hex");
    let now = Math.floor(Date.now() / 1000);
    let cohort = await readYieldCoinCohort(db, id, signature, now);
    if (cohort === null) {
      const owner = randomUUID();
      const claim = await claimYieldCoinCohort(db, signature, owner, now);
      if (claim === null) {
        cohort = await readYieldCoinCohort(db, id, signature, Math.floor(Date.now() / 1000));
        if (cohort === null) {
          const fallbackNow = Math.floor(Date.now() / 1000);
          const previousCached = await readYieldCoinCohort(db, id, null, fallbackNow);
          const previous = previousCached && applyReviewedYieldHolds(previousCached);
          const previousSafetyIdentity = previous?.provenance?.liveSafetyHydration?.safetyScoreIdentity;
          if (active.kind === "v9"
            && selected.rankings.some(row => row.id === id)
            && previous?.rankings.some(row => row.id === id)
            && previous?.yieldMethodologyVersion === YIELD_METHODOLOGY_VERSION
            && previous.yieldHoldSignature === YIELD_HOLD_SIGNATURE
            && isYieldSafetyFallbackWithinWindow(fallbackNow, active.snapshot.updatedAt, fallbackNow)
            && previousSafetyIdentity != null
            && safetyScorePublicationIdentitiesAreComparable(previousSafetyIdentity, active.snapshot.safetyScoreIdentity)
            && (!previous?.rankings.some(row => row.safetyScore != null)
              || active.snapshot.cards.some(card => card.id === id && card.ratingStatus !== "pipeline-gap"
                && card.score != null && card.grade !== "NR"))) {
            cohort = previous;
          }
        }
        if (cohort === null) {
          // The claimant may be a fast builder that publishes within its lease.
          // Wait twice (250 ms, then 500 ms), re-reading only this coin's scoped
          // derivative under the invocation's exact signature each time. The
          // wait is bounded so stalled or abandoned leases stay retryable.
          for (const waitMs of [250, 500]) {
            await sleep(waitMs);
            cohort = await readYieldCoinCohort(db, id, signature, Math.floor(Date.now() / 1000));
            if (cohort !== null) break;
          }
        }
        if (cohort === null) {
          // Diagnostic-only lease read: the exhaustion reason and holder are
          // durable in logs, and a failed read never changes the 503.
          let lease: { signature: string; owner: string; leaseUntil: number } | null = null;
          try {
            lease = await readYieldCoinCohortLease(db);
          } catch {
            // Owner and deadline stay unknown.
          }
          logWorkerEvent({
            scope: "api",
            level: "warn",
            event: "yield-cohort-preparing",
            route: "yield-rankings-coin",
            status: 503,
            message: "Yield coin cohort preparation still in progress",
            metadata: {
              stablecoinId: id,
              reason: "yield-cohort-preparing",
              signaturePrefix: signature.slice(0, 12),
              // The single lease row may belong to another signature's build.
              ...(lease ? {
                leaseSignaturePrefix: lease.signature.slice(0, 12),
                leaseOwner: lease.owner,
                leaseUntil: lease.leaseUntil,
              } : {}),
            },
          });
          return yieldCoinUnavailable("yield-cohort-preparing", true);
        }
      } else {
        const buildStartedAt = Date.now();
        logWorkerEvent({
          scope: "api",
          level: "info",
          event: "yield-cohort-lease-claimed",
          route: "yield-rankings-coin",
          message: "Claimed yield coin cohort preparation lease",
          metadata: { stablecoinId: id, signaturePrefix: signature.slice(0, 12), leaseOwner: owner, leaseUntil: claim.leaseUntil },
        });
        try {
          const fullCache = await readYieldRankingsCache(db);
          if (!fullCache || fullCache.updatedAt !== cached.updatedAt) {
            return yieldCoinUnavailable("yield-cohort-publication-changed", true);
          }
          const full = applyReviewedYieldHolds(YieldRankingsResponseSchema.parse(JSON.parse(fullCache.value)));
          if (!admitYieldPublication(full, fullCache.updatedAt) || JSON.stringify(full.publication) !== JSON.stringify(selected.publication)) {
            return yieldCoinUnavailable("yield-rankings-malformed");
          }
          now = Math.floor(Date.now() / 1000);
          const hydrated = hydrateYieldPayload(ageYieldRankings(full, cached.updatedAt, now), cached, active, now);
          const aggregate = YieldCoinCohortSchema.parse({
            ...hydrated.payload,
            yieldMethodologyVersion: YIELD_METHODOLOGY_VERSION,
            yieldHoldSignature: YIELD_HOLD_SIGNATURE,
            signature, assessedAt: now, ...resolveYieldCohortExpiry(full, cached.updatedAt, now, active),
            totalCount: full.rankings.length, degradationReasons: hydrated.degradationReasons,
          });
          await publishYieldCoinCohort(db, owner, aggregate);
          cohort = { ...aggregate, rankings: aggregate.rankings.filter((row) => row.id === id) };
          logWorkerEvent({
            scope: "api", level: "info", event: "yield-cohort-built", route: "yield-rankings-coin",
            message: "Published yield coin cohort assessment",
            metadata: { stablecoinId: id, signaturePrefix: signature.slice(0, 12), leaseOwner: owner,
              durationMs: Date.now() - buildStartedAt },
          });
        } finally {
          await releaseYieldCoinCohort(db, owner);
        }
      }
    }
    if (!admitYieldPublication(cohort, cohort.updatedAt)) {
      return yieldCoinUnavailable("yield-rankings-malformed");
    }
    const serveNow = Math.floor(Date.now() / 1000);
    if (cohort.validUntil <= serveNow) {
      const metadata = {
        stablecoinId: id,
        boundary: cohort.validUntilBoundary ?? null,
        validUntil: cohort.validUntil,
        assessedAt: cohort.assessedAt,
        serveNow,
      };
      if (lastRecordedYieldCohortExpiryByDb.get(db) !== serveNow) {
        lastRecordedYieldCohortExpiryByDb.set(db, serveNow);
        try {
          // Single-attempt monotonic D1 upsert (no overload retry loop, memoized per isolate second).
          await prepareCacheUpsert(
            db,
            {
              key: YIELD_COHORT_LAST_EXPIRY_CACHE_KEY,
              value: JSON.stringify({
                ...metadata,
                selectedGenerationId: selected.publication?.generationId ?? null,
                servedGenerationId: cohort.publication?.generationId ?? null,
              }),
              updatedAt: serveNow,
            },
            "if-newer",
          ).run();
        } catch {
          // Diagnostic-only breadcrumb; write failure must never alter the fail-closed 503.
        }
      }
      logWorkerEvent({
        scope: "api",
        level: "warn",
        event: "yield-cohort-assessment-expired",
        route: "yield-rankings-coin",
        status: 503,
        message: "Yield coin cohort assessment expired before serving",
        metadata,
      });
      return yieldCoinUnavailable("yield-cohort-assessment-expired", true);
    }
    const previousAssessment = cohort.signature !== signature;
    now = Math.floor(Date.now() / 1000);
    const payload = previousAssessment
      ? YieldRankingsResponseSchema.parse(ageYieldRankings(cohort, cohort.assessedAt, now))
      : hydrateYieldPayload(ageYieldRankings(selected, cached.updatedAt, now), cached, active, now).payload;
    const comparatorRows = cohort.rankings;
    const rankings = payload.rankings.map((row) => {
      const comparator = comparatorRows.find((entry) => entry.id === row.id);
      if (!comparator) throw new Error("Yield coin comparator missing");
      const { rankChangeAttribution: _localAttribution, liveRank: _localRank, ...fields } = row;
      return { ...fields, liveRank: comparator.liveRank,
        ...(comparator.rankChangeAttribution !== undefined ? { rankChangeAttribution: comparator.rankChangeAttribution } : {}) };
    });
    const projected: YieldRankingsCoinResponse = {
      ...payload, rankings, warnings: cohort.warnings, medianApy: cohort.medianApy,
      cohortValidUntil: cohort.validUntil,
      provenance: payload.provenance ? {
        ...payload.provenance, liveSafetyHydration: cohort.provenance?.liveSafetyHydration,
      } : payload.provenance,
      projection: {
        stablecoinId: id, generationId: payload.publication?.generationId ?? null, updatedAt: payload.updatedAt,
        totalCount: cohort.totalCount, unavailableReason: rankings.length > 0 ? null : "row-not-published",
      },
    };
    const response = buildYieldRankingsResponse(projected, { updatedAt: payload.updatedAt }, cohort.degradationReasons, cohort.validUntil);
    if (previousAssessment) {
      response.headers.set("Cache-Control", "no-store");
      response.headers.append("Warning", `199 - "Yield cohort rebuilding; signature=${cohort.signature}; assessedAt=${cohort.assessedAt}; validUntil=${cohort.validUntil}"`);
    }
    return response;
  } catch (err) {
    logWorkerEventArgs("api", "warn", "[yield-rankings-coin] Scoped projection unavailable:", err instanceof Error ? err.message : err);
    return yieldCoinUnavailable("yield-coin-projection-unavailable");
  }
}
