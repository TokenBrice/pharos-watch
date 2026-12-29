import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import {
  fetchLatestPerCoinBefore,
  filterUnprojectedTapeEvents,
  getProjectorWatermark,
  insertTapeEvents,
  makeTapeEvent,
  queryTapeEvents,
  retractSuppressedClaims,
  setProjectorWatermark,
} from "../tape-event-store";
import { projectDepegPeakWorsened } from "../tape-projectors/depeg";
import { projectScoreGradeTransitions, projectScoreUpgraded } from "../tape-projectors/score";
import { prepareMintBurnFlowInsert } from "../tape-projectors/mint-burn";
import { mapTapeEventRow, parseDateStringToEpochSec } from "../tape-event-helpers";
import type { TapeEventInsert } from "../tape-event-types";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fixtures.closeAll();
});

function event(sourceRowId: string): TapeEventInsert {
  return {
    eventId: `event-${sourceRowId}`,
    type: "catalog.entry.added", severity: "notice", ts: 1_000,
    endsAt: null, coinId: null, issuerId: null, pegCurrency: null, chain: null,
    title: sourceRowId, summary: sourceRowId, payload: {},
    sourceTable: "catalog", sourceRowId, transition: "opened",
    sourceUrl: null, methodologyVersion: null,
  };
}

describe("Tape large-flow claim guard", () => {
  const flow = (amountUsd: number): TapeEventInsert => ({
    ...event("flow-1"), eventId: "flow-event", type: "mint_burn.large_mint", sourceTable: "mint_burn_events",
    transition: "updated", title: `flow ${amountUsd}`,
    payload: { direction: "mint", amountUsd, flowType: "standard", burnType: null },
  });
  const seedSource = (sqlite: ReturnType<typeof fixtures.open>["sqlite"], amountUsd: number) =>
    sqlite.prepare(`INSERT INTO mint_burn_events
      (id, stablecoin_id, symbol, chain_id, direction, amount, amount_usd, timestamp, flow_type,
       tx_hash, block_number, explorer_tx_url)
      VALUES ('flow-1', 'usdt-tether', 'USDT', 'ethereum', 'mint', 1, ?, 1000, 'standard', '0x', 1, 'https://example.com')`)
      .run(amountUsd);

  it("rejects stale or ineligible snapshots, updates only presentation, and never revives a suppressed claim", async () => {
    const { db, sqlite } = fixtures.open();
    const count = () => (sqlite.prepare("SELECT COUNT(*) AS n FROM tape_events").get() as { n: number }).n;
    await insertTapeEvents(db, [flow(20_000_000)], { prepareStatement: prepareMintBurnFlowInsert });
    expect(count()).toBe(0);
    seedSource(sqlite, 20_000_000);
    await insertTapeEvents(db, [flow(30_000_000)], { prepareStatement: prepareMintBurnFlowInsert });
    expect(count()).toBe(0);
    await insertTapeEvents(db, [flow(20_000_000)], { prepareStatement: prepareMintBurnFlowInsert });
    const first = sqlite.prepare("SELECT * FROM tape_events").get()!;

    sqlite.prepare("UPDATE mint_burn_events SET amount_usd = 30000000").run();
    await insertTapeEvents(db, [{ ...flow(30_000_000), eventId: "other", ts: 9_999 }], {
      prepareStatement: prepareMintBurnFlowInsert,
    });
    expect(sqlite.prepare("SELECT * FROM tape_events").get()).toEqual({
      ...first, title: "flow 30000000", payload_json: expect.stringContaining("30000000"),
    });

    sqlite.prepare("UPDATE tape_events SET suppressed_at = 1, suppression_reason = 'flow-claim-retracted'").run();
    sqlite.prepare("UPDATE mint_burn_events SET amount_usd = 40000000").run();
    await insertTapeEvents(db, [flow(40_000_000)], { prepareStatement: prepareMintBurnFlowInsert });
    expect(sqlite.prepare("SELECT title, suppressed_at FROM tape_events").get())
      .toEqual({ title: "flow 30000000", suppressed_at: 1 });
  });
});

describe("Tape event source-key conflicts", () => {
  it("keeps an identical peak's original identity and clocks via the production depeg claim without suppressing other source corrections", async () => {
    const { db, sqlite } = fixtures.open();
    const startedAt = 1_700_000_000;
    vi.spyOn(Date, "now").mockReturnValue(startedAt * 1000);
    sqlite.prepare(`INSERT INTO depeg_events
      (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference, source)
      VALUES (7, 'usdt-tether', 'USDT', 'USD', 'below', -350, ?, 0.965, 1, 'live')`).run(startedAt);
    sqlite.prepare(`INSERT INTO cache (key, value, updated_at) VALUES ('tape-projector:peak-worsened-seen', '{"7":200}', ?)`)
      .run(startedAt);
    sqlite.prepare(`INSERT INTO tape_events
      (event_id, type, severity, ts, ends_at, coin_id, issuer_id, peg_currency, chain, title, summary, payload_json,
       source_table, source_row_id, transition, source_url, methodology_version, created_at)
      VALUES ('open-7', 'depeg.opened', 'warning', ?, NULL, 'usdt-tether', 'tether', 'USD', NULL,
              'open', 'open', '{}', 'depeg_events', '7', 'opened', NULL, NULL, ?)`).run(startedAt * 1000, startedAt);

    const ordinary = event("correctable");
    await projectDepegPeakWorsened(db, { since: startedAt - 1 });
    await insertTapeEvents(db, [ordinary]);
    const first = sqlite.prepare("SELECT * FROM tape_events WHERE source_table = 'depeg_events' AND transition = 'updated'").get()!;
    expect(first).toBeDefined();

    vi.mocked(Date.now).mockReturnValue((startedAt + 60) * 1000);
    // Resetting seen-peak back to 200 and re-projecting the same -350 peak keeps original identity and created_at.
    sqlite.prepare(`UPDATE cache SET value = '{"7":200}' WHERE key = 'tape-projector:peak-worsened-seen'`).run();
    await projectDepegPeakWorsened(db, { since: startedAt - 1 });
    expect(sqlite.prepare("SELECT * FROM tape_events WHERE source_table = 'depeg_events' AND transition = 'updated'").get()).toEqual(first);

    // Ordinary default-insert events still replace on source-key correction.
    await insertTapeEvents(db, [
      { ...ordinary, eventId: "corrected-event", title: "corrected", ts: 61_000 },
    ]);
    expect(sqlite.prepare("SELECT event_id, title, ts FROM tape_events WHERE source_row_id = 'correctable'").get())
      .toEqual({ event_id: "corrected-event", title: "corrected", ts: 61_000 });
  });

  it("never regresses score watermarks when a single-class backfill overlaps the fused score pass", async () => {
    const { db, sqlite } = fixtures.open();
    await setProjectorWatermark(db, "score.upgraded", 200);
    await setProjectorWatermark(db, "score.downgraded", 100);
    // Direct lower watermark write is rejected monotonically.
    await setProjectorWatermark(db, "score.upgraded", 150);
    expect(await getProjectorWatermark(db, "score.upgraded")).toBe(200);

    sqlite.prepare(`INSERT INTO safety_grade_history
      (stablecoin_id, recorded_at, grade, score, prev_grade, prev_score, methodology_version)
      VALUES ('usdt-tether', 125, 'B', 72, 'A', 84, '10.0')`).run();
    sqlite.prepare(`INSERT INTO safety_grade_history
      (stablecoin_id, recorded_at, grade, score, prev_grade, prev_score, methodology_version)
      VALUES ('usdc-circle', 300, 'A+', 92, 'A', 85, '10.0')`).run();

    // Simulate a concurrent single-class upgrade backfill advancing score.upgraded to 300
    // right after the fused pass reads its capped page ending at 125.
    let ranOverlap = false;
    const origPrepare = db.prepare.bind(db);
    const wrappedDb = {
      ...db,
      prepare(sql: string) {
        const stmt = origPrepare(sql);
        if (!sql.includes("FROM safety_grade_history")) return stmt;
        const bind = stmt.bind.bind(stmt);
        return {
          ...stmt,
          bind(...args: unknown[]) {
            const bound = bind(...args);
            const all = bound.all.bind(bound);
            return {
              ...bound,
              async all() {
                const res = await all();
                if (!ranOverlap) {
                  ranOverlap = true;
                  await projectScoreUpgraded(db);
                  expect(await getProjectorWatermark(db, "score.upgraded")).toBe(300);
                }
                return res;
              },
            };
          },
        } as D1PreparedStatement;
      },
    } as D1Database;

    const result = await projectScoreGradeTransitions(wrappedDb, { maxRows: 1 });
    expect(result.perClass).toEqual({ "score.upgraded": 0, "score.downgraded": 1 });
    expect(await getProjectorWatermark(db, "score.upgraded")).toBe(300);
    expect(await getProjectorWatermark(db, "score.downgraded")).toBe(125);
  });
});

describe("Tape event store static-catalog probes", () => {
  it("batches exact/suppressed keys, retries and propagates read failures", async () => {
    vi.useFakeTimers();
    const { db, sqlite } = fixtures.open();
    const events = Array.from({ length: 61 }, (_, i) => event(String(i)));
    await insertTapeEvents(db, [events[0]!, events[30]!]);
    sqlite.exec("UPDATE tape_events SET suppressed_at = 1");
    events.push({ ...events[0]!, sourceTable: "other" }, { ...events[0]!, transition: "updated" });
    const batch = db.batch.bind(db);
    const spy = vi.spyOn(db, "batch").mockImplementation(batch)
      .mockRejectedValueOnce(new Error("D1 DB is overloaded"))
      .mockRejectedValueOnce(new Error("D1 DB is overloaded"));
    const prepare = vi.spyOn(db, "prepare");
    const filtering = filterUnprojectedTapeEvents(db, events);
    await vi.runAllTimersAsync();
    await expect(filtering).resolves.toEqual(events.filter((_, i) => i !== 0 && i !== 30));
    expect(spy.mock.calls.map(([statements]) => statements.length)).toEqual([1, 1, 1, 1, 1]);
    expect(prepare.mock.calls.map(([sql]) => (sql.match(/\?/g) ?? []).length)).toEqual([90, 90, 90, 90, 9]);
    const failure = new Error("failed");
    spy.mockRejectedValueOnce(failure);
    await expect(filterUnprojectedTapeEvents(db, events)).rejects.toBe(failure);
  });
});

describe("Curated tape event dates", () => {
  it("round-trips valid month and day precision in UTC", () => {
    expect(parseDateStringToEpochSec("2024-02")).toBe(Date.UTC(2024, 1, 1) / 1000);
    expect(parseDateStringToEpochSec("2024-02-29")).toBe(Date.UTC(2024, 1, 29) / 1000);
  });

  it.each([undefined, null, "", "24-02-29", "2024-13", "2024-02-31"])(
    "rejects invalid curated date %j",
    (value) => {
      expect(parseDateStringToEpochSec(value)).toBeNull();
    },
  );
});

describe("Tape event read boundary", () => {
  it("serves a projector insert through the full wire schema", async () => {
    const { db } = fixtures.open();
    const inserted = event("round-trip");
    await insertTapeEvents(db, [inserted]);

    const { rows } = await queryTapeEvents(db, { filters: {}, limit: 10, cursor: null, includeTotal: false });
    const mapping = mapTapeEventRow(rows[0]!);

    expect(mapping.quarantine).toBeNull();
    expect(mapping.event).toMatchObject({
      id: inserted.eventId,
      type: inserted.type,
      severity: inserted.severity,
      ts: inserted.ts,
      payload: inserted.payload,
      sourceTable: inserted.sourceTable,
      sourceRowId: inserted.sourceRowId,
      transition: inserted.transition,
    });
  });

  it.each(["a".repeat(48), "a".repeat(49), "a".repeat(200), "%", "_", "\\", "\u8cc7\u7523"])(
    "matches literal substrings across searchable columns for %j", async (q) => {
      const { db } = fixtures.open();
      await insertTapeEvents(db, [
        { ...event("title"), title: `before ${q.toUpperCase()} after` },
        { ...event("summary"), summary: `before ${q.toUpperCase()} after` },
        { ...event("coin"), coinId: `before-${q.toUpperCase()}-after` },
        { ...event("distractor"), title: `before ${q.slice(0, -1)} after` },
      ]);
      const options = { limit: 10, cursor: null, includeTotal: true } as const;
      const result = await queryTapeEvents(db, { ...options, filters: { q } });
      expect(result.rows.map((row) => row.event_id)).toEqual(["event-coin", "event-summary", "event-title"]);
      expect(result.total).toBe(3);
      expect(result.hasMore).toBe(false);

      const missing = await queryTapeEvents(db, { ...options, filters: { q: `missing-${q}` } });
      expect(missing.rows).toEqual([]);
      expect(missing.total).toBe(0);
    },
  );

  it.each(["depeg", "de_peg", "a".repeat(1_000)])(
    "matches only literal dot-delimited type prefixes for %j", async (prefix) => {
      const { db } = fixtures.open();
      await insertTapeEvents(db, [
        { ...event("child"), type: `${prefix}.opened` },
        { ...event("nested"), type: `${prefix.toUpperCase()}.opened.updated` },
        { ...event("bare"), type: prefix },
        { ...event("not-delimited"), type: `${prefix}extra.opened` },
        { ...event("not-leading"), type: `other.${prefix}.opened` },
        { ...event("wildcard-decoy"), type: `${prefix.includes("_") ? prefix.replace(/_/g, "x") : "other"}.opened` },
      ]);
      const result = await queryTapeEvents(db, {
        filters: { typePrefixes: [prefix] }, limit: 10, cursor: null, includeTotal: true,
      });
      expect(result.rows.map((row) => row.event_id)).toEqual(["event-nested", "event-child"]);
      expect(result.total).toBe(2);
    },
  );
});

describe("Tape store shared projector primitives", () => {
  it("builds deterministic TapeEventInsert records with derived or explicit issuerId", () => {
    const derived = makeTapeEvent({
      type: "score.upgraded",
      severity: "info",
      ts: 1_700_000_000_000,
      coinId: "usdc-circle",
      title: "USDC upgraded",
      summary: "Upgraded",
      payload: { prevGrade: "B", newGrade: "A" },
      sourceTable: "safety_grade_history",
      sourceRowId: "usdc-circle:1700000000",
      transition: "updated",
    });
    expect(derived).toMatchObject({
      issuerId: "circle",
      endsAt: null,
      pegCurrency: null,
      chain: null,
      sourceUrl: null,
      methodologyVersion: null,
    });
    expect(derived.eventId).toMatch(/^1700000000000-score\.upgraded-[0-9a-f]{8}$/);

    const explicitNull = makeTapeEvent({
      type: "freeze.blocked",
      severity: "warning",
      ts: 1_700_000_000_000,
      coinId: "usdc-circle",
      issuerId: null,
      title: "USDC frozen",
      summary: "Frozen",
      payload: {},
      sourceTable: "blacklist_events",
      sourceRowId: "be-1",
      transition: "opened",
    });
    expect(explicitNull.issuerId).toBeNull();
  });

  it("seeks latest rows per coin before watermark and honors dryRun in retractSuppressedClaims", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.prepare("INSERT INTO stress_signals (stablecoin_id, computed_at, score, band, signals_json) VALUES (?, ?, ?, ?, '{}')")
      .run("usdc-circle", 100, 10, "CALM");
    sqlite.prepare("INSERT INTO stress_signals (stablecoin_id, computed_at, score, band, signals_json) VALUES (?, ?, ?, ?, '{}')")
      .run("usdc-circle", 200, 35, "WATCH");
    sqlite.prepare("INSERT INTO stress_signals (stablecoin_id, computed_at, score, band, signals_json) VALUES (?, ?, ?, ?, '{}')")
      .run("usdc-circle", 300, 50, "ALERT");

    const latest = await fetchLatestPerCoinBefore<{ stablecoin_id: string; computed_at: number; band: string }>(db, {
      coinIds: ["usdc-circle", "usdc-circle", "missing-coin"],
      since: 250,
      buildSql: (requestedValuesSql) =>
        `WITH requested(stablecoin_id) AS (VALUES ${requestedValuesSql})
         SELECT s.stablecoin_id, s.computed_at, s.band
           FROM requested
           JOIN stress_signals s ON s.rowid = (
             SELECT c.rowid FROM stress_signals c
              WHERE c.stablecoin_id = requested.stablecoin_id AND c.computed_at <= ?
              ORDER BY c.computed_at DESC LIMIT 1
           )`,
    });
    expect(latest.size).toBe(1);
    expect(latest.get("usdc-circle")).toEqual({ stablecoin_id: "usdc-circle", computed_at: 200, band: "WATCH" });

    await insertTapeEvents(db, [event("retract-1")]);
    const retract = (dryRun: boolean) => retractSuppressedClaims(db, {
      rows: ["retract-1"],
      dryRun,
      prepareStatement: (targetDb, rowId, nowSec) =>
        targetDb.prepare("UPDATE tape_events SET suppressed_at = ?, suppression_reason = 'retracted' WHERE source_row_id = ?")
          .bind(nowSec, rowId),
    });
    expect(await retract(true)).toBe(0);
    expect(sqlite.prepare("SELECT suppressed_at FROM tape_events WHERE source_row_id = 'retract-1'").get())
      .toEqual({ suppressed_at: null });
    expect(await retract(false)).toBe(1);
    expect(sqlite.prepare("SELECT suppression_reason FROM tape_events WHERE source_row_id = 'retract-1'").get())
      .toEqual({ suppression_reason: "retracted" });
  });
});
