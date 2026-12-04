import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import {
  BINANCE_MARKETS,
  BITSTAMP_MARKETS,
  COINBASE_PRODUCTS,
  KRAKEN_MARKETS,
  coinbaseProductMatchesAsset,
  krakenMarketMatchesAsset,
} from "@shared/lib/pricing-provider-config";
import { isCanonicalPricePoolKey } from "@shared/lib/pricing-source-pool-provenance";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { getReferenceMarketClosureStart } from "@shared/lib/reference-market-hours";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { DexMeasuredExecutionTarget, DexMeasuredExecutionProfile, DexMeasuredExecutionObservationHistory } from "@shared/types/measured-execution";
import { getClosedReferenceDexValuation, isClosureValuationMark, type DexMarketMark } from "../../lib/dex-api-token-pricing";
import { canonicalExitRouteAssetKey as buildChainAddressKey } from "@shared/types/exit-route-identity";
import { CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, getCurveCryptoSwapReviewedPolicy } from "./curve-cryptoswap";

export const DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE = "reference-market-closed-valuation-unavailable";
export const DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE = "curve-fiat-token-market-valuation-unavailable";

function directHardMarketUsdVenueKeys(source: string, symbol: string | undefined, stablecoinId: string): string[] | undefined {
  const normalized = symbol?.trim().toUpperCase();
  if (!normalized) return;
  if (source === "binance" && BINANCE_MARKETS.some((row) => row.symbol === normalized && row.pair === `${normalized}USD`)) {
    return ["venue:binance"];
  }
  if (source === "kraken" && KRAKEN_MARKETS.some((row) => krakenMarketMatchesAsset(row, normalized, stablecoinId) && row.requestPair === `${normalized}USD`)) {
    return ["venue:kraken"];
  }
  if (source === "bitstamp" && BITSTAMP_MARKETS.some((row) => row.symbol === normalized && row.pair === `${normalized}/USD`)) {
    return ["venue:bitstamp"];
  }
  if (source !== "coinbase") return;
  const product = COINBASE_PRODUCTS.find((row) => coinbaseProductMatchesAsset(row, normalized, stablecoinId));
  if (product?.quoteAsset === "USD") return ["venue:coinbase"];
  if (product?.quoteAsset === "USDC") return ["venue:coinbase", "venue:bitstamp"];
}

/**
 * Positive independence proof for reviewed Curve fiat legs: either explicit
 * non-empty canonical lineage disjoint from the quoted pool, or every source in
 * `mark.source` resolves to a configured direct hard-market USD venue.
 */
export function hasIndependentCurveFiatMarkProvenance(
  stablecoinId: string,
  mark: DexMarketMark,
  poolKey: string,
): boolean {
  if (!isCanonicalPricePoolKey(poolKey)) return false;
  if (mark.upstreamKeys !== undefined || mark.pricePoolKeys !== undefined) {
    if (mark.upstreamKeys !== undefined && (mark.upstreamKeys.length === 0 || !mark.upstreamKeys.every((key) =>
      key.startsWith("venue:") ? getPricingSourceRegistryEntry(key.slice(6))?.trustTier === "hard_market" : isCanonicalPricePoolKey(key)))) {
      return false;
    }
    if (mark.pricePoolKeys !== undefined && !mark.pricePoolKeys.every(isCanonicalPricePoolKey)) return false;
    if (mark.upstreamKeys !== undefined && mark.pricePoolKeys !== undefined) {
      const upstreamPools = mark.upstreamKeys.filter(isCanonicalPricePoolKey);
      if (mark.pricePoolKeys.length !== upstreamPools.length || !mark.pricePoolKeys.every((key) => upstreamPools.includes(key))) {
        return false;
      }
    }
    const keys = [...(mark.upstreamKeys ?? []), ...(mark.pricePoolKeys ?? [])];
    return keys.length > 0 && !keys.includes(poolKey);
  }
  const symbol = WORKER_TRACKED_META_BY_ID.get(stablecoinId)?.symbol;
  const sources = mark.source.split("+").map((source) => source.trim()).filter(Boolean);
  return sources.length > 0 && sources.every((source) => {
    const keys = directHardMarketUsdVenueKeys(source, symbol, stablecoinId);
    return keys != null && keys.length > 0 && !keys.includes(poolKey);
  });
}

type CurveFiatTargetIdentity = Pick<DexMeasuredExecutionTarget, "adapterProfileId" | "chain" | "poolId">;

export function getCurveFiatMarketAssetId(target: CurveFiatTargetIdentity): string | undefined {
  if (target.adapterProfileId !== CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID) return;
  const [, address] = buildChainAddressKey(target.chain, target.poolId).split(":");
  return getCurveCryptoSwapReviewedPolicy(target.chain, address ?? "")?.fiatMarketAssetId;
}

export function hasCurveFiatMarketValuation(
  target: CurveFiatTargetIdentity & Pick<DexMeasuredExecutionTarget, "tokenIn" | "tokenOut">,
  capturedAt: number,
  assessedAt = capturedAt,
): boolean {
  const assetId = getCurveFiatMarketAssetId(target);
  if (!assetId) return true;
  const token = [target.tokenIn, target.tokenOut].find((leg) => leg.trackedAssetId === assetId);
  const mark = token?.marketMark;
  const closureStart = getReferenceMarketClosureStart("fx", assessedAt);
  return mark?.valuationPolicy === "independent-token-market-v1" && mark.observedAtMode === "upstream" &&
    !mark.fxReference && mark.stablecoinId === assetId &&
    mark.priceUsd === token?.referencePriceUsd && mark.observedAtSec <= Math.min(capturedAt, assessedAt) &&
    assessedAt - mark.observedAtSec <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC &&
    (closureStart == null || isClosureValuationMark(mark, closureStart, assessedAt));
}

export function hasQuotedCurveFiatMarketValuation(
  target: DexMeasuredExecutionTarget,
  profile: DexMeasuredExecutionProfile,
): boolean {
  if (!getCurveFiatMarketAssetId(target)) return true;
  if (profile.adapterProfileId !== target.adapterProfileId || profile.chain !== target.chain || profile.poolId !== target.poolId) return false;
  return hasCurveFiatMarketValuation(target, target.capturedAt, profile.quotedAt) &&
    hasCurveFiatMarketValuation(profile, target.capturedAt, profile.quotedAt);
}

export function createDexMeasuredValuationAdmission(
  nowSec: number,
  sourceRejectedAssetIds: ReadonlySet<string>,
  marketMarks?: ReadonlyMap<string, DexMarketMark>,
) {
  const prices = marketMarks && Object.assign(
    new Map([...marketMarks].map(([id, mark]) => [id, mark.priceUsd])),
    { marketMarks },
  );
  const closedAssets = new Map<string, NonNullable<ReturnType<typeof getClosedReferenceDexValuation>>>();
  const rejectedQuoteAssetIds = new Set(sourceRejectedAssetIds);
  // A stage built while open can reach scoring after the market closes.
  for (const id of marketMarks ? WORKER_TRACKED_META_BY_ID.keys() : []) {
    const valuation = getClosedReferenceDexValuation(prices, id, nowSec);
    if (valuation) {
      closedAssets.set(id, valuation);
      if (!valuation.mark) rejectedQuoteAssetIds.add(id);
    }
  }
  const affectedContracts = new Map<string, string[]>();
  for (const id of new Set([...rejectedQuoteAssetIds, ...closedAssets.keys()])) {
    const meta = WORKER_TRACKED_META_BY_ID.get(id);
    for (const { chain, address } of [...(meta?.contracts ?? []), ...(meta?.tradedContracts ?? [])]) {
      const key = buildChainAddressKey(chain, address);
      const ids = affectedContracts.get(key) ?? [];
      if (!ids.includes(id)) ids.push(id);
      affectedContracts.set(key, ids);
    }
  }
  function legs(target: DexMeasuredExecutionTarget) {
    const inputIds = affectedContracts.get(buildChainAddressKey(target.chain, target.tokenIn.address)) ?? [];
    const outputIds = affectedContracts.get(buildChainAddressKey(target.chain, target.tokenOut.address)) ?? [];
    return [
      [target.stablecoinId, target.tokenIn],
      [target.tokenIn.trackedAssetId, target.tokenIn],
      [target.tokenOut.trackedAssetId, target.tokenOut],
      ...inputIds.map((id) => [id, target.tokenIn] as const),
      ...outputIds.map((id) => [id, target.tokenOut] as const),
    ] as const;
  }

  function rejectsMark(
    id: string,
    stored: DexMeasuredExecutionTarget["tokenIn"]["marketMark"],
    valuedAt: number,
    quotedAt = valuedAt,
  ): boolean {
    const closure = closedAssets.get(id);
    if (!closure) return false;
    return !closure.mark || !isClosureValuationMark(stored, closure.closureStart, valuedAt) || stored.stablecoinId !== id ||
      stored.source !== closure.mark.source ||
      stored.observedAtSec > valuedAt || (!stored.fxReference && valuedAt - stored.observedAtSec > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) ||
      valuedAt > quotedAt || quotedAt > nowSec;
  }

  function rejectsLeg(id: string, token: DexMeasuredExecutionTarget["tokenIn"], capturedAt: number) {
    if (rejectedQuoteAssetIds.has(id)) return true;
    if (!closedAssets.has(id)) return false;
    return token.trackedAssetId !== id || token.marketMark?.priceUsd !== token.referencePriceUsd ||
      rejectsMark(id, token.marketMark, capturedAt);
  }

  return {
    rejectedQuoteAssetIds,
    rejectsQuotedTarget(target: DexMeasuredExecutionTarget, history?: DexMeasuredExecutionObservationHistory | null): boolean {
      const fiatMarketAssetId = getCurveFiatMarketAssetId(target);
      return legs(target).some(([id, token]) => {
        if (id == null || id === fiatMarketAssetId) return false;
        if (rejectsLeg(id, token, target.capturedAt)) return true;
        if (!closedAssets.has(id)) return false;
        const observations = history?.valuationObservations;
        if (!observations?.length || observations.length !== history?.successfulObservationCount ||
          new Set(observations.map((row) => row.quoteGenerationId)).size !== observations.length) return true;
        const leg = token === target.tokenIn ? "tokenIn" : "tokenOut";
        return observations.some((row) => rejectsMark(id, row[leg], row.targetCapturedAt ?? row.quotedAt, row.quotedAt));
      });
    },
    rejectsStagedTarget(target: DexMeasuredExecutionTarget): boolean {
      // These fiat legs have their own proof and quote-time admission policy.
      const fiatMarketAssetId = getCurveFiatMarketAssetId(target);
      return legs(target).some(([id, token]) => id != null && id !== fiatMarketAssetId &&
        (rejectsLeg(id, token, target.capturedAt) || rejectsMark(id, token.marketMark, nowSec)));
    },
  };
}
