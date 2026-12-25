import type { DepegEvent } from "../types/peg";
import { z } from "zod";
import { median } from "./stats";
import { isPegScoreExcludedAuditVerdict } from "./depeg-audit";
import { DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC } from "./depeg-closure";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC, DEPEG_SEVERITY_BPS, getDepegThresholdBpsForPegCurrency } from "./depeg-config";
import { deriveDepegSignal } from "./depeg-signals";
import { isObservedPrice } from "./pricing-source-policy";
import { getPricingSourceRegistryEntry } from "./pricing-source-registry";
import { normalizePricingSourceKeys } from "./pricing-sources";
import { getReferenceMarket, getReferenceSessionState, isReferenceMarketClosed, replayReferenceMarketEventStart, type ReferenceMarket } from "./reference-market-hours";
import { getPegTaxonomyByType } from "./peg-taxonomy";

export interface LiveBlindOpenQuoteInput {
  currentDeviationBps?: number | null;
  price?: number | null;
  pegReference?: { valueUsd: number } | null;
  pegCurrency?: string | null;
  referenceAdmission?: { status: string; reason: string } | null;
  priceSource?: string | null;
  priceObservedAt?: number | null;
  priceObservedAtMode?: string | null;
  currentPriceUnavailable?: boolean;
}

function hasCachedReplaySource(priceSource: string | null | undefined): boolean {
  if (!priceSource) return false;
  if (priceSource.trim().toLowerCase() === "cached") return true;
  return normalizePricingSourceKeys(priceSource).some(
    (part) => getPricingSourceRegistryEntry(part)?.trustTier === "cached_replay",
  );
}

/**
 * Single authority for admitting a live primary deviation into blind-open
 * PegScore corroboration across `peg-analytics.ts`, `capture.ts`, and
 * `peg-provenance.ts`. Admits a quote ONLY when it is observed (not `cached`
 * or nominal), carries a valid observed clock (`priceObservedAt` with mode
 * `"upstream"` / `"local_fetch"`, never `"unknown"` or clockless), and its
 * age is within `DEPEG_PRIMARY_PRICE_MAX_AGE_SEC`. During a scheduled FX/metal
 * closure (`held-closed-session` / `reference-market-closed`), evaluates the
 * fresh observed price against the held closing reference so open-session
 * blind-open scores hold steadily across weekends and holidays.
 */
export function resolveAdmittedLiveBlindOpenDeviationBps(
  quote: LiveBlindOpenQuoteInput | null | undefined,
  nowSec: number,
): number | null {
  if (!quote || quote.currentPriceUnavailable === true) return null;
  if (!isObservedPrice(quote)) return null;
  if (hasCachedReplaySource(quote.priceSource)) return null;
  const mode = quote.priceObservedAtMode;
  if (mode !== "upstream" && mode !== "local_fetch") return null;
  const observedAt = quote.priceObservedAt;
  if (typeof observedAt !== "number" || !Number.isFinite(observedAt) || observedAt <= 0) return null;
  if (observedAt > nowSec || nowSec - observedAt > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) return null;

  const bps = quote.currentDeviationBps;
  if (bps != null && Number.isFinite(bps)) return bps;

  const market = getReferenceMarket(quote.pegCurrency);
  if (
    market !== null &&
    isReferenceMarketClosed(market, nowSec) &&
    quote.referenceAdmission?.status === "held-closed-session" &&
    quote.referenceAdmission.reason === "reference-market-closed" &&
    quote.price != null &&
    Number.isFinite(quote.price) &&
    quote.price > 0 &&
    quote.pegReference != null &&
    Number.isFinite(quote.pegReference.valueUsd) &&
    quote.pegReference.valueUsd > 0
  ) {
    return deriveDepegSignal(quote.price, quote.pegReference.valueUsd)?.bps ?? null;
  }
  return null;
}

/** The last deviation `resolveAdmittedLiveBlindOpenDeviationBps` admitted for a coin with an open depeg. */
export interface LastAdmittedDeviation {
  deviationBps: number;
  observedAtSec: number;
}

/**
 * The last admitted deviation while a live quote is missing, stale, cached or clockless, so losing a quote can never
 * raise a score. Null once the event it was observed for closed, or a trusted at-par reading followed it.
 */
export function resolveHeldBlindOpenDeviation(
  events: readonly DepegEvent[],
  last: LastAdmittedDeviation | null | undefined,
): LastAdmittedDeviation | null {
  if (!last) return null;
  return events.some(({ endedAt, startedAt, priceCoverage: cov }) =>
    // An admitted quote may precede the detector's onset clock by at most its own freshness budget.
    endedAt === null && startedAt <= last.observedAtSec + DEPEG_PRIMARY_PRICE_MAX_AGE_SEC &&
    !(cov?.lastObservationKind === "trusted-at-par" && (cov.lastTrustedObservationAt ?? 0) >= last.observedAtSec) &&
    !cov?.atParIntervals?.some(([, to]) => to >= last.observedAtSec)) ? last : null;
}

export interface LiveBlindOpenContext {
  /** Current admitted live primary deviation in bps (signed), or null/undefined if unavailable. */
  liveDeviationBps?: number | null;
  /** Scoring clock in unix seconds, bounding the blind open span. */
  nowSec: number;
  /** Optional peg currency override (defaults to event.pegType taxonomy). */
  pegCurrency?: string;
}

/**
 * True when an open depeg event's live primary quote remains off peg past the
 * trigger threshold in the event's same direction (and is neither excluded by
 * empty `admittedCoverage` nor contradicted by a fresh trusted at-par reading).
 * Applies both while blind AND after a trusted off-peg print lands so trusted
 * confirmation can never raise the score above blind (`trusted <= blind`).
 * Returns false (fail-closed) when live deviation is missing, unavailable,
 * back inside threshold, or pointing the other way.
 */
function isBlindOpenLiveOffPeg(
  event: PegScoreEvent,
  liveContext?: LiveBlindOpenContext,
): boolean {
  if (event.endedAt !== null || liveContext == null) return false;
  const { liveDeviationBps, nowSec, pegCurrency } = liveContext;
  if (liveDeviationBps == null || !Number.isFinite(liveDeviationBps) || event.startedAt > nowSec) return false;
  if (event.admittedCoverage !== undefined && event.admittedCoverage.length === 0) return false;
  const cov = event.priceCoverage;
  if (
    cov?.lastObservationKind === "trusted-at-par" &&
    cov.lastTrustedObservationAt != null &&
    nowSec >= cov.lastTrustedObservationAt &&
    nowSec - cov.lastTrustedObservationAt <= DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC
  ) {
    return false;
  }
  const currency = pegCurrency ?? getPegTaxonomyByType(event.pegType)?.currency ?? (event.pegType === "USD" ? "USD" : undefined);
  const thresholdBps = getDepegThresholdBpsForPegCurrency(currency);
  if (Math.abs(liveDeviationBps) < thresholdBps) return false;
  const liveIsBelow = liveDeviationBps < 0;
  if ((event.direction === "below") !== liveIsBelow) return false;
  if (Number.isFinite(event.peakDeviationBps) && event.peakDeviationBps !== 0 && (event.peakDeviationBps < 0) !== liveIsBelow) {
    return false;
  }
  return true;
}

export const PegReferenceHoldSchema = z.strictObject({
  reason: z.literal("reference-market-closed"),
  declaredAtSec: z.number().int().positive(),
  refreshedAtSec: z.number().int().positive().optional(),
  lastTrustedAtSec: z.number().int().positive(),
  lastTrustedPeakBps: z.number().finite(),
});
export type PegScoreEvent = DepegEvent & {
  referenceHold?: z.output<typeof PegReferenceHoldSchema>;
};

/** Reviewed artifact repairs document zero eligible coverage. Other empty coverage is blind time. */
export function isScoredPegEvent(event: DepegEvent): boolean {
  return event.provenance?.pegScoreEligible !== false &&
    !isPegScoreExcludedAuditVerdict(event.provenance?.auditVerdict) &&
    !(event.disposition === "repaired" && event.admittedCoverage?.length === 0);
}

/**
 * Explicitly admitted coverage takes precedence over the legacy closure
 * projection. An uninstrumented open row has no defensible duration unless
 * corroborated by a live primary quote remaining off peg in the same direction.
 */
export function depegObservedIntervals(
  event: PegScoreEvent,
  closures: Array<[number, number]> = [],
  liveContext?: LiveBlindOpenContext,
): Array<[number, number]> {
  let base: Array<[number, number]>;
  if (event.admittedCoverage !== undefined) {
    base = event.admittedCoverage.map(({ fromSec, toSec }) => [fromSec, toSec]);
  } else if (event.priceCoverage != null) {
    // The legacy detector recorded trusted off-peg observations through a severe closure move.
    const peak = Math.abs(event.currentFragmentPeakBps ?? event.peakDeviationBps);
    base = Number.isFinite(peak) && peak >= DEPEG_SEVERITY_BPS.severe
      ? event.priceCoverage.intervals
      : subtractIntervals(event.priceCoverage.intervals, closures);
  } else if (event.endedAt == null) {
    base = [];
  } else {
    const start = legacyPegEventStart(event);
    base = start === null ? [] : subtractIntervals([[start, event.endedAt]], closures);
  }

  if (!isBlindOpenLiveOffPeg(event, liveContext)) return base;
  const start = event.admittedCoverage !== undefined
    ? event.admittedCoverage[0]?.fromSec ?? null
    : legacyPegEventStart(event);
  if (start === null || start >= liveContext!.nowSec) return base;
  const peak = Math.abs(event.currentFragmentPeakBps ?? event.peakDeviationBps);
  const severe = Number.isFinite(peak) && peak >= DEPEG_SEVERITY_BPS.severe;
  let blindSpan = subtractIntervals([[start, liveContext!.nowSec]], event.priceCoverage?.atParIntervals ?? []);
  if (!severe) blindSpan = subtractIntervals(blindSpan, closures);
  return mergeDepegIntervals([...base, ...blindSpan]);
}

export function legacyPegOnsetPeakBps(event: DepegEvent): number | null {
  return event.onsetFragmentPeakBps !== undefined ? event.onsetFragmentPeakBps : event.currentFragmentPeakBps ?? event.peakDeviationBps;
}

export function legacyPegEventStart(event: DepegEvent): number | null {
  const peak = legacyPegOnsetPeakBps(event);
  if (peak === null) return null;
  return replayReferenceMarketEventStart(
    getPegTaxonomyByType(event.pegType)?.currency, event.startedAt, event.endedAt, peak,
  );
}

const closureCache = new Map<ReferenceMarket, { from: number; to: number; intervals: Array<[number, number]> }>();

export function scheduledPegClosures(market: ReferenceMarket | null, from: number, to: number): Array<[number, number]> {
  if (!market || to <= from) return [];
  const cached = closureCache.get(market);
  if (cached && cached.from <= from && cached.to === to) return cached.intervals;
  const intervals: Array<[number, number]> = [];
  let cursor = to;
  while (cursor > from) {
    const session = getReferenceSessionState(market, cursor - 1);
    if (!session.open) intervals.push([session.closureStartSec, session.nextOpenSec]);
    cursor = session.open ? session.sessionOpenedAtSec : session.closureStartSec;
  }
  intervals.reverse();
  closureCache.set(market, { from, to, intervals });
  return intervals;
}

/** A rollback writer cannot renew the detector's confirmation of a continuing coverage gap. */
export function isCurrentPegReferenceHold(hold: z.output<typeof PegReferenceHoldSchema>, now: number): boolean {
  const checkedAt = hold.refreshedAtSec ?? hold.declaredAtSec;
  return checkedAt >= hold.declaredAtSec && checkedAt <= now && now - checkedAt <= DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC;
}

export function activePegPeakBps(
  event: PegScoreEvent,
  now: number,
  market: ReferenceMarket | null,
  liveContext?: LiveBlindOpenContext,
): number | null {
  if (event.endedAt !== null) return null;
  const fragmentPeak = event.currentFragmentPeakBps ?? event.peakDeviationBps;
  const coverage = event.priceCoverage;
  const lastTrusted = coverage?.lastTrustedObservationAt;
  if (lastTrusted != null && coverage && lastTrusted <= now && coverage.lastObservationKind !== "trusted-at-par") {
    const currentTrusted = hasCurrentTrustedDepegObservation(event, now);
    const admitted = event.admittedCoverage === undefined
      ? !isReferenceMarketClosed(market, lastTrusted) || (currentTrusted && coverage.lastObservationKind !== "blind" &&
        Number.isFinite(fragmentPeak) && Math.abs(fragmentPeak) >= DEPEG_SEVERITY_BPS.severe)
      : event.admittedCoverage.some(({ fromSec, toSec }) => fromSec <= lastTrusted && lastTrusted < toSec);
    if (admitted) {
      if (currentTrusted) return event.peakDeviationBps;
      const hold = event.referenceHold;
      if (hold && isCurrentPegReferenceHold(hold, now) && coverage.gapStartedAt != null && hold.lastTrustedAtSec === lastTrusted &&
          hold.lastTrustedPeakBps === fragmentPeak &&
          hold.declaredAtSec >= coverage.gapStartedAt && hold.declaredAtSec <= now &&
          hold.declaredAtSec >= lastTrusted && isReferenceMarketClosed(market, hold.declaredAtSec)) {
        return event.peakDeviationBps;
      }
    }
  }
  if (isBlindOpenLiveOffPeg(event, liveContext)) {
    const start = event.admittedCoverage !== undefined
      ? event.admittedCoverage[0]?.fromSec ?? null
      : legacyPegEventStart(event);
    const onsetAdmitted = start !== null && start <= now;
    const session = market === null ? null : getReferenceSessionState(market, now);
    // Mirror `referenceHold`: hold open-session blind-open active penalty
    // through scheduled FX/metal market closures when the event opened before
    // the closure (or is severe), while still withholding sub-severe
    // closure-origin events.
    const sessionAdmitted = session === null || session.open ||
      (Number.isFinite(fragmentPeak) && Math.abs(fragmentPeak) >= DEPEG_SEVERITY_BPS.severe) ||
      (start !== null && start < session.closureStartSec);
    if (onsetAdmitted && sessionAdmitted) return event.peakDeviationBps;
  }
  return null;
}

/**
 * Peak that still carried the active penalty at an open depeg's last trusted price, when that price was off peg.
 * A coin back at par at its last trusted price has no penalty to keep.
 */
export function lastTrustedPegPeakBps(event: PegScoreEvent, now: number, market: ReferenceMarket | null): number | null {
  const coverage = event.priceCoverage;
  const lastTrusted = coverage?.lastTrustedObservationAt;
  if (lastTrusted == null || lastTrusted > now || !coverage!.intervals.some(([, end]) => end === lastTrusted)) return null;
  return activePegPeakBps(
    { ...event, priceCoverage: { ...coverage!, gapStartedAt: null, lastObservationKind: "trusted-off-peg" } }, lastTrusted, market,
  );
}

function subtractIntervals(intervals: Array<[number, number]>, exclusions: Array<[number, number]>): Array<[number, number]> {
  if (exclusions.length === 0) return intervals;
  return intervals.flatMap(([start, end]) => {
    if (start === end) return exclusions.some(([from, to]) => from <= start && start < to) ? [] : [[start, end]];
    const result: Array<[number, number]> = [];
    let cursor = start;
    for (const [from, to] of exclusions) {
      if (to <= cursor) continue;
      if (from >= end) break;
      if (from > cursor) result.push([cursor, from]);
      cursor = to;
    }
    if (cursor < end) result.push([cursor, end]);
    return result;
  });
}

function knownDepegIntervals(
  event: DepegEvent,
  closures: Array<[number, number]>,
  liveContext?: LiveBlindOpenContext,
): Array<[number, number]> {
  return [
    ...depegObservedIntervals(event, closures, liveContext),
    ...subtractIntervals(event.priceCoverage?.atParIntervals ?? [], closures),
  ];
}

export function hasCurrentTrustedCoverage(
  coverage: {
    lastTrustedObservationAt: number | null;
    gapStartedAt: number | null;
  } | null | undefined,
  now: number,
): boolean {
  return coverage != null && coverage.gapStartedAt == null &&
    coverage.lastTrustedObservationAt != null &&
    now >= coverage.lastTrustedObservationAt &&
    now - coverage.lastTrustedObservationAt <= DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC;
}

export function hasCurrentTrustedDepegObservation(event: DepegEvent, now: number): boolean {
  return event.endedAt == null && hasCurrentTrustedCoverage(event.priceCoverage, now);
}

/** Merge unknown complements too, so overlapping incidents do not double-count blind time. */
export function mergeUnknownDepegSeconds(
  events: DepegEvent[],
  windowStart: number,
  now: number,
  closures: Array<[number, number]> = [],
  liveContext?: LiveBlindOpenContext,
): number {
  const intervals: Array<[number, number]> = closures.map(([from, to]) => [Math.max(from, windowStart), Math.min(to, now)]);
  for (const event of events) {
    const end = Math.min(event.endedAt ?? now, now);
    let cursor = Math.max(event.startedAt, windowStart);
    const known = mergeDepegIntervals(knownDepegIntervals(event, closures, liveContext));
    for (const [start, observedEnd] of known) {
      if (start > cursor) intervals.push([cursor, Math.min(start, end)]);
      cursor = Math.max(cursor, Math.min(observedEnd, end));
    }
    if (end > cursor) intervals.push([cursor, end]);
  }
  const unknown = mergeDepegIntervals(intervals);
  const trusted = mergeDepegIntervals(events.flatMap((event) => knownDepegIntervals(event, closures, liveContext).map(
    ([start, end]) => [Math.max(start, windowStart), Math.min(end, now)] as [number, number],
  )));
  let coveredUnknown = 0;
  let i = 0;
  let j = 0;
  while (i < unknown.length && j < trusted.length) {
    coveredUnknown += Math.max(0, Math.min(unknown[i][1], trusted[j][1]) - Math.max(unknown[i][0], trusted[j][0]));
    if (unknown[i][1] <= trusted[j][1]) i++;
    else j++;
  }
  return unknown.reduce((sum, [start, end]) => sum + end - start, 0) - coveredUnknown;
}

/**
 * Merge overlapping depeg intervals and return total depeg seconds.
 * Clamps intervals to [windowStart, now] and filters out zero-length intervals.
 */
export function mergeDepegSeconds(
  events: DepegEvent[],
  windowStart: number,
  now: number,
  closures: Array<[number, number]> = [],
  liveContext?: LiveBlindOpenContext,
): number {
  const intervals = events.flatMap((event) => depegObservedIntervals(event, closures, liveContext).map(
    ([start, end]) => [Math.max(start, windowStart), Math.min(end, now)] as [number, number],
  ));
  return mergeIntervalsSeconds(intervals);
}

export function mergeDepegIntervals(input: Array<[number, number]>): Array<[number, number]> {
  const intervals = input.filter(([start, end]) => end >= start).sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of intervals) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function mergeIntervalsSeconds(input: Array<[number, number]>): number {
  return mergeDepegIntervals(input).reduce((sum, [start, end]) => sum + end - start, 0);
}

/**
 * Find the worst (largest absolute value) peak deviation among events.
 * Returns the signed bps value, or null if no events.
 */
export function worstDeviation(events: DepegEvent[]): number | null {
  let worst: number | null = null;
  for (const e of events) {
    if (worst === null || Math.abs(e.peakDeviationBps) > Math.abs(worst)) {
      worst = e.peakDeviationBps;
    }
  }
  return worst;
}

export function medianOfRounded(values: readonly number[]): number | null {
  const result = median(values);
  return result == null ? null : Math.round(result);
}
