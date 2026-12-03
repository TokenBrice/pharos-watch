import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { DAY_SECONDS } from "@/lib/constants";
import { computePegStability } from "../peg-stability";
import { DepegEventsResponseSchema, type DepegEvent } from "@shared/types/peg";
import { buildAdaptiveMonthlyTicks, computeChartYDomain, mergeSeriesByTimestamp } from "../chart-utils";
import {
  formatCurrencyTick,
  logTicks,
  niceTicks,
  niceTicksForValues,
  niceTimeTicks,
} from "../chart-ticks";
import { formatRangeTickDate } from "../chart-time-range";

const NOW = 1_700_000_000;

function computeStability(events: DepegEvent[], earliestDate: number | null, now = NOW) {
  return computePegStability(events, earliestDate, now);
}

function makeEvent(
  overrides: Partial<DepegEvent> & Pick<DepegEvent, "startedAt" | "peakDeviationBps">,
): DepegEvent {
  return {
    id: 1,
    stablecoinId: "usdc-circle",
    symbol: "USDC",
    pegType: "peggedUSD",
    direction: "below",
    endedAt: null,
    startPrice: 0.985,
    peakPrice: 0.982,
    recoveryPrice: null,
    pegReference: 1,
    source: "live",
    confirmationSources: null,
    pendingReason: null,
    closeReason: null,
    provenance: null,
    ...overrides,
  };
}

describe("computePegStability", () => {
  it("uses the API fragment peak to exclude closed-session coverage", () => {
    const now = Date.parse("2026-11-14T13:00:00Z") / 1000;
    const event = makeEvent({ pegType: "peggedAUD", startedAt: now - DAY_SECONDS, peakDeviationBps: -2600,
      currentFragmentPeakBps: -437,
      priceCoverage: { intervals: [[now - 600, now]], lastTrustedObservationAt: now, gapStartedAt: null } });
    const { events } = DepegEventsResponseSchema.parse({ events: [event], total: 1 });
    expect(computeStability(events, now - 10 * DAY_SECONDS, now)).toMatchObject({ pegPct: 100, worstDeviationBps: -2600 });
  });

  it("includes all historical incidents even when producer coverage starts after the oldest incident", () => {
    const events = [
      makeEvent({ startedAt: NOW - 300 * DAY_SECONDS, endedAt: NOW - 290 * DAY_SECONDS, peakDeviationBps: -1200 }),
      makeEvent({ startedAt: NOW - 20 * DAY_SECONDS, endedAt: NOW - 19 * DAY_SECONDS, peakDeviationBps: -150 }),
    ];
    expect(computeStability(events, NOW - 90 * DAY_SECONDS)).toMatchObject({
      worstDeviationBps: -1200, eventCount: 2, trackingSpan: "9mo",
    });
  });
  it("returns null when no earliestDate and no events", () => {
    const result = computeStability([], null);
    expect(result).toBeNull();
  });

  it("returns null when historySpanSec <= 0", () => {
    const futureDate = NOW + 1000;
    const result = computeStability([], futureDate);
    expect(result).toBeNull();
  });

  it("returns 100% pegPct when no depeg events", () => {
    const earliestDate = NOW - 365 * DAY_SECONDS;
    const result = computeStability([], earliestDate);
    expect(result).not.toBeNull();
    expect(result!.pegPct).toBe(100);
    expect(result!.eventCount).toBe(0);
    expect(result!.depeggedNow).toBe(false);
    expect(result!.worstDeviationBps).toBeNull();
  });

  it("calculates pegPct correctly with one closed depeg event", () => {
    const earliestDate = NOW - 100 * DAY_SECONDS;
    // 10-day depeg in 100-day window => 90% at peg
    const events = [
      makeEvent({
        startedAt: NOW - 50 * DAY_SECONDS,
        endedAt: NOW - 40 * DAY_SECONDS,
        peakDeviationBps: -300,
      }),
    ];
    const result = computeStability(events, earliestDate);
    expect(result).not.toBeNull();
    expect(result!.pegPct).toBeCloseTo(90, 0);
  });

  it("marks limited=true when tracking span is under 7 days", () => {
    const earliestDate = NOW - 3 * DAY_SECONDS;
    const result = computeStability([], earliestDate);
    expect(result).not.toBeNull();
    expect(result!.limited).toBe(true);
  });

  it("marks limited=false when tracking span is 7+ days", () => {
    const earliestDate = NOW - 10 * DAY_SECONDS;
    const result = computeStability([], earliestDate);
    expect(result).not.toBeNull();
    expect(result!.limited).toBe(false);
  });

  it("detects depeggedNow when there is an ongoing event", () => {
    const earliestDate = NOW - 365 * DAY_SECONDS;
    const events = [
      makeEvent({
        startedAt: NOW - 5 * DAY_SECONDS,
        endedAt: null,
        peakDeviationBps: -500,
      }),
    ];
    const result = computeStability(events, earliestDate);
    expect(result).not.toBeNull();
    expect(result!.depeggedNow).toBe(true);
    expect(result!.currentStreakDays).toBeNull();
  });

  it("returns the most recent endedAt for currentStreakDays with multiple events", () => {
    const earliestDate = NOW - 365 * DAY_SECONDS;
    const events = [
      makeEvent({
        startedAt: NOW - 200 * DAY_SECONDS,
        endedAt: NOW - 190 * DAY_SECONDS,
        peakDeviationBps: -300,
      }),
      makeEvent({
        startedAt: NOW - 100 * DAY_SECONDS,
        endedAt: NOW - 50 * DAY_SECONDS,
        peakDeviationBps: -200,
      }),
    ];
    const result = computeStability(events.map((event) => ({ ...event, recoveryPrice: 1 })), earliestDate);
    expect(result).not.toBeNull();
    expect(result!.depeggedNow).toBe(false);
    expect(result!.currentStreakDays).toBe(50); // 50 days since most recent endedAt
  });

  it("falls back to the earliest event when earliestDate is null", () => {
    // Deliberately reversed: the later event must not anchor the window.
    const events = [
      makeEvent({ startedAt: NOW - 50 * DAY_SECONDS, endedAt: NOW - 45 * DAY_SECONDS, peakDeviationBps: -200 }),
      makeEvent({ startedAt: NOW - 200 * DAY_SECONDS, endedAt: NOW - 195 * DAY_SECONDS, peakDeviationBps: -300 }),
    ];
    const result = computeStability(events, null);
    expect(result).not.toBeNull();
    // The earliest start (NOW - 200d) anchors the span: 10 depeg days / 200 days.
    expect(result!.pegPct).toBeCloseTo(95, 10);
    expect(result!.trackingSpan).toBe("6mo");
  });

  it("keeps wholly unobserved open history unavailable instead of calling it fully depegged", () => {
    const earliestDate = NOW - 100 * DAY_SECONDS;
    const events = [
      makeEvent({
        startedAt: NOW - 100 * DAY_SECONDS,
        endedAt: null, // ongoing, covers entire window
        peakDeviationBps: -5000,
      }),
    ];
    const result = computeStability(events, earliestDate);
    expect(result).not.toBeNull();
    expect(result!.pegPct).toBeNull();
    expect(result!.depeggedNow).toBe(true);
  });

  it("keeps full display history beyond the 4-year PegScore clamp", () => {
    const earliestDate = NOW - 5 * 366 * DAY_SECONDS;
    const result = computeStability([], earliestDate);
    expect(result).not.toBeNull();
    expect(result!.trackingSpan).toBe("5y");
  });

  it("keeps a covered event with a held legacy close out of recovery continuity", () => {
    const startedAt = Date.parse("2026-11-13T17:00:00Z") / 1000;
    const endedAt = Date.parse("2026-11-14T06:00:00Z") / 1000;
    const event = makeEvent({
      pegType: "peggedGOLD", startedAt, endedAt, peakDeviationBps: -180, recoveryPrice: 3_000, closeReason: null,
      admittedCoverage: [{ fromSec: startedAt, toSec: startedAt + 3_600 }],
    });
    expect(computePegStability([event], startedAt - 20 * 86_400, endedAt + 86_400))
      .toMatchObject({ latestClosure: "unknown_closed", currentStreakDays: null });
  });

  it.each([
    ["recovered-primary", null, "recovered", 10],
    ["recovered-dex", 1, "recovered", 10],
    ["recovered-native", 1, "recovered", 10],
    [null, 1, "legacy_recovered", 10],
    [undefined, 1, "legacy_recovered", 10],
    ["coverage-lost-supply", 1, "coverage_lost", null],
    ["superseded-direction", 1, "superseded", null],
    ["orphan-tracking-removed", 1, "orphan", null],
    [null, null, "unknown_closed", null],
  ] as const)("classifies the newest terminal boundary %s before deriving recovery age", (closeReason, recoveryPrice, latestClosure, days) => {
    const older = { ...makeEvent({ startedAt: NOW - 60 * DAY_SECONDS, endedAt: NOW - 50 * DAY_SECONDS, peakDeviationBps: -200 }), recoveryPrice: 1 };
    const latest = makeEvent({ startedAt: NOW - 20 * DAY_SECONDS, endedAt: NOW - 10 * DAY_SECONDS, peakDeviationBps: -300, closeReason: closeReason ?? null, recoveryPrice });
    for (const events of [[older, latest], [latest, older]]) {
      expect(computeStability(events, NOW - 100 * DAY_SECONDS)).toMatchObject({
        currentStreakDays: days, latestClosure, depeggedNow: false,
      });
    }
  });

  it("ignores a disputed terminal boundary when deriving the recorded recovery", () => {
    const recovery = makeEvent({
      startedAt: NOW - 310 * DAY_SECONDS, endedAt: NOW - 300 * DAY_SECONDS,
      peakDeviationBps: -300, closeReason: "recovered-primary",
    });
    const disputed = makeEvent({
      startedAt: NOW - 20 * DAY_SECONDS, endedAt: NOW - 10 * DAY_SECONDS,
      peakDeviationBps: -200, closeReason: null, recoveryPrice: null,
      provenance: { auditVerdict: "disputed" },
    });
    expect(computeStability([recovery, disputed], NOW - 365 * DAY_SECONDS)).toMatchObject({
      latestClosure: "recovered", currentStreakDays: 300, depeggedNow: false,
    });
  });

  it("does not let a disputed recovery row reset the recorded recovery age", () => {
    const recovery = makeEvent({
      startedAt: NOW - 310 * DAY_SECONDS, endedAt: NOW - 300 * DAY_SECONDS,
      peakDeviationBps: -300, closeReason: "recovered-primary",
    });
    const disputed = makeEvent({
      startedAt: NOW - 20 * DAY_SECONDS, endedAt: NOW - 10 * DAY_SECONDS,
      peakDeviationBps: -200, closeReason: "recovered-primary", recoveryPrice: 1,
      provenance: { auditVerdict: "false_positive" },
    });
    expect(computeStability([recovery, disputed], NOW - 365 * DAY_SECONDS)).toMatchObject({
      latestClosure: "recovered", currentStreakDays: 300, depeggedNow: false,
    });
  });

  it("keeps a zero-day recorded recovery separate from open and absent history", () => {
    const recovery = makeEvent({ startedAt: NOW - DAY_SECONDS, endedAt: NOW, peakDeviationBps: -200, closeReason: "recovered-primary" });
    expect(computeStability([recovery], NOW - 10 * DAY_SECONDS)).toMatchObject({
      currentStreakDays: 0, latestClosure: "recovered", depeggedNow: false,
    });
    expect(computeStability([{ ...recovery, endedAt: null }], NOW - 10 * DAY_SECONDS)).toMatchObject({
      currentStreakDays: null, latestClosure: null, depeggedNow: true,
    });
    expect(computeStability([], NOW - 10 * DAY_SECONDS)).toMatchObject({
      currentStreakDays: null, latestClosure: null, depeggedNow: false,
    });
  });
});

describe("computeChartYDomain", () => {
  it("clamps the padded minimum at zero", () => {
    expect(computeChartYDomain([0, 100], false)).toEqual([0, 100 + 100 * 0.15]);
  });
});

describe("mergeSeriesByTimestamp", () => {
  it("sorts unsorted timestamps and keeps rows a single series covers", () => {
    const series = [
      { id: "a", data: [{ ts: 30, v: 3 }, { ts: 10, v: 1 }] },
      { id: "b", data: [{ ts: 20, v: 2 }, { ts: 10, v: 4 }] },
    ];

    expect(mergeSeriesByTimestamp(series, (d) => d.v)).toEqual([
      { ts: 10, a: 1, b: 4 },
      { ts: 20, b: 2 },
      { ts: 30, a: 3 },
    ]);
  });
});

describe("buildAdaptiveMonthlyTicks", () => {
  // Ticks label a UTC data contract, so the expected boundaries are UTC month
  // starts in every viewer timezone.
  const utcMonthStart = (year: number, month: number) => Date.UTC(year, month, 1);

  it("uses every month for ranges under a year", () => {
    const ticks = buildAdaptiveMonthlyTicks(Date.UTC(2026, 0, 15), Date.UTC(2026, 3, 20));
    expect(ticks).toEqual([
      utcMonthStart(2026, 0),
      utcMonthStart(2026, 1),
      utcMonthStart(2026, 2),
      utcMonthStart(2026, 3),
    ]);
  });

  it("still uses every month at exactly one year of span", () => {
    const ticks = buildAdaptiveMonthlyTicks(Date.UTC(2025, 0, 15), Date.UTC(2026, 0, 15));

    expect(ticks).toHaveLength(13);
    expect(ticks[0]).toBe(utcMonthStart(2025, 0));
    expect(ticks[11]).toBe(utcMonthStart(2025, 11));
    expect(ticks[12]).toBe(utcMonthStart(2026, 0));
  });

  it("steps every other month once the span passes one year", () => {
    const ticks = buildAdaptiveMonthlyTicks(Date.UTC(2025, 0, 15), Date.UTC(2026, 1, 20));

    expect(ticks).toEqual([
      utcMonthStart(2025, 0),
      utcMonthStart(2025, 2),
      utcMonthStart(2025, 4),
      utcMonthStart(2025, 6),
      utcMonthStart(2025, 8),
      utcMonthStart(2025, 10),
      utcMonthStart(2026, 0),
    ]);
  });

  it("steps quarterly and snaps to January once the span passes two years", () => {
    const ticks = buildAdaptiveMonthlyTicks(Date.UTC(2024, 5, 15), Date.UTC(2026, 6, 1));

    expect(ticks).toEqual([
      utcMonthStart(2025, 0),
      utcMonthStart(2025, 3),
      utcMonthStart(2025, 6),
      utcMonthStart(2025, 9),
      utcMonthStart(2026, 0),
      utcMonthStart(2026, 3),
      utcMonthStart(2026, 6),
    ]);
  });

  it("snaps multi-year ranges to January ticks", () => {
    const ticks = buildAdaptiveMonthlyTicks(Date.UTC(2021, 4, 15), Date.UTC(2026, 4, 15));
    expect(ticks[0]).toBe(utcMonthStart(2022, 0));
    expect(ticks[1]).toBe(utcMonthStart(2022, 6));
  });

  describe("negative-offset timezone", () => {
    let originalTz: string | undefined;

    beforeEach(() => {
      originalTz = process.env.TZ;
      process.env.TZ = "America/New_York";
    });

    afterEach(() => {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    it("keeps a January tick in January for a negative-offset viewer", () => {
      const ticks = buildAdaptiveMonthlyTicks(Date.UTC(2025, 0, 15), Date.UTC(2026, 1, 20));
      expect(new Date(ticks[0]!).getUTCMonth()).toBe(0);
      expect(new Date(ticks[0]!).getUTCFullYear()).toBe(2025);
    });
  });
});

describe("niceTicks", () => {
  it("labels only in-domain ticks when the domain must stay exact", () => {
    const result = niceTicks(0, 322.7e9, { kind: "currency", extend: false });
    expect(result.domain).toEqual([0, 322.7e9]);
    expect(result.ticks).toEqual([0, 100e9, 200e9, 300e9]);
  });

  it("never extends a non-negative series below zero or a share past 100", () => {
    expect(niceTicks(0.2, 9.7, { kind: "percent" }).domain[0]).toBeGreaterThanOrEqual(0);
    const share = niceTicks(12, 97, { kind: "percent" });
    expect(share.domain[1]).toBe(100);
    expect(Math.max(...share.ticks)).toBeLessThanOrEqual(100);
  });

  it("handles negative and sign-crossing ranges", () => {
    const result = niceTicks(-3.2e9, 4.1e9, { kind: "currency" });
    expect(result.ticks).toContain(0);
    expect(result.domain[0]).toBeLessThanOrEqual(-3.2e9);
    expect(result.domain[1]).toBeGreaterThanOrEqual(4.1e9);
  });

  it("opens a window around a flat series", () => {
    expect(niceTicks(0, 0).ticks).toEqual([0, 0.25, 0.5, 0.75, 1]);
    const flat = niceTicks(5, 5);
    expect(flat.ticks.length).toBeGreaterThanOrEqual(2);
    expect(flat.domain[0]).toBeLessThan(5);
    expect(flat.domain[1]).toBeGreaterThan(5);
  });

  it("returns no ticks for non-finite input", () => {
    expect(niceTicks(Number.NaN, 5).ticks).toEqual([]);
    expect(niceTicks(0, Number.POSITIVE_INFINITY).ticks).toEqual([]);
  });
});

describe("niceTicksForValues", () => {
  it("ignores unavailable values rather than reading them as zero", () => {
    expect(niceTicksForValues([null, 40, undefined, Number.NaN, 60]).domain[0]).toBeGreaterThan(0);
    expect(niceTicksForValues([null, undefined]).ticks).toEqual([]);
  });

  it("pulls zero in on request", () => {
    expect(niceTicksForValues([40, 60], { includeZero: true }).ticks[0]).toBe(0);
  });
});

describe("logTicks", () => {
  it("uses powers of ten across wide ranges", () => {
    const result = logTicks(3e6, 2.4e11);
    expect(result.ticks).toEqual([1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12]);
    expect(result.domain).toEqual([1e6, 1e12]);
  });

  it("adds 2× and 5× marks inside narrow ranges", () => {
    expect(logTicks(150, 4000).ticks).toEqual([100, 200, 500, 1000, 2000, 5000, 10000]);
  });

  it("returns no ticks for non-positive bounds", () => {
    expect(logTicks(0, 100).ticks).toEqual([]);
    expect(logTicks(-1, 100).ticks).toEqual([]);
  });
});

describe("niceTimeTicks", () => {
  it("returns no ticks for an empty or invalid window", () => {
    expect(niceTimeTicks(5, 5).ticks).toEqual([]);
    expect(niceTimeTicks(Number.NaN, 5).ticks).toEqual([]);
  });
});

describe("tick labels", () => {
  const labels = (min: number, max: number, format: (value: number) => string) =>
    niceTicks(min, max, { kind: "currency" }).ticks.map(format);

  it("labels 2.5 steps exactly and never collapses distinct ticks", () => {
    expect(labels(0, 9.1e6, formatCurrencyTick)).toEqual(["$0", "$2.5M", "$5M", "$7.5M", "$10M"]);
    expect(labels(0, 1.1e9, formatCurrencyTick)).toEqual(["$0", "$250M", "$500M", "$750M", "$1B", "$1.25B"]);
    expect(labels(0, 2.4e3, formatCurrencyTick)).toEqual(["$0", "$500", "$1K", "$1.5K", "$2K", "$2.5K"]);
  });
});

describe("formatRangeTickDate", () => {
  const timestamp = Date.UTC(2026, 3, 22, 12);

  it("uses day-level labels for 7d and 30d ranges", () => {
    expect(formatRangeTickDate(timestamp, "7d")).toBe("Apr 22");
    expect(formatRangeTickDate(timestamp, "30d")).toBe("Apr 22");
  });

  it("keeps month-oriented labels for longer ranges", () => {
    expect(formatRangeTickDate(timestamp, "90d")).toBe("Apr '26");
    expect(formatRangeTickDate(timestamp, "1y")).toBe("Apr '26");
    expect(formatRangeTickDate(timestamp, "all")).toBe("Apr '26");
  });
});
