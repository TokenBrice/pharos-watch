import type { ReserveFreshnessView } from "../types/reserve-input";
import { LAGGED_QUARTERLY_ATTESTATION_SOURCE_MAX_AGE_SEC } from "../types/live-reserve-adapter-policy";

/** Latest-state RPC lag threshold at acquisition, separate from snapshot expiry. */
export const OBSERVED_BLOCK_LAG_SEC = 10 * 60;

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
  return ageSec > LAGGED_QUARTERLY_ATTESTATION_SOURCE_MAX_AGE_SEC ? ageSec : null;
}

/**
 * The curated `reserves` baseline of a coin whose live feed carries a reviewed
 * report-dollar packet (USDT's `params.reviewedComposition`) authors that same
 * dated mix, so every fallback that serves it must apply the same budget, on
 * the curated composition's own `reserveReview.compositionAsOf`: a newer,
 * independently dated curated mix qualifies on its own date, and an undated or
 * expired one is withheld (R2). Other coins, XAUT included, are not gated here.
 */
export function isExpiredCuratedReviewedComposition(
  coin: { liveReservesConfig?: { adapter: string; params?: unknown } | null },
  compositionAsOf: string | null | undefined,
  now: number,
): boolean {
  const config = coin.liveReservesConfig;
  const params = config?.adapter === "tether-transparency" ? config.params : null;
  if (params == null || typeof params !== "object" || !("reviewedComposition" in params)) return false;
  return getExpiredReviewedCompositionAgeSec({ compositionSource: "reviewed-report-dollars", compositionAsOf }, now) != null;
}
