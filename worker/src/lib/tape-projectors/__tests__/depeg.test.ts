import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/registry";
import { DEPEG_RECOVERY_CLOSE_REASONS } from "@shared/lib/depeg-closure";
import { type MockD1Database } from "@shared/test-utils/mock-d1";
import { mapTapeEventRow } from "../../tape-event-helpers";
import { queryTapeEvents } from "../../tape-event-store";
import { projectDepegOpened, projectDepegPeakWorsened, projectDepegResolved } from "../depeg";
import { DEFAULT_BATCH_LIMIT, SOURCE_RECONCILIATION_LOOKBACK_SEC } from "../types";
import { mockTapeD1, tapeCacheWriteBinds, tapeInsertBinds } from "./test-support";

const SEC = 1_700_000_000;
const RECONCILIATION_SINCE = SEC - SOURCE_RECONCILIATION_LOOKBACK_SEC;
beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(SEC * 1000));
const MATCH_DEPEG_EVENTS = "FROM depeg_events";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  fixtures.closeAll();
  vi.restoreAllMocks();
});

function depegRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    stablecoin_id: "usdt-tether",
    symbol: "USDT",
    peg_type: "USD",
    direction: "below",
    peak_deviation_bps: -450,
    started_at: SEC,
    ended_at: null,
    start_price: 0.955,
    recovery_price: null,
    peg_reference: 1,
    source: "live",
    close_reason: null,
    ...overrides,
  };
}

function peerQuote(observedAt: number, price: number, bps: number, quoteObservedAt = observedAt) {
  return { basis: "peer-relative", observedAt, price, pegReference: 1.1, bps,
    corroboration: { basis: "peer-relative", confidence: "low", quoteObservedAt,
      contributors: ["one", "two", "three"].map((id) => ({ id, provenanceKey: id, observedAtSec: quoteObservedAt })),
      corroborator: { source: "pool:curve:defillama", observedAtSec: quoteObservedAt } } };
}

function seedEurcOpening(sqlite: ReturnType<typeof fixtures.open>["sqlite"], started: number,
  peak: number, reason: string, receipt: object) {
  sqlite.prepare(`INSERT INTO depeg_events
    (stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference, source, pending_reason, peer_basis_json)
    VALUES ('eurc-circle','EURC','peggedEUR','below',?, ?,1.067,1.1,'live',?,?)`)
    .run(peak, started, reason, JSON.stringify(receipt));
}

describe("depeg projector", () => {
  it("publishes a Saturday opening on its validated peer median and original magnitude", async () => {
    const { db, sqlite } = fixtures.open();
    const started = Date.parse("2026-11-14T12:00:00Z") / 1000;
    seedEurcOpening(sqlite, started, -500, "low-confidence+peer-relative", { onset: peerQuote(started, 1.067, -300) });
    expect((await projectDepegOpened(db, { since: started - 1 })).projected).toBe(1);
    const identity = sqlite.prepare("SELECT id, event_id, created_at FROM tape_events").get();
    sqlite.exec(`UPDATE tape_events SET title = 'EURC depeg opened (−500 bps)', summary = 'Trading below peg.',
      severity = 'warning', payload_json = '{"signedDeviationBps":-500}'`);
    expect((await projectDepegOpened(db, { since: started - 1 })).projected).toBe(1);
    expect(sqlite.prepare("SELECT id, event_id, created_at FROM tape_events").get()).toEqual(identity);
    expect((await projectDepegOpened(db, { since: started - 1 })).projected).toBe(0);
    const payload = JSON.parse(String(sqlite.prepare("SELECT payload_json FROM tape_events").get()?.payload_json));
    expect(payload).toMatchObject({ basis: "peer-relative", confidence: "low", peerDeviationBps: -300 });
    expect(payload).not.toHaveProperty("absDeviationBps");
    expect(sqlite.prepare("SELECT title, summary FROM tape_events").get()).toEqual({
      title: expect.stringContaining("−300 bps from the peer median (lower confidence)"),
      summary: expect.stringContaining("−300 bps from the peer median (lower confidence)"),
    });
  });

  it("repairs a rollback opening from the benchmark onset when only the peak was peer-relative", async () => {
    const { db, sqlite } = fixtures.open();
    const start = Date.parse("2026-11-13T21:55:00Z") / 1000;
    const at = start + 900;
    const onset = { basis: "benchmark", price: 1.067, pegReference: 1.10, bps: -300, observedAt: start };
    const peak = peerQuote(at, 1.02, -727);
    const source = sqlite.prepare(`INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction,
      started_at, start_price, peg_reference, peak_price, peak_peg_reference, peak_deviation_bps, source, pending_reason, peer_basis_json)
      VALUES (?, 'eurc-circle','EURC','peggedEUR','below',?,1.067,1.10,1.02,1.10,-727,'live','low-confidence+peer-relative',?)`);
    source.run(1, start - 60, JSON.stringify({ onset: { ...onset, basis: "peer-relative" } }));
    source.run(2, start, JSON.stringify({ onset, peak }));
    const legacy = sqlite.prepare(`INSERT INTO tape_events (event_id, type, severity, ts, title, summary,
      payload_json, source_table, source_row_id, transition, created_at)
      VALUES (?, 'depeg.opened', 'warning', ?, 'EURC depeg opened (−727 bps)', 'Trading below peg.',
        '{"signedDeviationBps":-727}', 'depeg_events', ?, 'opened', ?)`);
    for (const [id, ts] of [[1, start - 60], [2, start]]) legacy.run(String(id), ts * 1000, String(id), ts);
    const options = { since: start - 61, maxRows: 1 };
    expect((await projectDepegOpened(db, options)).projected).toBe(1);
    const row = sqlite.prepare("SELECT title, payload_json FROM tape_events WHERE source_row_id = '2'").get()!;
    expect(row.title).toBe("EURC depeg opened (−300 bps)");
    expect(JSON.parse(String(row.payload_json))).toMatchObject({ basis: "benchmark", signedDeviationBps: -300 });
    expect((await projectDepegOpened(db, options)).projected).toBe(0);

    // Coverage proves the opening time. Only an absent receipt can use the legacy benchmark magnitude.
    const coverage = JSON.stringify([{ fromSec: start, toSec: start + 1 }]);
    const update = sqlite.prepare("UPDATE depeg_events SET admitted_coverage_json = ?, peer_basis_json = ? WHERE id = 2");
    sqlite.exec("DELETE FROM tape_events WHERE source_row_id = '2'");
    for (const receipt of [JSON.stringify({ onset: { ...onset, price: 1.02 }, peak }),
      JSON.stringify({ pending: { onset: { ...onset, basis: "peer-relative" } }, peak }), "invalid"]) {
      update.run(coverage, receipt);
      expect((await projectDepegOpened(db, options)).projected).toBe(0);
    }
    update.run(coverage, JSON.stringify({ peak }));
    expect((await projectDepegOpened(db, options)).projected).toBe(1);
    expect(sqlite.prepare("SELECT title FROM tape_events WHERE source_row_id = '2'").get()?.title).toBe(row.title);
  });

  it("uses a benchmark onset for a subsequently peer-confirmed event", async () => {
    const { db, sqlite } = fixtures.open();
    const started = Date.parse("2026-11-13T21:53:20Z") / 1000;
    const onset = { basis: "benchmark", observedAt: started, price: 1.067, pegReference: 1.1, bps: -300 };
    const latest = peerQuote(started + 1000, 1.02, -727, started + 970);
    seedEurcOpening(sqlite, started, -727, "confirmation-window", { onset, latest });
    expect((await projectDepegOpened(db, { since: started - 1 })).projected).toBe(1);
    const row = sqlite.prepare("SELECT title, payload_json FROM tape_events").get()!;
    expect(row.title).toBe("EURC depeg opened (−300 bps)");
    expect(JSON.parse(String(row.payload_json))).toMatchObject({ signedDeviationBps: -300, pegReference: 1.1 });
    sqlite.exec(`UPDATE tape_events SET title = 'EURC depeg opened (−727 bps)', payload_json = '{"signedDeviationBps":-727}'`);
    expect((await projectDepegOpened(db, { since: started - 1 })).projected).toBe(1);
    expect(sqlite.prepare("SELECT title FROM tape_events").get()?.title).toBe("EURC depeg opened (−300 bps)");
    expect((await projectDepegOpened(db, { since: started - 1 })).projected).toBe(0);
  });

  it("reconciles delayed confirmations behind the watermark without duplicating identities or regressing progress", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO depeg_events
      (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference, source)
      VALUES (?, ?, 'USDT', 'USD', 'below', -450, ?, 0.955, 1, 'live')`);
    insert.run(1, "usdt-tether", SEC);
    expect(await projectDepegOpened(db)).toEqual({ projected: 1, advanced: SEC });
    // Confirmation preserves the earlier pending first-seen time.
    insert.run(2, "usdc-circle", SEC - 1800);
    expect(await projectDepegOpened(db, { maxRows: 1 })).toEqual({ projected: 1, advanced: SEC });
    expect(await projectDepegOpened(db)).toEqual({ projected: 0, advanced: null });
    const events = sqlite.prepare("SELECT source_row_id, ts FROM tape_events ORDER BY source_row_id").all();
    expect(events).toEqual([{ source_row_id: "1", ts: SEC * 1000 }, { source_row_id: "2", ts: (SEC - 1800) * 1000 }]);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'tape-projector:cursor:depeg.opened'").get()?.value).toBe(String(SEC));

    insert.run(3, "dai-makerdao", RECONCILIATION_SINCE - 1);
    expect(await projectDepegOpened(db)).toEqual({ projected: 0, advanced: null });
    expect(await projectDepegOpened(db, { dryRun: true, fullSweep: true })).toMatchObject({ projected: 1 });
    expect(await projectDepegOpened(db, { since: 0, until: RECONCILIATION_SINCE })).toEqual({
      projected: 1, advanced: RECONCILIATION_SINCE - 1,
    });
    expect(await projectDepegOpened(db, { since: 0 })).toEqual({ projected: 0, advanced: null });
  });

  it("reconciles healed old resolutions and excludes non-recovery closures before batch limiting", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO depeg_events
      (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price,
       recovery_price, close_reason, peg_reference, source)
      VALUES (?, ?, 'USDT', 'USD', 'below', -450, ?, ?, 0.955, ?, ?, 1, 'live')`);
    insert.run(1, "usdt-tether", SEC - 900, SEC, 1, "recovered-primary");
    sqlite.exec("UPDATE depeg_events SET recovery_confirmed_first_in_band_at=ended_at-600, price_coverage_json=json_object('intervals',json_array(),'atParIntervals',json_array(json_array(ended_at-600,ended_at))), last_trusted_price_at=ended_at");
    insert.run(2, "usdc-circle", SEC - 7200, SEC - 3600, null, null);
    insert.run(3, "dai-makerdao", SEC - 10000, SEC - 8000, null, "superseded-direction");
    const prepare = vi.spyOn(db, "prepare");
    expect(await projectDepegResolved(db)).toEqual({ projected: 1, advanced: SEC });
    const sql = prepare.mock.calls.find(([query]) => query.includes("FROM depeg_events") && query.includes("ended_at > ?"))![0];
    const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all().map(row => row.detail).join();
    expect(plan).toContain("SEARCH depeg_events USING INDEX idx_depeg_resolved_ended");
    sqlite.prepare("UPDATE depeg_events SET close_reason = 'recovered-native', recovery_price = 1 WHERE id = 2").run();
    expect(await projectDepegResolved(db, { maxRows: 1, dryRun: true })).toEqual({ projected: 1, advanced: null });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM tape_events").get()?.count).toBe(1);
    expect(await projectDepegResolved(db, { maxRows: 1 })).toEqual({ projected: 1, advanced: SEC });
    expect(await projectDepegResolved(db, { maxRows: 1 })).toEqual({ projected: 0, advanced: null });
    expect(sqlite.prepare("SELECT source_row_id, ts FROM tape_events ORDER BY source_row_id").all()).toEqual([
      { source_row_id: "1", ts: (SEC - 600) * 1000 }, { source_row_id: "2", ts: (SEC - 3600) * 1000 },
    ]);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'tape-projector:cursor:depeg.resolved'").get()?.value).toBe(String(SEC));
  });

  it.each([
    {
      name: "opened batch through same-started_at rows",
      project: projectDepegOpened,
      type: "depeg.opened",
      limitedRows: [
        depegRow({ id: 1, stablecoin_id: "usdt-tether" }),
        depegRow({ id: 2, stablecoin_id: "usdc-circle" }),
      ],
      extraRow: depegRow({ id: 3, stablecoin_id: "dai-makerdao" }),
      limitedBinds: [RECONCILIATION_SINCE, "opened", 2],
      expandedBinds: [RECONCILIATION_SINCE, SEC, "opened"],
      sourceIds: ["1", "2", "3"],
      advanced: SEC,
    },
    {
      name: "resolved batch through same-ended_at rows",
      project: projectDepegResolved,
      type: "depeg.resolved",
      limitedRows: [
        depegRow({ id: 10, ended_at: SEC + 900, recovery_price: 0.999, close_reason: "recovered-primary" }),
        depegRow({ id: 11, ended_at: SEC + 900, recovery_price: 1.001, close_reason: "recovered-dex" }),
      ],
      extraRow: depegRow({ id: 12, ended_at: SEC + 900, recovery_price: 1, close_reason: "recovered-native" }),
      limitedBinds: [RECONCILIATION_SINCE, ...DEPEG_RECOVERY_CLOSE_REASONS, "resolved", 2],
      expandedBinds: [RECONCILIATION_SINCE, SEC + 900, ...DEPEG_RECOVERY_CLOSE_REASONS, "resolved"],
      sourceIds: ["10", "11", "12"],
      advanced: SEC + 900,
    },
  ])("expands a full $name before advancing the watermark", async ({ project, type, limitedRows, extraRow, limitedBinds, expandedBinds, sourceIds, advanced }) => {
    const db = mockTapeD1([
      { match: "FROM cache WHERE key", rows: [] },
      { match: MATCH_DEPEG_EVENTS, matchBinds: limitedBinds, rows: limitedRows },
      { match: MATCH_DEPEG_EVENTS, matchBinds: expandedBinds, rows: [...limitedRows, extraRow] },
    ]) as MockD1Database;

    const result = await project(db, { maxRows: 2 });

    expect(result).toEqual({ projected: 3, advanced });
    expect(tapeInsertBinds(db).map((binds) => binds[13])).toEqual(sourceIds);
    expect(tapeInsertBinds(db).map((binds) => binds[16])).toEqual([
      getMethodologyVersionAt("depeg-dews", advanced),
      getMethodologyVersionAt("depeg-dews", advanced),
      getMethodologyVersionAt("depeg-dews", advanced),
    ]);
    expect(tapeCacheWriteBinds(db, type)[0]?.[1]).toBe(String(advanced));
  });

  it("caps peak-worsened scans at the maxRows total instead of paging past it", async () => {
    const cappedPage = [
      depegRow({ id: 1, stablecoin_id: "usdt-tether" }),
      depegRow({ id: 2, stablecoin_id: "usdc-circle" }),
    ];
    const beyondCap = [
      depegRow({ id: 3, stablecoin_id: "dai-makerdao" }),
    ];
    const db = mockTapeD1([
      { match: "FROM cache WHERE key", rows: [] },
      { match: MATCH_DEPEG_EVENTS, matchBinds: [2], rows: cappedPage },
      { match: MATCH_DEPEG_EVENTS, matchBinds: [2, 2], rows: beyondCap },
    ]);

    const result = await projectDepegPeakWorsened(db, { maxRows: 2 });

    expect(result).toEqual({ projected: 0, advanced: null });
    const scans = db.getHistory().filter((entry) => entry.sql.includes(MATCH_DEPEG_EVENTS));
    expect(scans).toHaveLength(1);
    expect(scans[0]?.binds).toEqual([2]);
    const cacheWrites = db
      .getHistory()
      .filter((entry) => entry.sql.includes("INSERT INTO cache")
        && entry.binds[0] === "tape-projector:peak-worsened-seen");
    expect(JSON.parse(String(cacheWrites[0]?.binds[1]))).toEqual({
      "1": 450,
      "2": 450,
    });
  });

  it("preserves unscanned peak baselines under maxRows and prunes closures only after a full census", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(`INSERT INTO depeg_events
      (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference, source)
      VALUES (?, ?, ?, 'USD', 'below', -100, ?, 0.99, 1, 'live')`);
    insert.run(1, "usdt-tether", "USDT", SEC);
    insert.run(2, "usdc-circle", "USDC", SEC);
    const readSeen = () => JSON.parse(String(sqlite.prepare(
      "SELECT value FROM cache WHERE key = 'tape-projector:peak-worsened-seen'",
    ).get()!.value));

    expect(await projectDepegPeakWorsened(db)).toEqual({ projected: 0, advanced: null });
    expect(readSeen()).toEqual({ "1": 100, "2": 100 });
    expect(await projectDepegPeakWorsened(db, { maxRows: 1 })).toEqual({ projected: 0, advanced: null });
    expect(readSeen()).toEqual({ "1": 100, "2": 100 });
    sqlite.prepare("UPDATE depeg_events SET peak_deviation_bps = -200 WHERE id = 2").run();
    expect(await projectDepegPeakWorsened(db)).toEqual({ projected: 1, advanced: null });
    const event = sqlite.prepare("SELECT source_row_id, payload_json FROM tape_events").get()!;
    expect(event.source_row_id).toBe("2:200");
    expect(JSON.parse(String(event.payload_json))).toMatchObject({
      depegEventId: 2, prevAbsDeviationBps: 100, absDeviationBps: 200,
    });

    sqlite.prepare("UPDATE depeg_events SET ended_at = ? WHERE id = 2").run(SEC + 900);
    await projectDepegPeakWorsened(db, { maxRows: 1 });
    expect(readSeen()).toEqual({ "1": 100, "2": 200 });
    await projectDepegPeakWorsened(db);
    expect(readSeen()).toEqual({ "1": 100 });
  });

  it("rolls back a bounded peak write when its seen-map checkpoint fails", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.prepare(`INSERT INTO depeg_events
      (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference, source)
      VALUES (1, 'usdt-tether', 'USDT', 'USD', 'below', -100, ?, 0.99, 1, 'live')`).run(SEC);
    await projectDepegPeakWorsened(db);
    sqlite.exec(`UPDATE depeg_events SET peak_deviation_bps = -200;
      CREATE TRIGGER fail_peak_checkpoint BEFORE UPDATE ON cache
      WHEN NEW.key = 'tape-projector:peak-worsened-seen'
      BEGIN SELECT RAISE(ABORT, 'injected checkpoint failure'); END`);

    await expect(projectDepegPeakWorsened(db)).rejects.toThrow("injected checkpoint failure");
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM tape_events").get()?.count).toBe(0);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'tape-projector:peak-worsened-seen'").get()?.value)
      .toBe('{"1":100}');
    sqlite.exec("DROP TRIGGER fail_peak_checkpoint");
    vi.mocked(Date.now).mockReturnValue((SEC + 60) * 1000);
    await projectDepegPeakWorsened(db);
    expect(sqlite.prepare("SELECT source_row_id, ts FROM tape_events").all())
      .toEqual([{ source_row_id: "1:200", ts: (SEC + 60) * 1000 }]);
    expect(sqlite.prepare("SELECT value FROM cache WHERE key = 'tape-projector:peak-worsened-seen'").get()?.value)
      .toBe('{"1":200}');
  });

  it.each([
    { failure: "checkpoint", retained: 0 },
    { failure: "event batch", retained: 99 },
  ])("retains first-observation identities after a partial $failure failure and retry", async ({ failure, retained }) => {
    const { db, sqlite } = fixtures.open();
    const seed = sqlite.prepare(`INSERT INTO depeg_events
      (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference, source)
      VALUES (?, 'usdt-tether', 'USDT', 'USD', 'below', -100, ?, 0.99, 1, 'live')`);
    // The source schema identifies incidents by coin/start/source, independently of row ID.
    for (let id = 1; id <= 201; id += 1) seed.run(id, SEC - id);
    await projectDepegPeakWorsened(db);
    sqlite.exec("UPDATE depeg_events SET peak_deviation_bps = -200");
    sqlite.exec(failure === "checkpoint"
      ? `CREATE TRIGGER fail_peak BEFORE UPDATE ON cache
         WHEN NEW.key = 'tape-projector:peak-worsened-seen'
         BEGIN SELECT RAISE(ABORT, 'injected peak failure'); END`
      : `CREATE TRIGGER fail_peak BEFORE INSERT ON tape_events
         WHEN NEW.source_row_id = '101:200'
         BEGIN SELECT RAISE(ABORT, 'injected peak failure'); END`);

    await expect(projectDepegPeakWorsened(db)).rejects.toThrow("injected peak failure");
    const original = sqlite.prepare("SELECT * FROM tape_events ORDER BY id").all();
    expect(original).toHaveLength(retained);
    expect(original.every((row) => row.ts === SEC * 1000)).toBe(true);
    const seen = JSON.parse(String(sqlite.prepare(
      "SELECT value FROM cache WHERE key = 'tape-projector:peak-worsened-seen'",
    ).get()?.value));
    expect(Object.keys(seen)).toHaveLength(201);
    expect(Object.values(seen).filter((bps) => bps === 200)).toHaveLength(retained);
    expect(Object.values(seen).filter((bps) => bps === 100)).toHaveLength(201 - retained);

    sqlite.exec("DROP TRIGGER fail_peak");
    vi.mocked(Date.now).mockReturnValue((SEC + 60) * 1000);
    await projectDepegPeakWorsened(db);
    const result = await queryTapeEvents(db, { filters: {}, limit: 300, cursor: null, includeTotal: true });
    expect(result.total).toBe(201);
    for (const first of original) {
      // Resolve the original permalink and compare numeric ingestion ID,
      // timestamps, payload and every other persisted field after replay.
      expect(await db.prepare("SELECT * FROM tape_events WHERE event_id = ?").bind(first.event_id).first())
        .toEqual(first);
      const row = result.rows.find((item) => item.event_id === first.event_id)!;
      expect(mapTapeEventRow(row).event).toMatchObject({ id: first.event_id, ts: SEC * 1000 });
    }
    expect(result.rows.filter((row) => row.ts === (SEC + 60) * 1000)).toHaveLength(201 - retained);
    const checkpoint = JSON.parse(String(sqlite.prepare(
      "SELECT value FROM cache WHERE key = 'tape-projector:peak-worsened-seen'",
    ).get()?.value));
    expect(new Set(Object.values(checkpoint))).toEqual(new Set([200]));
    expect(await projectDepegPeakWorsened(db)).toEqual({ projected: 0, advanced: null });

    sqlite.exec("UPDATE depeg_events SET peak_deviation_bps = -300 WHERE id = 1");
    expect(await projectDepegPeakWorsened(db)).toEqual({ projected: 1, advanced: null });
    expect(sqlite.prepare("SELECT source_row_id FROM tape_events WHERE source_row_id LIKE '1:%' ORDER BY id").all())
      .toEqual([{ source_row_id: "1:200" }, { source_row_id: "1:300" }]);
  });

  it("drains every matching open row in default-size pages when no cap is set", async () => {
    const fullPage = Array.from(
      { length: DEFAULT_BATCH_LIMIT },
      (_, index) => depegRow({ id: index + 1, stablecoin_id: "usdt-tether" }),
    );
    const tail = [depegRow({ id: DEFAULT_BATCH_LIMIT + 1, stablecoin_id: "usdc-circle" })];
    const db = mockTapeD1([
      { match: "FROM cache WHERE key", rows: [] },
      { match: MATCH_DEPEG_EVENTS, matchBinds: [DEFAULT_BATCH_LIMIT], rows: fullPage },
      { match: MATCH_DEPEG_EVENTS, matchBinds: [DEFAULT_BATCH_LIMIT, DEFAULT_BATCH_LIMIT], rows: tail },
    ]);

    const result = await projectDepegPeakWorsened(db);

    expect(result).toEqual({ projected: 0, advanced: null });
    const scans = db.getHistory().filter((entry) => entry.sql.includes(MATCH_DEPEG_EVENTS));
    expect(scans).toHaveLength(2);
    expect(scans[1]?.binds).toEqual([DEFAULT_BATCH_LIMIT, DEFAULT_BATCH_LIMIT]);
    const cacheWrites = db
      .getHistory()
      .filter((entry) => entry.sql.includes("INSERT INTO cache")
        && entry.binds[0] === "tape-projector:peak-worsened-seen");
    const seen = JSON.parse(String(cacheWrites[0]?.binds[1])) as Record<string, number>;
    expect(Object.keys(seen)).toHaveLength(DEFAULT_BATCH_LIMIT + 1);
  });

  it("stores the canonical peg currency on projected depeg events", async () => {
    const { db, sqlite } = fixtures.open();
    // Live depeg rows carry the canonical peg type (`peggedUSD`).
    sqlite.prepare(`INSERT INTO depeg_events
      (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference, source)
      VALUES (1, 'usdt-tether', 'USDT', 'peggedUSD', 'below', -450, ?, 0.955, 1, 'live')`).run(SEC);
    expect(await projectDepegOpened(db)).toEqual({ projected: 1, advanced: SEC });

    vi.mocked(Date.now).mockReturnValue((SEC + 60) * 1000);
    await projectDepegPeakWorsened(db);
    sqlite.prepare("UPDATE depeg_events SET peak_deviation_bps = -700 WHERE id = 1").run();
    expect(await projectDepegPeakWorsened(db)).toEqual({ projected: 1, advanced: null });

    // The API-side peg filter over these rows is owned by api/__tests__/events.test.ts.
    expect(sqlite.prepare("SELECT peg_currency FROM tape_events ORDER BY id").all())
      .toEqual([{ peg_currency: "USD" }, { peg_currency: "USD" }]);
  });
});
