import { V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID, type V9StructuralSignal } from "../../types/safety-score-v9";
import type { V9AssetFactsV3 } from "../../types/safety-score-v9-facts";
import { sortedRecord } from "../compare";
import { bridgeNetworkKey, countedBridgeShare } from "./bridge-outsider-reach";
import { domainDigest } from "./primitives";
import { isKnownRequired } from "./control-primitives";
import { V9_CANDIDATE_POLICY_V1 } from "./policy";

// Genesis obligations survive deletion or expiry of the optional observer plans.
export const ECONOMIC_PARTITION_V1 = Object.freeze({
  revision: 1,
  predecessor: null,
  scope: "exhaustive-economic-deployments",
  inventoryByAsset: Object.freeze({
    "syrupusdt-maple": "0a459032fcd9cedd88a5210b0d49d288ada84905958c3b38a099261ee9c9bf9f",
    "susdat-saturn": "45be614ec22e39b26e2d489677183a3164170326ab1c1d275e265895e0876b5d",
    "sdola-inverse-finance": "05e3450c98887886ba2ad9bd6cffacb9b156b7d8e2a8e3d054da8e86a309e065",
    "xgld-unitas": "4676a2bb3c993ba2bf285d76d86b0f3b09f90450a523efc16d12eea961c24048",
    "srusd-reservoir": "4a3f4dc0cfd20b6353df513ff9a0ff75dc10cb87e4456423c422736b85502476",
    "witry-brix": "4102c1e29d1c2eae3f41e94b0e4a2b4add5627a53520c9c0b025f8a9dae12840",
  }),
});

export function economicPartitionInventoryDigest(assetId: string): string | undefined {
  const ledger: Readonly<Record<string, string>> = ECONOMIC_PARTITION_V1.inventoryByAsset;
  return Object.hasOwn(ledger, assetId) ? ledger[assetId] : undefined;
}

/** Exact inventory binding for native and apportioned splits: the captured current chain rows. */
export function chainSplitRowsSha256(rows: Readonly<Record<string, { current: number }>>): string {
  return domainDigest("safety-score-v9.chain-split-rows.v1",
    sortedRecord(Object.fromEntries(Object.entries(rows).map(([label, row]) => [label, { current: row.current }]))));
}

const policy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
const splitCeiling = policy.chainSupplyMaxAgeBySource.maxAgeSecBySource[V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID]!;

// Age only. The caller must bind both observations to their original producer generations.
export function economicProviderClockGap(
  clockSec: number,
  aggregateSec: number | null,
  originalSplitSec: number | null,
  splitExpiresAtSec?: number,
) {
  const current = (observed: number | null, budget: number) =>
    observed !== null && Number.isSafeInteger(observed) && observed >= 0 &&
    observed <= clockSec && clockSec - observed <= budget;
  if (!Number.isSafeInteger(clockSec) || !current(aggregateSec, policy.observationMaxAgeSec)) return "aggregate-clock";
  if (originalSplitSec === null) return "missing-split-clock";
  if (!current(originalSplitSec, splitCeiling) ||
    (splitExpiresAtSec !== undefined && (!Number.isSafeInteger(splitExpiresAtSec) || clockSec >= splitExpiresAtSec))) return "split-clock";
  return null;
}

interface EconomicAllocation {
  deploymentKey: string;
  chainId: string;
  supplyUsd: number;
  bridgeDomains: ReadonlySet<string> | null;
}

/** Compare an independently reconciled partition to the actual per-asset projection before overlap pricing. */
export function economicAllocationGap(
  asset: V9AssetFactsV3,
  aggregateUsd: number,
  allocations: readonly EconomicAllocation[],
  sharedBridgeDomains: readonly string[],
  signals: readonly V9StructuralSignal[],
): string | null {
  const { supply, controls, economicControlReview: { bridge } } = asset;
  const rows = supply.selectedBridgeRoutes;
  const distribution = supply.chainDistribution;
  const tolerance = Math.max(policy.conservationAbsoluteToleranceUsd, aggregateUsd * policy.conservationRelativeTolerance);
  if (!Number.isFinite(aggregateUsd) || aggregateUsd <= 0 || supply.circulatingUsd !== aggregateUsd ||
    !isKnownRequired(supply.status) || supply.unknownRouteSupplyShare !== 0 || supply.unreviewedRouteSupplyShare !== 0 ||
    !allocations.length || distribution?.chains.length !== allocations.length || distribution.unattributedSupplyUsd > tolerance ||
    new Set(allocations.map(a => a.chainId)).size !== allocations.length ||
    supply.selectedRouteSupplyShare === null || !Number.isFinite(supply.selectedRouteSupplyShare) ||
    Math.abs(1 - supply.selectedRouteSupplyShare) > policy.conservationRelativeTolerance ||
    rows.length !== allocations.length || new Set(allocations.map(a => a.deploymentKey)).size !== allocations.length ||
    Math.abs(allocations.reduce((sum, a) => sum + a.supplyUsd, 0) - aggregateUsd) > tolerance) return "partition-mismatch";

  const bridges = controls.filter(control => control.controlKind === "bridge");
  if (!isKnownRequired(bridge.status) || bridges.length !== bridge.routes.length ||
    new Set(bridges.map(c => c.controlKey)).size !== bridges.length ||
    bridges.length !== allocations.filter(a => a.bridgeDomains !== null).length) return "bridge-inventory";
  for (const { deploymentKey, chainId, supplyUsd, bridgeDomains } of allocations) {
    const chain = distribution.chains.find(c => c.chainId === chainId);
    const row = rows.find(r => r.deploymentRouteKey === deploymentKey);
    if (!Number.isFinite(supplyUsd) || supplyUsd < 0 || row?.reviewState !== "selected-reviewed" ||
      chain?.supplyUsd !== supplyUsd || chain.supplyShare !== row.supplyShare ||
      row.evidenceKind === "upper-bound" || row.reviewedRouteKind !== (bridgeDomains ? "controlled" : "native") ||
      row.supplyUsd !== supplyUsd || row.supplyShare !== supplyUsd / aggregateUsd) return `allocation:${deploymentKey}`;
    if (!bridgeDomains) continue;
    const control = bridges.find(c => c.deploymentKey === deploymentKey);
    const review = bridge.routes.find(r => r.controlKey === control?.controlKey);
    const domains = control?.failureDomains.filter(d => d.kind === "bridge-route");
    if (!control || !review || review.lapsedReview || !isKnownRequired(control.status) ||
      control.scope !== "deployment" || control.economicLossScope !== "deployment" || control.incidentState === "unknown" ||
      ([...bridgeDomains].some(key => sharedBridgeDomains.includes(bridgeNetworkKey(key))) && !control.capabilities.includes("bridge-mint")) ||
      control.materialSupplyShare !== row.supplyShare || !domains?.length || domains.length !== bridgeDomains.size ||
      [...bridgeDomains].some(key => !domains.some(d => d.key === key))) return `bridge-control:${deploymentKey}`;
  }
  for (const control of controls) {
    if (control.economicLossScope !== "deployment" || control.status.applicability.state !== "required") continue;
    const row = rows.find(r => r.deploymentRouteKey === control.deploymentKey);
    if (!row || control.materialSupplyShare !== row.supplyShare) return `control-share:${control.controlKey}`;
  }
  for (const domain of sharedBridgeDomains) {
    const key = `bridge-route:${domain}`;
    const matches = signals.filter(signal => signal.failureDomainKeys.includes(key));
    const signal = matches[0];
    const slices = signal?.holdingSlices;
    const owed = allocations.flatMap(a => {
      if (![...a.bridgeDomains ?? []].some(name => bridgeNetworkKey(name) === domain)) return [];
      const reach = bridges.find(c => c.deploymentKey === a.deploymentKey)?.bridgeReach?.find(r => r.key === domain);
      const share = countedBridgeShare(reach, a.supplyUsd / aggregateUsd);
      return share === 0 ? [] : [{ key: a.deploymentKey, share }];
    });
    // The evaluator omits holding slices on low-severity signals, but still owes the exact share.
    const share = owed.reduce((sum, a) => sum + a.share, 0);
    if (matches.length !== 1 || signal.economicLossScope !== "deployment" || signal.materialSharePct == null ||
      !Number.isFinite(signal.materialSharePct) || (signal.materialSharePct === 0) !== (share === 0) ||
      Math.abs(signal.materialSharePct / 100 - share) > share * policy.conservationRelativeTolerance ||
      (signal.severity !== "low" && !slices) ||
      (slices && (slices.length !== owed.length || owed.some(a =>
        !slices.some(slice => slice.key === a.key && slice.share === a.share))))) {
      return `bridge-exposure:${domain}`;
    }
  }
  return null;
}
