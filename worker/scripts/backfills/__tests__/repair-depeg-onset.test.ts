import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewedDepegDisputeSql } from "@shared/data/depegs/reviewed-depeg-disposition-sql";
import { setupSqliteFixtures } from "@shared/test-utils/latest-schema-sqlite";
import type { DepegEvent } from "@shared/types/peg";
import { handleDepegEvents } from "../../../src/api/depeg-events";
import { makeDdrResolverRow } from "../../../src/cron/__tests__/depeg-public-projection.test-support";
import { buildDiagnosticSnapshot, buildV2PublicationBasePayload } from "../../../src/cron/depeg-resolver/public-projection";
import { detectDepegEvents } from "../../../src/cron/detect-depegs";
import { SNAPSHOT_KEYS } from "../../../src/cron/telegram/sources/telegram-alert-snapshots";
import { linkedOpenIncidentJsonFragment } from "../../../src/lib/depeg-escalation-metadata";
import { REVIEWED_ONSET_REPAIR as R } from "../../../src/lib/depeg-onset-override";
import { ensureCanonicalIncidents, loadCanonicalIncidents } from "../../../src/lib/depeg-resolver-incident-store";
import { loadPredictionErrata } from "../../../src/lib/depeg-resolver-errata-store";
import { loadSealedPublicPredictions } from "../../../src/lib/depeg-resolver-publication-store";
import { sealPublicFixture, type SqliteD1 } from "../../../src/lib/__tests__/depeg-resolver-ddrv2-store.test-support";
import { PEAK_WORSENED_CACHE_KEY, projectDepegOpened, projectDepegPeakWorsened } from "../../../src/lib/tape-projectors/depeg";
import { runOneShotBackfillCli } from "../../one-shot-backfill";

vi.mock("../../../src/lib/native-peg-quotes", () => ({ fetchCurrentNativePegQuotes: vi.fn(async () => new Map()) }));

const { open } = setupSqliteFixtures(afterEach);
const NOW = 1798660000;
const BOOKMARK = "00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683";
const LIVE = ["repair-depeg-onset", "--execute", "--allow-atomic-import", "--query", `bookmark=${BOOKMARK}&reviewed-by=operator`];

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW * 1000 }); });
afterEach(() => { vi.useRealTimers(); });

/** The production row, incident and forecast, built by the real stores under every migration's triggers. */
async function seed() {
  const { sqlite, db: d1 } = open();
  // SQLite's clock is not faked; the triggers compare it with the grant expiry.
  sqlite.function("unixepoch", () => Math.floor(Date.now() / 1000));
  const db = Object.assign(d1, { sqlite, close: () => sqlite.close() }) as unknown as SqliteD1;
  sqlite.prepare(`INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at,
    start_price, peak_price, peg_reference, peak_peg_reference, peak_quote_domain, source)
    VALUES (?, ?, ?, 'peggedUSD', 'below', ?, ?, ?, 0.9179, 1, 1, 'usd', 'live')`)
    .run(R.eventId, R.stablecoinId, R.symbol, R.detectedPeakBps, R.detectedStartedAt, R.detectedStartPrice);
  await ensureCanonicalIncidents(db, [{
    eventId: R.eventId, stablecoinId: R.stablecoinId, pegCurrency: "USD", direction: "below", startedAt: R.detectedStartedAt,
    peakDeviationBps: R.detectedPeakBps, source: "live", sourceFingerprint: R.sourceFingerprint, publicTrackedAtFirstSeen: true,
  }], { nowSec: 1798594126, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000, createdBy: "vitest" });
  sqlite.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('depeg_resolver_public_predictions', ?)").run(R.publicPredictionId - 1);
  await sealPublicFixture(db, R.incidentKey, "prediction", { payload: {
    eventId: R.eventId, stablecoinId: R.stablecoinId, symbol: R.symbol, name: "Hylo USD", startedAt: R.detectedStartedAt,
    lockTimePeakDeviationBps: R.detectedPeakBps,
  } });
  // The tape and Telegram baselines as their own jobs leave them.
  await projectDepegOpened(db);
  await projectDepegPeakWorsened(db);
  sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, 7)").run(SNAPSHOT_KEYS.depeg,
    JSON.stringify({ [R.stablecoinId]: { eventId: R.eventId, stablecoinId: R.stablecoinId, symbol: R.symbol, direction: "below", deviationBps: 821 } }));

  const beforeImport = vi.fn();
  const client = {
    queryRaw: (sql: string) => {
      const write = /^\s*DROP TABLE/.test(sql);
      if (write) sqlite.exec(sql);
      return JSON.stringify([{ success: true, results: write ? [] : sqlite.prepare(sql).all(), meta: { duration: 0 } }]);
    },
    executeStatementsRaw: (statements: string[]) => {
      beforeImport();
      sqlite.exec("BEGIN");
      try { for (const sql of statements) sqlite.exec(sql); sqlite.exec("COMMIT"); } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
      return JSON.stringify([{ success: true, results: [], meta: { duration: 0 } }]);
    },
  };
  const run = async (argv: string[]) => {
    const write = vi.fn();
    await runOneShotBackfillCli(argv, { client, write, env: {} });
    return JSON.parse(write.mock.calls[0]![0]);
  };
  const get = (sql: string) => sqlite.prepare(sql).get() as Record<string, unknown>;
  const dump = () => ["depeg_events", "depeg_resolver_incidents", "depeg_resolver_public_predictions", "depeg_resolver_prediction_errata",
    "depeg_resolver_event_repair_authorizations", "depeg_resolver_incident_revisions", "tape_events", "cache", "admin_action_audit"]
    .map((table) => sqlite.prepare(`SELECT * FROM ${table}`).all());
  const publicEvent = async () => {
    const response = await handleDepegEvents(db, new URL(`https://x/api/depeg-events?limit=10&stablecoin=${R.stablecoinId}`));
    const { events } = await response.json() as { events: DepegEvent[] };
    expect(events).toHaveLength(1);
    return events[0]!;
  };
  return { sqlite, db, run, get, dump, publicEvent, beforeImport };
}

describe("repair-depeg-onset", () => {
  it("previews without writing and refuses a live run without its bookmark", async () => {
    const { run, dump, publicEvent, sqlite } = await seed();
    const before = dump();
    expect(await run(["repair-depeg-onset", "--query", "dry-run=true"])).toMatchObject({
      dryRun: true, ready: true, failed: [],
      preImage: { event: { started_at: R.detectedStartedAt }, peakWorsenedSeen: 821, telegramPeak: 821, tape: [{ transition: "opened" }] },
    });
    await expect(run(["repair-depeg-onset", "--execute", "--allow-atomic-import", "--query", "reviewed-by=operator"])).rejects.toThrow("400");
    expect(dump()).toEqual(before);
    // The override stays inert until the D1 row moves, and the triggers block an ungranted move.
    expect(await publicEvent()).toMatchObject({ startedAt: R.detectedStartedAt, peakDeviationBps: R.detectedPeakBps });
    expect(() => sqlite.exec(`UPDATE depeg_events SET started_at = ${R.startedAt} WHERE id = ${R.eventId}`)).toThrow("require incident repair authorization");
    expect(() => sqlite.exec(`UPDATE depeg_resolver_incidents SET current_started_at = ${R.startedAt}`)).toThrow("require authorized revision");
  });

  it("moves the raw and projected onset, invalidates the forecast and leaves the sealed row intact", async () => {
    const { run, get, db, sqlite, publicEvent } = await seed();
    const sealedBefore = get("SELECT * FROM depeg_resolver_public_predictions");
    expect(sealedBefore.id).toBe(R.publicPredictionId);

    expect(await run(LIVE)).toMatchObject({ applied: true, bookmark: BOOKMARK });

    expect(get("SELECT * FROM depeg_events")).toMatchObject({
      started_at: 1797033600, start_price: 0.6715, peak_price: 0.6715, peak_deviation_bps: -3285, ended_at: null,
    });
    expect(get("SELECT * FROM depeg_resolver_incidents")).toMatchObject({
      first_started_at: R.detectedStartedAt, current_started_at: 1797033600, current_event_id: R.eventId,
    });
    expect(await publicEvent()).toMatchObject({ startedAt: 1797033600, startPrice: 0.6715, peakPrice: 0.6715, peakDeviationBps: -3285, endedAt: null });
    expect(JSON.parse(String(get(`SELECT ${linkedOpenIncidentJsonFragment("e")} AS json FROM depeg_events e`).json)))
      .toMatchObject({ firstStartedAt: 1797033600 });

    expect(get("SELECT * FROM depeg_resolver_public_predictions")).toEqual(sealedBefore);
    expect(sqlite.prepare("SELECT reason, row_hash_before FROM depeg_resolver_prediction_errata").all())
      .toEqual([{ reason: "event_identity_error", row_hash_before: sealedBefore.row_hash }]);
    expect(get(`SELECT ${reviewedDepegDisputeSql("e")} AS disputed FROM depeg_events e`).disputed).toBe(0);
    expect(sqlite.prepare(`SELECT a.operation, a.columns_json, u.target_table FROM depeg_resolver_event_repair_authorizations a
      JOIN depeg_resolver_event_repair_authorization_consumptions USING (event_id, operation)
      JOIN depeg_resolver_event_repair_authorization_uses u ON u.authorization_id = a.id ORDER BY a.id`).all()).toEqual([
      { operation: "identity_update", columns_json: '["start_price","started_at"]', target_table: "depeg_events" },
      { operation: "incident_current_update", columns_json: '["current_started_at"]', target_table: "depeg_resolver_incidents" },
    ]);

    const [incident] = await loadCanonicalIncidents(db, { eventIds: [R.eventId] });
    const row = makeDdrResolverRow({ eventId: R.eventId, stablecoinId: R.stablecoinId, symbol: R.symbol, startedAt: R.startedAt }, { nowSec: NOW });
    const payload = buildV2PublicationBasePayload({
      snapshot: buildDiagnosticSnapshot({ rows: [row], nowSec: NOW, modelAsOf: NOW,
        lineage: { trainingWindow: { start: 1, end: 2 }, eventCount: 1, incidentCount: 1, coinCount: 1, quarantinedCoins: 0 } } as never),
      incidentsByEventId: new Map([[R.eventId, incident as never]]),
      sealed: await loadSealedPublicPredictions(db, { incidentKeys: [R.incidentKey] }),
      firstPublication: [{ publicPredictionId: R.publicPredictionId, incidentKey: R.incidentKey, snapshotToken: "t0", snapshotGeneration: 1, publishedAt: 1798594200 }],
      errata: await loadPredictionErrata(db), snapshotToken: "t", nowSec: NOW,
    }) as { rows: Array<{ kind: string; prediction: { state: string; publicPredictionId: number } }> };
    expect(payload.rows).toMatchObject([{ kind: "invalidated_prediction", prediction: { state: "invalidated", publicPredictionId: 148 } }]);

    await expect(run(LIVE)).rejects.toThrow("409");
  });

  it("survives later detector, tape and Telegram baselines without reverting or announcing a new peak", async () => {
    const { run, get, db, sqlite } = await seed();
    await run(LIVE);
    const repaired = get("SELECT started_at, start_price, peak_deviation_bps, peak_price, ended_at FROM depeg_events");
    const hyusd = (price: number | null, observedAt: number) => ({
      id: R.stablecoinId, symbol: R.symbol, price, priceSource: "coingecko", priceConfidence: "single-source" as const,
      priceUpdatedAt: observedAt, priceObservedAt: observedAt, priceObservedAtMode: "upstream" as const, pegType: "peggedUSD",
      circulating: { peggedUSD: 50_000_000 },
    });
    for (const [offset, price] of [[900, 0.942024], [1800, null], [2700, 0.9179]] as const) {
      vi.setSystemTime((NOW + offset) * 1000);
      await detectDepegEvents(db, [hyusd(price, NOW + offset - 60)]);
    }
    vi.setSystemTime((NOW + 3600) * 1000);
    await detectDepegEvents(db, []);
    expect(sqlite.prepare("SELECT started_at, start_price, peak_deviation_bps, peak_price, ended_at FROM depeg_events").all()).toEqual([repaired]);
    expect(get("SELECT COUNT(*) AS n FROM depeg_pending").n).toBe(0);

    await projectDepegOpened(db);
    await projectDepegPeakWorsened(db);
    expect(sqlite.prepare("SELECT transition, ts, severity, title FROM tape_events WHERE suppressed_at IS NULL").all())
      .toEqual([{ transition: "opened", ts: 1797033600_000, severity: "critical", title: "HYUSD depeg opened (−3285 bps)" }]);
    expect(JSON.parse(String(get(`SELECT value FROM cache WHERE key = '${PEAK_WORSENED_CACHE_KEY}'`).value))).toEqual({ [R.eventId]: 3285 });
    const telegram = get(`SELECT value, updated_at FROM cache WHERE key = '${SNAPSHOT_KEYS.depeg}'`);
    expect(JSON.parse(String(telegram.value))[R.stablecoinId].deviationBps).toBe(3285);
    expect(telegram.updated_at).toBe(7);
  });

  it.each([
    ["the event recovers", `UPDATE depeg_events SET ended_at = ${NOW}`, "eventMatchesReview"],
    ["a public provenance marks the event disputed", `INSERT INTO depeg_event_provenance (event_id, source_kind, public_json, created_at, updated_at)
      VALUES (${R.eventId}, 'live', '{"auditVerdict":"disputed"}', ${NOW}, ${NOW})`, "eventNotDisputed"],
    ["admitted coverage appears", `UPDATE depeg_events SET admitted_coverage_json = '[]'`, "noCompetingOnsetReceipt"],
    ["an earlier event overlaps", `INSERT INTO depeg_events (stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peg_reference)
      VALUES ('hyusd-hylo', 'HYUSD', 'peggedUSD', 'below', -300, 1797100000, 1797200000, 0.97, 1)`, "noOverlappingEvent"],
    ["the opened tape row is missing", `DELETE FROM tape_events`, "openedTapePresent"],
    ["the peak-worsened baseline is missing", `DELETE FROM cache WHERE key = '${PEAK_WORSENED_CACHE_KEY}'`, "peakWorsenedBaselineValid"],
    ["the Telegram baseline belongs to a different event", `UPDATE cache SET value = '{"${R.stablecoinId}":{"eventId":1234,"deviationBps":821}}'
      WHERE key = '${SNAPSHOT_KEYS.depeg}'`, "telegramBaselineValid"],
  ])("writes nothing when %s, before or during the import", async (_label, drift, check) => {
    const { run, dump, sqlite, beforeImport } = await seed();
    let drifted: unknown;
    beforeImport.mockImplementationOnce(() => { sqlite.exec(drift); drifted = dump(); });
    await expect(run(LIVE)).rejects.toThrow("requires-reconciliation");
    expect(drifted).toBeDefined();
    expect(dump()).toEqual(drifted);
    expect(await run(["repair-depeg-onset", "--query", "dry-run=true"])).toMatchObject({ ready: false, failed: [check] });
    await expect(run(LIVE)).rejects.toThrow("409");
    expect(dump()).toEqual(drifted);
  });

  it("never lowers higher existing tape or Telegram peak watermarks", async () => {
    const { run, get, sqlite } = await seed();
    sqlite.prepare(`UPDATE cache SET value = json_set(value, '$."${R.eventId}"', 4000) WHERE key = ?`).run(PEAK_WORSENED_CACHE_KEY);
    sqlite.prepare(`UPDATE cache SET value = json_set(value, '$."${R.stablecoinId}".deviationBps', 4000) WHERE key = ?`).run(SNAPSHOT_KEYS.depeg);
    expect(await run(LIVE)).toMatchObject({ applied: true });
    expect(JSON.parse(String(get(`SELECT value FROM cache WHERE key = '${PEAK_WORSENED_CACHE_KEY}'`).value))).toEqual({ [R.eventId]: 4000 });
    expect(JSON.parse(String(get(`SELECT value FROM cache WHERE key = '${SNAPSHOT_KEYS.depeg}'`).value))[R.stablecoinId].deviationBps).toBe(4000);
  });
});
