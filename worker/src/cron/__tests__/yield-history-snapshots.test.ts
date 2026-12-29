import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { RETIRED_NATIVE_YIELD_POOLS, canonicalizeSourceSwitchIdentity } from "../../lib/yield-config/yield-history-identity-transitions";
import { isRealSourceSwitch, LEGACY_BEST_YIELD_SOURCE_KEY, YIELD_HISTORY_OWNERSHIP_HANDOFFS } from "../../lib/yield-history-ownership-handoffs";
import { buildYieldHistoryEvaluationInputsCooperative as buildHistoryInputs } from "../yield-sync/history-evidence";
import { loadYieldHistorySnapshots, type YieldHistorySnapshotRow } from "../yield-sync/history-repository";
import { computeYieldCandidateStatistics } from "../yield-sync/candidate-statistics";
import { cleanupFalseLinkedVariantSourceSwitches, purgeYieldHistoryOwnershipHandoffs } from "../yield-sync/history-repair";
import { evaluateYieldSourcesCooperative, type EvaluateYieldSourcesResult, type EvaluatedYieldSource } from "../yield-sync/evaluation";
import { baseEvaluationInput, resolvedYield } from "./yield-evaluation.test-support";
import { drainDecisionRowsBeforeCutoff, drainRowsBeforeCutoff, pruneYieldTables } from "../yield-sync/history";
import { classifyDecisionRetention } from "../yield-sync/publication-decisions";
import { buildYieldStorageRows } from "../yield-sync/publication-rows";

const fixtures = createLatestSchemaFixtureTracker();
const extraSqlites: DatabaseSync[] = [];
afterEach(() => {
  fixtures.closeAll();
  while (extraSqlites.length > 0) extraSqlites.pop()!.close();
});
function openCustomSqlite(options: Parameters<typeof createLatestSchemaSqlite>[0]) {
  const fixture = createLatestSchemaSqlite(options);
  extraSqlites.push(fixture.sqlite);
  return fixture;
}

const noYield = { yieldToEventLoop: () => Promise.resolve() };
const sourceMap = (id: string, keys: string[]) => new Map<string, ReadonlySet<string>>([[id, new Set(keys)]]);

function insertHistory(
  sqlite: DatabaseSync,
  row: {
    stablecoinId: string; sourceKey: string; recordedAt: number; isBest?: number; apy?: number;
    sourceObservedAt?: number | null; sourceTvlUsd?: number | null;
    publicationState?: string | null; pysInputsAtPublish?: string | null;
  },
): void {
  sqlite.prepare(
    `INSERT INTO yield_history (
      stablecoin_id, source_key, recorded_at, is_best, apy, apy_base,
      source_tvl_usd, data_source, yield_source, yield_type, exchange_rate,
      publication_state, source_observed_at, pys_inputs_at_publish
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'defillama', 'Test', 'lending', NULL, ?, ?, ?)`,
  ).run(
    row.stablecoinId, row.sourceKey, row.recordedAt, row.isBest ?? 0, row.apy ?? 1,
    row.sourceTvlUsd ?? null, row.publicationState === undefined ? "published" : row.publicationState,
    row.sourceObservedAt ?? null, row.pysInputsAtPublish ?? null,
  );
}

const insertDailyStmt = (sqlite: DatabaseSync) => sqlite.prepare(
  `INSERT INTO yield_history_daily
     (stablecoin_id, source_key, snapshot_date, recorded_at, is_best, apy, data_source, publication_state)
   VALUES (?, ?, ?, ?, 1, ?, 'defillama', 'published')`,
);

const insertDecisionStmt = (sqlite: DatabaseSync) => sqlite.prepare(
  `INSERT INTO yield_source_decisions (
     generation_id, stablecoin_id, selected_source_key, selected_confidence_tier,
     selected_data_source, selected_apy_30d, selected_reason,
     previous_best_source_key, source_switch, alternatives_json, created_at, retention_reason, trend_fingerprint
   ) VALUES (?, ?, ?, 'curated', 'test', 4.2, 'test', ?, ?, '[]', ?, ?, ?)`,
);

const insertGenerationStmt = (sqlite: DatabaseSync) => sqlite.prepare(
  "INSERT INTO yield_publication_generations (generation_id, started_at, state, created_at) VALUES (?, ?, ?, ?)",
);

describe("loadYieldHistorySnapshots", () => {
  it("counts each USYC NAV report once, without rewriting its publication history", async () => {
    const { sqlite, db } = fixtures.open();
    const stablecoinId = "usyc-hashnote", sourceKey = "protocol-api:hashnote-usyc";
    const startSec = Date.UTC(2026, 10, 16, 15) / 1000;
    const sevenDaysAgoSec = startSec - 7 * DAY_SECONDS;
    const friday = startSec - 3 * DAY_SECONDS - HOUR_SECONDS;
    for (const [daysAgo, apy, sourceObservedAt] of [
      [6, 3, startSec - 8 * DAY_SECONDS],
      [3, 4, friday], [2, 4, friday], [1, 4, friday],
      [0.5, 100, null], [0.025, 7, startSec - HOUR_SECONDS],
    ] as const) {
      insertHistory(sqlite, { stablecoinId, sourceKey, recordedAt: startSec - Math.round(daysAgo * DAY_SECONDS), apy, sourceObservedAt, isBest: 1 });
    }
    const { historyRows } = await loadYieldHistorySnapshots(db, [stablecoinId], startSec, sevenDaysAgoSec, {
      sourceKeysByStablecoin: sourceMap(stablecoinId, [sourceKey]),
    });
    expect(historyRows).toHaveLength(6);
    const stats = computeYieldCandidateStatistics(resolvedYield({
      sourceKey, dataSource: "protocol-api", yieldType: "nav-appreciation", currentApy: 8, sourceObservedAt: startSec - HOUR_SECONDS,
    }), historyRows, false, startSec, sevenDaysAgoSec, "fresh");
    expect(stats).toMatchObject({ apy7d: 6, apy30d: 5, distinctObservationDays30d: 3, apyMin30d: 3, apyMax30d: 8 });
    expect(stats.stdDev30d).toBeCloseTo(Math.sqrt(14 / 3));
  });

  it.each([
    ["protocol-api:kong:ethereum:0xvault", "protocol-api", 1],
    ["protocol-api:beefy:ethereum:0xvault", "protocol-api", null],
    ["linked-variant:ybold-yearn:protocol-api:yearn:ybold", "protocol-api", null],
  ] as const)("counts verified observation days for %s and keeps its publications", async (sourceKey, dataSource, expectedCount) => {
    const { sqlite, db } = fixtures.open();
    const startSec = Date.UTC(2026, 10, 16, 1) / 1000;
    const sevenDaysAgoSec = startSec - 7 * DAY_SECONDS;
    const blockAt = expectedCount == null ? null : startSec - 2 * HOUR_SECONDS;
    const yieldSource = resolvedYield({ sourceKey, dataSource, sourceObservedAt: blockAt, sourceFetchedAt: startSec });
    const { evaluatedSources } = await evaluateYieldSourcesCooperative(baseEvaluationInput({
      startSec, sevenDaysAgoSec, resolved: [{ id: "coin-a", symbol: "A", yield: yieldSource }],
    }));
    const { historyRows: [published] } = buildYieldStorageRows({ evaluatedSources, publicationViews: new Map(), startSec, generationId: "test" });
    const publishedInputs = String(published.pys_inputs_at_publish);
    expect(JSON.parse(publishedInputs).sourceObservationVerified).toBe(blockAt == null ? undefined : true);
    for (const age of [0.5 * HOUR_SECONDS, 1.5 * HOUR_SECONDS, ...[2, 3, 4, 5, 6, 7].map((day) => day * DAY_SECONDS)]) {
      const recordedAt = startSec - age, providerDelivery = age < 2 * HOUR_SECONDS;
      insertHistory(sqlite, {
        stablecoinId: "coin-a", sourceKey, recordedAt, apy: 4,
        sourceObservedAt: providerDelivery ? blockAt : recordedAt,
        pysInputsAtPublish: providerDelivery ? publishedInputs : null,
      });
    }
    const { historyRows } = await loadYieldHistorySnapshots(db, ["coin-a"], startSec, sevenDaysAgoSec, {
      sourceKeysByStablecoin: sourceMap("coin-a", [sourceKey]),
    });
    expect(historyRows).toHaveLength(8);
    const stats = computeYieldCandidateStatistics({ ...yieldSource, sourceObservedAt: null }, historyRows, false, startSec, sevenDaysAgoSec, "unknown");
    expect(stats).toMatchObject({ distinctObservationDays30d: expectedCount, apy30d: 37 / 9 });
    expect(computeYieldCandidateStatistics(yieldSource, historyRows, true, startSec, sevenDaysAgoSec, blockAt == null ? "unknown" : "fresh").distinctObservationDays30d)
      .toBe(expectedCount);
  });

  it("keeps published and legacy anchors when newer staged rows compete", async () => {
    const { sqlite, db } = fixtures.open();
    for (const [stablecoinId, publicationState] of [["coin-a", "published"], ["coin-b", null]] as const) {
      insertHistory(sqlite, { stablecoinId, sourceKey: "source-a", recordedAt: 100, isBest: 1, apy: 4, sourceTvlUsd: 10, publicationState });
      for (const [recordedAt, state] of [[200, "staged"], [300, "failed"]] as const) {
        insertHistory(sqlite, { stablecoinId, sourceKey: "source-a", recordedAt, isBest: 1, apy: 99, sourceTvlUsd: 999, publicationState: state });
      }
    }
    insertHistory(sqlite, { stablecoinId: "staged-only", sourceKey: "source-a", recordedAt: 200, isBest: 1, publicationState: "staged" });
    expect(sqlite.prepare("SELECT publication_state FROM yield_history WHERE stablecoin_id = 'coin-b' AND recorded_at = 100").get())
      .toEqual({ publication_state: null });

    const ids = ["coin-a", "coin-b", "staged-only"];
    const snapshots = await loadYieldHistorySnapshots(db, ids, 1_000, 300, {
      sourceKeysByStablecoin: new Map(ids.map((id) => [id, new Set(["source-a"])] as const)),
    });
    const identities = (rows: typeof snapshots.historyRows) => rows.map((r) => [r.stablecoin_id, r.source_key, r.recorded_at, r.source_tvl_usd]);
    const expected = [["coin-a", "source-a", 100, 10], ["coin-b", "source-a", 100, 10]];
    expect(identities(snapshots.historyRows)).toEqual(expected);
    expect(identities(snapshots.prevTvlRows)).toEqual(expected);
    expect(identities(snapshots.prevBestRows)).toEqual(expected);
    expect(snapshots.historyRows.map((r) => r.apy)).toEqual([4, 4]);
    expect(snapshots.prevBestRows.map((r) => r.apy)).toEqual([4, 4]);
  });

  it("returns one previous TVL row per stablecoin/source bucket", async () => {
    const { sqlite, db } = fixtures.open();
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: 100, sourceTvlUsd: 10 });
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: 200, sourceTvlUsd: 20 });
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-b", recordedAt: -40 * DAY_SECONDS, sourceTvlUsd: 30 });
    insertHistory(sqlite, { stablecoinId: "coin-b", sourceKey: "source-c", recordedAt: 170, sourceTvlUsd: 40 });
    insertHistory(sqlite, { stablecoinId: "coin-b", sourceKey: "source-c", recordedAt: 190, sourceTvlUsd: 50 });
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: 300 });

    const snapshots = await loadYieldHistorySnapshots(db, ["coin-a", "coin-b"], 1_000, 300, {
      sourceKeysByStablecoin: new Map([["coin-a", new Set(["source-a", "source-b"])], ["coin-b", new Set(["source-c"])]]),
    });
    expect(snapshots.prevTvlRows.map((r) => [r.stablecoin_id, r.source_key, r.recorded_at, r.source_tvl_usd])).toEqual([
      ["coin-a", "source-a", 200, 20],
      ["coin-a", "source-b", -40 * DAY_SECONDS, 30],
      ["coin-b", "source-c", 190, 50],
    ]);
  });

  it("breaks previous-best timestamp ties by latest rowid and excludes the cutoff", async () => {
    const { sqlite, db } = fixtures.open();
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-z", recordedAt: 200, isBest: 1, sourceTvlUsd: 10 });
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: 200, isBest: 1, sourceTvlUsd: 20 });
    insertHistory(sqlite, { stablecoinId: "coin-b", sourceKey: "source-b", recordedAt: 150, isBest: 1, sourceTvlUsd: 30 });
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "at-cutoff", recordedAt: 1_000, isBest: 1 });

    const snapshots = await loadYieldHistorySnapshots(db, ["coin-a", "coin-b"], 1_000, 300, { sourceKeysByStablecoin: new Map() });
    expect(snapshots.prevBestRows.map((r) => [r.stablecoin_id, r.source_key, r.recorded_at])).toEqual([
      ["coin-a", "source-a", 200], ["coin-b", "source-b", 150],
    ]);
  });

  it("excludes ownership-handoff rows before selecting previous-best anchors", async () => {
    const { sqlite, db } = fixtures.open();
    insertHistory(sqlite, { stablecoinId: "usde-ethena", sourceKey: "valid-source", recordedAt: 100, isBest: 1, sourceTvlUsd: 10 });
    insertHistory(sqlite, { stablecoinId: "usde-ethena", sourceKey: LEGACY_BEST_YIELD_SOURCE_KEY, recordedAt: 200, isBest: 1, sourceTvlUsd: 20 });

    const snapshots = await loadYieldHistorySnapshots(db, ["usde-ethena"], 1_000, 300, {
      sourceKeysByStablecoin: sourceMap("usde-ethena", ["valid-source", LEGACY_BEST_YIELD_SOURCE_KEY]),
    });
    expect(snapshots.historyRows.map((r) => r.source_key)).toEqual(["valid-source"]);
    expect(snapshots.prevTvlRows.map((r) => r.source_key)).toEqual(["valid-source"]);
    expect(snapshots.prevBestRows).toHaveLength(1);
    expect(snapshots.prevBestRows[0]).toMatchObject({ source_key: "valid-source", recorded_at: 100 });
  });

  it("keeps every read under D1's bind cap across large coin and pair chunks", async () => {
    const { sqlite, db } = openCustomSqlite({ onAll: (sql) => {
      expect(sql.match(/\?/g)?.length ?? 0).toBeLessThanOrEqual(100);
      if (sql.includes("history-window") && sql.includes("idx_yield_hist_coin_source")) expect(sql).toContain("h.is_best = 0");
    } });
    const ids = Array.from({ length: 90 }, (_, i) => `coin-${i}`);
    for (const stablecoinId of ids) {
      insertHistory(sqlite, { stablecoinId, sourceKey: "source-a", recordedAt: 100, isBest: 1, sourceTvlUsd: 10 });
      insertHistory(sqlite, { stablecoinId, sourceKey: "source-b", recordedAt: 100, isBest: 0, sourceTvlUsd: 5 });
    }
    const pacedReads: number[] = [];
    const snapshots = await loadYieldHistorySnapshots(db, ids, 1_000, 300, {
      chunkSize: 90,
      paceHistoryRead: async (readMs) => { pacedReads.push(readMs); },
      sourceKeysByStablecoin: new Map(ids.map((id) => [id, new Set(["source-a", "source-b"])])),
    });
    // One idle gap per history-window read: the selected read and four pair chunks.
    expect(pacedReads).toHaveLength(5);
    expect(snapshots.historyRows).toHaveLength(180);
    expect(snapshots.prevTvlRows).toHaveLength(180);
    expect(snapshots.prevBestRows.map((r) => r.stablecoin_id)).toEqual(ids);
    expect(snapshots.previousTvlRowsTruncated).toBe(false);
  });

  it("waits out one spent D1 window on an idempotent history read instead of failing the run", async () => {
    vi.useFakeTimers();
    try {
      let tripped = false;
      const { sqlite, db } = openCustomSqlite({ onAll: (sql) => {
        if (tripped || !sql.includes("history-window")) return;
        tripped = true;
        throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
      } });
      insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: 100, isBest: 1 });
      let settled = false;
      const pending = loadYieldHistorySnapshots(db, ["coin-a"], 1_000, 300, {
        sourceKeysByStablecoin: new Map(), ...noYield,
      }).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(5_000);
      // Still inside the spent window: a sub-second backoff would have retried already.
      expect([tripped, settled]).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(6_001);
      expect((await pending).historyRows).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps source-key-scoped previous TVL history rows and reports truncation", async () => {
    const { sqlite, db } = fixtures.open();
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: 100, sourceTvlUsd: 10 });
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-b", recordedAt: 110, sourceTvlUsd: 20 });
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-c", recordedAt: 120, sourceTvlUsd: 30 });

    const snapshots = await loadYieldHistorySnapshots(db, ["coin-a"], 1_000, 300, {
      maxPreviousTvlRows: 2, sourceKeysByStablecoin: sourceMap("coin-a", ["source-a", "source-b", "source-c"]),
    });
    expect(snapshots.prevTvlRows.map((r) => r.source_key)).toEqual(["source-a", "source-b"]);
    expect(snapshots.previousTvlRowsTruncated).toBe(true);
  });
});

describe("cleanupFalseLinkedVariantSourceSwitches", () => {
  const startSec = 1_800_000_000;
  const floorSec = startSec - 7 * DAY_SECONDS;
  const linkedKey = "linked-variant:child:onchain:child";

  it("uses only the seven-day clean-generation window for reclassification", async () => {
    let cleanupSql = "";
    const { sqlite, db } = openCustomSqlite({ onRun: (sql) => { cleanupSql = sql; } });
    const insertGeneration = insertGenerationStmt(sqlite), insertDecision = insertDecisionStmt(sqlite);
    const addDecision = (id: string, coin: string, prevKey: string, sw: number, createdAt: number, reason: string) => {
      insertGeneration.run(id, createdAt, "published", createdAt);
      insertDecision.run(id, coin, linkedKey, prevKey, sw, createdAt, reason, null);
    };

    addDecision("in-false", "coin-in", "onchain:coin-in", 1, floorSec + 100, "trend");
    addDecision("in-clean-1", "coin-in", linkedKey, 0, floorSec + 200, "audit");
    addDecision("in-clean-2", "coin-in", linkedKey, 0, floorSec + 300, "audit");
    addDecision("out-old-clean", "coin-out", linkedKey, 0, floorSec - 200, "audit");
    addDecision("out-false", "coin-out", "onchain:coin-out", 1, floorSec - 100, "trend");
    addDecision("out-clean-1", "coin-out", linkedKey, 0, floorSec + 400, "audit");

    expect(await cleanupFalseLinkedVariantSourceSwitches(db, startSec)).toBe(1);
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${cleanupSql}`).all(floorSec);
    expect(plan.some((row) => /SEARCH d USING INDEX idx_yield_source_decisions_created_coin \(created_at>/.test(String(row.detail)))).toBe(true);
    expect(sqlite.prepare(
      "SELECT generation_id, source_switch, retention_reason FROM yield_source_decisions WHERE generation_id IN ('in-false', 'out-false') ORDER BY generation_id",
    ).all()).toEqual([
      { generation_id: "in-false", source_switch: 0, retention_reason: "audit" },
      { generation_id: "out-false", source_switch: 1, retention_reason: "trend" },
    ]);
  });

  it.each([
    { name: "one clean generation", sources: [linkedKey], repaired: 0 },
    { name: "an intervening other source", sources: [linkedKey, "defillama:pool", linkedKey], repaired: 0 },
    { name: "a different child identity", sources: ["linked-variant:other:onchain:other", linkedKey], repaired: 0 },
    { name: "a different underlying source key", sources: ["linked-variant:child:defillama:pool", linkedKey], repaired: 0 },
    { name: "a latest nonlinked source", sources: [linkedKey, linkedKey, "defillama:pool"], repaired: 0 },
    { name: "a latest source switch", sources: [linkedKey, linkedKey], latestSwitch: 1, repaired: 0 },
    { name: "two consecutive identical clean identities", sources: [linkedKey, linkedKey], repaired: 1 },
    { name: "an unpublished intervening decision", sources: [linkedKey, linkedKey], unpublished: true, repaired: 1 },
  ])("repairs only the verified alias with $name", async ({ sources, latestSwitch, unpublished, repaired }) => {
    const { sqlite, db } = fixtures.open();
    const insertGeneration = insertGenerationStmt(sqlite), insertDecision = insertDecisionStmt(sqlite);
    const addDecision = (id: string, key: string, prevKey: string, sw: number, createdAt: number, state = "published") => {
      insertGeneration.run(id, createdAt, state, createdAt);
      insertDecision.run(id, "coin", key, prevKey, sw, createdAt, sw ? "trend" : "audit", null);
    };
    addDecision("alias", linkedKey, "onchain:coin", 1, floorSec - 100);
    addDecision("other-child", "linked-variant:other:onchain:other", "onchain:coin", 1, floorSec - 100);
    addDecision("other-source", "linked-variant:child:defillama:pool", "onchain:coin", 1, floorSec - 100);
    addDecision("real-switch", linkedKey, "defillama:pool", 1, floorSec - 100);
    sources.forEach((key, i) => addDecision(`clean-${i}`, key, key, i === sources.length - 1 ? latestSwitch ?? 0 : 0, floorSec + 100 + i));
    if (unpublished) addDecision("staged", "defillama:pool", linkedKey, 1, floorSec + 200, "staged");
    const persistedRows = sqlite.prepare(
      "SELECT generation_id, selected_source_key, previous_best_source_key, source_switch, retention_reason FROM yield_source_decisions ORDER BY generation_id",
    );
    const before = persistedRows.all();

    expect(await cleanupFalseLinkedVariantSourceSwitches(db, startSec)).toBe(repaired);
    expect(persistedRows.all()).toEqual(before.map((r) =>
      r.generation_id === "alias" && repaired ? { ...r, source_switch: 0, retention_reason: "audit" } : r,
    ));
    expect(await cleanupFalseLinkedVariantSourceSwitches(db, startSec)).toBe(0);
  });
});

describe("purgeYieldHistoryOwnershipHandoffs", () => {
  it("deletes handed-off keys from both the raw and the daily history tier", async () => {
    const { sqlite, db } = fixtures.open();
    const [onchainKey, handedOffKey] = YIELD_HISTORY_OWNERSHIP_HANDOFFS["usde-ethena"];
    insertHistory(sqlite, { stablecoinId: "usde-ethena", sourceKey: LEGACY_BEST_YIELD_SOURCE_KEY, recordedAt: 300 });
    insertHistory(sqlite, { stablecoinId: "usde-ethena", sourceKey: handedOffKey, recordedAt: 200 });
    insertHistory(sqlite, { stablecoinId: "usde-ethena", sourceKey: onchainKey, recordedAt: 100 });
    insertHistory(sqlite, { stablecoinId: "usde-ethena", sourceKey: "valid-source", recordedAt: 150 });
    insertHistory(sqlite, { stablecoinId: "susde-ethena", sourceKey: LEGACY_BEST_YIELD_SOURCE_KEY, recordedAt: 100 });

    const insertDaily = insertDailyStmt(sqlite);
    insertDaily.run("usde-ethena", LEGACY_BEST_YIELD_SOURCE_KEY, 86400, 300, 4.0);
    insertDaily.run("usde-ethena", handedOffKey, 86400, 200, 5.0);
    insertDaily.run("usde-ethena", "valid-source", 86400, 150, 3.0);
    insertDaily.run("susde-ethena", LEGACY_BEST_YIELD_SOURCE_KEY, 86400, 100, 6.0);

    await purgeYieldHistoryOwnershipHandoffs(db);

    const remaining = [
      { stablecoin_id: "susde-ethena", source_key: LEGACY_BEST_YIELD_SOURCE_KEY },
      { stablecoin_id: "usde-ethena", source_key: "valid-source" },
    ];
    // Raw tier: every suppressed key family for the handed-off coin is gone;
    // other coins and the coin's non-handoff source are untouched.
    expect(sqlite.prepare("SELECT stablecoin_id, source_key FROM yield_history ORDER BY stablecoin_id, source_key").all()).toEqual(remaining);
    // Daily tier: the same key set is purged there too, while non-handoff
    // sources of the same coin survive. Without this pass, de-registering a
    // handoff would instantly re-expose a year of materialized daily rows.
    expect(sqlite.prepare("SELECT stablecoin_id, source_key FROM yield_history_daily ORDER BY stablecoin_id, source_key").all()).toEqual(remaining);
  });
});

describe("pruneYieldTables retention", () => {
  const nowSec = 1_800_000_000;

  it("prunes raw history at the 30-day raw policy while preserving permanent daily closes beyond 365 days", async () => {
    const { sqlite, db } = fixtures.open();
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: nowSec - 10 * DAY_SECONDS });
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: nowSec - 40 * DAY_SECONDS });
    insertDailyStmt(sqlite).run("coin-a", "source-a", nowSec - 400 * DAY_SECONDS, nowSec - 400 * DAY_SECONDS, 4.0);

    await pruneYieldTables(db, nowSec, { allowDestructiveCleanup: false });
    expect(sqlite.prepare("SELECT recorded_at FROM yield_history").all()).toEqual([{ recorded_at: nowSec - 10 * DAY_SECONDS }]);
    expect(sqlite.prepare("SELECT snapshot_date FROM yield_history_daily ORDER BY snapshot_date").all()).toEqual([
      { snapshot_date: nowSec - 400 * DAY_SECONDS },
      { snapshot_date: Math.floor((nowSec - 40 * DAY_SECONDS) / DAY_SECONDS) * DAY_SECONDS },
    ]);
  });

  it("keeps the whole trailing raw day until its daily close is materialized", async () => {
    const { sqlite, db } = fixtures.open();
    const day = Math.floor(nowSec / DAY_SECONDS) * DAY_SECONDS;
    const observation = day - 30 * DAY_SECONDS + 60;
    insertHistory(sqlite, { stablecoinId: "coin-a", sourceKey: "source-a", recordedAt: observation });
    await pruneYieldTables(db, day + 23 * 3600, { allowDestructiveCleanup: false });
    expect(sqlite.prepare("SELECT recorded_at FROM yield_history").all()).toEqual([{ recorded_at: observation }]);
    await pruneYieldTables(db, day + DAY_SECONDS, { allowDestructiveCleanup: false });
    expect(sqlite.prepare("SELECT recorded_at FROM yield_history").all()).toEqual([]);
    expect(sqlite.prepare("SELECT recorded_at FROM yield_history_daily").all()).toEqual([{ recorded_at: observation }]);
  });

  it("resumes a large retention backlog across bounded statements instead of one fatal delete", async () => {
    // Regression: v8.43 moved the raw-history cutoff from 365d to 30d, putting
    // the entire 30d-365d backlog in scope at once. One unbounded DELETE over
    // millions of rows exceeded the D1 per-query CPU limit, failing the whole
    // publication run with `D1_ERROR: D1 DB exceeded its CPU time limit` — and
    // it failed the same way every hour. The drain must be bounded and resumable.
    const { sqlite, db } = fixtures.open();
    const cutoffSec = nowSec - 30 * DAY_SECONDS;
    for (let index = 0; index < 12_000; index += 1) {
      insertHistory(sqlite, { stablecoinId: `coin-${index % 20}`, sourceKey: "source-a", recordedAt: nowSec - 40 * DAY_SECONDS - index });
    }
    const countRows = (): number => {
      const r = sqlite.prepare("SELECT COUNT(*) AS n FROM yield_history").get();
      if (!r || typeof r !== "object" || !("n" in r) || typeof r.n !== "number") throw new Error("unexpected sqlite count shape");
      return r.n;
    };
    expect(countRows()).toBe(12_000);

    const drain = () => drainRowsBeforeCutoff({
      db, table: "yield_history", statementTag: "history-retention-delete",
      timeColumn: "recorded_at", cutoffSec, excludeFrozenIds: false, maxRows: 5_000,
    });
    // Three bounded passes, each capped, and the third finds only the remainder.
    expect(await drain()).toMatchObject({ deleted: 5_000, budgetExhausted: true });
    expect(countRows()).toBe(7_000);
    expect(await drain()).toMatchObject({ deleted: 5_000 });
    expect(countRows()).toBe(2_000);
    expect(await drain()).toMatchObject({ deleted: 2_000, budgetExhausted: false });
    expect(countRows()).toBe(0);
  });

  it("bounds decision retention by eligible rows while preserving trend keepers", async () => {
    const { sqlite, db } = fixtures.open();
    const cutoffSec = nowSec - 30 * DAY_SECONDS;
    const keeperCount = 4_280, eligibleCount = 6_000;
    const insertDecision = insertDecisionStmt(sqlite);
    const firstCreatedAt = cutoffSec - keeperCount - eligibleCount - 10;
    for (let i = 0; i < keeperCount; i += 1) insertDecision.run(`keeper-${i}`, "keeper-coin", "source", null, 0, firstCreatedAt + i, "trend", null);
    for (let i = 0; i < eligibleCount; i += 1) insertDecision.run(`eligible-${i}`, "keeper-coin", "source", null, 0, firstCreatedAt + keeperCount + i, "audit", null);

    expect(await drainDecisionRowsBeforeCutoff({ db, cutoffSec, maxRows: 5_000 })).toEqual({ deleted: 5_000, budgetExhausted: true });
    expect(sqlite.prepare("SELECT retention_reason, COUNT(*) AS count FROM yield_source_decisions GROUP BY retention_reason ORDER BY retention_reason").all())
      .toEqual([{ retention_reason: "audit", count: 1_000 }, { retention_reason: "trend", count: keeperCount }]);
    expect(await drainDecisionRowsBeforeCutoff({ db, cutoffSec, maxRows: 5_000 })).toEqual({ deleted: 1_000, budgetExhausted: false });
    expect(sqlite.prepare("SELECT retention_reason, COUNT(*) AS count FROM yield_source_decisions GROUP BY retention_reason").all())
      .toEqual([{ retention_reason: "trend", count: keeperCount }]);
  });
});

describe("yield history observation clock admission", () => {
  const START_SEC = 1_776_729_600;
  const PRIOR_SOURCE = "defillama:coin-a:prior";
  const CHALLENGER_SOURCE = "defillama:coin-a:challenger";

  async function publishSwitchSeries(seedFutureObservation: boolean) {
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      const insert = sqlite.prepare(
        `INSERT INTO yield_history (stablecoin_id, source_key, recorded_at, is_best, apy, source_tvl_usd, data_source, yield_source, yield_type, publication_state)
         VALUES ('coin-a', ?, ?, 1, ?, 1000000, 'defillama', ?, 'lending-vault', 'published')`,
      );
      // Durable prior era, then one challenger publication that this run extends
      // into its second publication: the valid series publishes one switch.
      insert.run(PRIOR_SOURCE, START_SEC - 3 * DAY_SECONDS, 5, "Prior source");
      insert.run(PRIOR_SOURCE, START_SEC - 3 * DAY_SECONDS + HOUR_SECONDS, 5, "Prior source");
      insert.run(CHALLENGER_SOURCE, START_SEC - DAY_SECONDS, 6, "Challenger source");
      // A skewed upstream clock (e.g. Zephyr's x-last-success-at) is a future
      // observation, not an ordered sample; it must not enter the 30d window.
      if (seedFutureObservation) insert.run(PRIOR_SOURCE, START_SEC + DAY_SECONDS, 5, "Prior source");

      const snapshots = await loadYieldHistorySnapshots(db, ["coin-a"], START_SEC, START_SEC - 7 * DAY_SECONDS, {
        sourceKeysByStablecoin: sourceMap("coin-a", [PRIOR_SOURCE, CHALLENGER_SOURCE]),
      });
      const historyInputs = await buildHistoryInputs(snapshots, noYield);
      const result = await evaluateYieldSourcesCooperative(baseEvaluationInput({
        resolved: [
          { id: "coin-a", symbol: "A", yield: resolvedYield({ sourceKey: PRIOR_SOURCE, currentApy: 5 }) },
          { id: "coin-a", symbol: "A", yield: resolvedYield({ sourceKey: CHALLENGER_SOURCE, currentApy: 6 }) },
        ],
        ...historyInputs,
      }), noYield);
      return result.evaluatedSources.find((source) => source.sourceKey === CHALLENGER_SOURCE);
    } finally {
      sqlite.close();
    }
  }

  it("does not let a future-dated best row reorder the source-switch series", async () => {
    const withoutFutureObservation = await publishSwitchSeries(false);
    const withFutureObservation = await publishSwitchSeries(true);
    expect(withoutFutureObservation?.sourceSwitchCount30d).toBe(1);
    expect(withFutureObservation?.sourceSwitchCount30d).toBe(withoutFutureObservation?.sourceSwitchCount30d);
  });
});

function row(overrides: Partial<YieldHistorySnapshotRow>): YieldHistorySnapshotRow {
  return {
    stablecoin_id: "coin-a", source_key: "source-a", recorded_at: 1_700_000_000, is_best: 0, apy: 4.2,
    apy_base: null, source_tvl_usd: 1_000_000, data_source: "defillama", yield_source: "Source A",
    yield_type: "lending", exchange_rate: null, ...overrides,
  };
}

describe("yield coordinator history", () => {
  it("reports each history phase in order before yielding at row cadence and phase completion", async () => {
    const trace: string[] = [];
    const result = await buildHistoryInputs({
      historyRows: [100, 200, 300].map((recorded_at) => row({ recorded_at, is_best: 1 })),
      prevTvlRows: [row({ source_tvl_usd: 9_000 }), row({ source_tvl_usd: 8_000 })],
      prevBestRows: [row({ is_best: 1 })],
    }, {
      yieldEveryRows: 2,
      onProgress: ({ phase, rowsDone, rowsTotal }) => { trace.push(`${phase}:${rowsDone}/${rowsTotal}`); },
      yieldToEventLoop: async () => { trace.push("yield"); },
    });
    expect(trace).toEqual([
      "history-rows:2/3", "yield", "history-rows:3/3", "yield",
      "previous-tvl:2/2", "yield", "previous-best:1/1", "yield", "source-switches:1/1", "yield",
    ]);
    expect(result.sourceHistory.get("coin-a::source-a")?.map((entry) => entry.recorded_at)).toEqual([100, 200, 300]);
    expect(result.prevTvlBySource.get("coin-a::source-a")).toBe(9_000);
    expect(result.prevBestSourceKeyByCoin.get("coin-a")).toBe("source-a");
    expect(result.sourceSwitchCount30dByCoin.get("coin-a")).toBe(0);
  });

  it("aborts after yielding without admitting the next history row or later phases", async () => {
    const controller = new AbortController();
    const trace: string[] = [];
    await expect(buildHistoryInputs(
      { historyRows: [row({}), row({})], prevTvlRows: [row({})], prevBestRows: [row({})] },
      {
        signal: controller.signal, yieldEveryRows: 1,
        onProgress: ({ phase, rowsDone }) => { trace.push(`${phase}:${rowsDone}`); },
        yieldToEventLoop: async () => { trace.push("yield"); controller.abort(); },
      },
    )).rejects.toThrow();
    expect(trace).toEqual(["history-rows:1", "yield"]);
  });

  it("normalizes source, legacy, on-chain, TVL, and previous-best history inputs", async () => {
    const historyRows = [
      row({}),
      row({ source_key: null, data_source: "onchain", exchange_rate: 1.01 }),
      row({ stablecoin_id: "lusd-liquity", source_key: "bprotocol-lqty-only", data_source: "onchain", exchange_rate: 1.02 }),
    ];
    const result = await buildHistoryInputs({
      historyRows,
      prevTvlRows: [row({ source_tvl_usd: 9_000 }), row({ source_key: null, source_tvl_usd: 7_000 }), row({ source_tvl_usd: 8_000 })],
      prevBestRows: [row({ is_best: 1 })],
    }, noYield);

    expect(result.sourceHistory.get("coin-a::source-a")).toEqual([historyRows[0]]);
    expect(result.sourceHistory.get("coin-a::source-a")?.[0]).toBe(historyRows[0]);
    expect(result.legacyHistoryById.get("coin-a")?.[0]?.source_key).toBe("legacy-best");
    expect(historyRows[1]?.source_key).toBeNull();
    expect(result.onChainCompatibilityHistoryById.get("coin-a")).toHaveLength(1);
    expect(result.legacyDeterministicOnChainHistoryById.get("lusd-liquity")).toHaveLength(1);
    expect(result.prevTvlBySource.get("coin-a::source-a")).toBe(9_000);
    expect(result.legacyPrevTvlById.get("coin-a")).toBe(7_000);
    expect(result.prevBestSourceKeyByCoin.get("coin-a")).toBe("source-a");
  });

  const switchesFor = async (rows: YieldHistorySnapshotRow[]) =>
    (await buildHistoryInputs({ historyRows: rows, prevTvlRows: [], prevBestRows: [] }, noYield))
      .sourceSwitchCount30dByCoin.get("coin-a");

  const selectedRow = (recorded_at: number, source_key = "source-a") => row({ source_key, recorded_at, is_best: 1 });

  it("counts selected-source switches across 30d history rows, collapsing one-publication gaps", async () => {
    // Durable runs: A A B B A A -> two switches.
    expect(await switchesFor([selectedRow(100), selectedRow(200), selectedRow(300, "source-b"), selectedRow(400, "source-b"), selectedRow(500), selectedRow(600)])).toBe(2);
    // B2: a one-publication out-and-back is a fetch gap, not two switches.
    expect(await switchesFor([selectedRow(100), selectedRow(200), selectedRow(300, "source-b"), selectedRow(400), selectedRow(500)])).toBe(0);
    // Non-best rows never participate in the selected-source series.
    expect(await switchesFor([selectedRow(100), row({ source_key: "source-b", recorded_at: 200 }), selectedRow(300)])).toBe(0);
  });

  it("skips the legacy-best sentinel in the durable selected-source series", async () => {
    // A coin that only ever published legacy rows and then gains source-aware
    // rows has not switched sources: `isRealSourceSwitch` never charges the
    // sentinel, so the 30d count must not charge it either.
    expect(await switchesFor([selectedRow(100, "legacy-best"), selectedRow(200, "legacy-best"), selectedRow(300), selectedRow(400)])).toBe(0);
    // A durable legacy era between two runs of one real source is an unchanged
    // source, not two switches.
    expect(await switchesFor([selectedRow(100), selectedRow(200), selectedRow(300, "legacy-best"), selectedRow(400, "legacy-best"), selectedRow(500), selectedRow(600)])).toBe(0);
    // A real switch still counts once when it straddles a legacy era.
    expect(await switchesFor([selectedRow(100), selectedRow(200), selectedRow(300, "legacy-best"), selectedRow(400, "source-b"), selectedRow(500, "source-b")])).toBe(1);
  });

  it("publishes the switch series including the current run, not a transient increment", async () => {
    const priorKey = "defillama:coin-a:prior", challengerKey = "defillama:coin-a:challenger";
    const run = async (bestRows: YieldHistorySnapshotRow[], sourceKeys: string[]) => {
      const inputs = await buildHistoryInputs({
        historyRows: bestRows, prevTvlRows: [], prevBestRows: [row({ source_key: priorKey, is_best: 1 })],
      }, noYield);
      return evaluateYieldSourcesCooperative(baseEvaluationInput({
        resolved: sourceKeys.map((sourceKey, i) => ({ id: "coin-a", symbol: "A", yield: resolvedYield({ sourceKey, currentApy: i === 0 ? 5 : 6 }) })),
        ...inputs,
      }), noYield);
    };
    const published = (result: EvaluateYieldSourcesResult, sourceKey: string) =>
      result.evaluatedSources.find((source) => source.sourceKey === sourceKey);
    const priorRun = (recorded_at: number) => row({ source_key: priorKey, is_best: 1, recorded_at });

    // Durable switch: the challenger wins twice in a row. The first publication
    // sees one run of it, so the collapsed series still reads 0; the second run
    // is the second consecutive publication and charges exactly one switch.
    const durableFirst = published(await run([priorRun(100), priorRun(200)], [priorKey, challengerKey]), challengerKey);
    const durableSecond = published(
      await run([priorRun(100), priorRun(200), row({ source_key: challengerKey, is_best: 1, recorded_at: 300 })], [priorKey, challengerKey]),
      challengerKey,
    );
    expect(durableFirst?.sourceSwitchCount30d).toBe(0);
    expect(durableSecond?.sourceSwitchCount30d).toBe(1);
    // The published penalty is derived from that same count.
    expect((durableSecond?.sourceRiskPenalty ?? 0) - (durableFirst?.sourceRiskPenalty ?? 0)).toBeCloseTo(0.1, 6);

    // One-publication excursion: the challenger wins once and the prior source
    // returns. Both publications read 0 — the count never publishes an increment
    // the next run erases.
    const excursion = published(await run([priorRun(100), priorRun(200)], [priorKey, challengerKey]), challengerKey);
    const returned = published(
      await run([priorRun(100), priorRun(200), row({ source_key: challengerKey, is_best: 1, recorded_at: 300 })], [priorKey]),
      priorKey,
    );
    expect(excursion?.sourceSwitchCount30d).toBe(0);
    expect(returned?.sourceSwitchCount30d).toBe(0);
  });

  it("treats a resolved-but-rejected previous winner as no incumbent for both arms", async () => {
    const incumbent = "defillama:coin-a:prior", challenger = "defillama:coin-a:challenger";
    // History with a positive APY against a zero current APY is the
    // `source-zero-vs-history` rejection: the incumbent is resolved this run but
    // not publishable — exactly the fact the 30d count already reads.
    const bestRows = [
      row({ source_key: incumbent, is_best: 1, recorded_at: 10, apy: 5 }),
      row({ source_key: challenger, is_best: 1, recorded_at: 100 }),
      row({ source_key: challenger, is_best: 1, recorded_at: 200 }),
    ];
    const evaluate = async (includeIncumbent: boolean) => {
      const inputs = await buildHistoryInputs({
        historyRows: bestRows, prevTvlRows: [], prevBestRows: [row({ source_key: incumbent, is_best: 1 })],
      }, noYield);
      const entries = [...(includeIncumbent ? [{ sourceKey: incumbent, currentApy: 0, apyBase: 0 }] : []), { sourceKey: challenger, currentApy: 6, apyBase: 6 }];
      return evaluateYieldSourcesCooperative(baseEvaluationInput({
        resolved: entries.map((entry) => ({ id: "coin-a", symbol: "A", yield: resolvedYield(entry) })), ...inputs,
      }), noYield);
    };

    const withoutIncumbent = await evaluate(false);
    const withRejectedIncumbent = await evaluate(true);
    // Same winner and same charged count: a rejected incumbent neither arms the
    // B3 arbitration margin nor blocks the switch series.
    expect(withRejectedIncumbent.bestSourceKeyByCoin.get("coin-a")).toBe(challenger);
    expect(withoutIncumbent.bestSourceKeyByCoin.get("coin-a")).toBe(challenger);
    expect(withRejectedIncumbent.sourceSwitches).toBe(withoutIncumbent.sourceSwitches);
    expect(withRejectedIncumbent.evaluatedSources.find((s) => s.sourceKey === incumbent)?.rejected).toBe(true);
    // The winner carries the transient-missing record: the rejected incumbent is
    // not a live candidate for either arm.
    expect(withRejectedIncumbent.evaluatedSources.find((s) => s.sourceKey === challenger)?.anomalies)
      .toContain("previous-source-transiently-missing");
  });

  it("preserves linked on-chain identities across consecutive generations", async () => {
    const linkedSourceKey = "linked-variant:child-coin:onchain:child-coin";
    const linked = (exchange_rate: number, recorded_at?: number) => row({
      stablecoin_id: "parent-coin", source_key: linkedSourceKey, data_source: "onchain", exchange_rate, is_best: 1,
      ...(recorded_at === undefined ? {} : { recorded_at }),
    });
    const result = await buildHistoryInputs({
      historyRows: [linked(1.01, 100), linked(1.02, 200)],
      prevTvlRows: [], prevBestRows: [linked(1.02)],
    }, noYield);
    expect(result.prevBestSourceKeyByCoin.get("parent-coin")).toBe(linkedSourceKey);
    expect(result.sourceSwitchCount30dByCoin.get("parent-coin")).toBe(0);
  });

  it.each([
    "steakusdc-steakhouse", "steakusdt-steakhouse", "apyusd-apyx", "syzusd-yuzu",
    "sdola-inverse-finance", "said-gaib", "srusde-strata", "witry-brix", "susdai-usd-ai",
  ] as const)("keeps the reviewed Dec 25 switch policy for %s in history and selection", async (id) => {
    const uuid = RETIRED_NATIVE_YIELD_POOLS[id];
    const next = `onchain:${id}`;
    const switched = id === "susdai-usd-ai";
    expect(isRealSourceSwitch(uuid, next, id)).toBe(switched);
    const result = await buildHistoryInputs({
      historyRows: [uuid, uuid, next, next].map((source_key, i) => row({
        stablecoin_id: id, source_key, data_source: i < 2 ? "defillama" : "onchain", recorded_at: i + 1, is_best: 1,
      })), prevTvlRows: [], prevBestRows: [],
    }, noYield);
    expect(result.sourceSwitchCount30dByCoin.get(id)).toBe(Number(switched));
  });

  it("recognizes only the owning parent and preserves the wrapped instrument during arbitration", async () => {
    const id = "usdg-paxos";
    const child = "steakusdg-steakhouse";
    const prefix = `linked-variant:${child}:`;
    const uuid = prefix + RETIRED_NATIVE_YIELD_POOLS[child];
    const next = prefix + `onchain:${child}`;
    expect(canonicalizeSourceSwitchIdentity(id, uuid)).toBe(next);
    expect(isRealSourceSwitch(uuid, next, "usdc-circle")).toBe(true);
    expect(isRealSourceSwitch(uuid, `onchain:${child}`, id)).toBe(true);
    expect(isRealSourceSwitch(next, uuid, id)).toBe(false);
    const previous = (source_key: string, recorded_at: number) => row({ stablecoin_id: id, source_key,
      recorded_at, data_source: source_key === next ? "onchain" : "defillama", is_best: 1 });
    const history = await buildHistoryInputs({
      historyRows: [previous(uuid, 100), previous(uuid, 200), previous(next, 300), previous(next, 400)],
      prevTvlRows: [], prevBestRows: [previous(uuid, 200)],
    }, noYield);
    expect(history.sourceSwitchCount30dByCoin.get(id)).toBe(0);
    const evaluation = await evaluateYieldSourcesCooperative(baseEvaluationInput({
      ...history, resolved: [{ id, symbol: "USDG", yield: resolvedYield({ sourceKey: next, dataSource: "onchain" }) }],
    }), noYield);
    expect(evaluation.bestSourceKeyByCoin.get(id)).toBe(next);
    expect(evaluation.evaluatedSources[0]?.anomalies).not.toContain("previous-source-transiently-missing");
    expect(evaluation.evaluatedSources[0]?.sourceSwitchCount30d).toBe(0);
    expect(evaluation.sourceSwitches).toBe(0);
  });

  it("suppresses false source switches across retired DeFiLlama UUID to on-chain PR 2 transitions", async () => {
    const ustbUuid = "1910847a-f8b5-40ce-a1ab-1dafdded5fbb";
    const ustbOnchain = "onchain:ustb-superstate";
    const ustbRow = (recorded_at: number, source_key: string, data_source: string) =>
      row({ stablecoin_id: "ustb-superstate", source_key, data_source, recorded_at, is_best: 1 });
    const result = await buildHistoryInputs({
      historyRows: [
        ustbRow(100, ustbUuid, "defillama"),
        ustbRow(200, ustbUuid, "defillama"),
        ustbRow(300, ustbOnchain, "onchain"),
        ustbRow(400, ustbOnchain, "onchain"),
      ],
      prevTvlRows: [],
      prevBestRows: [ustbRow(400, ustbOnchain, "onchain")],
    }, noYield);
    expect(result.sourceSwitchCount30dByCoin.get("ustb-superstate")).toBe(0);
  });
});

describe("yield history set loading", () => {
  it("loads previous TVL only for requested pairs while retaining selected history", async () => {
    const { sqlite, db } = fixtures.open();
    const insert = sqlite.prepare(
      `INSERT INTO yield_history (stablecoin_id, source_key, recorded_at, is_best, apy, source_tvl_usd, data_source, publication_state)
       VALUES ('coin-a', ?, ?, ?, 4.2, ?, 'test', 'published')`,
    );
    insert.run("source-a", 100, 0, 10);
    insert.run("source-a", 200, 0, 20);
    insert.run("source-b", 150, 1, 30);
    insert.run("source-c", 175, 0, 40);

    const snapshots = await loadYieldHistorySnapshots(db, ["coin-a"], 1_000, 300, {
      sourceKeysByStablecoin: sourceMap("coin-a", ["source-a"]),
    });
    expect(snapshots.historyRows.map((r) => [r.source_key, r.recorded_at])).toEqual([["source-a", 100], ["source-b", 150], ["source-a", 200]]);
    expect(snapshots.prevTvlRows.map((r) => [r.source_key, r.recorded_at])).toEqual([["source-a", 200]]);
    expect(snapshots.previousTvlRowsTruncated).toBe(false);
  });
});

const decisionSource = (sourceKey: string, anomalies: string[] = []): EvaluatedYieldSource =>
  ({ sourceKey, confidenceTier: "curated", anomalies, rejected: false }) as EvaluatedYieldSource;

describe("yield decision retention parity", () => {
  it("drains classifier-generated audit rows and retains trend and episode rows", async () => {
    const { sqlite, db } = fixtures.open();
    const source = decisionSource("source-a");
    const classifications = [
      classifyDecisionRetention({ sourceSwitch: false, source, candidates: [source] }),
      classifyDecisionRetention({ sourceSwitch: true, source, candidates: [source] }),
      classifyDecisionRetention({ sourceSwitch: false, source, candidates: [decisionSource("source-a", ["source-stale"])] }),
    ];
    expect(classifications.map((r) => r.retentionReason)).toEqual(["audit", "trend", "episode"]);

    const insert = insertDecisionStmt(sqlite);
    for (const [index, c] of classifications.entries()) {
      insert.run(`generation-${index}`, "coin-a", "source-a", null, c.retentionReason === "trend" ? 1 : 0, 100, c.retentionReason, c.trendFingerprint);
    }
    expect(await drainDecisionRowsBeforeCutoff({ db, cutoffSec: 200 })).toEqual({ deleted: 1, budgetExhausted: false });
    expect(sqlite.prepare("SELECT retention_reason FROM yield_source_decisions ORDER BY retention_reason").all())
      .toEqual([{ retention_reason: "episode" }, { retention_reason: "trend" }]);
  });
});
