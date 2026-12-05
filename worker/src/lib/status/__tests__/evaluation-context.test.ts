import { afterEach, describe, expect, it, vi } from "vitest";
import type { DataQuality, StatusResponse } from "@shared/types/status";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type { PublicHealthAssessment } from "../../public-health-assessment";
import type { CronHealthSnapshot } from "../cron-health";
import { makeCronHealth } from "./cron-health.test-support";
import { buildStatusSummary, emptyStatusSummary } from "../summary";
import { mockReserveD1 } from "../../__tests__/live-reserves-store.test-support";
import {
  applyCronHealthSectionErrors,
  countStatusDiagnosticIssues,
  loadSupplementalStatusSections,
} from "../evaluation-context";

const PUBLIC_HEALTH = {
  cacheFailures: [],
  mintBurnQueryError: null,
  circuitQueryError: null,
} as unknown as PublicHealthAssessment;

const DATA_QUALITY = {
  sourceFailures: [],
} as unknown as DataQuality;


function countIssues(cronHealth: CronHealthSnapshot): number {
  return countStatusDiagnosticIssues({
    publicHealth: PUBLIC_HEALTH,
    dataQuality: DATA_QUALITY,
    reserveCompositionQueryFailed: false,
    cronHealth,
  });
}

function getSectionErrors(cronHealth: CronHealthSnapshot): StatusResponse["sectionErrors"] {
  const sectionErrors: StatusResponse["sectionErrors"] = {};
  applyCronHealthSectionErrors(sectionErrors, cronHealth);
  return sectionErrors;
}

function expectScheduledSlotSectionError(
  cronHealth: CronHealthSnapshot,
  code: string,
): void {
  const sectionErrors = getSectionErrors(cronHealth);
  expect(sectionErrors.scheduledSlots?.code).toBe(code);
  expect(sectionErrors.scheduledSlots?.message).toEqual(expect.any(String));
}

describe("status evaluation scheduled-slot query failures", () => {
  it("names failed history in section errors and summary while retaining successful companion evidence", () => {
    const cronHealth = makeCronHealth({ cronHistoryQueryFailed: true, scheduledSlots: { runningSlots: 2 } });
    expect(countIssues(cronHealth)).toBe(1);
    expect(getSectionErrors(cronHealth)).toEqual({
      crons: { code: "cron-history-read-failed", message: expect.any(String) },
    });
    expect(buildStatusSummary({
      cronHealth, budgetOnlySurfaces: [], diagnosticIssueCount: 1,
      worstCacheRatio: 0, transitionsLast24h: 0,
    })).toMatchObject({
      cronHistoryUnavailableReason: "cron-history-read-failed",
      unhealthyCrons: null, cronErrors: null, expiredCronLeases: 0, scheduledSlotRunning: 2,
    });
  });
  it("counts and surfaces running-slot query failure alone", () => {
    const cronHealth = makeCronHealth({ scheduledSlots: { queryFailed: true } });

    expect(countIssues(cronHealth)).toBe(1);
    expectScheduledSlotSectionError(cronHealth, "scheduled_slot_running_query_failed");
  });

  it("counts and surfaces event-marker query failure alone", () => {
    const cronHealth = makeCronHealth({ scheduledSlotEventMarkerQueryFailed: true });

    expect(countIssues(cronHealth)).toBe(1);
    expectScheduledSlotSectionError(cronHealth, "scheduled_slot_event_marker_query_failed");
  });

  it("counts both scheduled-slot query failures together", () => {
    const cronHealth = makeCronHealth({
      scheduledSlots: { queryFailed: true },
      scheduledSlotEventMarkerQueryFailed: true,
    });

    expect(countIssues(cronHealth)).toBe(2);
    expectScheduledSlotSectionError(cronHealth, "scheduled_slot_queries_failed");
  });

  it("leaves diagnostics and section errors unchanged when both reads succeed", () => {
    const cronHealth = makeCronHealth();

    expect(countIssues(cronHealth)).toBe(0);
    expect(getSectionErrors(cronHealth)).toEqual({});
  });
});

describe("reserve checkpoint read availability", () => {
  it("reports reserve overview unavailable when its checkpoint read fails", async () => {
    const db = mockReserveD1([{
      match: "FROM worker_scheduled_checkpoints", rows: [], throwError: new Error("checkpoint-read-failed"),
    }]);
    const sections = await loadSupplementalStatusSections(db, 10_000);
    expect(sections.reserveCompositionQueryFailed).toBe(true);
    expect(sections.reserveComposition).toMatchObject({
      status: "unavailable", reason: "reserve_composition_query_failed",
      inProgressCoins: null, deferredCoins: null, runBudgetTruncated: null,
    });
    expect(sections.sectionErrors.reserveComposition?.code).toBe("reserve_composition_query_failed");
    expect(sections.reserveCompositionQueryErrorClass).toBe("unknown");
  });

  it.each([1, Infinity])("retries %s overloaded checkpoint read(s), naming only a terminal one by sanitized class", async (overloads) => {
    vi.useFakeTimers();
    try {
      const db = mockReserveD1();
      const prepare = db.prepare.bind(db);
      let remaining = overloads;
      db.prepare = ((sql: string) => {
        const statement = prepare(sql);
        if (!sql.includes("FROM worker_scheduled_checkpoints c") || remaining-- <= 0) return statement;
        return Object.assign(statement, {
          first: async () => { throw new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window. secret-ref-123"); },
        });
      }) as typeof db.prepare;
      const pending = loadSupplementalStatusSections(db, 10_000);
      await vi.runAllTimersAsync();
      const sections = await pending;
      expect(sections.reserveCompositionQueryFailed).toBe(overloads !== 1);
      expect(sections.reserveCompositionQueryErrorClass).toBe(overloads === 1 ? null : "d1-resource-window");
      expect(JSON.stringify(sections)).not.toContain("secret-ref-123");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps successfully absent checkpoint distinct from unreadable checkpoint", async () => {
    const sections = await loadSupplementalStatusSections(mockReserveD1(), 10_000);
    expect(sections.reserveCompositionQueryFailed).toBe(false);
    expect(sections.reserveCompositionQueryErrorClass).toBeNull();
    expect(sections.sectionErrors.reserveComposition).toBeUndefined();
    expect(sections.reserveComposition.inProgressCoins).toBe(0);
  });
});

describe("status evaluation Telegram bot fan-out", () => {
  const fixtures = createLatestSchemaFixtureTracker();
  afterEach(fixtures.closeAll);

  it("publishes Telegram-table telemetry when only the stablecoins cache blocks preset ranking", async () => {
    const { sqlite, db } = fixtures.open();
    const nowSec = 1_771_833_600;

    sqlite.exec(`
      INSERT INTO telegram_subscribers
        (chat_id, created_at, last_active_at, global_alert_dews, quiet_hours_enabled)
      VALUES
        ('chat-a', ${nowSec - 600}, ${nowSec - 30}, 1, 0),
        ('chat-b', ${nowSec - 500}, ${nowSec - 60}, 1, 1),
        ('chat-c', ${nowSec - 400}, ${nowSec - 90}, 0, 0);

      INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_dews)
      VALUES
        ('chat-a', 'usdc-circle', 1),
        ('chat-b', 'usdc-circle', 1),
        ('chat-c', 'usde-ethena', 1);

      INSERT INTO telegram_preset_subscriptions
        (chat_id, preset_id, alert_dews, created_at, updated_at)
      VALUES
        ('chat-a', 'mcap-ge-1b', 1, ${nowSec - 600}, ${nowSec - 600}),
        ('chat-b', 'mcap-ge-1b', 1, ${nowSec - 500}, ${nowSec - 500});

      INSERT INTO telegram_deliveries
        (job_id, kind, chat_id, body_hash, state, next_attempt_at, expires_at, created_at, error_class)
      VALUES
        ('job-1', 'depeg', 'chat-a', 'hash-a', 'retry', ${nowSec}, ${nowSec + 3600}, ${nowSec - 60}, 'blocked'),
        ('job-1', 'depeg', 'chat-b', 'hash-b', 'pending', ${nowSec}, ${nowSec + 3600}, ${nowSec - 60}, NULL),
        ('job-1', 'depeg', 'chat-c', 'hash-c', 'sent', ${nowSec}, ${nowSec + 3600}, ${nowSec - 60}, NULL);

      INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count)
      VALUES ('telegram-inactive-cleanup', ${nowSec - 3600}, 500, 'ok', 6);
    `);

    // Deliberately no `cache` row for the `stablecoins` key. `resolveTelegramPresetTargets`
    // reads that shared cache, not a Telegram table, so only the preset-implied ranking
    // is unavailable; every Telegram table read below succeeds.
    const sections = await loadSupplementalStatusSections(db, nowSec);

    expect(sections.sectionErrors.telegramBot).toBeUndefined();
    expect(sections.telegramBot).not.toBeNull();

    const stats = sections.telegramBot;
    if (!stats) throw new Error("expected telegramBot section to be published");

    // Telegram-table evidence still reaches the published section.
    expect(stats).toMatchObject({
      totalChats: 3,
      pendingDeliveries: 2,
      retryErrorClassCounts: { blocked: 1 },
      pendingDeliveryBacklog: { due: 2, deferred: 0, expired: 0 },
      inactiveSubscribersCleanedThisWeek: 6,
    });
    expect(stats.lifecycleSnapshot).toMatchObject({
      date: "2026-02-23",
      activeWatchers: 3,
      pendingDeliveries: 2,
    });

    // A failed stablecoins-cache read must not become a zero ranking or a zero
    // total: the ranking is unavailable and the total stays unknown.
    expect(stats.topStablecoins).toEqual([]);
    expect(stats.totalSubscriptions).toBeNull();
    expect(stats.quality).toMatchObject({ status: "partial" });
    expect(stats.quality?.unavailableFields).toEqual(
      expect.arrayContaining([expect.stringMatching(/top/i)]),
    );
  });
});

function buildSummary(cronHealth: CronHealthSnapshot) {
  return buildStatusSummary({
    cronHealth,
    budgetOnlySurfaces: [],
    diagnosticIssueCount: 0,
    worstCacheRatio: 0,
    transitionsLast24h: 0,
  });
}

describe("status summary scheduled-slot query failures", () => {
  it("keeps all skipped DB summary measurements unavailable", () => {
    const summary = emptyStatusSummary();
    expect(summary.unavailableReason).toBe("db-unavailable");
    for (const [key, value] of Object.entries(summary)) {
      if (key !== "unavailableReason" && key !== "transitionsUnavailableReason") expect(value, key).toBeNull();
    }
  });
  it.each([null, 99])("serializes freshness ratio availability without sentinel substitution (%s)", (worstCacheRatio) => {
    const summary = buildStatusSummary({ cronHealth: makeCronHealth(), budgetOnlySurfaces: [],
      diagnosticIssueCount: 0, transitionsLast24h: 0, worstCacheRatio });
    expect(JSON.parse(JSON.stringify(summary)).worstCacheRatio).toBe(worstCacheRatio);
    expect(emptyStatusSummary().worstCacheRatio).toBeNull();
  });
  it("keeps the no-failure summary shape unchanged", () => {
    const summary = buildSummary(makeCronHealth({
      unhealthyCrons: 1, watchUnhealthyCrons: 1, degradedCronRuns: 2, cronErrorCount: 3,
      staleCronArtifacts: 4, expiredCronLeases: 1, orphanedCronProgressRows: 3,
      scheduledSlots: { runningSlots: 7, oldestRunningAgeSec: 30 },
    }));

    expect(summary).toEqual({
      unhealthyCrons: 1,
      availabilityImpactingUnhealthyCrons: 0,
      watchUnhealthyCrons: 1,
      degradedCrons: 2,
      cronErrors: 3,
      availabilityImpactingCronErrors: 0,
      availabilityImpactingConsecutiveCronErrors: 0,
      staleCronArtifacts: 4,
      expiredCronLeases: 1,
      orphanedCronProgressRows: 3,
      scheduledSlotRunning: 7,
      scheduledSlotStaleCandidates: 0,
      scheduledSlotOldestRunningAgeSec: 30,
      budgetOnlySurfaceCount: 0,
      budgetOnlySurfaceMissingTelemetry: 0,
      budgetOnlySurfaceStaleTelemetry: 0,
      budgetOnlySurfaceErrors: 0,
      diagnosticIssueCount: 0,
      worstCacheRatio: 0,
      transitionsLast24h: 0,
      transitionsUnavailableReason: null,
      cronHistoryUnavailableReason: null,
    });
    expect(summary).not.toHaveProperty("scheduledSlotRunningQueryFailed");
    expect(summary).not.toHaveProperty("scheduledSlotEventMarkerQueryFailed");
    expect(emptyStatusSummary()).not.toHaveProperty("scheduledSlotRunningQueryFailed");
    expect(emptyStatusSummary()).not.toHaveProperty("scheduledSlotEventMarkerQueryFailed");
  });

  it("surfaces running-slot query failure alone", () => {
    const summary = buildSummary(makeCronHealth({ scheduledSlots: { queryFailed: true } }));

    expect(summary.scheduledSlotRunningQueryFailed).toBe(true);
    expect(summary).not.toHaveProperty("scheduledSlotEventMarkerQueryFailed");
  });

  it("surfaces event-marker query failure alone", () => {
    const summary = buildSummary(makeCronHealth({ scheduledSlotEventMarkerQueryFailed: true }));

    expect(summary.scheduledSlotEventMarkerQueryFailed).toBe(true);
    expect(summary).not.toHaveProperty("scheduledSlotRunningQueryFailed");
  });

  it("projects failed history as unavailable without hiding independently read artifacts and slots", () => {
    const summary = buildSummary(makeCronHealth({
      cronHistoryQueryFailed: true,
      expiredCronLeases: 2,
      orphanedCronProgressRows: 3,
      staleCronArtifacts: 5,
      scheduledSlots: { runningSlots: 7 },
    }));
    expect(summary).toMatchObject({
      unhealthyCrons: null, availabilityImpactingUnhealthyCrons: null, watchUnhealthyCrons: null,
      degradedCrons: null, cronErrors: null, availabilityImpactingCronErrors: null,
      availabilityImpactingConsecutiveCronErrors: null, cronHistoryUnavailableReason: "cron-history-read-failed",
      expiredCronLeases: 2, orphanedCronProgressRows: 3, staleCronArtifacts: 5, scheduledSlotRunning: 7,
    });
    expect(summary.unavailableReason).toBeUndefined();
  });

  it.each([
    [{ cronLeaseQueryFailed: true }, { expiredCronLeases: null, orphanedCronProgressRows: null, staleCronArtifacts: null }],
    [{ cronProgressQueryFailed: true }, { expiredCronLeases: 0, orphanedCronProgressRows: null, staleCronArtifacts: null }],
    [{ scheduledSlots: { queryFailed: true } }, { scheduledSlotRunning: null, scheduledSlotStaleCandidates: null, scheduledSlotOldestRunningAgeSec: null }],
  ])("keeps failed companion aggregates independent of successful empty history", (failures, unavailable) => {
    const summary = buildSummary(makeCronHealth(failures));
    expect(summary).toMatchObject({
      ...unavailable, unhealthyCrons: 0, cronErrors: 0, degradedCrons: 0, cronHistoryUnavailableReason: null,
    });
  });

});
