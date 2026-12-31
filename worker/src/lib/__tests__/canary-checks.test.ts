import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANARY_INCIDENT_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { ACTIVE_IDS } from "@shared/lib/stablecoins/registry";
import { matchCacheLookup, matchFirst, matchRows, mockD1 } from "@shared/test-utils/mock-d1";
import { makeWorkerReportCardsV9Response, makeWorkerV9Card } from "../../test-helpers/report-cards-v9";
import * as activeSafetyScoreSource from "../safety-score-active-source";
import { loadCanaryStatus, normalizeWorkerCanaryMode, runAndPersistCanaryChecks, runCanaryChecks } from "../canary-checks";
import { buildDewsStablecoinIdsDigest, writeDewsPublishedGeneration } from "../dews-publication-pointer";
import { checkTapeClassLiveness } from "../canary-checks-tape";
import { evaluateAdapterPresence, evaluateRollingDrop, PRICING_CANARY_CHECKS, PRICING_PROVIDER_KNOWN_OUTAGES, type AdapterPresenceBaseline, type RollingBaseline } from "../canary-checks-pricing";
import { HISTORY_CANARY_CHECKS } from "../canary-checks-history";
import { DEPEG_NO_PARITY_QUOTE_REVIEWS } from "../canary-checks-depeg";
import { STABLECOIN_PRICE_GAP_REVIEWS, evaluateStablecoinActivePriceCoverage } from "../stablecoin-publication-coverage";
import { tapeProjectorCursorKey } from "../tape-event-store";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";
import { buildSupplySnapshotCompletionMarker, buildSupplySnapshotCoverageExpectation } from "../supply-snapshot-completion";
import { aggregateFlowCacheKey } from "../mint-burn-flow-cache-keys";
import { BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION } from "../blacklist-cache-keys";

const fixtures = createLatestSchemaFixtureTracker(), NOW = 1_775_900_000;
type Sqlite = ReturnType<typeof fixtures.open>["sqlite"];

const seedCurrentDexGeneration = (s: Sqlite) => s.prepare("INSERT INTO dex_liquidity_publication_generations (generation_id,started_at,state,expected_row_count,current_row_count,metadata_json,created_at,published_at) VALUES ('current',?,'published',2,2,'{\"activeStablecoinCount\":1}',?,?)").run(NOW, NOW, NOW);
const seedCurrentDexRows = (s: Sqlite, secondId = "__global__") => {
  const ins = s.prepare("INSERT INTO dex_liquidity (stablecoin_id,symbol,updated_at,publication_generation_id,publication_state) VALUES (?,'TEST',?,?,?)");
  ins.run("asset", NOW, "current", "published");
  ins.run(secondId, NOW, "current", "published");
  return ins;
};
const insertCanaryRows = (s: Sqlite) => {
  const stmt = s.prepare("INSERT INTO worker_canary_runs (id,check_id,idempotency_key,status,severity,observed_at,duration_ms,metadata_json,error,mode) VALUES (?,?,?,'ok','info',?,1,'{\"executionStatus\":\"completed\"}',NULL,'status')");
  return (ids: string[], observedAt = NOW) => { for (const id of ids) stmt.run(id, id, id, observedAt); };
};
const seedCache = (s: Sqlite, key: string, value: string, updatedAt: number) => s.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(key, value, updatedAt);
const cacheRow = (key: string, value: unknown, at = NOW - 60) => ({ key, value: typeof value === "string" ? value : JSON.stringify(value), updatedAt: at, updated_at: at });
const findCheck = (summary: Awaited<ReturnType<typeof runCanaryChecks>>, checkId: string) => summary.results.find((r) => r.checkId === checkId);
const useCanaryClock = () => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW * 1000)); };
const TAPE_CLASSES = ["psi.band_changed", "dews.escalated", "dews.deescalated", "score.upgraded", "score.downgraded", "yield.warning_emitted", "yield.pys_dropped"];
const TAPE_YIELD_INSERT = "INSERT INTO yield_history (stablecoin_id,source_key,recorded_at,is_best,apy,data_source) VALUES ('a','a',?,1,1,'a')";
const TAPE_SCORE_V2_INSERT = `INSERT INTO safety_score_history_v2 (history_id,stablecoin_id,recorded_at,model,methodology_version,evaluation_build_digest,base_input_generation_id,model_publication_generation_id,transition_kind,grade,prev_grade,created_at,legacy_recorded_at) VALUES (?,'a',?,'v8','v8','${"d".repeat(64)}','report-cards-input:v1:${"a".repeat(64)}','g',?,'A',?,?,?)`;
const TAPE_D1 = [
  matchFirst("canary:tape-oldest-unprojected", Object.fromEntries(TAPE_CLASSES.map((n) => [n, NOW - 60]))),
  matchRows("FROM cache WHERE key IN", TAPE_CLASSES.map((c) => ({ key: tapeProjectorCursorKey(c), value: String(NOW - 120), updated_at: NOW - 120 }))),
  matchFirst("canary:tape-class-liveness", { psi_at: NOW - 60, dews_at: NOW - 60, score_legacy_at: NOW - 60, score_v2_at: NOW - 60, yield_history_at: NOW - 60, yield_decisions_at: NOW - 60 }),
];
const EXPECTED_CANARY_CHECK_IDS = [
  "dex-liquidity-current-publication", "dex-liquidity-global-row", "blacklist-null-identity",
  "stablecoins-cache-active-count", "supply-history-daily-coverage", "psi-latest-sample",
  "dews-latest-signal", "safety-score-v9-publication", "yield-gbp-benchmark-current",
  "yield-usd-benchmark-current", "depeg-detection-census", "depeg-pending-confirmation-stall",
  "depeg-open-coverage", "depeg-dex-suppression-divergence", "ddr-eligible-unsealed",
  "mint-burn-publication-coverage", "blacklist-roster-coverage", "tape-class-liveness",
  "public-dataset-snapshot-completeness", "stablecoins-active-price-coverage", "depeg-observation-coverage",
  "pricing-provider-zero-yield", "pricing-dex-promotion-yield", "pricing-source-depth-regression",
  "history-daily-continuity", "dex-history-systemic-spike", "dex-history-current-parity",
  "dews-history-publication-parity", "yield-history-publication-parity",
];

const HEALTHY_CENSUS = { scope: "psi-non-nav-before-supply-floor", evaluatedAt: NOW - 120, eligibleCount: 100, observedCount: 98, unavailableCount: 2, belowFloorCount: 0, reasonCounts: { "asset-absent": 2 } };
const depegCensusRuns = () => [
  { started_at: NOW - 60, census_json: JSON.stringify(HEALTHY_CENSUS), pipeline_succeeded: 1, unavailable_reason: null },
  { started_at: NOW - 960, census_json: JSON.stringify({ ...HEALTHY_CENSUS, observedCount: 100, unavailableCount: 0, reasonCounts: {} }), pipeline_succeeded: 1, unavailable_reason: null },
];
const py = (configured: number, resolved: number, extra: Record<string, unknown> = {}) => ({ configured, attempted: configured, resolved, status: "ok", ...extra });
const YIELD_OK = {
  providers: { binance: py(2, 2), kraken: py(30, 28), coinbase: py(8, 7), bitstamp: py(2, 2), "curve-onchain": py(12, 10), "dexscreener-exact": py(0, 0, { status: "not-run" }) },
  dex: { dexYieldVersion: 2, promotedAggregate: 10, promotedByProtocol: { "aerodrome-dex": 2, "uniswap-v3-dex": 8, "uniswap-v4-dex": 3, "pancakeswap-dex": 4 }, priceChecksByProtocol: { "aerodrome-dex": 1, "uniswap-v3-dex": 2, "uniswap-v4-dex": 1, "pancakeswap-dex": 1 }, exclusionReasons: {} },
};
const DEPTH_OK = { ge3: 40, ge2: 120, exact1: 80, missing: 5, agreeingFamiliesGe2: 100 };

function stablecoinsRunRows(o: { missingIds?: string[]; coverage?: Record<string, unknown>; publication?: Record<string, unknown>; unavailableCount?: number; unavailableAssets?: { id: string; reason: string; reviewedNominalReference: boolean }[]; reasonCounts?: Record<string, number>; includeCoverage?: boolean; includeCensus?: boolean; startedAt?: number; sizeGuardEvidenceDropped?: boolean; pricingYield?: unknown; nonNavSourceDepth?: unknown } = {}) {
  const ids = [...ACTIVE_IDS], n = ids.length, missingActiveIds = o.missingIds ?? [], unavail = o.unavailableCount ?? 0, startedAt = o.startedAt ?? NOW - 60;
  const assets = ids.map((id) => ({ id, price: missingActiveIds.includes(id) ? null : 1 }));
  return [{ started_at: startedAt, status: "ok", metadata: JSON.stringify({
    cacheWriteMode: "published", ...(o.sizeGuardEvidenceDropped ? { sizeGuardEvidenceDropped: true } : {}),
    ...(o.publication ? { activePublicationCoverage: o.publication } : {}),
    ...(o.includeCoverage === false ? {} : { activePriceCoverage: { ...evaluateStablecoinActivePriceCoverage(assets, ids, { nowSec: startedAt, previousCoverage: evaluateStablecoinActivePriceCoverage(assets, ids, { nowSec: startedAt - 900 }) }), ...o.coverage } }),
    pricingYield: o.pricingYield ?? YIELD_OK, nonNavSourceDepth: o.nonNavSourceDepth ?? DEPTH_OK,
    ...(o.includeCensus === false ? {} : { quality: { depegObservation: { ...HEALTHY_CENSUS, eligibleCount: n, observedCount: n - unavail, unavailableCount: unavail, unavailableAssets: o.unavailableAssets, unavailableIdsTruncated: false, reasonCounts: o.reasonCounts ?? {} } } }),
  }) }];
}
const depegCanaryFixtures = () => [
  { match: "pharos:depeg-census-runs", rows: depegCensusRuns() },
  matchFirst("pharos:depeg-pending-confirmation-canary", { severe_recent: 0, stalled_count: 0, pending_count: 0, oldest_first_seen: null }),
  ...["depeg-pending-aged-candidates", "ddr-eligible-unsealed-canary", "depeg-open-coverage-canary", "depeg-dex-suppression-canary"].map((k) => ({ match: `pharos:${k}`, rows: [] })),
];
function activeV9(o: { held?: boolean; updatedAt?: number } = {}) {
  const updatedAt = o.updatedAt ?? NOW - 60;
  const snapshot = makeWorkerReportCardsV9Response({ asOfSec: updatedAt - 60, updatedAt, cards: [...ACTIVE_IDS].sort().map((id) => makeWorkerV9Card({ id, score: 92, grade: "A" })) });
  if (!o.held) return { kind: "v9" as const, snapshot };
  snapshot.publicationHealth = { ...snapshot.publicationHealth, status: "held", heldSinceSec: updatedAt, attemptedAtSec: updatedAt + 60, reasons: [{ code: "assessment-failed", detail: "test hold" }] };
  return { kind: "held" as const, reason: "v9-publication-held" as const, detail: "Canonical Safety Score V9 ratings are held at the last verified snapshot", snapshot };
}
const runNow = (db: D1Database = healthyD1()) => runCanaryChecks(db, { observedAt: NOW, mode: "status" });
const statusAt = (db: D1Database, at: number) => loadCanaryStatus(db, at, "status");
const persistRun = (db: D1Database, observedAt: number) => runAndPersistCanaryChecks(db, { observedAt, mode: "status" });
beforeEach(() => { vi.spyOn(activeSafetyScoreSource, "loadActiveSafetyScoreCohort").mockResolvedValue(activeV9()); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); fixtures.closeAll(); });
const stablecoinsPayload = (n = ACTIVE_IDS.size) => JSON.stringify({ peggedAssets: [...ACTIVE_IDS].slice(0, n).map((id) => ({ id, symbol: id.slice(0, 5).toUpperCase(), name: id, price: 1, circulating: { peggedUSD: 1e6 } })) });

function supplyCompletionRow() {
  const ids = [...ACTIVE_IDS];
  return cacheRow("snapshot-supply:last-write", {
    ...buildSupplySnapshotCompletionMarker({
      snapshotDate: startOfUtcDaySec(new Date(NOW * 1000)), coverage: buildSupplySnapshotCoverageExpectation(ids, []),
      accountedActiveCount: ids.length, ownedRowIds: ids, missingActiveIds: [], unavailableActiveIds: [],
    }),
    writtenRows: ids.length,
  });
}

function gbpCanaryCacheRows(o: { freshRuns?: number; fallback?: boolean; usdRecordDateMissing?: boolean; recordDate?: string; fetchedAt?: number; streakValue?: string } = {}) {
  const recordDate = o.recordDate ?? new Date((NOW - 86_400) * 1000).toISOString().slice(0, 10);
  const bm = (key: "USD" | "GBP", source: string) => ({
    key, rate: 4.1, recordDate, fetchedAt: o.fetchedAt ?? NOW - 60, source, isFallback: false, fallbackMode: null,
    lastMarketRate: 4.1, lastMarketRecordDate: recordDate, lastMarketFetchedAt: NOW - 60, lastMarketSource: source,
  });
  const streak = o.streakValue ?? JSON.stringify({ generationId: "benchmark-generation", consecutiveFreshRuns: o.freshRuns ?? 2 });
  return [
    cacheRow("risk_free_rates", {
      version: 1, generationId: "benchmark-generation",
      benchmarks: {
        USD: { ...bm("USD", "fred-dgs3mo"), ...(o.usdRecordDateMissing ? { recordDate: null } : {}) },
        GBP: { ...bm("GBP", "fred-sonia-compounded-index"), isFallback: o.fallback ?? false, fallbackMode: o.fallback ? "gbp-sonia-compounded-index-failed-retained" : null },
      },
    }),
    cacheRow("fetch-tbill-rate:gbp-retained-fallback-streak", streak),
    cacheRow("fetch-tbill-rate:usd-fresh-streak", streak),
  ];
}

const dewsRows = (computedAt = NOW - 60, outOfRange = 0) => Array.from({ length: 20 }, (_, i) => ({
  stablecoin_id: `stablecoin-${String(i).padStart(2, "0")}`, score: i < outOfRange ? 101 : 20 + i, band: "CALM", signals_json: "{}", computed_at: computedAt,
}));

const dewsPointerRow = (rows: ReturnType<typeof dewsRows>) => cacheRow("dews:published-generation", {
  updatedAt: NOW - 60, source: "compute-dews", publishStatus: "published", coverageVersion: 2,
  expectedRowCount: rows.length, stablecoinIdsDigest: buildDewsStablecoinIdsDigest(rows.map((r) => r.stablecoin_id)),
});

const canaryPublicationCacheRows = () => [
  cacheRow(aggregateFlowCacheKey(24), {
    publication: { evaluatedAt: NOW - 60, requiredBaselineSec: 90 * 86400, freshnessBudgetSec: 8 * 3600, legsScope: "non-admitted", legCount: 2, admittedCount: 2, pendingAdmissionCount: 0, disabledCount: 0, admittedPairs: [["usdt-tether", "ethereum"], ["usdc-circle", "ethereum"]], legs: [] },
    gauge: { score: 42 }, coins: [{ stablecoinId: "usdt-tether" }, { stablecoinId: "usdc-circle" }],
    window: { start: NOW - 86400, end: NOW - 3600, semantics: "closed-utc-hours", watermark: { timestamp: NOW - 3600, ageSec: 3600, maxAgeSec: 8 * 3600, unavailableReason: null } },
  }),
  cacheRow(BLACKLIST_SUMMARY_SNAPSHOT_CACHE_KEY, {
    version: BLACKLIST_SUMMARY_SNAPSHOT_CACHE_VERSION, materializedAt: NOW - 60, freshnessTs: NOW - 60,
    payload: { totalEvents: 12_345, freezeLedgerMeta: { totalRows: 42 }, coverage: { counts: { supportedConfigs: 51 } }, refresh: { observedAt: NOW - 60, behindConfigs: [] } },
  }),
];

function healthyD1(dex: {
  fixture?: "noisy" | "missing-tables"; rowCount?: number; latestPublishedRows?: number;
  latestGenerationPublishedRows?: number; unpublishedRows?: number; generationCount?: number; globalRows?: number;
  stablecoinsActiveCount?: number; blacklistEventNullIdentityRows?: number;
  gbpFreshRuns?: number; gbpFallback?: boolean; usdRecordDateMissing?: boolean; psiInputSnapshot?: string;
  publicDataset?: { evidence?: Record<string, unknown> | null };
} = {}) {
  const noisy = dex.fixture === "noisy", missingTables = dex.fixture === "missing-tables";
  const missingTable = (match: string, table: string) => ({ match, rows: [], throwError: new Error(`D1_ERROR: no such table: ${table}`) });
  const latestPublishedRows = dex.latestPublishedRows ?? dex.rowCount ?? 408;
  const publishedDewsRows = dewsRows(NOW - 60, noisy ? 2 : 0);
  return mockD1([
    missingTables ? missingTable("canary-dex-current-summary", "dex_liquidity_publication_generations") : matchFirst("canary-dex-current-summary", {
      unpublished_rows: dex.unpublishedRows ?? 0, generation_count: dex.generationCount ?? 1, latest_updated_at: NOW - 30,
    }),
    missingTables ? missingTable("canary-dex-latest-published-generation", "dex_liquidity_publication_generations") : matchFirst("canary-dex-latest-published-generation", {
      generation_id: "dex-gen-1", current_row_count: latestPublishedRows, expected_row_count: latestPublishedRows,
      metadata_json: JSON.stringify({ activeStablecoinCount: noisy ? 408 : latestPublishedRows - 1 }), published_at: NOW - 30,
    }),
    ...(!missingTables ? [{ match: "canary-dex-latest-generation-summary", ...(noisy ? {} : { matchBinds: ["dex-gen-1"] }), first: { live_generation_rows: dex.latestGenerationPublishedRows ?? latestPublishedRows, global_rows: dex.globalRows ?? 1 }, rows: [] }] : []),
    ...(!dex.fixture ? [matchFirst("blacklist-null-identity-canary", { event_rows: dex.blacklistEventNullIdentityRows ?? 0, balance_rows: 0 })] : []),
    matchCacheLookup([
      cacheRow("stablecoins", stablecoinsPayload(dex.stablecoinsActiveCount)),
      ...(!missingTables ? [dewsPointerRow(publishedDewsRows)] : []),
      ...gbpCanaryCacheRows({ freshRuns: dex.gbpFreshRuns, fallback: dex.gbpFallback, usdRecordDateMissing: dex.usdRecordDateMissing }),
      supplyCompletionRow(), ...canaryPublicationCacheRows(),
    ]),
    matchFirst("FROM json_each(?2) expected", { count: [...ACTIVE_IDS].length, missingOwnedRows: 0 }),
    ...(!missingTables ? TAPE_D1 : []),
    matchFirst(`${HC}public-dataset-snapshot`, { snapshot_date: "2026-03-05", byte_size: 4_096, created_at: NOW - 3_600 }),
    { match: `${HC}public-dataset-publication`, first: dex.publicDataset?.evidence === null ? null : {
      started_at: NOW - 3_600, stablecoin_count: 200, dews_count: 20, liquidity_count: 408, dews_computed_at: NOW - 4_000, compressed_size: 4_096, dex_published_row_count: 408,
      ...(!dex.fixture ? { sealed_dex_row_count: 408 } : {}), ...dex.publicDataset?.evidence,
    }, rows: [] },
    missingTables ? missingTable("FROM stability_index_samples", "stability_index_samples") : matchFirst("FROM stability_index_samples", {
      stored_at: NOW - (noisy ? 20_000 : 60), score: 82, band: "STABLE", methodology_version: "v1",
      ...(!noisy ? { input_snapshot: dex.psiInputSnapshot ?? JSON.stringify({ universeCoverage: { expected: 200, present: 200, admittedSupply: 200, missingFromCacheIds: [], supplyUnavailableIds: [], trendUnavailableIds: [] } }) } : {}),
    }),
    ...(missingTables ? [missingTable("FROM stress_signals_latest", "stress_signals_latest"), missingTable("FROM stress_signals", "stress_signals")] : [
      { match: "pharos:stress-signals:published-exact", matchBinds: [NOW - 60], rows: publishedDewsRows },
      { match: "canary-stablecoins-pricing-runs", matchBinds: [2], rows: stablecoinsRunRows() },
      { match: "canary-stablecoins-published-runs", rows: [], allowUnused: true },
    ]),
    ...(!dex.fixture ? [{ match: "INSERT INTO worker_canary_runs", rows: [] }] : []),
    ...depegCanaryFixtures().map((f) => missingTables ? { ...f, ...missingTable(f.match, "depeg canary source") } : f),
    ...historyCanaryFixtures(missingTables),
    matchRows("INSERT INTO cache"),
  ]);
}

const HC = "pharos:canary:", CONT = `${HC}history-continuity:`, DAY = 86_400;
const FD = 1_771_459_200, FW = 1_772_755_200, FY = 1_783_641_600;
const walkRow = (firstDay: number, lastDay: number, invalidBuckets = 0) => ({
  firstDay, lastDay, dayCount: (lastDay - firstDay) / DAY + 1, invalidBuckets,
});

function continuityFixtures(today: number, ov: Record<string, unknown> = {}, yFloor = FY) {
  const yEnd = today - 31 * DAY;
  return [
    matchFirst(`${CONT}dex_liquidity_history`, (ov.dex as Record<string, unknown>) ?? walkRow(FD, today)),
    matchFirst(`${CONT}stress_signal_history`, (ov.dews as Record<string, unknown>) ?? walkRow(FW, today)),
    matchFirst(`${CONT}yield_history_daily`, (ov.y as Record<string, unknown>) ?? walkRow(yFloor, yEnd)),
    matchFirst(`${CONT}sentinels`, (ov.s as Record<string, unknown>) ?? { dex: FD, dews: FW, yieldDaily: yFloor }),
    matchFirst(`${CONT}yield-raw-days`, (ov.raw as Record<string, unknown>) ?? { expected: 30, present: 30 }),
  ];
}

function historyCanaryFixtures(missingTables: boolean) {
  const today = startOfUtcDaySec(new Date(NOW * 1000));
  const err = (m: string, t: string) => ({ match: HC + m, rows: [], throwError: new Error(`D1_ERROR: no such table: ${t}`) });
  return missingTables ? [
    err("history-continuity:dex_liquidity_history", "dex_liquidity_history"),
    err("dex-history-spike-latest-day", "dex_liquidity_history"),
    err("dex-history-current-parity", "dex_liquidity_history"),
    err("dews-history-publication-parity", "stress_signal_history"),
    err("yield-history-publication-parity", "yield_history"),
  ] : [
    ...continuityFixtures(today, {}, today - 41 * DAY),
    matchFirst(`${HC}dex-history-systemic-spike`, { coins: 50, boundaryCoins: 0, jumps: 0, largeJumps: 0, previousTvl: 1e9, currentTvl: 1e9 }),
    matchFirst(`${HC}dex-history-current-parity`, { currentRows: 100, missingRows: 0, versionMismatch: 0, currentTvl: 5e9, historyTvl: 5e9 }),
    matchFirst(`${HC}dews-history-publication-parity`, { currentRows: 100, missingRows: 0 }),
    matchFirst(`${HC}yield-history-publication-parity`, { currentRows: 100, missingRows: 0, apyMismatch: 0 }),
  ];
}

describe("worker data invariant canaries", () => {
  it("normalizes canary rollout modes", () => {
    expect([undefined, "status", "ALERT", "nope"].map(normalizeWorkerCanaryMode)).toEqual(["off", "status", "alert", "off"]);
  });

  it("returns ok for healthy structural data", async () => {
    useCanaryClock();
    const s = await runNow();
    expect(s).toMatchObject({ mode: "status", totalChecks: 29, okCount: 29, degradedCount: 0, errorCount: 0, skippedCount: 0, worstStatus: "ok", worstSeverity: "info" });
    expect(findCheck(s, "tape-class-liveness")).toMatchObject({ status: "ok", metadata: { classes: TAPE_CLASSES.map((eventClass) => ({ eventClass, lagSec: 60, waitingSec: 60 })) } });
    expect(findCheck(s, "safety-score-v9-publication")?.metadata).toMatchObject({ safetyScoreIdentity: { model: "v9" } });
  });

  it.each([[14_399, "ok"], [14_400, "ok"], [14_401, "degraded"]])("preserves 4h PSI/DEWS tolerance at %is", async (age, status) => {
    const s = await runCanaryChecks(healthyD1(), { observedAt: NOW - 60 + Number(age), mode: "status" });
    for (const id of ["psi-latest-sample", "dews-latest-signal"]) expect(findCheck(s, id)).toMatchObject({ status, metadata: { maxAgeSec: 14_400, ageSec: age } });
  });

  it("accepts a publication read after the serial run assessment clock", async () => {
    useCanaryClock();
    expect(findCheck(await runCanaryChecks(healthyD1(), { observedAt: NOW - 120, mode: "status" }), "psi-latest-sample"))
      .toMatchObject({ status: "ok", metadata: { storedAt: NOW - 60, ageSec: 0 } });
  });

  it("rejects a future-dated PSI sample clock instead of publishing a clamped zero age", async () => {
    useCanaryClock();
    const future = NOW + 3_600, { db, sqlite } = fixtures.open();
    sqlite.prepare("INSERT INTO stability_index_samples (stored_at, score, band, components, input_snapshot, methodology_version) VALUES (?, 82, 'STABLE', '{\"trend\":0}', '{}', 'v1')").run(future);
    await persistRun(db, NOW);
    expect((await statusAt(db, NOW)).checks["psi-latest-sample"]).toMatchObject({
      status: "degraded", error: "latest PSI sample clock rejected: future-timestamp",
      metadata: { storedAt: future, ageSec: null, timestampReason: "future-timestamp", maxAgeSec: CANARY_INCIDENT_MAX_AGE_SEC.stabilityIndex },
    });
  });

  it.each([[200, 197, "degraded"], [200, 170, "error"], [200, 199, "ok"]])("classifies PSI coverage %i/%i as %s", async (expected, admitted, status) => {
    const s = await runNow(healthyD1({ psiInputSnapshot: JSON.stringify({ universeCoverage: { expected, present: admitted, admittedSupply: admitted, missingFromCacheIds: Array.from({ length: expected - admitted }, (_, i) => `missing-${i}`), supplyUnavailableIds: [], trendUnavailableIds: [] } }) }));
    expect(findCheck(s, "psi-latest-sample")).toMatchObject({ status, metadata: { universeCoverage: { status, expected, admittedSupply: admitted } } });
  });

  it("degrades when the persisted PSI input snapshot is unreadable", async () => {
    expect(findCheck(await runNow(healthyD1({ psiInputSnapshot: "not-json" })), "psi-latest-sample")).toMatchObject({
      status: "degraded", error: "latest PSI sample input snapshot is unreadable",
      metadata: { universeCoverage: null, universeCoverageReason: "input-snapshot-invalid" },
    });
  });

  it.each([
    ["yield.warning_emitted", 1704, 7204, "ok"], ["yield.warning_emitted", 5401, 7200, "degraded"],
    ["dews.escalated", 6000, 12600, "degraded"], ["dews.deescalated", 6000, 12600, "degraded"],
    ["yield.warning_emitted", 0, 0, "ok"], ["dews.escalated", 0, -420, "ok"], ["dews.escalated", 0, -421, "error"],
    ["yield.warning_emitted", null, 7204, "error"], ["yield.warning_emitted", -1, 7204, "error"],
    ["yield.warning_emitted", -120, 0, "ok"], ["yield.warning_emitted", -500, 0, "ok", 500],
    ["yield.warning_emitted", 200000, -205000, "skipped"], ["yield.warning_emitted", 6000, null, "degraded"],
  ] as const)("tape %s: wait %s, gap %s → %s", async (eventClass, wait, gap, status, delay: number = 0) => {
    const now = Date.UTC(2026, 10, 12, 12, 58) / 1000;
    vi.useFakeTimers({ now: now * 1000 });
    const { sqlite, db } = fixtures.open(), yieldClass = eventClass.startsWith("yield");
    const oldest = now - (wait ?? 60), sourceMax = yieldClass ? oldest : now - 60, stale = eventClass === "dews.deescalated";
    const insert = sqlite.prepare(yieldClass ? TAPE_YIELD_INSERT : "INSERT INTO stress_signals VALUES ('a', ?, 1, 'CALM', '{}')");
    for (const at of new Set([sourceMax - (gap ?? 0), oldest, sourceMax])) if (at <= sourceMax) {
      insert.run(at);
      if (!yieldClass) await writeDewsPublishedGeneration(db, at, ["a"]);
    }
    if (stale) sqlite.prepare(TAPE_YIELD_INSERT).run(now - 200000);
    if (gap != null) seedCache(sqlite, tapeProjectorCursorKey(eventClass), String(sourceMax - gap), now);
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
          oldestUnprojectedAt: gap == null || gap > 0 ? oldest : null, reason: status === "skipped" ? "source-stale-or-unavailable" : status === "degraded" ? "cursor-lag" : null }),
      ]) });
    }
    if (stale) expect(result.metadata?.classes).toContainEqual(expect.objectContaining({ eventClass: "yield.warning_emitted", evaluated: false, reason: "source-stale-or-unavailable", waitingSec: null }));
    if (status === "degraded") expect(result.error).toContain(`${eventClass} (${wait}s waiting)`);
    if (gap === 0) expect(prepare.mock.calls.filter(([sql]) => sql.includes("canary:tape"))).toHaveLength(1);
  });

  it.each([["v2", 8 * 3600], ["legacy-only", 24 * 3600], ["mirrored", 8 * 3600]] as const)("ages %s score rows from queue clock", async (relation, queueOffset) => {
    const { sqlite, db } = fixtures.open(), day = Date.UTC(2026, 10, 17) / 1_000, createdAt = day + 8 * 3600, queueAt = day + queueOffset;
    const insertV2 = sqlite.prepare(TAPE_SCORE_V2_INSERT);
    insertV2.run("already-projected", day - 86400, "organic-grade-change", "B+", day - 7200, null);
    if (relation !== "v2") sqlite.prepare("INSERT INTO safety_grade_history VALUES ('a', ?, 'A', NULL, 'B+', NULL, 'v8')").run(day);
    if (relation !== "legacy-only") insertV2.run("new", day, "organic-grade-change", "B+", createdAt, relation === "mirrored" ? day : null);
    for (const id of ["score.upgraded", "score.downgraded"]) seedCache(sqlite, tapeProjectorCursorKey(id), String(day - 86400), createdAt);
    for (const [observedAt, waitingSec, status] of [[createdAt + 540, relation === "legacy-only" ? 0 : 540, "ok"], [queueAt + 5400, 5400, "ok"], [queueAt + 5401, 5401, "degraded"]] as const) {
      const result = await checkTapeClassLiveness(db, observedAt, {});
      expect(result.status).toBe(status);
      expect(result.metadata?.classes).toEqual(expect.arrayContaining(["score.upgraded", "score.downgraded"].map((eventClass) => expect.objectContaining({ eventClass, sourceMax: day, oldestUnprojectedAt: queueAt, waitingSec }))));
    }
  });

  it.each([false, true])("tape cohort caught up %s", async (caught) => {
    const { sqlite, db } = fixtures.open();
    const expected = TAPE_CLASSES.map((eventClass, i) => {
      const sourceMax = NOW - [60, 60, 60, 9000, 9000, 8000, 7000][i], cursor = caught ? sourceMax : NOW - 14000 + i * 1000;
      seedCache(sqlite, tapeProjectorCursorKey(eventClass), String(cursor), NOW);
      return { eventClass, sourceMax, lagSec: sourceMax - cursor, oldestUnprojectedAt: caught ? null : cursor + 1000, waitingSec: caught ? 0 : NOW - cursor - 1000, evaluated: true, reason: caught ? null : "cursor-lag" };
    });
    sqlite.exec(`INSERT INTO stability_index_samples VALUES (${NOW - 13000},1,'x','{}','{}','v'),(${NOW - 60},1,'x','{}','{}','v');
      INSERT INTO stress_signals VALUES ('a',${NOW - 12000},1,'CALM','{}'),('a',${NOW - 11000},1,'CALM','{}'),('a',${NOW - 60},1,'CALM','{}');
      INSERT INTO yield_source_decisions (generation_id,stablecoin_id,selected_source_key,selected_confidence_tier,selected_data_source,selected_apy_30d,selected_reason,alternatives_json,created_at) VALUES ('g','a','a','a','a',1,'a','[]',${NOW - 7000});`);
    for (const at of [NOW - 12000, NOW - 11000, NOW - 60]) await writeDewsPublishedGeneration(db, at, ["a"]);
    sqlite.prepare("INSERT INTO stress_signals VALUES ('a', ?, 1, 'CALM', '{}')").run(NOW - 12500);
    sqlite.prepare("INSERT INTO stress_signals VALUES ('a', ?, 1, 'CALM', '{}')").run(NOW);
    sqlite.prepare(TAPE_YIELD_INSERT).run(NOW - 8000);
    const insV2 = sqlite.prepare(TAPE_SCORE_V2_INSERT);
    insV2.run("up", NOW - 10000, "organic-grade-change", "B+", NOW - 10000, null);
    insV2.run("down", NOW - 9000, "organic-grade-change", "B+", NOW - 9000, null);
    insV2.run("boundary", NOW, "methodology-boundary-baseline", null, NOW, null);
    const tape = async (at = NOW) => (await runCanaryChecks(db, { observedAt: at, mode: "status" })).results.find((r) => r.checkId === "tape-class-liveness");
    const result = await tape();
    expect(result).toMatchObject({ status: caught ? "ok" : "degraded", metadata: { evaluatedCount: 7, classes: expected } });
    if (!caught) {
      for (const r of expected) expect(result?.error).toContain(`${r.eventClass} (${r.waitingSec}s waiting)`);
      expect(await tape(NOW + 200000)).toMatchObject({ status: "skipped", error: "tape-source-stale", metadata: { evaluatedCount: 0 } });
    }
  });

  it.each([
    ["empty stablecoins", { stablecoin_count: 0 }, { status: "error", error: "sealed public snapshot has an empty stablecoins section", metadata: { snapshotDate: "2026-03-05", stablecoinCount: 0 } }],
    ["small liquidity", { liquidity_count: 3 }, { status: "degraded", error: "sealed liquidity section has 3 rows for a 408-row published generation" }],
    ["own sealed gen", { liquidity_count: 408, dex_published_row_count: 500, sealed_dex_row_count: 408 }, { status: "ok", metadata: { liquidityCount: 408, sealedDexPublicationRowCount: 408 } }],
    ["legacy fallback", { liquidity_count: 408, dex_published_row_count: 500, sealed_dex_row_count: null }, { status: "degraded", error: "sealed liquidity section has 408 rows for a 500-row published generation" }],
    ["dews budget", { dews_computed_at: NOW - 10_000 }, { status: "degraded", error: "sealed DEWS generation exceeded its 3600s consumer budget (6400s)" }],
    ["no metadata", null, { status: "skipped", error: "public-snapshot-publication-metadata-unavailable" }],
  ] as const)("public-dataset completeness: %s", async (_l, evidence, expected) => {
    expect(findCheck(await runNow(healthyD1({ publicDataset: { evidence } })), "public-dataset-snapshot-completeness")).toMatchObject(expected);
  });

  it("reads the newest sealed snapshot's persisted publication counts against SQLite", async () => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare("INSERT INTO public_snapshots (snapshot_date, payload_gz, methodology_versions, content_hash, byte_size, created_at) VALUES (?, ?, '{}', 'hash', 4096, ?)").run("2026-03-05", new Uint8Array([1, 2]), NOW - 3_600);
    sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata) VALUES ('snapshot-public-dataset', ?, 1000, 'ok', 1, ?)").run(NOW - 3_600, JSON.stringify({ snapshotDate: "2026-03-05", stablecoinCount: 200, dewsCount: 20, liquidityCount: 408, dewsComputedAt: NOW - 4_000, compressedSize: 4_096 }));
    expect(findCheck(await runNow(db), "public-dataset-snapshot-completeness")).toMatchObject({ status: "ok", metadata: { snapshotDate: "2026-03-05", stablecoinCount: 200, dewsCount: 20, liquidityCount: 408, publicationStartedAt: NOW - 3_600 } });
  });

  it("flags a seeded null-identity blacklist row", async () => {
    useCanaryClock();
    const s = await runNow(healthyD1({ blacklistEventNullIdentityRows: 1 }));
    expect(findCheck(s, "blacklist-null-identity")).toMatchObject({
      status: "error", severity: "error", executionStatus: "completed", executionFailureReason: null,
      error: "blacklist identity invariant failed: 1 blacklist_events and 0 blacklist_current_balances rows have null config_key and contract_address",
      metadata: { eventRows: 1, balanceRows: 0, totalRows: 1 },
    });
    expect(s.errorCount).toBe(1);
  });

  it("degrades while the canonical V9 publication is held", async () => {
    useCanaryClock();
    vi.mocked(activeSafetyScoreSource.loadActiveSafetyScoreCohort).mockResolvedValueOnce(activeV9({ held: true }));
    expect(findCheck(await runNow(), "safety-score-v9-publication")).toMatchObject({ status: "degraded", severity: "warning", error: "Safety Score V9 publication is held", metadata: { safetyScoreIdentity: { model: "v9" }, reason: "v9-publication-held" } });
  });

  it.each([
    [7_200, false, "ok", "info"], [7_201, false, "error", "error"], [7_201, true, "error", "error"], [-3_600, false, "error", "error"],
  ] as const)("classifies canonical V9 publication (age=%i, held=%s)", async (ageSec, held, status, severity) => {
    useCanaryClock();
    const v9 = activeV9({ held, updatedAt: NOW - ageSec }), gen = v9.snapshot.safetyScoreIdentity.publicationGenerationId;
    vi.mocked(activeSafetyScoreSource.loadActiveSafetyScoreCohort).mockResolvedValueOnce(v9);
    const check = findCheck(await runNow(), "safety-score-v9-publication");
    expect(check).toMatchObject({
      status, severity, executionStatus: "completed", executionFailureReason: null,
      metadata: { ageSec: ageSec < 0 ? null : ageSec, maxAgeSec: 7_200, acceptedGenerationId: gen, ...(status === "error" ? { reason: ageSec < 0 ? "v9-publication-future-timestamp" : "v9-publication-stale" } : {}) },
    });
    if (status === "error") {
      expect(check?.error).toContain(ageSec < 0 ? "v9-publication-future-timestamp" : "v9-publication-stale");
      expect(check?.error).toContain(ageSec < 0 ? "age unavailable" : `age ${ageSec}s > budget 7200s`);
      expect(check?.error).toContain(`generation ${gen}`);
    }
  });

  it("fails closed when the canonical V9 publication is unavailable", async () => {
    useCanaryClock();
    vi.mocked(activeSafetyScoreSource.loadActiveSafetyScoreCohort).mockResolvedValueOnce({ kind: "error", reason: "v9-snapshot-unavailable", snapshot: null, detail: "missing" });
    expect(findCheck(await runNow(), "safety-score-v9-publication")).toMatchObject({ status: "error", severity: "error", error: "active Safety Score source v9-snapshot-unavailable", executionStatus: "failed", metadata: { reason: "v9-snapshot-unavailable" } });
  });

  it("derives DEWS canary health from the exact published generation", async () => {
    useCanaryClock();
    const db = healthyD1();
    expect(findCheck(await runNow(db), "dews-latest-signal")).toMatchObject({ status: "ok", metadata: expect.objectContaining({ sourceTable: "stress_signals", latestComputedAt: NOW - 60, exactCoverageVerified: true }) });
    expect(db.getHistory().some((e) => e.sql.includes("stress_signals_latest") && !e.sql.includes("dews-history-publication-parity"))).toBe(false);
  });

  it.each([
    [1, "ok", "info"], [Math.ceil(ACTIVE_IDS.size * 0.01), "degraded", "warning"], [Math.floor(ACTIVE_IDS.size * 0.1) + 1, "error", "error"],
  ] as const)("bands %i missing active stablecoins as %s", async (missing, status, severity) => {
    useCanaryClock();
    const check = findCheck(await runNow(healthyD1({ stablecoinsActiveCount: ACTIVE_IDS.size - missing })), "stablecoins-cache-active-count");
    expect(check).toMatchObject({ status, severity, metadata: expect.objectContaining({ activeCount: ACTIVE_IDS.size - missing, expectedActiveCount: ACTIVE_IDS.size }) });
    const missingIds = check?.metadata?.missingActiveIds as string[];
    expect(missingIds).toHaveLength(missing);
    if (status !== "ok") expect(check?.error).toContain(missingIds[0]!);
  });

  it("keeps GBP/USD benchmark canaries degraded until two direct publications and degrades missing USD record date", async () => {
    useCanaryClock();
    const one = await runNow(healthyD1({ gbpFreshRuns: 1 }));
    expect(findCheck(one, "yield-gbp-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("1/2 consecutive fresh publications") });
    expect(findCheck(one, "yield-usd-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("USD benchmark has 1/2 consecutive fresh publications") });
    const fb = await runNow(healthyD1({ gbpFreshRuns: 0, gbpFallback: true }));
    expect(findCheck(fb, "yield-gbp-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("GBP benchmark is fallback") });
    expect(findCheck(fb, "yield-usd-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("0/2 consecutive fresh publications") });
    expect(findCheck(await runNow(healthyD1({ usdRecordDateMissing: true })), "yield-usd-benchmark-current")).toMatchObject({ status: "degraded", error: expect.stringContaining("USD benchmark observation is stale") });
  });

  it.each([
    ["usd", 5, -1], ["usd", 5, 0], ["usd", 5, 1], ["gbp", 7, -1], ["gbp", 7, 0], ["gbp", 7, 1],
  ] as const)("uses the shared %s record budget of %s days (offset=%s)", async (currency, days, offset) => {
    const recordDate = new Date(NOW * 1000).toISOString().slice(0, 10);
    const observedAt = Date.parse(`${recordDate}T00:00:00Z`) / 1000 + days * 86_400 + offset;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(observedAt * 1000));
    const s = await runCanaryChecks(mockD1([matchCacheLookup(gbpCanaryCacheRows({ recordDate, fetchedAt: observedAt }))]), { mode: "status", observedAt });
    expect(findCheck(s, `yield-${currency}-benchmark-current`)).toMatchObject({ status: offset <= 0 ? "ok" : "degraded", executionStatus: "completed", metadata: { maxRecordAgeSec: days * 86_400, maxFetchAgeSec: 48 * 3600 } });
  });

  it.each(["{}", "{", '{"consecutiveFreshRuns":-1}', '{"consecutiveFreshRuns":1.5}'])("keeps malformed benchmark streak unknown (%s)", async (streakValue) => {
    const s = await runNow(mockD1([matchCacheLookup(gbpCanaryCacheRows({ streakValue }))]));
    for (const c of ["gbp", "usd"]) expect(findCheck(s, `yield-${c}-benchmark-current`)).toMatchObject({ executionStatus: "failed", executionFailureReason: "benchmark-fresh-streak-unavailable", metadata: { consecutiveFreshRuns: null } });
  });

  it.each(["registry-generationless", "all-generationless", "legacy-missing-marker", "marker-generationless", "generation-mismatch"] as const)("does not certify unrelated benchmark recovery (%s)", async (kind) => {
    useCanaryClock();
    const { db, sqlite } = fixtures.open();
    const legacy = ["registry-generationless", "all-generationless", "legacy-missing-marker"].includes(kind);
    for (const row of gbpCanaryCacheRows()) {
      const payload = JSON.parse(row.value);
      if (legacy && row.key === "risk_free_rates") delete payload.generationId;
      if (row.key !== "risk_free_rates") {
        if (kind === "legacy-missing-marker") continue;
        if (kind === "marker-generationless" || kind === "all-generationless") delete payload.generationId;
        if (kind === "generation-mismatch") payload.generationId = "another-publication";
      }
      seedCache(sqlite, row.key, JSON.stringify(payload), row.updatedAt);
    }
    const s = await runNow(db);
    const reason = legacy ? "benchmark-registry-generation-legacy" : kind === "marker-generationless" ? "benchmark-fresh-streak-generation-unavailable" : "benchmark-fresh-streak-generation-mismatch";
    for (const c of ["gbp", "usd"]) expect(findCheck(s, `yield-${c}-benchmark-current`)).toMatchObject({
      status: legacy ? "skipped" : "error", executionStatus: legacy ? "completed" : "failed",
      executionFailureReason: legacy ? null : reason, error: reason,
      metadata: legacy ? { generationId: null, consecutiveFreshRuns: null, reason } : { consecutiveFreshRuns: 2 },
    });
  });

  it.each([
    ["accepts live matching published", { latestPublishedRows: 368, latestGenerationPublishedRows: 368, generationCount: 2 },
      { status: "ok", severity: "info", metadata: expect.objectContaining({ rowCount: 368, latestPublishedRows: 368, latestGenerationPublishedRows: 368 }) }, true],
    ["errors unpublished rows", { rowCount: 377, latestPublishedRows: 368, latestGenerationPublishedRows: 368, unpublishedRows: 1, generationCount: 2 },
      { status: "error", severity: "error", error: "1 current DEX liquidity rows are not published", executionStatus: "completed" }, false],
    ["errors row count drift", { rowCount: 377, latestPublishedRows: 368, latestGenerationPublishedRows: 367, generationCount: 2 },
      { status: "error", severity: "error", error: "DEX latest-generation rows 367 differ from latest published generation 368", executionStatus: "completed",
        metadata: expect.objectContaining({ rowCount: 368, latestPublishedRows: 368, latestGenerationPublishedRows: 367 }) }, false],
  ] as const)("DEX publication check: %s", async (_l, opts, expected, worstOk) => {
    useCanaryClock();
    const db = healthyD1(opts), summary = await runNow(db);
    const q = db.getHistory().find(({ sql }) => sql.includes("canary-dex-current-summary"));
    expect(q?.sql).toBeDefined();
    expect(q?.sql).not.toContain("current_row_count");
    expect(findCheck(summary, "dex-liquidity-current-publication")).toMatchObject(expected);
    if (worstOk) expect(summary.worstStatus).toBe("ok");
  });

  it.each([null, "staged", "failed", "published"])("ignores generationless legacy DEX rows (%s)", async (state) => {
    const { db, sqlite } = fixtures.open();
    seedCurrentDexGeneration(sqlite);
    const insert = seedCurrentDexRows(sqlite);
    for (const id of ["buck-buck-assets", "euroe-membrane", "usnd-nerite", "usr-resolv"]) insert.run(id, NOW - 60, null, state);
    expect(findCheck(await runNow(db), "dex-liquidity-current-publication")).toMatchObject({
      status: "ok", severity: "info", executionStatus: "completed", executionFailureReason: null,
      metadata: { unpublishedRows: 0, rowCount: 2, latestPublishedRows: 2, latestPublishedExpectedRows: 2, latestGenerationPublishedRows: 2 },
    });
  });

  it.each([null, "staged", "failed"])("errors on generation-backed DEX rows (%s)", async (state) => {
    const { db, sqlite } = fixtures.open();
    seedCurrentDexGeneration(sqlite);
    sqlite.prepare("INSERT INTO dex_liquidity_publication_generations (generation_id, started_at, state, expected_row_count, created_at) VALUES ('candidate', ?, 'staged', 1, ?)").run(NOW, NOW);
    const insert = seedCurrentDexRows(sqlite);
    insert.run("legacy", NOW - 60, null, null);
    insert.run("unpublished", NOW, "candidate", state);
    expect(findCheck(await runNow(db), "dex-liquidity-current-publication")).toMatchObject({
      status: "error", severity: "error", executionStatus: "completed", executionFailureReason: null,
      error: "1 current DEX liquidity rows are not published",
      metadata: { unpublishedRows: 1, rowCount: 2, latestPublishedRows: 2, latestGenerationPublishedRows: null },
    });
  });

  it("checks the actual global identity only inside the published generation", async () => {
    const { db, sqlite } = fixtures.open();
    seedCurrentDexGeneration(sqlite);
    sqlite.prepare("INSERT INTO dex_liquidity_publication_generations (generation_id, started_at, state, expected_row_count, written_row_count, created_at) VALUES ('candidate', ?, 'staged', 2, 2, ?)").run(NOW, NOW);
    seedCurrentDexRows(sqlite, "replacement").run("__global__", NOW - 60, "older", "published");
    const check = async () => (await runNow(db)).results.filter(({ checkId }) => checkId.startsWith("dex-liquidity-"));
    expect(await check()).toMatchObject([{ status: "ok" }, { status: "degraded", metadata: { generationId: "current", currentRows: 2, globalRows: 0 } }]);
    sqlite.exec("DELETE FROM dex_liquidity WHERE stablecoin_id = '__global__'; UPDATE dex_liquidity SET stablecoin_id = '__global__' WHERE stablecoin_id = 'replacement'");
    expect(await check()).toMatchObject([{ status: "ok" }, { status: "ok", metadata: { globalRows: 1 } }]);
    sqlite.exec("DELETE FROM dex_liquidity");
    expect((await check())[1]).toMatchObject({ status: "degraded", metadata: { currentRows: 0, globalRows: 0 } });
    sqlite.exec("DELETE FROM dex_liquidity_publication_generations");
    expect((await check())[1]).toMatchObject({ status: "degraded", metadata: { generationId: null } });
  });

  it("degrades noisy invariants without aborting the rest of the run", async () => {
    useCanaryClock();
    const s = await runCanaryChecks(healthyD1({ fixture: "noisy", unpublishedRows: 3, globalRows: 0, stablecoinsActiveCount: 1 }), { observedAt: NOW, mode: "shadow" });
    expect(s).toMatchObject({ worstStatus: "error", errorCount: 4, degradedCount: 2 });
    expect(s.results.map((r) => [r.checkId, r.status])).toContainEqual(["dex-liquidity-current-publication", "error"]);
  });

  it("persists idempotently and selects the latest active checks in the requested mode", async () => {
    useCanaryClock();
    const { db, sqlite } = fixtures.open();
    await persistRun(db, NOW);
    const summary = await persistRun(db, NOW);
    const sorted = [...EXPECTED_CANARY_CHECK_IDS].sort();
    expect(sqlite.prepare("SELECT check_id, COUNT(*) AS count FROM worker_canary_runs GROUP BY check_id ORDER BY check_id").all())
      .toEqual(sorted.map((check_id) => ({ check_id, count: 1 })));
    await persistRun(db, NOW - 30);
    await runAndPersistCanaryChecks(db, { observedAt: NOW + 30, mode: "alert" });
    sqlite.exec(`INSERT INTO worker_canary_runs (id, check_id, idempotency_key, status, severity, observed_at, duration_ms, metadata_json, error, mode) VALUES ('retired', 'report-card-cache-methodology', 'retired', 'error', 'error', ${NOW + 40}, 1, '{}', 'retired', 'status')`);
    const status = await statusAt(db, NOW + 60);
    expect(Object.keys(status.checks).sort()).toEqual(sorted);
    expect(status).toMatchObject({ latestRunAt: NOW, totalChecks: summary.totalChecks, okCount: summary.okCount, errorCount: summary.errorCount, degradedCount: summary.degradedCount, staleCount: 0 });
    const alert = await loadCanaryStatus(db, NOW + 60, "alert");
    expect(alert.latestRunAt).toBe(NOW + 30);
    expect(Object.keys(alert.checks).sort()).toEqual(sorted);
  });

  it("batches all canary upserts into one call and waits out a D1 10-second resource window", async () => {
    useCanaryClock();
    const { db, sqlite } = fixtures.open(), realBatch = db.batch.bind(db);
    const spy = vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("D1_ERROR: Too many D1 requests consumed within a 10 second window")).mockImplementation((stmts) => realBatch(stmts));
    const pending = persistRun(db, NOW);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_500);
    await pending;
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]?.[0]).toHaveLength(EXPECTED_CANARY_CHECK_IDS.length);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM worker_canary_runs").get()).toEqual({ count: EXPECTED_CANARY_CHECK_IDS.length });
  });

  it("maps fresh persisted checks to healthy and either warning class to degraded", async () => {
    const { db, sqlite } = fixtures.open(), n = EXPECTED_CANARY_CHECK_IDS.length;
    insertCanaryRows(sqlite)(EXPECTED_CANARY_CHECK_IDS);
    expect((await statusAt(db, NOW + 60)).status).toBe("healthy");
    const upd = sqlite.prepare("UPDATE worker_canary_runs SET status = ? WHERE check_id = ?");
    for (const [next, exp] of [["degraded", "degraded"], ["error", "degraded"], ["ok", "healthy"]] as const) {
      upd.run(next, EXPECTED_CANARY_CHECK_IDS[0]);
      expect((await statusAt(db, NOW + 60)).status).toBe(exp);
    }
    sqlite.prepare("UPDATE worker_canary_runs SET metadata_json = '{}'").run();
    expect(await statusAt(db, NOW + 60)).toMatchObject({ status: "degraded", unknownExecutionCount: n });
  });

  it("requires every active ID and fresh usable observations rather than just the returned count", async () => {
    const { db, sqlite } = fixtures.open(), seed = insertCanaryRows(sqlite), first = EXPECTED_CANARY_CHECK_IDS[0];
    expect(await statusAt(db, NOW)).toMatchObject({ status: "unknown", missingCheckIds: expect.arrayContaining(EXPECTED_CANARY_CHECK_IDS) });
    seed([first]);
    expect(await statusAt(db, NOW)).toMatchObject({ status: "degraded", totalChecks: 1, presentCheckIds: [first], missingCheckIds: EXPECTED_CANARY_CHECK_IDS.slice(1) });
    seed(EXPECTED_CANARY_CHECK_IDS.slice(1));
    expect((await statusAt(db, NOW + 7_200)).status).toBe("healthy");
    sqlite.prepare("UPDATE worker_canary_runs SET observed_at = ? WHERE check_id = ?").run(NOW - 1, first);
    expect(await statusAt(db, NOW + 7_200)).toMatchObject({ status: "stale", staleCount: 1 });
    sqlite.prepare("UPDATE worker_canary_runs SET observed_at = ?, status = 'skipped' WHERE check_id = ?").run(NOW, first);
    expect((await statusAt(db, NOW)).status).toBe("degraded");
    sqlite.prepare("UPDATE worker_canary_runs SET check_id = 'retired' WHERE check_id = ?").run(first);
    expect(await statusAt(db, NOW)).toMatchObject({ status: "degraded", missingCheckIds: [first] });
  });

  it("resolves the latest row per active check with a bounded index seek", async () => {
    const db = mockD1([{ match: "WITH active(check_id)", rows: [] }]);
    await statusAt(db, NOW);
    const q = db.getHistory()[0];
    expect(q.sql).not.toContain("GROUP BY");
    expect(q.sql).toContain("CROSS JOIN worker_canary_runs r");
    expect(q.binds.slice(0, EXPECTED_CANARY_CHECK_IDS.length)).toEqual(EXPECTED_CANARY_CHECK_IDS);
    expect(q.binds).toHaveLength(EXPECTED_CANARY_CHECK_IDS.length + 2);
  });

  it("rejects materially future observation clocks without discarding hard findings", async () => {
    useCanaryClock();
    const { db } = fixtures.open();
    await persistRun(db, NOW + 86_400);
    expect(await statusAt(db, NOW)).toMatchObject({ status: "stale", staleCount: EXPECTED_CANARY_CHECK_IDS.length });
  });

  it("does not turn absent required aggregates into measured zero findings", async () => {
    const s = await runNow(mockD1([]));
    for (const id of ["blacklist-null-identity", "dex-liquidity-current-publication"]) expect(findCheck(s, id)).toMatchObject({ status: "error", executionStatus: "failed" });
  });

  it.each(["off", "shadow"] as const)("returns empty compatibility shape in %s mode without querying", async (mode) => {
    const db = mockD1([]);
    expect(await loadCanaryStatus(db, NOW + 60, mode)).toMatchObject({ checkedAt: NOW + 60, status: "unknown", latestRunAt: null, maxAgeSec: 7_200, totalChecks: 0, okCount: 0, degradedCount: 0, errorCount: 0, skippedCount: 0, staleCount: 0, checks: {} });
    expect(db.getHistory()).toHaveLength(0);
  });

  it("reports missing mandatory tables as canary errors without aborting sibling checks", async () => {
    useCanaryClock();
    expect(await runNow(healthyD1({ fixture: "missing-tables" }))).toMatchObject({ errorCount: 20, skippedCount: 0, degradedCount: 1, okCount: 8, worstStatus: "error" });
  });
});

describe("pricing canaries", () => {
  const PRICE_ID = "stablecoins-active-price-coverage", DEPEG_ID = "depeg-observation-coverage";
  const skippedRun = (offsetSec: number) => ({ started_at: NOW - offsetSec, status: "skipped_locked", metadata: JSON.stringify({ reason: "lease-locked" }) });
  const pricingDb = (rows: Record<string, unknown>[], publishedRows?: Record<string, unknown>[], cache = matchCacheLookup([], { allowUnused: true })) => mockD1([
    { match: "canary-stablecoins-pricing-runs", matchBinds: [2], rows },
    { match: "canary-stablecoins-published-runs", rows: publishedRows ?? [], allowUnused: !publishedRows },
    matchFirst("canary-dex-eligible-protocols", { eligible_rows: 15 }, { allowUnused: true }),
    cache, matchRows("INSERT INTO cache", [], { allowUnused: true }),
  ]);
  const pricingCheck = (id: string) => PRICING_CANARY_CHECKS.find(({ checkId }) => checkId === id)!;
  const runPricingCheck = async (checkId: string, rows: Record<string, unknown>[], publishedRows?: Record<string, unknown>[]) =>
    findCheck(await runNow(pricingDb(rows, publishedRows)), checkId);

  it("registers and runs the pricing roster's own definitions", async () => {
    expect(PRICING_CANARY_CHECKS.length).toBeGreaterThan(0);
    for (const check of PRICING_CANARY_CHECKS) expect(await runPricingCheck(check.checkId, stablecoinsRunRows())).toMatchObject({ status: "ok" });
  });

  it("grades the published priced cohort against the shared breadth share", async () => {
    expect(await runPricingCheck(PRICE_ID, stablecoinsRunRows())).toMatchObject({ status: "ok", severity: "info", metadata: { pricedActiveCount: ACTIVE_IDS.size, expectedActiveCount: ACTIVE_IDS.size } });
    expect(await runPricingCheck(PRICE_ID, stablecoinsRunRows({ missingIds: [...ACTIVE_IDS] }))).toMatchObject({ status: "error", severity: "error" });
    expect(await runPricingCheck(PRICE_ID, stablecoinsRunRows({ coverage: { pricedActiveCount: 1 } }))).toMatchObject({ status: "degraded", error: expect.stringContaining("do not add up") });
    // One of the b gaps is reviewed: it counts only from its review's expiry.
    const b = Math.ceil(ACTIVE_IDS.size * 0.05), { stablecoinId, expiresAt } = STABLECOIN_PRICE_GAP_REVIEWS[0]!;
    const unreviewed = [...ACTIVE_IDS].filter((id) => !STABLECOIN_PRICE_GAP_REVIEWS.some((r) => r.stablecoinId === id));
    const rows = stablecoinsRunRows({ startedAt: expiresAt - 900, missingIds: [stablecoinId, ...unreviewed.slice(1, b)] });
    const at = (now: number) => pricingCheck(PRICE_ID).run(pricingDb(rows), now, {});
    expect(await at(expiresAt - 1)).toMatchObject({ status: "ok", metadata: { missingPriceCount: b, breadthGapCount: b - 1, acknowledgedGapCount: 1, scheduledClosureGapCount: 0 } });
    expect(await at(expiresAt)).toMatchObject({ status: "degraded", severity: "warning", error: expect.stringContaining(`${b}/${ACTIVE_IDS.size} active`) });
    // Contradictory metadata cannot drop a genuine 2-generation b-gap cohort below breadth.
    const valid = stablecoinsRunRows({ missingIds: unreviewed.slice(0, b) });
    const parsed = JSON.parse(valid[0]!.metadata) as { activePriceCoverage: { missingActiveAssets: Array<{ currentPrice: number | null; consecutiveMissingGenerations: number | null }> } };
    expect(parsed.activePriceCoverage.missingActiveAssets.every((a) => a.consecutiveMissingGenerations === 2)).toBe(true);
    expect(await runPricingCheck(PRICE_ID, valid)).toMatchObject({ status: "degraded", metadata: { breadthGapCount: b } });
    parsed.activePriceCoverage.missingActiveAssets[0]!.currentPrice = 1;
    expect(await runPricingCheck(PRICE_ID, [{ ...valid[0]!, metadata: JSON.stringify(parsed) }])).toMatchObject({ executionFailureReason: "active-price-coverage-malformed" });
    const pubMismatch = stablecoinsRunRows({ missingIds: unreviewed.slice(0, b), publication: { complete: false, expectedActiveCount: ACTIVE_IDS.size, presentActiveCount: ACTIVE_IDS.size - 1, waivedActiveCount: 0, missingActiveIds: [unreviewed[0]!], waivedActiveIds: [], expiredWaiverIds: [] } });
    expect(await runPricingCheck(PRICE_ID, pubMismatch)).toMatchObject({ executionFailureReason: "active-price-publication-malformed" });
  });

  it.each([
    ["compacted", { sizeGuardEvidenceDropped: true }, { executionFailureReason: "active-price-coverage-evidence-dropped" }],
    ["malformed", { coverage: { missingActiveAssets: null } }, { executionFailureReason: "active-price-coverage-malformed" }],
    ["contradictory publication", { missingIds: [...ACTIVE_IDS].slice(0, 19), publication: { complete: true, expectedActiveCount: ACTIVE_IDS.size, presentActiveCount: ACTIVE_IDS.size, waivedActiveCount: 0, missingActiveIds: [[...ACTIVE_IDS][0]!], waivedActiveIds: [], expiredWaiverIds: [] } }, { executionFailureReason: "active-price-publication-malformed" }],
    ["unreported", { includeCoverage: false }, { status: "error", executionStatus: "failed", executionFailureReason: "active-price-coverage-unreported" }],
    ["future", { startedAt: NOW + 86400 }, { executionFailureReason: "sync-stablecoins-run-future-timestamp", metadata: { runAgeSec: null } }],
    ["aged", { startedAt: NOW - 3_600 }, { status: "error", executionStatus: "failed", executionFailureReason: "sync-stablecoins-run-stale", metadata: { runAgeSec: 3_600, maxAgeSec: 1_800 } }],
  ] as const)("fails closed on %s pricing coverage", async (_l, opts, expected) => { expect(await runPricingCheck(PRICE_ID, stablecoinsRunRows(opts))).toMatchObject(expected); });

  it("degrades when the depeg observation cohort shrinks against the previous generation", async () => {
    expect(await runPricingCheck(DEPEG_ID, stablecoinsRunRows())).toMatchObject({ status: "ok", metadata: { observedCount: ACTIVE_IDS.size, unavailableCount: 0 } });
    const esc = await runPricingCheck(DEPEG_ID, [...stablecoinsRunRows({ unavailableCount: 5, reasonCounts: { "primary-unusable": 2, "non-authoritative-reference": 3 } }), ...stablecoinsRunRows({ unavailableCount: 2, reasonCounts: { "primary-unusable": 2 }, startedAt: NOW - 960 })]);
    expect(esc).toMatchObject({ status: "degraded", severity: "warning", metadata: { baselineAvailable: true, unavailableDelta: 3, reasonDelta: { "non-authoritative-reference": 3 } }, error: expect.stringMatching(/unavailable 2 -> 5.*non-authoritative-reference\+3/) });
    expect(await runPricingCheck(DEPEG_ID, stablecoinsRunRows({ unavailableCount: 2 }))).toMatchObject({ status: "ok", metadata: { baselineAvailable: false, unavailableCount: 2 } });
  });

  it.each([true, false])("rejects inconsistent pricing census totals (current=%s)", async (current) => {
    const { reviewedAt: now } = DEPEG_NO_PARITY_QUOTE_REVIEWS.find(({ stablecoinId }) => stablecoinId === "susd-solayer")!;
    const row = (offset: number, valid: boolean) => ({ started_at: now - offset, status: "ok", metadata: JSON.stringify({
      cacheWriteMode: "published", quality: { depegObservation: { ...HEALTHY_CENSUS, evaluatedAt: now - offset,
        observedCount: valid ? 99 : 100, unavailableCount: 1, reasonCounts: { "primary-unusable": 1 }, unavailableAssets: [
          { id: "susd-solayer", reason: "primary-unusable", reviewedNominalReference: false, observedNonParityProtocolRedeem: valid ? undefined : true },
        ] } },
    }) });
    const check = pricingCheck(DEPEG_ID);
    const result = await check.run(pricingDb([row(60, !current), row(960, current)]), now, {});
    expect(result).toMatchObject(current ? { executionStatus: "failed", executionFailureReason: "depeg-observation-census-invalid" } : { status: "ok", metadata: { baselineAvailable: false, actionableUnavailableCount: 1 } });
    if (current) expect(result.metadata).not.toHaveProperty("acknowledgedUnavailableIds");
  });

  it.each([true, false])("grades cohort growth by actionability (nominal=%s)", async (nominal) => {
    const gap = (id: string, reviewedNominalReference: boolean) => ({ id, reviewedNominalReference, reason: "primary-unusable" });
    expect(await runPricingCheck(DEPEG_ID, [
      ...stablecoinsRunRows({ unavailableCount: 2, reasonCounts: { "primary-unusable": 2 }, unavailableAssets: [gap("old", false), gap("new", nominal)] }),
      ...stablecoinsRunRows({ startedAt: NOW - 960, unavailableCount: 1, reasonCounts: { "primary-unusable": 1 }, unavailableAssets: [gap("old", false)] }),
    ])).toMatchObject({ status: nominal ? "ok" : "degraded", metadata: {
      unavailableCount: 2, acknowledgedUnavailableCount: nominal ? 1 : 0,
      actionableUnavailableCount: nominal ? 1 : 2, actionableUnavailableIds: nominal ? ["old"] : ["old", "new"],
    } });
  });

  it("grades the last published generation when newer attempts did not publish", async () => {
    const pub = stablecoinsRunRows({ startedAt: NOW - 960 })[0]!;
    const abandoned = { started_at: NOW - 300, status: "error", metadata: JSON.stringify({ reason: "stale-slot-reconciled", failureCategory: "platform-abandoned", childDisposition: "abandoned" }) };
    for (const id of [PRICE_ID, DEPEG_ID]) expect(await runPricingCheck(id, [skippedRun(60), abandoned], [pub])).toMatchObject({ status: "ok", metadata: { runStartedAt: NOW - 960, runStatus: "ok", runAgeSec: 960 } });
    expect(await runPricingCheck(PRICE_ID, [skippedRun(60)], [])).toMatchObject({ status: "error", executionStatus: "failed", executionFailureReason: "sync-stablecoins-run-unavailable", metadata: { runStartedAt: NOW - 60, runStatus: "skipped_locked", runAgeSec: 60 } });
    const cur = stablecoinsRunRows({ unavailableCount: 2, reasonCounts: { "primary-unusable": 2 }, startedAt: NOW - 60 })[0]!;
    expect(await runPricingCheck(DEPEG_ID, [cur, skippedRun(120)], [cur, pub])).toMatchObject({ status: "degraded", metadata: { baselineAvailable: true, unavailableDelta: 2, runStartedAt: NOW - 60 } });
  });

  it("reports a held or failed depeg stage instead of healthy coverage", async () => {
    const reason = "depeg-open-event-limit-reached";
    const held = await runPricingCheck(DEPEG_ID, [{ started_at: NOW - 60, status: "degraded", metadata: JSON.stringify({
      cacheWriteMode: "published", quality: { reason, depegObservation: null, depegObservationUnavailableReason: reason },
    }) }]);
    expect(held).toMatchObject({ status: "degraded", severity: "warning", error: expect.stringContaining(reason) });
    expect(await runPricingCheck(DEPEG_ID, stablecoinsRunRows({ includeCensus: false }))).toMatchObject({ status: "error", executionStatus: "failed", executionFailureReason: "depeg-observation-unreported" });
  });

  const two = (o: Parameters<typeof stablecoinsRunRows>[0], a = NOW - 60, b = NOW - 960) =>
    [a, b].flatMap(startedAt => stablecoinsRunRows({ ...o, startedAt }));

  it("requires an exact, current environment block review", async () => {
    const blocked = py(8, 0, { blocked: true, blockedStatus: 403, blockedStatuses: [403], status: "blocked", consecutiveBlocked: 8, blockedAgeSec: 7200 });
    const rows = (binance: unknown, at: number, kraken?: unknown) => two({ pricingYield: { providers: { binance, kraken } } }, at - 60, at - 960);
    const early = await runPricingCheck("pricing-provider-zero-yield", rows(blocked, NOW, py(30, 10, { attempted: null })));
    expect(early?.error).toMatch(/binance blocked.*kraken resolved 10\/30/);
    const authored = PRICING_PROVIDER_KNOWN_OUTAGES.find(r => r.provider === "binance");
    if (authored && authored.reviewedAt > NOW) expect(early?.metadata?.invalidKnownOutages).toContain("binance");
    const zeroYield = pricingCheck("pricing-provider-zero-yield");
    const fixture = (entry: unknown, expiresAt = NOW + 1, reviewedAt = NOW - 60, blockedStatuses: readonly number[] = [403, 451]) => zeroYield.run(pricingDb(rows(entry, NOW)), NOW, { pricingProviderKnownOutages: [{
      provider: "binance", blockedStatuses: blockedStatuses as [number, ...number[]], owner: "ops", reason: "fixture", sources: ["https://example.org"], reviewedAt, expiresAt,
    }] });
    const hosts = (...statuses: number[]) => ({ ...blocked, blockedStatus: statuses.length === 1 ? statuses[0] : undefined, blockedStatuses: statuses });
    for (const entry of [blocked, hosts(451), hosts(403, 451), hosts(451, 403, 451)])
      expect(await fixture(entry)).toMatchObject({ status: "ok", metadata: { acknowledgedProviders: ["binance"] } });
    for (const entry of [py(8, 0), py(8, 3), { ...blocked, blockedStatus: 451 }, { ...blocked, blockedStatus: undefined }, { ...blocked, resolved: 3 },
      { ...blocked, blockedStatuses: undefined }, { ...blocked, blockedStatuses: null }, { ...blocked, blockedStatuses: [] }, { ...blocked, blockedStatuses: [403, 451] },
      { ...hosts(403, 451), blocked: undefined }, { ...hosts(403, 451), resolved: 3 }, { ...hosts(403, 451), blockedStatuses: [403, "451"] },
      hosts(429), hosts(503), hosts(200, 403), hosts(403, 500), hosts(403, 429, 451)])
      expect((await fixture(entry)).status).toBe("degraded");
    // A present scalar that cannot be read is contradictory evidence, not an absent one.
    for (const blockedStatus of ["500", "403", "", -1, 1.5, {}, false]) {
      const malformed = await fixture({ ...hosts(403, 451), blockedStatus });
      expect(malformed, JSON.stringify(blockedStatus)).toMatchObject({ status: "degraded", metadata: { providers: { binance: { blockedStatusMalformed: true } } } });
      expect(malformed.metadata).not.toHaveProperty("acknowledgedProviders");
    }
    for (const status of ["ok", "zero", "partial", "BLOCKED", undefined])
      expect((await fixture({ ...hosts(403, 451), status })).status, String(status)).toBe("degraded");
    for (const [label, entry] of [
      ["blocked hosts marked not-run", { ...hosts(403, 451), status: "not-run" }],
      ["blocked hosts with malformed scalar marked not-run", { ...hosts(403, 451), status: "not-run", blockedStatus: "500" }],
      ["attempted work marked not-run", { configured: 8, attempted: 8, resolved: 0, status: "not-run" }],
      ["resolved work marked not-run", { configured: 8, attempted: 0, resolved: 2, status: "not-run" }],
      ["malformed blockedStatuses marked not-run", { configured: 8, attempted: 0, resolved: 0, status: "not-run", blockedStatuses: ["403"] }],
    ] as const) {
      const badNotRun = await fixture(entry);
      expect(badNotRun, label).toMatchObject({ status: "degraded", metadata: { providers: { binance: { malformedNotRun: true } } } });
      expect(badNotRun.metadata, label).not.toHaveProperty("acknowledgedProviders");
    }
    // Missing or non-integer counters on not-run rows alongside healthy siblings must still degrade and preserve an active watermark.
    const binanceOutageCtx = { pricingProviderKnownOutages: [{
      provider: "binance" as const, blockedStatuses: [403, 451] as [number, ...number[]], owner: "ops", reason: "fixture",
      sources: ["https://example.org"], reviewedAt: NOW - 60, expiresAt: NOW + 1,
    }] };
    for (const [label, entry] of [
      ["omitted attempted on blocked not-run", { configured: 8, resolved: 0, status: "not-run", blocked: true, blockedStatuses: [403, 451] }],
      ["string attempted on blocked not-run", { configured: 8, attempted: "8", resolved: 0, status: "not-run", blocked: true, blockedStatuses: [403, 451] }],
    ] as const) {
      for (const generations of [1, 2] as const) {
        const curRow = stablecoinsRunRows({ startedAt: NOW - 60, pricingYield: { providers: { ...YIELD_OK.providers, binance: entry } } })[0]!;
        const prevRow = stablecoinsRunRows({ startedAt: NOW - 960, pricingYield: { providers: { ...YIELD_OK.providers, ...(generations === 2 ? { binance: entry } : {}) } } })[0]!;
        const db = pricingDb([curRow, prevRow], undefined,
          matchCacheLookup([cacheRow("canary:pricing-provider-yield:v1", { version: 1, providers: { binance: { baseline: 8, active: true } } })]));
        const outcome = await zeroYield.run(db, NOW, binanceOutageCtx);
        expect(outcome, `${label} (${generations}g)`).toMatchObject({
          status: "degraded",
          metadata: { providers: { binance: { malformedNotRun: true, countersMalformed: true } } },
        });
        expect(outcome.metadata, `${label} (${generations}g)`).not.toHaveProperty("acknowledgedProviders");
        const watermarkWrite = db.getHistory().find((h) => h.sql.includes("INSERT INTO cache"));
        const writtenProviders = watermarkWrite
          ? (JSON.parse(String(watermarkWrite.binds[1])) as { providers: Record<string, { baseline: number; active: boolean }> }).providers
          : { binance: { baseline: 8, active: true } };
        expect(writtenProviders.binance, `${label} (${generations}g) watermark preserved`).toEqual({ baseline: 8, active: true });
      }
    }
    // A malformed prior row must not count as a prior zero/half generation toward a single-generation current zero or reviewed block.
    for (const [label, curEntry] of [
      ["unreviewed 0/8 after null prior", py(8, 0, { status: "zero" })],
      ["reviewed block after null prior", hosts(403, 451)],
    ] as const) {
      const curRow = stablecoinsRunRows({ startedAt: NOW - 60, pricingYield: { providers: { ...YIELD_OK.providers, binance: curEntry } } })[0]!;
      const prevRow = stablecoinsRunRows({ startedAt: NOW - 960, pricingYield: { providers: { ...YIELD_OK.providers, binance: null } } })[0]!;
      const db = pricingDb([curRow, prevRow]);
      const outcome = await zeroYield.run(db, NOW, binanceOutageCtx);
      expect(outcome.status, label).toBe("ok");
      expect(outcome.metadata, label).not.toHaveProperty("acknowledgedProviders");
      const wmWrite = db.getHistory().find((h) => h.sql.includes("INSERT INTO cache"));
      const written = wmWrite ? (JSON.parse(String(wmWrite.binds[1])) as { providers: Record<string, { baseline: number; active: boolean }> }).providers : {};
      expect(written.binance?.active ?? false, `${label} watermark inactive`).toBe(false);
    }
    // Coherent fallback skip (no work attempted, no block metadata) stays healthy without being acknowledged.
    const coherentSkip = await fixture({ configured: 8, attempted: 0, resolved: 0, status: "not-run" });
    expect(coherentSkip.status).toBe("ok");
    expect(coherentSkip.metadata).not.toHaveProperty("acknowledgedProviders");
    expect(await fixture({ ...hosts(403, 451), blockedStatus: null, status: "blocked" })).toMatchObject({ status: "ok", metadata: { acknowledgedProviders: ["binance"] } });
    expect((await fixture(hosts(403), undefined, undefined, [403])).status).toBe("ok");
    expect(await fixture(hosts(403, 451), undefined, undefined, [403])).toMatchObject({
      status: "degraded", error: expect.stringContaining("statuses=403/451"), metadata: { providers: { binance: { blockedStatus: null, blockedStatuses: [403, 451] } } } });
    expect((await fixture({ ...blocked, blockedStatus: undefined, blockedStatuses: undefined })).error).toContain("statuses=unknown");
    for (const reviewed of [[], [451, 403], [403, 403], [399, 403], [403, 500], [403.5], [NaN]])
      expect(await fixture(blocked, undefined, undefined, reviewed)).toMatchObject({ status: "degraded", metadata: { invalidKnownOutages: ["binance"] } });
    expect(await fixture(blocked, NOW)).toMatchObject({ status: "degraded", metadata: { expiredKnownOutages: ["binance"] } });
    expect(await fixture(blocked, NOW + 3600, NOW + 60)).toMatchObject({ status: "degraded", metadata: { invalidKnownOutages: ["binance"] } });
    if (authored) {
      expect(authored.blockedStatuses).toEqual([403, 451]);
      for (const entry of [blocked, hosts(451), hosts(403, 451)])
        expect(await zeroYield.run(pricingDb(rows(entry, authored.reviewedAt)), authored.reviewedAt, {})).toMatchObject({ status: "ok", metadata: { acknowledgedProviders: ["binance"] } });
      expect((await zeroYield.run(pricingDb(rows({ ...blocked, blockedStatus: undefined }, authored.reviewedAt)), authored.reviewedAt, {})).status).toBe("degraded");
    }
  });

  it("names DexScreener error classes on a sustained zero yield", async () => {
    const rows = two({ pricingYield: { providers: { "dexscreener-exact": py(2, 0, { status: "zero", errorClasses: ["http-error", "timeout"] }) } } });
    expect(await runPricingCheck("pricing-provider-zero-yield", rows)).toMatchObject({ status: "degraded",
      error: "dexscreener-exact resolved 0/2 across 2 published generations (errors: http-error, timeout)" });
  });

  it.each([false, true])("clears the DexScreener latch only for confirmed idle work (%s)", async confirmedNoWork => {
    const key = "dexscreener-exact", providers = { [key]: { baseline: 3, active: true } };
    const db = pricingDb(two({ pricingYield: { providers: { [key]: py(0, 0, { status: "not-run", confirmedNoWork }) } } }), undefined,
      matchCacheLookup([cacheRow("canary:pricing-provider-yield:v1", { version: 1, providers })]));
    expect((await pricingCheck("pricing-provider-zero-yield").run(db, NOW, {})).status).toBe("ok");
    expect(db.getHistory().some(h => h.sql.includes("INSERT INTO cache"))).toBe(confirmedNoWork);
  });

  it("treats a zero of zero configured work as idle, unlatching it without counting it as a prior zero", async () => {
    const key = "dexscreener-exact", check = pricingCheck("pricing-provider-zero-yield");
    const idle = py(0, 0, { attempted: 1, status: "zero", errorClasses: ["circuit-open"] });
    const run = (rows: Record<string, unknown>[], active: boolean) => {
      const db = pricingDb(rows, undefined, matchCacheLookup([cacheRow("canary:pricing-provider-yield:v1", { version: 1, providers: { [key]: { baseline: 3, active } } })]));
      return check.run(db, NOW, {}).then((outcome) => ({ outcome, write: db.getHistory().find((h) => h.sql.includes("INSERT INTO cache")) }));
    };
    const cleared = await run(two({ pricingYield: { providers: { [key]: idle } } }), true);
    expect(cleared.outcome).toMatchObject({ status: "ok", metadata: { providers: { [key]: { noUnacknowledgedWork: true, errorClasses: ["circuit-open"] } } } });
    expect(JSON.parse(String(cleared.write!.binds[1])).providers[key]).toEqual({ baseline: 3, active: false });
    const row = (entry: unknown, startedAt: number) => stablecoinsRunRows({ startedAt, pricingYield: { providers: { [key]: entry } } })[0]!;
    expect((await run([row(py(2, 0, { status: "zero" }), NOW - 60), row(idle, NOW - 960)], false)).outcome.status).toBe("ok");
    // Block evidence, readable or not, contradicts "nothing to do", so the latch stays.
    const blockEvidence = [
      { blocked: true }, { status: "blocked" }, { blockedStatus: 403 }, { blockedStatus: "403" },
      { blockedStatuses: [403] }, { blockedStatuses: [] }, { consecutiveBlocked: 3 },
      { consecutiveBlocked: "3" }, { blockedAgeSec: 60 }, { blockedAgeSec: "60" },
    ];
    for (const entry of [...blockEvidence.map((extra) => ({ ...idle, ...extra })), { ...idle, resolved: "0" }, py(2, 0, { status: "zero" })])
      expect((await run(two({ pricingYield: { providers: { [key]: entry } } }), true)).outcome.status, JSON.stringify(entry)).toBe("degraded");
  });

  it("expires an idle provider high-water mark after seven days but never an active latch", async () => {
    const day = 86_400, check = pricingCheck("pricing-provider-zero-yield");
    const run = async (kraken: Record<string, unknown>, resolved: number) => {
      const db = pricingDb(two({ pricingYield: { providers: { kraken: py(30, resolved) } } }), undefined,
        matchCacheLookup([cacheRow("canary:pricing-provider-yield:v1", { version: 1, providers: { kraken } })]));
      const outcome = await check.run(db, NOW, {});
      const write = db.getHistory().find((h) => h.sql.includes("INSERT INTO cache"));
      return { outcome, saved: write ? JSON.parse(String(write.binds[1])).providers.kraken : null };
    };
    expect((await run({ baseline: 30, active: false, observedAt: NOW - 7 * day - 1 }, 20)).saved).toEqual({ baseline: 20, active: false, observedAt: NOW });
    expect((await run({ baseline: 30, active: false, observedAt: NOW - 7 * day }, 20)).saved).toBeNull();
    // Entries written before expiry existed start their clock now instead of expiring at once.
    expect((await run({ baseline: 30, active: false }, 20)).saved).toEqual({ baseline: 30, active: false, observedAt: NOW });
    expect(await run({ baseline: 30, active: true, observedAt: NOW - 30 * day }, 0)).toMatchObject({ outcome: { status: "degraded" }, saved: null });
    for (const observedAt of [NOW + 60, -1, "1"])
      expect((await run({ baseline: 30, active: false, observedAt }, 20)).outcome).toMatchObject({ executionFailureReason: "pricing-watermark-malformed" });
  });

  /** `values` oldest first, one per hour, ending an hour before `end`. */
  const samples = (values: number[], end: number) => values.map((value, i) => ({ at: end - (values.length - i) * 3_600, value }));
  const rolling = (values: number[], active = false, end = NOW - 7_200) => ({ active, samples: samples(values, end) });

  it("compares only distinct v2 DEX generations without masking aggregate or AMM drops", async () => {
    const check = pricingCheck("pricing-dex-promotion-yield");
    const { dex } = YIELD_OK, key = "canary:pricing-dex-promotion-yield:v3";
    const bad = { ...dex, promotedAggregate: 0, promotedByProtocol: {}, priceChecksByProtocol: { ...dex.priceChecksByProtocol, "aerodrome-dex": 0 }, exclusionReasons: { outside_co_leg_budget: 12 } };
    const wm = { version: 1, total: rolling([32, 32, 32]), adapters: { "aerodrome-dex": rolling([3, 3, 3]) } };
    const pair = (d: unknown) => two({ pricingYield: { dex: d } }, NOW - 60, NOW - 3700);
    const run = (rows: ReturnType<typeof pair>, state?: unknown) => check.run(pricingDb(rows, undefined,
      state ? matchCacheLookup([cacheRow(key, state)]) : undefined), NOW, {});
    const legacy = pair({ ...dex, dexYieldVersion: undefined, promotedAggregate: 99 });
    const db = pricingDb(legacy);
    expect(await check.run(db, NOW, {})).toMatchObject({ status: "ok", metadata: { rolloutPending: true } });
    expect(db.getHistory().some(h => h.binds.includes(key))).toBe(false);
    expect((await run([pair(dex)[0]!, legacy[1]!])).metadata).toMatchObject({ priorTotal: null, totalBaseline: 32 });
    expect(await run(pair(bad), wm)).toMatchObject({ status: "degraded", error: expect.stringMatching(/aerodrome-dex resolved 0.*outside_co_leg_budget\(12\)/) });
    expect((await run(pair(bad), { ...wm, adapters: { "aero-dex": wm.adapters["aerodrome-dex"] } })).error).toContain("aero-dex resolved 0");
    const timed = (a: number | null, b: number | null) => run([a, b].map((dexGenerationAt, i) => pair({ ...bad, dexGenerationAt })[i]!), wm);
    expect((await timed(NOW - 1800, NOW - 5400)).status).toBe("degraded");
    const noPrior = { status: "ok", metadata: { priorHourlyRunStartedAt: null } };
    for (const [a, b] of [[1, 1], [null, null], [null, 1], [1, null]] as const) expect(await timed(a, b)).toMatchObject(noPrior);
    expect(await run(two({ pricingYield: { dex: bad } }), wm)).toMatchObject(noPrior);
    expect((await run(pair({ ...bad, promotedAggregate: 10 }))).status).toBe("ok");
    expect((await run(pair({ ...dex, promotedAggregate: 0, priceChecksByProtocol: {}, ammCandidateCount: 39, ammResolvedCount: 20 }), { version: 1, total: rolling([60, 60]), adapters: {} })).error).toContain("collapsed");
  });

  it("judges DEX yield against a bounded median that outliers, flaky adapters and old levels cannot poison", async () => {
    const check = pricingCheck("pricing-dex-promotion-yield"), key = "canary:pricing-dex-promotion-yield:v3";
    const at = (promotedAggregate: number, pancake: number, generation: number, exclusionReasons: Record<string, number> = {}) => ({ pricingYield: { dex: {
      dexYieldVersion: 2, promotedAggregate, promotedByProtocol: {}, priceChecksByProtocol: { "pancakeswap-dex": pancake }, exclusionReasons, dexGenerationAt: generation } } });
    const run = async (state: { total: unknown; adapters?: Record<string, unknown> }, cur: [number, number], prev: [number, number], reasons?: Record<string, number>) => {
      const db = pricingDb([...stablecoinsRunRows({ startedAt: NOW - 60, ...at(...cur, NOW - 1_800, reasons) }), ...stablecoinsRunRows({ startedAt: NOW - 3_700, ...at(...prev, NOW - 5_400) })], undefined,
        matchCacheLookup([cacheRow(key, { version: 1, adapters: {}, ...state })]));
      const outcome = await check.run(db, NOW, {});
      const write = db.getHistory().find((h) => h.sql.includes("INSERT INTO cache"));
      return { outcome, saved: write ? JSON.parse(String(write.binds[1])) as { total: RollingBaseline; adapters: Record<string, RollingBaseline> } : null };
    };
    // A single 88 among 40s used to latch every later 40 as a collapse.
    expect((await run({ total: rolling([40, 88, 40, 40]) }, [40, 0], [40, 0])).outcome).toMatchObject({ status: "ok", metadata: { totalBaseline: 40 } });
    // Routinely empty (including an even split) is flaky; usually populated is an outage.
    for (const [history, status] of [[[0, 2, 0, 0], "ok"], [[2, 0, 3, 0], "ok"], [[2, 3, 2, 0], "degraded"]] as const)
      expect((await run({ total: rolling([40]), adapters: { "pancakeswap-dex": rolling([...history]) } }, [40, 0], [40, 0])).outcome.status, history.join()).toBe(status);
    // An active loss keeps its frozen window however old; an idle one re-anchors after seven days.
    const old = NOW - 9 * 86_400;
    const latched = await run({ total: rolling([60, 60], true, old) }, [10, 1], [10, 1]);
    expect(latched.outcome.error).toContain("(11 vs baseline 60)");
    expect(latched.saved!.total).toEqual(rolling([60, 60], true, old));
    expect((await run({ total: rolling([60, 60], false, old) }, [10, 1], [10, 1])).outcome).toMatchObject({ status: "ok", metadata: { totalBaseline: 11 } });
    // The window averages intra-bucket healthy runs and keeps 28 six-hour buckets for seven days.
    const bucketed = Array.from({ length: 29 }, (_, i) => ({ at: NOW - 1_800 - (28 - i) * 21_600, value: 40 }));
    const full = await run({ total: { active: false, samples: bucketed.slice(0, 28) } }, [44, 1], [40, 1]);
    expect(full.saved!.total.samples).toEqual([...bucketed.slice(1, 28), { at: NOW - 1_800, value: 45 }]);
    expect((await run({ total: { active: false, samples: [bucketed[27], { at: NOW - 5_400, value: 41 }] } }, [44, 1], [40, 1])).saved!.total.samples)
      .toEqual([bucketed[27], { at: NOW - 1_800, value: 43, sum: 86, count: 2 }]);
    const seen = { active: false, samples: [{ at: NOW - 1_800, value: 40 }] };
    expect((await run({ total: seen }, [44, 1], [40, 1])).saved!.total).toEqual(seen);
    // Reject future DEX generation timestamps before evaluating or mutating baselines.
    const futureDb = pricingDb(stablecoinsRunRows({ startedAt: NOW - 60, ...at(40, 0, NOW + 600) }), undefined,
      matchCacheLookup([cacheRow(key, { version: 1, total: rolling([60, 60], true), adapters: {} })]));
    expect(await check.run(futureDb, NOW, {})).toMatchObject({ executionFailureReason: "pricing-dex-generation-future-timestamp" });
    expect(futureDb.getHistory().some((h) => h.sql.includes("INSERT INTO cache"))).toBe(false);
    // Migrate an active legacy v2 baseline when v3 is absent so deploy never falsely clears an outage.
    const legacyDb = pricingDb([...stablecoinsRunRows({ startedAt: NOW - 60, ...at(20, 0, NOW - 1_800) }), ...stablecoinsRunRows({ startedAt: NOW - 3_700, ...at(20, 0, NOW - 5_400) })], undefined,
      matchCacheLookup([cacheRow("canary:pricing-dex-promotion-yield:v2", { version: 1, checkedAt: NOW - 900, total: { baseline: 80, active: true }, adapters: { "pancakeswap-dex": { baseline: 12, active: true } } })]));
    expect(await check.run(legacyDb, NOW, {})).toMatchObject({ status: "degraded", error: expect.stringMatching(/20 vs baseline 80.*pancakeswap-dex resolved 0/) });
    // Active zero-baseline legacy v2 total must stay degraded across polls even with a single zero generation.
    const zeroGenRow = stablecoinsRunRows({ startedAt: NOW - 60, ...at(0, 0, NOW - 1_800) });
    const legacyZeroDb1 = pricingDb(zeroGenRow, undefined,
      matchCacheLookup([cacheRow("canary:pricing-dex-promotion-yield:v2", { version: 1, checkedAt: NOW - 900, total: { baseline: 0, active: true }, adapters: {} })]));
    const legacyZero1 = await check.run(legacyZeroDb1, NOW, {});
    expect(legacyZero1).toMatchObject({ status: "degraded", error: expect.stringContaining("collapsed (0 vs baseline 0)") });
    const savedZeroV3 = JSON.parse(String(legacyZeroDb1.getHistory().find((h) => h.sql.includes("INSERT INTO cache"))!.binds[1])) as { total: RollingBaseline };
    expect(savedZeroV3.total).toEqual({ samples: [], active: true });
    const legacyZeroDb2 = pricingDb(zeroGenRow, undefined, matchCacheLookup([cacheRow(key, savedZeroV3)]));
    expect(await check.run(legacyZeroDb2, NOW + 300, {})).toMatchObject({ status: "degraded", error: expect.stringContaining("collapsed (0 vs baseline 0)") });
    const named = (reasons: Record<string, number>) => run({ total: rolling([60, 60]) }, [10, 1], [10, 1], reasons).then(({ outcome }) => outcome.metadata?.dominantExclusionReason);
    expect(await named({ "unsupported-derivation": 900, timeout: 2, "primary-age": 5 })).toBe("primary-age(5)");
    expect(await named({ "unsupported-derivation": 900, timeout: 0 })).toBe("unsupported-derivation(900)");
    expect(await named({ "unsupported-derivation": 900, "runtime-deadline-exceeded": 1 })).toBe("runtime-deadline-exceeded(1)");
  });

  it("raises DEX losses that land on the first comparison or on a thin adapter window", async () => {
    const check = pricingCheck("pricing-dex-promotion-yield"), key = "canary:pricing-dex-promotion-yield:v3", pancake = "pancakeswap-dex";
    type State = { total: RollingBaseline; adapters: Record<string, RollingBaseline> };
    /** One hourly run; each count is [promoted, pancake], for this DEX generation and the one before it. */
    const run = async (at: number, state: State | null, cur: [number, number], prev: [number, number]) => {
      const row = ([promotedAggregate, count]: [number, number], startedAt: number) => stablecoinsRunRows({ startedAt, pricingYield: { dex: {
        dexYieldVersion: 2, promotedAggregate, promotedByProtocol: { [pancake]: count }, priceChecksByProtocol: {}, exclusionReasons: {}, dexGenerationAt: startedAt - 600 } } });
      const db = pricingDb([...row(cur, at - 60), ...row(prev, at - 3_660)], undefined,
        state ? matchCacheLookup([cacheRow(key, { version: 1, ...state })]) : undefined);
      const outcome = await check.run(db, at, {});
      const write = db.getHistory().find((h) => h.sql.includes("INSERT INTO cache"));
      return { outcome, state: write ? JSON.parse(String(write.binds[1])) as State : state };
    };
    // 100 -> 40 -> 40 with no stored window.
    const first = await run(NOW, null, [40, 0], [100, 0]);
    expect(first.outcome).toMatchObject({ status: "ok", metadata: { totalBaseline: 100 } });
    expect(first.state!.total).toEqual({ active: false, samples: [{ at: NOW - 4_260, value: 100 }] });
    expect((await run(NOW + 3_600, first.state, [40, 0], [40, 0])).outcome).toMatchObject({ status: "degraded", error: expect.stringContaining("(40 vs baseline 100)") });
    // A usually populated adapter that empties: the first zero must not talk the canary out of the second.
    for (const history of [[3], [3, 3, 0]]) {
      const adapters = { [pancake]: rolling(history) };
      const zero = await run(NOW, { total: rolling([40]), adapters }, [40, 0], [40, 3]);
      expect(zero.outcome.status, history.join()).toBe("ok");
      expect(zero.state!.adapters[pancake]).toMatchObject({ active: false, pendingZeroBuckets: [{ at: NOW - 660, zeros: 1 }] });
      const again = await run(NOW + 3_600, zero.state, [40, 0], [40, 0]);
      expect(again.outcome, history.join()).toMatchObject({ status: "degraded", error: expect.stringContaining("pancakeswap-dex resolved 0 across 2 consecutive hourly generations") });
      expect(again.state!.adapters[pancake]!.active).toBe(true);
    }
    // An intermittent adapter ([3,0,0], [2,0,0,0], diurnal 9h/15h, or multi-day 24h/48h)
    // learns it is flaky once its unclipped zeros are recorded instead of re-paging every cycle.
    const replayPresence = (sequence: readonly number[], offsetHour = 0) => {
      let stored: AdapterPresenceBaseline | undefined;
      const activeHours: number[] = [];
      for (let h = 0; h < sequence.length; h++) {
        const at = NOW + offsetHour * 3_600 - (sequence.length - h) * 3_600;
        const curCount = sequence[h]!;
        const prevCount = h > 0 ? sequence[h - 1]! : sequence[0]!;
        const evaluated = evaluateAdapterPresence({
          stored,
          currentAt: at - 600,
          curCount,
          priorAt: at - 4_200,
          prevCount,
          nowSec: at,
        });
        stored = JSON.parse(JSON.stringify(evaluated.next)) as AdapterPresenceBaseline;
        if (evaluated.active) activeHours.push(h);
      }
      return activeHours;
    };
    for (const pattern of [[3, 0, 0], [2, 0, 0, 0]]) {
      const seq = Array.from({ length: 240 }, (_, h) => pattern[h % pattern.length]!);
      for (let offset = 0; offset < 6; offset++) {
        expect(replayPresence(seq, offset).length, `${pattern.join(",")} offset=${offset}h`).toBeLessThanOrEqual(2);
      }
    }
    for (const [label, onHours, periodHours, totalHours, quietFromHour] of [
      ["9h on / 15h off", 9, 24, 240, 48],
      ["12h on / 36h off", 12, 48, 480, 48],
      ["24h on / 48h off (60d)", 24, 72, 1_440, 144],
    ] as const) {
      const seq = Array.from({ length: totalHours }, (_, h) => (h % periodHours < onHours ? 3 : 0));
      for (let offset = 0; offset < 6; offset++) {
        expect(replayPresence(seq, offset).filter((h) => h >= quietFromHour), `${label} offset=${offset}h`).toEqual([]);
      }
    }
    // Isolated long outage + recovery + relapse must detect the relapse at every 6h bucket alignment
    // (including 84h, 142h, 143h, 144h outages with 3h recovery, and 168h outage with 96h recovery).
    for (const [label, outageHours, recoveryHours] of [
      ["7d outage + 96h recovery", 168, 96],
      ["84h outage + 3h recovery", 84, 3],
      ["142h outage + 3h recovery", 142, 3],
      ["143h outage + 3h recovery", 143, 3],
      ["144h outage + 3h recovery", 144, 3],
    ] as const) {
      const sequence = [
        ...Array<number>(168).fill(3),
        ...Array<number>(outageHours).fill(0),
        ...Array<number>(recoveryHours).fill(3),
        ...Array<number>(48).fill(0),
      ];
      const relapseStart = 168 + outageHours + recoveryHours;
      for (let offsetHour = 0; offsetHour < 6; offsetHour++) {
        const relapseDegraded = replayPresence(sequence, offsetHour).filter((h) => h >= relapseStart + 1);
        expect(relapseDegraded.length, `${label} offset=${offsetHour}h`).toBe(47);
      }
    }
    // Quarter-hourly (4 polls/hour) replay: a positive repeat poll on the final outage generation
    // must not clear stored.active early or suppress relapse detection on the next distinct generation.
    for (let offsetHour = 0; offsetHour < 6; offsetHour++) {
      const sequence = [
        ...Array<number>(168).fill(3),
        ...Array<number>(84).fill(0),
        ...Array<number>(3).fill(3),
        ...Array<number>(48).fill(0),
      ];
      const finalOutageGen = 168 + 84 - 1;
      const relapseStart = 168 + 84 + 3;
      let stored: AdapterPresenceBaseline | undefined;
      let relapseDegradedHours = 0;
      for (let h = 0; h < sequence.length; h++) {
        const genAt = NOW + offsetHour * 3_600 - (sequence.length - h) * 3_600 - 600;
        const priorAt = genAt - 3_600;
        let hourDegraded = false;
        for (let poll = 0; poll < 4; poll++) {
          const nowSec = genAt + 600 + poll * 900;
          const curCount = h === finalOutageGen && poll >= 1 ? 3 : sequence[h]!;
          const prevCount = h > 0 ? (h - 1 === finalOutageGen ? 3 : sequence[h - 1]!) : 3;
          const evaluated = evaluateAdapterPresence({ stored, currentAt: genAt, curCount, priorAt, prevCount, nowSec });
          stored = JSON.parse(JSON.stringify(evaluated.next)) as AdapterPresenceBaseline;
          if (poll === 0 && evaluated.active) hourDegraded = true;
        }
        if (h >= relapseStart + 1 && hourDegraded) relapseDegradedHours++;
      }
      expect(relapseDegradedHours, `4-poll/h repeat-poll recovery offset=${offsetHour}h`).toBe(47);
    }
    // End-to-end canary check persistence for intermittent cycle + relapseWatchAt cache round-trip & malformed rejection.
    {
      let state: State | null = null;
      let degradedRuns = 0;
      for (let h = 0; h < 24; h++) {
        const curCount = h % 3 === 0 ? 3 : 0;
        const prevCount = h === 0 || (h - 1) % 3 === 0 ? 3 : 0;
        const step = await run(NOW - (24 - h) * 3_600, state, [40, curCount], [40, prevCount]);
        state = step.state;
        if (step.outcome.status === "degraded") degradedRuns++;
      }
      expect(degradedRuns).toBeGreaterThan(0);
      expect(degradedRuns).toBeLessThanOrEqual(2);
      const watchState = {
        total: rolling([40]),
        adapters: {
          [pancake]: {
            buckets: [{ at: NOW - 7_200, seen: 100, populated: 10, outages: 1 }],
            active: false,
            relapseWatchAt: NOW - 3_600,
            lastAt: NOW - 7_200,
          },
        },
      };
      const relapse = await run(NOW, watchState as unknown as State, [40, 0], [40, 0]);
      expect(relapse.outcome).toMatchObject({ status: "degraded", error: expect.stringContaining("pancakeswap-dex resolved 0") });
      for (const badAdapter of [
        { buckets: [{ at: NOW - 7_200, seen: 10, populated: 10 }], active: true, relapseWatchAt: NOW + 60 },
        { buckets: [{ at: NOW - 7_200, seen: 10, populated: 0, outages: 1 }], active: false },
      ]) {
        const bad = await run(NOW, { total: rolling([40]), adapters: { [pancake]: badAdapter } } as unknown as State, [40, 0], [40, 0]);
        expect(bad.outcome).toMatchObject({ status: "error", executionFailureReason: "pricing-watermark-malformed" });
      }
    }
  });

  it("averages intra-bucket observations so a single cold-start peak cannot latch a false outage", () => {
    const start = Date.UTC(2026, 10, 18, 12) / 1000;
    const breached = (value: number, level: number) => value < level * 0.9;
    let stored: RollingBaseline | undefined;
    let previous: { at: number; value: number } | null = null;
    for (const [offsetHours, value] of [[0, 100], [2, 100], [4, 115], [6, 100], [8, 100]] as const) {
      const at = start + offsetHours * 3_600;
      const result = evaluateRollingDrop({ stored, current: { at, value }, previous, breached, nowSec: at });
      expect(result.active, `offset=${offsetHours}h value=${value}`).toBe(false);
      stored = result.next;
      previous = { at, value };
    }
  });

  it.each([900, 3_600, 7_200])("catches a slide of one tenth per 2.5 hours at a %s-second cadence", (cadence) => {
    const start = NOW - 7 * 86_400, breached = (value: number, level: number) => value < level * 0.85;
    let stored: RollingBaseline | undefined, previous: { at: number; value: number } | null = null, raised: { at: number; baseline: number } | null = null;
    // A flat day fills four or five buckets, so the median cannot follow the slide that starts after it.
    for (let at = start; at < start + 2 * 86_400 && !raised; at += cadence) {
      const value = Math.round(1_000 * (1 - 0.1 * Math.max(0, at - start - 86_400) / 9_000));
      const { baseline, active, next } = evaluateRollingDrop({ stored, current: { at, value }, previous, breached, nowSec: at });
      if (active) raised = { at, baseline };
      stored = next; previous = { at, value };
    }
    expect(stored!.samples.length).toBeLessThanOrEqual(6);
    expect(raised).toMatchObject({ baseline: 1_000 });
    expect(raised!.at - start - 86_400).toBeLessThanOrEqual(13_500 + 2 * cadence);
  });

  it("bounds the window to seven days at every cadence and ignores samples ahead of the clock", () => {
    const evaluate = (stored: RollingBaseline | undefined, at: number, value: number, nowSec = at, previous: { at: number; value: number } | null = null) =>
      evaluateRollingDrop({ stored, current: { at, value }, previous, breached: (v, level) => v < level * 0.9, nowSec });
    for (const cadence of [900, 3_600, 7_200]) {
      let stored: RollingBaseline | undefined;
      for (let at = NOW - 10 * 86_400; at <= NOW; at += cadence) stored = evaluate(stored, at, 100).next;
      expect(stored!.samples.length, String(cadence)).toBe(28);
      expect(NOW - stored!.samples[0]!.at).toBeGreaterThan(6 * 86_400);
    }
    const ahead = { at: NOW + 60, value: 500 };
    expect(evaluate({ active: false, samples: [{ at: NOW - 86_400, value: 100 }, ahead] }, NOW - 60, 99, NOW))
      .toEqual({ baseline: 100, active: false, next: { active: false, samples: [{ at: NOW - 86_400, value: 100 }, { at: NOW - 60, value: 99 }] } });
    expect(evaluate(undefined, NOW - 60, 99, NOW, ahead)).toMatchObject({ baseline: 99, next: { samples: [{ at: NOW - 60, value: 99 }] } });
    expect(evaluate(undefined, NOW + 60, 99, NOW).next.samples).toEqual([]);
  });

  it("keeps depth baselines by regime and fails closed on unreadable state", async () => {
    const wd = Date.UTC(2026, 10, 18, 12) / 1000, sat = Date.UTC(2026, 10, 21, 12) / 1000, drop = { ge3: 30, ge2: 95, exact1: 105, missing: 5, agreeingFamiliesGe2: 80 };
    const wmKey = "canary:pricing-source-depth:v2";
    const wm = (ge2: number[], active = false, end = wd - 7_200) => ({ version: 1, regimes: { weekday: { ge2: rolling(ge2, active, end), agreeingFamiliesGe2: rolling([100, 100], false, end), ge3: rolling([40, 40], false, end) } } });
    const depth = async (at: number, cacheFix = matchCacheLookup([cacheRow(wmKey, wm([120, 120, 120]))]), values: Record<string, number> = drop) => {
      const db = pricingDb(two({ nonNavSourceDepth: values }, at - 60, at - 960), undefined, cacheFix);
      const check = await pricingCheck("pricing-source-depth-regression").run(db, at, {});
      const writes = db.getHistory().filter(h => h.sql.includes("INSERT INTO cache"));
      return { check, writes: writes.length, saved: writes[0] ? JSON.parse(String(writes[0].binds[1])) as ReturnType<typeof wm> : null };
    };
    const raised = await depth(wd);
    expect(raised.check).toMatchObject({ status: "degraded", error: expect.stringContaining("dropped 120 -> 95 (-25, -20.8%) [weekday]"), metadata: { regime: "weekday" } });
    expect(raised.saved!.regimes.weekday.ge2).toEqual(rolling([120, 120, 120], true, wd - 7_200));
    expect((await depth(sat)).check).toMatchObject({ status: "ok", metadata: { regime: "weekend" } });
    const steady = { ...DEPTH_OK, ge2: 118 };
    expect((await depth(wd, matchCacheLookup([cacheRow(wmKey, wm([120, 160, 118, 119]))]), steady)).check).toMatchObject({ status: "ok", metadata: { baselines: { ge2: 119.5 } } });
    // Migrate an active legacy v1 source-depth baseline when v2 is absent so deploy never falsely recovers an ongoing drop.
    const legacyDepth = await depth(wd, matchCacheLookup([cacheRow("canary:pricing-source-depth:v1", { version: 1, checkedAt: wd - 900, regimes: { weekday: { ge2: { baseline: 120, active: true }, agreeingFamiliesGe2: { baseline: 100, active: false }, ge3: { baseline: 40, active: false } } } })]), drop);
    expect(legacyDepth.check).toMatchObject({ status: "degraded", error: expect.stringContaining("dropped 120 -> 95") });
    expect((await depth(wd, matchCacheLookup([cacheRow(wmKey, wm([160, 160], true, wd - 9 * 86_400))]), steady)).check.error).toContain("dropped 160 -> 118");
    expect((await depth(wd, matchCacheLookup([cacheRow(wmKey, wm([160, 160], false, wd - 9 * 86_400))]), steady)).check.status).toBe("ok");
    expect(await depth(wd, { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], throwError: new Error("d1") })).toMatchObject({ check: { status: "error", executionFailureReason: "pricing-watermark-read-failed" }, writes: 0 });
    // An active loss whose only level is ahead of the clock cannot be judged either.
    for (const bad of ["{bad", { version: 1, regimes: { weekday: { ge2: { baseline: 120, active: false } } } }, wm([120, 120], true, wd + 86_400)])
      expect(await depth(wd, matchCacheLookup([cacheRow(wmKey, bad)]))).toMatchObject({ check: { status: "error", executionFailureReason: "pricing-watermark-malformed" }, writes: 0 });
  });
});

describe("history canaries", () => {
  const AT = Date.UTC(2026, 11, 25, 10) / 1000, TODAY = Date.UTC(2026, 11, 25) / 1000, YEND = TODAY - 31 * DAY, PRE = TODAY + 3 * 3600;
  const P_DEX = "dex-history-current-parity", P_DEWS = "dews-history-publication-parity", P_Y = "yield-history-publication-parity";
  const get = (id: string) => HISTORY_CANARY_CHECKS.find((c) => c.checkId === id)!;

  it.each([
    ["ok", {}, AT, "ok", ""],
    ["gap", { dex: { firstDay: FD, lastDay: TODAY, dayCount: 100, invalidBuckets: 0 } }, AT, "error", "history-date-gap"],
    ["invalid bucket", { dex: walkRow(FD, TODAY, 1) }, AT, "error", "history-invalid-bucket"],
    ["empty", { dex: { firstDay: null, lastDay: null, dayCount: 0, invalidBuckets: 0 } }, AT, "error", "history-start-missing"],
    ["null sentinel", { s: { dex: FD, dews: null, yieldDaily: FY } }, AT, "error", "history-start-missing"],
    ["dex truncated", { dex: walkRow(FD + DAY, TODAY) }, AT, "error", "history-start-truncated"],
    ["yield sentinel truncated", { y: walkRow(FY - 10 * DAY, YEND), s: { dex: FD, dews: FW, yieldDaily: FY + DAY } }, AT, "error", "history-start-truncated"],
    ["latest missing", { dews: walkRow(FW, TODAY - 2 * DAY) }, AT, "error", "history-latest-day-missing"],
    ["today <04:00", { dex: walkRow(FD, TODAY - DAY) }, PRE, "ok", ""],
    ["today >=04:00", { dex: walkRow(FD, TODAY - DAY) }, AT, "degraded", "history-today-missing"],
    ["yield 2d ok", { y: walkRow(FY, YEND - 2 * DAY) }, AT, "ok", ""],
    ["yield 3d late", { y: walkRow(FY, YEND - 3 * DAY) }, AT, "degraded", "yield-daily-tier-late"],
    ["raw gap", { raw: { expected: 30, present: 29 } }, AT, "error", "yield-raw-day-gap"],
  ] as const)("continuity: %s", async (_l, ov: Record<string, unknown>, at, status, errSub) => {
    const res = await get("history-daily-continuity").run(mockD1(continuityFixtures(TODAY, ov)), at, {});
    expect(res.status).toBe(status);
    if (errSub) expect(res.error).toContain(errSub);
  });

  it.each([
    [[19, 0, 10, 2, 1e8, 9e8], "ok", "insufficient-overlap"], [[50, 0, 4, 0, 1e9, 1.5e9], "ok", ""],
    [[50, 0, 5, 0, 1e9, 1.1e9], "degraded", ""], [[50, 50, 9, 0, 1e9, 4e8], "ok", ""],
    [[50, 50, 10, 0, 1e9, 1e9], "degraded", ""], [[50, 50, 1, 1, 1e9, 1.1e9], "degraded", ""],
    [[50, 0, 0, 0, 1e9, 2.1e9], "degraded", ""],
  ] as const)("dex spike %j -> %s", async ([coins, boundaryCoins, jumps, largeJumps, previousTvl, currentTvl], status, comp) => {
    const db = mockD1([matchFirst(`${HC}dex-history-spike-latest-day`, { latestDay: TODAY }), matchFirst(`${HC}dex-history-systemic-spike`, { coins, boundaryCoins, jumps, largeJumps, previousTvl, currentTvl })]);
    const res = await get("dex-history-systemic-spike").run(db, AT, {});
    expect(res.status).toBe(status);
    if (comp) expect(res.metadata?.comparison).toBe(comp);
  });

  const dx = (currentRows: number, missingRows = 0, versionMismatch = 0, currentTvl = 5e9, historyTvl = 5e9) => ({ currentRows, missingRows, versionMismatch, currentTvl, historyTvl });
  const par = (currentRows: number, missingRows = 0, apyMismatch?: number) => ({ currentRows, missingRows, ...(apyMismatch == null ? {} : { apyMismatch }) });
  it.each([
    [P_DEX, PRE, {}, "ok", 0, "awaiting-first-snapshot"], [P_DEX, AT, { currentRows: 0 }, "error", 1, ""],
    [P_DEX, AT, dx(100, 2, 0, 5e9, 1e9), "ok", 0, ""], [P_DEX, AT, dx(100, 3), "degraded", 0, ""],
    [P_DEX, AT, dx(100, 11), "error", 0, ""], [P_DEX, AT, dx(100, 0, 0, 5e9, 2e9), "degraded", 0, ""], [P_DEX, AT, dx(100, 0, 1, 5e9, 2e9), "ok", 0, ""],
    [P_DEWS, PRE, {}, "ok", 0, "awaiting-first-snapshot"], [P_DEWS, AT, { currentRows: 0 }, "error", 1, ""],
    [P_DEWS, AT, par(100, 2), "ok", 0, ""], [P_DEWS, AT, par(100, 3), "degraded", 0, ""], [P_DEWS, AT, par(100, 11), "error", 0, ""],
    [P_Y, AT, { currentRows: 0 }, "error", 1, ""], [P_Y, AT, par(100, 2, 0), "ok", 0, ""], [P_Y, AT, par(100, 0, 1), "degraded", 0, ""], [P_Y, AT, par(100, 0, 11), "error", 0, ""],
  ] as const)("parity %s (%j -> %s)", async (id, at, row, status, failed, comp) => {
    const res = await get(id).run(mockD1([matchFirst(HC + id, row)]), at, {});
    expect(res).toMatchObject({ status, executionStatus: failed ? "failed" : "completed" });
    if (comp) expect(res.metadata?.comparison).toBe(comp);
  });

  it("runs history canary SQL on SQLite and keeps DEX parity ok when __global__ differs from coin sum", async () => {
    const { sqlite, db } = fixtures.open();
    const insDex = sqlite.prepare("INSERT INTO dex_liquidity (stablecoin_id,symbol,total_tvl_usd,updated_at,methodology_version,publication_generation_id,publication_state) VALUES (?,?,?,?,'v7.69','g1','published')");
    for (const [id, sym, tvl] of [["__global__", "GLB", 3.96e9], ["usdc-circle", "USDC", 3e9], ["usdt-tether", "USDT", 2.585e9]] as const) insDex.run(id, sym, tvl, AT);
    const insH = sqlite.prepare("INSERT INTO dex_liquidity_history (stablecoin_id,total_tvl_usd,snapshot_date,coverage_class,methodology_version) VALUES (?,?,?,'primary','v7.69')");
    insH.run("usdc-circle", 3e9, TODAY); insH.run("usdt-tether", 2.585e9, TODAY);
    sqlite.prepare("INSERT INTO stress_signals_latest (stablecoin_id,computed_at,score,band,signals_json,updated_at) VALUES ('usdc-circle',?,10,'CALM','{}',?)").run(AT, AT);
    sqlite.prepare("INSERT INTO stress_signal_history (stablecoin_id,snapshot_date,score,band,signals_json) VALUES ('usdc-circle',?,20,'WATCH','{}')").run(TODAY);
    sqlite.prepare("INSERT INTO yield_data (stablecoin_id,source_key,symbol,current_apy,apy_7d,apy_30d,yield_source,yield_type,is_best,updated_at,data_source) VALUES ('dai-makerdao','s1','DAI',4.5,4.5,4.5,'s','lending',1,?,'dl')").run(AT);
    sqlite.prepare("INSERT INTO yield_history (stablecoin_id,source_key,recorded_at,is_best,apy,data_source) VALUES ('dai-makerdao','s1',?,1,4.5,'dl')").run(AT);
    expect(await get(P_DEX).run(db, AT, {})).toMatchObject({ status: "ok", metadata: { currentRows: 2, missingRows: 0, currentTvl: 5.585e9, historyTvl: 5.585e9, tvlRatio: 1 } });
    expect(await get(P_DEWS).run(db, AT, {})).toMatchObject({ status: "ok", metadata: { currentRows: 1, missingRows: 0 } });
    expect(await get(P_Y).run(db, AT, {})).toMatchObject({ status: "ok", metadata: { currentRows: 1, missingRows: 0, apyMismatch: 0 } });
    expect(await get("dex-history-systemic-spike").run(db, AT, {})).toMatchObject({ status: "ok", metadata: { comparison: "insufficient-overlap" } });
    expect((await get("history-daily-continuity").run(db, AT, {})).executionStatus).toBe("completed");
    // Off-midnight bucket masking a missing middle day and a future-day bucket must fail continuity.
    insH.run("usdc-circle", 3e9, TODAY - 2 * DAY);
    insH.run("usdc-circle", 3e9, TODAY - 2 * DAY + 12 * 3600);
    const ctx: { latestDexHistoryDay?: Promise<number | null> } = {};
    const bad = await get("history-daily-continuity").run(db, AT, ctx);
    expect([bad.status, bad.error?.includes("history-invalid-bucket"), ctx.latestDexHistoryDay]).toEqual(["error", true, undefined]);
    sqlite.prepare("DELETE FROM dex_liquidity_history WHERE snapshot_date = ?").run(TODAY - 2 * DAY + 12 * 3600);
    insH.run("usdc-circle", 3e9, TODAY - DAY); insH.run("usdc-circle", 3e9, TODAY + DAY);
    expect((await get("history-daily-continuity").run(db, AT, {})).error).toContain("history-invalid-bucket");
  });
});
