import { indexFluidDefiLlamaAliases, indexFluidSwapStatuses, type FluidSwapStatusIndex } from "./fluid-swap-status";
import {
  DEFILLAMA_POOL_IDENTITIES_MAX_RESPONSE_BYTES,
  DEFILLAMA_POOL_IDENTITIES_TIMEOUT_MS,
  defiLlamaPoolEnrichedUrl,
  parseDefiLlamaEnrichedPoolPayload,
} from "./defillama-v4-identity";
import { mapWithConcurrency } from "../../lib/concurrency";
import { passesRawTokenVolumeSourcePreflight } from "./pool-volume-sanity";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { readRecord } from "@shared/lib/type-guards";
import { canonicalExitRouteAssetKey } from "@shared/types/exit-route-identity";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { toErrorMessage } from "@shared/lib/error-utils";
import type { DexApiFetchResult, DexApiPool, FluidPoolTokenMeta } from "../../lib/dex-api-types";
import { DIRECT_API_POOL_MIN_TVL_USD, makeDexApiFetchResult } from "../../lib/dex-api-pool-shaping";
import { USER_AGENT } from "../../lib/constants";
import { fetchEvmCallHexAtBlock } from "../../lib/evm-rpc";
import { buildChainRpcs, type ChainRpcConfig } from "../../lib/chain-registry";
import { encodeAddress } from "../../lib/evm-selectors";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { rawAmountToDecimal } from "./staged-pool-recovery";
import { DIRECT_API_REQUEST_TIMEOUT_MS } from "./direct-api-policy";
import { rethrowIfAborted } from "../../lib/abort";
import { isResponseBodyTooLargeError } from "../../lib/response-body";
import { parseStrictFiniteDecimal } from "./direct-api-json";
import type { LiquidityFallbackCounters } from "./types";

const FLUID_API_BASE = "https://api.fluid.instadapp.io/v2";
/**
 * Hard per-response byte cap for one chain's ticker list.
 *
 * Measured 2026-09-23 against the live endpoint (see
 * `docs/worker-and-api-limits.md#response-body-limits`): the largest chain body
 * was 15 KB for 34 tickers (ethereum), and every other chain returned 1.7-6.7
 * KB. 256 KiB is ~17x the measured maximum, so it cannot touch a legitimate
 * ticker list while still rejecting a mis-served body before it is buffered and
 * parsed inside the isolate.
 */
const FLUID_MAX_RESPONSE_BYTES = 256 * 1024;

async function readFluidIndex(url: string, timeoutMs: number, retries: number, signal?: AbortSignal) {
  const checkedAtSec = Math.floor(Date.now() / 1000);
  const result = await fetchJsonWithRetry<unknown>(url, {
    cache: "no-store", headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal,
  }, retries, { timeoutMs, maxResponseBytes: 512 * 1024, maxRetryDelayMs: FLUID_RETRY_DELAY_CAP_MS });
  if (!result?.response.ok) throw new Error("index unavailable");
  const serverDate = Date.parse(result.response.headers.get("date") ?? "");
  return {
    payload: result.body,
    checkedAtSec: Number.isFinite(serverDate) ? Math.min(checkedAtSec, Math.floor(serverDate / 1000)) : checkedAtSec,
  };
}

const FLUID_RESOLVER_CALL_GAS = "0x0F4240";
const FLUID_GET_COLLATERAL_RESERVES_SELECTOR = "0x957755e6";
const FLUID_GET_DEBT_RESERVES_SELECTOR = "0x55181f11";
const FLUID_GET_POOL_FEE_SELECTOR = "0x42fcc6fb";
const FLUID_RETRY_DELAY_CAP_MS = 5_000;
const FLUID_MAX_ENRICHED_POOLS_PER_CHAIN = 5;

/**
 * The ticker endpoint does not expose USD volume; it exposes each side in
 * token units. For the large-pool anti-poisoning guard, a raw side volume at
 * least as large as the USD floor is the only source-side evidence available
 * before token references are loaded by the scoring stage. Smaller pools use
 * the existing TVL floor and are not subject to that guard. An absent
 * side-volume reading (a malformed side) is unmeasured, not a zero, so it
 * cannot clear the guard either — only measured sides can.
 */
function shouldEnrichFluidPool(pool: DexApiPool): boolean {
  return passesRawTokenVolumeSourcePreflight(pool.tvlUsd, pool.tokenVolumes24h);
}

/** Fluid API chain IDs mapped to our internal chain keys */
const FLUID_CHAINS: Record<string, number> = {
  ethereum: 1,
  arbitrum: 42161,
  base: 8453,
  polygon: 137,
  bsc: 56,
  plasma: 9745,
};

/** Official Fluid DexReservesResolver deployments from instadapp/fluid-deployments. */
const FLUID_RESOLVER_BY_CHAIN: Partial<Record<keyof typeof FLUID_CHAINS, string>> = {
  ethereum: "0xC93876C0EEd99645DD53937b25433e311881A27C",
  arbitrum: "0x666A400b8cDA0Dc9b59D61706B0F982dDdAF2d98",
  base: "0x41E6055a282F8b7Abdb8D22Bcd85c2A0eE22e38A",
  polygon: "0x18DeDd1cF3Af3537D4e726D2Aa81004D65DA8581",
};

interface FluidTicker {
  ticker_id: string;
  base_currency: string;
  target_currency: string;
  last_price: string;
  base_volume: string;
  target_volume: string;
  pool_id: string;
  liquidity_in_usd: string;
}

const INVALID_FLUID_POOL_ID_LOG_LIMIT = 80;

function isEvmAddress(value: unknown): value is string {
  return canonicalEvmAddress(value) !== null;
}

function formatInvalidFluidPoolId(value: unknown): string {
  if (typeof value !== "string") return String(value);
  return value.length > INVALID_FLUID_POOL_ID_LOG_LIMIT
    ? `${value.slice(0, INVALID_FLUID_POOL_ID_LOG_LIMIT)}…(${value.length} chars)`
    : value;
}

function encodeFluidAddressCall(selector: string, address: string): string {
  return `${selector}${encodeAddress(address)}`;
}

function decodeUint256Words(resultHex: `0x${string}` | null, expectedWords: number): bigint[] | null {
  if (!resultHex) return null;
  const body = resultHex.slice(2);
  if (body.length < expectedWords * 64) return null;

  const words: bigint[] = [];
  for (let i = 0; i < expectedWords; i++) {
    words.push(BigInt(`0x${body.slice(i * 64, (i + 1) * 64)}`));
  }
  return words;
}

async function enrichFluidPool(
  chain: keyof typeof FLUID_CHAINS,
  pool: DexApiPool,
  chainRpcs: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
): Promise<void> {
  const resolver = FLUID_RESOLVER_BY_CHAIN[chain];
  if (!resolver || pool.tvlUsd < DIRECT_API_POOL_MIN_TVL_USD) return;

  const [collateralReservesResult, debtReservesResult, feeResult] = await Promise.allSettled([
    fetchEvmCallHexAtBlock(
      chain,
      resolver,
      encodeFluidAddressCall(FLUID_GET_COLLATERAL_RESERVES_SELECTOR, pool.poolAddress),
      "latest",
      { signal, gas: FLUID_RESOLVER_CALL_GAS, timeoutMs: DIRECT_API_REQUEST_TIMEOUT_MS, chainRpcs },
    ),
    fetchEvmCallHexAtBlock(
      chain,
      resolver,
      encodeFluidAddressCall(FLUID_GET_DEBT_RESERVES_SELECTOR, pool.poolAddress),
      "latest",
      { signal, gas: FLUID_RESOLVER_CALL_GAS, timeoutMs: DIRECT_API_REQUEST_TIMEOUT_MS, chainRpcs },
    ),
    fetchEvmCallHexAtBlock(
      chain,
      resolver,
      encodeFluidAddressCall(FLUID_GET_POOL_FEE_SELECTOR, pool.poolAddress),
      "latest",
      { signal, gas: FLUID_RESOLVER_CALL_GAS, timeoutMs: DIRECT_API_REQUEST_TIMEOUT_MS, chainRpcs },
    ),
  ]);

  const collateralReserves = collateralReservesResult.status === "fulfilled"
    ? decodeUint256Words(collateralReservesResult.value, 4)
    : null;
  const debtReserves = debtReservesResult.status === "fulfilled"
    ? decodeUint256Words(debtReservesResult.value, 6)
    : null;
  const feeWords = feeResult.status === "fulfilled"
    ? decodeUint256Words(feeResult.value, 1)
    : null;

  const fee = feeWords?.[0] ?? 0n;
  if (fee > 0n) {
    // Fluid fee encoding uses 1% = 10_000, so divide by 1_000_000 for decimal form.
    pool.feeRate = Number(fee) / 1_000_000;
  }

  // Both independently decoded halves are required, including observed zero halves.
  if (!collateralReserves || !debtReserves) {
    const missing = !collateralReserves && !debtReserves ? "collateral and debt"
      : !collateralReserves ? "collateral" : "debt";
    throw new Error(`${missing} reserves unavailable`);
  }
  const token0Balance = collateralReserves[0] + debtReserves[2];
  const token1Balance = collateralReserves[1] + debtReserves[3];
  const token0Decimals = pool.tokens[0]?.decimals ?? 0;
  const token1Decimals = pool.tokens[1]?.decimals ?? 0;
  if (Number.isFinite(token0Decimals) && token0Decimals > 0 && Number.isFinite(token1Decimals) && token1Decimals > 0) {
    pool.balances = [
      rawAmountToDecimal(token0Balance, token0Decimals),
      rawAmountToDecimal(token1Balance, token1Decimals),
    ];
    pool.balancesNormalized = true;
  } else {
    pool.balances = [Number(token0Balance), Number(token1Balance)];
    pool.balancesNormalized = false;
  }
}

function indexFluidPoolTokenMeta(
  index: Map<string, FluidPoolTokenMeta>,
  chain: string,
  payload: unknown,
): void {
  if (!Array.isArray(payload)) return;
  for (const item of payload as unknown[]) {
    const row = readRecord(item);
    const poolAddress = canonicalEvmAddress(row?.address, { allowZero: false });
    const token0Address = canonicalEvmAddress(row?.token0Address, { allowZero: false });
    const token1Address = canonicalEvmAddress(row?.token1Address, { allowZero: false });
    const token0 = readRecord(row?.token0);
    const token1 = readRecord(row?.token1);
    const token0Symbol = typeof token0?.symbol === "string" ? token0.symbol.trim() : "";
    const token1Symbol = typeof token1?.symbol === "string" ? token1.symbol.trim() : "";
    const token0Decimals = typeof token0?.decimals === "number" ? token0.decimals : Number.NaN;
    const token1Decimals = typeof token1?.decimals === "number" ? token1.decimals : Number.NaN;
    if (
      !poolAddress ||
      !token0Address ||
      !token1Address ||
      token0Address === token1Address ||
      !token0Symbol ||
      !token1Symbol ||
      !Number.isInteger(token0Decimals) ||
      token0Decimals <= 0 ||
      token0Decimals > 255 ||
      !Number.isInteger(token1Decimals) ||
      token1Decimals <= 0 ||
      token1Decimals > 255
    ) continue;
    index.set(canonicalExitRouteAssetKey(chain, poolAddress), {
      token0Address,
      token1Address,
      token0Symbol,
      token1Symbol,
      token0Decimals,
      token1Decimals,
    });
  }
}

const FLUID_ALIAS_FETCH_CONCURRENCY = 3;

export async function fetchFluidPools(
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
  fallbackCounters?: LiquidityFallbackCounters,
  defiLlamaFluidUuids?: readonly string[],
): Promise<DexApiFetchResult> {
  const results: DexApiPool[] = [];
  const fluidSwapStatuses: FluidSwapStatusIndex = new Map();
  const fluidTokenMetaByPool = new Map<string, FluidPoolTokenMeta>();
  const errors: string[] = [];
  const warnings: string[] = [];
  let successfulChains = 0;
  const resolvedChainRpcs = chainRpcs ?? buildChainRpcs();

  for (const [chain, chainId] of Object.entries(FLUID_CHAINS) as Array<[keyof typeof FLUID_CHAINS, number]>) {
    try {
      const state = await readFluidIndex(`${FLUID_API_BASE}/${chainId}/dexes`, 2_500, 1, signal);
      indexFluidSwapStatuses(fluidSwapStatuses, chain, state.payload, state.checkedAtSec);
      indexFluidPoolTokenMeta(fluidTokenMetaByPool, chain, state.payload);
    } catch (error) {
      rethrowIfAborted(error, signal);
      errors.push(`${chain} swap state: ${toErrorMessage(error)}`);
    }
    const url = `${FLUID_API_BASE}/${chainId}/dexes/stats/tickers`;
    try {
      const result = await fetchJsonWithRetry<unknown>(
        url,
        {
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          signal,
        },
        2,
        {
          timeoutMs: DIRECT_API_REQUEST_TIMEOUT_MS,
          maxRetryDelayMs: FLUID_RETRY_DELAY_CAP_MS,
          maxResponseBytes: FLUID_MAX_RESPONSE_BYTES,
          // Preserve the final thrown failure so an over-cap body fails this
          // chain with the source's own error instead of a generic no-response.
          throwOnFinalNetworkError: true,
        },
      );
      if (!result) {
        throw new Error(`${chain} request failed after retries`);
      }
      if (!result.response.ok) {
        throw new Error(`${chain} returned ${result.response.status}`);
      }
      const tickers = result.body;
      if (!Array.isArray(tickers)) {
        throw new Error(`${chain} returned non-array body`);
      }

      const pools = (tickers as FluidTicker[]).map((t): DexApiPool | null => {
        const tvlUsd = parseStrictFiniteDecimal(t.liquidity_in_usd) ?? Number.NaN;
        const price = parseStrictFiniteDecimal(t.last_price) ?? Number.NaN;
        const baseVol = parseStrictFiniteDecimal(t.base_volume) ?? Number.NaN;
        const targetVol = parseStrictFiniteDecimal(t.target_volume) ?? Number.NaN;
        if (!Number.isFinite(tvlUsd) || tvlUsd <= 0) return null;
        if (!isEvmAddress(t.pool_id)) {
          const warning = `${chain} pool_id ${formatInvalidFluidPoolId(t.pool_id)} skipped: invalid EVM address`;
          warnings.push(warning);
          return null;
        }

        const tokenVolumesObserved = Number.isFinite(baseVol) && baseVol >= 0 &&
          Number.isFinite(targetVol) && targetVol >= 0;
        if (fallbackCounters && !tokenVolumesObserved) {
          fallbackCounters.fluidVolumeUnmeasured++;
        }

        return {
          source: "fluid",
          chain,
          poolAddress: t.pool_id,
          poolType: "fluid-dex",
          tokens: [
            { address: t.base_currency, symbol: "", decimals: 0 },
            { address: t.target_currency, symbol: "", decimals: 0 },
          ],
          price: Number.isFinite(price) && price > 0 ? price : null,
          tvlUsd,
          // base_volume/target_volume are raw token-unit amounts; the downstream
          // derivePoolVolume24hUsd path computes USD volume from tokenVolumes24h. Do not
          // misinterpret them here as USD or double-count the two sides. A
          // malformed side leaves the pool's volume unobserved (null), never zero.
          volume24hUsd: null,
          feeRate: null,
          balances: null,
          tokenVolumes24h: tokenVolumesObserved ? [baseVol, targetVol] : null,
        };
      }).filter((p): p is DexApiPool => p !== null);
      successfulChains++;
      // The API is ordered inconsistently across chains. Rank by TVL before
      // spending resolver calls, then enrich only the retained/top-N candidates.
      // Pools that do not qualify remain in the result with their neutral fields
      // so scoring output and identity accounting are unchanged.
      const rankedPools = [...pools]
        .sort(
          (left, right) =>
            right.tvlUsd - left.tvlUsd ||
            left.poolAddress.localeCompare(right.poolAddress),
        )
        .slice(0, FLUID_MAX_ENRICHED_POOLS_PER_CHAIN);
      for (const pool of rankedPools) {
        if (!shouldEnrichFluidPool(pool)) continue;
        try {
          await enrichFluidPool(chain, pool, resolvedChainRpcs, signal);
        } catch (error) {
          rethrowIfAborted(error, signal);
          const reason = toErrorMessage(error);
          warnings.push(`${chain} pool ${pool.poolAddress} enrichment failed: ${reason}`);
          logWorkerEventArgs("handler", "warn", "[fetch-fluid] Pool enrichment failed:", reason);
        }
        if (fallbackCounters) {
          // Neutral defaults that survive enrichment stay in the scored pool graph.
          if (pool.feeRate == null) fallbackCounters.fluidFeeRateUnmeasured++;
          if (pool.balances == null) fallbackCounters.fluidBalancesUnmeasured++;
        }
      }
      results.push(...pools);
    } catch (error) {
      rethrowIfAborted(error, signal);
      const reason = isResponseBodyTooLargeError(error)
        ? `fluid ${chain} response body exceeded ${FLUID_MAX_RESPONSE_BYTES} bytes`
        : toErrorMessage(error);
      errors.push(reason);
      logWorkerEventArgs("handler", "warn", "[fetch-fluid] Chain fetch failed:", reason);
    }
  }

  // Primary DeFiLlama `fluid-dex` rows are attached to physical EVM pool
  // addresses in `fetch-primary.ts` via `poolsEnriched?pool=<uuid>` and
  // matched directly by `${chain}:${poolAddress}` in `attachFluidSwapStatuses`.
  // When a caller passes explicit unresolved Fluid UUIDs, resolve them through
  // the free single-pool `poolsEnriched` endpoint at Fluid's 3-wide ceiling.
  const aliasUuids = defiLlamaFluidUuids ? [...new Set(defiLlamaFluidUuids)] : [];
  if (fluidSwapStatuses.size > 0 && aliasUuids.length > 0) {
    try {
      const rows = await mapWithConcurrency(aliasUuids, FLUID_ALIAS_FETCH_CONCURRENCY, async (uuid) => {
        const res = await fetchJsonWithRetry<unknown>(
          defiLlamaPoolEnrichedUrl(uuid),
          { cache: "no-store", headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal },
          0,
          {
            timeoutMs: DEFILLAMA_POOL_IDENTITIES_TIMEOUT_MS,
            maxResponseBytes: DEFILLAMA_POOL_IDENTITIES_MAX_RESPONSE_BYTES,
            maxRetryDelayMs: FLUID_RETRY_DELAY_CAP_MS,
          },
        );
        if (!res?.response.ok) throw new Error(`pool ${uuid} unavailable`);
        const parsed = parseDefiLlamaEnrichedPoolPayload(res.body, uuid);
        if (!parsed.ok) throw new Error(`pool ${uuid} malformed`);
        return parsed.row;
      });
      indexFluidDefiLlamaAliases(fluidSwapStatuses, { data: rows.filter((row): row is Record<string, unknown> => row !== null) });
    } catch (error) {
      rethrowIfAborted(error, signal);
      errors.push(`Fluid DefiLlama aliases: ${toErrorMessage(error)}`);
    }
  }
  const result = makeDexApiFetchResult(results, {
    ok: successfulChains > 0,
    degraded: errors.length > 0,
    errors,
    warnings,
  });
  result.fluidSwapStatuses = fluidSwapStatuses;
  if (fluidTokenMetaByPool.size > 0) result.fluidTokenMetaByPool = fluidTokenMetaByPool;
  return result;
}
