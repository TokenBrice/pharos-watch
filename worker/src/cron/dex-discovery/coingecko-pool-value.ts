import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import type { DexValuationPrices } from "../../lib/dex-api-token-pricing";
import type { CgPool } from "../../lib/coingecko-onchain";
import { rethrowIfAborted } from "../../lib/abort";
import { isBlockedDexId, isSharedExchangeBalance } from "../../lib/dex-cron-constants";
import { parseCgPool } from "../dex-liquidity/coingecko-onchain-shared";
import type { ParsedPool } from "../dex-liquidity/crawl-helpers";
import {
  capPoolValueUsd,
  independentPriceKeys,
  loadIndependentTokenPrices,
  type PoolValueLeg,
} from "../dex-liquidity/independent-pool-value";
import type { SymbolLookups } from "../dex-liquidity/types";

/** Smaller pools keep CoinGecko's reserve: reading their balances would cost more than it corrects. */
export const CG_POOL_VALUE_MIN_RESERVE_USD = 100_000;

export function needsCgPoolValue(chain: string, parsed: Pick<ParsedPool, "dexId" | "tvlUsd">): boolean {
  return parsed.tvlUsd >= CG_POOL_VALUE_MIN_RESERVE_USD &&
    !isBlockedDexId(parsed.dexId) && !isSharedExchangeBalance(chain, parsed.dexId);
}

/**
 * Pool address to the value its balances support at independent prices. A pool
 * is absent when CoinGecko gave no composition for it, and null when its prices
 * could not be read, so the retained row must stay as it is.
 */
export type CgPoolValues = ReadonlyMap<string, number | null>;
export type CgPoolValuer = (chain: string, pools: readonly CgPool[], signal?: AbortSignal) => Promise<CgPoolValues>;

export function cgTokenBalance(value: unknown): number {
  return typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
}

/** One valuer per discovery run: every token is priced at most once. */
export function createCgPoolValuer(
  db: D1Database,
  loadTrackedPrices: () => Promise<DexValuationPrices | undefined>,
  chainAddressToId: SymbolLookups["chainAddressToId"],
): CgPoolValuer {
  const prices = new Map<string, number | null>();
  return async (chain, pools, signal) => {
    const values = new Map<string, number | null>();
    const legsByPool = new Map<string, { publishedUsd: number; legs: PoolValueLeg[]; keys: string[] }>();
    for (const pool of pools) {
      const parsed = parseCgPool(pool, chain);
      if (!parsed || !needsCgPoolValue(chain, parsed)) continue;
      const sides = [
        [parsed.baseTokenAddress, cgTokenBalance(pool.attributes.base_token_balance)],
        [parsed.quoteTokenAddress, cgTokenBalance(pool.attributes.quote_token_balance)],
      ] as const;
      if (!sides.every(([, amount]) => Number.isFinite(amount) && amount >= 0)) continue;
      const trackedPrices = await loadTrackedPrices();
      const legs = sides.map(([address, amount]) => ({
        chain, address, amount,
        trackedPriceUsd: trackedPrices?.get(chainAddressToId.get(canonicalExitRouteAssetKey(chain, address)) ?? "") ?? null,
      }));
      legsByPool.set(parsed.poolAddress, { publishedUsd: parsed.tvlUsd, legs, keys: independentPriceKeys(parsed.tvlUsd, legs) });
    }
    const missing = [...legsByPool.values()].flatMap(({ keys }) => keys).filter((key) => !prices.has(key));
    const loaded = await loadIndependentTokenPrices(db, new Set(missing), signal).catch((error) => {
      rethrowIfAborted(error, signal);
      return null; // pools that need one of these prices report null below
    });
    for (const [key, priceUsd] of loaded ?? []) prices.set(key, priceUsd);
    for (const [address, { publishedUsd, legs, keys }] of legsByPool) {
      values.set(address, keys.every((key) => prices.has(key)) ? capPoolValueUsd(publishedUsd, legs, prices) : null);
    }
    return values;
  };
}
