"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowLeftRight } from "lucide-react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { LazySection } from "@/components/lazy-section";
import { QueryErrorNotice } from "@/components/query-error-notice";
import { DataHealthBanner } from "@/components/data-health-banner";
import { NoticeStack, placeCoinNotices } from "@/components/coin-notice";
import { useUtcDayNowMs } from "@/hooks/use-utc-day-clock";
import { isSpentDeadline, noticeAppliesToScope } from "@shared/lib/coin-state";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { DetailSectionTitle } from "@/components/module-shell/section-title";
import { SafetyGradeBadge } from "@/components/safety-scores/safety-grade-badge";
import { PysBreakdown } from "@/components/yield/pys-breakdown";
import { YieldSourceRiskCard } from "@/components/yield/yield-source-risk-card";
import { YieldWatchlistStar } from "@/components/yield/yield-watchlist-star";
import { useYieldHistory, useYieldRankings } from "@/hooks/api-hooks";
import { useUrlFilters } from "@/hooks/use-url-filters";
import { useFreshnessBoundary } from "@/hooks/use-freshness-boundary";
import {
  formatYieldWarningSignal,
  formatYieldWarningSignalDescription,
} from "@/lib/yield-constants";
import {
  buildYieldDetailModel,
  type YieldDetailReadyModel,
} from "@/components/yield/yield-detail-section-model";
import { useLiveYieldRankings, useYieldCoinRankings } from "@/hooks/use-yield-source-clock";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { StablecoinStaticMeta } from "@/lib/stablecoin-static-meta";
import { getLogoSrc, logosById } from "@/lib/logos";
import { toTimestampMs } from "@/lib/time";
import { deriveDataHealth, isPublicWarning } from "@/lib/data-health";
import { DATA_SURFACE_DESCRIPTORS } from "@shared/lib/data-surface-descriptors";
import { classifyApyChange } from "@/lib/yield-change-attribution";
import {
  buildYieldPeerRailModel,
  type YieldPeerRailModel,
  type YieldPeerRelation,
  type YieldPeerSafetyBand,
} from "@/lib/yield-peers";
import {
  CLIENT_TRACKED_META_BY_ID as TRACKED_META_BY_ID,
} from "@shared/lib/stablecoins/client-registry";
import { isClientTokenizedFundId } from "@shared/lib/stablecoins/aggregate-client-registry";
import { loadClientStablecoinDetail } from "@shared/lib/stablecoins/client-detail";
import type { StablecoinClientAlert, StablecoinClientDetailMeta } from "@shared/types/stablecoin-client-meta";
import type { CoinNotice } from "@shared/types/stablecoin-meta-primitives";
import { formatChartDate, formatPercent, formatScore } from "@shared/lib/format";
import { BACKING_LABELS, GOVERNANCE_LABELS, PEG_LABELS_SHORT, getProfilePegLabel, YIELD_TYPE_LABELS } from "@shared/lib/classification";
import { hasExpectedYieldCoverage } from "@shared/lib/yield-auto-lending";
import type { YieldHistoryPoint } from "@shared/types/yield-evidence-schemas";
import { selectRowInvestmentWarningSignals } from "@/lib/yield-warning-signals";

// Keep each chart-bearing piece behind its own client import boundary. The
// shared Webpack recharts-vendor group deduplicates charts across these loaders.
const YieldHistoryChart = dynamic(
  () => import("@/components/yield/yield-history-chart").then((mod) => mod.YieldHistoryChart),
  {
    loading: () => <Skeleton className="h-[360px] w-full rounded-xl" />,
  },
);

const YieldChangeAttributionCard = dynamic(
  () => import("@/components/yield/yield-change-attribution-card").then((mod) => mod.YieldChangeAttributionCard),
  {
    loading: () => <Skeleton className="h-[120px] w-full rounded-xl" />,
  },
);

interface YieldAnalysisClientProps {
  id: string;
  staticCoin: StablecoinStaticMeta;
  logoSrc?: string;
  /** The coin's curated notices; the decision-critical ones lead the workbench. */
  notices?: readonly (CoinNotice | StablecoinClientAlert)[];
}

interface WarningSignalEvent {
  timestamp: number;
  signal: string;
  apy: number;
  sourceLabel: string | null;
}

/** One timeline row: occurrences of the same signal from the same source within
 * 24h of the newest occurrence collapse into a single entry with a count and
 * time range. The fixed anchor bounds the full span, even for hourly repeats
 * and interleaved signals (E26). */
interface WarningSignalGroup {
  signal: string;
  apy: number;
  sourceLabel: string | null;
  count: number;
  latestTimestamp: number;
  earliestTimestamp: number;
}

const WARNING_EVENT_BUCKET_MS = 24 * 60 * 60 * 1000;

interface SourceSwitchEvent {
  timestamp: number;
  apy: number;
  toSourceKey: string | null;
  toSourceLabel: string | null;
  fromSourceLabel: string | null;
}

const YIELD_PEER_RELATION_LABELS: Record<YieldPeerRelation, string> = {
  above: "Above",
  below: "Below",
  top: "Top peer",
};

const YIELD_PEER_SAFETY_BAND_LABELS: Record<YieldPeerSafetyBand, string> = {
  "80-plus": "80+ safety",
  "70-79": "70-79 safety",
  "60-69": "60-69 safety",
  "50-59": "50-59 safety",
  "under-50": "<50 safety",
  unknown: "unrated safety",
};

const YIELD_COMPARE_LINK_LIMIT = 4;

function buildYieldCompareHref(currentId: string, peerIds: readonly string[]): string {
  const ids: string[] = [];
  for (const id of [currentId, ...peerIds]) {
    if (ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= YIELD_COMPARE_LINK_LIMIT) break;
  }
  return `/yield/?compare=${encodeURIComponent(ids.join(","))}`;
}

function formatPeerCohortLabel(model: YieldPeerRailModel, staticCoin: StablecoinStaticMeta): string {
  const yieldTypeLabel = YIELD_TYPE_LABELS[model.currentYieldType] ?? model.currentYieldType;
  if (model.cohortKind === "same-peg") {
    // The cohort is selected by the registry peg currency, not by a NAV
    // token's resolved reference asset, so the label names that same bucket.
    const pegLabel = model.currentPeg
      ? PEG_LABELS_SHORT[model.currentPeg] ?? model.currentPeg
      : PEG_LABELS_SHORT[staticCoin.flags.pegCurrency] ?? staticCoin.flags.pegCurrency;
    return `${pegLabel} peg peers by PYS rank`;
  }
  if (model.cohortKind === "same-yield-type-safety") {
    return `${yieldTypeLabel} · ${YIELD_PEER_SAFETY_BAND_LABELS[model.currentSafetyBand]}`;
  }
  if (model.cohortKind === "same-yield-type") {
    return `${yieldTypeLabel} peers by PYS rank`;
  }
  return "Top yield rows by PYS rank";
}

function formatPeerSelectionNote(model: YieldPeerRailModel): string {
  const windowLabel = model.selectionMode === "neighbors" ? "nearest peers" : "top peers";
  return `${windowLabel} · ${model.cohortSize} row${model.cohortSize === 1 ? "" : "s"} in cohort`;
}

function YieldPeerRail({ model, currentId, staticCoin }: { model: YieldPeerRailModel; currentId: string; staticCoin: StablecoinStaticMeta }) {
  const compareSetHref = buildYieldCompareHref(
    currentId,
    model.items.map((item) => item.row.id),
  );

  return (
    <section className="pharos-card-shell px-4 py-3 sm:px-5" aria-labelledby="yield-peer-rail-title">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0">
          <p className="pharos-label">Peer rail</p>
          <h2 id="yield-peer-rail-title" className="text-base font-semibold tracking-tight text-foreground">
            Nearby yield context
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {formatPeerCohortLabel(model, staticCoin)} · {formatPeerSelectionNote(model)}
          </p>
        </div>
        <Link
          href={compareSetHref}
          className="pharos-control-pill inline-flex w-fit items-center gap-1.5 text-xs font-medium"
        >
          <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
          Compare set
        </Link>
      </div>

      <div className="mt-3 overflow-x-auto pb-1">
        <ul className="flex min-w-max gap-3">
          {model.items.map((item) => {
            const row = item.row;
            const compareHref = buildYieldCompareHref(currentId, [row.id]);
            return (
              <li
                key={`${row.id}-${item.relation}`}
                className="min-w-[220px] border-r border-border/60 pr-3 last:border-r-0"
              >
                <Link
                  href={compareHref}
                  className="pharos-focus-ring group block rounded-md px-2 py-2 transition-colors hover:bg-muted/45"
                  aria-label={`Compare ${row.symbol} with the current stablecoin on the yield leaderboard`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="pharos-numeric text-2xs text-muted-foreground">#{item.rank}</span>
                    <span className="text-2xs font-medium text-muted-foreground">
                      {YIELD_PEER_RELATION_LABELS[item.relation]}
                    </span>
                  </div>
                  <div className="mt-1 min-w-0">
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="truncate text-sm font-semibold text-foreground">{row.symbol}</span>
                      <span className="truncate text-xs text-muted-foreground">{row.name}</span>
                    </div>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-3">
                    <div>
                      <span className="block pharos-label">PYS</span>
                      <span className="pharos-numeric text-sm font-semibold text-foreground">
                        {row.pharosYieldScore != null ? formatScore(row.pharosYieldScore) : "—"}
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="block pharos-label">APY</span>
                      <span className="pharos-numeric text-sm font-semibold text-foreground">
                        {formatPercent(row.apy30d)}
                      </span>
                    </div>
                  </div>
                  <span className="mt-2 inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground transition-colors group-hover:text-foreground">
                    Compare
                    <ArrowLeftRight className="h-3 w-3" aria-hidden="true" />
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

function StablecoinYieldDetailHeader({
  staticCoin,
  logoSrc,
  model,
}: {
  staticCoin: StablecoinStaticMeta;
  logoSrc?: string;
  model: YieldDetailReadyModel | null;
}) {
  const ranking = model?.ranking ?? null;
  const isTokenizedFund = model?.isTokenizedFund ?? isClientTokenizedFundId(staticCoin.id);

  return (
    <section className="pharos-card-shell overflow-hidden px-4 py-4 sm:px-5">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 space-y-2">
          <div className="flex items-start gap-3">
            <StablecoinLogo src={logoSrc} name={staticCoin.name} size={56} />
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="pharos-page-title text-2xl sm:text-3xl">{staticCoin.name}</h1>
                <span className="font-mono tabular-nums text-base text-muted-foreground">{staticCoin.symbol}</span>
                {isTokenizedFund ? (
                  <span
                    className="inline-flex rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-2xs font-medium text-muted-foreground"
                    title="Tokenized fund — not graded on Safety Score"
                  >
                    Not graded
                  </span>
                ) : ranking?.safetyGrade ? (
                  <SafetyGradeBadge
                    grade={ranking.safetyGrade}
                    score={ranking.safetyScore}
                    size="sm"
                    versionTopic="safetyScore"
                    versionVariant="tooltip-only"
                  />
                ) : null}
                <YieldWatchlistStar stablecoinId={staticCoin.id} symbol={staticCoin.symbol} />
              </div>
              <p className="text-sm text-muted-foreground">
                {GOVERNANCE_LABELS[staticCoin.flags.governance] ?? staticCoin.flags.governance} ·{" "}
                {BACKING_LABELS[staticCoin.flags.backing] ?? staticCoin.flags.backing} ·{" "}
                {getProfilePegLabel(staticCoin.flags, staticCoin.pegReferenceSymbol)}
              </p>
              <p className="max-w-2xl text-sm text-muted-foreground">
                Source comparison, warning signals timeline, and source-switch history for {staticCoin.symbol}.
              </p>
            </div>
          </div>
        </div>

        {ranking && model ? (
          <div className="pharos-inset px-4 py-3 sm:min-w-[280px]">
            <p className="mb-2 pharos-label">
              Pharos Yield Score
            </p>
            <PysBreakdown
              mode="inline"
              score={ranking.pharosYieldScore}
              pysNullReason={ranking.pysNullReason}
              toneClass={model.pysColor}
              apy30d={ranking.apy30d}
              effectiveYield={model.pysBreakdown.effectiveYield}
              benchmarkAdjustment={model.pysBreakdown.benchmarkAdjustment}
              benchmarkSpread={model.pysBreakdown.benchmarkSpread}
              hurdleRebase={model.pysBreakdown.hurdleRebase}
              benchmarkLabel={ranking.benchmarkLabel}
              benchmarkSelectionMode={ranking.benchmarkSelectionMode}
              sourceRiskPenalty={model.pysBreakdown.sourceRiskPenalty}
              adjustedRiskPenalty={model.pysBreakdown.adjustedRiskPenalty}
              sustainabilityMult={model.pysBreakdown.sustainabilityMult}
              grade={ranking.safetyGrade}
              safetyScore={ranking.safetyScore}
              tokenizedFund={isTokenizedFund}
              sourceRiskDrivers={model.sourceRiskDrivers}
              scalingFactor={model.pysBreakdown.scalingFactor}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}

function YieldAnalysisFrame({
  id,
  staticCoin,
  logoSrc,
  notices,
  model,
  children,
}: YieldAnalysisClientProps & {
  model: YieldDetailReadyModel | null;
  children: ReactNode;
}) {
  // The dossier's alert set (danger, paused and deadline notices, never history or a spent
  // deadline) leads here too, above the yield figures: a closed deposit or a paused mint is the answer.
  const dayNowMs = useUtcDayNowMs();
  const nowSec = dayNowMs === null ? null : Math.floor(dayNowMs / 1000);
  const placed = placeCoinNotices(notices, { nowSec });
  const alerts = [...placed.critical, ...placed.paused, ...placed.rest.filter((notice) => notice.kind === "deadline" && noticeAppliesToScope(notice, null) && (nowSec === null || !isSpentDeadline(notice, nowSec)))];
  return (
    <div className="space-y-6">
      <nav aria-label={`${staticCoin.symbol} workspace navigation`} className="pharos-segmented w-fit">
        <Link
          href={buildStablecoinUrl(id)}
          className="pharos-focus-ring pharos-segmented-item min-h-11 px-3.5 text-sm md:min-h-8"
        >
          Dossier
        </Link>
        <span
          aria-current="page"
          className="pharos-segmented-item min-h-11 px-3.5 text-sm md:min-h-8"
        >
          Yield workbench
        </span>
      </nav>
      <NoticeStack notices={alerts} archive={TRACKED_META_BY_ID.get(id)?.status === "frozen"} />
      <StablecoinYieldDetailHeader staticCoin={staticCoin} logoSrc={logoSrc} model={model} />
      {children}
    </div>
  );
}

function EmptyStateCard({ title, message }: { title: string; message: string }) {
  return (
    <Card className="pharos-card-shell">
      <CardContent className="px-4 py-6">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        <p className="mt-2 text-sm text-muted-foreground">{message}</p>
      </CardContent>
    </Card>
  );
}

function deriveWarningEvents(history: YieldHistoryPoint[], isTokenizedFund = false): WarningSignalGroup[] {
  const events: WarningSignalEvent[] = [];
  for (const point of history) {
    const pointWarnings = selectRowInvestmentWarningSignals(point.warningSignals, isTokenizedFund);
    if (pointWarnings.length === 0) continue;
    const timestamp = toTimestampMs(point.date);
    if (!Number.isFinite(timestamp)) continue;
    for (const signal of pointWarnings) {
      events.push({
        timestamp,
        signal,
        apy: point.apy,
        sourceLabel: point.yieldSource ?? null,
      });
    }
  }
  events.sort((a, b) => b.timestamp - a.timestamp);
  const groups: WarningSignalGroup[] = [];
  const latestGroupByKey = new Map<string, WarningSignalGroup>();
  for (const event of events) {
    const key = `${event.signal}\u0000${event.sourceLabel ?? ""}`;
    const group = latestGroupByKey.get(key);
    if (group && group.latestTimestamp - event.timestamp <= WARNING_EVENT_BUCKET_MS) {
      group.count += 1;
      group.earliestTimestamp = event.timestamp;
    } else {
      const next: WarningSignalGroup = {
        signal: event.signal,
        apy: event.apy,
        sourceLabel: event.sourceLabel,
        count: 1,
        latestTimestamp: event.timestamp,
        earliestTimestamp: event.timestamp,
      };
      groups.push(next);
      latestGroupByKey.set(key, next);
    }
  }
  return groups.sort((a, b) => b.latestTimestamp - a.latestTimestamp);
}

function deriveSourceSwitchEvents(history: YieldHistoryPoint[]): SourceSwitchEvent[] {
  const events: SourceSwitchEvent[] = [];
  let previousSourceLabel: string | null = null;
  for (const point of history) {
    const currentSourceLabel = point.yieldSource ?? null;
    if (point.sourceSwitch) {
      const timestamp = toTimestampMs(point.date);
      if (!Number.isFinite(timestamp)) continue;
      events.push({
        timestamp,
        apy: point.apy,
        toSourceKey: point.sourceKey ?? null,
        toSourceLabel: currentSourceLabel,
        fromSourceLabel: previousSourceLabel,
      });
    }
    previousSourceLabel = currentSourceLabel;
  }
  return events.sort((a, b) => b.timestamp - a.timestamp);
}

export function YieldCoinWorkbench() {
  const { isReady, getParam } = useUrlFilters();
  const id = isReady ? getParam("id") : "";
  const coin = TRACKED_META_BY_ID.get(id);
  useEffect(() => {
    if (!coin) return;
    const previousTitle = document.title;
    const title = `${coin.symbol} Yield Workbench | Pharos`;
    document.title = title;
    return () => {
      if (document.title === title) document.title = previousTitle;
    };
  }, [coin]);

  if (!isReady) return <Skeleton className="h-[600px] w-full rounded-xl" />;
  if (!coin) {
    return (
      <div className="space-y-4">
        <h1 className="pharos-page-title">Yield workbench</h1>
        <p>{id ? "Stablecoin not found." : "Select a stablecoin to inspect its yield history."}</p>
        <Link href="/yield/" className="pharos-focus-ring underline underline-offset-4">Browse Yield Intelligence</Link>
      </div>
    );
  }

  return <YieldAnalysisClient key={id} id={id} staticCoin={coin} logoSrc={getLogoSrc(logosById, id)} />;
}

export default function YieldAnalysisClient({ id, staticCoin: initialCoin, logoSrc, notices }: YieldAnalysisClientProps) {
  const rankingsQuery = useLiveYieldRankings(useYieldRankings());
  const historyQuery = useYieldHistory(id, { days: 90, mode: "best" });
  const { getParam, replaceParams } = useUrlFilters();
  const [enrichment, setEnrichment] = useState<{
    status: "pending" | "loaded" | "unavailable";
    detail: StablecoinClientDetailMeta | null;
  }>({ status: "pending", detail: null });
  const coinDetail = enrichment.detail;
  const pegReference = coinDetail?.pegReferenceId && TRACKED_META_BY_ID.get(coinDetail.pegReferenceId);
  const staticCoin = pegReference ? { ...initialCoin, pegReferenceSymbol: pegReference.symbol } : initialCoin;
  const coin = TRACKED_META_BY_ID.get(id);
  const coinNotices = notices ?? (coinDetail ? coinDetail.notices : coin?.alerts);

  useEffect(() => {
    let cancelled = false;
    void loadClientStablecoinDetail(id).then((detail) => {
      if (!cancelled) setEnrichment({ status: "loaded", detail });
    }).catch(() => {
      // Retain any earlier enrichment, just as a pending import does across navigation.
      if (!cancelled) setEnrichment((previous) => ({ ...previous, status: "unavailable" }));
    });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const shouldHaveYieldData = coin ? hasExpectedYieldCoverage(coin) : false;
  const sourcesParam = getParam("sources");
  const requestedSourceKeys = useMemo(
    () =>
      sourcesParam
        .split(",")
        .map((key) => key.trim())
        .filter(Boolean),
    [sourcesParam],
  );
  const { data: agedRankings, sourceClock } = useYieldCoinRankings(
    rankingsQuery.data, id, rankingsQuery.meta, rankingsQuery.dataUpdatedAt,
  );
  const detailModel = useMemo(
    () =>
      buildYieldDetailModel(
        agedRankings,
        {
          stablecoinId: id,
          lifecycle: coin?.status ?? "active",
          shouldHaveYieldData,
          mode: "full-page",
          inactiveReason: coinDetail?.listingStatusReview?.reason,
        },
        requestedSourceKeys,
        sourceClock,
      ),
    [coin?.status, coinDetail?.listingStatusReview?.reason, id, agedRankings, requestedSourceKeys, shouldHaveYieldData, sourceClock],
  );
  const readyModel = detailModel.status === "ready" ? detailModel : null;
  const ranking = readyModel?.ranking ?? null;
  const showHistorySections = ranking !== null;

  useEffect(() => {
    // The target headings mount after rankings arrive on a cold load.
    if (showHistorySections) document.getElementById(window.location.hash.slice(1))?.scrollIntoView?.();
  }, [showHistorySections]);

  const peerRailModel = useMemo(
    () =>
      ranking
        ? buildYieldPeerRailModel({
            rankings: agedRankings?.rankings ?? [],
            currentId: id,
            currentRow: ranking,
          })
        : null,
    [id, ranking, agedRankings?.rankings],
  );

  const isTokenizedFund = isClientTokenizedFundId(id);
  const warningEvents = useMemo(
    () => deriveWarningEvents(historyQuery.data?.history ?? [], isTokenizedFund),
    [historyQuery.data, isTokenizedFund],
  );
  // Unreadable persisted warnings are unknown, not clean: no fetched point can prove an all-clear.
  const unreadableWarningPoints = useMemo(
    () => (historyQuery.data?.history ?? []).filter((point) => point.warningSignalsStatus === "unreadable").length,
    [historyQuery.data],
  );

  const sourceSwitchEvents = useMemo(
    () => deriveSourceSwitchEvents(historyQuery.data?.history ?? []),
    [historyQuery.data],
  );
  // Transport advisories and degraded clocks over retained history are operator signal (ADR-42).
  const hasHistoryData = historyQuery.data !== undefined;
  const historyHealthInput = {
    label: "Yield history",
    dataUpdatedAt: historyQuery.dataUpdatedAt,
    staleTime: DATA_SURFACE_DESCRIPTORS.yieldHistory.producerIntervalSec * 1000,
    hasData: hasHistoryData,
    error: historyQuery.error,
    meta: historyQuery.meta,
  };
  const historyNowMs = useFreshnessBoundary([historyHealthInput]);
  const historyHealth = deriveDataHealth(historyHealthInput, historyNowMs ?? historyQuery.dataUpdatedAt);
  const historyBanner = hasHistoryData && isPublicWarning(historyHealth)
    ? <DataHealthBanner entries={[historyHealth]} onRetry={() => { void historyQuery.refetch(); }} />
    : null;

  const apyChangeAttribution = useMemo(
    () =>
      ranking && historyQuery.data
        ? classifyApyChange({
            stablecoinId: id,
            history: historyQuery.data.history,
            decisionLedger: ranking.decisionLedger ?? null,
            yieldStability: ranking.yieldStability ?? null,
          })
        : null,
    [historyQuery.data, id, ranking],
  );

  const allSourceKeys = useMemo(() => {
    if (!readyModel) return undefined;
    const keys = readyModel.historySources.map((source) => source.sourceKey);
    return keys.length > 1 ? keys : undefined;
  }, [readyModel]);

  const overlaySourceKeys = sourcesParam && readyModel?.validatedSourceKeys.length
    ? readyModel.validatedSourceKeys
    : null;

  const chartSourceKeys = overlaySourceKeys ?? allSourceKeys;
  const showResetSources = overlaySourceKeys !== null;
  const resetSources = () => {
    replaceParams((params) => {
      params.delete("sources");
    });
  };

  const lifecycleHasRanking =
    detailModel.status === "pre-launch" || detailModel.status === "inactive" ? detailModel.hasRanking : false;
  let stateBody: ReactNode = null;

  if (rankingsQuery.isLoading) {
    stateBody = (
      <>
        <Skeleton className="h-[420px] w-full rounded-xl" />
        <Skeleton className="h-[260px] w-full rounded-xl" />
      </>
    );
  } else if (rankingsQuery.error && !readyModel && !lifecycleHasRanking) {
    stateBody = (
      <QueryErrorNotice error={rankingsQuery.error instanceof Error ? rankingsQuery.error : null} hasData={false} />
    );
  } else if (detailModel.status === "pre-launch") {
    stateBody = (
      <EmptyStateCard
        title="Pre-launch: no yield data yet"
        message={`${staticCoin.name} is in pre-launch tracking. Yield history will appear here once the stablecoin is live and the cron has observed source data.`}
      />
    );
  } else if (detailModel.status === "inactive") {
    stateBody = (
      <EmptyStateCard
        title="Yield tracking inactive"
        message={detailModel.reason ?? "This asset is outside Pharos's active monitoring universe."}
      />
    );
  } else if (!readyModel || !ranking) {
    const reason = detailModel.status === "frozen"
      ? "This stablecoin is frozen; historical yield data is no longer being refreshed."
      : detailModel.status === "unavailable" && detailModel.shouldHaveYieldData
        ? "Yield tracking is expected for this stablecoin, but the latest ranking snapshot is not available yet."
        : "This stablecoin doesn't currently have yield data tracked. The protocol may not expose a yield-bearing pool, or the source is not on the curated allowlist.";
    stateBody = <EmptyStateCard title="No yield data available" message={reason} />;
  }

  if (stateBody) {
    return (
      <YieldAnalysisFrame id={id} staticCoin={staticCoin} logoSrc={logoSrc} notices={coinNotices} model={null}>
        {stateBody}
      </YieldAnalysisFrame>
    );
  }

  if (!readyModel || !ranking) return null;

  const currentWarningSignals = readyModel.warningSignals;

  return (
    <YieldAnalysisFrame id={id} staticCoin={staticCoin} logoSrc={logoSrc} notices={coinNotices} model={readyModel}>
      {peerRailModel ? <YieldPeerRail model={peerRailModel} currentId={id} staticCoin={staticCoin} /> : null}

      <YieldSourceRiskCard
        sourceLabel={readyModel.sourceExplorer.selectedSource.displayLabel}
        sourceRisk={readyModel.sourceExplorer.selectedSource.sourceRisk}
        sourceTvlUsd={readyModel.sourceExplorer.selectedSource.sourceTvlUsd}
        sourceTvlBasis={readyModel.sourceExplorer.selectedSource.sourceTvlBasis}
        sourceDepthLens={readyModel.sourceExplorer.selectedSource.depthLens}
        yieldType={readyModel.sourceExplorer.selectedSource.yieldType}
        sourceRole={readyModel.sourceExplorer.selectedSource.sourceRole}
        sourceRiskDrivers={readyModel.sourceExplorer.selectedSource.sourceRiskDrivers}
        sourceChanged={readyModel.sourceExplorer.sourceSwitch.changed}
        confidenceTier={readyModel.sourceExplorer.selectedSource.confidenceTier}
        freshness={readyModel.sourceExplorer.selectedSource.freshness}
        sourceFreshness={ranking.provenance?.sourceFreshness}
        warningSignals={ranking.warningSignals}
      />

      {apyChangeAttribution ? <YieldChangeAttributionCard attribution={apyChangeAttribution} /> : null}

      <Card id="source-comparison" className="pharos-card-shell scroll-mt-24">
        <CardHeader className="pb-2">
          <DetailSectionTitle>Source comparison</DetailSectionTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            APY across every retained source over time, plotted against the benchmark hurdle rate
            {readyModel.medianApy != null ? " and global TVL-weighted median." : "."}
          </p>
          <LazySection minHeight={360}>
            <YieldHistoryChart
              stablecoinId={id}
              benchmarkRate={readyModel.benchmarkRate}
              benchmarkLabel={readyModel.benchmarkLabel}
              benchmarkIsFallback={readyModel.benchmarkIsFallback}
              medianApy={readyModel.medianApy}
              availableSources={readyModel.historySources}
              hideSourceSelector
              externalSourceKeys={chartSourceKeys}
            />
          </LazySection>
          {showResetSources ? (
            <button
              type="button"
              onClick={resetSources}
              className="pharos-focus-ring rounded-sm text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Reset to all sources
            </button>
          ) : null}
        </CardContent>
      </Card>

      {historyBanner}

      <Card id="warning-signals" className="pharos-card-shell scroll-mt-24">
        <CardHeader className="pb-2">
          <DetailSectionTitle>Warning signals timeline</DetailSectionTitle>
        </CardHeader>
        <CardContent>
          {(historyQuery.isLoading || historyQuery.isPending) && !hasHistoryData && !historyQuery.error ? (
            <Skeleton className="h-[160px] w-full rounded-xl" />
          ) : historyQuery.error && !hasHistoryData ? (
            <QueryErrorNotice
              error={historyQuery.error instanceof Error ? historyQuery.error : null}
              hasData={false}
              onRetry={() => { void historyQuery.refetch(); }}
            />
          ) : warningEvents.length === 0 ? (
            currentWarningSignals.length === 0 ? (
              unreadableWarningPoints === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No warning signals recorded in the fetched 90-day history (only the last 30 days are hourly, so
                  signals that resolved between daily snapshots may not appear).
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Warning history coverage is incomplete: {unreadableWarningPoints} history{" "}
                  {unreadableWarningPoints === 1 ? "point" : "points"} carried unreadable warning signals.
                </p>
              )
            ) : (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">
                  Historical signal occurrences are not exposed by the yield history API. Showing currently active
                  signals only.
                </p>
                <ul className="space-y-2">
                  {currentWarningSignals.map((signal) => (
                    <li
                      key={signal}
                      className="flex items-start gap-2 rounded-lg border border-state-warn-solid/25 bg-state-warn-solid/5 px-3 py-2"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-state-warn-solid" />
                      <div className="text-sm text-state-warn-strong">
                        <span className="font-medium">{formatYieldWarningSignal(signal)}</span>
                        <span className="block text-xs text-state-warn-bright">
                          {formatYieldWarningSignalDescription(signal)}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )
          ) : (
            <ul className="space-y-2">
              {warningEvents.map((event, index) => (
                <li
                  key={`${event.latestTimestamp}-${event.signal}-${index}`}
                  className="flex items-start gap-3 rounded-lg border border-state-warn-solid/25 bg-state-warn-solid/5 px-3 py-2"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-state-warn-solid" />
                  <div className="min-w-0 flex-1 text-sm text-state-warn-strong">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="font-medium">{formatYieldWarningSignal(event.signal)}</span>
                      {event.count > 1 ? (
                        <span className="pharos-numeric text-xs font-medium">×{event.count}</span>
                      ) : null}
                      <span className="pharos-numeric text-xs text-state-warn-bright">
                        {event.count > 1
                          ? `${formatChartDate(event.earliestTimestamp, "with-time")} – ${formatChartDate(event.latestTimestamp, "with-time")}`
                          : formatChartDate(event.latestTimestamp, "with-time")}
                      </span>
                    </div>
                    <p className="text-xs text-state-warn-bright">
                      {event.sourceLabel ? `${event.sourceLabel} at ` : "APY "}
                      <span className="pharos-numeric">{formatPercent(event.apy)}</span>
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card id="source-switches" className="pharos-card-shell scroll-mt-24">
        <CardHeader className="pb-2">
          <DetailSectionTitle>Source-switch history</DetailSectionTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {(historyQuery.isLoading || historyQuery.isPending) && !hasHistoryData && !historyQuery.error ? (
            <Skeleton className="h-[120px] w-full rounded-xl" />
          ) : historyQuery.error && !hasHistoryData ? (
            <QueryErrorNotice
              error={historyQuery.error instanceof Error ? historyQuery.error : null}
              hasData={false}
              onRetry={() => { void historyQuery.refetch(); }}
            />
          ) : sourceSwitchEvents.length === 0 ? (
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>
                No source switches recorded in the fetched 90-day best-source history (only the last 30 days are
                hourly, so switches that started and ended between daily snapshots may not appear).
              </p>
              {readyModel.sourceExplorer.sourceSwitch.changed ? (
                <p>
                  Latest published snapshot switched away from{" "}
                  {readyModel.sourceExplorer.sourceSwitch.previousSourceDisplayLabel ?? "the previous source"}.
                </p>
              ) : null}
            </div>
          ) : (
            <ul className="space-y-2">
              {sourceSwitchEvents.map((event) => (
                <li
                  key={`${event.timestamp}-${event.toSourceKey ?? "switch"}`}
                  className="flex items-start gap-3 rounded-lg border border-state-info-solid/25 bg-state-info-solid/5 px-3 py-2"
                >
                  <ArrowLeftRight className="mt-0.5 h-4 w-4 shrink-0 text-state-info-bright" />
                  <div className="min-w-0 flex-1 text-sm text-state-info-strong">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="font-medium">
                        {event.fromSourceLabel
                          ? `${event.fromSourceLabel} → ${event.toSourceLabel ?? "—"}`
                          : `Switched to ${event.toSourceLabel ?? "—"}`}
                      </span>
                      <span className="pharos-numeric text-xs text-state-info-bright">
                        {formatChartDate(event.timestamp, "with-time")}
                      </span>
                    </div>
                    <p className="text-xs text-state-info-bright">
                      APY at switch: <span className="pharos-numeric">{formatPercent(event.apy)}</span>
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </YieldAnalysisFrame>
  );
}
