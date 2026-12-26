import { describe, expect, it } from "vitest";
import { computeStressBacktest as backtest, parseStressEventsInput as parse, STRESS_ANCHORS } from "../maintenance/backtest-stress-signals";
import {
  cli, day, dewsInput, emptyWranglerRows, eventInput, nullClockInput, syntheticReport, wranglerRows,
} from "./helpers/offline-validation-fixtures";

describe("offline CLIs", () => {
  it("help/usage", () => {
    for (const name of ["audit-source-independence", "backtest-stress-signals"]) {
      const help = cli(name, "--help");
      expect([help.status, help.stdout.includes("Usage:")]).toEqual([0, true]);
      expect(cli(name, "--bogus").status).toBe(2);
    }
  });

  it("source report", () => {
    const r = syntheticReport();
    expect(r.summary).toMatchObject({ activeWithoutLiveReserveConfig: 1, independentConfiguredLiveCount: 1, sharedAdapterFamilyCount: 0 });
    expect(r.adapterFamilies[0]).toMatchObject({ adapter: "erc4626-single-asset", sharedAdapter: false });
  });

  it("wrangler rows", () => {
    const wrapped = parse(wranglerRows);
    expect(wrapped.dews).toHaveLength(1);
    expect(wrapped.depegEvents).toBeNull();
    expect(() => parse(emptyWranglerRows)).toThrow("no depeg_events or DEWS rows");
  });

  it("backtest edges", () => {
    const missing = backtest(parse(dewsInput));
    expect(missing.anchors[0]).toMatchObject({ eventMatched: null, dews: { leadTimeDays: 3 } });
    expect(missing.summary).toMatchObject({ depegEventMatchedAnchors: null, negativeControlFalsePositiveEvents: null });
    expect(backtest(parse(eventInput)).anchors[0]?.eventMatched).toBe(true);
    const nullClock = backtest(parse(nullClockInput));
    expect(nullClock.summary.skippedMissingClockRows).toBe(1);
    expect(nullClock.anchors[0]?.dews).toMatchObject({ detected: null, alertDays: 0 });
    // A summary counts as a full day only against that day's published runs.
    for (const [day_runs, detected] of [[48, true], [49, null], [undefined, null]] as const) {
      const rows = dewsInput.dews.map((row) => ({ ...row, sample_count: 48, day_runs }));
      expect(backtest(parse({ dews: rows })).anchors[0]?.dews.detected).toBe(detected);
    }
  });

  it.each([[null, true, 14, 0], ["not-a-clock", null, 13, 1]])("bounds an absent clock but rejects a malformed one: %s", (clock, detected, boundedDays, rejected) => {
    const usr = STRESS_ANCHORS.find(({ id }) => id === "usr-resolv-2026")!;
    const dews = Array.from({ length: 14 }, (_, index) => ({
      stablecoin_id: usr.stablecoinId, snapshot_date: usr.onsetAt - (index + 1) * day, band: "ALERT", observed_at: index ? null : clock,
    }));
    expect(backtest(parse({ dews }), [usr], [], "prior-day-bounded"))
      .toMatchObject({ priorDayBounded: [{ detected, boundedDays }], summary: { rejectedMalformedClockRows: rejected } });
  });
});
