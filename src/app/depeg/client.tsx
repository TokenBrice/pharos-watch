"use client";

import { useMemo, useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { usePegSummary, useStressSignals } from "@/hooks/api-hooks";
import { useActiveDepegEvents, useInfiniteDepegEvents } from "@/hooks/use-depeg-events";
import { useDepegResolverSurfaces } from "@/hooks/use-depeg-resolver-surfaces";
import { useQuerySlice } from "@/hooks/use-query-slice";
import { logosById } from "@/lib/logos";
import { useUrlFilters } from "@/hooks/use-url-filters";
import { QueryFreshnessNotices } from "@/components/query-freshness-notices";
import type { StaleQuery } from "@/components/stale-data-banner";
import { SectionErrorBoundary } from "@/components/section-error-boundary";
import { DepegOutlookHero } from "@/components/depeg/depeg-outlook-hero";
import {
  DepegControlBoard,
  isDepegStatusFilter,
  type DepegStatusFilter,
} from "@/components/depeg/depeg-control-board";
import { DEWSAlertFeed } from "@/components/dews/dews-alert-feed";
import { PageLoadingRowList } from "@/components/page-loading-skeleton";
import { isResolverBookAvailable, rankOpenIncidents } from "@/components/depeg/depeg-resolver-book-summary";
import { trackEvent, trackSearch } from "@/lib/analytics";
import { extractPendingDepegIncidents, mapPendingIncidentsByCoin } from "@/lib/depeg-incident-utils";
import { refetchQueryGroup } from "@/lib/query-refetch-group";
import type { ApiMeta } from "@/lib/api";
import {
  classifyOpenIncidentCoverage,
  classifyOpenIncidentEvidence,
  classifyOpenIncidentTier,
} from "@shared/lib/active-depegs";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { PegCurrency } from "@shared/types/core";
import type { GovernanceType } from "@shared/types/stablecoin-taxonomy";
import type { StressSignalsAllResponse } from "@shared/types/stress";
import { PEG_LABELS_SHORT, GOVERNANCE_LABELS, THREAT_BAND_ORDER, isThreatBand } from "@shared/lib/classification";
import type { DepegTrackerRow } from "@/lib/depeg-sort";
import { DepegContentLoadingState } from "./loading-state";
import { useStablecoins } from "@/hooks/use-stablecoins";
import { useOpenIncidentHorizonClock } from "@/hooks/use-minute-clock-sec";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "@/lib/request-lifecycle";

// A rejected lazy import stays rejected on remount. Offer a real page reload.
function SectionUnavailable({ id, name }: { id?: string; name: string }) {
  return (
    <div id={id} role="alert" data-nosnippet className="pharos-empty-note scroll-mt-24">
      {name} could not load.{" "}
      <button type="button" className="pharos-focus-ring underline" onClick={() => window.location.reload()}>
        Reload page
      </button>
    </div>
  );
}

// Keep the live outlook and board eager. Each secondary section loads only
// when its existing data or feature gate admits it, with a local placeholder.
const DepegResolverModule = dynamic(
  () => import("@/components/depeg/depeg-resolver-module").then((mod) => mod.DepegResolverModule),
  {
    ssr: false,
    loading: () => (
      <section id="recovery-forecast" aria-label="Depeg Duration Resolver" aria-busy="true" className="scroll-mt-24">
        <div aria-hidden="true"><PageLoadingRowList rowCount={4} /></div>
      </section>
    ),
  },
);
const DepegResolverReviewerModule = dynamic(
  () => import("@/components/depeg/depeg-resolver-reviewer-module").then((mod) => mod.DepegResolverReviewerModule),
  {
    ssr: false,
    loading: () => <div data-nosnippet role="status" className="pharos-empty-note">Loading forecast grading…</div>,
  },
);
const DepegFeed = dynamic(
  () => import("@/components/depeg/depeg-feed").then((mod) => mod.DepegFeed),
  {
    ssr: false,
    loading: () => (
      <div role="status" data-nosnippet>
        <span className="sr-only">Loading recent history…</span>
        <div aria-hidden="true"><PageLoadingRowList rowCount={3} /></div>
      </div>
    ),
  },
);

function isProducerClock(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * DEWS health ages by the oldest retained signal generation, not the newest one the transport
 * stamps, keeping its verdict, warning, budgets and dependencies. An explicit-null transport clock
 * stays unknown; without a body clock the transported or body producer clock stands, never receipt.
 */
function selectDewsHealthClock(
  data: StressSignalsAllResponse | undefined,
  meta: ApiMeta | null,
): Pick<StaleQuery, "dataUpdatedAt" | "meta"> {
  if (meta?.updatedAt === null) return { dataUpdatedAt: 0, meta };
  const oldest = data?.oldestComputedAt;
  if (isProducerClock(oldest) && typeof meta?.updatedAt === "number") {
    const ageSeconds = typeof meta.ageSeconds === "number" ? meta.ageSeconds : 0;
    return {
      dataUpdatedAt: oldest * 1000,
      meta: { ...meta, updatedAt: oldest, ageSeconds: Math.max(0, ageSeconds + meta.updatedAt - oldest) } as ApiMeta,
    };
  }
  const bodyClock = isProducerClock(oldest) ? oldest : isProducerClock(data?.updatedAt) ? data.updatedAt : null;
  return { dataUpdatedAt: bodyClock == null ? 0 : bodyClock * 1000, meta };
}

/**
 * Holds the typed query beside the board: the URL-backed query arrives through
 * an interruptible render, so a keystroke must not wait on it (or on the hero).
 */
function DepegBoardWithSearchDraft({
  searchQuery,
  onSearchChange,
  onClearFilters,
  ...board
}: ComponentProps<typeof DepegControlBoard>) {
  const [draft, setDraft] = useState(searchQuery);
  const [syncedQuery, setSyncedQuery] = useState(searchQuery);
  if (syncedQuery !== searchQuery) {
    setSyncedQuery(searchQuery);
    setDraft(searchQuery);
  }
  return (
    <DepegControlBoard
      {...board}
      searchQuery={draft}
      onSearchChange={(value) => {
        setDraft(value);
        onSearchChange(value);
      }}
      onClearFilters={() => {
        setDraft("");
        onClearFilters();
      }}
    />
  );
}

export function DepegClient({ preview, stageClassName }: { preview?: React.ReactNode; stageClassName?: string } = {}) {
  // Ticks so an open session's board keeps its relative event ages current; a
  // mount-time timestamp would freeze them in whatever state they loaded in.
  const [nowSeconds, setNowSeconds] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = setInterval(() => setNowSeconds(Math.floor(Date.now() / 1000)), 60_000);
    return () => clearInterval(timer);
  }, []);
  const {
    data: pegData,
    error: pegError,
    dataUpdatedAt: pegUpdatedAt,
    meta: pegMeta,
    refetch: refetchPeg,
  } = usePegSummary();
  // Radar sizing is independent of the peg-summary response and its loading shell.
  const { data: stablecoinsData, error: stablecoinsError } = useStablecoins();
  // Circulating USD for exposure ranking and cap labels: undefined while the first
  // read is in flight, an empty map after a failed one (every cap unavailable).
  const marketCapById = useMemo(() => {
    const assets = stablecoinsData?.peggedAssets;
    if (assets) return new Map(assets.map((coin) => [coin.id, getCirculatingRawOrNull(coin)]));
    return stablecoinsError ? new Map<string, number | null>() : undefined;
  }, [stablecoinsData, stablecoinsError]);
  const {
    data: dewsData,
    error: dewsError,
    meta: dewsMeta,
    refetch: refetchDews,
  } = useStressSignals();
  const {
    data: eventsData,
    error: eventsError,
    dataUpdatedAt: eventsUpdatedAt,
    meta: eventsMeta,
    refetch: refetchEvents,
  } = useInfiniteDepegEvents({ includePending: true });
  // Detail for open incidents only: legacy evidence fallback when `/api/peg-summary` omits `openIncidents`.
  const { data: activeEventsData } = useActiveDepegEvents({
    enabled: pegData != null && pegData.openIncidents === undefined,
  });
  const { resolverEnabled, resolverReviewerEnabled, resolver, resolverReview } = useDepegResolverSurfaces();
  const resolverSlice = useQuerySlice(resolver);
  const resolverReviewSlice = useQuerySlice(resolverReview);
  const resolverData = resolverSlice.data;
  const resolverReviewData = resolverReviewSlice.data;
  const pegPending = pegData == null && pegError == null;
  const dewsPending = dewsData == null && dewsError == null;
  const eventsPending = eventsData == null && eventsError == null;
  const resolverPending = resolverEnabled && resolverData == null && resolverSlice.error == null;
  const reviewPending = resolverReviewerEnabled && resolverReviewData == null && resolverReviewSlice.error == null;
  const heroPending = pegPending || dewsPending || eventsPending || resolverPending || reviewPending;
  const [heroReleased, setHeroReleased] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setHeroReleased(true), DEFAULT_REQUEST_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!heroPending) {
      // A settled external read must latch before a no-data retry can clear its error.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHeroReleased(true);
    }
  }, [heroPending]);
  const showInitialSkeleton = heroPending && !heroReleased;
  const logos = logosById;
  const router = useRouter();

  // Unified filter state (shared by the control board's filters and its rows)
  const { getParam, setParam, setParams } = useUrlFilters({ interruptible: true });
  const rawPeg = getParam("peg", "all");
  const pegFilter: PegCurrency | "all" = rawPeg === "all" || rawPeg in PEG_LABELS_SHORT ? rawPeg as PegCurrency | "all" : "all";
  const rawType = getParam("type", "all");
  const typeFilter: GovernanceType | "all" = rawType === "all" || rawType in GOVERNANCE_LABELS ? rawType as GovernanceType | "all" : "all";
  const rawStatus = getParam("status", "all");
  const statusFilter: DepegStatusFilter = isDepegStatusFilter(rawStatus) ? rawStatus : "all";
  const searchQuery = getParam("q");

  const setPegFilter = useCallback((v: PegCurrency | "all") => {
    trackEvent("filter_applied", { page: "depeg", filter_type: "peg", filter_value: v });
    setParam("peg", v);
  }, [setParam]);
  const setTypeFilter = useCallback((v: GovernanceType | "all") => {
    trackEvent("filter_applied", { page: "depeg", filter_type: "type", filter_value: v });
    setParam("type", v);
  }, [setParam]);
  const setStatusFilter = useCallback((v: DepegStatusFilter) => {
    trackEvent("filter_applied", { page: "depeg", filter_type: "status", filter_value: v });
    setParam("status", v);
  }, [setParam]);
  const setSearchQuery = useCallback((v: string) => {
    trackSearch("depeg", v.length);
    setParam("q", v);
  }, [setParam]);
  const clearBoardFilters = useCallback(() => {
    trackEvent("filter_applied", { page: "depeg", filter_type: "all", filter_value: "clear" });
    setParams({ peg: "all", type: "all", status: "all", q: "" });
  }, [setParams]);

  // Filter peg coins (shared between table + heatmap)
  const filteredPegCoins = useMemo(
    () =>
      (pegData?.coins ?? []).filter((c) => {
        if (pegFilter !== "all" && c.pegCurrency !== pegFilter) return false;
        if (typeFilter !== "all" && c.governance !== typeFilter) return false;
        if (searchQuery) {
          const q = searchQuery.toLowerCase();
          if (!c.name.toLowerCase().includes(q) && !c.symbol.toLowerCase().includes(q)) return false;
        }
        return true;
      }),
    [pegData, pegFilter, typeFilter, searchQuery],
  );
  const pendingIncidents = useMemo(() => extractPendingDepegIncidents(eventsData), [eventsData]);
  const pendingByCoin = useMemo(() => mapPendingIncidentsByCoin(pendingIncidents), [pendingIncidents]);

  const openIncidentMap = pegData?.openIncidents;
  const openIncidentsAsOfSec = pegData?.openIncidentsAsOfSec;
  const clockSec = nowSeconds > 0 ? nowSeconds : (openIncidentsAsOfSec ?? 0);
  const horizonClockSec = useOpenIncidentHorizonClock(
    openIncidentMap,
    openIncidentsAsOfSec,
    clockSec,
    refetchPeg,
  );

  // Merge peg coins with DEWS data for table rows
  const tableRows = useMemo((): DepegTrackerRow[] => {
    const activeEvents = activeEventsData?.events;
    return filteredPegCoins.map((coin) => {
      const incident = openIncidentMap?.[coin.id];
      return {
        coin,
        dews: dewsData?.signals?.[coin.id] ?? null,
        pendingIncident: pendingByCoin.get(coin.id) ?? null,
        openIncidentEvidence: coin.activeDepeg
          ? openIncidentMap !== undefined
            ? classifyOpenIncidentCoverage(incident?.coverage, clockSec)
            : activeEvents != null
              ? classifyOpenIncidentEvidence(activeEvents, coin.id, clockSec)
              : null
          : null,
        openIncidentTier: coin.activeDepeg ? classifyOpenIncidentTier(incident, horizonClockSec) : null,
        openIncidentStartedAt: coin.activeDepeg ? (incident?.startedAt ?? null) : null,
        marketCapUsd: marketCapById ? marketCapById.get(coin.id) ?? null : undefined,
      };
    });
  }, [filteredPegCoins, dewsData, pendingByCoin, openIncidentMap, activeEventsData, clockSec, horizonClockSec, marketCapById]);
  const trackedIds = useMemo(
    () => (pegData?.coins ? new Set(pegData.coins.map((coin) => coin.id)) : undefined),
    [pegData],
  );
  // Coins with an open confirmed incident. Same response as the hero's headline count,
  // though the headline excludes NAV tokens while this set does not — see the
  // eligibility note in docs/depeg-page.md.
  const activeDepegIds = useMemo(
    () => new Set((pegData?.coins ?? []).filter((coin) => coin.activeDepeg).map((coin) => coin.id)),
    [pegData],
  );
  const recentClosedEvents = useMemo(
    () => (eventsData?.events ?? []).filter((event) => event.endedAt !== null),
    [eventsData],
  );
  // The census the headline counts, ranked by materiality and holder exposure for the hero's named rows.
  const rankedOpenIncidents = useMemo(
    () => pegData
      ? rankOpenIncidents(
        pegData.coins,
        resolverEnabled && isResolverBookAvailable(resolverData) ? resolverData.rows : [],
        marketCapById ?? null,
        openIncidentMap,
        clockSec,
        activeEventsData?.events,
        horizonClockSec,
      )
      : null,
    [pegData, resolverEnabled, resolverData, marketCapById, openIncidentMap, clockSec, activeEventsData?.events, horizonClockSec],
  );

  // The worker answers an unreadable DEWS publication with an empty `signals`
  // map and `updatedAt: 0`; that is an absent read, not a calm measurement.
  const dewsAvailable = (dewsData?.updatedAt ?? 0) > 0;

  // Coins at ALERT+ on DEWS, scoped to the peg-catalog ids the route tracks.
  const dewsAlertCount = useMemo(() => {
    const signals = dewsData?.signals;
    if (!dewsAvailable || !signals || !trackedIds) return null;
    let count = 0;
    for (const [id, entry] of Object.entries(signals)) {
      if (trackedIds && !trackedIds.has(id)) continue;
      if (!isThreatBand(entry.band)) continue;
      if ((THREAT_BAND_ORDER[entry.band] ?? 0) >= THREAT_BAND_ORDER.ALERT) count += 1;
    }
    return count;
  }, [dewsAvailable, dewsData, trackedIds]);

  const handleRowClick = useCallback((id: string) => {
    router.push(buildStablecoinUrl(id));
  }, [router]);
  const globalError =
    pegError ??
    dewsError ??
    eventsError ??
    (resolverEnabled ? resolverSlice.error : null) ??
    (resolverReviewerEnabled ? resolverReviewSlice.error : null);
  const handleRetry = useCallback(() => {
    return refetchQueryGroup([
      refetchPeg,
      refetchDews,
      refetchEvents,
      ...(resolverEnabled ? [resolver.refetch] : []),
      ...(resolverReviewerEnabled ? [resolverReview.refetch] : []),
    ]);
  }, [
    refetchDews,
    refetchEvents,
    refetchPeg,
    resolver.refetch,
    resolverReview.refetch,
    resolverEnabled,
    resolverReviewerEnabled,
  ]);
  const freshnessQueries: StaleQuery[] = [
    { preset: "pegSummary", dataUpdatedAt: pegUpdatedAt, error: pegError, hasData: !!pegData?.coins?.length, meta: pegMeta },
    { preset: "stressSignals", ...selectDewsHealthClock(dewsData, dewsMeta), error: dewsError, hasData: dewsAvailable },
    { preset: "depegEvents", dataUpdatedAt: eventsUpdatedAt, error: eventsError, hasData: eventsData != null, meta: eventsMeta },
  ];
  if (resolverEnabled) {
    freshnessQueries.push({
      preset: "depegResolver",
      dataUpdatedAt: resolverSlice.dataUpdatedAt,
      error: resolverSlice.error,
      hasData: resolverData != null,
      meta: resolverSlice.meta,
    });
  }
  if (resolverReviewerEnabled) {
    freshnessQueries.push({
      preset: "depegResolverReview",
      dataUpdatedAt: resolverReviewSlice.dataUpdatedAt,
      error: resolverReviewSlice.error,
      hasData: resolverReviewData != null,
      meta: resolverReviewSlice.meta,
    });
  }

  // The ledger mounts after the browser's own anchor jump on a cold load (behind
  // the loading state), so align a `#forecast-grading` entry once it is in the DOM.
  const gradingScrollPending = useRef(true);
  useEffect(() => {
    if (!gradingScrollPending.current || showInitialSkeleton) return;
    gradingScrollPending.current = false;
    if (window.location.hash !== "#forecast-grading") return;
    document.getElementById("forecast-grading")?.scrollIntoView?.();
  }, [showInitialSkeleton]);

  // Either live read supersedes the dated bands, even if the other source fails.
  const fallback = !pegData && !dewsAvailable ? preview : null;
  if (showInitialSkeleton) {
    return <div className={stageClassName}>{fallback ?? <DepegContentLoadingState />}</div>;
  }

  const pipelineSteps = [
    { href: "#dews-radar", label: "1. Early Stress (DEWS)" },
    { href: "#live-outlook", label: "2. Live Incidents" },
    ...(resolverEnabled ? [{ href: "#recovery-forecast", label: "3. Recovery Forecast (DDR)" }] : []),
    { href: "#peg-history", label: resolverEnabled ? "4. Peg History" : "3. Peg History" },
  ];
  const pegAsOfSec = pegMeta?.updatedAt ?? (pegUpdatedAt > 0 ? Math.floor(pegUpdatedAt / 1000) : null);

  return (
    <div className="space-y-6">
      {fallback}
      <QueryFreshnessNotices
        error={globalError}
        hasData={!!pegData?.coins?.length}
        onRetry={handleRetry}
        queries={freshnessQueries}
      />

      {/* 4-stage pipeline orientation strip anchored to route sections */}
      <nav
        aria-label="Depeg monitoring pipeline"
        className="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg border border-border/60 bg-muted/25 px-3 py-1.5 text-xs"
      >
        {pipelineSteps.map((step, index) => (
          <span key={step.href} className="inline-flex items-center gap-1.5">
            {index > 0 ? (
              <span aria-hidden="true" className="text-muted-foreground/60">
                →
              </span>
            ) : null}
            <a
              href={step.href}
              className="pharos-focus-ring inline-flex min-h-11 items-center rounded-md px-2 py-1 font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground sm:min-h-7 sm:py-0.5"
            >
              {step.label}
            </a>
          </span>
        ))}
      </nav>

      {/* Signature hero strictly scoped to Now: confirmed incidents, worst live
          move, awaiting confirmations, DEWS radar and alert queue. Recovery
          forecasts (DDR) and track record (DDRR) live in DepegResolverModule below. */}
      <DepegOutlookHero
        pendingSources={{ peg: pegPending, pegCatalog: dewsAvailable && pegPending, dews: dewsPending && (pegData != null || pegError == null), radar: dewsPending, events: eventsPending }}
        stats={pegData?.summary}
        activeDepegIds={activeDepegIds}
        catalogCount={pegData?.coins ? pegData.coins.length : null}
        pendingCount={eventsData ? pendingIncidents.length : null}
        openIncidents={rankedOpenIncidents}
        openIncidentMap={openIncidentMap}
        clockSec={horizonClockSec}
        dewsAlertCount={dewsAlertCount}
        logos={logos}
        alertQueue={(reserveSpace) =>
          dewsAvailable || dewsPending ? (
            <SectionErrorBoundary name="dews-alert-feed">
              <DEWSAlertFeed signals={dewsData?.signals} logos={logos} allowedIds={trackedIds} embedded reserveSpace={reserveSpace} />
            </SectionErrorBoundary>
          ) : null
        }
      />

      {/* Recovery forecasts: the most urgent incidents, full book on demand,
          with DDR outlook and DDRR track-record summaries in the header. */}
      {resolverEnabled ? (
        <SectionErrorBoundary name="depeg-resolver" fallback={<SectionUnavailable id="recovery-forecast" name="Recovery forecasts" />}>
          <DepegResolverModule
            data={resolverData}
            logos={logos}
            marketCaps={marketCapById}
            openIncidents={openIncidentMap}
            clockSec={horizonClockSec}
            review={resolverReviewerEnabled ? resolverReviewData?.summary ?? null : null}
            resolverPending={resolverPending}
            reviewPending={reviewPending}
          />
        </SectionErrorBoundary>
      ) : null}

      {/* The universe workbench: filters, sorts, exact per-coin values. Every row
          comes from the peg summary, so an absent read hides the board instead
          of rendering a manufactured empty catalog. */}
      {pegData != null ? (
        <SectionErrorBoundary name="depeg-table">
          <DepegBoardWithSearchDraft
            rows={tableRows}
            logos={logos}
            pegFilter={pegFilter}
            typeFilter={typeFilter}
            statusFilter={statusFilter}
            searchQuery={searchQuery}
            onPegFilterChange={setPegFilter}
            onTypeFilterChange={setTypeFilter}
            onStatusFilterChange={setStatusFilter}
            onSearchChange={setSearchQuery}
            onClearFilters={clearBoardFilters}
            onRowClick={handleRowClick}
            nowSeconds={clockSec}
            asOfSec={pegAsOfSec}
          />
        </SectionErrorBoundary>
      ) : null}

      {/* Model accountability: audit evidence, collapsed behind a 1-row disclosure
          by default; the resolver header's track-record block links here. */}
      {resolverReviewerEnabled ? (
        <section id="forecast-grading" aria-label="Forecast grading" className="scroll-mt-24">
          <SectionErrorBoundary name="depeg-resolver-reviewer" fallback={<SectionUnavailable name="Forecast grading" />}>
            <DepegResolverReviewerModule
              data={resolverReviewData}
              error={resolverReview.error}
              logos={logos}
            />
          </SectionErrorBoundary>
        </section>
      ) : null}

      {/* History handoff. The permanent archive preview and FAQ follow as server
          content from page.tsx. An absent first page hides the card instead of
          claiming a settled empty history. */}
      <div id="peg-history" className="scroll-mt-24">
        {eventsData != null ? (
          <SectionErrorBoundary name="depeg-feed" fallback={<SectionUnavailable name="Recent history" />}>
            <DepegFeed
              title="Recent resolved detections"
              events={recentClosedEvents}
              logos={logos}
              emptyMessage="No confirmed depeg history in this view."
            />
            <div className="mt-2 flex justify-end">
              <Link
                href="/timeline/?type=depeg.*"
                className="pharos-focus-ring text-xs text-muted-foreground hover:text-foreground"
              >
                Open the full Timeline stream →
              </Link>
            </div>
          </SectionErrorBoundary>
        ) : null}
      </div>

    </div>
  );
}
