import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_REFRESH_INTERVAL_SEC } from "@shared/lib/cron-jobs";
import {
  admissionCodeForSupplyAttributionRejection,
  createSupplyAttributionJournalV1,
  withSupplyAttributionJournalDiagnosticV1,
  SUPPLY_ATTRIBUTION_CAPTURE_BUDGET,
  type SupplyAttributionRejectionCode,
  type SupplyAttributionJournalV1,
} from "@shared/lib/safety-score-v9-supply-attribution-journal";
import {
  SUPPLY_ATTRIBUTION_ATTEMPT_DIAGNOSTICS_MAX,
  SupplyAttributionAttemptDiagnosticSchema,
  type SupplyAttributionAttemptDiagnostic,
  type SupplyAttributionCaptureFailureReason,
} from "@shared/types/safety-score-v9-supply-attribution";
import { rethrowIfAborted } from "../abort";
import type { ChainRpcConfig } from "../chain-registry";
import type { DwellirNativeCapability } from "../dwellir-native";
import type { V9ExecutionWindow } from "../v9-slot-window";
import type { SafetyScoreV9CompilerInput } from "./native-input";
import {
  CENTRIFUGE_BURN_MINT_ASSET_IDS,
  buildReviewedDeploymentRouteInventory,
} from "./supply-attribution-contract";
import { REVIEWED_ECONOMIC_SUPPLY_PLANS, buildReviewedEconomicDeploymentInventory, economicSupplyInputReferencePrice } from "./supply-attribution-contract";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { observeReviewedEconomicDeploymentPartitionAttempt } from "./economic-supply-observer";
import type { BodyReadObserver } from "../response-body";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import {
  observeCentrifugeReviewedDeploymentUnitPartitionAttempt,
} from "./centrifuge-supply-observer";
import {
  observeWmReviewedDeploymentUnitPartitionAttempt,
} from "./wm-supply-observer";
import {
  buildXautRepresentationGroupInventory,
  XAUT_ASSET_ID,
} from "./xaut-supply-attribution-contract";
import {
  observeXautRepresentationGroupSupplyAttributionAttempt,
} from "./xaut-supply-observer";
import type { SafetyScoreV9SupplyAttributionInput } from "./supply-attribution-source-contract";
import { runBudgetedSupplyAttributionAssets } from "./supply-attribution-capture-budget";
import type { SafetyScoreV9SupplyAttributionGeneration } from "./supply-attribution-generation";
import { createSupplyAttributionPerformance, type SupplyAttributionPhase, type SupplyAttributionPerformance } from "./supply-attribution-diagnostics";
import { loadSupplyAttributionJournalByIdV1 } from "./supply-attribution-journal-store";
import {
  readSafetyScoreV9DeploymentSupplyCensus,
  type SafetyScoreV9DeploymentSupplyCensusExclusion,
  type SafetyScoreV9DeploymentSupplyCensusReadResult,
} from "./deployment-supply-census-store";
import type { SafetyScoreV9DeploymentSupplyCensusById } from "@shared/types/safety-score-v9-deployment-supply-census";
import {
  aggregateSupplyUsd,
  safetyScoreV9SupplyAttributionExpectedAssetIds,
  SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_SOURCE_ID_BY_ASSET,
} from "./supply-attribution";

type V9SupplyAttributionById = SafetyScoreV9CompilerInput["safetyScoreV9SupplyAttributionById"];

export const SUPPLY_ATTRIBUTION_STALE_REFERENCE_REASON = "supply-attribution-input-stale-for-reference";

/** Per-asset capture-admission decision retained in the cron metadata. */
export type SafetyScoreV9SupplyAttributionCaptureAdmission = {
  deferredAssetIds: string[];
  sourceStaleAssetIds: string[];
  sourceClockSec: number;
  admissionClockSec: number;
  captureMarginSec: number;
  referencePriceMaxAgeSec: number;
  referenceObservedAtSecById: Record<string, number>;
};

export function supplyAttributionCaptureAdmission(
  fixedInput: Readonly<SafetyScoreV9SupplyAttributionInput>,
  admissionClockSec: number,
  assetDeadlineMs = admissionClockSec * 1_000 + SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.assetTimeoutMs,
): SafetyScoreV9SupplyAttributionCaptureAdmission {
  // Admission runs at the child's start; its deadline covers journal reads too.
  const captureMarginSec = Math.max(0, Math.ceil(assetDeadlineMs / 1_000 - admissionClockSec));
  const referencePriceMaxAgeSec = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.referencePriceMaxAgeSec;
  const referenceObservedAtSecById: Record<string, number> = {};
  const sourceStaleAssetIds: string[] = [];
  const deferredAssetIds = safetyScoreV9SupplyAttributionExpectedAssetIds(fixedInput).filter(assetId => {
    const plan = REVIEWED_ECONOMIC_SUPPLY_PLANS.get(assetId);
    if (!plan || plan.referencePriceSource !== null) return false;
    const reference = economicSupplyInputReferencePrice(fixedInput, assetId);
    if (reference === null || admissionClockSec + captureMarginSec - reference.observedAtSec <= referencePriceMaxAgeSec) return false;
    referenceObservedAtSecById[assetId] = reference.observedAtSec;
    if (fixedInput.clockSec + captureMarginSec - reference.observedAtSec > referencePriceMaxAgeSec) sourceStaleAssetIds.push(assetId);
    return true;
  }).sort();
  return { deferredAssetIds, sourceStaleAssetIds: sourceStaleAssetIds.sort(), sourceClockSec: fixedInput.clockSec, admissionClockSec,
    captureMarginSec, referencePriceMaxAgeSec, referenceObservedAtSecById };
}

/**
 * Provenance published beside the borrowed census map so no reader can treat a
 * missing or aged-out generation as "no deployments". `excluded` names stored
 * packets the store refused to serve at the capture clock.
 */
export interface SafetyScoreV9SupplyAttributionDeploymentSupplyCensusProvenance {
  state: "ok" | "missing" | "invalid";
  generationId: string | null;
  capturedAtSec: number | null;
  /**
   * The generation identity the borrowed map is bound to, so a carrier never
   * has to re-read the store to prove which input it names (SA-FIX F2).
   */
  registryFingerprint: string | null;
  sourceBaseInputGenerationId: string | null;
  maxAgeSec: number;
  excluded: readonly SafetyScoreV9DeploymentSupplyCensusExclusion[];
}

export interface SafetyScoreV9SupplyAttributionCapture {
  attributionById: V9SupplyAttributionById;
  captureClockSec: number;
  expectedAssetIds: string[];
  journalRecords: SupplyAttributionJournalV1[];
  diagnosticsById?: Record<string, SupplyAttributionAttemptDiagnostic[]>;
  failureReasonById?: Record<string, SupplyAttributionCaptureFailureReason>;
  performanceById?: Record<string, SupplyAttributionPerformance>;
  admissionById?: Record<string, SafetyScoreV9SupplyAttributionCaptureAdmission>;
  /**
   * The v10.38 fixed-input projection (`safetyScoreV9DeploymentSupplyCensusById`).
   * Present only when SA-1's store serves admitted packets at the capture clock;
   * absent leaves this capture byte-identical to the attribution-only shape.
   * Shadow data: nothing here reaches scoring until v10.38 admits it (SA-3).
   */
  deploymentSupplyCensusById?: SafetyScoreV9DeploymentSupplyCensusById;
  deploymentSupplyCensus?: SafetyScoreV9SupplyAttributionDeploymentSupplyCensusProvenance;
}

export interface SafetyScoreV9SupplyAttributionCaptureOptions {
  notBeforeSec?: number;
  executionWindow?: V9ExecutionWindow;
  db?: D1Database;
  dwellirNative?: DwellirNativeCapability;
  onBodyRead?: BodyReadObserver;
  priorGeneration?: SafetyScoreV9SupplyAttributionGeneration | null;
  deferredAssetIds?: readonly string[];
}

type SupplyAttributionValue = Exclude<
  V9SupplyAttributionById[string],
  { model: "canonical-lock-mint-partition-v1" }
>;

type SupplyAttributionObservationAttempt =
  | {
      status: "accepted";
      attribution: SupplyAttributionValue;
    }
  | {
      status: "rejected";
      rejectionCode: SupplyAttributionRejectionCode;
      failedRouteId: string | null;
      rejectedSourceObservedAtSec?: number | null;
    };

interface SupplyAttributionAssetDescriptor {
  assetId: string;
  executionPriority: number;
  sourceId: SupplyAttributionJournalV1["sourceId"];
  sourceOriginClass: SupplyAttributionJournalV1["sourceOriginClass"];
  routeInventoryDigest: () => string | null;
  observe: (input: {
    fixedInput: Readonly<SafetyScoreV9SupplyAttributionInput>;
    aggregateSupplyUsd: number;
    registryFingerprint: string;
    scoringClockSec: number;
    chainRpcs: Map<string, ChainRpcConfig>;
    dwellirNative?: DwellirNativeCapability;
    signal?: AbortSignal;
    executionWindow?: V9ExecutionWindow;
    assetDeadlineMs?: number;
    db?: D1Database;
    onDiagnostic?: (diagnostic: SupplyAttributionAttemptDiagnostic) => void;
    onBodyRead?: BodyReadObserver;
    onPhase?: (phase: SupplyAttributionPhase) => void;
  }) => Promise<SupplyAttributionObservationAttempt>;
}

function supplyAttributionAssetDescriptors():
  SupplyAttributionAssetDescriptor[] {
  return [
    {
      assetId: XAUT_ASSET_ID,
      executionPriority: 0,
      sourceId:
        SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_SOURCE_ID_BY_ASSET[XAUT_ASSET_ID],
      sourceOriginClass: "issuer-disclosure-plus-onchain",
      routeInventoryDigest:
        () => buildXautRepresentationGroupInventory()?.digest ?? null,
      observe: observeXautRepresentationGroupSupplyAttributionAttempt,
    },
    ...CENTRIFUGE_BURN_MINT_ASSET_IDS.map(
      (assetId): SupplyAttributionAssetDescriptor => ({
        assetId,
        executionPriority: 0,
        sourceId:
          SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_SOURCE_ID_BY_ASSET[assetId],
        sourceOriginClass: "onchain-observation",
        routeInventoryDigest:
          () => buildReviewedDeploymentRouteInventory(assetId)?.digest ?? null,
        observe: (input) =>
          observeCentrifugeReviewedDeploymentUnitPartitionAttempt({
            assetId,
            ...input,
          }),
      }),
    ),
    ...[...REVIEWED_ECONOMIC_SUPPLY_PLANS.keys()].map((assetId): SupplyAttributionAssetDescriptor => ({
      assetId, executionPriority: 1, sourceId: V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.journalSourceId,
      sourceOriginClass: "issuer-disclosure-plus-onchain",
      routeInventoryDigest: () => buildReviewedEconomicDeploymentInventory(
        assetId, REVIEWED_ECONOMIC_SUPPLY_PLANS.get(assetId), ACTIVE_META_BY_ID.get(assetId),
      )?.digest ?? null,
      observe: ({ fixedInput, scoringClockSec, chainRpcs, dwellirNative, signal, db, assetDeadlineMs, onDiagnostic, onBodyRead, onPhase }) => observeReviewedEconomicDeploymentPartitionAttempt({ assetId, fixedInput, scoringClockSec, chainRpcs, dwellirNative, signal, db, assetDeadlineMs, onDiagnostic, onBodyRead, onPhase }),
    })),
    {
      assetId: "wm-m0",
      executionPriority: 2,
      sourceId: SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_SOURCE_ID_BY_ASSET["wm-m0"],
      sourceOriginClass: "onchain-observation",
      routeInventoryDigest:
        () => buildReviewedDeploymentRouteInventory("wm-m0")?.digest ?? null,
      observe: observeWmReviewedDeploymentUnitPartitionAttempt,
    },
  ];
}

function findLastDiagnosticIndex(
  diagnostics: readonly SupplyAttributionAttemptDiagnostic[] | undefined,
  predicate: (diagnostic: SupplyAttributionAttemptDiagnostic) => boolean,
): number {
  if (diagnostics) {
    for (let index = diagnostics.length - 1; index >= 0; index--) {
      if (predicate(diagnostics[index])) return index;
    }
  }
  return -1;
}

function buildSupplyAttributionJournalRecord(input: {
  descriptor: SupplyAttributionAssetDescriptor;
  fixedInput: Readonly<SafetyScoreV9SupplyAttributionInput>;
  attemptId: string;
  attemptedAtSec: number;
  completedAtSec: number;
  scoringClockSec: number;
  outcome: SupplyAttributionObservationAttempt;
  diagnostics?: SupplyAttributionAttemptDiagnostic[];
}): SupplyAttributionJournalV1 {
  const { descriptor, outcome } = input;
  let diagnosticIndex = findLastDiagnosticIndex(input.diagnostics, row => row.hardEvidenceFailure && row.failurePredicate !== null);
  if (diagnosticIndex < 0) {
    diagnosticIndex = findLastDiagnosticIndex(input.diagnostics, row => row.failurePredicate !== null);
  }
  const diagnostic = input.diagnostics?.[diagnosticIndex];
  return createSupplyAttributionJournalV1(withSupplyAttributionJournalDiagnosticV1({
    schemaVersion: 1,
    lane: "supply-attribution",
    assetId: descriptor.assetId,
    attemptId: input.attemptId,
    sourceId: descriptor.sourceId,
    sourceOriginClass: descriptor.sourceOriginClass,
    baseInputGenerationId: input.fixedInput.baseInputGenerationId,
    sourceGeneration: input.fixedInput.sourceGeneration,
    registryFingerprint: input.fixedInput.registryFingerprint,
    routeInventoryDigest:
      outcome.status === "accepted"
        ? outcome.attribution.routeInventoryDigest
        : descriptor.routeInventoryDigest(),
    attemptCode: "supply-attribution.collector.attempted",
    admissionCode:
      outcome.status === "accepted"
        ? "supply-attribution.admission.accepted"
        : admissionCodeForSupplyAttributionRejection(
            outcome.rejectionCode,
          ),
    fallbackCode:
      outcome.status === "accepted"
        ? "supply-attribution.fallback.not-used"
        : "supply-attribution.fallback.aggregate-only",
    ...(outcome.status === "rejected"
      ? { rejectionCode: outcome.rejectionCode }
      : {}),
    attemptedAtSec: input.attemptedAtSec,
    completedAtSec: input.completedAtSec,
    scoringClockSec: input.scoringClockSec,
    sourceObservedAtSec:
      outcome.status === "accepted"
        ? outcome.attribution.observedAtSec
        : outcome.rejectedSourceObservedAtSec ?? null,
    failedRouteId:
      outcome.status === "rejected" ? outcome.failedRouteId : null,
    contentSha256:
      outcome.status === "accepted"
        ? sha256Hex(stableJsonStringifyV1(outcome.attribution))
        : null,
  }, diagnostic));
}

async function runSupplyAttributionAssetCapture(input: {
  descriptor: SupplyAttributionAssetDescriptor;
  fixedInput: Readonly<SafetyScoreV9SupplyAttributionInput>;
  chainRpcs?: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  signal?: AbortSignal;
  executionWindow?: V9ExecutionWindow;
  assetDeadlineMs?: number;
  db?: D1Database;
  observationClockSec: (attemptedAtSec: number) => number;
  attributionById: V9SupplyAttributionById;
  journalRecords: SupplyAttributionJournalV1[];
  rejectionCode?: SupplyAttributionRejectionCode;
  failedRouteId?: string;
  rejectedSourceObservedAtSec?: number;
  onDiagnostic?: (diagnostic: SupplyAttributionAttemptDiagnostic) => void;
  onBodyRead?: BodyReadObserver;
  onPhase?: (phase: SupplyAttributionPhase) => void;
  diagnostics?: SupplyAttributionAttemptDiagnostic[];
}): Promise<void> {
  const attemptedAtSec = Math.floor(Date.now() / 1_000);
  const scoringClockSec = input.observationClockSec(attemptedAtSec);
  // Lane/source are already explicit; keep the same UUID entropy without a
  // redundant prefix consuming the bounded journal's diagnostic headroom.
  const attemptId = crypto.randomUUID();
  let outcome: SupplyAttributionObservationAttempt;
  try {
    const supplyUsd = aggregateSupplyUsd(input.fixedInput, input.descriptor.assetId);
    outcome =
      input.rejectionCode || supplyUsd === null
        ? { status: "rejected", rejectionCode: input.rejectionCode ?? "packet-reconciliation-failed", failedRouteId: input.failedRouteId ?? null,
            rejectedSourceObservedAtSec: input.rejectedSourceObservedAtSec }
        : input.chainRpcs && input.chainRpcs.size > 0
        ? await input.descriptor.observe({
            fixedInput: input.fixedInput,
            aggregateSupplyUsd: supplyUsd,
            registryFingerprint: input.fixedInput.registryFingerprint,
            scoringClockSec,
            chainRpcs: input.chainRpcs,
            dwellirNative: input.dwellirNative,
            signal: input.signal,
            executionWindow: input.executionWindow,
            assetDeadlineMs: input.assetDeadlineMs,
            db: input.db,
            onDiagnostic: input.onDiagnostic,
            onBodyRead: input.onBodyRead,
            onPhase: input.onPhase,
          })
        : {
            status: "rejected",
            rejectionCode: "chain-rpc-unavailable",
            failedRouteId: null,
            rejectedSourceObservedAtSec: null,
          };
  } catch (error) {
    rethrowIfAborted(error, input.signal);
    outcome = {
      status: "rejected",
      rejectionCode: "deployment-state-unavailable",
      failedRouteId: null,
      rejectedSourceObservedAtSec: null,
    };
  }
  const completedAtSec = Math.max(
    attemptedAtSec,
    Math.floor(Date.now() / 1_000),
  );
  let journalRecord: SupplyAttributionJournalV1;
  try {
    journalRecord = buildSupplyAttributionJournalRecord({
      descriptor: input.descriptor,
      fixedInput: input.fixedInput,
      attemptId,
      attemptedAtSec,
      completedAtSec,
      scoringClockSec,
      outcome,
      diagnostics: input.diagnostics,
    });
  } catch (error) {
    rethrowIfAborted(error, input.signal);
    outcome = {
      status: "rejected",
      rejectionCode: "deployment-state-unavailable",
      failedRouteId: null,
      rejectedSourceObservedAtSec: null,
    };
    journalRecord = buildSupplyAttributionJournalRecord({
      descriptor: input.descriptor,
      fixedInput: input.fixedInput,
      attemptId,
      attemptedAtSec,
      completedAtSec,
      scoringClockSec,
      outcome,
      diagnostics: input.diagnostics,
    });
  }
  if (outcome.status === "accepted") {
    input.attributionById[input.descriptor.assetId] =
      outcome.attribution;
  }
  input.journalRecords.push(journalRecord);
}

/**
 * Borrows SA-1's admitted census generation for the v10.38 fixed-input
 * projection. Shadow only: a missing, invalid or empty generation adds nothing,
 * so the capture stays byte-identical to the attribution-only shape, and a
 * failed store read is unavailable, never an empty census.
 */
async function readDeploymentSupplyCensusForCapture(input: {
  db: D1Database;
  clockSec: number;
  signal?: AbortSignal;
}): Promise<{
  byId: SafetyScoreV9DeploymentSupplyCensusById;
  provenance: SafetyScoreV9SupplyAttributionDeploymentSupplyCensusProvenance;
} | null> {
  let read: SafetyScoreV9DeploymentSupplyCensusReadResult;
  try {
    read = await readSafetyScoreV9DeploymentSupplyCensus(input.db, {
      clockSec: input.clockSec,
      signal: input.signal,
    });
  } catch (error) {
    // A shadow-generation read failure cannot fail the attribution capture.
    rethrowIfAborted(error, input.signal);
    return null;
  }
  if (read.state !== "ok") return null;
  const byId = read.byId;
  if (Object.keys(byId).length === 0) return null;
  return {
    byId,
    provenance: {
      state: read.state,
      generationId: read.generationId,
      capturedAtSec: read.capturedAtSec,
      registryFingerprint: read.registryFingerprint,
      sourceBaseInputGenerationId: read.sourceBaseInputGenerationId,
      maxAgeSec: read.maxAgeSec,
      excluded: read.excluded,
    },
  };
}

/**
 * Captures V9-only supply attribution without mutating the public stablecoin
 * row or the V8 chain map used by exact replay.
 */
export async function captureSafetyScoreV9SupplyAttribution(
  fixedInput: Readonly<SafetyScoreV9SupplyAttributionInput>,
  chainRpcs?: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  options: SafetyScoreV9SupplyAttributionCaptureOptions = {},
): Promise<SafetyScoreV9SupplyAttributionCapture> {
  if (
    options.notBeforeSec !== undefined &&
    (!Number.isSafeInteger(options.notBeforeSec) ||
      options.notBeforeSec < fixedInput.clockSec)
  ) {
    throw new Error(
      "Supply attribution capture floor must be a safe integer at or after its exact base-input clock",
    );
  }
  let captureClockSec = fixedInput.clockSec;
  const observationClockSec = (attemptedAtSec: number): number => {
    const clockSec =
      Math.max(
        fixedInput.clockSec,
        options.notBeforeSec ?? 0,
        attemptedAtSec,
      );
    captureClockSec = Math.max(captureClockSec, clockSec);
    return clockSec;
  };
  const expectedAssetIds =
    safetyScoreV9SupplyAttributionExpectedAssetIds(fixedInput);
  const expectedAssetIdSet = new Set(expectedAssetIds);
  const attributionById: V9SupplyAttributionById = {};
  const journalRecords: SupplyAttributionJournalV1[] = [];
  const failureReasonById: Record<string, SupplyAttributionCaptureFailureReason> = {};
  // Kept outside child task results so an authenticated prefix survives a
  // timeout/abort that discards the child's eventual return value.
  const diagnosticsById: Record<string, SupplyAttributionAttemptDiagnostic[]> = {};
  const performanceById: Record<string, SupplyAttributionPerformance> = {};
  const retainDiagnostic = (assetId: string, diagnostic: SupplyAttributionAttemptDiagnostic) => {
    const validated = SupplyAttributionAttemptDiagnosticSchema.parse(diagnostic);
    const rows = diagnosticsById[assetId] ??= [];
    if (rows.length < SUPPLY_ATTRIBUTION_ATTEMPT_DIAGNOSTICS_MAX) {
      rows.push(validated);
    } else {
      // Preserve both hard failures and authenticated progress over idle writes.
      let index = findLastDiagnosticIndex(rows, row => !row.hardEvidenceFailure &&
        !(row.persisted && row.authenticatedCursorAdvanced && row.incompleteBootstrap));
      if (index < 0 && (validated.hardEvidenceFailure ||
        (validated.persisted && validated.authenticatedCursorAdvanced && validated.incompleteBootstrap))) {
        index = findLastDiagnosticIndex(rows, row => !row.hardEvidenceFailure);
      }
      if (index >= 0) rows[index] = validated;
    }
  };

  const deferred = new Set(options.deferredAssetIds);
  const admissionById: NonNullable<SafetyScoreV9SupplyAttributionCapture["admissionById"]> = {};
  const prior = options.priorGeneration;
  const sameSource = prior && prior.sourceBaseInputGenerationId === fixedInput.baseInputGenerationId &&
    prior.sourceGeneration === fixedInput.sourceGeneration && prior.sourceClockSec === fixedInput.clockSec &&
    prior.registryFingerprint === fixedInput.registryFingerprint;
  const descriptors = supplyAttributionAssetDescriptors().filter(
    descriptor => expectedAssetIdSet.has(descriptor.assetId),
  );
  const priorOutcomes = options.priorGeneration?.outcomesById;
  const wasStarved = (descriptor: SupplyAttributionAssetDescriptor): boolean => {
    const outcome = priorOutcomes?.[descriptor.assetId];
    return outcome?.status === "rejected" &&
      (outcome.captureFailureReason === "capture-window-exhausted" || outcome.captureFailureReason === "capture-window-clipped");
  };
  let startIndex = Math.floor(fixedInput.clockSec / SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_REFRESH_INTERVAL_SEC);
  if (descriptors.some(wasStarved)) {
    // Resume the promoted cohort after the highest canonical index actually
    // attempted last run. A fixed tie order can alternate early assets forever.
    // While an asset stays starved, attempts consume the circular starved prefix;
    // this cursor advances past attempted indexes instead of restarting it.
    for (let index = 0; index < descriptors.length; index++) {
      const outcome = priorOutcomes?.[descriptors[index].assetId];
      if (outcome && !(outcome.status === "rejected" && outcome.captureFailureReason === "capture-window-exhausted")) {
        startIndex = index + 1;
      }
    }
  }
  const results = await runBudgetedSupplyAttributionAssets(
    descriptors,
    async (descriptor, assetSignal, assetDeadlineMs) => {
      const assetAttributionById: V9SupplyAttributionById = {};
      const assetJournalRecords: SupplyAttributionJournalV1[] = [];
      const assetId = descriptor.assetId;
      const admission = supplyAttributionCaptureAdmission(fixedInput, Math.floor(Date.now() / 1_000), assetDeadlineMs);
      if (admission.deferredAssetIds.includes(assetId) ||
        (!REVIEWED_ECONOMIC_SUPPLY_PLANS.has(assetId) && deferred.has(assetId))) {
        admissionById[assetId] = admission;
        const sourceStale = admission.sourceStaleAssetIds.includes(assetId);
        let record: SupplyAttributionJournalV1 | undefined;
        let journalUnavailable = false;
        if (!sourceStale && sameSource && options.db) {
          try {
            const retained = await loadSupplyAttributionJournalByIdV1(options.db, [assetId], Math.floor(Date.now() / 1_000), assetSignal);
            record = retained[assetId]?.find(row => row.journalId === prior.outcomesById[assetId]?.journalId);
            journalUnavailable = !record && prior.outcomesById[assetId] !== undefined;
          } catch (error) {
            rethrowIfAborted(error, assetSignal);
            journalUnavailable = true;
          }
        }
        if (record) {
          // Retention preserves the original packet, journal and clocks.
          assetJournalRecords.push(record);
          const attribution = prior!.attributionById[assetId];
          if (attribution) assetAttributionById[assetId] = attribution;
          const outcome = prior!.outcomesById[assetId];
          if (outcome.diagnostics) diagnosticsById[assetId] = outcome.diagnostics;
          if (outcome.status === "rejected" && outcome.captureFailureReason) failureReasonById[assetId] = outcome.captureFailureReason;
          captureClockSec = Math.max(captureClockSec, record.scoringClockSec);
        } else {
          await runSupplyAttributionAssetCapture({
            descriptor, fixedInput, signal: assetSignal, observationClockSec,
            attributionById: assetAttributionById, journalRecords: assetJournalRecords,
            rejectionCode: journalUnavailable ? "deployment-state-unavailable" : "observation-stale",
            rejectedSourceObservedAtSec: economicSupplyInputReferencePrice(fixedInput, assetId)?.observedAtSec ?? fixedInput.clockSec,
            failedRouteId: journalUnavailable ? "supply-attribution-retained-journal-unavailable"
              : sourceStale ? "supply-attribution-reference-stale-at-source" : SUPPLY_ATTRIBUTION_STALE_REFERENCE_REASON,
          });
        }
        return { attributionById: assetAttributionById, journalRecords: assetJournalRecords };
      }
      const assetDiagnostics = diagnosticsById[descriptor.assetId] ??= [];
      const performance = createSupplyAttributionPerformance();
      performanceById[descriptor.assetId] = performance.data;
      try {
      await runSupplyAttributionAssetCapture({
        descriptor, fixedInput, chainRpcs: performance.withRpcDiagnostics(chainRpcs, assetSignal), signal: assetSignal,
        executionWindow: options.executionWindow, db: options.db,
        dwellirNative: options.dwellirNative,
        assetDeadlineMs,
        observationClockSec, attributionById: assetAttributionById,
        journalRecords: assetJournalRecords,
        onDiagnostic: diagnostic => {
          retainDiagnostic(descriptor.assetId, diagnostic);
          performance.recordDiagnostic(diagnostic);
        },
        onPhase: performance.setPhase,
        onBodyRead: options.onBodyRead,
        diagnostics: assetDiagnostics,
      });
      } finally {
        performance.finish();
      }
      return { attributionById: assetAttributionById, journalRecords: assetJournalRecords };
    },
    {
      signal, executionWindow: options.executionWindow,
      // Unattempted and globally clipped assets outrank cost tiers next run.
      // Genuine local timeouts remain attempts, not starvation.
      startIndex,
      assetPriority: descriptor => wasStarved(descriptor) ? -1 : descriptor.executionPriority,
      assetTimeoutMs: descriptor => descriptor.assetId === "wm-m0"
        ? SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.wmAssetTimeoutMs
        : SUPPLY_ATTRIBUTION_CAPTURE_BUDGET.assetTimeoutMs,
    },
  );
  for (let index = 0; index < descriptors.length; index++) {
    const result = results[index];
    if (result.status === "completed") {
      Object.assign(attributionById, result.value.attributionById);
      journalRecords.push(...result.value.journalRecords);
    } else {
      failureReasonById[descriptors[index].assetId] = result.reason;
      // Every expected asset still receives an exact attempt outcome. Neither
      // timeout nor exhaustion is an empty inventory or a positive zero.
      await runSupplyAttributionAssetCapture({
        descriptor: descriptors[index], fixedInput, signal, observationClockSec,
        attributionById, journalRecords,
        diagnostics: diagnosticsById[descriptors[index].assetId],
        // Capture admission/deadline failures contain no temporal-skew proof.
        // The generation retains the exact budget failure separately.
        rejectionCode: "deployment-state-unavailable",
      });
    }
  }

  // Borrow the shadow census generation at the capture clock. It rides beside
  // `attributionById` only: the attribution generation never admits it, so
  // v10.38 alone can turn a census bound into scoring evidence.
  const deploymentSupplyCensus = options.db === undefined
    ? null
    : await readDeploymentSupplyCensusForCapture({
        db: options.db,
        clockSec: captureClockSec,
        signal,
      });

  return {
    attributionById,
    captureClockSec,
    expectedAssetIds,
    journalRecords,
    diagnosticsById,
    failureReasonById,
    performanceById,
    admissionById,
    ...(deploymentSupplyCensus === null
      ? {}
      : {
          deploymentSupplyCensusById: deploymentSupplyCensus.byId,
          deploymentSupplyCensus: deploymentSupplyCensus.provenance,
        }),
  };
}

