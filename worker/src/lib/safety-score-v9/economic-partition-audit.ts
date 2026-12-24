import { SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST } from "@shared/data/safety-score-v9/evaluation-build-manifest-v1";
import { ECONOMIC_PARTITION_V1 } from "@shared/lib/safety-score-v9/economic-partition";
import { loadV9CandidateMethodologyPolicy, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { buildV9DependencyEvaluationPlan } from "@shared/lib/safety-score-v9/dependencies";
import { commonModeSignalsByAsset, projectPlanningFacts } from "@shared/lib/safety-score-v9/evaluate-set";
import { computeReportCardsRegistryFingerprint } from "@shared/lib/report-cards-fixed-input-identity";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID, type V9StructuralSignal } from "@shared/types/safety-score-v9";
import type { SafetyScoreV9CandidatePipelineResult } from "./candidate";
import { economicProviderProjectionGap } from "./extension-supply";
import { economicSplitClockStatus } from "./supply-attribution-contract";

type Replay = Pick<SafetyScoreV9CandidatePipelineResult, "fixedInput" | "compiledFacts" | "evaluatedSet">;

function providerProjectionGap(
  { fixedInput, compiledFacts, evaluatedSet }: Replay,
  assetId: string,
  catalog: typeof ACTIVE_STABLECOINS,
  expectedSignals: readonly V9StructuralSignal[],
) {
  const meta = catalog.find(coin => coin.id === assetId);
  if (!meta) return "inventory-mismatch";
  const asset = compiledFacts.assets.find(row => row.assetId === assetId);
  const evaluated = evaluatedSet.assets.find(row => row.assetId === assetId);
  if (!asset || !evaluated) return "missing-projection";
  const source = asset.evidence.find(e => e.evidenceId === `${assetId}:chain-supply`);
  if (source?.sourceId !== V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID || source.freshness.state !== "current" ||
    source.sourceGenerationId !== asset.supply.sourceGenerationId) return "provider-source";

  const { commonControlMinAssets, commonControlMinPaths } = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality;
  const domains = evaluatedSet.dependencyPlan.commonModeGroups
    .filter(({ failureDomain, members }) => failureDomain.kind === "bridge-route" &&
      members.some(member => member.assetId === assetId) && members.length >= commonControlMinPaths &&
      new Set(members.map(member => member.assetId)).size >= commonControlMinAssets)
    .map(group => group.failureDomain.key);
  const signals = evaluated.scoreInput.dependencyStructuralSignals;
  const gap = economicProviderProjectionGap(fixedInput, asset, meta, domains, signals);
  if (gap) return gap;
  const exposures = (rows: readonly V9StructuralSignal[]) => stableJsonStringifyV1(rows
    .filter(s => s.failureDomainKeys.some(key => key.startsWith("chain:") || key.startsWith("bridge-route:")))
    .map(s => [s.failureDomainKeys, s.kind, s.economicLossScope ?? null, s.severity, s.materialSharePct ?? null, s.holdingSlices ?? null]));
  return exposures(signals) === exposures(expectedSignals) ? null : "signal-projection";
}

/** Offline only. Captures without bound split provenance cannot prove the original split clock, even on a perfect projection. */
export function auditEconomicProviderPartitions(
  replay: Replay,
  registry = { fingerprint: computeReportCardsRegistryFingerprint(), activeStablecoins: ACTIVE_STABLECOINS },
) {
  const { fixedInput, compiledFacts, evaluatedSet } = replay;
  const ledgerDigest = sha256Hex(stableJsonStringifyV1(ECONOMIC_PARTITION_V1));
  if (ledgerDigest !== "708417801ea6e4b2f457e6264a1d92600683da9d2eaddfcbf12813cd2754283c") {
    throw new Error("Economic partition genesis ledger changed");
  }
  if (registry.fingerprint !== fixedInput.registryFingerprint ||
    evaluatedSet.evaluationBuildDigest !== SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST ||
    compiledFacts.baseInputGenerationId !== fixedInput.baseInputGenerationId ||
    evaluatedSet.baseInputGenerationId !== fixedInput.baseInputGenerationId ||
    compiledFacts.asOfSec !== fixedInput.clockSec || evaluatedSet.asOfSec !== fixedInput.clockSec ||
    evaluatedSet.factSetDigest !== compiledFacts.v9FactSetDigest ||
    evaluatedSet.policyDigest !== V9_CANDIDATE_POLICY_V1.semanticDigest) throw new Error("Economic partition replay identity mismatch");
  // Derive membership from the input facts, independently of the emitted
  // plan. Losing both a group and its signal must not look like a pass.
  const policy = loadV9CandidateMethodologyPolicy(fixedInput.clockSec);
  const planning = new Map(compiledFacts.assets.map(asset => [asset.assetId, projectPlanningFacts(asset, policy)]));
  const expected = buildV9DependencyEvaluationPlan({ activeAssetIds: [...planning.keys()], assets: [...planning.values()] });
  const bridgeGroups = (plan: typeof expected) => stableJsonStringifyV1(
    plan.commonModeGroups.filter(group => group.failureDomain.kind === "bridge-route"),
  );
  if (bridgeGroups(expected) !== bridgeGroups(evaluatedSet.dependencyPlan)) {
    throw new Error("Economic partition bridge membership mismatch");
  }
  const expectedSignals = commonModeSignalsByAsset(expected, policy, planning);
  const assets = Object.keys(ECONOMIC_PARTITION_V1.inventoryByAsset).map(assetId => ({
    assetId,
    projectionGap: providerProjectionGap(replay, assetId, registry.activeStablecoins, expectedSignals.get(assetId) ?? []),
    ...economicSplitClockStatus(fixedInput, assetId),
  }));
  return {
    ledgerDigest, evaluationBuildDigest: evaluatedSet.evaluationBuildDigest, policyDigest: evaluatedSet.policyDigest,
    sourceGeneration: fixedInput.sourceGeneration, baseInputGenerationId: fixedInput.baseInputGenerationId,
    clockSec: fixedInput.clockSec, assets,
  };
}
