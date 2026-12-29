import type { DexExecutionCapabilityGate } from "@shared/types/dex-execution";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { DexValuationPrices } from "../../lib/dex-api-token-pricing";
import type { PriceValidationReferences } from "../../lib/price-validation";
import type {
  CurvePoolEntry,
  CurveStableswapRateInputExecutionCandidate,
  EvmV2ExecutionCandidate,
  LlamaPool,
  LiquidityFallbackCounters,
  SourcePoolGraph,
  SymbolLookups,
} from "./types";
import type {
  UniswapV4ExecutionCandidate,
  UniV3ExecutionCandidate,
} from "../../lib/dex-market-primitives/candidate-types";
import type { PricingOnlyCapture } from "../measured-execution/inventory";

export { POOL_REJECTION_POOL_ID_LIMIT } from "./pool-rejection-types";
export type { PoolRejectionReason, PoolRejectionDetail, PoolProcessingRejection } from "./pool-rejection-types";
import type { PoolRejectionReason, PoolProcessingRejection } from "./pool-rejection-types";
import type { ConcentratedFeeTierIndex } from "../../lib/dex-liquidity-pool-identity/pool-identity";

export type PoolRejectionLookups = Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds">;

export interface ProcessPoolMetricsInput {
  pools: LlamaPool[];
  dexProjects: Set<string>;
  symbolToChainScopedIds: Map<string, Map<string, string[]>>;
  chainAddressToId: Map<string, string>;
  curvePoolMap: Map<string, CurvePoolEntry>;
  uniV3PoolFees: Map<string, number>;
  uniV3SymbolFees: Map<string, number>;
  uniV3ExecutionCandidates?: Map<string, UniV3ExecutionCandidate[]>;
  stablecoinPriceById?: DexValuationPrices;
  measuredTargetCapturedAt?: number;
  /**
   * Live fetch clock of the DeFiLlama volume readings (DEC-19). Without it the
   * readings cannot prove their window and classify as missing.
   */
  volumeObservedAtSec?: number;
  validationReferences?: PriceValidationReferences;
  curvePoolCandidatesByFingerprint?: ReadonlyMap<string, readonly CurvePoolEntry[]>;
  curveBelowFloorTwinFingerprints?: ReadonlySet<string>;
  /** Canonical chains whose Curve census is incomplete; no coin-set fingerprint join is inferred there. */
  curveIncompleteCensusChains?: ReadonlySet<string>;
  uniswapV4ExecutionCandidates?: ReadonlyMap<
    string,
    readonly UniswapV4ExecutionCandidate[]
  >;
  /** Report-only fallback/default counters accumulated during processing. */
  fallbackCounters?: LiquidityFallbackCounters;
  /** Receives admitted, non-conflicting primary Uniswap pools that cannot back a scored target. */
  pricingOnly?: PricingOnlyCapture;
}

export interface ProcessPoolMetricsResult {
  metrics: Map<string, SourcePoolGraph>;
  rejections: PoolProcessingRejection[];
  /** Exact fee tiers of admitted rows, for staged-pool dedupe only. */
  concentratedFeeTiers: ConcentratedFeeTierIndex;
}

export interface PoolProcessingContext
  extends Omit<
    ProcessPoolMetricsInput,
    | "uniV3ExecutionCandidates"
    | "measuredTargetCapturedAt"
    | "curvePoolCandidatesByFingerprint"
    | "curveBelowFloorTwinFingerprints"
    | "uniswapV4ExecutionCandidates"
    | "fallbackCounters"
  > {
  uniV3ExecutionCandidates: Map<string, UniV3ExecutionCandidate[]>;
  measuredTargetCapturedAt: number;
  curvePoolCandidatesByFingerprint: ReadonlyMap<string, readonly CurvePoolEntry[]>;
  curveBelowFloorTwinFingerprints: ReadonlySet<string>;
  dlCurvePoolCountByFingerprint?: ReadonlyMap<string, number>;
  claimedExactCurveAddresses?: ReadonlySet<string>;
  uniswapV4ExecutionCandidates: ReadonlyMap<
    string,
    readonly UniswapV4ExecutionCandidate[]
  >;
}

type ScoringIdentityPool = LlamaPool | (Pick<LlamaPool, "chain" | "pool" | "project" | "poolMeta" | "underlyingTokens" |
  "symbol" | "tvlUsd" | "volumeUsd1d" | "volumeUsd7d" | "count" | "apyBase"> & { apy: null });

export interface ResolvedPoolIdentity<T extends ScoringIdentityPool = ScoringIdentityPool> {
  pool: T;
  matchedIds: Set<string>;
  poolSymbols: string[];
  poolType: string;
  protocol: string;
  chainNorm: string;
  exactCurveAddress?: string;
  addrCurveKey: string;
  fpCurveKey: string | null;
  symCurveKey: string | null;
}

export interface PoolProtocolEnrichment {
  curveData: CurvePoolEntry | undefined;
  curveMeasuredRouteData: CurvePoolEntry | undefined;
  curveAddressMatch: boolean;
  resolvedPoolType: string;
  qualityMultiplier: number;
  feeTierForExtra: number | undefined;
  balanceRatio: number;
  hasMeasuredBalance: boolean;
  poolMaturityDays: number;
  organicFraction: number;
  hasMeasuredOrganicFraction: boolean;
  effectivePoolTvl: number;
  rawContribTvl: number;
  balanceDetails:
    | { symbol: string; balancePct: number; isTracked: boolean }[]
    | undefined;
  /** Raw DeFiLlama 24h reading; null when the provider published none. */
  volumeUsd1d: number | null;
  volumeUsd7d: number | null;
  /** Observation clock of both readings; null when unknown. */
  volumeObservedAtSec: number | null;
}

export interface PoolExecutionCapability {
  ammExecutionModel?: NonNullable<
    NonNullable<SourcePoolGraph["pools"][number]["extra"]>["ammExecutionModel"]
  >;
  evmV2ExecutionCandidate?: EvmV2ExecutionCandidate;
  curveStableswapRateInputExecutionCandidate?: CurveStableswapRateInputExecutionCandidate;
  executionCapabilityGate?: DexExecutionCapabilityGate;
  measuredExecutionTarget?: DexMeasuredExecutionTarget;
  measuredExecutionTargets?: DexMeasuredExecutionTarget[];
  measuredExecutionPhysicalPoolId?: string;
}

export class ExpectedPoolInputError extends Error {
  constructor(readonly reason: PoolRejectionReason) {
    super(reason);
    this.name = "ExpectedPoolInputError";
  }
}
