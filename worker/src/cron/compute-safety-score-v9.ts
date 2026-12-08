import {
  buildSafetyScoreV9InputIdentity,
  diagnoseSafetyScoreV9InputIdentityMismatch,
  safetyScoreV9InputIdentitiesMatch,
} from "@shared/lib/safety-score-v9-input-identity";
import { throwIfAborted } from "../lib/abort";
import { getCaches, getCacheUpdatedAt, setCache } from "../lib/db-cache";
import type {
  CronProgressReporter,
  CronResult,
} from "../lib/cron-logger";
import { createCronResult, type CronMetadataRecord } from "../lib/cron-result";
import { loadReportCardEvidenceJournalByIdV1 } from "../lib/report-card-evidence-journal-store";
import {
  NATIVE_V9_INPUT_CACHE_KEY,
  parseNativeV9InputCacheArtifact,
  withNormalizedV9JournalProjections,
  type NativeV9InputCacheArtifact,
  type SafetyScoreV9CompilerInput,
} from "../lib/safety-score-v9/native-input";
import {
  parseSafetyScoreV9PegProvenanceSeed,
  SAFETY_SCORE_V9_PEG_PROVENANCE_SEED_CACHE_KEY,
  type SafetyScoreV9PegProvenanceSeed,
} from "../lib/safety-score-v9/peg-provenance";
import { runSafetyScoreV9Publication } from "../lib/safety-score-v9/publication-runner";
import { loadSafetyScoreV9PublicationHealth, SAFETY_SCORE_V9_CACHE_KEYS } from "../lib/safety-score-v9/publication-health";
import {
  SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS,
} from "../lib/safety-score-v9/supply-attribution";
import {
  applySafetyScoreV9SupplyAttributionGeneration,
  buildSafetyScoreV9SupplyAttributionLastAdmitted,
  parseSafetyScoreV9SupplyAttributionGeneration,
  parseSafetyScoreV9SupplyAttributionLastAdmitted,
  SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_GENERATION_CACHE_KEY,
  SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_LAST_ADMITTED_CACHE_KEY,
  type SafetyScoreV9SupplyAttributionGeneration,
} from "../lib/safety-score-v9/supply-attribution-generation";
import { loadSupplyAttributionJournalByIdV1 } from "../lib/safety-score-v9/supply-attribution-journal-store";
import { loadExactDexPublicationGeneration } from "../lib/report-cards-snapshot";
import type { SafetyScoreV9BridgeJoinDiagnostic } from "../lib/safety-score-v9/candidate";
import {
  parseSafetyScoreV9TransferMaterialityGeneration,
  SAFETY_SCORE_V9_TRANSFER_MATERIALITY_CACHE_KEY,
  type SafetyScoreV9TransferMaterialityGeneration,
} from "../lib/safety-score-v9/transfer-materiality";
import type { V9PublicationHoldReason } from "@shared/types/report-cards-v9";
import type { V9ContinuationMessage } from "@shared/types/v9-continuation";
import type { V9PublicationCoverageFloor } from "../lib/safety-score-v9/publication-assessment";
import { computeReportCardsRegistryFingerprint } from "@shared/lib/report-cards-fixed-input-identity";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import {
  captureTupleMatchesSource, hasPendingAttribution, parseSafetyScoreV9CaptureControl,
  requestRecapture, SAFETY_SCORE_V9_CAPTURE_CONTROL_CACHE_KEY, v9WorkerProvenance, type V9WorkerProvenance,
} from "../lib/safety-score-v9/capture-control";
import type { SafetyScoreV9CaptureControl } from "@shared/types/safety-score-v9-capture-control";
import { waitForInFlightV9InputCapture, type V9ExecutionWindow } from "../lib/v9-slot-window";
import { TRACKED_SOURCE_COINS } from "@shared/lib/stablecoins/registry";
import { assessSafetyScoreV9ResourceBudget } from "../lib/safety-score-v9/resource-budget";
import { CRON_SCHEDULE_CADENCES, DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/cron-cadences";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";

/**
 * Prepare (hourly, on the `halfHourlyChartsOffset` :16 tick) and this publisher
 * (`v9PublicationOffset`, :22) run on separate lanes, so a late, abandoned or missing prepare leaves the
 * previous cycle's capture in place while `sync-stablecoins` keeps advancing.
 * Strict equality with the latest generation refused every such slot. A
 * capture that lags the live cache is still admitted while its own stablecoins
 * generation is at most one prepare cycle plus one stablecoins interval old —
 * exactly one missed prepare — which is fresher than holding the last accepted
 * publication. Older or ahead-of-live captures are refused.
 */
export const SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC =
  CRON_INTERVALS["prepare-safety-score-v9-input"] +
  CRON_SCHEDULE_CADENCES.quarterHourly.intervalSec;

/**
 * The DEX producer can advance between prepare and compute, or during
 * enrichment. A captured generation older than live is still admitted when the
 * capture is inside its stablecoins budget and its own DEX evidence is inside
 * the four-hour DEX evidence budget; captured rows are never replaced or
 * relabelled latest. Missing, malformed, ahead or future-dated inputs refuse.
 */
function assessCapturedDexGeneration(
  fixedInput: Pick<SafetyScoreV9CompilerInput, "dexGenerationId" | "updatedAt" | "inputFreshness">,
  live: { generationId: string; updatedAt?: number | null },
  nowSec: number,
) {
  const capturedDexUpdatedAt = fixedInput.inputFreshness.dexLiquidity.updatedAt;
  const liveDexUpdatedAt = live.updatedAt ?? null;
  const evidence = {
    capturedDexGenerationId: fixedInput.dexGenerationId,
    liveDexGenerationId: live.generationId,
    capturedDexUpdatedAt,
    liveDexUpdatedAt,
    stablecoinsCaptureAgeSec: nowSec - fixedInput.updatedAt,
    stablecoinsCaptureMaxAgeSec: SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC,
    dexCaptureAgeSec: capturedDexUpdatedAt === null ? null : nowSec - capturedDexUpdatedAt,
    dexCaptureMaxAgeSec: DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC,
  };
  if (fixedInput.dexGenerationId === live.generationId) return { ...evidence, verdict: "current" as const, admitted: true };
  const wellFormed = (generationId: string, updatedAt: number | null): updatedAt is number =>
    updatedAt !== null && Number.isSafeInteger(updatedAt) && generationId === `dex-liquidity-${updatedAt}`;
  const verdict = !wellFormed(fixedInput.dexGenerationId, capturedDexUpdatedAt) ||
      !wellFormed(live.generationId, liveDexUpdatedAt) ? "malformed"
    : capturedDexUpdatedAt! >= liveDexUpdatedAt! ? "ahead-of-live"
    : evidence.stablecoinsCaptureAgeSec < 0 || evidence.dexCaptureAgeSec! < 0 ? "future-dated"
    : evidence.stablecoinsCaptureAgeSec > SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC ||
      evidence.dexCaptureAgeSec! > DEX_LIQUIDITY_EVIDENCE_MAX_AGE_SEC ? "out-of-budget"
    : "lagging-within-budget";
  return { ...evidence, verdict, admitted: verdict === "lagging-within-budget" };
}

/**
 * A held attempt is only attributable if the numbers it was decided on reach
 * `cron_runs.metadata`. The metadata compactor reduces every array diagnostic to
 * a `<key>Count` scalar once the payload crosses the 64 KiB cap — which this
 * producer always does — so `coverageFloors` and `reasons` arrive as bare counts
 * and a `coverage-floor-failed` hold shows no observed-vs-required value at all.
 * These two formatters mirror the same verdicts as bounded scalars that survive
 * compaction.
 */
function summarizeCoverageFloors(
  floors: readonly V9PublicationCoverageFloor[],
): string {
  return floors
    .map(
      (floor) =>
        `${floor.id}:${floor.status}:observed=${floor.observed ?? "null"},required=${floor.required}`,
    )
    .join(";");
}

function summarizeHoldReasons(
  reasons: readonly V9PublicationHoldReason[],
): string {
  return reasons
    .map((reason) => {
      if (reason.code === "coverage-floor-failed") {
        return `${reason.code}:${reason.floorIds.join("|")}`;
      }
      if (reason.code === "producer-failed-pipeline-gap") {
        return `${reason.code}:${reason.assetId}:${reason.reasonCode}:${reason.effect}`;
      }
      if (reason.code === "assessment-failed") {
        return `${reason.code}:${reason.detail}`;
      }
      return reason.code;
    })
    .join(",");
}

/**
 * Per-asset bridge-join diagnostics are the largest field this producer emits
 * (~240 assets carrying nested join arrays) and alone hold the row past the
 * 64 KiB persistence cap — where the compactor rewrote the whole array as a
 * single count anyway and stamped the run `cron-metadata-over-64-kib`,
 * masking its real degradation reason. Emit the bounded aggregate eagerly so
 * the counts survive under the cap; per-asset detail stays replayable from the
 * publication candidate.
 */
function summarizeBridgeJoinDiagnostics(
  diagnostics: readonly SafetyScoreV9BridgeJoinDiagnostic[],
): {
  assetCount: number;
  applicableAssetCount: number;
  unmatchedRowIdentityCount: number;
  unprovenRouteJoinCount: number;
} {
  let applicableAssetCount = 0;
  let unmatchedRowIdentityCount = 0;
  let unprovenRouteJoinCount = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.applicabilityBranch === "applicable") {
      applicableAssetCount += 1;
    }
    unmatchedRowIdentityCount += diagnostic.unmatchedRowIdentities.length;
    unprovenRouteJoinCount += diagnostic.unprovenRouteJoins.length;
  }
  return {
    assetCount: diagnostics.length,
    applicableAssetCount,
    unmatchedRowIdentityCount,
    unprovenRouteJoinCount,
  };
}

function unavailable(
  reason: string,
  metadata: CronMetadataRecord = {},
): CronResult {
  return createCronResult({
    status: "degraded",
    itemCount: 0,
    metadata: {
      stage: "input-load",
      reason,
      ...metadata,
    },
    productivity: {
      productive: false,
      reason: "v9-publication-source-unavailable",
    },
  });
}

export async function computeSafetyScoreV9(
  db: D1Database,
  signal?: AbortSignal,
  reportProgress?: CronProgressReporter,
  options: {
    captureArchiveBucket?: R2Bucket; captureArchiveContext?: ExecutionContext; workerMetadata?: V9WorkerProvenance;
    executionWindow?: V9ExecutionWindow; deferPublicMaterialization?: boolean;
    queueMode?: "on" | "off";
    isSecondChance?: boolean;
    slotStartedAt?: number;
    sourceInvocationId?: string;
    maxChunkAssets?: number;
    onContinuation?: (message: V9ContinuationMessage) => void;
    onBeforeEvaluateAsset?: (assetId: string, chunkIndex: number, quarantineEpoch: number) => void;
  } = {},
): Promise<CronResult> {
  throwIfAborted(signal);
  if (options.queueMode === "on" && options.isSecondChance === true) {
    const { resumeActiveChunkedV9Evaluation } = await import("../lib/safety-score-v9/chunked-eval-pipeline");
    const sourceInvocationId =
      options.sourceInvocationId ?? `scheduled:v9PublicationOffset:${options.slotStartedAt ?? Math.floor(Date.now() / 1_000)}`;
    const resumed = await resumeActiveChunkedV9Evaluation({
      db,
      sourceInvocationId,
      options: {
        captureArchiveBucket: options.captureArchiveBucket,
        captureArchiveContext: options.captureArchiveContext,
        workerVersion: v9WorkerProvenance(options.workerMetadata).workerVersion,
        deadlineMs: options.executionWindow?.deadlineMs ?? Date.now() + 180_000,
        signal,
        onBeforeEvaluateAsset: options.onBeforeEvaluateAsset,
      },
    });
    if (resumed !== null) {
      if (resumed.result.nextMessage) {
        options.onContinuation?.(resumed.result.nextMessage);
      }
      const res = resumed.result;
      const isPublished =
        res.status === "published-pending-materialize" || res.status === "published-materialized";
      const isHeld = res.status === "held";
      const isAborted = res.status === "aborted";
      return {
        status: isHeld || isAborted ? "degraded" : "ok",
        itemCount: isPublished ? res.activeAssets : 0,
        metadata: JSON.stringify({
          mode: "queue-resume",
          runId: resumed.runId,
          stage: res.stage,
          outcome: res.status,
          ...(isHeld ? { reason: "v9-publication-held" } : {}),
          ...(isAborted ? { reason: res.reason } : {}),
          ...(res.nextMessage ? { nextStage: res.nextMessage.stage, nextChunkIndex: res.nextMessage.chunkIndex } : {}),
          ...(isPublished ? { publicationGenerationId: res.publicationGenerationId } : {}),
          ...(isHeld ? { attemptedPublicationGenerationId: res.attemptedPublicationGenerationId, holdReasonCodes: summarizeHoldReasons(res.reasons) } : {}),
        }),
        productivity: {
          productive: isPublished || res.status === "completed",
          reason: isPublished
            ? res.outcome === "partial"
              ? "v9-publication-published-partial"
              : "v9-publication-published"
            : isHeld
              ? "v9-publication-held"
              : isAborted
                ? res.reason
                : `v9-chunked-resume-${res.stage}`,
          ...(isPublished
            ? {
                publications: [
                  {
                    surface: "safety-score-v9" as const,
                    generationId: res.publicationGenerationId,
                    publishedAt: res.publishedAtSec,
                    candidateRows: res.activeAssets,
                    publishedRows: res.activeAssets,
                    expectedRows: res.activeAssets,
                    artifactCacheKey: SAFETY_SCORE_V9_CACHE_KEYS.publication,
                    validationSummary: {
                      outcome: res.outcome,
                      quarantinedAssetCount: res.quarantineCount,
                      affectedAssetCount: res.affectedAssetCount,
                    },
                  },
                ],
              }
            : {}),
        },
      };
    }
  }
  const catalogAdmission = assessSafetyScoreV9ResourceBudget({
    catalogAssets: TRACKED_SOURCE_COINS.length, activeAssets: 0, inputBytes: null,
  });
  if (!catalogAdmission.admitted) return unavailable("resource-budget-exceeded", {
    stage: "compile-admission", resourcePressure: catalogAdmission.resourcePressure,
  });
  // A capture still committing when this slot starts (the :46 prepare can land seconds after the :52
  // second chance) would otherwise be read one cycle late; wait for it inside the compile reserve.
  const inputCaptureSettle = options.executionWindow
    ? await waitForInFlightV9InputCapture(db, options.executionWindow.deadlineMs, signal)
    : null;
  await reportProgress?.({
    stage: "input-load",
    message: "Loading publication-exact base and V9 seed inputs",
    metadata: {
      resourcePressure: catalogAdmission.resourcePressure,
      ...(inputCaptureSettle ? { inputCaptureSettle } : {}),
    },
  });
  const caches = await getCaches(db, [
    NATIVE_V9_INPUT_CACHE_KEY,
    SAFETY_SCORE_V9_PEG_PROVENANCE_SEED_CACHE_KEY,
    SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_GENERATION_CACHE_KEY,
    SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_LAST_ADMITTED_CACHE_KEY,
    SAFETY_SCORE_V9_TRANSFER_MATERIALITY_CACHE_KEY,
    SAFETY_SCORE_V9_CAPTURE_CONTROL_CACHE_KEY,
  ]);
  throwIfAborted(signal);

  if (!caches.has(NATIVE_V9_INPUT_CACHE_KEY)) {
    return unavailable("fixed-input-missing");
  }
  if (!caches.has(SAFETY_SCORE_V9_PEG_PROVENANCE_SEED_CACHE_KEY)) {
    return unavailable("v9-exact-seed-missing");
  }
  // Read one declared scalar without copying the large base64 transport. Full
  // envelope, checksum and expanded-byte admission still belong to the codec.
  const byteHeader = caches.get(NATIVE_V9_INPUT_CACHE_KEY)!.value.match(/"uncompressedBytes"\s*:\s*(\d+)/);
  const inputBytes = byteHeader ? Number(byteHeader[1]) : null;
  const byteAdmission = assessSafetyScoreV9ResourceBudget({
    catalogAssets: TRACKED_SOURCE_COINS.length, activeAssets: 0, inputBytes,
  });
  if (!byteAdmission.admitted) return unavailable("resource-budget-exceeded", {
    stage: "compile-admission", resourcePressure: byteAdmission.resourcePressure,
  });

  let baseArtifact: NativeV9InputCacheArtifact | null;
  const fixedInputCacheValue = caches.get(NATIVE_V9_INPUT_CACHE_KEY)!.value;
  let v9Seed: SafetyScoreV9PegProvenanceSeed;
  try {
    v9Seed = parseSafetyScoreV9PegProvenanceSeed(
      caches.get(
        SAFETY_SCORE_V9_PEG_PROVENANCE_SEED_CACHE_KEY,
      )!.value,
    );
    caches.delete(SAFETY_SCORE_V9_PEG_PROVENANCE_SEED_CACHE_KEY);
    baseArtifact = await parseNativeV9InputCacheArtifact(
      caches.get(NATIVE_V9_INPUT_CACHE_KEY)!.value,
    );
    caches.delete(NATIVE_V9_INPUT_CACHE_KEY);
  } catch (error) {
    return unavailable("exact-input-invalid", {
      code:
        error instanceof Error && error.name
          ? error.name.slice(0, 160)
          : "Error",
    });
  }

  let fixedInput: Readonly<SafetyScoreV9CompilerInput> | null = baseArtifact.input;
  const publicationHealth = await loadSafetyScoreV9PublicationHealth(db, signal).catch(() => null);
  throwIfAborted(signal);
  // Held health can carry a failed-attempt clock without accepting this capture.
  if (publicationHealth?.status === "current" && fixedInput.clockSec <= publicationHealth.attemptedAtSec) {
    const reason = "v9-capture-already-accepted";
    return createCronResult({
      status: "skipped_neutral", itemCount: 0,
      metadata: {
        stage: "input-load", reason,
        captureClockSec: fixedInput.clockSec,
        acceptedClockSec: publicationHealth.attemptedAtSec,
      },
      productivity: { productive: false, reason },
    });
  }
  const resourceAdmission = assessSafetyScoreV9ResourceBudget({
    catalogAssets: TRACKED_SOURCE_COINS.length, activeAssets: fixedInput.activeAssetIds.length, inputBytes,
    queueMode: options.queueMode,
  });
  if (!resourceAdmission.admitted) return unavailable("resource-budget-exceeded", {
    stage: "compile-admission", activeAssets: fixedInput.activeAssetIds.length,
    resourcePressure: resourceAdmission.resourcePressure,
  });
  await reportProgress?.({ stage: "compile-admission", metadata: { resourcePressure: resourceAdmission.resourcePressure } });
  let latestStablecoinsUpdatedAt: number | null;
  try {
    latestStablecoinsUpdatedAt = await getCacheUpdatedAt(
      db,
      "stablecoins",
    );
  } catch (error) {
    return unavailable("latest-stablecoins-generation-unavailable", {
      code: error instanceof Error ? error.name : "Error",
    });
  }
  if (latestStablecoinsUpdatedAt === null) {
    return unavailable("latest-stablecoins-generation-unavailable");
  }
  const stablecoinsCapture = {
    verdict: fixedInput.updatedAt === latestStablecoinsUpdatedAt ? "current" : "lagging-within-budget",
    capturedStablecoinsUpdatedAt: fixedInput.updatedAt,
    latestStablecoinsUpdatedAt,
    captureAgeSec: Math.floor(Date.now() / 1_000) - fixedInput.updatedAt,
    captureMaxAgeSec: SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC,
  };
  if (fixedInput.updatedAt > latestStablecoinsUpdatedAt) {
    return unavailable("stablecoins-generation-mismatch", {
      fixedInputStablecoinsUpdatedAt: fixedInput.updatedAt,
      latestStablecoinsUpdatedAt,
    });
  }
  if (
    stablecoinsCapture.verdict !== "current" &&
    stablecoinsCapture.captureAgeSec > SAFETY_SCORE_V9_STABLECOINS_CAPTURE_MAX_AGE_SEC
  ) {
    return unavailable("stablecoins-capture-out-of-budget", {
      stablecoinsCapture: { ...stablecoinsCapture, verdict: "out-of-budget" },
    });
  }
  let latestDexGeneration: Awaited<ReturnType<typeof loadExactDexPublicationGeneration>>;
  try {
    latestDexGeneration = await loadExactDexPublicationGeneration(db);
  } catch (error) {
    return unavailable("latest-dex-generation-unavailable", {
      code: error instanceof Error ? error.name : "Error",
    });
  }
  let dexCapture = assessCapturedDexGeneration(fixedInput, latestDexGeneration, Math.floor(Date.now() / 1_000));
  if (!dexCapture.admitted) {
    return unavailable("dex-generation-advanced", {
      fixedInputDexGenerationId: fixedInput.dexGenerationId,
      latestDexGenerationId: latestDexGeneration.generationId,
      dexCapture,
    });
  }
  let v9SeedInput: Readonly<SafetyScoreV9CompilerInput> | null = {
    ...fixedInput,
    pegProvenanceById: v9Seed.pegProvenanceById,
  };
  const expectedIdentity = buildSafetyScoreV9InputIdentity({
    methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
    baseInputGenerationId: fixedInput.baseInputGenerationId,
    publicationGenerationId: fixedInput.sourceGeneration,
  });
  const expectedProvenanceIds = Object.keys(
    fixedInput.pegDataById,
  ).sort();
  const presentProvenanceIds = Object.keys(
    v9SeedInput.pegProvenanceById,
  ).sort();
  if (
    expectedProvenanceIds.length !== presentProvenanceIds.length ||
    expectedProvenanceIds.some(
      (assetId, index) => assetId !== presentProvenanceIds[index],
    )
  ) {
    return unavailable("v9-peg-provenance-incomplete", {
      expectedCount: expectedProvenanceIds.length,
      presentCount: presentProvenanceIds.length,
    });
  }
  let control: SafetyScoreV9CaptureControl | null = null;
  const controlCache = caches.get(SAFETY_SCORE_V9_CAPTURE_CONTROL_CACHE_KEY);
  if (controlCache) {
    try {
      control = parseSafetyScoreV9CaptureControl(controlCache.value);
    } catch {
      return unavailable("v9-capture-control-invalid");
    }
  }
  const registryFingerprint = computeReportCardsRegistryFingerprint();
  const worker = v9WorkerProvenance(options.workerMetadata);
  const pairedCaptureValid =
    fixedInput.schemaVersion === 4 && fixedInput.captureKind === "native-v9-inputs" &&
    fixedInput.methodologyVersion === SAFETY_SCORE_METHODOLOGY_VERSION &&
    safetyScoreV9InputIdentitiesMatch(baseArtifact.safetyScoreIdentity, v9Seed.safetyScoreIdentity) &&
    v9Seed.sourceGeneration === fixedInput.sourceGeneration && v9Seed.clockSec === fixedInput.clockSec &&
    control !== null && captureTupleMatchesSource(control.capture, fixedInput) &&
    safetyScoreV9InputIdentitiesMatch(control.capture.safetyScoreIdentity, baseArtifact.safetyScoreIdentity);
  if (
    !safetyScoreV9InputIdentitiesMatch(baseArtifact.safetyScoreIdentity, expectedIdentity) ||
    !safetyScoreV9InputIdentitiesMatch(v9Seed.safetyScoreIdentity, expectedIdentity) ||
    v9Seed.sourceGeneration !== fixedInput.sourceGeneration || v9Seed.clockSec !== fixedInput.clockSec ||
    fixedInput.registryFingerprint !== registryFingerprint
  ) {
    const identityMismatch = diagnoseSafetyScoreV9InputIdentityMismatch({
      expected: expectedIdentity, actual: baseArtifact.safetyScoreIdentity,
      expectedRegistryFingerprint: registryFingerprint, actualRegistryFingerprint: fixedInput.registryFingerprint,
      expectedWorkerVersion: worker.workerVersion, actualWorkerVersion: control?.capture.workerVersion ?? null,
      expectedWorkerUploadedAtSec: worker.workerUploadedAtSec, actualWorkerUploadedAtSec: control?.capture.workerUploadedAtSec ?? null,
      pairedCaptureValid,
    });
    if (identityMismatch.deploymentOnly && control && worker.workerVersion !== null && worker.workerUploadedAtSec !== null) {
      const disposition = await requestRecapture(db, control.capture, {
        workerVersion: worker.workerVersion, workerUploadedAtSec: worker.workerUploadedAtSec,
        evaluationBuildDigest: expectedIdentity.evaluationBuildDigest, registryFingerprint,
      }, signal);
      const reason = disposition === "advanced" ? "v9-capture-advanced" : "v9-evaluator-changed-recapture-pending";
      return createCronResult({
        status: "skipped_neutral", itemCount: 0,
        metadata: { stage: "input-identity", reason, identityMismatch },
        productivity: { productive: false, reason },
      });
    }
    return unavailable("base-v9-exact-identity-mismatch", { identityMismatch });
  }

  const generationCache = caches.get(
    SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_GENERATION_CACHE_KEY,
  );
  let parsedSupplyAttributionGeneration:
    SafetyScoreV9SupplyAttributionGeneration | null = null;
  let generationParseError = false;
  if (generationCache) {
    try {
      parsedSupplyAttributionGeneration =
        parseSafetyScoreV9SupplyAttributionGeneration(
          generationCache.value,
        );
    } catch {
      generationParseError = true;
    }
  }
  const lastAdmittedCache = caches.get(SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_LAST_ADMITTED_CACHE_KEY);
  const lastAdmittedSupplyAttribution = lastAdmittedCache
    ? parseSafetyScoreV9SupplyAttributionLastAdmitted(lastAdmittedCache.value)
    : null;
  let transferMaterialityGeneration: SafetyScoreV9TransferMaterialityGeneration | null = null;
  const transferMaterialityCache = caches.get(SAFETY_SCORE_V9_TRANSFER_MATERIALITY_CACHE_KEY);
  if (transferMaterialityCache) {
    try {
      transferMaterialityGeneration = parseSafetyScoreV9TransferMaterialityGeneration(
        transferMaterialityCache.value,
      );
    } catch {
      transferMaterialityGeneration = null;
    }
  }
  // Both caches fail closed to "nothing carried/known"; name a present-but-unparseable
  // row so a silently ignored cache is visible in run metadata.
  const malformedCaches = [
    ...(lastAdmittedCache && lastAdmittedSupplyAttribution === null ? [SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_LAST_ADMITTED_CACHE_KEY] : []),
    ...(transferMaterialityCache && transferMaterialityGeneration === null ? [SAFETY_SCORE_V9_TRANSFER_MATERIALITY_CACHE_KEY] : []),
  ];
  const malformedCacheMetadata = malformedCaches.length > 0 ? { malformedCaches } : {};

  if (options.executionWindow !== undefined) {
    // Intake consumes the same absolute window; recheck before publisher
    // admission so a slow input load remains a neutral not-started attempt.
    const remainingMs = options.executionWindow.deadlineMs - Date.now();
    if (remainingMs < options.executionWindow.minimumRemainingMs) {
      return createCronResult({
        status: "skipped_neutral", itemCount: 0,
        metadata: {
          stage: "publication-admission", reason: "v9-slot-window-too-short",
          remainingMs: Math.max(0, remainingMs),
          minimumRemainingMs: options.executionWindow.minimumRemainingMs,
        },
        productivity: { productive: false, reason: "v9-slot-window-too-short" },
      });
    }
  }

  let supplyAttributionGenerationState:
    Record<string, unknown> = { status: "not-due" };
  const inputSummary = {
    activeAssets: fixedInput.activeAssetIds.length,
    sourceGeneration: fixedInput.sourceGeneration,
    baseInputGenerationId: fixedInput.baseInputGenerationId,
    clockSec: fixedInput.clockSec,
    pegProvenanceAssets: Object.keys(v9SeedInput.pegProvenanceById).length,
  };
  const enrichCapturedInput = async (
    seedInput: Readonly<SafetyScoreV9CompilerInput>, publicationSignal: AbortSignal,
  ): Promise<SafetyScoreV9CompilerInput> => {
    await reportProgress?.({
      stage: "supply-generation",
      message: "Applying bounded V9 supply attribution",
    });
    caches.delete(
      SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_GENERATION_CACHE_KEY,
    );
    const generationApplication =
      applySafetyScoreV9SupplyAttributionGeneration(
        seedInput,
        parsedSupplyAttributionGeneration,
        lastAdmittedSupplyAttribution,
      );
    const nextLastAdmitted = buildSafetyScoreV9SupplyAttributionLastAdmitted(
      generationApplication, lastAdmittedSupplyAttribution,
    );
    // Carry-forward state is best effort: a failed write only means the
    // next run has nothing to carry and keeps the existing fallback.
    let lastAdmittedWriteFailed = false;
    if (nextLastAdmitted !== null && nextLastAdmitted !== lastAdmittedSupplyAttribution) {
      try {
        await setCache(db, SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_LAST_ADMITTED_CACHE_KEY,
          JSON.stringify(nextLastAdmitted), publicationSignal);
      } catch {
        throwIfAborted(publicationSignal);
        lastAdmittedWriteFailed = true;
      }
    }
    supplyAttributionGenerationState = generationParseError
      ? {
          status: "incompatible",
          generationId: null,
          reason: "generation-malformed",
        }
      : generationApplication.status === "applied"
        ? {
            status: generationApplication.status,
            generationId: generationApplication.generationId,
            acceptedCount:
              generationApplication.acceptedAssetIds.length,
            sourceCaptureTuple: {
              baseInputGenerationId: parsedSupplyAttributionGeneration!.sourceBaseInputGenerationId,
              sourceGeneration: parsedSupplyAttributionGeneration!.sourceGeneration,
              clockSec: parsedSupplyAttributionGeneration!.sourceClockSec,
              registryFingerprint: parsedSupplyAttributionGeneration!.registryFingerprint,
            },
            targetBaseInputGenerationId: seedInput.baseInputGenerationId,
            rejectedCount:
              generationApplication.rejectedAssetIds.length,
            invalidAssetIds:
              generationApplication.invalidAssetIds,
            carriedForwardAssetIds: generationApplication.carriedForwardAssetIds,
            ...(lastAdmittedWriteFailed ? { lastAdmittedWrite: "failed" } : {}),
          }
        : {
            status: generationApplication.status,
            generationId: generationApplication.generationId,
            reason: generationApplication.reason,
            carriedForwardAssetIds: generationApplication.carriedForwardAssetIds,
            ...(lastAdmittedWriteFailed ? { lastAdmittedWrite: "failed" } : {}),
          };
    if (!generationParseError && pairedCaptureValid && generationApplication.status !== "applied" &&
      hasPendingAttribution(control, seedInput, Math.floor(Date.now() / 1_000))) {
      supplyAttributionGenerationState = {
        status: "pending", reason: "attribution-pending",
        pendingUntilSec: control!.attribution.pendingUntilSec,
        sourceCaptureTuple: control!.capture,
        targetBaseInputGenerationId: seedInput.baseInputGenerationId,
        generationId: generationApplication.generationId,
      };
    }
    const supplyFixedInput = generationApplication.fixedInput;

    await reportProgress?.({
      stage: "evidence-load",
      message: "Loading bounded V9 evidence journals",
    });
    const [evidenceJournalById, supplyAttributionJournalById] =
      await Promise.all([
        loadReportCardEvidenceJournalByIdV1(
          db,
          supplyFixedInput.activeAssetIds,
          supplyFixedInput.clockSec,
          publicationSignal,
        ),
        loadSupplyAttributionJournalByIdV1(
          db,
          SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS.filter(
            (assetId) =>
              supplyFixedInput.activeAssetIds.includes(assetId),
          ),
          supplyFixedInput.clockSec,
          publicationSignal,
        ),
      ]);
    const v9FixedInput = {
      ...supplyFixedInput,
      evidenceJournalById,
      supplyAttributionJournalById,
    };
    const currentDexGeneration = await loadExactDexPublicationGeneration(db);
    dexCapture = assessCapturedDexGeneration(v9FixedInput, currentDexGeneration, Math.floor(Date.now() / 1_000));
    if (!dexCapture.admitted) {
      throw new Error(
        `V9 candidate DEX dependency ${v9FixedInput.dexGenerationId} is older than current ${currentDexGeneration.generationId} (${dexCapture.verdict})`,
      );
    }
    await reportProgress?.({
      stage: "fixed-input-prepared",
      message: "Prepared exact V9 input for publication assessment",
    });
    return v9FixedInput;
  };
  const fixedInputOwner = { value: v9SeedInput as Readonly<SafetyScoreV9CompilerInput> | null };
  baseArtifact = null;
  fixedInput = null;
  v9SeedInput = null;

  if (options.queueMode === "on") {
    const seedSignal = signal ?? new AbortController().signal;
    const seedBaseInput = fixedInputOwner.value!;
    const enrichedInput = withNormalizedV9JournalProjections(
      await enrichCapturedInput(seedBaseInput, seedSignal),
    );
    if (
      enrichedInput.baseInputGenerationId !== seedBaseInput.baseInputGenerationId ||
      enrichedInput.sourceGeneration !== seedBaseInput.sourceGeneration
    ) {
      throw new Error("Safety Score v9 preparation changed the authoritative fixed input");
    }
    fixedInputOwner.value = null;
    const { seedChunkedV9Evaluation } = await import("../lib/safety-score-v9/chunked-eval-pipeline");
    const slotStartedAt = options.slotStartedAt ?? options.executionWindow?.slotStartedAtSec ?? Math.floor(Date.now() / 1_000);
    const sourceInvocationId = options.sourceInvocationId ?? `scheduled:v9PublicationOffset:${slotStartedAt}`;
    const seeded = await seedChunkedV9Evaluation({
      db,
      fixedInput: enrichedInput,
      fixedInputCacheValue,
      transferMaterialityGeneration,
      slotStartedAt,
      sourceInvocationId,
      workerVersion: worker.workerVersion,
      deferPublicMaterialization: options.deferPublicMaterialization ?? true,
      maxChunkAssets: options.maxChunkAssets,
      signal: seedSignal,
    });
    options.onContinuation?.(seeded.nextMessage);
    const supplyAttributionGenerationDegraded =
      supplyAttributionGenerationState.status === "incompatible" ||
      supplyAttributionGenerationState.status === "unavailable";
    return {
      status: supplyAttributionGenerationDegraded ? "degraded" : "ok",
      itemCount: 0,
      metadata: JSON.stringify({
        ...(supplyAttributionGenerationDegraded
          ? { reason: `supply-attribution-generation-${String(supplyAttributionGenerationState.status)}` }
          : {}),
        mode: "queue-seed",
        runId: seeded.runId,
        chunkCount: seeded.chunkCount,
        factSetDigest: seeded.factSetDigest,
        planDigest: seeded.planDigest,
        policyDigest: seeded.policyDigest,
        totalStagedBytes: seeded.totalStagedBytes,
        sweptRunIds: seeded.sweptRunIds,
        supersededRunIds: seeded.supersededRunIds,
        sourceGenerationId: inputSummary.sourceGeneration,
        baseInputGenerationId: inputSummary.baseInputGenerationId,
        stablecoinsCapture,
        dexCapture,
        ...(inputCaptureSettle ? { inputCaptureSettle } : {}),
        pegProvenance: { status: "applied", assetCount: inputSummary.pegProvenanceAssets },
        supplyAttributionGeneration: supplyAttributionGenerationState,
        ...malformedCacheMetadata,
        resourcePressure: resourceAdmission.resourcePressure,
      }),
      productivity: {
        productive: false,
        reason: "v9-chunked-evaluation-seeded",
      },
    };
  }

  const publication = await runSafetyScoreV9Publication({
    db,
    captureArchiveBucket: options.captureArchiveBucket,
    captureArchiveContext: options.captureArchiveContext,
    deferPublicMaterialization: options.deferPublicMaterialization,
    publicationDeadlineMs: options.executionWindow?.deadlineMs,
    capturedInput: { owner: fixedInputOwner, enrich: enrichCapturedInput },
    fixedInputCacheValue,
    transferMaterialityGeneration,
    signal,
  });
  if (
    !signal?.aborted &&
    (publication.status === "published" || publication.status === "held") &&
    typeof (db as { prepare?: unknown }).prepare === "function"
  ) {
    const { cleanupAbandonedV9EvalRunsOnOffMode } = await import(
      "../lib/safety-score-v9/chunked-eval-store"
    );
    const cleanupNowMs = Date.now();
    await cleanupAbandonedV9EvalRunsOnOffMode(
      db,
      Math.floor(cleanupNowMs / 1_000),
      cleanupNowMs,
      signal,
    ).catch(() => undefined);
  }
  // Preserve the runner's terminal phase/abort evidence, including an identity-
  // confirmed commit. Do not replace it with an unstructured caller exception.
  if (!signal?.aborted) await reportProgress?.({
    stage: "publication-settled",
    message: `V9 publication ${publication.status}`,
  });
  const supplyAttributionGenerationDegraded =
    supplyAttributionGenerationState.status === "incompatible" ||
    supplyAttributionGenerationState.status === "unavailable";

  // LV01-08: name the first degradation reason as a bounded top-level key so it
  // survives the 64 KiB metadata cap and lands in `cron_runs.degraded_reason`.
  const degradationReasons = [
    ...(publication.status === "published"
      ? []
      : [
          publication.status === "failed"
            ? `v9-publication-failed:${publication.code}`
            : `v9-publication-${publication.status}`,
        ]),
    ...(supplyAttributionGenerationDegraded
      ? [`supply-attribution-generation-${supplyAttributionGenerationState.status}`]
      : []),
  ];
  const publicationDiagnostics =
    publication.status === "published"
      ? {
          ...publication,
          bridgeJoinDiagnostics: summarizeBridgeJoinDiagnostics(
            publication.bridgeJoinDiagnostics,
          ),
        }
      : publication.status === "held"
        ? {
            ...publication,
            // Compaction drops array diagnostics to counts; keep the verdict and the
            // reason codes readable from the run row itself.
            coverageFloorVerdicts: summarizeCoverageFloors(publication.coverageFloors),
            holdReasonCodes: summarizeHoldReasons(publication.reasons),
            bridgeJoinDiagnostics: summarizeBridgeJoinDiagnostics(
              publication.bridgeJoinDiagnostics,
            ),
          }
        : publication;

  return {
    status: degradationReasons.length === 0 ? "ok" : "degraded",
    itemCount:
      publication.status === "published"
        ? inputSummary.activeAssets
        : 0,
    metadata: JSON.stringify({
      ...(degradationReasons.length > 0
        ? { reason: degradationReasons[0], degradationReasons }
        : {}),
      sourceGenerationId: inputSummary.sourceGeneration,
      baseInputGenerationId: inputSummary.baseInputGenerationId,
      stablecoinsCapture,
      dexCapture,
      ...(inputCaptureSettle ? { inputCaptureSettle } : {}),
      pegProvenance: {
        status: "applied",
        assetCount: inputSummary.pegProvenanceAssets,
      },
      supplyAttributionGeneration: supplyAttributionGenerationState,
      ...malformedCacheMetadata,
      resourcePressure: resourceAdmission.resourcePressure,
      // `work` is emitted once, as the top-level `publicationWork` scalar map.
      publication: { ...publicationDiagnostics, work: undefined },
      // Top-level scalar maps survive the bounded >64 KiB compactor, which
      // deliberately does not retain objects nested inside publication.
      publicationPhaseElapsedMs: publication.phaseElapsedMs,
      publicationSubphaseElapsedMs: publication.subphaseElapsedMs,
      publicationWork: publication.work ?? null,
      ...(publication.status === "published" ? { publicMaterialization: publication.publicMaterialization } : {}),
      publicationPhaseTimingBasis: publication.phaseTimingBasis,
      publicationAbortCause: publication.abortCause,
      ...(publication.status !== "failed" ? { publicationPostCommitFailure: publication.postCommitFailure } : {}),
      journal: publication.journal,
      captureArchive: publication.captureArchive,
    }),
    productivity: {
      productive: publication.status === "published",
      reason:
        publication.status === "published"
          ? publication.outcome === "partial"
            ? "v9-publication-published-partial"
            : "v9-publication-published"
          : publication.status === "held"
            ? "v9-publication-held"
            : "v9-publication-failed",
      ...(publication.status === "published"
        ? {
            publications: [
              {
                surface: "safety-score-v9" as const,
                generationId:
                  publication.publicationGenerationId,
                publishedAt: inputSummary.clockSec,
                candidateRows: inputSummary.activeAssets,
                publishedRows: inputSummary.activeAssets,
                expectedRows: inputSummary.activeAssets,
                artifactCacheKey: SAFETY_SCORE_V9_CACHE_KEYS.publication,
                validationSummary: {
                  outcome: publication.outcome,
                  quarantinedAssetCount:
                    publication.quarantines.length,
                  affectedAssetCount:
                    publication.affectedAssetIds.length,
                },
              },
            ],
          }
        : {}),
    },
  };
}
