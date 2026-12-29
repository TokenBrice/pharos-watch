import { z } from "zod";
import { DEFILLAMA_COINS } from "../../lib/constants";
import { getCache, reportCacheRowSize } from "../../lib/db-cache";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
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

// Earlier rows used the local fetch time and cannot prove quote freshness.
const LAST_GOOD_PRICES_CACHE_KEY = "dex-independent-token-prices:v2";
const LAST_GOOD_PRICES_MAX_AGE_SEC = 24 * 3600;
// Only omissions use a response clock. Preserve the two-field format for upstream
// quotes (including low confidence), which compete on their observation clocks.
const clock = z.number().int().positive();
const PriceEntry = z.union([
  z.tuple([z.number().positive().nullable(), clock]),
  z.tuple([z.null(), clock, z.literal("omitted")]),
]);
type PriceEntry = z.infer<typeof PriceEntry>;
type PriceEntries = Map<string, PriceEntry>;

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

export function independentPriceKey({ chain, address }: Pick<PoolValueLeg, "chain" | "address">): string {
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

function legPriceUsd(leg: PoolValueLeg, prices: IndependentTokenPrices): number | null {
  return leg.trackedPriceUsd ?? prices.get(independentPriceKey(leg)) ?? null;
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
    const priceUsd = legPriceUsd(leg, prices);
    if (priceUsd == null) hasUnpricedToken ||= leg.amount > 0;
    else pricedUsd += leg.amount * priceUsd;
  }
  return Math.min(publishedUsd, hasUnpricedToken ? 2 * pricedUsd : pricedUsd);
}

/** Sum of independently priced reserves when every nonzero leg has a valid price. */
export function conclusiveReserveValueUsd(
  legs: readonly PoolValueLeg[],
  prices: IndependentTokenPrices,
): number | null {
  let total = 0;
  for (const leg of legs) {
    if (leg.amount === 0) continue;
    const priceUsd = legPriceUsd(leg, prices);
    if (priceUsd == null) return null;
    total += leg.amount * priceUsd;
  }
  return Number.isFinite(total) ? total : null;
}

/** An invalid quote is neither a confirmed absence nor a failed batch. */
async function fetchIndependentTokenPrices(
  requested: string[],
  lastGood: PriceEntries,
  memo: IndependentTokenPriceMemo,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<{ prices: PriceEntries; rejected: Set<string> }> {
  const prices: PriceEntries = new Map();
  const rejected = new Set<string>();
  for (let offset = 0; offset < requested.length; offset += INDEPENDENT_PRICE_BATCH_SIZE) {
    throwIfAborted(signal);
    const batch = requested.slice(offset, offset + INDEPENDENT_PRICE_BATCH_SIZE);
    const ids = batch.map((key) => encodeURIComponent(key).replaceAll("%3A", ":")).join(",");
    const result = await fetchJsonWithSchema(
      `${DEFILLAMA_COINS}/prices/current/${ids}`, DLPriceResponseSchema, signal ? { signal } : undefined, 1,
      { timeoutMs: INDEPENDENT_PRICE_TIMEOUT_MS, deadlineMs, maxResponseBytes: INDEPENDENT_PRICE_MAX_RESPONSE_BYTES },
    ).catch(() => null);
    throwIfAborted(signal);
    if (!result?.success || !result.response.ok) break;
    const now = Math.floor(Date.now() / 1000);
    // Earlier batches can account for every priced key shared with this provider.
    memo.sawNonEmptyResponse ||= Object.keys(result.body.coins).length > 0;
    if (!memo.sawNonEmptyResponse && batch.some((key) => lastGood.get(key)?.[0] != null)) continue;
    for (const key of batch) {
      if (!Object.hasOwn(result.body.coins, key)) {
        const prior = lastGood.get(key);
        if (prior?.[0] == null || !isUsableClock(prior[1], now)) prices.set(key, [null, now, "omitted"]);
        continue;
      }
      const quote = DLPriceEntrySchema.safeParse(result.body.coins[key]).data;
      if (!quote || quote.price <= 0 || quote.confidence == null || quote.confidence < 0 || quote.confidence > 1 ||
        quote.timestamp == null || !isUsableClock(quote.timestamp, now)) {
        rejected.add(key);
        continue;
      }
      prices.set(key, [quote.confidence >= INDEPENDENT_PRICE_MIN_CONFIDENCE ? quote.price : null, quote.timestamp]);
    }
  }
  return { prices, rejected };
}

function isUsableClock(at: number, now: number): boolean {
  return Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= LAST_GOOD_PRICES_MAX_AGE_SEC;
}

interface PriceSnapshot {
  raw: string | null;
  entries: PriceEntries;
}

export interface IndependentTokenPriceMemo {
  snapshot?: Promise<PriceSnapshot>;
  sawNonEmptyResponse: boolean;
  updatedKeys: Set<string>;
  readKeys: Set<string>;
}

export function createIndependentTokenPriceMemo(): IndependentTokenPriceMemo {
  return { sawNonEmptyResponse: false, updatedKeys: new Set(), readKeys: new Set() };
}

async function readPrices(db: D1Database, signal?: AbortSignal): Promise<PriceSnapshot> {
  const raw = (await getCache(db, LAST_GOOD_PRICES_CACHE_KEY, signal))?.value ?? null;
  const parsed = z.record(z.string(), z.unknown()).safeParse(tryParseJson(raw ?? undefined, "dex independent token prices"));
  const entries: PriceEntries = new Map();
  const now = Math.floor(Date.now() / 1000);
  for (const [key, value] of Object.entries(parsed.data ?? {})) {
    const entry = PriceEntry.safeParse(value).data;
    // Retain expired history only to distinguish a missing answer from a never-priced token.
    if (entry && entry[1] <= now && now - entry[1] <= 30 * LAST_GOOD_PRICES_MAX_AGE_SEC) entries.set(key, entry);
  }
  return { raw, entries };
}

function mergePrice(entries: PriceEntries, key: string, next: PriceEntry): boolean {
  const prior = entries.get(key);
  if (prior) {
    // Either writer may win the first CAS. A response clock cannot outrank a
    // usable upstream quote, even when the quote was observed earlier.
    const now = Math.floor(Date.now() / 1000);
    if (next[2] && !prior[2] && isUsableClock(prior[1], now)) return false;
    if (!(prior[2] && !next[2] && isUsableClock(next[1], now)) &&
        (prior[1] > next[1] || (prior[1] === next[1] && next[0] == null))) return false;
  }
  entries.set(key, next);
  return true;
}

export async function flushIndependentTokenPriceMemo(
  db: D1Database,
  memo: IndependentTokenPriceMemo,
  signal?: AbortSignal,
): Promise<void> {
  if (!memo.updatedKeys.size || !memo.snapshot) return;
  const snapshot = await memo.snapshot;
  // Compare the exact bytes, since two independent writers can share the same
  // second. On contention rebase only this run's edits against the winning row.
  let base = snapshot;
  for (let attempt = 0; attempt < 3; attempt++) {
    throwIfAborted(signal);
    const value = JSON.stringify(Object.fromEntries(base.entries));
    reportCacheRowSize(LAST_GOOD_PRICES_CACHE_KEY, value);
    const result = await runWithOverloadRetry(() => db.prepare(
      `INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE cache.value IS ?`,
    ).bind(LAST_GOOD_PRICES_CACHE_KEY, value, Math.floor(Date.now() / 1000), base.raw).run(), 3, signal);
    if (result.meta.changes === 1) {
      memo.snapshot = Promise.resolve({ raw: value, entries: base.entries });
      memo.updatedKeys.clear();
      return;
    }
    base = await readPrices(db, signal);
    for (const key of memo.updatedKeys) mergePrice(base.entries, key, snapshot.entries.get(key)!);
  }
  throw new Error("independent-token-prices-write-conflict");
}

/** Direct APIs can withhold malformed quotes. Discovery can also isolate whole failed batches. */
export async function loadIndependentTokenPrices(
  db: D1Database,
  keys: ReadonlySet<string>,
  signal?: AbortSignal,
  deadlineMs?: number,
  memo?: IndependentTokenPriceMemo,
  consumer: "standalone" | "direct" | "discovery" = "standalone",
): Promise<IndependentTokenPrices> {
  if (keys.size === 0) return new Map();
  const run = memo ?? createIndependentTokenPriceMemo();
  const snapshot = await (run.snapshot ??= readPrices(db, signal).catch((error) => {
    run.snapshot = undefined;
    throw error;
  }));
  const missing = [...keys].filter((key) => !run.readKeys.has(key));
  const { prices: current, rejected } = await fetchIndependentTokenPrices(missing, snapshot.entries, run, signal, deadlineMs);
  for (const [key, entry] of current) {
    if (mergePrice(snapshot.entries, key, entry)) run.updatedKeys.add(key);
  }
  if (!memo) await flushIndependentTokenPriceMemo(db, run, signal);
  const { entries } = await run.snapshot;
  const now = Math.floor(Date.now() / 1000);
  const prices = new Map<string, number | null>();
  for (const key of keys) {
    const entry = entries.get(key);
    if (entry && isUsableClock(entry[1], now)) {
      prices.set(key, entry[0]);
      run.readKeys.add(key);
    } else if (consumer !== "discovery" && !rejected.has(key)) {
      throw new Error("independent-token-prices-unavailable");
    }
  }
  if (consumer === "standalone" && !prices.size) throw new Error("independent-token-prices-unavailable");
  return prices;
}

/** Bound pools in place and withhold those needing an unreadable quote. */
export async function capDirectApiPoolValues(
  db: D1Database,
  pools: readonly DexApiPool[],
  lookups: Pick<SymbolLookups, "chainAddressToId" | "symbolToChainScopedIds">,
  trackedPrices: ReadonlyMap<string, number>,
  signal?: AbortSignal,
  memo?: IndependentTokenPriceMemo,
): Promise<Set<DexApiPool>> {
  const keys = new Set<string>();
  const valued: { pool: DexApiPool; legs: PoolValueLeg[]; required: string[] }[] = [];
  for (const pool of pools) {
    delete pool.reserveVerified;
    delete pool.reservesConclusivelyValued;
    delete pool.conclusiveReserveUsd;
    const { balances } = pool;
    if (!balances || balances.length < 2 || pool.balancesNormalized === false || balances.length !== pool.tokens.length ||
      !balances.every((amount) => Number.isFinite(amount) && amount >= 0)) continue;
    const trackedIds = pool.tokens.map((token) => resolveStablecoinIdForDexApiToken(
      pool.chain, token, lookups.chainAddressToId, lookups.symbolToChainScopedIds,
    ));
    // A pool without a tracked coin is dropped later and needs no price.
    if (trackedIds.every((id) => id == null)) continue;
    const legs = pool.tokens.map((token, index) => {
      const id = trackedIds[index];
      const price = id == null ? null : trackedPrices.get(id);
      return {
        chain: pool.chain, address: token.address, amount: balances[index]!,
        trackedPriceUsd: price != null && Number.isFinite(price) && price > 0 ? price : null,
      };
    });
    const required = independentPriceKeys(pool.tvlUsd, legs);
    valued.push({ pool, legs, required });
    for (const key of required) keys.add(key);
  }
  const prices = await loadIndependentTokenPrices(db, keys, signal, undefined, memo, "direct");
  const withheld = new Set<DexApiPool>();
  for (const { pool, legs, required } of valued) {
    if (required.some((key) => !prices.has(key))) {
      withheld.add(pool);
      continue;
    }
    const valueUsd = capPoolValueUsd(pool.tvlUsd, legs, prices);
    if (valueUsd < pool.tvlUsd) pool.valueBounded = true;
    // The tracked-side shortcut can leave required empty even with unpriced reserves.
    const conclusiveReserveUsd = conclusiveReserveValueUsd(legs, prices);
    if (conclusiveReserveUsd != null) {
      pool.reservesConclusivelyValued = true;
      pool.conclusiveReserveUsd = conclusiveReserveUsd;
    }
    pool.tvlUsd = valueUsd;
    if (Number.isFinite(valueUsd) && valueUsd > 0) pool.reserveVerified = true;
  }
  return withheld;
}
