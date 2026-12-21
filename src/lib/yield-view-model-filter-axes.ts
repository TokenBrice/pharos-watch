import { selectInvestmentWarningSignals } from "@shared/lib/yield-warning-signals";
import { formatTvlOption, matchesYieldPeg, matchesYieldSearch } from "@/lib/yield-view-model-helpers";
import type { YieldRowFacet, YieldViewModelOptions } from "@/lib/yield-view-model-types";
import {
  type YieldFilterOption,
  type YieldViewModelFilters,
} from "@/lib/yield-view-config";

/**
 * Policy 2.0 tokenized funds are not graded on the Safety Score scale. When a
 * viewer explicitly enables `includeFunds`, ungraded funds are exempt from
 * `minSafety` floors rather than compared against the default NR fallback (40).
 */
export function isUngradedTokenizedFundFacet(
  facet: Pick<YieldRowFacet, "isTokenizedFund" | "row">,
): boolean {
  return facet.isTokenizedFund && (
    facet.row.safetyGrade === null
    || facet.row.safetyGrade === "NR"
    || facet.row.provenance?.usedDefaultSafety === true
  );
}

/**
 * Investment warnings applicable to a yield row. Tokenized funds are
 * intentionally ungraded on Safety Score, so `safety-unrated` reflects policy
 * rather than an investment warning that hides them under `warnings=hide`.
 */
export function selectRowInvestmentWarningSignals(
  signals: readonly string[] | null | undefined,
  isTokenizedFund: boolean,
): string[] {
  const investment = selectInvestmentWarningSignals(signals);
  return isTokenizedFund
    ? investment.filter((signal) => signal !== "safety-unrated")
    : investment;
}

function describeOption<T extends string>(
  options: ReadonlyArray<YieldFilterOption<T>>,
  value: T | string,
): string {
  return options.find((option) => option.value === value)?.label ?? String(value);
}

export interface YieldFilterAxisDescriptor {
  key: keyof YieldViewModelFilters;
  matches: (facet: YieldRowFacet, filters: YieldViewModelFilters) => boolean;
  describeRelax: (filters: YieldViewModelFilters, options: YieldViewModelOptions) => string;
  describeActive?: (filters: YieldViewModelFilters, options: YieldViewModelOptions) => string;
}

export const YIELD_FILTER_AXIS_REGISTRY: readonly YieldFilterAxisDescriptor[] = [
  {
    key: "yieldType",
    matches: (facet, filters) => filters.yieldType === "all" || facet.row.yieldType === filters.yieldType,
    describeRelax: (filters, options) => `Drop type filter (${describeOption(options.yieldType, filters.yieldType)})`,
    describeActive: (filters, options) => `Type: ${describeOption(options.yieldType, filters.yieldType)}`,
  },
  {
    key: "warnings",
    matches: (facet, filters) => {
      if (filters.warnings === "hide") return !facet.hasWarning;
      if (filters.warnings === "only") return facet.hasWarning;
      return true;
    },
    describeRelax: (filters, options) => `Drop warnings filter (${describeOption(options.warnings, filters.warnings)})`,
    describeActive: (filters, options) => describeOption(options.warnings, filters.warnings),
  },
  {
    key: "watchlist",
    matches: (facet, filters) => filters.watchlist !== "only" || facet.inWatchlist,
    describeRelax: () => "Drop watchlist-only filter",
    describeActive: () => "Watching only",
  },
  {
    key: "attention",
    matches: (facet, filters) => filters.attention !== "watchlist" || facet.needsWatchlistAttention,
    describeRelax: () => "Drop watchlist-attention filter",
    describeActive: () => "Watching needs attention",
  },
  {
    key: "minSafety",
    matches: (facet, filters) => filters.minSafety === null
      || (filters.includeFunds === "include" && isUngradedTokenizedFundFacet(facet))
      || (facet.row.safetyScore !== null && facet.row.safetyScore >= filters.minSafety),
    describeRelax: (filters) => `Drop ${filters.minSafety}+ safety floor`,
    describeActive: (filters, options) => describeOption(options.minSafety, String(filters.minSafety)),
  },
  {
    key: "minTvl",
    matches: (facet, filters) => filters.minTvl === null
      || (facet.row.sourceTvlUsd !== null && facet.row.sourceTvlUsd >= filters.minTvl),
    describeRelax: (filters) => `Drop ${formatTvlOption(filters.minTvl!)} TVL floor`,
    describeActive: (filters, options) => describeOption(options.minTvl, String(filters.minTvl)),
  },
  {
    key: "depth",
    matches: (facet, filters) => {
      if (filters.depth === "all") return true;
      if (filters.depth === "hide-thin") return facet.sourceDepthLens !== "thin";
      return facet.sourceDepthLens === filters.depth;
    },
    describeRelax: (filters, options) => `Drop depth filter (${describeOption(options.depth, filters.depth)})`,
    describeActive: (filters, options) => `Depth: ${describeOption(options.depth, filters.depth)}`,
  },
  {
    key: "sourceChanged",
    matches: (facet, filters) => {
      if (filters.sourceChanged === "only") return facet.sourceChanged;
      if (filters.sourceChanged === "none") return !facet.sourceChanged;
      return true;
    },
    describeRelax: (filters, options) => `Drop source-changed filter (${describeOption(options.sourceChanged, filters.sourceChanged)})`,
    describeActive: (filters, options) => describeOption(options.sourceChanged, filters.sourceChanged),
  },
  {
    key: "sourcePosture",
    matches: (facet, filters) => {
      if (filters.sourcePosture === "all") return true;
      if (filters.sourcePosture === "clean") return facet.sourcePosture === "clean";
      if (filters.sourcePosture === "watch") {
        return facet.sourcePosture === "clean" || facet.sourcePosture === "watch";
      }
      if (filters.sourcePosture === "watch-only") return facet.sourcePosture === "watch";
      return facet.sourcePosture === "speculative";
    },
    describeRelax: (filters, options) => `Drop source posture filter (${describeOption(options.sourcePosture, filters.sourcePosture)})`,
    describeActive: (filters, options) => `Source: ${describeOption(options.sourcePosture, filters.sourcePosture)}`,
  },
  {
    key: "sourceConfidence",
    matches: (facet, filters) => filters.sourceConfidence === "all"
      || facet.confidenceTier === filters.sourceConfidence,
    describeRelax: (filters, options) => `Drop confidence filter (${describeOption(options.sourceConfidence, filters.sourceConfidence)})`,
    describeActive: (filters, options) => `Confidence: ${describeOption(options.sourceConfidence, filters.sourceConfidence)}`,
  },
  {
    key: "benchmark",
    matches: (facet, filters) => filters.benchmark === "all" || facet.benchmarkKey === filters.benchmark,
    describeRelax: (filters, options) => `Drop benchmark filter (${describeOption(options.benchmark, filters.benchmark)})`,
    describeActive: (filters, options) => `Benchmark: ${describeOption(options.benchmark, filters.benchmark)}`,
  },
  {
    key: "opportunity",
    matches: (facet, filters) => filters.opportunity === "all" || facet.opportunity === filters.opportunity,
    describeRelax: (filters, options) => `Drop opportunity filter (${describeOption(options.opportunity, filters.opportunity)})`,
    describeActive: (filters, options) => describeOption(options.opportunity, filters.opportunity),
  },
  {
    key: "peg",
    matches: (facet, filters) => matchesYieldPeg(facet.peg, filters.peg),
    describeRelax: (filters, options) => `Drop peg filter (${describeOption(options.peg, filters.peg)})`,
  },
  {
    key: "q",
    matches: (facet, filters) => matchesYieldSearch(facet.row, filters.q, facet.consolidatedVariants),
    describeRelax: (filters) => `Clear search "${filters.q}"`,
  },
  {
    key: "trending",
    matches: (facet, filters) => filters.trending !== "rising" || facet.isRising,
    describeRelax: () => "Drop trending filter",
  },
  {
    key: "includeFunds",
    matches: (facet, filters) => filters.includeFunds === "include" || !facet.isTokenizedFund,
    describeRelax: () => "Exclude tokenized funds",
  },
];
