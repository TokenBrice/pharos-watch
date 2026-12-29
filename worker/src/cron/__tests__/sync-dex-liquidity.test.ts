import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getCronQualityReasons as qualReasons } from "@shared/lib/cron-quality-reasons";
import { LIQUIDITY_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/liquidity-score.generated";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@shared/types/cloudflare-runtime";
import { createLatestSchemaSqlite as mkSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { matchFirst, mockD1, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { makeStablecoin } from "@shared/test-utils/stablecoin";
import { createKnownPoolIdentityIndex } from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { indexFluidSwapStatuses } from "../dex-liquidity/fluid-swap-status";
import type { DexApiPool, FluidSwapStatusIndex } from "../../lib/dex-api-types";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { CronProgressReporter, CronProgressUpdate, CronResult } from "../../lib/cron-logger";
import type { LlamaPool, PoolEntry } from "../dex-liquidity/types";
import type { PoolProcessingRejection } from "../dex-liquidity/process-pool-types";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import * as priceVal from "../../lib/price-validation";
import { CRON_TIMEOUT_MS, createSlotDeadline } from "../../lib/cron-timeouts";
import { getCronMetadataBudgetBytes as metaBudget } from "../../lib/cron-metadata-persistence";
import { DexLiquidityCronMetadataSchema as MetaSchema } from "../../lib/schemas";
import * as v2Enrich from "../dex-liquidity/constant-product-v2";
import * as quoterEnrich from "../dex-liquidity/enrich-quoter-v2-targets";
import * as v4Enrich from "../dex-liquidity/uniswap-v4-identity";
import * as priceRef from "../dex-liquidity/price-refresh";
import { CURVE_CHAINS } from "../dex-liquidity/constants";
import { buildStagedPoolWriteback as buildWb } from "../dex-liquidity/staged-pool-writeback";
import { aeroTarget } from "../measured-execution/__tests__/measured-execution.test-support";

afterEach(() => { vi.restoreAllMocks(); });

const fx = vi.hoisted(() => {
  const primary = (o: Record<string, unknown> = {}) => ({ pools: [], rawPoolCount: o.dlYieldsAvailable === false ? 0 : 1_000, poolRejections: [] as PoolProcessingRejection[], dexProjects: new Set<string>(), protocolTvlCaps: new Map<string, number>(), curvePayloads: [], curveFailedChains: [], graphApiKey: "graph-key", dlYieldsAvailable: true, dlProtocolsAvailable: true, ...o });
  const stagedPools = () => ({ registryEvaluatedAtSec: Math.floor(Date.now() / 1e3), mergedCount: 0, siblingVolumeHandoffs: 0, skippedCount: 0, skippedByExactIdentityCount: 0, skippedByUniqueDerivedIdentityCount: 0, skippedByOptionalWildcardIdentityCount: 0, skippedByAuthoritativeProtocolCount: 0, skipDimensions: [], priceObservations: new Map(), registryRowsRead: 0, registryMultiSourcePools: 0, registryFamilyBySource: {}, deadPoolUnindexedChainSkips: {}, untrackedCounterpartyPoolKeys: new Set<string>() });
  const diagnostics = (e: Record<string, unknown> = {}) => ({ protocolTvlQuarantine: { reason: "fallback-protocol-tvl-exceeds-headroom", poolCount: 0, protocolCount: 0, tvlUsd: 0 }, globalProtocolOverCapUsd: 0, measuredTargetFunnel: { stageOrigin: "scheduled", groups: [], groupsOmitted: 0, sourceFailures: [], sourceFailuresOmitted: 0 }, routeRemovalEvidence: new Map(), ...e });
  const scored = (e: Record<string, unknown> = {}) => ({ scoredMetrics: new Map(), measuredTargetInventory: { mode: "active", active: [], shadow: [] }, scores: new Map([["usdt-tether", { coverageClass: "primary", tvl: 0 }]]), globalAgg: { totalTvl: 0 }, retainedPoolsByStablecoin: new Map(), tvlStabilityMap: new Map(), diagnostics: diagnostics({ fallbackCounters: { tvlDepthMcapFallback: 2, retainedExclusionBlockedDex: 1 } }), ...e });
  const create = (o: Record<string, unknown> = {}) => ({
    directApi: { pools: [], ok: true, degraded: false, errors: [] as string[] },
    uniV3: { uniV3PoolFees: new Map(), uniV3SymbolFees: new Map(), uniV3PriceObs: new Map(), uniV3ExecutionCandidates: new Map(), failedChains: [], chainFailures: [] },
    uniswapV4: { uniswapV4ExecutionCandidates: new Map(), failedChains: [], chainFailures: [], exactAnsweredPoolIdsByChain: new Map() },
    primary: primary(), curve: { curvePoolMap: new Map(), curvePoolCandidatesByFingerprint: new Map(), curveBelowFloorTwinFingerprints: new Set<string>(), priceObservations: new Map() },
    poolMetrics: { metrics: new Map(), rejections: [] }, stagedPools: stagedPools(), scores: scored(),
    stablecoinsCache: { kind: "error" as const, reason: "missing-cache" as const, updatedAt: null }, challenger: { publishedStablecoins: 0, skippedStablecoins: 0 }, ...o,
  });
  let current = create(); return { primary, stagedPools, scored, diagnostics, get current() { return current; }, reset(o: Record<string, unknown> = {}) { current = create(o); } };
});

const directRes = () => fx.current.directApi;
const deferred = <T,>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>((r) => { resolve = r; }), resolve }; };

vi.mock("../dex-liquidity/subgraph-source-families", () => ({ fetchUniV3Data: vi.fn(async () => fx.current.uniV3), fetchUniswapV4Data: vi.fn(async () => fx.current.uniswapV4) }));
vi.mock("../dex-liquidity/fetch-primary", () => ({ fetchDataSources: vi.fn(async () => fx.current.primary), buildCurveLookups: vi.fn(async () => fx.current.curve), buildKnownPoolAddresses: vi.fn(() => createKnownPoolIdentityIndex()) }));
vi.mock("../dex-liquidity/process-pools", async (io) => ({ ...(await io<typeof import("../dex-liquidity/process-pools")>()), processPoolMetrics: vi.fn(() => fx.current.poolMetrics) }));
vi.mock("../dex-liquidity/staging-merge", async () => {
  const { buildStagedPoolWriteback: wb } = await import("../dex-liquidity/staged-pool-writeback"); const { captureObservedPoolPrices: cap } = await import("../dex-liquidity/price-refresh");
  return { mergeStagedPools: vi.fn<typeof import("../dex-liquidity/staging-merge").mergeStagedPools>(async (_db, m, _k, now, _t, _r, _c, _cn, _s, obs) => ({ ...fx.current.stagedPools, stagedWriteback: wb(m, now), observedThisRun: cap({ metrics: m, priceObservations: obs }, now) })) };
});
vi.mock("../dex-liquidity/scoring", () => ({ loadCurrentDexScoringGenerationId: vi.fn(async () => null), computeStablecoinScores: vi.fn(async () => fx.current.scores), publishStablecoinScoreTargets: vi.fn(async () => {}), computeDexPrices: vi.fn(async () => ({ publicationOutcome: "published" })) }));
vi.mock("../dex-liquidity/persistence", () => ({ persistScores: vi.fn(async (_db, _m, _s, _g, nowSec: number) => ({ generationId: `dex-liquidity-${nowSec}` })), writeHistoricalSnapshots: vi.fn(async () => {}), buildDexLiquidityPublicationGenerationId: (s: number) => `dex-liquidity-${s}` }));

const stageBuf = vi.hoisted(() => ({ chunks: [] as Array<{ payload: string; payloadBytes: number; recordCount: number }>, sourceSlotStartedAt: 0, syncStartSec: 0 }));
vi.mock("../dex-liquidity/scoring-stage", async () => {
  const a = await vi.importActual<typeof import("../dex-liquidity/scoring-stage")>("../dex-liquidity/scoring-stage");
  const load = async () => { const d = a.decodeDexLiquidityScoringStageChunks(stageBuf.chunks); return { generationId: `dex-liquidity-scoring-stage:${stageBuf.sourceSlotStartedAt}`, sourceSlotStartedAt: stageBuf.sourceSlotStartedAt, syncStartSec: stageBuf.syncStartSec, sourceState: d.sourceState, poolState: d.poolState }; };
  return {
    ...a, loadDexLiquidityScoringStage: vi.fn(load), loadDexLiquidityScoringStageWhenReady: vi.fn(load), markDexLiquidityScoringStageConsumed: vi.fn(async () => {}),
    persistDexLiquidityScoringStage: vi.fn(async (_db: D1Database, input: Parameters<typeof a.persistDexLiquidityScoringStage>[1]) => {
      stageBuf.chunks = []; let recordCount = 0, payloadBytes = 0;
      for (const c of a.encodeDexLiquidityScoringStageChunks(input.sourceState, input.poolState, a.DEX_LIQUIDITY_SCORING_STAGE_MAX_CHUNK_BYTES, true)) { stageBuf.chunks.push({ ...c }); recordCount += c.recordCount; payloadBytes += c.payloadBytes; }
      stageBuf.sourceSlotStartedAt = input.sourceSlotStartedAt; stageBuf.syncStartSec = input.syncStartSec;
      return { generationId: `dex-liquidity-scoring-stage:${input.sourceSlotStartedAt}`, sourceSlotStartedAt: input.sourceSlotStartedAt, chunkCount: stageBuf.chunks.length, recordCount, payloadBytes, retention: { cutoff: 0, deletedRows: 0, deletedChunkRows: 0, deletedStageRows: 0, oldestRemainingAt: null, durationMs: 0, error: null } };
    }),
  };
});
vi.mock("../dex-liquidity/challenger-publish", async () => ({ ...(await vi.importActual<typeof import("../dex-liquidity/challenger-publish")>("../dex-liquidity/challenger-publish")), publishDexPriceChallengerSnapshots: vi.fn(async () => fx.current.challenger) }));
vi.mock("../dex-liquidity/fetch-fallbacks", () => ({ getFallbackTargets: vi.fn(() => []) }));
vi.mock("../dex-liquidity/fetch-fluid", async (io) => ({ ...(await io<typeof import("../dex-liquidity/fetch-fluid")>()), fetchFluidPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/fetch-raydium", () => ({ fetchRaydiumPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/fetch-orca", () => ({ fetchOrcaPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/fetch-meteora", () => ({ fetchMeteoraPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/fetch-pancakeswap", async (io) => ({ ...(await io<typeof import("../dex-liquidity/fetch-pancakeswap")>()), fetchPancakeSwapPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/fetch-slipstream", async (io) => ({ ...(await io<typeof import("../dex-liquidity/fetch-slipstream")>()), fetchSlipstreamPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/fetch-aero", async (io) => ({ ...(await io<typeof import("../dex-liquidity/fetch-aero")>()), fetchAeroSlipstreamPools: vi.fn(async () => directRes()), fetchAeroBasicPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/fetch-uniswap-v3-bsc", async (io) => ({ ...(await io<typeof import("../dex-liquidity/fetch-uniswap-v3-bsc")>()), fetchUniswapV3BscShadowPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/fetch-ton-dex", () => ({ fetchTonDexPools: vi.fn(async () => directRes()) }));
vi.mock("../dex-liquidity/independent-pool-value", async (io) => ({
  ...(await io<typeof import("../dex-liquidity/independent-pool-value")>()),
  capDirectApiPoolValues: vi.fn(async () => {}), flushIndependentTokenPriceMemo: vi.fn(async () => {}),
}));
vi.mock("../../lib/stablecoins-cache", async () => ({ ...(await vi.importActual<typeof import("../../lib/stablecoins-cache")>("../../lib/stablecoins-cache")), loadStablecoinsCache: vi.fn(async () => fx.current.stablecoinsCache) }));
vi.mock("../../lib/dex-api-pool-shaping", async () => ({ ...(await vi.importActual<typeof import("../../lib/dex-api-pool-shaping")>("../../lib/dex-api-pool-shaping")), convertToGtNewPools: vi.fn(() => new Map()), extractPriceObservations: vi.fn(() => new Map()) }));

import { DEX_LIQUIDITY_STAGE_LEAD_SEC as STAGE_LEAD, getCronSlotStartedAtForSchedule as slotAt } from "@shared/lib/cron-jobs";
import { consumeDexLiquidityScoringStage as consumeStageFn, filterPrimaryPoolsPreferDirectApi as filterPools, stageDexLiquidityScoring as stageFn } from "../dex-liquidity/orchestrator";
import { filterPrimaryPoolsByAuthoritativeOrcaCensus } from "../dex-liquidity/orchestrator-phases/authoritative";
import { MissingDexLiquidityScoringStageError as MissingStageErr, loadDexLiquidityScoringStage as loadStage, loadDexLiquidityScoringStageWhenReady as loadStageReady, markDexLiquidityScoringStageConsumed as markConsumed, persistDexLiquidityScoringStage as persistStage } from "../dex-liquidity/scoring-stage";
import { loadStablecoinsCache as loadCache } from "../../lib/stablecoins-cache";
import * as directApiPhase from "../dex-liquidity/orchestrator-phases/direct-api";
import { runHourlyDexSourceSlot } from "../../handlers/scheduled/hourly-dex-source";
import { makeScheduledRuntime } from "../../test-helpers/scheduled-runtime.test-support";
import { convertToGtNewPools as convGt, extractPriceObservations as extObs } from "../../lib/dex-api-pool-shaping";
import { buildCurveLookups as buildCurve, fetchDataSources as fetchSrcs, buildKnownPoolAddresses as buildKnown } from "../dex-liquidity/fetch-primary";
import { fetchUniV3Data as fetchV3, fetchUniswapV4Data } from "../dex-liquidity/subgraph-source-families";
import { fetchFluidPools as fetchFluid } from "../dex-liquidity/fetch-fluid";
import { fetchRaydiumPools as fetchRay } from "../dex-liquidity/fetch-raydium";
import { fetchAeroSlipstreamPools as fetchAero } from "../dex-liquidity/fetch-aero";
import { attachDefiLlamaPoolIdentities } from "../dex-liquidity/defillama-v4-identity";
import { fetchOrcaPools as fetchOrca } from "../dex-liquidity/fetch-orca";
import { fetchMeteoraPools as fetchMet } from "../dex-liquidity/fetch-meteora";
import { fetchPancakeSwapPools as fetchCake } from "../dex-liquidity/fetch-pancakeswap";
import { fetchSlipstreamPools as fetchSlip } from "../dex-liquidity/fetch-slipstream";
import { fetchUniswapV3BscShadowPools as fetchBscSh } from "../dex-liquidity/fetch-uniswap-v3-bsc";
import { computeDexPrices as compPrices, computeStablecoinScores as compScores, publishStablecoinScoreTargets as pubTargets, loadCurrentDexScoringGenerationId as loadGenId } from "../dex-liquidity/scoring";
import { logCronRun } from "../../lib/cron-logger";
import { persistScores, writeHistoricalSnapshots as writeHist } from "../dex-liquidity/persistence";
import { publishDexPriceChallengerSnapshots as pubChall } from "../dex-liquidity/challenger-publish";
import { buildSymbolLookups } from "../dex-liquidity/pool-helpers";
import * as nativeVolume from "../dex-liquidity/native-pool-volume";
import { decodeDexLiquidityScoringStageChunks } from "../dex-liquidity/scoring-stage";
import { processPoolMetrics as procMetrics } from "../dex-liquidity/process-pools";
import { mergeStagedPools as mergeStaged } from "../dex-liquidity/staging-merge";
import * as regPersist from "../dex-discovery/persistence";
import { makeCompleteVolumeAvailability, makeFullScoreResult } from "./dex-liquidity-persistence.test-support";
import { DRIFT_WATCHLIST } from "../dex-liquidity/orchestrator-drift";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { stagedPool } from "../dex-discovery/__tests__/discovery.test-support";
import { makeV3Target } from "../measured-execution/__tests__/measured-execution.test-support";
import { rememberPricingProbeTargets } from "../measured-execution/persistence";
import { readDexSourcePaginationState as readPag } from "../../lib/dex-market-primitives/source-pagination-state";

const vm = vi.mocked, js = JSON.stringify, jp = JSON.parse, nowS = () => Math.floor(Date.now() / 1e3);
const ETH_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", USDT = "usdt-tether", USDC = "usdc-circle", GK = "graph-key", STG_JOB = "sync-dex-liquidity-stage";
function emptyStmt(sql: string) {
  const result = { all: async () => ({ results: [], success: true }), first: async () => sql.includes("COUNT(*) as cnt") ? { cnt: 0 } : null, run: async () => ({ success: true, meta: {} }) }; return { ...result, bind: () => result };
}
const db = makeNoopD1({ prepare: emptyStmt, batch: async () => [], exec: async () => ({ count: 0, duration: 0 }), dump: async () => new ArrayBuffer(0) });
const coverageCount = (cnt: number) => ({ match: "COUNT(*) as cnt FROM dex_liquidity", rows: [], first: { cnt } });
const globalLiquidity = (first: { total_tvl_usd: number | null; updated_at?: number | null }) => matchFirst("SELECT total_tvl_usd, updated_at", { ...first, methodology_version: LIQUIDITY_METHODOLOGY_VERSION });
const coverageRows = (rows: Array<{ stablecoin_id: string; total_tvl_usd: number }> = []) => [{ match: "GROUP BY coverage_class", rows: [] }, { match: "ORDER BY total_tvl_usd DESC", rows }];
const emptyProtocolRows = () => ({ match: "SELECT r.stablecoin_id, r.total_tvl_usd, r.protocol_tvl_json", rows: [] });
const guardDb = (tables: Array<MockTableConfig & { alsoMatch?: string }>, ov: Record<string, unknown> = {}) => makeNoopD1({
  prepare: (sql: string) => {
    const t = tables.find(({ match, alsoMatch }) => sql.includes(match) && (!alsoMatch || sql.includes(alsoMatch)));
    if (t) return mockD1([t]).prepare(sql);
    if (sql.includes("FROM cache") || sql.includes("INTO cache")) return emptyStmt(sql);
    throw new Error(`Unexpected D1 query in sync-dex-liquidity test: ${sql}`);
  }, ...ov,
});

async function runCycle(database: D1Database = db, gk: string | null = GK, sig?: AbortSignal, cgKey?: string | null, rpcs?: Map<string, ChainRpcConfig>, prog?: CronProgressReporter, opts?: { publishShadowTargets?: boolean }): Promise<CronResult> {
  await stageFn(database, gk, sig, cgKey, rpcs, prog); return consumeStageFn(database, sig, prog, undefined, opts);
}
const readMeta = (r: CronResult) => jp(r.metadata ?? "{}");
const stageSrc = () => stageFn(db, GK);
const noProbe = { exactPoolCount: 0, exactCapableAssets: [], telemetry: [], positionUpdates: [] };
const apiRes = (pools: DexApiPool[] = [], extra: Partial<Awaited<ReturnType<typeof fetchOrca>>> = {}) => ({ pools, ok: true, degraded: false, errors: [] as string[], ...extra });
const apiPool = (o: Partial<DexApiPool> & Pick<DexApiPool, "balances">): DexApiPool => ({
  source: "fluid", chain: "Ethereum", poolAddress: "0x1111111111111111111111111111111111111111", poolType: "fluid",
  tokens: [{ address: ETH_USDC, symbol: "USDC", decimals: 6 }, { address: "0xdac17f958d2ee523a2206206994597c13d831ec7", symbol: "USDT", decimals: 6 }],
  price: 1, tvlUsd: 1e5, volume24hUsd: 1e4, feeRate: 0.0001, ...o,
});
const bscPool = (poolAddress: string, o: Partial<DexApiPool> = {}) => apiPool({ source: "uniswap-v3-shadow", chain: "bsc", poolAddress, poolType: "uniswap-v3", tokens: [{ address: "0x55d398326f99059ff775485246999027b3197955", symbol: "USDT", decimals: 18 }, { address: "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", symbol: "USD1", decimals: 18 }], tvlUsd: 2e6, volume24hUsd: 5e4, balances: [1e6, 1e6], ...o });
const llamaPool = (o: Pick<LlamaPool, "pool" | "chain" | "project" | "symbol" | "tvlUsd" | "underlyingTokens"> & Partial<LlamaPool>): LlamaPool => ({ volumeUsd1d: null, volumeUsd7d: null, stablecoin: false, apyBase: null, apyReward: null, apy: 0, sigma: 0, exposure: "multi", count: 20, ...o });
function mkCoin(id: string, symbol: string, price = 1) {
  const now = nowS(); return makeStablecoin({ id, name: symbol, symbol, price, listingClass: null, priceSource: "pyth", priceConfidence: "single-source", priceUpdatedAt: now, priceObservedAt: now, priceObservedAtMode: "upstream", priceSyncedAt: now, consensusSources: ["pyth"], agreeSources: ["pyth"], supplySource: "defillama" });
}

function marks(updatedAt: number, ...peggedAssets: ReturnType<typeof mkCoin>[]) { vm(loadCache).mockResolvedValueOnce({ kind: "ok", updatedAt, payload: { peggedAssets } }); }

describe("dex liquidity scoring stage cycle", () => {
  beforeEach(() => {
    vi.clearAllMocks(); fx.reset(); vm(convGt).mockReturnValue(new Map()); vm(extObs).mockReturnValue(new Map()); vm(loadGenId).mockResolvedValue(null);
  });

  it.each(["full", "yields-absent", "direct-only"] as const)("stages native Curve exactly once only without Yields (%s)", async (mode) => {
    const primary = await vi.importActual<typeof import("../dex-liquidity/fetch-primary")>("../dex-liquidity/fetch-primary");
    const real = await vi.importActual<typeof import("../dex-liquidity/process-pools")>("../dex-liquidity/process-pools");
    const lookups = buildSymbolLookups();
    const address = "0x1111111111111111111111111111111111111111";
    const pool = {
      address, amplificationCoefficient: "500", usdTotal: 100_000, registryId: "factory-stable-ng",
      coins: apiPool({ balances: null }).tokens.map((token) => ({
        ...token, decimals: "6", poolBalance: "50000000000", usdPrice: 1,
      })),
    };
    vm(fetchSrcs).mockResolvedValueOnce(fx.primary(mode === "full" ? {} : {
      dlYieldsAvailable: false, dlYieldsFailureReason: mode === "direct-only" ? "disabled" : "http-402",
    }));
    marks(nowS(), mkCoin(USDC, "USDC"), mkCoin(USDT, "USDT"));
    vm(buildCurve).mockResolvedValueOnce(await primary.buildCurveLookups(
      [{ success: true, generatedTimeMs: Date.now(), data: { poolData: [pool] } }], lookups.symbolToIds, lookups.symbolToChainScopedIds, lookups.chainAddressToId,
    ));
    vm(procMetrics).mockImplementationOnce(real.processPoolMetrics);
    const volume = vi.spyOn(nativeVolume, "populateNativeVolume").mockResolvedValue(undefined);
    try {
      await stageSrc();
      const decoded = decodeDexLiquidityScoringStageChunks(stageBuf.chunks);
      expect(decoded.sourceState.sourceMode).toBe(mode);
      expect(vm(mergeStaged).mock.lastCall?.[12]?.mode).toBe(mode);
      expect(decoded.poolState.directApiIntegration.acceptedByProtocolChain["curve:ethereum"] ?? 0)
        .toBe(mode === "full" ? 0 : 1);
      expect(volume).toHaveBeenCalledTimes(mode === "full" ? 0 : 1);
      for (const id of [USDC, USDT]) {
        const rows = decoded.poolState.metrics.get(id)?.pools ?? [];
        expect(rows).toHaveLength(mode === "full" ? 0 : 1);
        if (mode !== "full") expect(rows[0]).toMatchObject({
          source: "direct_api", poolId: `ethereum:${address}`, liveDirectApi: true, reserveVerified: true,
        });
      }
    } finally { volume.mockRestore(); }
  });

  it("drains independent CL captures before staging", async () => {
    const v4S = deferred<void>(), qEnd = deferred<void>(), order: string[] = [], ref = vi.spyOn(priceRef, "refreshPoolPrices"); vi.spyOn(quoterEnrich, "enrichQuoterV2ExecutionTargets").mockImplementationOnce(async () => { order.push("quoter-start"); await v4S.promise; order.push("quoter-end"); qEnd.resolve(); return noProbe; });
    vi.spyOn(v4Enrich, "enrichUniswapV4ExecutionTargets").mockImplementationOnce(async () => { order.push("v4-start"); v4S.resolve(); await qEnd.promise; order.push("v4-end"); return []; }); await stageSrc(); expect(order).toEqual(["quoter-start", "v4-start", "quoter-end", "v4-end"]); expect(ref.mock.invocationCallOrder[0]).toBeGreaterThan(vm(mergeStaged).mock.invocationCallOrder[0]!);
    expect(persistStage).toHaveBeenCalledOnce();
  });

  it("bounds circuit window waits by the runner's exact deadline, and a recovered stage by its own", async () => {
    const phase = vi.spyOn(directApiPhase, "runDirectApiFetchPhase"), runDeadlineMs = Date.now() + 123_456, runtime = makeScheduledRuntime({ db, scheduleKey: "halfHourlyOffset" });
    const waitLimit = () => phase.mock.lastCall?.[4]?.windowWaitLimitMs;
    runtime.runLeasedCron = async (_job, fn) => fn(new AbortController().signal, vi.fn(), runDeadlineMs);
    await runHourlyDexSourceSlot(runtime); expect(waitLimit()).toBe(runDeadlineMs); expect(runDeadlineMs).toBeLessThan(runtime.deadline.platformDeadlineMs);
    await stageFn(db, GK, undefined, undefined, undefined, undefined, undefined, runtime.deadline); expect(waitLimit()).toBe(runtime.deadline.platformDeadlineMs);
  });

  it("uses consumer time without restamping registry volume", async () => {
    const srcClk = Date.parse("2026-10-11T12:10:00Z") / 1e3, consClk = srcClk + 360; fx.current.stagedPools.registryEvaluatedAtSec = srcClk + 180; const clock = vi.spyOn(Date, "now").mockReturnValue(srcClk * 1e3);
    try {
      await stageSrc(); expect(stageBuf.syncStartSec).toBe(srcClk); clock.mockReturnValue(consClk * 1e3); await consumeStageFn(db); const call = vm(compScores).mock.lastCall!; expect([call[4], call[9], stageBuf.syncStartSec]).toEqual([consClk, srcClk + 180, srcClk]);
      expect(srcClk + 240).toBeLessThanOrEqual(Number(call[4])); expect(vm(pubChall).mock.lastCall?.[1]).toMatchObject({ snapshotAt: srcClk, generationId: expect.any(String) });
    } finally { clock.mockRestore(); }
  });

  it.each(["registry", "stage", "after-stage"] as const)("leaves a fetched tail retryable after %s failure and acknowledges its replay", async (fail) => {
    const h = mkSqlite(), database = { ...db, prepare: (sql: string) => sql.includes("dex_source_pagination_state") ? h.db.prepare(sql) : db.prepare(sql) } as D1Database; const ctrl = new AbortController(), err = new Error(`injected ${fail} failure`), origP = vm(persistStage).getMockImplementation()!;
    const next = async (sourceKey: string) => [{ sourceKey, cursor: "page9", cycleStartedAt: 100, nowSec: 100, completed: false, pagesFetched: 4, diagnostics: [], expectedRevision: (await readPag(database, sourceKey)).revision!, generation: crypto.randomUUID() }];
    const fetchTail = async () => {
      vm(fetchOrca).mockResolvedValueOnce(apiRes([], { pendingPaginationUpdates: await next("orca:solana") })); vi.spyOn(quoterEnrich, "enrichQuoterV2ExecutionTargets").mockResolvedValueOnce({ ...noProbe, positionUpdates: await next("probe") });
    };
    try {
      await fetchTail();
      if (fail === "registry") vi.spyOn(regPersist, "upsertStagedPools").mockRejectedValueOnce(err);
      else if (fail === "stage") vm(persistStage).mockRejectedValueOnce(err);
      else vm(persistStage).mockImplementationOnce(async (...a) => { const r = await origP(...a); ctrl.abort(err); return r; });
      const first = stageFn(database, GK, ctrl.signal);
      if (fail === "registry") await first; else await expect(first).rejects.toBe(err);
      expect(await readPag(database, "orca:solana")).toMatchObject({ cursor: null });
      // A probe position needs no registry memory.
      expect(await readPag(database, "probe")).toMatchObject({ cursor: fail === "registry" ? "page9" : null }); await fetchTail(); await stageFn(database, GK); expect(await readPag(database, "orca:solana")).toMatchObject({ cursor: "page9" });
    } finally { h.sqlite.close(); }
  });

  it("scopes Yearn vaults", async () => {
    const orig = priceRef.refreshPoolPrices; vi.spyOn(priceRef, "refreshPoolPrices").mockImplementationOnce(async (...a) => { const s = await orig(...a); s.demand.networks = Array(100).fill({ network: "ethereum", pools: 1, requests: 1 }); return s; }); const real = await vi.importActual<typeof import("../dex-liquidity/process-pools")>("../dex-liquidity/process-pools");
    const pools = Array.from({ length: 67 }, (_, i) => llamaPool({ pool: `7d89af7a-24c9-4292-aa38-0000000000${i + 10}`, project: "yearn-finance", chain: "Ethereum", symbol: "", poolMeta: null, underlyingTokens: ["0x0000000000000000000000000000000000000000"], exposure: "single", tvlUsd: i ? 2e6 : 11_399_064 })); vm(procMetrics).mockImplementationOnce(real.processPoolMetrics);
    Object.assign(fx.current.primary, { pools, dexProjects: new Set(["uniswap-v3"]), nonDexProjects: new Set(["yearn-finance"]) });
    for (const [job, res] of [[STG_JOB, await stageSrc()], ["sync-dex-liquidity", await consumeStageFn(db)]] as const) {
      expect(Buffer.byteLength(res.metadata!)).toBeLessThanOrEqual(metaBudget(job)); expect(res.status).toBe("ok"); const m = readMeta(res); expect(m.reason).toBeUndefined();
      expect(m.poolRejections[0]).toMatchObject({ scope: "non-dex-project", protocol: "yearn-finance" }); expect(m.poolRejectionMateriality).toMatchObject({ rejectedPoolCount: 67, rejectedPoolTvlUsd: 143_399_064, outOfScopeRejectedPoolCount: 67, candidateRejectedPoolCount: 0, candidateRejectedPoolTvlUsd: 0, detailsOmitted: 63, material: false });
    }
    const ch = stageBuf.chunks[0]!, [hdr, ...rest] = ch.payload.split("\n"), leg = jp(hdr!); delete leg.pool.poolRejections[0].scope; ch.payload = [js(leg), ...rest].join("\n"); ch.payloadBytes = Buffer.byteLength(ch.payload); vm(persistScores).mockClear();
    const held = await consumeStageFn(db); expect([held.status, readMeta(held).reason, readMeta(held).poolRejections[0].scope]).toEqual(["degraded", "pool-rejection-scope-unavailable", "unknown-project"]); expect(persistScores).not.toHaveBeenCalled();
  });

  it("deduplicates v4 subgraph IDs per chain", async () => {
    const id = `0x${"ab".repeat(32)}`, pool = llamaPool({ pool: id, project: "uniswap-v4", chain: "Ethereum", symbol: "USDC-USDT", tvlUsd: 1e6, underlyingTokens: [] }); Object.assign(fx.current.primary, { pools: [pool, { ...pool }, { ...pool, pool: "not-an-exact-id" }, { ...pool, project: "uniswap-v3" }] }); await stageSrc(); expect(vm(fetchUniswapV4Data).mock.lastCall?.[1]).toEqual(new Map([["ethereum", [id]]]));
  });

  it("stages direct sources even when Yields and Curve are both absent and preserves the Protocols veto", async () => {
    fx.reset({ primary: fx.primary({ dlYieldsAvailable: false, dlProtocolsAvailable: false }) });
    const result = await runCycle();
    expect(readMeta(result)).toMatchObject({
      sourceMode: "yields-absent", persistence: { skipped: true, skippedReason: "defillama-protocols-unavailable" },
    });
    expect(compScores).toHaveBeenCalledOnce();
    expect(persistScores).not.toHaveBeenCalled();
  });

  it.each([["surfaces a missing mandatory staging table from the producer", vm(mergeStaged), "D1_ERROR: no such table: dex_pool_registry"], ["surfaces a missing mandatory history table from the scoring producer", vm(compScores), "D1_ERROR: no such table: dex_liquidity_history"]])("%s", async (_l, prod, msg) => {
    prod.mockRejectedValueOnce(new Error(msg)); await expect(runCycle()).rejects.toThrow(msg);
  });

  it("degrades on critical family failure", async () => {
    fx.reset({ primary: fx.primary({ dlProtocolsAvailable: false }) }); const res = await runCycle(), m = readMeta(res); expect(res.status).toBe("degraded"); expect(m.failedSources).toContain("defillama-protocols"); expect(m.fallbackMode).toContain("dl-protocols-unavailable"); expect(m).toMatchObject({ rowsWritten: 0, persistence: { skipped: true, skippedReason: "defillama-protocols-unavailable" } });
    for (const fn of [persistScores, pubTargets, compPrices, pubChall, writeHist]) expect(fn).not.toHaveBeenCalled();
  });

  it("names the critical stage failure", async () => {
    fx.reset({ primary: fx.primary({ dlProtocolsAvailable: false, dlProtocolsFailureReason: "http-503" }) }); const res = await stageSrc(); expect(res.status).toBe("degraded"); expect(readMeta(res).dlProtocolsFailureReason).toBe("http-503"); expect(readMeta(res).reason).toBe("defillama-protocols-unavailable"); const h = mkSqlite();
    try {
      await logCronRun(h.db, STG_JOB, async () => res); expect(h.sqlite.prepare("SELECT status, degraded_reason FROM cron_runs WHERE job = ?").get(STG_JOB)).toEqual({ status: "degraded", degraded_reason: "defillama-protocols-unavailable" });
    } finally { h.sqlite.close(); }
  });

  it.each([["COUNT(*) as cnt FROM dex_liquidity", "coverage-count-read-failed"], ["SELECT total_tvl_usd, updated_at", "global-tvl-read-failed"], ["ORDER BY total_tvl_usd DESC", "top-ten-read-failed"], ["FROM cron_runs", "cron-history-read-failed"]])("retains accepted rows and generation when %s is unreadable", async (match, reason) => {
    const h = mkSqlite();
    try {
      h.sqlite.prepare("INSERT INTO dex_liquidity_publication_generations (generation_id, started_at, state, expected_row_count, created_at) VALUES ('accepted', 1700000000, 'published', 2, 1700000000)").run();
      const ins = h.sqlite.prepare("INSERT INTO dex_liquidity (stablecoin_id, symbol, total_tvl_usd, liquidity_score, coverage_class, updated_at, publication_generation_id, publication_state) VALUES (?, 'USD', ?, 80, 'primary', 1700000000, 'accepted', 'published')"); ins.run(USDT, 100); ins.run("__global__", 100);
      const failDb = mockD1([{ match, rows: [], throwError: new Error("baseline read failed") }]); const database = { ...h.db, prepare: (sql: string) => (sql.includes(match) ? failDb : h.db).prepare(sql) }; const res = await runCycle(database, GK); const m = readMeta(res);
      expect(res.status).toBe("degraded"); expect(m).toMatchObject({ reason: "required-baseline-read-failed", rowsWritten: 0, sourceCoverage: { baselineReadFailures: [reason] }, persistence: { skipped: true, skippedReason: "required-baseline-read-failed" } }); expect(MetaSchema.safeParse(m).success).toBe(true);
      expect(h.sqlite.prepare("SELECT stablecoin_id, total_tvl_usd, updated_at, publication_generation_id FROM dex_liquidity ORDER BY stablecoin_id").all()).toEqual(["__global__", USDT].map((stablecoin_id) => ({ stablecoin_id, total_tvl_usd: 100, updated_at: 1.7e9, publication_generation_id: "accepted" })));
      for (const fn of [persistScores, pubTargets, compPrices, writeHist, markConsumed]) expect(fn).not.toHaveBeenCalled();
    } finally { h.sqlite.close(); }
  });

  it.each([["GROUP BY coverage_class", "coverage-classes-read-failed"], ["SELECT stablecoin_id, pool_count", "watchlist-read-failed"], ["FROM dex_liquidity_run_rows r", "coin-tvl-read-failed"]])(
    "does not turn optional %s telemetry into a publication hold",
    async (match, reason) => {
      const failDb = mockD1([{ match, rows: [], throwError: new Error("optional baseline unavailable") }]); const res = await runCycle({ ...db, prepare: (sql: string) => sql.includes(match) ? failDb.prepare(sql) : db.prepare(sql) }, GK);
      expect(res.status).toBe("ok"); expect(readMeta(res).sourceCoverage.baselineReadFailures).toEqual([reason]); expect(persistScores).toHaveBeenCalledOnce(); expect(pubTargets).toHaveBeenCalledOnce();
    },
  );

  it("preserves the generation when Yields is unavailable and emergency baselines fail", async () => {
    vm(fetchSrcs).mockResolvedValueOnce(fx.primary({ dexProjects: new Set(["curve"]), curvePayloads: [{ data: { poolData: [] } }], dlYieldsAvailable: false })); vm(compScores).mockResolvedValueOnce(fx.scored({ scores: new Map([[USDT, { coverageClass: "primary", tvl: 2e9 }]]), globalAgg: { totalTvl: 2e9 }, diagnostics: fx.diagnostics() }) as unknown as Awaited<ReturnType<typeof compScores>>);
    const gdb = guardDb([coverageCount(165), globalLiquidity({ total_tvl_usd: 6e9, updated_at: 1_777_556_412 }),...coverageRows([{ stablecoin_id: USDT, total_tvl_usd: 4e9 }]), emptyProtocolRows(), { match: "FROM cron_runs", rows: [] }, { match: "WHERE stablecoin_id IN", rows: [] }], { batch: db.batch, exec: db.exec, dump: db.dump });
    const res = await runCycle(gdb, GK), m = readMeta(res); expect(res.status).toBe("degraded"); expect(m.failedSources).toContain("defillama-yields"); expect(m).toMatchObject({ rowsWritten: 0, persistence: { skipped: true, skippedReason: "dl-yields-unavailable" }, sourceCoverage: { currentGlobalTvl: 2e9, nearValueGuard: true, nearCoverageGuard: true, hardCoverageGuard: true } });
    expect(m).toMatchObject({ sourceMode: "yields-absent", degradedReason: "dl-yields-unavailable", acceptedGeneration: null });
    expect(m.sourceCoverage.emergencyFloorFailures).toContain("clean-baseline-unavailable");
    for (const fn of [persistScores, pubTargets, compPrices, pubChall, writeHist, markConsumed]) expect(fn).not.toHaveBeenCalled();
  });

  it.each(["critical-source", "coverage", "value", "persistence"] as const)("retains the measured target catalog after %s rejection and publishes only after accepted liquidity", async (rej) => {
    let cat = "accepted-targets"; vm(pubTargets).mockImplementationOnce(async () => { cat = "candidate-targets"; });
    if (rej === "critical-source") fx.current.primary.dlProtocolsAvailable = false;
    if (rej === "persistence") vm(persistScores).mockRejectedValueOnce(new Error("liquidity publication failed"));
    const gdb = guardDb([{ match: "SELECT coverage_class, COUNT(*) as cnt", rows: [] }, coverageCount(rej === "coverage" ? 100 : 1), globalLiquidity({ total_tvl_usd: rej === "value" ? 1e9 : 100, updated_at: 1_777_556_412 }),...coverageRows(), { match: "FROM cron_runs", rows: [] }, { match: "WHERE stablecoin_id IN", rows: [] }, emptyProtocolRows()]);
    if (rej === "critical-source") expect((await runCycle(gdb, GK)).status).toBe("degraded");
    else await expect(runCycle(gdb, GK)).rejects.toThrow(rej === "persistence" ? "liquidity publication failed" : "coverage guard tripped");
    expect(cat).toBe("accepted-targets"); expect(pubTargets).not.toHaveBeenCalled(); fx.reset(); expect((await runCycle()).status).toBe("ok"); expect(cat).toBe("candidate-targets"); expect(pubTargets).toHaveBeenCalledOnce(); expect(vm(pubTargets).mock.invocationCallOrder[0]).toBeGreaterThan(vm(persistScores).mock.invocationCallOrder.slice(-1)[0]!);
  });

  it("omits direct CEX depth traffic and metadata", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch"), res = await runCycle(), m = readMeta(res); expect(res.status).toBe("ok");
    expect(m).toMatchObject({ failedSources: [], stagedPoolsSkippedByExactIdentity: 0, stagedPoolsSkippedByUniqueDerivedIdentity: 0, sourceCoverage: { nearCoverageGuard: false, weakCoverageCoins: 0, qualityDriftSeverity: "none", qualityDriftFlags: [], coinsWithoutMeasuredBalances: 0, protocolTvlQuarantine: { tvlUsd: 0 } } });
    expect(m.sourceCoverage).not.toHaveProperty("directCexOrderbookDepth"); expect(fetchSpy).not.toHaveBeenCalled();
    expect(persistScores).toHaveBeenCalledWith(expect.objectContaining({ prepare: expect.any(Function), batch: expect.any(Function) }), expect.any(Map), fx.current.scores.scores, fx.current.scores.globalAgg, expect.any(Number), fx.current.scores.tvlStabilityMap, undefined, fx.current.scores.diagnostics.routeRemovalEvidence, fx.current.scores.retainedPoolsByStablecoin, undefined, undefined);
  });

  it("preserves partial-source telemetry", async () => {
    vm(fetchCake).mockResolvedValueOnce(apiRes([], { degraded: true, errors: ["bsc: The operation was aborted due to timeout"], degradedChains: ["bsc"] })); const sRes = await stageSrc(), sq = qualReasons(readMeta(sRes));
    expect(readMeta(sRes).directApiSourceSummary.sourceWarnings).toEqual(["pancakeswap-api: bsc: The operation was aborted due to timeout"]); expect(sRes.status).toBe("ok"); expect(sq).toEqual(["source-partial:pancakeswap-api:bsc", "direct-api-source-warnings"]);
    const m = readMeta(await consumeStageFn(db)); expect(m).toMatchObject({ degradedSources: ["pancakeswap-api:bsc"], failedSources: [] }); expect(qualReasons(m)).toEqual(sq);
  });

  it("reports optional failures without failing staging", async () => {
    fx.reset({ uniswapV4: { uniswapV4ExecutionCandidates: new Map(), failedChains: ["ethereum", "arbitrum"], chainFailures: [], exactAnsweredPoolIdsByChain: new Map() } }); const res = await stageSrc(); expect(res.status).toBe("ok"); expect(qualReasons(readMeta(res))).toEqual(["source-failed:uniswap-v4-subgraph:ethereum", "source-failed:uniswap-v4-subgraph:arbitrum"]);
  });

  it("derives the registered source slot", async () => {
    await stageSrc(); const atMs = Date.parse("2026-09-22T12:16:00Z"), cSlot = slotAt("halfHourlyChartsOffset", atMs), sSlot = slotAt("halfHourlyOffset", atMs); await consumeStageFn(db, undefined, undefined, cSlot); expect(cSlot - STAGE_LEAD).toBe(sSlot);
    expect(loadStageReady).toHaveBeenLastCalledWith(expect.objectContaining({ prepare: expect.any(Function), batch: expect.any(Function) }), expect.objectContaining({ expectedSourceSlotStartedAt: sSlot }), undefined);
  });

  it("publishes daily active and shadow targets", async () => {
    await runCycle(db, GK, undefined, undefined, undefined, undefined, { publishShadowTargets: true }); expect(vm(compScores).mock.lastCall?.[8]).toBe("active-and-shadow");
  });

  it("reports raw counts after compaction", async () => {
    const rawPoolCount = 15_430, [tk] = buildSymbolLookups().chainAddressToId.keys(); expect(tk).toBeDefined(); const sep = tk!.indexOf(":"), tracked = llamaPool({ pool: "tracked-pool", chain: tk!.slice(0, sep), project: "scale-dex", symbol: "TRACKED-QUOTE", tvlUsd: 1e6, volumeUsd1d: 5e4, volumeUsd7d: 3e5, underlyingTokens: [tk!.slice(sep + 1), "unknown-quote"] }), now = nowS();
    vm(fetchSrcs).mockResolvedValueOnce(fx.primary({ pools: [tracked], rawPoolCount, dexProjects: new Set(["scale-dex"]), curvePayloads: [{ readStartedAtSec: now - 1, generatedTimeMs: (now - 10) * 1e3 }, { readStartedAtSec: now - 1, generatedTimeMs: (now + 3600) * 1e3 }] })); const updates: CronProgressUpdate[] = [], res = await runCycle(db, GK, undefined, undefined, undefined, async (u) => { updates.push(u); });
    expect(vm(buildKnown).mock.lastCall?.[0]).toEqual([tracked]); expect(vm(procMetrics).mock.lastCall?.[0]?.pools).toEqual([tracked]);
    expect(readMeta(res)).toMatchObject({ rowsRead: rawPoolCount }); expect(updates.find((u) => u.stage === "primary-sources-loaded")).toMatchObject({ metadata: { countTotals: { defillamaPools: rawPoolCount }, curveBulkReads: [{ chain: CURVE_CHAINS[0], readStartedAtSec: now - 1, cacheGeneratedAtSec: now - 10 }, { chain: CURVE_CHAINS[1], readStartedAtSec: now - 1, cacheGeneratedAtSec: null }] } });
    expect(updates.find((u) => u.stage === "pool-processing")).toMatchObject({ itemsTotal: rawPoolCount, metadata: { countTotals: { primaryPools: rawPoolCount, primaryPoolsRetained: 1 } } });
  });

  it("releases graphs before loading staged pools", async () => {
    marks(nowS(), mkCoin(USDT, "USDT"), mkCoin(USDC, "USDC")); const ents = [...buildSymbolLookups().chainAddressToId], te = ents.find(([k, id]) => k.startsWith("ethereum:") && id === USDT), qe = ents.find(([k, id]) => k.startsWith("ethereum:") && id === USDC); expect(te).toBeDefined(); expect(qe).toBeDefined(); const chain = "ethereum", addr = te![0].slice(9), qAddr = qe![0].slice(9);
    const srcData = fx.primary({ pools: [llamaPool({ pool: "primary-pool", chain, project: "memory-dex", symbol: "TRACKED-QUOTE", tvlUsd: 1e6, volumeUsd1d: 5e4, volumeUsd7d: 3e5, stablecoin: false, underlyingTokens: [addr, qAddr] })], dexProjects: new Set(["memory-dex"]) });
    const dPool = apiPool({ chain, poolType: "fluid-dex", tokens: [{ address: addr, symbol: "TRACKED", decimals: 18 }, { address: qAddr, symbol: "QUOTE", decimals: 18 }], tvlUsd: 1e6, volume24hUsd: 5e4, feeRate: 0.0005, balances: [1e6, 1e6] }); const dRes = apiRes([dPool], { pagination: { state: "partial", headRefreshed: true, pagesFetched: 5, cursor: "next-page", cycleCompleted: false } });
    const cRes = apiRes([{ ...dPool, source: "pancakeswap", poolAddress: "0x3333333333333333333333333333333333333333", poolType: "pancakeswap-v3" }]); const curvePoolMap = new Map([["curve-key", {} as never]]), uniV3PoolFees = new Map([["fee-key", 500]]), uniV3ExecutionCandidates = new Map([["candidate-key", []]]);
    vm(fetchFluid).mockResolvedValueOnce(dRes); vm(fetchCake).mockResolvedValueOnce(cRes); vm(fetchRay).mockResolvedValueOnce(apiRes([], { warnings: ["release-warning"] }));
    vm(fetchSrcs).mockImplementationOnce(async () => {
      for (const fn of [fetchFluid, fetchCake, fetchMet, fetchRay, fetchOrca, fetchSlip]) expect(fn).toHaveBeenCalledOnce();
      expect([dRes.pools, cRes.pools]).toEqual([[], []]); return srcData;
    });
    vm(buildCurve).mockResolvedValueOnce({ curvePoolMap, curvePoolCandidatesByFingerprint: new Map(), curveBelowFloorTwinFingerprints: new Set(), curveIncompleteCensusChains: new Set(), priceObservations: new Map() }); vm(fetchV3).mockResolvedValueOnce({ uniV3PoolFees, uniV3SymbolFees: new Map(), uniV3PriceObs: new Map(), uniV3ExecutionCandidates, failedChains: [], failedChainReasons: {}, chainFailures: [] });
    vm(mergeStaged).mockImplementationOnce(async (_db, m, _k, now, _t, _r, conf, _c, _s, obs) => {
      expect([srcData.pools, srcData.dexProjects.size, dRes.pools, cRes.pools, curvePoolMap.size, uniV3PoolFees.size, uniV3ExecutionCandidates.size]).toEqual([[], 0, [], [], 1, 1, 1]); expect(conf?.enforcedChainsByProtocol.get("fluid")).toBeUndefined(); expect(conf?.confirmedExactKeysByProtocol.get("fluid")).toBeUndefined();
      return { ...fx.stagedPools(), stagedWriteback: buildWb(m, now), observedThisRun: priceRef.captureObservedPoolPrices({ metrics: m, priceObservations: obs }, now) };
    });
    const startedAt = nowS(), res = await runCycle(); expect(mergeStaged).toHaveBeenCalledOnce(); const targets = [...vm(compScores).mock.lastCall![5]!.values()];
    expect(targets).toContainEqual(expect.objectContaining({ stablecoinId: USDT, adapterProfileId: "pancakeswap-v3-quoter-v2", poolId: "ethereum:0x3333333333333333333333333333333333333333", poolTokenAddresses: [addr, qAddr], tokenIn: expect.objectContaining({ address: addr, trackedAssetId: USDT }), tokenOut: expect.objectContaining({ address: qAddr, trackedAssetId: USDC }), feePips: 500, retainedTvlUsd: 1e6, capturedAt: expect.any(Number) }));
    expect(targets.every((t) => t.capturedAt >= startedAt)).toBe(true); const m = readMeta(res); expect(m.directApiSourceSummary?.sourceWarnings).toContain("raydium-api: release-warning"); expect(m.directApiSourceSummary?.pagination).toContainEqual({ source: "fluid-dex-api", state: "partial", headRefreshed: true, pagesFetched: 5, cursor: "next-page", cycleCompleted: false });
  });

  it("tolerates optional outages with intact coverage", async () => {
    vm(fetchRay).mockResolvedValueOnce(apiRes([], { ok: false, degraded: true, errors: ["query poolType type error"] })); const res = await runCycle(), m = readMeta(res); expect(res.status).toBe("ok"); expect(m.failedSources).toContain("raydium-api"); expect(m.fallbackMode).toContain("raydium-api-unavailable"); expect(m.sourceCoverage?.sourceDegradedFamilies).toEqual([]); expect(persistScores).toHaveBeenCalled();
  });

  it("stages BSC V3 shadow candidates", async () => {
    marks(nowS(), mkCoin(USDT, "USDT"), mkCoin("usd1-world-liberty-financial", "USD1"));
    vm(fetchBscSh).mockResolvedValueOnce(apiRes([bscPool("0xf150d29d92e7460a1531cbc9d1abeab33d6998e4")]));
    await runCycle(); expect([...vm(compScores).mock.lastCall![7]!.values()]).toContainEqual(expect.objectContaining({ stablecoinId: USDT, adapterProfileId: "uniswap-v3-quoter-v2", chain: "bsc", poolId: "bsc:0xf150d29d92e7460a1531cbc9d1abeab33d6998e4", feePips: 100, retainedTvlUsd: 2e6 }));
  });

  it("drains direct APIs before primary and subgraphs", async () => {
    const gate = deferred<ReturnType<typeof directRes>>(), entered = deferred<void>(); vm(fetchFluid).mockImplementationOnce(() => { entered.resolve(); return gate.promise; }); const p = runCycle();
    try { await entered.promise; expect(fetchSrcs).not.toHaveBeenCalled(); expect(fetchV3).not.toHaveBeenCalled(); }
    finally { gate.resolve(directRes()); await p; }
    expect(fetchSrcs).toHaveBeenCalledOnce(); expect(fetchV3).toHaveBeenCalledOnce();
  });

  it.each([false, true])("checks the retained Fluid pool before capturing a live quote (paused %s)", async (paused) => {
    const now = nowS(); vi.spyOn(Date, "now").mockReturnValue(now * 1000); const address = "0x97f32e5091d0e6aee24beb398e6592ae111dee9c"; const tokens = [ETH_USDC, "0xd0580192e98ea6ceb9c7b6191ed2e27560911697"]; const pool = llamaPool({ pool: address, chain: "Ethereum", project: "fluid-dex", symbol: "USDC-TRUSD", tvlUsd: 2_593_517, underlyingTokens: tokens }); const index: FluidSwapStatusIndex = new Map();
    indexFluidSwapStatuses(index, "ethereum", [{ address, token0Address: tokens[0], token1Address: tokens[1], state: { isSwapAndArbitragePaused: paused } }], now); vm(fetchFluid).mockResolvedValueOnce(apiRes([], { fluidSwapStatuses: index }));
    vm(fetchSrcs).mockResolvedValueOnce(fx.primary({ pools: [pool], dexProjects: new Set([pool.project]) })); const real = await vi.importActual<typeof import("../dex-liquidity/process-pools")>("../dex-liquidity/process-pools");
    vm(procMetrics).mockImplementationOnce((inputs) => {
      const result = real.processPoolMetrics(inputs); Object.assign(result.metrics.get(USDC)!.pools[0]!, { price: 1, priceObservedAt: now }); return result;
    });
    const refresh = vi.spyOn(priceRef, "refreshPoolPrices"); await stageSrc(); expect([...(refresh.mock.calls[0]![0].observedThisRun ?? [])]).toEqual(paused ? [] : [js([USDC, `ethereum:${address}`, 1, now])]);
  });

  it("shares cached prices across conversion, observations and scoring", async () => {
    let conv: Map<string, number> | undefined, obs: Map<string, number> | undefined; marks(123, mkCoin(USDC, "USDC", 0.97), mkCoin(USDT, "USDT", 1.01), mkCoin("ignored-zero", "ZERO", 0));
    vm(fetchFluid).mockResolvedValueOnce(apiRes([apiPool({ poolType: "fluid-dex", tvlUsd: 5e5, volume24hUsd: 12e4, balances: [25e4, 25e4] })])); vm(convGt).mockImplementationOnce((...a) => { conv = new Map(a[4]); return new Map([[USDC, []]]); }); vm(extObs).mockImplementationOnce((...a) => { obs = new Map(a[4]); return new Map([[USDC, []]]); }); await runCycle();
    for (const m of [conv, obs, vm(compScores).mock.lastCall?.[13]]) { expect(m).toBeInstanceOf(Map); expect([...(m?.entries() ?? [])]).toEqual([[USDC, 0.97], [USDT, 1.01]]); }
  });

  it.each([[false, true], [true, false], [true, true]])("requires both clocks to retain ratio prices (market %s, ratio %s)", async (hasMark, hasClk) => {
    const now = 1.79e9, obsAt = now - 60, adm = hasMark && hasClk; vi.spyOn(Date, "now").mockReturnValue(now * 1e3); fx.current.stagedPools.registryEvaluatedAtSec = now;
    let observations: unknown; const snap: { pool?: PoolEntry } = {}, origS = vm(compScores).getMockImplementation()!, origP = vm(compPrices).getMockImplementation()!; vm(compScores).mockImplementationOnce(async (...a) => { snap.pool = structuredClone(a[1].get(USDC)?.pools.find((p) => p.source === "direct_api")); return origS(...a); });
    vm(compPrices).mockImplementationOnce(async (...a) => { observations = structuredClone(a[0].exactPriceEvidenceByStablecoin?.get(USDC)); return origP(...a); }); vi.spyOn(priceVal, "loadPriceValidationReferences").mockResolvedValueOnce({ rates: { peggedEUR: 1.25 }, type: "fresh", updatedAt: now });
    const cp = { stablecoinId: "eurc-circle", priceUsd: 1.25, observedAtSec: obsAt, observedAtMode: "upstream", source: "kraken+coinbase" };
    if (hasMark) marks(now, { ...mkCoin("eurc-circle", "EURC", 1.25), priceSource: "kraken+coinbase", priceConfidence: "high", agreeSources: ["kraken", "coinbase"], priceObservedAt: obsAt });
    const poolShaping = await vi.importActual<typeof import("../../lib/dex-api-pool-shaping")>("../../lib/dex-api-pool-shaping"); vm(convGt).mockImplementation(poolShaping.convertToGtNewPools); vm(extObs).mockImplementation(poolShaping.extractPriceObservations);
    vm(fetchFluid).mockResolvedValueOnce(apiRes([apiPool({ tokens: [{ address: ETH_USDC, symbol: "USDC", decimals: 6 }, { address: "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c", symbol: "EURC", decimals: 6 }], price: 0.8, ratioObservedAtSec: hasClk ? now - 20 : undefined, tvlUsd: 1e6, volume24hUsd: 1e5, balances: [5e5, 4e5] })])); await runCycle();
    expect(observations).toEqual(adm ? [expect.objectContaining({ price: expect.closeTo(1), observedAt: obsAt, counterpartyPrice: cp })] : undefined); const conv = vm(convGt).mock.results.flatMap((r) => r.type === "return" ? r.value.get(USDC) ?? [] : []);
    expect(conv).toEqual([expect.objectContaining({ address: "0x1111111111111111111111111111111111111111", tvlUsd: 1e6, price: adm ? expect.closeTo(1) : 0, priceObservedAt: adm ? obsAt : null, measurement: expect.objectContaining({ tvlMeasured: true, priceMeasured: adm }) })]); expect(conv[0]?.priceCounterparty).toEqual(adm ? cp : undefined);
    expect(snap.pool).toMatchObject({ source: "direct_api", tvlUsd: 1e6 }); expect(snap.pool?.price).toEqual(adm ? expect.closeTo(1) : undefined); expect(snap.pool?.priceObservedAt).toBe(adm ? obsAt : undefined); expect(snap.pool?.priceCounterparty).toEqual(adm ? cp : undefined);
  });

  it("compares drift against prior metadata", async () => {
    vm(fetchSrcs).mockResolvedValueOnce(fx.primary({ protocolTvlCaps: new Map([["curve", 50]]) })); vm(fetchFluid).mockResolvedValueOnce(apiRes([apiPool({ poolAddress: "0xfluid-pool", balances: [5e10, 5e10] })])); vm(extObs).mockReturnValueOnce(new Map([[USDC, [{ sourceFamily: "gecko_terminal", price: 1, tvl: 100, chain: "Ethereum", protocol: "curve" }]]]));
    vm(compScores).mockResolvedValueOnce(fx.scored({
      scores: new Map([[USDC, { coverageClass: "fallback", coverageConfidence: 0.55, tvl: 100, balanceMeasuredTvlUsd: 0, sourceMix: { gecko_terminal: { poolCount: 1, tvlUsd: 100 } } }]]),
      globalAgg: { totalTvl: 100 }, retainedPoolsByStablecoin: new Map([[USDC, [{ source: "gecko_terminal", tvlUsd: 100, project: "curve", extra: { measurement: { balanceMeasured: false } } }]]]),
      diagnostics: fx.diagnostics({ protocolTvlQuarantine: { reason: "fallback-protocol-tvl-exceeds-headroom", poolCount: 1, protocolCount: 1, tvlUsd: 50 }, globalProtocolOverCapUsd: 60 }),
    }) as unknown as Awaited<ReturnType<typeof compScores>>);
    const driftDb = guardDb([
      coverageCount(5),
      globalLiquidity({ total_tvl_usd: 100 }),
      ...coverageRows([{ stablecoin_id: USDC, total_tvl_usd: 100 }]),
      emptyProtocolRows(),
      { match: "SELECT started_at, status, metadata", alsoMatch: "cron_runs", rows: [{ started_at: 1, status: "ok", metadata: js({ methodologyVersion: LIQUIDITY_METHODOLOGY_VERSION, stagedPoolsMerged: 10, stagedPoolsSkipped: 0, sourceCoverage: { dlYieldsAvailable: true, dlProtocolsAvailable: true, currentGlobalTvl: 100, priceObservationCoins: 5, measuredBalanceCoveragePct: 0.5, weakCoverageCoins: 0, qualityDriftCandidates: [{ flag: "price-observation-drop", consecutiveRuns: 1, baselineValue: 5, observedValue: 1 }, { flag: "measured-balance-drop", consecutiveRuns: 1, baselineValue: 0.5, observedValue: 0 }, { flag: "watchlist-pool-drop:usdc-circle", consecutiveRuns: 1, baselineValue: 5, observedValue: 1 }] } }) }] },
      { match: "WHERE stablecoin_id IN", rows: [{ stablecoin_id: USDC, pool_count: 5, coverage_confidence: 0.9, total_tvl_usd: 100, balance_measured_tvl_usd: 50 }] },
    ], { batch: db.batch, exec: db.exec, dump: db.dump });
    const m = readMeta(await runCycle(driftDb, GK)); expect(m.sourceCoverage).toMatchObject({ qualityDriftSeverity: "high", coinsWithoutMeasuredBalances: 1, coinsGtOnly: 1, coinsCrawlerOnly: 1, coinsPriceOnlyNoMeasuredLiquidity: 1 });
    expect(m.sourceCoverage?.qualityDriftFlags).toEqual(expect.arrayContaining(["price-observation-drop", "measured-balance-drop", "watchlist-pool-drop:usdc-circle"])); expect(MetaSchema.parse(m).methodologyVersion).toBe(LIQUIDITY_METHODOLOGY_VERSION);
    expect(MetaSchema.parse(m).sourceCoverage).toMatchObject({ globalProtocolOverCapUsd: 60, protocolTvlQuarantine: { reason: "fallback-protocol-tvl-exceeds-headroom", poolCount: 1, protocolCount: 1, tvlUsd: 50 } });
    expect(m.sourceCoverage?.topAssetCoverageDeltas).toEqual([[USDC, -0.8], [USDT, null], ["dai-makerdao", null], ["usds-sky", null], ["usde-ethena", null]].map(([stablecoinId, poolCountPctDelta]) => expect.objectContaining({ stablecoinId, poolCountPctDelta })));
  });

  it("vetoes DL Orca with cg_onchain and DB exceptions", async () => {
    const ok = "9j7M8s9d5M5x6o8N9vQm3P4r5T6u7V8w9X1y2Z3a4Bc", ex = "3qZa8bvh111111111111111111111111111111111111", bad = "5ezUfGzm111111111111111111111111111111111111", u = "4f44c5d5-b1c2-4b1c-a111-123456789abc"; const mk = (pool: string, tvlUsd = 25e3) => llamaPool({ pool, chain: "Solana", project: "orca-dex", symbol: "MYRC-USDC", tvlUsd, underlyingTokens: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"] });
    const res = filterPrimaryPoolsByAuthoritativeOrcaCensus([mk(ok), mk(ex), mk(bad), mk(bad, 5e3), mk(u)], new Set([`solana:${ok}`]), new Set([`solana:${ex}`])); expect([res.skippedCount, res.filteredPools.map((p) => [p.pool, p.tvlUsd])]).toEqual([1, [[ok, 25e3], [ex, 25e3], [bad, 5e3], [u, 25e3]]]);
    for (const fail of [false, true]) {
      fx.reset({ primary: fx.primary({ pools: [mk(ex), mk(bad)] }) }); vm(buildKnown).mockClear();
      vm(fetchOrca).mockResolvedValueOnce(apiRes([], { physicalPoolCensus: { exactPoolKeys: [`solana:${ok}`], incompleteChains: [] } })); const tdb = { ...db, prepare: (s: string) => s.includes("dex_pool_registry") ? { bind: () => ({ all: async () => { if (fail) throw new Error("d1"); return { results: [{ pool_id: ex }], success: true }; } }) } : emptyStmt(s) } as unknown as D1Database;
      await stageFn(tdb, GK); expect(vm(buildKnown).mock.calls[0]?.[0].map((p) => p.pool)).toEqual(fail ? [ex, bad] : [ex]);
    }
  });
});

describe("dex liquidity stage same-hour recovery", () => {
  const openDbs: DatabaseSync[] = [], schedMs = Date.parse("2026-09-23T15:16:00Z"); const cSlot = slotAt("halfHourlyChartsOffset", schedMs), sSlot = cSlot - STAGE_LEAD, hSlot = slotAt("halfHourlyChartsOffset", Date.parse("2026-09-23T15:46:00Z"));
  let h: { sqlite: DatabaseSync; db: D1Database }, realStg: typeof import("../dex-liquidity/scoring-stage"); beforeAll(async () => { realStg = await vi.importActual<typeof import("../dex-liquidity/scoring-stage")>("../dex-liquidity/scoring-stage"); });
  const consume = (opts?: Parameters<typeof consumeStageFn>[4], slot = cSlot, sig?: AbortSignal) => consumeStageFn(h.db, sig, undefined, slot, opts); const recErr = () => h.sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, slot_started_at) VALUES ('sync-dex-liquidity-stage', ?, 83449, 'error', ?)").run(sSlot + 13, sSlot);
  const recLease = (until = Math.floor(schedMs / 1e3) + 300) => h.sqlite.prepare("INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at) VALUES ('sync-dex-liquidity-stage', 'stage-owner', ?, ?, ?)").run(until, Math.floor(schedMs / 1e3), Math.floor(schedMs / 1e3));
  const usePoll = () => { vi.useRealTimers(); vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); vi.setSystemTime(schedMs); }; const stageHr = () => stageFn(h.db, GK, undefined, undefined, undefined, undefined, sSlot);
  const stgState = () => h.sqlite.prepare("SELECT state FROM dex_liquidity_scoring_stages WHERE source_slot_started_at = ?").get(sSlot); const cntTbl = (t: string) => h.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${t}`).get();

  function recoveryOptions(stageReadyDeadlineMs: number, graphApiKey: string | null) { return { stageReadyDeadlineMs, stageRecovery: { graphApiKey } }; }

  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); for (const s of openDbs.splice(0)) s.close(); });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(schedMs); vi.clearAllMocks(); fx.reset(); vm(loadGenId).mockResolvedValue(null);
    vm(persistStage).mockImplementation(realStg.persistDexLiquidityScoringStage); vm(loadStage).mockImplementation(realStg.loadDexLiquidityScoringStage); vm(loadStageReady).mockImplementation(realStg.loadDexLiquidityScoringStageWhenReady); vm(markConsumed).mockImplementation(realStg.markDexLiquidityScoringStageConsumed); h = mkSqlite(); openDbs.push(h.sqlite);
  });

  const catalog = () => h.sqlite.prepare("SELECT value FROM cache WHERE key='dex-measured-aero-pricing-catalog:v1'").get();
  it.each(["ok","degraded","legacy-stage-skipped","invalid","mismatch"])("publishes retained Aero targets (%s)", async mode => {
    const poolType = "aero-slipstream-1bp", chain = "ethereum"; const pool = apiPool({ chain, poolType, balances: [5e4, 5e4], source: "aero-slipstream", tickSpacing: 1, factoryAddress: "0xf4fd2e6c5b60c5b365cd1b96dd6245e6d60414c2", ratioObservedAtSec: nowS() });
    marks(nowS(), mkCoin(USDC, "USDC"), mkCoin(USDT, "USDT")); const retained = [5e4, 49999, 1e5, 1e5].map((tvlUsd, i) => ({ poolId: chain + ":" + pool.poolAddress.slice(0,-1) + i, project: "aero", tvlUsd, poolType, source: i === 2 ? "dl" : "direct_api" })); const drained = pool.poolAddress.slice(0, -1) + "d", unseen = pool.poolAddress.slice(0, -1) + "e";
    if (mode === "degraded") {
      const priorAt = nowS() - 3600, priorGen = "dex-liquidity-" + priorAt; h.sqlite.prepare("INSERT INTO dex_liquidity_publication_generations(generation_id,started_at,state,expected_row_count,written_row_count,current_row_count,created_at,published_at) VALUES(?,?,'published',1,1,1,?,?)").run(priorGen, priorAt, priorAt, priorAt);
      const t = (addr: string) => aeroTarget({ poolId: chain + ":" + addr, capturedAt: priorAt, retainedTvlUsd: 150000 }); h.sqlite.prepare("INSERT INTO cache(key,value,updated_at) VALUES('dex-measured-aero-pricing-catalog:v1',?,?)").run(js({ generationId: priorGen, targets: [{ target: t(drained), generationId: priorGen }, { target: t(unseen), generationId: priorGen }] }), priorAt);
    }
    vm(fetchAero).mockResolvedValueOnce(apiRes(retained.map(r => ({ ...pool, poolAddress: r.poolId.split(":")[1] })), mode === "degraded" ? { degraded: true, degradedChains: [chain], errors: ["eth:warn"], confirmedPricingOnlyInvalidations: [{ source: "aero-slipstream", chain, poolAddress: drained as `0x${string}`, tokenAddresses: [pool.tokens[0].address, pool.tokens[1].address] }] } : {}));
    fx.current.poolMetrics.metrics.set(USDC, { stablecoinId: USDC, symbol: "USDC", pools: retained.map(r => ({ ...r, chain, symbol: "USDC-USDT", volumeUsd1d: null })) }); fx.current.scores.retainedPoolsByStablecoin.set(USDC, retained.slice(0,3)); await stageHr();
    if (mode !== "ok" && mode !== "degraded") {
      const key = mode === "mismatch" ? "|" + retained[3].poolId + "|" : mode === "invalid" ? '"pricingTarget":{"schemaVersion"' : '"pricingTargetsTransported"'; h.sqlite.prepare("UPDATE dex_liquidity_scoring_stage_chunks SET payload_json=replace(payload_json,?,?)").run(key, key.slice(0,-2) + "X" + key.at(-1)); const meta = readMeta(await consume());
      if (mode === "mismatch") {
        expect(meta.invalidPricingTargetCount).toBe(1); expect(jp(String(catalog()?.value)).targets).toHaveLength(1);
      } else if (mode === "invalid") expect(meta).toMatchObject({ invalidPricingTargetCount: 3, quality: { reasons: expect.arrayContaining(["pricing-catalog-invalid-target"]) } });
      else { expect(meta.pricingCatalog).toBe(mode); expect(catalog()).toBeUndefined(); }
      return;
    }
    if (mode === "degraded") {
      await consume(); expect(jp(String(catalog()?.value)).targets.map((x: { target: { poolId: string } }) => x.target.poolId).sort()).toEqual([retained[0].poolId, chain + ":" + unseen].sort()); return;
    }
    vm(compPrices).mockRejectedValueOnce(Error("cutover")); await expect(consume()).rejects.toThrow("cutover"); expect(catalog()).toBeUndefined(); await consume();
    expect(jp(String(catalog()?.value)).targets).toMatchObject([{ target: { poolId: retained[0].poolId, retainedTvlUsd: 5e4 } }]); expect(vm(compScores).mock.calls[0][7]).toEqual(new Map()); expect(vm(pubTargets).mock.calls[0][1]).toMatchObject({ active: [], shadow: [] });
  });

  it("consumes once across ticks and retries", async () => {
    const ref = vi.spyOn(priceRef, "refreshPoolPrices"); vm(compPrices).mockResolvedValueOnce({ publicationOutcome: "already-published", rejectedObservationCount: 0, rejectedByStablecoin: [], truncatedStablecoins: 0 }); await stageHr(); await consume(); expect(catalog()).toBeUndefined(); vm(loadGenId).mockResolvedValue(`dex-liquidity-${Math.floor(schedMs / 1e3)}`);
    for (const slot of [cSlot, hSlot]) { const r = await consume(undefined, slot); expect(r.status).toBe("skipped_neutral"); expect(readMeta(r).reason).toBe("liquidity-cadence-reuse"); }
    expect(persistScores).toHaveBeenCalledOnce(); expect(markConsumed).toHaveBeenCalledOnce(); expect(ref).toHaveBeenCalledOnce();
  });

  it.each([["old", "degraded", "raydium-api-unavailable", false, false], ["old", "degraded", "raydium-api-unavailable", false, true], ["old", "degraded", "aero-slipstream-api-unavailable", true, true], ["direct-pool-v2", "ok", null, false, false]])("holds the accepted generation when a direct source fails and its remembered rows are all %s", async (identityReviewVersion, status, reason, aero, ok) => {
    const chain = aero ? "ink" : "solana", refreshedAt = sSlot - 7200; await regPersist.upsertStagedPools(h.db, [stagedPool({ poolId: `${chain}:pool`, source: "direct_api", chain, poolType: aero ? "aero-slipstream-1bp" : "raydium-clmm", rawJson: js({ identityReviewVersion }), refreshedAt })]);
    vm(aero ? fetchAero : fetchRay).mockResolvedValueOnce(apiRes([], { ok, degraded: true, errors: ["down"], ...(aero && { degradedChains: [chain] }) })); await stageHr(); const res = await consume(); expect([res.status, readMeta(res).persistence.skippedReason]).toEqual([status, reason]);
  });

  it("reuses output after failed consumed marker", async () => {
    await stageHr(); vm(markConsumed).mockRejectedValueOnce(new Error("marker unavailable")); await consume(); vm(loadGenId).mockResolvedValue(`dex-liquidity-${Math.floor(schedMs / 1e3)}`); expect((await consume(undefined, hSlot)).status).toBe("skipped_neutral"); expect(persistScores).toHaveBeenCalledOnce();
  });

  it("skips v18 before publication", async () => {
    await stageHr(); h.sqlite.exec("UPDATE dex_liquidity_scoring_stage_chunks SET payload_json = replace(payload_json, '\"schemaVersion\":20', '\"schemaVersion\":18') WHERE chunk_index = 0;"); const res = await consume(); expect(res.status).toBe("skipped_neutral");
    expect(readMeta(res)).toMatchObject({ reason: "scoring-stage-payload-version-mismatch", payloadVersion: 18, persistence: { generationId: null, skipped: true, publicationStarted: false } }); expect(catalog()).toBeUndefined(); expect(persistScores).not.toHaveBeenCalled(); expect(markConsumed).not.toHaveBeenCalled();
  });

  it("leaves rejected candidates ready", async () => {
    vm(fetchSrcs).mockResolvedValueOnce({ ...fx.current.primary, dlProtocolsAvailable: false }); await stageHr(); await consume(); expect(catalog()).toBeUndefined(); expect(markConsumed).not.toHaveBeenCalled(); expect(stgState()).toEqual({ state: "ready" });
  });

  it.each([["refuses recovery after its inherited invocation deadline before claiming the source lease", 9e5, "invocation-deadline-exhausted"], ["refuses recovery with only consumer headroom before claiming the source lease", CRON_TIMEOUT_MS["sync-dex-liquidity"]! - 12e4, "consumer-headroom-exhausted"]])("%s", async (_l, ageMs, reason) => {
    recErr(); await expect(consume({ deadline: createSlotDeadline(Date.now() - ageMs), stageRecovery: { graphApiKey: "heavy-graph-key" } })).rejects.toThrow(reason); expect(fetchSrcs).not.toHaveBeenCalled(); expect(cntTbl("cron_leases")).toEqual({ count: 0 });
  });

  it.each(["publication", "reuse"] as const)("passes the %s event deadline through recovery without using the old source slot", async (mode) => {
    recErr(); if (mode === "reuse") vi.setSystemTime(hSlot * 1e3);
    const dl = createSlotDeadline(Date.now() - 12e4); const spies = [vi.spyOn(v2Enrich, "enrichEvmV2ExecutionModels"), vi.spyOn(quoterEnrich, "enrichQuoterV2ExecutionTargets"), vi.spyOn(v4Enrich, "enrichUniswapV4ExecutionTargets")]; await consume({ deadline: dl, stageReadyDeadlineMs: Date.now() + 9e4, stageRecovery: { graphApiKey: GK } }, mode === "publication" ? cSlot : hSlot);
    for (const s of spies) {
      expect(s).toHaveBeenCalledTimes(1); expect(s.mock.calls[0]![0].deadline).toMatchObject({ eventEntryMs: dl.eventEntryMs, platformDeadlineMs: Math.min(dl.latestAdmissionMs(0, 12e4), dl.eventEntryMs + CRON_TIMEOUT_MS["sync-dex-liquidity"]! - 12e4) });
    }
    expect(dl.eventEntryMs).not.toBe(sSlot * 1e3);
  });

  it("reports inline recovery of errored stages", async () => {
    recErr(); const res = await consume(recoveryOptions(schedMs + 9e4, GK));
    expect(res.status).toBe("ok"); expect(readMeta(res)).toMatchObject({ stageRecovery: { reason: "stage-run-errored", sourceSlotStartedAt: sSlot, generationId: `dex-liquidity-scoring-stage:${sSlot}`, stageResult: { status: "ok", metadata: { graphApiKeyConfigured: true, targetEnrichment: [] } } }, measuredTargetFunnel: { stageOrigin: "recovery", graphApiKeyConfigured: true }, priceRefresh: { requests: 0 } });
    expect(stgState()).toEqual({ state: "consumed" }); expect(h.sqlite.prepare("SELECT lease_until FROM cron_leases WHERE job = 'sync-dex-liquidity-stage'").get()).toBeUndefined();
  });

  it("recovers failed stages immediately", async () => {
    await stageHr(); h.sqlite.prepare("UPDATE dex_liquidity_scoring_stages SET state = 'failed' WHERE source_slot_started_at = ?").run(sSlot); const res = await consume(recoveryOptions(schedMs + 9e4, GK)); expect(res.status).toBe("ok"); expect(readMeta(res).stageRecovery).toMatchObject({ reason: "stage-generation-failed", sourceSlotStartedAt: sSlot });
  });

  it("recovers missing stages after deadline", async () => {
    const res = await consume(recoveryOptions(schedMs - 1, GK)); expect(res.status).toBe("ok"); expect(readMeta(res).stageRecovery).toMatchObject({ reason: "stage-missing", sourceSlotStartedAt: sSlot });
  });

  it.each([null, "", "   "])("refuses misconfigured caller recovery without Graph (%j), not a heavy role restriction", async (graphApiKey) => {
    await expect(consume(recoveryOptions(schedMs - 1, graphApiKey))).rejects.toThrow("missing-graph-api-key");
    for (const fn of [fetchSrcs, persistScores, pubTargets]) expect(fn).not.toHaveBeenCalled();
    for (const t of ["dex_liquidity_scoring_stages", "dex_liquidity_scoring_stage_chunks", "cron_leases"]) expect(cntTbl(t)).toEqual({ count: 0 });
  });

  it.each([1, 1e4])("carries compaction quarantine across real stage serialization into consumer quality (TVL=%s)", async (tvlUsd) => {
    fx.reset(); vm(fetchSrcs).mockResolvedValueOnce({ ...fx.current.primary, poolRejections: [{ reason: "invalid-pool-identity", poolIds: ["malformed-primary"], count: 1, tvlUsd }] }); await stageHr(); const res = await consume(recoveryOptions(schedMs - 1, null)); expect(res.status).toBe(tvlUsd >= 1e4 ? "degraded" : "ok");
    expect(readMeta(res)).toMatchObject({ poolRejections: [], poolRejectionMateriality: { rejectedPoolCount: 1, rejectedPoolTvlUsd: tvlUsd, material: tvlUsd >= 1e4 ? null : false } });
  });

  it("consumes ready stages without credentials", async () => {
    await stageHr(); vm(fetchSrcs).mockClear(); const res = await consume(recoveryOptions(schedMs - 1, null)); expect(res.status).toBe("ok"); expect(fetchSrcs).not.toHaveBeenCalled(); expect(pubTargets).toHaveBeenCalledOnce(); expect(stgState()).toEqual({ state: "consumed" });
  });

  it("uses heavy Graph key for :46 recovery", async () => {
    recErr(); vi.setSystemTime(hSlot * 1e3); const res = await consume({ stageRecovery: { graphApiKey: "heavy-graph-key" } }, hSlot); expect(res.status).toBe("ok"); expect(fetchSrcs).toHaveBeenCalled(); expect(pubTargets).toHaveBeenCalledOnce(); expect(readMeta(res).stageRecovery).toMatchObject({ reason: "stage-run-errored" }); expect(stgState()).toEqual({ state: "consumed" });
  });

  it("names terminal failure without recovery", async () => {
    recErr(); await expect(consume({ stageReadyDeadlineMs: schedMs + 9e4 })).rejects.toThrow(`DEX liquidity scoring stage run errored for source slot ${sSlot}`); expect(cntTbl("dex_liquidity_scoring_stages")).toEqual({ count: 0 });
  });

  it("waits neutrally at producer deadline", async () => {
    usePoll(); recLease(); let done = false; const pend = consume(recoveryOptions(schedMs + 9e4, null)).then((r) => { done = true; return r; }); await vi.advanceTimersByTimeAsync(89_999); expect(done).toBe(false); await vi.advanceTimersByTimeAsync(1); const res = await pend;
    expect(Date.now()).toBe(schedMs + 9e4); expect(res).toMatchObject({ status: "skipped_neutral", itemCount: 0, productivity: { productive: false, reason: "scoring-stage-producer-running" } });
    expect(readMeta(res)).toMatchObject({ reason: "scoring-stage-producer-running", sourceSlotStartedAt: sSlot, readinessDeadlineMs: schedMs + 9e4, persistence: { generationId: null, skipped: true, skippedReason: "scoring-stage-producer-running" }, d1Cost: { coverage: "partial" } }); expect(readMeta(res).d1Cost.bindingCalls).toBeGreaterThan(0);
    for (const fn of [fetchSrcs, persistScores, pubTargets, markConsumed]) expect(fn).not.toHaveBeenCalled();
    for (const t of ["dex_liquidity_scoring_stages", "dex_liquidity_scoring_stage_chunks", "dex_liquidity"]) expect(cntTbl(t)).toEqual({ count: 0 });
    expect(h.sqlite.prepare("SELECT lease_owner FROM cron_leases WHERE job = 'sync-dex-liquidity-stage'").get()).toEqual({ lease_owner: "stage-owner" });
  });

  it.each(["absent", "expired"] as const)("does not classify an %s producer lease as a live wait", async (lease) => {
    usePoll(); if (lease === "expired") recLease(Math.floor(schedMs / 1e3) + 60);
    const rej = expect(consume({ stageReadyDeadlineMs: schedMs + 9e4 })).rejects.toBeInstanceOf(MissingStageErr); await vi.advanceTimersByTimeAsync(9e4); await rej; expect(Date.now()).toBe(schedMs + 9e4); expect(fetchSrcs).not.toHaveBeenCalled(); expect(persistScores).not.toHaveBeenCalled(); expect(cntTbl("dex_liquidity_scoring_stages")).toEqual({ count: 0 });
  });

  it("catalogs pricing-only targets after cutover, evicting drained and refusing future ones", async () => {
    const now = nowS(), usd1 = "usd1-world-liberty-financial", [base, late, future, drained] = [1, 2, 3, 4].map((n) => `0x${String(n).repeat(40)}` as const);
    const catalog = () => { const r = h.sqlite.prepare("SELECT value, updated_at FROM cache WHERE key LIKE 'dex-measured-pricing-only-%'").get()!; return [r.updated_at, jp(String(r.value)).map((e: { target: PoolEntry }) => e.target.poolId!.slice(4)).sort()]; };
    const prior = makeV3Target({ stablecoinId: usd1, chain: "bsc", poolId: `bsc:${drained}`, capturedAt: now - 60 }); prior.tokenIn.trackedAssetId = usd1;
    await rememberPricingProbeTargets(h.db, "prior", [prior], now - 60);
    marks(now, mkCoin(USDT, "USDT"), { ...mkCoin(usd1, "USD1"), priceSource: "coingecko", agreeSources: ["coingecko"] });
    const pools = [bscPool(base!, { valueBounded: true }), bscPool(late!), bscPool(future!)], [t0, t1] = pools[0]!.tokens;
    vm(fetchBscSh).mockResolvedValueOnce(apiRes(pools, { confirmedPricingOnlyInvalidations: [{ source: "uniswap-v3-shadow", chain: "bsc", poolAddress: drained!, tokenAddresses: [t0.address, t1!.address] }] }));
    await stageHr();
    vm(loadStageReady).mockImplementation(async (...a) => {
      const s = await realStg.loadDexLiquidityScoringStageWhenReady(...a);
      for (const t of s.pricingOnlyTargets!) t.capturedAt += { [late!]: 30, [future!]: 61 }[t.poolId.slice(4)] ?? 0;
      return s;
    });
    vm(compPrices).mockRejectedValueOnce(new Error("cutover failed"));
    await expect(consume()).rejects.toThrow("cutover failed"); expect(catalog()).toEqual([now - 60, [drained]]);
    const publish = vm(compPrices).getMockImplementation()!;
    vm(compPrices).mockImplementationOnce(async (...args) => {
      expect(catalog()[0]).toBe(now - 60);
      vi.setSystemTime((now + 60) * 1e3);
      return publish(...args);
    });
    await consume(); expect(catalog()).toEqual([now + 30, [base, late]]);
  });

  it("propagates producer probe failures", async () => {
    h.sqlite.exec("DROP TABLE cron_leases"); await expect(consume({ stageReadyDeadlineMs: schedMs - 1 })).rejects.toThrow("no such table: cron_leases"); expect(fetchSrcs).not.toHaveBeenCalled(); expect(persistScores).not.toHaveBeenCalled();
  });

  it("cancels producer wait without publishing", async () => {
    usePoll(); recLease(); const ctrl = new AbortController(), fail = new Error("slot budget exhausted"); const rej = expect(consume(recoveryOptions(schedMs + 9e4, GK), cSlot, ctrl.signal)).rejects.toBe(fail); await vi.advanceTimersByTimeAsync(1e4); ctrl.abort(fail); await rej; expect(Date.now()).toBe(schedMs + 1e4); expect(vi.getTimerCount()).toBe(0);
    for (const fn of [fetchSrcs, persistScores, markConsumed]) expect(fn).not.toHaveBeenCalled();
  });

  it("consumes late stage at :46 after :16 wait", async () => {
    recLease(); const w = await consume(recoveryOptions(schedMs - 1, null)); expect(w.status).toBe("skipped_neutral"); expect(readMeta(w).reason).toBe("scoring-stage-producer-running"); expect(persistScores).not.toHaveBeenCalled(); expect(markConsumed).not.toHaveBeenCalled();
    vi.setSystemTime(schedMs + 12e4); await stageHr(); vm(fetchSrcs).mockClear(); vi.setSystemTime(Date.parse("2026-09-23T15:46:00Z")); const res = await consume({ stageRecovery: { graphApiKey: null } }, hSlot); expect(res.status).toBe("ok"); expect(fetchSrcs).not.toHaveBeenCalled(); expect(persistScores).toHaveBeenCalledOnce();
    expect(readMeta(res)).toMatchObject({ stageRecovery: { reason: "stage-unconsumed", sourceSlotStartedAt: sSlot, generationId: `dex-liquidity-scoring-stage:${sSlot}` } }); expect(stgState()).toEqual({ state: "consumed" });
  });

  it("skips consumed stages at :46", async () => {
    await stageHr(); h.sqlite.prepare("UPDATE dex_liquidity_scoring_stages SET state = 'consumed' WHERE source_slot_started_at = ?").run(sSlot); vm(loadGenId).mockResolvedValue("dex-liquidity-current"); vi.setSystemTime(Date.parse("2026-09-23T15:46:00Z"));
    const res = await consume({ stageRecovery: { graphApiKey: GK } }, hSlot); expect(res.status).toBe("skipped_neutral"); expect(readMeta(res)).toMatchObject({ cadenceReuse: true, persistence: { generationId: "dex-liquidity-current" } });
  });

  it.each([
    ["http-410", "yields-absent", true], ["disabled", "direct-only", true], ["http-402", "yields-absent", false],
  ] as const)(
    "bypasses the Curve hold and applies emergency floors for %s", async (sourceModeReason, sourceMode, passes) => {
      const previousAt = sSlot - 3600;
      const ids = [...new Set([...DRIFT_WATCHLIST, ...ACTIVE_STABLECOINS.map(({ id }) => id)])].slice(0, 10);
      h.sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
        (generation_id,started_at,published_at,state,expected_row_count,created_at,metadata_json)
        VALUES ('clean',?,?,'published',11,?,?)`).run(previousAt, previousAt, previousAt,
        js({ methodologyVersion: LIQUIDITY_METHODOLOGY_VERSION, curveIdentityStatus: "ok" }));
      h.sqlite.prepare(`INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata)
        VALUES ('sync-dex-liquidity', ?, 1000, 'ok', ?)`).run(previousAt, js({
          methodologyVersion: LIQUIDITY_METHODOLOGY_VERSION, persistence: { skipped: false, generationId: "clean" },
          sourceCoverage: { dlYieldsAvailable: true, dlProtocolsAvailable: true, currentGlobalTvl: 1e6 },
          poolIdentity: { deferred: 0 },
        }));
      for (const id of [...ids, "__global__"]) {
        const tvl = id === "__global__" ? 1e6 : 1e5;
        h.sqlite.prepare(`INSERT INTO dex_liquidity
          (stablecoin_id,symbol,total_tvl_usd,effective_tvl_usd,liquidity_score,coverage_class,updated_at,
           publication_generation_id,publication_state,methodology_version)
          VALUES (?,'USD',?,?,80,'primary',?,'clean','published',?)`).run(id, tvl, tvl, previousAt, LIQUIDITY_METHODOLOGY_VERSION);
        h.sqlite.prepare(`INSERT INTO dex_liquidity_run_rows
          (stablecoin_id,symbol,total_tvl_usd,effective_tvl_usd,liquidity_score,coverage_class,updated_at,generation_id,methodology_version)
          VALUES (?,'USD',?,?,80,'primary',?,'clean',?)`).run(id, tvl, tvl, previousAt, LIQUIDITY_METHODOLOGY_VERSION);
      }
      marks(nowS(), mkCoin(USDC, "USDC"), mkCoin(USDT, "USDT"));
      const shaping = await vi.importActual<typeof import("../../lib/dex-api-pool-shaping")>("../../lib/dex-api-pool-shaping");
      if (sourceMode === "direct-only") {
        // Only native pools are live. One Curve address credited to both coins counts once.
        const primary = await vi.importActual<typeof import("../dex-liquidity/fetch-primary")>("../dex-liquidity/fetch-primary");
        const lookups = buildSymbolLookups();
        const row = {
          address: "0x1111111111111111111111111111111111111111", amplificationCoefficient: "500",
          usdTotal: 100_000, registryId: "factory-stable-ng",
          coins: apiPool({ balances: null }).tokens.map((token) => ({
            ...token, decimals: "6", poolBalance: "50000000000", usdPrice: 1,
          })),
        };
        vm(buildCurve).mockResolvedValueOnce(await primary.buildCurveLookups(
          [{ success: true, generatedTimeMs: Date.now(), data: { poolData: [row] } }],
          lookups.symbolToIds, lookups.symbolToChainScopedIds, lookups.chainAddressToId,
        ));
        vi.spyOn(nativeVolume, "populateNativeVolume").mockResolvedValueOnce(undefined);
      } else {
        vm(convGt).mockImplementationOnce(shaping.convertToGtNewPools);
        vm(fetchFluid).mockResolvedValueOnce(apiRes([apiPool({ balances: [5e4, 5e4] })]));
      }
      const volumeAvailability = makeCompleteVolumeAvailability(10, 70);
      if (!passes) volumeAvailability["24h"] = { ...volumeAvailability["24h"], completeness: "partial", volumeCoverage: 0.49 };
      fx.reset({
        primary: fx.primary({ dlYieldsAvailable: false, dlYieldsFailureReason: sourceModeReason,
          curveIdentityAttachment: { status: "unavailable", curvePoolCount: 4, failedFetchCount: 1 } }),
        stagedPools: { ...fx.stagedPools(), mergedCount: 1, registryRowsRead: 1 },
        scores: fx.scored({
          scores: new Map(ids.map((id) => [id, makeFullScoreResult({ tvl: 1e5, effectiveTvl: 1e5 })])),
          globalAgg: { totalTvl: 1e6, volumeAvailability, chainTvl: {} },
          retainedPoolsByStablecoin: new Map([[USDC, [{ source: "cg_onchain", project: "fluid", tvlUsd: 5e4,
            extra: { measurement: { tvlMeasured: true, synthetic: false, decayed: false } } }]]]),
        }),
      });
      const score = vm(compScores).getMockImplementation()!;
      vm(compScores).mockImplementationOnce(async (...args) => {
        const result = await score(...args);
        const direct = args[1].get(USDC)?.pools.find((row) => row.source === "direct_api");
        expect(direct).toMatchObject({ liveDirectApi: true, extra: { measurement: { tvlMeasured: true } } });
        result.retainedPoolsByStablecoin.get(USDC)!.push(direct!);
        return result;
      });
      expect(readMeta(await stageHr())).toMatchObject({ sourceMode, sourceModeReason, reason: "dl-yields-unavailable" });
      const result = await consume();
      expect(result.status).toBe("degraded");
      const metadata = readMeta(result);
      if (!passes) {
        expect(metadata).toMatchObject({ sourceMode, reason: "dl-yields-unavailable", acceptedGeneration: null,
          sourceCoverage: { emergencyFloorFailures: ["activity-coverage"] }, persistence: { skipped: true } });
        expect(stgState()).toEqual({ state: "ready" });
        expect(h.sqlite.prepare("SELECT DISTINCT publication_generation_id, updated_at FROM dex_liquidity").all())
          .toEqual([{ publication_generation_id: "clean", updated_at: previousAt }]);
        for (const fn of [persistScores, pubTargets, compPrices, pubChall, writeHist, markConsumed]) expect(fn).not.toHaveBeenCalled();
        return;
      }
      if (sourceMode === "direct-only") {
        expect(metadata.directApiSourceSummary.acceptedByProtocolChain).toMatchObject({ "curve:ethereum": 1, "fluid:ethereum": 0 });
      }
      expect(metadata).toMatchObject({ sourceMode, reason: "yields-absent-emergency-publish", rowsWritten: 10,
        sourceCoverage: { emergencyFloorFailures: [], cleanReference: { generationId: "clean" } } });
      expect(MetaSchema.safeParse(metadata).success).toBe(true);
      expect(stgState()).toEqual({ state: "consumed" });
      for (const fn of [persistScores, pubTargets, compPrices, writeHist]) expect(fn).toHaveBeenCalledOnce();
    },
  );

  it("ignores unavailable Curve identity telemetry when there are no live Curve candidates", async () => {
    const previousAt = sSlot - 3600;
    h.sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
      (generation_id, started_at, published_at, state, expected_row_count, created_at, metadata_json)
      VALUES ('clean', ?, ?, 'published', 2, ?, ?)`).run(previousAt, previousAt, previousAt,
      js({ methodologyVersion: LIQUIDITY_METHODOLOGY_VERSION, curveIdentityStatus: "ok" }));
    fx.reset({ primary: fx.primary({ curveIdentityAttachment: {
      status: "unavailable", curvePoolCount: 0, failedFetchCount: 0, attachedPoolCount: 0, unmatchedPoolCount: 0,
    } }) });
    await stageHr();
    expect((await consume()).status).toBe("ok");
    expect(persistScores).toHaveBeenCalledOnce();
  });

  it("reports Curve R4 and F2 <2h hold", async () => {
    const now = Math.floor(schedMs / 1e3), src = "defillama-curve-identities";
    for (const [status, n, id, age, prev, hold] of [["ok", 4, "", 0, "", false], ["partial", 3, "", 0, "", false], ["unavailable", 0, "g1", 3600, "ok", true], ["unavailable", 0, "g2", 7200, "ok", false], ["unavailable", 0, "g3", 1800, "unavailable", false], ["unavailable", 0, "g4", 1800, "old", false]] as const) {
      h.sqlite.exec("DELETE FROM dex_liquidity_publication_generations;DELETE FROM dex_liquidity_scoring_stage_chunks;DELETE FROM dex_liquidity_scoring_stages;");
      if (id) { const t = now - age; h.sqlite.prepare("INSERT INTO dex_liquidity_publication_generations(generation_id,started_at,published_at,state,expected_row_count,created_at,metadata_json)VALUES(?,?,?,'published',2,?,?)").run(id, t, t, t, js({ methodologyVersion: prev === "old" ? "7.55" : LIQUIDITY_METHODOLOGY_VERSION, curveIdentityStatus: prev })); }
      vm(persistScores).mockClear(); const failedFetchCount = status === "partial" ? 0 : 1;
      const poolIdentity = { deferred: 200, deferredProjects: 66, transport: 0, refusal: failedFetchCount, malformed: 0, collision: 0, unsupportedChain: 1, ...(status === "ok" ? { rateLimitedStatus: 402 } : {}) }; fx.reset({ primary: fx.primary({ poolIdentity, curveIdentityAttachment: { failedFetchCount, status, curvePoolCount: 4, attachedPoolCount: n, unmatchedPoolCount: 4 - n, unsupportedChain: 1 } }) });
      await stageHr(); const r = await consume(), m = readMeta(r); expect(m.poolIdentity).toEqual(poolIdentity); const reasons = status === "ok" ? ["defillama-pool-identities-rate-limited"] : status === "partial" ? ["curve-identity-partial"] : [`source-partial:${src}`, "curve-identity-unavailable"];
      if (!hold) expect(vm(persistScores).mock.calls[0]![11]).toEqual(status === "unavailable" ? [src] : undefined);
      expect([r.status, vm(persistScores).mock.calls.length, qualReasons(m), hold ? m.reason : null]).toEqual([hold ? "skipped_neutral" : "ok", hold ? 0 : 1, reasons, hold ? "curve-identity-unavailable" : null]);
    }
  });
});

function makeOrcaPair() {
  const sol = "So11111111111111111111111111111111111111112", usdc = "EPjFWdd5AufqSSqeM2qA5N8Y7W5a4d8nQv1F6P5a6X1";
  return {
    primary: llamaPool({ pool: "4f44c5d5-b1c2-4b1c-a111-123456789abc", chain: "Solana", project: "orca-dex", symbol: "SOL-USDC", tvlUsd: 29e6, volumeUsd1d: 2.5e6, volumeUsd7d: 17e6, underlyingTokens: [sol, usdc] }),
    direct: apiPool({ source: "orca", chain: "solana", poolAddress: "9j7M8s9d5M5x6o8N9vQm3P4r5T6u7V8w9X1y2Z3a4Bc", poolType: "orca-whirlpool", tokens: [{ address: usdc, symbol: "USDC", decimals: 6 }, { address: sol, symbol: "SOL", decimals: 9 }], price: 150, tvlUsd: 29e6, volume24hUsd: 2.5e6, balances: [1e5, 2e5] }),
  };
}

describe("filterPrimaryPoolsPreferDirectApi", () => {
  const USDS_MINT = "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; const solMap = new Map([[`solana:${USDS_MINT}`, "usds-sky"], [`solana:${USDC_MINT}`, USDC]]);

  const dedup = (derived: number) => ({ skippedByExactIdentity: 0, skippedByUniqueDerivedIdentity: derived, skippedByOptionalWildcardIdentity: 0 });

  it("ignores absurd direct pools", () => {
    const r = filterPools([llamaPool({ pool: "0xpool", chain: "Fantom", project: "balancer-stable", symbol: "USDC-USDT", tvlUsd: 2.5e6, volumeUsd1d: 25e4, volumeUsd7d: 1.5e6, stablecoin: true, underlyingTokens: ["0xusdc", "0xusdt"], count: 2 })], [apiPool({ source: "balancer", chain: "Fantom", poolAddress: "0xpool", poolType: "balancer-stable", tokens: [{ address: "0xusdc", symbol: "USDC", decimals: 6 }, { address: "0xusdt", symbol: "USDT", decimals: 6 }], tvlUsd: 337e9, volume24hUsd: 1e5, balances: [1e6, 1e6] })]);
    expect(r).toMatchObject(dedup(0)); expect(r.filteredPools).toHaveLength(1);
  });

  it("deduplicates Orca without fee metadata", () => {
    const { primary, direct } = makeOrcaPair(); expect(filterPools([primary], [direct])).toMatchObject({ filteredPools: [], ...dedup(1) });
  });

  const raydiumPrimary = (tvlUsd: number, poolMeta?: string) => llamaPool({ pool: "5b6c56a9-3b81-48ee-bee7-3f0dcd862e4d", chain: "Solana", project: "raydium-amm", symbol: "USDS-USDC", tvlUsd, volumeUsd1d: 1_034_471, stablecoin: true, underlyingTokens: [USDS_MINT, USDC_MINT], ...(poolMeta ? { poolMeta } : {}) });
  const raydiumTokens = () => [{ address: USDS_MINT, symbol: "USDS", decimals: 6 }, { address: USDC_MINT, symbol: "USDC", decimals: 6 }];

  it("matches Raydium by stable pair hint", () => {
    const pools = [raydiumPrimary(9_101_152)], mkRay = (poolAddress: string, tvlUsd: number): DexApiPool => ({ source: "raydium", chain: "solana", poolAddress, poolType: "raydium-amm", tokens: raydiumTokens(), price: 1, tvlUsd, volume24hUsd: tvlUsd / 9, feeRate: 0.0025, balances: [tvlUsd / 2, tvlUsd / 2] }); const single = [mkRay("AS5MV3ib4bfudpsb65yfmyQwrB9nRbY4rEqMSpjwbAcT", 9_101_153)];
    expect(filterPools(pools, single, solMap)).toMatchObject({ filteredPools: [], skippedByUniqueDerivedIdentity: 1 }); expect(filterPools(pools, [...single, mkRay("7kJb5ZQF2jWc5m9R8t2xVb4nD6yPeHhTQ3sLuNvAaBbC", 56_127)], solMap).filteredPools).toHaveLength(1);
  });

  it("matches DL Concentrated to Raydium CLMM", () => {
    expect(filterPools([raydiumPrimary(3_234_788, "Concentrated - 0.01%")], [apiPool({ source: "raydium", chain: "solana", poolAddress: "AS5MV3ib4bfudpsb65yfmyQwrB9nRbY4rEqMSpjwbAcT", poolType: "raydium-clmm", tokens: raydiumTokens(), tvlUsd: 3_234_790, volume24hUsd: 1_034_500, balances: [1_617_000, 1_617_500] })], solMap)).toMatchObject({ filteredPools: [], skippedByUniqueDerivedIdentity: 1 });
  });

  it("blocks ambiguous Orca wildcards", () => {
    const { primary, direct } = makeOrcaPair(); const r = filterPools([primary], [direct, { ...direct, poolAddress: "8k6N7m5b4V3c2X1z9Y8w7u6T5r4e3W2q1P9o8i7u6Y5", tvlUsd: 5e5, volume24hUsd: 5e4, feeRate: 0.0005, balances: [1e4, 2e4] }]); expect(r.filteredPools).toHaveLength(1); expect(r.skippedByOptionalWildcardIdentity).toBe(0);
  });

  it("matches stable wildcard without hint", () => {
    const { primary, direct } = makeOrcaPair(); Object.assign(primary, { underlyingTokens: [USDS_MINT, direct.tokens[0].address], symbol: "USDS-USDC", stablecoin: true }); direct.tokens[1] = { address: USDS_MINT, symbol: "USDS", decimals: 6 }; direct.price = 1; const r = filterPools([primary, { ...primary, pool: "unrelated", underlyingTokens: ["another-token", "different-token"] }], [direct]);
    expect(r.filteredPools.map((p) => p.pool)).toEqual(["unrelated"]); expect(r).toMatchObject({ skippedByOptionalWildcardIdentity: 1, skippedByUniqueDerivedIdentity: 0, skippedByExactIdentity: 0 });
  });

  it("prefers healthy exact addresses", () => {
    const { primary, direct } = makeOrcaPair(); expect(filterPools([{ ...primary, pool: direct.poolAddress }], [direct])).toMatchObject({ filteredPools: [], skippedByExactIdentity: 1, skippedByUniqueDerivedIdentity: 0, skippedByOptionalWildcardIdentity: 0 });
    const wider = { ...primary, pool: direct.poolAddress, underlyingTokens: [...primary.underlyingTokens!, USDS_MINT] }; expect(filterPools([wider], [direct], solMap)).toMatchObject({ filteredPools: [wider], skippedByExactIdentity: 0 });
    // A direct value lowered at independent prices ends the DefiLlama row, even without volume and below the floor.
    const bounded = { ...direct, tvlUsd: 0, volume24hUsd: 0, valueBounded: true as const }; expect(filterPools([wider], [bounded], solMap)).toMatchObject({ filteredPools: [], skippedByExactIdentity: 1 });
  });

  it("keeps ambiguous primary identities", () => {
    const { primary, direct } = makeOrcaPair(), r = filterPools([primary, { ...primary, pool: "second-primary" }], [direct]); expect(r.filteredPools.map((p) => p.pool)).toEqual([primary.pool, "second-primary"]); expect(r).toMatchObject({ skippedByUniqueDerivedIdentity: 0, skippedByOptionalWildcardIdentity: 0 });

    // Same-pair volume-less Aero pools match only by `pool_old` address.
    const proj = "aero-slipstream", ut = apiPool({ balances: [] }).tokens.map((t) => t.address), m = new Map(ut.map((a) => [`base:${a}`, USDC])); const twins = [1, 5].map((bp) => apiPool({ source: proj, chain: "base", poolAddress: `0x${String(bp).repeat(40)}`, poolType: `${proj}-${bp}bp`, feeRate: bp / 1e4, volume24hUsd: null, balances: [5, 5] }));
    const rows = twins.map((_, i) => llamaPool({ pool: `u${i}`, chain: "Base", project: proj, symbol: "USDC-USDT", tvlUsd: 1e5, underlyingTokens: ut })); expect(filterPools(rows, twins, m).filteredPools).toHaveLength(2);
    attachDefiLlamaPoolIdentities(rows, proj, { data: [{ ...rows[0]!, pool_old: `${twins[0]!.poolAddress}-base` }] }); expect(filterPools(rows, twins, m)).toMatchObject({ filteredPools: [rows[1]], skippedByExactIdentity: 1 });
    attachDefiLlamaPoolIdentities(rows, proj, { data: rows.map((row, i) => ({ ...row, pool_old: `${twins[i]!.poolAddress}-base` })) }); expect(filterPools(rows, twins, m)).toMatchObject({ filteredPools: [], skippedByExactIdentity: 2 });
  });
});
