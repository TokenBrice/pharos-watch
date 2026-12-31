import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC } from "@shared/lib/chains/public-observation-cutoff";
import { getDexDiscoveryProviders } from "@shared/lib/dex-deployment-coverage";
import { mockRegistry } from "../../../test-helpers/cron";
import type { DiscoveryRunCheckpoint } from "../types";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { mockD1 } from "@shared/test-utils/mock-d1";

// The deployment-window rotation suite swaps the mega-multichain footprint into
// this same hoisted registry: a cheap CoinGecko head plus a GeckoTerminal-only
// tail whose 2s pacing floor cannot fit in the same per-coin budget.
const { discoveryFixture } = vi.hoisted(() => {
  const cgChains = ["ethereum", "arbitrum", "base", "optimism", "polygon", "avalanche", "celo", "gnosis", "bsc", "fantom"];
  const gtOnlyChains = ["linea", "scroll", "mantle", "mode", "manta", "zksync", "sonic", "taiko", "unichain", "worldchain"];
  const megaFootprint = [...cgChains, ...gtOnlyChains].map((chain, index) => ({
    chain,
    address: `0x${(index + 1).toString(16).padStart(40, "0")}`,
    decimals: 18,
  }));
  const stablecoins = [
    {
      id: "coin-a",
      symbol: "COINA",
      contracts: [{ chain: "ethereum", address: "0xaaa", decimals: 18 }],
    },
    {
      id: "coin-b",
      symbol: "COINB",
      contracts: [{ chain: "ethereum", address: "0xbbb", decimals: 18 }],
    },
  ];
  return {
    discoveryFixture: {
      stablecoins,
      trackedMetaById: new Map(stablecoins.map((coin) => [coin.id, coin])),
      megaCoin: { id: "mega-coin", symbol: "MEGA", contracts: megaFootprint },
      footprint: megaFootprint,
      cursorStore: new Map<string, string>(),
    },
  };
});

vi.mock("@shared/lib/stablecoins/worker-runtime-registry", () => {
  const registry = mockRegistry({
    stablecoins: discoveryFixture.stablecoins,
    trackedMetaById: discoveryFixture.trackedMetaById,
  });
  return {
    WORKER_ACTIVE_STABLECOINS: registry.ACTIVE_STABLECOINS,
    WORKER_TRACKED_META_BY_ID: registry.TRACKED_META_BY_ID,
  };
});

vi.mock("../../../lib/price-validation", () => ({
  loadPriceValidationReferences: vi.fn(async () => undefined),
}));

vi.mock("../crawl-sources", () => ({
  crawlCoin: vi.fn(async () => ({
    pools: [
      { poolId: "ethereum:0xpool1" },
      { poolId: "base:0xpool2" },
    ],
    unresolvedChains: [],
    deploymentOutcomes: [],
    checkedDeploymentKeys: [],
  })),
}));

vi.mock("../crawl-dexscreener-pools", () => ({
  createDexScreenerDiscoveryRunState: vi.fn(() => ({
    allowed: null,
    attemptedRequests: 0,
    successfulRequests: 0,
    hardRefusal: null,
    outcomeRecorded: false,
  })),
  finalizeDexScreenerDiscoveryRun: vi.fn(async () => undefined),
}));

vi.mock("../deployment-outcomes", () => ({
  buildFailedCrawlDeploymentOutcomes: vi.fn(
    ({
      stablecoinId,
      deployments,
      nowSec,
    }: {
      stablecoinId: string;
      deployments: Array<{ chain: string; address: string }>;
      nowSec: number;
    }) =>
      deployments.map((deployment) => ({
        stablecoinId,
        ...deployment,
        outcome: "provider_inaccessible",
        providers: ["coingecko"],
        reason: "bounded crawl failed",
        observedPoolCount: 0,
        observedAt: nowSec,
      })),
  ),
  buildStaticInaccessibleDeploymentOutcomes: vi.fn(() => []),
  withholdContradictedEmptyCensuses: vi.fn(async (_db: D1Database, rows: unknown[]) => rows),
  upsertDexDeploymentOutcomes: vi.fn(async (_db: D1Database, rows: unknown[]) => rows.length),
}));

vi.mock("../persistence", () => ({
  cleanupStaging: vi.fn(async () => {}),
  incrementRunSeq: vi.fn(async () => 1),
  readDiscoveryCensusSummaries: vi.fn(async () => new Map()),
  readDiscoveryDeploymentOutcomes: vi.fn(async () => []),
  readDiscoveryMeta: vi.fn(async () => new Map()),
  readDiscoveryRunCheckpoint: vi.fn(async () => null),
  readDiscoveryTargetCursors: vi.fn(async () => new Map()),
  recordDiscoveryAttemptFence: vi.fn(async () => {}),
  updateDiscoveryMeta: vi.fn(async () => {}),
  upsertStagedPools: vi.fn(async (_db: D1Database, pools: unknown[]) => pools.length),
  writeDiscoveryRunCheckpoint: vi.fn(async () => {}),
}));

import {
  DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS,
  DEX_DISCOVERY_RUN_BUDGET_MS,
  syncDexDiscovery,
} from "../orchestrator";
import { crawlCoin } from "../crawl-sources";
import { loadPriceValidationReferences } from "../../../lib/price-validation";
import {
  buildFailedCrawlDeploymentOutcomes,
  buildStaticInaccessibleDeploymentOutcomes,
  upsertDexDeploymentOutcomes,
} from "../deployment-outcomes";
import {
  cleanupStaging,
  incrementRunSeq,
  readDiscoveryDeploymentOutcomes,
  readDiscoveryMeta,
  readDiscoveryRunCheckpoint,
  readDiscoveryTargetCursors,
  recordDiscoveryAttemptFence,
  updateDiscoveryMeta,
  upsertStagedPools,
  writeDiscoveryRunCheckpoint,
} from "../persistence";
import { stagedPool } from "./discovery.test-support";
import { classifyDexPlaceholderCoverage } from "../../dex-liquidity/deployment-census-coverage";
import { discoveryTargetCursorKey, estimateDeploymentCrawlCostMs } from "../../../lib/dex-deployment-census-coverage";

const mockValidationReferences = {
  rates: {},
  type: "none" as const,
  updatedAt: null,
};

function makeStagedPool(poolId: string) {
  return stagedPool({
    poolId, stablecoinId: "coin-a", protocol: "uniswap-v3", dexId: "uniswap-v3", symbol: "COINA",
    tvlUsd: 100_000, volume24h: 25_000, poolType: "concentrated", feeTier: 500, balanceRatio: 1,
    isStable: true, baseToken: "0xaaa", quoteToken: "0xusdc",
    discoveredAt: 1_700_000_000, refreshedAt: 1_700_000_000,
  });
}

const db = makeNoopD1({
  prepare: (sql: string) => ({
    all: async () => ({
      results: sql.includes("FROM dex_liquidity")
        ? [
            { stablecoin_id: "coin-a", pool_count: 0, chain_count: 0 },
            { stablecoin_id: "coin-b", pool_count: 3, chain_count: 1 },
          ]
        : [],
    }),
    bind: () => ({ first: async () => null }),
  }),
});

describe("syncDexDiscovery", () => {
  it("retains the coin and provider in progress for abandonment reconciliation", async () => {
    const onProgress = vi.fn(async () => {}), t = Math.floor(Date.now() / 1e3) - 30;
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ cardano: { usd: 0.2, last_updated_at: t } }), { status: 200 }));
    vi.mocked(crawlCoin).mockImplementationOnce(async (...args) => {
      await args[9]?.("curve"); await args[11]?.(); await args[11]?.();
      return { pools: [], unresolvedChains: [], deploymentOutcomes: [], checkedDeploymentKeys: [] };
    });

    try {
      const res = await syncDexDiscovery(db, null, undefined, onProgress);
      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
        stage: "crawl-curve:coin-a",
        message: "Crawling coin-a via curve",
      }));
      expect([JSON.parse(res.metadata ?? "{}").sundaeswapAdaUsd, spy.mock.calls.length]).toEqual([{ status: "ok", observedAtSec: t, ageSec: expect.any(Number) }, 1]);
    } finally { spy.mockRestore(); }
  });

  it.each([false, true])(
    "attributes two observed-to-empty flips to the provider only when it returned no rows (admission-rejected: %s)",
    async (admissionRejected) => {
    const nowSec = 1_700_000_000;
    vi.mocked(crawlCoin).mockResolvedValueOnce({
      pools: [],
      unresolvedChains: [],
      checkedDeploymentKeys: [],
      deploymentOutcomes: ["0xaaa", "0xbbb"].map((address) => ({
        stablecoinId: "coin-a", chain: "ethereum", address, outcome: "verified_no_pools" as const,
        providers: ["coingecko", "dexscreener", "curve"], certifyingProviders: ["coingecko"],
        // CoinGecko returned each deployment's only pool; the price-coherence gate rejected it.
        ...(admissionRejected ? { admissionRejectedProviders: ["coingecko"] } : {}),
        reason: "empty", observedPoolCount: 0, observedAt: nowSec,
      })),
    });
    // The first upsert is the static-inaccessible batch; the crawl batch runs
    // the real flip collector against two prior observed_pools rows.
    vi.mocked(upsertDexDeploymentOutcomes)
      .mockImplementationOnce(async (_db, rows) => rows.length)
      .mockImplementationOnce(async (_db, rows, signal, diagnostics) => {
        const actual = await vi.importActual<typeof import("../deployment-outcomes")>("../deployment-outcomes");
        return actual.upsertDexDeploymentOutcomes(mockD1([
          { match: "FROM dex_deployment_outcomes", rows: rows.map((row) => ({
            stablecoin_id: row.stablecoinId, chain: row.chain, contract_address: row.address, outcome: "observed_pools",
          })) },
          { match: "INSERT INTO dex_deployment_outcomes", rows: [], runMeta: { changes: 1 } },
        ]), rows, signal, diagnostics);
      });

    const result = await syncDexDiscovery(db, null);
    const metadata = JSON.parse(result.metadata ?? "{}");

    expect(metadata.censusFlipCount).toBe(2);
    if (admissionRejected) {
      expect(result.status).toBe("ok");
      expect(metadata.quality?.reasons ?? []).not.toContain("dex-discovery-census-collapse:coingecko");
      expect([metadata.censusFlipProviderCounts, metadata.censusCollapseProviders]).toEqual([{}, []]);
      expect(metadata.censusFlipExamples[0]).toMatchObject({ providers: [], admissionRejectedProviders: ["coingecko"] });
      return;
    }
    expect(result.status).toBe("degraded");
    expect(metadata.reason).toBe("dex-discovery-census-collapse");
    expect(metadata.quality.reasons).toContain("dex-discovery-census-collapse:coingecko");
    expect(metadata.censusFlipProviderCounts).toEqual({ coingecko: 2 });
  });

  it("prioritizes due supplemental refresh even when the weekly cohort is ineligible", async () => {
    const refreshDb = makeNoopD1({ prepare: () => ({ all: async () => ({ results: [
      { stablecoin_id: "coin-b", pool_count: 20, chain_count: 4, has_supplemental_coverage: 1 },
      { stablecoin_id: "coin-a", pool_count: 20, chain_count: 4, has_supplemental_coverage: 0 },
    ] }) }) });
    await syncDexDiscovery(refreshDb, null);
    expect(vi.mocked(crawlCoin).mock.calls[0]?.[1]).toBe("coin-b");
  });

  it.each([
    [false, 6], [true, 6], [false, 10], [true, 10],
  ] as const)("refreshes an unanswered census at the existing maintenance cadence (missing row: %s, misses: %s)", async (missingRow, misses) => {
    const nowSec = Math.floor(Date.now() / 1000);
    vi.mocked(readDiscoveryMeta).mockResolvedValue(new Map([
      ["coin-a", { stablecoinId: "coin-a", consecutiveMisses: misses,
        lastCrawlAt: nowSec - 36 * 3600, lastHitAt: null }],
    ]));
    const censusDb = missingRow ? makeNoopD1({
      prepare: (sql: string) => ({ all: async () => ({
        results: sql.includes("FROM dex_liquidity")
          ? [{ stablecoin_id: "coin-b", pool_count: 3, chain_count: 1 }] : [],
      }) }),
    }) : db;

    const result = await syncDexDiscovery(censusDb, null);

    expect(vi.mocked(crawlCoin).mock.calls.map((call) => call[1])).toEqual(["coin-a"]);
    expect(JSON.parse(result.metadata ?? "{}").tierBreakdown).toMatchObject({ refresh: 1, t3: 0, dormant: 0 });
    expect(vi.mocked(crawlCoin).mock.calls[0]?.[2]).toEqual([
      { chain: "ethereum", address: "0xaaa", decimals: 18 },
    ]);
  });

  it("does not accelerate a missing-liquidity-row census before its existing refresh interval", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    vi.mocked(readDiscoveryMeta).mockResolvedValue(new Map([
      ["coin-a", { stablecoinId: "coin-a", consecutiveMisses: 10,
        lastCrawlAt: nowSec - 3600, lastHitAt: null }],
    ]));
    const missingRowDb = makeNoopD1({
      prepare: (sql: string) => ({ all: async () => ({
        results: sql.includes("FROM dex_liquidity")
          ? [{ stablecoin_id: "coin-b", pool_count: 3, chain_count: 1 }] : [],
      }) }),
    });

    const result = await syncDexDiscovery(missingRowDb, null);

    expect(vi.mocked(crawlCoin)).not.toHaveBeenCalled();
    expect(JSON.parse(result.metadata ?? "{}").tierBreakdown).toMatchObject({ refresh: 0, skipped: 2 });
  });

  it("keeps a missing published-liquidity row unavailable when scheduled maintenance produces no evidence", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const prepare = vi.fn((sql: string) => ({ all: async () => ({
      results: sql.includes("FROM dex_liquidity")
        ? [{ stablecoin_id: "coin-b", pool_count: 3, chain_count: 1 }] : [],
    }) }));
    const missingRowDb = makeNoopD1({ prepare });
    vi.mocked(readDiscoveryMeta).mockResolvedValue(new Map([
      ["coin-a", { stablecoinId: "coin-a", consecutiveMisses: 10,
        lastCrawlAt: nowSec - 36 * 3600, lastHitAt: null }],
    ]));
    vi.mocked(crawlCoin).mockResolvedValueOnce({
      pools: [], unresolvedChains: [], deploymentOutcomes: [], checkedDeploymentKeys: [],
    });

    const result = await syncDexDiscovery(missingRowDb, null);

    expect(JSON.parse(result.metadata ?? "{}").tierBreakdown).toMatchObject({ refresh: 1 });
    expect(vi.mocked(upsertStagedPools)).toHaveBeenCalledWith(missingRowDb, [], undefined);
    expect(vi.mocked(upsertDexDeploymentOutcomes).mock.calls.every((call) => call[1].length === 0)).toBe(true);
    expect(prepare.mock.calls.some(([sql]) =>
      /(?:INSERT\s+INTO|UPDATE)\s+dex_liquidity\b/i.test(sql))).toBe(false);
    // The actual publication classifier still receives missing outcomes, not a
    // synthetic verified-empty result or zero-liquidity observation.
    const publicationCoverage = classifyDexPlaceholderCoverage({
      deployments: [{ chain: "ethereum", address: "0xaaa", decimals: 18 }],
      outcomeRows: [], nowSec,
    });
    expect(publicationCoverage.state).toBe("discovery-deferral");
    expect(publicationCoverage.coverage).toMatchObject({
      status: "unknown", unsupportedReasons: { deploymentCensusMissingOutcome: 1 },
    });
    expect(publicationCoverage.census.verifiedNoPoolsCount).toBe(0);
    expect(publicationCoverage.census.oldestObservedAtSec).toBeNull();
    expect(publicationCoverage.census.newestObservedAtSec).toBeNull();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadPriceValidationReferences).mockResolvedValue(mockValidationReferences);
    vi.mocked(readDiscoveryMeta).mockResolvedValue(new Map());
    vi.mocked(readDiscoveryDeploymentOutcomes).mockResolvedValue([]);
    vi.mocked(readDiscoveryTargetCursors).mockResolvedValue(new Map());
    vi.mocked(readDiscoveryRunCheckpoint).mockResolvedValue(null);
    vi.mocked(writeDiscoveryRunCheckpoint).mockResolvedValue();
    vi.mocked(incrementRunSeq).mockResolvedValue(2);
    vi.mocked(recordDiscoveryAttemptFence).mockResolvedValue();
    vi.mocked(updateDiscoveryMeta).mockResolvedValue();
    vi.mocked(upsertStagedPools).mockImplementation(async (_db, pools) => pools.length);
    vi.mocked(crawlCoin).mockResolvedValue({
      pools: [
        makeStagedPool("ethereum:0xpool1"),
        makeStagedPool("base:0xpool2"),
      ],
      unresolvedChains: [],
      deploymentOutcomes: [],
      checkedDeploymentKeys: [],
    });
  });

  function storedOutcome(observedAt: number) {
    return {
      stablecoin_id: "coin-a",
      chain: "ethereum",
      contract_address: "0xaaa",
      outcome: "verified_no_pools" as const,
      provider_set_json: JSON.stringify(getDexDiscoveryProviders("ethereum", "0xaaa")),
      reason: "A provider completed the direct-token query with no eligible pool",
      observed_pool_count: 0,
      observed_at: observedAt,
      discovery_last_crawl_at: observedAt,
      deployment_last_attempt_at: observedAt,
      deployment_fence_attribution_at: observedAt,
    };
  }

  it("skips a coin whose stored deployment outcomes are all complete and current", async () => {
    vi.mocked(readDiscoveryDeploymentOutcomes).mockResolvedValue([
      storedOutcome(Math.floor(Date.now() / 1000) - 3_600),
    ]);

    const result = await syncDexDiscovery(db, null);

    expect(crawlCoin).not.toHaveBeenCalled();
    expect(recordDiscoveryAttemptFence).not.toHaveBeenCalled();
    expect(updateDiscoveryMeta).not.toHaveBeenCalled();
    expect(readDiscoveryDeploymentOutcomes).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      coinsCrawled: 0,
      outcomeCurrentCoins: 1,
      outcomeCurrentDeployments: 1,
      tierBreakdown: { t1: 0 },
    });
  });

  it("crawls a coin whose stored deployment outcome is past its revisit bound", async () => {
    vi.mocked(readDiscoveryDeploymentOutcomes).mockResolvedValue([
      storedOutcome(Math.floor(Date.now() / 1000) - 37 * 3_600),
    ]);

    const result = await syncDexDiscovery(db, null);

    expect(vi.mocked(crawlCoin)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(crawlCoin).mock.calls[0]?.[2]).toEqual([
      { chain: "ethereum", address: "0xaaa", decimals: 18 },
    ]);
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ coinsCrawled: 1, outcomeCurrentDeployments: 0 });
  });

  it("returns the discovery contract metadata without legacy telemetry fields", async () => {
    const result = await syncDexDiscovery(db, null);

    expect(result.status).toBe("ok");
    expect(result.itemCount).toBe(1);
    expect(vi.mocked(crawlCoin)).toHaveBeenCalledTimes(1);
    expect(recordDiscoveryAttemptFence).toHaveBeenCalledWith(
      db,
      "coin-a",
      [{ chain: "ethereum", address: "0xaaa", decimals: 18 }],
      expect.any(Number),
      undefined,
    );
    expect(
      vi.mocked(recordDiscoveryAttemptFence).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(crawlCoin).mock.invocationCallOrder[0]!);
    expect(vi.mocked(upsertStagedPools)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateDiscoveryMeta)).toHaveBeenCalledWith(db, "coin-a", 2, expect.any(Number), undefined);
    expect(vi.mocked(cleanupStaging)).toHaveBeenCalledTimes(1);
    expect(cleanupStaging).toHaveBeenCalledWith(db, expect.any(Number), undefined,
      { waitOutResourceWindow: true, windowWaitLimitMs: expect.any(Number) });

    const metadata = JSON.parse(result.metadata ?? "{}") as Record<string, unknown>;
    expect(metadata.sundaeswapAdaUsd).toBeUndefined();
    expect(metadata).toMatchObject({
      coinsCrawled: 1,
      poolsDiscovered: 2,
      budgetExhausted: false,
      runSeq: 2,
      failedCoins: [],
      tierBreakdown: {
        refresh: 1,
        t1: 0,
        t2: 0,
        t3: 0,
        dormant: 0,
        skipped: 1,
      },
    });
  });

  it.each([false, true])("excludes ticker records from pool metadata with mixed sources=%s", async (mixed) => {
    const ticker = stagedPool({
      poolId: "orderbook:example:coin-a", stablecoinId: "coin-a", source: "cg_tickers",
      chain: "orderbook", protocol: "example", tvlUsd: null, volume24h: 100_000, priceUsd: 1,
    });
    const pools = mixed ? [ticker, makeStagedPool("ethereum:0xpool1")] : [ticker];
    vi.mocked(crawlCoin).mockResolvedValue({
      pools, unresolvedChains: [], deploymentOutcomes: [], checkedDeploymentKeys: [],
    });
    const result = await syncDexDiscovery(db, null);
    const metadata = JSON.parse(result.metadata ?? "{}");
    expect(metadata.poolsDiscovered).toBe(mixed ? 1 : 0);
    expect(metadata.poolsBySource).toEqual(mixed ? { dexscreener: 1 } : undefined);
    expect(upsertStagedPools).toHaveBeenCalledWith(db, pools, undefined);
    expect(updateDiscoveryMeta).toHaveBeenCalledWith(db, "coin-a", mixed ? 1 : 0, expect.any(Number), undefined);
  });

  it("keeps crawling the cohort queue when the stale-pool refresh pass fails", async () => {
    const failingRegistryDb = makeNoopD1({
      prepare: (sql: string) => ({
        all: async () => ({
          results: sql.includes("FROM dex_liquidity")
            ? [{ stablecoin_id: "coin-a", pool_count: 0, chain_count: 0 }]
            : [],
        }),
        bind: () => ({ all: async () => { throw new Error("D1_ERROR: registry read failed"); } }),
      }),
    });

    const result = await syncDexDiscovery(failingRegistryDb, "cg-key");

    expect(vi.mocked(crawlCoin).mock.calls.map((call) => call[1])).toEqual(["coin-a", "coin-b"]);
    const metadata = JSON.parse(result.metadata ?? "{}");
    expect(result.status).toBe("degraded");
    expect(metadata).toMatchObject({
      coinsCrawled: 2,
      reason: "dex-discovery-stale-pool-refresh-failed",
      stalePoolRefresh: { outcome: "failed", error: "D1_ERROR: registry read failed", requests: 0 },
    });
  });

  it("resumes the saved cohort tail without advancing its sequence and refreshes again", async () => {
    const cohortDb = makeNoopD1({
      prepare: (sql: string) => ({ all: async () => ({
        results: sql.includes("FROM dex_liquidity")
          ? [{ stablecoin_id: "coin-a", pool_count: 0, chain_count: 0 },
            { stablecoin_id: "coin-b", pool_count: 0, chain_count: 0 }]
          : [],
      }) }),
    });
    let checkpoint: DiscoveryRunCheckpoint | null = null;
    vi.mocked(readDiscoveryRunCheckpoint).mockImplementation(async () => checkpoint);
    vi.mocked(writeDiscoveryRunCheckpoint).mockImplementation(async (_db, next) => {
      checkpoint = next == null ? null : structuredClone(next);
    });
    let nowMs = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.mocked(updateDiscoveryMeta).mockImplementationOnce(async () => {
      nowMs += DEX_DISCOVERY_RUN_BUDGET_MS - DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS + 1;
    });
    try {
      const firstProgress = vi.fn(async () => {});
      const first = await syncDexDiscovery(cohortDb, null, undefined, firstProgress);
      expect(vi.mocked(crawlCoin).mock.calls.map((call) => call[1])).toEqual(["coin-a"]);
      expect(checkpoint).toEqual({
        runSeq: 2, refreshPending: false,
        pendingCandidates: [{ stablecoinId: "coin-b", tier: "refresh" }],
      });
      expect(JSON.parse(first.metadata ?? "{}")).toMatchObject({
        budgetExhausted: true, continuationPending: 1, resumedFromCheckpoint: false,
      });
      expect(firstProgress).toHaveBeenLastCalledWith(expect.objectContaining({
        stage: "deferred", itemsDone: 1, itemsTotal: 2,
      }));

      nowMs += 6 * 3600_000;
      const second = await syncDexDiscovery(cohortDb, null);
      expect(vi.mocked(crawlCoin).mock.calls.map((call) => call[1])).toEqual(["coin-a", "coin-b"]);
      expect(incrementRunSeq).toHaveBeenCalledTimes(1);
      expect(JSON.parse(second.metadata ?? "{}")).toMatchObject({
        runSeq: 2, resumedFromCheckpoint: true, continuationPending: 0,
        stalePoolRefresh: { outcome: "skipped-no-api-key" },
      });
      expect(checkpoint).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("includes initial reference reads in the wall budget and checkpoints untouched work", async () => {
    let nowMs = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.mocked(loadPriceValidationReferences).mockImplementationOnce(async () => {
      nowMs += DEX_DISCOVERY_RUN_BUDGET_MS;
      return mockValidationReferences;
    });
    try {
      const result = await syncDexDiscovery(db, null);
      expect(crawlCoin).not.toHaveBeenCalled();
      expect(cleanupStaging).not.toHaveBeenCalled();
      expect(writeDiscoveryRunCheckpoint).toHaveBeenLastCalledWith(db, {
        runSeq: 2, refreshPending: true,
        pendingCandidates: [{ stablecoinId: "coin-a", tier: "refresh" }],
      }, null, undefined);
      expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
        budgetExhausted: true, continuationPending: 1, coinsCrawled: 0,
        reason: "dex-discovery-budget-exhausted",
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("retains an unfinished candidate after result persistence fails", async () => {
    vi.mocked(upsertStagedPools).mockRejectedValueOnce(new Error("D1 unavailable"));
    const result = await syncDexDiscovery(db, null);
    expect(result.status).toBe("degraded");
    expect(writeDiscoveryRunCheckpoint).toHaveBeenLastCalledWith(db, {
      runSeq: 2, refreshPending: false,
      pendingCandidates: [{ stablecoinId: "coin-a", tier: "refresh" }],
    }, null, undefined);
  });

  it("does not advance the cohort after a failed checkpoint read", async () => {
    vi.mocked(readDiscoveryRunCheckpoint).mockRejectedValueOnce(new Error("checkpoint unavailable"));
    const result = await syncDexDiscovery(db, null);
    expect(result.status).toBe("error");
    expect(incrementRunSeq).not.toHaveBeenCalled();
    expect(crawlCoin).not.toHaveBeenCalled();
    expect(writeDiscoveryRunCheckpoint).not.toHaveBeenCalled();
  });

  it("reports a checkpoint write failure instead of claiming a durable continuation", async () => {
    vi.mocked(writeDiscoveryRunCheckpoint).mockResolvedValueOnce();
    vi.mocked(writeDiscoveryRunCheckpoint).mockRejectedValueOnce(new Error("checkpoint write failed"));
    const result = await syncDexDiscovery(db, null);
    expect(result.status).toBe("degraded");
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      reason: "dex-discovery-persistence-failed",
      persistenceFailures: ["run-checkpoint"],
    });
  });

  it("returns degraded and preserves staging when the finalization tail budget is exhausted", async () => {
    vi.mocked(incrementRunSeq).mockResolvedValue(1);

    let nowMs = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.mocked(crawlCoin).mockImplementation(async () => {
      nowMs += DEX_DISCOVERY_RUN_BUDGET_MS + 1_000;
      return {
        pools: [makeStagedPool("ethereum:0xpool1")],
        unresolvedChains: [],
        deploymentOutcomes: [{
          stablecoinId: "coin-a", chain: "ethereum", address: "0xaaa",
          outcome: "observed_pools", providers: ["coingecko"], reason: "Observed eligible pools",
          observedPoolCount: 1, observedAt: 1_700_000_000,
        }],
        checkedDeploymentKeys: [],
      };
    });

    const result = await syncDexDiscovery(db, null);

    expect(result.status).toBe("degraded");
    expect(result.itemCount).toBe(0);
    expect(vi.mocked(crawlCoin)).toHaveBeenCalledTimes(1);
    expect(recordDiscoveryAttemptFence).toHaveBeenCalledWith(
      db,
      "coin-a",
      [{ chain: "ethereum", address: "0xaaa", decimals: 18 }],
      expect.any(Number),
      undefined,
    );
    expect(vi.mocked(upsertStagedPools)).toHaveBeenCalledWith(
      db,
      [expect.objectContaining({ poolId: "ethereum:0xpool1" })],
      undefined,
    );
    expect(vi.mocked(cleanupStaging)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(cleanupStaging).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(crawlCoin).mock.invocationCallOrder[0]!);
    expect(upsertDexDeploymentOutcomes).toHaveBeenLastCalledWith(
      db,
      [expect.objectContaining({ outcome: "observed_pools", observedAt: 1_700_000_000 })],
      undefined,
      expect.anything(),
    );
    expect(updateDiscoveryMeta).not.toHaveBeenCalled();

    const metadata = JSON.parse(result.metadata ?? "{}") as Record<string, unknown>;
    expect(metadata).toMatchObject({
      coinsCrawled: 0,
      poolsDiscovered: 0,
      budgetExhausted: true,
      cleanupSkippedForBudget: false,
      deploymentOutcomesWritten: 1,
      observedDeploymentOutcomesWritten: 1,
      finalizationTailBudgetMs: DEX_DISCOVERY_FINALIZATION_TAIL_BUDGET_MS,
      runSeq: 1,
      tierBreakdown: {
        refresh: 1,
        t1: 0,
        t2: 0,
        t3: 0,
        dormant: 0,
        skipped: 1,
      },
    });

    dateNowSpy.mockRestore();
  });

  it.each(["verified_no_pools", "provider_inaccessible"] as const)(
    "preserves completed %s census evidence without advancing the exhausted crawl",
    async (outcome) => {
      let nowMs = 1_700_000_000_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
      const row = {
        stablecoinId: "coin-a", chain: "ethereum", address: "0xaaa",
        outcome, providers: ["coingecko"], observedPoolCount: 0, observedAt: 1_700_000_000,
        reason: outcome === "verified_no_pools"
          ? "A provider completed the direct-token query with no eligible pool"
          : "Provider census is not exhaustive for this chain",
      };
      vi.mocked(crawlCoin).mockImplementation(async () => {
        nowMs += DEX_DISCOVERY_RUN_BUDGET_MS + 1_000;
        return { pools: [], unresolvedChains: [], deploymentOutcomes: [row], checkedDeploymentKeys: [] };
      });

      const result = await syncDexDiscovery(db, null);

      expect(result.status).toBe("degraded");
      expect(upsertDexDeploymentOutcomes).toHaveBeenLastCalledWith(db, [row], undefined, expect.anything());
      expect(updateDiscoveryMeta).not.toHaveBeenCalled();
      expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
        coinsCrawled: 0, budgetExhausted: true,
        deploymentOutcomesWritten: 1,
        observedDeploymentOutcomesWritten: outcome === "verified_no_pools" ? 1 : 0,
        outputPublishedAt: outcome === "verified_no_pools" ? 1_700_000_000 : null,
      });
      clock.mockRestore();
    },
  );

  it("reports budget exhaustion as findings after a completed crawl publishes and advances discovery meta", async () => {
    let nowMs = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.mocked(crawlCoin).mockImplementation(async () => {
      return { pools: [makeStagedPool("ethereum:0xpool1")], unresolvedChains: [], deploymentOutcomes: [], checkedDeploymentKeys: [] };
    });
    vi.mocked(updateDiscoveryMeta).mockImplementationOnce(async () => {
      nowMs += DEX_DISCOVERY_RUN_BUDGET_MS + 1_000;
    });
    const result = await syncDexDiscovery(db, null);
    expect(result.status).toBe("ok");
    expect(result.itemCount).toBe(1);
    expect(updateDiscoveryMeta).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      budgetExhausted: true, quality: { reasons: ["dex-discovery-budget-exhausted"] },
    });
    clock.mockRestore();
  });

  it("fences prior deployment outcomes before recording a failed crawl", async () => {
    vi.mocked(crawlCoin).mockRejectedValueOnce(new Error("provider unavailable"));

    const result = await syncDexDiscovery(db, null);

    expect(result.status).toBe("ok");
    expect(JSON.parse(result.metadata ?? "{}").quality.reasons).toContain("dex-discovery-coins-failed");
    expect(buildFailedCrawlDeploymentOutcomes).toHaveBeenCalledWith({
      stablecoinId: "coin-a",
      deployments: [
        { chain: "ethereum", address: "0xaaa", decimals: 18 },
      ],
      nowSec: expect.any(Number),
    });
    expect(upsertDexDeploymentOutcomes).toHaveBeenLastCalledWith(
      db,
      [
        expect.objectContaining({
          stablecoinId: "coin-a",
          outcome: "provider_inaccessible",
        }),
      ],
      undefined,
    );
    expect(updateDiscoveryMeta).toHaveBeenCalledWith(
      db,
      "coin-a",
      0,
      expect.any(Number),
      undefined,
    );
    expect(recordDiscoveryAttemptFence).toHaveBeenCalledWith(
      db,
      "coin-a",
      [{ chain: "ethereum", address: "0xaaa", decimals: 18 }],
      expect.any(Number),
      undefined,
    );
    expect(
      JSON.parse(result.metadata ?? "{}"),
    ).toMatchObject({
      failedCoins: ["coin-a"],
      deploymentOutcomesWritten: 1,
    });
  });

  it("fences prior outcomes when result persistence fails after a successful crawl", async () => {
    vi.mocked(upsertStagedPools).mockRejectedValueOnce(
      new Error("staging persistence unavailable"),
    );

    const result = await syncDexDiscovery(db, null);

    expect(result.status).toBe("degraded");
    expect(buildFailedCrawlDeploymentOutcomes).not.toHaveBeenCalled();
    expect(upsertDexDeploymentOutcomes).toHaveBeenCalledTimes(1);
    expect(recordDiscoveryAttemptFence).toHaveBeenCalledWith(
      db,
      "coin-a",
      [{ chain: "ethereum", address: "0xaaa", decimals: 18 }],
      expect.any(Number),
      undefined,
    );
    expect(updateDiscoveryMeta).not.toHaveBeenCalled();
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      failedCoins: ["coin-a"],
      persistenceFailedCoins: ["coin-a"],
      reason: "dex-discovery-persistence-failed",
      deploymentOutcomesWritten: 0,
    });
  });

  it("persists the attempt fence before an in-flight abort", async () => {
    const controller = new AbortController();
    vi.mocked(crawlCoin).mockImplementationOnce(async () => {
      controller.abort(new Error("stop-discovery"));
      throw controller.signal.reason;
    });

    const result = await syncDexDiscovery(
      db,
      null,
      controller.signal,
    );

    expect(result.status).toBe("error");
    expect(recordDiscoveryAttemptFence).toHaveBeenCalledWith(
      db,
      "coin-a",
      [{ chain: "ethereum", address: "0xaaa", decimals: 18 }],
      expect.any(Number),
      controller.signal,
    );
    expect(
      vi.mocked(recordDiscoveryAttemptFence).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(crawlCoin).mock.invocationCallOrder[0]!);
    expect(upsertStagedPools).not.toHaveBeenCalled();
    expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({
      error: "stop-discovery",
    });
  });
});

describe("dex discovery deployment-window rotation", () => {
  const defaultStablecoins = [...discoveryFixture.stablecoins];
  const defaultTrackedMeta = new Map(discoveryFixture.trackedMetaById);
  const rotationDb = makeNoopD1({
    prepare: () => ({
      all: async () => ({ results: [{ stablecoin_id: "mega-coin", pool_count: 0, chain_count: 0 }] }),
    }),
  });

  function totalFootprintCostMs(): number {
    return discoveryFixture.footprint.reduce((sum, target) => sum + estimateDeploymentCrawlCostMs(target.chain), 0);
  }

  /** Deployment keys handed to the most recent coin crawl. */
  function lastCrawlWindow(): string[] {
    const calls = vi.mocked(crawlCoin).mock.calls;
    const coinTargets = calls[calls.length - 1]![2] as ContractDeployment[];
    return coinTargets.map(discoveryTargetCursorKey);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // The full rotation footprint still includes Scroll until the cutoff.
    vi.useFakeTimers({ toFake: ["Date"], now: (SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC - 1) * 1000 });
    // The mega-coin footprint is the only active asset, so its window is sized alone.
    discoveryFixture.stablecoins.splice(0, discoveryFixture.stablecoins.length, discoveryFixture.megaCoin);
    discoveryFixture.trackedMetaById.clear();
    discoveryFixture.trackedMetaById.set(discoveryFixture.megaCoin.id, discoveryFixture.megaCoin);
    discoveryFixture.cursorStore.clear();
    vi.mocked(readDiscoveryTargetCursors).mockImplementation(async () => new Map(discoveryFixture.cursorStore));
    vi.mocked(writeDiscoveryRunCheckpoint).mockImplementation(async (_db, _checkpoint, cursors) => {
      if (cursors == null) return;
      discoveryFixture.cursorStore.clear();
      for (const [key, value] of cursors) discoveryFixture.cursorStore.set(key, value);
    });
    // Every windowed target is reachable inside the window; the point of the test
    // is which targets a run is handed, not provider behaviour.
    vi.mocked(crawlCoin).mockImplementation(async (_db, _id, coinTargets) => ({
      pools: [],
      unresolvedChains: [],
      deploymentOutcomes: [],
      checkedDeploymentKeys: coinTargets.map(discoveryTargetCursorKey),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    discoveryFixture.stablecoins.splice(0, discoveryFixture.stablecoins.length, ...defaultStablecoins);
    discoveryFixture.trackedMetaById.clear();
    for (const [id, meta] of defaultTrackedMeta) discoveryFixture.trackedMetaById.set(id, meta);
    discoveryFixture.cursorStore.clear();
    vi.mocked(readDiscoveryTargetCursors).mockImplementation(async () => new Map());
    vi.mocked(writeDiscoveryRunCheckpoint).mockImplementation(async () => {});
  });

  it("covers the whole footprint across consecutive runs instead of repeating one prefix", async () => {
    const runsPerRotation = Math.ceil(totalFootprintCostMs() / 25_000);
    expect(runsPerRotation).toBeGreaterThan(1);

    const runWindows: string[][] = [];
    // Greedy windows leave packing slack at each budget boundary, so landing
    // the last slice can take one run beyond the raw cost quotient.
    for (let run = 0; run < runsPerRotation + 1; run++) {
      const result = await syncDexDiscovery(rotationDb, null);
      expect(result.status).toBe("ok");
      runWindows.push(lastCrawlWindow());
      const fenceCalls = vi.mocked(recordDiscoveryAttemptFence).mock.calls;
      expect(
        fenceCalls[fenceCalls.length - 1]?.[2]
          .map(discoveryTargetCursorKey),
      ).toEqual(runWindows[runWindows.length - 1]);
      expect(JSON.parse(result.metadata ?? "{}")).toMatchObject({ windowedCoins: 1 });
    }

    // Each run gets a different slice, and the union is the full census scope.
    expect(runWindows[0]).not.toEqual(runWindows[1]);
    expect(new Set(runWindows.flat())).toEqual(
      new Set(discoveryFixture.footprint.map(discoveryTargetCursorKey)),
    );
  });

  it("resumes mixed-chain windows without Scroll and skips Scroll-only assets at cutoff", async () => {
    vi.setSystemTime(SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC * 1000);
    const scroll = discoveryFixture.footprint.find(({ chain }) => chain === "scroll")!;
    const retiredCoin = { id: "scroll-only", symbol: "SO", contracts: [scroll] };
    discoveryFixture.stablecoins.push(retiredCoin);
    discoveryFixture.trackedMetaById.set(retiredCoin.id, retiredCoin);
    discoveryFixture.cursorStore.set(discoveryFixture.megaCoin.id, discoveryTargetCursorKey(scroll));
    const actual = await vi.importActual<typeof import("../deployment-outcomes")>("../deployment-outcomes");
    vi.mocked(buildStaticInaccessibleDeploymentOutcomes).mockImplementation(actual.buildStaticInaccessibleDeploymentOutcomes);
    try {
      const visited = new Set<string>();
      for (let run = 0; run <= Math.ceil(totalFootprintCostMs() / 25_000); run++) {
        await syncDexDiscovery(rotationDb, null);
        for (const key of lastCrawlWindow()) visited.add(key);
      }
      expect(visited).toEqual(new Set(discoveryFixture.footprint.filter(({ chain }) => chain !== "scroll").map(discoveryTargetCursorKey)));
      expect(vi.mocked(crawlCoin).mock.calls.every(([, id, targets]) => id !== retiredCoin.id && targets.every(({ chain }) => chain !== "scroll"))).toBe(true);
      expect(vi.mocked(recordDiscoveryAttemptFence).mock.calls.every(([, id, targets]) => id !== retiredCoin.id && targets.every(({ chain }) => chain !== "scroll"))).toBe(true);
      const staticRows = vi.mocked(upsertDexDeploymentOutcomes).mock.calls[0]?.[1];
      expect(staticRows).toEqual(expect.arrayContaining([expect.objectContaining({ stablecoinId: retiredCoin.id, chain: "scroll", outcome: "provider_inaccessible" }), expect.objectContaining({ stablecoinId: discoveryFixture.megaCoin.id, chain: "scroll", outcome: "provider_inaccessible" })]));
    } finally {
      vi.mocked(buildStaticInaccessibleDeploymentOutcomes).mockImplementation(() => []);
    }
  });

  function currentDeployments(current: ContractDeployment[]) {
    const at = Math.floor(Date.now() / 1000) - 3600;
    vi.mocked(readDiscoveryDeploymentOutcomes).mockResolvedValueOnce(current.map(({ chain, address }) => ({
      stablecoin_id: discoveryFixture.megaCoin.id, chain, contract_address: address,
      provider_set_json: JSON.stringify(getDexDiscoveryProviders(chain, address)),
      outcome: "observed_pools", observed_pool_count: 1, observed_at: at,
      reason: "At least one eligible direct-token pool was observed",
      discovery_last_crawl_at: at, deployment_last_attempt_at: at, deployment_fence_attribution_at: at,
    })));
  }

  it("skips a current deployment immediately after the saved cursor", async () => {
    await syncDexDiscovery(rotationDb, null);
    const [cursor, fresh, next] = lastCrawlWindow();
    if (!cursor || !next) throw new Error("Expected at least three deployments in the first window");
    discoveryFixture.cursorStore.set(discoveryFixture.megaCoin.id, cursor);
    currentDeployments(discoveryFixture.footprint.filter(t => discoveryTargetCursorKey(t) === fresh));
    await syncDexDiscovery(rotationDb, null);
    expect(lastCrawlWindow()[0]).toBe(next);
  });

  it("crawls just the remaining deployment when the due set fits the budget", async () => {
    const { footprint } = discoveryFixture;
    currentDeployments(footprint.slice(1));
    const run = await syncDexDiscovery(rotationDb, null);
    expect(lastCrawlWindow()).toEqual(footprint.slice(0, 1).map(discoveryTargetCursorKey));
    expect(JSON.parse(run.metadata ?? "{}")).toMatchObject({ windowedCoins: 0, windowedDeploymentsDeferred: 0 });
  });

  it("reaches the tail when the previous window is current but earlier deployments are due again", async () => {
    const visited = new Set<string>();
    let previous: ContractDeployment[] = [];
    for (let i = 0; i < Math.ceil(totalFootprintCostMs() / 25_000) + 1; i++) {
      currentDeployments(previous);
      const run = await syncDexDiscovery(rotationDb, null);
      const window = lastCrawlWindow();
      expect(JSON.parse(run.metadata!)).toMatchObject({ outcomeCurrentDeployments: previous.length,
        windowedDeploymentsDeferred: discoveryFixture.footprint.length - previous.length - window.length });
      expect(vi.mocked(recordDiscoveryAttemptFence).mock.calls.at(-1)?.[2].map(discoveryTargetCursorKey)).toEqual(window);
      for (const t of previous) expect(window).not.toContain(discoveryTargetCursorKey(t));
      for (const key of window) visited.add(key);
      previous = discoveryFixture.footprint.filter(t => window.includes(discoveryTargetCursorKey(t)));
    }
    expect(visited).toEqual(new Set(discoveryFixture.footprint.map(discoveryTargetCursorKey)));
  });

  it("advances past a window whose crawl failed so it cannot block the rotation", async () => {
    await syncDexDiscovery(rotationDb, null);
    const firstWindow = lastCrawlWindow();

    vi.mocked(crawlCoin).mockRejectedValueOnce(new Error("provider unavailable"));
    await syncDexDiscovery(rotationDb, null);
    const failedWindow = lastCrawlWindow();
    await syncDexDiscovery(rotationDb, null);
    const thirdWindow = lastCrawlWindow();

    expect(failedWindow).not.toEqual(firstWindow);
    expect(thirdWindow).not.toEqual(failedWindow);
  });

  it("holds the cursor when no provider reached the window", async () => {
    vi.mocked(crawlCoin).mockImplementation(async () => ({
      pools: [],
      unresolvedChains: [],
      deploymentOutcomes: [],
      checkedDeploymentKeys: [],
    }));

    await syncDexDiscovery(rotationDb, null);
    const firstWindow = lastCrawlWindow();
    await syncDexDiscovery(rotationDb, null);
    const secondWindow = lastCrawlWindow();

    expect(discoveryFixture.cursorStore.size).toBe(0);
    expect(secondWindow).toEqual(firstWindow);
  });
});
