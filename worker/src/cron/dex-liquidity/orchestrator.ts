import { createCronResult, type CronMetadataRecord } from "../../lib/cron-result";
import { z } from "zod";
import { accumulateNativeScoringPools, prepareNativeScoringPools, type NativePoolCandidate } from "./native-scoring-pools";
import { attachFluidSwapStatuses } from "./fluid-swap-status";
import { toErrorMessage } from "@shared/lib/error-utils";
import { logWorkerEventArgs } from "../../lib/structured-log";
import type { CronProgressReporter, CronResult } from "../../lib/cron-logger";
import type { SlotDeadline } from "../../lib/cron-timeouts";
import { WORKER_ACTIVE_STABLECOINS, WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { liquidityTvlBasisEpoch } from "@shared/lib/dex-liquidity-evidence";
import { isDailyDexShadowTargetPublicationSlot } from "@shared/lib/cron-cadences";
import { DEX_LIQUIDITY_STAGE_LEAD_SEC } from "@shared/lib/cron-jobs";
import { LIQUIDITY_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/liquidity-score.generated";
import { getReferenceMarket } from "@shared/lib/reference-market-hours";
import type { CurvePoolEntry, LiquidityFallbackCounters, LiquidityMetrics, LlamaPool } from "./types";
import type { CurveNavQuoteRejectionRecord } from "./scoring-helpers";
import { boundedWindowWait, runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { createD1CostTracker } from "../../lib/d1-cost";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { loadPriceValidationReferences } from "../../lib/price-validation";
import { upsertStagedPools } from "../dex-discovery/persistence";
import {
  DEX_UNREAD_VOLUME_CANDIDATES_KEY,
  DIRECT_POOL_REVIEW_VERSION,
  STAGED_POOL_FRESH_HOURS,
} from "../dex-discovery/types";
import {
  STAGED_WRITEBACK_MIN_REFRESH_GAP_SEC,
} from "./staged-pool-writeback";
import { buildSymbolLookups, classifyPoolType, initLiquidityFallbackCounters } from "./pool-helpers";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { buildChainAddressKey } from "../../lib/dex-liquidity-token-resolution";
import {
  fetchDataSources,
  buildCurveLookups,
  buildKnownPoolAddresses,
  type PrimaryPoolCompactionResult,
} from "./fetch-primary";
import { DEX_PROTOCOL_SOURCE_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { loadAeroPricingCarry, rememberAeroPricingProbeTargets, rememberPricingProbeTargets } from "../measured-execution/persistence";
import { publishDexPriceChallengerSnapshots } from "./challenger-publish";
import {
  assessPoolRejectionCoverage,
  buildPoolRejectionMetadata,
  scopePoolRejections,
  processPoolMetrics,
} from "./process-pools";
import { mergeStagedPools } from "./staging-merge";
import { priceRefreshDeadlines, refreshPoolPrices } from "./price-refresh";
import {
  computeStablecoinScores,
  publishStablecoinScoreTargets,
  computeDexPrices,
  type MeasuredTargetPublicationMode,
} from "./scoring";
import { buildDexLiquidityPublicationGenerationId, persistScores, writeHistoricalSnapshots } from "./persistence";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { BelowFloorReserveMap } from "./constants";
import type { DexApiPool } from "../../lib/dex-api-types";
import { canonicalExitRouteAssetKey, canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { isPreferredDirectApiPool } from "../../lib/dex-api-pool-shaping";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { buildFxReferenceClosureMarks, getClosedReferenceDexValuation } from "../../lib/dex-api-token-pricing";
import { CURVE_CHAINS, CURVE_IDENTITY_OUTAGE_HOLD_MAX_AGE_SEC } from "./constants";
import { loadLatestPublishedDexGenerationSummary } from "./dex-scoring-stage-store";
import { POOL_CHALLENGE_MIN_TVL } from "../../lib/price-depeg-voting-policy";
import { buildDirectApiPoolIdentity } from "../../lib/dex-market-primitives/direct-source-helpers";
import {
  buildAuthoritativeStagedPoolConfirmationIndex,
  filterPrimaryPoolsByAuthoritativeOrcaCensus,
} from "./orchestrator-phases/authoritative";
import {
  buildDexDirectApiFetchers,
  integrateDirectApiLiquidityPhase,
  runDirectApiFetchPhase,
  type DirectApiIntegrationResult,
  type DirectApiPoolCompactionCounts,
} from "./orchestrator-phases/direct-api";
import { fetchSubgraphEnrichmentPhase } from "./orchestrator-phases/subgraph-enrichment";
import { getFallbackTargets } from "./fetch-fallbacks";
import { loadTrackedStablecoinMaps, type TrackedStablecoinMaps } from "./orchestrator-phases/lookups";
import { mergeDexPriceObservationMap } from "./subgraph-helpers";
import {
  buildPoolIdentity,
  buildPrimaryPoolKey,
  clearKnownPoolIdentityIndex,
  countPoolIdentityKeys,
  createKnownPoolIdentityIndex,
  partitionByKnownIdentity,
  registerKnownPoolIdentity,
  type PoolIdentity,
} from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { analyzeDexLiquidityPostScoring } from "./orchestrator-analysis";
import {
  boundDexLiquidityPriceRefreshMetadata,
  buildDexLiquidityCronMetadata,
  dexLiquidityDegradedReason,
  getDexIdentityReadFailures,
  getDexLiquiditySourceQualityReasons,
} from "./orchestrator-metadata";
import {
  buildFluidMeasuredExecutionTargets,
  buildAeroPricingProbeTargets,
  buildPancakeMeasuredExecutionTargets,
  buildSlipstreamMeasuredExecutionTargets,
  buildUniV3DirectMeasuredExecutionTargets,
  createPricingOnlyCapture,
  type PricingOnlyCapture,
} from "../measured-execution/inventory";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { enrichEvmV2ExecutionModels, refreshUsdaV2Price } from "./constant-product-v2";
import { hasTempoPathUsdCandidate, refreshTempoPathUsdPrice } from "./tempo-price";
import { enrichQuoterV2ExecutionTargets } from "./enrich-quoter-v2-targets";
import {
  enrichCurveStableswapRateInputExecutionModels,
  refreshCurveStableswapNgNavPrices,
} from "./curve-stableswap-rates";
import { attachSubgraphUniswapV4ExecutionTargets, enrichUniswapV4ExecutionTargets } from "./uniswap-v4-identity";
import { attachPinnedReviewedExecutionTargets } from "./execution-targets/pinned-reviewed";
import {
  markDexLiquidityScoringStageConsumed,
  persistDexLiquidityScoringStage,
  type LoadedDexLiquidityScoringStage,
} from "./scoring-stage";
import type {
  DexLiquidityPoolState,
  DexLiquidityScoringSourceState,
} from "./scoring-stage-contract";
import { createDexProgressReporter, type DexProgressReporter } from "./orchestrator-progress";
import { acknowledgeDexSourcePagination, type PendingDexSourcePaginationUpdate } from "../../lib/dex-market-primitives/source-pagination-state";
import { boundMeasuredTargetFunnelGroups, boundTelemetryEntries } from "./route-telemetry";
import { consumeDexLiquidityStage, type DexLiquidityStageConsumerOptions, type DexLiquidityStageLifecycle } from "./lifecycle/consume";
import { DEX_D1_COST_EXCLUSIONS } from "./lifecycle/d1-cost";
import type { DexLiquidityStageRecoveryOutcome } from "./lifecycle/recovery";
import { DEX_CURVE_IDENTITY_HOLD_REASON, dexLiquidityStageReadyDeadlineMs } from "./lifecycle/source-slot";

/** Direct sources whose remembered rows count only with the v7.68 value marker, by `pool_type` GLOB. */
const REVIEWED_DIRECT_POOL_TYPES: Readonly<Record<string, string>> = {
  [CIRCUIT_SOURCE.RAYDIUM_API]: "raydium-*",
  [CIRCUIT_SOURCE.AERODROME_SLIPSTREAM_API]: "aerodrome-slipstream-*",
  [CIRCUIT_SOURCE.AERO_SLIPSTREAM_API]: "aero-slipstream-*",
  [CIRCUIT_SOURCE.AERO_BASIC_API]: "aero-[sv][^l]*",
};
const CronMetadataRecordSchema = z.record(z.string(), z.unknown());

export function filterPrimaryPoolsPreferDirectApi(
  pools: LlamaPool[],
  directApiPools: DexApiPool[],
  chainAddressToId?: Map<string, string>,
): {
  filteredPools: LlamaPool[];
  skippedByExactIdentity: number;
  skippedByUniqueDerivedIdentity: number;
  skippedByOptionalWildcardIdentity: number;
} {
  const eligibleDirectApiPools = directApiPools.filter((pool) => isPreferredDirectApiPool(pool));
  const directApiKnown = createKnownPoolIdentityIndex();
  for (const pool of eligibleDirectApiPools) {
    registerKnownPoolIdentity(directApiKnown, buildDirectApiPoolIdentity(pool, chainAddressToId));
  }
  // A value this run had to lower also ends the DefiLlama row of that exact pool,
  // even without volume or below the floor.
  const boundedKeys = new Set(directApiPools.filter((pool) => pool.valueBounded)
    .map((pool) => buildPrimaryPoolKey(pool.chain, pool.poolAddress, pool.source)));
  for (const key of boundedKeys) directApiKnown.exactKeys.add(key);

  const primaryIdentities = pools.map((pool) => {
    const tokenAddrs = pool.underlyingTokens ?? [];
    // buildChainAddressKey lowercases its chain argument, matching the way chainAddressToId
    // is keyed in pool-helpers.ts. Safe to pass pool.chain ("Ethereum" from DL) directly.
    const isStableHint =
      chainAddressToId != null &&
      tokenAddrs.length >= 2 &&
      tokenAddrs.every((addr) => chainAddressToId.has(buildChainAddressKey(pool.chain, addr)));
    return buildPoolIdentity({
      chain: pool.chain,
      protocol: pool.project,
      poolAddressOrId: pool.pool,
      tokenAddresses: tokenAddrs,
      poolType: classifyPoolType(pool.project, pool.poolMeta),
      isStable: pool.stablecoin,
      isStableHint,
    });
  });
  const primaryIdentityCounts = countPoolIdentityKeys(primaryIdentities);

  // An exact match removes the DeFiLlama row only when the direct row credits every
  // coin the DeFiLlama row credits; token lists can differ for one contract.
  const directTokensByKey = new Map(eligibleDirectApiPools.map((pool) => [
    buildPrimaryPoolKey(pool.chain, pool.poolAddress, pool.source),
    new Set(pool.tokens.map((token) => buildChainAddressKey(pool.chain, token.address))),
  ]));
  const partlyCredited: LlamaPool[] = [];

  let skippedByExactIdentity = 0;
  let skippedByUniqueDerivedIdentity = 0;
  let skippedByOptionalWildcardIdentity = 0;
  const filteredPools = partitionByKnownIdentity(
    pools,
    (_pool, index) => primaryIdentities[index]!,
    directApiKnown,
    primaryIdentityCounts,
    {
      exact: (pool) => {
        const poolKey = buildPrimaryPoolKey(pool.chain, pool.pool, pool.project);
        const directTokens = directTokensByKey.get(poolKey);
        const uncredited = (pool.underlyingTokens ?? [])
          .map((token) => buildChainAddressKey(pool.chain, token))
          .some((key) => chainAddressToId?.has(key) && !directTokens?.has(key));
        if (uncredited && !boundedKeys.has(poolKey)) partlyCredited.push(pool);
        else skippedByExactIdentity++;
      },
      derived_unique: () => { skippedByUniqueDerivedIdentity++; },
      derived_optional_wildcard: () => { skippedByOptionalWildcardIdentity++; },
    },
    { allowOptionalWildcard: true },
  );

  filteredPools.push(...partlyCredited);

  clearKnownPoolIdentityIndex(directApiKnown);
  primaryIdentities.length = 0;
  primaryIdentityCounts.derived.clear();
  primaryIdentityCounts.wildcard.clear();

  return {
    filteredPools,
    skippedByExactIdentity,
    skippedByUniqueDerivedIdentity,
    skippedByOptionalWildcardIdentity,
  };
}

async function buildDexLiquidityScoringStageState(
  ctx: DexLiquidityRunContext,
): Promise<{
  scoringSourceState: DexLiquidityScoringSourceState;
  poolState: DexLiquidityPoolState;
  pricingOnlyTargets: DexMeasuredExecutionTarget[];
  evictedPricingOnlyKeys: string[];
  cursorUpdates: PendingDexSourcePaginationUpdate[];
}> {
  const sourceStartedAtMs = Date.now();
  const sourceState = await loadDexLiquiditySourceState(ctx);
  const poolsStartedAtMs = Date.now();
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.sourceLoading = poolsStartedAtMs - sourceStartedAtMs;
  const { poolState, registryWriteback, probePositionUpdates } = await buildDexLiquidityPoolState(ctx, sourceState);
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.poolConstruction = Date.now() - poolsStartedAtMs;
  return {
    scoringSourceState: buildDexLiquidityScoringSourceState(sourceState),
    poolState,
    pricingOnlyTargets: [...sourceState.pricingOnly.targets.values()],
    evictedPricingOnlyKeys: [...sourceState.pricingOnly.evictedKeys],
    // Probe positions rest on this stage's own targets, not on registry memory.
    cursorUpdates: [...(registryWriteback === "durable" ? sourceState.pendingPaginationUpdates : []), ...probePositionUpdates],
  };
}


export async function stageDexLiquidityScoring(
  db: D1Database,
  graphApiKey: string | null,
  signal?: AbortSignal,
  coingeckoApiKey?: string | null,
  chainRpcs?: Map<string, ChainRpcConfig>,
  reportProgress?: CronProgressReporter,
  sourceSlotStartedAt?: number,
  deadline?: SlotDeadline,
  readinessDeadlineMs?: number,
  /** The runner's own stop instant for a leased run; stage recovery is stopped by `deadline` instead. */
  runDeadlineMs?: number,
  dlYieldsDisabled?: boolean,
): Promise<CronResult> {
  const syncStartSec = Math.floor(Date.now() / 1000);
  const d1Cost = createD1CostTracker(db, DEX_D1_COST_EXCLUSIONS);
  db = d1Cost.db;
  const fallbackCounters = initLiquidityFallbackCounters();
  const phaseTimingsMs: DexLiquidityPhaseTimingsMs = {
    sourceLoading: 0,
    poolConstruction: 0,
    stagePersistence: 0,
  };
  const reportDexProgress = createDexProgressReporter(reportProgress, {
    totalStablecoins: WORKER_ACTIVE_STABLECOINS.length,
  });
  const ctx: DexLiquidityRunContext = {
    db,
    graphApiKey,
    signal,
    coingeckoApiKey,
    chainRpcs,
    reportProgress,
    reportDexProgress,
    syncStartSec,
    sourceSlotStartedAt,
    deadline,
    runDeadlineMs,
    dlYieldsDisabled,
    readinessDeadlineMs: readinessDeadlineMs ?? dexLiquidityStageReadyDeadlineMs(sourceSlotStartedAt ?? syncStartSec),
    fallbackCounters,
    phaseTimingsMs,
  };
  const { scoringSourceState, poolState, pricingOnlyTargets, evictedPricingOnlyKeys, cursorUpdates } = await buildDexLiquidityScoringStageState(ctx);
  const itemCount = poolState.metrics.size;
  const persistenceStartedAtMs = Date.now();
  const stored = await persistDexLiquidityScoringStage(
    db,
    {
      sourceSlotStartedAt: sourceSlotStartedAt ?? syncStartSec,
      syncStartSec,
      sourceState: scoringSourceState,
      poolState,
      pricingOnlyTargets,
      evictedPricingOnlyKeys,
      onChunkBatchPersisted: async ({ chunkCount, recordCount, payloadBytes }) => {
        await ctx.reportDexProgress("scoring-stage-persistence", {
          message: "Persisting bounded DEX scoring-stage chunks", providerFamily: "d1", done: recordCount, total: undefined,
          counts: { chunkCount, recordCount, payloadBytes },
        });
      },
    },
    signal,
  );
  phaseTimingsMs.stagePersistence = Date.now() - persistenceStartedAtMs;
  throwIfAborted(signal);
  const cursorPersistence = await acknowledgeDexSourcePagination(db, cursorUpdates);
  const targetEnrichment = boundTelemetryEntries(poolState.targetEnrichment ?? [], 64, 8_192);
  const qualityReasons = getDexLiquiditySourceQualityReasons(scoringSourceState);
  const degradedReason = cursorPersistence.failures.length > 0
    ? "pagination-cursor-acknowledgement-failed"
    : scoringSourceState.criticalSourceFailures.length > 0
      ? `${scoringSourceState.criticalSourceFailures[0]}-unavailable`
      : !scoringSourceState.dlYieldsAvailable
        ? "dl-yields-unavailable"
        : stored.retention.error ? "stage-retention-failed" : null;

  return {
    status: degradedReason == null ? "ok" : "degraded",
    itemCount,
    metadata: JSON.stringify({
      ...(qualityReasons.length > 0 ? { quality: { reasons: qualityReasons } } : {}),
      d1Cost: d1Cost.snapshot(),
      phaseTimingsMs,
      stagedWritebackRows: poolState.stagedWritebackRows ?? null,
      priceRefresh: boundDexLiquidityPriceRefreshMetadata(poolState.priceRefresh),
      generationId: stored.generationId,
      sourceSlotStartedAt: stored.sourceSlotStartedAt,
      syncStartSec,
      registryEvaluation: { evaluatedAtSec: poolState.registryEvaluatedAtSec, basis: "registry-read-consumed" },
      chunkCount: stored.chunkCount,
      recordCount: stored.recordCount,
      payloadBytes: stored.payloadBytes,
      retention: stored.retention,
      cursorPersistence,
      sourceMode: scoringSourceState.sourceMode,
      sourceModeReason: scoringSourceState.sourceModeReason,
      ...(degradedReason != null ? { reason: degradedReason, degradedReason } : {}),
      rowsRead: scoringSourceState.primaryRawPoolCount,
      failedSources: scoringSourceState.failedSources,
      dlProtocolsFailureReason: scoringSourceState.dlProtocolsFailureReason,
      degradedSources: scoringSourceState.degradedSources ?? [],
      poolIdentity: scoringSourceState.poolIdentity,
      ...(scoringSourceState.curveIdentityAttachment ? { curveIdentityAttachment: scoringSourceState.curveIdentityAttachment } : {}),
      uniV3CandidateCarryForward: scoringSourceState.uniV3CandidateCarryForward ?? [],
      uniswapV4CandidateCarryForward: scoringSourceState.uniswapV4CandidateCarryForward ?? [],
      subgraphFailures: scoringSourceState.subgraphFailures ?? [],
      directApiSourceSummary: scoringSourceState.directApiSourceSummary,
      fallbackSignals: scoringSourceState.fallbackSignals,
      ...buildPoolRejectionMetadata(poolState.poolRejections),
      fallbackCounters,
      targetEnrichment,
      targetEnrichmentGroupsOmitted: (poolState.targetEnrichment?.length ?? 0) - targetEnrichment.length,
      graphApiKeyConfigured: poolState.graphApiKeyConfigured ?? null,
    }),
  };
}

const DEX_STAGE_LIFECYCLE: DexLiquidityStageLifecycle = {
  stage: stageDexLiquidityScoring,
  publish: consumeLoadedDexLiquidityScoringStage,
};

export async function consumeDexLiquidityScoringStage(
  db: D1Database,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
  consumerSlotStartedAt?: number,
  options: DexLiquidityStageConsumerOptions = {},
): Promise<CronResult> {
  return consumeDexLiquidityStage(DEX_STAGE_LIFECYCLE, db, signal, reportProgress, consumerSlotStartedAt, options);
}

/**
 * Option F2 (#2260): while Curve `poolsEnriched` exact identity resolution is
 * completely unavailable and the newest accepted same-epoch v11+ generation is
 * strictly under two hours old (and was not itself a Layer-2 outage fallback),
 * hold the existing publication neutrally instead of flapping CryptoSwap effective TVL.
 */
async function resolveCurveIdentityOutageHold(
  db: D1Database,
  staged: LoadedDexLiquidityScoringStage,
  signal?: AbortSignal,
): Promise<{ generationId: string; ageSec: number } | null> {
  if (
    staged.sourceState.sourceMode !== "full" ||
    staged.sourceState.curveIdentityAttachment?.status !== "unavailable" ||
    !(staged.sourceState.curveIdentityAttachment.curvePoolCount > 0) ||
    staged.sourceState.criticalSourceFailures.length > 0
  ) {
    return null;
  }
  try {
    const latest = await loadLatestPublishedDexGenerationSummary(db, signal);
    if (!latest || latest.publishedAt == null || latest.methodologyVersion == null) return null;
    if (latest.curveIdentityStatus === "unavailable") return null;
    const latestVersionNum = Number(latest.methodologyVersion);
    if (
      !Number.isFinite(latestVersionNum) ||
      latestVersionNum < 7.56 ||
      liquidityTvlBasisEpoch(latest.methodologyVersion) !== liquidityTvlBasisEpoch(LIQUIDITY_METHODOLOGY_VERSION)
    ) {
      return null;
    }
    const ageSec = Math.floor(Date.now() / 1000) - latest.publishedAt;
    if (ageSec < 0 || ageSec >= CURVE_IDENTITY_OUTAGE_HOLD_MAX_AGE_SEC) return null;
    return { generationId: latest.generationId, ageSec };
  } catch (error) {
    rethrowIfAborted(error, signal);
    logWorkerEventArgs("handler", "warn", JSON.stringify({
      scope: "dex-liquidity",
      message: "Failed to check latest published generation for Curve identity outage hold; falling through to Layer 2",
      error: toErrorMessage(error),
    }));
    return null;
  }
}

async function consumeLoadedDexLiquidityScoringStage(
  db: D1Database,
  staged: LoadedDexLiquidityScoringStage,
  options: { publishShadowTargets?: boolean; deadline?: SlotDeadline },
  reportProgress: CronProgressReporter | undefined,
  signal: AbortSignal | undefined,
  recovery: DexLiquidityStageRecoveryOutcome | null,
): Promise<CronResult> {
  if (staged.poolState.legacyRejectionScopes) {
    // Preserve the previous publication; never seed sticky unknown coverage from an old header.
    const reason = "pool-rejection-scope-unavailable";
    return createCronResult({ status: "degraded", itemCount: 0, metadata: {
      sourceMode: staged.sourceState.sourceMode, sourceModeReason: staged.sourceState.sourceModeReason,
      reason, sourceSlotStartedAt: staged.sourceSlotStartedAt, sourceState: "ready", acceptedGeneration: null,
      failedSources: staged.sourceState.failedSources, subgraphFailures: staged.sourceState.subgraphFailures,
      ...buildPoolRejectionMetadata(staged.poolState.poolRejections,
        assessPoolRejectionCoverage(staged.poolState.poolRejections, null, new Map())),
      persistence: { generationId: null, skipped: true, skippedReason: reason },
    } as unknown as CronMetadataRecord & { reason: string } });
  }
  const curveIdentityHold = await resolveCurveIdentityOutageHold(db, staged, signal);
  if (curveIdentityHold != null) {
    const reason = DEX_CURVE_IDENTITY_HOLD_REASON;
    const qualityReasons = getDexLiquiditySourceQualityReasons(staged.sourceState);
    return {
      status: "skipped_neutral",
      itemCount: 0,
      metadata: JSON.stringify({
        reason,
        ...(qualityReasons.length > 0 ? { quality: { reasons: qualityReasons } } : {}),
        sourceSlotStartedAt: staged.sourceSlotStartedAt,
        sourceState: "ready",
        sourceMode: staged.sourceState.sourceMode,
        acceptedGeneration: curveIdentityHold.generationId,
        heldGenerationAgeSec: curveIdentityHold.ageSec,
        curveIdentityHoldMaxAgeSec: CURVE_IDENTITY_OUTAGE_HOLD_MAX_AGE_SEC,
        failedSources: staged.sourceState.failedSources,
        degradedSources: staged.sourceState.degradedSources ?? [],
        fallbackMode: [...new Set(staged.sourceState.fallbackSignals)],
        curveIdentityAttachment: staged.sourceState.curveIdentityAttachment,
        poolIdentity: staged.sourceState.poolIdentity,
        ...(recovery != null ? { stageRecovery: recovery } : {}),
        persistence: { generationId: null, skipped: true, skippedReason: reason, publicationStarted: false },
      }),
      productivity: { productive: false, reason },
    };
  }
  const ctx: DexLiquidityRunContext = {
    db,
    graphApiKey: null,
    signal,
    reportProgress,
    reportDexProgress: createDexProgressReporter(reportProgress, {
      totalStablecoins: WORKER_ACTIVE_STABLECOINS.length,
    }),
    syncStartSec: staged.syncStartSec,
    sourceSlotStartedAt: staged.sourceSlotStartedAt,
    deadline: options.deadline,
  };
  const measuredTargetPublicationMode: MeasuredTargetPublicationMode =
    options.publishShadowTargets === true ? "active-and-shadow" : "active";
  const scoreState = await scoreDexLiquidityPoolState(
    ctx,
    staged.sourceState,
    staged.poolState,
    measuredTargetPublicationMode,
  );
  scoreState.diagnostics.measuredTargetFunnel.stageOrigin = recovery == null ? "scheduled" : "recovery";
  const persistenceState = await persistDexLiquidityScoreState(
    ctx,
    staged.sourceState,
    staged.poolState,
    scoreState,
    staged.pricingOnlyTargets,
    staged.evictedPricingOnlyKeys,
  );
  const result = buildDexLiquidityCronResult(
    staged.sourceState,
    staged.poolState,
    scoreState,
    persistenceState,
  );
  // A rejected candidate remains ready for a later attempt. Only an accepted
  // publication closes the source slot; source completion is not publication.
  const acceptedGeneration = persistenceState.persistence.skipped
    ? null : persistenceState.persistence.generationId ?? null;
  if (acceptedGeneration != null) {
    try {
      await markDexLiquidityScoringStageConsumed(db, staged.generationId, Math.floor(Date.now() / 1000), signal);
    } catch (error) {
      logWorkerEventArgs("handler", "warn", JSON.stringify({
        scope: "dex-liquidity",
        message: "Failed to mark scoring stage consumed after publication",
        error: toErrorMessage(error),
      }));
    }
  }
  const publicationMetadata = CronMetadataRecordSchema.parse(JSON.parse(result.metadata ?? "{}") as unknown);
  publicationMetadata.sourceSlotStartedAt = staged.sourceSlotStartedAt;
  publicationMetadata.sourceState = acceptedGeneration == null ? "ready" : "consumed";
  publicationMetadata.acceptedGeneration = acceptedGeneration;
  result.metadata = JSON.stringify(publicationMetadata);
  if (recovery != null) {
    const metadata = CronMetadataRecordSchema.parse(JSON.parse(result.metadata ?? "{}") as unknown);
    metadata.stageRecovery = recovery;
    result.metadata = JSON.stringify(metadata);
  }
  return result;
}

export interface DexLiquidityPhaseTimingsMs {
  sourceLoading: number;
  poolConstruction: number;
  stagePersistence: number;
  directApiMs?: number;
  primarySourcesMs?: number;
  subgraphMs?: number;
  poolMergeMs?: number;
  stagedWritebackMs?: number;
  targetEnrichmentMs?: number;
  evmV2EnrichmentMs?: number;
  curveRatesEnrichmentMs?: number;
  priceRefreshMs?: number;
  nativePriceRefreshMs?: number;
}

export interface DexLiquidityRunContext {
  dlYieldsDisabled?: boolean;
  db: D1Database;
  graphApiKey: string | null;
  syncStartSec: number;
  /** Source-stage slot identity; execution budgets use the event deadline. */
  sourceSlotStartedAt?: number;
  deadline?: SlotDeadline;
  /** Absolute instant the leased runner stops this job. */
  runDeadlineMs?: number;
  readinessDeadlineMs?: number;
  signal?: AbortSignal;
  coingeckoApiKey?: string | null;
  chainRpcs?: Map<string, ChainRpcConfig>;
  reportProgress?: CronProgressReporter;
  reportDexProgress: DexProgressReporter;
  /** Report-only fallback/default counters shared across the run's pool-intake phases. */
  fallbackCounters?: LiquidityFallbackCounters;
  phaseTimingsMs?: DexLiquidityPhaseTimingsMs;
}

type DexLiquidityDataSources = NonNullable<Awaited<ReturnType<typeof fetchDataSources>>>;
type DexLiquidityLookups = ReturnType<typeof buildSymbolLookups>;
type DexLiquiditySubgraphEnrichment = Awaited<ReturnType<typeof fetchSubgraphEnrichmentPhase>>;
type DexLiquidityDirectApiPhase = Awaited<ReturnType<typeof runDirectApiFetchPhase>>;
type DexLiquidityAnalysis = Awaited<ReturnType<typeof analyzeDexLiquidityPostScoring>>;
type DexLiquidityPersistence = NonNullable<Awaited<ReturnType<typeof persistScores>>>;
type DexLiquidityHistoricalSnapshot = NonNullable<Awaited<ReturnType<typeof writeHistoricalSnapshots>>>;

interface DexLiquiditySourceState {
  nativeCandidates: NativePoolCandidate[];
  belowFloorKeys: BelowFloorReserveMap;
  validationReferences: Awaited<ReturnType<typeof loadPriceValidationReferences>>;
  stablecoinPriceById: Awaited<ReturnType<typeof loadTrackedStablecoinMaps>>["stablecoinPriceById"];
  primaryPriceById: TrackedStablecoinMaps["primaryPriceById"];
  stablecoinMcapById: Awaited<ReturnType<typeof loadTrackedStablecoinMaps>>["stablecoinMcapById"];
  stablecoinPriceProvenanceById: TrackedStablecoinMaps["stablecoinPriceProvenanceById"];
  dataSources: DexLiquidityDataSources;
  lookups: DexLiquidityLookups;
  curvePoolMap: Awaited<ReturnType<typeof buildCurveLookups>>["curvePoolMap"];
  curvePoolCandidatesByFingerprint: Awaited<
    ReturnType<typeof buildCurveLookups>
  >["curvePoolCandidatesByFingerprint"];
  curveBelowFloorTwinFingerprints: Awaited<
    ReturnType<typeof buildCurveLookups>
  >["curveBelowFloorTwinFingerprints"];
  curveIncompleteCensusChains: Awaited<
    ReturnType<typeof buildCurveLookups>
  >["curveIncompleteCensusChains"];
  priceObservations: Awaited<ReturnType<typeof buildCurveLookups>>["priceObservations"];
  subgraphEnrichment: DexLiquiditySubgraphEnrichment;
  directApiPhase: DexLiquidityDirectApiPhase;
  pendingPaginationUpdates: PendingDexSourcePaginationUpdate[];
  directApiPools: DexApiPool[];
  aeroPricing: DexLiquidityPoolState["aeroPricing"];
  pancakeMeasuredExecutionTargets: ReturnType<typeof buildPancakeMeasuredExecutionTargets>;
  slipstreamMeasuredExecutionTargets: ReturnType<typeof buildSlipstreamMeasuredExecutionTargets>;
  pricingOnly: PricingOnlyCapture;
  primaryPoolCounts: Pick<PrimaryPoolCompactionResult, "pools" | "rawPoolCount" | "retainedPoolCount">;
  directApiPoolCounts: DirectApiPoolCompactionCounts;
  authoritativeConfirmation: ReturnType<typeof buildAuthoritativeStagedPoolConfirmationIndex>;
  failedSources: string[];
  criticalSourceFailures: string[];
  fallbackSignals: string[];
}

interface DexLiquidityScoreState {
  scoreResults: Awaited<ReturnType<typeof computeStablecoinScores>>["scores"];
  scoredMetrics: Map<string, LiquidityMetrics>;
  globalAgg: Awaited<ReturnType<typeof computeStablecoinScores>>["globalAgg"];
  retainedPoolsByStablecoin: Map<string, LiquidityMetrics["topPools"]>;
  tvlStabilityMap: Map<string, number>;
  diagnostics: Awaited<ReturnType<typeof computeStablecoinScores>>["diagnostics"];
  measuredTargetInventory: Awaited<ReturnType<typeof computeStablecoinScores>>["measuredTargetInventory"];
  analysis: DexLiquidityAnalysis;
}

interface DexLiquidityPersistenceState {
  persistence: DexLiquidityPersistence;
  challengerPublication: Awaited<ReturnType<typeof publishDexPriceChallengerSnapshots>>;
  pricingCatalog?: string;
  pricingCarryRead?: string;
  dexPriceDiagnostics: Awaited<ReturnType<typeof computeDexPrices>>;
  historicalSnapshot: DexLiquidityHistoricalSnapshot;
}

function liquiditySourceMode(dataSources: DexLiquidityDataSources): DexLiquidityScoringSourceState["sourceMode"] {
  return dataSources.dlYieldsAvailable ? "full"
    : dataSources.dlYieldsFailureReason === "disabled" ? "direct-only" : "yields-absent";
}

function buildDexLiquidityScoringSourceState(
  sourceState: DexLiquiditySourceState,
): DexLiquidityScoringSourceState {
  const curveIdentityAttachment = sourceState.dataSources.curveIdentityAttachment;
  return {
    validationReferences: sourceState.validationReferences,
    stablecoinPriceById: sourceState.stablecoinPriceById,
    primaryPriceById: sourceState.primaryPriceById,
    stablecoinMcapById: sourceState.stablecoinMcapById,
    protocolTvlCaps: sourceState.dataSources.protocolTvlCaps,
    priceObservations: sourceState.priceObservations,
    sourceMode: liquiditySourceMode(sourceState.dataSources),
    sourceModeReason: sourceState.dataSources.dlYieldsFailureReason,
    dlYieldsAvailable: sourceState.dataSources.dlYieldsAvailable,
    dlProtocolsAvailable: sourceState.dataSources.dlProtocolsAvailable,
    dlProtocolsFailureReason: sourceState.dataSources.dlProtocolsFailureReason,
    primaryRawPoolCount: sourceState.primaryPoolCounts.rawPoolCount,
    failedSources: sourceState.failedSources,
    criticalSourceFailures: sourceState.criticalSourceFailures,
    fallbackSignals: sourceState.fallbackSignals,
    degradedSources: [
      ...sourceState.directApiPhase.degradedSources,
      ...sourceState.dataSources.curveFailedChains.map(
        (chain) => `${CIRCUIT_SOURCE.CURVE_LIQUIDITY_API}:${chain}`,
      ),
      ...getDexIdentityReadFailures(sourceState.dataSources),
    ],
    poolIdentity: sourceState.dataSources.poolIdentity,
    ...(curveIdentityAttachment ? { curveIdentityAttachment } : {}),
    uniV3CandidateCarryForward: sourceState.subgraphEnrichment.uniV3CandidateCarryForward,
    uniswapV4CandidateCarryForward: sourceState.subgraphEnrichment.uniswapV4CandidateCarryForward,
    subgraphFailures: sourceState.subgraphEnrichment.subgraphFailures,
    directApiSourceSummary: {
      circuitEvents: sourceState.directApiPhase.circuitEvents,
      sourceWarnings: sourceState.directApiPhase.sourceWarnings,
      pagination: sourceState.directApiPhase.results.flatMap((entry) =>
        entry.result.pagination ? [{ source: entry.circuitKey, ...entry.result.pagination }] : [],
      ),
    },
  };
}

function getPersistenceSkipReason([source]: string[]): string | null {
  return source ? `${source}-unavailable` : null;
}

/**
 * A failed or partial direct source normally falls back on its remembered rows. Until it has
 * written one with the v7.68 value marker those rows are all rejected, so the
 * failure would publish the coverage loss as liquidity. The accepted generation
 * stands instead, for as long as the old rows would still count in full.
 */
async function hasOnlyUnvaluedDirectRows(db: D1Database, source: string, nowSec: number): Promise<boolean> {
  const poolTypes = REVIEWED_DIRECT_POOL_TYPES[source];
  if (!poolTypes) return false;
  const rows = await db.prepare(
    `SELECT COUNT(*) AS remembered, COALESCE(SUM(instr(raw_json, ?) > 0), 0) AS valued
       FROM dex_pool_registry WHERE source = 'direct_api' AND pool_type GLOB ? AND refreshed_at >= ?`,
  ).bind(DIRECT_POOL_REVIEW_VERSION, poolTypes, nowSec - STAGED_POOL_FRESH_HOURS * 3600)
    .first<{ remembered: number; valued: number }>();
  return rows != null && rows.remembered > 0 && rows.valued === 0;
}

function logDirectApiSourceSummary(
  integration: DirectApiIntegrationResult,
  circuitEvents: DexLiquidityDirectApiPhase["circuitEvents"],
): void {
  if (
    Object.keys(integration.acceptedByProtocolChain).length === 0 &&
    Object.keys(integration.excludedByReason).length === 0 &&
    circuitEvents.length === 0
  ) {
    return;
  }

  logWorkerEventArgs("handler", "info",
    `[dex-liquidity] direct-api source summary ${JSON.stringify({
      acceptedByProtocolChain: integration.acceptedByProtocolChain,
      excludedByReason: integration.excludedByReason,
      circuitEvents,
    })}`,
  );
}

async function loadDexLiquiditySourceState(ctx: DexLiquidityRunContext): Promise<DexLiquiditySourceState> {
  const failedSources: string[] = [];
  const criticalSourceFailures: string[] = [];
  const fallbackSignals: string[] = [];
  logWorkerEventArgs("handler", "info", `[dex-liquidity] Starting sync`);
  throwIfAborted(ctx.signal);
  await ctx.reportDexProgress("source-loading", {
    message: "Loading DEX liquidity source references", providerFamily: "dex-liquidity",
    counts: { activeStablecoins: WORKER_ACTIVE_STABLECOINS.length },
  });

  const [validationReferences, trackedMaps] = await Promise.all([
    loadPriceValidationReferences(ctx.db),
    loadTrackedStablecoinMaps(ctx.db, ctx.syncStartSec),
  ]);
  const { stablecoinPriceById, primaryPriceById, stablecoinMcapById, stablecoinPriceProvenanceById } = trackedMaps;
  // Closed-session basis for non-USD assets without an independent market mark (Liquidity v7.73).
  const fxClosureMarks = buildFxReferenceClosureMarks(
    stablecoinPriceById, validationReferences, ctx.syncStartSec, WORKER_ACTIVE_STABLECOINS.map(({ id }) => id), primaryPriceById,
  );
  Object.assign(stablecoinPriceById, {
    closureValuationRejectedAssetIds: new Set<string>(),
    ...(fxClosureMarks.size > 0 ? { marketMarks: new Map([...(stablecoinPriceById.marketMarks ?? []), ...fxClosureMarks]) } : {}),
  });
  const lookups = buildSymbolLookups();

  const directApiFetchers = buildDexDirectApiFetchers({
    // Yields availability is learned later. The scoring pass applies the final mode.
    mode: ctx.dlYieldsDisabled ? "direct-only" : "full",
    db: ctx.db,
    graphApiKey: ctx.graphApiKey,
    chainAddressToId: lookups.chainAddressToId,
    symbolToChainScopedIds: lookups.symbolToChainScopedIds,
    stablecoinPriceById,
    chainRpcs: ctx.chainRpcs,
    fallbackCounters: ctx.fallbackCounters,
  });
  await ctx.reportDexProgress("direct-api-fetch", {
    message: "Fetching protocol-native DEX liquidity", providerFamily: "protocol-native-dex", total: directApiFetchers.length,
    metadata: { providerFamilies: directApiFetchers.map((fetcher) => fetcher.normalizedProtocol) },
    counts: { sourceFamilies: directApiFetchers.length },
  });
  const directApiStartedAtMs = Date.now();
  // The stage job may stop before its slot does; a wait past either is wasted.
  const directApiPhase = await runDirectApiFetchPhase(
    ctx.db, directApiFetchers, lookups, ctx.signal, boundedWindowWait(ctx.runDeadlineMs, ctx.deadline?.platformDeadlineMs),
  );
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.directApiMs = Date.now() - directApiStartedAtMs;
  const pendingPaginationUpdates = directApiPhase.results.flatMap((entry) => entry.result.pendingPaginationUpdates ?? []);
  const authoritativeConfirmation = buildAuthoritativeStagedPoolConfirmationIndex(directApiPhase.results);
  await ctx.reportDexProgress("direct-api-fetch-complete", {
    message: "Completed protocol-native DEX liquidity fetch", providerFamily: "protocol-native-dex",
    done: directApiPhase.results.length, total: directApiFetchers.length,
    metadata: {
      providerFamilies: directApiPhase.results.map((entry) => entry.normalizedProtocol),
      failedSources: directApiPhase.failedSources,
      fallbackSignals: directApiPhase.fallbackSignals,
      sourceWarnings: directApiPhase.sourceWarnings,
    },
    counts: {
      sourceFamilies: directApiFetchers.length, directApiPools: directApiPhase.counts.rawPoolCount,
      directApiPoolsRetained: directApiPhase.counts.retainedPoolCount, directApiPoolsSkippedInvalidUnits: directApiPhase.counts.skippedInvalidUnitCount,
      directApiPoolsSkippedUntracked: directApiPhase.counts.skippedUntrackedCount, circuitEvents: directApiPhase.circuitEvents.length,
    },
  });

  const directTargetInput = {
    pools: directApiPhase.measuredExecutionPools,
    chainAddressToId: lookups.chainAddressToId,
    symbolToChainScopedIds: lookups.symbolToChainScopedIds,
    validationReferences,
    stablecoinPriceById,
    capturedAt: ctx.syncStartSec,
  };
  const aeroSource = CIRCUIT_SOURCE.AERO_SLIPSTREAM_API;
  const aeroFailures = [...directApiPhase.failedSources, ...directApiPhase.degradedSources];
  const aeroWhole = aeroFailures.includes(aeroSource);
  const aeroDegradedChains = new Set(aeroFailures.filter(k => k.startsWith(aeroSource + ":")).map(k => k.slice(aeroSource.length + 1)));
  const builtPricing = buildAeroPricingProbeTargets({
    pools: directApiPhase.pools, chainAddressToId: lookups.chainAddressToId,
    primaryPriceById, stablecoinPriceById, nowSec: Math.floor(Date.now() / 1000),
  });
  const observedCandidates = [...new Set([
    ...builtPricing.observedPoolIds,
    ...(directApiPhase.confirmedPricingOnlyInvalidations ?? []).flatMap(inv =>
      inv.source === "aero-slipstream" ? [canonicalExitRouteAssetKey(inv.chain, inv.poolAddress)] : []),
  ])];
  const aeroPricing = {
    targets: builtPricing.targets,
    observedPoolIds: aeroWhole ? observedCandidates
      : aeroDegradedChains.size ? observedCandidates.filter(id => aeroDegradedChains.has(id.split(":", 1)[0]!)) : [],
  };
  const pancakeMeasuredExecutionTargets = buildPancakeMeasuredExecutionTargets(directTargetInput);
  const slipstreamMeasuredExecutionTargets = buildSlipstreamMeasuredExecutionTargets(directTargetInput);
  const uniswapV3BscShadowTargets = buildUniV3DirectMeasuredExecutionTargets(directTargetInput);
  const pricingOnly = createPricingOnlyCapture({
    trustedPriceById: stablecoinPriceById,
    pricingOnlySizingPriceById: primaryPriceById,
    chainAddressToId: lookups.chainAddressToId,
  });
  for (const invalidation of directApiPhase.confirmedPricingOnlyInvalidations ?? []) {
    pricingOnly.evictDirectInvalidation(invalidation);
  }
  for (const pool of directTargetInput.pools) {
    pricingOnly.evictDirectSubFloorPool(pool);
  }
  const valueBoundedPoolIds = new Set(
    directTargetInput.pools
      .filter((pool) => pool.valueBounded)
      .map((pool) => canonicalExitRouteAssetKey(pool.chain, pool.poolAddress)),
  );
  for (const target of [
    ...pricingOnly.buildFromPools(buildPancakeMeasuredExecutionTargets, directTargetInput).values(),
    ...pricingOnly.buildFromPools(buildSlipstreamMeasuredExecutionTargets, directTargetInput).values(),
    ...pricingOnly.buildFromPools(buildUniV3DirectMeasuredExecutionTargets, directTargetInput).values(),
  ]) pricingOnly.add(target, target.retainedTvlUsd, { authoritative: !valueBoundedPoolIds.has(target.poolId) });
  const fluidDirectResult = directApiPhase.results.find((entry) => entry.normalizedProtocol === "fluid")?.result;
  const fluidMeasuredExecutionTargets = buildFluidMeasuredExecutionTargets({
    ...directTargetInput,
    fluidSwapStatuses: fluidDirectResult?.fluidSwapStatuses,
    fluidTokenMetaByPool: fluidDirectResult?.fluidTokenMetaByPool,
  });
  // The scoring-stage contract predates direct Uniswap and Fluid targets and
  // names this generic EVM target accumulator after its first direct CL source.
  // Target adapter identity remains explicit, and the registry routes shadow
  // cohorts into the separate shadow generation.
  for (const [key, target] of uniswapV3BscShadowTargets) {
    slipstreamMeasuredExecutionTargets.set(key, target);
  }
  uniswapV3BscShadowTargets.clear();
  for (const [key, target] of fluidMeasuredExecutionTargets) {
    slipstreamMeasuredExecutionTargets.set(key, target);
  }
  fluidMeasuredExecutionTargets.clear();

  // Keep the compact direct pool list needed for preference and integration,
  // but release provider-owned graphs before loading the larger primary sources.
  directApiPhase.measuredExecutionPools.length = 0;
  if (directApiPhase.confirmedPricingOnlyInvalidations) directApiPhase.confirmedPricingOnlyInvalidations.length = 0;
  for (const entry of directApiPhase.results) {
    entry.result.pools = [];
    entry.result.confirmedPricingOnlyInvalidations = undefined;
    entry.authoritativeExactPoolKeys?.clear();
    delete entry.authoritativeExactPoolKeys;
    entry.measuredExecutionPools = [];
    entry.confirmedPricingOnlyInvalidations = undefined;
  }
  directApiFetchers.length = 0;

  const primarySourcesStartedAtMs = Date.now();
  const dataSources = await fetchDataSources(ctx.graphApiKey, ctx.db, lookups, ctx.signal, ctx.dlYieldsDisabled);
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.primarySourcesMs = Date.now() - primarySourcesStartedAtMs;
  await ctx.reportDexProgress("primary-sources-loaded", {
    message: "Loaded DefiLlama and Curve liquidity sources", providerFamily: "defillama",
    done: dataSources.rawPoolCount, total: Math.max(dataSources.rawPoolCount, WORKER_ACTIVE_STABLECOINS.length),
    metadata: {
      dlYieldsAvailable: dataSources.dlYieldsAvailable,
      dlProtocolsAvailable: dataSources.dlProtocolsAvailable,
      curveBulkReads: dataSources.curvePayloads.flatMap((payload, index) => {
        if (payload?.readStartedAtSec == null) return [];
        const { readStartedAtSec } = payload;
        const generationMs = payload.generatedTimeMs;
        return [{
          chain: CURVE_CHAINS[index],
          readStartedAtSec,
          cacheGeneratedAtSec: typeof generationMs === "number" && Number.isSafeInteger(generationMs) &&
            generationMs > 0 && Math.floor(generationMs / 1000) <= Math.floor(Date.now() / 1000)
            ? Math.floor(generationMs / 1000) : null,
        }];
      }),
    },
    counts: {
      defillamaPools: dataSources.rawPoolCount, curvePayloads: dataSources.curvePayloads.filter((payload) => payload != null).length,
      dexProjects: dataSources.dexProjects.size,
    },
  });
  if (!dataSources.dlYieldsAvailable) {
    logWorkerEventArgs("handler", "info", "[dex-liquidity] DL yields unavailable — pool coverage may be reduced");
    failedSources.push("defillama-yields");
    fallbackSignals.push("dl-yields-unavailable");
  }
  if (!dataSources.dlProtocolsAvailable) {
    failedSources.push("defillama-protocols");
    criticalSourceFailures.push("defillama-protocols");
    fallbackSignals.push("dl-protocols-unavailable");
  }
  if (dataSources.curveIdentityAttachment?.status === "unavailable") {
    fallbackSignals.push("curve-identity-unavailable");
  } else if (dataSources.curveIdentityAttachment?.status === "partial") {
    fallbackSignals.push("curve-identity-partial");
  }

  const primaryPoolCounts: DexLiquiditySourceState["primaryPoolCounts"] = {
    pools: dataSources.pools,
    rawPoolCount: dataSources.rawPoolCount,
    retainedPoolCount: dataSources.pools.length,
  };
  const {
    curvePoolMap,
    curvePoolCandidatesByFingerprint,
    curveBelowFloorTwinFingerprints,
    curveIncompleteCensusChains,
    priceObservations,
    nativeCandidates: curveCandidates,
    belowFloorKeys: curveBelowFloorKeys,
  } = await buildCurveLookups(
    dataSources.curvePayloads,
    lookups.symbolToIds,
    lookups.symbolToChainScopedIds,
    lookups.chainAddressToId,
    validationReferences,
  );
  // Downstream phases use only the derived maps, so release the raw response trees now.
  dataSources.curvePayloads.length = 0;

  await ctx.reportDexProgress("subgraph-enrichment", {
    message: "Fetching subgraph liquidity enrichment", providerFamily: "subgraph", total: 2,
    metadata: { providerFamilies: ["uniswap-v3", "uniswap-v4"] },
    counts: { subgraphFamilies: 2 },
  });
  const uniswapV4ExactPoolIdsByChain = new Map<string, string[]>();
  const retainedV4Keys = new Set<string>();
  const retainV4Identity = (identity: PoolIdentity) => {
    const key = identity.exactPoolKey;
    if (!key || retainedV4Keys.has(key)) return;
    const match = key.match(/^([^:]+):(0x[a-f0-9]{64})$/);
    if (!match) return;
    retainedV4Keys.add(key);
    const ids = uniswapV4ExactPoolIdsByChain.get(match[1]!) ?? [];
    ids.push(match[2]!);
    uniswapV4ExactPoolIdsByChain.set(match[1]!, ids);
  };
  for (const pool of dataSources.pools) {
    if (normalizeProtocol(pool.project) !== "uniswap-v4") continue;
    retainV4Identity(buildPoolIdentity({
      chain: pool.chain, protocol: pool.project, poolAddressOrId: pool.pool,
      tokenAddresses: pool.underlyingTokens ?? [],
    }));
  }
  for (const pool of directApiPhase.pools) {
    if (normalizeProtocol(pool.source) !== "uniswap-v4") continue;
    retainV4Identity(buildDirectApiPoolIdentity(pool, lookups.chainAddressToId));
  }
  const subgraphStartedAtMs = Date.now();
  const subgraphEnrichment = await fetchSubgraphEnrichmentPhase({
    db: ctx.db,
    nowSec: ctx.syncStartSec,
    graphApiKey: ctx.graphApiKey,
    symbolToChainScopedIds: lookups.symbolToChainScopedIds,
    chainAddressToId: lookups.chainAddressToId,
    uniswapV4ExactPoolIdsByChain,
    signal: ctx.signal,
    validationReferences,
  });
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.subgraphMs = Date.now() - subgraphStartedAtMs;
  failedSources.push(...subgraphEnrichment.failedSources);
  const subgraphFamilies = ["univ3-subgraph", "uniswap-v4-subgraph"];
  const failedSubgraphFamilyCount = subgraphFamilies.filter((family) =>
    subgraphEnrichment.failedSources.some(
      (source) => source === family || source.startsWith(`${family}:`),
    ),
  ).length;
  await ctx.reportDexProgress("subgraph-enrichment-complete", {
    message: "Completed subgraph enrichment", providerFamily: "subgraph",
    done: subgraphFamilies.length - failedSubgraphFamilyCount, total: subgraphFamilies.length,
    metadata: {
      providerFamilies: ["uniswap-v3", "uniswap-v4"],
      failedSources: subgraphEnrichment.failedSources,
      uniV3CandidateCarryForward: subgraphEnrichment.uniV3CandidateCarryForward,
      uniswapV4CandidateCarryForward: subgraphEnrichment.uniswapV4CandidateCarryForward,
      subgraphFailures: subgraphEnrichment.subgraphFailures,
    },
    counts: {
      uniV3PriceObservations: subgraphEnrichment.uniV3PriceObs.size, uniswapV4ExecutionCandidateKeys: subgraphEnrichment.uniswapV4ExecutionCandidates.size,
    },
  });

  // Preserve the established primary/subgraph/direct diagnostic ordering even
  // though direct sources now execute first to bound peak memory.
  failedSources.push(...directApiPhase.failedSources);
  // A chain-scoped partial (`aero-slipstream-api:elysium`) is still its source's partial.
  const incompleteDirectSources = new Set(
    [...directApiPhase.failedSources, ...directApiPhase.degradedSources].map((source) => source.split(":", 1)[0]!),
  );
  for (const source of incompleteDirectSources) {
    if (await hasOnlyUnvaluedDirectRows(ctx.db, source, ctx.syncStartSec)) criticalSourceFailures.push(source);
  }
  fallbackSignals.push(...directApiPhase.fallbackSignals);

  mergeDexPriceObservationMap(priceObservations, subgraphEnrichment.uniV3PriceObs);
  logWorkerEventArgs("handler", "info", `[dex-liquidity] Total: ${priceObservations.size} coins with price observations across all sources`);

  // Snapshot reconciliation mutates only the execution maps. Keep fresh census
  // candidates separate, and leave the live Yields comparison graph unchanged.
  const nativeCandidates = dataSources.dlYieldsAvailable ? [] : [
    ...curveCandidates ?? [], ...subgraphEnrichment.nativeCandidates ?? [],
  ];
  subgraphEnrichment.nativeCandidates = [];
  return {
    nativeCandidates,
    belowFloorKeys: curveBelowFloorKeys ?? new Map<string, number>(),
    validationReferences,
    stablecoinPriceById,
    primaryPriceById,
    stablecoinMcapById,
    stablecoinPriceProvenanceById,
    dataSources,
    lookups,
    curvePoolMap,
    curvePoolCandidatesByFingerprint,
    curveBelowFloorTwinFingerprints,
    curveIncompleteCensusChains,
    priceObservations,
    subgraphEnrichment,
    directApiPhase,
    pendingPaginationUpdates,
    directApiPools: directApiPhase.pools,
    aeroPricing,
    pancakeMeasuredExecutionTargets,
    slipstreamMeasuredExecutionTargets,
    pricingOnly,
    primaryPoolCounts,
    directApiPoolCounts: directApiPhase.counts,
    authoritativeConfirmation,
    failedSources,
    criticalSourceFailures,
    fallbackSignals,
  };
}

async function buildDexLiquidityPoolState(
  ctx: DexLiquidityRunContext,
  sourceState: DexLiquiditySourceState,
): Promise<{
  poolState: DexLiquidityPoolState;
  registryWriteback: "durable" | "failed";
  probePositionUpdates: PendingDexSourcePaginationUpdate[];
}> {
  const poolMergeStartedAtMs = Date.now();
  await ctx.reportDexProgress("pool-processing", {
    message: "Merging primary, staged, direct, and fallback pools", providerFamily: "dex-liquidity",
    total: sourceState.primaryPoolCounts.rawPoolCount + sourceState.directApiPoolCounts.rawPoolCount,
    counts: {
      primaryPools: sourceState.primaryPoolCounts.rawPoolCount, primaryPoolsRetained: sourceState.primaryPoolCounts.retainedPoolCount,
      directApiPools: sourceState.directApiPoolCounts.rawPoolCount, directApiPoolsRetained: sourceState.directApiPoolCounts.retainedPoolCount,
    },
  });
  const primaryPreference = filterPrimaryPoolsPreferDirectApi(
    sourceState.dataSources.pools,
    sourceState.directApiPools,
    sourceState.lookups.chainAddressToId,
  );
  let preferredPrimaryPools = primaryPreference.filteredPools;
  const {
    skippedByExactIdentity: primarySkippedByDirectApiExactIdentity,
    skippedByUniqueDerivedIdentity: primarySkippedByDirectApiDerivedIdentity,
    skippedByOptionalWildcardIdentity: primarySkippedByDirectApiWildcardIdentity,
  } = primaryPreference;
  if (
    primarySkippedByDirectApiExactIdentity > 0 ||
    primarySkippedByDirectApiDerivedIdentity > 0 ||
    primarySkippedByDirectApiWildcardIdentity > 0
  ) {
    logWorkerEventArgs("handler", "info",
      `[dex-liquidity] Preferred direct API over DL for ${primarySkippedByDirectApiExactIdentity} exact matches and ` +
        `${primarySkippedByDirectApiDerivedIdentity} unique derived matches and ` +
        `${primarySkippedByDirectApiWildcardIdentity} optional wildcard matches`,
    );
  }
  const confirmedOrcaKeys = sourceState.authoritativeConfirmation.confirmedExactKeysByProtocol.get("orca");
  if (
    sourceState.authoritativeConfirmation.enforcedChainsByProtocol.get("orca")?.has("solana") &&
    confirmedOrcaKeys &&
    confirmedOrcaKeys.size > 0
  ) {
    let freshPositiveCgOnchainPoolKeys: Set<string> | null = null;
    try {
      const freshCgRows = await runWithOverloadRetry(
        () =>
          ctx.db
            .prepare(
              `SELECT DISTINCT pool_id FROM dex_pool_registry
                WHERE source = 'cg_onchain' AND chain = 'solana' AND volume_24h > 0 AND refreshed_at >= ?`,
            )
            .bind(ctx.syncStartSec - STAGED_POOL_FRESH_HOURS * 3600)
            .all<{ pool_id: string }>(),
        3,
        ctx.signal,
      );
      freshPositiveCgOnchainPoolKeys = new Set(
        (freshCgRows.results ?? []).map((row) => canonicalExitRouteScopedKey("solana", row.pool_id)),
      );
    } catch (error) {
      rethrowIfAborted(error, ctx.signal);
      logWorkerEventArgs("handler", "warn", JSON.stringify({
        scope: "dex-liquidity",
        message: "Failed to query fresh positive Solana cg_onchain pools for DL Orca census veto; skipping DL Orca veto",
        error: toErrorMessage(error),
      }));
    }
    if (freshPositiveCgOnchainPoolKeys != null) {
      const orcaCensusFilter = filterPrimaryPoolsByAuthoritativeOrcaCensus(
        preferredPrimaryPools,
        confirmedOrcaKeys,
        freshPositiveCgOnchainPoolKeys,
      );
      preferredPrimaryPools = orcaCensusFilter.filteredPools;
      if (orcaCensusFilter.skippedCount > 0) {
        logWorkerEventArgs("handler", "info",
          `[dex-liquidity] Vetoed ${orcaCensusFilter.skippedCount} unconfirmed DL Orca Solana pool(s) via exhaustive Orca census`,
        );
      }
    }
  }
  const knownPoolIndex = buildKnownPoolAddresses(
    preferredPrimaryPools,
    sourceState.dataSources.dexProjects,
    sourceState.dataSources.dlYieldsAvailable ? sourceState.curvePoolMap : new Map<string, CurvePoolEntry>(),
    sourceState.dataSources.dlYieldsAvailable ? sourceState.subgraphEnrichment.uniV3PoolFees : new Map<string, number>(),
  );

  const { metrics, rejections, concentratedFeeTiers } = processPoolMetrics({
    pools: preferredPrimaryPools,
    dexProjects: sourceState.dataSources.dexProjects,
    symbolToChainScopedIds: sourceState.lookups.symbolToChainScopedIds,
    chainAddressToId: sourceState.lookups.chainAddressToId,
    curvePoolMap: sourceState.curvePoolMap,
    uniV3PoolFees: sourceState.subgraphEnrichment.uniV3PoolFees,
    uniV3SymbolFees: sourceState.subgraphEnrichment.uniV3SymbolFees,
    uniV3ExecutionCandidates:
      sourceState.subgraphEnrichment.uniV3ExecutionCandidates,
    stablecoinPriceById: sourceState.stablecoinPriceById,
    measuredTargetCapturedAt: ctx.syncStartSec,
    volumeObservedAtSec: ctx.syncStartSec,
    validationReferences: sourceState.validationReferences,
    curvePoolCandidatesByFingerprint:
      sourceState.curvePoolCandidatesByFingerprint,
    curveBelowFloorTwinFingerprints:
      sourceState.curveBelowFloorTwinFingerprints,
    curveIncompleteCensusChains: sourceState.curveIncompleteCensusChains,
    uniswapV4ExecutionCandidates:
      sourceState.subgraphEnrichment.uniswapV4ExecutionCandidates,
    fallbackCounters: ctx.fallbackCounters,
    pricingOnly: sourceState.pricingOnly,
  });
  const { belowFloorKeys } = sourceState;
  const mode = liquiditySourceMode(sourceState.dataSources);
  let nativeAccepted: Record<string, number> = {};
  if (sourceState.nativeCandidates.length) {
    // Optional reads drain after all source families and share one wall-clock
    // allowance, preserving the existing tail for refresh, Tempo and persistence.
    const deadlineMs = Math.min(ctx.runDeadlineMs ?? Infinity,
      priceRefreshDeadlines(ctx.readinessDeadlineMs, ctx.deadline).refresh - 45_000);
    const pools = await prepareNativeScoringPools({
      candidates: sourceState.nativeCandidates, db: ctx.db, chainAddressToId: sourceState.lookups.chainAddressToId,
      stablecoinPriceById: sourceState.stablecoinPriceById, signal: ctx.signal,
      deadlineMs, graphApiKey: ctx.graphApiKey, belowFloorKeys,
    });
    sourceState.nativeCandidates = [];
    nativeAccepted = accumulateNativeScoringPools({
      pools, metrics, known: knownPoolIndex, fees: concentratedFeeTiers,
      chainAddressToId: sourceState.lookups.chainAddressToId,
      symbolToChainScopedIds: sourceState.lookups.symbolToChainScopedIds,
      stablecoinPriceById: sourceState.stablecoinPriceById,
      measuredTargetCapturedAt: ctx.syncStartSec, validationReferences: sourceState.validationReferences,
      pricingOnly: sourceState.pricingOnly, fallbackCounters: ctx.fallbackCounters,
    });
  }
  const poolRejections = scopePoolRejections(
    [...sourceState.dataSources.poolRejections, ...rejections], sourceState.dataSources.dexProjects,
    sourceState.dataSources.nonDexProjects,
  );

  // Primary pools and display-only enrichment maps have been projected into
  // metrics and the identity index. Keep only the exact target candidates
  // through direct-pool integration, then release them below.
  preferredPrimaryPools = [];
  primaryPreference.filteredPools = [];
  sourceState.dataSources.pools = [];
  sourceState.primaryPoolCounts.pools = [];
  sourceState.dataSources.dexProjects = new Set();
  sourceState.curvePoolMap = new Map();
  sourceState.curvePoolCandidatesByFingerprint = new Map();
  sourceState.curveBelowFloorTwinFingerprints = new Set();
  sourceState.curveIncompleteCensusChains = new Set();
  sourceState.subgraphEnrichment.uniV3PoolFees = new Map();
  sourceState.subgraphEnrichment.uniV3SymbolFees = new Map();
  sourceState.subgraphEnrichment.uniV3PriceObs = new Map();

  const directApiIntegration = await integrateDirectApiLiquidityPhase({
    db: ctx.db,
    directApiPools: sourceState.directApiPools,
    belowFloorKeys,
    knownPoolIndex,
    contractMetaByChainAddress: sourceState.lookups.contractMetaByChainAddress,
    metrics,
    priceObservations: sourceState.priceObservations,
    chainAddressToId: sourceState.lookups.chainAddressToId,
    symbolToChainScopedIds: sourceState.lookups.symbolToChainScopedIds,
    symbolToIds: sourceState.lookups.symbolToIds,
    validationReferences: sourceState.validationReferences,
    stablecoinPriceById: sourceState.stablecoinPriceById,
    executionTargetContext: {
      uniV3ExecutionCandidates:
        sourceState.subgraphEnrichment.uniV3ExecutionCandidates,
      uniswapV4ExecutionCandidates:
        sourceState.subgraphEnrichment.uniswapV4ExecutionCandidates,
      measuredTargetCapturedAt: ctx.syncStartSec,
      contractMetaByChainAddress:
        sourceState.lookups.contractMetaByChainAddress,
    },
    preprocessedPoolCounts: sourceState.directApiPoolCounts,
    attemptedProtocolChains: sourceState.directApiPhase.attemptedProtocolChains,
    fallbackCounters: ctx.fallbackCounters,
    volumeObservedAtSec: ctx.syncStartSec,
  });
  for (const [key, count] of Object.entries(nativeAccepted)) {
    const counts = directApiIntegration.acceptedByProtocolChain;
    counts[key] = (counts[key] ?? 0) + count;
  }
  logDirectApiSourceSummary(directApiIntegration, sourceState.directApiPhase.circuitEvents);

  // The compact direct pool list is no longer needed after integration.
  // Keep uniswapV4ExecutionCandidates until staged V4 pools are matched below.
  sourceState.directApiPools = [];
  sourceState.subgraphEnrichment.uniV3ExecutionCandidates = new Map();
  sourceState.lookups.symbolToIds = new Map();

  await ctx.reportDexProgress("pool-processing-core-complete", {
    message: "Completed primary and direct pool integration", providerFamily: "dex-liquidity", done: metrics.size,
    counts: {
      metricRows: metrics.size, directApiAccepted: Object.values(directApiIntegration.acceptedByProtocolChain).reduce((sum, count) => sum + count, 0),
    },
  });

  const fluidIndex = sourceState.directApiPhase.results.find((entry) => entry.normalizedProtocol === "fluid")?.result.fluidSwapStatuses;
  attachFluidSwapStatuses(metrics, fluidIndex);
  // Remembered direct rows have full confidence for their first 24 hours.
  // Mark live evidence on the actual row before any registry rows enter the graph.
  for (const metric of metrics.values()) {
    for (const pool of metric.pools) if (pool.source === "direct_api") pool.liveDirectApi = true;
  }
  const staged = await mergeStagedPools(
    ctx.db,
    metrics,
    knownPoolIndex,
    ctx.syncStartSec,
    sourceState.lookups.chainAddressToId,
    sourceState.validationReferences,
    sourceState.authoritativeConfirmation,
    ctx.fallbackCounters,
    ctx.signal,
    sourceState.priceObservations,
    concentratedFeeTiers,
    undefined,
    { mode, belowFloorKeys },
  );
  const { stagedWriteback, observedThisRun } = staged;
  // Staging can add registry-only Fluid pools after live quote capture.
  attachFluidSwapStatuses(metrics, fluidIndex);
  fluidIndex?.clear();
  mergeDexPriceObservationMap(sourceState.priceObservations, staged.priceObservations);
  staged.priceObservations.clear();
  const includeShadowMeasuredDeployments = ctx.sourceSlotStartedAt == null ||
    isDailyDexShadowTargetPublicationSlot(ctx.sourceSlotStartedAt + DEX_LIQUIDITY_STAGE_LEAD_SEC);
  attachSubgraphUniswapV4ExecutionTargets({
    metrics,
    uniswapV4ExecutionCandidates: sourceState.subgraphEnrichment.uniswapV4ExecutionCandidates,
    chainAddressToId: sourceState.lookups.chainAddressToId,
    symbolToChainScopedIds: sourceState.lookups.symbolToChainScopedIds,
    validationReferences: sourceState.validationReferences,
    stablecoinPriceById: sourceState.stablecoinPriceById,
    capturedAt: ctx.syncStartSec,
    includeShadowDeployments: includeShadowMeasuredDeployments,
    pricingOnly: sourceState.pricingOnly,
  });
  sourceState.subgraphEnrichment.uniswapV4ExecutionCandidates = new Map();
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.poolMergeMs = Date.now() - poolMergeStartedAtMs;
  // Best-effort memory only: publication depends on the merge above, so a D1
  // failure here costs durability, not this run's output.
  let registryWriteback: "durable" | "failed" = "durable";
  const stagedWritebackStartedAtMs = Date.now();
  try {
    await upsertStagedPools(ctx.db, stagedWriteback.pools, ctx.signal, {
      minRefreshGapSec: STAGED_WRITEBACK_MIN_REFRESH_GAP_SEC,
    });
  } catch (error) {
    // Even a completed scoring stage cannot acknowledge failed registry memory.
    registryWriteback = "failed";
    rethrowIfAborted(error, ctx.signal);
    logWorkerEventArgs("handler", "warn", JSON.stringify({
      scope: "dex-liquidity",
      message: "Failed to write live-lane pools back to dex_pool_registry",
      error: toErrorMessage(error),
      rows: stagedWriteback.pools.length,
    }));
  }
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.stagedWritebackMs = Date.now() - stagedWritebackStartedAtMs;
  // Best-effort refresh queue for exact-ID live pools still lacking 24h volume
  // after the merge; a kv_config failure never blocks DEX publication.
  const unreadVolumeCandidates = staged.unreadVolumeCandidates ?? [];
  try {
    await runWithOverloadRetry(
      () =>
        ctx.db
          .prepare(
            `INSERT INTO kv_config (key, value)
             VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .bind(DEX_UNREAD_VOLUME_CANDIDATES_KEY, JSON.stringify(unreadVolumeCandidates))
          .run(),
      3,
      ctx.signal,
    );
  } catch (error) {
    rethrowIfAborted(error, ctx.signal);
    logWorkerEventArgs("handler", "warn", JSON.stringify({
      scope: "dex-liquidity",
      message: "Failed to persist unread volume candidates to kv_config",
      error: toErrorMessage(error),
      candidates: unreadVolumeCandidates.length,
    }));
  }
  // Disjoint V3/Slipstream and V4 pool families each issue serial RPCs. Their
  // bounded pair peaks at two, below the four-connection reservation.
  const targetEnrichmentStartedAtMs = Date.now();
  const [quoterResult, v4Result] = await Promise.allSettled([
    enrichQuoterV2ExecutionTargets({
      db: ctx.db,
      metrics,
      chainAddressToId: sourceState.lookups.chainAddressToId,
      stablecoinPriceById: sourceState.stablecoinPriceById,
      chainRpcs: ctx.chainRpcs,
      signal: ctx.signal,
      capturedAt: ctx.syncStartSec,
      deadline: ctx.deadline,
      pancakeMeasuredTargets: sourceState.pancakeMeasuredExecutionTargets,
      slipstreamMeasuredTargets: sourceState.slipstreamMeasuredExecutionTargets,
      untrackedCounterpartyPoolKeys: staged.untrackedCounterpartyPoolKeys,
      includeShadowDeployments: includeShadowMeasuredDeployments,
      pricingOnly: sourceState.pricingOnly,
    }),
    enrichUniswapV4ExecutionTargets({
      metrics,
      symbolToChainScopedIds: sourceState.lookups.symbolToChainScopedIds,
      validationReferences: sourceState.validationReferences,
      chainAddressToId: sourceState.lookups.chainAddressToId,
      stablecoinPriceById: sourceState.stablecoinPriceById,
      chainRpcs: ctx.chainRpcs,
      db: ctx.db,
      signal: ctx.signal,
      deadline: ctx.deadline,
      includeShadowDeployments: includeShadowMeasuredDeployments,
      pricingOnly: sourceState.pricingOnly,
    }),
  ]);
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.targetEnrichmentMs = Date.now() - targetEnrichmentStartedAtMs;
  sourceState.lookups.symbolToChainScopedIds = new Map();
  staged.untrackedCounterpartyPoolKeys?.clear();
  // Settle both before releasing the source lease, including unexpected failures.
  if (quoterResult.status === "rejected") throw quoterResult.reason;
  if (v4Result.status === "rejected") throw v4Result.reason;
  const quoterEnrichment = quoterResult.value;
  const v4Enrichment = v4Result.value;
  const evmV2StartedAtMs = Date.now();
  await enrichEvmV2ExecutionModels({
    metrics,
    chainAddressToId: sourceState.lookups.chainAddressToId,
    contractMetaByChainAddress: sourceState.lookups.contractMetaByChainAddress,
    stablecoinPriceById: sourceState.stablecoinPriceById,
    stablecoinPriceProvenanceById: sourceState.stablecoinPriceProvenanceById,
    nowSec: Math.floor(Date.now() / 1000),
    sourceGenerationId: `dex-liquidity-scoring-stage:${ctx.sourceSlotStartedAt ?? ctx.syncStartSec}`,
    chainRpcs: ctx.chainRpcs,
    signal: ctx.signal,
    deadline: ctx.deadline,
  });
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.evmV2EnrichmentMs = Date.now() - evmV2StartedAtMs;
  const curveRatesStartedAtMs = Date.now();
  const curveStableswapNgCaptures = await enrichCurveStableswapRateInputExecutionModels({
    metrics,
    stablecoinPriceById: sourceState.stablecoinPriceById,
    chainAddressToId: sourceState.lookups.chainAddressToId,
    chainRpcs: ctx.chainRpcs,
    signal: ctx.signal,
    deadline: ctx.deadline,
    sourceGenerationId: `dex-liquidity-scoring-stage:${ctx.sourceSlotStartedAt ?? ctx.syncStartSec}`,
  });
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.curveRatesEnrichmentMs = Date.now() - curveRatesStartedAtMs;
  attachPinnedReviewedExecutionTargets({
    metrics,
    chainAddressToId: sourceState.lookups.chainAddressToId,
    stablecoinPriceById: sourceState.stablecoinPriceById,
    validationReferences: sourceState.validationReferences,
    capturedAt: ctx.syncStartSec,
  });
  // Resolve the registry first so trust-first selection cannot restore an older native quote.
  const reserveTempoBudget = hasTempoPathUsdCandidate(metrics);
  const priceRefreshStartedAtMs = Date.now();
  const refreshSummary = await refreshPoolPrices({
    mode,
    db: ctx.db, metrics, priceObservations: sourceState.priceObservations, observedThisRun,
    protocolTvlCaps: sourceState.dataSources.protocolTvlCaps, registryEvaluatedAtSec: staged.registryEvaluatedAtSec,
    primaryPrices: sourceState.primaryPriceById ?? sourceState.stablecoinPriceById,
    sourceStartedAtSec: ctx.syncStartSec, apiKey: ctx.coingeckoApiKey,
    references: sourceState.validationReferences, signal: ctx.signal, deadline: ctx.deadline,
    readinessDeadlineMs: ctx.readinessDeadlineMs, reserveTempoBudget,
  });
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.priceRefreshMs = Date.now() - priceRefreshStartedAtMs;
  const nativeRefreshStartedAtMs = Date.now();
  const priceRefresh = { ...refreshSummary, native: {
    usda: refreshUsdaV2Price({ metrics,
      sourceGenerationId: `dex-liquidity-scoring-stage:${ctx.sourceSlotStartedAt ?? ctx.syncStartSec}`,
      marketMarks: sourceState.stablecoinPriceById.marketMarks,
      nowSec: Math.floor(Date.now() / 1000) }),
    pathUsd: await refreshTempoPathUsdPrice({ sourcePools: metrics,
      stablecoinPriceById: sourceState.stablecoinPriceById,
      stablecoinPriceProvenanceById: sourceState.stablecoinPriceProvenanceById,
      chainRpcs: ctx.chainRpcs, signal: ctx.signal, nowSec: Math.floor(Date.now() / 1000),
      deadlineMs: priceRefreshDeadlines(ctx.readinessDeadlineMs, ctx.deadline, { reserveTempoBudget }).tempo }),
    curveNav: refreshCurveStableswapNgNavPrices({
      mode,
      metrics,
      capturedPools: curveStableswapNgCaptures,
      sourceGenerationId: `dex-liquidity-scoring-stage:${ctx.sourceSlotStartedAt ?? ctx.syncStartSec}`,
      stablecoinPriceById: sourceState.stablecoinPriceById,
      registryEvaluatedAtSec: staged.registryEvaluatedAtSec,
      nowSec: Math.floor(Date.now() / 1000),
      stageOnly: true,
    }),
  } };
  if (ctx.phaseTimingsMs) ctx.phaseTimingsMs.nativePriceRefreshMs = Date.now() - nativeRefreshStartedAtMs;
  curveStableswapNgCaptures.clear();
  await ctx.reportDexProgress("pool-price-refresh-complete", {
    message: "Completed exact-pool price refresh", providerFamily: "cg-onchain",
    counts: { requests: priceRefresh.requests, refreshed: priceRefresh.refreshed },
  });
  sourceState.lookups.chainAddressToId = new Map();
  sourceState.lookups.contractMetaByChainAddress = new Map();
  // Staged dedup is the final identity consumer. Release its multi-map index
  // before the optional telemetry await and the allocation-heavy scoring pass.
  clearKnownPoolIdentityIndex(knownPoolIndex);
  sourceState.authoritativeConfirmation = {
    enforcedChainsByProtocol: new Map(),
    confirmedExactKeysByProtocol: new Map(),
  };

  await ctx.reportDexProgress("pool-processing-staged-complete", {
    message: "Completed staged pool merge", providerFamily: "dex-liquidity",
    done: staged.mergedCount, total: staged.mergedCount + staged.skippedCount,
    counts: {
      stagedPoolsMerged: staged.mergedCount, stagedPoolsSkipped: staged.skippedCount,
    },
  });

  const fallback: DexLiquidityPoolState["fallback"] = {
    weakCoverageCoinsBeforeFallback: new Set(
      getFallbackTargets(metrics, sourceState.priceObservations, { requireTrackedContracts: true })
        .map((meta) => meta.id),
    ).size,
  };
  await ctx.reportDexProgress("pool-processing-complete", {
    message: "Completed pool merge", providerFamily: "dex-liquidity", done: metrics.size,
    counts: {
      metricRows: metrics.size, poolRejections: poolRejections.reduce((sum, rejection) => sum + rejection.count, 0),
      stagedPoolsMerged: staged.mergedCount, stagedPoolsSkipped: staged.skippedCount,
      directApiAccepted: Object.values(directApiIntegration.acceptedByProtocolChain).reduce((sum, count) => sum + count, 0),
      weakCoverageCoinsBeforeFallback: fallback.weakCoverageCoinsBeforeFallback,
    },
  });

  const valuationAssessedAtSec = Math.floor(Date.now() / 1000);
  const valuationTimes = [ctx.syncStartSec, valuationAssessedAtSec];
  const closureValuationRejectedAssetIds = new Set(sourceState.stablecoinPriceById.closureValuationRejectedAssetIds);
  for (const { id } of WORKER_ACTIVE_STABLECOINS) {
    if (valuationTimes.some((at) => getClosedReferenceDexValuation(sourceState.stablecoinPriceById, id, at)?.mark === null)) {
      closureValuationRejectedAssetIds.add(id);
    }
  }
  const stagedClosureMarks = sourceState.stablecoinPriceById.marketMarks || sourceState.stablecoinPriceById.closureValuationMarks
    ? new Map([
        ...(sourceState.stablecoinPriceById.closureValuationMarks ?? []),
        ...(sourceState.stablecoinPriceById.marketMarks ?? []),
      ])
    : undefined;
  const poolState: DexLiquidityPoolState = {
    closureValuationRejectedAssetIds: [...closureValuationRejectedAssetIds],
    closureValuationMarketMarks: stagedClosureMarks && [...stagedClosureMarks]
      .filter(([id]) => getReferenceMarket(WORKER_TRACKED_META_BY_ID.get(id)?.flags.pegCurrency) != null),
    closureValuationAssessedAtSec: valuationAssessedAtSec,
    priceRefresh,
    registryEvaluatedAtSec: staged.registryEvaluatedAtSec,
    targetEnrichment: [...(quoterEnrichment?.telemetry ?? []), ...(v4Enrichment ?? [])],
    graphApiKeyConfigured: Boolean(ctx.graphApiKey),
    fallback,
    metrics,
    poolRejections,
    pancakeMeasuredExecutionTargets: sourceState.pancakeMeasuredExecutionTargets,
    aeroPricing: sourceState.aeroPricing,
    slipstreamMeasuredExecutionTargets: sourceState.slipstreamMeasuredExecutionTargets,
    stagedMergedCount: staged.mergedCount,
    stagedSkippedCount: staged.skippedCount,
    stagedSkippedByExactIdentityCount: staged.skippedByExactIdentityCount,
    stagedSkippedByUniqueDerivedIdentityCount: staged.skippedByUniqueDerivedIdentityCount,
    stagedSkippedByOptionalWildcardIdentityCount: staged.skippedByOptionalWildcardIdentityCount,
    stagedSkippedByAuthoritativeProtocolCount: staged.skippedByAuthoritativeProtocolCount,
    stagedSkipDimensions: staged.skipDimensions,
    registryRowsRead: staged.registryRowsRead,
    registryMultiSourcePools: staged.registryMultiSourcePools,
    registryFamilyBySource: staged.registryFamilyBySource,
    deadPoolUnindexedChainSkips: staged.deadPoolUnindexedChainSkips,
    stagedWritebackRows: stagedWriteback.pools.length,
    stagedWritebackSkippedUntrustedIds: stagedWriteback.skippedUntrustedIds,
    directApiIntegration,
  };
  return { poolState, registryWriteback, probePositionUpdates: quoterEnrichment.positionUpdates };
}

async function scoreDexLiquidityPoolState(
  ctx: DexLiquidityRunContext,
  sourceState: DexLiquidityScoringSourceState,
  poolState: DexLiquidityPoolState,
  measuredTargetPublicationMode: MeasuredTargetPublicationMode,
): Promise<DexLiquidityScoreState> {
  await ctx.reportDexProgress("scoring", {
    message: "Scoring DEX liquidity coverage", providerFamily: "internal",
    counts: {
      metricRows: poolState.metrics.size, activeStablecoins: WORKER_ACTIVE_STABLECOINS.length,
    },
  });
  const {
    scores: scoreResults,
    scoredMetrics,
    globalAgg,
    retainedPoolsByStablecoin,
    tvlStabilityMap,
    measuredTargetInventory,
    diagnostics,
  } = await computeStablecoinScores(
    ctx.db,
    poolState.metrics,
    sourceState.protocolTvlCaps,
    sourceState.stablecoinMcapById,
    // State captured later in the source stage must be evaluated at consumption,
    // not against the stage-start clock. Source/provenance clocks stay intact;
    // closure-mark coherence uses the stage assessment clock passed below.
    Math.floor(Date.now() / 1000),
    poolState.pancakeMeasuredExecutionTargets,
    ctx.signal,
    poolState.slipstreamMeasuredExecutionTargets,
    measuredTargetPublicationMode,
    poolState.registryEvaluatedAtSec,
    new Set(poolState.closureValuationRejectedAssetIds),
    poolState.closureValuationMarketMarks && new Map(poolState.closureValuationMarketMarks),
    poolState.closureValuationAssessedAtSec,
    // The reference a current target would use, else the coin's own observed price: such quotes assume the peg.
    new Map([...(sourceState.primaryPriceById ?? []), ...sourceState.stablecoinPriceById]),
    { sourceMode: sourceState.sourceMode },
  );
  if (sourceState.curveNavStageRejections?.length) {
    const merged = diagnostics.curveNavRejectionsByStablecoin ?? new Map<string, CurveNavQuoteRejectionRecord[]>();
    for (const entry of sourceState.curveNavStageRejections) {
      const list = merged.get(entry.stablecoinId) ?? [];
      list.push({
        poolKey: entry.poolKey,
        ...(entry.chain ? { chain: entry.chain } : {}),
        reason: entry.reason,
      });
      merged.set(entry.stablecoinId, list);
    }
    diagnostics.curveNavRejectionsByStablecoin = merged;
  }
  const funnel = diagnostics.measuredTargetFunnel;
  funnel.sourceFailures = [...new Set(sourceState.failedSources)].slice(0, 32);
  funnel.sourceFailuresOmitted = Math.max(0, new Set(sourceState.failedSources).size - 32);
  funnel.graphApiKeyConfigured = poolState.graphApiKeyConfigured ?? null;
  funnel.sourceSkippedReasons = poolState.graphApiKeyConfigured === false
    ? { "univ3-subgraph": "missing-graph-api-key", "uniswap-v4-subgraph": "missing-graph-api-key" } : {};
  funnel.enrichment = boundTelemetryEntries(poolState.targetEnrichment ?? [], 64, 8_192);
  funnel.enrichmentGroupsOmitted = (poolState.targetEnrichment?.length ?? 0) - funnel.enrichment.length;
  funnel.uniV3CandidateCarryForward = sourceState.uniV3CandidateCarryForward ?? [];
  funnel.uniswapV4CandidateCarryForward = sourceState.uniswapV4CandidateCarryForward ?? [];
  for (const group of funnel.groups) {
    group.enriched = (poolState.targetEnrichment ?? []).filter((entry) => entry.adapterProfileId === group.adapterProfileId && entry.chain === group.chain)
      .reduce((sum, entry) => sum + entry.enriched, 0);
  }
  boundMeasuredTargetFunnelGroups(funnel);
  const analysis = await analyzeDexLiquidityPostScoring({
    db: ctx.db,
    currentGenerationId: buildDexLiquidityPublicationGenerationId(ctx.syncStartSec),
    scoreResults,
    globalAgg,
    retainedPoolsByStablecoin,
    poolRejections: poolState.poolRejections,
    poolIdentity: sourceState.poolIdentity,
    priceObservations: sourceState.priceObservations,
    diagnostics,
    sourceSlotStartedAt: ctx.sourceSlotStartedAt,
    registryRowsRead: poolState.registryRowsRead,
    directPoolsAccepted: Object.values(poolState.directApiIntegration.acceptedByProtocolChain)
      .reduce((total, count) => total + count, 0),
    stagedMergedCount: poolState.stagedMergedCount,
    stagedSkippedCount: poolState.stagedSkippedCount,
    weakCoverageCoinsBeforeFallback: poolState.fallback.weakCoverageCoinsBeforeFallback,
    dlYieldsAvailable: sourceState.dlYieldsAvailable,
    dlProtocolsAvailable: sourceState.dlProtocolsAvailable,
    criticalSourceFailures: sourceState.criticalSourceFailures,
  });
  sourceState.protocolTvlCaps.clear();
  sourceState.stablecoinMcapById.clear();

  // The near and hard coverage/value guards are evaluated unconditionally in
  // the post-scoring analysis, so a run with a critical source failure still
  // records `nearCoverageGuard`, `nearValueGuard`, and `hardCoverageGuard` in
  // cron metadata instead of going dark exactly on the worst runs. A critical
  // failure already forces `degraded` and skipped persistence, so it keeps
  // suppressing the hard abort that would otherwise replace that metadata with
  // a thrown error.
  const publicationBlocked = sourceState.criticalSourceFailures.length > 0 ||
    analysis.requiredBaselineUnavailable || !!analysis.sourceCoverage.emergencyFloorFailures?.length;
  if (!publicationBlocked && analysis.hardCoverageGuard) {
    throw new Error(
      `[dex-liquidity] coverage guard tripped: current=${analysis.currentCoverage}, baseline=${analysis.previousCoverage}, minExpected=${analysis.minExpectedCoverage}`,
    );
  }
  if (!publicationBlocked && analysis.hardValueGuard) {
    throw new Error(
      `[dex-liquidity] value coverage guard tripped: currentGlobalTvl=${Math.round(analysis.currentGlobalTvl)}, ` +
        `previousGlobalTvl=${Math.round(analysis.previousGlobalTvl ?? 0)}, minExpectedGlobalTvl=${Math.round(analysis.minExpectedGlobalTvl ?? 0)}`,
    );
  }
  if (!publicationBlocked && analysis.hardMajorCoverageGuard) {
    throw new Error(
      `[dex-liquidity] major coverage guard tripped: currentTop10GuardTvl=${Math.round(analysis.currentTop10GuardTvl!)}, ` +
        `previousTop10GuardTvl=${Math.round(analysis.previousTop10GuardTvl!)}, ` +
        `currentTop10CoveredTvl=${Math.round(analysis.currentTop10CoveredTvl!)}, ` +
        `previousTop10CoveredTvl=${Math.round(analysis.previousTop10CoveredTvl!)}`,
    );
  }
  throwIfAborted(ctx.signal);
  await ctx.reportDexProgress("scoring-complete", {
    message: "Completed DEX liquidity scoring", providerFamily: "internal", done: scoreResults.size,
    counts: {
      scoreRows: scoreResults.size, currentCoverage: analysis.currentCoverage,
      currentGlobalTvl: Math.round(analysis.currentGlobalTvl),
    },
    metadata: {
      hardCoverageGuard: analysis.hardCoverageGuard,
      hardValueGuard: analysis.hardValueGuard,
      hardMajorCoverageGuard: analysis.hardMajorCoverageGuard,
    },
  });

  return {
    scoreResults,
    scoredMetrics,
    globalAgg,
    retainedPoolsByStablecoin,
    tvlStabilityMap,
    measuredTargetInventory,
    diagnostics,
    analysis,
  };
}

async function persistDexLiquidityScoreState(
  ctx: DexLiquidityRunContext,
  sourceState: DexLiquidityScoringSourceState,
  poolState: DexLiquidityPoolState,
  scoreState: DexLiquidityScoreState,
  pricingOnlyTargets: readonly DexMeasuredExecutionTarget[] = [],
  evictedPricingOnlyKeys: readonly string[] = [],
): Promise<DexLiquidityPersistenceState> {
  const skippedReason = scoreState.analysis.requiredBaselineUnavailable
    ? "required-baseline-read-failed"
    : getPersistenceSkipReason(sourceState.criticalSourceFailures) ??
      (scoreState.analysis.sourceCoverage.emergencyFloorFailures?.length ? "dl-yields-unavailable" : null);
  if (skippedReason) {
    scoreState.measuredTargetInventory.active.length = 0;
    scoreState.measuredTargetInventory.shadow.length = 0;
    await ctx.reportDexProgress("persistence-skipped", {
      message: `Skipping DEX liquidity publication: ${skippedReason}`, providerFamily: "d1", total: scoreState.scoreResults.size,
      metadata: { skippedReason, failedSources: sourceState.failedSources }, counts: { candidateRows: scoreState.scoreResults.size },
    });
    logWorkerEventArgs("handler", "warn", `[dex-liquidity] Skipping persistence because ${skippedReason}`);
    return {
      persistence: {
        placeholderCount: 0,
        inactiveMetricRowsSkipped: 0,
        inactiveMetricIdsSkipped: [],
        orphanRowsDeleted: 0,
        orphanCleanupFailed: false,
        skipped: true,
        skippedReason,
      },
      challengerPublication: {
        publishedStablecoins: 0,
        skippedStablecoins: scoreState.retainedPoolsByStablecoin.size,
      },
      dexPriceDiagnostics: {
        publicationOutcome: "skipped",
        rejectedObservationCount: 0,
        rejectedByStablecoin: [],
        truncatedStablecoins: 0,
      },
      historicalSnapshot: {
        snapshotRowsWritten: 0,
        skipped: true,
        writeFailed: false,
      },
    };
  }

  await ctx.reportDexProgress("persistence", {
    message: "Staging DEX liquidity generation",
    providerFamily: "d1", total: scoreState.scoreResults.size, counts: { candidateRows: scoreState.scoreResults.size },
  });
  // Stages without `poolIdentity` also labeled deferrals as identity failures. Keep their quality
  // diagnostics but require the new breakdown before using those labels for a route hold.
  const upstreamReadFailures = [...sourceState.failedSources, ...(sourceState.degradedSources ?? [])].filter(
    (source) => sourceState.poolIdentity != null ||
      (source !== "defillama-curve-identities" && !source.startsWith("defillama-pool-identities:")),
  );
  const persistence: DexLiquidityPersistence =
    (await runWithOverloadRetry(
      () =>
        persistScores(
          ctx.db,
          scoreState.scoredMetrics,
          scoreState.scoreResults,
          scoreState.globalAgg,
          ctx.syncStartSec,
          scoreState.tvlStabilityMap,
          ctx.signal,
          scoreState.diagnostics.routeRemovalEvidence,
          scoreState.retainedPoolsByStablecoin,
          sourceState.curveIdentityAttachment?.status,
          scoreState.diagnostics.curveNavRejectionsByStablecoin,
          ...(upstreamReadFailures.length > 0 ? [upstreamReadFailures] : []),
        ),
      3,
      ctx.signal,
    )) ?? {
      placeholderCount: 0,
      inactiveMetricRowsSkipped: 0,
      inactiveMetricIdsSkipped: [],
      orphanRowsDeleted: 0,
      orphanCleanupFailed: false,
    };
  const publicationGenerationId = persistence.generationId;
  if (!publicationGenerationId) {
    throw new Error("DEX liquidity persistence completed without a publication generation id");
  }
  poolState.metrics.clear();
  scoreState.scoredMetrics.clear();
  scoreState.tvlStabilityMap.clear();
  await publishStablecoinScoreTargets(
    ctx.db,
    scoreState.measuredTargetInventory,
    scoreState.diagnostics,
    ctx.syncStartSec,
    ctx.signal,
  );
  await ctx.reportDexProgress("persistence-generation-complete", {
    message: "Staged bounded DEX liquidity generation batches",
    providerFamily: "d1", done: persistence.candidateRowsWritten ?? 0, total: persistence.expectedRowCount ?? scoreState.scoreResults.size,
    metadata: { generationId: persistence.generationId },
  });
  const carryDisabled = poolState.aeroPricing?.carryDisabled === true;
  const carry = poolState.aeroPricing && !carryDisabled ? await loadAeroPricingCarry(ctx.db,
    [...sourceState.failedSources, ...(sourceState.degradedSources ?? [])], Math.floor(Date.now() / 1000), ctx.signal) : null;
  const dexPriceDiagnostics = await computeDexPrices({
    db: ctx.db,
    retainedPoolsByStablecoin: scoreState.retainedPoolsByStablecoin,
    nowSec: ctx.syncStartSec,
    admissionNowSec: Math.floor(Date.now() / 1000),
    primaryPrices: sourceState.primaryPriceById ?? sourceState.stablecoinPriceById,
    references: sourceState.validationReferences,
    signal: ctx.signal,
    exactPriceEvidenceByStablecoin: sourceState.priceObservations,
    generationId: publicationGenerationId,
    curveNavRejectionsByStablecoin: scoreState.diagnostics.curveNavRejectionsByStablecoin,
  });
  // The cutover publishes every staged row or nothing, so the candidate count is now live.
  persistence.currentGenerationRows = persistence.candidateRowsWritten;
  // Only direct CL rows surviving deduplication and final TVL caps can seed Aero pricing.
  const pricingTargets = [...(poolState.aeroPricing?.targets.values() ?? [])].flatMap(target => {
    const retained = scoreState.retainedPoolsByStablecoin.get(target.stablecoinId)?.find(pool =>
      pool.poolId === target.poolId && pool.source === "direct_api" && pool.project === "aero" &&
      pool.poolType.startsWith("aero-slipstream-"));
    return retained && Number.isFinite(retained.tvlUsd) && retained.tvlUsd >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD
      ? [{ ...target, retainedTvlUsd: retained.tvlUsd }] : [];
  });
  const pricingCatalog = dexPriceDiagnostics.publicationOutcome !== "published" ? "already-published"
    : !poolState.aeroPricing ? "legacy-stage-skipped"
    : await rememberAeroPricingProbeTargets(ctx.db, publicationGenerationId, pricingTargets, ctx.syncStartSec,
      ctx.signal, carry, poolState.aeroPricing.observedPoolIds, carryDisabled);
  const catalogNowSec = Math.floor(Date.now() / 1000);
  const admissiblePricingOnlyTargets = pricingOnlyTargets.filter((target) => target.capturedAt <= catalogNowSec);
  if (admissiblePricingOnlyTargets.length > 0 || evictedPricingOnlyKeys.length > 0) {
    // Only write after atomic cutover; reject future descriptors so cache.updated_at never outruns now.
    const catalogAt = Math.min(
      catalogNowSec,
      Math.max(ctx.syncStartSec, ...admissiblePricingOnlyTargets.map((target) => target.capturedAt)),
    );
    await rememberPricingProbeTargets(
      ctx.db, publicationGenerationId, admissiblePricingOnlyTargets, catalogAt, ctx.signal, evictedPricingOnlyKeys,
    );
  }
  sourceState.stablecoinPriceById.clear();
  sourceState.primaryPriceById?.clear();
  sourceState.priceObservations.clear();
  await ctx.reportDexProgress("persistence-prices-complete", {
    message: "Atomically published the staged DEX liquidity and price generation", providerFamily: "d1",
    done: scoreState.scoreResults.size, total: scoreState.scoreResults.size,
  });

  const challengerPublication = await publishDexPriceChallengerSnapshots(
    ctx.db,
    {
      snapshotAt: ctx.syncStartSec,
      admissionNowSec: Math.floor(Date.now() / 1000),
      generationId: publicationGenerationId,
      retainedPoolsByStablecoin: scoreState.retainedPoolsByStablecoin,
      minPoolTvlUsd: POOL_CHALLENGE_MIN_TVL,
      consumeRetainedPools: true,
      curveNavRejectionsByStablecoin: scoreState.diagnostics.curveNavRejectionsByStablecoin,
    },
    ctx.signal,
  );
  scoreState.retainedPoolsByStablecoin.clear();
  await ctx.reportDexProgress("persistence-challengers-complete", {
    message: "Published bounded DEX challenger batches", providerFamily: "d1", done: challengerPublication.publishedStablecoins,
  });

  const historicalSnapshot =
    (await writeHistoricalSnapshots(
      ctx.db,
      scoreState.scoreResults,
      ctx.signal,
      ctx.syncStartSec,
    )) ?? {
      snapshotRowsWritten: 0,
      skipped: false,
      writeFailed: false,
    };
  await ctx.reportDexProgress("persistence-history-complete", {
    message: "Reconciled DEX liquidity history", providerFamily: "d1", done: historicalSnapshot.snapshotRowsWritten,
  });

  await ctx.reportDexProgress("persistence-complete", {
    message: "Published DEX liquidity generation", providerFamily: "d1",
    done: scoreState.scoreResults.size, total: scoreState.scoreResults.size,
    metadata: {
      generationId: persistence.generationId,
      orphanCleanupFailed: persistence.orphanCleanupFailed,
      dexPriceDiagnostics,
    },
    counts: {
      rowsWritten: scoreState.scoreResults.size, placeholderRowsWritten: persistence.placeholderCount,
      inactiveMetricRowsSkipped: persistence.inactiveMetricRowsSkipped,
      inactiveMetricIdsSkipped: persistence.inactiveMetricIdsSkipped?.slice(0, 25) ?? [], orphanRowsDeleted: persistence.orphanRowsDeleted,
      historicalSnapshotRows: historicalSnapshot.snapshotRowsWritten,
    },
  });

  return {
    persistence,
    challengerPublication,
    dexPriceDiagnostics,
    pricingCatalog,
    pricingCarryRead: carry?.priorStatus,
    historicalSnapshot,
  };
}

function buildDexLiquidityCronResult(
  sourceState: DexLiquidityScoringSourceState,
  poolState: DexLiquidityPoolState,
  scoreState: DexLiquidityScoreState,
  persistenceState: DexLiquidityPersistenceState,
): CronResult {
  const degradedReason = dexLiquidityDegradedReason({
    criticalSourceFailures: sourceState.criticalSourceFailures,
    analysis: scoreState.analysis,
    persistence: persistenceState.persistence,
    dexPriceDiagnostics: persistenceState.dexPriceDiagnostics,
    challengerPublication: persistenceState.challengerPublication,
    historicalSnapshot: persistenceState.historicalSnapshot,
  });

  return {
    status: degradedReason == null ? "ok" : "degraded",
    itemCount: scoreState.scoreResults.size,
    metadata: JSON.stringify(
      buildDexLiquidityCronMetadata({
        sourceState,
        poolState,
        scoreState,
        persistenceState,
        degradedReason,
      }),
    ),
  };
}
