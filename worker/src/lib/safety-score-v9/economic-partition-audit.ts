import { SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST } from "@shared/data/safety-score-v9/evaluation-build-manifest-v1";
import {
  ECONOMIC_PARTITION_V1, economicAllocationGap, economicProviderClockGap,
} from "@shared/lib/safety-score-v9/economic-partition";
import { loadV9CandidateMethodologyPolicy, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { buildV9DependencyEvaluationPlan } from "@shared/lib/safety-score-v9/dependencies";
import { commonModeSignalsByAsset, projectPlanningFacts } from "@shared/lib/safety-score-v9/evaluate-set";
import { computeReportCardsRegistryFingerprint } from "@shared/lib/report-cards-fixed-input-identity";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { resolveChainId } from "@shared/types/chain-identity";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
import { V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID, type V9StructuralSignal } from "@shared/types/safety-score-v9";
import type { SafetyScoreV9CandidatePipelineResult } from "./candidate";
import { chainSplitRowsSha256 } from "./supply-attribution-source-contract";
import { bridgeRouteObservationState } from "./extension-shared";
import {
  buildReviewedEconomicDeploymentInventory, hasCompleteEligibleProviderSupply,
  REVIEWED_ECONOMIC_SUPPLY_PLANS, reviewedSupplyRouteKind,
} from "./supply-attribution-contract";

type Replay = Pick<SafetyScoreV9CandidatePipelineResult, "fixedInput" | "compiledFacts" | "evaluatedSet">;

function providerProjectionGap(
  { fixedInput, compiledFacts, evaluatedSet }: Replay,
  assetId: string,
  digest: string,
  catalog: typeof ACTIVE_STABLECOINS,
  expectedSignals: readonly V9StructuralSignal[],
) {
  const meta = catalog.find(coin => coin.id === assetId);
  const inventory = buildReviewedEconomicDeploymentInventory(assetId, REVIEWED_ECONOMIC_SUPPLY_PLANS.get(assetId), meta);
  const profile = meta?.bridgeRouteRisk;
  if (inventory?.digest !== digest || !profile || profile.retired) return "inventory-mismatch";
  const asset = compiledFacts.assets.find(row => row.assetId === assetId);
  const evaluated = evaluatedSet.assets.find(row => row.assetId === assetId);
  if (!asset || !evaluated) return "missing-projection";
  const aggregate = getCirculatingRawOrNull(fixedInput.aggregateCirculatingById[assetId]);
  if (aggregate === null || !hasCompleteEligibleProviderSupply(fixedInput, assetId, meta)) return "provider-incomplete";

  const source = asset.evidence.find(e => e.evidenceId === `${assetId}:chain-supply`);
  if (source?.sourceId !== V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID || source.freshness.state !== "current" ||
    source.sourceGenerationId !== asset.supply.sourceGenerationId) return "provider-source";

  const rows = Object.entries(fixedInput.chainCirculatingById[assetId]);
  if (rows.length !== inventory.plan.deployments.length) return "provider-roster";
  const allocations = [];
  for (const { deploymentKey, chainId, routeId } of inventory.plan.deployments) {
    const route = profile.routes?.find(r => r.id === routeId);
    const provider = rows.find(([label]) => resolveChainId(label) === chainId);
    if (!provider || !route || route.id !== deploymentKey || route.reviewDisposition !== "reviewed" ||
      bridgeRouteObservationState(route, fixedInput.clockSec) !== "current") return `route:${deploymentKey}`;
    const controls = profile.controls?.filter(c => c.routeRefs.some(ref => normalizeDeploymentId(ref) === deploymentKey));
    const fallback = route.failureDomainKeys?.length ? route.failureDomainKeys : [deploymentKey];
    const bridgeDomains = reviewedSupplyRouteKind(route, profile) === "native" ? null : new Set(
      controls?.length ? controls.flatMap(c => c.failureDomainKeys?.length ? c.failureDomainKeys : fallback) : fallback,
    );
    allocations.push({ deploymentKey, chainId, supplyUsd: provider[1].current, bridgeDomains });
  }

  const { commonControlMinAssets, commonControlMinPaths } = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality;
  const domains = evaluatedSet.dependencyPlan.commonModeGroups
    .filter(({ failureDomain, members }) => failureDomain.kind === "bridge-route" &&
      members.some(member => member.assetId === assetId) && members.length >= commonControlMinPaths &&
      new Set(members.map(member => member.assetId)).size >= commonControlMinAssets)
    .map(group => group.failureDomain.key);
  const signals = evaluated.scoreInput.dependencyStructuralSignals;
  const gap = economicAllocationGap(asset, aggregate, allocations, domains, signals);
  if (gap) return gap;
  const exposures = (rows: readonly V9StructuralSignal[]) => stableJsonStringifyV1(rows
    .filter(s => s.failureDomainKeys.some(key => key.startsWith("chain:") || key.startsWith("bridge-route:")))
    .map(s => [s.failureDomainKeys, s.kind, s.economicLossScope ?? null, s.severity, s.materialSharePct ?? null, s.holdingSlices ?? null]));
  return exposures(signals) === exposures(expectedSignals) ? null : "signal-projection";
}

/**
 * The original split clock counts only when its provenance binds this capture's
 * stablecoins generation and exact chain rows. Absent provenance reports
 * `missing-split-clock`; present but unbound provenance reports
 * `unbound-split-provenance`. Neither falls back to the aggregate clock.
 */
function splitClockGap(fixedInput: Replay["fixedInput"], assetId: string) {
  const provenance = fixedInput.chainSplitProvenanceById?.[assetId] ?? null;
  const bound = provenance !== null && provenance.sourceUpdatedAtSec === fixedInput.updatedAt &&
    provenance.chainRowsSha256 === chainSplitRowsSha256(fixedInput.chainCirculatingById[assetId] ?? {});
  const gap = economicProviderClockGap(fixedInput.clockSec, fixedInput.aggregateCirculatingById[assetId]?.observedAtSec ?? null,
    bound ? provenance.originalSplitSec : null);
  return {
    splitProvenance: provenance && {
      admission: provenance.admission, originalSplitSec: provenance.originalSplitSec,
      sourceUpdatedAtSec: provenance.sourceUpdatedAtSec, bound,
    },
    clockGap: gap === "missing-split-clock" && provenance ? "unbound-split-provenance" : gap,
  };
}

/** Offline only. Captures without bound split provenance cannot prove the original split clock, even on a perfect projection. */
export function auditEconomicProviderPartitions(
  replay: Replay,
  registry = { fingerprint: computeReportCardsRegistryFingerprint(), activeStablecoins: ACTIVE_STABLECOINS },
) {
  const { fixedInput, compiledFacts, evaluatedSet } = replay;
  const ledgerDigest = sha256Hex(stableJsonStringifyV1(ECONOMIC_PARTITION_V1));
  if (ledgerDigest !== "99fd6f8c950ea73e3bdfe9799e29deb170a037eb8090c9065dc7eadf0c8134a9") {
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
  const assets = Object.entries(ECONOMIC_PARTITION_V1.inventoryByAsset).map(([assetId, digest]) => ({
    assetId,
    projectionGap: providerProjectionGap(replay, assetId, digest, registry.activeStablecoins, expectedSignals.get(assetId) ?? []),
    ...splitClockGap(fixedInput, assetId),
  }));
  return {
    ledgerDigest, evaluationBuildDigest: evaluatedSet.evaluationBuildDigest, policyDigest: evaluatedSet.policyDigest,
    sourceGeneration: fixedInput.sourceGeneration, baseInputGenerationId: fixedInput.baseInputGenerationId,
    clockSec: fixedInput.clockSec, assets,
  };
}
