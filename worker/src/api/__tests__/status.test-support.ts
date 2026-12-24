import type { StatusResponse } from "@shared/types/status";
import { vi } from "vitest";
import {
  mockD1,
  type MockD1Database,
  type MockTableConfig,
} from "@shared/test-utils/mock-d1";
import { makeApiRequest, readJsonResponse, stubCryptoForAuth } from "../../test-helpers/__shared/auth";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { ACTIVE_IDS, ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import * as dependencyHealthModule from "../../lib/dependency-health";
import { makeDataQuality, makeReserveComposition, makeStatusSummary } from "@shared/types/__tests__/status.test-support";
import { fxRatesCacheRows } from "../../lib/__tests__/fx-rate-state.test-support";
import { resolveReserveFeedReviews } from "../../lib/reserve-feed-reviews";
import { assessD1Capacity } from "@shared/lib/d1-capacity";
import { makeHealthyHealthResponse } from "@shared/test-utils/health-fixtures";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";

stubCryptoForAuth();

const { handleStatus } = await import("../status");
const { STATUS_RAW_SNAPSHOT_CACHE_KEY, STATUS_RAW_SNAPSHOT_MAX_AGE_SEC } =
  await import("../../lib/status/raw-snapshot");

function makeCacheRow(key: string, ageSec = 300) {
  return {
    key,
    updated_at: Math.floor(Date.now() / 1000) - ageSec,
    value: JSON.stringify([]),
  };
}

function makeCronRow(job: string, status = "ok", ageSec = 300) {
  return {
    job,
    started_at: Math.floor(Date.now() / 1000) - ageSec,
    duration_ms: 1500,
    status,
    error: null,
    item_count: 100,
    metadata: null,
  };
}

export function makeDewsPublicationPointerRow(now: number, ageSec = 300) {
  const updatedAt = now - ageSec;
  return {
    key: "dews:published-generation",
    updated_at: updatedAt,
    value: JSON.stringify({
      updatedAt,
      source: "compute-dews",
      publishStatus: "published",
      coverageVersion: 2,
      expectedRowCount: 1,
      stablecoinIdsDigest: "a".repeat(64),
    }),
  };
}

function makeRawStatusForSnapshot(now: number, overrides: Record<string, unknown> = {}) {
  return {
    dbHealthy: true,
    schedulerLiveness: {
      status: "healthy", observedAt: now, lastAnyStartedAt: now - 30,
      lastFiveMinuteStartedAt: now - 30, ageSeconds: 30, warningAfterSec: 600, staleAfterSec: 1200,
      lanes: ["fiveMinuteReserveRecovery", "fiveMinuteTelegramAlerts", "digestTriggerPoll"].map((scheduleKey) => ({ scheduleKey, lastStartedAt: now - 30 })),
      unavailableReason: null,
      heavy: {
        scheduleKey: "v9SupplyAttributionOffset", lastStartedAt: now - 30, ageSeconds: 30,
        warningAfterSec: 1800, staleAfterSec: 2700, status: "healthy", unavailableReason: null,
      },
    },
    availabilityStatus: "healthy",
    dataQualityStatus: "healthy",
    rawOverallStatus: "healthy",
    confidence: 0.95,
    causes: {
      availability: [],
      dataQuality: [],
      overall: [],
    },
    caches: {},
    budgetOnlySurfaces: [],
    dataQuality: makeDataQuality({
      totalStablecoins: 1,
      onchainSupplyLatestAt: now - 60,
      onchainSupplyTrackedCoins: 1,
    }),
    telegramBot: null,
    sectionErrors: {},
    datasetFreshness: {
      stablecoins: now - 60,
      blacklist: now - 60,
      mintBurn: now - 60,
      supply: now - 60,
      safetyGrades: now - 60,
      yield: now - 60,
      depegs: now - 60,
      dews: now - 60,
      digest: now - 60,
    },
    summary: makeStatusSummary(),
    reserveComposition: makeReserveComposition({
      expiredFeedReviewIds: resolveReserveFeedReviews(now).expiredIds,
      invalidFeedReviewIds: resolveReserveFeedReviews(now).invalidIds,
    }),
    freshnessDiagnostics: [],
    ...overrides,
  };
}

function makeRawStatusSnapshotRow(now: number, ageSec: number, overrides: Record<string, unknown> = {}) {
  const updatedAt = now - ageSec;
  return {
    key: STATUS_RAW_SNAPSHOT_CACHE_KEY,
    updated_at: updatedAt,
    value: JSON.stringify({
      version: 2,
      producedAt: updatedAt,
      cronJobs: Object.keys(CRON_INTERVALS),
      raw: makeRawStatusForSnapshot(updatedAt, overrides),
    }),
  };
}

function makeMinimalLiveStatusRows(now: number, stateRow: Record<string, unknown> | null = null, healthy = false) {
  const stablecoinsCache = JSON.stringify({
    peggedAssets: [{ id: "usdt-tether", symbol: "USDT", price: 1, circulating: { peggedUSD: 100_000_000 } }],
  });
  return [
    { match: "AS last_any", rows: [], first: { observed_at: now, last_any: now - 30, reserve: now - 30, telegram: now - 30, digest: now - 30, heavy: now - 30 } },
    { match: "cache WHERE key IN", rows: healthy
      ? [
          ...["stablecoins", "stablecoin-charts", "usds-status"].map((key) => makeCacheRow(key)),
          ...fxRatesCacheRows(now - 300),
        ]
      : ["stablecoins", "stablecoin-charts"].map((key) => makeCacheRow(key)) },
    { match: "dex_liquidity", rows: [], first: { age: healthy ? 60 : 300 } },
    { match: "yield_data", rows: [], first: { age: healthy ? 60 : 300 } },
    { match: "cron_runs", rows: healthy
      ? Object.keys(CRON_INTERVALS).map((job) => makeCronRow(job, "ok", 30))
      : [makeCronRow("sync-stablecoins", "ok", 30)] },
    { match: "FROM cache WHERE key = ?", matchBinds: ["stablecoins"], rows: [], first: { value: stablecoinsCache, updated_at: now - 60 } },
    {
      match: "FROM cache WHERE key = ?", matchBinds: ["ops:d1-capacity:v1"], rows: [],
      first: {
        value: JSON.stringify({ version: 1, assessment: assessD1Capacity({ observedAt: now, databaseSizeBytes: 1_000_000_000 }) }),
        updated_at: now,
      },
    },
    { match: "key >= 'circuit:' AND key < 'circuit;'", rows: [] },
    { match: "blacklist_events", rows: [], first: { total: 0, missing: 0, missing_recent: 0 } },
    { match: "depeg_events", rows: [], first: { cnt: 0 } },
    { match: "FROM status_state", rows: [], first: stateRow },
  ];
}

type StatusD1Section =
  | "sentinel"
  | "live"
  | "publication"
  | "derived"
  | "reserves"
  | "statusState"
  | "cronState"
  | "telegram";

type StatusD1ScenarioOptions = {
  sections?: StatusD1Section[];
  overrides?: MockTableConfig[];
  healthyLive?: boolean;
  sectionOverrides?: Partial<Record<StatusD1Section, MockTableConfig[]>>;
};

const pendingStrictD1Assertions = new Set<MockD1Database>();

const STATUS_D1_SECTIONS: Record<StatusD1Section, MockTableConfig[]> = {
  sentinel: [{ match: "SELECT 1", rows: [], first: { value: 1 } }],
  live: [],
  publication: [
    { match: "FROM worker_producer_heads", rows: [] },
    { match: "json_extract(value, '$.compressedBytes')", rows: [], first: null },
  ],
  derived: [
    { match: "pharos:status-derived:mint-burn-24h", rows: [] },
    { match: "pharos:status-derived:mint-burn-first-hour-seek", rows: [] },
    { match: "SELECT key, LENGTH(value) as bytes FROM cache", rows: [] },
    { match: "blacklist-gap-metrics-cache-read", rows: [], first: null },
    { match: "blacklist-gap-aggregate", rows: [], first: null },
  ],
  reserves: [
    { match: "FROM reserve_sync_state", rows: [] },
    { match: "FROM reserve_composition", rows: [] },
    { match: "JOIN reserve_sync_state", rows: [] },
  ],
  statusState: [
    { match: "FROM status_state", rows: [], first: null },
    { match: "FROM status_probe_runs", rows: [], first: null },
    { match: "FROM status_discrepancy_state", rows: [], first: null },
    { match: "FROM status_transitions WHERE scope", rows: [], first: null },
  ],
  cronState: [
    { match: "FROM cron_leases", rows: [] },
    { match: "FROM cron_run_progress", rows: [] },
    { match: "FROM cron_slot_executions", rows: [] },
  ],
  telegram: [
    { match: "FROM telegram_preset_subscriptions", rows: [] },
    { match: "FROM telegram_watcher_lifecycle_daily", rows: [], first: null },
    { match: "FROM telegram_jobs", rows: [], first: null },
    { match: "FROM telegram_deliveries", rows: [], first: null },
    { match: "FROM telegram_usage_daily", rows: [], first: null },
  ],
};

function sameQuery(left: MockTableConfig, right: MockTableConfig) {
  return left.match === right.match
    && JSON.stringify(left.matchBinds ?? null) === JSON.stringify(right.matchBinds ?? null);
}

function buildStatusD1Scenario({
  sections = ["sentinel", "publication", "derived", "reserves", "statusState", "cronState"],
  overrides = [],
  healthyLive = false,
  sectionOverrides = {},
}: StatusD1ScenarioOptions = {}): MockD1Database {
  const now = Math.floor(Date.now() / 1000);
  const sectionDefaults = sections.flatMap<MockTableConfig>((section) =>
    sectionOverrides[section] ?? (section === "live" ? makeMinimalLiveStatusRows(now, null, healthyLive) : STATUS_D1_SECTIONS[section]),
  );
  const defaults = sectionDefaults.filter(
    (entry, index) => !sectionDefaults.slice(0, index).some((earlier) => sameQuery(entry, earlier)),
  ).map((entry) => ({ ...entry, allowUnused: true }));
  const uniqueOverrides = overrides.filter(
    (entry, index) => !overrides.slice(0, index).some((earlier) => sameQuery(entry, earlier)),
  );
  const tables = [
    ...uniqueOverrides,
    ...defaults.filter((entry) => !uniqueOverrides.some((override) => sameQuery(entry, override))),
  ];
  const db = fixtureMockD1(tables, {}, sections.includes("publication"));
  pendingStrictD1Assertions.add(db);
  return db;
}

function cleanupStatusTest() {
  try {
    for (const db of pendingStrictD1Assertions) db.assertAllMatchesUsed();
  } finally {
    pendingStrictD1Assertions.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
}

function fixtureMockD1(
  tables: Parameters<typeof mockD1>[0] = [],
  options: Parameters<typeof mockD1>[1] = {},
  includeStatusDefaults = true,
): ReturnType<typeof mockD1> {
  const activeIds = ACTIVE_STABLECOINS.map((stablecoin) => stablecoin.id);
  const stablecoinCoverageQueryMatch = `metadata LIKE '%\"activePublicationCoverage\"%'`;
  const hasPublicationFixture = tables.some((table) =>
    table.match.includes(stablecoinCoverageQueryMatch),
  );
  const publicationFixture = {
    match: stablecoinCoverageQueryMatch,
    rows: [],
    first: {
      started_at: Math.floor(Date.now() / 1000) - 30,
      metadata: JSON.stringify({
        activePublicationCoverage: {
          complete: true,
          expectedActiveCount: ACTIVE_STABLECOINS.length,
          presentActiveCount: ACTIVE_STABLECOINS.length,
          waivedActiveCount: 0,
          missingActiveIds: [],
          waivedActiveIds: [],
          expiredWaiverIds: [],
        },
        activePriceCoverage: {
          complete: true,
          expectedActiveCount: activeIds.length,
          presentActiveCount: activeIds.length,
          pricedActiveCount: activeIds.length,
          pricedActiveIds: activeIds,
          missingPriceCount: 0,
          missingActiveIds: [],
          missingActiveAssets: [],
          missingActiveState: [],
          affectedMarketCapUsd: 0,
          alertEligibleCount: 0,
          alertEligibleIds: [],
          maxConsecutiveMissingGenerations: 0,
        },
      }),
    },
  };
  const hasDewsPointerFixture = tables.some((table) => table.matchBinds?.includes("dews:published-generation"));
  const dewsPointer = makeDewsPublicationPointerRow(Math.floor(Date.now() / 1000));
  const dewsPointerFixture = {
    match: "FROM cache WHERE key = ?",
    matchBinds: ["dews:published-generation"],
    rows: [dewsPointer],
    first: dewsPointer,
  };
  const hasSafetyPublicationFixture = tables.some((table) => table.matchBinds?.includes("report-cards:v9:publication-health"));
  const safetyPublicationAt = Math.floor(Date.now() / 1000) - 30;
  const safetyPublicationFixture = {
    match: "FROM cache WHERE key = ?",
    matchBinds: ["report-cards:v9:publication-health"],
    rows: [],
    first: {
      value: stableJsonStringifyV1({
        ...makeHealthyHealthResponse().safetyScorePublication!,
        acceptedAtSec: safetyPublicationAt, attemptedAtSec: safetyPublicationAt,
      }),
      updated_at: safetyPublicationAt,
    },
    allowUnused: true,
  };
  return mockD1(
    [
      ...(!tables.some((table) => table.match.includes("AS last_any")) ? [{
        match: "AS last_any", rows: [], allowUnused: true,
        first: {
          observed_at: Math.floor(Date.now() / 1000),
          last_any: Math.floor(Date.now() / 1000) - 30,
          reserve: Math.floor(Date.now() / 1000) - 30,
          telegram: Math.floor(Date.now() / 1000) - 30,
          digest: Math.floor(Date.now() / 1000) - 30,
          heavy: Math.floor(Date.now() / 1000) - 30,
        },
      }] : []),
      ...(!includeStatusDefaults || hasPublicationFixture ? [] : [{ ...publicationFixture, allowUnused: true }]),
      ...(!includeStatusDefaults || hasDewsPointerFixture ? [] : [{ ...dewsPointerFixture, allowUnused: true }]),
      ...(!includeStatusDefaults || hasSafetyPublicationFixture ? [] : [safetyPublicationFixture]),
      ...(!tables.some((table) => table.match.includes("worker_scheduled_checkpoints")) ? [{
        match: "FROM worker_scheduled_checkpoints", rows: [], first: null, allowUnused: true,
      }] : []),
      ...tables,
      ...["FROM reserve_sync_state", "FROM reserve_composition", "FROM reserve_sync_attempt_history"].filter(
        (match) => !tables.some((table) => table.match === match),
      ).map((match) => ({ match, rows: [], allowUnused: true })),
      { match: "INSERT INTO cache", rows: [], allowUnused: true },
    ],
    options,
  );
}
// P2-13 (CRON-25) single-sources `dataQuality.missingPrices`/`totalStablecoins`
// on the producer's `activePriceCoverage` evidence and keeps the cache scan as
// the evidence-absent fallback, so ratio fixtures publish the coverage row.
export function buildPublicationCoverage(): Record<string, unknown> {
  return {
    complete: true,
    expectedActiveCount: ACTIVE_STABLECOINS.length,
    presentActiveCount: ACTIVE_STABLECOINS.length,
    waivedActiveCount: 0,
    missingActiveIds: [],
    waivedActiveIds: [],
    expiredWaiverIds: [],
  };
}

export function buildPriceCoverage(total: number, missingIds: string[]): Record<string, unknown> {
  const ids = ACTIVE_STABLECOINS.slice(0, total).map((stablecoin) => stablecoin.id);
  const pricedActiveIds = ids.filter((id) => !missingIds.includes(id));
  return {
    complete: missingIds.length === 0,
    expectedActiveCount: total,
    presentActiveCount: total,
    pricedActiveCount: pricedActiveIds.length,
    pricedActiveIds,
    missingPriceCount: missingIds.length,
    missingActiveIds: missingIds,
    affectedMarketCapUsd: 0,
    missingActiveAssets: [],
    alertEligibleCount: 0,
    alertEligibleIds: [],
    maxConsecutiveMissingGenerations: 0,
  };
}

export function buildCoverageRow(
  now: number,
  coverage: { publication?: Record<string, unknown>; price?: Record<string, unknown> },
) {
  return {
    match: `metadata LIKE '%\"activePublicationCoverage\"%'`,
    rows: [],
    first: {
      started_at: now - 30,
      metadata: JSON.stringify({
        activePublicationCoverage: coverage.publication ?? buildPublicationCoverage(),
        activePriceCoverage: coverage.price ?? buildPriceCoverage(ACTIVE_STABLECOINS.length, []),
      }),
    },
  };
}

export const STABLECOIN_COVERAGE_QUERY_MATCH =
  "metadata LIKE '%\"activePublicationCoverage\"%'";

/** `/api/health` live-path scenario: the given tables over permissive defaults. */
export function healthD1(tables: MockTableConfig[]) {
  return buildStatusD1Scenario({
    sections: ["sentinel"],
    overrides: [
      ...tables.map((table) => ({ ...table, allowUnused: true })),
      { match: STABLECOIN_COVERAGE_QUERY_MATCH, rows: [], first: null, allowUnused: true },
      { match: "FROM dex_liquidity", rows: [], first: { age: 60 }, allowUnused: true },
      { match: "FROM yield_data", rows: [], first: { age: 60 }, allowUnused: true },
      { match: "key >= 'circuit:' AND key < 'circuit;'", rows: [], allowUnused: true },
      { match: "blacklist-gap-metrics-cache-read", rows: [], first: null, allowUnused: true },
      { match: "blacklist-gap-metrics-cache-write", rows: [], allowUnused: true },
      {
        match: "status IN ('ok', 'degraded')",
        rows: [],
        first: { item_count: 0, metadata: null },
        allowUnused: true,
      },
      { match: "SELECT value, updated_at FROM cache WHERE key = ?", rows: [], first: null, allowUnused: true },
      { match: "stamped_identity", rows: [], first: null, allowUnused: true },
      { match: "publication_identity", rows: [], first: null, allowUnused: true },
      { match: "telegram_subscribers", rows: [], first: { n: 0 }, allowUnused: true },
      { match: "telegram_deliveries", rows: [], first: null, allowUnused: true },
      { match: "dispatch-telegram-alerts", rows: [], first: null, allowUnused: true },
    ],
  });
}

export function completePublicationEntry(
  now: number,
  activePriceCoverage: Record<string, unknown> = {
    complete: true,
    expectedActiveCount: ACTIVE_IDS.size,
    presentActiveCount: ACTIVE_IDS.size,
    pricedActiveCount: ACTIVE_IDS.size,
    missingPriceCount: 0,
    pricedActiveIds: [...ACTIVE_IDS],
    missingActiveIds: [],
    affectedMarketCapUsd: 0,
    missingActiveAssets: [],
    alertEligibleCount: 0,
    alertEligibleIds: [],
    maxConsecutiveMissingGenerations: 0,
  },
): MockTableConfig {
  return {
    match: STABLECOIN_COVERAGE_QUERY_MATCH,
    rows: [],
    first: {
      started_at: now - 30,
      metadata: JSON.stringify({
        activePublicationCoverage: {
          complete: true,
          expectedActiveCount: ACTIVE_IDS.size,
          presentActiveCount: ACTIVE_IDS.size,
          waivedActiveCount: 0,
          missingActiveIds: [],
          waivedActiveIds: [],
          expiredWaiverIds: [],
        },
        activePriceCoverage,
      }),
    },
  };
}

export function makeCronHistoryScenario(
  overrides: NonNullable<StatusD1ScenarioOptions["overrides"]>,
): MockD1Database {
  const now = Math.floor(Date.now() / 1000);
  return buildStatusD1Scenario({
    sections: ["sentinel", "live", "publication", "derived", "reserves", "statusState", "cronState"],
    healthyLive: true,
    overrides: [
      { match: "WITH slot_lag", rows: [{ started_slots: 0, late_slots: 0, max_lag_sec: null }] },
      { match: "FROM cache WHERE key = ?", matchBinds: ["yield-rankings"], rows: [], first: null },
      { match: "FROM status_transitions WHERE scope", rows: [], first: { cnt: 0 } },
      { match: "FROM cache\n           WHERE key IN", rows: [] },
      { match: "SELECT MAX(updated_at) as latest, COUNT(DISTINCT", rows: [], first: { latest: now - 60, tracked: 1 } },
      { match: "HAVING latest_update <", rows: [], first: { cnt: 0 } },
      { match: "SELECT stablecoin_id, SUM(supply) as total_supply", rows: [] },
      ...overrides,
    ],
  });
}

const fixtureMakeApiRequest = makeApiRequest;
const fixtureMockFetch = mockFetch;
const fixtureCRON_INTERVALS = CRON_INTERVALS;
const fixtureACTIVE_STABLECOINS = ACTIVE_STABLECOINS;
const fixtureDependencyHealthModule = dependencyHealthModule;

export {
  handleStatus,
  STATUS_RAW_SNAPSHOT_CACHE_KEY,
  STATUS_RAW_SNAPSHOT_MAX_AGE_SEC,
  makeCacheRow,
  makeCronRow,
  makeRawStatusForSnapshot,
  makeRawStatusSnapshotRow,
  makeMinimalLiveStatusRows,
  buildStatusD1Scenario,
  cleanupStatusTest,
  fixtureMockD1,
  fixtureMakeApiRequest,
  fixtureMockFetch,
  fixtureCRON_INTERVALS,
  fixtureACTIVE_STABLECOINS,
  fixtureDependencyHealthModule,
};

export const USDT_CACHE_PAYLOAD = JSON.stringify({
  peggedAssets: [{ id: "usdt-tether", symbol: "USDT", price: 1, circulating: { peggedUSD: 100_000_000 } }],
});

export function adminStatus(db: Parameters<typeof handleStatus>[0]["db"], extra: Omit<Parameters<typeof handleStatus>[0], "db"> = {}) {
  return handleStatus({ db, trustedAdmin: true, request: makeApiRequest("/api/status", { adminKey: "secret-key" }), ...extra });
}

export const getStatus = (db: Parameters<typeof handleStatus>[0]["db"], extra: Omit<Parameters<typeof handleStatus>[0], "db"> = {}) =>
  adminStatus(db, extra).then((res) => readJsonResponse<StatusResponse>(res, 200));
