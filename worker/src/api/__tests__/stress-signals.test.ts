import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { afterEach, describe, it, expect, vi } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { registerStablecoinParameterContract } from "../../test-helpers/__shared/endpoint-contracts";
import { handleStressSignals } from "../stress-signals";
import { StressSignalsAllResponseSchema, StressSignalDetailResponseSchema } from "@shared/types/stress";
import { ACTIVE_IDS, ACTIVE_META_BY_ID, PRE_LAUNCH_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { API_FRESHNESS_MAX_AGE_SEC, STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { persistDewsResults } from "../../lib/dews/persistence";
import { computeDEWS } from "../../lib/dews";
import { makeDewsInput } from "../../lib/__tests__/dews.test-support";

afterEach(() => vi.restoreAllMocks());
const nowSec = Math.floor(Date.now() / 1000);
const completedDewsAt = nowSec - 60;
const dewsScoreableActiveIds = [...ACTIVE_IDS].filter((stablecoinId) => ACTIVE_META_BY_ID.get(stablecoinId)?.flags.navToken !== true);
const preLaunchStablecoinId = PRE_LAUNCH_STABLECOINS[0]?.id;
if (!preLaunchStablecoinId) {
  throw new Error("stress-signals tests require at least one pre-launch stablecoin");
}

const signalsJson = JSON.stringify({ supply: { value: 10, available: true }, price: { value: 5, available: true } });

const getStressSignals = (db: D1Database) => handleStressSignals(db, new URL("https://x/api/stress-signals"));
const getUsdtSignal = (db: D1Database) => handleStressSignals(db, new URL("https://x/api/stress-signals?stablecoin=usdt-tether&days=7"));
const read = <T>(res: Response) => readJsonResponse<T>(res, 200);

type Row = Record<string, unknown>;
/** Aggregate current row (`stress_signals` / `stress_signals_latest`). */
const aggRow = (stablecoin_id: string, score: number, band: string, computed_at = nowSec, signals_json = signalsJson): Row =>
  ({ stablecoin_id, score, band, signals_json, computed_at });
/** Single-coin current row. */
const coinRow = (score: number, band: string, computed_at = nowSec, signals_json = signalsJson): Row => ({ score, band, signals_json, computed_at });
/** Single-coin history row. */
const historyRow = (snapshot_date: number, score: number, signals_json = signalsJson): Row => ({ snapshot_date, score, band: "WATCH", signals_json });

const AGGREGATE_STRESS_SIGNALS_CUTOFF_SQL = `
  SELECT /* pharos:stress-signals:legacy-latest-all */
    s.stablecoin_id, s.score, s.band, s.signals_json, s.computed_at
  FROM stress_signals s
  INNER JOIN (
    SELECT stablecoin_id, MAX(computed_at) AS max_at
    FROM stress_signals
    WHERE computed_at <= ?
    GROUP BY stablecoin_id
  ) latest ON s.stablecoin_id = latest.stablecoin_id AND s.computed_at = latest.max_at
`;

const LATEST_AGGREGATE_STRESS_SIGNALS_CUTOFF_SQL = `
  SELECT /* pharos:stress-signals:latest-all */
    stablecoin_id, score, band, signals_json, computed_at
  FROM stress_signals_latest
  WHERE computed_at <= ?
`;

const LATEST_STRESS_SIGNAL_CUTOFF_SQL = `
  SELECT /* pharos:stress-signals:latest-one */
    score, band, signals_json, computed_at
  FROM stress_signals_latest
  WHERE stablecoin_id = ? AND computed_at <= ?
  ORDER BY computed_at DESC LIMIT 1
`;

const LEGACY_STRESS_SIGNAL_CUTOFF_SQL = `
  SELECT /* pharos:stress-signals:legacy-latest-one */
    score, band, signals_json, computed_at
  FROM stress_signals
  WHERE stablecoin_id = ? AND computed_at <= ?
  ORDER BY computed_at DESC LIMIT 1
`;

const STRESS_SIGNAL_HISTORY_SQL = `
  SELECT /* pharos:stress-signals:history-one */
    snapshot_date, score, band, signals_json
  FROM stress_signal_history
  WHERE stablecoin_id = ? AND snapshot_date >= ?
  ORDER BY snapshot_date ASC
`;

const PUBLICATION_POINTER_SQL = `
  SELECT value, updated_at FROM cache WHERE key = ?
`;

function publicationPointerMatch(updatedAt: number, publishStatus: "published" | "draft") {
  const row = { key: "dews:published-generation", value: JSON.stringify({ updatedAt, source: "compute-dews", publishStatus }), updated_at: updatedAt };
  return { match: PUBLICATION_POINTER_SQL, matchBinds: ["dews:published-generation"], rows: [row], first: row };
}
const unreadablePointerMatch = () =>
  ({ match: PUBLICATION_POINTER_SQL, matchBinds: ["dews:published-generation"], rows: [], throwError: new Error("D1 read failed") });

function makeStrictLatestAggregateDb(rows: Row[], legacyRows: Row[] = [], completedAt = nowSec) {
  return mockD1([
    publicationPointerMatch(completedAt, "published"),
    { match: LATEST_AGGREGATE_STRESS_SIGNALS_CUTOFF_SQL, matchBinds: [completedAt], rows },
    { match: AGGREGATE_STRESS_SIGNALS_CUTOFF_SQL, matchBinds: [completedAt], rows: legacyRows },
  ], { strict: true });
}
/** Latest materialization empty: every aggregate row comes from the legacy table. */
const makeStrictAggregateDb = (rows: Row[], completedAt = nowSec) => makeStrictLatestAggregateDb([], rows, completedAt);

function makeStrictSingleCoinDb(current: Row | null, historyRows: Row[] = [], completedAt = nowSec) {
  return mockD1([
    publicationPointerMatch(completedAt, "published"),
    { match: LATEST_STRESS_SIGNAL_CUTOFF_SQL, matchBinds: ["usdt-tether", completedAt], rows: [], first: null },
    { match: LEGACY_STRESS_SIGNAL_CUTOFF_SQL, matchBinds: ["usdt-tether", completedAt], rows: current ? [current] : [], first: current },
    { match: STRESS_SIGNAL_HISTORY_SQL, rows: historyRows },
  ], { strict: true });
}

function makeStrictMaterializedSingleCoinDb(current: Row, historyRows: Row[] = [], completedAt = nowSec) {
  return mockD1([
    publicationPointerMatch(completedAt, "published"),
    { match: LATEST_STRESS_SIGNAL_CUTOFF_SQL, matchBinds: ["usdt-tether", completedAt], rows: [current], first: current },
    { match: STRESS_SIGNAL_HISTORY_SQL, rows: historyRows },
  ], { strict: true });
}

describe("handleStressSignals contract tests", () => {
  it("aggregate mode returns shape matching StressSignalsAllResponseSchema", async () => {
    const db = makeStrictLatestAggregateDb([aggRow("usdt-tether", 12, "CALM")]);
    const json = await read(await handleStressSignals(db, new URL("https://x/api/stress-signals")));

    const parsed = StressSignalsAllResponseSchema.safeParse(json);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("StressSignalsAllResponseSchema parse failed");
    const body = parsed.data;
    for (const key of [
      "signals", "updatedAt", "eligibleCount", "computedCount", "missingCount", "coverageRatio", "coverageStatus", "coverageReasons", "methodology",
    ]) expect(body).toHaveProperty(key);
    expect(body.computedCount).toBe(1);
    expect(body.coverageStatus).toBe("degraded");
    expect(body.coverageReasons).toContain("partial-coverage");
    for (const invalid of [
      { ...body, coverageStatus: "fresh" },
      { ...body, coverageReasons: ["unknown-reason"] },
      { ...body, signals: { ...body.signals, "usdt-tether": { ...body.signals["usdt-tether"], ageClassification: "degraded" } } },
    ]) {
      expect(StressSignalsAllResponseSchema.safeParse(invalid).success).toBe(false);
    }
    expect(body.eligibleCount ?? 0).toBeGreaterThanOrEqual(body.computedCount ?? 0);
    expect(body.signals["usdt-tether"]).toHaveProperty("methodologyVersion");
    expect(body.signals["usdt-tether"]).toHaveProperty("ageClassification");
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("aggregate mode falls back to legacy stress_signals when latest materialization is unavailable", async () => {
    const db = makeStrictAggregateDb([aggRow("usdt-tether", 12, "CALM")]);
    const body = await read<{ computedCount: number; signals: Record<string, unknown> }>(await getStressSignals(db));
    expect(body.computedCount).toBe(1);
    expect(body.signals).toHaveProperty("usdt-tether");
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("aggregate mode merges partial latest materialization over legacy rows", async () => {
    const db = makeStrictLatestAggregateDb(
      [aggRow("usdt-tether", 15, "CALM")],
      [aggRow("usdt-tether", 12, "CALM", nowSec - 60), aggRow("usdc-circle", 33, "WATCH")],
    );
    const body = await read<{ computedCount: number; signals: Record<string, { score: number }> }>(await getStressSignals(db));
    expect(body.computedCount).toBe(2);
    expect(body.signals["usdt-tether"]?.score).toBe(15);
    expect(body.signals["usdc-circle"]?.score).toBe(33);
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("aggregate mode ignores newer rows that have not advanced the published DEWS generation", async () => {
    const db = makeStrictLatestAggregateDb([], [aggRow("usdt-tether", 12, "CALM", completedDewsAt)], completedDewsAt);
    const body = await read<{ computedCount: number; signals: Record<string, { score: number; computedAt: number }> }>(await getStressSignals(db));
    expect(body.computedCount).toBe(1);
    expect(body.signals["usdt-tether"]).toMatchObject({ score: 12, computedAt: completedDewsAt });
    const history = db.getHistory();
    for (const table of ["FROM stress_signals_latest", "FROM stress_signals"]) {
      expect(history.some((entry) => entry.sql.includes(table) && entry.sql.includes("computed_at <= ?") && entry.binds[0] === completedDewsAt)).toBe(true);
    }
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("never exposes rejected daily candidates before recovery or after a healthy acceptance", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    const scored = computeDEWS(makeDewsInput())!;
    const persist = (clock: number, score: number, degradedSources: string[] = [], ids = ["usdt-tether"]) =>
      persistDewsResults({
        db, results: ids.map((stablecoinId) => ({ ...scored, stablecoinId, score })),
        eligibleIds: new Set(["usdt-tether", "usdc-circle"]), degradedSources, nowSec: clock,
      });
    const readDetail = async () => {
      const response = await handleStressSignals(db, new URL("https://x/api/stress-signals?stablecoin=usdt-tether"));
      return StressSignalDetailResponseSchema.parse(await readJsonResponse(response, 200));
    };
    try {
      await persist(nowSec - 180, 70, ["yield-rankings-freshness"]);
      expect(await readDetail()).toMatchObject({
        current: null, currentStatus: "unavailable", history: [],
        currentReasons: expect.arrayContaining(["single-coin-current-row-missing"]),
      });
      const unavailableResponse = await getStressSignals(db);
      expect(StressSignalsAllResponseSchema.parse(await readJsonResponse(unavailableResponse, 200))).toMatchObject({
        signals: {}, computedCount: 0, coverageStatus: "unavailable",
        coverageReasons: expect.arrayContaining(["no-current-rows"]),
      });
      expect(unavailableResponse.headers.get("X-Data-Age")).toBeNull();
      expect(unavailableResponse.headers.get("Warning")).toContain("DEWS current rows unavailable");
      await persist(nowSec - 120, 25);
      const accepted = await readDetail();
      expect(accepted.current?.score).toBe(25);
      expect(accepted.history.map((row) => row.score)).toEqual([25]);
      const recoveredResponse = await getStressSignals(db);
      expect(StressSignalsAllResponseSchema.parse(await readJsonResponse(recoveredResponse, 200))).toMatchObject({
        computedCount: 1, signals: { "usdt-tether": { score: 25 } },
      });
      expect(recoveredResponse.headers.get("Warning")).toBeNull();
      await persist(nowSec - 60, 80, ["dex-liquidity-freshness"], ["usdt-tether", "usdc-circle"]);
      expect((await readDetail()).history).toEqual(accepted.history);
      sqlite.exec(`CREATE TRIGGER reject_candidate AFTER INSERT ON stress_signal_publication_rows
        BEGIN DELETE FROM stress_signal_publication_rows
          WHERE stablecoin_id = NEW.stablecoin_id AND computed_at = NEW.computed_at; END;`);
      await expect(persist(nowSec, 90, [], ["usdt-tether", "usdc-circle"]))
        .rejects.toThrow("DEWS publication incomplete");
      const afterFailure = await readDetail();
      expect(afterFailure.current?.score).toBe(25);
      expect(afterFailure.history).toEqual(accepted.history);
    } finally {
      sqlite.close();
    }
  });

  it("single-coin mode returns shape matching StressSignalDetailResponseSchema", async () => {
    const db = makeStrictSingleCoinDb(coinRow(25, "WATCH"), [historyRow(nowSec - 86400, 20)]);
    const parsed = StressSignalDetailResponseSchema.safeParse(await read(await getUsdtSignal(db)));
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("StressSignalDetailResponseSchema parse failed");
    const body = parsed.data;
    for (const key of ["current", "history", "methodology"]) expect(body).toHaveProperty(key);
    expect(body.currentStatus).toBe("ok");
    expect(body.current).toHaveProperty("methodologyVersion");
    expect(body.current).toHaveProperty("ageClassification");
    expect(body.history[0]).toHaveProperty("methodologyVersion");
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("single-coin mode ignores materialized rows newer than the published DEWS generation", async () => {
    const db = makeStrictSingleCoinDb(coinRow(21, "CALM", completedDewsAt), [], completedDewsAt);
    const body = await read<{ current: { score: number; computedAt: number } | null; currentStatus: string }>(await getUsdtSignal(db));
    expect(body.current).toMatchObject({ score: 21, computedAt: completedDewsAt });
    expect(body.currentStatus).toBe("ok");
    expect(db.getHistory().some((entry) =>
      entry.sql.includes("FROM stress_signals_latest") && entry.sql.includes("computed_at <= ?") &&
      entry.binds[0] === "usdt-tether" && entry.binds[1] === completedDewsAt,
    )).toBe(true);
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("single-coin mode serves fresh materialized latest rows before legacy fallback", async () => {
    const db = makeStrictMaterializedSingleCoinDb(coinRow(27, "WATCH"));
    const body = await read<{ current: { score: number; computedAt: number } | null; currentStatus: string }>(await getUsdtSignal(db));
    expect(body.current?.score).toBe(27);
    expect(body.current?.computedAt).toBe(nowSec);
    expect(body.currentStatus).toBe("ok");
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  registerStablecoinParameterContract({
    name: "stress signals",
    path: "/api/stress-signals",
    invoke: handleStressSignals,
    cases: [
      { kind: "unknown", name: "rejects an invalid stablecoin ID with 404", stablecoin: "../etc/passwd" },
      { kind: "unknown", name: "rejects a pre-launch stablecoin ID with 404", stablecoin: preLaunchStablecoinId, query: "days=7" },
    ],
  });

  it("skips malformed rows instead of failing the whole response", async () => {
    const db = makeStrictAggregateDb([aggRow("usdt-tether", 12, "CALM"), aggRow("usdc-circle", 40, "WATCH", nowSec, "{invalid-json")]);
    const body = await read<{ signals: Record<string, unknown>; malformedRows: number }>(await getStressSignals(db));
    expect(body.signals).toHaveProperty("usdt-tether");
    expect(body.signals).not.toHaveProperty("usdc-circle");
    expect(body.malformedRows).toBe(1);
    expect(body).toMatchObject({
      computedCount: 1, missingCount: dewsScoreableActiveIds.length - 2, coverageStatus: "degraded", coverageReasons: ["partial-coverage"],
      coverageRatio: Number((1 / dewsScoreableActiveIds.length).toFixed(4)),
    });
  });

  it("filters out untracked IDs from aggregate responses", async () => {
    const db = makeStrictAggregateDb([aggRow("usdt-tether", 12, "CALM"), aggRow("999999999", 65, "ALERT")]);
    const body = await read<{ signals: Record<string, unknown> }>(await getStressSignals(db));
    expect(body.signals).toHaveProperty("usdt-tether");
    expect(body.signals).not.toHaveProperty("999999999");
  });

  it("excludes quarantined and delisted retained rows from bulk coverage", async () => {
    const db = makeStrictAggregateDb([
      aggRow("usdt-tether", 12, "CALM"), aggRow("jusd-jusd-stable-token", 25, "WATCH"), aggRow("bfusd-binance", 65, "ALERT"),
    ]);
    const body = await read<{ signals: Record<string, unknown>; eligibleCount: number; computedCount: number }>(await getStressSignals(db));
    expect(body.signals).toHaveProperty("usdt-tether");
    expect(body.signals).not.toHaveProperty("jusd-jusd-stable-token");
    expect(body.signals).not.toHaveProperty("bfusd-binance");
    expect(body.eligibleCount).toBe(dewsScoreableActiveIds.length);
    expect(body.computedCount).toBe(1);
  });

  it("marks aggregate coverage ok when every DEWS-scoreable active stablecoin has a current row", async () => {
    expect(dewsScoreableActiveIds.length).toBeGreaterThan(0);
    expect(dewsScoreableActiveIds.length).toBeLessThan(ACTIVE_IDS.size);
    const db = makeStrictLatestAggregateDb(dewsScoreableActiveIds.map((stablecoinId) => aggRow(stablecoinId, 12, "CALM")));
    const body = await read<Record<string, unknown>>(await getStressSignals(db));
    expect(body.eligibleCount).toBe(dewsScoreableActiveIds.length);
    expect(body.computedCount).toBe(dewsScoreableActiveIds.length);
    expect(body.missingCount).toBe(0);
    expect(body.coverageRatio).toBe(1);
    expect(body.coverageStatus).toBe("ok");
    expect(body.coverageReasons).toEqual([]);
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("includes amplifiers (psi + contagion) on aggregate entries, unwrapping the wrapped payload", async () => {
    const wrappedSignals = { supply: { value: 10, available: true }, pool: { value: 20, available: true } };
    const wrappedJson = JSON.stringify({ signals: wrappedSignals, amplifiers: { psi: 1.08, contagion: 1.15 } });
    const db = makeStrictAggregateDb([aggRow("usdt-tether", 42, "ALERT", nowSec, wrappedJson)]);
    const body = await read<{ signals: Record<string, { signals: Record<string, unknown>; amplifiers: { psi: number; contagion: number } }> }>(
      await getStressSignals(db),
    );
    const entry = body.signals["usdt-tether"];
    expect(entry.amplifiers).toEqual({ psi: 1.08, contagion: 1.15 });
    expect(entry.signals).toEqual({ supply: { value: 10, available: true }, pool: { value: 20, available: true } });
  });

  it("defaults amplifiers to {psi:1,contagion:1} for legacy flat-shape rows", async () => {
    const legacyJson = JSON.stringify({ supply: { value: 10, available: true } });
    const db = makeStrictAggregateDb([aggRow("usdt-tether", 12, "CALM", nowSec, legacyJson)]);
    const body = await read<{ signals: Record<string, { amplifiers: { psi: number; contagion: number } }> }>(await getStressSignals(db));
    expect(body.signals["usdt-tether"].amplifiers).toEqual({ psi: 1, contagion: 1 });
  });

  it("includes amplifiers on the single-coin endpoint, unwrapping both current and history rows", async () => {
    const wrappedJson = JSON.stringify({ signals: { supply: { value: 5, available: true } }, amplifiers: { psi: 1.05, contagion: 1.2 } });
    const legacyJson = JSON.stringify({ supply: { value: 5, available: true } });
    const db = makeStrictSingleCoinDb(coinRow(25, "WATCH", nowSec, wrappedJson), [
      historyRow(nowSec - 86400, 20, legacyJson), historyRow(nowSec - 172800, 22, wrappedJson),
    ]);
    type Entry = { amplifiers: { psi: number; contagion: number }; signals: Record<string, unknown> };
    const body = await read<{ current: Entry | null; history: Entry[] }>(await getUsdtSignal(db));
    expect(body.current?.amplifiers).toEqual({ psi: 1.05, contagion: 1.2 });
    expect(body.current?.signals).toEqual({ supply: { value: 5, available: true } });
    // history[0] legacy flat row defaults to {1,1}
    expect(body.history[0].amplifiers).toEqual({ psi: 1, contagion: 1 });
    expect(body.history[1].amplifiers).toEqual({ psi: 1.05, contagion: 1.2 });
  });

  it("uses the newest aggregate row for freshness headers while exposing oldest row diagnostics", async () => {
    const requestNowSec = Math.floor(Date.now() / 1000);
    const freshComputedAt = requestNowSec - 60;
    const staleComputedAt = requestNowSec - 15_000;
    const db = makeStrictAggregateDb([aggRow("usdt-tether", 12, "CALM", freshComputedAt), aggRow("usdc-circle", 40, "WATCH", staleComputedAt)]);
    const res = await getStressSignals(db);
    const body = await read<{ updatedAt: number; oldestComputedAt?: number; signals: Record<string, { ageClassification?: string }> }>(res);
    expect(body.updatedAt).toBe(freshComputedAt);
    expect(body.oldestComputedAt).toBe(staleComputedAt);
    expect(Number(res.headers.get("X-Data-Age"))).toBeLessThan(120);
    expect(res.headers.get("Warning")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("public, s-maxage=300, max-age=60");
    expect(body.signals["usdt-tether"].ageClassification).toBe("fresh");
    expect(body.signals["usdc-circle"].ageClassification).toBe("retainedLastValid");
    expect(body.signals["usdc-circle"]).toMatchObject({
      newestReturnedComputedAt: freshComputedAt, assessedAt: expect.any(Number),
      freshBudgetSec: API_FRESHNESS_MAX_AGE_SEC.stressSignals, degradedBudgetSec: STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC,
    });
  });

  it("does not warn on DEWS aggregate data that is inside the 30-minute cadence runway", async () => {
    const db = makeStrictAggregateDb([aggRow("usdt-tether", 12, "CALM", Math.floor(Date.now() / 1000) - 7_400)]);
    const res = await getStressSignals(db);
    const body = await read<{ signals: Record<string, { ageClassification?: string }> }>(res);
    expect(Number(res.headers.get("X-Data-Age"))).toBeGreaterThanOrEqual(7_400);
    // The header verdict uses the same endpoint budget as the body's `lagging` class.
    expect(res.headers.get("Warning")).toMatch(/^110 - /);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Data-Freshness")).toBe("degraded");
    expect(res.headers.get("X-Data-Freshness-Budget")).toBe(String(API_FRESHNESS_MAX_AGE_SEC.stressSignals));
    expect(body.signals["usdt-tether"].ageClassification).toBe("lagging");
  });

  it("marks an empty aggregate as unavailable without synthesizing a fresh data-age header", async () => {
    const res = await getStressSignals(makeStrictAggregateDb([]));
    const body = await read<{ computedCount: number; coverageStatus: string; coverageReasons: string[]; updatedAt: number }>(res);
    expect(body.updatedAt).toBe(0);
    expect(body.computedCount).toBe(0);
    expect(body.coverageStatus).toBe("unavailable");
    expect(body.coverageReasons).toContain("no-current-rows");
    expect(body.coverageReasons).toContain("computed-count-zero");
    expect(res.headers.get("X-Data-Age")).toBeNull();
    expect(res.headers.get("Warning")).toContain("DEWS current rows unavailable");
  });

  it("marks the aggregate unavailable when the publication pointer is invalid", async () => {
    const db = mockD1([publicationPointerMatch(completedDewsAt, "draft")], { strict: true });
    const res = await getStressSignals(db);
    const body = await read<{ updatedAt: number; computedCount: number; coverageStatus: string; coverageReasons: string[] }>(res);
    expect(body.updatedAt).toBe(0);
    expect(body.computedCount).toBe(0);
    expect(body.coverageStatus).toBe("unavailable");
    expect(body.coverageReasons).toEqual(["publication-pointer-unavailable", "computed-count-zero"]);
    expect(res.headers.get("Warning")).toContain("DEWS current rows unavailable");
    expect(db.getHistory()).toHaveLength(1);
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("names an unreadable publication pointer instead of reporting no current rows", async () => {
    const db = mockD1([unreadablePointerMatch()], { strict: true });
    const body = await read<{ coverageStatus: string; coverageReasons: string[] }>(await getStressSignals(db));
    expect(body.coverageStatus).toBe("unavailable");
    expect(body.coverageReasons[0]).toBe("publication-pointer-unavailable");
    expect(body.coverageReasons).not.toContain("no-current-rows");
    expect(db.getHistory()).toHaveLength(1);
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("names an unreadable publication pointer in single-coin mode", async () => {
    const db = mockD1([unreadablePointerMatch(), { match: STRESS_SIGNAL_HISTORY_SQL, rows: [] }], { strict: true });
    const body = await read<{ currentStatus: string; currentReasons: string[] }>(await getUsdtSignal(db));
    expect(body.currentStatus).toBe("unavailable");
    expect(body.currentReasons[0]).toBe("publication-pointer-unavailable");
    expect(body.currentReasons).not.toContain("single-coin-current-row-missing");
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("marks all-malformed aggregate rows unavailable without reporting X-Data-Age: 0", async () => {
    const db = makeStrictAggregateDb([
      aggRow("usdt-tether", 12, "CALM", nowSec, "{invalid-json"), aggRow("usdc-circle", 40, "WATCH", nowSec, "{also-invalid-json"),
    ]);
    const res = await getStressSignals(db);
    const body = await read<{ signals: Record<string, unknown>; computedCount: number; malformedRows: number; coverageStatus: string; coverageReasons: string[] }>(res);
    expect(body.signals).toEqual({});
    expect(body.computedCount).toBe(0);
    expect(body.malformedRows).toBe(2);
    expect(body.coverageStatus).toBe("unavailable");
    expect(body.coverageReasons).toContain("all-current-rows-malformed");
    expect(body.coverageReasons).toContain("computed-count-zero");
    expect(res.headers.get("X-Data-Age")).toBeNull();
    expect(res.headers.get("X-Data-Age")).not.toBe("0");
  });

  it("marks a readable single coin with no current row unavailable without synthetic freshness", async () => {
    const db = makeStrictSingleCoinDb(null);
    const res = await getUsdtSignal(db);
    const body = await read<{ current: unknown; currentStatus: string; currentReasons: string[]; malformedRows: number }>(res);
    expect(body.current).toBeNull();
    expect(body.currentStatus).toBe("unavailable");
    expect(body.currentReasons).toContain("single-coin-current-row-missing");
    expect(body.currentReasons).toContain("computed-count-zero");
    expect(body.malformedRows).toBe(0);
    expect(res.headers.get("X-Data-Age")).toBeNull();
    expect(res.headers.get("Warning")).toContain("DEWS current row unavailable");
    expect(() => db.assertAllMatchesUsed()).not.toThrow();
  });

  it("classifies stale single-coin current rows by wall-clock age", async () => {
    const res = await getUsdtSignal(makeStrictSingleCoinDb(coinRow(25, "WATCH", Math.floor(Date.now() / 1000) - 20_000)));
    const body = await read<{ current: { ageClassification?: string } | null }>(res);
    expect(body.current?.ageClassification).toBe("stale");
    expect(res.headers.get("Warning")).toContain("Response is stale");
  });

  it("reports malformed single-coin current and history rows", async () => {
    const db = makeStrictSingleCoinDb(coinRow(25, "WATCH", nowSec, "{bad-json"), [historyRow(nowSec - 86400, 20, "{bad-history-json")]);
    const body = await read<{ current: unknown; currentReasons: string[]; history: unknown[]; malformedRows: number }>(await getUsdtSignal(db));
    expect(body.current).toBeNull();
    expect(body.currentReasons).toContain("current-row-malformed");
    expect(body.currentReasons).toContain("computed-count-zero");
    expect(body.history).toEqual([]);
    expect(body.malformedRows).toBe(2);
  });

  it("uses newest valid history for methodology when current is missing", async () => {
    const db = makeStrictSingleCoinDb(null, [historyRow(nowSec - 86400, 20), historyRow(nowSec - 100, 25)]);
    const res = await getUsdtSignal(db);
    expect(await read(res)).toMatchObject({ current: null, currentStatus: "unavailable", methodology: { asOf: nowSec - 100 } });
    expect(res.headers.get("X-Data-Age")).toBeNull();
  });

  it.each([[3600, "fresh"], [3601, "lagging"], [14400, "lagging"], [14401, "stale"]])(
    "classifies a current row aged %i seconds as %s",
    async (age, expected) => {
      vi.spyOn(Date, "now").mockReturnValue(nowSec * 1000);
      const db = makeStrictSingleCoinDb(coinRow(25, "WATCH", nowSec - Number(age)));
      const body = StressSignalDetailResponseSchema.parse(await read(await getUsdtSignal(db)));
      expect(body.current).toMatchObject({
        ageClassification: expected, assessedAt: nowSec, freshBudgetSec: API_FRESHNESS_MAX_AGE_SEC.stressSignals,
        degradedBudgetSec: STRESS_SIGNALS_DEGRADED_MAX_AGE_SEC, newestReturnedComputedAt: null,
      });
      const current = body.current!;
      const elapsed = current.assessedAt! - current.computedAt;
      expect(elapsed <= current.freshBudgetSec! ? "fresh" : elapsed <= current.degradedBudgetSec! ? "lagging" : "stale")
        .toBe(current.ageClassification);
    },
  );

  it("marks aggregate rows unavailable when none are readable", async () => {
    const db = makeStrictAggregateDb([aggRow(preLaunchStablecoinId, 12, "CALM")]);
    const body = await read<{ signals: Record<string, unknown>; coverageStatus: string; coverageReasons: string[] }>(await getStressSignals(db));
    expect(body.signals).toEqual({});
    expect(body.coverageStatus).toBe("unavailable");
    expect(body.coverageReasons).toContain("no-readable-current-rows");
    expect(body.coverageReasons).toContain("computed-count-zero");
  });
});
