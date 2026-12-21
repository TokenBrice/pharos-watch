import { writeDewsPublishedGeneration } from "../dews-publication-pointer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANARY_INCIDENT_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { ACTIVE_IDS } from "@shared/lib/stablecoins/registry";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  makeWorkerReportCardsV9Response,
  makeWorkerV9Card,
} from "../../test-helpers/report-cards-v9";
import * as activeSafetyScoreSource from "../safety-score-active-source";
import {
  loadCanaryStatus,
  normalizeWorkerCanaryMode,
  runAndPersistCanaryChecks,
  runCanaryChecks,
} from "../canary-checks";
import { buildDewsStablecoinIdsDigest } from "../dews-publication-pointer";
import { checkTapeClassLiveness } from "../canary-checks-tape";
import { PRICING_CANARY_CHECKS } from "../canary-checks-pricing";
import { DEPEG_NO_PARITY_QUOTE_REVIEWS } from "../canary-checks-depeg";
import { tapeProjectorCursorKey } from "../tape-event-store";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import {
  buildSupplySnapshotCompletionMarker,
  buildSupplySnapshotCoverageExpectation,
} from "../supply-snapshot-completion";
import { aggregateFlowCacheKey } from "../mint-burn-flow-cache-keys";
import {
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY,
  BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION,
} from "../blacklist-cache-keys";

const fixtures = createLatestSchemaFixtureTracker();

const NOW = 1_775_900_000;

function seedCurrentDexGeneration(sqlite: ReturnType<typeof fixtures.open>["sqlite"]) {
  sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
    (generation_id, started_at, state, expected_row_count, current_row_count, metadata_json, created_at, published_at)
    VALUES ('current', ?, 'published', 2, 2, '{"activeStablecoinCount":1}', ?, ?)`).run(NOW, NOW, NOW);
}

function seedCurrentDexRows(sqlite: ReturnType<typeof fixtures.open>["sqlite"], secondId = "__global__") {
  const insert = sqlite.prepare(`INSERT INTO dex_liquidity
    (stablecoin_id, symbol, updated_at, publication_generation_id, publication_state)
    VALUES (?, 'TEST', ?, ?, ?)`);
  insert.run("asset", NOW, "current", "published");
  insert.run(secondId, NOW, "current", "published");
  return insert;
}

function insertCanaryRows(sqlite: ReturnType<typeof fixtures.open>["sqlite"]) {
  const stmt = sqlite.prepare(`INSERT INTO worker_canary_runs
    (id, check_id, idempotency_key, status, severity, observed_at, duration_ms, metadata_json, error, mode)
    VALUES (?, ?, ?, 'ok', 'info', ?, 1, '{"executionStatus":"completed"}', NULL, 'status')`);
  return (ids: string[], observedAt = NOW) => { for (const id of ids) stmt.run(id, id, id, observedAt); };
}

const cacheRow = (key: string, value: unknown, at = NOW - 60) => ({
  key, value: typeof value === "string" ? value : JSON.stringify(value), updatedAt: at, updated_at: at,
});

const findCheck = (summary: Awaited<ReturnType<typeof runCanaryChecks>>, checkId: string) =>
  summary.results.find((result) => result.checkId === checkId);

function useCanaryClock() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW * 1000));
}
const TAPE_CLASSES = [
  "psi.band_changed", "dews.escalated", "dews.deescalated", "score.upgraded",
  "score.downgraded", "yield.warning_emitted", "yield.pys_dropped",
];
const TAPE_YIELD_INSERT = "INSERT INTO yield_history (stablecoin_id,source_key,recorded_at,is_best,apy,data_source) VALUES ('a','a',?,1,1,'a')";
const TAPE_SCORE_V2_INSERT = `INSERT INTO safety_score_history_v2
  (history_id, stablecoin_id, recorded_at, model, methodology_version,
   evaluation_build_digest, base_input_generation_id, model_publication_generation_id,
   transition_kind, grade, prev_grade, created_at, legacy_recorded_at)
  VALUES (?, 'a', ?, 'v8', 'v8', '${"d".repeat(64)}',
    'report-cards-input:v1:${"a".repeat(64)}', 'g', ?, 'A', ?, ?, ?)`;
const TAPE_D1 = [
  { match: "canary:tape-oldest-unprojected", rows: [],
    first: Object.fromEntries(TAPE_CLASSES.map((name) => [name, NOW - 60])) },
  { match: "FROM cache WHERE key IN", rows: TAPE_CLASSES.map((eventClass) => ({
    key: tapeProjectorCursorKey(eventClass), value: String(NOW - 120), updated_at: NOW - 120,
  })) },
  { match: "canary:tape-class-liveness", rows: [], first: {
    psi_at: NOW - 60, dews_at: NOW - 60, score_legacy_at: NOW - 60,
    score_v2_at: NOW - 60, yield_history_at: NOW - 60, yield_decisions_at: NOW - 60,
  } },
];
const EXPECTED_CANARY_CHECK_IDS = [
  "dex-liquidity-current-publication",
  "dex-liquidity-global-row",
  "blacklist-null-identity",
  "stablecoins-cache-active-count",
  "supply-history-daily-coverage",
  "psi-latest-sample",
  "dews-latest-signal",
  "safety-score-v9-publication",
  "yield-gbp-benchmark-current",
  "yield-usd-benchmark-current",
  "depeg-detection-census",
  "depeg-pending-confirmation-stall",
  "depeg-open-coverage",
  "depeg-dex-suppression-divergence",
  "ddr-eligible-unsealed",
  "mint-burn-publication-coverage",
  "blacklist-roster-coverage",
  "tape-class-liveness",
  "public-dataset-snapshot-completeness",
  "stablecoins-active-price-coverage",
  "depeg-observation-coverage",
];

const HEALTHY_CENSUS = {
  scope: "psi-non-nav-before-supply-floor",
  evaluatedAt: NOW - 120,
  eligibleCount: 100,
  observedCount: 98,
  unavailableCount: 2,
  belowFloorCount: 0,
  reasonCounts: { "asset-absent": 2 },
};

function depegCensusRuns() {
  return [
    {
      started_at: NOW - 60,
      census_json: JSON.stringify(HEALTHY_CENSUS),
      pipeline_succeeded: 1,
      unavailable_reason: null,
    },
    {
      started_at: NOW - 960,
      census_json: JSON.stringify({ ...HEALTHY_CENSUS, observedCount: 100, unavailableCount: 0, reasonCounts: {} }),
      pipeline_succeeded: 1,
      unavailable_reason: null,
    },
  ];
}

function stablecoinsRunRows(options: {
  pricedActiveCount?: number;
  missingPriceCount?: number;
  unavailableCount?: number;
  unavailableAssets?: { id: string; reason: string; reviewedNominalReference: boolean }[];
  reasonCounts?: Record<string, number>;
  includeCoverage?: boolean;
  includeCensus?: boolean;
  startedAt?: number;
} = {}) {
  const expectedActiveCount = ACTIVE_IDS.size;
  const pricedActiveCount = options.pricedActiveCount ?? expectedActiveCount;
  const missingPriceCount = options.missingPriceCount ?? 0;
  const unavailableCount = options.unavailableCount ?? 0;
  return [
    {
      started_at: options.startedAt ?? NOW - 60,
      status: "ok",
      metadata: JSON.stringify({
        cacheWriteMode: "published",
        ...(options.includeCoverage === false ? {} : {
          activePriceCoverage: {
            complete: missingPriceCount === 0,
            expectedActiveCount,
            pricedActiveCount,
            missingPriceCount,
            nominalReferenceCount: 0,
          },
        }),
        ...(options.includeCensus === false ? {} : {
          quality: {
            depegObservation: {
              scope: "psi-non-nav-before-supply-floor",
              evaluatedAt: NOW - 120,
              eligibleCount: expectedActiveCount,
              observedCount: expectedActiveCount - unavailableCount,
              unavailableCount,
              unavailableAssets: options.unavailableAssets,
              unavailableIdsTruncated: false,
              belowFloorCount: 0,
              reasonCounts: options.reasonCounts ?? {},
            },
          },
        }),
      }),
    },
  ];
}

function depegCanaryFixtures() {
  return [
    { match: "pharos:depeg-census-runs", rows: depegCensusRuns() },
    {
      match: "pharos:depeg-pending-confirmation-canary",
      first: { severe_recent: 0, stalled_count: 0, pending_count: 0, oldest_first_seen: null },
      rows: [],
    },
    { match: "pharos:depeg-pending-aged-candidates", rows: [] },
    { match: "pharos:ddr-eligible-unsealed-canary", rows: [] },
    { match: "pharos:depeg-open-coverage-canary", rows: [] },
    { match: "pharos:depeg-dex-suppression-canary", rows: [] },
  ];
}

function activeV9(options: { held?: boolean; updatedAt?: number } = {}) {
  const updatedAt = options.updatedAt ?? NOW - 60;
  const snapshot = makeWorkerReportCardsV9Response({
    asOfSec: updatedAt - 60,
    updatedAt,
    cards: [...ACTIVE_IDS]
      .sort()
      .map((id) => makeWorkerV9Card({ id, score: 92, grade: "A" })),
  });
  if (options.held) {
    snapshot.publicationHealth = {
      ...snapshot.publicationHealth,
      status: "held",
      heldSinceSec: updatedAt,
      attemptedAtSec: updatedAt + 60,
      reasons: [{ code: "assessment-failed", detail: "test hold" }],
    };
    return {
      kind: "held" as const,
      reason: "v9-publication-held" as const,
      detail: "Canonical Safety Score V9 ratings are held at the last verified snapshot",
      snapshot,
    };
  }
  return {
    kind: "v9" as const,
    snapshot,
  };
}

function runNow(db: D1Database = healthyD1()) {
  return runCanaryChecks(db, { observedAt: NOW, mode: "status" });
}

beforeEach(() => {
  vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreCohort")
    .mockResolvedValue(activeV9());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fixtures.closeAll();
});

function stablecoinsPayload(activeCount = ACTIVE_IDS.size) {
  const assets = [...ACTIVE_IDS].slice(0, activeCount).map((id) => ({
    id,
    symbol: id.slice(0, 5).toUpperCase(),
    name: id,
    price: 1,
    circulating: { peggedUSD: 1_000_000 },
  }));
  return JSON.stringify({ peggedAssets: assets });
}

function supplyCompletionRow(nowSec = NOW) {
  const ids = [...ACTIVE_IDS];
  const snapshotDate = startOfUtcDaySec(new Date(nowSec * 1000));
  return cacheRow("snapshot-supply:last-write", {
    ...buildSupplySnapshotCompletionMarker({
      snapshotDate, coverage: buildSupplySnapshotCoverageExpectation(ids, []),
      accountedActiveCount: ids.length, ownedRowIds: ids, missingActiveIds: [], unavailableActiveIds: [],
    }),
    writtenRows: ids.length,
  }, nowSec - 60);
}

function gbpCanaryCacheRows(options: {
  freshRuns?: number; fallback?: boolean; usdRecordDateMissing?: boolean;
  recordDate?: string; fetchedAt?: number; streakValue?: string;
} = {}) {
  const recordDate = options.recordDate ?? new Date((NOW - 24 * 3600) * 1000).toISOString().slice(0, 10);
  const benchmark = (key: "USD" | "GBP", source: string) => ({
    key, rate: 4.1, recordDate, fetchedAt: options.fetchedAt ?? NOW - 60, source,
    isFallback: false, fallbackMode: null,
    lastMarketRate: 4.1, lastMarketRecordDate: recordDate, lastMarketFetchedAt: NOW - 60, lastMarketSource: source,
  });
  const streak = options.streakValue ?? JSON.stringify({ generationId: "benchmark-generation", consecutiveFreshRuns: options.freshRuns ?? 2 });
  return [
    cacheRow("risk_free_rates", {
      version: 1, generationId: "benchmark-generation",
      benchmarks: {
        USD: { ...benchmark("USD", "fred-dgs3mo"), ...(options.usdRecordDateMissing ? { recordDate: null } : {}) },
        GBP: {
          ...benchmark("GBP", "fred-sonia-compounded-index"),
          isFallback: options.fallback ?? false,
          fallbackMode: options.fallback ? "gbp-sonia-compounded-index-failed-retained" : null,
        },
      },
    }),
    cacheRow("fetch-tbill-rate:gbp-retained-fallback-streak", streak),
    cacheRow("fetch-tbill-rate:usd-fresh-streak", streak),
  ];
}

function dewsRows(computedAt = NOW - 60, outOfRangeCount = 0) {
  return Array.from({ length: 20 }, (_, index) => ({
    stablecoin_id: `stablecoin-${String(index).padStart(2, "0")}`,
    score: index < outOfRangeCount ? 101 : 20 + index,
    band: "CALM", signals_json: "{}", computed_at: computedAt,
  }));
}

function dewsPointerRow(rows: ReturnType<typeof dewsRows>, computedAt = NOW - 60) {
  return cacheRow("dews:published-generation", {
    updatedAt: computedAt, source: "compute-dews", publishStatus: "published", coverageVersion: 2,
    expectedRowCount: rows.length, stablecoinIdsDigest: buildDewsStablecoinIdsDigest(rows.map((row) => row.stablecoin_id)),
  }, computedAt);
}

function mintBurnPublicationCacheRow(overrides: {
  admittedCount?: number; legCount?: number; score?: number | null; watermarkAgeSec?: number;
  admittedPairs?: Array<[string, string]>; coinIds?: string[]; pendingLegs?: Array<{ configKey: string; reason: string }>;
} = {}) {
  const admittedPairs = overrides.admittedPairs ?? [["usdt-tether", "ethereum"], ["usdc-circle", "ethereum"]];
  const admittedCount = overrides.admittedCount ?? admittedPairs.length;
  return cacheRow(aggregateFlowCacheKey(24), {
    publication: {
      evaluatedAt: NOW - 60, requiredBaselineSec: 90 * 86400, freshnessBudgetSec: 8 * 3600, legsScope: "non-admitted",
      legCount: overrides.legCount ?? Math.max(admittedCount, admittedPairs.length), admittedCount,
      pendingAdmissionCount: 0, disabledCount: 0, admittedPairs,
      legs: (overrides.pendingLegs ?? []).map((leg) => ({ configKey: leg.configKey, status: "pending-admission", reason: leg.reason })),
    },
    gauge: { score: overrides.score === undefined ? 42 : overrides.score },
    coins: (overrides.coinIds ?? [...new Set(admittedPairs.map(([id]) => id))]).map((stablecoinId) => ({ stablecoinId })),
    window: {
      start: NOW - 24 * 3600, end: NOW - 3600, semantics: "closed-utc-hours",
      watermark: {
        timestamp: NOW - (overrides.watermarkAgeSec ?? 3600),
        ageSec: overrides.watermarkAgeSec ?? 3600, maxAgeSec: 8 * 3600, unavailableReason: null,
      },
    },
  });
}

function blacklistRosterCacheRow(overrides: {
  totalEvents?: number; balanceRows?: number; supportedConfigs?: number; behindConfigs?: unknown[];
} = {}) {
  return cacheRow(BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, {
    version: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION, materializedAt: NOW - 60, freshnessTs: NOW - 60,
    payload: {
      totalEvents: overrides.totalEvents ?? 12_345,
      freezeLedgerMeta: { totalRows: overrides.balanceRows ?? 42 },
      coverage: { counts: { supportedConfigs: overrides.supportedConfigs ?? 51 } },
      refresh: { observedAt: NOW - 60, behindConfigs: overrides.behindConfigs ?? [] },
    },
  });
}

function canaryPublicationCacheRows() {
  return [mintBurnPublicationCacheRow(), blacklistRosterCacheRow()];
}

function healthyD1(
  dex: {
    fixture?: "noisy" | "missing-tables";
    rowCount?: number;
    latestPublishedRows?: number;
    latestGenerationPublishedRows?: number;
    unpublishedRows?: number;
    generationCount?: number;
    globalRows?: number;
    stablecoinsActiveCount?: number;
    blacklistEventNullIdentityRows?: number;
    blacklistBalanceNullIdentityRows?: number;
    gbpFreshRuns?: number;
    gbpFallback?: boolean;
    usdRecordDateMissing?: boolean;
    psiInputSnapshot?: string;
    publicDataset?: {
      snapshot?: { snapshot_date: string; byte_size: number | null; created_at: number } | null;
      evidence?: Partial<{
        started_at: number;
        stablecoin_count: number | null;
        dews_count: number | null;
        liquidity_count: number | null;
        dews_computed_at: number | null;
        compressed_size: number | null;
        dex_published_row_count: number | null;
        sealed_dex_row_count: number | null;
      }> | null;
    };
  } = {},
) {
  const noisy = dex.fixture === "noisy";
  const missingTables = dex.fixture === "missing-tables";
  const missingTable = (match: string, table: string) => ({
    match, rows: [], throwError: new Error(`D1_ERROR: no such table: ${table}`),
  });
  const rowCount = dex.rowCount ?? 408;
  const latestPublishedRows = dex.latestPublishedRows ?? rowCount;
  const latestGenerationPublishedRows = dex.latestGenerationPublishedRows ?? latestPublishedRows;
  const unpublishedRows = dex.unpublishedRows ?? 0;
  const generationCount = dex.generationCount ?? 1;
  const globalRows = dex.globalRows ?? 1;
  const generationMetadata = JSON.stringify({ activeStablecoinCount: noisy ? 408 : latestPublishedRows - 1 });
  const publishedDewsRows = dewsRows(NOW - 60, noisy ? 2 : 0);
  return mockD1([
    missingTables ? missingTable("canary-dex-current-summary", "dex_liquidity_publication_generations") : {
      match: "canary-dex-current-summary",
      first: {
        unpublished_rows: unpublishedRows,
        generation_count: generationCount,
        latest_updated_at: NOW - 30,
      },
      rows: [],
    },
    missingTables ? missingTable("canary-dex-latest-published-generation", "dex_liquidity_publication_generations") : {
      match: "canary-dex-latest-published-generation",
      first: {
        generation_id: "dex-gen-1",
        current_row_count: latestPublishedRows,
        expected_row_count: latestPublishedRows,
        metadata_json: generationMetadata,
        published_at: NOW - 30,
      },
      rows: [],
    },
    ...(!missingTables ? [{
      match: "canary-dex-latest-generation-summary",
      ...(noisy ? {} : { matchBinds: ["dex-gen-1"] }),
      first: {
        live_generation_rows: latestGenerationPublishedRows,
        global_rows: globalRows,
      },
      rows: [],
    }] : []),
    ...(!dex.fixture ? [{
      match: "blacklist-null-identity-canary",
      first: {
        event_rows: dex.blacklistEventNullIdentityRows ?? 0,
        balance_rows: dex.blacklistBalanceNullIdentityRows ?? 0,
      },
      rows: [],
    }] : []),
    {
      match: "FROM cache WHERE key = ?",
      rows: [
        {
          key: "stablecoins",
          value: stablecoinsPayload(dex.stablecoinsActiveCount),
          updatedAt: NOW - 60,
          updated_at: NOW - 60,
        },
        ...(!missingTables ? [dewsPointerRow(publishedDewsRows)] : []),
        ...gbpCanaryCacheRows({
          freshRuns: dex.gbpFreshRuns,
          fallback: dex.gbpFallback,
          usdRecordDateMissing: dex.usdRecordDateMissing,
        }),
        supplyCompletionRow(),
        ...canaryPublicationCacheRows(),
      ],
    },
    {
      match: "FROM json_each(?2) expected",
      first: { count: [...ACTIVE_IDS].length, missingOwnedRows: 0 },
      rows: [],
    },
    ...(!missingTables ? TAPE_D1 : []),
    {
      match: "pharos:canary:public-dataset-snapshot",
      first: dex.publicDataset?.snapshot === undefined
        ? { snapshot_date: "2026-03-05", byte_size: 4_096, created_at: NOW - 3_600 }
        : dex.publicDataset.snapshot,
      rows: [],
    },
    {
      match: "pharos:canary:public-dataset-publication",
      first: dex.publicDataset?.evidence === null
        ? null
        : {
            started_at: NOW - 3_600,
            stablecoin_count: 200,
            dews_count: 20,
            liquidity_count: 408,
            dews_computed_at: NOW - 4_000,
            compressed_size: 4_096,
            dex_published_row_count: 408,
            ...(!dex.fixture ? { sealed_dex_row_count: 408 } : {}),
            ...dex.publicDataset?.evidence,
          },
      rows: [],
    },
    missingTables ? missingTable("FROM stability_index_samples", "stability_index_samples") : {
      match: "FROM stability_index_samples",
      first: {
        stored_at: NOW - (noisy ? 20_000 : 60),
        score: 82,
        band: "STABLE",
        methodology_version: "v1",
        ...(!noisy ? { input_snapshot: dex.psiInputSnapshot ?? JSON.stringify({
          universeCoverage: {
            expected: 200,
            present: 200,
            admittedSupply: 200,
            missingFromCacheIds: [],
            supplyUnavailableIds: [],
            trendUnavailableIds: [],
          },
        }) } : {}),
      },
      rows: [],
    },
    ...(missingTables ? [
      missingTable("FROM stress_signals_latest", "stress_signals_latest"),
      missingTable("FROM stress_signals", "stress_signals"),
    ] : [{
      match: "pharos:stress-signals:published-exact",
      matchBinds: [NOW - 60],
      rows: publishedDewsRows,
    },
    {
      match: "canary-stablecoins-pricing-runs",
      matchBinds: [2],
      rows: stablecoinsRunRows(),
    }]),
    ...(!dex.fixture ? [{ match: "INSERT INTO worker_canary_runs", rows: [] }] : []),
    ...depegCanaryFixtures().map((fixture) => missingTables
      ? { ...fixture, ...missingTable(fixture.match, "depeg canary source") }
      : fixture),
    {
      match: "INSERT INTO cache",
      rows: [],
    },
  ]);
}

describe("worker data invariant canaries", () => {
  it("normalizes canary rollout modes", () => {
    expect(normalizeWorkerCanaryMode(undefined)).toBe("off");
    expect(normalizeWorkerCanaryMode("status")).toBe("status");
    expect(normalizeWorkerCanaryMode("ALERT")).toBe("alert");
    expect(normalizeWorkerCanaryMode("nope")).toBe("off");
  });

  it("returns ok for healthy structural data", async () => {
    useCanaryClock();
    const summary = await runNow();
    expect(summary).toMatchObject({
      mode: "status", totalChecks: 21, okCount: 21, degradedCount: 0, errorCount: 0, skippedCount: 0,
      worstStatus: "ok", worstSeverity: "info",
    });
    expect(findCheck(summary, "tape-class-liveness")).toMatchObject({
      status: "ok", metadata: { classes: TAPE_CLASSES.map((eventClass) => ({ eventClass, lagSec: 60, waitingSec: 60 })) },
    });
    expect(findCheck(summary, "safety-score-v9-publication")?.metadata).toMatchObject({ safetyScoreIdentity: { model: "v9" } });
  });

  it.each([[14_399, "ok"], [14_400, "ok"], [14_401, "degraded"]])(
    "preserves the four-hour PSI and DEWS incident tolerance at %i seconds",
    async (age, status) => {
      const summary = await runCanaryChecks(healthyD1(), { observedAt: NOW - 60 + Number(age), mode: "status" });
      for (const checkId of ["psi-latest-sample", "dews-latest-signal"]) {
        expect(findCheck(summary, checkId)).toMatchObject({ status, metadata: { maxAgeSec: 14_400, ageSec: age } });
      }
    },
  );

  it("accepts a publication read after the serial run assessment clock", async () => {
    useCanaryClock();
    const summary = await runCanaryChecks(healthyD1(), { observedAt: NOW - 120, mode: "status" });
    expect(findCheck(summary, "psi-latest-sample")).toMatchObject({ status: "ok", metadata: { storedAt: NOW - 60, ageSec: 0 } });
  });

  it("rejects a future-dated PSI sample clock instead of publishing a clamped zero age", async () => {
    useCanaryClock();
    const futureStoredAt = NOW + 3_600;
    const { db, sqlite } = fixtures.open();
    sqlite.prepare(`INSERT INTO stability_index_samples
      (stored_at, score, band, components, input_snapshot, methodology_version)
      VALUES (?, 82, 'STABLE', '{"trend":0}', '{}', 'v1')`).run(futureStoredAt);
    await runAndPersistCanaryChecks(db, { observedAt: NOW, mode: "status" });
    const psi = (await loadCanaryStatus(db, NOW, "status")).checks["psi-latest-sample"];
    expect(psi).toMatchObject({
      status: "degraded",
      metadata: { storedAt: futureStoredAt, ageSec: null, timestampReason: "future-timestamp", maxAgeSec: CANARY_INCIDENT_MAX_AGE_SEC.stabilityIndex },
    });
    expect(psi?.error).toBe("latest PSI sample clock rejected: future-timestamp");
  });

  it.each([
    [200, 197, "degraded"],
    [200, 170, "error"],
    [200, 199, "ok"],
  ])("classifies PSI universe coverage %i expected / %i admitted as %s", async (expected, admitted, status) => {
    const summary = await runNow(healthyD1({
      psiInputSnapshot: JSON.stringify({
        universeCoverage: {
          expected, present: admitted, admittedSupply: admitted,
          missingFromCacheIds: Array.from({ length: expected - admitted }, (_, index) => `missing-${index}`),
          supplyUnavailableIds: [], trendUnavailableIds: [],
        },
      }),
    }));
    expect(findCheck(summary, "psi-latest-sample")).toMatchObject({
      status, metadata: { universeCoverage: { status, expected, admittedSupply: admitted } },
    });
  });

  it("degrades when the persisted PSI input snapshot is unreadable", async () => {
    const summary = await runNow(healthyD1({ psiInputSnapshot: "not-json" }));
    expect(findCheck(summary, "psi-latest-sample")).toMatchObject({
      status: "degraded", error: "latest PSI sample input snapshot is unreadable",
      metadata: { universeCoverage: null, universeCoverageReason: "input-snapshot-invalid" },
    });
  });

  it.each([
    ["yield.warning_emitted", 1704, 7204, "ok"],
    ["yield.warning_emitted", 5401, 7200, "degraded"],
    ["dews.escalated", 6000, 12600, "degraded"],
    ["dews.deescalated", 6000, 12600, "degraded"],
    ["yield.warning_emitted", 0, 0, "ok"],
    ["dews.escalated", 0, -420, "ok"],
    ["dews.escalated", 0, -421, "error"],
    ["yield.warning_emitted", null, 7204, "error"],
    ["yield.warning_emitted", -1, 7204, "error"],
    ["yield.warning_emitted", -120, 0, "ok"],
    ["yield.warning_emitted", -500, 0, "ok", 500],
    ["yield.warning_emitted", 200000, -205000, "skipped"],
    ["yield.warning_emitted", 6000, null, "degraded"],
  ] as const)("tape %s: wait %s, gap %s → %s", async (eventClass, wait, gap, status, delay: number = 0) => {
    const now = Date.UTC(2026, 10, 12, 12, 58) / 1000;
    vi.useFakeTimers({ now: now * 1000 });
    const { sqlite, db } = fixtures.open();
    const yieldClass = eventClass.startsWith("yield");
    const oldest = now - (wait ?? 60);
    const sourceMax = yieldClass ? oldest : now - 60;
    const stale = eventClass === "dews.deescalated";
    const insert = sqlite.prepare(yieldClass
      ? TAPE_YIELD_INSERT
      : "INSERT INTO stress_signals VALUES ('a', ?, 1, 'CALM', '{}')");
    for (const at of new Set([sourceMax - (gap ?? 0), oldest, sourceMax])) if (at <= sourceMax) {
      insert.run(at);
      if (!yieldClass) await writeDewsPublishedGeneration(db, at, ["a"]);
    }
    if (stale) sqlite.prepare(TAPE_YIELD_INSERT).run(now - 200000);
    if (gap != null) sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
      .run(tapeProjectorCursorKey(eventClass), String(sourceMax - gap), now);
    const original = db.prepare.bind(db);
    const prepare = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM cache WHERE key IN")) vi.setSystemTime((now + delay) * 1000);
      if (sql.includes("canary:tape-oldest-unprojected")) {
        if (wait === -1) throw new Error("read failed");
        if (wait == null || stale) sqlite.exec("DELETE FROM yield_history");
      }
      return original(sql);
    });
    const result = await checkTapeClassLiveness(db, now, {});
    expect(result.status).toBe(status);
    if (status === "error") {
      expect(result).toMatchObject({ executionStatus: "failed", executionFailureReason: result.error, error: gap != null && gap < 0 ? "cursor-future" : "canary-source-unavailable" });
    } else {
      expect(result.metadata).toMatchObject({ cursorReadAt: now + delay, allowedFutureSkewSec: 360, lagBudgetSec: 5400, classes: expect.arrayContaining([
        expect.objectContaining({ eventClass, lagSec: Math.max(0, gap ?? sourceMax), waitingSec: status === "skipped" ? null : Math.max(0, wait ?? 0),
          oldestUnprojectedAt: gap == null || gap > 0 ? oldest : null,
          reason: status === "skipped" ? "source-stale-or-unavailable" : status === "degraded" ? "cursor-lag" : null }),
      ]) });
    }
    if (stale) expect(result.metadata?.classes).toContainEqual(expect.objectContaining({ eventClass: "yield.warning_emitted", evaluated: false,
        reason: "source-stale-or-unavailable", waitingSec: null }));
    if (status === "degraded") expect(result.error).toContain(`${eventClass} (${wait}s waiting)`);
    if (gap === 0) {
      expect(prepare.mock.calls.filter(([sql]) => sql.includes("canary:tape"))).toHaveLength(1);
    }
  });

  it.each([
    ["v2", 8 * 3600],
    ["legacy-only", 24 * 3600],
    ["mirrored", 8 * 3600],
  ] as const)("ages %s score rows from their queue clock", async (relation, queueOffset) => {
    const { sqlite, db } = fixtures.open();
    const day = Date.UTC(2026, 10, 17) / 1_000;
    const createdAt = day + 8 * 3600;
    const queueAt = day + queueOffset;
    const insertV2 = sqlite.prepare(TAPE_SCORE_V2_INSERT);
    insertV2.run("already-projected", day - 86400, "organic-grade-change", "B+", day - 7200, null);
    if (relation !== "v2") {
      sqlite.prepare("INSERT INTO safety_grade_history VALUES ('a', ?, 'A', NULL, 'B+', NULL, 'v8')").run(day);
    }
    if (relation !== "legacy-only") {
      insertV2.run("new", day, "organic-grade-change", "B+", createdAt, relation === "mirrored" ? day : null);
    }
    for (const id of ["score.upgraded", "score.downgraded"]) {
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run(tapeProjectorCursorKey(id), String(day - 86400), createdAt);
    }
    for (const [observedAt, waitingSec, status] of [
      [createdAt + 540, relation === "legacy-only" ? 0 : 540, "ok"],
      [queueAt + 5400, 5400, "ok"],
      [queueAt + 5401, 5401, "degraded"],
    ] as const) {
      const result = await checkTapeClassLiveness(db, observedAt, {});
      expect(result.status).toBe(status);
      expect(result.metadata?.classes).toEqual(expect.arrayContaining(
        ["score.upgraded", "score.downgraded"].map((eventClass) =>
          expect.objectContaining({ eventClass, sourceMax: day, oldestUnprojectedAt: queueAt, waitingSec }),
        ),
      ));
    }
  });

  it.each([false, true])("tape cohort caught up %s", async (caught) => {
    const { sqlite, db } = fixtures.open();
    const expected = TAPE_CLASSES.map((eventClass, i) => {
      const sourceMax = NOW - [60,60,60,9000,9000,8000,7000][i];
      const cursor = caught ? sourceMax : NOW - 14000 + i * 1000;
      sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
        .run(tapeProjectorCursorKey(eventClass), String(cursor), NOW);
      return { eventClass, sourceMax, lagSec: sourceMax - cursor,
        oldestUnprojectedAt: caught ? null : cursor + 1000, waitingSec: caught ? 0 : NOW - cursor - 1000,
        evaluated: true, reason: caught ? null : "cursor-lag",
      };
    });
    sqlite.exec(`
      INSERT INTO stability_index_samples VALUES
        (${NOW - 13000},1,'x','{}','{}','v'),(${NOW - 60},1,'x','{}','{}','v');
      INSERT INTO stress_signals VALUES
        ('a',${NOW - 12000},1,'CALM','{}'),('a',${NOW - 11000},1,'CALM','{}'),('a',${NOW - 60},1,'CALM','{}');
      INSERT INTO yield_source_decisions
        (generation_id,stablecoin_id,selected_source_key,selected_confidence_tier,selected_data_source,
         selected_apy_30d,selected_reason,alternatives_json,created_at)
        VALUES ('g','a','a','a','a',1,'a','[]',${NOW - 7000});
    `);
    for (const at of [NOW - 12000, NOW - 11000, NOW - 60]) await writeDewsPublishedGeneration(db, at, ["a"]);
    // Unpublished rows on either side of the queue must not move either clock.
    sqlite.prepare("INSERT INTO stress_signals VALUES ('a', ?, 1, 'CALM', '{}')").run(NOW - 12500);
    sqlite.prepare("INSERT INTO stress_signals VALUES ('a', ?, 1, 'CALM', '{}')").run(NOW);
    sqlite.prepare(TAPE_YIELD_INSERT).run(NOW - 8000);
    const insertV2 = sqlite.prepare(TAPE_SCORE_V2_INSERT);
    insertV2.run("up", NOW - 10000, "organic-grade-change", "B+", NOW - 10000, null);
    insertV2.run("down", NOW - 9000, "organic-grade-change", "B+", NOW - 9000, null);
    insertV2.run("boundary", NOW, "methodology-boundary-baseline", null, NOW, null);
    const tape = async (at = NOW) => (await runCanaryChecks(db, { observedAt: at, mode: "status" }))
      .results.find((r) => r.checkId === "tape-class-liveness");
    const result = await tape();
    expect(result).toMatchObject({ status: caught ? "ok" : "degraded",
      metadata: { evaluatedCount: 7, classes: expected } });
    if (!caught) {
      for (const r of expected) expect(result?.error).toContain(`${r.eventClass} (${r.waitingSec}s waiting)`);
      expect(await tape(NOW + 200000)).toMatchObject({
        status: "skipped", error: "tape-source-stale", metadata: { evaluatedCount: 0 },
      });
    }
  });

  it.each([
    ["empty sealed stablecoins section", { stablecoin_count: 0 }, { status: "error", error: "sealed public snapshot has an empty stablecoins section", metadata: { snapshotDate: "2026-03-05", stablecoinCount: 0 } }],
    ["sealed liquidity smaller than published generation", { liquidity_count: 3 }, { status: "degraded", error: "sealed liquidity section has 3 rows for a 408-row published generation" }],
    ["sealed liquidity compared against its own sealed generation", { liquidity_count: 408, dex_published_row_count: 500, sealed_dex_row_count: 408 }, { status: "ok", metadata: { liquidityCount: 408, sealedDexPublicationRowCount: 408 } }],
    ["legacy sealed row falling back to live DEX generation", { liquidity_count: 408, dex_published_row_count: 500, sealed_dex_row_count: null }, { status: "degraded", error: "sealed liquidity section has 408 rows for a 500-row published generation" }],
    ["sealed DEWS generation exceeding consumer budget", { dews_computed_at: NOW - 10_000 }, { status: "degraded", error: "sealed DEWS generation exceeded its 3600s consumer budget (6400s)" }],
    ["legacy sealed row without publication metadata", null, { status: "skipped", error: "public-snapshot-publication-metadata-unavailable" }],
  ] as const)("public-dataset completeness: %s", async (_label, evidence, expected) => {
    const summary = await runNow(healthyD1({ publicDataset: { evidence } }));
    expect(findCheck(summary, "public-dataset-snapshot-completeness")).toMatchObject(expected);
  });

  it("reads the newest sealed snapshot's persisted publication counts against SQLite", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare(`INSERT INTO public_snapshots
      (snapshot_date, payload_gz, methodology_versions, content_hash, byte_size, created_at)
      VALUES (?, ?, '{}', 'hash', 4096, ?)`).run("2026-03-05", new Uint8Array([1, 2]), NOW - 3_600);
    sqlite.prepare(`INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata)
      VALUES ('snapshot-public-dataset', ?, 1000, 'ok', 1, ?)`).run(NOW - 3_600, JSON.stringify({
      snapshotDate: "2026-03-05", stablecoinCount: 200, dewsCount: 20, liquidityCount: 408,
      dewsComputedAt: NOW - 4_000, compressedSize: 4_096,
    }));
    const summary = await runNow(db);
    expect(findCheck(summary, "public-dataset-snapshot-completeness")).toMatchObject({
      status: "ok",
      metadata: { snapshotDate: "2026-03-05", stablecoinCount: 200, dewsCount: 20, liquidityCount: 408, publicationStartedAt: NOW - 3_600 },
    });
  });

  it("flags a seeded null-identity blacklist row", async () => {
    useCanaryClock();
    const summary = await runNow(healthyD1({ blacklistEventNullIdentityRows: 1 }));
    expect(findCheck(summary, "blacklist-null-identity")).toMatchObject({
      status: "error", severity: "error",
      error: "blacklist identity invariant failed: 1 blacklist_events and 0 blacklist_current_balances rows have null config_key and contract_address",
      executionStatus: "completed", executionFailureReason: null,
      metadata: { eventRows: 1, balanceRows: 0, totalRows: 1 },
    });
    expect(summary.errorCount).toBe(1);
  });

  it("degrades while the canonical V9 publication is held", async () => {
    useCanaryClock();
    vi.mocked(activeSafetyScoreSource.loadActiveSafetyScoreCohort).mockResolvedValueOnce(activeV9({ held: true }));
    expect(findCheck(await runNow(), "safety-score-v9-publication")).toMatchObject({
      status: "degraded", severity: "warning", error: "Safety Score V9 publication is held",
      metadata: { safetyScoreIdentity: { model: "v9" }, reason: "v9-publication-held" },
    });
  });

  it.each([
    { label: "at exact consumer max age", ageSec: 7_200, held: false, status: "ok", severity: "info" },
    { label: "past consumer max age", ageSec: 7_201, held: false, status: "error", severity: "error" },
    { label: "held past consumer max age", ageSec: 7_201, held: true, status: "error", severity: "error" },
    { label: "future-dated", ageSec: -3_600, held: false, status: "error", severity: "error" },
  ] as const)("classifies canonical V9 publication $label", async ({ ageSec, held, status, severity }) => {
    useCanaryClock();
    const v9 = activeV9({ held, updatedAt: NOW - ageSec });
    const generationId = v9.snapshot.safetyScoreIdentity.publicationGenerationId;
    vi.mocked(activeSafetyScoreSource.loadActiveSafetyScoreCohort).mockResolvedValueOnce(v9);
    const check = findCheck(await runNow(), "safety-score-v9-publication");
    expect(check).toMatchObject({
      status, severity, executionStatus: "completed", executionFailureReason: null,
      metadata: {
        ageSec: ageSec < 0 ? null : ageSec, maxAgeSec: 7_200, acceptedGenerationId: generationId,
        ...(status === "error" ? { reason: ageSec < 0 ? "v9-publication-future-timestamp" : "v9-publication-stale" } : {}),
      },
    });
    if (status === "error") {
      expect(check?.error).toContain(ageSec < 0 ? "v9-publication-future-timestamp" : "v9-publication-stale");
      expect(check?.error).toContain(ageSec < 0 ? "age unavailable" : `age ${ageSec}s > budget 7200s`);
      expect(check?.error).toContain(`generation ${generationId}`);
    }
  });

  it("fails closed when the canonical V9 publication is unavailable", async () => {
    useCanaryClock();
    vi.mocked(activeSafetyScoreSource.loadActiveSafetyScoreCohort).mockResolvedValueOnce({
      kind: "error", reason: "v9-snapshot-unavailable", snapshot: null, detail: "missing",
    });
    expect(findCheck(await runNow(), "safety-score-v9-publication")).toMatchObject({
      status: "error", severity: "error", error: "active Safety Score source v9-snapshot-unavailable",
      executionStatus: "failed", metadata: { reason: "v9-snapshot-unavailable" },
    });
  });

  it("derives DEWS canary health from the exact published generation", async () => {
    useCanaryClock();
    const db = healthyD1();
    expect(findCheck(await runNow(db), "dews-latest-signal")).toMatchObject({
      status: "ok",
      metadata: expect.objectContaining({ sourceTable: "stress_signals", latestComputedAt: NOW - 60, exactCoverageVerified: true }),
    });
    expect(db.getHistory().some((entry) => entry.sql.includes("stress_signals_latest"))).toBe(false);
  });

  it.each([
    ["a routine single omission", 1, "ok", "info"],
    ["an elevated 1% omission", Math.ceil(ACTIVE_IDS.size * 0.01), "degraded", "warning"],
    ["a systemic >10% omission", Math.floor(ACTIVE_IDS.size * 0.1) + 1, "error", "error"],
  ] as const)("bands %s of active stablecoins", async (_label, missing, status, severity) => {
    useCanaryClock();
    const check = findCheck(await runNow(healthyD1({ stablecoinsActiveCount: ACTIVE_IDS.size - missing })), "stablecoins-cache-active-count");
    expect(check).toMatchObject({
      status, severity,
      metadata: expect.objectContaining({ activeCount: ACTIVE_IDS.size - missing, expectedActiveCount: ACTIVE_IDS.size }),
    });
    const missingIds = check?.metadata?.missingActiveIds as string[];
    expect(missingIds).toHaveLength(missing);
    if (status !== "ok") expect(check?.error).toContain(missingIds[0]!);
  });

  it("keeps the GBP benchmark canary degraded until two direct publications", async () => {
    useCanaryClock();
    const oneRun = await runNow(healthyD1({ gbpFreshRuns: 1 }));
    expect(findCheck(oneRun, "yield-gbp-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("1/2 consecutive fresh publications") });
    expect(findCheck(oneRun, "yield-usd-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("USD benchmark has 1/2 consecutive fresh publications") });
    const fallback = await runNow(healthyD1({ gbpFreshRuns: 0, gbpFallback: true }));
    expect(findCheck(fallback, "yield-gbp-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("GBP benchmark is fallback") });
    expect(findCheck(fallback, "yield-usd-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("0/2 consecutive fresh publications") });
  });

  it.each([-1, 0, 1])("uses the shared five-day GBP/USD record budget (offset=%s)", async (offset) => {
    const recordDate = new Date(NOW * 1000).toISOString().slice(0, 10);
    const observedAt = Date.parse(`${recordDate}T00:00:00Z`) / 1000 + 5 * 86_400 + offset;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(observedAt * 1000));
    const db = mockD1([{ match: "FROM cache WHERE key = ?", rows: gbpCanaryCacheRows({ recordDate, fetchedAt: observedAt }) }]);
    const summary = await runCanaryChecks(db, { mode: "status", observedAt });
    for (const currency of ["gbp", "usd"]) {
      expect(findCheck(summary, `yield-${currency}-benchmark-current`)).toMatchObject({
        status: offset <= 0 ? "ok" : "degraded", executionStatus: "completed",
        metadata: { maxRecordAgeSec: 5 * 86_400, maxFetchAgeSec: 48 * 3600 },
      });
    }
  });

  it.each(["{}", "{", '{"consecutiveFreshRuns":-1}', '{"consecutiveFreshRuns":1.5}'])(
    "keeps malformed benchmark publication streak unknown (%s)", async (streakValue) => {
      const summary = await runNow(mockD1([{ match: "FROM cache WHERE key = ?", rows: gbpCanaryCacheRows({ streakValue }) }]));
      for (const currency of ["gbp", "usd"]) {
        expect(findCheck(summary, `yield-${currency}-benchmark-current`)).toMatchObject({
          executionStatus: "failed", executionFailureReason: "benchmark-fresh-streak-unavailable",
          metadata: { consecutiveFreshRuns: null },
        });
      }
    },
  );

  it.each(["registry-generationless", "all-generationless", "legacy-missing-marker", "marker-generationless", "generation-mismatch"] as const)(
    "does not certify unrelated benchmark recovery evidence (%s)", async (kind) => {
      useCanaryClock();
      const { db, sqlite } = fixtures.open();
      const legacyRegistry = ["registry-generationless", "all-generationless", "legacy-missing-marker"].includes(kind);
      for (const row of gbpCanaryCacheRows()) {
        const payload = JSON.parse(row.value);
        if (legacyRegistry && row.key === "risk_free_rates") delete payload.generationId;
        if (row.key !== "risk_free_rates") {
          if (kind === "legacy-missing-marker") continue;
          if (kind === "marker-generationless" || kind === "all-generationless") delete payload.generationId;
          if (kind === "generation-mismatch") payload.generationId = "another-publication";
        }
        sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(row.key, JSON.stringify(payload), row.updatedAt);
      }
      const summary = await runNow(db);
      const reason = legacyRegistry ? "benchmark-registry-generation-legacy"
        : kind === "marker-generationless" ? "benchmark-fresh-streak-generation-unavailable" : "benchmark-fresh-streak-generation-mismatch";
      for (const currency of ["gbp", "usd"]) {
        expect(findCheck(summary, `yield-${currency}-benchmark-current`)).toMatchObject({
          status: legacyRegistry ? "skipped" : "error",
          executionStatus: legacyRegistry ? "completed" : "failed",
          executionFailureReason: legacyRegistry ? null : reason,
          error: reason,
          metadata: legacyRegistry ? { generationId: null, consecutiveFreshRuns: null, reason } : { consecutiveFreshRuns: 2 },
        });
      }
    },
  );

  it("degrades USD when its benchmark record date is missing", async () => {
    useCanaryClock();
    expect(findCheck(await runNow(healthyD1({ usdRecordDateMissing: true })), "yield-usd-benchmark-current")).toMatchObject({
      status: "degraded", error: expect.stringContaining("USD benchmark observation is stale"),
    });
  });

  it.each([
    ["accepts a live table matching the latest published generation",
      { latestPublishedRows: 368, latestGenerationPublishedRows: 368, generationCount: 2 },
      { status: "ok", severity: "info", metadata: expect.objectContaining({ rowCount: 368, latestPublishedRows: 368, latestGenerationPublishedRows: 368 }) }, true],
    ["errors when generation-backed DEX rows are not published",
      { rowCount: 377, latestPublishedRows: 368, latestGenerationPublishedRows: 368, unpublishedRows: 1, generationCount: 2 },
      { status: "error", severity: "error", error: "1 current DEX liquidity rows are not published", executionStatus: "completed" }, false],
    ["errors when latest DEX generation row count drifts from metadata",
      { rowCount: 377, latestPublishedRows: 368, latestGenerationPublishedRows: 367, generationCount: 2 },
      { status: "error", severity: "error", error: "DEX latest-generation rows 367 differ from latest published generation 368", executionStatus: "completed",
        metadata: expect.objectContaining({ rowCount: 368, latestPublishedRows: 368, latestGenerationPublishedRows: 367 }) }, false],
  ] as const)("DEX publication check: %s", async (_label, fixtureOpts, expected, worstOk) => {
    useCanaryClock();
    const db = healthyD1(fixtureOpts);
    const summary = await runNow(db);
    const query = db.getHistory().find(({ sql }) => sql.includes("canary-dex-current-summary"));
    expect(query?.sql).toBeDefined();
    expect(query?.sql).not.toContain("current_row_count");
    expect(findCheck(summary, "dex-liquidity-current-publication")).toMatchObject(expected);
    if (worstOk) expect(summary.worstStatus).toBe("ok");
  });

  it.each([null, "staged", "failed", "published"])(
    "ignores generationless legacy DEX rows with publication state %s", async (publicationState) => {
      const { db, sqlite } = fixtures.open();
      seedCurrentDexGeneration(sqlite);
      const insert = seedCurrentDexRows(sqlite);
      for (const id of ["buck-buck-assets", "euroe-membrane", "usnd-nerite", "usr-resolv"]) insert.run(id, NOW - 60, null, publicationState);
      expect(findCheck(await runNow(db), "dex-liquidity-current-publication")).toMatchObject({
        status: "ok", severity: "info", executionStatus: "completed", executionFailureReason: null,
        metadata: { unpublishedRows: 0, rowCount: 2, latestPublishedRows: 2, latestPublishedExpectedRows: 2, latestGenerationPublishedRows: 2 },
      });
    },
  );

  it.each([null, "staged", "failed"])(
    "still errors on generation-backed DEX rows with publication state %s", async (publicationState) => {
      const { db, sqlite } = fixtures.open();
      seedCurrentDexGeneration(sqlite);
      sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
        (generation_id, started_at, state, expected_row_count, created_at) VALUES ('candidate', ?, 'staged', 1, ?)`).run(NOW, NOW);
      const insert = seedCurrentDexRows(sqlite);
      insert.run("legacy", NOW - 60, null, null);
      insert.run("unpublished", NOW, "candidate", publicationState);
      expect(findCheck(await runNow(db), "dex-liquidity-current-publication")).toMatchObject({
        status: "error", severity: "error", executionStatus: "completed", executionFailureReason: null,
        error: "1 current DEX liquidity rows are not published",
        metadata: { unpublishedRows: 1, rowCount: 2, latestPublishedRows: 2, latestGenerationPublishedRows: null },
      });
    },
  );

  it("checks the actual global identity only inside the published generation", async () => {
    const { db, sqlite } = fixtures.open();
    seedCurrentDexGeneration(sqlite);
    sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
      (generation_id, started_at, state, expected_row_count, written_row_count, created_at)
      VALUES ('candidate', ?, 'staged', 2, 2, ?)`).run(NOW, NOW);
    const insert = seedCurrentDexRows(sqlite, "replacement");
    insert.run("__global__", NOW - 60, "older", "published");
    const check = async () => (await runNow(db)).results.filter(({ checkId }) => checkId.startsWith("dex-liquidity-"));
    expect(await check()).toMatchObject([
      { status: "ok" },
      { status: "degraded", metadata: { generationId: "current", currentRows: 2, globalRows: 0 } },
    ]);
    sqlite.exec("DELETE FROM dex_liquidity WHERE stablecoin_id = '__global__'");
    sqlite.exec("UPDATE dex_liquidity SET stablecoin_id = '__global__' WHERE stablecoin_id = 'replacement'");
    expect(await check()).toMatchObject([{ status: "ok" }, { status: "ok", metadata: { globalRows: 1 } }]);
    sqlite.exec("DELETE FROM dex_liquidity");
    expect((await check())[1]).toMatchObject({ status: "degraded", metadata: { currentRows: 0, globalRows: 0 } });
    sqlite.exec("DELETE FROM dex_liquidity_publication_generations");
    expect((await check())[1]).toMatchObject({ status: "degraded", metadata: { generationId: null } });
  });

  it("degrades noisy invariants without aborting the rest of the run", async () => {
    useCanaryClock();
    const summary = await runCanaryChecks(
      healthyD1({ fixture: "noisy", unpublishedRows: 3, globalRows: 0, stablecoinsActiveCount: 1 }),
      { observedAt: NOW, mode: "shadow" },
    );
    expect(summary.worstStatus).toBe("error");
    expect(summary.errorCount).toBe(4);
    expect(summary.degradedCount).toBe(2);
    expect(summary.results.map((result) => [result.checkId, result.status])).toContainEqual(["dex-liquidity-current-publication", "error"]);
  });

  it("persists idempotently and selects the latest active checks in the requested mode", async () => {
    useCanaryClock();
    const { db, sqlite } = fixtures.open();
    await runAndPersistCanaryChecks(db, { observedAt: NOW, mode: "status" });
    const summary = await runAndPersistCanaryChecks(db, { observedAt: NOW, mode: "status" });
    expect(sqlite.prepare("SELECT check_id, COUNT(*) AS count FROM worker_canary_runs GROUP BY check_id ORDER BY check_id").all())
      .toEqual([...EXPECTED_CANARY_CHECK_IDS].sort().map((check_id) => ({ check_id, count: 1 })));
    await runAndPersistCanaryChecks(db, { observedAt: NOW - 30, mode: "status" });
    await runAndPersistCanaryChecks(db, { observedAt: NOW + 30, mode: "alert" });
    sqlite.exec(`INSERT INTO worker_canary_runs
      (id, check_id, idempotency_key, status, severity, observed_at, duration_ms, metadata_json, error, mode)
      VALUES ('retired', 'report-card-cache-methodology', 'retired', 'error', 'error', ${NOW + 40}, 1, '{}', 'retired', 'status')`);
    const status = await loadCanaryStatus(db, NOW + 60, "status");
    expect(Object.keys(status.checks).sort()).toEqual([...EXPECTED_CANARY_CHECK_IDS].sort());
    expect(status).toMatchObject({
      latestRunAt: NOW, totalChecks: summary.totalChecks, okCount: summary.okCount,
      errorCount: summary.errorCount, degradedCount: summary.degradedCount, staleCount: 0,
    });
    const alert = await loadCanaryStatus(db, NOW + 60, "alert");
    expect(alert.latestRunAt).toBe(NOW + 30);
    expect(Object.keys(alert.checks).sort()).toEqual([...EXPECTED_CANARY_CHECK_IDS].sort());
  });

  it("maps fresh persisted checks to healthy and either warning class to degraded", async () => {
    const { db, sqlite } = fixtures.open();
    insertCanaryRows(sqlite)(EXPECTED_CANARY_CHECK_IDS);
    expect((await loadCanaryStatus(db, NOW + 60, "status")).status).toBe("healthy");
    const update = sqlite.prepare("UPDATE worker_canary_runs SET status = ? WHERE check_id = ?");
    for (const [nextStatus, expected] of [["degraded", "degraded"], ["error", "degraded"], ["ok", "healthy"]] as const) {
      update.run(nextStatus, EXPECTED_CANARY_CHECK_IDS[0]);
      expect((await loadCanaryStatus(db, NOW + 60, "status")).status).toBe(expected);
    }
    sqlite.prepare("UPDATE worker_canary_runs SET metadata_json = '{}'").run();
    expect(await loadCanaryStatus(db, NOW + 60, "status")).toMatchObject({
      status: "degraded", unknownExecutionCount: EXPECTED_CANARY_CHECK_IDS.length,
    });
  });

  it("requires every active ID and fresh usable observations rather than just the returned count", async () => {
    const { db, sqlite } = fixtures.open();
    const seed = insertCanaryRows(sqlite);
    const empty = await loadCanaryStatus(db, NOW, "status");
    expect(empty.status).toBe("unknown");
    expect(empty.missingCheckIds).toEqual(expect.arrayContaining(EXPECTED_CANARY_CHECK_IDS));
    const first = EXPECTED_CANARY_CHECK_IDS[0];
    seed([first]);
    const partial = await loadCanaryStatus(db, NOW, "status");
    expect(partial).toMatchObject({ status: "degraded", totalChecks: 1, presentCheckIds: [first] });
    expect(partial.missingCheckIds).toEqual(EXPECTED_CANARY_CHECK_IDS.slice(1));
    seed(EXPECTED_CANARY_CHECK_IDS.slice(1));
    expect((await loadCanaryStatus(db, NOW + 7_200, "status")).status).toBe("healthy");
    sqlite.prepare("UPDATE worker_canary_runs SET observed_at = ? WHERE check_id = ?").run(NOW - 1, first);
    expect(await loadCanaryStatus(db, NOW + 7_200, "status")).toMatchObject({ status: "stale", staleCount: 1 });
    sqlite.prepare("UPDATE worker_canary_runs SET observed_at = ?, status = 'skipped' WHERE check_id = ?").run(NOW, first);
    expect((await loadCanaryStatus(db, NOW, "status")).status).toBe("degraded");
    sqlite.prepare("UPDATE worker_canary_runs SET check_id = 'retired' WHERE check_id = ?").run(first);
    expect(await loadCanaryStatus(db, NOW, "status")).toMatchObject({ status: "degraded", missingCheckIds: [first] });
  });

  it("resolves the latest row per active check with a bounded index seek", async () => {
    const db = mockD1([{ match: "WITH active(check_id)", rows: [] }]);
    await loadCanaryStatus(db, NOW, "status");
    const query = db.getHistory()[0];
    expect(query.sql).not.toContain("GROUP BY");
    expect(query.sql).toContain("CROSS JOIN worker_canary_runs r");
    expect(query.binds.slice(0, EXPECTED_CANARY_CHECK_IDS.length)).toEqual(EXPECTED_CANARY_CHECK_IDS);
    expect(query.binds).toHaveLength(EXPECTED_CANARY_CHECK_IDS.length + 2);
  });

  it("rejects materially future observation clocks without discarding hard findings", async () => {
    useCanaryClock();
    const { db } = fixtures.open();
    await runAndPersistCanaryChecks(db, { observedAt: NOW + 86_400, mode: "status" });
    expect(await loadCanaryStatus(db, NOW, "status")).toMatchObject({ status: "stale", staleCount: EXPECTED_CANARY_CHECK_IDS.length });
  });

  it("does not turn absent required aggregates into measured zero findings", async () => {
    const summary = await runNow(mockD1([]));
    for (const checkId of ["blacklist-null-identity", "dex-liquidity-current-publication"]) {
      expect(findCheck(summary, checkId)).toMatchObject({ status: "error", executionStatus: "failed" });
    }
  });

  it.each(["off", "shadow"] as const)(
    "returns the empty compatibility shape without querying retained rows in %s mode",
    async (mode) => {
      const db = mockD1([]);
      expect(await loadCanaryStatus(db, NOW + 60, mode)).toMatchObject({
        checkedAt: NOW + 60, status: "unknown", latestRunAt: null, maxAgeSec: 7_200,
        totalChecks: 0, okCount: 0, degradedCount: 0, errorCount: 0, skippedCount: 0, staleCount: 0, checks: {},
      });
      expect(db.getHistory()).toHaveLength(0);
    },
  );

  it("reports missing mandatory tables as canary errors without aborting sibling checks", async () => {
    useCanaryClock();
    const summary = await runNow(healthyD1({ fixture: "missing-tables" }));
    expect(summary).toMatchObject({ errorCount: 12, skippedCount: 0, degradedCount: 1, okCount: 8, worstStatus: "error" });
  });
});

describe("pricing canaries", () => {
  const skippedRun = (offsetSec: number) => ({
    started_at: NOW - offsetSec, status: "skipped_locked", metadata: JSON.stringify({ reason: "lease-locked" }),
  });

  function pricingDb(rows: Record<string, unknown>[], publishedRows?: Record<string, unknown>[]) {
    return mockD1([
      { match: "canary-stablecoins-pricing-runs", matchBinds: [2], rows },
      ...(publishedRows ? [{ match: "canary-stablecoins-published-runs", rows: publishedRows }] : []),
    ]);
  }

  async function runPricingCheck(checkId: string, rows: Record<string, unknown>[], publishedRows?: Record<string, unknown>[]) {
    return findCheck(await runCanaryChecks(pricingDb(rows, publishedRows), { observedAt: NOW, mode: "status" }), checkId);
  }

  it("registers and runs the pricing roster's own definitions", async () => {
    expect(PRICING_CANARY_CHECKS.length).toBeGreaterThan(0);
    for (const check of PRICING_CANARY_CHECKS) {
      expect(await runPricingCheck(check.checkId, stablecoinsRunRows())).toMatchObject({ status: "ok" });
    }
  });

  it("grades the published priced cohort against the shared breadth share", async () => {
    expect(await runPricingCheck("stablecoins-active-price-coverage", stablecoinsRunRows())).toMatchObject({
      status: "ok", severity: "info", metadata: { pricedActiveCount: ACTIVE_IDS.size, expectedActiveCount: ACTIVE_IDS.size },
    });
    const breadth = Math.ceil(ACTIVE_IDS.size * 0.05);
    const degraded = await runPricingCheck("stablecoins-active-price-coverage", stablecoinsRunRows({
      pricedActiveCount: ACTIVE_IDS.size - breadth, missingPriceCount: breadth,
    }));
    expect(degraded).toMatchObject({ status: "degraded", severity: "warning" });
    expect(degraded?.error).toContain(`${breadth}/${ACTIVE_IDS.size} active assets are unpriced`);
    expect(await runPricingCheck("stablecoins-active-price-coverage", stablecoinsRunRows({
      pricedActiveCount: 0, missingPriceCount: ACTIVE_IDS.size,
    }))).toMatchObject({ status: "error", severity: "error" });
  });

  it("fails closed when the run does not report priced coverage", async () => {
    expect(await runPricingCheck("stablecoins-active-price-coverage", stablecoinsRunRows({ includeCoverage: false }))).toMatchObject({
      status: "error", executionStatus: "failed", executionFailureReason: "active-price-coverage-unreported",
    });
  });

  it("withholds pricing coverage from a future run", async () => {
    expect(await runPricingCheck("stablecoins-active-price-coverage", stablecoinsRunRows({ startedAt: NOW + 86400 }))).toMatchObject({
      executionFailureReason: "sync-stablecoins-run-future-timestamp", metadata: { runAgeSec: null },
    });
  });

  it("does not treat an aged producer row as current priced coverage", async () => {
    expect(await runPricingCheck("stablecoins-active-price-coverage", stablecoinsRunRows({ startedAt: NOW - 3_600 }))).toMatchObject({
      status: "error", executionStatus: "failed", executionFailureReason: "sync-stablecoins-run-stale",
      metadata: { runAgeSec: 3_600, maxAgeSec: 1_800 },
    });
  });

  it("degrades when the depeg observation cohort shrinks against the previous generation", async () => {
    expect(await runPricingCheck("depeg-observation-coverage", stablecoinsRunRows())).toMatchObject({
      status: "ok", metadata: { observedCount: ACTIVE_IDS.size, unavailableCount: 0 },
    });
    const escalated = await runPricingCheck("depeg-observation-coverage", [
      ...stablecoinsRunRows({ unavailableCount: 5, reasonCounts: { "primary-unusable": 2, "non-authoritative-reference": 3 } }),
      ...stablecoinsRunRows({ unavailableCount: 2, reasonCounts: { "primary-unusable": 2 }, startedAt: NOW - 960 }),
    ]);
    expect(escalated).toMatchObject({ status: "degraded", severity: "warning" });
    expect(escalated?.error).toContain("unavailable 2 -> 5");
    expect(escalated?.error).toContain("non-authoritative-reference+3");
    expect(escalated?.metadata).toMatchObject({
      baselineAvailable: true, unavailableDelta: 3, reasonDelta: { "non-authoritative-reference": 3 },
    });
  });

  it("keeps a stable depeg census ok without inventing a baseline", async () => {
    expect(await runPricingCheck("depeg-observation-coverage", stablecoinsRunRows({ unavailableCount: 2 }))).toMatchObject({
      status: "ok", metadata: { baselineAvailable: false, unavailableCount: 2 },
    });
  });

  it.each([true, false])("rejects inconsistent pricing census totals (current=%s)", async (current) => {
    const { reviewedAt: now } = DEPEG_NO_PARITY_QUOTE_REVIEWS.find(({ stablecoinId }) => stablecoinId === "susd-solayer")!;
    const row = (offset: number, valid: boolean) => ({ started_at: now - offset, status: "ok", metadata: JSON.stringify({
      cacheWriteMode: "published", quality: { depegObservation: { ...HEALTHY_CENSUS, evaluatedAt: now - offset,
        observedCount: valid ? 99 : 100, unavailableCount: 1, reasonCounts: { "primary-unusable": 1 }, unavailableAssets: [
          { id: "susd-solayer", reason: "primary-unusable", reviewedNominalReference: false,
            observedNonParityProtocolRedeem: valid ? undefined : true },
        ] } },
    }) });
    const check = PRICING_CANARY_CHECKS.find(({ checkId }) => checkId === "depeg-observation-coverage")!;
    const result = await check.run(pricingDb([row(60, !current), row(960, current)]), now, {});
    expect(result).toMatchObject(current
      ? { executionStatus: "failed", executionFailureReason: "depeg-observation-census-invalid" }
      : { status: "ok", metadata: { baselineAvailable: false, actionableUnavailableCount: 1 } });
    if (current) expect(result.metadata).not.toHaveProperty("acknowledgedUnavailableIds");
  });

  it.each([true, false])("grades cohort growth by actionability (nominal=%s)", async (nominal) => {
    const gap = (id: string, reviewedNominalReference: boolean) => ({ id, reviewedNominalReference, reason: "primary-unusable" });
    const result = await runPricingCheck("depeg-observation-coverage", [
      ...stablecoinsRunRows({ unavailableCount: 2, reasonCounts: { "primary-unusable": 2 }, unavailableAssets: [gap("old", false), gap("new", nominal)] }),
      ...stablecoinsRunRows({ startedAt: NOW - 960, unavailableCount: 1, reasonCounts: { "primary-unusable": 1 }, unavailableAssets: [gap("old", false)] }),
    ]);
    expect(result).toMatchObject({ status: nominal ? "ok" : "degraded", metadata: {
      unavailableCount: 2, acknowledgedUnavailableCount: nominal ? 1 : 0,
      actionableUnavailableCount: nominal ? 1 : 2, actionableUnavailableIds: nominal ? ["old"] : ["old", "new"],
    } });
  });

  it("grades the last published generation when newer attempts did not publish", async () => {
    const publication = stablecoinsRunRows({ startedAt: NOW - 960 })[0]!;
    const abandoned = {
      started_at: NOW - 300, status: "error",
      metadata: JSON.stringify({ reason: "stale-slot-reconciled", failureCategory: "platform-abandoned", childDisposition: "abandoned" }),
    };
    for (const checkId of ["stablecoins-active-price-coverage", "depeg-observation-coverage"]) {
      expect(await runPricingCheck(checkId, [skippedRun(60), abandoned], [publication])).toMatchObject({
        status: "ok", metadata: { runStartedAt: NOW - 960, runStatus: "ok", runAgeSec: 960 },
      });
    }
  });

  it("fails closed when no generation published inside the producer budget", async () => {
    expect(await runPricingCheck("stablecoins-active-price-coverage", [skippedRun(60)], [])).toMatchObject({
      status: "error", executionStatus: "failed", executionFailureReason: "sync-stablecoins-run-unavailable",
      metadata: { runStartedAt: NOW - 60, runStatus: "skipped_locked", runAgeSec: 60 },
    });
  });

  it("compares against the previous published census, not a newer skipped attempt", async () => {
    const current = stablecoinsRunRows({ unavailableCount: 2, reasonCounts: { "primary-unusable": 2 }, startedAt: NOW - 60 })[0]!;
    const previous = stablecoinsRunRows({ startedAt: NOW - 960 })[0]!;
    expect(await runPricingCheck("depeg-observation-coverage", [current, skippedRun(120)], [current, previous])).toMatchObject({
      status: "degraded", metadata: { baselineAvailable: true, unavailableDelta: 2, runStartedAt: NOW - 60 },
    });
  });

  it("reports a held or failed depeg stage instead of healthy coverage", async () => {
    const held = await runPricingCheck("depeg-observation-coverage", [{
      started_at: NOW - 60, status: "degraded",
      metadata: JSON.stringify({
        cacheWriteMode: "published",
        activePriceCoverage: { expectedActiveCount: ACTIVE_IDS.size, pricedActiveCount: ACTIVE_IDS.size, missingPriceCount: 0 },
        quality: { reason: "depeg-open-event-limit-reached", depegObservation: null, depegObservationUnavailableReason: "depeg-open-event-limit-reached" },
      }),
    }]);
    expect(held).toMatchObject({ status: "degraded", severity: "warning" });
    expect(held?.error).toContain("depeg-open-event-limit-reached");
    expect(await runPricingCheck("depeg-observation-coverage", stablecoinsRunRows({ includeCensus: false }))).toMatchObject({
      status: "error", executionStatus: "failed", executionFailureReason: "depeg-observation-unreported",
    });
  });
});
