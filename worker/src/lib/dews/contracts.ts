import type { PegRateSource } from "@shared/lib/peg-rates";
import type { StablecoinData } from "@shared/types/supply";
import type { MintBurnValuationCompleteness } from "@shared/types/mint-burn";
import type { YieldRankChangeAttribution, YieldSourceRisk } from "@shared/types/yield";
import type { DEWSResult } from "../dews";
import type { DexAggregateClockReason } from "../depeg-trust-policy";
import type { ReferenceAdmissionInput } from "@shared/lib/reference-admission";
import type { DEWSInput, DewsReferenceDivergence } from "./types";

export interface SourceFailure {
  source: string;
  reason: string;
}

export interface StablecoinsDependencyDiagnostics {
  generationId: string | null;
  updatedAt: number | null;
  ageSeconds: number | null;
  freshnessBudgetSec: number;
  reason: string | null;
}

export type PersistedJsonDecodeReason = "missing" | "json-parse-failed" | "invalid-shape" | DexAggregateClockReason;

export interface MalformedPersistedInput {
  source: string;
  context: string;
  stablecoinId: string;
  updatedAt: number | null;
  reason: PersistedJsonDecodeReason;
  degradesRun: boolean;
}

export interface DexLiquidityRow {
  stablecoin_id: string;
  weighted_balance_ratio: number | null;
  avg_pool_stress: number | null;
  top_pools_json: string | null;
  liquidity_score: number | null;
  total_tvl_usd: number | null;
  volume_availability_json?: string | null;
  updated_at: number | null;
  methodology_version: string | null;
}

export interface DexLiquidityDependencyDiagnostics {
  totalRows: number;
  freshRows: number;
  staleRows: number;
  freshnessAgeSec: number | null;
  staleThresholdSec: number;
  latestGenerationId: string | null;
  latestGenerationState: string | null;
  latestGenerationStartedAt: number | null;
  latestGenerationPublishedAt: number | null;
  latestGenerationFailedAt: number | null;
  latestGenerationFailureReason: string | null;
  latestPublishedGenerationId: string | null;
  latestPublishedAt: number | null;
  latestPublishedAgeSec: number | null;
  diagnosticsError?: string;
}

export interface LiquidityHistorySnapshot {
  score: number | null;
  tvl: number | null;
  tvlDelta7dUnavailableReason?: DEWSInput["tvlDelta7dUnavailableReason"];
  date: number | null;
}

export interface DexPriceSnapshot {
  dexPriceUsd: number;
  /** True when hydrated only via `displayAggregateObservedAt` (lineage-overlapping/unproven for venue spread). */
  displayOnly?: boolean;
  independentPrices?: number[];
  aggregateFamilies?: readonly string[];
  independentQuotes?: readonly { price: number; observedAtSec: number }[];
  sourceTotalTvl: number;
  updatedAt: number;
}

export interface MintBurnSnapshot {
  /** Independently proven canonical leg of a partially/fully isolated coin; stress-only. */
  isolated?: boolean;
  scope?: DEWSInput["flowScope"];
  chainIds?: DEWSInput["flowChainIds"];
  epochIssue?: DEWSInput["flowEpochIssue"];
  /** Known-valuation subtotals (see `mint_burn_hourly`). */
  burn24h: number;
  mint24h: number;
  burnBaseline: number;
  mintBaseline: number;
  /** Proven baseline days, including quiet days, in the admitted 30-day scan window. */
  baselineDays: number;
  /** Valuation of the 24h window; both sides feed the flow signal. */
  valuation24h: MintBurnValuationCompleteness;
  /** Burn-side valuation of the 30-day window behind `burnBaseline`. */
  burnBaselineValuation: MintBurnValuationCompleteness;
}

export type BlacklistCountByStablecoinId = Map<string, { count24h: number; count7d: number }>;

export type DewsComputedRow = DEWSResult & {
  stablecoinId: string;
};

export interface DexLiquidityHydration {
  dexLiqRows: { results: DexLiquidityRow[] };
  dexLiqMap: Map<string, DexLiquidityRow>;
  dexLiqAgeSecById: Map<string, number>;
  dexLiqStaleIds: Set<string>;
  freshCount: number;
  staleCount: number;
  totalRows: number;
  freshnessAgeSec: number | null;
  dependencyDiagnostics: DexLiquidityDependencyDiagnostics;
}

export interface DexPriceHydration {
  dexPriceMap: Map<string, DexPriceSnapshot>;
  dexPriceAgeSecById: Map<string, number>;
  dexPriceStaleIds: Set<string>;
  trustedCount: number;
  /**
   * Null when the underlying load failed; the orchestrator omits the
   * `dexPricesStaleRows` coverage key in that case to preserve the legacy
   * source-coverage shape.
   */
  staleCount: number | null;
}

export interface DexLiquidityHistoryHydration {
  liqHist7dMap: Map<string, LiquidityHistorySnapshot>;
  liqHistRowsRead: number;
}

export interface BlacklistHydration {
  blacklistCounts: BlacklistCountByStablecoinId;
  blacklistSourceOk: boolean;
  /** Oldest successful deployment scan, or null if any deployment lacks proof. */
  scanAgeSecById: Map<string, number | null>;
  rowsRead: number;
}

export interface PreviousStressSignalsHydration {
  prevSignals: Map<string, { signals: Record<string, { value: number; available?: boolean }>; computedAt: number; ageSec: number }>;
  referenceDivergenceById?: Map<string, DewsReferenceDivergence>;
  prevSignalStaleIds: Set<string>;
  /** True when the accepted-generation pointer itself was unreadable or invalid. */
  generationUnavailable: boolean;
  rowsRead: number;
}

export interface MintBurnHydration {
  mintBurnMap: Map<string, MintBurnSnapshot>;
  mintBurnAgeSecById: Map<string, number>;
  mintBurnStaleIds: Set<string>;
  freshCount: number;
  staleCount: number;
  freshnessAgeSec: number | null;
  rowsRead: number;
}

export interface YieldWarningsHydration {
  yieldWarnings: Map<string, string[]>;
  rowsRead: number;
}

export interface YieldRankingsHydration {
  yieldSourceRisk: Map<string, YieldSourceRisk>;
  overdueSourceIds?: Set<string>;
  yieldRankChangeAttribution: Map<string, YieldRankChangeAttribution>;
  /** Age of the admitted rankings generation; null when none was admitted. */
  yieldRankingsAgeSec: number | null;
  /** True when the admitted generation is a retained last-good one past the producer budget. */
  yieldRankingsRetained: boolean;
  dependencyDiagnostics: StablecoinsDependencyDiagnostics;
}

export interface LatestPsiHydration {
  latestPsiScore: number | null;
  dependencyDiagnostics: StablecoinsDependencyDiagnostics;
}

export interface DewsSourceState {
  references?: ReadonlyMap<string, DewsReferenceEvidence>;
  legacyFxReferenceIds?: ReadonlySet<string>;
  /** Null records a failed history read, while a missing entry means no native checkpoints. */
  nativeHistory?: ReadonlyMap<string, { day?: number | null; week?: number | null }> | null;
  dexLiquidity: DexLiquidityHydration;
  dexPrices: DexPriceHydration;
  liquidityHistory: DexLiquidityHistoryHydration;
  blacklist: BlacklistHydration;
  previousSignals: PreviousStressSignalsHydration;
  mintBurn: MintBurnHydration;
  yieldWarnings: YieldWarningsHydration;
  yieldRankings: YieldRankingsHydration;
  psi: LatestPsiHydration;
  sourceCoverage: Record<string, number>;
  dependencyDiagnostics: {
    dexLiquidity: DexLiquidityDependencyDiagnostics;
    psi: StablecoinsDependencyDiagnostics;
    yieldRankings: StablecoinsDependencyDiagnostics;
  };
}

type ReferenceEvidence<T extends ReferenceAdmissionInput> = Omit<T, "rawDeviationBps" | "quoteObservedAtSec" | "decisionAtSec">;
export type DewsReferenceEvidence = { usdPerUnit: number } & (
  ReferenceEvidence<Extract<ReferenceAdmissionInput, { kind: "fx" | "fallback" }>>
  | ReferenceEvidence<Extract<ReferenceAdmissionInput, { kind: "median" }>>
);

export interface DewsScoringState {
  assetById: Map<string, StablecoinData>;
  /** Evaluation clock for per-leg admission and reference sessions. */
  nowSec?: number;
  pegRates: Record<string, number>;
  pegRateSources?: Record<string, PegRateSource>;
  pegRateContributorCounts?: Record<string, number>;
  sourceState: DewsSourceState;
}

export interface DewsScoringResult {
  results: DewsComputedRow[];
  liqHistCoverageCount: number;
  insufficientDataCount: number;
  noCurrentSupplyIds: string[];
}
