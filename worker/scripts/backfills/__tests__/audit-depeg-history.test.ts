import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockD1, type MockD1Database } from "@shared/test-utils/mock-d1";
import { makeApiRequest, makeApiUrl, readJsonResponse, stubCryptoForAuth } from "../../../src/test-helpers/__shared/auth";
import { makeNoopD1 } from "../../../src/test-helpers/noop-d1";
import { mockFetchRetry } from "../../../src/test-helpers/cron";
import { D1_BATCH_SIZE } from "../../../src/lib/constants";
import { makeAuditEvent } from "../../../src/api/__tests__/depeg-replay.test-support";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { seedPsiPairedHistory, seedPsiSupply, seedPsiEvent, seedPsiDews, readPsiDay } from "../../../src/api/__tests__/psi-replay.test-support";
import { handleBackfillStabilityIndex } from "../backfill-stability-index";
import { buildRecomputeStabilityStatements } from "../audit-depeg-history/stability-recompute";
import { loadPsiEligibleDepegEvents } from "../../../src/lib/psi-replay-inputs";
import { projectDepegOpened, projectDepegResolved } from "../../../src/lib/tape-projectors/depeg";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => fixtures.closeAll());

const fetchWithRetryMock = vi.hoisted(() => vi.fn());
const DAY_SECONDS = 86_400;
const UPDATE_EVENT_SQL = "UPDATE depeg_events SET started_at = ?, start_price = ?, peg_reference = ?, peak_deviation_bps = ?, peak_price = ?, ended_at = ?, recovery_price = ?, close_reason = ?";

vi.mock("../../../src/lib/fetch-retry", () => mockFetchRetry({ fetchWithRetry: fetchWithRetryMock }));
const loadHistoricalPsiReferencesMock = vi.hoisted(() => vi.fn());
vi.mock("../../../src/lib/psi-replay-inputs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/lib/psi-replay-inputs")>();
  loadHistoricalPsiReferencesMock.mockImplementation(actual.loadHistoricalPsiReferences);
  return { ...actual, loadHistoricalPsiReferences: loadHistoricalPsiReferencesMock };
});

import { auditEvents, handleAuditDepegHistoryTrusted } from "../audit-depeg-history";
import { runCoinGeckoAuditBatch } from "../audit-depeg-history/coingecko-audit";

stubCryptoForAuth();

const auditInput = (events: Parameters<typeof auditEvents>[1]["events"], minSupply: number, dryRun: boolean) =>
  ({ events, minSupply, symbolFilter: null, offset: 0, limit: 10, dryRun, coingeckoApiKey: "cg-test-key" });
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const auditTrusted = (db: D1Database, req: Request, coingeckoApiKey?: string) =>
  handleAuditDepegHistoryTrusted({ db, url: makeApiUrl(req.url), request: req, ...(coingeckoApiKey === undefined ? {} : { coingeckoApiKey }) });
const auditReq = (query = "", method: "GET" | "POST" = "POST") =>
  makeApiRequest(`/api/audit-depeg-history${query}`, { adminKey: "secret", ...(method === "POST" ? { method } : {}) });
const hasSql = (db: MockD1Database, fragment: string, pred?: (e: ReturnType<MockD1Database["getHistory"]>[number]) => boolean) =>
  db.getHistory().some((e) => e.sql.includes(fragment) && (!pred || pred(e)));

function makeSyntheticSplitRows() {
  const first = {
    id: 1, stablecoin_id: "usdt-tether", symbol: "USDT", peg_type: "peggedUSD", direction: "below",
    peak_deviation_bps: -700, started_at: 1_800_000_000, ended_at: 1_800_003_600,
    start_price: 0.93, peak_price: 0.93, recovery_price: 0.9998, peg_reference: 1, source: "live",
  };
  return [first, { ...first, id: 2, peak_deviation_bps: -820, started_at: 1_800_004_500, ended_at: 1_800_007_200, start_price: 0.918, peak_price: 0.918, recovery_price: 0.9999 }];
}

function makeBackfillLiveHandoffRows() {
  const first = {
    id: 10, stablecoin_id: "susd-synthetix", symbol: "SUSD", peg_type: "peggedUSD", direction: "below",
    peak_deviation_bps: -4225, started_at: 1_762_297_275, ended_at: 1_772_825_545,
    start_price: 0.9827170934258186, peak_price: 0.5774668885049343, recovery_price: null, peg_reference: 1, source: "backfill",
  };
  return [first, { ...first, id: 11, peak_deviation_bps: -2628, started_at: 1_772_827_344, ended_at: null, start_price: 0.8099787891752984, peak_price: 0.736943, recovery_price: null, peg_reference: 0.9992249760570994, source: "live" }];
}

function makeContradictoryRecoveryRows() {
  return [
    { id: 21, stablecoin_id: "brz-brazilian-digital-token", symbol: "BRZ", peg_type: "peggedBRL", direction: "below", peak_deviation_bps: -190, started_at: 1_800_100_000, ended_at: 1_800_101_800, start_price: 0.17, peak_price: 0.166, recovery_price: 0.17, recovery_peg_reference: 0.2, peg_reference: 0.2, source: "live" },
    { id: 22, stablecoin_id: "usdt-tether", symbol: "USDT", peg_type: "peggedUSD", direction: "below", peak_deviation_bps: -250, started_at: 1_800_200_000, ended_at: 1_800_201_800, start_price: 0.98, peak_price: 0.975, recovery_price: 0.9998, peg_reference: 1, source: "live" },
  ];
}

const makeLiveBelowEvent = (id: number, over: Partial<ReturnType<typeof makeAuditEvent>> = {}) =>
  makeAuditEvent({ id, direction: "below", source: "live", peak_deviation_bps: -150, start_price: 0.985, peak_price: 0.985, ...over });

function mockSplitRepairDb(rows: Record<string, unknown>[], supplyRows: Record<string, unknown>[], stressRows: Record<string, unknown>[]): MockD1Database {
  return mockD1([
    { match: "WHERE e.ended_at IS NOT NULL ORDER BY e.started_at", rows },
    { match: "ORDER BY e.stablecoin_id, e.started_at", rows },
    { match: "FROM depeg_resolver_incident_event_links l", rows: [] },
    { match: "FROM depeg_events e LEFT JOIN depeg_event_provenance p", rows },
    { match: "FROM supply_history", rows: supplyRows },
    { match: "FROM stress_signal_history", rows: stressRows },
    { match: "FROM stability_index_samples", rows: [] },
    { match: "SELECT computed_at FROM stability_index", rows: [] },
    { match: UPDATE_EVENT_SQL, rows: [] },
    { match: "UPDATE tape_events", rows: [] },
    { match: "DELETE FROM depeg_events WHERE id = ?", rows: [] },
    { match: "DELETE FROM stability_index WHERE computed_at", rows: [] },
    { match: "INSERT INTO stability_index", rows: [] },
    { match: "INSERT OR REPLACE INTO cache", rows: [] },
  ]) as MockD1Database;
}

describe("handleAuditDepegHistory method safety", () => {
  it("rejects GET mutations when dry-run is not set", async () => {
    const body = (await readJsonResponse(await auditTrusted(mockD1([{ match: "depeg_events", rows: [] }]), auditReq("", "GET")), 405)) as { error: string };
    expect(body.error).toContain("dry-run=true");
  });

  it("rejects limit values above the bounded audit cap", async () => {
    const body = (await readJsonResponse(await auditTrusted(mockD1([]), auditReq("?dry-run=true&limit=26", "GET")), 400)) as { error: string };
    expect(body.error).toContain("limit");
  });

  it("rejects direct delete requests larger than the atomic batch cap", async () => {
    const deleteParam = Array.from({ length: D1_BATCH_SIZE + 1 }, (_v, i) => i + 1).join(",");
    const body = (await readJsonResponse(await auditTrusted(makeNoopD1(), auditReq(`?delete=${deleteParam}`)), 400)) as { error: string };
    expect(body.error).toContain(String(D1_BATCH_SIZE));
    expect(body.error).toContain(String(D1_BATCH_SIZE + 1));
  });

  it("rejects direct deletes whose stability recompute would exceed the atomic batch cap", async () => {
    const [event] = makeSyntheticSplitRows();
    const startDay = Math.floor(event.started_at / DAY_SECONDS) * DAY_SECONDS;
    const supplyRows = Array.from({ length: D1_BATCH_SIZE + 1 }, (_v, i) => ({
      stablecoin_id: "usdt-tether", snapshot_date: startDay + i * DAY_SECONDS, circulating_usd: 1_000_000_000,
    }));
    const db = mockD1([
      { match: "WHERE e.ended_at IS NOT NULL ORDER BY e.started_at", rows: [{ ...event, ended_at: event.started_at + D1_BATCH_SIZE * DAY_SECONDS }] },
      { match: "FROM depeg_resolver_incident_event_links l", rows: [] },
      { match: "FROM depeg_events e LEFT JOIN depeg_event_provenance p", rows: [] },
      { match: "FROM supply_history", rows: supplyRows },
      { match: "FROM stability_index_samples", rows: [] },
      { match: "SELECT computed_at FROM stability_index", rows: [] },
      { match: "FROM stress_signal_history", rows: supplyRows.map((r) => ({ ...r, band: "CALM" })) },
      { match: "DELETE FROM stability_index WHERE computed_at", rows: [] },
      { match: "INSERT INTO stability_index", rows: [] },
    ]);
    const body = (await readJsonResponse(await auditTrusted(db, auditReq("?delete=1")), 400)) as { error: string };
    expect(body.error).toContain(String(D1_BATCH_SIZE));
    expect(body.error).toContain("stability recompute");
    expect(hasSql(db, "INSERT INTO stability_index")).toBe(false);
  });

  it("rejects malformed direct delete IDs instead of partially parsing them", async () => {
    const db = mockD1([{ match: "FROM cache WHERE key = ?", rows: [], first: null }]);
    for (const deleteParam of ["1abc", "abc,1", ",1"]) {
      const body = (await readJsonResponse(await auditTrusted(db, auditReq(`?dry-run=true&delete=${encodeURIComponent(deleteParam)}`, "GET")), 400)) as { error: string };
      expect(body.error).toContain("Invalid delete parameter");
    }
  });

  it.each([
    { title: "blocks direct deletes against sealed DDRv2 events", makeRows: makeSyntheticSplitRows, query: "?delete=1", additionalReads: [], eventId: 1, publicPredictionId: 77, operation: "audit-depeg-history:direct-delete", mutationSqlFragments: ["DELETE FROM depeg_events"], expectedError: "DDRv2 sealed repair required", coingeckoApiKey: undefined },
    { title: "blocks synthetic split repairs that would mutate sealed DDRv2 events", makeRows: makeSyntheticSplitRows, query: "?repair=synthetic-splits", additionalReads: ["ORDER BY e.stablecoin_id, e.started_at"], eventId: 2, publicPredictionId: 78, operation: "audit-depeg-history:synthetic-splits", mutationSqlFragments: ["UPDATE depeg_events SET started_at", "DELETE FROM depeg_events WHERE id = ?"], expectedError: undefined, coingeckoApiKey: undefined },
    { title: "blocks contradictory recovery-price repairs against sealed DDRv2 events", makeRows: makeContradictoryRecoveryRows, query: "?repair=contradictory-recovery-price", additionalReads: [], eventId: 21, publicPredictionId: 79, operation: "audit-depeg-history:contradictory-recovery-price", mutationSqlFragments: ["UPDATE depeg_events SET recovery_price = NULL"], expectedError: undefined, coingeckoApiKey: undefined },
    { title: "blocks audit provenance invalidation against sealed DDRv2 events", makeRows: () => [makeLiveBelowEvent(45)], query: "", additionalReads: [], eventId: 45, publicPredictionId: 81, operation: "audit-depeg-history:provenance-invalidation", mutationSqlFragments: ["INSERT INTO depeg_event_provenance"], expectedError: undefined, coingeckoApiKey: "cg-test-key" },
  ])("$title", async ({ makeRows, query, additionalReads, eventId, publicPredictionId, operation, mutationSqlFragments, expectedError, coingeckoApiKey }) => {
    const rows = makeRows();
    if (coingeckoApiKey) fetchWithRetryMock.mockReset().mockResolvedValue(jsonRes({ prices: [[rows[0]!.started_at * 1000, 1]] }));
    const db = mockD1([
      { match: "WHERE e.ended_at IS NOT NULL ORDER BY e.started_at", rows },
      { match: "FROM cache WHERE key IN (", rows: [] },
      ...additionalReads.map((match) => ({ match, rows })),
      { match: "FROM depeg_resolver_incident_event_links l", rows: [{ event_id: eventId, incident_key: "ddr2:1234567890abcdef1234567890ab", public_prediction_id: publicPredictionId }] },
    ]) as MockD1Database;
    const body = (await readJsonResponse(await auditTrusted(db, auditReq(query), coingeckoApiKey), 409)) as { error: string; operation: string; conflicts: Array<{ eventId: number }> };
    if (expectedError) expect(body.error).toBe(expectedError);
    expect(body.operation).toBe(operation);
    expect(body.conflicts).toEqual([expect.objectContaining({ eventId })]);
    for (const frag of mutationSqlFragments) expect(hasSql(db, frag)).toBe(false);
  });

  it.each([
    { title: "refuses direct deletes of unsealed DDR incident members", query: "?delete=1", additionalReads: [], eventId: 1, operation: "audit-depeg-history:direct-delete", mutationSqlFragments: ["DELETE FROM depeg_events"] },
    { title: "refuses synthetic split repairs that would delete unsealed DDR incident members", query: "?repair=synthetic-splits", additionalReads: ["ORDER BY e.stablecoin_id, e.started_at"], eventId: 2, operation: "audit-depeg-history:synthetic-splits", mutationSqlFragments: ["UPDATE depeg_events SET started_at", "DELETE FROM depeg_events WHERE id = ?"] },
  ])("$title", async ({ query, additionalReads, eventId, operation, mutationSqlFragments }) => {
    const rows = makeSyntheticSplitRows();
    const incidentKey = "ddr2:1234567890abcdef1234567890ab";
    const db = mockD1([
      { match: "WHERE e.ended_at IS NOT NULL ORDER BY e.started_at", rows },
      ...additionalReads.map((match) => ({ match, rows })),
      { match: "FROM depeg_resolver_incident_event_links l", rows: [{ event_id: eventId, incident_key: incidentKey, public_prediction_id: null }] },
    ]) as MockD1Database;
    const body = (await readJsonResponse(await auditTrusted(db, auditReq(query)), 409)) as { error: string; operation: string; conflicts: unknown[] };
    expect(body).toMatchObject({ error: "DDR incident member delete refused", operation });
    expect(body.conflicts).toEqual([{ eventId, incidentKey }]);
    for (const frag of mutationSqlFragments) expect(hasSql(db, frag)).toBe(false);
  });

  it("still nulls contradictory recovery prices on unsealed DDR incident members", async () => {
    const db = mockD1([
      { match: "WHERE e.ended_at IS NOT NULL ORDER BY e.started_at", rows: makeContradictoryRecoveryRows() },
      { match: "FROM depeg_resolver_incident_event_links l", rows: [{ event_id: 21, incident_key: "ddr2:1234567890abcdef1234567890ab", public_prediction_id: null }] },
      { match: "INSERT INTO depeg_events (stablecoin_id) SELECT NULL WHERE EXISTS", rows: [] },
      { match: "UPDATE depeg_events SET recovery_price = NULL, recovery_peg_reference = NULL", rows: [] },
    ]) as MockD1Database;
    expect(await readJsonResponse(await auditTrusted(db, auditReq("?repair=contradictory-recovery-price")), 200)).toMatchObject({ repairedEventCount: 1 });
  });

  it("returns a clear 500 when direct delete recompute commit fails", async () => {
    const rows = makeSyntheticSplitRows();
    const db = mockD1([
      { match: "WHERE e.ended_at IS NOT NULL ORDER BY e.started_at", rows },
      { match: "FROM depeg_resolver_incident_event_links l", rows: [] },
      { match: "FROM depeg_events e LEFT JOIN depeg_event_provenance p", rows: [] },
      { match: "FROM supply_history", rows: [1_799_971_200 - 7 * DAY_SECONDS, 1_799_971_200].map((snapshot_date) => ({ stablecoin_id: "usdt-tether", snapshot_date, circulating_usd: 1_000_000_000 })) },
      { match: "FROM stress_signal_history", rows: [{ stablecoin_id: "usdt-tether", snapshot_date: 1_799_971_200, band: "CALM" }] },
      { match: "FROM stability_index_samples", rows: [] },
      { match: "SELECT computed_at FROM stability_index", rows: [] },
      { match: "DELETE FROM stability_index WHERE computed_at", rows: [] },
      { match: "INSERT INTO stability_index", rows: [], throwError: new Error("insert failed") },
    ]) as MockD1Database;
    const body = (await readJsonResponse(await auditTrusted(db, auditReq("?delete=1")), 500)) as { error: string };
    expect(body.error).toContain("no changes were committed");
    const affectedDay = Math.floor(rows[0].started_at / DAY_SECONDS) * DAY_SECONDS;
    const supplyQuery = db.getHistory().find((e) => e.sql.includes("FROM supply_history"));
    expect(supplyQuery?.sql).toContain("WHERE snapshot_date BETWEEN ? AND ?");
    expect(supplyQuery?.binds).toEqual([affectedDay - 21 * DAY_SECONDS, affectedDay]);
  });

  it("merges synthetic split groups on POST repair", async () => {
    const day = 1_799_971_200;
    const db = mockSplitRepairDb(
      makeSyntheticSplitRows(),
      [day - 7 * DAY_SECONDS, day].map((snapshot_date) => ({ stablecoin_id: "usdt-tether", snapshot_date, circulating_usd: 1_000_000_000 })),
      [{ stablecoin_id: "usdt-tether", snapshot_date: day, band: "CALM" }],
    );
    const body = (await readJsonResponse(await auditTrusted(db, auditReq("?repair=synthetic-splits")), 200)) as {
      dryRun: boolean; repairedEventCount: number; repairedGroups: Array<{ keeperId: number; mergedIds: number[] }>; daysRecomputed: number;
    };
    expect(body).toMatchObject({ dryRun: false, repairedEventCount: 1 });
    expect(body.repairedGroups).toHaveLength(1);
    expect(body.repairedGroups[0]).toMatchObject({ keeperId: 1, mergedIds: [2] });
    expect(body.daysRecomputed).toBeGreaterThan(0);
    expect(hasSql(db, "UPDATE depeg_events SET started_at")).toBe(true);
    expect(hasSql(db, "DELETE FROM depeg_events WHERE id = ?", (e) => e.binds[0] === 2)).toBe(true);
  });

  it.each([false, true])("repairs a backfill-to-live handoff only with consistent evidence (different references=%s)", async (differentReferences) => {
    const rows = makeBackfillLiveHandoffRows();
    if (!differentReferences) rows[1]!.peg_reference = 1;
    const db = mockSplitRepairDb(rows, [{ stablecoin_id: "susd-synthetix", snapshot_date: 1_762_214_400, circulating_usd: 50_000_000 }], []);
    const body = (await readJsonResponse(await auditTrusted(db, auditReq("?repair=synthetic-splits&symbol=SUSD")), 200)) as {
      repairedEventCount: number; daysRecomputed: number; repairedGroups: Array<{ keeperId: number; mergedIds: number[] }>;
    };
    if (differentReferences) {
      expect(body.repairedEventCount).toBe(0);
      expect(hasSql(db, "UPDATE depeg_events SET started_at")).toBe(false);
      return;
    }
    expect(body).toMatchObject({ repairedEventCount: 1, daysRecomputed: 0 });
    expect(body.repairedGroups[0]).toMatchObject({ keeperId: 11, mergedIds: [10] });
    expect(hasSql(db, "DELETE FROM stability_index") || hasSql(db, "INSERT INTO stability_index")).toBe(false);
    expect(db.getHistory().find((e) => e.sql.includes(UPDATE_EVENT_SQL))?.binds).toEqual([
      rows[0].started_at, rows[0].start_price, rows[0].peg_reference, rows[0].peak_deviation_bps, rows[0].peak_price,
      rows[1].ended_at, rows[1].recovery_price, null, rows[1].id,
    ]);
    expect(hasSql(db, "DELETE FROM depeg_events WHERE id = ?", (e) => e.binds[0] === 10)).toBe(true);
  });

  it("nulls contradictory recovery prices on POST repair", async () => {
    const db = mockD1([
      { match: "WHERE e.ended_at IS NOT NULL ORDER BY e.started_at", rows: makeContradictoryRecoveryRows() },
      { match: "FROM depeg_resolver_incident_event_links l", rows: [] },
      { match: "INSERT INTO depeg_events (stablecoin_id) SELECT NULL WHERE EXISTS", rows: [] },
      { match: "UPDATE depeg_events SET recovery_price = NULL, recovery_peg_reference = NULL", rows: [] },
    ]) as MockD1Database;
    const body = (await readJsonResponse(await auditTrusted(db, auditReq("?repair=contradictory-recovery-price")), 200)) as {
      repairedEventCount: number; repairedEvents: Array<{ id: number; symbol: string }>;
    };
    expect(body.repairedEventCount).toBe(1);
    expect(body.repairedEvents).toEqual([expect.objectContaining({ id: 21, symbol: "BRZ" })]);
    expect(hasSql(db, "UPDATE depeg_events SET recovery_price = NULL, recovery_peg_reference = NULL", (e) => e.binds[e.binds.length - 1] === 21)).toBe(true);
  });

  it.each([110, null, 130])("compares a recovery against its own paired reference (%s)", async (reference) => {
    const { sqlite, db } = fixtures.open();
    const event = makeContradictoryRecoveryRows()[0]!;
    seedPsiEvent(sqlite, { ...makeAuditEvent(), ...event, peg_type: "peggedGOLD", peg_reference: 100, recovery_price: 110 });
    sqlite.prepare("UPDATE depeg_events SET recovery_peg_reference = ? WHERE id = ?").run(reference, event.id);
    const repaired = reference === 130;
    expect(await readJsonResponse(await auditTrusted(db, makeApiRequest("/api/audit-depeg-history?repair=contradictory-recovery-price", { method: "POST" })), 200))
      .toMatchObject({ repairedEventCount: repaired ? 1 : 0 });
    expect(sqlite.prepare("SELECT recovery_price, recovery_peg_reference FROM depeg_events WHERE id = ?").get(event.id))
      .toEqual({ recovery_price: repaired ? null : 110, recovery_peg_reference: repaired ? null : reference });
  });

  it.each([false, true])("withholds a contradictory recovery from Tape (ambiguous coverage: %s)", async (ambiguous) => {
    const { sqlite, db } = fixtures.open();
    const open = Date.parse("2026-10-29T15:00Z") / 1000;
    const end = open + 3600;
    seedPsiEvent(sqlite, makeAuditEvent({ id: 21, source: "live", started_at: open, ended_at: end, recovery_price: 0.96 }));
    sqlite.prepare(`UPDATE depeg_events SET recovery_peg_reference = 1, recovery_first_seen_at = ?,
      close_reason = 'recovered-primary', price_coverage_json = ?, last_trusted_price_at = ? WHERE id = 21`)
      .run(end, ambiguous ? JSON.stringify({ intervals: [], atParIntervals: [[end, end]] }) : null, ambiguous ? end : null);
    const res = await auditTrusted(db, makeApiRequest("/api/audit-depeg-history?repair=contradictory-recovery-price", { method: "POST" }));
    expect(await readJsonResponse(res, 200)).toMatchObject({
      repairedEventCount: ambiguous ? 0 : 1, skippedEvents: ambiguous ? [{ id: 21, reason: "recovery-evidence-ambiguous" }] : [],
    });
    expect(sqlite.prepare("SELECT ended_at, recovery_price, recovery_first_seen_at, close_reason FROM depeg_events WHERE id = 21").get()).toEqual({
      ended_at: end, recovery_price: ambiguous ? 0.96 : null, recovery_first_seen_at: ambiguous ? end : null, close_reason: ambiguous ? "recovered-primary" : null,
    });
    expect(await projectDepegResolved(db, { since: open, until: end })).toMatchObject({ projected: 0 });
  });

  it("does NOT delete a depeg event when CG prices fail live-pipeline validation", async () => {
    fetchWithRetryMock.mockReset().mockResolvedValue(jsonRes({ prices: [[1_800_000_000_000, 50.0]] }));
    const event = makeAuditEvent({ id: 42, direction: "below", source: "live", peak_deviation_bps: -1500, start_price: 0.85, peak_price: 0.85 });
    const result = await auditEvents(mockD1([]), auditInput([event], 0, true));
    expect(result.deletedEvents).toHaveLength(0);
    expect(result.rejectedByValidationCount ?? 0).toBeGreaterThan(0);
  });

  it("bounds min-supply history lookup to the audited event window", async () => {
    fetchWithRetryMock.mockReset();
    const t0 = 1_800_000_000;
    const t1 = t0 + 2 * DAY_SECONDS;
    const events = [
      makeLiveBelowEvent(101, { stablecoin_id: "unknown-a", symbol: "UNKA", started_at: t0, ended_at: t0 + 3600, recovery_price: 0.999, confirmation_sources: null, pending_reason: null }),
      makeLiveBelowEvent(102, { stablecoin_id: "unknown-b", symbol: "UNKB", started_at: t1, ended_at: t1 + 3600, recovery_price: 0.999, confirmation_sources: null, pending_reason: null }),
    ];
    const db = mockD1([{ match: "FROM supply_history", rows: [{ stablecoin_id: "unknown-a", snapshot_date: t0, circulating_usd: 250_000_000 }] }]) as MockD1Database;
    const result = await auditEvents(db, auditInput(events, 100_000_000, true));
    expect(result.totalMatching).toBe(1);
    expect(result.auditedEvents).toEqual([expect.objectContaining({ id: 101, verdict: "skipped" })]);
    const supplyQuery = db.getHistory().find((e) => e.sql.includes("FROM supply_history"));
    expect(supplyQuery?.sql).toContain("WHERE snapshot_date BETWEEN ? AND ?");
    expect(supplyQuery?.binds).toEqual([t0 - 30 * DAY_SECONDS, t1 + 30 * DAY_SECONDS]);
  });

  it("separates missing and stale supply from observed zero, below-threshold and qualifying history", async () => {
    fetchWithRetryMock.mockReset();
    const { sqlite, db } = fixtures.open();
    const startedAt = 1_800_000_000;
    const events = ["missing", "stale", "zero", "below", "qualifying"].map((stablecoin_id, i) =>
      makeAuditEvent({ id: 200 + i, stablecoin_id, symbol: "TEST", started_at: startedAt + (stablecoin_id === "qualifying" ? 100 * DAY_SECONDS : 0) }));
    seedPsiSupply(sqlite, [
      { stablecoin_id: "stale", snapshot_date: startedAt + 31 * DAY_SECONDS, circulating_usd: 200_000_000 },
      { stablecoin_id: "zero", snapshot_date: startedAt, circulating_usd: 0 },
      { stablecoin_id: "below", snapshot_date: startedAt, circulating_usd: 99_999_999 },
      { stablecoin_id: "qualifying", snapshot_date: startedAt + 70 * DAY_SECONDS, circulating_usd: 100_000_000 },
    ]);
    const result = await auditEvents(db, auditInput(events, 100_000_000, true));
    expect(result).toMatchObject({
      totalMatching: 1, belowMinSupplyExcludedCount: 2, unavailableSupplyExcludedCount: 2, unavailableSupplyExclusionsTruncated: false,
      auditedEvents: [expect.objectContaining({ id: 204, verdict: "skipped" })],
    });
    expect(result.unavailableSupplyExclusions).toEqual([
      { id: 200, stablecoinId: "missing", symbol: "TEST", startedAt, reason: "history-missing" },
      { id: 201, stablecoinId: "stale", symbol: "TEST", startedAt, reason: "history-outside-tolerance" },
    ]);
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
  });

  it("counts unavailable supply before pagination while bounding detail identities", async () => {
    const { db } = fixtures.open();
    const events = Array.from({ length: 30 }, (_, i) => makeAuditEvent({ id: 300 + i, stablecoin_id: "missing", symbol: "TEST" }));
    const result = await auditEvents(db, {
      events: [...events, makeAuditEvent({ id: 999, symbol: "OTHER" })],
      minSupply: 1, symbolFilter: "TEST", offset: 100, limit: 1, dryRun: true, coingeckoApiKey: "cg-test-key",
    });
    expect(result).toMatchObject({ totalMatching: 0, auditedEvents: [], unavailableSupplyExcludedCount: 30, unavailableSupplyExclusionsTruncated: true, belowMinSupplyExcludedCount: 0 });
    expect(result.unavailableSupplyExclusions).toHaveLength(25);
    expect(result.unavailableSupplyExclusions[24]).toMatchObject({ id: 324, reason: "history-missing" });
  });

  it("does not confirm a below-peg event with above-peg CoinGecko movement", async () => {
    fetchWithRetryMock.mockReset().mockResolvedValue(jsonRes({ prices: [[1_800_000_000_000, 1.02]] }));
    const result = await auditEvents(mockD1([{ match: "FROM cache WHERE key = ?", rows: [], first: null }]), auditInput([makeLiveBelowEvent(43)], 0, true));
    expect(result.auditedEvents[0]).toMatchObject({ verdict: "disputed", cgMaxSameDirectionBps: 0, cgMaxOppositeDirectionBps: 200 });
    expect(result.deletedEvents).toHaveLength(0);
  });

  it("persists no-data audit verdicts without deleting rows", async () => {
    fetchWithRetryMock.mockReset().mockResolvedValue(jsonRes({ prices: [] }));
    const event = makeLiveBelowEvent(44);
    const db = mockD1([
      { match: "FROM depeg_resolver_incident_event_links l", rows: [] },
      { match: "FROM cache WHERE key = ?", rows: [], first: null },
      { match: "FROM supply_history", rows: [] },
      { match: "SELECT p.event_id AS id FROM depeg_event_provenance p", rows: [] },
      { match: "INSERT INTO depeg_event_provenance", rows: [] },
      { match: "FROM depeg_events e LEFT JOIN depeg_event_provenance p", rows: [event] },
    ]) as MockD1Database;
    const result = await auditEvents(db, auditInput([event], 0, false));
    expect(result.auditedEvents[0]?.verdict).toBe("no_data");
    expect(result.deletedEvents).toHaveLength(0);
    expect(hasSql(db, "INSERT INTO depeg_event_provenance", (e) => e.binds.includes("no_data"))).toBe(true);
    expect(hasSql(db, "DELETE FROM depeg_events")).toBe(false);
  });

  it("flags upstreamReachable=false and skips provenance when CG is down for the batch", async () => {
    fetchWithRetryMock.mockReset().mockResolvedValue(new Response("upstream unavailable", { status: 503 }));
    const db = mockD1([{ match: "FROM cache WHERE key = ?", rows: [], first: null }]) as MockD1Database;
    const result = await auditEvents(db, auditInput([makeLiveBelowEvent(50), makeLiveBelowEvent(51)], 0, false));
    expect(result).toMatchObject({ upstreamErrorCount: 2, upstreamReachable: false });
    expect(result.auditedEvents.every((e) => e.verdict === "error")).toBe(true);
    expect(hasSql(db, "INSERT INTO depeg_event_provenance")).toBe(false);
  });

  it("reports a machine-readable upstream error reason when the CoinGecko key binding is unset", async () => {
    fetchWithRetryMock.mockReset();
    const db = mockD1([{ match: "WHERE e.ended_at IS NOT NULL ORDER BY e.started_at", rows: [makeLiveBelowEvent(63)] }]) as MockD1Database;
    const body = (await readJsonResponse(await auditTrusted(db, auditReq("?dry-run=true", "GET")), 200)) as {
      upstreamErrorReason?: string; upstreamReachable: boolean; auditedEvents: Array<{ verdict: string }>;
    };
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
    expect(body).toMatchObject({ upstreamErrorReason: "coingecko_api_key_missing", upstreamReachable: false });
    expect(body.auditedEvents.every((e) => e.verdict === "error")).toBe(true);
  });
});

it("skips recycled Solomon provider history without fetching or invalidating either token's event", async () => {
  fetchWithRetryMock.mockClear();
  const events = ["usdv-solomon", "usdv-solomon-v2"].map((stablecoin_id, i) => makeAuditEvent({ id: 90 + i, stablecoin_id, symbol: "USDV" }));
  const result = await runCoinGeckoAuditBatch(makeNoopD1(), events, "cg-test-key");
  expect(result.attemptedCgFetches).toBe(0);
  expect(result.outcomes).toHaveLength(2);
  for (const outcome of result.outcomes) {
    expect(outcome).toMatchObject({
      auditedEvent: { verdict: "skipped", cgMaxBps: null }, attemptedCgFetch: false,
      upstreamError: false, falsePositiveFound: false, provenanceVerdict: null, invalidatesProvenance: false,
    });
  }
  expect(fetchWithRetryMock).not.toHaveBeenCalled();
});

it("fetches CoinGecko history through the keyed pro endpoint with the API key header", async () => {
  fetchWithRetryMock.mockReset().mockResolvedValue(jsonRes({ prices: [[1_800_000_000_000, 1.02]] }));
  const result = await runCoinGeckoAuditBatch(mockD1([]), [makeLiveBelowEvent(61)], "cg-test-key");
  expect(fetchWithRetryMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchWithRetryMock.mock.calls[0] as [string, { headers: Record<string, string> }];
  expect(url).toBe("https://pro-api.coingecko.com/api/v3/coins/tether/market_chart/range?vs_currency=usd&from=1799996400&to=1800007200&precision=full");
  expect(init.headers).toMatchObject({ "x-cg-pro-api-key": "cg-test-key" });
  expect(result.errorReason).toBeUndefined();
  expect(result.attemptedCgFetches).toBe(1);
  expect(result.outcomes[0]).toMatchObject({ auditedEvent: { id: 61, verdict: "disputed", cgMaxBps: 200 }, attemptedCgFetch: true, upstreamError: false });
});

it("fails the batch with an explicit reason instead of a keyless CoinGecko fetch", async () => {
  fetchWithRetryMock.mockReset();
  const result = await runCoinGeckoAuditBatch(mockD1([]), [makeLiveBelowEvent(62)], null);
  expect(fetchWithRetryMock).not.toHaveBeenCalled();
  expect(result).toMatchObject({ errorReason: "coingecko_api_key_missing", attemptedCgFetches: 1 });
  expect(result.outcomes[0]).toMatchObject({
    auditedEvent: { id: 62, verdict: "error", cgMaxBps: null }, attemptedCgFetch: true,
    upstreamError: true, provenanceVerdict: null, invalidatesProvenance: false,
  });
});

describe("audit provenance PSI transaction", () => {
  const day = Date.parse("2026-03-05T00:00:00Z") / 1000;

  function openAuditFixture() {
    const fixture = fixtures.open();
    if (!fixture.sqlite.prepare("SELECT name FROM pragma_table_info('depeg_events') WHERE name = 'disposition'").get()) {
      fixture.sqlite.exec("ALTER TABLE depeg_events ADD COLUMN disposition TEXT");
    }
    return fixture;
  }

  const setup = async () => {
    const { sqlite, db } = openAuditFixture();
    const event = makeAuditEvent({
      id: 1, stablecoin_id: "usdt-tether", symbol: "USDT", peg_type: "peggedUSD", direction: "below", source: "live",
      peg_reference: 1, started_at: day + 3600, ended_at: day + 7200, start_price: 0.97, peak_price: 0.97, peak_deviation_bps: -300,
    });
    seedPsiEvent(sqlite, event);
    seedPsiPairedHistory(sqlite, day);
    sqlite.prepare("INSERT INTO depeg_event_provenance (event_id, source_kind, audit_verdict, created_at, updated_at) VALUES (1, 'live', 'confirmed', ?, ?)").run(day, day);
    const initial = await buildRecomputeStabilityStatements(db, new Set([day]), await loadPsiEligibleDepegEvents(db));
    await db.batch(initial.statements);
    return { sqlite, db, event };
  };

  const setCgPrice = (price: number) => fetchWithRetryMock.mockImplementation(async () => jsonRes({ prices: [[(day + 3600) * 1000, price]] }));
  const runAudit = (db: D1Database, query: string, coingeckoApiKey?: string) =>
    auditTrusted(db, makeApiRequest(`/api/audit-depeg-history?${query}`, { method: "POST" }), coingeckoApiKey);
  const readProv = (sqlite: DatabaseSync) => sqlite.prepare("SELECT * FROM depeg_event_provenance WHERE event_id = 1").get();
  const readVerdict = (sqlite: DatabaseSync) => sqlite.prepare("SELECT audit_verdict FROM depeg_event_provenance WHERE event_id = 1").get();

  it.each(["delete=1", "repair=synthetic-splits"])("forwards the normalized CoinGecko key into the %s stability recompute", async (query) => {
    const splitDay = 1_799_971_200;
    for (const [key, expected] of [["cg-test-key", "cg-test-key"], [undefined, null]] as const) {
      const db = query === "repair=synthetic-splits"
        ? mockSplitRepairDb(makeSyntheticSplitRows(),
          [splitDay - 7 * DAY_SECONDS, splitDay].map((snapshot_date) => ({ stablecoin_id: "usdt-tether", snapshot_date, circulating_usd: 1_000_000_000 })),
          [{ stablecoin_id: "usdt-tether", snapshot_date: splitDay, band: "CALM" }])
        : (await setup()).db;
      loadHistoricalPsiReferencesMock.mockClear();
      expect((await readJsonResponse<{ daysRecomputed: number }>(await runAudit(db, query, key), 200)).daysRecomputed).toBeGreaterThan(0);
      expect(loadHistoricalPsiReferencesMock.mock.calls.at(-1)?.[4]).toBe(expected);
    }
  });

  it.each([
    { stablecoin_id: "brla-brla-digital", peg_type: "peggedBRL", quoteMode: "native-peg", reason: "unclocked-native-quote" },
    { stablecoin_id: "wcop-ripio", peg_type: "peggedCOP", quoteMode: "native-peg", reason: "matching-quotes-unavailable" },
    { stablecoin_id: "brla-brla-digital", peg_type: "peggedBRL", quoteMode: null, reason: "quote-domain-unavailable" },
    { stablecoin_id: "brla-brla-digital", peg_type: "peggedBRL", quoteMode: "usd", reason: "dated-reference-unavailable" },
    { stablecoin_id: "axcnh-anchorx", peg_type: "peggedCNH", quoteMode: "native-peg", quoteCurrency: "cny", reason: "matching-quotes-unavailable" },
  ])("preserves $stablecoin_id ($quoteMode) when $reason", async ({ stablecoin_id, peg_type, quoteMode, quoteCurrency, reason }) => {
    const { sqlite, db } = openAuditFixture();
    seedPsiEvent(sqlite, makeAuditEvent({ id: 1, stablecoin_id, peg_type, source: "backfill", peg_reference: 1 }));
    sqlite.prepare("INSERT INTO depeg_event_provenance (event_id, source_kind, quote_mode, audit_verdict, created_at, updated_at, market_diagnostics_json) VALUES (1, 'market', ?, 'confirmed', ?, ?, ?)")
      .run(quoteMode, day, day, JSON.stringify({ quoteCurrency }));
    const before = readProv(sqlite);
    fetchWithRetryMock.mockReset().mockImplementation(async () => jsonRes({ prices: [] }));
    expect(await readJsonResponse(await runAudit(db, "min-supply=0", "cg-test-key"), 200)).toMatchObject({ auditedEvents: [{ verdict: "skipped", reason }], daysRecomputed: 0 });
    expect(readProv(sqlite)).toEqual(before);
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
  });

  it.each([
    { auditVerdict: "disputed", publicVerdict: "disputed", disposition: null, reason: "reviewed-dispute" },
    { auditVerdict: "confirmed", publicVerdict: "disputed", disposition: null, reason: "reviewed-dispute" },
    { auditVerdict: "confirmed", publicVerdict: "confirmed", disposition: "restored-evidenced", reason: "restored-evidenced" },
    { auditVerdict: "confirmed", publicVerdict: "confirmed", disposition: "repaired", reason: "repaired" },
  ])("retains $reason when CoinGecko would confirm the stored move", async ({ auditVerdict, publicVerdict, disposition, reason }) => {
    const { sqlite, db } = await setup();
    sqlite.prepare("UPDATE depeg_events SET disposition = ? WHERE id = 1").run(disposition);
    sqlite.prepare("UPDATE depeg_event_provenance SET audit_verdict = ?, public_json = ? WHERE event_id = 1").run(auditVerdict, JSON.stringify({ auditVerdict: publicVerdict }));
    const before = readProv(sqlite);
    fetchWithRetryMock.mockReset();
    setCgPrice(0.97);
    expect(await readJsonResponse(await runAudit(db, "min-supply=0", "cg-test-key"), 200)).toMatchObject({ auditedEvents: [{ verdict: "skipped", reason }], daysRecomputed: 0 });
    expect(readProv(sqlite)).toEqual(before);
    expect(fetchWithRetryMock).not.toHaveBeenCalled();
  });

  it("aborts the provenance and PSI batch when a dispute arrives during the audit", async () => {
    const { sqlite, db } = await setup();
    const before = readPsiDay(sqlite, day);
    fetchWithRetryMock.mockReset().mockImplementation(async () => {
      sqlite.exec("UPDATE depeg_event_provenance SET audit_verdict = 'disputed' WHERE event_id = 1");
      return jsonRes({ prices: [[(day + 3600) * 1000, 0.97]] });
    });
    await readJsonResponse(await runAudit(db, "min-supply=0", "cg-test-key"), 500);
    expect(readVerdict(sqlite)).toMatchObject({ audit_verdict: "disputed" });
    expect(readPsiDay(sqlite, day)).toEqual(before);
  });

  it("does not restore eligibility for a rounded 99.6 bps print or a changed direction", async () => {
    const { sqlite, db } = await setup();
    sqlite.exec("UPDATE depeg_events SET direction = 'above', start_price = 1.03, peak_price = 1.03, peak_deviation_bps = 300");
    sqlite.exec("UPDATE depeg_event_provenance SET audit_verdict = 'false_positive'");
    setCgPrice(1.00996);
    expect(await readJsonResponse(await runAudit(db, "min-supply=0", "cg-test-key"), 200))
      .toMatchObject({ auditedEvents: [{ verdict: "false_positive", cgMaxSameDirectionBps: 100 }] });
    const before = readPsiDay(sqlite, day);
    fetchWithRetryMock.mockImplementation(async () => {
      sqlite.exec("UPDATE depeg_events SET direction = 'below', start_price = 0.97, peak_price = 0.97, peak_deviation_bps = -300");
      return jsonRes({ prices: [[(day + 3600) * 1000, 1.03]] });
    });
    await readJsonResponse(await runAudit(db, "min-supply=0", "cg-test-key"), 500);
    expect(readVerdict(sqlite)).toMatchObject({ audit_verdict: "false_positive" });
    expect(readPsiDay(sqlite, day)).toEqual(before);
  });

  it("retracts both transitions and composite claims atomically on direct delete", async () => {
    const { sqlite, db } = await setup();
    await projectDepegOpened(db, { since: day, until: day + 7200 });
    await projectDepegResolved(db, { since: day, until: day + 7200 });
    sqlite.exec(`INSERT INTO tape_events (event_id, type, severity, ts, title, summary, payload_json,
      source_table, source_row_id, transition, methodology_version, created_at)
      SELECT 'composite-peak', 'depeg.peak_worsened', severity, ts, title, summary, payload_json,
        source_table, '1:300', 'updated', methodology_version, created_at FROM tape_events WHERE transition = 'opened'`);
    await readJsonResponse(await runAudit(db, "delete=1"), 200);
    expect(sqlite.prepare("SELECT count(*) AS count FROM depeg_events").get()).toEqual({ count: 0 });
    expect(sqlite.prepare("SELECT source_row_id, suppression_reason FROM tape_events WHERE suppressed_at IS NOT NULL ORDER BY source_row_id").all())
      .toEqual(["1", "1", "1:300"].map((source_row_id) => ({ source_row_id, suppression_reason: "depeg-claim-retracted" })));
  });

  it.each([false, true])("leaves prior exclusion and PSI intact on no_data (late exclusion: %s)", async (late) => {
    const { sqlite, db, event } = await setup();
    const exclude = () => sqlite.exec(`UPDATE depeg_event_provenance SET audit_verdict = 'false_positive',
      public_json = '{"auditVerdict":"false_positive","pegScoreEligible":false}' WHERE event_id = 1`);
    if (!late) exclude();
    const before = readPsiDay(sqlite, day);
    fetchWithRetryMock.mockImplementation(async () => jsonRes({ prices: [] }));
    const racingDb = late ? { ...db, batch<T>(s: D1PreparedStatement[]) { exclude(); return db.batch<T>(s); } } : db;
    const audit = auditEvents(racingDb, auditInput([event], 0, false));
    if (late) await expect(audit).rejects.toThrow("no changes were committed");
    else await expect(audit).resolves.toMatchObject({ auditedEvents: [{ verdict: "no_data" }], daysRecomputed: 0 });
    expect(sqlite.prepare("SELECT audit_verdict, public_json FROM depeg_event_provenance WHERE event_id = 1").get())
      .toEqual({ audit_verdict: "false_positive", public_json: '{"auditVerdict":"false_positive","pegScoreEligible":false}' });
    expect(readPsiDay(sqlite, day)).toEqual(before);
  });

  it.each([
    ["delete=1", "disposition = 'restored-evidenced'"],
    ["repair=synthetic-splits", "disposition = 'restored-evidenced'"],
    ["repair=contradictory-recovery-price", "recovery_price = 0.94"],
  ])("rolls back %s when inspected evidence changes just before the batch", async (query, change) => {
    const { sqlite, db } = openAuditFixture();
    for (const row of makeSyntheticSplitRows()) seedPsiEvent(sqlite, makeAuditEvent(row));
    const contradictory = query.startsWith("repair=contradictory");
    if (contradictory) sqlite.exec("UPDATE depeg_events SET recovery_price = 0.92, recovery_peg_reference = 1 WHERE id = 1");
    const dayRows = sqlite.prepare("SELECT * FROM stability_index");
    const before = dayRows.all();
    const racingDb = { ...db, batch<T>(s: D1PreparedStatement[]) { sqlite.exec(`UPDATE depeg_events SET ${change} WHERE id = 1`); return db.batch<T>(s); } };
    expect(await readJsonResponse(await runAudit(racingDb, query), 500)).toMatchObject({ error: expect.stringContaining("no changes were committed") });
    expect(sqlite.prepare("SELECT id, recovery_price, disposition FROM depeg_events ORDER BY id").all()).toEqual([
      { id: 1, recovery_price: contradictory ? 0.94 : 0.9998, disposition: change.startsWith("disposition") ? "restored-evidenced" : null },
      { id: 2, recovery_price: 0.9999, disposition: null },
    ]);
    expect(dayRows.all()).toEqual(before);
  });

  it.each([
    { query: "delete=2", status: 409, result: { conflicts: [{ eventId: 2, reason: "restored-evidenced" }] } },
    { query: "repair=synthetic-splits", status: 200, result: { candidateGroups: [], repairedGroups: [] } },
    { query: "repair=contradictory-recovery-price", status: 200, result: { candidateEvents: [], repairedEvents: [] } },
  ])("does not mutate restored evidence through $query", async ({ query, status, result }) => {
    const { sqlite, db } = openAuditFixture();
    for (const row of makeSyntheticSplitRows()) seedPsiEvent(sqlite, makeAuditEvent(row));
    sqlite.exec("UPDATE depeg_events SET disposition = 'restored-evidenced', recovery_price = 0.94 WHERE id = 2");
    const stmt = sqlite.prepare("SELECT * FROM depeg_events ORDER BY id");
    const before = stmt.all();
    expect(await readJsonResponse(await runAudit(db, query), status)).toMatchObject(result);
    expect(stmt.all()).toEqual(before);
  });

  it.each([
    { label: "null envelope", body: null, rejected: 0 },
    { label: "missing prices", body: {}, rejected: 0 },
    { label: "non-array prices", body: { prices: {} }, rejected: 0 },
    { label: "wrong range", body: { prices: [[0, 1], [0, 0.97], [0, 1.02]] }, rejected: 3 },
    { label: "seconds instead of milliseconds", body: { prices: [[day + 3600, 1]] }, rejected: 1 },
    { label: "invalid clocks and tuples", body: { prices: [[null, 1], ["invalid", 1], [-1, 1], [Number.MAX_SAFE_INTEGER + 1, 1], [(day + 3600) * 1000 + 0.5, 1], null, [day * 1000]] }, rejected: 7 },
    { label: "just outside inclusive bounds", body: { prices: [[day * 1000 - 1, 1], [(day + 10800) * 1000 + 1, 1]] }, rejected: 2 },
  ])("retains prior provenance and PSI for $label", async ({ body, rejected }) => {
    const { sqlite, db, event } = await setup();
    const original = readPsiDay(sqlite, day);
    fetchWithRetryMock.mockImplementation(async () => jsonRes(body));
    const result = await auditEvents(db, auditInput([event], 0, false));
    expect(result).toMatchObject({
      auditedEvents: [expect.objectContaining({ verdict: "error", cgMaxBps: null })],
      rejectedByTimestampCount: rejected, rejectedByValidationCount: 0, falsePositivesFound: 0, upstreamReachable: false,
    });
    expect(readVerdict(sqlite)).toMatchObject({ audit_verdict: "confirmed" });
    expect(readPsiDay(sqlite, day)).toEqual(original);
  });

  it.each([
    { price: 1, verdict: "false_positive", bps: 0 },
    { price: 0.97, verdict: "confirmed", bps: 300 },
    { price: 1.02, verdict: "disputed", bps: 200 },
  ])("admits inclusive in-window samples at $price with $verdict verdict", async ({ price, verdict, bps }) => {
    const event = makeAuditEvent({ started_at: day + 3600, ended_at: day + 7200, direction: "below" });
    fetchWithRetryMock.mockImplementation(async () => jsonRes({ prices: [[day * 1000 - 1, 0.9], [day * 1000, price], [(day + 10800) * 1000, price]] }));
    const result = await runCoinGeckoAuditBatch(mockD1([]), [event], "cg-test-key");
    expect(result.outcomes[0]).toMatchObject({
      auditedEvent: { verdict, cgMaxBps: bps }, provenanceVerdict: verdict,
      rejectedByTimestampCount: 1, rejectedByValidationCount: 0, upstreamError: false,
    });
  });

  it("excludes invalidated events and restores confirmed events in the same provenance-plus-PSI commit", async () => {
    const { sqlite, db } = await setup();
    const original = readPsiDay(sqlite, day);
    expect(JSON.parse(original.input_snapshot).depegCount).toBe(1);
    const run = async () => readJsonResponse(await runAudit(db, "min-supply=0", "cg-test-key"), 200) as Promise<{ daysRecomputed: number }>;
    setCgPrice(1);
    expect((await run()).daysRecomputed).toBe(1);
    expect(readVerdict(sqlite)).toMatchObject({ audit_verdict: "false_positive" });
    const excluded = readPsiDay(sqlite, day);
    expect(JSON.parse(excluded.input_snapshot).depegCount).toBe(0);
    expect(JSON.parse(excluded.components)).toMatchObject({ severity: 0, breadth: 0 });
    expect(excluded.score).toBeGreaterThan(original.score);
    setCgPrice(0.97);
    expect((await run()).daysRecomputed).toBe(1);
    expect(readVerdict(sqlite)).toMatchObject({ audit_verdict: "confirmed" });
    expect(readPsiDay(sqlite, day)).toEqual(original);
  });

  it("rolls provenance and PSI back together when the downstream insert fails", async () => {
    const { sqlite, db } = await setup();
    const original = readPsiDay(sqlite, day);
    sqlite.exec("CREATE TRIGGER fail_psi_repair BEFORE INSERT ON stability_index BEGIN SELECT RAISE(ABORT, 'forced PSI write failure'); END");
    setCgPrice(1);
    const response = await auditTrusted(db, auditReq("?min-supply=0"), "cg-test-key");
    expect(response.status).toBe(500);
    expect(readVerdict(sqlite)).toMatchObject({ audit_verdict: "confirmed" });
    expect(readPsiDay(sqlite, day)).toEqual(original);
  });
});

const PSI_DAY = Math.floor(new Date("2026-03-05T00:00:00Z").getTime() / 1000);

async function backfill(db: D1Database, startDay: number, endDay: number) {
  const request = makeApiRequest(`/api/backfill-stability-index?startDay=${startDay}&endDay=${endDay}`, { method: "POST", adminKey: "secret" });
  const response = await handleBackfillStabilityIndex({ db, request, url: new URL(request.url) });
  expect(response.status).toBe(200);
  return response.json();
}

function seedSupply(sqlite: DatabaseSync, day: number, mcap: number): void {
  for (const [snapshotDate, circulating] of [[day, mcap], [day - 7 * DAY_SECONDS, mcap * 1.1]] as const) {
    sqlite.prepare("INSERT INTO supply_history (stablecoin_id, snapshot_date, circulating_usd, price) VALUES (?, ?, ?, ?)").run("dai-makerdao", snapshotDate, circulating, 1);
  }
  seedPsiDews(sqlite, [{ stablecoin_id: "dai-makerdao", snapshot_date: day, band: "CALM" }]);
}

describe("buildRecomputeStabilityStatements", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-03-06T12:00:00Z")); });
  afterEach(() => vi.useRealTimers());

  it("leaves exactly one stability_index row per day when the recompute batch replays", async () => {
    const { sqlite, db } = fixtures.open();
    seedSupply(sqlite, PSI_DAY, 100_000_000_000);
    for (let i = 0; i < 2; i++) await db.batch((await buildRecomputeStabilityStatements(db, new Set([PSI_DAY]), [])).statements);
    expect(sqlite.prepare("SELECT computed_at FROM stability_index WHERE computed_at = ?").all(PSI_DAY)).toHaveLength(1);
  });

  it.each(["dews-archive-unavailable", "trend-inputs-unavailable"])("retains an accepted audit-repair day when %s", async (reason) => {
    const { sqlite, db } = fixtures.open();
    seedSupply(sqlite, PSI_DAY, 100e9);
    await db.batch((await buildRecomputeStabilityStatements(db, new Set([PSI_DAY]), [])).statements);
    const accepted = readPsiDay(sqlite, PSI_DAY);
    if (reason === "dews-archive-unavailable") sqlite.exec("DELETE FROM stress_signal_history");
    else sqlite.prepare("DELETE FROM supply_history WHERE snapshot_date < ?").run(PSI_DAY);
    const held = await buildRecomputeStabilityStatements(db, new Set([PSI_DAY]), []);
    expect(held).toMatchObject({ daysRecomputed: 0, statements: [] });
    expect(held.unavailableDays).toEqual([{ day: PSI_DAY, reason, trendUnavailableIds: expect.any(Array) }]);
    expect(readPsiDay(sqlite, PSI_DAY)).toEqual(accepted);
  });

  it("matches bounded backfill with daily-price, ALERT archive and native-domain evidence", async () => {
    const { sqlite, db } = fixtures.open();
    seedPsiSupply(sqlite, [PSI_DAY - 7 * DAY_SECONDS, PSI_DAY].flatMap((snapshot_date) => [
      { stablecoin_id: "usdt-tether", snapshot_date, circulating_usd: 100e9, price: 1 },
      { stablecoin_id: "usdc-circle", snapshot_date, circulating_usd: 1e9, price: 0.995, price_observed_at: snapshot_date + 3600 },
      { stablecoin_id: "eurc-circle", snapshot_date, circulating_usd: 1e9, price: 1.08 },
    ]));
    seedPsiDews(sqlite, [{ stablecoin_id: "usdt-tether", snapshot_date: PSI_DAY, band: "ALERT" }]);
    seedPsiEvent(sqlite, makeAuditEvent({ id: 1, stablecoin_id: "usdc-circle", symbol: "USDC", peak_deviation_bps: -1000, started_at: PSI_DAY - 2 * DAY_SECONDS, ended_at: PSI_DAY + DAY_SECONDS - 1800, start_price: 0.9, peak_price: 0.9, source: "backfill" }));
    seedPsiEvent(sqlite, makeAuditEvent({ id: 2, stablecoin_id: "eurc-circle", symbol: "EURC", peg_type: "peggedEUR", peg_reference: 1, peak_deviation_bps: -200, source: "backfill", started_at: PSI_DAY + DAY_SECONDS - 3600, ended_at: PSI_DAY + DAY_SECONDS - 1800, start_price: 0.98, recovery_price: 0.985 }));
    sqlite.prepare("INSERT INTO depeg_event_provenance (event_id, source_kind, quote_mode, audit_verdict, created_at, updated_at) VALUES (2, 'backfill', 'native-peg', 'confirmed', ?, ?)").run(PSI_DAY, PSI_DAY);
    const recompute = await buildRecomputeStabilityStatements(db, new Set([PSI_DAY]), await loadPsiEligibleDepegEvents(db));
    expect(recompute.daysRecomputed).toBe(1);
    await db.batch(recompute.statements);
    const auditDay = readPsiDay(sqlite, PSI_DAY);
    expect(JSON.parse(auditDay.input_snapshot)).toMatchObject({
      depegCount: 2, historicalPriceCoverageCount: 2, peakDeviationFallbackCount: 0,
      dewsStressBreadth: 15, dewsArchiveRowCount: 1, dewsArchiveSnapshotDate: PSI_DAY, stressBreadthIncluded: true,
    });
    expect(JSON.parse(auditDay.components).stressBreadth).toBe(5);
    await backfill(db, PSI_DAY, PSI_DAY);
    expect(readPsiDay(sqlite, PSI_DAY)).toEqual(auditDay);
  });

  it("keeps sparse capitalization weights independent of the replay window with an exact trend pair", async () => {
    const fixture = () => {
      const { sqlite, db } = fixtures.open();
      seedPsiSupply(sqlite, [
        { stablecoin_id: "usdt-tether", snapshot_date: PSI_DAY - 8 * DAY_SECONDS, circulating_usd: 100e9, price: 1 },
        { stablecoin_id: "usdc-circle", snapshot_date: PSI_DAY - 14 * DAY_SECONDS, circulating_usd: 1e9, price: 0.995 },
        { stablecoin_id: "dai-makerdao", snapshot_date: PSI_DAY - 21 * DAY_SECONDS, circulating_usd: 3e9, price: 1 },
        { stablecoin_id: "dai-makerdao", snapshot_date: PSI_DAY - 7 * DAY_SECONDS, circulating_usd: 3e9, price: 1 },
        { stablecoin_id: "dai-makerdao", snapshot_date: PSI_DAY, circulating_usd: 3e9, price: 1 },
      ]);
      seedPsiDews(sqlite, [PSI_DAY - DAY_SECONDS, PSI_DAY].map((snapshot_date) => ({ stablecoin_id: "usdt-tether", snapshot_date, band: "CALM" })));
      seedPsiEvent(sqlite, makeAuditEvent({ id: 1, stablecoin_id: "usdc-circle", started_at: PSI_DAY, start_price: 0.995, ended_at: null, peak_deviation_bps: -1000, source: "backfill" }));
      return { sqlite, db };
    };
    const [narrow, wide] = [fixture(), fixture()];
    await backfill(narrow.db, PSI_DAY, PSI_DAY);
    await backfill(wide.db, PSI_DAY - DAY_SECONDS, PSI_DAY);
    expect(readPsiDay(narrow.sqlite, PSI_DAY)).toEqual(readPsiDay(wide.sqlite, PSI_DAY));
    expect(JSON.parse(readPsiDay(narrow.sqlite, PSI_DAY).input_snapshot)).toMatchObject({ totalMcapUsd: 104e9, mcap7dChangePct: 0 });
  });
});
