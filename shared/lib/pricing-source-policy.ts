import type { PriceObservedAtMode } from "../types/price";
import type { PricingSourceTrustTier } from "./pricing-source-registry-types";
import { getPricingSourceRegistryEntry } from "./pricing-source-registry";
import { normalizePricingSourceKeys } from "./pricing-sources";

export const FIXED_PEG_SEVERE_DOWNSIDE_RATIO = 0.5;

/** Fixed-peg deviation ceiling (bps) for uncorroborated `fallback_search` quotes. */
export const WEAK_FALLBACK_FIXED_PEG_DEPEG_BPS = 500;

/**
 * Maximum inter-family spread (bps) for publishing a `low`-confidence display price
 * via open confirmed depeg continuity across at least two independent source families.
 */
export const OPEN_DEPEG_CONTINUITY_MAX_SPREAD_BPS = 500;

/**
 * Minimum CoinGecko 24h USD trading volume below which a quote diverging
 * materially from its fixed peg/FX reference is quarantined as a junk print.
 */
export const COINGECKO_MICRO_VOLUME_MIN_USD = 1_000;

/**
 * Maximum allowed deviation (in basis points) from a fixed peg/FX reference
 * for a CoinGecko quote whose observed 24h USD volume is below
 * `COINGECKO_MICRO_VOLUME_MIN_USD`.
 */
export const COINGECKO_MICRO_VOLUME_OUTLIER_MAX_DEVIATION_BPS = 500;

export const COINGECKO_MICRO_VOLUME_OUTLIER_REASON = "coingecko_micro_volume_outlier";
export const HIVE_MARKET_DIVERGENCE_VETO_REASON = "hive_market_divergence_veto";

/**
 * Maximum relative bid/ask spread (basis points of the midpoint) for a CEX
 * two-sided book to contribute a quote. A wider book is not a price, and its
 * last trade is no better evidence.
 */
export const CEX_MAX_BID_ASK_SPREAD_BPS = 100;

/**
 * Maximum forward clock skew (seconds) tolerated on direct CEX upstream quote
 * timestamps. Tolerates normal NTP and Cloudflare Workers coarsened `Date.now()`
 * boundary offsets without admitting genuinely future clocks.
 */
export const CEX_UPSTREAM_MAX_FUTURE_SKEW_SEC = 5;

/**
 * Whether provenance permits treating a price as observed. Callers still validate
 * the value and freshness; absent legacy modes retain their existing semantics.
 */
export function isObservedPrice(asset: {
  priceSource?: string | null;
  priceObservedAtMode?: string | null;
}): boolean {
  const mode = asset.priceObservedAtMode;
  if (mode != null && mode !== "upstream" && mode !== "local_fetch" && mode !== "unknown") return false;
  // Any nominal-reference component (e.g. `protocol-par`) disqualifies the whole composite.
  return !normalizePricingSourceKeys(asset.priceSource).some(
    (part) => getPricingSourceRegistryEntry(part)?.trustTier === "nominal_reference",
  );
}

/**
 * Whether an admitted quote is a DefiLlama feed's exact-reference default with
 * no corroborating source family. DefiLlama list/contract feeds publish a flat
 * reference value for assets they cannot otherwise price; that value is a list
 * default, not an observed market observation, unless another independent
 * source family agrees.
 */
export function isUncorroboratedDefiLlamaReferenceQuote(input: {
  price: number;
  referencePrice: number | null | undefined;
  sources: readonly (string | null | undefined)[] | string | null | undefined;
}): boolean {
  const referencePrice = input.referencePrice;
  if (
    referencePrice == null ||
    !Number.isFinite(referencePrice) ||
    referencePrice <= 0 ||
    !Number.isFinite(input.price) ||
    input.price !== referencePrice
  ) {
    return false;
  }

  return isDefiLlamaFamilyListOnlyQuote(input.sources);
}

/**
 * Distinct list assets that may legitimately share one verbatim price: wrapped
 * and derivative variants (for example the four USDC wrappers observed at
 * 0.999520515794015 on 2026-10-30). A value shared by more assets is the
 * response-level fill DefiLlama uses for assets it cannot price.
 */
const DEFILLAMA_LIST_FILL_DEFAULT_MIN_ASSET_COUNT = 5;

/** The per-response fill-default status of one DefiLlama list row's price. */
export interface DefiLlamaListFillDefaultQuote {
  value: number;
  /** The list row's own `priceSource` attribution; it is not independent corroboration. */
  upstreamSource: string | null;
}

/**
 * Prices a DefiLlama list response repeats verbatim across at least
 * `DEFILLAMA_LIST_FILL_DEFAULT_MIN_ASSET_COUNT` distinct assets. Counting is per
 * response, never a hardcoded constant, so a changed fill value is detected the
 * same way.
 */
export function detectDefiLlamaListFillDefaultPrices(
  rows: Iterable<{ id?: unknown; price?: unknown }>,
): Set<number> {
  const assetsByPrice = new Map<number, Set<string>>();
  let anonymousRows = 0;
  for (const row of rows) {
    const price = row.price;
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) continue;
    const rawId = row.id;
    const assetKey =
      typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId))
        ? String(rawId)
        : `#anonymous-${anonymousRows++}`;
    const assetKeys = assetsByPrice.get(price) ?? new Set<string>();
    assetKeys.add(assetKey);
    assetsByPrice.set(price, assetKeys);
  }

  const fillDefaultPrices = new Set<number>();
  for (const [price, assetKeys] of assetsByPrice) {
    if (assetKeys.size >= DEFILLAMA_LIST_FILL_DEFAULT_MIN_ASSET_COUNT) fillDefaultPrices.add(price);
  }
  return fillDefaultPrices;
}

/**
 * Whether an admitted quote is this response's fill default with no
 * corroborating source family. The list row's own attribution label names the
 * read that produced the fill, so it cannot corroborate itself.
 */
export function isUncorroboratedDefiLlamaListFillQuote(input: {
  price: number;
  fillDefault: DefiLlamaListFillDefaultQuote | null | undefined;
  sources: readonly (string | null | undefined)[] | string | null | undefined;
}): boolean {
  const fillDefault = input.fillDefault;
  if (
    fillDefault == null ||
    !Number.isFinite(fillDefault.value) ||
    fillDefault.value <= 0 ||
    !Number.isFinite(input.price) ||
    input.price !== fillDefault.value
  ) {
    return false;
  }

  const parts = normalizePricingSourceKeys(input.sources);
  if (parts.length === 0) return false;

  const upstreamParts = new Set(normalizePricingSourceKeys(fillDefault.upstreamSource));
  for (const part of parts) {
    if (!isDefiLlamaFamilyListSourcePart(part) && !upstreamParts.has(part)) return false;
  }
  return true;
}

/**
 * Minimum number of unrelated assets sharing one verbatim DefiLlama contract
 * price before the quote is treated as a provider placeholder/redirect.
 * Unlike the stablecoins list (where wrapped variants are counted without
 * explicit lineage), contract detection collapses same-asset, same-token,
 * and variant/wrapper lineage into one related group first.
 */
const DEFILLAMA_CONTRACT_FILL_DEFAULT_MIN_UNRELATED_ASSET_COUNT = 2;

export interface DefiLlamaContractQuoteRow {
  id?: unknown;
  price?: unknown;
  /** Canonical lineage/wrapper group ID (e.g. transitive variantOf / vault parent root). */
  lineageGroup?: string | null;
  /** Normalized underlying token identity (e.g. `chain:address` coin ID). */
  tokenKey?: string | null;
}

export interface DefiLlamaContractFillDefaultQuote {
  value: number;
}

function countUnrelatedContractQuoteGroups(rows: readonly (readonly string[])[]): number {
  if (rows.length <= 1) return rows.length;
  const parent = rows.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    let cursor = index;
    while (parent[cursor] !== root) {
      const next = parent[cursor];
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  const ownerByTag = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 1) {
    for (const tag of rows[index]) {
      const existing = ownerByTag.get(tag);
      if (existing === undefined) {
        ownerByTag.set(tag, index);
      } else {
        const leftRoot = find(existing);
        const rightRoot = find(index);
        if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
      }
    }
  }
  const roots = new Set<number>();
  for (let index = 0; index < rows.length; index += 1) roots.add(find(index));
  return roots.size;
}

/**
 * Prices `coins.llama.fi` repeats verbatim across at least
 * `DEFILLAMA_CONTRACT_FILL_DEFAULT_MIN_UNRELATED_ASSET_COUNT` unrelated asset
 * groups. Rows sharing an asset ID, variant/wrapper lineage group, or
 * underlying token key collapse into one related group.
 */
export function detectDefiLlamaContractFillDefaultPrices(
  rows: Iterable<DefiLlamaContractQuoteRow>,
): Set<number> {
  const groupsByPrice = new Map<number, string[][]>();
  let anonymousRows = 0;
  for (const row of rows) {
    const price = row.price;
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) continue;
    const rawId = row.id;
    const assetKey =
      typeof rawId === "string" && rawId.trim().length > 0
        ? rawId.trim()
        : typeof rawId === "number" && Number.isFinite(rawId)
          ? String(rawId)
          : `#anonymous-${anonymousRows++}`;
    const tags = [`entity:${assetKey}`];
    const lineage = typeof row.lineageGroup === "string" ? row.lineageGroup.trim() : "";
    if (lineage.length > 0 && lineage !== assetKey) {
      tags.push(`entity:${lineage}`);
    }
    const tokenKey = typeof row.tokenKey === "string" ? row.tokenKey.trim() : "";
    if (tokenKey.length > 0) {
      tags.push(`token:${tokenKey}`);
    }
    const bucket = groupsByPrice.get(price) ?? [];
    bucket.push(tags);
    groupsByPrice.set(price, bucket);
  }

  const fillDefaultPrices = new Set<number>();
  for (const [price, priceRows] of groupsByPrice) {
    if (
      countUnrelatedContractQuoteGroups(priceRows) >=
      DEFILLAMA_CONTRACT_FILL_DEFAULT_MIN_UNRELATED_ASSET_COUNT
    ) {
      fillDefaultPrices.add(price);
    }
  }
  return fillDefaultPrices;
}

/**
 * Whether an admitted quote is a repeated DefiLlama contract placeholder with
 * no corroborating independent non-DefiLlama source family.
 */
export function isUncorroboratedDefiLlamaContractFillQuote(input: {
  price: number;
  fillDefault: DefiLlamaContractFillDefaultQuote | null | undefined;
  sources: readonly (string | null | undefined)[] | string | null | undefined;
}): boolean {
  const fillDefault = input.fillDefault;
  if (
    fillDefault == null ||
    !Number.isFinite(fillDefault.value) ||
    fillDefault.value <= 0 ||
    !Number.isFinite(input.price) ||
    input.price !== fillDefault.value
  ) {
    return false;
  }

  return isDefiLlamaFamilyListOnlyQuote(input.sources);
}

function isDefiLlamaFamilyListSourcePart(source: string): boolean {
  const entry = getPricingSourceRegistryEntry(source);
  return entry?.isListAggregator === true && entry.depegSourceFamily === "defillama";
}

/** All cited parts are DefiLlama-family list aggregators. */
function isDefiLlamaFamilyListOnlyQuote(
  sources: readonly (string | null | undefined)[] | string | null | undefined,
): boolean {
  const parts = normalizePricingSourceKeys(sources);
  if (parts.length === 0) return false;

  const families = new Set<string>();
  for (const part of parts) {
    const entry = getPricingSourceRegistryEntry(part);
    if (!entry || !entry.isListAggregator) return false;
    families.add(entry.depegSourceFamily);
  }
  return families.size === 1 && families.has("defillama");
}

/**
 * Whether every part of `sources` is a CoinGecko list-aggregator feed
 * (`coingecko`, `coingecko-low-volume`, `coingecko-mirror`), excluding the
 * native Hive cross-rate (`hive-native-cg`, which is not a list aggregator).
 */
export function isCoingeckoAggregatorSource(
  sources: readonly (string | null | undefined)[] | string | null | undefined,
): boolean {
  const parts = normalizePricingSourceKeys(sources);
  if (parts.length === 0) return false;
  return parts.every((part) => {
    const entry = getPricingSourceRegistryEntry(part);
    return entry?.depegSourceFamily === "coingecko" && entry.isListAggregator === true;
  });
}

/**
 * Single owner of the hard-tier membership question. Callers must not
 * re-enumerate the hard trust tiers; a future tier addition is decided here.
 */
export function isHardPricingTrustTier(tier: PricingSourceTrustTier | null | undefined): boolean {
  return tier === "hard_market" || tier === "hard_oracle" || tier === "hard_protocol";
}

export function isPoolChallengeEligibleConsensus(sources: string[]): boolean {
  const sourceParts = normalizePricingSourceKeys(sources);
  return (
    sourceParts.length > 0 &&
    sourceParts.every((source) => {
      const entry = getPricingSourceRegistryEntry(source);
      return entry != null && !entry.isPoolChallengeExempt;
    })
  );
}

/**
 * Whether a two-source agreeing set is entirely list-style aggregators. Such a
 * pair is not independent corroboration and is published as `single-source`,
 * so callers deciding whether fresh legs agree must apply the same rule.
 */
export function isListAggregatorOnlyPair(sources: readonly string[]): boolean {
  const sourceParts = normalizePricingSourceKeys(sources);
  return (
    sourceParts.length === 2 &&
    sourceParts.every((source) => getPricingSourceRegistryEntry(source)?.isListAggregator === true)
  );
}

export function isReplaySafePriceSource(source: string | null | undefined): boolean {
  if (!source) return false;
  const sourceParts = normalizePricingSourceKeys(source);
  return (
    sourceParts.length > 0 && sourceParts.every((part) => getPricingSourceRegistryEntry(part)?.isReplaySafe ?? false)
  );
}

/**
 * Returns the per-source max trusted age (seconds), or the composite cap when the source has no per-source window.
 *
 * Trust monotonicity: the window is computed over the composite's replay-safe
 * core. An agreeing non-replay-safe corroborator (e.g. an exact-address
 * augmentation lane joining a consensus label) must not zero the window the
 * core earns on its own. Unknown source keys and cached-replay lineage remain
 * hard failures — a mislabeled or cache-of-cache row never replays.
 */
export function getPriceCacheMaxAgeSec(source: string | null | undefined, compositeCapSec: number): number {
  if (!source) return compositeCapSec;
  let maxAgeSec = compositeCapSec;
  let replaySafeParts = 0;
  for (const part of normalizePricingSourceKeys(source)) {
    const entry = getPricingSourceRegistryEntry(part);
    if (!entry || entry.trustTier === "cached_replay") {
      return 0;
    }
    if (!entry.isReplaySafe) continue;
    replaySafeParts += 1;
    const sourceWindow = entry.maxTrustedAgeSec;
    if (typeof sourceWindow === "number" && Number.isFinite(sourceWindow) && sourceWindow > 0) {
      maxAgeSec = Math.min(maxAgeSec, sourceWindow);
    }
  }
  return replaySafeParts > 0 ? maxAgeSec : 0;
}

export function hasDepegAuthoritativeSource(sources: string[] | null | undefined): boolean {
  if (!sources || sources.length === 0) return false;
  return normalizePricingSourceKeys(sources).some(
    (source) => getPricingSourceRegistryEntry(source)?.canBeDepegAuthoritative ?? false,
  );
}

export function countDepegAuthoritativeSources(sources: string[] | null | undefined): number {
  if (!sources || sources.length === 0) return 0;
  return [...new Set(normalizePricingSourceKeys(sources))].filter(
    (source) => getPricingSourceRegistryEntry(source)?.canBeDepegAuthoritative ?? false,
  ).length;
}

export function hasUpstreamCapableDepegAuthoritativeSource(sources: string[] | null | undefined): boolean {
  if (!sources || sources.length === 0) return false;
  return normalizePricingSourceKeys(sources).some((source) => {
    const entry = getPricingSourceRegistryEntry(source);
    return !!entry?.canBeDepegAuthoritative && !!entry.supportsUpstreamObservedAt;
  });
}

export function isSingleSourceDepegAuthoritative(
  source: string | null | undefined,
  observedAtMode: PriceObservedAtMode | null | undefined,
): boolean {
  if (!source) return false;
  const sourceParts = normalizePricingSourceKeys(source);
  if (sourceParts.length !== 1) return false;
  const entry = getPricingSourceRegistryEntry(sourceParts[0]);
  if (!entry?.canSingleSourceDepegAuthoritative) {
    return false;
  }

  if (observedAtMode === "upstream") {
    return true;
  }

  if (observedAtMode == null && entry.supportsUpstreamObservedAt) {
    return true;
  }

  return false;
}

/**
 * Safety Score peg observation freshness budget (v10.60).
 * Issuer NAV oracles (`chainlink-nav`, `superstate-liquidity`, `jpmorgan-nav`)
 * publish on a daily/business-day cadence, so a peg observation backed by one
 * — alone or in consensus with legs whose own registry budgets stay within
 * `defaultMaxAgeSec` — uses the NAV oracle's registry `maxTrustedAgeSec` (R5).
 * Unregistered, fallback, or slow-aggregator composites stay at `defaultMaxAgeSec`.
 */
export function resolveIssuerNavPegMaxAgeSec(
  source: string | null | undefined,
  defaultMaxAgeSec: number | null,
): number | null {
  if (!source || defaultMaxAgeSec == null || !Number.isFinite(defaultMaxAgeSec) || defaultMaxAgeSec <= 0) {
    return defaultMaxAgeSec;
  }
  const parts = normalizePricingSourceKeys(source);
  if (parts.length === 0) return defaultMaxAgeSec;
  let navBudgetSec = Number.POSITIVE_INFINITY;
  let hasNavOracle = false;
  for (const part of parts) {
    const entry = getPricingSourceRegistryEntry(part);
    if (!entry) return defaultMaxAgeSec;
    const maxAge = entry.maxTrustedAgeSec;
    if (typeof maxAge !== "number" || !Number.isFinite(maxAge) || maxAge <= 0) return defaultMaxAgeSec;
    if (entry.isIssuerNavOracle) {
      hasNavOracle = true;
      navBudgetSec = Math.min(navBudgetSec, maxAge);
    } else if (maxAge > defaultMaxAgeSec) {
      return defaultMaxAgeSec;
    }
  }
  return hasNavOracle ? Math.max(defaultMaxAgeSec, navBudgetSec) : defaultMaxAgeSec;
}
