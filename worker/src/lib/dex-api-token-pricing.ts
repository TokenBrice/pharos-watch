import type { PriceValidationReferences } from "./price-validation";
import type { FxSourceCadence } from "@shared/types/fx-reference";
import type { FxRateSourceMode } from "./fx-rate-state";
import { inferFxSourceCadence } from "./fx-cadence";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC, getDepegThresholdBps } from "@shared/lib/depeg-config";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import { relativeBps } from "@shared/lib/depeg-signals";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { getReferenceMarket, getReferenceMarketClosureStart } from "@shared/lib/reference-market-hours";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { buildPriceValidationContext, getFreshReferencePriceForContext, getReferencePriceForContext } from "./price-validation";
import { pricesAgreeWithinBps } from "./price-divergence";
import { isUsdReferenceSymbol, normalizeDexSymbol } from "./dex-cron-constants";
import { logWorkerEvent } from "./structured-log";
import { readDexPriceLineage } from "./dex-liquidity-price-lineage";
import { resolveTrackedStablecoinId } from "./dex-liquidity-token-resolution";
import type { DexApiPool, DexApiPoolToken } from "./dex-api-types";

const NATIVE_PLACEHOLDER_TOKEN = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

export interface DexMarketMark {
  upstreamKeys?: readonly string[];
  pricePoolKeys?: readonly string[];
  priceUsd: number;
  observedAtSec: number;
  observedAtMode?: "upstream";
  /** Fresh agreement of at least two independent market source families; its clock is local collection time. */
  corroboration?: "multi-source";
  /** The FX reference that values an untracked-price asset in open sessions, kept as its closed-session basis. */
  fxReference?: { pegKey: string; cadence: FxSourceCadence; mode?: FxRateSourceMode; sourceDate?: string | null };
  source: string;
}

export type DexValuationPrices = ReadonlyMap<string, number> & {
  readonly marketMarks?: ReadonlyMap<string, DexMarketMark>;
  /** Non-DEX consensus marks kept for closed-session valuation only, never DEX price derivation. */
  readonly closureValuationMarks?: ReadonlyMap<string, DexMarketMark>;
  readonly curveExecutionMarks?: ReadonlyMap<string, DexMarketMark>;
  readonly closureValuationRejectedAssetIds?: Set<string>;
};

/** A market mark may only be carried by a live market/aggregator lane that is independent of DEX pools
 *  and trusted no longer than the primary depeg freshness budget. */
export function isEligibleDexMarketMarkSource(source: string): boolean {
  if (source === "curve-onchain") return false;
  const entry = getPricingSourceRegistryEntry(source);
  return (
    entry != null &&
    !entry.isRetired &&
    (entry.trustTier === "hard_market" || entry.trustTier === "soft_aggregator" || source === "chainlink-market") &&
    !entry.depegSourceFamily.startsWith("dex:") &&
    entry.maxTrustedAgeSec != null &&
    entry.maxTrustedAgeSec <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC
  );
}

export function isSelfValuedDexMarketMark(mark: DexMarketMark, poolKey: string): boolean {
  const lineage = readDexPriceLineage(mark);
  return (
    lineage.upstreamKeys?.includes(poolKey) === true ||
    lineage.pricePoolKeys?.includes(poolKey) === true ||
    lineage.upstreamKeys?.length === 0 ||
    (lineage.pricePoolKeys?.length === 0 && !lineage.upstreamKeys)
  );
}

/** At least two independent source families, all eligible as market marks, including one hard market. */
export function hasIndependentMarketFamilies(sources: readonly string[]): boolean {
  if (!sources.every(isEligibleDexMarketMarkSource)) return false;
  const entries = sources.map((source) => getPricingSourceRegistryEntry(source)!);
  return new Set(entries.map((entry) => entry.depegSourceFamily)).size >= 2 &&
    entries.some((entry) => entry.trustTier === "hard_market");
}

export function getAdmittedDexMarketMark(
  prices: DexValuationPrices | undefined,
  stablecoinId: string,
  assessedAtSec: number,
  maxAgeSec = DEPEG_PRIMARY_PRICE_MAX_AGE_SEC,
  marks = prices?.marketMarks,
): DexMarketMark | null {
  const mark = marks?.get(stablecoinId);
  if (
    !mark || mark.fxReference ||
    !pricesAgreeWithinBps(mark.priceUsd, prices?.get(stablecoinId) ?? Number.NaN, DIVERGENCE_THRESHOLD_BPS) ||
    !Number.isFinite(mark.priceUsd) || mark.priceUsd <= 0 || !mark.source.trim() ||
    !Number.isSafeInteger(assessedAtSec) ||
    !Number.isSafeInteger(mark.observedAtSec) || mark.observedAtSec <= 0 ||
    mark.observedAtSec > assessedAtSec || assessedAtSec - mark.observedAtSec > maxAgeSec
  ) return null;
  return mark;
}

type ClosureMarkFields = Pick<DexMarketMark, "observedAtSec" | "observedAtMode" | "corroboration" | "fxReference">;

/** The open-session FX freshness rule, re-applied to a carried FX reference mark at the given clock. */
function isFreshFxReferenceMark(mark: ClosureMarkFields, assessedAtSec: number): boolean {
  const { pegKey, cadence, mode, sourceDate } = mark.fxReference!;
  const observedAt = mark.observedAtSec;
  return getFreshReferencePriceForContext(buildPriceValidationContext({ pegType: pegKey }), {
    rates: { [pegKey]: 1 }, type: "fresh", updatedAt: observedAt,
    updatedAtByPeg: { [pegKey]: observedAt }, typeByPeg: { [pegKey]: "fresh" },
    ...(mode ? { sourceModeByPeg: { [pegKey]: mode } } : {}),
    sourceCadenceByPeg: { [pegKey]: cadence }, sourceDateByPeg: { [pegKey]: sourceDate ?? null },
  }, assessedAtSec) != null;
}

/**
 * A closed-session leg needs a mark observed after the close (an upstream clock or a fresh multi-source
 * consensus), or, for an asset valued by its FX reference in open sessions, that reference while still fresh.
 */
export function isClosureValuationMark<T extends ClosureMarkFields>(
  mark: T | null | undefined,
  closureStart: number,
  assessedAtSec: number,
): mark is T {
  if (mark == null) return false;
  if (mark.fxReference) return isFreshFxReferenceMark(mark, assessedAtSec);
  return mark.observedAtSec >= closureStart && (mark.observedAtMode === "upstream" || mark.corroboration === "multi-source");
}

/**
 * Closed-session FX reference marks for assets without a market mark. A tracked price never sets the
 * mark's value; it only withholds the reference from a coin trading at or beyond its depeg threshold.
 * Built only while the asset's reference market is closed.
 */
export function buildFxReferenceClosureMarks(
  prices: DexValuationPrices,
  references: PriceValidationReferences | undefined,
  assessedAtSec: number,
  stablecoinIds: Iterable<string>,
  vetoPrices?: ReadonlyMap<string, number>,
): Map<string, DexMarketMark> {
  const marks = new Map<string, DexMarketMark>();
  for (const id of stablecoinIds) {
    if (prices.marketMarks?.has(id) || prices.closureValuationMarks?.has(id)) continue;
    const context = buildPriceValidationContext({ stablecoinId: id });
    const pegKey = context.pegType;
    if (context.navToken || !pegKey || getReferenceMarketClosureStart(getReferenceMarket(context.pegCurrency), assessedAtSec) == null) continue;
    const priceUsd = getFreshReferencePriceForContext(context, references, assessedAtSec);
    const observedAtSec = references?.updatedAtByPeg?.[pegKey];
    if (priceUsd == null || observedAtSec == null) continue;
    const thresholdBps = getDepegThresholdBps(pegKey);
    if ([prices.get(id), vetoPrices?.get(id)].some((trackedPrice) =>
      trackedPrice !== undefined && !((relativeBps(trackedPrice, priceUsd)?.absRawBps ?? Infinity) < thresholdBps))) continue;
    const mode = references?.sourceModeByPeg?.[pegKey];
    marks.set(id, { priceUsd, observedAtSec, source: `fx-reference:${pegKey}`, fxReference: {
      pegKey, cadence: inferFxSourceCadence(pegKey, references?.sourceCadenceByPeg?.[pegKey]),
      ...(mode ? { mode } : {}), sourceDate: references?.sourceDateByPeg?.[pegKey] ?? null,
    } });
  }
  return marks;
}

export function getClosedReferenceDexValuation(
  prices: DexValuationPrices | undefined,
  stablecoinId: string,
  assessedAtSec: number,
) {
  if (!prices?.marketMarks && !prices?.closureValuationMarks) return null;
  const market = getReferenceMarket(buildPriceValidationContext({ stablecoinId }).pegCurrency);
  const closureStart = getReferenceMarketClosureStart(market, assessedAtSec);
  if (closureStart == null) return null;
  const storedMarket = prices.marketMarks?.get(stablecoinId);
  const storedClosure = storedMarket ? undefined : prices.closureValuationMarks?.get(stablecoinId);
  const stored = storedMarket ?? storedClosure;
  const mark = stored?.fxReference
    ? stored
    : storedMarket
      ? getAdmittedDexMarketMark(prices, stablecoinId, assessedAtSec)
      : storedClosure
        ? getAdmittedDexMarketMark(
            prices.has(stablecoinId) ? prices : new Map([[stablecoinId, storedClosure.priceUsd]]),
            stablecoinId,
            assessedAtSec,
            undefined,
            prices.closureValuationMarks,
          )
        : null;
  return { market, closureStart, mark: isClosureValuationMark(mark, closureStart, assessedAtSec) ? mark : null };
}

export function resolveStablecoinIdForDexApiToken(
  chain: string,
  token: DexApiPoolToken,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
): string | undefined {
  const result = resolveTrackedStablecoinId(
    { chain, address: token.address, symbol: token.symbol },
    { chainAddressToId, symbolToChainScopedIds },
  );
  return result.status === "matched" ? result.stablecoinId : undefined;
}

export function isTrackedDexApiToken(
  chain: string,
  token: DexApiPoolToken,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
): boolean {
  return resolveTrackedStablecoinId(
    { chain, address: token.address, symbol: token.symbol },
    { chainAddressToId, symbolToChainScopedIds },
  ).status === "matched";
}

export function getTokenReferenceUsdPrice(
  token: DexApiPoolToken,
  chain: string,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  validationReferences?: PriceValidationReferences,
  trackedStablecoinPrices?: DexValuationPrices,
): number | null {
  return resolveTokenReferenceUsdPrice(
    token, chain, chainAddressToId, symbolToChainScopedIds, validationReferences, trackedStablecoinPrices,
  );
}

export function getMeasuredTokenReferenceUsdPrice(
  measuredReferenceAtSec: number,
  token: DexApiPoolToken,
  chain: string,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  validationReferences?: PriceValidationReferences,
  trackedStablecoinPrices?: DexValuationPrices,
): number | null {
  if (!Number.isSafeInteger(measuredReferenceAtSec) || measuredReferenceAtSec <= 0) return null;
  return resolveTokenReferenceUsdPrice(
    token, chain, chainAddressToId, symbolToChainScopedIds, validationReferences, trackedStablecoinPrices, measuredReferenceAtSec,
  );
}

function resolveTokenReferenceUsdPrice(
  token: DexApiPoolToken,
  chain: string,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  validationReferences?: PriceValidationReferences,
  trackedStablecoinPrices?: DexValuationPrices,
  measuredReferenceAtSec?: number,
): number | null {
  const resolved = resolveTrackedStablecoinId(
    { chain, address: token.address, symbol: token.symbol },
    { chainAddressToId, symbolToChainScopedIds },
  );
  if (resolved.status === "matched" && resolved.stablecoinId) {
    const context = buildPriceValidationContext({ stablecoinId: resolved.stablecoinId });
    if (measuredReferenceAtSec !== undefined) {
      const closure = getClosedReferenceDexValuation(trackedStablecoinPrices, resolved.stablecoinId, measuredReferenceAtSec);
      if (closure) {
        if (closure.mark) return closure.mark.priceUsd;
        trackedStablecoinPrices?.closureValuationRejectedAssetIds?.add(resolved.stablecoinId);
        logWorkerEvent({
          scope: "lib",
          level: "info",
          event: "dex_measured_valuation_unavailable",
          job: "sync-dex-liquidity",
          message: "Withheld measured DEX USD valuation during reference closure",
          metadata: {
            reason: "reference-market-closed-without-current-token-mark",
            stablecoinId: resolved.stablecoinId,
            chain,
            market: closure.market,
            assessedAtSec: measuredReferenceAtSec,
            closureStartedAtSec: closure.closureStart,
            maxObservationAgeSec: DEPEG_PRIMARY_PRICE_MAX_AGE_SEC,
          },
        });
        return null;
      }
    }
    const trackedPrice = trackedStablecoinPrices?.get(resolved.stablecoinId);
    if (trackedPrice != null && Number.isFinite(trackedPrice) && trackedPrice > 0) {
      return trackedPrice;
    }

    // A missing or rejected tracked USD mark cannot price another pool at par.
    if (context.pegClass === "usd") return null;

    // navToken legs price only from a guarded NAV reference carried in the
    // trusted map (orchestrator-phases/lookups admits fresh protocol-redeem
    // NAV overrides). Missing NAV stays null — never a peg/reference print.
    if (WORKER_TRACKED_META_BY_ID.get(resolved.stablecoinId)?.flags.navToken === true) return null;

    return measuredReferenceAtSec === undefined
      ? getReferencePriceForContext(context, validationReferences)
      : getFreshReferencePriceForContext(context, validationReferences, measuredReferenceAtSec);
  }

  const normalizedAddress = (token.address ?? "").trim().toLowerCase();
  const allowSymbolUsdFallback = normalizedAddress.length === 0 || normalizedAddress === NATIVE_PLACEHOLDER_TOKEN;
  const symbol = normalizeDexSymbol(token.symbol);
  if (allowSymbolUsdFallback && symbol && isUsdReferenceSymbol(symbol)) {
    return 1;
  }

  return null;
}

function getPoolRatioMultiplier(pool: DexApiPool, tokenIndex: number): number | null {
  if (pool.tokens.length !== 2 || pool.price == null || !Number.isFinite(pool.price) || pool.price <= 0) return null;
  return tokenIndex === 0 ? pool.price : 1 / pool.price;
}

function getDirectDexTokenUsdPrice(token: DexApiPoolToken): number | null {
  const price = token.priceUsd;
  return token.priceUsdDependency == null && price != null && Number.isFinite(price) && price > 0 ? price : null;
}

function deriveTokenInventoryUsdPrice(
  pool: DexApiPool,
  tokenIndex: number,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  validationReferences?: PriceValidationReferences,
  trackedStablecoinPrices?: DexValuationPrices,
): number | null {
  const token = pool.tokens[tokenIndex];

  if (token.priceUsdDependency) {
    const dependencyPrice = trackedStablecoinPrices?.get(token.priceUsdDependency.stablecoinId);
    const multiplier = token.priceUsdDependency.multiplier;
    if (
      dependencyPrice == null ||
      !Number.isFinite(dependencyPrice) ||
      dependencyPrice <= 0 ||
      !Number.isFinite(multiplier) ||
      multiplier <= 0
    ) return null;
    return dependencyPrice * multiplier;
  }

  const directPrice = getDirectDexTokenUsdPrice(token);
  if (directPrice != null) return directPrice;

  const multiplier = getPoolRatioMultiplier(pool, tokenIndex);
  if (multiplier == null) return null;
  const otherUsdRef = getTokenReferenceUsdPrice(
    pool.tokens[tokenIndex === 0 ? 1 : 0],
    pool.chain,
    chainAddressToId,
    symbolToChainScopedIds,
    validationReferences,
    trackedStablecoinPrices,
  );
  if (otherUsdRef == null) return null;
  return multiplier * otherUsdRef;
}

export function deriveTokenUsdObservation(
  pool: DexApiPool,
  tokenIndex: number,
  stablecoinId: string,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  trackedStablecoinPrices: DexValuationPrices | undefined,
  assessedAtSec: number,
): {
  price: number;
  observedAt: number | null;
  counterpartyPrice?: DexMarketMark & { stablecoinId: string };
} | null {
  const token = pool.tokens[tokenIndex];
  const directPrice = getDirectDexTokenUsdPrice(token);
  if (directPrice != null) {
    return {
      price: directPrice,
      observedAt: pool.priceObservedAt === undefined ? pool.readStartedAtSec ?? null : pool.priceObservedAt,
    };
  }

  const ratioObservedAt = pool.ratioObservedAtSec;
  if (ratioObservedAt == null || !Number.isSafeInteger(ratioObservedAt) || ratioObservedAt <= 0) return null;
  if (ratioObservedAt > assessedAtSec || assessedAtSec - ratioObservedAt >= DEX_FRESHNESS_SEC) return null;
  const multiplier = token.priceUsdDependency?.multiplier ?? getPoolRatioMultiplier(pool, tokenIndex);
  if (multiplier == null || !Number.isFinite(multiplier) || multiplier <= 0) return null;
  const otherId = token.priceUsdDependency?.stablecoinId ?? resolveStablecoinIdForDexApiToken(
    pool.chain, pool.tokens[tokenIndex === 0 ? 1 : 0], chainAddressToId, symbolToChainScopedIds,
  );
  if (!otherId || otherId === stablecoinId) return null;
  const mark = getAdmittedDexMarketMark(trackedStablecoinPrices, otherId, assessedAtSec);
  if (!mark) return null;
  if (isSelfValuedDexMarketMark(mark, canonicalExitRouteScopedKey(pool.chain, pool.poolAddress))) return null;
  const price = multiplier * mark.priceUsd;
  if (!Number.isFinite(price) || price <= 0) return null;
  // The multi-source label admits closed-market capacity valuation only, never price evidence.
  const { corroboration: _corroboration, ...priceMark } = mark;
  return {
    price,
    observedAt: Math.min(ratioObservedAt, mark.observedAtSec),
    counterpartyPrice: { ...priceMark, stablecoinId: otherId },
  };
}

function derivePoolVolume24hUsd(
  pool: DexApiPool,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  validationReferences?: PriceValidationReferences,
  trackedStablecoinPrices?: Map<string, number>,
): number | null {
  if (!pool.tokenVolumes24h || pool.tokenVolumes24h.length !== pool.tokens.length) {
    return pool.volume24hUsd;
  }
  // Every side reporting exactly zero native volume is a measured quiet day.
  if (pool.tokenVolumes24h.every((volume) => volume === 0)) return 0;

  const candidates: number[] = [];
  for (let i = 0; i < pool.tokenVolumes24h.length; i++) {
    const rawVolume = pool.tokenVolumes24h[i];
    if (!Number.isFinite(rawVolume) || rawVolume <= 0) continue;

    const ownReferencePrice = getTokenReferenceUsdPrice(
      pool.tokens[i],
      pool.chain,
      chainAddressToId,
      symbolToChainScopedIds,
      validationReferences,
      trackedStablecoinPrices,
    );
    if (ownReferencePrice != null && ownReferencePrice > 0) {
      candidates.push(rawVolume * ownReferencePrice);
      continue;
    }

    const derivedPrice = deriveTokenInventoryUsdPrice(
      pool,
      i,
      chainAddressToId,
      symbolToChainScopedIds,
      validationReferences,
      trackedStablecoinPrices,
    );
    if (derivedPrice != null && derivedPrice > 0) {
      candidates.push(rawVolume * derivedPrice);
    }
  }

  if (candidates.length === 0) return pool.volume24hUsd;
  if (candidates.length === 1) return candidates[0];
  // For a 2-token pool both sides represent the same economic flow, so the two
  // USD estimates should be ~equal; averaging smooths reference-vs-derived
  // divergence. For 3+ token pools (e.g. Balancer) averaging N independent
  // estimates of the same flow is not meaningful, so keep the raw source value.
  if (pool.tokens.length !== 2) return pool.volume24hUsd;
  return candidates.reduce((sum, value) => sum + value, 0) / candidates.length;
}

export { deriveTokenInventoryUsdPrice, derivePoolVolume24hUsd };
