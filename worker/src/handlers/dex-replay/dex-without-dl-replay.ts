import { LiquidityPoolSourceFamilySchema } from "@shared/types/dex-liquidity";
import { getRegistryVolumeObservedAt } from "../../cron/dex-liquidity/registry-writeback-evidence";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { DexMarketMark } from "../../lib/dex-api-token-pricing";
import { buildPoolIdentity, type KnownPoolIdentityIndex } from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { restoreReplayFluidStatuses } from "./dex-replay-native";
import { replayAdmission, type ReplayRawCensusAuthority } from "./dex-replay-admission";
import { readPublishedBaseline, type PublishedCoin } from "./dex-replay-baseline";
import type { AuthoritativeStagedPoolConfirmationIndex } from "../../cron/dex-liquidity/orchestrator-phases/authoritative";
import { buildSymbolLookups } from "../../cron/dex-liquidity/pool-helpers";
import { computeStablecoinScores } from "../../cron/dex-liquidity/scoring";
import {
  loadDexLiquidityScoringStage,
  type LoadedDexLiquidityScoringStage,
} from "../../cron/dex-liquidity/scoring-stage";
import { mergeStagedPools } from "../../cron/dex-liquidity/staging-merge";
import type { ReadonlyBelowFloorReserveMap } from "../../cron/dex-liquidity/constants";
import type { FullScoreResult, GlobalAgg, PoolEntry, SourcePoolGraph } from "../../cron/dex-liquidity/types";

export const DEX_REPLAY_TABLE_NAMES = [
  "dex_liquidity_publication_generations",
  "dex_liquidity",
  "dex_liquidity_scoring_stages",
  "dex_liquidity_scoring_stage_chunks",
  "dex_pool_registry",
  "dex_liquidity_history",
  "surface_publication_generations",
  "dex_measured_execution_target_cohorts",
  "dex_measured_execution_quote_cohorts",
  "dex_measured_execution_targets",
  "dex_measured_execution_quotes",
  "cache",
] as const;

export type DexReplayTableName = (typeof DEX_REPLAY_TABLE_NAMES)[number];

export type DexReplayMode = "stage-filter" | "full-direct";

export interface DexReplaySnapshotManifest {
  schemaVersion: 1;
  capturedAtSec: number;
  sourceKind: "remote" | "local" | "snapshot";
  publishedGenerationId: string | null;
  stageGenerationId: string;
  stageSourceSlotStartedAt: number;
  tableRowCounts: Record<DexReplayTableName, number>;
}

export interface DexReplaySnapshot {
  manifest: DexReplaySnapshotManifest;
  tables: Record<DexReplayTableName, Record<string, unknown>[]>;
}

/** Augment the pinned graph with current physical inventory before recovery. */
export type FullDirectReplayInjector = (context: {
  db: D1Database;
  metrics: Map<string, SourcePoolGraph>;
  knownPoolIndex: KnownPoolIdentityIndex;
  stage: LoadedDexLiquidityScoringStage;
  signal?: AbortSignal;
}) => Promise<{ notes?: readonly string[]; belowFloorKeys?: ReadonlyBelowFloorReserveMap } | void>;

export interface DexWithoutDlCoinDelta {
  stablecoinId: string;
  symbol: string;
  baselineScore: number | null;
  candidateScore: number | null;
  scoreDelta: number | null;
  baselineTvlUsd: number;
  candidateTvlUsd: number;
  tvlDeltaUsd: number;
  tvlDeltaPct: number | null;
  baselinePoolCount: number;
  candidatePoolCount: number;
  baselineCoverageClass: string;
  candidateCoverageClass: string;
  baselineUnavailableReason: string | null;
  candidateUnavailableReason: string | null;
  nrTransition: "rated->NR" | "NR->rated" | null;
  flagReasons: string[];
}

export interface DexWithoutDlHeadline {
  globalTvlBaselineUsd: number;
  globalTvlCandidateUsd: number;
  globalTvlDeltaUsd: number;
  globalTvlDeltaPct: number | null;
  globalVol24hBaselineUsd: number | null;
  globalVol24hCandidateUsd: number | null;
  globalVol24hBaselinePartialGrossUsd: number | null;
  globalVol24hCandidatePartialGrossUsd: number | null;
  globalPoolCountBaseline: number;
  globalPoolCountCandidate: number;
  globalChainCountBaseline: number;
  globalChainCountCandidate: number;
  activeCoinCount: number;
  ratedCountBaseline: number;
  ratedCountCandidate: number;
  ratedToNrCount: number;
  nrToRatedCount: number;
  flaggedCoinCount: number;
  dlPoolsRemovedFromStage: number;
  stagedNonDlBackfilledPools: number;
}

export interface DexWithoutDlReplayReport {
  mode: DexReplayMode;
  sourceKind: DexReplaySnapshotManifest["sourceKind"];
  publishedGenerationId: string | null;
  stageGenerationId: string;
  stageSourceSlotStartedAt: number;
  registryEvaluatedAtSec: number;
  rawCensusAuthority: ReplayRawCensusAuthority;
  modeNotes: string[];
  headline: DexWithoutDlHeadline;
  flaggedCoins: DexWithoutDlCoinDelta[];
  allCoins: DexWithoutDlCoinDelta[];
}

function cloneMetrics(metrics: ReadonlyMap<string, SourcePoolGraph>): Map<string, SourcePoolGraph> {
  const cloned = new Map<string, SourcePoolGraph>();
  for (const [id, graph] of metrics) {
    cloned.set(id, structuredClone(graph));
  }
  return cloned;
}

function cloneTargetMap(
  targets: ReadonlyMap<string, DexMeasuredExecutionTarget>,
): Map<string, DexMeasuredExecutionTarget> {
  const cloned = new Map<string, DexMeasuredExecutionTarget>();
  for (const [key, target] of targets) {
    cloned.set(key, structuredClone(target));
  }
  return cloned;
}

function scoreFromStage(
  db: D1Database,
  stage: LoadedDexLiquidityScoringStage,
  metrics: Map<string, SourcePoolGraph>,
  consumedAtSec: number,
  signal?: AbortSignal,
) {
  const closureRejected = new Set(stage.poolState.closureValuationRejectedAssetIds ?? []);
  const closureMarks: ReadonlyMap<string, DexMarketMark> | undefined =
    stage.poolState.closureValuationMarketMarks
      ? new Map(stage.poolState.closureValuationMarketMarks)
      : undefined;
  return computeStablecoinScores(
    db,
    metrics,
    new Map(stage.sourceState.protocolTvlCaps),
    new Map(stage.sourceState.stablecoinMcapById),
    consumedAtSec,
    cloneTargetMap(stage.poolState.pancakeMeasuredExecutionTargets),
    signal,
    cloneTargetMap(stage.poolState.slipstreamMeasuredExecutionTargets),
    "none",
    stage.poolState.registryEvaluatedAtSec,
    closureRejected,
    closureMarks,
    stage.poolState.closureValuationAssessedAtSec,
    new Map([...(stage.sourceState.primaryPriceById ?? []), ...stage.sourceState.stablecoinPriceById]),
    { sourceSlotStartedAt: stage.sourceSlotStartedAt },
  );
}

function computeCoinDeltas(
  baselineScores: ReadonlyMap<string, PublishedCoin>,
  candidateScores: ReadonlyMap<string, FullScoreResult>,
  candidateMetrics: ReadonlyMap<string, { poolCount: number }>,
): DexWithoutDlCoinDelta[] {
  const deltas: DexWithoutDlCoinDelta[] = [];
  for (const coin of WORKER_ACTIVE_STABLECOINS) {
    const base = baselineScores.get(coin.id)!;
    const cand = candidateScores.get(coin.id);
    const baselineScore = base.score;
    const candidateScore = cand?.score ?? null;
    const scoreDelta = baselineScore != null && candidateScore != null ? candidateScore - baselineScore : null;
    const baselineTvlUsd = base.tvl;
    const candidateTvlUsd = cand?.tvl ?? 0;
    const tvlDeltaUsd = candidateTvlUsd - baselineTvlUsd;
    const maxTvl = Math.max(baselineTvlUsd, candidateTvlUsd);
    const tvlDeltaPct = baselineTvlUsd > 0 ? (tvlDeltaUsd / baselineTvlUsd) * 100 : null;
    const nrTransition =
      baselineScore != null && candidateScore == null
        ? "rated->NR"
        : baselineScore == null && candidateScore != null
          ? "NR->rated"
          : null;

    const flagReasons: string[] = [];
    if (nrTransition) flagReasons.push(nrTransition);
    if (scoreDelta != null && Math.abs(scoreDelta) >= 2) {
      flagReasons.push(`score ${scoreDelta > 0 ? "+" : ""}${scoreDelta}`);
    }
    if (maxTvl >= 10_000 && tvlDeltaPct != null && Math.abs(tvlDeltaPct) >= 10) {
      flagReasons.push(`tvl ${tvlDeltaPct > 0 ? "+" : ""}${tvlDeltaPct.toFixed(1)}%`);
    }

    deltas.push({
      stablecoinId: coin.id,
      symbol: coin.symbol,
      baselineScore,
      candidateScore,
      scoreDelta,
      baselineTvlUsd,
      candidateTvlUsd,
      tvlDeltaUsd,
      tvlDeltaPct,
      baselinePoolCount: base.poolCount,
      candidatePoolCount: candidateMetrics.get(coin.id)?.poolCount ?? 0,
      baselineCoverageClass: base.coverageClass,
      candidateCoverageClass: cand?.coverageClass ?? "unobserved",
      baselineUnavailableReason: base.liquidityScoreUnavailableReason,
      candidateUnavailableReason: cand?.liquidityScoreUnavailableReason ?? null,
      nrTransition,
      flagReasons,
    });
  }
  return deltas;
}

function summarizeHeadline(
  baselineAgg: ReturnType<typeof readPublishedBaseline>["global"],
  candidateAgg: GlobalAgg,
  allCoins: readonly DexWithoutDlCoinDelta[],
  flaggedCoins: readonly DexWithoutDlCoinDelta[],
  dlPoolsRemovedFromStage: number,
  stagedNonDlBackfilledPools: number,
): DexWithoutDlHeadline {
  const baseTvl = baselineAgg.totalTvl;
  const candTvl = candidateAgg.totalTvl;
  const tvlDeltaUsd = candTvl - baseTvl;
  const tvlDeltaPct = baseTvl > 0 ? (tvlDeltaUsd / baseTvl) * 100 : null;

  return {
    globalTvlBaselineUsd: baseTvl,
    globalTvlCandidateUsd: candTvl,
    globalTvlDeltaUsd: tvlDeltaUsd,
    globalTvlDeltaPct: tvlDeltaPct,
    globalVol24hBaselineUsd: baselineAgg.totalVol24h,
    globalVol24hCandidateUsd: candidateAgg.totalVol24h,
    globalVol24hBaselinePartialGrossUsd: baselineAgg.partialGrossUsd,
    globalVol24hCandidatePartialGrossUsd: candidateAgg.volumeAvailability["24h"].partialGrossUsd ?? null,
    globalPoolCountBaseline: baselineAgg.poolCount,
    globalPoolCountCandidate: candidateAgg.poolCount,
    globalChainCountBaseline: baselineAgg.chainCount,
    globalChainCountCandidate: candidateAgg.chainCount,
    activeCoinCount: allCoins.length,
    ratedCountBaseline: allCoins.filter((c) => c.baselineScore != null).length,
    ratedCountCandidate: allCoins.filter((c) => c.candidateScore != null).length,
    ratedToNrCount: allCoins.filter((c) => c.nrTransition === "rated->NR").length,
    nrToRatedCount: allCoins.filter((c) => c.nrTransition === "NR->rated").length,
    flaggedCoinCount: flaggedCoins.length,
    dlPoolsRemovedFromStage,
    stagedNonDlBackfilledPools,
  };
}

/** A discovery-owned row can prove its own original day even on chains whose
 * provider ID cannot be used for cross-coin physical matching. A writeback
 * from either live lane cannot establish provenance for a legacy overlay. */
function legacyDiscoveryDays(snapshot: DexReplaySnapshot, cutoff: number): Set<string> {
  const days = new Set<string>();
  for (const row of snapshot.tables.dex_pool_registry) {
    const family = LiquidityPoolSourceFamilySchema.safeParse(row.source);
    if (!family.success || family.data === "dl" || family.data === "direct_api" ||
        typeof row.refreshed_at !== "number" || row.refreshed_at > cutoff ||
        typeof row.volume_24h !== "number" || !Number.isFinite(row.volume_24h) || row.volume_24h < 0 ||
        typeof row.protocol !== "string" || typeof row.pool_id !== "string" || typeof row.stablecoin_id !== "string") continue;
    const clock = getRegistryVolumeObservedAt({
      source: family.data, protocol: row.protocol, refreshedAt: row.refreshed_at,
      rawJson: typeof row.raw_json === "string" ? row.raw_json : null,
      dexId: typeof row.dex_id === "string" ? row.dex_id : null,
      poolType: typeof row.pool_type === "string" ? row.pool_type : null,
    });
    if (clock == null || !Number.isSafeInteger(clock) || clock <= 0 || clock > cutoff) continue;
    days.add(JSON.stringify([row.stablecoin_id, row.pool_id, family.data, row.volume_24h, clock]));
  }
  return days;
}

function stripUnprovenVolume(pool: PoolEntry, coin: string, legacyDays: ReadonlySet<string> | undefined): boolean {
  const reading = pool.volumeReading;
  if (!reading) return false;
  // v19 and early v20 did not tag registry handoffs. Rebuild ambiguous
  // windows from independent evidence, never from the pool's inventory family.
  const dropDay = reading.volume24hSource === "dl" ||
    (legacyDays && reading.volume24hSource == null && reading.volume24hUsd != null &&
      !legacyDays.has(JSON.stringify([coin, pool.poolId, pool.source, reading.volume24hUsd, reading.observedAtSec])));
  const dropWeek = reading.volume7dSource === "dl" ||
    (legacyDays && reading.volume7dSource == null && reading.volume7dUsd != null);
  if (!dropDay && !dropWeek) return false;
  const direct = legacyDays ? undefined : reading.directReading;
  const volume24hUsd = dropDay ? (direct?.volume24hUsd ?? null) : reading.volume24hUsd;
  const volume7dUsd = dropWeek ? (direct?.volume7dUsd ?? null) : reading.volume7dUsd;
  const observedAtSec = dropDay ? (direct?.observedAtSec ?? null) : reading.observedAtSec;
  const weekClock = dropWeek
    ? (direct?.volume7dObservedAtSec === undefined ? direct?.observedAtSec ?? null : direct.volume7dObservedAtSec)
    : (reading.volume7dObservedAtSec === undefined ? reading.observedAtSec : reading.volume7dObservedAtSec);
  const nextDaySource = dropDay ? undefined : reading.volume24hSource;
  const nextWeekSource = dropWeek ? undefined : reading.volume7dSource;
  pool.volumeReading = {
    volume24hUsd,
    volume7dUsd,
    observedAtSec,
    ...(volume7dUsd != null && weekClock !== observedAtSec ? { volume7dObservedAtSec: weekClock } : {}),
    ...(nextDaySource && nextDaySource !== pool.source ? { volume24hSource: nextDaySource } : {}),
    ...(nextWeekSource && nextWeekSource !== pool.source ? { volume7dSource: nextWeekSource } : {}),
    ...(!dropDay && reading.deadPoolSignature && (volume7dUsd ?? 0) <= 0 ? { deadPoolSignature: true as const } : {}),
  };
  pool.volumeUsd1d = volume24hUsd;
  pool.volumeUsd7d = volume7dUsd;
  if (pool.extra?.measurement) pool.extra.measurement.volumeMeasured = volume24hUsd != null;
  return true;
}

export interface DexReplayOptions {
  mode?: DexReplayMode;
  fullDirectInjector?: FullDirectReplayInjector;
  authoritativeConfirmation?: AuthoritativeStagedPoolConfirmationIndex;
  signal?: AbortSignal;
}

/** Worker-side replay of an accepted generation against a read-only, Yields-free D1 view. */
export async function scoreDexReplay(
  candidateDb: D1Database,
  snapshot: DexReplaySnapshot,
  options?: DexReplayOptions,
): Promise<DexWithoutDlReplayReport> {
  const mode: DexReplayMode = options?.mode ?? "stage-filter";
  const baseline = readPublishedBaseline(snapshot);
  const stage = await loadDexLiquidityScoringStage(
    candidateDb,
    { nowSec: snapshot.manifest.stageSourceSlotStartedAt, expectedSourceSlotStartedAt: snapshot.manifest.stageSourceSlotStartedAt, allowLegacyReplay: true },
    options?.signal,
  );
  if (stage.generationId !== snapshot.manifest.stageGenerationId || stage.poolState.legacyRejectionScopes) {
    throw new Error("Stage identity or admission evidence unavailable");
  }
  const candidateMetrics = cloneMetrics(stage.poolState.metrics);
  const legacyDays = stage.poolState.volumeProvenanceVersion === 1
    ? undefined : legacyDiscoveryDays(snapshot, stage.poolState.registryEvaluatedAtSec);
  let dlPoolsRemovedFromStage = 0;
  let strippedRows = 0;
  const strippedVolumeKeysByCoin = new Map<string, Set<string>>();
  for (const [coin, graph] of candidateMetrics) {
    const before = graph.pools.length;
    graph.pools = graph.pools.filter((pool) => pool.source !== "dl");
    dlPoolsRemovedFromStage += before - graph.pools.length;
    for (const pool of graph.pools) {
      if (!stripUnprovenVolume(pool, coin, legacyDays)) continue;
      strippedRows++;
      if (pool.volumeReading?.volume24hUsd == null) {
        const { exactPoolKey } = buildPoolIdentity({
          chain: pool.chain,
          protocol: pool.project,
          poolAddressOrId: pool.poolId,
          tokenAddresses: [],
        });
        if (exactPoolKey) {
          const keys = strippedVolumeKeysByCoin.get(coin) ?? new Set<string>();
          keys.add(exactPoolKey);
          strippedVolumeKeysByCoin.set(coin, keys);
        }
      }
    }
  }

  let admission = replayAdmission(stage, candidateMetrics, {
    authoritativeConfirmation: options?.authoritativeConfirmation,
    strippedVolumeKeysByCoin,
  });
  const modeNotes: string[] = [];
  let belowFloorKeys: ReadonlyBelowFloorReserveMap | undefined;
  if (legacyDays && strippedRows) {
    modeNotes.push(`Cleared ambiguous legacy or Yields volume on ${strippedRows} rows before independent handoff.`);
  }
  if (mode === "full-direct") {
    if (options?.fullDirectInjector) {
      const injected = await options.fullDirectInjector({
        db: candidateDb,
        metrics: candidateMetrics,
        knownPoolIndex: admission.known,
        stage,
        signal: options?.signal,
      });
      belowFloorKeys = injected?.belowFloorKeys;
      if (injected?.notes?.length) modeNotes.push(...injected.notes);
      for (const [coin, graph] of candidateMetrics) {
        for (const pool of graph.pools) {
          if (pool.source !== "direct_api" || pool.volumeReading?.volume24hUsd != null) continue;
          const key = buildPoolIdentity({
            chain: pool.chain, protocol: pool.project, poolAddressOrId: pool.poolId, tokenAddresses: [],
          }).exactPoolKey;
          if (!key) continue;
          const keys = strippedVolumeKeysByCoin.get(coin) ?? new Set<string>();
          keys.add(key);
          strippedVolumeKeysByCoin.set(coin, keys);
        }
      }
      // The injector may have replaced staged rows or added exact identities.
      admission = replayAdmission(stage, candidateMetrics, {
        authoritativeConfirmation: options?.authoritativeConfirmation, strippedVolumeKeysByCoin,
      });
    } else {
      throw new Error("full-direct replay requires a native injector");
    }
  }

  const lookups = buildSymbolLookups();
  const needsRecovery = dlPoolsRemovedFromStage > 0 || strippedVolumeKeysByCoin.size > 0 || strippedRows > 0;
  const stagedBackfill = needsRecovery ? await mergeStagedPools(
    candidateDb,
    candidateMetrics,
    admission.known,
    stage.syncStartSec,
    lookups.chainAddressToId,
    stage.sourceState.validationReferences,
    admission.confirmation,
    undefined,
    options?.signal,
    stage.sourceState.priceObservations,
    admission.fees,
    stage.poolState.registryEvaluatedAtSec,
    { admit: admission.admit, belowFloorKeys },
  ) : { mergedCount: 0, siblingVolumeHandoffs: 0 };
  if (stagedBackfill.siblingVolumeHandoffs) {
    modeNotes.push(`Recovered ${stagedBackfill.siblingVolumeHandoffs} daily volume observations from another coin in the same pool.`);
  }

  if (mode === "full-direct") {
    // Include registry-only replacements when the live Fluid read is partial.
    const restored = restoreReplayFluidStatuses(stage.poolState.metrics, candidateMetrics);
    if (restored) modeNotes.push(`Restored original swap checks for ${restored} exact Fluid pools.`);
  }
  const candidate = await scoreFromStage(
    candidateDb,
    stage,
    candidateMetrics,
    baseline.consumedAtSec,
    options?.signal,
  );

  const allCoins = computeCoinDeltas(
    baseline.coins,
    candidate.scores,
    candidate.scoredMetrics,
  );
  const flaggedCoins = allCoins
    .filter((coin) => coin.flagReasons.length > 0)
    .sort((a, b) => {
      const nrRank = (entry: DexWithoutDlCoinDelta) =>
        entry.nrTransition === "rated->NR" ? 0 : entry.nrTransition === "NR->rated" ? 1 : 2;
      if (nrRank(a) !== nrRank(b)) return nrRank(a) - nrRank(b);
      const absScoreA = a.scoreDelta == null ? -1 : Math.abs(a.scoreDelta);
      const absScoreB = b.scoreDelta == null ? -1 : Math.abs(b.scoreDelta);
      if (absScoreA !== absScoreB) return absScoreB - absScoreA;
      if (Math.abs(a.tvlDeltaUsd) !== Math.abs(b.tvlDeltaUsd)) {
        return Math.abs(b.tvlDeltaUsd) - Math.abs(a.tvlDeltaUsd);
      }
      return a.stablecoinId.localeCompare(b.stablecoinId);
    });

  const headline = summarizeHeadline(
    baseline.global,
    candidate.globalAgg,
    allCoins,
    flaggedCoins,
    dlPoolsRemovedFromStage,
    stagedBackfill.mergedCount,
  );

  return {
    mode,
    sourceKind: snapshot.manifest.sourceKind,
    publishedGenerationId: snapshot.manifest.publishedGenerationId,
    stageGenerationId: stage.generationId,
    stageSourceSlotStartedAt: stage.sourceSlotStartedAt,
    registryEvaluatedAtSec: stage.poolState.registryEvaluatedAtSec,
    rawCensusAuthority: admission.rawCensusAuthority,
    modeNotes,
    headline,
    flaggedCoins,
    allCoins,
  };
}
