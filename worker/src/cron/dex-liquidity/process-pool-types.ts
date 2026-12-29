import type { DexExecutionCapabilityGate } from "@shared/types/dex-execution";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type { DexValuationPrices } from "../../lib/dex-api-token-pricing";
import type { PriceValidationReferences } from "../../lib/price-validation";
import type {
  CurvePoolEntry,
  SourcePoolGraph,
  CurveStableswapRateInputExecutionCandidate,
  EvmV2ExecutionCandidate,
} from "./types";
import type {
  UniswapV4ExecutionCandidate,
  UniV3ExecutionCandidate,
} from "../../lib/dex-market-primitives/candidate-types";
import type { PricingOnlyCapture } from "../measured-execution/inventory";

export { POOL_REJECTION_POOL_ID_LIMIT } from "./pool-rejection-types";
export type { PoolRejectionDetail, PoolProcessingRejection } from "./pool-rejection-types";

export interface PoolProcessingContext {
  symbolToChainScopedIds: Map<string, Map<string, string[]>>;
  chainAddressToId: Map<string, string>;
  uniV3ExecutionCandidates: Map<string, UniV3ExecutionCandidate[]>;
  uniswapV4ExecutionCandidates: ReadonlyMap<string, readonly UniswapV4ExecutionCandidate[]>;
  stablecoinPriceById?: DexValuationPrices;
  measuredTargetCapturedAt: number;
  validationReferences?: PriceValidationReferences;
  pricingOnly?: PricingOnlyCapture;
}

export interface ResolvedPoolIdentity {
  pool: {
    chain: string;
    project: string;
    pool: string;
    symbol: string;
    poolMeta?: string | null;
    underlyingTokens: string[] | null;
    tvlUsd: number;
    volumeUsd1d: number | null;
    volumeUsd7d: number | null;
  };
  matchedIds: Set<string>;
  poolSymbols: string[];
  poolType: string;
  protocol: string;
  chainNorm: string;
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
  volumeUsd1d: number | null;
  volumeUsd7d: number | null;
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
