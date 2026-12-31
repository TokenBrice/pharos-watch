import { afterEach, describe, expect, it, vi, expectTypeOf } from "vitest";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { computeLiveReserveConfigFingerprint } from "@shared/lib/live-reserve-adapters";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import { runWithOverloadRetry } from "../d1-overload-retry";
import { beginLiveReserveCheckpoint } from "../reserve-checkpoint";
import { ACCEPTED_RESERVE_GENERATION_KEY, acceptedReserveMetadataMap, assessConsumedRedemptionReserves as assessReserves, CONSUMED_RESERVE_CARRY_FORWARD_SEC, consumedReserveInput, loadAcceptedReserveGeneration as loadGeneration, sealAcceptedReserveGeneration } from "../accepted-reserve-generation";
import { assessReserveSnapshotFreshness, evaluateLiveReserveAdmission } from "../live-reserves/store-snapshot-state";
import { ReserveFeedReviewSchema, type ReserveFeedReview as Review } from "@shared/types/live-reserves";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { RESERVE_FEED_REVIEWS, matchReserveFeedReview as matchReview, resolveReserveFeedReviews as resolveReviews } from "../reserve-feed-reviews";
import type { ReserveSyncStateRecord as State } from "../live-reserves/store-shared";
import { evaluateReserveCompositionStatus } from "../status/evaluation-rules";
import { makeReserveComposition } from "@shared/types/__tests__/status.test-support";
import { YUZU_REVIEW as review } from "./live-reserves-store.test-support";
import {
  evaluateReserveCompositionCensus,
  parseReserveCompositionCensusState,
  summarizeReserveCompositionCensus,
} from "../live-reserves/reserve-composition-census";

const CLOCK = 1_790_000_000;
const ASSET = "iusd-infinifi";
const coin = ACTIVE_META_BY_ID.get(ASSET)!;
const fingerprint = computeLiveReserveConfigFingerprint(coin.liveReservesConfig!);
const openDatabases: Array<{ close(): void }> = [];
function completeQueue(sqlite: ReturnType<typeof createLatestSchemaSqlite>["sqlite"], slot: number) {
  sqlite.prepare(`UPDATE worker_scheduled_checkpoints SET queue_hash = 'test', items_done = 2, items_total = 2, next_item_key = NULL, child_dispositions_json = '{"sync-live-reserves":"running"}' WHERE slot_started_at = ?`).run(slot);
}

async function harness(slot = CLOCK, fetchedAt = CLOCK - 60) {
  const sqlite = createLatestSchemaSqlite().sqlite;
  openDatabases.push(sqlite);
  const db = createSqliteD1(sqlite);
  const identity = await beginLiveReserveCheckpoint(db, { slotStartedAt: slot, invocationId: `owner:${slot}`, nowSec: CLOCK });
  completeQueue(sqlite, slot);
  sqlite.prepare(`INSERT INTO reserve_composition (stablecoin_id, slices, fetched_at, source, attempt_id, metadata, warning_count, warnings, adapter_source_model, adapter_evidence_class, config_fingerprint) VALUES (?, ?, ?, ?, 'success', ?, 0, '[]', 'dynamic-mix', 'independent', ?)`).run(ASSET, '[{"name":"Cash","pct":100,"risk":"low"}]', fetchedAt, coin.liveReservesConfig!.adapter, '{"freshnessMode":"not-applicable","redemption":{"capacityUsd":1000000}}', fingerprint);
  sqlite.prepare(`INSERT INTO reserve_sync_state (stablecoin_id, adapter_key, breaker_key, last_attempted_at, last_success_at, last_status, warning_count, warnings, metadata, last_attempt_id, last_success_attempt_id) VALUES (?, ?, 'breaker', ?, ?, 'error', 0, '[]', '{}', 'failed-latest', 'success')`).run(ASSET, coin.liveReservesConfig!.adapter, CLOCK, fetchedAt);
  const ids = [ASSET, "missing-member"];
  const seal = (
    status: Parameters<typeof sealAcceptedReserveGeneration>[4]["status"],
    completedAt = CLOCK,
    checkpoint = identity,
    options?: Parameters<typeof sealAcceptedReserveGeneration>[6],
  ) => sealAcceptedReserveGeneration(db, checkpoint, "test", ids, { status }, completedAt, options);
  return { sqlite, db, ids, seal };
}

async function newerCheckpoint({ sqlite, db }: Awaited<ReturnType<typeof harness>>) {
  const newer = await beginLiveReserveCheckpoint(db, { slotStartedAt: CLOCK + 14400, invocationId: "newer", nowSec: CLOCK });
  completeQueue(sqlite, newer.slotStartedAt);
  return newer;
}

function consumedBinding(generation: Parameters<typeof consumedReserveInput>[0], input: ReturnType<typeof consumedReserveInput>) {
  const entries = [{ stablecoinId: ASSET, reserveInput: input }] as RedemptionBackstopEntry[];
  const metadata = {
    reserveViewSchemaVersion: 2, reserveGenerationId: generation.generationId,
    reserveContentSha256: generation.contentSha256, runClockSec: CLOCK, consumedReserveInputs: { [ASSET]: input },
  };
  return { entries, metadata };
}

describe("producer-owned accepted reserve generations", () => {
  afterEach(() => { for (const sqlite of openDatabases.splice(0)) sqlite.close(); });

  it("checks a lost seal acknowledgement before replay", async () => {
    const h = await harness();
    const batch = h.db.batch.bind(h.db);
    const spy = vi.spyOn(h.db, "batch").mockImplementationOnce(async (statements) => {
      await batch(statements);
      throw Error("Network connection lost");
    });
    expect(await h.seal("ok")).toEqual(await loadGeneration(h.db));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("only schedules waits that fit the D1 budget", async () => {
    vi.useFakeTimers();
    try {
      for (const ms of [20_000, 5_000, 10]) {
        const error = Error("resources consumed within a 10 second window");
        const fn = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(1);
        const onRetryWait = vi.fn();
        const pending = runWithOverloadRetry(fn, 1, undefined, {
          waitOutResourceWindow: true, deadlineMs: Date.now() + ms, onRetryWait,
        });
        if (ms === 10) {
          await expect(pending).rejects.toBe(error);
          expect(onRetryWait).not.toHaveBeenCalled();
        } else {
          await vi.runAllTimersAsync();
          expect(await pending).toBe(1);
          expect(onRetryWait.mock.calls[0][1].waitedOutWindow).toBe(ms === 20_000);
        }
      }
    } finally { vi.useRealTimers(); }
  });

  it("seals a complete metadata census with retained successes and explicit absence", async () => {
    const h = await harness();
    const accepted = await h.seal("degraded");
    expect(accepted?.members).toHaveLength(2);
    expect(accepted?.members[0]).toMatchObject({ stablecoinId: ASSET, snapshot: { attemptId: "success", sliceCount: 1 }, latestAttempt: { attemptId: "failed-latest", status: "error" } });
    expect(accepted?.members[1].snapshot).toBeNull();
    expect(h.sqlite.prepare("SELECT state, child_dispositions_json FROM worker_scheduled_checkpoints").get()).toMatchObject({ state: "running", child_dispositions_json: '{"sync-live-reserves":"completed"}' });
    const snapshot = accepted!.members[0].snapshot!;
    const full = { ...snapshot, slices: [{ name: "Cash", pct: 100, risk: "low" as const }] };
    expect(evaluateLiveReserveAdmission(snapshot, snapshot, coin, CLOCK)).toEqual(evaluateLiveReserveAdmission(full, snapshot, coin, CLOCK));
  });

  it.each([
    ["not-json", 1], ["{}", 0], ['[{"code":"material-unknown-exposure","effect":"degraded"}]', 1],
    ["[]", 1], ['[{"code":"note","message":"note","severity":"info"}]', 0],
  ])("uses the same strict warning-integrity boundary when sealing %s", async (warnings, count) => {
    const h = await harness();
    h.sqlite.prepare("UPDATE reserve_composition SET warnings = ?, warning_count = ?").run(warnings, count);
    const accepted = await h.seal("ok");
    expect(accepted?.members[0].snapshot).toBeNull();
    expect(accepted?.members).toHaveLength(2);
  });

  it.each(["snapshot", "legacy-state"])("withholds fatal %s evidence from the accepted seal and serialized reload", async (source) => {
    const h = await harness();
    const warnings = JSON.stringify([{ code: "fatal-retained", message: "Unusable reserve evidence", severity: "info", effect: "fatal" }]);
    if (source === "snapshot") {
      h.sqlite.prepare("UPDATE reserve_composition SET warnings = ?, warning_count = 1").run(warnings);
    } else {
      h.sqlite.exec("UPDATE reserve_composition SET attempt_id = NULL, metadata = '{}', warnings = NULL, warning_count = 1");
      h.sqlite.prepare(`UPDATE reserve_sync_state SET last_success_attempt_id = NULL, last_attempted_at = last_success_at,
        last_status = 'ok', warnings = ?, warning_count = 1, metadata = '{"freshnessMode":"not-applicable"}'`).run(warnings);
    }
    await h.seal("ok");
    const accepted = await loadGeneration(h.db);
    expect(accepted.members).toHaveLength(2);
    expect(accepted.members[0].snapshot).toBeNull();
    expect(acceptedReserveMetadataMap(accepted, CLOCK).has(ASSET)).toBe(false);
  });

  it.each([
    null, [], "invalid",
    { capacityUsd: 1_000_000, dailyLimitUsd: -1 },
    { capacityUsd: 1_000_000, queueDepthUsd: null },
    { capacityUsd: 1_000_000, feeBps: 10_001 },
    { capacityUsd: 1_000_000, capacityRatioOfSupply: 1.01 },
    { capacityUsd: 1_000_000, outputAssetKeys: [] },
  ].map((redemption) => ({ redemption })))("keeps malformed nested telemetry unavailable after sealing and serialized reload: %j", async ({ redemption }) => {
    const h = await harness();
    h.sqlite.prepare("UPDATE reserve_composition SET metadata = ?").run(JSON.stringify({
      freshnessMode: "not-applicable", immediateRedeemableUsd: 2_000_000, redemption,
    }));
    await h.seal("ok");
    const accepted = await loadGeneration(h.db);
    expect(accepted.members).toHaveLength(2);
    expect(accepted.members[0].snapshot).toBeNull();
    expect(acceptedReserveMetadataMap(accepted, CLOCK).has(ASSET)).toBe(false);
    expect(accepted.members[0].latestAttempt.status).toBe("error");
  });

  it("seals measured zero while unrelated malformed latest-attempt metadata cannot poison retained success", async () => {
    const h = await harness();
    h.sqlite.prepare("UPDATE reserve_composition SET metadata = ?").run(JSON.stringify({
      freshnessMode: "not-applicable", redemption: { capacityUsd: 0, dailyLimitUsd: 0 },
    }));
    h.sqlite.prepare("UPDATE reserve_sync_state SET metadata = ?").run(JSON.stringify({
      redemption: { capacityUsd: 1_000_000, dailyLimitUsd: -1 },
    }));
    const accepted = await h.seal("degraded");
    expect(accepted?.members[0].snapshot?.metadata.redemption?.capacityUsd).toBe(0);
  });

  it("tags deadline expiry as reseal-eligible reserve-seal-deadline", async () => {
    const h = await harness();
    await expect(h.seal("ok", CLOCK, undefined, { deadlineMs: Date.now() - 1 }))
      .rejects.toMatchObject({ code: "reserve-seal-deadline:load-cohort" });
  });

  it.each([
    JSON.stringify({ freshnessMode: "not-applicable", redemption: { capacityUsd: 1_000_000, dailyLimitUsd: -1 } }),
    "invalid-json",
    "null",
  ])("quarantines malformed selected legacy state metadata: %s", async (metadata) => {
    const h = await harness();
    h.sqlite.prepare("UPDATE reserve_composition SET attempt_id = NULL, metadata = '{}'").run();
    h.sqlite.prepare("UPDATE reserve_sync_state SET last_success_attempt_id = NULL, last_attempted_at = last_success_at, last_status = 'ok', metadata = ?")
      .run(metadata);
    const accepted = await h.seal("ok");
    expect(accepted?.members[0].snapshot).toBeNull();
  });

  it("preserves selected clean legacy state capacity through serialization", async () => {
    const h = await harness();
    h.sqlite.prepare("UPDATE reserve_composition SET attempt_id = NULL, metadata = '{}'").run();
    h.sqlite.prepare("UPDATE reserve_sync_state SET last_success_attempt_id = NULL, last_attempted_at = last_success_at, last_status = 'ok', metadata = ?")
      .run(JSON.stringify({ freshnessMode: "not-applicable", immediateRedeemableUsd: 1_000 }));
    await h.seal("ok");
    expect((await loadGeneration(h.db)).members[0].snapshot?.metadata.redemption?.capacityUsd).toBe(1_000);
  });

  it.each([null, "0", -1])("does not seal malformed raw deviation %s as zero", async (rawSumDeviation) => {
    const h = await harness();
    h.sqlite.prepare("UPDATE reserve_composition SET metadata = ?").run(JSON.stringify({
      freshnessMode: "not-applicable", diag: { rawSumDeviation },
    }));
    const accepted = await h.seal("ok");
    expect(accepted?.members[0].snapshot).toBeNull();
  });

  it.each([
    ["invocation_id = 'other'"], ["execution_generation = 2"], ["attempt_no = 2"], ["state = 'completed'"],
    ["queue_hash = 'other'"], ["items_total = 3"], ["items_done = 1"], ["next_item_key = 'pending'"],
    ["current_domain_attempt_id = 'pending'"], ["child_dispositions_json = '{\"sync-live-reserves\":\"failed\"}'"],
  ])("refuses changed ownership or incomplete frontier: %s", async (change) => {
    const h = await harness();
    h.sqlite.exec(`UPDATE worker_scheduled_checkpoints SET ${change}`);
    expect(await h.seal("ok")).toBeNull();
    expect(h.sqlite.prepare("SELECT * FROM cache WHERE key = 'live-reserves:accepted-generation:v2'").get()).toBeUndefined();
  });

  it.each(["error", "skipped_locked", "skipped_neutral"] as const)("never seals an unsuccessful result: %s", async (status) => {
    const h = await harness();
    expect(await h.seal(status)).toBeNull();
  });

  it("seals each root once and older compatible replay consumes retained newer acceptance", async () => {
    const h = await harness();
    const first = await h.seal("ok");
    h.sqlite.prepare("UPDATE reserve_composition SET fetched_at = fetched_at + 1").run();
    const replay = await h.seal("ok", CLOCK + 100);
    expect(replay).toEqual(first);
    const newer = await newerCheckpoint(h);
    const latest = await h.seal("ok", CLOCK + 14500, newer);
    expect(await h.seal("ok", CLOCK + 15000)).toEqual(latest);
  });

  it.each(["slices = 'invalid'", "metadata = 'invalid'", "warnings = '[{}]'", "adapter_evidence_class = 'invalid'"])("quarantines malformed members without losing the cohort: %s", async (change) => {
    const h = await harness();
    h.sqlite.exec(`UPDATE reserve_composition SET ${change}`);
    expect((await h.seal("ok"))?.members[0].snapshot).toBeNull();
  });

  it.each([null, "", "a".repeat(63), "G".repeat(64)])("keeps the full cohort while rejecting unbound fingerprint %s", async (configFingerprint) => {
    const h = await harness();
    h.sqlite.prepare("UPDATE reserve_composition SET config_fingerprint = ?").run(configFingerprint);
    const envelope = (await h.seal("ok"))!;
    expect(envelope.schemaVersion).toBe(2);
    expect(envelope.members.map((member) => member.stablecoinId)).toEqual(h.ids);
    expect(envelope.members[0].snapshot).toBeNull();
    expect((await loadGeneration(h.db)).members).toEqual(envelope.members);
  });

  it("never rereads v1 cache evidence and rejects a v1 envelope under the new key", async () => {
    const h = await harness();
    const envelope = (await h.seal("ok"))!;
    h.sqlite.prepare("UPDATE cache SET key = 'live-reserves:accepted-generation:v1', value = ?").run(JSON.stringify({ ...envelope, schemaVersion: 1 }));
    await expect(loadGeneration(h.db)).rejects.toThrow("accepted-reserve-view-unavailable");
    h.sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('live-reserves:accepted-generation:v2', ?, ?)").run(JSON.stringify({ ...envelope, schemaVersion: 1 }), CLOCK);
    await expect(loadGeneration(h.db)).rejects.toThrow("accepted-reserve-view-invalid");
  });

  it.each([
    "invalid-json", "{}", '{"root":null}', '{"root":"invalid"}',
    '{"root":{"slotStartedAt":"1790000000"}}',
  ])("repairs malformed prior acceptance through a fenced seal: %s", async (value) => {
    const h = await harness();
    h.sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(ACCEPTED_RESERVE_GENERATION_KEY, value, CLOCK);
    await expect(loadGeneration(h.db)).rejects.toThrow("accepted-reserve-view-invalid");
    const accepted = await h.seal("ok");
    expect(accepted?.root.slotStartedAt).toBe(CLOCK);
    expect(await loadGeneration(h.db)).toEqual(accepted);
    expect(await h.seal("ok", CLOCK + 1)).toEqual(accepted);
  });

  it.each(["schema", "digest"] as const)("repairs an invalid %s even when its root clock is newer", async (invalidity) => {
    const h = await harness();
    const first = (await h.seal("ok"))!;
    const corrupt = {
      ...first, root: { ...first.root, slotStartedAt: CLOCK + 14400 },
      generationId: `reserve:${CLOCK + 14400}:test`,
      ...(invalidity === "schema" ? { schemaVersion: 1 } : { contentSha256: "0".repeat(64) }),
    };
    h.sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(JSON.stringify(corrupt), ACCEPTED_RESERVE_GENERATION_KEY);
    await expect(loadGeneration(h.db)).rejects.toThrow("accepted-reserve-view-invalid");
    const repaired = await h.seal("ok", CLOCK + 1);
    expect(repaired?.root.slotStartedAt).toBe(CLOCK);
    expect(await loadGeneration(h.db)).toEqual(repaired);
  });

  it.each([null, "{}"])("supersedes a concurrently published older seal while repairing %s", async (prior) => {
    const h = await harness();
    const older = (await h.seal("ok"))!;
    if (prior === null) h.sqlite.prepare("DELETE FROM cache WHERE key = ?").run(ACCEPTED_RESERVE_GENERATION_KEY);
    else h.sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(prior, ACCEPTED_RESERVE_GENERATION_KEY);
    const newer = await newerCheckpoint(h);
    const batch = h.db.batch.bind(h.db);
    const concurrentPublish = vi.spyOn(h.db, "batch").mockImplementationOnce((statements) => {
      h.sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run(ACCEPTED_RESERVE_GENERATION_KEY, JSON.stringify(older), CLOCK);
      return batch(statements);
    });
    try {
      const accepted = await h.seal("ok", CLOCK + 14500, newer);
      expect(accepted?.root.slotStartedAt).toBe(newer.slotStartedAt);
      expect(await loadGeneration(h.db)).toEqual(accepted);
    } finally { concurrentPublish.mockRestore(); }
  });

  it.each([null, "{}"])("cannot replace a concurrently published newer valid seal while repairing %s", async (prior) => {
    const h = await harness();
    const newer = await newerCheckpoint(h);
    const latest = (await h.seal("ok", CLOCK + 14500, newer))!;
    if (prior === null) h.sqlite.prepare("DELETE FROM cache WHERE key = ?").run(ACCEPTED_RESERVE_GENERATION_KEY);
    else h.sqlite.prepare("UPDATE cache SET value = ? WHERE key = ?").run(prior, ACCEPTED_RESERVE_GENERATION_KEY);
    const batch = h.db.batch.bind(h.db);
    const concurrentPublish = vi.spyOn(h.db, "batch").mockImplementationOnce((statements) => {
      h.sqlite.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run(ACCEPTED_RESERVE_GENERATION_KEY, JSON.stringify(latest), CLOCK + 14500);
      return batch(statements);
    });
    try {
      expect(await h.seal("ok", CLOCK + 15000)).toEqual(latest);
      expect(await loadGeneration(h.db)).toEqual(latest);
    } finally { concurrentPublish.mockRestore(); }
  });

  it("fails closed for absent, malformed and tampered envelopes", async () => {
    const h = await harness();
    await expect(loadGeneration(h.db)).rejects.toThrow("accepted-reserve-view-unavailable");
    await h.seal("ok");
    h.sqlite.exec("UPDATE cache SET value = json_set(value, '$.producerCompletedAtSec', 1)");
    await expect(loadGeneration(h.db)).rejects.toThrow("accepted-reserve-view-invalid");
  });

  it("does not complete the producer child when acceptance persistence rolls back", async () => {
    const h = await harness();
    h.sqlite.exec("CREATE TRIGGER refuse_seal BEFORE INSERT ON cache BEGIN SELECT RAISE(ABORT, 'seal write failed'); END");
    await expect(h.seal("ok")).rejects.toThrow("seal write failed");
    expect(h.sqlite.prepare("SELECT child_dispositions_json FROM worker_scheduled_checkpoints").get()).toMatchObject({ child_dispositions_json: '{"sync-live-reserves":"running"}' });
  });

  it("reassesses consumed fetch clocks at the strict 48-hour boundary without renewing the run", async () => {
    const h = await harness(CLOCK, CLOCK - 48 * 3600 + 60);
    const accepted = (await h.seal("ok"))!;
    const record = acceptedReserveMetadataMap(accepted, CLOCK).get(ASSET)!;
    const input = consumedReserveInput(accepted, ASSET, record);
    const { entries, metadata } = consumedBinding(accepted, input);
    const fresh = { state: "fresh", quarantined: {} };
    const unavailable = { state: "unavailable", quarantined: {} };
    expect(assessReserves(entries, metadata, CLOCK, CLOCK + 59)).toEqual(fresh);
    expect(assessReserves(entries, metadata, CLOCK, CLOCK + 60)).toEqual(fresh);
    // 10.26: fresh at the run's assessment, so carried to the run clock plus
    // two producer intervals, naming its age and generation; never beyond.
    const carryUntil = CLOCK + CONSUMED_RESERVE_CARRY_FORWARD_SEC;
    expect(assessReserves(entries, metadata, CLOCK, CLOCK + 61)).toEqual({ state: "fresh", quarantined: {},
      carriedForward: { [ASSET]: { reserveGenerationId: accepted.generationId, assessedAtSec: CLOCK, ageSec: 48 * 3600 + 1, carriedUntilSec: carryUntil } } });
    expect(assessReserves(entries, metadata, CLOCK, carryUntil).carriedForward).toHaveProperty(ASSET);
    expect(assessReserves(entries, metadata, CLOCK, carryUntil + 1)).toEqual({ state: "fresh", quarantined: { [ASSET]: "stale" } });
    expect(assessReserves(entries, {}, CLOCK, CLOCK)).toEqual(unavailable);
    expect(assessReserves(entries, { ...metadata, consumedReserveInputs: {} }, CLOCK, CLOCK)).toEqual(unavailable);
  });

  it("expires consumed source evidence independently of a fresh fetch and checks binding identity", async () => {
    const h = await harness(CLOCK, CLOCK - 60);
    const accepted = (await h.seal("ok"))!;
    const input = consumedReserveInput(accepted, ASSET, acceptedReserveMetadataMap(accepted, CLOCK).get(ASSET)!);
    const budget = assessReserveSnapshotFreshness({ fetchedAt: CLOCK - 60, attemptId: "success", metadata: {
      freshnessMode: "verified", sourceTimestamp: CLOCK - 60,
    } }, coin, CLOCK, 172800).sourceAgeBudgetSec!;
    input.freshness = assessReserveSnapshotFreshness({ fetchedAt: CLOCK - 60, attemptId: "success", metadata: {
      freshnessMode: "verified", sourceTimestamp: CLOCK - budget + 60,
    } }, coin, CLOCK, 172800);
    const { entries, metadata } = consumedBinding(accepted, input);
    expect(assessReserves(entries, metadata, CLOCK, CLOCK + 60)).toEqual({ state: "fresh", quarantined: {} });
    expect(assessReserves(entries, metadata, CLOCK, CLOCK + 61)).toMatchObject({ quarantined: {},
      carriedForward: { [ASSET]: { assessedAtSec: CLOCK, carriedUntilSec: CLOCK + CONSUMED_RESERVE_CARRY_FORWARD_SEC } } });
    expect(assessReserves(entries, metadata, CLOCK, CLOCK + CONSUMED_RESERVE_CARRY_FORWARD_SEC + 1))
      .toEqual({ state: "fresh", quarantined: { [ASSET]: "stale" } });
    // Evidence already past its source budget at the run's own assessment is never carried.
    const staleAtRun = { ...input, freshness: assessReserveSnapshotFreshness({ fetchedAt: CLOCK - 60, attemptId: "success", metadata: {
      freshnessMode: "verified", sourceTimestamp: CLOCK - budget - 1,
    } }, coin, CLOCK, 172800) };
    expect(assessReserves([{ stablecoinId: ASSET, reserveInput: staleAtRun }] as RedemptionBackstopEntry[],
      { ...metadata, consumedReserveInputs: { [ASSET]: staleAtRun } }, CLOCK, CLOCK + 61)).toEqual({ state: "fresh", quarantined: { [ASSET]: "stale" } });
    expect(assessReserves(entries, { ...metadata, reserveGenerationId: "different" }, CLOCK, CLOCK).state).toBe("unavailable");
    expect(assessReserves(entries, { ...metadata, consumedReserveInputs: { [ASSET]: { ...input, configFingerprint: "b".repeat(64) } } }, CLOCK, CLOCK).state).toBe("unavailable");
    // A consistent binding to a configuration that has since changed loses only that asset.
    const rebound = { ...input, configFingerprint: "b".repeat(64) };
    expect(assessReserves([{ stablecoinId: ASSET, reserveInput: rebound }] as RedemptionBackstopEntry[],
      { ...metadata, consumedReserveInputs: { [ASSET]: rebound } }, CLOCK, CLOCK)).toEqual({ state: "fresh", quarantined: { [ASSET]: "config-mismatch" } });
  });
  it.each([
    [{ freshnessMode: "not-applicable" }, {}],
    [{ freshnessMode: "verified", sourceTimestamp: CLOCK - 60 }, {}],
    [{ freshnessMode: "unverified" }, { [ASSET]: "freshness-unverified" }],
    [{}, { [ASSET]: "freshness-unverified" }],
    [{ freshnessMode: "verified" }, { [ASSET]: "freshness-unverified" }],
    [{ freshnessMode: "not-applicable", diag: { invalidFreshness: true } }, { [ASSET]: "freshness-unverified" }],
  ] as const)("preserves captured source mode and diagnosis through seal and consumed readback: %j", async (sourceMetadata, quarantined) => {
    const h = await harness();
    h.sqlite.prepare("UPDATE reserve_composition SET metadata = ?").run(JSON.stringify(sourceMetadata));
    await h.seal("ok");
    const envelope = await loadGeneration(h.db);
    const input = consumedReserveInput(envelope, ASSET, acceptedReserveMetadataMap(envelope, CLOCK).get(ASSET)!);
    expect(input.freshness.freshnessMode).toBe("freshnessMode" in sourceMetadata ? sourceMetadata.freshnessMode : null);
    expect(input.freshness.sourceFreshnessInvalid).toBe("diag" in sourceMetadata);
    const { entries, metadata } = consumedBinding(envelope, input);
    expect(assessReserves(entries, JSON.parse(JSON.stringify(metadata)), CLOCK, CLOCK)).toEqual({ state: "fresh", quarantined });
    expect(assessReserves(entries, { ...metadata, reserveViewSchemaVersion: 1 }, CLOCK, CLOCK).state).toBe("unavailable");
    const { freshnessMode: _mode, ...modeLessFreshness } = input.freshness;
    const oldInput = { ...input, freshness: modeLessFreshness };
    expect(assessReserves([{ ...entries[0], reserveInput: oldInput }] as RedemptionBackstopEntry[],
      { ...metadata, consumedReserveInputs: { [ASSET]: oldInput } }, CLOCK, CLOCK).state).toBe("unavailable");
  });

  it("admits an undated amount only as a cap on the configured fallback, until its fetch expires", async () => {
    const h = await harness(CLOCK, CLOCK - 48 * 3600 + 60);
    h.sqlite.prepare("UPDATE reserve_composition SET metadata = ?").run('{"freshnessMode":"unverified"}');
    const accepted = (await h.seal("ok"))!;
    const input = { ...consumedReserveInput(accepted, ASSET, acceptedReserveMetadataMap(accepted, CLOCK).get(ASSET)!), undatedCapacityCapUsd: 5 };
    const { entries, metadata } = consumedBinding(accepted, input);
    const assess = (clock: number, row = {}, id = "jupusd-jupiter") => {
      const reserveInput = { ...input, stablecoinId: id, configFingerprint: computeLiveReserveConfigFingerprint(ACTIVE_META_BY_ID.get(id)!.liveReservesConfig!) };
      return assessReserves([{ ...entries[0]!, stablecoinId: id, reserveInput, provider: "reserve-sync-fallback", immediateCapacityUsd: 5, immediateCapacityRatio: 0.04, ...row }],
        { ...metadata, consumedReserveInputs: { [id]: reserveInput } }, CLOCK, clock);
    };
    expect(assess(CLOCK + 60)).toEqual({ state: "fresh", quarantined: {} });
    expect(assess(CLOCK + 61).carriedForward).toHaveProperty("jupusd-jupiter");
    expect(assess(CLOCK + CONSUMED_RESERVE_CARRY_FORWARD_SEC + 1).quarantined).toEqual({ "jupusd-jupiter": "stale" });
    // InfiniFi has no configured fallback to hold down.
    for (const args of [[{ immediateCapacityUsd: 6 }], [{ immediateCapacityRatio: 0.05 }], [{ provider: "reserve-sync-metadata" }], [{}, ASSET]] as [object, string?][]) {
      expect(Object.values(assess(CLOCK, ...args).quarantined)).toEqual(["freshness-unverified"]);
    }
  });

  it("rejects future Worker fetch clocks before and after consumed round-trip", async () => {
    const h = await harness(CLOCK, CLOCK + 1);
    const envelope = (await h.seal("ok"))!;
    const record = acceptedReserveMetadataMap(envelope, CLOCK).get(ASSET)!;
    expect(record.admission?.reasons).toEqual(expect.arrayContaining(["stale", "invalid-freshness"]));
    expect(record.admission?.freshness).toMatchObject({ fetchAgeSec: -1, staleReasons: ["invalid-fetch-clock"] });
    const input = consumedReserveInput(envelope, ASSET, record);
    const metadata = { reserveViewSchemaVersion: 2, reserveGenerationId: envelope.generationId, reserveContentSha256: envelope.contentSha256,
      runClockSec: CLOCK, consumedReserveInputs: { [ASSET]: input } };
    expect(assessReserves([{ stablecoinId: ASSET, reserveInput: input }] as RedemptionBackstopEntry[], metadata, CLOCK, CLOCK).state).toBe("unavailable");
  });
});

const accountable = "primary:http-json: Accountable ";
const http = "primary:http-html: HTTP 403 for https://www.fidelitydigitalassets.com/stablecoin?timestamp=changed";
// Independent fixtures: the stored primary-endpoint 403s the StraitsX reviews acknowledge (#2353).
const reviewedHttp: Record<string, string> = {
  ...Object.fromEntries(["xsgd", "xusd"].map((product) => [
    `${product}-straitsx`, `primary:http-html: HTTP 403 for https://www.straitsx.com/${product}`,
  ])),
  "apxusd-apyx": "primary:http-json: HTTP 530 for https://api.accountable.apyx.fi/dashboard; cause: HTTP 530 for https://api.accountable.apyx.fi/dashboard",
};
// The Worker-side Cloudflare block of the xgld dashboard answers HTTP 200 with a JSON `err` envelope (#2353).
const reviewedXgld = `${accountable}dashboard returned an invalid response: non-ok res status (err) (HTTP 200, JSON)`;
function state(r = review, overrides: Partial<State> = {}): State {
  const now = r.reviewedAt + 1;
  return {
    stablecoinId: r.stablecoinId, adapterKey: r.adapterKey, breakerKey: "test",
    lastAttemptedAt: now, lastSuccessAt: now, lastStatus: r.failureCategory === null ? "degraded" : "error",
    warningCount: r.warningCodes.length,
    warnings: r.warningCodes.map((code) => ({ code, message: code, severity: "warning", effect: "degraded" })),
    lastError: !r.errorClass ? r.errorPrefix : reviewedHttp[r.stablecoinId] ?? http,
    metadata: { failureCategory: r.failureCategory, sourceTimestamp: r.sourceTimestamp ?? now - 1, freshnessMode: "verified" },
    ...overrides,
  };
}
async function check(s: State, r = review, expected: Review | null = r, db = mockD1(), now = r.reviewedAt + 1) {
  const { durability: _durability, ...view } = expected ?? {};
  expect(await matchReview(db, s, now, resolveReviews(now, [r]).activeById)).toEqual(expected && view);
}
function history(r = review, overrides: Record<string, unknown> = {}, failed = false) {
  return mockD1([{ match: "status != 'skipped'", rows: [], first: {
    stablecoin_id: r.stablecoinId, attempted_at: r.reviewedAt, adapter_key: r.adapterKey,
    breaker_key: "test", status: "error", warnings: "[]", last_error: r.errorClass ? http : r.errorPrefix,
    metadata: JSON.stringify({ failureCategory: r.failureCategory }), ...overrides,
  }, ...(failed ? { throwError: new Error("read") } : {}) }]);
}
const skipped = { lastStatus: "skipped", lastError: null, metadata: { failureCategory: "circuit-open" } } as const;
const structural: Review = { ...review, durability: "structural", expiresAt: review.reviewedAt + 60 * 86400 };

describe("reserve feed review policy", () => {
  it("binds #2353 to its reviewed failures and leaves recovered or visibly failing feeds unreviewed", async () => {
    const [xsgd, xusd, xgld, apxusd] = RESERVE_FEED_REVIEWS;
    const cohort = ["xsgd-straitsx", "xusd-straitsx", "xgld-unitas", "apxusd-apyx"];
    const { activeById, expiredIds, invalidIds } = resolveReviews(xsgd.reviewedAt, RESERVE_FEED_REVIEWS);
    expect([expiredIds, invalidIds, [...activeById.keys()]]).toEqual([[], [], cohort]);
    expect(RESERVE_FEED_REVIEWS.map((r) => [r.adapterKey, r.errorClass ?? null, r.failureCategory, r.warningCodes])).toEqual([
      ["straitsx-independent-assurance", "http-403", "upstream-http", []],
      ["straitsx-independent-assurance", "http-403", "upstream-http", []],
      ["accountable", null, "schema-shape", []],
      ["accountable", "http-530", "upstream-http", []],
    ]);
    expect(resolveReviews(xsgd.reviewedAt + 14 * 86400, RESERVE_FEED_REVIEWS).expiredIds).toEqual(cohort);
    expect(resolveReviews(xsgd.reviewedAt - 1, RESERVE_FEED_REVIEWS).invalidIds).toEqual(cohort);
    await check(state(xsgd, { lastError: reviewedHttp["xusd-straitsx"] }), xsgd, null);
    await check(state(xusd, { lastError: reviewedHttp["xsgd-straitsx"] }), xusd, null);
    await check(state(xsgd, { lastError: reviewedHttp["xsgd-straitsx"].replace("403", "429") }), xsgd, null);
    // Repeated identical `; cause:` suffixes match; mismatched cause status, URL, or mixed fallbacks fail closed.
    await check(state(apxusd), apxusd);
    await check(state(apxusd, { lastError: "primary:http-json: HTTP 530 for https://api.accountable.apyx.fi/dashboard" }), apxusd);
    for (const lastError of [
      "primary:http-json: HTTP 530 for https://api.accountable.apyx.fi/dashboard; cause: HTTP 502 for https://api.accountable.apyx.fi/dashboard",
      "primary:http-json: HTTP 530 for https://api.accountable.apyx.fi/dashboard; cause: HTTP 530 for https://other.example/dashboard",
      "primary:http-json: HTTP 530 for https://api.accountable.apyx.fi/dashboard; fallback:http-json: HTTP 500 for https://api.accountable.apyx.fi/dashboard",
    ]) await check(state(apxusd, { lastError }), apxusd, null);
    // The xgld acknowledgement is bound to the exact Cloudflare `err` envelope, not the HTTP 200 class or any other status text.
    expect(xgld.errorPrefix).toBe(reviewedXgld);
    expect(xgld.sources.map((s) => s.url)).toEqual(["https://api-accountable.unitas.so/v1/dashboard?type=xgld", "https://accountable.unitas.so/"]);
    await check(state(xgld), xgld);
    for (const lastError of [
      reviewedXgld.replace("(err)", "(error)"), reviewedXgld.replace("JSON", "HTML"), reviewedXgld.replace("HTTP 200", "HTTP 403"),
      "primary:http-json: HTTP 200 for https://api-accountable.unitas.so/v1/dashboard?type=xgld",
    ]) await check(state(xgld, { lastError }), xgld, null);
    await check(state(xgld, { metadata: { failureCategory: "upstream-http" } }), xgld, null);
  });
  it("matches authored findings; rejects changed, corrupt, fatal and expired evidence", async () => {
    const warningOnly: Review = { ...review, failureCategory: null, warningCodes: ["reserve-undercollateralized"], errorPrefix: null };
    for (const r of [review, structural, warningOnly, ...RESERVE_FEED_REVIEWS]) {
      const s = state(r);
      await check(s, r);
      const mutations: Partial<State>[] = [
        { adapterKey: "other" }, { metadata: { failureCategory: "validation" } },
        { metadata: { ...s.metadata, uncertainWrite: true } }, { warningCount: s.warningCount + 1 },
        { warningIntegrityIssue: { code: "invalid-warnings", message: "unreadable" } },
        { warnings: [...s.warnings, { code: "new", message: "new", severity: "warning", effect: "degraded" }], warningCount: s.warningCount + 1 },
        { lastError: "Different failure" }, { lastError: `${s.lastError}: changed cause` },
      ];
      if (s.warnings.length) mutations.push({ warnings: s.warnings.map((w) => ({ ...w, effect: "fatal" })) });
      if (r.failureCategory === null) mutations.push(
        { metadata: {} }, { metadata: { ...s.metadata, failureCategory: {} } },
        { metadata: { ...s.metadata, sourceTimestamp: r.reviewedAt + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 2 } },
        { lastSuccessAt: r.reviewedAt },
      );
      for (const change of mutations) await check({ ...s, ...change }, r, null);
      await check({ ...s, lastStatus: "ok" }, r, null);
      await check(s, r, r, mockD1(), r.expiresAt - 1);
      expect(await matchReview(mockD1(), s, r.expiresAt, new Map([[r.stablecoinId, r]]))).toBeNull();
    }
  });
  it("validates review identity, dates, categories and classes", () => {
    const now = review.reviewedAt + 1;
    for (const failureCategory of ["adapter-timeout", "run-budget-exhausted", "network", "storage-write"]) {
      expect(ReserveFeedReviewSchema.safeParse({ ...review, failureCategory }).success).toBe(false);
    }
    expectTypeOf<"adapter-timeout" | "run-budget-exhausted">().not.toExtend<Review["failureCategory"]>();
    for (const overrides of [
      { reviewedAt: now + 1 }, { owner: " " }, { sources: [{ url: "http://example.com", evidenceDate: "2026-11-04" }] },
      ...["2026-02-30", "2026-11-08"].map((evidenceDate) => ({ sources: [{ url: "https://example.com", evidenceDate }] })),
      { expiresAt: review.reviewedAt }, { expiresAt: review.reviewedAt + 14 * 86400 + 1 },
      { durability: "standard", expiresAt: structural.expiresAt },
      { durability: "structural", expiresAt: structural.expiresAt + 1 },
      { failureCategory: "" }, { adapterKey: "m0" }, { failureCategory: null, errorPrefix: null },
      { errorClass: "http-403" }, { errorClass: "http-200", failureCategory: "upstream-http", errorPrefix: null },
      { sourceTimestamp: now }, { warningCodes: ["same", "same"] },
    ]) expect(resolveReviews(now, [{ ...review, ...overrides } as Review]).invalidIds).toEqual([review.stablecoinId]);
    expect(resolveReviews(now, [{ ...review, expiresAt: review.reviewedAt + 14 * 86400 }]).invalidIds).toEqual([]);
    const duplicates = resolveReviews(now, [review, review]);
    expect(duplicates.activeById.size).toBe(0);
    expect(duplicates.invalidIds).toEqual([review.stablecoinId]);
    for (const offset of [-1, 0, 1]) {
      const result = resolveReviews(review.expiresAt + offset, [review]);
      expect(result.activeById.has(review.stablecoinId)).toBe(offset < 0);
      expect(result.expiredIds).toEqual(offset < 0 ? [] : [review.stablecoinId]);
    }
  });
  it("retires Yuzu and retains the exact error/category boundary", async () => {
    expect(RESERVE_FEED_REVIEWS.some((r) => r.stablecoinId === "yzusd-yuzu")).toBe(false);
    expect(review.failureCategory).toBe("unknown");
    expect(review.errorPrefix).toBe(accountable + "exposure_split has no contemporaneous timeline reserve total for reconciliation");
    for (const lastError of [
      "future-portfolio-timestamp", "stale or future portfolio timestamp",
      "exposure_split bucket total 1 does not match total_reserves 2",
      "exposure_split has no valid timeline reserve total for reconciliation",
      "exposure_split_ts is invalid: 2026.13.01 00:00:00 UTC", "HTTP 403",
    ]) await check(state(review, { lastError: accountable + lastError }), review, null);
    for (const failureCategory of ["upstream-http", "schema-shape", "corroboration-mismatch", "adapter-timeout", "run-budget-exhausted"]) {
      await check(state(review, { metadata: { failureCategory } }), review, null);
    }
    expect(RESERVE_FEED_REVIEWS.some((r) => r.stablecoinId === "gusd-gemini")).toBe(false);
  });
  it("pins HTTP classes to the primary endpoint", async () => {
    const r: Review = { ...review, stablecoinId: "fidd-fidelity", adapterKey: "fidd-independent-assurance",
      failureCategory: "upstream-http", warningCodes: [], errorPrefix: null, errorClass: "http-403" };
    const s = state(r);
    await check(s, r);
    for (const lastError of [http.replace("403", "429"), http + "; fallback:http-json: failed",
      http.replace("www.fidelitydigitalassets.com", "other.example"), http.replace("stablecoin", "other"),
      http.replace("primary", "fallback"), http.replace("http-html", "http-json"), "unrelated-cause"]) {
      await check({ ...s, lastError }, r, null);
    }
    await check({ ...s, metadata: { failureCategory: "unknown" } }, r, null);
    await check({ ...s, ...skipped }, r, r, history(r));
  });
  it("pins verified stalled clocks, including clean ok attempts", async () => {
    const r: Review = {
      ...review,
      failureCategory: null,
      warningCodes: [],
      errorPrefix: null,
      sourceTimestamp: review.reviewedAt - 15 * 86_400,
    };
    const s = state(r, { lastStatus: "ok" });
    await check(s, r);
    for (const metadata of [{ ...s.metadata, sourceTimestamp: r.sourceTimestamp! + 1 }, { ...s.metadata, freshnessMode: "unverified" as const }]) {
      await check({ ...s, metadata }, r, null);
    }
    const fresh = { ...r, sourceTimestamp: r.reviewedAt };
    await check(state(fresh, { lastStatus: "ok" }), fresh, null);
  });
  it("inherits only readable nonfatal latest circuit evidence", async () => {
    const s = state(review, skipped);
    await check(s, review, review, history());
    for (const overrides of [
      { warnings: "not-json" }, { warnings: "{}" }, { warnings: "[{}]" },
      { metadata: JSON.stringify({ failureCategory: "unknown", uncertainWrite: true }) },
      { metadata: "not-json" }, { last_error: "new cause" }, { adapter_key: "other" },
      { metadata: JSON.stringify({ failureCategory: "corroboration-mismatch" }) },
    ]) await check(s, review, null, history(review, overrides));
    await check(s, review, null);
    await check(s, review, null, history(review, {}, true));
    const r = { ...review, warningCodes: ["same"] };
    for (const effect of ["degraded", "fatal", "invalid"]) {
      const db = history(r, { warning_count: 1, warnings: JSON.stringify([{ code: "same", message: "same", effect }]) });
      await check(s, r, effect === "degraded" ? r : null, db);
    }
  });
  it("retains raw counts and uncertainty beside adjusted health", () => {
    const r = makeReserveComposition({ configuredCoins: 10, freshCoins: 8, independentFreshEligible: 8,
      healthConfiguredCoins: 8, healthFreshCoins: 6, healthAuthoritativeFreshCoins: 6, lastSuccessAt: review.reviewedAt,
      acknowledgedFeedIds: ["a", "b"], persistentlyStaleIndependentCoins: [{ stablecoinId: "a", ageSec: 999999 }],
      unacknowledgedPersistentlyStaleIndependentCoins: [],
    });
    expect(evaluateReserveCompositionStatus(r)).toMatchObject({ status: "healthy", freshCoverageRatio: 0.75, authoritativeFreshCoverageRatio: 0.75 });
    expect(r.freshCoins).toBe(8);
    expect(evaluateReserveCompositionStatus({ ...r, healthFreshCoins: 0 }).status).toBe("stale");
    expect(evaluateReserveCompositionStatus({ ...r, healthConfiguredCoins: 0, healthFreshCoins: 0, healthAuthoritativeFreshCoins: 0 }).status).toBe("healthy");
    expect(evaluateReserveCompositionStatus({ ...r, writeTimeoutUncertain: 1 }).status).toBe("degraded");
  });
});

const COIN = "iusd-infinifi";

function slices(entries: Array<[string, number, string?]>) {
  return entries.map(([name, pct, sourceKey]) => ({ name, pct, ...(sourceKey ? { sourceKey } : {}) }));
}

describe("reserve composition census", () => {
  it("keys the census by sourceKey when present and aggregates duplicate identities", () => {
    expect(summarizeReserveCompositionCensus(slices([
      ["T-bills", 40, "treasury:us-tbill"],
      ["T-bill ladder", 10, "treasury:us-tbill"],
      ["Custody cash", 50],
    ]))).toEqual({
      census: ["Custody cash", "treasury:us-tbill"],
      shares: { "treasury:us-tbill": 50, "Custody cash": 50 },
    });
  });

  it("seeds a baseline on the first observation and reports nothing", () => {
    const result = evaluateReserveCompositionCensus(
      new Map([[COIN, slices([["T-bills", 100]])]]),
      { version: 1, coins: {} },
    );
    expect(result.observedCoins).toBe(1);
    expect(result.findings).toEqual([]);
    expect(result.state.coins[COIN]).toEqual({ census: ["T-bills"], shares: { "T-bills": 100 } });
  });

  it("flags added and removed slice identities", () => {
    const previous = evaluateReserveCompositionCensus(
      new Map([[COIN, slices([["T-bills", 100]])]]),
      { version: 1, coins: {} },
    ).state;
    const result = evaluateReserveCompositionCensus(
      new Map([[COIN, slices([["T-bills", 70], ["Repo", 30]])]]),
      previous,
    );
    expect(result.findings).toEqual([{
      stablecoinId: COIN,
      added: ["Repo"],
      removed: [],
      shareDriftPct: 30,
    }]);
  });

  it("flags a share-vector move only above the shared total-variation budget", () => {
    const previous = evaluateReserveCompositionCensus(
      new Map([[COIN, slices([["T-bills", 60], ["Custody cash", 40]])]]),
      { version: 1, coins: {} },
    ).state;

    const atBudget = evaluateReserveCompositionCensus(
      new Map([[COIN, slices([["T-bills", 50], ["Custody cash", 50]])]]),
      previous,
    );
    expect(atBudget.findings).toEqual([]);

    const overBudget = evaluateReserveCompositionCensus(
      new Map([[COIN, slices([["T-bills", 49], ["Custody cash", 51]])]]),
      previous,
    );
    expect(overBudget.findings).toEqual([{
      stablecoinId: COIN,
      added: [],
      removed: [],
      shareDriftPct: 11,
    }]);
  });

  it("keeps a baseline for a coin absent from this run", () => {
    const previous = evaluateReserveCompositionCensus(
      new Map([[COIN, slices([["T-bills", 100]])]]),
      { version: 1, coins: {} },
    ).state;
    const result = evaluateReserveCompositionCensus(new Map(), previous);
    expect(result.observedCoins).toBe(0);
    expect(result.findings).toEqual([]);
    expect(result.state.coins[COIN]).toEqual(previous.coins[COIN]);
  });

  it("parses only well-formed retained state", () => {
    expect(parseReserveCompositionCensusState(null)).toEqual({ state: { version: 1, coins: {} }, issue: null });
    expect(parseReserveCompositionCensusState(JSON.stringify({ coins: {
      [COIN]: { census: ["T-bills"], shares: { "T-bills": 100 } },
    } }))).toEqual({
      state: { version: 1, coins: { [COIN]: { census: ["T-bills"], shares: { "T-bills": 100 } } } },
      issue: null,
    });
  });

  it("reports unreadable or self-inconsistent retained state as unknown, never an empty baseline", () => {
    expect(parseReserveCompositionCensusState("not-json")).toEqual({ state: null, issue: "invalid-json" });
    // A census identity without a share (or the reverse) would fabricate an
    // added/removed slice on the next diff.
    expect(parseReserveCompositionCensusState(JSON.stringify({ coins: {
      [COIN]: { census: ["T-bills"], shares: {} },
    } }))).toEqual({ state: null, issue: "invalid-state" });
    expect(parseReserveCompositionCensusState(JSON.stringify({ coins: {
      [COIN]: { census: ["T-bills"], shares: ["T-bills"] },
    } }))).toEqual({ state: null, issue: "invalid-state" });
    expect(parseReserveCompositionCensusState(JSON.stringify({ coins: {
      [COIN]: { census: [], shares: {} },
      bad: { census: ["x"], shares: { x: "nope" } },
    } }))).toEqual({ state: null, issue: "invalid-state" });
  });
});
