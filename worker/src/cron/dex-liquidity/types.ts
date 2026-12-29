import type { PoolProcessingRejection } from "./pool-rejection-types";
import type { LlamaPool, PoolEntry, DexPriceObs } from "../../lib/dex-market-primitives/types";

export type {
  CurveNavSpotQuoteCandidate,
  LlamaPool,
  EvmV2ExecutionCandidate,
  CurveStableswapRateInputExecutionCandidate,
  CurveStableswapPlainAdmissionDiagnostic,
  DexPoolVolumeReading,
  DexPoolDirectVolumeReading,
  PoolEntry,
  PoolMeasurementFlags,
  DexPriceObs,
  GtNewPool,
  CgNewPool,
  LiquidityFallbackCounters,
  CurveNavSpotQuoteEvidence,
} from "../../lib/dex-market-primitives/types";

export interface CurvePool {
  address: string;
  name: string;
  amplificationCoefficient: string;
  coins: {
    symbol: string;
    address: string;
    poolBalance: string;
    usdPrice: number;
    decimals: string;
    isBasePoolLpToken?: boolean;
  }[];
  underlyingCoins?: {
    symbol: string;
    address: string;
    usdPrice: number;
    decimals: string;
  }[];
  usdTotal: number;
  isMetaPool: boolean;
  assetTypeName: string;
  /** LP supply in raw token units; the live API sends it as a decimal string. */
  totalSupply: number | string;
  registryId: string;
  isBroken: boolean;
  virtualPrice: string;
  creationTs: number;
  basePoolAddress: string | null;
  gaugeCrvApy: [number, number] | null;
}

/** Admitted source pools; score aggregates exist only after scoring rebuilds them. */
export interface SourcePoolGraph {
  stablecoinId: string;
  symbol: string;
  pools: PoolEntry[];
}

export interface LiquidityMetrics {
  stablecoinId: string;
  symbol: string;
  totalTvlUsd: number;
  /** DEC-19 full-window measured 24h sum over the retained pool set; null unless the window is complete. */
  totalVolume24hUsd: number | null;
  /** DEC-19 full-window measured 7d sum over the retained pool set; null unless the window is complete. */
  totalVolume7dUsd: number | null;
  /** Per-window availability summarized over the scored retained pool set. */
  volumeAvailability: DexVolumeAvailabilityRecord | null;
  poolCount: number;
  chains: Set<string>;
  pairs: Set<string>;
  protocolTvl: Record<string, number>;
  chainTvl: Record<string, number>;
  qualityAdjustedTvl: number;
  topPools: PoolEntry[];
  effectiveTvl: number;
  organicTvlWeightedSum: number;
  totalTvlForOrganic: number;
  balanceRatioWeightedSum: number;
  totalTvlForBalance: number;
  stressWeightedSum: number;
  oldestPoolDays: number;
  lockedLiqWeightedSum: number;
  totalTvlForLocked: number;
}

import type {
  DexPermanentLiquidity,
  DexVolumeAvailabilityRecord,
  LiquidityPoolSourceFamily,
  LiquiditySourceMixEntry,
  LiquidityCoverageClass,
  LiquidityScoreUnavailableReason,
} from "@shared/types/dex-liquidity";
export type { LiquidityPoolSourceFamily, LiquiditySourceMixEntry, LiquidityCoverageClass };

export type LiquiditySourceMixByFamily = Partial<Record<LiquidityPoolSourceFamily, LiquiditySourceMixEntry>>;

// GeckoTerminal response types
export interface GtPoolAttributes {
  address: string;
  name: string;
  pool_created_at: string | null;
  base_token_price_usd: string | null;
  quote_token_price_usd: string | null;
  base_token_price_quote_token?: string | null;
  quote_token_price_base_token?: string | null;
  base_token_price_native_currency?: string | null;
  quote_token_price_native_currency?: string | null;
  reserve_in_usd: string | null;
  volume_usd: { h24: string | null } | null;
}

export interface GtPool {
  id: string;
  type: string;
  attributes: GtPoolAttributes;
  relationships: {
    base_token: { data: { id: string; type: string } };
    quote_token: { data: { id: string; type: string } };
    dex: { data: { id: string; type: string } };
  };
}

export interface ScoreComponents {
  tvlDepth: number;
  /** Null when DEC-19 marks required 24h activity unavailable. */
  volumeActivity: number | null;
  poolQuality: number;
  durability: number;
  pairDiversity: number;
}

export interface CurvePoolEntry {
  /** Lite NG can pin reserves and value them independently when REST omits a balance or USD price. */
  liteNgCoins?: { address: string; symbol: string; decimals: number }[];
  curveBasePoolOverlap?: PoolEntry["curveBasePoolOverlap"];
  poolAddress?: string;
  apiIsBroken?: boolean;
  /** A successful, fresh census with complete reserves and no conflicting registry alias. */
  censusReservesConfirmed?: true;
  A: number;
  /** Null when any required coin USD leg is unreadable; explicit zero is measured. */
  balanceRatio: number | null;
  /** Tracked-side balance ratio per stablecoin id resolved in this pool (v7.2). */
  balanceRatioById?: Record<string, number>;
  tvl: number;
  registryId: string;
  isMetaPool: boolean;
  /** Source base-pool identity retained only for reviewed composite target candidates. */
  basePoolAddress?: string;
  creationTs: number;
  balanceDetails?: { symbol: string; balancePct: number; isTracked: boolean }[];
  /** Reviewed LP lock on this exact pool, sized from this run's LP total supply. */
  permanentLiquidity?: DexPermanentLiquidity;
  /** Admitted Curve USD price keyed by the resolved stablecoin id. */
  tokenPrices: Record<string, number>;
  /** Original API observation clock shared by the token prices. */
  priceObservedAt?: number | null;
  /**
   * Exact per-coin execution inputs for plain (non-meta) stableswap pools:
   * address, decimals, token-unit balance, and the source USD price. Absent
   * when any coin's identity or balance is incomplete or the pool is a
   * metapool, so downstream simulation fails closed instead of guessing.
   */
  executionCoins?: { address: string; symbol: string; decimals: number; balance: number; usdPrice: number }[];
  /**
   * Exact physical pool coin order, including a metapool base LP token.
   * Retained only for reviewed composite targets. This is identity input only;
   * it is never used as executable depth.
   */
  poolCoins?: {
    address: string;
    symbol: string;
    decimals: number;
    usdPrice: number;
    isBasePoolLpToken: boolean;
  }[];
  /**
   * Exact executable metapool coin order and source USD references.
   * Retained only for reviewed composite targets whose output is not a tracked
   * stablecoin contract; runtime factory proof remains authoritative.
   */
  underlyingCoins?: {
    address: string;
    symbol: string;
    decimals: number;
    usdPrice: number;
  }[];
}

export type { SymbolLookups } from "../../lib/dex-market-primitives/token-resolution-types";

/** Counts by pool across both lookup phases. Project counts are distinct within each outcome. */
export interface PoolIdentitySummary {
  rateLimitedStatus?: 402 | 410 | 429;
  deferred: number;
  deferredProjects: number;
  transport: number;
  refusal: number;
  malformed: number;
  collision: number;
  unsupportedChain: number;
}

export interface CurveIdentityAttachment {
  failedFetchCount: number;
  unsupportedChain: number;
  curvePoolCount: number;
  attachedPoolCount: number;
  unmatchedPoolCount: number;
  status: "ok" | "partial" | "unavailable";
}

export interface DataSources {
  pools: LlamaPool[];
  /** Count before tracked-token compaction. Retained for progress and run metadata. */
  rawPoolCount: number;
  /** Compaction quarantine carried into the existing scoring-stage quality gate. */
  poolRejections: PoolProcessingRejection[];
  dexProjects: Set<string>;
  /** Affirmative non-DEX categories from this run's Protocols response; absence is unknown. */
  nonDexProjects?: Set<string>;
  /** DL protocol slug -> observed total TVL; bounds fallback admission, never scales raw pool TVL. */
  protocolTvlCaps: Map<string, number>;
  curvePayloads: (CurveApiPayload | null)[];
  /** Curve chains whose per-chain read returned no payload this run. Empty when the circuit skipped the fan-out. */
  curveFailedChains: string[];
  /** Exact-address identity attachment summary for Curve rows (`poolsEnriched` + cache). */
  curveIdentityAttachment?: CurveIdentityAttachment;
  poolIdentity?: PoolIdentitySummary;
  /** Non-Curve projects with failed identity reads, excluding collisions and deferrals. */
  poolIdentityFailedProjects?: string[];
  graphApiKey: string | null;
  dlYieldsAvailable: boolean;
  dlProtocolsAvailable: boolean;
}

export interface CurveApiPayload {
  success?: boolean;
  generatedTimeMs?: unknown;
  readStartedAtSec?: number;
  data?: { poolData?: unknown[] };
}

export interface CurveLookups {
  belowFloorKeys?: import("./constants").BelowFloorReserveMap;
  nativeCandidates?: import("./native-scoring-pools").NativePoolCandidate[];
  curvePoolMap: Map<string, CurvePoolEntry>;
  /** Exact-address candidates retained when a coin-set fingerprint is ambiguous. */
  curvePoolCandidatesByFingerprint: Map<string, CurvePoolEntry[]>;
  /** Fingerprints with >=1 >=$10k pool and >=1 distinct-address <$10k non-broken sibling. */
  curveBelowFloorTwinFingerprints: Set<string>;
  /** Canonical chains whose Curve census quarantined a row or payload; fingerprint joins are unproven there. */
  curveIncompleteCensusChains: Set<string>;
  priceObservations: Map<string, DexPriceObs[]>;
}

export interface UniV3Lookups {
  nativeCandidates?: import("./native-scoring-pools").NativePoolCandidate[];
  uniV3PoolFees: Map<string, number>;
  uniV3SymbolFees: Map<string, number>;
  uniV3PriceObs: Map<string, DexPriceObs[]>;
  uniV3ExecutionCandidates: Map<string, import("../../lib/dex-market-primitives/candidate-types").UniV3ExecutionCandidate[]>;
}

export interface UniswapV4Lookups {
  nativeCandidates?: import("./native-scoring-pools").NativePoolCandidate[];
  uniswapV4ExecutionCandidates: Map<
    string,
    import("../../lib/dex-market-primitives/candidate-types").UniswapV4ExecutionCandidate[]
  >;
}

export interface ScoreResult {
  tvl: number;
  effectiveTvl: number;
  /** Measured full-window 24h volume; null unless the retained window is complete. */
  vol24h: number | null;
  /** Composite LiquidityScore; null (NR) when required 24h activity is unavailable (DEC-19). */
  score: number | null;
  /** Why `score` is null; null when rated. Persisted in `score_components_json`. */
  liquidityScoreUnavailableReason?: LiquidityScoreUnavailableReason | null;
  /** Per-window availability behind `vol24h`, persisted as `volume_availability_json`. */
  volumeAvailability: DexVolumeAvailabilityRecord;
}

/** Global deduped aggregate for the __global__ sentinel row. */
export interface GlobalAgg {
  totalTvl: number;
  /** DEC-19 measured sums over the deduped pool set; null unless the window is complete. */
  totalVol24h: number | null;
  totalVol7d: number | null;
  volumeAvailability: DexVolumeAvailabilityRecord;
  poolCount: number;
  chainCount: number;
  protocolTvl: Record<string, number>;
  chainTvl: Record<string, number>;
}

export type FullScoreResult = ScoreResult & {
  effectiveDepth?: import("@shared/types/dex-liquidity").DexEffectiveDepth;
  hhi: number | null;
  durability: number | null;
  components: ScoreComponents;
  weightedBalanceRatio: number | null;
  organicFrac: number | null;
  avgStress: number | null;
  lockedLiqPct: number | null;
  coverageClass: LiquidityCoverageClass;
  coverageConfidence: number;
  sourceMix: LiquiditySourceMixByFamily;
  balanceMeasuredTvlUsd: number;
  organicMeasuredTvlUsd: number;
};

export interface CgTicker {
  base: string;
  target: string;
  market: { name: string; identifier: string };
  converted_last: { usd: number };
  converted_volume: { usd: number };
  last_traded_at?: string | null;
  cost_to_move_down_usd?: number | null;
  cost_to_move_up_usd?: number | null;
  bid_ask_spread_percentage: number;
  is_anomaly: boolean;
  is_stale: boolean;
  trust_score: string | null;
  target_coin_id?: string;
}
