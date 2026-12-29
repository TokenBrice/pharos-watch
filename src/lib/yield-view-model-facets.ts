import { EXTERNAL_OPPORTUNITY_YIELD_TYPES, isCoinSupplyTvlSource } from "@shared/lib/yield-opportunity-risk";
import { getYieldRankingBenchmarkKey } from "@/lib/yield-benchmark";
import {
  YIELD_FILTER_AXIS_REGISTRY,
  isUngradedTokenizedFundFacet,
} from "@/lib/yield-view-model-filter-axes";
import { selectRowInvestmentWarningSignals } from "@/lib/yield-warning-signals";
import { formatTvlOption } from "@/lib/yield-view-model-helpers";
import type {
  YieldCohortPercentile,
  YieldConsolidatedVariant,
  YieldRowFacet,
  YieldViewModelOptions,
  YieldViewModelRow,
} from "@/lib/yield-view-model-types";
import {
  BENCHMARK_ORDER,
  CURRENCY_TAB_AUD_CAD_PEGS,
  CURRENCY_TAB_ENUMERATED_PEGS,
  CURRENCY_TAB_PEGS,
  HIDDEN_INDIVIDUAL_YIELD_PEG_FILTERS,
  MIN_SAFETY_OPTIONS,
  MIN_TVL_OPTIONS,
  SOURCE_CONFIDENCE_ORDER,
  YIELD_RISK_BUDGET_SPECS,
  compareYieldPegs,
  filtersMatchRiskBudget,
  getYieldPegLabel,
  type YieldOpportunityFilter,
  type YieldPegFilter,
  type YieldSourceConfidenceFilter,
  type YieldViewModelFilters,
  type YieldFilterOption,
} from "@/lib/yield-view-config";
import {
  YIELD_SOURCE_CONFIDENCE_DEFINITIONS,
  YIELD_SOURCE_DEPTH_DEFINITIONS,
  YIELD_SOURCE_POSTURE_DEFINITIONS,
  classifyYieldSourceDepth,
  classifyYieldSourcePosture,
  type YieldSourceDepthLens,
  type YieldSourcePosture,
} from "@/lib/yield-source-risk";
import { YIELD_TYPE_LABELS } from "@shared/lib/classification";
import { gradeRange } from "@shared/lib/report-card-core";
import { CLIENT_TRACKED_META_BY_ID as TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { isTokenizedFundListingClass } from "@shared/lib/stablecoins/listing-class";
import type { PegCurrency } from "@shared/types/core";
import type { YieldBenchmarkKey, YieldType } from "@shared/types/yield-vocabulary";
import type { YieldWorkbenchRanking } from "@/lib/yield-row-types";
import { getYieldWorkbenchSourceRole } from "@/lib/yield-workbench-row";
import { COIN_STATE_KIND_VALUES, type CoinState } from "@shared/lib/coin-state";

function getYieldRankingPeg(rankingId: string): PegCurrency | null {
  return TRACKED_META_BY_ID.get(rankingId)?.flags.pegCurrency ?? null;
}

function getOpportunity(row: YieldWorkbenchRanking): Exclude<YieldOpportunityFilter, "all"> {
  return EXTERNAL_OPPORTUNITY_YIELD_TYPES.has(row.yieldType) ? "lending-opportunity" : "holder-yield";
}

function getSourceDepthLens(row: YieldWorkbenchRanking): YieldSourceDepthLens {
  return classifyYieldSourceDepth({ sourceRisk: row.sourceRisk, sourceTvlUsd: row.sourceTvlUsd });
}

function getSourcePosture(row: YieldWorkbenchRanking, sourceDepthLens: YieldSourceDepthLens): YieldSourcePosture {
  return classifyYieldSourcePosture({
    sourceRisk: row.sourceRisk,
    sourceTvlUsd: row.sourceTvlUsd,
    sourceDepthLens,
    yieldType: row.yieldType,
    sourceRole: getYieldWorkbenchSourceRole(row),
    sourceChanged: row.provenance?.sourceSwitch ?? false,
    sourceFreshness: row.provenance?.sourceFreshness,
    warningSignals: row.warningSignals,
  });
}

const LINKED_VARIANT_SOURCE_PREFIX = "linked-variant:";
const AGGREGATOR_DOMAINS = new Set(["defillama.com", "llama.fi"]);
const SAVINGS_PASSTHROUGH_APY_TOLERANCE_PP = 0.5;
const SAME_VENUE_VARIANT_APY_TOLERANCE_PP = 0.25;
const MIN_SOURCE_LABEL_MATCH_LENGTH = 8;

export interface ConsolidatedYieldRow {
  row: YieldWorkbenchRanking;
  consolidatedVariants: readonly YieldConsolidatedVariant[];
}

function extractLinkedVariantChildId(sourceKey: string | null | undefined): string | null {
  if (!sourceKey?.startsWith(LINKED_VARIANT_SOURCE_PREFIX)) return null;
  const childId = sourceKey.slice(LINKED_VARIANT_SOURCE_PREFIX.length).split(":", 1)[0];
  return childId || null;
}

function extractRegistrableDomain(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    const parts = host.split(".").filter(Boolean);
    const domain = parts.length >= 2 ? parts.slice(-2).join(".") : host;
    if (!domain || AGGREGATOR_DOMAINS.has(domain)) return null;
    return domain;
  } catch {
    return null;
  }
}

function sharesYieldVenue(parent: YieldWorkbenchRanking, child: YieldWorkbenchRanking): boolean {
  const parentDomain = extractRegistrableDomain(parent.yieldSourceUrl);
  const childDomain = extractRegistrableDomain(child.yieldSourceUrl);
  if (parentDomain && childDomain) return parentDomain === childDomain;

  const parentSource = parent.yieldSource.trim().toLowerCase();
  const childSource = child.yieldSource.trim().toLowerCase();
  return (
    parentSource.length >= MIN_SOURCE_LABEL_MATCH_LENGTH &&
    childSource.length >= MIN_SOURCE_LABEL_MATCH_LENGTH &&
    (childSource.includes(parentSource) || parentSource.includes(childSource))
  );
}

function hasMatchingApy30d(
  parent: YieldWorkbenchRanking,
  child: YieldWorkbenchRanking,
  tolerancePp: number,
): boolean {
  return (
    Number.isFinite(parent.apy30d) &&
    Number.isFinite(child.apy30d) &&
    Math.abs(parent.apy30d - child.apy30d) <= tolerancePp
  );
}

/**
 * Consolidates tracked `variantOf` child rows into their parent coin row on
 * leaderboard surfaces when the parent row already represents the same yield
 * source:
 * 1. Direct `linked-variant:<childId>:…` projection on the parent.
 * 2. Sibling `savings-passthrough` variant sharing the same issuer venue and
 *    savings rate as a `savings-passthrough` linked-variant already selected by
 *    the parent (e.g. srUSD alongside rUSD's wsrUSD selection).
 * 3. Non-linked same-venue match where the parent already publishes the same
 *    yield venue and 30d APY (e.g. ZCHF's Frankencoin Savings + svZCHF, USDO +
 *    cUSDO, or an unambiguous 1:1 vault match like EURCV + steakEURCV).
 */
export function consolidateYieldVariantRows(
  rows: readonly YieldWorkbenchRanking[],
): ConsolidatedYieldRow[] {
  const rowsById = new Map<string, YieldWorkbenchRanking>();
  for (const row of rows) {
    if (!rowsById.has(row.id)) rowsById.set(row.id, row);
  }

  // Count ranked variants per (parentId, domain) so non-savings strategy vaults
  // only consolidate on a non-linked parent match when the venue is unambiguous.
  const variantCountByParentDomain = new Map<string, number>();
  for (const row of rows) {
    const meta = TRACKED_META_BY_ID.get(row.id);
    if (!meta?.variantOf) continue;
    const domain = extractRegistrableDomain(row.yieldSourceUrl);
    if (!domain) continue;
    const key = `${meta.variantOf}::${domain}`;
    variantCountByParentDomain.set(key, (variantCountByParentDomain.get(key) ?? 0) + 1);
  }

  const consolidatedChildIds = new Set<string>();
  const variantsByParentId = new Map<string, YieldConsolidatedVariant[]>();

  for (const child of rows) {
    const childMeta = TRACKED_META_BY_ID.get(child.id);
    if (!childMeta?.variantOf) continue;
    const parent = rowsById.get(childMeta.variantOf);
    if (!parent || parent.id === child.id) continue;

    const parentLinkedChildId = extractLinkedVariantChildId(parent.provenance?.sourceKey);
    let matchesParentSource = false;

    if (parentLinkedChildId === child.id) {
      matchesParentSource = true;
    } else if (childMeta.variantKind === "savings-passthrough") {
      if (parentLinkedChildId !== null) {
        const linkedSiblingMeta = TRACKED_META_BY_ID.get(parentLinkedChildId);
        if (
          linkedSiblingMeta?.variantOf === parent.id &&
          linkedSiblingMeta.variantKind === "savings-passthrough" &&
          sharesYieldVenue(parent, child) &&
          hasMatchingApy30d(parent, child, SAVINGS_PASSTHROUGH_APY_TOLERANCE_PP)
        ) {
          matchesParentSource = true;
        }
      } else if (
        sharesYieldVenue(parent, child) &&
        hasMatchingApy30d(parent, child, SAVINGS_PASSTHROUGH_APY_TOLERANCE_PP)
      ) {
        matchesParentSource = true;
      }
    } else if (parentLinkedChildId === null) {
      const parentDomain = extractRegistrableDomain(parent.yieldSourceUrl);
      const childDomain = extractRegistrableDomain(child.yieldSourceUrl);
      const isSoleVariantOnDomain =
        parentDomain !== null &&
        parentDomain === childDomain &&
        variantCountByParentDomain.get(`${parent.id}::${parentDomain}`) === 1;
      if (
        isSoleVariantOnDomain &&
        hasMatchingApy30d(parent, child, SAME_VENUE_VARIANT_APY_TOLERANCE_PP)
      ) {
        matchesParentSource = true;
      }
    }

    if (!matchesParentSource) continue;
    consolidatedChildIds.add(child.id);
    const list = variantsByParentId.get(parent.id);
    const variant: YieldConsolidatedVariant = { id: child.id, symbol: child.symbol, name: child.name };
    if (list) list.push(variant);
    else variantsByParentId.set(parent.id, [variant]);
  }

  return rows
    .filter((row) => !consolidatedChildIds.has(row.id))
    .map((row) => ({
      row,
      consolidatedVariants: variantsByParentId.get(row.id) ?? [],
    }));
}

/**
 * Every state but a DEWS band keeps a row out of "Best-paid risk in view" and
 * the warning-free risk bands (lifecycle, critical, depeg, paused, deadline); a
 * DEWS band is a precursor the row still shows, not a disqualifier.
 */
export function isYieldBlockingCoinState(state: CoinState): boolean {
  return state.kind !== "dews";
}

/**
 * A yield row's exceptional states (`resolveCoinStates` via `useCoinStates`):
 * its own coin's, plus every state but a DEWS band or pre-launch of the
 * tracked variant its selected source deposits into (`linked-variant:<venueId>:…`)
 * or any same-source variant consolidated under it, carrying that venue's
 * symbol (`venue`). Highest precedence first, one state per kind.
 */
function resolveYieldRowCoinStates(
  row: Pick<YieldWorkbenchRanking, "id" | "provenance">,
  statesById: ReadonlyMap<string, readonly CoinState[]> | null | undefined,
  consolidatedVariants: readonly YieldConsolidatedVariant[] = [],
): readonly CoinState[] {
  if (!statesById) return [];
  const own = statesById.get(row.id) ?? [];
  const venueIds = new Set<string>();
  const linkedVenueId = extractLinkedVariantChildId(row.provenance?.sourceKey);
  if (linkedVenueId && linkedVenueId !== row.id) venueIds.add(linkedVenueId);
  for (const variant of consolidatedVariants) {
    if (variant.id !== row.id) venueIds.add(variant.id);
  }
  if (venueIds.size === 0) return own;

  const seenKinds = new Set(own.map((state) => state.kind));
  const venueStates: CoinState[] = [];
  for (const venueId of venueIds) {
    const venueSymbol = TRACKED_META_BY_ID.get(venueId)?.symbol ?? venueId;
    for (const state of statesById.get(venueId) ?? []) {
      if (state.kind === "dews" || state.kind === "pre-launch" || seenKinds.has(state.kind)) continue;
      seenKinds.add(state.kind);
      venueStates.push({ ...state, venue: venueSymbol });
    }
  }
  if (venueStates.length === 0) return own;
  return [...own, ...venueStates].sort(
    (left, right) => COIN_STATE_KIND_VALUES.indexOf(left.kind) - COIN_STATE_KIND_VALUES.indexOf(right.kind),
  );
}

function buildYieldRowFacet(
  row: YieldWorkbenchRanking,
  watchlistIds: ReadonlySet<string> | null,
  statesById: ReadonlyMap<string, readonly CoinState[]> | null,
  consolidatedVariants: readonly YieldConsolidatedVariant[] = [],
): YieldRowFacet {
  const sourceDepthLens = getSourceDepthLens(row);
  const inWatchlist = Boolean(watchlistIds && (watchlistIds.has(row.id) || consolidatedVariants.some(({ id }) => watchlistIds.has(id))));
  const sourceChanged = row.provenance?.sourceSwitch === true;
  const coinStates = resolveYieldRowCoinStates(row, statesById, consolidatedVariants);
  const meta = TRACKED_META_BY_ID.get(row.id);
  const isTokenizedFund = isTokenizedFundListingClass(meta?.listingClass);
  // A blocking coin or venue state is a warning too, so every warnings-hidden
  // risk band (the landing band included) and watchlist attention read it.
  const hasWarning = selectRowInvestmentWarningSignals(row.warningSignals, isTokenizedFund).length > 0
    || coinStates.some(isYieldBlockingCoinState);
  const observations = row.sourceRisk?.observationCount30d;
  return {
    row,
    isTokenizedFund,
    peg: meta?.flags.pegCurrency ?? getYieldRankingPeg(row.id),
    benchmarkKey: getYieldRankingBenchmarkKey(row),
    opportunity: getOpportunity(row),
    sourceDepthLens,
    sourcePosture: getSourcePosture(row, sourceDepthLens),
    confidenceTier: row.provenance?.confidenceTier ?? null,
    hasWarning,
    sourceChanged,
    isRising: row.currentApy > row.apy30d && observations != null && observations >= 7,
    inWatchlist,
    needsWatchlistAttention: inWatchlist && (hasWarning || sourceChanged),
    coinStates,
    consolidatedVariants,
  };
}

export function buildYieldRowFacets(
  entries: readonly ConsolidatedYieldRow[],
  watchlistIds: ReadonlySet<string> | null,
  statesById: ReadonlyMap<string, readonly CoinState[]> | null = null,
): YieldRowFacet[] {
  return entries.map(({ row, consolidatedVariants }) =>
    buildYieldRowFacet(row, watchlistIds, statesById, consolidatedVariants),
  );
}

function countPegs(facets: readonly YieldRowFacet[]): Map<PegCurrency, number> {
  const counts = new Map<PegCurrency, number>();
  for (const facet of facets) {
    if (facet.peg) counts.set(facet.peg, (counts.get(facet.peg) ?? 0) + 1);
  }
  return counts;
}

function buildPegOptions(facets: readonly YieldRowFacet[]): YieldFilterOption<YieldPegFilter>[] {
  const counts = countPegs(facets);
  const pegs = Array.from(counts.keys()).sort(compareYieldPegs);
  const nonUsdCount = pegs.reduce((sum, peg) => sum + (peg !== "USD" ? (counts.get(peg) ?? 0) : 0), 0);
  const options: YieldFilterOption<YieldPegFilter>[] = [{ value: "all", label: "All", count: facets.length }];
  if (nonUsdCount > 0) options.push({ value: "non-usd", label: "Non-USD", count: nonUsdCount });
  if (counts.has("USD")) options.push({ value: "USD", label: "USD", count: counts.get("USD") ?? 0 });
  for (const peg of pegs) {
    if (peg === "USD" || HIDDEN_INDIVIDUAL_YIELD_PEG_FILTERS.has(peg)) continue;
    options.push({ value: peg, label: getYieldPegLabel(peg), count: counts.get(peg) ?? 0 });
  }
  return options;
}

function buildCurrencyTabOptions(facets: readonly YieldRowFacet[]): YieldFilterOption<YieldPegFilter>[] {
  const counts = countPegs(facets);
  const options: YieldFilterOption<YieldPegFilter>[] = [{ value: "all", label: "All", count: facets.length }];
  for (const peg of CURRENCY_TAB_PEGS) {
    const count = counts.get(peg) ?? 0;
    if (count > 0) options.push({ value: peg, label: getYieldPegLabel(peg), count });
  }
  const audCadCount = CURRENCY_TAB_AUD_CAD_PEGS.reduce((sum, peg) => sum + (counts.get(peg) ?? 0), 0);
  if (audCadCount > 0) options.push({ value: "aud-cad", label: "AUD/CAD", count: audCadCount });
  let otherCount = 0;
  for (const [peg, count] of counts) {
    if (!CURRENCY_TAB_ENUMERATED_PEGS.has(peg)) otherCount += count;
  }
  if (otherCount > 0) options.push({ value: "other", label: "Other", count: otherCount });
  return options;
}

export function buildYieldOptions(facets: readonly YieldRowFacet[], totalFundCount?: number): YieldViewModelOptions {
  const yieldTypeCounts = new Map<YieldType, number>();
  const confidenceCounts = new Map<Exclude<YieldSourceConfidenceFilter, "all">, number>();
  const benchmarkCounts = new Map<YieldBenchmarkKey, number>();
  const depthCounts = new Map<YieldSourceDepthLens, number>();
  const postureCounts = new Map<YieldSourcePosture, number>();
  const safetyCounts = new Map<number, number>();
  const tvlCounts = new Map<number, number>();
  let warningCount = 0;
  let holderYieldCount = 0;
  let lendingOpportunityCount = 0;
  let sourceChangedCount = 0;
  let watchlistCount = 0;
  let watchlistAttentionCount = 0;
  let localFundCount = 0;

  for (const facet of facets) {
    const { row } = facet;
    if (facet.isTokenizedFund) localFundCount += 1;
    yieldTypeCounts.set(row.yieldType, (yieldTypeCounts.get(row.yieldType) ?? 0) + 1);
    if (facet.confidenceTier) {
      confidenceCounts.set(facet.confidenceTier, (confidenceCounts.get(facet.confidenceTier) ?? 0) + 1);
    }
    benchmarkCounts.set(facet.benchmarkKey, (benchmarkCounts.get(facet.benchmarkKey) ?? 0) + 1);
    if (facet.hasWarning) warningCount += 1;
    if (facet.opportunity === "lending-opportunity") lendingOpportunityCount += 1;
    else holderYieldCount += 1;
    if (facet.sourceChanged) sourceChangedCount += 1;
    if (facet.inWatchlist) watchlistCount += 1;
    if (facet.needsWatchlistAttention) watchlistAttentionCount += 1;
    depthCounts.set(facet.sourceDepthLens, (depthCounts.get(facet.sourceDepthLens) ?? 0) + 1);
    postureCounts.set(facet.sourcePosture, (postureCounts.get(facet.sourcePosture) ?? 0) + 1);
    if (isUngradedTokenizedFundFacet(facet)) {
      for (const threshold of MIN_SAFETY_OPTIONS) {
        safetyCounts.set(threshold, (safetyCounts.get(threshold) ?? 0) + 1);
      }
    } else if (row.safetyScore !== null) {
      for (const threshold of MIN_SAFETY_OPTIONS) {
        if (row.safetyScore >= threshold) safetyCounts.set(threshold, (safetyCounts.get(threshold) ?? 0) + 1);
      }
    }
    if (row.sourceTvlUsd !== null) {
      for (const threshold of MIN_TVL_OPTIONS) {
        if (row.sourceTvlUsd >= threshold) tvlCounts.set(threshold, (tvlCounts.get(threshold) ?? 0) + 1);
      }
    }
  }

  const thinCount = depthCounts.get("thin") ?? 0;
  const cleanCount = postureCounts.get("clean") ?? 0;
  const watchCount = postureCounts.get("watch") ?? 0;
  return {
    peg: buildPegOptions(facets),
    currencyTabs: buildCurrencyTabOptions(facets),
    yieldType: [
      { value: "all", label: "All types", count: facets.length },
      ...Array.from(yieldTypeCounts.entries())
        .map(([value, count]) => ({ value, label: YIELD_TYPE_LABELS[value] ?? value, count }))
        .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label)),
    ],
    warnings: [
      { value: "all", label: "All rows", count: facets.length },
      { value: "hide", label: "No warnings", count: facets.length - warningCount },
      { value: "only", label: "Warnings", count: warningCount },
    ],
    minSafety: [
      { value: "all", label: "Any safety", count: facets.length },
      ...MIN_SAFETY_OPTIONS.map((value) => ({
        value: String(value),
        label: `${value}+ safety`,
        count: safetyCounts.get(value) ?? 0,
      })),
    ],
    minTvl: [
      { value: "all", label: "Any TVL", count: facets.length },
      ...MIN_TVL_OPTIONS.map((value) => ({
        value: String(value),
        label: formatTvlOption(value),
        count: tvlCounts.get(value) ?? 0,
      })),
    ],
    sourceConfidence: [
      { value: "all", label: "All confidence", count: facets.length },
      ...SOURCE_CONFIDENCE_ORDER.filter((value) => confidenceCounts.has(value)).map((value) => ({
        value,
        label: YIELD_SOURCE_CONFIDENCE_DEFINITIONS[value].label,
        count: confidenceCounts.get(value) ?? 0,
      })),
    ],
    benchmark: [
      { value: "all", label: "All benchmarks", count: facets.length },
      ...BENCHMARK_ORDER.filter((value) => benchmarkCounts.has(value)).map((value) => ({
        value,
        label: value,
        count: benchmarkCounts.get(value) ?? 0,
      })),
    ],
    opportunity: [
      { value: "all", label: "All opportunities", count: facets.length },
      { value: "holder-yield", label: "Holder yield", count: holderYieldCount },
      { value: "lending-opportunity", label: "External opportunities", count: lendingOpportunityCount },
    ],
    depth: [
      { value: "all", label: "All depth", count: facets.length },
      { value: "hide-thin", label: "Hide thin venues", count: facets.length - thinCount },
      ...(["deep", "moderate", "thin", "unknown"] as const).map((value) => ({
        value,
        label: YIELD_SOURCE_DEPTH_DEFINITIONS[value].label,
        count: depthCounts.get(value) ?? 0,
      })),
    ],
    sourceChanged: [
      { value: "all", label: "All changes", count: facets.length },
      { value: "only", label: "Source changed", count: sourceChangedCount },
      { value: "none", label: "No source change", count: facets.length - sourceChangedCount },
    ],
    sourcePosture: [
      { value: "all", label: "All postures", count: facets.length },
      { value: "clean", label: YIELD_SOURCE_POSTURE_DEFINITIONS.clean.label, count: cleanCount },
      { value: "watch", label: "Clean + watch", count: cleanCount + watchCount },
      { value: "watch-only", label: "Watch only", count: watchCount },
      {
        value: "speculative",
        label: YIELD_SOURCE_POSTURE_DEFINITIONS.speculative.label,
        count: postureCounts.get("speculative") ?? 0,
      },
    ],
    watchlist: [
      { value: "all", label: "All rows", count: facets.length },
      { value: "only", label: "Watchlist only", count: watchlistCount },
    ],
    attention: [
      { value: "all", label: "All rows", count: facets.length },
      { value: "watchlist", label: "Watching needs attention", count: watchlistAttentionCount },
    ],
    includeFunds: [
      { value: "exclude", label: "Stablecoins only", count: facets.length - localFundCount },
      { value: "include", label: "Include tokenized funds", count: totalFundCount ?? localFundCount },
    ],
  };
}

export function rowMatchesYieldFilters(facet: YieldRowFacet, filters: YieldViewModelFilters): boolean {
  return YIELD_FILTER_AXIS_REGISTRY.every((axis) => axis.matches(facet, filters));
}

export function countRowsMatchingFilters(facets: readonly YieldRowFacet[], filters: YieldViewModelFilters): number {
  let count = 0;
  for (const facet of facets) {
    if (rowMatchesYieldFilters(facet, filters)) count += 1;
  }
  return count;
}

export function getYieldComparisonLabel(filters: YieldViewModelFilters): string {
  if (filters.yieldType !== "all") return YIELD_TYPE_LABELS[filters.yieldType] ?? filters.yieldType;
  if (filters.peg !== "all") {
    if (filters.peg === "non-usd") return "Non-USD set";
    if (filters.peg === "aud-cad") return "AUD/CAD set";
    if (filters.peg === "other") return "Other currencies set";
    return `${getYieldPegLabel(filters.peg)} peg`;
  }
  if (filters.benchmark !== "all") return `${filters.benchmark} benchmark`;
  // A risk band (the landing default included) sets several axes at once, so naming
  // one of them ("No-warning set") would hide the safety floor the view also applies.
  const riskBudget = YIELD_RISK_BUDGET_SPECS.find(
    (spec) => spec.key !== "all" && filtersMatchRiskBudget(filters, spec),
  );
  if (riskBudget) return riskBudget.label;
  if (filters.warnings === "hide") return "No-warning set";
  if (filters.warnings === "only") return "Warning set";
  if (filters.sourceConfidence !== "all") return `${filters.sourceConfidence} confidence`;
  if (filters.minTvl !== null) return `${formatTvlOption(filters.minTvl)} TVL`;
  if (filters.depth === "hide-thin") return "Non-thin source depth";
  if (filters.depth !== "all") return `${YIELD_SOURCE_DEPTH_DEFINITIONS[filters.depth].label} source depth`;
  if (filters.sourceChanged === "only") return "Rows with source changed";
  if (filters.sourceChanged === "none") return "Rows without source changed";
  if (filters.attention === "watchlist") return "Watched rows needing attention";
  if (filters.sourcePosture === "clean") return "Clean source posture";
  if (filters.sourcePosture === "watch") return "Clean/watch source posture";
  if (filters.sourcePosture === "watch-only") return "Watch source posture";
  if (filters.sourcePosture === "speculative") return "Speculative source posture";
  if (filters.opportunity === "holder-yield") return "Holder yield";
  if (filters.opportunity === "lending-opportunity") return "External opportunities";
  return "Current view";
}

const COHORT_MIN_SIZE = 8;
export interface CohortBucket {
  scoresDescending: number[];
}

function cohortKey(row: YieldWorkbenchRanking): string | null {
  if (row.safetyGrade === null || row.pharosYieldScore === null) return null;
  // Methodology: unrated (NR) rows compete in the F cohort instead of being excluded.
  const band = row.safetyGrade === "NR" ? "F" : gradeRange(row.safetyGrade);
  return `${row.yieldType}::${band}`;
}

export function buildYieldCohortIndex(rows: readonly YieldWorkbenchRanking[]): Map<string, CohortBucket> {
  const buckets = new Map<string, CohortBucket>();
  for (const row of rows) {
    if (row.pharosYieldScore === null) continue;
    const key = cohortKey(row);
    if (key === null) continue;
    const bucket = buckets.get(key);
    if (bucket) bucket.scoresDescending.push(row.pharosYieldScore);
    else buckets.set(key, { scoresDescending: [row.pharosYieldScore] });
  }
  for (const bucket of buckets.values()) bucket.scoresDescending.sort((left, right) => right - left);
  return buckets;
}

function computeRowCohortPercentile(
  row: YieldWorkbenchRanking,
  cohortIndex: ReadonlyMap<string, CohortBucket>,
): YieldCohortPercentile | null {
  const key = cohortKey(row);
  if (key === null) return null;
  const bucket = cohortIndex.get(key);
  if (!bucket) return null;
  const cohortSize = bucket.scoresDescending.length;
  if (cohortSize < COHORT_MIN_SIZE) return { value: null, cohortSize, cohortKey: key };
  const score = row.pharosYieldScore ?? 0;
  let higherCount = 0;
  for (const candidate of bucket.scoresDescending) {
    if (candidate > score) higherCount += 1;
    else break;
  }
  return {
    value: Math.round(((cohortSize - higherCount) / cohortSize) * 100),
    cohortSize,
    cohortKey: key,
  };
}

// viewRank must not depend on the payload's array order: rows rank by their
// published position (live rank when served, else published rank), then
// deterministically by PYS, 30d APY, and symbol, so a reordered or shuffled
// input yields identical ranks and labels. Summary rows omit the rank fields
// and fall through to the PYS order the payload already publishes.
function compareYieldRankOrder(a: YieldWorkbenchRanking, b: YieldWorkbenchRanking): number {
  const rankA = ("liveRank" in a ? a.liveRank : null) ?? ("publishedRank" in a ? a.publishedRank : null) ?? Number.MAX_SAFE_INTEGER;
  const rankB = ("liveRank" in b ? b.liveRank : null) ?? ("publishedRank" in b ? b.publishedRank : null) ?? Number.MAX_SAFE_INTEGER;
  if (rankA !== rankB) return rankA - rankB;
  const pysA = a.pharosYieldScore ?? Number.NEGATIVE_INFINITY;
  const pysB = b.pharosYieldScore ?? Number.NEGATIVE_INFINITY;
  if (pysA !== pysB) return pysB - pysA;
  if (a.apy30d !== b.apy30d) return b.apy30d - a.apy30d;
  return a.symbol.localeCompare(b.symbol);
}

export function rankYieldRows(
  facets: readonly YieldRowFacet[],
  filters: YieldViewModelFilters,
  cohortIndex: ReadonlyMap<string, CohortBucket>,
): YieldViewModelRow[] {
  const comparisonLabel = getYieldComparisonLabel(filters);
  return [...facets]
    .toSorted((a, b) => compareYieldRankOrder(a.row, b.row))
    .map((facet, index) => ({
      ...facet.row,
      isTokenizedFund: facet.isTokenizedFund,
      peg: facet.peg,
      viewRank: index + 1,
      rankLabel: `#${index + 1} in ${comparisonLabel}`,
      opportunity: facet.opportunity,
      sourceTvlBasis: isCoinSupplyTvlSource(TRACKED_META_BY_ID.get(facet.row.id), {
        yieldType: facet.row.yieldType,
        dataSource: facet.row.dataSource,
        sourceKey: facet.row.provenance?.sourceKey,
      }) ? "coin-supply" : undefined,
      sourceDepthLens: facet.sourceDepthLens,
      sourcePosture: facet.sourcePosture,
      cohortPercentile: computeRowCohortPercentile(facet.row, cohortIndex),
      coinStates: facet.coinStates,
      ...(facet.consolidatedVariants.length > 0 ? { consolidatedVariants: facet.consolidatedVariants } : {}),
    }));
}
