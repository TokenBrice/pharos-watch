import { toErrorMessage } from "@shared/lib/error-utils";
import { V9_MINIMUM_RATEABLE_ASSETS } from "@shared/types/safety-score-v9-coverage";
import type {
  V9PublicationHealth,
  V9PublicationHoldReason,
} from "@shared/types/report-cards-v9";
import type { SafetyScoreV9CurrentResponse } from "@shared/types/safety-score-v9-public";
import type { V9LaneEmitterDescriptor } from "@shared/types/safety-score-v9-incidents";
import { persistAlertSafetyV9SourceEnvelope } from "../alert-safety-source-cache";
import { buildSafetyScoreV9PublicationIdentity } from "../report-cards-v9-cache";
import { logWorkerEvent } from "../structured-log";
import type { LaneIncidentCertificateView } from "./extension-incidents";
import type { V9AssetQuarantine } from "./fact-set";
import { loadReviewedLaneEmitterCatalog } from "./lane-emitter-catalog";
import { loadLaneIncidentCertificates } from "./lane-incident-certificate-store";
import type { SafetyScoreV9CompilerInput } from "./native-input";
import {
  assessV9Publication,
  type SafetyScoreV9AcceptedPublicationBaseline,
  type V9PublicationAssessment,
  type V9PublicationCoverageFloor,
} from "./publication-assessment";
import type { V9PublicationAttempt } from "./publication-attempts";
import {
  safeFailure,
  SAFETY_SCORE_V9_PUBLICATION_DIAGNOSTIC_BUDGET_MS,
} from "./publication-failure";
import {
  buildSafetyScoreV9PublicationReplayCapture,
  SafetyScoreV9ReplayCaptureIdentityError,
  type SafetyScoreV9ReplayCaptureInput,
  type SafetyScoreV9ReplayLaneScreeningInput,
} from "./publication-replay-capture";
import { persistSafetyScoreV9PublicationAttempt } from "./publication-store";
import type { SafetyScoreV9TransferMaterialityGeneration } from "./transfer-materiality";

export function observationCoverageFloors(
  observedCount: number,
  expectedCount: number,
  rateableCount: number,
): V9PublicationCoverageFloor[] {
  const exactCount = observedCount === expectedCount;
  return [
    {
      id: "active-result-count",
      status: exactCount ? "pass" : "fail",
      observed: observedCount,
      required: `= ${expectedCount}`,
      detail: exactCount
        ? "The V9 publication contains one result for every active asset"
        : "The V9 publication result count does not match the active registry",
    },
    {
      id: "minimum-rateable-assets",
      status: rateableCount >= V9_MINIMUM_RATEABLE_ASSETS ? "pass" : "fail",
      observed: rateableCount,
      required: `>= ${V9_MINIMUM_RATEABLE_ASSETS}`,
      detail:
        rateableCount >= V9_MINIMUM_RATEABLE_ASSETS
          ? "The V9 publication meets the active-asset rateability floor"
          : "The V9 publication is below the active-asset rateability floor",
    },
  ];
}

export function heldPublicationHealth(args: {
  attemptedAtSec: number;
  reasons: V9PublicationHoldReason[];
  acceptedPublication: SafetyScoreV9AcceptedPublicationBaseline | null;
  previousHealth: V9PublicationHealth | null;
}): V9PublicationHealth {
  return {
    schemaVersion: 2,
    status: "held",
    acceptedPublicationGenerationId:
      args.acceptedPublication?.publicationGenerationId ??
      args.previousHealth?.acceptedPublicationGenerationId ??
      null,
    acceptedAtSec:
      args.acceptedPublication?.publishedAtSec ??
      args.previousHealth?.acceptedAtSec ??
      null,
    attemptedAtSec: args.attemptedAtSec,
    heldSinceSec:
      args.previousHealth?.status === "held"
        ? args.previousHealth.heldSinceSec
        : args.attemptedAtSec,
    reasons: args.reasons,
  };
}

export function publicationAttempt(args: {
  attemptedAtSec: number;
  outcome: V9PublicationAttempt["outcome"];
  publicationGenerationId: string | null;
  quarantines: readonly V9AssetQuarantine[];
  affectedAssetIds: readonly string[];
  failure?: V9PublicationAttempt["failure"];
}): V9PublicationAttempt {
  return {
    schemaVersion: 1,
    attemptedAtSec: args.attemptedAtSec,
    outcome: args.outcome,
    publicationGenerationId: args.publicationGenerationId,
    quarantines: [...args.quarantines],
    affectedAssetIds: [...args.affectedAssetIds],
    ...(args.failure ? { failure: args.failure } : {}),
  };
}

export function extractReplayCaptureInput(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
): SafetyScoreV9ReplayCaptureInput {
  return {
    baseInputGenerationId: fixedInput.baseInputGenerationId,
    clockSec: fixedInput.clockSec,
    safetyScoreV9SupplyAttributionById: fixedInput.safetyScoreV9SupplyAttributionById,
    ...(fixedInput.safetyScoreV9DeploymentSupplyCensusById === undefined
      ? {}
      : { safetyScoreV9DeploymentSupplyCensusById: fixedInput.safetyScoreV9DeploymentSupplyCensusById }),
    ...(fixedInput.safetyScoreV9DeploymentSupplyCensusBinding === undefined
      ? {}
      : { safetyScoreV9DeploymentSupplyCensusBinding: fixedInput.safetyScoreV9DeploymentSupplyCensusBinding }),
    evidenceJournalById: fixedInput.evidenceJournalById,
    supplyAttributionJournalById: fixedInput.supplyAttributionJournalById,
    pegProvenanceById: fixedInput.pegProvenanceById,
    pipelineGapByAssetId: fixedInput.pipelineGapByAssetId,
  };
}

export async function loadReviewedLaneCertificatesForClock(
  db: D1Database,
  clockSec: number,
  signal?: AbortSignal,
): Promise<{
  laneIncidentCertificates: Map<string, LaneIncidentCertificateView>;
  laneEmitterDescriptors: V9LaneEmitterDescriptor[];
  laneCertificateWarnings: string[];
}> {
  const laneIncidentCertificates = new Map<string, LaneIncidentCertificateView>();
  const { descriptors: laneEmitterDescriptors, reasons: laneCertificateWarnings } =
    loadReviewedLaneEmitterCatalog();
  try {
    const reads = await loadLaneIncidentCertificates(
      db,
      laneEmitterDescriptors.map((descriptor) => ({
        deploymentKey: descriptor.subjectDeploymentKey,
        screeningSetId: descriptor.screeningSetId,
      })),
      { nowSec: clockSec, signal },
    );
    for (const [deploymentKey, read] of reads) {
      if (read.state !== "current") {
        laneCertificateWarnings.push(`lane-incident-certificate-${read.state}:${deploymentKey}`);
        continue;
      }
      laneIncidentCertificates.set(deploymentKey, {
        screeningSetId: read.screeningSetId,
        certificate: read.certificate,
      });
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    laneIncidentCertificates.clear();
    laneCertificateWarnings.push(
      `lane-incident-certificates-unavailable:${toErrorMessage(error).slice(0, 120)}`,
    );
  }
  return { laneIncidentCertificates, laneEmitterDescriptors, laneCertificateWarnings };
}

export function assessV9PublicationWithFallback(
  args: Parameters<typeof assessV9Publication>[0],
  fallbackAffectedAssetIds: readonly string[],
): V9PublicationAssessment {
  try {
    return assessV9Publication(args);
  } catch (error) {
    return {
      decision: "hold",
      reasons: [
        {
          code: "assessment-failed",
          detail: safeFailure(error, "publication-gate").message.slice(0, 240),
        },
      ],
      affectedAssetIds: [...fallbackAffectedAssetIds],
    };
  }
}

export async function buildReplayCaptureBestEffort(args: {
  publication: Readonly<SafetyScoreV9CurrentResponse>;
  replayInput: Readonly<SafetyScoreV9ReplayCaptureInput>;
  transferMaterialityGeneration: SafetyScoreV9TransferMaterialityGeneration | null;
  sourceAdmissionBaseline: SafetyScoreV9AcceptedPublicationBaseline | null;
  laneScreening: SafetyScoreV9ReplayLaneScreeningInput;
  failureMessage: string;
}): Promise<string | undefined> {
  try {
    return (
      await buildSafetyScoreV9PublicationReplayCapture(
        args.publication,
        args.replayInput,
        args.transferMaterialityGeneration,
        args.sourceAdmissionBaseline,
        args.laneScreening,
      )
    ).value;
  } catch (error) {
    if (error instanceof SafetyScoreV9ReplayCaptureIdentityError) throw error;
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "safety_score_v9_replay_capture_retention_failed",
      job: "compute-safety-score-v9",
      message: args.failureMessage,
      metadata: { reason: toErrorMessage(error).slice(0, 200) },
    });
    return undefined;
  }
}

export async function persistAlertEnvelopeBestEffort(
  db: D1Database,
  publication: Readonly<SafetyScoreV9CurrentResponse>,
  publishedAt: number,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await persistAlertSafetyV9SourceEnvelope(
      db,
      {
        cards: publication.cards,
        safetyScoreIdentity: buildSafetyScoreV9PublicationIdentity(publication),
        publishedAt,
      },
      signal,
    );
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "safety_score_v9_alert_source_envelope_persist_failed",
      job: "compute-safety-score-v9",
      message: "Safety Score V9 alert source envelope could not be persisted",
      metadata: { error: String(error).slice(0, 200) },
    });
  }
}

export async function withIndependentPublicationBudget<T>(
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.timeout(SAFETY_SCORE_V9_PUBLICATION_DIAGNOSTIC_BUDGET_MS);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    operation(signal).then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export async function persistFailedPublicationAttemptBestEffort(args: {
  db: D1Database;
  attemptedAtSec: number;
  failure: NonNullable<V9PublicationAttempt["failure"]>;
}): Promise<void> {
  try {
    await withIndependentPublicationBudget((signal) =>
      persistSafetyScoreV9PublicationAttempt(args.db, {
        publicationAttempt: publicationAttempt({
          attemptedAtSec: args.attemptedAtSec,
          outcome: "failed",
          publicationGenerationId: null,
          quarantines: [],
          affectedAssetIds: [],
          failure: args.failure,
        }),
        publicationClockSec: args.attemptedAtSec,
        signal,
      }),
    );
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "safety_score_v9_failed_attempt_persist_failed",
      job: "compute-safety-score-v9",
      message: "Safety Score V9 failed attempt metadata could not be persisted",
      metadata: {
        attemptedAtSec: args.attemptedAtSec,
        stage: args.failure.stage,
        code: safeFailure(error, "publication-write").code,
        message: safeFailure(error, "publication-write").message,
      },
    });
  }
}
