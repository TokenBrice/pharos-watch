import type { ReportCardsSnapshotInputs } from "../report-cards-snapshot-inputs";
import type { ReportCardsFixedInput } from "../report-cards-fixed-input";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { BlacklistabilityReview } from "@shared/types/stablecoin-meta-compliance-schemas";
import type { V9ExtensionRegistryMeta } from "../safety-score-v9/extension";
import capturedReviews from "./fixtures/safety-score-v9-captured-blacklist-reviews.json";
import capturedReserveEvidence from "./fixtures/safety-score-v9-captured-reserve-evidence.json";

// Preserve the access and reserve evidence available to the October producer captures.
// Later catalog reviews (e.g. the 2026-10-27 D02 renewals) must not be backdated or
// quarantine historical fixtures. The same holds for USDT0 on Optimism, whose
// route was first reviewed on 2026-12-24.
const LATER_ROUTE_ID = "optimism:0x01bff41798a0bcf287b996046ca68b395dbc1071";
export const capturedAccessMetaById = new Map<string, V9ExtensionRegistryMeta>(
  [...ACTIVE_META_BY_ID].map(([id, meta]) => {
    const review = (capturedReviews as Record<string, BlacklistabilityReview>)[id];
    const reserveEvidence = (capturedReserveEvidence as Record<string, Partial<V9ExtensionRegistryMeta>>)[id];
    return [id, {
      ...meta,
      ...(id === "usdt-tether" && meta.bridgeRouteRisk ? { bridgeRouteRisk: { ...meta.bridgeRouteRisk,
        routes: meta.bridgeRouteRisk.routes?.filter((route) => route.id !== LATER_ROUTE_ID) } } : {}),
      ...(review ? { blacklistabilityReview: review } : {}),
      ...reserveEvidence,
    } as V9ExtensionRegistryMeta];
  }),
);

export function createV9CaptureDexSnapshot(
  legacy: Pick<ReportCardsFixedInput, "dexLiqMap" | "inputMethodologyVersions">,
  observedAt: number,
): ReportCardsSnapshotInputs["dexLiquiditySnapshot"] {
  return {
    latestUpdatedAt: observedAt,
    map: Object.fromEntries(Object.entries(legacy.dexLiqMap).map(([id, row]) => [id, {
      liquidityScore: row.liquidityScore, concentrationHhi: row.concentrationHhi,
      poolCount: row.poolCount, chainCount: row.chainCount,
      updatedAt: observedAt,
      exitRouteObservations: row.exitRouteObservations,
      exitRouteObservationCoverage: row.exitRouteObservationCoverage,
      methodologyVersion: legacy.inputMethodologyVersions.dexLiquidity[0],
    }])),
  };
}

export async function buildNativeSafetyScoreV9Capture(
  db: D1Database,
  options: import("../safety-score-v9/capture").BuildNativeSafetyScoreV9CaptureOptions = {},
) {
  const captureModule = await import("../safety-score-v9/capture");
  const { publishPegAnalyticsCache } = await import("../peg-analytics-cache");
  const sources = await captureModule.loadNativeSafetyScoreV9CaptureSources(db, options);
  const pegAnalyticsPublished = await publishPegAnalyticsCache(db, sources.pegAnalytics);
  const capture = await captureModule.buildNativeSafetyScoreV9Capture(db, sources, options);
  return { input: capture.input, v9PegProvenanceSource: capture.v9PegProvenanceSource,
    pegAnalyticsPublished, completeness: capture.completeness, measuredRouteOverlay: capture.measuredRouteOverlay };
}
