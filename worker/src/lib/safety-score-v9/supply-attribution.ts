import { economicPartitionInventoryDigest } from "@shared/lib/safety-score-v9/economic-partition";
import { V9_UNLOCATED_SUPPLY_LABEL } from "@shared/lib/safety-score-v9/facts";
import { selectCuratedAggregateOnchainSupplyProbeContracts } from "@shared/lib/onchain-supply-probe";
import { resolveChainId } from "@shared/types/chain-identity";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { supplyAttributionPinMaxAgeSec, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID } from "@shared/types/safety-score-v9";
import { deploymentSupplyCensusMaxAgeSec } from "@shared/types/safety-score-v9-deployment-supply-census";
import type { SafetyScoreV9CompilerInput } from "./native-input";
import { XAUT_ASSET_ID, XAUT_SUPPLY_ATTRIBUTION_CARRY_FORWARD_MAX_AGE_SEC, XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC } from "./xaut-supply-attribution-contract";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { isKinesisWrapperSupplyId } from "@shared/lib/supply-perimeter-changes";
import type { SupplyAttributionJournalV1 } from "@shared/lib/safety-score-v9-supply-attribution-journal";
import { SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS } from "@shared/lib/safety-score-v9-supply-attribution-journal";
import { CURATED_NATIVE_SINGLE_ROUTE_SUPPLY_ATTRIBUTION } from "./curated-single-route-supply";
import { CENTRIFUGE_BURN_MINT_ASSET_IDS, REVIEWED_ECONOMIC_SUPPLY_PLANS, REVIEWED_SUPPLY_ATTRIBUTION_ENVELOPE, economicSplitClockStatus, hasCompleteEligibleProviderSupply, unreconciledProviderDestination } from "./supply-attribution-contract";
import type { SafetyScoreV9SupplyAttributionInput } from "./supply-attribution-source-contract";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { WORKER_RUNTIME_ROUTE_ASSET_IDS } from "@shared/lib/stablecoins/worker-runtime-projection";

// Replay reads only the captured partition; observers live in supply-attribution-capture.ts.
type V9CurrentChainRows = Record<string, { current: number }>;

export const SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS = Object.freeze([
  "wm-m0",
  XAUT_ASSET_ID,
  ...CENTRIFUGE_BURN_MINT_ASSET_IDS,
  ...REVIEWED_ECONOMIC_SUPPLY_PLANS.keys(),
]);
if (SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS.length > SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS ||
  new Set(SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS).size !== SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS.length) {
  throw new Error("Supply attribution reviewed registry exceeds the bounded cohort or overlaps an existing proof lane");
}
// Route inventories read the Worker runtime projection, which carries routes only for these assets.
if (!["wm-m0", XAUT_ASSET_ID, ...CENTRIFUGE_BURN_MINT_ASSET_IDS].every((id) => WORKER_RUNTIME_ROUTE_ASSET_IDS.has(id))) {
  throw new Error("Supply attribution route inventory asset is missing from WORKER_RUNTIME_ROUTE_ASSET_IDS");
}

export function safetyScoreV9ChainRows(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
): V9CurrentChainRows {
  const attribution = fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
  if (attribution?.model === "canonical-lock-mint-partition-v1") {
    return Object.fromEntries(
      Object.entries(attribution.currentSupplyUsdByChain).map(([chain, current]) => [chain, { current }]),
    );
  }
  if (attribution?.model === "canonical-lock-mint-group-partition-v2") {
    return {
      [attribution.canonical.chainId]: {
        current: attribution.canonical.currentSupplyUsd,
      },
      [attribution.representationGroup.deploymentRouteKey]: {
        current: attribution.representationGroup.currentSupplyUsd,
      },
    };
  }
  if (attribution?.model === "reviewed-economic-deployment-partition-v1") {
    const rows: V9CurrentChainRows = {};
    for (const deployment of attribution.deployments) {
      rows[deployment.chainId] = { current: (rows[deployment.chainId]?.current ?? 0) + deployment.currentSupplyUsd };
    }
    if (attribution.unattributedSupplyUsd > 0) rows[`unmatched-economic:${assetId}`] = { current: attribution.unattributedSupplyUsd };
    return rows;
  }
  if (attribution?.model === "reviewed-deployment-unit-partition-v1") {
    const rows: V9CurrentChainRows = {};
    for (const deployment of attribution.deployments) {
      rows[deployment.chainId] = {
        current: (rows[deployment.chainId]?.current ?? 0) + deployment.currentSupplyUsd,
      };
    }
    return rows;
  }
  if (assetId === XAUT_ASSET_ID) return {};
  return fixedInput.chainCirculatingById[assetId] ?? {};
}

/**
 * A lost or shrunken provider row leaves part of the aggregate without a chain. That part stays in the denominator
 * as supply on an unknown chain, so the rows that are left never gain weight.
 */
function withUnlocatedSupply(fixedInput: Readonly<SafetyScoreV9CompilerInput>, assetId: string, rows: V9CurrentChainRows): V9CurrentChainRows {
  if (SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS.includes(assetId)) return rows;
  const meta = ACTIVE_META_BY_ID.get(assetId);
  const supply = fixedInput.aggregateCirculatingById?.[assetId];
  const aggregate = getCirculatingRawOrNull(supply);
  if (!aggregate) return rows;
  if (Object.keys(rows).length === 0) {
    const [contract, ...others] = meta?.contracts ?? [];
    // The Kinesis total can still cover the native chains, which are not in the registry.
    if (!contract || CURATED_NATIVE_SINGLE_ROUTE_SUPPLY_ATTRIBUTION[assetId] || isKinesisWrapperSupplyId(assetId) ||
      REVIEWED_SUPPLY_ATTRIBUTION_ENVELOPE.independentLiabilityAssetIds.includes(assetId)) return rows;
    // The one contract of a coin holds its whole supply, also without a row that says so.
    if (others.length === 0) return { [contract.chain]: { current: aggregate } };
    // Only a multi-chain coin that DefiLlama lists or that we read chain by chain owes its rows.
    if (!meta?.llamaId && supply?.observedAtSec !== null && (selectCuratedAggregateOnchainSupplyProbeContracts(meta!)?.length ?? 0) <= 1) return rows;
  }
  const policy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
  const unlocated = aggregate - Object.values(rows).reduce((sum, row) => sum + row.current, 0);
  return unlocated > Math.max(policy.conservationAbsoluteToleranceUsd, aggregate * policy.conservationRelativeTolerance)
    // A chain of the coin whose row is lost stays known, with nothing measured on it.
    ? { ...Object.fromEntries((meta?.contracts ?? []).filter(({ chain }) => !Object.keys(rows).some((row) => resolveChainId(row) === resolveChainId(chain)))
      .map(({ chain }) => [chain, { current: 0 }])), ...rows, [V9_UNLOCATED_SUPPLY_LABEL]: { current: unlocated } } : rows;
}

/** Keep the captured rows intact for diagnostics even if allocation fails. */
export function safetyScoreV9ChainAllocation(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
): { chainRows: V9CurrentChainRows; unreconciled: string | null } {
  const chainRows = safetyScoreV9ChainRows(fixedInput, assetId);
  const unreconciled = fixedInput.safetyScoreV9SupplyAttributionById?.[assetId]
    ? null : unreconciledProviderDestination(assetId, chainRows);
  if (unreconciled !== null) {
    // A conflicting subtotal must never replace the aggregate or reweight siblings.
    const aggregate = getCirculatingRawOrNull(fixedInput.aggregateCirculatingById?.[assetId]);
    const policy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
    const total = Object.values(chainRows).reduce((sum, row) => sum + row.current, 0);
    if (aggregate === null || aggregate <= 0 || !Number.isFinite(total) || Math.abs(total - aggregate) >
      Math.max(policy.conservationAbsoluteToleranceUsd, aggregate * policy.conservationRelativeTolerance)) {
      return { chainRows: {}, unreconciled };
    }
  }
  return { chainRows: withUnlocatedSupply(fixedInput, assetId, chainRows), unreconciled };
}

export function safetyScoreV9ChainSupplyObservedAtSec(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  fallbackObservedAtSec: number,
): number {
  const attribution =
    fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
  const aggregateObservedAtSec =
    fixedInput.aggregateCirculatingById[assetId]?.observedAtSec;
  if (!attribution && economicPartitionInventoryDigest(assetId) !== undefined) {
    const { clockGap, splitProvenance } = economicSplitClockStatus(fixedInput, assetId);
    if (clockGap || !splitProvenance || aggregateObservedAtSec == null) {
      throw new Error(`economic-partition-missing: ${clockGap ?? "aggregate-clock"}`);
    }
    return Math.min(splitProvenance.originalSplitSec, aggregateObservedAtSec);
  }
  if (!attribution) return aggregateObservedAtSec ?? fallbackObservedAtSec;
  return Math.min(
    attribution.observedAtSec,
    aggregateObservedAtSec ?? fallbackObservedAtSec,
  );
}

/** Evidence source ids of the non-provider chain-supply lanes. */
export const SAFETY_SCORE_V9_CHAIN_SUPPLY_LOCK_MINT_SOURCE_ID = "safety-score-v9-lock-mint-attribution";
export const SAFETY_SCORE_V9_CHAIN_SUPPLY_REVIEWED_DEPLOYMENT_SOURCE_ID = "safety-score-v9-reviewed-deployment-attribution";

/**
 * Evaluation-time ceiling for one census bound (PLAN §4.6 R3, OP-R0 S-14).
 * The store and the consumer read the one declared per-source chain-supply
 * ceiling for `deployment-supply-census-v1`, so a packet the store serves is
 * never rejected only because this lane used a narrower window. An expired
 * bound still returns the deployment's datums to required on the next capture:
 * there is no carry-forward and no re-dating.
 */
export function safetyScoreV9DeploymentSupplyCensusMaxAgeSec(): number {
  return deploymentSupplyCensusMaxAgeSec();
}

/**
 * Single authority for the evidence source id that owns an asset's chain-supply
 * rows. The published chain-supply evidence and the per-source ceiling both
 * resolve through it, so a new attribution model cannot inherit another lane's
 * ceiling by accident.
 */
export function safetyScoreV9ChainSupplySourceId(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
): string {
  const attribution = fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
  switch (attribution?.model) {
    case undefined:
      return V9_CHAIN_SUPPLY_PROVIDER_SOURCE_ID;
    case "reviewed-economic-deployment-partition-v1":
      return V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.journalSourceId;
    case "canonical-lock-mint-partition-v1":
    case "canonical-lock-mint-group-partition-v2":
      return SAFETY_SCORE_V9_CHAIN_SUPPLY_LOCK_MINT_SOURCE_ID;
    case "reviewed-deployment-unit-partition-v1":
      return SAFETY_SCORE_V9_CHAIN_SUPPLY_REVIEWED_DEPLOYMENT_SOURCE_ID;
  }
}

/**
 * v10.38 per-source chain-supply ceiling
 * (`semantic.supplyAttribution.chainSupplyMaxAgeBySource`). A listed source has
 * one ceiling; an unlisted source fails closed to the policy default window
 * (base plus carry). `declaredMaxAgeSec` is the source clock's own published
 * window and may only tighten that default, never raise it.
 */
export function safetyScoreV9ChainSupplyMaxAgeSecForSource(
  sourceId: string,
  declaredMaxAgeSec: number | null = null,
): number {
  const { defaultMaxAgeSec, carryForwardExtraSec, maxAgeSecBySource } =
    V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.chainSupplyMaxAgeBySource;
  const listedMaxAgeSec = maxAgeSecBySource[sourceId];
  if (listedMaxAgeSec !== undefined) return listedMaxAgeSec;
  const baseMaxAgeSec = declaredMaxAgeSec === null
    ? defaultMaxAgeSec
    : Math.min(declaredMaxAgeSec, defaultMaxAgeSec);
  return baseMaxAgeSec + carryForwardExtraSec;
}

export function safetyScoreV9ChainSupplyMaxAgeSec(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  fallbackMaxAgeSec: number | null,
): number | null {
  const attribution =
    fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
  // Per-asset lane admission contracts keep their reviewed windows; they are
  // narrower than the generic source ceiling and must never contradict the
  // capture-time gate that admitted the packet.
  if (attribution?.model === "reviewed-economic-deployment-partition-v1") {
    return supplyAttributionPinMaxAgeSec(attribution.deployments.map((row) => row.chainId));
  }
  if (assetId === XAUT_ASSET_ID && attribution?.model === "canonical-lock-mint-group-partition-v2") {
    return attribution.carriedForwardFromGenerationId === undefined
      ? XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC
      : XAUT_SUPPLY_ATTRIBUTION_CARRY_FORWARD_MAX_AGE_SEC;
  }
  return safetyScoreV9ChainSupplyMaxAgeSecForSource(
    safetyScoreV9ChainSupplySourceId(fixedInput, assetId),
    fallbackMaxAgeSec,
  );
}

export function safetyScoreV9ChainSupplySourcePayload(fixedInput: Readonly<SafetyScoreV9CompilerInput>) {
  const attributionById = fixedInput.safetyScoreV9SupplyAttributionById ?? {};
  return {
    chainCirculatingById: fixedInput.chainCirculatingById,
    ...(Object.keys(attributionById).length > 0
      ? { safetyScoreV9SupplyAttributionById: attributionById }
      : {}),
    dexDeploymentSupplyCoverageById: fixedInput.dexDeploymentSupplyCoverageById,
  };
}

export function safetyScoreV9ChainSupplySourceGenerationId(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
): string {
  const digest = sha256Hex(
    stableJsonStringifyV1({
      domain: "safety-score-v9.chain-supply.v1",
      payload: safetyScoreV9ChainSupplySourcePayload(fixedInput),
    }),
  );
  return `chain-supply:v1:${digest}`;
}

export function aggregateSupplyUsd(
  fixedInput: Readonly<SafetyScoreV9SupplyAttributionInput>,
  assetId: string,
): number | null {
  return getCirculatingRawOrNull(fixedInput.aggregateCirculatingById[assetId]);
}

function hasUpstreamChainSupply(
  fixedInput: Readonly<SafetyScoreV9SupplyAttributionInput>,
  assetId: string,
): boolean {
  // A positive provider subtotal cannot suppress an exhaustive deployment
  // census. Complete, current, aggregate-reconciled provider inventories still
  // win; ambiguous same-chain rows and omitted zero legs do not.
  return hasCompleteEligibleProviderSupply(fixedInput, assetId, ACTIVE_META_BY_ID.get(assetId)) &&
    (economicPartitionInventoryDigest(assetId) === undefined || !economicSplitClockStatus(fixedInput, assetId).clockGap);
}

export function safetyScoreV9SupplyAttributionExpectedAssetIds(
  fixedInput: Readonly<SafetyScoreV9SupplyAttributionInput>,
): string[] {
  const activeAssetIds = new Set(fixedInput.activeAssetIds);
  return SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS.filter(
    (assetId) =>
      activeAssetIds.has(assetId) &&
      (assetId === XAUT_ASSET_ID ||
        !hasUpstreamChainSupply(fixedInput, assetId)),
  );
}

/**
 * Single owner of the asset → journal sourceId binding; the descriptor table
 * and the generation-side binding assertions resolve through it.
 */
export const SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_SOURCE_ID_BY_ASSET: Readonly<
  Record<string, SupplyAttributionJournalV1["sourceId"]>
> = {
  [XAUT_ASSET_ID]: "xaut.canonical-lock-mint-group-partition.v2",
  ...Object.fromEntries([...REVIEWED_ECONOMIC_SUPPLY_PLANS.keys()].map(assetId => [
    assetId, V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.journalSourceId,
  ])),
  "wm-m0": "wm.reviewed-deployment-unit-partition.v1",
  ...Object.fromEntries(
    CENTRIFUGE_BURN_MINT_ASSET_IDS.map(
      (assetId): [string, SupplyAttributionJournalV1["sourceId"]] => [
        assetId,
        "centrifuge.reviewed-deployment-unit-partition.v1",
      ],
    ),
  ),
};
