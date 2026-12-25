import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { encodeFunctionData, parseAbi } from "viem/utils";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { DexValuationPrices } from "../../lib/dex-api-token-pricing";
import { cgPoolVolume24hReading, type CgPool } from "../../lib/coingecko-onchain";
import { fetchEvmMulticall3Aggregate3AtBlock } from "../../lib/evm-rpc";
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
import { decodeStagedMulticallResult, mapStagedMulticallResults, rawAmountToDecimal } from "../dex-liquidity/staged-pool-recovery";
import type { SymbolLookups } from "../dex-liquidity/types";

/** Smaller pools keep CoinGecko's reserve: reading their balances would cost more than it corrects. */
export const CG_POOL_VALUE_MIN_RESERVE_USD = 100_000;

export function needsCgPoolValue(chain: string, parsed: Pick<ParsedPool, "dexId" | "tvlUsd">): boolean {
  return parsed.tvlUsd >= CG_POOL_VALUE_MIN_RESERVE_USD &&
    !isBlockedDexId(parsed.dexId) && !isSharedExchangeBalance(chain, parsed.dexId);
}

/**
 * CoinGecko can keep the balances a pool had before it was drained, for as long
 * as nobody trades in it. These exchanges keep both tokens in the pool contract,
 * so the chain can answer instead. Others are left out: `balanceOf` proves
 * nothing where a shared contract holds the tokens (Balancer, Fluid, Metric) or
 * a pool can hold native ETH (Curve).
 */
const SELF_CUSTODY_DEX_ID = /^(?:uniswap[-_]v[23]|pancakeswap[-_]v[23]|traderjoe|merchant-moe-liquidity-book|kyberswap_elastic|biswap|quickswap)(?=$|[-_])/;
/**
 * More of them, sampled on chain 2026-12-25: `balanceOf` the pool matched the
 * balances CoinGecko publishes for traded pools. Only the price-stripped refresh
 * reads these, so the value of an ordinary quiet pool keeps its reviewed scope.
 */
const PRICE_STRIPPED_SELF_CUSTODY_DEX_ID = /^(?:aero-(?:slipstream|stable|volatile)|aerodrome|velodrome|sushiswap|camelot|pangolin|pulsex|thena|pharaoh-exchange|shadow-exchange|ramses-(?:v3|legacy)|hyperswap-v[23]|kodiak-v[23])(?=$|[-_])/;
const EVM_CONTRACT = /^0x[0-9a-f]{40}$/;
/** One batch may try two endpoints and never holds the run longer than both. */
const POOL_BALANCE_TIMEOUT_MS = 4_000;
/** A side this far below CoinGecko's amount means that its value describes other balances. */
const HELD_BALANCE_TOLERANCE = 0.99;
const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

export function isPriceStrippedSelfCustodyDexId(dexId: string): boolean {
  return SELF_CUSTODY_DEX_ID.test(dexId) || PRICE_STRIPPED_SELF_CUSTODY_DEX_ID.test(dexId);
}

export function isEvmPair(parsed: Pick<ParsedPool, "poolAddress" | "baseTokenAddress" | "quoteTokenAddress">): boolean {
  return [parsed.poolAddress, parsed.baseTokenAddress, parsed.quoteTokenAddress].every((address) => EVM_CONTRACT.test(address));
}

function needsHeldBalances(pool: CgPool, parsed: ParsedPool): boolean {
  return !cgPoolVolume24hReading(pool.attributes) && SELF_CUSTODY_DEX_ID.test(parsed.dexId) && isEvmPair(parsed);
}

/** Base and quote amounts in each pool contract, or null without an answer. A failed leg is absent, and so is a double zero, which some RPCs serve wrongly. */
async function readHeldBalances(
  chain: string,
  pools: readonly ParsedPool[],
  chainRpcs: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  deadlineMs = Infinity,
): Promise<ReadonlyMap<string, readonly [number, number]> | null> {
  const held = new Map<string, readonly [number, number]>();
  const answer = await fetchEvmMulticall3Aggregate3AtBlock(
    chain,
    pools.flatMap(({ poolAddress, baseTokenAddress, quoteTokenAddress }) =>
      [baseTokenAddress, quoteTokenAddress].flatMap((target, side) => [
        { label: `${poolAddress}-${side}-held`, target, allowFailure: true,
          callData: encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [poolAddress as `0x${string}`] }) },
        { label: `${poolAddress}-${side}-decimals`, target, allowFailure: true,
          callData: encodeFunctionData({ abi: ERC20_ABI, functionName: "decimals" }) },
      ])),
    "latest",
    { chainRpcs, signal, maxRetries: 0, timeoutMs: POOL_BALANCE_TIMEOUT_MS, deadlineMs: Math.min(deadlineMs, Date.now() + 2 * POOL_BALANCE_TIMEOUT_MS) },
  );
  if (!answer) return null;
  const results = mapStagedMulticallResults(answer);
  for (const { poolAddress } of pools) {
    const [base, quote] = [0, 1].map((side) => {
      const raw = decodeStagedMulticallResult<bigint>(results.get(`${poolAddress}-${side}-held`), ERC20_ABI, "balanceOf");
      const decimals = decodeStagedMulticallResult<number>(results.get(`${poolAddress}-${side}-decimals`), ERC20_ABI, "decimals");
      return raw == null || decimals == null ? null : rawAmountToDecimal(raw, decimals);
    });
    if (base != null && quote != null && base + quote > 0) held.set(poolAddress, [base, quote]);
  }
  return held;
}

/**
 * Pool address to the value its balances support at independent prices. A pool
 * is absent when CoinGecko gave no composition for it, and null when its prices
 * or its balances on chain could not be read, so the retained row must stay as it is.
 */
export type CgPoolHeldBalances = ReadonlyMap<string, readonly [number, number]>;
export type CgPoolValues = ReadonlyMap<string, number | null>;
export type CgPoolValuer = ((
  chain: string,
  pools: readonly CgPool[],
  signal?: AbortSignal,
  deadlineMs?: number,
) => Promise<CgPoolValues>) & {
  readHeldBalances?: (
    chain: string,
    pools: readonly ParsedPool[],
    signal?: AbortSignal,
    deadlineMs?: number,
  ) => Promise<CgPoolHeldBalances | null>;
};

export function cgTokenBalance(value: unknown): number {
  return typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
}

/** One valuer per discovery run: every token is priced at most once, and a chain that did not answer is not asked again. */
export function createCgPoolValuer(
  db: D1Database,
  loadTrackedPrices: () => Promise<DexValuationPrices | undefined>,
  chainAddressToId: SymbolLookups["chainAddressToId"],
  chainRpcs?: Map<string, ChainRpcConfig>,
): CgPoolValuer {
  const prices = new Map<string, number | null>();
  const silentChains = new Set<string>();
  const cachedHeldByChain = new Map<string, Map<string, readonly [number, number]>>();

  const loadHeldBalances = async (
    chain: string,
    parsedPools: readonly ParsedPool[],
    signal?: AbortSignal,
    deadlineMs?: number,
  ): Promise<CgPoolHeldBalances | null> => {
    if (!chainRpcs?.has(chain) || parsedPools.length === 0) return null;
    const chainCache = cachedHeldByChain.get(chain);
    const seen = new Set<string>();
    const uncached: ParsedPool[] = [];
    for (const parsed of parsedPools) {
      if (seen.has(parsed.poolAddress)) continue;
      seen.add(parsed.poolAddress);
      if (!chainCache?.has(parsed.poolAddress)) uncached.push(parsed);
    }
    if (uncached.length > 0 && !silentChains.has(chain)) {
      const fetched = await readHeldBalances(chain, uncached, chainRpcs, signal, deadlineMs);
      if (!fetched) {
        if (Date.now() < (deadlineMs ?? Infinity)) silentChains.add(chain);
        if (!chainCache) return null;
      } else {
        let nextCache = chainCache;
        if (!nextCache) {
          nextCache = new Map<string, readonly [number, number]>();
          cachedHeldByChain.set(chain, nextCache);
        }
        for (const [address, pair] of fetched) nextCache.set(address, pair);
      }
    }
    const activeCache = cachedHeldByChain.get(chain);
    if (!activeCache) return null;
    const result = new Map<string, readonly [number, number]>();
    for (const address of seen) {
      const pair = activeCache.get(address);
      if (pair) result.set(address, pair);
    }
    return result;
  };

  const valuer: CgPoolValuer = async (chain, pools, signal, deadlineMs) => {
    const values = new Map<string, number | null>();
    const legsByPool = new Map<string, { tvlUsd: number; publishedUsd: number; legs: PoolValueLeg[]; keys: string[] }>();
    const large = pools.flatMap((pool) => {
      const parsed = parseCgPool(pool, chain);
      if (!parsed || !needsCgPoolValue(chain, parsed)) return [];
      const sides = [
        [parsed.baseTokenAddress, cgTokenBalance(pool.attributes.base_token_balance)],
        [parsed.quoteTokenAddress, cgTokenBalance(pool.attributes.quote_token_balance)],
      ] as const;
      return sides.every(([, amount]) => Number.isFinite(amount) && amount >= 0) ? [{ pool, parsed, sides }] : [];
    });
    const quiet = chainRpcs?.has(chain) ? large.filter(({ pool, parsed }) => needsHeldBalances(pool, parsed)) : [];
    const held = quiet.length === 0
      ? null
      : await loadHeldBalances(chain, quiet.map(({ parsed }) => parsed), signal, deadlineMs);
    for (const { parsed, sides } of large) {
      const heldSides = held?.get(parsed.poolAddress);
      if (!heldSides && quiet.some((row) => row.parsed === parsed)) {
        values.set(parsed.poolAddress, null);
        continue;
      }
      const trackedPrices = await loadTrackedPrices();
      const legs = sides.map(([address, amount], side) => ({
        chain, address, amount: Math.min(amount, heldSides?.[side] ?? Infinity),
        trackedPriceUsd: trackedPrices?.get(chainAddressToId.get(canonicalExitRouteAssetKey(chain, address)) ?? "") ?? null,
      }));
      // Once the chain contradicts the balances, only the legs count: the published value no longer vouches for them.
      const contradicted = heldSides?.some((amount, side) => amount < HELD_BALANCE_TOLERANCE * sides[side]![1]);
      const publishedUsd = contradicted ? Infinity : parsed.tvlUsd;
      legsByPool.set(parsed.poolAddress, { tvlUsd: parsed.tvlUsd, publishedUsd, legs, keys: independentPriceKeys(publishedUsd, legs) });
    }
    const missing = [...legsByPool.values()].flatMap(({ keys }) => keys).filter((key) => !prices.has(key));
    // Pools that need a price which this leaves out report null below.
    const loaded = await loadIndependentTokenPrices(db, new Set(missing), signal, deadlineMs).catch((error) => {
      rethrowIfAborted(error, signal);
      return null;
    });
    for (const [key, priceUsd] of loaded ?? []) prices.set(key, priceUsd);
    for (const [address, { tvlUsd, publishedUsd, legs, keys }] of legsByPool) {
      values.set(address, keys.every((key) => prices.has(key)) ? Math.min(tvlUsd, capPoolValueUsd(publishedUsd, legs, prices)) : null);
    }
    return values;
  };

  valuer.readHeldBalances = loadHeldBalances;
  return valuer;
}
