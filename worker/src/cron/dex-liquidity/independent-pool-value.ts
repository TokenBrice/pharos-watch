import { z } from "zod";
import { DEFILLAMA_COINS } from "../../lib/constants";
import { getCache, setCache } from "../../lib/db-cache";
import type { DexApiPool } from "../../lib/dex-api-types";
import { resolveStablecoinIdForDexApiToken } from "../../lib/dex-api-token-pricing";
import { fetchJsonWithSchema } from "../../lib/fetch-retry";
import { tryParseJson } from "../../lib/json-parse";
import { DLPriceEntrySchema, DLPriceResponseSchema } from "../../lib/schemas";
import { throwIfAborted } from "../../lib/abort";
import type { SymbolLookups } from "./types";

/** A pool whose tracked side carries about half its published value needs no second price. */
const TRACKED_SIDE_SUFFICIENT_SHARE = 0.45;
const INDEPENDENT_PRICE_MIN_CONFIDENCE = 0.9;
const INDEPENDENT_PRICE_BATCH_SIZE = 100;
const INDEPENDENT_PRICE_TIMEOUT_MS = 8_000;
const INDEPENDENT_PRICE_MAX_RESPONSE_BYTES = 1024 * 1024;

const LAST_GOOD_PRICES_CACHE_KEY = "dex-independent-token-prices";
const LAST_GOOD_PRICES_MAX_AGE_SEC = 24 * 3600;
/** `chain:address` → [USD price, or null when DefiLlama answered without a usable one, read clock]. */
const LastGoodPricesSchema = z.record(z.string(), z.tuple([z.number().nullable(), z.number()]));

const DEFILLAMA_PREFIX_BY_CHAIN: Readonly<Record<string, string>> = {
  avalanche: "avax",
  gnosis: "xdai",
  hyperevm: "hyperliquid",
  "immutable-zkevm": "imx",
  "morph-l2": "morph",
  "polygon-zkevm": "polygon_zkevm",
  rootstock: "rsk",
  worldchain: "wc",
  zksync: "era",
};
const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i;
const NATIVE_PLACEHOLDER_ADDRESS = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export interface PoolValueLeg {
  chain: string;
  address: string;
  /** Decimal-adjusted token amount the pool holds. */
  amount: number;
  /** The price Pharos already has for a tracked coin; null for every other token. */
  trackedPriceUsd: number | null;
}

/** null: DefiLlama gives the token no price at the confidence floor. */
export type IndependentTokenPrices = ReadonlyMap<string, number | null>;

function independentPriceKey({ chain, address }: Pick<PoolValueLeg, "chain" | "address">): string {
  const normalized = EVM_ADDRESS.test(address) ? address.toLowerCase() : address;
  return `${DEFILLAMA_PREFIX_BY_CHAIN[chain] ?? chain}:${normalized === NATIVE_PLACEHOLDER_ADDRESS ? ZERO_ADDRESS : normalized}`;
}

function needsIndependentValue(publishedUsd: number, legs: readonly PoolValueLeg[]): boolean {
  const trackedUsd = legs.reduce((sum, leg) => sum + leg.amount * (leg.trackedPriceUsd ?? 0), 0);
  return trackedUsd < TRACKED_SIDE_SUFFICIENT_SHARE * publishedUsd;
}

/** Tokens to price before `capPoolValueUsd` can judge the pool; empty when its tracked side already does. */
export function independentPriceKeys(publishedUsd: number, legs: readonly PoolValueLeg[]): string[] {
  return needsIndependentValue(publishedUsd, legs)
    ? legs.filter((leg) => leg.trackedPriceUsd == null && leg.amount > 0).map(independentPriceKey)
    : [];
}

/**
 * The published value, bounded by what the pool's tokens are worth at prices the
 * pool's own source did not supply: Pharos's for a tracked coin, DefiLlama's for
 * the rest. DefiLlama can derive a rare token's price from this same pool, which
 * its confidence floor limits but does not exclude. Tokens without a price count
 * together for no more than the priced side.
 */
export function capPoolValueUsd(
  publishedUsd: number,
  legs: readonly PoolValueLeg[],
  prices: IndependentTokenPrices,
): number {
  if (!needsIndependentValue(publishedUsd, legs)) return publishedUsd;
  let pricedUsd = 0;
  let hasUnpricedToken = false;
  for (const leg of legs) {
    const priceUsd = leg.trackedPriceUsd ?? prices.get(independentPriceKey(leg));
    if (priceUsd == null) hasUnpricedToken ||= leg.amount > 0;
    else pricedUsd += leg.amount * priceUsd;
  }
  return Math.min(publishedUsd, hasUnpricedToken ? 2 * pricedUsd : pricedUsd);
}

/**
 * Serial DefiLlama contract prices; a token missing from the answer is missing
 * here. Returns null when any batch fails: a failed read is not an unpriced
 * token, and neither is an empty answer for tokens that had a price. It stays
 * off the shared `DL_COINS` circuit so long-tail token reads can never stop
 * stablecoin pricing.
 */
async function fetchIndependentTokenPrices(
  keys: ReadonlySet<string>,
  hadPrice: (key: string) => boolean,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<IndependentTokenPrices | null> {
  const requested = [...keys];
  const prices = new Map<string, number | null>();
  for (let offset = 0; offset < requested.length; offset += INDEPENDENT_PRICE_BATCH_SIZE) {
    throwIfAborted(signal);
    const batch = requested.slice(offset, offset + INDEPENDENT_PRICE_BATCH_SIZE);
    const ids = batch.map((key) => encodeURIComponent(key).replaceAll("%3A", ":")).join(",");
    const result = await fetchJsonWithSchema(
      `${DEFILLAMA_COINS}/prices/current/${ids}`, DLPriceResponseSchema, signal ? { signal } : undefined, 1,
      { timeoutMs: INDEPENDENT_PRICE_TIMEOUT_MS, deadlineMs, maxResponseBytes: INDEPENDENT_PRICE_MAX_RESPONSE_BYTES },
    ).catch(() => null);
    throwIfAborted(signal);
    if (!result?.success || !result.response.ok) return null;
    if (Object.keys(result.body.coins).length === 0 && batch.some(hadPrice)) return null;
    for (const key of batch) {
      if (!(key in result.body.coins)) continue;
      const quote = DLPriceEntrySchema.safeParse(result.body.coins[key]).data;
      prices.set(key, quote && quote.price > 0 && (quote.confidence ?? 0) >= INDEPENDENT_PRICE_MIN_CONFIDENCE
        ? quote.price : null);
    }
  }
  return prices;
}

/** Optional in-run memo so serial direct-API adapters read/write the 200 KB D1 cache once per phase. */
export interface IndependentTokenPriceMemo {
  lastGood?: Map<string, [number | null, number]>;
  dirty: boolean;
  updatedKeys?: Set<string>;
}

export function createIndependentTokenPriceMemo(): IndependentTokenPriceMemo {
  return { dirty: false, updatedKeys: new Set() };
}

function parseLastGoodPrices(raw: string | undefined, nowSec: number): Map<string, [number | null, number]> {
  return new Map(Object.entries(
    LastGoodPricesSchema.catch({}).parse(tryParseJson(raw, "dex independent token prices")),
  ).filter(([, [, readAtSec]]) => nowSec - readAtSec <= 30 * LAST_GOOD_PRICES_MAX_AGE_SEC));
}

export async function flushIndependentTokenPriceMemo(
  db: D1Database,
  memo: IndependentTokenPriceMemo,
  signal?: AbortSignal,
): Promise<void> {
  if (!memo.dirty || !memo.lastGood) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const cached = await getCache(db, LAST_GOOD_PRICES_CACHE_KEY, signal);
  const merged = parseLastGoodPrices(cached?.value, nowSec);
  const keysToMerge = memo.updatedKeys ?? memo.lastGood.keys();
  for (const key of keysToMerge) {
    const entry = memo.lastGood.get(key);
    if (!entry) continue;
    const existing = merged.get(key);
    if (
      !existing ||
      entry[1] > existing[1] ||
      (entry[1] === existing[1] && (entry[0] != null || existing[0] == null))
    ) {
      merged.set(key, entry);
    }
  }
  await setCache(db, LAST_GOOD_PRICES_CACHE_KEY, JSON.stringify(Object.fromEntries(merged)), signal);
  memo.lastGood = merged;
  memo.updatedKeys?.clear();
  memo.dirty = false;
}

/**
 * Current independent prices. A token without an answer keeps its last good price
 * of the past 24 hours, under the clock of that read. Throws when a failed read
 * leaves a needed token without one, so the source fails and its accepted rows
 * are retained instead of being capped or republished unproven.
 */
export async function loadIndependentTokenPrices(
  db: D1Database,
  keys: ReadonlySet<string>,
  signal?: AbortSignal,
  deadlineMs?: number,
  memo?: IndependentTokenPriceMemo,
): Promise<IndependentTokenPrices> {
  if (keys.size === 0) return new Map();
  const nowSec = Math.floor(Date.now() / 1000);
  let lastGood = memo?.lastGood;
  if (!lastGood) {
    const cached = await getCache(db, LAST_GOOD_PRICES_CACHE_KEY, signal);
    // An expired price is not used, but it still proves that an empty answer is no finding about its token.
    lastGood = parseLastGoodPrices(cached?.value, nowSec);
    if (memo) memo.lastGood = lastGood;
  }
  const usable = (key: string) => {
    const entry = lastGood.get(key);
    return entry && nowSec - entry[1] <= LAST_GOOD_PRICES_MAX_AGE_SEC ? entry : null;
  };
  const current = await fetchIndependentTokenPrices(keys, (key) => lastGood.get(key)?.[0] != null, signal, deadlineMs);
  if (current) {
    for (const key of keys) {
      const priceUsd = current.get(key);
      if (priceUsd !== undefined || usable(key)?.[0] == null) {
        lastGood.set(key, [priceUsd ?? null, nowSec]);
        memo?.updatedKeys?.add(key);
      }
    }
    if (memo) memo.dirty = true;
    else await setCache(db, LAST_GOOD_PRICES_CACHE_KEY, JSON.stringify(Object.fromEntries(lastGood)), signal);
  }
  return new Map([...keys].map((key) => {
    const entry = usable(key);
    if (!entry) throw new Error("independent-token-prices-unavailable");
    return [key, entry[0]];
  }));
}

/** Bound every direct-API pool with readable token amounts by `capPoolValueUsd`, in place. */
export async function capDirectApiPoolValues(
  db: D1Database,
  pools: readonly DexApiPool[],
  lookups: Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds">,
  trackedPrices: ReadonlyMap<string, number>,
  signal?: AbortSignal,
  memo?: IndependentTokenPriceMemo,
): Promise<void> {
  const keys = new Set<string>();
  const valued: { pool: DexApiPool; legs: PoolValueLeg[] }[] = [];
  for (const pool of pools) {
    const { balances } = pool;
    if (!balances || pool.balancesNormalized === false || balances.length !== pool.tokens.length ||
      !balances.every((amount) => Number.isFinite(amount) && amount >= 0)) continue;
    const trackedIds = pool.tokens.map((token) => resolveStablecoinIdForDexApiToken(
      pool.chain, token, lookups.chainAddressToId, lookups.symbolToChainScopedIds,
    ));
    // A pool without a tracked coin is dropped later and needs no price.
    if (trackedIds.every((id) => id == null)) continue;
    const legs = pool.tokens.map((token, index) => ({
      chain: pool.chain, address: token.address, amount: balances[index]!,
      trackedPriceUsd: trackedPrices.get(trackedIds[index] ?? "") ?? null,
    }));
    valued.push({ pool, legs });
    for (const key of independentPriceKeys(pool.tvlUsd, legs)) keys.add(key);
  }
  const prices = await loadIndependentTokenPrices(db, keys, signal, undefined, memo);
  for (const { pool, legs } of valued) {
    const valueUsd = capPoolValueUsd(pool.tvlUsd, legs, prices);
    if (valueUsd < pool.tvlUsd) pool.valueBounded = true;
    pool.tvlUsd = valueUsd;
  }
}
