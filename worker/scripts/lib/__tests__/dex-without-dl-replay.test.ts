import { execFileSync } from "node:child_process";
import { mockFetch } from "@shared/test-utils/mock-fetch";
import * as directApi from "../../../src/cron/dex-liquidity/orchestrator-phases/direct-api";
import { isPoolBelowReserveFloor, recordBelowFloorReserve } from "../../../src/cron/dex-liquidity/constants";
import { createFullDirectReplayInjector, mergeReplayInventory, restoreReplayFluidStatuses } from "../../../src/handlers/dex-replay/dex-replay-native";
import { admitFluidSwapStatus, FLUID_SWAP_STATUS_MAX_AGE_SEC } from "@shared/lib/fluid-swap-status";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { MIN_DL_YIELDS_DISTINCT_POOLS } from "../../../src/lib/dl-yields-policy";
import { replayAdmission } from "../../../src/handlers/dex-replay/dex-replay-admission";
import { seedGeneration, fixtureTarget, failedQuote } from "../../../src/cron/measured-execution/__tests__/persistence.test-support";
import { buildAuthoritativeStagedPoolConfirmationIndex } from "../../../src/cron/dex-liquidity/orchestrator-phases/authoritative";
import { integrateDirectApiLiquidityPhase } from "../../../src/cron/dex-liquidity/orchestrator-phases/direct-api";
import { buildSymbolLookups, initSourcePoolGraph } from "../../../src/cron/dex-liquidity/pool-helpers";
import { processPoolMetrics } from "../../../src/cron/dex-liquidity/process-pools";
import { encodeDexLiquidityScoringStageChunks, loadDexLiquidityScoringStage } from "../../../src/cron/dex-liquidity/scoring-stage";
import type { DexLiquidityPoolState, DexLiquidityScoringSourceState } from "../../../src/cron/dex-liquidity/scoring-stage-contract";
import type { PoolEntry, SourcePoolGraph } from "../../../src/cron/dex-liquidity/types";
import { fetchDirectApiFixture } from "../../../src/cron/__tests__/dex-liquidity-direct-api.test-support";
import { makeDexApiFetchResult } from "../../../src/lib/dex-api-pool-shaping";
import { createKnownPoolIdentityIndex } from "../../../src/lib/dex-liquidity-pool-identity/pool-identity";
import {
  DEX_REPLAY_TABLE_NAMES,
  ReadOnlyReplayDatabaseError,
  createReadOnlySqliteD1,
  populateReplaySqlite,
  renderDexWithoutDlMarkdown,
  replayDexWithoutDlSnapshot,
  type DexReplaySnapshot,
} from "../dex-without-dl-replay";
import { loadSnapshotDir, loadSnapshotFromLocalSqlite, loadSnapshotFromRunner, replaySelectSql, saveSnapshotDir } from "../../../../scripts/maintenance/replay-dex-without-dl";

const fixtures = createLatestSchemaFixtureTracker();
const tempDirs: string[] = [];

const SLOT_SEC = 1_800_000_000;
const USDC_ID = "usdc-circle";
const USDT_ID = "usdt-tether";
const DAI_ID = "dai-makerdao";
const USDC_ETH = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT_ETH = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const DAI_ETH = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDC_SOL = WORKER_ACTIVE_STABLECOINS.find((c) => c.id === USDC_ID)!.contracts!.find((c) => c.chain === "solana")!.address;
const USDT_SOL = WORKER_ACTIVE_STABLECOINS.find((c) => c.id === USDT_ID)!.contracts!.find((c) => c.chain === "solana")!.address;

function makePool(overrides: Partial<PoolEntry> & Pick<PoolEntry, "poolId" | "tvlUsd" | "source">): PoolEntry {
  return {
    project: "uniswap-v3",
    chain: "ethereum",
    symbol: "USDC / USDT",
    volumeUsd1d: 500_000,
    volumeUsd7d: 3_500_000,
    volumeReading: {
      volume24hUsd: 500_000,
      volume7dUsd: 3_500_000,
      observedAtSec: SLOT_SEC - 300,
    },
    poolType: "uniswap-v3-5bp",
    extra: {
      qualityAdjustedTvl: Math.round(overrides.tvlUsd * 0.85),
      effectiveTvl: Math.round(overrides.tvlUsd * 0.85),
      organicFraction: 0.9,
      hasMeasuredOrganicFraction: true,
      pairQuality: 1,
      stressIndex: 10,
      maturityDays: 200,
      measurement: { tvlMeasured: true, volumeMeasured: true, balanceMeasured: true, maturityMeasured: true, priceMeasured: true, synthetic: false },
    },
    ...overrides,
  };
}

function buildFixtureSnapshot(
  unchanged = false,
  opaque = false,
  mutateMetrics?: (metrics: Map<string, SourcePoolGraph>) => void,
): DexReplaySnapshot {
  const usdcPoolAddr = "0x1111111111111111111111111111111111111111";
  const usdtDlOnlyAddr = "0x2222222222222222222222222222222222222222";
  const daiDlAddr = "0x3333333333333333333333333333333333333333";
  const daiDirectAddr = "0x4444444444444444444444444444444444444444";

  const metrics = new Map<string, SourcePoolGraph>([
    [
      USDC_ID,
      {
        stablecoinId: USDC_ID,
        symbol: "USDC",
        pools: [makePool({ poolId: `ethereum:${usdcPoolAddr}`, tvlUsd: 10_000_000, source: "dl" })],
      },
    ],
    [
      USDT_ID,
      {
        stablecoinId: USDT_ID,
        symbol: "USDT",
        pools: [makePool({ poolId: `ethereum:${usdtDlOnlyAddr}`, tvlUsd: 5_000_000, source: "dl" })],
      },
    ],
    [
      DAI_ID,
      {
        stablecoinId: DAI_ID,
        symbol: "DAI",
        pools: [
          makePool({ poolId: `ethereum:${daiDlAddr}`, tvlUsd: 8_000_000, source: "dl", symbol: "DAI / USDC" }),
          makePool({ poolId: `ethereum:${daiDirectAddr}`, tvlUsd: 2_000_000, source: "direct_api", symbol: "DAI / USDC" }),
        ],
      },
    ],
  ]);

  if (opaque) {
    const pool = metrics.get(USDC_ID)!.pools[0]!;
    pool.poolId = "ethereum:defillama:opaque";
    pool.candidateFingerprint = `fp:ethereum:uniswap-v3:${USDC_ETH}:${USDT_ETH}`;
    pool.symbol = "USDC-USDT";
    pool.feeTierPips = 500;
  }
  if (unchanged) {
    for (const graph of metrics.values()) for (const pool of graph.pools) pool.source = "direct_api";
  }
  mutateMetrics?.(metrics);

  const sourceState: DexLiquidityScoringSourceState = {
    validationReferences: { rates: {}, type: "fresh", updatedAt: SLOT_SEC },
    stablecoinPriceById: new Map([[USDC_ID, 1], [USDT_ID, 1], [DAI_ID, 1]]),
    primaryPriceById: new Map([[USDC_ID, 1], [USDT_ID, 1], [DAI_ID, 1]]),
    stablecoinMcapById: new Map([[USDC_ID, 1_000_000_000], [USDT_ID, 1_000_000_000], [DAI_ID, 1_000_000_000]]),
    protocolTvlCaps: new Map(),
    priceObservations: new Map(),
    dlYieldsAvailable: true,
    dlProtocolsAvailable: true,
    sourceMode: "full",
    primaryRawPoolCount: MIN_DL_YIELDS_DISTINCT_POOLS,
    failedSources: [],
    criticalSourceFailures: [],
    fallbackSignals: [],
    directApiSourceSummary: { circuitEvents: [], sourceWarnings: [], pagination: [] },
  };

  const poolState: DexLiquidityPoolState = {
    registryEvaluatedAtSec: SLOT_SEC,
    fallback: { weakCoverageCoinsBeforeFallback: 0 },
    metrics,
    poolRejections: [],
    pancakeMeasuredExecutionTargets: new Map(),
    slipstreamMeasuredExecutionTargets: new Map(),
    stagedMergedCount: 0,
    stagedSkippedCount: 0,
    stagedSkippedByExactIdentityCount: 0,
    stagedSkippedByUniqueDerivedIdentityCount: 0,
    stagedSkippedByOptionalWildcardIdentityCount: 0,
    stagedSkippedByAuthoritativeProtocolCount: 0,
    stagedSkipDimensions: [],
    directApiIntegration: {
      directApiDedupSkippedByAddress: 0,
      directApiDedupSkippedByDerivedIdentity: 0,
      directApiDedupSkippedByOptionalWildcardIdentity: 0,
      directApiSkippedUntracked: 0,
      directApiSkippedInvalidUnits: 0,
      directApiSkippedBelowTvlThreshold: 0,
      directApiSkippedAboveTvlSanityCap: 0,
      acceptedByProtocolChain: {},
      excludedByReason: {},
    },
  };

  const stageGenerationId = `dex-liquidity-scoring-stage:${SLOT_SEC}`;
  const chunks = [...encodeDexLiquidityScoringStageChunks(sourceState, poolState)];
  const totalRecords = chunks.reduce((sum, c) => sum + c.recordCount, 0);
  const totalBytes = chunks.reduce((sum, c) => sum + c.payloadBytes, 0);

  const tables = Object.fromEntries(
    DEX_REPLAY_TABLE_NAMES.map((name) => [name, [] as Record<string, unknown>[]]),
  ) as DexReplaySnapshot["tables"];

  tables.dex_liquidity_publication_generations = [
    {
      generation_id: `dex-liquidity-${SLOT_SEC}`,
      started_at: SLOT_SEC,
      state: "published",
      expected_row_count: WORKER_ACTIVE_STABLECOINS.length + 1,
      written_row_count: WORKER_ACTIVE_STABLECOINS.length + 1,
      created_at: SLOT_SEC,
      published_at: SLOT_SEC,
    },
  ];
  const scores = new Map([[USDC_ID, 56], [DAI_ID, 59], [USDT_ID, 56]]);
  tables.dex_liquidity = [...WORKER_ACTIVE_STABLECOINS, { id: "__global__", symbol: "__global__" }].map(({ id, symbol }) => {
    const pools = metrics.get(id)?.pools ?? [];
    const global = id === "__global__";
    return {
      stablecoin_id: id, symbol, updated_at: SLOT_SEC, publication_generation_id: `dex-liquidity-${SLOT_SEC}`,
      publication_state: "published", liquidity_score: scores.get(id) ?? null,
      total_tvl_usd: global ? 25e6 : pools.reduce((sum, pool) => sum + pool.tvlUsd, 0),
      total_volume_24h_usd: global ? 2e6 : pools.length * 500000, pool_count: global ? 4 : pools.length,
      chain_count: global || pools.length > 0 ? 1 : 0, coverage_class: pools.length > 0 ? "primary" : "unobserved",
    };
  });
  tables.dex_liquidity_scoring_stages = [
    {
      generation_id: stageGenerationId,
      schema_version: 1,
      state: "consumed",
      source_slot_started_at: SLOT_SEC,
      sync_started_at: SLOT_SEC,
      created_at: SLOT_SEC,
      ready_at: SLOT_SEC,
      consumed_at: SLOT_SEC + 360,
      expected_chunk_count: chunks.length,
      written_chunk_count: chunks.length,
      expected_record_count: totalRecords,
      payload_bytes: totalBytes,
      failure_reason: null,
    },
  ];
  tables.dex_liquidity_scoring_stage_chunks = chunks.map((chunk, chunkIndex) => ({
    generation_id: stageGenerationId,
    chunk_index: chunkIndex,
    payload_json: chunk.payload,
    payload_bytes: chunk.payloadBytes,
    record_count: chunk.recordCount,
    created_at: SLOT_SEC,
  }));
  // Non-DL cg_onchain row backs USDC's pool in dex_pool_registry; DL row for USDT must be ignored in candidate mode.
  tables.dex_pool_registry = [
    {
      pool_id: `ethereum:${usdcPoolAddr}`,
      stablecoin_id: USDC_ID,
      source: "cg_onchain",
      chain: "ethereum",
      protocol: "uniswap-v3",
      dex_id: "uniswap_v3",
      symbol: "USDC / USDT 0.05%",
      tvl_usd: 10_000_000,
      volume_24h: 500_000,
      quality_multiplier: 0.85,
      pool_type: "cg-cl-5bp",
      fee_tier: 5,
      balance_ratio: 0.95,
      is_stable: 1,
      base_token: USDC_ETH,
      quote_token: USDT_ETH,
      quote_symbol: "USDT",
      price_usd: 1,
      locked_liq_pct: null,
      raw_json: JSON.stringify({ identityReviewVersion: "cg-pool-v1" }),
      discovered_at: SLOT_SEC - 30 * 86_400,
      refreshed_at: SLOT_SEC - 600,
    },
    {
      pool_id: `ethereum:${usdtDlOnlyAddr}`,
      stablecoin_id: USDT_ID,
      source: "dl",
      chain: "ethereum",
      protocol: "uniswap-v3",
      dex_id: "uniswap-v3",
      symbol: "USDT / DAI",
      tvl_usd: 5_000_000,
      volume_24h: 500_000,
      quality_multiplier: 0.85,
      pool_type: "uniswap-v3-5bp",
      fee_tier: 5,
      balance_ratio: 1,
      is_stable: 1,
      base_token: USDT_ETH,
      quote_token: DAI_ETH,
      quote_symbol: "DAI",
      price_usd: 1,
      locked_liq_pct: null,
      raw_json: null,
      discovered_at: SLOT_SEC - 30 * 86_400,
      refreshed_at: SLOT_SEC - 600,
    },
  ];

  const tableRowCounts = Object.fromEntries(
    DEX_REPLAY_TABLE_NAMES.map((name) => [name, tables[name].length]),
  ) as DexReplaySnapshot["manifest"]["tableRowCounts"];

  return {
    manifest: {
      schemaVersion: 1,
      capturedAtSec: SLOT_SEC,
      sourceKind: "local",
      publishedGenerationId: `dex-liquidity-${SLOT_SEC}`,
      stageGenerationId,
      stageSourceSlotStartedAt: SLOT_SEC,
      tableRowCounts,
    },
    tables,
  };
}

describe("replay-dex-without-dl", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    fixtures.closeAll();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses published scores and TVL, and refuses missing, mixed or unpinned generations", async () => {
    const fixture = buildFixtureSnapshot();
    const row = fixture.tables.dex_liquidity.find((r) => r.stablecoin_id === USDC_ID)!;
    row.liquidity_score = 93;
    row.total_tvl_usd = 12_000_000;
    const report = await replayDexWithoutDlSnapshot(fixture);
    expect(report.allCoins.find((coin) => coin.stablecoinId === USDC_ID)).toMatchObject({ baselineScore: 93, baselineTvlUsd: 12e6 });
    row.publication_generation_id = "foreign";
    await expect(replayDexWithoutDlSnapshot(fixture)).rejects.toThrow(/Mismatched published/);
    const other = buildFixtureSnapshot();
    other.tables.dex_liquidity_scoring_stages[0]!.sync_started_at = SLOT_SEC + 1;
    await expect(replayDexWithoutDlSnapshot(other)).rejects.toThrow(/stage/);
    other.tables.dex_liquidity = [];
    await expect(replayDexWithoutDlSnapshot(other)).rejects.toThrow(/published/);
    other.tables.dex_liquidity_publication_generations = [];
    await expect(replayDexWithoutDlSnapshot(other)).rejects.toThrow(/published/);
  });

  it("restores only matching exact Fluid swap checks at the historical scoring clock", () => {
    const address = `0x${"1".repeat(40)}`;
    const poolId = `ethereum:${address}`;
    const status = { status: "active", reason: "fluid-swaps-active", checkedAtSec: SLOT_SEC - 60,
      poolAddress: address, maxAgeSec: FLUID_SWAP_STATUS_MAX_AGE_SEC } as const;
    const original = makePool({ project: "fluid", source: "dl", poolId, tvlUsd: 200_000,
      extra: { fluidSwapStatus: status } });
    const live = makePool({ project: "fluid", source: "direct_api", poolId, tvlUsd: 200_000,
      extra: { fluidSwapStatus: { ...status, checkedAtSec: SLOT_SEC + 600 } } });
    const other = { ...live, poolId: `arbitrum:${address}`, chain: "arbitrum", extra: { ...live.extra } };
    const graph = (pools: PoolEntry[]) => new Map([[USDC_ID, { stablecoinId: USDC_ID, symbol: "USDC", pools }]]);
    expect(admitFluidSwapStatus(live.extra?.fluidSwapStatus, SLOT_SEC).reason).toBe("fluid-swap-state-expired");
    expect(restoreReplayFluidStatuses(graph([original]), graph([live, other]))).toBe(1);
    expect(admitFluidSwapStatus(live.extra?.fluidSwapStatus, SLOT_SEC)).toEqual(status);
    expect(other.extra.fluidSwapStatus).toBeUndefined();
  });

  it("replaces an undecayed registry copy per coin and vetoes both copies on a current below-floor read", () => {
    const poolId = `ethereum:0x${"1".repeat(40)}`;
    const remembered = makePool({ source: "direct_api", poolId, tvlUsd: 200_000,
      extra: { measurement: { decayed: false } } });
    const live = { ...remembered, liveDirectApi: true as const };
    const replacement = { ...remembered, tvlUsd: 30_000 };
    const graph = (usdc: PoolEntry, usdt: PoolEntry) => new Map([
      [USDC_ID, { stablecoinId: USDC_ID, symbol: "USDC", pools: [usdc] }],
      [USDT_ID, { stablecoinId: USDT_ID, symbol: "USDT", pools: [usdt] }],
    ]);
    const metrics = graph(remembered, live);
    const incoming = graph(replacement, replacement);
    expect(mergeReplayInventory(metrics, incoming)).toBe(1);
    expect(metrics.get(USDC_ID)?.pools).toEqual([replacement]);
    expect(metrics.get(USDT_ID)?.pools).toEqual([live]);
    const smallFallback = { ...remembered, source: "cg_onchain" as const, tvlUsd: 6_150 };
    const smallMetrics = graph(smallFallback, live);
    expect(mergeReplayInventory(smallMetrics, new Map(), new Map([[poolId, 6_150]]))).toBe(0);
    expect(smallMetrics.get(USDC_ID)?.pools).toEqual([smallFallback]);
    expect(smallMetrics.get(USDT_ID)?.pools).toEqual([]);
    expect(mergeReplayInventory(smallMetrics, new Map(), new Map([[poolId, 600]]))).toBe(0);
    expect(smallMetrics.get(USDC_ID)?.pools).toEqual([]);
    const decayedClaim = { ...remembered, source: "cg_onchain" as const, tvlUsd: 6_000, extra: { measurement: { decayed: true } } };
    const decayedMetrics = graph(decayedClaim, { ...decayedClaim, tvlUsd: 3_000 });
    const preDecay = new Map([
      [`${USDC_ID}\u0000cg_onchain\u0000${poolId}`, 12_000],
      [`${USDT_ID}\u0000cg_onchain\u0000${poolId}`, 6_000],
    ]);
    expect(mergeReplayInventory(decayedMetrics, new Map(), new Map([[poolId, 2_000]]), preDecay)).toBe(0);
    expect(decayedMetrics.get(USDC_ID)?.pools).toEqual([]);
    expect(decayedMetrics.get(USDT_ID)?.pools).toEqual([{ ...decayedClaim, tvlUsd: 3_000 }]);
    const guardMap = new Map<string, number>();
    recordBelowFloorReserve(guardMap, poolId, 10_000);
    expect(guardMap.size).toBe(0);
    expect(isPoolBelowReserveFloor(200_000, 10_000)).toBe(false);
    expect(mergeReplayInventory(metrics, incoming, new Map([[poolId, 600]]))).toBe(0);
    expect([...metrics.values()].flatMap((row) => row.pools)).toEqual([]);
  });

  it.each([19, 20])("rejects an ambiguous legacy v%s $60k day on a $60M non-Yields pool", async (schemaVersion) => {
    const fixture = buildFixtureSnapshot(true);
    const discovery = {
      ...fixture.tables.dex_pool_registry[0], pool_id: "cardano:opaque-pool", chain: "cardano",
      protocol: "fixture", stablecoin_id: USDC_ID, refreshed_at: SLOT_SEC - 300,
      volume_24h: 60_000, tvl_usd: 60_000_000,
    };
    fixture.tables.dex_pool_registry = [];
    let bytes = 0;
    for (const chunk of fixture.tables.dex_liquidity_scoring_stage_chunks) {
      const payload = String(chunk.payload_json).split("\n").map((line) => {
        const record = JSON.parse(line);
        if (record.kind === "header") {
          record.schemaVersion = schemaVersion;
          delete record.pool.volumeProvenanceVersion;
        }
        if (record.kind === "pool" && record.stablecoinId === USDC_ID) {
          record.pool.poolId = discovery.pool_id;
          record.pool.chain = discovery.chain;
          record.pool.project = discovery.protocol;
          record.pool.source = "cg_onchain";
          record.pool.tvlUsd = 60_000_000;
          record.pool.volumeUsd1d = 60_000;
          record.pool.volumeReading.volume24hUsd = 60_000;
        }
        return JSON.stringify(record);
      }).join("\n");
      chunk.payload_json = payload;
      chunk.payload_bytes = Buffer.byteLength(payload);
      bytes += Buffer.byteLength(payload);
    }
    fixture.tables.dex_liquidity_scoring_stages[0]!.payload_bytes = bytes;
    const report = await replayDexWithoutDlSnapshot(fixture);
    expect(report.allCoins.find((row) => row.stablecoinId === USDC_ID)).toMatchObject({
      candidatePoolCount: 0, candidateTvlUsd: 0,
    });
    // No physical cross-coin match is possible. Only the identical provider
    // row and clock can attest this legacy discovery day.
    fixture.tables.dex_pool_registry = [{ ...discovery, refreshed_at: SLOT_SEC - 299 }];
    const differentClock = await replayDexWithoutDlSnapshot(fixture);
    expect(differentClock.allCoins.find((row) => row.stablecoinId === USDC_ID)?.candidatePoolCount).toBe(0);
    fixture.tables.dex_pool_registry = [discovery];
    const proven = await replayDexWithoutDlSnapshot(fixture);
    expect(proven.allCoins.find((row) => row.stablecoinId === USDC_ID)?.candidateTvlUsd).toBe(60_000_000);
  });

  it("keeps an unchanged graph unchanged and refuses unrelated registry rows", async () => {
    const fixture = buildFixtureSnapshot(true);
    fixture.tables.dex_pool_registry[0]!.pool_id = `ethereum:0x${"9".repeat(40)}`;
    const report = await replayDexWithoutDlSnapshot(fixture);
    expect(report.headline).toMatchObject({ stagedNonDlBackfilledPools: 0, globalTvlDeltaUsd: 0, globalPoolCountCandidate: 4 });
    expect(report.allCoins.filter((coin) => coin.candidateScore != null).map((c) => c.scoreDelta)).toEqual([0, 0, 0]);
    expect(report.allCoins.every((coin) => coin.tvlDeltaUsd === 0)).toBe(true);
    expect(report.flaggedCoins).toEqual([]);
  });

  it("admits only an unambiguous removed identity and rejects conflicting exact fee tiers", async () => {
    const fixture = buildFixtureSnapshot(false, true);
    const [registry] = fixture.tables.dex_pool_registry;
    expect((await replayDexWithoutDlSnapshot(fixture)).headline.stagedNonDlBackfilledPools).toBe(1);
    registry!.symbol = "USDC / USDT 0.01%";
    expect((await replayDexWithoutDlSnapshot(fixture)).headline.stagedNonDlBackfilledPools).toBe(0);
    registry!.symbol = "USDC / USDT 0.05%";
    fixture.tables.dex_pool_registry.push({ ...registry, pool_id: `ethereum:0x${"8".repeat(40)}` });
    expect((await replayDexWithoutDlSnapshot(fixture)).headline.stagedNonDlBackfilledPools).toBe(0);
  });

  it("extracts exact fee tier from producer-shaped DL poolMeta rather than pool.symbol", async () => {
    const lookups = buildSymbolLookups();
    const processed = processPoolMetrics({
      pools: [{
        pool: "dl-opaque-uni-v3-id",
        chain: "Ethereum",
        project: "uniswap-v3",
        symbol: "USDC-USDT",
        poolMeta: "0.05%",
        tvlUsd: 10_000_000,
        volumeUsd1d: 500_000,
        volumeUsd7d: 3_500_000,
        stablecoin: true,
        underlyingTokens: [USDC_ETH, USDT_ETH],
        apyBase: 5,
        apyReward: 0,
        apy: 5,
        sigma: 0.01,
        exposure: "multi",
        count: 200,
      }],
      dexProjects: new Set(["uniswap-v3"]),
      ...lookups,
      curvePoolMap: new Map(),
      uniV3PoolFees: new Map(),
      uniV3SymbolFees: new Map(),
      volumeObservedAtSec: SLOT_SEC - 300,
    });
    const producerPool = processed.metrics.get(USDC_ID)!.pools[0]!;
    expect(producerPool.symbol).toBe("USDC-USDT");
    expect(producerPool.feeTierPips).toBe(500);

    const fixture = buildFixtureSnapshot();
    const sqlite = populateReplaySqlite(fixture);
    try {
      const stage = await loadDexLiquidityScoringStage(createReadOnlySqliteD1(sqlite), { nowSec: SLOT_SEC });
      stage.poolState.metrics.set(USDC_ID, { stablecoinId: USDC_ID, symbol: "USDC", pools: [producerPool] });
      const chunks = [...encodeDexLiquidityScoringStageChunks(stage.sourceState, stage.poolState)];
      fixture.tables.dex_liquidity_scoring_stages[0] = {
        ...fixture.tables.dex_liquidity_scoring_stages[0],
        expected_chunk_count: chunks.length,
        written_chunk_count: chunks.length,
        expected_record_count: chunks.reduce((sum, c) => sum + c.recordCount, 0),
        payload_bytes: chunks.reduce((sum, c) => sum + c.payloadBytes, 0),
      };
      fixture.tables.dex_liquidity_scoring_stage_chunks = chunks.map((chunk, chunkIndex) => ({
        generation_id: fixture.manifest.stageGenerationId,
        chunk_index: chunkIndex,
        payload_json: chunk.payload,
        payload_bytes: chunk.payloadBytes,
        record_count: chunk.recordCount,
        created_at: SLOT_SEC,
      }));
    } finally { sqlite.close(); }

    const [registry] = fixture.tables.dex_pool_registry;
    expect((await replayDexWithoutDlSnapshot(fixture)).headline.stagedNonDlBackfilledPools).toBe(1);
    registry!.symbol = "USDC / USDT 0.01%";
    expect((await replayDexWithoutDlSnapshot(fixture)).headline.stagedNonDlBackfilledPools).toBe(0);
  });

  it("does not synthesize enforcedChainsByProtocol from post-DL metrics and backfills removed DL Orca beside direct Orca", async () => {
    const survivingOrcaId = "solana:11111111111111111111111111111112";
    const removedOrcaId = "solana:22222222222222222222222222222222";
    const fixture = buildFixtureSnapshot();
    const sqlite = populateReplaySqlite(fixture);
    try {
      const stage = await loadDexLiquidityScoringStage(createReadOnlySqliteD1(sqlite), { nowSec: SLOT_SEC });
      stage.sourceState.directApiSourceSummary.pagination.push({
        source: "orca-api", state: "complete", headRefreshed: true, pagesFetched: 1, cursor: null, cycleCompleted: true,
      });
      const survivingDirect = makePool({
        poolId: survivingOrcaId, project: "orca", chain: "solana", poolType: "orca-whirlpool",
        tvlUsd: 2_000_000, source: "direct_api",
      });
      const removedDl = makePool({
        poolId: removedOrcaId, project: "orca", chain: "solana", poolType: "orca-whirlpool",
        tvlUsd: 8_000_000, source: "dl",
      });
      stage.poolState.metrics.set(DAI_ID, {
        stablecoinId: DAI_ID, symbol: "DAI", pools: [removedDl, survivingDirect],
      });

      // Without raw authoritativeExactPoolKeys, replayAdmission must not synthesize enforcedChainsByProtocol.
      const withoutRaw = replayAdmission(stage, new Map([[DAI_ID, { stablecoinId: DAI_ID, symbol: "DAI", pools: [survivingDirect] }]]));
      expect(withoutRaw.rawCensusAuthority).toBe("unavailable");
      expect(withoutRaw.confirmation.enforcedChainsByProtocol.size).toBe(0);

      const chunks = [...encodeDexLiquidityScoringStageChunks(stage.sourceState, stage.poolState)];
      fixture.tables.dex_liquidity_scoring_stages[0] = {
        ...fixture.tables.dex_liquidity_scoring_stages[0],
        expected_chunk_count: chunks.length,
        written_chunk_count: chunks.length,
        expected_record_count: chunks.reduce((sum, c) => sum + c.recordCount, 0),
        payload_bytes: chunks.reduce((sum, c) => sum + c.payloadBytes, 0),
      };
      fixture.tables.dex_liquidity_scoring_stage_chunks = chunks.map((chunk, chunkIndex) => ({
        generation_id: fixture.manifest.stageGenerationId,
        chunk_index: chunkIndex,
        payload_json: chunk.payload,
        payload_bytes: chunk.payloadBytes,
        record_count: chunk.recordCount,
        created_at: SLOT_SEC,
      }));
    } finally { sqlite.close(); }

    // Non-cg_onchain registry row (gecko_terminal) ensures Orca's fresh-cg_onchain exemption cannot mask enforcement.
    fixture.tables.dex_pool_registry.push({
      pool_id: removedOrcaId,
      stablecoin_id: DAI_ID,
      source: "gecko_terminal",
      chain: "solana",
      protocol: "orca",
      dex_id: "orca",
      symbol: "DAI / USDC",
      tvl_usd: 8_000_000,
      volume_24h: 250_000,
      quality_multiplier: 0.85,
      pool_type: "gt-concentrated",
      fee_tier: 5,
      balance_ratio: 0.95,
      is_stable: 1,
      base_token: "So11111111111111111111111111111111111111112",
      quote_token: USDC_SOL,
      quote_symbol: "USDC",
      price_usd: 1,
      locked_liq_pct: null,
      raw_json: null,
      discovered_at: SLOT_SEC - 30 * 86_400,
      refreshed_at: SLOT_SEC - 600,
    });

    const reportWithoutRaw = await replayDexWithoutDlSnapshot(fixture);
    expect(reportWithoutRaw.rawCensusAuthority).toBe("unavailable");
    expect(renderDexWithoutDlMarkdown(reportWithoutRaw)).toContain("Raw census authority:** `unavailable`");
    expect(reportWithoutRaw.allCoins.find((c) => c.stablecoinId === DAI_ID)?.candidateTvlUsd).toBe(10_000_000);

    // When raw provider census keys ARE supplied, authoritative confirmation applies cleanly.
    const rawCensusOnlySurviving = buildAuthoritativeStagedPoolConfirmationIndex([{
      name: "Orca",
      circuitKey: "orca-api",
      normalizedProtocol: "orca",
      supportedChains: ["solana"],
      censusScope: "exhaustive",
      authoritativeExactPoolKeys: new Set([survivingOrcaId]),
      result: { pools: [], ok: true, degraded: false, errors: [] },
    }]);
    const reportWithRawVeto = await replayDexWithoutDlSnapshot(fixture, {
      authoritativeConfirmation: rawCensusOnlySurviving,
    });
    expect(reportWithRawVeto.rawCensusAuthority).toBe("applied");
    expect(reportWithRawVeto.allCoins.find((c) => c.stablecoinId === DAI_ID)?.candidateTvlUsd).toBe(2_000_000);
  });

  it("recovers removed exact addresses across differing protocol slugs while keeping unrelated addresses out", async () => {
    const fixture = buildFixtureSnapshot();
    const sharedAddr = "0x1111111111111111111111111111111111111111";
    const unrelatedAddr = "0x7777777777777777777777777777777777777777";
    // DL pool used project="uniswap-v3", while registry stores the same exact address under a different slug.
    fixture.tables.dex_pool_registry[0] = {
      ...fixture.tables.dex_pool_registry[0],
      pool_id: `ethereum:${sharedAddr}`,
      protocol: "uniswap",
      dex_id: "uniswap-v4",
    };
    fixture.tables.dex_pool_registry.push({
      ...fixture.tables.dex_pool_registry[0],
      pool_id: `ethereum:${unrelatedAddr}`,
      protocol: "uniswap",
      dex_id: "uniswap-v4",
    });
    const report = await replayDexWithoutDlSnapshot(fixture);
    expect(report.headline.stagedNonDlBackfilledPools).toBe(1);
    expect(report.allCoins.find((c) => c.stablecoinId === USDC_ID)?.candidateTvlUsd).toBe(10_000_000);
  });

  it("strips DL 24h volume from surviving direct replacements before scoring ($60M Orca without native day)", async () => {
    const orcaAddr = "11111111111111111111111111111112";
    const orcaKey = `solana:${orcaAddr}`;
    const usdcSol = USDC_SOL;
    const usdtSol = USDT_SOL;
    const knownPoolIndex = createKnownPoolIdentityIndex();
    knownPoolIndex.exactKeys.add(orcaKey);
    const liveGraph = initSourcePoolGraph(USDC_ID, "USDC");
    liveGraph.pools.push({
      poolId: orcaKey, project: "orca", chain: "solana", tvlUsd: 60_000_000,
      symbol: "USDC-USDT", volumeUsd1d: 60_000,
      volumeReading: { volume24hUsd: 60_000, volume7dUsd: null, observedAtSec: SLOT_SEC - 300 },
      poolType: "orca-whirlpool", source: "dl",
    });
    const directOrca = {
      source: "orca" as const,
      chain: "solana",
      poolAddress: orcaAddr,
      poolType: "orca-whirlpool",
      tokens: [
        { address: usdcSol, symbol: "USDC", decimals: 6, priceUsd: 1 },
        { address: usdtSol, symbol: "USDT", decimals: 6, priceUsd: 1 },
      ],
      price: 1,
      tvlUsd: 60_000_000,
      volume24hUsd: null,
      volume7dUsd: 420_000,
      feeRate: 0.0001,
      balances: [30_000_000, 30_000_000],
      balancesNormalized: true,
      reserveVerified: true as const,
    };
    const lookups = {
      chainAddressToId: new Map([[`solana:${usdcSol}`, USDC_ID], [`solana:${usdtSol}`, USDT_ID]]),
      symbolToChainScopedIds: new Map(),
      contractMetaByChainAddress: new Map(),
    };
    const phase = await fetchDirectApiFixture([{
      name: "Orca", circuitKey: "orca-api", normalizedProtocol: "orca", supportedChains: ["solana"],
      censusScope: "bounded-sample", result: makeDexApiFetchResult([directOrca], { ok: true, degraded: false, errors: [] }),
    }], lookups);
    const liveMetrics = new Map([[USDC_ID, liveGraph]]);
    await integrateDirectApiLiquidityPhase({
      directApiPools: phase.pools,
      knownPoolIndex,
      contractMetaByChainAddress: new Map(),
      metrics: liveMetrics,
      priceObservations: new Map(),
      chainAddressToId: lookups.chainAddressToId,
      symbolToChainScopedIds: new Map(),
      symbolToIds: new Map(),
      validationReferences: { rates: {}, type: "fresh", updatedAt: SLOT_SEC },
      stablecoinPriceById: new Map([[USDC_ID, 1], [USDT_ID, 1]]),
      preprocessedPoolCounts: phase.counts,
      volumeObservedAtSec: SLOT_SEC - 60,
    });
    const replaced = liveMetrics.get(USDC_ID)!.pools[0]!;
    expect(replaced).toMatchObject({
      source: "direct_api",
      tvlUsd: 60_000_000,
      reserveVerified: true,
      volumeUsd1d: 60_000,
      volumeReading: { volume24hSource: "dl", directReading: { volume24hUsd: null, volume7dUsd: 420_000 } },
    });

    const fixture = buildFixtureSnapshot();
    const sqlite = populateReplaySqlite(fixture);
    try {
      const stage = await loadDexLiquidityScoringStage(createReadOnlySqliteD1(sqlite), { nowSec: SLOT_SEC });
      stage.poolState.metrics.set(USDC_ID, { stablecoinId: USDC_ID, symbol: "USDC", pools: [replaced] });
      const chunks = [...encodeDexLiquidityScoringStageChunks(stage.sourceState, stage.poolState)];
      fixture.tables.dex_liquidity_scoring_stages[0] = {
        ...fixture.tables.dex_liquidity_scoring_stages[0],
        expected_chunk_count: chunks.length,
        written_chunk_count: chunks.length,
        expected_record_count: chunks.reduce((sum, c) => sum + c.recordCount, 0),
        payload_bytes: chunks.reduce((sum, c) => sum + c.payloadBytes, 0),
      };
      fixture.tables.dex_liquidity_scoring_stage_chunks = chunks.map((chunk, chunkIndex) => ({
        generation_id: fixture.manifest.stageGenerationId,
        chunk_index: chunkIndex,
        payload_json: chunk.payload,
        payload_bytes: chunk.payloadBytes,
        record_count: chunk.recordCount,
        created_at: SLOT_SEC,
      }));
    } finally { sqlite.close(); }
    fixture.tables.dex_pool_registry = [];

    // Without DL volume and with no non-DL registry volume row, the $60M Orca pool fails the $50M/$50K floor.
    const report = await replayDexWithoutDlSnapshot(fixture);
    expect(report.allCoins.find((c) => c.stablecoinId === USDC_ID)).toMatchObject({
      candidateTvlUsd: 0,
      candidatePoolCount: 0,
      nrTransition: "rated->NR",
    });

    // When a fresh non-DL registry row supplies volume for the exact pool, replay hands off that volume without duplicating.
    fixture.tables.dex_pool_registry.push({
      pool_id: orcaKey,
      stablecoin_id: USDC_ID,
      source: "cg_onchain",
      chain: "solana",
      protocol: "orca",
      dex_id: "orca",
      symbol: "USDC / USDT",
      tvl_usd: 60_000_000,
      volume_24h: 65_000,
      quality_multiplier: 0.85,
      pool_type: "cg-concentrated",
      fee_tier: 1,
      balance_ratio: 0.99,
      is_stable: 1,
      base_token: usdcSol,
      quote_token: usdtSol,
      quote_symbol: "USDT",
      price_usd: 1,
      locked_liq_pct: null,
      raw_json: JSON.stringify({ identityReviewVersion: "cg-pool-v1", reserveVerified: true, reserveVerifiedTvlUsd: 60_000_000 }),
      discovered_at: SLOT_SEC - 30 * 86_400,
      refreshed_at: SLOT_SEC - 600,
    });
    const sibling = structuredClone(fixture);
    sibling.tables.dex_pool_registry[0]!.stablecoin_id = USDT_ID;
    const handedOff = await replayDexWithoutDlSnapshot(sibling);
    expect(handedOff.headline.stagedNonDlBackfilledPools).toBe(0);
    expect(handedOff.modeNotes.join(" ")).toContain("Recovered 1 daily");
    expect(handedOff.allCoins.find((c) => c.stablecoinId === USDC_ID)).toMatchObject({
      candidateTvlUsd: 60_000_000, candidatePoolCount: 1, nrTransition: null,
    });
    expect(handedOff.allCoins.find((c) => c.stablecoinId === USDT_ID)?.candidatePoolCount).toBe(0);
    const recoveredReport = await replayDexWithoutDlSnapshot(fixture);
    expect(recoveredReport.headline.stagedNonDlBackfilledPools).toBe(0);
    expect(recoveredReport.allCoins.find((c) => c.stablecoinId === USDC_ID)).toMatchObject({
      candidateTvlUsd: 60_000_000,
      candidatePoolCount: 1,
      nrTransition: null,
    });
  });

  it("validates real superseded cohort envelopes and fails on a missing dependency", async () => {
    const fixture = buildFixtureSnapshot();
    const { sqlite } = fixtures.open();
    for (const offset of [60, 120]) seedGeneration(sqlite, {
      generationId: `quotes-${offset}`, targetGenerationId: `targets-${offset}`, publishedAt: SLOT_SEC - offset,
      state: "superseded", rows: [{ target: fixtureTarget("ethereum"), ...failedQuote("pool-revert") }],
    });
    fixture.tables.surface_publication_generations = sqlite.prepare("SELECT * FROM surface_publication_generations").all();
    fixture.tables.dex_measured_execution_target_cohorts = sqlite.prepare("SELECT * FROM dex_measured_execution_target_cohorts").all();
    fixture.tables.dex_measured_execution_quote_cohorts = sqlite.prepare("SELECT * FROM dex_measured_execution_quote_cohorts").all();
    await expect(replayDexWithoutDlSnapshot(fixture)).resolves.toMatchObject({ headline: { dlPoolsRemovedFromStage: 3 } });
    fixture.tables.dex_measured_execution_target_cohorts.pop();
    await expect(replayDexWithoutDlSnapshot(fixture)).rejects.toThrow(/Incomplete measured generation/);
  });

  it("holds history fixed across a 31-day clock advance", async () => {
    const fixture = buildFixtureSnapshot();
    fixture.tables.dex_liquidity_history = Array.from({ length: 20 }, (_, i) => ({
      stablecoin_id: USDC_ID, snapshot_date: Math.floor(SLOT_SEC / 86400) * 86400 - (i + 1) * 86400,
      total_tvl_usd: 1e7, total_volume_24h_usd: 5e5, coverage_class: "primary", coverage_confidence: 1,
      methodology_version: "7.0",
    }));
    vi.useFakeTimers({ toFake: ["Date"], now: SLOT_SEC * 1000 });
    const first = await replayDexWithoutDlSnapshot(fixture);
    vi.setSystemTime((SLOT_SEC + 31 * 86400) * 1000);
    expect(await replayDexWithoutDlSnapshot(fixture)).toEqual(first);
  });

  it("compares unrounded TVL and leaves zero-base percentages undefined", async () => {
    const fixture = buildFixtureSnapshot();
    const row = fixture.tables.dex_liquidity.find((r) => r.stablecoin_id === USDC_ID)!;
    row.total_tvl_usd = 10e6 / 0.90001;
    const result = await replayDexWithoutDlSnapshot(fixture);
    const coin = result.allCoins.find((c) => c.stablecoinId === USDC_ID)!;
    expect(coin.tvlDeltaPct).toBeCloseTo(-9.999, 4);
    expect(coin.flagReasons.some((reason) => reason.startsWith("tvl"))).toBe(false);
    row.total_tvl_usd = 0;
    fixture.tables.dex_liquidity.find((r) => r.stablecoin_id === "__global__")!.total_tvl_usd = 0;
    const zero = await replayDexWithoutDlSnapshot(fixture);
    expect(zero.headline.globalTvlDeltaPct).toBeNull();
    expect(zero.allCoins.find((c) => c.stablecoinId === USDC_ID)?.tvlDeltaPct).toBeNull();
    expect(renderDexWithoutDlMarkdown(zero)).toContain("(—)");
  });

  it("pins local capture to the consumed stage, enables SQLite query_only, and emits parseable CLI JSON", async () => {
    const fixture = buildFixtureSnapshot();
    const dir = mkdtempSync(path.join(tmpdir(), "pharos-replay-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "snapshot.sqlite");
    const newer = SLOT_SEC + 3600;
    fixture.tables.dex_liquidity_scoring_stages.push({ ...fixture.tables.dex_liquidity_scoring_stages[0],
      generation_id: `dex-liquidity-scoring-stage:${newer}`, state: "ready", sync_started_at: newer, source_slot_started_at: newer });
    const sqlite = populateReplaySqlite(fixture);
    try {
      expect(() => sqlite.exec("DELETE FROM dex_pool_registry")).toThrow(/readonly/);
      writeFileSync(dbPath, sqlite.serialize());
    } finally { sqlite.close(); }
    const captured = await loadSnapshotFromLocalSqlite(dbPath);
    expect(captured.manifest.stageGenerationId).toBe(fixture.manifest.stageGenerationId);
    expect(captured.tables.dex_liquidity_scoring_stages).toHaveLength(1);
    const json = execFileSync(process.execPath, ["--import", "tsx", "scripts/maintenance/replay-dex-without-dl.ts",
      "--local", dbPath, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(JSON.parse(json).headline.dlPoolsRemovedFromStage).toBe(3);
  });

  it("loads superseded quote dependencies outside the window with bounded keyset pages and rejects missing cohorts", async () => {
    const fixture = buildFixtureSnapshot();
    const target = { surface: "dex-measured-execution-targets", generation_id: "targets", started_at: SLOT_SEC - 30000,
      state: "superseded", published_at: SLOT_SEC - 20000, expected_rows: 5, published_rows: 5 };
    fixture.tables.surface_publication_generations = [target,
      { ...target, surface: "dex-measured-execution-quotes", generation_id: "quotes", published_at: SLOT_SEC - 60,
        dependency_snapshot_json: JSON.stringify({ targetGenerationId: "targets" }) },
      { ...target, generation_id: "future", published_at: SLOT_SEC + 1, state: "published" }];
    const parts = (generation_id: string) => Array.from({ length: 5 }, (_, part) => ({
      generation_id, stablecoin_id: USDC_ID, part, record_count: 1, created_at: SLOT_SEC - 20000, payload_json: "[{}]", payload_bytes: 4,
    }));
    fixture.tables.dex_measured_execution_target_cohorts = parts("targets");
    fixture.tables.dex_measured_execution_quote_cohorts = parts("quotes");
    const sqlite = populateReplaySqlite(fixture);
    try {
      let omitTargets = false;
      const pages: string[] = [];
      const runner = { selectAll: async (sql: string, params: readonly unknown[] = []) => {
        if (/scoring_stage_chunks|execution_(target|quote)_cohorts/.test(sql)) {
          expect(sql).not.toContain("OFFSET");
          expect(params.at(-1)).toBe(4);
          pages.push(sql);
          if (omitTargets && sql.includes("target_cohorts")) return [];
        }
        return sqlite.prepare(sql).all(...params as (number | string)[]);
      } };
      const loaded = await loadSnapshotFromRunner(runner, "remote");
      expect(loaded.tables.surface_publication_generations.map((r) => r.generation_id)).toEqual(["quotes", "targets"]);
      expect(loaded.tables.dex_measured_execution_target_cohorts).toHaveLength(5);
      expect(pages.length).toBeGreaterThanOrEqual(5);
      omitTargets = true;
      await expect(loadSnapshotFromRunner(runner, "remote")).rejects.toThrow(/Incomplete measured target/);
    } finally { sqlite.close(); }
  });

  it("enforces read-only D1 shim rejection on all write/mutation paths", async () => {
    const { sqlite } = fixtures.open();
    const roDb = createReadOnlySqliteD1(sqlite);

    expect(() => roDb.prepare("INSERT INTO cache (key, value, updated_at) VALUES ('k', 'v', 1)")).toThrow(
      ReadOnlyReplayDatabaseError,
    );
    expect(() => roDb.prepare("UPDATE cache SET value = 'x'")).toThrow(ReadOnlyReplayDatabaseError);
    expect(() => roDb.prepare("DELETE FROM cache")).toThrow(ReadOnlyReplayDatabaseError);
    expect(() => roDb.prepare("PRAGMA user_version = 1")).toThrow(ReadOnlyReplayDatabaseError);
    await expect(roDb.prepare("SELECT 1").run()).rejects.toThrow(ReadOnlyReplayDatabaseError);
    await expect(roDb.batch([])).rejects.toThrow(ReadOnlyReplayDatabaseError);
    await expect(roDb.exec("SELECT 1")).rejects.toThrow(ReadOnlyReplayDatabaseError);

    const ok = await roDb.prepare("SELECT 1 AS n").first<{ n: number }>();
    expect(ok).toEqual({ n: 1 });
  });

  it("replays stage-filter against an in-memory snapshot, backfills non-DL staged pools, and flags deltas in Markdown", async () => {
    const snapshot = buildFixtureSnapshot();
    const report = await replayDexWithoutDlSnapshot(snapshot, { mode: "stage-filter" });

    expect(report.mode).toBe("stage-filter");
    expect(report.headline.dlPoolsRemovedFromStage).toBe(3);
    expect(report.headline.stagedNonDlBackfilledPools).toBe(1);
    expect(report.headline.ratedToNrCount).toBe(1);

    const byId = new Map(report.allCoins.map((coin) => [coin.stablecoinId, coin]));
    // USDC was backfilled by its non-DL cg_onchain registry row -> retained TVL = $10M (0% TVL delta)
    expect(byId.get(USDC_ID)?.candidateTvlUsd).toBe(10_000_000);
    expect(byId.get(USDC_ID)?.nrTransition).toBeNull();
    // USDT had only a DL row -> transitioned rated->NR
    expect(byId.get(USDT_ID)?.nrTransition).toBe("rated->NR");
    expect(byId.get(USDT_ID)?.candidateTvlUsd).toBe(0);
    // DAI dropped from $10M to $2M (-80%) -> flagged
    expect(byId.get(DAI_ID)?.baselineTvlUsd).toBe(10_000_000);
    expect(byId.get(DAI_ID)?.candidateTvlUsd).toBe(2_000_000);
    expect(byId.get(DAI_ID)?.tvlDeltaPct).toBe(-80);

    const flaggedIds = report.flaggedCoins.map((c) => c.stablecoinId);
    expect(flaggedIds).toContain(USDT_ID);
    expect(flaggedIds).toContain(DAI_ID);

    const markdown = renderDexWithoutDlMarkdown(report);
    expect(markdown).toContain("## Headline Deltas");
    expect(markdown).toContain("## Flagged Active Coins");
    expect(markdown).toContain(`\`${USDT_ID}\``);
    expect(markdown).toContain("rated->NR");
    expect(markdown).toContain(`\`${DAI_ID}\``);
  });

  it("renders only one parameterized read for the Wrangler fallback", () => {
    expect(replaySelectSql("SELECT * FROM cache WHERE key = ? LIMIT ?", ["a'b", 1]))
      .toBe("SELECT * FROM cache WHERE key = 'a''b' LIMIT 1");
    expect(() => replaySelectSql("SELECT ?; DELETE FROM cache", [1])).toThrow(/SELECT/);
    expect(() => replaySelectSql("SELECT ?", [])).toThrow(/parameter/);
    expect(() => replaySelectSql("SELECT ?", [1, 2])).toThrow(/binding/);
  });

  it.each([
    { marks: "absent", prices: [], balances: [100_000, 100_000], cap: 0, veto: false },
    { marks: "partial", prices: [USDC_ID], balances: [300, 199_700], cap: 600, veto: false },
    { marks: "unneeded for measured zeros", prices: [], balances: [0, 0], cap: 0, veto: true },
    { marks: "complete", prices: [USDC_ID, USDT_ID], balances: [300, 300], cap: 600, veto: true },
  ])("checks 200k Fluid recovery in full-direct replay when marks are $marks", async ({ prices, balances, cap, veto }) => {
    const snapshot = buildFixtureSnapshot();
    const registry = snapshot.tables.dex_pool_registry[0]!;
    Object.assign(registry, { tvl_usd: 200_000, protocol: "fluid", dex_id: "fluid", pool_type: "fluid" });
    const filtered = await replayDexWithoutDlSnapshot(snapshot);
    expect(filtered.allCoins.find((row) => row.stablecoinId === USDC_ID)?.candidateTvlUsd).toBe(200_000);
    const buildAdapters = directApi.buildDexDirectApiFetchers;
    const address = String(registry.pool_id).slice("ethereum:".length);
    const pool = {
      source: "fluid" as const, chain: "ethereum", poolAddress: address, poolType: "fluid",
      tokens: [{ address: USDC_ETH, symbol: "USDC", decimals: 6 }, { address: USDT_ETH, symbol: "USDT", decimals: 6 }],
      balances, balancesNormalized: true, tvlUsd: 200_000, price: 1, feeRate: null, volume24hUsd: null,
    };
    vi.spyOn(directApi, "buildDexDirectApiFetchers").mockImplementation((params) => [{
      ...buildAdapters({ ...params, stablecoinPriceById: new Map(prices.map((id) => [id, 1])) })
        .find((adapter) => adapter.normalizedProtocol === "fluid")!,
      fn: async () => makeDexApiFetchResult([pool], { ok: true, degraded: false, errors: [] }),
    }]);
    mockFetch([
      { match: "getPools/all/", body: { data: { poolData: [] } } },
      { match: "coins.llama.fi/prices/current/", body: { coins: {} } },
    ], { requireMatch: true });
    const full = await replayDexWithoutDlSnapshot(snapshot, {
      mode: "full-direct", fullDirectInjector: createFullDirectReplayInjector(null),
    });
    expect(pool).toMatchObject({ tvlUsd: cap, valueBounded: true });
    expect(full.headline.stagedNonDlBackfilledPools).toBe(veto ? 0 : 1);
    expect(full.allCoins.find((row) => row.stablecoinId === USDC_ID)).toMatchObject({
      candidatePoolCount: veto ? 0 : 1, candidateTvlUsd: veto ? 0 : 200_000,
    });
  });

  it("replays the real native Curve injector against a pinned synthetic capture without duplicating an exact registry pool", async () => {
    const snapshot = buildFixtureSnapshot();
    const address = "0x1111111111111111111111111111111111111111";
    const curve = {
      address, amplificationCoefficient: "600", registryId: "factory-stable-ng", usdTotal: 5_000_000,
      coins: [
        { address: USDC_ETH, symbol: "USDC", decimals: "6", poolBalance: "2500000000000", usdPrice: 1 },
        { address: USDT_ETH, symbol: "USDT", decimals: "6", poolBalance: "2500000000000", usdPrice: 1 },
      ],
    };
    vi.spyOn(directApi, "buildDexDirectApiFetchers").mockReturnValue([]);
    const reads = mockFetch([
      { match: "getPools/all/ethereum", body: { success: true, generatedTimeMs: SLOT_SEC * 1000, data: { poolData: [curve, curve] } } },
      { match: "getPools/all/", body: { data: { poolData: [] } } },
      { match: "getVolumes/ethereum", body: { success: true, generatedTimeMs: (SLOT_SEC - 60) * 1000,
        data: { pools: [{ address, volumeUSD: 500_000 }] } } },
      { match: "prices.curve.finance/", body: { chain: "ethereum", address, data: [] } },
    ], { requireMatch: true });
    vi.spyOn(Date, "now").mockReturnValue(SLOT_SEC * 1000);
    const filtered = await replayDexWithoutDlSnapshot(snapshot);
    expect(reads).not.toHaveBeenCalled();
    const full = await replayDexWithoutDlSnapshot(snapshot, {
      mode: "full-direct", fullDirectInjector: createFullDirectReplayInjector(null),
    });
    expect(full.modeNotes.join(" ")).toContain("curve supplied 1 bounded pools, 1 daily readings");
    expect(full.headline.stagedNonDlBackfilledPools).toBe(0);
    expect(filtered.headline.stagedNonDlBackfilledPools).toBe(1);
    for (const id of [USDC_ID, USDT_ID]) {
      const coin = full.allCoins.find((row) => row.stablecoinId === id)!;
      expect(coin).toMatchObject({ candidateTvlUsd: 5_000_000, candidatePoolCount: 1, candidateCoverageClass: "primary" });
      expect(coin.candidateScore).toBeTypeOf("number");
    }
    expect(full.headline.globalTvlCandidateUsd).toBe(7_000_000);
    expect(full.headline.globalPoolCountCandidate).toBe(2);
    expect((await replayDexWithoutDlSnapshot(snapshot)).allCoins).toEqual(filtered.allCoins);
    // A missing live read would permit the old registry pool. A conclusive
    // current cap below the floor must remove that recovery route.
    for (const usdTotal of [600, 0]) {
      const dust = { ...curve, usdTotal, coins: curve.coins.map((coin) => ({
        ...coin, poolBalance: String(usdTotal / 2 * 1e6),
      })) };
      mockFetch([
        { match: "getPools/all/ethereum", body: { success: true, generatedTimeMs: SLOT_SEC * 1000, data: { poolData: [dust] } } },
        { match: "getPools/all/", body: { data: { poolData: [] } } },
      ], { requireMatch: true });
      const contradicted = await replayDexWithoutDlSnapshot(snapshot, {
        mode: "full-direct", fullDirectInjector: createFullDirectReplayInjector(null),
      });
      expect(contradicted.headline.stagedNonDlBackfilledPools).toBe(0);
      expect(contradicted.allCoins.find((row) => row.stablecoinId === USDC_ID)?.candidatePoolCount).toBe(0);
    }
    // Aged 180h $12k claim (decayed to $6k) is vetoed by $2k live Curve reserves,
    // while an aged 180h $6k claim (decayed to $3k) survives.
    const agedAt = SLOT_SEC - 180 * 3600;
    const agedSnapshot = buildFixtureSnapshot(true, false, (m) => {
      const agedVol = { volumeUsd1d: 500, volumeUsd7d: null, volumeReading: { volume24hUsd: 500, volume7dUsd: null, observedAtSec: agedAt } };
      m.get(USDC_ID)!.pools = [makePool({ poolId: `ethereum:${address}`, project: "curve", tvlUsd: 6_000, source: "cg_onchain", ...agedVol,
        extra: { measurement: { tvlMeasured: true, volumeMeasured: false, balanceMeasured: false, maturityMeasured: false, priceMeasured: false, synthetic: false, decayed: true } } })];
      m.get(USDT_ID)!.pools = [makePool({ poolId: `ethereum:${address}`, project: "curve", tvlUsd: 3_000, source: "cg_onchain", ...agedVol,
        extra: { measurement: { tvlMeasured: true, volumeMeasured: false, balanceMeasured: false, maturityMeasured: false, priceMeasured: false, synthetic: false, decayed: true } } })];
    });
    agedSnapshot.tables.dex_pool_registry = [
      { ...agedSnapshot.tables.dex_pool_registry[0], pool_id: `ethereum:${address}`, stablecoin_id: USDC_ID, source: "cg_onchain", protocol: "curve", tvl_usd: 12_000, volume_24h: 500, refreshed_at: agedAt },
      { ...agedSnapshot.tables.dex_pool_registry[0], pool_id: `ethereum:${address}`, stablecoin_id: USDT_ID, source: "cg_onchain", protocol: "curve", tvl_usd: 6_000, volume_24h: 500, refreshed_at: agedAt },
    ];
    const live2k = { ...curve, usdTotal: 2_000, coins: curve.coins.map((c) => ({ ...c, poolBalance: "1000000000" })) };
    mockFetch([
      { match: "getPools/all/ethereum", body: { success: true, generatedTimeMs: SLOT_SEC * 1000, data: { poolData: [live2k] } } },
      { match: "getPools/all/", body: { data: { poolData: [] } } },
    ], { requireMatch: true });
    const agedReplay = await replayDexWithoutDlSnapshot(agedSnapshot, {
      mode: "full-direct", fullDirectInjector: createFullDirectReplayInjector(null),
    });
    expect(agedReplay.allCoins.find((r) => r.stablecoinId === USDC_ID)?.candidatePoolCount).toBe(0);
    expect(agedReplay.allCoins.find((r) => r.stablecoinId === USDT_ID)?.candidatePoolCount).toBe(1);
  });

  it("supports full-direct mode injector extension point and snapshot directory save/load round-trip", async () => {
    const snapshot = buildFixtureSnapshot();
    const dir = mkdtempSync(path.join(tmpdir(), "pharos-replay-snap-"));
    tempDirs.push(dir);
    saveSnapshotDir(dir, snapshot);
    const loaded = loadSnapshotDir(dir);
    expect(loaded.manifest.sourceKind).toBe("snapshot");

    const sqlite = populateReplaySqlite(loaded, { excludeDlRegistryRows: true });
    try {
      const regSources = sqlite.prepare("SELECT DISTINCT source FROM dex_pool_registry").all() as Array<{ source: string }>;
      expect(regSources.map((row) => row.source)).toEqual(["cg_onchain"]);
    } finally {
      sqlite.close();
    }

    const report = await replayDexWithoutDlSnapshot(loaded, {
      mode: "full-direct",
      fullDirectInjector: async ({ metrics }) => {
        const graph = metrics.get(USDT_ID)!;
        graph.pools.push(
          makePool({
            poolId: "ethereum:0x9999999999999999999999999999999999999999",
            tvlUsd: 5_000_000,
            source: "direct_api",
          }),
        );
        return { notes: ["Injected synthetic native Curve pool for USDT"] };
      },
    });

    expect(report.mode).toBe("full-direct");
    expect(report.modeNotes).toEqual(["Injected synthetic native Curve pool for USDT"]);
    expect(report.headline.ratedToNrCount).toBe(0);
    expect(report.flaggedCoins.map((c) => c.stablecoinId)).not.toContain(USDT_ID);
  });
});
