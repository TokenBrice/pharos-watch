import type { DepegDeadBandReceipt } from "@shared/types/depeg-notice";

export type AuthoritativePegSignalRejectionReason =
  | "non-authoritative-reference"
  | "invalid-reference"
  | "invalid-price";

/** First failing gate that kept an eligible asset from being observed this run. */
export type DepegObservationGapReason =
  | "asset-absent"
  | "primary-unusable"
  | "supply-unavailable"
  | AuthoritativePegSignalRejectionReason
  | "native-quote-unavailable"
  | "native-quote-implausible"
  | "reference-market-closed";

/**
 * Coverage receipt over the non-NAV PSI-eligible universe (historical members
 * only when they supply a row), counted before the live-event supply floor.
 * Diagnostic only.
 */
export interface DepegObservationCensus {
  deadBandNotices?: DepegDeadBandReceipt[];
  deadBandNoticesShownCount?: number;
  deadBandNoticesOmittedCount?: number;
  scope: "psi-non-nav-before-supply-floor";
  evaluatedAt: number;
  eligibleCount: number;
  observedCount: number;
  unavailableCount: number;
  belowFloorCount: number;
  reasonCounts: Partial<Record<DepegObservationGapReason, number>>;
  /** Source facts only; acknowledgements are resolved by operator canaries. */
  unavailableAssets?: {
    id: string;
    reason: DepegObservationGapReason;
    reviewedNominalReference: boolean;
    observedNonParityProtocolRedeem?: true;
  }[];
  unavailableIdsTruncated?: boolean;
  unavailableIdsDropped?: boolean;
}
