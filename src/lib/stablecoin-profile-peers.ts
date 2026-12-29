import { TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";

/** How many active same-parent variants the static "Variant relationship" block shows. */
const VARIANT_SIBLING_DISPLAY_LIMIT = 4;

const TRACKED_BY_SYMBOL: ReadonlyMap<string, readonly StablecoinMeta[]> = (() => {
  const groups = new Map<string, StablecoinMeta[]>();
  for (const coin of TRACKED_STABLECOINS) {
    const key = coin.symbol.trim().toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), coin]);
  }
  return groups;
})();

/** The siblings the static profile's "Variant relationship" block links to. */
export function getDisplayedVariantSiblings(coin: StablecoinMeta): StablecoinMeta[] {
  if (!coin.variantOf) return [];
  return TRACKED_STABLECOINS.filter(
    (candidate) =>
      candidate.variantOf === coin.variantOf &&
      candidate.id !== coin.id &&
      isActiveStablecoinMeta(candidate),
  ).slice(0, VARIANT_SIBLING_DISPLAY_LIMIT);
}

/**
 * Other tracked records sharing this coin's ticker (case-insensitive), minus
 * parent, child and sibling variants the profile already links as variants.
 */
export function getSameTickerStablecoins(coin: StablecoinMeta): StablecoinMeta[] {
  const group = TRACKED_BY_SYMBOL.get(coin.symbol.trim().toLowerCase()) ?? [];
  if (group.length < 2) return [];
  const siblingIds = new Set(getDisplayedVariantSiblings(coin).map((sibling) => sibling.id));
  return group.filter(
    (other) =>
      other.id !== coin.id &&
      other.id !== coin.variantOf &&
      other.variantOf !== coin.id &&
      !siblingIds.has(other.id) &&
      !getDisplayedVariantSiblings(other).some((sibling) => sibling.id === coin.id),
  );
}
