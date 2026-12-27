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
import { normalizePricingSourceKeys } from "@shared/lib/pricing-sources";
import { getReferenceMarketClosureStart } from "@shared/lib/reference-market-hours";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { DexMeasuredExecutionTarget, DexMeasuredExecutionProfile, DexMeasuredExecutionObservationHistory } from "@shared/types/measured-execution";
import {
  getClosedReferenceDexValuation,
  isClosureValuationMark,
  isEligibleDexMarketMarkSource,
  type DexMarketMark,
} from "../../lib/dex-api-token-pricing";
import { CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY } from "../../lib/dex-liquidity-price-lineage";
import { getNaturalFxCadence } from "../../lib/fx-cadence";
import { DEX_LIQUIDITY_SCORING_STAGE_MAX_AGE_SEC } from "../dex-liquidity/scoring-stage-contract";
import { buildPriceValidationContext } from "../../lib/price-validation";
import { canonicalExitRouteAssetKey as buildChainAddressKey } from "@shared/types/exit-route-identity";
import { CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, getCurveCryptoSwapReviewedPolicy } from "./curve-cryptoswap";

export const DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE = "reference-market-closed-valuation-unavailable";
export const DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE = "curve-fiat-token-market-valuation-unavailable";
const DEX_MEASURED_REFERENCE_PRICE_MAX_REL_DIFF = 0.02;

type StoredExecutionMark = DexMeasuredExecutionTarget["tokenIn"]["marketMark"];

function relativeDifference(left: number, right: number): number {
  if (!Number.isFinite(left) || !Number.isFinite(right) || left <= 0 || right <= 0) return Infinity;
  return Math.abs(left / right - 1);
}

/**
 * A stored closed-session mark must prove its own admission: the asset's own FX reference on its
 * natural cadence, or a market consensus of at least two independent families (one hard market)
 * observed after the close. Quote-time labels never override the registry or the tracked identity.
 */
function isEligibleClosedSessionMark(id: string, stored: NonNullable<StoredExecutionMark>): boolean {
  if (stored.stablecoinId !== id || !Number.isFinite(stored.priceUsd) || stored.priceUsd <= 0) return false;
  if (WORKER_TRACKED_META_BY_ID.get(id)?.flags.navToken === true) return false;
  if (stored.fxReference) {
    if (stored.observedAtMode !== undefined || stored.corroboration !== undefined || stored.valuationPolicy !== undefined) return false;
    const expectedPegKey = buildPriceValidationContext({ stablecoinId: id }).pegType;
    if (!expectedPegKey || stored.fxReference.pegKey !== expectedPegKey || stored.source !== `fx-reference:${expectedPegKey}`) return false;
    const naturalCadence = getNaturalFxCadence(expectedPegKey);
    const { cadence } = stored.fxReference;
    return cadence === "intraday" || (naturalCadence !== null && (cadence === naturalCadence || cadence === "calendar-daily"));
  }
  if (stored.valuationPolicy !== undefined) return false;
  const sources = normalizePricingSourceKeys(stored.source);
  if (sources.length === 0 || !sources.every(isEligibleDexMarketMarkSource)) return false;
  const entries = sources.map((source) => getPricingSourceRegistryEntry(source)!);
  const families = new Set(entries.map((entry) => entry.depegSourceFamily));
  if (families.size < 2 || !entries.some((entry) => entry.trustTier === "hard_market")) return false;
  return stored.corroboration === "multi-source" ||
    (stored.observedAtMode === "upstream" && entries.some((entry) => entry.supportsUpstreamObservedAt));
}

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
      key === CURVE_POLYGON_CHAINLINK_USDC_ORACLE_KEY ||
      (key.startsWith("venue:") ? getPricingSourceRegistryEntry(key.slice(6))?.trustTier === "hard_market" : isCanonicalPricePoolKey(key))))) {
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

/**
 * `marksAssessedAtSec` is the clock at which the source stage admitted `marketMarks`. Session detection
 * stays at `nowSec` (ADR-45); mark coherence uses the stage clock only when it is a valid past clock no older
 * than the stage age limit and inside the same reference closure, otherwise `nowSec` (fail-closed, legacy
 * stages included).
 */
export function createDexMeasuredValuationAdmission(
  nowSec: number,
  sourceRejectedAssetIds: ReadonlySet<string>,
  marketMarks?: ReadonlyMap<string, DexMarketMark>,
  marksAssessedAtSec?: number,
) {
  const prices = marketMarks && Object.assign(
    new Map([...marketMarks].map(([id, mark]) => [id, mark.priceUsd])),
    { marketMarks },
  );
  const closedAssets = new Map<string, NonNullable<ReturnType<typeof getClosedReferenceDexValuation>> & { markClockSec: number }>();
  const rejectedQuoteAssetIds = new Set(sourceRejectedAssetIds);
  const stageClockSec = marksAssessedAtSec !== undefined && Number.isSafeInteger(marksAssessedAtSec) &&
    marksAssessedAtSec > 0 && marksAssessedAtSec <= nowSec &&
    nowSec - marksAssessedAtSec <= DEX_LIQUIDITY_SCORING_STAGE_MAX_AGE_SEC ? marksAssessedAtSec : null;
  // A stage built while open can reach scoring after the market closes.
  for (const id of marketMarks ? WORKER_TRACKED_META_BY_ID.keys() : []) {
    const session = getClosedReferenceDexValuation(prices, id, nowSec);
    if (session) {
      const markClockSec = stageClockSec !== null &&
        getReferenceMarketClosureStart(session.market, stageClockSec) === session.closureStart ? stageClockSec : nowSec;
      const valuation = markClockSec === nowSec ? session : getClosedReferenceDexValuation(prices, id, markClockSec)!;
      const validMark = valuation.mark && isEligibleClosedSessionMark(id, { stablecoinId: id, ...valuation.mark })
        ? valuation.mark
        : null;
      closedAssets.set(id, { ...valuation, mark: validMark, markClockSec });
      if (!validMark) rejectedQuoteAssetIds.add(id);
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
    stored: StoredExecutionMark,
    valuedAt: number,
    quotedAt = valuedAt,
  ): boolean {
    const closure = closedAssets.get(id);
    if (!closure) return false;
    if (!closure.mark || !stored) return true;
    if (valuedAt < closure.closureStart || quotedAt < closure.closureStart) return true;
    return !isClosureValuationMark(stored, closure.closureStart, valuedAt) || !isEligibleClosedSessionMark(id, stored) ||
      stored.observedAtSec > valuedAt || (!stored.fxReference && valuedAt - stored.observedAtSec > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) ||
      valuedAt > quotedAt || quotedAt > nowSec;
  }

  type QuotedTargetRejectionReason =
    | typeof DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE
    | "token-reference-price-mismatch";

  function legRejectionReason(
    id: string,
    token: DexMeasuredExecutionTarget["tokenIn"],
    capturedAt: number,
  ): QuotedTargetRejectionReason | null {
    if (rejectedQuoteAssetIds.has(id)) return DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE;
    const closure = closedAssets.get(id);
    if (!closure) return null;
    if (
      closure.mark &&
      relativeDifference(token.referencePriceUsd, closure.mark.priceUsd) > DEX_MEASURED_REFERENCE_PRICE_MAX_REL_DIFF
    ) {
      return "token-reference-price-mismatch";
    }
    if (
      token.trackedAssetId !== id || !closure.mark || !token.marketMark ||
      token.marketMark.priceUsd !== token.referencePriceUsd ||
      rejectsMark(id, token.marketMark, capturedAt)
    ) {
      return DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE;
    }
    return null;
  }

  function getQuotedTargetRejectionReason(
    target: DexMeasuredExecutionTarget,
    history?: DexMeasuredExecutionObservationHistory | null,
    selectedQuoteGenerationId?: string,
  ): QuotedTargetRejectionReason | null {
    const fiatMarketAssetId = getCurveFiatMarketAssetId(target);
    let closureUnavailable = false;
    for (const [id, token] of legs(target)) {
      if (id == null || id === fiatMarketAssetId) continue;
      const legReason = legRejectionReason(id, token, target.capturedAt);
      if (legReason === "token-reference-price-mismatch") return legReason;
      if (legReason === DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE) {
        closureUnavailable = true;
        continue;
      }
      if (!closedAssets.has(id)) continue;
      const observations = history?.valuationObservations;
      if (!observations?.length || observations.length !== history?.successfulObservationCount ||
        new Set(observations.map((row) => row.quoteGenerationId)).size !== observations.length) {
        closureUnavailable = true;
        continue;
      }
      if (selectedQuoteGenerationId !== undefined &&
        !observations.some((row) => row.quoteGenerationId === selectedQuoteGenerationId)) {
        closureUnavailable = true;
        continue;
      }
      const leg = token === target.tokenIn ? "tokenIn" : "tokenOut";
      if (observations.some((row) => rejectsMark(id, row[leg], row.targetCapturedAt ?? row.quotedAt, row.quotedAt))) {
        closureUnavailable = true;
      }
    }
    return closureUnavailable ? DEX_MEASURED_CLOSURE_VALUATION_UNAVAILABLE : null;
  }

  return {
    rejectedQuoteAssetIds,
    getQuotedTargetRejectionReason,
    rejectsQuotedTarget(
      target: DexMeasuredExecutionTarget,
      history?: DexMeasuredExecutionObservationHistory | null,
      selectedQuoteGenerationId?: string,
    ): boolean {
      return getQuotedTargetRejectionReason(target, history, selectedQuoteGenerationId) !== null;
    },
    rejectsStagedTarget(target: DexMeasuredExecutionTarget): boolean {
      const fiatMarketAssetId = getCurveFiatMarketAssetId(target);
      return legs(target).some(([id, token]) => {
        if (id == null || id === fiatMarketAssetId) return false;
        // Same-stage evidence must equal the mark this run closed on; later quotes may carry their own.
        const closure = closedAssets.get(id);
        if (closure && (!closure.mark || token.marketMark?.source !== closure.mark.source || token.marketMark?.priceUsd !== closure.mark.priceUsd)) {
          return true;
        }
        return legRejectionReason(id, token, target.capturedAt) !== null || rejectsMark(id, token.marketMark, closure?.markClockSec ?? nowSec);
      });
    },
    getClosedSessionStartSec: (target: DexMeasuredExecutionTarget): number | null => {
      const fiatMarketAssetId = getCurveFiatMarketAssetId(target);
      let latestClosureStart: number | null = null;
      for (const [id] of legs(target)) {
        if (id == null || id === fiatMarketAssetId) continue;
        const closure = closedAssets.get(id);
        if (closure && (latestClosureStart === null || closure.closureStart > latestClosureStart)) {
          latestClosureStart = closure.closureStart;
        }
      }
      return latestClosureStart;
    },
  };
}
