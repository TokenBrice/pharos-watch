import { LEGACY_SOLOMON_USDV_ID, isSolomonPriceIdentityAllowed } from "../../lib/solomon-usdv-identity";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { isRecord } from "@shared/lib/type-guards";
import { canCarryPriceChecks } from "@shared/types/price";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { isKinesisWrapperSupplyCutoverActive } from "@shared/lib/supply-perimeter-changes";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { hasReconciledStrictNativeSupplyPacket, isAdmittedCanonicalNativeSupplySource, isKinesisWrapperSupplyId, isPinnedNativeSharesWorkflow, prefersOnChainSupplyMcap, requiresCanonicalNativeSupply, requiresOriginalSupplyObservedAt, reviewedMissingLegs } from "@shared/lib/onchain-supply-probe";
import { admitSupplyBuckets, getUsdMarketCapBaselineOrNull, projectUsdMarketCapBaselineBuckets, type SupplyChangeBaselines } from "@shared/lib/supply";
import { parseDetailSnapshotSourceClock } from "@shared/lib/detail-snapshot-inputs";
import { addFreshnessHeaders } from "../../lib/api-freshness-headers";
import { loadStablecoinsCache, type StablecoinsCacheLoadResult } from "../../lib/stablecoins-cache";
import { hasUsableCurrentPrice } from "../../lib/current-peg-observations";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { applyWrapperDetailHistoryFreshness, createDetailHistoryUnavailableResponse, createWrapperDetailUnavailableResponse, hasCurrentCommodityHistory } from "./shared";

interface OverlayCanonicalDetailInput {
  detail: Record<string, unknown>;
  status?: number;
  statusText?: string;
  headers: Headers;
}

interface OverlayCanonicalDetailResult {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Headers;
  detail: Record<string, unknown>;
  unavailableResponse?: Response;
  mutated: boolean;
}

const CANONICAL_DETAIL_FIELDS = [
  "currentPeg", "priceDerivation", "pricePublicationReason", "priceChecks",
  "nominalPriceReference", "currentSupplyRestored", "currentSupplyUnavailableReason",
  "currentSupplyExcludedChains", "currentSupplyComparisonExcludedChains", "currentSupplySource",
  "currentSupplyValuationPriceUsd", "currentCirculatingNative", "currentCirculatingPrevWeekUSD",
  "currentCirculatingPrevMonthUSD", "supplyChangeBaselines",
] as const;

export async function overlayCanonicalDetailObject(
  db: D1Database,
  stablecoinId: string,
  input: OverlayCanonicalDetailInput,
  publication?: StablecoinsCacheLoadResult,
  now = Math.floor(Date.now() / 1000),
): Promise<OverlayCanonicalDetailResult> {
  const wrapper = isKinesisWrapperSupplyCutoverActive(stablecoinId, now);
  // Only top-level fields change. Keep provider history and the input object intact.
  let detail = { ...input.detail };
  let status = input.status ?? 200;
  let statusText = input.statusText ?? "";
  let headers = new Headers(input.headers);
  let unavailableResponse: Response | undefined;
  let mutated = false;
  const currentResult = (): OverlayCanonicalDetailResult => ({
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers,
    detail,
    unavailableResponse,
    mutated,
  });

  try {
    const currentHistory = hasCurrentCommodityHistory(stablecoinId, detail);
    let hasWrapperHistory = false;
    if (!currentHistory || wrapper) {
      headers.delete("Content-Length");
      hasWrapperHistory = wrapper && currentHistory && applyWrapperDetailHistoryFreshness(detail, headers, now);
      if (wrapper && !hasWrapperHistory) {
        const failedReason = typeof detail.historyUnavailableReason === "string" ? detail.historyUnavailableReason : undefined;
        detail = failedReason ? { tokens: [], historyUnavailableReason: failedReason } : { tokens: [] };
        unavailableResponse = failedReason
          ? createDetailHistoryUnavailableResponse(failedReason)
          : createWrapperDetailUnavailableResponse();
        status = unavailableResponse.status;
        statusText = unavailableResponse.statusText;
        headers = new Headers(unavailableResponse.headers);
      } else if (!currentHistory) {
        detail = { tokens: [] };
        headers.delete("X-Data-Updated-At");
        headers.delete("X-Data-Age");
        headers.set("Cache-Control", "no-store");
      }
      mutated = true;
    }
    // Only the admitted publication can set canonical checkpoints and provenance.
    for (const field of CANONICAL_DETAIL_FIELDS) {
      if (field in detail) {
        delete detail[field];
        headers.delete("Content-Length");
        mutated = true;
      }
    }
    if (stablecoinId === LEGACY_SOLOMON_USDV_ID) {
      delete detail.price;
      delete detail.gecko_id;
      delete detail.geckoId;
      headers.delete("Content-Length");
      mutated = true;
    }
    if (status >= 200 && status < 300 && !isObservedPrice({
      priceSource: typeof detail.priceSource === "string" ? detail.priceSource : null,
      priceObservedAtMode: typeof detail.priceObservedAtMode === "string" ? detail.priceObservedAtMode : null,
    })) {
      detail.price = null;
      detail.priceConfidence = null;
      detail.priceObservedAt = null;
      headers.delete("Content-Length");
      mutated = true;
    }
    const strictNative = requiresOriginalSupplyObservedAt({ id: stablecoinId });
    const canonicalNativeOnly = requiresCanonicalNativeSupply({ id: stablecoinId });
    const markCanonicalSupplyUnavailable = () => {
      detail.currentCirculatingNative = null;
      detail.currentCirculatingUSD = {};
      delete detail.currentSupplyValuationPriceUsd;
      delete detail.currentCirculatingPrevDayUSD;
      delete detail.currentSupplyObservedAt;
      delete detail.currentSupplyRestored;
      headers.delete("Content-Length");
      mutated = true;
    };
    // Read the publication, not price_cache: a last-good replay could resurrect
    // a quote that the current pricing pipeline deliberately withheld.
    const canonical = publication ?? await loadStablecoinsCache(db, { mode: "strict", contract: "published" });
    if (canonical.kind !== "ok") {
      if (canonicalNativeOnly) markCanonicalSupplyUnavailable();
      return currentResult();
    }
    const cacheAge = now - canonical.updatedAt;
    if (!Number.isFinite(cacheAge) || canonical.updatedAt <= 0 || cacheAge < 0) {
      if (canonicalNativeOnly) markCanonicalSupplyUnavailable();
      return currentResult();
    }

    const coin = canonical.payload.peggedAssets.find((asset) => asset.id === stablecoinId);
    // Reuse the already-read publication: current USD supply must match the list,
    // even when a provider's daily history is older or its own price is unavailable.
    const wrapperSupplyClock = coin?.supplyObservedAt;
    const wrapperSupplyUnverified = (isKinesisWrapperSupplyId(stablecoinId) && wrapper !== (coin?.supplySource === "onchain-total-supply")) || (wrapper && (
      typeof wrapperSupplyClock !== "number" || !Number.isSafeInteger(wrapperSupplyClock) ||
      wrapperSupplyClock <= 0 || wrapperSupplyClock > now || now - wrapperSupplyClock > API_FRESHNESS_MAX_AGE_SEC.stablecoins));
    const strictNativeAdmitted = !strictNative
      || (coin != null && hasReconciledStrictNativeSupplyPacket(coin, WORKER_ACTIVE_META_BY_ID.get(stablecoinId), now));
    const canonicalNativeSourceAdmitted = !canonicalNativeOnly
      || (coin != null && isAdmittedCanonicalNativeSupplySource(coin, coin.supplySource));
    const hasCurrentSupply = coin != null && !coin.frozen && !wrapperSupplyUnverified && stablecoinId !== LEGACY_SOLOMON_USDV_ID &&
      !coin.supplyUnavailableReason && strictNativeAdmitted && canonicalNativeSourceAdmitted &&
      admitSupplyBuckets(coin.circulating).status === "observed";
    if (hasCurrentSupply) {
      detail.currentCirculatingUSD = coin.circulating;
      if (coin.circulatingNative !== undefined) detail.currentCirculatingNative = coin.circulatingNative;
      if (typeof coin.valuationPriceUsd === "number" && Number.isFinite(coin.valuationPriceUsd) && coin.valuationPriceUsd > 0) {
        detail.currentSupplyValuationPriceUsd = coin.valuationPriceUsd;
      }
      if (coin.supplySource !== undefined) detail.currentSupplySource = coin.supplySource;
      detail.currentSupplyRestored = coin.supplyRestored === true;
      if (coin.supplyChainGuard?.partialCoverage === true) {
        detail.currentSupplyExcludedChains = coin.supplyChainGuard.chains
          .filter((chain) => chain.resolution === "unavailable").map((chain) => chain.chainLabel);
      }
      const matchedPerimeter = coin.supplyChainGuard?.partialCoverage !== true && coin.supplyChainGuard?.matchedComparisonWindows != null;
      if (matchedPerimeter) detail.currentSupplyComparisonExcludedChains = coin.supplyChainGuard!.chains.map((chain) => chain.chainLabel);
      const historicalBuckets = (window: keyof SupplyChangeBaselines, previous: Record<string, number>) =>
        getUsdMarketCapBaselineOrNull(coin, window) == null ? {} : projectUsdMarketCapBaselineBuckets(coin, window, previous);
      if (coin.supplyChangeBaselines !== undefined) detail.supplyChangeBaselines = coin.supplyChangeBaselines;
      detail.currentCirculatingPrevDayUSD = historicalBuckets("day", coin.circulatingPrevDay);
      // Provider history can carry a different valuation from the admitted non-USD close, and still counts
      // the chains a matched comparison perimeter excludes (Pricing v6.90). It never held reviewed missing legs.
      if (coin.pegType !== "peggedUSD" || matchedPerimeter || reviewedMissingLegs(coin.id).length > 0) {
        detail.currentCirculatingPrevWeekUSD = historicalBuckets("week", coin.circulatingPrevWeek);
        detail.currentCirculatingPrevMonthUSD = historicalBuckets("month", coin.circulatingPrevMonth);
      }
      const supplyObservedAt = coin.supplyObservedAt;
      detail.currentSupplyObservedAt = typeof supplyObservedAt === "number" && Number.isFinite(supplyObservedAt) &&
        supplyObservedAt > 0 && supplyObservedAt <= now ? supplyObservedAt : canonical.updatedAt;
    }
    // A canonical producer refusal must not be resurrected from provider history.
    const supplyUnavailableReason = coin?.supplyUnavailableReason
      ?? (coin?.supplyChainGuard?.status === "unavailable" ? coin.supplyChainGuard.reason : undefined);
    const preferredSupplyUnavailable = coin != null && (prefersOnChainSupplyMcap(coin) || isPinnedNativeSharesWorkflow(coin) || ["xaut-tether", "hbd-hive"].includes(coin.id)) &&
      coin.supplySource === "onchain-supply-withheld" && admitSupplyBuckets(coin.circulating).status !== "observed";
    const supplyUnavailable = !coin?.frozen && stablecoinId !== LEGACY_SOLOMON_USDV_ID && !hasCurrentSupply && (
      canonicalNativeOnly || (coin != null && (supplyUnavailableReason != null || preferredSupplyUnavailable || wrapperSupplyUnverified))
    );
    if (supplyUnavailable) {
      detail.currentCirculatingNative = null;
      detail.currentSupplyUnavailableReason = supplyUnavailableReason;
      if (supplyUnavailableReason == null) detail.currentCirculatingUSD = {};
      else delete detail.currentCirculatingUSD;
      delete detail.currentSupplyValuationPriceUsd;
      delete detail.currentCirculatingPrevDayUSD;
      delete detail.currentSupplyObservedAt;
      delete detail.currentSupplyRestored;
    }
    if (coin?.nominalPriceReference) detail.nominalPriceReference = coin.nominalPriceReference;
    const observedAt = coin?.priceObservedAt === undefined ? coin?.priceUpdatedAt : coin.priceObservedAt;
    // A new publication carries unavailable/nominal observations too, so provider
    // fallback cannot put a different quote beside its current peg fields.
    const canEnrichPrice = coin != null && !coin.frozen && (coin.currentPeg != null || hasUsableCurrentPrice(coin)) &&
      isSolomonPriceIdentityAllowed(stablecoinId, coin.priceSource, coin.agreeSources);
    if (!hasCurrentSupply && !supplyUnavailable && !coin?.nominalPriceReference && !canEnrichPrice) return currentResult();
    const wrapperCurrentOnly = wrapper && !hasWrapperHistory;
    if (wrapperCurrentOnly) {
      const currentPrice = canEnrichPrice && coin != null && hasUsableCurrentPrice(coin) && typeof observedAt === "number" &&
        observedAt > 0 && observedAt <= now && now - observedAt <= API_FRESHNESS_MAX_AGE_SEC.stablecoins;
      if (cacheAge > API_FRESHNESS_MAX_AGE_SEC.stablecoins || (!hasCurrentSupply && !currentPrice)) return currentResult();
    }

    // Detail display follows the current publication, not the stricter observation
    // window for triggering depeg events. Preserve the quote's original timestamp.
    const remaining = Math.max(0, Math.floor(API_FRESHNESS_MAX_AGE_SEC.stablecoins - cacheAge));
    // Retained history has its own clock, budget and non-fresh verdict.
    const retained = hasWrapperHistory || (!wrapperCurrentOnly && headers.has("X-Data-Freshness-Reason"));
    let compositeClock = canonical.updatedAt;
    if (wrapperCurrentOnly) {
      headers.set("X-Data-Updated-At", String(canonical.updatedAt));
      if (typeof detail.historyUnavailableReason === "string") {
        headers.set("Cache-Control", "no-store");
        headers.set("X-Data-Freshness", "degraded");
        headers.set("X-Data-Freshness-Reason", detail.historyUnavailableReason);
        headers.set("Warning", '110 - "History unavailable"');
      } else {
        headers.delete("X-Data-Freshness");
        headers.delete("X-Data-Freshness-Reason");
      }
    } else if (!retained) {
      const detailClock = parseDetailSnapshotSourceClock(headers.get("X-Data-Updated-At") ?? "");
      if (detailClock !== null || !currentHistory) {
        compositeClock = Math.min(canonical.updatedAt, detailClock ?? canonical.updatedAt);
        headers.set("X-Data-Updated-At", String(compositeClock));
      }
    }
    const freshness = addFreshnessHeaders(
      { "X-Data-Freshness": headers.get("X-Data-Freshness") ?? "fresh" },
      compositeClock, API_FRESHNESS_MAX_AGE_SEC.stablecoins, { assessedAt: now },
    );
    if (!retained) {
      headers.set("X-Data-Age", freshness["X-Data-Age"]);
      headers.set("X-Data-Freshness", freshness["X-Data-Freshness"]);
      headers.set("X-Data-Freshness-Budget", freshness["X-Data-Freshness-Budget"]);
      if (freshness["X-Data-Freshness-Reason"]) {
        headers.set("X-Data-Freshness-Reason", freshness["X-Data-Freshness-Reason"]);
      }
    }
    if (freshness.Warning && !headers.has("Warning")) headers.set("Warning", freshness.Warning);
    if (freshness["Cache-Control"] === "no-store") headers.set("Cache-Control", "no-store");
    // Bound both browser and edge reuse without clearing stale-history warnings
    // or replacing a no-store policy with a fresh cache policy.
    const cacheControl = headers.get("Cache-Control");
    if (cacheControl) {
      headers.set("Cache-Control", cacheControl.replace(
        /\b(s-maxage|max-age)=(\d+)/g,
        (_, directive: string, seconds: string) => `${directive}=${Math.min(Number(seconds), remaining)}`,
      ));
    }
    headers.delete("Content-Length");
    unavailableResponse = undefined;
    if (wrapperCurrentOnly) {
      status = 200;
      statusText = "";
    }
    detail = {
      ...detail,
      ...(canEnrichPrice && coin ? {
        price: coin.price,
        ...(coin.priceChecks && canCarryPriceChecks(coin) ? { priceChecks: coin.priceChecks } : {}),
        ...(coin.currentPeg ? { currentPeg: coin.currentPeg } : {}),
        priceSource: coin.priceSource,
        priceConfidence: coin.priceConfidence,
        ...(coin.pricePublicationReason ? { pricePublicationReason: coin.pricePublicationReason } : {}),
        priceUpdatedAt: coin.priceUpdatedAt,
        priceObservedAt: observedAt,
        priceObservedAtMode: coin.priceObservedAtMode,
        priceSyncedAt: coin.priceSyncedAt,
        consensusSources: coin.consensusSources,
        agreeSources: coin.agreeSources,
        priceSourceConfidenceProfile: coin.priceSourceConfidenceProfile,
        ...(coin.priceDerivation ? { priceDerivation: coin.priceDerivation } : {}),
      } : {}),
    };
    mutated = true;
    return currentResult();
  } catch (error) {
    logWorkerEventArgs("api", "warn", `[detail] canonical price unavailable stablecoin=${stablecoinId}`, error);
    return currentResult();
  }
}

export interface ResolvedDetail {
  detail: unknown;
  status: number;
  statusText: string;
  headers: Headers;
  original?: () => Response;
}

/** Keep the original wire body available for unchanged or unusable provider data. */
export async function resolveDetailOverlay(
  db: D1Database,
  stablecoinId: string,
  source: ResolvedDetail | Response,
  active: boolean,
  publication?: StablecoinsCacheLoadResult,
): Promise<ResolvedDetail | Response> {
  const now = Math.floor(Date.now() / 1000);
  let input = source;
  if (input instanceof Response) {
    if (!active || source.status !== 503 || !isKinesisWrapperSupplyCutoverActive(stablecoinId, now)) return source;
    const failedReason = source.headers.get("X-Data-Freshness-Reason") === "wrapper-history-read-failed"
      ? "wrapper-history-read-failed"
      : undefined;
    input = {
      detail: failedReason ? { tokens: [], historyUnavailableReason: failedReason } : { tokens: [] },
      status: source.status, statusText: source.statusText, headers: source.headers,
    };
  }
  if (!isRecord(input.detail)) return input;
  if (!active) {
    // Inactive records serve retained provider history without a canonical quote overlay.
    if (!("priceChecks" in input.detail)) return input;
    const { priceChecks: _checks, ...detail } = input.detail;
    const headers = new Headers(input.headers);
    headers.delete("Content-Length");
    return { detail, headers, status: input.status, statusText: input.statusText };
  }
  const result = await overlayCanonicalDetailObject(db, stablecoinId, { ...input, detail: input.detail }, publication, now);
  return result.unavailableResponse ?? (result.mutated ? result : input);
}

export function detailResponse(result: ResolvedDetail | Response): Response {
  if (result instanceof Response) return result;
  if (result.original) return result.original();
  return new Response(JSON.stringify(result.detail), {
    status: result.status,
    statusText: result.statusText || undefined,
    headers: result.headers,
  });
}

/** Enrich the response only; historical detail cache generations stay provider-owned. */
export async function overlayCanonicalDetail(
  db: D1Database,
  stablecoinId: string,
  response: Response,
  publication?: StablecoinsCacheLoadResult,
): Promise<Response> {
  try {
    const source = response.ok ? {
      detail: await response.clone().json(), status: response.status, statusText: response.statusText,
      headers: response.headers, original: () => response,
    } : response;
    return detailResponse(await resolveDetailOverlay(db, stablecoinId, source, true, publication));
  } catch (error) {
    logWorkerEventArgs("api", "warn", `[detail] canonical price unavailable stablecoin=${stablecoinId}`, error);
    return response;
  }
}
