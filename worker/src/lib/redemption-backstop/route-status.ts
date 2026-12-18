import type { RedemptionRouteStatus, RedemptionRouteStatusSource } from "@shared/types/redemption";
import type { RedemptionRouteAvailability } from "./availability";

export const REDEMPTION_ROUTE_STATUS_PRODUCER = {
  model: "live-reserve-adapters-plus-executable-observers-plus-static-policy",
  freshness: "sync-redemption-backstops-snapshot",
} as const;

export type DirectObserverExecutionEvent = "attempted" | "consumed";

export interface RedemptionRouteStatusEvidence {
  routeStatus: RedemptionRouteStatus;
  routeStatusSource: RedemptionRouteStatusSource;
  routeStatusReason?: string;
  routeStatusReviewedAt?: string;
}

export interface MergedRedemptionRouteStatus extends RedemptionRouteStatusEvidence {
  impaired: boolean;
  capsApplied: string[];
  notes: string[];
}

function normalizeEvidence(
  evidence: RedemptionRouteStatusEvidence | null | undefined,
): RedemptionRouteStatusEvidence | null {
  if (!evidence) return null;
  return {
    routeStatus: evidence.routeStatus,
    routeStatusSource: evidence.routeStatusSource,
    ...(evidence.routeStatusReason ? { routeStatusReason: evidence.routeStatusReason } : {}),
    ...(evidence.routeStatusReviewedAt ? { routeStatusReviewedAt: evidence.routeStatusReviewedAt } : {}),
  };
}

export function mergeRedemptionRouteStatus(args: {
  staticEvidence: RedemptionRouteStatusEvidence;
  liveEvidence?: RedemptionRouteStatusEvidence | null;
  severeMarketImplied?: RedemptionRouteAvailability | null;
  allowSevereMarketOpenException: boolean;
}): MergedRedemptionRouteStatus {
  const liveEvidence = normalizeEvidence(args.liveEvidence);
  const selected = liveEvidence ??
    normalizeEvidence(args.staticEvidence) ?? {
      routeStatus: "unknown" as const,
      routeStatusSource: "static-config" as const,
    };

  const selectedImpaired = selected.routeStatus !== "open" && selected.routeStatus !== "unknown";
  const market = args.severeMarketImplied;
  // A live-open route can rebut only the asset's own incident.
  const overlay = market?.outputImpairedDependencyId != null || !args.allowSevereMarketOpenException ? market : null;
  const capsApplied: string[] = [];
  if (selectedImpaired) capsApplied.push("route-status-impairment");
  if (overlay) {
    capsApplied.push(
      overlay.routeStatus === "unknown"
        ? "market-implied-depeg-evidence-uncertain"
        : "market-implied-depeg-impairment",
    );
  }

  const notes = new Set<string>();
  if (selected.routeStatusReason) notes.add(selected.routeStatusReason);
  if (overlay?.ownAssetIncident) notes.add(overlay.ownAssetIncident.routeStatusReason);
  if (overlay?.routeStatusReason) notes.add(overlay.routeStatusReason);

  return {
    ...(overlay ?? selected),
    impaired: selectedImpaired || overlay != null,
    capsApplied,
    notes: [...notes],
  };
}
