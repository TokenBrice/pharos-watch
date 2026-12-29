import { hasUnresolvedFluidSwaps } from "./fluid-swap-status";
import type { FluidSwapStatus } from "../types/fluid-swap-status";
import { EXIT_ROUTE_SCORING_TABLES } from "./exit-route-scoring";
import { buildExitRouteCapacityPoint } from "./exit-route-capacity-point";
import type {
  DexStoredAmmExecutionModel,
} from "../types/dex-execution-legacy";
import type {
  DexExecutionCapabilityGate,
} from "../types/dex-execution";
import type {
  ExitRouteCapacityPoint,
  ExitRouteConfidence,
  ExitRouteEvidenceKind,
  ExitRouteObservation,
  ExitRouteObservationCoverage,
  ExitRouteOutput,
} from "../types/exit-route";
import type {
  LiquidityPoolSourceFamily,
} from "../types/dex-liquidity";
import { MAX_DEX_EXIT_ROUTE_OBSERVATIONS } from "../types/exit-route";
import {
  DEX_EXACT_QUOTE_ADAPTER_IDS,
  DEX_MEASURED_ADAPTER_PROFILE_IDS,
  DEX_MEASURED_FRESHNESS_MAX_SEC,
  getDexMeasuredExecutionFreshnessMaxSec,
  toDexMeasuredExecutionPublicHistory,
  type DexExactQuoteAdapterId,
  type DexMeasuredExecutionObservationHistory,
  type DexMeasuredExecutionPublicProfile,
} from "../types/measured-execution";
import {
  FLUID_DEX_DEPLOYMENT,
  FLUID_DEX_REVIEWED_DEPLOYMENTS,
  UNISWAP_V4_DEPLOYMENT,
  UNISWAP_V4_REVIEWED_DEPLOYMENTS,
} from "./measured-execution-deployment-policies";
import type { ExitExecutionAdmission } from "./safety-score-v9/exit-execution";
import { getCurveCompositePolicy, isCurveCompositeAdapterProfileId } from "./curve-composite-policies";
import { SOLIDLY_V2_DEPLOYMENTS } from "./solidly-v2-deployments";
import { canonicalExitRouteAssetKey, canonicalExitRouteChain } from "../types/exit-route-identity";

export const DEX_ROUTE_CAPABILITY_MATRIX_VERSION = "p4a.10";
export const REFERENCE_NOTIONAL_USD = EXIT_ROUTE_SCORING_TABLES.request.referenceNotionalUsd;
export const CURVE_STABLESWAP_ADAPTER_PROFILE_ID = DEX_MEASURED_ADAPTER_PROFILE_IDS.curveStableSwap;
export const CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID = DEX_MEASURED_ADAPTER_PROFILE_IDS.curveStableSwapNg;
const UNISWAP_V4_ADAPTER_PROFILE_ID = UNISWAP_V4_DEPLOYMENT.adapterProfileId;
export const FLUID_DEX_ADAPTER_PROFILE_ID = FLUID_DEX_DEPLOYMENT.adapterProfileId;
export const CURVE_STABLESWAP_MIN_COMPLETE_CYCLES = 3;
export const CURVE_STABLESWAP_MIN_SUCCESSFUL_OBSERVATIONS = 3;
export const CURVE_STABLESWAP_NG_MIN_COMPLETE_CYCLES = 3;
export const CURVE_STABLESWAP_NG_MIN_SUCCESSFUL_OBSERVATIONS = 3;

export function isMatureFreshCurveHistory(
  history: DexMeasuredExecutionObservationHistory | null | undefined,
  nowSec: number,
  minCompleteCycles: number,
  minSuccessfulObservations: number,
): boolean {
  return (
    history != null &&
    history.completeProducerCycleCount >= minCompleteCycles &&
    history.successfulObservationCount >= minSuccessfulObservations &&
    nowSec - history.observationWindowEndedAt <= DEX_MEASURED_FRESHNESS_MAX_SEC &&
    history.observationWindowEndedAt <= nowSec + 60
  );
}

export type DexExecutionCapabilityLifecycle = "shadow" | "active" | "disabled";
export type DexExecutionProofKind =
  | "evm-call-proof"
  | "evm-state-and-call-proof"
  | "evm-reserve-proof"
  | "solana-account-proof"
  | "sui-checkpoint-object-proof";

export interface DexExecutionCapabilityRegistration {
  profileId: string;
  capabilityId: string;
  adapterId: DexExactQuoteAdapterId;
  platform: "evm" | "solana" | "sui";
  lifecycle: DexExecutionCapabilityLifecycle;
  eligibleChains: readonly string[];
  /** Collection-only cohorts; never contributes to the scoring denominator. */
  shadowChains?: readonly string[];
  eligibleDeploymentKeys?: readonly string[];
  freshnessMaxSec: number;
  proofKind: DexExecutionProofKind;
  failureDomainVersion: string;
  routeSemanticsVersion: string;
}

/**
 * Owner-ratified score cohort. The fork-equivalence, cross-check, drift, and
 * shadow packet recorded 120/120 exact provider reproductions. Base
 * Slipstream was admitted after full target rotation and replay; Celo after
 * the Graph + QuoterV2 lane review. The retired Optimism lane remains absent.
 * Reviewed deployments not listed here stay shadow-only fail-closed.
 */
const ACTIVE_QUOTER_V2_DEPLOYMENT_KEYS = [
  "aerodrome-slipstream-quoter-v2:base",
  "uniswap-v3-quoter-v2:ethereum",
  "uniswap-v3-quoter-v2:polygon",
  "uniswap-v3-quoter-v2:arbitrum",
  "uniswap-v3-quoter-v2:celo",
  "pancakeswap-v3-quoter-v2:base",
  "pancakeswap-v3-quoter-v2:bsc",
  "pancakeswap-v3-quoter-v2:ethereum",
] as const;

const capabilityRegistration = (
  registration: Omit<DexExecutionCapabilityRegistration, "freshnessMaxSec" | "failureDomainVersion" | "routeSemanticsVersion">,
): DexExecutionCapabilityRegistration => ({
  ...registration,
  freshnessMaxSec: getDexMeasuredExecutionFreshnessMaxSec(),
  failureDomainVersion: "dex-failure-domains-v1",
  routeSemanticsVersion: "v9-exit-route-semantics-v1",
});

/**
 * Runtime-neutral producer/capability registry. Future implementation units
 * fill leaf adapters and target factories; they do not add central profile or
 * eligibility switches.
 */
export const DEX_EXECUTION_CAPABILITY_REGISTRY: readonly DexExecutionCapabilityRegistration[] = [
  capabilityRegistration({
    profileId: "uniswap-v3-quoter-v2",
    capabilityId: "quoter-v2-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.quoterV2,
    platform: "evm",
    lifecycle: "active",
    eligibleChains: ["ethereum", "polygon", "arbitrum", "celo"],
    shadowChains: ["base", "bsc", "xlayer", "monad"],
    eligibleDeploymentKeys: ACTIVE_QUOTER_V2_DEPLOYMENT_KEYS,
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: "pancakeswap-v3-quoter-v2",
    capabilityId: "quoter-v2-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.quoterV2,
    platform: "evm",
    lifecycle: "active",
    eligibleChains: ["ethereum", "base", "bsc"],
    shadowChains: ["monad"],
    eligibleDeploymentKeys: ACTIVE_QUOTER_V2_DEPLOYMENT_KEYS,
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: "aerodrome-slipstream-quoter-v2",
    capabilityId: "quoter-v2-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.quoterV2,
    platform: "evm",
    lifecycle: "active",
    eligibleChains: ["base"],
    eligibleDeploymentKeys: ACTIVE_QUOTER_V2_DEPLOYMENT_KEYS,
    proofKind: "evm-state-and-call-proof",
  }),
  ...[
    { profileId: "hyperswap-v3-quoter-v2", chain: "hyperevm" },
    { profileId: "kodiak-v3-quoter-v2", chain: "berachain" },
  ].map(({ profileId, chain }) => capabilityRegistration({
    profileId,
    capabilityId: "measured-adapter-shadow",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.quoterV2,
    platform: "evm",
    lifecycle: "shadow",
    eligibleChains: [chain],
    proofKind: "evm-state-and-call-proof",
  })),
  // Aero Slipstream V3 via the pool-addressed Metaquoter: collection only.
  capabilityRegistration({
    profileId: "aero-slipstream-metaquoter",
    capabilityId: "measured-adapter-shadow",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.quoterV2,
    platform: "evm",
    lifecycle: "shadow",
    eligibleChains: ["base", "ethereum", "optimism", "arbitrum", "robinhood", "arc"],
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
    capabilityId: "uniswap-v4-hook-free-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.uniswapV4,
    platform: "evm",
    lifecycle: "active",
    eligibleChains: UNISWAP_V4_REVIEWED_DEPLOYMENTS.filter((deployment) => deployment.mode === "active" && deployment.scoreEligible).map((deployment) => deployment.chain),
    shadowChains: UNISWAP_V4_REVIEWED_DEPLOYMENTS.filter((deployment) => deployment.mode === "shadow").map((deployment) => deployment.chain),
    proofKind: "evm-state-and-call-proof",
  }),
  // Fluid DEX exact resolver quoting (`FluidDexResolver.estimateSwapIn`).
  // Collection remains shadow-only in PR #1; Draft PR #2 activates scoring via
  // a 1-line lifecycle flip (`"shadow"` -> `"active"`).
  capabilityRegistration({
    profileId: FLUID_DEX_ADAPTER_PROFILE_ID,
    capabilityId: "fluid-dex-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.fluidDex,
    platform: "evm",
    lifecycle: "shadow",
    eligibleChains: FLUID_DEX_REVIEWED_DEPLOYMENTS.map((deployment) => deployment.chain),
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: "curve-cryptoswap-get-dy-v1",
    capabilityId: "curve-cryptoswap-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.curveCryptoSwap,
    platform: "evm",
    lifecycle: "active",
    eligibleChains: ["ethereum"],
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
    capabilityId: "curve-stableswap-main-registry-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.curveStableSwap,
    platform: "evm",
    lifecycle: "active",
    eligibleChains: ["ethereum"],
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
    capabilityId: "curve-stableswap-ng-factory-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.curveStableSwapNg,
    platform: "evm",
    lifecycle: "active",
    eligibleChains: ["ethereum"],
    shadowChains: ["etherlink"],
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: DEX_MEASURED_ADAPTER_PROFILE_IDS.curveRateBearing,
    capabilityId: "curve-rate-bearing-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.curveComposite,
    platform: "evm",
    lifecycle: "shadow",
    eligibleChains: ["ethereum"],
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: DEX_MEASURED_ADAPTER_PROFILE_IDS.curveMetapool,
    capabilityId: "curve-metapool-underlying-measured-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.curveComposite,
    platform: "evm",
    lifecycle: "shadow",
    eligibleChains: ["ethereum"],
    proofKind: "evm-state-and-call-proof",
  }),
  capabilityRegistration({
    profileId: "evm-v2-constant-product-v1",
    capabilityId: "evm-v2-constant-product-exact",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.evmV2,
    platform: "evm",
    lifecycle: "active",
    eligibleChains: ["ethereum", "bsc"],
    proofKind: "evm-reserve-proof",
  }),
  capabilityRegistration({
    profileId: "orca-whirlpool-exact-v1",
    capabilityId: "measured-adapter-shadow",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.solanaClmm,
    platform: "solana",
    lifecycle: "shadow",
    eligibleChains: ["solana"],
    proofKind: "solana-account-proof",
  }),
  capabilityRegistration({
    profileId: "raydium-clmm-exact-v1",
    capabilityId: "measured-adapter-shadow",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.solanaClmm,
    platform: "solana",
    lifecycle: "shadow",
    eligibleChains: ["solana"],
    proofKind: "solana-account-proof",
  }),
  capabilityRegistration({
    profileId: "cetus-clmm-exact-v1",
    capabilityId: "measured-adapter-shadow",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.suiClmm,
    platform: "sui",
    lifecycle: "shadow",
    eligibleChains: ["sui"],
    proofKind: "sui-checkpoint-object-proof",
  }),
  capabilityRegistration({
    profileId: "bluefin-spot-clmm-exact-v1",
    capabilityId: "measured-adapter-shadow",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.suiClmm,
    platform: "sui",
    lifecycle: "shadow",
    eligibleChains: ["sui"],
    proofKind: "sui-checkpoint-object-proof",
  }),
  capabilityRegistration({
    profileId: "meteora-dlmm-exact-v1",
    capabilityId: "measured-adapter-shadow",
    adapterId: DEX_EXACT_QUOTE_ADAPTER_IDS.solanaDlmm,
    platform: "solana",
    lifecycle: "shadow",
    eligibleChains: ["solana"],
    proofKind: "solana-account-proof",
  }),
] as const;

export function getDexExecutionCapabilityRegistration(
  profileId: string,
): DexExecutionCapabilityRegistration | null {
  return DEX_EXECUTION_CAPABILITY_REGISTRY.find((entry) => entry.profileId === profileId) ?? null;
}

type DexExecutionProfileAdmissionInput = Pick<DexMeasuredExecutionPublicProfile, "adapterProfileId" | "chain"> &
  Partial<Pick<DexMeasuredExecutionPublicProfile, "poolId" | "tokenIn" | "tokenOut">>;

export function isDexExecutionProfileAdmittedForScoring(
  profile: DexExecutionProfileAdmissionInput,
  registration: DexExecutionCapabilityRegistration,
): boolean {
  const profileId = profile.adapterProfileId;
  const chain = profile.chain.trim().toLowerCase();
  if (profileId !== registration.profileId || registration.lifecycle !== "active") return false;
  if (!registration.eligibleChains.includes(chain)) return false;
  if (isCurveCompositeAdapterProfileId(profileId)) {
    const prefix = `${chain}:`;
    if (chain !== "ethereum" || !profile.poolId?.startsWith(prefix)) return false;
    const policy = getCurveCompositePolicy(chain, profile.poolId.slice(prefix.length));
    if (!policy || policy.adapterProfileId !== profileId || policy.mode !== "active" || !policy.scoreEligible) return false;
    const input = policy.executionTokens[policy.inputIndex]!;
    const output = policy.executionTokens[policy.outputIndex]!;
    if (profile.tokenIn?.address !== input.address || profile.tokenOut?.address !== output.address ||
      profile.tokenIn.trackedAssetId !== policy.stablecoinId) return false;
  }
  if (!registration.eligibleDeploymentKeys) return true;
  return registration.eligibleDeploymentKeys.includes(`${profileId}:${chain}`);
}

export interface DexExitRouteScoreEligibilityInput {
  producerScoreEligible: boolean;
  routeState: "known" | "stale" | "missing" | "bounded-unknown" | "unsupported" | "not-applicable";
  outputState: "known" | "stale" | "missing" | "bounded-unknown" | "unsupported" | "not-applicable";
  coverageClass: string;
  holderAccess: string;
  executionModel: string;
  executionCertainty: string;
  observationConfidence: string;
  settlementModel: string;
  settlementSlaSec: number | null;
  physicalResourceKeys: readonly string[];
  executionModelId?: string;
  executionAdmission?: ExitExecutionAdmission | null;
}

/** Final V9 route-semantics gate; producer admission alone is insufficient. */
export function isDexExitRouteScoreEligible(route: DexExitRouteScoreEligibilityInput): boolean {
  if (route.executionModelId && (!route.executionAdmission || route.executionAdmission.state === "unavailable")) return false;
  const reviewedSemanticsAreScoreable =
    route.holderAccess !== "unknown" &&
    route.executionModel !== "unknown" &&
    route.executionCertainty !== "unknown" &&
    route.observationConfidence !== "unknown" &&
    route.settlementModel !== "unknown" &&
    route.physicalResourceKeys.length > 0 &&
    (route.settlementModel === "atomic" || route.settlementSlaSec !== null);
  return (
    route.producerScoreEligible &&
    route.routeState === "known" &&
    route.outputState === "known" &&
    route.coverageClass !== "diagnostic" &&
    reviewedSemanticsAreScoreable
  );
}

type CapabilityLevel = "exact" | "partial" | "symbol-only" | "aggregate-only" | "absent";
export type P4MeasuredExecutionPublicProfile = DexMeasuredExecutionPublicProfile;
type DexRouteEvidenceKind = Extract<
  ExitRouteEvidenceKind,
  | "measured-executable-depth"
  | "reserve-based-amm-simulation"
  | "direct-orderbook-depth"
  | "generic-tvl-proxy"
  | "synthetic-or-fallback"
  | "unobserved"
>;

export interface DexRouteSourceCapability {
  id: string;
  sourceFamilies: readonly LiquidityPoolSourceFamily[];
  model:
    | "direct-orderbook"
    | "constant-product"
    | "weighted-constant-mean"
    | "stableswap"
    | "solidly-v2"
    | "measured-quote"
    | "curve-stableswap-retained"
    | "amm-tvl-proxy"
    | "synthetic-fallback";
  tokenIdentity: CapabilityLevel;
  exactBalancesOrReserves: CapabilityLevel;
  poolInvariantParameters: CapabilityLevel;
  outputIdentity: CapabilityLevel;
  fees: CapabilityLevel;
  observationTime: "producer-run" | "source-observed" | "absent";
  outputEvidenceKind: DexRouteEvidenceKind;
  confidence: ExitRouteConfidence;
  outputKinds: readonly ExitRouteOutput["kind"][];
  commonModeKeyKinds: readonly string[];
  scoreEligible: boolean;
  limitations: readonly string[];
}

/**
 * Audited capabilities of the pool fields that survive dedupe and shaping.
 * This intentionally describes retained evidence, not upstream capabilities.
 */
export const DEX_ROUTE_SOURCE_CAPABILITIES: readonly DexRouteSourceCapability[] = [
  {
    id: "quoter-v2-measured-exact",
    sourceFamilies: ["dl", "direct_api"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: [
      "Activated only for consumer-validated Uniswap V3, PancakeSwap V3, and Aerodrome Slipstream QuoterV2 profiles.",
    ],
  },
  {
    id: "uniswap-v4-hook-free-measured-exact",
    sourceFamilies: ["dl", "cg_onchain", "gecko_terminal", "dexscreener", "direct_api"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: [
      "Activated only for exact hook-free Ethereum PoolKeys verified against the pinned PoolManager, StateView, and Quoter deployment.",
    ],
  },
  {
    id: "fluid-dex-measured-exact",
    sourceFamilies: ["direct_api", "dl"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token", "fluid-liquidity-layer"],
    scoreEligible: true,
    limitations: [
      "Collection is shadow-only while lifecycle remains `shadow`; scoring activation requires a reviewed lifecycle flip.",
      "Requires exact Fluid DEX pool verification against the pinned FluidDexResolver, DexReservesResolver, DexFactory, and Liquidity Layer, bounded by same-block Liquidity Layer withdrawable + borrowable output limits.",
      "Co-located Fluid pools on one chain share one Liquidity Layer physical resource key so capacity and diversification never double-sum.",
    ],
  },
  {
    id: "curve-cryptoswap-measured-exact",
    sourceFamilies: ["dl"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: [
      "Activated only for consumer-validated Curve CryptoSwap get_dy profiles from the pinned active pool registry.",
    ],
  },
  {
    id: "curve-stableswap-main-registry-measured-exact",
    sourceFamilies: ["dl"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: [
      "Activated only for the reviewed Ethereum Curve 3pool after pool and main-registry provenance validation.",
      "High confidence requires three complete producer cycles and three successful observations.",
    ],
  },
  {
    id: "curve-stableswap-ng-factory-measured-exact",
    sourceFamilies: ["dl"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: [
      "Activated only for reviewed Ethereum Curve StableSwap-NG factory get_dy pools.",
      "High confidence requires three complete producer cycles and three successful observations.",
    ],
  },
  {
    id: "curve-rate-bearing-measured-exact",
    sourceFamilies: ["dl"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: ["Exact current policy, ERC-4626 provider and implementation proof required; profile lifecycle remains shadow until reviewed activation."],
  },
  {
    id: "curve-metapool-underlying-measured-exact",
    sourceFamilies: ["dl"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: ["Exact current Ethereum policy, ordered underlying tokens and base redemption proof required; profile lifecycle remains shadow until reviewed activation."],
  },
  {
    id: "measured-adapter-shadow",
    sourceFamilies: ["direct_api", "dl"],
    model: "measured-quote",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "partial",
    observationTime: "source-observed",
    outputEvidenceKind: "measured-executable-depth",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: false,
    limitations: ["Shadow-only measured adapters require an activation-pending gate and cannot satisfy completeness."],
  },
  {
    id: "raydium-constant-product-diagnostic",
    sourceFamilies: ["direct_api"],
    model: "constant-product",
    tokenIdentity: "partial",
    exactBalancesOrReserves: "partial",
    poolInvariantParameters: "partial",
    outputIdentity: "partial",
    fees: "partial",
    observationTime: "producer-run",
    outputEvidenceKind: "reserve-based-amm-simulation",
    confidence: "low",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: false,
    limitations: [
      "Provider-reported Raydium inputs are diagnostic only until pool, mint, reserve and fee state is independently verified on chain.",
      "Untracked counter-asset reference prices may be pool-implied: derived from the same response's spot price and the other token's direct reference.",
    ],
  },
  {
    id: "evm-v2-constant-product-exact",
    sourceFamilies: ["dl", "cg_onchain", "gecko_terminal", "dexscreener", "direct_api"],
    model: "constant-product",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "exact",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "producer-run",
    outputEvidenceKind: "reserve-based-amm-simulation",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: [
      "Supports factory-verified Uniswap V2 pools on Ethereum and its byte-identical BSC factory, and PancakeSwap V2 pools on BSC.",
      "Untracked counter-asset reference prices are pool-implied from same-block reserves and the tracked input's market price.",
    ],
  },
  ...SOLIDLY_V2_DEPLOYMENTS.map((deployment): DexRouteSourceCapability => ({
    id: deployment.capabilityId,
    sourceFamilies: ["dl", "cg_onchain", "gecko_terminal", "dexscreener", "direct_api"],
    model: "solidly-v2",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "exact",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "source-observed",
    outputEvidenceKind: "reserve-based-amm-simulation",
    confidence: "high",
    outputKinds: ["tracked-stablecoin"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: false,
    limitations: [
      `Collection-only ${deployment.protocol} ${deployment.chain} stable invariant; no volatile, Sonic or Slipstream inheritance.`,
      "Requires pinned state, original reference clocks and independently verified request/refined endpoints.",
      "Deployment-specific value, drift, resource, replay and accepted-publication review remains required before scoring.",
    ],
  })),
  {
    id: "balancer-weighted-constant-mean-exact",
    sourceFamilies: ["direct_api"],
    model: "weighted-constant-mean",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "exact",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "producer-run",
    outputEvidenceKind: "reserve-based-amm-simulation",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: ["Requires complete positive normalized weights and supports direct token-to-token swaps only."],
  },
  {
    id: "curve-stableswap-exact",
    sourceFamilies: ["dl"],
    model: "stableswap",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "exact",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "partial",
    observationTime: "producer-run",
    outputEvidenceKind: "reserve-based-amm-simulation",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: [
      "Requires exact per-token balances, decimals, addresses, and the pool amplification coefficient.",
      "The source does not publish per-pool fees; the model carries a documented conservative fee bound, so capacity is an exact lower bound.",
      "Plain StableSwap pools only; metapools are excluded at capture.",
    ],
  },
  {
    id: "balancer-stableswap-exact",
    sourceFamilies: ["direct_api"],
    model: "stableswap",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "exact",
    poolInvariantParameters: "exact",
    outputIdentity: "exact",
    fees: "exact",
    observationTime: "producer-run",
    outputEvidenceKind: "reserve-based-amm-simulation",
    confidence: "high",
    outputKinds: ["tracked-stablecoin", "collateral"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "token"],
    scoreEligible: true,
    limitations: [
      "Requires exact per-token balances, decimals, addresses, rate-provider price rates, and the pool amplification.",
      "Hook-free stable-math pools with reviewed rate providers only; the phantom BPT of composable pools is excluded from the model.",
      "Balances are rate-scaled and the amplification is converted to the plain paper convention before simulation.",
      "Amp ramps and rate-cache refresh between producer runs bound residual error: ramps are protocol-capped at 2x/day and measured expired-cache drift was +0.09%.",
    ],
  },
  {
    id: "cg-tickers-orderbook-depth-2pct",
    sourceFamilies: ["cg_tickers"],
    model: "direct-orderbook",
    tokenIdentity: "exact",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "absent",
    outputIdentity: "exact",
    fees: "absent",
    observationTime: "producer-run",
    outputEvidenceKind: "direct-orderbook-depth",
    confidence: "medium",
    outputKinds: ["fiat"],
    commonModeKeyKinds: ["venue", "protocol", "pool", "fiat"],
    scoreEligible: false,
    limitations: [
      "Retained depth supports only the source's 2% cost bound.",
      "This narrow CEX diagnostic is not eligible for Safety Score consumption.",
    ],
  },
  {
    id: "curve-stableswap-shaped",
    sourceFamilies: ["dl"],
    model: "curve-stableswap-retained",
    tokenIdentity: "symbol-only",
    exactBalancesOrReserves: "partial",
    poolInvariantParameters: "partial",
    outputIdentity: "symbol-only",
    fees: "absent",
    observationTime: "producer-run",
    outputEvidenceKind: "generic-tvl-proxy",
    confidence: "low",
    outputKinds: ["tracked-stablecoin", "collateral", "unresolved-asset", "unresolved-basket", "unknown"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "asset-symbol"],
    scoreEligible: false,
    limitations: [
      "Shaping retains balance percentages and amplification, but not exact balances, decimals, fees, or canonical output IDs.",
      "Reserve-based execution simulation is therefore unsupported after shaping.",
    ],
  },
  {
    id: "direct-api-amm-shaped",
    sourceFamilies: ["direct_api"],
    model: "amm-tvl-proxy",
    tokenIdentity: "symbol-only",
    exactBalancesOrReserves: "partial",
    poolInvariantParameters: "absent",
    outputIdentity: "symbol-only",
    fees: "partial",
    observationTime: "producer-run",
    outputEvidenceKind: "generic-tvl-proxy",
    confidence: "low",
    outputKinds: ["tracked-stablecoin", "collateral", "unresolved-asset", "unresolved-basket", "unknown"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset", "asset-symbol"],
    scoreEligible: false,
    limitations: ["Concentrated ranges, invariant parameters, and canonical output IDs are not retained."],
  },
  {
    id: "defillama-pool-shaped",
    sourceFamilies: ["dl"],
    model: "amm-tvl-proxy",
    tokenIdentity: "symbol-only",
    exactBalancesOrReserves: "aggregate-only",
    poolInvariantParameters: "absent",
    outputIdentity: "symbol-only",
    fees: "partial",
    observationTime: "producer-run",
    outputEvidenceKind: "generic-tvl-proxy",
    confidence: "low",
    outputKinds: ["unresolved-asset", "unresolved-basket", "unknown"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset-symbol"],
    scoreEligible: false,
    limitations: ["Aggregate TVL cannot prove executable depth."],
  },
  {
    id: "discovery-pool-shaped",
    sourceFamilies: ["cg_onchain", "gecko_terminal", "dexscreener"],
    model: "amm-tvl-proxy",
    tokenIdentity: "symbol-only",
    exactBalancesOrReserves: "aggregate-only",
    poolInvariantParameters: "absent",
    outputIdentity: "symbol-only",
    fees: "partial",
    observationTime: "producer-run",
    outputEvidenceKind: "generic-tvl-proxy",
    confidence: "low",
    outputKinds: ["unresolved-asset", "unresolved-basket", "unknown"],
    commonModeKeyKinds: ["chain", "protocol", "pool", "asset-symbol"],
    scoreEligible: false,
    limitations: ["Aggregate reserve or TVL rows do not retain an executable pool model."],
  },
  {
    id: "synthetic-or-fallback-shaped",
    sourceFamilies: ["cg_onchain", "gecko_terminal", "dexscreener", "cg_tickers", "direct_api", "dl"],
    model: "synthetic-fallback",
    tokenIdentity: "symbol-only",
    exactBalancesOrReserves: "absent",
    poolInvariantParameters: "absent",
    outputIdentity: "symbol-only",
    fees: "absent",
    observationTime: "producer-run",
    outputEvidenceKind: "synthetic-or-fallback",
    confidence: "low",
    outputKinds: ["fiat", "unresolved-asset", "unresolved-basket", "unknown"],
    commonModeKeyKinds: ["chain", "venue", "protocol", "pool", "fiat", "asset-symbol"],
    scoreEligible: false,
    limitations: ["Synthetic or fallback TVL is not measured executable depth."],
  },
];

export interface P4DexRoutePoolInput {
  poolId: string;
  project: string;
  chain: string;
  tvlUsd: number;
  symbol: string;
  poolType: string;
  source: LiquidityPoolSourceFamily;
  extra?: {
    fluidSwapStatus?: FluidSwapStatus;
    amplificationCoefficient?: number;
    balanceDetails?: Array<{
      symbol: string;
      balancePct: number;
      isTracked: boolean;
    }>;
    orderbookDepthUsd?: number;
    measurement?: {
      synthetic?: boolean;
      decayed?: boolean;
    };
    executionCapabilityGate?: DexExecutionCapabilityGate;
    ammExecutionModel?: DexStoredAmmExecutionModel;
    measuredExecution?: DexMeasuredExecutionPublicProfile;
    measuredExecutions?: DexMeasuredExecutionPublicProfile[];
    measuredExecutionPhysicalPoolId?: string;
  };
}

export interface P4DexRouteObservationResult {
  observations: ExitRouteObservation[];
  coverage: ExitRouteObservationCoverage;
}

/**
 * Exact-route scoring may replace the aggregate DEX path only when every
 * retained pool with a reviewed score-eligible capability produced an
 * observation. Shaped evidence that can never be executable remains visible
 * in diagnostics but is not part of an impossible completeness denominator.
 * Malformed or gated exact-capability pools stay in the denominator and fail
 * it closed.
 */
export function isDexExitRouteCoverageComplete(coverage: ExitRouteObservationCoverage | null | undefined): boolean {
  if (
    coverage?.status !== "populated" ||
    hasUnresolvedFluidSwaps(coverage.unsupportedReasons) ||
    coverage.capabilityMatrixVersion !== DEX_ROUTE_CAPABILITY_MATRIX_VERSION ||
    coverage.scoreEligiblePoolCount == null ||
    coverage.scoreEligibleCapabilityPoolCount == null
  )
    return false;

  return (
    coverage.scoreEligibleCapabilityPoolCount > 0 &&
    coverage.scoreEligibleCapabilityPoolCount <= coverage.retainedPoolCount &&
    coverage.scoreEligiblePoolCount === coverage.scoreEligibleCapabilityPoolCount
  );
}

const MEASURED_QUOTE_FAILED_REASON = "executionCapabilityGate:measured-execution:quote-failed";

/**
 * Capability-pool counts that do not belong in the gap-accounting denominator
 * after the 2026-08-13 budget ruling: payload-budget omissions plus every
 * execution-capability gate except a measured `quote-failed`. Construction
 * failures (`target-unresolved`, `quote-missing`, incomplete exact captures),
 * quote-budget deferrals, shadow `activation-pending` rows, and reviewed
 * model limits (rate-bearing, unsupported invariant, metapool, paused) are
 * not missing budgeted observations. `quote-failed` stays in the denominator
 * unless the public observation bound is already saturated below.
 */
function carvedRouteBudgetCapabilityCount(coverage: ExitRouteObservationCoverage): number {
  const overflow = coverage.unsupportedReasons["routeObservationPayloadOverflow"] ?? 0;
  let gated = 0;
  for (const [reason, count] of Object.entries(coverage.unsupportedReasons)) {
    if (!reason.startsWith("executionCapabilityGate:")) continue;
    if (reason === MEASURED_QUOTE_FAILED_REASON) continue;
    gated += count;
  }
  return overflow + gated;
}

/**
 * Completeness for GAP ACCOUNTING only (owner rulings 2026-07-27 and
 * 2026-08-13): capability pools omitted solely by the bounded route-selection
 * budget are excluded from the completeness denominator — a surface whose
 * every budget-admitted capability pool carries a score-eligible observation
 * is fully covered by design, and the overflow count remains visible as
 * diagnostics in `unsupportedReasons.routeObservationPayloadOverflow` — the
 * key the sync-dex-liquidity payload-budget trim actually emits. Exact-route
 * SCORING eligibility keeps the strict predicate above: route-budget
 * completeness must never widen which portfolios may replace the aggregate
 * DEX path.
 *
 * Construction failures and reviewed model limits are carved on the same
 * ground as `budget-deferred`: they never entered the admitted observation
 * set. A surface that already published `MAX_DEX_EXIT_ROUTE_OBSERVATIONS`
 * score-eligible routes with leftover overflow is complete even when a few
 * non-admitted `quote-failed` attempts remain; `quote-failed` still fails
 * closed when the public bound is not full.
 */
export function isDexExitRouteCoverageWithinRouteBudget(
  coverage: ExitRouteObservationCoverage | null | undefined,
): boolean {
  if (
    coverage?.status !== "populated" ||
    hasUnresolvedFluidSwaps(coverage.unsupportedReasons) ||
    coverage.capabilityMatrixVersion !== DEX_ROUTE_CAPABILITY_MATRIX_VERSION ||
    coverage.scoreEligiblePoolCount == null ||
    coverage.scoreEligibleCapabilityPoolCount == null
  )
    return false;

  const selectionOverflowCount = coverage.unsupportedReasons["routeObservationPayloadOverflow"] ?? 0;
  const budgetCapabilityPoolCount =
    coverage.scoreEligibleCapabilityPoolCount - carvedRouteBudgetCapabilityCount(coverage);
  if (
    coverage.scoreEligiblePoolCount <= 0 ||
    budgetCapabilityPoolCount <= 0 ||
    budgetCapabilityPoolCount > coverage.retainedPoolCount
  ) {
    return false;
  }
  if (coverage.scoreEligiblePoolCount === budgetCapabilityPoolCount) return true;
  return (
    coverage.scoreEligiblePoolCount >= MAX_DEX_EXIT_ROUTE_OBSERVATIONS &&
    selectionOverflowCount > 0 &&
    coverage.scoreEligiblePoolCount <= budgetCapabilityPoolCount
  );
}

export function normalizedKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function outputFromPool(pool: P4DexRoutePoolInput): ExitRouteOutput {
  if (pool.poolType === "orderbook") {
    return { kind: "fiat", currency: "USD" };
  }
  return { kind: "unknown" };
}

function capabilityById(id: string): DexRouteSourceCapability {
  const capability = DEX_ROUTE_SOURCE_CAPABILITIES.find((entry) => entry.id === id);
  if (!capability) throw new Error(`Missing DEX route capability: ${id}`);
  return capability;
}

export function measuredExecutionProfilesForPool(
  pool: P4DexRoutePoolInput,
): P4MeasuredExecutionPublicProfile[] {
  const profiles: P4MeasuredExecutionPublicProfile[] = [
    ...(pool.extra?.measuredExecutions ?? []),
    ...(pool.extra?.measuredExecution ? [pool.extra.measuredExecution] : []),
  ];
  return profiles;
}

export function observationHistoryForProfile(
  profile: P4MeasuredExecutionPublicProfile,
): DexMeasuredExecutionObservationHistory | undefined {
  const history: DexMeasuredExecutionObservationHistory | undefined = profile.observationHistory;
  // Staged pool packets can predate the producer's public projection.
  return history && "valuationObservations" in history ? toDexMeasuredExecutionPublicHistory(history) : history;
}

export function isQuoterV2MeasuredExecutionAdapter(adapterProfileId: string): boolean {
  return getDexExecutionCapabilityRegistration(adapterProfileId)?.adapterId ===
    DEX_EXACT_QUOTE_ADAPTER_IDS.quoterV2;
}

export function isUniswapV4MeasuredExecutionAdapter(adapterProfileId: string): boolean {
  return getDexExecutionCapabilityRegistration(adapterProfileId)?.adapterId ===
    DEX_EXACT_QUOTE_ADAPTER_IDS.uniswapV4;
}

export function isFluidDexMeasuredExecutionAdapter(adapterProfileId: string): boolean {
  return getDexExecutionCapabilityRegistration(adapterProfileId)?.adapterId ===
    DEX_EXACT_QUOTE_ADAPTER_IDS.fluidDex;
}

export function capabilityForPool(
  pool: P4DexRoutePoolInput,
  options: { ignoreMeasured?: boolean } = {},
): DexRouteSourceCapability {
  const measuredProfile = options.ignoreMeasured
    ? undefined
    : measuredExecutionProfilesForPool(pool)[0];
  if (measuredProfile) {
    const registration = getDexExecutionCapabilityRegistration(measuredProfile.adapterProfileId);
    return capabilityById(
      registration && isDexExecutionProfileAdmittedForScoring(measuredProfile, registration)
        ? registration.capabilityId
        : "measured-adapter-shadow",
    );
  }
  if (
    pool.poolType === "orderbook" &&
    pool.source === "cg_tickers" &&
    pool.extra?.orderbookDepthUsd != null &&
    pool.extra.orderbookDepthUsd > 0
  ) {
    return capabilityById("cg-tickers-orderbook-depth-2pct");
  }
  if (pool.extra?.ammExecutionModel?.source === "retired-solidly-v2") {
    return capabilityById("discovery-pool-shaped");
  }
  if (pool.extra?.ammExecutionModel?.source === "solidly-v2") {
    const state = pool.extra.ammExecutionModel.solidlyState;
    const deployment = SOLIDLY_V2_DEPLOYMENTS.find((row) =>
      row.chain === canonicalExitRouteChain(pool.chain) && row.variant === state?.variant &&
      [row.protocol, `${row.protocol}-${row.chain}`, `${row.protocol}-v2`].includes(normalizedKey(pool.project)) &&
      state?.stable === true && state.factoryAddress.toLowerCase() === row.factoryAddress &&
      canonicalExitRouteAssetKey(pool.chain, state.poolAddress) === pool.poolId.toLowerCase() &&
      !/(v3|v4|concentrated|clmm|cg-cl-|slipstream)/i.test(pool.poolType));
    return capabilityById(deployment?.capabilityId ?? "discovery-pool-shaped");
  }
  if (pool.extra?.ammExecutionModel?.invariant === "constant-product") {
    return capabilityById(
      pool.extra.ammExecutionModel.source === "raydium"
        ? "raydium-constant-product-diagnostic"
        : "evm-v2-constant-product-exact",
    );
  }
  if (pool.extra?.ammExecutionModel?.invariant === "weighted-constant-mean") {
    return capabilityById("balancer-weighted-constant-mean-exact");
  }
  if (pool.extra?.ammExecutionModel?.invariant === "stableswap") {
    return capabilityById(
      pool.extra.ammExecutionModel.source === "balancer" ? "balancer-stableswap-exact" : "curve-stableswap-exact",
    );
  }
  if (pool.extra?.measurement?.synthetic === true) {
    return capabilityById("synthetic-or-fallback-shaped");
  }
  // A remembered row (decayed staged backfill) is inventory evidence, not an observation of
  // DL/direct shape, so it must not inherit the primary-lane capability (plan D15: aged pools
  // never add route evidence).
  if (pool.extra?.measurement?.decayed === true) {
    return capabilityById("discovery-pool-shaped");
  }
  if (
    pool.source === "dl" &&
    pool.poolType === "curve-stableswap" &&
    pool.extra?.amplificationCoefficient != null &&
    (pool.extra.balanceDetails?.length ?? 0) > 1
  ) {
    return capabilityById("curve-stableswap-shaped");
  }
  if (pool.source === "direct_api") return capabilityById("direct-api-amm-shaped");
  if (pool.source === "dl") return capabilityById("defillama-pool-shaped");
  return capabilityById("discovery-pool-shaped");
}

export function requiresP4DexScoreEligibleCapabilityCoverage(pool: P4DexRoutePoolInput): boolean {
  if (!Number.isFinite(pool.tvlUsd) || pool.tvlUsd <= 0 || !pool.poolId || !pool.project || !pool.chain) return true;
  if (pool.extra?.executionCapabilityGate != null) return true;
  const capability = capabilityForPool(pool);
  if (capability.scoreEligible) return true;
  return (
    measuredExecutionProfilesForPool(pool).length > 0
  ) && pool.extra?.ammExecutionModel == null;
}

export function buildCapacityPoint(
  requestedNotionalUsd: number,
  maxCostBps: number,
  capacityUsd: number,
): ExitRouteCapacityPoint {
  return buildExitRouteCapacityPoint(
    { requestedNotionalUsd, maxCostBps, capacityUsd },
    { clampNegativeCapacity: true, usdDecimals: 2, ratioDecimals: 6 },
  );
}

export function buildCapacityCurve(
  pool: P4DexRoutePoolInput,
  capability: DexRouteSourceCapability,
): ExitRouteCapacityPoint[] | null {
  if (capability.model === "direct-orderbook") {
    const capacityUsd = pool.extra?.orderbookDepthUsd ?? 0;
    return EXIT_ROUTE_SCORING_TABLES.request.notionalGridUsd.map((notional) =>
      buildCapacityPoint(notional, EXIT_ROUTE_SCORING_TABLES.request.maxCostBps, capacityUsd),
    );
  }
  return null;
}
