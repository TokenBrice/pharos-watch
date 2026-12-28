import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { DexApiFetchResult, DexApiPool, DexApiPricingOnlyInvalidation } from "../../lib/dex-api-types";
import { DIRECT_API_MAX_POOL_TVL_USD, DIRECT_API_POOL_MIN_TVL_USD, makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { loadStagedPoolRecoveryRows } from "./staged-pool-recovery";
import { captureQuoterV2Pools } from "./quoter-v2-pool-capture";

/** Bounded discovery recovery remains target-only and shadow on BSC. */
export async function fetchUniswapV3BscShadowPools(input: {
  db: D1Database;
  chainAddressToId: Map<string, string>;
  trackedStablecoinPrices: Map<string, number>;
  signal?: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
}): Promise<DexApiFetchResult> {
  try {
    const rows = await loadStagedPoolRecoveryRows(input.db, { chain: "bsc", dexId: "uniswap-bsc" });
    const candidateTokens = new Map<`0x${string}`, readonly [string, string]>();
    const candidates = rows.flatMap((row) => {
      const poolAddress = canonicalEvmAddress(row.pool_id.startsWith("bsc:") ? row.pool_id.slice(4) : null);
      const token0 = canonicalEvmAddress(row.base_token);
      const token1 = canonicalEvmAddress(row.quote_token);
      if (!poolAddress || !token0 || !token1 || token0 === token1) return [];
      candidateTokens.set(poolAddress, [token0, token1]);
      return [{ poolAddress, expectedTokens: new Set([token0, token1]) }];
    });
    const result = await captureQuoterV2Pools({ ...input, candidates, chain: "bsc", adapterProfileId: "uniswap-v3-quoter-v2" });
    const confirmedPricingOnlyInvalidations: DexApiPricingOnlyInvalidation[] = [];
    for (const address of result.disqualifiedAddresses ?? []) {
      const tokenAddresses = candidateTokens.get(address);
      if (tokenAddresses) {
        confirmedPricingOnlyInvalidations.push({ source: "uniswap-v3-shadow", chain: "bsc", poolAddress: address, tokenAddresses });
      }
    }
    const pools: DexApiPool[] = [];
    for (const pool of result.pools) {
      if (pool.tvlUsd >= DIRECT_API_POOL_MIN_TVL_USD && pool.tvlUsd <= DIRECT_API_MAX_POOL_TVL_USD) {
        pools.push(pool);
      } else if (Number.isFinite(pool.tvlUsd) && pool.tvlUsd < DIRECT_API_POOL_MIN_TVL_USD && pool.tokens.length === 2) {
        const poolAddress = canonicalEvmAddress(pool.poolAddress);
        const t0 = canonicalEvmAddress(pool.tokens[0]!.address);
        const t1 = canonicalEvmAddress(pool.tokens[1]!.address);
        if (poolAddress && t0 && t1 && t0 !== t1) {
          confirmedPricingOnlyInvalidations.push({ source: "uniswap-v3-shadow", chain: "bsc", poolAddress, tokenAddresses: [t0, t1] });
        }
      }
    }
    return {
      ...result,
      pools,
      ...(confirmedPricingOnlyInvalidations.length > 0 ? { confirmedPricingOnlyInvalidations } : {}),
    };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return makeDexApiFetchResult([], { ok: false, degraded: true, errors: [toErrorMessage(error)] });
  }
}
