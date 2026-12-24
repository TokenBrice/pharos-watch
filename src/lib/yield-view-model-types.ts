import type { YieldRiskBudgetKey } from "@shared/lib/classification";
import type { CoinState } from "@shared/lib/coin-state";
import type { YieldSourceDepthLens, YieldSourcePosture } from "@/lib/yield-source-risk";
import type {
  YieldAttentionFilter,
  YieldBenchmarkFilter,
  YieldDepthFilter,
  YieldFilterOption,
  YieldIncludeFundsFilter,
  YieldOpportunityFilter,
  YieldPegFilter,
  YieldPresetKey,
  YieldSourceChangedFilter,
  YieldSourceConfidenceFilter,
  YieldSourcePostureFilter,
  YieldViewModelFilters,
  YieldViewModelUrlParams,
  YieldWarningsFilter,
  YieldWatchlistFilter,
} from "@/lib/yield-view-config";
import type {
  PegCurrency,
} from "@shared/types/core";
import type {
  YieldBenchmarkKey,
  YieldType,
} from "@shared/types/yield-vocabulary";
import type {
  YieldBenchmarkMeta,
  YieldBenchmarkRegistry,
  YieldRanking,
} from "@shared/types/yield";
import type { YieldWorkbenchRanking } from "@/lib/yield-row-types";

export type { YieldAttentionFilter, YieldBenchmarkFilter, YieldDepthFilter, YieldFilterOption, YieldIncludeFundsFilter, YieldOpportunityFilter, YieldPegFilter, YieldSourceChangedFilter, YieldSourceConfidenceFilter, YieldSourcePostureFilter, YieldViewModelFilters, YieldViewModelUrlParams, YieldWarningsFilter, YieldWatchlistFilter };

export interface YieldViewModelOptions {
  peg: YieldFilterOption<YieldPegFilter>[];
  currencyTabs: YieldFilterOption<YieldPegFilter>[];
  yieldType: YieldFilterOption<YieldType | "all">[];
  warnings: YieldFilterOption<YieldWarningsFilter>[];
  minSafety: YieldFilterOption[];
  minTvl: YieldFilterOption[];
  sourceConfidence: YieldFilterOption<YieldSourceConfidenceFilter>[];
  benchmark: YieldFilterOption<YieldBenchmarkFilter>[];
  opportunity: YieldFilterOption<YieldOpportunityFilter>[];
  depth: YieldFilterOption<YieldDepthFilter>[];
  sourceChanged: YieldFilterOption<YieldSourceChangedFilter>[];
  sourcePosture: YieldFilterOption<YieldSourcePostureFilter>[];
  watchlist: YieldFilterOption<YieldWatchlistFilter>[];
  attention: YieldFilterOption<YieldAttentionFilter>[];
  includeFunds: YieldFilterOption<YieldIncludeFundsFilter>[];
}

export type { YieldPresetKey };

export interface YieldPresetState {
  key: YieldPresetKey;
  label: string;
  description: string;
  count: number;
  active: boolean;
  overrides: Partial<YieldViewModelFilters>;
}

export type { YieldRiskBudgetKey };

export interface YieldRiskBudgetStop {
  key: YieldRiskBudgetKey;
  label: string;
  description: string;
  count: number;
  active: boolean;
  overrides: Partial<YieldViewModelFilters>;
}

export interface YieldRiskBudgetState {
  matching: YieldRiskBudgetKey | null;
  stops: YieldRiskBudgetStop[];
}

export interface YieldEmptyStateSuggestion {
  /** A filter axis, `risk` to lift the whole risk band, or `risk+includeFunds` to also admit funds. */
  filterKey: keyof YieldViewModelFilters | "risk" | "risk+includeFunds";
  targetValue: string | null;
  gain: number;
  label: string;
}

export interface YieldCohortPercentile {
  value: number | null;
  cohortSize: number;
  cohortKey: string;
}

export interface YieldConsolidatedVariant {
  id: string;
  symbol: string;
  name: string;
}

export type YieldViewModelRow = YieldWorkbenchRanking & {
  isTokenizedFund?: boolean;
  peg: PegCurrency | null;
  viewRank: number;
  rankLabel: string;
  opportunity: Exclude<YieldOpportunityFilter, "all">;
  sourceTvlBasis?: YieldRanking["sourceTvlBasis"];
  sourceDepthLens: YieldSourceDepthLens;
  sourcePosture: YieldSourcePosture;
  cohortPercentile: YieldCohortPercentile | null;
  /** The coin's and its linked venue's exceptional states, highest first (`resolveYieldRowCoinStates`); absent when none are known. */
  coinStates?: readonly CoinState[];
  /** Tracked variant rows representing the same yield source, consolidated under this parent row. */
  consolidatedVariants?: readonly YieldConsolidatedVariant[];
};

export interface YieldRowFacet {
  row: YieldWorkbenchRanking;
  isTokenizedFund: boolean;
  peg: PegCurrency | null;
  benchmarkKey: YieldBenchmarkKey;
  opportunity: Exclude<YieldOpportunityFilter, "all">;
  sourceDepthLens: YieldSourceDepthLens;
  sourcePosture: YieldSourcePosture;
  confidenceTier: Exclude<YieldSourceConfidenceFilter, "all"> | null;
  hasWarning: boolean;
  sourceChanged: boolean;
  isRising: boolean;
  inWatchlist: boolean;
  needsWatchlistAttention: boolean;
  coinStates: readonly CoinState[];
  consolidatedVariants: readonly YieldConsolidatedVariant[];
}

/**
 * The scatter's benchmark frame projection (see `buildYieldStats`) — the only
 * stats the views consume; row-level tiles derive from the rows themselves.
 */
export interface YieldViewModelStats {
  referenceBenchmark: YieldBenchmarkMeta | null;
  hasMixedBenchmarks: boolean;
  usesDefaultBenchmarkFrame: boolean;
  sharedBenchmarkKey: YieldBenchmarkKey | null;
}

export interface YieldViewModel {
  filters: YieldViewModelFilters;
  options: YieldViewModelOptions;
  normalizedParams: Record<keyof YieldViewModelUrlParams, string | null>;
  invalidParamKeys: Array<keyof YieldViewModelUrlParams>;
  totalRows: number;
  visibleRows: YieldViewModelRow[];
  emptyState: {
    isEmpty: boolean;
    title: string;
    description: string;
    suggestions: YieldEmptyStateSuggestion[];
  };
  comparisonLabel: string;
  stats: YieldViewModelStats;
  presets: YieldPresetState[];
  matchingPreset: YieldPresetKey | null;
  riskBudget: YieldRiskBudgetState;
}

export interface BuildYieldViewModelOptions {
  benchmarks?: YieldBenchmarkRegistry | null;
  fallbackBenchmark?: YieldBenchmarkMeta | null;
  watchlistIds?: ReadonlySet<string> | null;
}

export interface YieldActiveFilterSummary {
  key: string;
  label: string;
}
