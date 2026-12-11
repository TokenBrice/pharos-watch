import type { CompiledV9AssetInput, V9ScoringInput, V9StructuralSignal } from "@shared/types/safety-score-v9";
import { V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";
import type {
  V9PillarEvaluation,
  V9ProductionScoreIdentity,
  V9ProductionScoreInput,
} from "../safety-score-v9/score";

const DIGEST = "a".repeat(64);
const BUILD_DIGEST = "b".repeat(64);
const BASE_ID = `report-cards-input:v1:${"c".repeat(64)}`;
const AS_OF = new Date(1_780_000_000 * 1_000).toISOString();

export function makeV9Pillar(
  score: number | null,
  overrides: Partial<V9PillarEvaluation> = {},
): V9PillarEvaluation {
  return {
    score, aggregationDisposition: "included", causeGapIds: [], limitedEvidenceCauses: [],
    supportedComponentKeys: ["fixture:known"], evidenceLevel: "strong", reasons: [], structuralSignals: [],
    ...overrides,
  };
}

export const makeV9Pillars = (backing: number, exit = backing, control = backing) => ({
  backing: makeV9Pillar(backing), exit: makeV9Pillar(exit), control: makeV9Pillar(control),
});

export function makeV9HolderLoss(assetId: string) {
  const occurredAt = "2024-01-01";
  return {
    incidentId: "holder-loss", assetId, scope: { kind: "holder-exit" as const },
    occurredAt, realizedHolderLossPct: 2.95,
    primarySources: [{ label: "Executed holder haircut", url: "https://example.com/holder-loss", publishedAt: occurredAt }],
    finding: "A mandatory withdrawal haircut reduced the whole holder claim.",
  };
}

export function makeV9PremiumInput(backing = 75, exit = 75, control = 75, evidenceLevel: V9PillarEvaluation["evidenceLevel"] = "strong") {
  const pillars = makeV9Pillars(backing, exit, control);
  pillars.control.evidenceLevel = evidenceLevel;
  pillars.control.structuralSignals = [{
    kind: "centralized-mint", severity: "low", reason: "centralized-mint low fixture", failureDomainKeys: [], evidence: [],
  }];
  return makeV9ProductionScoreInput({
    assetId: "usdt-tether", marketRank: 1, trackRecordMonths: 141, pillars,
    identity: { ...makeV9ProductionScoreInput().identity, sourceGenerations: { dex: "dex:1", reserves: "reserves:1" } },
  });
}

export function makeV9ProductionScoreInput(
  overrides: Partial<V9ProductionScoreInput> = {},
): V9ProductionScoreInput {
  const identity: V9ProductionScoreIdentity = {
    factSetDigest: DIGEST,
    baseInputGenerationId: BASE_ID,
    evaluationBuildDigest: BUILD_DIGEST,
    asOfSec: 1_000,
    sourceGenerations: {},
    ...overrides.identity,
  };
  return {
    assetId: "asset",
    pillars: makeV9Pillars(95),
    peg: { applicable: true, score: 100, activeDepegBps: null, reasons: [] },
    trackRecordMonths: 48,
    parent: { required: false, score: null, propagatedReasons: [] },
    dependencyReasons: [],
    dependencyStructuralSignals: [],
    ...overrides,
    identity,
  };
}

/**
 * Default `V9ScoringInput` fixture for suites that score hand-built inputs.
 * Every field is an override, so a test only states what it varies.
 */
export function makeV9ScoringInput({
  assetId = "fixture",
  pillars = { backing: 95, exit: 95, control: 95 },
  pegScore = 100,
  pegApplicable = true,
  evidenceLevel = "strong",
  trackRecordMonths = 48,
  activeDepegBps = null,
  parentRequired = false,
  parentScore = null,
  structuralSignals = [],
  unresolved = [],
}: Partial<V9ScoringInput> = {}): V9ScoringInput {
  return {
    assetId,
    pillars,
    pegScore,
    pegApplicable,
    evidenceLevel,
    trackRecordMonths,
    activeDepegBps,
    parentRequired,
    parentScore,
    structuralSignals,
    unresolved,
  };
}

export function makeV9Signal(overrides: Partial<V9StructuralSignal> = {}): V9StructuralSignal {
  return {
    kind: "critical-dependency",
    severity: "high",
    reason: "A reviewed deployment has bounded local exposure.",
    materialSharePct: 50,
    economicLossScope: "deployment",
    exposureKey: "deployment:bounded",
    riskEventKey: "event:bounded",
    recoveryPath: "deployment-migration",
    expectedRecoverySec: null,
    lossAbsorptionPct: 0,
    evidenceConfidence: "high",
    responsibility: "measured-adverse",
    failureDomainKeys: ["chain:bounded"],
    evidence: [],
    ...overrides,
  };
}

export interface CompiledV9AssetInputOptions {
  assetId: string;
  pillarScore: number;
  parent?: CompiledV9AssetInput["parent"];
  sourceKey: string;
}

export function makeCompiledV9AssetInput({
  assetId,
  pillarScore,
  parent = null,
  sourceKey,
}: CompiledV9AssetInputOptions): CompiledV9AssetInput {
  const pillar = {
    score: pillarScore,
    evidenceLevel: "strong" as const,
    evidence: [{ sourceId: `${sourceKey}:${assetId}`, observedAt: AS_OF }],
    unresolved: [],
    signals: [],
  };
  return {
    schemaVersion: 1,
    compilerPolicy: {
      policyId: V9_CANDIDATE_POLICY_V1.policy.policyId,
      semanticDigest: V9_CANDIDATE_POLICY_V1.semanticDigest,
    },
    assetId,
    asOf: AS_OF,
    compiledAt: AS_OF,
    archetype: "fiat-cash",
    pillars: { backing: pillar, exit: pillar, control: pillar },
    peg: { applicable: false, score: null, activeDepegBps: null, evidence: [], unresolved: [] },
    implementationLaunchDate: "2022-01-01",
    trackRecordMonths: 48,
    parent,
    structuralSignals: [],
    unresolved: [],
    sourceTimestamps: { [sourceKey]: AS_OF },
  };
}
