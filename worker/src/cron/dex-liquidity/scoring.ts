import { admitFluidSwapStatus } from "@shared/lib/fluid-swap-status";
import { poolSwapsUsable } from "./fluid-swap-status";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { roundTo } from "@shared/lib/math";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";
import {
  FLUID_DEX_ADAPTER_PROFILE_ID,
  getDexExecutionCapabilityRegistration,
  isDexExecutionProfileAdmittedForScoring,
} from "@shared/lib/p4-exit-route-capability-policy";
import type { ExitRouteObservation, ExitRouteObservationCoverage } from "@shared/types/exit-route";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import type { CurveStableswapPlainAdmissionDiagnostic, LiquidityFallbackCounters, LiquidityMetrics, SourcePoolGraph, FullScoreResult, GlobalAgg } from "./types";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { DexLiquidityScoringSourceState } from "./scoring-stage-contract";
import type { DexMarketMark } from "../../lib/dex-api-token-pricing";
import { resolveScoringDirectTargetProfile } from "../../lib/dex-measured-venue-profiles";
import { createDexMeasuredValuationAdmission, DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE, DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE } from "../measured-execution/valuation-admission";
import { isCurveCompositeAdapterProfileId, matchesCurveCompositeTarget } from "@shared/lib/curve-composite-policies";
import { buildMeasuredPoolDirectionKey } from "../measured-execution/inventory";
import { applyDexMeasuredExecutionGate, buildDexMeasuredExecutionRetainedRoutePools, joinDexMeasuredExecutionEvidence, loadDexMeasuredExecutionJoinEvidence, releaseDexMeasuredExecutionProofFields, stripDexMeasuredExecutionInternalFields, type DexMeasuredExecutionJoinDiagnostics } from "../measured-execution/join";
import { isOperationalDexMeasuredFailure, publishDexMeasuredTargetInventory, publishDexShadowMeasuredTargetInventory } from "../measured-execution/persistence";
import { isDexMeasuredExecutionTargetScoreEligible } from "../measured-execution/admission";
import { buildDexMeasuredTargetFingerprintIndex, resolveDexMeasuredTargetForRetainedPool } from "../measured-execution/retained-target-resolution";
import { computeDurabilityScore, computeLiquidityScore, initLiquidityFallbackCounters } from "./pool-helpers";
import {
  accumulateGlobalAggregate,
  netGlobalCurveBaseLpOverlap,
  applyPoolVolumeEligibility,
  quarantineProtocolTvlOutliers,
  classifyCoverage,
  classifyCurveNavCandidateIntegrityFailure,
  classifyPoolCurveNavIntegrityFailure,
  filterRetainedPools,
  normalizeCurveNavScoringRejectionReason,
  rebuildMetricsFromPools,
  summarizeRetainedPoolVolume,
  type CurveNavQuoteRejectionRecord,
  type DeadPoolExclusionTally,
  type DexVolumeClock,
  type GlobalPoolAggregateEntry,
} from "./scoring-helpers";
import { admitCurveStableswapNgNavCandidates } from "./curve-stableswap-rates";
import { DEX_DEAD_POOL_TVL_MIN_USD, DEX_VOLUME_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/dex-volume-availability";
import { applyDexRouteObservationBounds, collectDexRoutePackingOmissions, selectDexRouteObservationPoolSet, selectDexRouteObservationPools, selectDexRouteObservations, type DexRouteSelectionDiagnostic } from "./dex-route-observation-selection";
import { DEX_LIQUIDITY_SCORING_BATCH_SIZE, DEX_PRICE_STAGE_RETENTION_GENERATIONS_PER_RUN, computeSeriesStability, loadConfidentHistoryStability, loadCurrentDexScoringGenerationId, pruneExpiredDexPriceStages } from "./dex-scoring-stage-store";
import { computeDexPrices, type DexPricePersistenceDiagnostics } from "./dex-price-publisher";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { boundTelemetryEntries, getMeasuredTargetFunnelGroup, incrementReason, measuredPoolProfileIds, summarizeMeasuredTargetFunnel, type DexRouteRemovalEvidence, type MeasuredTargetFunnel, type MeasuredTargetFunnelGroup } from "./route-telemetry";
import type { DexLiquidityProtocolTvlQuarantine } from "../../lib/schemas";

export {
  DEX_LIQUIDITY_SCORING_BATCH_SIZE, DEX_PRICE_STAGE_RETENTION_GENERATIONS_PER_RUN,
  computeDexPrices,
  computeSeriesStability, loadConfidentHistoryStability,
  loadCurrentDexScoringGenerationId,
  pruneExpiredDexPriceStages,
  selectDexRouteObservationPools,
  selectDexRouteObservations,
};
export type { DexPricePersistenceDiagnostics };

interface ScoreDiagnostics {
  protocolTvlQuarantine: DexLiquidityProtocolTvlQuarantine;
  /** Report-only excess above external protocol TVL; never subtracted from retained aggregates. */
  globalProtocolOverCapUsd: number;
  /** Report-only optimistic-default/silent-exclusion counters from the scoring pass. */
  fallbackCounters: LiquidityFallbackCounters;
  /** Pools excluded by the v6.92 dead-pool floor (reason, count, TVL, top coins). */
  deadPoolExclusions: DeadPoolExclusionSummary;
  /** Internal plain-NG admissions that overrode the source-stage price-spread proxy. */
  curveStableswapPlainAdmissions: CurveStableswapPlainAdmissionDiagnostic[];
  curveStableswapPlainAdmissionsOmitted: number;
  /** Clocked Curve NG NAV candidate rejections from pre-filter & scoring-stage admission, forwarded to price publication. */
  curveNavRejectionsByStablecoin?: Map<string, CurveNavQuoteRejectionRecord[]>;
  routeSelection: DexRouteSelectionDiagnostic[];
  measuredTargetFunnel: MeasuredTargetFunnel;
  routeRemovalEvidence: Map<string, DexRouteRemovalEvidence>;
  measuredExecution: {
    join: DexMeasuredExecutionJoinDiagnostics;
    inventoryTargetCount: number;
    shadowInventoryTargetCount: number;
    targetPublication:
      | { status: "published"; generationId: string; rowCount: number }
      | { status: "skipped" | "failed"; reason: string };
    shadowTargetPublication:
      | { status: "published"; generationId: string; rowCount: number }
      | { status: "skipped" | "failed"; reason: string };
  };
}

const DEAD_POOL_EXCLUSION_REASON = "dead-pool-zero-trade-untracked-counter";
const DEAD_POOL_EXCLUSION_TOP_STABLECOINS = 10;

/**
 * Run-metadata summary of the liquidity v6.92 dead-pool floor. Counts are per
 * (stablecoin, pool) attribution, before source quarantine.
 */
export interface DeadPoolExclusionSummary {
  reason: typeof DEAD_POOL_EXCLUSION_REASON;
  thresholdTvlUsd: number;
  poolCount: number;
  tvlUsd: number;
  topStablecoins: Array<{ stablecoinId: string; poolCount: number; tvlUsd: number }>;
}

function summarizeDeadPoolExclusions(
  byStablecoin: Array<{ stablecoinId: string } & DeadPoolExclusionTally>,
): DeadPoolExclusionSummary {
  return {
    reason: DEAD_POOL_EXCLUSION_REASON,
    thresholdTvlUsd: DEX_DEAD_POOL_TVL_MIN_USD,
    poolCount: byStablecoin.reduce((sum, entry) => sum + entry.poolCount, 0),
    tvlUsd: Math.round(byStablecoin.reduce((sum, entry) => sum + entry.tvlUsd, 0)),
    topStablecoins: [...byStablecoin]
      .sort((a, b) => b.tvlUsd - a.tvlUsd || (a.stablecoinId < b.stablecoinId ? -1 : 1))
      .slice(0, DEAD_POOL_EXCLUSION_TOP_STABLECOINS)
      .map((entry) => ({ ...entry, tvlUsd: Math.round(entry.tvlUsd) })),
  };
}

export type MeasuredTargetPublicationMode = "none" | "active" | "active-and-shadow";

interface MeasuredTargetInventory {
  mode: MeasuredTargetPublicationMode;
  active: DexMeasuredExecutionTarget[];
  shadow: DexMeasuredExecutionTarget[];
}

/** Publish only after the owning liquidity candidate has passed its guards and persisted. */
export async function publishStablecoinScoreTargets(
  db: D1Database,
  inventory: MeasuredTargetInventory,
  diagnostics: ScoreDiagnostics,
  capturedAt: number,
  signal?: AbortSignal,
): Promise<void> {
  try {
    if (inventory.mode !== "none" && inventory.active.length > 0) {
      try {
        const publication = await publishDexMeasuredTargetInventory({ db, targets: inventory.active, capturedAt, signal });
        diagnostics.measuredExecution.targetPublication = { status: "published", ...publication };
      } catch (error) {
        rethrowIfAborted(error, signal);
        diagnostics.measuredExecution.targetPublication = { status: "failed", reason: String(error).slice(0, 500) };
      }
    }
    inventory.active.length = 0;
    if (inventory.mode === "active-and-shadow" && inventory.shadow.length > 0) {
      try {
        const publication = await publishDexShadowMeasuredTargetInventory({ db, targets: inventory.shadow, capturedAt, signal });
        diagnostics.measuredExecution.shadowTargetPublication = { status: "published", ...publication };
      } catch (error) {
        rethrowIfAborted(error, signal);
        diagnostics.measuredExecution.shadowTargetPublication = { status: "failed", reason: String(error).slice(0, 500) };
      }
    }
  } finally {
    inventory.active.length = 0;
    inventory.shadow.length = 0;
  }
}

type P4aFullScoreResult = FullScoreResult & {
  exitRouteObservations: ExitRouteObservation[];
  exitRouteObservationCoverage: ExitRouteObservationCoverage;
};

function weightedRatio(sum: number, total: number, places = 4): number | null {
  return total > 0 ? roundTo(sum / total, places) : null;
}

/** Compute HHI, durability, and 6-component composite score per stablecoin. */
export async function computeStablecoinScores(
  db: D1Database,
  metrics: Map<string, SourcePoolGraph>,
  protocolTvlCaps: Map<string, number>,
  mcapById?: Map<string, number>,
  routeObservedAtSec = Math.floor(Date.now() / 1000),
  pancakeMeasuredTargets: Map<string, DexMeasuredExecutionTarget> = new Map(),
  signal?: AbortSignal,
  slipstreamMeasuredTargets: Map<string, DexMeasuredExecutionTarget> = new Map(),
  measuredTargetPublicationMode: MeasuredTargetPublicationMode = "active-and-shadow",
  registryEvaluatedAtSec = routeObservedAtSec,
  closureValuationRejectedAssetIds: ReadonlySet<string> = new Set(),
  closureValuationMarketMarks?: ReadonlyMap<string, DexMarketMark>,
  closureValuationAssessedAtSec?: number,
  currentPriceById?: ReadonlyMap<string, number>,
  context?: { sourceSlotStartedAt: number } | Pick<DexLiquidityScoringSourceState, "sourceMode">,
): Promise<{
  scores: Map<string, FullScoreResult>;
  scoredMetrics: Map<string, LiquidityMetrics>;
  globalAgg: GlobalAgg;
  retainedPoolsByStablecoin: Map<string, LiquidityMetrics["topPools"]>;
  tvlStabilityMap: Map<string, number>;
  diagnostics: ScoreDiagnostics;
  measuredTargetInventory: MeasuredTargetInventory;
}> {
  const replay = context && "sourceSlotStartedAt" in context ? context : undefined;
  const mode = !context ? "full" : "sourceMode" in context ? context.sourceMode : "replay";
  const { tvlStabilityMap, volumeStabilityMap } = await loadConfidentHistoryStability(db, replay?.sourceSlotStartedAt);

  const results = new Map<string, FullScoreResult>();
  const scoredMetrics = new Map<string, LiquidityMetrics>();
  const retainedPoolsByStablecoin = new Map<string, LiquidityMetrics["topPools"]>();
  const routeSelectionDiagnostics: DexRouteSelectionDiagnostic[] = [];
  const targetFunnelGroups = new Map<string, MeasuredTargetFunnelGroup>();
  const initiallyResolvedPools = new WeakSet<LiquidityMetrics["topPools"][number]>();
  const routeRemovalEvidence = new Map<string, DexRouteRemovalEvidence>();
  const routeObservedAt = Math.max(0, Math.floor(routeObservedAtSec));
  const valuation = createDexMeasuredValuationAdmission(
    routeObservedAt, closureValuationRejectedAssetIds, closureValuationMarketMarks, closureValuationAssessedAtSec,
  );
  const valuationRejections = new Map<string, Map<string, string>>();
  const stagedValuationRejectedPools: Array<{
    stablecoinId: string;
    pool: LiquidityMetrics["topPools"][number];
    poolKey: string;
    targetIds: string[];
  }> = [];
  function rememberValuationRejection(target: DexMeasuredExecutionTarget, reason = DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE): true {
    const pools = valuationRejections.get(target.stablecoinId) ?? new Map<string, string>();
    pools.set(canonicalExitRouteScopedKey(target.chain, target.poolId), reason);
    valuationRejections.set(target.stablecoinId, pools);
    return true;
  }
  const rejectsStagedTarget = (target: DexMeasuredExecutionTarget) =>
    valuation.rejectsStagedTarget(target) && rememberValuationRejection(target);
  const rejectsQuotedTarget = (
    target: DexMeasuredExecutionTarget,
    history?: Parameters<typeof valuation.rejectsQuotedTarget>[1],
    selectedQuoteGenerationId?: string,
  ) => {
    const reason = valuation.getQuotedTargetRejectionReason(target, history, selectedQuoteGenerationId);
    return reason !== null && rememberValuationRejection(target, reason);
  };
  // The stage pins registry admission and every coin/global volume summary to
  // the same read-consumption basis, independently of quote no-lookahead.
  const volumeClock: DexVolumeClock = {
    asOfSec: registryEvaluatedAtSec,
    maxObservationAgeSec: DEX_VOLUME_OBSERVATION_MAX_AGE_SEC,
  };
  const slipstreamMeasuredTargetsByFingerprint =
    buildDexMeasuredTargetFingerprintIndex(slipstreamMeasuredTargets.values());

  // Global dedup accumulators — accumulated per-coin BEFORE top-10 truncation
  const seenPoolTvl = new Map<string, GlobalPoolAggregateEntry>();
  const globalProtocolTvl: Record<string, number> = {};
  const globalChainTvl: Record<string, number> = {};
  let globalTotalTvl = 0;
  let globalPoolCount = 0;
  const globalChains = new Set<string>();
  const fallbackCounters = initLiquidityFallbackCounters();
  const preparedRetainedPools = new Map<string, LiquidityMetrics["topPools"]>();
  const candidatePoolsByStablecoin = new Map<string, LiquidityMetrics["topPools"]>();
  const deadPoolExclusionsByStablecoin: Array<{ stablecoinId: string } & DeadPoolExclusionTally> = [];
  const curveStableswapPlainAdmissions: CurveStableswapPlainAdmissionDiagnostic[] = [];
  const curveNavRejectionsByStablecoin = new Map<string, CurveNavQuoteRejectionRecord[]>();
  const recordPreAdmissionCurveNavRejection = (
    stablecoinId: string,
    record: CurveNavQuoteRejectionRecord,
  ): void => {
    const list = curveNavRejectionsByStablecoin.get(stablecoinId) ?? [];
    list.push(record);
    curveNavRejectionsByStablecoin.set(stablecoinId, list);
  };

  // Nothing mutates metrics' key set across either pass (value-level updates
  // only), so direct iteration visits identical entries in insertion order.
  for (const [id, m] of metrics) {
    if (!WORKER_ACTIVE_IDS.has(id)) continue;
    throwIfAborted(signal);
    // Eligibility first: retention filters and every later consumer see only
    // in-window volume (aged/absent readings are null, never decayed or zero).
    applyPoolVolumeEligibility(m.pools, volumeClock);
    const candidatePools = m.pools;
    candidatePoolsByStablecoin.set(id, candidatePools);
    for (const pool of candidatePools) {
      if (pool.project === "fluid") {
        pool.extra ??= {};
        const status = admitFluidSwapStatus(pool.extra.fluidSwapStatus, routeObservedAt);
        pool.extra.fluidSwapStatus = status;
        if (status.status !== "active") {
          if (status.status === "paused") pool.extra.effectiveTvl = 0;
          else delete pool.extra.effectiveTvl;
          delete pool.price;
          if (pool.extra.measurement) pool.extra.measurement.priceMeasured = false;
        }
      }
      // Capture ALL Curve NAV rejection records BEFORE filterRetainedPools so
      // filtering out a Curve pool can never erase its rejection or let a
      // Curve REST / DefiLlama duplicate of that rejected pool slip through.
      const priorRejectedReason = pool.extra?.curveNavSpotQuoteRejectedReason;
      if (priorRejectedReason !== undefined && pool.extra) {
        delete pool.extra.curveNavSpotQuoteRejectedReason;
        recordPreAdmissionCurveNavRejection(id, {
          poolKey: pool.poolId,
          chain: pool.chain,
          reason: normalizeCurveNavScoringRejectionReason(priorRejectedReason),
        });
      }
      const plainAdmission = pool.extra?.curveStableswapPlainAdmissionDiagnostic;
      if (plainAdmission) {
        curveStableswapPlainAdmissions.push(plainAdmission);
        delete pool.extra!.curveStableswapPlainAdmissionDiagnostic;
      }
      for (const profile of measuredPoolProfileIds(pool)) {
        const group = getMeasuredTargetFunnelGroup(targetFunnelGroups, profile, pool.chain);
        group.candidates++;
        if (pool.extra?.measuredExecutionTarget?.adapterProfileId === profile ||
          pool.extra?.measuredExecutionTargets?.some((target) => target.adapterProfileId === profile)) {
          group.descriptorResolved++;
          initiallyResolvedPools.add(pool);
        }
      }
    }
    const deadPoolTally: DeadPoolExclusionTally = { poolCount: 0, tvlUsd: 0 };
    m.pools = filterRetainedPools(
      m.pools,
      fallbackCounters,
      deadPoolTally,
      mode,
    );
    if (deadPoolTally.poolCount > 0) deadPoolExclusionsByStablecoin.push({ stablecoinId: id, ...deadPoolTally });
    preparedRetainedPools.set(id, m.pools);
  }

  const protocolTvlQuarantine = quarantineProtocolTvlOutliers(preparedRetainedPools, protocolTvlCaps);
  for (const [id, retainedPools] of preparedRetainedPools) {
    throwIfAborted(signal);
    const m = metrics.get(id)!;
    m.pools = retainedPools;
    const candidatePools = candidatePoolsByStablecoin.get(id)!;
    candidatePoolsByStablecoin.delete(id);
    const retainedPoolSet = new Set(retainedPools);
    for (const pool of candidatePools) {
      if (!retainedPoolSet.has(pool)) {
        // A Curve NAV candidate and/or quote filtered out before admission must
        // check BOTH fields and preserve any integrity failure over pool-ineligible.
        const hasNavCand = pool.extra?.curveNavSpotQuoteCandidate !== undefined;
        const hasNavQuote = pool.curveNavSpotQuote !== undefined;
        if (hasNavCand || hasNavQuote) {
          const cand = hasNavCand ? pool.extra!.curveNavSpotQuoteCandidate : undefined;
          if (hasNavCand) delete pool.extra!.curveNavSpotQuoteCandidate;
          const candIntegrity = hasNavCand
            ? classifyCurveNavCandidateIntegrityFailure(cand, pool.poolId, routeObservedAt)
            : null;
          const quoteIntegrity = hasNavQuote
            ? classifyPoolCurveNavIntegrityFailure(pool, routeObservedAt)
            : null;
          recordPreAdmissionCurveNavRejection(id, {
            poolKey: pool.poolId,
            chain: pool.chain,
            reason: candIntegrity ?? quoteIntegrity ?? "pool-ineligible",
          });
        }
      }
      for (const profile of measuredPoolProfileIds(pool)) {
        const group = getMeasuredTargetFunnelGroup(targetFunnelGroups, profile, pool.chain);
        if (retainedPoolSet.has(pool)) group.retained++;
        else incrementReason(group.dropReasons, "retained-filter");
      }
    }
    for (const pool of retainedPools) {
      const existingPacketTargets = pool.extra?.measuredExecutionTargets;
      if (existingPacketTargets) {
        pool.extra = { ...(pool.extra ?? {}) };
        const valuationRejected = existingPacketTargets.some(rejectsStagedTarget);
        if (
          valuationRejected ||
          existingPacketTargets.length !== 2 ||
          existingPacketTargets.some((target) => target.poolId !== existingPacketTargets[0]!.poolId)
        ) {
          delete pool.extra.measuredExecutionTargets;
          delete pool.extra.measuredExecutions;
          delete pool.extra.measuredExecutionProfiles;
          delete pool.extra.measuredExecutionDiagnostics;
          if (valuationRejected) {
            applyDexMeasuredExecutionGate(pool, "invalid-observation");
            if (existingPacketTargets.length > 0) {
              stagedValuationRejectedPools.push({
                stablecoinId: id,
                pool,
                poolKey: canonicalExitRouteScopedKey(existingPacketTargets[0]!.chain, existingPacketTargets[0]!.poolId),
                targetIds: existingPacketTargets.map((target) => target.targetId),
              });
            }
          }
        } else {
          // Targets keep their stage capture clock (ADR-33); routeObservedAt is only the publication clock.
          pool.extra.measuredExecutionTargets = existingPacketTargets.map((target) => ({
            ...target,
            retainedTvlUsd: pool.tvlUsd,
          }));
          pool.extra.measuredExecutionPhysicalPoolId = existingPacketTargets[0]!.poolId;
          pool.extra.measuredExecutionDiagnostics = existingPacketTargets.map((target) => ({
            adapterProfileId: target.adapterProfileId,
            targetId: target.targetId,
          }));
        }
        continue;
      }
      const existingTarget = pool.extra?.measuredExecutionTarget;
      const directProfile = resolveScoringDirectTargetProfile(pool.project, pool.poolType);
      const fluidRegistration = directProfile?.scoringLookupMode === "fluid-exact"
        ? getDexExecutionCapabilityRegistration(FLUID_DEX_ADAPTER_PROFILE_ID)
        : null;
      const isFluidDexActive =
        directProfile?.scoringLookupMode === "fluid-exact" &&
        fluidRegistration != null &&
        isDexExecutionProfileAdmittedForScoring(
          { adapterProfileId: FLUID_DEX_ADAPTER_PROFILE_ID, chain: pool.chain },
          fluidRegistration,
        );
      const fluidPhysicalPoolId =
        pool.extra?.fluidSwapStatus?.poolAddress
          ? `${pool.chain.toLowerCase()}:${pool.extra.fluidSwapStatus.poolAddress.toLowerCase()}`
          : pool.poolId;
      let unresolvedReason = "missing-descriptor";
      const candidate =
        directProfile?.scoringLookupMode === "pancake-exact"
          ? pancakeMeasuredTargets.get(buildMeasuredPoolDirectionKey(id, pool.poolId))
          : directProfile?.scoringLookupMode === "slipstream-fingerprint"
            ? resolveDexMeasuredTargetForRetainedPool({
                stablecoinId: id,
                retainedPoolId: pool.poolId,
                retainedPoolFingerprint: pool.candidateFingerprint,
                retainedTvlUsd: pool.tvlUsd,
                adapterProfileId: directProfile.adapterProfileId,
                exactTargets: slipstreamMeasuredTargets,
                fingerprintTargets: slipstreamMeasuredTargetsByFingerprint,
                onUnresolved: (reason) => { unresolvedReason = reason; },
              })
            : isFluidDexActive
              ? (slipstreamMeasuredTargets.get(buildMeasuredPoolDirectionKey(id, pool.poolId)) ??
                  slipstreamMeasuredTargets.get(buildMeasuredPoolDirectionKey(id, fluidPhysicalPoolId)))
              : existingTarget;
      const adapterProfileId =
        directProfile?.scoringLookupMode === "pancake-exact" || directProfile?.scoringLookupMode === "slipstream-fingerprint"
          ? directProfile.adapterProfileId
          : isFluidDexActive
            ? FLUID_DEX_ADAPTER_PROFILE_ID
            : existingTarget?.adapterProfileId;
      if (!adapterProfileId) continue;

      pool.extra = { ...(pool.extra ?? {}) };
      const valuationRejected = candidate != null && rejectsStagedTarget(candidate);
      if (
        valuationRejected || !candidate ||
        candidate.adapterProfileId !== adapterProfileId ||
        (isCurveCompositeAdapterProfileId(candidate.adapterProfileId)
          ? candidate.stablecoinId !== id || !matchesCurveCompositeTarget(candidate)
          : candidate.poolTokenAddresses?.length !== 2)
      ) {
        delete pool.extra.measuredExecutionTarget;
        delete pool.extra.measuredExecution;
        delete pool.extra.measuredExecutionProfile;
        delete pool.extra.measuredExecutionPhysicalPoolId;
        applyDexMeasuredExecutionGate(pool, valuationRejected ? "invalid-observation" : "target-unresolved");
        pool.extra.measuredExecutionDiagnostic = {
          adapterProfileId, ...(valuationRejected ? { detail: DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE } : {}),
        };
        if (valuationRejected && candidate) {
          stagedValuationRejectedPools.push({
            stablecoinId: id,
            pool,
            poolKey: canonicalExitRouteScopedKey(candidate.chain, candidate.poolId),
            targetIds: [candidate.targetId],
          });
        }
        incrementReason(getMeasuredTargetFunnelGroup(targetFunnelGroups, adapterProfileId, pool.chain).dropReasons,
          valuationRejected ? DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE : !candidate ? unresolvedReason : "invalid-descriptor");
        continue;
      }
      pool.extra.measuredExecutionTarget = {
        ...candidate,
        retainedTvlUsd: pool.tvlUsd,
      };
      pool.extra.measuredExecutionPhysicalPoolId = candidate.poolId;
      if (pool.extra.executionCapabilityGate?.family === "measured-execution") {
        delete pool.extra.executionCapabilityGate;
      }
      pool.extra.measuredExecutionDiagnostic = {
        adapterProfileId: candidate.adapterProfileId,
        targetId: candidate.targetId,
      };
    }
    preparedRetainedPools.set(id, retainedPools);
  }

  // Target-only shadow families deliberately do not enter the retained pool
  // graph. Preserve those independently verified targets for the shadow
  // publication while active families still require a retained-pool join.
  const targetInventoryById = new Map(
    [...slipstreamMeasuredTargets.values()]
      .filter(
        (target) =>
          (
            (target.adapterProfileId === "uniswap-v3-quoter-v2" && target.chain === "bsc") ||
            target.adapterProfileId === FLUID_DEX_ADAPTER_PROFILE_ID
          ) &&
          !isDexMeasuredExecutionTargetScoreEligible(target) && !rejectsStagedTarget(target),
      )
      .map((target) => [target.targetId, target] as const),
  );
  for (const pools of preparedRetainedPools.values()) {
    for (const pool of pools) {
      for (const target of pool.extra?.measuredExecutionTargets ?? []) {
        targetInventoryById.set(target.targetId, target);
      }
      const target = pool.extra?.measuredExecutionTarget;
      if (target) targetInventoryById.set(target.targetId, target);
    }
  }
  // The adjusted target inventory and retained pools now own every downstream
  // descriptor. Release the producer maps before proof-heavy evidence is loaded.
  pancakeMeasuredTargets.clear();
  slipstreamMeasuredTargets.clear();
  slipstreamMeasuredTargetsByFingerprint.clear();

  const activeTargetInventory = [...targetInventoryById.values()].filter(isDexMeasuredExecutionTargetScoreEligible);
  const shadowTargetInventory = [...targetInventoryById.values()].filter(
    (target) => !isDexMeasuredExecutionTargetScoreEligible(target),
  );
  for (const pools of preparedRetainedPools.values()) {
    for (const pool of pools) {
      const targets = [...(pool.extra?.measuredExecutionTargets ?? []), ...(pool.extra?.measuredExecutionTarget ? [pool.extra.measuredExecutionTarget] : [])];
      for (const profile of measuredPoolProfileIds(pool)) {
        const group = getMeasuredTargetFunnelGroup(targetFunnelGroups, profile, pool.chain);
        if (targets.some((target) => target.adapterProfileId === profile)) {
          if (!initiallyResolvedPools.has(pool)) group.descriptorResolved++;
        } else if (pool.extra?.executionCapabilityGate?.reason !== "target-unresolved") incrementReason(group.dropReasons, "missing-descriptor");
      }
    }
  }
  for (const target of activeTargetInventory) {
    getMeasuredTargetFunnelGroup(targetFunnelGroups, target.adapterProfileId, target.chain).activeTargets++;
  }
  for (const target of shadowTargetInventory) {
    incrementReason(getMeasuredTargetFunnelGroup(targetFunnelGroups, target.adapterProfileId, target.chain).dropReasons, "policy-lifecycle-ineligible");
  }
  const inventoryTargetCount = activeTargetInventory.length;
  const shadowInventoryTargetCount = shadowTargetInventory.length;
  const targetPublication: ScoreDiagnostics["measuredExecution"]["targetPublication"] = {
    status: "skipped",
    reason: measuredTargetPublicationMode === "none"
      ? "publication-not-due"
      : inventoryTargetCount === 0 ? "no-score-eligible-targets" : "liquidity-candidate-not-published",
  };
  const shadowTargetPublication: ScoreDiagnostics["measuredExecution"]["shadowTargetPublication"] = {
    status: "skipped",
    reason: measuredTargetPublicationMode !== "active-and-shadow"
      ? "daily-shadow-publication-not-due"
      : shadowInventoryTargetCount === 0 ? "no-shadow-targets" : "liquidity-candidate-not-published",
  };
  const measuredTargetInventory: MeasuredTargetInventory = {
    mode: measuredTargetPublicationMode,
    active: measuredTargetPublicationMode === "none" ? [] : activeTargetInventory,
    shadow: measuredTargetPublicationMode === "active-and-shadow" ? shadowTargetInventory : [],
  };
  targetInventoryById.clear();

  // Route admission is pinned to the consumer's scoring clock, independently
  // of the source-stage start and registry-volume clock. Same-block captures
  // made during that stage and cohorts published before consumption are not
  // lookahead. The read ceiling and validators still reject later cohorts and
  // genuinely future source evidence without refreshing any evidence clock.
  const joinEvidence = await loadDexMeasuredExecutionJoinEvidence(db, routeObservedAt, signal, {
    publishedAtCeilingSec: replay?.sourceSlotStartedAt ?? routeObservedAt,
    ...(replay ? { strict: true } : {}),
    getClosedSessionStartSec: valuation.getClosedSessionStartSec,
  });
  for (const rejected of stagedValuationRejectedPools) {
    const quotes = rejected.targetIds.map((targetId) => joinEvidence?.byTargetId.get(targetId));
    const deterministicFailure = quotes.find(
      (quote) => quote?.status === "failed" && !isOperationalDexMeasuredFailure(quote.failureReason),
    );
    if (deterministicFailure) {
      const failureReason = deterministicFailure.failureReason?.trim() || "quote-failed";
      valuationRejections.get(rejected.stablecoinId)?.set(rejected.poolKey, failureReason);
      applyDexMeasuredExecutionGate(rejected.pool, "quote-failed");
      continue;
    }
    const priceMismatch = quotes.some(
      (quote) => quote?.status === "measured" &&
        valuation.getQuotedTargetRejectionReason(quote.quotedTarget, quote.observationHistory, quote.quoteGenerationId) ===
          "token-reference-price-mismatch",
    );
    if (priceMismatch) {
      valuationRejections.get(rejected.stablecoinId)?.set(rejected.poolKey, "token-reference-price-mismatch");
    }
  }
  stagedValuationRejectedPools.length = 0;
  const measuredExecutionJoin = joinDexMeasuredExecutionEvidence({
    poolsByStablecoin: preparedRetainedPools,
    evidence: joinEvidence,
    nowSec: routeObservedAt,
    rejectsQuotedTarget,
    onCurveFiatValuationRejected: (target) => rememberValuationRejection(target, DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE),
  });
  const retainedMeasuredRoutePools = buildDexMeasuredExecutionRetainedRoutePools({
    poolsByStablecoin: preparedRetainedPools,
    evidence: joinEvidence,
    nowSec: routeObservedAt,
    rejectsQuotedTarget,
    currentPriceById,
    // This reason also stops persistence from holding the previous publication's route.
    onDeferredPriceMismatch: (target) => rememberValuationRejection(target, "token-reference-price-mismatch"),
  });
  const measuredCarryVetoReasons = new Map<string, Map<string, string>>();
  const recordCarryVeto = (stablecoinId: string, poolKey: string, reason: string) => {
    const reasons = measuredCarryVetoReasons.get(stablecoinId) ?? new Map<string, string>();
    reasons.set(poolKey, reason);
    measuredCarryVetoReasons.set(stablecoinId, reasons);
  };
  const admittedMeasuredPoolKeys = new Map<string, Set<string>>();
  const markAdmittedPool = (stablecoinId: string, pool: LiquidityMetrics["topPools"][number]) => {
    const poolKey = canonicalExitRouteScopedKey(pool.chain, pool.extra?.measuredExecutionPhysicalPoolId ?? pool.poolId);
    const keys = admittedMeasuredPoolKeys.get(stablecoinId) ?? new Set<string>();
    keys.add(poolKey);
    admittedMeasuredPoolKeys.set(stablecoinId, keys);
  };
  for (const [stablecoinId, pools] of preparedRetainedPools) {
    for (const pool of pools) {
      if (pool.extra?.measuredExecution || pool.extra?.measuredExecutions?.length) {
        markAdmittedPool(stablecoinId, pool);
      }
    }
    releaseDexMeasuredExecutionProofFields(pools);
  }
  for (const [stablecoinId, pools] of retainedMeasuredRoutePools) {
    for (const pool of pools) markAdmittedPool(stablecoinId, pool);
    releaseDexMeasuredExecutionProofFields(pools);
  }
  for (const quote of joinEvidence?.byTargetId.values() ?? []) {
    const target = quote.quotedTarget;
    const poolKey = canonicalExitRouteScopedKey(target.chain, target.poolId);
    if (admittedMeasuredPoolKeys.get(target.stablecoinId)?.has(poolKey)) continue;
    if (quote.status === "failed" && !isOperationalDexMeasuredFailure(quote.failureReason)) {
      recordCarryVeto(target.stablecoinId, poolKey, quote.failureReason?.trim() || "quote-failed");
    } else if (
      quote.status === "measured" &&
      valuation.getQuotedTargetRejectionReason(target, quote.observationHistory, quote.quoteGenerationId) ===
        "token-reference-price-mismatch"
    ) {
      recordCarryVeto(target.stablecoinId, poolKey, "token-reference-price-mismatch");
    }
  }
  for (const [stablecoinId, failures] of joinEvidence?.historicalDeterministicFailuresByStablecoin ?? []) {
    for (const [poolKey, reason] of failures) {
      if (admittedMeasuredPoolKeys.get(stablecoinId)?.has(poolKey)) continue;
      if (!measuredCarryVetoReasons.get(stablecoinId)?.has(poolKey)) {
        recordCarryVeto(stablecoinId, poolKey, reason);
      }
    }
  }
  joinEvidence?.byTargetId.clear();
  joinEvidence?.historicalDeterministicFailuresByStablecoin?.clear();

  // Resolve staged Curve StableSwap-NG active-NAV spot quote candidates AFTER
  // `measuredExecution` joins onto corroborator pools and BEFORE top-pool projection.
  const curveNavAdmission = admitCurveStableswapNgNavCandidates({
    poolsByStablecoin: preparedRetainedPools,
    mode,
    nowSec: routeObservedAt,
    volumeClock,
  });
  for (const [stablecoinId, rejections] of curveNavAdmission.rejectionsByStablecoin) {
    const list = curveNavRejectionsByStablecoin.get(stablecoinId) ?? [];
    list.push(...rejections);
    curveNavRejectionsByStablecoin.set(stablecoinId, list);
  }

  for (const [id, graph] of metrics) {
    if (!WORKER_ACTIVE_IDS.has(id)) continue;
    throwIfAborted(signal);
    const retainedPools = preparedRetainedPools.get(id) ?? [];
    const rebuilt = rebuildMetricsFromPools(retainedPools, fallbackCounters);
    const routeObservationPoolSelection = selectDexRouteObservationPoolSet(
      retainedPools,
      retainedMeasuredRoutePools.get(id) ?? [],
    );
    const pinnedCurveStableSwapPools = new Set<string>();
    const removalEvidence: DexRouteRemovalEvidence = {
      omittedRouteIds: new Set(), poolReasons: new Map(),
      closureValuationRejectedAssetIds: valuation.rejectedQuoteAssetIds,
    };
    for (const pool of routeObservationPoolSelection.pools) {
      const model = pool.extra?.ammExecutionModel;
      if (model?.source === "curve" && model.invariant === "stableswap" && model.capture) {
        pinnedCurveStableSwapPools.add(canonicalExitRouteScopedKey(pool.chain, pool.poolId));
      }
      const gate = pool.extra?.executionCapabilityGate;
      if (gate?.family === "measured-execution") {
        const poolKey = canonicalExitRouteScopedKey(pool.chain, pool.extra?.measuredExecutionPhysicalPoolId ?? pool.poolId);
        if (gate.reason === "target-unresolved" || gate.reason === "stale-observation") {
          removalEvidence.poolReasons.set(poolKey, gate.reason === "target-unresolved" ? "target-missing" : "quote-stale");
        } else if (gate.reason === "invalid-observation" && gate.validationIssues?.includes("token-reference-price-mismatch")) {
          removalEvidence.poolReasons.set(poolKey, "token-reference-price-mismatch");
        }
      }
    }
    const baseRouteResult = buildP4DexExitRouteObservations({
      stablecoinId: id, retainedPools: routeObservationPoolSelection.pools, observedAt: routeObservedAt,
      onInvalidExecutionModel: (pool, issues) => {
        removalEvidence.poolReasons.set(canonicalExitRouteScopedKey(pool.chain, pool.poolId), `invalid-model:${issues[0]}`);
      },
    });
    for (const [key, reason] of valuationRejections.get(id) ?? []) {
      incrementReason(baseRouteResult.coverage.unsupportedReasons, reason);
      removalEvidence.poolReasons.set(key, reason);
    }
    for (const [poolKey, reason] of measuredCarryVetoReasons.get(id) ?? []) {
      removalEvidence.poolReasons.set(poolKey, reason);
    }
    measuredCarryVetoReasons.delete(id);
    for (const route of baseRouteResult.observations) {
      if (route.evidenceKind !== "reserve-based-amm-simulation" || route.scope.kind !== "chain-contract" ||
        !pinnedCurveStableSwapPools.has(canonicalExitRouteScopedKey(route.scope.chain, route.scope.contractOrPoolId))) continue;
      for (const point of route.capacityCurve ?? []) delete point.executionCostBps;
    }
    const routeObservationResult = applyDexRouteObservationBounds(id, baseRouteResult, routeSelectionDiagnostics);
    removalEvidence.omittedRouteIds = collectDexRoutePackingOmissions(baseRouteResult.observations, routeObservationResult.observations);
    routeRemovalEvidence.set(id, removalEvidence);
    stripDexMeasuredExecutionInternalFields(retainedPools);
    // Persistence and price publication are read-only consumers of the same
    // sanitized pool graph. Sharing it avoids cloning thousands of rich pool
    // objects at the scoring peak.
    retainedPoolsByStablecoin.set(id, retainedPools);
    preparedRetainedPools.delete(id);

    // Measured windows over the COMPLETE retained set, never the visible top 10;
    // coverage weighs each pool by its admitted raw TVL.
    const volume = summarizeRetainedPoolVolume(
      retainedPools.map((pool) => ({ reading: pool.volumeReading, tvlUsd: pool.tvlUsd })),
      volumeClock,
    );
    const m: LiquidityMetrics = {
      stablecoinId: graph.stablecoinId,
      symbol: graph.symbol,
      ...rebuilt,
      topPools: rebuilt.visiblePools,
      ...volume,
    };
    scoredMetrics.set(id, m);
    const globalDelta = accumulateGlobalAggregate(
      retainedPools,
      globalProtocolTvl,
      globalChainTvl,
      globalChains,
      seenPoolTvl,
    );
    globalTotalTvl += globalDelta.totalTvl;
    globalPoolCount += globalDelta.poolCount;

    const tvlStab = tvlStabilityMap.get(id) ?? null;
    const volStab = volumeStabilityMap.get(id) ?? null;
    const hasWithheldPools = rebuilt.usablePoolCount < rebuilt.poolCount;
    const scoreInputs = hasWithheldPools ? {
      ...m, poolCount: rebuilt.usablePoolCount, totalTvlUsd: rebuilt.usableTvlUsd,
      ...summarizeRetainedPoolVolume(retainedPools.filter(poolSwapsUsable).map((pool) => ({
        reading: pool.volumeReading, tvlUsd: pool.tvlUsd,
      })), volumeClock),
    } : m;
    const noUsableSwaps = hasWithheldPools && rebuilt.usablePoolCount === 0;
    const durability = noUsableSwaps ? 0 : computeDurabilityScore(scoreInputs, tvlStab, volStab, fallbackCounters);

    const circulatingUsd = mcapById?.get(id);
    const scored = computeLiquidityScore(scoreInputs, durability, circulatingUsd, fallbackCounters);
    if (noUsableSwaps) {
      scored.score = rebuilt.unknownPoolCount > 0 ? null : 0;
      scored.unavailableReason = rebuilt.unknownPoolCount > 0 ? "swap-availability-unverified" : null;
    }

    const weightedBalanceRatio = weightedRatio(m.balanceRatioWeightedSum, m.totalTvlForBalance);
    const organicFrac = weightedRatio(m.organicTvlWeightedSum, m.totalTvlForOrganic);
    // Stored diagnostic only: stress-unmeasured TVL contributes zero stress under the current methodology.
    const avgStress = weightedRatio(m.stressWeightedSum, rebuilt.usableTvlUsd, 2);
    const lockedLiqPct = weightedRatio(m.lockedLiqWeightedSum, m.totalTvlForLocked);
    const { coverageClass, coverageConfidence } = classifyCoverage({
      sourceMix: rebuilt.sourceMix,
      totalTvlUsd: m.totalTvlUsd,
      protocolCount: rebuilt.protocolCount,
      sourceFamilyCount: rebuilt.sourceFamilyCount,
      balanceMeasuredTvlUsd: m.totalTvlForBalance,
      organicMeasuredTvlUsd: m.totalTvlForOrganic,
      syntheticTvlUsd: rebuilt.syntheticTvlUsd,
      decayedTvlUsd: rebuilt.decayedTvlUsd,
      measuredPriceTvlUsd: rebuilt.measuredPriceTvlUsd,
    });

    const fullScoreResult: P4aFullScoreResult = {
      tvl: m.totalTvlUsd,
      effectiveTvl: m.effectiveTvl,
      ...(rebuilt.poolCount > 0 ? {
        effectiveDepth: rebuilt.unknownPoolCount === 0
          ? { coverage: "complete", amountUsd: Math.round(m.effectiveTvl), pausedPoolCount: rebuilt.pausedPoolCount, unknownPoolCount: 0 }
          : noUsableSwaps
            ? { coverage: "unavailable", reason: "swap-availability-unverified", amountUsd: null, pausedPoolCount: rebuilt.pausedPoolCount, unknownPoolCount: rebuilt.unknownPoolCount }
            : { coverage: "partial", amountUsd: Math.round(m.effectiveTvl), pausedPoolCount: rebuilt.pausedPoolCount, unknownPoolCount: rebuilt.unknownPoolCount },
      } : {}),
      vol24h: m.totalVolume24hUsd,
      volumeAvailability: volume.volumeAvailability,
      score: scored.score,
      liquidityScoreUnavailableReason: scored.unavailableReason,
      hhi: rebuilt.usableTvlUsd > 0 ? Math.round(rebuilt.hhi * 10000) / 10000 : null,
      durability: noUsableSwaps && rebuilt.unknownPoolCount > 0 ? null : durability,
      components: scored.components,
      weightedBalanceRatio,
      organicFrac,
      avgStress,
      lockedLiqPct,
      coverageClass,
      coverageConfidence,
      sourceMix: rebuilt.sourceMix,
      balanceMeasuredTvlUsd: m.totalTvlForBalance,
      organicMeasuredTvlUsd: m.totalTvlForOrganic,
      exitRouteObservations: routeObservationResult.observations,
      exitRouteObservationCoverage: routeObservationResult.coverage,
    };
    results.set(id, fullScoreResult);
  }

  // External protocol TVL remains a fraud-observation diagnostic, not a second
  // rewrite of the retained graph. Headline, breakdowns and volume coverage must
  // all describe the same deduped pools after named source admission.
  globalTotalTvl -= netGlobalCurveBaseLpOverlap(seenPoolTvl, globalProtocolTvl, globalChainTvl);
  let globalProtocolOverCapUsd = 0;
  for (const [proto, tvl] of Object.entries(globalProtocolTvl)) {
    const cap = protocolTvlCaps.get(proto);
    if (cap != null && cap > 0 && tvl > cap) {
      globalProtocolOverCapUsd += tvl - cap;
    }
  }

  // Observed volume over the admitted deduped pools, published beside its
  // admitted share of the deduped pool TVL (never a complete total unless
  // every deduped pool was admitted).
  const globalVolume = summarizeRetainedPoolVolume(
    [...seenPoolTvl.values()].map((pool) => ({ reading: pool.reading, tvlUsd: pool.tvl })),
    volumeClock,
  );
  const globalAgg: GlobalAgg = {
    totalTvl: globalTotalTvl,
    totalVol24h: globalVolume.totalVolume24hUsd,
    totalVol7d: globalVolume.totalVolume7dUsd,
    volumeAvailability: globalVolume.volumeAvailability,
    poolCount: globalPoolCount,
    chainCount: globalChains.size,
    protocolTvl: globalProtocolTvl,
    chainTvl: globalChainTvl,
  };

  const boundedPlainAdmissions = boundTelemetryEntries(curveStableswapPlainAdmissions, 32, 8_192);
  return {
    scores: results,
    scoredMetrics,
    globalAgg,
    retainedPoolsByStablecoin,
    tvlStabilityMap,
    measuredTargetInventory,
    diagnostics: {
      protocolTvlQuarantine,
      globalProtocolOverCapUsd: Math.round(globalProtocolOverCapUsd),
      fallbackCounters,
      deadPoolExclusions: summarizeDeadPoolExclusions(deadPoolExclusionsByStablecoin),
      curveStableswapPlainAdmissions: boundedPlainAdmissions,
      curveStableswapPlainAdmissionsOmitted: curveStableswapPlainAdmissions.length - boundedPlainAdmissions.length,
      ...(curveNavRejectionsByStablecoin.size > 0
        ? { curveNavRejectionsByStablecoin }
        : {}),
      routeSelection: routeSelectionDiagnostics,
      measuredTargetFunnel: summarizeMeasuredTargetFunnel(targetFunnelGroups),
      routeRemovalEvidence,
      measuredExecution: {
        join: measuredExecutionJoin,
        inventoryTargetCount,
        shadowInventoryTargetCount,
        targetPublication,
        shadowTargetPublication,
      },
    },
  };
}
