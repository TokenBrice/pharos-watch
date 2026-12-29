/**
 * Pure derivation functions extracted from use-compare-data-model.
 * Keeping these separate makes them independently testable.
 */

import type { CompareRadarCohort } from "@/lib/compare-data-model-types";
import { getQuoteMatchedNavPriceReference } from "@/lib/nav-price-reference";
import { COMPARE_COLORS } from "@/lib/compare-config";
import { readPublishedDeviation } from "@/lib/current-peg";
import { isDewsAlertBand, isThreatBand } from "@shared/lib/classification";
import type {
  DexLiquidityData,
  DexLiquidityMap,
} from "@shared/types/dex-liquidity";
import type {
  MintBurnCoinFlow,
  MintBurnPerCoinResponse,
} from "@shared/types/mint-burn";
import type {
  PegSummaryCoin,
} from "@shared/types/peg";
import type {
  RedemptionBackstopEntry,
} from "@shared/types/redemption";
import type {
  StablecoinData,
  SupplyHistoryPoint,
} from "@shared/types/supply";
import type {
  StressSignalEntry,
} from "@shared/types/stress";
import type {
  YieldRanking,
} from "@shared/types/yield";
import type { StablecoinClientDetailMeta } from "@shared/types/stablecoin-client-meta";
import type {
  V9ConsumerCard,
  V9ConsumerIdentity,
} from "@/lib/safety-score-v9-consumers";
import { hasCompleteV9RadarPillars } from "@/lib/safety-score-v9-consumers";
import type { NetFlowDirection24h, PressureShiftState } from "@shared/lib/mint-burn-signals";
import {
  resolveCoinNetFlow,
  resolveNetDirection,
  resolvePressureScore,
  resolvePressureState,
  resolvePressureUnavailableNote,
} from "@shared/lib/mint-burn-coin-helpers";
import type { MintBurnSignedNetView } from "@shared/lib/mint-burn-valuation-display";
import { CLIENT_TRACKED_META_BY_ID as TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import type { CoinState } from "@shared/lib/coin-state";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import {
  buildSupplyObservationProvenance,
  classifySupplyAmountCoverage,
  classifySupplyCoverage,
} from "@shared/lib/supply-provenance";
import { SUPPLY_PERIMETER_CHANGES, isAmbiguousSupplyPerimeterDay } from "@shared/lib/supply-perimeter-changes";

export type ComparisonMeta = Pick<
  StablecoinClientDetailMeta,
  | "blacklistStatus"
  | "collateralQuality"
  | "commodityOunces"
  | "custodyModel"
  | "flags"
  | "frozenAt"
  | "genius"
  | "id"
  | "launchDate"
  | "mechanismArchetype"
  | "mica"
  | "mintAuthorityStatus"
  | "mintAuthoritySummary"
  | "name"
  | "reserveCompositionScope"
  | "reserves"
  | "status"
  | "symbol"
  | "variantKind"
  | "variantOf"
  | "yieldConfig"
>;

export interface ComparisonCoinEntry {
  id: string;
  symbol: string;
  name: string;
  data: StablecoinData;
  meta: ComparisonMeta;
  pegDetails?: PegSummaryCoin | null;
  navPriceReference?: number | null;
  liquidity?: DexLiquidityData | null;
  safetyCard?: V9ConsumerCard | null;
  redemption?: RedemptionBackstopEntry | null;
  yield?: YieldRanking | null;
  stress?: StressSignalEntry | null;
  flow?: MintBurnCoinFlow | null;
  /** Known exceptions, [] for observed quiet, null when required evidence is missing. */
  coinStates?: readonly CoinState[] | null;
}

/** Preserve positive evidence even if a sibling feed is missing. Only a measured absence can read "None". */
export function getComparisonCoinStates({
  meta, pegDetails, stress, coinStates,
}: Pick<ComparisonCoinEntry, "meta" | "pegDetails" | "stress" | "coinStates">): readonly CoinState[] | null {
  if (!coinStates || coinStates.length > 0) return coinStates ?? null;
  if (meta.flags.navToken || meta.status === "frozen") return coinStates;
  if (!stress || !isThreatBand(stress.band) || isDewsAlertBand(stress.band)) return null;
  return pegDetails?.activeDepeg === false && readPublishedDeviation(meta.flags.pegCurrency, pegDetails).deviationBps != null
    ? coinStates : null;
}

export interface SupplySeriesEntry {
  id: string;
  label: string;
  /** Days whose amount is not a recorded partial-chain remainder (amount completeness). */
  data: { ts: number; value: number }[];
  color: string;
  /**
   * Plotted days (ms) whose amount stands but whose sub-materiality chain gap leaves a change across them
   * unproven (change completeness): normalized mode omits them and never anchors on them.
   */
  changeIncompleteTs?: ReadonlySet<number>;
}

/**
 * Current market cap for Compare and its share image: only a complete amount (`classifySupplyAmountCoverage`)
 * is the whole asset. A recorded partial-chain remainder or unreadable coverage is unavailable, never a total.
 */
export function getComparisonSupplyAmount(data: StablecoinData): number | null {
  return classifySupplyAmountCoverage(buildSupplyObservationProvenance(data)) === "complete"
    ? getCirculatingRawOrNull(data)
    : null;
}

export interface FlowSeriesEntry {
  id: string;
  label: string;
  color: string;
  hourlyScopeLabel?: string;
  /** Hours whose net is available; null or partial-valuation hours are omitted (missing points, never 0). */
  data: { ts: number; netFlowUsd: number }[];
  /** Hourly buckets omitted because their signed net is unavailable. */
  unavailableHours: number;
  /** Plotted hours aggregated before valuation completeness was recorded (coverage unknown). */
  unknownCoverageHours: number;
}

export interface FlowCardEntry {
  id: string;
  symbol: string;
  color: string;
  netFlow24h: MintBurnSignedNetView;
  pressureShiftScore: number | null;
  /** Set when partial valuation withholds the pressure shift. */
  pressureUnavailableNote: string | null;
  /** `null` when missing valuation leaves the 24h direction unproven. */
  netFlowDirection24h: NetFlowDirection24h | null;
  pressureShiftState: PressureShiftState;
}

export interface CompareRadarCardEntry {
  card: V9ConsumerCard;
  identity: V9ConsumerIdentity;
  color: string;
  symbol: string;
}

export interface CompareRadarCohortBaseline {
  effectiveCohort: CompareRadarCohort;
  series: Array<Omit<CompareRadarCardEntry, "symbol">>;
  memberCount: number;
}

/**
 * Build the radar median baseline for the selected cohort. Peg and mechanism
 * cohorts with fewer than three rated members fall back to all rated cards.
 */
export function buildCompareRadarCohortBaseline(
  cards: readonly V9ConsumerCard[] | null | undefined,
  selectedRadarCards: readonly CompareRadarCardEntry[],
  cohort: CompareRadarCohort,
): CompareRadarCohortBaseline {
  const allCards = (cards ?? []).filter(hasCompleteV9RadarPillars);
  if (allCards.length === 0 || selectedRadarCards.length === 0) {
    return {
      effectiveCohort: "all",
      series: [],
      memberCount: 0,
    };
  }

  const leadMeta = TRACKED_META_BY_ID.get(selectedRadarCards[0].card.id);
  const leadPeg = leadMeta?.flags.pegCurrency ?? null;
  const leadMechanism = leadMeta?.mechanismArchetype ?? null;
  const cohortCards =
    cohort === "peg"
      ? allCards.filter((card) => TRACKED_META_BY_ID.get(card.id)?.flags.pegCurrency === leadPeg)
      : cohort === "mechanism"
        ? allCards.filter((card) => TRACKED_META_BY_ID.get(card.id)?.mechanismArchetype === leadMechanism)
        : allCards;
  const useAllCards = cohort === "all" || cohortCards.length < 3;
  const resolvedCards = useAllCards ? allCards : cohortCards;

  return {
    effectiveCohort: useAllCards ? "all" : cohort,
    series: resolvedCards.map((card) => ({
      card,
      identity: selectedRadarCards[0].identity,
      color: "#64748b",
    })),
    memberCount: resolvedCards.length,
  };
}

/**
 * Build the comparison coin list from the asset map, meta registry, and
 * optional score sources. Returns only coins that have both asset data and
 * metadata present.
 */
export function deriveComparisonCoins({
  selectedIds,
  assetMap,
  metaMap,
  pegCoinMap,
  dexData,
  cardMap,
  flowCoinMap,
  redemptionMap,
  yieldMap,
  stressMap,
  coinStatesById,
  coinStatesReady = false,
}: {
  selectedIds: string[];
  assetMap: Map<string, StablecoinData>;
  metaMap: ReadonlyMap<string, ComparisonMeta>;
  pegCoinMap: Map<string, PegSummaryCoin>;
  dexData: DexLiquidityMap | undefined;
  cardMap: Map<string, V9ConsumerCard>;
  flowCoinMap: Map<string, MintBurnCoinFlow>;
  redemptionMap?: Record<string, RedemptionBackstopEntry>;
  yieldMap?: Map<string, YieldRanking>;
  stressMap?: Record<string, StressSignalEntry>;
  coinStatesById?: ReadonlyMap<string, readonly CoinState[]>;
  /** Both live feeds loaded. Coverage is checked separately for each asset. */
  coinStatesReady?: boolean;
}): ComparisonCoinEntry[] {
  if (assetMap.size === 0) return [];
  return selectedIds
    .map((id) => {
      const data = assetMap.get(id);
      const meta = metaMap.get(id);
      if (!data || !meta) return null;
      const pegCoin = pegCoinMap.get(id);
      const dexCoin = dexData?.[id];
      const flowCoin = flowCoinMap.get(id);
      const coinStates = coinStatesById?.get(id) ?? [];
      const stress = stressMap?.[id] ?? null;
      return {
        id,
        symbol: data.symbol,
        name: data.name,
        data,
        meta,
        pegDetails: pegCoin ?? null,
        ...(meta.flags.navToken ? {
          navPriceReference: getQuoteMatchedNavPriceReference(meta.flags.pegCurrency ?? "USD", data.priceObservedAt, pegCoinMap),
        } : {}),
        liquidity: dexCoin ?? null,
        safetyCard: cardMap.get(id) ?? null,
        redemption: redemptionMap?.[id] ?? null,
        yield: yieldMap?.get(id) ?? null,
        stress,
        flow: flowCoin ?? null,
        coinStates: getComparisonCoinStates({
          meta, pegDetails: pegCoin, stress, coinStates: coinStates.length || coinStatesReady ? coinStates : null,
        }),
      };
    })
    .filter((coin): coin is NonNullable<typeof coin> => coin != null);
}

/**
 * Build chart-ready supply series from per-coin history queries.
 */
export function deriveSupplySeries({
  selectedIds,
  histories,
  metaMap,
}: {
  selectedIds: string[];
  histories: (SupplyHistoryPoint[] | undefined)[];
  metaMap: ReadonlyMap<string, { name?: string; symbol?: string }>;
}): SupplySeriesEntry[] {
  return selectedIds
    .map((id, index) => {
      const history = histories[index] ?? [];
      if (history.length === 0) return null;
      // A recorded partial-chain remainder is not a whole-asset market cap: omit the day instead of
      // plotting a bounded subtotal. A gap below the materiality bound keeps the amount but not the change.
      const data: SupplySeriesEntry["data"] = [];
      const changeIncompleteTs = new Set<number>();
      for (const point of history) {
        if (classifySupplyAmountCoverage(point.supplyProvenance) === "partial") continue;
        const ts = point.date * 1000;
        data.push({ ts, value: point.circulatingUsd });
        if (classifySupplyCoverage(point.supplyProvenance) === "partial") changeIncompleteTs.add(ts);
      }
      if (data.length === 0) return null;
      const meta = metaMap.get(id);
      return {
        id,
        label: meta?.name ?? id,
        data,
        color: COMPARE_COLORS[index % COMPARE_COLORS.length],
        ...(changeIncompleteTs.size > 0 ? { changeIncompleteTs } : {}),
      };
    })
    .filter((series): series is NonNullable<typeof series> => series != null);
}

/** Keep the plotted changes and their per-asset legend bases on the same observations. */
export function normalizeSupplyComparisonData(
  data: Record<string, number>[],
  series: Pick<SupplySeriesEntry, "id" | "changeIncompleteTs">[],
) {
  const anchors: Partial<Record<string, { ts: number; value: number; changed: boolean }>> = {};
  if (data.length === 0) return { rows: [], anchors };
  for (const { id, changeIncompleteTs } of series) {
    const changes = SUPPLY_PERIMETER_CHANGES.filter((change) => change.stablecoinId === id && change.changedAt > data[0].ts / 1000
      && Math.floor(change.changedAt / 86_400) * 86_400 <= data[data.length - 1].ts / 1000);
    const cutoff = changes.length ? Math.max(...changes.map((change) => change.changedAt)) * 1000 : null;
    const first = data.find((row) => typeof row[id] === "number" && row[id] > 0 && changeIncompleteTs?.has(row.ts) !== true
      && (cutoff == null || row.ts >= cutoff) && !isAmbiguousSupplyPerimeterDay(id, row.ts / 1000));
    if (first) anchors[id] = { ts: first.ts, value: first[id], changed: cutoff != null };
  }
  const rows = data.map((row) => {
    const norm: { ts: number; [id: string]: number | null } = { ts: row.ts };
    for (const { id, changeIncompleteTs } of series) {
      const anchor = anchors[id];
      norm[id] = typeof row[id] === "number" && anchor && (!anchor.changed || row.ts >= anchor.ts)
        && changeIncompleteTs?.has(row.ts) !== true
        ? ((row[id] / anchor.value) - 1) * 100 : null;
    }
    return norm;
  });
  return { rows, anchors };
}

/**
 * Build chart-ready hourly flow series from per-coin flow query results.
 */
export function deriveFlowSeries({
  selectedIds,
  flowDetails,
  metaMap,
}: {
  selectedIds: string[];
  flowDetails: (MintBurnPerCoinResponse | undefined)[];
  metaMap: ReadonlyMap<string, { symbol?: string }>;
}): FlowSeriesEntry[] {
  return selectedIds
    .map((id, index) => {
      const detail = flowDetails[index];
      if (!detail?.hourly?.length) return null;
      const meta = metaMap.get(id);
      const data: FlowSeriesEntry["data"] = [];
      let unknownCoverageHours = 0;
      for (const bucket of detail.hourly) {
        if (bucket.netFlowUsd == null || bucket.valuation === "partial") continue;
        data.push({ ts: bucket.hourTs * 1000, netFlowUsd: bucket.netFlowUsd });
        if (bucket.valuation !== "complete") unknownCoverageHours += 1;
      }
      return {
        id,
        label: meta?.symbol ?? id,
        color: COMPARE_COLORS[index % COMPARE_COLORS.length],
        data,
        unavailableHours: detail.hourly.length - data.length,
        unknownCoverageHours,
        hourlyScopeLabel: detail.hourlyScope?.label ?? "Configured issuance chains",
      };
    })
    .filter((series): series is NonNullable<typeof series> => series != null);
}

export function deriveFlowCardData({
  selectedIds,
  flowCoinMap,
  metaMap,
}: {
  selectedIds: string[];
  flowCoinMap: Map<string, MintBurnCoinFlow>;
  metaMap: ReadonlyMap<string, { symbol?: string }>;
}): FlowCardEntry[] {
  if (flowCoinMap.size === 0) return [];
  return selectedIds
    .map((id, index) => {
      const coin = flowCoinMap.get(id);
      if (!coin) return null;
      const meta = metaMap.get(id);
      return {
        id,
        symbol: meta?.symbol ?? id,
        color: COMPARE_COLORS[index % COMPARE_COLORS.length],
        netFlow24h: resolveCoinNetFlow(coin, "24h"),
        pressureShiftScore: resolvePressureScore(coin) ?? null,
        pressureUnavailableNote: resolvePressureUnavailableNote(coin),
        netFlowDirection24h: resolveNetDirection(coin),
        pressureShiftState: resolvePressureState(coin),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry != null);
}
