import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_IDS } from "@shared/lib/stablecoins/registry";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { RESERVE_FEED_REVIEW_MAX_AGE_SEC, STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC } from "@shared/lib/status-thresholds";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import { createLatestSchemaFixtureTracker, createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  buildSupplyIntegrityConditions,
  compactSupplyIntegrityReport,
  confirmSupplyIntegrityConditions,
  loadSupplyIntegrityReport,
  SUPPLY_INTEGRITY_CONFIRM_KEY,
  REVIEWED_SUPPLY_CARRIES,
  REVIEWED_SUPPLY_VALUE_REBASELINES,
  type SupplyIntegrityReport,
} from "../supply-integrity";
import { assessSupplyIntegrityQuality } from "../status/supply-integrity-quality";
import {
  buildSupplySnapshotCompletionMarker,
  buildSupplySnapshotCoverageExpectation,
  type SupplySnapshotCompletionMarkerInput as Marker,
  getCompletedSupplySnapshot,
  preflightSupplySnapshot,
} from "../supply-snapshot-completion";
import type { StablecoinPublicationWaiver } from "../stablecoin-publication-coverage";

const fixtures = createLatestSchemaFixtureTracker();
const NOW = 1_790_000_000;
const TODAY = startOfUtcDaySec(new Date(NOW * 1000));
const ACTIVE = [...ACTIVE_IDS].slice(0, 14);
const SUPPLY_SOURCE = "defillama";
const CARRIES = ["coin-a", "coin-b", "coin-c", "coin-d", "coin-e", "coin-f"];
const CHARTS_MAX_AGE_SEC = 2 * CRON_INTERVALS["sync-stablecoin-charts"];

interface AssetInput {
  id: string;
  current: number | null;
  previous: number | null;
  supplyRestored?: boolean;
  unavailableReason?: string;
  supplyObservedAt?: number;
  currentSource?: string;
  previousSource?: string;
  previousGuard?: boolean;
  guard?: boolean;
  /** Older comparable daily rows, newest first, before the latest `previous` row. */
  history?: number[];
}

function asset(input: AssetInput) {
  return {
    id: input.id,
    name: input.id,
    symbol: input.id.slice(0, 4).toUpperCase(),
    price: 1,
    supplySource: input.currentSource ?? SUPPLY_SOURCE,
    supplyObservedAt: input.supplyObservedAt ?? NOW - 3600,
    ...(input.supplyRestored ? { supplyRestored: true } : {}),
    ...(input.unavailableReason ? { supplyUnavailableReason: input.unavailableReason } : {}),
    ...(input.guard ? { supplyChainGuard: { reason: "supply-chain-dropout", status: "quarantined", chains: [] } } : {}),
    circulating: input.current == null ? {} : { peggedUSD: input.current },
  };
}

function historyRows(input: AssetInput) {
  return [input.previous, ...(input.history ?? [])].map((value, index) => historyRow(input, value, index + 1));
}

function historyRow(input: AssetInput, value = input.previous, daysAgo = 1) {
  return {
    stablecoin_id: input.id,
    snapshot_date: TODAY - daysAgo * 86_400,
    circulating_usd: value ?? 0,
    supply_provenance: JSON.stringify({
      supplySource: input.previousSource ?? SUPPLY_SOURCE,
      supplyObservedAt: NOW - 90_000,
      supplyChainGuard: input.previousGuard
        ? { reason: "supply-chain-dropout", status: "chains-unavailable", chains: [] }
        : null,
    }),
  };
}

function supplyRun(unavailable: number, observed: number, startedAt = NOW - 900) {
  return {
    started_at: startedAt,
    status: "ok",
    metadata: JSON.stringify({
      priceSourceHealth: {
        active: { supplyCoverage: { complete: unavailable === 0, observedCount: observed, unavailableCount: unavailable } },
      },
      supplyChainGuard: { quarantinedAssetCount: 8, unavailableAssetCount: 0 },
      cacheWriteMode: "published", outputPublishedAt: startedAt + 5,
    }),
  };
}

function marker(overrides: Partial<Marker> = {}) {
  const ids = overrides.ownedRowIds ?? ACTIVE;
  return {
    ...buildSupplySnapshotCompletionMarker({
      snapshotDate: overrides.snapshotDate ?? TODAY,
      coverage: buildSupplySnapshotCoverageExpectation(ids, []),
      accountedActiveCount: overrides.accountedActiveCount ?? ids.length,
      ownedRowIds: ids,
      missingActiveIds: [],
      unavailableActiveIds: overrides.unavailableActiveIds ?? [],
    }),
    writtenRows: ids.length,
  };
}

function database(options: {
  assets: AssetInput[];
  marker?: Record<string, unknown> | null;
  persistedRows?: number;
  syncRuns?: ReturnType<typeof supplyRun>[];
  cacheThrows?: boolean;
  historyThrows?: boolean;
  confirmState?: unknown;
}) {
  const row = (key: string, value: unknown) => ({ key, value: JSON.stringify(value), updated_at: NOW - 60 });
  return mockD1([
    { match: "FROM cache WHERE key = ?", rows: [
      ...(options.cacheThrows ? [] : [row("stablecoins", { peggedAssets: options.assets.map(asset) })]),
      ...(options.marker === null ? [] : [row("snapshot-supply:last-write", options.marker ?? marker())]),
      ...(options.confirmState === undefined ? [] : [row(SUPPLY_INTEGRITY_CONFIRM_KEY, options.confirmState)]),
    ], ...(options.cacheThrows ? { throwError: new Error("D1_ERROR") } : {}) },
    { match: "supply-integrity-previous-rows", rows: options.assets.flatMap(historyRows),
      ...(options.historyThrows ? { throwError: new Error("D1_ERROR") } : {}) },
    { match: "WHERE job = 'sync-stablecoins'", rows: (options.syncRuns ?? []).map((run, _i, runs) => ({
      ...run, served_generation: runs[0].started_at + 5, served_run_in_flight: 0 })) },
    { match: "WHERE job = 'sync-stablecoin-charts'", rows: [] },
    { match: "SELECT COUNT(*) AS count FROM supply_history", rows: [], first: {
      count: options.persistedRows ?? (Array.isArray(options.marker?.ownedRowIds) ? options.marker.ownedRowIds.length : 0),
    } },
  ]);
}

function normalAssets(): AssetInput[] {
  return ACTIVE.map((id) => ({ id, current: 100, previous: 100 }));
}

function timedDatabase() {
  vi.useFakeTimers({ now: NOW * 1000 });
  return fixtures.open();
}

function loadReport(
  options: Parameters<typeof database>[0],
  now = NOW,
  rebaselines?: typeof REVIEWED_SUPPLY_VALUE_REBASELINES,
  carries?: typeof REVIEWED_SUPPLY_CARRIES,
) {
  return loadSupplyIntegrityReport(database(options), now, { rebaselines, carries });
}

function conditionOf(report: SupplyIntegrityReport, id: string) {
  return buildSupplyIntegrityConditions(report).find((condition) => condition.id === id);
}

function codes(report: SupplyIntegrityReport) {
  return assessSupplyIntegrityQuality(report).causes.map(c => c.code);
}

function integrityReport(count = 100): SupplyIntegrityReport {
  return {
    observedAt: NOW,
    value: {
      status: "ok", reason: null, checkedCount: count, excludedCount: 0,
      driftFindings: [], heldDriftFindings: [], heldDriftBaselines: {}, heldDriftUnknownReason: null,
      aggregateCurrentUsd: 100, aggregatePreviousUsd: 100, aggregateRatio: 1, frozen: false,
      carryIds: [], carryOldestAgeSec: 3 * 86_400, carryUnclockedCount: 0,
      acknowledgedCarryReviews: [], expiredCarryReviewIds: [], unacknowledgedCarryIds: [],
      unacknowledgedCarryOldestAgeSec: 3 * 86_400, unacknowledgedCarryUnclockedCount: 0,
      expectedActiveCount: count, cacheUpdatedAt: NOW - 60, historyFromDate: TODAY - 7 * 86_400,
    },
    availability: {
      status: "ok", reason: null, observedCount: count, unavailableCount: 0, share: 0,
      consecutiveGenerations: 0, previousGenerationReason: null, latestRunStartedAt: NOW - 900,
      servedGeneration: NOW - 900, maxAgeSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC,
      charts: { status: "ok", reason: null, runStartedAt: NOW - 600, codes: [], maxAgeSec: CHARTS_MAX_AGE_SEC },
    },
    snapshot: {
      status: "ok", reason: null, expectedDate: TODAY, snapshotDate: TODAY, due: false, current: true,
      identityVerified: true, expectedActiveCount: count, accountedActiveCount: count,
      writtenRows: count, persistedRows: count, unavailableActiveIds: [], band: null,
    },
  };
}

describe("supply integrity", () => {
  afterEach(() => {
    fixtures.closeAll();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("only acknowledges the renewed stt-silvertimes observation through its 7d carry ceiling", async () => {
    const start = Date.UTC(2026, 11, 27, 9, 45) / 1000;
    const expectedClock = Date.UTC(2026, 11, 25, 18, 35, 43) / 1000;
    const expiry = Date.UTC(2027, 0, 1, 18, 35, 43) / 1000;
    const read = async (now: number, clock = expectedClock, id = "stt-silvertimes") =>
      (await loadReport({ assets: [{ id, current: 10, previous: 10, supplyRestored: true,
        currentSource: "coingecko-fallback", supplyObservedAt: clock }] }, now)).value.acknowledgedCarryReviews;
    expect(await read(start)).toMatchObject([{ stablecoinId: "stt-silvertimes", supplyObservedAt: expectedClock, expiresAt: expiry }]);
    expect(await read(expiry)).toEqual([]);
    expect(await read(start, expectedClock + 1)).toEqual([]);
    // Retired by DEC-20261228-22: native on-chain supply replaces the CoinGecko cap carry.
    expect(await read(start, Date.UTC(2026, 11, 23, 6, 47, 13) / 1000, "susd1plus-lorenzo")).toEqual([]);
  });

  const carryReview = (stablecoinId: string, reason: "defillama-list-fill-default-carry" | "nav-parent-price-gap" | "coingecko-cap-carry") => ({
    stablecoinId, reviewedAt: 1794127260, expiresAt: 1794732060, owner: "ops" as const, reason, evidence: `fixture evidence for ${stablecoinId}`,
  });
  it.each([
    carryReview("said-gaib", "nav-parent-price-gap"),
    ...["doc-money-on-chain", "nusd-nexus", "usdnr-nerona"].map(stablecoinId => carryReview(stablecoinId, "defillama-list-fill-default-carry")),
    carryReview("wm-m0", "coingecko-cap-carry"),
  ].flatMap(review => [false, true].map(retired => [review, retired] as const)))
  ("acknowledges only in-use $stablecoinId carries and re-arms at expiry (retired: $1)", async (review, retired) => {
    const { stablecoinId, reviewedAt, expiresAt } = review;
    expect(ACTIVE_IDS.has(stablecoinId)).toBe(true);
    expect(review.evidence).toBeTruthy();
    expect(expiresAt - reviewedAt).toBeGreaterThan(0);
    expect(expiresAt - reviewedAt).toBeLessThanOrEqual(RESERVE_FEED_REVIEW_MAX_AGE_SEC);
    const carried = [{ id: stablecoinId, current: 0, previous: 100, supplyRestored: true, supplyObservedAt: reviewedAt - 3600,
      guard: review.reason === "defillama-list-fill-default-carry", currentSource: review.reason === "coingecko-cap-carry"
        ? "coingecko-fallback" : review.reason === "nav-parent-price-gap" ? "onchain-total-supply" : "defillama" }];
    const read = (now: number, assets: AssetInput[] = carried) => loadReport({ assets }, now, undefined, retired ? [] : [review]);
    const active = await read(reviewedAt);
    expect(active.value.carryIds).toHaveLength(1);
    expect(active.value.acknowledgedCarryReviews).toHaveLength(+!retired);
    expect(active.value.unacknowledgedCarryIds).toEqual(retired ? [stablecoinId] : []);
    expect(codes(active).includes("supply_carry_reviews_acknowledged")).toBe(!retired);
    expect(codes(active)).not.toContain("supply_carry_stale");
    expect(conditionOf(active, "carry")?.active).toBe(false);
    for (const age of [3600, 3 * 86400]) {
      const mixed = await read(reviewedAt, [...carried, { ...carried[0], id: ACTIVE[0], supplyObservedAt: reviewedAt - age }]);
      expect(mixed.value.unacknowledgedCarryIds).toEqual([ACTIVE[0], ...(retired ? [stablecoinId] : [])].sort());
      expect(codes(mixed).includes("supply_carry_stale")).toBe(age > 48 * 3600);
      expect(conditionOf(mixed, "carry")?.active).toBe(age > 48 * 3600);
    }
    for (const offset of [STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC + 1, STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC, 1, 0]) {
      const report = await read(expiresAt - offset);
      expect(codes(report).includes("supply_carry_reviews_expiring")).toBe(!retired && offset > 0 && offset <= STATUS_REVIEW_EXPIRY_REMINDER_WINDOW_SEC);
      expect(codes(report).includes("supply_carry_reviews_expired")).toBe(!retired && offset === 0);
      expect(codes(report).includes("supply_carry_stale")).toBe(retired || offset === 0);
    }
    for (const now of [reviewedAt - 1, expiresAt]) {
      expect((await read(now)).value.acknowledgedCarryReviews).toEqual([]);
    }
    for (const assets of [carried.map(a => ({ ...a, current: null })), carried.map(a => ({ ...a, supplyRestored: false })),
      carried.map(a => ({ ...a, guard: !a.guard, currentSource: a.guard ? "onchain-total-supply" : "defillama" })),
      carried.map(a => ({ ...a, guard: false, currentSource: a.currentSource === "coingecko-fallback"
        ? "onchain-total-supply" : "other" }))]) {
      for (const now of [expiresAt - 1, expiresAt]) {
        const report = await read(now, assets);
        expect(report.value.acknowledgedCarryReviews).toEqual([]);
        expect(codes(report).some(code => code.startsWith("supply_carry_reviews_"))).toBe(false);
      }
    }
  });
  it("reads bounded chart publication evidence behind completed buckets without hiding failures", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(
      "INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES ('sync-stablecoin-charts', ?, 0, ?, ?)",
    );
    const run = (metadata: unknown, age = 1800, status = "ok") => ({
      startedAt: NOW - age, status, metadata: typeof metadata === "string" ? metadata : JSON.stringify(metadata),
    });
    const published = run({ cacheWriteMode: "published", lastWriteAdvanced: true }, 3600);
    const skip = run({ reason: "cadence_bucket_completed" });
    const truncated = run({ quality: { reason: "chart-history-truncated", codes: ["point-count-drop"] } });
    const noEvidence = "no-publication-evidence";
    const stale = "publication-stale";
    const cases: [ReturnType<typeof run>[], string, string | null, number?, string[]?][] = [
      [[published, skip], "ok", null, published.startedAt],
      [[run({ cacheWriteMode: "skipped-newer", lastWriteAdvanced: true }, 3600), skip], "ok", null],
      [[run({ lastWriteAdvanced: true }, CHARTS_MAX_AGE_SEC), skip], "ok", null],
      [[run({ lastWriteAdvanced: true }, CHARTS_MAX_AGE_SEC + 1), skip], "unknown", stale],
      [[run({ lastWriteAdvanced: true }, CHARTS_MAX_AGE_SEC + 1)], "unknown", stale],
      [[run({ lastWriteAdvanced: true }, -1)], "unknown", stale],
      [[skip], "unknown", noEvidence],
      [[run({ reason: "cadence_bucket_completed", cacheWriteMode: "published", lastWriteAdvanced: true })], "unknown", noEvidence],
      [[published, truncated], "truncated", "chart-history-truncated", undefined, ["point-count-drop"]],
      [[published, truncated, run({ reason: "cadence_bucket_completed" }, 60)], "truncated", "chart-history-truncated"],
      [[published, run({}, 2400, "error"), skip], "unknown", "run-error"],
      [[published, run("unreadable", 2400), skip], "unknown", "metadata-unreadable"],
      [[published, run(null, 2400), skip], "unknown", "metadata-unavailable"],
      [[published, run({ cacheWriteMode: "skipped-newer", lastWriteAdvanced: false }, 2400), skip], "unknown", noEvidence],
      [[published, run({ reason: "cadence_bucket_in_progress" })], "unknown", noEvidence],
      [[published, run({ reason: "cadence_bucket_completed" }, 900, "error")], "unknown", "run-error"],
      [[published, ...Array.from({ length: 8 }, (_, i) => run({ reason: "cadence_bucket_completed" }, i * 60))], "unknown", noEvidence],
    ];
    for (const [runs, status, reason, runStartedAt, codes] of cases) {
      sqlite.exec("DELETE FROM cron_runs");
      for (const row of runs) insert.run(row.startedAt, row.status, row.metadata);
      const report = await loadSupplyIntegrityReport(db, NOW);
      expect(report.availability.charts, JSON.stringify(runs)).toMatchObject({
        status,
        reason: reason == null || status === "truncated" ? reason : `sync-stablecoin-charts-${reason}`,
        maxAgeSec: CHARTS_MAX_AGE_SEC,
        ...(runStartedAt == null ? {} : { runStartedAt }),
        ...(codes == null ? {} : { codes }),
      });
    }
    sqlite.exec("DELETE FROM cron_runs");
    const q = run({ cacheWriteMode: "published", quality: { reason: "chart-bucket-drift-quarantined", buckets: ["peggedCAD"] } });
    insert.run(q.startedAt, q.status, q.metadata);
    const quarantined = await loadSupplyIntegrityReport(db, NOW);
    expect(quarantined.availability.charts).toMatchObject({ status: "ok", quarantinedBuckets: ["peggedCAD"] });
    expect(assessSupplyIntegrityQuality(quarantined)).toMatchObject({
      status: "healthy", causes: expect.arrayContaining([expect.objectContaining({ code: "chart_bucket_drift_quarantined", value: 1 })]),
    });
    const failed = await loadSupplyIntegrityReport(mockD1([
      { match: "WHERE job = 'sync-stablecoin-charts'", rows: [], throwError: new Error("D1_ERROR") },
    ]), NOW);
    expect(failed.availability.charts).toMatchObject({ status: "unknown", reason: "sync-stablecoin-charts-read-failed" });
  });

  it("flags per-asset generation drift and excludes provenance-named carry/repair rows", async () => {
    const assets = normalAssets();
    assets[0] = { ...assets[0], current: 40 };
    assets[1] = { ...assets[1], current: 250 };
    assets[2] = { ...assets[2], current: 30, supplyRestored: true };
    assets[3] = { ...assets[3], current: 20, previousGuard: true };
    assets[4] = { ...assets[4], current: 20, previousSource: "coingecko-gap-fill" };
    const report = await loadReport({ assets });

    expect(report.value).toMatchObject({
      status: "ok", checkedCount: 11, excludedCount: 3, carryIds: [assets[2].id], frozen: false,
      driftFindings: [{ stablecoinId: assets[0].id, ratio: 0.4 }, { stablecoinId: assets[1].id, ratio: 2.5 }],
    });
  });

  it("flags frozen totals only for a representative cohort", async () => {
    for (const [ids, frozen] of [[ACTIVE_IDS, true], [ACTIVE, false]] as const) {
      const r = await loadReport({ assets: [...ids].map(id => ({ id, current: 100, previous: 100 })) });
      expect(r.value.checkedCount).toBe([...ids].length);
      expect(r.value.frozen).toBe(frozen);
      expect(conditionOf(r, "value-drift")?.active).toBe(frozen);
    }
  });

  it("marks value drift unknown when no comparable daily history exists", async () => {
    const noHistory = await loadSupplyIntegrityReport(mockD1([
      { match: "FROM cache WHERE key = ?", rows: [{ key: "stablecoins", value: JSON.stringify({ peggedAssets: normalAssets().map(asset) }), updated_at: NOW - 60 }] },
      ...["supply-integrity-previous-rows", "WHERE job = 'sync-stablecoins'", "WHERE job = 'sync-stablecoin-charts'"]
        .map(match => ({ match, rows: [] })),
    ]), NOW);
    expect(noHistory.value.status).toBe("unknown");
    expect(noHistory.value.reason).toBe("insufficient-comparable-history");
  });

  it("requires two consecutive unavailable-supply breaches", async () => {
    for (const previous of [0, 2]) {
      const r = await loadReport({ assets: normalAssets(), syncRuns: [supplyRun(2, 98), supplyRun(previous, 100 - previous, NOW - 1800)] });
      expect(r.availability).toMatchObject({ status: "ok", unavailableCount: 2, observedCount: 98, consecutiveGenerations: previous ? 2 : 1 });
      expect(conditionOf(r, "availability")?.active).toBe(previous > 0);
    }
  });

  it("grades only the served generation its own published run recorded", async () => {
    const { db, sqlite } = fixtures.open();
    const failed = (age: number, metadata: unknown = { reason: "abandoned" }) =>
      ({ started_at: NOW - age, status: "error", metadata: metadata === null ? null : JSON.stringify(metadata) });
    const published = supplyRun(2, 98, NOW - 1200), older = supplyRun(2, 98, NOW - 2100);
    const clock = NOW - 1195, newer = NOW - 295;
    const withMetadata = (value: object) => ({ ...published, metadata: JSON.stringify({ cacheWriteMode: "published", ...value }) });
    const served = (reason: string) => `served-generation-${reason}`;
    // [case, runs, served clock (null: no cache row), expected reason (null: graded), lease seconds left of a run started at NOW - 300, heartbeat age]
    for (const [name, runs, servedAt, reason, leaseLeftSec, heartbeatAgeSec = 30] of [
      ["exact match behind failed attempts", [failed(300), published, failed(1500, null), older], clock, null],
      ["missing clock", [published, older], null, served("unavailable")],
      ["invalid clock", [published, older], 0, served("unavailable")],
      ["older clock", [published, older], clock - 1, served("older")],
      ["future clock", [published, older], NOW + 1, served("future")],
      ["newer, recorded abandoned inside the timeout", [failed(300), published], newer, served("unrecorded"), 60],
      ["newer, no run evidence", [published], newer, served("unrecorded")],
      ["newer, killed run with an expired lease", [published], newer, served("unrecorded"), -1],
      ["newer, killed run whose lease has gone silent", [published], newer, served("unrecorded"), 300, 300],
      ["newer, run still in flight", [published], newer, served("recording"), 60],
      ["older than the in-flight run", [published], NOW - 301, served("unrecorded"), 60],
      ["publication without a clock", [withMetadata({ outputPublishedAt: null })], clock, "publication-clock-unavailable"],
      ["publication without coverage", [withMetadata({ outputPublishedAt: clock }), older], clock, "supply-coverage-unavailable"],
      ["stale", [failed(900), older], NOW - 2095, "publication-stale"],
      ["no publication", [failed(900)], clock, "publication-unavailable"],
    ] as ReadonlyArray<[string, Array<{ started_at: number; status: string; metadata: string | null }>, number | null, string | null, number?, number?]>) {
      sqlite.exec("DELETE FROM cron_runs; DELETE FROM cache; DELETE FROM cron_run_progress; DELETE FROM cron_leases");
      if (servedAt != null) sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('stablecoins', '{}', ?)").run(servedAt);
      for (const run of runs) sqlite.prepare(
        "INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES ('sync-stablecoins', ?, 0, ?, ?)",
      ).run(run.started_at, run.status, run.metadata);
      if (leaseLeftSec !== undefined) {
        sqlite.prepare("INSERT INTO cron_run_progress (job, started_at, updated_at, lease_owner) VALUES ('sync-stablecoins', ?, ?, 'owner')")
          .run(NOW - 300, NOW - 30);
        sqlite.prepare("INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at) VALUES ('sync-stablecoins', 'owner', ?, ?, ?)")
          .run(NOW + leaseLeftSec, NOW - heartbeatAgeSec, NOW - heartbeatAgeSec);
      }
      const report = await loadSupplyIntegrityReport(db, NOW);
      expect(report.availability, name).toMatchObject(reason == null
        ? { status: "ok", reason: null, consecutiveGenerations: 2, latestRunStartedAt: clock }
        : { status: "unknown", reason: `sync-stablecoins-${reason}`, share: null, latestRunStartedAt: null });
      // The observed served clock and its budget survive a verdict that grades nothing.
      const freshness = { servedGeneration: reason === "publication-unavailable" ? null : servedAt || null, maxAgeSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC };
      expect(report.availability, name).toMatchObject(freshness);
      expect(compactSupplyIntegrityReport(report).availability, name).toMatchObject(freshness);
      if (reason === "publication-stale") {
        expect(assessSupplyIntegrityQuality(report).causes[0].message)
          .toContain(`served generation ${new Date(servedAt! * 1000).toISOString()}, budget 30m`);
      }
    }

    // Out-of-Date-range microsecond clock must report supply_integrity_unknown without throwing RangeError.
    sqlite.exec("DELETE FROM cron_runs; DELETE FROM cache");
    const microsecondClock = NOW * 1_000_000;
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('stablecoins', '{}', ?)").run(microsecondClock);
    sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES ('sync-stablecoins', ?, 0, 'ok', ?)")
      .run(published.started_at, published.metadata);
    const report = await loadSupplyIntegrityReport(db, NOW);
    expect(report.availability).toMatchObject({
      status: "unknown", reason: "sync-stablecoins-served-generation-future",
      servedGeneration: microsecondClock, maxAgeSec: STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC,
    });
    expect(assessSupplyIntegrityQuality(report).causes[0]).toMatchObject({
      code: "supply_integrity_unknown",
      message: expect.stringContaining(`invalid-clock(${microsecondClock}), budget 30m`),
    });
  });

  it("confirms a streak only from a strictly older clocked generation", async () => {
    const { db, sqlite } = fixtures.open();
    const served = NOW - 895;
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('stablecoins', '{}', ?)").run(served);
    const insert = (run: ReturnType<typeof supplyRun>, metadata = JSON.parse(run.metadata)) => sqlite.prepare(
      "INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES ('sync-stablecoins', ?, 0, 'ok', ?)",
    ).run(run.started_at, JSON.stringify(metadata));
    const prior = supplyRun(2, 98, NOW - 1800);
    for (const [name, patch, reason] of [
      ["older", {}, null],
      ["null", { outputPublishedAt: null }, "clock-unavailable"],
      ["zero", { outputPublishedAt: 0 }, "clock-unavailable"],
      ["fractional", { outputPublishedAt: served - 900.5 }, "clock-unavailable"],
      ["equal", { outputPublishedAt: served }, "clock-not-older"],
      ["newer", { outputPublishedAt: served + 1 }, "clock-not-older"],
      ["uncovered", { priceSourceHealth: null }, "supply-coverage-unavailable"],
      ["absent", null, "unavailable"],
    ] as const) {
      sqlite.exec("DELETE FROM cron_runs");
      insert(supplyRun(2, 98));
      if (patch) insert(prior, { ...JSON.parse(prior.metadata), ...patch });
      const report = await loadSupplyIntegrityReport(db, NOW);
      const previousReason = reason && `sync-stablecoins-previous-publication-${reason}`;
      expect(report.availability, name).toMatchObject({
        status: "ok", reason: null, observedCount: 98, unavailableCount: 2, share: 0.02,
        consecutiveGenerations: reason ? 1 : 2, previousGenerationReason: previousReason,
      });
      // Missing prior evidence neither raises the alert nor clears one already standing.
      expect(conditionOf(report, "availability"), name).toMatchObject({ active: !reason, unknown: !!reason });
      expect(codes(report).includes("supply_availability_degraded"), name).toBe(!reason);
      if (previousReason) expect(assessSupplyIntegrityQuality(report).causes[0].message, name).toContain(previousReason);
    }
    // Coverage back inside the budget needs no prior generation to clear.
    sqlite.exec("DELETE FROM cron_runs");
    insert(supplyRun(0, 100));
    expect(conditionOf(await loadSupplyIntegrityReport(db, NOW), "availability")).toMatchObject({ active: false, unknown: false });
  });

  it("flags overdue, partial and lost snapshot rows", async () => {
    for (const [snapshot, persistedRows, condition, label] of [
      [marker({ snapshotDate: TODAY - 86_400 }), 14, "snapshot-overdue", "snapshot overdue"],
      [marker({ unavailableActiveIds: [ACTIVE[0]], ownedRowIds: ACTIVE.slice(0, 13) }), 13, "snapshot-partial", "unavailable supply"],
      [marker(), 10, "snapshot-partial", "persisted 10 of 14"],
    ] as const) {
      const r = await loadReport({ assets: normalAssets(), marker: snapshot, persistedRows });
      expect(conditionOf(r, condition)).toMatchObject({ active: true, label: expect.stringContaining(label) });
      expect(r.snapshot).toMatchObject({ current: condition !== "snapshot-overdue", persistedRows: condition === "snapshot-overdue" ? null : persistedRows });
    }
  });

  it("keeps carry evidence when only the daily-history read fails", async () => {
    const assets = normalAssets();
    assets[0] = { ...assets[0], current: 30, supplyRestored: true };
    assets[1] = { ...assets[1], current: null, supplyRestored: true };
    const report = await loadReport({ assets, historyThrows: true });
    expect(report.value).toMatchObject({ status: "unknown", reason: "supply-history-read-failed", carryIds: [assets[0].id] });
    expect(conditionOf(report, "carry")?.active).toBe(false);
  });

  it("keeps every dimension unknown when the source reads fail", async () => {
    const report = await loadReport({ assets: normalAssets(), cacheThrows: true });
    expect(report.value.status).toBe("unknown");
    expect(report.snapshot.status).toBe("unknown");
    for (const id of ["value-drift", "carry", "snapshot-overdue"] as const) {
      expect(conditionOf(report, id)?.unknown).toBe(true);
    }
  });

  it("confirms twice, resetting on signature change or recovery", async () => {
    const { db } = timedDatabase();
    const c = { id: "value-drift" as const, label: "drift", active: true, unknown: false, signature: "a" };
    for (const [active, signature, confirmed] of [
      [true, "a", false], [true, "a", true], [true, "b", false], [false, "a", false], [true, "a", false],
    ] as const) expect((await confirmSupplyIntegrityConditions(db, [{ ...c, active, signature }]))[0].active).toBe(confirmed);
  });

  it("grades value/snapshot findings into ops-only data-quality causes", () => {
    const base = integrityReport(12);
    Object.assign(base.value, {
      driftFindings: [{ stablecoinId: "usdt-tether", currentUsd: 40, previousUsd: 100, ratio: 0.4, baselineKind: "previous-row" }],
      aggregateCurrentUsd: 1_100, aggregatePreviousUsd: 1_200, aggregateRatio: 1.1, carryOldestAgeSec: null,
    });
    Object.assign(base.snapshot, { snapshotDate: TODAY - 86_400, due: true, current: false, persistedRows: null });
    const assessment = assessSupplyIntegrityQuality(base);
    expect(assessment.status).toBe("degraded");
    expect(codes(base)).toEqual(expect.arrayContaining(["supply_value_drift", "supply_snapshot_overdue"]));
    expect(assessSupplyIntegrityQuality(null).causes[0].code).toBe("supply_integrity_unknown");
    Object.assign(base.snapshot, { due: false });
    base.value.expectedActiveCount = 400;
    expect(assessSupplyIntegrityQuality(base).status).toBe("healthy");
    expect(codes(base)).toContain("supply_value_drift");
  });

  it("keeps known carry evidence when the value comparison is unknown", () => {
    const base = integrityReport();
    Object.assign(base.value, {
      status: "unknown", reason: "supply-history-read-failed", checkedCount: 0,
      aggregateCurrentUsd: null, aggregatePreviousUsd: null, aggregateRatio: null,
      unacknowledgedCarryIds: CARRIES, unacknowledgedCarryOldestAgeSec: 5 * 86_400,
    });
    const assessment = assessSupplyIntegrityQuality(base);
    expect(codes(base)).toEqual(expect.arrayContaining(["supply_carry_stale", "supply_integrity_unknown"]));
    expect(assessment.status).toBe("degraded");
  });

  it("keeps carry confirmation when membership changes above the threshold", async () => {
    const { db } = timedDatabase();
    const reportWithCarry = (carryIds: string[]) => {
      const report = integrityReport();
      report.value.unacknowledgedCarryIds = carryIds;
      return report;
    };
    const carryOf = (conditions: ReturnType<typeof buildSupplyIntegrityConditions>) =>
      conditions.find((condition) => condition.id === "carry")!;
    const first = buildSupplyIntegrityConditions(reportWithCarry(CARRIES.slice(0, 5)));
    const second = buildSupplyIntegrityConditions(reportWithCarry([...CARRIES.slice(0, 4), CARRIES[5]]));
    expect(carryOf(first).signature).toBe(carryOf(second).signature);

    expect(carryOf(await confirmSupplyIntegrityConditions(db, first)).active).toBe(false);
    expect(carryOf(await confirmSupplyIntegrityConditions(db, second)).active).toBe(false);
    expect(carryOf(await confirmSupplyIntegrityConditions(db, second)).active).toBe(true);
  });

  it("persists held baselines with the confirmation state", async () => {
    const { db, sqlite } = timedDatabase();
    const condition = {
      id: "value-drift" as const, label: "drift", active: true, unknown: false, signature: "value-drift", held: { "coin-a": 100 },
    };
    await confirmSupplyIntegrityConditions(db, [condition]);
    await confirmSupplyIntegrityConditions(db, [condition]);
    const stored = sqlite.prepare("SELECT value FROM cache WHERE key = ?")
      .get(SUPPLY_INTEGRITY_CONFIRM_KEY) as { value: string };
    expect(JSON.parse(stored.value)["value-drift"]).toMatchObject({ runs: 2, held: { "coin-a": 100 } });
  });

  it("holds drift across rollover, clearing only when the observed value returns", async () => {
    for (const current of [13, 100]) {
      const assets = normalAssets(), id = assets[0].id, active = current === 13;
      assets[0] = { ...assets[0], current, previous: 13 };
      const r = await loadReport({ assets, confirmState: { "value-drift": { signature: "value-drift", runs: 3, held: { [id]: 100 } } } });
      expect(r.value.driftFindings).toEqual([]);
      expect(r.value.heldDriftFindings.map(f => f.stablecoinId)).toEqual(active ? [id] : []);
      expect(r.value.heldDriftBaselines).toEqual(active ? { [id]: 100 } : {});
      expect(conditionOf(r, "value-drift")).toMatchObject({ active, unknown: false, held: active ? { [id]: 100 } : {} });
      const assessment = assessSupplyIntegrityQuality(r);
      if (active) {
        expect(assessment.status).toBe("degraded");
        expect(assessment.causes.find((c) => c.code === "supply_value_drift")?.message)
          .toContain(`1 asset(s) against the baseline held since the drift was first raised (${id} 0.13x)`);
      }
      expect(codes(r).includes("supply_value_drift")).toBe(active);
    }
  });

  it("compares against the established level, not an outlier latest daily row", async () => {
    // stusd-stoneyield: the 2026-12-02 row was a one-day 0.34x valuation glitch.
    const established = [2_852_036, 2_886_706, 2_878_862, 2_887_245], level = (2_878_862 + 2_886_706) / 2;
    for (const [current, previous, history, baseline] of [
      [2_880_000, 977_222, established, null], // recovery from the glitch row: nothing fresh, nothing held
      [636_728, 977_222, established, level], // glitch persists: held at the established level
      [2_880_000, 977_222, [], 977_222], // no predecessors: the latest row stays the baseline
      [13, 100, [100, 100], 100], // a real drop still holds its pre-move baseline
      [13, 13, [100, 100, 100], 100], // ... including one first seen after the rollover
      [13, 13, [13, 13, 100], null], // the new level is established; any held baseline owns it
    ] as const) {
      const assets = normalAssets(), id = assets[0].id;
      assets[0] = { ...assets[0], current, previous, history: [...history] };
      const report = await loadReport({ assets });
      expect(report.value.driftFindings.map((finding) => finding.previousUsd)).toEqual(baseline == null ? [] : [baseline]);
      expect(conditionOf(report, "value-drift")?.held).toEqual(baseline == null ? {} : { [id]: baseline });
      const message = assessSupplyIntegrityQuality(report).causes.find((c) => c.code === "supply_value_drift")?.message ?? "";
      const usesMedian = baseline != null && baseline !== previous;
      expect(report.value.driftFindings.map((finding) => finding.baselineKind))
        .toEqual(baseline == null ? [] : [usesMedian ? "established-median" : "previous-row"]);
      expect(message.includes(`1 asset(s) against the established median of earlier daily rows (${id} `)).toBe(usesMedian);
      expect(message.includes(`1 asset(s) against the previous daily row (${id} `)).toBe(baseline != null && !usesMedian);
    }
  });

  it.each(["supply-chain-dropout", undefined])("keeps a quarantined asset's held baseline (%s)", async (unavailableReason) => {
    const { db, sqlite } = timedDatabase();
    const assets = normalAssets();
    const drifted = assets[0].id;
    assets[0] = { ...assets[0], current: null, unavailableReason };
    const state = { "value-drift": { signature: "value-drift", runs: 3, held: { [drifted]: 100 } } };
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(SUPPLY_INTEGRITY_CONFIRM_KEY, JSON.stringify(state), NOW);
    const report = await loadReport({ assets, confirmState: state });
    expect(report.value.heldDriftBaselines).toEqual({ [drifted]: 100 });
    expect(report.value.heldDriftUnknownReason).toBe(unavailableReason ? null : "held-drift-value-unavailable");
    const condition = conditionOf(report, "value-drift")!;
    expect(condition).toMatchObject({ active: false, unknown: !unavailableReason, held: { [drifted]: 100 } });
    expect((await confirmSupplyIntegrityConditions(db, [condition]))[0])
      .toMatchObject({ active: false, unknown: !unavailableReason });
    const select = sqlite.prepare("SELECT value FROM cache WHERE key = ?");
    const confirmState = JSON.parse((select.get(SUPPLY_INTEGRITY_CONFIRM_KEY) as { value: string }).value);
    expect(confirmState["value-drift"]).toMatchObject({ runs: unavailableReason ? 0 : 3, held: { [drifted]: 100 } });
    for (const current of [13, 100]) {
      assets[0] = { ...assets[0], current, previous: 13, unavailableReason: undefined };
      const returned = await loadReport({ assets, confirmState });
      expect(returned.value.driftFindings).toEqual([]);
      const returning = conditionOf(returned, "value-drift")!;
      expect(returning).toMatchObject({ active: current === 13, unknown: false, held: current === 13 ? { [drifted]: 100 } : {} });
      expect((await confirmSupplyIntegrityConditions(db, [returning]))[0].active).toBe(current === 13 && !unavailableReason);
    }
    expect(JSON.parse((select.get(SUPPLY_INTEGRITY_CONFIRM_KEY) as { value: string }).value)).toEqual({});
  });

  it.each(REVIEWED_SUPPLY_VALUE_REBASELINES.map(({ stablecoinId, baselineUsd }) => [stablecoinId, baselineUsd] as const))
  ("clears the held drift at %s's reviewed cache level", async (id, current) => {
    const review = REVIEWED_SUPPLY_VALUE_REBASELINES.find(({ stablecoinId }) => stablecoinId === id)!;
    const previous = current * 3;
    expect(ACTIVE_IDS.has(id)).toBe(true);
    expect(review.evidenceUrls.length).toBeGreaterThan(0);
    expect(review.expiresAt - review.reviewedAt).toBe(14 * 86400);
    const report = await loadReport({
      assets: [{ id, current, previous }],
      confirmState: { "value-drift": { signature: "x", runs: 2, held: { [id]: previous } } },
    }, review.reviewedAt);
    expect(report.value).toMatchObject({ driftFindings: [], heldDriftFindings: [], heldDriftBaselines: {} });
  });

  it("honours reviewed re-baselines", async () => {
    expect(REVIEWED_SUPPLY_VALUE_REBASELINES.map(({ stablecoinId }) => stablecoinId)).not.toContain("usdcx-movement");
    const start = Date.parse("2026-11-23T12:54:00Z") / 1000;
    const review = (stablecoinId: string, baselineUsd: number) =>
      ({ stablecoinId, baselineUsd, reviewedAt: start, expiresAt: start + 7 * 86400, evidenceUrls: [], reason: "fixture" });
    const reviews = [review("ethenausdc-steakhouse", 4_536_003.46), review("sparkusdc-spark", 3_574_943.02)];
    const a = normalAssets();
    a[0] = { ...a[0], id: "ethenausdc-steakhouse", current: 4_536_003.46, previous: 44_945_335 };
    a[1] = { ...a[1], id: "usdglo-glo", current: 300_000, previous: 300_000 };
    const r = await loadReport({
      assets: a,
      confirmState: { "value-drift": { signature: "x", runs: 2, held: { "ethenausdc-steakhouse": 44_945_335, "usdglo-glo": 2_900_000 } } },
    }, start, reviews);
    expect(r.value).toMatchObject({ driftFindings: [], heldDriftFindings: [{ stablecoinId: "usdglo-glo" }] });
    const [reviewed, current, previous] = ["sparkusdc-spark", 3_574_943.02, 164_420_938.01] as const;
    const expiry = start + 7 * 86400;
    for (const [now, value, accepted, rebaselines, id] of [
      [start - 1, current, false, reviews, reviewed], [start, current, true, reviews, reviewed], [start, current, false, undefined, reviewed],
      // An active review accepts the ordinary 0.5-2x band around its own level, and nothing wider.
      [start, current * 0.5, true, reviews, reviewed], [start, current * 2, true, reviews, reviewed],
      [start, current * 0.49, false, reviews, reviewed], [start, current * 2.01, false, reviews, reviewed],
      [expiry - 1, current * 0.9, true, reviews, reviewed], [expiry, current, false, reviews, reviewed],
      // Unreviewed on purpose (DEC-20261228-14): another asset's review never covers it.
      [start, current, false, reviews, "usdcx-movement"],
    ] as const) {
      const report = await loadReport({
        assets: [{ id, current: value, previous }],
        confirmState: { "value-drift": { signature: "x", runs: 2, held: { [id]: previous } } },
      }, now, rebaselines);
      expect(report.value.driftFindings.map((finding) => finding.stablecoinId)).toEqual(accepted ? [] : [id]);
      expect(report.value.heldDriftFindings).toEqual([]);
      expect(report.value.heldDriftBaselines[id]).toBe(accepted ? undefined : previous);
    }
  });

  it("keeps sub-breadth carry, availability and partial-snapshot causes non-degrading", () => {
    const report = integrityReport();
    report.value.unacknowledgedCarryIds = ["coin-a"];
    Object.assign(report.availability, { observedCount: 99, unavailableCount: 1, share: 0.01, consecutiveGenerations: 2 });
    Object.assign(report.snapshot, { due: true, unavailableActiveIds: ["coin-a"], band: "elevated" });
    const assessment = assessSupplyIntegrityQuality(report);
    expect(assessment.status).toBe("healthy");
    expect(codes(report)).toEqual(expect.arrayContaining([
      "supply_carry_stale",
      "supply_availability_degraded",
      "supply_snapshot_partial",
    ]));
    expect(assessSupplyIntegrityQuality({ ...report, snapshot: { ...report.snapshot, band: "systemic" } }).status).toBe("degraded");
  });
});

const SNAPSHOT_DATE = Date.UTC(2026, 6, 10) / 1000;

const markerDb = (value: Record<string, unknown>) => mockD1([{ match: "cache", matchBinds: ["snapshot-supply:last-write"], rows: [markerRow(value)] }]);

function markerRow(value: Record<string, unknown>) {
  return { key: "snapshot-supply:last-write", value: JSON.stringify(value), updated_at: SNAPSHOT_DATE + 60 };
}

describe("supply snapshot completion identity", () => {
  it("admits the exact 1800-second cache boundary using the supplied observation clock", async () => {
    const { sqlite: handle, db } = createLatestSchemaSqlite();
    using sqlite = handle;
    const nowSec = SNAPSHOT_DATE + 3600;
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(
      "stablecoins",
      JSON.stringify({ peggedAssets: [{
        id: "usdt-tether", name: "Tether", symbol: "USDT", pegType: "peggedUSD",
        pegMechanism: "fiat-backed", circulating: { peggedUSD: 100 }, chains: [],
      }] }),
      nowSec - 1800,
    );
    const result = await preflightSupplySnapshot(db, {
      nowSec,
      maxCacheAgeSec: 1800,
      requiredActiveIds: ["usdt-tether"],
      publicationWaivers: [],
      deriveCoverage: (payload) => ({ accountedIds: payload.peggedAssets.map((asset) => asset.id), context: null }),
    });
    expect(result).toMatchObject({
      kind: "ready", cacheAgeSec: 1800, snapshotDate: SNAPSHOT_DATE,
      publicationCoverage: { complete: true },
    });
  });

  it("is order-independent but changes for a same-count ID replacement", () => {
    const first = buildSupplySnapshotCoverageExpectation(["coin-b", "coin-a"], []);
    const reordered = buildSupplySnapshotCoverageExpectation(["coin-a", "coin-b"], []);
    const replaced = buildSupplySnapshotCoverageExpectation(["coin-a", "coin-c"], []);

    expect(first).toEqual(reordered);
    expect(first.expectedActiveCount).toBe(2);
    expect(first.coverageDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(replaced.expectedActiveCount).toBe(first.expectedActiveCount);
    expect(replaced.coverageDigest).not.toBe(first.coverageDigest);
  });

  it("binds an applied waiver's stablecoin identity, owner, and expiry", () => {
    const waiver: StablecoinPublicationWaiver = {
      stablecoinId: "coin-b", owner: "data-platform", reason: "upstream unavailable", expiresAt: SNAPSHOT_DATE + 3600,
    };
    const baseline = buildSupplySnapshotCoverageExpectation(["coin-a", "coin-b"], [waiver]);

    for (const changed of [{ owner: "data-operations" }, { expiresAt: waiver.expiresAt + 1 }, { stablecoinId: "coin-a" }]) {
      expect(buildSupplySnapshotCoverageExpectation(["coin-a", "coin-b"], [{ ...waiver, ...changed }]).coverageDigest)
        .not.toBe(baseline.coverageDigest);
    }
  });

  it("keeps v1 markers readable but never treats their count equality as exact", async () => {
    const db = markerDb({
        snapshotDate: SNAPSHOT_DATE, coverageVersion: 1, expectedActiveCount: 2, accountedActiveCount: 2, ownedRowIds: ["coin-a", "coin-b"],
      });

    await expect(getCompletedSupplySnapshot(db)).resolves.toMatchObject({
      snapshotDate: SNAPSHOT_DATE,
      exactCoverageVerified: false,
      ownedRowIds: null,
    });
  });

  it("requires the current exact expectation and canonical ownership proof", async () => {
    const expectedCoverage = buildSupplySnapshotCoverageExpectation(["coin-a", "coin-b"], []);
    const db = markerDb({
        snapshotDate: SNAPSHOT_DATE, coverageVersion: 2, ...expectedCoverage, accountedActiveCount: 2, ownedRowIds: ["coin-a", "coin-b"],
      });

    await expect(getCompletedSupplySnapshot(db, { expectedCoverage })).resolves.toMatchObject({
      exactCoverageVerified: true,
      ownedRowIds: ["coin-a", "coin-b"],
    });

    const changedCoverage = buildSupplySnapshotCoverageExpectation(["coin-a", "coin-c"], []);
    await expect(getCompletedSupplySnapshot(db, { expectedCoverage: changedCoverage })).resolves.toMatchObject({
      exactCoverageVerified: false,
    });
  });

  it("keeps a truthful partial v2 marker identity-verifiable but never exact", async () => {
    const expectedCoverage = buildSupplySnapshotCoverageExpectation(["coin-a", "coin-b"], []);
    const marker = buildSupplySnapshotCompletionMarker({
      snapshotDate: SNAPSHOT_DATE, coverage: expectedCoverage, accountedActiveCount: 1, ownedRowIds: ["coin-a"],
      missingActiveIds: ["coin-b"],
    });
    expect(marker).toMatchObject({
      coverageVersion: 2, expectedActiveCount: 2, accountedActiveCount: 1,
      missingActiveIds: ["coin-b"], ownedRowIds: ["coin-a"],
    });
    const db = markerDb(marker);
    await expect(getCompletedSupplySnapshot(db, { expectedCoverage })).resolves.toMatchObject({
      exactCoverageVerified: false, coverageIdentityVerified: true,
      ownedRowIds: ["coin-a"], missingActiveIds: ["coin-b"],
    });
    const changedCoverage = buildSupplySnapshotCoverageExpectation(["coin-a", "coin-c"], []);
    await expect(getCompletedSupplySnapshot(db, { expectedCoverage: changedCoverage })).resolves.toMatchObject({
      coverageIdentityVerified: false, ownedRowIds: ["coin-a"],
    });
  });

  it.each([
    { ownedRowIds: ["coin-b", "coin-a"], accountedActiveCount: 2 },
    { ownedRowIds: ["coin-a", "coin-a"], accountedActiveCount: 2 },
    { ownedRowIds: ["", "coin-b"], accountedActiveCount: 2 },
    { ownedRowIds: [42, "coin-b"], accountedActiveCount: 2 },
    { ownedRowIds: ["coin-a", "coin-b"], accountedActiveCount: 1 },
    { ownedRowIds: ["coin-a"], accountedActiveCount: -1, missingActiveIds: ["coin-b"] },
    { ownedRowIds: ["coin-a"], accountedActiveCount: 1, missingActiveIds: [] },
    { ownedRowIds: ["coin-a"], accountedActiveCount: 1, missingActiveIds: ["coin-b", "coin-b"] },
    { ownedRowIds: ["coin-a"], accountedActiveCount: 3, missingActiveIds: [] },
  ])("rejects malformed v2 ownership $ownedRowIds / $accountedActiveCount", async (proof) => {
    const expectedCoverage = buildSupplySnapshotCoverageExpectation(["coin-a", "coin-b"], []);
    const db = markerDb({ snapshotDate: SNAPSHOT_DATE, coverageVersion: 2, ...expectedCoverage, ...proof });
    await expect(getCompletedSupplySnapshot(db, { expectedCoverage })).resolves.toMatchObject({
      exactCoverageVerified: false,
      ownedRowIds: null,
    });
  });
});
