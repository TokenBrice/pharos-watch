import type { V9DeploymentControlFactV2 } from "../../types/safety-score-v9-facts";
import type { V9Severity } from "../../types/safety-score-v9";
import { resolveChainId } from "../../types/chain-identity";
import { isV9UncanonicalizedChainPoolRoute, unlocatedV9SupplyRow, V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX } from "./facts";
import { uniqueSorted } from "./primitives";
import { boundedV9HoldingKey } from "./scoped-risk";
import {
  controlCanRepresent,
  isKnownRequired,
  type V9BridgeRouteControlReview,
  type V9BridgeTier,
  type V9EconomicControlAssetFacts,
} from "./control-primitives";

type V9SupplyFacts = Pick<V9EconomicControlAssetFacts, "supply">;
type V9SupplyRow = V9EconomicControlAssetFacts["supply"]["selectedBridgeRoutes"][number];
type V9HoldingSlice = { key: string; share: number };

const sumShares = (slices: readonly V9HoldingSlice[]): number => slices.reduce((sum, slice) => sum + slice.share, 0);

// The complete measured split of supply across deployment routes: aggregate
// shares are produced and the rows sum back to each aggregate and to the
// whole. Only such a partition can bound the share of a deployment the
// producer did not join to its control; a partial or absent partition proves
// nothing about any deployment.
function reconciledSupplyPartition(
  facts: Pick<V9EconomicControlAssetFacts, "supply">,
): V9EconomicControlAssetFacts["supply"]["selectedBridgeRoutes"] | null {
  if (!isKnownRequired(facts.supply.status)) return null;
  const { selectedRouteSupplyShare, unreviewedRouteSupplyShare, unknownRouteSupplyShare } = facts.supply;
  if (selectedRouteSupplyShare === null || unreviewedRouteSupplyShare === null || unknownRouteSupplyShare === null) {
    return null;
  }
  const rows = facts.supply.selectedBridgeRoutes;
  const reviewedShare = rows.reduce(
    (sum, route) => sum + (route.reviewState === "selected-reviewed" ? route.supplyShare : 0),
    0,
  );
  const unresolvedShare = rows.reduce(
    (sum, route) => sum + (route.reviewState === "selected-unresolved" ? route.supplyShare : 0),
    0,
  );
  const unmatchedShare = rows.reduce(
    (sum, route) => sum + (route.reviewState === "unmatched" ? route.supplyShare : 0),
    0,
  );
  if (
    !bridgeSharesReconcile(reviewedShare, selectedRouteSupplyShare) ||
    !bridgeSharesReconcile(unresolvedShare, unreviewedRouteSupplyShare) ||
    !bridgeSharesReconcile(unmatchedShare, unknownRouteSupplyShare) ||
    !bridgeSharesReconcile(reviewedShare + unresolvedShare + unmatchedShare, 1)
  ) {
    return null;
  }
  return rows;
}

/** Keep only identified supply units. A census ceiling cannot establish overlap. */
export function deploymentHoldingSlices(
  facts: Pick<V9EconomicControlAssetFacts, "supply">,
  includes: (row: V9SupplyRow) => boolean,
  share: number,
) {
  const rows = reconciledSupplyPartition(facts);
  if (!rows) return [];
  const slices = rows.filter((row) => row.evidenceKind !== "upper-bound" && includes(row))
    .map((row) => ({ key: row.deploymentRouteKey, share: row.supplyShare }));
  const total = slices.reduce((sum, slice) => sum + slice.share, 0);
  // A control can affect less than a whole deployment. Without a proved
  // sub-partition its amount alone cannot locate the affected units.
  return total <= share || bridgeSharesReconcile(total, share) ? slices : [];
}

/** Only a lapsed bridge review makes exposures name the rows inside their unlocated share. */
export function hasLapsedV9BridgeReview(
  bridge: { lapsedReview?: boolean; routes: readonly { lapsedReview?: boolean }[] },
): boolean {
  return bridge.lapsedReview === true || bridge.routes.some((route) => route.lapsedReview === true);
}

/** Place an unlocated share inside the rows that hold it. This locates no measured amount. */
export function boundedHoldingSlices(rows: readonly V9HoldingSlice[], unlocatedShare: number): V9HoldingSlice[] {
  const total = sumShares(rows);
  // Several rows wider than the share leave open which of them holds it.
  if (rows.length > 1 && total > unlocatedShare && !bridgeSharesReconcile(total, unlocatedShare)) return [];
  let left = unlocatedShare;
  return rows.flatMap(({ key, share }) => {
    const inside = Math.min(share, left);
    left -= inside;
    return inside > 0 ? [{ key: boundedV9HoldingKey(key), share: inside }] : [];
  });
}

/** Named slices, plus the included rows that only bound the rest of the share. */
export function withBoundedHoldingSlices(
  facts: V9SupplyFacts,
  includes: (row: V9SupplyRow) => boolean,
  named: readonly V9HoldingSlice[],
  share: number,
): V9HoldingSlice[] {
  const rows = new Map<string, number>();
  for (const row of reconciledSupplyPartition(facts) ?? []) {
    const key = row.deploymentRouteKey;
    if (includes(row) && !named.some((slice) => slice.key === key)) rows.set(key, (rows.get(key) ?? 0) + row.supplyShare);
  }
  return [...named, ...boundedHoldingSlices([...rows].map(([key, rowShare]) => ({ key, share: rowShare })), share - sumShares(named))];
}

/** Holding slices of a control's deployments. After a lapse they also name the rows that only bound one. */
export function controlHoldingSlices(
  facts: Pick<V9EconomicControlAssetFacts, "assetId" | "supply">,
  deploymentKeys: readonly string[],
  share: number,
  lapsed: boolean,
): V9HoldingSlice[] {
  const named = deploymentHoldingSlices(facts, (row) => deploymentKeys.includes(row.deploymentRouteKey), share);
  return lapsed ? withBoundedHoldingSlices(facts, holdsDeployment(facts, deploymentKeys), named, share) : named;
}

export function holdsDeployment(
  facts: Pick<V9EconomicControlAssetFacts, "assetId" | "supply">,
  deploymentKeys: readonly string[],
): (row: V9SupplyRow) => boolean {
  const rows = new Set(deploymentKeys.flatMap((key) =>
    deploymentSupplyRows(facts.assetId, facts.supply.selectedBridgeRoutes, key)));
  return (row) => rows.has(row);
}

/** After a lapse, split a chain's measured remainder into the bounded and unsplit rows it consists of. */
export function chainRemainderSlices(
  facts: V9SupplyFacts,
  chain: string,
  named: readonly V9HoldingSlice[],
  remainder: number,
): V9HoldingSlice[] {
  const rows = (reconciledSupplyPartition(facts) ?? []).flatMap((row) => {
    const key = row.deploymentRouteKey;
    const label = row.reviewState === "unmatched" ? key.slice(key.lastIndexOf(":") + 1) : key.split(":")[0]!;
    return resolveChainId(label) === chain && row.supplyShare > 0 && !named.some((slice) => slice.key === key)
      ? [{ key, share: row.supplyShare }] : [];
  });
  const total = sumShares(rows);
  return total <= remainder || bridgeSharesReconcile(total, remainder) ? rows : [];
}

/** Rows keyed by the exact deployment, otherwise its chain's unsplit ambiguous row. */
function deploymentSupplyRows(assetId: string, rows: readonly V9SupplyRow[], deploymentKey: string): readonly V9SupplyRow[] {
  const exactRows = rows.filter((route) => route.deploymentRouteKey === deploymentKey);
  if (exactRows.length > 0) return exactRows;
  const separator = deploymentKey.indexOf(":");
  const chain = separator > 0 ? resolveChainId(deploymentKey.slice(0, separator)) : null;
  const ambiguousChainKey = chain === null ? null : `${V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX}${assetId}:${chain}`;
  return rows.filter((route) => route.deploymentRouteKey === ambiguousChainKey);
}

// Upper bound for a null-share deployment control's supply share, proven by a
// reconciled partition. Rows keyed by the control's exact deployment (split
// rows summed) bound that deployment alone (an exact share, or a census `upper-bound` row); the
// chain's unsplit ambiguous row bounds only the deployments the partition did
// not measure, so a measured sibling never absorbs its chain's residual and an
// unmeasured sibling is never narrowed to a false zero.
export function provenNullShareDeploymentBound(
  facts: V9EconomicControlAssetFacts,
  control: V9DeploymentControlFactV2,
): number | null {
  if (control.economicLossScope !== "deployment" || control.materialSupplyShare !== null) return null;
  const rows = reconciledSupplyPartition(facts);
  if (rows === null) return null;
  return deploymentSupplyRows(facts.assetId, rows, control.deploymentKey)
    .reduce((sum, route) => sum + route.supplyShare, 0);
}

function bridgeSharesReconcile(left: number, right: number): boolean {
  return Math.abs(left - right) <= 0.000001;
}

// External-lock-mint bridge routes are share-banded to match the common-mode
// critical-dependency twin (proportionalCommonModeSeverity in evaluate-set.ts),
// which already grades an asset's *shared* bridge exposure by supply share. A
// route that mints against an external lock and holds a just-material fraction
// (deployment-material floor up to this threshold) of supply risks only that
// recoverable fraction if compromised, so it takes the moderate rung; a dominant
// (>= threshold) or unattributed (null) share stays high. Opaque topology stays
// critical. This threshold is above the deployment-material binding floor so a
// binding material-bridge lands in the moderate band until exposure is dominant.
export function materialBridgeSeverity(
  tier: V9BridgeTier,
  materialSupplyShare: number | null,
  highShareThreshold: number,
): V9Severity {
  if (tier === "opaque-or-unknown") return "critical";
  if (materialSupplyShare === null) return "high";
  return materialSupplyShare >= highShareThreshold ? "high" : "moderate";
}

export interface ProviderRowExclusionShares {
  unknown: number;
  unreviewed: number;
  byDeployment: ReadonlyMap<string, number>;
}
const NO_PROVIDER_ROW_EXCLUSIONS: ProviderRowExclusionShares = {
  unknown: 0, unreviewed: 0, byDeployment: new Map<string, number>(),
};

/** Attribution-only numerators; original rows and reconciliation stay intact. */
export function providerRowExclusionShares(
  assetId: string,
  supply: Pick<V9EconomicControlAssetFacts["supply"], "selectedBridgeRoutes" | "providerRowExclusions">,
): ProviderRowExclusionShares {
  // Supply without a chain row is a read gap, which the score prices once. It stays residue while a chain of the coin has no resolved route.
  const unlocated = supply.selectedBridgeRoutes.some((row) => row.deploymentRouteKey.startsWith(V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX))
    ? undefined : unlocatedV9SupplyRow(supply.selectedBridgeRoutes);
  if (!supply.providerRowExclusions?.length && !unlocated) return NO_PROVIDER_ROW_EXCLUSIONS;
  const byDeployment = new Map<string, number>(unlocated && [[unlocated.deploymentRouteKey, unlocated.supplyShare]]);
  let unknown = unlocated?.supplyShare ?? 0, unreviewed = 0;
  for (const exclusion of supply.providerRowExclusions ?? []) {
    if (exclusion.review.assetId !== assetId || byDeployment.has(exclusion.deploymentRouteKey)) continue;
    const row = supply.selectedBridgeRoutes.find(candidate => candidate.deploymentRouteKey === exclusion.deploymentRouteKey);
    if (!row || row.reviewState === "selected-reviewed" || !bridgeSharesReconcile(row.supplyShare, exclusion.supplyShare)) continue;
    // Subtract the original partition row exactly; the trace's share retains
    // the aggregate denominator without turning conservation tails into residue.
    byDeployment.set(row.deploymentRouteKey, row.supplyShare);
    if (row.reviewState === "unmatched") unknown += row.supplyShare;
    else unreviewed += row.supplyShare;
  }
  return { unknown, unreviewed, byDeployment };
}

/** Unresolved deployment exposure, including unattributed route residue. Bounds are join-only, never exact pricing. */
export function unresolvedDeploymentCohort(
  facts: V9EconomicControlAssetFacts,
  controls: readonly V9DeploymentControlFactV2[],
  allowProvenBounds = false,
): { share: number | null; controlKeys: ReadonlySet<string> } {
  const controlKeys = new Set<string>();
  const rows = reconciledSupplyPartition(facts);
  if (rows === null) return { share: null, controlKeys };
  const sharesByDeployment = new Map<string, number>();
  const exclusions = providerRowExclusionShares(facts.assetId, facts.supply);
  let joinedUnreviewedShare = 0;
  for (const control of controls) {
    if (
      control.scope !== "deployment" ||
      control.economicLossScope !== "deployment" ||
      control.status.applicability.state === "not-applicable" ||
      isKnownRequired(control.status)
    ) continue;
    const row = rows.find((candidate) => candidate.deploymentRouteKey === control.deploymentKey);
    const share = control.materialSupplyShare ??
      (allowProvenBounds ? provenNullShareDeploymentBound(facts, control) : null);
    if (
      control.status.applicability.state !== "required" ||
      control.status.observationState !== "bounded-unknown" ||
      share === null ||
      (row === undefined && (!allowProvenBounds || share !== 0)) ||
      (row !== undefined && !bridgeSharesReconcile(row.supplyShare, share))
    ) return { share: null, controlKeys: new Set<string>() };
    controlKeys.add(control.controlKey);
    const effectiveRowShare = row === undefined ? 0 : Math.max(0, row.supplyShare - (exclusions.byDeployment.get(row.deploymentRouteKey) ?? 0));
    // Unmatched rows already belong to unknownRouteSupplyShare. Admitting
    // their controls must neither invalidate the cohort nor count them twice.
    if (row === undefined || row.reviewState === "unmatched") continue;
    if (!sharesByDeployment.has(control.deploymentKey) && row.reviewState === "selected-unresolved") {
      joinedUnreviewedShare += effectiveRowShare;
    }
    sharesByDeployment.set(control.deploymentKey, effectiveRowShare);
  }
  return {
    share: Math.min(1, [...sharesByDeployment.values()].reduce((sum, share) => sum + share, 0) +
      Math.max(0, facts.supply.unknownRouteSupplyShare! - exclusions.unknown) +
      Math.max(0, facts.supply.unreviewedRouteSupplyShare! - exclusions.unreviewed - joinedUnreviewedShare)),
    controlKeys,
  };
}

/**
 * Why the sub-threshold unresolved bridge-join completeness proof failed.
 *
 * ODR-D5a: the proof used to return a bare boolean, so a residue carrier
 * publishing `nonmaterial-bridge-supply-unmatched` said nothing about *which*
 * supply row could not be joined to a proven bridge control. Diagnosing the
 * residue then meant re-deriving the whole join by hand. The typed cause names
 * the failing `deploymentRouteKey` (or the offending control key, for the two
 * inventory-level failures that precede any row) so downstream diagnostics can
 * carry it. It is diagnostic only: no branch here changes the verdict.
 */
export type V9BridgeJoinFailureCode =
  /** The reviewed supply partition does not reconcile, so no row can be proven. */
  | "supply-partition-unreconciled"
  /** One reviewed bridge route row is claimed by more than one control review. */
  | "duplicate-bridge-route-control"
  /** A reviewed native row carries a bridge control it should not. */
  | "reviewed-native-row-carries-control"
  /** A reviewed row's route kind is absent (retained V2) or unrecognized. */
  | "reviewed-row-kind-unresolved"
  /** A reviewed controlled row joins zero or several bridge controls. */
  | "reviewed-row-control-join-not-unique"
  /** A reviewed controlled row's single control cannot carry the join. */
  | "reviewed-row-control-unproven"
  /** An unresolved or material unmatched row joins zero or several controls. */
  | "unresolved-row-control-join-not-unique"
  /** An unresolved or material unmatched row's control cannot bound it. */
  | "unresolved-row-control-unproven";

export interface V9BridgeJoinFailureCause {
  readonly code: V9BridgeJoinFailureCode;
  readonly deploymentRouteKey: string | null;
  readonly reviewState: V9EconomicControlAssetFacts["supply"]["selectedBridgeRoutes"][number]["reviewState"] | null;
  readonly reviewedRouteKind: "native" | "controlled" | null;
  readonly supplyShare: number | null;
  readonly controlKeys: readonly string[];
}

export type V9SubthresholdUnresolvedBridgeJoinResult =
  | { readonly complete: true; readonly cause: null }
  | { readonly complete: false; readonly cause: V9BridgeJoinFailureCause };

const COMPLETE_SUBTHRESHOLD_UNRESOLVED_BRIDGE_JOINS: V9SubthresholdUnresolvedBridgeJoinResult = {
  complete: true,
  cause: null,
};

export function evaluateV9SubthresholdUnresolvedBridgeJoins(
  facts: V9EconomicControlAssetFacts,
  controls: readonly V9DeploymentControlFactV2[],
  bridgeRoutes: readonly V9BridgeRouteControlReview[],
  materialShareThreshold: number,
  commonModeShareThreshold: number,
  unresolvedFullCeilingShareThreshold: number,
): V9SubthresholdUnresolvedBridgeJoinResult {
  const incomplete = (
    code: V9BridgeJoinFailureCode,
    detail: Partial<Omit<V9BridgeJoinFailureCause, "code">> = {},
  ): V9SubthresholdUnresolvedBridgeJoinResult => ({
    complete: false,
    cause: {
      code,
      deploymentRouteKey: detail.deploymentRouteKey ?? null,
      reviewState: detail.reviewState ?? null,
      reviewedRouteKind: detail.reviewedRouteKind ?? null,
      supplyShare: detail.supplyShare ?? null,
      controlKeys: detail.controlKeys ?? [],
    },
  });

  const rows = reconciledSupplyPartition(facts);
  if (rows === null) return incomplete("supply-partition-unreconciled");
  const exclusions = providerRowExclusionShares(facts.assetId, facts.supply);
  const cohortShare = unresolvedDeploymentCohort(facts, controls, true).share;
  const canRelaxUnresolvedRows = cohortShare !== null && cohortShare < unresolvedFullCeilingShareThreshold;

  // Native issuance rows are not bridge exposure. A profile may still carry
  // canonical-side adapter controls for one, but those controls belong to the
  // umbrella control inventory rather than this bridge-join proof.
  const reviewedNativeDeploymentKeys = new Set(
    rows
      .filter((route) => route.reviewState === "selected-reviewed" && route.reviewedRouteKind === "native")
      .map((route) => route.deploymentRouteKey),
  );
  const bridgeControlsByDeployment = new Map<string, V9DeploymentControlFactV2[]>();
  for (const control of controls) {
    if (control.controlKind !== "bridge" || reviewedNativeDeploymentKeys.has(control.deploymentKey)) continue;
    bridgeControlsByDeployment.set(control.deploymentKey, [
      ...(bridgeControlsByDeployment.get(control.deploymentKey) ?? []),
      control,
    ]);
  }
  const bridgeRouteCounts = new Map<string, number>();
  for (const route of bridgeRoutes) {
    bridgeRouteCounts.set(route.controlKey, (bridgeRouteCounts.get(route.controlKey) ?? 0) + 1);
  }
  const duplicateControlKeys = uniqueSorted(
    [...bridgeRouteCounts.entries()].filter(([, count]) => count !== 1).map(([controlKey]) => controlKey),
  );
  if (duplicateControlKeys.length > 0) {
    return incomplete("duplicate-bridge-route-control", { controlKeys: duplicateControlKeys });
  }
  for (const route of rows) {
    if (exclusions.byDeployment.has(route.deploymentRouteKey)) continue;
    const rowDetail = {
      deploymentRouteKey: route.deploymentRouteKey,
      reviewState: route.reviewState,
      reviewedRouteKind: route.reviewedRouteKind ?? null,
      supplyShare: route.supplyShare,
    };
    // RULED D-J (2026-07-19): an unrecognized-chain-label pool below the
    // common-mode materiality floor is an accepted bounded row, not a proof
    // failure. At or above the floor the pool keeps the ordinary fail-closed
    // per-row checks below (the material unrecognized-chain latency case).
    if (canRelaxUnresolvedRows && isV9UncanonicalizedChainPoolRoute(route.deploymentRouteKey) && route.supplyShare < commonModeShareThreshold) {
      continue;
    }
    if (
      canRelaxUnresolvedRows &&
      route.reviewState === "unmatched" &&
      !isV9UncanonicalizedChainPoolRoute(route.deploymentRouteKey) &&
      route.supplyShare < materialShareThreshold
    ) {
      continue;
    }
    const joined = bridgeControlsByDeployment.get(route.deploymentRouteKey) ?? [];
    const joinedControlKeys = uniqueSorted(joined.map((control) => control.controlKey));
    if (route.reviewState === "selected-reviewed") {
      if (route.reviewedRouteKind === "native") {
        if (joined.length === 0) continue;
        return incomplete("reviewed-native-row-carries-control", {
          ...rowDetail,
          controlKeys: joinedControlKeys,
        });
      }
      if (route.reviewedRouteKind !== "controlled") {
        return incomplete("reviewed-row-kind-unresolved", { ...rowDetail, controlKeys: joinedControlKeys });
      }
      if (joined.length !== 1) {
        return incomplete("reviewed-row-control-join-not-unique", { ...rowDetail, controlKeys: joinedControlKeys });
      }
      const control = joined[0]!;
      const share = control.materialSupplyShare ?? provenNullShareDeploymentBound(facts, control);
      if (
        controlCanRepresent(control, "bridge") &&
        (isKnownRequired(control.status) ||
          (canRelaxUnresolvedRows &&
            control.status.applicability.state === "required" &&
            control.status.observationState === "bounded-unknown" &&
            control.scope === "deployment" &&
            control.economicLossScope === "deployment" &&
            share !== null &&
            share < (control.materialSupplyShare === null ? materialShareThreshold : unresolvedFullCeilingShareThreshold))) &&
        share !== null &&
        bridgeSharesReconcile(share, route.supplyShare) &&
        bridgeRouteCounts.get(control.controlKey) === 1
      ) {
        continue;
      }
      return incomplete("reviewed-row-control-unproven", { ...rowDetail, controlKeys: joinedControlKeys });
    }
    if (joined.length !== 1) {
      return incomplete("unresolved-row-control-join-not-unique", { ...rowDetail, controlKeys: joinedControlKeys });
    }
    const control = joined[0]!;
    const share = control.materialSupplyShare ?? provenNullShareDeploymentBound(facts, control);
    if (
      canRelaxUnresolvedRows &&
      control.scope === "deployment" &&
      control.economicLossScope === "deployment" &&
      share !== null &&
      bridgeSharesReconcile(share, route.supplyShare) &&
      share < (route.reviewState === "unmatched" || control.materialSupplyShare === null
        ? materialShareThreshold
        : unresolvedFullCeilingShareThreshold)
    ) {
      continue;
    }
    return incomplete("unresolved-row-control-unproven", { ...rowDetail, controlKeys: joinedControlKeys });
  }
  return COMPLETE_SUBTHRESHOLD_UNRESOLVED_BRIDGE_JOINS;
}

export function controlFallbackKind(control: V9DeploymentControlFactV2): "mint" | "oracle" | "bridge" | null {
  if (controlCanRepresent(control, "bridge")) return "bridge";
  if (controlCanRepresent(control, "oracle")) return "oracle";
  if (controlCanRepresent(control, "mint") || controlCanRepresent(control, "upgrade")) return "mint";
  return null;
}
