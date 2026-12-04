import type { ReserveFreshnessView } from "../types/reserve-input";
import { LAGGED_QUARTERLY_ATTESTATION_VALIDATION } from "../types/live-reserve-adapter-policy";

/** Upstream clocks may lead Worker time; Worker fetch clocks have no allowance. */
export const MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC = 10 * 60;

/** Coin policy may tighten, but never widen, the adapter's source-age budget. */
export function resolveLiveReserveSourceAgeBudget(
  scoringMaxSourceAgeSec: number | null | undefined,
  adapterMaxSourceAgeSec: number | null | undefined,
  fallbackSec: number,
): Pick<ReserveFreshnessView, "sourceAgeBudgetSec" | "sourceAgeBudgetCap"> & { sourceAgeBudgetSec: number } {
  const cappedAge = Math.min(scoringMaxSourceAgeSec ?? Infinity, adapterMaxSourceAgeSec ?? Infinity);
  if (!Number.isFinite(cappedAge)) return { sourceAgeBudgetSec: fallbackSec, sourceAgeBudgetCap: "fetch-budget" };
  return { sourceAgeBudgetSec: cappedAge, sourceAgeBudgetCap: cappedAge === scoringMaxSourceAgeSec ? "scoring" : "adapter" };
}

/**
 * USDT publishes a quarterly reviewed (BDO) reserve mix beside a daily chain
 * feed; the feed's clock never renews the mix. Once the mix outlives the
 * lagged-quarterly attestation budget it is expired evidence: it may stay in
 * the stored snapshot (slices cannot be empty) but must not be published or
 * scored as the current composition. `null` means no reviewed mix to judge.
 */
export function getExpiredReviewedCompositionAgeSec(
  details: Readonly<Record<string, unknown>> | null | undefined,
  now: number,
): number | null {
  if (details?.compositionSource !== "reviewed-report-dollars") return null;
  const asOf = details.compositionAsOf;
  const asOfMs = typeof asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? Date.parse(`${asOf}T00:00:00Z`) : Number.NaN;
  // An unreadable reviewed date cannot vouch for the mix (R2): treat it as expired.
  if (!Number.isFinite(asOfMs)) return Number.POSITIVE_INFINITY;
  const ageSec = now - Math.floor(asOfMs / 1000);
  return ageSec > LAGGED_QUARTERLY_ATTESTATION_VALIDATION.maxSourceAgeSec ? ageSec : null;
}
