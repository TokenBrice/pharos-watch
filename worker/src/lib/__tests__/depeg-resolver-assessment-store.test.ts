import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DDR_METHODOLOGY_VERSION,
  DDR_METHODOLOGY_VERSION_LABEL,
  DDR_METHODOLOGY_CHANGELOG_PATH,
} from "@shared/lib/methodology-versions/depeg-resolver.generated";
import { DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC } from "@shared/lib/methodology-versions/depeg-resolver-constants";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  type DdrDiagnosticAssessmentRow,
  type DdrDiagnosticAssessmentSnapshot,
  writeDepegResolverAssessments,
} from "../depeg-resolver-assessment-store";
import { withSqliteD1, insertLiveEvent, sealPublicFixture, insertPredictionErratum } from "./depeg-resolver-ddrv2-store.test-support";
import { ensureCanonicalIncidents } from "../depeg-resolver-incident-store";
import { summarizeDdrrRows } from "@shared/lib/depeg-resolver-review";
import { MethodologyEnvelopeSchema } from "@shared/types/methodology-envelope";
import { DdrrResponseOpenApiSchema, type DdrrRow } from "@shared/types/depeg-resolver-review";
import { loadPredictionErrata, type LoadPredictionErrataFilters } from "../depeg-resolver-errata-store";
import { buildDdrMethodologyEnvelope } from "../depeg-resolver-methodology";
import { buildDdrrResponseEnvelope } from "../depeg-resolver-review-response";
import { assertHash, assertLockMetadata, assertNonEmpty, assertNonNegativeInteger, assertPositiveInteger } from "../depeg-resolver-store-validators";

const baseRow: DdrDiagnosticAssessmentRow = {
  stablecoinId: "lusd-liquity",
  symbol: "LUSD",
  name: "Liquity USD",
  pegCurrency: "USD",
  governance: "decentralized",
  status: null,
  eventId: 42,
  startedAt: 1_000_000,
  ageSec: 25 * 3600,
  direction: "below",
  peakDeviationBps: -300,
  currentDeviationBps: -250,
  resolution: {
    tier: "at_risk",
    factors: [
      {
        code: "R3_no_supply_anomaly",
        kind: "anchor",
        severity: "strong",
        label: "No supply anomaly",
      },
    ],
  },
  duration: {
    suppressed: false,
    suppressedReason: null,
    stratum: "below · moderate · robust · USD",
    medianSec: 7200,
    iqrSec: [3600, 14_400],
    ageStatus: "ordinary",
    horizons: [
      {
        horizon: "6h",
        state: "thin_support",
        probability: 0.5,
        probabilityDisplay: "35-65%",
        probabilityInterval: { lower: 0.35, upper: 0.65 },
        rawAtRisk: 12,
        uniqueCoins: 6,
        intervalClosures: 6,
        intervalNonClosures: 6,
      },
    ],
  },
  relatedContext: {
    dewsBand: null,
    dewsScore: null,
    liquidityScore: null,
    safetyGrade: null,
    safetyScore: null,
    supplyChange7dPct: null,
    supplyChange30dPct: null,
    mintSurge: null,
  },
} as DdrDiagnosticAssessmentRow;

function snapshot(
  rows: unknown[],
  overrides: Partial<DdrDiagnosticAssessmentSnapshot["_meta"]> = {},
): DdrDiagnosticAssessmentSnapshot {
  return {
    _meta: {
      dataAsOf: 2_000_000,
      modelAsOf: 2_000_000,
      computedAt: 2_000_000,
      expiresAt: 2_001_800,
      degraded: false,
      degradedReason: null,
      publicWarning: "warning",
      resolutionRubricVersion: "resolution-rubric-v1",
      durationModelVersion: "duration-landmark-v1",
      incidentGroupingVersion: "incident-group-v1",
      supportRulesVersion: "support-rules-v1",
      lineage: null,
      ...overrides,
    },
    rows,
    methodology: {
      version: DDR_METHODOLOGY_VERSION,
      versionLabel: DDR_METHODOLOGY_VERSION_LABEL,
      currentVersion: DDR_METHODOLOGY_VERSION,
      currentVersionLabel: DDR_METHODOLOGY_VERSION_LABEL,
      changelogPath: "/methodology/depeg-resolver-changelog/",
      asOf: 2_000_000,
      isCurrent: true,
    },
  };
}

const fixtures = createLatestSchemaFixtureTracker();

describe("writeDepegResolverAssessments", () => {
  afterEach(() => {
    fixtures.closeAll();
    vi.restoreAllMocks();
  });

  it("covers each persisted column once and updates exactly the mutable latest columns", async () => {
    const { db, sqlite } = fixtures.open();
    const prepare = vi.spyOn(db, "prepare");
    await writeDepegResolverAssessments(db, snapshot([baseRow]));
    const sql = prepare.mock.calls.map(([query]) => query).find((query) => query.includes("ON CONFLICT"))!;
    const columns = sql.match(/\(([^)]+)\)\s+VALUES/)![1].split(",").map((column) => column.trim());
    const schemaColumns = sqlite.prepare("PRAGMA table_info(depeg_resolver_assessments)").all()
      .map((row) => String(row.name)).filter((column) => column !== "id");
    expect(new Set(columns).size).toBe(columns.length);
    expect(columns).toEqual(schemaColumns);
    expect(sql.match(/\?/g)).toHaveLength(schemaColumns.length);
    const assignments = sql.split("DO UPDATE SET")[1].trim().split(/,\s*/);
    expect(assignments).toEqual(schemaColumns
      .filter((column) => !["event_id", "checkpoint", "methodology_version", "created_at"].includes(column))
      .map((column) => `${column} = excluded.${column}`));
  });

  it("persists threshold checkpoints immutably while updating latest median and IQR values", async () => {
    const { db, sqlite } = fixtures.open();
    const clock = vi.spyOn(Date, "now").mockReturnValue(2_000_000_000);
    const rowsForEvent = sqlite.prepare(
      "SELECT * FROM depeg_resolver_assessments WHERE event_id = ? AND methodology_version = ? ORDER BY checkpoint",
    );

    expect(await writeDepegResolverAssessments(db, snapshot([baseRow]))).toBe(5);
    const firstRows = rowsForEvent.all(baseRow.eventId, DDR_METHODOLOGY_VERSION);
    expect(firstRows.map((row) => row.checkpoint)).toEqual([
      "age_1h", "age_24h", "age_6h", "first", "latest",
    ]);
    for (const row of firstRows) {
      expect(row).toMatchObject({
        event_id: baseRow.eventId,
        stablecoin_id: baseRow.stablecoinId,
        symbol: baseRow.symbol,
        name: baseRow.name,
        peg_currency: baseRow.pegCurrency,
        governance: baseRow.governance,
        direction: baseRow.direction,
        started_at: baseRow.startedAt,
        assessed_at: 2_000_000,
        event_age_sec: 25 * 3600,
        checkpoint: row.checkpoint,
        methodology_version: DDR_METHODOLOGY_VERSION,
        methodology_version_label: DDR_METHODOLOGY_VERSION_LABEL,
        resolution_rubric_version: "resolution-rubric-v1",
        duration_model_version: "duration-landmark-v1",
        incident_grouping_version: "incident-group-v1",
        support_rules_version: "support-rules-v1",
        resolution_tier: "at_risk",
        duration_suppressed: 0,
        duration_suppressed_reason: null,
        median_remaining_sec: 7200,
        iqr_low_remaining_sec: 3600,
        iqr_high_remaining_sec: 14_400,
        stratum: baseRow.duration.stratum,
        horizons_json: JSON.stringify(baseRow.duration.horizons),
        factors_json: JSON.stringify(baseRow.resolution.factors),
        row_json: JSON.stringify(baseRow),
        created_at: 2_000_000,
        updated_at: 2_000_000,
      });
    }

    const updatedRow: DdrDiagnosticAssessmentRow = {
      ...baseRow,
      ageSec: 26 * 3600,
      duration: { ...baseRow.duration, medianSec: 1111, iqrSec: [333, 2222] },
    };
    clock.mockReturnValue(2_003_600_000);
    expect(await writeDepegResolverAssessments(
      db, snapshot([updatedRow], { computedAt: 2_003_600 }),
    )).toBe(1);

    const secondRows = rowsForEvent.all(baseRow.eventId, DDR_METHODOLOGY_VERSION);
    expect(secondRows.filter((row) => row.checkpoint !== "latest"))
      .toEqual(firstRows.filter((row) => row.checkpoint !== "latest"));
    expect(secondRows.find((row) => row.checkpoint === "latest")).toMatchObject({
      assessed_at: 2_003_600,
      event_age_sec: 26 * 3600,
      median_remaining_sec: 1111,
      iqr_low_remaining_sec: 333,
      iqr_high_remaining_sec: 2222,
      row_json: JSON.stringify(updatedRow),
      created_at: 2_000_000,
      updated_at: 2_003_600,
    });
  });

  it("skips degraded and empty snapshots", async () => {
    const db = mockD1([{ match: "depeg_resolver_assessments", rows: [] }]);

    expect(await writeDepegResolverAssessments(db, snapshot([], { degraded: false }))).toBe(0);
    expect(await writeDepegResolverAssessments(db, snapshot([baseRow], { degraded: true }))).toBe(0);
    expect(db.getHistory()).toHaveLength(0);
  });

  it.each([
    ["malformed", { stablecoinId: "bad", symbol: "BAD" }],
    ["unserializable", { stablecoinId: "bad", symbol: "BAD", value: 1n }],
  ])("quarantines %s rows without aborting conforming checkpoint writes", async (_kind, malformedRow) => {
    const { db, sqlite } = fixtures.open();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await writeDepegResolverAssessments(db, snapshot([malformedRow, baseRow]))).toBe(5);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare(
      "SELECT checkpoint, event_id, stablecoin_id FROM depeg_resolver_assessments ORDER BY checkpoint",
    ).all()).toEqual(
      ["age_1h", "age_24h", "age_6h", "first", "latest"].map((checkpoint) => ({
        checkpoint, event_id: baseRow.eventId, stablecoin_id: baseRow.stablecoinId,
      })),
    );
  });
});

describe("DDR store input rejection", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid positive integer %s before persistence", (value) => {
      expect(() => assertPositiveInteger(value, "eventId")).toThrow("eventId must be a positive safe integer");
    },
  );
  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid non-negative integer %s", (value) => {
    expect(() => assertNonNegativeInteger(value, "deferrals")).toThrow("deferrals must be a non-negative safe integer");
  });
  it("rejects blank identities and non-canonical hashes", () => {
    expect(() => assertNonEmpty(" \n ", "runId")).toThrow("runId must be non-empty");
    for (const hash of ["a".repeat(63), "A".repeat(64), "g".repeat(64)]) {
      expect(() => assertHash(hash, "featureHash")).toThrow("featureHash must be a 64-character lowercase hex hash");
    }
  });
  it.each([-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid readiness score %s", (score) => {
    expect(() => assertLockMetadata({ forecastReadinessScore: score })).toThrow("forecastReadinessScore");
    expect(() => assertLockMetadata({ readinessThreshold: score })).toThrow("readinessThreshold");
  });
  it("rejects incomplete readiness locks rather than persisting optimistic eligibility", () => {
    expect(() => assertLockMetadata({ lockTrigger: "forecast_readiness" })).toThrow("requires forecastReadinessScore");
    expect(() => assertLockMetadata({ lockTrigger: "forecast_readiness", forecastReadinessScore: 0.7 })).toThrow("requires forecastReadinessVersion");
    expect(() => assertLockMetadata({ lockTrigger: "forecast_readiness", forecastReadinessScore: 0.7, forecastReadinessVersion: "v1" })).toThrow("requires readinessThreshold");
  });
  it("requires the complete reviewed backstop window", () => {
    expect(() => assertLockMetadata({ lockTrigger: "readiness_backstop" })).toThrow("requires backstopAt");
    expect(() => assertLockMetadata({ lockTrigger: "readiness_backstop", backstopAt: 123 })).toThrow("requires backstopDelaySec");
    expect(() => assertLockMetadata({ lockTrigger: "readiness_backstop", backstopAt: 123, backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC - 1 })).toThrow("readiness-72h backstop delay");
  });
});
const ERRATUM_ROW = {
  id: 9,
  public_prediction_id: 77,
  incident_key: "ddr:usdc:below",
  event_id: 42,
  assessment_id: 101,
  reason: "input_corruption",
  operator_note: "invalid source payload",
  replacement_assessment_id: 102,
  replacement_row_hash: "b".repeat(64),
  row_hash_before: "a".repeat(64),
  created_at: 1_800_000_000,
  created_by: "operator",
};

function errataDb() {
  return mockD1([{ match: "FROM depeg_resolver_prediction_errata", rows: [ERRATUM_ROW] }]);
}

describe("loadPredictionErrata", () => {
  it.each(["publicPredictionIds", "incidentKeys", "eventIds"] as const)(
    "filters %s with repeated identities without duplicate or unrelated errata", async (filter) => withSqliteD1(async (db) => {
      const identities = [];
      for (const [eventId, stablecoinId] of [[1, "lusd-liquity"], [2, "usdc-circle"]] as const) {
        insertLiveEvent(db, { eventId, stablecoinId, startedAt: 100000 });
        const [incident] = await ensureCanonicalIncidents(db, [{
          eventId, stablecoinId, pegCurrency: "USD", direction: "below", startedAt: 100000,
          peakDeviationBps: -300, source: "live",
        }], { nowSec: 200000, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000, createdBy: "vitest" });
        const prediction = await sealPublicFixture(db, incident!.incidentKey, "prediction", {
          payload: { eventId, stablecoinId },
        });
        insertPredictionErratum(db, {
          publicPredictionId: prediction.id, incidentKey: incident!.incidentKey, eventId,
          assessmentId: prediction.assessmentId, reason: "input_corruption", operatorNote: "invalid source payload",
          createdAt: 200001, createdBy: "operator",
        });
        identities.push({ publicPredictionIds: prediction.id, incidentKeys: incident!.incidentKey, eventIds: eventId });
      }
      const combined = await loadPredictionErrata(db, { publicPredictionIds: [identities[0]!.publicPredictionIds],
        incidentKeys: identities.map((item) => item.incidentKeys) });
      expect(combined.map((item) => item.id)).toEqual([2, 1]);
      const identity = identities[0]![filter];
      const absent = filter === "incidentKeys" ? "missing" : 999;
      const rows = await loadPredictionErrata(db, { [filter]: [...Array.from({ length: 101 }, () => identity), absent] });
      expect(rows.map(({ id, publicPredictionId, incidentKey, eventId, state }) => ({
        id, publicPredictionId, incidentKey, eventId, state,
      }))).toEqual([{
        id: 1, publicPredictionId: 1, incidentKey: identities[0]!.incidentKeys, eventId: 1, state: "invalidated",
      }]);
    }),
  );

  it.each([
    { publicPredictionIds: [] },
    { incidentKeys: [] },
    { eventIds: [] },
  ] as LoadPredictionErrataFilters[])("returns without querying for an empty filter", async (filters) => {
    const db = errataDb();

    await expect(loadPredictionErrata(db, filters)).resolves.toEqual([]);
    expect(db.getHistory()).toHaveLength(0);
  });

  it("reads every erratum without a filter and marks each one invalidated", async () => {
    const db = errataDb();

    await expect(loadPredictionErrata(db, {})).resolves.toEqual([{
      state: "invalidated",
      id: 9,
      publicPredictionId: 77,
      incidentKey: "ddr:usdc:below",
      eventId: 42,
      assessmentId: 101,
      reason: "input_corruption",
      operatorNote: "invalid source payload",
      replacementAssessmentId: 102,
      replacementRowHash: "b".repeat(64),
      rowHashBefore: "a".repeat(64),
      createdAt: 1_800_000_000,
      createdBy: "operator",
    }]);
    expect(db.getHistory()[0]?.sql).not.toContain("WHERE");
  });
});
function prediction(index: number, stablecoinId = "lusd-liquity"): DdrrRow {
  const error = index < 200 ? 3600 : 10_800;
  return {
    kind: "prediction_review", eventId: index + 1, currentEventId: index + 1,
    incidentKey: `${stablecoinId}:below:${index}`, stablecoinId, symbol: "LUSD", name: "Liquity USD",
    pegCurrency: "USD", governance: "decentralized", direction: "below", startedAt: index + 1,
    eligibleAt: index + 1, sourceEventState: "recovered", terminalEvidenceAt: null,
    terminalEvidenceInterval: null, terminalEvidencePrecision: null, publicPredictionId: index + 1,
    assessmentId: index + 1, predictionState: "frozen", predictionMethodologyVersion: "4.0",
    predictionPolicyVersion: "sticky-24h-v1", lockedAt: index + 2, publishedAt: index + 3,
    publicationSnapshotToken: "snapshot-1",
    frozen: { resolutionTier: "recovery_likely", predictedRemainingSec: 3600,
      iqrRemainingSec: [1800, 7200], horizonCells: [], stratum: null, factors: [] },
    actual: { kind: "recovered", actualEndedAt: 20_000, actualRemainingSec: 7200,
      terminalEvidenceAt: null, terminalEvidenceInterval: null, terminalEvidencePrecision: null, reviewedAt: 20_001 },
    verdictReview: index === 400 ? "false_terminal" : "correct_recoverable",
    durationReview: "inside_band", horizonReviews: [], predictedRemainingSec: 3600,
    actualRemainingSec: 7200, medianReview: "median_late_by", signedDurationErrorSec: error,
    absoluteDurationErrorSec: error, withinIqr: index !== 400,
  };
}

function envelope(rows: DdrrRow[]) {
  return buildDdrrResponseEnvelope({
    nowSec: 30_000, summary: summarizeDdrrRows(rows), rows,
    assessedEventCount: rows.length, methodologyVersions: ["4.0"],
  });
}

describe("DDRR authoritative summaries and browse samples", () => {
  it("includes the cap-plus-one missed verdict and changed median in the producer coin summary", () => {
    const rows = Array.from({ length: 401 }, (_, index) => prediction(index));
    const response = envelope(rows);
    expect(response.rows).toHaveLength(400);
    expect(response._meta).toMatchObject({ computedAt: 30_000, reviewedEventCount: 401,
      publicRowLimit: 400, publicRowsTruncated: true });
    expect(response.summary.byStablecoin).toEqual([expect.objectContaining({
      stablecoinId: "lusd-liquity", reviewedRowCount: 401, reviewedForecastCount: 401,
      scoredCount: 401, correctCount: 400, missCount: 1, durationScoredCount: 401,
      medianAbsoluteDurationErrorSec: 10_800,
    })]);
    expect(summarizeDdrrRows(response.rows).byStablecoin?.[0].medianAbsoluteDurationErrorSec).toBe(7200);
    expect(DdrrResponseOpenApiSchema.safeParse(response).success).toBe(true);
  });

  it("publishes a coin summary even when every row for that coin falls outside the display cap", () => {
    const response = envelope([...Array.from({ length: 400 }, (_, index) => prediction(index)),
      prediction(400, "usdc-circle")]);
    expect(response.rows.every((row) => row.stablecoinId === "lusd-liquity")).toBe(true);
    expect(response.summary.byStablecoin).toContainEqual(expect.objectContaining({
      stablecoinId: "usdc-circle", reviewedRowCount: 1, reviewedForecastCount: 1,
      scoredCount: 1, correctCount: 0, missCount: 1,
    }));
  });
});

describe("buildDdrMethodologyEnvelope", () => {
  it.each([0, 1_780_358_400])("publishes a current schema-valid DDR envelope at asOf=%s", (asOf) => {
    const response = buildDdrMethodologyEnvelope(asOf);
    expect(MethodologyEnvelopeSchema.parse(response)).toEqual({
      version: DDR_METHODOLOGY_VERSION,
      versionLabel: DDR_METHODOLOGY_VERSION_LABEL,
      currentVersion: DDR_METHODOLOGY_VERSION,
      currentVersionLabel: DDR_METHODOLOGY_VERSION_LABEL,
      changelogPath: DDR_METHODOLOGY_CHANGELOG_PATH,
      asOf,
      isCurrent: true,
    });
  });

  it("does not overwrite the caller's observation clock or leak mutation between responses", () => {
    const old = buildDdrMethodologyEnvelope(1_700_000_000);
    old.version = "caller-mutated";
    const current = buildDdrMethodologyEnvelope(1_780_358_400);
    expect(current.version).toBe(DDR_METHODOLOGY_VERSION);
    expect(current.asOf).toBe(1_780_358_400);
    expect(old.asOf).toBe(1_700_000_000);
  });
});
