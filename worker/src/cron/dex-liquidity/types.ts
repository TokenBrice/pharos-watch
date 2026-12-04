import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import type { PoolProcessingRejection } from "./pool-rejection-types";
import type { DexMarketMark } from "../../lib/dex-api-token-pricing";

export const CURVE_NAV_SPOT_QUOTE_POLICY_ID = "curve-stableswap-ng-nav-spot" as const;

/**
 * Single authority (R5) for clocked Curve StableSwap-NG active-NAV spot quote
 * admission, depth verification, corroboration, and API read-time freshness.
 */
export const CURVE_NAV_SPOT_QUOTE_POLICY = {
  policyId: CURVE_NAV_SPOT_QUOTE_POLICY_ID,
  probeNotionalUsd: 100,
  sellNotionalUsd: 10_000,
  maxSellImpactBps: 500,
  captureMaxAgeSec: 10 * 60,
  quoteMaxAgeSec: DEX_FRESHNESS_SEC,
  corroboratedPrimaryMinTvlUsd: 250_000,
  corroboratedPrimaryMinVolume24hUsd: 25_000,
  corroboratorMinTvlUsd: 100_000,
  corroboratorMinVolume24hUsd: 10_000,
  corroboratorMaxDivergenceBps: 250,
  corroboratedCombinedMinTvlUsd: 500_000,
  soleVenueMinTvlUsd: 2_000_000,
  soleVenueMinVolume24hUsd: 250_000,
} as const;

/**
 * JSON-safe provenance for an admitted clocked Curve StableSwap-NG spot quote,
 * carried from pinned capture through scoring and stamped into `dex_prices`.
 */
export interface CurveNavSpotQuoteEvidence {
  policyId: typeof CURVE_NAV_SPOT_QUOTE_POLICY_ID;
  poolId: string;
  blockNumber: number;
  blockHash: string;
  poolRatioObservedAt: number;
  quoteMarkObservedAt: number;
  captureEvaluatedAtSec: number;
  sourceGenerationId: string;
  admissionMode: "sole-venue" | "corroborated";
  corroboratorPoolIds?: readonly string[];
}

function isNonEmptyCurveString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveCurveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Defensive runtime shape check for persisted/staged Curve NAV quote provenance. */
export function isCurveNavSpotQuoteEvidenceShape(value: unknown): value is CurveNavSpotQuoteEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    record.policyId !== CURVE_NAV_SPOT_QUOTE_POLICY_ID ||
    !isNonEmptyCurveString(record.poolId) ||
    !isNonEmptyCurveString(record.blockHash) ||
    !isNonEmptyCurveString(record.sourceGenerationId) ||
    !isPositiveCurveSafeInt(record.blockNumber) ||
    !isPositiveCurveSafeInt(record.poolRatioObservedAt) ||
    !isPositiveCurveSafeInt(record.quoteMarkObservedAt) ||
    !isPositiveCurveSafeInt(record.captureEvaluatedAtSec) ||
    (record.admissionMode !== "sole-venue" && record.admissionMode !== "corroborated")
  ) {
    return false;
  }
  if (
    record.corroboratorPoolIds !== undefined &&
    (!Array.isArray(record.corroboratorPoolIds) ||
      !record.corroboratorPoolIds.every((id) => isNonEmptyCurveString(id)))
  ) {
    return false;
  }
  return true;
}

/**
 * JSON-safe staged candidate for a clocked Curve StableSwap-NG active-NAV spot
 * quote. Built during the source stage at zero extra RPC cost and resolved in
 * scoring AFTER `measuredExecution` joins onto corroborator pools.
 */
export interface CurveNavSpotQuoteCandidate {
  policyId: typeof CURVE_NAV_SPOT_QUOTE_POLICY_ID;
  poolId: string;
  priceUsd: number;
  supportUsd: number;
  volume24hUsd: number;
  blockNumber: number;
  blockHash: string;
  poolRatioObservedAt: number;
  quoteMarkObservedAt: number;
  captureEvaluatedAtSec: number;
  sourceGenerationId: string;
  counterpartyPrice: NonNullable<DexPriceObs["counterpartyPrice"]>;
}

export interface LlamaPool {
  pool: string;
  chain: string;
  project: string;
  symbol: string;
  poolMeta?: string | null;
  tvlUsd: number;
  volumeUsd1d: number | null;
  volumeUsd7d: number | null;
  stablecoin: boolean;
  underlyingTokens: string[] | null;
  apyBase: number | null;
  apyReward: number | null;
  apy: number;
  apyMean30d?: number;
  sigma: number;
  exposure: string;
  count: number;
}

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
  DexAmmExecutionModel,
  DexExecutionCapabilityGate,
} from "@shared/types/dex-execution";
import type {
  DexLiquidityPool,
  DexPermanentLiquidity,
  DexVolumeAvailabilityRecord,
  LiquidityPoolSourceFamily,
  LiquiditySourceMixEntry,
  LiquidityCoverageClass,
  LiquidityScoreUnavailableReason,
} from "@shared/types/dex-liquidity";
import type {
  DexMeasuredExecutionProfile,
  DexMeasuredExecutionPublicProfile,
  DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";

export type { LiquidityPoolSourceFamily, LiquiditySourceMixEntry, LiquidityCoverageClass };

export type LiquiditySourceMixByFamily = Partial<Record<LiquidityPoolSourceFamily, LiquiditySourceMixEntry>>;

/** Internal descriptor awaiting same-block factory and reserve verification. */
export interface EvmV2ExecutionCandidate {
  source: "uniswap-v2" | "pancakeswap-v2" | "solidly-v2";
  solidlyProtocol?: "aerodrome" | "velodrome";
  poolAddress: `0x${string}`;
  tokenAddresses: [`0x${string}`, `0x${string}`];
  tokenSymbols: [string, string];
}

/**
 * Internal Curve StableSwap-NG state-capture descriptor. The Curve API only
 * supplies the identity/order and USD references; balances, amplification,
 * and stored rates are read together at a pinned block before this can become
 * an executable model.
 */
export interface CurveStableswapRateInputExecutionCandidate {
  poolAddress: `0x${string}`;
  coins: {
    address: `0x${string}`;
    symbol: string;
    decimals: number;
    referencePriceUsd?: number;
  }[];
}

/**
 * Internal evidence that the source-stage price-spread proxy was overridden by
 * a base-only on-chain `stored_rates()` capture, which shows the NG pool is
 * plain. Consumed into cron metadata during scoring and never published.
 */
export interface CurveStableswapPlainAdmissionDiagnostic {
  stablecoinId: string;
  chain: string;
  poolId: string;
  /** The Curve pool address whose state was captured on chain. */
  poolAddress: string;
  /** max(source reference price) / min(source reference price). */
  sourcePriceSpreadRatio: number;
}

/**
 * A pool's raw provider volume readings and the clock they were observed at
 * (DEC-19). Never decayed or coerced: a missing reading stays null. Window
 * summaries classify it (measured / stale / missing) against the run clock.
 */
export interface DexPoolVolumeReading {
  volume24hUsd: number | null;
  volume7dUsd: number | null;
  observedAtSec: number | null;
  /**
   * Liquidity v6.92 dead-pool signature, stamped only by the staged merge: this
   * 24h reading is a trade-verified zero (a usable zero from a
   * DEX_VOLUME_TRADE_VERIFIED_ZERO_SOURCES registry row) and no counter-token
   * of the pool is a tracked stablecoin deployment on its chain. Absent means the
   * signature is not established; such a pool is never screened. Internal, never
   * published.
   */
  deadPoolSignature?: true;
}

export interface PoolEntry extends Omit<DexLiquidityPool, "source" | "extra" | "price"> {
  price?: number;
  curveBasePoolOverlap?: { basePoolKey: string; lpLegTvlUsd: number };
  poolId: string;
  /** Candidate metadata only; never an exact aggregate or physical identity. */
  candidateFingerprint?: string;
  /**
   * Provider 24h volume. In the source stage this is the raw reading (null when
   * the source published none); the scoring eligibility pass replaces it with
   * the in-window value, null unless `volumeObservation.status` is `measured`.
   */
  volumeUsd1d: DexLiquidityPool["volumeUsd1d"];
  /** Provider 7d volume under the same raw-then-in-window contract as `volumeUsd1d`. */
  volumeUsd7d?: DexLiquidityPool["volumeUsd7d"];
  /** DEC-19 eligibility of the 24h reading; set by the scoring eligibility pass and published. */
  volumeObservation?: DexLiquidityPool["volumeObservation"];
  /** Internal raw readings; absent means no reading (classified missing). Never published. */
  volumeReading?: DexPoolVolumeReading;
  /** Canonical source family for coverage-confidence accounting and UI attribution. */
  source: LiquidityPoolSourceFamily;
  /** Original price-row observation clock; absent/null means unknown, never publication time. */
  priceObservedAt?: number | null;
  /** The independent USD constituent when the retained mark was ratio-derived. */
  priceCounterparty?: DexPriceObs["counterpartyPrice"];
  /**
   * Family of the registry row that actually observed `price` when the
   * resolver attached a cross-source price (value row and price row come from
   * different sources). Price confidence and weight at publication follow
   * this family, never the value row's `source`.
   */
  priceSource?: LiquidityPoolSourceFamily;
  /** The price-observing row's own TVL claim; caps the price observation's weight. */
  priceEvidenceTvlUsd?: number;
  /** Clocked Curve StableSwap-NG spot quote provenance for active NAV tokens. */
  curveNavSpotQuote?: CurveNavSpotQuoteEvidence;
  /** Internal verified physical pool ID binding preserved after stripping `extra.measuredExecutionPhysicalPoolId` for price publication. Never persisted. */
  verifiedMeasuredPhysicalPoolId?: string;
  extra?: NonNullable<DexLiquidityPool["extra"]> & {
    qualityAdjustedTvl?: number;
    hasMeasuredOrganicFraction?: boolean;
    lockedLiquidityPct?: number | null;
    /** Internal V2 candidate; consumed before scoring and never published. */
    evmV2ExecutionCandidate?: EvmV2ExecutionCandidate;
    /** Internal Curve NG rate-input candidate; consumed before scoring and never published. */
    curveStableswapRateInputExecutionCandidate?: CurveStableswapRateInputExecutionCandidate;
    /** Internal plain-NG admission evidence; consumed into cron metadata before scoring and never published. */
    curveStableswapPlainAdmissionDiagnostic?: CurveStableswapPlainAdmissionDiagnostic;
    /** Internal clocked Curve NG NAV spot quote candidate; resolved after measuredExecution join and stripped before persistence. */
    curveNavSpotQuoteCandidate?: CurveNavSpotQuoteCandidate;
    /** Internal rejection reason for a failed/malformed Curve NG NAV quote; preserves NAV isolation and stripped before persistence. */
    curveNavSpotQuoteRejectedReason?: string;
    /** Internal all-retained target descriptor; stripped before top-pool publication. */
    measuredExecutionTarget?: DexMeasuredExecutionTarget;
    /** Internal multi-direction packet for reviewed pools; stripped before publication. */
    measuredExecutionTargets?: DexMeasuredExecutionTarget[];
    /** Internal multi-direction measured packet consumed by P4 before publication. */
    measuredExecutions?: DexMeasuredExecutionPublicProfile[];
    /** Internal D1 proof profile; stripped before top-pool publication. */
    measuredExecutionProfile?: DexMeasuredExecutionProfile;
    /** Internal multi-direction proof packet; stripped before publication. */
    measuredExecutionProfiles?: DexMeasuredExecutionProfile[];
    /** Target-derived physical pool id consumed by P4 before publication. */
    measuredExecutionPhysicalPoolId?: string;
    /** Internal cohort diagnostics retained in cron metadata, not the public pool envelope. */
    measuredExecutionDiagnostic?: {
      adapterProfileId: string;
      targetId?: string;
      detail?: string;
    };
    /** Per-direction internal diagnostics for a reviewed measured packet. */
    measuredExecutionDiagnostics?: {
      adapterProfileId: string;
      targetId?: string;
      detail?: string;
    }[];
  };
}

export type PoolMeasurementFlags = NonNullable<NonNullable<DexLiquidityPool["extra"]>["measurement"]>;

export interface DexPriceObs {
  /** Filled after collapsing multiple quotes; null poisons an incomplete group. */
  mergedLineage?: import("./price-lineage").DexObservationLineage | null;
  price: number;
  /** Original quote clock, preserved across retention and aggregation. */
  observedAt?: number | null;
  counterpartyPrice?: DexMarketMark & { stablecoinId: string } & import("./price-lineage").DexPriceLineage;
  tvl: number;
  /** Price-only exchange evidence: observed 24h USD flow, never liquidity. */
  observedVolumeUsd?: number;
  chain: string;
  protocol: string;
  poolKey?: string;
  derivedMatchKey?: string;
  identityConfidence?: "exact" | "derived_unique" | "derived_ambiguous" | "none";
  sourceFamily?: string;
  /** Clocked Curve StableSwap-NG spot quote provenance preserved across scoring. */
  curveNavSpotQuote?: CurveNavSpotQuoteEvidence;
  /** Internal in-memory marker for conflicting clocked Curve NAV duplicate copies quarantined as "conflict". */
  curveNavConflict?: true;
  /** Internal in-memory marker for independently verified upstream-clocked non-Curve venues. */
  verifiedClockedVenue?: true;
}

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
  /** Normalized symbol → USD price for each coin in the pool (from Curve API). */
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

export type { SymbolLookups } from "./token-resolution-types";

export interface CurveIdentityAttachment {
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
  /** Exact-address identity attachment summary from `poolsPro?project=curve-dex`. */
  curveIdentityAttachment?: CurveIdentityAttachment;
  graphApiKey: string | null;
  dlYieldsAvailable: boolean;
  dlProtocolsAvailable: boolean;
}

export interface CurveApiPayload {
  generatedTimeMs?: unknown;
  readStartedAtSec?: number;
  data?: { poolData?: CurvePool[] };
}

export interface CurveLookups {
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
  uniV3PoolFees: Map<string, number>;
  uniV3SymbolFees: Map<string, number>;
  uniV3PriceObs: Map<string, DexPriceObs[]>;
  uniV3ExecutionCandidates: Map<string, import("../measured-execution/candidate-types").UniV3ExecutionCandidate[]>;
}

export interface UniswapV4Lookups {
  uniswapV4ExecutionCandidates: Map<
    string,
    import("../measured-execution/candidate-types").UniswapV4ExecutionCandidate[]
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

export interface GtNewPool {
  address: string;
  chain: string;
  dexId: string;
  name: string;
  tvlUsd: number;
  curveBasePoolOverlap?: PoolEntry["curveBasePoolOverlap"];
  /** Provider 24h volume reading; null when the source published no usable value. */
  volume24hUsd: number | null;
  qualityMultiplier: number;
  maturityDays: number;
  /** The stablecoin's price in this pool */
  price: number;
  /** Original price-row clock, independent of value/volume refresh clocks. */
  priceObservedAt?: number | null;
  /** A ratio-derived price requires this independently admitted USD constituent. */
  priceCounterparty?: DexPriceObs["counterpartyPrice"];
  /** Pool symbol (e.g., "USDC / USDT") */
  symbol: string;
  /** Discovery/source-specific pool type used for quality weighting */
  poolType: string;
  /**
   * Canonical source family for later merge attribution. `dl` is reachable
   * here only for staged rows the source stage wrote back from DeFiLlama, so
   * a remembered DL pool keeps its family (and primary-TVL treatment, minus
   * the decay penalty) instead of being relabelled as discovery evidence.
   */
  sourceFamily: LiquidityPoolSourceFamily;
  /**
   * Family of the registry row that actually observed `price` when the staged
   * view carries a cross-source price (value row and price row from different
   * sources). Undefined when the price came from the value row's own source.
   */
  priceSourceFamily?: LiquidityPoolSourceFamily;
  /** The price-observing row's own TVL claim; caps the price observation's weight. */
  priceEvidenceTvlUsd?: number;
  /** Optional per-pool 7d volume when source provides it */
  volume7dUsd?: number | null;
  /**
   * Observation clock of `volume24hUsd` / `volume7dUsd`: the provider window end
   * when required, otherwise the source's read clock. Absent means the window
   * is unproven and the reading is classified missing (DEC-19).
   */
  volumeObservedAtSec?: number | null;
  /** Dead-pool signature of the 24h reading (see DexPoolVolumeReading.deadPoolSignature). */
  volumeDeadPoolSignature?: true;
  /** Optional measured balance ratio from richer direct/discovery APIs. */
  balanceRatio?: number | null;
  /** Optional measured locked-liquidity percentage (0–100). */
  lockedLiquidityPct?: number | null;
  /** Optional normalized fee tier in basis points. */
  feeTierBps?: number | null;
  /** Optional token balance composition details for richer top-pool UI. */
  balanceDetails?: {
    symbol: string;
    balancePct: number;
    isTracked: boolean;
  }[];
  /** Optional pair-quality override for synthetic/non-AMM liquidity families. */
  pairQualityOverride?: number | null;
  /** Measurement/provenance flags for downstream confidence accounting. */
  measurement?: PoolMeasurementFlags;
  /** Exact direct-API inputs retained only for supported AMM invariant families. */
  ammExecutionModel?: DexAmmExecutionModel;
  /** Reviewed exact-family failure retained for P4 completeness accounting. */
  executionCapabilityGate?: DexExecutionCapabilityGate;
  /** Internal V2 candidate; consumed before scoring and never published. */
  evmV2ExecutionCandidate?: EvmV2ExecutionCandidate;
  /** CoinGecko 2% downside orderbook depth when available. */
  orderbookDepthUsd?: number | null;
  /** CoinGecko 2% upside orderbook depth when available. */
  orderbookDepthUpUsd?: number | null;
  orderbookTvlBasis?: "volume-derived" | "coingecko-depth-2pct-capped-by-volume";
}

export interface CgNewPool extends GtNewPool {
  /** Balance ratio computed from base/quote token balances (null if unavailable) */
  balanceRatio: number | null;
  /** Locked liquidity percentage (null if unavailable) */
  lockedLiquidityPct: number | null;
  /** Pool fee percentage from CG (null if unavailable) */
  feePercentage: number | null;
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

/**
 * Report-only counters for optimistic defaults and silent exclusions in the
 * DEX liquidity pipeline: permanent diagnostics, introduced in Liquidity v6 Phase 0.2.
 * Fixed key set, scalar counts only. Surfaced in cron run metadata as
 * `fallbackCounters`; never persisted per-pool and never read by any scoring
 * formula. Pool-intake keys populate during the scoring-stage run; scoring
 * keys populate during the consume/scoring run.
 */
export interface LiquidityFallbackCounters {
  /** computePoolQualityContribution callers passing hasMeasuredBalance=false (balanceHealth forced to 1). */
  unmeasuredBalanceOptimistic: number;
  /** STAGED_POOL_DEFAULTS.organicFraction applied to a newly merged secondary pool. */
  stagedOrganicFractionDefault: number;
  /** STAGED_POOL_DEFAULTS.balanceRatioFallback applied to a newly merged secondary pool. */
  stagedBalanceRatioFallback: number;
  /** Fluid tickers with a non-finite or negative base/target volume, left unmeasured (null). */
  fluidVolumeUnmeasured: number;
  /** Fluid pools whose feeRate stayed null after RPC enrichment. */
  fluidFeeRateUnmeasured: number;
  /** Fluid pools whose balances stayed null after RPC enrichment. */
  fluidBalancesUnmeasured: number;
  /** Direct-API pools shaped with the hardcoded 30d maturity (maturityMeasured=false). */
  directApiMaturityDefaulted: number;
  /** Direct-API pools shaped without measured balance metrics (balanceMeasured=false). */
  directApiBalanceUnmeasured: number;
  /** Direct-API pools shaped without a derivable token USD price (priceMeasured=false). */
  directApiPriceUnmeasured: number;
  /** Durability organic-fraction neutral 0.5 default (no organic-measured TVL). */
  durabilityOrganicFractionDefault: number;
  /** Durability TVL-stability neutral 50 default (no history stability row). */
  durabilityTvlStabilityDefault: number;
  /** Durability volume-consistency neutral 50 default (no history stability row). */
  durabilityVolumeConsistencyDefault: number;
  /** TVL-depth scored via the $1B implied-mcap absolute fallback (no circulating supply). */
  tvlDepthMcapFallback: number;
  /** TVL-depth scored via the size-aware relative formula (circulating supply measured). */
  tvlDepthRelative: number;
  /** Rebuild pools falling back to raw tvlUsd for qualityAdjustedTvl. */
  rebuildQualityAdjustedTvlFallback: number;
  /** Rebuild pools falling back to raw tvlUsd for effectiveTvl. */
  rebuildEffectiveTvlFallback: number;
  /** Pools silently excluded by filterRetainedPools: blocked DEX id. */
  retainedExclusionBlockedDex: number;
  /** Pools silently excluded by filterRetainedPools: volume/TVL ratio above 50. */
  retainedExclusionVolTvlRatio: number;
  /** Pools silently excluded by filterRetainedPools: >$100M TVL with <$50K volume. */
  retainedExclusionLargePoolLowVolume: number;
  /** Live-lane pools with no volume reading that adopted the dedup-skipped registry view's reading. */
  stagedLiveVolumeBackfill: number;
  /** Staged price observations withheld under the v6.92 dead-pool floor. */
  stagedDeadPoolPriceObservationExcluded: number;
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
