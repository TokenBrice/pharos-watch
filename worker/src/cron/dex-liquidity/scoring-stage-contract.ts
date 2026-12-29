import type { PriceValidationReferences } from "../../lib/price-validation";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import type {
  DirectApiFetchPhaseResult,
  DirectApiIntegrationResult,
} from "./orchestrator-phases/direct-api";
import type { DeadPoolUnindexedChainSkips, StagedPoolSkipDimension } from "./staging-merge";
import type { CurveIdentityAttachment, DataSources, DexPriceObs, SourcePoolGraph } from "./types";
import type { PoolProcessingRejection } from "./process-pool-types";
import type { TargetEnrichmentTelemetry } from "./route-telemetry";
import type { UniV3CandidateCarryForwardTelemetry } from "./univ3-candidate-snapshot";
import type { UniswapV4CandidateCarryForwardTelemetry } from "./uniswap-v4-candidate-snapshot";
import type { SubgraphFailureTelemetry } from "./orchestrator-phases/subgraph-enrichment";
import type { PriceRefreshSummary } from "./price-refresh";

/** A scoring stage older than this at consumption is stale; it also bounds the stage valuation clock. */
export const DEX_LIQUIDITY_SCORING_STAGE_MAX_AGE_SEC = 55 * 60;

export interface DexLiquidityDirectApiSourceSummary {
  circuitEvents: DirectApiFetchPhaseResult["circuitEvents"];
  sourceWarnings: DirectApiFetchPhaseResult["sourceWarnings"];
  pagination: Array<
    { source: string } & NonNullable<
      DirectApiFetchPhaseResult["results"][number]["result"]["pagination"]
    >
  >;
}

export interface DexLiquidityScoringSourceState {
  sourceMode: NonNullable<import("../../lib/schemas").DexLiquidityCronMetadata["sourceMode"]>;
  sourceModeReason?: string;
  validationReferences: PriceValidationReferences;
  stablecoinPriceById: Map<string, number>;
  /** Target-only comparison anchors; absent in stages written before Pricing v6.72. */
  primaryPriceById?: Map<string, number>;
  stablecoinMcapById: Map<string, number>;
  protocolTvlCaps: DataSources["protocolTvlCaps"];
  priceObservations: Map<string, DexPriceObs[]>;
  dlYieldsAvailable: boolean;
  dlProtocolsAvailable: boolean;
  /** Why the Protocols index is unavailable; source-stage telemetry only. */
  dlProtocolsFailureReason?: string;
  primaryRawPoolCount: number;
  failedSources: string[];
  criticalSourceFailures: string[];
  fallbackSignals: string[];
  /**
   * Direct-API sources that finished partially, chain-scoped where known
   * (`pancakeswap-api:bsc`). Optional so staged/decoded source states written
   * before this key existed still type-check and parse.
   */
  degradedSources?: string[];
  /**
   * Per-chain Uni V3 execution-candidate snapshot decisions from the source
   * stage (persisted, carried, unavailable). Optional so stage headers written
   * before this key existed still decode.
   */
  uniV3CandidateCarryForward?: UniV3CandidateCarryForwardTelemetry;
  /** Same decisions for Uniswap V4; optional for older stage headers. */
  uniswapV4CandidateCarryForward?: UniswapV4CandidateCarryForwardTelemetry;
  /** Per-chain subgraph failure reason and timeout flag; optional for older stage headers. */
  subgraphFailures?: SubgraphFailureTelemetry;
  /** Exact Curve identity attachment summary (`poolsEnriched` + cache). */
  curveIdentityAttachment?: CurveIdentityAttachment;
  poolIdentity?: DataSources["poolIdentity"];
  /** Per-coin Curve NAV integrity rejections quarantined while decoding staged price observations (R8). */
  curveNavStageRejections?: Array<{
    stablecoinId: string;
    poolKey: string | null;
    chain?: string;
    reason: import("./scoring-helpers").CurveNavQuoteScoringRejectionReason;
  }>;
  directApiSourceSummary: DexLiquidityDirectApiSourceSummary;
}

export interface DexLiquidityPoolState {
  /** Optional for pre-pricing stages. Never used as measured scoring input. */
  aeroPricing?: {
    targets: Map<string, DexMeasuredExecutionTarget>;
    observedPoolIds?: string[];
    carryDisabled?: true;
    invalidPricingTargetCount?: number;
  };
  closureValuationRejectedAssetIds?: string[];
  closureValuationMarketMarks?: Array<[string, import("../../lib/dex-api-token-pricing").DexMarketMark]>;
  /** Clock at which this stage admitted closureValuationMarketMarks (orchestrator valuationTimes[1]). */
  closureValuationAssessedAtSec?: number;
  /** Quote-only acquisition diagnostics, persisted with the exact source generation. */
  priceRefresh?: PriceRefreshSummary;
  /** Wall clock captured after the registry SELECT; frozen for every consumer. */
  registryEvaluatedAtSec: number;
  fallback: { weakCoverageCoinsBeforeFallback: number };
  metrics: Map<string, SourcePoolGraph>;
  poolRejections: PoolProcessingRejection[];
  /** Hold legacy unscoped stages without turning rollout compatibility into a cron error. */
  legacyRejectionScopes?: boolean;
  pancakeMeasuredExecutionTargets: Map<string, DexMeasuredExecutionTarget>;
  slipstreamMeasuredExecutionTargets: Map<string, DexMeasuredExecutionTarget>;
  stagedMergedCount: number;
  stagedSkippedCount: number;
  stagedSkippedByExactIdentityCount: number;
  stagedSkippedByUniqueDerivedIdentityCount: number;
  stagedSkippedByOptionalWildcardIdentityCount: number;
  stagedSkippedByAuthoritativeProtocolCount: number;
  stagedSkipDimensions: StagedPoolSkipDimension[];
  /**
   * Live-lane rows handed to the `:10` staging write-back, and entries it
   * dropped because their id is not a trustworthy exact pool id. Optional so a
   * stage header written before these counters existed still decodes.
   */
  stagedWritebackRows?: number;
  stagedWritebackSkippedUntrustedIds?: number;
  registryRowsRead?: number;
  registryMultiSourcePools?: number;
  registryFamilyBySource?: Record<string, number>;
  /** v6.92 dead-pool candidates kept because their chain is not trade-indexed; optional for older headers. */
  deadPoolUnindexedChainSkips?: DeadPoolUnindexedChainSkips;
  targetEnrichment?: TargetEnrichmentTelemetry;
  graphApiKeyConfigured?: boolean;
  directApiIntegration: DirectApiIntegrationResult;
}
