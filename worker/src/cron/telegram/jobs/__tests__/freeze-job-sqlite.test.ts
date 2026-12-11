import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { cancelRetractedFreezeDeliveries, detectTelegramFreezeJobs, FREEZE_CURSOR_KEY } from "../freeze-job";
import { fanOutPlanningTelegramJobs } from "../run-jobs";
import { runDailyRollup, runFreezeBatch } from "../../rollup/rollup-step";
import { loadFreshFreezeAlerts } from "../../freeze/telegram-alert-freeze";
import { makeNoopD1 } from "../../../../test-helpers/noop-d1";

const NOW = 2_000_000_000;
const open: DatabaseSync[] = [];
afterEach(() => {
  while (open.length > 0) open.pop()!.close();
});

function fixture() {
  const { sqlite } = createLatestSchemaSqlite();
  open.push(sqlite);
  const db = createSqliteD1(sqlite);
  sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status) VALUES ('project-tape', ?, 1, 'ok')")
    .run(NOW - 5);
  const insertTape = sqlite.prepare(
    `INSERT INTO tape_events (
       event_id, type, severity, ts, title, summary, payload_json,
       source_table, source_row_id, transition, created_at
     ) VALUES (?, ?, 'warning', ?, 'x', 'x', ?, 'blacklist_events', ?, 'opened', ?)`,
  );
  function insertFreeze(eventId: string, options: { amount?: number | null; type?: string; ts?: number } = {}) {
    const ts = options.ts ?? NOW;
    insertTape.run(eventId, options.type ?? "freeze.blocked", ts * 1000, JSON.stringify({
      stablecoin: "USDC",
      stablecoinId: "usdc-circle",
      chainName: "Ethereum",
      amountUsdAtEvent: options.amount === undefined ? 2_000_000 : options.amount,
      sourceEventId: `blacklist-${eventId}`,
    }), `blacklist-${eventId}`, ts);
  }
  function addChat(chatId: string, global: boolean) {
    sqlite.prepare(
      "INSERT INTO telegram_subscribers (chat_id, created_at, last_active_at, global_alert_freeze) VALUES (?, ?, ?, ?)",
    ).run(chatId, NOW, NOW, global ? 1 : 0);
  }
  return { sqlite, db, insertFreeze, addChat };
}

describe("freeze job detection", () => {
  it("keeps distinct batch events alongside a live freeze through detection and roll-up retries", async () => {
    const { sqlite, db, insertFreeze, addChat } = fixture();
    addChat("1", false);
    addChat("2", true);
    addChat("3", true);
    sqlite.exec(`INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_freeze)
      VALUES ('1', 'usdc-circle', 1), ('3', 'usdc-circle', 1)`);
    insertFreeze("baseline");
    await detectTelegramFreezeJobs(db, NOW);
    insertFreeze("small", { amount: 5_000 });
    insertFreeze("unknown", { amount: null });
    insertFreeze("large");
    await detectTelegramFreezeJobs(db, NOW + 1);
    sqlite.prepare("UPDATE cache SET value = '1' WHERE key = ?").run(FREEZE_CURSOR_KEY);
    await detectTelegramFreezeJobs(db, NOW + 2);
    expect(await runFreezeBatch(db, NOW + 2)).toMatchObject({ changes: 2 });
    await fanOutPlanningTelegramJobs(db, NOW + 2);
    await runDailyRollup(db, NOW + 6 * 3600);
    await runDailyRollup(db, NOW + 6 * 3600 + 1);
    const rows = sqlite.prepare("SELECT kind, chat_id, body, options_json FROM telegram_deliveries ORDER BY kind, chat_id").all();
    expect(rows.map(({ kind, chat_id }) => [kind, chat_id])).toEqual([
      ["freeze", "1"], ["freeze", "2"], ["freeze", "3"], ["freeze_batch", "1"], ["freeze_batch", "3"], ["rollup", "2"],
    ]);
    for (const row of rows.slice(3)) {
      expect(JSON.parse(String(row.options_json)).freezeSourceKeys).toEqual(["freeze:small", "freeze:unknown"]);
      expect(row.body).toContain("$5,000 known, 1");
    }
  });

  it("holds a chat over the per-chat cap back as roll-up overflow instead of a live row", async () => {
    const { sqlite, db, insertFreeze, addChat } = fixture();
    addChat("1", true);
    addChat("2", true);
    const prior = sqlite.prepare(
      `INSERT INTO telegram_deliveries (job_id, kind, chat_id, body_hash, families, state, next_attempt_at, expires_at, created_at)
       VALUES (?, 'alert', '1', 'h', 'safety', 'sent', ?, ?, ?)`,
    );
    for (let index = 0; index < 6; index += 1) prior.run(`alert:prior-${index}`, NOW - 600, NOW + 600, NOW - 600);
    insertFreeze("baseline");
    await detectTelegramFreezeJobs(db, NOW);
    insertFreeze("big", { amount: 5_000_000 });
    await detectTelegramFreezeJobs(db, NOW + 1);
    const fanout = await fanOutPlanningTelegramJobs(db, NOW + 1);
    expect(fanout).toMatchObject({ cappedRows: 1, deliveriesPlanned: 1 });
    expect(sqlite.prepare("SELECT chat_id FROM telegram_deliveries WHERE job_id = 'freeze:big'").all())
      .toEqual([{ chat_id: "2" }]);
    expect(sqlite.prepare("SELECT kind, chat_id, source_key FROM telegram_change_log WHERE kind = 'overflow'").all())
      .toEqual([{ kind: "overflow", chat_id: "1", source_key: "overflow:freeze:big:1" }]);
  });


  it("seeds the shared cursor, then creates one job per real-time event atomically with the cursor", async () => {
    const { sqlite, db, insertFreeze, addChat } = fixture();
    addChat("1", true);
    insertFreeze("baseline");
    expect(await detectTelegramFreezeJobs(db, NOW)).toMatchObject({ state: "seeded", jobsCreated: 0 });

    insertFreeze("big", { amount: 5_000_000 });
    insertFreeze("small", { amount: 10 });
    insertFreeze("unknown-amount", { amount: null });
    insertFreeze("destroy", { amount: null, type: "freeze.destroyed" });
    const detected = await detectTelegramFreezeJobs(db, NOW + 1);
    expect(detected).toMatchObject({ state: "queued", observed: 4, jobsCreated: 2 });
    expect(detected.belowRealtimeThreshold.map((event) => event.tapeEventId).sort()).toEqual(["small", "unknown-amount"]);
    expect(sqlite.prepare("SELECT job_id, state FROM telegram_jobs ORDER BY job_id").all()).toEqual([
      { job_id: "freeze:big", state: "planning" },
      { job_id: "freeze:destroy", state: "planning" },
    ]);
    // Below-threshold events are logged for the hourly batch in the cursor's batch.
    expect(sqlite.prepare("SELECT kind, source_key FROM telegram_change_log ORDER BY source_key").all()).toEqual([
      { kind: "freeze", source_key: "freeze:small" },
      { kind: "freeze", source_key: "freeze:unknown-amount" },
    ]);
    const cursor = sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(FREEZE_CURSOR_KEY) as { value: string };
    expect(Number(cursor.value)).toBeGreaterThan(1);
    expect(await detectTelegramFreezeJobs(db, NOW + 2)).toMatchObject({ jobsCreated: 0 });
  });

  it("commits a burst beyond one D1 batch and still advances the cursor", async () => {
    const { sqlite, db, insertFreeze, addChat } = fixture();
    addChat("1", true);
    insertFreeze("baseline");
    await detectTelegramFreezeJobs(db, NOW);
    for (let index = 0; index < 150; index += 1) insertFreeze(`burst-${index}`, { amount: 5_000_000 });
    for (let index = 0; index < 50; index += 1) insertFreeze(`small-${index}`, { amount: 10 });
    const detected = await detectTelegramFreezeJobs(db, NOW + 1);
    expect(detected).toMatchObject({ jobsCreated: 150, observed: 200 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM telegram_jobs").get()).toEqual({ n: 150 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM telegram_change_log").get()).toEqual({ n: 50 });
    const maxId = sqlite.prepare("SELECT MAX(id) AS id FROM tape_events").get() as { id: number };
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(FREEZE_CURSOR_KEY))
      .toEqual({ value: String(maxId.id) });
  });

  it("advances no-audience events without a job", async () => {
    const { sqlite, db, insertFreeze } = fixture();
    insertFreeze("baseline");
    await detectTelegramFreezeJobs(db, NOW);
    insertFreeze("orphan");
    expect(await detectTelegramFreezeJobs(db, NOW + 1)).toMatchObject({ jobsCreated: 0, skippedNoAudience: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM telegram_jobs").get()).toEqual({ n: 0 });
  });

  it.each(["SELECT DISTINCT sub.stablecoin_id", "INSERT OR IGNORE INTO telegram_jobs", "INSERT INTO cache"])(
    "retains poison-row retries when %s fails before cursor commit",
    async (failSql) => {
      const { sqlite, db, insertFreeze, addChat } = fixture();
      addChat("1", true);
      insertFreeze("baseline");
      await detectTelegramFreezeJobs(db, NOW);
      // 99 inserts put a separately appended cleanup at the D1 batch boundary.
      for (let index = 0; index < 98; index += 1) insertFreeze(`event-${index}`);
      insertFreeze("small", { amount: 10 });
      insertFreeze("poison");
      sqlite.prepare("UPDATE tape_events SET payload_json = '{}' WHERE event_id = 'poison'").run();
      const rowId = sqlite.prepare("SELECT id FROM tape_events WHERE event_id = 'poison'").get()!.id;
      for (let attempt = 0; attempt < 2; attempt += 1) await loadFreshFreezeAlerts(db, 1, NOW);
      const fault = (sql: string) => { if (sql.includes(failSql)) throw new Error("injected failure"); };
      const cache = (key: string) => sqlite.prepare("SELECT value FROM cache WHERE key = ?").get(key);

      await expect(detectTelegramFreezeJobs(createSqliteD1(sqlite, { onAll: fault, onRun: fault }), NOW))
        .rejects.toThrow("injected failure");
      expect(cache(FREEZE_CURSOR_KEY)).toEqual({ value: "1" });
      expect(cache("alert:freeze-tape-row-hold")).toEqual({ value: JSON.stringify({ rowId, attempts: 2 }) });

      expect(await detectTelegramFreezeJobs(db, NOW)).toMatchObject({ observed: 99, droppedUnparsed: 1 });
      expect(cache(FREEZE_CURSOR_KEY)).toEqual({ value: String(rowId) });
      expect(cache("alert:freeze-tape-row-hold")).toBeUndefined();
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM telegram_jobs").get()).toEqual({ n: 98 });
      expect(sqlite.prepare("SELECT source_key FROM telegram_change_log").all()).toEqual([{ source_key: "freeze:small" }]);
    },
  );

  it("fans out to direct and global opt-ins with the right footer, then cancels queued rows on retraction", async () => {
    const { sqlite, db, insertFreeze, addChat } = fixture();
    addChat("1", true);
    addChat("2", false);
    addChat("3", false);
    sqlite.prepare("INSERT INTO telegram_subscriptions (chat_id, stablecoin_id, alert_freeze) VALUES ('2', 'usdc-circle', 1)").run();
    insertFreeze("baseline");
    await detectTelegramFreezeJobs(db, NOW);
    insertFreeze("event-1");
    await detectTelegramFreezeJobs(db, NOW + 1);
    await fanOutPlanningTelegramJobs(db, NOW + 1);
    const deliveries = sqlite.prepare("SELECT chat_id, body, state, kind, families FROM telegram_deliveries ORDER BY chat_id")
      .all() as Array<{ chat_id: string; body: string; state: string; kind: string; families: string }>;
    expect(deliveries.map((row) => [row.chat_id, row.state, row.kind, row.families])).toEqual([
      ["1", "pending", "freeze", "freeze"],
      ["2", "pending", "freeze", "freeze"],
    ]);
    expect(deliveries[0]!.body).toContain("Via all stablecoins");
    expect(deliveries[1]!.body).toContain("Via your watchlist");

    sqlite.prepare("UPDATE tape_events SET suppressed_at = ?, suppression_reason = 'retracted' WHERE event_id = 'event-1'")
      .run(NOW + 2);
    expect(await cancelRetractedFreezeDeliveries(db, NOW + 2)).toBe(2);
    expect(sqlite.prepare("SELECT DISTINCT state, reason FROM telegram_deliveries").all())
      .toEqual([{ state: "cancelled", reason: "freeze-claim-retracted" }]);
  });
});

function db(rows: unknown[], latestRun: number | null): D1Database {
  return makeNoopD1({
    prepare(sql: string) {
      return {
        bind() { return this; },
        first: async () => sql.includes("cron_runs")
          ? (latestRun == null ? null : { started_at: latestRun })
          : sql.includes("MAX(id)")
            ? ((rows[rows.length - 1] as { id?: number } | undefined)?.id == null ? null : { id: (rows[rows.length - 1] as { id: number }).id })
            : null,
        all: async () => ({ results: rows }),
      };
    },
  });
}
function createPoisonFreezeTape() {
  const sqlite = createLatestSchemaSqlite().sqlite;
  const now = 2_000_000_000;
  sqlite.prepare(
    "INSERT INTO cron_runs (job, started_at, duration_ms, status) VALUES ('project-tape', ?, 1, 'ok')",
  ).run(now - 5);
  sqlite.prepare(
    `INSERT INTO tape_events (
       event_id, type, severity, ts, title, summary, payload_json,
       source_table, source_row_id, transition, created_at
     ) VALUES ('freeze-poison', 'freeze.blocked', 'warning', ?, 'x', 'x', ?,
       'blacklist_events', 'blacklist-poison', 'opened', ?)`,
  ).run(
    now * 1000,
    JSON.stringify({
      stablecoin: "NOT_TRACKED",
      chainName: "Ethereum",
      sourceEventId: "blacklist-poison",
    }),
    now,
  );
  const row = sqlite.prepare("SELECT id FROM tape_events WHERE event_id = 'freeze-poison'").get() as { id: number };
  return { sqlite, database: createSqliteD1(sqlite), now, rowId: row.id };
}


describe("freeze Telegram source gate", () => {
  it("fails closed when the tape projector is stale", async () => {
    const result = await loadFreshFreezeAlerts(db([], 100), 5, 4_000);
    expect(result).toEqual({ state: "stale", alerts: [], cursor: 5 });
  });

  it("cold-seeds before delivery and retains immutable tape/blacklist identities", async () => {
    const rows = [{
      id: 42,
      event_id: "1000-freeze.blocked-deadbeef",
      type: "freeze.blocked",
      ts: 3_990 * 1000,
      payload_json: JSON.stringify({
        stablecoin: "USDC",
        chainName: "Ethereum",
        amountUsdAtEvent: 1_000_000,
        sourceEventId: "blacklist-row-42",
      }),
    }];
    const source = db(rows, 3_990);
    const seeded = await loadFreshFreezeAlerts(source, null, 4_000);
    expect(seeded).toEqual({ state: "unseeded", alerts: [], cursor: 42 });

    const observed = await loadFreshFreezeAlerts(source, 41, 4_000);
    expect(observed.state).toBe("ok");
    expect(observed.cursor).toBe(42);
    expect(observed.alerts[0]).toMatchObject({
      stablecoinId: "usdc-circle",
      eventType: "blacklist",
      tapeEventId: "1000-freeze.blocked-deadbeef",
      sourceEventId: "blacklist-row-42",
      eventTsSec: 3_990,
    });
  });

  it("cold-seeds beyond the page limit without leaking historical tape rows", async () => {
    const rows = Array.from({ length: 501 }, (_, index) => ({ id: index + 1 }));
    const seeded = await loadFreshFreezeAlerts(db(rows, 3_990), null, 4_000);
    expect(seeded).toEqual({ state: "unseeded", alerts: [], cursor: 501 });
  });
  it("holds below an unparseable row so the next run retries that row", async () => {
    const { sqlite, database, now, rowId } = createPoisonFreezeTape();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = await loadFreshFreezeAlerts(database, rowId - 1, now);
      const retried = await loadFreshFreezeAlerts(database, first.cursor, now + 1);

      expect(first).toMatchObject({ cursor: rowId - 1, droppedUnparsed: 1 });
      expect(retried).toMatchObject({ cursor: rowId - 1, droppedUnparsed: 1 });
      expect(JSON.parse(String(sqlite.prepare(
        "SELECT value FROM cache WHERE key = 'alert:freeze-tape-row-hold'",
      ).get()?.value))).toEqual({ rowId, attempts: 2 });
    } finally {
      warn.mockRestore();
      sqlite.close();
    }
  });

  it("returns poison-row cleanup with the cursor after the bounded retry limit", async () => {
    const { sqlite, database, now, rowId } = createPoisonFreezeTape();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const first = await loadFreshFreezeAlerts(database, rowId - 1, now);
      const second = await loadFreshFreezeAlerts(database, first.cursor, now + 1);
      const escalated = await loadFreshFreezeAlerts(database, second.cursor, now + 2);

      expect(escalated).toMatchObject({
        cursor: rowId,
        droppedUnparsed: 1,
        deadLetteredUnparsed: 1,
      });
      expect(sqlite.prepare(
        "SELECT value FROM cache WHERE key = 'alert:freeze-tape-row-hold'",
      ).get()).toEqual({ value: JSON.stringify({ rowId, attempts: 2 }) });
      await escalated.holdCleanup!.run();
      expect(sqlite.prepare(
        "SELECT value FROM cache WHERE key = 'alert:freeze-tape-row-hold'",
      ).get()).toBeUndefined();
      expect(error).toHaveBeenCalledOnce();
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        level: "error",
        action: "freeze-row-dead-lettered",
        failureKind: "poison-row",
        reason: "unknown-coin",
        attempts: 3,
      });
    } finally {
      error.mockRestore();
      warn.mockRestore();
      sqlite.close();
    }
  });

});
