import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, keccak256, parseAbi } from "viem/utils";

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
  type EvmSingleCallQuoteBatchInput,
  type EvmSingleCallQuoteOutcome,
  createEvmQuotePlanMulticallExecutor,
  executeEvmQuotePlan,
  executeEvmSingleCallQuotes,
  materializeEvmQuotePoint,
} from "./evm-quote-plan";

export const FLUID_DEX_ADAPTER_PROFILE_ID = FLUID_DEX_DEPLOYMENT.adapterProfileId;

const FLUID_NATIVE_TOKEN_ADDRESS = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

const FLUID_DEX_RESOLVER_ABI = parseAbi([
  "function FACTORY() view returns (address)",
  "function LIQUIDITY() view returns (address)",
  "function getDexId(address dex_) view returns (uint256)",
  "function getDexAddress(uint256 dexId_) view returns (address)",
  "function getDexTokens(address dex_) view returns (address token0_, address token1_)",
  "function estimateSwapIn(address dex_, bool swap0to1_, uint256 amountIn_, uint256 amountOutMin_) payable returns (uint256 amountOut_)",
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

export interface FluidDexRuntimeEvidence {
  resolverCodeHash: `0x${string}`;
  factoryCodeHash: `0x${string}`;
  liquidityLayerCodeHash: `0x${string}`;
  resolverFactoryCallData: `0x${string}`;
  resolverFactoryReturnData: `0x${string}`;
  resolverLiquidityCallData: `0x${string}`;
  resolverLiquidityReturnData: `0x${string}`;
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
      multicallBatchSize: 2,
    },
  );
  input.rpcBudget?.recordChainResult(input.deployment.chain, bindingResults != null);
  if (bindingResults == null) return { ok: false, reason: "runtime-binding-unavailable" };
  const byLabel = new Map(bindingResults.map((result) => [result.label, result]));
  const factoryBinding = byLabel.get("resolver-factory");
  const liquidityBinding = byLabel.get("resolver-liquidity");
  if (
    !factoryBinding?.success ||
    !liquidityBinding?.success ||
    decodeResolverAddress("FACTORY", factoryBinding.returnData) !== input.deployment.factoryAddress ||
    decodeResolverAddress("LIQUIDITY", liquidityBinding.returnData) !== input.deployment.liquidityLayerAddress
  ) {
    return { ok: false, reason: "runtime-binding-mismatch" };
  }
  return {
    ok: true,
    codeHash: resolverCodeHash,
    runtimeEvidence: {
      resolverCodeHash,
      factoryCodeHash,
      liquidityLayerCodeHash,
      resolverFactoryCallData: resolverFactoryCallData.toLowerCase() as `0x${string}`,
      resolverFactoryReturnData: factoryBinding.returnData.toLowerCase() as `0x${string}`,
      resolverLiquidityCallData: resolverLiquidityCallData.toLowerCase() as `0x${string}`,
      resolverLiquidityReturnData: liquidityBinding.returnData.toLowerCase() as `0x${string}`,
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
        resolverFactoryCallData: item.request.runtimeEvidence.resolverFactoryCallData,
        resolverFactoryReturnData: item.request.runtimeEvidence.resolverFactoryReturnData,
        resolverLiquidityCallData: item.request.runtimeEvidence.resolverLiquidityCallData,
        resolverLiquidityReturnData: item.request.runtimeEvidence.resolverLiquidityReturnData,
        dexIdCallData: item.request.dexIdCallData.toLowerCase(),
        dexIdReturnData: item.dexIdReturnData,
        dexAddressCallData: item.dexAddressCallData.toLowerCase(),
        dexAddressReturnData: addrResult.returnData.toLowerCase(),
        dexTokensCallData: item.request.dexTokensCallData.toLowerCase(),
        dexTokensReturnData: item.dexTokensReturnData,
        poolTokenAddresses: item.request.poolTokenAddresses,
      },
    };
  }

  return outcomes;
}

export type FluidDexQuoteOutcome = EvmSingleCallQuoteOutcome;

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

function decodeEstimateSwapInResult(data: `0x${string}`): bigint {
  return decodeFunctionResult({
    abi: FLUID_DEX_RESOLVER_ABI,
    functionName: "estimateSwapIn",
    data,
  });
}

function decodeQuotePoint(
  request: EncodedEvmSingleCallQuoteRequest,
  result: EvmMulticall3Result,
): DexMeasuredRawQuotePoint | null {
  if (!result.success || result.returnData === "0x") return null;
  try {
    const amountOutRaw = decodeEstimateSwapInResult(result.returnData);
    return materializeEvmQuotePoint({
      amountInRaw: request.amountInRaw,
      amountOutRaw,
      callData: request.callData,
      returnData: result.returnData,
      tokenIn: request.target.tokenIn,
      tokenOut: request.target.tokenOut,
      adapterMetadata: {
        swapExhaustedOrPaused: amountOutRaw === 0n,
      },
    });
  } catch {
    return null;
  }
}

export async function quoteFluidDexRequests(
  input: EvmSingleCallQuoteBatchInput,
): Promise<FluidDexQuoteOutcome[]> {
  return executeEvmSingleCallQuotes(input, {
    maxRawAmount: MAX_UINT256,
    isValidTarget: (target) => validateFluidDexTarget(target) != null,
    encodeCall: encodeFluidDexEstimateSwapIn,
    decodePoint: decodeQuotePoint,
    executeMulticall: fluidDexQuoteMulticallExecutor,
    retryFailedCallsIndividually: true,
    emptyRevert: "failure",
  });
}

function validateSimpleResolverAddressCall(
  functionName: "FACTORY" | "LIQUIDITY",
  callData: string,
  returnData: string,
  expectedAddress: string,
): boolean {
  try {
    const decoded = decodeFunctionData({ abi: FLUID_DEX_RESOLVER_ABI, data: callData as `0x${string}` });
    return (
      decoded.functionName === functionName &&
      decodeResolverAddress(functionName, returnData as `0x${string}`) === expectedAddress
    );
  } catch {
    return false;
  }
}

/** Decode-bound proof validation for FluidDexResolver runtime, pool binding, and quotes. */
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
    proof.poolTokenAddresses.length !== 2 ||
    proof.poolTokenAddresses[0] !== validatedTarget?.poolTokenAddresses[0] ||
    proof.poolTokenAddresses[1] !== validatedTarget?.poolTokenAddresses[1]
  ) {
    issues.add("fluid-runtime-or-pool-identity-mismatch");
  }
  if (
    !validateSimpleResolverAddressCall(
      "FACTORY",
      proof.resolverFactoryCallData,
      proof.resolverFactoryReturnData,
      deployment.factoryAddress,
    ) ||
    !validateSimpleResolverAddressCall(
      "LIQUIDITY",
      proof.resolverLiquidityCallData,
      proof.resolverLiquidityReturnData,
      deployment.liquidityLayerAddress,
    )
  ) {
    issues.add("fluid-runtime-binding-mismatch");
  }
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
    const decodedId = decodeDexId(proof.dexIdReturnData as `0x${string}`);
    const decodedAddr = decodeResolverAddress("getDexAddress", proof.dexAddressReturnData as `0x${string}`);
    const decodedTokens = decodeDexTokens(proof.dexTokensReturnData as `0x${string}`);
    if (
      decodedIdCall.functionName !== "getDexId" ||
      String(decodedIdCall.args[0]).toLowerCase() !== proof.poolAddress ||
      decodedAddrCall.functionName !== "getDexAddress" ||
      decodedAddrCall.args[0] !== BigInt(proof.dexId) ||
      decodedTokensCall.functionName !== "getDexTokens" ||
      String(decodedTokensCall.args[0]).toLowerCase() !== proof.poolAddress ||
      decodedId !== proof.dexId ||
      decodedAddr !== proof.poolAddress ||
      decodedTokens == null ||
      decodedTokens[0] !== proof.poolTokenAddresses[0] ||
      decodedTokens[1] !== proof.poolTokenAddresses[1]
    ) {
      issues.add("fluid-pool-binding-mismatch");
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
        const amountOut = decodeEstimateSwapInResult(point.returnData as `0x${string}`);
        if (amountOut.toString() !== point.amountOutRaw) {
          issues.add("fluid-return-data-mismatch");
        }
      }
    } catch {
      issues.add("abi-decode-failed");
    }
  }

  return [...issues];
}
