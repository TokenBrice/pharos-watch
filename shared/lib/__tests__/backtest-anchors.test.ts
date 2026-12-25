import { describe, expect, it } from "vitest";
import { DAY_SECONDS } from "../time-constants";
import {
  BACKTEST_ANCHORS, BACKTEST_LOOKBACK_DAYS, BACKTEST_NEGATIVE_CONTROLS, DEWS_CLOCKED_HISTORY_START_SEC, DEWS_HISTORY_START_SEC, backtestEra,
} from "../backtest-anchors";
import { evaluateBacktestWindow } from "../backtest-window";

function firstRequiredMidnight(windowStart: number): number {
  return Math.ceil(windowStart / DAY_SECONDS) * DAY_SECONDS;
}

describe("backtest anchor fixture", () => {
  it("keeps every anchor lookback inside retained DEWS history", () => {
    expect(BACKTEST_ANCHORS.length).toBeGreaterThan(0);
    for (const anchor of BACKTEST_ANCHORS) {
      const windowStart = anchor.onsetAt - BACKTEST_LOOKBACK_DAYS * DAY_SECONDS;
      expect(
        firstRequiredMidnight(windowStart),
        `${anchor.stablecoinId} requires daily history before stress_signal_history begins`,
      ).toBeGreaterThanOrEqual(DEWS_HISTORY_START_SEC);
    }
  });

  it("keeps the calm cohort on whole days with recorded clocks", () => {
    expect(new Set(BACKTEST_NEGATIVE_CONTROLS.map((control) => control.stablecoinId)).size).toBe(6);
    for (const { windowStart, windowEnd } of BACKTEST_NEGATIVE_CONTROLS) {
      expect([windowStart % DAY_SECONDS, (windowEnd - windowStart) / DAY_SECONDS]).toEqual([0, 14]);
      expect(backtestEra(windowStart, windowEnd)).toBe("post-0325");
    }
  });

  it.each([
    ["pre-0325 day", -1, null, "available", 1],
    ["clock lost after activation", 0, null, "unavailable", 0],
    ["clock outside its day", -1, DAY_SECONDS, "unavailable", 0],
  ])("bounds a prior day by date alone only when its clock never existed: %s", (_label, offset, clock, availability, boundedDays) => {
    const day = DEWS_CLOCKED_HISTORY_START_SEC + offset * DAY_SECONDS;
    const row = { snapshot_date: day, score: 40, band: "ALERT", observed_at: clock && day + clock };
    const window = [[row], day, day + DAY_SECONDS] as const;
    expect(evaluateBacktestWindow(...window, "prior-day-bounded")).toMatchObject({ evaluation: { availability }, boundedDays });
    expect(evaluateBacktestWindow(...window).evaluation.availability).toBe("unavailable");
  });

  it.each([
    [{}, 97], [{ max_observed_at: DAY_SECONDS }, null], [{ max_observed_at: -1 }, null], [{ max_observed_at: null }, null],
    [{ max_score: Infinity }, null], [{ max_band: "PANIC" }, null], [{ sample_count: 0 }, null], [{ sample_count: 1.5 }, null],
  ])("admits a sealed day's peak only on the peak's own evidence: %o", (change, priorDayPeakScore) => {
    const row = { snapshot_date: 0, score: 12, band: "CALM", observed_at: 60, max_score: 97, max_band: "DANGER", max_observed_at: 90, sample_count: 2 };
    expect(evaluateBacktestWindow([{ ...row, ...change }], 0, DAY_SECONDS))
      .toMatchObject({ evaluation: { availability: "available" }, priorDayPeakScore });
  });

  it("keeps anchor metadata coherent", () => {
    for (const anchor of BACKTEST_ANCHORS) {
      expect(anchor.onsetAt).toBeGreaterThanOrEqual(DEWS_HISTORY_START_SEC);
      expect(anchor.resolvedAt == null || anchor.resolvedAt > anchor.onsetAt).toBe(true);
      expect(anchor.peakAbsBps).toBeGreaterThanOrEqual(200);
    }
  });
});
