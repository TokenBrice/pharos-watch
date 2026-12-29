import { canonicalV9RouteKey } from "@shared/lib/safety-score-v9/facts";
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
import type { SafetyScoreV9BridgeJoinDiagnostic } from "./candidate";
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
import { journalSafetyScorePublication, type SafetyScoreJournalResult } from "./publication-journal";
import {
  persistSafetyScoreV9Publication,
  persistSafetyScoreV9PublicationAttempt,
  type PersistSafetyScoreV9PublicationInput,
  type PersistSafetyScoreV9PublicationResult,
} from "./publication-store";
import type { SafetyScoreV9TransferMaterialityGeneration } from "./transfer-materiality";

/**
 * A held attempt is only attributable if the numbers it was decided on reach
 * `cron_runs.metadata`. The metadata compactor reduces every array diagnostic to
 * a `<key>Count` scalar once the payload crosses the 64 KiB cap — which this
 * producer always does — so `coverageFloors` and `reasons` arrive as bare counts
 * and a `coverage-floor-failed` hold shows no observed-vs-required value at all.
 * These two formatters mirror the same verdicts as bounded scalars that survive
 * compaction.
 */
export function summarizeCoverageFloors(
  floors: readonly V9PublicationCoverageFloor[],
): string {
  return floors
    .map(
      (floor) =>
        `${floor.id}:${floor.status}:observed=${floor.observed ?? "null"},required=${floor.required}`,
    )
    .join(";");
}

export function summarizeHoldReasons(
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
export function summarizeBridgeJoinDiagnostics(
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

export function logPublicationGenerationDeltas(
  candidate: SafetyScoreV9CurrentResponse,
  accepted: SafetyScoreV9AcceptedPublicationBaseline | null,
): void {
  if (accepted === null) return;
  const acceptedById = new Map(accepted.cards.map((card) => [card.id, card]));
  let warn = false;
  let primaryRouteChurnCount = 0;
  let capacityChangesCount = 0;
  let pillarChangesCount = 0;
  const primaryRouteChurn: Array<Record<string, unknown>> = [];
  const capacityChanges: Array<Record<string, unknown>> = [];
  const pillarChanges: Array<Record<string, unknown>> = [];
  for (const card of candidate.cards) {
    const prior = acceptedById.get(card.id);
    if (
      prior === undefined ||
      !("breakdowns" in card) ||
      card.breakdowns === null ||
      prior.pillarScores === null
    ) {
      continue;
    }
    const route = card.breakdowns.exit.primaryRoute;
    const candidatePrimary = route?.key ?? null;
    const acceptedPrimary = prior.primaryRouteKey;
    const candidateCapacity = route?.capacity?.executableUsd ?? null;
    const acceptedCapacity = prior.primaryRouteCapacityUsd;
    // Canonical keys include the source generation. The compact baseline
    // retains the DEX generation only. Both generation and route IDs may
    // contain colons, so match the complete lane and route without splitting.
    const sameRoute = candidatePrimary === acceptedPrimary || (route != null && acceptedPrimary != null && (
      route.lane === "dex" && accepted.dexGenerationId != null
        ? acceptedPrimary === canonicalV9RouteKey("dex", accepted.dexGenerationId, route.routeId)
        : acceptedPrimary.startsWith(`${route.lane}:`) && acceptedPrimary.endsWith(`:${route.routeId}`)
    ));
    if (!sameRoute) {
      const exitScoreDelta = card.breakdowns.exit.publishedScore === null || prior.pillarScores.exit === null
        ? null : card.breakdowns.exit.publishedScore - prior.pillarScores.exit;
      if (exitScoreDelta != null && Math.abs(exitScoreDelta) >= 10) warn = true;
      primaryRouteChurnCount++;
      if (primaryRouteChurn.length < 20) primaryRouteChurn.push({
        assetId: card.id, acceptedPrimary, candidatePrimary, exitScoreDelta,
      });
    }
    if (candidateCapacity !== acceptedCapacity) {
      if (acceptedCapacity != null && acceptedCapacity >= 100_000
        && candidateCapacity != null && candidateCapacity <= acceptedCapacity * 0.5) warn = true;
      capacityChangesCount++;
      if (capacityChanges.length < 20) capacityChanges.push({
        assetId: card.id,
        acceptedCapacityUsd: acceptedCapacity,
        candidateCapacityUsd: candidateCapacity,
        deltaUsd:
          candidateCapacity === null || acceptedCapacity === null
            ? null
            : candidateCapacity - acceptedCapacity,
      });
    }
    for (const pillar of ["backing", "exit", "control"] as const) {
      const currentScore = card.breakdowns[pillar].publishedScore;
      const priorScore = prior.pillarScores[pillar];
      const delta = currentScore === null || priorScore === null ? null : currentScore - priorScore;
      if (delta !== null && Math.abs(delta) >= 1) {
        pillarChangesCount++;
        if (pillarChanges.length < 20) pillarChanges.push({ assetId: card.id, pillar, delta });
      }
    }
  }
  if (
    primaryRouteChurn.length === 0 &&
    capacityChanges.length === 0 &&
    pillarChanges.length === 0
  ) return;
  logWorkerEvent({
    scope: "lib",
    level: warn ? "warn" : "info",
    event: "safety_score_v9_generation_delta",
    job: "compute-safety-score-v9",
    message: "Safety Score V9 route or pillar state changed between accepted generations",
    metadata: {
      acceptedPublicationGenerationId: accepted.publicationGenerationId,
      candidatePublicationGenerationId: candidate.publicationGenerationId,
      primaryRouteChurnCount, capacityChangesCount, pillarChangesCount,
      primaryRouteChurn,
      capacityChanges,
      pillarChanges,
    },
  });
}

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

type CandidateSettlement = Omit<Parameters<typeof journalSafetyScorePublication>[0], "outcome" | "holdReasons"> &
  Pick<PersistSafetyScoreV9PublicationInput, "queueFence" | "timing" | "work"> & {
    clockSec: number;
    quarantines: readonly V9AssetQuarantine[];
    affectedAssetIds: readonly string[];
    beforeJournal?: () => void;
  } & (
    | {
        outcome: "held";
        reasons: V9PublicationHoldReason[];
        acceptedPublication: SafetyScoreV9AcceptedPublicationBaseline | null;
        previousHealth: V9PublicationHealth | null;
        alreadyHeld?: boolean;
      }
    | {
        outcome: "accepted";
        alreadyCommitted?: boolean;
        onCommitted?: (result: PersistSafetyScoreV9PublicationResult) => void;
        acceptance: Pick<PersistSafetyScoreV9PublicationInput,
          "publicationReplayCaptureValue" | "publicationReplayBaseValue" | "evaluatorCommitSha" | "deferPublicMaterialization"> &
          Required<Pick<PersistSafetyScoreV9PublicationInput, "buildAcceptedProjections">>;
      }
  );

/** Ownership/admission and ambiguous-write recovery stay with the caller. Only
 * a verified queue retry can skip the canonical write and replay side effects. */
export async function settleSafetyScoreV9Candidate(input: CandidateSettlement) {
  const { db, clockSec, publication, signal, quarantines, affectedAssetIds, queueFence } = input;
  const held = input.outcome === "held";
  const generationId = publication.publicationGenerationId;
  const common = {
    publicationClockSec: clockSec, signal, queueFence, timing: input.timing, work: input.work,
    publicationAttempt: publicationAttempt({
      attemptedAtSec: clockSec, quarantines, affectedAssetIds,
      outcome: held ? "held" : affectedAssetIds.length ? "published-partial" : "published-clean",
      publicationGenerationId: held ? null : generationId,
    }),
  };
  let persisted: PersistSafetyScoreV9PublicationResult | undefined;
  if (held) {
    if (!queueFence || !input.alreadyHeld) {
      await persistSafetyScoreV9Publication(db, {
        ...common,
        publicationHealth: heldPublicationHealth({
          attemptedAtSec: clockSec, reasons: input.reasons,
          acceptedPublication: input.acceptedPublication, previousHealth: input.previousHealth,
        }),
      });
    }
  } else {
    if (!queueFence || !input.alreadyCommitted) {
      persisted = await persistSafetyScoreV9Publication(db, {
        ...common, ...input.acceptance, publication,
        publicationHealth: {
          schemaVersion: 2, status: "current", acceptedPublicationGenerationId: generationId,
          acceptedAtSec: clockSec, attemptedAtSec: clockSec, heldSinceSec: null, reasons: [],
        },
      });
      input.onCommitted?.(persisted);
    }
    await persistAlertEnvelopeBestEffort(db, publication, clockSec, signal);
  }

  let journal: SafetyScoreJournalResult = { status: "skipped", reason: "post-commit-interrupted", rows: 0 };
  try {
    input.beforeJournal?.();
    journal = await journalSafetyScorePublication({
      db, publication, signal, fixedInput: input.fixedInput, attemptId: input.attemptId,
      attemptedAtSec: input.attemptedAtSec, outcome: input.outcome,
      ...(held ? { holdReasons: input.reasons } : {}),
      transferMaterialityGenerationId: input.transferMaterialityGenerationId,
    });
  } catch (error) {
    // Queue completion is independent of the best-effort journal. The single
    // pass runner records interruption after either durable outcome.
    if (!queueFence && !held) throw error;
    return { persisted, journal, interruption: { error } };
  }
  return { persisted, journal };
}
