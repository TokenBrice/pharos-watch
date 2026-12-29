import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { URL as NodeURL } from "node:url";
import { prepareDepegLedgerManifest } from "../../../scripts/prepare-depeg-ledger-manifest";
import { DEPEG_LEDGER_MANIFEST_KEY } from "@shared/types/depeg-event-projection";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { sha256Hex } from "../../lib/hash";
import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { DepegEventsResponseSchema, type DepegEventsResponse } from "@shared/types/peg";
import { afterEach, describe, it, expect, vi } from "vitest";
import { mockD1, type MockD1Database, type MockTableConfig, findD1HistoryEntry } from "@shared/test-utils/mock-d1";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { makeDepegRow } from "../../test-helpers/__shared/fixtures";
import { registerStablecoinParameterContract } from "../../test-helpers/__shared/endpoint-contracts";
import { handleDepegEvents } from "../depeg-events";
import { makeClockedCurveNavPayload, expectNoStore, queryRows } from "./p4-route-response.test-support";
import { DEPEG_PENDING_EXPIRY_SEC, DEPEG_PENDING_EXTENDED_EXPIRY_SEC, DEPEG_PENDING_SEVERE_EXPIRY_SEC, DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => {
  vi.useRealTimers();
  fixtures.closeAll();
});

function depegEventsUrl(query = "") {
  return new URL(`https://x/api/depeg-events${query}`);
}

function insertRow(sqlite: DatabaseSync, table: string, row: Record<string, SQLInputValue>) {
  const columns = Object.keys(row);
  sqlite.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...Object.values(row));
}

/** Insert one ledger row; schema defaults leave it live and open. */
const insertEvent = (sqlite: DatabaseSync, row: { id: number } & Record<string, SQLInputValue>) => insertRow(sqlite, "depeg_events", {
  stablecoin_id: "usdt-tether", symbol: "USDT", peg_type: "peggedUSD", direction: "below", peg_reference: 1, ...row,
});

const ddrKey = (digit: string) => `ddr2:${digit.repeat(32)}`;
type EventPointer = readonly [eventId: number, startedAt: number];

/** Insert one incident after its links, which the current-link guard trigger requires. */
function insertIncident(sqlite: DatabaseSync, key: string, { coin, links, first, current, peak, direction = "below", supersededBy }: {
  coin: readonly [stablecoinId: string, pegCurrency: string]; links: Iterable<number>; first: EventPointer; current: EventPointer;
  peak: number; direction?: string; supersededBy?: string;
}) {
  for (const eventId of links) {
    insertRow(sqlite, "depeg_resolver_incident_event_links", { incident_key: key, event_id: eventId, relation: "observed", linked_at: 1_700_000_000 });
  }
  insertRow(sqlite, "depeg_resolver_incidents", {
    incident_key: key, stablecoin_id: coin[0], peg_currency: coin[1], direction,
    first_event_id: first[0], current_event_id: current[0], first_started_at: first[1], current_started_at: current[1],
    first_observed_peak_bucket_bps: peak, source_fingerprint: "a".repeat(64), created_at: 1_700_000_000, updated_at: 1_700_000_000,
    ...(supersededBy ? { incident_state: "superseded", superseded_by_incident_key: supersededBy } : {}),
  });
}

const pendingRow = (nowSec: number, id: number, reason: string) => ({
  id, stablecoin_id: "usdt-tether", symbol: "USDT", peg_type: "peggedUSD", direction: "below",
  first_seen_bps: -180, first_seen_at: nowSec - 600, first_price: 0.982,
  last_seen_bps: -240, last_seen_at: nowSec - 120, last_price: 0.976,
  peak_seen_bps: -310, peak_price: 0.969, peg_reference: 1, reason, updated_at: nowSec - 120,
});

async function expectProjectionUnavailable(response: Response, reason: string) {
  expect(await readJsonResponse(response, 503)).toEqual({ error: "Canonical incident history unavailable", reason });
  expectNoStore(response);
}

async function readDepegPage(response: Response | Promise<Response>) {
  return DepegEventsResponseSchema.parse(await readJsonResponse(await response, 200));
}

describe("handleDepegEvents", () => {
  const row = makeDepegRow();
  const call = (db: D1Database, q = "", lane?: "public-api" | "site-api" | null) =>
    handleDepegEvents(db, depegEventsUrl(q), lane);
  const readPage = async (db: D1Database, query = "") =>
    readJsonResponse<DepegEventsResponse>(await call(db, query), 200);

  function mockEvents(rows: Record<string, unknown>[], total: number | null, extra: MockTableConfig[] = []) {
    return mockD1([
      queryRows("pharos:depeg-event-projection:active-incidents"),
      ...(total === null ? [] : [queryRows("pharos:depeg-events:count", [{ total }])]),
      { match: "depeg_events", rows },
      ...extra,
    ]);
  }

  it("returns dependency unavailability rather than raw history when incident projection fails", async () => {
    const db = mockD1([
      { match: "pharos:depeg-event-projection:active-incidents", rows: [], throwError: new Error("projection read timed out") },
      queryRows("pharos:depeg-events:count", [{ total: 2 }]),
      queryRows("depeg_events", [row, { ...row, id: 2 }]),
    ]);
    const res = await call(db);
    await expectProjectionUnavailable(res, "incident-projection-read-failed");
  });

  it.each([
    { current_event_id: null }, { first_started_at: null }, { first_start_price: "0.97" },
    { first_peg_reference: -1 }, { constituent_event_count: 0 }, { constituent_event_count: 1.5 }, { incident_peak_json: "{}" },
  ].map((invalid) => ({
    current_event_id: 2, first_started_at: 1_700_000_000, first_start_price: 0.97,
    first_peg_reference: 1, constituent_event_count: 2, incident_peak_json: null, ...invalid,
  })))("withholds raw history when an incident projection row is malformed: %j", async (projection) => {
    const db = mockD1([
      queryRows("pharos:depeg-event-projection:active-incidents", [{ references_valid: 1, ...projection }]),
      queryRows("pharos:depeg-events:count", [{ total: 0 }]),
      queryRows("pharos:depeg-events:page"),
    ]);
    const res = await call(db);
    await expectProjectionUnavailable(res, "incident-projection-invalid");
  });

  it("keeps a successful empty incident projection readable", async () => {
    const body = await readPage(mockEvents([row], 1));
    expect(body.total).toBe(1);
    expect(body.events).toHaveLength(1);
  });

  it("marks a row whose coin left the catalog as retired and leaves catalog rows unmarked", async () => {
    const db = mockEvents([
      makeDepegRow({ id: 1, stablecoin_id: "bean-beanstalk", symbol: "BEAN" }),
      makeDepegRow({ id: 2, stablecoin_id: "usdt-tether", symbol: "USDT" }),
    ], 2);
    const body = await readDepegPage(call(db));
    const byId = new Map(body.events.map((event) => [event.id, event]));
    expect(byId.get(1)?.retired).toBe(true);
    expect(byId.get(2)).not.toHaveProperty("retired");
  });

  function seedIncident(firstId: number, currentId: number, eventIds: number[], linkIds = [firstId, currentId],
    [stablecoinId, symbol, pegCurrency] = ["usdt-tether", "USDT", "USD"], start = 1_700_000_000) {
    const { sqlite, db } = fixtures.open();
    const key = ddrKey("a");
    for (const id of eventIds) {
      insertEvent(sqlite, { id, stablecoin_id: stablecoinId, symbol, peg_type: `pegged${pegCurrency}`, peak_deviation_bps: 300,
        started_at: start + (id - firstId) * 1_000, start_price: id === firstId ? 0.97 : 0.96 });
    }
    // Seed unsealed dangling pointers directly: no duplicate-deletion trigger or disabled seal guard.
    insertIncident(sqlite, key, { coin: [stablecoinId, pegCurrency], links: new Set(linkIds), first: [firstId, start], current: [currentId, start + 1_000], peak: 300 });
    return { sqlite, db, key };
  }

  it("unions admitted member intervals, preserves the stored close, and applies reviewed exclusions to the family", async () => {
    const { sqlite, db } = seedIncident(101, 102, [101, 102]);
    const start = 1_700_000_000;
    const update = sqlite.prepare("UPDATE depeg_events SET admitted_coverage_json = ?, disposition = 'admitted-coverage' WHERE id = ?");
    const first = { fromSec: start + 1, toSec: start + 50 }, last = { fromSec: start + 1000, toSec: start + 1050 };
    update.run(JSON.stringify([first]), 101);
    update.run(JSON.stringify([last]), 102);
    sqlite.exec("UPDATE depeg_events SET peak_deviation_bps = CASE id WHEN 101 THEN -960 ELSE -437 END");
    sqlite.prepare("UPDATE depeg_events SET ended_at = ?, recovery_price = 1 WHERE id = 102").run(start + 1200);
    const readEvent = async () => (await readPage(db)).events[0];
    expect(await readEvent()).toMatchObject({ id: 102, startedAt: start, endedAt: start + 1200, peakDeviationBps: -960, analyticRecoveryAt: null, admittedCoverage: [first, last] });
    sqlite.prepare("UPDATE depeg_events SET admitted_coverage_json = '[]', disposition = 'repaired' WHERE id = 101").run();
    expect(await readEvent()).toMatchObject({ id: 102, endedAt: start + 1200, peakDeviationBps: -437, admittedCoverage: [], provenance: { pegScoreEligible: false } });
  });

  it("excludes only disputed constituents from a reviewed dispute's worst peak", async () => {
    const { sqlite, db } = fixtures.open(), start = 1_780_000_000;
    for (const [id, peak, endedAt] of [[101, -293, start + 500], [102, -396, start + 900], [103, -960, start + 1400], [104, -437, null]] as const) {
      insertEvent(sqlite, { id, stablecoin_id: "audd-novatti", symbol: "AUDD", peg_type: "peggedAUD", peak_deviation_bps: peak,
        started_at: start + (id - 101) * 100, ended_at: endedAt, start_price: 0.65 });
    }
    insertIncident(sqlite, ddrKey("e"), { coin: ["audd-novatti", "AUD"], links: [101, 102, 103, 104], first: [101, start], current: [104, start + 300], peak: 293 });
    sqlite.exec("UPDATE depeg_events SET peak_price = 0.60568, peak_peg_reference = 0.67, peak_quote_domain = 'usd' WHERE id = 103");
    const readEvent = async () => (await readDepegPage(call(db, "?stablecoin=audd-novatti&active=true"))).events[0]!;
    const markDisputed = sqlite.prepare("INSERT INTO depeg_event_provenance (event_id, source_kind, audit_verdict, created_at, updated_at) VALUES (?, 'live', 'disputed', 1780000200, 1780000200)");
    markDisputed.run(101);
    expect(await readEvent()).toMatchObject({
      id: 104, startedAt: start, constituentEventCount: 4, peakDeviationBps: -960, peakPrice: 0.60568, peakPegReference: 0.67,
      peakQuoteDomain: "usd", onsetFragmentPeakBps: -293, currentFragmentPeakBps: -437, admittedCoverage: [], provenance: { pegScoreEligible: false },
    });
    sqlite.exec("DELETE FROM depeg_event_provenance; UPDATE depeg_events SET peak_deviation_bps = -500 WHERE id = 102");
    markDisputed.run(103);
    expect(await readEvent()).toMatchObject({ id: 104, peakDeviationBps: -500, currentFragmentPeakBps: -437, admittedCoverage: [] });
    sqlite.exec("DELETE FROM depeg_event_provenance");
    markDisputed.run(104);
    const currentDisputed = await readEvent();
    expect(currentDisputed).toMatchObject({ id: 104, peakDeviationBps: -437, admittedCoverage: [], provenance: { pegScoreEligible: false } });
    expect(currentDisputed).not.toHaveProperty("currentFragmentPeakBps");
    sqlite.exec("DELETE FROM depeg_event_provenance");
    expect(await readEvent()).toMatchObject({ id: 104, peakDeviationBps: -960, peakPrice: 0.60568, currentFragmentPeakBps: -437 });
  });

  it("keeps the peer median outside the fiat conversion field and retains a reviewed BRZ peak", async () => {
    const reference = 0.2, price = 0.24;
    const sample = { basis: "peer-relative", observedAt: 1_700_000_100, price, pegReference: reference, bps: 2000 };
    const response = await call(mockEvents([{
      ...makeDepegRow({ id: 89170, stablecoin_id: "brz-transfero", symbol: "BRZ", peg_type: "peggedREAL", direction: "above",
        started_at: sample.observedAt, start_price: price, peg_reference: reference, peak_deviation_bps: 2000, peak_price: price }),
      peak_peg_reference: reference, peak_quote_domain: "usd", peer_basis_json: JSON.stringify({ onset: sample, peak: sample }),
    }], 1));
    const event = (await readJsonResponse(response, 200) as DepegEventsResponse).events[0];
    expect(event).toMatchObject({ peakPrice: price, onsetBasis: "peer-relative", peakBasis: "peer-relative", peakPeerMedianUsd: reference, peakReview: "unverified" });
    expect(event).not.toHaveProperty("peakPegReference");
  });

  it("pins exact full-ledger pages to the source manifest and refuses same-count revisions", async () => {
    const { db, sqlite } = fixtures.open();
    sqlite.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 1001)
      INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, start_price, peg_reference)
      SELECT n, 'usdt-tether', 'USDT', 'peggedUSD', 'below', -200, 1700000000 + n, 0.98, 1 FROM ids`);
    const url = depegEventsUrl("?limit=1000");
    type Page = { events: unknown[]; total: number; nextCursor: string | null };
    const first = (await (await handleDepegEvents(db, url)).json()) as Page;
    url.searchParams.set("ledgerGeneration", "latest");
    expect(await (await handleDepegEvents(db, url)).json()).toMatchObject({ reason: "ledger-manifest-unavailable" });
    const directory = mkdtempSync(join(tmpdir(), "pharos-ledger-test-")), path = join(directory, "export.sqlite");
    let prepared: Awaited<ReturnType<typeof prepareDepegLedgerManifest>>;
    try {
      sqlite.prepare("VACUUM INTO ?").run(path);
      const receipt = { version: 1, scope: "whole-public-depeg-ledger", snapshotSha256: await sha256Hex(readFileSync(path)),
        coveredFromSec: 1_700_000_000, coveredThroughSec: 1_700_100_000, attestedAtSec: 1_700_200_000,
        attestedBy: "fixture source", coverageEvidenceRef: "source-coverage-fixture" };
      await expect(prepareDepegLedgerManifest(path, { ...receipt, snapshotSha256: "0".repeat(64) })).rejects.toThrow("SHA-256");
      await expect(prepareDepegLedgerManifest(path, { ...receipt, coveredFromSec: undefined })).rejects.toThrow();
      prepared = await prepareDepegLedgerManifest(path, receipt);
      expect(await sha256Hex(readFileSync(path))).toBe(receipt.snapshotSha256);
    } finally { rmSync(directory, { recursive: true, force: true }); }
    const { manifest } = prepared;
    sqlite.exec(prepared.sql);
    const generation = await sha256Hex(stableJsonStringifyV1(manifest));
    const ledgerProof = { generation, coveredFromSec: manifest.coveredFromSec, coveredThroughSec: manifest.coveredThroughSec };
    expect(await (await handleDepegEvents(db, url)).json()).toMatchObject({ ledgerProof, nextCursor: first.nextCursor });
    url.searchParams.set("ledgerGeneration", generation);
    url.searchParams.set("cursor", first.nextCursor!);
    expect(await (await handleDepegEvents(db, url)).json()).toMatchObject({ ledgerProof, nextCursor: null });
    sqlite.prepare("UPDATE depeg_events SET peak_deviation_bps = -500 WHERE id = 1").run();
    expect(await readJsonResponse(await handleDepegEvents(db, url), 409)).toMatchObject({ reason: "ledger-page-changed" });
    sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(JSON.stringify({ ...manifest, coveredThroughSec: manifest.coveredThroughSec - 1 }), DEPEG_LEDGER_MANIFEST_KEY);
    expect(await readJsonResponse(await handleDepegEvents(db, url), 409)).toMatchObject({ reason: "ledger-generation-changed" });
  });

  it.each([
    { name: "first event", first: 101, current: 102, events: [102], links: [101, 102] },
    { name: "current event", first: 101, current: 102, events: [101], links: [101, 102] },
    { name: "singleton event", first: 101, current: 101, events: [], links: [101] },
    { name: "constituent event", first: 101, current: 102, events: [101, 102], links: [101, 102, 103] },
    { name: "first membership", first: 101, current: 102, events: [101, 102], links: [102] },
  ])("returns named 503 for dangling $name references in migrated SQLite", async ({ first, current, events, links }) => {
    const { db } = seedIncident(first, current, events, links);
    for (const query of ["?active=true", "?active=true&stablecoin=usdt-tether"]) {
      const res = await call(db, query);
      await expectProjectionUnavailable(res, "incident-projection-dangling-reference");
    }
  });

  it.each([101, 102])("publishes valid canonical cohorts with current event %s in migrated SQLite", async (current) => {
    const { db } = seedIncident(101, current, current === 101 ? [101] : [101, 102]);
    const body = await readPage(db, "?active=true&stablecoin=usdt-tether");
    expect(body.total).toBe(1);
    expect(body.events).toEqual([expect.objectContaining({ id: current, startedAt: 1_700_000_000, startPrice: 0.97, constituentEventCount: current === 101 ? 1 : 2 })]);
  });

  it.each([
    { label: "live native heuristic", source: "live", quoteMode: null },
    { label: "backfilled native provenance", source: "backfill", quoteMode: "native-peg" },
  ])("keeps each observation in its own quote domain ($label)", async ({ source, quoteMode }) => {
    const { sqlite, db } = fixtures.open();
    const pht = { stablecoin_id: "pht-pht", symbol: "PHT", peg_type: "peggedPHP" };
    insertEvent(sqlite, { ...pht, id: 101, peak_deviation_bps: -400, started_at: 1_700_000_000, start_price: 0.0162, peak_price: 0.01584,
      peg_reference: 0.016472576, peak_peg_reference: 0.0165, peak_quote_domain: "usd" });
    insertEvent(sqlite, { ...pht, id: 102, peak_deviation_bps: -159, started_at: 1_700_001_000, start_price: 0.9844, peak_price: 0.9841, source });
    if (quoteMode != null) sqlite.prepare("INSERT INTO depeg_event_provenance (event_id, source_kind, quote_mode, public_json, created_at, updated_at) VALUES (102, 'backfill', ?, ?, 1700001000, 1700001000)").run(quoteMode, JSON.stringify({ quoteMode }));
    insertIncident(sqlite, ddrKey("c"), { coin: ["pht-pht", "PHP"], links: [101, 102], first: [101, 1_700_000_000], current: [102, 1_700_001_000], peak: 400 });
    const body = await readPage(db, "?active=true&stablecoin=pht-pht");
    expect(body.total).toBe(1);
    expect(body.events).toEqual([expect.objectContaining({
      id: 102, startedAt: 1_700_000_000, startPrice: 0.9844, pegReference: 1, peakDeviationBps: -400,
      peakPrice: 0.01584, peakPegReference: 0.0165, peakQuoteDomain: "usd", constituentEventCount: 2,
    })]);
  });

  it("keeps canonical active identity distinct from closed same-coin episodes", async () => {
    const { sqlite, db } = seedIncident(101, 102, [101, 102]);
    for (const [id, reason] of [[103, "recovered-primary"], [104, "coverage-lost-supply"], [105, "superseded-direction"]] as const) {
      insertEvent(sqlite, { id, peak_deviation_bps: 300, started_at: 1_699_990_000 + id, ended_at: 1_699_991_000, start_price: .97,
        recovery_price: reason === "recovered-primary" ? 1 : null, close_reason: reason });
    }
    const body = await readDepegPage(call(db, "?active=true&includeTotal=false&limit=1"));
    expect(body.events.map(({ id }) => id)).toEqual([102]);
    expect(body.events[0]).toMatchObject({ startedAt: 1_700_000_000, constituentEventCount: 2, endedAt: null });
    expect(body.events[0]).not.toHaveProperty("constituentEventIds");
    expect(body.nextCursor).toBeNull();
  });

  it("publishes a genuinely empty active cohort in migrated SQLite", async () => {
    expect(await readJsonResponse(await call(fixtures.open().db, "?active=true"), 200)).toMatchObject({ events: [], total: 0 });
  });

  it.each([true, false])("pages interleaved public onsets with stable ties and methodology asOf (includeTotal=%s)", async (includeTotal) => {
    const { sqlite, db } = seedIncident(101, 102, [101, 102]);
    for (const [id, onset] of [[103, 1_700_000_500], [104, 1_700_000_000], [105, 1_699_999_000]]) {
      insertEvent(sqlite, { id, peak_deviation_bps: 200, started_at: onset, start_price: .98, source: id === 104 ? "backfill" : "live" });
    }
    for (const filter of ["", "&stablecoin=usdt-tether&active=true"]) {
      let cursor: string | null = null;
      const ids: number[] = [];
      for (const [id, onset] of [[103, 1_700_000_500], [104, 1_700_000_000], [102, 1_700_000_000], [105, 1_699_999_000]]) {
        const body = await readDepegPage(call(db, `?limit=1&includeTotal=${includeTotal}${filter}${cursor ? `&cursor=${cursor}` : ""}`));
        expect(body.events.map((event) => event.id)).toEqual([id]);
        expect(body.events[0]?.startedAt).toBe(onset);
        expect(body.methodology?.asOf).toBe(onset);
        expect(body.totalExact).toBe(includeTotal);
        expect(body.total).toBe(includeTotal ? 4 : id === 105 ? 1 : 2);
        if (body.nextCursor) expect(JSON.parse(atob(body.nextCursor))).toEqual({ v: 2, values: [onset, id] });
        if (id === 102) expect(body.events[0]?.constituentEventCount).toBe(2);
        ids.push(body.events[0]!.id);
        cursor = body.nextCursor ?? null;
        expect(cursor === null).toBe(id === 105);
      }
      expect(ids).toEqual([103, 104, 102, 105]);
      const offsetBody = await readDepegPage(call(db, `?limit=1&offset=2&includeTotal=${includeTotal}${filter}`));
      expect(offsetBody.events[0]?.id).toBe(102);
      expect(offsetBody.total).toBe(4);
    }
  });

  it.each([
    { includeTotal: true, nextId: 103 }, { includeTotal: false, nextId: 103 },
    { includeTotal: true, nextId: 999 }, { includeTotal: false, nextId: 999 },
  ])("keeps pointer advance coherent or fails closed (includeTotal=$includeTotal, current=$nextId)", async ({ includeTotal, nextId }) => {
    const { sqlite, key } = seedIncident(101, 102, [101, 102, 103], [101, 102, 103]);
    let advanced = false;
    const advance = () => {
      if (advanced) return;
      sqlite.exec("BEGIN IMMEDIATE");
      sqlite.prepare("INSERT OR IGNORE INTO depeg_resolver_incident_event_links (incident_key, event_id, relation, linked_at) VALUES (?, ?, 'observed', 1700002000)").run(key, nextId);
      sqlite.prepare("UPDATE depeg_resolver_incidents SET current_event_id = ?, current_started_at = 1700002000 WHERE incident_key = ?").run(nextId, key);
      sqlite.exec("COMMIT");
      advanced = true;
    };
    const executed: string[] = [];
    const db = createSqliteD1(sqlite, { onAll: (sql) => { if (sql.includes("pharos:depeg-event-projection:active-incidents")) advance(); }, onRun: (sql) => { executed.push(sql); } });
    const batch = db.batch.bind(db);
    const batchSpy = vi.spyOn(db, "batch").mockImplementation((statements) => { expect(statements).toHaveLength(includeTotal ? 4 : 2); advance(); return batch(statements); });
    const res = await call(db, `?active=true&includeTotal=${includeTotal}`);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(executed.map((sql) => sql.match(/pharos:[\w:-]+/)?.[0])).toEqual([
      "pharos:depeg-event-projection:active-incidents",
      ...(includeTotal ? ["pharos:depeg-events:count-summary", "pharos:depeg-events:count"] : []),
      "pharos:depeg-events:page",
    ]);
    expect(advanced).toBe(true);
    if (nextId === 999) {
      await expectProjectionUnavailable(res, "incident-projection-dangling-reference");
    } else {
      const body = await readDepegPage(res);
      expect(body.events).toEqual([expect.objectContaining({ id: 103, startedAt: 1_700_000_000, startPrice: .97, constituentEventCount: 3 })]);
      expect(body.total).toBe(1);
      expect(body.methodology?.asOf).toBe(1_700_000_000);
    }
  });

  it("exposes closeReason for terminal depeg rows", async () => {
    const db = mockEvents([makeDepegRow({ ended_at: 1_800_000_000, recovery_price: null, close_reason: "coverage-lost-supply" })], 1);
    expect(DepegEventsResponseSchema.parse(await (await call(db)).json()).events[0]?.closeReason).toBe("coverage-lost-supply");
  });

  it("maps optional provenance JSON while preserving legacy rows", async () => {
    const db = mockEvents([
      { ...row, provenance_json: JSON.stringify({ sourceKind: "market", replayRunId: "run-1", confidenceTier: "medium", auditVerdict: "confirmed" }) },
      { ...row, id: 2 },
    ], 2);
    const body = (await (await call(db)).json()) as DepegEventsResponse;
    expect(body.events[0]?.provenance).toMatchObject({ sourceKind: "market", replayRunId: "run-1", confidenceTier: "medium", auditVerdict: "confirmed" });
    expect(body.events[1]?.provenance).toBeNull();
  });

  it("returns 200 with empty results when no data", async () => {
    const body = await readPage(mockEvents([], 0));
    expect(body.events).toHaveLength(0);
    expect(body.total).toBe(0);
  });

  registerStablecoinParameterContract({ name: "depeg events", path: "/api/depeg-events", invoke: handleDepegEvents, cases: [{ kind: "unknown", stablecoin: "<script>" }] });

  it("filters active events", async () => {
    const db = mockEvents([makeDepegRow({ ended_at: null })], 1);
    const body = await readPage(db, "?active=true");
    expect(body.events).toHaveLength(1);
    expect(body.total).toBe(1);
    expect(findD1HistoryEntry(db, "pharos:depeg-events:page")?.sql).toContain("ended_at IS NULL");
  });

  it("rejects malformed active booleans instead of silently treating them as false", async () => {
    const res = await call(mockD1([]), "?active=yes");
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Invalid active: must be true or false" });
  });

  const apxUsd = { stablecoin_id: "apxusd-apyx", symbol: "apxUSD", peak_deviation_bps: 635 };
  const apxCoin = ["apxusd-apyx", "USD"] as const;

  it("counts a superseded alias's linked rows in the projected public incident", async () => {
    const { sqlite, db } = fixtures.open(), canonicalKey = ddrKey("a"), aliasKey = ddrKey("b");
    insertEvent(sqlite, { ...apxUsd, id: 90089, started_at: 1_780_671_044, ended_at: 1_781_624_981, start_price: 0.9365 });
    insertEvent(sqlite, { ...apxUsd, id: 90203, started_at: 1_781_632_159, start_price: 0.94 });
    const canonical = [90089, 1_780_671_044] as const, alias = [90203, 1_781_632_159] as const;
    insertIncident(sqlite, canonicalKey, { coin: apxCoin, links: [90089], first: canonical, current: canonical, peak: 635 });
    insertIncident(sqlite, aliasKey, { coin: apxCoin, links: [90203], first: alias, current: alias, peak: 635, supersededBy: canonicalKey });
    const body = await readPage(db, "?stablecoin=apxusd-apyx&includeTotal=false");
    expect(body.events).toEqual([expect.objectContaining({ id: 90203, startedAt: 1_780_671_044, constituentEventCount: 2 })]);
  });

  it("excludes a superseded alias's non-current links from the public incident page", async () => {
    const { sqlite, db } = fixtures.open(), canonicalKey = ddrKey("a"), aliasKey = ddrKey("b");
    for (const [id, peak_deviation_bps, started_at, ended_at, start_price, peak_price] of [
      [91001, 635, 1_780_671_044, 1_781_000_000, 0.9365, 0.9201], [91002, 612, 1_781_000_001, null, 0.9391, 0.9385],
      [91003, 540, 1_782_000_000, 1_782_500_000, 0.9458, 0.9461], [91004, 588, 1_782_500_001, null, 0.9412, 0.9408],
    ] as const) insertEvent(sqlite, { ...apxUsd, id, peak_deviation_bps, started_at, ended_at, start_price, peak_price });
    insertIncident(sqlite, canonicalKey, { coin: apxCoin, links: [91001, 91002], first: [91001, 1_780_671_044], current: [91002, 1_781_000_001], peak: 635 });
    insertIncident(sqlite, aliasKey, { coin: apxCoin, links: [91003, 91004], first: [91003, 1_782_000_000], current: [91004, 1_782_500_001], peak: 540, supersededBy: canonicalKey });
    const body = await readPage(db, "?stablecoin=apxusd-apyx");
    expect({ total: body.total, events: body.events.map(({ id, startedAt, constituentEventCount }) => ({ id, startedAt, constituentEventCount })) })
      .toEqual({ total: 1, events: [{ id: 91004, startedAt: 1_780_671_044, constituentEventCount: 4 }] });
  });

  it("collapses every link of multiple superseded aliases into one canonical public incident", async () => {
    const { sqlite, db } = fixtures.open(), canonicalKey = ddrKey("a"), aliasKeys = [ddrKey("b"), ddrKey("c")];
    for (const [id, started_at, ended_at, start_price] of [
      [101, 1_780_671_044, 1_781_000_000, 0.9365], [102, 1_781_000_001, null, 0.9391],
      [201, 1_782_000_000, 1_782_500_000, 0.9458], [301, 1_782_600_000, null, 0.9412],
    ] as const) insertEvent(sqlite, { ...apxUsd, id, started_at, ended_at, start_price });
    insertIncident(sqlite, canonicalKey, { coin: apxCoin, links: [101, 102], first: [101, 1_780_671_044], current: [102, 1_781_000_001], peak: 635 });
    for (const [index, alias] of ([[201, 1_782_000_000], [301, 1_782_600_000]] as const).entries()) {
      insertIncident(sqlite, aliasKeys[index]!, { coin: apxCoin, links: [alias[0]], first: alias, current: alias, peak: 635, supersededBy: canonicalKey });
    }
    const body = await readPage(db, "?stablecoin=apxusd-apyx");
    expect({ total: body.total, events: body.events.map(({ id, startedAt, constituentEventCount }) => ({ id, startedAt, constituentEventCount })) })
      .toEqual({ total: 1, events: [{ id: 301, startedAt: 1_780_671_044, constituentEventCount: 4 }] });
  });

  it.each([960, -960])("keeps the newer effective row and publishes an older alias's %s bps peak", async (peak) => {
    const { sqlite, db } = fixtures.open(), direction = peak < 0 ? "below" : "above";
    const currentPeak = Math.sign(peak) * 437, peakPrice = peak < 0 ? 0.60568 : 0.73432, onsetPeak = Math.sign(peak) * 400;
    const canonicalKey = ddrKey("a"), aliasKey = ddrKey("b");
    for (const [id, peak_deviation_bps, started_at, ended_at] of [
      [101, onsetPeak, 1_780_671_044, 1_781_000_000], [103, Math.abs(peak), 1_782_000_000, 1_782_500_000], [104, currentPeak, 1_783_000_000, null],
    ] as const) {
      insertEvent(sqlite, { id, stablecoin_id: "audd-novatti", symbol: "AUDD", peg_type: "peggedAUD", direction, peak_deviation_bps,
        started_at, ended_at, start_price: 0.65, peg_reference: 0.67 });
    }
    const audd = { coin: ["audd-novatti", "AUD"], direction, peak: 400 } as const, alias = [103, 1_782_000_000] as const;
    insertIncident(sqlite, canonicalKey, { ...audd, links: [101, 104], first: [101, 1_780_671_044], current: [104, 1_783_000_000] });
    insertIncident(sqlite, aliasKey, { ...audd, links: [103], first: alias, current: alias, supersededBy: canonicalKey });
    sqlite.prepare("UPDATE depeg_events SET peak_price = ?, peg_reference = 0, peak_peg_reference = 0.67, peak_quote_domain = 'usd' WHERE id = 103").run(peakPrice);
    const body = await readDepegPage(call(db, "?stablecoin=audd-novatti&active=true"));
    expect({ total: body.total, events: body.events }).toEqual({ total: 1, events: [expect.objectContaining({
      id: 104, startedAt: 1_780_671_044, endedAt: null, constituentEventCount: 3, peakDeviationBps: peak,
      peakPrice, peakPegReference: 0.67, peakQuoteDomain: "usd", onsetFragmentPeakBps: onsetPeak, currentFragmentPeakBps: currentPeak,
    })] });
    sqlite.exec(`UPDATE depeg_events SET peak_price = -1, peak_peg_reference = 1, peak_quote_domain = 'usd' WHERE id = 103`);
    insertEvent(sqlite, { id: 105, peak_deviation_bps: -300, started_at: 1_783_000_000, start_price: 0.97 });
    const readLedger = async () => await readDepegPage(call(db));
    const invalidQuote = await readLedger();
    expect(invalidQuote.events.map(({ id }) => id)).toEqual([105, 104]);
    expect(invalidQuote.events[1]).toMatchObject({ peakDeviationBps: peak, peakPrice: null });
    expect(invalidQuote.events[1]).not.toHaveProperty("peakPegReference");

    const sample = { basis: "peer-relative", observedAt: 1_782_100_000, price: peakPrice, pegReference: 0.67, bps: peak };
    sqlite.prepare(`UPDATE depeg_events SET peak_price = ?, peak_peg_reference = 0.67, peer_basis_json = ?,
      admitted_coverage_json = '[{"fromSec":1782000000,"toSec":1782100000}]' WHERE id = 103`)
      .run(peakPrice, JSON.stringify({ onset: sample, peak: sample }));
    expect((await readLedger()).events[1]).toMatchObject({
      peakPeerMedianUsd: 0.67, admittedCoverage: [{ fromSec: 1_782_000_000, toSec: 1_782_100_000 }],
    });
    for (const endedAt of ["x'61'", "'invalid close'"]) {
      sqlite.exec(`UPDATE depeg_events SET ended_at = ${endedAt} WHERE id = 103`);
      const events = (await readLedger()).events;
      expect(events).toMatchObject([{ id: 105 }, { id: 104, peakDeviationBps: peak, peakPrice, admittedCoverage: [] }]);
      expect(events[1]).not.toHaveProperty("peakBasis");
    }
    sqlite.exec(`UPDATE depeg_events SET ended_at = 1782500000, peer_basis_json = NULL,
      admitted_coverage_json = NULL WHERE id = 103`);

    for (const assignment of ["peak_price = x'61'", "peak_peg_reference = x'61', peak_quote_domain = NULL",
      "peak_quote_domain = x'61', peak_peg_reference = NULL", "peg_reference = x'61', peak_peg_reference = NULL, peak_quote_domain = NULL"]) {
      sqlite.prepare(`UPDATE depeg_events SET peak_price = ?, peg_reference = 0.67,
        peak_peg_reference = 0.67, peak_quote_domain = 'usd' WHERE id = 103`).run(peakPrice);
      sqlite.exec(`UPDATE depeg_events SET ${assignment} WHERE id = 103`);
      const malformedQuote = (await readLedger()).events[1];
      expect(malformedQuote).toMatchObject({ peakDeviationBps: peak, peakPrice: null });
      expect(malformedQuote).not.toHaveProperty("peakQuoteDomain");
    }
    sqlite.exec("UPDATE depeg_events SET peg_reference = 0, peak_peg_reference = 0.67, peak_quote_domain = 'usd' WHERE id = 103");
    sqlite.exec("UPDATE depeg_events SET peer_basis_json = x'61' WHERE id IN (101, 103)");
    expect((await readLedger()).events[1]).toMatchObject({ peakDeviationBps: peak, peakPrice, peakQuoteDomain: "usd" });

    sqlite.exec("UPDATE depeg_events SET pending_reason = x'61' WHERE id IN (101, 103)");
    expect((await readLedger()).events).toMatchObject([{ id: 105 }, { id: 104, peakDeviationBps: peak, peakPrice }]);

    sqlite.exec(`UPDATE depeg_events SET peg_type = x'61' WHERE id IN (101, 103);
      UPDATE depeg_events SET peg_reference = 1 WHERE id = 101`);
    expect((await readLedger()).events).toMatchObject([
      { id: 105 }, { id: 104, pegReference: 0.67, peakDeviationBps: peak, peakPrice, peakPegReference: 0.67, peakQuoteDomain: "usd" },
    ]);
    sqlite.exec("UPDATE depeg_events SET start_price = 0.64, pending_reason = 'peer-relative' WHERE id = 104");
    expect((await readLedger()).events[1]).toMatchObject({
      startPrice: 0.64, pegReference: 0.67, onsetBasis: "peer-relative",
    });
    sqlite.exec("UPDATE depeg_events SET start_price = 0.65, pending_reason = NULL WHERE id = 104");

    sqlite.exec(`UPDATE depeg_events SET peg_type = 'peggedAUD', peg_reference = 0.67 WHERE id = 101;
      UPDATE depeg_events SET peg_type = 'peggedAUD', peak_peg_reference = NULL,
      peak_quote_domain = NULL, peg_reference = 0.67 WHERE id = 103`);
    expect((await readLedger()).events[1]).toMatchObject({ peakDeviationBps: peak, peakPrice, peakQuoteDomain: "usd" });

    sqlite.exec("UPDATE depeg_events SET peak_peg_reference = 1, peak_quote_domain = 'native-peg' WHERE id = 103");
    const uncertainQuote = (await readLedger()).events[1];
    expect(uncertainQuote).toMatchObject({ peakDeviationBps: peak, peakPrice: null });
    expect(uncertainQuote).not.toHaveProperty("peakQuoteDomain");

    for (const value of ["'invalid bps'", "1e999", "-1e999", "-9223372036854775808", `${Number.MAX_VALUE}`]) {
      sqlite.exec(`UPDATE depeg_events SET peak_deviation_bps = ${value} WHERE id = 103`);
      expect((await readLedger()).events).toMatchObject([{ id: 105 }, { id: 104, peakDeviationBps: currentPeak }]);
    }

    sqlite.prepare("UPDATE depeg_events SET peak_deviation_bps = ? WHERE id = 103").run(peak);
    for (const value of ["'400 bps'", "1e100", "-1e100"]) {
      sqlite.exec(`UPDATE depeg_events SET peak_deviation_bps = ${value} WHERE id = 101`);
      const malformedOnset = await readLedger();
      expect(malformedOnset.events.map(({ id }) => id)).toEqual([105, 104]);
      expect(malformedOnset.events[1]).toMatchObject({ peakDeviationBps: peak, onsetFragmentPeakBps: null });
    }

    sqlite.exec(`INSERT INTO depeg_event_provenance (event_id, source_kind, audit_verdict, created_at, updated_at)
      VALUES (103, 'live', 'false_positive', 1783000000, 1783000000)`);
    expect((await readLedger()).events[1]).toMatchObject({ id: 104, peakDeviationBps: currentPeak });

    // Simulate an unknown verdict preserved from before the vocabulary migration.
    sqlite.exec(`DROP TRIGGER trg_depeg_provenance_audit_verdict_update_guard;
      UPDATE depeg_events SET peak_deviation_bps = ${Math.sign(peak) * 600} WHERE id = 101`);
    const updateVerdict = sqlite.prepare("UPDATE depeg_event_provenance SET audit_verdict = ?, public_json = ? WHERE event_id = 103");
    for (const verdict of [
      ["unknown", null],
      ["confirmed", '{"auditVerdict":"unknown"}'],
      ["confirmed", '{"auditVerdict":"confirmed","auditVerdict":"unknown"}'],
    ] as const) {
      updateVerdict.run(...verdict);
      expect((await readLedger()).events[1]).toMatchObject({ peakDeviationBps: Math.sign(peak) * 600 });
    }

    sqlite.exec(`UPDATE depeg_event_provenance SET audit_verdict = NULL, public_json = NULL, quote_mode = x'61' WHERE event_id = 103;
      UPDATE depeg_events SET peak_peg_reference = NULL, peak_quote_domain = NULL WHERE id = 103`);
    expect((await readLedger()).events[1]).toMatchObject({ peakDeviationBps: peak, peakPrice: null });

    const legacyPeakPrice = 1 + peak / 10_000;
    sqlite.prepare("UPDATE depeg_events SET peg_reference = 1, peak_price = ? WHERE id = 103").run(legacyPeakPrice);
    sqlite.exec(`UPDATE depeg_event_provenance SET quote_mode = NULL, public_json = '{"quoteMode":"usd"}' WHERE event_id = 103`);
    expect((await readLedger()).events[1]).toMatchObject({ peakDeviationBps: peak, peakPrice: legacyPeakPrice, peakQuoteDomain: "usd" });

    sqlite.exec(`UPDATE depeg_events SET peg_type = 'unknown' WHERE id = 103;
      UPDATE depeg_event_provenance SET public_json = NULL WHERE event_id = 103`);
    const unknownQuote = (await readLedger()).events[1];
    expect(unknownQuote).toMatchObject({ peakDeviationBps: peak, peakPrice: null });
    expect(unknownQuote).not.toHaveProperty("peakQuoteDomain");
  });

  it("uses the same validated opening quote provenance for both fragments", async () => {
    const start = 1_794_647_828;
    const { sqlite, db } = seedIncident(101, 102, [101, 102], undefined, ["audd-novatti", "AUDD", "AUD"], start);
    sqlite.exec(`UPDATE depeg_events SET source = 'live', start_price = CASE id WHEN 101 THEN 0.65 ELSE 0.9563 END;
      UPDATE depeg_events SET peak_deviation_bps = CASE id WHEN 101 THEN -960 ELSE -437 END;
      UPDATE depeg_events SET peak_price = 0.60568, peak_peg_reference = 0.67, peak_quote_domain = 'usd' WHERE id = 101;
      INSERT INTO depeg_event_provenance (event_id, source_kind, quote_mode, public_json, created_at, updated_at)
        VALUES (101, 'live', NULL, '{"quoteMode":"usd"}', 1700000000, 1700000000),
               (102, 'live', NULL, NULL, 1700001000, 1700001000)`);
    const readOpening = async () => (await readDepegPage(call(db, "?stablecoin=audd-novatti"))).events[0];
    const open = await readOpening();
    expect(open).toMatchObject({ startPrice: 0.9563, pegReference: 1, onsetQuoteFromLaterFragment: true });
    sqlite.exec(`UPDATE depeg_event_provenance SET quote_mode = 'native-peg', public_json = '{"quoteMode":"usd"}' WHERE event_id = 102`);
    expect(await readOpening()).toMatchObject({
      startPrice: 0.9563, pegReference: 1, onsetQuoteDomain: "native-peg", provenance: { quoteMode: "usd" },
    });
    sqlite.exec("UPDATE depeg_event_provenance SET quote_mode = CASE event_id WHEN 101 THEN x'61' ELSE 'unknown' END");
    expect(await readOpening()).toMatchObject({ startPrice: 0.65, pegReference: 1, onsetQuoteDomain: "usd", provenance: { quoteMode: "usd" } });
    sqlite.exec(`UPDATE depeg_event_provenance SET quote_mode = NULL, public_json = NULL WHERE event_id = 102;
      UPDATE depeg_events SET peg_reference = 0.67 WHERE id = 102`);
    const firstOpening = await readOpening();
    expect(firstOpening).toMatchObject({ startPrice: 0.65, pegReference: 1, onsetQuoteDomain: "usd", provenance: null });
    expect(firstOpening).not.toHaveProperty("onsetQuoteFromLaterFragment");

    sqlite.exec(`UPDATE depeg_events SET peg_type = 'unknown' WHERE id = 101;
      UPDATE depeg_events SET peg_reference = 1 WHERE id = 102;
      UPDATE depeg_event_provenance SET quote_mode = NULL, public_json = NULL WHERE event_id = 101;
      UPDATE depeg_event_provenance SET quote_mode = 'native-peg' WHERE event_id = 102`);
    expect.soft(await readOpening()).toMatchObject({
      startPrice: 0.9563, pegReference: 1, onsetQuoteDomain: "native-peg", onsetQuoteFromLaterFragment: true,
    });

    sqlite.prepare("UPDATE depeg_events SET ended_at = ?, recovery_price = 1 WHERE id = 102").run(start + 1200);
    const closed = await readOpening();
    expect.soft(closed).toMatchObject({ startedAt: start, endedAt: start + 1200, peakDeviationBps: -960,
      peakPrice: 0.60568, peakPegReference: 0.67, peakQuoteDomain: "usd" });
    const pages = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      import { selectStaticDepegEventPages } from "./src/lib/depeg-event-config.ts";
      import { buildNoindexDepegEventSlugs } from "./src/lib/depeg-event-noindex.ts";
      import { buildDepegEventDescription } from "./src/lib/depeg-event-display.ts";
      const events = JSON.parse(readFileSync(0, "utf8"));
      console.log(JSON.stringify(events.map(event => [
        selectStaticDepegEventPages([event]).length === 1 && !buildNoindexDepegEventSlugs([event]).has(event.slug),
        buildDepegEventDescription(event, false, "AUDD").length,
      ])));
    `], { cwd: new NodeURL("../../../../", import.meta.url), input: JSON.stringify([open, closed].map(event => ({
      ...event, slug: "audd-2026-11-14-down",
    }))), encoding: "utf8" });
    const [[openIndexable, openDescriptionLength], [closedIndexable]] = JSON.parse(pages);
    expect.soft(openIndexable).toBe(true);
    expect.soft(openDescriptionLength).toBeGreaterThanOrEqual(110);
    expect.soft(openDescriptionLength).toBeLessThanOrEqual(180);
    expect(closedIndexable).toBe(true);
  });

  it("dates the detector start separately from a later peer-relative EURC quote", async () => {
    const { sqlite, db } = seedIncident(101, 102, [101, 102], undefined, ["eurc-circle", "EURC", "EUR"]);
    const peak = { basis: "peer-relative", observedAt: 1_700_001_500, price: 0.975996, pegReference: 1.08, bps: -963 };
    sqlite.exec("UPDATE depeg_events SET source = 'live' WHERE id = 101");
    sqlite.prepare(`UPDATE depeg_events SET start_price = 1.03, peg_reference = 1.08, pending_reason = 'peer-relative',
      peak_deviation_bps = -963, peak_price = ?, peak_peg_reference = 1.08, peak_quote_domain = 'usd', peer_basis_json = ?
      WHERE id = 102`).run(peak.price, JSON.stringify({ peak }));
    const { events: [event] } = await readDepegPage(call(db, "?stablecoin=eurc-circle"));
    expect(event).toMatchObject({ startedAt: 1_700_000_000, onsetBasis: "peer-relative", onsetQuoteFromLaterFragment: true,
      peakBasis: "peer-relative", peakDeviationBps: -963 });
    // Pass the API row to a Pages-side process across the JSON boundary.
    const copy = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      import { buildDepegEventSynopsis, buildDepegEventDescription } from "./src/lib/depeg-event-display.ts";
      const event = JSON.parse(readFileSync(0, "utf8"));
      console.log(JSON.stringify([buildDepegEventSynopsis(event), buildDepegEventDescription(event, true)]));
    `], { cwd: new NodeURL("../../../../", import.meta.url), input: JSON.stringify({ ...event, slug: "eurc-test" }), encoding: "utf8" });
    expect(JSON.parse(copy)).toEqual([
      expect.stringMatching(/Detector start recorded on November 14, 2023 at 22:13 UTC\. Recorded peak deviation was 9\.63% below the peer median/),
      expect.stringMatching(/EURC detector start recorded at 22:13 UTC on November 14, 2023\. The peak was 9\.63% below the peer median/),
    ]);
  });

  it.each([0, 0.9893])("projects observed first-event price %s without replacing zero", async (startPrice) => {
    const currentRow = makeDepegRow({ id: 90089, stablecoin_id: "apxusd-apyx", started_at: 1_780_671_044, start_price: 0.9365 });
    const db = mockD1([
      { match: "FROM depeg_resolver_incidents incidents", matchBinds: ["apxusd-apyx"], rows: [{
        current_event_id: 90089, first_started_at: 1_780_437_028, first_start_price: startPrice,
        first_peg_reference: 1, constituent_event_count: 4, references_valid: 1, incident_peak_json: null,
      }] },
      queryRows("pharos:depeg-events:count", [{ total: 1 }]),
      queryRows("FROM depeg_events_with_provenance", [currentRow]),
    ]) as MockD1Database;
    const body = await readPage(db, "?stablecoin=apxusd-apyx");
    expect(body.events[0]).toMatchObject({ id: 90089, startedAt: 1_780_437_028, startPrice, pegReference: 1, constituentEventCount: 4 });
  });

  it("uses latest successful sync timestamp for freshness headers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const now = Math.floor(Date.now() / 1000);
    const db = mockEvents([makeDepegRow({ started_at: now - 7 * 86400 })], 1, [{ match: "cron_runs", rows: [], first: { started_at: now - 45 } }]);
    const res = await call(db);
    expect(res.headers.get("X-Data-Age")).toBe("45");
  });

  it("rejects oversized limits instead of coercing them and allows limit=5000 only on direct site-api", async () => {
    const direct = (db: D1Database, q: string) => {
      const url = depegEventsUrl(`?${q}`);
      return handleDepegEvents(db, url, "site-api", new Request(url));
    };
    for (const lane of [undefined, "public-api"] as const) {
      const db = mockD1([queryRows("pharos:depeg-event-projection:active-incidents")]);
      const res = await call(db, "?limit=1001", lane);
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: "Invalid limit: must be between 1 and 1000" });
      expect(db.getHistory()).toEqual([]);
    }
    const okDb = mockEvents([row], 1);
    expect((await direct(okDb, "limit=5000")).status).toBe(200);
    const badSiteDb = mockD1([queryRows("pharos:depeg-event-projection:active-incidents")]);
    const over = await direct(badSiteDb, "limit=5001");
    expect(over.status).toBe(400);
    await expect(over.json()).resolves.toEqual({ error: "Invalid limit: must be between 1 and 5000" });
    expect((await direct(badSiteDb, "limit=5000&ledgerGeneration=latest")).status).toBe(400);
    // A site-api call without its request cannot prove it is direct: fail closed to the public cap.
    const missingRequest = await call(badSiteDb, "?limit=5000", "site-api");
    await expect(missingRequest.json()).resolves.toEqual({ error: "Invalid limit: must be between 1 and 1000" });
    expect(badSiteDb.getHistory()).toEqual([]);
  });

  it("rejects offsets above the endpoint cap", async () => {
    const db = mockD1([queryRows("pharos:depeg-event-projection:active-incidents")]);
    const res = await call(db, "?offset=50001");
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "Invalid offset: must be between 0 and 50000" });
    expect(db.getHistory()).toEqual([]);
  });

  it.each([
    "active=yes", "includePending=yes", "includeTotal=yes", "limit=1001", "limit=abc", "offset=50001", "offset=-1", "cursor=invalid",
    `cursor=${btoa(JSON.stringify({ v: 1, values: [1_700_000_000, 1] }))}`,
    `cursor=${btoa(JSON.stringify({ v: 2, values: [1_700_000_000, 1] }))}&offset=1`,
  ])("rejects invalid query %s before reading an unavailable incident projection", async (query) => {
    const db = mockD1([{ match: "pharos:depeg-event-projection:active-incidents", rows: [], throwError: new Error("projection read timed out") }]);
    expect((await call(db, `?${query}`)).status).toBe(400);
    expect(db.getHistory()).toEqual([]);
  });

  it("can skip the exact total count for cursor-style callers", async () => {
    const db = mockEvents([row], null);
    const body = await readPage(db, "?includeTotal=false");
    expect(body.events).toHaveLength(1);
    expect(body.total).toBe(1);
    expect(body.totalExact).toBe(false);
    expect(db.getHistory().some((entry) => entry.sql.includes("depeg-events:count") || entry.sql.includes("INSERT INTO cache"))).toBe(false);
  });

  it("does not query or emit derived incident counts", async () => {
    const db = mockEvents([row], null);
    const body = (await readJsonResponse(await call(db, "?stablecoin=usdt-tether&includeTotal=false"), 200)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("counts");
    expect(db.getHistory().some((entry) => entry.sql.includes("threshold-crossing-count"))).toBe(false);
  });

  describe("aggregate original-clock availability", () => {
    it.each([
      ["trusted pool evidence", 2, 5_000_000, 60, true],
      ["ticker-only price evidence", 1, 0, 60, false],
      ["absent TVL evidence", 1, null, 60, false],
      ["malformed TVL evidence", 1, "5000000", 60, false],
      ["six-hour original", 2, 5_000_000, 21_600, false],
      ["missing original", 2, 5_000_000, null, false],
      ["original age boundary", 2, 5_000_000, 4500, false],
      ["inside original budget", 2, 5_000_000, 4499, true],
      ["future original", 2, 5_000_000, -1, false],
      ["all families available", 2, 5_000_000, 60, true, true],
      ["severe unavailable families", 2, 5_000_000, null, false, false, true],
    ] as const)("derives pending confirmation categories from %s", async (_label, count, tvl, age, dexAvailable, pool: boolean = false, extreme: boolean = false) => {
      const nowSec = 1_800_000_000, reason = extreme ? "extreme-move" : "large-cap+low-confidence";
      vi.useFakeTimers();
      vi.setSystemTime(nowSec * 1000);
      const db = mockEvents([], null, [queryRows("FROM depeg_pending", [pendingRow(nowSec, 10, reason)]), queryRows("FROM dex_prices", [{
          stablecoin_id: "usdt-tether", source_pool_count: count, source_total_tvl: tvl, updated_at: nowSec - 60,
          price_sources_json: JSON.stringify({ aggregateObservedAt: age == null ? null : nowSec - age, sources: [] }),
        }]), queryRows("FROM dex_price_challenger_heads_v2", [{
          stablecoin_id: "usdt-tether", snapshot_at: nowSec - 60, published_at: nowSec, has_rows: pool ? 1 : 0,
        }])]);
      for (const filter of ["", "&stablecoin=usdt-tether"]) {
        const res = await call(db, `?includeTotal=false&includePending=true${filter}`);
        const body = await readDepegPage(res);
        expect(findD1HistoryEntry(db, "pharos:depeg-events:dex-availability")).toMatchObject({
          sql: expect.stringContaining("price_sources_json FROM dex_prices\n         WHERE stablecoin_id IN (SELECT value FROM json_each(?))"),
          binds: [JSON.stringify(["usdt-tether"])],
        });
        expect(body.pending).toEqual([{
          stablecoinId: "usdt-tether", symbol: "USDT", direction: "below",
          firstSeenAt: nowSec - 600, lastSeenAt: nowSec - 120, firstSeenBps: -180, lastSeenBps: -240,
          peakSeenBps: -310, reason, ageSec: 600,
          expiresAt: nowSec - 600 + (extreme ? DEPEG_PENDING_SEVERE_EXPIRY_SEC :
            dexAvailable && pool ? DEPEG_PENDING_EXPIRY_SEC : DEPEG_PENDING_EXTENDED_EXPIRY_SEC),
          availableConfirmationCategories: ["offchain", ...(dexAvailable ? ["dex"] : []), ...(pool ? ["pool"] : [])],
          missingConfirmationCategories: [...(dexAvailable ? [] : ["dex"]), ...(pool ? [] : ["pool"])],
        }]);
      }
    });

    it("rejects stale-mark clocked Curve NAV dex_prices rows even while updated_at is fresh", async () => {
      const nowSec = 1_800_000_000;
      vi.useFakeTimers();
      vi.setSystemTime(nowSec * 1000);
      const staleNavPayload = makeClockedCurveNavPayload({
        poolRatioObservedAt: nowSec - 120,
        quoteMarkObservedAt: nowSec - DEX_FRESHNESS_SEC,
        captureEvaluatedAtSec: nowSec - 60,
        quotePublishedAtSec: nowSec - 60,
      });
      const db = mockEvents([], null, [
        queryRows("FROM depeg_pending", [pendingRow(nowSec, 11, "large-cap+low-confidence")]),
        queryRows("FROM dex_prices", [{
          stablecoin_id: "usdt-tether", source_pool_count: 1, source_total_tvl: 2_500_000, updated_at: nowSec - 60,
          price_sources_json: JSON.stringify(staleNavPayload),
        }]),
        queryRows("FROM dex_price_challenger_heads_v2"),
      ]);
      const res = await call(db, "?includeTotal=false&includePending=true&stablecoin=usdt-tether");
      const body = await readDepegPage(res);
      expect(body.pending?.[0]?.availableConfirmationCategories).toEqual(["offchain"]);
      expect(body.pending?.[0]?.missingConfirmationCategories).toEqual(["dex", "pool"]);
    });
  });

  it("reports pending pool availability only from sealed, complete v2 membership", async () => {
    const nowSec = 1_800_000_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(nowSec * 1000);
    const { sqlite, db } = fixtures.open();
    sqlite.prepare(`INSERT INTO depeg_pending
      (stablecoin_id, symbol, peg_type, direction, first_seen_bps, first_seen_at, first_price, peg_reference)
      VALUES ('usdt-tether', 'USDT', 'peggedUSD', 'below', -200, ?, .98, 1)`).run(nowSec - 60);
    const assertAvailability = async (available: boolean) => {
      for (const filter of ["", "&stablecoin=usdt-tether"]) {
        const res = await call(db, `?includeTotal=false&includePending=true${filter}`);
        const pending = (await readDepegPage(res)).pending?.[0];
        expect(pending?.availableConfirmationCategories.includes("pool")).toBe(available);
        expect(pending?.missingConfirmationCategories.includes("pool")).toBe(!available);
      }
    };
    await assertAvailability(false);
    sqlite.prepare(`INSERT INTO dex_price_challenger_publications_v2
      (publication_id, generation_id, snapshot_at, published_at) VALUES (1, 'generation', ?, ?)`)
      .run(nowSec - 60, nowSec);
    await assertAvailability(false); // Staging is not a visibility authority.
    sqlite.exec(`UPDATE dex_price_challenger_publications_v2 SET sealed = 1;
      INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows)
      VALUES ('usdt-tether', 1, 0);`);
    await assertAvailability(false);
    sqlite.exec(`INSERT INTO dex_price_challenger_payloads_v2
      (publication_id, stablecoin_id, pool_id, chain, protocol, source_family, price_usd, tvl_usd)
      VALUES (1, 'usdt-tether', 'pool', 'Ethereum', 'curve', 'dl', .98, 100000);
      UPDATE dex_price_challenger_heads_v2 SET has_rows = 1;`);
    await assertAvailability(true);
    sqlite.exec("UPDATE dex_price_challenger_publications_v2 SET published_at = published_at + 1");
    await assertAvailability(false);
    sqlite.exec("UPDATE dex_price_challenger_publications_v2 SET published_at = published_at - 1");
    sqlite.exec("UPDATE dex_price_challenger_heads_v2 SET source_coverage_complete = 0");
    await assertAvailability(false);
    sqlite.exec(`UPDATE dex_price_challenger_heads_v2 SET source_coverage_complete = 1;
      UPDATE dex_price_challenger_publications_v2 SET snapshot_at = 1;`);
    await assertAvailability(false);
    sqlite.exec("UPDATE depeg_pending SET pending_class='withheld-severe'");
    expect((await readDepegPage(await call(db, "?includePending=true"))).pending).toEqual([]);
  });

  it("filters pending incidents by readable stablecoin ID", async () => {
    const db = mockEvents([], 0, [{
      match: "FROM depeg_pending",
      matchBinds: ["usdc-circle"],
      rows: [
        {
          id: 11,
          stablecoin_id: "usdc-circle",
          symbol: "USDC",
          peg_type: "peggedUSD",
          direction: "above",
          first_seen_bps: 140,
          first_seen_at: 1_800_000_000,
          first_price: 1.014,
          last_seen_bps: null,
          last_seen_at: null,
          last_price: null,
          peak_seen_bps: null,
          peak_price: null,
          peg_reference: 1,
          reason: "large-cap",
          updated_at: 1_800_000_000,
        },
      ],
    }, queryRows("pharos:depeg-events:dex-availability"), queryRows("pharos:depeg-events:pool-availability")]);

    const res = await handleDepegEvents(
      db,
      depegEventsUrl("?stablecoin=usdc-circle&includePending=true"),
    );

    const body = await readDepegPage(res);
    expect(body.pending?.map((pending) => pending.stablecoinId)).toEqual(["usdc-circle"]);
    const pendingQuery = findD1HistoryEntry(db, "FROM depeg_pending");
    expect(pendingQuery?.binds).toEqual(["usdc-circle"]);
  });

  it("confines limit=5000 to direct offset=0 site-api calls and preflights missing ledger manifests", async () => {
    const db = mockEvents([], 0);
    const proxied = new Request("https://site-api.pharos.watch/api/depeg-events?limit=5000", { headers: { "X-Pharos-Client-IP": "1.2.3.4" } });
    expect((await handleDepegEvents(db, new URL(proxied.url), "site-api", proxied)).status).toBe(400);
    const offsetUrl = new URL("https://site-api.pharos.watch/api/depeg-events?limit=5000&offset=10");
    expect((await handleDepegEvents(db, offsetUrl, "site-api", new Request(offsetUrl))).status).toBe(400);
    const directUrl = new URL("https://site-api.pharos.watch/api/depeg-events?limit=5000");
    expect((await handleDepegEvents(db, directUrl, "site-api", new Request(directUrl))).status).toBe(200);
    // The edge-cache key has no lane dimension: only pages within the shared 1,000-row cap may be stored.
    const freshDb = mockEvents([], 0, [{ match: "cron_runs", rows: [], first: { started_at: Math.floor(Date.now() / 1000) - 45 } }]);
    for (const [limit, cacheControl] of [[1000, /^public, s-maxage=/], [5000, /^no-store$/]] as const) {
      const url = new URL(`https://site-api.pharos.watch/api/depeg-events?limit=${limit}`);
      expect((await handleDepegEvents(freshDb, url, "site-api", new Request(url))).headers.get("Cache-Control")).toMatch(cacheControl);
    }
    const missingDb = mockEvents([], 0, [queryRows("FROM cache WHERE key = ?")]);
    const missingRes = await call(missingDb, "?limit=1000&includeTotal=true&ledgerGeneration=latest");
    expect(await readJsonResponse(missingRes, 503)).toMatchObject({ reason: "ledger-manifest-unavailable" });
    expect(missingDb.getHistory().some((entry) => entry.sql.includes("depeg_events_public"))).toBe(false);
  });
});
