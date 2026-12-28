/**
 * Safety Score v9 bridge-review adapter. Extracted verbatim from
 * `safety-score-v9-extension.ts`; no behaviour change.
 */
import { resolveChainId } from "@shared/types/chain-identity";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
import { V9_REVIEW_EVIDENCE_MAX_AGE_SEC, V9_SCOPED_QUESTION_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/evidence";
import { compareText, domainDigest } from "@shared/lib/safety-score-v9/primitives";
import { bridgeNetworkKey, reachesSupply, compileBridgeReach } from "@shared/lib/safety-score-v9/bridge-outsider-reach";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { providerRowExclusionShares } from "@shared/lib/safety-score-v9/control-bridge-join";
import { compileReviewedControlScope, effectiveAuthoritySignatureRequirement, partialControlScopeSemantics, provenControlPathsOn, reviewedControlScopeSemantics, weightedReviewIsCurrent } from "@shared/lib/safety-score-v9/control-scope";
import { REVIEWED_ECONOMIC_SUPPLY_PLANS, reviewedSupplyRouteKind, unreconciledProviderDestination } from "./supply-attribution-contract";
import type {
  V9BridgeJoinDiagnosticsV1,
  V9BridgeSupplyRouteJoinV1,
  V9DeploymentSupplyCensusDiagnosticV1,
  V9FailureDomainRef,
} from "@shared/types/safety-score-v9-facts";
import type { BridgeRouteControl, BridgeRouteDeployment, BridgeRouteRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import type { V9ControlIncident, V9ReviewedIncident } from "@shared/types/safety-score-v9-incidents";
import { controlIncidentMatchesScope } from "./extension-incidents";
import {
  bridgeRouteObservationState,
  COMMON_MODE_MATERIAL_SHARE_THRESHOLD,
  DEPLOYMENT_MATERIAL_SHARE_THRESHOLD,
  projectControlAuthority,
  confidenceForResearch,
  isoDateStartSec,
  notApplicableStatus,
  requiredStatus,
  researchReviewObservationState,
  reviewedObservationState,
  reviewedKeyCustody,
  type ControlOverlay,
  type ExtensionAsset,
  type V9ExtensionRegistryMeta,
} from "./extension-shared";
import type { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import {
  DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE,
  safetyScoreV9RouteSupplyShare,
  V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX,
  V9_REPRESENTATION_GROUP_ROUTE_PREFIX,
  V9_UNMATCHED_CHAIN_ROUTE_PREFIX,
  V9_UNCANONICALIZED_CHAIN_POOL_ROUTE_PREFIX,
} from "./extension-supply";

type BridgeSupplyRow = NonNullable<
  ExtensionAsset["supplyReview"]
>["selectedBridgeRoutes"][number];

type BridgeSupplyRowClassification = "accepted-bounded" | "control-required";

/**
 * The census lane may only hand over rows proven below the documentation bar
 * (`shareUpper < documentationImmaterialSharePct`, PLAN §4.6). A bound at or
 * above the bar is not proof of immateriality: the share datum must stay
 * required, so a row that would otherwise travel as evidence of a sub-material
 * deployment fails the asset here instead. Uniform row kinds are asserted too:
 * a bound is always a reviewed row, never an unmatched or unresolved one.
 */
function assertDeploymentSupplyCensusBoundRows(
  assetId: string,
  supplyReview: ExtensionAsset["supplyReview"],
): void {
  for (const row of supplyReview?.selectedBridgeRoutes ?? []) {
    if (row.evidenceKind !== "upper-bound") continue;
    if (row.reviewState !== "selected-reviewed") {
      throw new Error(
        `Safety Score v9 census bound for ${assetId}:${row.deploymentRouteKey} is not a selected-reviewed row`,
      );
    }
    if (!(row.supplyShare < DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE)) {
      throw new Error(
        `Safety Score v9 census bound for ${assetId}:${row.deploymentRouteKey} is ${row.supplyShare}, ` +
        `not below the ${DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE} documentation bar`,
      );
    }
  }
}

function classifyBridgeSupplyRow(row: BridgeSupplyRow): BridgeSupplyRowClassification {
  if (row.deploymentRouteKey.startsWith(V9_UNCANONICALIZED_CHAIN_POOL_ROUTE_PREFIX)) {
    return row.supplyShare < COMMON_MODE_MATERIAL_SHARE_THRESHOLD
      ? "accepted-bounded"
      : "control-required";
  }
  if (
    row.reviewState === "unmatched" &&
    row.supplyShare < DEPLOYMENT_MATERIAL_SHARE_THRESHOLD
  ) {
    return "accepted-bounded";
  }
  return "control-required";
}

function normalizedBridgeDeploymentId(value: string): string {
  const normalized = normalizeDeploymentId(value);
  if (normalized === "") throw new Error(`Safety Score v9 bridge deployment ID is invalid: ${value}`);
  return normalized;
}

function bridgeAuthority(control: BridgeRouteControl, routeId: string): ControlOverlay["authority"] {
  return projectControlAuthority({
    ...control, chain: control.controllerChain, address: control.controllerAddress,
    threshold: control.threshold ?? control.safe?.threshold,
    signerCount: control.signerCount ?? control.safe?.owners?.length,
    fallbackKey: control.failureDomainKeys?.[0] ?? `bridge-control:${control.id}:${routeId}`,
  });
}

function bridgeControlCapabilities(control: BridgeRouteControl): ControlOverlay["capabilities"] {
  const capabilities = new Set<ControlOverlay["capabilities"][number]>();
  if (control.capabilities.includes("bridge-mint")) capabilities.add("bridge-mint");
  if (control.capabilities.includes("bridge-burn")) capabilities.add("burn");
  if (control.capabilities.includes("upgrade")) capabilities.add("upgrade");
  if (control.capabilities.includes("pause")) capabilities.add("freeze");
  if (
    control.capabilities.includes("admin") ||
    control.capabilities.includes("rate-limit") ||
    control.capabilities.includes("validator") ||
    control.capabilities.includes("peer-config")
  ) {
    capabilities.add("parameter-change");
  }
  if (control.capabilities.includes("escrow")) capabilities.add("custody-transfer");
  return [...capabilities].sort(compareText);
}

function bridgeCapSemantics(
  control: BridgeRouteControl,
  capabilities: ControlOverlay["capabilities"],
): ControlOverlay["capSemantics"] {
  if (!capabilities.includes("bridge-mint")) return { kind: "not-applicable", bound: null };
  if (control.canRaiseCap === true) return { kind: "raiseable", bound: null };
  if (control.canRaiseCap === false) {
    return { kind: "bounded", bound: { amount: 1, unit: "supply-fraction" } };
  }
  if (control.canRaiseCap === "unknown" || control.capDescription !== undefined) {
    return { kind: "unknown", bound: null };
  }
  return { kind: "unbounded", bound: null };
}

function bridgeClaimImpairment(
  capabilities: ControlOverlay["capabilities"],
  capSemantics: ControlOverlay["capSemantics"],
): ControlOverlay["claimImpairment"] {
  if (capabilities.includes("upgrade")) return "unbounded";
  if (capabilities.includes("bridge-mint")) {
    if (capSemantics.kind === "unknown") return "unknown";
    return capSemantics.kind === "bounded" || capSemantics.kind === "raiseable" ? "bounded" : "unbounded";
  }
  if (capabilities.length === 1 && capabilities[0] === "freeze") return "none";
  return "bounded";
}

function bridgeFailureDomains(
  route: BridgeRouteDeployment,
  control?: BridgeRouteControl,
): ControlOverlay["failureDomains"] {
  const keys = control?.failureDomainKeys?.length
    ? control.failureDomainKeys
    : route.failureDomainKeys?.length
      ? route.failureDomainKeys
      : [normalizedBridgeDeploymentId(route.id)];
  return [...new Set(keys)].sort(compareText).map((key) => ({ kind: "bridge-route" as const, key }));
}

function isBridgeRepresentationRoute(route: BridgeRouteDeployment, profile?: Pick<BridgeRouteRiskProfile, "controls">, assetId?: string): boolean {
  if (route.reviewDisposition === "retired") return true;
  return assetId && REVIEWED_ECONOMIC_SUPPLY_PLANS.has(assetId)
    ? reviewedSupplyRouteKind(route, profile) === "controlled"
    : route.routeClass !== "native" && route.issuanceModel !== "native-issuance";
}

export interface StructuredBridgeOverlayEntry {
  sourceControl: BridgeRouteControl;
  overlay: ControlOverlay;
}

/**
 * Exported for direct unit coverage: the merge fails closed when covering controls
 * disagree, a state the current public schema cannot yet express through fixtures.
 */
export function mergedBridgeCapSemantics(
  entries: readonly StructuredBridgeOverlayEntry[],
): ControlOverlay["capSemantics"] {
  const kinds = entries.map((entry) => entry.overlay.capSemantics.kind);
  if (kinds.includes("unknown")) {
    // When a route has both reviewed and unresolved structured controls, the
    // unresolved cap cannot make the joined route safer. Treat that join as
    // unbounded so the route remains scoreable and its missing supply share is
    // reported once. A route whose only structured evidence is unresolved
    // remains unknown and keeps its ordinary unresolved-control gap.
    return kinds.some((kind) => kind !== "unknown")
      ? { kind: "unbounded", bound: null }
      : { kind: "unknown", bound: null };
  }
  if (kinds.includes("unbounded")) return { kind: "unbounded", bound: null };
  if (kinds.includes("raiseable")) return { kind: "raiseable", bound: null };
  const bounded = entries.filter((entry) => entry.overlay.capSemantics.kind === "bounded");
  if (bounded.length === 0) return { kind: "not-applicable", bound: null };
  const firstBound = bounded[0]!.overlay.capSemantics.bound;
  if (
    firstBound === null ||
    bounded.some(
      (entry) =>
        entry.overlay.capSemantics.bound === null ||
        entry.overlay.capSemantics.bound.amount !== firstBound.amount ||
        entry.overlay.capSemantics.bound.unit !== firstBound.unit,
    )
  ) {
    return { kind: "unbounded", bound: null };
  }
  return { kind: "bounded", bound: firstBound };
}

/**
 * Weakness ordering for the merged route authority: higher is weaker, and
 * `mergedBridgeAuthority` keeps the weakest contributor. Only the relative order
 * is meaningful — the numbers carry no other semantics.
 *
 * AUTHORITY-LADDER 9.46: `validator-quorum` sits strictly below `issuer-backend`
 * and strictly above `eoa`. That is the adopted owner ruling: an external
 * validator quorum is known-but-weak — no stronger than a named issuer backend,
 * and never stronger than a named multisig — but a rotating quorum that must
 * collude is still a harder failure than one unattested single key.
 */
function bridgeAuthoritySeverity(
  authority: NonNullable<ControlOverlay["authority"]>,
  authorityModel = authority.model,
): number {
  const required = effectiveAuthoritySignatureRequirement(authority);
  const model = authority.weightedQuorum ? required === null ? "unknown" : required === 1 ? "eoa" : authorityModel : authorityModel;
  return {
    none: 0,
    multisig: 1,
    governance: 1,
    contract: 2,
    "issuer-backend": 3,
    "validator-quorum": 4,
    "chain-consensus": 4,
    eoa: 5,
    unknown: 6,
  }[model];
}

function compareBridgeAuthorityWeakness(
  left: NonNullable<ControlOverlay["authority"]>,
  right: NonNullable<ControlOverlay["authority"]>,
): number {
  const severity = bridgeAuthoritySeverity(right) - bridgeAuthoritySeverity(left);
  if (severity !== 0) return severity;
  if (left.model === "eoa" && right.weightedQuorum) return -1;
  if (right.model === "eoa" && left.weightedQuorum) return 1;
  if (left.model === "multisig" && right.model !== "multisig") return -1;
  if (right.model === "multisig" && left.model !== "multisig") return 1;
  if (left.model === "multisig" && right.model === "multisig") {
    if (!left.weightedQuorum && !right.weightedQuorum) {
      const leftRatio = left.threshold === null ? 0 : left.threshold.required / left.threshold.total;
      const rightRatio = right.threshold === null ? 0 : right.threshold.required / right.threshold.total;
      return leftRatio - rightRatio ||
        (left.threshold?.required ?? 0) - (right.threshold?.required ?? 0) ||
        (left.threshold?.total ?? 0) - (right.threshold?.total ?? 0);
    }
    const leftRequired = effectiveAuthoritySignatureRequirement(left) ?? 0;
    const rightRequired = effectiveAuthoritySignatureRequirement(right) ?? 0;
    return leftRequired - rightRequired || compareText(left.authorityKey, right.authorityKey);
  }
  return compareText(left.authorityKey, right.authorityKey);
}

/**
 * Exported for direct unit coverage: the unattributed-authority fallback cannot be
 * reached through fixtures while every authored control yields an authority.
 */
export function mergedBridgeAuthority(
  entries: readonly StructuredBridgeOverlayEntry[],
  routeId: string,
): ControlOverlay["authority"] {
  const authorities = entries.map((entry) => entry.overlay.authority).filter(
    (authority): authority is NonNullable<ControlOverlay["authority"]> => authority !== null,
  );
  if (authorities.length === 0) {
    return { authorityKey: `bridge-route:${routeId}`, model: "unknown", threshold: null };
  }
  return [...authorities].sort(compareBridgeAuthorityWeakness)[0]!;
}

function mergedBridgeKeyCustody(
  entries: readonly StructuredBridgeOverlayEntry[],
): ControlOverlay["keyCustody"] {
  const values = entries.map((entry) => entry.overlay.keyCustody);
  return values.every((value) => value === values[0]) ? values[0]! : "unknown";
}

function mergedBridgeModulesOrGuards(
  entries: readonly StructuredBridgeOverlayEntry[],
): ControlOverlay["modulesOrGuards"] {
  const values = entries.map((entry) => entry.overlay.modulesOrGuards);
  if (values.includes("present")) return "present";
  return values.every((value) => value === values[0]) ? values[0]! : "unknown";
}


function mergedBridgeFailureDomains(
  entries: readonly StructuredBridgeOverlayEntry[],
  bridgeReach: NonNullable<ControlOverlay["bridgeReach"]>,
): ControlOverlay["failureDomains"] {
  const domains = new Map<string, ControlOverlay["failureDomains"][number]>();
  for (const entry of entries) {
    for (const domain of entry.overlay.failureDomains) {
      domains.set(`${domain.kind}:${domain.key}`, domain);
    }
  }
  // A control past its review date is not an entry, but the bridge it names still reaches this chain.
  const named = new Set([...domains.values()].map((domain) => bridgeNetworkKey(domain.key)));
  for (const { key } of bridgeReach) {
    if (!named.has(key)) domains.set(`bridge-route:${key}`, { kind: "bridge-route", key });
  }
  return [...domains.values()].sort((left, right) =>
    compareText(`${left.kind}:${left.key}`, `${right.kind}:${right.key}`),
  );
}

function structuredBridgeRouteControl(
  assetId: string,
  route: BridgeRouteDeployment,
  entries: readonly StructuredBridgeOverlayEntry[],
  materialSupplyShare: number | null,
  routeObservationCurrent = true,
  bridgeReach: NonNullable<ControlOverlay["bridgeReach"]> = [],
): ControlOverlay {
  if (entries.length === 0) throw new Error(`Missing structured bridge overlays for ${route.id}`);
  const capabilities = [...new Set(entries.flatMap((entry) => entry.overlay.capabilities))].sort(compareText);
  const capSemantics = routeObservationCurrent
    ? mergedBridgeCapSemantics(entries)
    : { kind: "unknown" as const, bound: null };
  const claims = entries.map((entry) => entry.overlay.claimImpairment);
  // Joining capabilities can worsen the loss, but cannot settle one that a
  // contributor leaves explicitly unknown.
  if (!entries.some((entry) => entry.overlay.executionScopeComplete === true)) claims.push(bridgeClaimImpairment(capabilities, capSemantics));
  const claimImpairment = !routeObservationCurrent
    ? "unknown" as const
    : claims.includes("unbounded") ? "unbounded" : claims.includes("unknown") ? "unknown" : claims.includes("bounded") ? "bounded" : "none";
  const delays = entries.map((entry) => entry.overlay.delaySec ?? 0);
  const controlIds = entries.map((entry) => entry.sourceControl.id).sort(compareText);
  // Authored identity, independent of the digest above: one authored id for a
  // single-control lane, `"*"` plus the contributor set for a merged lane. The
  // contributor set is published separately so review coverage stays
  // per-control and an added control inherits nothing.
  const authoredControlIds = [...new Set(controlIds)].sort(compareText);
  const deploymentId = normalizedBridgeDeploymentId(route.id);
  const nativeRoute = !isBridgeRepresentationRoute(route, { controls: entries.map((entry) => entry.sourceControl) }, assetId);
  return {
    controlKey: `bridge-meta:${assetId}:${domainDigest(
      "safety-score-v9.structured-bridge-route-control-key.v1",
      { controlIds, routeId: deploymentId },
    ).slice(0, 20)}`,
    deploymentKey: deploymentId,
    authoredControlId: authoredControlIds.length === 1 ? authoredControlIds[0]! : "*",
    ...(authoredControlIds.length > 1 ? { authoredControlIds } : {}),
    controlKind: "bridge",
    // Canonical-side bridge controls are retained as global claim facts. They
    // still contribute their capabilities, authority, custody, incident, and
    // failure-domain evidence, but the native liability is not a separate
    // bridge deployment whose missing share should create a materiality gap.
    scope: nativeRoute ? "global" : "deployment",
    // One economic fact per route. A pause remains an access power in the
    // authored control, never the mechanism for a loss we cannot attribute.
    capabilities: claimImpairment !== "none" && capabilities.length === 1 && capabilities[0] === "freeze" ? [] : capabilities,
    capSemantics,
    claimImpairment,
    economicLossScope:
      claimImpairment === "none"
        ? "access-only"
        : nativeRoute
          ? "global-claim"
          : "deployment",
    authority: mergedBridgeAuthority(entries, deploymentId),
    delaySec: Math.min(...delays),
    materialSupplyShare,
    // A representation without a record counts in full anyway.
    ...(bridgeReach.length > 0 && (nativeRoute || entries.some((entry) => entry.sourceControl.outsiderReach)) ? { bridgeReach } : {}),
    keyCustody: mergedBridgeKeyCustody(entries),
    ...(entries.some(entry => entry.overlay.keyCustodyReviewUnavailable === true)
      ? { keyCustodyReviewUnavailable: true } : {}),
    modulesOrGuards: mergedBridgeModulesOrGuards(entries),
    ...(entries.some((entry) => entry.overlay.executionScope) ? {
      executionScopeContributors: entries.map((entry) => ({
        authorityKey: entry.overlay.authority?.authorityKey ?? `bridge-control:${entry.sourceControl.id}`,
        ...(entry.overlay.executionScope ? { scope: entry.overlay.executionScope } : {}),
      })),
      executionScopeComplete: entries.every((entry) => entry.overlay.executionScopeComplete === true),
      moduleImpact: entries.every((entry) => entry.overlay.moduleImpact === "verified-noninterfering" || entry.overlay.modulesOrGuards !== "present") ? "verified-noninterfering" as const : "unresolved" as const,
      scopeDiagnostics: [...new Set(entries.flatMap((entry) => entry.overlay.scopeDiagnostics ?? ["execution-scope-unreviewed"]))].sort(compareText),
    } : {}),
    // Independent incident reviews are routed only after bridge aggregation.
    incidentState: "unknown",
    failureDomains: mergedBridgeFailureDomains(entries, nativeRoute ? bridgeReach : []),
  };
}

function bridgeControl(
  assetId: string,
  route: BridgeRouteDeployment,
  materialSupplyShare: number | null,
  reviewEvidenceCurrent = true,
): ControlOverlay | null {
  if (!isBridgeRepresentationRoute(route, undefined, assetId)) return null;
  const deploymentId = normalizedBridgeDeploymentId(route.id);
  const capabilities: ControlOverlay["capabilities"] =
    route.issuanceModel === "bridge-representation" || route.issuanceModel === "wrapped-representation"
      ? ["bridge-mint"]
      : [];
  const authorityKey = route.controllerAddress
    ? `${route.controllerChain}:${route.controllerAddress.toLowerCase()}`
    : (route.failureDomainKeys?.[0] ?? `bridge-route:${deploymentId}`);
  const mintsRepresentation = capabilities.includes("bridge-mint");
  const reviewed = reviewEvidenceCurrent && route.reviewDisposition === "reviewed";
  return {
    controlKey: `bridge-meta:${assetId}:${domainDigest("safety-score-v9.bridge-control-key.v1", deploymentId).slice(0, 20)}`,
    deploymentKey: deploymentId,
    controlKind: "bridge",
    scope: "deployment",
    capabilities,
    capSemantics: !reviewed
      ? { kind: "unknown", bound: null }
      : mintsRepresentation
        ? { kind: "unbounded", bound: null }
        : { kind: "not-applicable", bound: null },
    claimImpairment: !reviewed ? "unknown" : mintsRepresentation ? "unbounded" : "bounded",
    economicLossScope: "deployment",
    authority: { authorityKey, model: route.controllerAddress ? "contract" : "unknown", threshold: null },
    delaySec: null,
    materialSupplyShare,
    // Bridge-route controls carry no reviewed key-custody or Safe-module facts;
    // the mint-authority review owns both vocabularies.
    keyCustody: "unknown",
    modulesOrGuards: "unknown",
    // Route review is not an independently scoped incident disposition.
    incidentState: "unknown",
    failureDomains: (route.failureDomainKeys?.length ? route.failureDomainKeys : [deploymentId])
      .map((key) => ({ kind: "bridge-route" as const, key }))
      .sort((left, right) => compareText(left.key, right.key)),
  };
}

function structuredBridgeControl(
  assetId: string,
  route: BridgeRouteDeployment,
  control: BridgeRouteControl,
  materialSupplyShare: number | null,
  clockSec: number,
  reviewComplete: boolean,
  routeObservationCurrent = true,
): ControlOverlay {
  const deploymentId = normalizedBridgeDeploymentId(route.id);
  const projection = compileReviewedControlScope(control.executionScope, `${control.controllerChain ?? "chain-unresolved"}:${control.controllerAddress ?? ""}`, assetId, clockSec, V9_REVIEW_EVIDENCE_MAX_AGE_SEC);
  const coarseCapabilities = bridgeControlCapabilities(control);
  const capabilities = control.executionScope && projection.complete
    ? [...new Set(projection.paths.flatMap((path) => path.capabilities))].sort(compareText)
    : [...new Set([...coarseCapabilities, ...provenControlPathsOn(projection, deploymentId).flatMap((path) => path.capabilities)])].sort(compareText);
  const legacyCap = bridgeCapSemantics(control, capabilities);
  const legacySemantics = { capSemantics: legacyCap, claimImpairment: bridgeClaimImpairment(capabilities, legacyCap) };
  const resolvedSemantics = projection.complete
    ? reviewedControlScopeSemantics(projection.paths)
    : partialControlScopeSemantics(legacySemantics, projection, deploymentId);
  const { capSemantics, claimImpairment } = routeObservationCurrent
    ? resolvedSemantics
    : { capSemantics: { kind: "unknown" as const, bound: null }, claimImpairment: "unknown" as const };
  // A closure-proven sibling can admit this inventory entry, but cannot renew
  // the parent review or this control's own technical-custody evidence.
  const keyCustody = reviewComplete && routeObservationCurrent ? reviewedKeyCustody(control.keyCustodyAttestation, clockSec) : "unknown";
  return {
    controlKey: `bridge-meta:${assetId}:${domainDigest(
      "safety-score-v9.structured-bridge-control-key.v1",
      { controlId: control.id, routeId: deploymentId },
    ).slice(0, 20)}`,
    deploymentKey: deploymentId,
    authoredControlId: control.id,
    controlKind: "bridge",
    scope: "deployment",
    capabilities,
    capSemantics,
    claimImpairment,
    economicLossScope: claimImpairment === "none" ? "access-only" : "deployment",
    authority: bridgeAuthority(control, deploymentId),
    delaySec: projection.complete ? (projection.paths.length > 0 ? Math.min(...projection.paths.map((path) => path.unavoidableDelaySec ?? 0)) : null) : control.timelockDelaySec ?? null,
    materialSupplyShare,
    keyCustody,
    ...(control.keyCustodyAttestation?.kind === "hardware-wallet" && keyCustody === "unknown"
      ? { keyCustodyReviewUnavailable: true } : {}),
    modulesOrGuards: control.modulesOrGuardsStatus ?? "unknown",
    ...(control.executionScope ? {
      executionScope: control.executionScope,
      executionScopeComplete: projection.complete,
      moduleImpact: projection.moduleImpact,
      scopeDiagnostics: projection.diagnostics.sort(compareText),
    } : {}),
    ...(control.weightedQuorum && !weightedReviewIsCurrent(control.weightedQuorum, clockSec, V9_REVIEW_EVIDENCE_MAX_AGE_SEC)
      ? { authority: { ...bridgeAuthority(control, deploymentId)!, weightedQuorum: { ...control.weightedQuorum, status: "unknown" as const } } } : {}),
    incidentState: "unknown",
    failureDomains: bridgeFailureDomains(route, control),
  };
}

function unmatchedBridgeControl(
  assetId: string,
  route: NonNullable<ExtensionAsset["supplyReview"]>["selectedBridgeRoutes"][number],
): ControlOverlay {
  return {
    controlKey: `bridge-supply:${assetId}:${domainDigest("safety-score-v9.unmatched-bridge-control-key.v1", route.deploymentRouteKey).slice(0, 20)}`,
    deploymentKey: route.deploymentRouteKey,
    controlKind: "bridge",
    scope: "deployment",
    capabilities: [],
    capSemantics: { kind: "unknown", bound: null },
    claimImpairment: "unknown",
    economicLossScope: "deployment",
    authority: {
      authorityKey: `bridge-route:${route.deploymentRouteKey}`,
      model: "unknown",
      threshold: null,
    },
    delaySec: null,
    materialSupplyShare: route.supplyShare,
    keyCustody: "unknown",
    modulesOrGuards: "unknown",
    incidentState: "unknown",
    failureDomains: [{ kind: "bridge-route", key: route.deploymentRouteKey }],
  };
}

function representationGroupId(
  assetId: string,
  deploymentRouteKey: string,
): string | null {
  const prefix = `${V9_REPRESENTATION_GROUP_ROUTE_PREFIX}${assetId}:`;
  return deploymentRouteKey.startsWith(prefix) &&
    deploymentRouteKey.length > prefix.length
    ? deploymentRouteKey.slice(prefix.length)
    : null;
}

/**
 * A pooled liability is exposed to every destination authority, not to the
 * common adapter's signing model. Missing member research poisons the aggregate;
 * otherwise retain the weakest model and the minimum cryptographic quorum.
 */
function representationGroupAuthority(
  members: readonly ControlOverlay[],
  routeKey: string,
  reviewed: boolean,
): ControlOverlay["authority"] {
  const unknown: NonNullable<ControlOverlay["authority"]> = {
    authorityKey: `bridge-route:${routeKey}`, model: "unknown", threshold: null,
  };
  let weakest: NonNullable<ControlOverlay["authority"]> | null = null;
  for (const member of members) {
    const authority = member.authority;
    if (!reviewed || authority === null || authority.model === "unknown" ||
        ((authority.model === "multisig" || authority.weightedQuorum) &&
          effectiveAuthoritySignatureRequirement(authority) === null)) return unknown;
    if (weakest === null) {
      weakest = authority;
      continue;
    }
    const required = effectiveAuthoritySignatureRequirement(authority);
    const weakestRequired = effectiveAuthoritySignatureRequirement(weakest);
    // A uniform 1-of-N roster is still single-key reach, just like a weighted
    // quorum whose minimum signature set contains one key.
    const weakness = bridgeAuthoritySeverity(authority, required === 1 ? "eoa" : authority.model) -
      bridgeAuthoritySeverity(weakest, weakestRequired === 1 ? "eoa" : weakest.model);
    const signatures = (required ?? 0) - (weakestRequired ?? 0);
    if (weakness > 0 || (weakness === 0 &&
        (signatures < 0 || (signatures === 0 && compareBridgeAuthorityWeakness(authority, weakest) < 0)))) {
      weakest = authority;
    }
  }
  return weakest ?? unknown;
}

function representationGroupBridgeControl(
  assetId: string,
  route: NonNullable<
    ExtensionAsset["supplyReview"]
  >["selectedBridgeRoutes"][number],
  failureDomains: readonly V9FailureDomainRef[],
  memberControls: readonly ControlOverlay[],
  membersReviewed: boolean,
): ControlOverlay {
  const reviewed = route.reviewState === "selected-reviewed" && membersReviewed;
  const domains = new Map<string, V9FailureDomainRef>();
  for (const domain of failureDomains) domains.set(`${domain.kind}:${domain.key}`, domain);
  for (const member of memberControls) {
    for (const domain of member.failureDomains) domains.set(`${domain.kind}:${domain.key}`, domain);
  }
  return {
    controlKey: `bridge-group:${assetId}:${domainDigest(
      "safety-score-v9.representation-group-bridge-control-key.v1",
      route.deploymentRouteKey,
    ).slice(0, 20)}`,
    deploymentKey: route.deploymentRouteKey,
    controlKind: "bridge",
    scope: "deployment",
    capabilities: [...new Set(memberControls.flatMap((member) => member.capabilities))].sort(compareText),
    capSemantics: reviewed
      ? { kind: "unbounded", bound: null }
      : { kind: "unknown", bound: null },
    claimImpairment: reviewed ? "unbounded" : "unknown",
    economicLossScope: reviewed ? "deployment" : "unknown",
    authority: representationGroupAuthority(memberControls, route.deploymentRouteKey, reviewed),
    delaySec: memberControls.some((member) => member.delaySec == null)
      ? null : Math.min(...memberControls.map((member) => member.delaySec!)),
    materialSupplyShare: route.supplyShare,
    // Pooling supplies no custody or independence credit. Proven extensions and
    // execution-scope uncertainty must survive even when a different member has
    // the weakest signing model.
    keyCustody: "unknown",
    modulesOrGuards: memberControls.some((member) => member.modulesOrGuards === "present") ? "present" : "unknown",
    ...(memberControls.some((member) => member.executionScope) ? {
      executionScopeContributors: memberControls.map((member) => ({
        authorityKey: member.authority?.authorityKey ?? `bridge-control:${member.controlKey}`,
        ...(member.executionScope ? { scope: member.executionScope } : {}),
      })),
      executionScopeComplete: memberControls.every((member) => member.executionScopeComplete === true),
      moduleImpact: memberControls.every((member) => member.moduleImpact === "verified-noninterfering" || member.modulesOrGuards !== "present") ? "verified-noninterfering" as const : "unresolved" as const,
      scopeDiagnostics: [...new Set(memberControls.flatMap((member) => member.scopeDiagnostics ?? ["execution-scope-unreviewed"]))].sort(compareText),
    } : {}),
    incidentState: "unknown",
    failureDomains: [...domains.values()].sort((left, right) =>
      compareText(`${left.kind}:${left.key}`, `${right.kind}:${right.key}`),
    ),
  };
}

function canonicalRouteChain(routeId: string): string | null {
  const separator = routeId.indexOf(":");
  return separator > 0 ? resolveChainId(routeId.slice(0, separator)) : null;
}

/**
 * Proves that every unresolved exact deployment is independently below the
 * deployment threshold. Shares are intentionally not summed: each row has a
 * distinct deployment-scoped failure domain. Uncanonicalized raw labels are
 * the exception and arrive as one conservative pooled row.
 */
function hasCompleteSubthresholdBridgeInventory(
  assetId: string,
  profileRoutes: readonly BridgeRouteDeployment[],
  controls: readonly ControlOverlay[],
  supplyReview: ExtensionAsset["supplyReview"],
  clockSec: number,
): boolean {
  if (supplyReview === null || supplyReview.selectedBridgeRoutes.length === 0) return false;
  const rows = supplyReview.selectedBridgeRoutes;
  const exclusions = providerRowExclusionShares(assetId, supplyReview);
  const totalRowShare = rows.reduce((sum, row) => sum + row.supplyShare, 0);
  const aggregateShare =
    supplyReview.selectedRouteSupplyShare +
    supplyReview.unreviewedRouteSupplyShare +
    supplyReview.unknownRouteSupplyShare;
  if (Math.abs(totalRowShare - 1) > 0.000001 || Math.abs(aggregateShare - 1) > 0.000001) return false;
  for (const row of rows) {
    if (!row.deploymentRouteKey.startsWith(V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX)) continue;
    // The chain row is an upper bound on every candidate deployment's share on
    // that chain, so a sub-threshold ambiguous row cannot hide a material
    // deployment. It is accepted only when every candidate route is reviewed:
    // identity is known and only the within-chain split is unmeasured. Shares
    // are still not summed across rows.
    const scopedKey = row.deploymentRouteKey.slice(V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX.length);
    const separator = scopedKey.indexOf(":");
    if (separator <= 0) return false;
    const chain = scopedKey.slice(separator + 1);
    const candidateRoutes = profileRoutes.filter((route) => canonicalRouteChain(route.id) === chain);
    if (
      row.supplyShare >= DEPLOYMENT_MATERIAL_SHARE_THRESHOLD ||
      row.supplyShare >= COMMON_MODE_MATERIAL_SHARE_THRESHOLD ||
      candidateRoutes.length < 2 ||
      candidateRoutes.some((route) => route.reviewDisposition !== "reviewed" || bridgeRouteObservationState(route, clockSec) !== "current")
    ) {
      return false;
    }
  }

  const controlsByDeployment = new Map<string, ControlOverlay[]>();
  for (const control of controls) {
    controlsByDeployment.set(control.deploymentKey, [
      ...(controlsByDeployment.get(control.deploymentKey) ?? []),
      control,
    ]);
  }

  const exactRowsByDeployment = new Map(rows.map((row) => [row.deploymentRouteKey, row]));
  for (const row of rows) {
    if (
      row.deploymentRouteKey.startsWith(
        V9_REPRESENTATION_GROUP_ROUTE_PREFIX,
      )
    ) {
      const joinedControls = controlsByDeployment.get(row.deploymentRouteKey) ?? [];
      const control = joinedControls.length === 1 ? joinedControls[0] : undefined;
      if (
        row.reviewState !== "selected-reviewed" ||
        control === undefined ||
        control.scope !== "deployment" ||
        control.economicLossScope !== "deployment" ||
        control.materialSupplyShare === null ||
        Math.abs(control.materialSupplyShare - row.supplyShare) >
          0.000001 ||
        row.supplyShare >= DEPLOYMENT_MATERIAL_SHARE_THRESHOLD ||
        row.supplyShare >= COMMON_MODE_MATERIAL_SHARE_THRESHOLD
      ) {
        return false;
      }
      continue;
    }
    if (row.reviewState === "selected-reviewed") continue;
    // Sub-threshold unmatched rows are accepted supply evidence rather than
    // unknown-identity controls; material rows keep the fail-closed join below.
    if (exclusions.byDeployment.has(row.deploymentRouteKey) || classifyBridgeSupplyRow(row) !== "control-required") continue;
    const joinedControls = controlsByDeployment.get(row.deploymentRouteKey) ?? [];
    const control = joinedControls.length === 1 ? joinedControls[0] : undefined;
    if (
      control === undefined ||
      control.scope !== "deployment" ||
      control.economicLossScope !== "deployment" ||
      control.materialSupplyShare === null ||
      Math.abs(control.materialSupplyShare - row.supplyShare) > 0.000001 ||
      control.materialSupplyShare >= DEPLOYMENT_MATERIAL_SHARE_THRESHOLD
    ) {
      return false;
    }
  }

  const presentCanonicalChains = new Set<string>();
  for (const row of rows) {
    if (row.deploymentRouteKey.startsWith(V9_UNMATCHED_CHAIN_ROUTE_PREFIX)) {
      const scopedKey = row.deploymentRouteKey.slice(V9_UNMATCHED_CHAIN_ROUTE_PREFIX.length);
      const separator = scopedKey.indexOf(":");
      if (separator <= 0) return false;
      presentCanonicalChains.add(scopedKey.slice(separator + 1));
      continue;
    }
    if (row.deploymentRouteKey.startsWith(V9_UNCANONICALIZED_CHAIN_POOL_ROUTE_PREFIX)) continue;
    if (row.deploymentRouteKey.startsWith(V9_REPRESENTATION_GROUP_ROUTE_PREFIX)) continue;
    const chain = canonicalRouteChain(row.deploymentRouteKey);
    if (chain !== null) presentCanonicalChains.add(chain);
  }

  for (const route of profileRoutes) {
    if (route.reviewDisposition === "reviewed") continue;
    if (exactRowsByDeployment.has(route.id)) continue;
    const chain = canonicalRouteChain(route.id);
    const joinedControls = controlsByDeployment.get(normalizedBridgeDeploymentId(route.id)) ?? [];
    const control = joinedControls.length === 1 ? joinedControls[0] : undefined;
    if (
      chain === null ||
      presentCanonicalChains.has(chain) ||
      control === undefined ||
      control.materialSupplyShare !== 0
    ) {
      return false;
    }
  }
  return true;
}

/**
 * A native census can forgive only unmatched dust, not a missing representation
 * review or a controlled supply row. The supply book is never rewritten here.
 */
function hasReviewedNativeDustInventory(
  profile: BridgeRouteRiskProfile,
  supplyReview: ExtensionAsset["supplyReview"],
  clockSec: number,
): boolean {
  const census = profile.nativeInventoryReview;
  if (
    census?.kind !== "exhaustive-material-native-census" ||
    census.exhaustive !== true ||
    census.sources.length === 0 ||
    profile.confidence !== "verified" ||
    researchReviewObservationState(census.reviewedAt, clockSec) !== "current" ||
    supplyReview === null
  ) return false;
  const nativeIds = new Set(census.routeIds.map(normalizedBridgeDeploymentId));
  const profileRoutes = profile.routes ?? [];
  if (
    nativeIds.size === 0 ||
    nativeIds.size !== census.routeIds.length ||
    nativeIds.size !== profileRoutes.length ||
    profileRoutes.some((route) =>
      !nativeIds.has(normalizedBridgeDeploymentId(route.id)) ||
      route.reviewDisposition !== "reviewed" ||
      route.routeClass !== "native" ||
      route.issuanceModel !== "native-issuance")
  ) return false;
  const dustMax = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.nativeInventoryUnmatchedDustShareMax;
  return supplyReview.selectedBridgeRoutes.every((row) =>
    Number.isFinite(row.supplyShare) && row.supplyShare >= 0 &&
    (row.reviewState === "unmatched"
      ? row.supplyShare <= dustMax
      : row.reviewState === "selected-reviewed" &&
        row.reviewedRouteKind === "native" &&
        nativeIds.has(normalizedBridgeDeploymentId(row.deploymentRouteKey))));
}

type BridgeJoinChainRows = Readonly<Record<string, { current: number }>>;

function bridgeJoinSharesReconcile(left: number, right: number): boolean {
  return Math.abs(left - right) <= 0.000001;
}

/**
 * ODR-D5a: name the selected supply rows this asset cannot show joined to one
 * proven bridge control, so the residue carriers' `BRIDGE_MATERIALITY` work
 * item points at a `deploymentRouteKey` instead of leaving the reader to
 * re-derive the join. This mirrors the row branches of the evaluator's
 * completeness proof (`evaluateV9SubthresholdUnresolvedBridgeJoins`) over the
 * facts the producer can see; the two forgiven sub-threshold branches are
 * skipped so a clean asset records nothing. It is diagnostics only — the
 * evaluator remains the sole authority on the verdict.
 */
function buildUnprovenRouteJoins(
  assetId: string,
  supplyReview: ExtensionAsset["supplyReview"],
  bridgeControls: readonly ControlOverlay[],
): V9BridgeSupplyRouteJoinV1[] {
  const exclusions = supplyReview === null ? null : providerRowExclusionShares(assetId, supplyReview);
  const controlsByDeployment = new Map<string, ControlOverlay[]>();
  for (const control of bridgeControls) {
    if (control.controlKind !== "bridge") continue;
    controlsByDeployment.set(control.deploymentKey, [
      ...(controlsByDeployment.get(control.deploymentKey) ?? []),
      control,
    ]);
  }
  const fullCeilingShare = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.unresolvedDeploymentFullCeilingSharePct / 100;
  // Every bridge overlay still has an unknown incident disposition here.
  // Independent incident routing runs downstream, so none is fully resolved.
  const reviewedUnresolvedDeploymentKeys = new Set(
    bridgeControls.filter((control) =>
      control.scope === "deployment" && control.economicLossScope === "deployment")
      .map((control) => control.deploymentKey),
  );
  const cohortShare = supplyReview?.unknownRouteSupplyShare == null || supplyReview.unreviewedRouteSupplyShare == null
    ? null
    : supplyReview.unknownRouteSupplyShare + supplyReview.unreviewedRouteSupplyShare +
      supplyReview.selectedBridgeRoutes.reduce((sum, row) => sum +
        (row.reviewState === "selected-reviewed" && reviewedUnresolvedDeploymentKeys.has(row.deploymentRouteKey)
          ? row.supplyShare : 0), 0);
  const excludedShare = (exclusions?.unknown ?? 0) + (exclusions?.unreviewed ?? 0);
  const canRelaxUnresolvedRows = cohortShare !== null && Math.max(0, cohortShare - excludedShare) < fullCeilingShare;
  const unproven: V9BridgeSupplyRouteJoinV1[] = [];
  for (const row of supplyReview?.selectedBridgeRoutes ?? []) {
    if (exclusions?.byDeployment.has(row.deploymentRouteKey)) continue;
    // Accepted bounded rows are not join failures.
    if (canRelaxUnresolvedRows && classifyBridgeSupplyRow(row) !== "control-required") continue;
    const joined = controlsByDeployment.get(row.deploymentRouteKey) ?? [];
    const single = joined.length === 1 ? joined[0]! : null;
    const proven = (() => {
      if (row.reviewState === "selected-reviewed") {
        if (row.reviewedRouteKind === "native") return joined.length === 0;
        if (row.reviewedRouteKind !== "controlled" || single === null) return false;
        return (
          single.scope === "deployment" &&
          canRelaxUnresolvedRows &&
          single.economicLossScope === "deployment" &&
          single.materialSupplyShare !== null &&
          single.materialSupplyShare < fullCeilingShare &&
          bridgeJoinSharesReconcile(single.materialSupplyShare, row.supplyShare)
        );
      }
      if (single === null) return false;
      return (
        canRelaxUnresolvedRows &&
        single.scope === "deployment" &&
        single.economicLossScope === "deployment" &&
        single.materialSupplyShare !== null &&
        bridgeJoinSharesReconcile(single.materialSupplyShare, row.supplyShare) &&
        single.materialSupplyShare < fullCeilingShare
      );
    })();
    if (proven) continue;
    unproven.push({
      deploymentRouteKey: row.deploymentRouteKey,
      reviewState: row.reviewState,
      reviewedRouteKind: row.reviewedRouteKind ?? null,
      supplyShare: row.supplyShare,
      joinedControlKeys: [...new Set(joined.map((control) => control.controlKey))].sort(compareText),
      joinedControlSemanticsResolved: single === null ? null : false,
      joinedControlSupplyShare: single === null ? null : single.materialSupplyShare,
    });
  }
  return unproven.sort((left, right) => compareText(left.deploymentRouteKey, right.deploymentRouteKey));
}

function buildBridgeJoinDiagnostics(
  assetId: string,
  profileRoutes: readonly BridgeRouteDeployment[],
  chainRows: BridgeJoinChainRows | undefined,
  supplyReview: ExtensionAsset["supplyReview"],
  bridgeClaimControls: readonly ControlOverlay[],
  applicabilityBranch: V9BridgeJoinDiagnosticsV1["applicabilityBranch"],
  unprovenRouteJoins: readonly V9BridgeSupplyRouteJoinV1[] = [],
  censusDiagnostics: readonly V9DeploymentSupplyCensusDiagnosticV1[] = [],
): V9BridgeJoinDiagnosticsV1 {
  const routeCountByChain = new Map<string, number>();
  for (const route of profileRoutes) {
    const chain = canonicalRouteChain(route.id);
    if (chain === null) continue;
    routeCountByChain.set(chain, (routeCountByChain.get(chain) ?? 0) + 1);
  }

  const canonicalSupplyChains = new Set<string>();
  const unreconciled = unreconciledProviderDestination(assetId, chainRows ?? {});
  const unmatchedRowIdentities = new Set<string>();
  const selectedRows = supplyReview?.selectedBridgeRoutes ?? [];
  const reviewedNativeRows = selectedRows.filter(
    (row) => row.reviewState === "selected-reviewed" && row.reviewedRouteKind === "native",
  );
  const reviewedNativeChains = new Set(
    reviewedNativeRows.map((row) => canonicalRouteChain(row.deploymentRouteKey)),
  );
  for (const rawChain of Object.keys(chainRows ?? {}).sort(compareText)) {
    const chain = resolveChainId(rawChain);
    if (chain === null) {
      unmatchedRowIdentities.add(rawChain);
      continue;
    }
    canonicalSupplyChains.add(chain);
    if (chain === unreconciled || ((routeCountByChain.get(chain) ?? 0) !== 1 && !reviewedNativeChains.has(chain))) {
      unmatchedRowIdentities.add(rawChain);
    }
  }

  const fallbackCanonicalSupplyRows = new Set(
    selectedRows
      .filter((row) => row.reviewState === "selected-reviewed")
      .map((row) => canonicalRouteChain(row.deploymentRouteKey))
      .filter((chain): chain is string => chain !== null),
  );
  const canonicalSupplyRowCount =
    chainRows === undefined ? fallbackCanonicalSupplyRows.size : canonicalSupplyChains.size;
  const reviewedNativeSupplyShare = Math.min(
    1,
    reviewedNativeRows.reduce((sum, row) => sum + row.supplyShare, 0),
  );

  return {
    profileRouteCount: profileRoutes.length,
    canonicalSupplyRowCount,
    unmatchedRowIdentities: [...unmatchedRowIdentities].sort(compareText),
    reviewedNativeCoverage: {
      reviewedRowCount: reviewedNativeRows.length,
      canonicalSupplyRowCount,
      supplyShare: reviewedNativeSupplyShare,
      complete:
        canonicalSupplyRowCount > 0 &&
        unmatchedRowIdentities.size === 0 &&
        reviewedNativeRows.length === canonicalSupplyRowCount &&
        reviewedNativeSupplyShare >= 1 - 0.000001,
    },
    bridgeClaimControls: [...new Set(bridgeClaimControls.map((control) => control.controlKey))].sort(compareText),
    applicabilityBranch,
    unprovenRouteJoins: [...unprovenRouteJoins],
    // Optional on the wire: only a run that actually admitted or rejected a
    // census packet records the band (byte-identical absence otherwise).
    ...(censusDiagnostics.length === 0 ? {} : { deploymentSupplyCensus: [...censusDiagnostics] }),
  };
}

function collectActiveIncidentBridgeControls(
  assetId: string,
  profile: BridgeRouteRiskProfile,
  profileRoutes: readonly BridgeRouteDeployment[],
  routesById: ReadonlyMap<string, BridgeRouteDeployment>,
  supplyReview: ExtensionAsset["supplyReview"],
  clockSec: number,
  activeBridgeControlIncidents: readonly V9ControlIncident[],
): ControlOverlay[] {
  const structuredEntries = (profile.controls ?? []).flatMap((control) => {
    const routeIds = [...new Set(control.routeRefs.map(normalizedBridgeDeploymentId))];
    return routeIds.flatMap((routeId) => {
      const route = routesById.get(routeId);
      if (!route) return [];
      return [{
        sourceControl: control,
        overlay: structuredBridgeControl(
          assetId,
          route,
          control,
          safetyScoreV9RouteSupplyShare(supplyReview ?? null, routeId),
          clockSec,
          false,
        ),
      } satisfies StructuredBridgeOverlayEntry];
    });
  });
  const structuredRouteIds = new Set(structuredEntries.map((entry) => entry.overlay.deploymentKey));
  const structuredByDeployment = new Map<string, StructuredBridgeOverlayEntry[]>();
  for (const entry of structuredEntries) {
    structuredByDeployment.set(entry.overlay.deploymentKey, [
      ...(structuredByDeployment.get(entry.overlay.deploymentKey) ?? []),
      entry,
    ]);
  }
  const structuredRouteControls: ControlOverlay[] = [];
  for (const [routeId, entries] of structuredByDeployment) {
    const route = routesById.get(routeId);
    if (!route) continue;
    // Keep the stale incident but withhold the route's reviewed economics.
    structuredRouteControls.push(structuredBridgeRouteControl(
      assetId, route, entries, safetyScoreV9RouteSupplyShare(supplyReview ?? null, routeId), false,
    ));
  }
  const routeControls = profileRoutes
    .filter((route) => !structuredRouteIds.has(normalizedBridgeDeploymentId(route.id)))
    .map((route) =>
      bridgeControl(
        assetId,
        route,
        safetyScoreV9RouteSupplyShare(supplyReview ?? null, normalizedBridgeDeploymentId(route.id)),
        false,
      ),
    )
    .filter((control): control is ControlOverlay => control !== null);
  return [...structuredRouteControls, ...routeControls]
    .filter((control) =>
      activeBridgeControlIncidents.some((incident) => controlIncidentMatchesScope(incident, control)),
    )
    .sort((left, right) => compareText(left.controlKey, right.controlKey));
}

export function adaptBridgeReview(
  meta: V9ExtensionRegistryMeta,
  supplyReview: ExtensionAsset["supplyReview"],
  deployedChainCount: number,
  evidence: ReviewEvidenceBuilder,
  clockSec: number,
  chainRows?: BridgeJoinChainRows,
  /**
   * The census packet outcomes returned by `buildSafetyScoreV9SupplyAdmission`
   * for this asset. A rejected packet yields no supply review to carry them, so
   * they travel beside it and are never retained module-side.
   */
  censusDiagnostics: readonly V9DeploymentSupplyCensusDiagnosticV1[] = [],
  reviewedIncidents: readonly V9ReviewedIncident[] = [],
  /** Share of this asset's supply that a token amount is worth. Null counts the whole deployment. */
  tokenShare: (tokens: number) => number | null = () => null,
): {
  review: NonNullable<ExtensionAsset["economicControlReview"]>["bridge"];
  controls: ControlOverlay[];
} {
  const profile: BridgeRouteRiskProfile | undefined = meta.bridgeRouteRisk;
  assertDeploymentSupplyCensusBoundRows(meta.id, supplyReview);
  if (!profile) {
    if (deployedChainCount <= 1) {
      return {
        review: {
          status: notApplicableStatus(
            "v9.control.bridge-review",
            "The exact captured supply is confined to one deployment; no bridge route carries the claim.",
            [],
          ),
          routes: [],
        },
        controls: [],
      };
    }
    return {
      review: {
        status: requiredStatus("v9.control.bridge-review", "missing", `bridge:${meta.id}`),
        routes: [],
      },
      controls: [],
    };
  }
  const confidence = confidenceForResearch(profile.confidence);
  const profileRetired = profile.retired !== undefined;
  const reviewStale = researchReviewObservationState(profile.reviewedAt, clockSec) === "stale";
  const reviewLapsed = profileRetired || reviewStale;
  const reviewComplete = !reviewLapsed && reviewedObservationState(confidence) === "known";
  const evidenceKeys = profileRetired
    ? []
    : evidence.add({
        // A stale review still evidences the bridge fact itself, but it cannot
        // carry known claims in the umbrella deployment-control inventory.
        componentKeys: reviewStale ? ["economic-control:bridge"] : ["economic-control:bridge", "control"],
        sourceId: "stablecoin-meta.bridge-route-risk",
        reviewedAt: profile.reviewedAt,
        publishedBy: "unknown",
        confidence,
        sources: profile.sources,
        payload: profile,
        maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
      });
  const profileRoutes = profile.routes ?? [];
  const routesById = new Map(
    profileRoutes.map((route) => [normalizedBridgeDeploymentId(route.id), route]),
  );
  if (reviewLapsed) {
    // Active bridge compromise incidents remain independently evidenced adverse facts
    // (exposedScore = 25 < 45) even when the authored bridge review expires or is retired.
    // All non-incident stale/retired bridge controls are dropped uniformly regardless of
    // profile.controls.length so the asset routes cleanly to the v10.57 lapsed ceiling.
    const activeBridgeControlIncidents = reviewedIncidents.filter(
      (incident): incident is V9ControlIncident =>
        incident.domain === "control" &&
        incident.posture.incidentState === "active" &&
        incident.posture.controlKinds.includes("bridge"),
    );
    const retainedIncidentControls =
      activeBridgeControlIncidents.length === 0
        ? []
        : collectActiveIncidentBridgeControls(
            meta.id,
            profile,
            profileRoutes,
            routesById,
            supplyReview,
            clockSec,
            activeBridgeControlIncidents,
          );
    return {
      review: {
        status: requiredStatus(
          "v9.control.bridge-review",
          profileRetired ? "missing" : "stale",
          `bridge:${meta.id}`,
          evidenceKeys,
        ),
        lapsedReview: true,
        routes: [],
        diagnostics: buildBridgeJoinDiagnostics(
          meta.id,
          profileRoutes,
          chainRows,
          supplyReview,
          retainedIncidentControls,
          "applicable",
          [],
          censusDiagnostics,
        ),
      },
      controls: retainedIncidentControls,
    };
  }
  // Only a closure-proven certificate can replace the legacy inventory policy.
  // Partial research adds diagnostics, not new admission obligations for siblings.
  const hasCompleteScope = profile.controls?.some((control) =>
    compileReviewedControlScope(control.executionScope, `${control.controllerChain ?? "chain-unresolved"}:${control.controllerAddress ?? ""}`, meta.id, clockSec, V9_REVIEW_EVIDENCE_MAX_AGE_SEC).complete);
  const structuredControls = new Set((profile.controls ?? []).filter((control) =>
    hasCompleteScope || (!reviewStale &&
      (control.observedAt === undefined || researchReviewObservationState(control.observedAt, clockSec) === "current"))));
  const nativeRouteIds = new Set(
    profileRoutes
      .filter((route) => !isBridgeRepresentationRoute(route, profile, meta.id))
      .map((route) => normalizedBridgeDeploymentId(route.id)),
  );
  const currentRouteIds = new Set([...structuredControls].flatMap((control) => control.routeRefs.map(normalizedBridgeDeploymentId)));
  const structuredOverlayEntries = (profile.controls ?? []).flatMap((control) => {
    // A bridged copy without a current control falls back to its route. A native chain has no such
    // fallback, so the controls that can mint or release there stay after their review date.
    const routeIds = [...new Set(control.routeRefs.map(normalizedBridgeDeploymentId))].filter((routeId) =>
      structuredControls.has(control) ||
      (nativeRouteIds.has(routeId) && !currentRouteIds.has(routeId) && reachesSupply(control)));
    return routeIds.map((routeId) => {
      const route = routesById.get(routeId);
      if (!route) {
        throw new Error(
          `Safety Score v9 bridge control ${control.id} for ${meta.id} references unknown route ${routeId}`,
        );
      }
      const routeCurrent = bridgeRouteObservationState(route, clockSec) === "current";
      return {
        sourceControl: control,
        overlay: structuredBridgeControl(
          meta.id,
          route,
          control,
          safetyScoreV9RouteSupplyShare(supplyReview ?? null, routeId),
          clockSec,
          reviewComplete &&
            (control.observedAt === undefined || researchReviewObservationState(control.observedAt, clockSec) === "current"),
          routeCurrent,
        ),
      } satisfies StructuredBridgeOverlayEntry;
    });
  });
  const structuredRouteIds = new Set(structuredOverlayEntries.map((entry) => entry.overlay.deploymentKey));
  const structuredOverlaysByDeployment = new Map<string, StructuredBridgeOverlayEntry[]>();
  for (const entry of structuredOverlayEntries) {
    structuredOverlaysByDeployment.set(entry.overlay.deploymentKey, [
      ...(structuredOverlaysByDeployment.get(entry.overlay.deploymentKey) ?? []),
      entry,
    ]);
  }
  const bridgeReachOn = (route: BridgeRouteDeployment, routeId: string) => compileBridgeReach({
    assetId: meta.id,
    deploymentId: routeId,
    routeKeys: route.routeClass === "native" ? route.failureDomainKeys ?? [] : [],
    // An expired sibling control still can mint, so it stays in the sum.
    controls: (profile.controls ?? [])
      .filter((control) => control.routeRefs.some((ref) => normalizedBridgeDeploymentId(ref) === routeId))
      .map((control) => ({ control, failureDomainKeys: bridgeFailureDomains(route, control).map((domain) => domain.key) })),
    clockSec,
    tokenShare,
  });
  const structuredRouteControlsByDeployment = new Map<string, ControlOverlay>();
  for (const [routeId, entries] of structuredOverlaysByDeployment) {
    const route = routesById.get(routeId);
    if (!route) throw new Error(`Missing structured bridge route ${routeId} for ${meta.id}`);
    structuredRouteControlsByDeployment.set(
      routeId,
      structuredBridgeRouteControl(
        meta.id,
        route,
        entries,
        safetyScoreV9RouteSupplyShare(supplyReview ?? null, routeId),
        bridgeRouteObservationState(route, clockSec) === "current",
        bridgeReachOn(route, routeId),
      ),
    );
  }
  // A fresh reviewer-scoped question softens only the structured control it
  // names. The compiled fact is the route-level merge, so the merged overlay
  // inherits the marker only when every unresolved contributor on the route is
  // named; one unnamed unresolved sibling keeps the hard treatment, mirroring
  // the mint-authority whole-inventory rule at route granularity.
  const freshScopedQuestions = (profile.scopedQuestions ?? []).filter((question) =>
    clockSec - isoDateStartSec(question.reviewedAt, clockSec, `${meta.id}:bridge-scoped-question`) <= V9_SCOPED_QUESTION_MAX_AGE_SEC);
  const freshScopedQuestionRefs = new Set(freshScopedQuestions.map((question) => question.controlRef.toLowerCase()));
  const semanticQuestionRefs = new Set(freshScopedQuestions.filter((question) =>
    question.subject !== "key-custody-independence").map((question) => question.controlRef.toLowerCase()));
  const controlHasFreshScopedQuestion = (control: BridgeRouteControl, refs = freshScopedQuestionRefs): boolean =>
    refs.has(control.id.toLowerCase()) ||
    refs.has(control.label.toLowerCase()) ||
    (control.controllerChain != null &&
      control.controllerAddress != null &&
      refs.has(`${control.controllerChain}:${control.controllerAddress.toLowerCase()}`));
  if (freshScopedQuestionRefs.size > 0) {
    for (const [routeId, entries] of structuredOverlaysByDeployment) {
      const merged = structuredRouteControlsByDeployment.get(routeId);
      if (!merged) continue;
      const anyNamed = entries.some((entry) => controlHasFreshScopedQuestion(entry.sourceControl));
      const custodyOnly = anyNamed && !entries.some((entry) => controlHasFreshScopedQuestion(entry.sourceControl, semanticQuestionRefs));
      const allUnresolvedNamed = entries.every(
        (entry) => controlHasFreshScopedQuestion(entry.sourceControl),
      );
      if (anyNamed && allUnresolvedNamed) {
        structuredRouteControlsByDeployment.set(routeId, { ...merged, scopedQuestionFresh: true,
          ...(custodyOnly ? { scopedQuestionSubject: "key-custody-independence" as const } : {}) });
      }
    }
  }
  // Every referenced structured fact contributes to exactly one route-level
  // overlay. The source control IDs and all failure domains remain in the
  // deterministic aggregate identity/evidence; only the materiality join is
  // collapsed from control scope to deployment scope.
  const structuredOverlays = [...structuredRouteControlsByDeployment.values()];
  const reviewedRoutes = profileRoutes.filter(
    (route) => route.reviewDisposition === "reviewed" && bridgeRouteObservationState(route, clockSec) === "current",
  );
  const lapsedRoutes = profileRoutes.filter(
    (route) =>
      route.reviewDisposition === "retired" ||
      (route.reviewDisposition === "reviewed" &&
        isBridgeRepresentationRoute(route, profile, meta.id) &&
        bridgeRouteObservationState(route, clockSec) === "stale"),
  );
  const representationGroups = (
    supplyReview?.selectedBridgeRoutes ?? []
  ).flatMap((row) => {
    const representationId = representationGroupId(
      meta.id,
      row.deploymentRouteKey,
    );
    if (representationId === null) return [];
    const members = profileRoutes.filter(
      (route) => route.representationId === representationId,
    );
    const activeMembers = members.filter((route) => route.reviewDisposition !== "retired");
    const tiers = new Set(activeMembers.map((route) => route.riskTier));
    if (
      members.length === 0 ||
      (activeMembers.length > 0 && tiers.size !== 1) ||
      activeMembers.some(
        (route) =>
          route.routeClass === "native" ||
          route.issuanceModel !== "wrapped-representation" ||
          route.semantics !== "lock-mint",
      )
    ) {
      return [];
    }
    const hasLapsedMember = members.some(
      (member) =>
        member.reviewDisposition === "retired" ||
        (member.reviewDisposition === "reviewed" && bridgeRouteObservationState(member, clockSec) === "stale"),
    );
    const hasFutureMember = members.some(
      (member) => member.reviewDisposition === "reviewed" && bridgeRouteObservationState(member, clockSec) === "future",
    );
    return [{
      control: representationGroupBridgeControl(
        meta.id,
        row,
        supplyReview?.failureDomains ?? [],
        members.flatMap((member) => {
          const routeId = normalizedBridgeDeploymentId(member.id);
          const entries = structuredOverlaysByDeployment.get(routeId);
          if (entries?.length) return entries.map((entry) => entry.overlay);
          const overlay = bridgeControl(
            meta.id,
            member,
            null,
            !reviewStale && bridgeRouteObservationState(member, clockSec) === "current",
          );
          if (!overlay) throw new Error(`Missing representation-group member control ${routeId} for ${meta.id}`);
          // A route controller address alone is not a researched signing model.
          return [{ ...overlay, authority: {
            authorityKey: `bridge-route:${routeId}`, model: "unknown" as const, threshold: null,
          } }];
        }),
        !reviewStale && members.every((member) => {
          const routeId = normalizedBridgeDeploymentId(member.id);
          return member.reviewDisposition === "reviewed" &&
            bridgeRouteObservationState(member, clockSec) === "current" &&
            (profile.controls ?? []).every((control) =>
              !control.routeRefs.some((id) => normalizedBridgeDeploymentId(id) === routeId) ||
              control.observedAt === undefined || researchReviewObservationState(control.observedAt, clockSec) === "current");
        }),
      ),
      routeIds: members.map((route) => route.id),
      tier: activeMembers.length > 0 ? [...tiers][0]! : ("opaque-or-unknown" as const),
      hasLapsedMember,
      hasFutureMember,
    }];
  });
  const groupedRouteIds = new Set(
    representationGroups.flatMap((group) =>
      group.routeIds.map(normalizedBridgeDeploymentId),
    ),
  );
  // Keep every non-native route as a control fact so exact deployment shares
  // remain available even when the route review itself is unresolved.
  const profileControls = profileRoutes
    .filter(
      (route) =>
        !groupedRouteIds.has(normalizedBridgeDeploymentId(route.id)) &&
        !structuredRouteIds.has(normalizedBridgeDeploymentId(route.id)),
    )
    .map((route) =>
      bridgeControl(
        meta.id,
        route,
        safetyScoreV9RouteSupplyShare(supplyReview ?? null, normalizedBridgeDeploymentId(route.id)),
        !reviewStale && bridgeRouteObservationState(route, clockSec) === "current",
      ),
    )
    .filter((control): control is ControlOverlay => control !== null);
  // RULED D-J: a pooled uncanonicalized row below the common-mode floor is
  // accepted supply evidence, not an unresolved deployment-control identity.
  // At the floor it keeps the ordinary synthetic control and fails closed.
  const excludedProviderRows = supplyReview
    ? providerRowExclusionShares(meta.id, supplyReview).byDeployment : undefined;
  const unmatchedControls = (supplyReview?.selectedBridgeRoutes ?? [])
    .filter(
      (route) =>
        route.reviewState === "unmatched" &&
        classifyBridgeSupplyRow(route) === "control-required" &&
        !excludedProviderRows?.has(route.deploymentRouteKey),
    )
    .map((route) => unmatchedBridgeControl(meta.id, route));
  // A native liability can still rely on external message validation. Keep the
  // rail's tier separate from native issuance: no mint capability, supply share
  // or favorable controller/cap closure is inferred from an OFT label.
  const nativeRailControl = (
    controlKey: string, deploymentKey: string, authorityKey: string, failureDomains: ControlOverlay["failureDomains"],
  ): ControlOverlay => ({
    controlKey,
    deploymentKey,
    controlKind: "bridge",
    scope: "global",
    capabilities: ["parameter-change"],
    capSemantics: { kind: "not-applicable", bound: null },
    claimImpairment: "unknown",
    economicLossScope: "unknown",
    authority: { authorityKey, model: "unknown", threshold: null },
    delaySec: null,
    materialSupplyShare: null,
    keyCustody: "unknown",
    modulesOrGuards: "unknown",
    incidentState: "unknown",
    failureDomains,
  });
  const nativeTransferEntries = (profile.nativeExternalTransferReviews ?? []).flatMap((transfer) => {
    if (reviewStale || Date.parse(transfer.reviewedAt) / 1_000 > clockSec ||
        researchReviewObservationState(transfer.reviewedAt, clockSec) !== "current") return [];
    const transferEvidenceKeys = evidence.add({
      componentKeys: ["economic-control:bridge"],
      sourceId: "stablecoin-meta.native-external-transfer",
      reviewedAt: transfer.reviewedAt,
      publishedBy: "unknown",
      confidence: "verified",
      sources: transfer.sources,
      payload: transfer,
      maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
    });
    return transfer.routeRefs.flatMap((ref) => {
      const routeId = normalizedBridgeDeploymentId(ref);
      const route = routesById.get(routeId);
      if (!route || route.reviewDisposition !== "reviewed" ||
          route.routeClass !== "native" || route.issuanceModel !== "native-issuance" ||
          route.observedAt == null || bridgeRouteObservationState(route, clockSec) !== "current") return [];
      const existingControl = structuredRouteControlsByDeployment.get(routeId);
      const controlKey = existingControl?.controlKey ?? `bridge-meta:${meta.id}:${domainDigest(
        "safety-score-v9.native-external-transfer-control-key.v1",
        { transferId: transfer.id, routeId },
      ).slice(0, 20)}`;
      const control = existingControl ??
        nativeRailControl(controlKey, routeId, `native-transfer:${meta.id}:${transfer.id}`, bridgeFailureDomains(route));
      return [{
        control,
        review: {
          controlKey,
          tier: transfer.tier,
          factorStatuses: {
            tier: requiredStatus("v9.control.tier", "known", `native-transfer:${meta.id}:${transfer.id}`, transferEvidenceKeys),
          },
        },
      }];
    });
  });
  // A native route that names a shared bridge without a control has no reading of what the bridge can move there.
  const unreviewedNativeRails = profileRoutes.flatMap((route) => {
    const routeId = normalizedBridgeDeploymentId(route.id);
    if (route.routeClass !== "native" || structuredRouteIds.has(routeId) ||
        nativeTransferEntries.some((entry) => entry.control.deploymentKey === routeId)) return [];
    const bridgeReach = bridgeReachOn(route, routeId);
    return bridgeReach.length === 0 ? [] : [{
      ...nativeRailControl(`bridge-meta:${meta.id}:${domainDigest("safety-score-v9.native-rail-control-key.v1", routeId).slice(0, 20)}`,
        routeId, `native-rail:${routeId}`, bridgeReach.map(({ key }) => ({ kind: "bridge-route" as const, key }))),
      bridgeReach,
    }];
  });
  const controls = [
    ...structuredOverlays.filter((control) => !groupedRouteIds.has(control.deploymentKey)),
    ...profileControls,
    ...representationGroups.map((group) => group.control),
    ...unmatchedControls,
    ...nativeTransferEntries.filter((entry) => !structuredRouteIds.has(entry.control.deploymentKey)).map((entry) => entry.control),
    ...unreviewedNativeRails,
  ].sort((left, right) => compareText(left.controlKey, right.controlKey));
  const profileControlsByDeployment = new Map<string, ControlOverlay>();
  for (const control of profileControls) {
    profileControlsByDeployment.set(control.deploymentKey, control);
  }
  // Representations retain their existing tier/materiality join. Explicitly
  // reviewed native external rails add only their independently sourced tier;
  // ordinary native issuance never implies an external rail.
  const routes = [
    ...nativeTransferEntries.map((entry) => entry.review),
    ...reviewedRoutes
      .filter(
        (route) =>
          !groupedRouteIds.has(normalizedBridgeDeploymentId(route.id)) &&
          isBridgeRepresentationRoute(route, profile, meta.id),
      )
      .flatMap((route) => {
        const routeId = normalizedBridgeDeploymentId(route.id);
        const control =
          structuredRouteControlsByDeployment.get(routeId) ?? profileControlsByDeployment.get(routeId);
        return control ? [{ controlKey: control.controlKey, tier: route.riskTier }] : [];
      }),
    ...lapsedRoutes
      .filter((route) => !groupedRouteIds.has(normalizedBridgeDeploymentId(route.id)))
      .flatMap((route) => {
        const routeId = normalizedBridgeDeploymentId(route.id);
        const control =
          structuredRouteControlsByDeployment.get(routeId) ?? profileControlsByDeployment.get(routeId);
        return control
          ? [{ controlKey: control.controlKey, tier: "opaque-or-unknown" as const, lapsedReview: true }]
          : [];
      }),
    ...representationGroups.flatMap((group) =>
      group.hasLapsedMember
        ? [{ controlKey: group.control.controlKey, tier: "opaque-or-unknown" as const, lapsedReview: true }]
        : group.hasFutureMember
          ? []
          : [{ controlKey: group.control.controlKey, tier: group.tier }],
    ),
  ].sort((left, right) => compareText(left.controlKey, right.controlKey));
  // Canonical-side controls remain in the umbrella inventory. Native issuance
  // alone does not establish bridge exposure; a separately reviewed external
  // transfer rail does, even when its controller closure remains unresolved.
  const nativeTransferControlKeys = new Set(nativeTransferEntries.map((entry) => entry.control.controlKey));
  const bridgeClaimControls = controls.filter(
    (control) => nativeTransferControlKeys.has(control.controlKey) || !nativeRouteIds.has(control.deploymentKey),
  );
  // A reviewed representation route is bridge exposure whether or not a control
  // compiled for it. `routes` drops a representation route whose control did not
  // resolve, so control emptiness alone cannot prove the absence of a bridge.
  const hasReviewedRepresentationRoute = reviewedRoutes.some((route) => isBridgeRepresentationRoute(route, profile, meta.id));
  const allMaterialRoutesReviewed = hasCompleteSubthresholdBridgeInventory(meta.id, profileRoutes, controls, supplyReview, clockSec);
  const hasUnmatchedRow = (supplyReview?.selectedBridgeRoutes ?? []).some(
    (route) => route.reviewState === "unmatched",
  );
  const reviewedNativeDustInventory =
    allMaterialRoutesReviewed &&
    bridgeClaimControls.length === 0 &&
    routes.length === 0 &&
    hasReviewedNativeDustInventory(profile, supplyReview, clockSec);
  // Deliberately over the whole inventory, not `bridgeClaimControls`: a canonical
  // control carrying real supply must keep blocking this branch, so an unresolved
  // zero-share deployment stays an audit fact rather than proof of no bridge.
  const onlyZeroShareUnroutedControls =
    routes.length === 0 &&
    controls.length > 0 &&
    controls.every((control) => control.materialSupplyShare === 0);
  const hasUnresolvedSupplyRow = (supplyReview?.selectedBridgeRoutes ?? []).some(
    (route) => route.reviewState === "selected-unresolved",
  );
  const hasNonCurrentNativeSupplyRoute = profileRoutes.some((route) => {
    if (isBridgeRepresentationRoute(route, profile, meta.id)) return false;
    if (route.reviewDisposition === "reviewed" && bridgeRouteObservationState(route, clockSec) === "current") return false;
    if (supplyReview === null) return route.reviewDisposition === "reviewed";
    const routeId = normalizedBridgeDeploymentId(route.id);
    const routeChainId = canonicalRouteChain(routeId);
    return supplyReview.selectedBridgeRoutes.some(
      (row) =>
        row.supplyShare > 0 &&
        (row.deploymentRouteKey === routeId ||
          (routeChainId !== null && row.deploymentRouteKey === `${routeChainId}:native-supply:${meta.id}`)),
    );
  });
  // An unresolved registry deployment can remain as a zero-share audit fact
  // while every selected supply route is reviewed native issuance. It does not
  // make the asset bridge-exposed or require a synthetic bridge route row.
  if (
    !reviewStale &&
    lapsedRoutes.length === 0 &&
    !hasUnresolvedSupplyRow &&
    !hasNonCurrentNativeSupplyRoute &&
    (profile.nativeExternalTransferReviews?.length ?? 0) === 0 &&
    ((bridgeClaimControls.length === 0 &&
      !hasReviewedRepresentationRoute &&
      ((!hasUnmatchedRow && profile.nativeInventoryReview === undefined) || reviewedNativeDustInventory)) ||
      (!hasUnmatchedRow && profile.nativeInventoryReview === undefined &&
        allMaterialRoutesReviewed && onlyZeroShareUnroutedControls))
  ) {
    const nativeEvidenceKeys = reviewedNativeDustInventory && profile.nativeInventoryReview
      ? [...evidenceKeys, ...evidence.add({
          componentKeys: ["economic-control:bridge"],
          sourceId: "stablecoin-meta.native-inventory-census",
          reviewedAt: profile.nativeInventoryReview.reviewedAt,
          publishedBy: "unknown",
          confidence: "verified",
          sources: profile.nativeInventoryReview.sources,
          payload: profile.nativeInventoryReview,
          maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
        })]
      : evidenceKeys;
    return {
      review: {
        status: notApplicableStatus(
          "v9.control.bridge-review",
          "Every reviewed deployment route is native issuance; no bridge control carries the claim.",
          nativeEvidenceKeys,
        ),
        routes: [],
        diagnostics: buildBridgeJoinDiagnostics(
          meta.id,
          profileRoutes,
          chainRows,
          supplyReview,
          bridgeClaimControls,
          // The evaluator never runs the sub-threshold join proof on a
          // not-applicable bridge review, so recording unproven rows here would
          // report a failure that no proof ever asks about.
          "native-only-not-applicable",
          [],
          censusDiagnostics,
        ),
      },
      controls,
    };
  }
  const state =
    !reviewStale && !hasNonCurrentNativeSupplyRoute && allMaterialRoutesReviewed && reviewedObservationState(confidence) === "known"
      ? "known"
      : "bounded-unknown";
  return {
    review: {
      status: requiredStatus("v9.control.bridge-review", state, `bridge:${meta.id}`, evidenceKeys),
      routes,
      diagnostics: buildBridgeJoinDiagnostics(
        meta.id,
        profileRoutes,
        chainRows,
        supplyReview,
        bridgeClaimControls,
        "applicable",
        buildUnprovenRouteJoins(meta.id, supplyReview, controls),
        censusDiagnostics,
      ),
    },
    controls,
  };
}
