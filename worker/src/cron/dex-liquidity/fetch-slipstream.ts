import { sqrtRatioToSpotPrice } from "../../lib/solana-whirlpool/amm-math";
import { SLIPSTREAM_COLLECTION_DEPLOYMENTS as SLIPSTREAM_CONFIG } from "@shared/lib/dex-slipstream-deployments";
import { logWorkerEventArgs, logWorkerEvent } from "../../lib/structured-log";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem/utils";
import type { DexApiFetchResult, DexApiPool, DexApiPricingOnlyInvalidation } from "../../lib/dex-api-types";
import { makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { throwIfAborted } from "../../lib/abort";
import { fetchEvmCallHexAtBlock } from "../../lib/evm-rpc";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { buildChainAddressKey, resolveTrackedStablecoinId } from "../../lib/dex-liquidity-token-resolution";
import { classifyClPoolType, normalizeFeeRateFromBps } from "../../lib/dex-market-primitives/direct-source-helpers";
import { DIRECT_API_REQUEST_TIMEOUT_MS } from "./direct-api-policy";
import {
  captureClSourcePools,
  rawAmountToDecimal,
  loadStagedPoolRecoveryRows,
  type StagedPoolRecoveryRowWithFeeTier,
} from "./staged-pool-recovery";
import { toErrorMessage } from "@shared/lib/error-utils";
import { canonicalEvmAddress } from "@shared/lib/evm-address";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const PAGE_SIZE = 100;
const MAX_CL_PAGES = 50;
const TOKEN_BATCH_SIZE = 100;
const POOL_COUNT_ABI = parseAbi([
  "function allPoolsLength() view returns (uint256)",
]);
const SUGAR_ABI = parseAbi([
  "function all(uint256 _limit, uint256 _offset, uint256 _filter) view returns ((address lp,string symbol,uint8 decimals,uint256 liquidity,int24 type,int24 tick,uint160 sqrt_ratio,address token0,uint256 reserve0,uint256 staked0,address token1,uint256 reserve1,uint256 staked1,address gauge,uint256 gauge_liquidity,bool gauge_alive,address fee,address bribe,address factory,uint256 emissions,address emissions_token,uint256 emissions_cap,uint256 pool_fee,uint256 unstaked_fee,uint256 token0_fees,uint256 token1_fees,uint256 locked,uint256 emerging,uint32 created_at,address nfpm,address alm,address root)[])",
  "function tokens(uint256 _limit, uint256 _offset, address _account, address[] _addresses) view returns ((address token_address,string symbol,uint8 decimals,uint256 account_balance,bool listed,bool emerging)[])",
]);

type SlipstreamProtocol = "aerodrome-slipstream";

type SugarPool = {
  lp: string;
  type: number;
  token0: string;
  reserve0: bigint;
  token1: string;
  reserve1: bigint;
  sqrt_ratio: bigint;
  pool_fee: bigint;
  factory: string;
};

type SugarToken = {
  token_address: string;
  symbol: string;
  decimals: number;
};

async function recoverSlipstreamPoolsFromStaging(input: {
  db: D1Database;
  protocol: SlipstreamProtocol;
  chainAddressToId: Map<string, string>;
  trackedStablecoinPrices: Map<string, number>;
  signal?: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
}): Promise<{ ok: true; pools: DexApiPool[]; confirmedInvalidations: DexApiPricingOnlyInvalidation[] } | { ok: false; error: string }> {
  const config = SLIPSTREAM_CONFIG[input.protocol];
  let rows: StagedPoolRecoveryRowWithFeeTier[];
  try {
    rows = await loadStagedPoolRecoveryRows(input.db, {
      chain: config.chain,
      dexId: input.protocol,
      withFeeTier: true,
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return { ok: false, error: `staged-pool-load-failed: ${toErrorMessage(error)}` };
  }

  const candidates = rows.flatMap((row) => {
    const poolAddress = canonicalEvmAddress(
      row.pool_id.startsWith(`${config.chain}:`) ? row.pool_id.slice(config.chain.length + 1) : null,
    );
    const baseToken = canonicalEvmAddress(row.base_token);
    const quoteToken = canonicalEvmAddress(row.quote_token);
    if (
      !poolAddress ||
      !baseToken ||
      !quoteToken ||
      !input.chainAddressToId.has(buildChainAddressKey(config.chain, baseToken)) ||
      !input.chainAddressToId.has(buildChainAddressKey(config.chain, quoteToken))
    ) return [];
    // `fee_tier` is normalized to basis points by the CoinGecko staging
    // producer. Slipstream pool fee() uses protocol-specific raw units, so do
    // not reinterpret that on-chain integer as basis points here.
    const feeBps = row.fee_tier != null && Number.isFinite(row.fee_tier) && row.fee_tier > 0
      ? row.fee_tier
      : null;
    return [{ poolAddress, expectedTokens: new Set<string>([baseToken, quoteToken]), feeBps }];
  });
  if (candidates.length === 0) return { ok: true, pools: [], confirmedInvalidations: [] };

  try {
    const capture = await captureClSourcePools({
      chain: config.chain,
      factoryAddress: config.clFactoryAddress,
      parameterName: "tickSpacing",
      maxParameter: 32_767,
      valuation: "pool-implied",
      candidates,
      chainAddressToId: input.chainAddressToId,
      trackedStablecoinPrices: input.trackedStablecoinPrices,
      options: {
        signal: input.signal,
        timeoutMs: DIRECT_API_REQUEST_TIMEOUT_MS,
        chainRpcs: input.chainRpcs,
        multicallBatchSize: 60,
      },
    });
    const candidateTokens = new Map<`0x${string}`, readonly [string, string]>(
      candidates.map((candidate) => {
        const [t0, t1] = [...candidate.expectedTokens];
        return [candidate.poolAddress, [t0!, t1!] as const];
      }),
    );
    const confirmedInvalidations: DexApiPricingOnlyInvalidation[] = [];
    for (const address of capture.disqualifiedAddresses) {
      const tokenAddresses = candidateTokens.get(address);
      if (tokenAddresses) {
        confirmedInvalidations.push({ source: input.protocol, chain: config.chain, poolAddress: address, tokenAddresses });
      }
    }
    return {
      ok: true,
      confirmedInvalidations,
      pools: capture.pools
        .filter((pool) => pool.balances.length === 2 && pool.balances.every((balance) => Number.isFinite(balance) && balance > 0))
        .map((pool) => ({
          source: input.protocol,
          chain: config.chain,
          poolAddress: pool.candidate.poolAddress,
          poolType: classifyClPoolType(input.protocol, pool.candidate.feeBps),
          // Both legs are tracked coins; leave priceUsd unset so price evidence comes from the ratio and counterparty mark.
          tokens: pool.tokens.map((token) => ({ ...token, priceUsd: undefined })),
          price: pool.price,
          ratioObservedAtSec: capture.blockTimestamp,
          tvlUsd: pool.tvlUsd,
          // On-chain state carries no trailing volume: no observation, not zero.
          volume24hUsd: null,
          feeRate: normalizeFeeRateFromBps(pool.candidate.feeBps),
          tickSpacing: pool.parameter,
          balances: pool.balances,
        })),
    };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return { ok: false, error: `staged-pool-capture-failed: ${toErrorMessage(error)}` };
  }
}

export function projectSugarPoolPage(decoded: readonly SugarPool[]): SugarPool[] {
  const pools: SugarPool[] = [];
  for (const pool of decoded) {
    if (!(Number(pool.type) > 0)) continue;
    pools.push({
      lp: pool.lp,
      type: pool.type,
      token0: pool.token0,
      reserve0: pool.reserve0,
      token1: pool.token1,
      reserve1: pool.reserve1,
      sqrt_ratio: pool.sqrt_ratio,
      pool_fee: pool.pool_fee,
      factory: pool.factory,
    });
  }
  return pools;
}

export function projectSugarTokens(decoded: readonly SugarToken[]): Map<string, SugarToken> {
  const tokens = new Map<string, SugarToken>();
  for (const token of decoded) {
    tokens.set(normalizeAddress(token.token_address), {
      token_address: token.token_address,
      symbol: token.symbol,
      decimals: token.decimals,
    });
  }
  return tokens;
}



/**
 * Sugar walks at most this many pools of one factory (`MAX_ITERATIONS()` on the
 * reviewed deployment), so the next factory starts right after them once a
 * factory holds more. Aerodrome's V2 factory passed it on 2026-11-12 (30,002
 * pools; CL segment at offset 30,000).
 */
const SUGAR_MAX_FACTORY_ITERATIONS = 30_000;

export function getSugarClStartOffset(
  protocol: SlipstreamProtocol,
  v2PoolCount: number,
): number {
  const offset = Math.min(v2PoolCount, SUGAR_MAX_FACTORY_ITERATIONS) -
    SLIPSTREAM_CONFIG[protocol].sugarSkippedV2PoolCount;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error(`cl-offset-invalid:${protocol}:${v2PoolCount}`);
  }
  return offset;
}

/**
 * Sugar's `pool_fee` is a raw basis-point integer. Observed values on
 * Aerodrome/Velodrome live pools: 1, 5, 30, 100 bps (0.01%-1.00%).
 * Anything outside [1, 10000] bps indicates either a pool misconfiguration
 * or a Sugar ABI change; log and drop to the generic-fee fallback bucket.
 */
export function getSlipstreamPoolFeeBps(poolFee: bigint): number | null {
  const asNumber = Number(poolFee);
  if (!Number.isFinite(asNumber) || asNumber < 1 || asNumber > 10_000) {
    return null;
  }
  return asNumber;
}


function normalizeAddress(address: string): string {
  return canonicalEvmAddress(address) ?? address.trim().toLowerCase();
}

async function fetchSugarPools(
  protocol: SlipstreamProtocol,
  config: (typeof SLIPSTREAM_CONFIG)[SlipstreamProtocol],
  chainAddressToId: Map<string, string>,
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  signal?: AbortSignal,
): Promise<SugarPool[]> {
  const pools: SugarPool[] = [];

  const fetchPoolCount = async (factoryAddress: string): Promise<number> => {
    const data = encodeFunctionData({
      abi: POOL_COUNT_ABI,
      functionName: "allPoolsLength",
    });
    const result = await fetchEvmCallHexAtBlock(config.chain, factoryAddress, data, "latest", {
      signal,
      timeoutMs: DIRECT_API_REQUEST_TIMEOUT_MS,
      chainRpcs,
    });
    if (!result) throw new Error(`pool-count-unavailable:${factoryAddress}`);
    const decoded = decodeFunctionResult({
      abi: POOL_COUNT_ABI,
      functionName: "allPoolsLength",
      data: result,
    });
    const count = Number(decoded);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error(`pool-count-invalid:${factoryAddress}`);
    return count;
  };

  // Sugar orders factories as registered. These reviewed deployments each
  // have one V2 factory before the activation-candidate CL factory.
  const v2PoolCount = await fetchPoolCount(config.v2FactoryAddress);
  const firstClOffset = getSugarClStartOffset(protocol, v2PoolCount);
  const clPoolCount = await fetchPoolCount(config.clFactoryAddress);
  if (Math.ceil(clPoolCount / PAGE_SIZE) > MAX_CL_PAGES) {
    throw new Error(`cl-pagination-cap:${clPoolCount}`);
  }

  for (let page = 0; page * PAGE_SIZE < clPoolCount; page++) {
    throwIfAborted(signal);
    const pageSize = Math.min(PAGE_SIZE, clPoolCount - page * PAGE_SIZE);
    const data = encodeFunctionData({
      abi: SUGAR_ABI,
      functionName: "all",
      args: [BigInt(pageSize), BigInt(firstClOffset + page * PAGE_SIZE), 0n],
    });
    const result = await fetchEvmCallHexAtBlock(config.chain, config.sugarAddress, data, "latest", {
      signal,
      timeoutMs: DIRECT_API_REQUEST_TIMEOUT_MS,
      chainRpcs,
      gas: "0x1C9C380",
    });
    if (!result) throw new Error(`cl-page-unavailable:${page}`);

    const decoded = decodeFunctionResult({
      abi: SUGAR_ABI,
      functionName: "all",
      data: result,
    }) as readonly SugarPool[];

    if (decoded.length !== pageSize) {
      throw new Error(`cl-page-incomplete:${page}:${decoded.length}/${pageSize}`);
    }
    if (decoded.some((pool) =>
      normalizeAddress(pool.factory) !== normalizeAddress(config.clFactoryAddress) ||
      Number(pool.type) <= 0
    )) {
      throw new Error(`cl-factory-boundary-drift:${page}`);
    }
    pools.push(...projectSugarPoolPage(decoded).filter((pool) =>
      (
        chainAddressToId.has(buildChainAddressKey(config.chain, pool.token0)) ||
        chainAddressToId.has(buildChainAddressKey(config.chain, pool.token1))
      ),
    ));
  }

  return pools;
}

async function fetchSugarTokens(
  chain: string,
  sugarAddress: string,
  addresses: string[],
  chainRpcs: Map<string, ChainRpcConfig> | undefined,
  signal?: AbortSignal,
): Promise<Map<string, SugarToken>> {
  if (addresses.length === 0) return new Map();
  const tokens = new Map<string, SugarToken>();
  for (let offset = 0; offset < addresses.length; offset += TOKEN_BATCH_SIZE) {
    throwIfAborted(signal);
    const batch = addresses.slice(offset, offset + TOKEN_BATCH_SIZE);
    const data = encodeFunctionData({
      abi: SUGAR_ABI,
      functionName: "tokens",
      args: [0n, 0n, ZERO_ADDRESS, batch as `0x${string}`[]],
    });
    const result = await fetchEvmCallHexAtBlock(chain, sugarAddress, data, "latest", {
      signal,
      timeoutMs: DIRECT_API_REQUEST_TIMEOUT_MS,
      chainRpcs,
      gas: "0x1C9C380",
    });
    if (!result) throw new Error(`token-batch-unavailable:${offset}`);
    const decoded = decodeFunctionResult({
      abi: SUGAR_ABI,
      functionName: "tokens",
      data: result,
    }) as readonly SugarToken[];
    for (const [address, token] of projectSugarTokens(decoded)) tokens.set(address, token);
  }
  return tokens;
}

export async function fetchSlipstreamPools(
  protocol: SlipstreamProtocol,
  chainAddressToId: Map<string, string>,
  symbolToChainScopedIds: Map<string, Map<string, string[]>>,
  trackedStablecoinPrices: Map<string, number>,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  db?: D1Database,
): Promise<DexApiFetchResult> {
  const config = SLIPSTREAM_CONFIG[protocol];
  const errors: string[] = [];
  const pools: DexApiPool[] = [];
  const confirmedInvalidations: DexApiPricingOnlyInvalidation[] = [];
  try {
    const clPools = await fetchSugarPools(protocol, config, chainAddressToId, chainRpcs, signal);
    const activeClPools: SugarPool[] = [];
    for (const pool of clPools) {
      const tickSpacing = Number(pool.type);
      if (!Number.isInteger(tickSpacing) || tickSpacing <= 0 || tickSpacing > 8_388_607) continue;
      if ((pool.reserve0 === 0n && pool.reserve1 === 0n) || pool.sqrt_ratio === 0n) {
        const lp = canonicalEvmAddress(pool.lp);
        const t0 = canonicalEvmAddress(pool.token0);
        const t1 = canonicalEvmAddress(pool.token1);
        if (lp && t0 && t1 && t0 !== t1) {
          confirmedInvalidations.push({ source: protocol, chain: config.chain, poolAddress: lp, tokenAddresses: [t0, t1] });
        }
        continue;
      }
      activeClPools.push(pool);
    }
    const tokenAddresses = Array.from(new Set(
      activeClPools.flatMap((pool) => [normalizeAddress(pool.token0), normalizeAddress(pool.token1)]),
    ));
    const tokenMap = await fetchSugarTokens(config.chain, config.sugarAddress, tokenAddresses, chainRpcs, signal);

    for (const pool of activeClPools) {
      const tickSpacing = Number(pool.type);
      const token0 = tokenMap.get(normalizeAddress(pool.token0));
      const token1 = tokenMap.get(normalizeAddress(pool.token1));
      if (!token0 || !token1) continue;

      const reserve0 = rawAmountToDecimal(pool.reserve0, token0.decimals);
      const reserve1 = rawAmountToDecimal(pool.reserve1, token1.decimals);
      if (!Number.isFinite(reserve0) || !Number.isFinite(reserve1) || reserve0 <= 0 || reserve1 <= 0) continue;

      const stable0 = resolveTrackedStablecoinId(
        { chain: config.chain, address: token0.token_address, symbol: token0.symbol },
        { chainAddressToId, symbolToChainScopedIds },
      );
      const stable1 = resolveTrackedStablecoinId(
        { chain: config.chain, address: token1.token_address, symbol: token1.symbol },
        { chainAddressToId, symbolToChainScopedIds },
      );

      let token0PriceUsd = stable0.status === "matched" && stable0.stablecoinId
        ? trackedStablecoinPrices.get(stable0.stablecoinId) ?? null
        : null;
      let token1PriceUsd = stable1.status === "matched" && stable1.stablecoinId
        ? trackedStablecoinPrices.get(stable1.stablecoinId) ?? null
        : null;

      // v5.5: derive spot price from on-chain sqrt_ratio (Q64.96), not reserve ratio.
      // Concentrated-liquidity pools distribute reserves across ticks; reserve1/reserve0
      // equals spot price only at full-range or perfectly balanced positions.
      const spotPriceToken1InToken0 =
        pool.sqrt_ratio > 0n
          ? sqrtRatioToSpotPrice(pool.sqrt_ratio, token0.decimals, token1.decimals)
          : null;
      const finalSpotPrice =
        spotPriceToken1InToken0 != null &&
        Number.isFinite(spotPriceToken1InToken0) &&
        spotPriceToken1InToken0 > 0
          ? spotPriceToken1InToken0
          : null;

      // Missing-side price derivation uses spot price, not reserve ratio.
      // 1 token0 = spotPrice token1 → USD(token0) = spotPrice * USD(token1)
      if ((token0PriceUsd == null || token0PriceUsd <= 0) && token1PriceUsd != null && token1PriceUsd > 0) {
        token0PriceUsd = finalSpotPrice != null ? finalSpotPrice * token1PriceUsd : null;
      }
      // 1 token1 = 1/spotPrice token0 → USD(token1) = USD(token0) / spotPrice
      if ((token1PriceUsd == null || token1PriceUsd <= 0) && token0PriceUsd != null && token0PriceUsd > 0) {
        token1PriceUsd =
          finalSpotPrice != null && finalSpotPrice > 0 ? token0PriceUsd / finalSpotPrice : null;
      }

      // Drop pool entirely when one side has no tracked price and sqrt_ratio is unusable.
      // No reserve-ratio fallback derivation reaches downstream consumers.
      if (token0PriceUsd == null || token1PriceUsd == null) continue;

      const tvlUsd = reserve0 * token0PriceUsd + reserve1 * token1PriceUsd;
      if (!Number.isFinite(tvlUsd) || tvlUsd <= 0) continue;

      const feeBps = getSlipstreamPoolFeeBps(pool.pool_fee);
      if (feeBps == null) {
        logWorkerEventArgs("handler", "warn",
          `[fetch-slipstream] ${protocol} pool ${pool.lp}: unexpected pool_fee ${pool.pool_fee}`,
        );
      }
      // An undecodable fee stays null: `DexApiPool.feeRate` is nullable, so the
      // row carries the neutral bucket instead of a fabricated tier.
      pools.push({
        source: protocol,
        chain: config.chain,
        poolAddress: pool.lp,
        poolType: classifyClPoolType(protocol, feeBps),
        tokens: [
          {
            address: token0.token_address,
            symbol: token0.symbol,
            decimals: token0.decimals,
            // A tracked side's USD value is a reference, not an observation of
            // this pool; leave it unset so price evidence comes from the spot
            // price and the other side's reference.
            priceUsd: stable0.status === "matched" ? undefined : token0PriceUsd,
          },
          {
            address: token1.token_address,
            symbol: token1.symbol,
            decimals: token1.decimals,
            priceUsd: stable1.status === "matched" ? undefined : token1PriceUsd,
          },
        ],
        price: finalSpotPrice,
        tvlUsd,
        // Sugar v2 exposes reserves and pool price but not trailing volume, so
        // the reading is absent (null), never a measured no-volume zero.
        volume24hUsd: null,
        feeRate: normalizeFeeRateFromBps(feeBps),
        tickSpacing,
        balances: [reserve0, reserve1],
      });
    }

  } catch (error) {
    if (signal?.aborted) throw error;
    const message = toErrorMessage(error);
    errors.push(message);
    logWorkerEventArgs("handler", "warn", "[fetch-slipstream]", protocol, message);
  }
  const warnings: string[] = [];
  if (db) {
    const recovery = await recoverSlipstreamPoolsFromStaging({
      db,
      protocol,
      chainAddressToId,
      trackedStablecoinPrices,
      signal,
      chainRpcs,
    });
    if (!recovery.ok) {
      warnings.push(recovery.error);
      logWorkerEventArgs("handler", "warn", "[fetch-slipstream]", protocol, recovery.error);
    } else {
      const sugarByAddress = new Map(pools.map((pool) => [pool.poolAddress.toLowerCase(), pool]));
      const supersededAddresses = new Set<string>([
        ...recovery.pools.map((pool) => pool.poolAddress.toLowerCase()),
        ...recovery.confirmedInvalidations.map((invalidation) => invalidation.poolAddress.toLowerCase()),
      ]);
      // Confirmed pinned recovery supersedes unpinned Sugar state in either direction,
      // while retaining Sugar's live fee tier and ERC-20 symbols when both observe the same pool.
      for (let i = pools.length - 1; i >= 0; i--) {
        if (supersededAddresses.has(pools[i]!.poolAddress.toLowerCase())) pools.splice(i, 1);
      }
      for (const pinned of recovery.pools) {
        const sugar = sugarByAddress.get(pinned.poolAddress.toLowerCase());
        const sugarTokensByAddress = sugar
          ? new Map(sugar.tokens.map((token) => [normalizeAddress(token.address), token]))
          : null;
        const sameTokens = sugarTokensByAddress != null &&
          pinned.tokens.length === sugar!.tokens.length &&
          pinned.tokens.every((token) => sugarTokensByAddress.has(normalizeAddress(token.address)));
        pools.push(sugar && sameTokens ? {
          ...pinned,
          poolType: sugar.poolType,
          feeRate: sugar.feeRate,
          tokens: pinned.tokens.map((token) => {
            const sugarToken = sugarTokensByAddress.get(normalizeAddress(token.address));
            return sugarToken ? { ...token, symbol: sugarToken.symbol } : token;
          }),
        } : pinned);
      }
      for (let i = confirmedInvalidations.length - 1; i >= 0; i--) {
        if (supersededAddresses.has(confirmedInvalidations[i]!.poolAddress.toLowerCase())) confirmedInvalidations.splice(i, 1);
      }
      confirmedInvalidations.push(...recovery.confirmedInvalidations);
      if (recovery.pools.length > 0) {
        logWorkerEvent({
          scope: "lib",
          level: "info",
          event: "slipstream-staged-pools-recovered",
          job: "sync-dex-liquidity",
          message: "Recovered staged Slipstream pools through exact on-chain verification",
          metadata: { protocol, recoveredPoolCount: recovery.pools.length },
        });
      }
    }
  }
  if (pools.length > 0) logWorkerEventArgs("handler", "info", `[fetch-slipstream] ${protocol} fetched ${pools.length} pools`);
  return makeDexApiFetchResult(pools, {
    ok: pools.length > 0 || errors.length === 0,
    degraded: errors.length > 0,
    errors,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(confirmedInvalidations.length > 0 ? { confirmedPricingOnlyInvalidations: confirmedInvalidations } : {}),
  });
}
