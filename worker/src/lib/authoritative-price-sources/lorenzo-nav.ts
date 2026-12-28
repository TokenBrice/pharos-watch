import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import type { PeggedAsset } from "../pegged-asset";
import { CIRCUIT_SOURCE } from "../constants";
import {
  buildCachedRateLiveOverride,
  buildParentDerivedLiveOverride,
  CACHED_VAULT_RATE_SOURCE,
  decimalFromRaw,
  fetchBoundedVaultQuote,
  PROTOCOL_REDEEM_SOURCE,
  resolveTrustedOverrideParent,
  resolveVaultAssetsPerShareWithCache,
  VALIDATED_LIVE_PRICE_NO_QUOTE,
  type LivePriceContext,
  type LivePriceFetchResult,
  type PriceSourceProvider,
} from "./helpers";

export const SUSD1PLUS_LORENZO_ID = "susd1plus-lorenzo";
const USD1_WORLD_LIBERTY_FINANCIAL_ID = "usd1-world-liberty-financial";

/** Coins published only at the issuer's contract NAV. A market quote for one is comparison data, never its price. */
export function isContractNavOnlyPrice(stablecoinId: string): boolean {
  return stablecoinId === SUSD1PLUS_LORENZO_ID;
}

/** True only when every named contributor is the live or cached-rate contract NAV route. */
export function isContractNavSource(source: string | null | undefined): boolean {
  const parts = splitCompositePriceSource(source ?? "");
  return parts.length > 0 && parts.every((part) => part === PROTOCOL_REDEEM_SOURCE || part === CACHED_VAULT_RATE_SOURCE);
}

/**
 * Lorenzo's sUSD1+ vault is not ERC-4626: `getCurrentUnitNav()` takes no argument and returns the
 * USD1 value of one share over `Precision()` (1e18). DEC-20261228-22.
 *
 * Reviewed 2026-12-28 at BSC block 142040156 (0x499b7361b774d3d8c27fd21f974a0f550b997789e34c566f4d0ff42e6fa3eeaf):
 * 1035593290000000000, `underlying()` is BSC USD1. Only Lorenzo's manager contract can post this NAV,
 * and the last posting was period 105 on 2026-11-06T01:34:10Z (block 131921548). The getter carries no
 * clock, so `priceObservedAt` dates the USD1 quote and the coin's notice discloses the age of the NAV.
 */
const VAULT = {
  id: SUSD1PLUS_LORENZO_ID,
  chain: "bsc",
  target: "0x4f2760b32720f013e900dc92f65480137391199b",
} as const;
const GET_CURRENT_UNIT_NAV_SELECTOR = "0x4924afaf"; // getCurrentUnitNav()
const UNIT_NAV_DECIMALS = 18;

export const lorenzoUnitNavProvider: PriceSourceProvider = {
  source: PROTOCOL_REDEEM_SOURCE,
  liveCircuitSource: CIRCUIT_SOURCE.PROTOCOL_REDEEM,
  livePriority: 1,
  supportsCachedVaultRate: true,
  liveParentByAssetId: { [SUSD1PLUS_LORENZO_ID]: USD1_WORLD_LIBERTY_FINANCIAL_ID },
  matches(stablecoinId: string): boolean {
    return stablecoinId === SUSD1PLUS_LORENZO_ID;
  },
  async fetchLivePrice(
    asset: PeggedAsset,
    context: LivePriceContext,
    signal?: AbortSignal,
  ): Promise<LivePriceFetchResult> {
    const parent = resolveTrustedOverrideParent(
      context,
      USD1_WORLD_LIBERTY_FINANCIAL_ID,
      () =>
        `[authoritative-price-sources] ${asset.id}: skipped getCurrentUnitNav because parent ${USD1_WORLD_LIBERTY_FINANCIAL_ID} provenance is not trusted`,
    );
    if (!parent) return null;

    // The cached rate serves only an unpriced coin. A market quote is withheld later, so it must not block the rescue.
    const incumbent = isContractNavSource(asset.priceSource) ? asset : { ...asset, price: null };
    const resolved = await resolveVaultAssetsPerShareWithCache(incumbent, context, () =>
      fetchBoundedVaultQuote(
        VAULT,
        GET_CURRENT_UNIT_NAV_SELECTOR,
        "getCurrentUnitNav",
        "latest",
        (raw) => decimalFromRaw(raw, UNIT_NAV_DECIMALS),
        signal,
        { throwOnNullQuote: true, chainRpcs: context.chainRpcs },
      ),
    );
    if (!resolved) return context.vaultRateLiveRejected ? VALIDATED_LIVE_PRICE_NO_QUOTE : null;

    return resolved.cachedObservedAt == null
      ? buildParentDerivedLiveOverride(parent, resolved.rate)
      : buildCachedRateLiveOverride(parent, resolved.rate, resolved.cachedObservedAt);
  },
};
