import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";
import { DEX_ROUTE_CAPABILITY_MATRIX_VERSION } from "@shared/lib/p4-exit-route-capability-policy";
import type { CurvePool, CurvePoolEntry, LlamaPool, PoolEntry } from "../dex-liquidity/types";
import { mergeStagedPools } from "../dex-liquidity/staging-merge";
import { buildStagedPoolWriteback } from "../dex-liquidity/staged-pool-writeback";
import { createKnownPoolIdentityIndex } from "../dex-liquidity/pool-identity";
import { makeStagedPoolRow } from "../dex-liquidity/__tests__/staging-merge.test-support";
import { buildChainAddressToId, buildSymbolToChainScopedIds, makeApiPool } from "../dex-liquidity/__tests__/fetch-primary.test-support";
import { buildCurveLookups } from "../dex-liquidity/fetch-primary";
import { attachDefiLlamaCurvePoolIdentities } from "../dex-liquidity/defillama-curve-identity";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import { assessPoolRejectionCoverage, processPoolMetrics, scopePoolRejections } from "../dex-liquidity/process-pools";
import { dexLiquidityDegradedReason } from "../dex-liquidity/orchestrator-metadata";
import { buildPoolFingerprint } from "../dex-liquidity/pool-helpers";
import { accumulateGlobalAggregate, rebuildMetricsFromPools, summarizeRetainedPoolVolume, type GlobalPoolAggregateEntry } from "../dex-liquidity/scoring-helpers";
import {
  convertToGtNewPools as convertToGtNewPoolsImpl,
  extractPriceObservations as extractPriceObservationsImpl,
  DIRECT_API_POOL_MIN_TVL_USD,
  DIRECT_API_PRICE_MIN_TVL_USD,
  hydrateDirectApiPoolMetadata,
  normalizeDexApiPoolsForMerge,
  type DexApiPool,
} from "../../lib/dex-api-common";
import {
  buildUniswapV4ExecutionCandidateKey,
  type UniswapV4ExecutionCandidate,
} from "../measured-execution/inventory";
import {
  UNISWAP_V4_HOOK_FREE_ADDRESS,
  computeUniswapV4PoolId,
} from "../measured-execution/uniswap-v4";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { computeStablecoinScores } from "../dex-liquidity/scoring";
import { persistScores } from "../dex-liquidity/persistence";

import { QUOTER_V2_REVIEWED_SHADOW_POOLS } from "@shared/lib/measured-execution-deployment-policies";
function makePool(overrides: Partial<LlamaPool>): LlamaPool {
  return {
    pool: "0xpool",
    chain: "Ethereum",
    project: "curve",
    symbol: "USDT-USDC",
    tvlUsd: 100_000,
    volumeUsd1d: 10_000,
    volumeUsd7d: 70_000,
    stablecoin: true,
    underlyingTokens: null,
    apyBase: null,
    apyReward: null,
    apy: 0,
    sigma: 0,
    exposure: "multi",
    count: 0,
    ...overrides,
  };
}

function makeCurveEntry(overrides: Partial<CurvePoolEntry>): CurvePoolEntry {
  return {
    A: 100,
    balanceRatio: 0.8,
    tvl: 1_000_000,
    registryId: "stableswap",
    isMetaPool: false,
    creationTs: 0,
    balanceDetails: [],
    tokenPrices: {},
    ...overrides,
  };
}

const noV3 = () => ({ uniV3PoolFees: new Map(), uniV3SymbolFees: new Map() });
const USDC_USDT_SYMBOLS = new Map<string, string[]>([
  ["USDT", ["usdt-tether"]],
  ["USDC", ["usdc-circle"]],
]);
const ETH_USDC_USDT_ADDRS = new Map<string, string>([
  ["ethereum:0xusdt", "usdt-tether"],
  ["ethereum:0xusdc", "usdc-circle"],
]);

function runProcess(
  overrides: Partial<Parameters<typeof processPoolMetrics>[0]> & { pools: LlamaPool[] },
) {
  return processPoolMetrics({
    dexProjects: new Set(["curve"]),
    symbolToChainScopedIds: new Map(),
    chainAddressToId: new Map(),
    curvePoolMap: new Map(),
    ...noV3(),
    ...overrides,
  });
}

describe("processPoolMetrics", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("labels the reviewed EURW pool at its actual 1bp fee without claiming measured execution", () => {
    const policy = QUOTER_V2_REVIEWED_SHADOW_POOLS[0];
    const { metrics } = processPoolMetrics({
      pools: [makePool({
        pool: policy.poolAddress, chain: policy.chain, project: policy.protocol, symbol: "EURW-USDC",
        underlyingTokens: policy.poolTokens.map((token) => token.address), poolMeta: "0.01%",
      })],
      dexProjects: new Set(["uniswap-v3"]),
      chainAddressToId: new Map(policy.poolTokens.map((token) => [`monad:${token.address}`, token.trackedAssetId])),
      symbolToChainScopedIds: new Map(), curvePoolMap: new Map(),
      ...noV3(),
    });
    const pool = metrics.get("eurw-newrails")!.pools[0]!;
    expect(pool).toMatchObject({
      poolId: `monad:${policy.poolAddress}`, poolType: "uniswap-v3-1bp", tvlUsd: 100_000,
      extra: { feeTier: 1, measurement: { balanceMeasured: false, priceMeasured: false } },
    });
    expect(pool.extra?.measuredExecutionTarget).toBeUndefined();
  });

  it.each([
    { ratio: null, measured: false },
    { ratio: 0, measured: true },
  ] as const)("persists Curve balance availability ($ratio)", async ({ ratio, measured }) => {
    const { db, sqlite } = createLatestSchemaSqlite();
    const nowSec = 1_790_000_000;
    try {
      const { metrics } = processPoolMetrics({
        pools: [makePool({
          pool: "0xcurve", symbol: "USDC-USDT", count: 365, apyBase: 1, apy: 1,
        })],
        dexProjects: new Set(["curve"]),
        symbolToChainScopedIds: buildSymbolToChainScopedIds(new Map([["USDC", ["usdc-circle"]]]), ["ethereum"]),
        chainAddressToId: new Map(),
        curvePoolMap: new Map([["ethereum:0xcurve", makeCurveEntry({
          balanceRatio: ratio,
          balanceDetails: ratio == null ? undefined : [
            { symbol: "USDC", balancePct: 0, isTracked: true },
            { symbol: "USDT", balancePct: 100, isTracked: false },
          ],
          tvl: 100_000,
        })]]),
        ...noV3(), volumeObservedAtSec: nowSec,
      });
      const processed = metrics.get("usdc-circle")!.pools[0]!;
      expect(processed.extra?.measurement?.balanceMeasured).toBe(measured);
      expect(processed.extra?.balanceRatio).toBe(measured ? 0 : undefined);
      expect(processed.extra?.balanceDetails).toEqual(measured ? [
        { symbol: "USDC", balancePct: 0, isTracked: true },
        { symbol: "USDT", balancePct: 100, isTracked: false },
      ] : undefined);
      expect(processed.extra?.qualityAdjustedTvl).toBe(measured ? 0 : 85_000);
      expect(processed.extra?.effectiveTvl).toBe(measured ? 0 : 85_000);
      expect(processed.extra?.stressIndex).toBe(measured ? 35 : 0);
      const scored = await computeStablecoinScores(
        db, metrics, new Map(), undefined, nowSec, new Map(), undefined, new Map(), "none", nowSec,
      );
      expect(scored.scores.get("usdc-circle")).toMatchObject({
        weightedBalanceRatio: measured ? 0 : null,
        balanceMeasuredTvlUsd: measured ? 100_000 : 0,
      });
      await persistScores(db, scored.scoredMetrics, scored.scores, scored.globalAgg, nowSec, scored.tvlStabilityMap);
      const stored = sqlite.prepare(
        "SELECT top_pools_json, weighted_balance_ratio, balance_measured_tvl_usd FROM dex_liquidity_run_rows WHERE stablecoin_id = ?",
      ).get("usdc-circle") as {
        top_pools_json: string; weighted_balance_ratio: number | null; balance_measured_tvl_usd: number;
      };
      expect(stored.weighted_balance_ratio).toBe(measured ? 0 : null);
      expect(stored.balance_measured_tvl_usd).toBe(measured ? 100_000 : 0);
      const storedPools: PoolEntry[] = JSON.parse(stored.top_pools_json);
      expect(storedPools[0]?.extra?.measurement?.balanceMeasured).toBe(measured);
      expect(storedPools[0]?.extra?.balanceRatio).toBe(measured ? 0 : undefined);
      expect(storedPools[0]?.extra?.balanceDetails).toEqual(processed.extra?.balanceDetails);
    } finally {
      sqlite.close();
    }
  });

  it("retains same-pair UUID deployments and counts identical provider repeats once per coin and globally", () => {
    const first = makePool({ pool: "10000000-0000-4000-8000-000000000000", project: "uniswap-v3",
      underlyingTokens: ["0xusdc", "0xusdt"], poolMeta: "0.01%" });
    const second = { ...first, pool: "20000000-0000-4000-8000-000000000000", tvlUsd: 200_000, poolMeta: "0.05%" };
    const { metrics, rejections } = processPoolMetrics({
      pools: [first, { ...first }, second],
      dexProjects: new Set(["uniswap-v3"]),
      symbolToChainScopedIds: new Map(),
      chainAddressToId: new Map([["ethereum:0xusdc", "usdc-circle"], ["ethereum:0xusdt", "usdt-tether"]]),
      curvePoolMap: new Map(), ...noV3(), volumeObservedAtSec: 1000,
    });
    expect(rejections).toEqual([]);
    for (const metric of metrics.values()) {
      expect(rebuildMetricsFromPools(metric.pools)).toMatchObject({ totalTvlUsd: 300_000, poolCount: 2 });
      expect(metric.pools.map((pool) => pool.poolId)).toEqual([
        `ethereum:defillama:${first.pool}`, `ethereum:defillama:${second.pool}`,
      ]);
      expect(metric.pools[0]?.candidateFingerprint).toBe(metric.pools[1]?.candidateFingerprint);
    }
    const seen = new Map<string, GlobalPoolAggregateEntry>();
    const protocolTvl: Record<string, number> = {};
    const chainTvl: Record<string, number> = {};
    const chains = new Set<string>();
    const deltas = [...metrics.values()].map((metric) =>
      accumulateGlobalAggregate(metric.pools, protocolTvl, chainTvl, chains, seen));
    expect(deltas.reduce((sum, delta) => sum + delta.totalTvl, 0)).toBe(300_000);
    expect(deltas.reduce((sum, delta) => sum + delta.poolCount, 0)).toBe(2);
    expect(summarizeRetainedPoolVolume([...seen.values()].map((pool) => ({
      tvlUsd: pool.tvl, reading: pool.reading,
    })), { asOfSec: 1000, maxObservationAgeSec: 72 * 3600 }).totalVolume24hUsd).toBe(20_000);
  });

  it("indexes exact v3 fee tiers of admitted rows per credited coin, treating non-string poolMeta as unavailable", () => {
    const healthy = makePool({ pool: "10000000-0000-4000-8000-000000000000", project: "uniswap-v3",
      underlyingTokens: ["0xusdc", "0xusdt"], poolMeta: "0.01%" });
    const { concentratedFeeTiers, rejections } = processPoolMetrics({
      pools: [healthy, { ...healthy, pool: "20000000-0000-4000-8000-000000000000", poolMeta: "0.05%", volumeUsd1d: -1 },
        { ...healthy, pool: "30000000-0000-4000-8000-000000000000", poolMeta: { fee: "0.3%" } as unknown as string }],
      dexProjects: new Set(["uniswap-v3"]), symbolToChainScopedIds: new Map(),
      chainAddressToId: new Map([["ethereum:0xusdc", "usdc-circle"], ["ethereum:0xusdt", "usdt-tether"]]),
      curvePoolMap: new Map(), ...noV3(),
    });
    expect(rejections).toMatchObject([{ reason: "invalid-pool-volume" }]);
    expect([...concentratedFeeTiers.byCoinPair].map(([key, tiers]) => [key.split("|")[0], [...tiers]]))
      .toEqual(["usdc-circle", "usdt-tether"].map((id) => [id, [[100, [null]]]]));
  });

  it.each(["tvlUsd", "volumeUsd1d", "poolMeta"] as const)("quarantines conflicting provider %s in either arrival order", (field) => {
    const first = makePool({ pool: "same-provider-uuid", project: "uniswap-v3", poolMeta: "0.01%" });
    const conflict = { ...first, [field]: field === "poolMeta" ? "0.05%" : 200_000 };
    const healthy = { ...first, pool: "healthy-provider-uuid" };
    for (const pools of [[first, conflict, healthy], [conflict, first, healthy]]) {
      const { metrics, rejections } = processPoolMetrics({
        pools, dexProjects: new Set(["uniswap-v3"]),
        symbolToChainScopedIds: buildSymbolToChainScopedIds(new Map([["USDC", ["usdc-circle"]]]), ["ethereum"]),
        chainAddressToId: new Map(), curvePoolMap: new Map(), ...noV3(),
      });
      expect(metrics.get("usdc-circle")?.pools.map((pool) => pool.poolId)).toEqual(["ethereum:defillama:healthy-provider-uuid"]);
      expect(rejections).toMatchObject([{
        reason: "conflicting-pool-observations", poolIds: ["same-provider-uuid"],
        count: 2, tvlUsd: field === "tvlUsd" ? 300_000 : 200_000,
        details: [expect.objectContaining({ source: "defillama-yields", protocol: "uniswap-v3",
          chain: "ethereum", poolId: first.pool, stablecoinIds: ["usdc-circle"] }), expect.anything()],
      }]);
      expect(assessPoolRejectionCoverage(scopePoolRejections(rejections, new Set(["uniswap-v3"])),
        new Map([["usdc-circle", 200_000]]), new Map([["usdc-circle", 100_000]])).reason).toBe("material-pool-rejections");
    }
  });

  it("quarantines conflicting physical Curve aliases before attributing either coin", () => {
    const address = "0xabc0000000000000000000000000000000000000";
    const tokens = ["0xusdc", "0xusdt"];
    const first = makePool({ pool: "first-provider-uuid", underlyingTokens: tokens });
    const second = { ...first, pool: "second-provider-uuid", volumeUsd1d: 20_000 };
    for (const pools of [[first, second], [second, first]]) {
      const { metrics, rejections } = processPoolMetrics({
        pools, dexProjects: new Set(["curve"]), symbolToChainScopedIds: new Map(),
        chainAddressToId: new Map([["ethereum:0xusdc", "usdc-circle"], ["ethereum:0xusdt", "usdt-tether"]]),
        curvePoolMap: new Map([[buildPoolFingerprint("ethereum", "curve", tokens)!,
          makeCurveEntry({ poolAddress: address })]]),
        ...noV3(),
      });
      expect(metrics.size).toBe(0);
      expect(rejections).toEqual([expect.objectContaining({
        reason: "conflicting-pool-observations", count: 2, tvlUsd: 200_000,
      })]);
    }
  });

  it.each([true, false])("keeps poolsPro-attached sUSDat twins distinct (NG observed: %s)", async (ngObserved) => {
    const large = "0x04710a7b238386da58efad8b65e150e5e17aa522";
    const small = "0x6206ca315c2fcdd2a857b47efb285aa12c529a7a";
    const coins = [
      { symbol: "USDC", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
      { symbol: "SUSDAT", address: "0xd166337499e176bbc38a1fbd113ab144e5bd2df7" },
    ];
    const poolData = [{ ...makeApiPool(large, coins, 2_190_317), registryId: "factory-twocrypto" }];
    if (ngObserved) poolData.push(makeApiPool(small, coins, 4_549));
    const lookups = await buildCurveLookups([{ data: { poolData: poolData as CurvePool[] } }], new Map(), new Map(), new Map());
    const row = { project: "curve-dex", symbol: "USDC-SUSDAT", underlyingTokens: coins.map((coin) => coin.address) };
    // #2142 twins resolve only through general poolsPro identity attachment.
    const twins = [["21d224c9-fe8d-571f-89e4-b234858a0aae", large, 2_190_317], ["a5ed9aac-3cec-4c88-b996-94b6cc76c2fe", small, 13_401]] as const;
    const pools = twins.map(([pool, , tvlUsd]) => makePool({ ...row, pool, tvlUsd }));
    expect(attachDefiLlamaCurvePoolIdentities(pools, { data: twins.map(([pool, address]) => (
      { ...row, pool, chain: "Ethereum", pool_old: `${address}-ethereum` })) })).toBe(2);
    const { metrics, rejections } = processPoolMetrics({
      pools,
      dexProjects: new Set([row.project]), symbolToChainScopedIds: new Map(),
      chainAddressToId: new Map([[`ethereum:${coins[0].address}`, "usdc-circle"], [`ethereum:${coins[1].address}`, "susdat-saturn"]]),
      ...lookups, ...noV3(),
    });
    expect(rejections).toEqual([]);
    if (!ngObserved) {
      const staged = makeStagedPoolRow({
        pool_id: `ethereum:${small}`, stablecoin_id: "susdat-saturn", chain: "ethereum",
        protocol: "curve", dex_id: "curve", tvl_usd: 13_401, refreshed_at: Math.floor(Date.now() / 1000),
        base_token: coins[1].address, quote_token: coins[0].address,
      });
      const db = makeNoopD1({ prepare: () => ({ bind: () => ({ all: async () => ({ results: [staged] }) }) }) });
      const merged = await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), staged.refreshed_at, new Map());
      expect(merged.skippedByExactIdentityCount).toBe(1);
    }
    expect(metrics.get("susdat-saturn")?.pools).toMatchObject([
      { poolId: `ethereum:${large}`, tvlUsd: 2_190_317 },
      { poolId: `ethereum:${small}`, tvlUsd: ngObserved ? 4_549 : 13_401 },
    ]);
  });

  it("keeps exact native Curve identity and excludes inflated two-token discovery duplicates", async () => {
    const now = 1_710_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const address = "0x4ebdf703948ddcea3b11f675b4d1fba9d2414a14";
    const tokens = [
      "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e",
      "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      "0xd533a949740bb3306d119cc777fa900ba034cd52",
    ];
    const native = makeCurveEntry({ poolAddress: address, tvl: 2_800_000, registryId: "factory-tricrypto" });
    const pool = makePool({ pool: "llama-pool-uuid", symbol: "CRVUSD-WETH-CRV",
      underlyingTokens: tokens, tvlUsd: 2_900_000 });
    const { metrics } = processPoolMetrics({
      // Aliases of the same proven physical pool must not count twice either.
      pools: [pool, { ...pool, pool: "another-llama-uuid" }],
      dexProjects: new Set(["curve"]),
      symbolToChainScopedIds: new Map(),
      chainAddressToId: new Map([[`ethereum:${tokens[0]}`, "crvusd-curve"]]),
      curvePoolMap: new Map([[buildPoolFingerprint("ethereum", "curve", tokens)!, native]]),
      ...noV3(),
    });
    const staged = makeStagedPoolRow({
      pool_id: `ethereum:${address}`, stablecoin_id: "crvusd-curve", chain: "ethereum",
      protocol: "curve", dex_id: "curve", tvl_usd: 878_858_169,
      base_token: tokens[0], quote_token: tokens[1], price_usd: 1, refreshed_at: now,
    });
    const db = makeNoopD1({ prepare: () => ({ bind: () => ({ all: async () => ({ results: [staged] }) }) }) });
    const result = await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), now, new Map());
    const metric = metrics.get("crvusd-curve")!;
    expect(metric.pools).toHaveLength(1);
    expect(metric.pools[0]).toMatchObject({ poolId: `ethereum:${address}`, tvlUsd: 2_800_000 });
    expect(rebuildMetricsFromPools(metric.pools).totalTvlUsd).toBe(2_800_000);
    expect(result.skippedByExactIdentityCount).toBe(1);
    expect(result.mergedCount).toBe(0);
  });

  it.each(["uniswap-v3", "dex-alias", "yearn-finance", "", null])("scopes %s", (project) => {
    const coin = "usdc-circle";
    const renamed = project === "dex-alias";
    const yearn = project === "yearn-finance";
    const dexProjects = new Set(["curve", "uniswap-v3"]);
    const bad = makePool({ project: project as string, symbol: renamed ? "USDC" : "",
      underlyingTokens: [renamed || !project ? "0xusdc" : "0x0000000000000000000000000000000000000000"],
      exposure: yearn ? "single" : "multi", tvlUsd: yearn ? 143_399_064 : 50_000,
      volumeUsd1d: renamed ? -1 : 10_000 });
    const input = { dexProjects, symbolToChainScopedIds: buildSymbolToChainScopedIds(new Map([["USDC", [coin]]]), ["ethereum"]),
      chainAddressToId: new Map([["ethereum:0xusdc", coin]]), curvePoolMap: new Map(), ...noV3() };
    const result = processPoolMetrics({ ...input, pools: [bad, makePool({ pool: "healthy", tvlUsd: 50_000 })] });
    const scoped = scopePoolRejections([...result.rejections, ...result.rejections], dexProjects, new Set(["yearn-finance"]));
    expect(scoped[0]).toMatchObject({ reason: renamed ? "invalid-pool-volume" : "invalid-pool-identity", count: 2, tvlUsd: bad.tvlUsd * 2,
      scope: yearn ? "non-dex-project" : project === "uniswap-v3" ? "dex-project" : "unknown-project" });
    const loss = assessPoolRejectionCoverage(scoped, new Map([[coin, 100_000]]),
      new Map([[coin, rebuildMetricsFromPools(result.metrics.get(coin)!.pools).totalTvlUsd]]));
    expect(loss.material).toBe(yearn ? false : renamed ? true : null);
    expect(dexLiquidityDegradedReason({ criticalSourceFailures: [], persistence: {}, historicalSnapshot: {},
      analysis: { previousCoverageBaselineAvailable: true, sourceCoverage: { poolRejectionCoverage: loss } },
    } as unknown as Parameters<typeof dexLiquidityDegradedReason>[0]))
      .toBe(yearn ? null : renamed ? "material-pool-rejections" : "pool-rejection-attribution-unavailable");
    if (yearn) for (const twin of [bad, { ...bad, exposure: "multi", underlyingTokens: null }]) {
      expect(processPoolMetrics({ ...input, pools: [{ ...twin, symbol: "USDC" }] }).metrics.size).toBe(0);
    }
  });

  it("rethrows internal processing exceptions", () => {
    const invariant = new Error("metric invariant failed");
    const pool = makePool({ pool: "0xinvariant", symbol: "USDC-USDC", tvlUsd: 150_000 });
    Object.defineProperty(pool, "count", {
      get() {
        throw invariant;
      },
    });
    expect(() =>
      runProcess({
        pools: [pool],
        symbolToChainScopedIds: buildSymbolToChainScopedIds(new Map([["USDC", ["usdc-circle"]]]), ["ethereum"]),
      }),
    ).toThrow(invariant);
  });

  it("does not apply Curve symbol fallback enrichment to non-Curve DeFiLlama rows", () => {
    const curvePoolMap = new Map<string, CurvePoolEntry>([
      [
        "ethereum:USDC-USDT",
        makeCurveEntry({
          A: 700,
          balanceRatio: 0.2,
          registryId: "factory-stable-ng",
          balanceDetails: [
            { symbol: "USDT", balancePct: 80, isTracked: true },
            { symbol: "USDC", balancePct: 20, isTracked: true },
          ],
        }),
      ],
    ]);

    const { metrics } = runProcess({
      pools: [
        makePool({
          pool: "uuid-uniswap-v3",
          project: "uniswap-v3",
          symbol: "USDT-USDC",
          tvlUsd: 500_000,
          volumeUsd1d: 25_000,
          underlyingTokens: ["0xusdt", "0xusdc"],
        }),
      ],
      dexProjects: new Set(["uniswap-v3"]),
      symbolToChainScopedIds: buildSymbolToChainScopedIds(USDC_USDT_SYMBOLS, ["ethereum"]),
      chainAddressToId: ETH_USDC_USDT_ADDRS,
      curvePoolMap,
    });

    const usdt = metrics.get("usdt-tether");
    const pool = usdt?.pools[0];
    expect(pool?.poolType).toBe("uniswap-v3-5bp");
    expect(pool?.extra?.amplificationCoefficient).toBeUndefined();
    expect(pool?.extra?.registryId).toBeUndefined();
    expect(pool?.extra?.measurement?.balanceMeasured).toBe(false);
    expect(rebuildMetricsFromPools(usdt?.pools ?? []).totalTvlForBalance).toBe(0);
  });

  it("matches pools without mutating canonical addresses, protects symbol collisions, and enriches pool extras", () => {
    const nowMs = Date.UTC(2026, 0, 1);
    vi.spyOn(Date, "now").mockReturnValue(nowMs);

    const symbolToIds = new Map<string, string[]>([
      ...USDC_USDT_SYMBOLS,
      ["USDE", ["usde-ethena"]],
      ["DAI", ["dai-makerdao"]],
      ["CUSD", ["cusd-cap", "cusd-celo"]],
    ]);
    const chains = ["ethereum", "base"];
    const chainAddressToId = buildChainAddressToId(new Map([["0xusdt", "usdt-tether"]]), chains);
    const curvePoolMap = new Map<string, CurvePoolEntry>([
      [
        "ethereum:0xcurve1",
        makeCurveEntry({
          A: 700,
          balanceRatio: 0.8,
          registryId: "main-stableswap",
          tvl: 900_000,
          creationTs: Math.floor(nowMs / 1000) - 200 * 86_400,
          balanceDetails: [
            { symbol: "USDT", balancePct: 0.52, isTracked: true },
            { symbol: "USDC", balancePct: 0.48, isTracked: true },
          ],
        }),
      ],
      [
        "ethereum:USDC-USDT",
        makeCurveEntry({
          A: 80,
          balanceRatio: 0.5,
          registryId: "tricrypto-factory",
          isMetaPool: true,
          permanentLiquidity: { lpShare: 0.5, chain: "ethereum", lpToken: "0x1", holder: "0x2", proof: "burn-address", verifiedAtBlock: 1 },
          creationTs: Math.floor(nowMs / 1000) - 100 * 86_400,
          balanceDetails: [
            { symbol: "USDT", balancePct: 0.5, isTracked: true },
            { symbol: "USDC", balancePct: 0.5, isTracked: true },
          ],
        }),
      ],
    ]);

    const { metrics } = runProcess({
      pools: [
        makePool({ pool: "0xdust", tvlUsd: 5_000 }),
        makePool({ pool: "0xabsurd", tvlUsd: 2e12 }),
        makePool({ pool: "0xblocked", project: "retro", tvlUsd: 50_000 }),
        makePool({ pool: "0xnotdex", project: "not-in-whitelist", tvlUsd: 50_000 }),
        makePool({ pool: "0xlending", exposure: "single", tvlUsd: 50_000 }),
        makePool({ pool: "0xcurve1", tvlUsd: 1_000_000, volumeUsd1d: 200_000, volumeUsd7d: 1_400_000, underlyingTokens: ["0xusdt", "0xusdc-new"], apyBase: 4, apy: 10, count: 30 }),
        makePool({ pool: "0xcurve2", tvlUsd: 750_000, volumeUsd1d: 60_000, volumeUsd7d: 420_000 }),
        makePool({ pool: "0xuni1", project: "uniswap-v3", symbol: "USDT-DAI", tvlUsd: 500_000, volumeUsd1d: 100_000, volumeUsd7d: 700_000, apyBase: 0.02, apy: 0.005, count: 45 }),
        makePool({ pool: "0xuni2", project: "uniswap-v3", symbol: "USDC-USDE", tvlUsd: 400_000, volumeUsd1d: 80_000, volumeUsd7d: 560_000, apyBase: 0, apy: 0, count: 20 }),
        makePool({ pool: "0xaero", chain: "Base", project: "aerodrome", symbol: "USDC-USDT", tvlUsd: 300_000, volumeUsd1d: 90_000, volumeUsd7d: 630_000, count: 12 }),
        makePool({ pool: "0xcollision", project: "sushiswap", symbol: "CUSD-USDT", tvlUsd: 200_000, volumeUsd1d: 50_000, volumeUsd7d: 350_000, count: 10 }),
      ],
      dexProjects: new Set(["curve", "uniswap-v3", "aerodrome", "sushiswap"]),
      symbolToChainScopedIds: buildSymbolToChainScopedIds(symbolToIds, chains),
      chainAddressToId,
      curvePoolMap,
      uniV3PoolFees: new Map([["ethereum:0xuni1", 100]]),
      uniV3SymbolFees: new Map([["ethereum:USDC:USDE", 3000]]),
    });

    expect(chainAddressToId.get("ethereum:0xusdc-new")).toBeUndefined();
    expect(metrics.has("cusd-cap")).toBe(false);
    expect(metrics.has("cusd-celo")).toBe(false);

    const usdt = metrics.get("usdt-tether");
    expect(usdt).toBeDefined();
    const rebuiltUsdt = rebuildMetricsFromPools(usdt?.pools ?? []);
    expect(rebuiltUsdt).toMatchObject({
      totalTvlUsd: 2_650_000,
      poolCount: 5,
      protocolTvl: { curve: 1_650_000, "uniswap-v3": 500_000, aerodrome: 300_000, sushiswap: 200_000 },
      chainTvl: { ethereum: 2_350_000, base: 300_000 },
      totalTvlForBalance: 1_650_000,
      organicTvlWeightedSum: 860_000,
      totalTvlForOrganic: 1_400_000,
      oldestPoolDays: 200,
    });

    const curveAddressPool = usdt?.pools.find((pool) => pool.poolId === "ethereum:defillama:0xcurve1");
    expect(curveAddressPool).toMatchObject({
      poolType: "curve-stableswap-high-a",
      extra: {
        amplificationCoefficient: 700, balanceRatio: 0.8, registryId: "main-stableswap",
        isMetaPool: false, organicFraction: 0.4, pairQuality: 1, maturityDays: 200, effectiveTvl: 643988,
      },
    });

    const curveFallbackPool = usdt?.pools.find((pool) => pool.poolId === "ethereum:defillama:0xcurve2");
    expect(curveFallbackPool).toMatchObject({
      poolType: "curve-cryptoswap",
      extra: { amplificationCoefficient: 80, isMetaPool: true, registryId: "tricrypto-factory", maturityDays: 100, effectiveTvl: 132583 },
    });
    expect(curveFallbackPool?.extra?.permanentLiquidity).toBeUndefined();

    expect(usdt?.pools.find((pool) => pool.poolId === "ethereum:defillama:0xuni1")).toMatchObject({
      poolType: "uniswap-v3-1bp",
      extra: { feeTier: 1, organicFraction: 1, maturityDays: 45 },
    });

    const usdc = metrics.get("usdc-circle");
    expect(rebuildMetricsFromPools(usdc?.pools ?? [])).toMatchObject({ poolCount: 3, totalTvlUsd: 1_450_000 });
    expect(usdc?.pools.find((pool) => pool.poolId === "ethereum:defillama:0xuni2")).toMatchObject({
      poolType: "uniswap-v3-30bp",
      extra: { feeTier: 30, organicFraction: 0, maturityDays: 20 },
    });
    expect(usdc?.pools.find((pool) => pool.poolId === "base:defillama:0xaero")?.poolType).toBe("aerodrome-volatile");

    const usde = metrics.get("usde-ethena");
    expect(rebuildMetricsFromPools(usde?.pools ?? []).poolCount).toBe(1);
    expect(usde?.pools[0]?.poolType).toBe("uniswap-v3-30bp");
  });

  it("does not learn wrapper addresses from positional DeFiLlama symbols", () => {
    const chainAddressToId = new Map<string, string>([["base:0xusr", "usr-resolv"]]);
    const { metrics } = runProcess({
      pools: [
        makePool({
          chain: "Base", symbol: "AAVEGHO-USR", underlyingTokens: ["0xusr", "0xwabasgho"],
          tvlUsd: 200_000, volumeUsd1d: 50_000, volumeUsd7d: 350_000,
        }),
      ],
      symbolToChainScopedIds: buildSymbolToChainScopedIds(new Map([["USR", ["usr-resolv"]]]), ["base"]),
      chainAddressToId,
    });

    expect(chainAddressToId.get("base:0xwabasgho")).toBeUndefined();
    expect(rebuildMetricsFromPools(metrics.get("usr-resolv")?.pools ?? [])).toMatchObject({ poolCount: 1, totalTvlUsd: 200_000 });
  });

  it("disables the DEX whitelist filter when the project index is empty", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { metrics } = runProcess({
      pools: [makePool({ pool: "0xfree", project: "unknown-dex", tvlUsd: 75_000, volumeUsd1d: 9_000 })],
      dexProjects: new Set(),
      symbolToChainScopedIds: buildSymbolToChainScopedIds(USDC_USDT_SYMBOLS, ["ethereum"]),
    });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[dex-liquidity] DEX project index is empty — project whitelist filter disabled for this run"),
    );
    expect(rebuildMetricsFromPools(metrics.get("usdt-tether")?.pools ?? []).poolCount).toBe(1);
    expect(rebuildMetricsFromPools(metrics.get("usdc-circle")?.pools ?? []).poolCount).toBe(1);
  });

  it("skips blocked dead DEX variants including bunni", () => {
    const { metrics } = runProcess({
      pools: [
        makePool({ pool: "0xbunni-root", project: "bunni", underlyingTokens: ["0xusdt", "0xusdc"] }),
        makePool({ pool: "0xbunni-eth", project: "bunni-ethereum", underlyingTokens: ["0xusdt", "0xusdc"] }),
      ],
      dexProjects: new Set(["bunni", "bunni-ethereum"]),
      symbolToChainScopedIds: buildSymbolToChainScopedIds(USDC_USDT_SYMBOLS, ["ethereum"]),
      chainAddressToId: ETH_USDC_USDT_ADDRS,
    });

    expect(metrics.size).toBe(0);
  });

  it.each([[NaN, 5, 0], [3, Infinity, 100_000]])("handles organic inputs %s/%s", (apyBase, apy, organicTvl) => {
    const { metrics } = runProcess({
      pools: [makePool({ apyBase, apy })],
      symbolToChainScopedIds: buildSymbolToChainScopedIds(USDC_USDT_SYMBOLS, ["ethereum"]),
    });
    expect(rebuildMetricsFromPools(metrics.get("usdt-tether")!.pools).totalTvlForOrganic).toBe(organicTvl);
  });

  it("normalizes top-pool project labels for DeFiLlama Orca rows", () => {
    const usdcMint = "EPjFWdd5AufqSSqeM2qA5N8Y7W5a4d8nQv1F6P5a6X1";
    const usdtMint = "Es9vMFrzaCERmJfrF4H2FY6q2JvE4YJzS83p2wM8wus";
    const { metrics } = runProcess({
      pools: [
        makePool({
          chain: "Solana", project: "orca-dex", symbol: "USDC-USDT",
          underlyingTokens: [usdcMint, usdtMint], tvlUsd: 500_000, volumeUsd1d: 100_000, volumeUsd7d: 700_000,
        }),
      ],
      dexProjects: new Set(["orca-dex"]),
      symbolToChainScopedIds: buildSymbolToChainScopedIds(USDC_USDT_SYMBOLS, ["solana"]),
      chainAddressToId: new Map([[`solana:${usdcMint}`, "usdc-circle"], [`solana:${usdtMint}`, "usdt-tether"]]),
    });

    expect(metrics.get("usdc-circle")?.pools[0]?.project).toBe("orca");
    expect(metrics.get("usdt-tether")?.pools[0]?.project).toBe("orca");
  });

  it("Curve metapool counts its base-LP leg: full usdTotal, not Curve's base-pool-excluded total", () => {
    // LUSD/3Crv regression: excluding the 3Crv leg published $4.3M of a $12.9M pool.
    const curvePoolMap = new Map<string, CurvePoolEntry>([
      [
        "ethereum:0xmetapool",
        makeCurveEntry({
          balanceRatio: 0.49,
          balanceRatioById: { "usdc-circle": 1, "usdt-tether": 0.49 },
          registryId: "factory-meta",
          isMetaPool: true,
          tvl: 100_000_000,
          balanceDetails: [
            { symbol: "USDC", balancePct: 33, isTracked: true },
            { symbol: "USDT", balancePct: 67, isTracked: true },
          ],
        }),
      ],
    ]);
    const { metrics } = runProcess({
      pools: [makePool({ pool: "0xmetapool", symbol: "USDC-USDT", tvlUsd: 100_000_000, underlyingTokens: ["0xusdc", "0xusdt"], count: 5 })],
      symbolToChainScopedIds: buildSymbolToChainScopedIds(USDC_USDT_SYMBOLS, ["ethereum"]),
      chainAddressToId: ETH_USDC_USDT_ADDRS,
      curvePoolMap,
    });

    const usdc = metrics.get("usdc-circle");
    expect(usdc).toBeDefined();
    expect(rebuildMetricsFromPools(usdc?.pools ?? [])).toMatchObject({
      totalTvlUsd: 100_000_000,
      protocolTvl: { curve: 100_000_000 },
      qualityAdjustedTvl: 85_000_000,
      effectiveTvl: 85_000_000,
    });
    expect(usdc?.pools[0]?.tvlUsd).toBe(100_000_000);
    expect(usdc?.pools[0]?.extra?.measurement?.balanceMeasured).toBe(true);
    // v7.2: each coin reads its own side; only over-held USDT is penalised.
    expect(usdc?.pools[0]?.extra?.balanceRatio).toBe(1);
    expect(metrics.get("usdt-tether")?.pools[0]?.extra?.balanceRatio).toBe(0.49);
  });

  it("joins UUID-id DeFiLlama rows to Curve pools via the coin-set fingerprint", () => {
    const USDC = "0x00000000000000000000000000000000000000c1";
    const USDT = "0x00000000000000000000000000000000000000c2";
    const chainAddressToId = buildChainAddressToId(new Map([[USDC, "usdc-circle"], [USDT, "usdt-tether"]]), ["ethereum"]);
    const symbolToChainScopedIds = buildSymbolToChainScopedIds(new Map(), ["ethereum"]);
    const entry = makeCurveEntry({
      A: 200,
      executionCoins: [
        { address: USDC, symbol: "USDC", decimals: 6, balance: 5_000_000, usdPrice: 1 },
        { address: USDT, symbol: "USDT", decimals: 6, balance: 5_000_000, usdPrice: 0.9995 },
      ],
    });
    const fingerprintKey = buildPoolFingerprint("ethereum", "curve", [USDC, USDT]);
    expect(fingerprintKey).not.toBeNull();

    // Production DeFiLlama yields rows carry UUID pool ids, never addresses.
    const uuidRow = makePool({
      pool: "4dbfda50-1111-2222-3333-444455556666",
      project: "curve-dex",
      symbol: "USDC-USDT",
      tvlUsd: 1_500_000,
      underlyingTokens: [USDT, USDC],
      count: 3,
    });

    const { metrics } = runProcess({
      pools: [uuidRow],
      dexProjects: new Set(["curve-dex"]),
      symbolToChainScopedIds,
      chainAddressToId,
      curvePoolMap: new Map([[fingerprintKey!, entry]]),
    });

    const usdc = metrics.get("usdc-circle");
    expect(usdc).toBeDefined();
    const topPool = usdc!.pools[0]!;
    // Address-grade fingerprint match: Curve's TVL replaces the row's own TVL.
    expect(topPool.tvlUsd).toBe(1_000_000);
    expect(topPool.extra?.ammExecutionModel).toMatchObject({ source: "curve", invariant: "stableswap", amplification: 100 });

    // A reviewed lock follows the join, never onto a row naming another pool address.
    const poolAddress = "0x00000000000000000000000000000000000000a1";
    const permanentLiquidity = { lpShare: 0.5, chain: "ethereum", lpToken: "0x1", holder: "0x2", proof: "burn-address", verifiedAtBlock: 1 };
    const lockOn = (pool: string) => runProcess({
      pools: [{ ...uuidRow, pool }],
      dexProjects: new Set(["curve-dex"]),
      symbolToChainScopedIds,
      chainAddressToId,
      curvePoolMap: new Map([
        [`ethereum:${poolAddress}`, { ...entry, poolAddress, permanentLiquidity }],
        [fingerprintKey!, { ...entry, poolAddress, permanentLiquidity }],
      ]),
    }).metrics.get("usdc-circle")?.pools[0]?.extra?.permanentLiquidity;
    expect([lockOn(uuidRow.pool), lockOn(poolAddress), lockOn(poolAddress.replace("a1", "a2"))])
      .toEqual([permanentLiquidity, permanentLiquidity, undefined]);
  });

  it("retains an exact-address Curve invariant gate for P4 completeness", () => {
    const USDC = "0x00000000000000000000000000000000000000c1";
    const WETH = "0x00000000000000000000000000000000000000c2";
    const fingerprintKey = buildPoolFingerprint("ethereum", "curve", [USDC, WETH])!;
    const { metrics } = runProcess({
      pools: [
        makePool({
          pool: "4dbfda50-1111-2222-3333-444455556666",
          project: "curve-dex",
          symbol: "USDC-WETH",
          tvlUsd: 10_000_000,
          underlyingTokens: [USDC, WETH],
          count: 3,
        }),
      ],
      dexProjects: new Set(["curve-dex"]),
      chainAddressToId: buildChainAddressToId(new Map([[USDC, "usdc-circle"]]), ["ethereum"]),
      curvePoolMap: new Map([[fingerprintKey, makeCurveEntry({
        A: 20_000_000,
        registryId: "factory-twocrypto",
        executionCoins: [
          { address: USDC, symbol: "USDC", decimals: 6, balance: 5_000_000, usdPrice: 1 },
          { address: WETH, symbol: "WETH", decimals: 18, balance: 2_000, usdPrice: 2_500 },
        ],
      })]]),
    });

    expect(metrics.get("usdc-circle")?.pools[0]?.extra).toMatchObject({
      executionCapabilityGate: { family: "curve-cryptoswap", reason: "unsupported-invariant" },
    });
    expect(metrics.get("usdc-circle")?.pools[0]?.extra?.ammExecutionModel).toBeUndefined();
  });

  it("promotes a uniquely TVL-matched active Curve CryptoSwap row to an exact measured target", async () => {
    const CRVUSD = "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e", WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
    const ACTIVE_POOL = "0x313698667d7fdd6789a9bc70821309ff891e729a", ACTIVE_SIBLING = "0xd9ff8396554a0d18b2cfbec53e1979b7ecce8373";
    const E = "ethereum:", eA = E + ACTIVE_POOL, chainAddressToId = buildChainAddressToId(new Map([[CRVUSD, "crvusd-curve"]]), ["ethereum", "monad"]);
    const symbolToChainScopedIds = buildSymbolToChainScopedIds(new Map(), ["ethereum"]), fp = buildPoolFingerprint("ethereum", "curve", [CRVUSD, WBTC])!;
    const candidate = makeCurveEntry({ poolAddress: ACTIVE_POOL, apiIsBroken: false, A: 5e4, tvl: 46403371, registryId: "factory-twocrypto", executionCoins: [{ address: CRVUSD, symbol: "crvUSD", decimals: 18, balance: 23e6, usdPrice: 1 }, { address: WBTC, symbol: "WBTC", decimals: 8, balance: 360, usdPrice: 65e3 }] });
    const retainedPool = makePool({ pool: "128b253a-0903-476f-9a70-6007b336e395", project: "curve-dex", symbol: "CRVUSD-WBTC", tvlUsd: 46360886, underlyingTokens: [CRVUSD, WBTC], count: 63 });
    const runFull = (curvePoolCandidatesByFingerprint: Map<string, CurvePoolEntry[]>, ov: Partial<Parameters<typeof processPoolMetrics>[0]> = {}) =>
      processPoolMetrics({ pools: [retainedPool], dexProjects: new Set(["curve-dex"]), symbolToChainScopedIds, chainAddressToId, curvePoolMap: new Map([[eA, candidate], [E + ACTIVE_SIBLING, { ...candidate, poolAddress: ACTIVE_SIBLING, tvl: 7494912 }]]), ...noV3(), uniV3ExecutionCandidates: new Map(), stablecoinPriceById: new Map([["crvusd-curve", 0.9998]]), measuredTargetCapturedAt: 17525e5, validationReferences: undefined, curvePoolCandidatesByFingerprint, ...ov });
    const retained = runFull(new Map([[fp, [candidate, { ...candidate, poolAddress: ACTIVE_SIBLING, tvl: 7494912 }]]])).metrics.get("crvusd-curve")?.pools[0];
    expect([retained?.tvlUsd, retained?.extra?.registryId, retained?.extra?.executionCapabilityGate]).toEqual([46360886, undefined, undefined]);
    expect(retained?.extra?.measuredExecutionTarget).toMatchObject({ adapterProfileId: "curve-cryptoswap-get-dy-v1", stablecoinId: "crvusd-curve", poolId: eA, retainedTvlUsd: 46360886, retainedPoolPriceUsd: 0.9998 });
    const proj = (p: typeof retained) => { const c = structuredClone(p); if (c?.extra) { delete c.extra.measuredExecutionTarget; delete c.extra.executionCapabilityGate; } return c; };
    expect(proj(retained)).toEqual(proj(runFull(new Map()).metrics.get("crvusd-curve")?.pools[0]));

    const b = `0x${"b".repeat(40)}`, c = `0x${"c".repeat(40)}`, mk = (pool: string, tvlUsd: number, chain = "Ethereum") => ({ ...retainedPool, pool, tvlUsd, chain });
    const curvePoolMap = new Map([[eA, candidate], [E + b, makeCurveEntry({ poolAddress: b, tvl: 4500 })], [fp, candidate], [`${E}CRVUSD-WBTC`, candidate]]);
    const pm = (pools: LlamaPool[], ex: Partial<Parameters<typeof processPoolMetrics>[0]> = {}) => runFull(new Map(), { pools, curvePoolMap, ...ex });
    const ps = (r: ReturnType<typeof pm>) => r.metrics.get("crvusd-curve")?.pools ?? [];
    const l1 = pm([mk(ACTIVE_POOL, 463e5), mk(b, 13400), mk(c, 13400), mk(ACTIVE_POOL, 5e4, "Monad")]);
    expect([l1.rejections, ps(l1).map((p) => [p.poolId, p.tvlUsd])]).toEqual([[], [[eA, 46403371], [E + b, 4500], [E + c, 13400], [`monad:${ACTIVE_POOL}`, 5e4]]]);
    expect(buildStagedPoolWriteback(l1.metrics, 17525e5).pools.map((p) => p.poolId)).toEqual(expect.arrayContaining([eA, `monad:${ACTIVE_POOL}`]));
    const now = Math.floor(Date.now() / 1e3), db = makeNoopD1({ prepare: () => ({ bind: () => ({ all: async () => ({ results: [makeStagedPoolRow({ pool_id: eA, stablecoin_id: "crvusd-curve", protocol: "curve", dex_id: "curve", tvl_usd: 463e5, base_token: CRVUSD, quote_token: WBTC, discovered_at: now, refreshed_at: now })] }) }) }) });
    expect((await mergeStagedPools(db, l1.metrics, createKnownPoolIdentityIndex(), now, chainAddressToId)).skippedByExactIdentityCount).toBe(1);
    const g2c = pm([mk(ACTIVE_POOL, 463e5), mk("u-b", 13400)]);
    expect([g2c.rejections.length, ps(g2c).map((p) => p.poolId)]).toEqual([0, [eA, `${E}defillama:u-b`]]);
    const sml = mk("u-2", 13400), tw = { curveBelowFloorTwinFingerprints: new Set([fp]) };
    for (const o of [[retainedPool, sml], [sml, retainedPool]]) {
      const r = pm(o, { ...tw, curvePoolCandidatesByFingerprint: new Map([[fp, [candidate]]]) });
      expect([r.rejections.length, ps(r).length, ps(r).find((p) => p.tvlUsd === 46360886)?.extra?.measuredExecutionTarget?.poolId]).toEqual([0, 2, eA]);
    }
    expect([sml, mk("u-3", 46e6)].map((p) => ps(pm([p], tw))[0]?.poolId)).toEqual([`${E}defillama:u-2`, eA]);
  });

  it("keeps unresolved Curve joins in the exact-capability denominator", () => {
    const USDC = "0x00000000000000000000000000000000000000c1";
    const USDT = "0x00000000000000000000000000000000000000c2";
    const POOL_A = "0x00000000000000000000000000000000000000a1";
    const POOL_B = "0x00000000000000000000000000000000000000b1";
    const chainAddressToId = buildChainAddressToId(new Map([[USDC, "usdc-circle"], [USDT, "usdt-tether"]]), ["ethereum"]);
    const entry = makeCurveEntry({
      executionCoins: [
        { address: USDC, symbol: "USDC", decimals: 6, balance: 5_000_000, usdPrice: 1 },
        { address: USDT, symbol: "USDT", decimals: 6, balance: 5_000_000, usdPrice: 1 },
      ],
    });
    const symbolKey = "ethereum:USDC-USDT";
    const cases: Array<{ name: string; curvePoolMap: Map<string, CurvePoolEntry> }> = [
      { name: "no Curve map entry", curvePoolMap: new Map() },
      { name: "symbol-only fallback", curvePoolMap: new Map([[symbolKey, entry]]) },
      {
        name: "ambiguous coin-set fingerprint",
        // buildCurveLookups retains both exact addresses and the diagnostic
        // symbol fallback, but deletes the shared fingerprint as ambiguous.
        curvePoolMap: new Map([
          [`ethereum:${POOL_A}`, entry],
          [`ethereum:${POOL_B}`, { ...entry, A: 200 }],
          [symbolKey, entry],
        ]),
      },
    ];

    for (const testCase of cases) {
      const { metrics } = runProcess({
        pools: [
          makePool({
            pool: "4dbfda50-1111-2222-3333-444455556666",
            project: "curve-dex",
            symbol: "USDC-USDT",
            tvlUsd: 1_500_000,
            underlyingTokens: [USDC, USDT],
            count: 3,
          }),
        ],
        dexProjects: new Set(["curve-dex"]),
        chainAddressToId,
        curvePoolMap: testCase.curvePoolMap,
      });
      const retainedPools = metrics.get("usdc-circle")?.pools ?? [];
      expect(retainedPools, testCase.name).toHaveLength(1);
      expect(retainedPools[0]?.extra, testCase.name).toMatchObject({
        executionCapabilityGate: { family: "curve-stableswap", reason: "exact-pool-join-unresolved" },
      });
      expect(retainedPools[0]?.extra?.ammExecutionModel, testCase.name).toBeUndefined();

      const routeResult = buildP4DexExitRouteObservations({ stablecoinId: "usdc-circle", retainedPools, observedAt: 1_000 });
      expect(routeResult.coverage, testCase.name).toMatchObject({
        capabilityMatrixVersion: DEX_ROUTE_CAPABILITY_MATRIX_VERSION,
        retainedPoolCount: 1,
        scoreEligiblePoolCount: 0,
        scoreEligibleCapabilityPoolCount: 1,
        unsupportedPoolCount: 1,
        unsupportedReasons: { "executionCapabilityGate:curve-stableswap:exact-pool-join-unresolved": 1 },
      });
    }
  });

  it("keeps DL TVL and volume while measuring the negative-indexed thUSD exact pool", () => {
    // Initialize block 24974199 / Graph block 26088668, captured 2026-09-30:
    // https://etherscan.io/tx/0xdbfd03418344a5db0e0910874e6b15da64bd8edff032253e20de67e709918d7c
    const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const thusd = "0xa3fe5c7596024e6811e14f029937d5bd8ae485b3";
    const poolId = "0xb30bf32e26a35328286df33c17dd01e1051b5e3a0ec55a4a211e6957594b5a0d";
    const candidate: UniswapV4ExecutionCandidate = {
      chain: "ethereum", poolId, feePips: 100, tickSpacing: 1,
      hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS, activeLiquidity: "1215742317323",
      tvlUsd: -222031.942086, token0Price: 0.9988856322499521, token1Price: 1.0011156109509132,
      tokens: [{ address: usdc, symbol: "USDC", decimals: 6 }, { address: thusd, symbol: "thUSD", decimals: 6 }],
    };
    const key = buildUniswapV4ExecutionCandidateKey("ethereum", [usdc, thusd], 100)!;
    const run = (candidates: UniswapV4ExecutionCandidate[]) => runProcess({
      pools: [makePool({
        pool: poolId, project: "uniswap-v4", symbol: "USDC-THUSD",
        tvlUsd: 5_561_855, underlyingTokens: [usdc, thusd], poolMeta: "0.01%",
      })],
      dexProjects: new Set(["uniswap-v4"]),
      chainAddressToId: new Map([[`ethereum:${usdc}`, "usdc-circle"], [`ethereum:${thusd}`, "thusd-theo"]]),
      stablecoinPriceById: new Map([["usdc-circle", 1], ["thusd-theo", 1]]),
      measuredTargetCapturedAt: 1_790_748_609,
      uniswapV4ExecutionCandidates: new Map([[key, candidates]]),
    }).metrics.get("thusd-theo")!;
    const measured = run([candidate]);
    const unresolved = run([]);
    expect(measured.pools).toHaveLength(1);
    expect(measured.pools[0]).toMatchObject({
      poolId: `ethereum:${poolId}`, tvlUsd: 5_561_855, volumeUsd1d: 10_000, volumeUsd7d: 70_000,
      extra: { measuredExecutionTarget: { poolId: `ethereum:${poolId}`, tokenIn: { trackedAssetId: "thusd-theo" } } },
    });
    expect(rebuildMetricsFromPools(measured.pools)).toMatchObject({ totalTvlUsd: 5_561_855, poolCount: 1 });
    expect(unresolved.pools).toHaveLength(1);
    expect(unresolved.pools[0]).toMatchObject({ tvlUsd: 5_561_855, volumeUsd1d: 10_000, volumeUsd7d: 70_000 });
    expect(unresolved.pools[0]?.extra?.executionCapabilityGate?.reason).toBe("target-unresolved");
  });

  it("attaches V4 targets only for one exact hook-free candidate", () => {
    const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
    const poolId = computeUniswapV4PoolId({
      currency0: USDC, currency1: USDT, feePips: 100, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    });
    const candidate: UniswapV4ExecutionCandidate = {
      chain: "ethereum", poolId, feePips: 100, tickSpacing: 1, hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
      activeLiquidity: "1000000", tvlUsd: 2_000_000, token0Price: 1, token1Price: 1,
      tokens: [{ address: USDC, symbol: "USDC", decimals: 6 }, { address: USDT, symbol: "USDT", decimals: 6 }],
    };
    const key = buildUniswapV4ExecutionCandidateKey("ethereum", [USDC, USDT], 100)!;
    const run = (
      candidates: UniswapV4ExecutionCandidate[],
      retainedId = "4dbfda50-1111-2222-3333-444455556666",
      retainedTokens = [USDC, USDT],
      poolMeta: string | null = "Uniswap V4 0.01%",
    ) => runProcess({
      pools: [makePool({
        pool: retainedId, project: "uniswap-v4-ethereum", poolMeta, symbol: "USDC-USDT",
        tvlUsd: 2_000_000, underlyingTokens: retainedTokens,
      })],
      dexProjects: new Set(["uniswap-v4-ethereum"]),
      symbolToChainScopedIds: buildSymbolToChainScopedIds(USDC_USDT_SYMBOLS, ["ethereum"]),
      chainAddressToId: buildChainAddressToId(new Map([[USDC, "usdc-circle"], [USDT, "usdt-tether"]]), ["ethereum"]),
      uniV3ExecutionCandidates: new Map(),
      stablecoinPriceById: new Map([["usdc-circle", 1], ["usdt-tether", 1]]),
      measuredTargetCapturedAt: 1_785_000_000,
      validationReferences: undefined,
      curvePoolCandidatesByFingerprint: new Map(),
      uniswapV4ExecutionCandidates: new Map([[key, candidates]]),
    }).metrics.get("usdc-circle")?.pools[0];

    expect(run([candidate])?.extra?.measuredExecutionTarget).toMatchObject({
      adapterProfileId: "uniswap-v4-hook-free-quoter-v1",
      poolId: `ethereum:${poolId}`,
      hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    });
    expect(run([candidate])?.extra?.executionCapabilityGate).toBeUndefined();
    expect(run([candidate], poolId, [USDT.toUpperCase().replace("0X", "0x"), USDC], null)?.extra?.measuredExecutionTarget).toBeDefined();

    const unresolvedGate = { executionCapabilityGate: { family: "measured-execution", reason: "target-unresolved" } };
    expect(run([candidate], poolId, [USDC, "0x0000000000000000000000000000000000000001"])?.extra).toMatchObject(unresolvedGate);
    expect(run([{ ...candidate, activeLiquidity: "0" }])?.extra).toMatchObject(unresolvedGate);

    const hookedCollision: UniswapV4ExecutionCandidate = {
      ...candidate,
      poolId: `0x${"1".repeat(64)}`,
      hookAddress: "0x0000000000000000000000000000000000000001",
    };
    expect(run([candidate, hookedCollision])?.extra).toMatchObject(unresolvedGate);
    expect(run([candidate, hookedCollision])?.extra?.measuredExecutionTarget).toBeUndefined();
  });
});

const PRICE_ASSESSED_AT = 100_000;
const QUOTE_OBSERVED_AT = PRICE_ASSESSED_AT - 60;

const MOCK_POOL: DexApiPool = {
  source: "fluid",
  chain: "ethereum",
  poolAddress: "0xpool1",
  poolType: "fluid-dex",
  tokens: [
    { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC", decimals: 6 },
    { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT", decimals: 6 },
  ],
  price: 0.9998,
  ratioObservedAtSec: PRICE_ASSESSED_AT - 20,
  tvlUsd: 500_000,
  volume24hUsd: 100_000,
  feeRate: 0.0001,
  balances: [250_000, 250_000],
};

function datedMarketPrices(prices: Map<string, number>) {
  return Object.assign(prices, { marketMarks: new Map([...prices].map(([id, priceUsd]) => [
    id, { priceUsd, observedAtSec: QUOTE_OBSERVED_AT, source: "kraken+coinbase" },
  ])) });
}

function buildContractMetaByChainAddress(
  entries: Array<
    [string, { stablecoinId: string; symbol: string; decimals: number | null; source: "contract" | "tradedContract" }]
  >,
  chains: string[],
): Map<
  string,
  { stablecoinId: string; symbol: string; decimals: number | null; source: "contract" | "tradedContract" }
> {
  const result = new Map<
    string,
    { stablecoinId: string; symbol: string; decimals: number | null; source: "contract" | "tradedContract" }
  >();
  for (const chain of chains) {
    for (const [address, meta] of entries) {
      result.set(`${chain.toLowerCase()}:${address.toLowerCase()}`, meta);
    }
  }
  return result;
}

function convertToGtNewPools(
  pools: DexApiPool[],
  addressToId: Map<string, string>,
  symbolToIds: Map<string, string[]> = new Map(),
  trackedStablecoinPrices?: Map<string, number>,
) {
  const chains = [...new Set(pools.map((pool) => pool.chain.toLowerCase()))];
  const effectiveTrackedPrices =
    trackedStablecoinPrices ?? new Map([...new Set(addressToId.values())].map((stablecoinId) => [stablecoinId, 1]));
  return convertToGtNewPoolsImpl(
    pools,
    buildChainAddressToId(addressToId, chains),
    buildSymbolToChainScopedIds(symbolToIds, chains),
    undefined,
    effectiveTrackedPrices,
    undefined,
    undefined,
    PRICE_ASSESSED_AT,
  );
}

function extractPriceObservations(
  pools: DexApiPool[],
  addressToId: Map<string, string>,
  symbolToIds: Map<string, string[]> = new Map(),
  trackedStablecoinPrices?: Map<string, number>,
) {
  const chains = [...new Set(pools.map((pool) => pool.chain.toLowerCase()))];
  const effectiveTrackedPrices =
    trackedStablecoinPrices ?? new Map([...new Set(addressToId.values())].map((stablecoinId) => [stablecoinId, 1]));
  return extractPriceObservationsImpl(
    pools,
    buildChainAddressToId(addressToId, chains),
    buildSymbolToChainScopedIds(symbolToIds, chains),
    undefined,
    datedMarketPrices(effectiveTrackedPrices),
    PRICE_ASSESSED_AT,
  );
}

const usdcAddressMap = () => new Map([["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"]]);

describe("convertToGtNewPools", () => {
  it("matches pool token address to stablecoin ID", () => {
    const addressToId = usdcAddressMap();
    const symbolToIds = new Map<string, string[]>();
    const result = convertToGtNewPools([MOCK_POOL], addressToId, symbolToIds);
    expect(result.get("usdc")).toHaveLength(1);
    expect(result.get("usdc")![0].sourceFamily).toBe("direct_api");
    expect(result.get("usdc")![0].poolType).toBe("fluid-dex");
  });

  it("falls back to symbol matching when the token address is missing", () => {
    const addressToId = new Map<string, string>();
    const symbolToIds = new Map([["USDC", ["usdc"]]]);
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [{ address: "", symbol: "USDC", decimals: 6 }, MOCK_POOL.tokens[1]!],
    };
    const result = convertToGtNewPools([pool], addressToId, symbolToIds);
    expect(result.get("usdc")).toHaveLength(1);
  });

  it("does not fall back to symbol matching when an unknown address is present", () => {
    const addressToId = new Map<string, string>();
    const symbolToIds = new Map([["USDC", ["usdc"]]]);
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [{ address: "0xunknown-usdc", symbol: "USDC", decimals: 6 }, MOCK_POOL.tokens[1]!],
    };
    const result = convertToGtNewPools([pool], addressToId, symbolToIds);
    expect(result.size).toBe(0);
  });

  it("skips pools below TVL threshold", () => {
    const pool = { ...MOCK_POOL, tvlUsd: 5_000 };
    const addressToId = usdcAddressMap();
    const result = convertToGtNewPools([pool], addressToId, new Map());
    expect(result.size).toBe(0);
  });

  it("skips tokens not matching any stablecoin", () => {
    const result = convertToGtNewPools([MOCK_POOL], new Map(), new Map());
    expect(result.size).toBe(0);
  });

  it("matches both tokens when both are tracked stablecoins", () => {
    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);
    const result = convertToGtNewPools([MOCK_POOL], addressToId, new Map());
    expect(result.get("usdc")).toHaveLength(1);
    expect(result.get("usdt")).toHaveLength(1);
  });

  it("sets correct GtNewPool fields", () => {
    const addressToId = usdcAddressMap();
    const result = convertToGtNewPools([MOCK_POOL], addressToId, new Map());
    const gtPool = result.get("usdc")![0];
    expect(gtPool.address).toBe("0xpool1");
    expect(gtPool.chain).toBe("ethereum");
    expect(gtPool.dexId).toBe("fluid");
    expect(gtPool.name).toContain("fluid:");
    expect(gtPool.tvlUsd).toBe(500_000);
    expect(gtPool.volume24hUsd).toBe(100_000);
    expect(gtPool.maturityDays).toBe(30);
    expect(gtPool.symbol).toContain("USDC");
  });

  it("retains a ratio-derived price with a verified ratio clock and an admitted market mark", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [
        { address: "0xusr", symbol: "USR", decimals: 18 },
        { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6 },
      ],
      price: 0.99,
    };
    const addressToId = new Map([
      ["0xusr", "usr-resolv"],
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc-circle"],
    ]);

    const result = convertToGtNewPools(
      [pool],
      addressToId,
      new Map(),
      datedMarketPrices(new Map([
        ["usr-resolv", 0.99],
        ["usdc-circle", 1],
      ])),
    );

    expect(result.get("usdc-circle")![0]).toMatchObject({
      price: expect.closeTo(1), priceObservedAt: QUOTE_OBSERVED_AT,
      priceCounterparty: {
        stablecoinId: "usr-resolv", priceUsd: 0.99, observedAtSec: QUOTE_OBSERVED_AT, source: "kraken+coinbase",
      },
      measurement: { priceMeasured: true },
    });
  });

  it("sets price to 0 when pool.price is null and no priceUsd", () => {
    const pool = { ...MOCK_POOL, price: null };
    const addressToId = usdcAddressMap();
    const result = convertToGtNewPools([pool], addressToId, new Map());
    expect(result.get("usdc")![0].price).toBe(0);
  });

  it("tolerates null direct-API token symbols without crashing", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [
        { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: null as unknown as string, decimals: 6 },
        { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT", decimals: 6 },
      ],
    };
    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);

    const result = convertToGtNewPools([pool], addressToId, new Map());
    const gtPool = result.get("usdc")![0];

    expect(gtPool.symbol).toContain("0xA0b86991");
  });

  it("hydrates missing tracked token symbols from contract metadata before formatting pair labels", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      balancesNormalized: true,
      tokens: [
        { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "", decimals: 0 },
        { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "", decimals: 0 },
      ],
    };
    const chains = ["ethereum"];
    const contractMetaByChainAddress = buildContractMetaByChainAddress(
      [
        [
          "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
          { stablecoinId: "usdc", symbol: "USDC", decimals: 6, source: "contract" },
        ],
        [
          "0xdAC17F958D2ee523a2206206994597C13D831ec7",
          { stablecoinId: "usdt", symbol: "USDT", decimals: 6, source: "contract" },
        ],
      ],
      chains,
    );
    hydrateDirectApiPoolMetadata([pool], contractMetaByChainAddress);

    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);
    const result = convertToGtNewPools([pool], addressToId, new Map());
    const gtPool = result.get("usdc")![0];

    expect(pool.tokens[0]?.symbol).toBe("USDC");
    expect(pool.tokens[0]?.decimals).toBe(6);
    expect(gtPool.symbol).toBe("USDC / USDT");
  });

  it("applies correct quality multiplier for pool type", () => {
    const addressToId = usdcAddressMap();
    const result = convertToGtNewPools([MOCK_POOL], addressToId, new Map());
    // fluid-dex quality multiplier is 0.85
    expect(result.get("usdc")![0].qualityMultiplier).toBe(0.85);
  });

  it("preserves measured balance and fee detail for direct API pools", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      source: "raydium",
      poolType: "raydium-clmm",
      feeRate: 0.0001,
      balances: [200_000, 300_000],
    };
    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);

    const result = convertToGtNewPools([pool], addressToId, new Map());
    const gtPool = result.get("usdc")![0];

    expect(gtPool.feeTierBps).toBe(1);
    // v7.2: only the over-held side is imbalanced.
    expect(gtPool.balanceRatio).toBe(1);
    expect(result.get("usdt")![0].balanceRatio).toBeCloseTo(2 / 3, 2);
    expect(gtPool.balanceDetails).toEqual([
      { symbol: "USDC", balancePct: 40, isTracked: true },
      { symbol: "USDT", balancePct: 60, isTracked: true },
    ]);
  });

  it("normalizes Balancer weighted pools against target weights", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      source: "balancer",
      poolType: "balancer-weighted",
      tokens: [
        { address: "0xusdc", symbol: "USDC", decimals: 6, priceUsd: 1, weight: 0.8 },
        { address: "0xweth", symbol: "WETH", decimals: 18, priceUsd: 1, weight: 0.2 },
      ],
      balances: [800_000, 200_000],
      feeRate: 0.003,
      price: null,
    };
    const addressToId = new Map([["0xusdc", "usdc"]]);

    const result = convertToGtNewPools([pool], addressToId, new Map());
    const gtPool = result.get("usdc")![0];

    expect(gtPool.balanceRatio).toBeCloseTo(1);
    expect(gtPool.feeTierBps).toBe(30);
  });

  it("retains a complete Raydium constant-product execution model", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      source: "raydium",
      chain: "solana",
      poolType: "raydium-amm",
      balances: [2_000_000, 2_000_000],
      balancesNormalized: true,
      feeRate: 0.0025,
      tokens: [
        { address: "UsdcMint", symbol: "USDC", decimals: 6 },
        { address: "UsdtMint", symbol: "USDT", decimals: 6 },
      ],
    };
    const addressToId = new Map([
      ["UsdcMint", "usdc-circle"],
      ["UsdtMint", "usdt-tether"],
    ]);

    const result = convertToGtNewPools([pool], addressToId, new Map());

    expect(result.get("usdc-circle")![0].ammExecutionModel).toEqual({
      source: "raydium",
      invariant: "constant-product",
      trackedTokenIndex: 0,
      feeRate: 0.0025,
      tokens: [
        expect.objectContaining({
          address: "UsdcMint",
          balance: 2_000_000,
          referencePriceUsd: 1,
          referencePriceSource: "tracked-market",
          trackedAssetId: "usdc-circle",
        }),
        expect.objectContaining({
          address: "UsdtMint",
          balance: 2_000_000,
          referencePriceUsd: 1,
          referencePriceSource: "tracked-market",
          trackedAssetId: "usdt-tether",
        }),
      ],
    });
    expect(result.get("usdt-tether")![0].ammExecutionModel?.trackedTokenIndex).toBe(1);
  });

  it("keeps case-distinct Solana mints in an exact execution model", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      source: "raydium",
      chain: "solana",
      poolType: "raydium-amm",
      balances: [1_000_000, 1_000_000],
      balancesNormalized: true,
      feeRate: 0.0025,
      tokens: [
        { address: "MintCase", symbol: "USDC", decimals: 6, priceUsd: 1 },
        { address: "mintCase", symbol: "USDT", decimals: 6, priceUsd: 1 },
      ],
    };

    const result = convertToGtNewPools([pool], new Map([["MintCase", "usdc-circle"]]), new Map());

    expect(result.get("usdc-circle")?.[0].ammExecutionModel?.tokens.map((token) => token.address)).toEqual([
      "MintCase",
      "mintCase",
    ]);
  });

  it("rejects EVM checksum variants as duplicate execution-model tokens", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      source: "balancer",
      chain: "ethereum",
      poolType: "balancer-weighted",
      balances: [1_000_000, 1_000_000],
      balancesNormalized: true,
      feeRate: 0.0025,
      tokens: [
        {
          address: "0xAbCd000000000000000000000000000000000001",
          symbol: "USDC",
          decimals: 6,
          priceUsd: 1,
          weight: 0.5,
        },
        {
          address: "0xaBcD000000000000000000000000000000000001",
          symbol: "USDC",
          decimals: 6,
          priceUsd: 1,
          weight: 0.5,
        },
      ],
    };

    const result = convertToGtNewPools(
      [pool],
      new Map([["0xabcd000000000000000000000000000000000001", "usdc-circle"]]),
      new Map(),
    );

    expect(result.get("usdc-circle")).toHaveLength(2);
    expect(result.get("usdc-circle")?.every((entry) => entry.ammExecutionModel == null)).toBe(true);
  });

  it("retains complete Balancer weights and source token reference prices", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      source: "balancer",
      poolAddress: "0x1111111111111111111111111111111111111111",
      poolType: "balancer-weighted",
      balances: [8_000_000, 2_000],
      balancesNormalized: true,
      feeRate: 0.003,
      price: null,
      tokens: [
        { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6, priceUsd: 1, weight: 0.8 },
        { address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", symbol: "WETH", decimals: 18, priceUsd: 1_000, weight: 0.2 },
      ],
    };

    const result = convertToGtNewPools(
      [pool],
      new Map([["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc-circle"]]),
      new Map(),
    );
    const model = result.get("usdc-circle")![0].ammExecutionModel;

    expect(model).toMatchObject({
      source: "balancer",
      invariant: "weighted-constant-mean",
      feeRate: 0.003,
      tokens: [
        { weight: 0.8, referencePriceUsd: 1, referencePriceSource: "source-token-usd" },
        { weight: 0.2, referencePriceUsd: 1_000, referencePriceSource: "source-token-usd" },
      ],
    });
  });

  it("does not construct execution models for CLMMs or incomplete weighted pools", () => {
    const tracked = new Map([["0xusdc", "usdc-circle"]]);
    const clmm: DexApiPool = {
      ...MOCK_POOL,
      source: "raydium",
      poolType: "raydium-clmm",
      balancesNormalized: true,
      tokens: [
        { address: "0xusdc", symbol: "USDC", decimals: 6 },
        { address: "0xusdt", symbol: "USDT", decimals: 6 },
      ],
    };
    const incompleteWeighted: DexApiPool = {
      ...clmm,
      source: "balancer",
      poolType: "balancer-weighted",
      tokens: [
        { address: "0xusdc", symbol: "USDC", decimals: 6, priceUsd: 1, weight: 0.8 },
        { address: "0xweth", symbol: "WETH", decimals: 18, priceUsd: 1_000 },
      ],
    };

    expect(convertToGtNewPools([clmm], tracked, new Map()).get("usdc-circle")![0].ammExecutionModel).toBeUndefined();
    expect(
      convertToGtNewPools([incompleteWeighted], tracked, new Map()).get("usdc-circle")![0].ammExecutionModel,
    ).toBeUndefined();
  });

  it("normalizes per-token Fluid volumes into one-sided USD volume", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [
        { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "", decimals: 6 },
        { address: "0xweth", symbol: "", decimals: 18 },
      ],
      price: 0.0005,
      tokenVolumes24h: [10_000, 5],
      volume24hUsd: 10_005,
    };
    const addressToId = new Map([["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc-circle"]]);
    const result = convertToGtNewPools([pool], addressToId, new Map());
    expect(result.get("usdc-circle")![0].volume24hUsd).toBeCloseTo(10_000);
  });

  it("falls back to generic quality multiplier for unknown pool types", () => {
    const pool = { ...MOCK_POOL, poolType: "unknown-pool-type" };
    const addressToId = usdcAddressMap();
    const result = convertToGtNewPools([pool], addressToId, new Map());
    expect(result.get("usdc")![0].qualityMultiplier).toBe(0.3);
  });

  it("includes pool at exactly the TVL threshold", () => {
    const pool = { ...MOCK_POOL, tvlUsd: DIRECT_API_POOL_MIN_TVL_USD };
    const addressToId = usdcAddressMap();
    const result = convertToGtNewPools([pool], addressToId, new Map());
    expect(result.get("usdc")).toHaveLength(1);
  });
});

describe("extractPriceObservations", () => {
  it("extracts observations for matched tokens above TVL threshold", () => {
    // USDC is token[0], USDT (token[1]) is a USD reference via address lookup
    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);
    const result = extractPriceObservations([MOCK_POOL], addressToId, new Map());
    expect(result.get("usdc")).toHaveLength(1);
    expect(result.get("usdc")![0].price).toBeCloseTo(0.9998);
    expect(result.get("usdc")![0].protocol).toBe("fluid");
  });

  it("excludes only paused Balancer pools from direct price observations", () => {
    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);
    const paused: DexApiPool = {
      ...MOCK_POOL,
      source: "balancer",
      tvlUsd: 900_000,
      executionCapabilityGate: { family: "balancer-amm", reason: "paused-or-swap-disabled" },
    };
    const rateBearing: DexApiPool = {
      ...MOCK_POOL,
      source: "balancer",
      poolAddress: "0xrate-bearing",
      tvlUsd: 150_000,
      executionCapabilityGate: { family: "balancer-amm", reason: "rate-bearing-inputs" },
    };

    const result = extractPriceObservations([paused, rateBearing], addressToId, new Map());

    expect(result.get("usdc")).toHaveLength(1);
    expect(result.get("usdc")?.[0]?.tvl).toBe(150_000);
    expect(result.get("usdt")).toHaveLength(1);
  });

  it("skips pools with null price and no per-token priceUsd", () => {
    const pool = { ...MOCK_POOL, price: null };
    const addressToId = usdcAddressMap();
    const result = extractPriceObservations([pool], addressToId, new Map());
    expect(result.size).toBe(0);
  });

  it("skips pools below $50K TVL", () => {
    const pool = { ...MOCK_POOL, tvlUsd: 40_000 };
    const addressToId = usdcAddressMap();
    const result = extractPriceObservations([pool], addressToId, new Map());
    expect(result.size).toBe(0);
  });

  it("includes pool at exactly $50K TVL", () => {
    const pool = { ...MOCK_POOL, tvlUsd: DIRECT_API_PRICE_MIN_TVL_USD };
    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);
    const result = extractPriceObservations([pool], addressToId, new Map());
    expect(result.get("usdc")).toHaveLength(1);
  });

  it("does not derive price when other token is not a USD reference", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [
        { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6 },
        { address: "0xweth", symbol: "WETH", decimals: 18 },
      ],
    };
    // USDC is tracked but WETH is not a USD reference and not in addressToId
    const addressToId = usdcAddressMap();
    const result = extractPriceObservations([pool], addressToId, new Map());
    // No price can be derived (WETH is not a USD reference)
    expect(result.size).toBe(0);
  });

  it("derives price when other token is a tracked stablecoin (not just a USD reference symbol)", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [
        { address: "0xgho", symbol: "GHO", decimals: 18 },
        { address: "0xlusd", symbol: "LUSD", decimals: 18 },
      ],
      price: 1.002,
    };
    // GHO tracked, LUSD tracked — LUSD is both in addressToId AND a USD reference symbol
    const addressToId = new Map([
      ["0xgho", "gho-aave"],
      ["0xlusd", "lusd-liquity"],
    ]);
    const result = extractPriceObservations([pool], addressToId, new Map());
    // GHO (token[0]): other side (LUSD) is in addressToId → price = pool.price
    expect(result.get("gho-aave")![0].price).toBeCloseTo(1.002);
    // LUSD (token[1]): other side (GHO) is in addressToId → price = 1 / pool.price
    expect(result.get("lusd-liquity")![0].price).toBeCloseTo(1 / 1.002);
  });

  it("does not treat unknown addressed USD-reference symbols as automatic $1 quotes", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [
        { address: "0xusr", symbol: "USR", decimals: 18 },
        { address: "0xspoof-usdc", symbol: "USDC", decimals: 6 },
      ],
      price: 0.25,
    };
    const addressToId = new Map([["0xusr", "usr-resolv"]]);

    const result = extractPriceObservations([pool], addressToId, new Map(), new Map([["usr-resolv", 0.2]]));

    expect(result.size).toBe(0);
  });

  it("prefers per-token priceUsd over pool.price ratio", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      source: "balancer",
      price: 0.95, // this should be ignored when priceUsd is available
      tokens: [
        { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6, priceUsd: 1.0003 },
        { address: "0xdac17f958d2ee523a2206206994597c13d831ec7", symbol: "USDT", decimals: 6, priceUsd: 0.9999 },
      ],
    };
    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);
    const result = extractPriceObservations([pool], addressToId, new Map());
    expect(result.get("usdc")![0].price).toBeCloseTo(1.0003);
    expect(result.get("usdt")![0].price).toBeCloseTo(0.9999);
  });

  it("skips observations with zero or negative derived price", () => {
    const pool: DexApiPool = {
      ...MOCK_POOL,
      price: 0,
    };
    const addressToId = usdcAddressMap();
    const result = extractPriceObservations([pool], addressToId, new Map());
    expect(result.size).toBe(0);
  });

  it("handles multiple pools for the same stablecoin", () => {
    const pool2: DexApiPool = {
      ...MOCK_POOL,
      poolAddress: "0xpool2",
      price: 1.0001,
      chain: "arbitrum",
    };
    const addressToId = new Map([
      ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc"],
      ["0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt"],
    ]);
    const result = extractPriceObservations([MOCK_POOL, pool2], addressToId, new Map());
    expect(result.get("usdc")).toHaveLength(2);
    expect(result.get("usdc")![0].chain).toBe("ethereum");
    expect(result.get("usdc")![1].chain).toBe("arbitrum");
  });

  it("does not emit price observations for symbol-only matches when an unknown address is present", () => {
    const symbolToIds = new Map([["USDC", ["usdc"]]]);
    const pool: DexApiPool = {
      ...MOCK_POOL,
      tokens: [{ address: "0xunknown-usdc", symbol: "USDC", decimals: 6 }, MOCK_POOL.tokens[1]!],
    };
    const result = extractPriceObservations([pool], new Map(), symbolToIds);
    expect(result.size).toBe(0);
  });
});

describe("normalizeDexApiPoolsForMerge", () => {
  it("drops pools with invalid USD TVL units", () => {
    const result = normalizeDexApiPoolsForMerge([
      { ...MOCK_POOL, tvlUsd: Number.POSITIVE_INFINITY },
      { ...MOCK_POOL, poolAddress: "0xpool-valid" },
    ]);

    expect(result.skippedInvalidUnitCount).toBe(1);
    expect(result.pools.map((pool) => pool.poolAddress)).toEqual(["0xpool-valid"]);
  });

  it("normalizes optional numeric fields without dropping otherwise usable pools", () => {
    const result = normalizeDexApiPoolsForMerge([
      {
        ...MOCK_POOL,
        price: -1,
        volume24hUsd: -10,
        feeRate: Number.NaN,
        balances: [250_000, -1],
        tokenVolumes24h: [1_000, Number.NaN],
        tokens: [
          { ...MOCK_POOL.tokens[0]!, priceUsd: -1, weight: Number.NaN },
          { ...MOCK_POOL.tokens[1]!, priceUsd: 1, weight: 0.5 },
        ],
      },
    ]);

    expect(result.skippedInvalidUnitCount).toBe(0);
    expect(result.pools[0]).toMatchObject({
      price: null,
      // v6.9: an invalid volume is unknown, never a measured zero.
      volume24hUsd: null,
      feeRate: null,
      balances: null,
      tokenVolumes24h: null,
    });
    expect(result.pools[0]!.tokens[0]).toMatchObject({
      priceUsd: null,
      weight: null,
    });
    expect(result.pools[0]!.tokens[1]).toMatchObject({
      priceUsd: 1,
      weight: 0.5,
    });
  });
});
