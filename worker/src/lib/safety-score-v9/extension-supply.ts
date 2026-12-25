import type { BridgeRouteRiskProfile } from "@shared/types/stablecoin-meta-control-schemas";
import { safetyScoreV9TransferDeploymentKey } from "@shared/types/safety-score-v9-transfer-overlays";
import { resolveChainId } from "@shared/types/chain-identity";
import {
  V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX,
  V9_REPRESENTATION_GROUP_ROUTE_PREFIX,
  V9_UNCANONICALIZED_CHAIN_POOL_ROUTE_PREFIX,
  V9_UNLOCATED_SUPPLY_LABEL,
} from "@shared/lib/safety-score-v9/facts";
import { economicPartitionInventoryDigest, economicAllocationGap } from "@shared/lib/safety-score-v9/economic-partition";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { compareText } from "@shared/lib/safety-score-v9/primitives";
import { getCirculatingRawOrNull, isOnchainSupplyPartitionExcluded } from "@shared/lib/supply";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { CURATED_NATIVE_SINGLE_ROUTE_SUPPLY_ATTRIBUTION } from "./curated-single-route-supply";
import type { SafetyScoreV9FactSetExtensionV2 } from "./fact-set-schema";
import { bridgeRouteObservationState, type V9ExtensionRegistryMeta } from "./extension-shared";
import type { SafetyScoreV9CompilerInput } from "./native-input";
import {
  safetyScoreV9ChainAllocation,
  safetyScoreV9ChainRows,
  safetyScoreV9DeploymentSupplyCensusMaxAgeSec,
  safetyScoreV9SupplyAttributionExpectedAssetIds,
  SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS,
} from "./supply-attribution";
import { additiveSupplyDeployments, normalizeReviewedDeploymentAddress, reviewedSupplyRouteKind, reviewedEconomicDeploymentAttributionValidationError, hasCompleteEligibleProviderSupply, REVIEWED_ECONOMIC_SUPPLY_PLANS, REVIEWED_ECONOMIC_SUPPLY_PLAN_QUARANTINES, REVIEWED_SUPPLY_ATTRIBUTION_ENVELOPE } from "./supply-attribution-contract";
import { ReviewedProviderRowExclusionSchema } from "@shared/types/safety-score-v9-supply-attribution";
import {
  deploymentSupplyCensusRejectionCode,
  type V9DeploymentSupplyCensusRejectionReason,
} from "@shared/types/safety-score-v9-deployment-supply-census";
import type { V9AssetFactsV3, V9DeploymentSupplyCensusDiagnosticV1 } from "@shared/types/safety-score-v9-facts";
import { createReviewedAssetRegistry } from "@shared/lib/safety-score-v9/reviewed-registry";
import {
  exactInputBoundTransferMaterialityPacket,
  type SafetyScoreV9TransferMaterialityGeneration,
} from "./transfer-materiality";
import {
  XAUT0_ADAPTER_FAILURE_DOMAIN,
  XAUT0_COMMON_FAILURE_DOMAIN,
} from "./xaut-supply-attribution-contract";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
import { buildReviewedEconomicDeploymentInventory, economicSplitClockStatus,
  REVIEWED_PROVIDER_CHAIN_PARTITIONS, deriveReviewedProviderChainPartition } from "./supply-attribution-contract";

type ExtensionAsset = SafetyScoreV9FactSetExtensionV2["assets"][number];
type SupplyReview = NonNullable<ExtensionAsset["supplyReview"]>;
const RAW_UNIT_SHARE_SCALE = 10n ** 18n;

const SUPPLY_ATTRIBUTION_REVIEWS = REVIEWED_SUPPLY_ATTRIBUTION_ENVELOPE;
export type ReviewedProviderRowExclusionRow = ReturnType<typeof ReviewedProviderRowExclusionSchema.parse>;
const providerRowExclusionRegistry = createReviewedAssetRegistry({
  rows: SUPPLY_ATTRIBUTION_REVIEWS.providerRowExclusionReviews ?? [],
  schema: ReviewedProviderRowExclusionSchema,
  path: "supplyAttribution.providerRowExclusionReviews",
  keyOf: row => typeof row.providerChainLabel === "string" ? `${row.assetId}:${row.providerChainLabel}` : undefined,
  keyPath: "providerChainLabel",
});
/** Injected reviews replace the shared curated registry; the same schema and key paths admit both. */
function providerRowExclusionsFor(reviews: readonly ReviewedProviderRowExclusionRow[] | undefined) {
  if (reviews === undefined) return providerRowExclusionRegistry;
  return createReviewedAssetRegistry({
    rows: reviews,
    schema: ReviewedProviderRowExclusionSchema,
    path: "supplyAttribution.providerRowExclusionReviews",
    keyOf: row => typeof row.providerChainLabel === "string" ? `${row.assetId}:${row.providerChainLabel}` : undefined,
    keyPath: "providerChainLabel",
  });
}
const SAFETY_SCORE_V9_INDEPENDENT_LIABILITY_SUPPLY_ASSET_IDS = Object.freeze(
  SUPPLY_ATTRIBUTION_REVIEWS.independentLiabilityAssetIds.sort(compareText),
);
const INDEPENDENT_LIABILITY_SUPPLY_ASSET_ID_SET = new Set(
  SAFETY_SCORE_V9_INDEPENDENT_LIABILITY_SUPPLY_ASSET_IDS,
);

export interface BuildSafetyScoreV9SupplyReviewOptions {
  meta?: V9ExtensionRegistryMeta;
  transferMaterialityGeneration?: SafetyScoreV9TransferMaterialityGeneration | null;
  /** Injected reviewed provider-row exclusions; omitted reads the shared curated registry. */
  providerRowExclusionReviews?: readonly ReviewedProviderRowExclusionRow[];
}

/**
 * One built supply review plus the census packet outcomes that travelled with
 * it. The review is hashed into the fact extension, so a diagnostic cannot live
 * inside it; returning them together keeps a rejection reason out of the
 * published bytes without retaining any state after the build returns.
 */
export interface SafetyScoreV9SupplyAdmission {
  readonly review: SupplyReview | null;
  readonly censusDiagnostics: readonly V9DeploymentSupplyCensusDiagnosticV1[];
}

export type SafetyScoreV9NullSupplyReviewOutcomeState =
  | "missing-profile"
  | "ambiguous-route-join"
  | "unpartitioned-aggregate"
  | "stale-review"
  | "generation-outcome-missing"
  | "attribution-rpc-rejection";

export interface SafetyScoreV9NullSupplyReviewOutcome {
  state: SafetyScoreV9NullSupplyReviewOutcomeState;
  responsibility: "integration-missing" | "producer-failed";
  chainRowCount: number;
  canonicalizationFailureCount: number;
  reviewRouteCount: number;
  attributionRejectionCode: string | null;
}

const STALE_ATTRIBUTION_REJECTION_CODES = new Set([
  "safe-block-unavailable",
  "transparency-stale",
  "finalized-block-unavailable",
  "observation-stale",
]);
const INTEGRATION_ATTRIBUTION_REJECTION_CODES = new Set([
  "route-inventory-unavailable",
  "deployment-identity-unavailable",
  "deployment-identity-authored-withholding",
  "deployment-identity-mismatch",
  "transparency-source-config-unavailable",
]);

/**
 * Projects the exact null-review cause into score-bearing generation metadata.
 * Missing/invalid bridge profiles and non-unique/canonicalization joins belong
 * to integration; stale runtime input and rejected/missing attribution packets
 * belong to the producer. An asset whose intake published only an aggregate
 * offers no per-chain rows to join at all, so its cause is the absent
 * partition, not an ambiguous one. No branch manufactures a route or a supply
 * share.
 */
export function diagnoseSafetyScoreV9NullSupplyReviewOutcome(input: {
  fixedInput: Readonly<SafetyScoreV9CompilerInput>;
  assetId: string;
  bridgeObservationState: "missing" | "stale" | "bounded-unknown" | "known";
  reviewRouteCount: number;
  chainInputStale: boolean;
}): SafetyScoreV9NullSupplyReviewOutcome {
  const chainRows = safetyScoreV9ChainRows(input.fixedInput, input.assetId);
  const chainLabels = Object.keys(chainRows);
  const latestAttributionRecord = [
    ...(input.fixedInput.supplyAttributionJournalById?.[input.assetId] ?? []),
  ].sort((left, right) => right.completedAtSec - left.completedAtSec)[0];
  const attributionRejectionCode =
    latestAttributionRecord?.admissionCode !== "supply-attribution.admission.accepted"
      ? latestAttributionRecord?.rejectionCode ?? latestAttributionRecord?.admissionCode ?? null
      : null;
  const base = {
    chainRowCount: chainLabels.length,
    canonicalizationFailureCount: chainLabels.filter((chain) => resolveChainId(chain) === null).length,
    reviewRouteCount: input.reviewRouteCount,
    attributionRejectionCode,
  };

  if (input.bridgeObservationState === "missing") {
    return { state: "missing-profile", responsibility: "integration-missing", ...base };
  }
  if (
    input.chainInputStale ||
    input.bridgeObservationState === "stale" ||
    (attributionRejectionCode !== null && STALE_ATTRIBUTION_REJECTION_CODES.has(attributionRejectionCode))
  ) {
    return { state: "stale-review", responsibility: "producer-failed", ...base };
  }
  if (
    attributionRejectionCode !== null &&
    INTEGRATION_ATTRIBUTION_REJECTION_CODES.has(attributionRejectionCode)
  ) {
    return { state: "ambiguous-route-join", responsibility: "integration-missing", ...base };
  }
  const expectsRuntimeAttribution =
    safetyScoreV9SupplyAttributionExpectedAssetIds(input.fixedInput).includes(input.assetId) ||
    (INDEPENDENT_LIABILITY_SUPPLY_ASSET_ID_SET.has(input.assetId) &&
      !isOnchainSupplyPartitionExcluded(input.assetId) &&
      !hasCompleteEligibleProviderSupply(input.fixedInput, input.assetId, ACTIVE_META_BY_ID.get(input.assetId)));
  if (attributionRejectionCode !== null) {
    return {
      state: "attribution-rpc-rejection",
      responsibility: "producer-failed",
      ...base,
    };
  }
  // The caller already failed to build a review. An admitted packet that cannot
  // join that review is an integration failure, not an absent producer outcome.
  if (input.fixedInput.safetyScoreV9SupplyAttributionById?.[input.assetId]) {
    return { state: "ambiguous-route-join", responsibility: "integration-missing", ...base };
  }
  if (expectsRuntimeAttribution) {
    return {
      state: "generation-outcome-missing",
      responsibility: "producer-failed",
      ...base,
    };
  }
  // No per-chain rows exist, no runtime partition was owed, and nothing was
  // rejected: there was never a route join to be ambiguous about. Naming it
  // `ambiguous-route-join` sent curation looking for a duplicate or missing
  // reviewed route that does not exist.
  if (chainLabels.length === 0) {
    return { state: "unpartitioned-aggregate", responsibility: "integration-missing", ...base };
  }
  return { state: "ambiguous-route-join", responsibility: "integration-missing", ...base };
}

function canonicalChainKey(raw: string): string {
  return resolveChainId(raw) ?? raw.toLowerCase();
}

/**
 * DefiLlama's legacy "Hyperliquid L1" label includes these HyperEVM ERC-20
 * observations. Their pinned adapters read the exact EVM contracts below, not
 * HyperCore token IDs. This is provider identity repair, never a global chain
 * alias or a new quantity; USDC's genuine HyperCore row stays on HyperCore.
 *
 * Reviewed 2026-10-07 against DefiLlama/peggedassets-server commit
 * 43ea0e28655f7391e57ac687f84377c0bcf8a39a, under src/adapters/peggedAssets/.
 * Each comment names the exact adapter evidence file. Global-config additions
 * were reviewed 2026-10-11 at that same commit; SDK 5.0.236 providers.json binds
 * `hyperliquid` to EVM chain 999 (HyperEVM), not HyperCore.
 */
const DEFILLAMA_HYPEREVM_SUPPLY_IDENTITIES: Readonly<Record<string, {
  llamaId: string;
  address: string;
}>> = {
  // tether/layerzeroConfig.ts
  "usdt-tether": { llamaId: "1", address: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb" },
  // ethena-usde/layerzeroConfig.ts
  "usde-ethena": { llamaId: "146", address: "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34" },
  // m-by-m^0/index.ts
  "m-m0": { llamaId: "213", address: "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b" },
  // frax-usd/index.ts
  "frxusd-frax": { llamaId: "235", address: "0x80eede496655fb9047dd39d9f418d5483ed600df" },
  // reservoir-stablecoin/layerzeroConfig.ts
  "rusd-reservoir": { llamaId: "217", address: "0x866d66f64fb81461903e1e38d998e747ecf35e78" },
  // src/peggedData/peggedData.ts: BOLD id 269, hyperliquid.bridgedFromETH
  "bold-liquity": { llamaId: "269", address: "0x84533b1512a3a23f0c9668d88fdf86feffdbb11a" },
  // src/peggedData/peggedData.ts: FEUSD id 251, hyperliquid.issued
  "feusd-felix": { llamaId: "251", address: "0x02c6a2fa58cc01a18b8d9e00ea48d65e4df26c70" },
  // src/peggedData/peggedData.ts: USDXL id 322, hyperliquid.issued
  "usdxl-last": { llamaId: "322", address: "0xca79db4b49f608ef54a5cb813fbed3a6387bc645" },
  // src/peggedData/peggedData.ts: Monetrix USDM id 404, hyperliquid.issued.
  // src/peggedAssets/utils/importAdapter.ts uses chainConfig when its module is absent.
  "usdm-monetrix": { llamaId: "404", address: "0xe2d2959f89b6389deb624bf076fe7d9e5401f377" },
  // 2026-12-12, peggedassets-server 3966fc41b8c1afc396c05b26575426ecdc0bd414:
  // src/peggedData/peggedData.ts: Delpho USDV id 431, hyperliquid.issued.
  "usdv-delpho": { llamaId: "431", address: "0x8c6eb3c8d1fddc752684274fb4a3eb98dbe9cd26" },
  // 2026-12-24, peggedassets-server c61c91f121dced05d1d905a283b614f9ebead626:
  // src/peggedData/peggedData.ts: Parallel USDp id 291, hyperliquid.issued.
  "usdp-parallel": { llamaId: "291", address: "0xbe65f0f410a72bec163dc65d46c83699e957d588" },
};

export function canonicalProviderSupplyChainKey(
  assetId: string,
  raw: string,
  contracts?: V9ExtensionRegistryMeta["contracts"],
): string {
  const identity = DEFILLAMA_HYPEREVM_SUPPLY_IDENTITIES[assetId];
  if (identity !== undefined && (raw === "Hyperliquid L1" || raw === "hyperliquid")) {
    const meta = ACTIVE_META_BY_ID.get(assetId);
    if (meta?.detailProvider === "defillama" && meta.llamaId === identity.llamaId &&
        (contracts ?? meta.contracts)?.some(contract => contract.chain === "hyperevm" &&
          contract.address.toLowerCase() === identity.address)) {
      return "hyperevm";
    }
  }
  return canonicalChainKey(raw);
}

function routeChain(routeId: string): string | null {
  const separator = routeId.indexOf(":");
  return separator > 0 ? canonicalChainKey(routeId.slice(0, separator)) : null;
}

export const V9_UNMATCHED_CHAIN_ROUTE_PREFIX = "unmatched-chain:";
export {
  V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX,
  V9_REPRESENTATION_GROUP_ROUTE_PREFIX,
  V9_UNCANONICALIZED_CHAIN_POOL_ROUTE_PREFIX,
};

const REPRESENTATION_GROUP_MATERIAL_SHARE_THRESHOLD = Math.min(
  V9_CANDIDATE_POLICY_V1.policy.semantic.materiality
    .deploymentMaterialSharePct / 100,
  V9_CANDIDATE_POLICY_V1.policy.semantic.materiality
    .commonModeShareThreshold,
);

function finalizeSupplyReview(review: SupplyReview): SupplyReview {
  return {
    selectedBridgeRoutes: review.selectedBridgeRoutes
      .map((route) => ({
        ...route,
        supplyShare: Math.min(1, Math.max(0, route.supplyShare)),
      }))
      .sort((left, right) => compareText(left.deploymentRouteKey, right.deploymentRouteKey)),
    selectedRouteSupplyShare: Math.min(1, Math.max(0, review.selectedRouteSupplyShare)),
    unknownRouteSupplyShare: Math.min(1, Math.max(0, review.unknownRouteSupplyShare)),
    unreviewedRouteSupplyShare: Math.min(1, Math.max(0, review.unreviewedRouteSupplyShare)),
    failureDomains: [
      ...new Map(review.failureDomains.map((domain) => [`${domain.kind}:${domain.key}`, domain])).values(),
    ].sort((left, right) => compareText(`${left.kind}:${left.key}`, `${right.kind}:${right.key}`)),
  };
}


function buildReviewedDeploymentSupplyReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  profile: BridgeRouteRiskProfile | undefined,
): SupplyReview | null {
  const attribution = fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
  if (attribution?.model !== "reviewed-deployment-unit-partition-v1" || !profile) return null;

  const { routes } = additiveSupplyDeployments(assetId, { bridgeRouteRisk: profile });
  const deployments = attribution.deployments;
  if (routes.length !== deployments.length || deployments.length === 0) return null;
  if (new Set(deployments.map((deployment) => deployment.routeId)).size !== deployments.length) {
    return null;
  }

  const routeById = new Map(routes.map((route) => [route.id, route]));
  const totalUsd = deployments.reduce((sum, deployment) => sum + deployment.currentSupplyUsd, 0);
  if (totalUsd <= 0) return null;

  const selectedBridgeRoutes: SupplyReview["selectedBridgeRoutes"][number][] = [];
  const failureDomains: SupplyReview["failureDomains"][number][] = [];
  let reviewedSelectedUsd = 0;
  let unreviewedUsd = 0;
  for (const deployment of deployments) {
    const route = routeById.get(deployment.routeId);
    const routeContractAddress = route?.contractAddress ??
      (route?.id.includes(":") ? route.id.slice(route.id.indexOf(":") + 1) : undefined);
    if (
      !route ||
      routeContractAddress === undefined ||
      canonicalChainKey(route.destinationChain ?? route.id.slice(0, route.id.indexOf(":"))) !==
        canonicalChainKey(deployment.chainId) ||
      normalizeReviewedDeploymentAddress(deployment.chainId, routeContractAddress) !==
        normalizeReviewedDeploymentAddress(deployment.chainId, deployment.contractAddress)
    ) {
      return null;
    }

    // R6 boundary (v10.57): supply-partition route reviewState follows per-route
    // reviewDisposition only; whole-profile expiry/retirement is enforced at
    // bridge evaluation and via the additive lapsedBridgeDeploymentCeilings
    // downward ceiling (using the last-reviewed s_native = 1 - s_bridged split
    // only to prevent a score rise on lapse, never as positive quality evidence).
    const reviewed = route.reviewDisposition === "reviewed" &&
      bridgeRouteObservationState(route, fixedInput.clockSec) !== "future";
    if (reviewed) reviewedSelectedUsd += deployment.currentSupplyUsd;
    else unreviewedUsd += deployment.currentSupplyUsd;
    selectedBridgeRoutes.push(
      reviewed
        ? {
            deploymentRouteKey: route.id,
            supplyUsd: deployment.currentSupplyUsd,
            supplyShare: deployment.currentSupplyUsd / totalUsd,
            reviewState: "selected-reviewed",
            reviewedRouteKind:
              route.routeClass === "native" || route.issuanceModel === "native-issuance" ? "native" : "controlled",
          }
        : {
            deploymentRouteKey: route.id,
            supplyUsd: deployment.currentSupplyUsd,
            supplyShare: deployment.currentSupplyUsd / totalUsd,
            reviewState: "selected-unresolved",
          },
    );
    for (const key of route.failureDomainKeys?.length ? route.failureDomainKeys : [route.id]) {
      failureDomains.push({ kind: "bridge-route", key });
    }
  }

  return finalizeSupplyReview({
    selectedBridgeRoutes,
    selectedRouteSupplyShare: reviewedSelectedUsd / totalUsd,
    unknownRouteSupplyShare: 0,
    unreviewedRouteSupplyShare: unreviewedUsd / totalUsd,
    failureDomains,
  });
}

function buildRepresentationGroupSupplyReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  profile: BridgeRouteRiskProfile | undefined,
): SupplyReview | null {
  const attribution =
    fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
  if (
    attribution?.model !== "canonical-lock-mint-group-partition-v2" ||
    attribution.assetId !== assetId ||
    !profile
  ) {
    return null;
  }
  const routes = profile.routes ?? [];
  const canonicalRoute = routes.find(
    (route) => route.id === attribution.canonical.routeId,
  );
  const groupedRoutes = routes
    .filter(
      (route) =>
        route.representationId ===
        attribution.representationGroup.representationId,
    )
    .sort((left, right) => compareText(left.id, right.id));
  const expectedRouteIds =
    attribution.representationGroup.routeIds;
  const commonFailureDomainKeys = groupedRoutes.length > 0
    ? groupedRoutes
        .slice(1)
        .reduce(
          (common, route) => {
            const routeDomains = new Set(route.failureDomainKeys ?? []);
            return common.filter((key) => routeDomains.has(key));
          },
          [...(groupedRoutes[0]!.failureDomainKeys ?? [])].sort(compareText),
        )
    : [];
  if (
    !canonicalRoute ||
    canonicalRoute.routeClass !== "native" ||
    canonicalRoute.issuanceModel !== "native-issuance" ||
    canonicalRoute.reviewDisposition !== "reviewed" ||
    bridgeRouteObservationState(canonicalRoute, fixedInput.clockSec) === "future" ||
    groupedRoutes.length !== routes.length - 1 ||
    groupedRoutes.length !== expectedRouteIds.length ||
    groupedRoutes.some(
      (route, index) =>
        route.id !== expectedRouteIds[index] ||
        (route.reviewDisposition !== "retired" && (
          route.reviewDisposition !== "reviewed" ||
          bridgeRouteObservationState(route, fixedInput.clockSec) === "future" ||
          route.riskTier !== attribution.representationGroup.riskTier ||
          route.routeClass === "native" ||
          route.issuanceModel !== "wrapped-representation" ||
          route.semantics !== "lock-mint"
        )),
    ) ||
    !commonFailureDomainKeys.includes(XAUT0_COMMON_FAILURE_DOMAIN) ||
    !attribution.representationGroup.failureDomainKeys.includes(
      XAUT0_ADAPTER_FAILURE_DOMAIN,
    ) ||
    commonFailureDomainKeys.some(
      (key) =>
        !attribution.representationGroup.failureDomainKeys.includes(key),
    )
  ) {
    return null;
  }

  const canonicalSupplyUsd = attribution.canonical.currentSupplyUsd;
  const groupSupplyUsd =
    attribution.representationGroup.currentSupplyUsd;
  const totalUsd = canonicalSupplyUsd + groupSupplyUsd;
  if (!Number.isFinite(totalUsd) || totalUsd <= 0) return null;
  const groupSupplyShare = groupSupplyUsd / totalUsd;
  const groupIsSubmaterial =
    groupSupplyShare < REPRESENTATION_GROUP_MATERIAL_SHARE_THRESHOLD;
  const selectedBridgeRoutes: SupplyReview["selectedBridgeRoutes"] = [{
    deploymentRouteKey: attribution.canonical.routeId,
    supplyUsd: canonicalSupplyUsd,
    supplyShare: canonicalSupplyUsd / totalUsd,
    reviewState: "selected-reviewed",
    reviewedRouteKind: "native",
  }];
  selectedBridgeRoutes.push(
    groupIsSubmaterial
      ? {
          deploymentRouteKey:
            attribution.representationGroup.deploymentRouteKey,
          supplyUsd: groupSupplyUsd,
          supplyShare: groupSupplyShare,
          reviewState: "selected-reviewed",
          reviewedRouteKind: "controlled",
        }
      : {
          deploymentRouteKey:
            attribution.representationGroup.deploymentRouteKey,
          supplyUsd: groupSupplyUsd,
          supplyShare: groupSupplyShare,
          reviewState: "selected-unresolved",
        },
  );
  return finalizeSupplyReview({
    selectedBridgeRoutes,
    selectedRouteSupplyShare: groupIsSubmaterial
      ? 1
      : canonicalSupplyUsd / totalUsd,
    unknownRouteSupplyShare: 0,
    unreviewedRouteSupplyShare: groupIsSubmaterial
      ? 0
      : groupSupplyShare,
    failureDomains:
      attribution.representationGroup.failureDomainKeys.map((key) => ({
        kind: "bridge-route",
        key,
      })),
  });
}

/**
 * Allocates aggregate USD over exact raw totalSupply() observations only for
 * the reviewed inventories whose routes are independent native-mint or direct
 * burn-mint liabilities. Lock-mint and wrapped representations are excluded:
 * their deployment totals can describe the same liability more than once.
 */
function buildIndependentLiabilitySupplyReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  profile: BridgeRouteRiskProfile | undefined,
  options: BuildSafetyScoreV9SupplyReviewOptions,
): SupplyReview | null {
  if (
    !INDEPENDENT_LIABILITY_SUPPLY_ASSET_ID_SET.has(assetId) ||
    // A complete token census can establish transfer scope without covering
    // the aggregate's other liabilities (notably USTB book-entry shares).
    isOnchainSupplyPartitionExcluded(assetId) ||
    !profile ||
    !options.meta ||
    hasCompleteEligibleProviderSupply(fixedInput, assetId, { contracts: options.meta.contracts, bridgeRouteRisk: profile })
  ) return null;

  const packet = exactInputBoundTransferMaterialityPacket({
    assetId,
    meta: options.meta,
    generation: options.transferMaterialityGeneration ?? null,
    registryFingerprint: fixedInput.registryFingerprint,
    baseInputGenerationId: fixedInput.baseInputGenerationId,
    clockSec: fixedInput.clockSec,
  });
  if (packet === null) return null;

  const routes = profile.routes ?? [];
  if (routes.length === 0 || routes.length !== packet.authoritativeDeploymentKeys.length) return null;
  const routeByDeploymentKey = new Map<string, (typeof routes)[number]>();
  for (const route of routes) {
    const chainId = resolveChainId(route.destinationChain);
    if (chainId === null || route.representationId !== undefined) return null;
    const deploymentKey = safetyScoreV9TransferDeploymentKey(
      chainId,
      normalizeReviewedDeploymentAddress(chainId, route.contractAddress),
    );
    const independentLiabilitySemantics =
      route.semantics === "native-mint"
        ? route.issuanceModel === "native-issuance" && route.routeClass === "native"
        : route.semantics === "burn-mint"
          ? route.issuanceModel === "bridge-representation" && route.routeClass !== "native"
          : false;
    if (
      route.id !== deploymentKey ||
      route.reviewDisposition !== "reviewed" ||
      bridgeRouteObservationState(route, fixedInput.clockSec) === "future" ||
      !independentLiabilitySemantics ||
      routeByDeploymentKey.has(deploymentKey)
    ) return null;
    routeByDeploymentKey.set(deploymentKey, route);
  }
  if (
    packet.authoritativeDeploymentKeys.some((deploymentKey) => !routeByDeploymentKey.has(deploymentKey)) ||
    routeByDeploymentKey.size !== packet.authoritativeDeploymentKeys.length
  ) return null;

  const aggregateSupplyUsd = getCirculatingRawOrNull(fixedInput.aggregateCirculatingById[assetId]);
  if (aggregateSupplyUsd === null || aggregateSupplyUsd <= 0) return null;

  const maxDecimals = Math.max(...packet.observations.map((row) => row.decimals));
  const normalizedRawUnits = packet.observations.map(
    (row) => BigInt(row.rawTokenUnits) * 10n ** BigInt(maxDecimals - row.decimals),
  );
  const normalizedTotal = normalizedRawUnits.reduce((sum, value) => sum + value, 0n);
  if (normalizedTotal <= 0n) return null;
  let residualIndex = normalizedRawUnits.length - 1;
  while (residualIndex >= 0 && normalizedRawUnits[residualIndex] === 0n) residualIndex -= 1;
  if (residualIndex < 0) return null;

  let allocatedUsd = 0;
  const supplyUsdByIndex = normalizedRawUnits.map((rawUnits, index) => {
    if (index === residualIndex) return 0;
    const shareScaled = (rawUnits * RAW_UNIT_SHARE_SCALE) / normalizedTotal;
    const supplyUsd = aggregateSupplyUsd * (Number(shareScaled) / Number(RAW_UNIT_SHARE_SCALE));
    allocatedUsd += supplyUsd;
    return supplyUsd;
  });
  const residualUsd = aggregateSupplyUsd - allocatedUsd;
  const residualToleranceUsd = Math.max(0.000001, aggregateSupplyUsd * 1e-12);
  if (!Number.isFinite(residualUsd) || residualUsd < -residualToleranceUsd) return null;
  supplyUsdByIndex[residualIndex] = Math.max(0, residualUsd);

  const failureDomains: SupplyReview["failureDomains"] = [];
  const selectedBridgeRoutes = packet.observations.map((observation, index) => {
    const route = routeByDeploymentKey.get(observation.deploymentKey)!;
    for (const key of route.failureDomainKeys?.length ? route.failureDomainKeys : [route.id]) {
      failureDomains.push({ kind: "bridge-route", key });
    }
    const supplyUsd = supplyUsdByIndex[index]!;
    return {
      deploymentRouteKey: route.id,
      supplyUsd,
      supplyShare: supplyUsd / aggregateSupplyUsd,
      reviewState: "selected-reviewed" as const,
      reviewedRouteKind: route.semantics === "native-mint" ? ("native" as const) : ("controlled" as const),
    };
  });

  return finalizeSupplyReview({
    selectedBridgeRoutes,
    selectedRouteSupplyShare: 1,
    unknownRouteSupplyShare: 0,
    unreviewedRouteSupplyShare: 0,
    failureDomains,
  });
}

/**
 * Distributes the already-published aggregate USD onto the one curated
 * reviewed route of a native-gas asset with no per-chain supply observation.
 * Asserts no new supply number: the aggregate is admitted upstream and the
 * single-route reality is asserted by the reviewed bridge profile, so this
 * partition cannot restate supply or double count. Every gate is fail-closed;
 * see `CURATED_NATIVE_SINGLE_ROUTE_SUPPLY_ATTRIBUTION` for the entry contract.
 */
function buildCuratedNativeSingleRouteSupplyReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  profile: BridgeRouteRiskProfile | undefined,
): SupplyReview | null {
  const entry = CURATED_NATIVE_SINGLE_ROUTE_SUPPLY_ATTRIBUTION[assetId];
  if (entry === undefined || entry.assetId !== assetId || !profile) return null;
  const reviewedAtSec = Date.parse(`${entry.reviewedAt}T00:00:00Z`) / 1000;
  if (!Number.isFinite(reviewedAtSec) || reviewedAtSec > fixedInput.clockSec ||
    fixedInput.clockSec - reviewedAtSec > V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.reviewMaxAgeDays * 86400) return null;

  const routes = profile.routes ?? [];
  if (routes.length !== 1) return null;
  const route = routes[0]!;
  if (
    route.id !== entry.routeId ||
    route.reviewDisposition !== "reviewed" ||
    bridgeRouteObservationState(route, fixedInput.clockSec) === "future"
  ) return null;

  // A real upstream per-chain partition always wins over this curated
  // attribution; the lane only fills the aggregate-only gap.
  if (Object.keys(safetyScoreV9ChainRows(fixedInput, assetId)).length > 0) return null;

  const aggregateSupplyUsd = getCirculatingRawOrNull(fixedInput.aggregateCirculatingById[assetId]);
  if (aggregateSupplyUsd === null || aggregateSupplyUsd <= 0) return null;

  const failureDomains: SupplyReview["failureDomains"] = (
    route.failureDomainKeys?.length ? route.failureDomainKeys : [route.id]
  ).map((key) => ({ kind: "bridge-route", key }));
  return finalizeSupplyReview({
    selectedBridgeRoutes: [{
      deploymentRouteKey: route.id,
      supplyUsd: aggregateSupplyUsd,
      supplyShare: 1,
      reviewState: "selected-reviewed",
      reviewedRouteKind:
        route.routeClass === "native" || route.issuanceModel === "native-issuance" ? "native" : "controlled",
    }],
    selectedRouteSupplyShare: 1,
    unknownRouteSupplyShare: 0,
    unreviewedRouteSupplyShare: 0,
    failureDomains,
  });
}

function admittedProviderRowExclusions(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  review: SupplyReview,
  profile: BridgeRouteRiskProfile | undefined,
  registry: ReturnType<typeof providerRowExclusionsFor>,
): SupplyReview["providerRowExclusions"] {
  const entries = registry.getAll(assetId);
  if (entries.length === 0) return undefined;
  const rows = safetyScoreV9ChainRows(fixedInput, assetId);
  const aggregate = getCirculatingRawOrNull(fixedInput.aggregateCirculatingById?.[assetId] ?? {});
  const total = Object.values(rows).reduce((sum, row) => sum + row.current, 0);
  const own = ACTIVE_META_BY_ID.get(assetId);
  // Keep original rows and aggregate; only the policy's conservation budget
  // admits their floating-point tails. No corrected or renormalised total.
  if (aggregate === null || aggregate <= 0) return [];
  const policy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
  if (Math.abs(total - aggregate) > Math.max(policy.conservationAbsoluteToleranceUsd,
    aggregate * policy.conservationRelativeTolerance)) return [];
  return entries.flatMap(record => {
    const target = ACTIVE_META_BY_ID.get(record.belongsToAssetId);
    if (record.reviewedAtSec > fixedInput.clockSec || record.expiresAtSec <= fixedInput.clockSec ||
      record.provenance.providerAssetId !== own?.llamaId || own?.detailProvider !== "defillama" ||
      !Object.prototype.hasOwnProperty.call(rows, record.providerChainLabel) || resolveChainId(record.providerChainLabel) !== record.chainId ||
      !target?.contracts?.some(contract => contract.chain === record.chainId && contract.address === record.contractAddress) ||
      !target.contracts.some(contract => contract.chain === record.provenance.remoteChainId && contract.address === record.provenance.remoteTokenAddress) ||
      own.contracts?.some(contract => contract.chain === record.chainId && contract.address === record.contractAddress)) return [];
    // Only the proven foreign surface is eligible: unmatched provider identity
    // or an unresolved exact foreign-contract route, never another own liability.
    const aliases = Object.keys(rows).filter(label => resolveChainId(label) === record.chainId);
    const foreignDeploymentKey = `${record.chainId}:${record.contractAddress}`;
    const foreignRoute = profile?.routes?.find(route => route.id === foreignDeploymentKey);
    const exactForeignRoute = foreignRoute !== undefined && (foreignRoute.contractAddress === undefined ||
      normalizeReviewedDeploymentAddress(record.chainId, foreignRoute.contractAddress) === record.contractAddress);
    const row = review.selectedBridgeRoutes.find(candidate =>
      candidate.supplyUsd === rows[record.providerChainLabel]!.current &&
      ((candidate.reviewState === "unmatched" &&
        candidate.deploymentRouteKey === `${V9_UNMATCHED_CHAIN_ROUTE_PREFIX}${assetId}:${record.chainId}`) ||
        (candidate.reviewState === "selected-unresolved" && exactForeignRoute &&
          candidate.deploymentRouteKey === foreignDeploymentKey)));
    if (aliases.length !== 1 || !row || row.supplyUsd === null || row.supplyUsd > aggregate) return [];
    return [{ review: record, deploymentRouteKey: row.deploymentRouteKey, supplyShare: row.supplyUsd / aggregate }];
  });
}

/**
 * A row the deployment supply census proved below the deployment materiality
 * bar may be admitted as an upper bound (`semantic.materiality.deploymentMaterialSharePct`).
 * At or above the bar the bound is not proof of immateriality, so the share
 * datum stays required: the consumer emits the PLAN outcome code instead of a
 * rejection. The 1% documentation bar (`documentationImmaterialSharePct`)
 * remains independently enforced by the documentation classifier.
 */
export const V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW =
  "deployment-supply-share-requires-reviewed-escrow" as const;

/** Strict bar (share units) for admitting a census row as an immateriality bound. */
export const DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE =
  V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.deploymentMaterialSharePct / 100;

interface AdmittedDeploymentCensusRow {
  readonly routeId: string;
  readonly route: NonNullable<BridgeRouteRiskProfile["routes"]>[number];
  readonly supplyUsd: number;
  readonly supplyShare: number;
}

interface DeploymentSupplyCensusAdmission {
  readonly byChain: ReadonlyMap<string, readonly AdmittedDeploymentCensusRow[]>;
  readonly diagnostics: readonly V9DeploymentSupplyCensusDiagnosticV1[];
}

const EMPTY_DEPLOYMENT_CENSUS_ADMISSION: DeploymentSupplyCensusAdmission = {
  byChain: new Map(),
  diagnostics: [],
};

/**
 * Admits the fixed-input census packet (`safetyScoreV9DeploymentSupplyCensusById`)
 * as a reconciled per-deployment partition. Every bound must be current, carry
 * the consumer's own aggregate denominator, and prove the deployment below the
 * deployment materiality bar; the rest of the chain keeps an ambiguous residual
 * so no unmeasured sibling is narrowed to a false zero. Rejections are named,
 * never a partial packet: an expired or missing bound leaves every datum required.
 */
function admitDeploymentSupplyCensus(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  profile: BridgeRouteRiskProfile | undefined,
  aggregateUsd: number | null,
): DeploymentSupplyCensusAdmission {
  const packet = fixedInput.safetyScoreV9DeploymentSupplyCensusById?.[assetId];
  if (packet === undefined) return EMPTY_DEPLOYMENT_CENSUS_ADMISSION;
  const diagnostics: V9DeploymentSupplyCensusDiagnosticV1[] = packet.rejected.map((rejection) => ({
    deploymentRouteKey: rejection.routeId,
    code: rejection.code,
  }));
  const reject = (reason: V9DeploymentSupplyCensusRejectionReason, routeId: string | null = null): void => {
    diagnostics.push({ deploymentRouteKey: routeId, code: deploymentSupplyCensusRejectionCode(reason) });
  };
  const rejected = (): DeploymentSupplyCensusAdmission => ({
    byChain: new Map(),
    diagnostics: sortDeploymentSupplyCensusDiagnostics(diagnostics),
  });
  // F2: a packet is evidence for the roster it was measured under, not for the
  // compiler base input of the publication that reads it. The census rides the
  // supply-attribution generation, and that generation is consumed one prepare
  // cycle after it was captured (the carrier's own gate admits it by
  // `sourceClockSec <= clockSec`, never by base-input equality). Comparing the
  // census binding to *this* input's base id therefore rejected every packet
  // `generation-mismatch` in every real cycle (2026-10-30 first cycle). The
  // roster is pinned by the registry fingerprint, the denominator by the
  // packet's own aggregate check below, and recency by the two clocks.
  const binding = fixedInput.safetyScoreV9DeploymentSupplyCensusBinding;
  if (binding === undefined) {
    reject("generation-unbound");
    return rejected();
  }
  if (binding.registryFingerprint !== fixedInput.registryFingerprint) {
    reject("generation-mismatch");
    return rejected();
  }
  // R3: a bound carries its own clock. There is no carry-forward and no
  // re-dating, so a packet past the census observation window returns every
  // deployment to required on the next capture.
  if (packet.observedAtSec > fixedInput.clockSec) {
    reject("future-dated-pin");
    return rejected();
  }
  if (fixedInput.clockSec - packet.observedAtSec > safetyScoreV9DeploymentSupplyCensusMaxAgeSec()) {
    reject("observation-stale");
    return rejected();
  }
  if (!packet.conservation.rosterComplete) {
    // R5: a producer without an aggregate denominator already named that read;
    // it is not also a roster gap.
    const denominatorUnread = packet.rejected.some((rejection) =>
      rejection.routeId === null && rejection.code === deploymentSupplyCensusRejectionCode("read-unavailable"));
    if (!denominatorUnread) reject("roster-incomplete");
    return rejected();
  }
  if (!packet.conservation.conserved) {
    reject("conservation-breach");
    return rejected();
  }
  // R4: the reason names the exact failed read. No usable aggregate
  // denominator on this asset is an unavailable read, not a conservation
  // mismatch: the packet's own conservation was checked above.
  if (aggregateUsd === null || aggregateUsd <= 0) {
    reject("read-unavailable");
    return rejected();
  }
  // The producer bounded each share against its own aggregate. Shares are only
  // comparable to this review's rows when both name the same denominator, and
  // any provider chain rows must conserve to that aggregate before census
  // bounds can partition them without producing a non-conserving review.
  const toleranceUsd = packet.conservation.absoluteToleranceUsd +
    packet.conservation.relativeTolerance * Math.max(packet.conservation.aggregateSupplyUsd, aggregateUsd);
  if (Math.abs(packet.conservation.aggregateSupplyUsd - aggregateUsd) > toleranceUsd) {
    reject("conservation-breach");
    return rejected();
  }
  const chainRowValues = Object.values(safetyScoreV9ChainRows(fixedInput, assetId));
  if (chainRowValues.length > 0) {
    const chainSubtotalUsd = chainRowValues.reduce((sum, row) => sum + row.current, 0);
    if (Math.abs(chainSubtotalUsd - aggregateUsd) > toleranceUsd) {
      reject("conservation-breach");
      return rejected();
    }
  }
  const reviewedRoutes = new Map(
    (profile?.routes ?? [])
      .filter((route) => route.reviewDisposition === "reviewed" && bridgeRouteObservationState(route, fixedInput.clockSec) !== "future")
      .map((route) => [route.id, route] as const),
  );
  const byChain = new Map<string, AdmittedDeploymentCensusRow[]>();
  for (const row of packet.deployments) {
    const route = reviewedRoutes.get(row.routeId);
    const chain = routeChain(row.routeId);
    if (route === undefined || chain === null) {
      // Only a reviewed exact route can carry a bound (R1/R4).
      reject("route-unreviewed", row.routeId);
      continue;
    }
    if (!(row.shareUpper < DEPLOYMENT_SUPPLY_CENSUS_BOUND_SHARE)) {
      // ≥ bar: no reviewed escrow rule or exact read exists, so the datum stays
      // required (SA-7: zero admissible escrow rules today).
      diagnostics.push({
        deploymentRouteKey: row.routeId,
        code: V9_DEPLOYMENT_SUPPLY_SHARE_REQUIRES_REVIEWED_ESCROW,
      });
      continue;
    }
    byChain.set(chain, [
      ...(byChain.get(chain) ?? []),
      { routeId: row.routeId, route, supplyUsd: row.supplyUsdUpper, supplyShare: row.shareUpper },
    ]);
  }
  return { byChain, diagnostics: sortDeploymentSupplyCensusDiagnostics(diagnostics) };
}

function sortDeploymentSupplyCensusDiagnostics(
  diagnostics: readonly V9DeploymentSupplyCensusDiagnosticV1[],
): V9DeploymentSupplyCensusDiagnosticV1[] {
  const unique = new Map<string, V9DeploymentSupplyCensusDiagnosticV1>();
  for (const diagnostic of diagnostics) {
    unique.set(`${diagnostic.deploymentRouteKey ?? "*"}:${diagnostic.code}`, diagnostic);
  }
  return [...unique.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([, diagnostic]) => diagnostic);
}

/**
 * Reconciles the exact captured per-chain circulating supply against the
 * reviewed bridge-route rows and returns the census packet outcomes beside the
 * review. A rejected packet never produces a review to carry its reasons, so
 * callers that publish them read this one result instead of a module-level
 * record keyed by asset; nothing outlives the request that built it.
 */
export function buildSafetyScoreV9SupplyAdmission(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  profile: BridgeRouteRiskProfile | undefined,
  options: BuildSafetyScoreV9SupplyReviewOptions = {},
): SafetyScoreV9SupplyAdmission {
  const quarantine = REVIEWED_ECONOMIC_SUPPLY_PLAN_QUARANTINES.get(assetId);
  if (quarantine) throw quarantine;
  const census = admitDeploymentSupplyCensus(
    fixedInput,
    assetId,
    profile,
    getCirculatingRawOrNull(fixedInput.aggregateCirculatingById?.[assetId] ?? {}),
  );
  const review = buildSupplyReview(fixedInput, assetId, profile, options, census);
  // Losing the partition must not erase deployment losses from a rated card.
  // Keep this inside the per-asset quarantine boundary, after independent censuses.
  const requiredDigest = economicPartitionInventoryDigest(assetId);
  if (requiredDigest !== undefined) {
    const meta = { contracts: (options.meta ?? ACTIVE_META_BY_ID.get(assetId))?.contracts, bridgeRouteRisk: profile };
    const packet = fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
    const inventory = buildReviewedEconomicDeploymentInventory(assetId, REVIEWED_ECONOMIC_SUPPLY_PLANS.get(assetId), meta);
    if (inventory?.digest !== requiredDigest) {
      throw new Error("economic-partition-missing: inventory-mismatch");
    }
    if (!review?.selectedBridgeRoutes.length) throw new Error("economic-partition-missing: no complete deployment supply inventory");
    // Economic packets were independently rederived above. A deployment census
    // or another attribution model cannot replace the ledger's split proof.
    if (packet?.model !== "reviewed-economic-deployment-partition-v1") {
      const gap = economicSplitClockStatus(fixedInput, assetId).clockGap;
      if (gap || packet || !hasCompleteEligibleProviderSupply(fixedInput, assetId, meta)) {
        throw new Error(`economic-partition-missing: ${gap ?? "provider-incomplete"}`);
      }
    }
  }
  return {
    review,
    censusDiagnostics: census.diagnostics,
  };
}

/** Check the compiled provider allocation inside asset isolation. Replay also checks shared signals after planning. */
export function economicProviderProjectionGap(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  asset: V9AssetFactsV3,
  meta: V9ExtensionRegistryMeta | undefined,
  domains: readonly string[] = [],
  signals: Parameters<typeof economicAllocationGap>[4] = [],
): string | null {
  const { assetId } = asset;
  const requiredDigest = economicPartitionInventoryDigest(assetId);
  if (requiredDigest === undefined) return null;
  const inventory = buildReviewedEconomicDeploymentInventory(assetId, REVIEWED_ECONOMIC_SUPPLY_PLANS.get(assetId), meta);
  const profile = meta?.bridgeRouteRisk;
  if (inventory?.digest !== requiredDigest || !profile || profile.retired) return "inventory-mismatch";
  if (fixedInput.safetyScoreV9SupplyAttributionById?.[assetId]?.model === "reviewed-economic-deployment-partition-v1") return null;
  const aggregate = getCirculatingRawOrNull(fixedInput.aggregateCirculatingById[assetId]);
  if (aggregate === null || !hasCompleteEligibleProviderSupply(fixedInput, assetId, meta)) return "provider-incomplete";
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

  return economicAllocationGap(asset, aggregate, allocations, domains, signals);
}

/**
 * Reconciles the exact captured per-chain circulating supply against the
 * reviewed bridge-route rows. A reviewed native-only chain can be attributed
 * without a within-chain share-class split; other non-unique joins stay unknown.
 */
function buildSupplyReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  profile: BridgeRouteRiskProfile | undefined,
  options: BuildSafetyScoreV9SupplyReviewOptions,
  census: DeploymentSupplyCensusAdmission,
): SupplyReview | null {
  const exclusionRegistry = providerRowExclusionsFor(options.providerRowExclusionReviews);
  exclusionRegistry.getAll(assetId);
  const economicPacket = fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
  if (economicPacket?.model === "reviewed-economic-deployment-partition-v1") {
    return buildReviewedEconomicDeploymentSupplyReview(fixedInput, assetId, profile);
  }
  const representationGroupReview =
    buildRepresentationGroupSupplyReview(
      fixedInput,
      assetId,
      profile,
    );
  if (representationGroupReview) return representationGroupReview;
  if (
    fixedInput.safetyScoreV9SupplyAttributionById?.[assetId]?.model ===
    "canonical-lock-mint-group-partition-v2"
  ) {
    return null;
  }
  const reviewedDeploymentReview = buildReviewedDeploymentSupplyReview(
    fixedInput,
    assetId,
    profile,
  );
  if (reviewedDeploymentReview) return reviewedDeploymentReview;
  if (
    fixedInput.safetyScoreV9SupplyAttributionById?.[assetId]?.model ===
    "reviewed-deployment-unit-partition-v1"
  ) {
    return null;
  }

  const independentLiabilityReview = buildIndependentLiabilitySupplyReview(
    fixedInput,
    assetId,
    profile,
    options,
  );
  if (independentLiabilityReview) return independentLiabilityReview;

  const curatedSingleRouteReview = buildCuratedNativeSingleRouteSupplyReview(
    fixedInput,
    assetId,
    profile,
  );
  if (curatedSingleRouteReview) return curatedSingleRouteReview;

  const { chainRows, unreconciled } = safetyScoreV9ChainAllocation(fixedInput, assetId);
  const chains = Object.keys(chainRows).sort(compareText);
  const hasEconomicSupplyPlan = REVIEWED_ECONOMIC_SUPPLY_PLANS.has(assetId) ||
    economicPartitionInventoryDigest(assetId) !== undefined;
  const requiresExhaustiveProviderSupply = hasEconomicSupplyPlan ||
    INDEPENDENT_LIABILITY_SUPPLY_ASSET_ID_SET.has(assetId) ||
    SAFETY_SCORE_V9_SUPPLY_ATTRIBUTION_ASSET_IDS.includes(assetId);
  // Every reviewed census lane requires a complete provider fallback. A
  // rejected dedicated census must not certify its original positive subtotal.
  // An admitted deployment census is itself exhaustive (conserved, complete
  // roster, same aggregate), so it supplies its own denominator.
  const aggregateUsd = getCirculatingRawOrNull(fixedInput.aggregateCirculatingById?.[assetId] ?? {});
  const censusAdmitted = census.byChain.size > 0;
  const totalUsd = censusAdmitted || requiresExhaustiveProviderSupply || unreconciled !== null
    ? aggregateUsd
    : chains.reduce((sum, chain) => sum + chainRows[chain]!.current, 0);
  // A read gap must not admit a supply that would be ineligible with every row present.
  const { [V9_UNLOCATED_SUPPLY_LABEL]: gap, ...located } = chainRows;
  const [firstChain] = Object.keys(located);
  const eligibilityInput = hasEconomicSupplyPlan || !gap || firstChain === undefined ? fixedInput : { ...fixedInput, chainCirculatingById:
    { [assetId]: { ...located, [firstChain]: { current: located[firstChain]!.current + gap.current } } } };
  if (chains.length === 0 || totalUsd === null || totalUsd <= 0 ||
    (!censusAdmitted && requiresExhaustiveProviderSupply && !hasCompleteEligibleProviderSupply(eligibilityInput, assetId, options.meta ?
      { contracts: options.meta.contracts, bridgeRouteRisk: profile } : ACTIVE_META_BY_ID.get(assetId)))) return null;

  const routes = profile?.routes ?? [];
  if (chains.length > 1 && profile === undefined) return null;

  const routesByChain = new Map<string, typeof routes>();
  for (const route of routes) {
    const chain = routeChain(route.id);
    if (chain === null) continue;
    routesByChain.set(chain, [...(routesByChain.get(chain) ?? []), route]);
  }

  const supplyByChain = new Map<string, { sourceChain: string; supplyUsd: number }>();
  for (const chain of chains) {
    const key = canonicalProviderSupplyChainKey(assetId, chain, options.meta?.contracts);
    const existing = supplyByChain.get(key);
    supplyByChain.set(key, {
      sourceChain: existing?.sourceChain ?? chain,
      supplyUsd: (existing?.supplyUsd ?? 0) + chainRows[chain]!.current,
    });
  }

  const meta = options.meta ?? ACTIVE_META_BY_ID.get(assetId);
  const chainPartitionReviews = REVIEWED_PROVIDER_CHAIN_PARTITIONS.getAll(assetId);
  const generation = options.transferMaterialityGeneration;
  const partitionPolicy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
  const chainCensusBound = generation !== undefined && generation !== null &&
    generation.registryFingerprint === fixedInput.registryFingerprint &&
    generation.sourceBaseInputGenerationId === fixedInput.baseInputGenerationId &&
    generation.capturedAtSec <= fixedInput.clockSec &&
    fixedInput.clockSec - generation.capturedAtSec <= partitionPolicy.observationMaxAgeSec;
  const nativeProfileChain =
    profile?.tier === "single-chain-or-native" &&
    routes.length === 0 &&
    (profile.controls?.length ?? 0) === 0 &&
    supplyByChain.size === 1 &&
    meta?.id === assetId &&
    (meta.contracts?.length ?? 0) > 0 &&
    meta.contracts!.every((contract) => resolveChainId(contract.chain) === resolveChainId(meta.contracts![0]!.chain))
      ? resolveChainId(meta.contracts![0]!.chain)
      : null;

  const selectedBridgeRoutes: SupplyReview["selectedBridgeRoutes"][number][] = [];
  let unknownUsd = 0;
  let uncanonicalizedUsd = 0;
  let unreviewedUsd = 0;
  const failureDomains: SupplyReview["failureDomains"][number][] = [];
  const addUnmatched = (chain: string, supplyUsd: number, ambiguous: boolean) => {
    const prefix = ambiguous ? V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX : V9_UNMATCHED_CHAIN_ROUTE_PREFIX;
    const deploymentRouteKey = `${prefix}${assetId}:${chain}`;
    unknownUsd += supplyUsd;
    selectedBridgeRoutes.push({ deploymentRouteKey, supplyUsd, supplyShare: supplyUsd / totalUsd, reviewState: "unmatched" });
    failureDomains.push({ kind: "bridge-route", key: deploymentRouteKey });
  };
  for (const [chain, { sourceChain, supplyUsd }] of [...supplyByChain.entries()].sort(([left], [right]) =>
    compareText(left, right),
  )) {
    if (chain === V9_UNLOCATED_SUPPLY_LABEL) {
      addUnmatched(chain, supplyUsd, false);
      continue;
    }
    if (resolveChainId(sourceChain) === null) {
      // Raw provider labels are exact supply observations but not canonical
      // chain identities. Pool them conservatively so aliases cannot each
      // receive an independent subthreshold exemption.
      unknownUsd += supplyUsd;
      uncanonicalizedUsd += supplyUsd;
      continue;
    }
    if (chain === unreconciled) {
      addUnmatched(chain, supplyUsd, true);
      continue;
    }
    const chainRoutes = routesByChain.get(chain) ?? [];
    const chainCensus = census.byChain.get(chain);
    const singleReviewedRouteNotTightened =
      chainCensus !== undefined &&
      chainRoutes.length === 1 &&
      chainRoutes[0]!.reviewDisposition === "reviewed" &&
      bridgeRouteObservationState(chainRoutes[0]!, fixedInput.clockSec) !== "future" &&
      chainCensus.length === 1 &&
      chainCensus[0]!.routeId === chainRoutes[0]!.id &&
      chainCensus[0]!.supplyShare >= supplyUsd / totalUsd - 0.000001;
    if (chainCensus !== undefined && !singleReviewedRouteNotTightened) {
      // Census-admitted deployments are exact-keyed upper bounds; everything
      // this packet did not measure on the chain stays in one ambiguous
      // residual row. The residual is subtracted from the chain total exactly
      // once, so a measured deployment never absorbs its siblings' supply and
      // an unmeasured sibling is never narrowed to a false zero (R4).
      const chainSupplyShare = supplyUsd / totalUsd;
      let admittedUsd = 0;
      let admittedShare = 0;
      for (const entry of chainCensus) {
        selectedBridgeRoutes.push({
          deploymentRouteKey: entry.routeId,
          supplyUsd: entry.supplyUsd,
          supplyShare: entry.supplyShare,
          reviewState: "selected-reviewed",
          reviewedRouteKind: reviewedSupplyRouteKind(entry.route, profile),
          evidenceKind: "upper-bound",
        });
        admittedUsd += entry.supplyUsd;
        admittedShare += entry.supplyShare;
        for (const key of entry.route.failureDomainKeys?.length ? entry.route.failureDomainKeys : [entry.routeId]) {
          failureDomains.push({ kind: "bridge-route", key });
        }
      }
      const residualUsd = Math.max(0, supplyUsd - admittedUsd);
      const residualShare = Math.max(0, chainSupplyShare - admittedShare);
      if (residualUsd > 0 || residualShare > 0) {
        const deploymentRouteKey = `${V9_AMBIGUOUS_CHAIN_ROUTE_PREFIX}${assetId}:${chain}`;
        unknownUsd += residualUsd;
        selectedBridgeRoutes.push({
          deploymentRouteKey,
          supplyUsd: residualUsd,
          supplyShare: residualShare,
          reviewState: "unmatched",
        });
        failureDomains.push({ kind: "bridge-route", key: deploymentRouteKey });
      }
      continue;
    }
    if (chainRoutes.length !== 1) {
      const chainReview = chainPartitionReviews.find(review => review.chainId === chain);
      const partition = chainReview && meta &&
        (chainCensusBound || chainReview.accounting === "single-counted-deployment") ? deriveReviewedProviderChainPartition({
        review: chainReview, meta: { contracts: meta.contracts, bridgeRouteRisk: profile },
        clockSec: fixedInput.clockSec, supplyUsd,
        observations: (generation?.observationsByAssetId[assetId] ?? []).filter(row => routeChain(row.deploymentKey) === chain),
      }) : null;
      if (partition !== null) {
        for (const row of partition) {
          const route = chainRoutes.find(route => route.id === row.routeId)!;
          const reviewed = route.reviewDisposition === "reviewed" &&
            bridgeRouteObservationState(route, fixedInput.clockSec) !== "future";
          if (!reviewed) unreviewedUsd += row.supplyUsd;
          selectedBridgeRoutes.push(
            reviewed
              ? {
                  deploymentRouteKey: row.routeId, supplyUsd: row.supplyUsd,
                  supplyShare: row.supplyUsd / totalUsd, reviewState: "selected-reviewed",
                  reviewedRouteKind: reviewedSupplyRouteKind(route, profile),
                }
              : {
                  deploymentRouteKey: row.routeId, supplyUsd: row.supplyUsd,
                  supplyShare: row.supplyUsd / totalUsd, reviewState: "selected-unresolved",
                },
          );
          for (const key of route.failureDomainKeys?.length ? route.failureDomainKeys : [route.id]) {
            failureDomains.push({ kind: "bridge-route", key });
          }
        }
        continue;
      }
      const reviewedNativeChain =
        (chainRoutes.length === 0 && chain === nativeProfileChain) ||
        (chainRoutes.length > 1 && chainRoutes.every((route) =>
          route.reviewDisposition === "reviewed" &&
          bridgeRouteObservationState(route, fixedInput.clockSec) !== "future" &&
          route.issuanceModel === "native-issuance" &&
          reviewedSupplyRouteKind(route, profile) === "native"));
      if (reviewedNativeChain) {
        // This is a chain aggregate, not an invented split between contracts.
        // Every candidate must be native and uncontrolled; one bridge or
        // unreviewed candidate keeps the ordinary fail-closed row below.
        selectedBridgeRoutes.push({
          deploymentRouteKey: `${chain}:native-supply:${assetId}`,
          supplyUsd,
          supplyShare: supplyUsd / totalUsd,
          reviewState: "selected-reviewed",
          reviewedRouteKind: "native",
        });
        for (const route of chainRoutes) {
          for (const key of route.failureDomainKeys?.length ? route.failureDomainKeys : [route.id]) {
            failureDomains.push({ kind: "bridge-route", key });
          }
        }
        continue;
      }
      // Preserve each canonical exact deployment instead of collapsing
      // independent chains into one unknown remainder. Ambiguous profile
      // matches retain a separate fail-closed disposition.
      addUnmatched(chain, supplyUsd, chainRoutes.length > 0);
      continue;
    }
    const route = chainRoutes[0]!;
    // R6 boundary (v10.57): supply-partition route reviewState follows per-route
    // reviewDisposition only; whole-profile expiry/retirement is enforced at
    // bridge evaluation and via the additive lapsedBridgeDeploymentCeilings
    // downward ceiling (using the last-reviewed s_native = 1 - s_bridged split
    // only to prevent a score rise on lapse, never as positive quality evidence).
    const reviewed = route.reviewDisposition === "reviewed" &&
      bridgeRouteObservationState(route, fixedInput.clockSec) !== "future";
    if (!reviewed) unreviewedUsd += supplyUsd;
    selectedBridgeRoutes.push(
      reviewed
        ? {
            deploymentRouteKey: route.id,
            supplyUsd,
            supplyShare: supplyUsd / totalUsd,
            reviewState: "selected-reviewed",
            reviewedRouteKind: hasEconomicSupplyPlan
              ? reviewedSupplyRouteKind(route, profile)
              : route.routeClass === "native" || route.issuanceModel === "native-issuance" ? "native" : "controlled",
          }
        : {
            deploymentRouteKey: route.id,
            supplyUsd,
            supplyShare: supplyUsd / totalUsd,
            reviewState: "selected-unresolved",
          },
    );
    for (const key of route.failureDomainKeys?.length ? route.failureDomainKeys : [route.id]) {
      failureDomains.push({ kind: "bridge-route", key });
    }
  }
  if (uncanonicalizedUsd > 0) {
    const deploymentRouteKey = `${V9_UNCANONICALIZED_CHAIN_POOL_ROUTE_PREFIX}${assetId}`;
    selectedBridgeRoutes.push({
      deploymentRouteKey,
      supplyUsd: uncanonicalizedUsd,
      supplyShare: uncanonicalizedUsd / totalUsd,
      reviewState: "unmatched",
    });
    failureDomains.push({ kind: "bridge-route", key: deploymentRouteKey });
  }
  const reviewedSelectedUsd = selectedBridgeRoutes.reduce(
    (sum, route) => sum + (route.reviewState === "selected-reviewed" ? route.supplyUsd : 0),
    0,
  );
  const review = finalizeSupplyReview({
    selectedBridgeRoutes,
    selectedRouteSupplyShare: reviewedSelectedUsd / totalUsd,
    unknownRouteSupplyShare: unknownUsd / totalUsd,
    unreviewedRouteSupplyShare: unreviewedUsd / totalUsd,
    failureDomains,
  });
  const exclusions = admittedProviderRowExclusions(fixedInput, assetId, review, profile, exclusionRegistry);
  return exclusions?.length ? { ...review, providerRowExclusions: exclusions } : review;
}

/**
 * Supply share reconciled to one reviewed route row, for control materiality.
 * A census `upper-bound` row is not a share: it must never become a control's
 * `materialSupplyShare` (PLAN §4.6). The bound reaches the scorer through the
 * reconciled partition (`provenNullShareDeploymentBound`), which keeps the
 * datum null and the documentation classifier's evidence kind honest.
 */
export function safetyScoreV9RouteSupplyShare(review: SupplyReview | null, deploymentRouteKey: string): number | null {
  if (review === null) return null;
  const route = review.selectedBridgeRoutes.find((candidate) => candidate.deploymentRouteKey === deploymentRouteKey);
  if (route === undefined || route.evidenceKind === "upper-bound") return null;
  return route.supplyShare;
}

function buildReviewedEconomicDeploymentSupplyReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>, assetId: string, profile: BridgeRouteRiskProfile | undefined,
): SupplyReview | null {
  const packet = fixedInput.safetyScoreV9SupplyAttributionById?.[assetId];
  if (packet?.model !== "reviewed-economic-deployment-partition-v1" || !profile || !packet.quantitativeCompleteness ||
    packet.aggregate.supplyUsd <= 0 || reviewedEconomicDeploymentAttributionValidationError({
      assetId, attribution: packet, aggregateSupplyUsd: getCirculatingRawOrNull(fixedInput.aggregateCirculatingById[assetId] ?? {}) ?? NaN,
      meta: ACTIVE_META_BY_ID.get(assetId),
      clockSec: fixedInput.clockSec, registryFingerprint: fixedInput.registryFingerprint,
      baseInputGenerationId: fixedInput.baseInputGenerationId, sourceGeneration: fixedInput.sourceGeneration,
      aggregateObservedAtSec: fixedInput.aggregateCirculatingById[assetId]?.observedAtSec ?? null,
      referencePrice: fixedInput.navPriceById?.[assetId] ?? null,
      chainRows: fixedInput.chainCirculatingById[assetId],
    }) !== null) return null;
  const totalUsd = packet.aggregate.supplyUsd;
  const selectedBridgeRoutes: SupplyReview["selectedBridgeRoutes"] = [];
  const failureDomains: SupplyReview["failureDomains"] = [];
  let selectedUsd = 0, unknownUsd = packet.unattributedSupplyUsd, unreviewedUsd = 0;
  for (const row of packet.deployments) {
    const route = row.routeId === null ? undefined : profile.routes?.find(route => route.id === row.routeId);
    const key = route?.id ?? `unmatched-economic:${assetId}:${row.deploymentKey}`;
    if (route?.reviewDisposition === "reviewed" && bridgeRouteObservationState(route, fixedInput.clockSec) !== "future") {
      selectedUsd += row.currentSupplyUsd;
      selectedBridgeRoutes.push({ deploymentRouteKey: key, supplyUsd: row.currentSupplyUsd, supplyShare: row.currentSupplyUsd / totalUsd,
        reviewState: "selected-reviewed", reviewedRouteKind: reviewedSupplyRouteKind(route, profile) });
    } else if (route) {
      unreviewedUsd += row.currentSupplyUsd;
      selectedBridgeRoutes.push({ deploymentRouteKey: key, supplyUsd: row.currentSupplyUsd, supplyShare: row.currentSupplyUsd / totalUsd, reviewState: "selected-unresolved" });
    } else {
      unknownUsd += row.currentSupplyUsd;
      selectedBridgeRoutes.push({ deploymentRouteKey: key, supplyUsd: row.currentSupplyUsd, supplyShare: row.currentSupplyUsd / totalUsd, reviewState: "unmatched" });
    }
    for (const domain of route?.failureDomainKeys?.length ? route.failureDomainKeys : [key]) failureDomains.push({ kind: "bridge-route", key: domain });
  }
  if (packet.unattributedSupplyUsd > 0) {
    const key = `unmatched-economic:${assetId}:in-flight`;
    selectedBridgeRoutes.push({ deploymentRouteKey: key, supplyUsd: packet.unattributedSupplyUsd, supplyShare: packet.unattributedSupplyUsd / totalUsd, reviewState: "unmatched" });
    failureDomains.push({ kind: "bridge-route", key });
  }
  return finalizeSupplyReview({ selectedBridgeRoutes, selectedRouteSupplyShare: selectedUsd / totalUsd,
    unknownRouteSupplyShare: unknownUsd / totalUsd, unreviewedRouteSupplyShare: unreviewedUsd / totalUsd, failureDomains });
}
