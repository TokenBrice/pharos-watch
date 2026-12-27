import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isRecord } from "@shared/lib/type-guards";
import { ActivePriceCoverageHealthSchema } from "@shared/types/status/core";
import type { ActivePriceCoverageHealth, StablecoinPublicationHealth } from "@shared/types/status";
import { tryParseJson } from "./json-parse";
import {
  parseMissingActivePriceDetailsById,
  resolveStablecoinPriceGapReviews,
  resolveStablecoinMarketHours,
  isScheduledClosureGap,
} from "./stablecoin-publication-coverage";

export function unknownStablecoinPublicationHealth(
  observedAt: number | null = null,
): StablecoinPublicationHealth {
  return {
    status: "unknown",
    expectedActiveCount: WORKER_ACTIVE_IDS.size,
    presentActiveCount: 0,
    waivedActiveCount: 0,
    missingActiveIds: [],
    waivedActiveIds: [],
    expiredWaiverIds: [],
    observedAt,
  };
}

export function unknownActivePriceCoverageHealth(
  observedAt: number | null = null,
  unavailableReason: ActivePriceCoverageHealth["unavailableReason"] = "coverage-missing",
): ActivePriceCoverageHealth {
  return {
    status: "unknown",
    unavailableReason,
    expectedActiveCount: null,
    presentActiveCount: null,
    pricedActiveCount: null,
    missingPriceCount: null,
    nominalReferenceCount: null,
    nominalReferenceMarketCapUsd: null,
    nominalReferenceIds: [],
    nominalReferenceReason: "reviewed-nominal-reference",
    pricedActiveIds: [],
    missingActiveIds: [],
    affectedMarketCapUsd: null,
    missingActiveAssets: [],
    alertEligibleCount: null,
    alertEligibleIds: [],
    scheduledClosureGapIds: [],
    acknowledgedGapIds: [],
    acknowledgedGapCount: null,
    expiredMarketHoursCalendarIds: [],
    invalidMarketHoursCalendarIds: [],
    expiredGapReviewIds: [],
    invalidGapReviewIds: [],
    maxConsecutiveMissingGenerations: null,
    observedAt,
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}



function parseStablecoinPublicationHealth(
  metadataJson: string,
  observedAt: number,
): StablecoinPublicationHealth {
  const metadata = tryParseJson(metadataJson);
  const coverage = isRecord(metadata) && isRecord(metadata.activePublicationCoverage)
    ? metadata.activePublicationCoverage
    : null;
  if (!coverage) return unknownStablecoinPublicationHealth(observedAt);
  const expectedActiveCount = typeof coverage.expectedActiveCount === "number"
    ? coverage.expectedActiveCount
    : 0;
  const presentActiveCount = typeof coverage.presentActiveCount === "number"
    ? coverage.presentActiveCount
    : 0;
  const waivedActiveCount = typeof coverage.waivedActiveCount === "number"
    ? coverage.waivedActiveCount
    : 0;
  const missingActiveIds = stringArray(coverage.missingActiveIds);
  const waivedActiveIds = stringArray(coverage.waivedActiveIds);
  const missingIdSet = new Set(missingActiveIds);
  const waivedIdSet = new Set(waivedActiveIds);
  const price = isRecord(metadata) && isRecord(metadata.activePriceCoverage) ? metadata.activePriceCoverage : null;
  // Reject contradictory publication omissions (e.g., claiming complete with named
  // omissions, duplicate/overlapping IDs, non-reconciling counts, or cross-record
  // disagreement with same-generation activePriceCoverage) so inconsistent metadata
  // cannot subtract gaps from active-price breadth.
  const validCounts = Number.isSafeInteger(expectedActiveCount) && expectedActiveCount >= 0
    && Number.isSafeInteger(presentActiveCount) && presentActiveCount >= 0
    && Number.isSafeInteger(waivedActiveCount) && waivedActiveCount >= 0;
  const uniqueDisjointIds = missingIdSet.size === missingActiveIds.length
    && waivedIdSet.size === waivedActiveIds.length
    && !missingActiveIds.some((id) => waivedIdSet.has(id));
  const priceAccounted = price == null ? null : new Set([
    ...stringArray(price.pricedActiveIds), ...stringArray(price.nominalReferenceIds),
  ]);
  const priceDisagrees = price != null && (
    (typeof price.expectedActiveCount === "number" && price.expectedActiveCount !== expectedActiveCount)
    || (typeof price.presentActiveCount === "number" && price.presentActiveCount !== presentActiveCount)
    || (priceAccounted != null && missingActiveIds.some((id) => priceAccounted.has(id)))
  );
  const contradictoryOmissions = missingActiveIds.length > 0 && (
    coverage.complete === true
    || waivedActiveIds.length !== waivedActiveCount
    || presentActiveCount + waivedActiveCount + missingActiveIds.length !== expectedActiveCount
    || priceDisagrees
  );
  if (!validCounts || !uniqueDisjointIds || contradictoryOmissions) {
    return unknownStablecoinPublicationHealth(observedAt);
  }
  const ownCatalogComplete = coverage.complete === true
    && expectedActiveCount > 0
    && presentActiveCount + waivedActiveCount === expectedActiveCount
    && missingActiveIds.length === 0;
  if (ownCatalogComplete) {
    // A lifecycle deploy landed after this publication: reconcile it against the
    // deployed catalog. Price coverage partitions every published-catalog ID into
    // priced, nominal or missing, so retired IDs drop out and newly listed IDs are
    // named as missing. Lists that do not cover the published catalog stay incomplete.
    const publishedCatalog = new Set(price == null ? [] : [
      ...stringArray(price.pricedActiveIds), ...stringArray(price.nominalReferenceIds), ...stringArray(price.missingActiveIds),
    ]);
    if (publishedCatalog.size === expectedActiveCount) {
      const waived = new Set(waivedActiveIds);
      const current = [...WORKER_ACTIVE_IDS];
      const reconciledMissing = current.filter((id) => !publishedCatalog.has(id));
      const reconciledWaived = current.filter((id) => publishedCatalog.has(id) && waived.has(id));
      return {
        status: reconciledMissing.length === 0 ? "complete" : "incomplete",
        expectedActiveCount: current.length,
        presentActiveCount: current.length - reconciledMissing.length - reconciledWaived.length,
        waivedActiveCount: reconciledWaived.length,
        missingActiveIds: reconciledMissing,
        waivedActiveIds: reconciledWaived,
        expiredWaiverIds: stringArray(coverage.expiredWaiverIds),
        observedAt,
      };
    }
  }
  const complete = ownCatalogComplete && expectedActiveCount === WORKER_ACTIVE_IDS.size;
  return {
    status: complete ? "complete" : "incomplete",
    expectedActiveCount,
    presentActiveCount,
    waivedActiveCount,
    missingActiveIds,
    waivedActiveIds,
    expiredWaiverIds: stringArray(coverage.expiredWaiverIds),
    observedAt,
  };
}

function parseActivePriceCoverageHealth(
  metadataJson: string,
  observedAt: number,
  nowSec: number,
): ActivePriceCoverageHealth {
  const metadata = tryParseJson(metadataJson);
  const coverage = isRecord(metadata) && isRecord(metadata.activePriceCoverage)
    ? metadata.activePriceCoverage
    : null;
  if (!coverage) return unknownActivePriceCoverageHealth(observedAt, "coverage-malformed");

  const parsed = ActivePriceCoverageHealthSchema.safeParse({
    ...coverage,
    status: coverage.complete === true ? "complete" : "incomplete",
    observedAt,
  });
  if (!parsed.success) return unknownActivePriceCoverageHealth(observedAt, "coverage-malformed");
  const {
    expectedActiveCount, presentActiveCount, pricedActiveCount,
    pricedActiveIds, missingActiveIds, missingPriceCount,
  } = parsed.data;
  const nominalReferenceIds = parsed.data.nominalReferenceIds ?? [];
  const nominalReferenceCount = parsed.data.nominalReferenceCount ?? 0;
  const accountedIds = [...pricedActiveIds, ...nominalReferenceIds];
  const accountedIdSet = new Set(accountedIds);
  const reviews = resolveStablecoinPriceGapReviews([...WORKER_ACTIVE_IDS], nowSec);
  const marketHours = resolveStablecoinMarketHours([...WORKER_ACTIVE_IDS], nowSec);
  const parseOptions = { nowSec, observedAt, reviewsById: reviews.activeById, marketHours };
  const missingDetailsById = parseMissingActivePriceDetailsById(coverage, parseOptions);
  const missingActiveAssets = (missingActiveIds.length > 0
    ? missingActiveIds
    : [...missingDetailsById.keys()])
    .map((stablecoinId) => missingDetailsById.get(stablecoinId))
    .flatMap((entry) => {
      if (!entry) return [];
      const { firstMissingAt: _firstMissingAt, ...gap } = entry;
      return [gap];
    });
  // Fail closed on contradictory missing-price evidence: duplicate/overlapping
  // missing IDs or a missing row carrying a positive currentPrice cannot enter
  // exemption checks.
  if (new Set(missingActiveIds).size !== missingActiveIds.length
    || missingActiveIds.some((id) => accountedIdSet.has(id))
    || missingActiveAssets.some((entry) => entry.currentPrice != null && entry.currentPrice > 0)) {
    return unknownActivePriceCoverageHealth(observedAt, "coverage-malformed");
  }
  const derivedAlertEligibleIds = missingActiveAssets
    .filter((entry) => entry.alertEligible)
    .map((entry) => entry.stablecoinId);
  // Recompute from registry truth even for metadata written before a review
  // was added, renewed, removed, or expired. Compact streaks keep re-alerting
  // after expiry even when the producer persisted an empty eligible-ID list.
  const scheduledClosureGapIds = missingActiveIds.filter((id) =>
    !accountedIdSet.has(id) && missingDetailsById.get(id)?.scheduledClosure != null);
  const scheduledIds = new Set(scheduledClosureGapIds);
  const acknowledgedGapIds = missingActiveIds.filter((id) => !scheduledIds.has(id)
    && reviews.activeById.has(id)
    && !accountedIdSet.has(id)
    && (missingDetailsById.get(id)?.currentPrice ?? 0) <= 0,
  );
  const acknowledgedIds = new Set(acknowledgedGapIds);
  const alertEligibleIds = [...new Set([
    ...stringArray(coverage.alertEligibleIds),
    ...derivedAlertEligibleIds,
  ])].filter((id) => !acknowledgedIds.has(id) && !accountedIdSet.has(id)
    && !isScheduledClosureGap(marketHours, id, missingDetailsById.get(id)?.firstMissingAt));
  const complete = coverage.complete === true
    && expectedActiveCount === WORKER_ACTIVE_IDS.size
    && presentActiveCount === WORKER_ACTIVE_IDS.size
    && pricedActiveCount != null && pricedActiveCount + nominalReferenceCount === WORKER_ACTIVE_IDS.size
    && nominalReferenceCount === nominalReferenceIds.length
    && accountedIds.length === WORKER_ACTIVE_IDS.size
    && accountedIdSet.size === WORKER_ACTIVE_IDS.size
    && accountedIds.every((stablecoinId) => WORKER_ACTIVE_IDS.has(stablecoinId))
    && missingPriceCount === 0
    && missingActiveIds.length === 0;

  return {
    status: complete ? "complete" : "incomplete",
    expectedActiveCount,
    presentActiveCount,
    pricedActiveCount,
    missingPriceCount,
    nominalReferenceCount,
    nominalReferenceMarketCapUsd: parsed.data.nominalReferenceMarketCapUsd === undefined
      ? 0 : parsed.data.nominalReferenceMarketCapUsd,
    nominalReferenceIds,
    nominalReferenceReason: "reviewed-nominal-reference",
    pricedActiveIds,
    missingActiveIds,
    affectedMarketCapUsd: parsed.data.affectedMarketCapUsd,
    missingActiveAssets,
    alertEligibleCount: alertEligibleIds.length,
    alertEligibleIds,
    scheduledClosureGapIds,
    acknowledgedGapIds,
    acknowledgedGapCount: acknowledgedGapIds.length,
    expiredMarketHoursCalendarIds: marketHours.expiredCalendarIds,
    invalidMarketHoursCalendarIds: marketHours.invalidCalendarIds,
    expiredGapReviewIds: reviews.expiredGapReviewIds,
    invalidGapReviewIds: reviews.invalidGapReviewIds,
    maxConsecutiveMissingGenerations: parsed.data.maxConsecutiveMissingGenerations,
    observedAt,
  };
}

export interface StablecoinCoverageHealthSnapshot {
  publication: StablecoinPublicationHealth;
  activePriceCoverage: ActivePriceCoverageHealth;
}

/** One published run's coverage, with reviews and calendars resolved at `nowSec`. */
export function parseStablecoinCoverageHealth(
  metadataJson: string,
  observedAt: number,
  nowSec: number,
): StablecoinCoverageHealthSnapshot {
  return {
    publication: parseStablecoinPublicationHealth(metadataJson, observedAt),
    activePriceCoverage: parseActivePriceCoverageHealth(metadataJson, observedAt, nowSec),
  };
}

export async function loadStablecoinCoverageHealth(
  db: D1Database,
  now = Math.floor(Date.now() / 1000),
): Promise<StablecoinCoverageHealthSnapshot> {
  // Synthetic abandoned/no-write rows still carry wrapper metadata. Keep them
  // visible to cron health without letting them erase the last publication's
  // exact row and price coverage evidence.
  const row = await db
    .prepare(
      `SELECT started_at, metadata
         FROM cron_runs
        WHERE job = 'sync-stablecoins'
          AND metadata IS NOT NULL
          AND metadata LIKE '%"activePublicationCoverage"%'
          AND metadata LIKE '%"activePriceCoverage"%'
          AND started_at >= ?
        ORDER BY started_at DESC, id DESC
        LIMIT 1`,
    )
    .bind(now - 7 * 24 * 60 * 60)
    .first<{ started_at: number; metadata: string }>();
  return row?.metadata
    ? parseStablecoinCoverageHealth(row.metadata, row.started_at, now)
    : {
        publication: unknownStablecoinPublicationHealth(),
        activePriceCoverage: unknownActivePriceCoverageHealth(),
      };
}

export async function loadStablecoinPublicationHealth(
  db: D1Database,
  now?: number,
): Promise<StablecoinPublicationHealth> {
  return (await loadStablecoinCoverageHealth(db, now)).publication;
}
