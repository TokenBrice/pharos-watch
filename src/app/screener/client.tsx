"use client";

import { useLiveYieldRankings } from "@/hooks/use-live-yield-rankings";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolveCurrentDeviationBps } from "@/lib/current-peg";
import { QueryFreshnessNotices } from "@/components/query-freshness-notices";
import { TableExportMenu } from "@/components/table-export-menu";
import { ScreenerToolbar } from "@/components/screener/screener-toolbar";
import { ScreenerTable } from "@/components/screener/screener-table";
import { getSupplyChangePercent } from "@/components/stablecoin-directory/stablecoin-table-logic";
import { useStablecoins } from "@/hooks/use-stablecoins";
import { logosById } from "@/lib/logos";
import {
  useDexLiquidityTable,
  usePegSummary,
  useRedemptionBackstops,
  useReportCardsV9Table,
  useStressSignals,
  useYieldRankingsSummary,
} from "@/hooks/api-hooks";
import {
  EMPTY_SCREENER_CROSS_DOMAIN_PAYLOAD,
  hydrateScreenerCrossDomainIndex,
  type ScreenerCrossDomainPayload,
} from "@/lib/screener-cross-domain";
import { getNextSortState } from "@/hooks/use-sort";
import { useUrlSearchSync } from "@/hooks/use-url-search-sync";
import { useUrlFilters } from "@/hooks/use-url-filters";
import { useHydrated } from "@/hooks/use-hydrated";
import { useCoinStates } from "@/hooks/use-coin-states";
import { buildQueryFreshnessGroup } from "@/lib/query-refetch-group";
import { useUrlState } from "@/hooks/use-url-state";
import {
  SCREENER_FILTER_DEFAULTS,
  SCREENER_URL_SCHEMA,
  applyFilters,
  resolveScreenerFilterDataState,
  hasActiveFilters,
  normalizeScreenerDeepLinkAliases,
  projectBlacklistable,
  sortScreenerRows,
  type ScreenerRow,
  type ScreenerSortKey,
} from "@/lib/screener-filters";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { listMechanismArchetype } from "@/lib/list-mechanism-archetype";
import { isTokenizedFundListingClass } from "@shared/lib/stablecoins/listing-class";
import { isThreatBand } from "@shared/lib/classification";
import { getResolvedBlacklistStatusLabel } from "@shared/lib/blacklist-status";
import { isIncludedInArchetype } from "@shared/lib/stablecoins/mechanism-membership";
import { resolveCustodyModel } from "@shared/lib/report-card-policy";
import {
  resolveMintAuthorityScoreDisplay,
} from "@/lib/mint-authority-display";
import { toMethodologyVersionLabel } from "@shared/lib/methodology-versions/base";
import { MINT_AUTHORITY_SCORE_FILTER_CONFIG, MINT_AUTHORITY_STATUS_CONFIG } from "@shared/lib/classification";
import { buildV9SafetyTableMap } from "@/lib/safety-score-v9-consumers";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import type { CsvColumn } from "@/lib/exports/csv";
import { GOVERNANCE_LABELS, PEG_METADATA, getMechanismArchetypeLabel } from "@shared/lib/classification";
import { buildPegSummaryCoinMap } from "@/lib/stablecoin-lookups";
import type { TablePaginationProps } from "@/components/table-pagination";
import { describePartialEvidence, formatPartialEvidenceGap } from "@/lib/safety-score-reason-labels";

// Curated classification is immutable for the lifetime of the client bundle.
// Commodity pegs that only inherit a parent's archetype stay in the tracked
// universe; the membership predicate narrows mechanism deep-links to the
// mechanism pages' archetype buckets.
const SCREENABLE_COINS = CLIENT_TRACKED_STABLECOINS
  .filter((meta) => meta.status !== "quarantined" && meta.status !== "delisted")
  .map((meta) => {
    const mechanism = listMechanismArchetype(meta);
    return {
      meta,
      mechanism,
      mechanismIncluded: isIncludedInArchetype(meta, mechanism),
      custodyModel: resolveCustodyModel(meta),
      blacklistable: projectBlacklistable(meta.blacklistStatus),
      isTokenizedFund: isTokenizedFundListingClass(meta.listingClass),
    };
  });
const SCREENABLE_FUND_COUNT = SCREENABLE_COINS.filter((entry) => entry.isTokenizedFund).length;

const BASE_EXPORT_COLUMNS: CsvColumn<ScreenerRow>[] = [
  { header: "id", accessor: (row) => row.id },
  { header: "symbol", accessor: (row) => row.symbol },
  { header: "name", accessor: (row) => row.name },
  { header: "lifecycle", accessor: (row) => row.lifecycle },
  { header: "type", accessor: (row) => GOVERNANCE_LABELS[row.type] ?? row.type },
  {
    header: "mechanism",
    accessor: (row) => (row.mechanism ? getMechanismArchetypeLabel(row.mechanism) : ""),
  },
  { header: "peg", accessor: (row) => PEG_METADATA[row.peg]?.filterLabel ?? row.peg },
  { header: "supply_usd", accessor: (row) => row.supplyUsd ?? "" },
  { header: "peg_score", accessor: (row) => row.pegScore ?? "" },
  { header: "dews_score", accessor: (row) => row.dewsScore ?? "" },
  { header: "liquidity_score", accessor: (row) => row.liquidityScore ?? "" },
  { header: "safety_grade", accessor: (row) => row.safetyGrade ?? "" },
  { header: "safety_score", accessor: (row) => row.safetyScore ?? "" },
  { header: "safety_rating_status", accessor: (row) => row.ratingStatus ?? "" },
  { header: "safety_partial_evidence", accessor: (row) => describePartialEvidence(row)?.gaps.map(formatPartialEvidenceGap).join(" · ") ?? "" },
  // Export cause labels are a stable data contract, independent of reader-facing sentence copy.
  { header: "safety_gap_causes", accessor: (row) => row.partialEvidence?.causes.map(cause => cause === "A" ? "pipeline unavailable (A)" : "public data awaiting curation (B)").join("; ") ?? "" },
  { header: "safety_backing", accessor: (row) => row.safetyBackingScore ?? "" },
  { header: "safety_exit", accessor: (row) => row.safetyExitScore ?? "" },
  { header: "safety_control", accessor: (row) => row.safetyControlScore ?? "" },
  { header: "safety_evidence", accessor: (row) => row.safetyEvidence },
  { header: "safety_weakest_pillar", accessor: (row) => row.safetyWeakestPillar ?? "" },
  { header: "safety_binding_cap", accessor: (row) => row.safetyBindingCapReason ?? "" },
  { header: "custody_model", accessor: (row) => row.custodyModel },
  // The reviewed label keeps "Upstream" for inherited exposure; the filter
  // vocabulary stays the legacy three-bucket projection.
  { header: "blacklistable", accessor: (row) => getResolvedBlacklistStatusLabel(row.id) ?? "" },
  {
    header: "mint_authority",
    accessor: (row) => MINT_AUTHORITY_STATUS_CONFIG[row.mintAuthority].spokenLabel,
  },
  { header: "mint_authority_score", accessor: (row) => row.mintAuthorityScore ?? "" },
  {
    header: "mint_authority_score_band",
    accessor: (row) => row.mintAuthorityScoreBand === null
      ? null
      : MINT_AUTHORITY_SCORE_FILTER_CONFIG[row.mintAuthorityScoreBand].label,
  },
  { header: "custodian_entities", accessor: (row) => row.directCustodianNames?.join("; ") ?? "" },
  { header: "infra_rails", accessor: (row) => row.infraNames?.join("; ") ?? "" },
  { header: "borrow_market_protocols", accessor: (row) => row.borrowProtocolIds?.join("; ") ?? "" },
  { header: "mica_status", accessor: (row) => row.micaStatus ?? "" },
  { header: "genius_status", accessor: (row) => row.geniusStatus ?? "" },
];

type LazyExportFeedState = "loaded" | "not-loaded" | "unavailable";

function resolveLazyExportFeedState(
  enabled: boolean,
  hasData: boolean,
  isLoading: boolean,
  error: unknown,
): LazyExportFeedState {
  if (hasData) return "loaded";
  if (!enabled) return "not-loaded";
  if (error || !isLoading) return "unavailable";
  return "not-loaded";
}

function buildScreenerExportColumns(
  yieldFeedState: LazyExportFeedState,
  redemptionFeedState: LazyExportFeedState,
): CsvColumn<ScreenerRow>[] {
  return [
    ...BASE_EXPORT_COLUMNS,
    {
      header: "yield_apy_30d",
      accessor: (row) => (yieldFeedState === "loaded" ? (row.yieldApy30d ?? "") : yieldFeedState),
    },
    {
      header: "pys_score",
      accessor: (row) => (yieldFeedState === "loaded" ? (row.pysScore ?? "") : yieldFeedState),
    },
    {
      header: "redemption_route_family",
      accessor: (row) =>
        redemptionFeedState === "loaded" ? (row.redemptionRouteFamily ?? "") : redemptionFeedState,
    },
  ];
}

export function ScreenerClient({
  crossDomainPayload = EMPTY_SCREENER_CROSS_DOMAIN_PAYLOAD,
}: {
  crossDomainPayload?: ScreenerCrossDomainPayload;
} = {}) {
  const hasHydrated = useHydrated();
  const logos = logosById;
  const crossDomainIndex = useMemo(
    () => hydrateScreenerCrossDomainIndex(crossDomainPayload),
    [crossDomainPayload],
  );
  const {
    data: stablecoinsData,
    isLoading: isStablecoinsLoading,
    dataUpdatedAt: stablecoinsUpdatedAt,
    error: stablecoinsError,
    refetch: refetchStablecoins,
    meta: stablecoinsMeta,
  } = useStablecoins();
  const {
    data: pegData,
    isLoading: isPegLoading,
    dataUpdatedAt: pegUpdatedAt,
    error: pegError,
    refetch: refetchPeg,
    meta: pegMeta,
  } = usePegSummary();
  const {
    data: reportData,
    isLoading: isReportLoading,
    dataUpdatedAt: reportUpdatedAt,
    error: reportError,
    refetch: refetchReport,
    meta: reportMeta,
  } = useReportCardsV9Table();
  const {
    data: stressData,
    isLoading: isStressLoading,
    dataUpdatedAt: stressUpdatedAt,
    error: stressError,
    refetch: refetchStress,
    meta: stressMeta,
  } = useStressSignals();
  const {
    data: dexData,
    isLoading: isDexLoading,
    dataUpdatedAt: dexUpdatedAt,
    error: dexError,
    refetch: refetchDex,
    meta: dexMeta,
  } = useDexLiquidityTable();

  // Shares the peg-summary and stress entries above; adds only the DDR verdicts.
  const { byId: coinStates, clockReady } = useCoinStates();

  const { state: filters, replaceState: setFilters } = useUrlState(SCREENER_URL_SCHEMA, {
    enabled: hasHydrated,
    fallback: SCREENER_FILTER_DEFAULTS,
  });

  const [exportSourcesRequested, setExportSourcesRequested] = useState(false);
  const yieldEnabled = hasHydrated && (filters.yieldMin > 0 || filters.pysMin > 0 || exportSourcesRequested);
  const redemptionEnabled = hasHydrated && (filters.redemptionFamily.length > 0 || exportSourcesRequested);

  const {
    data: yieldData,
    meta: yieldMeta,
    isLoading: isYieldLoading,
    error: yieldError,
  } = useLiveYieldRankings(useYieldRankingsSummary({ enabled: yieldEnabled }));
  const {
    data: redemptionData,
    meta: redemptionMeta,
    isLoading: isRedemptionLoading,
    error: redemptionError,
  } = useRedemptionBackstops({ enabled: redemptionEnabled });

  const yieldExportState = resolveLazyExportFeedState(
    yieldEnabled,
    yieldData != null,
    isYieldLoading,
    yieldError,
  );
  const redemptionExportState = resolveLazyExportFeedState(
    redemptionEnabled,
    redemptionData != null,
    isRedemptionLoading,
    redemptionError,
  );
  const exportColumns = useMemo(
    () => buildScreenerExportColumns(yieldExportState, redemptionExportState),
    [yieldExportState, redemptionExportState],
  );

  // Normalize legacy singular deep-link aliases (e.g. `/screener/?mechanism=cdp`)
  // into the canonical plural URL schema, once after hydration. Pins
  // `lifecycle=active` when arriving via a mechanism
  // deep-link without an explicit lifecycle so deep-linked views don't
  // accidentally include pre-launch or frozen coins.
  const aliasNormalizedRef = useRef(false);
  useEffect(() => {
    if (!hasHydrated || aliasNormalizedRef.current) return;
    aliasNormalizedRef.current = true;
    if (typeof window === "undefined") return;

    const params = new URLSearchParams(window.location.search);
    if (!normalizeScreenerDeepLinkAliases(params)) return;

    const qs = params.toString();
    const nextSearch = qs ? `?${qs}` : "";
    window.history.replaceState(null, "", `${window.location.pathname}${nextSearch}${window.location.hash}`);
  }, [hasHydrated]);

  const { searchParams, replaceParams, getParam, setParam } = useUrlFilters();
  const { searchInput, setSearchInput, deferredSearch } = useUrlSearchSync("screener", { getParam, setParam });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const resetFilters = useCallback(() => {
    setSearchInput("");
    replaceParams((params) => {
      for (const key of [...Object.keys(SCREENER_URL_SCHEMA), "q", "sort", "dir"]) params.delete(key);
    });
  }, [replaceParams, setSearchInput]);

  const handleToggleSelect = useCallback((coinId: string) => {
    setSelectedIds((prev) => (prev.includes(coinId) ? prev.filter((id) => id !== coinId) : [...prev, coinId]));
  }, []);

  const handleToggleSelectPage = useCallback((pageIds: readonly string[], checked: boolean) => {
    setSelectedIds((prev) => {
      if (checked) {
        const merged = new Set(prev);
        for (const id of pageIds) merged.add(id);
        return Array.from(merged);
      }
      const pageSet = new Set(pageIds);
      return prev.filter((id) => !pageSet.has(id));
    });
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectedIds([]);
  }, []);

  // Source-local projections must not be rebuilt (or readmitted) whenever a
  // sibling query arrives.
  const pegById = useMemo(() => buildPegSummaryCoinMap(pegData?.coins), [pegData?.coins]);
  const yieldById = useMemo(
    () => new Map((yieldData?.rankings ?? []).map((entry) => [entry.id, entry])),
    [yieldData?.rankings],
  );
  const safetyProjection = useMemo(
    () => reportData ? buildV9SafetyTableMap(reportData, reportData.safetyScoreIdentity) : null,
    [reportData],
  );
  const safetyById = useMemo(
    () => safetyProjection?.status === "available" ? safetyProjection.value : {},
    [safetyProjection],
  );
  // A missing/inadmissible report-cards publication is not the same claim as
  // an admitted card with no published mint posture (which stays "nr").
  const safetyPublicationAvailable = safetyProjection?.status === "available";

  // Build only after a primary dataset is available, including retained data.
  // Optional score reads preserve unknown values until their sources arrive.
  const allRows = useMemo<ScreenerRow[]>(() => {
    if (!stablecoinsData?.peggedAssets) return [];
    const assetById = new Map(stablecoinsData.peggedAssets.map((asset) => [asset.id, asset]));

    const rows: ScreenerRow[] = [];
    for (const { meta, mechanism, mechanismIncluded, custodyModel, blacklistable, isTokenizedFund } of SCREENABLE_COINS) {
      const safety = safetyById[meta.id] ?? null;
      const suppressFundSafety = isTokenizedFund && safety?.ratingStatus !== "pipeline-gap";
      const asset = assetById.get(meta.id);
      const pegCoin = pegById.get(meta.id);
      const mintAuthorityScore = safetyPublicationAvailable
        ? resolveMintAuthorityScoreDisplay(safety?.mint)
        : null;
      const dewsBand = stressData?.signals[meta.id]?.band;
      rows.push({
        id: meta.id,
        name: meta.name,
        symbol: meta.symbol,
        lifecycle: meta.status ?? "active",
        isTokenizedFund,
        type: meta.flags.governance,
        mechanism,
        mechanismIncluded,
        peg: meta.flags.pegCurrency,
        supplyUsd: getCirculatingRawOrNull(asset),
        supplyChange30d: asset ? getSupplyChangePercent(asset, "month") : null,
        worstDeviationBps: pegCoin?.worstDeviationBps ?? null,
        // The registry peg unit owns the reference market; a NAV token has none to close.
        currentDeviationBps: resolveCurrentDeviationBps(asset, pegCoin, meta.flags.navToken ? null : meta.flags.pegCurrency),
        pegScore: pegCoin?.pegScore ?? null,
        dewsScore: stressData?.signals[meta.id]?.score ?? null,
        dewsBand: dewsBand !== undefined && isThreatBand(dewsBand) ? dewsBand : null,
        liquidityScore: dexData?.[meta.id]?.liquidityScore ?? null,
        safetyGrade: suppressFundSafety ? null : (safety?.grade ?? null),
        safetyScore: suppressFundSafety ? null : (safety?.score ?? null),
        ratingStatus: suppressFundSafety ? (safety ? "not-rated" : null) : (safety?.ratingStatus ?? null),
        partialEvidence: suppressFundSafety ? null : (safety?.partialEvidence ?? null),
        pillars: suppressFundSafety ? undefined : safety?.pillars,
        safetyBackingScore: suppressFundSafety ? null : (safety?.pillars.backing.score ?? null),
        safetyExitScore: suppressFundSafety ? null : (safety?.pillars.exit.score ?? null),
        safetyControlScore: suppressFundSafety ? null : (safety?.pillars.control.score ?? null),
        safetyEvidence: suppressFundSafety
          ? null
          : safety?.ratingStatus === "pipeline-gap"
            ? "pipeline-gap"
            : safety?.ratingStatus === "not-rated"
              ? "nr"
              : safety?.evidence.level ?? null,
        safetyWeakestPillar: suppressFundSafety ? null : (safety?.weakestPillar?.pillar ?? null),
        safetyWeakestScore: suppressFundSafety ? null : (safety?.weakestPillar?.score ?? null),
        safetyBindingCapReason: suppressFundSafety ? null : (safety?.bindingCapReason ?? null),
        custodyModel,
        blacklistable,
        mintAuthority: meta.mintAuthorityStatus ?? "unknown",
        mintAuthorityScore: mintAuthorityScore?.score ?? null,
        mintAuthorityScoreBand: mintAuthorityScore?.bandKey ?? null,
        mintAuthorityScoreLabel: mintAuthorityScore?.scoreLabel ?? null,
        mintAuthorityScoreBandLabel: mintAuthorityScore?.bandLabel ?? null,
        mintAuthorityScoreBadgeClassName: mintAuthorityScore?.badgeClassName ?? null,
        mintAuthorityScoreDetail: mintAuthorityScore?.detail ?? null,
        states: coinStates.get(meta.id),
        chains: meta.chainIds,
        directEntityIds: crossDomainIndex?.byCoinId.get(meta.id)?.directEntityIds,
        directCustodianIds: crossDomainIndex?.byCoinId.get(meta.id)?.directCustodianIds,
        directCustodianNames: crossDomainIndex?.byCoinId.get(meta.id)?.directCustodianNames,
        infraEntityIds: crossDomainIndex?.byCoinId.get(meta.id)?.infraEntityIds,
        infraNames: crossDomainIndex?.byCoinId.get(meta.id)?.infraNames,
        hasBorrowExposure: crossDomainIndex?.byCoinId.get(meta.id)?.hasBorrowExposure ?? false,
        borrowProtocolIds: crossDomainIndex?.byCoinId.get(meta.id)?.borrowProtocolIds,
        micaStatus: crossDomainIndex?.byCoinId.get(meta.id)?.micaStatus ?? null,
        geniusStatus: crossDomainIndex?.byCoinId.get(meta.id)?.geniusStatus ?? null,
        yieldApy30d: yieldById.get(meta.id)?.apy30d ?? yieldById.get(meta.id)?.currentApy ?? null,
        pysScore: yieldById.get(meta.id)?.pharosYieldScore ?? null,
        redemptionRouteFamily: redemptionData?.coins[meta.id]?.routeFamily ?? null,
      });
    }
    return rows;
  }, [stablecoinsData, pegById, safetyById, safetyPublicationAvailable, stressData, dexData, coinStates, crossDomainIndex, yieldById, redemptionData]);

  const scoreFilterDataState = resolveScreenerFilterDataState(filters, {
    dews: { loading: isStressLoading, hasData: stressData != null, error: stressError },
    report: { loading: isReportLoading, hasData: safetyProjection?.status === "available", error: reportError },
    peg: { loading: isPegLoading, hasData: pegData != null, error: pegError },
    liquidity: { loading: isDexLoading, hasData: dexData != null, error: dexError },
    // Deadline states wait for the visitor's day clock: loading until then, never zero matches.
    clock: { loading: !clockReady, hasData: clockReady },
    yield: { loading: isYieldLoading, hasData: yieldData != null, error: yieldError },
    redemption: { loading: isRedemptionLoading, hasData: redemptionData != null, error: redemptionError },
  });
  const normalizedSearch = deferredSearch.trim().toLowerCase();
  const filteredRows = useMemo(() => {
    if (scoreFilterDataState !== "ready") return [];
    const base = applyFilters(allRows, filters);
    if (!normalizedSearch) return base;
    return base.filter(
      (row) =>
        row.symbol.toLowerCase().includes(normalizedSearch) ||
        row.name.toLowerCase().includes(normalizedSearch) ||
        row.id.toLowerCase().includes(normalizedSearch),
    );
  }, [allRows, filters, normalizedSearch, scoreFilterDataState]);
  const hiddenFundMatchCount = useMemo(() => {
    if (scoreFilterDataState !== "ready" || filters.includeFunds || filters.coins.length > 0 || filteredRows.length > 0) {
      return 0;
    }
    const matchingFunds = applyFilters(allRows, { ...filters, includeFunds: true }).filter((row) => row.isTokenizedFund);
    if (!normalizedSearch) return matchingFunds.length;
    return matchingFunds.filter(
      (row) =>
        row.symbol.toLowerCase().includes(normalizedSearch) ||
        row.name.toLowerCase().includes(normalizedSearch) ||
        row.id.toLowerCase().includes(normalizedSearch),
    ).length;
  }, [allRows, filteredRows.length, filters, normalizedSearch, scoreFilterDataState]);
  const sortKeys: ScreenerSortKey[] = ["name", "supply", "pegScore", "dewsScore", "liquidityScore", "safetyScore", "mintAuthorityScore"];
  const sortKey = sortKeys.find((key) => key === searchParams.get("sort")) ?? "safetyScore";
  const sortDirection = searchParams.get("dir") === "asc" ? "asc" : "desc";
  const toggleSort = (key: ScreenerSortKey) => {
    const next = getNextSortState({ key: sortKey, direction: sortDirection }, key);
    replaceParams((params) => {
      if (next.key === "safetyScore") params.delete("sort");
      else params.set("sort", next.key);
      if (next.direction === "desc") params.delete("dir");
      else params.set("dir", next.direction);
    });
  };
  const getAriaSortValue = (key: string) => key !== sortKey ? "none" : sortDirection === "asc" ? "ascending" : "descending";
  const sortedRows = useMemo(
    () => sortScreenerRows(filteredRows, sortKey, sortDirection),
    [filteredRows, sortKey, sortDirection],
  );
  const hasStablecoinRows = stablecoinsData?.peggedAssets !== undefined;
  const dataState: NonNullable<TablePaginationProps["dataState"]> = !hasStablecoinRows
    ? (stablecoinsError || !isStablecoinsLoading ? "unavailable" : "loading")
    : scoreFilterDataState;
  const exportRows = dataState === "ready" ? sortedRows : [];

  const freshnessGroup = buildQueryFreshnessGroup([
    {
      preset: "stablecoins",
      data: stablecoinsData?.peggedAssets,
      dataUpdatedAt: stablecoinsUpdatedAt,
      error: stablecoinsError,
      hasData: hasStablecoinRows,
      meta: stablecoinsMeta,
      refetch: refetchStablecoins,
    },
    {
      preset: "pegSummary",
      data: pegData?.coins,
      dataUpdatedAt: pegUpdatedAt,
      error: pegError,
      hasData: pegData != null,
      meta: pegMeta,
      refetch: refetchPeg,
    },
    {
      preset: "reportCards",
      data: reportData?.cards,
      dataUpdatedAt: reportUpdatedAt,
      error: reportError,
      hasData: safetyProjection?.status === "available",
      meta: reportMeta,
      refetch: refetchReport,
    },
    {
      preset: "stressSignals",
      data: stressData?.signals,
      dataUpdatedAt: stressUpdatedAt,
      error: stressError,
      hasData: stressData != null,
      meta: stressMeta,
      refetch: refetchStress,
    },
    {
      preset: "dexLiquidity",
      data: dexData,
      dataUpdatedAt: dexUpdatedAt,
      error: dexError,
      hasData: dexData != null,
      meta: dexMeta,
      refetch: refetchDex,
    },
  ]);
  // Every live feed contributes exported columns, even when it is not needed
  // to evaluate the active predicates. Receipt times never date these values.
  const sourceGenerations: Record<string, string | null> = Object.fromEntries(
    Object.entries({
      stablecoins: stablecoinsMeta,
      "peg-summary": pegMeta,
      "report-cards": reportMeta,
      "stress-signals": stressMeta,
      "dex-liquidity": dexMeta,
      ...(yieldEnabled || yieldData != null ? { "yield-rankings": yieldMeta } : {}),
      ...(redemptionEnabled || redemptionData != null ? { "redemption-backstops": redemptionMeta } : {}),
    }).map(([source, meta]) => {
      const updatedAt = meta?.updatedAt;
      return [source, typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0
        ? new Date(updatedAt * 1000).toISOString()
        : null];
    }),
  );
  const generations = Object.values(sourceGenerations);
  // Conservative mixed-source convention: oldest producer, only if all known.
  const exportAsOfISO = generations.reduce<string | null>(
    (oldest, generation) => oldest === null || generation === null
      ? null : generation < oldest ? generation : oldest,
    generations[0] ?? null,
  ) ?? "unknown";

  const includeFundsScope = filters.includeFunds || filters.coins.length > 0;
  const totalTracked = includeFundsScope
    ? SCREENABLE_COINS.length
    : SCREENABLE_COINS.length - SCREENABLE_FUND_COUNT;
  const totalRows = hasStablecoinRows
    ? (includeFundsScope ? allRows.length : allRows.filter((row) => !row.isTokenizedFund).length)
    : totalTracked;
  const matchingRows = filteredRows.length;
  const active = hasActiveFilters(filters) || normalizedSearch.length > 0;
  // One coin-count story: the default screener universe is tracked stablecoins
  // (visible pre-launch and frozen rows included; tokenized funds opt-in via
  // `includeFunds`), unlike the active-only dashboard table. Policy-withheld
  // quarantined and delisted records remain detail-only.
  // The live matched count is the toolbar's One Beam (frost) figure.

  return (
    <div className="space-y-4">
      <ScreenerToolbar
        filters={filters}
        crossDomainIndex={crossDomainIndex}
        searchQuery={searchInput}
        onSearchChange={setSearchInput}
        matchingRows={matchingRows}
        totalRows={totalRows}
        fundCount={SCREENABLE_FUND_COUNT}
        dataState={dataState}
        onChange={setFilters}
        onReset={resetFilters}
        rightSlot={
          <TableExportMenu
            data={exportRows}
            columns={exportColumns}
            filename="screener"
            asOfISO={exportAsOfISO}
            sourceGenerations={sourceGenerations}
            endpoint="screener"
            // 9.1: the mint columns are the published V9 mint component, so
            // they are stamped with the safety-score identity. The retired
            // standalone mint-authority lane no longer produces this value.
            methodologyLabel={safetyPublicationAvailable && reportData
              ? `safety-score ${toMethodologyVersionLabel(reportData.safetyScoreIdentity.methodologyVersion)} (mint control columns included); mixed-source export, as-of oldest producer generation when all known`
              : "safety-score columns unavailable this run; mixed-source export, as-of oldest producer generation when all known"}
            triggerLabel={dataState === "loading" ? "Loading" : "Export"}
            triggerClassName="min-w-24"
            disabled={dataState !== "ready"}
            onOpenChange={(open) => {
              if (open) setExportSourcesRequested(true);
            }}
          />
        }
      />

      <section id="data" aria-label="Data table" tabIndex={-1} className="space-y-4">
        <QueryFreshnessNotices
          error={freshnessGroup.globalError}
          hasData={hasStablecoinRows}
          onRetry={freshnessGroup.refetchAll}
          queries={freshnessGroup.queries}
        />
        <ScreenerTable
          rows={sortedRows}
          logos={logos}
          dataState={dataState}
          onClearFilters={active ? resetFilters : undefined}
          hasActiveFilters={active}
          hiddenFundMatchCount={hiddenFundMatchCount}
          onIncludeFunds={hiddenFundMatchCount > 0 ? () => setFilters({ ...filters, includeFunds: true }) : undefined}
          sort={{ sortKey, sortDirection, toggleSort, getAriaSortValue }}
          selectedIds={selectedIds}
          onToggleSelect={handleToggleSelect}
          onToggleSelectPage={handleToggleSelectPage}
          onClearSelection={handleClearSelection}
        />
      </section>
    </div>
  );
}
