import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPruneCronHistory } from "../prune-cron-history";
import { runPruneDetailCache } from "../prune-detail-cache";
import { pruneStatusProbeRuns, runPruneStatusProbeRuns } from "../prune-status-probe-runs";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { CACHE_RETENTION_POLICIES, WORKER_CANARY_RUN_RETENTION_SEC } from "@shared/lib/retention-policy";
import { SAFETY_SCORE_CAPTURE_ARCHIVE_RETENTION_SEC } from "@shared/lib/safety-score-capture-archive";
import { MINT_BURN_RECONCILIATION_POLICY } from "@shared/lib/mint-burn-reconciliation-policy";
import { ACTIVE_IDS, FROZEN_IDS } from "@shared/lib/stablecoins/registry";
import { loadDetailWriteFailures } from "../cron-staleness-watchdog";
import { runTelegramRetentionCleanup } from "../telegram/maintenance/telegram-retention-cleanup";
import { prepareDeleteTelegramChatCacheStatements } from "../../telegram/store/subscriber-lifecycle";
import { cleanupStaleLiveReserveArtifacts } from "../../lib/live-reserves/store-write";
import { loadYieldHealthSummary } from "../../lib/status/yield-health";
import { persistActiveNativeEventQuotes } from "../../lib/native-peg-quote-cache";
import type { NativePegQuote } from "../../lib/native-peg-quotes";

const fixtures = createLatestSchemaFixtureTracker();
const createTestDb = fixtures.open;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-03T12:00:00Z"));
});
afterEach(() => {
  fixtures.closeAll();
  vi.useRealTimers();
});

function insert(sqlite: DatabaseSync, sql: string, ...values: unknown[]): void {
  sqlite.prepare(sql).run(...(values as never[]));
}

const select = (sqlite: DatabaseSync, sql: string) => sqlite.prepare(sql).all();

const archiveInsert = `INSERT INTO safety_score_capture_archive
        (generation_id, published_at, methodology_version, policy_digest, evaluation_build_digest,
         r2_key, object_sha256, object_bytes, archived_at)`;
const nowSec = () => Math.floor(Date.now() / 1000);
const ONE_WEEK_SEC = 7 * 86_400;
const TWO_DAYS_SEC = 2 * 86_400;
const TWO_WEEKS_SEC = 14 * 86_400;
const THIRTY_FIVE_DAYS_SEC = 35 * 86_400;

const utcDate = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

describe("runPruneCronHistory", () => {
  it("isolates history groups and reports every cap", async () => {
    const { db } = createTestDb();
    const batch = vi.spyOn(db, "batch");
    vi.spyOn(console, "info").mockImplementation(() => {});
    const result = await runPruneCronHistory(db);
    expect(batch.mock.calls.every(([statements]) => statements.length === 1)).toBe(true);
    const metadata = JSON.parse(result.metadata!);
    expect(Object.keys(metadata.retentionTruncated)).toEqual(expect.arrayContaining([
      "cronRuns", "producerHistory", "repairTasks", "canaryRuns", "recoveryCheckpoints",
      "selectorSnapshotDailyQuota", "blockTimestampCache", "mintBurnSupplyReconciliation", "slotExecutions", "reserveContinuationExecutions",
      "v9EvalQueueExecutions", "v9EvalRuns",
      "apiRequestConsumerStats", "siteDataRequestStats", "apiKeyRequestStats",
      "apiRequestSourceSamples", "siteDataRequestSamples",
      "safetyScoreJournal", "safetyScoreAttempts", "safetyScoreCaptureArchive",
    ]));
    expect(Object.values(metadata.retentionTruncated).every((flag) => flag === false)).toBe(true);
  });

  it("prunes daily reconciliation receipts by day, preserving the exact 95-day cutoff", async () => {
    const { db, sqlite } = createTestDb();
    const cutoff = nowSec() - MINT_BURN_RECONCILIATION_POLICY.retentionSec;
    for (const offset of [-1, 0, 1]) insert(sqlite, `INSERT INTO mint_burn_supply_reconciliation
      (config_key, day_ts, status, receipt_json, checked_at) VALUES ('leg', ?, 'unavailable', '{}', ?)`, cutoff + offset, nowSec());
    const result = await runPruneCronHistory(db);
    expect(JSON.parse(result.metadata!).mintBurnSupplyReconciliationDeleted).toBe(1);
    expect(select(sqlite, "SELECT day_ts FROM mint_burn_supply_reconciliation ORDER BY day_ts"))
      .toEqual([{ day_ts: cutoff }, { day_ts: cutoff + 1 }]);
  });

  it("retains producer boundaries and counters across slices", async () => {
    const { db, sqlite } = createTestDb();
    // Like Miniflare, include trigger writes in the D1 change count.
    const total = sqlite.prepare("SELECT total_changes() AS n");
    const execute = db.batch;
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      const before = Number(total.get()!.n);
      const round = await execute(statements);
      round[0].meta.changes = Number(total.get()!.n) - before;
      return round;
    });
    const now = nowSec();
    const row = `INSERT INTO worker_producer_history
      (idempotency_key, schedule_key, job, producer_path, producer_kind, invocation_id,
       invoked_at, completed_at, outcome, productive, calendar_period, created_at)`;
    sqlite.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 10001)
      ${row} SELECT 'old-' || id, 's', 'j', 'p', 'scheduled-job', 'old-' || id, 1, ?, 'ok', id % 2, NULL, 1 FROM n`)
      .run(now - 31 * 86400);
    for (const [days, kind, calendar] of [[30, "scheduled-job", null], [90, "budget-only", null], [550, "budget-only", "2024-01"]] as const) {
      for (const offset of [-1, 0, 1]) {
        const id = `${days}/${offset}`;
        insert(sqlite, `${row} VALUES (?, 's', 'j', 'p', ?, ?, 1, ?, 'ok', 1, ?, 1)`, id, kind, id, now - days * 86400 + offset, calendar);
      }
    }
    const result = await runPruneCronHistory(db);
    expect(result.itemCount).toBe(10004);
    expect(JSON.parse(result.metadata!).producerHistoryDeleted).toBe(10004);
    expect(select(sqlite, "SELECT idempotency_key AS id FROM worker_producer_history ORDER BY id")).toEqual(
      ["30/0", "30/1", "550/0", "550/1", "90/0", "90/1"].map((id) => ({ id })),
    );
    expect(select(sqlite, "SELECT producer_kind, invocation_count, productive_count FROM worker_producer_retained_counts ORDER BY producer_kind"))
      .toEqual(select(sqlite, `SELECT producer_kind, COUNT(*) AS invocation_count, SUM(productive) AS productive_count
        FROM worker_producer_history GROUP BY producer_kind ORDER BY producer_kind`));
  });

  it.each([
    ["api_request_source_samples", "apiRequestSourceSamples", "'public-api', 'external', 'unkeyed', 64, 1"],
    ["site_data_request_samples", "siteDataRequestSamples", "'pages-upstream-fetch', 'site-api', 64, 1"],
  ])("bounds the 35-day sampled drain for %s and retains its exact cutoff", async (table, key, dimensions) => {
    const { db, sqlite } = createTestDb();
    const cutoff = nowSec() - THIRTY_FIVE_DAYS_SEC;
    sqlite.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 20001)
      INSERT INTO ${table} SELECT ?, printf('route-%06d', id), '/api/test', ${dimensions} FROM n`).run(cutoff - 1);
    sqlite.prepare(`INSERT INTO ${table} VALUES (?, 'boundary', '/api/test', ${dimensions})`).run(cutoff);
    const result = await runPruneCronHistory(db);
    expect(JSON.parse(result.metadata!)).toMatchObject({
      [`${key}Deleted`]: 20_000,
      cutoffRequestTelemetrySec: cutoff,
      retentionTruncated: { [key]: true },
      requestTelemetryCappedAtLimit: { [key]: true },
    });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE bucket_start < ?`).get(cutoff)).toEqual({ count: 1 });
    expect(sqlite.prepare(`SELECT route_key FROM ${table} WHERE bucket_start = ?`).all(cutoff)).toEqual([{ route_key: "boundary" }]);
  });

  it("prunes only expired finished Queue executions and cascades their child attempts", async () => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    const cutoff = now - TWO_WEEKS_SEC;
    const executions = [
      ["expired", "finished", cutoff - 1],
      ["boundary", "finished", cutoff],
      ["recent", "finished", now],
      ["running", "running", null],
      ["reconciling", "reconciling", null],
    ] as const;
    for (const [id, state, finishedAt] of executions) {
      insert(sqlite, `INSERT INTO reserve_continuation_executions
        (delivery_id, schedule_key, slot_started_at, attempt_no, checkpoint_generation, queue_hash,
         items_done, phase, source_invocation_id, execution_owner, execution_generation, invocation_id,
         state, started_at, updated_at, deadline_ms, finished_at)
        VALUES (?, 'fourHourlyReserveSync', ?, 1, 1, 'hash', 1, 'reserve', 'head', ?, 1, ?, ?, ?, ?, ?, ?)`,
      id, cutoff - 100, id, id, state, cutoff - 100, cutoff - 100, (cutoff - 1) * 1000, finishedAt);
      insert(sqlite, `INSERT INTO reserve_continuation_child_attempts
        (attempt_key, delivery_id, schedule_key, slot_started_at, job, producer_path, producer_kind,
         invocation_id, attempt_no, execution_schedule_key, execution_slot_started_at,
         execution_invocation_id, execution_generation, execution_owner)
        VALUES (?, ?, 'fourHourlyReserveSync', ?, 'sync-live-reserves', 'fourHourlyReserveSync',
          'queue-recovery', ?, 1, 'fourHourlyReserveSync', ?, ?, 1, ?)`,
      id, id, cutoff - 100, id, cutoff - 100, id, id);
    }

    const result = await runPruneCronHistory(db);
    const retained = [{ id: "boundary" }, { id: "recent" }, { id: "reconciling" }, { id: "running" }];
    expect(select(sqlite, "SELECT delivery_id AS id FROM reserve_continuation_executions ORDER BY delivery_id")).toEqual(retained);
    expect(select(sqlite, "SELECT attempt_key AS id FROM reserve_continuation_child_attempts ORDER BY attempt_key")).toEqual(retained);
    expect(result.itemCount).toBe(1);
    expect(JSON.parse(result.metadata!)).toMatchObject({ retentionTruncated: { reserveContinuationExecutions: false } });
  });

  it("prunes expired terminal V9 eval runs and finished Queue executions and cascades staged chunks", async () => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    const cutoff = now - TWO_WEEKS_SEC;
    for (const [runId, stage, state, finishedAt] of [
      ["expired-done", "completed", "completed", cutoff - 1],
      ["expired-failed", "failed", "failed", cutoff - 1],
      ["boundary-sup", "superseded", "superseded", cutoff],
      ["active-run", "evaluating", "active", null],
    ] as const) {
      insert(sqlite, `INSERT INTO v9_eval_runs
        (run_id, schedule_key, slot_started_at, clock_sec, source_generation, base_input_generation_id,
         registry_fingerprint, evaluation_build_digest, plan_digest, policy_digest, chunk_count,
         stage, state, execution_owner, created_at, updated_at, finished_at)
        VALUES (?, 'v9PublicationOffset', ?, ?, 'src', 'base', 'reg', 'eval', 'plan', 'pol', 4, ?, ?, 'owner', ?, ?, ?)`,
      runId, cutoff - 100, cutoff - 100, stage, state, cutoff - 100, cutoff - 100, finishedAt);
      insert(sqlite, `INSERT INTO v9_eval_chunks
        (run_id, chunk_kind, chunk_index, part_index, encoding, payload, payload_bytes, payload_sha256, created_at)
        VALUES (?, 'card_shard', 0, 0, 'json', '{}', 2, 'sha', ?)`, runId, cutoff - 100);
      insert(sqlite, `INSERT INTO v9_eval_queue_executions
        (delivery_id, run_id, schedule_key, slot_started_at, stage, chunk_index, attempt_no, source_invocation_id,
         execution_owner, execution_generation, invocation_id, state, started_at, updated_at, deadline_ms, finished_at)
        VALUES (?, ?, 'v9PublicationOffset', ?, 'eval', 0, 1, 'src', 'owner', 1, ?, ?, ?, ?, ?, ?)`,
      `del-${runId}`, runId, cutoff - 100, `inv-${runId}`, finishedAt == null ? "running" : "finished",
      cutoff - 100, cutoff - 100, (cutoff - 1) * 1000, finishedAt);
    }
    const result = await runPruneCronHistory(db);
    expect(select(sqlite, "SELECT run_id AS id FROM v9_eval_runs ORDER BY run_id"))
      .toEqual([{ id: "active-run" }, { id: "boundary-sup" }]);
    expect(select(sqlite, "SELECT run_id AS id FROM v9_eval_chunks ORDER BY run_id"))
      .toEqual([{ id: "active-run" }, { id: "boundary-sup" }]);
    expect(select(sqlite, "SELECT delivery_id AS id FROM v9_eval_queue_executions ORDER BY delivery_id"))
      .toEqual([{ id: "del-active-run" }, { id: "del-boundary-sup" }]);
    expect(JSON.parse(result.metadata!)).toMatchObject({ retentionTruncated: { v9EvalQueueExecutions: false, v9EvalRuns: false } });
  });

  it("surfaces a missing repair table rather than treating the failed batch as empty", async () => {
    const { db, sqlite } = createTestDb();
    sqlite.exec("DROP TABLE worker_repair_tasks");
    insert(sqlite, "INSERT INTO block_timestamp_cache (chain_id, block_number, timestamp, updated_at) VALUES ('ethereum', 1, 1, 1)");
    const result = await runPruneCronHistory(db);
    expect(result).toMatchObject({ status: "degraded", itemCount: 1, error: expect.stringContaining("worker_repair_tasks") });
    expect(JSON.parse(result.metadata!)).toMatchObject({
      reason: "retention-group-failed", failedRetentionGroup: expect.arrayContaining([{ key: "repairTasks" }]),
      repairTasksDeleted: null, blockTimestampCacheDeleted: 1, retentionTruncated: { repairTasks: null },
    });
    expect(result.error).toContain("repairTasks");
  });

  it("attributes a producer window failure in metadata and error", async () => {
    const { db } = createTestDb();
    vi.setSystemTime(0); // Rotation day 0
    const execute = db.batch;
    let rounds = 0;
    vi.spyOn(db, "batch").mockImplementation((statements) => ++rounds === 3
      ? Promise.reject(new Error("window failed")) : execute(statements));
    const result = await runPruneCronHistory(db);
    const window = "calendar_period IS NULL AND producer_kind = 'budget-only'";
    expect(result).toMatchObject({ status: "degraded", error: expect.stringContaining(`producerHistory [${window}]: window failed`) });
    expect(JSON.parse(result.metadata!)).toMatchObject({
      reason: "retention-group-failed", failedRetentionGroup: [{ key: "producerHistory", window }],
    });
    const cancelled = { name: "AbortError", message: "cancelled" };
    vi.mocked(db.batch).mockRejectedValueOnce(cancelled);
    await expect(runPruneCronHistory(db)).rejects.toBe(cancelled);
  });

  it("preserves the smaller repair-task ceiling and leaves failed tasks untouched", async () => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    sqlite.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 50000)
      INSERT INTO worker_repair_tasks (task_id, kind, subject_id, state, created_at, updated_at)
      SELECT 'repair-' || id, 'test', CAST(id AS TEXT), 'closed', ?, ? FROM n`).run(now, now - ONE_WEEK_SEC - 1);
    insert(sqlite, "INSERT INTO worker_repair_tasks (task_id, kind, subject_id, state, created_at, updated_at) VALUES ('failed', 'test', 'failed', 'failed', ?, ?)", now, now - ONE_WEEK_SEC - 1);
    const result = await runPruneCronHistory(db);
    expect(JSON.parse(result.metadata!)).toMatchObject({ repairTasksDeleted: 20_000, retentionTruncated: { repairTasks: true } });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM worker_repair_tasks").get()).toEqual({ count: 30_001 });
  });

  it("throws before D1 work when the cron signal is already aborted", async () => {
    const { db } = createTestDb();
    const controller = new AbortController();
    controller.abort(new Error("cron history prune aborted"));

    await expect(runPruneCronHistory(db, controller.signal)).rejects.toThrow("cron history prune aborted");
  });

  it("prunes both Safety evidence stores at 120 days while retaining the exact boundary", async () => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    const cutoff = now - 120 * 86_400;
    for (const [id, clock] of [["old", cutoff - 1], ["boundary", cutoff]] as const) {
      insert(sqlite, `INSERT INTO safety_score_publication_journal
        (generation_id, stablecoin_id, published_at, methodology_version, policy_digest, evaluation_build_digest, compact_digest, compact_json, input_lineage_json)
        VALUES (?, 'coin', ?, '10.12', 'policy', 'build', 'digest', '{}', '{}')`, id, clock);
      insert(sqlite, `INSERT INTO safety_score_publication_attempts
        (attempt_id, generation_id, attempted_at, published_at, outcome, hold_reason_codes_json, methodology_version, policy_digest, evaluation_build_digest, input_lineage_json)
        VALUES (?, ?, ?, ?, 'held', '["dex-stale"]', '10.12', 'policy', 'build', '{}')`, id, id, clock, clock);
    }
    const result = await runPruneCronHistory(db);
    expect(sqlite.prepare("SELECT generation_id FROM safety_score_publication_journal").all()).toEqual([{ generation_id: "boundary" }]);
    expect(sqlite.prepare("SELECT attempt_id FROM safety_score_publication_attempts").all()).toEqual([{ attempt_id: "boundary" }]);
    expect(JSON.parse(result.metadata!)).toMatchObject({
      safetyScoreJournalDeleted: 1, safetyScoreAttemptsDeleted: 1, cutoffSafetyScoreJournalSec: cutoff,
      safetyScoreJournalCappedAtLimit: false, safetyScoreAttemptsCappedAtLimit: false,
    });
  });

  it("prunes only the 180-day archive index expiry and retains every newer generation", async () => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    const cutoff = now - SAFETY_SCORE_CAPTURE_ARCHIVE_RETENTION_SEC;
    const rows = [["expired", cutoff - 1], ["boundary", cutoff], ["recent-1", now - 100], ["recent-2", now - 99]] as const;
    for (const [id, clock] of rows) {
      insert(sqlite, `${archiveInsert}
        VALUES (?, ?, '10.12', 'policy', 'build', ?, 'digest', 123, ?)`, id, clock, `captures/${id}`, now);
    }
    const result = await runPruneCronHistory(db);
    expect(sqlite.prepare("SELECT generation_id FROM safety_score_capture_archive ORDER BY published_at").all())
      .toEqual([{ generation_id: "boundary" }, { generation_id: "recent-1" }, { generation_id: "recent-2" }]);
    expect(result.itemCount).toBe(1);
    expect(JSON.parse(result.metadata!)).toMatchObject({
      safetyScoreCaptureArchiveDeleted: 1, safetyScoreCaptureArchiveCappedAtLimit: false,
      cutoffSafetyScoreCaptureArchiveSec: cutoff,
    });
  });

  it("caps archive-index expiry at 100,000 rows and reports the remaining backlog", async () => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    const cutoff = now - SAFETY_SCORE_CAPTURE_ARCHIVE_RETENTION_SEC;
    sqlite.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 100001)
      ${archiveInsert}
      SELECT printf('generation-%06d', id), ?, '10.12', 'policy', 'build',
        printf('captures/%d', id), 'digest', 123, ? FROM n`).run(cutoff - 1, now);
    const result = await runPruneCronHistory(db);
    expect(result.itemCount).toBe(100_000);
    expect(JSON.parse(result.metadata!)).toMatchObject({
      safetyScoreCaptureArchiveDeleted: 100_000, safetyScoreCaptureArchiveCappedAtLimit: true,
    });
    expect(sqlite.prepare("SELECT generation_id FROM safety_score_capture_archive").all())
      .toEqual([{ generation_id: "generation-100001" }]);
  });

  it("caps the cron_runs backlog at 100,000 rows, deletes oldest first, and flags truncation", async () => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    const cutoff = now - ONE_WEEK_SEC;
    sqlite.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 100001)
      INSERT INTO cron_runs (job, started_at, duration_ms, status)
      SELECT 'sync-stablecoins', ? - id, 1, 'ok' FROM n`).run(cutoff);

    const result = await runPruneCronHistory(db);

    expect(select(sqlite, "SELECT started_at FROM cron_runs")).toEqual([{ started_at: cutoff - 1 }]);
    expect(result.itemCount).toBe(100_000);
    expect(JSON.parse(result.metadata!)).toMatchObject({
      cronRunsDeleted: 100_000,
      retentionTruncated: { cronRuns: true, blockTimestampCache: false, slotExecutions: false, producerHistory: false,
        repairTasks: false, canaryRuns: false, recoveryCheckpoints: false },
    });
  });

  it.each([
    {
      label: "removes cron_runs older than 7 days and keeps newer rows",
      sql: "INSERT INTO cron_runs (job, started_at, duration_ms, status) VALUES ('sync-stablecoins', ?, 1, 'ok')",
      rows: (now: number) => [-1, 0].map((offset) => [now - ONE_WEEK_SEC + offset]),
      table: "cron_runs", clock: "started_at", key: "cronRuns", window: ONE_WEEK_SEC, keptAge: ONE_WEEK_SEC,
      cutoffKey: "cutoffCronRunsSec",
    },
    {
      label: "removes cron_slot_executions older than 14 days and keeps newer rows",
      sql: "INSERT INTO cron_slot_executions (slot_key, slot_started_at, state, execution_owner, started_at, updated_at) VALUES ('quarterHourly', ?, 'finished', 'test', ?, ?)",
      rows: (now: number) => [TWO_WEEKS_SEC + 3600, 3600].map((age) => [now - age, now, now]),
      table: "cron_slot_executions", clock: "slot_started_at", key: "slotExecutions", window: TWO_WEEKS_SEC, keptAge: 3600,
      cutoffKey: "cutoffSlotExecutionsSec",
    },
    {
      label: "removes selector snapshot daily quota rows older than 2 days and keeps newer rows",
      sql: "INSERT INTO selector_snapshot_daily_quota (quota_date, ip_hash, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)",
      rows: (now: number) => [[utcDate(now - TWO_DAYS_SEC - 86_400), "old", now, now], [utcDate(now - 3600), "new", now, now]],
      table: "selector_snapshot_daily_quota", clock: "quota_date", key: "selectorSnapshotDailyQuota", window: TWO_DAYS_SEC, keptAge: 3600,
      cutoffKey: "cutoffSelectorSnapshotDailyQuotaDate",
    },
    {
      label: "removes block timestamp cache rows older than 14 days and keeps newer rows",
      sql: "INSERT INTO block_timestamp_cache (chain_id, block_number, timestamp, updated_at) VALUES ('ethereum', ?, ?, ?)",
      rows: (now: number) => [[1, TWO_WEEKS_SEC + 3600], [2, 3600]].map(([block, age]) => [block, now, now - age]),
      table: "block_timestamp_cache", clock: "updated_at", key: "blockTimestampCache", window: TWO_WEEKS_SEC, keptAge: 3600,
      cutoffKey: "cutoffBlockTimestampCacheSec",
    },
    ...[
      ["Worker", "api_request_consumer_stats", "apiRequestConsumerStats", "lane, consumer_class", "'public-api', 'external'"],
      ["Pages", "site_data_request_stats", "siteDataRequestStats", "delivery_path, upstream_lane", "'pages-cache-hit', ''"],
      ["per-key", "api_key_request_stats", "apiKeyRequestStats", "api_key_id", "1"],
    ].map(([label, table, key, columns, dimensions]) => {
      const extra = label === "per-key" ? "" : ", route_key, route_path";
      return {
        label: `removes ${label} request attribution older than 35 days and reports the count`,
        sql: `INSERT INTO ${table} (bucket_start${extra}, ${columns}, request_count) VALUES (?${extra ? ", ?, ?" : ""}, ${dimensions}, 1)`,
        rows: (now: number) => ([[-1, "old"], [0, "boundary"]] as const).map(([offset, id]) =>
          [now - THIRTY_FIVE_DAYS_SEC + offset, ...(extra ? [id, `/api/${id}`] : [])]),
        table, clock: "bucket_start", key, window: THIRTY_FIVE_DAYS_SEC, keptAge: THIRTY_FIVE_DAYS_SEC,
        cutoffKey: "cutoffRequestTelemetrySec",
      };
    }),
  ])("$label", async ({ sql, rows, table, clock, key, window, keptAge, cutoffKey }) => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    for (const row of rows(now)) insert(sqlite, sql, ...row);

    const result = await runPruneCronHistory(db);
    const metadata = JSON.parse(result.metadata!) as Record<string, number | string>;

    const value = (time: number) => clock === "quota_date" ? utcDate(time) : time;
    expect(select(sqlite, `SELECT ${clock} FROM ${table}`)).toEqual([{ [clock]: value(now - keptAge) }]);
    expect(metadata[`${key}Deleted`]).toBe(1);
    expect(metadata[cutoffKey]).toBe(value(now - window));
    expect(result.status).toBe("ok");
  });

  it.each([
    {
      label: "removes terminal repair tasks older than 7 days and keeps active or newer rows",
      table: "worker_repair_tasks", columns: "task_id, kind, subject_id, state, created_at, updated_at",
      rows: (now: number) => [
        ["closed", "test", "closed", "closed", now, now - ONE_WEEK_SEC - 3600],
        ["open", "test", "open", "open", now, now - ONE_WEEK_SEC - 3600],
        ["cancelled", "test", "cancelled", "cancelled", now, now - 3600],
      ],
      projection: "state, updated_at", order: "task_id", deletedKey: "repairTasksDeleted", deleted: 1,
      expected: (now: number) => [{ state: "cancelled", updated_at: now - 3600 }, { state: "open", updated_at: now - ONE_WEEK_SEC - 3600 }],
    },
    {
      label: "removes worker_canary_runs older than 14 days and keeps newer rows",
      table: "worker_canary_runs", columns: "id, check_id, idempotency_key, status, severity, observed_at",
      rows: (now: number) => [
        ["old", "test", "old", "ok", "info", now - WORKER_CANARY_RUN_RETENTION_SEC - 3600],
        ["new", "test", "new", "ok", "info", now - 3600],
      ],
      projection: "observed_at", order: "id", deletedKey: "canaryRunsDeleted", deleted: 1,
      expected: (now: number) => [{ observed_at: now - 3600 }],
    },
    {
      label: "removes terminal recovery checkpoints older than 14 days without deleting recoverable work",
      table: "worker_scheduled_checkpoints",
      columns: "schedule_key, slot_started_at, job, attempt_no, invocation_id, queue_hash, state, created_at, updated_at",
      rows: (now: number) => ["completed", "platform_abandoned", "ready", "failed"].map((state, index) =>
        ["test", now + index, state, 1, state, "hash", state, now, now - (index === 3 ? 3600 : TWO_WEEKS_SEC + 3600)]),
      projection: "state, updated_at", order: "slot_started_at", deletedKey: "recoveryCheckpointsDeleted", deleted: 2,
      expected: (now: number) => [{ state: "ready", updated_at: now - TWO_WEEKS_SEC - 3600 }, { state: "failed", updated_at: now - 3600 }],
    },
  ])("$label", async ({ table, columns, rows, projection, order, deletedKey, deleted, expected }) => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    for (const row of rows(now)) insert(sqlite, `INSERT INTO ${table} (${columns}) VALUES (${row.map(() => "?")})`, ...row);
    const result = await runPruneCronHistory(db);
    expect(select(sqlite, `SELECT ${projection} FROM ${table} ORDER BY ${order}`)).toEqual(expected(now));
    expect(JSON.parse(result.metadata!)[deletedKey]).toBe(deleted);
  });

  it("returns ok with zero counts when no rows are past either cutoff", async () => {
    const { db, sqlite } = createTestDb();
    const now = nowSec();
    insert(sqlite, "INSERT INTO cron_runs (job, started_at, duration_ms, status) VALUES (?, ?, ?, ?)", "sync-stablecoins", now - 3600, 1, "ok");
    insert(sqlite, "INSERT INTO cron_slot_executions (slot_key, slot_started_at, state, execution_owner, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", "quarterHourly", now - 3600, "finished", "test", now, now - 3600);

    const result = await runPruneCronHistory(db);

    expect(result.status).toBe("ok");
    expect(result.itemCount).toBe(0);
    const metadata = JSON.parse(result.metadata!);
    expect(metadata.cronRunsDeleted).toBe(0);
    expect(metadata.slotExecutionsDeleted).toBe(0);
    expect(select(sqlite, "SELECT * FROM cron_runs")).toHaveLength(1);
    expect(select(sqlite, "SELECT * FROM cron_slot_executions")).toHaveLength(1);
  });
});

const createProbeDb = () => createTestDb().db;

async function seedProbeRuns(db: D1Database, count: number, createdAt: number, statuses: Array<"healthy" | "degraded" | "stale">) {
  for (let i = 0; i < count; i++) await db.prepare(`INSERT INTO status_probe_runs
    (status, sample_count, pass_count, fail_count, p95_latency_ms, details_json, created_at)
    VALUES (?, 50, 50, 0, 100, '{}', ?)`).bind(statuses[i % statuses.length], createdAt).run();
}

describe("pruneStatusProbeRuns", () => {
  it("throws before D1 work when the cron signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("probe prune aborted"));

    await expect(runPruneStatusProbeRuns(createProbeDb(), controller.signal)).rejects.toThrow("probe prune aborted");
  });

  it("threads an aborted signal into the direct D1 prune helper", async () => {
    const db = createProbeDb();
    const now = nowSec();
    const cutoffSec = now - 90 * 86_400;
    await seedProbeRuns(db, 1, now - 91 * 86_400, ["healthy"]);

    const controller = new AbortController();
    controller.abort(new Error("probe prune helper aborted"));

    await expect(pruneStatusProbeRuns(db, { cutoffSec, batchSize: 100, signal: controller.signal })).rejects.toThrow(
      "probe prune helper aborted",
    );
    const remaining = await db.prepare("SELECT COUNT(*) AS cnt FROM status_probe_runs").first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(1);
  });

  it("deletes rows older than cutoffSec and stops at batchSize", async () => {
    const db = createProbeDb();
    const now = nowSec();
    const cutoffSec = now - 90 * 86_400;
    await seedProbeRuns(db, 150, now - 91 * 86_400, ["healthy", "degraded", "stale"]);
    await seedProbeRuns(db, 10, now - 300, ["healthy"]);

    expect(await pruneStatusProbeRuns(db, { cutoffSec, batchSize: 100 })).toEqual({ deleted: 100, cappedAtLimit: true });

    expect(await pruneStatusProbeRuns(db, { cutoffSec, batchSize: 100 })).toEqual({ deleted: 50, cappedAtLimit: false });

    const remaining = await db.prepare("SELECT COUNT(*) AS cnt FROM status_probe_runs").first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(10);
  });

  it("reports cappedAtLimit in run metadata when the 90-day backlog fills the batch", async () => {
    const db = createProbeDb();
    const now = nowSec();
    const expectedCutoffSec = now - 90 * 86_400;
    await db.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 10000)
      INSERT INTO status_probe_runs
        (status, sample_count, pass_count, fail_count, p95_latency_ms, details_json, created_at)
      SELECT 'healthy', 50, 50, 0, 100, '{}', ? FROM n`).bind(expectedCutoffSec - 1).run();

    const result = await runPruneStatusProbeRuns(db);
    const metadata = JSON.parse(result.metadata!);

    expect(metadata).toMatchObject({ deleted: 10_000, cappedAtLimit: true });
    const remaining = await db.prepare("SELECT COUNT(*) AS cnt FROM status_probe_runs").first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(0);
  });
});

describe("runPruneDetailCache", () => {
  // Restores the Date.now spies before the file-level afterEach returns to real timers.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sweeps only expired telemetry and reviewed retired versions, keeping exact TTL boundaries and live namespaces", async () => {
    const { sqlite, db } = createTestDb();
    const now = Math.floor(Date.now() / 1000);
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const cutoff = now - 30 * 86_400;
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, '{}', ?)");
    for (const [key, clock] of [
      ["cron:event:old:failure", cutoff - 1],
      ["cron:budget-surface:old", cutoff - 1],
      ["ops:d1-capacity:v1", cutoff - 1],
      ["ops:d1-table-growth:v1", cutoff - 1],
      ["cron:event:boundary:failure", cutoff],
      ["cron:budget-surface:fresh", now],
      ["mint-burn-flows:v1:aggregate:24", now],
      ["mint-burn-flows:v2:coin:usdt:24", now],
      ["mint-burn-flows:v3:aggregate:24", now],
      ["blacklist:summary:producer:v1", now],
      ["blacklist:summary:producer:v2", now],
      ["mint-burn-flows:v4:aggregate:24", cutoff - 1],
      ["blacklist:summary:producer:v3", cutoff - 1],
      ["blacklist:summary:producer:v4", cutoff - 1],
      ["blacklist:gap-metrics:v2:86400:core", now],
      ["blacklist:gap-metrics:producer:v2:3600:full", now],
      ["blacklist:summary:producer:v5", cutoff - 1],
      ["blacklist:gap-metrics:v3:86400:core", cutoff - 1],
      ["blacklist:gap-metrics:producer:v3:86400:full", cutoff - 1],
      ["blacklist:summary:producer:v2:unreviewed", cutoff - 1],
      ["ops:unreviewed", cutoff - 1],
      ["stablecoins", cutoff - 1],
      ["report-cards:v9", cutoff - 1],
      ["rpc:dwellir:credits:v1:2026-10", cutoff - 1],
    ] as const) insert.run(key, clock);
    const result = await runPruneDetailCache(db);
    expect(result.itemCount).toBe(13);
    expect(sqlite.prepare("SELECT key FROM cache ORDER BY key").all().map((row) => row.key)).toEqual([
      "blacklist:gap-metrics:producer:v3:86400:full", "blacklist:gap-metrics:v3:86400:core",
      "blacklist:summary:producer:v2:unreviewed", "blacklist:summary:producer:v5",
      "cron:budget-surface:fresh", "cron:event:boundary:failure",
      "mint-burn-flows:v4:aggregate:24", "ops:unreviewed", "report-cards:v9",
      "rpc:dwellir:credits:v1:2026-10", "stablecoins",
    ]);
    const metadata = JSON.parse(result.metadata!);
    expect(metadata.cacheHygiene.retiredMintBurnV1).toEqual({ deleted: 1, retentionTruncated: false });
    expect(metadata.cacheHygiene.retiredBlacklistSummaryV4).toEqual({ deleted: 1, retentionTruncated: false });
    expect(metadata.cacheHygiene.retiredBlacklistGapMetricsProducerV2).toEqual({ deleted: 1, retentionTruncated: false });
    // Every retention policy's truncation verdict is reported alongside the detail sweep.
    expect(Object.keys(metadata.retentionTruncated)).toEqual([
      "detail",
      ...CACHE_RETENTION_POLICIES.map((policy) => policy.name),
    ]);
  });

  it("caps each telemetry namespace and reports retained backlog", async () => {
    const { sqlite, db } = createTestDb();
    const now = Math.floor(Date.now() / 1000);
    sqlite.prepare(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 10001)
      INSERT INTO cache (key, value, updated_at)
      SELECT printf('cron:event:old:%06d', id), '{}', ? FROM n`).run(now - 31 * 86_400);
    const result = await runPruneDetailCache(db);
    expect(result.itemCount).toBe(10_000);
    expect(JSON.parse(result.metadata!)).toMatchObject({
      cacheHygiene: { cronEvents: { deleted: 10_000, retentionTruncated: true } },
      retentionTruncated: { cronEvents: true },
    });
    expect(sqlite.prepare("SELECT key FROM cache").all()).toEqual([{ key: "cron:event:old:010001" }]);
  });

  it("deletes orphaned and week-stale active rows, keeps fresh readable rows", async () => {
    const liveId = [...ACTIVE_IDS][0];
    const otherLiveId = [...ACTIVE_IDS][1];
    const nowSec = Math.floor(Date.now() / 1000);
    const { sqlite, db } = createTestDb();
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    for (const row of [
      ["detail:146", nowSec - 3600],
      ["detail:retired-coin-id", nowSec - 3600],
      [`detail:${liveId}`, nowSec - 8 * 24 * 3600],
      [`detail:${otherLiveId}`, nowSec - 3600],
    ]) insert.run(row[0], "{}", row[1]);

    const result = await runPruneDetailCache(db);
    const metadata = JSON.parse(result.metadata ?? "{}") as {
      orphansDeleted: number;
      staleDeleted: number;
      scanned: number;
    };

    expect(result.status).toBe("ok");
    expect(result.itemCount).toBe(3);
    expect(metadata.scanned).toBe(4);
    expect(metadata.orphansDeleted).toBe(2);
    expect(metadata.staleDeleted).toBe(1);
    expect(sqlite.prepare("SELECT key FROM cache WHERE key LIKE 'detail:%' ORDER BY key").all()).toEqual([
      { key: `detail:${otherLiveId}` },
    ]);
  });

  it.each([
    { name: "fresh generation", replacementAgeDays: 0 },
    { name: "different stale generation", replacementAgeDays: 9 },
  ])("keeps a $name published after the stale scan and counts only applied deletes", async ({ replacementAgeDays }) => {
    const nowSec = 1_790_000_000;
    vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
    const liveIds = [...ACTIVE_IDS];
    const refreshedKey = `detail:${liveIds[0]}`;
    const staleKey = `detail:${liveIds[1]}`;
    const { sqlite } = createTestDb();
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, '{}', ?)");
    insert.run(refreshedKey, nowSec - 8 * 86_400);
    insert.run(staleKey, nowSec - 8 * 86_400);
    insert.run("detail:orphan", nowSec);
    const replacementAt = nowSec - replacementAgeDays * 86_400;
    let refreshed = false;
    const db = createSqliteD1(sqlite, { onAll: (sql) => {
      if (!refreshed && sql.startsWith("SELECT key, updated_at FROM cache")) {
        refreshed = true;
        sqlite.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ?")
          .run('{"generation":"replacement"}', replacementAt, refreshedKey);
      }
    } });

    const result = await runPruneDetailCache(db);
    expect(result.itemCount).toBe(2);
    expect(JSON.parse(result.metadata!)).toMatchObject({
      scanned: 3, orphansDeleted: 1, staleDeleted: 1, retentionTruncated: { detail: false },
    });
    expect(sqlite.prepare("SELECT key, value, updated_at FROM cache WHERE key LIKE 'detail:%'").all()).toEqual([
      { key: refreshedKey, value: '{"generation":"replacement"}', updated_at: replacementAt },
    ]);
  });

  it("keeps week-stale rows for frozen coins because the detail API never refreshes them", async () => {
    const frozenId = [...FROZEN_IDS][0];
    const nowSec = Math.floor(Date.now() / 1000);
    const { sqlite, db } = createTestDb();
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(`detail:${frozenId}`, "{}", nowSec - 90 * 24 * 3600);

    const result = await runPruneDetailCache(db);

    expect(result.itemCount).toBe(0);
    expect(sqlite.prepare("SELECT key FROM cache WHERE key LIKE 'detail:%'").all()).toEqual([
      { key: `detail:${frozenId}` },
    ]);
  });

  it("seeks every cache prefix read and delete through the key index instead of scanning cache", async () => {
    const { sqlite } = createTestDb();
    const seen = new Set<string>();
    const db = createSqliteD1(sqlite, { onAll: (sql) => seen.add(sql), onRun: (sql) => seen.add(sql) });
    const nowSec = Math.floor(Date.now() / 1000);
    await runPruneDetailCache(db);
    await loadDetailWriteFailures(db, nowSec);
    await runTelegramRetentionCleanup(db);
    await db.batch(prepareDeleteTelegramChatCacheStatements(db, "42"));
    await cleanupStaleLiveReserveArtifacts(db, [], new Set());
    await loadYieldHealthSummary(db, nowSec, {});
    await persistActiveNativeEventQuotes(db, new Map([["usdt-tether", {} as NativePegQuote]]));
    const ranged = [...seen].filter((sql) => /FROM cache\b/.test(sql) && /\bkey >= /.test(sql));
    expect(ranged.length).toBeGreaterThanOrEqual(10);
    for (const sql of ranged) {
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)).join("\n");
      expect(plan, sql).toMatch(/SEARCH cache USING (COVERING )?INDEX sqlite_autoindex_cache_1 \(key>\? AND key<\?\)/);
      expect(plan, sql).not.toMatch(/\bSCAN cache\b/);
    }
  });

  it("keyset-paginates through every detail-cache page", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = Array.from({ length: 501 }, (_, index) => ({
      key: `detail:orphan-${String(index).padStart(3, "0")}`,
      updated_at: nowSec - 8 * 24 * 3600,
    }));
    const { sqlite, db } = createTestDb();
    const insert = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    for (const row of rows) insert.run(row.key, "{}", row.updated_at);

    const result = await runPruneDetailCache(db);
    const metadata = JSON.parse(result.metadata ?? "{}") as { scanned: number };

    expect(result.itemCount).toBe(501);
    expect(metadata.scanned).toBe(501);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM cache WHERE key LIKE 'detail:%'").get()).toEqual({ count: 0 });
  });
});
