/**
 * Multicall3 batching, block pinning / closing-block verification, and default
 * USD-scaled sellGuard helpers for Curve on-chain pricing.
 */

import type {
  CurveErc4626WrapperConfig,
  CurvePoolConfig,
  CurveSellGuardConfig,
} from "@shared/lib/curve-pool-configs";
import { canonicalizeDecimal } from "@shared/lib/protocol-api-sources/decimal";
import type { ChainRpcConfig } from "./chain-registry";
import { mapWithConcurrency } from "./concurrency";
import {
  fetchEvmBlockHeader,
  fetchEvmBlockNumber,
  fetchEvmMulticall3Aggregate3AtBlock,
  type EvmMulticall3Call,
  type EvmMulticall3Result,
} from "./evm-rpc";
import { DECIMALS_SELECTOR, encodeUint256, TOTAL_SUPPLY_SELECTOR } from "./evm-selectors";
import { logWorkerEventArgs } from "./structured-log";

export const CURVE_CHAIN_CONCURRENCY = 2;
const CURVE_MULTICALL_BATCH_SIZE = 24;
/** Wall clock from a chain's first pin read to its closing hash. Unlisted chains keep only the per-request limits. */
const CURVE_CHAIN_BUDGET_MS: Readonly<Partial<Record<string, number>>> = { arbitrum: 12_000 };

const CURVE_DEFAULT_MIN_SELL_DEPTH_USD = 25_000;
const CURVE_DEFAULT_MIN_INPUT_BALANCE_USD = 25_000;
const CURVE_DEFAULT_SMALL_SELL_USD = 1_000;
const CURVE_DEFAULT_IMPACT_SELL_USD = 10_000;

const CURVE_BALANCES_SELECTOR = "0x4903b0d1";
// get_dy(int128,int128,uint256) selector
const GET_DY_SELECTOR = "0x5e0d443f";
// get_dy(uint256,uint256,uint256) selector (Twocrypto and Tricrypto pools)
const GET_DY_UINT256_SELECTOR = "0x556d6e9f";
// get_dy_underlying(int128,int128,uint256) selector
const GET_DY_UNDERLYING_SELECTOR = "0x07211ef7";

// ERC-4626 trusted-wrapper selectors: asset(), convertToAssets(uint256), totalAssets()
const ERC4626_ASSET_SELECTOR = "0x38d52e0f";
const ERC4626_CONVERT_TO_ASSETS_SELECTOR = "0x07a2d13a";
const ERC4626_TOTAL_ASSETS_SELECTOR = "0x01e1d114";
const WRAPPER_CALL_COUNT = 5;

const HEX_UINT256_PREFIX_RE = /^0x[\da-f]{64}/i;

// get_dy floors its return value to whole output quanta. Size the buy quote so
// low-decimal outputs (e.g. 2-decimal GUSD) span at least 10_000 quanta.
const GET_DY_MIN_OUTPUT_QUANTA = 10_000;

export interface PinnedCurveChainBlock {
  blockNumber: number;
  blockTimestamp: number;
  blockHash: `0x${string}`;
  rpcAffinity: { url?: string };
  /** Shared by every later read on a budgeted chain. */
  deadlineMs?: number;
}

export interface Pass1CallMeta {
  config: CurvePoolConfig;
  selector: string;
  buyIdx: number;
  quoteBalIdx?: number;
  inputBalIdx?: number;
  /** First of the five consecutive ERC-4626 wrapper reads. */
  wrapperIdx?: number;
}

/** Exact quote tokens per target token from the raw buy quote. Internal only: never serialize. */
export interface CurveBuyRatio {
  numerator: bigint;
  denominator: bigint;
}

/** Preserve the exact decimal input when comparing a configured limit or USD price with base units. */
export function curveDecimal(value: number | string) {
  const [whole, fraction = ""] = canonicalizeDecimal(String(value)).split(".");
  return { units: BigInt(whole + fraction), scale: 10n ** BigInt(fraction.length) };
}

export interface CurveWrapperRate {
  assetsPerShare: number;
  /** Decoded `convertToAssets(1 share)` in underlying base units. */
  assetsRaw: bigint;
}

export interface Pass1RouteReading {
  config: CurvePoolConfig;
  selector: string;
  buyPrice: number;
  buyRatio: CurveBuyRatio;
  quoteBalanceRaw?: bigint;
  inputBalanceRaw?: bigint;
  /** Underlying assets per share. Null means the wrapper check failed and the route must be withheld. */
  wrapperRate?: CurveWrapperRate | null;
}

export function buildPass1ChainCalls(chainConfigs: readonly CurvePoolConfig[]): {
  calls: EvmMulticall3Call[];
  callMeta: Pass1CallMeta[];
} {
  const calls: EvmMulticall3Call[] = [];
  const callMeta: Pass1CallMeta[] = [];
  for (let i = 0; i < chainConfigs.length; i++) {
    const config = chainConfigs[i]!;
    const selector = getDySelector(config);
    const buyDx = getDyQuoteAmount(config);
    const buyIdx = calls.length;
    calls.push({
      label: `${i}:buy:${config.stablecoinId}`,
      target: config.poolAddress,
      callData: encodeGetDy(selector, config.inputIndex, config.outputIndex, buyDx),
      allowFailure: true,
    });
    if (!config.useUnderlying) {
      const quoteBalIdx = calls.length;
      calls.push({
        label: `${i}:quoteBal:${config.stablecoinId}`,
        target: config.poolAddress,
        callData: encodeBalances(config.inputIndex),
        allowFailure: true,
      });
      const inputBalIdx = calls.length;
      calls.push({
        label: `${i}:inputBal:${config.stablecoinId}`,
        target: config.poolAddress,
        callData: encodeBalances(config.outputIndex),
        allowFailure: true,
      });
      callMeta.push({ config, selector, buyIdx, quoteBalIdx, inputBalIdx });
    } else {
      callMeta.push({ config, selector, buyIdx });
    }
    const wrapper = config.hop?.wrapper;
    if (wrapper) {
      callMeta[callMeta.length - 1]!.wrapperIdx = calls.length;
      for (const callData of encodeWrapperReads(wrapper)) {
        calls.push({
          label: `${i}:wrapper:${config.stablecoinId}`,
          target: wrapper.vaultAddress,
          callData,
          allowFailure: true,
        });
      }
    }
  }
  return { calls, callMeta };
}

export function decodePass1ChainReadings(
  callMeta: readonly Pass1CallMeta[],
  results: readonly EvmMulticall3Result[],
  maxValidPriceUsd: number,
): Pass1RouteReading[] {
  const decoded: Pass1RouteReading[] = [];
  for (const meta of callMeta) {
    const buyRes = results[meta.buyIdx]!;
    const buyOutRaw = buyRes.success ? parseFirstUint256Word(buyRes.returnData) : null;
    if (buyOutRaw == null || buyOutRaw <= 0n) continue;
    const buyDx = getDyQuoteAmount(meta.config);
    const outputFloat = Number(buyOutRaw) / 10 ** meta.config.outputDecimals;
    const inputFloat = Number(buyDx) / 10 ** meta.config.inputDecimals;
    const buyPrice = inputFloat / outputFloat;
    if (!Number.isFinite(buyPrice) || buyPrice <= 0 || buyPrice >= maxValidPriceUsd) continue;

    const buyRatio: CurveBuyRatio = {
      numerator: buyDx * 10n ** BigInt(meta.config.outputDecimals),
      denominator: buyOutRaw * 10n ** BigInt(meta.config.inputDecimals),
    };
    const reading: Pass1RouteReading = { config: meta.config, selector: meta.selector, buyPrice, buyRatio };
    if (meta.quoteBalIdx != null && meta.inputBalIdx != null) {
      const qRes = results[meta.quoteBalIdx]!;
      const iRes = results[meta.inputBalIdx]!;
      const qRaw = qRes.success ? parseFirstUint256Word(qRes.returnData) : null;
      const iRaw = iRes.success ? parseFirstUint256Word(iRes.returnData) : null;
      if (qRaw != null) reading.quoteBalanceRaw = qRaw;
      if (iRaw != null) reading.inputBalanceRaw = iRaw;
    }
    const wrapper = meta.config.hop?.wrapper;
    if (wrapper) {
      reading.wrapperRate = meta.wrapperIdx == null
        ? null
        : decodeWrapperRate(wrapper, results.slice(meta.wrapperIdx, meta.wrapperIdx + WRAPPER_CALL_COUNT));
    }
    decoded.push(reading);
  }
  return decoded;
}

function encodeWrapperReads(wrapper: CurveErc4626WrapperConfig): string[] {
  return [
    ERC4626_ASSET_SELECTOR,
    DECIMALS_SELECTOR,
    `${ERC4626_CONVERT_TO_ASSETS_SELECTOR}${encodeUint256(10n ** BigInt(wrapper.shareDecimals))}`,
    ERC4626_TOTAL_ASSETS_SELECTOR,
    TOTAL_SUPPLY_SELECTOR,
  ];
}

/** Verify the pinned vault identity and state, then return its bounded assets-per-share rate. */
function decodeWrapperRate(
  wrapper: CurveErc4626WrapperConfig,
  results: readonly EvmMulticall3Result[],
): CurveWrapperRate | null {
  const words = results.map((result) => result.success ? parseFirstUint256Word(result.returnData) : null);
  const [asset, decimals, assets, totalAssets, totalSupply] = words;
  if (asset == null || decimals == null || assets == null || !totalAssets || !totalSupply) return null;
  if (asset !== BigInt(wrapper.expectedUnderlyingAddress)) return null;
  if (decimals !== BigInt(wrapper.shareDecimals)) return null;
  if (!Number.isFinite(wrapper.minAssetsPerShare) || wrapper.minAssetsPerShare <= 0 || !Number.isFinite(wrapper.maxAssetsPerShare)) return null;
  const low = curveDecimal(wrapper.minAssetsPerShare);
  const high = curveDecimal(wrapper.maxAssetsPerShare);
  const scale = 10n ** BigInt(wrapper.underlyingDecimals);
  if (assets * low.scale < low.units * scale || assets * high.scale > high.units * scale) return null;
  return { assetsPerShare: Number(assets) / Number(scale), assetsRaw: assets };
}

function getDySelector(config: CurvePoolConfig): string {
  if (config.useUnderlying) return GET_DY_UNDERLYING_SELECTOR;
  return config.indexAbi === "uint256" ? GET_DY_UINT256_SELECTOR : GET_DY_SELECTOR;
}

function getDyQuoteAmount(config: CurvePoolConfig): bigint {
  const units = Math.max(1, Math.ceil(GET_DY_MIN_OUTPUT_QUANTA / 10 ** config.outputDecimals));
  return BigInt(units) * 10n ** BigInt(config.inputDecimals);
}

export function encodeGetDy(selector: string, i: number, j: number, dx: bigint): string {
  return `${selector}${encodeUint256(i)}${encodeUint256(j)}${encodeUint256(dx)}`;
}

function encodeBalances(index: number): string {
  return `${CURVE_BALANCES_SELECTOR}${encodeUint256(index)}`;
}

/**
 * Decode the first full 32-byte ABI word from an eth_call / Multicall3 return payload.
 * Requires at least 32 full bytes (`0x` + 64 hex chars) before `BigInt`, while safely
 * truncating oversized Vyper memory tails to the leading uint256 word.
 */
export function parseFirstUint256Word(hex: string | null | undefined): bigint | null {
  if (typeof hex !== "string" || !HEX_UINT256_PREFIX_RE.test(hex)) return null;
  return BigInt(hex.slice(0, 66));
}

/**
 * Convert a positive decimal token quantity to raw integer quanta without
 * floating-point overflow on 18-decimal tokens or `BigInt` throws on fractional
 * gold/high-value token amounts (e.g. 0.276 XAUt).
 */
export function scaleTokensToRaw(tokens: number, decimals: number): bigint | null {
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isInteger(decimals) || decimals < 0) return null;
  if (Number.isInteger(tokens) && tokens <= Number.MAX_SAFE_INTEGER) {
    return BigInt(tokens) * 10n ** BigInt(decimals);
  }
  const precision = Math.min(decimals, 6);
  const scaled = Math.round(tokens * 10 ** precision);
  if (!Number.isFinite(scaled) || scaled <= 0) return null;
  const remaining = decimals - precision;
  return BigInt(scaled) * 10n ** BigInt(remaining);
}

export function meetsTokenFloor(rawAmount: bigint, decimals: number, minTokens: number): boolean {
  if (!Number.isFinite(minTokens) || minTokens < 0) return false;
  if (Number.isInteger(minTokens) && minTokens <= Number.MAX_SAFE_INTEGER) {
    return rawAmount >= BigInt(minTokens) * 10n ** BigInt(decimals);
  }
  return Number(rawAmount) / 10 ** decimals >= minTokens;
}

/**
 * Resolve the effective sellGuard for a non-metapool route. Explicit per-route
 * configs are honored as authored; otherwise the mandatory default scales the
 * $25K exit-depth/input-balance floors and $1K/$10K sell probes by live USD value.
 */
export function resolveEffectiveSellGuard(
  config: CurvePoolConfig,
  buyPrice: number,
  quoteUsdPrice: number,
): CurveSellGuardConfig | null {
  if (config.sellGuard) return config.sellGuard;
  const targetUsdPrice = buyPrice * quoteUsdPrice;
  if (!Number.isFinite(quoteUsdPrice) || quoteUsdPrice <= 0 || !Number.isFinite(targetUsdPrice) || targetUsdPrice <= 0) {
    return null;
  }
  return {
    minSellDepthQuoteTokens: CURVE_DEFAULT_MIN_SELL_DEPTH_USD / quoteUsdPrice,
    minSellInputBalanceTokens: CURVE_DEFAULT_MIN_INPUT_BALANCE_USD / targetUsdPrice,
    smallQuoteTokens: CURVE_DEFAULT_SMALL_SELL_USD / targetUsdPrice,
    impactQuoteTokens: CURVE_DEFAULT_IMPACT_SELL_USD / targetUsdPrice,
  };
}

/** Rejects any read that settles at or after the chain deadline, even when it returned data. */
function budgetFailure(chain: string, deadlineMs: number | undefined): { ok: false; reason: string } | null {
  return deadlineMs != null && Date.now() >= deadlineMs
    ? { ok: false, reason: `Curve reads exceeded the ${CURVE_CHAIN_BUDGET_MS[chain]}ms budget on ${chain}` }
    : null;
}

export async function openPinnedChainBlocks(
  chains: readonly string[],
  maxAgeSec: number,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
): Promise<{
  blockByChain: Map<string, PinnedCurveChainBlock>;
  unavailableChains: Record<string, string>;
}> {
  const blockByChain = new Map<string, PinnedCurveChainBlock>();
  const unavailableChains: Record<string, string> = {};

  type ChainPinResult =
    | { chain: string; ok: true; block: PinnedCurveChainBlock }
    | { chain: string; ok: false; reason: string };

  const settled = await mapWithConcurrency<string, ChainPinResult>(
    chains,
    CURVE_CHAIN_CONCURRENCY,
    async (chain) => {
      const rpcAffinity: { url?: string } = {};
      const budgetMs = CURVE_CHAIN_BUDGET_MS[chain];
      const deadlineMs = budgetMs == null ? undefined : Date.now() + budgetMs;
      try {
        const blockNumber = await fetchEvmBlockNumber(chain, { chainRpcs, signal, rpcAffinity, deadlineMs });
        const lateNumber = budgetFailure(chain, deadlineMs);
        if (lateNumber) return { chain, ...lateNumber };
        if (blockNumber == null) {
          return { chain, ok: false, reason: `eth_blockNumber unavailable for ${chain}` };
        }
        const header = await fetchEvmBlockHeader(chain, blockNumber, { chainRpcs, signal, rpcAffinity, deadlineMs });
        const lateHeader = budgetFailure(chain, deadlineMs);
        if (lateHeader) return { chain, ...lateHeader };
        if (!header) {
          return { chain, ok: false, reason: `eth_getBlockByNumber header unavailable for ${chain}` };
        }
        const blockAgeSec = Math.floor(Date.now() / 1000) - header.timestamp;
        if (blockAgeSec < 0 || blockAgeSec > maxAgeSec) {
          return {
            chain,
            ok: false,
            reason: `block outside freshness budget on ${chain}: age ${blockAgeSec}s, budget ${maxAgeSec}s`,
          };
        }
        return {
          chain,
          ok: true,
          block: {
            blockNumber: header.number,
            blockTimestamp: header.timestamp,
            blockHash: header.hash,
            rpcAffinity,
            deadlineMs,
          },
        };
      } catch (err) {
        if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
        return { chain, ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  for (const item of settled) {
    if (item.ok) {
      blockByChain.set(item.chain, item.block);
    } else {
      unavailableChains[item.chain] = item.reason;
      logWorkerEventArgs("lib", "warn", `[curve-onchain] skipping ${item.chain}: ${item.reason}`);
    }
  }

  return { blockByChain, unavailableChains };
}

export async function runChainMulticall(
  chain: string,
  block: PinnedCurveChainBlock,
  calls: readonly EvmMulticall3Call[],
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
): Promise<{ ok: true; results: EvmMulticall3Result[] } | { ok: false; reason: string }> {
  if (calls.length === 0) return { ok: true, results: [] };
  try {
    const results = await fetchEvmMulticall3Aggregate3AtBlock(chain, calls, block.blockNumber, {
      signal,
      chainRpcs,
      rpcAffinity: block.rpcAffinity,
      deadlineMs: block.deadlineMs,
      multicallBatchSize: CURVE_MULTICALL_BATCH_SIZE,
    });
    const late = budgetFailure(chain, block.deadlineMs);
    if (late) return late;
    if (!results || results.length !== calls.length) {
      return { ok: false, reason: `Multicall3 aggregate3 unavailable on ${chain} at block ${block.blockNumber}` };
    }
    return { ok: true, results };
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function verifyClosingChainBlock(
  chain: string,
  block: PinnedCurveChainBlock,
  signal?: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const closingHeader = await fetchEvmBlockHeader(chain, block.blockNumber, {
      chainRpcs,
      signal,
      rpcAffinity: block.rpcAffinity,
      deadlineMs: block.deadlineMs,
    });
    const late = budgetFailure(chain, block.deadlineMs);
    if (late) return late;
    if (!closingHeader) {
      return { ok: false, reason: `closing block header unavailable on ${chain} at block ${block.blockNumber}` };
    }
    if (closingHeader.number !== block.blockNumber || closingHeader.hash !== block.blockHash) {
      return {
        ok: false,
        reason: `closing block hash mismatch on ${chain} at block ${block.blockNumber} (reorg detected)`,
      };
    }
    return { ok: true };
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
