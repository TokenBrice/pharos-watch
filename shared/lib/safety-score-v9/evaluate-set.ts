import type { V9QualityPillar } from "../../types/safety-score-v9-quality-pillars";
import { SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST } from "../../data/safety-score-v9/evaluation-build-manifest-v1";
import {
  resolveChainMaturityAdmissionsAt,
  type ResolvedChainMaturityReview,
} from "../../data/safety-score-v9/chain-maturity-reviews-v1";
import type {
  CompiledV9FactSetV3,
  V9AssetFactsBase,
  V9AssetFactsV3,
  V9EvidenceResponsibility,
  V9FactStatusV2,
  V9FailureDomainRef,
} from "../../types/safety-score-v9-facts";
import type {
  V9Severity,
  V9StructuralSignal,
  V9ValidatedPolicyEnvelope,
} from "../../types/safety-score-v9";
import { resolveChainId } from "../../types/chain-identity";
import { clampShare } from "../math";
import { sha256HexFromUtf8Chunks } from "../sha256";
import { stableJsonStringifyChunksV1 } from "../stable-json";
import { isV9MaterialShare, v9StructuralSignalSharePct } from "./backing-primitives";
import { bridgeNetworkKey, countedBridgeShare } from "./bridge-outsider-reach";
import { assertV9FactSetCompiledInProcess } from "./compile";
import {
  boundedHoldingSlices, chainRemainderSlices, controlHoldingSlices, deploymentHoldingSlices, hasLapsedV9BridgeReview,
} from "./control-bridge-join";
import { isKnownRequired } from "./control-primitives";
import {
  buildV9DependencyEvaluationPlan,
  createV9DependencyResolutionContext,
  distinctV9RootLiabilityIds,
  resolveV9DependencyInput,
  resolveV9InDateDependencyInputs,
  type V9CommonModeMember,
  type V9DependencyEvaluationPlan,
  type V9DependencyPlanningAsset,
  type V9DependencyPathPlan,
  type V9UpstreamResult,
} from "./dependencies";
import {
  projectV9ExitEvaluationRoute,
  resolveV9DistinctExitCapacity,
  type V9ExitStressRequest,
} from "./exit";
import {
  deploymentExposureKey,
  deploymentRiskEventKey,
  evaluateV9Asset,
  isIncidentOnlyReviewedBridgeControl,
  projectV9EffectiveBackingPillarScore,
  resolveV9WrapperFormDiscount,
  upstreamExitAccessScore,
  upstreamOracleNavProjection,
  type V9EvaluatedAsset,
} from "./evaluate-asset";
import {
  isV9RepresentationGroupRoute,
  isV9UncanonicalizedChainPoolRoute,
  readCompiledV9FactSetForEvaluation,
  unlocatedV9SupplyRow,
  type V9EvaluationFactSetRead,
} from "./facts";
import { deserializeV9FactShard, serializeV9FactShard } from "./fact-shard";
import {
  assertV9ValidatedPolicyEnvelope,
  resolveV9PolicyChainMaturityIdentity,
  type V9PolicyChainMaturityIdentity,
} from "./policy";
import { compareText, domainKey, uniqueSorted } from "./primitives";
import { deepFreeze } from "../../types/safety-score-v9-immutable";
import { projectV9DependencyScore } from "./score";
import { isBoundedV9HoldingKey, lapsedV9HoldingKey, unlocatedV9ExposureShare } from "./scoped-risk";
import { computeV9CompactResultDigest } from "./trace";

export {
  projectV9EffectiveBackingPillarScore,
  resolveV9WrapperFormDiscount,
};
export type { V9EvaluatedAsset };

const V9_EVALUATED_SET_DIGEST_DOMAIN = "safety-score-v9.evaluated-set.v2";

export interface V9EvaluatedSet {
  schemaVersion: 1;
  factSetDigest: string;
  baseInputGenerationId: string;
  policyId: string;
  policyDigest: string;
  chainMaturityPolicy: Readonly<V9PolicyChainMaturityIdentity>;
  evaluationBuildDigest: string;
  asOfSec: number;
  sourceGenerations: Readonly<Record<string, string>>;
  dependencyPlan: Readonly<V9DependencyEvaluationPlan>;
  evaluationOrder: readonly string[];
  assets: readonly V9EvaluatedAsset[];
  scoreResultDigest: string;
  evaluatedSetDigest: string;
}

/** Same cohort identity and digests, without retaining publication-consumed asset graphs. */
export type V9ProjectedEvaluatedSet = Omit<V9EvaluatedSet, "assets">;

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function evaluationFieldPath(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("issues" in error)) return null;
  const issues = error.issues;
  if (!isUnknownArray(issues)) return null;
  const issue = issues[0];
  if (typeof issue !== "object" || issue === null || !("path" in issue)) return null;
  const segments = issue.path;
  if (!isUnknownArray(segments)) return null;
  return segments.reduce<string>(
    (path, part) =>
      typeof part === "number"
        ? `${path}[${part}]`
        : path === ""
          ? String(part)
          : `${path}.${String(part)}`,
    "",
  );
}
function upstreamPillarCause(result: V9EvaluatedAsset, pillar: V9QualityPillar) {
  const input = result.scoreInput.pillars[pillar];
  if (input.aggregationDisposition === "excluded-a-b") return input.excludedCauses?.[0] ?? "U";
  return input.limitedEvidenceCauses.find((cause) => cause === "C" || cause === "U")
    ?? (input.reasons.some((reason) => reason.cause === "D") ||
      (input.adverseAttribution?.length ?? 0) > 0 ||
      input.structuralSignals.some((signal) => signal.responsibility === "measured-adverse" && signal.pricedInPillar === pillar)
      ? "D" : null);
}


export class V9AssetEvaluationError extends Error {
  readonly assetId: string;
  readonly fieldPath: string | null;
  override readonly cause: unknown;

  constructor(assetId: string, cause: unknown) {
    const fieldPath = evaluationFieldPath(cause);
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Safety Score v9 asset ${assetId} evaluation failed${fieldPath === null ? "" : ` at ${fieldPath}`}: ${detail}`,
    );
    this.name = "V9AssetEvaluationError";
    this.assetId = assetId;
    this.fieldPath = fieldPath;
    this.cause = cause;
  }
}

type V9PlanningControl = Pick<V9AssetFactsV3["controls"][number],
  "controlKey" | "failureDomains" | "status" | "scope" | "economicLossScope" |
  "claimImpairment" | "deploymentKey" | "materialSupplyShare" | "controlKind" |
  "capabilities" | "executionScopeComplete" | "controllerAssetId" | "bridgeReach"> & {
  executionScope?: true;
  authorityKnown: boolean;
  incidentOnlyGap: boolean;
  capSemanticsKind: V9AssetFactsV3["controls"][number]["capSemantics"]["kind"];
};
type V9PlanningBridge = V9AssetFactsV3["economicControlReview"]["bridge"];
type V9PlanningRoute = Pick<V9AssetFactsV3["exitRoutes"][number],
  "routeKey" | "status" | "failureDomains" | "lane" | "scoreEligible" | "coverageClass">;

export type V9PlanningFacts = Pick<V9AssetFactsV3, "assetId" | "assetIssuerKey" | "dependencies" | "supply"> & {
  reserveExposures: readonly Pick<V9AssetFactsV3["reserveExposures"][number], "exposureKey" | "failureDomains" | "status" | "trackedAssetId">[];
  custodyFailureDomains?: NonNullable<V9AssetFactsV3["custodyFailureDomains"]>;
  exitRoutes: readonly V9PlanningRoute[];
  controls: readonly V9PlanningControl[];
  oracle: {
    status: V9FactStatusV2;
    failureDomains: readonly V9FailureDomainRef[];
  };
  peg: Pick<V9AssetFactsV3["peg"], "failureDomains" | "status">;
  bridge: Pick<V9PlanningBridge, "status" | "lapsedReview"> & {
    routes: readonly Pick<V9PlanningBridge["routes"][number], "controlKey" | "tier" | "lapsedReview">[];
  };
  dexExposureByDomain: ReadonlyMap<string, V9ConservativeShareBounds>;
  readAfterAssetIds?: readonly string[];
};

/** Every evaluated upstream read comes from a dependency or a tracked reserve claim. */
function upstreamAssetIds(facts: {
  dependencies: { edges: readonly { upstreamAssetId: string }[] };
  reserveExposures: readonly { trackedAssetId: string | null }[];
}): string[] {
  return [
    ...facts.dependencies.edges.map((edge) => edge.upstreamAssetId),
    ...facts.reserveExposures.flatMap(({ trackedAssetId }) => trackedAssetId === null ? [] : [trackedAssetId]),
  ];
}

export function planningUpstreamAssetIds(facts: V9PlanningFacts): string[] {
  return uniqueSorted([...upstreamAssetIds(facts), ...(facts.readAfterAssetIds ?? [])]);
}

/** Coins that name one bridge network differently still share it. */
function withBridgeNetworkKeys(domains: readonly V9FailureDomainRef[]): V9FailureDomainRef[] {
  const byKey = new Map(domains.map((domain) => {
    const named = domain.kind === "bridge-route" ? { ...domain, key: bridgeNetworkKey(domain.key) } : domain;
    return [domainKey(named), named] as const;
  }));
  return [...byKey].sort(([left], [right]) => compareText(left, right)).map(([, domain]) => domain);
}

export function projectPlanningFacts(asset: V9AssetFactsV3, envelope: V9ValidatedPolicyEnvelope): V9PlanningFacts {
  return {
    assetId: asset.assetId, assetIssuerKey: asset.assetIssuerKey,
    dependencies: asset.dependencies,
    reserveExposures: asset.reserveExposures.map(({ exposureKey, failureDomains, status, trackedAssetId }) =>
      ({ exposureKey, failureDomains, status, trackedAssetId })),
    ...(asset.custodyFailureDomains ? { custodyFailureDomains: asset.custodyFailureDomains } : {}),
    exitRoutes: asset.exitRoutes.map(({ routeKey, status, failureDomains, lane, scoreEligible, coverageClass }) =>
      ({ routeKey, status, failureDomains, lane, scoreEligible, coverageClass })),
    controls: asset.controls.map((control) => ({
      controlKey: control.controlKey, failureDomains: withBridgeNetworkKeys(control.failureDomains), status: control.status,
      scope: control.scope, economicLossScope: control.economicLossScope, claimImpairment: control.claimImpairment,
      deploymentKey: control.deploymentKey, materialSupplyShare: control.materialSupplyShare, controlKind: control.controlKind,
      capabilities: control.capabilities, executionScopeComplete: control.executionScopeComplete,
      controllerAssetId: control.controllerAssetId, bridgeReach: control.bridgeReach,
      ...(control.executionScope || control.executionScopeContributors ? { executionScope: true as const } : {}),
      authorityKnown: control.authority !== null, incidentOnlyGap: isIncidentOnlyReviewedBridgeControl(asset, control), capSemanticsKind: control.capSemantics.kind,
    })),
    oracle: {
      status: asset.economicControlReview.oracle.status,
      failureDomains: asset.economicControlReview.oracle.failureDomains ?? [],
    },
    peg: { failureDomains: asset.peg.failureDomains, status: asset.peg.status },
    supply: { ...asset.supply, failureDomains: withBridgeNetworkKeys(asset.supply.failureDomains) },
    bridge: {
      status: asset.economicControlReview.bridge.status,
      ...(asset.economicControlReview.bridge.lapsedReview && { lapsedReview: true as const }),
      routes: asset.economicControlReview.bridge.routes.map(({ controlKey, tier, lapsedReview }) => ({ controlKey, tier, lapsedReview })),
    },
    dexExposureByDomain: summarizeDexDomainExposure(asset, envelope),
    ...(asset.inDateBackings && { readAfterAssetIds: uniqueSorted(asset.inDateBackings.flatMap(upstreamAssetIds)) }),
  } satisfies V9PlanningFacts & V9DependencyPlanningAsset;
}

export function marketRankByAsset(
  assets: readonly V9PlanningFacts[],
  activeAssetIds: readonly string[],
): Map<string, number> {
  const active = new Set(activeAssetIds);
  const ranked = assets
    .filter(
      (asset) =>
        active.has(asset.assetId) &&
        asset.supply.status.observationState === "known" &&
        asset.supply.circulatingUsd !== null,
    )
    .map((asset) => ({
      assetId: asset.assetId,
      circulatingUsd: asset.supply.circulatingUsd!,
    }))
    .sort(
      (left, right) =>
        right.circulatingUsd - left.circulatingUsd ||
        compareText(left.assetId, right.assetId),
    );
  const result = new Map<string, number>();
  let previousSupply: number | null = null;
  let rank = 0;
  ranked.forEach((asset, index) => {
    if (previousSupply === null || asset.circulatingUsd !== previousSupply) {
      rank = index + 1;
      previousSupply = asset.circulatingUsd;
    }
    result.set(asset.assetId, rank);
  });
  return result;
}

export function sourceGenerations(factSet: Pick<CompiledV9FactSetV3, "sourceFingerprints">): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(factSet.sourceFingerprints)
      .sort(([left], [right]) => compareText(left, right))
      .map(([source, identity]) => [source, identity.generationId]),
  );
}

/** A reviewed bridge tier as carried by the fact set's bridge-route review. */
type V9BridgeRouteTier = V9AssetFactsBase["economicControlReview"]["bridge"]["routes"][number]["tier"];

export interface V9ConservativeShareBounds {
  lower: number;
  upper: number;
}

export interface V9BridgeDomainExposure {
  shareBounds: V9ConservativeShareBounds;
  /**
   * Supply outside the counted rows that an open network can reach: the part
   * without a chain row. If only a lapse opened it, every unresolved row.
   */
  unlocatedShare: number;
  holdingSlices?: V9StructuralSignal["holdingSlices"];
  /** After a lapse: the rows inside the share that no slice measures. */
  boundedRows?: NonNullable<V9StructuralSignal["holdingSlices"]>;
  reviewedTiers: readonly V9BridgeRouteTier[];
  reviewedTiersComplete: boolean;
}

/**
 * The per-asset evidence the common-mode grader keys severity off, by domain
 * kind. The dependency plan remains identity-only; DEX and bridge materiality is
 * derived here from the asset's exact fact set.
 */
export interface V9SupplyChainExposure {
  shareBySlug: ReadonlyMap<string, number>;
  unattributedShare: number;
  /**
   * Reviewed or conservatively pooled supply with no destination-chain split.
   * The legacy field name is retained for evaluator/test compatibility.
   */
  unmatchedChainLabelPoolShare: number;
  complete: boolean;
}
export interface V9CommonModeContext {
  supplyExposure: V9SupplyChainExposure;
  dexExposureByDomain: ReadonlyMap<string, V9ConservativeShareBounds>;
  bridgeExposureByDomain: ReadonlyMap<string, V9BridgeDomainExposure>;
}

export interface V9MintControlGroupIssuerFacts {
  controllerIssuerKey: string | null;
  members: readonly {
    assetId: string;
    pathKey: string;
    assetIssuerKey: string | null;
  }[];
}

/**
 * Reshape-v2 D2 (owner ruling 2026-07-21): a mint/upgrade-control domain whose
 * key is a tracked asset (`asset:<id>`) IS that asset acting as controller. For
 * a member whose serial-claim parent is exactly that asset the relationship is
 * definitional — the parent/wrapper cap already prices the inheritance — so the
 * shared-controller signal defers to it (diagnostic). Non-child members keep
 * the group severity; non-asset domains (safe/eoa/program keys) never match.
 */
export function v9ControlAssetDomainId(failureDomain: V9FailureDomainRef): string | null {
  return (failureDomain.kind === "mint-control" || failureDomain.kind === "upgrade-control") &&
    failureDomain.key.startsWith("asset:")
    ? failureDomain.key.slice("asset:".length)
    : null;
}

export function isV9ParentControlledCommonModeMember(
  assetId: string,
  controlAssetDomainId: string | null,
  serialPaths: readonly V9DependencyPathPlan[],
): boolean {
  return (
    controlAssetDomainId !== null &&
    serialPaths.some(
      (path) =>
        path.assetId === assetId && path.role === "serial-claim" && path.upstreamAssetId === controlAssetDomainId,
    )
  );
}

/**
 * A controller's native asset does not depend on products that reuse its
 * controller. Exact serial children also defer to their parent cap, while
 * unrelated products remain exposed to the shared controller.
 */
export function isV9ControllerOwnedCommonModeMember(
  assetId: string,
  controllerAssetId: string | null,
  serialPaths: readonly V9DependencyPathPlan[],
): boolean {
  return (
    controllerAssetId !== null &&
    (assetId === controllerAssetId ||
      isV9ParentControlledCommonModeMember(assetId, controllerAssetId, serialPaths))
  );
}

/** Same-issuer mint groups are diagnostic; every unresolved or crossed join fails closed. */
export function resolveV9MintControlGroupSeverity(group: V9MintControlGroupIssuerFacts): V9Severity {
  if (group.controllerIssuerKey === null || group.members.length === 0) return "high";
  return group.members.every(
    (member) => member.assetIssuerKey !== null && member.assetIssuerKey === group.controllerIssuerKey,
  )
    ? "low"
    : "high";
}

const SHARE_RECONCILIATION_TOLERANCE = 0.000001;

function boundedPooledChainShare(supply: V9AssetFactsBase["supply"]): number {
  return supply.selectedBridgeRoutes.reduce(
    (sum, route) =>
      sum +
      (isV9UncanonicalizedChainPoolRoute(route.deploymentRouteKey) ||
      isV9RepresentationGroupRoute(route.deploymentRouteKey)
        ? route.supplyShare
        : 0),
    0,
  );
}

function summarizeSupplyChainExposure(supply: V9AssetFactsBase["supply"]): V9SupplyChainExposure {
  const poolShare = boundedPooledChainShare(supply);
  const incomplete = (): V9SupplyChainExposure => ({
    shareBySlug: new Map<string, number>(),
    unattributedShare: 1,
    unmatchedChainLabelPoolShare: poolShare,
    complete: false,
  });
  if (!isKnownRequired(supply.status)) return incomplete();
  if (supply.chainDistribution === null || supply.chainDistribution === undefined) return incomplete();
  const shareBySlug = new Map<string, number>();
  for (const row of supply.chainDistribution.chains) {
    const chainId = resolveChainId(row.chainId) ?? row.chainId.toLowerCase();
    // Retained facts can contain pre-canonical aliases. Ambiguous rows must not
    // be merged silently because that could understate a material chain share.
    if (shareBySlug.has(chainId)) return incomplete();
    shareBySlug.set(chainId, row.supplyShare);
  }
  return {
    shareBySlug,
    unattributedShare: supply.chainDistribution.unattributedSupplyShare,
    unmatchedChainLabelPoolShare: poolShare,
    complete: true,
  };
}

function referenceExitRequest(envelope: V9ValidatedPolicyEnvelope): V9ExitStressRequest {
  const request = envelope.policy.semantic.exit.stressRequest;
  return {
    requestedNotionalUsd: request.referenceNotionalUsd,
    maxCostBps: request.maxCostBps,
    comparisonWindowSec: request.settlementHorizonSec,
    rawSupplyRequestUsd: request.referenceNotionalUsd,
  };
}

function summarizeDexDomainExposure(
  asset: Pick<V9AssetFactsV3, "exitRoutes" | "exitStatus">,
  envelope: V9ValidatedPolicyEnvelope,
): ReadonlyMap<string, V9ConservativeShareBounds> {
  const request = referenceExitRequest(envelope);
  const dexRoutes = asset.exitRoutes.filter((route) => route.lane === "dex");
  const domains = uniqueSorted(
    dexRoutes
      .filter((route) => route.coverageClass !== "diagnostic")
      .flatMap((route) => route.failureDomains.filter((domain) => domain.kind === "dex-protocol").map(domainKey)),
  );
  return new Map(
    domains.map((key) => {
      const relevantRoutes = dexRoutes.filter(
        (route) =>
          route.coverageClass !== "diagnostic" && route.failureDomains.some((domain) => domainKey(domain) === key),
      );
      const projectedRoutes = relevantRoutes.map(projectV9ExitEvaluationRoute);
      const resolved = resolveV9DistinctExitCapacity(projectedRoutes, request, envelope);
      const lower = clampShare(
        Math.min(request.requestedNotionalUsd, resolved.valuedExecutableUsd) / request.requestedNotionalUsd,
      );
      const completeAndCurrent =
        asset.exitStatus.observationState === "known" &&
        relevantRoutes.length > 0 &&
        relevantRoutes.every((route) => {
          if (
            route.status.observationState !== "known" ||
            !route.scoreEligible ||
            route.coverageClass !== "exact-complete"
          ) {
            return false;
          }
          return resolved.includedRouteKeys.includes(route.routeKey);
        });
      return [key, { lower, upper: completeAndCurrent ? lower : 1 }] as const;
    }),
  );
}

export interface V9ControlDomainScopeAssessment {
  economicLossScope: "deployment" | "global-claim";
  deploymentKeys: readonly string[];
  materialShare: number | null;
}

/**
 * A shared mint/upgrade authority is deployment-scoped only when every local
 * member explicitly says that its reach is deployment-local and a complete
 * liability partition supplies the affected share. Any unresolved reach,
 * presentation-level deployment key, or incomplete partition remains a
 * whole-claim common mode.
 */
export function assessV9ControlDomainScope(
  failureDomain: V9FailureDomainRef,
  members: readonly V9CommonModeMember[],
  asset: { controls: readonly Pick<V9PlanningControl,
    "controlKey" | "status" | "scope" | "economicLossScope" | "claimImpairment" | "deploymentKey" | "materialSupplyShare">[] } | undefined,
  supplyExposure: V9SupplyChainExposure,
): V9ControlDomainScopeAssessment {
  const globalClaim = (): V9ControlDomainScopeAssessment => ({
    economicLossScope: "global-claim",
    deploymentKeys: [],
    materialShare: null,
  });
  if (
    (failureDomain.kind !== "mint-control" && failureDomain.kind !== "upgrade-control") ||
    asset === undefined ||
    members.length === 0 ||
    !members.every((member) => member.owner === "control") ||
    !supplyExposure.complete ||
    supplyExposure.unattributedShare > SHARE_RECONCILIATION_TOLERANCE
  ) {
    return globalClaim();
  }

  const shareByDeployment = new Map<string, number>();
  for (const member of members) {
    const control = asset.controls.find((candidate) => candidate.controlKey === member.pathKey);
    if (
      control === undefined ||
      !isKnownRequired(control.status) ||
      control.scope !== "deployment" ||
      control.economicLossScope !== "deployment" ||
      control.claimImpairment === "unknown" ||
      control.deploymentKey.startsWith("asset:")
    ) {
      return globalClaim();
    }
    const deploymentKey = control.deploymentKey;
    const separatorIndex = deploymentKey.indexOf(":");
    if (separatorIndex <= 0) return globalClaim();
    const chainKey = deploymentKey.slice(0, separatorIndex);
    const chainId = resolveChainId(chainKey) ?? chainKey.toLowerCase();
    const materialShare = control.materialSupplyShare ?? supplyExposure.shareBySlug.get(chainId) ?? null;
    if (materialShare === null) return globalClaim();
    const previous = shareByDeployment.get(deploymentKey);
    if (previous !== undefined && !sharesReconcile(previous, materialShare)) return globalClaim();
    shareByDeployment.set(deploymentKey, materialShare);
  }

  const materialShare = [...shareByDeployment.values()].reduce((sum, share) => sum + share, 0);
  if (materialShare > 1 + SHARE_RECONCILIATION_TOLERANCE) return globalClaim();
  return {
    economicLossScope: "deployment",
    deploymentKeys: [...shareByDeployment.keys()].sort(compareText),
    materialShare: clampShare(materialShare),
  };
}

function commonModeMemberStatus(
  member: V9CommonModeMember,
  assetsById: ReadonlyMap<string, V9PlanningFacts>,
): V9FactStatusV2 | null {
  const asset = assetsById.get(member.assetId);
  if (!asset) return null;
  if (member.owner === "backing") {
    if (member.pathKey === "custody-profile") return asset.custodyFailureDomains?.status ?? null;
    const exposure = asset.reserveExposures.find((candidate) => candidate.exposureKey === member.pathKey);
    return exposure?.status ?? null;
  }
  if (member.owner === "exit") {
    const route = asset.exitRoutes.find((candidate) => candidate.routeKey === member.pathKey);
    return route?.status ?? null;
  }
  if (member.owner === "control") {
    if (member.pathKey === "economic-control:oracle") return asset.oracle.status;
    const control = asset.controls.find((candidate) => candidate.controlKey === member.pathKey);
    return control?.status ?? null;
  }
  if (member.owner === "dependency") {
    return (
      asset.dependencies.edges.some((edge) => edge.edgeKey === member.pathKey)
        ? asset.dependencies.status
        : null
    );
  }
  if (member.owner === "peg") return asset.peg.status;
  return asset.supply.status;
}

function isKnownCommonModeMember(
  member: V9CommonModeMember,
  assetsById: ReadonlyMap<string, V9PlanningFacts>,
): boolean {
  const status = commonModeMemberStatus(member, assetsById);
  return status !== null && isKnownRequired(status);
}

function isBoundedUnknownCommonModeMember(
  member: V9CommonModeMember,
  assetsById: ReadonlyMap<string, V9PlanningFacts>,
): boolean {
  const status = commonModeMemberStatus(member, assetsById);
  return status !== null &&
    status.applicability.state === "required" &&
    status.observationState === "bounded-unknown";
}

function sharesReconcile(left: number, right: number): boolean {
  return Math.abs(left - right) <= SHARE_RECONCILIATION_TOLERANCE;
}

function bridgeSupplyIsConsistent(supply: V9AssetFactsBase["supply"]): boolean {
  const circulatingUsd = supply.circulatingUsd;
  if (!isKnownRequired(supply.status) || circulatingUsd === null) return false;
  const { selectedRouteSupplyShare, unknownRouteSupplyShare, unreviewedRouteSupplyShare } = supply;
  if (selectedRouteSupplyShare === null || unknownRouteSupplyShare === null || unreviewedRouteSupplyShare === null) {
    return false;
  }
  const expectedTotalShare = circulatingUsd > 0 ? 1 : 0;
  if (
    !sharesReconcile(
      selectedRouteSupplyShare + unknownRouteSupplyShare + unreviewedRouteSupplyShare,
      expectedTotalShare,
    )
  ) {
    return false;
  }
  const reviewedRowShare = supply.selectedBridgeRoutes
    .filter((route) => route.reviewState === "selected-reviewed")
    .reduce((sum, route) => sum + route.supplyShare, 0);
  const unresolvedRowShare = supply.selectedBridgeRoutes
    .filter((route) => route.reviewState === "selected-unresolved")
    .reduce((sum, route) => sum + route.supplyShare, 0);
  const unmatchedRowShare = supply.selectedBridgeRoutes
    .filter((route) => route.reviewState === "unmatched")
    .reduce((sum, route) => sum + route.supplyShare, 0);
  const carriesExplicitUnmatchedRows = supply.selectedBridgeRoutes.some((route) => route.reviewState === "unmatched");
  if (
    !sharesReconcile(reviewedRowShare, selectedRouteSupplyShare) ||
    !sharesReconcile(unresolvedRowShare, unreviewedRouteSupplyShare) ||
    (carriesExplicitUnmatchedRows && !sharesReconcile(unmatchedRowShare, unknownRouteSupplyShare))
  ) {
    return false;
  }
  return supply.selectedBridgeRoutes.every((route) => {
    if (circulatingUsd === 0) {
      return route.supplyUsd <= 0.01 && route.supplyShare <= SHARE_RECONCILIATION_TOLERANCE;
    }
    return sharesReconcile(route.supplyUsd / circulatingUsd, route.supplyShare);
  });
}

function summarizeBridgeDomainExposure(
  asset: V9PlanningFacts,
  representationGroupMaterialShareThreshold: number,
): ReadonlyMap<string, V9BridgeDomainExposure> {
  const controlsByKey = new Map(asset.controls.map((control) => [control.controlKey, control]));
  const selectedByDeployment = new Map(
    asset.supply.selectedBridgeRoutes.map((route) => [route.deploymentRouteKey, route]),
  );
  const lowerByDomain = new Map<string, number>();
  const holdingsByDomain = new Map<string, NonNullable<V9StructuralSignal["holdingSlices"]>>();
  const boundedByDomain = new Map<string, Map<string, number>>();
  const retiredByDomain = new Map<string, Set<string>>();
  const anyLapse = hasLapsedV9BridgeReview(asset.bridge);
  const count = (key: string, selected: V9PlanningFacts["supply"]["selectedBridgeRoutes"][number], share: number) => {
    lowerByDomain.set(key, (lowerByDomain.get(key) ?? 0) + share);
    const row = selected.deploymentRouteKey;
    // Only a lapsed route counts here without a reviewed row. Other networks still hold that row as unresolved.
    const retired = selected.reviewState !== "selected-reviewed";
    if (retired) retiredByDomain.set(key, (retiredByDomain.get(key) ?? new Set<string>()).add(row));
    if (share === 0) return;
    if (selected.evidenceKind === "upper-bound") {
      const bounded = boundedByDomain.get(key) ?? new Map<string, number>();
      boundedByDomain.set(key, bounded.set(row, Math.max(bounded.get(row) ?? 0, share)));
      return;
    }
    holdingsByDomain.set(key, [...(holdingsByDomain.get(key) ?? []), { key: retired ? lapsedV9HoldingKey(row) : row, share }]);
  };
  const tiersByDomain = new Map<string, Set<V9BridgeRouteTier>>();
  const validJoinedDeployments = new Set<string>();
  const lapsedBridgeDeployments = new Set<string>();
  const attributedLapsedDeployments = new Set<string>();
  const joinedDomainDeployments = new Set<string>();
  const reviewedNativeRails = new Set<string>();
  const unresolvedDomains = new Set<string>();
  // Domains and joins that were open before any review lapsed.
  const openDomains = new Set<string>();
  const openedByLapse = new Set<string>();
  const supplyBridgeDomainKeys: ReadonlySet<string> = new Set(
    asset.supply.failureDomains.filter((domain) => domain.kind === "bridge-route").map(domainKey),
  );
  const domainKeys = new Set(supplyBridgeDomainKeys);
  // A reviewed coin with native routes only has no bridge claim, but its native chains can still carry a shared rail.
  const bridgeReviewKnown = isKnownRequired(asset.bridge.status) ||
    (asset.bridge.status.applicability.state === "not-applicable" && asset.bridge.status.observationState === "known");
  const supplyConsistent = bridgeSupplyIsConsistent(asset.supply);
  let unresolvedJoin = !bridgeReviewKnown || !supplyConsistent;
  let openJoin = !supplyConsistent;

  for (const review of asset.bridge.routes) {
    const control = controlsByKey.get(review.controlKey);
    if (!control) {
      unresolvedJoin = openJoin = true;
      continue;
    }
    if (review.lapsedReview === true) lapsedBridgeDeployments.add(control.deploymentKey);
    const bridgeDomains = control.failureDomains.filter((domain) => domain.kind === "bridge-route");
    if (bridgeDomains.length === 0) {
      unresolvedJoin = openJoin = true;
      continue;
    }
    if (review.lapsedReview === true) attributedLapsedDeployments.add(control.deploymentKey);
    if (control.scope === "global") {
      reviewedNativeRails.add(control.controlKey);
      continue;
    }
    const selected = selectedByDeployment.get(control.deploymentKey);
    const boundedRepresentationGroupMechanism =
      isV9RepresentationGroupRoute(control.deploymentKey) &&
      control.status.applicability.state === "required" &&
      control.status.observationState === "bounded-unknown" &&
      // Pooled groups stay bounded-unknown on unreviewed custody/incidents even
      // after every member signing model is researched; accept any non-null authority.
      control.authorityKnown &&
      control.capSemanticsKind !== "unknown" &&
      control.claimImpairment !== "unknown" &&
      control.economicLossScope === "deployment" &&
      control.materialSupplyShare !== null &&
      control.materialSupplyShare <
        representationGroupMaterialShareThreshold;
    // A missing incident clearance does not change which supply this route carries.
    const validControl =
      (isKnownRequired(control.status) ||
        control.incidentOnlyGap ||
        boundedRepresentationGroupMechanism) &&
      control.controlKind === "bridge" &&
      control.capabilities.includes("bridge-mint");
    const knownZeroExposure =
      bridgeReviewKnown &&
      supplyConsistent &&
      validControl &&
      selected === undefined &&
      control.materialSupplyShare === 0;
    const materialShareConsistent =
      selected !== undefined &&
      control.materialSupplyShare !== null &&
      sharesReconcile(control.materialSupplyShare, selected.supplyShare);
    const validJoin =
      bridgeReviewKnown &&
      supplyConsistent &&
      validControl &&
      selected?.reviewState === "selected-reviewed" &&
      materialShareConsistent;
    if (validJoin) validJoinedDeployments.add(control.deploymentKey);
    // The lapse alone opens a join whose supply share is still exact.
    if (anyLapse && (materialShareConsistent || (selected === undefined && control.materialSupplyShare === 0)) &&
      (review.lapsedReview === true ||
        (validControl && (selected === undefined || selected.reviewState === "selected-reviewed")))) {
      openedByLapse.add(control.deploymentKey);
    }
    for (const domain of bridgeDomains) {
      const key = domainKey(domain);
      domainKeys.add(key);
      if (knownZeroExposure) continue;
      if (!validJoin) {
        unresolvedDomains.add(key);
        if (!openedByLapse.has(control.deploymentKey)) openDomains.add(key);
        // The chain's supply is known, so an open, lapsed or retired review does not make its share smaller.
        if (selected === undefined || (selected.reviewState !== "selected-reviewed" && review.lapsedReview !== true)) continue;
      }
      const tiers = tiersByDomain.get(key) ?? new Set<V9BridgeRouteTier>();
      tiers.add(review.tier);
      tiersByDomain.set(key, tiers);
      const joinedDomainDeployment = `${key}\u0000${control.deploymentKey}`;
      if (!joinedDomainDeployments.has(joinedDomainDeployment)) {
        count(key, selected, countedBridgeShare(
          control.bridgeReach?.find((reach) => reach.key === domain.key), selected.supplyShare));
        joinedDomainDeployments.add(joinedDomainDeployment);
      }
    }
  }

  // A bridge that mints or releases on a native chain reaches the supply there,
  // whatever is still open in its control review. A native chain without its own
  // supply row stays in the unattributed pool below.
  const backingByDomain = new Map(lowerByDomain);
  for (const control of asset.controls) {
    if (control.controlKind !== "bridge" || control.scope !== "global") continue;
    const selected = selectedByDeployment.get(control.deploymentKey);
    for (const domain of control.failureDomains) {
      if (domain.kind !== "bridge-route") continue;
      const reach = control.bridgeReach?.find((candidate) => candidate.key === domain.key);
      if (!reach && (control.bridgeReach || !reviewedNativeRails.has(control.controlKey))) continue;
      const key = domainKey(domain);
      domainKeys.add(key);
      if (selected?.reviewState !== "selected-reviewed") continue;
      const backing = backingByDomain.get(key) ?? 0;
      count(key, selected, countedBridgeShare(reach, selected.supplyShare, backing));
      if (reach) backingByDomain.set(key, Math.max(0, backing - reach.releaseShare));
    }
  }

  for (const route of asset.supply.selectedBridgeRoutes) {
    const isLapsedRoute = lapsedBridgeDeployments.has(route.deploymentRouteKey);
    if (
      (route.reviewState !== "selected-reviewed" && !isLapsedRoute) ||
      route.reviewedRouteKind === "native" ||
      validJoinedDeployments.has(route.deploymentRouteKey)
    ) {
      continue;
    }
    const attributableDomain = `bridge-route:${route.deploymentRouteKey}`;
    if (supplyBridgeDomainKeys.has(attributableDomain)) {
      unresolvedDomains.add(attributableDomain);
      if (!openedByLapse.has(route.deploymentRouteKey)) openDomains.add(attributableDomain);
    } else if (!attributedLapsedDeployments.has(route.deploymentRouteKey)) {
      // A lapsed route is unresolved only for the shared domains it names, handled above.
      unresolvedJoin = true;
      if (!openedByLapse.has(route.deploymentRouteKey)) openJoin = true;
    }
  }
  const unresolvedShare = supplyConsistent
    ? clampShare(asset.supply.unreviewedRouteSupplyShare! + asset.supply.unknownRouteSupplyShare!)
    : 1;
  const unlocatedRow = unlocatedV9SupplyRow(asset.supply.selectedBridgeRoutes);
  const unresolvedRows = asset.supply.selectedBridgeRoutes.filter((row) =>
    row.reviewState !== "selected-reviewed" && row !== unlocatedRow);

  return new Map(
    [...domainKeys].sort(compareText).map((key) => {
      const lower = clampShare(lowerByDomain.get(key) ?? 0);
      const complete = !unresolvedJoin && !unresolvedDomains.has(key);
      const upper = complete ? clampShare(lower + unresolvedShare) : 1;
      // A lapse must not drop the unresolved rows that the network could reach before it.
      const reachesUnresolved = complete || (anyLapse && !openJoin && !openDomains.has(key));
      const isCounted = (row: { deploymentRouteKey: string }) => retiredByDomain.get(key)?.has(row.deploymentRouteKey) === true;
      return [
        key,
        {
          shareBounds: { lower, upper },
          unlocatedShare: !complete && reachesUnresolved
            ? Math.max(0, unresolvedRows.filter(isCounted).reduce((left, row) => left - row.supplyShare, unresolvedShare))
            : unlocatedRow?.supplyShare ?? 0,
          holdingSlices: holdingsByDomain.get(key),
          ...(anyLapse && { boundedRows: [
            ...[...(boundedByDomain.get(key) ?? [])].map(([row, share]) => ({ key: row, share })),
            ...(reachesUnresolved ? unresolvedRows.filter((row) => !isCounted(row))
              .map((row) => ({ key: row.deploymentRouteKey, share: row.supplyShare })) : []),
          ] }),
          reviewedTiers: [...(tiersByDomain.get(key) ?? [])].sort(compareText),
          reviewedTiersComplete: complete,
        },
      ] as const;
    }),
  );
}

function buildCommonModeContext(
  asset: V9PlanningFacts | undefined,
  envelope: V9ValidatedPolicyEnvelope,
): V9CommonModeContext {
  // A missing asset fact fails closed: no attributed share, no reviewed tiers.
  if (!asset) {
    return {
      supplyExposure: {
        shareBySlug: new Map<string, number>(),
        unattributedShare: 1,
        unmatchedChainLabelPoolShare: 0,
        complete: false,
      },
      dexExposureByDomain: new Map<string, V9ConservativeShareBounds>(),
      bridgeExposureByDomain: new Map<string, V9BridgeDomainExposure>(),
    };
  }
  return {
    supplyExposure: summarizeSupplyChainExposure(asset.supply),
    dexExposureByDomain: asset.dexExposureByDomain,
    bridgeExposureByDomain: summarizeBridgeDomainExposure(
      asset,
      Math.min(
        envelope.policy.semantic.materiality
          .deploymentMaterialSharePct / 100,
        envelope.policy.semantic.materiality
          .commonModeShareThreshold,
      ),
    ),
  };
}

/**
 * Grades proportional common-mode domains from reviewed asset-local exposure.
 * Only authored chain-maturity failures can charge chain exposure. Mature and
 * unresolved chains are diagnostic. Other chargeable domains below 10% are
 * diagnostic, 10%-<25% moderate, and >=25% or unknown high. Control domains
 * require proved deployment reach and liability share.
 */
function venueFamilyKey(key: string): string {
  return key.toLowerCase().replace(/-v\d+$/u, "");
}

function proportionalCommonModeSeverity(
  share: number | null,
  mature: boolean,
  materiality: V9ValidatedPolicyEnvelope["policy"]["semantic"]["materiality"],
): V9Severity {
  if (mature) return "low";
  const high = materiality.commonModeSignal.severity;
  if (share === null) return high;
  if (!isV9MaterialShare(share, materiality.commonModeShareThreshold)) return "low";
  return isV9MaterialShare(share, materiality.commonModeHighShareThreshold) ? high : "moderate";
}

export function deploymentControlDomainSeverity(
  assessment: V9ControlDomainScopeAssessment,
  materiality: V9ValidatedPolicyEnvelope["policy"]["semantic"]["materiality"],
): V9Severity {
  if (assessment.economicLossScope !== "deployment" || assessment.materialShare === null) {
    return materiality.commonModeSignal.severity;
  }
  return proportionalCommonModeSeverity(assessment.materialShare, false, materiality);
}

interface V9CommonModeShareInfo {
  share: number | null;
  mature: boolean;
  chainMaturityUnresolved?: boolean;
  partlyUnresolved?: boolean;
}

function commonModeHoldings(
  asset: V9PlanningFacts | undefined,
  domain: V9FailureDomainRef,
  context: V9CommonModeContext,
  deploymentKeys: readonly string[],
  share: number,
) {
  if (!asset) return [];
  if (domain.kind === "bridge-route") {
    const exposure = context.bridgeExposureByDomain.get(domainKey(domain));
    const named = exposure?.holdingSlices ?? [];
    if (!exposure?.boundedRows) return named;
    const unlocatedRowShare = unlocatedV9SupplyRow(asset.supply.selectedBridgeRoutes)?.supplyShare ?? 0;
    return [...named, ...boundedHoldingSlices(exposure.boundedRows,
      named.reduce((left, slice) => left - slice.share, share - unlocatedRowShare))];
  }
  const lapsed = hasLapsedV9BridgeReview(asset.bridge);
  if (domain.kind !== "chain") return controlHoldingSlices(asset, deploymentKeys, share, lapsed);
  const chain = resolveChainId(domain.key) ?? domain.key.toLowerCase();
  // A conservative unattributed addon is not a measured holding on this chain.
  const chainShare = context.supplyExposure.shareBySlug.get(chain) ?? 0;
  const slices = deploymentHoldingSlices(asset, (row) =>
    resolveChainId(row.deploymentRouteKey.split(":")[0]!) === chain, chainShare);
  let remainder = chainShare - slices.reduce((sum, slice) => sum + slice.share, 0);
  if (lapsed) {
    const rows = chainRemainderSlices(asset, chain, slices, remainder);
    slices.push(...rows);
    remainder -= rows.reduce((sum, slice) => sum + slice.share, 0);
  }
  if (remainder > 0) slices.push({ key: `chain-remainder:${chain}`, share: remainder });
  return slices;
}

// Factored out of commonModeSignalSeverity so the reason-text builder in
// commonModeSignalsByAsset can render the same measured share it graded
// against, instead of re-deriving it. Returns null for domain kinds that
// carry no proportional share (reserve-issuer and the fail-closed defaults).
function commonModeShareForDomain(
  failureDomain: V9FailureDomainRef,
  context: V9CommonModeContext,
  materiality: V9ValidatedPolicyEnvelope["policy"]["semantic"]["materiality"],
  chainReviews: ReadonlyMap<string, ResolvedChainMaturityReview>,
): V9CommonModeShareInfo | null {
  switch (failureDomain.kind) {
    case "chain": {
      const chainId = resolveChainId(failureDomain.key) ?? failureDomain.key.toLowerCase();
      // A pooled destination distribution below the common-mode floor is
      // bounded by its exact aggregate share. This covers both unresolved raw
      // provider labels and reviewed representation groups; at or above the
      // floor the full unattributed share remains fail-closed.
      const poolShare = context.supplyExposure.unmatchedChainLabelPoolShare;
      const unattributedAddon =
        poolShare < materiality.commonModeShareThreshold
          ? clampShare(context.supplyExposure.unattributedShare - poolShare)
          : context.supplyExposure.unattributedShare;
      const share = context.supplyExposure.complete
        ? clampShare((context.supplyExposure.shareBySlug.get(chainId) ?? 0) + unattributedAddon)
        : null;
      const review = chainReviews.get(chainId);
      const reviewAvailable = review !== undefined &&
        review.evaluationClockSec >= Date.parse(`${review.reviewedAt}T00:00:00.000Z`) / 1000 + 86400;
      // A failed gate is authored adverse evidence; citation demotion, pending
      // research and absent reviews are not findings about chain risk.
      const authoredFailure = reviewAvailable && review.state === "failed";
      const mature = reviewAvailable && review.state === "admitted";
      return { share, mature, chainMaturityUnresolved: !authoredFailure && !mature };
    }
    case "dex-protocol":
      return {
        share: context.dexExposureByDomain.get(domainKey(failureDomain))?.upper ?? null,
        // Measured-execution routes carry versioned protocol keys
        // ("uniswap-v3", "pancakeswap-v3"); venue maturity is a property of
        // the venue family, so membership is tested on the version-stripped
        // family key.
        mature: materiality.matureVenues.includes(venueFamilyKey(failureDomain.key)),
      };
    case "bridge-route": {
      const exposure = context.bridgeExposureByDomain.get(domainKey(failureDomain));
      if (!exposure) return { share: null, mature: false };
      if (exposure.reviewedTiersComplete) return { share: exposure.shareBounds.upper, mature: false };
      // An open question on one copy leaves the known share of the network in place.
      const known = clampShare(exposure.shareBounds.lower + exposure.unlocatedShare);
      return isV9MaterialShare(known, materiality.commonModeShareThreshold)
        ? { share: known, mature: false, partlyUnresolved: true }
        : { share: null, mature: false };
    }
    default:
      return null;
  }
}

export function commonModeSignalSeverity(
  failureDomain: V9FailureDomainRef,
  context: V9CommonModeContext,
  materiality: V9ValidatedPolicyEnvelope["policy"]["semantic"]["materiality"],
  chainReviews: ReadonlyMap<string, ResolvedChainMaturityReview>,
): V9Severity {
  if (
    failureDomain.kind === "reserve-issuer" ||
    failureDomain.kind === "reserve-custodian" ||
    failureDomain.kind === "oracle-feed"
  ) {
    // Single-obligor exposure is already priced by backing concentration;
    // reserve-custodian and oracle-feed common modes stay diagnostic-only
    // to avoid double-counting or mass-capping shared institutional rails.
    return "low";
  }
  const shareInfo = commonModeShareForDomain(failureDomain, context, materiality, chainReviews);
  if (!shareInfo) return materiality.commonModeSignal.severity;
  if (shareInfo.chainMaturityUnresolved) return "low";
  return proportionalCommonModeSeverity(shareInfo.share, shareInfo.mature, materiality);
}

// Renders a materiality share as a percentage string for reason text, e.g.
// 0.1083 -> "10.8%", 0.25 -> "25%".
function formatCommonModeSharePct(share: number): string {
  const rounded = Math.round(share * 1000) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

function commonModeEconomicScope(
  kind: V9FailureDomainRef["kind"],
): NonNullable<V9StructuralSignal["economicLossScope"]> {
  if (kind === "dex-protocol") return "access-only";
  if (kind === "chain" || kind === "bridge-route") return "deployment";
  if (kind === "reserve-issuer" || kind === "reserve-custodian") return "reserve-claim";
  return "global-claim";
}

function commonModeReasonQualifier(
  kind: V9FailureDomainRef["kind"],
  severity: V9Severity,
  materiality: V9ValidatedPolicyEnvelope["policy"]["semantic"]["materiality"],
  shareUnavailable: boolean,
): string {
  const lowPct = formatCommonModeSharePct(materiality.commonModeShareThreshold);
  const highPct = formatCommonModeSharePct(materiality.commonModeHighShareThreshold);
  if (kind === "chain") {
    if (severity === "low")
      return `reviewed mature chain or conservative exposure upper bound below ${lowPct}, diagnostic only`;
    if (severity === "moderate") return `conservative non-mature exposure upper bound from ${lowPct} to below ${highPct}`;
    // The unavailable disjunction only applies to the fail-closed case (no
    // reviewed chain inventory); a measured share at or above the high
    // threshold states its own bound instead of reusing that phrasing.
    return shareUnavailable
      ? "chain inventory unavailable, treated at the high-severity floor"
      : `conservative exposure upper bound at or above ${highPct}`;
  }
  if (kind === "dex-protocol") {
    if (severity === "low") return `reviewed mature venue or proven exposure below ${lowPct}, diagnostic only`;
    if (severity === "moderate") return `reviewed non-mature exposure from ${lowPct} to below ${highPct}`;
    return shareUnavailable ? "unknown venue concentration" : `exposure at or above ${highPct}`;
  }
  if (kind === "bridge-route") {
    if (severity === "low") return `proven exposure below ${lowPct}, diagnostic only`;
    if (severity === "moderate") return `reviewed exposure from ${lowPct} to below ${highPct}`;
    return shareUnavailable ? "unknown/unattributed bridge exposure" : `exposure at or above ${highPct}`;
  }
  if (kind === "reserve-issuer") {
    return "single-obligor exposure priced in backing, diagnostic only";
  }
  if (kind === "reserve-custodian") {
    return "shared reserve custodian, diagnostic only";
  }
  if (kind === "oracle-feed") {
    return "shared oracle feed, diagnostic only";
  }
  if (kind === "mint-control" || kind === "upgrade-control") {
    if (severity === "low") return `proven deployment exposure below ${lowPct}, diagnostic only`;
    if (severity === "moderate") return `proven deployment exposure from ${lowPct} to below ${highPct}`;
    return shareUnavailable ? "control reach or deployment exposure unresolved" : `deployment exposure at or above ${highPct}`;
  }
  return severity === "high" ? "shared critical control identity" : "diagnostic";
}

export function commonModeSignalsByAsset(
  plan: Readonly<V9DependencyEvaluationPlan>,
  envelope: V9ValidatedPolicyEnvelope,
  assetsById: ReadonlyMap<string, V9PlanningFacts>,
): Map<string, readonly V9StructuralSignal[]> {
  const materiality = envelope.policy.semantic.materiality;
  const chainReviews = new Map(
    resolveChainMaturityAdmissionsAt(resolveV9PolicyChainMaturityIdentity(envelope).evaluationClockSec)
      .reviews.map((review) => [review.chainSlug, review]),
  );
  const contextByAsset = new Map<string, V9CommonModeContext>();
  const contextFor = (assetId: string): V9CommonModeContext => {
    const cached = contextByAsset.get(assetId);
    if (cached) return cached;
    const context = buildCommonModeContext(assetsById.get(assetId), envelope);
    contextByAsset.set(assetId, context);
    return context;
  };
  const roleScopedDependencyPaths = new Set(
    [...plan.exitPaths, ...plan.controlPaths, ...plan.oracleNavPaths].map(
      (path) => `${path.assetId}\u0000${path.edgeKey}`,
    ),
  );
  const signals = new Map<string, V9StructuralSignal[]>();
  for (const group of plan.commonModeGroups) {
    const unpricedMembers = group.members.filter(
      (member) =>
        member.owner !== "dependency" ||
        !roleScopedDependencyPaths.has(`${member.assetId}\u0000${member.pathKey}`),
    );
    const effectiveMembers =
      group.failureDomain.kind === "dex-protocol"
        ? unpricedMembers.filter((member) => {
            if (member.owner !== "exit") return false;
            const route = assetsById
              .get(member.assetId)
              ?.exitRoutes.find((candidate) => candidate.routeKey === member.pathKey);
            return (
              route?.lane === "dex" &&
              isKnownRequired(route.status) &&
              route.scoreEligible &&
              route.coverageClass !== "diagnostic" &&
              route.failureDomains.some((domain) => domainKey(domain) === domainKey(group.failureDomain))
            );
          })
        : unpricedMembers;
    const assetIds = uniqueSorted(effectiveMembers.map((member) => member.assetId));
    // Root-liability collapse is a control-census rule: a wrapper must not make
    // its own parent look like a second independent asset sharing one mint or
    // upgrade authority. Other common modes (DEX, bridge, chain, reserve,
    // oracle) count distinct affected assets/paths; collapsing them erased real
    // shared-resource signals and was broader than the approved methodology.
    const controlCensus =
      group.failureDomain.kind === "mint-control" ||
      group.failureDomain.kind === "upgrade-control";
    const censusAssetIds = controlCensus
      ? distinctV9RootLiabilityIds(assetIds, plan.serialPaths)
      : assetIds;
    if (
      censusAssetIds.length < materiality.commonControlMinAssets ||
      effectiveMembers.length < materiality.commonControlMinPaths
    ) {
      continue;
    }
    const key = domainKey(group.failureDomain);
    const mintControlAssessment = (() => {
      // D2 (mint-control) extended by D15 (2026-07-18) to upgrade-control:
      // an issuer's own controller shared across its own products is the
      // issuer itself, not an external dependency. Cross-issuer and
      // unresolved-identity groups still fail closed in
      // resolveV9MintControlGroupSeverity.
      if (group.failureDomain.kind !== "mint-control" && group.failureDomain.kind !== "upgrade-control") return null;
      const members = assetIds.map((assetId) => {
        const assetMembers = effectiveMembers.filter((member) => member.assetId === assetId);
        return {
          assetId,
          pathKey: assetMembers[0]?.pathKey ?? key,
          assetIssuerKey: assetsById.get(assetId)?.assetIssuerKey ?? null,
        };
      });
      let controllerAssetId: string | null = null;
      let controllerAttributionComplete = effectiveMembers.length > 0;
      for (const member of effectiveMembers) {
        const attributedControllerAssetId =
          member.owner === "control"
            ? (assetsById
                .get(member.assetId)
                ?.controls.find((control) => control.controlKey === member.pathKey)
                ?.controllerAssetId ?? null)
            : null;
        if (
          attributedControllerAssetId === null ||
          (controllerAssetId !== null && controllerAssetId !== attributedControllerAssetId)
        ) {
          controllerAttributionComplete = false;
          break;
        }
        controllerAssetId = attributedControllerAssetId;
      }
      // Attribution is usable only when every path names the same controller
      // owner. Retained facts without that field preserve the prior fail-closed
      // member-issuer proxy.
      if (!controllerAttributionComplete) controllerAssetId = null;
      const controllerIssuerKey =
        controllerAssetId === null
          ? (members[0]?.assetIssuerKey ?? null)
          : (assetsById.get(controllerAssetId)?.assetIssuerKey ?? null);
      return {
        controllerAssetId,
        severity: resolveV9MintControlGroupSeverity({
          controllerIssuerKey,
          members,
        }),
        identitiesKnown:
          controllerIssuerKey !== null &&
          members.every((member) => member.assetIssuerKey !== null),
      };
    })();
    const mintControlSeverity = mintControlAssessment?.severity ?? null;
    const boundedUnknownMemberCount = effectiveMembers.filter((member) =>
      isBoundedUnknownCommonModeMember(member, assetsById),
    ).length;
    const groupHasBoundedUnknownMember = boundedUnknownMemberCount > 0;
    const controlAssetDomainId = v9ControlAssetDomainId(group.failureDomain);
    for (const assetId of assetIds) {
      const ownMembers = effectiveMembers.filter((member) => member.assetId === assetId);
      const ownMemberFactsKnown = ownMembers.every((member) =>
        isKnownCommonModeMember(member, assetsById),
      );
      const ownMemberFactsReviewed = ownMembers.every(
        (member) =>
          isKnownCommonModeMember(member, assetsById) ||
          isBoundedUnknownCommonModeMember(member, assetsById),
      );
      const parentControlled = isV9ParentControlledCommonModeMember(assetId, controlAssetDomainId, plan.serialPaths);
      const controllerOwned = isV9ControllerOwnedCommonModeMember(
        assetId,
        mintControlAssessment?.controllerAssetId ?? null,
        plan.serialPaths,
      );
      const context = contextFor(assetId);
      const controlDomainScope = assessV9ControlDomainScope(
        group.failureDomain,
        ownMembers,
        assetsById.get(assetId),
        context.supplyExposure,
      );
      const localControlShare =
        controlDomainScope.economicLossScope === "deployment"
          ? controlDomainScope.materialShare
          : null;
      const sameIssuerControl = mintControlSeverity === "low";
      const severity = parentControlled || controllerOwned || sameIssuerControl
        ? "low"
        : localControlShare !== null
          ? deploymentControlDomainSeverity(controlDomainScope, materiality)
          : (mintControlSeverity ?? commonModeSignalSeverity(group.failureDomain, context, materiality, chainReviews));
      // Proportional chain, DEX, bridge, and proven deployment-local control
      // domains carry a per-asset measured share. All unresolved control scope
      // keeps the existing group-first, fail-closed phrasing below.
      const shareInfo: V9CommonModeShareInfo | null =
        parentControlled || controllerOwned || sameIssuerControl
          ? null
          : localControlShare !== null
            ? { share: localControlShare, mature: false }
            : commonModeShareForDomain(group.failureDomain, context, materiality, chainReviews);
      const shareUnavailable = severity === "high" && shareInfo !== null && shareInfo.share === null;
      const qualifier = parentControlled || controllerOwned
        ? assetId === mintControlAssessment?.controllerAssetId
          ? "own controller, downstream reuse creates no reverse dependency, diagnostic only"
          : "own required parent's controller, priced by the parent cap, diagnostic only"
        : sameIssuerControl
          ? "same-issuer controller, diagnostic only"
          : shareInfo?.chainMaturityUnresolved
            ? "chain maturity unresolved (pending, unreviewed or unavailable supporting citations); no authored failure, no chain charge applied"
            : localControlShare !== null
              ? commonModeReasonQualifier(group.failureDomain.kind, severity, materiality, false)
              : commonModeReasonQualifier(group.failureDomain.kind, severity, materiality, shareUnavailable);
      // A measured asset-local exposure owns its reason. Cohort counts and
      // peer evidence quality must not alter it when another asset is quarantined.
      const ownShare = shareInfo !== null && (severity !== "low" || shareInfo.chainMaturityUnresolved)
        ? shareInfo.share : null;
      // Evidence ownership is local to the receiving asset. A reviewed
      // bounded-unknown member is still adverse — an unverified critical
      // control cannot make a shared failure domain safer — while a truly
      // missing/stale/unresolved member remains integration-owned.
      const responsibility: V9EvidenceResponsibility =
        shareInfo?.chainMaturityUnresolved
          ? "unresearched"
          : shareInfo !== null
            ? shareInfo.share === null
              ? "integration-missing"
              : "measured-adverse"
            : ownMemberFactsReviewed &&
                (mintControlAssessment === null || mintControlAssessment.identitiesKnown)
              ? "measured-adverse"
              : "integration-missing";
      const economicLossScope = controlDomainScope.economicLossScope === "deployment"
        ? "deployment" : commonModeEconomicScope(group.failureDomain.kind);
      const localDeploymentKeys = controlDomainScope.deploymentKeys;
      const holdingSlices = economicLossScope === "deployment" && ownShare !== null
        ? commonModeHoldings(assetsById.get(assetId), group.failureDomain, context, localDeploymentKeys, ownShare)
        : undefined;
      const located = holdingSlices?.reduce((sum, slice) => isBoundedV9HoldingKey(slice.key) ? sum : sum + slice.share, 0) ?? 0;
      // Bridge domains share the unresolved route pool. Chains independently
      // share the unattributed chain pool. Each event retains its domain key.
      const pooled = (group.failureDomain.kind === "bridge-route" || group.failureDomain.kind === "chain") &&
        ownShare !== null && unlocatedV9ExposureShare(ownShare, located) > 0;
      // The score prices supply without a chain row once, on this slice.
      const unlocated = pooled ? unlocatedV9SupplyRow(assetsById.get(assetId)!.supply.selectedBridgeRoutes) : undefined;
      const pricedSlices = unlocated && holdingSlices
        ? [...holdingSlices, { key: unlocated.deploymentRouteKey, share: unlocated.supplyShare }] : holdingSlices;
      let reason: string;
      if (pooled) {
        const measured = located > 0 ? `${formatCommonModeSharePct(located)} measured` : "Share unmeasured";
        reason = `${measured} at ${key}, ${formatCommonModeSharePct(ownShare)} upper bound including unattributed supply.`;
        if (shareInfo?.chainMaturityUnresolved) reason += ` ${qualifier}.`;
      } else if (ownShare !== null) {
        reason = `This asset's own reviewed share is ${formatCommonModeSharePct(ownShare)} at ${key}, ${qualifier}.`;
        if (shareInfo?.partlyUnresolved) reason += " The rest is unresolved.";
      } else {
        const groupClause = controlCensus
          ? `${effectiveMembers.length} reviewed paths across ${censusAssetIds.length} independent root liabilities share ${key}`
          : `${effectiveMembers.length} reviewed paths across ${censusAssetIds.length} assets share ${key}`;
        const memberQualityClause = groupHasBoundedUnknownMember
          ? `; ${boundedUnknownMemberCount} shared member${boundedUnknownMemberCount === 1 ? " remains" : "s remain"} unresolved`
          : "";
        reason = `${groupClause}${memberQualityClause}, ${qualifier}.`;
      }
      const signal: V9StructuralSignal = {
        ...materiality.commonModeSignal,
        severity,
        reason,
        ...(shareInfo?.share === null || shareInfo === null
          ? {}
          : {
              materialSharePct: v9StructuralSignalSharePct(
                assetId,
                "structuralSignals[*].materialSharePct",
                shareInfo.share,
              ),
            }),
        economicLossScope,
        ...(economicLossScope === "deployment"
          ? {
              exposureKey: pooled
                ? `common-mode-pool:${assetId}:${group.failureDomain.kind}`
                : localDeploymentKeys.length === 0
                  ? `common-mode-slice:${assetId}:${key}`
                  : deploymentExposureKey(localDeploymentKeys),
              riskEventKey: deploymentRiskEventKey("common-mode", [key]),
              ...(severity !== "low" && pricedSlices && { holdingSlices: pricedSlices }),
            }
          : {}),
        recoveryPath:
          group.failureDomain.kind === "dex-protocol"
            ? "market-substitution"
            : economicLossScope === "deployment"
              ? "deployment-migration"
              : group.failureDomain.kind === "reserve-issuer" || group.failureDomain.kind === "reserve-custodian"
                ? "unknown"
                : "issuer-remediation",
        expectedRecoverySec: null,
        lossAbsorptionPct: 0,
        responsibility,
        evidenceConfidence:
          responsibility === "measured-adverse" && ownMemberFactsKnown ? "high" : "low",
        failureDomainKeys: [key],
        evidence: [],
      };
      signals.set(assetId, [...(signals.get(assetId) ?? []), signal]);
    }
  }
  return new Map(
    [...signals].map(([assetId, assetSignals]) => [
      assetId,
      [...assetSignals].sort((left, right) =>
        compareText(left.failureDomainKeys[0] ?? "", right.failureDomainKeys[0] ?? ""),
      ),
    ]),
  );
}

export function buildV9UpstreamResult(evaluatedAsset: V9EvaluatedAsset): V9UpstreamResult {
  const semanticNrCauses = evaluatedAsset.trace.nrReasons.flatMap((reason) =>
    reason.cause === "C" || reason.cause === "U" || reason.cause === "D" ? [reason.cause] : []);
  const finalCause = evaluatedAsset.trace.ratingStatus === "pipeline-gap"
    ? evaluatedAsset.trace.partialEvidence?.causes[0] ?? "U"
    : evaluatedAsset.trace.limitedEvidenceCauses[0] ?? semanticNrCauses[0]
      ?? (evaluatedAsset.trace.adverseAttribution.length > 0 ? "D" : null);
  const oracleNavProjection = upstreamOracleNavProjection(evaluatedAsset);
  return {
    assetId: evaluatedAsset.assetId,
    score: projectV9DependencyScore(evaluatedAsset.trace),
    ratingStatus: evaluatedAsset.trace.ratingStatus,
    partialEvidence: evaluatedAsset.trace.partialEvidence,
    causeGapIds: evaluatedAsset.trace.ratingStatus === "pipeline-gap" ? evaluatedAsset.trace.causeGapIds
      : evaluatedAsset.trace.causeGapIds.filter((id) => !evaluatedAsset.trace.partialEvidence?.causeGapIds.includes(id)),
    limitedEvidenceCauses: evaluatedAsset.trace.limitedEvidenceCauses.length > 0
      ? evaluatedAsset.trace.limitedEvidenceCauses : [...new Set(semanticNrCauses)].sort(compareText),
    cause: finalCause,
    dimensionCauses: {
      final: finalCause,
      backing: upstreamPillarCause(evaluatedAsset, "backing"),
      exit: upstreamPillarCause(evaluatedAsset, "exit"),
      access: upstreamPillarCause(evaluatedAsset, "exit"),
      control: upstreamPillarCause(evaluatedAsset, "control"),
      "oracle-nav": oracleNavProjection.cause,
    },
    backingScore: projectV9EffectiveBackingPillarScore(evaluatedAsset),
    exitScore: evaluatedAsset.scoreInput.pillars.exit.score,
    accessScore: upstreamExitAccessScore(evaluatedAsset.exit),
    controlScore: evaluatedAsset.scoreInput.pillars.control.score,
    oracleNavScore: oracleNavProjection.score,
  };
}

export interface V9AssetDigestPayload extends Pick<V9EvaluatedAsset, "compactTrace" | "dependencyInputs" | "access"> {
  wrapperParentLimit: V9EvaluatedAsset["trace"]["wrapperParentLimit"];
}

export function evaluatedAssetDigestPayload(asset: V9EvaluatedAsset): V9AssetDigestPayload {
  return {
    compactTrace: asset.compactTrace,
    dependencyInputs: asset.dependencyInputs,
    access: asset.access,
    wrapperParentLimit: asset.trace.wrapperParentLimit,
  };
}

function evaluatedSetDigestPayload(
  result: Omit<V9EvaluatedSet, "assets" | "evaluatedSetDigest">,
  assets: readonly V9AssetDigestPayload[],
) {
  return {
    schemaVersion: result.schemaVersion,
    factSetDigest: result.factSetDigest,
    baseInputGenerationId: result.baseInputGenerationId,
    policyId: result.policyId,
    policyDigest: result.policyDigest,
    chainMaturityPolicy: result.chainMaturityPolicy,
    evaluationBuildDigest: result.evaluationBuildDigest,
    asOfSec: result.asOfSec,
    sourceGenerations: result.sourceGenerations,
    dependencyPlanDigest: result.dependencyPlan.planDigest,
    evaluationOrder: result.evaluationOrder,
    scoreResultDigest: result.scoreResultDigest,
    assets,
  };
}

export function computeV9EvaluatedSetDigest(
  result: Omit<V9EvaluatedSet, "assets" | "evaluatedSetDigest">,
  assets: readonly V9AssetDigestPayload[],
): string {
  return sha256HexFromUtf8Chunks(
    stableJsonStringifyChunksV1({
      domain: V9_EVALUATED_SET_DIGEST_DOMAIN,
      result: evaluatedSetDigestPayload(result, assets),
    }),
  );
}

/** Default-off boundary interventions for hypothetical evaluation only. */
export interface V9SetEvaluationInterventions {
  projectUpstream?: (result: V9UpstreamResult) => V9UpstreamResult;
  projectEvaluatedUpstream?: (result: V9EvaluatedAsset) => V9EvaluatedAsset;
  onAssetError?: (assetId: string, error: unknown) => void;
}

/** Private ownership holder: releasing this root never mutates the compiled facts. */
type V9WorkingFactSetRead = Omit<V9EvaluationFactSetRead, "factSet"> & {
  factSet: V9EvaluationFactSetRead["factSet"] | null;
};

function evaluateV9FactSetRead(
  factSetRead: V9WorkingFactSetRead,
  envelope: V9ValidatedPolicyEnvelope,
  interventions?: V9SetEvaluationInterventions,
): Readonly<V9EvaluatedSet>;
function evaluateV9FactSetRead(
  factSetRead: V9WorkingFactSetRead,
  envelope: V9ValidatedPolicyEnvelope,
  interventions: V9SetEvaluationInterventions | undefined,
  onAssetProjected: (asset: V9EvaluatedAsset, facts: V9AssetFactsV3) => void,
): Readonly<V9ProjectedEvaluatedSet>;
function evaluateV9FactSetRead(
  factSetRead: V9WorkingFactSetRead,
  envelope: V9ValidatedPolicyEnvelope,
  interventions?: V9SetEvaluationInterventions,
  onAssetProjected?: (asset: V9EvaluatedAsset, facts: V9AssetFactsV3) => void,
): Readonly<V9EvaluatedSet | V9ProjectedEvaluatedSet> {
  assertV9ValidatedPolicyEnvelope(envelope);
  let factSet: V9EvaluationFactSetRead["factSet"] | null = factSetRead.factSet!;
  const assetsById = new Map(factSet.assets.map((asset) => [asset.assetId, asset]));
  const activeAssetIds = factSet.activeAssetIds;
  const identity = {
    factSetDigest: factSetRead.sourceFactSetDigest,
    baseInputGenerationId: factSet.baseInputGenerationId,
    evaluationBuildDigest: SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST,
    asOfSec: factSet.asOfSec,
    sourceGenerations: sourceGenerations(factSet),
  };
  factSetRead.factSet = null;
  factSet = null;
  // Release full evidence rows before allocating the global planning graph.
  // Planning retains its exact inputs, never a reduced scoring/admission asset.
  const factShards = onAssetProjected === undefined ? null : new Map<string, Uint8Array>();
  const planningById = new Map<string, V9PlanningFacts>();
  for (const [assetId, asset] of assetsById) {
    planningById.set(assetId, projectPlanningFacts(asset, envelope));
    if (factShards !== null) {
      factShards.set(assetId, serializeV9FactShard(asset));
      assetsById.delete(assetId);
    }
  }
  const planningAssets = [...planningById.values()];
  const marketRanks = marketRankByAsset(planningAssets, activeAssetIds);
  const dependencyPlan = buildV9DependencyEvaluationPlan({
    activeAssetIds,
    assets: planningAssets,
  });
  const dependencyResolutionContext = createV9DependencyResolutionContext(dependencyPlan);
  const commonSignals = commonModeSignalsByAsset(dependencyPlan, envelope, planningById);
  const evaluatedById = new Map<string, V9EvaluatedAsset>();
  const downstreamEvaluatedById = interventions?.projectEvaluatedUpstream
    ? new Map<string, V9EvaluatedAsset>() : evaluatedById;
  const upstreamResultsById = new Map<string, V9UpstreamResult>();
  const projection = onAssetProjected === undefined ? null : {
    project: onAssetProjected,
    assets: new Map<string, V9AssetDigestPayload>(),
    upstreams: new Map<string, readonly string[]>(),
    remainingReaders: new Map<string, number>(),
  };
  if (projection) {
    for (const asset of planningAssets) {
      const upstreams = planningUpstreamAssetIds(asset);
      projection.upstreams.set(asset.assetId, upstreams);
      for (const upstreamId of upstreams) {
        projection.remainingReaders.set(upstreamId, (projection.remainingReaders.get(upstreamId) ?? 0) + 1);
      }
    }
  }
  planningById.clear();
  planningAssets.length = 0;
  // Terminal unavailable-asset roots per evaluated asset, propagated in
  // topological order: an unavailable asset inherits the union of the roots of
  // its own unavailable upstreams, or is its own root when nothing upstream is
  // unavailable. Backing aggregates materiality by these roots (VER2-001).
  const unavailabilityRootsById = new Map<string, readonly string[]>();

  for (const assetId of dependencyPlan.topologicalOrder) {
    const asset = factShards === null
      ? assetsById.get(assetId)
      : deserializeV9FactShard(factShards.get(assetId)!);
    factShards?.delete(assetId);
    if (!asset) throw new Error(`Safety Score v9 dependency plan references missing asset ${assetId}`);
    try {
    const resolved = resolveV9DependencyInput(dependencyResolutionContext, assetId, upstreamResultsById);

    const { evaluatedAsset, unavailabilityRoots } = evaluateV9Asset({
      asset,
      resolved,
      inDateResolved: resolveV9InDateDependencyInputs(dependencyResolutionContext, asset, upstreamResultsById),
      dependencyPlan,
      envelope,
      evaluatedById: downstreamEvaluatedById,
      unavailabilityRootsById,
      identity,
      marketRank: marketRanks.get(assetId) ?? null,
      dependencySignals: commonSignals.get(assetId) ?? [],
    });
    evaluatedById.set(assetId, evaluatedAsset);
    if (downstreamEvaluatedById !== evaluatedById) {
      downstreamEvaluatedById.set(assetId, interventions!.projectEvaluatedUpstream!(evaluatedAsset));
    }
    const upstream = buildV9UpstreamResult(evaluatedAsset);
    upstreamResultsById.set(assetId, interventions?.projectUpstream?.(upstream) ?? upstream);
    unavailabilityRootsById.set(assetId, unavailabilityRoots);
    } catch (error) {
      if (interventions?.onAssetError) {
        interventions.onAssetError(assetId, error);
        evaluatedById.delete(assetId);
        downstreamEvaluatedById.delete(assetId);
        upstreamResultsById.set(assetId, {
          assetId, score: null, backingScore: null, exitScore: null,
          accessScore: null, controlScore: null, oracleNavScore: null,
          ratingStatus: "pipeline-gap", cause: "U", limitedEvidenceCauses: ["U"],
        });
        unavailabilityRootsById.set(assetId, [assetId]);
        continue;
      }
      throw error instanceof V9AssetEvaluationError
        ? error
        : new V9AssetEvaluationError(assetId, error);
    } finally {
      assetsById.delete(assetId);
      commonSignals.delete(assetId);
    }
    // Projection is outside the evaluator's error wrapper: publication errors retain
    // their existing global/asset-local boundary rather than becoming scoring errors.
    if (projection) {
      const evaluated = evaluatedById.get(assetId)!;
      projection.assets.set(assetId, evaluatedAssetDigestPayload(evaluated));
      projection.project(evaluated, asset);
      for (const upstreamId of projection.upstreams.get(assetId)!) {
        const remaining = projection.remainingReaders.get(upstreamId)! - 1;
        projection.remainingReaders.set(upstreamId, remaining);
        if (remaining === 0) {
          evaluatedById.delete(upstreamId);
          upstreamResultsById.delete(upstreamId);
          unavailabilityRootsById.delete(upstreamId);
        }
      }
      projection.upstreams.delete(assetId);
      if ((projection.remainingReaders.get(assetId) ?? 0) === 0) {
        evaluatedById.delete(assetId);
        upstreamResultsById.delete(assetId);
        unavailabilityRootsById.delete(assetId);
      }
    }
  }

  const assets = projection === null
    ? [...evaluatedById.values()].sort((left, right) => compareText(left.assetId, right.assetId))
    : null;
  const digestAssets = projection === null
    ? assets!.map(evaluatedAssetDigestPayload)
    : [...projection.assets.values()].sort((left, right) => compareText(left.compactTrace.assetId, right.compactTrace.assetId));
  evaluatedById.clear();
  if (downstreamEvaluatedById !== evaluatedById) downstreamEvaluatedById.clear();
  upstreamResultsById.clear();
  unavailabilityRootsById.clear();
  marketRanks.clear();
  const core: Omit<V9EvaluatedSet, "assets" | "evaluatedSetDigest"> = {
    schemaVersion: 1,
    factSetDigest: identity.factSetDigest,
    baseInputGenerationId: identity.baseInputGenerationId,
    policyId: envelope.policy.policyId,
    policyDigest: envelope.semanticDigest,
    chainMaturityPolicy: resolveV9PolicyChainMaturityIdentity(envelope),
    evaluationBuildDigest: SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST,
    asOfSec: identity.asOfSec,
    sourceGenerations: identity.sourceGenerations,
    dependencyPlan,
    evaluationOrder: dependencyPlan.topologicalOrder,
    scoreResultDigest: computeV9CompactResultDigest(digestAssets.map((asset) => asset.compactTrace)),
  };
  const evaluatedSetDigest = computeV9EvaluatedSetDigest(core, digestAssets);
  return projection === null
    ? deepFreeze({ ...core, assets: assets!, evaluatedSetDigest }) as Readonly<V9EvaluatedSet>
    : deepFreeze({ ...core, evaluatedSetDigest });
}

/** Evaluate one untrusted compiled active-asset set after strict validation. */
export function evaluateV9FactSet(
  input: CompiledV9FactSetV3,
  envelope: V9ValidatedPolicyEnvelope,
): Readonly<V9EvaluatedSet>;
export function evaluateV9FactSet(
  input: CompiledV9FactSetV3 | null,
  envelope: V9ValidatedPolicyEnvelope,
): Readonly<V9EvaluatedSet> {
  const read: V9WorkingFactSetRead = { ...readCompiledV9FactSetForEvaluation(input!) };
  input = null;
  return evaluateV9FactSetRead(read, envelope);
}

/**
 * Trusted same-process path for a V3 fact set just returned by
 * compileV9FactSetV3(). External or untrusted serialized fact sets must use
 * evaluateV9FactSet() so their schema and digest are verified first.
 */
export function evaluateValidatedV9FactSet(
  factSet: CompiledV9FactSetV3,
  envelope: V9ValidatedPolicyEnvelope,
  interventions?: V9SetEvaluationInterventions,
): Readonly<V9EvaluatedSet>;
export function evaluateValidatedV9FactSet(
  factSet: CompiledV9FactSetV3 | null,
  envelope: V9ValidatedPolicyEnvelope,
  interventions?: V9SetEvaluationInterventions,
): Readonly<V9EvaluatedSet> {
  assertV9FactSetCompiledInProcess(factSet!);
  const read: V9WorkingFactSetRead = {
    sourceSchemaVersion: 4,
    sourceFactSetDigest: factSet!.v9FactSetDigest,
    factSet,
  };
  factSet = null;
  return evaluateV9FactSetRead(read, envelope, interventions);
}

/**
 * Take publication ownership through a mutable holder, not a raw call argument.
 * The caller's argument register otherwise retains the entire fact graph until
 * evaluation returns, even after its local fact-set variable is cleared.
 */
export function evaluateValidatedV9FactSetForPublication(
  owner: { factSet: CompiledV9FactSetV3 | null },
  envelope: V9ValidatedPolicyEnvelope,
  project: (asset: V9EvaluatedAsset, facts: V9AssetFactsV3) => void,
): Readonly<V9ProjectedEvaluatedSet> {
  assertV9FactSetCompiledInProcess(owner.factSet!);
  const read: V9WorkingFactSetRead = {
    sourceSchemaVersion: 4,
    sourceFactSetDigest: owner.factSet!.v9FactSetDigest,
    factSet: owner.factSet,
  };
  owner.factSet = null;
  return evaluateV9FactSetRead(read, envelope, undefined, project);
}
