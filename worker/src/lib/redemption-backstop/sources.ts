import { REDEMPTION_BACKSTOP_NOTES } from "@shared/lib/redemption-backstop-configs/notes";
import { executableObserverBindingMismatches, matchesRedemptionObserverContract } from "@shared/lib/redemption-backstop-capacity";
import { redemptionRouteId } from "@shared/lib/redemption-route-identity";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { deriveDepegSignal } from "@shared/lib/depeg-signals";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getExecutableRedemptionObserver, observeExecutableRedemptionRoute } from "../redemption-backstop-capacity/observers/executable-redemption-observers";
import { rejectObservationSource } from "../redemption-backstop-capacity/executable-observer";
import { createStacksReadClient } from "../redemption-backstop-capacity/observers/stacks-read-client";
import { resolveCoinContractAddress } from "../reserve-observation/evm";
import { decimalNumberFromBigInt } from "../bigint";
import type { ExitProviderFailure } from "../exit-execution/erc4626-instant";
import { observeReviewedExitExecutionRoutes } from "../exit-execution/runtime";
import { selectAdmittedRedemptionBackstopRun } from "../redemption-backstops-store";
import { logWorkerEventArgs } from "../structured-log";
import { buildExitOutputPriceById } from "../report-cards-snapshot";
import {
  deriveModelConfidenceWithDetails,
  deriveModelConfidence,
  resolveCapacitySemantics,
} from "@shared/lib/redemption-backstop-confidence";
import {
  applyCapacityConstraintScoreEffects,
  computeCapacityScore,
  computeModeledExitSizeUsd,
  computeRedemptionBackstopScore,
  isStrongLiveDirectRoute,
  REDEMPTION_ACCESS_SCORES,
  REDEMPTION_EXECUTION_SCORES,
  computeRedemptionOutputAssetQuality,
  REDEMPTION_SETTLEMENT_SCORES,
  SAME_NOTIONAL_EXIT_REQUEST_POLICY,
} from "@shared/lib/redemption-backstop-scoring";
import { redemptionAllInCostBps } from "@shared/lib/exit-route-capacity-point";
import {
  getRedemptionBackstopConfig,
  resolveReviewedRedemptionSettlement,
  type RedemptionBackstopConfig,
} from "@shared/lib/redemption-backstops";
import { hasUnusedLiveRedemptionTelemetry } from "@shared/lib/redemption-backstop-configs/policies";
import { resolveMoreConservativeRedemptionSettlement } from "@shared/lib/redemption-backstop-configs/settlement";
import { resolveDefaultHolderEligibility } from "@shared/lib/redemption-backstop-configs/shared";
import { ADVERSE_ROUTE_STATUS_STALE_REASON } from "@shared/lib/classification/redemption";
import { resolveReviewedRouteSuspension } from "@shared/lib/redemption-route-suspension";
import { REDEMPTION_BACKSTOP_PROVIDER_IDS } from "@shared/lib/redemption-backstop-providers";
import { REDEMPTION_BACKSTOP_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/redemption-backstop.generated";
import type { StablecoinData } from "@shared/types/supply";
import type { RedemptionBackstopEntry, RedemptionBackstopSnapshotEntry } from "@shared/types/redemption";
import { getLatestSuccessfulReserveSnapshotMetadata, type ReserveSnapshotMetadataRecord } from "../live-reserves/store";
import { mentoFpmmIds } from "../redemption-backstop-capacity/mento-phase";
import {
  resolveCapacityBasis,
  resolveRedemptionCapacity,
  type RedemptionBackstopBuildOptions,
} from "./capacity";
import { mergeRedemptionRouteStatus, type DirectObserverExecutionEvent, type RedemptionRouteStatusEvidence } from "./route-status";
import { REDEMPTION_COST_FIAT_REFERENCE_UNAVAILABLE_NOTE, resolveRedemptionStaticFields, type RedemptionStaticFields } from "./cost";
import {
  maskUnboundRouteOutput,
  matchesRedemptionOutputs,
  resolveRedemptionReserveEvidence,
  type RedemptionBackstopLiveMetadata,
} from "./live-metadata";
import {
  buildRedemptionExitRouteObservation,
  deriveSupplyModelExitRouteObservation,
  REDEMPTION_SETTLEMENT_HORIZON_CEILING_SEC,
} from "../redemption-exit-route-observations";
import { buildSfrxusdCrosschainV9ExitRouteObservation } from "../sfrxusd-crosschain-redemption-route";
import { deriveCurrentPegObservationMap } from "../current-peg-observations";
import { getPegTaxonomyByType } from "@shared/lib/peg-taxonomy";
import type { RedemptionFiatReferenceContext } from "@shared/lib/redemption-fiat-reference";
import type { StablecoinsCachePayload } from "../stablecoins-cache";

type RedemptionSourceOptions = RedemptionBackstopBuildOptions & {
  onDirectObserverExecution?: (event: DirectObserverExecutionEvent) => void;
  onExitProviderFailure?: (failure: ExitProviderFailure) => void;
};

function redemptionFiatReferences(payload: StablecoinsCachePayload, updatedAt: number, now: number): RedemptionFiatReferenceContext {
  // Fees are valued in the disclosed currency. They do not need a trading token in that currency.
  if (payload.fxReferenceObservations !== undefined) {
    const pegDataById: Record<string, RedemptionFiatReferenceContext["pegDataById"][string]> = {};
    for (const [key, row] of Object.entries(payload.fxReferenceObservations)) {
      const peg = getPegTaxonomyByType(key);
      const publishedRate = payload.fxFallbackRates?.[key];
      const selected = payload.selectedPegReferences?.[key];
      if (payload.selectedPegReferences !== undefined && (selected?.kind !== "fx" ||
          selected.generation !== `stablecoins:${updatedAt}` || selected.observation.source !== row.source ||
          selected.observation.observedAtSec !== row.observedAtSec || selected.observation.usdPerUnit !== row.usdPerUnit)) continue;
      if (peg?.pegClass !== "fiat_fx" || peg.canonicalPegType !== key || row.pegKey !== key ||
          row.source === "peer-median" || row.source === "gold-api.com" ||
          (row.publishedAtSec ?? row.observedAtSec) > updatedAt ||
          (publishedRate !== undefined && publishedRate !== row.usdPerUnit)) continue;
      pegDataById[key] = { pegCurrency: peg.currency, pegReference: {
        valueUsd: row.usdPerUnit, source: "fx", contributorCount: 0, asOf: row.observedAtSec,
      } };
    }
    return { clockSec: now, pegDataById };
  }
  const legacy = deriveCurrentPegObservationMap({ peggedAssets: payload.peggedAssets, fxFallbackRates: payload.fxFallbackRates, asOf: updatedAt });
  return { clockSec: now, pegDataById: Object.fromEntries([...legacy].map(([id, observation]) => [id, {
    ...observation, pegCurrency: WORKER_TRACKED_META_BY_ID.get(id)!.flags.pegCurrency,
  }])) };
}

// Complete the disclosure join only after a snapshot has collected every
// success/failure row. The local index captures states, not mutable row references.
export function applyOutputDependencyResolution(
  entries: readonly RedemptionBackstopEntry[],
  configs: ReadonlyMap<string, Pick<RedemptionBackstopConfig, "outputAssets"> | null | undefined>,
): RedemptionBackstopEntry[] {
  const resolutionById = new Map<string, RedemptionBackstopEntry["resolutionState"]>();
  for (const entry of entries) {
    resolutionById.set(entry.stablecoinId, entry.resolutionState);
  }
  return entries.map((entry) => {
    const outputAssets = configs.get(entry.stablecoinId)?.outputAssets;
    const unresolvedDependencyId = outputAssets?.find((id) => {
      if (id.startsWith("asset:")) return false;
      const state = resolutionById.get(id);
      return state != null && state !== "resolved";
    });
    if (unresolvedDependencyId) {
      return {
        ...entry,
        outputDependencyResolution: {
          stablecoinId: unresolvedDependencyId,
          resolutionState: resolutionById.get(unresolvedDependencyId)!,
        },
      };
    }
    if (!entry.outputDependencyResolution) return entry;
    const { outputDependencyResolution: _previousDisclosure, ...withoutDisclosure } = entry;
    return withoutDisclosure;
  });
}

/** An opaque external payout with no capacity or priceable fee cannot support a cost contribution. */
function publishedCostScore(config: RedemptionBackstopConfig, fields: RedemptionStaticFields): number | null {
  if (config.capacityModel.kind === "unquantified" && config.executionModel === "opaque" &&
      config.unresolvedOutputDisposition === "reviewed-external" &&
      fields.feeBps == null && fields.costScenarioScores?.activeUser == null) return null;
  return fields.costScore;
}

function resolveStaticFields(
  stablecoinId: string,
  config: RedemptionBackstopConfig,
  settlementModel: RedemptionBackstopEntry["settlementModel"],
  reserveSnapshotMetadata?: ReserveSnapshotMetadataRecord | null,
  now = Math.floor(Date.now() / 1000),
  liveMetadata?: RedemptionBackstopLiveMetadata,
  fiatReferences?: RedemptionFiatReferenceContext,
) {
  const accessScore = REDEMPTION_ACCESS_SCORES[config.accessModel];
  const settlementScore = REDEMPTION_SETTLEMENT_SCORES[settlementModel];
  const executionCertaintyScore = REDEMPTION_EXECUTION_SCORES[config.executionModel];
  const outputAssetQualityScore = computeRedemptionOutputAssetQuality(
    config.outputAssetType,
    config.physicalCommodityDelivery?.deliveryTermsUnbounded,
  );
  return resolveRedemptionStaticFields(
    stablecoinId,
    { ...config, settlementModel },
    {
      accessScore,
      settlementScore,
      executionCertaintyScore,
      outputAssetQualityScore,
    },
    reserveSnapshotMetadata,
    now,
    liveMetadata,
    fiatReferences,
  );
}

export async function resolveRedemptionBackstopEntry(
  db: D1Database,
  asset: StablecoinData,
  dexLiquidityScore: number | null,
  now = Math.floor(Date.now() / 1000),
  options: RedemptionSourceOptions = {},
): Promise<RedemptionBackstopEntry | null> {
  const config = getRedemptionBackstopConfig(asset.id);
  if (!config) return null;

  return buildRedemptionBackstopEntry(
    db,
    asset.id,
    config,
    getCirculatingRawOrNull(asset),
    dexLiquidityScore,
    now,
    options,
  );
}

export async function buildRedemptionBackstopEntry(
  db: D1Database,
  stablecoinId: string,
  config: RedemptionBackstopConfig,
  supplyUsd: number | null,
  dexLiquidityScore: number | null,
  now = Math.floor(Date.now() / 1000),
  options: RedemptionSourceOptions = {},
): Promise<RedemptionBackstopEntry> {
  if (options.signal?.aborted) throw options.signal.reason ?? new Error("Redemption run aborted");
  const observerModel = config.capacityModel.kind === "executable-observer" ? config.capacityModel : null;
  const descriptor = observerModel ? getExecutableRedemptionObserver(observerModel.observerId) : null;
  if (observerModel && executableObserverBindingMismatches(stablecoinId, observerModel, descriptor)
      .some((reason) => reason === "observer-config-mismatch" || reason === "observer-output-mismatch")) {
    throw new Error(`${stablecoinId} executable observer registry mismatch`);
  }
  const reserveSnapshotMetadata = observerModel
    ? null
    : options.reserveSnapshotMetadata !== undefined
      ? options.reserveSnapshotMetadata
      : await getLatestSuccessfulReserveSnapshotMetadata(db, stablecoinId);
  const meta = descriptor ? WORKER_TRACKED_META_BY_ID.get(stablecoinId) : null;
  const contractAddress = descriptor && meta ? resolveCoinContractAddress(meta, descriptor.chain) : null;
  if (descriptor && !matchesRedemptionObserverContract(descriptor, contractAddress)) {
    throw new Error(`${stablecoinId} executable observer tracked contract mismatch`);
  }
  let quotedObservation = descriptor && contractAddress ? options.executableRedemptionObservation ?? null : null;
  let evidenceClockSec: number | undefined;
  if (descriptor && contractAddress && !quotedObservation) {
    options.onDirectObserverExecution?.("attempted");
    quotedObservation = await observeExecutableRedemptionRoute(
      stablecoinId, contractAddress, options.signal ?? new AbortController().signal,
      options.adapterContext, {
        rpcOptions: options.rpcOptions, nowSec: now,
        // Bound here, not in the observer module: reserve adapters import that module and may only reach vetted transports.
        ...(descriptor.chain === "stacks" ? { client: createStacksReadClient() } : {}),
      }, descriptor.observerId,
    );
    // Routes are read long after the run clock is fixed, so a truthful block can postdate it.
    // Judge the block against when this read finished; injected observations keep the run clock.
    evidenceClockSec = Math.max(now, Math.floor(Date.now() / 1000));
  }
  if (observerModel && !quotedObservation) throw new Error(`${stablecoinId} executable observer unavailable`);
  const cache = options.stablecoinsCache;
  const outputKey = observerModel?.requiredOutputAssetKeys.length === 1 ? observerModel.requiredOutputAssetKeys[0] : null;
  const outputAsset = cache?.kind === "ok" && outputKey
    ? cache.payload.peggedAssets.find((asset) => asset.id === outputKey)
    : null;
  const outputPrice = outputAsset && outputKey ? buildExitOutputPriceById([outputAsset], now)[outputKey] : null;
  const executableObserverValuation = options.executableObserverValuation !== undefined
    ? options.executableObserverValuation
    : cache?.kind === "ok" && outputKey && outputPrice &&
      Number.isSafeInteger(cache.updatedAt) && cache.updatedAt > 0 &&
      cache.updatedAt <= now && now - cache.updatedAt <= STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC
      ? { outputAssetKey: outputKey, priceUsd: outputPrice.priceUsd, observedAt: outputPrice.observedAtSec }
      : null;
  // Safety rounds the payout discount to whole basis points, so the sale must fit at the real price and at the rounded one.
  const payoutPrice = executableObserverValuation?.priceUsd ?? 1;
  const payoutRetention = Math.min(payoutPrice, 1 + (deriveDepegSignal(payoutPrice, 1)?.bps ?? 0) / 10_000);
  const affordableSale = quotedObservation?.sales?.find((sale) => sale.capacityRaw === 0n || redemptionAllInCostBps(
    sale.allInFeeBps ?? 0, payoutRetention, SAME_NOTIONAL_EXIT_REQUEST_POLICY.maxCostBps) <= SAME_NOTIONAL_EXIT_REQUEST_POLICY.maxCostBps);
  const directObservation = quotedObservation && affordableSale
    ? { ...quotedObservation, ...affordableSale, diagnostics: { ...quotedObservation.diagnostics, ...affordableSale.diagnostics } }
    : quotedObservation;
  const liveReadRejection = directObservation && evidenceClockSec !== undefined
    ? rejectObservationSource(directObservation, now, evidenceClockSec) : null;
  // Capacity names the rejection. No other term, clock or success event may come from a rejected live read.
  const admittedObservation = liveReadRejection ? null : directObservation;
  const reserveEvidence = resolveRedemptionReserveEvidence(stablecoinId, reserveSnapshotMetadata, now,
    observerModel ? undefined : options.reserveEvidence);
  let observedLiveMetadata = reserveEvidence.live;
  if (directObservation) {
    const feeBps = admittedObservation?.feeBps ?? null;
    const { routeStatus } = directObservation;
    // As for reserve telemetry, rejection withdraws an open status but never clears a pause or restriction.
    const keepStatus = admittedObservation != null || routeStatus !== "open";
    const expiredAdverse = liveReadRejection === "stale-source-timestamp" && (routeStatus === "paused" || routeStatus === "degraded");
    observedLiveMetadata = {
      ...observedLiveMetadata,
      canUseFee: feeBps != null,
      feeReason: feeBps == null ? "redemption-fee-unavailable" : null,
      redemptionFeeBps: feeBps,
      routeStatus: keepStatus ? routeStatus : null,
      routeStatusSource: keepStatus ? directObservation.routeStatusSource : null,
      routeStatusReason: expiredAdverse ? ADVERSE_ROUTE_STATUS_STALE_REASON : keepStatus ? directObservation.routeStatusReason : null,
      liveHolderEligibility: admittedObservation?.holderEligibility ?? null,
      outputAssetKeys: directObservation.outputAssetKeys,
    };
  }
  const requiredOutputKeys = observerModel?.requiredOutputAssetKeys ?? (
    config.capacityModel.kind === "reserve-sync-metadata" ? config.capacityModel.requiredOutputAssetKeys : undefined
  );
  const outputBound = !requiredOutputKeys || matchesRedemptionOutputs(requiredOutputKeys, observedLiveMetadata.outputAssetKeys);
  // Non-reserve-sync routes with an unused-live-redemption-telemetry policy share
  // the unbound-output mask: drop capacity, live fees, valuation and favorable or
  // cohort status while keeping independently sourced adverse pause signals.
  const maskUnusedTelemetry = !observerModel &&
    config.capacityModel.kind !== "reserve-sync-metadata" &&
    hasUnusedLiveRedemptionTelemetry(stablecoinId);
  const liveMetadata = !outputBound
    ? maskUnboundRouteOutput(observedLiveMetadata)
    : maskUnusedTelemetry
      ? { ...maskUnboundRouteOutput(observedLiveMetadata), feeReason: null }
      : observedLiveMetadata;
  const capacity = await resolveRedemptionCapacity(db, stablecoinId, config.capacityModel, supplyUsd, now, {
    ...options,
    reserveSnapshotMetadata,
    reserveEvidence,
    executableRedemptionObservation: directObservation,
    executableObserverValuation,
    evidenceClockSec,
  });
  const capacityScoring = computeCapacityScore({
    immediateCapacityUsd: capacity.scoringCapacityUsd,
    immediateCapacityRatio: capacity.scoringCapacityRatio,
    absoluteOnlyMode: capacity.capacityScoreMode,
  });
  const constrainedCapacityScoring = applyCapacityConstraintScoreEffects({
    capacityScore: capacityScoring.score,
    scoringCapacityUsd: capacity.scoringCapacityUsd,
    settlementDelaySec: capacity.settlementDelaySec,
    queueDepthUsd: capacity.queueDepthUsd,
    minRedeemUsd: capacity.minRedeemUsd,
    liveHolderEligibility: capacity.liveHolderEligibility,
  });
  const modeledExitSizeUsd = computeModeledExitSizeUsd(supplyUsd);
  let fiatReferences: RedemptionFiatReferenceContext | undefined;
  if (cache?.kind === "ok" && cache.updatedAt <= now &&
      now - cache.updatedAt <= STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC &&
      (config.costModel.feeComponents || config.v9RouteCostTerms?.feeComponents ||
        (config.routeFamily === "offchain-issuer" && WORKER_TRACKED_META_BY_ID.get(stablecoinId)?.flags.pegCurrency !== "USD"))) {
    fiatReferences = redemptionFiatReferences(cache.payload, cache.updatedAt, now);
  }
  let settlementModel = resolveReviewedRedemptionSettlement(config, now);
  const { settlementDelaySec } = capacity;
  if (capacity.capacityProfile?.scoringHorizon === "eventual" && settlementDelaySec != null && settlementDelaySec > 0) {
    const ceilings = REDEMPTION_SETTLEMENT_HORIZON_CEILING_SEC;
    const observedModel = settlementDelaySec <= ceilings.immediate ? "immediate"
      : settlementDelaySec <= ceilings["same-day"] ? "same-day"
      : settlementDelaySec <= ceilings.days ? "days" : "queued";
    settlementModel = resolveMoreConservativeRedemptionSettlement(settlementModel, observedModel);
  }
  const staticFields = resolveStaticFields(stablecoinId, config, settlementModel, reserveSnapshotMetadata, now, liveMetadata, fiatReferences);
  const cooldownQueue = config.cooldownQueue === true && settlementDelaySec !== 0;
  const scoringFamily = cooldownQueue ? "queue-redeem" : config.routeFamily;
  const scored = computeRedemptionBackstopScore({
    routeFamily: scoringFamily,
    accessScore: staticFields.accessScore,
    settlementScore: staticFields.settlementScore,
    executionCertaintyScore: staticFields.executionCertaintyScore,
    capacityScore: constrainedCapacityScoring.score,
    outputAssetQualityScore: staticFields.outputAssetQualityScore,
    costScore: staticFields.costScore,
    totalScoreCap: config.totalScoreCap,
    executableCapacityUsd: capacity.scoringCapacityUsd,
    modeledExitSizeUsd,
  });
  const eventualCapacityScoring = computeCapacityScore({
    immediateCapacityUsd: capacity.settlementBoundUnproven ? null : capacity.eventualCapacityUsd ?? null,
    immediateCapacityRatio: capacity.settlementBoundUnproven ? null : capacity.eventualCapacityRatio ?? null,
  });
  const eventualRedeemabilityScore =
    eventualCapacityScoring.score == null
      ? null
      : computeRedemptionBackstopScore({
          routeFamily: scoringFamily,
          accessScore: staticFields.accessScore,
          settlementScore: staticFields.settlementScore,
          executionCertaintyScore: staticFields.executionCertaintyScore,
          capacityScore: eventualCapacityScoring.score,
          outputAssetQualityScore: staticFields.outputAssetQualityScore,
          costScore: staticFields.costScore,
          totalScoreCap: config.totalScoreCap,
          executableCapacityUsd: capacity.eventualCapacityUsd ?? null,
          modeledExitSizeUsd,
        }).score;
  let resolutionState: RedemptionBackstopEntry["resolutionState"] =
    scored.score != null
      ? "resolved"
      : capacity.resolutionState === "resolved" && eventualRedeemabilityScore == null
        ? "missing-capacity"
        : capacity.resolutionState;
  let score = scored.score;
  let capsApplied = [...constrainedCapacityScoring.capsApplied, ...scored.capsApplied];
  // The fallback cost score stands in for an unavailable fiat reference; name it (R4).
  if (staticFields.notes.includes(REDEMPTION_COST_FIAT_REFERENCE_UNAVAILABLE_NOTE)) capsApplied.push("cost-reference-unavailable");
  const holderEligibility = config.holderEligibility ?? resolveDefaultHolderEligibility(config);
  const hasStrongLiveDirectRoute = capacity.immediateCapacityUsd != null && isStrongLiveDirectRoute({
    capacityConfidence: capacity.capacityConfidence,
    capacityKind: capacity.capacityKind,
    sourceMode: capacity.sourceMode,
    accessModel: config.accessModel,
    settlementModel,
  });
  const routeSuspension = resolveReviewedRouteSuspension(config, redemptionRouteId(stablecoinId, config.routeFamily), now);
  const staticRouteStatus: RedemptionRouteStatusEvidence = {
    routeStatus: routeSuspension ? "suspended" :
      capacity.routeStatus === "unknown" && !capacity.routeStatusSource
        ? "unknown"
        : resolutionState === "resolved"
          ? (config.routeStatus === "suspended" ? "unknown" : config.routeStatus ?? "open")
          : "unknown",
    routeStatusSource: routeSuspension ? "operator-notice" : "static-config",
    ...(routeSuspension ? { routeStatusReason: routeSuspension.reason, routeStatusReviewedAt: routeSuspension.reviewedAt } : {}),
  };
  // Fee-only reserve readers can still observe route status independently of
  // the unquantified capacity model. Keep the already-admitted evidence and
  // its reserve generation without reviving any historical capacity amount.
  const reserveRouteStatus = config.capacityModel.kind === "unquantified" ? liveMetadata : capacity;
  const statusEvidence = directObservation ? liveMetadata : reserveRouteStatus;
  const liveRouteStatus: RedemptionRouteStatusEvidence | null =
    statusEvidence.routeStatus && statusEvidence.routeStatusSource
      ? {
          routeStatus: statusEvidence.routeStatus,
          routeStatusSource: statusEvidence.routeStatusSource,
          ...(statusEvidence.routeStatusReason ? { routeStatusReason: statusEvidence.routeStatusReason } : {}),
          ...(statusEvidence.routeStatusReviewedAt ? { routeStatusReviewedAt: statusEvidence.routeStatusReviewedAt } : {}),
        }
      : null;
  const mergedRouteStatus = mergeRedemptionRouteStatus({
    staticEvidence: staticRouteStatus,
    liveEvidence: routeSuspension ? null : liveRouteStatus,
    severeMarketImplied: routeSuspension ? null : options.routeAvailability ?? null,
    allowSevereMarketOpenException: !liveMetadata.heldReading && hasStrongLiveDirectRoute && liveRouteStatus?.routeStatus === "open",
  });
  const routeStatus = mergedRouteStatus.routeStatus;
  const routeStatusSource = mergedRouteStatus.routeStatusSource;
  const routeStatusReason = mergedRouteStatus.routeStatusReason;
  const routeStatusReviewedAt = mergedRouteStatus.routeStatusReviewedAt;

  const liveRouteStatusImpaired = !routeSuspension && liveRouteStatus != null
    && liveRouteStatus.routeStatus !== "open"
    && liveRouteStatus.routeStatus !== "unknown";
  if (mergedRouteStatus.impaired && (
    resolutionState === "resolved" || options.routeAvailability != null || liveRouteStatusImpaired
  )) {
    resolutionState = "impaired";
    score = null;
    const translatedCaps = mergedRouteStatus.capsApplied.map((cap) =>
      cap === "route-status-impairment" ? "live-route-status-impairment" : cap,
    );
    capsApplied = [...capsApplied, ...translatedCaps];
  }

  const routeExitCorrelation = config.routeExitCorrelation ?? inferDefaultRouteExitCorrelation(config);
  const baseCapacityProfile = capacity.capacityProfile
    ? {
        ...capacity.capacityProfile,
        ...(modeledExitSizeUsd != null ? { modeledExitSizeUsd } : {}),
        ...(capacity.settlementBoundUnproven ? { settlementBoundUnproven: true as const } : {}),
      }
    : undefined;
  // Every observer pays a dollar coin and is valued at that coin's price. The exit lane charges
  // the payout discount itself, so its curve needs the coins paid, up to all issued coins.
  const grossObservedCapacityUsd = admittedObservation && capacity.scoringCapacityUsd != null
    ? Math.min(decimalNumberFromBigInt(admittedObservation.capacityRaw, admittedObservation.underlyingDecimals), supplyUsd ?? Infinity) : null;
  const exitRouteObservation = liveMetadata.v9SfrxusdCrosschainRouteState
    ? buildSfrxusdCrosschainV9ExitRouteObservation({
        state: liveMetadata.v9SfrxusdCrosschainRouteState,
        modeledExitSizeUsd,
        routeStatus,
        resolutionState,
        now,
      })
    : buildRedemptionExitRouteObservation({
        stablecoinId,
        config: {
          ...config, settlementModel,
          // The FX pool ceiling prices delayed inventory only. An open-market
          // quote retains its own same-block fee and its own freshness gates.
          ...(mentoFpmmIds.has(stablecoinId) && capacity.capacityKind !== "documented-bound"
            ? { v9RouteCostTerms: undefined } : {}),
        },
        capacityProfile: baseCapacityProfile,
        scoringCapacityUsd: grossObservedCapacityUsd ?? capacity.scoringCapacityUsd,
        supplyUsd,
        routeStatus,
        resolutionState,
        sourceMode: capacity.sourceMode,
        capacityConfidence: capacity.capacityConfidence,
        ...(capacity.capacityKind ? { capacityKind: capacity.capacityKind } : {}),
        ...(capacity.freshnessKind ? { freshnessKind: capacity.freshnessKind } : {}),
        ...(capacity.evidenceObservedAt != null ? { evidenceObservedAt: capacity.evidenceObservedAt } : {}),
        ...(capacity.settlementDelaySec != null ? { settlementDelaySec: capacity.settlementDelaySec } : {}),
        ...(capacity.settlementBoundUnproven
          ? { settlementBoundUnproven: true }
          : {}),
        ...(liveMetadata.v9OutputValuation ? { outputValuation: liveMetadata.v9OutputValuation } : {}),
        executionChain: descriptor?.chain ?? (capacity.consumedReserveCapacity ? liveMetadata.executionChain : undefined),
        ...(capacity.consumedReserveCapacity && liveMetadata.capacityValueBasis
          ? { capacityValueBasis: liveMetadata.capacityValueBasis } : {}),
        ...(grossObservedCapacityUsd != null ? { capacityValueBasis: "gross-input" as const } : {}),
        ...(capacity.sharedResourceKey ? { sharedResourceKey: capacity.sharedResourceKey } : {}),
        resolvedFeeBps: observerModel ? (outputBound ? admittedObservation?.allInFeeBps ?? null : null) : staticFields.feeBps,
        fiatReferences,
        now,
        evidenceClockSec,
      });
  const capacityProfile = baseCapacityProfile
    ? {
        ...baseCapacityProfile,
        ...(exitRouteObservation ? { exitRouteObservations: [exitRouteObservation] } : {}),
      }
    : undefined;
  const capacityBasis = resolveCapacityBasis(config.routeFamily, config.capacityModel, capacity.capacityConfidence);
  const confidence = deriveModelConfidenceWithDetails({
    resolutionState,
    capacityConfidence: capacity.capacityConfidence,
    feeConfidence: staticFields.feeConfidence,
    routeStatus,
    routeStatusSource,
    capacityUsd: capacity.immediateCapacityUsd,
    reviewedAt: config.reviewedAt,
    holderEligibility,
    sourceMode: capacity.sourceMode,
    freshnessKind: capacity.freshnessKind,
    now,
  });
  const modelConfidence = confidence.modelConfidence;
  const notes = dedupNotes([
    ...(REDEMPTION_BACKSTOP_NOTES[stablecoinId] ?? []),
    ...capacity.notes,
    ...staticFields.notes,
    ...mergedRouteStatus.notes,
    ...(admittedObservation
      ? [
          `${descriptor!.observerId} observation block ${admittedObservation.blockNumber}; native capacity state ${admittedObservation.capacityState}`,
          `${descriptor!.observerId} diagnostics: ${JSON.stringify(admittedObservation.diagnostics)}`,
        ]
      : []),
  ]);

  const entry: RedemptionBackstopSnapshotEntry = {
    stablecoinId,
    ...(!observerModel && options.reserveInput && (
      (!routeSuspension && (capacity.consumedReserveCapacity || capacity.undatedCapacityCapUsd != null))
      || staticFields.selectedLiveFee
      || ((capacity.consumedReserveRouteStatus || config.capacityModel.kind === "unquantified") &&
        !routeSuspension && mergedRouteStatus.routeStatus === reserveRouteStatus.routeStatus && (
          mergedRouteStatus.routeStatusSource === reserveRouteStatus.routeStatusSource
          || (reserveRouteStatus.routeStatus === "unknown" && !reserveRouteStatus.routeStatusSource && mergedRouteStatus.routeStatusSource === "static-config")
        ))
      || (!routeSuspension && exitRouteObservation && (liveMetadata.v9SfrxusdCrosschainRouteState || liveMetadata.v9OutputValuation))
    ) ? { reserveInput: {
      ...options.reserveInput,
      ...(!routeSuspension && capacity.undatedCapacityCapUsd != null ? { undatedCapacityCapUsd: capacity.undatedCapacityCapUsd } : {}),
    } } : {}),
    score,
    dexLiquidityScore,
    accessScore: staticFields.accessScore,
    settlementScore: staticFields.settlementScore,
    executionCertaintyScore: staticFields.executionCertaintyScore,
    capacityScore: constrainedCapacityScoring.score,
    outputAssetQualityScore: staticFields.outputAssetQualityScore,
    costScore: publishedCostScore(config, staticFields),
    routeFamily: config.routeFamily,
    accessModel: config.accessModel,
    settlementModel,
    executionModel: config.executionModel,
    outputAssetType: config.outputAssetType,
    provider: capacity.provider,
    sourceMode: capacity.sourceMode,
    resolutionState,
    routeStatus,
    routeStatusSource,
    ...(mentoFpmmIds.has(stablecoinId) && routeStatusSource === "market-implied" &&
      options.routeAvailability?.outputImpairedDependencyId != null && capacity.consumedReserveCapacity &&
      capacity.routeStatusSource === "onchain" && capacity.settlementDelaySec != null &&
      (capacity.routeStatus === "open" || capacity.routeStatus === "paused")
      ? { mentoPoolStatus: capacity.routeStatus } : {}),
    ...(routeStatusReason ? { routeStatusReason } : {}),
    ...(routeStatusReviewedAt ? { routeStatusReviewedAt } : {}),
    holderEligibility,
    capacityConfidence: capacity.capacityConfidence,
    ...(capacity.capacityRejectionReason ? { capacityRejectionReason: capacity.capacityRejectionReason } : {}),
    ...(capacityBasis ? { capacityBasis } : {}),
    capacitySemantics: capacity.capacitySemantics,
    feeConfidence: staticFields.feeConfidence,
    feeModelKind: staticFields.feeModelKind,
    modelConfidence,
    confidenceDetails: confidence.confidenceDetails,
    immediateCapacityUsd: capacity.immediateCapacityUsd,
    immediateCapacityRatio: capacity.immediateCapacityRatio,
    ...(capacityProfile ? { capacityProfile } : {}),
    eventualRedeemabilityScore,
    ...(capacity.capacityKind ? { capacityKind: capacity.capacityKind } : {}),
    ...(capacity.freshnessKind ? { freshnessKind: capacity.freshnessKind } : {}),
    ...(capacity.sourceTimestamp != null ? { sourceTimestamp: capacity.sourceTimestamp } : {}),
    ...(capacity.sourceUrls && capacity.sourceUrls.length > 0 ? { sourceUrls: capacity.sourceUrls } : {}),
    ...(capacity.settlementDelaySec != null ? { settlementDelaySec: capacity.settlementDelaySec } : {}),
    ...(capacity.queueDepthUsd != null ? { queueDepthUsd: capacity.queueDepthUsd } : {}),
    ...(capacity.dailyLimitUsd != null ? { dailyLimitUsd: capacity.dailyLimitUsd } : {}),
    ...(capacity.minRedeemUsd != null ? { minRedeemUsd: capacity.minRedeemUsd } : {}),
    ...(capacity.liveHolderEligibility ? { liveHolderEligibility: capacity.liveHolderEligibility } : {}),
    feeBps: staticFields.feeBps,
    feeDescription: staticFields.feeDescription,
    ...(staticFields.costScenarioScores ? { costScenarioScores: staticFields.costScenarioScores } : {}),
    routeExitCorrelation,
    queueEnabled: staticFields.queueEnabled || cooldownQueue,
    methodologyVersion: REDEMPTION_BACKSTOP_METHODOLOGY_VERSION,
    updatedAt: now,
    ...(admittedObservation && outputBound ? {
      sourceTimestamp: admittedObservation.sourceTimestamp,
      sourceUrls: admittedObservation.sourceUrls,
      freshnessKind: admittedObservation.freshnessKind,
    } : {}),
    ...(staticFields.docs ? { docs: staticFields.docs } : {}),
    notes,
    capsApplied,
  };
  // Deduplicate the selected public provenance list without rewriting retained evidence.
  if (entry.sourceUrls && entry.sourceUrls.length > 1) {
    entry.sourceUrls = [...new Set(entry.sourceUrls)];
  }
  if (routeSuspension) {
    // Unavailable on this rail, not measured zero; separately produced channels remain independent.
    entry.score = null;
    entry.capacityScore = null;
    entry.eventualRedeemabilityScore = null;
    entry.immediateCapacityUsd = null;
    entry.immediateCapacityRatio = null;
    entry.resolutionState = "impaired";
    if (entry.capacityProfile) {
      entry.capacityProfile = {
        scoringHorizon: "unknown",
        capacityProfileConfidence: entry.capacityProfile.capacityProfileConfidence,
        immediateUsd: null, dailyLimitUsd: null, queuedUsd: null, eventualUsd: null, scoringUsd: null,
        ...(modeledExitSizeUsd != null ? { modeledExitSizeUsd } : {}),
      };
    }
    entry.capsApplied = ["reviewed-route-suspension"];
  }
  let finalizedEntry = entry;
  if (entry.capacityProfile && !entry.capacityProfile.exitRouteObservations) {
    const derived = deriveSupplyModelExitRouteObservation(entry, now, fiatReferences, config);
    if (derived) {
      finalizedEntry = { ...entry, capacityProfile: { ...entry.capacityProfile, exitRouteObservations: [derived] } };
    }
  }
  const executionRoutes = await observeReviewedExitExecutionRoutes({
    assetId: stablecoinId, circulatingUsd: supplyUsd, clockSec: now, db, signal: options.signal, rpcOptions: options.rpcOptions,
    stablecoinsCache: options.stablecoinsCache, envelope: options.exitExecutionEnvelope, reviews: options.exitExecutionReviews,
    onProviderFailure: options.onExitProviderFailure,
    loadPreviousRoutes: async () => {
      try {
        const { map } = await selectAdmittedRedemptionBackstopRun(db, new Set([stablecoinId]));
        // A redemption that is not open, or newer admitted terms that are dearer or smaller than the older exit, end the hold.
        const { canUseCapacity, canUseFee, evidenceObservedAt, immediateRedeemableUsd, immediateRedeemableRatio, redemptionFeeBps } = liveMetadata;
        const liveUsd = canUseCapacity ? immediateRedeemableUsd ?? (immediateRedeemableRatio ?? Infinity) * (supplyUsd ?? 0) : Infinity;
        const liveFeeBps = canUseFee ? redemptionFeeBps ?? 0 : 0;
        return (map[stablecoinId]?.capacityProfile?.exitRouteObservations ?? []).filter(({ executableUsd, executionCertificate, requestedNotionalUsd }) => {
          const point = executionCertificate?.points.find((entry) => entry.requestedNotionalUsd === requestedNotionalUsd);
          const withheld = Number(point?.fees.find(({ kind }) => kind === "vault-withdrawal-haircut")?.rawUnits ?? 0);
          // Compare fee with fee: the total cost also holds the payout discount. Whole basis points absorb raw-unit rounding.
          const heldFeeBps = withheld > 0 ? Math.ceil((withheld / (withheld + Number(point?.outputs[0]?.rawUnits ?? 0))) * 10_000) : 0;
          return !liveRouteStatusImpaired && !(evidenceObservedAt != null && evidenceObservedAt > (executionCertificate?.source.timestamp ?? 0) &&
            (liveFeeBps > heldFeeBps || liveUsd < executableUsd));
        });
      } catch (error) {
        logWorkerEventArgs("lib", "warn", `[redemption-backstop] No previous vault reading to hold for ${stablecoinId}`, error);
        return null;
      }
    },
  });
  if (executionRoutes.observations.length > 0) {
    const routeObservations = [...(finalizedEntry.capacityProfile?.exitRouteObservations ?? [])];
    for (const observation of executionRoutes.observations) {
      const existingIndex = routeObservations.findIndex((route) => route.routeId === observation.routeId);
      // A source-pinned review may certify this exact primary rail. A failed
      // simulation is not a positive revision and never erases retained terms.
      if (existingIndex < 0) routeObservations.push(observation);
      else if (observation.scoreEligible) routeObservations[existingIndex] = observation;
    }
    finalizedEntry = { ...finalizedEntry, capacityProfile: {
      ...(finalizedEntry.capacityProfile ?? { scoringHorizon: "unknown", capacityProfileConfidence: "heuristic" }),
      exitRouteObservations: routeObservations,
    } };
  }
  if (executionRoutes.failures.length > 0) {
    const unsupportedReasons: Record<string, number> = {};
    finalizedEntry.executionRouteFailures = executionRoutes.failures.map(({ modelId, reason, responsibility, priceLeg }) => {
      unsupportedReasons[reason] = (unsupportedReasons[reason] ?? 0) + 1;
      return { modelId, reason, responsibility, ...(priceLeg ? { priceLeg } : {}) };
    });
    finalizedEntry.exitRouteObservationCoverage = { unsupportedReasons };
  }
  if (admittedObservation && finalizedEntry.routeStatusSource === admittedObservation.routeStatusSource &&
      finalizedEntry.routeStatus === admittedObservation.routeStatus) {
    options.onDirectObserverExecution?.("consumed");
  }
  return finalizedEntry;
}

function inferDefaultRouteExitCorrelation(
  config: Pick<RedemptionBackstopConfig, "routeFamily" | "outputAssetType">,
): RedemptionBackstopEntry["routeExitCorrelation"] {
  if (config.routeFamily === "offchain-issuer") return "independent-issuer-rail";
  if (config.routeFamily === "psm-swap") return "same-stablecoin-pool-backing";
  if (config.routeFamily === "stablecoin-redeem" && config.outputAssetType === "stable-single") {
    return "wrapper-to-parent-dependency";
  }
  if (config.routeFamily === "basket-redeem" || config.routeFamily === "collateral-redeem") {
    return "same-protocol-liquidity";
  }
  return "unknown";
}

function dedupNotes(notes: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const note of notes) {
    if (seen.has(note)) continue;
    seen.add(note);
    out.push(note);
  }
  return out;
}

export function buildFailedRedemptionBackstopEntry(
  stablecoinId: string,
  config: RedemptionBackstopConfig,
  now = Math.floor(Date.now() / 1000),
): RedemptionBackstopEntry {
  const settlementModel = resolveReviewedRedemptionSettlement(config, now);
  const staticFields = resolveStaticFields(stablecoinId, config, settlementModel, null, now);
  // A failed row contains no admitted measurement, regardless of declared capabilities.
  const capacityConfidence = "heuristic" as const;
  const capacityBasis = resolveCapacityBasis(config.routeFamily, config.capacityModel, capacityConfidence);
  const capacitySemantics = resolveCapacitySemantics(config.capacityModel);
  const resolutionState: RedemptionBackstopEntry["resolutionState"] = "failed";
  const holderEligibility = config.holderEligibility ?? resolveDefaultHolderEligibility(config);

  const entry: RedemptionBackstopEntry = {
    stablecoinId,
    score: null,
    dexLiquidityScore: null,
    accessScore: staticFields.accessScore,
    settlementScore: staticFields.settlementScore,
    executionCertaintyScore: staticFields.executionCertaintyScore,
    capacityScore: null,
    outputAssetQualityScore: staticFields.outputAssetQualityScore,
    costScore: publishedCostScore(config, staticFields),
    routeFamily: config.routeFamily,
    accessModel: config.accessModel,
    settlementModel,
    executionModel: config.executionModel,
    outputAssetType: config.outputAssetType,
    provider: REDEMPTION_BACKSTOP_PROVIDER_IDS.SYNC_ERROR,
    sourceMode: "static",
    resolutionState,
    routeStatus: "unknown",
    routeStatusSource: "static-config",
    holderEligibility,
    capacityConfidence,
    ...(capacityBasis ? { capacityBasis } : {}),
    capacitySemantics,
    feeConfidence: staticFields.feeConfidence,
    feeModelKind: staticFields.feeModelKind,
    modelConfidence: deriveModelConfidence({
      resolutionState,
      capacityConfidence,
      feeConfidence: staticFields.feeConfidence,
    }),
    immediateCapacityUsd: null,
    immediateCapacityRatio: null,
    feeBps: staticFields.feeBps,
    feeDescription: staticFields.feeDescription,
    queueEnabled: staticFields.queueEnabled,
    methodologyVersion: REDEMPTION_BACKSTOP_METHODOLOGY_VERSION,
    updatedAt: now,
    ...(staticFields.docs ? { docs: staticFields.docs } : {}),
    notes: [
      ...(REDEMPTION_BACKSTOP_NOTES[stablecoinId] ?? []),
      "Latest redemption-backstop sync failed; stale resolved data was intentionally cleared until the next successful refresh",
    ],
    capsApplied: [],
  };
  return entry;
}
