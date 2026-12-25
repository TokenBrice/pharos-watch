import { z } from "zod";
import {
  classifyOpenIncidentCoverage,
  classifyOpenIncidentTier,
  partitionActiveDepegRows,
  selectActiveDepegCoins,
} from "@shared/lib/active-depegs";
import { getPegDeviationLevel } from "@shared/lib/classification";
import {
  FREEZE_STATUS_KEYS,
  FREEZE_STATUS_TAXONOMY,
  isBlacklistStatus,
  normalizeFreezeStatusFromReview,
  type FreezeStatusBucketKey,
} from "@shared/lib/classification/freeze";
import { readDeviationProjection, relativeBps } from "@shared/lib/depeg-signals";
import { computeFreezableSummary } from "@shared/lib/freezewatch/freezable-summary";
import { aggregateCoinFlows24h, inferHas24hActivity } from "@shared/lib/mint-burn-coin-helpers";
import { currentAdmissionUnavailableReason } from "@shared/lib/reference-admission";
import { isLegacyReferenceDeviationHeld } from "@shared/lib/reference-market-hours";
import { hasReviewedProtocolInternalFlowSince } from "@shared/lib/reviewed-protocol-internal-flows";
import { WORKER_ACTIVE_IDS, WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getCirculatingRawOrNull, getUsdMarketCapBaselineOrNull } from "@shared/lib/supply";
import { buildSupplyObservationProvenance, isSupplyWindowComparable } from "@shared/lib/supply-provenance";
import { DAY_SECONDS } from "@shared/lib/time-constants";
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

function readUnroundedCoinDeviation(
  coin: PegSummaryCoin,
  nowSec?: number,
): { deviationBps: number | null; referenceNote: string | null } {
  const admission = coin.referenceAdmission;
  const projection = readDeviationProjection(coin, coin.pegCurrency === "USD", coin.priceObservedAt);
  if (projection !== undefined) {
    if (admission && admission.quoteObservedAtSec !== coin.priceObservedAt) {
      return { deviationBps: null, referenceNote: null };
    }
    if (nowSec != null && admission?.status === "admitted" && coin.pegCurrency && coin.pegCurrency !== "USD") {
      const reason = currentAdmissionUnavailableReason(admission, coin.pegCurrency, coin.priceObservedAt, nowSec);
      if (reason) {
        return {
          deviationBps: null,
          referenceNote: reason === "reference-market-closed" ? "Reference market closed" : "Reference not yet updated",
        };
      }
    }
    return {
      deviationBps: projection,
      referenceNote:
        admission?.status === "held-closed-session"
          ? "Reference market closed"
          : admission?.status === "stale-reference"
            ? "Reference not yet updated"
            : null,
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
  };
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
    const { deviationBps: bps, referenceNote } = readUnroundedCoinDeviation(coin, clockSec > 0 ? clockSec : undefined);
    return {
      id: coin.id,
      symbol: coin.symbol ?? coin.id,
      pegCurrency: coin.pegCurrency,
      bps,
      referenceNote,
      exposureUsd: marketCapUsd == null || bps == null ? null : (marketCapUsd * Math.abs(bps)) / 10_000,
      evidence: classifyOpenIncidentCoverage(incident?.coverage, clockSec),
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
  return {
    activeCount,
    hasLongRunning,
    recentCount: splitAvailable ? partitioned.recentCount : null,
    hasOpenIncidents: openIncidents !== undefined,
    lead: lead
      ? {
          symbol: lead.symbol,
          pegCurrency: lead.pegCurrency,
          bps: lead.bps,
          referenceNote: lead.referenceNote,
          evidence: lead.evidence,
          isLongRunning: hasLongRunning && partitioned.recentRows.length === 0,
        }
      : null,
  };
}

function buildPegHealthPulse(
  peg: { coins: readonly PegSummaryCoin[]; summary: HomepagePulsePegSummary | null } | null,
): HomepagePulse["pegHealth"] {
  if (!peg?.summary) return null;
  const buckets = { healthy: 0, mild: 0, moderate: 0, severe: 0 };
  for (const coin of peg.coins) {
    const { deviationBps } = readUnroundedCoinDeviation(coin);
    if (deviationBps != null) buckets[getPegDeviationLevel(Math.abs(deviationBps))] += 1;
  }
  return {
    coinsAtPeg: peg.summary.coinsAtPeg,
    totalTracked: peg.summary.totalTracked,
    medianDeviationBps: peg.summary.medianDeviationBps,
    buckets,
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
        const activeCoins = flowsData.coins.filter((coin) => inferHas24hActivity(coin) !== false);
        const totalNet = aggregateCoinFlows24h(flowsData.coins).net;
        return {
          band: flowsData.gauge.band,
          netFlow24hUsd: totalNet.valueUsd ?? totalNet.subtotal?.valueUsd ?? null,
          has24hActivity: activeCoins.length > 0,
        };
      })()
    : null;
  return {
    activeDepegs: buildActiveDepegsPulse(input.peg.data, marketCaps ?? new Map(), input.nowSec),
    pegHealth: buildPegHealthPulse(input.peg.data),
    mintBurn: { data: mintBurnData, meta: input.flows.meta },
    supplyMoves: buildSupplyMovesPulse(assets, input.market.meta.updatedAt ?? input.nowSec),
    freezable: buildFreezablePulse(marketCaps, input.blacklist),
  };
}
