import { z } from "zod";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { V9GradeSchema } from "@shared/types/safety-score-v9";
import { V9RatingStatusSchema } from "@shared/types/safety-score-v9-causes";
import { CompiledV9FactSetV3Schema } from "@shared/types/safety-score-v9-facts";
import { deriveReportCardsBaseInputGenerationId } from "@shared/lib/report-cards-base-input-identity";
import { computeV9FactSetDigest } from "@shared/lib/safety-score-v9/facts";
import { computeV9ResultDigest, projectCompactV9ScoreTrace } from "@shared/lib/safety-score-v9/trace";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { deriveNativeV9BaseInputGenerationId, NativeSafetyScoreV9InputSchema } from "../../src/lib/safety-score-v9/native-input";
import { ReportCardsFixedInputSchema } from "../../src/lib/report-cards-fixed-input";
import type { SafetyScoreV9ReplayArtifact, VerifiedSafetyScoreV9RegistrySnapshot } from "../replay-safety-score-v9";
import { AcceptedPublicationBaselineSchema } from "../../src/lib/safety-score-v9/publication-assessment";
import type { SafetyScoreV9RegistrySnapshot } from "./safety-score-v9-registry";
import type { V9ProductionScoreTrace } from "@shared/lib/safety-score-v9/score";
import { sha256Hex } from "@shared/lib/sha256";
import type { SafetyScoreV9TransferMaterialityGeneration } from "../../src/lib/safety-score-v9/transfer-materiality";
import {
  ReleaseCandidateIdSchema,
  SafetyScoreV9CandidateIdentityV1Schema,
  SafetyScoreV9CompilerFactSchemaIdentityV1Schema,
  SafetyScoreV9ProducerCapabilityIdentityV1Schema,
  hashSafetyScoreV9CompilerFactSchemaIdentity,
  hashSafetyScoreV9ProducerCapabilityIdentity,
  computeSafetyScoreV9CandidateId,
  computeSafetyScoreV9PublicationGenerationId,
} from "../../src/lib/safety-score-v9/candidate-identity";
import { parseSafetyScoreV9ReplayLaneScreening } from "../../src/lib/safety-score-v9/publication-replay-capture";

/** Archive identity v1 retained arbitrary producer/compiler versions before current pins. */
const HistoricalSafetyScoreV9IdentityV1Codec = z.object({
  candidateIdentity: SafetyScoreV9CandidateIdentityV1Schema,
  compilerFactSchemaIdentity: SafetyScoreV9CompilerFactSchemaIdentityV1Schema.extend({
    fixedInputSchemaVersion: z.number().int().positive(),
    factExtensionSchemaVersion: z.number().int().positive(), compiledFactSchemaVersion: z.number().int().positive(),
    compiledFactSchemaCapabilities: z.array(z.string().min(1)), compilerAdapter: z.string().min(1),
  }),
  producerCapabilityIdentity: SafetyScoreV9ProducerCapabilityIdentityV1Schema.extend({
    inputContractVersions: z.object({ fixedInput: z.number().int().positive(), factExtension: z.number().int().positive() }).strict(),
    sourceAdapters: z.record(z.string(), z.string().min(1)),
    scoreBearingMethodologyVersions: z.record(z.string(), z.array(z.string().min(1))),
    dexRouteCapabilityMatrixVersions: z.array(z.string().min(1)),
    freshnessPolicySec: z.record(z.string(), z.number().int().nonnegative().nullable()),
  }),
});

export const SafetyScoreV9ReplayCardProjectionSchema = z.object({
  id: z.string().min(1).refine(id => id.trim() === id && id.length > 0, "canonical nonempty asset ID"),
  score: z.number().finite().min(0).max(100).nullable(),
  grade: V9GradeSchema.nullable(),
  ratingStatus: V9RatingStatusSchema.optional(),
}).loose().superRefine((card, ctx) => {
  const status = inferV9RatingStatus(card);
  if ((status === "rated" && (card.score === null || card.grade === null || card.grade === "NR")) ||
    (status === "not-rated" && (card.score !== null || card.grade !== "NR")) ||
    (status === "pipeline-gap" && (card.score !== null || card.grade !== null))) {
    ctx.addIssue({ code: "custom", message: "inconsistent score/grade/rating status" });
  }
});

export type SafetyScoreV9ReplayCardProjection = z.infer<typeof SafetyScoreV9ReplayCardProjectionSchema>;

export const SafetyScoreV9ReplayProjectionSchema = z.object({
  pipeline: z.object({
    candidate: z.object({
      cards: z.array(SafetyScoreV9ReplayCardProjectionSchema),
    }).loose(),
  }).loose(),
}).loose();

export type SafetyScoreV9ReplayProjection = z.infer<typeof SafetyScoreV9ReplayProjectionSchema>;

export const SafetyScoreV9ReplayArtifactEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("safety-score-v9-candidate-replay"),
  lifecycle: z.literal("active"),
  releaseAuthorization: z.object({ authorized: z.literal(false), reason: z.literal("v9-replay-only") }),
  pipeline: z.object({
    ...HistoricalSafetyScoreV9IdentityV1Codec.shape,
    fixedInput: z.object({
      schemaVersion: z.union([z.literal(3), z.literal(4)]),
      activeAssetIds: z.array(z.string()), clockSec: z.number().int().nonnegative(),
    }).loose(),
    extension: z.object({ schemaVersion: z.number().int() }).loose(),
    compiledFacts: CompiledV9FactSetV3Schema,
    evaluatedSet: z.object({
      assets: z.array(z.object({
        assetId: z.string(), trace: z.object({ assetId: z.string() }).loose(),
      }).loose()),
    }).loose(),
    candidate: z.object({
      publishedAtSec: z.number().int().nonnegative(), cards: z.array(SafetyScoreV9ReplayCardProjectionSchema),
    }).loose(),
  }).loose(),
}).loose();

const ADMITTED_REPLAY_VIEWS = new WeakSet<object>();

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

function freezeReadonlyMap<K, V>(entries: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
  const inner = new Map<K, V>(entries);
  const facade: ReadonlyMap<K, V> = Object.freeze({
    get size() {
      return inner.size;
    },
    get(key: K) {
      return inner.get(key);
    },
    has(key: K) {
      return inner.has(key);
    },
    entries() {
      return inner.entries();
    },
    keys() {
      return inner.keys();
    },
    values() {
      return inner.values();
    },
    forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown) {
      inner.forEach((value, key) => {
        callbackfn.call(thisArg, value, key, facade);
      });
    },
    [Symbol.iterator]() {
      return inner[Symbol.iterator]();
    },
  });
  return facade;
}

/**
 * Invocation-local validated replay view. Reader CLIs admit each input JSON
 * once into this deeply-frozen clone and pass it through diff, mover,
 * categorization, and monotonicity passes without re-running full schema +
 * digest checks. Handle identity is tracked in a private WeakSet.
 */
export interface AdmittedSafetyScoreV9ReplayView<T = unknown> {
  readonly artifact: T;
  readonly cards: readonly SafetyScoreV9ReplayCardProjection[];
  readonly cardsById: ReadonlyMap<string, SafetyScoreV9ReplayCardProjection>;
  readonly isFullReplayArtifact: boolean;
}

export function isAdmittedSafetyScoreV9ReplayView(value: unknown): value is AdmittedSafetyScoreV9ReplayView {
  return typeof value === "object" && value !== null && ADMITTED_REPLAY_VIEWS.has(value);
}

/** One rating-status inference for every projection consumer; an omitted status follows the grade. */
export function inferV9RatingStatus(card: { grade: string | null; ratingStatus?: "rated" | "not-rated" | "pipeline-gap" }): "rated" | "not-rated" | "pipeline-gap" {
  return card.ratingStatus ?? (card.grade === null ? "pipeline-gap" : card.grade === "NR" ? "not-rated" : "rated");
}

function uniqueIds(ids: readonly string[], label: string): string[] {
  if (ids.some(id => typeof id !== "string" || id.trim().length === 0) || new Set(ids).size !== ids.length) {
    throw new Error(`${label}: empty or duplicate asset ID`);
  }
  return [...ids].sort();
}
function same(actual: unknown, expected: unknown, label: string): void {
  if (stableJsonStringifyV1(actual) !== stableJsonStringifyV1(expected)) throw new Error(`${label}: integrity mismatch`);
}

/** Frozen result-v1 projection; no checkout policy/build dependencies. */
function projectLegacyTrace(trace: V9ProductionScoreTrace) {
  const pillars = new Map(trace.pillarContributions.map(entry => [entry.pillar, entry.score]));
  return {
    assetId: trace.assetId, score: trace.finalScore, grade: trace.finalGrade,
    pillars: { backing: pillars.get("backing") ?? null, exit: pillars.get("exit") ?? null, control: pillars.get("control") ?? null },
    weakestPillar: trace.weakestPillar,
    bindingCap: trace.bindingCap ? { kind: trace.bindingCap.kind, limit: trace.bindingCap.limit, source: trace.bindingCap.source } : null,
    reasonCodes: [...new Set(trace.nrReasons.map(reason => reason.code))].sort(),
    factSetDigest: trace.factSetDigest, policyId: trace.policyId, policyDigest: trace.policyDigest,
    evaluationBuildDigest: trace.evaluationBuildDigest, asOfSec: trace.asOfSec,
  };
}

/** Admit a replay artifact or lightweight projection once into an invocation-local deeply frozen validated view. */
export function admitSafetyScoreV9ReplayView<T = unknown>(
  value: T | AdmittedSafetyScoreV9ReplayView<T>,
): AdmittedSafetyScoreV9ReplayView<T> {
  if (isAdmittedSafetyScoreV9ReplayView(value)) {
    return value as AdmittedSafetyScoreV9ReplayView<T>;
  }
  const cloned = structuredClone(value);
  const isFullReplayArtifact = Boolean(cloned && typeof cloned === "object" && ("kind" in cloned || "schemaVersion" in cloned));
  const cards = isFullReplayArtifact
    ? validateSafetyScoreV9ReplayIntegrityAndExtractCards(cloned)
    : (() => {
        const parsed = SafetyScoreV9ReplayProjectionSchema.parse(cloned);
        uniqueIds(parsed.pipeline.candidate.cards.map(card => card.id), "candidate cards");
        return parsed.pipeline.candidate.cards;
      })();
  const frozenArtifact = deepFreeze(cloned);
  const frozenCards = deepFreeze(structuredClone(cards));
  const cardsById = freezeReadonlyMap(frozenCards.map((card) => [card.id, card] as const));
  const view: AdmittedSafetyScoreV9ReplayView<T> = Object.freeze({
    artifact: frozenArtifact,
    cards: frozenCards,
    cardsById,
    isFullReplayArtifact,
  });
  ADMITTED_REPLAY_VIEWS.add(view);
  return view;
}

/** Lightweight live projections are structurally checked, never compiled. */
export function validateReplayCardProjection(value: unknown): SafetyScoreV9ReplayCardProjection[] {
  if (isAdmittedSafetyScoreV9ReplayView(value)) {
    return [...value.cards];
  }
  if (value && typeof value === "object" && ("kind" in value || "schemaVersion" in value)) {
    return validateSafetyScoreV9ReplayIntegrityAndExtractCards(value);
  }
  const parsed = SafetyScoreV9ReplayProjectionSchema.parse(value);
  uniqueIds(parsed.pipeline.candidate.cards.map(card => card.id), "candidate cards");
  return parsed.pipeline.candidate.cards;
}

function validateSafetyScoreV9ReplayIntegrityAndExtractCards(value: unknown): SafetyScoreV9ReplayCardProjection[] {
  const envelope = SafetyScoreV9ReplayArtifactEnvelopeSchema.parse(value);
  const p = value as SafetyScoreV9ReplayArtifact;
  const pipeline = p.pipeline;
  if (p.laneScreening != null) parseSafetyScoreV9ReplayLaneScreening(p.laneScreening);
  const ids = uniqueIds(envelope.pipeline.fixedInput.activeAssetIds, "fixed input");
  for (const [label, rows] of [
    ["compiled IDs", envelope.pipeline.compiledFacts.activeAssetIds],
    ["compiled rows", envelope.pipeline.compiledFacts.assets.map(row => row.assetId)],
    ["evaluated rows", envelope.pipeline.evaluatedSet.assets.map(row => row.assetId)],
    ["trace rows", envelope.pipeline.evaluatedSet.assets.map(row => row.trace.assetId)],
    ["candidate cards", envelope.pipeline.candidate.cards.map(row => row.id)],
  ] as const) same(uniqueIds(rows, label), ids, label);
  // The compiler projection erases legacy-only fields and is not a
  // discriminated capture union. Validate the retained capture before hashing
  // with its version's identity contract.
  const fixedInput = pipeline.fixedInput.schemaVersion === 4
    ? NativeSafetyScoreV9InputSchema.parse(pipeline.fixedInput)
    : ReportCardsFixedInputSchema.parse(pipeline.fixedInput);
  const base = fixedInput.schemaVersion === 4
    ? deriveNativeV9BaseInputGenerationId(fixedInput)
    : deriveReportCardsBaseInputGenerationId(fixedInput);
  for (const actual of [pipeline.fixedInput.baseInputGenerationId, pipeline.compiledFacts.baseInputGenerationId, pipeline.candidate.baseInputGenerationId]) same(actual, base, "base generation");
  const facts = computeV9FactSetDigest(pipeline.compiledFacts);
  for (const actual of [pipeline.compiledFacts.v9FactSetDigest, pipeline.evaluatedSet.factSetDigest, pipeline.candidate.factSetDigest]) same(actual, facts, "fact digest");
  const traces = pipeline.evaluatedSet.assets.map(asset => asset.trace);
  const versions = new Set(traces.map(trace => {
    const inheritable = Object.prototype.hasOwnProperty.call(trace, "inheritableScore");
    if (inheritable !== Object.prototype.hasOwnProperty.call(trace, "scoreAdjustments")) throw new Error("Incomplete result-digest trace version");
    return inheritable ? 2 : 1;
  }));
  if (versions.size !== 1) throw new Error("Replay must carry one nonempty result-digest trace version");
  const legacy = versions.has(1);
  const result = legacy
    ? sha256Hex(stableJsonStringifyV1({ domain: "safety-score-v9.result.v1", results: traces.map(projectLegacyTrace).sort((a, b) => a.assetId.localeCompare(b.assetId)) }))
    : computeV9ResultDigest(traces);
  same(pipeline.evaluatedSet.scoreResultDigest, result, "evaluated result digest");
  same(pipeline.candidate.resultDigest, result, "candidate result digest");
  const identity = pipeline.candidateIdentity;
  const compilerDigest = hashSafetyScoreV9CompilerFactSchemaIdentity(pipeline.compilerFactSchemaIdentity);
  const producerDigest = hashSafetyScoreV9ProducerCapabilityIdentity(pipeline.producerCapabilityIdentity);
  same(pipeline.compilerFactSchemaDigest, compilerDigest, "compiler identity digest");
  same(identity.compilerFactSchemaDigest, compilerDigest, "candidate compiler digest");
  same(pipeline.producerCapabilityDigest, producerDigest, "producer identity digest");
  same(identity.producerCapabilityDigest, producerDigest, "candidate producer digest");
  same(pipeline.compilerFactSchemaIdentity.evaluationBuildDigest, identity.evaluationBuildDigest, "compiler build");
  same(pipeline.compilerFactSchemaIdentity.fixedInputSchemaVersion, pipeline.fixedInput.schemaVersion, "input schema");
  same(pipeline.compilerFactSchemaIdentity.factExtensionSchemaVersion, pipeline.extension.schemaVersion, "extension schema");
  same(pipeline.compilerFactSchemaIdentity.compiledFactSchemaVersion, pipeline.compiledFacts.schemaVersion, "fact schema");
  same(pipeline.evaluatedSet.evaluationBuildDigest, identity.evaluationBuildDigest, "evaluated build");
  same(pipeline.evaluatedSet.policyDigest, identity.policyDigest, "evaluated policy digest");
  same(pipeline.evaluatedSet.policyId, identity.policyId, "evaluated policy ID");
  if (!ReleaseCandidateIdSchema.safeParse(pipeline.candidate.candidateId).success) same(pipeline.candidate.candidateId, computeSafetyScoreV9CandidateId(identity), "candidate ID");
  same(pipeline.candidate.publicationGenerationId, computeSafetyScoreV9PublicationGenerationId({
    candidateId: pipeline.candidate.candidateId, baseInputGenerationId: base, factSetDigest: facts,
    evaluatedSetDigest: pipeline.evaluatedSet.evaluatedSetDigest, resultDigest: result,
    publishedAtSec: pipeline.candidate.publishedAtSec,
  }), "publication generation");
  same(pipeline.producerCapabilityIdentity.inputContractVersions, {
    fixedInput: pipeline.fixedInput.schemaVersion, factExtension: pipeline.extension.schemaVersion,
  }, "producer input contracts");
  same(pipeline.compiledFacts.asOfSec, pipeline.fixedInput.clockSec, "compiled clock");
  same(pipeline.evaluatedSet.asOfSec, pipeline.fixedInput.clockSec, "evaluated clock");
  const evaluated = new Map(pipeline.evaluatedSet.assets.map(asset => [asset.assetId, asset]));
  for (const card of pipeline.candidate.cards) {
    const trace = evaluated.get(card.id)!.trace;
    const compact = legacy ? projectLegacyTrace(trace) : projectCompactV9ScoreTrace(trace);
    const ungradedFund = !legacy && card.ratingStatus === "not-rated"
      && card.nrReasons.some((reason) => reason.code === "tokenized-fund-not-graded");
    if (ungradedFund) {
      same([card.score, card.grade], [null, "NR"], `card ${card.id}`);
      same([card.pillars.backing.score, card.pillars.exit.score, card.pillars.control.score], [null, null, null], `pillars ${card.id}`);
    } else {
      same([card.score, card.grade], [compact.score, compact.grade], `card ${card.id}`);
      if (!legacy) same(card.ratingStatus, trace.ratingStatus, `card status ${card.id}`);
      same([card.pillars.backing.score, card.pillars.exit.score, card.pillars.control.score], [compact.pillars.backing, compact.pillars.exit, compact.pillars.control], `pillars ${card.id}`);
    }
    same([trace.baseInputGenerationId, trace.factSetDigest, trace.policyId, trace.policyDigest, trace.evaluationBuildDigest, trace.asOfSec], [base, facts, identity.policyId, identity.policyDigest, identity.evaluationBuildDigest, pipeline.fixedInput.clockSec], `trace bindings ${card.id}`);
  }
  return envelope.pipeline.candidate.cards;
}

/** Pure artifact validation: no current policy/build pin and no compiler execution. */
export function validateSafetyScoreV9ReplayIntegrity(value: unknown): asserts value is SafetyScoreV9ReplayArtifact {
  validateSafetyScoreV9ReplayIntegrityAndExtractCards(value);
}

interface ReplayReproducerBridge {
  buildSafetyScoreV9ReplayArtifact: (input: {
    fixedInput: unknown;
    extension?: unknown;
    publishedAtSec: number;
    releaseCandidateId?: string;
    registrySnapshot?: SafetyScoreV9RegistrySnapshot;
    verifiedRegistrySnapshot?: VerifiedSafetyScoreV9RegistrySnapshot;
    transferMaterialityGeneration?: SafetyScoreV9TransferMaterialityGeneration | null;
    sourceAdmissionBaseline?: ReturnType<typeof AcceptedPublicationBaselineSchema.nullable>["_output"];
    laneScreening?: ReturnType<typeof parseSafetyScoreV9ReplayLaneScreening> | null;
  }) => SafetyScoreV9ReplayArtifact;
  verifyRegistrySnapshotOnce: (snapshot: SafetyScoreV9RegistrySnapshot) => VerifiedSafetyScoreV9RegistrySnapshot;
}

let registeredReproducer: ReplayReproducerBridge | null = null;

/**
 * Writer modules register their live evaluator hooks here so reader CLIs
 * (`diff`, `movers`, `anchor-gate`) can import this module without eagerly
 * loading the 174-module evaluator or the full stablecoin catalog.
 */
export function registerSafetyScoreV9ReplayReproducer(reproducer: ReplayReproducerBridge): void {
  registeredReproducer = reproducer;
}

function resolveReplayReproducer(): ReplayReproducerBridge {
  if (registeredReproducer) return registeredReproducer;
  const requireHere = createRequire(import.meta.url);
  const replayModule = requireHere("../replay-safety-score-v9") as ReplayReproducerBridge;
  registeredReproducer = {
    buildSafetyScoreV9ReplayArtifact: replayModule.buildSafetyScoreV9ReplayArtifact,
    verifyRegistrySnapshotOnce: replayModule.verifyRegistrySnapshotOnce,
  };
  return registeredReproducer;
}

export interface ReplayReproductionContext {
  sourceRevision: string;
  policyId: string;
  policyDigest: string;
  evaluationBuildDigest: string;
  registrySnapshot: SafetyScoreV9RegistrySnapshot;
  publishedAtSec: number;
  transferMaterialityGeneration: SafetyScoreV9TransferMaterialityGeneration | null;
}

/** Must run at the intended trusted source revision. Explicit null enrichment is meaningful. */
export function reproduceSafetyScoreV9Replay(value: unknown, context: ReplayReproductionContext): void {
  validateSafetyScoreV9ReplayIntegrity(value);
  if (!context || !/^[a-f0-9]{40}$/.test(context.sourceRevision) ||
    !Object.prototype.hasOwnProperty.call(context, "transferMaterialityGeneration") ||
    context.transferMaterialityGeneration === undefined) throw new Error("Missing intended-revision reproduction context");
  same(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), context.sourceRevision, "source revision");
  same([value.pipeline.candidateIdentity.policyId, value.pipeline.candidateIdentity.policyDigest, value.pipeline.candidateIdentity.evaluationBuildDigest, value.pipeline.candidate.publishedAtSec], [context.policyId, context.policyDigest, context.evaluationBuildDigest, context.publishedAtSec], "intended policy/build/clock");
  const { buildSafetyScoreV9ReplayArtifact, verifyRegistrySnapshotOnce } = resolveReplayReproducer();
  const verifiedSnapshot = verifyRegistrySnapshotOnce(context.registrySnapshot);
  same(value.pipeline.fixedInput.registryFingerprint, verifiedSnapshot.snapshot.fingerprint, "intended registry");
  const rebuilt = buildSafetyScoreV9ReplayArtifact({ fixedInput: value.pipeline.fixedInput, extension: value.pipeline.extension, publishedAtSec: context.publishedAtSec, registrySnapshot: context.registrySnapshot, verifiedRegistrySnapshot: verifiedSnapshot, transferMaterialityGeneration: context.transferMaterialityGeneration, ...(ReleaseCandidateIdSchema.safeParse(value.pipeline.candidate.candidateId).success ? { releaseCandidateId: value.pipeline.candidate.candidateId } : {}),
    ...(value.sourceAdmissionBaseline === undefined ? {} : { sourceAdmissionBaseline: AcceptedPublicationBaselineSchema.nullable().parse(value.sourceAdmissionBaseline) }),
    ...(value.laneScreening === undefined ? {} : { laneScreening: value.laneScreening === null ? null : parseSafetyScoreV9ReplayLaneScreening(value.laneScreening) }) });
  same(rebuilt.pipeline, value.pipeline, "intended-revision reproduction");
  same(rebuilt.laneScreening, value.laneScreening, "intended lane witnesses");
}
