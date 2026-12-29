import { buildDlStablecoinPoolsCache } from "../../lib/dl-yield-pools-cache";
import { buildYieldSupplementalFamilyCache } from "../yield-sync/cache";
import type { OptionalRpcFamilyTelemetry } from "../yield-sync/optional-source-runtime";
import type { ResolvedYieldCandidate } from "../yield-sync/types";

export type CacheRow = {
  value: string;
  updatedAt: number;
};

export type YieldCacheFixture =
  | CacheRow
  | null
  | Error
  | { throw: unknown }
  | (() => YieldCacheFixture | Promise<YieldCacheFixture>);

export type YieldCacheFixtureMap = Readonly<Record<string, YieldCacheFixture>>;

export type YieldCacheReaderOptions = {
  /** Additional exact keys, useful for the per-family supplemental cache. */
  supplementalFamilies?: YieldCacheFixtureMap;
  /** Resolve deliberate test-only misses or provider-shaped failures. */
  fallback?: (key: string, db: D1Database, signal?: AbortSignal) => YieldCacheFixture | Promise<YieldCacheFixture>;
  /** Fail loudly when the production code asks for a key not in the scenario. */
  requireKnownKey?: boolean;
};

export type YieldCacheReader = (
  db: D1Database,
  key: string,
  signal?: AbortSignal,
) => YieldCacheFixture | Promise<YieldCacheFixture>;

export function cacheRow(value: string | unknown, updatedAt: number): CacheRow {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return {
    value: serialized ?? String(value),
    updatedAt,
  };
}

export function healthyRiskFreeRateCacheRow(
  rate: number,
  updatedAt: number,
): CacheRow {
  return cacheRow({
    rate,
    source: "test-benchmark",
    recordDate: new Date(updatedAt * 1000).toISOString().slice(0, 10),
    fetchedAt: updatedAt,
    isFallback: false,
    fallbackMode: null,
  }, updatedAt);
}

export function stablecoinsCacheRow(updatedAt = Math.floor(Date.now() / 1000)): CacheRow {
  return cacheRow([
    { id: "100", circulating: { peggedUSD: 10_000_000 } },
    { id: "usdc-circle", circulating: { peggedUSD: 10_000_000 } },
    { id: "u-united-stables", circulating: { peggedUSD: 10_000_000 } },
    { id: "lusd-liquity", circulating: { peggedUSD: 10_000_000 } },
    { id: "xaut-tether", circulating: { peggedGOLD: 10_000_000 } },
  ], updatedAt);
}

export function dlPoolsCacheRow(
  pools: Parameters<typeof buildDlStablecoinPoolsCache>[0],
  updatedAt: number,
) {
  return cacheRow(buildDlStablecoinPoolsCache(pools, updatedAt), updatedAt);
}

export function supplementalFamilyCacheRow(
  candidates: ResolvedYieldCandidate[],
  updatedAt: number,
) {
  return cacheRow(buildYieldSupplementalFamilyCache(candidates, updatedAt), updatedAt);
}

async function resolveFixture(
  fixture: YieldCacheFixture,
  db: D1Database,
  key: string,
  signal?: AbortSignal,
): Promise<CacheRow | null> {
  if (typeof fixture === "function") return resolveFixture(await fixture(), db, key, signal);
  if (fixture instanceof Error) throw fixture;
  if (fixture !== null && "throw" in fixture) throw fixture.throw;
  return fixture;
}

export function makeYieldCacheReader(
  fixtures: YieldCacheFixtureMap,
  options: YieldCacheReaderOptions = {},
): (db: D1Database, key: string, signal?: AbortSignal) => Promise<CacheRow | null> {
  const entries = new Map<string, YieldCacheFixture>(Object.entries(fixtures));
  for (const [key, fixture] of Object.entries(options.supplementalFamilies ?? {})) {
    entries.set(key, fixture);
  }

  return async (db, key, signal) => {
    const fixture = entries.get(key);
    if (fixture !== undefined) return resolveFixture(fixture, db, key, signal);
    if (key === "stablecoins") return stablecoinsCacheRow();
    if (options.fallback) {
      return resolveFixture(await options.fallback(key, db, signal), db, key, signal);
    }
    if (options.requireKnownKey) {
      throw new Error(`yield-cache.test-support: unexpected cache key ${key}`);
    }
    // Publication fixtures have usable comparison evidence unless the scenario
    // explicitly supplies a missing, stale, or fallback benchmark.
    if (key === "risk_free_rate") return healthyRiskFreeRateCacheRow(4, Math.floor(Date.now() / 1000) - 60);
    return null;
  };
}

export function installYieldCacheReader(
  mock: {
    mockImplementation(
      implementation: (db: D1Database, key: string, signal?: AbortSignal) => Promise<CacheRow | null>,
    ): unknown;
  },
  fixtures: YieldCacheFixtureMap | YieldCacheReader,
  options?: YieldCacheReaderOptions,
): void {
  const reader = typeof fixtures === "function"
    ? async (db: D1Database, key: string, signal?: AbortSignal) =>
      resolveFixture(await fixtures(db, key, signal), db, key, signal)
    : makeYieldCacheReader(fixtures, options);
  mock.mockImplementation(reader);
}

export function makeMarket(overrides: Record<string, unknown> = {}) {
  return {
    majorType: "marketv2", chainId: 1, marketId: "market", name: "Apyx apyUSD", listingType: "verified", status: "normal", tvlUsd: 2_000_000,
    coverage: { currentRatio: 0.12, requiredRatio: 0.1 }, utilization: { currentRatio: 0.4, requiredRatio: 0.9 },
    drawdown: { ratio: 0 }, totalDrawdowns: 0, juniorRedemptionDelay: 0,
    seniorVault: makeVault(),
    ...overrides,
  };
}

export function makeVault(params: Partial<{ address: string; apy: number; tvlUsd: number; depositAddress: string; depositSymbol: string; shareAddress: string }> = {}) {
  const { address = "0x1111111111111111111111111111111111111111", apy = 0.05, tvlUsd = 100_000,
    depositAddress = "0x38eeb52f0771140d10c4e9a9a72349a329fe8a6a", depositSymbol = "apyUSD", shareAddress = address } = params;
  return {
    apyInfo: { duration: { end: { blockTimestamp: Math.floor(Date.now() / 1000) } } },
    address: address, name: `${depositSymbol} vault`, apy: apy, tvl: { tokenAmountUsd: tvlUsd },
    depositToken: { symbol: depositSymbol, chainId: 1, contractAddress: depositAddress },
    shareToken: { symbol: `roy${depositSymbol}`, chainId: 1, contractAddress: shareAddress },
  };
}

// Existing risk/identity fixtures are served as detail responses; discovery only selects their IDs.
export function installRoycoMarketRoutes(routes: Array<{ match: string; body: { count: number; data: ReturnType<typeof makeMarket>[] } }>) {
  const markets = routes[0].body.data;
  const fetcher = async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/ecosystem/explore")) return Response.json(routes[0].body);
    const id = decodeURIComponent(url.split("/").pop() ?? "");
    const market = markets.find((entry) => entry.marketId === id);
    return market ? Response.json(market) : new Response("missing", { status: 404 });
  };
  return fetcher;
}

export function supplementalCandidate(
  sourceKey: string,
  observedAt: number,
  overrides: Partial<ResolvedYieldCandidate["yield"]> = {},
): ResolvedYieldCandidate {
  return {
    stablecoinId: "100",
    symbol: "sDAI",
    chain: "ethereum",
    address: null,
    yield: {
      currentApy: 6.1,
      apyBase: 6.1,
      apyReward: null,
      sourcePool: "fixture-pool",
      sourceTvlUsd: 50_000_000,
      dataSource: "protocol-api",
      exchangeRate: null,
      sourceKey,
      yieldSource: "Fixture supplemental source",
      yieldType: "lending-vault",
      sourceObservedAt: observedAt,
      comparisonAnchorObservedAt: null,
      ...overrides,
    },
  };
}

export function morphoCandidate(observedAt: number): ResolvedYieldCandidate {
  return supplementalCandidate("protocol-api:morpho-vault:ethereum:0xvault", observedAt, {
    sourcePool: "vault-sdai-morpho",
    yieldSource: "Morpho: sDAI Vault",
  });
}

export function emptyRpcTelemetry(): OptionalRpcFamilyTelemetry {
  return {
    targetCount: 0,
    attemptedCount: 0,
    resolvedTargetCount: 0,
    emittedCount: 0,
    missingTargetCount: 0,
    missingByChain: {},
    missingReasonCounts: {},
    missingTargets: [],
    missingTargetsTruncated: false,
    budgetExhausted: false,
    endpointStrategy: "alternating-fallback-primary" as const,
  };
}

export function beefyCandidate(
  overrides: Partial<Omit<ResolvedYieldCandidate, "yield">> = {},
  yieldOverrides: Partial<ResolvedYieldCandidate["yield"]> = {},
): ResolvedYieldCandidate {
  return {
    symbol: "USDC",
    chain: "ethereum",
    address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    yield: {
      currentApy: 4.1,
      apyBase: 4.1,
      apyReward: null,
      sourcePool: "vault-a",
      sourceTvlUsd: 1_500_000,
      dataSource: "protocol-api",
      exchangeRate: null,
      sourceKey: "protocol-api:beefy:ethereum:vault-a",
      yieldSource: "Beefy: vault-a",
      yieldType: "lending-opportunity",
      sourceObservedAt: 1_774_526_400,
      comparisonAnchorObservedAt: null,
      ...yieldOverrides,
    },
    ...overrides,
  };
}

/** B1: a successful supplemental family fetch that found no candidates. */
export function healthyFamilyFetch(
  candidates: ResolvedYieldCandidate[] = [],
): { candidates: ResolvedYieldCandidate[]; degraded: boolean } {
  return { candidates, degraded: false };
}

/** B1: a supplemental family fetch that an HTTP/parse failure ended early. */
export function degradedFamilyFetch(): { candidates: ResolvedYieldCandidate[]; degraded: boolean } {
  return { candidates: [], degraded: true };
}

export const retainedUsdBenchmark = (nowSec: number, source = "fred-dgs3mo") => cacheRow({
  rate: 4, source, fetchedAt: nowSec - 3600, recordDate: "2025-06-15", isFallback: false, fallbackMode: null,
}, nowSec - 3600);
export const morphoFamily = (nowSec: number) =>
  supplementalFamilyCacheRow([{ ...morphoCandidate(nowSec), stablecoinId: undefined }], nowSec);
export const cooldownHealth = (nowSec: number) => cacheRow({
  version: 1, consecutiveAllFailRuns: 2, consecutiveMaskedAllFailRuns: 2, cooldownUntil: nowSec + 3600,
  lastAttemptedAt: nowSec - 3600, lastAllFailedAt: nowSec - 3600, lastSuccessAt: null, lastSkippedAt: null,
  lastFailureMissingIds: [],
}, nowSec - 60);
export const lendingCandidate = (
  symbol: string, apy: number, sourcePool: string | null, sourceTvlUsd: number | null, sourceKey: string,
  yieldSource: string, observedAt: number,
): ResolvedYieldCandidate => ({
  symbol, chain: "ethereum", address: null,
  yield: { currentApy: apy, apyBase: apy, apyReward: null, sourcePool, sourceTvlUsd, dataSource: "protocol-api",
    exchangeRate: null, sourceKey, yieldSource, yieldType: "lending-opportunity", sourceObservedAt: observedAt,
    comparisonAnchorObservedAt: null },
});
