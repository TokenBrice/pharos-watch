import { describe, expect, it } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  closeRecoveredPreLockIncidents,
  DDR_FLAP_TOLERANT_MAX_INCIDENT_SPAN_SEC_V1,
  DDR_FLAP_TOLERANT_MAX_LINK_COUNT_V1,
  DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC,
  DDR_PRE_LOCK_CLOSE_SETTLE_MARGIN_SEC_V1,
  DDR_SEALED_TAIL_REGIME_ESCALATION_MIN_PEAK_BPS_V1,
  DDR_SEALED_TAIL_REGIME_ESCALATION_MULTIPLIER_V1,
  ensureCanonicalIncidents,
  loadCanonicalIncidents,
} from "../depeg-resolver-incident-store";
import { recordLockDeferral, recordLockOpportunity } from "../depeg-resolver-lock-opportunity-store";
import {
  loadFirstPublicationMembership,
  loadLatestPublicationManifest,
  loadSealedPublicPredictions,
  sealPublicNoCall,
  sealPublicPrediction,
  writePublicationManifest,
} from "../depeg-resolver-publication-store";
import { authorizeEventRepair, consumeEventRepairAuthorization } from "../depeg-resolver-repair-store";
import { DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD, DDR_FORECAST_READINESS_VERSION } from "@shared/lib/methodology-versions/depeg-resolver";
import { coverageRowForIncident } from "../../cron/depeg-resolver-review/coverage-rows";
import { toCanonicalIncidentInput } from "../../cron/depeg-resolver/utils";
import { DEFAULT_DDR_V2_STORE_CONTRACTS } from "../../cron/depeg-resolver/storage-adapters";
import {
  FLAP_MIGRATION_REPLAY_SCENARIOS,
  ensureIncident,
  insertLiveEvent,
  insertOpenEvent,
  insertPredictionErratum,
  makeSqliteD1,
  sealExistingIncident,
  sealPredictionFixture,
  sealPublicFixture,
  sealedPayloadWithHash,
  seedFlapMigrationIncident,
  withSqliteD1,
  type SqliteD1,
} from "./depeg-resolver-ddrv2-store.test-support";

function incidentClock(nowSec: number) {
  return { nowSec, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000 };
}

function row<T>(db: SqliteD1, sql: string, ...binds: unknown[]): T {
  return db.sqlite.prepare(sql).get(...(binds as never[])) as T;
}

function rows<T>(db: SqliteD1, sql: string, ...binds: unknown[]): T[] {
  return db.sqlite.prepare(sql).all(...(binds as never[])) as T[];
}

function eventInput(eventId: number, startedAt: number, peakDeviationBps = -350, endedAt?: number | null) {
  return { eventId, stablecoinId: "lusd-liquity", pegCurrency: "USD" as const, direction: "below" as const, startedAt, endedAt, peakDeviationBps, source: "live" as const };
}

describe("DDRv2 storage contract cases", () => {
  it("keeps incident event links append-only", async () => withSqliteD1(async (db) => {
    await ensureIncident(db);
    expect(() => db.sqlite.exec("UPDATE depeg_resolver_incident_event_links SET relation = 'merged' WHERE event_id = 1")).toThrow(/append-only/);
  }));

  it.each<[string, Record<string, string | number>, RegExp]>([
    ["assessment relationship", { event_id: -1 }, /linked public_prediction assessment/],
    ["assessment version", { prediction_methodology_version_label: "vOTHER" }, /assessment versions/],
    ["prediction metadata", { lock_timing: "late_freeze" }, /payload prediction fields/],
    ["no-call kind", { outcome_kind: "no_call" }, /no-call payload kind/],
  ])("rejects invalid %s on insert without altering the sealed row", async (_label, mutation, error) => withSqliteD1(async (db) => {
    const { prediction } = await sealPredictionFixture(db);
    const original = row<Record<string, string | number | null>>(db, "SELECT * FROM depeg_resolver_public_predictions WHERE id = ?", prediction.id);
    const candidate = { ...original, ...mutation };
    delete candidate.id;
    const columns = Object.keys(candidate);
    expect(() => db.sqlite.prepare(
      `INSERT INTO depeg_resolver_public_predictions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    ).run(...Object.values(candidate))).toThrow(error);
    expect(rows(db, "SELECT * FROM depeg_resolver_public_predictions")).toEqual([original]);
  }));

  it.each([
    ["peggedREAL", "BRL", "prediction"],
    ["peggedREAL", "BRL", "no_call"],
    ["peggedREAL", "REAL", "prediction"],
    ["peggedREAL", "REAL", "no_call"],
    ["peggedBRL", "BRL", "prediction"],
    ["peggedBRL", "REAL", "prediction"],
  ] as const)("seals the BRZ production identity atomically with %s / %s / %s", async (pegType, pegCurrency, kind) => withSqliteD1(async (db) => {
    // Production event #90801 and the first-observed canonical identity.
    const startedAt = 1791202581;
    const lockedAt = 1791271718;
    insertLiveEvent(db, {
      eventId: 90801, stablecoinId: "brz-transfero", symbol: "BRZ",
      pegCurrency: pegType.slice(6), startedAt, peakDeviationBps: -484,
    });
    const [incident] = await ensureCanonicalIncidents(db, [{
      eventId: 90801, stablecoinId: "brz-transfero", pegCurrency, direction: "below",
      startedAt, peakDeviationBps: -484, source: "live", publicTrackedAtFirstSeen: true,
      sourceFingerprint: "5239ceeafac876f9f6ad4bcdd14446295a21df6ece4aab0e1b334c8c81750bae",
    }], incidentClock(lockedAt));
    if (pegCurrency === "BRL") {
      expect(incident.incidentKey).toBe("ddr2:3d5eaaedeac881a75c738939d446710f");
    }
    const metadata = {
      lockTrigger: "forecast_readiness" as const,
      forecastReadinessScore: 0.8,
      forecastReadinessVersion: DDR_FORECAST_READINESS_VERSION,
      readinessThreshold: DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD,
      backstopAt: startedAt + DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC,
      backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC,
    };
    const sealed = await sealPublicFixture(db, incident.incidentKey, kind, {
      payload: {
        eventId: 90801, stablecoinId: "brz-transfero", symbol: "BRZ", name: "BRZ",
        pegCurrency, startedAt, eligibleAt: lockedAt, lockedAt,
        policyDelaySec: lockedAt - startedAt, eventAgeAtLockSec: lockedAt - startedAt,
        predictionExtras: {
          lockTrigger: metadata.lockTrigger,
          readiness: { score: metadata.forecastReadinessScore, version: metadata.forecastReadinessVersion, threshold: metadata.readinessThreshold },
          backstop: { backstopAt: metadata.backstopAt, delaySec: metadata.backstopDelaySec },
        },
      },
      lock: metadata,
    });
    expect(sealed).toMatchObject({ eventId: 90801, outcomeKind: kind, incidentKey: incident.incidentKey });
    expect(row(db, "SELECT event_id, checkpoint, peg_currency FROM depeg_resolver_assessments WHERE id = ?", sealed.assessmentId))
      .toEqual({ event_id: 90801, checkpoint: "public_prediction", peg_currency: pegCurrency });
    expect(rows(db, "SELECT * FROM depeg_resolver_lock_opportunity_audit WHERE event_id = 90801")).toHaveLength(1);
    const again = await loadSealedPublicPredictions(db, { incidentKeys: [incident.incidentKey] });
    expect(again.map((prediction) => prediction.id)).toEqual([sealed.id]);
    expect(rows(db, "SELECT * FROM depeg_resolver_assessments WHERE event_id = 90801")).toHaveLength(1);
  }));

  it.each([
    ["assessment", "BRL", "USD"],
    ["incident", "USD", "BRL"],
  ] as const)("still rejects a genuine %s currency mismatch and rolls back the entire seal", async (_label, incidentCurrency, assessmentCurrency) => withSqliteD1(async (db) => {
    insertLiveEvent(db, { eventId: 1, stablecoinId: "brz-transfero", symbol: "BRZ", pegCurrency: "REAL", startedAt: 100000 });
    const [incident] = await ensureCanonicalIncidents(db, [{
      eventId: 1, stablecoinId: "brz-transfero", pegCurrency: incidentCurrency, direction: "below",
      startedAt: 100000, peakDeviationBps: -300, source: "live", publicTrackedAtFirstSeen: true,
    }], incidentClock(200000));
    await expect(sealPublicFixture(db, incident.incidentKey, "prediction", {
      payload: { stablecoinId: "brz-transfero", symbol: "BRZ", name: "BRZ", pegCurrency: assessmentCurrency },
    })).rejects.toThrow(/linked public_prediction assessment/);
    expect(rows(db, "SELECT * FROM depeg_resolver_assessments")).toEqual([]);
    expect(rows(db, "SELECT * FROM depeg_resolver_public_predictions")).toEqual([]);
    expect(rows(db, "SELECT * FROM depeg_resolver_prediction_lock_state")).toEqual([]);
    expect(rows(db, "SELECT * FROM depeg_resolver_lock_opportunity_audit")).toEqual([]);
  }));

  it("adopts a BRL canonical successor whose persisted source uses peggedREAL", async () => withSqliteD1(async (db) => {
    insertLiveEvent(db, { eventId: 1, stablecoinId: "brz-transfero", pegCurrency: "REAL", startedAt: 100000, endedAt: 100600 });
    const firstInput = {
      eventId: 1, stablecoinId: "brz-transfero", pegCurrency: "BRL", direction: "below" as const,
      startedAt: 100000, endedAt: 100600, peakDeviationBps: -300, source: "live",
      publicTrackedAtFirstSeen: true,
    };
    const options = incidentClock(100700);
    const [first] = await ensureCanonicalIncidents(db, [firstInput], options);
    insertLiveEvent(db, { eventId: 2, stablecoinId: "brz-transfero", pegCurrency: "REAL", startedAt: 100900 });
    const [successor] = await ensureCanonicalIncidents(db, [{
      ...firstInput, eventId: 2, startedAt: 100900, endedAt: null,
    }], { ...options, nowSec: 101000 });
    expect(successor).toMatchObject({
      incidentKey: first.incidentKey, currentEventId: 2, pegCurrency: "BRL", relation: "repair_replacement",
    });
  }));

  it.each<[string, string, RegExp]>([
    ["stablecoinId", "usdc-circle", /payload identity/],
    ["kind", "no_call", /payload kind must match prediction outcome/],
  ])("rejects inconsistent assessment payload %s", async (field, value, error) => withSqliteD1(async (db) => {
    const { prediction } = await sealPredictionFixture(db);
    const assessment = row<Record<string, string | number | null>>(db, "SELECT * FROM depeg_resolver_assessments WHERE id = ?", prediction.assessmentId);
    const original = row<Record<string, string | number | null>>(db, "SELECT * FROM depeg_resolver_public_predictions WHERE id = ?", prediction.id);
    await withSqliteD1(async (target) => {
    insertOpenEvent(target);
    await ensureIncident(target);
    const payload = JSON.parse(String(assessment.row_json));
    payload[field] = value;
    assessment.row_json = JSON.stringify(payload);
    delete assessment.id;
    const assessmentColumns = Object.keys(assessment);
    const inserted = target.sqlite.prepare(
      `INSERT INTO depeg_resolver_assessments (${assessmentColumns.join(", ")}) VALUES (${assessmentColumns.map(() => "?").join(", ")})`,
    ).run(...Object.values(assessment));
    const candidate: Record<string, string | number | null> = { ...original, assessment_id: Number(inserted.lastInsertRowid), sealed_payload_json: assessment.row_json };
    delete candidate.id;
    const columns = Object.keys(candidate);
    expect(() => target.sqlite.prepare(
      `INSERT INTO depeg_resolver_public_predictions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    ).run(...Object.values(candidate))).toThrow(error);
    expect(rows(target, "SELECT * FROM depeg_resolver_public_predictions")).toEqual([]);
    });
  }));

  it.each(["ust-terra", "iron-iron-finance"])("keeps %s historical membership outside DDR locks/publication", async (id) => withSqliteD1(async (db) => {
    insertLiveEvent(db, { eventId: 1, stablecoinId: id, startedAt: 100000 });
    const input = toCanonicalIncidentInput({
      id: 1, stablecoin_id: id, symbol: id, peg_type: "peggedUSD", direction: "below",
      peak_deviation_bps: -300, started_at: 100000, ended_at: null, recovery_price: null,
      peg_reference: 1, source: "live", confirmation_sources: null, pending_reason: null,
      provenance_replay_run_id: null, provenance_replay_version: null,
    });
    expect(input).toMatchObject({ publicTrackedAtFirstSeen: false, psiOffCatalogAtFirstSeen: true });
    const [incident] = await ensureCanonicalIncidents(db, [input], {
      nowSec: 200000, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000, createdBy: "vitest",
    });
    expect(incident?.policyMembership).toMatchObject({
      policyUniverseIncluded: false, policyUniverseReason: "psi_shadow_excluded",
      publicTrackedAtFirstSeen: false, psiOffCatalogAtFirstSeen: true,
    });
    expect(row(db, "SELECT psi_shadow_at_first_seen, policy_universe_included, policy_universe_reason FROM depeg_resolver_incident_policy_membership WHERE incident_key = ?", incident!.incidentKey))
      .toEqual({ psi_shadow_at_first_seen: 1, policy_universe_included: 0, policy_universe_reason: "psi_shadow_excluded" });
    expect(await loadCanonicalIncidents(db, { stablecoinIds: [id], policyUniverseIncluded: true })).toEqual([]);
    expect(await loadSealedPublicPredictions(db, { incidentKeys: [incident!.incidentKey] })).toEqual([]);
    expect(await loadFirstPublicationMembership(db)).toEqual([]);
  }));

  it("bootstraps incidents, policy membership, lock audit state, and idempotent reads", async () => withSqliteD1(async (db) => {
    const incident = await ensureIncident(db);
    expect(incident).toMatchObject({
      sourceFingerprint: "57575ce509837e748c284019c4ce62a0941aece26a0106ede5775b736270184e",
      incidentKey: "ddr2:2867d8491b313b47ae432676cf15acbb",
      policyMembership: { policyUniverseIncluded: true, policyUniverseReason: "post_effective_public_tracked" },
    });
    expect(row<{ source_fingerprint: string }>(db, "SELECT source_fingerprint FROM depeg_resolver_incidents WHERE incident_key = ?", incident.incidentKey).source_fingerprint).toBe(incident.sourceFingerprint);

    const lock = { incidentKey: incident.incidentKey, eventId: 1, predictionPolicyVersion: "sticky-24h-v1", eligibleAt: 143200, runAt: 143200, action: "deferred", reason: "scheduler unhealthy", healthStatus: "degraded", runId: "ddr:test:deferral", lockTrigger: "forecast_readiness" as const, forecastReadinessScore: 0.81, forecastReadinessVersion: DDR_FORECAST_READINESS_VERSION, readinessThreshold: DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD, backstopAt: 100000 + DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC } as const;
    await recordLockDeferral(db, lock);
    await recordLockDeferral(db, lock);
    await recordLockDeferral(db, { ...lock, runId: "ddr:test:deferral:next", runAt: 144100 });
    const [loaded] = await loadCanonicalIncidents(db, { stablecoinIds: ["lusd-liquity"], predictionPolicyVersion: "sticky-24h-v1", policyUniverseIncluded: true });
    expect(loaded).toMatchObject({ incidentKey: incident.incidentKey, eventId: 1, policyUniverseIncluded: true, lockState: { eligibleAt: 143200, deferralCount: 2, lastDeferralReason: "scheduler unhealthy", lastState: "lock_deferred", lockTrigger: "forecast_readiness", forecastReadinessScore: 0.81, backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC } });
    expect(JSON.parse(loaded?.policyMembership?.registrySnapshotJson ?? "null")).toEqual({ id: "lusd-liquity", symbol: "LUSD" });
    expect(rows<{ run_id: string }>(db, "SELECT run_id FROM depeg_resolver_lock_opportunity_audit WHERE incident_key = ? ORDER BY run_at", incident.incidentKey).map(({ run_id }) => run_id)).toEqual(["ddr:test:deferral", "ddr:test:deferral:next"]);

    const [again] = await ensureCanonicalIncidents(db, [{ eventId: 1, stablecoinId: "lusd-liquity", pegCurrency: "USD", direction: "below", startedAt: 100000, peakDeviationBps: -300, source: "live" }], incidentClock(200100));
    expect(again).toMatchObject({ incidentKey: incident.incidentKey, sourceFingerprint: incident.sourceFingerprint });
    expect(await loadCanonicalIncidents(db, { eventIds: [] })).toEqual([]);
    expect(await loadCanonicalIncidents(db, { limit: 1 })).toHaveLength(1);
  }));

  it.each(["exact-key collision", "missing provenance", "invalid fingerprint"] as const)("rejects %s before unsafe adoption", async (caseName) => withSqliteD1(async (db) => {
    if (caseName === "invalid fingerprint") {
      await expect(ensureCanonicalIncidents(db, [{ ...eventInput(1, 100000, -300), sourceFingerprint: "not-a-hash" }], incidentClock(200000))).rejects.toThrow(/64-character lowercase hex hash/);
      return;
    }
    const incident = await ensureIncident(db, 1, 100500);
    if (caseName === "exact-key collision") insertLiveEvent(db, { eventId: 2, startedAt: 100000, peakDeviationBps: -300 });
    await expect(ensureCanonicalIncidents(db, [eventInput(2, caseName === "exact-key collision" ? 100000 : 100900, caseName === "exact-key collision" ? -300 : -350)], incidentClock(101000))).rejects.toThrow(caseName === "exact-key collision" ? `Unlinked depeg event 2 maps to existing incident ${incident.incidentKey}` : "lacks matching canonical live provenance");
    if (caseName !== "exact-key collision") return;
    const quarantined: number[] = [];
    await expect(ensureCanonicalIncidents(db, [eventInput(2, 100000, -300)], { ...incidentClock(101000), onRepairRequired: (eventId) => quarantined.push(eventId) })).resolves.toEqual([]);
    expect(quarantined).toEqual([2]);
  }));

  it.each(["closed_pre_lock", "superseded"] as const)("quarantines an unlinked event whose key matches a %s incident instead of aborting on UNIQUE", async (state) => withSqliteD1(async (db) => {
    const incident = await ensureIncident(db, 1, 100500);
    db.sqlite.prepare(state === "superseded"
      ? "UPDATE depeg_resolver_incidents SET incident_state = 'superseded' WHERE incident_key = ?"
      : "UPDATE depeg_resolver_incidents SET closed_pre_lock_at = 100600 WHERE incident_key = ?").run(incident.incidentKey);
    insertLiveEvent(db, { eventId: 2, startedAt: 100000, peakDeviationBps: -300 });
    await expect(ensureCanonicalIncidents(db, [eventInput(2, 100000, -300)], incidentClock(101000))).rejects.toThrow(`Unlinked depeg event 2 maps to existing incident ${incident.incidentKey}`);
    const quarantined: number[] = [];
    await expect(ensureCanonicalIncidents(db, [eventInput(2, 100000, -300)], { ...incidentClock(101000), onRepairRequired: (eventId) => quarantined.push(eventId) })).resolves.toEqual([]);
    expect(quarantined).toEqual([2]);
    expect(rows(db, "SELECT incident_key FROM depeg_resolver_incidents")).toHaveLength(1);
  }));

  it.each(["pre-lock", "recovered"] as const)("adopts a nearby %s live event only with ordered provenance", async (kind) => withSqliteD1(async (db) => {
    const incident = await ensureIncident(db, 1, 100500);
    const endedAt = kind === "recovered" ? 101200 : null;
    insertLiveEvent(db, { eventId: 2, startedAt: 100900, endedAt, peakDeviationBps: -350 });
    const [adopted] = await ensureCanonicalIncidents(db, [eventInput(2, 100900, -350, endedAt)], { nowSec: 101300, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000, createdBy: "vitest" });
    expect(adopted).toMatchObject({ incidentKey: incident.incidentKey, eventId: 2, currentEventId: 2, relation: "repair_replacement" });
    expect(row<{ relation: string }>(db, "SELECT relation FROM depeg_resolver_incident_event_links WHERE event_id = 2").relation).toBe("repair_replacement");
  }));

  it("clears a concurrently written pre-lock close marker when adopting a successor event", async () => withSqliteD1(async (db) => {
    insertOpenEvent(db, 1);
    const incident = await ensureIncident(db, 1, 100500);
    db.sqlite.prepare("UPDATE depeg_events SET ended_at = 101200, recovery_price = 1 WHERE id = 1").run();
    insertLiveEvent(db, { eventId: 2, startedAt: 100900, peakDeviationBps: -350 });

    const closeAt = 101200 + DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC + DDR_PRE_LOCK_CLOSE_SETTLE_MARGIN_SEC_V1;
    // Interpose a second resolver execution's closer between the adoption
    // candidate SELECT and its atomic batch: the selected row still had a
    // NULL marker, so the adoption write must clear the raced marker itself.
    const originalPrepare = db.prepare.bind(db);
    const originalBatch = db.batch.bind(db);
    let adoptionPrepared = false;
    let closedByRace = 0;
    Object.assign(db, {
      prepare: (sql: string) => {
        if (sql.includes("UPDATE depeg_resolver_incidents") && sql.includes("current_started_at = ?")) {
          adoptionPrepared = true;
        }
        return originalPrepare(sql);
      },
      batch: async (statements: Parameters<SqliteD1["batch"]>[0]) => {
        if (adoptionPrepared) {
          adoptionPrepared = false;
          closedByRace = await closeRecoveredPreLockIncidents(db, closeAt);
        }
        return originalBatch(statements);
      },
    });

    const [adopted] = await ensureCanonicalIncidents(db, [eventInput(2, 100900, -350)], { nowSec: closeAt, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000, createdBy: "vitest" });

    expect(closedByRace).toBe(1);
    expect(adopted).toMatchObject({ incidentKey: incident.incidentKey, currentEventId: 2, closedPreLockAt: null });
    expect(row<{ closed_pre_lock_at: number | null; current_event_id: number }>(
      db,
      "SELECT closed_pre_lock_at, current_event_id FROM depeg_resolver_incidents WHERE incident_key = ?",
      incident.incidentKey,
    )).toEqual({ closed_pre_lock_at: null, current_event_id: 2 });
    const visible = await loadCanonicalIncidents(db, {});
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({ incidentKey: incident.incidentKey, currentEventId: 2, incidentState: "active" });
  }));

  it("quarantines out-of-order overlaps, but processes clean events in the same batch", async () => withSqliteD1(async (db) => {
    const incident = await ensureIncident(db, 1, 100500);
    insertLiveEvent(db, { eventId: 2, startedAt: 99900 });
    const quarantined: Array<{ eventId: number; reason: string }> = [];
    const [clean] = await ensureCanonicalIncidents(db, [eventInput(2, 99900), eventInput(3, 900000, -200)], { nowSec: 901000, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000, onRepairRequired: (eventId, reason) => quarantined.push({ eventId, reason }) });
    expect(quarantined).toEqual([{ eventId: 2, reason: expect.stringContaining(incident.incidentKey) }]);
    expect(clean?.eventId).toBe(3);
    expect(row<{ count: number }>(db, "SELECT COUNT(*) AS count FROM depeg_resolver_incident_event_links WHERE event_id = 2")).toEqual({ count: 0 });
  }));

  it.each(["link-count", "incident-span"] as const)("quarantines automatic adoption at the %s cap", async (cap) => withSqliteD1(async (db) => {
    const incident = await ensureIncident(db, 1, 100500);
    if (cap === "link-count") {
      for (let index = 1; index < DDR_FLAP_TOLERANT_MAX_LINK_COUNT_V1; index += 1) db.sqlite.prepare(`INSERT INTO depeg_resolver_incident_event_links (incident_key, event_id, relation, repair_authorization_id, linked_at, note) VALUES (?, ?, 'repair_replacement', NULL, ?, 'cap fixture')`).run(incident.incidentKey, 1000 + index, 100500 + index);
    } else {
      const predecessorStartedAt = 100000 + DDR_FLAP_TOLERANT_MAX_INCIDENT_SPAN_SEC_V1 - 3600;
      db.sqlite.prepare(`INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peak_price, recovery_price, peg_reference, source) VALUES (3, 'lusd-liquity', 'LUSD', 'peggedUSD', 'below', -300, ?, NULL, 0.98, 0.97, NULL, 1, 'live')`).run(predecessorStartedAt);
      db.sqlite.prepare(`INSERT INTO depeg_resolver_incident_event_links (incident_key, event_id, relation, repair_authorization_id, linked_at, note) VALUES (?, 3, 'repair_replacement', NULL, ?, 'span fixture predecessor')`).run(incident.incidentKey, predecessorStartedAt);
      db.sqlite.prepare(`INSERT INTO depeg_resolver_incident_revisions (incident_key, previous_event_id, current_event_id, reason, repair_authorization_id, erratum_id, created_at, created_by) VALUES (?, 1, 3, 'span fixture predecessor', NULL, NULL, ?, 'vitest')`).run(incident.incidentKey, predecessorStartedAt);
      db.sqlite.prepare("UPDATE depeg_resolver_incidents SET current_event_id = 3, current_started_at = ?, updated_at = ? WHERE incident_key = ?").run(predecessorStartedAt, predecessorStartedAt, incident.incidentKey);
    }
    const startedAt = cap === "link-count" ? 100900 : 100000 + DDR_FLAP_TOLERANT_MAX_INCIDENT_SPAN_SEC_V1 + 1;
    insertLiveEvent(db, { eventId: 2, startedAt, peakDeviationBps: -350 });
    const quarantined: number[] = [];
    expect(await ensureCanonicalIncidents(db, [eventInput(2, startedAt)], { nowSec: startedAt + 60, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000, onRepairRequired: (eventId) => quarantined.push(eventId) })).toEqual([]);
    expect(quarantined).toEqual([2]);
  }));

  it("closes, resurrects, and finally excludes recovered pre-lock incidents", async () => withSqliteD1(async (db) => {
    const firstStartedAt = 100000;
    const firstEndedAt = firstStartedAt + 900;
    insertOpenEvent(db, 90511);
    const first = await ensureIncident(db, 90511, firstStartedAt + 300);
    db.sqlite.prepare("UPDATE depeg_events SET ended_at = ?, recovery_price = NULL, close_reason = 'recovered-native' WHERE id = ?").run(firstEndedAt, 90511);
    const closeAt = firstEndedAt + DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC + DDR_PRE_LOCK_CLOSE_SETTLE_MARGIN_SEC_V1;
    expect(await closeRecoveredPreLockIncidents(db, closeAt - 1)).toBe(0);
    expect(await closeRecoveredPreLockIncidents(db, closeAt)).toBe(1);
    const [closed] = await loadCanonicalIncidents(db, { incidentKeys: [first.incidentKey], includeSuperseded: true });
    expect(closed).toMatchObject({ incidentState: "closed_pre_lock", closedPreLockAt: closeAt });
    expect(coverageRowForIncident(closed!, { eventId: 90511, currentEventId: 90511, startedAt: firstStartedAt, endedAt: firstEndedAt, recoveryPrice: null, closeReason: "recovered-native", stablecoinStatus: null, terminalObserved: null, terminalEvidenceAt: null, terminalEvidenceInterval: null, terminalEvidencePrecision: null }, closeAt)).toMatchObject({ predictionState: "resolved_before_prediction", coverageCause: "pre_lock_recovered" });
    expect(await loadCanonicalIncidents(db, { incidentKeys: [first.incidentKey] })).toEqual([]);

    const outsideStart = firstEndedAt + DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC + 1;
    const outsideEnd = outsideStart + 900;
    insertLiveEvent(db, { eventId: 90512, startedAt: outsideStart, endedAt: outsideEnd, peakDeviationBps: -325 });
    const [fresh] = await ensureCanonicalIncidents(db, [eventInput(90512, outsideStart, -325, outsideEnd)], incidentClock(outsideEnd + 60));
    expect(fresh?.incidentKey).not.toBe(first.incidentKey);
    const freshCloseAt = outsideEnd + DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC + DDR_PRE_LOCK_CLOSE_SETTLE_MARGIN_SEC_V1;
    expect(await closeRecoveredPreLockIncidents(db, freshCloseAt)).toBe(1);
    const withinStart = outsideEnd + 3600;
    const withinEnd = withinStart + 900;
    insertLiveEvent(db, { eventId: 90513, startedAt: withinStart, endedAt: withinEnd, peakDeviationBps: -350 });
    const [resurrected] = await ensureCanonicalIncidents(db, [eventInput(90513, withinStart, -350, withinEnd)], incidentClock(withinEnd + 60));
    expect(resurrected).toMatchObject({ incidentKey: fresh?.incidentKey, currentEventId: 90513, incidentState: "active", closedPreLockAt: null });
    db.sqlite.prepare("UPDATE depeg_events SET close_reason = 'superseded-direction' WHERE id = 90513").run();
    expect(await closeRecoveredPreLockIncidents(db, withinEnd + DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC + DDR_PRE_LOCK_CLOSE_SETTLE_MARGIN_SEC_V1)).toBe(0);
  }));

  it("does not close a recovered incident after its public outcome is sealed", async () => withSqliteD1(async (db) => {
    const { incident } = await sealPredictionFixture(db);
    db.sqlite.prepare("UPDATE depeg_events SET ended_at = 101000, recovery_price = 1 WHERE id = 1").run();
    expect(await closeRecoveredPreLockIncidents(db, 101000 + DDR_INCIDENT_REOPEN_MERGE_WINDOW_SEC + DDR_PRE_LOCK_CLOSE_SETTLE_MARGIN_SEC_V1)).toBe(0);
    expect(row<{ closed_pre_lock_at: number | null }>(db, "SELECT closed_pre_lock_at FROM depeg_resolver_incidents WHERE incident_key = ?", incident.incidentKey)).toEqual({ closed_pre_lock_at: null });
  }));

  it("uses the current event for adoption recency and keeps same-regime sealed tails bounded", async () => withSqliteD1(async (db) => {
    const incident = await ensureIncident(db, 1, 100500);
    insertLiveEvent(db, { eventId: 2, startedAt: 100900, peakDeviationBps: -350 });
    const [adopted] = await ensureCanonicalIncidents(db, [eventInput(2, 100900)], incidentClock(186400));
    expect(adopted).toMatchObject({ incidentKey: incident.incidentKey, currentEventId: 2 });

    const sealedDb = makeSqliteD1();
    try {
      insertLiveEvent(sealedDb, { eventId: 1, startedAt: 100000, peakDeviationBps: -113 });
      const [sealedIncident] = await ensureCanonicalIncidents(sealedDb, [{ ...eventInput(1, 100000, -113), publicTrackedAtFirstSeen: true, registrySnapshot: { id: "lusd-liquity", symbol: "LUSD" } }], incidentClock(100100));
      await sealExistingIncident(sealedDb, sealedIncident! as Awaited<ReturnType<typeof ensureIncident>>, { lockTimePeakDeviationBps: -300 });
      sealedDb.sqlite.prepare("UPDATE depeg_events SET ended_at = 190000, recovery_price = 1 WHERE id = 1").run();
      insertLiveEvent(sealedDb, { eventId: 2, startedAt: 191000, peakDeviationBps: -1000 });
      const [tail] = await ensureCanonicalIncidents(sealedDb, [eventInput(2, 191000, -1000)], incidentClock(191100));
      expect(tail).toMatchObject({ incidentKey: sealedIncident?.incidentKey, relation: "repair_replacement" });
      expect(row<{ count: number }>(sealedDb, "SELECT COUNT(*) AS count FROM depeg_resolver_incidents WHERE stablecoin_id = 'lusd-liquity'")).toEqual({ count: 1 });
    } finally {
      sealedDb.close();
    }
  }));

  it("writes both automated repair authorizations for a sealed live tail", async () => withSqliteD1(async (db) => {
    const { incident } = await sealPredictionFixture(db);
    insertLiveEvent(db, { eventId: 2, startedAt: 100900, peakDeviationBps: -350 });
    const [tail] = await ensureCanonicalIncidents(db, [eventInput(2, 100900)], incidentClock(201000));
    expect(tail).toMatchObject({ incidentKey: incident.incidentKey, currentEventId: 2, relation: "repair_replacement" });
    expect(rows<{ operation: string; target_table: string }>(db, "SELECT operation, target_table FROM depeg_resolver_event_repair_authorization_uses WHERE event_id = 2 ORDER BY authorization_id")).toEqual([
      { operation: "incident_link", target_table: "depeg_resolver_incident_event_links" },
      { operation: "incident_current_update", target_table: "depeg_resolver_incidents" },
    ]);
  }));

  it("replays every migration flap fixture and preserves the append-only lineage", async () => {
    for (const scenario of FLAP_MIGRATION_REPLAY_SCENARIOS) await withSqliteD1(async (db) => {
      const incident = await seedFlapMigrationIncident(db, scenario);
      scenario.tails.forEach((tail) => insertLiveEvent(db, { ...tail, stablecoinId: scenario.stablecoinId, symbol: scenario.symbol, pegCurrency: scenario.pegCurrency }));
      const inputs = scenario.tails.map((tail) => ({ eventId: tail.eventId, stablecoinId: scenario.stablecoinId, pegCurrency: scenario.pegCurrency, direction: "below" as const, startedAt: tail.startedAt, endedAt: tail.endedAt, peakDeviationBps: tail.peakDeviationBps, source: "live" as const }));
      const incidents = await ensureCanonicalIncidents(db, inputs, { nowSec: Math.max(...scenario.tails.map((tail) => tail.endedAt ?? tail.startedAt)) + 60, predictionPolicyVersion: "sticky-24h-v1", policyDelaySec: 72 * 3600, ddrV2EffectiveAt: 90000, createdBy: "vitest" });
      expect(incidents.map(({ incidentKey }) => incidentKey)).toEqual(scenario.tails.map(() => incident.incidentKey));
      expect(rows<{ event_id: number; relation: string }>(db, `SELECT event_id, relation FROM depeg_resolver_incident_event_links WHERE event_id IN (${scenario.tails.map(() => "?").join(",")}) ORDER BY linked_at, event_id`, ...scenario.tails.map(({ eventId }) => eventId))).toEqual(scenario.tails.map(({ eventId }) => ({ event_id: eventId, relation: "repair_replacement" })));
    });
  });

  it("splits a sealed regime escalation and seals each resulting incident", async () => withSqliteD1(async (db) => {
    expect(DDR_SEALED_TAIL_REGIME_ESCALATION_MIN_PEAK_BPS_V1).toBe(1000);
    expect(DDR_SEALED_TAIL_REGIME_ESCALATION_MULTIPLIER_V1).toBe(4);
    const first = { eventId: 90130, stablecoinId: "mim-abracadabra", symbol: "MIM", pegCurrency: "USD", startedAt: 1780937476, endedAt: 1780980688, peakDeviationBps: -113 };
    insertLiveEvent(db, { ...first, endedAt: null });
    const [graded] = await ensureCanonicalIncidents(db, [{ ...eventInput(first.eventId, first.startedAt, first.peakDeviationBps), stablecoinId: first.stablecoinId, pegCurrency: first.pegCurrency, publicTrackedAtFirstSeen: true, registrySnapshot: { id: first.stablecoinId, symbol: first.symbol } }], { nowSec: first.startedAt + 60, policyDelaySec: 3600, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: first.startedAt - 1 });
    await sealExistingIncident(db, graded! as Awaited<ReturnType<typeof ensureIncident>>, { eventId: first.eventId, stablecoinId: first.stablecoinId, symbol: first.symbol, name: "Magic Internet Money", startedAt: first.startedAt, lockTimePeakDeviationBps: first.peakDeviationBps, policyDelaySec: 3600 });
    db.sqlite.prepare("UPDATE depeg_events SET ended_at = ?, recovery_price = ? WHERE id = ?").run(first.endedAt, 1, first.eventId);
    const terminal = { ...first, eventId: 90141, startedAt: 1780997700, endedAt: null, peakDeviationBps: -9201 };
    insertLiveEvent(db, terminal);
    const [split] = await ensureCanonicalIncidents(db, [{ ...eventInput(terminal.eventId, terminal.startedAt, terminal.peakDeviationBps), stablecoinId: terminal.stablecoinId, pegCurrency: terminal.pegCurrency, publicTrackedAtFirstSeen: true, registrySnapshot: { id: terminal.stablecoinId, symbol: terminal.symbol } }], { nowSec: terminal.startedAt + 60, policyDelaySec: 3600, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: first.startedAt - 1 });
    expect(split).toMatchObject({ relation: "observed" });
    expect(row<{ relation: string; from_incident_key: string; to_incident_key: string }>(db, "SELECT relation, from_incident_key, to_incident_key FROM depeg_resolver_incident_lineage WHERE from_incident_key = ?", split!.incidentKey)).toEqual({ relation: "split_from", from_incident_key: split!.incidentKey, to_incident_key: graded!.incidentKey });
    await sealExistingIncident(db, split! as Awaited<ReturnType<typeof ensureIncident>>, { eventId: terminal.eventId, stablecoinId: terminal.stablecoinId, symbol: terminal.symbol, name: "Magic Internet Money", startedAt: terminal.startedAt, lockTimePeakDeviationBps: terminal.peakDeviationBps, policyDelaySec: 3600 });
    expect(row<{ count: number }>(db, "SELECT COUNT(*) AS count FROM depeg_resolver_public_predictions")).toEqual({ count: 2 });
  }));

  it("authorizes sealed-tail adoption across races and close-gap reopening", async () => withSqliteD1(async (db) => {
    const { incident } = await sealPredictionFixture(db);
    insertLiveEvent(db, { eventId: 2, startedAt: 100900, peakDeviationBps: -350 });
    let raced = false;
    const raceDb = { ...db, batch: async (statements: D1PreparedStatement[]) => { if (!raced) { raced = true; await sealExistingIncident(db, incident); } return db.batch(statements); } } as SqliteD1;
    const [tail] = await ensureCanonicalIncidents(raceDb, [eventInput(2, 100900)], incidentClock(201000));
    expect(tail?.incidentKey).toBe(incident.incidentKey);
    expect(row<{ count: number }>(db, "SELECT COUNT(*) AS count FROM depeg_resolver_event_repair_authorization_uses WHERE event_id = 2")).toEqual({ count: 2 });

    const reopenDb = makeSqliteD1();
    try {
      const { incident: reopenIncident } = await sealPredictionFixture(reopenDb);
      reopenDb.sqlite.prepare("UPDATE depeg_events SET ended_at = 1000000, recovery_price = 1.0001 WHERE id = 1").run();
      insertLiveEvent(reopenDb, { eventId: 2, startedAt: 1007200, peakDeviationBps: -425 });
      const [reopened] = await ensureCanonicalIncidents(reopenDb, [eventInput(2, 1007200, -425)], incidentClock(1008000));
      expect(reopened).toMatchObject({ incidentKey: reopenIncident.incidentKey, currentEventId: 2, relation: "repair_replacement" });
    } finally {
      reopenDb.close();
    }
  }));

  it("maps superseded links and leaves non-live sealed overlaps for manual repair", async () => withSqliteD1(async (db) => {
    const { incident } = await sealPredictionFixture(db);
    db.sqlite.prepare(`INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peak_price, recovery_price, peg_reference, source) VALUES (2, 'lusd-liquity', 'LUSD', 'peggedUSD', 'below', -425, 1007200, NULL, 0.96, 0.9575, NULL, 1, 'live')`).run();
    db.sqlite.prepare(`INSERT INTO depeg_resolver_incident_event_links (incident_key, event_id, relation, repair_authorization_id, linked_at, note) VALUES ('ddr2:${"a".repeat(32)}', 2, 'observed', NULL, 1007201, 'duplicate incident link')`).run();
    db.sqlite.prepare(`INSERT INTO depeg_resolver_incidents (incident_key, stablecoin_id, peg_currency, direction, first_event_id, current_event_id, first_started_at, current_started_at, first_observed_peak_bucket_bps, incident_state, superseded_by_incident_key, source_fingerprint, created_at, updated_at) VALUES ('ddr2:${"a".repeat(32)}', 'lusd-liquity', 'USD', 'below', 2, 2, 1007200, 1007200, 425, 'superseded', ?, '${"a".repeat(64)}', 1007201, 1007201)`).run(incident.incidentKey);
    expect(await loadCanonicalIncidents(db, { eventIds: [2], includeSuperseded: true, policyDelaySec: 86400 })).toSatisfy((items) => items[0]?.incidentKey === incident.incidentKey && items[0]?.startedAt === 100000);
    await expect(ensureCanonicalIncidents(db, [{ ...eventInput(4, 100900), source: "backfill" }], incidentClock(201000))).rejects.toThrow(/explicit repair required/);
  }));

  it("quarantines repair-required events without aborting clean work and propagates D1 reads", async () => {
    await withSqliteD1(async (db) => {
      const { incident } = await sealPredictionFixture(db);
      const quarantined: number[] = [];
      const [clean] = await ensureCanonicalIncidents(db, [{ ...eventInput(2, 100900), source: "backfill" }, eventInput(3, 900000, -200)], { nowSec: 901000, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: 90000, onRepairRequired: (eventId) => quarantined.push(eventId) });
      expect(quarantined).toEqual([2]);
      expect(clean?.eventId).toBe(3);
      expect(incident.incidentKey).toMatch(/^ddr2:/);
    });
    const db = mockD1([{ match: "FROM depeg_resolver_incidents i", rows: [], throwError: new Error("D1_ERROR: incident read failed") }]);
    await expect(loadCanonicalIncidents(db, { stablecoinIds: ["lusd-liquity"] })).rejects.toThrow("D1_ERROR: incident read failed");
  });

  it("seals idempotent predictions, stores readiness/backstop locks, and preserves no-call fields", async () => withSqliteD1(async (db) => {
    const { incident, prediction } = await sealPredictionFixture(db);
    expect(prediction).toMatchObject({ incidentKey: incident.incidentKey, rowHash: expect.stringMatching(/^[0-9a-f]{64}$/), lockTrigger: null, backstopAt: null });
    const [throughPort] = await DEFAULT_DDR_V2_STORE_CONTRACTS.loadSealedPublicPredictions(db, { publicPredictionIds: [prediction.id] });
    const persisted = row<{ sealed_payload_json: string; row_hash: string }>(db, "SELECT sealed_payload_json, row_hash FROM depeg_resolver_public_predictions WHERE id = ?", prediction.id);
    expect(throughPort).toEqual(prediction);
    expect(throughPort?.sealedPayloadJson).toBe(persisted.sealed_payload_json);
    expect(throughPort?.rowHash).toBe(persisted.row_hash);
    expect(throughPort?.sealedPayload).toEqual(JSON.parse(persisted.sealed_payload_json));
    expect(throughPort).not.toHaveProperty("publicPredictionId");
    const duplicate = sealedPayloadWithHash(incident.incidentKey);
    expect((await sealPublicPrediction(db, { incidentKey: incident.incidentKey, eventId: 1, stablecoinId: "lusd-liquity", symbol: "LUSD", name: "Liquity USD", pegCurrency: "USD", governance: "decentralized", direction: "below", startedAt: 100000, assessedAt: 186500, eventAgeSec: 86500, methodologyVersion: "2.1", methodologyVersionLabel: "v2.1", resolutionRubricVersion: "resolution-rubric-v2", durationModelVersion: "duration-landmark-v2", incidentGroupingVersion: "incident-group-v2", supportRulesVersion: "support-rules-v2", resolutionTier: "recovery_likely", durationSuppressed: false, sealedPayload: duplicate.payload, rowHash: duplicate.rowHash, predictionPolicyVersion: "sticky-24h-v1", policyDelaySec: 86400, eligibleAt: 186400, lockedAt: 186500, eventAgeAtLockSec: 86500, lockTiming: "late_freeze", createdAt: 186501 })).id).toBe(prediction.id);
    expect(() => db.sqlite.exec("UPDATE depeg_resolver_assessments SET row_json = '{}' WHERE checkpoint = 'public_prediction'")).toThrow(/immutable/);

    const readinessDb = makeSqliteD1();
    try {
      insertOpenEvent(readinessDb);
      const readinessIncident = await ensureIncident(readinessDb);
      const readiness = await sealPublicFixture(readinessDb, readinessIncident.incidentKey, "prediction", { payload: { eligibleAt: 143200, lockedAt: 143200, eventAgeAtLockSec: 43200, policyDelaySec: 43200, predictionExtras: { lockTrigger: "forecast_readiness", readiness: { version: DDR_FORECAST_READINESS_VERSION, score: 0.92, threshold: 0.9, strictEarlyLockReady: true, reasons: [], components: [] }, backstop: { version: DDR_FORECAST_READINESS_VERSION, delaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, backstopAt: 100000 + DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, reached: false } } }, lock: { lockTrigger: "forecast_readiness", forecastReadinessScore: 0.92, forecastReadinessVersion: DDR_FORECAST_READINESS_VERSION, readinessThreshold: 0.9, backstopAt: 100000 + DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC } });
      expect(readiness).toMatchObject({ lockTrigger: "forecast_readiness", forecastReadinessScore: 0.92, readinessThreshold: 0.9 });
    } finally {
      readinessDb.close();
    }

    const noCallDb = makeSqliteD1();
    try {
      insertOpenEvent(noCallDb);
      const noCallIncident = await ensureIncident(noCallDb);
      const noCall = await sealPublicFixture(noCallDb, noCallIncident.incidentKey, "no_call", { payload: { eligibleAt: 359200, lockedAt: 359200, eventAgeAtLockSec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, policyDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, predictionExtras: { lockTrigger: "readiness_backstop", readiness: { version: DDR_FORECAST_READINESS_VERSION, score: 0.61, threshold: DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD, strictEarlyLockReady: false, reasons: [], components: [] }, backstop: { version: DDR_FORECAST_READINESS_VERSION, delaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, backstopAt: 359200, reached: true } } }, lock: { lockTrigger: "readiness_backstop", forecastReadinessScore: 0.61, forecastReadinessVersion: DDR_FORECAST_READINESS_VERSION, readinessThreshold: DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD, backstopAt: 359200, backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC } });
      expect(noCall).toMatchObject({ outcomeKind: "no_call", lockTrigger: "readiness_backstop", forecastReadinessScore: 0.61 });
      const flat = row<{ resolution_tier: string; duration_suppressed: number; horizons_json: string; factors_json: string }>(noCallDb, "SELECT resolution_tier, duration_suppressed, horizons_json, factors_json FROM depeg_resolver_assessments WHERE checkpoint = 'public_prediction' ORDER BY id DESC");
      expect({ ...flat, horizons: JSON.parse(flat.horizons_json), factors: JSON.parse(flat.factors_json) }).toMatchObject({ resolution_tier: "insufficient_signal", duration_suppressed: 1, horizons: [], factors: [] });
    } finally {
      noCallDb.close();
    }
  }));

  it.each(["invalid delay", "invalid score"] as const)("rejects readiness %s at the storage boundary", async (caseName) => withSqliteD1(async (db) => {
    insertOpenEvent(db);
    const incident = await ensureIncident(db);
    if (caseName === "invalid score") {
      await expect(recordLockOpportunity(db, { incidentKey: incident.incidentKey, eventId: 1, predictionPolicyVersion: "sticky-24h-v1", eligibleAt: 143200, runAt: 143200, action: "pending", reason: null, healthStatus: "healthy", lockTrigger: "forecast_readiness", forecastReadinessScore: 1.01, forecastReadinessVersion: DDR_FORECAST_READINESS_VERSION, readinessThreshold: DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD, backstopAt: 100000 + DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC })).rejects.toThrow(/\[0, 1\]/);
      return;
    }
    const backstopAt = 143200;
    const { payload, rowHash } = sealedPayloadWithHash(incident.incidentKey, "no_call", { eligibleAt: backstopAt, lockedAt: backstopAt, eventAgeAtLockSec: 43200, policyDelaySec: 43200, predictionExtras: { lockTrigger: "readiness_backstop", backstop: { version: DDR_FORECAST_READINESS_VERSION, delaySec: 43200, backstopAt, reached: true } } });
    await expect(sealPublicNoCall(db, { incidentKey: incident.incidentKey, eventId: 1, stablecoinId: "lusd-liquity", symbol: "LUSD", name: "Liquity USD", pegCurrency: "USD", governance: "decentralized", direction: "below", startedAt: 100000, assessedAt: backstopAt, eventAgeSec: 43200, methodologyVersion: "2.0", methodologyVersionLabel: "v2.0", resolutionRubricVersion: "resolution-rubric-v2", durationModelVersion: "duration-landmark-v2", incidentGroupingVersion: "incident-group-v2", supportRulesVersion: "support-rules-v2", sealedPayload: payload, rowHash, predictionPolicyVersion: "sticky-24h-v1", policyDelaySec: 43200, eligibleAt: backstopAt, lockedAt: backstopAt, eventAgeAtLockSec: 43200, lockTiming: "on_time", createdAt: backstopAt + 1, lockTrigger: "readiness_backstop", backstopAt, backstopDelaySec: 43200 })).rejects.toThrow(/readiness-72h backstop delay/);
  }));

  it("overwrites pending lock metadata with the sealed backstop metadata", async () => withSqliteD1(async (db) => {
    insertOpenEvent(db);
    const incident = await ensureIncident(db);
    const backstopAt = 100000 + DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC;
    await recordLockOpportunity(db, { incidentKey: incident.incidentKey, eventId: 1, predictionPolicyVersion: "sticky-24h-v1", eligibleAt: 143200, runAt: 143200, action: "pending", reason: null, healthStatus: "healthy", lockTrigger: "forecast_readiness", forecastReadinessScore: 0.92, forecastReadinessVersion: DDR_FORECAST_READINESS_VERSION, readinessThreshold: DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD, backstopAt, backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC });
    await sealPublicFixture(db, incident.incidentKey, "no_call", { payload: { eligibleAt: backstopAt, lockedAt: backstopAt, eventAgeAtLockSec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, policyDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, predictionExtras: { lockTrigger: "readiness_backstop", readiness: { version: DDR_FORECAST_READINESS_VERSION, score: 0.61, threshold: DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD, strictEarlyLockReady: false, reasons: [], components: [] }, backstop: { version: DDR_FORECAST_READINESS_VERSION, delaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC, backstopAt, reached: true } } }, lock: { lockTrigger: "readiness_backstop", forecastReadinessScore: 0.61, forecastReadinessVersion: DDR_FORECAST_READINESS_VERSION, readinessThreshold: DDR_FORECAST_READINESS_STRICT_EARLY_LOCK_THRESHOLD, backstopAt, backstopDelaySec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC } });
    expect(row(db, "SELECT last_state, lock_trigger, forecast_readiness_score, backstop_at, backstop_delay_sec FROM depeg_resolver_prediction_lock_state WHERE incident_key = ?", incident.incidentKey)).toEqual({ last_state: "no_call", lock_trigger: "readiness_backstop", forecast_readiness_score: 0.61, backstop_at: backstopAt, backstop_delay_sec: DDR_FORECAST_READINESS_BACKSTOP_DELAY_SEC });
  }));

  it("rejects malformed sealed payloads and supports append-only errata repair", async () => withSqliteD1(async (db) => {
    const { incident, prediction } = await sealPredictionFixture(db);
    const erratumId = insertPredictionErratum(db, { publicPredictionId: prediction.id, incidentKey: incident.incidentKey, eventId: 1, assessmentId: prediction.assessmentId, reason: "event_identity_error", operatorNote: "test repair evidence", rowHashBefore: prediction.rowHash, createdAt: 190000, createdBy: "vitest" });
    expect(erratumId).toBeGreaterThan(0);
    expect(() => db.sqlite.exec("UPDATE depeg_resolver_prediction_errata SET operator_note = 'mutated'")).toThrow(/append-only/);
    const authorization = await authorizeEventRepair(db, { eventId: 1, incidentKey: incident.incidentKey, operation: "identity_update", columns: ["started_at"], reason: "correct start timestamp", createdAt: 190010, expiresAt: 4102444800, createdBy: "vitest" });
    await consumeEventRepairAuthorization(db, { authorizationId: authorization.id, eventId: 1, incidentKey: incident.incidentKey, operation: "identity_update", consumedAt: 190011, consumer: "vitest" });
    expect(() => db.sqlite.exec("UPDATE depeg_events SET started_at = 100001 WHERE id = 1")).not.toThrow();
    expect(() => db.sqlite.exec("UPDATE depeg_events SET started_at = 100002 WHERE id = 1")).toThrow(/authorization/);
    await expect(consumeEventRepairAuthorization(db, { authorizationId: authorization.id, eventId: 1, incidentKey: incident.incidentKey, operation: "identity_update", consumedAt: 190012, consumer: "vitest" })).rejects.toThrow();
    expect(() => insertPredictionErratum(db, { publicPredictionId: prediction.id, incidentKey: incident.incidentKey, eventId: 1, assessmentId: prediction.assessmentId, reason: "hash_mismatch", operatorNote: "bad replacement hash", replacementRowHash: "not-a-hash", createdAt: 190000, createdBy: "vitest" })).toThrow(/CHECK constraint failed/);

    db.sqlite.exec("DROP TRIGGER trg_ddr_public_predictions_no_update");
    db.sqlite.exec("PRAGMA ignore_check_constraints = ON");
    db.sqlite.prepare("UPDATE depeg_resolver_public_predictions SET sealed_payload_json = ? WHERE id = ?").run("{bad", prediction.id);
    await expect(loadSealedPublicPredictions(db, { publicPredictionIds: [prediction.id] })).rejects.toThrow(/valid JSON/);
  }));

  it("finalizes compressed publication manifests atomically and retains the first membership", async () => withSqliteD1(async (db) => {
    const { prediction } = await sealPredictionFixture(db);
    const raw = sealedPayloadWithHash(prediction.incidentKey).payload;
    const manifestRow = { ...raw, prediction: { ...(raw.prediction as Record<string, unknown>), publicPredictionId: prediction.id, state: "frozen", publishedAt: 200000, publicationSnapshotToken: "ddrpub:test:1", snapshotGeneration: 2 } };
    const basePayload = { _meta: { publicPredictionIds: [prediction.id], publicPredictionRowHashes: { [prediction.id]: prediction.rowHash } }, rows: [manifestRow] };
    await expect(writePublicationManifest(db, { snapshotToken: "ddrpub:test:mutated", snapshotGeneration: 2, publishedAt: 199999, validatorVersion: "vitest", basePayload: { ...basePayload, rows: [{ ...manifestRow, frozen: { ...(manifestRow.frozen as Record<string, unknown>), tampered: true } }] } })).rejects.toThrow(/canonical hash/);
    await expect(writePublicationManifest(db, { snapshotGeneration: 2, publishedAt: 199999,
      basePayload: { ...basePayload, _meta: { publicPredictionIds: [], publicPredictionRowHashes: {} } },
    })).rejects.toThrow(/undeclared/);
    const first = await writePublicationManifest(db, { snapshotToken: "ddrpub:test:1", snapshotGeneration: 2, publishedAt: 200000, validatorVersion: "vitest", basePayload });
    expect(first).toMatchObject({ publicPredictionIds: [prediction.id], publicPredictionCount: 1, publicPredictionRowHashes: { [prediction.id]: prediction.rowHash } });
    expect(() => db.sqlite.prepare("UPDATE depeg_resolver_publication_snapshots_v2 SET validator_version = 'tampered' WHERE snapshot_token = ?").run(first.snapshotToken)).toThrow(/append-only/);
    const storage = row<{ base_payload_bytes: number; compressed_payload_bytes: number }>(db, "SELECT base_payload_bytes, compressed_payload_bytes FROM depeg_resolver_publication_snapshots_v2 WHERE snapshot_token = ?", first.snapshotToken);
    expect(storage.compressed_payload_bytes).toBeLessThan(storage.base_payload_bytes);
    await writePublicationManifest(db, { snapshotToken: "ddrpub:test:2", snapshotGeneration: 2, publishedAt: 200100, validatorVersion: "vitest", basePayload });
    expect(await loadFirstPublicationMembership(db, { predictionPolicyVersion: "other-policy" })).toEqual([]);
    expect(await loadFirstPublicationMembership(db, { publicPredictionIds: [prediction.id] })).toMatchObject([{ snapshotToken: "ddrpub:test:1" }]);
    expect(await loadLatestPublicationManifest(db)).toMatchObject({ snapshotToken: "ddrpub:test:2", snapshotSequence: 2, snapshotGeneration: 2, publicPredictionCount: 1, validatorVersion: "vitest" });
    expect(row<{ count: number }>(db, "SELECT COUNT(*) AS count FROM depeg_resolver_publication_snapshots")).toEqual({ count: 0 });
  }));

  it("chooses a valid legacy manifest, rejects malformed metadata, and propagates batch failures", async () => {
    await withSqliteD1(async (db) => {
      const compressed = await writePublicationManifest(db, { snapshotToken: "ddrpub:test:compressed", snapshotGeneration: 2, publishedAt: 200000, validatorVersion: "vitest", basePayload: { _meta: { publicPredictionIds: [], publicPredictionRowHashes: {} }, rows: [] } });
      db.sqlite.prepare(`INSERT INTO depeg_resolver_publication_snapshots (snapshot_token, snapshot_kind, snapshot_sequence, snapshot_generation, published_at, base_payload_hash, public_prediction_ids_hash, public_prediction_ids_json, public_prediction_row_hashes_json, base_payload_json, base_row_count, public_prediction_count, created_at) VALUES (?, 'ddr_public', 2, 2, ?, ?, ?, '[]', '{}', ?, 0, 0, ?)`).run("ddrpub:test:legacy", 200100, compressed.basePayloadHash, compressed.publicPredictionIdsHash, compressed.basePayloadJson, 200100);
      db.sqlite.prepare(`INSERT INTO depeg_resolver_publication_snapshot_finalizations (snapshot_token, finalized_at, validator_version, validated_base_payload_hash, validated_public_prediction_ids_hash, validated_public_prediction_row_hashes_json, validated_base_row_count, validated_public_prediction_count) VALUES (?, ?, 'vitest-legacy', ?, ?, '{}', 0, 0)`).run("ddrpub:test:legacy", 200100, compressed.basePayloadHash, compressed.publicPredictionIdsHash);
      expect(await loadLatestPublicationManifest(db)).toMatchObject({ snapshotToken: "ddrpub:test:legacy", validatorVersion: "vitest-legacy" });
      db.sqlite.exec("DROP TRIGGER trg_ddr_publication_snapshots_v2_no_delete");
      db.sqlite.prepare("DELETE FROM depeg_resolver_publication_snapshots_v2").run();
      expect(await loadLatestPublicationManifest(db)).toMatchObject({ snapshotToken: "ddrpub:test:legacy" });
    });
    const db = mockD1([{ match: "INSERT INTO depeg_resolver_publication_snapshots", rows: [], throwError: new Error("D1_ERROR: manifest batch failed") }, { match: "s.base_payload_content_hash", rows: [] }]);
    await expect(writePublicationManifest(db, { snapshotToken: "ddrpub:test:empty", snapshotGeneration: 2, publishedAt: 200000, validatorVersion: "vitest", basePayload: { _meta: { publicPredictionIds: [], publicPredictionRowHashes: {} }, rows: [] } })).rejects.toThrow("D1_ERROR: manifest batch failed");
  });

  it("rejects malformed publication metadata and records deduplicated retry state", async () => withSqliteD1(async (db) => {
    const { prediction, incident } = await sealPredictionFixture(db);
    const raw = sealedPayloadWithHash(prediction.incidentKey).payload;
    const payload = { ...raw, prediction: { ...(raw.prediction as Record<string, unknown>), publicPredictionId: prediction.id, state: "frozen", publishedAt: 200000, publicationSnapshotToken: "ddrpub:test:bad-json", snapshotGeneration: 2 } };
    await writePublicationManifest(db, { snapshotToken: "ddrpub:test:bad-json", snapshotGeneration: 2, publishedAt: 200000, validatorVersion: "vitest", basePayload: { _meta: { publicPredictionIds: [prediction.id], publicPredictionRowHashes: { [prediction.id]: prediction.rowHash } }, rows: [payload] } });
    db.sqlite.exec("DROP TRIGGER trg_ddr_publication_snapshots_v2_no_update");
    const stored = row<{ base_payload_bytes: number }>(db, "SELECT base_payload_bytes FROM depeg_resolver_publication_snapshots_v2 WHERE snapshot_token = ?", "ddrpub:test:bad-json");
    db.sqlite.prepare("UPDATE depeg_resolver_publication_snapshots_v2 SET base_payload_bytes = ? WHERE snapshot_token = ?").run(stored.base_payload_bytes + 1, "ddrpub:test:bad-json");
    await expect(loadLatestPublicationManifest(db)).rejects.toThrow(/payload length mismatch/);
    db.sqlite.prepare("UPDATE depeg_resolver_publication_snapshots_v2 SET base_payload_bytes = 1 WHERE snapshot_token = ?").run("ddrpub:test:bad-json");
    await expect(loadLatestPublicationManifest(db)).rejects.toThrow(/declared uncompressed byte length/);
    db.sqlite.prepare("UPDATE depeg_resolver_publication_snapshots_v2 SET base_payload_bytes = ?, public_prediction_ids_json = ? WHERE snapshot_token = ?").run(stored.base_payload_bytes, "{}", "ddrpub:test:bad-json");
    await expect(loadLatestPublicationManifest(db)).rejects.toThrow(/publicPredictionIdsJson must be a JSON array/);

    const retry = { incidentKey: incident.incidentKey, eventId: 1, predictionPolicyVersion: "sticky-24h-v1", eligibleAt: 186400, runAt: 200000, action: "publication_retry_pending", reason: "manifest write failed", healthStatus: "healthy", runId: "ddr:test:publication-retry" } as const;
    await recordLockOpportunity(db, retry);
    await recordLockOpportunity(db, retry);
    expect(row<{ last_state: string }>(db, "SELECT last_state FROM depeg_resolver_prediction_lock_state WHERE incident_key = ?", incident.incidentKey)).toEqual({ last_state: "publication_retry_pending" });
    expect(row<{ count: number }>(db, "SELECT COUNT(*) AS count FROM depeg_resolver_lock_opportunity_audit WHERE incident_key = ? AND action = 'publication_retry_pending'", incident.incidentKey)).toEqual({ count: 1 });

    await recordLockOpportunity(db, { ...retry, action: "published", reason: null });
    expect(row<{ last_state: string }>(db, "SELECT last_state FROM depeg_resolver_prediction_lock_state WHERE incident_key = ?", incident.incidentKey)).toEqual({ last_state: "published" });
    expect(row<{ count: number }>(db, "SELECT COUNT(*) AS count FROM depeg_resolver_lock_opportunity_audit WHERE incident_key = ? AND action = 'published'", incident.incidentKey)).toEqual({ count: 1 });
  }));
});
