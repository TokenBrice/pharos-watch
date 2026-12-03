import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedDispatchSnapshots } from "./dispatch-telegram-snapshots.test-support";
import {
  cleanupDispatchTelegramAlertsTest,
  createDispatchHarness as createBaseDispatchHarness,
  dispatchTelegramAlerts,
  makeSafetySnapshotCache,
  readCacheValue,
  resetDispatchTelegramAlertsTest,
  telegramDeliveryTranscript,
  mockRunTelegramRollupStep,
  mockSendToChat,
  parseLogRecords,
  scriptTelegramDeliveries,
  STABLECOINS_CACHE_WITH_USDC,
  defaultDispatchCaches,
  mockRecordOutcome,
  mockShouldAttemptFetch,
  type CronProgressUpdate,
  type DispatchHarness,
} from "./dispatch-telegram-alerts.test-support";
import { ALERT_RESERVE_SOURCE_GENERATION } from "../../../../lib/alert-reserve-source-cache";
import {
  WORKER_ACTIVE_STABLECOINS,
  WORKER_TRACKED_META_BY_ID,
  hasWorkerLiveReserves,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import { CIRCUIT_SOURCE, D1_BATCH_SIZE } from "../../../../lib/constants";
import { makeNoopD1 } from "../../../../test-helpers/noop-d1";
import { buildTelegramChangeLogStatements } from "../../rollup/change-log";
import * as dbCache from "../../../../lib/db-cache";
import * as freezeJob from "../../jobs/freeze-job";
import { TELEGRAM_DISPATCH_SOFT_DEADLINE_MS } from "../../../../telegram/common/constants";

// Routing scenarios require published DEWS; pointerless diagnostic rows are not alert sources.
// Keep admission local so the base harness can still exercise unavailable publications.
function createDispatchHarness() {
  const harness = createBaseDispatchHarness();
  const seed = harness.seed;
  harness.seed = (input) => {
    seed(input);
    if (input.dews?.length) {
      const computedAt = Math.max(...input.dews.map((row) => row.computedAt ?? Math.floor(Date.now() / 1000)));
      harness.cache("dews:published-generation", {
        updatedAt: computedAt,
        source: "compute-dews",
        publishStatus: "published",
      }, computedAt);
    }
  };
  return harness;
}

function direct(chatId: string, alerts: Record<string, boolean>, options: Record<string, unknown> = {}) {
  return {
    subscribers: [{ chatId, ...((options.subscriber as object | undefined) ?? {}) }],
    subscriptions: [
      {
        chatId,
        stablecoinId: String(options.stablecoinId ?? "usdc-circle"),
        alerts,
        ...((options.subscription as object | undefined) ?? {}),
      },
    ],
  };
}

function global(chatId: string, alerts: Record<string, boolean>, options: Record<string, unknown> = {}) {
  return { subscribers: [{ chatId, global: alerts, ...options }] };
}

function queueBroadcastRow(harness: ReturnType<typeof createDispatchHarness>, now: number) {
  harness.sqlite.prepare(
    `INSERT INTO telegram_jobs (job_id, kind, payload_json, state, created_at, expires_at)
     VALUES ('broadcast:queued', 'broadcast', '{}', 'ready', ?, ?)`,
  ).run(now, now + 3600);
  harness.sqlite.prepare(
    `INSERT INTO telegram_deliveries (job_id, kind, chat_id, audience, body, body_hash, state, next_attempt_at, expires_at, created_at)
     VALUES ('broadcast:queued', 'broadcast', '12345', 'notice', 'queued notice', 'h', 'pending', ?, ?, ?)`,
  ).run(now, now + 3600, now);
}

async function dispatchWithMetadata(harness: { db: D1Database }) {
  const result = await dispatchTelegramAlerts(harness.db, "bot-token");
  return { result, metadata: JSON.parse(result.metadata) };
}

async function dispatchMetadata(harness: { db: D1Database }) {
  return (await dispatchWithMetadata(harness)).metadata;
}

describe("dispatchTelegramAlerts", () => {
  beforeEach(resetDispatchTelegramAlertsTest);
  afterEach(cleanupDispatchTelegramAlertsTest);

  it("detects DEWS/depeg/safety changes and fans out to subscribers", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, {
      dews: { "usdc-circle": "CALM" },
      safety: { "usdc-circle": { grade: "B", score: 78, methodologyVersion: "7.09" } },
      safetySource: { "usdc-circle": { grade: "C", score: 61, methodologyVersion: "7.09" } },
    });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle", signals: { supply: { value: 45, available: true } } }],
      depegs: [{ stablecoinId: "usdc-circle" }],
      safety: [{ stablecoinId: "usdc-circle", grade: "C", score: 61 }],
      subscribers: [
        { chatId: "12345", lastActiveAt: now },
        { chatId: "unrelated", lastActiveAt: now },
      ],
      subscriptions: [
        { chatId: "12345", stablecoinId: "usdc-circle", alerts: { dews: true, depeg: true, safety: true } },
        { chatId: "unrelated", stablecoinId: "usdt-tether", alerts: { dews: true, depeg: true, safety: true } },
      ],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.eventsDetected).toMatchObject({
      dews: 1,
      depeg: 1,
      depegTriggered: 1,
      depegResolved: 0,
      depegWorsening: 0,
      safety: 1,
      suppressedMethodologyChanges: 0,
    });
    expect(metadata).toMatchObject({ subscribersNotified: 1, messagesSent: 1 });
    expect(metadata.authoritativePlanning).toMatchObject({
      sourceEventId: expect.stringMatching(/^alert:/),
      sourceEventFamilies: ["dews", "depeg", "safety"],
      plannedTargetCount: 1,
      handoffEnqueuedCount: 1,
      handoffPageCount: 1,
    });
    // The job row and the advanced baseline commit together.
    expect(harness.sqlite.prepare("SELECT kind, state FROM telegram_jobs").get()).toEqual({ kind: "alert", state: "done" });
    expect(harness.sqlite.prepare("SELECT chat_id, state FROM telegram_deliveries").all())
      .toEqual([{ chat_id: "12345", state: "sent" }]);
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
  });

  it("suppresses only safety alerts when the live safety source cache is from the wrong generation", async () => {
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, {
      dews: { "usdc-circle": "CALM" },
      safety: makeSafetySnapshotCache(
        { "usdc-circle": { grade: "B", score: 78, methodologyVersion: "7.08" } },
        "legacy-generation",
      ).value,
      safetySource: {
        "usdc-circle": { grade: "C", score: 61, methodologyVersion: "9.0" },
      },
    });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle" }],
      safety: [
        {
          stablecoinId: "usdc-circle",
          grade: "C",
          score: 61,
          prevGrade: "B",
          prevScore: 78,
          methodologyVersion: "7.09",
        },
      ],
      ...direct("12345", { dews: true, safety: true }),
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({
      eventsDetected: { dews: 1, safety: 0 },
      messagesSent: 1,
      safetyAlertSourceState: "ok",
      safetyAlertsSuppressed: true,
    });
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
  });

  it("keeps eventless degraded-safety runs on the queue path without capturing the subscriber cohort", async () => {
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, {
      safety: makeSafetySnapshotCache(
        { "usdc-circle": { grade: "B", score: 78, methodologyVersion: "9.0" } },
        "legacy-generation",
      ).value,
      safetySource: {
        "usdc-circle": { grade: "C", score: 61, methodologyVersion: "9.0" },
      },
    });
    harness.seed({ ...global("12345", { safety: true }) });
    const heldSafetySnapshot = readCacheValue(harness.sqlite, "alert:safety-snapshot");

    const first = await dispatchMetadata(harness);
    const second = await dispatchMetadata(harness);

    expect(first).toMatchObject({
      eventlessFastPath: true,
      eventsDetected: { safety: 0 },
      safetyAlertSourceState: "ok",
      safetyAlertsSuppressed: true,
      messagesSent: 0,
    });
    expect(second).toMatchObject({
      eventlessFastPath: true,
      safetyAlertsSuppressed: false,
      messagesSent: 0,
    });
    expect(
      harness.sqlite
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM telegram_jobs) AS jobs,
             (SELECT COUNT(*) FROM telegram_deliveries) AS deliveries`,
        )
        .get(),
    ).toEqual({ jobs: 0, deliveries: 0 });
    expect(readCacheValue(harness.sqlite, "alert:safety-snapshot")).not.toBe(heldSafetySnapshot);
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("keeps global (all-stablecoin) DEWS follows roll-up only: no live send", async () => {
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, { dews: { "usdc-circle": "CALM" } });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle", signals: { supply: { value: 45, available: true } } }],
      ...global("777", { dews: true }),
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ eventsDetected: { dews: 1 }, subscribersNotified: 0, messagesSent: 0 });
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("keeps global (all-stablecoin) safety follows roll-up only: no live send", async () => {
    const harness = createDispatchHarness();
    const safety = { "usdc-circle": { grade: "C+", score: 66, methodologyVersion: "7.09" } };
    seedDispatchSnapshots(harness, {
      safety: { "usdc-circle": { grade: "B", score: 70, methodologyVersion: "7.09" } },
      safetySource: safety,
    });
    harness.seed({
      safety: [{ stablecoinId: "usdc-circle", grade: "C+", score: 66 }],
      ...global("777", { safety: true }),
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ eventsDetected: { safety: 1 }, subscribersNotified: 0, messagesSent: 0 });
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("isolates a fan-out failure: queued rows still drain and the run ends degraded", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    harness.seed({ subscribers: [{ chatId: "12345", lastActiveAt: now }] });
    harness.sqlite.prepare(
      `INSERT INTO telegram_jobs (job_id, kind, payload_json, state, created_at, expires_at)
       VALUES ('alert:corrupt', 'alert', '{', 'planning', ?, ?), ('broadcast:queued', 'broadcast', '{}', 'ready', ?, ?)`,
    ).run(now, now + 3600, now, now + 3600);
    harness.sqlite.prepare(
      `INSERT INTO telegram_deliveries (job_id, kind, chat_id, audience, body, body_hash, state, next_attempt_at, expires_at, created_at)
       VALUES ('broadcast:queued', 'broadcast', '12345', 'notice', 'queued notice', 'h', 'pending', ?, ?, ?)`,
    ).run(now, now + 3600, now);
    const { result, metadata } = await dispatchWithMetadata(harness);

    expect(result).toMatchObject({ status: "degraded", error: expect.stringContaining("fanout:") });
    expect(metadata).toMatchObject({ messagesSent: 1, deliveryV2: { planningErrors: [expect.stringMatching(/^fanout:/)] } });
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
  });

  it("holds freeze rows (fail closed) when retraction checks fail, while other kinds still drain", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    harness.seed({ subscribers: [{ chatId: "12345", lastActiveAt: now }, { chatId: "678", lastActiveAt: now }] });
    harness.sqlite.prepare(
      `INSERT INTO telegram_jobs (job_id, kind, payload_json, state, created_at, expires_at)
       VALUES ('freeze:tape-x', 'freeze', '{}', 'ready', ?, ?), ('broadcast:queued', 'broadcast', '{}', 'ready', ?, ?)`,
    ).run(now, now + 3600, now, now + 3600);
    const insert = harness.sqlite.prepare(
      `INSERT INTO telegram_deliveries (job_id, kind, chat_id, audience, body, body_hash, state, next_attempt_at, expires_at, created_at)
       VALUES (?, ?, ?, ?, 'body', 'h', 'pending', ?, ?, ?)`,
    );
    insert.run("freeze:tape-x", "freeze", "678", "alert", now, now + 3600, now);
    insert.run("broadcast:queued", "broadcast", "12345", "notice", now, now + 3600, now);
    // Retraction validation cannot read Tape this run.
    harness.sqlite.exec("DROP TABLE tape_events");
    const { result, metadata } = await dispatchWithMetadata(harness);

    expect(result.status).toBe("degraded");
    expect(metadata.deliveryV2).toMatchObject({ heldKinds: ["freeze", "freeze_batch"] });
    expect(metadata.deliveryV2.planningErrors).toEqual(expect.arrayContaining([expect.stringMatching(/^freeze-retraction:/)]));
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
    expect(harness.sqlite.prepare("SELECT state FROM telegram_deliveries WHERE kind = 'freeze'").get())
      .toEqual({ state: "pending" });
  });

  it("does not block live alerts when the roll-up step throws", async () => {
    const harness = createDispatchHarness();
    mockRunTelegramRollupStep.mockRejectedValueOnce(new Error("roll-up down"));
    seedDispatchSnapshots(harness, {
      safety: { "usdc-circle": { grade: "B", score: 70, methodologyVersion: "7.09" } },
      safetySource: { "usdc-circle": { grade: "C+", score: 66, methodologyVersion: "7.09" } },
    });
    harness.seed({
      safety: [{ stablecoinId: "usdc-circle", grade: "C+", score: 66 }],
      ...direct("12345", { safety: true }),
    });
    const metadata = await dispatchMetadata(harness);

    expect(mockRunTelegramRollupStep).toHaveBeenCalledOnce();
    expect(metadata).toMatchObject({ messagesSent: 1, deliveryV2: { rollupState: "failed" } });
  });

  it("names a thrown roll-up hook as the run's reason without inventing sub-step outcomes", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    harness.seed({ subscribers: [{ chatId: "12345", lastActiveAt: now }] });
    queueBroadcastRow(harness, now);
    mockRunTelegramRollupStep.mockRejectedValueOnce(new Error("roll-up down"));
    const { result, metadata } = await dispatchWithMetadata(harness);

    expect(result.status).toBe("degraded");
    expect(metadata).toMatchObject({
      reason: "telegram-rollup-step-failed",
      reasons: ["telegram-rollup-step-failed"],
      noWorkRun: false,
      messagesSent: 1,
    });
    // Unrelated live work and the sweep still run.
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
    expect(harness.sqlite.prepare("SELECT state FROM telegram_jobs WHERE job_id = 'broadcast:queued'").get())
      .toEqual({ state: "done" });
  });

  it.each([
    [{ rollup: "failed" }, ["telegram-rollup-failed"]],
    [{ rollup: "preset-resolution-failed" }, ["telegram-rollup-preset-resolution-failed"]],
    [{ freezeBatch: "failed" }, ["telegram-freeze-batch-failed"]],
    [{ rollup: "failed", freezeBatch: "failed" }, ["telegram-rollup-failed", "telegram-freeze-batch-failed"]],
  ] as const)("degrades on a returned roll-up step failure %j", async (states, reasons) => {
    const harness = createDispatchHarness();
    mockRunTelegramRollupStep.mockResolvedValueOnce({
      freezeBatch: { state: "freezeBatch" in states ? states.freezeBatch : "not-due", changes: 0 },
      rollup: { state: "rollup" in states ? states.rollup : "not-due", dueChats: 0, sentChats: 0, emptyChats: 0, deferredChats: 0 },
    });
    const { result, metadata } = await dispatchWithMetadata(harness);

    expect(result).toMatchObject({ status: "degraded", error: expect.stringContaining(reasons[0]) });
    expect(metadata).toMatchObject({ reason: reasons[0], reasons, noWorkRun: false });
  });

  it.each(["not-due", "empty", "queued"] as const)("keeps a successful %s roll-up step ok", async (freezeBatch) => {
    const harness = createDispatchHarness();
    mockRunTelegramRollupStep.mockResolvedValueOnce({
      freezeBatch: { state: freezeBatch, changes: 0 },
      rollup: { state: freezeBatch === "queued" ? "done" : "not-due", dueChats: 0, sentChats: 0, emptyChats: 0, deferredChats: 0 },
    });
    const { result, metadata } = await dispatchWithMetadata(harness);

    expect(result.status).toBeUndefined();
    expect(metadata.reason).toBeUndefined();
    expect(metadata.reasons).toBeUndefined();
  });

  it("degrades a caught fan-out page failure that never throws out of fan-out", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    harness.seed({ subscribers: [{ chatId: "12345", lastActiveAt: now }] });
    queueBroadcastRow(harness, now);
    // A page builder that throws is failed closed inside fan-out.
    harness.sqlite.prepare(
      `INSERT INTO telegram_jobs (job_id, kind, payload_json, state, created_at, expires_at)
       VALUES ('freeze_batch:bad', 'freeze_batch', 'null', 'planning', ?, ?)`,
    ).run(now, now + 3600);
    const { result, metadata } = await dispatchWithMetadata(harness);

    expect(result.status).toBe("degraded");
    expect(metadata).toMatchObject({
      reason: "fanout-page-failed",
      reasons: ["fanout-page-failed"],
      deliveryV2: { jobsFailedClosed: 1, planningErrors: [] },
      messagesSent: 1,
    });
    expect(harness.sqlite.prepare("SELECT state, cursor FROM telegram_jobs WHERE job_id = 'freeze_batch:bad'").get())
      .toEqual({ state: "planning", cursor: null });
  });

  it("orders simultaneous stage failures deterministically, planning first", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    harness.sqlite.prepare(
      `INSERT INTO telegram_jobs (job_id, kind, payload_json, state, created_at, expires_at)
       VALUES ('freeze_batch:bad', 'freeze_batch', 'null', 'planning', ?, ?)`,
    ).run(now, now + 3600);
    harness.sqlite.exec("DROP TABLE tape_events");
    mockRunTelegramRollupStep.mockResolvedValueOnce({
      freezeBatch: { state: "failed", changes: 0 },
      rollup: { state: "preset-resolution-failed", dueChats: 1, sentChats: 0, emptyChats: 0, deferredChats: 1 },
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.reason).toBe("telegram-planning-failed");
    expect(metadata.reasons).toEqual([
      "telegram-planning-failed",
      "fanout-page-failed",
      "telegram-rollup-preset-resolution-failed",
      "telegram-freeze-batch-failed",
    ]);
    expect(metadata.deliveryV2.planningErrors).toEqual(expect.arrayContaining([expect.stringMatching(/^freeze-retraction:/)]));
  });

  it("cancels a queued batch whose freeze claim was retracted at its blacklist source after planning", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    harness.seed({ subscribers: [{ chatId: "12345", lastActiveAt: now }, { chatId: "678", lastActiveAt: now }] });
    queueBroadcastRow(harness, now);
    harness.sqlite.prepare(
      `INSERT INTO blacklist_events
        (id, stablecoin, chain_id, chain_name, event_type, address, tx_hash, block_number,
         timestamp, amount_usd_at_event, config_key, contract_address, explorer_tx_url, explorer_address_url, suppression_reason)
        VALUES ('b-gone', 'USDC', 1, 'Ethereum', 'blacklist', '0x1', 'tx', 1, ?, 5000, 'k', '0x2', '', '', 'reorged')`,
    ).run(now);
    // The Tape row itself is not suppressed: only its source is.
    harness.sqlite.prepare(
      `INSERT INTO tape_events (event_id, type, severity, ts, title, summary, payload_json, source_table, source_row_id, transition, created_at)
       VALUES ('gone', 'freeze.blocked', 'warning', 1, 'x', 'x', '{}', 'blacklist_events', 'b-gone', 'opened', 1)`,
    ).run();
    harness.sqlite.prepare(
      `INSERT INTO telegram_jobs (job_id, kind, payload_json, state, created_at, expires_at)
       VALUES ('freeze_batch:0-1', 'freeze_batch', '{}', 'ready', ?, ?)`,
    ).run(now, now + 3600);
    harness.sqlite.prepare(
      `INSERT INTO telegram_deliveries (job_id, kind, chat_id, audience, body, body_hash, options_json, families, state, next_attempt_at, expires_at, created_at)
       VALUES ('freeze_batch:0-1', 'freeze_batch', '678', 'alert', 'USDC 1 freeze event, $5,000 known', 'h', ?, 'freeze', 'pending', ?, ?, ?)`,
    ).run(JSON.stringify({ freezeSourceKeys: ["freeze:gone"] }), now, now + 3600, now);
    const result = await dispatchTelegramAlerts(harness.db, "bot-token");

    expect(result.status).toBeUndefined();
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
    expect(harness.sqlite.prepare("SELECT state, attempts, reason FROM telegram_deliveries WHERE chat_id = '678'").get())
      .toEqual({ state: "cancelled", attempts: 0, reason: "freeze-claim-retracted" });
  });

  it("holds a freeze-bearing roll-up and degrades the run when freeze revalidation cannot read", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    harness.seed({ subscribers: [{ chatId: "12345", lastActiveAt: now }, { chatId: "678", lastActiveAt: now }] });
    queueBroadcastRow(harness, now);
    harness.sqlite.prepare(
      `INSERT INTO telegram_jobs (job_id, kind, payload_json, state, created_at, expires_at)
       VALUES ('rollup:2026-04-23:678', 'rollup', '{}', 'ready', ?, ?)`,
    ).run(now, now + 3600);
    harness.sqlite.prepare(
      `INSERT INTO telegram_deliveries (job_id, kind, chat_id, audience, body, body_hash, options_json, families, state, next_attempt_at, expires_at, created_at)
       VALUES ('rollup:2026-04-23:678', 'rollup', '678', 'alert', 'Daily changes', 'h', ?, 'freeze', 'pending', ?, ?, ?)`,
    ).run(JSON.stringify({ freezeSourceKeys: ["freeze:t1"] }), now, now + 3600, now);
    harness.sqlite.exec("DROP TABLE tape_events");
    const { result, metadata } = await dispatchWithMetadata(harness);

    expect(result.status).toBe("degraded");
    expect(metadata.reason).toBe("telegram-planning-failed");
    expect(metadata.deliveryV2.planningErrors).toEqual(expect.arrayContaining([expect.stringMatching(/^freeze-revalidation:/)]));
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
    expect(harness.sqlite.prepare("SELECT state, attempts, reason FROM telegram_deliveries WHERE chat_id = '678'").get())
      .toEqual({ state: "retry", attempts: 0, reason: "freeze-retraction-read-failed" });
  });

  it("holds a fresh severe safety drop for the dwell, so a one-run flip never alerts", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, {
      // Baseline B with no pending move: the drop to D is first seen this run.
      safety: { "usdc-circle": { grade: "B", score: 78, methodologyVersion: "7.09", pendingSinceSec: now } },
      safetySource: { "usdc-circle": { grade: "D", score: 44, methodologyVersion: "7.09" } },
    });
    harness.seed({
      safety: [{ stablecoinId: "usdc-circle", grade: "D", score: 44 }],
      ...direct("12345", { safety: true }),
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ eventsDetected: { safety: 0 }, messagesSent: 0 });
    expect(telegramDeliveryTranscript).toEqual([]);
    const baseline = JSON.parse(readCacheValue(harness.sqlite, "alert:safety-snapshot") ?? "{}");
    expect(baseline.snapshot["usdc-circle"]).toMatchObject({
      grade: "B",
      pendingKind: "severe-downgrade",
      pendingSinceSec: now,
    });
  });

  it("holds a settled severe drop inside the per-coin downgrade cooldown", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, {
      safety: { "usdc-circle": { grade: "B", score: 78, methodologyVersion: "7.09", lastAlertedAtSec: now - 3600 } },
      safetySource: { "usdc-circle": { grade: "D", score: 44, methodologyVersion: "7.09" } },
    });
    harness.seed({
      safety: [{ stablecoinId: "usdc-circle", grade: "D", score: 44 }],
      ...direct("12345", { safety: true }),
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ eventsDetected: { safety: 0 }, messagesSent: 0 });
    expect(telegramDeliveryTranscript).toEqual([]);
    // Held: the baseline keeps B, the pending clock and the cooldown clock, so
    // the drop is sent once the cooldown ends instead of being lost.
    const baseline = JSON.parse(readCacheValue(harness.sqlite, "alert:safety-snapshot") ?? "{}");
    expect(baseline.snapshot["usdc-circle"]).toMatchObject({
      grade: "B", pendingKind: "severe-downgrade", lastAlertedAtSec: now - 3600,
    });
  });

  it("holds a first-sighting DEWS escalation until a second computation", async () => {
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, { dews: { "usdc-circle": "CALM" } });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle", firstComputation: true }],
      ...direct("12345", { dews: true }),
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ eventsDetected: { dews: 0 }, messagesSent: 0 });
    expect(telegramDeliveryTranscript).toEqual([]);
    expect(JSON.parse(readCacheValue(harness.sqlite, "alert:dews-candidate-snapshot") ?? "{}")["usdc-circle"])
      .toMatchObject({ computations: 1 });
  });

  it("chunks resolved depeg IN queries above 100 changed coins", async () => {
    const now = Math.floor(Date.now() / 1000);
    const ids = Array.from({ length: 101 }, (_, index) => `synthetic-${index}`);
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, {
      depeg: Object.fromEntries(
        ids.map((id, index) => [
          id,
          { symbol: `S${index}`, direction: "below", deviationBps: 125, price: 0.9875, pegReference: 1 },
        ]),
      ),
    });
    harness.seed({
      depegs: ids.map((stablecoinId, index) => ({
        stablecoinId,
        symbol: `S${index}`,
        peakDeviationBps: 125,
        startedAt: now - 3_600,
        endedAt: now - 300,
        recoveryPrice: 1,
      })),
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.eventsDetected.depegResolved).toBe(101);
    expect(
      harness.operations
        .filter((entry) => entry.operation === "resolved-depeg-lookup")
        .map((entry) => entry.binds.length),
    ).toEqual([90, 11]);
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_jobs WHERE kind = 'alert'").get()).toEqual({
      count: 1,
    });
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("lets a per-coin DEWS threshold override a global all-stablecoin follow", async () => {
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, { dews: { "usdc-circle": "CALM" } });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle", band: "ALERT" }],
      subscribers: [{ chatId: "777", global: { dews: true } }],
      subscriptions: [{ chatId: "777", stablecoinId: "usdc-circle", alerts: { dews: true }, dewsMinBand: "WARNING" }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ subscribersNotified: 0, messagesSent: 0 });
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("lets a per-coin safety follow override the global material-only safety tier", async () => {
    const harness = createDispatchHarness();
    const safety = { "usdc-circle": { grade: "C+", score: 64, methodologyVersion: "7.09" } };
    seedDispatchSnapshots(harness, {
      safety: { "usdc-circle": { grade: "B", score: 65, methodologyVersion: "7.09" } },
      safetySource: safety,
    });
    harness.seed({
      safety: [{ stablecoinId: "usdc-circle", grade: "C+", score: 64 }],
      subscribers: [{ chatId: "777", global: { safety: true } }],
      subscriptions: [{ chatId: "777", stablecoinId: "usdc-circle", alerts: { safety: true } }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ subscribersNotified: 1, messagesSent: 1 });
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "777" })]);
  });

  it("lets a restrictive per-coin safety mode suppress the global safety tier", async () => {
    const harness = createDispatchHarness();
    const safety = { "usdc-circle": { grade: "C+", score: 66, methodologyVersion: "7.09" } };
    seedDispatchSnapshots(harness, {
      safety: { "usdc-circle": { grade: "B", score: 70, methodologyVersion: "7.09" } },
      safetySource: safety,
    });
    harness.seed({
      safety: [{ stablecoinId: "usdc-circle", grade: "C+", score: 66 }],
      subscribers: [{ chatId: "777", global: { safety: true } }],
      subscriptions: [
        { chatId: "777", stablecoinId: "usdc-circle", alerts: { safety: true }, safetyMode: "upgrade-only" },
      ],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ subscribersNotified: 0, messagesSent: 0 });
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("treats first-seen ids in a partial legacy safety snapshot as seed-only without alerting", async () => {
    const now = Math.floor(Date.now() / 1000);
    const updatedAt = now - 3_600;
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, {
      safety: JSON.stringify({ "usdc-circle": { grade: "A", score: 84 } }),
      safetySource: {
        "usdc-circle": { grade: "A", score: 84, methodologyVersion: "7.09" },
        "bold-liquity": { grade: "B+", score: 79, methodologyVersion: "7.09" },
      },
      updatedAt,
    });
    harness.seed({
      safety: [
        { stablecoinId: "usdc-circle", grade: "A", score: 84, recordedAt: updatedAt - 86_400 },
        {
          stablecoinId: "bold-liquity",
          grade: "B+",
          score: 79,
          prevGrade: "A-",
          prevScore: 80,
          recordedAt: updatedAt + 60,
        },
      ],
      ...direct("12345", { safety: true }, { stablecoinId: "bold-liquity" }),
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ eventsDetected: { safety: 0 }, subscribersNotified: 0 });
    expect(metadata).toMatchObject({ eventlessFastPath: true });
    expect(telegramDeliveryTranscript).toEqual([]);
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_jobs").get()).toEqual({ count: 0 });
    expect(readCacheValue(harness.sqlite, "alert:safety-snapshot")).toContain('"bold-liquity"');
    expect(readCacheValue(harness.sqlite, "alert:safety-snapshot")).toContain('"usdc-circle"');
  });

  it("ignores DEWS transitions to CALM/WATCH", async () => {
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, { dews: { "usdc-circle": "ALERT" } });
    harness.seed({ dews: [{ stablecoinId: "usdc-circle", score: 20, band: "WATCH" }] });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.eventsDetected.dews).toBe(0);
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("does not resend the same DEWS alert band after a silent WATCH/CALM dip", async () => {
    const harness = createDispatchHarness();
    seedDispatchSnapshots(harness, { dews: { "uusd-youves": "WATCH" }, dewsAlertable: { "uusd-youves": "ALERT" } });
    harness.seed({ dews: [{ stablecoinId: "uusd-youves", score: 39, band: "ALERT" }] });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ eventsDetected: { dews: 0 }, messagesSent: 0 });
    expect(telegramDeliveryTranscript).toEqual([]);
    expect(readCacheValue(harness.sqlite, "alert:dews-alertable-snapshot")).toContain('"uusd-youves":"ALERT"');
  });
});

// Durable counter read by `telegramBot.presetQueryFailures`
// (worker/src/lib/status/telegram-bot-stats.ts).
const PRESET_QUERY_FAILURE_CACHE_KEY = "telegram:preset-query-failure-count";

function readPersistedPresetFailureCount(harness: ReturnType<typeof createDispatchHarness>): number {
  return Number(readCacheValue(harness.sqlite, PRESET_QUERY_FAILURE_CACHE_KEY) ?? "0");
}

function sources(
  harness: ReturnType<typeof createDispatchHarness>,
  options: {
    dews?: Record<string, string>;
    dewsAlertable?: Record<string, string>;
    depeg?: Record<string, unknown>;
    reserve?: unknown;
    reserveDispatched?: string[];
    reserveObserved?: Record<string, number>;
    safety?: Record<string, { grade: string; score: number | null; methodologyVersion: string | null }>;
  } = {},
) {
  seedDispatchSnapshots(harness, { ...options, safetySource: options.safety });
}

/** A fresh depeg baseline plus a preset follower whose membership needs the cache. */
function seedPresetFollowerWithDepeg(harness: ReturnType<typeof createDispatchHarness>): void {
  const now = Math.floor(Date.now() / 1000);
  sources(harness, { depeg: {} });
  harness.seed({
    depegs: [
      {
        stablecoinId: "usdc-circle",
        symbol: "USDC",
        direction: "below",
        peakDeviationBps: 125,
        startedAt: now - 300,
      },
    ],
    subscribers: [{ chatId: "preset-chat" }],
    presets: [{ chatId: "preset-chat", presetId: "usd-top25", alerts: { depeg: true } }],
  });
}

function dewsDirect(chatId: string, options: Record<string, unknown> = {}) {
  return {
    dews: [{ stablecoinId: "usdc-circle", signals: { supply: { value: 45, available: true } } }],
    subscribers: [{ chatId, ...((options.subscriber as object) ?? {}) }],
    subscriptions: [
      { chatId, stablecoinId: "usdc-circle", alerts: { dews: true }, ...((options.subscription as object) ?? {}) },
    ],
  };
}

describe("dispatchTelegramAlerts", () => {
  beforeEach(resetDispatchTelegramAlertsTest);
  afterEach(cleanupDispatchTelegramAlertsTest);

  it("attaches snooze inline keyboard to every fresh subscriber alert", async () => {
    const harness = createDispatchHarness();
    sources(harness, { dews: { "usdc-circle": "CALM" } });
    harness.seed(dewsDirect("42"));
    await dispatchTelegramAlerts(harness.db, "bot-token");
    const keyboard = telegramDeliveryTranscript[0]?.options.replyMarkup as {
      inline_keyboard?: Array<Array<{ callback_data?: string }>>;
    };
    const callbackData = keyboard.inline_keyboard?.flat().map((button) => button.callback_data);

    expect(callbackData).toContain("coinsnooze:usdc-circle:24h");
    expect(callbackData).toContain("snooze:4h");
    expect(callbackData).toContain("fewer:usdc-circle:db:W");
    expect(callbackData).not.toContain("status:usdc-circle");
    expect(keyboard.inline_keyboard?.length).toBeLessThanOrEqual(2);
    expect(telegramDeliveryTranscript[0]?.html).toContain("<i>Via your watchlist · DEWS alerts</i>");
  });

  it("skips a chat whose alert_snooze_until_ts is in the future and reports chatsWithActiveSnooze", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    sources(harness, { dews: { "usdc-circle": "CALM" } });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle" }],
      subscribers: [
        { chatId: "A", snoozeUntil: now + 3_600 },
        { chatId: "B" },
      ],
      subscriptions: [
        { chatId: "A", stablecoinId: "usdc-circle", alerts: { dews: true } },
        { chatId: "B", stablecoinId: "usdc-circle", alerts: { dews: true } },
      ],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ messagesSent: 1, chatsWithActiveSnooze: 1 });
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "B" })]);
  });

  it("skips a global subscriber for a coin with an active per-coin snooze (P1-U10)", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    sources(harness, { dews: { "usdc-circle": "CALM" } });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle" }],
      subscribers: [{ chatId: "C", global: { dews: true } }],
      subscriptions: [{ chatId: "C", stablecoinId: "usdc-circle", snoozeUntil: now + 3_600 }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.messagesSent).toBe(0);
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("deduplicates 403 cleanup for a chat hit across multiple alert types", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    sources(harness, { dews: { "usdc-circle": "CALM" } });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle" }],
      depegs: [{ stablecoinId: "usdc-circle" }],
      subscribers: [
        {
          chatId: "42",
          global: { dews: true, depeg: true },
          consecutiveBlockCount: 1,
          consecutiveBlockFirstAt: now - 60,
        },
      ],
    });
    scriptTelegramDeliveries({
      ok: false,
      blocked: true,
      retryable: false,
      permanentFailure: true,
      statusCode: 403,
      errorClass: "blocked",
      delivery: "blocked",
      retryAfterSec: null,
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.blockedUsersCleanedUp).toBe(1);
    expect(
      harness.sqlite.prepare("SELECT alert_dews, alert_depeg FROM telegram_subscribers WHERE chat_id = '42'").get(),
    ).toEqual({ alert_dews: 0, alert_depeg: 0 });
  });

  it("does not resolve dynamic presets when no preset subscriber rows exist", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const harness = createDispatchHarness();
    sources(harness, { dews: { "usdc-circle": "CALM" } });
    harness.cache("stablecoins", STABLECOINS_CACHE_WITH_USDC);
    harness.seed(dewsDirect("direct-chat"));
    try {
      const metadata = await dispatchMetadata(harness);
      expect(metadata).toMatchObject({
        presetFailure: false,
        presetQueryFailures: 0,
        presetResolutionFailures: 0,
        subscribersNotified: 1,
        messagesSent: 1,
        noWorkRun: false,
      });
      expect(metadata).not.toHaveProperty("planningRowsWritten");
      expect(metadata).not.toHaveProperty("d1RowsWritten");
      expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "direct-chat" })]);
      expect(parseLogRecords(warnSpy).some((record) => record.action === "preset-resolution")).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("records and persists per-mode preset failure counters when preset resolution fails closed", async () => {
    const harness = createDispatchHarness();
    seedPresetFollowerWithDepeg(harness);
    // No `stablecoins` cache: resolveTelegramPresetTargets cannot resolve the
    // follower's preset, so the alert fan-out page fails closed.
    expect(readCacheValue(harness.sqlite, "stablecoins")).toBeNull();

    const metadata = await dispatchMetadata(harness);

    expect(metadata.deliveryV2.jobsFailedClosed).toBe(1);
    expect(metadata.presetFailure).toBe(true);
    expect(metadata.presetQueryFailures + metadata.presetResolutionFailures).toBeGreaterThanOrEqual(1);
    // /api/status.telegramBot.presetQueryFailures reads this durable counter.
    expect(readPersistedPresetFailureCount(harness)).toBeGreaterThanOrEqual(1);
    // The seed has no peak price, so only the basis-aware planner can retry it.
    expect(harness.sqlite.prepare("SELECT state FROM telegram_reference_alert_plans WHERE kind = 'alert'").get())
      .toEqual({ state: "planning" });
    expect(harness.sqlite.prepare("SELECT job_id FROM telegram_jobs WHERE state = 'planning'").all()).toEqual([]);
  });

  it("clears the preset failure counters on the next clean run", async () => {
    const harness = createDispatchHarness();
    seedPresetFollowerWithDepeg(harness);
    await dispatchTelegramAlerts(harness.db, "bot-token");
    expect(readPersistedPresetFailureCount(harness)).toBeGreaterThanOrEqual(1);

    // The cache becomes readable again; the retried planning job loads presets cleanly.
    harness.cache("stablecoins", STABLECOINS_CACHE_WITH_USDC);
    const metadata = await dispatchMetadata(harness);

    expect(metadata.deliveryV2.jobsFailedClosed).toBe(0);
    expect(metadata.presetFailure).toBe(false);
    expect(metadata.presetQueryFailures).toBe(0);
    expect(metadata.presetResolutionFailures).toBe(0);
    expect(readPersistedPresetFailureCount(harness)).toBe(0);
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "preset-chat" })]);
  });

  it("chunks a 120-coin depeg fan-out for one chat without losing coin identities", async () => {
    const now = Math.floor(Date.now() / 1000);
    const stablecoinIds = Array.from({ length: 120 }, (_, index) => `scale-depeg-${index.toString().padStart(3, "0")}`);
    const harness = createDispatchHarness();
    sources(harness);
    harness.seed({
      depegs: stablecoinIds.map((stablecoinId, index) => ({
        stablecoinId,
        symbol: `SD${index}`,
        peakDeviationBps: 150 + (index % 50),
      })),
      subscribers: [
        { chatId: "mega-chat", lastActiveAt: now },
      ],
      subscriptions: stablecoinIds.map((stablecoinId) => ({
        chatId: "mega-chat",
        stablecoinId,
        alerts: { depeg: true },
      })),
    });
    let metadata: Record<string, unknown> = {};
    for (let cycle = 0; cycle < 10; cycle++) {
      if (cycle > 0) vi.advanceTimersByTime(121_000);
      metadata = await dispatchMetadata(harness);
      if (metadata.cappedAtLimit !== true) break;
    }
    // Sent rows drop their body, so read the delivered chunks from the transport transcript.
    const megaMessages = harness.sqlite
      .prepare("SELECT seq AS chunk_index FROM telegram_deliveries WHERE chat_id = ? ORDER BY seq")
      .all("mega-chat")
      .map((row, index) => ({
        chunk_index: (row as { chunk_index: number }).chunk_index,
        html: telegramDeliveryTranscript[index]?.html ?? "",
      }));
    const targetCount = harness.sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_deliveries").get() as {
      count: number;
    };

    expect(metadata.eventsDetected).toMatchObject({ depeg: 120, depegTriggered: 120 });
    expect(metadata.cappedAtLimit).toBe(false);
    expect(megaMessages.length).toBeGreaterThan(1);
    expect(megaMessages.every((message) => message.html.length <= 4000)).toBe(true);
    expect(megaMessages.map((message) => message.chunk_index).sort((a, b) => a - b)).toEqual(
      Array.from({ length: megaMessages.length }, (_, index) => index),
    );
    expect(targetCount.count).toBe(megaMessages.length);
    for (let index = 0; index < stablecoinIds.length; index++) {
      expect(megaMessages.map((message) => message.html).join("\n")).toContain(`SD${index}`);
    }
    expect(readCacheValue(harness.sqlite, "telegram:dispatch-overflow-plan")).toBeNull();
  }, 90_000);

  it("never detects or sends retired launch alerts, even for legacy launch opt-ins", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    sources(harness, { dewsAlertable: {} });
    // A legacy baseline that still lists a now-active coin as pre-launch.
    harness.cache("alert:launch-snapshot", ["usdc-circle"], now - 60);
    harness.seed({
      subscribers: [{ chatId: "555", global: { launch: true } }],
      subscriptions: [{ chatId: "555", stablecoinId: "usdc-circle", alerts: { launch: true } }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ subscribersNotified: 0, messagesSent: 0 });
    expect(metadata.eventsDetected.launch ?? 0).toBe(0);
    expect(telegramDeliveryTranscript).toEqual([]);
    // The retired baseline key is left as-is (no longer read or written).
    expect(JSON.parse(readCacheValue(harness.sqlite, "alert:launch-snapshot") ?? "[]")).toEqual(["usdc-circle"]);
  });

  it("does not reset the reserve baseline when the producer snapshot is corrupt", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    sources(harness, { dewsAlertable: {}, reserve: "{", reserveDispatched: ["usdc-circle"], safety: {} });
    const cycle1 = await dispatchMetadata(harness);
    expect(cycle1).toMatchObject({
      eventlessFastPath: true,
      reserveSourceUnavailable: true,
      eventsDetected: { reserve: 0 },
    });
    expect(JSON.parse(readCacheValue(harness.sqlite, "alert:reserve-dispatched-snapshot") ?? "[]")).toEqual([
      "usdc-circle",
    ]);
    harness.cache(
      "alert:reserve-snapshot",
      { generation: ALERT_RESERVE_SOURCE_GENERATION, publishedAt: now, continuous: false, driftIds: ["usdc-circle"], observedSince: { "usdc-circle": now }, unavailableIds: [] },
      now,
    );
    const cycle2 = await dispatchMetadata(harness);

    expect(cycle2).toMatchObject({
      eventlessFastPath: true,
      reserveSourceUnavailable: true,
      reserveAlertSourceState: "recovering",
      eventsDetected: { reserve: 0 },
    });
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("delivers a new detected event when a depeg closes and reopens between snapshots", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createDispatchHarness();
    sources(harness, {
      depeg: {
        "usdc-circle": {
          stablecoinId: "usdc-circle",
          symbol: "USDC",
          direction: "below",
          deviationBps: 120,
          price: 0.988,
          pegReference: 1,
          eventId: 1,
        },
      },
    });
    harness.seed({
      depegs: [
        {
          stablecoinId: "usdc-circle",
          symbol: "USDC",
          direction: "below",
          peakDeviationBps: 120,
          startedAt: now - 1_800,
          endedAt: now - 60,
          recoveryPrice: 1,
        },
        {
          stablecoinId: "usdc-circle",
          symbol: "USDC",
          direction: "below",
          peakDeviationBps: 90,
          startPrice: 0.991,
          startedAt: now - 30,
        },
      ],
      subscribers: [{ chatId: "12345" }],
      subscriptions: [{ chatId: "12345", stablecoinId: "usdc-circle", alerts: { depeg: true } }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({
      eventsDetected: { depegTriggered: 1, depegResolved: 0, depegWorsening: 0 },
      subscribersNotified: 1,
      messagesSent: 1,
    });
    expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
    expect(
      harness.sqlite.prepare("SELECT kind, families, state FROM telegram_deliveries").get(),
    ).toMatchObject({ kind: "alert", families: "depeg", state: "sent" });
  });
});

// These transport scenarios need accepted DEWS, not pointerless diagnostic rows.
// Keep acceptance local to this suite so unavailable-source fixtures stay explicit.
function seedLaunchSubscriber() {
  const now = Math.floor(Date.now() / 1000);
  const harness = createBackoffDispatchHarness();
  seedDispatchSnapshots(harness, { dews: { "usdc-circle": "CALM" } });
  harness.seed({
    dews: [{ stablecoinId: "usdc-circle" }],
    subscribers: [{ chatId: "99999", direct: { launch: true }, global: { launch: true }, consecutiveBlockCount: 1, consecutiveBlockFirstAt: now - 60 }],
    subscriptions: [{ chatId: "99999", stablecoinId: "usdc-circle", alerts: { dews: true, launch: true } }],
  });
  expect(harness.sqlite.prepare("SELECT alert_launch, global_alert_launch FROM telegram_subscribers WHERE chat_id = '99999'").get())
    .toEqual({ alert_launch: 1, global_alert_launch: 1 });
  expect(harness.sqlite.prepare("SELECT alert_launch FROM telegram_subscriptions WHERE chat_id = '99999'").get())
    .toEqual({ alert_launch: 1 });
  return { now, harness };
}

function createBackoffDispatchHarness() {
  const harness = createBaseDispatchHarness();
  const seed = harness.seed;
  harness.seed = (input) => {
    seed(input);
    if (input.dews?.length) {
      const computedAt = Math.max(...input.dews.map((row) => row.computedAt ?? Math.floor(Date.now() / 1000)));
      harness.cache("dews:published-generation", {
        updatedAt: computedAt,
        source: "compute-dews",
        publishStatus: "published",
      }, computedAt);
    }
  };
  return harness;
}


describe("dispatchTelegramAlerts", () => {
  beforeEach(resetDispatchTelegramAlertsTest);
  afterEach(cleanupDispatchTelegramAlertsTest);

  it("records a fresh-send chat_not_found first strike without deactivating the subscriber", async () => {
    const harness = createBackoffDispatchHarness();
    seedDispatchSnapshots(harness, { dews: { "usdc-circle": "CALM" } });
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle" }],
      subscribers: [{ chatId: "99999" }],
      subscriptions: [{ chatId: "99999", stablecoinId: "usdc-circle", alerts: { dews: true } }],
    });
    scriptTelegramDeliveries({
      ok: false,
      blocked: true,
      retryable: false,
      permanentFailure: true,
      statusCode: 400,
      errorClass: "chat_not_found",
      delivery: "blocked",
      retryAfterSec: null,
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.blockedUsersCleanedUp).toBe(0);
    expect(
      harness.sqlite
        .prepare("SELECT consecutive_block_count, alert_dews FROM telegram_subscribers WHERE chat_id = '99999'")
        .get(),
    ).toEqual({ consecutive_block_count: 1, alert_dews: 0 });
    expect(
      harness.sqlite.prepare("SELECT alert_dews FROM telegram_subscriptions WHERE chat_id = '99999'").get(),
    ).toEqual({ alert_dews: 1 });
  });

  it("deactivates a fresh-send chat_not_found subscriber only on the second strike", async () => {
    const { now, harness } = seedLaunchSubscriber();
    scriptTelegramDeliveries({
      ok: false,
      blocked: true,
      retryable: false,
      permanentFailure: true,
      statusCode: 400,
      errorClass: "chat_not_found",
      delivery: "blocked",
      retryAfterSec: null,
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.blockedUsersCleanedUp).toBe(1);
    expect(
      harness.sqlite
        .prepare(
          "SELECT alert_dews, alert_launch, global_alert_launch FROM telegram_subscribers WHERE chat_id = '99999'",
        )
        .get(),
    ).toEqual({ alert_dews: 0, alert_launch: 0, global_alert_launch: 0 });
    expect(
      harness.sqlite.prepare("SELECT alert_dews, alert_launch FROM telegram_subscriptions WHERE chat_id = '99999'").get(),
    ).toEqual({ alert_dews: 0, alert_launch: 0 });

    const attemptedAtDisable = mockSendToChat.mock.calls.length;
    vi.advanceTimersByTime(121_000);
    harness.seed({
      dews: [{ stablecoinId: "usdc-circle", score: 92, band: "DANGER", computedAt: now + 121 }],
    });

    const nextMetadata = await dispatchMetadata(harness);
    expect(nextMetadata).toMatchObject({
      eventsDetected: { dews: 1 },
      subscribersNotified: 0,
      messagesSent: 0,
    });
    expect(mockSendToChat).toHaveBeenCalledTimes(attemptedAtDisable);
    expect(
      harness.sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_deliveries WHERE chat_id = '99999' AND state IN ('pending', 'retry')").get(),
    ).toEqual({ count: 0 });
  });

  // This case is the file's whole runtime (6.45s of 7.95s, measured 2026-09-09),
  // and the 3,665-subscriber burst is load-bearing: it is the smallest burst
  // above the production format budget, so a smaller one would make the
  // per-cycle bound below trivially true. The cost is production-side and
  // superlinear in the burst — per-flush target-plan verification (2.43s over
  // 204 correlated-count reads of the generation's target rows) plus per-send
  // job-counter reconciliation that re-aggregates every target of the job
  // (2.35s over 916 transition batches). The same file at 400 subscribers costs
  // 194ms, and the only phase seeding could skip (subscriber capture) is 110ms,
  // so pre-seeding target-plan state does not pay here.
  it("emits worsening depeg alerts when the configured bps step is crossed", async () => {
    const harness = createBackoffDispatchHarness();
    seedDispatchSnapshots(harness, {
      depeg: {
        "usdc-circle": {
          stablecoinId: "usdc-circle",
          symbol: "USDC",
          direction: "below",
          deviationBps: 120,
          price: 0.988,
          pegReference: 1,
        },
      },
    });
    harness.seed({
      depegs: [{ stablecoinId: "usdc-circle", peakDeviationBps: 260, startPrice: 0.974 }],
      subscribers: [{ chatId: "12345" }],
      subscriptions: [
        { chatId: "12345", stablecoinId: "usdc-circle", alerts: { depeg: true }, depegWorseningBpsStep: 100 },
      ],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.eventsDetected.depegWorsening).toBe(1);
    expect(telegramDeliveryTranscript[0]?.html).toContain("depeg deepened");
  });

  it("renders the active depeg peak price when a worsening event moved far past its opening price", async () => {
    const harness = createBackoffDispatchHarness();
    seedDispatchSnapshots(harness, {
      depeg: {
        "usdc-circle": {
          stablecoinId: "usdc-circle",
          symbol: "USDC",
          direction: "below",
          deviationBps: 3800,
          price: 0.62,
          pegReference: 1,
        },
      },
    });
    harness.seed({
      depegs: [{
        stablecoinId: "usdc-circle",
        peakDeviationBps: -5940,
        startPrice: 0.9884,
        peakPrice: 0.406,
      }],
      subscribers: [{ chatId: "12345" }],
      subscriptions: [
        { chatId: "12345", stablecoinId: "usdc-circle", alerts: { depeg: true }, depegWorseningBpsStep: 100 },
      ],
    });

    const metadata = await dispatchMetadata(harness);

    expect(metadata.eventsDetected.depegWorsening).toBe(1);
    expect(telegramDeliveryTranscript[0]?.html).toContain("depeg deepened to 59.4% below $1.00 ($0.4060)");
    expect(telegramDeliveryTranscript[0]?.html).toContain("Was 38.0% at the previous check");
    expect(telegramDeliveryTranscript[0]?.html).not.toContain("$0.9884");
  });

  it("does not call an unalerted intermediate peak the chat's last alert", async () => {
    const harness = createBackoffDispatchHarness();
    seedDispatchSnapshots(harness);
    harness.seed({
      depegs: [{
        stablecoinId: "usdc-circle", symbol: "USDC", direction: "below",
        peakDeviationBps: 510, startPrice: 0.949, peakPrice: 0.949,
      }],
      subscribers: [{ chatId: "12345" }],
      subscriptions: [{
        chatId: "12345", stablecoinId: "usdc-circle", alerts: { depeg: true }, depegWorseningBpsStep: 500,
      }],
    });

    // 5.1% opens the 500 bps bucket: the chat is alerted at 5.1%.
    await dispatchTelegramAlerts(harness.db, "bot-token");
    expect(telegramDeliveryTranscript).toHaveLength(1);
    expect(telegramDeliveryTranscript[0]?.html).toContain("5.1% below $1.00");

    // 9.9% stays inside the same bucket: not alerted, but the snapshot baseline advances.
    vi.advanceTimersByTime(300_000);
    harness.sqlite
      .prepare("UPDATE depeg_events SET peak_deviation_bps = ?, peak_price = ? WHERE stablecoin_id = ?")
      .run(990, 0.901, "usdc-circle");
    await dispatchTelegramAlerts(harness.db, "bot-token");
    expect(telegramDeliveryTranscript).toHaveLength(1);

    // 10.1% crosses the next bucket. 9.9% was observed but never sent to this
    // chat, so the message must not present it as the last alerted deviation.
    vi.advanceTimersByTime(300_000);
    harness.sqlite
      .prepare("UPDATE depeg_events SET peak_deviation_bps = ?, peak_price = ? WHERE stablecoin_id = ?")
      .run(1010, 0.899, "usdc-circle");
    await dispatchTelegramAlerts(harness.db, "bot-token");
    expect(telegramDeliveryTranscript).toHaveLength(2);
    expect(telegramDeliveryTranscript[1]?.html).toContain("depeg deepened to 10.1% below $1.00");
    expect(telegramDeliveryTranscript[1]?.html).not.toContain("last alert");
  });

  it("suppresses fresh global depeg alerts below the configured bps step", async () => {
    const harness = createBackoffDispatchHarness();
    seedDispatchSnapshots(harness);
    harness.seed({
      depegs: [{ stablecoinId: "usdc-circle", peakDeviationBps: 125 }],
      subscribers: [{ chatId: "global-123", global: { depeg: true }, globalDepegWorseningBpsStep: 250 }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({
      eventsDetected: { depeg: 1, depegTriggered: 1 },
      messagesSent: 0,
      subscribersNotified: 0,
    });
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it("sends fresh global depeg alerts when the configured bps step is met", async () => {
    const harness = createBackoffDispatchHarness();
    seedDispatchSnapshots(harness);
    harness.seed({
      depegs: [{ stablecoinId: "usdc-circle", peakDeviationBps: 260, startPrice: 0.974 }],
      subscribers: [{ chatId: "global-123", global: { depeg: true }, globalDepegWorseningBpsStep: 250 }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata).toMatchObject({ eventsDetected: { depegTriggered: 1 }, messagesSent: 1, subscribersNotified: 1 });
    expect(telegramDeliveryTranscript).toEqual([
      expect.objectContaining({ chatId: "global-123", html: expect.stringContaining("2.6% below $1.00") }),
    ]);
  });

  it("emits global worsening depeg alerts when the configured global bps step is crossed", async () => {
    const harness = createBackoffDispatchHarness();
    seedDispatchSnapshots(harness, {
      depeg: {
        "usdc-circle": {
          stablecoinId: "usdc-circle",
          symbol: "USDC",
          direction: "below",
          deviationBps: 120,
          price: 0.988,
          pegReference: 1,
        },
      },
    });
    harness.seed({
      depegs: [{ stablecoinId: "usdc-circle", peakDeviationBps: 260, startPrice: 0.974 }],
      subscribers: [{ chatId: "global-123", global: { depeg: true }, globalDepegWorseningBpsStep: 100 }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.eventsDetected.depegWorsening).toBe(1);
    expect(telegramDeliveryTranscript).toEqual([
      expect.objectContaining({ chatId: "global-123", html: expect.stringContaining("depeg deepened") }),
    ]);
  });

  it("clears retired launch alert flags when deactivating a blocked subscriber", async () => {
    const { harness } = seedLaunchSubscriber();
    scriptTelegramDeliveries({
      ok: false,
      blocked: true,
      retryable: false,
      permanentFailure: true,
      statusCode: 403,
      errorClass: "blocked",
      delivery: "blocked",
      retryAfterSec: null,
    });
    await dispatchTelegramAlerts(harness.db, "bot-token");

    expect(
      harness.sqlite
        .prepare("SELECT alert_launch, global_alert_launch FROM telegram_subscribers WHERE chat_id = '99999'")
        .get(),
    ).toEqual({ alert_launch: 0, global_alert_launch: 0 });
    expect(harness.sqlite.prepare("SELECT alert_launch FROM telegram_subscriptions WHERE chat_id = '99999'").get())
      .toEqual({ alert_launch: 0 });
  });

  it("does not emit a worsening alert when an active depeg flips direction (same stablecoin_id)", async () => {
    const harness = createBackoffDispatchHarness();
    seedDispatchSnapshots(harness, {
      depeg: { "usdc-circle": { symbol: "USDC", direction: "below", deviationBps: 50, price: 0.995, pegReference: 1 } },
    });
    harness.seed({
      depegs: [{ stablecoinId: "usdc-circle", direction: "above", peakDeviationBps: 100, startPrice: 1.01 }],
    });
    const metadata = await dispatchMetadata(harness);

    expect(metadata.eventsDetected).toMatchObject({ depegTriggered: 0, depegResolved: 0, depegWorsening: 0 });
  });
});

function seedFreezeTapeObservation(harness: DispatchHarness, now: number): void {
  // Fresh Tape input exercises independent freeze detection without a live audience.
  harness.sqlite
    .prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status) VALUES ('project-tape', ?, 1, 'ok')")
    .run(now - 5);
  harness.cache("alert:freeze-tape-cursor", "0", now);
  harness.sqlite
    .prepare(
      `INSERT INTO tape_events (
         event_id, type, severity, ts, title, summary, payload_json,
         source_table, source_row_id, transition, created_at
       ) VALUES ('freeze-observed', 'freeze.blocked', 'warning', ?, 'x', 'x', ?,
         'blacklist_events', 'blacklist-observed', 'opened', ?)`,
    )
    .run(
      now * 1000,
      JSON.stringify({
        stablecoin: "USDC",
        stablecoinId: "usdc-circle",
        chainName: "Ethereum",
        sourceEventId: "blacklist-observed",
      }),
      now,
    );
}

function seedQueuedDelivery(harness: DispatchHarness, kind = "broadcast", attempts = 0) {
  const now = Math.floor(Date.now() / 1000);
  harness.sqlite.prepare(
    `INSERT INTO telegram_jobs (job_id, kind, payload_json, state, created_at, expires_at)
     VALUES (?, ?, '{}', 'ready', ?, ?)`,
  ).run(`${kind}:queued`, kind, now, now + 3600);
  harness.sqlite.prepare(
    `INSERT INTO telegram_deliveries (job_id, kind, chat_id, audience, body, body_hash, state, attempts,
       next_attempt_at, expires_at, created_at)
     VALUES (?, ?, '12345', 'notice', 'queued notice', 'h', 'pending', ?, ?, ?, ?)`,
  ).run(`${kind}:queued`, kind, attempts, now, now + (attempts ? 7200 : 3600), now - attempts * 300);
}

function healthySources(
  harness: DispatchHarness,
  dews: Array<{ stablecoinId: string; score?: number; band?: "CALM" | "WATCH" | "ALERT" | "WARNING" | "DANGER" }> = [],
) {
  const now = Math.floor(Date.now() / 1000);
  const safety = { "usdc-circle": { grade: "B", score: 78, methodologyVersion: "7.09" } };
  harness.seed({ dews, cache: defaultDispatchCaches() });
  seedDispatchSnapshots(harness, {
    dews: { "usdc-circle": "CALM" }, safety, safetySource: safety, updatedAt: now - 60,
  });
}

describe("dispatchTelegramAlerts", () => {
  beforeEach(resetDispatchTelegramAlertsTest);
  afterEach(() => { vi.restoreAllMocks(); cleanupDispatchTelegramAlertsTest(); });

  it("skips when circuit breaker is open", async () => {
    mockShouldAttemptFetch.mockResolvedValue(false);
    const { db } = createBaseDispatchHarness();
    const result = await dispatchTelegramAlerts(db, "bot-token");
    const metadata = JSON.parse(result.metadata);

    expect(metadata).toHaveProperty("skipped", "circuit-open");
    // Detection still runs (here: the first-run seed); only transport is skipped.
    expect(metadata.snapshotSeeded).toBe(true);
    expect(metadata.deliveryV2).toMatchObject({ drainStoppedReason: "circuit-open", claimed: 0 });
    expect(result.itemCount).toBe(0);
    expect(telegramDeliveryTranscript).toEqual([]);
    expect(mockRecordOutcome).not.toHaveBeenCalled();
  });

  it("carries the freeze-outbox observation into the seed-path result", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createBaseDispatchHarness();
    seedFreezeTapeObservation(harness, now);
    const progressUpdates: CronProgressUpdate[] = [];
    const reportProgress = vi.fn(async (update: CronProgressUpdate) => {
      progressUpdates.push(update);
    });
    const result = await dispatchTelegramAlerts(harness.db, "bot-token", undefined, undefined, reportProgress);
    const metadata = JSON.parse(result.metadata);

    expect(metadata.snapshotSeeded).toBe(true);
    expect(metadata.eventsDetected.freeze).toBe(1);
    expect(metadata.noWorkRun).toBe(false);
    expect(metadata.deliveryV2).toMatchObject({ freezeState: "idle", freezeJobsCreated: 0 });
    expect(progressUpdates[progressUpdates.length - 1]).toMatchObject({ stage: "complete" });
  });

  it.each([true, false])("propagates signal/source aborts before delivery (%s)", async (preAborted) => {
    const controller = new AbortController();
    const error = new DOMException("dispatch deadline", "AbortError");
    if (preAborted) controller.abort(error);
    const { db } = createBaseDispatchHarness([{ operation: "active-snoozes", error }]);
    await expect(dispatchTelegramAlerts(db, "bot-token", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(mockRecordOutcome).not.toHaveBeenCalled();
    expect(telegramDeliveryTranscript).toEqual([]);
  });

  it.each(["snooze", "cache", "deadline"])("continues independent stages after %s source failure", async (failure) => {
    const sent = failure === "deadline" ? 0 : 1;
    const error = new Error("D1_ERROR: source load failed");
    const harness = createBaseDispatchHarness(failure === "snooze" ? [{ operation: "active-snoozes", error }] : []);
    healthySources(harness);
    harness.seed({ subscribers: [{ chatId: "12345" }] });
    seedQueuedDelivery(harness);
    seedQueuedDelivery(harness, "freeze");
    harness.sqlite.exec(`UPDATE telegram_jobs SET state = 'planning',
      payload_json = '{"scope":"all","messageHtml":"queued notice"}' WHERE kind = 'broadcast'`);
    seedFreezeTapeObservation(harness, Math.floor(Date.now() / 1000));
    const baselines = () => harness.sqlite.prepare("SELECT * FROM cache WHERE key LIKE '%snapshot' ORDER BY key").all();
    const before = baselines();
    const getCache = dbCache.getCache;
    if (failure !== "snooze") vi.spyOn(dbCache, "getCache").mockImplementation((db, key) => {
      if (key !== "alert:dews-snapshot") return getCache(db, key);
      if (!sent) vi.setSystemTime(Date.now() + TELEGRAM_DISPATCH_SOFT_DEADLINE_MS);
      return Promise.reject(error);
    });
    vi.spyOn(freezeJob, "cancelRetractedFreezeDeliveries").mockRejectedValue(error);
    const result = await dispatchTelegramAlerts(harness.db, "bot-token");
    const metadata = JSON.parse(result.metadata);

    expect(result).toMatchObject({ status: "degraded", itemCount: sent });
    expect(metadata).toMatchObject({ reason: "telegram-planning-failed", noWorkRun: false,
      snapshotSeeded: false, pendingAttempted: sent, pendingDrained: sent, pendingTotal: 2 - sent,
      chatsWithActiveSnooze: null, suppressedSafetyChangesAtSeed: null,
      safetyAlertSourceState: null, reserveAlertSourceState: null,
      safetyAlertsSuppressed: true, reserveAlertsSuppressed: true,
      eventsDetected: { dews: null, depeg: null, safety: null, reserve: null, freeze: 1 } });
    expect(metadata.authoritativePlanning.sourceEventFamilies).toBeNull();
    expect(metadata.deliveryV2).toMatchObject({ heldKinds: ["freeze", "freeze_batch"],
      fanoutPages: sent, jobsDone: sent, drainStoppedReason: sent ? "empty" : "deadline",
      planningErrors: [expect.stringMatching(/^source-loading:/), expect.stringMatching(/^freeze-retraction:/)] });
    expect(baselines()).toEqual(before);
    expect(harness.sqlite.prepare("SELECT kind FROM telegram_change_log").all()).toEqual([{ kind: "freeze" }]);
    expect(harness.sqlite.prepare("SELECT state FROM telegram_deliveries WHERE kind = 'freeze'").get())
      .toEqual({ state: "pending" });
    expect(harness.sqlite.prepare("SELECT state FROM telegram_jobs WHERE kind = 'broadcast'").get())
      .toEqual({ state: sent ? "done" : "planning" });
    expect(mockRunTelegramRollupStep).toHaveBeenCalledTimes(1);
    expect(mockRecordOutcome.mock.calls).toEqual([[harness.db, CIRCUIT_SOURCE.TELEGRAM_API, true]]);
    expect(telegramDeliveryTranscript).toEqual(sent ? [expect.objectContaining({ chatId: "12345" })] : []);
  });

  it("seeds snapshots on first run", async () => {
    const harness = createBaseDispatchHarness();
    const result = await dispatchTelegramAlerts(harness.db, "bot-token");
    const metadata = JSON.parse(result.metadata);

    expect(result.itemCount).toBe(0);
    expect(metadata).toMatchObject({
      snapshotSeeded: true,
      subscribersNotified: 0,
      safetyAlertSourceState: "missing",
      safetyAlertsSuppressed: true,
      noWorkRun: false,
    });
    // No DEWS rows were readable, so the three DEWS keys stay unwritten (R2).
    expect(readCacheValue(harness.sqlite, "alert:depeg-pending-recoveries")).toBe("{}");
    expect(readCacheValue(harness.sqlite, "alert:dews-snapshot")).toBeNull();
    expect(readCacheValue(harness.sqlite, "alert:reserve-observed-snapshot")).not.toBeNull();
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_jobs").get()).toEqual({ count: 0 });
    expect(mockRecordOutcome).toHaveBeenCalledTimes(1);
  });

  it("uses the eventless fast path without fan-out when snapshots are healthy and unchanged", async () => {
    const harness = createBaseDispatchHarness();
    healthySources(harness, [{ stablecoinId: "usdc-circle", score: 12, band: "CALM" }]);
    const result = await dispatchTelegramAlerts(harness.db, "bot-token");
    const metadata = JSON.parse(result.metadata);

    expect(result.itemCount).toBe(0);
    expect(metadata).toMatchObject({
      eventlessFastPath: true,
      eventsDetected: { dews: 0, depeg: 0, safety: 0, launch: 0 },
      messagesSent: 0,
      pendingAttempted: 0,
      noWorkRun: true,
    });
    expect(telegramDeliveryTranscript).toEqual([]);
    expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM telegram_jobs").get()).toEqual({ count: 0 });
  });

  it("publishes a retry-ceiling drop as a max-attempts fallback, not a permanent failure", async () => {
    const now = Math.floor(Date.now() / 1000);
    const harness = createBaseDispatchHarness();
    harness.seed({ subscribers: [{ chatId: "12345", lastActiveAt: now }] });
    // Nineteen transient retries put the next 429 at the defensive ceiling, inside TTL.
    seedQueuedDelivery(harness, "broadcast", 19);
    scriptTelegramDeliveries({
      ok: false,
      blocked: false,
      retryable: true,
      permanentFailure: false,
      statusCode: 429,
      errorClass: "rate_limit",
      delivery: "retryable_failure",
      retryAfterSec: 1,
    });

    const metadata = JSON.parse((await dispatchTelegramAlerts(harness.db, "bot-token")).metadata);

    // The row really did exhaust transient retries rather than hit a permanent
    // Telegram rejection.
    expect(
      harness.sqlite
        .prepare("SELECT state, attempts, reason FROM telegram_deliveries WHERE chat_id = '12345'")
        .get(),
    ).toEqual({ state: "failed", attempts: 20, reason: "max_attempts" });

    expect(metadata.pendingDropped).toBe(1);
    expect(metadata.pendingDroppedMaxAttemptsFallback).toBe(1);
    expect(metadata.pendingDroppedPermanentFailure).toBe(0);
  });

  describe("roll-up transitions commit with their baselines", () => {
    function seedDewsDeescalation(harness: DispatchHarness) {
      const now = Math.floor(Date.now() / 1000);
      healthySources(harness, [{ stablecoinId: "usdc-circle", score: 20, band: "WATCH" }]);
      // ALERT was the observed and alerted band; WATCH is an unsent de-escalation.
      for (const key of ["alert:dews-snapshot", "alert:dews-alertable-snapshot"])
        harness.cache(key, { "usdc-circle": "ALERT" }, now - 60);
      harness.cache("dews:published-generation", { updatedAt: now, source: "compute-dews", publishStatus: "published" }, now);
    }
    const dewsBaseline = (harness: DispatchHarness) =>
      JSON.parse(String(readCacheValue(harness.sqlite, "alert:dews-snapshot")));
    const dewsRows = (harness: DispatchHarness) =>
      harness.sqlite.prepare("SELECT kind, stablecoin_id FROM telegram_change_log WHERE kind = 'dews'").all();

    it("keeps an eventless DEWS de-escalation and its baseline across a failed change-log write", async () => {
      const harness = createBaseDispatchHarness();
      seedDewsDeescalation(harness);
      harness.sqlite.exec(
        "CREATE TRIGGER fail_change_log BEFORE INSERT ON telegram_change_log BEGIN SELECT RAISE(ABORT, 'change log unavailable'); END",
      );
      const failed = await dispatchTelegramAlerts(harness.db, "bot-token");
      const failedMetadata = JSON.parse(failed.metadata);

      expect(failed.status).toBe("degraded");
      expect(failedMetadata).toMatchObject({ reason: "telegram-planning-failed", reasons: ["telegram-planning-failed"] });
      expect(failedMetadata.deliveryV2.planningErrors).toEqual([expect.stringMatching(/^alert-detection:/)]);
      expect(dewsRows(harness)).toEqual([]);
      // The baseline was not consumed, so recovery can re-detect the move.
      expect(dewsBaseline(harness)).toEqual({ "usdc-circle": "ALERT" });

      harness.sqlite.exec("DROP TRIGGER fail_change_log");
      const recovered = await dispatchTelegramAlerts(harness.db, "bot-token");
      expect(recovered.status).toBeUndefined();
      expect(JSON.parse(recovered.metadata)).toMatchObject({ eventlessFastPath: true });
      expect(dewsRows(harness)).toEqual([{ kind: "dews", stablecoin_id: "usdc-circle" }]);
      expect(dewsBaseline(harness)).toEqual({ "usdc-circle": "WATCH" });

      await dispatchTelegramAlerts(harness.db, "bot-token");
      expect(dewsRows(harness)).toHaveLength(1);
    });

    it("rolls back the whole batch when a later statement fails, and still drains queued rows", async () => {
      const now = Math.floor(Date.now() / 1000);
      const harness = createBaseDispatchHarness();
      seedDewsDeescalation(harness);
      harness.seed({ subscribers: [{ chatId: "12345", lastActiveAt: now }] });
      seedQueuedDelivery(harness);
      // The change-log insert succeeds; a snapshot upsert later in the batch fails.
      harness.sqlite.exec(
        `CREATE TRIGGER fail_snapshot BEFORE UPDATE ON cache WHEN NEW.key = 'alert:depeg-snapshot'
         BEGIN SELECT RAISE(ABORT, 'snapshot write unavailable'); END`,
      );
      const result = await dispatchTelegramAlerts(harness.db, "bot-token");

      expect(result.status).toBe("degraded");
      expect(dewsRows(harness)).toEqual([]);
      expect(dewsBaseline(harness)).toEqual({ "usdc-circle": "ALERT" });
      expect(telegramDeliveryTranscript).toEqual([expect.objectContaining({ chatId: "12345" })]);
    });

    it("keeps a committed but unacknowledged batch: no duplicate transition on recovery", async () => {
      const harness = createBaseDispatchHarness();
      seedDewsDeescalation(harness);
      let loseAck = true;
      const lossy = new Proxy(harness.db, {
        get(target, property, receiver) {
          if (property === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              const results = await target.batch(statements);
              // The first batch that committed a transition loses its acknowledgement.
              if (loseAck && dewsRows(harness).length > 0) {
                loseAck = false;
                throw new Error("network: acknowledgement lost");
              }
              return results;
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      expect((await dispatchTelegramAlerts(lossy, "bot-token")).status).toBe("degraded");
      expect(dewsRows(harness)).toHaveLength(1);
      await dispatchTelegramAlerts(lossy, "bot-token");
      expect(dewsRows(harness)).toHaveLength(1);
      expect(dewsBaseline(harness)).toEqual({ "usdc-circle": "WATCH" });
    });

    it("bounds the admitted change-log cohort within one atomic batch", () => {
      // One safety and one DEWS entry per tracked asset, one reserve entry per
      // configured active asset; plus at most seven snapshot upserts, the
      // observed-safety upsert and the alert job. Catalog growth past the
      // 100-statement batch must be reviewed, never split into chunks.
      const tracked = WORKER_TRACKED_META_BY_ID.size;
      const reserve = WORKER_ACTIVE_STABLECOINS.filter(hasWorkerLiveReserves).length;
      const entries = Array.from({ length: tracked * 2 + reserve }, (_, index) => ({
        kind: "dews" as const,
        stablecoinId: `coin-${index}`,
        sourceKey: `dews:${index}`,
        observedAt: 1,
        payload: { symbol: "X", from: "ALERT", to: "WATCH", score: 1 },
      }));
      const changeLogStatements = buildTelegramChangeLogStatements(makeNoopD1({
        prepare: () => ({ bind: () => ({}) }),
      }), entries).length;
      expect(changeLogStatements + 7 + 1 + 1).toBeLessThanOrEqual(D1_BATCH_SIZE);
    });
  });

  // A failed snapshot write is isolated and named in deliveryV2.planningErrors,
  // so the same metadata must not also claim the write-back it did not commit
  // (docs/telegram-alerts.md#first-run--stale-snapshot-behavior).
  it.each(["seed", "eventless"])("does not claim an uncommitted %s snapshot write", async (stage) => {
    const harness = createBaseDispatchHarness();
    const seeding = stage === "seed";
    if (!seeding) healthySources(harness, [{ stablecoinId: "usdc-circle", score: 12, band: "CALM" }]);
    harness.sqlite.exec(
      `CREATE TRIGGER fail_write BEFORE ${seeding ? "INSERT" : "UPDATE"} ON cache
       ${seeding ? "" : "WHEN NEW.key = 'alert:depeg-snapshot'"}
       BEGIN SELECT RAISE(ABORT, 'cache write unavailable'); END`,
    );
    const failed = await dispatchTelegramAlerts(harness.db, "bot-token");
    const metadata = JSON.parse(failed.metadata);
    expect(failed.status).toBe("degraded");
    expect(metadata.deliveryV2.planningErrors).toEqual([expect.stringMatching(/^alert-detection:/)]);
    if (seeding) {
      expect(harness.sqlite.prepare("SELECT COUNT(*) AS count FROM cache").get()).toEqual({ count: 0 });
      expect(metadata.snapshotSeeded).toBe(false);
      harness.sqlite.exec("DROP TRIGGER fail_write");
      const recovered = await dispatchTelegramAlerts(harness.db, "bot-token");
      expect(JSON.parse(recovered.metadata).snapshotSeeded).toBe(true);
      expect(readCacheValue(harness.sqlite, "alert:depeg-snapshot")).not.toBeNull();
    } else {
      expect(metadata.eventlessFastPath).not.toBe(true);
    }
  });
});
