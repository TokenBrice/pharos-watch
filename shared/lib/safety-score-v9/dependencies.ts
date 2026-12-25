import type { V9QualityPillar } from "../../types/safety-score-v9-quality-pillars";
import {
  V9_DEPENDENCY_ECONOMIC_ROLE_VALUES,
  type DependencyType,
  type V9DependencyEconomicRole,
} from "../../types/dependency-types";
import { compareText, domainKey, normalizeFailureDomain, normalizeFailureDomains } from "./primitives";
import type { V9FailureDomainRef, V9DeploymentControlFactV2 } from "../../types/safety-score-v9-facts";
import type { V9EvidenceCause, V9PartialEvidence, V9RatingStatus } from "../../types/safety-score-v9-causes";
import { orderDependencyGraphNodes, type DependencyGraphEdge } from "../dependency-graph";
import { sha256Hex } from "../sha256";
import { stableJsonStringifyV1 } from "../stable-json";
import { deepFreeze } from "../../types/safety-score-v9-immutable";

const V9_DEPENDENCY_PLAN_DIGEST_DOMAIN = "safety-score-v9.dependency-plan.v2";

const V9_DEPENDENCY_ECONOMIC_ROLES = V9_DEPENDENCY_ECONOMIC_ROLE_VALUES;
export type { V9DependencyEconomicRole } from "../../types/dependency-types";
export type V9DependencyScoreDimension = "final" | "backing" | "exit" | "access" | "control" | "oracle-nav";

export interface V9DependencyPlanningEdge {
  edgeKey: string;
  upstreamAssetId: string;
  dependencyType: DependencyType;
  /**
   * Explicit economic propagation role. `pathKind` remains a fact-gap concern;
   * the dependency planner does not infer economics from dependency labels.
   */
  economicRole: V9DependencyEconomicRole;
  weight: number;
  evidenceRefIds?: readonly string[];
  failureDomains: readonly V9FailureDomainRef[];
}

interface FailureDomainCarrier {
  failureDomains: readonly V9FailureDomainRef[];
}

export interface V9DependencyPlanningAsset {
  assetId: string;
  dependencies: { edges: readonly V9DependencyPlanningEdge[] };
  reserveExposures: readonly ({ exposureKey: string } & FailureDomainCarrier)[];
  custodyFailureDomains?: FailureDomainCarrier;
  exitRoutes: readonly ({ routeKey: string } & FailureDomainCarrier)[];
  controls: readonly ({ controlKey: string } & FailureDomainCarrier & Partial<Pick<V9DeploymentControlFactV2, "executionScopeComplete" | "capabilities" | "claimImpairment">> &
    { executionScope?: V9DeploymentControlFactV2["executionScope"] | true; executionScopeContributors?: V9DeploymentControlFactV2["executionScopeContributors"] | true })[];
  oracle?: FailureDomainCarrier;
  peg: FailureDomainCarrier;
  supply: FailureDomainCarrier;
  /** Assets to evaluate first without depending on them: a lapsed review read as if in date still prices them. */
  readAfterAssetIds?: readonly string[];
}

export interface V9DependencyPathPlan {
  assetId: string;
  upstreamAssetId: string;
  edgeKey: string;
  exposureKey: string;
  riskEventKey: string;
  dependencyType: DependencyType;
  role: V9DependencyEconomicRole;
  weight: number;
  evidenceRefIds: readonly string[];
  failureDomains: readonly V9FailureDomainRef[];
}

export interface V9SuppressedDependencyRole {
  assetId: string;
  upstreamAssetId: string;
  selectedEdgeKey: string;
  suppressedEdgeKey: string;
  selectedRole: V9DependencyEconomicRole;
  suppressedRole: V9DependencyEconomicRole;
  reason: "serial-role-dominates" | "duplicate-serial-role";
}

export interface V9CommonModeMember {
  assetId: string;
  owner: V9QualityPillar | "dependency" | "peg" | "supply";
  pathKey: string;
}

export interface V9CommonModeGroup {
  failureDomain: V9FailureDomainRef;
  members: readonly V9CommonModeMember[];
}

export interface V9DependencyEvaluationPlan {
  schemaVersion: 2;
  activeAssetIds: readonly string[];
  topologicalOrder: readonly string[];
  serialPaths: readonly V9DependencyPathPlan[];
  basketPaths: readonly V9DependencyPathPlan[];
  exitPaths: readonly V9DependencyPathPlan[];
  controlPaths: readonly V9DependencyPathPlan[];
  oracleNavPaths: readonly V9DependencyPathPlan[];
  suppressedRoles: readonly V9SuppressedDependencyRole[];
  cyclicComponents: readonly (readonly string[])[];
  serialCycleAssetIds: readonly string[];
  serialBlockedDescendants: readonly string[];
  commonModeGroups: readonly V9CommonModeGroup[];
  planDigest: string;
}

/**
 * Resolve a presentation asset to the independent liability at the root of
 * its serial-claim chain. Ambiguous or cyclic serial identity fails closed to
 * the presentation asset so an unresolved graph cannot relax a common-mode
 * census.
 */
function resolveV9RootLiabilityId(
  assetId: string,
  serialPaths: readonly V9DependencyPathPlan[],
): string {
  const upstreamsByAssetId = new Map<string, Set<string>>();
  for (const path of serialPaths) {
    if (path.role !== "serial-claim") continue;
    const upstreams = upstreamsByAssetId.get(path.assetId) ?? new Set<string>();
    upstreams.add(path.upstreamAssetId);
    upstreamsByAssetId.set(path.assetId, upstreams);
  }

  const visited = new Set<string>();
  let current = assetId;
  while (true) {
    if (visited.has(current)) return assetId;
    visited.add(current);
    const upstreams = upstreamsByAssetId.get(current);
    if (upstreams === undefined || upstreams.size === 0) return current;
    if (upstreams.size !== 1) return assetId;
    current = [...upstreams][0]!;
  }
}

export function distinctV9RootLiabilityIds(
  assetIds: readonly string[],
  serialPaths: readonly V9DependencyPathPlan[],
): string[] {
  return [...new Set(assetIds.map((assetId) => resolveV9RootLiabilityId(assetId, serialPaths)))].sort(compareText);
}

export interface V9UpstreamResult {
  assetId: string;
  /** Whole-asset final score. Serial claims inherit this exact result. */
  score: number | null;
  ratingStatus?: V9RatingStatus;
  cause?: V9EvidenceCause | null;
  causeGapIds?: readonly string[];
  limitedEvidenceCauses?: readonly V9EvidenceCause[];
  partialEvidence?: V9PartialEvidence | null;
  dimensionCauses?: Partial<Readonly<Record<V9DependencyScoreDimension, V9EvidenceCause | null>>>;
  /** Raw backing-pillar score. Reserve and collateral baskets inherit this dimension only. */
  backingScore: number | null;
  /** Raw exit-pillar score. Exit dependencies require this and an access score. */
  exitScore?: number | null;
  /** Numeric projection of holder access risk for dependency inheritance. */
  accessScore?: number | null;
  /** Raw control-pillar score. Operator dependencies inherit this dimension only. */
  controlScore?: number | null;
  /** Reviewed oracle/NAV component score, separate from unrelated control components. */
  oracleNavScore?: number | null;
}

export interface V9DependencyResolutionContext {
  componentByAssetId: ReadonlyMap<string, number>;
  serialCycleMembers: ReadonlySet<string>;
  serialBlocked: ReadonlySet<string>;
  pathsByAssetId: ReadonlyMap<string, readonly V9DependencyPathPlan[]>;
}

export interface V9ResolvedRoleDependencyInput {
  assetId: string;
  upstreamAssetId: string;
  edgeKey: string;
  exposureKey: string;
  riskEventKey: string;
  dependencyType: DependencyType;
  role: V9DependencyEconomicRole;
  weight: number;
  inheritedDimensions: readonly V9DependencyScoreDimension[];
  unavailableDimensions: readonly V9DependencyScoreDimension[];
  score: number | null;
  ratingStatus?: V9RatingStatus;
  cause?: V9EvidenceCause | null;
  causeGapIds?: readonly string[];
  limitedEvidenceCauses?: readonly V9EvidenceCause[];
  partialEvidence?: V9PartialEvidence | null;
  boundedUnknown: boolean;
  cycleBlocked: boolean;
  evidenceRefIds: readonly string[];
  failureDomains: readonly V9FailureDomainRef[];
}

export interface V9ResolvedDependencyInputs {
  assetId: string;
  serial: readonly {
    upstreamAssetId: string;
    score: number | null;
    blocked: boolean;
    ratingStatus?: V9RatingStatus;
    cause?: V9EvidenceCause | null;
    causeGapIds?: readonly string[];
    limitedEvidenceCauses?: readonly V9EvidenceCause[];
    partialEvidence?: V9PartialEvidence | null;
  }[];
  basket: readonly {
    upstreamAssetId: string;
    weight: number;
    score: number | null;
    boundedUnknown: boolean;
    ratingStatus?: V9RatingStatus;
    cause?: V9EvidenceCause | null;
    causeGapIds?: readonly string[];
    limitedEvidenceCauses?: readonly V9EvidenceCause[];
    partialEvidence?: V9PartialEvidence | null;
  }[];
  /**
   * Versioned role trace. Optional only so retained hand-authored V1 fixtures
   * can be upgraded explicitly; the V2 resolver always emits this field.
   */
  roleInputs?: readonly V9ResolvedRoleDependencyInput[];
  cycleBlocked: boolean;
}


function pathSortKey(path: V9DependencyPathPlan): string {
  return `${path.assetId}\u0000${path.exposureKey}\u0000${path.riskEventKey}\u0000${path.upstreamAssetId}\u0000${path.role}\u0000${path.dependencyType}\u0000${path.edgeKey}`;
}

function comparePath(left: V9DependencyPathPlan, right: V9DependencyPathPlan): number {
  return compareText(pathSortKey(left), pathSortKey(right));
}

const ROLE_ORDER = new Map<V9DependencyEconomicRole, number>(
  V9_DEPENDENCY_ECONOMIC_ROLES.map((role, index) => [role, index]),
);

function comparePlanningEdge(left: V9DependencyPlanningEdge, right: V9DependencyPlanningEdge): number {
  return (
    (ROLE_ORDER.get(left.economicRole) ?? Number.MAX_SAFE_INTEGER) -
      (ROLE_ORDER.get(right.economicRole) ?? Number.MAX_SAFE_INTEGER) ||
    right.weight - left.weight ||
    compareText(left.dependencyType, right.dependencyType) ||
    compareText(left.edgeKey, right.edgeKey)
  );
}

function compareSuppressedRole(left: V9SuppressedDependencyRole, right: V9SuppressedDependencyRole): number {
  return (
    compareText(left.assetId, right.assetId) ||
    compareText(left.upstreamAssetId, right.upstreamAssetId) ||
    compareText(left.selectedRole, right.selectedRole) ||
    compareText(left.selectedEdgeKey, right.selectedEdgeKey) ||
    compareText(left.suppressedRole, right.suppressedRole) ||
    compareText(left.suppressedEdgeKey, right.suppressedEdgeKey)
  );
}

function coalescedPath(
  assetId: string,
  upstreamAssetId: string,
  edges: readonly V9DependencyPlanningEdge[],
  additionalFailureDomains: readonly V9FailureDomainRef[] = [],
  additionalEvidenceRefIds: readonly string[] = [],
): V9DependencyPathPlan {
  const ordered = [...edges].sort(comparePlanningEdge);
  const selected = ordered[0]!;
  const failureDomains = normalizeFailureDomains([
    ...ordered.flatMap((edge) => edge.failureDomains),
    ...additionalFailureDomains,
  ]);
  return {
    assetId,
    upstreamAssetId,
    edgeKey: selected.edgeKey,
    // An authored edge is the stable holder slice. Equal upstream/provider
    // labels do not prove that two edges cover the same holders.
    exposureKey: selected.edgeKey,
    riskEventKey: `dependency-event:${failureDomains.map(domainKey).join("+") || selected.edgeKey}`,
    dependencyType: selected.dependencyType,
    role: selected.economicRole,
    weight: selected.economicRole === "serial-claim" ? 1 : Math.max(...ordered.map((edge) => edge.weight)),
    evidenceRefIds: [
      ...new Set([...ordered.flatMap((edge) => edge.evidenceRefIds ?? []), ...additionalEvidenceRefIds]),
    ].sort(),
    failureDomains,
  };
}

function selectDependencyRoles(assets: readonly V9DependencyPlanningAsset[]): {
  paths: V9DependencyPathPlan[];
  suppressed: V9SuppressedDependencyRole[];
} {
  const paths: V9DependencyPathPlan[] = [];
  const suppressed: V9SuppressedDependencyRole[] = [];
  for (const asset of [...assets].sort((left, right) => compareText(left.assetId, right.assetId))) {
    const byUpstream = new Map<string, V9DependencyPlanningEdge[]>();
    for (const edge of asset.dependencies.edges) {
      byUpstream.set(edge.upstreamAssetId, [...(byUpstream.get(edge.upstreamAssetId) ?? []), edge]);
    }
    for (const [upstreamAssetId, rawEdges] of [...byUpstream.entries()].sort(([left], [right]) =>
      compareText(left, right),
    )) {
      const edges = [...rawEdges].sort(comparePlanningEdge);
      const serialEdges = edges.filter((edge) => edge.economicRole === "serial-claim");
      if (serialEdges.length > 0) {
        const path = coalescedPath(
          asset.assetId,
          upstreamAssetId,
          serialEdges,
          edges.filter((edge) => edge.economicRole !== "serial-claim").flatMap((edge) => edge.failureDomains),
          edges.filter((edge) => edge.economicRole !== "serial-claim").flatMap((edge) => edge.evidenceRefIds ?? []),
        );
        paths.push(path);
        for (const edge of edges.filter((edge) => edge.edgeKey !== path.edgeKey)) {
          suppressed.push({
            assetId: asset.assetId,
            upstreamAssetId,
            selectedEdgeKey: path.edgeKey,
            suppressedEdgeKey: edge.edgeKey,
            selectedRole: path.role,
            suppressedRole: edge.economicRole,
            reason: edge.economicRole === "serial-claim" ? "duplicate-serial-role" : "serial-role-dominates",
          });
        }
        continue;
      }

      for (const edge of edges) {
        paths.push(coalescedPath(asset.assetId, upstreamAssetId, [edge]));
      }
    }
  }
  return { paths: paths.sort(comparePath), suppressed: suppressed.sort(compareSuppressedRole) };
}

function collectCommonModes(
  assets: readonly V9DependencyPlanningAsset[],
  selectedPaths: readonly V9DependencyPathPlan[],
): V9CommonModeGroup[] {
  const groups = new Map<
    string,
    { failureDomain: V9FailureDomainRef; members: V9CommonModeMember[]; memberKeys: Set<string> }
  >();
  const add = (domain: V9FailureDomainRef, member: V9CommonModeMember) => {
    const canonical = normalizeFailureDomain(domain);
    const key = domainKey(canonical);
    const group =
      groups.get(key) ?? { failureDomain: canonical, members: [], memberKeys: new Set<string>() };
    // One canonical serialization per insertion replaces the quadratic pairwise
    // stringify comparison; stable-JSON equality on the flat member record is
    // exactly the previous comparison's equality (sorted keys + JSON escaping
    // keep distinct members' keys distinct, NUL included).
    const memberKey = stableJsonStringifyV1(member);
    if (!group.memberKeys.has(memberKey)) {
      group.memberKeys.add(memberKey);
      group.members.push(member);
    }
    groups.set(key, group);
  };
  for (const path of selectedPaths) {
    for (const domain of path.failureDomains) {
      add(domain, { assetId: path.assetId, owner: "dependency", pathKey: path.edgeKey });
    }
  }
  for (const asset of assets) {
    const exposureCustodianKeys = new Set<string>();
    for (const exposure of asset.reserveExposures) {
      for (const domain of exposure.failureDomains) {
        add(domain, { assetId: asset.assetId, owner: "backing", pathKey: exposure.exposureKey });
        if (domain.kind === "reserve-custodian") {
          exposureCustodianKeys.add(domainKey(normalizeFailureDomain(domain)));
        }
      }
    }
    for (const domain of asset.custodyFailureDomains?.failureDomains ?? []) {
      const normalized = normalizeFailureDomain(domain);
      if (exposureCustodianKeys.has(domainKey(normalized))) continue;
      add(normalized, { assetId: asset.assetId, owner: "backing", pathKey: "custody-profile" });
    }
    for (const route of asset.exitRoutes) {
      for (const domain of route.failureDomains) {
        add(domain, { assetId: asset.assetId, owner: "exit", pathKey: route.routeKey });
      }
    }
    for (const control of asset.controls) {
      if ((control.executionScope || control.executionScopeContributors) && control.executionScopeComplete === true && control.capabilities?.length === 0 && control.claimImpairment === "none") continue;
      for (const domain of control.failureDomains) {
        add(domain, { assetId: asset.assetId, owner: "control", pathKey: control.controlKey });
      }
    }
    for (const domain of asset.oracle?.failureDomains ?? []) {
      add(domain, { assetId: asset.assetId, owner: "control", pathKey: "economic-control:oracle" });
    }
    for (const domain of asset.peg.failureDomains) {
      add(domain, { assetId: asset.assetId, owner: "peg", pathKey: "peg" });
    }
    for (const domain of asset.supply.failureDomains) {
      add(domain, { assetId: asset.assetId, owner: "supply", pathKey: "supply" });
    }
  }
  return [...groups.values()]
    .map(({ failureDomain, members }) => ({
      failureDomain,
      members: [...members].sort(
        (left, right) =>
          compareText(left.assetId, right.assetId) ||
          compareText(left.owner, right.owner) ||
          compareText(left.pathKey, right.pathKey),
      ),
    }))
    .filter((group) => group.members.length >= 2)
    .sort((left, right) => compareText(domainKey(left.failureDomain), domainKey(right.failureDomain)));
}

function serialDescendantsOfCycles(
  serialCycleMembers: ReadonlySet<string>,
  serialPaths: readonly V9DependencyPathPlan[],
): string[] {
  const blocked = new Set(serialCycleMembers);
  let changed = true;
  while (changed) {
    changed = false;
    for (const path of serialPaths) {
      if (!blocked.has(path.upstreamAssetId) || blocked.has(path.assetId)) continue;
      blocked.add(path.assetId);
      changed = true;
    }
  }
  return [...blocked].filter((assetId) => !serialCycleMembers.has(assetId)).sort();
}

function serialCycleMembers(
  cyclicComponents: readonly (readonly string[])[],
  serialPaths: readonly V9DependencyPathPlan[],
): string[] {
  const componentIndex = new Map<string, number>();
  for (const [index, component] of cyclicComponents.entries()) {
    for (const assetId of component) componentIndex.set(assetId, index);
  }
  const serialComponentIndexes = new Set<number>();
  for (const path of serialPaths) {
    const assetComponent = componentIndex.get(path.assetId);
    if (assetComponent !== undefined && assetComponent === componentIndex.get(path.upstreamAssetId)) {
      serialComponentIndexes.add(assetComponent);
    }
  }
  return cyclicComponents
    .flatMap((component, index) => (serialComponentIndexes.has(index) ? component : []))
    .sort();
}

function projectPlanDigest(plan: Omit<V9DependencyEvaluationPlan, "planDigest">): string {
  return sha256Hex(stableJsonStringifyV1({ domain: V9_DEPENDENCY_PLAN_DIGEST_DOMAIN, plan }));
}

function assertValidPlanningEdge(assetId: string, edge: V9DependencyPlanningEdge): void {
  if (!edge.edgeKey.trim()) throw new Error(`Safety Score v9 dependency edge for ${assetId} has no key`);
  if (!edge.upstreamAssetId.trim()) {
    throw new Error(`Safety Score v9 dependency ${edge.edgeKey} for ${assetId} has no upstream asset`);
  }
  if (!V9_DEPENDENCY_ECONOMIC_ROLES.includes(edge.economicRole)) {
    throw new Error(`Safety Score v9 dependency ${edge.edgeKey} for ${assetId} has no supported economic role`);
  }
  if (!Number.isFinite(edge.weight) || edge.weight <= 0 || edge.weight > 1) {
    throw new Error(`Safety Score v9 dependency ${edge.edgeKey} for ${assetId} has invalid materiality`);
  }
  if (edge.economicRole === "serial-claim" && edge.weight !== 1) {
    throw new Error(`Safety Score v9 serial dependency ${edge.edgeKey} for ${assetId} must cover the whole claim`);
  }
  if (
    (edge.economicRole === "exit-dependency" ||
      edge.economicRole === "control-operator" ||
      edge.economicRole === "oracle-nav") &&
    edge.failureDomains.length === 0
  ) {
    throw new Error(`Safety Score v9 role dependency ${edge.edgeKey} for ${assetId} requires a failure domain`);
  }
  if (
    (edge.economicRole === "exit-dependency" ||
      edge.economicRole === "control-operator" ||
      edge.economicRole === "oracle-nav") &&
    (edge.evidenceRefIds?.length ?? 0) === 0
  ) {
    throw new Error(`Safety Score v9 role dependency ${edge.edgeKey} for ${assetId} requires evidence attribution`);
  }
}

export function buildV9DependencyEvaluationPlan(args: {
  activeAssetIds: readonly string[];
  assets: readonly V9DependencyPlanningAsset[];
}): Readonly<V9DependencyEvaluationPlan> {
  const activeAssetIds = [...new Set(args.activeAssetIds)].sort();
  const assetIds = [...args.assets].map((asset) => asset.assetId).sort();
  if (JSON.stringify(activeAssetIds) !== JSON.stringify(assetIds)) {
    throw new Error("Safety Score v9 dependency planner requires the exact active asset set");
  }
  const activeSet = new Set(activeAssetIds);
  for (const asset of args.assets) {
    const edgeKeys = new Set<string>();
    for (const edge of asset.dependencies.edges) {
      assertValidPlanningEdge(asset.assetId, edge);
      if (edgeKeys.has(edge.edgeKey)) {
        throw new Error(`Duplicate Safety Score v9 dependency edge ${edge.edgeKey} for ${asset.assetId}`);
      }
      edgeKeys.add(edge.edgeKey);
      if (!activeSet.has(edge.upstreamAssetId) || edge.upstreamAssetId === asset.assetId) {
        throw new Error(`Invalid Safety Score v9 dependency ${edge.edgeKey} for ${asset.assetId}`);
      }
    }
  }
  const { paths, suppressed } = selectDependencyRoles(args.assets);
  const serialPaths = paths.filter((path) => path.role === "serial-claim");
  const basketPaths = paths.filter((path) => path.role === "basket-exposure");
  const exitPaths = paths.filter((path) => path.role === "exit-dependency");
  const controlPaths = paths.filter((path) => path.role === "control-operator");
  const oracleNavPaths = paths.filter((path) => path.role === "oracle-nav");
  const graphEdgeByPair = new Map<string, DependencyGraphEdge>();
  for (const path of paths) {
    const key = `${path.upstreamAssetId}\u0000${path.assetId}`;
    const previous = graphEdgeByPair.get(key);
    graphEdgeByPair.set(key, {
      from: path.upstreamAssetId,
      to: path.assetId,
      weight: Math.max(previous?.weight ?? 0, path.weight),
      type:
        previous === undefined || compareText(path.dependencyType, previous.type) < 0
          ? path.dependencyType
          : previous.type,
    });
  }
  const graphEdges = [...graphEdgeByPair.values()];
  const readAfterEdges = args.assets.flatMap((asset) => (asset.readAfterAssetIds ?? [])
    .filter((from) => activeSet.has(from) && from !== asset.assetId)
    .map((from): DependencyGraphEdge => ({ from, to: asset.assetId, weight: 0, type: "collateral" })));
  let order = orderDependencyGraphNodes(activeAssetIds, [...graphEdges, ...readAfterEdges]);
  if (readAfterEdges.length > 0) {
    // Reading order alone must never create a cycle: drop the reads that would sit inside one.
    const cycleByAsset = new Map(order.cyclicComponents.flatMap((members, index) => members.map((id) => [id, index] as const)));
    order = orderDependencyGraphNodes(activeAssetIds, [...graphEdges, ...readAfterEdges.filter(({ from, to }) =>
      !cycleByAsset.has(from) || cycleByAsset.get(from) !== cycleByAsset.get(to))]);
  }
  const serialCycleAssetIds = serialCycleMembers(order.cyclicComponents, serialPaths);
  const serialCycleMemberSet = new Set(serialCycleAssetIds);
  const core: Omit<V9DependencyEvaluationPlan, "planDigest"> = {
    schemaVersion: 2,
    activeAssetIds,
    topologicalOrder: order.order,
    serialPaths,
    basketPaths,
    exitPaths,
    controlPaths,
    oracleNavPaths,
    suppressedRoles: suppressed,
    cyclicComponents: order.cyclicComponents,
    serialCycleAssetIds,
    serialBlockedDescendants: serialDescendantsOfCycles(serialCycleMemberSet, serialPaths),
    commonModeGroups: collectCommonModes(args.assets, paths),
  };
  return deepFreeze({ ...core, planDigest: projectPlanDigest(core) }) as Readonly<V9DependencyEvaluationPlan>;
}

export function resolveV9DependencyInputs(
  plan: V9DependencyEvaluationPlan,
  upstreamResults: readonly V9UpstreamResult[],
): V9ResolvedDependencyInputs[] {
  const resultById = new Map<string, V9UpstreamResult>();
  for (const result of upstreamResults) {
    if (resultById.has(result.assetId)) {
      throw new Error(`Duplicate Safety Score v9 upstream result ${result.assetId}`);
    }
    for (const [dimension, score] of [
      ["final", result.score],
      ["backing", result.backingScore],
      ["exit", result.exitScore],
      ["access", result.accessScore],
      ["control", result.controlScore],
      ["oracle-nav", result.oracleNavScore],
    ] as const) {
      if (score !== undefined && score !== null && (!Number.isFinite(score) || score < 0 || score > 100)) {
        throw new Error(`Safety Score v9 upstream ${result.assetId} has invalid ${dimension} score`);
      }
    }
    resultById.set(result.assetId, result);
  }

  const context = createV9DependencyResolutionContext(plan);
  return plan.topologicalOrder.map((assetId) => resolveV9DependencyInput(context, assetId, resultById));
}

export function createV9DependencyResolutionContext(
  plan: V9DependencyEvaluationPlan,
): V9DependencyResolutionContext {
  const componentByAssetId = new Map<string, number>();
  for (const [index, component] of plan.cyclicComponents.entries()) {
    for (const assetId of component) componentByAssetId.set(assetId, index);
  }
  const serialCycleMembers = new Set(plan.serialCycleAssetIds);
  const serialBlocked = new Set(plan.serialBlockedDescendants);
  const paths = [
    ...plan.serialPaths,
    ...plan.basketPaths,
    ...plan.exitPaths,
    ...plan.controlPaths,
    ...plan.oracleNavPaths,
  ].sort(comparePath);
  const pathsByAssetId = new Map<string, V9DependencyPathPlan[]>();
  for (const path of paths) {
    const assetPaths = pathsByAssetId.get(path.assetId);
    if (assetPaths === undefined) {
      pathsByAssetId.set(path.assetId, [path]);
    } else {
      assetPaths.push(path);
    }
  }
  return { componentByAssetId, serialCycleMembers, serialBlocked, pathsByAssetId };
}

function inheritedDimensions(role: V9DependencyEconomicRole): readonly V9DependencyScoreDimension[] {
  if (role === "serial-claim") return ["final"];
  if (role === "basket-exposure") return ["backing"];
  if (role === "exit-dependency") return ["exit", "access"];
  if (role === "control-operator") return ["control"];
  return ["oracle-nav"];
}

function scoreForDimension(
  result: V9UpstreamResult | undefined,
  dimension: V9DependencyScoreDimension,
): number | null {
  if (!result) return null;
  if (dimension === "final") return result.score;
  if (dimension === "backing") return result.backingScore;
  if (dimension === "exit") return result.exitScore ?? null;
  if (dimension === "access") return result.accessScore ?? null;
  if (dimension === "control") return result.controlScore ?? null;
  return result.oracleNavScore ?? null;
}

/** Per in-date reading, the edges the asset would still carry, resolved against the same upstream results. */
export function resolveV9InDateDependencyInputs(
  context: V9DependencyResolutionContext,
  asset: V9DependencyPlanningAsset & { inDateBackings?: readonly { dependencies: V9DependencyPlanningAsset["dependencies"] }[] },
  upstreamResults: ReadonlyMap<string, V9UpstreamResult>,
): V9ResolvedDependencyInputs[] {
  return (asset.inDateBackings ?? []).map(({ dependencies }) => {
    const { paths } = selectDependencyRoles([{ ...asset, dependencies }]);
    return resolveV9DependencyInput(
      { ...context, pathsByAssetId: new Map([[asset.assetId, [...paths].sort(comparePath)]]) }, asset.assetId, upstreamResults,
    );
  });
}

export function resolveV9DependencyInput(
  context: V9DependencyResolutionContext,
  assetId: string,
  upstreamResults: ReadonlyMap<string, V9UpstreamResult>,
): V9ResolvedDependencyInputs {
  const roleInputs = (context.pathsByAssetId.get(assetId) ?? []).map((path): V9ResolvedRoleDependencyInput => {
    const dimensions = inheritedDimensions(path.role);
    const result = upstreamResults.get(path.upstreamAssetId);
    const sameCycle =
      context.componentByAssetId.has(path.assetId) &&
      context.componentByAssetId.get(path.assetId) === context.componentByAssetId.get(path.upstreamAssetId);
    const cycleBlocked =
      sameCycle ||
      (path.role === "serial-claim" &&
        (context.serialCycleMembers.has(path.assetId) || context.serialBlocked.has(path.assetId)));
    const unavailableDimensions = cycleBlocked
      ? [...dimensions]
      : dimensions.filter((dimension) => scoreForDimension(result, dimension) === null);
    const scores = dimensions.map((dimension) => scoreForDimension(result, dimension));
    const knownScore = unavailableDimensions.length > 0 ? null : Math.min(...(scores as number[]));
    const controllingDimensions = unavailableDimensions.length > 0 ? unavailableDimensions
      : dimensions.filter((dimension) => scoreForDimension(result, dimension) === knownScore);
    // A blocked cycle has no admitted upstream dimension to inherit. In
    // particular, an already visited member's D must not label model uncertainty.
    const cause = cycleBlocked ? "U" : (["D", "C", "U", "A", "B"] as const).find((candidate) =>
      controllingDimensions.some((dimension) => (result?.dimensionCauses?.[dimension] ??
        (unavailableDimensions.length > 0 ? result?.cause ?? "U" : null)) === candidate),
    ) ?? null;
    return {
      assetId: path.assetId,
      upstreamAssetId: path.upstreamAssetId,
      edgeKey: path.edgeKey,
      exposureKey: path.exposureKey,
      riskEventKey: path.riskEventKey,
      dependencyType: path.dependencyType,
      role: path.role,
      weight: path.weight,
      inheritedDimensions: dimensions,
      unavailableDimensions,
      score: cycleBlocked || unavailableDimensions.length > 0 ? null : knownScore,
      ratingStatus: !cycleBlocked && unavailableDimensions.length === 0 ? "rated"
        : cycleBlocked ? "pipeline-gap" : result?.ratingStatus ?? "pipeline-gap",
      cause,
      causeGapIds: cycleBlocked ? [] : result?.causeGapIds ?? [],
      limitedEvidenceCauses: cycleBlocked ? ["U"] : result?.limitedEvidenceCauses ?? (unavailableDimensions.length > 0 ? ["U"] : []),
      partialEvidence: cycleBlocked ? null : result?.partialEvidence ?? null,
      boundedUnknown: cycleBlocked || unavailableDimensions.length > 0 || cause === "C" || cause === "U",
      cycleBlocked,
      evidenceRefIds: path.evidenceRefIds,
      failureDomains: path.failureDomains,
    };
  });
  return {
    assetId,
    serial: roleInputs
      .filter((input) => input.role === "serial-claim")
      .map((input) => ({
        upstreamAssetId: input.upstreamAssetId,
        score: input.score,
        blocked: input.score === null && input.ratingStatus !== "pipeline-gap",
        ratingStatus: input.ratingStatus,
        cause: input.cause,
        causeGapIds: input.causeGapIds,
        limitedEvidenceCauses: input.limitedEvidenceCauses,
        partialEvidence: input.partialEvidence,
      })),
    basket: roleInputs
      .filter((input) => input.role === "basket-exposure")
      .map((input) => ({
        upstreamAssetId: input.upstreamAssetId,
        weight: input.weight,
        score: input.score,
        boundedUnknown: input.boundedUnknown,
        ratingStatus: input.ratingStatus,
        cause: input.cause,
        causeGapIds: input.causeGapIds,
        limitedEvidenceCauses: input.limitedEvidenceCauses,
        partialEvidence: input.partialEvidence,
      })),
    roleInputs,
    cycleBlocked: context.serialCycleMembers.has(assetId) || context.serialBlocked.has(assetId),
  };
}

