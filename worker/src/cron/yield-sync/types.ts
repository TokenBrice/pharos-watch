import type { YieldType } from "@shared/types/yield-vocabulary";
import type {
  YieldBenchmarkKey,
  YieldBenchmarkSelectionMode,
  YieldCalculationMode,
  YieldEvidenceClass,
  YieldPysNullReason,
  YieldSafetyProvenance,
  YieldSafetyReason,
  YieldScoreQualification,
  YieldSourceConfidenceTier,
  YieldSourceInputMeta,
  YieldSourceRisk,
} from "@shared/types/yield";
import type { YieldBenchmarkFreshness } from "@shared/lib/yield-benchmark-freshness";
import type { PysSourceRiskPenaltyReason } from "@shared/lib/yield-scoring";
import type { SafetyScorePublicationIdentity } from "@shared/types/safety-score-publication";
import type { FreshnessTimestampReason } from "@shared/lib/api-freshness-age";
import type { ParsedYieldBenchmarkMeta, ParsedYieldBenchmarkRegistry } from "../../lib/yield-config/benchmarks";
import type { YieldSourceFreshness } from "../../lib/yield-ranking-helpers";
import type { YieldHistorySnapshotRow } from "./history-repository";

export type { DlPool } from "../../lib/dl-yield-pools-cache";

export type StablecoinSupplyMapState = "ok" | "missing" | "malformed" | "stale" | FreshnessTimestampReason;

export type ConfidenceTier = YieldSourceConfidenceTier;

export interface ResolvedYield {
  /** Anchor-only observations retain the durable seed shape, not measured APY. */
  observationKind?: "anchor-only";
  currentApy: number;
  apyBase: number | null;
  apyReward: number | null;
  sourcePool: string | null;
  sourceTvlUsd: number | null;
  /** The vault's own TVL read failed, so `sourceTvlUsd` is the pinned pool's and supports no change against the vault's earlier size. */
  sourceTvlFromPool?: true;
  /** Set when `sourceTvlUsd` is the coin's published supply on all chains, not a venue's size. */
  sourceTvlBasis?: "coin-supply";
  /** 30-day return the provider measured itself; wins over any figure derived from this row's history. */
  providerApy30d?: number;
  dataSource: "onchain" | "defillama" | "defillama-auto" | "price-derived" | "rate-derived" | "protocol-api";
  exchangeRate: number | null;
  sourceKey: string;
  yieldSource?: string;
  yieldType?: YieldType;
  project?: string;
  chain?: string | null;
  sourceObservedAt?: number | null;
  sourceFetchedAt?: number | null;
  returnDenomination?: string;
  /** Explicit return horizon in days when a fallback anchor (e.g. 30d) supersedes the nominal 7d window. */
  returnWindowDays?: number;
  comparisonAnchorObservedAt?: number | null;
  sourceRisk?: YieldSourceRisk | null;
  /** Explicit venue for the row; first input to `resolveYieldVenueProtocol`. */
  venueProtocol?: string | null;
  benchmarkOverrideKey?: YieldBenchmarkKey | null;
}

export interface ResolvedYieldCandidate {
  stablecoinId?: string;
  symbol: string;
  chain?: string | null;
  address?: string | null;
  yield: ResolvedYield;
}

export interface ResolvedYieldEntry {
  id: string;
  symbol: string;
  yield: ResolvedYield | null;
}

export interface SafetyScoreSnapshot {
  score: number;
  grade: string;
}

export interface YieldEnvelopeRejection {
  stablecoinId: string;
  symbol: string;
  sourceKey: string;
  computedApy: number | null;
  rejectionReason?: string;
  exchangeRate: number;
  previousExchangeRate: number;
  anchorObservedAt: number;
  actualDays: number;
}

export interface YieldResolutionResult {
  resolved: ResolvedYieldEntry[];
  tier1PrevRates: Map<string, number | null>;
  envelopeRejections: YieldEnvelopeRejection[];
}

export interface EvaluatedYieldSource {
  id: string;
  symbol: string;
  sourceKey: string;
  yieldSource: string;
  yieldType: YieldType;
  currentApy: number;
  apyBase: number | null;
  apyReward: number | null;
  sourcePool: string | null;
  sourceTvlUsd: number | null;
  /** `sourceTvlUsd` is the pinned pool's after a failed vault read; history stores no TVL for it. */
  sourceTvlFromPool?: true;
  sourceTvlBasis?: ResolvedYield["sourceTvlBasis"];
  venueProtocol?: string | null;
  venueChain?: string | null;
  sourceRisk: YieldSourceRisk | null;
  sourceRiskPenalty: number;
  sourceRiskPenaltyReason: PysSourceRiskPenaltyReason;
  sourceRiskPenaltyProvided: boolean;
  sourceRiskAdjustedUtility: number;
  /** Risk-adjusted yield efficiency (`rowUtility / adjustedRiskPenalty`) for opportunity arbitration. */
  yieldEfficiency?: number;
  dataSource: string;
  exchangeRate: number | null;
  sourceObservedAt: number | null;
  sourceObservationVerified?: boolean;
  sourceFetchedAt?: number | null;
  sourceMaxAgeSeconds?: number;
  returnDenomination?: string | null;
  comparisonAnchorObservedAt: number | null;
  apy7d: number | null;
  apy30d: number;
  /** Plain mean of the 30-day samples, the warning baseline; absent means `apy30d` is that mean. Not published. */
  apy30dSampleMean?: number;
  /** Anchor of a share-price `apy30d` (yield v8.57); null or absent otherwise. */
  apy30dAnchorObservedAt?: number | null;
  apyVarianceScore: number | null;
  stdDev30d: number | null;
  apyMin30d: number | null;
  apyMax30d: number | null;
  yieldStability: number | null;
  safetyScore: number;
  safetyGrade: string;
  safetyProvenance: YieldSafetyProvenance;
  safetyReason: YieldSafetyReason | null;
  safetyScoreIdentity?: SafetyScorePublicationIdentity | null;
  yieldToRisk: number | null;
  excessYield: number | null;
  benchmarkKey: YieldBenchmarkKey;
  benchmarkLabel: string;
  benchmarkCurrency: string;
  benchmarkRate: number | null;
  /**
   * Reference (USD) risk-free rate the row's hurdle was re-based onto, retained
   * so the publish-time audit snapshot can replay the score (yield v8.43, B4).
   * Null when the reference rate was unavailable.
   */
  usdBenchmarkRate: number | null;
  /** `usdBenchmarkRate - benchmarkRate` as scored; 0 when no re-base applied. */
  hurdleRebase: number;
  benchmarkRecordDate: string | null;
  benchmarkIsFallback: boolean;
  benchmarkFallbackMode: string | null;
  benchmarkSelectionMode: YieldBenchmarkSelectionMode;
  benchmarkIsProxy: boolean;
  benchmarkMeta: ParsedYieldBenchmarkMeta;
  pharosYieldScore: number | null;
  pysNullReason: YieldPysNullReason | null;
  sourceFreshness: YieldSourceFreshness;
  benchmarkFreshness?: YieldBenchmarkFreshness;
  calculationMode: YieldCalculationMode;
  evidenceClass: YieldEvidenceClass;
  evidenceCompleteness: number;
  scoreQualification: YieldScoreQualification;
  scoreQualified: boolean;
  prevExchangeRate: number | null;
  prevTvlUsd: number | null;
  sourceDepthRatio: number | null;
  observationCount30d: number | null;
  sourceSwitchCount30d: number | null;
  anomalies: string[];
  warnings: string[];
  confidenceTier: ConfidenceTier;
  rejected: boolean;
  usedLegacyHistory: boolean;
  usedDefaultSafety: boolean;
  previousBestSourceKey: string | null;
}

export interface EvaluateYieldSourcesInput {
  resolved: ResolvedYieldEntry[];
  startSec: number;
  sevenDaysAgoSec: number;
  safetyScores: Map<string, { score: number; grade: string }>;
  /** False only when the exact published compact safety snapshot is unavailable. */
  safetySnapshotAvailable?: boolean;
  safetyScoreIdentity?: SafetyScorePublicationIdentity | null;
  riskFreeRates: ParsedYieldBenchmarkRegistry;
  tier1PrevRates: Map<string, number | null>;
  sourceHistory: Map<string, YieldHistorySnapshotRow[]>;
  onChainCompatibilityHistoryById: Map<string, YieldHistorySnapshotRow[]>;
  legacyDeterministicOnChainHistoryById: Map<string, YieldHistorySnapshotRow[]>;
  legacyHistoryById: Map<string, YieldHistorySnapshotRow[]>;
  prevTvlBySource: Map<string, number | null>;
  legacyPrevTvlById: Map<string, number | null>;
  prevBestSourceKeyByCoin: Map<string, string>;
  sourceSwitchCount30dByCoin?: Map<string, number>;
  /**
   * 30-day best-row history per coin, used to count actual source switches
   * between the coin's published sources (excluding suppressed rows). When
   * present, `sourceSwitchCount30d` counts transitions through the candidate's
   * newest publication; absent callers fall back to `sourceSwitchCount30dByCoin`
   * plus the incumbent-still-candidate increment.
   */
  bestRowsByCoin?: Map<string, YieldHistorySnapshotRow[]>;
  stablecoinSupplyById?: Map<string, number>;
  /** Published supply seven days earlier; a coin is absent when the supply pipeline cannot compare the two dates. */
  stablecoinPrevWeekSupplyById: Map<string, number>;
  stablecoinSupplyMapState: StablecoinSupplyMapState;
  dlPoolsMeta?: YieldSourceInputMeta;
  /** Pool delivery can occur after the run starts. */
  dlPoolsAssessedAt?: number;
}

export interface EvaluateYieldSourcesResult {
  evaluatedSources: EvaluatedYieldSource[];
  bestSourceKeyByCoin: Map<string, string>;
  defaultSafetyIds: Set<string>;
  rowsRejected: number;
  divergenceFlags: number;
  sourceSwitches: number;
  medianApy: number | null;
}

export interface EvaluateYieldSourcesProgress {
  phase: "coin-evaluation" | "warning-finalization";
  coinsDone: number;
  coinsTotal: number;
  evaluatedSources: number;
  bestSourceCoins: number;
  rowsRejected: number;
  divergenceFlags: number;
  sourceSwitches: number;
}

export interface EvaluateYieldSourcesCooperativeOptions {
  signal?: AbortSignal;
  yieldEveryCoins?: number;
  yieldToEventLoop?: (signal?: AbortSignal) => Promise<void>;
  onProgress?: (progress: EvaluateYieldSourcesProgress) => void | Promise<void>;
}

export type ResolvedYieldEntryWithYield = ResolvedYieldEntry & {
  yield: ResolvedYield;
  vaultQuote?: EvaluatedYieldSource;
};

export interface PreparedYieldEvaluation {
  resolvedCountByCoin: Map<string, number>;
  resolvedByCoin: Map<string, ResolvedYieldEntryWithYield[]>;
  /** Reference rate handed to the v8.43 re-base; null when that entry is not healthy. */
  usdBenchmarkRate: number | null;
}
