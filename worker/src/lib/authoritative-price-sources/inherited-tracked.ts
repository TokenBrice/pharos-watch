import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";
import { fetchMarketBackfillPriceSeries } from "../historical-market-prices";
import { validateCompositePricingSourceFreshness } from "../pricing-source-freshness";
import { hasPublishableCurrentPrice } from "../price-publication-state";
import type { PeggedAsset } from "../../cron/sync-stablecoins/enrich-prices-shared";
import {
  buildParentDerivedLiveOverride,
  PROTOCOL_REDEEM_SOURCE,
  resolveTrustedOverrideParent,
  USDC_CIRCLE_ID,
  type CurrentPriceOverride,
  type HistoricalPriceContext,
  type HistoricalPricePoint,
  type LivePriceContext,
  type PriceSourceProvider,
} from "./helpers";
import { protocolParProvider } from "./protocol-par";

const USDAI_USD_AI_ID = "usdai-usd-ai";
const PYUSD_PAYPAL_ID = "pyusd-paypal";
const M_M0_ID = "m-m0";
const USDK_KAST_ID = "usdk-kast";
const XO_EXODUS_ID = "xo-exodus";
const USDNR_NERONA_ID = "usdnr-nerona";
const USDN_NOBLE_ID = "usdn-noble";
const WM_M0_ID = "wm-m0";
const WEUSD_PICWE_ID = "weusd-picwe";

interface InheritedTrackedPriceConfig {
  parentId: string;
  multiplier?: number;
  allowFreshNonReplaySafeParent?: boolean;
  allowFreshReplaySafeSingleSourceParent?: boolean;
  requireReportedSingleSourceConfidence?: boolean;
  marketPriceWins?: boolean;
  /**
   * With `marketPriceWins`, the own market quote suppresses inheritance only
   * while it is not fallback confidence and its original observation age is at
   * most this many seconds. Without it, the incumbent's own source budget
   * decides (e.g. 7 days for `coingecko-low-volume`).
   */
  marketPriceWinsMaxAgeSec?: number;
}

const INHERITED_TRACKED_PRICE_CONFIGS = {
  [USDAI_USD_AI_ID]: { parentId: PYUSD_PAYPAL_ID },
  // Reviewed issuer conversion references, not unconditional market-price pegs.
  "oned-gennius": { parentId: USDC_CIRCLE_ID, marketPriceWins: true },
  "pyusdx-moonpay": { parentId: PYUSD_PAYPAL_ID, marketPriceWins: true },
  "iusd-initia": { parentId: USDC_CIRCLE_ID },
  "usdcx-movement": { parentId: USDC_CIRCLE_ID },
  // wM (`wm-m0`) is a pure 1:1 wrapper of M (`m-m0`). Inherit M's quote only
  // while M carries a trusted, fresh, replay-safe observation per
  // `resolveTrustedInheritedParent`, while preserving any fresh non-fallback
  // own wM market within the primary peg budget so a stale 7-day-budget
  // `coingecko-low-volume` quote cannot block a fresh M parent.
  [WM_M0_ID]: {
    parentId: M_M0_ID,
    allowFreshReplaySafeSingleSourceParent: true,
    requireReportedSingleSourceConfidence: true,
    marketPriceWins: true,
    marketPriceWinsMaxAgeSec: DEPEG_PRIMARY_PRICE_MAX_AGE_SEC,
  },
  // USDK and USDN also carry a reviewed M0 redemption par in `protocol-par.ts`.
  // The tracked M parent quote wins while it is trusted; par only fills the gap
  // that an unusable M quote would otherwise leave as missing.
  [USDK_KAST_ID]: {
    parentId: M_M0_ID,
    allowFreshNonReplaySafeParent: true,
    allowFreshReplaySafeSingleSourceParent: true,
  },
  [XO_EXODUS_ID]: {
    parentId: M_M0_ID,
    allowFreshNonReplaySafeParent: true,
    allowFreshReplaySafeSingleSourceParent: true,
  },
  [USDN_NOBLE_ID]: {
    parentId: M_M0_ID,
    allowFreshReplaySafeSingleSourceParent: true,
  },
  [USDNR_NERONA_ID]: {
    parentId: M_M0_ID,
    allowFreshReplaySafeSingleSourceParent: true,
  },
  // WEUSD's 0.99 redemption floor is only a missing-price fallback. A usable
  // secondary-market quote must remain visible so depeg detection sees discounts.
  [WEUSD_PICWE_ID]: {
    parentId: USDC_CIRCLE_ID,
    multiplier: 0.99,
    marketPriceWins: true,
  },
} as const satisfies Record<string, InheritedTrackedPriceConfig>;

function getInheritedTrackedPriceConfig(stablecoinId: string): InheritedTrackedPriceConfig | null {
  return INHERITED_TRACKED_PRICE_CONFIGS[
    stablecoinId as keyof typeof INHERITED_TRACKED_PRICE_CONFIGS
  ] ?? null;
}

/** Child -> tracked parent row the live route reads, declared for the scheduler. */
const INHERITED_TRACKED_PARENT_BY_ID: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(INHERITED_TRACKED_PRICE_CONFIGS).map(([stablecoinId, config]) => [stablecoinId, config.parentId]),
);

/**
 * A market price only wins over the redemption fallback while it is a current,
 * registry-admitted market observation. Restored or carry-forward rows keep
 * their original observation time (only `priceSyncedAt` moves), so provenance
 * age — never the sync stamp — decides whether the incumbent is usable, and
 * protocol/cached provenance is not a market quote at any age.
 */
function hasCurrentMarketPriceWin(
  asset: PeggedAsset,
  nowSec: number,
  maxAgeSec?: number,
): boolean {
  if (!hasPublishableCurrentPrice(asset)) return false;
  const source = asset.priceSource;
  if (!source) return false;
  for (const part of splitCompositePriceSource(source)) {
    const entry = getPricingSourceRegistryEntry(part);
    if (!entry || entry.isRetired || entry.isProtocolOverride || entry.trustTier === "cached_replay") {
      return false;
    }
  }
  const observedAt = asset.priceObservedAt ?? asset.priceUpdatedAt ?? null;
  if (observedAt == null) return false;
  if (
    maxAgeSec !== undefined
    && (asset.priceConfidence === "fallback" || nowSec - observedAt > maxAgeSec)
  ) {
    return false;
  }
  return validateCompositePricingSourceFreshness({
    source,
    observedAt,
    nowSec,
    requireObservedAt: true,
  }).accepted;
}

async function replayInheritedTrackedPriceSeries(
  config: InheritedTrackedPriceConfig,
  context: HistoricalPriceContext,
): Promise<HistoricalPricePoint[] | null> {
  const parentMeta = WORKER_TRACKED_META_BY_ID.get(config.parentId);
  if (!parentMeta?.geckoId) return null;

  const series = await fetchMarketBackfillPriceSeries(parentMeta, parentMeta.geckoId, {
    granularity: "hourly",
    coingeckoApiKey: context.coingeckoApiKey ?? null,
  });
  if (!series.prices) return null;

  const multiplier = config.multiplier ?? 1;
  return multiplier === 1
    ? series.prices
    : series.prices.map((point) => ({ ...point, price: point.price * multiplier }));
}

export const inheritedTrackedPriceProvider: PriceSourceProvider = {
  source: PROTOCOL_REDEEM_SOURCE,
  livePriority: 0,
  supportsLocalRepair: true,
  liveParentByAssetId: INHERITED_TRACKED_PARENT_BY_ID,
  matches(stablecoinId: string): boolean {
    return getInheritedTrackedPriceConfig(stablecoinId) != null;
  },
  async fetchLivePrice(
    asset: PeggedAsset,
    context: LivePriceContext,
  ): Promise<CurrentPriceOverride | null> {
    const config = getInheritedTrackedPriceConfig(asset.id);
    if (!config) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (config.marketPriceWins && hasCurrentMarketPriceWin(asset, nowSec, config.marketPriceWinsMaxAgeSec)) return null;

    const parent = resolveTrustedOverrideParent(
      context,
      config.parentId,
      () =>
        `[authoritative-price-sources] ${asset.id}: skipped inherited ${config.parentId} price because parent provenance is not trusted`,
      {
        allowFreshNonReplaySafeParent: config.allowFreshNonReplaySafeParent,
        allowFreshReplaySafeSingleSourceParent: config.allowFreshReplaySafeSingleSourceParent,
        requireReportedSingleSourceConfidence: config.requireReportedSingleSourceConfidence,
      },
    );
    if (!parent) {
      // A child with a reviewed 1:1 issuer redemption route still has an honest
      // value when its tracked parent has no trusted quote: publish that par as
      // a nominal reference (protocol-par.ts), never as the parent's observation.
      const par = await protocolParProvider.fetchLivePrice?.(asset, context);
      return par && !("kind" in par) ? par : null;
    }

    return buildParentDerivedLiveOverride(parent, config.multiplier ?? 1);
  },
  matchesHistoricalPrices(stablecoinId: string): boolean {
    return !getInheritedTrackedPriceConfig(stablecoinId)?.marketPriceWins;
  },
  async fetchHistoricalPrices(
    meta: WorkerStablecoinMetaView,
    context: HistoricalPriceContext,
  ): Promise<HistoricalPricePoint[] | null> {
    const config = getInheritedTrackedPriceConfig(meta.id);
    if (!config) return null;

    return replayInheritedTrackedPriceSeries(config, context);
  },
};
