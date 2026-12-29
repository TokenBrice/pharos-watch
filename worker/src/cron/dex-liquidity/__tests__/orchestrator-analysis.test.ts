import { liquidityTvlBasisEpoch } from "@shared/lib/dex-liquidity-evidence";
import { describe, expect, it, vi } from "vitest";
import { LIQUIDITY_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/liquidity-score.generated";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { makeCompleteVolumeAvailability, onCurrentTvlBasis } from "../../__tests__/dex-liquidity-persistence.test-support";
import { matchFirst, matchRows, mockD1, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { analyzeDexLiquidityPostScoring } from "../orchestrator-analysis";
import { dexLiquidityDegradedReason } from "../orchestrator-metadata";
import { DRIFT_WATCHLIST, REVIEWED_CHAIN_TVL_DISPOSITIONS, type DexLiquidityDriftCandidate } from "../orchestrator-drift";
import { buildDexLiquidityPublicationGenerationId } from "../persistence";
import type { FullScoreResult, GlobalAgg, SourcePoolGraph } from "../types";
import { mergeStagedPools } from "../staging-merge";
import { createKnownPoolIdentityIndex } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { assessPoolRejectionCoverage, buildPoolRejectionMetadata, scopePoolRejections } from "../process-pools";
import { rebuildMetricsFromPools } from "../scoring-helpers";
import { makePool } from "./scoring-test-builders";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";

function rejectionAnalysisInput(db: D1Database, currentGenerationId: string, poolRejections: NonNullable<Parameters<typeof analyze>[0]>["poolRejections"]) {
  return { db, currentGenerationId, poolRejections, scoreResults: new Map([["usdt-tether", { ...BASE_SCORE_RESULT, tvl: 2_579_000 }]]) };
}

const BASE_SCORE_RESULT: FullScoreResult = {
  tvl: 100,
  effectiveTvl: 100,
  vol24h: 10,
  volumeAvailability: makeCompleteVolumeAvailability(10, 70),
  score: 80,
  hhi: 0.1,
  durability: 0.8,
  components: {
    tvlDepth: 20,
    volumeActivity: 20,
    poolQuality: 20,
    durability: 20,
    pairDiversity: 20,
  },
  weightedBalanceRatio: 0.98,
  organicFrac: 0.9,
  avgStress: 5,
  lockedLiqPct: 0.2,
  coverageClass: "primary",
  coverageConfidence: 0.9,
  sourceMix: {
    dl: {
      poolCount: 1,
      tvlUsd: 100,
    },
  },
  balanceMeasuredTvlUsd: 100,
  organicMeasuredTvlUsd: 90,
};

const BASE_GLOBAL_AGG: GlobalAgg = {
  totalTvl: 100,
  totalVol24h: 10,
  totalVol7d: 70,
  volumeAvailability: makeCompleteVolumeAvailability(10, 70),
  poolCount: 1,
  chainCount: 1,
  protocolTvl: { curve: 100 },
  chainTvl: { ethereum: 100 },
};

function mockAnalysisDb(overrides: MockTableConfig[] = []) {
  return mockD1([
    ...overrides,
    { match: "SELECT COUNT(*) as cnt FROM dex_liquidity", rows: [{ cnt: 0 }], allowUnused: true },
    ...[
      "SELECT total_tvl_usd, updated_at",
      "GROUP BY coverage_class",
      "ORDER BY total_tvl_usd DESC",
      "FROM cron_runs",
      "SELECT stablecoin_id, pool_count",
      "FROM dex_liquidity_run_rows r",
    ].map((match) => ({ match, rows: [], allowUnused: true })),
  ], { assertMatchesUsed: true });
}

function mockStrictAnalysisDb(
  count: MockTableConfig["first"],
  global: MockTableConfig["first"],
  topTen: MockTableConfig["rows"],
  cronHistory: MockTableConfig["rows"],
) {
  return mockD1([
    { match: "COUNT(*) as cnt FROM dex_liquidity", rows: [], first: count },
    matchFirst("SELECT total_tvl_usd, updated_at", global),
    { match: "GROUP BY coverage_class", rows: [] },
    { match: "ORDER BY total_tvl_usd DESC", rows: topTen },
    { match: "FROM cron_runs", rows: cronHistory },
    { match: "WHERE stablecoin_id IN", rows: [] },
    { match: "FROM dex_liquidity_run_rows r", rows: [] },
  ], { assertMatchesUsed: true });
}

function makeAnalysisInput({ db, ...overrides }: Partial<Parameters<typeof analyzeDexLiquidityPostScoring>[0]> = {}) {
  return {
    db: onCurrentTvlBasis(db ?? mockAnalysisDb()),
    scoreResults: new Map([["usdt-tether", BASE_SCORE_RESULT]]),
    globalAgg: BASE_GLOBAL_AGG,
    retainedPoolsByStablecoin: new Map(),
    priceObservations: new Map(),
    diagnostics: {
      protocolTvlQuarantine: { reason: "fallback-protocol-tvl-exceeds-headroom" as const, poolCount: 0, protocolCount: 0, tvlUsd: 0 },
      globalProtocolOverCapUsd: 0,
    },
    stagedMergedCount: 0,
    stagedSkippedCount: 0,
    weakCoverageCoinsBeforeFallback: 0,
    dlProtocolsAvailable: true,
    criticalSourceFailures: [],
    ...overrides,
  };
}

function makeCronMetadata(params: {
  dlProtocolsAvailable: boolean;
  currentGlobalTvl: number;
  failedSources?: string[];
  stagedPoolsMerged?: number;
  stagedPoolsSkipped?: number;
  priceObservationCoins?: number;
  measuredBalanceCoveragePct?: number;
  weakCoverageCoins?: number;
  persistenceSkipped?: boolean;
  currentCoverage?: number;
  qualityDriftCandidates?: Array<{
    flag: string;
    consecutiveRuns: number;
    baselineValue: number;
    observedValue: number;
  }>;
}) {
  return JSON.stringify({
    stagedPoolsMerged: params.stagedPoolsMerged,
    stagedPoolsSkipped: params.stagedPoolsSkipped,
    failedSources: params.failedSources ?? [],
    sourceCoverage: {
      dlYieldsAvailable: true,
      dlProtocolsAvailable: params.dlProtocolsAvailable,
      currentGlobalTvl: params.currentGlobalTvl,
      sourceDegradedFamilies: params.failedSources ?? [],
      currentCoverage: params.currentCoverage ?? 159,
      retainedPoolCountBySourceFamily: {},
      previousCoverage: 158,
      minExpectedCoverage: 94,
      nearCoverageGuard: false,
      nearValueGuard: false,
      nearMajorCoverageGuard: false,
      priceObservationCoins: params.priceObservationCoins,
      measuredBalanceCoveragePct: params.measuredBalanceCoveragePct,
      weakCoverageCoins: params.weakCoverageCoins,
      qualityDriftCandidates: params.qualityDriftCandidates,
    },
    persistence: params.persistenceSkipped == null ? undefined : { skipped: params.persistenceSkipped },
  });
}

function cliffAnalysisDb(previousTvl: number, candidates: DexLiquidityDriftCandidate[] = []) {
  return mockAnalysisDb([
    { match: "COUNT(*) as cnt FROM dex_liquidity", rows: [], first: { cnt: 1 } },
    { match: "SELECT total_tvl_usd, updated_at", rows: [], first: { total_tvl_usd: 6_000_000_000, updated_at: 1_784_000_000 } },
    { match: "ORDER BY total_tvl_usd DESC", rows: [{ stablecoin_id: "usds-sky", total_tvl_usd: previousTvl }] },
    matchRows("FROM cron_runs", [{ started_at: 1_784_000_000, status: "ok", metadata: makeCronMetadata({
      dlProtocolsAvailable: true, currentGlobalTvl: 6_000_000_000, currentCoverage: 1,
      stagedPoolsMerged: 0, stagedPoolsSkipped: 0, priceObservationCoins: 0,
      measuredBalanceCoveragePct: 0, weakCoverageCoins: 0, qualityDriftCandidates: candidates,
    }) }]),
  ]);
}

const analyze = (overrides: Parameters<typeof makeAnalysisInput>[0]) => analyzeDexLiquidityPostScoring(makeAnalysisInput(overrides));

describe("native publication", () => {
  const ids = [...DRIFT_WATCHLIST, "a", "b", "c", "d", "e"];
  const now = Math.floor(Date.now() / 1000);
  const measured = { tvlMeasured: true, synthetic: false, decayed: false };
  function input(prior?: Awaited<ReturnType<typeof analyze>>["sourceCoverage"], missingBaseline = false,
    options: { failClasses?: boolean; missingCohorts?: boolean; operationalFailure?: boolean; failRead?: "watchlist" | "coin" } = {}) {
    const generation = prior ? "emergency" : "clean";
    const top = (options.missingCohorts ? [] : ids).map((stablecoin_id) => ({
      stablecoin_id, total_tvl_usd: prior ? 85 : 100, effective_tvl_usd: 80,
    }));
    const db = missingBaseline ? mockAnalysisDb() : mockAnalysisDb([
      ...(options.failClasses ? [{ match: "GROUP BY coverage_class", rows: [], throwError: new Error("optional") }] : []),
      { match: "COUNT(*) as cnt FROM dex_liquidity", rows: [], first: { cnt: 10 } },
      { match: "SELECT total_tvl_usd, updated_at", rows: [], first: {
        total_tvl_usd: prior ? 850 : 1000, updated_at: now - 3600, publication_generation_id: generation,
      } },
      { match: "ORDER BY total_tvl_usd DESC", rows: top },
      { match: "SELECT stablecoin_id, pool_count", rows: top.slice(0, 5),
        throwError: options.failRead === "watchlist" ? new Error("watchlist") : undefined },
      { match: "FROM dex_liquidity_run_rows r", throwError: options.failRead === "coin" ? new Error("coin") : undefined, rows: top.map((row, i) => ({
        ...row, generation_id: generation, liquidity_score: prior && i === 9 ? null : 70, coverage_class: "primary",
      })) },
      { match: "SELECT started_at, status, metadata", rows: [{ started_at: now - 3600, status: prior ? "degraded" : "ok",
        metadata: JSON.stringify({ sourceMode: prior && !options.operationalFailure ? "yields-absent" : "native",
          degradedReason: options.operationalFailure ? "retention-prune-failed" : undefined,
          sourceCoverage: prior ?? { dlProtocolsAvailable: true, currentGlobalTvl: 1000 },
          persistence: { skipped: false, generationId: generation } }) }] },
    ]);
    const volumeAvailability = makeCompleteVolumeAvailability(10, 70);
    volumeAvailability["24h"] = { ...volumeAvailability["24h"], completeness: "partial", volumeCoverage: 0.5 };
    return {
      db, sourceSlotStartedAt: now - 300, registryRowsRead: 1, stagedMergedCount: 1,
      directPoolsAccepted: 1, globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 850, volumeAvailability },
      retainedPoolsByStablecoin: new Map([[ids[0]!, [
        makePool({ source: "cg_onchain", extra: { measurement: measured } }),
        makePool({ source: "direct_api", liveDirectApi: true, extra: { measurement: { tvlMeasured: true, synthetic: false } } }),
      ]]]),
      scoreResults: new Map(ids.map((id, i) => [id, { ...BASE_SCORE_RESULT, tvl: i === 0 ? 60 : i === 1 ? 110 : 85,
        score: i === 9 ? null : 80 }])),
    };
  }

  it.each(["watchlist", "coin"] as const)("holds a ten-to-one rated collapse on a failed %s read", async (failRead) => {
    const candidate = input(undefined, false, { failRead });
    for (const [id, row] of candidate.scoreResults) row.score = id === ids[0] ? 80 : null;
    const result = await analyze(candidate);
    expect(result.requiredBaselineUnavailable).toBe(true);
    expect(result.sourceCoverage).toMatchObject({
      ratedCoverage: 1, publicationFloorFailures: ["native-reference-unavailable"],
      baselineReadFailures: [failRead === "watchlist" ? "watchlist-read-failed" : "coin-tvl-read-failed"],
    });
  });

  it.each([false, true])("holds a non-bootstrap publication without a clean window (operational=%s)", async (operationalFailure) => {
    const prior = (await analyze(input())).sourceCoverage;
    delete prior.cleanReference;
    const candidate = input(prior, false, { operationalFailure });
    const result = await analyze({ ...candidate, scoreResults: new Map(),
      globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 1 } });
    expect(result.requiredBaselineUnavailable).toBe(true);
    expect(result.previousCoverage).not.toBe(0);
    if (operationalFailure) expect(result.previousGlobalTvl).toBe(850);
  });

  it.each([[10, 10], [9, 10], [0, 10], [10, 11]])("cannot replace a clean $100M top ten with a disjoint $100M cohort (%i of %i retained)", async (retained, coverage) => {
    const fixtures = createLatestSchemaFixtureTracker();
    const { sqlite, db } = fixtures.open();
    try {
      const original = ACTIVE_STABLECOINS.slice(0, 10);
      const replacement = ACTIVE_STABLECOINS.slice(10, 20);
      for (const [generationId, at] of [["clean", now - 7200], ["degraded", now - 3600]] as const) {
        sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
          (generation_id, started_at, state, expected_row_count, created_at) VALUES (?, ?, 'published', 11, ?)`)
          .run(generationId, at, at);
        const metadata = JSON.parse(makeCronMetadata({ dlProtocolsAvailable: true, currentGlobalTvl: 1e8, currentCoverage: coverage }));
        sqlite.prepare(`INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata)
          VALUES ('sync-dex-liquidity', ?, 100, 'ok', ?)`).run(at, JSON.stringify({
            ...metadata, quality: { degraded: generationId === "degraded" }, persistence: { skipped: false, generationId },
          }));
      }
      const insert = sqlite.prepare(`INSERT INTO dex_liquidity_run_rows
        (generation_id, stablecoin_id, symbol, total_tvl_usd, effective_tvl_usd, coverage_class, updated_at)
        VALUES ('clean', ?, 'USD', 10000000, 10000000, 'primary', ?)`);
      for (const { id } of original.slice(0, retained)) insert.run(id, now - 7200);
      const publish = sqlite.prepare(`INSERT INTO dex_liquidity
        (stablecoin_id, symbol, total_tvl_usd, effective_tvl_usd, coverage_class, updated_at, publication_state, publication_generation_id)
        VALUES (?, 'USD', ?, ?, 'primary', ?, 'published', 'degraded')`);
      publish.run("__global__", 1e8, 1e8, now - 3600);
      for (const { id } of original) publish.run(id, 1e7, 1e7, now - 3600);
      const result = await analyze({
        db, globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 1e8 },
        scoreResults: new Map(replacement.map(({ id }) => [id, { ...BASE_SCORE_RESULT, tvl: 1e7, effectiveTvl: 1e7 }])),
      });
      const recovered = retained === coverage;
      expect(result).toMatchObject({
        previousGlobalTvl: 1e8, previousCoverage: coverage, hardValueGuard: false, hardCoverageGuard: false,
        requiredBaselineUnavailable: !recovered, hardMajorCoverageGuard: recovered,
        previousTop10GuardTvl: recovered ? 1e8 : null, currentTop10GuardTvl: recovered ? 0 : null,
      });
    } finally {
      fixtures.closeAll();
    }
  });

  it("keeps optional class telemetry and later incomplete cohorts out of the clean reference decision", async () => {
    const first = await analyze(input(undefined, false, { failClasses: true }));
    expect(first.sourceCoverage.publicationFloorFailures).toEqual([]);
    const next = await analyze(input(first.sourceCoverage, false, { missingCohorts: true }));
    expect(next.sourceCoverage.publicationFloorFailures).toEqual([]);
    expect(next.sourceCoverage.cleanReference).toEqual(first.sourceCoverage.cleanReference);
  });

  it.each(["unreviewed", "constructor", "gecko_terminal"])("checks raw registry source %s through merge and native admission", async (source) => {
    const fixtures = createLatestSchemaFixtureTracker();
    const { sqlite, db } = fixtures.open();
    try {
      sqlite.prepare(`INSERT INTO dex_pool_registry
        (pool_id, stablecoin_id, source, chain, protocol, dex_id, symbol, tvl_usd, volume_24h,
         pool_type, price_usd, discovered_at, refreshed_at)
        VALUES ('ethereum:0x0000000000000000000000000000000000000abc', ?, ?, 'ethereum',
          'uniswap-v3', 'uniswap-v3', 'USDC/USDT', 100000, 50000, 'gt-concentrated', 1, ?, ?)`)
        .run(ids[0]!, source, now - 86400, now);
      const metrics = new Map<string, SourcePoolGraph>();
      const merged = await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), now, new Map());
      const candidate = input();
      const pools = candidate.retainedPoolsByStablecoin.get(ids[0]!)!;
      pools.splice(0, 1, ...(metrics.get(ids[0]!)?.pools ?? []));
      const result = await analyze({ ...candidate, registryRowsRead: merged.registryRowsRead, stagedMergedCount: merged.mergedCount });
      const reviewed = source === "gecko_terminal";
      expect(merged.registryRowsRead).toBe(1);
      expect(merged.mergedCount).toBe(reviewed ? 1 : 0);
      expect(merged.skipDimensions.map(({ reason }) => reason)).toEqual(reviewed ? [] : ["unknown_source"]);
      expect(result.sourceCoverage.publicationFloorFailures).toEqual(reviewed ? [] : ["registry-evidence-missing"]);
    } finally {
      fixtures.closeAll();
    }
  });

  it.each(["remembered", "unknown", "unmeasured", "ticker", "missing count", "no Protocols"])(
    "rejects insufficient independent evidence (%s)", async (kind) => {
      const candidate = input();
      const pools = candidate.retainedPoolsByStablecoin.get(ids[0]!)!;
      if (kind === "remembered") pools[1] = makePool({ source: "direct_api", extra: { measurement: measured } });
      if (kind === "unknown") Object.assign(pools[0]!, { source: "unreviewed" });
      if (kind === "unmeasured") pools[0] = makePool({ source: "cg_onchain" });
      if (kind === "ticker") pools[0]!.source = "cg_tickers";
      if (kind === "missing count") candidate.stagedMergedCount = NaN;
      const result = await analyze({ ...candidate, dlProtocolsAvailable: kind !== "no Protocols" });
      expect(result.sourceCoverage.publicationFloorFailures).toContain(kind === "remembered" ? "direct-evidence-missing"
        : kind === "no Protocols" ? "dl-protocols-unavailable" : "registry-evidence-missing");
    },
  );

  it.each(["prolonged outage", "clean cutover"])("reaches clean native run 13 after a %s", async (start) => {
    expect(liquidityTvlBasisEpoch("7.76")).toBe(liquidityTvlBasisEpoch("7.75") + 1);
    const legacyTop = ids.map((stablecoin_id) => ({ stablecoin_id, total_tvl_usd: 10e6, effective_tvl_usd: 9e6 }));
    const legacy = { generationId: "clean-legacy", coverage: 15, ratedCoverage: 15, globalTvl: 100e6,
      topTen: legacyTop, watchlistTvl: Object.fromEntries(DRIFT_WATCHLIST.map((id) => [id, 10e6])) };
    const outage = start === "prolonged outage";
    const history = Array.from({ length: 12 }, (_, index) => ({
      status: outage ? "degraded" : "ok", started_at: now - (index + 1) * 3600,
      metadata: JSON.stringify({
        methodologyVersion: "7.75", sourceMode: outage ? "yields-absent" : "full",
        persistence: { skipped: false, generationId: index === 0 && !outage ? "clean-legacy" : `prior-${index}` },
        sourceCoverage: { dlProtocolsAvailable: true, dlYieldsAvailable: !outage, currentCoverage: 15,
          currentGlobalTvl: 100e6, retainedPoolCountBySourceFamily: {}, cleanReference: outage ? legacy : undefined },
      }),
    }));
    for (let run = 1; run <= 13; run++) {
      const prev = JSON.parse(history[0]!.metadata);
      const generation = prev.persistence.generationId;
      const top = run === 1 ? legacyTop : legacyTop.map((row) => ({ ...row, total_tvl_usd: 7e6, effective_tvl_usd: 7e6 }));
      const candidate = input(undefined, true);
      candidate.globalAgg.totalTvl = 70e6;
      for (const row of candidate.scoreResults.values()) row.tvl = row.effectiveTvl = 7e6;
      const db = mockAnalysisDb([
        matchFirst("COUNT(*) as cnt FROM dex_liquidity", { cnt: prev.sourceCoverage.currentCoverage }),
        matchFirst("SELECT total_tvl_usd, updated_at", { total_tvl_usd: prev.sourceCoverage.currentGlobalTvl,
          methodology_version: prev.methodologyVersion, publication_generation_id: generation }),
        matchRows("ORDER BY total_tvl_usd DESC", top),
        matchRows("SELECT stablecoin_id, pool_count", top.slice(0, 5)),
        matchRows("FROM dex_liquidity_run_rows r", top.map((row, i) => ({ ...row, coverage_class: "primary",
          liquidity_score: i === 9 ? null : 80, generation_id: generation, methodology_version: prev.methodologyVersion }))),
        matchRows("SELECT started_at, status, metadata", history.slice(0, 12)),
      ]);
      const analysis = await analyzeDexLiquidityPostScoring({ ...makeAnalysisInput(candidate), db });
      if (run === 2 && outage) {
        const collapse = await analyzeDexLiquidityPostScoring({
          ...makeAnalysisInput(candidate), db, globalAgg: { ...candidate.globalAgg, totalTvl: 56e6 },
          scoreResults: new Map([...candidate.scoreResults].slice(0, 8)),
        });
        expect(collapse).toMatchObject({
          requiredBaselineUnavailable: false, hardCoverageGuard: true, hardValueGuard: true, hardMajorCoverageGuard: true,
        });
      }
      const retentionError = run === 1 && outage;
      const reason = dexLiquidityDegradedReason({
        criticalSourceFailures: [], analysis,
        persistence: { placeholderCount: 0, inactiveMetricRowsSkipped: 0, orphanRowsDeleted: 0, orphanCleanupFailed: false,
          retention: { error: retentionError ? "busy" : null, cutoff: 0, deletedRows: 0, deletedRunRows: 0,
            deletedGenerationRows: 0, oldestRemainingAt: null, durationMs: 0 } },
        historicalSnapshot: { snapshotRowsWritten: 10, skipped: false, writeFailed: false },
      });
      expect(reason, `run ${run}`).toBe(retentionError ? "retention-prune-failed" : null);
      const beforeClean = run === 1 || (outage && run === 2);
      expect(analysis).toMatchObject({
        requiredBaselineUnavailable: false, hardCoverageGuard: false, hardValueGuard: false, hardMajorCoverageGuard: false,
        previousCoverage: beforeClean ? 15 : 10, previousGlobalTvl: beforeClean ? 100e6 : 70e6,
        previousTop10GuardTvl: beforeClean ? 100e6 : 70e6,
        nearCoverageGuard: beforeClean, nearValueGuard: beforeClean, nearMajorCoverageGuard: beforeClean,
        sourceCoverage: { publicationFloorFailures: [], qualityDriftCandidates: [] },
      });
      if (beforeClean) {
        expect(analysis.sourceCoverage.cleanReference).toBeUndefined();
        expect(analysis.sourceCoverage.guardReference).toEqual({
          generationId: "clean-legacy", methodologyVersion: "7.75", coverage: 15, globalTvl: 100e6, topTen: legacyTop,
        });
      } else {
        expect(analysis.sourceCoverage.guardReference).toBeUndefined();
        expect(analysis.sourceCoverage.cleanReference?.generationId).toBe(generation);
      }
      history.unshift({ started_at: now + run * 3600, status: reason ? "degraded" : "ok",
        metadata: JSON.stringify({ methodologyVersion: "7.76", sourceMode: "native", degradedReason: reason ?? undefined,
          persistence: { generationId: `native-${run}`, skipped: false }, sourceCoverage: analysis.sourceCoverage }) });
    }
  });

  it("publishes a healthy first native generation without a clean reference", async () => {
    const first = await analyze(input(undefined, true));
    expect(first.requiredBaselineUnavailable).toBe(false);
    expect(first.sourceCoverage.cleanReference).toBeUndefined();
    expect(first.sourceCoverage.publicationFloorFailures).toEqual([]);
  });

  it("holds a first 7.76 native run missing a watchlist asset or tenth row, then recovers cleanly", async () => {
    const legacyTop = ids.map((stablecoin_id) => ({ stablecoin_id, total_tvl_usd: 10e6, effective_tvl_usd: 9e6 }));
    const legacyHistory = [{
      status: "ok", started_at: now - 3600,
      metadata: JSON.stringify({
        methodologyVersion: "7.75", sourceMode: "full",
        persistence: { skipped: false, generationId: "clean-legacy" },
        sourceCoverage: { dlProtocolsAvailable: true, dlYieldsAvailable: true, currentCoverage: 15,
          currentGlobalTvl: 100e6, retainedPoolCountBySourceFamily: {} },
      }),
    }];
    const legacyDb = () => mockAnalysisDb([
      matchFirst("COUNT(*) as cnt FROM dex_liquidity", { cnt: 15 }),
      matchFirst("SELECT total_tvl_usd, updated_at", { total_tvl_usd: 100e6,
        methodology_version: "7.75", publication_generation_id: "clean-legacy" }),
      matchRows("ORDER BY total_tvl_usd DESC", legacyTop),
      matchRows("SELECT stablecoin_id, pool_count", legacyTop.slice(0, 5)),
      matchRows("FROM dex_liquidity_run_rows r", legacyTop.map((row, i) => ({ ...row, coverage_class: "primary",
        liquidity_score: i === 9 ? null : 80, generation_id: "clean-legacy", methodology_version: "7.75" }))),
      matchRows("SELECT started_at, status, metadata", legacyHistory),
    ]);
    const missingUsde = input(undefined, true);
    missingUsde.globalAgg.totalTvl = 90e6;
    for (const [id, row] of missingUsde.scoreResults) {
      row.tvl = row.effectiveTvl = id === "usde-ethena" ? 0 : 10e6;
    }
    const heldWatchlist = await analyzeDexLiquidityPostScoring({ ...makeAnalysisInput(missingUsde), db: legacyDb() });
    expect(heldWatchlist.sourceCoverage.publicationFloorFailures).toContain("watchlist-tvl:usde-ethena");

    const nineRows = input(undefined, true);
    nineRows.globalAgg.totalTvl = 90e6;
    nineRows.scoreResults.delete("e");
    for (const row of nineRows.scoreResults.values()) row.tvl = row.effectiveTvl = 10e6;
    const heldNine = await analyzeDexLiquidityPostScoring({ ...makeAnalysisInput(nineRows), db: legacyDb() });
    expect(heldNine.sourceCoverage.publicationFloorFailures).toContain("top-ten-tvl");

    const recovered = input(undefined, true);
    recovered.globalAgg.totalTvl = 100e6;
    for (const row of recovered.scoreResults.values()) row.tvl = row.effectiveTvl = 10e6;
    const okFirst = await analyzeDexLiquidityPostScoring({ ...makeAnalysisInput(recovered), db: legacyDb() });
    expect(okFirst.sourceCoverage.publicationFloorFailures).toEqual([]);
  });

  it("accepts each exact floor and preserves the clean cohort beyond the history window", async () => {
    const first = await analyze(input());
    expect(first.sourceCoverage).toMatchObject({
      ratedCoverage: 9, publicationFloorFailures: [], cleanReference: { generationId: "clean", ratedCoverage: 10, globalTvl: 1000 },
    });
    const second = input(first.sourceCoverage);
    second.globalAgg.totalTvl = 849;
    second.scoreResults.get(ids[2]!)!.score = null;
    second.scoreResults.get(ids[0]!)!.tvl = 59;
    const analysis = await analyze(second);
    expect(analysis.sourceCoverage.cleanReference).toEqual(first.sourceCoverage.cleanReference);
    expect(analysis.previousGlobalTvl).toBe(1000);
    expect(analysis.previousTop10GuardTvl).toBe(1000);
    expect(analysis.sourceCoverage.publicationFloorFailures).toEqual([
      "rated-coverage", "global-tvl", "top-ten-tvl", "watchlist-tvl:usdc-circle",
    ]);
  });

  it.each([
    "registry-evidence-missing", "direct-evidence-missing", "stage-stale", "activity-coverage",
  ])("holds publication on %s", async (failure) => {
    const candidate = input();
    if (failure === "stage-stale") candidate.sourceSlotStartedAt = now - 3301;
    if (failure === "registry-evidence-missing") candidate.registryRowsRead = 0;
    if (failure === "direct-evidence-missing") candidate.directPoolsAccepted = 0;
    if (failure === "activity-coverage") candidate.globalAgg.volumeAvailability["24h"].volumeCoverage = 0.499;
    expect((await analyze(candidate)).sourceCoverage.publicationFloorFailures).toContain(failure);
  });
});

describe("analyzeDexLiquidityPostScoring", () => {
  it.each([
    [null, true], ["{", true], ["{}", true], ["failed", true], ["partial", true],
    [JSON.stringify({ dexscreener: { poolCount: 21, tvlUsd: -1 } }), true],
    [JSON.stringify({ cg_onchain: { poolCount: 21, tvlUsd: 500_000 } }), true],
    [JSON.stringify({ dexscreener: { poolCount: 21, tvlUsd: 1_000_000 } }), false],
  ])("confirms first loss despite unavailable source evidence %s", async (source_mix_json, unavailable) => {
    const flag = "source-family-drop:dexscreener";
    const metadata = JSON.parse(makeCronMetadata({
      dlProtocolsAvailable: true, currentGlobalTvl: 1_000_000, stagedPoolsMerged: 0, stagedPoolsSkipped: 0,
      priceObservationCoins: 0, measuredBalanceCoveragePct: 0, weakCoverageCoins: 0,
    }));
    metadata.sourceCoverage.retainedPoolCountBySourceFamily = { dexscreener: 21 };
    const rows = ACTIVE_STABLECOINS.map(({ id }) => ({
      stablecoin_id: id, total_tvl_usd: id === "usdt-tether" ? 1_000_000 : 0,
      source_mix_json: id === "usdt-tether" ? source_mix_json : null,
    }));
    for (const run of [1, 2]) {
      const analysis = await analyze({ db: mockAnalysisDb([
        { match: "FROM cron_runs", rows: [{ status: "ok", metadata: JSON.stringify(metadata) }] },
        { match: "FROM dex_liquidity_run_rows r", rows: source_mix_json === "partial" ? [] : rows,
          throwError: source_mix_json === "failed" ? new Error("read failed") : undefined },
      ]), scoreResults: new Map([["usdt-tether", { ...BASE_SCORE_RESULT, sourceMix: {
        cg_onchain: { poolCount: 21, tvlUsd: 1_000_000 },
      } }]]) });
      expect(analysis.sourceCoverage.cohortDriftFlags).toEqual(unavailable && run === 2 ? [flag] : []);
      const candidates = analysis.sourceCoverage.qualityDriftCandidates;
      metadata.sourceCoverage.qualityDriftCandidates = candidates;
      expect(candidates.map((candidate) => candidate.sourceFamilyTvlEvidence)).toEqual(unavailable ? [{
        explanation: "unavailable", baselineTvlUsd: null, currentTvlUsd: 0, unexplainedLossUsd: null,
      }] : []);
      metadata.sourceCoverage.retainedPoolCountBySourceFamily = {};
    }
  });

  it("keeps Curve metapool balance telemetry consistent with scoring coverage", async () => {
    const pools = [makePool({ source: "direct_api", project: "curve", tvlUsd: 2_000_000,
      extra: { isMetaPool: true, balanceRatio: 0.1, measurement: { balanceMeasured: true } },
    })];
    const rebuilt = rebuildMetricsFromPools(pools);
    const analysis = await analyze({
      scoreResults: new Map([["usdc-circle", {
        ...BASE_SCORE_RESULT, tvl: rebuilt.totalTvlUsd, effectiveTvl: rebuilt.effectiveTvl,
        balanceMeasuredTvlUsd: rebuilt.totalTvlForBalance,
      }]]),
      retainedPoolsByStablecoin: new Map([["usdc-circle", pools]]),
    });
    expect(pools[0]?.extra?.measurement?.balanceMeasured).toBe(true);
    expect(rebuilt.totalTvlForBalance).toBe(2_000_000);
    expect(analysis.sourceCoverage.measuredBalanceTvlBySourceFamily.direct_api).toBe(2_000_000);
    expect(analysis.sourceCoverage.measuredBalanceCoveragePct).toBe(1);
    expect(analysis.sourceCoverage.coinsWithoutMeasuredBalances).toBe(0);
  });

  it("does not treat the ticker-only policy cutover as a coverage outage, but still guards real losses", async () => {
    const fixtures = createLatestSchemaFixtureTracker();
    const { sqlite, db } = fixtures.open();
    try {
      const insert = sqlite.prepare(`INSERT INTO dex_liquidity
        (stablecoin_id, symbol, total_tvl_usd, liquidity_score, coverage_class, source_mix_json,
         updated_at, publication_state)
        VALUES (?, 'USD', 100, 80, 'fallback', ?, 1700000000, 'published')`);
      const tickerIds = ACTIVE_STABLECOINS.slice(0, 20).map((coin) => coin.id);
      const realIds = ACTIVE_STABLECOINS.slice(20, 30).map((coin) => coin.id);
      for (const id of tickerIds) insert.run(id, JSON.stringify({ cg_tickers: { poolCount: 1, tvlUsd: 100 } }));
      for (const id of realIds) insert.run(id, JSON.stringify({ dl: { poolCount: 1, tvlUsd: 100 } }));
      const oldMetadata = JSON.parse(makeCronMetadata({ dlProtocolsAvailable: true, currentGlobalTvl: 3000, currentCoverage: 30 }));
      oldMetadata.sourceCoverage.retainedPoolCountBySourceFamily = { cg_tickers: 20, dl: 10 };
      sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES ('sync-dex-liquidity', 1700000000, 100, 'ok', ?)")
        .run(JSON.stringify(oldMetadata));
      const cutover = await analyze({
        db, scoreResults: new Map(realIds.map((id) => [id, BASE_SCORE_RESULT])),
      });
      expect(cutover.previousCoverage).toBe(10);
      expect(cutover.currentCoverage).toBe(10);
      expect(cutover.nearCoverageGuard).toBe(false);
      expect(cutover.hardCoverageGuard).toBe(false);
      const outage = await analyze({
        db, scoreResults: new Map(realIds.slice(0, 5).map((id) => [id, BASE_SCORE_RESULT])),
      });
      expect(outage.hardCoverageGuard).toBe(true);
    } finally {
      fixtures.closeAll();
    }
  });

  function chainTvlRuns() {
    const fixtures = createLatestSchemaFixtureTracker(), { sqlite, db } = fixtures.open();
    let at = 1_700_000_000;
    const run = async (base: number, degraded = false) => {
      at += 3_600;
      const { sourceCoverage } = await analyze({ db, globalAgg: { ...BASE_GLOBAL_AGG, chainTvl: { base } },
        criticalSourceFailures: degraded ? ["defillama-protocols"] : [] });
      sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations (generation_id, started_at, state, expected_row_count, created_at) VALUES (?, ?, 'published', 1, ?)`).run(`g${at}`, at, at);
      sqlite.prepare(`INSERT OR REPLACE INTO dex_liquidity (stablecoin_id, symbol, total_tvl_usd, chain_tvl_json, methodology_version, updated_at, publication_state, publication_generation_id)
        VALUES ('__global__', 'ALL', ?, ?, ?, ?, 'published', ?)`).run(base, JSON.stringify({ base }), LIQUIDITY_METHODOLOGY_VERSION, at, `g${at}`);
      const metadata = JSON.stringify({ methodologyVersion: LIQUIDITY_METHODOLOGY_VERSION, stagedPoolsMerged: 0, stagedPoolsSkipped: 0,
        sourceMode: "native", sourceCoverage, persistence: { skipped: false, generationId: `g${at}` } });
      sqlite.prepare("INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata) VALUES ('sync-dex-liquidity', ?, 100, ?, ?)")
        .run(at, degraded ? "degraded" : "ok", metadata);
      return { held: sourceCoverage.chainTvlBaselineHeldReason, recoveryHeld: sourceCoverage.chainTvlRecoveryHeldFlags, flags: sourceCoverage.cohortDriftFlags,
        candidates: sourceCoverage.qualityDriftCandidates.map(({ baselineValue, observedValue, consecutiveRuns }) => [baselineValue, observedValue, consecutiveRuns]) };
    };
    return { run, sqlite, close: () => fixtures.closeAll() };
  }

  it("alerts on a loss after a degraded run and keeps it open through inflated runs", async () => {
    const { run, close } = chainTvlRuns(), flags = ["chain-tvl-drop:base"];
    try {
      await run(2e7);
      expect(await run(3e7, true)).toEqual({ held: null, recoveryHeld: [], flags: [], candidates: [] });
      expect(await run(1e7)).toEqual({ held: "previous-run-degraded", recoveryHeld: [], flags: [], candidates: [[2e7, 1e7, 1]] });
      // An inflated value neither clears the pending drop nor confirms it.
      expect(await run(2.5e7, true)).toEqual({ held: null, recoveryHeld: flags, flags: [], candidates: [[2e7, 1e7, 1]] });
      expect(await run(1e7)).toMatchObject({ recoveryHeld: [], flags, candidates: [[2e7, 1e7, 2]] });
      expect(await run(1e7)).toMatchObject({ held: null, flags, candidates: [[2e7, 1e7, 3]] });
      expect(await run(2.5e7, true)).toMatchObject({ recoveryHeld: flags, flags, candidates: [[2e7, 1e7, 3]] });
      expect(await run(2e7)).toEqual({ held: "previous-run-degraded", recoveryHeld: [], flags: [], candidates: [] });
    } finally {
      close();
    }
  });

  it("does not retire a held chain drop on its replayed value", async () => {
    const { flag, baselineValue, observedValue, reviewedAt } = REVIEWED_CHAIN_TVL_DISPOSITIONS.find((entry) => entry.flag === "chain-tvl-drop:cronos")!;
    const prior = { flag, baselineValue, observedValue, consecutiveRuns: 3 };
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(reviewedAt) + 3_600_000);
    const run = async (cronos: number, incomplete: boolean) => {
      const { sourceCoverage } = await analyze({ db: cliffAnalysisDb(1, [prior]), globalAgg: { ...BASE_GLOBAL_AGG, chainTvl: { cronos } }, criticalSourceFailures: incomplete ? ["defillama-protocols"] : [] });
      return { held: sourceCoverage.chainTvlRecoveryHeldFlags, flags: sourceCoverage.cohortDriftFlags, candidates: sourceCoverage.qualityDriftCandidates,
        accepted: sourceCoverage.qualityDriftAccepted?.map((entry) => entry.flag), rebaselined: sourceCoverage.qualityDriftRebaselined.map((entry) => entry.acceptedValue) };
    };
    try {
      // Only the replayed $1.09M is inside the reviewed 2% window; the live $2.19M is not.
      expect(await run(2_190_000, true)).toEqual({ held: [flag], flags: [flag], candidates: [prior], accepted: [], rebaselined: [] });
      expect(await run(observedValue, false)).toEqual({ held: [], flags: [], candidates: [], accepted: [flag], rebaselined: [observedValue] });
    } finally {
      now.mockRestore();
    }
  });

  it.each(["missing", "degraded", "incomplete", "unmatched"])("refuses a %s publishing run for settled TVL", async (kind) => {
    const metadata = JSON.parse(makeCronMetadata({ dlProtocolsAvailable: kind !== "incomplete", currentGlobalTvl: 1e8 }));
    metadata.sourceMode = "native";
    metadata.persistence = { generationId: kind === "unmatched" ? "other" : "prior", skipped: false };
    const result = await analyze({ db: mockAnalysisDb([
      matchFirst("SELECT total_tvl_usd, updated_at", { total_tvl_usd: 1e8, updated_at: 20,
        chain_tvl_json: '{"base":100000000}', publication_generation_id: "prior" }),
      matchRows("SELECT started_at, status, metadata", kind === "missing" ? [] :
        [{ id: 1, started_at: 20, status: kind === "degraded" ? "degraded" : "ok", metadata: JSON.stringify(metadata) }]),
    ]) });
    expect(result.sourceCoverage.chainTvlBaselineHeldReason).toBe(
      kind === "missing" || kind === "unmatched" ? "previous-run-missing" : "previous-run-degraded");
  });

  it("cannot recover an emergency run's own TVL through the carried fallback", async () => {
    const { run, sqlite, close } = chainTvlRuns();
    try {
      await run(2e7);
      await run(3e7);
      sqlite.exec(`UPDATE cron_runs SET status = 'degraded',
        metadata = json_set(metadata, '$.sourceMode', 'yields-absent', '$.sourceCoverage.dlYieldsAvailable', json('false'))
        WHERE id = (SELECT MAX(id) FROM cron_runs)`);
      expect(await run(1e7)).toMatchObject({ held: "previous-run-degraded", candidates: [[2e7, 1e7, 1]] });
    } finally {
      close();
    }
  });

  it.each([
    ["yields-absent", false], ["quality", false], ["yields-absent", true],
  ] as const)("preserves the clean generation after 13 %s publications (newer unrelated run %s)", async (kind, unrelatedRun) => {
    const { run, sqlite, close } = chainTvlRuns();
    try {
      await run(2e7);
      for (let i = 0; i < 13; i++) {
        await run(3e7 + i);
        sqlite.prepare(`UPDATE cron_runs SET status = 'degraded',
          metadata = json_set(metadata, '$.sourceMode', ?, '$.sourceCoverage.dlYieldsAvailable', json(?),
            '$.quality.degraded', json('true'))
          WHERE id = (SELECT MAX(id) FROM cron_runs)`).run(kind === "quality" ? "full" : kind, String(kind === "quality"));
      }
      const latest = sqlite.prepare(`SELECT json_extract(metadata, '$.sourceCoverage.cleanChainTvl') AS snapshot
        FROM cron_runs ORDER BY id DESC LIMIT 1`);
      const clean = { generationId: "g1700003600", tvl: { base: 2e7 } };
      expect(JSON.parse(String(latest.get()?.snapshot))).toEqual(clean);
      if (unrelatedRun) {
        // A newer run in validated history does not own the published global row.
        sqlite.exec(`INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata)
          SELECT job, started_at + 1, duration_ms, status, json_set(metadata,
            '$.persistence.generationId', 'other', '$.sourceCoverage.cleanChainTvl.generationId', 'other-clean',
            '$.sourceCoverage.cleanChainTvl.tvl.base', 40000000)
          FROM cron_runs ORDER BY id DESC LIMIT 1`);
      }
      expect(await run(1e7)).toMatchObject({
        held: "previous-run-degraded", candidates: [[2e7, 1e7, 1]],
      });
      expect(JSON.parse(String(latest.get()?.snapshot))).toEqual(clean);
      expect(await run(1e7)).toMatchObject({ flags: ["chain-tvl-drop:base"], candidates: [[2e7, 1e7, 2]] });
    } finally {
      close();
    }
  });

  it("excludes archived rows before selecting coverage baselines while retaining missing active assets", async () => {
    const fixtures = createLatestSchemaFixtureTracker();
    const { sqlite, db } = fixtures.open();
    try {
      const activeIds = ACTIVE_STABLECOINS.slice(0, 10).map((coin) => coin.id);
      const insert = sqlite.prepare(`INSERT INTO dex_liquidity
        (stablecoin_id, symbol, total_tvl_usd, effective_tvl_usd, liquidity_score, coverage_class, updated_at)
        VALUES (?, 'USD', ?, ?, 80, 'primary', 1700000000)`);
      for (const id of activeIds) insert.run(id, 10_000_000, 10_000_000);
      insert.run("cdxusd-cod3x", 86_583_463, 86_583_463);
      sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
        (generation_id, started_at, state, expected_row_count, created_at)
        VALUES ('previous', 1700000000, 'published', 2, 1700000000)`).run();
      const insertRun = sqlite.prepare(`INSERT INTO dex_liquidity_run_rows
        (generation_id, stablecoin_id, symbol, total_tvl_usd, updated_at)
        VALUES ('previous', ?, 'USD', ?, 1700000000)`);
      insertRun.run("cdxusd-cod3x", 86_583_463);
      insertRun.run(activeIds[0], 10_000_000);
      const scores = new Map(activeIds.map((id) => [id, { ...BASE_SCORE_RESULT, tvl: 10_000_000, effectiveTvl: 10_000_000 }]));
      const healthy = await analyze({ db, scoreResults: scores });
      expect(healthy.previousCoverage).toBe(10);
      expect(healthy.sourceCoverage.previousCoverageClasses?.primary).toBe(10);
      expect(healthy.previousTop10CoveredTvl).toBe(100_000_000);
      expect(healthy.currentTop10CoveredTvl).toBe(100_000_000);
      expect(healthy.sourceCoverage.majorTvlCliffs).toEqual([]);
      expect(healthy.sourceCoverage.coinTvlStepMissingCurrent).toBe(0);

      const missing = await analyze({ db, scoreResults: new Map() });
      expect(missing.hardCoverageGuard).toBe(true);
      expect(missing.hardMajorCoverageGuard).toBe(true);
      expect(missing.sourceCoverage.coinTvlStepMissingCurrent).toBe(1);
      expect(missing.sourceCoverage.majorTvlCliffs.map((cliff) => cliff.stablecoinId).sort()).toEqual([...activeIds].sort());
      expect(sqlite.prepare("SELECT total_tvl_usd FROM dex_liquidity WHERE stablecoin_id = 'cdxusd-cod3x'").get())
        .toMatchObject({ total_tvl_usd: 86_583_463 });
    } finally {
      fixtures.closeAll();
    }
  });

  it("monitors a material former top-ten asset after acceptance and quiet outside-top-ten publications", async () => {
    let candidates: NonNullable<Parameters<typeof makeCronMetadata>[0]["qualityDriftCandidates"]> = [];
    let previousTvl = 152_000_000;
    const levels = [...Array<number>(7).fill(13_700_000), 13_650_000, 13_600_000, 6_000_000, 6_000_000];
    for (const [index, tvl] of levels.entries()) {
      const db = mockD1([
        { match: "ORDER BY total_tvl_usd DESC", rows: index === 0 ? [{ stablecoin_id: "usds-sky", total_tvl_usd: previousTvl }] : [] },
        { match: "FROM dex_liquidity_run_rows r", rows: [{ stablecoin_id: "usds-sky", total_tvl_usd: previousTvl, protocol_tvl_json: "{}" }] },
        matchRows("FROM cron_runs", [{ started_at: 1_784_000_000 + index * 3600, status: "ok", metadata: makeCronMetadata({
          dlProtocolsAvailable: true, currentGlobalTvl: 6_000_000_000, stagedPoolsMerged: 0,
          stagedPoolsSkipped: 0, priceObservationCoins: 0, measuredBalanceCoveragePct: 0, weakCoverageCoins: 0,
          qualityDriftCandidates: candidates,
        }) }]),
      ]);
      const analysis = await analyze({ db,
        scoreResults: new Map([["usds-sky", { ...BASE_SCORE_RESULT, tvl, effectiveTvl: tvl }]]),
      });
      candidates = analysis.sourceCoverage.qualityDriftCandidates;
      previousTvl = tvl;
      if (index === 6) expect(analysis.sourceCoverage.qualityDriftRebaselined).toHaveLength(1);
      if (index >= 6 && index < 10) expect(analysis.sourceCoverage.qualityDriftFlags).toEqual([]);
      if (index === 10) {
        expect(analysis.sourceCoverage.qualityDriftFlags).toEqual(["major-tvl-cliff:usds-sky"]);
        expect(analysis.sourceCoverage.majorTvlCliffs[0]?.previousTvlUsd).toBe(13_600_000);
      }
    }
  });
  it("counts published-generation TVL steps at the reviewed bounds and ranks the five largest moves", async () => {
    const coins = [
      { id: "surge", previous: 100, current: 400 },
      { id: "crash", previous: 200, current: 20 },
      { id: "upper-bound", previous: 100, current: 125 },
      { id: "lower-bound", previous: 100, current: 80 },
      { id: "xaut", previous: 100, current: 81 },
      { id: "dai", previous: 100, current: 91 },
      { id: "strict-upper", previous: 100, current: 150 },
      { id: "strict-lower", previous: 100, current: 50 },
      { id: "tiny-step", previous: 1, current: 2 },
      { id: "zero-baseline", previous: 0, current: 10_000 },
    ];
    const db = mockD1([matchRows("FROM dex_liquidity_run_rows r", coins.map((coin) => ({
      stablecoin_id: coin.id,
      total_tvl_usd: coin.previous,
      protocol_tvl_json: coin.id === "surge"
        ? JSON.stringify({ curve: 80, uniswap: 20 })
        : coin.id === "crash" ? "malformed" : JSON.stringify({ curve: coin.previous }),
    })))], { assertMatchesUsed: true });
    const analysis = await analyze({
      db,
      currentGenerationId: "current",
      scoreResults: new Map([
        ...coins.map((coin): [string, FullScoreResult] => [coin.id, { ...BASE_SCORE_RESULT, tvl: coin.current }]),
        ["new-coin", { ...BASE_SCORE_RESULT, tvl: 1_000_000 }],
      ]),
      retainedPoolsByStablecoin: new Map(coins.map((coin) => [
        coin.id,
        coin.id === "surge"
          ? [makePool({ project: "curve", tvlUsd: 90 }), makePool({ project: "uniswap", tvlUsd: 310 })]
          : [makePool({ project: "curve", tvlUsd: coin.current })],
      ])),
    });

    expect(analysis.sourceCoverage.coinTvlStepCount150).toBe(3);
    expect(analysis.sourceCoverage.coinTvlStepCount25).toBe(7);
    expect(analysis.sourceCoverage).toMatchObject({
      coinTvlStepIds150: ["surge", "crash", "tiny-step"],
      coinTvlStepIds150Omitted: 0,
      coinTvlStepIds25: ["surge", "crash", "strict-lower", "strict-upper", "upper-bound", "lower-bound", "tiny-step"],
      coinTvlStepIds25Omitted: 0,
      coinTvlStepComparisons: 9,
      coinTvlStepMissingBaseline: 2,
      coinTvlStepMissingCurrent: 0,
      coinTvlStepBaselineUnavailable: false,
    });
    expect(analysis.sourceCoverage.coinTvlStepTop).toEqual([
      { stablecoinId: "surge", previousTvlUsd: 100, currentTvlUsd: 400, ratio: 4, protocol: "uniswap", protocolDeltaUsd: 290 },
      { stablecoinId: "crash", previousTvlUsd: 200, currentTvlUsd: 20, ratio: 0.1, protocol: null, protocolDeltaUsd: null },
      { stablecoinId: "strict-lower", previousTvlUsd: 100, currentTvlUsd: 50, ratio: 0.5, protocol: "curve", protocolDeltaUsd: -50 },
      { stablecoinId: "strict-upper", previousTvlUsd: 100, currentTvlUsd: 150, ratio: 1.5, protocol: "curve", protocolDeltaUsd: 50 },
      { stablecoinId: "upper-bound", previousTvlUsd: 100, currentTvlUsd: 125, ratio: 1.25, protocol: "curve", protocolDeltaUsd: 25 },
    ]);
  });
  it("distinguishes absent current coins and missing positive baselines from valid comparisons", async () => {
    const db = mockD1([matchRows("FROM dex_liquidity_run_rows r", [
      { stablecoin_id: "gone", total_tvl_usd: 100, protocol_tvl_json: null },
      { stablecoin_id: "zero-prior", total_tvl_usd: 0, protocol_tvl_json: null },
      { stablecoin_id: "invalid-prior", total_tvl_usd: -10, protocol_tvl_json: null },
      { stablecoin_id: "invalid-current", total_tvl_usd: 100, protocol_tvl_json: null },
      { stablecoin_id: "current-zero", total_tvl_usd: 100, protocol_tvl_json: null },
    ])]);
    const analysis = await analyze({
      db,
      scoreResults: new Map([
        ["new", { ...BASE_SCORE_RESULT }],
        ["zero-prior", { ...BASE_SCORE_RESULT }],
        ["invalid-prior", { ...BASE_SCORE_RESULT }],
        ["invalid-current", { ...BASE_SCORE_RESULT, tvl: Number.NaN }],
        ["current-zero", { ...BASE_SCORE_RESULT, tvl: 0 }],
      ]),
    });
    expect(analysis.sourceCoverage).toMatchObject({
      coinTvlStepMissingBaseline: 3,
      coinTvlStepMissingCurrent: 1,
      coinTvlStepComparisons: 1,
      coinTvlStepCount150: 1,
      coinTvlStepIds150: ["current-zero"],
      coinTvlStepBaselineUnavailable: false,
    });
  });

  it("reports missing baselines for a genuinely empty prior generation", async () => {
    const db = mockD1([{ match: "FROM dex_liquidity_run_rows r", rows: [] }], { assertMatchesUsed: true });
    const analysis = await analyze({ db });
    expect(analysis.sourceCoverage).toMatchObject({
      coinTvlStepComparisons: 0,
      coinTvlStepMissingBaseline: 1,
      coinTvlStepMissingCurrent: 0,
      coinTvlStepBaselineUnavailable: false,
    });
  });




  it.each([
    ["COUNT(*) as cnt FROM dex_liquidity", "coverage-count-read-failed", true],
    ["ORDER BY total_tvl_usd DESC", "top-ten-read-failed", true],
    ["GROUP BY coverage_class", "coverage-classes-read-failed", false],
    ["SELECT total_tvl_usd, updated_at", "global-tvl-read-failed", true],
    ["FROM cron_runs", "cron-history-read-failed", true],
    ["SELECT stablecoin_id, pool_count", "watchlist-read-failed", false],
    ["FROM dex_liquidity_run_rows r", "coin-tvl-read-failed", false],
  ] as const)("keeps %s failure distinct from an empty bootstrap", async (match, reason, required) => {
    const empty = await analyzeDexLiquidityPostScoring(makeAnalysisInput());
    const failed = await analyze({
      db: mockAnalysisDb([{ match, rows: [], throwError: new Error("baseline unavailable") }]),
    });
    expect(empty.requiredBaselineUnavailable).toBe(false);
    expect(empty.previousCoverage).toBe(0);
    expect(empty.previousCoverageBaselineAvailable).toBe(true);
    expect(empty.previousTop10GuardTvl).toBe(0);
    expect(empty.hardMajorCoverageGuard).toBe(false);
    expect(empty.sourceCoverage.previousCoverageClasses).toEqual({
      primary: 0, mixed: 0, fallback: 0, legacy: 0, unobserved: 0,
    });
    expect(empty.sourceCoverage.baselineReadFailures).toEqual([]);
    expect(failed.currentCoverage).toBe(empty.currentCoverage);
    expect(failed.currentGlobalTvl).toBe(empty.currentGlobalTvl);
    expect(failed.requiredBaselineUnavailable).toBe(required);
    expect(failed.sourceCoverage.baselineReadFailures).toEqual([reason]);
    if (reason === "top-ten-read-failed") {
      expect(failed.currentTop10CoveredTvl).toBeNull();
      expect(failed.previousTop10CoveredTvl).toBeNull();
      expect(failed.currentTop10GuardTvl).toBeNull();
      expect(failed.previousTop10GuardTvl).toBeNull();
    }
    if (reason === "coverage-classes-read-failed") expect(failed.sourceCoverage.previousCoverageClasses).toBeNull();
    if (reason === "global-tvl-read-failed" || reason === "cron-history-read-failed") {
      expect(failed.previousGlobalTvl).toBeNull();
      expect(failed.minExpectedGlobalTvl).toBeNull();
    }
    if (reason === "coverage-count-read-failed") {
      expect(failed.previousCoverage).toBeNull();
      expect(failed.previousCoverageBaselineAvailable).toBe(false);
      expect(failed.minExpectedCoverage).toBeNull();
      expect(failed.nearCoverageGuard).toBe(false);
      expect(failed.sourceCoverage.previousCoverageBaselineAvailable).toBe(false);
    }
    if (reason === "cron-history-read-failed") expect(failed.previousCoverage).toBeNull();
    if (reason === "coin-tvl-read-failed") expect(failed.sourceCoverage).toMatchObject({
      coinTvlStepCount150: 0, coinTvlStepCount25: 0, coinTvlStepTop: [],
      coinTvlStepIds150: [], coinTvlStepIds150Omitted: 0, coinTvlStepIds25: [], coinTvlStepIds25Omitted: 0,
      coinTvlStepComparisons: 0, coinTvlStepMissingBaseline: 0, coinTvlStepMissingCurrent: 0,
      coinTvlStepBaselineUnavailable: true,
    });
  });

  it("ignores a source-incomplete persisted value baseline and uses the last source-complete cron baseline", async () => {
    const db = mockStrictAnalysisDb(
      { cnt: 159 },
      { total_tvl_usd: 12_703_104_619, updated_at: 1_776_323_404 },
      [{ stablecoin_id: "usdt-tether", total_tvl_usd: 6_000_000_000 }],
      [
        {
          started_at: 1_776_323_404,
          status: "degraded",
          metadata: makeCronMetadata({
            dlProtocolsAvailable: false,
            currentGlobalTvl: 12_703_104_619,
            failedSources: ["defillama-protocols"],
          }),
        },
        {
          started_at: 1_776_321_604,
          status: "ok",
          metadata: makeCronMetadata({
            dlProtocolsAvailable: true,
            currentGlobalTvl: 7_025_252_002,
          }),
        },
      ],
    );

    const analysis = await analyze({
      db,
      globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 7_159_006_645 },
    });

    expect(analysis.previousGlobalTvl).toBe(7_025_252_002);
    expect(analysis.minExpectedGlobalTvl).toBeCloseTo(4_215_151_201.2);
    expect(analysis.hardValueGuard).toBe(false);
    expect(analysis.sourceCoverage.valueBaselineSource).toBe("cron_metadata_source_complete");
    expect(analysis.sourceCoverage.valueBaselineGlobalTvl).toBe(7_025_252_002);
    expect(analysis.sourceCoverage.ignoredPersistedGlobalTvl).toBe(12_703_104_619);
  });

  it("uses the latest productive run for drift instead of a synthetic failed row", async () => {
    const db = mockStrictAnalysisDb(
      { cnt: 255 },
      { total_tvl_usd: 6_020_380_715, updated_at: 1_784_146_228 },
      [],
      [
        {
          started_at: 1_784_148_027,
          status: "error",
          metadata: JSON.stringify({
            reason: "stale-slot-reconciled",
            progressStage: "direct-api-fetch",
          }),
        },
        {
          started_at: 1_784_147_427,
          status: "ok",
          metadata: JSON.stringify({}),
        },
        {
          started_at: 1_784_146_827,
          status: "degraded",
          metadata: makeCronMetadata({
            dlProtocolsAvailable: true,
            currentGlobalTvl: 6_020_380_715,
            stagedPoolsMerged: 0,
            stagedPoolsSkipped: 0,
            priceObservationCoins: 0,
            measuredBalanceCoveragePct: 0,
            weakCoverageCoins: 0,
            persistenceSkipped: true,
          }),
        },
        {
          started_at: 1_784_146_227,
          status: "ok",
          metadata: makeCronMetadata({
            dlProtocolsAvailable: true,
            currentGlobalTvl: 6_020_380_715,
            stagedPoolsMerged: 2_614,
            stagedPoolsSkipped: 1_850,
            priceObservationCoins: 0,
            measuredBalanceCoveragePct: 1,
            weakCoverageCoins: 300,
          }),
        },
      ],
    );

    const analysis = await analyze({
      db,
      stagedMergedCount: 2_614,
      stagedSkippedCount: 1_850,
      weakCoverageCoinsBeforeFallback: 301,
      globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 6_020_380_715 },
    });

    expect(analysis.sourceCoverage.qualityDriftMetrics.previousWeakCoverageCoins).toBe(300);
    expect(analysis.sourceCoverage.qualityDriftMetrics.weakCoverageDelta).toBe(1);
    expect(analysis.sourceCoverage.qualityDriftFlags).toEqual([]);
    expect(analysis.sourceCoverage.qualityDriftSeverity).toBe("none");
  });

  it("records a first-run coin TVL cliff as a candidate and reports it only on the second run", async () => {
    const collapsedTvl = 13_720_000;
    const scoreResults = new Map([
      ["usds-sky", { ...BASE_SCORE_RESULT, tvl: collapsedTvl, effectiveTvl: collapsedTvl }],
    ]);

    const first = await analyzeDexLiquidityPostScoring(
      makeAnalysisInput({ db: cliffAnalysisDb(152_000_000), scoreResults }),
    );

    expect(first.sourceCoverage.qualityDriftFlags).toEqual([]);
    expect(first.sourceCoverage.qualityDriftSeverity).toBe("none");
    expect(first.sourceCoverage.qualityDriftCandidates).toEqual([
      {
        flag: "major-tvl-cliff:usds-sky",
        consecutiveRuns: 1,
        baselineValue: 152_000_000,
        observedValue: collapsedTvl,
      },
    ]);

    const second = await analyzeDexLiquidityPostScoring(
      makeAnalysisInput({
        db: cliffAnalysisDb(152_000_000, first.sourceCoverage.qualityDriftCandidates),
        scoreResults,
      }),
    );

    expect(second.sourceCoverage.qualityDriftFlags).toEqual(["major-tvl-cliff:usds-sky"]);
    expect(second.sourceCoverage.qualityDriftSeverity).toBe("high");
    expect(second.sourceCoverage.qualityDriftCandidates[0]?.consecutiveRuns).toBe(2);
  });

  it("keeps a confirmed cliff after the published baseline row was overwritten", async () => {
    const db = cliffAnalysisDb(13_700_000, [{
      flag: "major-tvl-cliff:usds-sky", consecutiveRuns: 2, baselineValue: 152_000_000, observedValue: 13_720_000,
    }]);

    const analysis = await analyzeDexLiquidityPostScoring(
      makeAnalysisInput({
        db,
        scoreResults: new Map([
          ["usds-sky", { ...BASE_SCORE_RESULT, tvl: 13_600_000, effectiveTvl: 13_600_000 }],
        ]),
      }),
    );

    expect(analysis.sourceCoverage.qualityDriftFlags).toEqual(["major-tvl-cliff:usds-sky"]);
    expect(analysis.sourceCoverage.qualityDriftCandidates).toEqual([
      {
        flag: "major-tvl-cliff:usds-sky",
        consecutiveRuns: 3,
        baselineValue: 152_000_000,
        observedValue: 13_600_000,
      },
    ]);
    expect(analysis.sourceCoverage.majorTvlCliffs[0]?.previousTvlUsd).toBe(152_000_000);
  });

  it.each([true, false])("keeps table value guards with parseable metadata=%s", async (parseable) => {
    const db = mockStrictAnalysisDb(
      { cnt: 159 },
      { total_tvl_usd: 10_000_000_000, updated_at: 1_776_321_604 },
      [{ stablecoin_id: "usdt-tether", total_tvl_usd: 6_000_000_000 }],
      [
        {
          started_at: 1_776_321_604,
          status: "ok",
          metadata: parseable ? makeCronMetadata({
            dlProtocolsAvailable: true,
            currentGlobalTvl: 10_000_000_000,
          }) : "{not-json",
        },
      ],
    );

    const analysis = await analyze({
      db,
      globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 5_000_000_000 },
    });

    expect(analysis.sourceCoverage.valueBaselineSource).toBe("dex_liquidity_global");
    expect(analysis.sourceCoverage.ignoredPersistedGlobalTvl).toBeNull();
    expect(analysis.hardValueGuard).toBe(true);
    expect(analysis.requiredBaselineUnavailable).toBe(!parseable);
  });

  const OLD = Array<string | undefined>(6).fill(undefined);
  const CURRENT = LIQUIDITY_METHODOLOGY_VERSION;
  // Published by the last v7.67 run, and the same inputs under the v7.68 rules: global TVL, then the top ten.
  it.each<[string, Array<string | undefined>, number, boolean, string[]]>([
    ["", OLD, 1, false, []],
    ["", OLD, 0.5, true, []],
    [CURRENT, [CURRENT, ...OLD.slice(1)], 1, false, []],
    [CURRENT, OLD.map(() => "7.6"), 0.5, true, ["major-tvl-cliff:usdt-tether"]],
    [CURRENT, OLD.map(() => CURRENT), 1, false, ["chain-tvl-drop:ethereum", "source-family-drop:cg_onchain"]],
  ])("compares only on one TVL basis: published %s, runs %j, %d of the corrected value", async (published, runs, share, tripped, drift) => {
    const values = (version?: string) => version === CURRENT ? [3_768_778_235, 4_421_177_000] : [version ? 5e9 : 7_620_332_554, 8_183_276_000];
    const analysis = await analyzeDexLiquidityPostScoring({ ...makeAnalysisInput({
      globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: values(CURRENT)[0]! * share, chainTvl: { ethereum: 1e9 } },
      scoreResults: new Map([["usdt-tether", { ...BASE_SCORE_RESULT, tvl: values(CURRENT)[1]! * share, effectiveTvl: values(CURRENT)[1]! * share }]]),
    }), db: mockAnalysisDb([
      matchFirst("SELECT total_tvl_usd, updated_at", { total_tvl_usd: values(published)[0], methodology_version: published, chain_tvl_json: '{"ethereum":2e9}', updated_at: 1, publication_generation_id: "previous" }),
      { match: "ORDER BY total_tvl_usd DESC", rows: [{ stablecoin_id: "usdt-tether", total_tvl_usd: values(published)[1], effective_tvl_usd: values(published)[1] }] },
      matchRows("FROM cron_runs", runs.map((methodologyVersion) => {
        const metadata = JSON.parse(makeCronMetadata({ dlProtocolsAvailable: true, currentGlobalTvl: values(methodologyVersion)[0]!, currentCoverage: 1,
          stagedPoolsMerged: 0, stagedPoolsSkipped: 0, priceObservationCoins: 0, measuredBalanceCoveragePct: 0, weakCoverageCoins: 0 }));
        metadata.sourceMode = "native";
        metadata.sourceCoverage.retainedPoolCountBySourceFamily = { cg_onchain: 7_298 };
        metadata.persistence = { generationId: "previous", skipped: false };
        return { id: 1, started_at: 1, status: "ok", metadata: JSON.stringify({ ...metadata, methodologyVersion }) };
      })),
    ]) });
    if (published === CURRENT && runs[0] === "7.6") {
      // No clean native run. The older $5B total restates to ~$2.47B, so half
      // the native fixture is inside the hard stop but still a near miss.
      expect(analysis.previousGlobalTvl).toBeCloseTo(5e9 * (3_768.8 / 7_620.3));
      expect(analysis.hardValueGuard).toBe(false);
    } else {
      expect(analysis.hardValueGuard).toBe(tripped);
    }
    expect([analysis.nearValueGuard, analysis.hardMajorCoverageGuard, analysis.nearMajorCoverageGuard]).toEqual(Array(3).fill(tripped));
    expect(analysis.sourceCoverage.qualityDriftCandidates.map(({ flag }) => flag)).toEqual(drift);
  });

  it("measures the coverage guard against the trailing median, not the row it just overwrote", async () => {
    const db = mockStrictAnalysisDb(
      { cnt: 288 },
      { total_tvl_usd: 6_000_000_000, updated_at: 1_784_000_000 },
      [],
      // A slow six-run slide: the previous-run comparison stays inside the
      // band at every step, which is how the 2026-09-04 crawl collapse
      // published as `ok`.
      [305, 300, 296, 292, 288, 284].map((currentCoverage, index) => ({
        started_at: 1_784_000_000 - index * 3_600,
        status: "ok",
        metadata: makeCronMetadata({
          dlProtocolsAvailable: true,
          currentGlobalTvl: 6_000_000_000,
          currentCoverage,
        }),
      })),
    );

    const analysis = await analyzeDexLiquidityPostScoring(
      makeAnalysisInput({
        db,
        scoreResults: new Map(
          Array.from({ length: 232 }, (_, index) => [`coin-${index}`, BASE_SCORE_RESULT]),
        ),
        globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 6_000_000_000 },
      }),
    );

    // Median of the published row (288) plus the five newest productive runs.
    expect(analysis.currentCoverage).toBe(232);
    expect(analysis.previousCoverage).toBe(294);
    expect(analysis.nearCoverageGuard).toBe(true);
    expect(analysis.hardCoverageGuard).toBe(false);
    // The published row the previous-run comparison read stays inside the band.
    expect(analysis.currentCoverage).toBeGreaterThan(Math.floor(288 * 0.8));
    expect(analysis.sourceCoverage.nearCoverageGuard).toBe(true);
  });

  it("records guard state on a run with a critical source failure", async () => {
    const db = mockStrictAnalysisDb(
      { cnt: 165 },
      { total_tvl_usd: 6_000_000_000, updated_at: 1_777_556_412 },
      [],
      [],
    );

    const analysis = await analyze({
      db,
      criticalSourceFailures: ["defillama-protocols"],
      globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 2_000_000_000 },
    });

    // The critical failure keeps the run degraded and suppresses the hard
    // abort; it must not blank the guard evaluation that records what happened.
    expect(analysis.sourceCoverage.nearCoverageGuard).toBe(true);
    expect(analysis.sourceCoverage.hardCoverageGuard).toBe(true);
    expect(analysis.sourceCoverage.nearValueGuard).toBe(true);
    expect(analysis.sourceCoverage.valueBaselineSource).toBe("dex_liquidity_global");
    expect(analysis.sourceCoverage.sourceDegradedFamilies).toEqual(["defillama-protocols"]);
  });

  it("discounts low-effective previous top rows before hard-failing major coverage recovery", async () => {
    const db = mockStrictAnalysisDb(
      { cnt: 274 },
      { total_tvl_usd: 7_000_000_000, updated_at: 1_781_889_009 },
      [
        { stablecoin_id: "xaum-matrixdock", total_tvl_usd: 9_153_768_423, effective_tvl_usd: 156_624 },
        { stablecoin_id: "usdc-circle", total_tvl_usd: 5_519_710_397, effective_tvl_usd: 944_522_429 },
        { stablecoin_id: "dai-makerdao", total_tvl_usd: 3_810_439_079, effective_tvl_usd: 57_710_429 },
        { stablecoin_id: "usdt-tether", total_tvl_usd: 2_631_921_285, effective_tvl_usd: 760_880_605 },
      ],
      [
        {
          started_at: 1_781_889_009,
          status: "ok",
          metadata: makeCronMetadata({
            dlProtocolsAvailable: true,
            currentGlobalTvl: 7_000_000_000,
          }),
        },
      ],
    );

    const analysis = await analyze({
      db,
      scoreResults: new Map([
        ["xaum-matrixdock", { ...BASE_SCORE_RESULT, tvl: 400_000, effectiveTvl: 150_000 }],
        ["usdc-circle", { ...BASE_SCORE_RESULT, tvl: 3_900_000_000, effectiveTvl: 900_000_000 }],
        ["dai-makerdao", { ...BASE_SCORE_RESULT, tvl: 60_000_000, effectiveTvl: 55_000_000 }],
        ["usdt-tether", { ...BASE_SCORE_RESULT, tvl: 2_650_000_000, effectiveTvl: 760_000_000 }],
      ]),
      globalAgg: { ...BASE_GLOBAL_AGG, totalTvl: 6_610_400_000 },
    });

    expect(analysis.previousTop10CoveredTvl).toBe(21_115_839_184);
    expect(analysis.previousTop10GuardTvl).toBe(8_209_498_735);
    expect(analysis.currentTop10GuardTvl).toBe(6_610_400_000);
    expect(analysis.nearMajorCoverageGuard).toBe(true);
    expect(analysis.hardMajorCoverageGuard).toBe(false);
    expect(analysis.sourceCoverage.previousTop10GuardTvl).toBe(8_209_498_735);
  });


  it("keeps rejection losses anchored to accepted coin liquidity, not rejected input TVL", async () => {
    const rejection = scopePoolRejections([{ reason: "invalid-pool-volume", project: "uniswap-v3", poolIds: ["bad"], count: 67,
      tvlUsd: 144_037_426, tvlUsdByStablecoin: { "usdt-tether": 144_037_426 }, details: [] }], new Set(["uniswap-v3"]))[0];
    const prior = new Map([["usdt-tether", 100_000]]);
    const assess = (tvl: number, carried?: ReturnType<typeof assessPoolRejectionCoverage>) =>
      assessPoolRejectionCoverage([rejection], prior, new Map([["usdt-tether", tvl]]), carried);
    expect(assess(100_000).material).toBe(false);
    expect(assess(90_001).material).toBe(false);
    const lost = assess(90_000);
    expect(lost.reason).toBe("material-pool-rejections");
    const persistent = assessPoolRejectionCoverage([], new Map([["usdt-tether", 90_000]]),
      new Map([["usdt-tether", 90_000]]), lost);
    expect(persistent).toEqual(lost);
    expect(assess(100_000, persistent).material).toBe(false);
    expect(assessPoolRejectionCoverage([rejection], new Map(), new Map()).material).toBe(false);
    expect(assessPoolRejectionCoverage([rejection], null, new Map()).reason).toBe("pool-rejection-baseline-unavailable");
    const unknown = assessPoolRejectionCoverage([{ ...rejection, tvlUsd: 0, unavailableTvlCount: 1, tvlUsdByStablecoin: undefined }], prior, prior);
    expect(unknown.reason).toBe("pool-rejection-attribution-unavailable");
    expect(unknown.material).toBeNull();
    expect(assessPoolRejectionCoverage([], prior, prior, unknown).reason).toBe(unknown.reason);
    for (const mode of ["retained", "expired", "scoped"] as const) {
      const rows = [{ stablecoin_id: "usdt-tether", total_tvl_usd: 100_000, coverage_class: "primary" }];
      const clean = mode === "scoped";
      const analysis = await analyze({ poolRejections: [rejection],
        db: mockAnalysisDb([
          ...(clean ? [matchRows("FROM cron_runs", [{ status: "ok", metadata: JSON.stringify({ rowsDropped: 67,
            poolRejectionMateriality: { candidateRejectedPoolCount: 0 }, sourceCoverage: {
              poolRejectionCoverage: assessPoolRejectionCoverage([], null, new Map(), undefined, 1),
            } }) }])] : [{ match: "g.started_at AS generation_started_at", rows: mode === "expired" ? [] : rows }]),
          { match: "FROM dex_liquidity_run_rows r", rows: [{ stablecoin_id: "usdt-tether", total_tvl_usd: clean ? 100_000 : 90_000, coverage_class: "primary" }] },
        ]), scoreResults: new Map([["usdt-tether", { ...BASE_SCORE_RESULT, tvl: 90_000 }]]),
      });
      expect(analysis.sourceCoverage.poolRejectionCoverage.reason)
        .toBe(mode === "expired" ? "pool-rejection-baseline-unavailable" : lost.reason);
      if (clean) expect(analysis.sourceCoverage.poolRejectionCoverage.baselineBeforeSec).toBeGreaterThan(1);
    }
    expect(assessPoolRejectionCoverage([], null, new Map([["usdt-tether", 90_000]]), lost).coins).toEqual(lost.coins);
    expect(buildPoolRejectionMetadata([rejection], lost)).toMatchObject({
      poolRejectionMateriality: { rejectedPoolCount: 67, detailsOmitted: 67, material: true },
    });
  });

  it.each([true, false])("counts retained direct pools with decayed=%s", async (decayed) => {
    const pool = makePool({ source: "direct_api", extra: { measurement: { decayed } } });
    const analysis = await analyze({
      retainedPoolsByStablecoin: new Map([["usdc-circle", [pool]]]),
    });
    expect(analysis.sourceCoverage.coinsCrawlerOnly).toBe(decayed ? 1 : 0);
    expect(analysis.sourceCoverage.retainedPoolCountBySourceFamily.direct_api).toBe(1);
  });

  it("walks back past unobserved placeholders for pool-rejection baselines and fails closed when unavailable", async () => {
    const baseSec = 1_795_300_000;
    const rejection = scopePoolRejections([{
      reason: "invalid-pool-volume", project: "uniswap-v3", poolIds: ["bad"], count: 1,
      tvlUsd: 500_000, tvlUsdByStablecoin: { "usdt-tether": 500_000 }, details: [],
    }], new Set(["uniswap-v3"]))[0]!;
    const openTracker = createLatestSchemaFixtureTracker();
    const seedGen = (sqlite: ReturnType<typeof openTracker.open>["sqlite"], at: number,
      rows: Array<[string, number, string]>, candidateRejectedPoolCount = 0) => {
      const genId = buildDexLiquidityPublicationGenerationId(at);
      sqlite.prepare(`INSERT INTO dex_liquidity_publication_generations
        (generation_id, started_at, state, expected_row_count, created_at, published_at)
        VALUES (?, ?, 'published', ?, ?, ?)`).run(genId, at, rows.length, at, at);
      for (const [id, tvl, cls] of rows) {
        sqlite.prepare(`INSERT INTO dex_liquidity_run_rows
          (generation_id, stablecoin_id, symbol, total_tvl_usd, updated_at, coverage_class)
          VALUES (?, ?, ?, ?, ?, ?)`).run(genId, id, id.toUpperCase(), tvl, at, cls);
      }
      sqlite.prepare(`INSERT INTO cron_runs (job, started_at, duration_ms, status, metadata)
        VALUES ('sync-dex-liquidity', ?, 1000, 'ok', ?)`).run(at, JSON.stringify({
          poolRejectionMateriality: { candidateRejectedPoolCount },
          sourceCoverage: { poolRejectionCoverage: { reason: null, material: false, baselineBeforeSec: at, baselineTvlUsdByCoin: {}, coins: [], coinsOmitted: 0 } },
          persistence: { generationId: genId, skipped: false },
        }));
    };
    try {
      // 1. $3.0M observed -> unobserved placeholder (0) -> $2.579M + $500k rejection => material loss against $3.0M
      const f1 = openTracker.open();
      seedGen(f1.sqlite, baseSec - 7200, [["usdt-tether", 3_000_000, "primary"], ["usdc-circle", 9_000_000, "primary"]]);
      seedGen(f1.sqlite, baseSec - 3600, [["usdt-tether", 0, "unobserved"], ["usdc-circle", 9_000_000, "primary"]]);
      const r1 = await analyze(rejectionAnalysisInput(f1.db, buildDexLiquidityPublicationGenerationId(baseSec), [rejection]));
      expect(r1.sourceCoverage.poolRejectionCoverage).toMatchObject({
        reason: "material-pool-rejections", material: true, baselineTvlUsdByCoin: { "usdt-tether": 3_000_000 },
      });

      // 2. Clean-generation fallback where latest clean gen had unobserved row walks back before cutoff
      const f2 = openTracker.open();
      seedGen(f2.sqlite, baseSec - 10_800, [["usdt-tether", 3_000_000, "primary"]], 0);
      seedGen(f2.sqlite, baseSec - 7200, [["usdt-tether", 0, "unobserved"], ["usdc-circle", 9_000_000, "primary"]], 0);
      seedGen(f2.sqlite, baseSec - 3600, [["usdt-tether", 2_579_000, "primary"]], 1);
      const r2 = await analyze(rejectionAnalysisInput(f2.db, buildDexLiquidityPublicationGenerationId(baseSec), [rejection]));
      expect(r2.sourceCoverage.poolRejectionCoverage).toMatchObject({
        reason: "material-pool-rejections", baselineTvlUsdByCoin: { "usdt-tether": 3_000_000 },
      });

      // 3. Exhausted retention (only unobserved rows) fails closed, never 0
      const f3 = openTracker.open();
      seedGen(f3.sqlite, baseSec - 3600, [["usdt-tether", 0, "unobserved"]]);
      const r3 = await analyze(rejectionAnalysisInput(f3.db, buildDexLiquidityPublicationGenerationId(baseSec), [rejection]));
      expect(r3.sourceCoverage.poolRejectionCoverage.reason).toBe("pool-rejection-baseline-unavailable");

      // 4. Walk-back D1 read failure fails closed + clean run issues zero walk-back queries
      const sqlLog: string[] = [];
      const origPrepare = f1.db.prepare.bind(f1.db);
      const prepareSpy = vi.spyOn(f1.db, "prepare").mockImplementation((sql: string) => {
        sqlLog.push(sql);
        if (sql.includes("ROW_NUMBER()")) {
          return { bind: () => ({ all: async () => { throw new Error("walkback failed"); } }) } as unknown as D1PreparedStatement;
        }
        return origPrepare(sql);
      });
      const r4 = await analyze(rejectionAnalysisInput(f1.db, buildDexLiquidityPublicationGenerationId(baseSec), [rejection]));
      expect(r4.sourceCoverage.poolRejectionCoverage.reason).toBe("pool-rejection-baseline-unavailable");
      sqlLog.length = 0;
      await analyze(rejectionAnalysisInput(f1.db, buildDexLiquidityPublicationGenerationId(baseSec), []));
      expect(sqlLog.some((s) => s.includes("ROW_NUMBER()"))).toBe(false);
      prepareSpy.mockRestore();
    } finally {
      openTracker.closeAll();
    }
  });

});
