import { SAFETY_SCORE_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/safety-score";
import { buildSafetyScoreV9InputIdentity, safetyScoreV9InputIdentitiesMatch } from "@shared/lib/safety-score-v9-input-identity";
import { SafetyScoreV9InputIdentitySchema } from "@shared/types/safety-score-publication";
import { toErrorMessage } from "@shared/lib/error-utils";
import { isRecord } from "@shared/lib/type-guards";
import { SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST } from "@shared/data/safety-score-v9/evaluation-build-manifest-v1";
import { computeReportCardsRegistryFingerprint } from "@shared/lib/report-cards-fixed-input-identity";
import { applySafetyScoreV9GradeHysteresis } from "@shared/lib/safety-score-v9/grade-hysteresis";
import {
  assertV9ValidatedPolicyEnvelope,
  loadV9CandidateMethodologyPolicy,
} from "@shared/lib/safety-score-v9/policy";
import { compareText } from "@shared/lib/safety-score-v9/primitives";
import { sha256HexFromUtf8Chunks } from "../hash";
import { stableJsonStringifyChunksV1 } from "@shared/lib/stable-json";
import type { V9DocumentationClassification } from "@shared/lib/safety-score-v9/documentation";
import type { V9DependencyEvaluationPlan } from "@shared/lib/safety-score-v9/dependencies";
import type { V9StructuralSignal } from "@shared/types/safety-score-v9";
import type { V9FactSetCoreV3 } from "@shared/types/safety-score-v9-facts";
import type { V9PublicationHealth, V9PublicationHoldReason } from "@shared/types/report-cards-v9";
import type { V9LaneEmitterDescriptor, V9LaneIncidentCertificate } from "@shared/types/safety-score-v9-incidents";
import type { V9ContinuationMessage } from "@shared/types/v9-continuation";
import { parseJsonObjectWithSchema } from "../json-parse";
import type { V9SecondChanceIntent } from "../v9-slot-window";
import { admitV9Capture } from "./input-admission";
import { SAFETY_SCORE_V9_PEG_PROVENANCE_SEED_CACHE_KEY } from "./peg-provenance";
import { throwIfAborted } from "../abort";
import { executeAtomicBatch } from "../db";
import { getCaches } from "../db-cache";
import { boundedWindowWait, runWithOverloadRetry } from "../d1-overload-retry";
import { runVerifiedCas } from "../fenced-atomic-publish";
import { logWorkerEvent } from "../structured-log";
import { loadSafetyScoreV9AcceptedBaselineState } from "./accepted-projection-readers";
import { buildSafetyScoreV9AcceptedProjections } from "./accepted-projections";
import { archiveSafetyScoreCapture, type SafetyScoreCaptureArchiveResult } from "./capture-archive";
import { measuredExitExpiryMessage, v9PolicyVersion, type SafetyScoreV9BridgeJoinDiagnostic } from "./candidate";
import {
  assembleV9ChunkedCandidate,
  compileV9ChunkAssets,
  planV9ChunkedEvaluation,
  evaluateV9Chunk,
  V9_EVAL_DEFAULT_MAX_CHUNK_ASSETS,
  type V9EvalCardShardPayload,
  type V9EvalChunkSummaryPayload,
  type V9EvalUpstreamStatePayload,
} from "./chunked-eval-plan";
import {
  buildNextV9ContinuationMessage,
  buildWriteV9EvalChunkStatements,
  claimActiveV9EvalRunForCronResume,
  confirmV9EvalRunOwnership,
  loadLatestActiveV9EvalRun,
  markV9EvalRunCompletedAndPrune,
  stopV9EvalRunAndPrune,
  readV9EvalChunk,
  supersedeActiveV9EvalRuns,
  sweepStaleV9EvalRuns,
  v9EvalRunMatches,
  workerVersionsMatch,
  writeV9EvalChunk,
  type V9EvalChunkWriteFence,
  type V9EvalRunRow,
} from "./chunked-eval-store";
import type { LaneIncidentCertificateView } from "./extension-incidents";
import type { V9AssetQuarantine } from "./fact-set";
import {
  NATIVE_V9_INPUT_CACHE_KEY,
  withNormalizedV9JournalProjections,
  type SafetyScoreV9CompilerInput,
} from "./native-input";
import {
  expiredMeasuredExitAssetIdsFromRoutes,
  projectExpiredMeasuredExitRoutes,
  resolveMeasuredExitExpiry,
  type SafetyScoreV9DexExpiryWitness,
  type SafetyScoreV9ExpiredMeasuredExitRoutes,
  type SafetyScoreV9VerifiedEmptyExitWitness,
  type V9PublicationAssessment,
  type V9PublicationInputHealth,
} from "./publication-assessment";
import { SafetyScoreV9AcceptedBaselineProjectionError } from "./publication-failure";
import { SAFETY_SCORE_V9_CACHE_KEYS } from "./publication-health";
import { journalSafetyScorePublication } from "./publication-journal";
import { retryPendingSafetyScoreV9PublicMaterialization } from "./publication-materialization";
import { loadSafetyScoreV9PublicationStoredRow } from "./publication-chunks";
import {
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY,
  SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY,
} from "./publication-codec";
import {
  assessV9PublicationWithFallback,
  buildReplayCaptureBestEffort,
  extractReplayCaptureInput,
  heldPublicationHealth,
  loadReviewedLaneCertificatesForClock,
  logPublicationGenerationDeltas,
  observationCoverageFloors,
  summarizeBridgeJoinDiagnostics,
  summarizeCoverageFloors,
  persistAlertEnvelopeBestEffort,
  publicationAttempt,
} from "./publication-lifecycle-helpers";
import type { SafetyScoreV9ReplayCaptureInput } from "./publication-replay-capture";
import { persistSafetyScoreV9Publication } from "./publication-store";
import type { SafetyScoreV9TransferMaterialityGeneration } from "./transfer-materiality";

const RUN_CONTEXT_HEADER_INDEX = 0;
const RUN_CONTEXT_PINNED_INPUT_INDEX = 1;
const RUN_CONTEXT_COMMIT_INDEX = 2;
const RUN_CONTEXT_DOC_GAPS_INDEX = 3;
const RUN_CONTEXT_REPLAY_INDEX = 4;

export interface V9EvalRunContextHeader {
  schemaVersion: 1;
  runId: string;
  quarantineEpoch: number;
  clockSec: number;
  policyVersion: string;
  factSetDigest: string;
  baseInputGenerationId: string;
  evaluationBuildDigest: string;
  sourceGenerations: Readonly<Record<string, string>>;
  compilerFactSchemaDigest: string;
  producerCapabilityDigest: string;
  dexExitRouteMaxAgeSec: number;
  dependencyPlan: Readonly<V9DependencyEvaluationPlan>;
  factSetHeader: Omit<V9FactSetCoreV3, "assets">;
  marketRanks: Readonly<Record<string, number>>;
  commonModeSignals: Readonly<Record<string, readonly V9StructuralSignal[]>>;
  chunkAssetIds: string[][];
  exportedUpstreamsByChunk: string[][];
  requiredPriorChunksByChunk: number[][];
  sortedGlobalAssetIds: string[];
  evaluationFailures: Array<[string, string]>;
  expiryWitnesses: Array<[string, SafetyScoreV9DexExpiryWitness[]]>;
  quarantines: readonly V9AssetQuarantine[];
  quarantineAffectedAssetIds: readonly string[];
  maxChunkAssets: number;
  deferPublicMaterialization: boolean;
  hasFixedInputCacheValue: boolean;
}

export interface V9EvalPinnedInputBlob {
  schemaVersion: 1;
  fixedInput: SafetyScoreV9CompilerInput;
}

export interface V9EvalReplayInputBlob {
  schemaVersion: 1;
  replayInput: SafetyScoreV9ReplayCaptureInput;
  fixedInputCacheValue: string;
}

export interface V9EvalCumulativeDocGapsBlob {
  schemaVersion: 1;
  completedThroughChunkIndex: number;
  entries: Array<[string, V9DocumentationClassification]>;
}

interface SerializedExpiredMeasuredExitRoutes {
  clockSec: number;
  dexGenerationId: string;
  windowsByAssetId: Array<[string, Array<[string, { observationWindowEndedAt: number; freshnessMaxSec: number }]>]>;
  byAssetId: Array<[string, string[]]>;
}

export interface V9EvalCommitContextBlob {
  schemaVersion: 1;
  previousHealth: V9PublicationHealth | null;
  expiredRoutes: SerializedExpiredMeasuredExitRoutes;
  verifiedEmptyExitByAssetId?: Readonly<Record<string, SafetyScoreV9VerifiedEmptyExitWitness>>;
  transferMaterialityGeneration: SafetyScoreV9TransferMaterialityGeneration | null;
  laneIncidentCertificates: Array<[string, { screeningSetId: string; certificate: V9LaneIncidentCertificate }]>;
  laneEmitterDescriptors: readonly V9LaneEmitterDescriptor[];
  laneCertificateWarnings: string[];
  bridgeJoinDiagnostics: readonly SafetyScoreV9BridgeJoinDiagnostic[];
  inputHealth: V9PublicationInputHealth;
  activeAssetCount: number;
  sourceGeneration: string;
  baseInputGenerationId: string;
  dexGenerationId: string;
  redemptionGenerationId: string;
  registryFingerprint: string;
  updatedAt: number;
  inputFreshness: SafetyScoreV9CompilerInput["inputFreshness"];
}

export interface V9MaterializeHeaderBlob {
  schemaVersion: 1;
  publicationGenerationId: string;
  payloadSha256: string | null;
  publishedAtSec: number;
}

function serializeExpiredRoutes(routes: SafetyScoreV9ExpiredMeasuredExitRoutes): SerializedExpiredMeasuredExitRoutes {
  return {
    clockSec: routes.clockSec,
    dexGenerationId: routes.dexGenerationId,
    windowsByAssetId: [...routes.windowsByAssetId.entries()].map(([assetId, windows]) => [
      assetId,
      [...windows.entries()],
    ]),
    byAssetId: [...routes.byAssetId.entries()],
  };
}

function deserializeExpiredRoutes(serialized: SerializedExpiredMeasuredExitRoutes): SafetyScoreV9ExpiredMeasuredExitRoutes {
  return {
    clockSec: serialized.clockSec,
    dexGenerationId: serialized.dexGenerationId,
    windowsByAssetId: new Map(
      serialized.windowsByAssetId.map(([assetId, entries]) => [assetId, new Map(entries)]),
    ),
    byAssetId: new Map(serialized.byAssetId),
  };
}

interface StagedBlobFieldContract<T extends object> {
  schemaVersion?: number;
  chunkIndex?: number;
  strings?: readonly (keyof T)[];
  numbers?: readonly (keyof T)[];
  booleans?: readonly (keyof T)[];
  arrays?: readonly (keyof T)[];
  objects?: readonly (keyof T)[];
  nullableObjects?: readonly (keyof T)[];
  optionalObjects?: readonly (keyof T)[];
}

function parseStagedEvalBlob<T extends object>(
  value: unknown,
  label: string,
  opts: StagedBlobFieldContract<T>,
): T {
  if (!isRecord(value)) {
    throw new Error(`Malformed V9 staged ${label} blob: expected object`);
  }
  const record = value;
  if (opts.schemaVersion !== undefined && record.schemaVersion !== opts.schemaVersion) {
    throw new Error(`Unsupported V9 staged ${label} schemaVersion: ${String(record.schemaVersion)}`);
  }
  if (opts.chunkIndex !== undefined && record.chunkIndex !== opts.chunkIndex) {
    throw new Error(`Mismatched V9 staged ${label} chunkIndex: expected ${opts.chunkIndex}, got ${String(record.chunkIndex)}`);
  }
  for (const key of opts.strings ?? []) {
    if (typeof record[String(key)] !== "string") {
      throw new Error(`Malformed V9 staged ${label} blob: expected string ${String(key)}`);
    }
  }
  for (const key of opts.numbers ?? []) {
    const field = record[String(key)];
    if (typeof field !== "number" || !Number.isFinite(field)) {
      throw new Error(`Malformed V9 staged ${label} blob: expected finite number ${String(key)}`);
    }
  }
  for (const key of opts.booleans ?? []) {
    if (typeof record[String(key)] !== "boolean") {
      throw new Error(`Malformed V9 staged ${label} blob: expected boolean ${String(key)}`);
    }
  }
  for (const key of opts.arrays ?? []) {
    if (!Array.isArray(record[String(key)])) {
      throw new Error(`Malformed V9 staged ${label} blob: expected array ${String(key)}`);
    }
  }
  for (const key of opts.objects ?? []) {
    if (!isRecord(record[String(key)])) {
      throw new Error(`Malformed V9 staged ${label} blob: expected object ${String(key)}`);
    }
  }
  for (const key of opts.nullableObjects ?? []) {
    const field = record[String(key)];
    if (field !== null && !isRecord(field)) {
      throw new Error(`Malformed V9 staged ${label} blob: expected nullable object ${String(key)}`);
    }
  }
  for (const key of opts.optionalObjects ?? []) {
    const field = record[String(key)];
    if (field !== undefined && !isRecord(field)) {
      throw new Error(`Malformed V9 staged ${label} blob: expected optional object ${String(key)}`);
    }
  }
  return value as T;
}

const parseRunContextHeader = (v: unknown) => parseStagedEvalBlob<V9EvalRunContextHeader>(
  v, "run_context[0]", {
    schemaVersion: 1,
    strings: [
      "runId", "policyVersion", "factSetDigest", "baseInputGenerationId",
      "evaluationBuildDigest", "compilerFactSchemaDigest", "producerCapabilityDigest",
    ],
    numbers: ["quarantineEpoch", "clockSec", "dexExitRouteMaxAgeSec", "maxChunkAssets"],
    booleans: ["deferPublicMaterialization", "hasFixedInputCacheValue"],
    objects: ["sourceGenerations", "dependencyPlan", "factSetHeader", "marketRanks", "commonModeSignals"],
    arrays: [
      "chunkAssetIds", "exportedUpstreamsByChunk", "requiredPriorChunksByChunk",
      "sortedGlobalAssetIds", "evaluationFailures", "expiryWitnesses",
      "quarantines", "quarantineAffectedAssetIds",
    ],
  },
);
const parsePinnedInputBlob = (v: unknown) => {
  const parsed = parseStagedEvalBlob<V9EvalPinnedInputBlob>(
    v, "run_context[1]", { schemaVersion: 1, objects: ["fixedInput"] },
  );
  if (!Array.isArray(parsed.fixedInput.activeAssetIds)) {
    throw new Error("Malformed V9 staged run_context[1] blob: expected array fixedInput.activeAssetIds");
  }
  return parsed;
};
const parseCommitContextBlob = (v: unknown) => {
  const parsed = parseStagedEvalBlob<V9EvalCommitContextBlob>(
    v, "run_context[2]", {
      schemaVersion: 1,
      strings: [
        "sourceGeneration", "baseInputGenerationId", "dexGenerationId",
        "redemptionGenerationId", "registryFingerprint",
      ],
      numbers: ["activeAssetCount", "updatedAt"],
      objects: ["expiredRoutes", "inputHealth", "inputFreshness"],
      nullableObjects: ["previousHealth", "transferMaterialityGeneration"],
      optionalObjects: ["verifiedEmptyExitByAssetId"],
      arrays: [
        "laneIncidentCertificates", "laneEmitterDescriptors",
        "laneCertificateWarnings", "bridgeJoinDiagnostics",
      ],
    },
  );
  parseStagedEvalBlob(parsed.expiredRoutes, "run_context[2].expiredRoutes", {
    numbers: ["clockSec"],
    strings: ["dexGenerationId"],
    arrays: ["windowsByAssetId", "byAssetId"],
  });
  return parsed;
};
const parseCumulativeDocGapsBlob = (v: unknown) => parseStagedEvalBlob<V9EvalCumulativeDocGapsBlob>(
  v, "run_context[3]", {
    schemaVersion: 1,
    numbers: ["completedThroughChunkIndex"],
    arrays: ["entries"],
  },
);
const parseReplayInputBlob = (v: unknown) => parseStagedEvalBlob<V9EvalReplayInputBlob>(
  v, "run_context[4]", {
    schemaVersion: 1,
    objects: ["replayInput"],
    strings: ["fixedInputCacheValue"],
  },
);
const parseUpstreamStatePayload = (expectedChunkIndex: number) => (v: unknown) => {
  const parsed = parseStagedEvalBlob<V9EvalUpstreamStatePayload>(
    v, `upstream_state[${expectedChunkIndex}]`, { chunkIndex: expectedChunkIndex, arrays: ["upstreams"] },
  );
  for (const [index, upstream] of parsed.upstreams.entries()) {
    const label = `upstream_state[${expectedChunkIndex}].upstreams[${index}]`;
    const row = parseStagedEvalBlob<V9EvalUpstreamStatePayload["upstreams"][number]>(upstream, label, {
      strings: ["assetId"],
      objects: ["upstreamResult", "evaluatedShim"],
      arrays: ["unavailabilityRoots"],
    });
    const shim = parseStagedEvalBlob<V9EvalUpstreamStatePayload["upstreams"][number]["evaluatedShim"]>(
      row.evaluatedShim, `${label}.evaluatedShim`, {
        strings: ["assetId"],
        objects: ["backing", "scoreInput", "trace"],
      },
    );
    const scoreInput = parseStagedEvalBlob<V9EvalUpstreamStatePayload["upstreams"][number]["evaluatedShim"]["scoreInput"]>(
      shim.scoreInput, `${label}.evaluatedShim.scoreInput`, { objects: ["pillars"] },
    );
    parseStagedEvalBlob(scoreInput.pillars, `${label}.evaluatedShim.scoreInput.pillars`, {
      objects: ["backing", "exit", "control"],
    });
    const trace = parseStagedEvalBlob<V9EvalUpstreamStatePayload["upstreams"][number]["evaluatedShim"]["trace"]>(
      shim.trace, `${label}.evaluatedShim.trace`, { nullableObjects: ["aggregation"] },
    );
    if (trace.aggregation != null) {
      parseStagedEvalBlob(trace.aggregation, `${label}.evaluatedShim.trace.aggregation`, {
        arrays: ["pricedUnknownPillars"],
      });
    }
  }
  return parsed;
};
const parseChunkSummaryPayload = (expectedChunkIndex: number) => (v: unknown) =>
  parseStagedEvalBlob<V9EvalChunkSummaryPayload>(
    v, `chunk_summary[${expectedChunkIndex}]`, {
      chunkIndex: expectedChunkIndex,
      arrays: [
        "documentationCards",
        "openEvidenceInputs",
        "openEvidenceAssets",
        "assetDigests",
        "commonModeResults",
        "internalLenderBackingScores",
        "internalVerifiedEmptyExitState",
        "internalExitRoutes",
        "weakExitState",
        "dexObservedAtSec",
        "foreignCauseGaps",
        "projectionFailures",
      ],
    },
  );
const parseCardShardPayload = (expectedChunkIndex: number) => (v: unknown) =>
  parseStagedEvalBlob<V9EvalCardShardPayload>(
    v, `card_shard[${expectedChunkIndex}]`, { chunkIndex: expectedChunkIndex, arrays: ["drafts"] },
  );

export function currentV9PolicyDigestForClock(clockSec: number): string {
  const policy = loadV9CandidateMethodologyPolicy(clockSec);
  assertV9ValidatedPolicyEnvelope(policy);
  return policy.semanticDigest;
}

function buildEpochStageArtifacts(input: {
  runId: string;
  quarantineEpoch: number;
  fixedInput: Readonly<SafetyScoreV9CompilerInput>;
  verifiedEmptyExitByAssetId?: V9EvalCommitContextBlob["verifiedEmptyExitByAssetId"];
  previousHealth: V9PublicationHealth | null;
  transferMaterialityGeneration: SafetyScoreV9TransferMaterialityGeneration | null;
  laneIncidentCertificates: ReadonlyMap<string, LaneIncidentCertificateView>;
  laneEmitterDescriptors: readonly V9LaneEmitterDescriptor[];
  laneCertificateWarnings: readonly string[];
  evaluationFailures: ReadonlyMap<string, string>;
  expiryWitnesses: ReadonlyMap<string, SafetyScoreV9DexExpiryWitness[]>;
  maxChunkAssets: number;
  deferPublicMaterialization: boolean;
  hasFixedInputCacheValue: boolean;
}): {
  header: V9EvalRunContextHeader;
  commitContext: V9EvalCommitContextBlob;
  policyDigest: string;
  planDigest: string;
  factSetDigest: string;
} {
  const clockSec = input.fixedInput.clockSec;
  const policy = loadV9CandidateMethodologyPolicy(clockSec);
  assertV9ValidatedPolicyEnvelope(policy);
  const policyVersion = v9PolicyVersion(policy);

  const { verifiedEmptyExitByAssetId } = input;
  const plan = planV9ChunkedEvaluation({
    fixedInput: input.fixedInput,
    policy,
    extensionOptions: {
      transferMaterialityGeneration: input.transferMaterialityGeneration,
      laneIncidentCertificates: input.laneIncidentCertificates,
      laneEmitterDescriptors: input.laneEmitterDescriptors,
    },
    evaluationFailures: input.evaluationFailures,
    verifiedEmptyExitByAssetId,
    maxChunkAssets: input.maxChunkAssets,
  });

  const header: V9EvalRunContextHeader = {
    schemaVersion: 1,
    runId: input.runId,
    quarantineEpoch: input.quarantineEpoch,
    clockSec,
    policyVersion,
    factSetDigest: plan.factSetDigest,
    baseInputGenerationId: plan.factSetHeader.baseInputGenerationId,
    evaluationBuildDigest: SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST,
    sourceGenerations: plan.sourceGenerations,
    compilerFactSchemaDigest: plan.compilerFactSchemaDigest,
    producerCapabilityDigest: plan.producerCapabilityDigest,
    dexExitRouteMaxAgeSec: plan.dexExitRouteMaxAgeSec,
    dependencyPlan: plan.dependencyPlan,
    factSetHeader: plan.factSetHeader,
    marketRanks: plan.marketRanks,
    commonModeSignals: plan.commonModeSignals,
    chunkAssetIds: plan.partition.chunks,
    exportedUpstreamsByChunk: plan.partition.exportedUpstreamsByChunk,
    requiredPriorChunksByChunk: plan.partition.requiredPriorChunksByChunk,
    sortedGlobalAssetIds: plan.factSetHeader.activeAssetIds,
    evaluationFailures: [...input.evaluationFailures.entries()].sort(([a], [b]) => compareText(a, b)),
    expiryWitnesses: [...input.expiryWitnesses.entries()].sort(([a], [b]) => compareText(a, b)),
    quarantines: plan.quarantines,
    quarantineAffectedAssetIds: plan.quarantineAffectedAssetIds,
    maxChunkAssets: input.maxChunkAssets,
    deferPublicMaterialization: input.deferPublicMaterialization,
    hasFixedInputCacheValue: input.hasFixedInputCacheValue,
  };

  const commitContext: V9EvalCommitContextBlob = {
    schemaVersion: 1,
    previousHealth: input.previousHealth,
    expiredRoutes: serializeExpiredRoutes(projectExpiredMeasuredExitRoutes(input.fixedInput)),
    ...(verifiedEmptyExitByAssetId === undefined ? {} : { verifiedEmptyExitByAssetId }),
    transferMaterialityGeneration: input.transferMaterialityGeneration,
    laneIncidentCertificates: [...input.laneIncidentCertificates.entries()].sort(([a], [b]) => compareText(a, b)),
    laneEmitterDescriptors: input.laneEmitterDescriptors,
    laneCertificateWarnings: [...input.laneCertificateWarnings],
    bridgeJoinDiagnostics: plan.bridgeJoinDiagnostics,
    inputHealth: input.fixedInput.v9PublicationInputHealth,
    activeAssetCount: input.fixedInput.activeAssetIds.length,
    sourceGeneration: input.fixedInput.sourceGeneration,
    baseInputGenerationId: input.fixedInput.baseInputGenerationId,
    dexGenerationId: input.fixedInput.dexGenerationId,
    redemptionGenerationId: input.fixedInput.redemptionGenerationId,
    registryFingerprint: input.fixedInput.registryFingerprint,
    updatedAt: input.fixedInput.updatedAt,
    inputFreshness: input.fixedInput.inputFreshness,
  };

  return {
    header,
    commitContext,
    policyDigest: policy.semanticDigest,
    planDigest: plan.dependencyPlan.planDigest,
    factSetDigest: plan.factSetDigest,
  };
}

async function persistEpochStagingChunks(
  db: D1Database,
  input: {
    runId: string;
    quarantineEpoch: number;
    header: V9EvalRunContextHeader;
    commitContext: V9EvalCommitContextBlob;
    nowSec: number;
    fence: V9EvalChunkWriteFence;
    signal?: AbortSignal;
    deadlineMs?: number;
  },
): Promise<{ totalChunkBytes: number }> {
  let totalChunkBytes = 0;
  const headerWrite = await writeV9EvalChunk(
    db,
    {
      runId: input.runId,
      chunkKind: "run_context",
      chunkIndex: RUN_CONTEXT_HEADER_INDEX,
      quarantineEpoch: input.quarantineEpoch,
      value: input.header,
      createdAt: input.nowSec,
      fence: input.fence,
    },
    input.signal,
    input.deadlineMs,
  );
  totalChunkBytes += headerWrite.totalBytes;

  const commitWrite = await writeV9EvalChunk(
    db,
    {
      runId: input.runId,
      chunkKind: "run_context",
      chunkIndex: RUN_CONTEXT_COMMIT_INDEX,
      quarantineEpoch: input.quarantineEpoch,
      value: input.commitContext,
      createdAt: input.nowSec,
      fence: input.fence,
    },
    input.signal,
    input.deadlineMs,
  );
  totalChunkBytes += commitWrite.totalBytes;

  return { totalChunkBytes };
}

export interface SeedChunkedV9EvaluationInput {
  db: D1Database;
  fixedInput: Readonly<SafetyScoreV9CompilerInput>;
  fixedInputCacheValue?: string;
  transferMaterialityGeneration: SafetyScoreV9TransferMaterialityGeneration | null;
  slotStartedAt: number;
  sourceInvocationId: string;
  workerVersion: string | null;
  deferPublicMaterialization: boolean;
  maxChunkAssets?: number;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface SeedChunkedV9EvaluationResult {
  runId: string;
  chunkCount: number;
  factSetDigest: string;
  planDigest: string;
  policyDigest: string;
  sweptRunIds: string[];
  supersededRunIds: string[];
  totalStagedBytes: number;
  nextMessage: V9ContinuationMessage;
}

/**
 * ADR-26 Seed stage (`:22` or fresh `:52` when `WORKER_V9_QUEUE_MODE = "on"`).
 * Sweeps stale `> 1h` runs, pins one immutable evaluation snapshot in
 * `v9_eval_runs` + bounded `<= 512 KiB` `v9_eval_chunks`, and returns the
 * first continuation hint to send after lease settlement.
 */
export async function seedChunkedV9Evaluation(
  input: SeedChunkedV9EvaluationInput,
): Promise<SeedChunkedV9EvaluationResult> {
  throwIfAborted(input.signal);
  const workerVersion = input.workerVersion?.trim() || null;
  if (!workerVersion) {
    throw new Error("V9 chunked evaluation requires non-empty workerVersion metadata");
  }
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1_000);
  const swept = await sweepStaleV9EvalRuns(input.db, nowSec, nowMs, input.signal);

  const { acceptedBaselineSha256, acceptedPublicationGenerationId, previousHealth, verifiedEmptyExitByAssetId } = await (async () => {
    const state = await loadSafetyScoreV9AcceptedBaselineState(input.db, input.signal);
    if (state.kind === "unavailable") {
      throw new SafetyScoreV9AcceptedBaselineProjectionError(state.reason);
    }
    const baseline = state.kind === "accepted" ? state.projection.baseline : null;
    return {
      acceptedBaselineSha256: baseline === null ? null : sha256HexFromUtf8Chunks(stableJsonStringifyChunksV1(baseline)),
      acceptedPublicationGenerationId: baseline?.publicationGenerationId ?? null,
      previousHealth: state.health,
      verifiedEmptyExitByAssetId: baseline?.verifiedEmptyExitByAssetId,
    };
  })();

  const {
    laneIncidentCertificates,
    laneEmitterDescriptors,
    laneCertificateWarnings,
  } = await loadReviewedLaneCertificatesForClock(input.db, input.fixedInput.clockSec, input.signal);

  const normalizedInput = withNormalizedV9JournalProjections(input.fixedInput);
  const runId = `v9-eval:${input.slotStartedAt}:${normalizedInput.baseInputGenerationId.slice(0, 16)}:${crypto.randomUUID().slice(0, 8)}`;
  const maxChunkAssets = input.maxChunkAssets ?? V9_EVAL_DEFAULT_MAX_CHUNK_ASSETS;
  const artifacts = buildEpochStageArtifacts({
    runId,
    quarantineEpoch: 0,
    fixedInput: normalizedInput,
    verifiedEmptyExitByAssetId,
    previousHealth,
    transferMaterialityGeneration: input.transferMaterialityGeneration,
    laneIncidentCertificates,
    laneEmitterDescriptors,
    laneCertificateWarnings,
    evaluationFailures: new Map(),
    expiryWitnesses: new Map(),
    maxChunkAssets,
    deferPublicMaterialization: input.deferPublicMaterialization,
    hasFixedInputCacheValue: input.fixedInputCacheValue !== undefined,
  });

  const supersededRunIds = await supersedeActiveV9EvalRuns(input.db, runId, nowSec, input.signal);

  const planMetadata = JSON.stringify({
    chunkCount: artifacts.header.chunkAssetIds.length,
    chunkSizes: artifacts.header.chunkAssetIds.map((ids) => ids.length),
    maxChunkAssets,
    activeAssets: normalizedInput.activeAssetIds.length,
  });

  await executeAtomicBatch(
    input.db,
    [
      input.db.prepare(
        `INSERT INTO v9_eval_runs (
          run_id, schema_version, schedule_key, slot_started_at, clock_sec,
          source_generation, base_input_generation_id, registry_fingerprint,
          evaluation_build_digest, worker_version,
          accepted_baseline_generation_id, accepted_baseline_sha256,
          dex_generation_id, redemption_generation_id,
          fact_set_digest, plan_digest, policy_digest,
          quarantine_epoch, chunk_count, next_chunk_index,
          materialize_step_count, next_materialize_step,
          stage, state, execution_generation, execution_owner,
          plan_metadata_json, created_at, updated_at
        ) VALUES (
          ?, 1, 'v9PublicationOffset', ?, ?,
          ?, ?, ?,
          ?, ?,
          ?, ?,
          ?, ?,
          ?, ?, ?,
          0, ?, 0,
          0, 0,
          'seeded', 'active', 1, ?,
          ?, ?, ?
        )`,
      ).bind(
        runId,
        input.slotStartedAt,
        normalizedInput.clockSec,
        normalizedInput.sourceGeneration,
        normalizedInput.baseInputGenerationId,
        normalizedInput.registryFingerprint,
        SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST,
        workerVersion,
        acceptedPublicationGenerationId,
        acceptedBaselineSha256,
        normalizedInput.dexGenerationId,
        normalizedInput.redemptionGenerationId,
        artifacts.factSetDigest,
        artifacts.planDigest,
        artifacts.policyDigest,
        artifacts.header.chunkAssetIds.length,
        input.sourceInvocationId,
        planMetadata,
        nowSec,
        nowSec,
      ),
    ],
    { signal: input.signal },
  );

  const seedFence: V9EvalChunkWriteFence = { executionGeneration: 1, expectedQuarantineEpoch: 0 };
  try {
    const pinnedWrite = await writeV9EvalChunk(
      input.db,
      {
        runId,
        chunkKind: "run_context",
        chunkIndex: RUN_CONTEXT_PINNED_INPUT_INDEX,
        quarantineEpoch: 0,
        value: {
          schemaVersion: 1,
          fixedInput: normalizedInput,
        } satisfies V9EvalPinnedInputBlob,
        createdAt: nowSec,
        fence: seedFence,
      },
      input.signal,
      input.deadlineMs,
    );
    let replayBytes = 0;
    if (input.fixedInputCacheValue !== undefined) {
      const replayWrite = await writeV9EvalChunk(
        input.db,
        {
          runId,
          chunkKind: "run_context",
          chunkIndex: RUN_CONTEXT_REPLAY_INDEX,
          quarantineEpoch: 0,
          value: {
            schemaVersion: 1,
            replayInput: extractReplayCaptureInput(normalizedInput),
            fixedInputCacheValue: input.fixedInputCacheValue,
          } satisfies V9EvalReplayInputBlob,
          createdAt: nowSec,
          fence: seedFence,
        },
        input.signal,
        input.deadlineMs,
      );
      replayBytes = replayWrite.totalBytes;
    }
    const epochWrite = await persistEpochStagingChunks(input.db, {
      runId,
      quarantineEpoch: 0,
      header: artifacts.header,
      commitContext: artifacts.commitContext,
      nowSec,
      fence: seedFence,
      signal: input.signal,
      deadlineMs: input.deadlineMs,
    });
    const entered = await runVerifiedCas(
      async () =>
        (await input.db.prepare(
          `UPDATE v9_eval_runs
              SET stage = 'evaluating',
                  next_chunk_index = 0,
                  updated_at = ?
            WHERE run_id = ?
              AND state = 'active'
              AND stage = 'seeded'
              AND execution_generation = 1
              AND worker_version = ?`,
        ).bind(nowSec, runId, workerVersion).run()).meta.changes === 1,
      () => v9EvalRunMatches(input.db, runId, {
        state: "active", stage: "evaluating", next_chunk_index: 0, quarantine_epoch: 0, execution_generation: 1,
        execution_owner: input.sourceInvocationId, worker_version: workerVersion,
        evaluation_build_digest: SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST,
        registry_fingerprint: normalizedInput.registryFingerprint, fact_set_digest: artifacts.factSetDigest,
        plan_digest: artifacts.planDigest, policy_digest: artifacts.policyDigest, updated_at: nowSec,
      }),
      input.signal,
      boundedWindowWait(input.deadlineMs),
    );
    if (!entered) {
      throw new Error(`V9 eval run ${runId} lost ownership before entering evaluating stage`);
    }

    const nextMessage = buildNextV9ContinuationMessage(
      {
        run_id: runId,
        slot_started_at: input.slotStartedAt,
        stage: "evaluating",
        next_chunk_index: 0,
        quarantine_epoch: 0,
        execution_generation: 1,
        evaluation_build_digest: SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST,
        registry_fingerprint: normalizedInput.registryFingerprint,
        policy_digest: artifacts.policyDigest,
      },
      input.sourceInvocationId,
    )!;

    return {
      runId,
      chunkCount: artifacts.header.chunkAssetIds.length,
      factSetDigest: artifacts.factSetDigest,
      planDigest: artifacts.planDigest,
      policyDigest: artifacts.policyDigest,
      sweptRunIds: swept.sweptRunIds,
      supersededRunIds,
      totalStagedBytes: pinnedWrite.totalBytes + replayBytes + epochWrite.totalChunkBytes,
      nextMessage,
    };
  } catch (error) {
    await stopV9EvalRunAndPrune(
      input.db,
      runId,
      `seed-failed:${toErrorMessage(error).slice(0, 200)}`,
      Math.floor(Date.now() / 1_000),
      undefined,
      { expectedGeneration: 1, expectedQuarantineEpoch: 0 },
    ).catch(() => undefined);
    throw error;
  }
}

async function abortRunFenced(
  db: D1Database,
  run: V9EvalRunRow,
  stage: "eval" | "commit",
  reason: string,
  options: Pick<RunChunkedV9StageOptions, "signal" | "deadlineMs">,
  terminal: "failed" | "superseded" = "failed",
): Promise<Extract<V9ChunkedStageStepResult, { status: "aborted" }>> {
  const marked = await stopV9EvalRunAndPrune(
    db,
    run.run_id,
    reason,
    Math.floor(Date.now() / 1_000),
    options.signal,
    {
      expectedOwner: run.execution_owner,
      expectedGeneration: run.execution_generation,
      expectedQuarantineEpoch: run.quarantine_epoch,
    },
    terminal,
    options.deadlineMs,
  );
  if (!marked) throw new Error(`V9 eval run ${run.run_id} lost ownership handling ${reason}`);
  return { status: "aborted", stage, reason, superseded: terminal === "superseded", nextMessage: null };
}

function failRunOnMissingBlob(
  db: D1Database,
  run: V9EvalRunRow,
  stage: "eval" | "commit",
  blobName: string,
  options: Pick<RunChunkedV9StageOptions, "signal" | "deadlineMs">,
): Promise<Extract<V9ChunkedStageStepResult, { status: "aborted" }>> {
  return abortRunFenced(db, run, stage, `missing-staging-blob:${blobName}`, options);
}

async function requireRunOwnership(
  db: D1Database,
  run: V9EvalRunRow,
  expectedStage: "committing",
  workerVersion: string,
  nowSec: number,
  action: string,
  signal?: AbortSignal,
): Promise<void> {
  const owned = await confirmV9EvalRunOwnership(
    db,
    {
      runId: run.run_id,
      expectedStage,
      expectedGeneration: run.execution_generation,
      expectedQuarantineEpoch: run.quarantine_epoch,
      workerVersion,
      nowSec,
    },
    signal,
  );
  if (!owned) throw new Error(`V9 eval run ${run.run_id} lost ownership ${action}`);
}

async function completeRunOrThrow(
  db: D1Database,
  run: V9EvalRunRow,
  publicationGenerationId: string | null,
  payloadSha256: string | null,
  nowSec: number,
  action: string,
  options: Pick<RunChunkedV9StageOptions, "signal" | "deadlineMs">,
): Promise<void> {
  const completed = await markV9EvalRunCompletedAndPrune(
    db,
    {
      runId: run.run_id, expectedOwner: run.execution_owner, expectedGeneration: run.execution_generation,
      publicationGenerationId, payloadSha256, nowSec,
    },
    options.signal,
    options.deadlineMs,
  );
  if (!completed) throw new Error(`V9 eval run ${run.run_id} lost ownership ${action}`);
}

/**
 * Commit one stage transition. Every statement repeats the final CAS predicate
 * (generation, epoch, worker version, stage and index), so a losing batch writes
 * nothing. A lost acknowledgement counts as ours only when the whole post-image,
 * including owner and artifact digests, reads back.
 */
function commitRunTransition(
  db: D1Database,
  run: V9EvalRunRow,
  statements: D1PreparedStatement[],
  next: Partial<V9EvalRunRow>,
  signal: AbortSignal | undefined,
  deadlineMs: number | undefined,
): Promise<boolean> {
  return runVerifiedCas(
    async () => (await db.batch(statements)).at(-1)?.meta.changes === 1,
    () => v9EvalRunMatches(db, run.run_id, {
      state: "active", execution_owner: run.execution_owner, execution_generation: run.execution_generation,
      quarantine_epoch: run.quarantine_epoch, next_chunk_index: run.next_chunk_index, worker_version: run.worker_version,
      evaluation_build_digest: run.evaluation_build_digest, registry_fingerprint: run.registry_fingerprint,
      fact_set_digest: run.fact_set_digest, plan_digest: run.plan_digest, policy_digest: run.policy_digest,
      ...next,
    }),
    signal,
    boundedWindowWait(deadlineMs),
  );
}

async function escalateQuarantineEpoch(input: {
  db: D1Database;
  run: V9EvalRunRow;
  header: V9EvalRunContextHeader;
  commitContext: V9EvalCommitContextBlob;
  fixedInput: Readonly<SafetyScoreV9CompilerInput>;
  newFailures: readonly [string, string][];
  updatedExpiryWitnesses: ReadonlyMap<string, SafetyScoreV9DexExpiryWitness[]>;
  sourceInvocationId: string;
  workerVersion: string;
  signal?: AbortSignal;
  deadlineMs?: number;
}): Promise<{ quarantineEpoch: number; nextMessage: V9ContinuationMessage }> {
  const existingFailures = new Map(input.header.evaluationFailures);
  const existingQuarantines = new Set(input.header.quarantines.map((q) => q.assetId));
  for (const [assetId] of input.newFailures) {
    if (existingFailures.has(assetId) || existingQuarantines.has(assetId)) {
      throw new Error(`V9 quarantine escalation cannot retry already-quarantined asset ${assetId}`);
    }
  }
  for (const [assetId, message] of input.newFailures) {
    existingFailures.set(assetId, message);
  }

  const nextEpoch = input.run.quarantine_epoch + 1;
  const nowSec = Math.floor(Date.now() / 1_000);
  const artifacts = buildEpochStageArtifacts({
    runId: input.run.run_id,
    quarantineEpoch: nextEpoch,
    fixedInput: input.fixedInput,
    verifiedEmptyExitByAssetId: input.commitContext.verifiedEmptyExitByAssetId,
    previousHealth: input.commitContext.previousHealth,
    transferMaterialityGeneration: input.commitContext.transferMaterialityGeneration,
    laneIncidentCertificates: new Map(input.commitContext.laneIncidentCertificates),
    laneEmitterDescriptors: input.commitContext.laneEmitterDescriptors,
    laneCertificateWarnings: input.commitContext.laneCertificateWarnings,
    evaluationFailures: existingFailures,
    expiryWitnesses: input.updatedExpiryWitnesses,
    maxChunkAssets: input.header.maxChunkAssets,
    deferPublicMaterialization: input.header.deferPublicMaterialization,
    hasFixedInputCacheValue: input.header.hasFixedInputCacheValue,
  });

  const epochFence: V9EvalChunkWriteFence = {
    executionGeneration: input.run.execution_generation,
    expectedQuarantineEpoch: input.run.quarantine_epoch,
    workerVersion: input.workerVersion,
    stage: input.run.stage,
    nextChunkIndex: input.run.next_chunk_index,
  };
  const contextWrite = {
    runId: input.run.run_id,
    chunkKind: "run_context" as const,
    quarantineEpoch: nextEpoch,
    createdAt: nowSec,
    fence: epochFence,
  };
  // Pruning, replacement and epoch advancement must commit together for retries.
  const statements = [
    input.db.prepare(
      `DELETE FROM v9_eval_chunks
        WHERE run_id = ?
          AND NOT (chunk_kind = 'run_context' AND chunk_index IN (?, ?))
          AND EXISTS (
            SELECT 1 FROM v9_eval_runs
             WHERE run_id = ?
               AND state = 'active'
               AND execution_generation = ?
               AND quarantine_epoch = ?
               AND worker_version = ?
               AND stage = ?
               AND next_chunk_index = ?
          )`,
    ).bind(
      input.run.run_id,
      RUN_CONTEXT_PINNED_INPUT_INDEX,
      RUN_CONTEXT_REPLAY_INDEX,
      input.run.run_id,
      input.run.execution_generation,
      input.run.quarantine_epoch,
      input.workerVersion,
      input.run.stage,
      input.run.next_chunk_index,
    ),
    ...buildWriteV9EvalChunkStatements(input.db, {
      ...contextWrite, chunkIndex: RUN_CONTEXT_HEADER_INDEX, value: artifacts.header,
    }).statements,
    ...buildWriteV9EvalChunkStatements(input.db, {
      ...contextWrite, chunkIndex: RUN_CONTEXT_COMMIT_INDEX, value: artifacts.commitContext,
    }).statements,
    input.db.prepare(
      `UPDATE v9_eval_runs
          SET quarantine_epoch = ?,
              chunk_count = ?,
              next_chunk_index = 0,
              stage = 'evaluating',
              fact_set_digest = ?,
              plan_digest = ?,
              updated_at = ?
        WHERE run_id = ?
          AND state = 'active'
          AND execution_generation = ?
          AND quarantine_epoch = ?
          AND worker_version = ?
          AND stage = ?
          AND next_chunk_index = ?`,
    ).bind(
      nextEpoch,
      artifacts.header.chunkAssetIds.length,
      artifacts.factSetDigest,
      artifacts.planDigest,
      nowSec,
      input.run.run_id,
      input.run.execution_generation,
      input.run.quarantine_epoch,
      input.workerVersion,
      input.run.stage,
      input.run.next_chunk_index,
    ),
  ];
  const escalated = await commitRunTransition(input.db, input.run, statements, {
    stage: "evaluating", next_chunk_index: 0, quarantine_epoch: nextEpoch, chunk_count: artifacts.header.chunkAssetIds.length,
    fact_set_digest: artifacts.factSetDigest, plan_digest: artifacts.planDigest, updated_at: nowSec,
  }, input.signal, input.deadlineMs);
  if (!escalated) {
    throw new Error(`V9 eval run ${input.run.run_id} lost ownership during quarantine escalation`);
  }

  const nextMessage = buildNextV9ContinuationMessage(
    {
      ...input.run,
      stage: "evaluating",
      next_chunk_index: 0,
      quarantine_epoch: nextEpoch,
      policy_digest: artifacts.policyDigest,
    },
    input.sourceInvocationId,
  )!;
  return { quarantineEpoch: nextEpoch, nextMessage };
}

function classifyRunBuildDrift(
  run: V9EvalRunRow,
  runningWorkerVersion: string | null | undefined,
): "build-drift-aborted" | "worker-version-drift-aborted" | null {
  const registryFingerprint = computeReportCardsRegistryFingerprint();
  const policyDigest = currentV9PolicyDigestForClock(run.clock_sec);
  if (
    run.evaluation_build_digest !== SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST ||
    run.registry_fingerprint !== registryFingerprint ||
    run.policy_digest !== policyDigest
  ) {
    return "build-drift-aborted";
  }
  if (!workerVersionsMatch(run.worker_version, runningWorkerVersion)) {
    return "worker-version-drift-aborted";
  }
  return null;
}

function assertRunMatchesRunningBuild(
  run: V9EvalRunRow,
  runningWorkerVersion: string | null | undefined,
): string {
  const drift = classifyRunBuildDrift(run, runningWorkerVersion);
  if (drift === "build-drift-aborted") {
    throw new Error("v9-eval-build-drift");
  }
  if (drift === "worker-version-drift-aborted") {
    throw new Error("v9-eval-worker-version-drift");
  }
  return runningWorkerVersion!.trim();
}

interface V9CommitDiagnostics {
  laneCertificateWarnings: string[];
  laneCertificateWarningCount: number;
  bridgeJoinDiagnostics: ReturnType<typeof summarizeBridgeJoinDiagnostics>;
  coverageFloorVerdicts: string;
  captureArchive: SafetyScoreCaptureArchiveResult;
}

export type V9ChunkedStageStepResult =
  | {
      status: "ok";
      stage: "eval";
      chunkIndex: number;
      nextStage: "evaluating" | "committing";
      nextMessage: V9ContinuationMessage;
    }
  | {
      status: "quarantine-escalated";
      stage: "eval" | "commit";
      quarantineEpoch: number;
      nextMessage: V9ContinuationMessage;
    }
  | {
      status: "published-pending-materialize";
      diagnostics: V9CommitDiagnostics;
      stage: "commit";
      publicationGenerationId: string;
      payloadSha256: string | null;
      publishedAtSec: number;
      outcome: "clean" | "partial";
      activeAssets: number;
      quarantineCount: number;
      affectedAssetCount: number;
      nextMessage: V9ContinuationMessage;
    }
  | {
      status: "published-materialized";
      diagnostics: V9CommitDiagnostics;
      stage: "commit";
      publicationGenerationId: string;
      payloadSha256: string | null;
      publishedAtSec: number;
      outcome: "clean" | "partial";
      activeAssets: number;
      quarantineCount: number;
      affectedAssetCount: number;
      nextMessage: null;
    }
  | {
      status: "held";
      diagnostics: V9CommitDiagnostics;
      stage: "commit";
      attemptedPublicationGenerationId: string;
      publishedAtSec: number;
      reasons: V9PublicationHoldReason[];
      nextMessage: null;
    }
  | {
      status: "aborted";
      superseded: boolean;
      stage: "eval" | "commit";
      reason: string;
      nextMessage: null;
    }
  | {
      status: "completed";
      stage: "materialize";
      publicationGenerationId: string | null;
      materializationStatus: string;
      nextMessage: null;
    };

export interface RunChunkedV9StageOptions {
  captureArchiveBucket?: R2Bucket;
  captureArchiveContext?: ExecutionContext;
  workerVersion: string | null;
  evaluatorCommitSha?: string;
  deadlineMs: number;
  signal?: AbortSignal;
  /** Test-only hook for deterministic evaluation-error quarantine tests. */
  onBeforeEvaluateAsset?: (assetId: string, chunkIndex: number, quarantineEpoch: number) => void;
}

/** Never re-enrich an active run. The only live inputs here are admission evidence. */
async function recheckV9RunCapture(
  db: D1Database,
  run: V9EvalRunRow,
  header: V9EvalRunContextHeader,
  capture: V9EvalCommitContextBlob,
  options: RunChunkedV9StageOptions,
  pinned?: SafetyScoreV9CompilerInput,
) {
  const supersede = (reason: string) =>
    abortRunFenced(db, run, pinned ? "eval" : "commit", reason, options, "superseded");
  if (
    header.runId !== run.run_id || header.quarantineEpoch !== run.quarantine_epoch ||
    header.clockSec !== run.clock_sec || header.evaluationBuildDigest !== run.evaluation_build_digest ||
    header.baseInputGenerationId !== run.base_input_generation_id || header.factSetDigest !== run.fact_set_digest ||
    capture.sourceGeneration !== run.source_generation || capture.baseInputGenerationId !== run.base_input_generation_id ||
    capture.registryFingerprint !== run.registry_fingerprint || !Number.isSafeInteger(capture.updatedAt) ||
    capture.dexGenerationId !== run.dex_generation_id || capture.redemptionGenerationId !== run.redemption_generation_id ||
    (pinned && (pinned.baseInputGenerationId !== capture.baseInputGenerationId || pinned.clockSec !== header.clockSec ||
      pinned.sourceGeneration !== capture.sourceGeneration || pinned.updatedAt !== capture.updatedAt))
  ) return supersede("base-v9-exact-identity-mismatch");

  const admission = await admitV9Capture(db, capture, "retry");
  throwIfAborted(options.signal);
  if (!admission.admitted) return supersede(admission.reason);

  // Read only the identities, never a second expanded input alongside Commit's card shards.
  const pair = await db.prepare(`SELECT json_extract(b.value, '$.safetyScoreIdentity') AS base,
      json_extract(s.value, '$.safetyScoreIdentity') AS seed
    FROM cache b JOIN cache s ON s.key = ?
    WHERE b.key = ? AND json_extract(b.value, '$.sourceGeneration') = ?
      AND json_extract(s.value, '$.sourceGeneration') = ? AND json_extract(s.value, '$.clockSec') = ?`)
    .bind(SAFETY_SCORE_V9_PEG_PROVENANCE_SEED_CACHE_KEY, NATIVE_V9_INPUT_CACHE_KEY,
      run.source_generation, run.source_generation, run.clock_sec)
    .first<{ base: string; seed: string }>();
  throwIfAborted(options.signal);
  if (Date.now() >= options.deadlineMs) throw new DOMException("V9 stage deadline expired", "TimeoutError");
  const expected = buildSafetyScoreV9InputIdentity({
    methodologyVersion: SAFETY_SCORE_METHODOLOGY_VERSION,
    baseInputGenerationId: run.base_input_generation_id,
    publicationGenerationId: run.source_generation,
  });
  if (!pair || ![pair.base, pair.seed].every((value) => {
    const identity = parseJsonObjectWithSchema(value, SafetyScoreV9InputIdentitySchema);
    return identity && safetyScoreV9InputIdentitiesMatch(identity, expected);
  })) return supersede("base-v9-exact-identity-mismatch");
  return null;
}

/** Execute one claimed `eval` chunk stage. */
export async function runChunkedV9EvalStep(
  db: D1Database,
  run: V9EvalRunRow,
  sourceInvocationId: string,
  options: RunChunkedV9StageOptions,
): Promise<V9ChunkedStageStepResult> {
  throwIfAborted(options.signal);
  const runningWorkerVersion = assertRunMatchesRunningBuild(run, options.workerVersion);
  const chunkIndex = run.next_chunk_index;
  if (run.stage !== "evaluating" || chunkIndex < 0 || chunkIndex >= run.chunk_count) {
    throw new Error(`V9 eval run ${run.run_id} is not ready for eval chunk ${chunkIndex}`);
  }

  const header = await readV9EvalChunk<V9EvalRunContextHeader>(
    db,
    {
      runId: run.run_id,
      chunkKind: "run_context",
      chunkIndex: RUN_CONTEXT_HEADER_INDEX,
      quarantineEpoch: run.quarantine_epoch,
    },
    options.signal,
    parseRunContextHeader,
  );
  if (!header) return failRunOnMissingBlob(db, run, "eval", "run_context[0]", options);

  const pinned = await readV9EvalChunk<V9EvalPinnedInputBlob>(
    db,
    { runId: run.run_id, chunkKind: "run_context", chunkIndex: RUN_CONTEXT_PINNED_INPUT_INDEX, quarantineEpoch: 0 },
    options.signal,
    parsePinnedInputBlob,
  );
  if (!pinned) return failRunOnMissingBlob(db, run, "eval", "run_context[1]", options);
  const commitContext = await readV9EvalChunk<V9EvalCommitContextBlob>(
    db,
    { runId: run.run_id, chunkKind: "run_context", chunkIndex: RUN_CONTEXT_COMMIT_INDEX, quarantineEpoch: run.quarantine_epoch },
    options.signal,
    parseCommitContextBlob,
  );
  if (!commitContext) return failRunOnMissingBlob(db, run, "eval", "run_context[2]", options);

  const denied = await recheckV9RunCapture(db, run, header, commitContext, options, pinned.fixedInput);
  if (denied) return denied;

  const priorUpstreams = [];
  for (const priorChunkIndex of header.requiredPriorChunksByChunk[chunkIndex] ?? []) {
    const upstreamPayload = await readV9EvalChunk<V9EvalUpstreamStatePayload>(
      db,
      {
        runId: run.run_id,
        chunkKind: "upstream_state",
        chunkIndex: priorChunkIndex,
        quarantineEpoch: run.quarantine_epoch,
      },
      options.signal,
      parseUpstreamStatePayload(priorChunkIndex),
    );
    if (!upstreamPayload) {
      return failRunOnMissingBlob(db, run, "eval", `upstream_state[${priorChunkIndex}]`, options);
    }
    priorUpstreams.push(...upstreamPayload.upstreams);
  }

  // O(1) read of cumulative doc-gap entries instead of re-inflating every prior chunk_summary.
  let priorDocumentationGapEntries: Array<[string, V9DocumentationClassification]> = [];
  if (chunkIndex > 0) {
    const cumulativeDocGaps = await readV9EvalChunk<V9EvalCumulativeDocGapsBlob>(
      db,
      {
        runId: run.run_id,
        chunkKind: "run_context",
        chunkIndex: RUN_CONTEXT_DOC_GAPS_INDEX,
        quarantineEpoch: run.quarantine_epoch,
      },
      options.signal,
      parseCumulativeDocGapsBlob,
    );
    if (!cumulativeDocGaps || cumulativeDocGaps.completedThroughChunkIndex !== chunkIndex - 1) {
      return failRunOnMissingBlob(db, run, "eval", "run_context[3]", options);
    }
    priorDocumentationGapEntries = cumulativeDocGaps.entries;
  }

  const policy = loadV9CandidateMethodologyPolicy(header.clockSec);
  assertV9ValidatedPolicyEnvelope(policy);
  const sortedGlobalAssetIndexById = new Map(header.sortedGlobalAssetIds.map((id, index) => [id, index]));

  const fixedInput = withNormalizedV9JournalProjections(pinned.fixedInput);
  const outcome = evaluateV9Chunk({
    chunkIndex,
    assets: compileV9ChunkAssets({
      fixedInput,
      factSetHeader: header.factSetHeader,
      assetIds: header.chunkAssetIds[chunkIndex]!,
      evaluationFailures: new Map(header.evaluationFailures),
      verifiedEmptyExitByAssetId: commitContext.verifiedEmptyExitByAssetId,
      extensionOptions: {
        transferMaterialityGeneration: commitContext.transferMaterialityGeneration,
        laneIncidentCertificates: new Map(commitContext.laneIncidentCertificates),
        laneEmitterDescriptors: commitContext.laneEmitterDescriptors,
      },
      marketRanks: header.marketRanks,
      commonModeSignals: header.commonModeSignals,
    }),
    dependencyPlan: header.dependencyPlan,
    envelope: policy,
    identity: {
      factSetDigest: header.factSetDigest,
      baseInputGenerationId: header.baseInputGenerationId,
      evaluationBuildDigest: header.evaluationBuildDigest,
      asOfSec: header.clockSec,
      sourceGenerations: header.sourceGenerations,
    },
    clockSec: header.clockSec,
    dexExitRouteMaxAgeSec: header.dexExitRouteMaxAgeSec,
    priorUpstreams,
    priorDocumentationGapEntries,
    exportedUpstreamIds: new Set(header.exportedUpstreamsByChunk[chunkIndex] ?? []),
    sortedGlobalAssetIndexById,
    onBeforeEvaluateAsset: options.onBeforeEvaluateAsset
      ? (assetId, idx) => options.onBeforeEvaluateAsset!(assetId, idx, run.quarantine_epoch)
      : undefined,
  });

  if (outcome.status === "quarantine-required") {
    const escalated = await escalateQuarantineEpoch({
      db,
      run,
      header,
      commitContext,
      fixedInput,
      newFailures: outcome.failures,
      updatedExpiryWitnesses: new Map(header.expiryWitnesses),
      sourceInvocationId,
      workerVersion: runningWorkerVersion,
      signal: options.signal,
      deadlineMs: options.deadlineMs,
    });
    return {
      status: "quarantine-escalated",
      stage: "eval",
      quarantineEpoch: escalated.quarantineEpoch,
      nextMessage: escalated.nextMessage,
    };
  }

  const nowSec = Math.floor(Date.now() / 1_000);
  const nextChunkIndex = chunkIndex + 1;
  const nextStage: "evaluating" | "committing" = nextChunkIndex < run.chunk_count ? "evaluating" : "committing";
  const writeFence: V9EvalChunkWriteFence = {
    executionGeneration: run.execution_generation,
    expectedQuarantineEpoch: run.quarantine_epoch,
    workerVersion: runningWorkerVersion,
    stage: "evaluating",
    nextChunkIndex: chunkIndex,
  };

  const statements: D1PreparedStatement[] = [
    ...buildWriteV9EvalChunkStatements(db, {
      runId: run.run_id,
      chunkKind: "card_shard",
      chunkIndex,
      quarantineEpoch: run.quarantine_epoch,
      value: outcome.cardShard,
      createdAt: nowSec,
      fence: writeFence,
    }).statements,
    ...buildWriteV9EvalChunkStatements(db, {
      runId: run.run_id,
      chunkKind: "chunk_summary",
      chunkIndex,
      quarantineEpoch: run.quarantine_epoch,
      value: outcome.chunkSummary,
      createdAt: nowSec,
      fence: writeFence,
    }).statements,
    ...(nextStage === "evaluating"
      ? buildWriteV9EvalChunkStatements(db, {
          runId: run.run_id,
          chunkKind: "run_context",
          chunkIndex: RUN_CONTEXT_DOC_GAPS_INDEX,
          quarantineEpoch: run.quarantine_epoch,
          value: {
            schemaVersion: 1,
            completedThroughChunkIndex: chunkIndex,
            entries: outcome.cumulativeDocumentationGapEntries,
          } satisfies V9EvalCumulativeDocGapsBlob,
          createdAt: nowSec,
          fence: writeFence,
        }).statements
      : []),
    ...(outcome.upstreamState.upstreams.length > 0
      ? buildWriteV9EvalChunkStatements(db, {
          runId: run.run_id,
          chunkKind: "upstream_state",
          chunkIndex,
          quarantineEpoch: run.quarantine_epoch,
          value: outcome.upstreamState,
          createdAt: nowSec,
          fence: writeFence,
        }).statements
      : []),
    db.prepare(
      `UPDATE v9_eval_runs
          SET next_chunk_index = ?,
              stage = ?,
              updated_at = ?
        WHERE run_id = ?
          AND state = 'active'
          AND stage = 'evaluating'
          AND next_chunk_index = ?
          AND quarantine_epoch = ?
          AND execution_generation = ?
          AND worker_version = ?`,
    ).bind(
      nextChunkIndex,
      nextStage,
      nowSec,
      run.run_id,
      chunkIndex,
      run.quarantine_epoch,
      run.execution_generation,
      runningWorkerVersion,
    ),
  ];

  const advanced = await commitRunTransition(db, run, statements, {
    stage: nextStage, next_chunk_index: nextChunkIndex, updated_at: nowSec,
  }, options.signal, options.deadlineMs);
  if (!advanced) {
    throw new Error(`V9 eval run ${run.run_id} lost ownership advancing past chunk ${chunkIndex}`);
  }

  const nextMessage = buildNextV9ContinuationMessage(
    {
      ...run,
      stage: nextStage,
      next_chunk_index: nextChunkIndex,
    },
    sourceInvocationId,
  )!;

  return {
    status: "ok",
    stage: "eval",
    chunkIndex,
    nextStage,
    nextMessage,
  };
}

async function readCommittedPublicationPayloadSha256(
  db: D1Database,
  publicationGenerationId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  throwIfAborted(signal);
  const row = await runWithOverloadRetry(
    () => db.prepare(
      `SELECT json_extract(value, '$.payloadSha256') AS payload_sha256
         FROM cache
        WHERE key = ?
          AND json_extract(value, '$.identity.publicationGenerationId') = ?`,
    ).bind(SAFETY_SCORE_V9_CACHE_KEYS.publication, publicationGenerationId).first<{ payload_sha256: string | null }>(),
    3,
    signal,
  );
  return typeof row?.payload_sha256 === "string" && row.payload_sha256.length > 0 ? row.payload_sha256 : null;
}

async function prepareV9Commit(
  db: D1Database,
  run: V9EvalRunRow,
  header: V9EvalRunContextHeader,
  commitContext: V9EvalCommitContextBlob,
  options: RunChunkedV9StageOptions,
) {
  const { signal } = options;
  // Verify the live baseline before using any of its scoring inputs.
  const liveAcceptedState = await loadSafetyScoreV9AcceptedBaselineState(db, signal);
  if (liveAcceptedState.kind === "unavailable") {
    throw new SafetyScoreV9AcceptedBaselineProjectionError(liveAcceptedState.reason);
  }
  const liveBaseline = liveAcceptedState.kind === "accepted" ? liveAcceptedState.projection.baseline : null;
  const liveGenerationId = liveBaseline?.publicationGenerationId ?? null;
  const liveBaselineSha256 =
    liveBaseline === null ? null : sha256HexFromUtf8Chunks(stableJsonStringifyChunksV1(liveBaseline));
  const baselineMatchesPinned =
    liveGenerationId === run.accepted_baseline_generation_id &&
    liveBaselineSha256 === run.accepted_baseline_sha256;
  if (!baselineMatchesPinned && liveBaseline?.publishedAtSec !== header.clockSec) {
    return { result: await abortRunFenced(db, run, "commit", "accepted-baseline-drift", options) };
  }

  // A changed baseline at this exact clock may be our own durable commit.
  // Only the exact generation match below can recover it without re-admission.
  if (baselineMatchesPinned) {
    const denied = await recheckV9RunCapture(db, run, header, commitContext, options);
    if (denied) return { result: denied };
  }

  const chunkSummaries: V9EvalChunkSummaryPayload[] = [];
  for (let chunkIndex = 0; chunkIndex < run.chunk_count; chunkIndex++) {
    const summary = await readV9EvalChunk<V9EvalChunkSummaryPayload>(
      db,
      {
        runId: run.run_id,
        chunkKind: "chunk_summary",
        chunkIndex,
        quarantineEpoch: run.quarantine_epoch,
      },
      signal,
      parseChunkSummaryPayload(chunkIndex),
    );
    if (!summary) return { result: await failRunOnMissingBlob(db, run, "commit", `chunk_summary[${chunkIndex}]`, options) };
    chunkSummaries.push(summary);
  }

  const projectionFailures = chunkSummaries.flatMap((summary) => summary.projectionFailures);
  if (projectionFailures.length > 0) {
    if (!baselineMatchesPinned) return { result: await abortRunFenced(db, run, "commit", "accepted-baseline-drift", options) };
    return { newFailures: projectionFailures, expiryWitnesses: new Map(header.expiryWitnesses) };
  }

  let cardShardIndex = 0;
  async function* readCardShards() {
    for (; cardShardIndex < run.chunk_count; cardShardIndex++) {
      yield await readV9EvalChunk<V9EvalCardShardPayload>(db, {
        runId: run.run_id,
        chunkKind: "card_shard",
        chunkIndex: cardShardIndex,
        quarantineEpoch: run.quarantine_epoch,
      }, signal, parseCardShardPayload(cardShardIndex));
    }
  }

  const policy = loadV9CandidateMethodologyPolicy(header.clockSec);
  assertV9ValidatedPolicyEnvelope(policy);

  const assembled = await assembleV9ChunkedCandidate({
    envelope: policy,
    policyVersion: header.policyVersion,
    publishedAtSec: header.clockSec,
    factSetDigest: header.factSetDigest,
    baseInputGenerationId: header.baseInputGenerationId,
    evaluationBuildDigest: header.evaluationBuildDigest,
    asOfSec: header.clockSec,
    sourceGenerations: header.sourceGenerations,
    dependencyPlan: header.dependencyPlan,
    compilerFactSchemaDigest: header.compilerFactSchemaDigest,
    producerCapabilityDigest: header.producerCapabilityDigest,
    dexExitRouteMaxAgeSec: header.dexExitRouteMaxAgeSec,
    chunkSummaries,
    cardShards: readCardShards(),
    verifiedEmptyExitByAssetId: commitContext.verifiedEmptyExitByAssetId,
  });

  if (!assembled) return { result: await failRunOnMissingBlob(db, run, "commit", `card_shard[${cardShardIndex}]`, options) };

  const alreadyCommitted = liveGenerationId === assembled.publicationGenerationId &&
    liveBaseline?.publishedAtSec === header.clockSec;
  if (!baselineMatchesPinned && !alreadyCommitted) {
    return { result: await abortRunFenced(db, run, "commit", "accepted-baseline-drift", options) };
  }

  const expiredRoutes = deserializeExpiredRoutes(commitContext.expiredRoutes);
  let publication = assembled.candidate;
  if (alreadyCommitted) {
    // Recover the grade holds from the committed grades and the run's original baseline ID.
    const acceptedGrades = new Map(liveBaseline.cards.map(({ id, grade }) => [id, grade]));
    const heldFromGenerationId = run.accepted_baseline_generation_id;
    if (heldFromGenerationId !== null) {
      publication = { ...publication, cards: publication.cards.map((card) => {
        const grade = acceptedGrades.get(card.id);
        const rawGrade = card.grade;
        return grade == null || grade === rawGrade || rawGrade === null || rawGrade === "NR"
          ? card : { ...card, grade, gradeHold: { rawGrade, heldFromGenerationId } };
      }) };
    }
  } else {
    publication = applySafetyScoreV9GradeHysteresis(publication, liveBaseline);
  }
  if (options.evaluatorCommitSha !== undefined) {
    publication = { ...publication, evaluatorCommitSha: options.evaluatorCommitSha };
  }
  const expiry = alreadyCommitted ? null : resolveMeasuredExitExpiry(
    expiredRoutes, publication, liveBaseline, assembled.internalExitRoutesByAssetId,
  );
  const expiryWitnesses = new Map(header.expiryWitnesses);
  for (const [assetId, witnesses] of Object.entries(expiry?.witnessesByAssetId ?? {})) {
    if (!expiryWitnesses.has(assetId)) expiryWitnesses.set(assetId, witnesses);
  }
  const existingFailures = new Map(header.evaluationFailures);
  const pendingExpiry = expiry?.assetIds.filter(
    (assetId) => !existingFailures.has(assetId) && !header.quarantines.some((q) => q.assetId === assetId),
  );
  if (expiry && pendingExpiry && pendingExpiry.length > 0) {
    const newFailures: Array<[string, string]> = pendingExpiry.map((assetId) => [
      assetId,
      measuredExitExpiryMessage(expiry.witnessesByAssetId[assetId]!, header.clockSec).slice(0, 500),
    ]);
    return { newFailures, expiryWitnesses };
  }

  const { verifiedEmptyExitBaselineOptions, lenderCollateralBackingScoresByAssetId } = assembled;
  return {
    publication, liveBaseline, liveHealth: liveAcceptedState.health, alreadyCommitted, expiredRoutes, expiryWitnesses,
    verifiedEmptyExitBaselineOptions, lenderCollateralBackingScoresByAssetId,
  };
}

/** Execute one claimed `commit` stage (canonical assembly, 10.35 check, baseline fence, assess, persist). */
async function commitV9Evaluation(
  db: D1Database,
  run: V9EvalRunRow,
  sourceInvocationId: string,
  options: RunChunkedV9StageOptions,
  archive: { input?: Parameters<typeof archiveSafetyScoreCapture>[0] },
): Promise<V9ChunkedStageStepResult> {
  throwIfAborted(options.signal);
  const runningWorkerVersion = assertRunMatchesRunningBuild(run, options.workerVersion);
  if (run.stage !== "committing") {
    throw new Error(`V9 eval run ${run.run_id} is in stage ${run.stage}, not committing`);
  }

  const header = await readV9EvalChunk<V9EvalRunContextHeader>(
    db,
    {
      runId: run.run_id,
      chunkKind: "run_context",
      chunkIndex: RUN_CONTEXT_HEADER_INDEX,
      quarantineEpoch: run.quarantine_epoch,
    },
    options.signal,
    parseRunContextHeader,
  );
  if (!header) return failRunOnMissingBlob(db, run, "commit", "run_context[0]", options);

  const commitContext = await readV9EvalChunk<V9EvalCommitContextBlob>(
    db,
    {
      runId: run.run_id,
      chunkKind: "run_context",
      chunkIndex: RUN_CONTEXT_COMMIT_INDEX,
      quarantineEpoch: run.quarantine_epoch,
    },
    options.signal,
    parseCommitContextBlob,
  );
  if (!commitContext) return failRunOnMissingBlob(db, run, "commit", "run_context[2]", options);

  const prepared = await prepareV9Commit(db, run, header, commitContext, options);
  if (prepared.result) return prepared.result;
  if (prepared.newFailures) {
    const pinned = await readV9EvalChunk<V9EvalPinnedInputBlob>(
      db,
      { runId: run.run_id, chunkKind: "run_context", chunkIndex: RUN_CONTEXT_PINNED_INPUT_INDEX, quarantineEpoch: 0 },
      options.signal,
      parsePinnedInputBlob,
    );
    if (!pinned) return failRunOnMissingBlob(db, run, "commit", "run_context[1]", options);
    const escalated = await escalateQuarantineEpoch({
      db,
      run,
      header,
      commitContext,
      fixedInput: withNormalizedV9JournalProjections(pinned.fixedInput),
      newFailures: prepared.newFailures,
      updatedExpiryWitnesses: prepared.expiryWitnesses,
      sourceInvocationId,
      workerVersion: runningWorkerVersion,
      signal: options.signal,
      deadlineMs: options.deadlineMs,
    });
    return {
      status: "quarantine-escalated",
      stage: "commit",
      quarantineEpoch: escalated.quarantineEpoch,
      nextMessage: escalated.nextMessage,
    };
  }
  const {
    publication, liveBaseline, liveHealth, alreadyCommitted, expiredRoutes, expiryWitnesses,
    verifiedEmptyExitBaselineOptions, lenderCollateralBackingScoresByAssetId,
  } = prepared;

  const coverageFloors = observationCoverageFloors(
    publication.cards.length,
    commitContext.activeAssetCount,
    publication.completeness.ratedCount,
  );
  if (!alreadyCommitted) logPublicationGenerationDeltas(publication, liveBaseline);
  const diagnostics: V9CommitDiagnostics = {
    laneCertificateWarnings: commitContext.laneCertificateWarnings.slice(0, 20),
    laneCertificateWarningCount: commitContext.laneCertificateWarnings.length,
    bridgeJoinDiagnostics: summarizeBridgeJoinDiagnostics(commitContext.bridgeJoinDiagnostics),
    coverageFloorVerdicts: summarizeCoverageFloors(coverageFloors),
    captureArchive: { status: "skipped", reason: options.captureArchiveBucket
      ? "accepted-replay-unavailable" : "archive-binding-unavailable" },
  };
  const measuredExitExpiryAssetIds = [...expiryWitnesses.keys()].sort(compareText);
  const measuredExitExpiryWitnessesByAssetId = Object.fromEntries(
    [...expiryWitnesses].sort(([left], [right]) => compareText(left, right)),
  );

  const assessment: V9PublicationAssessment = alreadyCommitted
    ? { decision: "publish", reasons: [], affectedAssetIds: [...header.quarantineAffectedAssetIds] }
    : assessV9PublicationWithFallback(
      {
        inputHealth: commitContext.inputHealth,
        expiredMeasuredExitAssetIds: [
          ...new Set([
            ...measuredExitExpiryAssetIds,
            ...expiredMeasuredExitAssetIdsFromRoutes(expiredRoutes, publication, liveBaseline),
          ]),
        ],
        candidate: publication,
        acceptedPublication: liveBaseline,
        coverageFloors,
        quarantinedAssetIds: header.quarantines.map((quarantine) => quarantine.assetId),
        quarantineAffectedAssetIds: header.quarantineAffectedAssetIds,
      },
      header.quarantineAffectedAssetIds,
    );

  const nowSec = Math.floor(Date.now() / 1_000);
  // Deterministic per-run attemptId prevents double-journaling after a crash-after-persist retry.
  const attemptedAtSec = Math.max(header.clockSec, run.created_at);
  const attemptId = `safety-score-v9-publication:${run.run_id}`;
  const journalFixedInputSummary = {
    sourceGeneration: commitContext.sourceGeneration,
    baseInputGenerationId: commitContext.baseInputGenerationId,
    dexGenerationId: commitContext.dexGenerationId,
    redemptionGenerationId: commitContext.redemptionGenerationId,
    registryFingerprint: commitContext.registryFingerprint,
    inputFreshness: commitContext.inputFreshness,
  };

  if (assessment.decision === "hold") {
    diagnostics.captureArchive = { status: "skipped", reason: "publication-held" };
    await requireRunOwnership(db, run, "committing", runningWorkerVersion, nowSec, "before persisting held commit", options.signal);
    const alreadyHeld =
      liveHealth?.status === "held" &&
      liveHealth.attemptedAtSec === header.clockSec;
    if (!alreadyHeld) {
      await persistSafetyScoreV9Publication(db, {
        queueFence: { run, deadlineMs: options.deadlineMs },
        publicationHealth: heldPublicationHealth({
          attemptedAtSec: header.clockSec,
          reasons: assessment.reasons,
          acceptedPublication: liveBaseline,
          previousHealth: liveHealth ?? commitContext.previousHealth,
        }),
        publicationAttempt: publicationAttempt({
          attemptedAtSec: header.clockSec,
          outcome: "held",
          publicationGenerationId: null,
          quarantines: header.quarantines,
          affectedAssetIds: assessment.affectedAssetIds,
        }),
        publicationClockSec: header.clockSec,
        signal: options.signal,
      });
    }
    await journalSafetyScorePublication({
      db,
      publication,
      fixedInput: journalFixedInputSummary,
      attemptId,
      attemptedAtSec,
      outcome: "held",
      holdReasons: assessment.reasons,
      transferMaterialityGenerationId: commitContext.transferMaterialityGeneration?.generationId ?? null,
      signal: options.signal,
    }).catch(() => undefined);

    await completeRunOrThrow(db, run, null, null, nowSec, "completing held commit", options);
    return {
      status: "held",
      diagnostics,
      stage: "commit",
      attemptedPublicationGenerationId: publication.publicationGenerationId,
      publishedAtSec: header.clockSec,
      reasons: assessment.reasons,
      nextMessage: null,
    };
  }

  if (commitContext.baseInputGenerationId !== publication.baseInputGenerationId) {
    throw new Error("Accepted Safety Score v9 input does not match the publication base generation");
  }

  await requireRunOwnership(db, run, "committing", runningWorkerVersion, nowSec, "before persisting publication", options.signal);

  const partial = assessment.affectedAssetIds.length > 0;
  let persistedPayloadSha256: string | null = null;
  let shouldDeferMaterialization = header.deferPublicMaterialization;

  if (!alreadyCommitted) {
    let replayCaptureValue: string | undefined;
    let fixedInputCacheValue: string | undefined;
    if (header.hasFixedInputCacheValue) {
      const replayBlob = await readV9EvalChunk<V9EvalReplayInputBlob>(
        db,
        {
          runId: run.run_id,
          chunkKind: "run_context",
          chunkIndex: RUN_CONTEXT_REPLAY_INDEX,
          quarantineEpoch: 0,
        },
        options.signal,
        parseReplayInputBlob,
      );
      if (replayBlob) {
        fixedInputCacheValue = replayBlob.fixedInputCacheValue;
        replayCaptureValue = await buildReplayCaptureBestEffort({
          publication,
          replayInput: replayBlob.replayInput,
          transferMaterialityGeneration: commitContext.transferMaterialityGeneration,
          sourceAdmissionBaseline: liveBaseline,
          laneScreening: {
            certificates: new Map(commitContext.laneIncidentCertificates),
            descriptors: commitContext.laneEmitterDescriptors,
          },
          failureMessage: "Accepted replay delta could not be serialized during chunked commit; canonical publication continues",
        });
      } else {
        logWorkerEvent({
          scope: "lib",
          level: "warn",
          event: "safety_score_v9_replay_capture_retention_failed",
          job: "compute-safety-score-v9",
          message: "Accepted replay input is missing during chunked commit",
          metadata: { reason: "missing-staging-blob:run_context[4]" },
        });
      }
    }

    const persisted = await persistSafetyScoreV9Publication(db, {
      queueFence: { run, deadlineMs: options.deadlineMs },
      publication,
      buildAcceptedProjections: (accepted) =>
        buildSafetyScoreV9AcceptedProjections(
          accepted,
          measuredExitExpiryWitnessesByAssetId,
          verifiedEmptyExitBaselineOptions,
          lenderCollateralBackingScoresByAssetId,
        ),
      publicationReplayCaptureValue: replayCaptureValue,
      publicationReplayBaseValue: replayCaptureValue === undefined ? undefined : fixedInputCacheValue,
      publicationHealth: {
        schemaVersion: 2,
        status: "current",
        acceptedPublicationGenerationId: publication.publicationGenerationId,
        acceptedAtSec: header.clockSec,
        attemptedAtSec: header.clockSec,
        heldSinceSec: null,
        reasons: [],
      },
      publicationAttempt: publicationAttempt({
        attemptedAtSec: header.clockSec,
        outcome: partial ? "published-partial" : "published-clean",
        publicationGenerationId: publication.publicationGenerationId,
        quarantines: header.quarantines,
        affectedAssetIds: assessment.affectedAssetIds,
      }),
      publicationClockSec: header.clockSec,
      signal: options.signal,
      deferPublicMaterialization: header.deferPublicMaterialization,
    });

    if (options.captureArchiveBucket && persisted.captureArchiveCacheRows) {
      archive.input = {
        db,
        bucket: options.captureArchiveBucket,
        publication: {
          publicationGenerationId: publication.publicationGenerationId, publishedAtSec: publication.publishedAtSec,
          policyVersion: publication.policyVersion, policy: publication.policy, evaluationBuildDigest: publication.evaluationBuildDigest,
        },
        cacheRows: persisted.captureArchiveCacheRows,
        signal: options.signal,
        deadlineMs: options.deadlineMs,
        ctx: options.captureArchiveContext,
      };
    }
    persistedPayloadSha256 = persisted.publicationPayloadSha256;
    shouldDeferMaterialization = persisted.acceptedMaterialization !== null;
  } else {
    persistedPayloadSha256 = run.payload_sha256 ??
      await readCommittedPublicationPayloadSha256(db, publication.publicationGenerationId, options.signal);
    if (options.captureArchiveBucket) {
      // Recover archive input from committed D1 cache rows when retrying after commit.
      try {
        const [pubRow, replayRows] = await Promise.all([
          loadSafetyScoreV9PublicationStoredRow(db, options.signal),
          getCaches(db, [
            SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY,
            SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY,
          ], options.signal),
        ]);
        const baseRow = replayRows.get(SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY);
        const deltaRow = replayRows.get(SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY);
        if (
          pubRow && baseRow && deltaRow &&
          pubRow.updatedAt === header.clockSec &&
          baseRow.updatedAt === header.clockSec &&
          deltaRow.updatedAt === header.clockSec
        ) {
          archive.input = {
            db,
            bucket: options.captureArchiveBucket,
            publication: {
              publicationGenerationId: publication.publicationGenerationId,
              publishedAtSec: publication.publishedAtSec,
              policyVersion: publication.policyVersion,
              policy: publication.policy,
              evaluationBuildDigest: publication.evaluationBuildDigest,
            },
            cacheRows: {
              base: { key: SAFETY_SCORE_V9_PUBLICATION_REPLAY_BASE_CACHE_KEY, value: baseRow.value, updatedAt: baseRow.updatedAt },
              delta: { key: SAFETY_SCORE_V9_PUBLICATION_REPLAY_CACHE_KEY, value: deltaRow.value, updatedAt: deltaRow.updatedAt },
              cards: { key: SAFETY_SCORE_V9_CACHE_KEYS.publication, value: pubRow.value, updatedAt: pubRow.updatedAt },
            },
            signal: options.signal,
            deadlineMs: options.deadlineMs,
            ctx: options.captureArchiveContext,
          };
        }
      } catch {
        diagnostics.captureArchive = { status: "failed", reason: "capture-recovery-read-failed" };
      }
    }
  }

  // Restore the alert envelope and idempotent journal on crash-after-persist recovery too.
  await persistAlertEnvelopeBestEffort(db, publication, header.clockSec, options.signal);

  await journalSafetyScorePublication({
    db,
    publication,
    fixedInput: journalFixedInputSummary,
    attemptId,
    attemptedAtSec,
    outcome: "accepted",
    transferMaterialityGenerationId: commitContext.transferMaterialityGeneration?.generationId ?? null,
    signal: options.signal,
  }).catch(() => undefined);

  const payloadSha256 = persistedPayloadSha256;

  if (shouldDeferMaterialization) {
    const materializeHeader: V9MaterializeHeaderBlob = {
      schemaVersion: 1,
      publicationGenerationId: publication.publicationGenerationId,
      payloadSha256,
      publishedAtSec: header.clockSec,
    };
    const updateNowSec = Math.floor(Date.now() / 1_000);
    const writeFence: V9EvalChunkWriteFence = {
      executionGeneration: run.execution_generation,
      expectedQuarantineEpoch: run.quarantine_epoch,
      workerVersion: runningWorkerVersion,
      stage: "committing",
      nextChunkIndex: run.next_chunk_index,
    };
    const statements: D1PreparedStatement[] = [
      // Prune evaluation staging blobs only while this owner still holds the committing run.
      db.prepare(
        `DELETE FROM v9_eval_chunks
          WHERE run_id = ?
            AND EXISTS (
              SELECT 1 FROM v9_eval_runs
               WHERE run_id = ?
                 AND state = 'active'
                 AND stage = 'committing'
                 AND execution_generation = ?
                 AND quarantine_epoch = ?
                 AND worker_version = ?
                 AND next_chunk_index = ?
            )`,
      ).bind(
        run.run_id,
        run.run_id,
        run.execution_generation,
        run.quarantine_epoch,
        runningWorkerVersion,
        run.next_chunk_index,
      ),
      ...buildWriteV9EvalChunkStatements(db, {
        runId: run.run_id,
        chunkKind: "materialize_header",
        chunkIndex: 0,
        quarantineEpoch: run.quarantine_epoch,
        value: materializeHeader,
        createdAt: updateNowSec,
        fence: writeFence,
      }).statements,
      db.prepare(
        `UPDATE v9_eval_runs
            SET stage = 'materializing',
                materialize_step_count = 1,
                next_materialize_step = 0,
                publication_generation_id = ?,
                payload_sha256 = ?,
                updated_at = ?
          WHERE run_id = ?
            AND state = 'active'
            AND stage = 'committing'
            AND execution_generation = ?
            AND quarantine_epoch = ?
            AND worker_version = ?
            AND next_chunk_index = ?`,
      ).bind(
        publication.publicationGenerationId,
        payloadSha256,
        updateNowSec,
        run.run_id,
        run.execution_generation,
        run.quarantine_epoch,
        runningWorkerVersion,
        run.next_chunk_index,
      ),
    ];
    const materializing = await commitRunTransition(db, run, statements, {
      stage: "materializing", materialize_step_count: 1, next_materialize_step: 0,
      publication_generation_id: publication.publicationGenerationId, payload_sha256: payloadSha256, updated_at: updateNowSec,
    }, options.signal, options.deadlineMs);
    if (!materializing) {
      throw new Error(`V9 eval run ${run.run_id} lost ownership transitioning to materializing`);
    }

    const nextMessage = buildNextV9ContinuationMessage(
      {
        ...run,
        stage: "materializing",
        next_chunk_index: run.chunk_count,
      },
      sourceInvocationId,
    )!;
    return {
      status: "published-pending-materialize",
      diagnostics,
      stage: "commit",
      publicationGenerationId: publication.publicationGenerationId,
      payloadSha256,
      publishedAtSec: header.clockSec,
      outcome: partial ? "partial" : "clean",
      activeAssets: commitContext.activeAssetCount,
      quarantineCount: header.quarantines.length,
      affectedAssetCount: assessment.affectedAssetIds.length,
      nextMessage,
    };
  }

  await completeRunOrThrow(
    db,
    run,
    publication.publicationGenerationId,
    payloadSha256,
    Math.floor(Date.now() / 1_000),
    "completing commit",
    options,
  );
  return {
    status: "published-materialized",
    diagnostics,
    stage: "commit",
    publicationGenerationId: publication.publicationGenerationId,
    payloadSha256,
    publishedAtSec: header.clockSec,
    outcome: partial ? "partial" : "clean",
    activeAssets: commitContext.activeAssetCount,
    quarantineCount: header.quarantines.length,
    affectedAssetCount: assessment.affectedAssetIds.length,
    nextMessage: null,
  };
}

/** Execute one claimed Commit and await bounded archiving after the transition. */
export async function runChunkedV9CommitStep(
  db: D1Database,
  run: V9EvalRunRow,
  sourceInvocationId: string,
  options: RunChunkedV9StageOptions,
): Promise<V9ChunkedStageStepResult> {
  const archive: { input?: Parameters<typeof archiveSafetyScoreCapture>[0] } = {};
  const result = await commitV9Evaluation(db, run, sourceInvocationId, options, archive);
  if (archive.input && "diagnostics" in result) {
    result.diagnostics.captureArchive = await archiveSafetyScoreCapture(archive.input)
      .catch(() => ({ status: "failed" as const, reason: "capture-archive-failed" }));
  }
  return result;
}

/**
 * Execute one claimed `materialize` stage. Reuses `retryPendingSafetyScoreV9PublicMaterialization`
 * so `:38` D1-only materialization piggyback and `:52` recovery stay 100% compatible.
 */
export async function runChunkedV9MaterializeStep(
  db: D1Database,
  run: V9EvalRunRow,
  options: RunChunkedV9StageOptions,
): Promise<V9ChunkedStageStepResult> {
  throwIfAborted(options.signal);
  assertRunMatchesRunningBuild(run, options.workerVersion);
  if (run.stage !== "materializing") {
    throw new Error(`V9 eval run ${run.run_id} is in stage ${run.stage}, not materializing`);
  }

  if (!run.publication_generation_id) throw new Error("V9 materialization has no accepted generation");
  const retry = await retryPendingSafetyScoreV9PublicMaterialization(
    db,
    options.signal,
    options.deadlineMs,
    { expectedPublicationGenerationId: run.publication_generation_id },
  );
  if (retry === null || retry.status === "materialized" || retry.status === "superseded") {
    await completeRunOrThrow(
      db,
      run,
      run.publication_generation_id,
      run.payload_sha256,
      Math.floor(Date.now() / 1_000),
      "completing materialize",
      options,
    );
    return {
      status: "completed",
      stage: "materialize",
      publicationGenerationId: run.publication_generation_id,
      materializationStatus: retry?.status ?? "already-selected",
      nextMessage: null,
    };
  }

  throw new Error(`V9 chunked materialization did not finish: ${retry.reason}`);
}

export async function executeClaimedV9EvalStage(
  db: D1Database,
  run: V9EvalRunRow,
  sourceInvocationId: string,
  options: RunChunkedV9StageOptions,
): Promise<V9ChunkedStageStepResult> {
  if (run.stage === "evaluating") {
    return runChunkedV9EvalStep(db, run, sourceInvocationId, options);
  }
  if (run.stage === "committing") {
    return runChunkedV9CommitStep(db, run, sourceInvocationId, options);
  }
  if (run.stage === "materializing") {
    return runChunkedV9MaterializeStep(db, run, options);
  }
  throw new Error(`Unsupported active V9 eval run stage: ${run.stage}`);
}

/**
 * `:52` second-chance stage resume. Sweeps stale `> 1h` runs, checks for an
 * unfinished active run on the current build and Worker version, claims it by
 * bumping `execution_generation` (fencing stale queue deliveries), and executes
 * its unfinished stage under the shared `worker-memory-lane:safety-score-v9` lease.
 */
export async function resumeActiveChunkedV9Evaluation(input: {
  intent?: V9SecondChanceIntent;
  db: D1Database;
  sourceInvocationId: string;
  options: RunChunkedV9StageOptions;
}): Promise<{ runId: string; result: V9ChunkedStageStepResult } | null> {
  const nowMs = Date.now();
  if (nowMs >= input.options.deadlineMs) return null;
  const nowSec = Math.floor(nowMs / 1_000);
  await sweepStaleV9EvalRuns(input.db, nowSec, nowMs, input.options.signal);

  const active = await loadLatestActiveV9EvalRun(input.db, input.options.signal);
  if (!active) return null;

  // A failed earlier materialization must never consume a slot elected for new work.
  if (input.intent?.kind === "materialize") {
    if (active.stage !== "materializing" || active.publication_generation_id !== input.intent.publicationGenerationId) return null;
  } else if (active.stage === "materializing" ||
      (input.intent && active.accepted_baseline_generation_id !== input.intent.publicationGenerationId)) {
    // A crash after acceptance can leave a run in committing. Its original
    // predecessor is no longer the one selected for this compute window.
    return null;
  }

  const reason = active.stage === "seeded" ? "incomplete-seed-aborted" : classifyRunBuildDrift(active, input.options.workerVersion);
  if (reason !== null) {
    const stopped = await stopV9EvalRunAndPrune(input.db, active.run_id, reason, nowSec, input.options.signal,
      {
        expectedOwner: active.execution_owner, expectedGeneration: active.execution_generation,
        expectedQuarantineEpoch: active.quarantine_epoch,
      }, "failed", input.options.deadlineMs);
    if (!stopped) throw new Error("V9 resume lost ownership");
    return null;
  }

  const claimed = await claimActiveV9EvalRunForCronResume(
    input.db,
    {
      runId: active.run_id,
      expectedGeneration: active.execution_generation,
      workerVersion: input.options.workerVersion!.trim(),
      owner: input.sourceInvocationId,
      nowSec,
    },
    input.options.signal,
  );
  if (!claimed) throw new Error("V9 resume lost ownership");

  const result = await executeClaimedV9EvalStage(
    input.db,
    claimed,
    input.sourceInvocationId,
    input.options,
  );
  if (result.status === "aborted" && result.superseded) return null;
  return { runId: claimed.run_id, result };
}
