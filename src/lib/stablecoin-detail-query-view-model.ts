import { resolveCurrentDeviation, resolveCurrentPeg, resolveDisplayPegReference, resolveQuoteReference } from "@/lib/current-peg";
import type { SupplyHistoryPoint } from "@shared/types/supply";
import type { NativeSupplyCheckpoints, StablecoinLiveSummary } from "@shared/types/stablecoin-live-summary";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { CRON_24H, CRON_RESERVE_SYNC } from "@/lib/cron-intervals";
import { resolveQueryViewState } from "@/lib/query-view-state";
import { getQuoteMatchedNavPriceReference } from "@/lib/nav-price-reference";
import { deriveSupplyFromMarketCap } from "@/lib/stablecoin-detail-derive";
import type {
  DetailQueryResource,
  DetailFlowsInput,
  StablecoinDetailFeatureState,
  StablecoinDetailFeatureStates,
  StablecoinDetailFeatureStatus,
  StablecoinDetailStaleQuery,
  StablecoinDetailViewModelQueryInputs,
  StablecoinDetailViewModelSupplementalInputs,
} from "@/lib/stablecoin-detail-view-model-types";
import { getCirculatingRawOrNull, getUsdMarketCapBaselineOrNull } from "@shared/lib/supply";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import type {
  BlacklistStablecoin,
} from "@shared/types/blacklist";
import type {
  PegSummaryCoin,
  PegSummaryResponse,
} from "@shared/types/peg";
import type {
  ReportCardsV9CurrentResponse,
} from "@shared/types/report-cards-v9-current";
import type {
  StablecoinMeta,
} from "@shared/types/stablecoin-meta-schemas";
import type {
  MintBurnFlowsResponse,
  MintBurnPerCoinResponse,
} from "@shared/types/mint-burn";
import type {
  StressSignalDetailResponse,
  StressSignalEntry,
  StressSignalsAllResponse,
} from "@shared/types/stress";
import type {
  YieldRanking,
} from "@shared/types/yield";
import { getBlacklistLedgerStablecoinById } from "@shared/lib/blacklist-contract-specs";
import type { ReportCardsV9DetailResponse } from "@shared/types/report-cards-v9-projections";
import { MINT_BURN_FTQ_DEPENDENCY_KEY } from "@shared/types/mint-burn";
import { parseDataHealthWarnings } from "@/lib/data-health";
import { FRESHNESS_RATIOS } from "@shared/lib/status-thresholds";
import { API_FRESHNESS_MAX_AGE_SEC, DETAIL_HISTORY_FALLBACK_REASON } from "@shared/lib/api-freshness";

const YEAR_SECONDS = 365 * DAY_SECONDS;
const YEARLY_PERFORMANCE_ANCHOR_TOLERANCE_SECONDS = 14 * DAY_SECONDS;

export interface DetailMarketSnapshot {
  mcap: number | null;
  supply: number | null;
  prevDay: number | null;
  /** Token-count checkpoints for the hero Supply trend; USD market-cap history never feeds it. */
  nativeSupply: NativeSupplyCheckpoints | null;
  performanceVsUsd1y: number | null;
}

export interface DetailPegPriceSnapshot {
  pegRef: number | null;
  deviationBps: number | null;
  pegReferenceUnavailable: boolean;
  /** Reader copy for a closed or stale reference. */
  referenceNote: string | null;
  pegScoreResult: PegSummaryCoin | null;
  /** Null when neither the peg row nor the admitted summary was read. */
  consensusSources: string[] | null;
  agreeSources: string[] | null;
  dexPriceCheck: PegSummaryCoin["dexPriceCheck"];
  /**
   * No usable current price: the peg row marks it unavailable or unusable, or
   * the quote is the `missing` source. Price-derived readings (Peg Score,
   * DEWS) then cannot be shown as calm.
   */
  priceUnusable: boolean;
}

export interface DetailFeatureAvailabilitySnapshot {
  yieldRanking: YieldRanking | null;
  hasYieldSection: boolean;
  stressSignal: StressSignalEntry | null;
  hasFlows: boolean;
  hasFlowHistory: boolean;
  hasBlacklist: boolean;
  blacklistSymbol: BlacklistStablecoin | null;
}

export function resolveReportCardSnapshotUpdatedAtMs(
  reportCards: DetailQueryResource<ReportCardsV9CurrentResponse | ReportCardsV9DetailResponse>,
): number | null {
  const updatedAtSeconds = reportCards.meta?.updatedAt ?? reportCards.data?.updatedAt ?? null;
  return updatedAtSeconds != null && updatedAtSeconds > 0 ? updatedAtSeconds * 1000 : null;
}

export function isAnnualUsdPerformanceEligible(coin: Pick<StablecoinMeta, "flags">): boolean {
  const pegCurrency = coin.flags.pegCurrency;
  return !coin.flags.navToken && pegCurrency !== "USD" && pegCurrency !== "VAR" && pegCurrency !== "OTHER";
}

function computePerformanceVsUsd1y(
  coin: StablecoinMeta,
  currentPrice: number | null | undefined,
  supplyHistory: SupplyHistoryPoint[],
  nowMs: number,
): number | null {
  if (!isAnnualUsdPerformanceEligible(coin) || currentPrice == null || !Number.isFinite(currentPrice) || currentPrice <= 0) return null;
  const pricedHistory = supplyHistory.filter(
    (point) => point.price != null && Number.isFinite(point.price) && point.price > 0,
  );
  if (pricedHistory.length === 0) return null;
  const targetDate = Math.floor(nowMs / 1000) - YEAR_SECONDS;
  if (pricedHistory[0].date > targetDate + YEARLY_PERFORMANCE_ANCHOR_TOLERANCE_SECONDS) return null;

  let anchor = pricedHistory[0];
  let closestDelta = Math.abs(anchor.date - targetDate);
  for (const point of pricedHistory) {
    const delta = Math.abs(point.date - targetDate);
    if (delta < closestDelta) {
      anchor = point;
      closestDelta = delta;
    }
  }
  if (closestDelta > YEARLY_PERFORMANCE_ANCHOR_TOLERANCE_SECONDS || anchor.price == null || anchor.price <= 0) {
    return null;
  }
  return (currentPrice / anchor.price - 1) * 100;
}

export function buildDetailMarketSnapshot(
  coin: StablecoinMeta,
  coinData: StablecoinLiveSummary,
  nativeSupply: NativeSupplyCheckpoints | null,
  supplyHistory: SupplyHistoryPoint[],
  nowMs: number,
): DetailMarketSnapshot {
  const mcap = getCirculatingRawOrNull(coinData);
  const observedPrice = isObservedPrice(coinData) ? coinData.price : null;
  return {
    mcap,
    supply: (coin.flags.pegCurrency ?? "USD") === "USD"
      ? deriveSupplyFromMarketCap(mcap, observedPrice)
      : nativeSupply?.current ?? null,
    prevDay: getUsdMarketCapBaselineOrNull(coinData, "day"),
    nativeSupply,
    performanceVsUsd1y: computePerformanceVsUsd1y(coin, observedPrice, supplyHistory, nowMs),
  };
}

export function buildDetailPegPriceSnapshot(
  id: string,
  coin: StablecoinMeta,
  pegSummaryData?: PegSummaryResponse,
  summaryData?: StablecoinLiveSummary,
  nowMs = Date.now(),
): DetailPegPriceSnapshot {
  const isNavToken = coin.flags.navToken ?? false;
  const pegScoreResult = pegSummaryData?.coins.find((candidate) => candidate.id === id) ?? null;
  const currentPeg = resolveCurrentPeg(summaryData, pegScoreResult, nowMs);
  // A legacy peg row may predate the displayed quote. Once either payload
  // carries comparisons, keep all price evidence on the detail generation.
  const evidence = summaryData && !summaryData.currentPeg && (summaryData.priceChecks || pegScoreResult?.priceChecks)
    ? null : currentPeg;
  const currency = coin.flags.pegCurrency ?? "USD";
  const pegRef = isNavToken
    ? getQuoteMatchedNavPriceReference(currency, summaryData?.priceObservedAt, pegSummaryData?.coins)
    : resolveDisplayPegReference(summaryData, pegScoreResult, currency);
  // A NAV token has no fixed peg, so no reference market can hold its read.
  const deviation = resolveCurrentDeviation(summaryData, pegScoreResult, isNavToken ? null : coin.flags.pegCurrency);
  return {
    pegRef,
    deviationBps: deviation.deviationBps,
    pegReferenceUnavailable: !isNavToken && resolveQuoteReference(summaryData, pegScoreResult)?.pegReferenceUnavailable === true,
    referenceNote: deviation.referenceNote,
    pegScoreResult,
    // Legacy archives have no active peg row; unread provenance stays null.
    // A present publication's empty lists never borrow sibling sources.
    consensusSources: evidence
      ? (evidence.consensusSources ?? [])
      : (summaryData?.consensusSources ?? null),
    agreeSources: evidence
      ? (evidence.agreeSources ?? [])
      : (summaryData?.agreeSources ?? null),
    dexPriceCheck: evidence?.dexPriceCheck ?? null,
    priceUnusable: currentPeg?.currentPriceUnavailable === true
      || currentPeg?.primaryTrust === "unusable"
      || (currentPeg ?? summaryData)?.priceSource === "missing",
  };
}

function staleQueryFrom<T>(
  preset: NonNullable<StablecoinDetailStaleQuery["preset"]>,
  query: DetailQueryResource<T>,
  hasData: (data: T | undefined) => boolean,
): StablecoinDetailStaleQuery {
  return {
    preset,
    dataUpdatedAt: query.dataUpdatedAt,
    error: query.error,
    hasData: hasData(query.data),
    meta: query.meta,
    enabled: query.enabled,
    isLoading: query.isLoading,
    awaitingLiveRead: query.awaitingLiveRead,
  };
}

/** Reserve fetch/source clocks have independent budgets; the first public (12x) expiry owns aging. */
function reserveStaleQuery(
  reserves: StablecoinDetailViewModelSupplementalInputs["reserves"],
): StablecoinDetailStaleQuery {
  const live = reserves.live;
  const sync = live?.sync;
  const freshness = sync?.freshness;
  const fetchedAt = freshness?.fetchedAt ?? live?.liveAt;
  const isLive = live?.mode === "live" || live?.mode === "live-stale";
  const sourceTimestamp = freshness?.sourceTimestamp;
  const sourceAgeBudgetSec = freshness?.sourceAgeBudgetSec;
  // "unverified" feeds still carry a producer fetch clock; only the source
  // observation clock is absent, so they age on the fetch clock like
  // "not-applicable" rather than reading as never populated.
  const fetchClockAuthority = freshness?.freshnessMode === "not-applicable"
    || freshness?.freshnessMode === "unverified";
  const sourceClockAuthority = freshness?.freshnessMode === "verified"
    && sourceTimestamp != null && sourceTimestamp > 0
    && sourceAgeBudgetSec != null;
  const clocks: { at: number; budget: number }[] = [];
  if (isLive && freshness && fetchedAt != null && fetchedAt > 0 && (fetchClockAuthority || sourceClockAuthority)) {
    clocks.push({ at: fetchedAt, budget: freshness.fetchBudgetSec });
    if (sourceClockAuthority) {
      clocks.push({ at: sourceTimestamp, budget: sourceAgeBudgetSec });
    }
  }
  const authority = clocks.reduce<{ at: number; budget: number } | null>((first, clock) =>
    !first || clock.at + FRESHNESS_RATIOS.DEGRADED * clock.budget < first.at + FRESHNESS_RATIOS.DEGRADED * first.budget
      ? clock : first, null);
  const stale = live?.mode === "live-stale" || sync?.stale || freshness?.stale || freshness?.sourceFreshnessInvalid;
  const issues = [
    live?.mode,
    sync && `sync:${sync.status}`,
    ...(freshness?.staleReasons ?? []),
    freshness?.sourceFreshnessInvalid && "invalid-source-freshness",
    sync?.uncertainWrite && "uncertain-write",
    sync?.failureCategory,
    ...(sync?.warnings ?? []),
  ].filter(Boolean).join("; ");
  const fetchClock = fetchedAt != null && fetchedAt > 0 ? new Date(fetchedAt * 1000).toISOString() : "unknown";
  const sourceClock = freshness?.sourceTimestamp != null && freshness.sourceTimestamp > 0
    ? new Date(freshness.sourceTimestamp * 1000).toISOString() : "unknown";
  const details = `${issues}; producer fetch ${fetchClock}; fetch budget ${freshness?.fetchBudgetSec ?? "unknown"} seconds; attempt ${freshness?.attemptId ?? "unknown"}; source ${sourceClock}; source mode ${freshness?.freshnessMode ?? "unknown"}; source budget ${freshness?.sourceAgeBudgetSec ?? "unknown"} seconds (${freshness?.sourceAgeBudgetCap ?? "unknown"})`;
  return {
    label: "Live Reserves",
    staleTime: CRON_RESERVE_SYNC,
    // A successful request receipt is never a reserve producer generation.
    dataUpdatedAt: authority ? authority.at * 1000 : 0,
    error: reserves.error,
    hasData: live != null && live.mode !== "unavailable",
    isLoading: reserves.isLoading,
    meta: authority && freshness ? {
      updatedAt: authority.at,
      ageSeconds: freshness.assessedAt - authority.at,
      assessedAt: freshness.assessedAt,
      // An age verdict past the evidence budget is operator signal; readers see the banner only
      // past the 12x public band (ADR-42), judged at the producer's assessment so saved HTML
      // agrees. An invalid source clock is not an age and stays stale.
      status: freshness.sourceFreshnessInvalid
        || (stale && freshness.assessedAt - authority.at > FRESHNESS_RATIOS.DEGRADED * authority.budget) ? "stale"
        : stale || sync?.status !== "ok" || sync?.uncertainWrite ? "degraded" : "fresh",
      freshBudgetSec: authority.budget,
      degradedBudgetSec: FRESHNESS_RATIOS.DEGRADED * authority.budget,
      ...(sync?.status !== "ok" || sync?.uncertainWrite ? { warning: issues } : {}),
      dependencies: { reserveEvidence: { status: stale ? "stale" : "fresh", reason: details } },
    } : {
      updatedAt: null,
      ageSeconds: null,
      status: stale ? "stale" : "unknown",
      reason: `${live?.mode ?? "unavailable"}: reserve-generation-or-budget-unavailable`,
      dependencies: { reserveEvidence: { status: "unavailable", reason: details } },
    },
  };
}

/**
 * A restored supply value ages on its own original observation clock against the shared
 * stablecoins base, so an old retained figure surfaces past the public band even beside a
 * fresh summary. A missing clock never inherits receipt time. Marked secondary so staleness
 * consolidates into the header OpsStatusChip (paired with the inline hero "Supply as of …"
 * note) rather than mounting a banner above HeroIdentityHeader and shifting mobile layouts.
 */
function restoredSupplyStaleQuery(
  liveSummary: StablecoinDetailViewModelQueryInputs["liveSummary"],
): StablecoinDetailStaleQuery | null {
  const data = liveSummary.data;
  if (data?.supplyRestored !== true) return null;
  const observedAt = data.supplyObservedAt != null && data.supplyObservedAt > 0 ? data.supplyObservedAt : null;
  const summaryAt = liveSummary.meta?.updatedAt;
  return {
    label: "Supply",
    secondary: true,
    staleTime: API_FRESHNESS_MAX_AGE_SEC.stablecoins * 1000,
    dataUpdatedAt: observedAt != null ? observedAt * 1000 : 0,
    error: null,
    hasData: getCirculatingRawOrNull(data) !== null,
    meta: observedAt != null
      ? {
        updatedAt: observedAt,
        ageSeconds: Math.max(0, (summaryAt != null && summaryAt > 0 ? summaryAt : observedAt) - observedAt),
        status: "fresh",
      }
      : { updatedAt: null, ageSeconds: null, status: "stale", reason: "restored-supply-observation-unavailable" },
  };
}

/** Coin totals do not consume the aggregate flight-to-quality classification. */
export function resolveDetailFlowMeta(flows: Pick<DetailFlowsInput, "data" | "meta">) {
  let meta = flows.meta;
  if (meta?.dependencies?.[MINT_BURN_FTQ_DEPENDENCY_KEY]) {
    // Remove only the typed FTQ dependency and matching advisory; preserve
    // unknown warnings, flow clocks and other dependencies.
    const dependencies = { ...meta.dependencies };
    delete dependencies[MINT_BURN_FTQ_DEPENDENCY_KEY];
    const classificationWarning = flows.data?.sync?.classificationWarning;
    const warning = meta.warning && classificationWarning
      ? parseDataHealthWarnings(meta.warning)
        .filter((entry) => entry.message !== classificationWarning)
        .map((entry) => entry.raw).join(", ") || null
      : meta.warning;
    meta = { ...meta, dependencies, warning };
  }
  const syncWarning = flows.data?.sync?.warning;
  if (syncWarning) {
    const warnings = meta?.warning ? parseDataHealthWarnings(meta.warning) : [];
    if (!warnings.some((entry) => entry.message === syncWarning)) {
      const warning = [...warnings.map((entry) => entry.raw), syncWarning].join(", ");
      meta = meta ? { ...meta, warning } : { status: "degraded", warning };
    }
  }
  return meta;
}

/**
 * The designed daily-history fallback is served from the newest retained `supply_history` row, so
 * its `stale` floor means "not a live detail snapshot", not "past the age budget". Read that
 * verdict against its own published budget (R3/ADR-42): the served row is provenance while it is
 * inside the budget, and the reader banner returns once it is genuinely past it.
 */
function detailSnapshotStaleQuery(
  liveSummary: StablecoinDetailViewModelQueryInputs["liveSummary"],
): StablecoinDetailStaleQuery {
  const snapshot = staleQueryFrom("stablecoins", liveSummary, (data) => data !== undefined);
  const label = "Detail snapshot";
  const meta = snapshot.meta;
  // A clockless verdict names unavailable history, not this fallback.
  if (!meta || meta.updatedAt == null || meta.reason !== DETAIL_HISTORY_FALLBACK_REASON) {
    return { ...snapshot, label };
  }
  const { ageSeconds, freshBudgetSec } = meta;
  const dailySnapshot = { ...snapshot, label, dailySnapshot: true };
  return typeof ageSeconds === "number" && typeof freshBudgetSec === "number" && ageSeconds <= freshBudgetSec
    ? { ...dailySnapshot, meta: { ...meta, status: "degraded" } }
    : dailySnapshot;
}

export function hasDetailFlowEntry(
  data: MintBurnFlowsResponse | MintBurnPerCoinResponse | undefined,
  stablecoinId: string,
): boolean {
  if (!data) return false;
  if ("stablecoinId" in data) return data.stablecoinId === stablecoinId;
  return data.coins.some((entry) => entry.stablecoinId === stablecoinId);
}

function isStressSignalMissingForCoin(
  data: StressSignalsAllResponse | StressSignalDetailResponse | undefined,
): boolean {
  if (!data || !("current" in data) || data.current !== null) return false;
  const reasons = data.currentReasons ?? [];
  return reasons.includes("single-coin-current-row-missing")
    && !reasons.includes("current-rows-read-failed")
    && !reasons.includes("publication-pointer-unavailable");
}

function resolveDetailStressSignal(
  data: StressSignalsAllResponse | StressSignalDetailResponse | undefined,
  stablecoinId: string,
): StressSignalEntry | null {
  if (!data) return null;
  if ("current" in data) return data.current;
  return data.signals[stablecoinId] ?? null;
}

export function buildDetailStaleQueries(
  queries: StablecoinDetailViewModelQueryInputs,
  supplemental: StablecoinDetailViewModelSupplementalInputs,
  stablecoinId: string,
): StablecoinDetailStaleQuery[] {
  const liquidity = staleQueryFrom("dexLiquidity", queries.dexLiquidity, (data) => Boolean(data));
  const coinWarning = queries.dexLiquidity.data?.[stablecoinId]?.warning;
  if (coinWarning !== undefined) {
    // Older responses omit the field; keep their global advisory conservatively.
    // Preserve the producer clock so a coin-scoped advisory never hides old data.
    liquidity.meta = liquidity.meta?.updatedAt != null
      ? { ...liquidity.meta, warning: coinWarning }
      : coinWarning ? { status: "degraded", warning: coinWarning } : null;
  }
  const result: StablecoinDetailStaleQuery[] = [
    detailSnapshotStaleQuery(queries.liveSummary),
    staleQueryFrom("pegSummary", queries.pegSummary, (data) => Boolean(data?.coins?.length)),
    liquidity,
    staleQueryFrom("reportCards", queries.reportCards, (data) => Boolean(data?.cards?.length)),
    staleQueryFrom("redemptionBackstops", queries.redemptionBackstops, (data) => Boolean(data?.coins)),
    { ...staleQueryFrom("yieldRankings", supplemental.yieldRankings, (data) => Boolean(data)), secondary: true },
    ...(isStressSignalMissingForCoin(supplemental.stressSignals.data) && !supplemental.stressSignals.error && !supplemental.stressSignals.isLoading
      ? []
      : [{
          ...staleQueryFrom(
            "stressSignals",
            supplemental.stressSignals,
            (data) => Boolean(data && ("current" in data ? data.current != null : true)),
          ),
          secondary: true,
        }]),
    {
      label: "Supply history",
      secondary: true,
      staleTime: CRON_24H,
      dataUpdatedAt: queries.supplyHistory.dataUpdatedAt,
      error: queries.supplyHistory.error,
      hasData: queries.supplyHistory.dataUpdatedAt > 0 || (queries.supplyHistory.data?.length ?? 0) > 0,
      meta: queries.supplyHistory.meta,
      isLoading: queries.supplyHistory.isLoading,
      awaitingLiveRead: queries.supplyHistory.awaitingLiveRead,
    },
  ];
  if (queries.annualPriceHistory?.enabled) {
    result.push({
      label: "Annual price history",
      secondary: true,
      staleTime: CRON_24H,
      dataUpdatedAt: queries.annualPriceHistory.dataUpdatedAt,
      error: queries.annualPriceHistory.error,
      hasData: (queries.annualPriceHistory.data?.length ?? 0) > 0,
      meta: queries.annualPriceHistory.meta,
      isLoading: queries.annualPriceHistory.isLoading,
    });
  }
  const flows = supplemental.flows;
  const flowPresent = hasDetailFlowEntry(flows.data, stablecoinId);
  if (flows.enabled && (flowPresent || flows.isLoading || flows.error != null)) {
    const meta = resolveDetailFlowMeta(flows);
    result.push({
      preset: "mintBurnFlows",
      secondary: true,
      dataUpdatedAt: flows.dataUpdatedAt,
      error: flows.error,
      hasData: flowPresent,
      meta,
      isLoading: flows.isLoading,
    });
  }
  if (supplemental.blacklist.enabled) {
    result.push({
      preset: "blacklist",
      secondary: true,
      dataUpdatedAt: supplemental.blacklist.dataUpdatedAt,
      error: supplemental.blacklist.error,
      hasData: supplemental.blacklist.summary !== undefined,
      meta: supplemental.blacklist.meta,
      isLoading: supplemental.blacklist.isLoading,
    });
  }
  if (supplemental.reserves.enabled) {
    result.push({ ...reserveStaleQuery(supplemental.reserves), secondary: true });
  }
  const restoredSupply = restoredSupplyStaleQuery(queries.liveSummary);
  if (restoredSupply) result.push(restoredSupply);
  return result.filter((query) => query.enabled !== false);
}

function featureState(
  status: StablecoinDetailFeatureStatus,
  dataUpdatedAt: number,
  error: unknown | null | undefined,
): StablecoinDetailFeatureState {
  return { status, dataUpdatedAt, error: error ?? null };
}

export interface DetailFeatureSnapshot {
  availability: DetailFeatureAvailabilitySnapshot;
  states: StablecoinDetailFeatureStates;
}

/**
 * One pass over the per-feature lookups. Availability ("does this section render at all")
 * and the per-feature transport status were previously two functions that re-derived the
 * same `find()` results, membership tests and event counts from the same inputs.
 */
export function buildDetailFeatureSnapshot(
  id: string,
  coin: StablecoinMeta,
  queries: StablecoinDetailViewModelQueryInputs,
  supplemental: StablecoinDetailViewModelSupplementalInputs,
): DetailFeatureSnapshot {
  const { yieldRankings, stressSignals, flows, blacklist, reserves } = supplemental;
  const yieldRanking = yieldRankings.data?.rankings.find((candidate) => candidate.id === id) ?? null;
  const stressSignal = resolveDetailStressSignal(stressSignals.data, id);
  const flowPresent = hasDetailFlowEntry(flows.data, id);
  const blacklistSymbol = getBlacklistLedgerStablecoinById(id);
  const blacklistSupported = blacklistSymbol !== null;
  const blacklistEventCount = blacklistSymbol
    ? blacklist.summary?.stats.perCoinTotalEvents[blacklistSymbol] ?? 0
    : 0;

  const hasFlows = flows.enabled && (flows.isLoading || flows.error != null || flowPresent);
  const hasBlacklist = blacklistSupported
    && blacklist.enabled
    && (blacklist.isLoading || blacklist.error != null || blacklistEventCount > 0);

  return {
    availability: {
      yieldRanking,
      hasYieldSection: (coin.flags.yieldBearing ?? false) || yieldRanking !== null,
      stressSignal,
      hasFlows,
      hasFlowHistory: hasFlows || flows.historyEligible === true,
      hasBlacklist,
      blacklistSymbol,
    },
    states: {
      redemption: {
        status: queries.redemptionBackstops.enabled === false ? "deferred"
          : queries.redemptionBackstops.error
            ? queries.redemptionBackstops.data?.coins[id] ? "retained" : "unavailable"
            : queries.redemptionBackstops.data === undefined ? "loading"
              : queries.redemptionBackstops.data.coins[id] ? "ready" : "empty",
        dataUpdatedAt: queries.redemptionBackstops.dataUpdatedAt,
        error: queries.redemptionBackstops.error ?? null,
      },
      reserves: featureState(
        resolveQueryViewState({
          supported: Boolean(coin.liveReservesConfig),
          enabled: reserves.enabled,
          hasData: reserves.live != null,
          isLoading: reserves.isLoading,
          error: reserves.error,
        }),
        reserves.dataUpdatedAt,
        reserves.error,
      ),
    },
  };
}

export type DetailGradeRead = "settled" | "pending" | "failed";

/**
 * Whether the report-card read behind the grade has settled. Without a card,
 * "Not scored" is only a finding once the response arrived; a first fetch in
 * flight is pending and a failed read is unavailable (never "Not scored").
 */
export function resolveDetailGradeRead(
  reportCard: unknown,
  query: Pick<DetailQueryResource<{ cards: readonly unknown[] }>, "data" | "enabled" | "error" | "isLoading">,
): DetailGradeRead {
  if (reportCard) return "settled";
  if (query.enabled === false || query.data?.cards.length) return "settled";
  if (query.error) return "failed";
  return query.isLoading ? "pending" : "settled";
}
