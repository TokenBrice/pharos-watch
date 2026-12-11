import { getCommodityOuncesAtQuote } from "../commodity-median";
import { getChainResilienceTier } from "./index";
import { CHAIN_META } from "../../types/chain-identity";
import { canonicalizeChainCirculating } from "./circulating";
// Chain health reads backing/commodity units only, never issuer evidence.
import { CLIENT_TRACKED_META_BY_ID as TRACKED_META_BY_ID } from "../stablecoins/client-registry";
import { readDeviationProjection } from "../depeg-signals";
import { pegTypeFromCurrency } from "../peg-taxonomy";
import { getPegReference, isParityPrice, normalizePegType } from "../peg-rates";
import { getCirculatingRawOrNull, getPrevDayRawOrNull, getPrevWeekRawOrNull, getPrevMonthRawOrNull } from "../supply";
import { relativeChangeRatio } from "../stats";
import { ZERO_RATIO, type Ratio } from "../../types/ratio";
import {
  ACTIVE_BACKING_DIVERSITY_TYPES,
  assessPegStability,
  computeConcentrationScore,
  computeBackingDiversityScore,
  computeQualityScore,
  computeChainEnvironmentAssessment,
  computeHealthScore,
  getHealthBand,
  HEALTH_METHODOLOGY_VERSION,
  type PegStabilityCandidate,
} from "./health";
import type { BackingType } from "../../types/core";
import type { StablecoinData } from "../../types/supply";
import type { CurrentPeg } from "../../types/current-peg";
import type { AdmittedDeviationBps, ReferenceAdmission } from "../../types/reference-admission";
import type {
  ChainSummary,
  ChainsResponse,
  ChainHealthFactors,
} from "../../types/chains";

/** Narrow input type — only the fields the aggregator actually reads. */
export interface ChainAggregatorAsset extends Partial<Pick<StablecoinData,
  "priceObservedAtMode" | "parityQuoteUnit" | "commodityEntitlement" | "priceDerivation" | "agreeSources" | "consensusSources">> {
  id: string;
  symbol: string;
  name?: string;
  price: number | null;
  priceSource?: string | null;
  priceObservedAt?: number | null;
  priceUpdatedAt?: number | null;
  pegType?: string;
  currentPeg?: Pick<CurrentPeg, "pegReference" | "currentPriceUnavailable" | "pegReferenceUnavailable"> & {
    currentDeviationBps?: number | null;
    referenceAdmission?: ReferenceAdmission | null;
    admittedDeviationBps?: AdmittedDeviationBps;
  };
  circulating?: Record<string, number>;
  circulatingPrevDay?: Record<string, number>;
  circulatingPrevWeek?: Record<string, number>;
  circulatingPrevMonth?: Record<string, number> | null;
  chainCirculating?: Record<string, {
    chainId?: string;
    current?: number | null;
    circulatingPrevDay?: number | null;
    circulatingPrevWeek?: number | null;
    circulatingPrevMonth?: number | null;
  }>;
}

export interface ChainAggregatorInput {
  peggedAssets: ChainAggregatorAsset[];
  /** Absent core members have no observed partition to assign to any chain. */
  missingAssetIds?: string[];
  safetyScores: Record<string, number>;
  /** Legacy cohort rates cover rows that predate the per-asset peg block. */
  pegRates?: Record<string, number>;
  /**
   * Generation timestamp of the payload being aggregated. The aggregator is
   * pure: it never stamps wall-clock time it did not observe, so every caller
   * names the source feed's own timestamp.
   */
  updatedAt: number;
  /**
   * When set, the response also carries `chainDetail` with the full coin rows
   * for that chain (names, per-coin deltas, chain-local shares). Absent input
   * keeps the leaderboard payload byte-identical.
   */
  detailChainId?: string;
}

interface ChainAccumulator {
  totalUsd: number;
  prevDay: number;
  prevWeek: number;
  pairedCurrent24h: number;
  pairedCurrent7d: number;
  pairedCurrent30d: number;
  pairedPrevMonth: number;
  has24hHistory: boolean;
  has7dHistory: boolean;
  has30dHistory: boolean;
  coins: Array<{
    id: string;
    name: string;
    symbol: string;
    supplyUsd: number;
    pegType: string | undefined;
    pegStability: PegStabilityCandidate;
    safetyScore: number | null;
    backing: BackingType | undefined;
    navToken: boolean;
    prevDay: number | null;
    prevWeek: number | null;
    prevMonth: number | null;
  }>;
}

function supplyChangeRatio(current: number, previous: number): Ratio | null {
  return current === 0 && previous === 0 ? ZERO_RATIO : relativeChangeRatio(current, previous);
}

function pegStabilityCandidate(asset: ChainAggregatorAsset, supplyUsd: number, legacyRates: ChainAggregatorInput["pegRates"]): PegStabilityCandidate {
  const peg = asset.currentPeg;
  const price = !peg?.currentPriceUnavailable && isParityPrice(asset) && typeof asset.price === "number"
    ? asset.price : null;
  const meta = TRACKED_META_BY_ID.get(asset.id);
  const pegType = normalizePegType(asset.pegType);
  const registryPeg = pegTypeFromCurrency(meta?.flags.pegCurrency);
  const unit = { assetId: asset.id, commodityEntitlement: asset.commodityEntitlement, quoteObservedAtSec: asset.priceObservedAt };
  if ((registryPeg != null && registryPeg !== pegType) || getCommodityOuncesAtQuote(meta?.commodityOunces, unit) == null) {
    return { price, pegRef: null, supplyUsd };
  }
  if (peg == null && legacyRates) {
    const pegRef = getPegReference(pegType, legacyRates, meta?.commodityOunces, unit);
    return { price, pegRef, supplyUsd };
  }
  const usdPeg = pegType === "peggedUSD" && (meta == null || meta.flags.pegCurrency === "USD");
  if (usdPeg && price == null && peg?.referenceAdmission === undefined) return { price, pegRef: 1, supplyUsd };
  const projection = readDeviationProjection(peg, usdPeg, asset.priceObservedAt);
  // Legacy chain scores weight the unrounded price/reference ratio.
  const unavailable = peg?.pegReferenceUnavailable || projection === null ||
    (projection === undefined && peg?.currentDeviationBps === null);
  const pegRef = unavailable ? null : usdPeg ? 1 : peg?.pegReference?.valueUsd ?? null;
  return { price, pegRef, supplyUsd, admittedDeviationBps: projection };
}

export function aggregateChains(input: ChainAggregatorInput): ChainsResponse {
  const { peggedAssets, safetyScores } = input;

  const accumulators = new Map<string, ChainAccumulator>();
  let aggregateTotalUsd = 0;
  let aggregatePrevDayUsd = 0;
  let aggregatePrevWeekUsd = 0;
  let aggregatePrevMonthUsd = 0;
  let aggregatePairedCurrent24hUsd = 0;
  let aggregatePairedCurrent7dUsd = 0;
  let aggregatePairedCurrent30dUsd = 0;
  let hasAggregate24hHistory = false;
  let hasAggregate7dHistory = false;
  let hasAggregate30dHistory = false;
  let hasAggregateSupply = false;
  let aggregateUnavailableAssetCount = input.missingAssetIds?.length ?? 0;
  const unavailableObservationsByChain = new Map<string, number>();

  for (const asset of peggedAssets) {
    // Absent/empty/invalid aggregate buckets are unavailable, not a zero total (ADR-28); an explicit
    // observed zero still counts and still pairs into deltas as a real redemption.
    const aggregateCurrent = getCirculatingRawOrNull(asset);
    if (aggregateCurrent != null) {
      hasAggregateSupply = true;
      aggregateTotalUsd += aggregateCurrent;
      const prevDay = getPrevDayRawOrNull(asset);
      if (prevDay != null) {
        aggregatePairedCurrent24hUsd += aggregateCurrent;
        aggregatePrevDayUsd += prevDay;
        hasAggregate24hHistory = true;
      }
      const prevWeek = getPrevWeekRawOrNull(asset);
      if (prevWeek != null) {
        aggregatePairedCurrent7dUsd += aggregateCurrent;
        aggregatePrevWeekUsd += prevWeek;
        hasAggregate7dHistory = true;
      }
      const prevMonth = getPrevMonthRawOrNull(asset);
      if (prevMonth != null) {
        aggregatePairedCurrent30dUsd += aggregateCurrent;
        aggregatePrevMonthUsd += prevMonth;
        hasAggregate30dHistory = true;
      }
    } else {
      aggregateUnavailableAssetCount += 1;
    }

    const canonicalChainCirculating = canonicalizeChainCirculating(asset.chainCirculating);

    for (const [chainId, data] of canonicalChainCirculating) {
      const current = data.current;
      // An unobserved chain current contributes neither supply nor a paired delta; a missing
      // historical key only drops that window's pair. Neither is manufactured into a mint/redemption.
      // The exclusion is counted so the response discloses partial chain coverage.
      if (current == null) {
        unavailableObservationsByChain.set(chainId, (unavailableObservationsByChain.get(chainId) ?? 0) + 1);
        continue;
      }

      let acc = accumulators.get(chainId);
      if (!acc) {
        acc = { totalUsd: 0, prevDay: 0, prevWeek: 0, pairedCurrent24h: 0, pairedCurrent7d: 0, pairedCurrent30d: 0, pairedPrevMonth: 0, has24hHistory: false, has7dHistory: false, has30dHistory: false, coins: [] };
        accumulators.set(chainId, acc);
      }
      acc.totalUsd += current;
      if (data.circulatingPrevDay != null) {
        acc.pairedCurrent24h += current;
        acc.prevDay += data.circulatingPrevDay;
        acc.has24hHistory = true;
      }
      if (data.circulatingPrevWeek != null) {
        acc.pairedCurrent7d += current;
        acc.prevWeek += data.circulatingPrevWeek;
        acc.has7dHistory = true;
      }
      if (data.circulatingPrevMonth != null) {
        acc.pairedCurrent30d += current;
        acc.pairedPrevMonth += data.circulatingPrevMonth;
        acc.has30dHistory = true;
      }

      // Zero-supply rows still contribute redemptions to paired deltas.
      if (current <= 0) continue;
      const meta = TRACKED_META_BY_ID.get(asset.id);
      acc.coins.push({
        id: asset.id,
        name: asset.name ?? asset.symbol,
        symbol: asset.symbol,
        supplyUsd: current,
        pegType: asset.pegType,
        pegStability: pegStabilityCandidate(asset, current, input.pegRates),
        safetyScore: safetyScores[asset.id] ?? null,
        backing: meta?.flags?.backing,
        navToken: meta?.flags?.navToken === true,
        prevDay: data.circulatingPrevDay ?? null,
        prevWeek: data.circulatingPrevWeek ?? null,
        prevMonth: data.circulatingPrevMonth ?? null,
      });
    }
  }

  let rawChainAttributedTotalUsd = 0;
  let chainPairedCurrent24hUsd = 0;
  let chainPairedCurrent7dUsd = 0;
  let chainPrevDayUsd = 0;
  let chainPrevWeekUsd = 0;
  let chainPrevMonthUsd = 0;
  let chainPairedCurrent30dUsd = 0;
  let hasChain24hHistory = false;
  let hasChain7dHistory = false;
  let hasChain30dHistory = false;
  for (const a of accumulators.values()) {
    rawChainAttributedTotalUsd += a.totalUsd;
    chainPairedCurrent24hUsd += a.pairedCurrent24h;
    chainPairedCurrent7dUsd += a.pairedCurrent7d;
    chainPrevDayUsd += a.prevDay;
    chainPrevWeekUsd += a.prevWeek;
    chainPairedCurrent30dUsd += a.pairedCurrent30d;
    chainPrevMonthUsd += a.pairedPrevMonth;
    hasChain24hHistory ||= a.has24hHistory;
    hasChain7dHistory ||= a.has7dHistory;
    hasChain30dHistory ||= a.has30dHistory;
  }
  const useAggregateSupply = hasAggregateSupply;
  // Accumulators exist only for admitted chain currents (observed zero included), so presence is tracked before
  // the positive-row filter below. Neither source family observed means the global total is unavailable (ADR-28).
  const hasChainSupply = accumulators.size > 0;
  const globalTotalUsd = useAggregateSupply ? aggregateTotalUsd : hasChainSupply ? rawChainAttributedTotalUsd : null;
  const globalPrevDayUsd = useAggregateSupply ? aggregatePrevDayUsd : chainPrevDayUsd;
  const globalPrevWeekUsd = useAggregateSupply ? aggregatePrevWeekUsd : chainPrevWeekUsd;
  const globalPrevMonthUsd = useAggregateSupply ? aggregatePrevMonthUsd : chainPrevMonthUsd;
  const globalPairedCurrent24hUsd = useAggregateSupply ? aggregatePairedCurrent24hUsd : chainPairedCurrent24hUsd;
  const globalPairedCurrent7dUsd = useAggregateSupply ? aggregatePairedCurrent7dUsd : chainPairedCurrent7dUsd;
  const hasGlobal24hHistory = useAggregateSupply ? hasAggregate24hHistory : hasChain24hHistory;
  const hasGlobal7dHistory = useAggregateSupply ? hasAggregate7dHistory : hasChain7dHistory;
  const hasGlobal30dHistory = useAggregateSupply ? hasAggregate30dHistory : hasChain30dHistory;
  const globalPairedCurrent30dUsd = useAggregateSupply ? aggregatePairedCurrent30dUsd : chainPairedCurrent30dUsd;
  const chains: ChainSummary[] = [];

  for (const [chainId, acc] of accumulators) {
    if (acc.totalUsd <= 0) continue;

    const meta = CHAIN_META[chainId];
    if (!meta) continue;

    const change24h = acc.has24hHistory ? acc.pairedCurrent24h - acc.prevDay : null;
    const change7d = acc.has7dHistory ? acc.pairedCurrent7d - acc.prevWeek : null;
    const change30d = acc.has30dHistory ? acc.pairedCurrent30d - acc.pairedPrevMonth : null;

    const sorted = [...acc.coins].sort((a, b) => b.supplyUsd - a.supplyUsd);
    const dominant = sorted[0];
    const topStablecoins = sorted.slice(0, 5).map((coin) => ({
      id: coin.id,
      symbol: coin.symbol,
      share: coin.supplyUsd / acc.totalUsd,
      supplyUsd: coin.supplyUsd,
    }));

    const shares = acc.coins.map((c) => c.supplyUsd / acc.totalUsd);

    const backingTotals: Record<string, number> = Object.fromEntries(
      ACTIVE_BACKING_DIVERSITY_TYPES.map((type) => [type, 0]),
    );
    for (const coin of acc.coins) {
      if (coin.backing && coin.backing in backingTotals) {
        backingTotals[coin.backing] += coin.supplyUsd;
      }
    }

    // Peg stability: NAV tokens are excluded from peg deviation and its coverage universe
    // because their price appreciates by design (docs/classification.md). Every other
    // positive-supply coin enters the coverage denominator; coins without an admitted comparison
    // stay unobserved rather than disappearing from the factor's universe.
    const pegAssessment = assessPegStability(acc.coins
      .filter((c) => !c.navToken)
      .map((coin) => coin.pegStability));

    const qualityCoins = acc.coins.map((c) => ({
      safetyScore: c.safetyScore,
      supplyUsd: c.supplyUsd,
    }));

    const resilienceTier = getChainResilienceTier(chainId);
    const chainEnvironmentEvidence = computeChainEnvironmentAssessment(resilienceTier, chainId);

    const healthFactors: ChainHealthFactors = {
      concentration: computeConcentrationScore(shares),
      quality: computeQualityScore(qualityCoins),
      pegStability: pegAssessment.score,
      backingDiversity: computeBackingDiversityScore(backingTotals),
      chainEnvironment: chainEnvironmentEvidence.score,
    };

    const healthScore = computeHealthScore(healthFactors, pegAssessment.coverage);
    const healthBand = getHealthBand(healthScore);

    chains.push({
      id: chainId,
      name: meta.name,
      logoPath: meta.logoPath,
      type: meta.type,
      totalUsd: acc.totalUsd,
      change24h,
      change24hPct: change24h == null ? null : supplyChangeRatio(acc.pairedCurrent24h, acc.prevDay),
      change7d,
      change7dPct: change7d == null ? null : supplyChangeRatio(acc.pairedCurrent7d, acc.prevWeek),
      change30d,
      change30dPct: change30d == null ? null : supplyChangeRatio(acc.pairedCurrent30d, acc.pairedPrevMonth),
      stablecoinCount: acc.coins.length,
      dominantStablecoin: {
        id: dominant.id,
        symbol: dominant.symbol,
        share: dominant.supplyUsd / acc.totalUsd,
      },
      topStablecoins,
      // Global-denominator share, never rescaled: over-attributed chain rows surface in
      // `attributionDiscrepancyUsd` instead of silently shrinking every chain's share.
      dominanceShare: globalTotalUsd != null && globalTotalUsd > 0 ? acc.totalUsd / globalTotalUsd : null,
      healthScore,
      healthBand,
      healthFactors,
      pegStabilityCoverage: pegAssessment.coverage,
      unavailableSupplyObservationCount: unavailableObservationsByChain.get(chainId) ?? 0,
      chainEnvironmentEvidence,
    });
  }

  chains.sort((a, b) => b.totalUsd - a.totalUsd);

  // Raw attribution over exactly the published row universe; the canonical global total stays its own
  // authority, and the signed discrepancy discloses over-attribution instead of capping it away.
  // Accounting fields exist only when both totals were observed; a missing side is never a numeric zero.
  const chainAttributedTotalUsd = hasChainSupply ? chains.reduce((sum, chain) => sum + chain.totalUsd, 0) : null;
  const attributionDiscrepancyUsd = chainAttributedTotalUsd != null && globalTotalUsd != null
    ? chainAttributedTotalUsd - globalTotalUsd
    : null;
  let chainUnavailableObservationCount = 0;
  for (const count of unavailableObservationsByChain.values()) chainUnavailableObservationCount += count;

  const detailAcc = input.detailChainId != null ? accumulators.get(input.detailChainId) : undefined;
  const chainDetail = detailAcc && detailAcc.totalUsd > 0 && CHAIN_META[input.detailChainId!]
    ? {
      chainId: input.detailChainId!,
      totalUsd: detailAcc.totalUsd,
      coins: [...detailAcc.coins]
        .sort((a, b) => b.supplyUsd - a.supplyUsd)
        .map((coin) => ({
          id: coin.id,
          name: coin.name,
          symbol: coin.symbol,
          price: coin.pegStability.price,
          pegType: coin.pegType,
          supplyUsd: coin.supplyUsd,
          // Chain-local denominator: the chain's own total, never the global aggregate.
          chainShare: (coin.supplyUsd / detailAcc.totalUsd) as Ratio,
          change24h: coin.prevDay == null ? null : coin.supplyUsd - coin.prevDay,
          change24hPct: coin.prevDay == null ? null : supplyChangeRatio(coin.supplyUsd, coin.prevDay),
          change7d: coin.prevWeek == null ? null : coin.supplyUsd - coin.prevWeek,
          change7dPct: coin.prevWeek == null ? null : supplyChangeRatio(coin.supplyUsd, coin.prevWeek),
          change30d: coin.prevMonth == null ? null : coin.supplyUsd - coin.prevMonth,
          change30dPct: coin.prevMonth == null ? null : supplyChangeRatio(coin.supplyUsd, coin.prevMonth),
          backing: coin.backing,
        })),
    }
    : undefined;

  return {
    chains,
    globalTotalUsd,
    chainAttributedTotalUsd,
    unattributedTotalUsd: attributionDiscrepancyUsd == null ? null : Math.max(0, -attributionDiscrepancyUsd),
    attributionDiscrepancyUsd,
    // Bar geometry only: every segment (chains + positive residual) fits this denominator unclamped.
    dominanceGeometryTotalUsd: globalTotalUsd != null && chainAttributedTotalUsd != null
      ? Math.max(globalTotalUsd, chainAttributedTotalUsd)
      : null,
    supplyCoverage: {
      aggregateUnavailableAssetCount,
      ...(input.missingAssetIds && { missingAssetIds: input.missingAssetIds }),
      chainUnavailableObservationCount,
      chainIdsWithUnavailableObservations: [...unavailableObservationsByChain.keys()].sort(),
    },
    globalChange24hPct: hasGlobal24hHistory
      ? supplyChangeRatio(globalPairedCurrent24hUsd, globalPrevDayUsd) : null,
    globalChange7dPct: hasGlobal7dHistory
      ? supplyChangeRatio(globalPairedCurrent7dUsd, globalPrevWeekUsd) : null,
    globalChange30dPct: hasGlobal30dHistory
      ? supplyChangeRatio(globalPairedCurrent30dUsd, globalPrevMonthUsd)
      : null,
    ...(chainDetail ? { chainDetail } : {}),
    updatedAt: input.updatedAt,
    healthMethodologyVersion: HEALTH_METHODOLOGY_VERSION,
  };
}
