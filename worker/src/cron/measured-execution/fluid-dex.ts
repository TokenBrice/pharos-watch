import {
  decodeErrorResult,
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  keccak256,
  parseAbi,
} from "viem/utils";

import {
  type DexMeasuredExecutionFluidDexPoolProof,
  type DexMeasuredExecutionProfile,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import {
  FLUID_DEX_DEPLOYMENT,
  FLUID_DEX_REVIEWED_DEPLOYMENTS,
  type ReviewedFluidDexDeployment,
} from "@shared/lib/measured-execution-deployment-policies";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import {
  fetchEvmCodeStatusAtBlock,
  fetchEvmMulticall3Aggregate3AtBlock,
  type EvmCodeAtBlockResult,
  type EvmMulticall3Result,
} from "../../lib/evm-rpc";
import {
  DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
  type DexMeasuredExecutionRpcBudget,
  type DexMeasuredRawQuotePoint,
} from "./profiles";
import { canonicalEvmAddress, decodeAddressResult as decodeEvmAddressResult } from "./evm-codecs";
import { MAX_UINT256 } from "./fixed-point";
import {
  EVM_SINGLE_CALL_QUOTE_BATCH_SIZE as FLUID_DEX_MULTICALL_BATCH_SIZE,
  EVM_SINGLE_CALL_QUOTE_GAS as FLUID_DEX_MULTICALL_GAS,
  type EncodedEvmSingleCallQuoteRequest,
  type EvmSingleCallQuoteOutcome,
  createEvmQuotePlanMulticallExecutor,
  executeEvmQuotePlan,
  executeEvmSingleCallQuotes,
  materializeEvmQuotePoint,
} from "./evm-quote-plan";

export const FLUID_DEX_ADAPTER_PROFILE_ID = FLUID_DEX_DEPLOYMENT.adapterProfileId;

const FLUID_NATIVE_TOKEN_ADDRESS = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
export const FLUID_ADDRESS_DEAD = "0x000000000000000000000000000000000000dead" as const;

/**
 * Known FluidDexError codes indicating genuine zero swap capacity (paused pool,
 * uninitialized pool, pool/Liquidity-Layer limits, or insufficient reserves).
 * Unknown error codes, empty revert data, and out-of-gas fail closed as
 * unavailable (ADR-28).
 */
const FLUID_ZERO_CAPACITY_ERROR_IDS: ReadonlySet<bigint> = new Set([
  51_005n, // DexT1__PoolNotInitialized
  51_006n, // DexT1__TokenReservesTooLow
  51_009n, // DexT1__NoSwapRoute
  51_011n, // DexT1__LiquidityLayerTokenUtilizationCapReached
  51_017n, // DexT1__WithdrawLimitReached
  51_019n, // DexT1__DebtLimitReached
  51_043n, // DexT1__SwapAndArbitragePaused
  51_045n, // DexT1__SwapInLimitingAmounts
  51_049n, // DexT1__LimitingAmountsSwapAndNonPerfectActions
]);

/**
 * Solidity 0.8 Panic(0x11) arithmetic underflow raised in `FluidDexT1._swapIn`
 * when `amountOut > tokenOutRealReserves` at `tokenOutRealReserves - temp_`.
 * Out-of-gas always reverts with empty data (`0x`), never Panic(0x11).
 */
const FLUID_RESERVE_UNDERFLOW_PANIC_CODE = 0x11n;

const FLUID_DEX_RESOLVER_ABI = parseAbi([
  "function FACTORY() view returns (address)",
  "function LIQUIDITY() view returns (address)",
  "function getDexId(address dex_) view returns (uint256)",
  "function getDexAddress(uint256 dexId_) view returns (address)",
  "function getDexTokens(address dex_) view returns (address token0_, address token1_)",
  "function estimateSwapIn(address dex_, bool swap0to1_, uint256 amountIn_, uint256 amountOutMin_) payable returns (uint256 amountOut_)",
]);

const FLUID_DEX_RESERVES_RESOLVER_ABI = parseAbi([
  "function FACTORY() view returns (address)",
  "function LIQUIDITY() view returns (address)",
  "function getPoolReservesAdjusted(address pool_) returns ((address pool, address token0, address token1, uint256 fee, uint256 centerPrice, (uint256 token0RealReserves, uint256 token1RealReserves, uint256 token0ImaginaryReserves, uint256 token1ImaginaryReserves) collateralReserves, (uint256 token0Debt, uint256 token1Debt, uint256 token0RealReserves, uint256 token1RealReserves, uint256 token0ImaginaryReserves, uint256 token1ImaginaryReserves) debtReserves, ((uint256 available, uint256 expandsTo, uint256 expandDuration) withdrawableToken0, (uint256 available, uint256 expandsTo, uint256 expandDuration) withdrawableToken1, (uint256 available, uint256 expandsTo, uint256 expandDuration) borrowableToken0, (uint256 available, uint256 expandsTo, uint256 expandDuration) borrowableToken1) limits))",
]);

const FLUID_DEX_POOL_SWAP_IN_ABI = parseAbi([
  "function swapIn(bool swap0to1_, uint256 amountIn_, uint256 amountOutMin_, address to_) payable returns (uint256 amountOut_)",
  "error FluidDexError(uint256 errorId_)",
  "error FluidDexSwapResult(uint256 amountOut)",
  "error Panic(uint256 code)",
]);

const fluidDexBindingMulticallExecutor = createEvmQuotePlanMulticallExecutor({});
const fluidDexQuoteMulticallExecutor = createEvmQuotePlanMulticallExecutor({
  gas: FLUID_DEX_MULTICALL_GAS,
  maxBatchSize: FLUID_DEX_MULTICALL_BATCH_SIZE,
  splitOnExecutionBudgetError: true,
});

export interface FluidDexDeployment {
  adapterProfileId: typeof FLUID_DEX_ADAPTER_PROFILE_ID;
  protocol: "fluid";
  chain: ReviewedFluidDexDeployment["chain"];
  endpointAddress: `0x${string}`;
  expectedCodeHash: `0x${string}`;
  reservesResolverAddress: `0x${string}`;
  expectedReservesResolverCodeHash: `0x${string}`;
  factoryAddress: `0x${string}`;
  expectedFactoryCodeHash: `0x${string}`;
  liquidityLayerAddress: `0x${string}`;
  expectedLiquidityLayerCodeHash: `0x${string}`;
}

const FLUID_DEX_DEPLOYMENTS: readonly FluidDexDeployment[] =
  FLUID_DEX_REVIEWED_DEPLOYMENTS.map((deployment): FluidDexDeployment => ({
    adapterProfileId: deployment.adapterProfileId,
    protocol: deployment.protocol,
    chain: deployment.chain,
    endpointAddress: deployment.resolverAddress,
    expectedCodeHash: deployment.resolverCodeHash,
    reservesResolverAddress: deployment.reservesResolverAddress,
    expectedReservesResolverCodeHash: deployment.reservesResolverCodeHash,
    factoryAddress: deployment.factoryAddress,
    expectedFactoryCodeHash: deployment.factoryCodeHash,
    liquidityLayerAddress: deployment.liquidityLayerAddress,
    expectedLiquidityLayerCodeHash: deployment.liquidityLayerCodeHash,
  }));

export function getFluidDexDeployment(chain: string): FluidDexDeployment | null {
  const normalized = chain.trim().toLowerCase();
  return FLUID_DEX_DEPLOYMENTS.find((deployment) => deployment.chain === normalized) ?? null;
}

function targetPoolAddress(target: Pick<DexMeasuredExecutionTarget, "chain" | "poolId">): `0x${string}` | null {
  const normalized = target.poolId.trim().toLowerCase();
  const direct = canonicalEvmAddress(normalized);
  if (direct) return direct;
  const prefix = `${target.chain.trim().toLowerCase()}:`;
  return normalized.startsWith(prefix) ? canonicalEvmAddress(normalized.slice(prefix.length)) : null;
}

function validateFluidDexTarget(
  target: Pick<
    DexMeasuredExecutionTarget,
    "adapterProfileId" | "protocol" | "chain" | "poolId" | "poolTokenAddresses" | "tokenIn" | "tokenOut"
  >,
): { poolAddress: `0x${string}`; swap0to1: boolean; poolTokenAddresses: [`0x${string}`, `0x${string}`] } | null {
  if (
    target.adapterProfileId !== FLUID_DEX_ADAPTER_PROFILE_ID ||
    target.protocol !== "fluid" ||
    target.poolTokenAddresses?.length !== 2
  ) {
    return null;
  }
  const poolAddress = targetPoolAddress(target);
  const token0 = canonicalEvmAddress(target.poolTokenAddresses[0]);
  const token1 = canonicalEvmAddress(target.poolTokenAddresses[1]);
  const tokenIn = canonicalEvmAddress(target.tokenIn.address);
  const tokenOut = canonicalEvmAddress(target.tokenOut.address);
  if (
    !poolAddress ||
    !token0 ||
    !token1 ||
    !tokenIn ||
    !tokenOut ||
    token0 === token1 ||
    tokenIn === tokenOut ||
    tokenIn === FLUID_NATIVE_TOKEN_ADDRESS ||
    (tokenIn !== token0 && tokenIn !== token1) ||
    (tokenOut !== token0 && tokenOut !== token1)
  ) {
    return null;
  }
  return {
    poolAddress,
    swap0to1: tokenIn === token0,
    poolTokenAddresses: [token0, token1],
  };
}

function decodeResolverAddress(
  functionName: "FACTORY" | "LIQUIDITY" | "getDexAddress",
  data: `0x${string}`,
): `0x${string}` | null {
  return decodeEvmAddressResult({
    decode: () => decodeFunctionResult({ abi: FLUID_DEX_RESOLVER_ABI, functionName, data }),
  });
}

function decodeDexId(data: `0x${string}`): number | null {
  try {
    const raw = decodeFunctionResult({
      abi: FLUID_DEX_RESOLVER_ABI,
      functionName: "getDexId",
      data,
    });
    if (raw <= 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(raw);
  } catch {
    return null;
  }
}

function decodeDexTokens(data: `0x${string}`): [`0x${string}`, `0x${string}`] | null {
  try {
    const [rawToken0, rawToken1] = decodeFunctionResult({
      abi: FLUID_DEX_RESOLVER_ABI,
      functionName: "getDexTokens",
      data,
    });
    const token0 = canonicalEvmAddress(rawToken0);
    const token1 = canonicalEvmAddress(rawToken1);
    return token0 && token1 && token0 !== token1 ? [token0, token1] : null;
  } catch {
    return null;
  }
}

interface DecodedPoolReservesLimits {
  pool: `0x${string}`;
  token0: `0x${string}`;
  token1: `0x${string}`;
  withdrawableToken0: bigint;
  withdrawableToken1: bigint;
  borrowableToken0: bigint;
  borrowableToken1: bigint;
}

function decodePoolReservesAdjustedLimits(data: `0x${string}`): DecodedPoolReservesLimits | null {
  try {
    const decoded = decodeFunctionResult({
      abi: FLUID_DEX_RESERVES_RESOLVER_ABI,
      functionName: "getPoolReservesAdjusted",
      data,
    });
    const pool = canonicalEvmAddress(decoded.pool);
    const token0 = canonicalEvmAddress(decoded.token0);
    const token1 = canonicalEvmAddress(decoded.token1);
    if (!pool || !token0 || !token1 || token0 === token1) return null;
    return {
      pool,
      token0,
      token1,
      withdrawableToken0: decoded.limits.withdrawableToken0.available,
      withdrawableToken1: decoded.limits.withdrawableToken1.available,
      borrowableToken0: decoded.limits.borrowableToken0.available,
      borrowableToken1: decoded.limits.borrowableToken1.available,
    };
  } catch {
    return null;
  }
}

function selectOutputLiquidityLayerLimits(
  decoded: DecodedPoolReservesLimits,
  swap0to1: boolean,
): { withdrawable: bigint; borrowable: bigint; cap: bigint } {
  const withdrawable = swap0to1 ? decoded.withdrawableToken1 : decoded.withdrawableToken0;
  const borrowable = swap0to1 ? decoded.borrowableToken1 : decoded.borrowableToken0;
  return { withdrawable, borrowable, cap: withdrawable + borrowable };
}

export interface FluidDexRuntimeEvidence {
  resolverCodeHash: `0x${string}`;
  reservesResolverCodeHash: `0x${string}`;
  factoryCodeHash: `0x${string}`;
  liquidityLayerCodeHash: `0x${string}`;
  resolverFactoryCallData: `0x${string}`;
  resolverFactoryReturnData: `0x${string}`;
  resolverLiquidityCallData: `0x${string}`;
  resolverLiquidityReturnData: `0x${string}`;
  reservesResolverFactoryCallData: `0x${string}`;
  reservesResolverFactoryReturnData: `0x${string}`;
  reservesResolverLiquidityCallData: `0x${string}`;
  reservesResolverLiquidityReturnData: `0x${string}`;
}

export async function verifyFluidDexDeployment(input: {
  deployment: FluidDexDeployment;
  blockNumber: number;
  blockHash: `0x${string}`;
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
}): Promise<
  | { ok: true; codeHash: `0x${string}`; runtimeEvidence: FluidDexRuntimeEvidence }
  | {
      ok: false;
      reason:
        | "resolver-code-unavailable"
        | "resolver-code-absent"
        | "resolver-code-hash-mismatch"
        | "reserves-resolver-code-unavailable"
        | "reserves-resolver-code-absent"
        | "reserves-resolver-code-hash-mismatch"
        | "factory-code-unavailable"
        | "factory-code-absent"
        | "factory-code-hash-mismatch"
        | "liquidity-layer-code-unavailable"
        | "liquidity-layer-code-absent"
        | "liquidity-layer-code-hash-mismatch"
        | "runtime-binding-unavailable"
        | "runtime-binding-mismatch";
    }
> {
  const fetchCode = async (address: `0x${string}`): Promise<EvmCodeAtBlockResult> => {
    if (input.rpcBudget && !input.rpcBudget.canRequestChain(input.deployment.chain)) {
      return { status: "unavailable" };
    }
    const code = await fetchEvmCodeStatusAtBlock(input.deployment.chain, address, input.blockNumber, {
      chainRpcs: input.chainRpcs,
      stateBlockHash: input.blockHash,
      signal: input.signal,
      timeoutMs: DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
      ...(input.rpcBudget ? { deadlineMs: input.rpcBudget.deadlineMs } : {}),
      ...(input.rpcBudget ? { beforeRequest: () => input.rpcBudget!.tryConsume() } : {}),
      maxRetries: 0,
    });
    input.rpcBudget?.recordChainResult(input.deployment.chain, code.status !== "unavailable");
    return code;
  };

  const resolverCode = await fetchCode(input.deployment.endpointAddress);
  if (resolverCode.status !== "available") {
    return {
      ok: false,
      reason: resolverCode.status === "absent" ? "resolver-code-absent" : "resolver-code-unavailable",
    };
  }
  const resolverCodeHash = keccak256(resolverCode.code).toLowerCase() as `0x${string}`;
  if (resolverCodeHash !== input.deployment.expectedCodeHash) {
    return { ok: false, reason: "resolver-code-hash-mismatch" };
  }

  const reservesResolverCode = await fetchCode(input.deployment.reservesResolverAddress);
  if (reservesResolverCode.status !== "available") {
    return {
      ok: false,
      reason:
        reservesResolverCode.status === "absent"
          ? "reserves-resolver-code-absent"
          : "reserves-resolver-code-unavailable",
    };
  }
  const reservesResolverCodeHash = keccak256(reservesResolverCode.code).toLowerCase() as `0x${string}`;
  if (reservesResolverCodeHash !== input.deployment.expectedReservesResolverCodeHash) {
    return { ok: false, reason: "reserves-resolver-code-hash-mismatch" };
  }

  const factoryCode = await fetchCode(input.deployment.factoryAddress);
  if (factoryCode.status !== "available") {
    return {
      ok: false,
      reason: factoryCode.status === "absent" ? "factory-code-absent" : "factory-code-unavailable",
    };
  }
  const factoryCodeHash = keccak256(factoryCode.code).toLowerCase() as `0x${string}`;
  if (factoryCodeHash !== input.deployment.expectedFactoryCodeHash) {
    return { ok: false, reason: "factory-code-hash-mismatch" };
  }

  const liquidityCode = await fetchCode(input.deployment.liquidityLayerAddress);
  if (liquidityCode.status !== "available") {
    return {
      ok: false,
      reason: liquidityCode.status === "absent" ? "liquidity-layer-code-absent" : "liquidity-layer-code-unavailable",
    };
  }
  const liquidityLayerCodeHash = keccak256(liquidityCode.code).toLowerCase() as `0x${string}`;
  if (liquidityLayerCodeHash !== input.deployment.expectedLiquidityLayerCodeHash) {
    return { ok: false, reason: "liquidity-layer-code-hash-mismatch" };
  }

  const resolverFactoryCallData = encodeFunctionData({
    abi: FLUID_DEX_RESOLVER_ABI,
    functionName: "FACTORY",
  });
  const resolverLiquidityCallData = encodeFunctionData({
    abi: FLUID_DEX_RESOLVER_ABI,
    functionName: "LIQUIDITY",
  });
  const reservesResolverFactoryCallData = encodeFunctionData({
    abi: FLUID_DEX_RESERVES_RESOLVER_ABI,
    functionName: "FACTORY",
  });
  const reservesResolverLiquidityCallData = encodeFunctionData({
    abi: FLUID_DEX_RESERVES_RESOLVER_ABI,
    functionName: "LIQUIDITY",
  });
  if (input.rpcBudget && !input.rpcBudget.canRequestChain(input.deployment.chain)) {
    return { ok: false, reason: "runtime-binding-unavailable" };
  }
  const bindingResults = await fetchEvmMulticall3Aggregate3AtBlock(
    input.deployment.chain,
    [
      {
        label: "resolver-factory",
        target: input.deployment.endpointAddress,
        callData: resolverFactoryCallData,
        allowFailure: true,
      },
      {
        label: "resolver-liquidity",
        target: input.deployment.endpointAddress,
        callData: resolverLiquidityCallData,
        allowFailure: true,
      },
      {
        label: "reserves-resolver-factory",
        target: input.deployment.reservesResolverAddress,
        callData: reservesResolverFactoryCallData,
        allowFailure: true,
      },
      {
        label: "reserves-resolver-liquidity",
        target: input.deployment.reservesResolverAddress,
        callData: reservesResolverLiquidityCallData,
        allowFailure: true,
      },
    ],
    input.blockNumber,
    {
      chainRpcs: input.chainRpcs,
      stateBlockHash: input.blockHash,
      signal: input.signal,
      timeoutMs: DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
      ...(input.rpcBudget ? { deadlineMs: input.rpcBudget.deadlineMs } : {}),
      ...(input.rpcBudget ? { beforeRequest: () => input.rpcBudget!.tryConsume() } : {}),
      maxRetries: 0,
      multicallBatchSize: 4,
    },
  );
  input.rpcBudget?.recordChainResult(input.deployment.chain, bindingResults != null);
  if (bindingResults == null) return { ok: false, reason: "runtime-binding-unavailable" };
  const byLabel = new Map(bindingResults.map((result) => [result.label, result]));
  const factoryBinding = byLabel.get("resolver-factory");
  const liquidityBinding = byLabel.get("resolver-liquidity");
  const reservesFactoryBinding = byLabel.get("reserves-resolver-factory");
  const reservesLiquidityBinding = byLabel.get("reserves-resolver-liquidity");
  if (
    !factoryBinding?.success ||
    !liquidityBinding?.success ||
    !reservesFactoryBinding?.success ||
    !reservesLiquidityBinding?.success ||
    decodeResolverAddress("FACTORY", factoryBinding.returnData) !== input.deployment.factoryAddress ||
    decodeResolverAddress("LIQUIDITY", liquidityBinding.returnData) !== input.deployment.liquidityLayerAddress ||
    decodeResolverAddress("FACTORY", reservesFactoryBinding.returnData) !== input.deployment.factoryAddress ||
    decodeResolverAddress("LIQUIDITY", reservesLiquidityBinding.returnData) !== input.deployment.liquidityLayerAddress
  ) {
    return { ok: false, reason: "runtime-binding-mismatch" };
  }
  return {
    ok: true,
    codeHash: resolverCodeHash,
    runtimeEvidence: {
      resolverCodeHash,
      reservesResolverCodeHash,
      factoryCodeHash,
      liquidityLayerCodeHash,
      resolverFactoryCallData: resolverFactoryCallData.toLowerCase() as `0x${string}`,
      resolverFactoryReturnData: factoryBinding.returnData.toLowerCase() as `0x${string}`,
      resolverLiquidityCallData: resolverLiquidityCallData.toLowerCase() as `0x${string}`,
      resolverLiquidityReturnData: liquidityBinding.returnData.toLowerCase() as `0x${string}`,
      reservesResolverFactoryCallData: reservesResolverFactoryCallData.toLowerCase() as `0x${string}`,
      reservesResolverFactoryReturnData: reservesFactoryBinding.returnData.toLowerCase() as `0x${string}`,
      reservesResolverLiquidityCallData: reservesResolverLiquidityCallData.toLowerCase() as `0x${string}`,
      reservesResolverLiquidityReturnData: reservesLiquidityBinding.returnData.toLowerCase() as `0x${string}`,
    },
  };
}

export interface FluidDexPoolBindingOutcome {
  targetId: string;
  proof?: DexMeasuredExecutionFluidDexPoolProof;
  failureReason?: string;
}

export async function resolveFluidDexPoolBindings(input: {
  requests: ReadonlyArray<{
    target: DexMeasuredExecutionTarget;
    deployment: FluidDexDeployment;
    runtimeEvidence: FluidDexRuntimeEvidence;
  }>;
  blockNumber: number;
  blockHash: `0x${string}`;
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
}): Promise<FluidDexPoolBindingOutcome[]> {
  const encoded = input.requests.map((request, index) => {
    const validated = validateFluidDexTarget(request.target);
    if (!validated) return null;
    return {
      ...request,
      index,
      poolAddress: validated.poolAddress,
      swap0to1: validated.swap0to1,
      poolTokenAddresses: validated.poolTokenAddresses,
      dexIdCallData: encodeFunctionData({
        abi: FLUID_DEX_RESOLVER_ABI,
        functionName: "getDexId",
        args: [validated.poolAddress],
      }),
      dexTokensCallData: encodeFunctionData({
        abi: FLUID_DEX_RESOLVER_ABI,
        functionName: "getDexTokens",
        args: [validated.poolAddress],
      }),
      reservesAdjustedCallData: encodeFunctionData({
        abi: FLUID_DEX_RESERVES_RESOLVER_ABI,
        functionName: "getPoolReservesAdjusted",
        args: [validated.poolAddress],
      }),
    };
  });
  const outcomes = input.requests.map<FluidDexPoolBindingOutcome>((request) => ({
    targetId: request.target.targetId,
  }));

  const pass1Plans = encoded.flatMap((request) =>
    request == null
      ? []
      : [
          ["dexId", request.dexIdCallData] as const,
          ["dexTokens", request.dexTokensCallData] as const,
        ].map(([kind, callData], offset) => ({
          index: request.index * 2 + offset,
          label: `${request.index}:${kind}`,
          chain: request.target.chain,
          blockNumber: input.blockNumber,
          blockHash: input.blockHash,
          call: {
            label: `${request.index}:${kind}`,
            target: request.deployment.endpointAddress,
            callData,
            allowFailure: true,
          },
        })),
  );
  const pass1Reads: Array<{ result?: EvmMulticall3Result; failureReason?: string } | null> = Array.from(
    { length: input.requests.length * 2 },
    () => null,
  );
  await executeEvmQuotePlan({
    plans: pass1Plans,
    outcomes: pass1Reads,
    chainRpcs: input.chainRpcs,
    signal: input.signal,
    rpcBudget: input.rpcBudget,
    spec: {
      batchSize: FLUID_DEX_MULTICALL_BATCH_SIZE * 2,
      executeMulticall: fluidDexBindingMulticallExecutor,
      adaptive: {
        failedAttemptAccounting: "single-call",
        unattemptedResult: "failure-result",
      },
      materializeTransportFailure: (_plan, reason) => ({
        failureReason: reason ?? "fluid-pool-binding-rpc-unavailable",
      }),
      resolveResult: (_plan, result) => ({ result }),
    },
  });

  const pass2Items: Array<{
    request: NonNullable<typeof encoded[number]>;
    dexId: number;
    dexIdReturnData: `0x${string}`;
    dexTokensReturnData: `0x${string}`;
    dexAddressCallData: `0x${string}`;
  }> = [];

  for (let index = 0; index < encoded.length; index += 1) {
    const request = encoded[index];
    if (request == null) {
      outcomes[index] = {
        targetId: input.requests[index]!.target.targetId,
        failureReason: "invalid-fluid-target",
      };
      continue;
    }
    const idRead = pass1Reads[index * 2];
    const tokensRead = pass1Reads[index * 2 + 1];
    if (idRead?.failureReason || tokensRead?.failureReason) {
      outcomes[index] = {
        targetId: request.target.targetId,
        failureReason: idRead?.failureReason ?? tokensRead!.failureReason,
      };
      continue;
    }
    const idResult = idRead?.result;
    const tokensResult = tokensRead?.result;
    const dexId = idResult?.success ? decodeDexId(idResult.returnData) : null;
    const tokens = tokensResult?.success ? decodeDexTokens(tokensResult.returnData) : null;
    if (!idResult?.success || !tokensResult?.success || dexId == null || tokens == null) {
      outcomes[index] = {
        targetId: request.target.targetId,
        failureReason: "fluid-pool-binding-failed",
      };
      continue;
    }
    if (tokens[0] !== request.poolTokenAddresses[0] || tokens[1] !== request.poolTokenAddresses[1]) {
      outcomes[index] = {
        targetId: request.target.targetId,
        failureReason: "fluid-pool-tokens-mismatch",
      };
      continue;
    }
    pass2Items.push({
      request,
      dexId,
      dexIdReturnData: idResult.returnData.toLowerCase() as `0x${string}`,
      dexTokensReturnData: tokensResult.returnData.toLowerCase() as `0x${string}`,
      dexAddressCallData: encodeFunctionData({
        abi: FLUID_DEX_RESOLVER_ABI,
        functionName: "getDexAddress",
        args: [BigInt(dexId)],
      }),
    });
  }

  if (pass2Items.length === 0) return outcomes;

  const pass2Plans = pass2Items.map((item, pass2Index) => ({
    index: pass2Index,
    item,
    label: `${item.request.index}:dexAddress`,
    chain: item.request.target.chain,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    call: {
      label: `${item.request.index}:dexAddress`,
      target: item.request.deployment.endpointAddress,
      callData: item.dexAddressCallData,
      allowFailure: true,
    },
  }));
  const pass2Reads: Array<{ result?: EvmMulticall3Result; failureReason?: string } | null> = Array.from(
    { length: pass2Items.length },
    () => null,
  );
  await executeEvmQuotePlan({
    plans: pass2Plans,
    outcomes: pass2Reads,
    chainRpcs: input.chainRpcs,
    signal: input.signal,
    rpcBudget: input.rpcBudget,
    spec: {
      batchSize: FLUID_DEX_MULTICALL_BATCH_SIZE,
      executeMulticall: fluidDexBindingMulticallExecutor,
      adaptive: {
        failedAttemptAccounting: "single-call",
        unattemptedResult: "failure-result",
      },
      materializeTransportFailure: (_plan, reason) => ({
        failureReason: reason ?? "fluid-pool-binding-rpc-unavailable",
      }),
      resolveResult: (_plan, result) => ({ result }),
    },
  });

  const pass3Items: Array<{
    item: typeof pass2Items[number];
    dexAddressReturnData: `0x${string}`;
  }> = [];

  for (let pass2Index = 0; pass2Index < pass2Items.length; pass2Index += 1) {
    const item = pass2Items[pass2Index]!;
    const read = pass2Reads[pass2Index];
    if (read?.failureReason) {
      outcomes[item.request.index] = {
        targetId: item.request.target.targetId,
        failureReason: read.failureReason,
      };
      continue;
    }
    const addrResult = read?.result;
    const resolvedAddress = addrResult?.success
      ? decodeResolverAddress("getDexAddress", addrResult.returnData)
      : null;
    if (!addrResult?.success || !resolvedAddress) {
      outcomes[item.request.index] = {
        targetId: item.request.target.targetId,
        failureReason: "fluid-pool-binding-failed",
      };
      continue;
    }
    if (resolvedAddress !== item.request.poolAddress) {
      outcomes[item.request.index] = {
        targetId: item.request.target.targetId,
        failureReason: "fluid-pool-address-mismatch",
      };
      continue;
    }
    pass3Items.push({
      item,
      dexAddressReturnData: addrResult.returnData.toLowerCase() as `0x${string}`,
    });
  }

  if (pass3Items.length === 0) return outcomes;

  // Pass 3: read same-block Liquidity Layer adjusted withdrawable + borrowable
  // limits via pinned DexReservesResolver.getPoolReservesAdjusted.
  const pass3Plans = pass3Items.map(({ item }, pass3Index) => ({
    index: pass3Index,
    label: `${item.request.index}:reservesAdjusted`,
    chain: item.request.target.chain,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    call: {
      label: `${item.request.index}:reservesAdjusted`,
      target: item.request.deployment.reservesResolverAddress,
      callData: item.request.reservesAdjustedCallData,
      allowFailure: true,
    },
  }));
  const pass3Reads: Array<{ result?: EvmMulticall3Result; failureReason?: string } | null> = Array.from(
    { length: pass3Items.length },
    () => null,
  );
  await executeEvmQuotePlan({
    plans: pass3Plans,
    outcomes: pass3Reads,
    chainRpcs: input.chainRpcs,
    signal: input.signal,
    rpcBudget: input.rpcBudget,
    spec: {
      batchSize: FLUID_DEX_MULTICALL_BATCH_SIZE,
      executeMulticall: fluidDexQuoteMulticallExecutor,
      adaptive: {
        failedAttemptAccounting: "single-call",
        unattemptedResult: "failure-result",
      },
      materializeTransportFailure: (_plan, reason) => ({
        failureReason: reason ?? "fluid-reserves-limits-rpc-unavailable",
      }),
      resolveResult: (_plan, result) => ({ result }),
    },
  });

  for (let pass3Index = 0; pass3Index < pass3Items.length; pass3Index += 1) {
    const { item, dexAddressReturnData } = pass3Items[pass3Index]!;
    const read = pass3Reads[pass3Index];
    if (read?.failureReason) {
      outcomes[item.request.index] = {
        targetId: item.request.target.targetId,
        failureReason: read.failureReason,
      };
      continue;
    }
    const reservesResult = read?.result;
    const decodedLimits = reservesResult?.success
      ? decodePoolReservesAdjustedLimits(reservesResult.returnData)
      : null;
    if (!reservesResult?.success || !decodedLimits) {
      outcomes[item.request.index] = {
        targetId: item.request.target.targetId,
        failureReason: "fluid-reserves-limits-failed",
      };
      continue;
    }
    if (
      decodedLimits.pool !== item.request.poolAddress ||
      decodedLimits.token0 !== item.request.poolTokenAddresses[0] ||
      decodedLimits.token1 !== item.request.poolTokenAddresses[1]
    ) {
      outcomes[item.request.index] = {
        targetId: item.request.target.targetId,
        failureReason: "fluid-reserves-limits-mismatch",
      };
      continue;
    }
    const outputLimits = selectOutputLiquidityLayerLimits(decodedLimits, item.request.swap0to1);
    outcomes[item.request.index] = {
      targetId: item.request.target.targetId,
      proof: {
        blockNumber: input.blockNumber,
        blockHash: input.blockHash,
        dexId: item.dexId,
        poolAddress: item.request.poolAddress,
        factoryAddress: item.request.deployment.factoryAddress,
        factoryCodeHash: item.request.runtimeEvidence.factoryCodeHash,
        liquidityLayerAddress: item.request.deployment.liquidityLayerAddress,
        liquidityLayerCodeHash: item.request.runtimeEvidence.liquidityLayerCodeHash,
        reservesResolverAddress: item.request.deployment.reservesResolverAddress,
        reservesResolverCodeHash: item.request.runtimeEvidence.reservesResolverCodeHash,
        resolverFactoryCallData: item.request.runtimeEvidence.resolverFactoryCallData,
        resolverFactoryReturnData: item.request.runtimeEvidence.resolverFactoryReturnData,
        resolverLiquidityCallData: item.request.runtimeEvidence.resolverLiquidityCallData,
        resolverLiquidityReturnData: item.request.runtimeEvidence.resolverLiquidityReturnData,
        reservesResolverFactoryCallData: item.request.runtimeEvidence.reservesResolverFactoryCallData,
        reservesResolverFactoryReturnData: item.request.runtimeEvidence.reservesResolverFactoryReturnData,
        reservesResolverLiquidityCallData: item.request.runtimeEvidence.reservesResolverLiquidityCallData,
        reservesResolverLiquidityReturnData: item.request.runtimeEvidence.reservesResolverLiquidityReturnData,
        dexIdCallData: item.request.dexIdCallData.toLowerCase(),
        dexIdReturnData: item.dexIdReturnData,
        dexAddressCallData: item.dexAddressCallData.toLowerCase(),
        dexAddressReturnData,
        dexTokensCallData: item.request.dexTokensCallData.toLowerCase(),
        dexTokensReturnData: item.dexTokensReturnData,
        reservesAdjustedCallData: item.request.reservesAdjustedCallData.toLowerCase(),
        reservesAdjustedReturnData: reservesResult.returnData.toLowerCase(),
        outputWithdrawableLimitRaw: outputLimits.withdrawable.toString(),
        outputBorrowableLimitRaw: outputLimits.borrowable.toString(),
        outputLiquidityLayerCapRaw: outputLimits.cap.toString(),
        poolTokenAddresses: item.request.poolTokenAddresses,
      },
    };
  }

  return outcomes;
}

export type FluidDexQuoteOutcome = EvmSingleCallQuoteOutcome;

export interface FluidDexQuoteRequest {
  target: DexMeasuredExecutionTarget;
  inputUsd: number;
  endpointAddress: `0x${string}`;
  /** Same-block Liquidity Layer output-token cap (`withdrawable + borrowable`) in raw token units. */
  outputLiquidityLayerCapRaw: bigint;
}

export interface FluidDexQuoteBatchInput {
  requests: readonly FluidDexQuoteRequest[];
  blockNumber: number;
  blockHash: `0x${string}`;
  chainRpcs: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  rpcBudget?: DexMeasuredExecutionRpcBudget;
}

export function encodeFluidDexEstimateSwapIn(
  target: DexMeasuredExecutionTarget,
  amountInRaw: bigint,
): `0x${string}` {
  const validated = validateFluidDexTarget(target);
  if (!validated) throw new Error(`Invalid Fluid DEX target ${target.targetId}`);
  return encodeFunctionData({
    abi: FLUID_DEX_RESOLVER_ABI,
    functionName: "estimateSwapIn",
    args: [validated.poolAddress, validated.swap0to1, amountInRaw, 0n],
  });
}

function encodeFluidDexDirectSwapIn(
  poolAddress: `0x${string}`,
  swap0to1: boolean,
  amountInRaw: bigint,
): { target: `0x${string}`; callData: `0x${string}` } {
  return {
    target: poolAddress,
    callData: encodeFunctionData({
      abi: FLUID_DEX_POOL_SWAP_IN_ABI,
      functionName: "swapIn",
      args: [swap0to1, amountInRaw, 0n, FLUID_ADDRESS_DEAD],
    }),
  };
}

function decodeEstimateSwapInResult(data: `0x${string}`): bigint {
  return decodeFunctionResult({
    abi: FLUID_DEX_RESOLVER_ABI,
    functionName: "estimateSwapIn",
    data,
  });
}

/**
 * Classifies a direct same-block `pool.swapIn(..., ADDRESS_DEAD)` call used to
 * disambiguate `DexResolver.estimateSwapIn(...) === 0`. Only known Fluid pause,
 * limit, or reserve-exhaustion reverts (or explicit `FluidDexSwapResult(0)`)
 * certify measured zero capacity; empty reverts, OOG, and unknown errors fail
 * closed as unavailable (ADR-28).
 */
export function classifyFluidZeroDisambiguationResult(
  result: EvmMulticall3Result,
): { ok: true; reason: string } | { ok: false; reason: string } {
  if (result.success) return { ok: false, reason: "fluid-zero-unexpected-success" };
  if (result.returnData === "0x") return { ok: false, reason: "fluid-zero-empty-revert" };
  try {
    const decoded = decodeErrorResult({
      abi: FLUID_DEX_POOL_SWAP_IN_ABI,
      data: result.returnData,
    });
    if (decoded.errorName === "FluidDexError") {
      const errorId = decoded.args[0];
      return FLUID_ZERO_CAPACITY_ERROR_IDS.has(errorId)
        ? { ok: true, reason: `fluid-dex-error:${errorId}` }
        : { ok: false, reason: `fluid-zero-unexpected-error:${errorId}` };
    }
    if (decoded.errorName === "Panic") {
      const code = decoded.args[0];
      return code === FLUID_RESERVE_UNDERFLOW_PANIC_CODE
        ? { ok: true, reason: "fluid-reserve-underflow-panic-0x11" }
        : { ok: false, reason: `fluid-zero-unexpected-panic:0x${code.toString(16)}` };
    }
    if (decoded.errorName === "FluidDexSwapResult") {
      return decoded.args[0] === 0n
        ? { ok: true, reason: "fluid-swap-result-zero" }
        : { ok: false, reason: "fluid-zero-disambiguation-mismatch" };
    }
    return { ok: false, reason: "fluid-zero-unknown-revert" };
  } catch {
    return { ok: false, reason: "fluid-zero-unknown-revert" };
  }
}

export async function quoteFluidDexRequests(
  input: FluidDexQuoteBatchInput,
): Promise<FluidDexQuoteOutcome[]> {
  const zeroCandidates = new Map<
    number,
    { target: DexMeasuredExecutionTarget; amountInRaw: bigint; poolAddress: `0x${string}`; swap0to1: boolean }
  >();

  const decodePoint = (
    request: EncodedEvmSingleCallQuoteRequest,
    result: EvmMulticall3Result,
  ): DexMeasuredRawQuotePoint | null => {
    if (!result.success || result.returnData === "0x") return null;
    const sourceRequest = input.requests[request.index];
    if (!sourceRequest || sourceRequest.outputLiquidityLayerCapRaw < 0n) return null;
    try {
      const estimatedOutRaw = decodeEstimateSwapInResult(result.returnData);
      if (estimatedOutRaw > sourceRequest.outputLiquidityLayerCapRaw) {
        return materializeEvmQuotePoint({
          amountInRaw: request.amountInRaw,
          amountOutRaw: 0n,
          callData: request.callData,
          returnData: result.returnData,
          tokenIn: request.target.tokenIn,
          tokenOut: request.target.tokenOut,
          adapterMetadata: {
            liquidityLayerCapped: true,
            estimatedAmountOutRaw: estimatedOutRaw.toString(),
            outputLiquidityLayerCapRaw: sourceRequest.outputLiquidityLayerCapRaw.toString(),
          },
        });
      }
      if (estimatedOutRaw === 0n) {
        const validated = validateFluidDexTarget(request.target);
        if (!validated) return null;
        zeroCandidates.set(request.index, {
          target: request.target,
          amountInRaw: request.amountInRaw,
          poolAddress: validated.poolAddress,
          swap0to1: validated.swap0to1,
        });
      }
      return materializeEvmQuotePoint({
        amountInRaw: request.amountInRaw,
        amountOutRaw: estimatedOutRaw,
        callData: request.callData,
        returnData: result.returnData,
        tokenIn: request.target.tokenIn,
        tokenOut: request.target.tokenOut,
        adapterMetadata: {
          swapExhaustedOrPaused: estimatedOutRaw === 0n,
        },
      });
    } catch {
      return null;
    }
  };

  const outcomes = await executeEvmSingleCallQuotes(input, {
    maxRawAmount: MAX_UINT256,
    isValidTarget: (target) => validateFluidDexTarget(target) != null,
    encodeCall: encodeFluidDexEstimateSwapIn,
    decodePoint,
    executeMulticall: fluidDexQuoteMulticallExecutor,
    retryFailedCallsIndividually: true,
    emptyRevert: "failure",
  });

  if (zeroCandidates.size === 0) return outcomes;

  const disambiguationItems = [...zeroCandidates.entries()]
    .filter(([index]) => !outcomes[index]?.failureReason && outcomes[index]?.point != null)
    .map(([origIndex, candidate], planIndex) => {
      const encoded = encodeFluidDexDirectSwapIn(
        candidate.poolAddress,
        candidate.swap0to1,
        candidate.amountInRaw,
      );
      return {
        origIndex,
        planIndex,
        candidate,
        plan: {
          index: planIndex,
          label: `${origIndex}:zero-disambiguate`,
          chain: candidate.target.chain,
          blockNumber: input.blockNumber,
          blockHash: input.blockHash,
          call: {
            label: `${origIndex}:zero-disambiguate`,
            target: encoded.target,
            callData: encoded.callData,
            allowFailure: true,
          },
        },
      };
    });

  if (disambiguationItems.length === 0) return outcomes;

  const directReads: Array<{ result?: EvmMulticall3Result; failureReason?: string } | null> = Array.from(
    { length: disambiguationItems.length },
    () => null,
  );
  await executeEvmQuotePlan({
    plans: disambiguationItems.map((item) => item.plan),
    outcomes: directReads,
    chainRpcs: input.chainRpcs,
    signal: input.signal,
    rpcBudget: input.rpcBudget,
    spec: {
      batchSize: FLUID_DEX_MULTICALL_BATCH_SIZE,
      executeMulticall: fluidDexQuoteMulticallExecutor,
      adaptive: {
        failedAttemptAccounting: "single-call",
        unattemptedResult: "failure-result",
        retryFailedCallsIndividually: false,
      },
      materializeTransportFailure: (_plan, reason) => ({
        failureReason: reason ?? "fluid-zero-disambiguation-rpc-unavailable",
      }),
      resolveResult: (_plan, result) => ({ result }),
    },
  });

  // If a multi-call batch produced empty revert data (0x), retry that call
  // individually once to rule out batch-level gas pressure before failing closed.
  if (disambiguationItems.length > 1) {
    const emptyRetryItems = disambiguationItems.filter(
      (item) =>
        !directReads[item.planIndex]?.failureReason &&
        directReads[item.planIndex]?.result?.success === false &&
        directReads[item.planIndex]?.result?.returnData === "0x",
    );
    if (emptyRetryItems.length > 0) {
      const retryReads: Array<{ result?: EvmMulticall3Result; failureReason?: string } | null> = Array.from(
        { length: emptyRetryItems.length },
        () => null,
      );
      await executeEvmQuotePlan({
        plans: emptyRetryItems.map((item, retryIndex) => ({ ...item.plan, index: retryIndex })),
        outcomes: retryReads,
        chainRpcs: input.chainRpcs,
        signal: input.signal,
        rpcBudget: input.rpcBudget,
        spec: {
          batchSize: 1,
          executeMulticall: fluidDexQuoteMulticallExecutor,
          adaptive: {
            failedAttemptAccounting: "single-call",
            unattemptedResult: "failure-result",
            retryFailedCallsIndividually: false,
          },
          materializeTransportFailure: (_plan, reason) => ({
            failureReason: reason ?? "fluid-zero-disambiguation-rpc-unavailable",
          }),
          resolveResult: (_plan, result) => ({ result }),
        },
      });
      emptyRetryItems.forEach((item, retryIndex) => {
        directReads[item.planIndex] = retryReads[retryIndex] ?? directReads[item.planIndex];
      });
    }
  }

  for (const item of disambiguationItems) {
    const outcome = outcomes[item.origIndex]!;
    const read = directReads[item.planIndex];
    if (read?.failureReason || !read?.result) {
      outcomes[item.origIndex] = {
        targetId: outcome.targetId,
        inputUsd: outcome.inputUsd,
        failureReason: read?.failureReason ?? "fluid-zero-disambiguation-rpc-unavailable",
      };
      continue;
    }
    const verdict = classifyFluidZeroDisambiguationResult(read.result);
    if (!verdict.ok) {
      outcomes[item.origIndex] = {
        targetId: outcome.targetId,
        inputUsd: outcome.inputUsd,
        failureReason: verdict.reason,
      };
      continue;
    }
    if (outcome.point) {
      outcome.point = {
        ...outcome.point,
        adapterMetadata: {
          ...outcome.point.adapterMetadata,
          swapExhaustedOrPaused: true,
          zeroDisambiguationReason: verdict.reason,
        },
      };
    }
  }

  return outcomes;
}

function validateSimpleResolverAddressCall(
  abi: typeof FLUID_DEX_RESOLVER_ABI | typeof FLUID_DEX_RESERVES_RESOLVER_ABI,
  functionName: "FACTORY" | "LIQUIDITY",
  callData: string,
  returnData: string,
  expectedAddress: string,
): boolean {
  try {
    const decoded = decodeFunctionData({ abi, data: callData as `0x${string}` });
    return (
      decoded.functionName === functionName &&
      decodeResolverAddress(functionName, returnData as `0x${string}`) === expectedAddress
    );
  } catch {
    return false;
  }
}

/** Decode-bound proof validation for FluidDexResolver, DexReservesResolver, pool binding, and quotes. */
export function validateFluidDexProfileProof(profile: DexMeasuredExecutionProfile): string[] {
  const issues = new Set<string>();
  const deployment = getFluidDexDeployment(profile.chain);
  const validatedTarget = validateFluidDexTarget(profile);
  if (!deployment) {
    issues.add("unsupported-deployment");
  } else if (
    profile.executionEndpoint.address !== deployment.endpointAddress ||
    profile.executionEndpoint.codeHash !== deployment.expectedCodeHash
  ) {
    issues.add("execution-endpoint-identity-mismatch");
  }
  if (!validatedTarget) issues.add("invalid-fluid-target");

  const proof = profile.fluidDexPoolProof;
  if (!deployment || !proof) {
    issues.add("fluid-pool-proof-missing");
    return [...issues];
  }
  if (
    proof.blockNumber !== profile.blockNumber ||
    proof.blockHash !== profile.blockHash ||
    proof.poolAddress !== validatedTarget?.poolAddress ||
    proof.factoryAddress !== deployment.factoryAddress ||
    proof.factoryCodeHash !== deployment.expectedFactoryCodeHash ||
    proof.liquidityLayerAddress !== deployment.liquidityLayerAddress ||
    proof.liquidityLayerCodeHash !== deployment.expectedLiquidityLayerCodeHash ||
    proof.reservesResolverAddress !== deployment.reservesResolverAddress ||
    proof.reservesResolverCodeHash !== deployment.expectedReservesResolverCodeHash ||
    proof.poolTokenAddresses.length !== 2 ||
    proof.poolTokenAddresses[0] !== validatedTarget?.poolTokenAddresses[0] ||
    proof.poolTokenAddresses[1] !== validatedTarget?.poolTokenAddresses[1]
  ) {
    issues.add("fluid-runtime-or-pool-identity-mismatch");
  }
  if (
    !validateSimpleResolverAddressCall(
      FLUID_DEX_RESOLVER_ABI,
      "FACTORY",
      proof.resolverFactoryCallData,
      proof.resolverFactoryReturnData,
      deployment.factoryAddress,
    ) ||
    !validateSimpleResolverAddressCall(
      FLUID_DEX_RESOLVER_ABI,
      "LIQUIDITY",
      proof.resolverLiquidityCallData,
      proof.resolverLiquidityReturnData,
      deployment.liquidityLayerAddress,
    ) ||
    !validateSimpleResolverAddressCall(
      FLUID_DEX_RESERVES_RESOLVER_ABI,
      "FACTORY",
      proof.reservesResolverFactoryCallData,
      proof.reservesResolverFactoryReturnData,
      deployment.factoryAddress,
    ) ||
    !validateSimpleResolverAddressCall(
      FLUID_DEX_RESERVES_RESOLVER_ABI,
      "LIQUIDITY",
      proof.reservesResolverLiquidityCallData,
      proof.reservesResolverLiquidityReturnData,
      deployment.liquidityLayerAddress,
    )
  ) {
    issues.add("fluid-runtime-binding-mismatch");
  }

  let verifiedOutputCapRaw: bigint | null = null;
  try {
    const decodedIdCall = decodeFunctionData({
      abi: FLUID_DEX_RESOLVER_ABI,
      data: proof.dexIdCallData as `0x${string}`,
    });
    const decodedAddrCall = decodeFunctionData({
      abi: FLUID_DEX_RESOLVER_ABI,
      data: proof.dexAddressCallData as `0x${string}`,
    });
    const decodedTokensCall = decodeFunctionData({
      abi: FLUID_DEX_RESOLVER_ABI,
      data: proof.dexTokensCallData as `0x${string}`,
    });
    const decodedReservesCall = decodeFunctionData({
      abi: FLUID_DEX_RESERVES_RESOLVER_ABI,
      data: proof.reservesAdjustedCallData as `0x${string}`,
    });
    const decodedId = decodeDexId(proof.dexIdReturnData as `0x${string}`);
    const decodedAddr = decodeResolverAddress("getDexAddress", proof.dexAddressReturnData as `0x${string}`);
    const decodedTokens = decodeDexTokens(proof.dexTokensReturnData as `0x${string}`);
    const decodedLimits = decodePoolReservesAdjustedLimits(proof.reservesAdjustedReturnData as `0x${string}`);
    if (
      decodedIdCall.functionName !== "getDexId" ||
      String(decodedIdCall.args[0]).toLowerCase() !== proof.poolAddress ||
      decodedAddrCall.functionName !== "getDexAddress" ||
      decodedAddrCall.args[0] !== BigInt(proof.dexId) ||
      decodedTokensCall.functionName !== "getDexTokens" ||
      String(decodedTokensCall.args[0]).toLowerCase() !== proof.poolAddress ||
      decodedReservesCall.functionName !== "getPoolReservesAdjusted" ||
      String(decodedReservesCall.args[0]).toLowerCase() !== proof.poolAddress ||
      decodedId !== proof.dexId ||
      decodedAddr !== proof.poolAddress ||
      decodedTokens == null ||
      decodedTokens[0] !== proof.poolTokenAddresses[0] ||
      decodedTokens[1] !== proof.poolTokenAddresses[1] ||
      decodedLimits == null ||
      decodedLimits.pool !== proof.poolAddress ||
      decodedLimits.token0 !== proof.poolTokenAddresses[0] ||
      decodedLimits.token1 !== proof.poolTokenAddresses[1]
    ) {
      issues.add("fluid-pool-binding-mismatch");
    } else if (validatedTarget) {
      const expectedLimits = selectOutputLiquidityLayerLimits(decodedLimits, validatedTarget.swap0to1);
      if (
        expectedLimits.withdrawable.toString() !== proof.outputWithdrawableLimitRaw ||
        expectedLimits.borrowable.toString() !== proof.outputBorrowableLimitRaw ||
        expectedLimits.cap.toString() !== proof.outputLiquidityLayerCapRaw
      ) {
        issues.add("fluid-reserves-limits-mismatch");
      } else {
        verifiedOutputCapRaw = expectedLimits.cap;
      }
    }
  } catch {
    issues.add("fluid-pool-binding-decode-failed");
  }

  for (const point of profile.quoteProof) {
    try {
      const decodedCall = decodeFunctionData({
        abi: FLUID_DEX_RESOLVER_ABI,
        data: point.callData as `0x${string}`,
      });
      if (decodedCall.functionName !== "estimateSwapIn") {
        issues.add("wrong-function-selector");
        continue;
      }
      const [dex, swap0to1, amountIn, amountOutMin] = decodedCall.args;
      if (
        dex.toLowerCase() !== validatedTarget?.poolAddress ||
        swap0to1 !== validatedTarget?.swap0to1 ||
        amountIn.toString() !== point.amountInRaw ||
        amountOutMin !== 0n
      ) {
        issues.add("fluid-call-data-mismatch");
      }
      if (point.reverted) {
        if (
          point.amountOutRaw !== "0" ||
          point.outputUsd !== 0 ||
          point.costBps !== 10_000 ||
          point.passesCostBound
        ) {
          issues.add("invalid-revert-proof");
        }
        try {
          decodeEstimateSwapInResult(point.returnData as `0x${string}`);
          issues.add("revert-data-decodes-as-success");
        } catch {
          // Revert payload must not decode as a successful estimateSwapIn uint256.
        }
      } else {
        const estimatedOut = decodeEstimateSwapInResult(point.returnData as `0x${string}`);
        if (verifiedOutputCapRaw != null && estimatedOut > verifiedOutputCapRaw) {
          if (
            point.amountOutRaw !== "0" ||
            point.outputUsd !== 0 ||
            point.costBps !== 10_000 ||
            point.passesCostBound
          ) {
            issues.add("fluid-liquidity-layer-cap-exceeded");
          }
        } else if (estimatedOut.toString() !== point.amountOutRaw) {
          issues.add("fluid-return-data-mismatch");
        }
      }
    } catch {
      issues.add("abi-decode-failed");
    }
  }

  return [...issues];
}
