import { describe, it, expect } from "vitest";
import { makePegEvent as makeEvent } from "@shared/test-utils/peg-fixtures";
import { DepegEventSchema, type DepegEvent, type DepegPriceCoverage } from "@shared/types/peg";
import { advanceDepegPriceCoverage } from "../depeg-price-coverage";
import type { PegScoreEvent } from "../peg-utils";
import {
  computePegScore,
  computeRecentPegStats,
  coinTrackingStart,
  PEG_SCORE_LOOKBACK_SEC,
  computePremiumWeightedPegScore,
} from "../peg-score";
import { DAY_SECONDS } from "../time-constants";
import { deriveV9WindowedPegScore } from "../safety-score-v9/formula";
import { V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";
import {
  activePegPeakBps, depegObservedIntervals, hasCurrentTrustedDepegObservation, legacyPegEventStart,
  medianOfRounded, mergeDepegSeconds, mergeUnknownDepegSeconds, worstDeviation,
} from "../peg-utils";
import { getReferenceMarket } from "../reference-market-hours";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
const sec = (iso: string) => Date.parse(iso) / 1000;
const trustedCov = (start: number, end: number, kind?: "trusted-off-peg" | "blind") => ({
  intervals: [[start, end]] as [number, number][],
  lastTrustedObservationAt: end,
  gapStartedAt: null,
  ...(kind ? { lastObservationKind: kind } : {}),
});

describe("scheduled reference coverage", () => {
  it("counts 30 hours of legacy severe weekend observations while excluding blind closure time", () => {
    const start = sec("2026-11-21T00:00:00Z");
    const now = start + 30 * 3600;
    const from = now - 90 * DAY;
    const event = makeEvent({
      pegType: "peggedEUR", startedAt: start - 900, endedAt: null, peakDeviationBps: -3000,
      priceCoverage: trustedCov(start, now, "trusted-off-peg"),
    });
    const quiet = computeRecentPegStats([], from, now, "EUR")!;
    const result = computeRecentPegStats([event], from, now, "EUR")!;
    expect(result.observedDays).toBeCloseTo(quiet.observedDays + 1.25);
    expect(result.pegPct).toBeCloseTo(100 * (1 - 1.25 / (quiet.observedDays + 1.25)), 5);
  });

  it("penalizes a fresh severe weekend observation with a legacy ledger omission", () => {
    const now = sec("2026-11-14T12:00:00Z");
    const startedAt = now - 900;
    const event = makeEvent({
      stablecoinId: "eurc-circle", pegType: "peggedEUR", startedAt, endedAt: null, peakDeviationBps: -3000,
      confirmationSources: "primary:coingecko+primary:market:kraken",
      priceCoverage: trustedCov(startedAt, now, "trusted-off-peg"),
    });
    const from = now - 180 * DAY;
    expect(computePegScore([event], from, now, "EUR")).toMatchObject({ pegScore: 49, activeDepeg: true });
    expect(computePegScore([{ ...event, admittedCoverage: [] }], from, now, "EUR").pegScore).toBe(100);
    expect(computePegScore([{ ...event, peakDeviationBps: -2400 }], from, now, "EUR").pegScore).toBe(100);
    expect(computePegScore([event], from, now + 1201, "EUR").pegScore).toBe(99);
  });

  it("preserves blind time for uncovered events while excluding reviewed artifacts", () => {
    const from = NOW - 20 * DAY;
    const event = makeEvent({ startedAt: NOW - 10 * DAY, endedAt: NOW - 5 * DAY, peakDeviationBps: -180, admittedCoverage: [] });
    const quiet = computeRecentPegStats([], from, NOW)!;
    expect(computeRecentPegStats([event], from, NOW)?.observedDays).toBe(quiet.observedDays - 5);
    expect(computeRecentPegStats([{ ...event, disposition: "repaired" }], from, NOW)?.observedDays).toBe(quiet.observedDays);
    expect(computePegScore([{ ...event, admittedCoverage: [{ fromSec: event.startedAt, toSec: event.endedAt! }], provenance: { pegScoreEligible: false } }], from, NOW))
      .toMatchObject({ pegPct: 100, excludedEventCount: 1 });
  });

  it.each([
    ["explicitly admitted at close", 0, true, -1500, 1],
    ["legacy at close", 0, false, -1500, 0],
    ["legacy before close", -1, false, -1500, 1],
    ["severe legacy opening at close", 0, false, -2500, 1],
  ] as const)("counts a point separately from elapsed off-peg time (%s)", (_label, offset, explicit, peakDeviationBps, count) => {
    const now = sec("2026-11-13T22:00:00Z") + offset;
    const from = now - 90 * DAY;
    const event = DepegEventSchema.parse(makeEvent({
      pegType: "peggedGOLD", startedAt: now, peakDeviationBps,
      ...(explicit ? { admittedCoverage: [{ fromSec: now, toSec: now + 1 }] } : { priceCoverage: trustedCov(now, now) }),
    }));
    const quiet = computeRecentPegStats([], from, now, "GOLD")!;
    expect(computeRecentPegStats([event], from, now, "GOLD")).toMatchObject({
      incidentCount: count, thresholdCrossingCount: count, worstDeviationBps: count ? peakDeviationBps : null, pegPct: 100, observedDays: quiet.observedDays,
    });
    expect(computePegScore([event], from, now, "GOLD").activeDepeg).toBe(count > 0);
    if (!count) expect(computeRecentPegStats([event], from, now + 1, "GOLD")?.incidentCount).toBe(0);
  });

  it.each([false, true])("counts only admitted off-peg time on a retained closure-origin event (explicit: %s)", (explicit) => {
    const [start, reopen, end] = [sec("2025-03-30T00:00:00Z"), sec("2025-03-30T21:00:00Z"), sec("2025-04-01T00:00:00Z")];
    const event = makeEvent({
      pegType: "peggedTRY", startedAt: start, endedAt: end, peakDeviationBps: -300,
      ...(explicit ? { admittedCoverage: [{ fromSec: reopen + DAY, toSec: end }] } : {}),
    });
    const now = end + DAY;
    const from = now - 90 * DAY;
    const result = computeRecentPegStats([event], from, now, "TRY")!;
    const quiet = computeRecentPegStats([], from, now, "TRY")!;
    expect(quiet).toMatchObject({ coverageLimited: true, pegPct: 100, incidentCount: 0 });
    expect(quiet.observedDays).toBeLessThan(66);
    const offPegDays = (end - reopen) / DAY - (explicit ? 1 : 0);
    expect(result).toMatchObject({ coverageLimited: true, incidentCount: 1 });
    expect(result.pegPct).toBeCloseTo(100 * (1 - offPegDays / result.observedDays), 2);
    expect(computeRecentPegStats([{ ...event, admittedCoverage: [] }], from, now, "TRY")).toMatchObject({ incidentCount: 0, worstDeviationBps: null, pegPct: 100 });
    expect(computePegScore([event], from, now, "TRY")).toMatchObject({ lastEventAt: start, lastAffectedAtSec: end });
  });

  it.each(["2026-11-14T13:00:00Z", "2026-11-16T01:00:00Z"])("retains only detector-declared hold evidence at %s", (time) => {
    const start = sec("2026-11-14T12:00:00Z");
    const lastTrustedAtSec = start + 60;
    const declaredAtSec = start + 120;
    const t = sec(time);
    const event: PegScoreEvent = {
      ...makeEvent({ pegType: "peggedGOLD", startedAt: start, endedAt: null, peakDeviationBps: -960 }),
      currentFragmentPeakBps: -437,
      admittedCoverage: [{ fromSec: start, toSec: lastTrustedAtSec + 1 }],
      priceCoverage: { intervals: [[start, lastTrustedAtSec + 1]], lastTrustedObservationAt: lastTrustedAtSec, gapStartedAt: declaredAtSec, lastObservationKind: "blind" },
      referenceHold: { reason: "reference-market-closed", declaredAtSec, refreshedAtSec: t - 1200, lastTrustedAtSec, lastTrustedPeakBps: -437 },
    };
    const from = start - 90 * DAY;
    const held = computePegScore([event], from, t, "GOLD");
    const score = (patch: Partial<PegScoreEvent>) => computePegScore([{ ...event, ...patch }], from, t, "GOLD").pegScore;
    const generic = computePegScore([{ ...event, referenceHold: undefined } as PegScoreEvent], from, t, "GOLD");
    expect(generic.pegScore! - held.pegScore!).toBe(19);
    expect(score({ referenceHold: { ...event.referenceHold!, lastTrustedPeakBps: -960 } })).toBe(generic.pegScore);
    expect(score({ admittedCoverage: [{ fromSec: start, toSec: lastTrustedAtSec }] })).toBe(generic.pegScore);
    expect(score({ referenceHold: { ...event.referenceHold!, refreshedAtSec: t - 1201 } })).toBe(generic.pegScore);
    expect(held.unknownCoverageSeconds).toBe(generic.unknownCoverageSeconds);
    expect(held.lastAffectedAtSec).toBe(lastTrustedAtSec + 1);
  });

  it.each([false, true])("masks archived PAXG 91049 off-peg and at-par intervals unless admitted (%s)", (admitted) => {
    const [start, end, fromSec, toSec] = [1_794_690_066, 1_794_769_321, 1_794_729_743, 1_794_767_488];
    const event = makeEvent({
      id: 91049, pegType: "peggedGOLD", startedAt: start, endedAt: end, peakDeviationBps: -156,
      priceCoverage: { intervals: [[fromSec, toSec]], atParIntervals: [[1_794_768_404, end]], lastTrustedObservationAt: end, gapStartedAt: 1_794_768_404 },
      ...(admitted ? { admittedCoverage: [{ fromSec, toSec }] } : {}),
    });
    const from = start - 60 * DAY;
    const now = sec("2026-11-16T12:00:00Z");
    const quiet = computeRecentPegStats([], from, now, "GOLD")!;
    const result = computeRecentPegStats([event], from, now, "GOLD")!;
    expect(result).toMatchObject({ incidentCount: admitted ? 1 : 0, worstDeviationBps: admitted ? -156 : null });
    expect((result.observedDays - quiet.observedDays) * DAY).toBeCloseTo(admitted ? 37_745 : 0);
  });

  it("records a chronology bound for USDB 90799 alongside an older dated incident", () => {
    const clock = 1_795_000_000;
    const olderEnd = clock - 1_200 * DAY;
    const events = [
      makeEvent({ startedAt: olderEnd - DAY, endedAt: olderEnd, peakDeviationBps: -9000 }),
      makeEvent({ id: 90799, startedAt: 1_791_009_048, endedAt: 1_791_295_299, peakDeviationBps: -129, priceCoverage: { intervals: [], lastTrustedObservationAt: null, gapStartedAt: 1_791_040_635 } }),
    ];
    expect(computePegScore(events, clock - PEG_SCORE_LOOKBACK_SEC, clock, "USD")).toMatchObject({
      eventCount: 2, lastAffectedAtSec: olderEnd, lastUncertainAffectedAtSec: 1_791_295_299,
    });
  });

  it.each([false, true])("keeps confirmed VCHF 90796 through closure with legacy duration unknown (closed: %s)", (closed) => {
    const [start, end] = [1_790_658_132, 1_792_477_916];
    const event = makeEvent({
      id: 90796, stablecoinId: "vchf-vnx", pegType: "peggedCHF", startedAt: start, endedAt: closed ? end : null,
      peakDeviationBps: 740, confirmationSources: "temporal:15m+native:chf",
      priceCoverage: { intervals: [], atParIntervals: [], lastObservationKind: "blind", lastTrustedObservationAt: null, gapStartedAt: 1_791_040_635 },
    });
    const from = end - 90 * DAY;
    const score = computePegScore([event], from, end, "CHF");
    expect(score).toMatchObject({ eventCount: 1, worstDeviationBps: 740, activeDepeg: !closed, pegPct: 100, lastAffectedAtSec: null });
    expect(score.lastUncertainAffectedAtSec).toBe(closed ? end : undefined);
    expect(computeRecentPegStats([event], from, end, "CHF")).toMatchObject({ incidentCount: 1, worstDeviationBps: 740, coverageLimited: true, pegPct: 100 });
    expect(computePegScore([{ ...event, admittedCoverage: [] }], from, end, "CHF")).toMatchObject({ eventCount: 0, worstDeviationBps: null, activeDepeg: false });
  });
});

describe("coinTrackingStart", () => {
  const fourYearsAgo = NOW - PEG_SCORE_LOOKBACK_SEC;
  it("returns null when no data and no firstSeen", () => expect(coinTrackingStart([], fourYearsAgo)).toBeNull());
  it("uses firstSeenSec when available", () => expect(coinTrackingStart([], fourYearsAgo, NOW - 365 * DAY)).toBe(NOW - 365 * DAY));
  it("clamps to fourYearsAgo if firstSeen is earlier", () => expect(coinTrackingStart([], fourYearsAgo, NOW - 10 * 365 * DAY)).toBe(fourYearsAgo));
  it("uses the earliest event when firstSeen is unavailable", () => {
    const events = [makeEvent({ startedAt: NOW - 100 * DAY, peakDeviationBps: -200 }), makeEvent({ startedAt: NOW - 50 * DAY, peakDeviationBps: -200 })];
    expect(coinTrackingStart(events as never, fourYearsAgo)).toBe(NOW - 100 * DAY);
  });
  it("prefers firstSeen over the earliest event when it is older", () => {
    const firstSeen = NOW - 300 * DAY;
    expect(coinTrackingStart([makeEvent({ startedAt: NOW - 100 * DAY, peakDeviationBps: -200 })] as never, fourYearsAgo, firstSeen)).toBe(firstSeen);
  });
});

describe("computePegScore", () => {
  it("becomes eligible at exactly seven days, not one second earlier", () => {
    expect(computePegScore([], NOW - 7 * DAY + 1, NOW).pegScore).toBeNull();
    expect(computePegScore([], NOW - 7 * DAY, NOW).pegScore).toBe(100);
  });

  it("returns null pegScore with stable defaults when no tracking start exists", () => {
    expect(computePegScore([], coinTrackingStart([], NOW - PEG_SCORE_LOOKBACK_SEC), NOW)).toMatchObject({
      pegScore: null, pegPct: null, severityScore: 100, spreadPenalty: 0, eventCount: 0,
      worstDeviationBps: null, activeDepeg: false, lastEventAt: null, trackingSpanDays: 0,
    });
  });

  it("returns 100 for a coin with no depeg events over 30+ days", () => {
    const result = computePegScore([], NOW - 60 * DAY, NOW);
    expect(result.pegScore).toBe(100);
    expect(result.pegPct).toBeCloseTo(100);
    expect(result.severityScore).toBeCloseTo(100);
  });

  it("scores the explicit four-year window while preserving a younger first-seen anchor", () => {
    const events = [makeEvent({ startedAt: NOW - 10 * DAY, endedAt: NOW - 9 * DAY, peakDeviationBps: -200 })];
    for (const [firstSeen, trackingSpanDays] of [[NOW - 120 * DAY, 120], [NOW - 10 * 365 * DAY, 1461]]) {
      const start = coinTrackingStart(events, NOW - PEG_SCORE_LOOKBACK_SEC, firstSeen);
      expect(computePegScore(events, start, NOW)).toMatchObject({ eventCount: 1, trackingSpanDays, worstDeviationBps: -200 });
    }
  });

  it("penalizes active depeg events", () => {
    const result = computePegScore([{ ...makeEvent({ startedAt: NOW - DAY, endedAt: null, peakDeviationBps: 500 }), priceCoverage: trustedCov(NOW - DAY, NOW) }] as never, NOW - 90 * DAY, NOW);
    expect(result.pegScore).toBeLessThan(100);
    expect(result.activeDepeg).toBe(true);
  });

  it("uses the magnitude floor for brief high-deviation events", () => {
    const start = NOW - 30 * DAY;
    const eventStart = NOW - DAY;
    const events = [makeEvent({ startedAt: eventStart, endedAt: eventStart + 7200, peakDeviationBps: 400 })];
    const recencyWeight = 1 / (1 + (NOW - eventStart) / (365.25 * DAY));
    const magnitudeFloor = (400 / 2000) * recencyWeight;
    expect(magnitudeFloor).toBeGreaterThan((400 / 100) * (2 / 24 / 30) * recencyWeight);
    expect(100 - computePegScore(events as never, start, NOW).severityScore).toBeCloseTo(magnitudeFloor, 6);
  });

  it("weights recent events more heavily than old ones", () => {
    const start = NOW - 365 * DAY;
    const recent = computePegScore([makeEvent({ startedAt: NOW - 30 * DAY, endedAt: NOW - 20 * DAY, peakDeviationBps: 5000 })] as never, start, NOW);
    const old = computePegScore([makeEvent({ startedAt: NOW - 350 * DAY, endedAt: NOW - 340 * DAY, peakDeviationBps: 5000 })] as never, start, NOW);
    expect(recent.pegScore!).toBeLessThan(old.pegScore!);
  });

  it("handles NaN peakDeviationBps without producing NaN score", () => {
    const start = NOW - 90 * DAY;
    const events = [
      makeEvent({ startedAt: NOW - 30 * DAY, endedAt: NOW - 29 * DAY, peakDeviationBps: NaN }),
      makeEvent({ startedAt: NOW - 20 * DAY, endedAt: NOW - 19 * DAY, peakDeviationBps: 200 }),
    ];
    const result = computePegScore(events as never, start, NOW);
    expect(Number.isFinite(result.pegScore)).toBe(true);
    expect(result.pegScore).toBe(computePegScore(events.map((e) => ({ ...e, peakDeviationBps: Number.isNaN(e.peakDeviationBps) ? 0 : e.peakDeviationBps })) as never, start, NOW).pegScore);
  });

  it("excludes false-positive and disputed events from PegScore inputs", () => {
    const excluded = [
      { startedAt: NOW - 30 * DAY, endedAt: NOW - 20 * DAY, peakDeviationBps: 5000, direction: "below" as const, provenance: { auditVerdict: "false_positive", confidenceTier: "low" } },
      { startedAt: NOW - 10 * DAY, endedAt: NOW - 9 * DAY, peakDeviationBps: 800, direction: "above" as const, provenance: { auditVerdict: "disputed", confidenceTier: "medium" } },
    ];
    expect(computePegScore(excluded as never, NOW - 90 * DAY, NOW)).toMatchObject({ pegScore: 100, scoredEventCount: 0, excludedEventCount: 2, qualityAdjusted: true });
  });

  it("excludes incidents that ended before the tracking boundary from every score input", () => {
    const start = NOW - 90 * DAY;
    const observed = { startedAt: NOW - 30 * DAY, endedAt: NOW - 29 * DAY, peakDeviationBps: 250, direction: "below" as const };
    const preCoverage = { startedAt: start - 30 * DAY, endedAt: start, peakDeviationBps: 10_000, direction: "below" as const };
    expect(computePegScore([preCoverage, observed] as never, start, NOW)).toEqual(computePegScore([observed] as never, start, NOW));
  });

  it("downweights low-confidence events without dropping them", () => {
    const start = NOW - 180 * DAY;
    const base = { startedAt: NOW - 30 * DAY, endedAt: NOW - 20 * DAY, peakDeviationBps: 4000, direction: "below" as const };
    const high = computePegScore([{ ...base, provenance: { confidenceTier: "high" } }] as never, start, NOW);
    const low = computePegScore([{ ...base, provenance: { confidenceTier: "low" } }] as never, start, NOW);
    expect(low.pegScore!).toBeGreaterThan(high.pegScore!);
    expect(low).toMatchObject({ scoredEventCount: 1, lowConfidenceEventCount: 1, qualityAdjusted: true });
  });

  describe("spreadPenalty (severity-weighted stddev path)", () => {
    const start = NOW - 90 * DAY;
    const at = (offset: number, bps: number) => makeEvent({ startedAt: NOW - offset * DAY, endedAt: NOW - (offset - 1) * DAY, peakDeviationBps: bps });
    const score = (events: unknown[]) => computePegScore(events as never, start, NOW);

    it("returns spreadPenalty=0 with a single below-peg event", () => expect(score([at(30, -400)]).spreadPenalty).toBe(0));
    it("returns spreadPenalty=0 when two events have equal |bps| (zero stddev)", () => expect(score([at(40, -300), at(20, -300)]).spreadPenalty).toBe(0));
    it("returns spreadPenalty>0 when two events have differing |bps|", () => {
      const p = score([at(60, -100), at(30, -900)]).spreadPenalty;
      expect(p).toBeGreaterThan(0);
      expect(p).toBeLessThanOrEqual(15);
    });

    it("confidence-weights the spread mean/variance so a downgrade lowers the penalty", () => {
      const high = score([{ ...at(60, -200), provenance: { confidenceTier: "high" } }, { ...at(30, -800), provenance: { confidenceTier: "high" } }]);
      const low = score([{ ...at(60, -200), provenance: { confidenceTier: "low" } }, { ...at(30, -800), provenance: { confidenceTier: "high" } }]);
      expect(high.spreadPenalty).toBeCloseTo(4.5, 10);
      expect(low.spreadPenalty).toBeCloseTo((Math.sqrt(80_000) / 1000) * 15, 10);
      expect(low.spreadPenalty).toBeLessThan(high.spreadPenalty);
    });

    it("does not invent dispersion between identical peaks when one row is low confidence", () => {
      expect(score([{ ...at(60, -800), provenance: { confidenceTier: "low" } }, { ...at(30, -800), provenance: { confidenceTier: "high" } }]).spreadPenalty).toBe(0);
    });

    it.each([["low", "high"], [null, "low"]] as const)(
      "uses the projected peak's %s confidence for severity and spread",
      (peakConfidenceTier, confidenceTier) => {
        const [peak, other] = [at(30, -960), at(60, -200)];
        expect(score([{ ...peak, currentFragmentPeakBps: -437, peakConfidenceTier, provenance: { confidenceTier } }, other]))
          .toEqual(score([{ ...peak, provenance: { confidenceTier: peakConfidenceTier } }, other]));
      },
    );

    it("caps spreadPenalty at 15 for extreme variance", () => expect(score([at(80, -1), at(40, -100_000)]).spreadPenalty).toBe(15));

    it("excludes an above-peg spike without diluting the below-peg spread", () => {
      const belowPeg = [at(60, -100), at(30, -900)];
      const baseline = score(belowPeg);
      const result = score([...belowPeg, at(10, 6544)]);
      expect(baseline.spreadPenalty).toBeCloseTo(6);
      expect(result.spreadPenalty).toBe(baseline.spreadPenalty);
      expect(result.pegPct!).toBeLessThan(baseline.pegPct!);
      expect(result.severityScore).toBeLessThan(baseline.severityScore);
      expect(result).toMatchObject({ scoredEventCount: 3, worstDeviationBps: 6544 });
    });

    it("keeps the maximum spread penalty for a below-peg spike", () => expect(score([at(60, -100), at(30, -900), at(10, -6544)]).spreadPenalty).toBe(15));

    it("does not treat a symmetric above/below pair as two downside observations", () => {
      const result = score([at(60, -6544), at(30, 6544)]);
      expect(result).toMatchObject({ spreadPenalty: 0, scoredEventCount: 2 });
      expect(result.severityScore).toBeLessThan(100);
    });

    it("assigns no spread penalty to an above-peg-only history", () => expect(score([at(60, 100), at(30, 6544)]).spreadPenalty).toBe(0));
  });
});

describe("active depeg penalty thresholds", () => {
  const now = 1_700_000_000;
  const trackingStart = now - 365 * DAY;
  const activeEv = (peakDeviationBps: number) => ({ ...makeEvent({ startedAt: now - DAY, peakDeviationBps }), priceCoverage: trustedCov(now - DAY, now) });

  it.each([
    { name: "uses the 5-point floor at 100 bps", peakDeviationBps: -100, expected: 95 },
    { name: "scales a 500 bps depeg to 10 points", peakDeviationBps: -500, expected: 90 },
    { name: "caps a 5000 bps depeg at 50 points", peakDeviationBps: -5000, expected: 49 },
  ])("$name", ({ peakDeviationBps, expected }) => {
    expect(computePegScore([activeEv(peakDeviationBps)] as never, trackingStart, now).pegScore).toBe(expected);
  });

  it("uses the worst concurrent active penalty rather than summing penalties", () => {
    expect(computePegScore([-100, -500].map(activeEv) as never, trackingStart, now).pegScore).toBe(87);
  });
});

describe("young coin with chronic depegs", () => {
  const now = 1_700_000_000;
  const trackingStart = now - 30 * DAY;
  const events = Array.from({ length: 120 }, (_, i) =>
    makeEvent({ startedAt: trackingStart + i * 6 * 3600, endedAt: trackingStart + i * 6 * 3600 + 7200, peakDeviationBps: -350 }),
  );

  it("scores chronic depegs against the coin's actual age", () => {
    const result = computePegScore(events as never, trackingStart, now);
    expect(result.pegScore).not.toBeNull();
    expect(result.pegScore!).toBeLessThan(80);
  });

  it("does not dilute a young coin's chronic depegs across four years", () => {
    const correct = computePegScore(events as never, trackingStart, now);
    const diluted = computePegScore(events as never, now - 4 * 365.25 * DAY, now);
    expect(diluted.pegScore!).toBeGreaterThan(correct.pegScore! + 15);
  });
});

describe("computeRecentPegStats", () => {
  it("requires a past tracking anchor", () => {
    for (const anchor of [null, NOW, NOW + DAY]) expect(computeRecentPegStats([], anchor, NOW)).toBeNull();
  });

  it("excludes boundary-ended incidents but clips straddling time to the recent window", () => {
    const boundary = NOW - 90 * DAY;
    const ended = makeEvent({ startedAt: boundary - DAY, endedAt: boundary, peakDeviationBps: -9000 });
    const straddling = makeEvent({ startedAt: boundary - DAY, endedAt: boundary + DAY, peakDeviationBps: -200 });
    const result = computeRecentPegStats([ended, straddling] as never, boundary - 30 * DAY, NOW);
    expect(result).toMatchObject({ observedDays: 90, coverageLimited: false, incidentCount: 1, thresholdCrossingCount: 1, worstDeviationBps: -200 });
    expect(result!.pegPct).toBeCloseTo(98.8888888889);
  });

  it("keeps an old unresolved event out of the recent census when its only admitted hour predates it", () => {
    const start = NOW - 180 * DAY;
    const event = makeEvent({ startedAt: start, peakDeviationBps: -500, constituentEventCount: 2, admittedCoverage: [{ fromSec: start, toSec: start + 3600 }] });
    expect(computeRecentPegStats([event], start, NOW)).toMatchObject({ observedDays: 0, coverageLimited: true, pegPct: null, incidentCount: 0, thresholdCrossingCount: 0, worstDeviationBps: null });
    expect(computePegScore([event], start, NOW)).toMatchObject({ eventCount: 1, activeDepeg: true, worstDeviationBps: -500 });
  });

  it("ignores future-start incidents in both score and recent summaries", () => {
    const event = makeEvent({ startedAt: NOW + 1, peakDeviationBps: -9000 });
    expect(computeRecentPegStats([event] as never, NOW - 90 * DAY, NOW)).toEqual(computeRecentPegStats([], NOW - 90 * DAY, NOW));
    expect(computePegScore([event] as never, NOW - 90 * DAY, NOW)).toEqual(computePegScore([], NOW - 90 * DAY, NOW));
  });

  it("counts one crossing for absent or zero constituent counts", () => {
    const event = makeEvent({ startedAt: NOW - DAY, endedAt: NOW, peakDeviationBps: -200 });
    expect(computeRecentPegStats([event, { ...event, constituentEventCount: 0 }] as never, NOW - 90 * DAY, NOW)).toMatchObject({ incidentCount: 2, thresholdCrossingCount: 2 });
  });

  it("uses only observed coverage and exposes grouped threshold crossings", () => {
    expect(computeRecentPegStats(
      [{ startedAt: NOW - 10 * DAY, endedAt: NOW - 8 * DAY, peakDeviationBps: -220, constituentEventCount: 4, direction: "below" as const }] as never,
      NOW - 20 * DAY, NOW,
    )).toMatchObject({ windowDays: 90, observedDays: 20, coverageLimited: true, pegPct: 90, incidentCount: 1, thresholdCrossingCount: 4, worstDeviationBps: -220 });
  });

  it("excludes audited false positives from the recent window", () => {
    expect(computeRecentPegStats(
      [{ startedAt: NOW - 5 * DAY, endedAt: NOW - 4 * DAY, peakDeviationBps: -500, direction: "below" as const, provenance: { auditVerdict: "false_positive" } }] as never,
      NOW - 90 * DAY, NOW,
    )).toMatchObject({ pegPct: 100, incidentCount: 0, thresholdCrossingCount: 0 });
  });
});

describe("computePegScore when the tracking anchor is at or after the scoring clock", () => {
  const openDepeg = () => makeEvent({ startedAt: NOW - DAY, endedAt: null, peakDeviationBps: -9000 });

  it.each([NOW, NOW + 30 * DAY])("does not invent at-peg occupancy for anchor %i", (anchor) => {
    expect(computePegScore([openDepeg()], anchor, NOW)).toMatchObject({ pegScore: null, pegPct: null, eventCount: 1, activeDepeg: true, trackingSpanDays: 0 });
  });

  it("publishes no occupancy for an empty history when the anchor equals the clock", () => {
    expect(computePegScore([], NOW, NOW).pegPct).toBeNull();
  });

  it("agrees with the recent companion that the same anchor is unobserved", () => {
    for (const anchor of [NOW, NOW + 30 * DAY]) expect(computeRecentPegStats([openDepeg()], anchor, NOW)).toBeNull();
  });
});

describe("public peg history and V9 window trust boundary", () => {
  const T_NOW = 1_800_000_000;
  const TRACKING_START = T_NOW - PEG_SCORE_LOOKBACK_SEC;
  const event = (peakDeviationBps: number, startedDaysAgo: number, durationDays: number | null): DepegEvent => ({
    id: 1, stablecoinId: "fixture-coin", symbol: "FIX", pegType: "USD",
    direction: peakDeviationBps < 0 ? "below" : "above", peakDeviationBps,
    startedAt: T_NOW - startedDaysAgo * DAY_SECONDS,
    endedAt: durationDays === null ? null : T_NOW - (startedDaysAgo - durationDays) * DAY_SECONDS,
    startPrice: 1, peakPrice: 1 + peakDeviationBps / 10_000, recoveryPrice: durationDays === null ? null : 1,
    pegReference: 1, source: "live", confirmationSources: null, pendingReason: null, closeReason: null, provenance: null,
  });

  it("retains a closed incident beyond the V9 window without leaking its quiet-history floor into public scoring", () => {
    const history = [event(-9000, Math.floor(3.5 * 365.25), 90)];
    const publicScore = computePegScore(history, TRACKING_START, T_NOW);
    const { pegHistoryWindowSec, pegQuietHistoryFloor } = V9_CANDIDATE_POLICY_V1.policy.semantic.formula;
    const adapted = deriveV9WindowedPegScore({
      pegScore: publicScore.pegScore, activeDepeg: publicScore.activeDepeg, lastEventAt: publicScore.lastEventAt,
      clockSec: T_NOW, windowSec: pegHistoryWindowSec, quietHistoryFloor: pegQuietHistoryFloor,
    });
    expect(publicScore.scoredEventCount).toBe(1);
    expect(publicScore.pegScore).toBeLessThan(pegQuietHistoryFloor);
    expect(adapted).toBe(pegQuietHistoryFloor);
    expect(computePegScore(history, TRACKING_START, T_NOW).pegScore).toBe(publicScore.pegScore);
  });

  it.each([[-7800, 10], [-4100, 400]])("preserves a legacy-open %i bps incident without inventing %i days of trusted duration", (peak, days) => {
    const history = [event(peak, days, null)];
    expect(computePegScore(history, TRACKING_START, T_NOW)).toMatchObject({ activeDepeg: true, worstDeviationBps: peak, unknownCoverageSeconds: days * DAY_SECONDS });
    expect(computePegScore(history, history[0]!.startedAt, T_NOW)).toMatchObject({ pegPct: null, pegScore: null });
    expect(computePegScore(history, history[0]!.startedAt, T_NOW + DAY_SECONDS)).toMatchObject({ pegPct: null, unknownCoverageSeconds: (days + 1) * DAY_SECONDS });
  });
});

describe("computePremiumWeightedPegScore", () => {
  const P_NOW = 1_700_000_000;
  const P_DAY = 86_400;
  const START = P_NOW - 365 * P_DAY;
  const closed = (startedAt: number, endedAt: number, peakDeviationBps: number, over: Partial<DepegEvent> = {}): DepegEvent =>
    makeEvent({ startedAt, endedAt, peakDeviationBps, ...over });
  const active = (startedAt: number, peakDeviationBps: number, over: Partial<DepegEvent> = {}): DepegEvent =>
    ({ ...makeEvent({ startedAt, endedAt: null, peakDeviationBps, ...over }), priceCoverage: trustedCov(startedAt, P_NOW) });
  const blind = (startedAt: number, peakDeviationBps: number, over: Partial<DepegEvent> = {}): DepegEvent =>
    makeEvent({ startedAt, endedAt: null, peakDeviationBps, ...over });

  const fixtures: Array<{ name: string; events: DepegEvent[]; start: number | null; now: number }> = [
    { name: "below-only closed events", events: [closed(P_NOW - 120 * P_DAY, P_NOW - 119 * P_DAY, -250), closed(P_NOW - 40 * P_DAY, P_NOW - 39 * P_DAY, -800)], start: START, now: P_NOW },
    { name: "above-only closed events", events: [closed(P_NOW - 90 * P_DAY, P_NOW - 80 * P_DAY, 300), closed(P_NOW - 20 * P_DAY, P_NOW - 19 * P_DAY, 1_500)], start: START, now: P_NOW },
    { name: "mixed signs with spread", events: [closed(P_NOW - 200 * P_DAY, P_NOW - 190 * P_DAY, -100), closed(P_NOW - 150 * P_DAY, P_NOW - 140 * P_DAY, -900), closed(P_NOW - 60 * P_DAY, P_NOW - 40 * P_DAY, 700)], start: START, now: P_NOW },
    { name: "open trusted active discount", events: [active(P_NOW - 2 * P_DAY, -900)], start: START, now: P_NOW },
    { name: "open trusted active premium", events: [active(P_NOW - 2 * P_DAY, 900)], start: START, now: P_NOW },
    { name: "low-confidence events of both signs", events: [closed(P_NOW - 70 * P_DAY, P_NOW - 69 * P_DAY, -600, { provenance: { confidenceTier: "low" } }), closed(P_NOW - 50 * P_DAY, P_NOW - 49 * P_DAY, 900, { provenance: { confidenceTier: "low" } }), closed(P_NOW - 20 * P_DAY, P_NOW - 19 * P_DAY, -150)], start: START, now: P_NOW },
    { name: "audit-excluded events of both signs", events: [closed(P_NOW - 60 * P_DAY, P_NOW - 59 * P_DAY, -5_000, { provenance: { auditVerdict: "false_positive" } }), closed(P_NOW - 40 * P_DAY, P_NOW - 39 * P_DAY, 9_000, { provenance: { auditVerdict: "disputed" } }), closed(P_NOW - 20 * P_DAY, P_NOW - 19 * P_DAY, -120)], start: START, now: P_NOW },
    { name: "blind coverage and unknown seconds", events: [blind(P_NOW - 60 * P_DAY, 800), closed(P_NOW - 20 * P_DAY, P_NOW - 19 * P_DAY, -300)], start: START, now: P_NOW },
    { name: "insufficient data", events: [closed(P_NOW - 2 * P_DAY, P_NOW - P_DAY, -900)], start: P_NOW - 3 * P_DAY, now: P_NOW },
    { name: "events outside the window", events: [closed(START - 30 * P_DAY, START, -9_000), closed(P_NOW + P_DAY, P_NOW + 2 * P_DAY, 8_000)], start: START, now: P_NOW },
    { name: "no tracking start", events: [closed(P_NOW - 30 * P_DAY, P_NOW - 20 * P_DAY, -400)], start: null, now: P_NOW },
    { name: "empty history", events: [], start: P_NOW - 30 * P_DAY, now: P_NOW },
  ];

  it.each(fixtures)("matches the public peg score at weight 1 for $name", ({ events, start, now }) => {
    expect(computePremiumWeightedPegScore(events, start, now, 1)).toBe(computePegScore(events, start, now).pegScore);
  });

  it("raises the score when premiums exist", () => {
    const start = P_NOW - 100 * P_DAY;
    const events = [closed(P_NOW - 90 * P_DAY, P_NOW - 70 * P_DAY, 1_500), closed(P_NOW - 30 * P_DAY, P_NOW - 29 * P_DAY, -200)];
    expect(computePremiumWeightedPegScore(events, start, P_NOW, 0.25)).toBeGreaterThan(computePremiumWeightedPegScore(events, start, P_NOW, 1)!);
  });

  it("is identical across weights when no premiums exist", () => {
    const events = [closed(P_NOW - 120 * P_DAY, P_NOW - 119 * P_DAY, -250), closed(P_NOW - 40 * P_DAY, P_NOW - 39 * P_DAY, -800)];
    expect(computePremiumWeightedPegScore(events, START, P_NOW, 0.25)).toBe(computePremiumWeightedPegScore(events, START, P_NOW, 1));
  });

  it("equals the below-only subset at weight 0 when premiums do not overlap", () => {
    const below = [closed(P_NOW - 80 * P_DAY, P_NOW - 75 * P_DAY, -300), closed(P_NOW - 50 * P_DAY, P_NOW - 45 * P_DAY, -1_200)];
    const premiums = [closed(P_NOW - 30 * P_DAY, P_NOW - 25 * P_DAY, 900), closed(P_NOW - 10 * P_DAY, P_NOW - 9 * P_DAY, 2_500)];
    expect(computePremiumWeightedPegScore([...below, ...premiums], START, P_NOW, 0)).toBe(computePegScore(below, START, P_NOW).pegScore);
  });

  it("classifies by peak sign, never by direction", () => {
    const discount = makeEvent({ startedAt: P_NOW - 60 * P_DAY, endedAt: P_NOW - 50 * P_DAY, peakDeviationBps: -800, direction: "above" });
    expect(computePremiumWeightedPegScore([discount], START, P_NOW, 0.25)).toBe(computePremiumWeightedPegScore([discount], START, P_NOW, 1));
    expect(computePremiumWeightedPegScore([discount], START, P_NOW, 1)).toBe(computePegScore([discount], START, P_NOW).pegScore);
    const premium = makeEvent({ startedAt: P_NOW - 60 * P_DAY, endedAt: P_NOW - 40 * P_DAY, peakDeviationBps: 800, direction: "below" });
    expect(computePremiumWeightedPegScore([premium], START, P_NOW, 0.25)).toBeGreaterThan(computePremiumWeightedPegScore([premium], START, P_NOW, 1)!);
  });

  it("attributes an overlapping premium to the discount: 10 days + 0.25 × 5 days", () => {
    const events = [closed(P_NOW - 20 * P_DAY, P_NOW - 10 * P_DAY, -500), closed(P_NOW - 15 * P_DAY, P_NOW - 5 * P_DAY, 400)];
    expect(computePremiumWeightedPegScore(events, P_NOW - 20 * P_DAY, P_NOW, 0.25)).toBe(71);
  });

  it.each([Number.POSITIVE_INFINITY, Number.NaN])("keeps a non-finite peak (%s) at full weight in time", (bps) => {
    const events = [closed(P_NOW - 10 * P_DAY, P_NOW - 5 * P_DAY, bps)];
    expect(computePremiumWeightedPegScore(events, START, P_NOW, 0.25)).toBe(Math.round(0.5 * (1 - 5 / 365) * 100 + 50));
  });

  it("leaves the below-only spread penalty unchanged", () => {
    const start = P_NOW - 100 * P_DAY;
    const events = [
      closed(P_NOW - 60 * P_DAY, P_NOW - 50 * P_DAY, -100), closed(P_NOW - 40 * P_DAY, P_NOW - 30 * P_DAY, -900),
      closed(P_NOW - 20 * P_DAY, P_NOW - 18 * P_DAY, 800), closed(P_NOW - 10 * P_DAY, P_NOW - 9 * P_DAY, 300),
    ];
    expect(computePegScore(events, start, P_NOW).spreadPenalty).toBeCloseTo(6, 10);
    expect(computePremiumWeightedPegScore(events, start, P_NOW, 0.25)).toBe(82);
  });

  it("scales the whole capped active penalty for a premium, not only its slope", () => {
    for (const [peakBps, score] of [[5_000, 87], [10_000, 87]]) {
      const events = [active(P_NOW - P_DAY, peakBps)];
      expect(computePremiumWeightedPegScore(events, START, P_NOW, 0.25)).toBe(score);
      expect(computePremiumWeightedPegScore(events, START, P_NOW, 1)).toBe(computePegScore(events, START, P_NOW).pegScore);
    }
  });

  it("returns null exactly when the public score is null", () => {
    expect(computePremiumWeightedPegScore([], null, P_NOW, 0.25)).toBeNull();
    expect(computePremiumWeightedPegScore([closed(P_NOW - 2 * P_DAY, P_NOW - P_DAY, -900)], P_NOW - 3 * P_DAY, P_NOW, 0.25)).toBeNull();
  });

  it("accepts the inclusive weight bounds", () => {
    expect(computePremiumWeightedPegScore([], START, P_NOW, 0)).toBe(100);
    expect(computePremiumWeightedPegScore([], START, P_NOW, 1)).toBe(100);
  });

  it.each([-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("throws RangeError for weight %s", (w) => {
    expect(() => computePremiumWeightedPegScore([], START, P_NOW, w)).toThrow(RangeError);
  });
});

it("admits a closed-session observation using its own fragment's peak", () => {
  const now = sec("2026-11-14T13:00:00Z");
  const event: PegScoreEvent = {
    ...makeEvent({ pegType: "peggedAUD", startedAt: now - 600, peakDeviationBps: -2600, endedAt: null }),
    currentFragmentPeakBps: -437,
    priceCoverage: trustedCov(now - 600, now),
  };
  const market = getReferenceMarket("AUD");
  expect(activePegPeakBps(event, now, market)).toBeNull();
  expect(depegObservedIntervals(event, [[now - 600, now + 1]])).toEqual([]);
  expect(computePegScore([event], now - 864000, now)).toMatchObject({ scoredEventCount: 0, worstDeviationBps: null });
  expect(computePegScore([{ ...event, onsetFragmentPeakBps: -2600 }], now - 864000, now)).toMatchObject({ scoredEventCount: 1, worstDeviationBps: -2600, pegPct: 100 });
  expect(activePegPeakBps({ ...event, admittedCoverage: [{ fromSec: now - 600, toSec: now + 1 }] }, now, market)).toBe(-2600);
});

it("withholds legacy onset admission when the opening fragment peak is unavailable", () => {
  const event = makeEvent({ pegType: "peggedAUD", startedAt: sec("2026-11-13T13:00:00Z"), endedAt: null, peakDeviationBps: -960, onsetFragmentPeakBps: null });
  expect(legacyPegEventStart(event)).toBeNull();
  expect(computePegScore([event], event.startedAt - 86400, event.startedAt + 600).scoredEventCount).toBe(0);
});

describe("mergeDepegSeconds", () => {
  it.each([
    ["returns 0 for no events", [], 0, 1000, 0],
    ["computes duration of a single resolved event", [[100, 500]], 0, 1000, 400],
    ["sums non-overlapping intervals", [[100, 200], [400, 500]], 0, 1000, 200],
    ["merges overlapping intervals", [[100, 400], [300, 600]], 0, 1000, 500],
    ["merges adjacent intervals", [[100, 300], [300, 500]], 0, 1000, 400],
    ["handles fully nested intervals", [[100, 600], [200, 400]], 0, 1000, 500],
    ["merges multiple overlapping intervals out of order", [[500, 700], [100, 300], [250, 550]], 0, 1000, 600],
    ["clamps events to window boundaries", [[50, 300]], 100, 1000, 200],
    ["filters intervals that end before the window", [[10, 50]], 100, 1000, 0],
    ["does not invent the end of an uninstrumented active interval", [[800, null]], 0, 1000, 0],
  ] as [string, [number, number | null][], number, number, number][])("%s", (_name, pairs, windowStart, now, expected) => {
    expect(mergeDepegSeconds(pairs.map(([startedAt, endedAt]) => ({ startedAt, endedAt })) as never, windowStart, now)).toBe(expected);
  });
});

describe("worstDeviation", () => {
  it.each([
    ["returns null for empty array", [], null],
    ["returns the signed value for a single event", [-350], -350],
    ["returns the event with the largest absolute negative deviation", [-200, -500, -100], -500],
    ["returns the event with the largest absolute positive deviation", [200, 600, -100], 600],
    ["compares absolute values across signs", [300, -400], -400],
    ["keeps the first signed value when absolute values tie", [-100, 100], -100],
  ] as [string, number[], number | null][])("%s", (_name, peaks, expected) => {
    expect(worstDeviation(peaks.map((peakDeviationBps) => ({ peakDeviationBps })) as never)).toBe(expected);
  });
});

describe("medianOfRounded", () => {
  it.each([
    { name: "empty cohort", values: [], expected: null },
    { name: "no finite observations", values: [NaN, Infinity, -Infinity], expected: null },
    { name: "observed parity", values: [0], expected: 0 },
    { name: "odd cohort", values: [30.8, 10.2, 20.6], expected: 21 },
    { name: "even cohort", values: [10, 21], expected: 16 },
  ])("preserves absence and rounds the median for $name", ({ values, expected }) => {
    expect(medianOfRounded(values)).toBe(expected);
  });
});

function openEvent(priceCoverage: DepegPriceCoverage): DepegEvent {
  return {
    id: 1, stablecoinId: "usda-avalon", symbol: "USDA", pegType: "peggedUSD",
    direction: "below", peakDeviationBps: -2000, startedAt: 0, endedAt: null,
    startPrice: 0.8, peakPrice: 0.8, recoveryPrice: null, pegReference: 1,
    source: "live", confirmationSources: null, pendingReason: null,
    closeReason: null, provenance: null, priceCoverage,
  };
}

describe("three-state trusted price coverage", () => {
  it("counts confirmed at-par time as known without bridging the state boundary or a blind run", () => {
    let coverage = advanceDepegPriceCoverage(null, 0, "trusted-off-peg");
    coverage = advanceDepegPriceCoverage(coverage, 600, "trusted-off-peg");
    coverage = advanceDepegPriceCoverage(coverage, 900, "trusted-at-par");
    coverage = advanceDepegPriceCoverage(coverage, 1500, "trusted-at-par");
    const recovered = openEvent(coverage);
    expect(coverage.lastTrustedObservationAt).toBe(1500);
    expect(coverage.gapStartedAt).toBe(900);
    expect(mergeDepegSeconds([recovered], 0, 1500)).toBe(600);
    expect(mergeUnknownDepegSeconds([recovered], 0, 1500)).toBe(300);
    expect(computePegScore([recovered], 0, 1500).pegPct).toBe(50);
    expect(hasCurrentTrustedDepegObservation(recovered, 1500)).toBe(false);

    coverage = advanceDepegPriceCoverage(coverage, 1800, "blind");
    expect(coverage.lastTrustedObservationAt).toBe(1500);
    coverage = advanceDepegPriceCoverage(coverage, 2100, "trusted-at-par");
    coverage = advanceDepegPriceCoverage(coverage, 2700, "trusted-at-par");
    const resumed = openEvent(coverage);
    expect(mergeDepegSeconds([resumed], 0, 2700)).toBe(600);
    expect(mergeUnknownDepegSeconds([resumed], 0, 2700)).toBe(900);
    expect(computePegScore([resumed], 0, 2700).pegPct).toBeCloseTo(100 * (1 - 600 / 1800));
  });

  it("preserves a newer blind gap when an older trusted quote arrives", () => {
    const trusted = advanceDepegPriceCoverage(null, 11_959, "trusted-off-peg");
    const blind = advanceDepegPriceCoverage(trusted, 12_915, "blind");
    expect(advanceDepegPriceCoverage(blind, 12_306, "trusted-off-peg")).toEqual(blind);
    expect(advanceDepegPriceCoverage(blind, 12_915, "trusted-off-peg")).toMatchObject({
      gapStartedAt: null, lastTrustedObservationAt: 12_915, intervals: [[11_959, 11_959], [12_915, 12_915]],
    });
  });

  it("extends at-par coverage at the 1200-second boundary but not across a 1201-second gap", () => {
    let coverage = advanceDepegPriceCoverage(null, 0, "trusted-at-par");
    coverage = advanceDepegPriceCoverage(coverage, 1200, "trusted-at-par");
    coverage = advanceDepegPriceCoverage(coverage, 2401, "trusted-at-par");
    const event = openEvent(coverage);
    expect(coverage.atParIntervals).toEqual([[0, 1200], [2401, 2401]]);
    expect(mergeDepegSeconds([event], 0, 2401)).toBe(0);
    expect(mergeUnknownDepegSeconds([event], 0, 2401)).toBe(1201);
    expect(computePegScore([event], 0, 2401).pegPct).toBe(100);
  });
});
