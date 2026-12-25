import type { StablecoinMeta } from "../../types/stablecoin-meta-schemas";
import type { SafetyScoreV9CurrentCard } from "../../types/safety-score-v9-public";

/** Reviewed registry verdict; absent on a coin nobody has reviewed. */
export type BlacklistStatus = NonNullable<StablecoinMeta["blacklistabilityReview"]>["reviewedStatus"];
type V9FreezeExposure = SafetyScoreV9CurrentCard["accessPosture"]["freezeExposure"];

/**
 * The one freeze vocabulary (ADR-32). Every reader surface names a status
 * from this table; the label columns are the approved copy of each surface,
 * kept side by side so a wording change is one edit. An unreviewed or unknown
 * status has no row: callers show FREEZE_STATUS_UNREVIEWED_LABEL or a dash,
 * never the `none-known` copy (ADR-29).
 */
export const FREEZE_STATUS_TAXONOMY = {
  direct: {
    bucketKey: "yes",
    /** Tables, CSV exports, filters and coverage. */
    shortLabel: "Yes",
    /** Detail dossier: Freeze & seizure, Evidence index and Access posture. */
    badgeLabel: "Freezable",
    /** FreezeWatch buckets and portfolio strips. */
    bucketLabel: "Direct freeze",
    passportLabel: "Yes",
    liveCompareLabel: "Direct freeze power",
    staticCompareLabel: "Issuer blacklist controls",
    pegHubLabel: "Issuer can freeze",
    sortRank: 4,
    tone: "caution",
  },
  upstream: {
    bucketKey: "upstream",
    shortLabel: "Upstream",
    badgeLabel: "Upstream freeze risk",
    bucketLabel: "Upstream exposure",
    passportLabel: "Upstream risk",
    liveCompareLabel: "Upstream freeze exposure",
    staticCompareLabel: "Upstream freeze exposure",
    pegHubLabel: "Via collateral",
    sortRank: 3,
    tone: "caution",
  },
  possible: {
    bucketKey: "possible",
    shortLabel: "Possible",
    badgeLabel: "Restrictable",
    bucketLabel: "Possible controls",
    passportLabel: "Restrictable",
    liveCompareLabel: "Freeze power possible",
    staticCompareLabel: "Possible freeze or upstream-blacklist exposure",
    pegHubLabel: "Possible",
    sortRank: 2,
    tone: "caution",
  },
  "none-known": {
    bucketKey: "no",
    shortLabel: "No",
    badgeLabel: "Not freezable",
    bucketLabel: "Unfreezable",
    passportLabel: "No",
    liveCompareLabel: "No known freeze power",
    staticCompareLabel: "No clear blacklist signal",
    pegHubLabel: "None found",
    sortRank: 1,
    tone: "ok",
  },
} as const;

export type FreezeStatusKey = keyof typeof FREEZE_STATUS_TAXONOMY;
type FreezeStatusDescriptor = (typeof FREEZE_STATUS_TAXONOMY)[FreezeStatusKey];
export type FreezeStatusBucketKey = FreezeStatusDescriptor["bucketKey"];

/** Most to least exposed. */
export const FREEZE_STATUS_KEYS: readonly FreezeStatusKey[] = ["direct", "upstream", "possible", "none-known"];
export const FREEZE_STATUS_UNREVIEWED_LABEL = "Not reviewed";

export function isBlacklistStatus(value: unknown): value is BlacklistStatus {
  return value === true || value === false || value === "possible" || value === "inherited";
}

export function normalizeFreezeStatusFromReview(status: BlacklistStatus): FreezeStatusKey;
export function normalizeFreezeStatusFromReview(status: BlacklistStatus | null | undefined): FreezeStatusKey | null;
export function normalizeFreezeStatusFromReview(status: BlacklistStatus | null | undefined): FreezeStatusKey | null {
  switch (status) {
    case true: return "direct";
    case "inherited": return "upstream";
    case "possible": return "possible";
    case false: return "none-known";
    default: return null;
  }
}

/** The score's own exposure reading; `unknown` stays unresolved, never clear. */
export function normalizeFreezeStatusFromV9Exposure(
  exposure: V9FreezeExposure | null | undefined,
): FreezeStatusKey | null {
  return exposure == null || exposure === "unknown" ? null : exposure;
}

/** One surface's label for a reviewed status, or its unreviewed copy. */
export function getFreezeStatusLabel(
  status: BlacklistStatus | null | undefined,
  label: Extract<keyof FreezeStatusDescriptor, `${string}Label`>,
): string {
  const key = normalizeFreezeStatusFromReview(status);
  return key === null ? FREEZE_STATUS_UNREVIEWED_LABEL : FREEZE_STATUS_TAXONOMY[key][label];
}
