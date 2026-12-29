import { formatTvlOption, matchesYieldPeg, matchesYieldSearch } from "@/lib/yield-view-model-helpers";
import type { YieldRowFacet, YieldViewModelOptions } from "@/lib/yield-view-model-types";
import {
  DEFAULT_FILTERS,
  type YieldAttentionFilter,
  type YieldFilterOption,
  type YieldIncludeFundsFilter,
  type YieldPegFilter,
  type YieldTrendingFilter,
  type YieldViewModelFilters,
  type YieldWatchlistFilter,
} from "@/lib/yield-view-config";

// Thin compatibility re-export for sibling-owned `src/components/stablecoin-detail/yield-analysis-client.tsx`.
export { selectRowInvestmentWarningSignals } from "@/lib/yield-warning-signals";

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

function describeOption<T extends string>(
  options: ReadonlyArray<YieldFilterOption<T>>,
  value: T | string,
): string {
  return options.find((option) => option.value === value)?.label ?? String(value);
}

function normalizeTextParam(value: string | null | undefined): string {
  return (value ?? "").trim().slice(0, 80);
}

function parseNumberParam(value: string | null | undefined, max: number): number | null {
  if (value == null || value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) return null;
  return parsed;
}

function normalizeOption<T extends string>(
  value: string | null | undefined,
  options: ReadonlyArray<{ value: T }>,
  fallback: T,
): T {
  return value != null && options.some((option) => option.value === value) ? (value as T) : fallback;
}

function normalizeAllowed<T extends string>(
  value: string | null | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  return value != null && allowed.includes(value as T) ? (value as T) : fallback;
}

function serializeDefaultableString<T extends string>(value: T, defaultValue: T): string | null {
  return value === defaultValue ? null : value;
}

export interface YieldFilterAxisDescriptor<K extends keyof YieldViewModelFilters = keyof YieldViewModelFilters> {
  key: K;
  defaultValue: YieldViewModelFilters[K];
  parse: (raw: string | null | undefined, options: YieldViewModelOptions) => YieldViewModelFilters[K];
  serialize: (value: YieldViewModelFilters[K]) => string | null;
  matches: (facet: YieldRowFacet, filters: YieldViewModelFilters) => boolean;
  describeRelax: (filters: YieldViewModelFilters, options: YieldViewModelOptions) => string;
  describeActive?: (filters: YieldViewModelFilters, options: YieldViewModelOptions) => string;
}

function defineAxis<K extends keyof YieldViewModelFilters>(
  descriptor: YieldFilterAxisDescriptor<K>,
): YieldFilterAxisDescriptor<K> {
  return descriptor;
}

export const YIELD_FILTER_AXIS_REGISTRY: readonly YieldFilterAxisDescriptor[] = [
  defineAxis({
    key: "yieldType",
    defaultValue: DEFAULT_FILTERS.yieldType,
    parse: (raw, options) => normalizeOption(raw, options.yieldType, DEFAULT_FILTERS.yieldType),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.yieldType),
    matches: (facet, filters) => filters.yieldType === "all" || facet.row.yieldType === filters.yieldType,
    describeRelax: (filters, options) => `Drop type filter (${describeOption(options.yieldType, filters.yieldType)})`,
    describeActive: (filters, options) => `Type: ${describeOption(options.yieldType, filters.yieldType)}`,
  }),
  defineAxis({
    key: "warnings",
    defaultValue: DEFAULT_FILTERS.warnings,
    parse: (raw, options) => normalizeOption(raw, options.warnings, DEFAULT_FILTERS.warnings),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.warnings),
    matches: (facet, filters) => {
      if (filters.warnings === "hide") return !facet.hasWarning;
      if (filters.warnings === "only") return facet.hasWarning;
      return true;
    },
    describeRelax: (filters, options) => `Drop warnings filter (${describeOption(options.warnings, filters.warnings)})`,
    describeActive: (filters, options) => describeOption(options.warnings, filters.warnings),
  }),
  defineAxis({
    key: "watchlist",
    defaultValue: DEFAULT_FILTERS.watchlist,
    parse: (raw) => normalizeAllowed<YieldWatchlistFilter>(raw, ["all", "only"], DEFAULT_FILTERS.watchlist),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.watchlist),
    matches: (facet, filters) => filters.watchlist !== "only" || facet.inWatchlist,
    describeRelax: () => "Drop watchlist-only filter",
    describeActive: () => "Watching only",
  }),
  defineAxis({
    key: "attention",
    defaultValue: DEFAULT_FILTERS.attention,
    parse: (raw) => normalizeAllowed<YieldAttentionFilter>(raw, ["all", "watchlist"], DEFAULT_FILTERS.attention),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.attention),
    matches: (facet, filters) => filters.attention !== "watchlist" || facet.needsWatchlistAttention,
    describeRelax: () => "Drop watchlist-attention filter",
    describeActive: () => "Watching needs attention",
  }),
  defineAxis({
    key: "minSafety",
    defaultValue: DEFAULT_FILTERS.minSafety,
    parse: (raw) => parseNumberParam(raw, 100),
    serialize: (value) => (value === null ? null : String(value)),
    matches: (facet, filters) => filters.minSafety === null
      || (filters.includeFunds === "include" && isUngradedTokenizedFundFacet(facet))
      || (facet.row.safetyScore !== null && facet.row.safetyScore >= filters.minSafety),
    describeRelax: (filters) => `Drop ${filters.minSafety}+ safety floor`,
    describeActive: (filters, options) => describeOption(options.minSafety, String(filters.minSafety)),
  }),
  defineAxis({
    key: "minTvl",
    defaultValue: DEFAULT_FILTERS.minTvl,
    parse: (raw) => parseNumberParam(raw, Number.MAX_SAFE_INTEGER),
    serialize: (value) => (value === null ? null : String(value)),
    matches: (facet, filters) => filters.minTvl === null
      || (facet.row.sourceTvlUsd !== null && facet.row.sourceTvlUsd >= filters.minTvl),
    describeRelax: (filters) => `Drop ${formatTvlOption(filters.minTvl!)} TVL floor`,
    describeActive: (filters, options) => describeOption(options.minTvl, String(filters.minTvl)),
  }),
  defineAxis({
    key: "depth",
    defaultValue: DEFAULT_FILTERS.depth,
    parse: (raw, options) => normalizeOption(raw, options.depth, DEFAULT_FILTERS.depth),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.depth),
    matches: (facet, filters) => {
      if (filters.depth === "all") return true;
      if (filters.depth === "hide-thin") return facet.sourceDepthLens !== "thin";
      return facet.sourceDepthLens === filters.depth;
    },
    describeRelax: (filters, options) => `Drop depth filter (${describeOption(options.depth, filters.depth)})`,
    describeActive: (filters, options) => `Depth: ${describeOption(options.depth, filters.depth)}`,
  }),
  defineAxis({
    key: "sourceChanged",
    defaultValue: DEFAULT_FILTERS.sourceChanged,
    parse: (raw, options) => normalizeOption(raw, options.sourceChanged, DEFAULT_FILTERS.sourceChanged),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.sourceChanged),
    matches: (facet, filters) => {
      if (filters.sourceChanged === "only") return facet.sourceChanged;
      if (filters.sourceChanged === "none") return !facet.sourceChanged;
      return true;
    },
    describeRelax: (filters, options) => `Drop source-changed filter (${describeOption(options.sourceChanged, filters.sourceChanged)})`,
    describeActive: (filters, options) => describeOption(options.sourceChanged, filters.sourceChanged),
  }),
  defineAxis({
    key: "sourcePosture",
    defaultValue: DEFAULT_FILTERS.sourcePosture,
    parse: (raw, options) => normalizeOption(raw, options.sourcePosture, DEFAULT_FILTERS.sourcePosture),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.sourcePosture),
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
  }),
  defineAxis({
    key: "sourceConfidence",
    defaultValue: DEFAULT_FILTERS.sourceConfidence,
    parse: (raw, options) => normalizeOption(raw, options.sourceConfidence, DEFAULT_FILTERS.sourceConfidence),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.sourceConfidence),
    matches: (facet, filters) => filters.sourceConfidence === "all"
      || facet.confidenceTier === filters.sourceConfidence,
    describeRelax: (filters, options) => `Drop confidence filter (${describeOption(options.sourceConfidence, filters.sourceConfidence)})`,
    describeActive: (filters, options) => `Confidence: ${describeOption(options.sourceConfidence, filters.sourceConfidence)}`,
  }),
  defineAxis({
    key: "benchmark",
    defaultValue: DEFAULT_FILTERS.benchmark,
    parse: (raw, options) => normalizeOption(raw, options.benchmark, DEFAULT_FILTERS.benchmark),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.benchmark),
    matches: (facet, filters) => filters.benchmark === "all" || facet.benchmarkKey === filters.benchmark,
    describeRelax: (filters, options) => `Drop benchmark filter (${describeOption(options.benchmark, filters.benchmark)})`,
    describeActive: (filters, options) => `Benchmark: ${describeOption(options.benchmark, filters.benchmark)}`,
  }),
  defineAxis({
    key: "opportunity",
    defaultValue: DEFAULT_FILTERS.opportunity,
    parse: (raw, options) => normalizeOption(raw, options.opportunity, DEFAULT_FILTERS.opportunity),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.opportunity),
    matches: (facet, filters) => filters.opportunity === "all" || facet.opportunity === filters.opportunity,
    describeRelax: (filters, options) => `Drop opportunity filter (${describeOption(options.opportunity, filters.opportunity)})`,
    describeActive: (filters, options) => describeOption(options.opportunity, filters.opportunity),
  }),
  defineAxis({
    key: "peg",
    defaultValue: DEFAULT_FILTERS.peg,
    parse: (raw, options) => {
      if (raw == null) return DEFAULT_FILTERS.peg;
      const match = options.peg.some((option) => option.value === raw)
        || options.currencyTabs.some((option) => option.value === raw);
      return match ? (raw as YieldPegFilter) : DEFAULT_FILTERS.peg;
    },
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.peg),
    matches: (facet, filters) => matchesYieldPeg(facet.peg, filters.peg),
    describeRelax: (filters, options) => `Drop peg filter (${describeOption(options.peg, filters.peg)})`,
  }),
  defineAxis({
    key: "q",
    defaultValue: DEFAULT_FILTERS.q,
    parse: (raw) => normalizeTextParam(raw),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.q),
    matches: (facet, filters) => matchesYieldSearch(facet.row, filters.q, facet.consolidatedVariants),
    describeRelax: (filters) => `Clear search "${filters.q}"`,
  }),
  defineAxis({
    key: "trending",
    defaultValue: DEFAULT_FILTERS.trending,
    parse: (raw) => normalizeAllowed<YieldTrendingFilter>(raw, ["all", "rising"], DEFAULT_FILTERS.trending),
    serialize: (value) => serializeDefaultableString(value, DEFAULT_FILTERS.trending),
    matches: (facet, filters) => filters.trending !== "rising" || facet.isRising,
    describeRelax: () => "Drop trending filter",
  }),
  defineAxis({
    key: "includeFunds",
    defaultValue: DEFAULT_FILTERS.includeFunds,
    parse: (raw): YieldIncludeFundsFilter => (raw === "true" || raw === "include" ? "include" : DEFAULT_FILTERS.includeFunds),
    serialize: (value) => (value === "include" ? "true" : null),
    matches: (facet, filters) => filters.includeFunds === "include" || !facet.isTokenizedFund,
    describeRelax: () => "Exclude tokenized funds",
  }),
] as readonly YieldFilterAxisDescriptor[];
