import { decodeAbiParameters, encodeAbiParameters, parseAbiParameters, toFunctionSelector, decodeFunctionData, decodeFunctionResult, encodeFunctionData, parseAbi } from "viem/utils";

import {
  type DexMeasuredExecutionProfile,
  type DexMeasuredExecutionPoolBindingProof,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { EvmMulticall3Result } from "../../lib/evm-rpc";
import {
  type DexMeasuredExecutionRpcBudget,
  type DexMeasuredRawQuotePoint,
} from "./profiles";
import { getDexMeasuredExecutionDeployment, isMetaquoterProfile, isTickSpacingQuoterV2Profile } from "./registry";
import { canonicalEvmAddress, decodeAddressResult as decodeEvmAddressResult } from "./evm-codecs";
import { executeAdaptiveMulticall } from "./adaptive-multicall";
import { MAX_UINT256, usdToRawAmount } from "./fixed-point";
import {
  EVM_SINGLE_CALL_QUOTE_BATCH_SIZE as QUOTER_MULTICALL_BATCH_SIZE,
  EVM_SINGLE_CALL_QUOTE_GAS as QUOTER_MULTICALL_GAS,
  type EncodedEvmSingleCallQuoteRequest,
  type EvmSingleCallQuoteBatchInput,
  type EvmSingleCallQuoteOutcome,
  executeEvmSingleCallQuotes,
  createEvmQuotePlanMulticallExecutor,
  executeEvmQuotePlan,
  materializeEvmQuotePoint,
} from "./evm-quote-plan";

const QUOTER_V2_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const SLIPSTREAM_QUOTER_V2_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,int24 tickSpacing,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
// Aero Metaquoter: pool-addressed, three return words (no gas estimate).
const METAQUOTER_ABI = parseAbi([
  "function quoteExactInputSingleV3(address pool,address tokenIn,uint256 amountIn,uint160 sqrtPriceLimitX96) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed)",
]);
const V3_FACTORY_ABI = parseAbi([
  "function getPool(address tokenA,address tokenB,uint24 fee) view returns (address pool)",
]);
const SLIPSTREAM_FACTORY_ABI = parseAbi([
  "function getPool(address tokenA,address tokenB,int24 tickSpacing) view returns (address pool)",
]);
export type QuoterV2BatchOutcome = EvmSingleCallQuoteOutcome;



function hasAdapterParameter(target: DexMeasuredExecutionTarget): boolean {
  return isTickSpacingQuoterV2Profile(target.adapterProfileId) ? target.tickSpacing != null : target.feePips != null;
}

export function encodeQuoterV2ExactInputSingle(target: DexMeasuredExecutionTarget, amountInRaw: bigint): `0x${string}` {
  if (isMetaquoterProfile(target.adapterProfileId)) {
    const pool = targetPoolAddress(target);
    if (!pool) throw new Error(`Measured target ${target.targetId} has no pool address`);
    return encodeFunctionData({
      abi: METAQUOTER_ABI,
      functionName: "quoteExactInputSingleV3",
      args: [pool, target.tokenIn.address as `0x${string}`, amountInRaw, 0n],
    });
  }
  if (isTickSpacingQuoterV2Profile(target.adapterProfileId)) {
    if (target.tickSpacing == null) throw new Error(`Measured target ${target.targetId} has no tick spacing`);
    return encodeFunctionData({
      abi: SLIPSTREAM_QUOTER_V2_ABI,
      functionName: "quoteExactInputSingle",
      args: [
        {
          tokenIn: target.tokenIn.address as `0x${string}`,
          tokenOut: target.tokenOut.address as `0x${string}`,
          amountIn: amountInRaw,
          tickSpacing: target.tickSpacing,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
  }
  if (target.feePips == null) throw new Error(`Measured target ${target.targetId} has no fee pips`);
  return encodeFunctionData({
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactInputSingle",
    args: [
      {
        tokenIn: target.tokenIn.address as `0x${string}`,
        tokenOut: target.tokenOut.address as `0x${string}`,
        amountIn: amountInRaw,
        fee: target.feePips,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });
}

// Slipstream TickMath bounds; a zero price limit maps to the directional extreme.
const SLIPSTREAM_MIN_SQRT_RATIO = 4_295_128_739n;
const SLIPSTREAM_MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342n;

/**
 * The Metaquoter reports output without proving the full input was consumed.
 * A swap that stopped at the directional price extreme ran out of liquidity,
 * so its output is a partial fill, never full executable capacity.
 */
export function isMetaquoterPartialFill(tokenIn: string, tokenOut: string, sqrtPriceX96After: bigint): boolean {
  const zeroForOne = BigInt(tokenIn) < BigInt(tokenOut);
  return zeroForOne
    ? sqrtPriceX96After <= SLIPSTREAM_MIN_SQRT_RATIO + 1n
    : sqrtPriceX96After >= SLIPSTREAM_MAX_SQRT_RATIO - 1n;
}

/** Decodes either quoter result shape; the Metaquoter omits `gasEstimate`. */
function decodeQuoteResult(
  adapterProfileId: string,
  data: `0x${string}`,
): readonly [bigint, bigint, number, bigint | undefined] {
  if (isMetaquoterProfile(adapterProfileId)) {
    const [amountOut, sqrtPriceX96After, ticksCrossed] = decodeFunctionResult({
      abi: METAQUOTER_ABI,
      functionName: "quoteExactInputSingleV3",
      data,
    }) as readonly [bigint, bigint, number];
    return [amountOut, sqrtPriceX96After, ticksCrossed, undefined];
  }
  return decodeFunctionResult({
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactInputSingle",
    data,
  }) as readonly [bigint, bigint, number, bigint];
}

function decodePoint(request: Pick<EncodedEvmSingleCallQuoteRequest, "target" | "callData" | "amountInRaw">, result: EvmMulticall3Result): DexMeasuredRawQuotePoint | null {
  if (!result.success || result.returnData === "0x") return null;
  try {
    const [amountOutRaw, sqrtPriceX96After, initializedTicksCrossed, gasEstimate] =
      decodeQuoteResult(request.target.adapterProfileId, result.returnData);
    if (
      isMetaquoterProfile(request.target.adapterProfileId) &&
      isMetaquoterPartialFill(request.target.tokenIn.address, request.target.tokenOut.address, sqrtPriceX96After)
    ) return null;
    return materializeEvmQuotePoint({
      amountInRaw: request.amountInRaw,
      amountOutRaw,
      callData: request.callData,
      returnData: result.returnData,
      tokenIn: request.target.tokenIn,
      tokenOut: request.target.tokenOut,
      adapterMetadata: {
        sqrtPriceX96After: sqrtPriceX96After.toString(),
        initializedTicksCrossed: Number(initializedTicksCrossed),
        ...(gasEstimate != null ? { gasEstimate: gasEstimate.toString() } : {}),
      },
    });
  } catch {
    return null;
  }
}

const quoterMulticallExecutor = createEvmQuotePlanMulticallExecutor({
  gas: QUOTER_MULTICALL_GAS,
  maxBatchSize: QUOTER_MULTICALL_BATCH_SIZE,
  splitOnExecutionBudgetError: true,
});

export async function quoteQuoterV2Requests(input: EvmSingleCallQuoteBatchInput): Promise<QuoterV2BatchOutcome[]> {
  return executeEvmSingleCallQuotes(input, {
    maxRawAmount: MAX_UINT256,
    isValidTarget: hasAdapterParameter,
    encodeCall: encodeQuoterV2ExactInputSingle,
    decodePoint,
    executeMulticall: quoterMulticallExecutor,
    retryFailedCallsIndividually: true,
    emptyRevert: "zero-output",
  });
}

function targetPoolAddress(target: Pick<DexMeasuredExecutionTarget, "chain" | "poolId">): `0x${string}` | null {
  const normalized = target.poolId.trim().toLowerCase();
  const direct = canonicalEvmAddress(normalized);
  if (direct) return direct;
  const prefix = `${target.chain.trim().toLowerCase()}:`;
  return normalized.startsWith(prefix) ? canonicalEvmAddress(normalized.slice(prefix.length)) : null;
}

export function encodeV3FactoryGetPool(target: DexMeasuredExecutionTarget): `0x${string}` {
  if (isTickSpacingQuoterV2Profile(target.adapterProfileId)) {
    if (target.tickSpacing == null) throw new Error(`Measured target ${target.targetId} has no tick spacing`);
    return encodeFunctionData({
      abi: SLIPSTREAM_FACTORY_ABI,
      functionName: "getPool",
      args: [target.tokenIn.address as `0x${string}`, target.tokenOut.address as `0x${string}`, target.tickSpacing],
    });
  }
  if (target.feePips == null) throw new Error(`Measured target ${target.targetId} has no fee pips`);
  return encodeFunctionData({
    abi: V3_FACTORY_ABI,
    functionName: "getPool",
    args: [target.tokenIn.address as `0x${string}`, target.tokenOut.address as `0x${string}`, target.feePips],
  });
}

function decodeV3FactoryGetPool(returnData: `0x${string}`): `0x${string}` | null {
  return decodeEvmAddressResult({
    decode: () => decodeFunctionResult({ abi: V3_FACTORY_ABI, functionName: "getPool", data: returnData }),
  });
}

const AERO_MAX_SMALL_SELL_GAP_BPS = 35n;
const Q192 = 1n << 192n;
const SLOT0_CALL = toFunctionSelector("slot0()");
const AERO_SLOT0 = parseAbiParameters(
  "uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked",
);
const AERO_ROUTE_CALLS = 4;
const aeroMulticall = createEvmQuotePlanMulticallExecutor({
  gas: QUOTER_MULTICALL_GAS, splitOnExecutionBudgetError: true, atomicCallCount: AERO_ROUTE_CALLS,
});

function aeroSpot(result: EvmMulticall3Result) {
  if (!result.success || result.returnData.length !== 2 + 6 * 64) return null;
  try {
    const words = decodeAbiParameters(AERO_SLOT0, result.returnData);
    const [sqrt, tick, , , , unlocked] = words;
    // Round-trip all six words to reject noncanonical padding and signed ticks.
    if (!unlocked || Math.abs(tick) > 887_272 || sqrt < SLIPSTREAM_MIN_SQRT_RATIO ||
        sqrt >= SLIPSTREAM_MAX_SQRT_RATIO || encodeAbiParameters(AERO_SLOT0, words) !== result.returnData.toLowerCase()) return null;
    return sqrt;
  } catch {
    return null;
  }
}

function aeroRoute(target: DexMeasuredExecutionTarget, endpoint: `0x${string}`, index: number) {
  const pool = targetPoolAddress(target);
  if (!pool || !target.pricingFactoryAddress || !target.poolTokenAddresses) return null;
  const [token0, token1] = target.poolTokenAddresses.map(canonicalEvmAddress);
  if (!token0 || !token1) return null;
  const sell = (inputUsd: number) => {
    const amountInRaw = usdToRawAmount(inputUsd, target.tokenIn.decimals, target.tokenIn.referencePriceUsd, { maxRawAmount: MAX_UINT256 });
    return amountInRaw && { target, amountInRaw, callData: encodeQuoterV2ExactInputSingle(target, amountInRaw) };
  };
  const small = sell(1_000), depth = sell(10_000);
  if (!small || !depth || depth.amountInRaw <= small.amountInRaw) return null;
  const getPool = encodeFunctionData({
    abi: SLIPSTREAM_FACTORY_ABI, functionName: "getPool", args: [token0, token1, target.tickSpacing!],
  });
  const call = (offset: number, target: string, callData: `0x${string}`) =>
    ({ target, callData, label: `${index}:${offset}`, allowFailure: true });
  return {
    index, pool, small, depth, zeroForOne: target.tokenIn.address === token0,
    calls: [call(0, target.pricingFactoryAddress, getPool), call(1, pool, SLOT0_CALL),
      call(2, endpoint, small.callData), call(3, endpoint, depth.callData)],
  };
}

type AeroRoute = NonNullable<ReturnType<typeof aeroRoute>>;
type AeroResult = string | { small: DexMeasuredRawQuotePoint; depth: DexMeasuredRawQuotePoint };

function decodeAeroRoute(route: AeroRoute, results: EvmMulticall3Result[]): AeroResult {
  const [binding, state, first, second] = results;
  if (!binding.success || !/^0x0{24}[0-9a-fA-F]{40}$/.test(binding.returnData)) return "factory-get-pool-failed";
  if (decodeV3FactoryGetPool(binding.returnData) !== route.pool) return "factory-pool-mismatch";
  const sqrt = aeroSpot(state);
  if (!sqrt) return "aero-invalid-slot0";
  const small = decodePoint(route.small, first), depth = decodePoint(route.depth, second);
  if (!small || !depth || first.returnData.length !== 2 + 3 * 64 || second.returnData.length !== 2 + 3 * 64 ||
      BigInt(depth.amountOutRaw) <= BigInt(small.amountOutRaw)) return "invalid-price-quote";
  // Raw token units on both sides already include their respective decimals.
  const [numerator, denominator] = route.zeroForOne ? [sqrt * sqrt, Q192] : [Q192, sqrt * sqrt];
  for (const point of [small, depth]) {
    const after = BigInt(String(point.adapterMetadata?.sqrtPriceX96After));
    if (route.zeroForOne ? after >= sqrt : after <= sqrt) return "aero-wrong-direction";
    const realized = BigInt(point.amountOutRaw) * denominator;
    const expected = BigInt(point.amountInRaw) * numerator;
    if (realized <= 0n) return "invalid-price-quote";
    if (realized > expected) return "aero-execution-above-spot";
    if (point === small && realized * 10_000n < expected * (10_000n - AERO_MAX_SMALL_SELL_GAP_BPS)) {
      return "aero-small-sell-gap";
    }
  }
  return { small, depth };
}

/** Adaptive splitting operates on routes. Flatten only at the physical RPC
 * boundary so a guard can never be paired with another attempt's sells. */
export async function quoteAeroPricingRoutes(
  targets: DexMeasuredExecutionTarget[], endpoint: `0x${string}`,
  pin: Required<Omit<EvmSingleCallQuoteBatchInput, "requests">>,
) {
  const outcomes: AeroResult[] = targets.map(() => "invalid-quote-input");
  const routes = targets.flatMap((target, index) => aeroRoute(target, endpoint, index) ?? []);
  const { rpcBudget, signal, blockNumber } = pin;
  const width = QUOTER_MULTICALL_BATCH_SIZE / 2;
  for (let offset = 0; offset < routes.length; offset += width) {
    const batch = routes.slice(offset, offset + width);
    const stop = rpcBudget.stopReason;
    if (stop) {
      for (const route of batch) outcomes[route.index] = stop;
      continue;
    }
    try {
      const { results } = await executeAdaptiveMulticall<AeroRoute, AeroResult>({
        chain: targets[0].chain, blockNumber, signal, calls: batch, budget: rpcBudget,
        deadlineMs: rpcBudget.deadlineMs, failedAttemptAccounting: "single-call", unattemptedResult: "failure-result",
        getLabel: route => String(route.index),
        failureResult: () => rpcBudget.stopReason ?? "quoter-rpc-unavailable",
        execute: async ({ chain, calls, onBudgetStop }) => {
          const execute = async (flat: AeroRoute["calls"]) => {
            const rows = await aeroMulticall({ ...pin, chain, calls: flat, onBudgetStop });
            return rows?.length === flat.length && rows.every((row, i) => row.label === flat[i].label) ? rows : null;
          };
          let rows: Awaited<ReturnType<typeof execute>>;
          try {
            rows = await execute(calls.flatMap(route => route.calls));
          } catch (error) {
            if (signal.aborted && !rpcBudget.stopReason) throw error;
            if (rpcBudget.stopReason) {
              onBudgetStop?.(rpcBudget.stopReason);
              return null;
            }
            return calls.map(() => "quoter-rpc-unavailable");
          }
          if (!rows) return null;
          const decoded: AeroResult[] = [];
          for (const [i, route] of calls.entries()) {
            const slice = rows.slice(i * AERO_ROUTE_CALLS, (i + 1) * AERO_ROUTE_CALLS);
            // A successful aggregate may still starve an inner swap. Replay the
            // entire route serially, never combining receipts across attempts.
            if (calls.length === 1 || slice.every(row => row.success)) {
              decoded.push(decodeAeroRoute(route, slice));
              continue;
            }
            try {
              const retry = rpcBudget.stopReason ? null : await execute(route.calls);
              decoded.push(retry ? decodeAeroRoute(route, retry) : rpcBudget.stopReason ?? "quoter-rpc-unavailable");
            } catch (error) {
              if (signal.aborted && !rpcBudget.stopReason) throw error;
              decoded.push(rpcBudget.stopReason ?? "quoter-rpc-unavailable");
            }
          }
          return decoded;
        },
      });
      batch.forEach((route, i) => { outcomes[route.index] = results[i]; });
    } catch (error) {
      if (signal.aborted && !rpcBudget.stopReason) throw error;
      for (const route of batch) outcomes[route.index] = rpcBudget.stopReason ?? "group-probe-failed";
    }
  }
  return outcomes;
}

export interface QuoterV2PoolBindingOutcome {
  targetId: string;
  proof?: DexMeasuredExecutionPoolBindingProof;
  failureReason?: string;
}

export async function resolveQuoterV2PoolBindings(input: {
  requests: ReadonlyArray<{
    target: DexMeasuredExecutionTarget;
    factoryAddress: `0x${string}`;
    factoryCodeHash: `0x${string}`;
  }>;
  blockNumber: number;
  blockHash: `0x${string}`;
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
}): Promise<QuoterV2PoolBindingOutcome[]> {
  const encoded = input.requests.map((request, index) => {
    const expectedPool = targetPoolAddress(request.target);
    if (!expectedPool || !hasAdapterParameter(request.target)) return null;
    return {
      ...request,
      expectedPool,
      label: `${index}:${request.target.targetId}`,
      callData: encodeV3FactoryGetPool(request.target),
    };
  });
  const outcomes = input.requests.map<QuoterV2PoolBindingOutcome>((request) => ({
    targetId: request.target.targetId,
  }));
  const plans = encoded.flatMap((request, index) =>
    request
      ? [{
          ...request,
          index,
          chain: request.target.chain,
          blockNumber: input.blockNumber,
          blockHash: input.blockHash,
          call: {
            label: request.label,
            target: request.factoryAddress,
            callData: request.callData,
            allowFailure: true,
          },
        }]
      : [],
  );
  for (let index = 0; index < encoded.length; index++) {
    if (encoded[index] == null) {
      outcomes[index] = {
        targetId: input.requests[index]!.target.targetId,
        failureReason: "invalid-target-pool-id",
      };
    }
  }
  return executeEvmQuotePlan({
    plans,
    outcomes,
    chainRpcs: input.chainRpcs,
    signal: input.signal,
    rpcBudget: input.rpcBudget,
    spec: {
      batchSize: QUOTER_MULTICALL_BATCH_SIZE,
      executeMulticall: quoterMulticallExecutor,
      adaptive: {
        failedAttemptAccounting: "single-call",
        unattemptedResult: "failure-result",
      },
      materializeTransportFailure: (request, reason) => ({
        targetId: request.target.targetId,
        // Transport/budget stops are operational; a decoded getPool failure
        // below stays a deterministic `factory-get-pool-failed` barrier.
        failureReason: reason ?? "quoter-rpc-unavailable",
      }),
      resolveResult: (request, result) => {
        const resolvedPool = result.success
          ? decodeV3FactoryGetPool(result.returnData as `0x${string}`)
          : null;
        if (!resolvedPool) {
          return {
            targetId: request.target.targetId,
            failureReason: "factory-get-pool-failed",
          };
        }
        if (resolvedPool !== request.expectedPool) {
          return {
            targetId: request.target.targetId,
            failureReason: "factory-pool-mismatch",
          };
        }
        return {
          targetId: request.target.targetId,
          proof: {
            factoryAddress: request.factoryAddress,
            factoryCodeHash: request.factoryCodeHash,
            resolvedPoolAddress: resolvedPool,
            callData: request.callData.toLowerCase(),
            returnData: result.returnData.toLowerCase(),
          },
        };
      },
    },
  });
}

/** Decode-bound proof validation specific to the QuoterV2 adapter. */
export function validateQuoterV2ProfileProof(profile: DexMeasuredExecutionProfile): string[] {
  const issues = new Set<string>();
  const deployment = getDexMeasuredExecutionDeployment(profile.adapterProfileId, profile.chain);
  if (!deployment) {
    issues.add("unsupported-deployment");
  } else if (
    profile.executionEndpoint.address.toLowerCase() !== deployment.endpointAddress ||
    profile.executionEndpoint.codeHash.toLowerCase() !== deployment.expectedCodeHash
  ) {
    issues.add("execution-endpoint-identity-mismatch");
  }
  const binding = profile.poolBindingProof;
  if (!deployment || !binding) {
    issues.add("pool-binding-proof-missing");
  } else {
    if (
      binding.factoryAddress !== deployment.factoryAddress ||
      binding.factoryCodeHash !== deployment.expectedFactoryCodeHash
    )
      issues.add("factory-identity-mismatch");
    try {
      const slipstream = isTickSpacingQuoterV2Profile(profile.adapterProfileId);
      const decodedCall = decodeFunctionData({
        abi: slipstream ? SLIPSTREAM_FACTORY_ABI : V3_FACTORY_ABI,
        data: binding.callData as `0x${string}`,
      });
      const [tokenA, tokenB, poolParameter] = decodedCall.args as readonly [string, string, number];
      if (
        decodedCall.functionName !== "getPool" ||
        tokenA.toLowerCase() !== profile.tokenIn.address ||
        tokenB.toLowerCase() !== profile.tokenOut.address ||
        poolParameter !== (slipstream ? profile.tickSpacing : profile.feePips)
      )
        issues.add("factory-call-data-mismatch");
    } catch {
      issues.add("factory-call-decode-failed");
    }
    const decodedPool = decodeV3FactoryGetPool(binding.returnData as `0x${string}`);
    const expectedPool = targetPoolAddress(profile);
    if (!decodedPool || !expectedPool || decodedPool !== binding.resolvedPoolAddress || decodedPool !== expectedPool)
      issues.add("factory-pool-binding-mismatch");
  }
  const metaquoter = isMetaquoterProfile(profile.adapterProfileId);
  for (const point of profile.quoteProof) {
    try {
      if (metaquoter) {
        const decodedCall = decodeFunctionData({ abi: METAQUOTER_ABI, data: point.callData as `0x${string}` });
        const [pool, tokenIn, amountIn, sqrtPriceLimitX96] = decodedCall.args as readonly [string, string, bigint, bigint];
        if (
          pool.toLowerCase() !== targetPoolAddress(profile) ||
          tokenIn.toLowerCase() !== profile.tokenIn.address ||
          amountIn.toString() !== point.amountInRaw ||
          sqrtPriceLimitX96 !== 0n
        )
          issues.add("call-data-mismatch");
      } else {
        const slipstream = isTickSpacingQuoterV2Profile(profile.adapterProfileId);
        const decodedCall = decodeFunctionData({
          abi: slipstream ? SLIPSTREAM_QUOTER_V2_ABI : QUOTER_V2_ABI,
          data: point.callData as `0x${string}`,
        });
        if (decodedCall.functionName !== "quoteExactInputSingle") {
          issues.add("wrong-function-selector");
          continue;
        }
        const params = decodedCall.args[0] as {
          tokenIn: string;
          tokenOut: string;
          amountIn: bigint;
          fee?: number;
          tickSpacing?: number;
          sqrtPriceLimitX96: bigint;
        };
        if (
          params.tokenIn.toLowerCase() !== profile.tokenIn.address ||
          params.tokenOut.toLowerCase() !== profile.tokenOut.address ||
          params.amountIn.toString() !== point.amountInRaw ||
          (slipstream ? params.tickSpacing !== profile.tickSpacing : params.fee !== profile.feePips) ||
          params.sqrtPriceLimitX96 !== 0n
        )
          issues.add("call-data-mismatch");
      }

      if (point.reverted) {
        if (
          point.amountOutRaw !== "0" ||
          point.outputUsd !== 0 ||
          point.costBps !== 10_000 ||
          point.passesCostBound
        ) issues.add("invalid-revert-proof");
        try {
          decodeQuoteResult(profile.adapterProfileId, point.returnData as `0x${string}`);
          issues.add("revert-data-decodes-as-success");
        } catch {
          // Revert data must not decode as a successful quoter result.
        }
      } else {
        const decodedResult = decodeQuoteResult(profile.adapterProfileId, point.returnData as `0x${string}`);
        if (decodedResult[0].toString() !== point.amountOutRaw) issues.add("return-data-mismatch");
        if (metaquoter && isMetaquoterPartialFill(profile.tokenIn.address, profile.tokenOut.address, decodedResult[1]))
          issues.add("partial-fill");
      }
    } catch {
      issues.add("abi-decode-failed");
    }
  }
  return [...issues];
}
