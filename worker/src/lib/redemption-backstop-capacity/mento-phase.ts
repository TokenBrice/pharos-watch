import { HOUR_SECONDS } from "@shared/lib/time-constants";
import type { RedemptionBackstopEntry, RedemptionBackstopSnapshotEntry } from "@shared/types/redemption";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../live-reserve-policy";
import {
  resolveMentoFxMarketReopen,
  STABLECOIN_MARKET_HOURS_CALENDARS,
} from "../stablecoin-publication-coverage";

export const mentoReview = STABLECOIN_MARKET_HOURS_CALENDARS.find(({ calendarId }) => calendarId === "mento-fx");
/** Reviewed redemption enrollment for FX routes quoted through the `mento-fx`
 * MarketHoursBreaker: the FPMM pools, plus GBPm's CDP branch, whose price feed
 * reverts on the same schedule. It is independent of the price calendar's asset list, which
 * names only assets whose sole admitted price routes close: cEUR keeps other price
 * lanes, but its FPMM redemption route still closes on the same schedule.
 * USD-pair FPMM pools (cUSD) are not enrolled and keep the named closure rejection. */
export const mentoFpmmIds: ReadonlySet<string> = new Set(["ceur-celo", "chfm-mento", "gbpm-mento", "jpym-mento"]);

/** A scheduled closure is a delayed route only for an enrolled pool, inside the
 * standing `mento-fx` source review window. */
export function isReviewedMentoFpmmClosure(stablecoinId: string, at: number): boolean {
  return mentoFpmmIds.has(stablecoinId) && mentoReview != null
    && mentoReview.reviewedAt <= at && at < mentoReview.reviewDeadline
    && resolveMentoFxMarketReopen(at) != null;
}

export function nextMentoHour(now: number): number {
  return (Math.floor(now / HOUR_SECONDS) + 1) * HOUR_SECONDS;
}

type PhaseField = "sourceTimestamp" | "freshnessKind" | "routeStatus" | "routeStatusSource" | "capacityKind" | "settlementDelaySec";

/** Reserve packets date the delay to the source block. Stored scores date it to their assessment. */
export function resolveMentoFpmmDelay(
  stablecoinId: string,
  evidence: { [K in PhaseField]?: RedemptionBackstopEntry[K] | null },
  delayAsOf: number | null | undefined,
  now: number,
  observedCapacityUsd: number | null,
): number | null {
  const observedAt = evidence.sourceTimestamp;
  if (observedAt == null || !Number.isSafeInteger(observedAt) || observedAt <= 0 ||
      delayAsOf == null || !Number.isSafeInteger(delayAsOf) || observedAt > delayAsOf || delayAsOf > now ||
      now - observedAt > LIVE_RESERVE_FRESHNESS_SEC ||
      evidence.freshnessKind !== "same-run-onchain" || evidence.routeStatusSource !== "onchain") return null;
  if (evidence.routeStatus === "paused" || evidence.routeStatus === "degraded") return observedCapacityUsd === 0 ? 0 : null;
  if (evidence.routeStatus !== "open") return null;

  const reopening = resolveMentoFxMarketReopen(now);
  const observedReopening = resolveMentoFxMarketReopen(observedAt);
  if (reopening != null) {
    if (observedReopening !== reopening || resolveMentoFxMarketReopen(delayAsOf) !== reopening ||
        evidence.capacityKind !== "documented-bound" || evidence.settlementDelaySec !== reopening - delayAsOf) return null;
    const reviewed = [observedAt, now].every(at => isReviewedMentoFpmmClosure(stablecoinId, at));
    return reviewed ? reopening - now : null;
  }

  if (observedReopening != null || evidence.capacityKind !== "live-direct-bounded" ||
      evidence.settlementDelaySec !== 0) return null;
  for (let hour = nextMentoHour(observedAt); hour <= now; hour += HOUR_SECONDS) {
    if (resolveMentoFxMarketReopen(hour) != null) return null;
  }
  return 0;
}

export function projectMentoMarketPhase(
  entry: RedemptionBackstopSnapshotEntry,
  now: number,
  delayClock: "current" | "stored" = "current",
): RedemptionBackstopSnapshotEntry {
  if (!mentoFpmmIds.has(entry.stablecoinId)) return entry;
  const { mentoPoolStatus, ...publicEntry } = entry;
  const poolEvidence = mentoPoolStatus && entry.routeStatusSource === "market-implied"
    ? { ...entry, routeStatus: mentoPoolStatus, routeStatusSource: "onchain" as const }
    : entry;
  const delay = resolveMentoFpmmDelay(entry.stablecoinId, poolEvidence, entry.updatedAt, now, entry.immediateCapacityUsd);
  if (delay != null) {
    // Immutable rows date the countdown to updatedAt. Readers project the remaining delay.
    if (delayClock === "stored") return entry;
    if (mentoPoolStatus == null && delay === entry.settlementDelaySec) return entry;
    return { ...publicEntry, settlementDelaySec: delay };
  }

  return withholdMentoMarketPhase(publicEntry);
}

export function withholdMentoMarketPhase(entry: RedemptionBackstopEntry): RedemptionBackstopEntry {
  if (entry.resolutionState !== "resolved" && !entry.capacityProfile && entry.routeStatus === "unknown" &&
      entry.immediateCapacityUsd === null && entry.immediateCapacityRatio === null && entry.settlementDelaySec == null) return entry;
  return {
    ...entry,
    score: null,
    effectiveExitScore: null,
    capacityScore: null,
    eventualRedeemabilityScore: null,
    immediateCapacityUsd: null,
    immediateCapacityRatio: null,
    capacityProfile: undefined,
    capacityKind: undefined,
    capacityBasis: undefined,
    capacityConfidence: "heuristic",
    modelConfidence: "low",
    confidenceDetails: undefined,
    settlementDelaySec: undefined,
    capacityRejectionReason: "redeemable-capacity-unobserved",
    ...(entry.routeStatusSource === "market-implied" ? {} : {
      resolutionState: "missing-capacity",
      routeStatus: "unknown",
      routeStatusSource: "static-config",
      routeStatusReason: "Mento capacity requires an observation from the current market phase",
      routeStatusReviewedAt: undefined,
    }),
  };
}
