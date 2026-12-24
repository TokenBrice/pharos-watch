import { toErrorMessage } from "@shared/lib/error-utils";
import { deflateSync, inflateSync, strFromU8, strToU8 } from "fflate";
import { safetyScorePublicationIdentitiesMatch } from "@shared/lib/safety-score-publication";
import type {
  V9PublicationHoldReason,
} from "@shared/types/report-cards-v9";
import type { SafetyScoreV9CurrentResponse } from "@shared/types/safety-score-v9-public";
import type { SafetyScoreV9PublicationIdentity } from "@shared/types/safety-score-publication";
import { z } from "zod";
import {
  normalizeSafetyScoreV9CompilerInput,
  withNormalizedV9JournalProjections,
  type SafetyScoreV9CompilerInput,
} from "./native-input";
import {
  buildSafetyScoreV9PublicationFromOwnedInput,
  type SafetyScoreV9BridgeJoinDiagnostic,
} from "./candidate";
import {
  expiredMeasuredExitAssetIdsFromRoutes,
  projectExpiredMeasuredExitRoutes,
  type SafetyScoreV9AcceptedPublicationBaseline,
  type V9PublicationCoverageFloor,
} from "./publication-assessment";
import {
  persistSafetyScoreV9Publication,
  loadSafetyScoreV9PublicationIdentityEnvelope,
  type SafetyScoreV9PersistWork,
} from "./publication-store";
import type { V9PublicMaterializationWork } from "../report-cards-v9-materialization";
import { loadSafetyScoreV9PublicationHealth } from "./publication-health";
import type { V9PublicationPhaseElapsedMs, V9PublicationAbortCause } from "./publication-attempts";
import type { V9AssetQuarantine } from "./fact-set";
import { loadSafetyScoreV9AcceptedBaselineState } from "./accepted-projection-readers";
import { applySafetyScoreV9GradeHysteresis } from "@shared/lib/safety-score-v9/grade-hysteresis";
import { buildSafetyScoreV9PublicationIdentity } from "../report-cards-v9-cache";
import { logWorkerEvent } from "../structured-log";
import type { SafetyScoreV9TransferMaterialityGeneration } from "./transfer-materiality";
import type { SafetyScoreV9ReplayCaptureInput } from "./publication-replay-capture";
import { journalSafetyScorePublication, type SafetyScoreJournalResult } from "./publication-journal";
import { archiveSafetyScoreCapture, type SafetyScoreCaptureArchiveResult } from "./capture-archive";
import { buildSafetyScoreV9AcceptedProjections } from "./accepted-projections";
import { materializeAcceptedPublication, type SafetyScoreV9PublicMaterializationRunResult } from "./publication-materialization";
import { safeFailure, SafetyScoreV9AcceptedBaselineProjectionError, type SafetyScoreV9PublicationFailureStage } from "./publication-failure";
import {
  assessV9PublicationWithFallback,
  buildReplayCaptureBestEffort,
  extractReplayCaptureInput,
  heldPublicationHealth,
  loadReviewedLaneCertificatesForClock,
  observationCoverageFloors,
  persistAlertEnvelopeBestEffort,
  persistFailedPublicationAttemptBestEffort,
  publicationAttempt,
  withIndependentPublicationBudget,
} from "./publication-lifecycle-helpers";

// Non-scheduled publication fallback.
const SAFETY_SCORE_V9_PUBLICATION_TIMEOUT_MS = 2 * 60_000;
// Initial headroom for up to two 5s independent operations (commit check and
// failed-attempt write) plus 5s cron settlement, not a measured persistence p99.
const SAFETY_SCORE_V9_PUBLICATION_SETTLEMENT_RESERVE_MS = 15_000;
const SAFETY_SCORE_V9_PUBLICATION_MINIMUM_BUDGET_MS = 10_000;
const SAFETY_SCORE_V9_PUBLICATION_ATTEMPT_PREFIX =
  "safety-score-v9-publication";

/**
 * Run-metadata-only sub-phase wall time (not persisted in attempt records):
 * persist splits admission/reads from the atomic acceptance write; materialize
 * splits representation staging writes from the selecting transaction.
 */
export interface SafetyScoreV9PublicationSubphaseElapsedMs {
  persistPrepare: number | null;
  persistCommit: number | null;
  materializeStage: number | null;
  materializeSelect: number | null;
}

/**
 * Run-metadata-only scalars the frozen Workers clock can measure (absolute
 * deadlines, time left at a fresh clock, one I/O interval) plus work counts
 * already at hand. Null means not reached or not measured, never zero.
 */
export interface SafetyScoreV9PublicationWork extends SafetyScoreV9PersistWork, V9PublicMaterializationWork {
  windowDeadlineAtMs?: number | null;
  publisherDeadlineAtMs?: number | null;
  publicationBudgetMs?: number | null;
  materializeRemainingMs?: number | null;
}

interface SafetyScoreV9PublicationOptions {
  db: D1Database;
  captureArchiveBucket?: R2Bucket;
  captureArchiveContext?: ExecutionContext;
  /**
   * Commit acceptance before materializing public representations. Off keeps
   * staging and selection inside the acceptance batch until every public
   * reader tolerates unselected staged rows (SAFETY_V9_DEFERRED_MATERIALIZATION).
   */
  deferPublicMaterialization?: boolean;
  publicationDeadlineMs?: number;
  /** Original compressed prepare-time envelope; retained without re-serialization. */
  fixedInputCacheValue?: string;
  signal?: AbortSignal;
  nowSec?: number;
  transferMaterialityGeneration?: SafetyScoreV9TransferMaterialityGeneration | null;
}

export type RunSafetyScoreV9PublicationInput = SafetyScoreV9PublicationOptions & (
  | {
      fixedInput: unknown;
      prepareFixedInput?: (
        fixedInput: Readonly<SafetyScoreV9CompilerInput>, signal: AbortSignal,
      ) => Promise<unknown>;
      capturedInput?: never;
    }
  | {
      capturedInput: {
        owner: { value: Readonly<SafetyScoreV9CompilerInput> | null };
        enrich?: (
          fixedInput: Readonly<SafetyScoreV9CompilerInput>, signal: AbortSignal,
        ) => Promise<SafetyScoreV9CompilerInput>;
      };
      fixedInput?: never;
      prepareFixedInput?: never;
    }
);

export type SafetyScoreV9PublicationRunResult = (
  | {
      status: "published";
      attemptId: string;
      publicationGenerationId: string;
      candidateId: string;
      outcome: "clean" | "partial";
      quarantines: readonly V9AssetQuarantine[];
      affectedAssetIds: readonly string[];
      bridgeJoinDiagnostics: readonly SafetyScoreV9BridgeJoinDiagnostic[];
      journal: SafetyScoreJournalResult;
      captureArchive: SafetyScoreCaptureArchiveResult;
      publicMaterialization: SafetyScoreV9PublicMaterializationRunResult;
      warnings: string[];
      postCommitFailure: { stage: SafetyScoreV9PublicationFailureStage; code: string; message: string } | null;
    }
  | {
      status: "held";
      attemptId: string;
      attemptedPublicationGenerationId: string;
      reasons: V9PublicationHoldReason[];
      /**
       * Observed-vs-required values for every coverage floor, so a
       * `coverage-floor-failed` hold in cron metadata shows how far below the
       * floor the attempt landed without replaying the compile.
       */
      coverageFloors: readonly V9PublicationCoverageFloor[];
      quarantines: readonly V9AssetQuarantine[];
      affectedAssetIds: readonly string[];
      bridgeJoinDiagnostics: readonly SafetyScoreV9BridgeJoinDiagnostic[];
      journal: SafetyScoreJournalResult;
      captureArchive: SafetyScoreCaptureArchiveResult;
      warnings: string[];
      postCommitFailure: { stage: SafetyScoreV9PublicationFailureStage; code: string; message: string } | null;
    }
  | {
      status: "failed";
      attemptId: string;
      stage: SafetyScoreV9PublicationFailureStage;
      code: string;
      message: string;
      journal: SafetyScoreJournalResult;
      captureArchive: SafetyScoreCaptureArchiveResult;
    }) & {
      phaseElapsedMs: V9PublicationPhaseElapsedMs;
      subphaseElapsedMs: SafetyScoreV9PublicationSubphaseElapsedMs;
      work?: SafetyScoreV9PublicationWork;
      phaseTimingBasis: "workers-io-boundary-attributed";
      abortCause: V9PublicationAbortCause | null;
    };

function sameBaseInput(
  left: Readonly<SafetyScoreV9CompilerInput>,
  right: Readonly<SafetyScoreV9CompilerInput>,
): boolean {
  return (
    left.baseInputGenerationId === right.baseInputGenerationId &&
    left.sourceGeneration === right.sourceGeneration
  );
}

function takePublicationFixedInput(input: RunSafetyScoreV9PublicationInput): Readonly<SafetyScoreV9CompilerInput> {
  if (input.capturedInput !== undefined) {
    const fixedInput = input.capturedInput.owner.value;
    input.capturedInput.owner.value = null;
    if (fixedInput === null) throw new Error("Safety Score v9 input ownership was already transferred");
    return fixedInput;
  }
  return normalizeSafetyScoreV9CompilerInput(input.fixedInput);
}

// Reloaders inflate bytes this run deflated from an already normalized input,
// so only the container shape is re-asserted before the consumer reads it.
const ReloadedCompilerInputSchema = z.custom<SafetyScoreV9CompilerInput>(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value),
);
const ReloadedReplayCaptureInputSchema = z.custom<SafetyScoreV9ReplayCaptureInput>(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value),
);

function publicationInputReloader(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  normalize: (value: SafetyScoreV9CompilerInput) => SafetyScoreV9CompilerInput,
) {
  const bytes = deflateSync(strToU8(JSON.stringify(fixedInput)), { level: 1 });
  return () => normalize(ReloadedCompilerInputSchema.parse(JSON.parse(strFromU8(inflateSync(bytes)))));
}

function publicationReplayInputReloader(fixedInput: Readonly<SafetyScoreV9CompilerInput>) {
  const bytes = deflateSync(strToU8(JSON.stringify(extractReplayCaptureInput(fixedInput))), { level: 1 });
  return (): SafetyScoreV9ReplayCaptureInput => ReloadedReplayCaptureInputSchema.parse(JSON.parse(strFromU8(inflateSync(bytes))));
}

async function preparePublicationInput(
  input: RunSafetyScoreV9PublicationInput,
  owner: { value: Readonly<SafetyScoreV9CompilerInput> | null },
  signal: AbortSignal,
) {
  let fixedInput = owner.value!;
  owner.value = null;
  const prepareFixedInput = input.capturedInput?.enrich ?? input.prepareFixedInput;
  const normalizePreparedInput = input.capturedInput?.enrich
    ? withNormalizedV9JournalProjections
    : normalizeSafetyScoreV9CompilerInput;
  if (prepareFixedInput) {
    const prepared = await prepareFixedInput(fixedInput, signal);
    const preparedFixedInput = normalizePreparedInput(prepared as SafetyScoreV9CompilerInput);
    if (!sameBaseInput(preparedFixedInput, fixedInput)) {
      throw new Error("Safety Score v9 preparation changed the authoritative fixed input");
    }
    fixedInput = preparedFixedInput;
  }
  return {
    owner: { value: fixedInput as Readonly<SafetyScoreV9CompilerInput> | null, reload: publicationInputReloader(fixedInput, normalizePreparedInput) },
    replay: input.fixedInputCacheValue === undefined ? null : publicationReplayInputReloader(fixedInput),
    expiredRoutes: projectExpiredMeasuredExitRoutes(fixedInput),
    summary: {
      clockSec: fixedInput.clockSec,
      activeAssetIds: fixedInput.activeAssetIds,
      baseInputGenerationId: fixedInput.baseInputGenerationId,
      sourceGeneration: fixedInput.sourceGeneration,
      dexGenerationId: fixedInput.dexGenerationId,
      redemptionGenerationId: fixedInput.redemptionGenerationId,
      inputFreshness: fixedInput.inputFreshness,
      registryFingerprint: fixedInput.registryFingerprint,
      v9PublicationInputHealth: fixedInput.v9PublicationInputHealth,
    },
  };
}

function releasedPublicationInput(): never {
  throw new Error("Safety Score v9 compilation already completed");
}

function fallbackNowSec(): number {
  return Math.max(0, Math.floor(Date.now() / 1_000));
}

function nowSecAtLeast(minimum: number, override?: number): number {
  const value = override ?? fallbackNowSec();
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      "Safety Score v9 publication clock must be epoch seconds",
    );
  }
  return Math.max(minimum, value);
}

export function getSafetyScoreV9PublicationBudgetMs(
  nowMs: number,
  inheritedDeadlineMs?: number,
): number {
  // The fallback bounds non-scheduled callers; it is not a scheduled ceiling.
  const availableMs = inheritedDeadlineMs === undefined
    ? SAFETY_SCORE_V9_PUBLICATION_TIMEOUT_MS
    : inheritedDeadlineMs - nowMs - SAFETY_SCORE_V9_PUBLICATION_SETTLEMENT_RESERVE_MS;
  // Refuse late admission instead of extending a caller's absolute deadline.
  return availableMs >= SAFETY_SCORE_V9_PUBLICATION_MINIMUM_BUDGET_MS
    ? Math.floor(availableMs) : 0;
}

function logPublicationGenerationDeltas(
  candidate: SafetyScoreV9CurrentResponse,
  accepted: SafetyScoreV9AcceptedPublicationBaseline | null,
): void {
  if (accepted === null) return;
  const acceptedById = new Map(accepted.cards.map((card) => [card.id, card]));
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
    const candidatePrimary = card.breakdowns.exit.primaryRoute?.key ?? null;
    const acceptedPrimary = prior.primaryRouteKey;
    const candidateCapacity =
      card.breakdowns.exit.primaryRoute?.capacity?.executableUsd ?? null;
    const acceptedCapacity = prior.primaryRouteCapacityUsd;
    if (
      candidatePrimary !== acceptedPrimary &&
      primaryRouteChurn.length < 20
    ) {
      primaryRouteChurn.push({
        assetId: card.id,
        acceptedPrimary,
        candidatePrimary,
        exitScoreDelta:
          card.breakdowns.exit.publishedScore === null || prior.pillarScores.exit === null
            ? null : card.breakdowns.exit.publishedScore - prior.pillarScores.exit,
      });
    }
    if (
      candidateCapacity !== acceptedCapacity &&
      capacityChanges.length < 20
    ) {
      capacityChanges.push({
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
      if (delta !== null && Math.abs(delta) >= 1 && pillarChanges.length < 20) {
        pillarChanges.push({ assetId: card.id, pillar, delta });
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
    level:
      primaryRouteChurn.some(
        (item) =>
          typeof item.exitScoreDelta === "number" &&
          Math.abs(item.exitScoreDelta) >= 10,
      ) ||
      capacityChanges.some((item) => {
        const acceptedCapacity = item.acceptedCapacityUsd;
        const candidateCapacity = item.candidateCapacityUsd;
        return (
          typeof acceptedCapacity === "number" &&
          acceptedCapacity >= 100_000 &&
          typeof candidateCapacity === "number" &&
          candidateCapacity <= acceptedCapacity * 0.5
        );
      })
        ? "warn"
        : "info",
    event: "safety_score_v9_generation_delta",
    job: "compute-safety-score-v9",
    message: "Safety Score V9 route or pillar state changed between accepted generations",
    metadata: {
      acceptedPublicationGenerationId: accepted.publicationGenerationId,
      candidatePublicationGenerationId: candidate.publicationGenerationId,
      primaryRouteChurn,
      capacityChanges,
      pillarChanges,
    },
  });
}

export async function runSafetyScoreV9Publication(
  input: RunSafetyScoreV9PublicationInput,
): Promise<SafetyScoreV9PublicationRunResult> {
  let stage: SafetyScoreV9PublicationFailureStage = "base-input";
  let attemptedAtSec = fallbackNowSec();
  let attemptId = `${SAFETY_SCORE_V9_PUBLICATION_ATTEMPT_PREFIX}:${attemptedAtSec}`;
  const startedAtMs = Date.now();
  const budgetMs = getSafetyScoreV9PublicationBudgetMs(startedAtMs, input.publicationDeadlineMs);
  const publicationDeadlineMs = startedAtMs + budgetMs;
  const timeoutSignal = AbortSignal.timeout(budgetMs);
  const publicationSignal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  // Production Workers clocks advance at I/O boundaries, not during pure CPU
  // work. These deltas are attribution hints, not CPU-phase measurements.
  const phaseElapsedMs: V9PublicationPhaseElapsedMs = {
    enrichment: null, baselineLoad: null, compile: null, assess: null,
    serialize: null, persist: null, journal: null, archive: null,
  };
  const subphaseElapsedMs: SafetyScoreV9PublicationSubphaseElapsedMs = {
    persistPrepare: null, persistCommit: null, materializeStage: null, materializeSelect: null,
  };
  const work: SafetyScoreV9PublicationWork = {
    windowDeadlineAtMs: input.publicationDeadlineMs ?? null, publisherDeadlineAtMs: publicationDeadlineMs,
    publicationBudgetMs: budgetMs, materializeRemainingMs: null, persistReferenceReadMs: null,
    storedChars: null, compressedBytes: null, packedBytes: null, uncompressedBytes: null, commitStatements: null,
    publicationChunks: null, cohortChunks: null, cohortBytes: null, baselineBytes: null, lenderBytes: null,
    stageFlushes: null, stagedBytes: null,
  };
  let activePhase: keyof V9PublicationPhaseElapsedMs | null = null;
  let phaseStartedAtMs = startedAtMs;
  let committed = false;
  let pendingPublished: Extract<SafetyScoreV9PublicationRunResult, { status: "published" }> | null = null;
  let pendingIdentity: SafetyScoreV9PublicationIdentity | null = null;
  let pendingClockSec: number | null = null;
  const finishPhase = () => {
    if (activePhase !== null) {
      phaseElapsedMs[activePhase] = Math.max(0, Date.now() - phaseStartedAtMs);
      activePhase = null;
    }
  };
  const abortCause = (): V9PublicationAbortCause | null => {
    const source = publicationSignal.aborted
      ? input.signal?.aborted && publicationSignal.reason === input.signal.reason ? "caller" : "publication-deadline"
      : Date.now() >= publicationDeadlineMs ? "publication-deadline" : null;
    if (source === null) return null;
    const reason: unknown = source === "caller" ? input.signal?.reason : timeoutSignal.reason;
    return {
      source,
      name: (reason instanceof Error ? reason.name : source === "caller" ? "AbortError" : "TimeoutError").slice(0, 80),
      message: (reason === undefined ? "Publication deadline exhausted" : toErrorMessage(reason)).slice(0, 500),
    };
  };
  const beginPhase = (nextStage: SafetyScoreV9PublicationFailureStage, phase: keyof V9PublicationPhaseElapsedMs) => {
    finishPhase();
    // Check while the previous stage is still active: a synchronous compile
    // overrun must remain a compile failure, not be attributed to assessment.
    if (publicationSignal.aborted) throw publicationSignal.reason;
    if (Date.now() >= publicationDeadlineMs) throw new DOMException("Publication deadline exhausted", "TimeoutError");
    stage = nextStage;
    activePhase = phase;
    phaseStartedAtMs = Date.now();
  };

  try {
    if (publicationSignal.aborted) throw publicationSignal.reason;
    if (budgetMs === 0) throw new DOMException("Insufficient publication window after settlement reserve", "TimeoutError");
    if (
      input.nowSec !== undefined &&
      (!Number.isInteger(input.nowSec) || input.nowSec < 0)
    ) {
      throw new Error(
        "Safety Score v9 publication clock must be epoch seconds",
      );
    }
    const fixedInputOwner = { value: takePublicationFixedInput(input) as Readonly<SafetyScoreV9CompilerInput> | null };
    attemptedAtSec = nowSecAtLeast(fixedInputOwner.value!.clockSec, input.nowSec);
    attemptId = `${SAFETY_SCORE_V9_PUBLICATION_ATTEMPT_PREFIX}:${attemptedAtSec}`;

    beginPhase("v9-enrichment", "enrichment");
    const preparedInput = await preparePublicationInput(input, fixedInputOwner, publicationSignal);
    const fixedInput = preparedInput.summary;

    beginPhase("publication-gate", "baselineLoad");
    const acceptedState = await loadSafetyScoreV9AcceptedBaselineState(input.db, publicationSignal);
    if (acceptedState.kind === "unavailable") {
      throw new SafetyScoreV9AcceptedBaselineProjectionError(acceptedState.reason);
    }
    const acceptedPublication = acceptedState.kind === "accepted" ? acceptedState.projection.baseline : null;
    const previousHealth = acceptedState.health;

    beginPhase("compile", "compile");
    // v10.39 lane closure inputs: read every admitted certificate chain once and
    // hand only `current` chains to the compiler. A failed read closes nothing
    // (fail closed) and names itself in the publication warnings.
    const {
      laneIncidentCertificates,
      laneEmitterDescriptors,
      laneCertificateWarnings,
    } = await loadReviewedLaneCertificatesForClock(input.db, fixedInput.clockSec, publicationSignal);
    const pipeline = buildSafetyScoreV9PublicationFromOwnedInput({
      fixedInputOwner: preparedInput.owner,
      publishedAtSec: fixedInput.clockSec,
      transferMaterialityGeneration: input.transferMaterialityGeneration ?? null,
      measuredExitExpiry: { routes: preparedInput.expiredRoutes, acceptedPublication },
      laneIncidentCertificates,
      laneEmitterDescriptors,
    });
    preparedInput.owner.reload = releasedPublicationInput;
    // Grade hysteresis (10.26) is applied before assessment and journaling so
    // every consumer sees the grade that will actually be published.
    const publication = applySafetyScoreV9GradeHysteresis(pipeline.candidate, acceptedPublication);
    const coverageFloors = observationCoverageFloors(
      publication.cards.length,
      fixedInput.activeAssetIds.length,
      publication.completeness.ratedCount,
    );

    beginPhase("assess", "assess");
    const assessment = assessV9PublicationWithFallback(
      (() => {
        logPublicationGenerationDeltas(publication, acceptedPublication);
        return {
          inputHealth: fixedInput.v9PublicationInputHealth,
          // The witness-aware re-detection must agree with the compiler's quarantines.
          expiredMeasuredExitAssetIds: [...new Set([...pipeline.measuredExitExpiry.assetIds,
            ...expiredMeasuredExitAssetIdsFromRoutes(preparedInput.expiredRoutes, publication, acceptedPublication)])],
          candidate: publication,
          acceptedPublication,
          coverageFloors,
          quarantinedAssetIds: pipeline.quarantines.map(
            (quarantine) => quarantine.assetId,
          ),
          quarantineAffectedAssetIds:
            pipeline.quarantineAffectedAssetIds,
        };
      })(),
      pipeline.quarantineAffectedAssetIds,
    );

    if (assessment.decision === "hold") {
      beginPhase("publication-write", "persist");
      await persistSafetyScoreV9Publication(input.db, {
        publicationHealth: heldPublicationHealth({
          attemptedAtSec: fixedInput.clockSec,
          reasons: assessment.reasons,
          acceptedPublication,
          previousHealth,
        }),
        publicationAttempt: publicationAttempt({
          attemptedAtSec: fixedInput.clockSec,
          outcome: "held",
          publicationGenerationId: null,
          quarantines: pipeline.quarantines,
          affectedAssetIds: assessment.affectedAssetIds,
        }),
        publicationClockSec: fixedInput.clockSec,
        signal: publicationSignal,
        timing: subphaseElapsedMs,
        work,
      });
      let journal: SafetyScoreJournalResult = { status: "skipped", reason: "post-commit-interrupted", rows: 0 };
      let postCommitFailure: { stage: SafetyScoreV9PublicationFailureStage; code: string; message: string } | null = null;
      try {
        beginPhase("journal", "journal");
        journal = await journalSafetyScorePublication({
          db: input.db, publication, fixedInput, attemptId, attemptedAtSec,
          outcome: "held", holdReasons: assessment.reasons,
          transferMaterialityGenerationId: input.transferMaterialityGeneration?.generationId ?? null,
          signal: publicationSignal,
        });
      } catch (error) {
        postCommitFailure = { stage, ...safeFailure(error, stage) };
      }
      finishPhase();
      const cause = abortCause();
      if (postCommitFailure === null && cause !== null) {
        postCommitFailure = { stage, ...safeFailure(publicationSignal.reason, stage) };
      }
      if (postCommitFailure !== null) {
        logWorkerEvent({
          scope: "lib", level: "warn", event: "safety_score_v9_held_journal_interrupted",
          job: "compute-safety-score-v9", message: "Held publication state retained after journal interruption",
          metadata: { abortCause: cause, ...postCommitFailure },
        });
      }
      return {
        status: "held",
        attemptId,
        phaseElapsedMs,
        subphaseElapsedMs,
        work,
        phaseTimingBasis: "workers-io-boundary-attributed",
        abortCause: cause,
        warnings: postCommitFailure === null ? [] : ["held-state-committed-before-journal-failure"],
        postCommitFailure,
        journal,
        captureArchive: { status: "skipped", reason: "publication-held" },
        attemptedPublicationGenerationId:
          publication.publicationGenerationId,
        reasons: assessment.reasons,
        coverageFloors,
        quarantines: pipeline.quarantines,
        affectedAssetIds: assessment.affectedAssetIds,
        bridgeJoinDiagnostics: pipeline.bridgeJoinDiagnostics ?? [],
      };
    }

    if (
      fixedInput.baseInputGenerationId !==
      publication.baseInputGenerationId
    ) {
      throw new Error(
        "Accepted Safety Score v9 input does not match the publication base generation",
      );
    }
    beginPhase("serialize", "serialize");
    const partial = assessment.affectedAssetIds.length > 0;
    let replayCaptureValue: string | undefined;
    if (input.fixedInputCacheValue !== undefined) {
      replayCaptureValue = await buildReplayCaptureBestEffort({
        publication,
        replayInput: preparedInput.replay!(),
        transferMaterialityGeneration: input.transferMaterialityGeneration ?? null,
        sourceAdmissionBaseline: acceptedPublication,
        laneScreening: { certificates: laneIncidentCertificates, descriptors: laneEmitterDescriptors },
        failureMessage: "Accepted replay delta could not be serialized; canonical publication continues",
      });
    }
    preparedInput.replay = null;
    beginPhase("publication-write", "persist");
    pendingIdentity = buildSafetyScoreV9PublicationIdentity(publication);
    pendingClockSec = fixedInput.clockSec;
    pendingPublished = {
      status: "published", attemptId,
      publicationGenerationId: publication.publicationGenerationId,
      candidateId: publication.candidateId,
      outcome: partial ? "partial" : "clean",
      quarantines: pipeline.quarantines,
      affectedAssetIds: assessment.affectedAssetIds,
      bridgeJoinDiagnostics: pipeline.bridgeJoinDiagnostics ?? [],
      journal: { status: "skipped", reason: "post-commit-interrupted", rows: 0 },
      captureArchive: { status: "skipped", reason: "post-commit-interrupted" },
      publicMaterialization: { status: "skipped", reason: "post-commit-interrupted" },
      warnings: laneCertificateWarnings, postCommitFailure: null, phaseElapsedMs, subphaseElapsedMs, work, abortCause: null,
      phaseTimingBasis: "workers-io-boundary-attributed",
    };
    const persisted = await persistSafetyScoreV9Publication(input.db, {
      publication,
      buildAcceptedProjections: (accepted) =>
        buildSafetyScoreV9AcceptedProjections(
          accepted,
          pipeline.measuredExitExpiry.witnessesByAssetId,
          pipeline.verifiedEmptyExitBaselineOptions,
          pipeline.lenderCollateralBackingScoresByAssetId,
        ),
      publicationReplayCaptureValue: replayCaptureValue,
      publicationReplayBaseValue: replayCaptureValue === undefined ? undefined : input.fixedInputCacheValue,
      publicationHealth: {
        schemaVersion: 2,
        status: "current",
        acceptedPublicationGenerationId:
          publication.publicationGenerationId,
        acceptedAtSec: fixedInput.clockSec,
        attemptedAtSec: fixedInput.clockSec,
        heldSinceSec: null,
        reasons: [],
      },
      publicationAttempt: publicationAttempt({
        attemptedAtSec: fixedInput.clockSec,
        outcome: partial
          ? "published-partial"
          : "published-clean",
        publicationGenerationId:
          publication.publicationGenerationId,
        quarantines: pipeline.quarantines,
        affectedAssetIds: assessment.affectedAssetIds,
      }),
      publicationClockSec: fixedInput.clockSec,
      signal: publicationSignal,
      timing: subphaseElapsedMs,
      work,
      deferPublicMaterialization: input.deferPublicMaterialization,
    });
    committed = true;
    finishPhase();
    stage = "alert-envelope";
    // Thin alert-lane projection of the publication just accepted. Non-fatal:
    // alert lanes fail closed until a matching thin envelope is available.
    await persistAlertEnvelopeBestEffort(input.db, publication, fixedInput.clockSec, publicationSignal);
    beginPhase("journal", "journal");
    const journal = await journalSafetyScorePublication({
      db: input.db, publication, fixedInput, attemptId, attemptedAtSec,
      outcome: "accepted",
      transferMaterialityGenerationId: input.transferMaterialityGeneration?.generationId ?? null,
      signal: publicationSignal,
    });
    pendingPublished.journal = journal;
    beginPhase("archive", "archive");
    const captureArchive = await archiveSafetyScoreCapture({
      db: input.db, bucket: input.captureArchiveBucket, publication,
      cacheRows: persisted.captureArchiveCacheRows, signal: publicationSignal,
      deadlineMs: publicationDeadlineMs, ctx: input.captureArchiveContext,
    });
    finishPhase();
    pendingPublished.captureArchive = captureArchive;
    // An interrupted run leaves materialization to the next heavy slot.
    if (persisted.acceptedMaterialization !== null && !publicationSignal.aborted) {
      // Fresh clock: the archive step just did I/O. Measurement only, no new tick.
      work.materializeRemainingMs = publicationDeadlineMs - Date.now();
      pendingPublished.publicMaterialization = await materializeAcceptedPublication(
        input.db, persisted.acceptedMaterialization, publicationSignal, subphaseElapsedMs, publicationDeadlineMs, work,
      );
      if (pendingPublished.publicMaterialization.status === "failed") {
        pendingPublished.warnings.push("public-materialization-failed");
      } else if (pendingPublished.publicMaterialization.status === "skipped") {
        pendingPublished.warnings.push("public-materialization-deferred");
      }
    }
    pendingPublished.abortCause = abortCause();
    if (pendingPublished.abortCause !== null) {
      pendingPublished.warnings.push("publication-committed-before-abort");
      // A materialization interrupted by the abort already reports its own failure.
      if (pendingPublished.publicMaterialization.status !== "failed") pendingPublished.postCommitFailure = {
        stage, ...safeFailure(publicationSignal.reason ?? new DOMException("Publication deadline exhausted", "TimeoutError"), stage),
      };
      logWorkerEvent({
        scope: "lib", level: "warn", event: "safety_score_v9_post_commit_interrupted",
        job: "compute-safety-score-v9", message: "Canonical publication committed before cancellation",
        metadata: { publicationGenerationId: publication.publicationGenerationId, stage, abortCause: pendingPublished.abortCause },
      });
    }
    return pendingPublished;
  } catch (error) {
    finishPhase();
    const cause = abortCause();
    // D1 can commit before a failed acknowledgment (including a non-abort
    // transport error). Confirm the exact identity and current health using a
    // fresh bounded signal; an exception alone establishes neither outcome.
    if (!committed && pendingPublished !== null) {
      try {
        const [identity, health] = await withIndependentPublicationBudget((signal) => Promise.all([
          loadSafetyScoreV9PublicationIdentityEnvelope(input.db, signal),
          loadSafetyScoreV9PublicationHealth(input.db, signal),
        ]));
        committed = identity !== null && pendingIdentity !== null &&
          safetyScorePublicationIdentitiesMatch(identity, pendingIdentity) &&
          health?.status === "current" && health.acceptedAtSec === pendingClockSec &&
          health.acceptedPublicationGenerationId === pendingPublished.publicationGenerationId;
      } catch (recoveryError) {
        logWorkerEvent({
          scope: "lib", level: "warn", event: "safety_score_v9_commit_check_failed",
          message: "Could not establish accepted publication identity after persistence failure",
          metadata: { error: toErrorMessage(recoveryError).slice(0, 200) },
        });
      }
    }
    if (committed && pendingPublished !== null) {
      pendingPublished.abortCause = cause;
      pendingPublished.warnings.push("publication-committed-before-post-commit-failure");
      pendingPublished.postCommitFailure = { stage, ...safeFailure(error, stage) };
      logWorkerEvent({
        scope: "lib", level: "warn", event: "safety_score_v9_post_commit_interrupted",
        job: "compute-safety-score-v9", message: "Canonical publication retained after post-commit failure",
        metadata: { publicationGenerationId: pendingPublished.publicationGenerationId, stage, abortCause: cause, error: toErrorMessage(error).slice(0, 200) },
      });
      return pendingPublished;
    }
    const failure = safeFailure(error, stage);
    await persistFailedPublicationAttemptBestEffort({
      db: input.db,
      attemptedAtSec,
      failure: {
        stage,
        phaseElapsedMs,
        phaseTimingBasis: "workers-io-boundary-attributed",
        abortCause: cause,
        ...failure,
      },
    });
    return {
      status: "failed",
      attemptId,
      stage,
      phaseElapsedMs,
      subphaseElapsedMs,
      work,
      phaseTimingBasis: "workers-io-boundary-attributed",
      abortCause: cause,
      journal: { status: "skipped", reason: "publication-failed", rows: 0 },
      captureArchive: { status: "skipped", reason: "publication-failed" },
      ...failure,
    };
  }
}
