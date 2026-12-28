import { logWorkerEventArgs } from "../../../lib/structured-log";
import { hasUsableStablecoinsPayload, loadStablecoinsCache } from "../../../lib/stablecoins-cache";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { CURVE_POOL_CONFIGS } from "@shared/lib/curve-pool-configs";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import { isCanonicalPricePoolKey } from "@shared/lib/pricing-source-pool-provenance";
import { isPricingSourceProtocolOverride } from "@shared/lib/pricing-source-registry";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { normalizePricingSourceKeys } from "@shared/lib/pricing-sources";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  configuredPrimaryUpstreamKeys,
  directUsdVenueKeys,
  readDexPriceLineage,
  USDS_UNISWAP_V4_STABLECOIN_ID,
  USDS_UNISWAP_V4_UPSTREAM_KEYS,
} from "../../../lib/dex-liquidity-price-lineage";
import { pricesAgreeWithinBps } from "../../../lib/price-divergence";
import { DIVERGENCE_THRESHOLD_BPS } from "@shared/lib/pricing-pipeline-constants";
import type { DexAmmExecutionToken } from "@shared/types/dex-execution";
import { IndependentMarketMarkSchema, type StablecoinData } from "@shared/types/supply";
import { hasIndependentMarketFamilies, isEligibleDexMarketMarkSource, type DexMarketMark, type DexValuationPrices } from "../../../lib/dex-api-token-pricing";
import {
  classifyPrimaryDepegTrust,
  hasFreshMultiSourcePrimaryAgreement,
} from "../../../lib/depeg-trust-policy";

export interface TrackedStablecoinMaps {
  stablecoinPriceById: Map<string, number> & DexValuationPrices;
  primaryPriceById: Map<string, number>;
  stablecoinMcapById: Map<string, number>;
  stablecoinPriceProvenanceById: Map<string, Required<Pick<DexAmmExecutionToken, "referencePriceSourceId" | "referencePriceObservedAt">>>;
}

function marketMarkSourceScope(asset: StablecoinData): { scope: "market" | "curve-pools" | "uniswap-v4"; sources: string[] } | null {
  if (WORKER_TRACKED_META_BY_ID.get(asset.id)?.flags.navToken || asset.priceObservedAtMode === "unknown") return null;
  const sources = normalizePricingSourceKeys([asset.priceSource, ...(asset.agreeSources ?? [])]);
  const eligible = sources.length > 0 && sources.every((source) => {
    if (source === "curve-onchain") return CURVE_POOL_CONFIGS.some((config) => config.stablecoinId === asset.id);
    if (source === "uniswap-v4-onchain") return asset.id === USDS_UNISWAP_V4_STABLECOIN_ID;
    return isEligibleDexMarketMarkSource(source);
  });
  if (!eligible) return null;
  if (sources.includes("curve-onchain")) return { scope: "curve-pools", sources };
  if (sources.includes("uniswap-v4-onchain")) return { scope: "uniswap-v4", sources };
  return { scope: "market", sources };
}

/** Re-proves the non-DEX subset of a DEX-backed price before it can value a closed-session leg. */
function admitIndependentMarketMark(asset: StablecoinData, nowSec: number): DexMarketMark | null {
  const parsed = IndependentMarketMarkSchema.safeParse(asset.independentMarketMark);
  if (!parsed.success || WORKER_TRACKED_META_BY_ID.get(asset.id)?.flags.navToken) return null;
  const mark = parsed.data;
  const { priceUsd, observedAtSec, observedAtMode, source } = mark;
  const sources = normalizePricingSourceKeys(source);
  const agreeing = normalizePricingSourceKeys(asset.agreeSources ?? []);
  if (!hasIndependentMarketFamilies(sources) || !sources.every((key) => agreeing.includes(key))) return null;
  if (!Number.isSafeInteger(observedAtSec) || observedAtSec <= 0 || observedAtSec > nowSec ||
    nowSec - observedAtSec > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) return null;
  if (!Number.isFinite(priceUsd) || priceUsd <= 0 ||
    !pricesAgreeWithinBps(priceUsd, asset.price ?? Number.NaN, DIVERGENCE_THRESHOLD_BPS)) return null;
  const { upstreamKeys, pricePoolKeys } = readDexPriceLineage(mark);
  if (pricePoolKeys || upstreamKeys?.length === 0 || upstreamKeys?.some(isCanonicalPricePoolKey)) return null;
  return { priceUsd, observedAtSec, source, corroboration: "multi-source",
    ...(observedAtMode === "upstream" ? { observedAtMode } : {}), ...(upstreamKeys ? { upstreamKeys } : {}) };
}

/** A navToken's guarded NAV reference for measured-execution input legs: the
 *  protocol-redeem override the price pipeline already trust-gated (parent
 *  trust, live ERC-4626 convertToAssets read, publication validation). A
 *  navToken has no fixed peg, so its CoinGecko print is never a trusted quote
 *  leg — without this lane an sUSN pool leg stays unpriced and the Uniswap
 *  USN/sUSN exit route is never built. The cached-rate degradation lane
 *  ("low" confidence) and market prints never qualify; a missing or stale NAV
 *  fails closed. */
function isGuardedNavReferencePrice(asset: StablecoinData, nowSec: number): boolean {
  if (WORKER_TRACKED_META_BY_ID.get(asset.id)?.flags.navToken !== true) return false;
  if (asset.priceConfidence !== "high") return false;
  if (!isPricingSourceProtocolOverride(asset.priceSource ?? null)) return false;
  const observedAt = asset.priceObservedAt ?? asset.priceUpdatedAt ?? null;
  return (
    typeof observedAt === "number" &&
    Number.isFinite(observedAt) &&
    observedAt > 0 &&
    // An observation clock ahead of this stage's clock is not freshness.
    observedAt <= nowSec &&
    nowSec - observedAt <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC
  );
}

/** Load the tracked price and market-cap maps from a single stablecoins-cache
 *  read. The dex-liquidity cron needs both, so loading the (several-hundred-KB)
 *  cache row once avoids a redundant D1 read and deserialisation. */
export async function loadTrackedStablecoinMaps(
  db: D1Database,
  syncStartSec: number,
): Promise<TrackedStablecoinMaps> {
  const marketMarks = new Map<string, DexMarketMark>();
  const closureValuationMarks = new Map<string, DexMarketMark>();
  const curveExecutionMarks = new Map<string, DexMarketMark>();
  const stablecoinPriceById = Object.assign(new Map<string, number>(), { marketMarks, closureValuationMarks, curveExecutionMarks });
  const primaryPriceById = new Map<string, number>();
  const stablecoinMcapById = new Map<string, number>();
  const stablecoinPriceProvenanceById: TrackedStablecoinMaps["stablecoinPriceProvenanceById"] = new Map();
  const stablecoinsCache = await loadStablecoinsCache(db, { mode: "lenient" });
  if (hasUsableStablecoinsPayload(stablecoinsCache)) {
    let skippedWeakTrackedPrices = 0;
    for (const asset of stablecoinsCache.payload.peggedAssets) {
      const mcap = getCirculatingRawOrNull(asset);
      if (mcap !== null && mcap > 0) {
        stablecoinMcapById.set(asset.id, mcap);
      }
      const hasValidAgreeSources = asset.agreeSources === undefined ||
        (Array.isArray(asset.agreeSources) && asset.agreeSources.every((value) => typeof value === "string"));
      const hasValidPriceSource = asset.priceSource == null || typeof asset.priceSource === "string";
      if (!hasValidAgreeSources || !hasValidPriceSource) {
        skippedWeakTrackedPrices++;
        continue;
      }
      const observedAt = asset.priceObservedAt === undefined ? asset.priceUpdatedAt : asset.priceObservedAt;
      // A comparison anchor never values a quote token or supplies corroboration.
      if (isObservedPrice(asset) && asset.price != null && Number.isFinite(asset.price) && asset.price > 0 &&
        asset.priceSource && asset.priceSource !== "cached" &&
        (asset.priceConfidence === "single-source" || asset.priceConfidence === "high") &&
        Number.isSafeInteger(observedAt) && observedAt! > 0 && observedAt! <= syncStartSec &&
        syncStartSec - observedAt! <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) {
        primaryPriceById.set(asset.id, asset.price);
      }
      if (
        asset.price != null &&
        Number.isFinite(asset.price) &&
        asset.price > 0 &&
        (
          classifyPrimaryDepegTrust(asset, syncStartSec) === "authoritative" ||
          hasFreshMultiSourcePrimaryAgreement(asset, syncStartSec) ||
          isGuardedNavReferencePrice(asset, syncStartSec)
        )
      ) {
        stablecoinPriceById.set(asset.id, asset.price);
        if (asset.priceSource && Number.isSafeInteger(observedAt) && observedAt! > 0 &&
          observedAt! <= syncStartSec && syncStartSec - observedAt! <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) {
          stablecoinPriceProvenanceById.set(asset.id, {
            referencePriceSourceId: asset.priceSource,
            referencePriceObservedAt: observedAt!,
          });
          const scoped = observedAt === asset.priceObservedAt ? marketMarkSourceScope(asset) : null;
          if (scoped) {
            const lineage = readDexPriceLineage(asset);
            const mark: DexMarketMark = { priceUsd: asset.price, observedAtSec: observedAt!, source: asset.priceSource,
              ...(asset.priceObservedAtMode === "upstream" ? { observedAtMode: asset.priceObservedAtMode } : {}),
              ...(hasFreshMultiSourcePrimaryAgreement(asset, syncStartSec) ? { corroboration: "multi-source" as const } : {}),
              ...lineage };
            if (scoped.scope === "market") {
              marketMarks.set(asset.id, mark);
            } else if (lineage.upstreamKeys?.length !== 0 && (lineage.pricePoolKeys?.length !== 0 || lineage.upstreamKeys)) {
              // Configured on-chain DEX primaries are independent only outside their physical pool/venue lineage.
              const baseUpstreamKeys = scoped.scope === "uniswap-v4"
                ? [
                    ...USDS_UNISWAP_V4_UPSTREAM_KEYS,
                    ...scoped.sources.flatMap((source) => directUsdVenueKeys(source, asset.symbol, asset.id) ?? []),
                  ]
                : [...configuredPrimaryUpstreamKeys(asset.id)];
              const upstreamKeys = [...new Set([...baseUpstreamKeys, ...(lineage.upstreamKeys ?? []), ...(lineage.pricePoolKeys ?? [])])];
              const pricePoolKeys = upstreamKeys.filter(isCanonicalPricePoolKey);
              const scopedMark: DexMarketMark = {
                ...mark,
                upstreamKeys,
                ...(pricePoolKeys.length > 0 ? { pricePoolKeys } : {}),
              };
              if (scoped.scope === "uniswap-v4") {
                marketMarks.set(asset.id, scopedMark);
              } else {
                curveExecutionMarks.set(asset.id, scopedMark);
              }
            }
          }
        }
      } else {
        skippedWeakTrackedPrices++;
      }
      // Keep fresh non-DEX market marks isolated for closed-session valuation even if a co-voting DEX leg aged past 30m.
      if (asset.price != null && Number.isFinite(asset.price) && asset.price > 0 &&
        asset.priceConfidence === "high" && !marketMarks.has(asset.id)) {
        const independentMark = admitIndependentMarketMark(asset, syncStartSec);
        if (independentMark) closureValuationMarks.set(asset.id, independentMark);
      }
    }
    if (skippedWeakTrackedPrices > 0) {
      logWorkerEventArgs("handler", "info",
        `[dex-liquidity] Ignoring ${skippedWeakTrackedPrices} tracked stablecoin price(s) as weak/stale quote legs`,
      );
    }
  } else {
    logWorkerEventArgs("handler", "warn",
      "[dex-liquidity] Stablecoins cache unavailable for tracked quote pricing and market cap data; using reference-only / absolute fallback",
    );
  }

  return { stablecoinPriceById, primaryPriceById, stablecoinMcapById, stablecoinPriceProvenanceById };
}
