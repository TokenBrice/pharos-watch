import { z } from "zod";
import {
  classifyOpenIncidentCoverage,
  classifyOpenIncidentTier,
  partitionActiveDepegRows,
  selectActiveDepegCoins,
} from "@shared/lib/active-depegs";
import { getPegDeviationLevel } from "@shared/lib/classification/peg-severity";
import {
  FREEZE_STATUS_KEYS,
  FREEZE_STATUS_TAXONOMY,
  isBlacklistStatus,
  normalizeFreezeStatusFromReview,
  type FreezeStatusBucketKey,
} from "@shared/lib/classification/freeze";
import { DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC } from "@shared/lib/depeg-closure";
import { DEPEG_LONG_RUNNING_AGE_SEC, DEPEG_REESCALATION_WINDOW_SEC } from "@shared/lib/depeg-operational-config";
import { readDeviationProjection, relativeBps } from "@shared/lib/depeg-signals";
import { computeFreezableSummary } from "@shared/lib/freezewatch/freezable-summary";
import { aggregateCoinFlows24h } from "@shared/lib/mint-burn-coin-helpers";
import { currentAdmissionUnavailableReason, REFERENCE_INTRADAY_BUDGET_SEC } from "@shared/lib/reference-admission";
import {
  getReferenceMarket,
  getReferenceSessionState,
  isLegacyReferenceDeviationHeld,
  isReferenceMarketClosed,
  type ReferenceMarket,
} from "@shared/lib/reference-market-hours";
import { hasReviewedProtocolInternalFlowSince } from "@shared/lib/reviewed-protocol-internal-flows";
import { WORKER_ACTIVE_IDS, WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getCirculatingRawOrNull, getUsdMarketCapBaselineOrNull } from "@shared/lib/supply";
import { buildSupplyObservationProvenance, isSupplyWindowComparable } from "@shared/lib/supply-provenance";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import type { HomepageLaneMeta, HomepagePulse } from "@shared/types/homepage";
import type { MintBurnFlowsResponse } from "@shared/types/mint-burn";
import {
  DepegTimestampSchema,
  OpenIncidentSnapshotSchema,
  type OpenIncidentSnapshot,
  type PegSummaryCoin,
  type PegSummaryStats,
} from "@shared/types/peg";
import type { StablecoinData, StablecoinListResponse } from "@shared/types/supply";

const MIN_TRACKED_MCAP_USD = 10_000_000;
const REVIEWED_INTERNAL_FLOW_LOOKBACK_SEC = 8 * DAY_SECONDS;
const OpenIncidentsMapSchema = z.record(z.string(), OpenIncidentSnapshotSchema);

function minPositiveMs(...values: ReadonlyArray<number | null | undefined>): number | null {
  let min: number | null = null;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      min = min === null ? value : Math.min(min, value);
    }
  }
  return min;
}

/** Next Unix-second boundary where the reference market opens or closes after `nowSec`. */
function getNextReferenceSessionTransitionSec(market: ReferenceMarket | null, nowSec: number): number | null {
  if (market === null) return null;
  const session = getReferenceSessionState(market, nowSec);
  if (!session.open) return session.nextOpenSec;
  // Each step equals the market's shortest closure (metals' daily hour, FX's full holiday
  // or weekend), so probing cannot jump over the closure that ends this session.
  const stepSec = market === "metal" ? HOUR_SECONDS : DAY_SECONDS;
  for (let atSec = nowSec + stepSec; atSec <= nowSec + 8 * DAY_SECONDS; atSec += stepSec) {
    if (isReferenceMarketClosed(market, atSec)) return getReferenceSessionState(market, atSec).closureStartSec;
  }
  return null;
}

function readUnroundedCoinDeviation(
  coin: PegSummaryCoin,
  nowSec?: number,
): { deviationBps: number | null; referenceNote: string | null; referenceExpiryAtMs: number | null } {
  const admission = coin.referenceAdmission;
  const projection = readDeviationProjection(coin, coin.pegCurrency === "USD", coin.priceObservedAt);
  if (projection !== undefined) {
    if (admission && admission.quoteObservedAtSec !== coin.priceObservedAt) {
      return { deviationBps: null, referenceNote: null, referenceExpiryAtMs: null };
    }
    if (nowSec != null && admission?.status === "admitted" && coin.pegCurrency && coin.pegCurrency !== "USD") {
      const reason = currentAdmissionUnavailableReason(admission, coin.pegCurrency, coin.priceObservedAt, nowSec);
      if (reason) {
        return {
          deviationBps: null,
          referenceNote: reason === "reference-market-closed" ? "Reference market closed" : "Reference not yet updated",
          referenceExpiryAtMs: null,
        };
      }
      const market = getReferenceMarket(coin.pegCurrency);
      const sessionEdgeSec = getNextReferenceSessionTransitionSec(market, nowSec);
      const refBudgetExpirySec = admission.referenceObservedAtSec + admission.budgetSec + 1;
      const quoteBudgetExpirySec = admission.quoteObservedAtSec + REFERENCE_INTRADAY_BUDGET_SEC + 1;
      const expirySec = minPositiveMs(sessionEdgeSec, refBudgetExpirySec, quoteBudgetExpirySec);
      return {
        deviationBps: projection,
        referenceNote: null,
        referenceExpiryAtMs: expirySec != null ? expirySec * 1000 : null,
      };
    }
    return {
      deviationBps: projection,
      referenceNote:
        admission?.status === "held-closed-session"
          ? "Reference market closed"
          : admission?.status === "stale-reference"
            ? "Reference not yet updated"
            : null,
      referenceExpiryAtMs: null,
    };
  }
  const published = coin.pegReferenceUnavailable || coin.currentPriceUnavailable
    ? null
    : coin.currentDeviationBps ?? null;
  const relative = published != null && coin.price != null && coin.pegReference?.valueUsd != null
    ? relativeBps(coin.price, coin.pegReference.valueUsd)
    : null;
  const raw = relative != null && relative.bps === published ? relative.rawBps : published;
  const at = coin.priceObservedAt ?? coin.priceUpdatedAt;
  const observedAtSec = typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
  const held = typeof raw === "number" && Number.isFinite(raw) && observedAtSec != null
    && isLegacyReferenceDeviationHeld(coin.pegCurrency, observedAtSec, raw);
  return {
    deviationBps: held || raw == null || !Number.isFinite(raw) ? null : raw,
    referenceNote: held ? "Reference market closed" : null,
    referenceExpiryAtMs: null,
  };
}

function nextIncidentHorizonExpiryMs(
  openIncidents: Readonly<Record<string, OpenIncidentSnapshot>> | undefined,
  clockSec: number,
): number | null {
  if (!openIncidents || !(clockSec > 0)) return null;
  let earliestSec: number | null = null;
  for (const incident of Object.values(openIncidents)) {
    const tier = classifyOpenIncidentTier(incident, clockSec);
    if (tier === "recent") {
      const boundarySec = incident.startedAt + DEPEG_LONG_RUNNING_AGE_SEC + 1;
      if (boundarySec > clockSec) earliestSec = earliestSec === null ? boundarySec : Math.min(earliestSec, boundarySec);
    } else if (tier === "escalating" && incident.escalatedAt != null) {
      const boundarySec = incident.escalatedAt + DEPEG_REESCALATION_WINDOW_SEC + 1;
      if (boundarySec > clockSec) earliestSec = earliestSec === null ? boundarySec : Math.min(earliestSec, boundarySec);
    }
  }
  return earliestSec != null ? earliestSec * 1000 : null;
}

function leadEvidenceExpiryMs(
  incident: OpenIncidentSnapshot | undefined,
  evidence: "outside" | "inside" | "unconfirmed",
): number | null {
  if (evidence === "unconfirmed") return null;
  const last = incident?.coverage?.lastTrustedObservationAt;
  if (typeof last !== "number" || !Number.isSafeInteger(last) || last <= 0) return null;
  return (last + DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC + 1) * 1000;
}

type HomepagePulsePegSummary = Pick<
  PegSummaryStats,
  "activeDepegCount" | "coinsAtPeg" | "totalTracked" | "medianDeviationBps"
>;

function buildActiveDepegsPulse(
  peg: {
    coins: readonly PegSummaryCoin[];
    summary: HomepagePulsePegSummary | null;
    openIncidents?: unknown;
    openIncidentsAsOfSec?: unknown;
  } | null,
  marketCaps: ReadonlyMap<string, number | null>,
  nowSec: number,
): HomepagePulse["activeDepegs"] {
  if (!peg?.summary) return null;
  const parsedOpen = peg.openIncidents !== undefined ? OpenIncidentsMapSchema.safeParse(peg.openIncidents) : null;
  const openIncidents: Record<string, OpenIncidentSnapshot> | undefined = parsedOpen?.success ? parsedOpen.data : undefined;
  const parsedAsOf = peg.openIncidentsAsOfSec !== undefined ? DepegTimestampSchema.safeParse(peg.openIncidentsAsOfSec) : null;
  const clockSec = nowSec > 0 ? nowSec : (parsedAsOf?.success ? parsedAsOf.data : 0);
  const activeCount = peg.summary.activeDepegCount;
  const coins = selectActiveDepegCoins(peg.coins, WORKER_ACTIVE_IDS);
  const rows = coins.map((coin) => {
    const incident = openIncidents?.[coin.id];
    const marketCapUsd = marketCaps.get(coin.id) ?? null;
    const { deviationBps: bps, referenceNote, referenceExpiryAtMs } = readUnroundedCoinDeviation(
      coin,
      clockSec > 0 ? clockSec : undefined,
    );
    const evidence = classifyOpenIncidentCoverage(incident?.coverage, clockSec);
    return {
      id: coin.id,
      symbol: coin.symbol ?? coin.id,
      pegCurrency: coin.pegCurrency,
      bps,
      referenceNote,
      referenceExpiryAtMs,
      evidenceExpiryAtMs: leadEvidenceExpiryMs(incident, evidence),
      exposureUsd: marketCapUsd == null || bps == null ? null : (marketCapUsd * Math.abs(bps)) / 10_000,
      evidence,
      tier: classifyOpenIncidentTier(incident, clockSec),
    };
  });
  const partitioned = partitionActiveDepegRows(rows, openIncidents, clockSec);
  const splitConsistent =
    partitioned.recentCount !== null
    && partitioned.longRunningCount !== null
    && partitioned.recentCount + partitioned.longRunningCount === activeCount;
  const splitAvailable = partitioned.splitAvailable && splitConsistent;
  const hasLongRunning = splitAvailable && (partitioned.longRunningCount ?? 0) > 0;
  const leadPool = hasLongRunning
    ? (partitioned.recentRows.length > 0 ? partitioned.recentRows : partitioned.longRunningRows)
    : partitioned.allRows;
  const lead = leadPool[0] ?? null;
  const horizonExpiryAtMs = splitAvailable ? nextIncidentHorizonExpiryMs(openIncidents, clockSec) : null;
  return {
    activeCount,
    hasLongRunning,
    recentCount: splitAvailable ? partitioned.recentCount : null,
    hasOpenIncidents: openIncidents !== undefined,
    observedAtSec: clockSec,
    horizonExpiryAtMs,
    lead: lead
      ? {
          symbol: lead.symbol,
          pegCurrency: lead.pegCurrency,
          bps: lead.bps,
          referenceNote: lead.referenceNote,
          evidence: lead.evidence,
          isLongRunning: hasLongRunning && partitioned.recentRows.length === 0,
          referenceExpiryAtMs: lead.referenceExpiryAtMs,
          evidenceExpiryAtMs: lead.evidenceExpiryAtMs,
        }
      : null,
  };
}

function buildPegHealthPulse(
  peg: { coins: readonly PegSummaryCoin[]; summary: HomepagePulsePegSummary | null } | null,
  nowSec: number,
): HomepagePulse["pegHealth"] {
  if (!peg?.summary) return null;
  const buckets = { healthy: 0, mild: 0, moderate: 0, severe: 0 };
  let referenceExpiryAtMs: number | null = null;
  for (const coin of peg.coins) {
    const { deviationBps, referenceExpiryAtMs: coinExpiryAtMs } = readUnroundedCoinDeviation(
      coin,
      nowSec > 0 ? nowSec : undefined,
    );
    if (deviationBps != null) {
      buckets[getPegDeviationLevel(Math.abs(deviationBps))] += 1;
      referenceExpiryAtMs = minPositiveMs(referenceExpiryAtMs, coinExpiryAtMs);
    }
  }
  return {
    coinsAtPeg: peg.summary.coinsAtPeg,
    totalTracked: peg.summary.totalTracked,
    medianDeviationBps: peg.summary.medianDeviationBps,
    buckets,
    referenceExpiryAtMs,
  };
}

function buildSupplyMovesPulse(
  peggedAssets: readonly StablecoinData[] | null,
  payloadObservedAtSec: number,
): HomepagePulse["supplyMoves"] {
  if (!peggedAssets) return null;
  let evaluated = false;
  let upCount = 0;
  let downCount = 0;
  let topUp: { symbol: string; pctChange: number } | null = null;
  let topDown: { symbol: string; pctChange: number } | null = null;
  for (const coin of peggedAssets) {
    if (!WORKER_ACTIVE_IDS.has(coin.id)) continue;
    const observedAtSec = coin.supplyObservedAt ?? payloadObservedAtSec;
    if (hasReviewedProtocolInternalFlowSince(coin.id, observedAtSec - REVIEWED_INTERNAL_FLOW_LOOKBACK_SEC, observedAtSec)) {
      continue;
    }
    const baseline = coin.supplyChangeBaselines?.week;
    const cap = getCirculatingRawOrNull(coin);
    const priorCap = coin.supplyRestored === true || !isSupplyWindowComparable(buildSupplyObservationProvenance(coin), "week")
      ? null
      : getUsdMarketCapBaselineOrNull(coin, "week");
    if (cap == null || priorCap == null || (cap < MIN_TRACKED_MCAP_USD && priorCap < MIN_TRACKED_MCAP_USD)) continue;
    const useNative = coin.circulatingNative != null && baseline?.circulatingNative != null;
    const current = useNative ? coin.circulatingNative! : cap;
    const previous = useNative ? baseline!.circulatingNative! : priorCap;
    if (previous <= 0 || current < 0) continue;
    const pctChange = ((current - previous) / previous) * 100;
    if (!Number.isFinite(pctChange)) continue;
    evaluated = true;
    if (pctChange > 0) {
      upCount += 1;
      if (!topUp || pctChange > topUp.pctChange) topUp = { symbol: coin.symbol, pctChange };
    } else if (pctChange < 0) {
      downCount += 1;
      if (!topDown || pctChange < topDown.pctChange) topDown = { symbol: coin.symbol, pctChange };
    }
  }
  const peak = !topUp && !topDown
    ? null
    : !topUp
      ? topDown
      : !topDown
        ? topUp
        : Math.abs(topUp.pctChange) >= Math.abs(topDown.pctChange)
          ? topUp
          : topDown;
  return { evaluated, upCount, downCount, peak };
}

function buildFreezablePulse(
  marketCaps: ReadonlyMap<string, number | null> | null,
  blacklist: { data: { stats: { recentFreezeCount24h: number } } | null; meta: HomepageLaneMeta },
): HomepagePulse["freezable"] {
  const freezeCount24h = blacklist.data?.stats.recentFreezeCount24h ?? null;
  if (!marketCaps) {
    return {
      freezableShare: null,
      coverage: "unavailable",
      freezeCount24h,
      blacklistMeta: blacklist.meta,
    };
  }
  const counts: Record<FreezeStatusBucketKey, { count: number; marketCap: number; supplyUnavailableCount: number }> = {
    yes: { count: 0, marketCap: 0, supplyUnavailableCount: 0 },
    upstream: { count: 0, marketCap: 0, supplyUnavailableCount: 0 },
    possible: { count: 0, marketCap: 0, supplyUnavailableCount: 0 },
    no: { count: 0, marketCap: 0, supplyUnavailableCount: 0 },
  };
  for (const coin of WORKER_ACTIVE_STABLECOINS) {
    const reviewed = coin.blacklistabilityReview?.reviewedStatus;
    if (!isBlacklistStatus(reviewed)) continue;
    const bucket = FREEZE_STATUS_TAXONOMY[normalizeFreezeStatusFromReview(reviewed)].bucketKey;
    counts[bucket].count += 1;
    const supply = marketCaps.get(coin.id) ?? null;
    if (supply === null) counts[bucket].supplyUnavailableCount += 1;
    else counts[bucket].marketCap += supply;
  }
  const buckets = FREEZE_STATUS_KEYS.map((statusKey) => FREEZE_STATUS_TAXONOMY[statusKey]).map(({ bucketKey: key, shortLabel }) => ({
    status: shortLabel,
    key,
    count: counts[key].count,
    marketCap: counts[key].marketCap,
    supplyUnavailableCount: counts[key].supplyUnavailableCount,
  }));
  const summary = computeFreezableSummary(buckets);
  return {
    freezableShare: summary.freezableShare,
    coverage: summary.coverage,
    freezeCount24h,
    blacklistMeta: blacklist.meta,
  };
}

export function buildHomepagePulse(input: {
  market: { data: StablecoinListResponse | null; meta: HomepageLaneMeta };
  peg: {
    data: {
      coins: readonly PegSummaryCoin[];
      summary: HomepagePulsePegSummary | null;
      openIncidents?: unknown;
      openIncidentsAsOfSec?: unknown;
    } | null;
  };
  flows: { data: MintBurnFlowsResponse | null; meta: HomepageLaneMeta };
  blacklist: { data: { stats: { recentFreezeCount24h: number } } | null; meta: HomepageLaneMeta };
  nowSec: number;
}): HomepagePulse {
  const assets = input.market.data?.peggedAssets ?? null;
  const marketCaps = assets
    ? new Map(assets.map((coin) => [coin.id, getCirculatingRawOrNull(coin)]))
    : null;
  const flowsData = input.flows.data;
  const mintBurnData = flowsData
    ? (() => {
        const aggregate = aggregateCoinFlows24h(flowsData.coins);
        const totalNet = aggregate.net;
        return {
          band: flowsData.gauge.band,
          netFlow24hUsd: totalNet.valueUsd,
          netFlow24hSubtotal: totalNet.valueUsd == null && totalNet.subtotal
            ? {
                valueUsd: totalNet.subtotal.valueUsd,
                included: totalNet.subtotal.included,
                total: totalNet.subtotal.total,
                ...(totalNet.subtotal.coverageUnknown ? { coverageUnknown: true } : {}),
              }
            : null,
          has24hActivity: aggregate.has24hActivity,
        };
      })()
    : null;
  const activeDepegs = buildActiveDepegsPulse(input.peg.data, marketCaps ?? new Map(), input.nowSec);
  const pegHealth = buildPegHealthPulse(input.peg.data, input.nowSec);
  const nextExpiryAtMs = minPositiveMs(
    activeDepegs?.horizonExpiryAtMs,
    activeDepegs?.lead?.referenceExpiryAtMs,
    activeDepegs?.lead?.evidenceExpiryAtMs,
    pegHealth?.referenceExpiryAtMs,
  );
  return {
    observedAtSec: input.nowSec,
    nextExpiryAtMs,
    activeDepegs,
    pegHealth,
    mintBurn: { data: mintBurnData, meta: input.flows.meta },
    supplyMoves: buildSupplyMovesPulse(assets, input.market.meta.updatedAt ?? input.nowSec),
    freezable: buildFreezablePulse(marketCaps, input.blacklist),
  };
}
