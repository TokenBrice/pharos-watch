import type { DepegDeadBandReceipt } from "@shared/types/depeg-notice";
import type { PegRateSource } from "@shared/lib/peg-rates";
import type { DepegQuoteDomain } from "@shared/lib/depeg-quote-domain";
import type { PegAssetBase } from "@shared/types/price";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { StablecoinData } from "@shared/types/supply";
import type { DepegEventCloseReason, DepegEventQuoteDomain } from "@shared/types/peg";
import type { DepegAdmittedCoverage, DepegPriceCoverage } from "@shared/types/peg";
import type {
  DepegRow,
  StoredReferenceHold,
  DexPoolSource,
  DexPriceRow,
} from "../../lib/depeg-helpers";
import type { NativePegQuote } from "../../lib/native-peg-quotes";
import type { PendingDepegUpsertParams } from "../../lib/depeg-pending";
import type { AuthoritativePegSignalRejectionReason } from "../authoritative-peg-signal";

export type DepegStageResult =
  | { status: "completed" }
  | { status: "held"; reason: "depeg-open-event-limit-reached" };

export type DepegHoldReason = Extract<DepegStageResult, { status: "held" }>["reason"];

/** First failing gate that kept an eligible asset from being observed this run. */
export type DepegObservationGapReason =
  | "asset-absent"
  | "primary-unusable"
  | "supply-unavailable"
  | AuthoritativePegSignalRejectionReason
  | "native-quote-unavailable"
  | "native-quote-implausible"
  | "reference-market-closed";

export type DepegObservationOutcome =
  | { kind: "observed" }
  | { kind: "below-floor" }
  | { kind: "unavailable"; reason: DepegObservationGapReason };

export { DEPEG_CENSUS_UNAVAILABLE_ID_LIMIT } from "../../lib/depeg-constants";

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

/** Why a sync run has no census: detection held, failed or was cancelled. */
export type DepegObservationUnavailableReason = DepegHoldReason | "depeg-detection-error" | "aborted";

/** Detection-only result: a completed run always carries its census. */
export type DepegDetectionResult =
  | { status: "completed"; census: DepegObservationCensus }
  | { status: "held"; reason: DepegHoldReason; census: DepegObservationCensus | null };

type PriceLineage = Pick<DexPriceRow, "pricePoolKeys" | "upstreamKeys">;
export type DepegPricingAsset = PegAssetBase & PriceLineage &
  Pick<StablecoinData, "commodityEntitlement" | "parityQuoteUnit" | "priceQuoteBasis">;

export interface DexPoolChallenger extends PriceLineage {
  price: number;
  tvlUsd: number;
  volume24hUsd?: number;
  lastTradeAt?: number;
  protocol: string;
  chain: string;
  observedAt?: number;
  sourceFamily?: string;
}

export interface HydratedDepegDetection {
  now: number;
  syncStart: number;
  pegRates: Record<string, number>;
  pegRateSources: Record<string, PegRateSource>;
  pegRateCounts: Record<string, number>;
  referenceContext?: import("./reference-policy").DetectionReferenceContext;
  dexPriceRows: Map<string, DexPriceRow>;
  dexPriceSources: Map<string, DexPoolSource[]>;
  dexPoolChallengers: Map<string, DexPoolChallenger[]>;
  unreadableChallengerCoins: ReadonlySet<string>;
  nativePegQuotes: Map<string, NativePegQuote>;
  openRows: DepegDetectionRow[];
}

export interface DepegDetectionRow extends DepegRow {
  quote_mode?: DepegQuoteDomain["quote_mode"];
  recovery_primary_first_seen_at?: number | null;
  recovery_primary_last_seen_at?: number | null;
  recovery_primary_observed_at?: number | null;
  recovery_secondary_observed_at?: number | null;
  recovery_last_seen_at?: number | null;
  recovery_evidence_source?: "dex" | "native" | null;
  recovery_usd_observed_at?: number | null;
  recovery_usd_first_seen_at?: number | null;
  /** Canonical incident onset from DDR or <=6h reopen predecessor (falls back to started_at). */
  incident_started_at?: number | null;
  /** Carry-forward anchor from DDR family or <=6h reopen predecessor, if higher than stored anchor. */
  carry_forward_escalation_anchor_bps?: number | null;
  /** Carry-forward peak_escalated_at from DDR family or <=6h reopen predecessor, if newer than stored. */
  carry_forward_peak_escalated_at?: number | null;
  /**
   * Reviewed-dispute status projected during enriched hydration:
   * `false` = verified clean, `true` = reviewed-disputed, `undefined` = unverified.
   */
  reviewed_disputed?: boolean;
  /**
   * Explicitly `false` when open-event hydration fell back to the base query
   * without DDR family / reopen metadata; `true` or `undefined` otherwise.
   */
  escalation_metadata_hydrated?: boolean;
}

export interface DepegAssetDecisionInput {
  now: number;
  asset: DepegPricingAsset;
  meta?: WorkerStablecoinMetaView;
  existing?: DepegDetectionRow;
  pegRates: Record<string, number>;
  pegRateSources: Record<string, PegRateSource>;
  pegRateCounts: Record<string, number>;
  referenceContext?: import("./reference-policy").DetectionReferenceContext;
  dexRow?: DexPriceRow;
  protocolSources?: DexPoolSource[];
  challengerPools?: DexPoolChallenger[];
  challengersUnreadable?: boolean;
  nativePegQuote?: NativePegQuote;
}

export interface DepegDiagnostic {
  level: "log" | "warn";
  message: string;
}

export type PendingDepegCommandPayload = PendingDepegUpsertParams;

export type DepegPersistenceCommand =
  | { type: "upsert-pending"; payload: PendingDepegCommandPayload }
  | {
      type: "close-event";
      id: number;
      endedAt: number;
      recoveryPrice: number | null;
      recoveryPegReference?: number | null;
      closeReason: DepegEventCloseReason;
      recoveryFirstSeenAt?: number;
      recoveryTier?: "sustained-primary" | "primary" | "native" | "dex";
    }
  | { type: "update-peak"; id: number; peakDeviationBps: number; peakPrice: number | null; peakPegReference?: number | null; peakQuoteDomain?: DepegEventQuoteDomain | null; peakReceipt?: string }
  | {
      type: "update-escalation";
      id: number;
      peakEscalatedAt: number | null;
      peakEscalationAnchorBps: number | null;
      peakEscalationCandidateAt: number | null;
      peakEscalationCandidateSeenAt: number | null;
    }
  | { type: "record-price-coverage"; id: number; coverage: DepegPriceCoverage; referenceHold?: StoredReferenceHold; admittedCoverage?: DepegAdmittedCoverage }
  /** Duplicate-repair write: never touches the keeper's reference hold. */
  | ({ type: "repair-coverage"; id: number } & (
      | { coverage: DepegPriceCoverage; admittedCoverage?: DepegAdmittedCoverage }
      | { coverage?: undefined; admittedCoverage: DepegAdmittedCoverage }))
  | { type: "begin-recovery"; id: number; firstSeenAt: number; lastSeenAt: number; source?: "dex" | "native"; usdObservedAt?: number }
  | { type: "continue-recovery"; id: number; lastSeenAt: number; source?: "dex" | "native"; usdObservedAt?: number }
  | { type: "touch-recovery"; id: number; runAt: number; secondary: boolean }
  | { type: "clear-recovery"; id: number }
  | { type: "delete-event"; id: number };

export interface DepegAssetDecision {
  trackedCoinId?: string;
  seenEventIds: number[];
  deadBandNotice?: DepegDeadBandReceipt;
  priceCoverage?: DepegPriceCoverage;
  referenceHold?: StoredReferenceHold;
  admittedCoverage?: DepegAdmittedCoverage;
  /** Absent for untracked and NAV rows, which are outside the census. */
  observation?: DepegObservationOutcome;
  commands: DepegPersistenceCommand[];
  diagnostics: DepegDiagnostic[];
}
