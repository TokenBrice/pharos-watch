import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";

export const CURVE_NAV_SPOT_QUOTE_POLICY_ID = "curve-stableswap-ng-nav-spot" as const;

/**
 * Single authority (R5) for clocked Curve StableSwap-NG active-NAV spot quote
 * admission, depth verification, corroboration, and API read-time freshness.
 */
export const CURVE_NAV_SPOT_QUOTE_POLICY = {
  policyId: CURVE_NAV_SPOT_QUOTE_POLICY_ID,
  probeNotionalUsd: 100,
  sellNotionalUsd: 10_000,
  maxSellImpactBps: 500,
  captureMaxAgeSec: 10 * 60,
  quoteMaxAgeSec: DEX_FRESHNESS_SEC,
  corroboratedPrimaryMinTvlUsd: 250_000,
  corroboratedPrimaryMinVolume24hUsd: 25_000,
  corroboratorMinTvlUsd: 100_000,
  corroboratorMinVolume24hUsd: 10_000,
  corroboratorMaxDivergenceBps: 250,
  corroboratedCombinedMinTvlUsd: 500_000,
  soleVenueMinTvlUsd: 2_000_000,
  soleVenueMinVolume24hUsd: 250_000,
} as const;

/**
 * JSON-safe provenance for an admitted clocked Curve StableSwap-NG spot quote,
 * carried from pinned capture through scoring and stamped into `dex_prices`.
 */
export interface CurveNavSpotQuoteEvidence {
  policyId: typeof CURVE_NAV_SPOT_QUOTE_POLICY_ID;
  poolId: string;
  blockNumber: number;
  blockHash: string;
  poolRatioObservedAt: number;
  quoteMarkObservedAt: number;
  captureEvaluatedAtSec: number;
  sourceGenerationId: string;
  admissionMode: "sole-venue" | "corroborated";
  corroboratorPoolIds?: readonly string[];
}

function isNonEmptyCurveString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveCurveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Defensive runtime shape check for persisted/staged Curve NAV quote provenance. */
export function isCurveNavSpotQuoteEvidenceShape(value: unknown): value is CurveNavSpotQuoteEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    record.policyId !== CURVE_NAV_SPOT_QUOTE_POLICY_ID ||
    !isNonEmptyCurveString(record.poolId) ||
    !isNonEmptyCurveString(record.blockHash) ||
    !isNonEmptyCurveString(record.sourceGenerationId) ||
    !isPositiveCurveSafeInt(record.blockNumber) ||
    !isPositiveCurveSafeInt(record.poolRatioObservedAt) ||
    !isPositiveCurveSafeInt(record.quoteMarkObservedAt) ||
    !isPositiveCurveSafeInt(record.captureEvaluatedAtSec) ||
    (record.admissionMode !== "sole-venue" && record.admissionMode !== "corroborated")
  ) {
    return false;
  }
  if (
    record.corroboratorPoolIds !== undefined &&
    (!Array.isArray(record.corroboratorPoolIds) ||
      !record.corroboratorPoolIds.every((id) => isNonEmptyCurveString(id)))
  ) {
    return false;
  }
  return true;
}
