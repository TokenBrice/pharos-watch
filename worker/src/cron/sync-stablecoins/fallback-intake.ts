import { logWorkerEventArgs } from "../../lib/structured-log";
import { WORKER_ACTIVE_META_BY_ID, WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { FROZEN_SNAPSHOTS } from "@shared/lib/stablecoins/frozen-snapshots";
import { getOnchainSupplyHoldReason, isKinesisWrapperSupplyId, isOnchainSupplyPartitionExcluded, isPinnedNativeSharesWorkflow, prefersOnChainSupplyMcap, selectCuratedAggregateOnchainSupplyProbeContracts, SFRAX_STOCK_PERIMETER } from "@shared/lib/onchain-supply-probe";
import { isKinesisWrapperSupplyCutoverActive } from "@shared/lib/supply-perimeter-changes";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { MIN_VALID_ASSET_COUNT } from "../../lib/stablecoin-intake-policy";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { CronProgressReporter } from "../../lib/cron-logger";
import type { DwellirNativeCapability } from "../../lib/dwellir-native";
import { throwIfAborted } from "../../lib/abort";
import { validatePricingSourceFreshness } from "../../lib/pricing-source-freshness";
import type { PriceValidationReferences } from "../../lib/price-validation";
import type { TrustedPriceReference } from "../../lib/price-publish-policy";
import { buildSyncMetadata, hydrateGeckoIdAliases, type CronResult } from "./payload-normalize";
import { restorePreferredNativeSupply } from "./supply-restore";
import { filterStructurallyValidAssets, normalizeChainCirculating } from "./phase-helpers";
import { reportStablecoinsStage } from "./runtime";
import type { PeggedAsset } from "./enrich-prices";
import { mergeFrozenSnapshots } from "./intake";
import { NAV_PARENT_ONLY_GECKO_IDS } from "./supplemental-assets";
import {
  JOINED_SUPPLY_OBSERVATION_MAX_AGE_SEC,
  MOVEMENT_USDCX_ID,
  fetchCuratedAggregateOnChainMcap,
  fetchOnChainMcap,
  toPublicChainCirculating,
} from "./supplemental-assets/onchain-supply";
import type { OnChainMcapResult } from "./supplemental-assets/onchain-supply";
import { admitsSupplementalValuation, buildSupplementalAsset, getCoinGeckoCapQuantity, pegTypeKey, toPositiveFiniteNumber, valuesSupplyAtContractRate, type CoinGeckoMcapData } from "./supplemental-assets/shared";

export type CuratedSupplyReader = typeof fetchCuratedAggregateOnChainMcap;

/** Both reads have their own time budget, and the job has room for one of each. */
const isReadOncePerRun = (id: string) => id === MOVEMENT_USDCX_ID || id === "susdc-spark-v1";

/**
 * Value the counted units at another admitted price; their clock and source stay. Fails closed without a unit count, and
 * for a read whose share rates or attested chain split are bound to the first price. Neither coin has those today.
 */
function revalueSupply(read: OnChainMcapResult, fromPriceUsd: number, toPriceUsd: number): OnChainMcapResult | null {
  const now = Math.floor(Date.now() / 1000);
  if (read.observedAtKind !== "pinned-state" || read.observedAt == null || !Number.isSafeInteger(read.observedAt)
    || read.observedAt > now || now - read.observedAt > JOINED_SUPPLY_OBSERVATION_MAX_AGE_SEC) return null;
  if (fromPriceUsd === toPriceUsd) return read;
  const mcap = (read.nativeSupply ?? Number.NaN) * toPriceUsd;
  if (!Number.isFinite(mcap) || !read.chainCirculating || read.valuationPriceUsd != null || read.nativeChainPartition) return null;
  return {
    ...read, mcap,
    chainCirculating: Object.fromEntries(Object.entries(read.chainCirculating)
      .map(([label, row]) => [label, { ...row, current: row.current / fromPriceUsd * toPriceUsd }])),
  };
}

/**
 * One reader per run, shared by supplemental intake and the whole-list fallback that may follow it. Movement USDCx and
 * Legacy Spark sUSDC are attempted once: a later caller gets that attempt, and a failed one stays failed.
 */
export function createRunSupplyReader(): CuratedSupplyReader {
  const attempts = new Map<string, { priceUsd: number; read: Promise<OnChainMcapResult | null> }>();
  return async (...args) => {
    const [meta, priceUsd, , signal] = args;
    if (!isReadOncePerRun(meta.id)) return fetchCuratedAggregateOnChainMcap(...args);
    const earlier = attempts.get(meta.id);
    if (earlier) {
      const read = await earlier.read.catch(() => null);
      throwIfAborted(signal);
      return read && revalueSupply(read, earlier.priceUsd, priceUsd);
    }
    const read = fetchCuratedAggregateOnChainMcap(...args);
    attempts.set(meta.id, { priceUsd, read });
    return read;
  };
}

interface FallbackStablecoinMetadata {
  id: string;
  name: string;
  symbol: string;
  geckoId?: string;
  flags: {
    pegCurrency: string;
    backing: string;
  };
}

interface FallbackIntakeInput {
  cgData: CoinGeckoMcapData;
  syncStartSec: number;
  reportProgress?: CronProgressReporter;
  stablecoins?: readonly FallbackStablecoinMetadata[];
}

export function buildInsufficientFallbackResult(assetCount: number): CronResult {
  return {
    metadata: buildSyncMetadata({
      reason: "observed-floor-not-met",
      rowsRead: assetCount,
      rowsWritten: 0,
      rowsDropped: 0,
      sourceCoverage: { defillama: false, coingeckoFallbackAssets: assetCount },
      fallbackMode: "coingecko-supply-fallback",
      validationFailures: 1,
    }, {
      capabilities: {
        stablecoinsCache: false,
        depegPipeline: false,
      },
    }),
  };
}

export function resolveFreshCoinGeckoFallbackEntry(entry: CoinGeckoMcapData[string] | undefined, nowSec: number): { mcap: number; price: number | null; observedAt: number } | null {
  const mcap = toPositiveFiniteNumber(entry?.usd_market_cap);
  const observedAt = toPositiveFiniteNumber(entry?.last_updated_at);
  if (mcap == null || observedAt == null) return null;
  const freshness = validatePricingSourceFreshness({
    source: "coingecko", observedAt, observedAtMode: "upstream", nowSec, requireObservedAt: true,
  });
  if (!freshness.accepted || freshness.observedAt == null) return null;

  return { mcap, price: toPositiveFiniteNumber(entry?.usd), observedAt: freshness.observedAt };
}

export function buildFallbackAssetsFromCoinGecko(
  input: FallbackIntakeInput,
): PeggedAsset[] {
  const stablecoins = input.stablecoins ?? WORKER_ACTIVE_STABLECOINS;
  const assets: PeggedAsset[] = [];

  for (const meta of stablecoins) {
    // Parent-only price quotes, native Hive/pinned-share supply, and issuer-reconciled XAUT supply cannot admit CoinGecko supply.
    if (
      !meta.geckoId
      || NAV_PARENT_ONLY_GECKO_IDS.has(meta.geckoId)
      || meta.id === "hbd-hive"
      || meta.id === "xaut-tether"
      || isPinnedNativeSharesWorkflow(meta)
    ) continue;
    const entry = resolveFreshCoinGeckoFallbackEntry(input.cgData[meta.geckoId], input.syncStartSec);
    if (!entry) continue;

    assets.push(buildSupplementalAsset({
      meta,
      priceResolution: entry.price != null
        ? { price: entry.price, source: "coingecko", observedAt: entry.observedAt, observedAtMode: "upstream" }
        : null,
      priceSource: "coingecko",
      priceConfidence: "single-source",
      priceUpdatedAt: entry.observedAt,
      priceObservedAt: entry.observedAt,
      priceObservedAtMode: "upstream",
      priceSyncedAt: input.syncStartSec,
      nowSec: input.syncStartSec,
      mcap: entry.mcap,
      supplyObservedAt: entry.observedAt,
      supplySource: "coingecko-fallback",
      circulatingNative: null,
      valuationPriceUsd: null,
      valuationObservedAtSec: null,
      circulatingPrevDay: null,
      circulatingPrevWeek: null,
      circulatingPrevMonth: null,
      chainCirculating: {},
      chainLabels: [],
    }));
  }

  return assets;
}

/** Convert only the original cap/quote pair that survived trusted-price prevalidation. */
export function deriveFallbackCapQuantities(
  assets: PeggedAsset[],
  cgData: CoinGeckoMcapData,
  previousTrustedPrices: ReadonlyMap<string, TrustedPriceReference>,
  validationReferences?: PriceValidationReferences,
): void {
  for (const asset of assets) {
    if (asset.supplySource !== "coingecko-fallback" || asset.supplyRestored ||
      asset.priceSource !== "coingecko" || asset.price == null || asset.priceObservedAt !== asset.supplyObservedAt) continue;
    const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
    if (!meta?.geckoId) continue;
    const entry = cgData[meta.geckoId];
    const cap = getCirculatingRawOrNull(asset);
    if (entry?.usd !== asset.price || cap == null) continue;
    Object.assign(asset, getCoinGeckoCapQuantity(meta, entry, cap, asset.supplyObservedAt ?? null,
      validationReferences, previousTrustedPrices.get(asset.id)));
  }
}

export async function runFallbackIntakePhase(
  input: FallbackIntakeInput,
): Promise<{ assets: PeggedAsset[] } | CronResult> {
  await reportStablecoinsStage(input.reportProgress, "fallback-intake", "Building CoinGecko fallback intake");
  const coingeckoAssets = buildFallbackAssetsFromCoinGecko(input);
  // Cheap preflight only. Both paths recheck observed rows after native overlays and holds at publication.
  if (coingeckoAssets.length < MIN_VALID_ASSET_COUNT) {
    logWorkerEventArgs("handler", "error",
      `[sync-stablecoins] CG fallback only got ${coingeckoAssets.length} assets (need ${MIN_VALID_ASSET_COUNT}+), skipping cache write`,
    );
    return buildInsufficientFallbackResult(coingeckoAssets.length);
  }
  // As in primary intake, merge archives before structural admission and chain normalization.
  const { validAssets } = filterStructurallyValidAssets(
    mergeFrozenSnapshots(coingeckoAssets, FROZEN_SNAPSHOTS, input.syncStartSec),
  );
  hydrateGeckoIdAliases(validAssets);
  normalizeChainCirculating(validAssets);
  const assets = validAssets;

  return { assets };
}

/**
 * Overlays fresh curated-aggregate on-chain per-chain circulating supply onto
 * fallback assets whose upstream market row carries no chain breakdown (Sky
 * savings NAV wrappers such as sUSDS/sDAI have a null DefiLlama id, so the
 * CoinGecko intake hardcodes an empty `chainCirculating`). Run this after the
 * previous-cache load. Failed/skipped preferred probes restore eligible native
 * packets or publish unavailable supply while retaining price. Partition-excluded
 * fresh CoinGecko caps and nonpreferred totals remain. Native units use the
 * admitted price, never a par substitute when observed valuation is missing.
 * The probe reads each contract sequentially, so the added calls stay within
 * Cloudflare's 6-connection per-trigger pool.
 */
export async function overlayFallbackCuratedAggregateSupply(
  assets: PeggedAsset[],
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  dwellirNative?: DwellirNativeCapability,
  previousAssetsById?: ReadonlyMap<string, PeggedAsset>,
  previousTrustedPrices?: ReadonlyMap<string, TrustedPriceReference> | null,
  validationReferences?: PriceValidationReferences,
  readCuratedSupply: CuratedSupplyReader = fetchCuratedAggregateOnChainMcap,
): Promise<void> {
  for (const asset of assets) {
    throwIfAborted(signal);
    if (isKinesisWrapperSupplyId(asset.id) && !isKinesisWrapperSupplyCutoverActive(asset.id, Math.floor(Date.now() / 1000))) continue;
    const meta = WORKER_ACTIVE_META_BY_ID.get(String(asset.id));
    if (!meta) continue;
    if (isPinnedNativeSharesWorkflow(meta) || valuesSupplyAtContractRate(meta.id)) {
      // Pinned-native-shares workflows never inherit a CoinGecko outage cap; restore an eligible native packet or withhold.
      // Solayer sUSD and Lorenzo sUSD1+ neither: their stock is worth a contract value, which this lane does not read.
      Object.assign(asset, restorePreferredNativeSupply(asset, previousAssetsById?.get(meta.id), Math.floor(Date.now() / 1000)));
      continue;
    }
    if (!prefersOnChainSupplyMcap(meta) && !selectCuratedAggregateOnchainSupplyProbeContracts(meta)) continue;
    if (isOnchainSupplyPartitionExcluded(meta.id) && asset.supplySource === "coingecko-fallback"
      && getCirculatingRawOrNull(asset) !== null) continue;

    const priceUsd = toPositiveFiniteNumber(asset.price);
    let onChainMcap: OnChainMcapResult | null = null;
    if (priceUsd != null && previousTrustedPrices !== null &&
        admitsSupplementalValuation(meta, asset, validationReferences, previousTrustedPrices?.get(meta.id))) {
      onChainMcap = await readCuratedSupply(meta, priceUsd, chainRpcs, signal, dwellirNative);
      // A preferred single-register asset has no curated roster but still owns
      // a readable native stock; withholding it would publish unavailable
      // supply the one deployment can prove. `fetchOnChainMcap` refuses every
      // multi-contract footprint, so no ambiguous perimeter is summed here.
      if (!onChainMcap && meta.id !== MOVEMENT_USDCX_ID && prefersOnChainSupplyMcap(meta) && !getOnchainSupplyHoldReason(meta.id)) {
        onChainMcap = await fetchOnChainMcap(meta, priceUsd, chainRpcs, signal, dwellirNative);
      }
    }
    if (!onChainMcap?.chainCirculating) {
      if (prefersOnChainSupplyMcap(meta) && !getOnchainSupplyHoldReason(meta.id)) {
        Object.assign(asset, restorePreferredNativeSupply(asset, previousAssetsById?.get(meta.id), Math.floor(Date.now() / 1000)));
      }
      continue;
    }

    const pegKey = pegTypeKey(meta);
    asset.circulating = { [pegKey]: onChainMcap.mcap };
    asset.supplySource = onChainMcap.supplySource;
    asset.supplyObservedAt = onChainMcap.observedAt ?? null;
    if (onChainMcap.observedAtKind) asset.supplyObservedAtKind = onChainMcap.observedAtKind;
    else delete asset.supplyObservedAtKind;
    delete asset.circulatingNative;
    delete asset.valuationPriceUsd;
    delete asset.valuationObservedAtSec;
    delete asset.supplyChangeBaselines;
    const nativeSupply = onChainMcap.nativeSupply;
    const valuationPrice = onChainMcap.valuationPriceUsd ?? priceUsd;
    const quoteClock = asset.priceObservedAt;
    if (nativeSupply != null && Number.isFinite(nativeSupply) && nativeSupply >= 0 && valuationPrice != null &&
      quoteClock != null && Number.isSafeInteger(quoteClock) && quoteClock > 0 && asset.priceObservedAtMode === "upstream" &&
      Math.abs(nativeSupply * valuationPrice - onChainMcap.mcap) <= 1e-12 * Math.max(onChainMcap.mcap, 1)) {
      asset.circulatingNative = nativeSupply;
      asset.valuationPriceUsd = valuationPrice;
      asset.valuationObservedAtSec = quoteClock;
    }
    asset.chainCirculating = toPublicChainCirculating(onChainMcap.chainCirculating);
    asset.chains = Object.keys(onChainMcap.chainCirculating);
    if (meta.id === SFRAX_STOCK_PERIMETER.assetId) {
      asset.supplyPerimeter = onChainMcap.supplyPerimeter;
    }
    if (prefersOnChainSupplyMcap(meta) || onChainMcap.nativeChainPartition) {
      asset.circulatingPrevDay = null;
      asset.circulatingPrevWeek = null;
      asset.circulatingPrevMonth = null;
      delete asset.supplyUnavailableReason;
      delete asset.supplyRestored;
      delete asset.supplyRestoreMode;
      delete asset.supplyGapFill;
      delete asset.supplyChainGuard;
    }
    delete asset.chainPartition;
    if (onChainMcap.nativeChainPartition) asset.nativeChainPartition = onChainMcap.nativeChainPartition;
    else delete asset.nativeChainPartition;
  }
}
