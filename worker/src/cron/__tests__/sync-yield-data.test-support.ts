import { vi } from "vitest";
import { mockD1, type MockD1Database, type MockTableConfig } from "@shared/test-utils/mock-d1";
import type { SafetyScoreV9PublicationIdentity } from "@shared/types/safety-score-publication";
import type { PublishedSafetyScoresResultMap } from "../../lib/safety-scores";
import type * as ChainRegistryModule from "../../lib/chain-registry";
import type * as YieldRateSourcesConfig from "../../lib/yield-config/yield-config-rate-sources";
import type { MockRegistryStablecoin } from "../../test-helpers/cron/mock-registry";
import {
  mockCircuitBreaker,
  mockCircuitOutcomeRecord,
  mockDbCache,
  mockFetchRetry,
  mockWorkerFixture,
} from "../../test-helpers/cron";


export type StablecoinFixtureOverrides = Pick<MockRegistryStablecoin, "id"> &
  Partial<Omit<MockRegistryStablecoin, "id">>;


export function makeStablecoinFixture(overrides: StablecoinFixtureOverrides): MockRegistryStablecoin {
  const { flags: overrideFlags, ...rest } = overrides;
  return {
    name: "Fixture Coin",
    symbol: "FIX",
    geckoId: "fixture-coin",
    ...rest,
    flags: {
      pegCurrency: "USD",
      backing: "fiat-backed",
      yieldBearing: false,
      navToken: false,
      governance: "centralized",
      ...(overrideFlags ?? {}),
    },
  };
}

export function makeYieldTestRegistry(
  stablecoins: StablecoinFixtureOverrides[],
  trackedMetaById?: Map<string, unknown>,
) {
  const fixtures = stablecoins.map(makeStablecoinFixture);
  return {
    stablecoins: fixtures,
    trackedMetaById: trackedMetaById ?? new Map(fixtures.map((coin) => [coin.id, coin])),
  };
}


vi.mock("@shared/lib/stablecoins/worker-runtime-registry", () =>
  mockWorkerFixture(makeYieldTestRegistry([
    {
      id: "100",
      name: "sDAI",
      symbol: "sDAI",
      geckoId: "savings-dai",
      flags: {
        backing: "crypto-backed",
        yieldBearing: true,
        navToken: true,
        governance: "decentralized",
      },
      yieldConfig: {
        yieldSource: "DSR",
        yieldType: "nav-appreciation",
      },
    },
    {
      id: "usdc-circle",
      name: "USD Coin",
      symbol: "USDC",
      geckoId: "usd-coin",
    },
    {
      id: "u-united-stables",
      name: "United Stables",
      symbol: "U",
      geckoId: "united-stables",
      flags: {
        backing: "rwa-backed",
      },
    },
    {
      id: "lusd-liquity",
      name: "Liquity USD",
      symbol: "LUSD",
      geckoId: "liquity-usd",
      flags: {
        backing: "crypto-backed",
        governance: "decentralized",
      },
      contracts: [{ chain: "ethereum", address: "0x5f98805a4e8be255a32880fdec7f6728c6568ba0", decimals: 18 }],
    },
  ])),
);

vi.mock("../../lib/fetch-retry", () => mockFetchRetry());

vi.mock("../../lib/circuit-breaker", () => mockCircuitBreaker());

vi.mock("../../lib/db", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../lib/db")>();
  return {
    ...orig,
    batchExecute: vi.fn(async () => {}),
  };
});

vi.mock("../../lib/supply-history-db", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../lib/supply-history-db")>();
  return {
    ...orig,
    getFirstSeenDates: vi.fn(async () => new Map()),
  };
});

vi.mock("../../lib/db-cache", () => mockDbCache());

// Stub chain-registry — the registry helpers stay real (yield sources resolve
// their endpoint URLs through them); only the chain lookup is stubbed per test.
vi.mock("../../lib/chain-registry", async (importOriginal) => {
  const orig = await importOriginal<typeof ChainRegistryModule>();
  return {
    ...orig,
    getChainRpc: vi.fn(() => null),
  };
});

// Stub yield-helpers — keep matchAllDlPools real (pure function, no I/O)
vi.mock("../yield-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../yield-helpers")>();
  return {
    ...actual,
    computeApyFromRate: vi.fn(() => 5.0),
    computeApyFromPrice: vi.fn(() => 4.0),
    computePYS: vi.fn(() => 75.0),
    detectWarningSignals: vi.fn(() => []),
    findBestLendingPool: vi.fn(() => null),
  };
});

vi.mock("../../lib/yield-config/yield-config-variants", () => ({ YIELD_VARIANT_MAP: {} }));
vi.mock("../../lib/yield-config/yield-config-pools", () => ({ YIELD_POOL_MAP: {}, YIELD_POOL_RESTRICTED_REWARD_IDS: new Set() }));
vi.mock("../../lib/yield-config/yield-config-explicit-pools", () => ({ EXPLICIT_YIELD_SOURCE_POOL_MAP: {} }));
vi.mock("../../lib/yield-config/yield-config-rate-sources", async (importOriginal) => ({
  ...await importOriginal<typeof YieldRateSourcesConfig>(),
  ON_CHAIN_RATE_CONFIGS: [],
  PRICE_DERIVED_FALLBACK_IDS: new Set(),
  RATE_DERIVED_CONFIGS: [],
}));
vi.mock("../../lib/yield-config/yield-config-lending-protocols", () => ({
  LENDING_PROTOCOL_ALLOWLIST: new Set(["venus-core-pool", "aave-v3"]),
  LAYER3_EXCLUDED_VENUE_PROJECTS: new Set(["venus-core-pool", "aave-v3", "project-0"]),
  LENDING_PROTOCOL_LABELS: {
    "venus-core-pool": "Venus Core Pool",
    "aave-v3": "Aave V3",
  },
  AUTO_LENDING_POOL_MAP: {
    "u-united-stables": "pool-u-venus",
    "lusd-liquity": "pool-lusd-aave",
  },
  AUTO_LENDING_SAFETY_BYPASS_IDS: new Set(["u-united-stables"]),
  isAutoLendingCollisionBlockedForStablecoin: () => false,
}));

vi.mock("@shared/lib/peg-score", () => ({
  computePegScore: vi.fn(() => ({
    pegScore: 95,
    pegPct: 99.5,
    severityScore: 0.1,
    spreadPenalty: 0,
    eventCount: 0,
    worstDeviationBps: 10,
    activeDepeg: null,
    lastEventAt: null,
    trackingSpanDays: 365,
  })),
  coinTrackingStart: vi.fn(() => 1600000000),
}));

vi.mock("../../lib/depeg-helpers", () => ({
  rowToDepegEvent: vi.fn((row: unknown) => row),
}));

vi.mock("../../lib/constants", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/constants")>(),
  USER_AGENT: "test-agent",
  D1_BATCH_SIZE: 100,
  CIRCUIT_SOURCE: {
    DL_YIELDS: "defillama-yields",
    DL_COINS: "defillama-coins",
    CG_PRICES: "coingecko-prices",
  },
}));

vi.mock("../../lib/yield-config/policy", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/yield-config/policy")>(),
  RISK_FREE_RATE_FALLBACK: 4.5,
  PYS_SCALING_FACTOR: 1.0,
  DEFAULT_SAFETY_SCORE: 50,
  MIN_SAFETY_SCORE_FOR_YIELD: 50,
  MIN_LENDING_POOL_APY: 0.5,
}));

import { batchExecute } from "../../lib/db";
import { getCache, getCaches, setCache, setCacheIfNewer } from "../../lib/db-cache";
import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import { getChainRpc, type ChainRpcConfig } from "../../lib/chain-registry";
import { makeChainRpcConfig } from "../../test-helpers/chain-rpc-fixtures.test-support";
import type { CronProgressUpdate } from "../../lib/cron-logger";
import { WORKER_ACTIVE_STABLECOINS, WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import * as safetyScoreActiveSourceModule from "../../lib/safety-score-active-source";
import * as safetyScoresModule from "../../lib/safety-scores";
import * as yieldRateSources from "../../lib/yield-config/yield-config-rate-sources";
import * as yieldPools from "../../lib/yield-config/yield-config-pools";
import * as yieldExplicitPools from "../../lib/yield-config/yield-config-explicit-pools";
import * as yieldHelpersModule from "../yield-helpers";
import {
  healthyRiskFreeRateCacheRow,
  installYieldCacheReader,
} from "./yield-cache.test-support";

const mutableActiveStablecoins = WORKER_ACTIVE_STABLECOINS as typeof WORKER_ACTIVE_STABLECOINS extends readonly (infer T)[]
  ? T[]
  : never;
const mutableTrackedMetaById = WORKER_TRACKED_META_BY_ID as Map<string, (typeof WORKER_ACTIVE_STABLECOINS)[number]>;


export type YieldHistoryFixtureRow = {
  stablecoin_id: string;
  source_key: string;
  recorded_at: number;
  is_best: number;
  apy: number;
  source_tvl_usd: number | null;
  data_source: string;
  yield_source: string | null;
  yield_type: string | null;
  exchange_rate: number | null;
  [key: string]: unknown;
};

type RequiredYieldHistoryFields = Pick<
  YieldHistoryFixtureRow,
  "stablecoin_id" | "source_key" | "recorded_at" | "is_best" | "apy"
>;

export function makeYieldHistoryRow(
  overrides: RequiredYieldHistoryFields & Partial<Omit<YieldHistoryFixtureRow, keyof RequiredYieldHistoryFields>>,
): YieldHistoryFixtureRow {
  return {
    source_tvl_usd: null,
    data_source: "defillama",
    yield_source: null,
    yield_type: null,
    exchange_rate: null,
    ...overrides,
  };
}

/**
 * Statements `pruneYieldTables` issues on every run, including runs that skip
 * destructive cleanup. C11 (W1d) added the abandoned-staged finalize; its SQL
 * touches `yield_publication_generations`, which no generic matcher covers, so
 * a missing entry fails the whole sync with `mockD1: no match for SQL`.
 *
 * Registered once here: `makeYieldHistoryDb` composes this list, and suites that
 * assemble their own table list go through `mockD1WithYieldPruneTables` instead
 * of re-declaring the matcher.
 */
export function yieldSyncPruneTableMatches(): MockTableConfig[] {
  return [
    { match: "pharos:yield-sync:abandoned-staged-generation-finalize", rows: [], allowUnused: true },
    // D1 audit follow-up: the generation-retention prune (0240 window) and the
    // predicate-first decision-retention candidate read both run on every
    // publication, so a suite without a matcher fails the whole sync.
    { match: "pharos:yield-sync:publication-generation-retention-delete", rows: [], allowUnused: true },
    { match: "pharos:yield-sync:decision-retention-delete-candidates", rows: [], allowUnused: true },
  ];
}

/**
 * `mockD1` with the always-issued yield prune matchers appended to a custom
 * list. The caller's own matchers are asserted as used: a fixture the run never
 * selects fails the test instead of passing vacuously.
 */
export function mockD1WithYieldPruneTables(tables: MockTableConfig[] = []): MockD1Database {
  return mockD1([...tables, ...yieldSyncPruneTableMatches()], { assertMatchesUsed: true });
}

/**
 * Catch-all matchers for the reads and prunes a full sync issues regardless of
 * the case under test. They are `allowUnused`, so a suite's own fixtures stay
 * the only matches `assertMatchesUsed` holds it to. `overrides` come first and
 * win, and are asserted.
 */
export function yieldFallbackTableMatches(overrides: MockTableConfig[] = []): MockTableConfig[] {
  const fallbacks: MockTableConfig[] = [
    { match: "pharos:yield-sync:yield-data-existing-ids", rows: [], first: null },
    { match: "ranked_linked_generations", rows: [] },
    { match: "pharos:yield-sync:decision-retention-delete", rows: [] },
    { match: "pharos:yield-sync:decision-alternatives-retention-delete", rows: [] },
    { match: "source_switch = 0", rows: [] },
    { match: "cache", rows: [] },
    { match: "yield_data", rows: [] },
    // The ownership-handoff purge drains until a statement reports zero rows.
    // With the mock's default `changes: 1`, every full sync runs the 250,000-row
    // loop to exhaustion; no fixture seeds handoff rows, so report none removed.
    { match: "pharos:yield-sync:ownership-handoff-delete", rows: [], runMeta: { changes: 0 } },
    { match: "yield_history", rows: [] },
    { match: "supply_history", rows: [] },
    { match: "depeg_events", rows: [] },
    { match: "dex_liquidity", rows: [] },
  ];
  return [...overrides, ...fallbacks.map((table) => ({ ...table, allowUnused: true }))];
}

function makeYieldHistoryTables(historyRows: YieldHistoryFixtureRow[]): MockTableConfig[] {
  return [
    { match: "pharos:yield-sync:daily-history-materialize", rows: [], allowUnused: true },
    { match: "pharos:yield-sync:stale-yield-data-delete", rows: [], allowUnused: true },
    { match: "pharos:yield-sync:orphan-yield-data-delete", rows: [], allowUnused: true },
    { match: "pharos:yield-sync:history-retention-delete", rows: [], allowUnused: true },
    { match: "pharos:yield-sync:daily-history-retention-delete", rows: [], allowUnused: true },
    // The purge loop stops on a zero-change DELETE; the mock default of 1 would
    // exhaust the 250k-row budget on every healthy publication.
    { match: "pharos:yield-sync:ownership-handoff-delete", rows: [], runMeta: { changes: 0 }, allowUnused: true },
    ...yieldSyncPruneTableMatches(),
    {
      match: "SELECT value, updated_at FROM cache WHERE key = ?",
      matchBinds: ["yield-rankings"],
      rows: [],
      first: null,
      allowUnused: true,
    },
    ...yieldFallbackTableMatches([{ match: "yield_history", rows: historyRows, allowUnused: true }]),
  ];
}

export function makeYieldHistoryDb(
  historyRows: YieldHistoryFixtureRow[] = [],
  options: {
    additionalTables?: MockTableConfig[];
    createDb?: (tables: MockTableConfig[]) => MockD1Database;
  } = {},
): MockD1Database {
  const createDb = options.createDb ?? ((tables: MockTableConfig[]) => mockD1(tables, { assertMatchesUsed: true }));
  return createDb([
    ...(options.additionalTables ?? []),
    ...makeYieldHistoryTables(historyRows),
  ]);
}

export type EthereumRpcResponse = {
  selector: string;
  value?: string;
  upstreamError?: string;
};

export function makeEthereumRpcHandler(
  responses: EthereumRpcResponse | EthereumRpcResponse[],
): (request: Request) => Promise<Response> {
  const cases = Array.isArray(responses) ? responses : [responses];
  return async (request) => {
    const body = JSON.parse(await request.clone().text()) as {
      id: number;
      method: string;
      params?: Array<{ data?: string } | string>;
    };
    if (body.method === "eth_getBlockByNumber") {
      return Response.json({ jsonrpc: "2.0", id: body.id, result: {
        number: "0x2a", timestamp: "0x" + (Math.floor(Date.now() / 1000) - 30).toString(16), hash: "0x" + "ab".repeat(32),
      } });
    }
    const callData = typeof body.params?.[0] === "object" ? body.params[0]?.data : null;
    const response = cases.find((candidate) => callData?.startsWith(candidate.selector));
    if (!response) {
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify(
        response.upstreamError == null
          ? { jsonrpc: "2.0", id: body.id, result: response.value ?? "0x" }
          : { jsonrpc: "2.0", id: body.id, error: { message: response.upstreamError } },
      ),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
}

export function makeEthereumRpcMap(
  rpcUrls: readonly string[] = ["https://rpc.example/eth"],
): Map<string, ChainRpcConfig> {
  return new Map([
    [
      "ethereum",
      makeChainRpcConfig({
        chainId: "ethereum",
        chainName: "Ethereum",
        rpcUrls,
        explorerUrl: "https://etherscan.io",
      }),
    ],
  ]);
}

function makeDb() {
  return makeYieldHistoryDb();
}

function makeStablecoinsCacheValue(): string {
  const nowSec = Math.floor(Date.now() / 1000);
  return JSON.stringify({
    peggedAssets: [
      {
        id: "usdc-circle",
        name: "USD Coin",
        symbol: "USDC",
        geckoId: "usd-coin",
        pegType: "peggedUSD",
        pegMechanism: "fiat-backed",
        price: 1,
        priceSource: "defillama",
        priceConfidence: "high",
        priceUpdatedAt: nowSec,
        priceObservedAt: nowSec,
        priceObservedAtMode: "upstream",
        priceSyncedAt: nowSec,
        consensusSources: [],
        agreeSources: [],
        circulating: { peggedUSD: 42_000_000 },
        circulatingPrevDay: { peggedUSD: 41_000_000 },
        circulatingPrevWeek: { peggedUSD: 40_000_000 },
        circulatingPrevMonth: { peggedUSD: 39_000_000 },
        chainCirculating: {
          Ethereum: {
            current: 42_000_000,
            circulatingPrevDay: 41_000_000,
            circulatingPrevWeek: 40_000_000,
            circulatingPrevMonth: 39_000_000,
          },
        },
        chains: ["Ethereum"],
      },
    ],
  });
}

function makeCacheWriteFailureDb(error: Error) {
  return makeYieldHistoryDb([], {
    additionalTables: [
      { match: "INSERT INTO cache (key, value, updated_at)", rows: [], throwError: error },
    ],
  });
}

type MockHistoryDb = {
  getHistory: () => Array<{ sql: string; binds: unknown[] }>;
};

type YieldDataTestRow = {
  stablecoin_id: string;
  source_key: string;
  current_apy: number;
  apy_reward: number | null;
  apy_7d: number;
  apy_30d: number;
  yield_source: string;
  yield_type: string;
  data_source: string;
  safety_score: number | null;
  safety_grade: string;
  pharos_yield_score: number | null;
  exchange_rate_prev: number | null;
  is_best: number;
};

type YieldHistoryTestRow = {
  stablecoin_id: string;
  source_key: string;
  pys_at_publish: number | null;
  safety_at_publish: number | null;
  pys_inputs_at_publish: string | null;
};

function getPublishedYieldRows(db: MockHistoryDb): YieldDataTestRow[] {
  const entry = db.getHistory().find((item) => item.sql.includes("INSERT INTO yield_data"));
  return entry ? (JSON.parse(String(entry.binds[0] ?? "[]")) as YieldDataTestRow[]) : [];
}

function findPublishedYieldRow(
  db: MockHistoryDb,
  stablecoinId: string,
  predicate: (row: YieldDataTestRow) => boolean,
): YieldDataTestRow | undefined {
  return getPublishedYieldRows(db).find((row) => row.stablecoin_id === stablecoinId && predicate(row));
}

function findPublishedYieldHistoryRow(
  db: MockHistoryDb,
  stablecoinId: string,
  predicate: (row: YieldHistoryTestRow) => boolean,
): YieldHistoryTestRow | undefined {
  const entry = db.getHistory().find((item) => item.sql.includes("INSERT INTO yield_history"));
  const rows = entry ? (JSON.parse(String(entry.binds[0] ?? "[]")) as YieldHistoryTestRow[]) : [];
  return rows.find((row) => row.stablecoin_id === stablecoinId && predicate(row));
}

function getYieldRankingsCachePayload(db: MockHistoryDb): unknown {
  const entry = db
    .getHistory()
    .find(
      (item) => item.sql.includes("INSERT INTO cache (key, value, updated_at)") && item.binds[0] === "yield-rankings",
    );
  return entry ? JSON.parse(String(entry.binds[1])) : undefined;
}

function mockHealthyRiskFreeRateCache() {
  const nowSec = Math.floor(Date.now() / 1000);
  installYieldCacheReader(vi.mocked(getCache), {}, {
    fallback: (key) => key === "risk_free_rate"
      ? healthyRiskFreeRateCacheRow(4, nowSec - 3600)
      : null,
  });
}

/**
 * The published-safety identity the yield tests stamp on their fixtures. One
 * home, so a test that only needs a *different* identity states the delta
 * instead of re-typing the whole publication identity.
 */
function testSafetyScoreIdentity(
  overrides: Partial<SafetyScoreV9PublicationIdentity> = {},
): SafetyScoreV9PublicationIdentity {
  return {
    model: "v9",
    schemaVersion: 1,
    methodologyVersion: "9.0",
    policyId: "safety-score-v9",
    policyDigest: "a".repeat(64),
    evaluationBuildDigest: "b".repeat(64),
    baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`,
    publicationGenerationId: "report-cards:v9:test",
    ...overrides,
  };
}

/**
 * Published-safety fixture for the sync-yield tests. `coveredCount` and
 * `coverageRatio` derive from the score map the way
 * `computeSafetyScoresSnapshot` derives them, so a fixture cannot claim a
 * coverage its map does not carry. A fixture without an identity is a
 * publication that does not exist, so its denominator, coverage and publish time are null.
 */
function testSafetyScoresSnapshot(fixture: {
  kind?: "ok" | "degraded";
  reason?: string;
  trackedCount?: number | null;
  scores?: Map<string, { score: number; grade: string }>;
  publishedAt?: number | null;
  safetyScoreIdentity?: SafetyScoreV9PublicationIdentity | null;
  publicationGenerationId?: string | null;
} = {}): PublishedSafetyScoresResultMap {
  const scores = fixture.scores ?? new Map<string, { score: number; grade: string }>();
  const safetyScoreIdentity =
    fixture.safetyScoreIdentity === undefined ? testSafetyScoreIdentity() : fixture.safetyScoreIdentity;
  const trackedCount = safetyScoreIdentity === null
    ? null
    : fixture.trackedCount === undefined ? Math.max(scores.size, 1) : fixture.trackedCount;
  return {
    kind: fixture.kind ?? "ok",
    mode: "map",
    ...(fixture.reason === undefined ? {} : { reason: fixture.reason }),
    coveredCount: scores.size,
    trackedCount,
    coverageRatio: trackedCount == null ? null : trackedCount > 0 ? scores.size / trackedCount : 1,
    scores,
    source: "safety-score-v9-publication",
    safetyScoreIdentity,
    publicationGenerationId:
      fixture.publicationGenerationId ?? safetyScoreIdentity?.publicationGenerationId ?? null,
    methodologyVersion: safetyScoreIdentity?.methodologyVersion ?? null,
    publishedAt: fixture.publishedAt === undefined
      ? (safetyScoreIdentity === null ? null : Math.floor(Date.now() / 1000))
      : fixture.publishedAt,
  };
}

function fixtureSafetyScores(extra: Array<[string, { score: number; grade: string }]> = []) {
  return new Map<string, { score: number; grade: string }>([
    ["100", { score: 80, grade: "B+" }], ["usdc-circle", { score: 78, grade: "B+" }],
    ["u-united-stables", { score: 55, grade: "C" }], ["lusd-liquity", { score: 86, grade: "A-" }], ...extra,
  ]);
}

/** One tracked score per extra entry on top of the four fixture coins. */
export function mockPublishedSafetyScores(...extra: Array<[string, { score: number; grade: string }]>) {
  vi.spyOn(safetyScoresModule, "computeSafetyScoresSnapshot").mockResolvedValue(testSafetyScoresSnapshot({
    safetyScoreIdentity: testSafetyScoreIdentity({
      methodologyVersion: "vTEST", policyDigest: "c".repeat(64), evaluationBuildDigest: "a".repeat(64),
      baseInputGenerationId: `report-cards-input:v1:${"b".repeat(64)}`, publicationGenerationId: "report-cards-test",
    }),
    scores: fixtureSafetyScores(extra),
  }));
}

/** Superset of the run-metadata fields these cases read. */
interface RunMeta {
  [field: string]: unknown;
  quality: { degraded: boolean; reasons: string[] };
  sourceCoverage?: Record<string, unknown>;
  inputDiagnostics?: Record<string, unknown>;
}
export const runMeta = (result: { metadata?: string | null }) => JSON.parse(result.metadata ?? "{}") as RunMeta;

function resetSyncYieldDataTest() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-06-15T12:00:00Z"));
  (yieldRateSources.ON_CHAIN_RATE_CONFIGS as typeof yieldRateSources.ON_CHAIN_RATE_CONFIGS).length = 0;
  (yieldRateSources.RATE_DERIVED_CONFIGS as typeof yieldRateSources.RATE_DERIVED_CONFIGS).length = 0;
  const poolMap = yieldPools.YIELD_POOL_MAP as Record<string, string>;
  for (const key of Object.keys(poolMap)) delete poolMap[key];
  const explicitPoolMap =
    yieldExplicitPools.EXPLICIT_YIELD_SOURCE_POOL_MAP as typeof yieldExplicitPools.EXPLICIT_YIELD_SOURCE_POOL_MAP;
  for (const key of Object.keys(explicitPoolMap)) delete explicitPoolMap[key];
  installYieldCacheReader(vi.mocked(getCache).mockReset(), {});
  vi.mocked(getCaches)
    .mockReset()
    .mockImplementation(async (db, keys) => {
      const rowsByKey = new Map<string, { value: string; updatedAt: number }>();
      for (const key of keys) {
        const row = await getCache(db, key);
        if (row) rowsByKey.set(key, row);
      }
      return rowsByKey;
    });
  vi.mocked(setCache).mockReset().mockResolvedValue(undefined);
  vi.mocked(setCacheIfNewer).mockReset().mockResolvedValue({ written: true, skippedBecauseNewer: false });
  vi.mocked(batchExecute).mockReset().mockResolvedValue(0);
  vi.mocked(shouldAttemptFetch).mockReset().mockResolvedValue(true);
  vi.mocked(recordOutcome).mockReset().mockResolvedValue(mockCircuitOutcomeRecord());
  vi.mocked(getChainRpc).mockReset().mockReturnValue(undefined);
  vi.mocked(yieldHelpersModule.findBestLendingPool).mockReset().mockReturnValue(null);
  vi.mocked(yieldHelpersModule.detectWarningSignals).mockReset().mockReturnValue([]);
  vi.spyOn(safetyScoresModule, "computeSafetyScoresSnapshot").mockResolvedValue(
    testSafetyScoresSnapshot({ scores: fixtureSafetyScores() }),
  );
  // Identity-only publish-time guard: mirror whatever published snapshot the
  // test has staged so per-test safety identities keep driving the guard. The
  // three states follow `loadActiveSafetyScoreIdentity`: an identity-less result
  // is an unavailable publication, a healthy map is the current publication, and
  // a map that only travels with `kind: "degraded"` is the held accepted one.
  vi.spyOn(safetyScoreActiveSourceModule, "loadActiveSafetyScoreIdentity").mockImplementation(
    async (db) => {
      const snapshot = await safetyScoresModule.computeSafetyScoresSnapshot(db);
      if (snapshot.safetyScoreIdentity === null) {
        return { kind: "error", safetyScoreIdentity: null };
      }
      return snapshot.kind === "ok"
        ? { kind: "v9", safetyScoreIdentity: snapshot.safetyScoreIdentity }
        : { kind: "held", safetyScoreIdentity: snapshot.safetyScoreIdentity };
    },
  );
}

function cleanupSyncYieldDataTest() {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

export {
  mutableActiveStablecoins,
  mutableTrackedMetaById,
  makeDb,
  makeStablecoinsCacheValue,
  makeCacheWriteFailureDb,
  getPublishedYieldRows,
  findPublishedYieldRow,
  findPublishedYieldHistoryRow,
  getYieldRankingsCachePayload,
  mockHealthyRiskFreeRateCache,
  testSafetyScoreIdentity,
  testSafetyScoresSnapshot,
  resetSyncYieldDataTest,
  cleanupSyncYieldDataTest,
  type ChainRpcConfig,
  type CronProgressUpdate,
  type MockHistoryDb,
  type YieldDataTestRow,
  type YieldHistoryTestRow,
};
