import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { encodeFunctionData, parseAbi } from "viem/utils";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { DexValuationPrices } from "../../lib/dex-api-token-pricing";
import { CG_ONCHAIN_MIN_RESERVE_USD, cgPoolVolume24hReading, type CgPool } from "../../lib/coingecko-onchain";
import { fetchEvmMulticall3Aggregate3AtBlock } from "../../lib/evm-rpc";
import { rethrowIfAborted } from "../../lib/abort";
import { isBlockedDexId, isSharedExchangeBalance } from "../../lib/dex-cron-constants";
import { resolvePairViewPoolId } from "../../lib/dex-liquidity-pool-identity/pool-identity";
import { parseStrictFiniteDecimal } from "../../lib/dex-market-primitives/direct-api-json";
import { parseCgPool } from "../../lib/dex-market-primitives/coingecko-onchain-shared";
import type { ParsedPool } from "../../lib/dex-market-primitives/geckoterminal-shared";
import {
  capPoolValueUsd,
  independentPriceKeys,
  createIndependentTokenPriceMemo,
  loadIndependentTokenPrices,
  type PoolValueLeg,
} from "../dex-liquidity/independent-pool-value";
import { decodeStagedMulticallResult, mapStagedMulticallResults, rawAmountToDecimal } from "../dex-liquidity/staged-pool-recovery";
import type { SymbolLookups } from "../dex-liquidity/types";
import type { StagedPool } from "./types";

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
    if (base != null && quote != null && Number.isFinite(base + quote) && base >= 0 && quote >= 0 && base + quote > 0) held.set(poolAddress, [base, quote]);
  }
  return held;
}

export type CgPoolHeldBalances = ReadonlyMap<string, readonly [number, number]>;
/** A null value withholds the pool. Only pools outside the valuation policy may be absent. */
export type CgPoolValues = ReadonlyMap<string, number | null> & {
  readonly reserveVerified?: ReadonlySet<string>;
};

export function createCgPoolValues() {
  return Object.assign(new Map<string, number | null>(), { reserveVerified: new Set<string>() });
}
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
  const amount = parseStrictFiniteDecimal(value);
  return amount != null && amount >= 0 ? amount : Number.NaN;
}

export function isCgPoolRetirement(pool: Pick<StagedPool, "source" | "tvlUsd">): boolean {
  return pool.source === "cg_onchain" && pool.tvlUsd != null && pool.tvlUsd < CG_ONCHAIN_MIN_RESERVE_USD;
}

/**
 * Two nulls denote three or more assets only where the venue supports them. So
 * does a Ref Finance pair view on NEAR (`refv1-N:k`): each view carries the pool's first
 * two balances under its own pair's decimals (2026-12-28: `refv1-1910:1` read
 * 0.00000045 DAI for 452,178 USDC.e), so they are not that pair's amounts. Ref's
 * `refv2-tokenA:tokenB:fee` ids are ordinary two-token pools and stay decoded.
 */
export function cgPoolComposition({ attributes, relationships }: CgPool, chain: string): readonly [number, number] | "multi" | null {
  const { base_token_balance: base, quote_token_balance: quote } = attributes;
  if (base === null && quote === null) {
    const dex = relationships.dex.data.id.toLowerCase();
    return isPriceStrippedSelfCustodyDexId(dex) || /^(?:uniswap[-_]v4|orca|raydium|meteora)(?=$|[-_])/.test(dex)
      ? null : "multi";
  }
  const amounts = [cgTokenBalance(base), cgTokenBalance(quote)] as const;
  if (!amounts.every(Number.isFinite)) return null;
  return resolvePairViewPoolId(chain, attributes.address, null, null) ? "multi" : amounts;
}

/** A low reserve needs the tracked side's support. For zero, both sides must agree. */
export function isBelowFloorReading(pool: CgPool, parsed: ParsedPool, trackedAddress: string, chain: string): boolean {
  if (!(parsed.tvlUsd >= 0 && parsed.tvlUsd < CG_ONCHAIN_MIN_RESERVE_USD) ||
    ![parsed.baseTokenAddress, parsed.quoteTokenAddress].includes(trackedAddress)) return false;
  const balances = cgPoolComposition(pool, chain);
  if (!balances || balances === "multi") return false;
  let heldUsd = 0;
  for (const [i, address] of [parsed.baseTokenAddress, parsed.quoteTokenAddress].entries()) {
    if (parsed.tvlUsd > 0 && address !== trackedAddress) continue;
    if (balances[i] === 0) continue;
    const price = i === 0 ? parsed.baseTokenPriceUsd : parsed.quoteTokenPriceUsd;
    if (!Number.isFinite(price) || price <= 0) return false;
    heldUsd += balances[i]! * price;
  }
  return heldUsd < CG_ONCHAIN_MIN_RESERVE_USD;
}

/** One valuer per discovery run: every token is priced at most once, and a chain that did not answer is not asked again. */
export function createCgPoolValuer(
  db: D1Database,
  loadTrackedPrices: () => Promise<DexValuationPrices | undefined>,
  chainAddressToId: SymbolLookups["chainAddressToId"],
  chainRpcs?: Map<string, ChainRpcConfig>,
  memo = createIndependentTokenPriceMemo(),
): CgPoolValuer {
  const silentChains = new Set<string>();
  const heldByPool = new Map<string, ReadonlyMap<string, number>>();

  const loadHeldBalances = async (
    chain: string,
    parsedPools: readonly ParsedPool[],
    signal?: AbortSignal,
    deadlineMs?: number,
  ): Promise<CgPoolHeldBalances | null> => {
    if (!chainRpcs?.has(chain) || parsedPools.length === 0) return null;
    const key = (address: string) => canonicalExitRouteAssetKey(chain, address);
    const requested = new Map(parsedPools.map((pool) => [pool.poolAddress, pool]));
    const uncached = [...requested.values()].filter((pool) => !heldByPool.has(key(pool.poolAddress)));
    if (uncached.length > 0 && !silentChains.has(chain)) {
      const fetched = await readHeldBalances(chain, uncached, chainRpcs, signal, deadlineMs);
      if (!fetched) {
        if (Date.now() < (deadlineMs ?? Infinity)) silentChains.add(chain);
      } else {
        for (const { poolAddress, baseTokenAddress, quoteTokenAddress } of uncached) {
          const pair = fetched.get(poolAddress);
          if (pair) heldByPool.set(key(poolAddress), new Map([
            [key(baseTokenAddress), pair[0]], [key(quoteTokenAddress), pair[1]],
          ]));
        }
      }
    }
    const result = new Map<string, readonly [number, number]>();
    for (const { poolAddress, baseTokenAddress, quoteTokenAddress } of requested.values()) {
      const balances = heldByPool.get(key(poolAddress));
      const base = balances?.get(key(baseTokenAddress));
      const quote = balances?.get(key(quoteTokenAddress));
      if (base != null && quote != null && key(baseTokenAddress) !== key(quoteTokenAddress)) {
        result.set(poolAddress, [base, quote]);
      }
    }
    return result;
  };

  const valuer: CgPoolValuer = async (chain, pools, signal, deadlineMs) => {
    const values = createCgPoolValues();
    const legsByPool = new Map<string, { tvlUsd: number; publishedUsd: number; legs: PoolValueLeg[]; keys: string[] }>();
    const large = pools.flatMap((pool) => {
      const parsed = parseCgPool(pool, chain);
      if (!parsed || !needsCgPoolValue(chain, parsed)) return [];
      const composition = cgPoolComposition(pool, chain);
      if (!composition || composition === "multi" || parsed.baseTokenAddress === parsed.quoteTokenAddress) {
        const multi = composition === "multi" && parsed.baseTokenAddress !== parsed.quoteTokenAddress;
        values.set(parsed.poolAddress, multi ? parsed.tvlUsd : null);
        return [];
      }
      const sides = [
        [parsed.baseTokenAddress, composition[0]],
        [parsed.quoteTokenAddress, composition[1]],
      ] as const;
      return [{ pool, parsed, sides }];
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
    const missing = [...legsByPool.values()].flatMap(({ keys }) => keys);
    // Pools that need a price which this leaves out report null below.
    const prices = await loadIndependentTokenPrices(db, new Set(missing), signal, deadlineMs, memo, "discovery").catch((error) => {
      rethrowIfAborted(error, signal);
      return new Map<string, number | null>();
    });
    for (const [address, { tvlUsd, publishedUsd, legs, keys }] of legsByPool) {
      const value = Math.min(tvlUsd, capPoolValueUsd(publishedUsd, legs, prices));
      // A cap of zero with nonempty, entirely unpriced legs cannot prove a drain.
      const valued = value > 0 || legs.every(({ amount }) => amount === 0);
      const accepted = valued && keys.every((key) => prices.has(key));
      values.set(address, accepted ? value : null);
      if (accepted && value > 0 && Number.isFinite(value)) values.reserveVerified.add(address);
    }
    return values;
  };

  valuer.readHeldBalances = loadHeldBalances;
  return valuer;
}
