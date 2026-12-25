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
  computeKeptPenaltyPegScore,
  computePremiumWeightedPegScore,
  lastPricedAtSec,
} from "../peg-score";
import { DAY_SECONDS as DAY } from "../time-constants";
import { deriveV9WindowedPegScore } from "../safety-score-v9/formula";
import { V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";
import {
  activePegPeakBps, depegObservedIntervals, hasCurrentTrustedDepegObservation, legacyPegEventStart,
  medianOfRounded, mergeDepegSeconds, mergeUnknownDepegSeconds, resolveAdmittedLiveBlindOpenDeviationBps, worstDeviation,
} from "../peg-utils";
import { getReferenceMarket } from "../reference-market-hours";

const NOW = Math.floor(Date.now() / 1000);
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
  const fourY = NOW - PEG_SCORE_LOOKBACK_SEC;
  it("resolves anchor from firstSeen, clamp, and earliest event", () => {
    expect(coinTrackingStart([], fourY)).toBeNull();
    expect(coinTrackingStart([], fourY, NOW - 365 * DAY)).toBe(NOW - 365 * DAY);
    expect(coinTrackingStart([], fourY, NOW - 10 * 365 * DAY)).toBe(fourY);
    const evs = [makeEvent({ startedAt: NOW - 100 * DAY, peakDeviationBps: -200 }), makeEvent({ startedAt: NOW - 50 * DAY, peakDeviationBps: -200 })];
    expect(coinTrackingStart(evs, fourY)).toBe(NOW - 100 * DAY);
    expect(coinTrackingStart([evs[0]], fourY, NOW - 300 * DAY)).toBe(NOW - 300 * DAY);
  });
});

describe("computePegScore", () => {
  it("handles eligibility boundary, null start, and clean history", () => {
    expect(computePegScore([], NOW - 7 * DAY + 1, NOW).pegScore).toBeNull();
    expect(computePegScore([], NOW - 7 * DAY, NOW).pegScore).toBe(100);
    expect(computePegScore([], coinTrackingStart([], NOW - PEG_SCORE_LOOKBACK_SEC), NOW)).toMatchObject({
      pegScore: null, pegPct: null, severityScore: 100, spreadPenalty: 0, eventCount: 0, worstDeviationBps: null, activeDepeg: false, lastEventAt: null, trackingSpanDays: 0,
    });
    expect(computePegScore([], NOW - 60 * DAY, NOW)).toMatchObject({ pegScore: 100, pegPct: 100, severityScore: 100 });
  });

  it("scores the four-year window, active depegs, magnitude floor, recency, and NaN peaks", () => {
    const ev = makeEvent({ startedAt: NOW - 10 * DAY, endedAt: NOW - 9 * DAY, peakDeviationBps: -200 });
    for (const [firstSeen, trackingSpanDays] of [[NOW - 120 * DAY, 120], [NOW - 10 * 365 * DAY, 1461]]) {
      expect(computePegScore([ev], coinTrackingStart([ev], NOW - PEG_SCORE_LOOKBACK_SEC, firstSeen), NOW)).toMatchObject({ eventCount: 1, trackingSpanDays, worstDeviationBps: -200 });
    }
    const act = computePegScore([{ ...makeEvent({ startedAt: NOW - DAY, endedAt: null, peakDeviationBps: 500 }), priceCoverage: trustedCov(NOW - DAY, NOW) }], NOW - 90 * DAY, NOW);
    expect(act.pegScore).toBeLessThan(100);
    expect(act.activeDepeg).toBe(true);
    const eStart = NOW - DAY, rw = 1 / (1 + (NOW - eStart) / (365.25 * DAY)), floor = (400 / 2000) * rw;
    expect(floor).toBeGreaterThan((400 / 100) * (2 / 24 / 30) * rw);
    expect(100 - computePegScore([makeEvent({ startedAt: eStart, endedAt: eStart + 7200, peakDeviationBps: 400 })], NOW - 30 * DAY, NOW).severityScore).toBeCloseTo(floor, 6);
    expect(computePegScore([makeEvent({ startedAt: NOW - 30 * DAY, endedAt: NOW - 20 * DAY, peakDeviationBps: 5000 })], NOW - 365 * DAY, NOW).pegScore!)
      .toBeLessThan(computePegScore([makeEvent({ startedAt: NOW - 350 * DAY, endedAt: NOW - 340 * DAY, peakDeviationBps: 5000 })], NOW - 365 * DAY, NOW).pegScore!);
    const nanEvs = [makeEvent({ startedAt: NOW - 30 * DAY, endedAt: NOW - 29 * DAY, peakDeviationBps: NaN }), makeEvent({ startedAt: NOW - 20 * DAY, endedAt: NOW - 19 * DAY, peakDeviationBps: 200 })];
    const nanRes = computePegScore(nanEvs, NOW - 90 * DAY, NOW);
    expect(Number.isFinite(nanRes.pegScore)).toBe(true);
    expect(nanRes.pegScore).toBe(computePegScore(nanEvs.map((e) => ({ ...e, peakDeviationBps: Number.isNaN(e.peakDeviationBps) ? 0 : e.peakDeviationBps })), NOW - 90 * DAY, NOW).pegScore);
  });

  it("handles provenance exclusions, pre-window boundary, and low-confidence downweighting", () => {
    const start = NOW - 90 * DAY;
    expect(computePegScore([
      makeEvent({ startedAt: NOW - 30 * DAY, endedAt: NOW - 20 * DAY, peakDeviationBps: 5000, provenance: { auditVerdict: "false_positive", confidenceTier: "low" } }),
      makeEvent({ startedAt: NOW - 10 * DAY, endedAt: NOW - 9 * DAY, peakDeviationBps: 800, provenance: { auditVerdict: "disputed", confidenceTier: "medium" } }),
    ], start, NOW)).toMatchObject({ pegScore: 100, scoredEventCount: 0, excludedEventCount: 2, qualityAdjusted: true });
    const obs = makeEvent({ startedAt: NOW - 30 * DAY, endedAt: NOW - 29 * DAY, peakDeviationBps: 250 });
    expect(computePegScore([makeEvent({ startedAt: start - 30 * DAY, endedAt: start, peakDeviationBps: 10_000 }), obs], start, NOW)).toEqual(computePegScore([obs], start, NOW));
    const base = makeEvent({ startedAt: NOW - 30 * DAY, endedAt: NOW - 20 * DAY, peakDeviationBps: 4000 });
    const high = computePegScore([{ ...base, provenance: { confidenceTier: "high" } }], NOW - 180 * DAY, NOW);
    const low = computePegScore([{ ...base, provenance: { confidenceTier: "low" } }], NOW - 180 * DAY, NOW);
    expect(low.pegScore!).toBeGreaterThan(high.pegScore!);
    expect(low).toMatchObject({ scoredEventCount: 1, lowConfidenceEventCount: 1, qualityAdjusted: true });
  });

  describe("spreadPenalty (severity-weighted stddev path)", () => {
    const start = NOW - 90 * DAY;
    const at = (offset: number, bps: number) => makeEvent({ startedAt: NOW - offset * DAY, endedAt: NOW - (offset - 1) * DAY, peakDeviationBps: bps });
    const score = (events: PegScoreEvent[]) => computePegScore(events, start, NOW);

    it("is 0 for one below-peg event, equal |bps| or an above-peg-only history", () => {
      for (const events of [[at(30, -400)], [at(40, -300), at(20, -300)], [at(60, 100), at(30, 6544)]]) expect(score(events).spreadPenalty).toBe(0);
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

    it("caps spreadPenalty at 15 for extreme variance or a below-peg spike", () => {
      for (const events of [[at(80, -1), at(40, -100_000)], [at(60, -100), at(30, -900), at(10, -6544)]]) expect(score(events).spreadPenalty).toBe(15);
    });

    it("does not treat a symmetric above/below pair as two downside observations", () => {
      const result = score([at(60, -6544), at(30, 6544)]);
      expect(result).toMatchObject({ spreadPenalty: 0, scoredEventCount: 2 });
      expect(result.severityScore).toBeLessThan(100);
    });

  });
});

describe("active depeg penalty thresholds & young coin", () => {
  const now = 1_700_000_000, trackingStart = now - 365 * DAY;
  const activeEv = (peakDeviationBps: number) => ({ ...makeEvent({ startedAt: now - DAY, peakDeviationBps }), priceCoverage: trustedCov(now - DAY, now) });

  it("applies floor/scaling/cap and uses worst concurrent penalty", () => {
    for (const [bps, expected] of [[-100, 95], [-500, 90], [-5000, 49]]) expect(computePegScore([activeEv(bps)], trackingStart, now).pegScore).toBe(expected);
    expect(computePegScore([-100, -500].map(activeEv), trackingStart, now).pegScore).toBe(87);
    const young = now - 30 * DAY;
    const events = Array.from({ length: 120 }, (_, i) => makeEvent({ startedAt: young + i * 6 * 3600, endedAt: young + i * 6 * 3600 + 7200, peakDeviationBps: -350 }));
    const { pegScore } = computePegScore(events, young, now);
    expect(pegScore).toBeLessThan(80);
    expect(computePegScore(events, now - 4 * 365.25 * DAY, now).pegScore!).toBeGreaterThan(pegScore! + 15);
  });
});

describe("computeRecentPegStats", () => {
  it("enforces anchor bounds, window clipping, old unresolved, future starts, crossings, and false positives", () => {
    for (const anchor of [null, NOW, NOW + DAY]) expect(computeRecentPegStats([], anchor, NOW)).toBeNull();
    const boundary = NOW - 90 * DAY;
    const clipped = computeRecentPegStats([
      makeEvent({ startedAt: boundary - DAY, endedAt: boundary, peakDeviationBps: -9000 }),
      makeEvent({ startedAt: boundary - DAY, endedAt: boundary + DAY, peakDeviationBps: -200 }),
    ], boundary - 30 * DAY, NOW)!;
    expect(clipped).toMatchObject({ observedDays: 90, coverageLimited: false, incidentCount: 1, thresholdCrossingCount: 1, worstDeviationBps: -200 });
    expect(clipped.pegPct).toBeCloseTo(98.8888888889);
    const oldStart = NOW - 180 * DAY;
    const oldEv = makeEvent({ startedAt: oldStart, peakDeviationBps: -500, constituentEventCount: 2, admittedCoverage: [{ fromSec: oldStart, toSec: oldStart + 3600 }] });
    expect(computeRecentPegStats([oldEv], oldStart, NOW)).toMatchObject({ observedDays: 0, coverageLimited: true, pegPct: null, incidentCount: 0, thresholdCrossingCount: 0, worstDeviationBps: null });
    expect(computePegScore([oldEv], oldStart, NOW)).toMatchObject({ eventCount: 1, activeDepeg: true, worstDeviationBps: -500 });
    const future = makeEvent({ startedAt: NOW + 1, peakDeviationBps: -9000 });
    expect(computeRecentPegStats([future], boundary, NOW)).toEqual(computeRecentPegStats([], boundary, NOW));
    expect(computePegScore([future], boundary, NOW)).toEqual(computePegScore([], boundary, NOW));
    const single = makeEvent({ startedAt: NOW - DAY, endedAt: NOW, peakDeviationBps: -200 });
    expect(computeRecentPegStats([single, { ...single, constituentEventCount: 0 }], boundary, NOW)).toMatchObject({ incidentCount: 2, thresholdCrossingCount: 2 });
    expect(computeRecentPegStats([makeEvent({ startedAt: NOW - 10 * DAY, endedAt: NOW - 8 * DAY, peakDeviationBps: -220, constituentEventCount: 4 })], NOW - 20 * DAY, NOW)).toMatchObject({ windowDays: 90, observedDays: 20, coverageLimited: true, pegPct: 90, incidentCount: 1, thresholdCrossingCount: 4, worstDeviationBps: -220 });
    expect(computeRecentPegStats([makeEvent({ startedAt: NOW - 5 * DAY, endedAt: NOW - 4 * DAY, peakDeviationBps: -500, provenance: { auditVerdict: "false_positive" } })], boundary, NOW)).toMatchObject({ pegPct: 100, incidentCount: 0, thresholdCrossingCount: 0 });
  });
});

describe("computePegScore when the tracking anchor is at or after the scoring clock", () => {
  const openDepeg = makeEvent({ startedAt: NOW - DAY, endedAt: null, peakDeviationBps: -9000 });

  it.each([NOW, NOW + 30 * DAY])("does not invent at-peg occupancy for anchor %i", (anchor) => {
    expect(computePegScore([openDepeg], anchor, NOW)).toMatchObject({ pegScore: null, pegPct: null, eventCount: 1, activeDepeg: true, trackingSpanDays: 0 });
    expect(computePegScore([], anchor, NOW).pegPct).toBeNull();
    expect(computeRecentPegStats([openDepeg], anchor, NOW)).toBeNull();
  });
});

describe("public peg history and V9 window trust boundary", () => {
  const T_NOW = 1_800_000_000;
  const TRACKING_START = T_NOW - PEG_SCORE_LOOKBACK_SEC;
  const event = (peakDeviationBps: number, startedDaysAgo: number, durationDays: number | null) => makeEvent({
    pegType: "USD", peakDeviationBps, startedAt: T_NOW - startedDaysAgo * DAY,
    endedAt: durationDays === null ? null : T_NOW - (startedDaysAgo - durationDays) * DAY,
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
    expect(computePegScore(history, TRACKING_START, T_NOW)).toMatchObject({ activeDepeg: true, worstDeviationBps: peak, unknownCoverageSeconds: days * DAY });
    expect(computePegScore(history, history[0]!.startedAt, T_NOW)).toMatchObject({ pegPct: null, pegScore: null });
    expect(computePegScore(history, history[0]!.startedAt, T_NOW + DAY)).toMatchObject({ pegPct: null, unknownCoverageSeconds: (days + 1) * DAY });
  });
});

describe("computePremiumWeightedPegScore", () => {
  const P_NOW = 1_700_000_000;
  const ago = (days: number) => P_NOW - days * DAY;
  const START = ago(365);
  const closed = (from: number, to: number, peakDeviationBps: number, over: Partial<DepegEvent> = {}): DepegEvent =>
    makeEvent({ startedAt: ago(from), endedAt: ago(to), peakDeviationBps, ...over });
  const active = (from: number, peakDeviationBps: number): DepegEvent =>
    ({ ...makeEvent({ startedAt: ago(from), endedAt: null, peakDeviationBps }), priceCoverage: trustedCov(ago(from), P_NOW) });
  const weighted = (events: DepegEvent[], weight = 0.25, start: number | null = START) => computePremiumWeightedPegScore(events, start, P_NOW, weight);

  const fixtures: Array<{ name: string; events: DepegEvent[]; start?: number | null }> = [
    { name: "below-only closed events", events: [closed(120, 119, -250), closed(40, 39, -800)] },
    { name: "above-only closed events", events: [closed(90, 80, 300), closed(20, 19, 1_500)] },
    { name: "mixed signs with spread", events: [closed(200, 190, -100), closed(150, 140, -900), closed(60, 40, 700)] },
    { name: "open trusted active discount", events: [active(2, -900)] },
    { name: "open trusted active premium", events: [active(2, 900)] },
    { name: "low-confidence events of both signs", events: [closed(70, 69, -600, { provenance: { confidenceTier: "low" } }), closed(50, 49, 900, { provenance: { confidenceTier: "low" } }), closed(20, 19, -150)] },
    { name: "audit-excluded events of both signs", events: [closed(60, 59, -5_000, { provenance: { auditVerdict: "false_positive" } }), closed(40, 39, 9_000, { provenance: { auditVerdict: "disputed" } }), closed(20, 19, -120)] },
    { name: "blind coverage and unknown seconds", events: [makeEvent({ startedAt: ago(60), endedAt: null, peakDeviationBps: 800 }), closed(20, 19, -300)] },
    { name: "insufficient data", events: [closed(2, 1, -900)], start: ago(3) },
    { name: "events outside the window", events: [closed(395, 365, -9_000), closed(-1, -2, 8_000)] },
    { name: "no tracking start", events: [closed(30, 20, -400)], start: null },
    { name: "empty history", events: [], start: ago(30) },
  ];

  it.each(fixtures)("matches the public peg score at weight 1 for $name", ({ events, start = START }) => {
    expect(weighted(events, 1, start)).toBe(computePegScore(events, start, P_NOW).pegScore);
  });

  it("raises the score when premiums exist", () => {
    const start = ago(100);
    const events = [closed(90, 70, 1_500), closed(30, 29, -200)];
    expect(weighted(events, 0.25, start)).toBeGreaterThan(weighted(events, 1, start)!);
  });

  it("is identical across weights when no premiums exist", () => {
    const events = [closed(120, 119, -250), closed(40, 39, -800)];
    expect(weighted(events)).toBe(weighted(events, 1));
  });

  it("equals the below-only subset at weight 0 when premiums do not overlap", () => {
    const below = [closed(80, 75, -300), closed(50, 45, -1_200)];
    const premiums = [closed(30, 25, 900), closed(10, 9, 2_500)];
    expect(weighted([...below, ...premiums], 0)).toBe(computePegScore(below, START, P_NOW).pegScore);
  });

  it("classifies by peak sign, never by direction", () => {
    const discount = makeEvent({ startedAt: ago(60), endedAt: ago(50), peakDeviationBps: -800, direction: "above" });
    expect(weighted([discount])).toBe(weighted([discount], 1));
    expect(weighted([discount], 1)).toBe(computePegScore([discount], START, P_NOW).pegScore);
    const premium = makeEvent({ startedAt: ago(60), endedAt: ago(40), peakDeviationBps: 800, direction: "below" });
    expect(weighted([premium])).toBeGreaterThan(weighted([premium], 1)!);
  });

  it("attributes an overlapping premium to the discount: 10 days + 0.25 × 5 days", () => {
    const events = [closed(20, 10, -500), closed(15, 5, 400)];
    expect(weighted(events, 0.25, ago(20))).toBe(71);
  });

  it.each([Infinity, NaN])("keeps a non-finite peak (%s) at full weight in time", (bps) => {
    const events = [closed(10, 5, bps)];
    expect(weighted(events)).toBe(Math.round(0.5 * (1 - 5 / 365) * 100 + 50));
  });

  it("leaves the below-only spread penalty unchanged", () => {
    const start = ago(100);
    const events = [closed(60, 50, -100), closed(40, 30, -900), closed(20, 18, 800), closed(10, 9, 300)];
    expect(computePegScore(events, start, P_NOW).spreadPenalty).toBeCloseTo(6, 10);
    expect(weighted(events, 0.25, start)).toBe(82);
  });

  it("scales the whole capped active penalty for a premium, not only its slope", () => {
    for (const [peakBps, score] of [[5_000, 87], [10_000, 87]]) {
      const events = [active(1, peakBps)];
      expect(weighted(events)).toBe(score);
      expect(weighted(events, 1)).toBe(computePegScore(events, START, P_NOW).pegScore);
    }
  });

  it("keeps the last active penalty of an open depeg while no trusted price arrives", () => {
    const sinceSec = ago(60);
    const lost = (coverage: Partial<DepegPriceCoverage> = {}, over: Partial<DepegEvent> = {}): DepegEvent => ({
      ...makeEvent({ startedAt: ago(61), endedAt: null, peakDeviationBps: -1_000, ...over }),
      priceCoverage: { ...trustedCov(ago(61), sinceSec), gapStartedAt: sinceSec, lastObservationKind: "blind", ...coverage },
    });
    const kept = (event: DepegEvent, now = P_NOW) => computeKeptPenaltyPegScore([event], START, now, 0.25);
    const premium = lost({}, { peakDeviationBps: 1_000 });
    expect(kept(lost())).toEqual({ pegScore: weighted([lost()])! - 20, sinceSec });
    expect(kept(premium)).toEqual({ pegScore: weighted([premium])! - 5, sinceSec });
    expect(kept(lost(), ago(-200))).toMatchObject({ sinceSec });
    for (const [name, event] of Object.entries({
      "back at par": lost({ atParIntervals: [[ago(59), ago(59)]], lastTrustedObservationAt: ago(59) }),
      "never trusted": lost({ intervals: [], lastTrustedObservationAt: null }),
      "still priced": active(60, -1_000),
      closed: lost({}, { endedAt: ago(1) }),
      excluded: lost({}, { provenance: { auditVerdict: "false_positive" } }),
    })) expect(kept(event), name).toBeNull();
  });

  it("stops the fading of recorded depegs at the last price", () => {
    const weightedAt = (list: DepegEvent[], now: number) => computePremiumWeightedPegScore(list, now - PEG_SCORE_LOOKBACK_SEC, now, 0.25)!;
    // The older event has left today's four years, but not those of the last price.
    const events = [closed(300, 270, -900)], sec = ago(10), window = [...events, closed(1_500, 1_465, -4_000)], start = (now: number) => now - PEG_SCORE_LOOKBACK_SEC;
    const kept = (now: number, lastPriced?: Parameters<typeof computeKeptPenaltyPegScore>[5]) => computeKeptPenaltyPegScore(events, start(now), now, 0.25, undefined, lastPriced);
    const pegScore = weightedAt(window, sec);
    for (const days of [0, 90, 1_100]) {
      expect(kept(ago(-days), { sec, events: window, trackingStartSec: start(sec) })).toEqual({ pegScore, sinceSec: sec });
      expect(weightedAt(events, ago(-days))).toBeGreaterThan(pegScore);
    }
    expect(kept(P_NOW)).toBeNull();
    expect(kept(P_NOW, { sec, events: [], trackingStartSec: START })).toBeNull();
    // An event's own dates were priced too.
    expect([0, sec, P_NOW + 1].map((price) => lastPricedAtSec(events, P_NOW, price))).toEqual([ago(270), sec, P_NOW]);
  });

  it("returns null exactly when the public score is null", () => {
    expect(weighted([], 0.25, null)).toBeNull();
    expect(weighted([closed(2, 1, -900)], 0.25, ago(3))).toBeNull();
  });

  it("accepts the inclusive weight bounds", () => {
    expect(weighted([], 0)).toBe(100);
    expect(weighted([], 1)).toBe(100);
  });

  it.each([-0.01, 1.01, NaN, Infinity, -Infinity])("throws RangeError for weight %s", (w) => {
    expect(() => weighted([], w)).toThrow(RangeError);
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
    ["empty", [], 0, 1000, 0], ["single", [[100, 500]], 0, 1000, 400], ["disjoint", [[100, 200], [400, 500]], 0, 1000, 200],
    ["overlap", [[100, 400], [300, 600]], 0, 1000, 500], ["adjacent", [[100, 300], [300, 500]], 0, 1000, 400],
    ["nested", [[100, 600], [200, 400]], 0, 1000, 500], ["unsorted", [[500, 700], [100, 300], [250, 550]], 0, 1000, 600],
    ["clamped", [[50, 300]], 100, 1000, 200], ["before", [[10, 50]], 100, 1000, 0], ["open", [[800, null]], 0, 1000, 0],
  ] as [string, [number, number | null][], number, number, number][])("%s", (_n, pairs, ws, now, exp) => {
    expect(mergeDepegSeconds(pairs.map(([startedAt, endedAt]) => ({ startedAt, endedAt })) as never, ws, now)).toBe(exp);
  });
});

describe("worstDeviation", () => {
  it.each([
    ["empty", [], null], ["single", [-350], -350], ["neg", [-200, -500, -100], -500],
    ["pos", [200, 600, -100], 600], ["mixed", [300, -400], -400], ["tie", [-100, 100], -100],
  ] as [string, number[], number | null][])("%s", (_n, peaks, exp) => {
    expect(worstDeviation(peaks.map((peakDeviationBps) => ({ peakDeviationBps })) as never)).toBe(exp);
  });
});

describe("medianOfRounded", () => {
  it.each([
    ["empty", [], null], ["non-finite", [NaN, Infinity, -Infinity], null], ["zero", [0], 0], ["odd", [30.8, 10.2, 20.6], 21], ["even", [10, 21], 16],
  ] as [string, number[], number | null][])("%s", (_n, values, exp) => expect(medianOfRounded(values)).toBe(exp));
});

const openEvent = (priceCoverage: DepegPriceCoverage) => makeEvent({ peakDeviationBps: -2000, startedAt: 0, priceCoverage });

describe("three-state trusted price coverage", () => {
  it("counts confirmed at-par time as known without bridging transitions or blind runs", () => {
    let cov = advanceDepegPriceCoverage(null, 0, "trusted-off-peg");
    for (const [t, k] of [[600, "trusted-off-peg"], [900, "trusted-at-par"], [1500, "trusted-at-par"]] as const) cov = advanceDepegPriceCoverage(cov, t, k);
    const rec = openEvent(cov);
    expect([cov.lastTrustedObservationAt, cov.gapStartedAt, mergeDepegSeconds([rec], 0, 1500), mergeUnknownDepegSeconds([rec], 0, 1500), computePegScore([rec], 0, 1500).pegPct, hasCurrentTrustedDepegObservation(rec, 1500)]).toEqual([1500, 900, 600, 300, 50, false]);
    for (const [t, k] of [[1800, "blind"], [2100, "trusted-at-par"], [2700, "trusted-at-par"]] as const) cov = advanceDepegPriceCoverage(cov, t, k);
    const res = openEvent(cov);
    expect([mergeDepegSeconds([res], 0, 2700), mergeUnknownDepegSeconds([res], 0, 2700)]).toEqual([600, 900]);
    expect(computePegScore([res], 0, 2700).pegPct).toBeCloseTo(100 * (1 - 600 / 1800));
  });

  it("preserves a newer blind gap on older trusted quotes and enforces the 1200s at-par boundary", () => {
    const blind = advanceDepegPriceCoverage(advanceDepegPriceCoverage(null, 11_959, "trusted-off-peg"), 12_915, "blind");
    expect(advanceDepegPriceCoverage(blind, 12_306, "trusted-off-peg")).toEqual(blind);
    expect(advanceDepegPriceCoverage(blind, 12_915, "trusted-off-peg")).toMatchObject({ gapStartedAt: null, lastTrustedObservationAt: 12_915, intervals: [[11_959, 11_959], [12_915, 12_915]] });
    let cov = advanceDepegPriceCoverage(null, 0, "trusted-at-par");
    cov = advanceDepegPriceCoverage(advanceDepegPriceCoverage(cov, 1200, "trusted-at-par"), 2401, "trusted-at-par");
    const ev = openEvent(cov);
    expect(cov.atParIntervals).toEqual([[0, 1200], [2401, 2401]]);
    expect([mergeDepegSeconds([ev], 0, 2401), mergeUnknownDepegSeconds([ev], 0, 2401), computePegScore([ev], 0, 2401).pegPct]).toEqual([0, 1201, 100]);
  });
});

describe("blind-open live-off-peg corroboration (D11)", () => {
  const clock = sec("2026-12-24T14:00:00Z"), start = clock - 365 * DAY, openAt = clock - 60 * DAY;
  const blindEv = (over: Partial<DepegEvent> = {}): DepegEvent => makeEvent({
    startedAt: openAt, endedAt: null, direction: "below", peakDeviationBps: -1200,
    priceCoverage: { intervals: [[openAt, openAt]], lastTrustedObservationAt: openAt, gapStartedAt: openAt + 900, lastObservationKind: "blind" }, ...over,
  });

  it("penalizes blind open events only while live primary stays off peg in same direction", () => {
    const ev = blindEv(), base = computePegScore([ev], start, clock, "USD"), off = computePegScore([ev], start, clock, "USD", -1500);
    expect(base).toMatchObject({ pegScore: 100, pegPct: 100, unknownCoverageSeconds: 60 * DAY });
    expect(off.unknownCoverageSeconds).toBe(0);
    expect(off.pegPct!).toBeCloseTo(100 * (1 - 60 / 365), 4);
    expect(off.pegScore!).toBeLessThan(65);
    expect(computePremiumWeightedPegScore([ev], start, clock, 0.25, "USD", -1500)).toBe(off.pegScore);
    expect(computeRecentPegStats([ev], start, clock, "USD", -1500)!.pegPct!).toBeCloseTo(100 * (1 - 60 / 90), 4);
    expect(computeKeptPenaltyPegScore([ev], start, clock, 0.25, "USD", undefined, -1500)).toBeNull();
    for (const dev of [-50, 0, 29, 300, null, undefined, NaN]) expect(computePegScore([ev], start, clock, "USD", dev)).toEqual(base);
    expect(computePegScore([blindEv({ admittedCoverage: [] })], start, clock, "USD", -1500).pegScore).toBe(100);
    expect(computePegScore([blindEv({ priceCoverage: { intervals: [[openAt, openAt]], atParIntervals: [[clock - 60, clock - 60]], lastTrustedObservationAt: clock - 60, gapStartedAt: openAt + 900, lastObservationKind: "trusted-at-par" } })], start, clock, "USD", -1500).pegScore).toBe(100);
    const atPar = blindEv({ priceCoverage: { intervals: [[openAt, openAt]], atParIntervals: [[openAt + 10 * DAY, openAt + 20 * DAY]], lastTrustedObservationAt: openAt + 20 * DAY, gapStartedAt: openAt + 20 * DAY + 900, lastObservationKind: "blind" } });
    expect(computePegScore([atPar], start, clock, "USD", -1500).pegPct!).toBeCloseTo(100 * (1 - 50 / 365), 4);
    // Monotonicity: a trusted off-peg print cannot raise score above blind (`trusted <= blind`).
    const trusted = blindEv({ priceCoverage: { intervals: [[openAt, openAt], [clock, clock]], lastTrustedObservationAt: clock, gapStartedAt: null, lastObservationKind: "trusted-off-peg" } });
    expect(computePegScore([trusted], start, clock, "USD", -1500).pegScore!).toBeLessThanOrEqual(off.pegScore!);
    // Kept-score monotonicity: losing price preserves lastPricedScore (`kept <= lastPriced`).
    const lastPricedScore = computePremiumWeightedPegScore([ev], start, clock, 0.25, "USD", -1500)!;
    const kept = computeKeptPenaltyPegScore([ev], start, clock + DAY, 0.25, "USD", { sec: clock, events: [ev], trackingStartSec: start, liveDeviationBps: -1500 }, null);
    expect(kept!.pegScore).toBeLessThanOrEqual(lastPricedScore);
  });

  it("gates live quote freshness/source/clock, holds FX closures, and weights sustained-single-source", () => {
    const okQ = { currentDeviationBps: -758, priceSource: "coingecko", priceObservedAt: clock - 60, priceObservedAtMode: "upstream" };
    expect(resolveAdmittedLiveBlindOpenDeviationBps(okQ, clock)).toBe(-758);
    for (const bad of [
      { ...okQ, priceObservedAt: clock - 48 * 3600 }, { ...okQ, priceSource: "cached" },
      { ...okQ, priceObservedAt: null }, { ...okQ, priceObservedAtMode: "unknown" }, { ...okQ, priceObservedAtMode: null }, { ...okQ, priceObservedAtMode: undefined },
      { ...okQ, priceSource: "protocol-par", priceObservedAtMode: "nominal_reference" },
    ]) expect(resolveAdmittedLiveBlindOpenDeviationBps(bad, clock)).toBeNull();
    // FX closed-session hold (Dec 25 closure): holds open-session score without swinging 74 -> 87 -> 100.
    const ars = blindEv({ pegType: "peggedARS", peakDeviationBps: -612 });
    const openScore = computePegScore([ars], start, clock, "ARS", -758).pegScore!;
    const closedClock = sec("2026-12-25T14:00:00Z");
    const heldDev = resolveAdmittedLiveBlindOpenDeviationBps({
      currentDeviationBps: null, price: 0.000574, pegReference: { valueUsd: 0.000621 }, pegCurrency: "ARS",
      referenceAdmission: { status: "held-closed-session", reason: "reference-market-closed" },
      priceSource: "coingecko", priceObservedAt: closedClock - 60, priceObservedAtMode: "upstream",
    }, closedClock);
    expect(heldDev).toBeLessThan(-150);
    expect(computePegScore([ars], start, closedClock, "ARS", heldDev).pegScore).toBe(openScore);
    expect(computePegScore([ars], start, clock, "ARS", -149).pegScore).toBe(100);
    const sus = blindEv({ confirmationSources: "temporal:24h+sustained-single-source", priceCoverage: { intervals: [], lastTrustedObservationAt: null, gapStartedAt: openAt, lastObservationKind: "blind" } });
    const low = computePegScore([sus], start, clock, "USD", -1200);
    expect(low.lowConfidenceEventCount).toBe(1);
    expect(low.severityScore).toBeGreaterThan(computePegScore([blindEv()], start, clock, "USD", -1200).severityScore);
    expect(computePegScore([{ ...sus, provenance: { confidenceTier: "high" } }], start, clock, "USD", -1200).lowConfidenceEventCount).toBe(0);
  });
});
