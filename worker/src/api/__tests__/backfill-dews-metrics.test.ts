import { afterEach, describe, expect, it, vi } from "vitest";
import { makeApiRequest, makeApiUrl, readJsonResponse, stubCryptoForAuth } from "../../test-helpers/__shared/auth";
import { handleBackfillDEWS } from "../backfill-dews";
import { BACKTEST_ANCHORS, type BacktestNegativeControl } from "@shared/lib/backtest-anchors";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type * as BacktestAnchors from "@shared/lib/backtest-anchors";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@shared/types/cloudflare-runtime";

const { controls } = vi.hoisted(() => ({ controls: [] as BacktestNegativeControl[] }));
vi.mock("@shared/lib/backtest-anchors", async (importOriginal) => ({
  ...(await importOriginal<typeof BacktestAnchors>()),
  BACKTEST_NEGATIVE_CONTROLS: controls,
}));

stubCryptoForAuth();

const DAY = 86_400;
const [first, second] = BACKTEST_ANCHORS;
const dayOf = (t: number) => Math.floor(t / DAY) * DAY;

type Metrics = {
  precision: number | null;
  falsePositiveDays: number | null;
  falseNegativeIncidents: number;
  leadTimeDaysP50: number | null;
  leadTimeDaysP90: number | null;
  alertChurn: object;
  cohortMetrics: { byPegType: Record<string, { recall: number | null }>; evaluableNegativeControlCount: number; observedNegativeControlDays: number };
  perAnchor: { onsetAt: number }[];
  priorDayBounded?: { perAnchor: unknown[] };
  negativeControls: unknown[];
};

function seedWindow(sqlite: DatabaseSync, stablecoinId: string, start: number, end: number, alertDay?: number) {
  const insert = sqlite.prepare("INSERT INTO stress_signal_history (stablecoin_id, snapshot_date, score, band, signals_json, observed_at) VALUES (?, ?, ?, ?, '{}', ?)");
  for (let day = Math.ceil(start / DAY) * DAY; day <= end; day += DAY) {
    insert.run(stablecoinId, day, day === alertDay ? 67 : 0, day === alertDay ? "WARNING" : "CALM", day);
  }
}

const seedAnchor = (sqlite: DatabaseSync, a: (typeof BACKTEST_ANCHORS)[number], alertDay?: number) =>
  seedWindow(sqlite, a.stablecoinId, a.onsetAt - 14 * DAY, a.onsetAt, alertDay);

async function readMetrics(db: D1Database, clockMode?: string, status = 200) {
  const request = makeApiRequest(`/api/backfill-dews?mode=backtest-metrics${clockMode ? `&clock-mode=${clockMode}` : ""}`, { adminKey: "secret" });
  return readJsonResponse<Metrics>(await handleBackfillDEWS({ db, url: makeApiUrl(request.url), trustedAdmin: true, request }), status);
}

afterEach(() => { controls.length = 0; });

const sqliteFixtures = createLatestSchemaFixtureTracker();
afterEach(sqliteFixtures.closeAll);

describe("GET /api/backfill-dews?mode=backtest-metrics", () => {
  it("keeps retained calibration scores immutable across the TVL-basis release", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const snapshotDate = dayOf(first.onsetAt) - 3 * DAY;
    seedAnchor(sqlite, first, snapshotDate);
    const before = sqlite.prepare("SELECT * FROM stress_signal_history").all();
    const body = await readMetrics(db);
    expect(body.perAnchor.find((row) => row.onsetAt === first.onsetAt)).toMatchObject({
      detected: true, leadTimeDays: (first.onsetAt - snapshotDate) / DAY,
    });
    expect(sqlite.prepare("SELECT * FROM stress_signal_history").all()).toEqual(before);
  });
  it("scores complete observed windows, excludes absent anchors, and does not fabricate no-control precision", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const firstAlertDay = dayOf(first.onsetAt) - 3 * DAY;
    const secondAlertDay = dayOf(second.onsetAt) - 5 * DAY;
    seedAnchor(sqlite, first, firstAlertDay);
    seedAnchor(sqlite, second, secondAlertDay);
    const body = await readMetrics(db);
    expect(body).toMatchObject({
      detectionRate: 1, recall: 1, evaluableAnchors: 2, excludedAnchors: BACKTEST_ANCHORS.length - 2,
      falseNegativeIncidents: 0, precision: null, falsePositiveDays: null,
      precisionUnavailableReason: "no-observed-negative-control-exposure",
      granularity: "daily", dataSource: "stress_signal_history",
    });
    const leadTimes = [(first.onsetAt - firstAlertDay) / DAY, (second.onsetAt - secondAlertDay) / DAY];
    expect(body.leadTimeDaysP50).toBe(leadTimes[0]);
    expect(body.leadTimeDaysP90).toBe(leadTimes[1]);
    expect(body.alertChurn).toEqual({ averageAlertDaysPerAnchor: 1, bandTransitions: 0 });
    expect(body.cohortMetrics.byPegType.peggedUSD).toMatchObject({ evaluableAnchors: 2, detected: 2, recall: 1 });
    expect(body.perAnchor[0]).toMatchObject({
      detected: true, leadTimeDays: leadTimes[0], firstAlertBand: "WARNING",
      evaluation: { availability: "available", observedDays: 14, expectedDays: 13, reasons: [] },
    });
    expect(body.perAnchor).toHaveLength(BACKTEST_ANCHORS.length);
  });

  it("uses recorded generation clocks for cutoff eligibility and lead time, leaving legacy clocks unknown", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const alertDay = dayOf(first.onsetAt) - 3 * DAY;
    const setRow = sqlite.prepare("UPDATE stress_signal_history SET observed_at = ?, band = ?, score = ? WHERE stablecoin_id = ? AND snapshot_date = ?");
    seedAnchor(sqlite, first, alertDay);
    seedAnchor(sqlite, second);
    setRow.run(alertDay + 7_200, "WARNING", 67, first.stablecoinId, alertDay);
    // The onset day's row is resealed after the onset: it is neither scored nor a coverage gap.
    setRow.run(first.onsetAt + 1, "DANGER", 90, first.stablecoinId, dayOf(first.onsetAt));
    // A causal onset-day row is scored with its own lead time.
    setRow.run(second.onsetAt - 3_600, "WARNING", 67, second.stablecoinId, dayOf(second.onsetAt));
    const complete = (await readMetrics(db)).perAnchor;
    expect(complete[0]).toMatchObject({
      detected: true, leadTimeDays: (first.onsetAt - alertDay - 7_200) / DAY, alertDays: 1, firstAlertBand: "WARNING",
      evaluation: { availability: "available", observedDays: 13, expectedDays: 13, reasons: [] },
    });
    expect(complete[1]).toMatchObject({
      detected: true, leadTimeDays: 3_600 / DAY, alertDays: 1,
      evaluation: { availability: "available", observedDays: 14, expectedDays: 13 },
    });
    // Prior full days still require causal clocks.
    sqlite.prepare("UPDATE stress_signal_history SET observed_at = NULL WHERE snapshot_date = ?").run(alertDay);
    setRow.run(first.onsetAt + 1, "CALM", 0, first.stablecoinId, alertDay - DAY);
    expect((await readMetrics(db)).perAnchor[0]).toMatchObject({
      detected: null, leadTimeDays: null, alertDays: 0,
      evaluation: { availability: "partial", observedDays: 11, reasons: ["observation-clock-outside-day", "observation-clock-unavailable"] },
    });
  });

  it("scores the onset day on its first recorded alert, never on a later close or peak", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const onsetDay = dayOf(second.onsetAt);
    seedAnchor(sqlite, second);
    // Ten runs a day at nine clocks: two share a second, and an older Worker's run has no ledger row.
    sqlite.exec(`UPDATE stress_signal_history SET max_score = 20, max_band = 'WATCH', max_observed_at = observed_at, sample_count = 10;
      WITH RECURSIVE run(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM run WHERE n < 9)
      INSERT INTO surface_publication_generations (surface, generation_id, started_at, state)
        SELECT 'dews', 'dews:' || (snapshot_date + n), snapshot_date + n, 'published' FROM stress_signal_history, run;
      WITH RECURSIVE run(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM run WHERE n < 9)
      INSERT INTO stress_signal_history_generations SELECT snapshot_date, n, snapshot_date + MIN(n, 8), 'digest' || n FROM stress_signal_history, run;`);
    sqlite.prepare(`UPDATE stress_signal_history SET score = 90, band = 'DANGER', observed_at = ?1 + 60, max_score = 95, max_band = 'DANGER',
      max_observed_at = ?1 + 30, first_alert_at = ?1 - 3600, first_alert_band = 'ALERT', sample_count = 11 WHERE snapshot_date = ?2`).run(second.onsetAt, onsetDay);
    expect((await readMetrics(db)).perAnchor[1]).toMatchObject({
      detected: true, leadTimeDays: 3_600 / DAY, firstAlertBand: "ALERT", alertDays: 1, priorDayPeakScore: 20,
    });
    // An alert first recorded after the onset leaves the day unscored.
    sqlite.prepare("UPDATE stress_signal_history SET first_alert_at = ? WHERE snapshot_date = ?").run(second.onsetAt + 1, onsetDay);
    expect((await readMetrics(db)).perAnchor[1]).toMatchObject({ detected: false, alertDays: 0, priorDayPeakScore: 20 });
    // A run without the coin, or an unknown summary, leaves the day partly observed: a miss is not proven.
    for (const samples of [9, null]) {
      sqlite.prepare("UPDATE stress_signal_history SET sample_count = ? WHERE snapshot_date = ?").run(samples, onsetDay - DAY);
      expect((await readMetrics(db)).perAnchor[1]).toMatchObject({
        detected: null, priorDayPeakScore: null,
        evaluation: { availability: "partial", observedDays: 13, expectedDays: 13, reasons: ["partly-observed-day"] },
      });
    }
  });

  it("reports date-bounded pre-0325 days only on request and apart from strict metrics", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const onsetDay = dayOf(first.onsetAt);
    seedAnchor(sqlite, first, onsetDay - 3 * DAY);
    sqlite.exec("UPDATE stress_signal_history SET observed_at = NULL");
    sqlite.prepare("UPDATE stress_signal_history SET band = 'DANGER' WHERE snapshot_date = ?").run(onsetDay);
    const strict = await readMetrics(db);
    expect(strict).toMatchObject({ evaluableAnchors: 0, recall: null });
    const { priorDayBounded, ...rest } = await readMetrics(db, "prior-day-bounded");
    expect(rest).toEqual(strict);
    expect(priorDayBounded).toMatchObject({ evaluableAnchors: 1, detectionRate: 1 });
    expect(priorDayBounded!.perAnchor[0]).toMatchObject({
      detected: true, leadTimeDaysMin: (first.onsetAt - onsetDay + 2 * DAY) / DAY, alertDays: 1, boundedDays: 13,
    });
    await readMetrics(db, "loose", 400);
  });

  it("leaves empty history unavailable rather than counting missing anchors as false negatives", async () => {
    const { db } = sqliteFixtures.open();
    const body = await readMetrics(db);
    expect(body).toMatchObject({
      detectionRate: null, recall: null, evaluableAnchors: 0, excludedAnchors: BACKTEST_ANCHORS.length,
      falseNegativeIncidents: 0, precision: null, falsePositiveDays: null,
      leadTimeDaysP50: null, leadTimeDaysP90: null,
      alertChurn: { averageAlertDaysPerAnchor: null, bandTransitions: null },
    });
    for (const row of body.perAnchor) {
      expect(row).toMatchObject({
        detected: null, leadTimeDays: null,
        evaluation: { availability: "unavailable", observedDays: 0, reasons: ["history-unavailable"] },
      });
    }
    expect(body.cohortMetrics.byPegType.peggedUSD.recall).toBeNull();
  });

  it.each(["CALM", "ALERT"])("keeps a partial %s window unevaluable even when an alert was observed", async (band) => {
    const { sqlite, db } = sqliteFixtures.open();
    const day = dayOf(first.onsetAt);
    sqlite.prepare("INSERT INTO stress_signal_history (stablecoin_id, snapshot_date, score, band, signals_json, observed_at) VALUES (?, ?, 40, ?, '{}', ?)")
      .run(first.stablecoinId, day, band, day);
    const body = await readMetrics(db);
    expect(body).toMatchObject({ recall: null, evaluableAnchors: 0, partialAnchors: 1, falseNegativeIncidents: 0 });
    expect(body.perAnchor[0]).toMatchObject({
      detected: null, leadTimeDays: null, alertDays: band === "ALERT" ? 1 : 0,
      evaluation: { availability: "partial", observedDays: 1, expectedDays: 13, reasons: ["incomplete-daily-history"] },
    });
  });

  it("counts a fully observed calm window as a real false negative and rejects malformed observations", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    seedAnchor(sqlite, first);
    expect(await readMetrics(db)).toMatchObject({
      detectionRate: 0, recall: 0, evaluableAnchors: 1, falseNegativeIncidents: 1,
      alertChurn: { averageAlertDaysPerAnchor: 0, bandTransitions: 0 },
    });
    const day = dayOf(first.onsetAt) - DAY;
    sqlite.prepare("UPDATE stress_signal_history SET band = 'unknown' WHERE stablecoin_id = ? AND snapshot_date = ?").run(first.stablecoinId, day);
    const body = await readMetrics(db);
    expect(body.perAnchor[0]).toMatchObject({ detected: null, evaluation: { availability: "partial", observedDays: 13 } });
    expect(body.falseNegativeIncidents).toBe(0);
  });

  it("requires full control exposure, preserves observed zero, and counts observed false-positive days", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const start = dayOf(first.onsetAt) + 30 * DAY;
    controls.push({ stablecoinId: first.stablecoinId, windowStart: start, windowEnd: start + 2 * DAY,
      description: "Test-only control", verificationNote: "Synthetic fixture", sourceUrls: [] });
    // In-place band edits below stand in for same-clock rewrites; keep their recorded clocks.
    sqlite.exec("DROP TRIGGER trg_stress_signal_history_observed_at_rollback_guard");
    seedAnchor(sqlite, first, start - 31 * DAY);
    for (const observed of [0, 1, 3]) {
      if (observed === 1) seedWindow(sqlite, first.stablecoinId, start, start);
      if (observed === 3) seedWindow(sqlite, first.stablecoinId, start + DAY, start + 2 * DAY);
      const body = await readMetrics(db);
      expect(body.falsePositiveDays).toBe(observed === 3 ? 0 : null);
      expect(body.precision).toBe(observed === 3 ? 1 : null);
      expect(body.negativeControls[0]).toMatchObject({
        falsePositiveDays: observed === 3 ? 0 : null,
        evaluation: { observedDays: observed, expectedDays: 2 },
      });
      expect(body.cohortMetrics.observedNegativeControlDays).toBe(observed === 3 ? 3 : 0);
      if (observed === 1) {
        sqlite.prepare("UPDATE stress_signal_history SET band = 'ALERT', score = 40 WHERE snapshot_date = ?").run(start);
        expect(await readMetrics(db)).toMatchObject({ falsePositiveDays: null, precision: null });
        sqlite.prepare("UPDATE stress_signal_history SET band = 'CALM', score = 0 WHERE snapshot_date = ?").run(start);
      }
    }
    sqlite.prepare("UPDATE stress_signal_history SET band = 'ALERT', score = 40 WHERE snapshot_date = ?").run(start + DAY);
    const body = await readMetrics(db);
    expect(body).toMatchObject({ falsePositiveDays: 1, precision: 0.5, precisionUnavailableReason: null });
    expect(body.cohortMetrics.evaluableNegativeControlCount).toBe(1);
    sqlite.prepare("UPDATE stress_signal_history SET band = 'CALM', score = 0").run();
    expect(await readMetrics(db)).toMatchObject({
      falsePositiveDays: 0, precision: null, precisionUnavailableReason: "no-positive-outcomes",
      falseNegativeIncidents: 1,
    });
  });
});
