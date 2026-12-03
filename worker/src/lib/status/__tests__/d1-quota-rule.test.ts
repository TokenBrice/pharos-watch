import { afterEach, describe, expect, it } from "vitest";
import { assessD1QuotaUsage } from "@shared/lib/d1-capacity";
import { transitionHasPublicImpact } from "@shared/lib/status-public-impact";
import { makePublicHealth } from "../../__tests__/public-health.test-support";
import {
  evaluateAvailabilityStatus,
  evaluateD1QuotaCauses,
  mergeD1QuotaCauses,
  type AvailabilityEvaluationInput,
} from "../evaluation-rules";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  D1_CAPACITY_CACHE_KEY,
  loadCachedD1CapacityAssessment,
  refreshD1CapacityAssessment,
} from "../d1-capacity-store";

const READS_95_PERCENT_OBSERVED_24H = (25_000_000_000 * 95) / 100 / 30;
const WRITES_95_PERCENT_OBSERVED_24H = (50_000_000 * 95) / 100 / 30;

function quotaAt(readsPercent: number, writesPercent: number) {
  return assessD1QuotaUsage({
    rowsRead24h: (25_000_000_000 * readsPercent) / 100 / 30,
    rowsWritten24h: (50_000_000 * writesPercent) / 100 / 30,
  });
}

function makeAvailabilityInput(overrides: Partial<AvailabilityEvaluationInput> = {}): AvailabilityEvaluationInput {
  return {
    publicHealth: makePublicHealth(),
    availabilityImpactingCronErrors: 0,
    availabilityImpactingUnhealthyCrons: 0,
    availabilityImpactingConsecutiveCronErrors: 0,
    watchUnhealthyCrons: 0,
    degradedCronRuns: 0,
    cronErrorCount: 0,
    cronHistoryQueryFailed: false,
    cronProgressQueryFailed: false,
    cronLeaseQueryFailed: false,
    ...overrides,
  };
}

describe("evaluateD1QuotaCauses", () => {
  it("adds no cause below the 80% watch floor", () => {
    expect(evaluateD1QuotaCauses(quotaAt(79.99, 79.99))).toEqual([]);
  });

  it("opens a watch cause at exactly 80% of both allowances", () => {
    expect(evaluateD1QuotaCauses(quotaAt(80, 0))).toEqual([
      expect.objectContaining({
        code: "d1_rows_read_quota_watch",
        layer: "availability",
        severity: "info",
        metric: "d1RowsReadQuotaPercent",
        value: 80,
        threshold: 80,
      }),
    ]);
    expect(evaluateD1QuotaCauses(quotaAt(0, 80))).toEqual([
      expect.objectContaining({ code: "d1_rows_written_quota_watch", severity: "info" }),
    ]);
  });

  it("stays on watch between 80% and 95%", () => {
    expect(evaluateD1QuotaCauses(quotaAt(90, 90))).toEqual([
      expect.objectContaining({ code: "d1_rows_read_quota_watch", severity: "info" }),
      expect.objectContaining({ code: "d1_rows_written_quota_watch", severity: "info" }),
    ]);
  });

  it("escalates to warning at exactly 95%", () => {
    expect(evaluateD1QuotaCauses(assessD1QuotaUsage({
      rowsRead24h: READS_95_PERCENT_OBSERVED_24H,
      rowsWritten24h: WRITES_95_PERCENT_OBSERVED_24H,
    }))).toEqual([
      expect.objectContaining({
        code: "d1_rows_read_quota_warning",
        severity: "warning",
        metric: "d1RowsReadQuotaPercent",
        value: 95,
        threshold: 95,
      }),
      expect.objectContaining({
        code: "d1_rows_written_quota_warning",
        severity: "warning",
        metric: "d1RowsWrittenQuotaPercent",
        value: 95,
        threshold: 95,
      }),
    ]);
  });

  it("keeps the warning above 95%", () => {
    expect(evaluateD1QuotaCauses(quotaAt(120, 120))).toEqual([
      expect.objectContaining({ code: "d1_rows_read_quota_warning", severity: "warning", value: 120 }),
      expect.objectContaining({ code: "d1_rows_written_quota_warning", severity: "warning", value: 120 }),
    ]);
  });

  it("adds no cause when usage is unavailable, never a zero-volume healthy signal", () => {
    const quota = assessD1QuotaUsage({ rowsRead24h: null, rowsWritten24h: null });

    expect(quota.rowsRead.utilizationPercent).toBeNull();
    expect(quota.rowsWritten.utilizationPercent).toBeNull();
    expect(evaluateD1QuotaCauses(quota)).toEqual([]);
    expect(evaluateD1QuotaCauses(null)).toEqual([]);
  });

  it("never changes public health or the public-impact classification", () => {
    const baseline = evaluateAvailabilityStatus(makeAvailabilityInput());
    const merged = mergeD1QuotaCauses(baseline.causes, quotaAt(140, 140));

    expect(baseline.status).toBe("healthy");
    expect(merged.map((cause) => cause.code)).toEqual([
      "d1_rows_read_quota_warning",
      "d1_rows_written_quota_warning",
    ]);
    expect(transitionHasPublicImpact(merged)).toBe(false);
  });

  it("replaces stale quota causes instead of duplicating them", () => {
    const stale = evaluateD1QuotaCauses(quotaAt(100, 0));
    const merged = mergeD1QuotaCauses(stale, quotaAt(80, 0));

    expect(merged).toEqual([
      expect.objectContaining({ code: "d1_rows_read_quota_watch", value: 80 }),
    ]);
  });
});

const NOW = 1_783_661_028;
const fixtures = createLatestSchemaFixtureTracker();

describe("D1 capacity observation store", () => {
  afterEach(fixtures.closeAll);

  it("replaces hourly observations, fences older samples and prunes only expired history", async () => {
    const { db, sqlite } = fixtures.open();
    const cutoff = NOW - 180 * 86400;
    const insert = sqlite.prepare("INSERT INTO d1_capacity_observations (observed_hour, observed_at, database_size_bytes, maximum_size_bytes, created_at) VALUES (?, ?, ?, ?, ?)");
    for (const [at, size] of [[cutoff - 1, 1_000_000_000], [cutoff, 1_000_000_000], [NOW - 23 * 3600, 3_977_000_000], [NOW - 12 * 3600, 3_988_000_000]] as const) {
      insert.run(at, at, size, 10_000_000_000, at);
    }
    const assessment = await refreshD1CapacityAssessment(db, 4_000_000_000, NOW);
    expect(assessment).toMatchObject({ utilizationPercent: 40, forecastBasis: "linear-window", conservativeWindow: "24h", growthBytesPerDay: 24_000_000 });
    expect(sqlite.prepare("SELECT observed_at FROM d1_capacity_observations ORDER BY observed_at").all()).toEqual(
      [cutoff, NOW - 23 * 3600, NOW - 12 * 3600, NOW].map((observed_at) => ({ observed_at })),
    );
    await refreshD1CapacityAssessment(db, 4_001_000_000, NOW + 1);
    await refreshD1CapacityAssessment(db, 1, NOW);
    expect(sqlite.prepare("SELECT observed_at, database_size_bytes FROM d1_capacity_observations WHERE observed_hour = ?").get(Math.floor(NOW / 3600) * 3600)).toEqual({ observed_at: NOW + 1, database_size_bytes: 4_001_000_000 });
    await expect(loadCachedD1CapacityAssessment(db, NOW + 1)).resolves.toMatchObject({ assessment: { observedAt: NOW + 1, databaseSizeBytes: 4_001_000_000 }, reason: null });
  });

  it("accepts the exact freshness boundary and rejects expired or invalid envelopes", async () => {
    const { db, sqlite } = fixtures.open();
    const assessment = await refreshD1CapacityAssessment(db, 6_000_000_000, NOW);
    await expect(loadCachedD1CapacityAssessment(db, NOW + 60, 60)).resolves.toEqual({ assessment, reason: null });
    await expect(loadCachedD1CapacityAssessment(db, NOW + 61, 60)).resolves.toEqual({ assessment: null, reason: "expired" });
    for (const value of ["{", JSON.stringify({ version: 2, assessment }), JSON.stringify({ version: 1, assessment: { ...assessment, databaseSizeBytes: "invalid" } })]) {
      sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(value, D1_CAPACITY_CACHE_KEY);
      await expect(loadCachedD1CapacityAssessment(db, NOW, 60)).resolves.toEqual({ assessment: null, reason: "malformed" });
    }
  });

  it("reports missing and future-clock evidence without treating either as healthy", async () => {
    const { db, sqlite } = fixtures.open();
    await expect(loadCachedD1CapacityAssessment(db, NOW)).resolves.toEqual({ assessment: null, reason: "missing" });
    const assessment = await refreshD1CapacityAssessment(db, 9_000_000_000, NOW + 1);
    await expect(loadCachedD1CapacityAssessment(db, NOW)).resolves.toEqual({ assessment: null, reason: "future-clock" });
    sqlite.prepare("UPDATE cache SET updated_at = ? WHERE key = ?").run(NOW, D1_CAPACITY_CACHE_KEY);
    await expect(loadCachedD1CapacityAssessment(db, NOW)).resolves.toEqual({ assessment: null, reason: "future-clock" });
    sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?").run(
      JSON.stringify({ version: 1, assessment: { ...assessment, observedAt: NOW - 61 } }),
      NOW,
      D1_CAPACITY_CACHE_KEY,
    );
    await expect(loadCachedD1CapacityAssessment(db, NOW, 60)).resolves.toEqual({ assessment: null, reason: "expired" });
  });
});
