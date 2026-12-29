import { projectMentoMarketPhase } from "../lib/redemption-backstop-capacity/mento-phase";
import { logWorkerEventArgs } from "../lib/structured-log";
import { ZodError } from "zod";
import { getConfiguredRedemptionBackstopIds, getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { REDEMPTION_SEVERE_ACTIVE_DEPEG_BPS } from "@shared/lib/report-card-active-depeg";
import { DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/cron-cadences";
import { REDEMPTION_BACKSTOP_RESOLVE_CONCURRENCY } from "@shared/lib/cron-jobs";
import { STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { resolveCapacityConfidence } from "@shared/lib/redemption-backstop-confidence";
import { REDEMPTION_BACKSTOP_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/redemption-backstop.generated";
import { REDEMPTION_BACKSTOP_PROVIDER_IDS } from "@shared/lib/redemption-backstop-providers";
import { getLiveReserveAdapterMetadata } from "@shared/lib/live-reserve-adapter-metadata";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { toErrorMessage } from "@shared/lib/error-utils";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { loadV9CandidateMethodologyPolicy } from "@shared/lib/safety-score-v9/policy";
import { validateExitExecutionModelReviews } from "@shared/lib/safety-score-v9/exit-execution";
import exitExecutionModelReviews from "@shared/data/safety-score-v9/exit-execution-model-reviews-v1.json";
import {
  REDEMPTION_BACKSTOP_COMPONENT_WEIGHTS,
  REDEMPTION_ROUTE_FAMILY_CAPS,
} from "@shared/lib/redemption-backstop-scoring";
import type { RedemptionReserveRunMetadata } from "@shared/types/reserve-input";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import type { CronProgressReporter, CronResult } from "../lib/cron-logger";
import { createCronResult, type CronMetadataRecord } from "../lib/cron-result";
import { loadDexLiquidityScores } from "../lib/dex-liquidity";
import { createRedemptionEvidenceIndex } from "../lib/redemption-backstop/live-metadata";
import { AcceptedReserveViewError, acceptedReserveMetadataMap, consumedReserveInput, loadAcceptedReserveGeneration } from "../lib/accepted-reserve-generation";
import { upsertRedemptionBackstopSnapshots, validateRedemptionBackstopSnapshot } from "../lib/redemption-backstops-store-write";
import {
  applyOutputDependencyResolution,
  buildFailedRedemptionBackstopEntry,
  buildRedemptionBackstopEntry,
  resolveRedemptionBackstopEntry,
} from "../lib/redemption-backstop/sources";
import {
  buildRedemptionCurrentDepegObservationMap,
  formatUtcDate,
  loadSevereActiveDepegAvailabilityMap,
} from "../lib/redemption-backstop/availability";
import { REDEMPTION_ROUTE_STATUS_PRODUCER, type DirectObserverExecutionEvent } from "../lib/redemption-backstop/route-status";
import { hasUsableStablecoinsPayload, loadStablecoinsCache } from "../lib/stablecoins-cache";
import { throwIfAborted } from "../lib/abort";
import { mapWithConcurrency } from "../lib/concurrency";
import { fnv1aHash } from "../lib/hash";
import type { EvmRpcOptions } from "../lib/evm-rpc";
import { safeErrorMessage } from "../lib/safe-error-message";
import type { ExitProviderFailure } from "../lib/exit-execution/erc4626-instant";
import { withExitExecutionTiming } from "../lib/exit-execution/runtime";
import { EvmCodeIdentityError } from "../lib/evm-code-identity-error";

const MISSING_CAPACITY_OK_RATIO = 0.01;

// A type alias (not an interface) so the reason stays assignable to cron metadata records.
type RouteFailureReason = {
  code: string;
  message: string;
  schemaPath?: string;
  schemaReason?: string;
};

function describeRouteFailure(error: unknown): RouteFailureReason {
  const issue = error instanceof ZodError ? error.issues[0] : undefined;
  return {
    code: issue ? "redemption-snapshot-schema-invalid" :
      error instanceof EvmCodeIdentityError ? error.rejectionCode : "route-resolution-failed",
    message: safeErrorMessage(error, 240).slice(0, 240),
    ...(issue ? { schemaPath: issue.path.join(".") || "$", schemaReason: issue.code } : {}),
  };
}

const DEX_LIQUIDITY_FRESHNESS_SEC = DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC;
const STRUCTURAL_MISSING_CAPACITY_REASONS = new Set<string>([
  // Deterministic evidence-model verdicts, each produced only after this
  // run's checks executed: the validated marker asserts the route has no
  // provable completion bound; the observer lanes carry no all-in cost probe;
  // display-only capacity kinds and payout vocabularies that cannot bind the
  // complete configured output set are capability facts.
  "settlement-bound-unproven",
  "all-in-cost-unobserved",
  "route-output-identity-unobserved",
  "unsupported-capacity-kind",
]);

const CAPABILITY_STRUCTURAL_KINDS = new Set<string>([
  "unquantified-model",
  "diagnostic-only-observer",
  "adapter-without-capacity-telemetry",
]);

/** Adapter params that configure a live capacity read for the coin. */
const REDEMPTION_CAPACITY_PARAM_KEYS = [
  "redemption",
  "redemptionCapacity",
  "redemptionBridge",
  "redemptionBridgeBasket",
] as const;

/**
 * Structural vs runtime missing capacity, derived only from published row
 * facts, the configured capacity model and registry capability declarations —
 * never from stablecoin IDs. Structural rows are missing-capacity by
 * construction (authored `unquantified` model, diagnostic-only observer lane,
 * adapter that cannot emit route-capacity telemetry for this coin, or a
 * deterministic evidence-model rejection reason); runtime rows depend on this
 * run's observation and are the only ones the coverage floor grades.
 */
export function structuralMissingCapacityKind(entry: RedemptionBackstopEntry): string | null {
  if (entry.provider === REDEMPTION_BACKSTOP_PROVIDER_IDS.UNQUANTIFIED_MODEL) return "unquantified-model";
  const capacityModel = getRedemptionBackstopConfig(entry.stablecoinId)?.capacityModel;
  if (capacityModel?.kind === "executable-observer" && capacityModel.capacityUse === "diagnostic-only") {
    return "diagnostic-only-observer";
  }
  if (capacityModel?.kind === "reserve-sync-metadata") {
    const liveConfig = WORKER_TRACKED_META_BY_ID.get(entry.stablecoinId)?.liveReservesConfig;
    const telemetry = liveConfig ? getLiveReserveAdapterMetadata(liveConfig.adapter)?.redemptionTelemetry : null;
    const params = liveConfig?.params;
    const paramsCarryRedemption = params != null && typeof params === "object" &&
      REDEMPTION_CAPACITY_PARAM_KEYS.some((key) => key in params);
    if (telemetry && (telemetry.capacity === "none" || ("capacityParamsGated" in telemetry
      && telemetry.capacityParamsGated === true && !paramsCarryRedemption))) {
      return "adapter-without-capacity-telemetry";
    }
  }
  if (entry.capacityRejectionReason != null &&
    STRUCTURAL_MISSING_CAPACITY_REASONS.has(entry.capacityRejectionReason)) {
    return entry.capacityRejectionReason;
  }
  return null;
}

function getAllowedMissingCapacityCount(configuredCount: number): number {
  if (configuredCount <= 0) return 0;
  return Math.max(1, Math.ceil(configuredCount * MISSING_CAPACITY_OK_RATIO));
}

/**
 * Run-manifest digests hash `stableJsonStringifyV1` bytes. The retired
 * locale-ordered encoder sorted keys differently, so the marker below tells
 * readers which encoding produced a stored hash.
 */
const MANIFEST_HASH_ENCODING = "stable-json-v1";

function stableHash(value: unknown): string {
  return fnv1aHash(stableJsonStringifyV1(value));
}

const METADATA_LIST_CAP = 25;

function capStringList(values: readonly string[], limit = METADATA_LIST_CAP): string[] {
  return values.slice(0, limit);
}

function cappedList<K extends string>(
  key: K,
  ids: readonly string[],
): Record<string, string[] | boolean> {
  return ids.length > 0 ? { [key]: capStringList(ids), [`${key}Truncated`]: ids.length > METADATA_LIST_CAP } : {};
}

/** Compaction keeps the first entries of a map, so the largest counts lead. */
const byCountDescending = (counts: Record<string, number>) =>
  Object.fromEntries(Object.entries(counts).sort(([, left], [, right]) => right - left));

function buildRegistryMetadata(
  configuredIds: readonly string[],
  configById: Map<string, ReturnType<typeof getRedemptionBackstopConfig>>,
) {
  const familyCounts: Record<string, number> = {};
  let strongProxyCount = 0;
  let heuristicCount = 0;
  const registryDigest = [...configuredIds].sort().map((stablecoinId) => {
    const config = configById.get(stablecoinId);
    if (!config) return [stablecoinId, "missing"];
    familyCounts[config.routeFamily] = (familyCounts[config.routeFamily] ?? 0) + 1;
    const confidence = resolveCapacityConfidence(config.capacityModel);
    if (confidence === "heuristic") {
      heuristicCount += 1;
    } else {
      strongProxyCount += 1;
    }
    return {
      stablecoinId,
      config,
      resolvedCapacityConfidence: confidence,
    };
  });

  return {
    manifestHashEncoding: MANIFEST_HASH_ENCODING,
    registryHash: stableHash(registryDigest),
    familyCounts,
    strongProxyCount,
    heuristicCount,
    validatorVersion: 4,
    configMethodologyVersion: REDEMPTION_BACKSTOP_METHODOLOGY_VERSION,
    v4ScoringParametersHash: stableHash({
      componentWeights: REDEMPTION_BACKSTOP_COMPONENT_WEIGHTS,
      routeFamilyCaps: REDEMPTION_ROUTE_FAMILY_CAPS,
    }),
  };
}

export async function syncRedemptionBackstops(
  db: D1Database,
  signal: AbortSignal,
  rpcOptions?: EvmRpcOptions,
  reportProgress?: CronProgressReporter,
): Promise<CronResult> {
  throwIfAborted(signal);
  const startedAt = Date.now();
  const now = Math.floor(startedAt / 1000);
  const inputFailure = (reason: string) => createCronResult({
    status: "error",
    metadata: { reason, latencySummary: { loadInputsMs: Date.now() - startedAt } },
  });
  await reportProgress?.({ stage: "loading-redemption-reserves" });
  let acceptedReserveGeneration;
  try {
    acceptedReserveGeneration = await loadAcceptedReserveGeneration(db);
  } catch (error) {
    return inputFailure(error instanceof AcceptedReserveViewError ? error.reason : "accepted-reserve-view-unavailable");
  }

  await reportProgress?.({ stage: "loading-redemption-stablecoins" });
  const stablecoinsCache = await loadStablecoinsCache(db, {
    mode: "strict",
  });
  if (!hasUsableStablecoinsPayload(stablecoinsCache)) {
    return inputFailure(`stablecoins-cache:${stablecoinsCache.reason}`);
  }
  const supplyMaxAgeSec = STABLECOINS_GENERATION_CONSUMER_MAX_AGE_SEC;
  const supplyUpdatedAt = stablecoinsCache.updatedAt;
  if (
    supplyUpdatedAt == null ||
    !Number.isSafeInteger(supplyUpdatedAt) ||
    supplyUpdatedAt <= 0 ||
    supplyUpdatedAt > now ||
    now - supplyUpdatedAt > supplyMaxAgeSec
  ) {
    return inputFailure("stablecoins-cache:invalid-supply-generation");
  }

  const configuredIds = getConfiguredRedemptionBackstopIds();
  const configById = new Map(
    configuredIds.map((stablecoinId) => [stablecoinId, getRedemptionBackstopConfig(stablecoinId)]),
  );
  const stablecoinAssetById = new Map(stablecoinsCache.payload.peggedAssets.map((asset) => [asset.id, asset]));
  const exitExecutionEnvelope = loadV9CandidateMethodologyPolicy(now);
  const exitExecutionReviews = validateExitExecutionModelReviews(exitExecutionModelReviews, exitExecutionEnvelope);
  const currentDepegObservationsById = buildRedemptionCurrentDepegObservationMap({
    peggedAssets: stablecoinsCache.payload.peggedAssets,
    fxFallbackRates: stablecoinsCache.payload.fxFallbackRates,
    fxReferenceObservations: stablecoinsCache.payload.fxReferenceObservations,
    stablecoinsGenerationAt: stablecoinsCache.updatedAt,
    now,
  });
  const preloadWarnings: string[] = [];
  let dexLiquidityMap: Awaited<ReturnType<typeof loadDexLiquidityScores>>["map"] = {};
  let latestUpdatedAt: number | null = null;
  await reportProgress?.({ stage: "loading-redemption-liquidity" });
  try {
    const dexSnapshot = await loadDexLiquidityScores(db);
    dexLiquidityMap = dexSnapshot.map;
    latestUpdatedAt = dexSnapshot.latestUpdatedAt;
  } catch (error) {
    const message = toErrorMessage(error);
    logWorkerEventArgs("handler", "warn", "[sync-redemption-backstops] DEX liquidity preload failed; continuing without DEX input:", error);
    preloadWarnings.push(`dex-liquidity:${message}`);
  }

  const reserveSnapshotMetadataById = acceptedReserveMetadataMap(acceptedReserveGeneration, now);
  const evidenceFor = createRedemptionEvidenceIndex(acceptedReserveGeneration, reserveSnapshotMetadataById, now);

  await reportProgress?.({ stage: "loading-redemption-availability" });
  const routeAvailabilityById = await loadSevereActiveDepegAvailabilityMap(
    db,
    formatUtcDate(now),
    currentDepegObservationsById,
    { metadataById: reserveSnapshotMetadataById, now, evidenceFor },
  );
  const registryMetadata = buildRegistryMetadata(configuredIds, configById);

  // Staleness is tracked for operational visibility (degraded-run signal +
  // metadata) and does not suppress the route score. Aligns with the
  // report-card path, which also uses the last-known DEX score when stale —
  // see the native capture at `worker/src/lib/safety-score-v9/capture.ts`.
  let liquidityStale = false;
  if (latestUpdatedAt == null) {
    logWorkerEventArgs("handler", "warn", "[sync-redemption-backstops] Liquidity data is missing");
    liquidityStale = true;
  } else {
    const ageSec = now - latestUpdatedAt;
    if (ageSec < 0) {
      // A generation clock ahead of this run (skew, restored or backfilled
      // publication) cannot be evidence that the generation is current.
      logWorkerEventArgs("handler", "warn", `[sync-redemption-backstops] Liquidity data is future-dated (ahead: ${-ageSec}s)`);
      liquidityStale = true;
    } else if (ageSec > DEX_LIQUIDITY_FRESHNESS_SEC) {
      logWorkerEventArgs("handler", "warn", `[sync-redemption-backstops] Liquidity data is stale (age: ${ageSec}s)`);
      liquidityStale = true;
    }
  }

  const resolveStartedAt = Date.now();
  let completedCount = 0;
  let lastReportedCount = 0;
  let lastProgressAtMs = Date.now();
  let progressReporting = Promise.resolve();
  const exitProviderFailures: Record<string, number> = {};
  let exitProviderExhausted = 0;
  const onExitProviderFailure = ({ provider, reason, exhausted }: ExitProviderFailure) => {
    // Flat "<host> <reason>" keys survive cron metadata compaction; nested maps do not.
    const key = `${provider} ${reason}`;
    exitProviderFailures[key] = (exitProviderFailures[key] ?? 0) + 1;
    if (exhausted) exitProviderExhausted += 1;
  };

  await reportProgress?.({ stage: "resolving-redemption-backstops", itemsDone: 0, itemsTotal: configuredIds.length });
  const resolveRoute = async (stablecoinId: string) => {
    let resolved: RedemptionBackstopEntry | null = null;
    let failed = false;
    let failureReason: RouteFailureReason | null = null;
    let directObserverAttempted = false;
    let directObserverConsumed = false;
    const onDirectObserverExecution = (event: DirectObserverExecutionEvent) => {
      if (event === "attempted") directObserverAttempted = true;
      else directObserverConsumed = true;
    };
    try {
      const asset = stablecoinAssetById.get(stablecoinId);
      const dexLiquidityScore = dexLiquidityMap[stablecoinId]?.liquidityScore ?? null;
      const routeAvailability = routeAvailabilityById.get(stablecoinId) ?? null;
      const selected = evidenceFor(stablecoinId);
      const reserveOptions = selected ? {
        reserveSnapshotMetadata: selected.record,
        reserveEvidence: selected.observation,
        reserveInput: consumedReserveInput(acceptedReserveGeneration, stablecoinId, selected.record, evidenceFor),
      } : { reserveSnapshotMetadata: null };
      // Every resolver owns its sequential, body-draining observer requests.

      if (asset) {
        resolved = await resolveRedemptionBackstopEntry(db, asset, dexLiquidityScore, now, {
          signal,
          ...reserveOptions,
          routeAvailability,
          rpcOptions,
          stablecoinsCache, exitExecutionEnvelope, exitExecutionReviews, onExitProviderFailure,
          onDirectObserverExecution,
        });
      } else {
        const config = configById.get(stablecoinId);
        if (config) {
          resolved = await buildRedemptionBackstopEntry(db, stablecoinId, config, null, dexLiquidityScore, now, {
            signal,
            ...reserveOptions,
            routeAvailability,
            rpcOptions,
            stablecoinsCache, exitExecutionEnvelope, exitExecutionReviews, onExitProviderFailure,
            onDirectObserverExecution,
          });
        }
      }

      if (!resolved) throw new Error(`Configured redemption route ${stablecoinId} returned no snapshot`);
      validateRedemptionBackstopSnapshot(resolved);
      throwIfAborted(signal);
    } catch (error) {
      throwIfAborted(signal);
      logWorkerEventArgs("handler", "error", `[sync-redemption-backstops] Failed for ${stablecoinId}:`, error);
      failed = true;
      failureReason = describeRouteFailure(error);
      const config = configById.get(stablecoinId);
      if (config) {
        resolved = buildFailedRedemptionBackstopEntry(stablecoinId, config, now);
      }
    }
    completedCount++;
    if (completedCount === configuredIds.length || completedCount - lastReportedCount >= 10 || Date.now() - lastProgressAtMs >= 15_000) {
      const itemsDone = completedCount;
      lastReportedCount = itemsDone;
      lastProgressAtMs = Date.now();
      // Serialize coalesced reports so a slow write cannot overwrite newer progress.
      progressReporting = progressReporting.then(() => reportProgress?.({
        stage: "resolving-redemption-backstops", itemsDone, itemsTotal: configuredIds.length,
      }));
      await progressReporting;
    }
    return { snapshot: resolved, failed, failureReason, directObserverAttempted, directObserverConsumed };
  };
  const { value: results, elapsedMs: exitExecutionMs } = await withExitExecutionTiming(() =>
    mapWithConcurrency(configuredIds, REDEMPTION_BACKSTOP_RESOLVE_CONCURRENCY, resolveRoute, { signal }),
  );
  throwIfAborted(signal);
  await reportProgress?.({ stage: "publishing-redemption-backstops", itemsDone: configuredIds.length, itemsTotal: configuredIds.length });
  throwIfAborted(signal);
  const publicationClock = Math.floor(Date.now() / 1000);
  const collectedSnapshots = results.map(({ snapshot }, index) => {
    if (!snapshot) throw new Error(`Missing redemption placeholder for ${configuredIds[index]}`);
    return projectMentoMarketPhase(snapshot, publicationClock, "stored");
  });
  let snapshots: RedemptionBackstopEntry[];
  for (;;) {
    snapshots = applyOutputDependencyResolution(collectedSnapshots, configById);
    let quarantined = false;
    for (let index = 0; index < snapshots.length; index++) {
      try {
        validateRedemptionBackstopSnapshot(snapshots[index]);
      } catch (error) {
        throwIfAborted(signal);
        const stablecoinId = configuredIds[index];
        const config = configById.get(stablecoinId);
        // A broken placeholder/config is a global hold, never a short census.
        if (!config || results[index].failed) throw error;
        logWorkerEventArgs("handler", "error", `[sync-redemption-backstops] Final admission failed for ${stablecoinId}:`, error);
        results[index].failed = true;
        results[index].failureReason = describeRouteFailure(error);
        collectedSnapshots[index] = buildFailedRedemptionBackstopEntry(stablecoinId, config, now);
        validateRedemptionBackstopSnapshot(collectedSnapshots[index]);
        quarantined = true;
      }
    }
    if (!quarantined) break;
    // Rebuild disclosures against explicit failed members before final admission.
  }
  throwIfAborted(signal);
  const latencySummary = {
    loadInputsMs: resolveStartedAt - startedAt,
    resolveRoutesMs: Date.now() - resolveStartedAt,
    exitExecutionMs,
  };
  const coverageOutcomeCounts: Record<string, number> = {};
  const capacityRejectionReasonCounts: Record<string, number> = {};
  const sourceFailures: Record<string, number> = {};
  const exitExecutionFailures: Record<string, number> = {};
  const exitExecutionFailureReasons: Record<string, number> = {};
  for (const { failureReason } of results) {
    if (failureReason) sourceFailures[failureReason.code] = (sourceFailures[failureReason.code] ?? 0) + 1;
  }
  for (const { resolutionState, capacityRejectionReason, executionRouteFailures } of snapshots) {
    coverageOutcomeCounts[resolutionState] = (coverageOutcomeCounts[resolutionState] ?? 0) + 1;
    // Even a resolved fallback can have lost its live observation.
    if (capacityRejectionReason) {
      capacityRejectionReasonCounts[capacityRejectionReason] = (capacityRejectionReasonCounts[capacityRejectionReason] ?? 0) + 1;
    }
    for (const { responsibility, reason } of executionRouteFailures ?? []) {
      exitExecutionFailures[responsibility] = (exitExecutionFailures[responsibility] ?? 0) + 1;
      const label = reason.slice(0, 80);
      exitExecutionFailureReasons[label] = (exitExecutionFailureReasons[label] ?? 0) + 1;
    }
  }
  const failedIds = configuredIds.filter((_id, index) => results[index].failed);
  const directObserverAttemptedCount = results.filter((result) => result.directObserverAttempted).length;
  const directObserverConsumedCount = results.filter((result) => result.directObserverConsumed && !result.failed).length;

  const dynamicCount = snapshots.filter((entry) => entry.sourceMode === "dynamic").length;
  const estimatedCount = snapshots.filter((entry) => entry.sourceMode === "estimated").length;
  const staticCount = snapshots.filter((entry) => entry.sourceMode === "static").length;
  const resolvedCount = snapshots.filter((entry) => entry.resolutionState === "resolved").length;
  const unresolvedCount = snapshots.length - resolvedCount;
  const missingCapacityCount = snapshots.filter((entry) => entry.resolutionState === "missing-capacity").length;
  // Structural missing capacity is config/capability-derived; the coverage
  // floor grades only the runtime remainder. Both counts stay published.
  const structuralMissingCapacityBy: Record<string, number> = {};
  const runtimeMissingCapacityIds: string[] = [];
  let structuralMissingCapacityCount = 0;
  for (const entry of snapshots) {
    if (entry.resolutionState !== "missing-capacity") continue;
    const kind = structuralMissingCapacityKind(entry);
    if (kind == null) {
      runtimeMissingCapacityIds.push(entry.stablecoinId);
      continue;
    }
    structuralMissingCapacityCount += 1;
    structuralMissingCapacityBy[kind] = (structuralMissingCapacityBy[kind] ?? 0) + 1;
  }
  const runtimeMissingCapacityCount = runtimeMissingCapacityIds.length;
  const familyMissingCapacityBy: Record<string, number> = {};
  const providerMissingCapacityBy: Record<string, number> = {};
  for (const entry of snapshots) {
    if (entry.resolutionState !== "missing-capacity") continue;
    familyMissingCapacityBy[entry.routeFamily] = (familyMissingCapacityBy[entry.routeFamily] ?? 0) + 1;
    providerMissingCapacityBy[entry.provider] = (providerMissingCapacityBy[entry.provider] ?? 0) + 1;
  }
  const availabilityDegradedIds = snapshots
    .filter((entry) => entry.resolutionState === "impaired")
    .map((entry) => entry.stablecoinId);
  const availabilityDegradedCount = availabilityDegradedIds.length;
  const marketImpliedDegradedIds = snapshots
    .filter((entry) => entry.routeStatus === "degraded" && entry.routeStatusSource === "market-implied")
    .map((entry) => entry.stablecoinId);
  const marketEvidenceUncertainIds = snapshots
    .filter((entry) => entry.routeStatus === "unknown" && entry.routeStatusSource === "market-implied")
    .map((entry) => entry.stablecoinId);
  const missingFromCache = configuredIds.filter((stablecoinId) => !stablecoinAssetById.has(stablecoinId));
  const cacheAbsentConfiguredCount = missingFromCache.length;
  const activeConfiguredCount = Math.max(0, configuredIds.length - cacheAbsentConfiguredCount);
  // The tolerance budget sizes runtime failure risk, so its denominator is the
  // runtime-resolvable cohort: routes whose capability is structurally
  // missing-capacity can never move the numerator and must not inflate the
  // allowance either. Reason-based structural rows stay in the denominator:
  // their sources are capable emitters.
  const capabilityStructuralActiveConfiguredCount = snapshots.filter((entry) => {
    const kind = structuralMissingCapacityKind(entry);
    return kind != null && CAPABILITY_STRUCTURAL_KINDS.has(kind) && stablecoinAssetById.has(entry.stablecoinId);
  }).length;
  const runtimeCapacityConfiguredCount = Math.max(
    0,
    activeConfiguredCount - capabilityStructuralActiveConfiguredCount,
  );
  const criticalUnresolvedCount = snapshots.filter(
    (entry) =>
      entry.resolutionState !== "resolved" &&
      entry.resolutionState !== "missing-capacity" &&
      entry.resolutionState !== "impaired" &&
      entry.resolutionState !== "missing-cache",
  ).length;
  const activeResolvedCount = snapshots.filter(
    (entry) => entry.resolutionState === "resolved" && stablecoinAssetById.has(entry.stablecoinId),
  ).length;
  const coverageRatio = activeConfiguredCount > 0 ? activeResolvedCount / activeConfiguredCount : 0;
  const allowedMissingCapacityCount = getAllowedMissingCapacityCount(runtimeCapacityConfiguredCount);
  const missingCapacityWithinTolerance = runtimeMissingCapacityCount <= allowedMissingCapacityCount;
  const hasNoActiveConfiguredRows = configuredIds.length > 0 && activeConfiguredCount === 0;
  const blockingReason = failedIds.length > 0 || criticalUnresolvedCount > 0
    ? "unresolved-backstop-routes"
    : hasNoActiveConfiguredRows ? "no-active-configured-rows" : null;
  // The capacity coverage floor is an input-evidence condition over runtime
  // missing capacity. Partial gaps are quality findings on admitted runs.
  const capacityCoverageFloorBreached = !missingCapacityWithinTolerance;
  const heldIds = snapshots.filter((entry) => entry.reserveInput?.heldRedemption).map((entry) => entry.stablecoinId);
  const runMetadata: CronMetadataRecord & RedemptionReserveRunMetadata = {
    reserveViewSchemaVersion: 2,
    reserveGenerationId: acceptedReserveGeneration.generationId,
    reserveContentSha256: acceptedReserveGeneration.contentSha256,
    runClockSec: now,
    stablecoinsInput: { updatedAt: supplyUpdatedAt, assessedAt: now, maxAgeSec: supplyMaxAgeSec },
    consumedReserveInputs: Object.fromEntries(
      snapshots.flatMap((entry) => entry.reserveInput ? [[entry.stablecoinId, entry.reserveInput]] : []),
    ),
    synced: snapshots.length,
    failed: failedIds.length,
    configured: configuredIds.length,
    activeConfigured: activeConfiguredCount,
    cacheAbsentConfigured: cacheAbsentConfiguredCount,
    resolved: resolvedCount,
    activeResolved: activeResolvedCount,
    unresolved: unresolvedCount,
    unresolvedMissingCapacity: missingCapacityCount,
    structuralMissingCapacity: structuralMissingCapacityCount,
    ...(structuralMissingCapacityCount > 0 ? { structuralMissingCapacityBy } : {}),
    ...(missingCapacityCount > 0 ? { familyMissingCapacityBy, providerMissingCapacityBy } : {}),
    unresolvedCritical: criticalUnresolvedCount,
    availabilityDegraded: availabilityDegradedCount,
    marketImpliedDegraded: marketImpliedDegradedIds.length,
    marketEvidenceUncertain: marketEvidenceUncertainIds.length,
    severeActiveDepegThresholdBps: REDEMPTION_SEVERE_ACTIVE_DEPEG_BPS,
    missingCapacityOkThreshold: allowedMissingCapacityCount,
    coverageRatio,
    dynamic: dynamicCount,
    estimated: estimatedCount,
    static: staticCount,
    liquidityStale,
    routeStatusProducer: REDEMPTION_ROUTE_STATUS_PRODUCER.model,
    routeStatusProducerFetches: directObserverAttemptedCount > 0,
    latencySummary,
    coverageOutcomeCounts,
    capacityTelemetry: {
      capacityRejectionReasonCounts,
      heldReadingCount: heldIds.length,
      ...cappedList("heldReadingIds", heldIds),
      // Kept here because metadata compaction reduces unlisted top-level lists to counts.
      runtimeMissingCapacityCount,
      ...cappedList("runtimeMissingCapacityIds", runtimeMissingCapacityIds),
    },
    sourceFailures,
    ...(Object.keys(exitExecutionFailures).length > 0
      ? { exitExecutionFailures, exitExecutionFailureReasons: byCountDescending(exitExecutionFailureReasons) } : {}),
    exitExecutionProviderExhausted: exitProviderExhausted,
    ...(Object.keys(exitProviderFailures).length > 0 ? { exitExecutionProviderFailures: byCountDescending(exitProviderFailures) } : {}),
    directObserverAttemptedCount,
    // Bound direct evidence retains its source clock even if a market incident overrides the status.
    directObserverSucceededCount: results.filter((result) =>
      result.directObserverAttempted && !result.failed && result.snapshot?.sourceTimestamp != null,
    ).length,
    directObserverConsumedCount,
    directObserverUnavailableCount: results.filter((result) =>
      result.directObserverAttempted && (!result.directObserverConsumed || result.failed),
    ).length,
    preloadDegraded: preloadWarnings.length > 0,
    ...(preloadWarnings.length > 0 ? { preloadWarnings: capStringList(preloadWarnings) } : {}),
    ...registryMetadata,
    ...cappedList("failedIds", failedIds),
    ...(failedIds.length > 0 ? {
      sourceFailureReasons: Object.fromEntries(results.flatMap(({ failureReason }, index): Array<[string, RouteFailureReason]> =>
        failureReason ? [[configuredIds[index], failureReason]] : [],
      ).slice(0, METADATA_LIST_CAP)),
      sourceFailureReasonsTruncated: failedIds.length > METADATA_LIST_CAP,
    } : {}),
    ...cappedList("availabilityDegradedIds", availabilityDegradedIds),
    ...cappedList("marketImpliedDegradedIds", marketImpliedDegradedIds),
    ...cappedList("marketEvidenceUncertainIds", marketEvidenceUncertainIds),
    ...cappedList("missingFromCache", missingFromCache),
    ...(capacityCoverageFloorBreached
      ? {
          quality: {
            reason: "capacity-coverage-floor",
            unresolvedMissingCapacity: missingCapacityCount,
            structuralMissingCapacity: structuralMissingCapacityCount,
            runtimeMissingCapacity: runtimeMissingCapacityCount,
            missingCapacityOkThreshold: allowedMissingCapacityCount,
          },
        }
      : {}),
  };

  // Keep the accepted generation on systemic failure. Impairment alone
  // is a legitimate adverse observation and must still be published.
  if (resolvedCount === 0 && (blockingReason || runtimeMissingCapacityCount > 0)) {
    return createCronResult({
      status: "error",
      itemCount: 0,
      productivity: { productive: false },
      metadata: {
        ...runMetadata,
        synced: 0,
        writeStatus: "held",
        reason: blockingReason ?? "no-resolved-backstop-capacity",
      },
    });
  }

  const writeStartedAt = Date.now();
  // rpcOptions.deadlineMs bounds observer RPCs; do not starve the fenced D1
  // completion write with an RPC-stage deadline. Cancellation still flows via signal.
  const writeResult = await upsertRedemptionBackstopSnapshots(db, snapshots, {
    signal,
    expectedCount: configuredIds.length,
    metadata: runMetadata,
  });
  throwIfAborted(signal);

  Object.assign(runMetadata, {
    latencySummary: { ...latencySummary, writeSnapshotMs: Date.now() - writeStartedAt },
    snapshotRunId: writeResult.runId,
    attemptedCount: writeResult.attemptedCount,
    runRowsWrittenCount: writeResult.runRowsWrittenCount,
    historyWrittenCount: writeResult.historyWrittenCount,
    ...(writeResult.retentionCutoff != null ? { retentionCutoff: writeResult.retentionCutoff } : {}),
    ...(writeResult.retentionRunRowsDeletedCount != null
      ? { retentionRunRowsDeletedCount: writeResult.retentionRunRowsDeletedCount }
      : {}),
    ...(writeResult.retentionRunsDeletedCount != null
      ? { retentionRunsDeletedCount: writeResult.retentionRunsDeletedCount }
      : {}),
    failedWriteCount: Math.max(0, writeResult.attemptedCount - writeResult.runRowsWrittenCount),
    writeStatus: writeResult.warnings.length > 0 ? "completed-with-warnings" : "completed",
    writePhase: "retention",
    ...(writeResult.warnings.length > 0 ? { writeWarnings: writeResult.warnings } : {}),
  });

  const hasPostWriteDegradation = preloadWarnings.length > 0 || writeResult.warnings.length > 0;
  const degradedReason = blockingReason ?? (liquidityStale ? "liquidity-evidence-stale"
    : hasPostWriteDegradation ? "post-write-warnings" : null);
  return createCronResult({
    status: degradedReason ? "degraded" : "ok",
    itemCount: snapshots.length,
    productivity: { productive: writeResult.runRowsWrittenCount > 0 },
    metadata: {
      ...runMetadata,
      ...(writeResult.runRowsWrittenCount > 0 ? { outputPublishedAt: now } : {}),
      reason: degradedReason ?? "backstops-published",
    },
  });
}
