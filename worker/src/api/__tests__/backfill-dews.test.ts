import { buildDewsStablecoinIdsDigest } from "../../lib/dews-publication-pointer";
import { queryRows, queryBinds } from "./p4-route-response.test-support";
import { summarizeDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchMarker, mockD1 } from "@shared/test-utils/mock-d1";
import { readJsonResponse, makeApiRequest, makeApiUrl, stubCryptoForAuth } from "../../test-helpers/__shared/auth";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { acquireCronLease } from "../../lib/cron-lease-primitives";
import { handleStressSignals } from "../stress-signals";
import type { D1Database } from "@shared/types/cloudflare-runtime";

vi.mock("@shared/lib/peg-rates", () => ({
  derivePegRates: vi.fn(() => ({ rates: { peggedUSD: 1 }, sources: { peggedUSD: "native-usd" }, counts: { peggedUSD: 1 } })),
}));

vi.mock("../../lib/dews", () => ({ computeHistoricalDEWS: vi.fn(() => ({ score: 67, band: "WARNING", signals: {} })) }));

vi.mock("../../lib/db-cache", () => ({
  getCache: vi.fn(async (db: D1Database, key: string) => {
    const row = await db.prepare("SELECT value, updated_at FROM cache WHERE key = ?").bind(key).first<{ value: string; updated_at: number }>();
    return row ? { value: row.value, updatedAt: row.updated_at } : null;
  }),
}));

vi.mock("../../lib/stablecoins-cache", () => ({
  loadStablecoinsCache: vi.fn(async () => ({
    kind: "ok",
    updatedAt: Math.floor(Date.now() / 1000),
    payload: {
      peggedAssets: [["usdt-tether", "USDT", "tether", 100_000_000], ["not-psi-eligible", "NOPE", "excluded-fixture", 1_000_000]].map(([id, symbol, geckoId, ethereum]) => ({
        id, name: symbol, symbol, geckoId, pegType: "peggedUSD", pegMechanism: "fiat", price: 1, priceSource: "cache", priceConfidence: "high",
        circulating: { ethereum }, circulatingPrevDay: { ethereum }, circulatingPrevWeek: { ethereum }, circulatingPrevMonth: { ethereum },
        chainCirculating: {}, chains: ["ethereum"],
      })),
      fxFallbackRates: {},
    },
  })),
}));

vi.mock("../../lib/dews/source-state", async () => {
  // Vitest hoists this factory before static imports; load its fixture inside the factory.
  const { emptyDewsDependencyDiagnostics, makeDewsSourceState } = await import("../../lib/dews/__tests__/source-state.test-support");
  const dependencyDiagnostics = emptyDewsDependencyDiagnostics();
  return {
    loadDewsSourceState: vi.fn(async () => makeDewsSourceState({ sourceCoverage: { dexPrices: 1, dexLiquidity: 1 }, dependencyDiagnostics })),
  };
});

vi.mock("../../lib/dews/scoring", () => ({
  buildDewsScoringResult: vi.fn(() => ({
    results: [
      { stablecoinId: "usdt-tether", score: 67, band: "WARNING", signals: {} },
      { stablecoinId: "usdc-circle", score: 18, band: "WATCH", signals: {} },
    ],
    liqHistCoverageCount: 0,
    insufficientDataCount: 1,
  })),
}));

vi.mock("../../lib/dews/service", () => ({
  computeAndStoreDEWS: vi.fn(async () => ({
    itemCount: 2,
    status: "degraded",
    metadata: JSON.stringify({ rowsWritten: 2, rowsDropped: 3, sourceCoverage: { dexPrices: 1 }, sourceFailures: [], validationFailures: 0 }),
  })),
}));

import { computeHistoricalDEWS } from "../../lib/dews";
import type { DEWSResult } from "../../lib/dews";
import { buildDewsScoringResult } from "../../lib/dews/scoring";
import { computeAndStoreDEWS } from "../../lib/dews/service";
import { loadDewsSourceState } from "../../lib/dews/source-state";
import { handleBackfillDEWS } from "../backfill-dews";

stubCryptoForAuth();

function backfill(db: D1Database, request?: Request) {
  return handleBackfillDEWS({ db, url: makeApiUrl(request?.url ?? "/api/backfill-dews"), trustedAdmin: true,...(request && { request }) });
}

const repair = (db: D1Database, query: string, method = "POST") =>
  backfill(db, makeApiRequest(`/api/backfill-dews?repair=${query}`, { adminKey: "secret", method }));
const DAY = 86_400;
const EVENT_DAY = 20_000 * DAY;
const usdEvent = (stablecoin_id: string, started_at: number, bps = -150) =>
  ({ stablecoin_id, peg_type: "peggedUSD", started_at, ended_at: started_at + 3600, peak_deviation_bps: bps });

function dexClock(asOfSec: number): string {
  const clock = { asOfSec, maxObservationAgeSec: 3600 };
  return JSON.stringify({ "24h": summarizeDexVolumeWindow([], "24h", clock).availability, "7d": summarizeDexVolumeWindow([], "7d", clock).availability });
}

const supplyProvenance = (supplyObservedAt: number) =>
  JSON.stringify({ supplySource: "defillama", supplyObservedAt, supplyChainGuard: null });

const sqliteFixtures = createLatestSchemaFixtureTracker();
const insertUsdtEvent = (sqlite: ReturnType<typeof sqliteFixtures.open>["sqlite"]) =>
  sqlite.prepare(`INSERT INTO depeg_events (stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peg_reference)
    VALUES ('usdt-tether', 'USDT', 'peggedUSD', 'below', -150, ?, ?, 0.985, 1)`).run(EVENT_DAY, EVENT_DAY + 3600);
afterEach(sqliteFixtures.closeAll);

describe("handleBackfillDEWS", () => {
  it("separates unavailable and partial history from measured false negatives", async () => {
    const day = EVENT_DAY;
    const ids = ["missing", "partial", "missed", "predicted"];
    const supplyRows = [
      { stablecoin_id: "partial", snapshot_date: day - 86_400, circulating_usd: 100_000_000 },
      ...["missed", "predicted"].flatMap((stablecoin_id) =>
        Array.from({ length: 15 }, (_, d) => ({ stablecoin_id, snapshot_date: day - d * 86_400, circulating_usd: 100_000_000 }))),
    ];
    const db = mockD1([
      queryRows("FROM depeg_events", ids.map((id) => usdEvent(id, day, 200))),
      queryRows("FROM supply_history", supplyRows.map((row) => ({
        ...row, circulating_native: row.circulating_usd, supply_provenance: supplyProvenance(row.snapshot_date),
      }))),
      queryRows("FROM dex_liquidity_history"),
    ]);
    const scorer = vi.mocked(computeHistoricalDEWS);
    scorer.mockClear();
    scorer.mockImplementation((input) => ({
      score: input.stablecoinId === "predicted" ? 67 : 12,
      band: input.stablecoinId === "predicted" ? "WARNING" : "CALM",
      signals: {},
    }) as DEWSResult);
    try {
      const response = await backfill(db);
      const body = await readJsonResponse<{ summary: object; events: Array<{ stablecoinId: string }> }>(response, 200);
      expect(body.summary).toMatchObject({ totalEvents: 4, evaluableEvents: 3, excludedEvents: 1, partialEvents: 1, truePositives: 1, tpRate: "33%" });
      for (const [id, predicted, evaluation] of [
        ["missing", null, { availability: "unavailable", evaluatedPreDepegDays: 0, reasons: ["current-supply-unavailable"] }],
        ["partial", false, { availability: "partial", evaluatedPreDepegDays: 1 }],
        ["missed", false, { availability: "available", evaluatedPreDepegDays: 7, reasons: [] }],
      ] as const) expect(body.events.find(({ stablecoinId }) => stablecoinId === id)).toMatchObject({ predicted, evaluation });
      expect(scorer).toHaveBeenCalledWith(expect.objectContaining({
        stablecoinId: "partial", circulatingPrevDayAvailable: false, circulatingPrevWeekAvailable: false,
      }));
    } finally {
      scorer.mockImplementation(() => ({ score: 67, band: "WARNING", signals: {} }) as DEWSResult);
    }
  });

  it("reports a nullable detection rate when no pre-event history can be evaluated", async () => {
    const db = mockD1([
      queryRows("FROM depeg_events", [usdEvent("missing", 1_710_000_000, 200)]),
      queryRows("FROM supply_history"),
      queryRows("FROM dex_liquidity_history"),
    ]);
    expect(await readJsonResponse(await backfill(db), 200)).toMatchObject({ summary: { evaluableEvents: 0, excludedEvents: 1, tpRate: null } });
  });

  it.each([
    ["usdt-tether", 1710000000, true, true, true], ["usdt-tether", 1710000000, true, true, false],
    ["gho-aave", 1794614400, false, false, true], ["gho-aave", 1794528000, false, false, true],
    ["gho-aave", 1795132800, true, false, true],
    ["eurc-circle", 1710158400, false, false, false], ["eurc-circle", 1710158400, true, true, true],
    ["eurc-circle", 1710158400, false, false, false, 0], ["eurc-circle", 1710158400, false, false, false, 43_201],
    ["eurc-circle", 1710158400, true, false, true, "usd-week"],
  ] as const)("reconstructs %s supply and liquidity history", async (id, startedAt, dayOk, weekOk, native, fixture?: number | "usd-week") => {
    vi.mocked(computeHistoricalDEWS).mockClear();
    const day = Math.floor(startedAt / 86400) * 86400;
    const unitsPerUsd = native ? 0.5 : 1;
    const fxOnly = id === "eurc-circle" && !native;
    const db = mockD1([
      queryRows("FROM depeg_events", [{ stablecoin_id: id, peg_type: id === "eurc-circle" ? "peggedEUR" : "peggedUSD",
          started_at: startedAt, ended_at: startedAt + 7200, peak_deviation_bps: -150 }]),
      queryRows("FROM supply_history", [[0, 100_000_000], [1, 99_500_000], [7, 98_000_000]].map(([days, circulating_usd]) => ({
        stablecoin_id: id, snapshot_date: day - days * 86400, circulating_usd: fxOnly && days > 0 ? 110_000_000 : circulating_usd,
        ...(native && (fixture !== "usd-week" || days !== 7)
          ? { circulating_native: circulating_usd / 2, supply_provenance: supplyProvenance(day - days * 86400) }
          : typeof fixture === "number" ? { supply_provenance: supplyProvenance(day - days * 86400 + fixture) } : {}),
      }))),
      queryRows("FROM dex_liquidity_history", [[0, 81, 2_200_000], [7, 77, 2_000_000]].map(([days, liquidity_score, total_tvl_usd]) => ({
        stablecoin_id: id, snapshot_date: day - days * 86400, liquidity_score, total_tvl_usd,
        coverage_confidence: 0.5, methodology_version: null,
        volume_availability_json: dexClock(day - days * 86400),
      }))),
    ]);

    expect((await backfill(db)).status).toBe(200);
    expect(computeHistoricalDEWS).toHaveBeenCalledWith(
      expect.objectContaining({
        stablecoinId: id,
        mcapUsd: 100_000_000,
        circulatingCurrent: startedAt === 1794528000 ? null : 100_000_000 * unitsPerUsd,
        circulatingPrevDay: dayOk ? 99_500_000 * unitsPerUsd : null,
        circulatingPrevWeek: weekOk ? 98_000_000 * unitsPerUsd : null,
        circulatingPrevDayAvailable: dayOk, circulatingPrevWeekAvailable: weekOk,
        liquidityScore: 81,
        liquidityScore7dAgo: 77,
        tvlCurrent: 2_200_000,
        tvl7dAgo: 2_000_000,
      }),
    );
    const reads = db.getHistory().filter(({ sql }) => /FROM (supply|dex_liquidity)_history/.test(sql));
    expect(reads.every(({ sql }) => sql.includes("snapshot_date BETWEEN ? AND ?"))).toBe(true);
    // Liquidity reads stop at the latest prediction cutoff (onset); supply keeps its day buckets.
    expect(Object.fromEntries(reads.map(({ sql, binds }) => [/FROM (\w+)_history/.exec(sql)![1], binds]))).toEqual({
      supply: [day - 14 * 86400, day + 2 * 86400], dex_liquidity: [day - 16.5 * 86400, startedAt],
    });
    expect(reads).toHaveLength(2);
  });

  it.each([0.5, 0.499, null])("replays the earliest weekly anchor with confidence %s and unchanged supply bounds", async (confidence) => {
    vi.mocked(computeHistoricalDEWS).mockClear();
    const day = EVENT_DAY, evaluation = day - 7 * DAY;
    const liquidity = (at: number, liquidity_score: number, total_tvl_usd: number, coverage_confidence: number | null, clocked = true) => ({
      stablecoin_id: "usdt-tether", snapshot_date: at, liquidity_score, total_tvl_usd, coverage_confidence, methodology_version: null,
      ...(clocked && { volume_availability_json: dexClock(at) }),
    });
    const db = mockD1([
      queryRows("FROM depeg_events", [usdEvent("usdt-tether", day + 3600)]),
      queryRows("FROM supply_history", [{ stablecoin_id: "usdt-tether", snapshot_date: evaluation, circulating_usd: 100_000_000 }]),
      queryRows("FROM dex_liquidity_history", [
        liquidity(day - 15 * DAY, 70, 100, confidence), liquidity(day - 14 * DAY, 99, 1000, 0.49, false), liquidity(evaluation, 80, 200, 0.5),
      ]),
    ]);
    await backfill(db);
    expect(computeHistoricalDEWS).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      liquidityScore: 80, tvlCurrent: 200,
      liquidityScore7dAgo: confidence === 0.5 ? 70 : null,
      tvl7dAgo: confidence === 0.5 ? 100 : null,
    }));
    const history = db.getHistory();
    expect(history.find((entry) => entry.sql.includes("FROM dex_liquidity_history"))?.binds).toEqual([day - 16.5 * 86400, day + 3600]);
    expect(history.find((entry) => entry.sql.includes("FROM supply_history"))?.binds).toEqual([day - 14 * 86400, day + 2 * 86400]);
  });

  it.each([
    ["6.95", "6.92", null],
    ["6.95", "6.94", 100],
    ["6.92", "6.92", 100],
    ["3.2", "3.1", 100],
  ] as const)("reconstructs TVL against the historical current anchor %s/%s without losing scores", async (current, historical, tvl7dAgo) => {
    const { sqlite, db } = sqliteFixtures.open();
    const evaluation = EVENT_DAY - 7 * DAY;
    vi.mocked(computeHistoricalDEWS).mockClear();
    insertUsdtEvent(sqlite);
    sqlite.prepare("INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd) VALUES ('usdt-tether', ?, 100000000)").run(evaluation);
    const insert = sqlite.prepare("INSERT INTO dex_liquidity_history (stablecoin_id, snapshot_date, total_tvl_usd, liquidity_score, coverage_class, coverage_confidence, methodology_version, volume_availability_json) VALUES ('usdt-tether', ?, ?, ?, 'primary', 0.9, ?, ?)");
    insert.run(evaluation, 200, 80, current, dexClock(evaluation));
    insert.run(evaluation - 7 * 86400, 100, 73, historical, dexClock(evaluation - 7 * 86400));
    insert.run(evaluation - 6 * 86400, 9999, 90, current, dexClock(evaluation + 1));
    const response = await backfill(db);
    expect(response.status).toBe(200);
    expect(computeHistoricalDEWS).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      liquidityScore: 80, liquidityScore7dAgo: 73, tvlCurrent: 200, tvl7dAgo,
    }));
  });

  it("rejects GET repair mutations without dry-run", async () => {
    const body = await readJsonResponse<{ error: string }>(await repair(mockD1(), "refresh-current", "GET"), 405);
    expect(body.error).toContain("dry-run=true");
  });

  it("uses the producer's eligible asset universe and peg-reference provenance in refresh previews", async () => {
    expect(await readJsonResponse(await repair(mockD1(), "refresh-current&dry-run=true", "GET"), 200)).toMatchObject({
      repair: "refresh-current", dryRun: true,
      preview: { targetCoinCount: 2, targetStablecoinIds: ["usdt-tether", "usdc-circle"], insufficientDataCount: 1 },
    });
    expect(buildDewsScoringResult).toHaveBeenCalledTimes(1);
    expect(buildDewsScoringResult).toHaveBeenCalledWith(
      expect.objectContaining({
        assetById: new Map([["usdt-tether", expect.objectContaining({ id: "usdt-tether" })]]),
        pegRates: { peggedUSD: 1 },
        pegRateSources: { peggedUSD: "native-usd" },
        pegRateContributorCounts: { peggedUSD: 1 },
      }),
    );
  });

  it("executes current DEWS refresh on POST repair, never beside the scheduled job", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    expect(await readJsonResponse(await repair(db, "refresh-current"), 200)).toMatchObject({
      repair: "refresh-current", dryRun: false,
      execution: { itemCount: 2, status: "degraded", metadata: { rowsWritten: 2, rowsDropped: 3 } },
    });
    expect(sqlite.prepare("SELECT COUNT(*) AS held FROM cron_leases").get()).toEqual({ held: 0 });
    await acquireCronLease(db, "compute-dews", "schedule", 60);
    expect((await repair(db, "refresh-current")).status).toBe(409);
    expect(computeAndStoreDEWS).toHaveBeenCalledTimes(1);
  });

  it.each(["", "%20"])("rejects a blank prune-history selector before reading history (%j)", async (value) => {
    const db = mockD1([]);
    expect((await repair(db, `prune-history&stablecoin=${value}&dry-run=true`, "GET")).status).toBe(400);
    expect(db.getHistory().some(({ sql }) => sql.includes("stress_signal_history"))).toBe(false);
  });

  const historyQuery = (verb: string, where: string, matchBinds: unknown[], result: object) => ({
    match: `${verb} FROM stress_signal_history${where && ` WHERE ${where}`}`, matchBinds, rows: [], ...result,
  });
  const COUNT = "SELECT COUNT(*) as cnt", MIN_DAY = "SELECT MIN(snapshot_date) as min_day", WINDOW = "snapshot_date >= ? AND snapshot_date <= ?";

  it("previews bounded prune-history candidates with an optional stablecoin filter", async () => {
    const binds = [1_773_100_800, 1_773_273_600, "usdt-tether"];
    const days = [1_773_100_800, 1_773_187_200];
    const db = mockD1([
      historyQuery(COUNT, `${WINDOW} AND stablecoin_id = ?`, binds, { first: { cnt: 2 } }),
      queryBinds("ORDER BY snapshot_date ASC, stablecoin_id ASC", binds, days.map((snapshot_date) => ({ stablecoin_id: "usdt-tether", snapshot_date }))),
      historyQuery(MIN_DAY, "stablecoin_id = ?", ["usdt-tether"], { first: { min_day: 1_772_928_000 } }),
      historyQuery(MIN_DAY, "stablecoin_id = ? AND snapshot_date > ?", ["usdt-tether", 1_773_273_600], { first: { min_day: 1_773_360_000 } }),
    ]);
    const response = await repair(db, "prune-history&dry-run=true&stablecoin=usdt-tether&startDay=2026-03-10&endDay=2026-03-12", "GET");
    expect(await readJsonResponse(response, 200)).toMatchObject({
      repair: "prune-history", dryRun: true, stablecoinId: "usdt-tether", totalMatchingRows: 2,
      candidateRowsSample: days.map((snapshotDate) => ({ stablecoinId: "usdt-tether", snapshotDate })),
    });
  });

  it("deletes only the requested DEWS history window on POST prune repair", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-15T12:00:00.000Z"));
    try {
      const binds = [1_773_014_400, 1_773_532_800];
      const db = mockD1([
        historyQuery(COUNT, WINDOW, binds, { first: { cnt: 4 } }),
        queryBinds("ORDER BY snapshot_date ASC, stablecoin_id ASC", binds, [
          { stablecoin_id: "usdt-tether", snapshot_date: 1_773_014_400 }, { stablecoin_id: "usdc-circle", snapshot_date: 1_773_100_800 },
        ]),
        historyQuery(MIN_DAY, "", [], { first: { min_day: 1_772_323_200 } }),
        historyQuery(MIN_DAY, "snapshot_date > ?", [1_773_532_800], { first: { min_day: null } }),
        { match: "DELETE FROM stress_signal_history WHERE rowid IN", matchBinds: [...binds, 1_000], rows: [{}, {}, {}, {}], runMeta: { changes: 4 } },
      ]);
      expect((await repair(mockD1([]), "prune-history&endDay=2026-03-16")).status).toBe(400);
      const body = await readJsonResponse(await repair(db, "prune-history"), 200);
      expect(body).toMatchObject({
        repair: "prune-history", dryRun: false, prunedRows: 4, usedDefaultWindow: true,
        oldestRemainingDay: 1_772_323_200, nextRetainedDayAfterWindow: null,
      });
      expect(body).not.toHaveProperty("incomplete");
      db.assertAllMatchesUsed();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("historical reconstruction evidence boundaries", () => {
  it("matches a mixed-basis benchmark onset against the stored row and quote clock", async () => {
    const { sqlite, db } = sqliteFixtures.open();
    const start = Date.parse("2026-11-14T12:00:00Z") / 1000;
    const insert = sqlite.prepare(`INSERT INTO depeg_events (stablecoin_id, symbol, peg_type, direction,
      peak_deviation_bps, started_at, ended_at, start_price, peg_reference, pending_reason, peer_basis_json)
      VALUES ('eurc-circle','EURC','peggedEUR','below',-727,?,?,1.067,1.1,'low-confidence+peer-relative',?)`);
    for (const [offset, priorQuote] of [[0, false], [3600, true]] as const) {
      const at = start + offset;
      const onset = { basis: "benchmark", observedAt: at, price: 1.067, pegReference: 1.1, bps: -300,
        referenceAdmission: { status: "admitted", reason: "closed-session-traded-median", kind: "median", source: "peer-median",
          cadence: "intraday", referenceObservedAtSec: at - 30, quoteObservedAtSec: at - Number(priorQuote),
          decisionAtSec: at, budgetSec: 86400, sessionOpenedAtSec: null, generation: null, policyVersion: 1 } };
      insert.run(at, at + 1200, JSON.stringify({ onset, latest: { basis: "peer-relative", observedAt: at + 900,
        price: 1.02, pegReference: 1.1, bps: -727 } }));
    }
    const response = await backfill(db);
    expect(await readJsonResponse(response, 200)).toMatchObject({
      summary: { totalEvents: 1, excludedTargets: { onsetUnavailable: 1 } },
      events: [{ stablecoinId: "eurc-circle", startedAt: start }],
    });
  });

  it("does not turn unread historical price evidence into maximum price stress", async () => {
    const actual = await vi.importActual<typeof import("../../lib/dews")>("../../lib/dews");
    vi.mocked(computeHistoricalDEWS).mockImplementation(actual.computeHistoricalDEWS);
    const { sqlite, db } = sqliteFixtures.open();
    try {
      insertUsdtEvent(sqlite);
      const insertSupply = sqlite.prepare(
        "INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, circulating_native, supply_provenance) VALUES ('usdt-tether', ?, 100000000, 100000000, ?)",
      );
      // A sustained 25% TVL drop: the current leg carries a score while the
      // seven-day score leg is an explicit null, so only the TVL leg is readable.
      const insertLiquidity = sqlite.prepare(
        `INSERT INTO dex_liquidity_history
           (stablecoin_id, snapshot_date, total_tvl_usd, liquidity_score, coverage_class, coverage_confidence, methodology_version, volume_availability_json)
         VALUES ('usdt-tether', ?, ?, ?, 'primary', 0.9, '6.98', ?)`,
      );
      for (let d = 0; d <= 14; d++) {
        const at = EVENT_DAY - d * DAY;
        if (d <= 7) insertSupply.run(at, supplyProvenance(at));
        insertLiquidity.run(at, d <= 7 ? 750_000 : 1_000_000, d <= 7 ? 80 : null, dexClock(at));
      }

      const body = await readJsonResponse<{
        summary: object;
        events: Array<{ preDepegScores: Array<{ daysBeforeDepeg: number; score: number; band: string }> }>;
      }>(await backfill(db), 200);
      const event = body.events[0]!;

      // Price evidence was not read from history (the response note names it
      // unavailable), so it must not contribute the live null-price maximum of 100.
      // The readable supply + liquidity evidence averages to 15 (CALM), not 38 (ALERT),
      // and the unanchored earliest day has no verdict at all.
      expect(event).toMatchObject({ predicted: false, leadTimeDays: null });
      expect(event.preDepegScores.every((score) => score.band === "CALM")).toBe(true);
      const preDepegDays = event.preDepegScores.filter((score) => score.daysBeforeDepeg > 0);
      expect(preDepegDays.map((score) => score.score)).toEqual(Array(6).fill(15));
      expect(preDepegDays.some((score) => score.daysBeforeDepeg === 7)).toBe(false);
      expect(body.summary).toMatchObject({ truePositives: 0, tpRate: "0%", avgLeadTimeDays: null });
    } finally {
      vi.mocked(computeHistoricalDEWS).mockImplementation(() => ({ score: 67, band: "WARNING", signals: {} } as DEWSResult));
    }
  });
});

describe("refresh preview malformed-input diagnostics", () => {
  it("keeps a per-asset malformed core input non-degrading, matching execution metadata", async () => {
    const actual = await vi.importActual<typeof import("../../lib/dews/source-state")>("../../lib/dews/source-state");
    vi.mocked(loadDewsSourceState).mockImplementationOnce(actual.loadDewsSourceState);
    const nowSec = Math.floor(Date.now() / 1000);
    const computedAt = nowSec - 900;
    // A published stress-signals generation with one fresh row whose JSON cannot
    // be decoded is the realistic input hydration quarantines with degradesRun: true.
    const db = mockD1([
      queryBinds("FROM cache WHERE key = ?", ["dews:published-generation"], [{
        key: "dews:published-generation",
        value: JSON.stringify({ updatedAt: computedAt, source: "compute-dews", publishStatus: "published", coverageVersion: 2, expectedRowCount: 1, stablecoinIdsDigest: buildDewsStablecoinIdsDigest(["usdt-tether"]) }),
        updated_at: computedAt,
      }]),
      matchMarker("dews:previous-stress-published-exact", [{ stablecoin_id: "usdt-tether", signals_json: "{bad-json", band: "CALM", computed_at: computedAt }]),
    ]);
    const body = await readJsonResponse<{ preview: { validationFailures: number; malformedPersistedInputs: object[] } }>(
      await repair(db, "refresh-current&dry-run=true", "GET"), 200,
    );

    // docs/dews.md#edge-cases and computeAndStoreDEWS normalize asset-scoped core
    // inputs to degradesRun: false; the asset is quarantined instead of holding the run.
    expect(body.preview.validationFailures).toBe(1);
    expect(body.preview.malformedPersistedInputs).toEqual([{
      source: "stress_signals", context: "stress_signals.signals_json", stablecoinId: "usdt-tether",
      updatedAt: computedAt, reason: "json-parse-failed", degradesRun: false,
    }]);
    db.assertAllMatchesUsed();
  });
});

describe("DEWS history repair", () => {
  it("prunes the requested history window and the public stress-signals read path stops returning it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 3, 9, 12, 0, 0));

    const { sqlite, db } = sqliteFixtures.open();
    const signalsJson = JSON.stringify({ supply: { value: 10, available: true }, price: { value: 5, available: true } });
    const insert = (table: string, clock: string, rows: Array<[number, number, string]>) => {
      const statement = sqlite.prepare(`INSERT INTO ${table} (stablecoin_id, ${clock}, score, band, signals_json) VALUES ('usdt-tether', ?, ?, ?, ?)`);
      for (const row of rows) statement.run(...row, signalsJson);
    };
    insert("stress_signals", "computed_at", [[1_775_700_000, 25, "WATCH"]]);
    insert("stress_signal_history", "snapshot_date", [[1_772_928_000, 11, "CALM"], [1_773_100_800, 44, "ALERT"], [1_773_187_200, 52, "ALERT"]]);
    const repaired = await repair(db, "prune-history&stablecoin=usdt-tether&startDay=2026-03-10&endDay=2026-03-12");
    expect(await readJsonResponse(repaired, 200)).toMatchObject({ prunedRows: 2 });
    const historyResponse = await handleStressSignals(db, new URL("https://x/api/stress-signals?stablecoin=usdt-tether&days=90"));
    const historyBody = await readJsonResponse<{ history: Array<{ date: number }> }>(historyResponse, 200);
    expect(historyBody.history.map((row) => row.date)).toEqual([1_772_928_000]);

    vi.useRealTimers();
  });
});
