import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { FROZEN_IDS } from "@shared/lib/stablecoins/registry";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { persistDewsResults, reconcileDailyDewsHistorySnapshot } from "../../lib/dews/persistence";
import type { DewsComputedRow } from "../../lib/dews/contracts";
import type { ThreatBand } from "@shared/lib/classification";
import { buildDewsStablecoinIdsDigest, readDewsPublishedGenerationResult } from "../../lib/dews-publication-pointer";
import { loadPublishedStressSignalGeneration } from "../../lib/stress-signals-current-rows";
import { handleStressSignals } from "../../api/stress-signals";
import { loadPublicationHealth } from "../../lib/publication-contract";
import { StressSignalsAllResponseSchema } from "@shared/types/stress";
import { computeLiquiditySignal, computeSupplySignal } from "../../lib/dews/signal-families";
import { decodeLegacyStressSignals } from "../../lib/dews/source-state/legacy-bridge";
import { makeDewsInput } from "../../lib/__tests__/dews.test-support";
import { projectDewsBandTransitions } from "../../lib/tape-projectors/dews";

function buildDewsRow(stablecoinId: string, score = 12, band: ThreatBand = "CALM", value = 10): DewsComputedRow {
  return {
    stablecoinId,
    score,
    band,
    signals: { supply: { value, available: true, weight: 1 } },
    amplifiers: { psi: 1, contagion: 1 },
    baseScore: 12,
    finalScore: 12,
    availableWeight: 1,
    effectiveWeights: { supply: 1 },
    evidenceKinds: ["supply"],
    insufficientEvidenceReason: null,
    dataQualityScore: 1,
    topContributors: [],
  } as unknown as DewsComputedRow;
}

const SEALED_COLUMNS = "stablecoin_id, snapshot_date, score, band, signals_json, observed_at";
const readDaily = (sqlite: DatabaseSync, columns = "stablecoin_id, score") =>
  sqlite.prepare(`SELECT ${columns} FROM stress_signal_history ORDER BY stablecoin_id`).all();

const DAY_START = 1_800_000_000;
const openDatabases: DatabaseSync[] = [];
/** Every database closes after its test. */
function openDewsDb(options?: Parameters<typeof createLatestSchemaSqlite>[0]) {
  const { sqlite, db } = createLatestSchemaSqlite(options);
  openDatabases.push(sqlite);
  return { db, nowSec: Math.floor(Date.now() / 1000), sqlite };
}

/** Record one generation `offset` seconds into the day; null leaves its clock unknown. */
function recordDaily(db: D1Database, rows: DewsComputedRow[], offset: number | null = null, quarantined?: ReadonlySet<string>) {
  return reconcileDailyDewsHistorySnapshot(db, rows, DAY_START, undefined, quarantined, offset == null ? null : DAY_START + offset);
}

/** Publish one generation; every row shares the score and band. */
function publish(db: D1Database, nowSec: number, ids: readonly string[], options: {
  score?: number; band?: ThreatBand; degraded?: readonly string[]; eligible?: readonly string[]; quarantined?: string[];
} = {}) {
  return persistDewsResults({
    db, results: ids.map((id) => buildDewsRow(id, options.score, options.band)), eligibleIds: new Set(options.eligible ?? ids),
    degradedSources: options.degraded ?? [], quarantinedStablecoinIds: options.quarantined, nowSec,
  });
}

function insertDailyHistoryRow(sqlite: DatabaseSync, stablecoinId: string, snapshotDate: number): void {
  sqlite.prepare(
    `INSERT INTO stress_signal_history
       (stablecoin_id, snapshot_date, score, band, signals_json)
     VALUES (?, ?, 1, 'CALM', '{}')`,
  ).run(stablecoinId, snapshotDate);
}

function readDailyHistoryIds(sqlite: DatabaseSync, snapshotDate: number): string[] {
  return sqlite.prepare("SELECT stablecoin_id FROM stress_signal_history WHERE snapshot_date = ? ORDER BY stablecoin_id")
    .all(snapshotDate).map((row) => String(row.stablecoin_id));
}

function readDewsRows(
  sqlite: DatabaseSync,
  table: "stress_signals" | "stress_signals_latest",
  computedAt?: number,
): Array<{ stablecoinId: string; computedAt: number; score: number }> {
  const predicate = computedAt == null ? "" : "WHERE computed_at = ?";
  return sqlite.prepare(`SELECT stablecoin_id, computed_at, score FROM ${table} ${predicate} ORDER BY stablecoin_id`)
    .all(...(computedAt == null ? [] : [computedAt]))
    .map((row) => ({ stablecoinId: String(row.stablecoin_id), computedAt: Number(row.computed_at), score: Number(row.score) }));
}

async function observeDewsPublication(sqlite: DatabaseSync, db: D1Database, nowSec: number) {
  const pointer = await readDewsPublishedGenerationResult(db, nowSec);
  const published = await loadPublishedStressSignalGeneration(db, nowSec);
  const apiResponse = await handleStressSignals(db, new URL("https://x/api/stress-signals"));
  const response = StressSignalsAllResponseSchema.parse(await apiResponse.json());
  const health = (await loadPublicationHealth(db, nowSec)).surfaces.dews;
  const ledger = sqlite
    .prepare(
      `SELECT generation_id, state, published_rows, expected_rows, artifact_checksum
       FROM surface_publication_generations
      WHERE surface = 'dews'
      ORDER BY started_at`,
    )
    .all()
    .map((row) => ({
      generationId: String(row.generation_id),
      state: String(row.state),
      publishedRows: Number(row.published_rows),
      expectedRows: Number(row.expected_rows),
      checksum: String(row.artifact_checksum),
    }));
  const freshness = sqlite.prepare("SELECT updated_at FROM cache WHERE key = 'freshness:dews'").get() as
    { updated_at: number } | undefined;

  return {
    pointer,
    published,
    current: readDewsRows(sqlite, "stress_signals"),
    latest: readDewsRows(sqlite, "stress_signals_latest"),
    api: { status: apiResponse.status, updatedAt: response.updatedAt, stablecoinIds: Object.keys(response.signals).sort() },
    servedScores: Object.fromEntries(Object.entries(response.signals).map(([id, signal]) => [id, signal.score])),
    ledger,
    health: health && { published: health.lastPublishedGeneration?.generationId, attempted: health.lastAttemptedGeneration?.generationId },
    freshnessAt: freshness?.updated_at ?? null,
  };
}

describe("persistDewsResults", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const sqlite of openDatabases.splice(0)) sqlite.close();
  });

  it("roundtrips full, partial, unavailable and legacy-unknown composite coverage without rewriting history", async () => {
    const { db, nowSec, sqlite } = openDewsDb();
    const inputs = {
      "usdt-tether": makeDewsInput({
        mcapUsd: 1e9, circulatingCurrent: 95, circulatingPrevDay: 100, circulatingPrevWeek: 100,
        liquidityScore: 80, liquidityScore7dAgo: 100, tvlCurrent: 75, tvl7dAgo: 100,
      }),
      "usdc-circle": makeDewsInput({
        mcapUsd: 1e9, circulatingCurrent: 95, circulatingPrevDay: 100, circulatingPrevWeekAvailable: false,
        liquidityScore: 80, liquidityScore7dAgo: null, tvlCurrent: 75, tvl7dAgo: 100,
      }),
      "dai-makerdao": makeDewsInput({
        circulatingPrevDayAvailable: false, circulatingPrevWeekAvailable: false,
        liquidityScore: 80, liquidityScore7dAgo: null, tvlCurrent: null, tvl7dAgo: null,
      }),
    };
    const results: DewsComputedRow[] = Object.entries(inputs).map(([id, input]) => ({
      ...buildDewsRow(id), signals: { supply: computeSupplySignal(input), liq: computeLiquiditySignal(input) },
    }));
    const legacy = buildDewsRow("usde-ethena");
    legacy.signals = { supply: { value: 10, available: true }, liq: { value: 0, available: false } };
    results.push(legacy);
    const ids = new Set(results.map((row) => row.stablecoinId));
    const expected = {
      "usdt-tether": { supply: { componentCoverage: 1, delta1d: -5, delta7d: -5 }, liq: { value: 45, componentCoverage: 1 } },
      "usdc-circle": {
        supply: { value: 65, componentCoverage: 0.6, delta1d: -5, delta7d: null },
        liq: { value: 40, componentCoverage: 0.5, scoreDelta7d: null, tvlDelta7d: -25 },
      },
      "dai-makerdao": {
        supply: { available: false, componentCoverage: 0, delta1d: null, delta7d: null },
        liq: { available: false, componentCoverage: 0, scoreDelta7d: null, tvlDelta7d: null },
      },
      "usde-ethena": legacy.signals,
    };
    await persistDewsResults({ db, results, eligibleIds: ids, degradedSources: [], nowSec });
    await reconcileDailyDewsHistorySnapshot(db, results, nowSec - 86_400);
    for (const table of ["stress_signals", "stress_signals_latest", "stress_signal_publication_rows", "stress_signal_history"]) {
      const rows = sqlite.prepare(`SELECT stablecoin_id, signals_json FROM ${table}`).all();
      expect(rows).toHaveLength(table === "stress_signal_history" ? 8 : 4);
      for (const row of rows) {
        const decoded = decodeLegacyStressSignals(String(row.signals_json), nowSec);
        expect(decoded.ok).toBe(true);
        if (!decoded.ok) throw new Error(decoded.reason);
        expect(decoded.payload).toMatchObject(expected[row.stablecoin_id as keyof typeof expected]);
        if (row.stablecoin_id === "usde-ethena") {
          expect(decoded.payload.supply).not.toHaveProperty("componentCoverage");
          expect(decoded.payload.liq).not.toHaveProperty("componentCoverage");
        }
      }
    }
    const served = StressSignalsAllResponseSchema.parse(await (await handleStressSignals(db, new URL("https://x/api/stress-signals"))).json());
    expect(served.signals["usdc-circle"]?.signals).toMatchObject(expected["usdc-circle"]);
    const history = readDaily(sqlite, SEALED_COLUMNS);
    await persistDewsResults({ db, results, eligibleIds: ids, degradedSources: [], nowSec: nowSec + 60 });
    expect(readDaily(sqlite, SEALED_COLUMNS)).toEqual(history);
  });

  it("updates every latest-row field in place while preserving publication and sparse history clocks", async () => {
    let prune = "";
    const { sqlite, db } = openDewsDb({ onRun: (sql) => {
      if (sql.includes("pharos:dews:stress-current-prune-old")) prune = sql;
    } });
    const nowSec = Math.floor(Date.now() / 1000);
    const ids = ["usdc-circle", "usdt-tether"];
    const persist = (rows: DewsComputedRow[], clock: number) => persistDewsResults({
      db, results: rows, eligibleIds: new Set(ids), degradedSources: [], nowSec: clock,
    });
    const frozen = [...FROZEN_IDS][0]!;
    for (const id of [ids[0]!, frozen, "orphan"]) {
      sqlite.prepare("INSERT INTO stress_signals VALUES (?, ?, 1, 'CALM', '{}')").run(id, nowSec - 8 * 86_400);
    }
    await persist(ids.map((id) => buildDewsRow(id)), nowSec - 120);
    expect(readDewsRows(sqlite, "stress_signals").map((row) => row.stablecoinId).sort()).toEqual([...ids, frozen].sort());
    expect(sqlite.prepare(`EXPLAIN QUERY PLAN ${prune}`).all(JSON.stringify([...FROZEN_IDS]), nowSec - 7 * 86_400)
      .map((row) => row.detail)).toContain("SEARCH s USING COVERING INDEX idx_stress_coin_date (stablecoin_id=? AND computed_at<?)");
    const identity = sqlite.prepare("SELECT rowid FROM stress_signals_latest WHERE stablecoin_id = ?").get(ids[0]!);
    const changed = {
      ...buildDewsRow(ids[0]!, 44), band: "ALERT",
      signals: { supply: { value: 40, available: true, weight: 1 } },
      baseScore: 40, finalScore: 44, sourceAges: { supply: 15 },
    } as DewsComputedRow;
    await persist([changed, buildDewsRow(ids[1]!)], nowSec);
    const latest = sqlite.prepare("SELECT * FROM stress_signals_latest WHERE stablecoin_id = ?").get(ids[0]!)!;
    expect(latest).toEqual({
      stablecoin_id: ids[0], computed_at: nowSec, score: 44, band: "ALERT", updated_at: nowSec,
      signals_json: JSON.stringify({
        signals: changed.signals, amplifiers: changed.amplifiers,
        baseScore: changed.baseScore, finalScore: changed.finalScore,
        effectiveWeights: changed.effectiveWeights, evidenceKinds: changed.evidenceKinds,
        insufficientEvidenceReason: changed.insufficientEvidenceReason,
        dataQualityScore: changed.dataQualityScore, topContributors: changed.topContributors,
        sourceAges: changed.sourceAges,
      }),
    });
    expect(sqlite.prepare("SELECT rowid FROM stress_signals_latest WHERE stablecoin_id = ?").get(ids[0]!)).toEqual(identity);
    expect(sqlite.prepare(
      "SELECT computed_at, score FROM stress_signal_publication_rows WHERE stablecoin_id = ? ORDER BY computed_at",
    ).all(ids[0]!)).toEqual([{ computed_at: nowSec - 120, score: 12 }, { computed_at: nowSec, score: 44 }]);
    expect(sqlite.prepare("SELECT computed_at, score FROM stress_signals WHERE stablecoin_id = ? ORDER BY computed_at").all(ids[0]!)).toEqual([{ computed_at: nowSec - 120, score: 12 }, { computed_at: nowSec, score: 44 }]);
    await persist([changed, buildDewsRow(ids[1]!)], nowSec - 60);
    expect(sqlite.prepare("SELECT computed_at, updated_at FROM stress_signals_latest WHERE stablecoin_id = ?")
      .get(ids[0]!)).toEqual({ computed_at: nowSec - 60, updated_at: nowSec - 60 });
    expect(await readDewsPublishedGenerationResult(db, nowSec)).toMatchObject({ computedAt: nowSec });
  });

  it.each(["score", "band", "signals"] as const)("reseals changed identities without rewriting identical rows (%s)", async (field) => {
    const { sqlite, db } = openDewsDb();
    const initial = ["unchanged", "changed", "departed"].map((id) => buildDewsRow(id));
    await recordDaily(db, initial, 60);
    const readUnchanged = () => sqlite.prepare(`SELECT rowid, ${SEALED_COLUMNS} FROM stress_signal_history WHERE stablecoin_id = 'unchanged'`).get();
    const unchanged = readUnchanged();
    sqlite.exec(`CREATE TABLE daily_write_audit (operation TEXT NOT NULL, stablecoin_id TEXT NOT NULL);
      CREATE TRIGGER audit_daily_update AFTER UPDATE ON stress_signal_history BEGIN
        INSERT INTO daily_write_audit VALUES ('update', NEW.stablecoin_id); END;
      CREATE TRIGGER audit_daily_delete AFTER DELETE ON stress_signal_history BEGIN
        INSERT INTO daily_write_audit VALUES ('delete', OLD.stablecoin_id); END;
      CREATE TRIGGER audit_daily_insert AFTER INSERT ON stress_signal_history BEGIN
        INSERT INTO daily_write_audit VALUES ('insert', NEW.stablecoin_id); END;`);
    const changed = buildDewsRow("changed");
    if (field === "score") changed.score = 44;
    if (field === "band") changed.band = "ALERT";
    if (field === "signals") changed.signals = { ...changed.signals, supply: { value: 22, available: true } };
    const results = [buildDewsRow("unchanged"), changed, buildDewsRow("new")];
    expect(await recordDaily(db, results, 120)).toEqual({
      rewritten: true, previousOwnedRowCount: 3, sealedRowCount: 3,
    });
    expect(readDailyHistoryIds(sqlite, DAY_START)).toEqual(["changed", "new", "unchanged"]);
    expect(readUnchanged()).toEqual(unchanged);
    expect(sqlite.prepare("SELECT * FROM daily_write_audit ORDER BY operation").all()).toEqual([
      { operation: "delete", stablecoin_id: "departed" },
      { operation: "insert", stablecoin_id: "new" },
      { operation: "update", stablecoin_id: "unchanged" }, { operation: "update", stablecoin_id: "changed" },
    ]);
    const stored = sqlite.prepare("SELECT score, band, signals_json FROM stress_signal_history WHERE stablecoin_id = 'changed'").get()!;
    expect(stored.score).toBe(changed.score);
    expect(stored.band).toBe(changed.band);
    expect(JSON.parse(String(stored.signals_json)).signals).toEqual(changed.signals);
    results[1] = buildDewsRow("changed", 99);
    expect(await recordDaily(db, results)).toMatchObject({ rewritten: false });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM daily_write_audit").get()).toEqual({ count: 4 });
    const clocks = () => readDaily(sqlite, "stablecoin_id, observed_at - snapshot_date, sample_count").map((row) => Object.values(row));
    // A joiner's earlier readings are unknown, so only day-long members carry a summary.
    expect(clocks()).toEqual([["changed", 120, 2], ["new", 120, null], ["unchanged", 60, 2]]);
    // A generation older than the newest folded one cannot change membership.
    expect(await recordDaily(db, [buildDewsRow("late")], 90)).toMatchObject({ rewritten: false });
    // A same-second conflict leaves a rewritten seal's clock unknown, but its sample is folded.
    await recordDaily(db, [...results, buildDewsRow("later")], 120);
    expect(clocks()).toEqual([["changed", null, 3], ["later", 120, null], ["new", 120, null], ["unchanged", 60, 3]]);
  });

  // Reading: [clock offset (null = unknown), score, band, payload marker].
  // Summary: [max score, band, clock, payload, first-alert clock, band, samples].
  type Reading = [number | null, number, ThreatBand, number];
  const NO_SUMMARY = [null, null, null, null, null, null, null];
  const readSummary = (sqlite: DatabaseSync) => {
    const { seal_clock, seal_payload, score, ...summary } = sqlite.prepare(
      `SELECT score, observed_at - snapshot_date AS seal_clock, json_extract(signals_json, '$.signals.supply.value') AS seal_payload,
              max_score, max_band, max_observed_at - snapshot_date AS max_clock,
              json_extract(max_signals_json, '$.signals.supply.value') AS max_payload,
              first_alert_at - snapshot_date AS alert_clock, first_alert_band, sample_count
         FROM stress_signal_history`,
    ).get()!;
    return { seal: [score, seal_clock, seal_payload], summary: Object.values(summary) };
  };
  const foldReadings = async (db: D1Database, readings: Reading[]) => {
    for (const [offset, score, band, value] of readings) {
      await recordDaily(db, [buildDewsRow("usdt-tether", score, band, value)], offset);
    }
  };

  it.each<[string, Reading[], unknown[], unknown[]]>([
    ["tied peak keeps its first envelope", [[10, 70, "WARNING", 1], [20, 70, "WARNING", 2], [30, 30, "CALM", 3]],
      [70, 10, 1], [70, "WARNING", 10, 1, 10, "WARNING", 3]],
    ["late high and its replay", [[20, 12, "CALM", 1], [30, 12, "CALM", 2], [10, 70, "WARNING", 3], [10, 70, "WARNING", 3]],
      [12, 20, 1], [70, "WARNING", 10, 3, 10, "WARNING", 3]],
    ["late lower alert", [[20, 70, "WARNING", 1], [10, 45, "ALERT", 2]], [70, 20, 1], [70, "WARNING", 20, 1, 10, "ALERT", 2]],
    ["identical retry", [[10, 70, "WARNING", 1], [10, 70, "WARNING", 1]], [70, 10, 1], [70, "WARNING", 10, 1, 10, "WARNING", 1]],
    ["same-second conflict and both replays", [[10, 12, "CALM", 1], [10, 70, "WARNING", 2], [10, 12, "CALM", 1], [10, 70, "WARNING", 2]],
      [12, 10, 1], [70, "WARNING", 10, 2, 10, "WARNING", 2]],
    ["unknown and out-of-day clocks", [[null, 70, "WARNING", 1], [null, 80, "DANGER", 2], [-1, 80, "DANGER", 2], [86_400, 80, "DANGER", 2]],
      [70, null, 1], NO_SUMMARY],
    ["unknown clock after a known one", [[10, 12, "CALM", 1], [null, 80, "DANGER", 2]], [12, 10, 1], [12, "CALM", 10, 1, null, null, 1]],
    ["row sealed without a summary stays unknown", [[null, 12, "CALM", 1], [10, 80, "DANGER", 2]], [12, null, 1], NO_SUMMARY],
  ])("folds daily history: %s", async (_label, readings, seal, summary) => {
    const { sqlite, db } = openDewsDb();
    await foldReadings(db, readings);
    expect(readSummary(sqlite)).toEqual({ seal, summary });
  });

  it.each(["ON", "OFF"])("clears the summary when an older Worker rewrites the row (recursive_triggers %s)", async (recursive) => {
    const older = (payload: string, clock: string) => `INSERT INTO stress_signal_history
      (stablecoin_id, snapshot_date, score, band, signals_json${clock && ", observed_at"})
      SELECT stablecoin_id, snapshot_date, score, band, ${payload}${clock && `, ${clock}`} FROM stress_signal_history WHERE true
      ON CONFLICT(stablecoin_id, snapshot_date) DO UPDATE SET score = excluded.score, band = excluded.band,
        signals_json = excluded.signals_json${clock && ", observed_at = excluded.observed_at"}`;
    const changed = "json_set(signals_json, '$.signals.supply.value', 9)";
    for (const [payload, clock, sealClock, summary] of [
      ["signals_json", "", 10, [70, "WARNING", 10, 1, 10, "WARNING", 1]],
      [changed, "", null, NO_SUMMARY],
      [changed, "observed_at", null, NO_SUMMARY],
      [changed, "observed_at + 5", 15, NO_SUMMARY],
    ] as const) {
      const { sqlite, db } = openDewsDb();
      sqlite.exec(`PRAGMA recursive_triggers = ${recursive}`);
      await foldReadings(db, [[10, 70, "WARNING", 1]]);
      sqlite.exec(older(payload, clock));
      expect(readSummary(sqlite)).toEqual({ seal: [70, sealClock, payload === changed ? 9 : 1], summary });
      // The returning Worker cannot rebuild what the older writer did not record.
      await foldReadings(db, [[20, 80, "DANGER", 2]]);
      if (payload === changed) expect(readSummary(sqlite).summary).toEqual(NO_SUMMARY);
    }
  });

  // One letter per coin. A racing generation, or a pre-0331 Worker's SQL, commits between the last one's read and its batch.
  const legacyReseal = "DELETE FROM stress_signal_history WHERE stablecoin_id = 'B'";
  it.each<[string, [string, number][], [string, number] | string | null, Record<string, number | null>]>([
    ["a stale older read", [["AB", 10], ["AB", 15]], ["B", 20], { B: 3 }],
    ["a stale newest read", [["AB", 10], ["AB", 30]], ["B", 20], { A: null, B: 3 }],
    ["a day without any summary", [["A", 10], ["B", 20], ["B", 40], ["AB", 30]], null, { B: null }],
    ["two attempts at one generation", [["AB", 10]], ["AB", 10], { A: 1, B: 1 }],
    ["a legacy swap", [["AB", 10], ["B", 30]], legacyReseal, { B: null }],
    ["a legacy departure", [["AB", 10], ["AB", 30]], legacyReseal, { A: 2, B: null }],
    ["a newer legacy clock", [["AB", 10], ["B", 30]], `UPDATE stress_signal_history SET observed_at = ${DAY_START + 40}`, { A: 1, B: 2 }],
  ])("keeps the newest accepted membership after %s", async (_label, generations, racing, samples) => {
    const { sqlite, db } = openDewsDb();
    const record = (target: D1Database, [ids, at]: [string, number]) => recordDaily(target, [...ids].map((id) => buildDewsRow(id)), at);
    const last = generations.pop()!;
    for (const generation of generations) await record(db, generation);
    const batch = vi.fn((statements: D1PreparedStatement[]) => db.batch(statements));
    if (racing) batch.mockImplementationOnce(async (statements) => {
      if (typeof racing === "string") sqlite.exec(racing);
      else await record(db, racing);
      return db.batch(statements);
    });
    await record({ ...db, batch } as unknown as D1Database, last);
    expect(Object.fromEntries(readDaily(sqlite, "stablecoin_id, sample_count").map((row) => [row.stablecoin_id, row.sample_count]))).toEqual(samples);
  });

  it("keeps daily upserts inside D1's bound limit across multiple statements", async () => {
    const statements: string[] = [];
    const { sqlite, db } = openDewsDb({
      onRun: (sql) => {
        if (/stress-history-daily-(seal|update)/.test(sql)) statements.push(sql);
      },
    });
    const rows = Array.from({ length: 41 }, (_, index) => buildDewsRow(`coin-${index}`));
    expect(await recordDaily(db, rows)).toMatchObject({ rewritten: true, sealedRowCount: 41 });
    await recordDaily(db, rows, 0);
    expect(statements.map((sql) => sql.match(/\?/g)?.length)).toEqual([91, 91, 91, 91, 91, 78, 97, 97, 17]);
    expect(readDailyHistoryIds(sqlite, DAY_START)).toHaveLength(41);
  });

  it("quarantines latest rows without erasing history or accepted buffers, then heals", async () => {
    const { db, nowSec, sqlite } = openDewsDb();
    const ids = ["usdt-tether", "usdc-circle"];
    const [baseline, quarantined, held] = [nowSec - 180, nowSec - 120, nowSec - 60];
    const persist = (computedAt: number, admitted: string[], quarantined: string[]) =>
      publish(db, computedAt, admitted, { eligible: ids, quarantined });
    await persist(baseline, ids, []);
    const sparseBefore = readDewsRows(sqlite, "stress_signals");
    const daily = () => readDaily(sqlite, SEALED_COLUMNS);
    const dailyBefore = daily();
    await expect(persist(quarantined, ["usdc-circle"], ["usdt-tether"])).resolves.toMatchObject({
      currentGenerationRows: 1, latestGenerationRows: 1, publicationPointerWritten: true,
    });
    expect(await readDewsPublishedGenerationResult(db, nowSec)).toMatchObject({
      status: "ok", computedAt: quarantined, expectedRowCount: 1,
      stablecoinIdsDigest: buildDewsStablecoinIdsDigest(["usdc-circle"]),
    });
    expect(readDewsRows(sqlite, "stress_signals_latest")).toEqual([{ stablecoinId: "usdc-circle", computedAt: quarantined, score: 12 }]);
    expect(readDewsRows(sqlite, "stress_signals")).toEqual(sparseBefore);
    expect(daily()).toEqual(dailyBefore);
    expect(sqlite.prepare(
      "SELECT stablecoin_id FROM stress_signal_publication_rows WHERE computed_at = ? ORDER BY stablecoin_id",
    ).all(baseline)).toEqual(ids.slice().sort().map((stablecoin_id) => ({ stablecoin_id })));

    await expect(persist(held, [], ids)).resolves.toMatchObject({ publicationPointerWritten: false, publishedGeneration: null });
    expect(readDewsRows(sqlite, "stress_signals_latest")).toEqual([]);
    const published = await loadPublishedStressSignalGeneration(db, nowSec);
    expect(published).toMatchObject({ status: "ok", computedAt: quarantined });
    if (published.status === "ok") expect(published.rows.map((row) => row.stablecoin_id)).toEqual(["usdc-circle"]);
    expect(daily()).toEqual(dailyBefore);

    await persist(nowSec, ids, []);
    expect(await readDewsPublishedGenerationResult(db, nowSec)).toMatchObject({
      status: "ok", computedAt: nowSec, expectedRowCount: 2,
      stablecoinIdsDigest: buildDewsStablecoinIdsDigest(ids),
    });
    expect(readDewsRows(sqlite, "stress_signals_latest").map((row) => row.stablecoinId)).toEqual(ids.slice().sort());
  });

  it("surfaces a missing mandatory latest-signal table", async () => {
    const { sqlite, db, nowSec } = openDewsDb();
    sqlite.exec("DROP TABLE stress_signals_latest");
    await expect(publish(db, nowSec, ["usdt-tether"])).rejects.toThrow("no such table: stress_signals_latest");
  });

  it("replaces count-equal swaps and shrinkage with the exact daily identity set beside frozen and quarantined evidence", async () => {
    const { sqlite, db } = openDewsDb();
    const evidence = [[...FROZEN_IDS][0]!, "quarantined"];
    insertDailyHistoryRow(sqlite, "usdt-tether", DAY_START);
    insertDailyHistoryRow(sqlite, "stale-coin", DAY_START);
    for (const id of evidence) insertDailyHistoryRow(sqlite, id, DAY_START);
    for (const ids of [["usdt-tether", "usdc-circle"], ["usdc-circle"]]) {
      expect(await recordDaily(db, ids.map((id) => buildDewsRow(id)), null, new Set(evidence.slice(1))))
        .toMatchObject({ rewritten: true, previousOwnedRowCount: 2, sealedRowCount: ids.length });
      expect(readDailyHistoryIds(sqlite, DAY_START)).toEqual([...ids, ...evidence].sort());
    }
    expect(sqlite.prepare("SELECT score, signals_json FROM stress_signal_history WHERE stablecoin_id = 'quarantined'").get()).toEqual({ score: 1, signals_json: "{}" });
  });

  it("rolls back the daily delete when an exact-set replacement insert fails", async () => {
    const { sqlite, db } = openDewsDb();
    insertDailyHistoryRow(sqlite, "legacy-a", DAY_START);
    insertDailyHistoryRow(sqlite, "legacy-b", DAY_START);
    sqlite.exec(`CREATE TRIGGER fail_daily_history_seal BEFORE INSERT ON stress_signal_history
      WHEN NEW.stablecoin_id = 'usdc-circle' BEGIN SELECT RAISE(ABORT, 'daily history seal failed'); END;`);
    for (const [second, error] of [["usdc-circle", "daily history seal failed"], ["usdt-tether", "duplicate stablecoin identities"]] as const) {
      await expect(recordDaily(db, [buildDewsRow("usdt-tether"), buildDewsRow(second)])).rejects.toThrow(error);
    }
    expect(readDailyHistoryIds(sqlite, DAY_START)).toEqual(["legacy-a", "legacy-b"]);
  });

  it("publishes complete generations, withholds a degraded generation, and rolls back an interrupted publication", async () => {
    const { db, nowSec, sqlite } = openDewsDb();
    const [baseline, degraded, retry] = [nowSec - 180, nowSec - 120, nowSec - 60];
    const checksum = buildDewsStablecoinIdsDigest(["usdt-tether"]);
    const row = (computedAt: number) => [{ stablecoinId: "usdt-tether", computedAt, score: 12 }];
    const ledger = (at: number) => ({ generationId: `dews:${at}`, state: "published", publishedRows: 1, expectedRows: 1, checksum });
    /** Readers serve one accepted generation everywhere while health names the latest attempt. */
    const expectServed = async (at: number, attempted: number) => {
      const observed = await observeDewsPublication(sqlite, db, nowSec);
      expect(observed).toMatchObject({
        pointer: { status: "ok", computedAt: at, expectedRowCount: 1, stablecoinIdsDigest: checksum },
        published: { status: "ok", computedAt: at, exactCoverageVerified: true }, freshnessAt: at,
      });
      expect(observed.api).toEqual({ status: 200, updatedAt: at, stablecoinIds: ["usdt-tether"] });
      expect(observed.health).toEqual({ published: `dews:${at}`, attempted: `dews:${attempted}` });
      return observed;
    };

    await expect(publish(db, baseline, ["usdt-tether"])).resolves.toMatchObject({
      currentGenerationRows: 1, latestGenerationRows: 1, publishedGeneration: baseline,
    });
    expect(await expectServed(baseline, baseline)).toMatchObject({ current: row(baseline), latest: row(baseline), ledger: [ledger(baseline)] });

    await expect(publish(db, degraded, ["usdt-tether"], { score: 27, degraded: ["dex-liquidity-freshness"] }))
      .resolves.toMatchObject({ publicationPointerWritten: false, publishedGeneration: null });
    expect((await expectServed(baseline, degraded)).servedScores).toEqual({ "usdt-tether": 12 });
    expect(sqlite.prepare("SELECT state, failure_reason FROM surface_publication_generations WHERE generation_id = ?")
      .get(`dews:${degraded}`)).toEqual({ state: "rejected", failure_reason: "degraded-sources:dex-liquidity-freshness" });

    sqlite.exec(`CREATE TRIGGER drop_dews_publication_candidate AFTER INSERT ON stress_signal_publication_rows
      WHEN NEW.computed_at = ${retry} BEGIN DELETE FROM stress_signal_publication_rows
        WHERE stablecoin_id = NEW.stablecoin_id AND computed_at = NEW.computed_at; END;`);
    await expect(publish(db, retry, ["usdt-tether"])).rejects.toThrow("DEWS publication incomplete");
    const interrupted = await expectServed(baseline, degraded);
    expect(readDewsRows(sqlite, "stress_signals", retry)).toEqual([]);
    expect(interrupted.latest).toEqual(row(retry));
    expect(interrupted.ledger.map((entry) => entry.generationId)).toEqual([`dews:${baseline}`, `dews:${degraded}`]);

    sqlite.exec("DROP TRIGGER drop_dews_publication_candidate");
    await expect(publish(db, retry, ["usdt-tether"])).resolves.toMatchObject({ publishedGeneration: retry });
    expect((await expectServed(retry, retry)).ledger.at(-1)).toEqual(ledger(retry));
  });

  it("keeps an accepted band change in sparse history after a withheld generation", async () => {
    const { db, nowSec, sqlite } = openDewsDb();
    const [published, withheld, accepted] = [nowSec - 180, nowSec - 120, nowSec - 60];
    const warning = { score: 62, band: "WARNING" } as const;
    await publish(db, published, ["usdt-tether"]);
    await expect(publish(db, withheld, ["usdt-tether"], { ...warning, degraded: ["dex-liquidity-freshness"] }))
      .resolves.toMatchObject({ publicationPointerWritten: false, publishedGeneration: null });
    await expect(publish(db, accepted, ["usdt-tether"], warning))
      .resolves.toMatchObject({ publicationPointerWritten: true, publishedGeneration: accepted });

    expect(sqlite.prepare(
      "SELECT computed_at, score, band FROM stress_signals WHERE stablecoin_id = ? ORDER BY computed_at",
    ).all("usdt-tether")).toEqual([
      { computed_at: published, score: 12, band: "CALM" },
      { computed_at: withheld, score: 62, band: "WARNING" },
      { computed_at: accepted, score: 62, band: "WARNING" },
    ]);
    await expect(projectDewsBandTransitions(db)).resolves.toEqual({ projected: 1, advanced: accepted });
    expect(sqlite.prepare("SELECT type, source_row_id FROM tape_events ORDER BY id").all()).toEqual([
      { type: "dews.escalated", source_row_id: `usdt-tether:${accepted}:WARNING` },
    ]);
  });

  it("seeds daily values from the first accepted same-cohort recovery, not the rejected first run", async () => {
    const { db, nowSec, sqlite } = openDewsDb();
    const persist = (clock: number, score: number, degraded: string[] = []) => publish(db, clock, ["usdt-tether"], { score, degraded });
    const daily = () => readDaily(sqlite);
    await expect(persist(nowSec - 180, 70, ["yield-rankings-freshness"])).resolves.toMatchObject({ publicationPointerWritten: false });
    expect(daily()).toEqual([]);
    await expect(persist(nowSec - 120, 25)).resolves.toMatchObject({ publicationPointerWritten: true });
    expect(daily()).toEqual([{ stablecoin_id: "usdt-tether", score: 25 }]);
    await persist(nowSec - 60, 80, ["dex-liquidity-freshness"]);
    await persist(nowSec, 40);
    expect(daily()).toEqual([{ stablecoin_id: "usdt-tether", score: 25 }]);
  });

  it("reseals changed membership only after acceptance, not a dependency hold or older-pointer refusal", async () => {
    const { db, nowSec, sqlite } = openDewsDb();
    const eligible = ["usdt-tether", "usdc-circle", "dai-makerdao"];
    const persist = (clock: number, ids: string[], score: number, degraded: string[] = []) => publish(db, clock, ids, { score, degraded, eligible });
    const daily = () => readDaily(sqlite);
    await persist(nowSec - 120, ["usdt-tether", "usdc-circle"], 12);
    const before = daily();
    await expect(persist(nowSec - 60, ["usdt-tether", "dai-makerdao"], 80, ["yield-rankings-freshness"]))
      .resolves.toMatchObject({ publicationPointerWritten: false });
    expect(daily()).toEqual(before);
    await expect(persist(nowSec - 180, ["usdt-tether", "dai-makerdao"], 60)).resolves.toMatchObject({ publicationPointerWritten: false });
    expect(daily()).toEqual(before);
    await persist(nowSec, ["usdt-tether", "dai-makerdao"], 35);
    expect(daily()).toEqual([{ stablecoin_id: "dai-makerdao", score: 35 }, { stablecoin_id: "usdt-tether", score: 35 }]);
  });

  it.each([
    ["buffer count", "stress_signal_publication_rows", "DELETE", "DEWS publication incomplete"],
    ["latest count", "stress_signals_latest", "DELETE", "DEWS publication incomplete"],
    ["buffer identity", "stress_signal_publication_rows", "UPDATE", "DEWS publication identity mismatch"],
    ["latest identity", "stress_signals_latest", "UPDATE", "DEWS publication identity mismatch"],
    ["pointer", "cache", "ABORT", "pointer acceptance failed"],
  ])("does not seed daily history when %s acceptance fails", async (_label, table, mutation, error) => {
    const { db, nowSec, sqlite } = openDewsDb();
    const persist = (clock: number, score: number) => publish(db, clock, ["usdt-tether"], { score, eligible: ["usdt-tether", "usdc-circle"] });
    const candidate = "WHERE stablecoin_id = NEW.stablecoin_id AND computed_at = NEW.computed_at";
    sqlite.exec(`CREATE TRIGGER reject_candidate AFTER INSERT ON ${table} ${mutation === "ABORT" ? "WHEN NEW.key = 'dews:published-generation'" : ""} BEGIN
      ${mutation === "ABORT" ? `SELECT RAISE(ABORT, '${error}')`
        : mutation === "DELETE" ? `DELETE FROM ${table} ${candidate}` : `UPDATE ${table} SET stablecoin_id = 'usdc-circle' ${candidate}`};
      END;`);
    await expect(persist(nowSec - 60, 80)).rejects.toThrow(error);
    expect(readDaily(sqlite)).toEqual([]);
    expect(sqlite.prepare("SELECT * FROM surface_publication_generations WHERE surface = 'dews'").all()).toEqual([]);
    expect(await readDewsPublishedGenerationResult(db, nowSec)).toEqual({ status: "no-pointer" });
    sqlite.exec("DROP TRIGGER reject_candidate");
    await persist(nowSec, 42);
    expect(readDaily(sqlite)).toEqual([{ stablecoin_id: "usdt-tether", score: 42 }]);
  });

  it("surfaces a post-acceptance daily seal failure without invalidating the accepted publication", async () => {
    const { db, nowSec, sqlite } = openDewsDb();
    sqlite.exec(`CREATE TRIGGER reject_daily BEFORE INSERT ON stress_signal_history
      BEGIN SELECT RAISE(ABORT, 'daily history seal failed'); END;`);
    await expect(publish(db, nowSec, ["usdt-tether"], { score: 42 })).rejects.toThrow("daily history seal failed");
    const observed = await observeDewsPublication(sqlite, db, nowSec);
    expect(observed.pointer).toMatchObject({ status: "ok", computedAt: nowSec });
    expect(observed.servedScores).toEqual({ "usdt-tether": 42 });
    expect(observed.ledger).toMatchObject([{ generationId: `dews:${nowSec}`, state: "published" }]);
    expect(observed.freshnessAt).toBe(nowSec);
    expect(readDaily(sqlite)).toEqual([]);
  });

  it("skips the publication pointer and freshness sentinel when no DEWS rows were written", async () => {
    const { sqlite, db, nowSec } = openDewsDb();
    await publish(db, nowSec, [], { eligible: ["usdt-tether"] });
    expect(sqlite.prepare("SELECT key FROM cache WHERE key IN ('dews:published-generation', 'freshness:dews')").all()).toEqual([]);
  });
});
