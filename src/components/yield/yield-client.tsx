"use client";

import { useMemo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { QueryErrorNotice } from "@/components/query-error-notice";
import { YieldContentLoadingState } from "@/components/yield/yield-loading-state";
import { usePegSummary, useYieldAdapterManifest, useYieldRankingsSummary } from "@/hooks/api-hooks";
import { useUrlFilters } from "@/hooks/use-url-filters";
import { getLogoSrc, logosById } from "@/lib/logos";
import { useWatchlist } from "@/hooks/use-watchlist";
import { useCoinStates } from "@/hooks/use-coin-states";
import { CoinStateChip } from "@/components/coin-state-chip";
import { YieldLeaderboard, type YieldLeaderboardHandle } from "@/components/yield/yield-leaderboard";
import { YieldLeaderboardControls } from "@/components/yield/yield-leaderboard-controls";
import { YieldRiskBudgetSlider } from "@/components/yield/yield-risk-budget-slider";
import { YieldScatterPlot } from "@/components/yield/yield-scatter-plot";
import { FeatureHeroSplit } from "@/components/feature-hero-split";
import { UniverseChip } from "@/components/universe-chip";
import { YieldSourceBoard } from "@/components/yield/yield-source-board";
import { buildYieldSourceBoardModel } from "@/lib/yield-source-board-model";
import { resolveYieldSourceAssessedAt } from "@/lib/yield-source-presentation";
import { getYieldRowSourceClockInput } from "@/lib/yield-workbench-row";
import { useLiveYieldRankings, useYieldDeliveryScores } from "@/hooks/use-yield-source-clock";
import { usesDefiLlamaPools } from "@shared/lib/yield-pool-dependencies";
import { ReferenceRatesStrip } from "@/components/yield/reference-rates-strip";
import { YieldCoinIndex } from "@/components/yield/coin-index";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { cn } from "@/lib/utils";
import { YieldApiWarnings, YieldDataHealth } from "@/components/yield/yield-data-health";
import {
  buildYieldViewModel,
  describeYieldPickLiveState,
  isYieldBlockingCoinState,
  prepareYieldUniverse,
  RISK_BUDGET_FILTER_KEYS,
  riskBudgetUrlValue,
  selectTopPysRows,
  selectVisibleYieldRows,
  YIELD_LANDING_RISK_BUDGET,
  YIELD_PRESET_SPECS,
  YIELD_RISK_BUDGET_SPECS,
  type YieldPresetKey,
  type YieldRiskBudgetKey,
  type YieldViewModel,
  type YieldViewModelRow,
} from "@/lib/yield-view-model";
import { getYieldActiveFilterSummaries } from "@/lib/yield-view-model-presentation";
import { RailHeroFigureTransition } from "@/components/view-transitions";
import { buildYieldWorkbenchUrl } from "@shared/lib/urls";
import { YIELD_ZONE_LABELS } from "@shared/lib/classification";
import { resolveYieldZone } from "@/lib/yield-scatter";
import { resolveYieldRowBenchmark } from "@/lib/yield-benchmark";
import { getYieldBenchmarkComparisonApy, hasYieldBenchmarkUnitMismatch } from "@shared/lib/yield-benchmark-freshness";
import { buildYieldStoryCallouts } from "@/lib/yield-story-callouts";
import { formatYieldApyDelta, resolveYieldDisplaySafety } from "@/lib/yield-presentation";
import { formatCompactBenchmarkLabel } from "@/components/yield/yield-row-metrics";
import { trackEvent } from "@/lib/analytics";
import { formatCurrency, formatPercent } from "@shared/lib/format";
import { dedupeYieldRankings } from "@shared/lib/yield-rankings";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import {
  YIELD_WORKBENCH_FALLBACK_PARAM,
  parseYieldWorkbenchFallbackId,
} from "@shared/lib/yield-workbench-fallback";
import type { YieldBenchmarkRegistry } from "@shared/types/yield";
import { isOpportunityDerivedSafety, YIELD_OPPORTUNITY_SAFETY_DESCRIPTION } from "@shared/lib/yield-opportunity-provenance";
import { selectRowInvestmentWarningSignals } from "@/lib/yield-warning-signals";

interface HeroHighlightRowProps {
  label: string;
  logoSrc: string | undefined;
  name: string;
  symbol: string;
  value: string;
  unit: string;
  context: ReactNode;
  onClick: () => void;
}

interface HeroPysPodiumProps {
  rows: YieldViewModelRow[];
  logos: Record<string, string>;
  onSelect: (id: string) => void;
}

const HERO_PYS_PODIUM_PLACES = [
  { rank: 1, orderClass: "order-2 -translate-y-3", logoSize: 64 },
  { rank: 2, orderClass: "order-1", logoSize: 52 },
  { rank: 3, orderClass: "order-3 translate-y-1", logoSize: 44 },
] as const;

function HeroPysPodium({ rows, logos, onSelect }: HeroPysPodiumProps) {
  const winner = rows[0];

  return (
    <>
      {winner && winner.pharosYieldScore != null ? (
        <button
          type="button"
          aria-label={`Best Pharos Yield Score: ${winner.name} (${winner.symbol}), PYS ${winner.pharosYieldScore.toFixed(1)}`}
          title={`${winner.symbol} · PYS ${winner.pharosYieldScore.toFixed(1)}`}
          onClick={() => onSelect(winner.id)}
          className="pharos-focus-ring flex shrink-0 flex-col items-center gap-1 rounded-md px-1 py-1 text-3xs font-medium leading-none text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground sm:hidden"
        >
          <StablecoinLogo src={getLogoSrc(logos, winner.id)} name={winner.name} size={44} />
          <span className="max-w-12 truncate">{winner.symbol}</span>
        </button>
      ) : null}
      <span
        role="group"
        aria-label="Top three Pharos Yield Scores"
        className="hidden shrink-0 items-end gap-2 pr-8 sm:flex"
      >
        {rows.map((row, index) => {
          const place = HERO_PYS_PODIUM_PLACES[index];
          if (!place || row.pharosYieldScore == null) return null;

          return (
            <button
              key={row.id}
              type="button"
              aria-label={`Rank ${place.rank}: ${row.name} (${row.symbol}), PYS ${row.pharosYieldScore.toFixed(1)}`}
              title={`${row.symbol} · PYS ${row.pharosYieldScore.toFixed(1)}`}
              onClick={() => onSelect(row.id)}
              className={`pharos-focus-ring ${place.orderClass} group/podium flex min-w-11 flex-col items-center gap-1 rounded-md px-0.5 py-1 text-3xs font-medium leading-none text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground`}
            >
              <span className="relative">
                <StablecoinLogo src={getLogoSrc(logos, row.id)} name={row.name} size={place.logoSize} />
                <span
                  aria-hidden="true"
                  className="absolute -bottom-1 -right-1 inline-flex size-5 items-center justify-center rounded-full border border-border bg-background font-mono text-3xs font-bold text-foreground"
                >
                  {place.rank}
                </span>
              </span>
              <span className="max-w-14 truncate">{row.symbol}</span>
            </button>
          );
        })}
      </span>
    </>
  );
}

// A folded KPI tile: compact, click-to-scroll metric rows in the hero sub-slot.
function HeroHighlightRow({ label, logoSrc, name, symbol, value, unit, context, onClick }: HeroHighlightRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="pharos-focus-ring group flex w-full items-start justify-between gap-3 rounded-md py-2 text-left transition-colors"
    >
      <span className="flex min-w-0 items-start gap-2">
        <span className="mt-0.5 shrink-0">
          <StablecoinLogo src={logoSrc} name={name} size={18} />
        </span>
        <span className="min-w-0">
          <span className="block truncate pharos-label">{label}</span>
          <span className="block truncate text-sm font-semibold text-foreground">{symbol}</span>
          <span className="block text-2xs leading-snug text-muted-foreground">{context}</span>
        </span>
      </span>
      <span className="shrink-0 pt-0.5 text-right">
        <span className="pharos-numeric text-sm font-semibold text-foreground">{value}</span>
        <span className="ml-1 pharos-label">{unit}</span>
      </span>
    </button>
  );
}

function formatHeroRiskContext(
  row: YieldViewModelRow,
  riskFreeRate: number,
  benchmarks: YieldBenchmarkRegistry | null | undefined,
  liveStateNote: string | null = null,
): ReactNode {
  // E5: judge the hero zone against the row's own benchmark.
  const benchmark = resolveYieldRowBenchmark(row, benchmarks, riskFreeRate);
  const { safetyScore, safetyGrade } = resolveYieldDisplaySafety(row);
  const zone = resolveYieldZone(safetyScore, row.apy30d, benchmark.rate);
  const opportunitySafety = isOpportunityDerivedSafety(row.provenance?.safetyProvenance);
  const gradeDisplay = row.isTokenizedFund
    ? "Not graded"
    : safetyGrade
      ? `${safetyGrade}${opportunitySafety ? "\u2020" : ""}`
      : "NR";
  const pys = row.pharosYieldScore !== null ? `PYS ${row.pharosYieldScore.toFixed(1)}` : "PYS NR";
  const states = row.coinStates ?? [];
  // Counts what the warnings filter hides: investment signals plus blocking coin/venue states.
  const warningCount = selectRowInvestmentWarningSignals(row.warningSignals, Boolean(row.isTokenizedFund)).length + states.filter(isYieldBlockingCoinState).length;
  const parts = [gradeDisplay, pys, `${warningCount} ${warningCount === 1 ? "warn" : "warns"}`];
  if (zone !== null) parts.unshift(YIELD_ZONE_LABELS[zone]);
  if (liveStateNote) parts.push(liveStateNote);
  return (
    <span title={opportunitySafety ? YIELD_OPPORTUNITY_SAFETY_DESCRIPTION : undefined}>
      {states[0] ? <CoinStateChip state={states[0]} className="mr-1.5 align-middle" /> : null}
      {parts.join(" · ")}
    </span>
  );
}

function SelectorHandoffNotice({ visible }: { visible: boolean }) {
  if (!visible) return null;

  return (
    <section
      aria-label="Stablecoin Picker handoff"
      className="rounded-xl border border-frost-blue/35 bg-frost-blue/[0.06] px-4 py-3 text-sm text-foreground"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p>Opened from the Yield profile in Stablecoin Picker.</p>
        <Link
          href="/screener/picker/?p=yield"
          className="pharos-focus-ring w-fit rounded-sm font-medium underline underline-offset-4 hover:text-foreground/80"
        >
          Adjust picker answers
        </Link>
      </div>
    </section>
  );
}

function YieldWorkbenchFallbackNotice({ stablecoinId, sources }: { stablecoinId: string | null; sources: string | null }) {
  const coin = stablecoinId ? CLIENT_TRACKED_META_BY_ID.get(stablecoinId) : undefined;
  if (!coin) return null;

  return (
    <p className="pharos-card-shell rounded-xl px-4 py-3 text-sm">
      <Link
        href={buildYieldWorkbenchUrl(coin.id, sources ? new URLSearchParams({ sources }).toString() : "")}
        className="pharos-focus-ring rounded-sm font-medium underline underline-offset-4"
      >
        Open the {coin.symbol} yield workbench
      </Link>
    </p>
  );
}

function YieldEmptyStateNotice({
  emptyState,
  onFilterChange,
}: {
  emptyState: YieldViewModel["emptyState"];
  onFilterChange: (key: string, value: string) => void;
}) {
  if (!emptyState.isEmpty) return null;

  return (
    <div className="pharos-empty-note px-4 py-6 text-center">
      <p className="font-medium text-foreground">{emptyState.title}</p>
      <p className="mt-1 text-sm text-muted-foreground">{emptyState.description}</p>
      {emptyState.suggestions.length > 0 ? (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {emptyState.suggestions.map((suggestion) => (
            <button
              key={suggestion.filterKey}
              type="button"
              onClick={() => onFilterChange(suggestion.filterKey, suggestion.targetValue ?? "all")}
              className="pharos-focus-ring pharos-control-pill gap-1.5"
            >
              <span>{suggestion.label}</span>
              <span className="font-mono text-3xs tabular-nums text-muted-foreground">+{suggestion.gain}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One reserve for the loading, error and loaded states: a failed read keeps
 * the picker note and FAQ below the first viewport instead of pulling them in.
 */
const YIELD_STAGE_CLASS = "min-h-[max(560px,calc(100svh-8rem))] space-y-6";

export function YieldClient({ preview }: { preview?: ReactNode } = {}) {
  const { data, meta, isLoading, error, dataUpdatedAt, refetch } = useLiveYieldRankings(useYieldRankingsSummary());
  const adapterManifestQuery = useYieldAdapterManifest();
  const logos = logosById;
  const { searchParams, setParam, replaceParams } = useUrlFilters({ interruptible: true });
  const arrivedFromSelector = searchParams.get("from") === "selector";
  const workbenchFallbackId = parseYieldWorkbenchFallbackId(searchParams.get(YIELD_WORKBENCH_FALLBACK_PARAM));

  const assessedAt = resolveYieldSourceAssessedAt(meta, dataUpdatedAt);
  const sourceClockInputs = useMemo(() => data?.rankings.map(getYieldRowSourceClockInput) ?? [], [data?.rankings]);
  const { rankings: agedRankings, sourceClock } = useYieldDeliveryScores(
    data?.rankings, data?.provenance?.dlPools, sourceClockInputs, assessedAt, dataUpdatedAt,
  );
  const rankings = useMemo(() => dedupeYieldRankings(agedRankings), [agedRankings]);
  const watchlist = useWatchlist();
  const coinStates = useCoinStates();
  // Query state only (useCoinStates owns the fetch): it qualifies the hero pick until depegs are known.
  const pegSummary = usePegSummary({ enabled: false });
  const urlParams = useMemo(
    () => ({
      risk: searchParams.get("risk"),
      peg: searchParams.get("peg"),
      yieldType: searchParams.get("yieldType"),
      q: searchParams.get("q"),
      warnings: searchParams.get("warnings"),
      minSafety: searchParams.get("minSafety"),
      minTvl: searchParams.get("minTvl"),
      sourceConfidence: searchParams.get("sourceConfidence"),
      benchmark: searchParams.get("benchmark"),
      opportunity: searchParams.get("opportunity"),
      depth: searchParams.get("depth"),
      sourceChanged: searchParams.get("sourceChanged"),
      sourcePosture: searchParams.get("sourcePosture"),
      trending: searchParams.get("trending"),
      watchlist: searchParams.get("watchlist"),
      attention: searchParams.get("attention"),
      includeFunds: searchParams.get("includeFunds"),
    }),
    [searchParams],
  );
  const yieldUniverse = useMemo(
    () => prepareYieldUniverse(rankings, watchlist.idSet, coinStates.byId),
    [coinStates.byId, rankings, watchlist.idSet],
  );
  // The landing risk band is implicit, so only URL params make Reset meaningful.
  const hasExplicitFilterParams = useMemo(
    () => Object.values(urlParams).some((value) => value != null && value.trim() !== ""),
    [urlParams],
  );
  const viewModel = useMemo<YieldViewModel>(
    () =>
      buildYieldViewModel(yieldUniverse, urlParams, {
        benchmarks: data?.benchmarks ?? data?.provenance?.benchmarks ?? null,
        fallbackBenchmark: data?.provenance?.benchmark ?? null,
      }),
    [data?.benchmarks, data?.provenance?.benchmark, data?.provenance?.benchmarks, urlParams, yieldUniverse],
  );
  // Compare/selection universe ignores the landing risk band and tokenized-fund
  // filter so a selected row or detail-fallback fund stays visible in the drawer.
  const comparisonRows = useMemo(
    () => selectVisibleYieldRows(yieldUniverse, { risk: riskBudgetUrlValue("all"), includeFunds: "true" }),
    [yieldUniverse],
  );
  const visibleRows = viewModel.visibleRows;
  const storyCallouts = useMemo(() => buildYieldStoryCallouts(visibleRows), [visibleRows]);
  const activeFilterSummaries = useMemo(() => getYieldActiveFilterSummaries(viewModel), [viewModel]);
  const lastZeroResultSignature = useRef<string | null>(null);
  const exposedWarningCodes = useRef(new Set<string>());

  // The hero KPI is the headline APY of the best
  // risk-adjusted opportunity in the current view — the row with the highest
  // Pharos Yield Score, not the highest raw APY.
  const topPysRows = useMemo<YieldViewModelRow[]>(() => selectTopPysRows(visibleRows), [visibleRows]);
  const topPysRow = topPysRows[0] ?? null;

  const leaderboardRef = useRef<YieldLeaderboardHandle>(null);
  const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightedRowId, setHighlightedRowId] = useState<string | null>(null);
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current !== null) clearTimeout(highlightTimeoutRef.current);
    };
  }, []);

  const handleScrollToRow = useCallback((id: string) => {
    leaderboardRef.current?.revealRow(id);
    setHighlightedRowId(id);
    if (highlightTimeoutRef.current !== null) clearTimeout(highlightTimeoutRef.current);
    highlightTimeoutRef.current = setTimeout(() => {
      setHighlightedRowId((current) => (current === id ? null : current));
    }, 2200);
  }, []);
  const sourceBoardRows = useMemo(
    () => selectVisibleYieldRows(yieldUniverse, { ...urlParams, depth: null, sourceConfidence: null, sourcePosture: null }),
    [urlParams, yieldUniverse],
  );

  const sourceBoardModel = useMemo(
    () => buildYieldSourceBoardModel(sourceBoardRows, sourceClock),
    [sourceBoardRows, sourceClock],
  );

  // Counts the full /yield ranking universe per peg currency (not filter-
  // aware), so the reference-rates table can show how many tracked coins
  // each benchmark currency covers. Filter options omit hidden individual
  // pegs (SGD, MXN), so count the row facets directly to keep those
  // benchmark rows honest.
  const currencyCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    const includeFunds = viewModel.filters.includeFunds === "include";
    for (const facet of yieldUniverse.rowFacets) {
      if (facet.peg === null) continue;
      if (!includeFunds && facet.isTokenizedFund) continue;
      counts[facet.peg] = (counts[facet.peg] ?? 0) + 1;
    }
    return counts;
  }, [viewModel.filters.includeFunds, yieldUniverse.rowFacets]);

  useEffect(() => {
    if (!data || isLoading || error) return;
    if (viewModel.invalidParamKeys.length === 0) return;
    replaceParams((params) => {
      for (const key of viewModel.invalidParamKeys) {
        const normalizedValue = viewModel.normalizedParams[key];
        if (normalizedValue === null) params.delete(key);
        else params.set(key, normalizedValue);
      }
    });
  }, [data, error, isLoading, replaceParams, viewModel.invalidParamKeys, viewModel.normalizedParams]);

  useEffect(() => {
    if (!data || isLoading || error) return;
    if (!viewModel.emptyState.isEmpty) {
      lastZeroResultSignature.current = null;
      return;
    }
    const signature = activeFilterSummaries
      .map((filter) => filter.key)
      .sort()
      .join(",");
    if (lastZeroResultSignature.current === signature) return;
    lastZeroResultSignature.current = signature;
    trackEvent("yield_zero_results", { active_filter_count: activeFilterSummaries.length });
  }, [activeFilterSummaries, data, error, isLoading, viewModel.emptyState.isEmpty]);

  useEffect(() => {
    for (const warning of data?.warnings ?? []) {
      if (exposedWarningCodes.current.has(warning.code)) continue;
      exposedWarningCodes.current.add(warning.code);
      trackEvent("yield_degraded_exposure", { warning_code: warning.code });
    }
  }, [data?.warnings]);

  const handleFilterChange = useCallback(
    (key: string, value: string) => {
      const trackedValue = key === "q" ? (value.trim() ? "non-empty" : "empty") : value || "all";
      const clearing = trackedValue === "all" || trackedValue === "empty";
      if (key === "risk" || key === "risk+includeFunds") {
        // Whole-band move (empty-state "Show all risk levels", optionally also
        // admitting tokenized funds): drop explicit band keys so the requested
        // band alone decides.
        replaceParams((params) => {
          for (const riskKey of RISK_BUDGET_FILTER_KEYS) params.delete(riskKey);
          if (clearing) params.delete("risk");
          else params.set("risk", value);
          if (key === "risk+includeFunds") params.set("includeFunds", "true");
        });
      } else if (clearing && RISK_BUDGET_FILTER_KEYS.includes(key as (typeof RISK_BUDGET_FILTER_KEYS)[number])) {
        // Deleting a risk-budget key alone would let the URL risk band re-fill
        // it. Pin the band to neutral and keep the other band-derived keys
        // explicit so only the cleared key relaxes.
        replaceParams((params) => {
          // A band already neutral in the live URL fills nothing, and this
          // view model may lag a change that is still rendering.
          if (params.get("risk") === riskBudgetUrlValue("all")) {
            params.delete(key);
            return;
          }
          params.set("risk", riskBudgetUrlValue("all"));
          for (const riskKey of RISK_BUDGET_FILTER_KEYS) {
            const current = viewModel.normalizedParams[riskKey];
            if (riskKey === key || current === null) params.delete(riskKey);
            else params.set(riskKey, current);
          }
        });
      } else {
        setParam(key, value);
      }
      trackEvent("yield_filter_changed", {
        filter_type: key,
        filter_value: trackedValue,
        action: clearing ? "cleared" : "applied",
      });
    },
    [replaceParams, setParam, viewModel.normalizedParams],
  );

  const handleClearFilters = useCallback(() => {
    trackEvent("yield_filters_cleared", { filter_count: activeFilterSummaries.length });
    replaceParams((params) => {
      for (const key of Object.keys(viewModel.normalizedParams)) {
        params.delete(key);
      }
    });
  }, [activeFilterSummaries.length, replaceParams, viewModel.normalizedParams]);

  const handleApplyPreset = useCallback(
    (presetKey: YieldPresetKey) => {
      const spec = YIELD_PRESET_SPECS.find((entry) => entry.key === presetKey);
      if (!spec) return;
      const presetState = viewModel.presets.find((entry) => entry.key === presetKey);
      const clearing = presetState?.active ?? false;
      trackEvent("yield_preset_selected", {
        preset: presetKey,
        action: clearing ? "cleared" : "applied",
        result_count: clearing ? viewModel.totalRows : (presetState?.count ?? 0),
      });
      // Stackable presets: merge spec.overrides on top of current params.
      // Re-clicking an active preset clears just that preset's keys.
      replaceParams((params) => {
        if (clearing) {
          for (const key of Object.keys(spec.overrides)) {
            params.delete(key);
          }
          return;
        }
        for (const [key, value] of Object.entries(spec.overrides)) {
          if (value == null) continue;
          params.set(key, String(value));
        }
      });
    },
    [replaceParams, viewModel.presets, viewModel.totalRows],
  );

  const handleApplyRiskBudget = useCallback(
    (key: YieldRiskBudgetKey) => {
      const spec = YIELD_RISK_BUDGET_SPECS.find((entry) => entry.key === key);
      if (!spec) return;
      const stop = viewModel.riskBudget.stops.find((entry) => entry.key === key);
      trackEvent("yield_risk_budget_selected", {
        risk_budget: key,
        result_count: stop?.count ?? 0,
      });
      replaceParams((params) => {
        for (const paramKey of RISK_BUDGET_FILTER_KEYS) {
          params.delete(paramKey);
        }
        if (key === YIELD_LANDING_RISK_BUDGET) params.delete("risk");
        else params.set("risk", riskBudgetUrlValue(key));
      });
    },
    [replaceParams, viewModel.riskBudget.stops],
  );

  const stats = viewModel.stats;

  if (isLoading) {
    return (
      <div className={YIELD_STAGE_CLASS}>
        {preview ?? <YieldContentLoadingState />}
      </div>
    );
  }

  if (!data) {
    return (
      <div className={YIELD_STAGE_CLASS}>
        {preview}
        <QueryErrorNotice
          error={error}
          hasData={false}
          onRetry={() => {
            void refetch();
          }}
        />
      </div>
    );
  }

  const exhibitTiles = storyCallouts;
  const heroBenchmarks = data.benchmarks ?? data.provenance?.benchmarks ?? null;
  const topPysBenchmark = topPysRow ? resolveYieldRowBenchmark(topPysRow, heroBenchmarks, data.riskFreeRate) : null;
  const topPysExcess =
    topPysRow && topPysBenchmark?.rate != null ? topPysRow.apy30d - topPysBenchmark.rate : null;
  const topPysCompactBenchmark = topPysBenchmark ? formatCompactBenchmarkLabel(topPysBenchmark.label) : null;

  return (
    <div className={YIELD_STAGE_CLASS}>
      <YieldDataHealth dataUpdatedAt={dataUpdatedAt} error={error} hasData={!!data} meta={meta} adapterManifestQuery={adapterManifestQuery} />
      <YieldApiWarnings warnings={data.warnings} />
      <SelectorHandoffNotice visible={arrivedFromSelector} />
      <YieldWorkbenchFallbackNotice stablecoinId={workbenchFallbackId} sources={searchParams.get("sources")} />

      <div className="flex flex-col gap-5">
        <section aria-label="Risk tolerance">
          <YieldRiskBudgetSlider stops={viewModel.riskBudget.stops} onSelect={handleApplyRiskBudget} />
        </section>

        <section>
          <FeatureHeroSplit
            ariaLabel="Yield landscape overview"
            mobileSubBeforeVisual
            beamLabel={
              topPysRow ? (
                <span className="space-y-1">
                  <span className="block">
                    Best-paid risk in view <span className="text-foreground/70">· {topPysRow.symbol}</span>
                  </span>
                  <span className="block text-2xs font-normal leading-snug text-muted-foreground">
                    {formatHeroRiskContext(topPysRow, data.riskFreeRate, heroBenchmarks, describeYieldPickLiveState(pegSummary, coinStates.clockReady))}
                  </span>
                </span>
              ) : (
                "Best-paid risk in view"
              )
            }
            beamValue={
              topPysRow ? (
                <span className="flex w-full flex-wrap items-end justify-between gap-3">
                  <span className="flex min-w-0 flex-col gap-1.5">
                    <RailHeroFigureTransition rail="yield">
                      <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                        {topPysRow.pharosYieldScore != null ? (
                          <span className="inline-flex items-baseline gap-1.5">
                            <span className="pharos-label text-xs font-semibold text-muted-foreground">PYS</span>
                            <span>{topPysRow.pharosYieldScore.toFixed(1)}</span>
                          </span>
                        ) : null}
                        <span
                          className={cn(
                            "inline-flex items-baseline gap-1 font-mono tabular-nums",
                            topPysRow.pharosYieldScore != null
                              ? "text-xl font-semibold tracking-tight text-muted-foreground sm:text-2xl"
                              : "",
                          )}
                        >
                          <span>{formatPercent(topPysRow.apy30d)}</span>
                          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                            APY
                          </span>
                        </span>
                      </span>
                    </RailHeroFigureTransition>
                    {topPysExcess != null && topPysCompactBenchmark ? (
                      <span
                        data-testid="hero-local-spread-pill"
                        title={
                          topPysBenchmark?.rate != null
                            ? `30-day APY spread vs ${topPysBenchmark.label} (${formatPercent(topPysBenchmark.rate)})`
                            : undefined
                        }
                        className={cn(
                          "inline-flex w-fit items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-xs font-medium leading-tight tracking-normal tabular-nums",
                          topPysExcess >= 0 ? SEVERITY_TONE_CLASS.ok.pill : SEVERITY_TONE_CLASS.caution.pill,
                        )}
                      >
                        <span>{formatYieldApyDelta(topPysExcess)}</span>
                        <span className="font-sans text-2xs font-normal">vs {topPysCompactBenchmark}</span>
                      </span>
                    ) : null}
                  </span>
                  <HeroPysPodium rows={topPysRows} logos={logos} onSelect={handleScrollToRow} />
                </span>
              ) : (
                "—"
              )
            }
            beamTitle={
              topPysRow && topPysRow.pharosYieldScore != null
                ? `Best Pharos Yield Score in view: ${topPysRow.pharosYieldScore.toFixed(1)}. Highest yield per unit of risk, not the lowest-risk coin.`
                : undefined
            }
            universe={
              <UniverseChip
                universe="yieldRows"
                value={`${visibleRows.length} in view of ${viewModel.totalRows}`}
              />
            }
            jump={{ href: "#filters", label: "Find a coin" }}
            subKicker="This week's leaders"
            sub={
              exhibitTiles ? (
                <div className="divide-y divide-border/50">
                  {exhibitTiles.topYield ? (
                    <HeroHighlightRow
                      label="Highest APY"
                      logoSrc={logos?.[exhibitTiles.topYield.id]}
                      name={exhibitTiles.topYield.name}
                      symbol={exhibitTiles.topYield.symbol}
                      value={formatPercent(exhibitTiles.topYield.apy30d)}
                      unit="APY"
                      context={formatHeroRiskContext(exhibitTiles.topYield, data.riskFreeRate, heroBenchmarks)}
                      onClick={() => handleScrollToRow(exhibitTiles.topYield!.id)}
                    />
                  ) : null}
                  {exhibitTiles.mostStable ? (
                    <HeroHighlightRow
                      label="Most stable A/A+"
                      logoSrc={logos?.[exhibitTiles.mostStable.id]}
                      name={exhibitTiles.mostStable.name}
                      symbol={exhibitTiles.mostStable.symbol}
                      value={formatPercent(exhibitTiles.mostStable.apy30d)}
                      unit="APY"
                      context={formatHeroRiskContext(exhibitTiles.mostStable, data.riskFreeRate, heroBenchmarks)}
                      onClick={() => handleScrollToRow(exhibitTiles.mostStable!.id)}
                    />
                  ) : null}
                  {exhibitTiles.largestMarket ? (
                    <HeroHighlightRow
                      label="Largest tracked market"
                      logoSrc={logos?.[exhibitTiles.largestMarket.id]}
                      name={exhibitTiles.largestMarket.name}
                      symbol={exhibitTiles.largestMarket.symbol}
                      value={formatCurrency(exhibitTiles.largestMarket.sourceTvlUsd!)}
                      unit="TVL"
                      context={formatHeroRiskContext(exhibitTiles.largestMarket, data.riskFreeRate, heroBenchmarks)}
                      onClick={() => handleScrollToRow(exhibitTiles.largestMarket!.id)}
                    />
                  ) : null}
                  {exhibitTiles.unmeasuredTvlCount > 0 ? (
                    <p className="px-4 py-2 text-2xs leading-snug text-muted-foreground">
                      {exhibitTiles.unmeasuredTvlCount} of {visibleRows.length} rows publish no source TVL and are
                      not eligible for this tile.
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">No rows match your filters.</p>
              )
            }
          >
            {visibleRows.length > 0 ? (
              <div>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border/50 px-4 py-2 text-2xs text-muted-foreground">
                  <span>
                    X: Venue-adjusted Safety Score · Y: APY · click any coin to jump to its row
                    {stats.usesDefaultBenchmarkFrame
                      ? " · Non-USD coins are graded vs local currency rates (USD line shown for reference)"
                      : ""}
                  </span>
                  <a
                    href="#data"
                    className="pharos-focus-ring shrink-0 rounded-sm font-medium text-foreground underline underline-offset-2"
                  >
                    Full list
                  </a>
                </div>
                <YieldScatterPlot
                  rankings={visibleRows}
                  benchmarkRate={stats.referenceBenchmark
                    ? getYieldBenchmarkComparisonApy({ ...stats.referenceBenchmark, key: stats.referenceBenchmark.key ?? "USD" })
                    : visibleRows.some((row) => !hasYieldBenchmarkUnitMismatch(row)) ? data.riskFreeRate : null}
                  benchmarkLabel={stats.referenceBenchmark?.label}
                  benchmarkIsFallback={stats.referenceBenchmark?.isFallback}
                  benchmarks={heroBenchmarks}
                  benchmarkAgeEvidence={stats.referenceBenchmark ?? null}
                  showBenchmarkReference
                  usesDefaultBenchmarkFrame={stats.usesDefaultBenchmarkFrame}
                  logos={logos}
                  compact
                  frame="bare"
                  onSelectRow={handleScrollToRow}
                  highlightedRowId={hoveredRowId ?? highlightedRowId}
                  onHoverRow={setHoveredRowId}
                />
              </div>
            ) : (
              <div className="flex h-[420px] items-center justify-center p-6 text-center text-sm text-muted-foreground">
                No rows match your filters
              </div>
            )}
          </FeatureHeroSplit>
        </section>

        <section id="filters" tabIndex={-1} aria-label="Yield filters" className="scroll-mt-3">
          <YieldLeaderboardControls
            viewModel={viewModel}
            hasExplicitFilterParams={hasExplicitFilterParams}
            onFilterChange={handleFilterChange}
            onClearFilters={handleClearFilters}
            onApplyPreset={handleApplyPreset}
          />
        </section>

        <section id="data" tabIndex={-1} aria-labelledby="leaderboard-heading">
          <div className="space-y-3">
            <YieldLeaderboard
              ref={leaderboardRef}
              rows={visibleRows}
              logos={logos ?? {}}
              riskFreeRate={data.riskFreeRate}
              medianApy={data.medianApy}
              scalingFactor={data.scalingFactor}
              benchmarks={data.benchmarks ?? data.provenance?.benchmarks ?? null}
              methodologyVersion={data.methodology?.version}
              emptyMessage={viewModel.emptyState.description}
              comparisonRows={comparisonRows}
              sourceClock={sourceClock}
              updatedAt={data.updatedAt}
              methodologyLabel={data.methodology?.versionLabel ?? "Pharos Yield Score current"}
              highlightedRowId={highlightedRowId}
              onHoverRow={setHoveredRowId}
              filterSummary={{
                visibleCount: visibleRows.length,
                totalCount: viewModel.totalRows,
                comparisonLabel: viewModel.comparisonLabel,
                activeFilters: activeFilterSummaries,
              }}
            />
          </div>
        </section>

        <section className="space-y-6" aria-label="Yield reference rates and sources">
          <YieldEmptyStateNotice emptyState={viewModel.emptyState} onFilterChange={handleFilterChange} />
          {visibleRows.length > 0 || sourceBoardModel.selectedCount > 0 ? (
            <>
              <ReferenceRatesStrip
                benchmarks={data.benchmarks ?? data.provenance?.benchmarks ?? null}
                fallbackBenchmark={data.provenance?.benchmark ?? null}
                poolInputMeta={data.provenance?.dlPools ?? null}
                hasPoolRows={data.provenance?.hasDlPoolRows ?? (usesDefiLlamaPools(data.rankings) ||
                  data.rankings.some((row) => row.alternateSourceCount > (row.altSources?.length ?? 0)))}
                safetySnapshot={data.provenance?.safetySnapshot ?? null}
                currencyCounts={currencyCounts}
              />
              <YieldSourceBoard
                model={sourceBoardModel}
                activeFilters={{
                  depth: viewModel.filters.depth,
                  sourceConfidence: viewModel.filters.sourceConfidence,
                  sourcePosture: viewModel.filters.sourcePosture,
                }}
                onFilterChange={handleFilterChange}
              />
            </>
          ) : null}
          <YieldCoinIndex />
        </section>
      </div>
    </div>
  );
}
