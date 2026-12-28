import {
  buildDexMeasuredExecutionTargetId,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import { makeMeasuredTarget } from "@shared/test-utils/measured-execution.test-support";
import { encodeFunctionData, encodeFunctionResult, parseAbi } from "viem/utils";
import { getDexMeasuredExecutionDeployment } from "../registry";
import { quoteQuoterV2Requests, resolveQuoterV2PoolBindings } from "../quoter-v2";
import { type DexMeasuredExecutionRpcBudget, buildDexMeasuredExecutionProfile, type DexMeasuredRawQuotePoint } from "../profiles";
import {
  CURVE_3POOL_STABLESWAP_POLICY,
  CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
  encodeCurveStableSwapGetDy,
} from "../curve-stableswap";
import {
  CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
  CURVE_USDG_USDC_STABLESWAP_NG_POLICY,
  encodeCurveStableSwapNgGetDy,
  type CurveStableSwapNgPoolPolicy,
} from "../curve-stableswap-ng";
import { CURVE_R3_METAPOOL_POLICIES, type CurveMetapoolPolicy } from "@shared/lib/curve-composite-policies";
import {
  encodeCurveCompositeQuote,
} from "../curve-composite";
import {
  UNISWAP_V4_ADAPTER_PROFILE_ID,
  UNISWAP_V4_HOOK_FREE_ADDRESS,
  getUniswapV4Deployment,
} from "../uniswap-v4";

export const CURVE_3POOL_TOKEN_ADDRESSES =
  CURVE_3POOL_STABLESWAP_POLICY.poolTokens.map((token) => token.address);

export function makeCurve3PoolPacket() {
  const policy = CURVE_3POOL_STABLESWAP_POLICY;
  const stablecoinIds = ["dai-makerdao", "usdc-circle", "usdt-tether"];
  const inputIndex = 2;
  const poolId = `ethereum:${policy.poolAddress}`;
  const targets = [0, 1].map((outputIndex): DexMeasuredExecutionTarget => {
    const tokenInPolicy = policy.poolTokens[inputIndex]!;
    const tokenOutPolicy = policy.poolTokens[outputIndex]!;
    const base = {
      schemaVersion: "dex-measured-target-v1" as const,
      stablecoinId: "usdt-tether",
      adapterProfileId: CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
      protocol: "curve",
      chain: "ethereum",
      poolId,
      poolTokenAddresses: CURVE_3POOL_TOKEN_ADDRESSES,
      tokenIn: {
        address: tokenInPolicy.address,
        symbol: tokenInPolicy.symbol,
        decimals: tokenInPolicy.decimals,
        referencePriceUsd: 1,
        trackedAssetId: "usdt-tether",
      },
      tokenOut: {
        address: tokenOutPolicy.address,
        symbol: tokenOutPolicy.symbol,
        decimals: tokenOutPolicy.decimals,
        referencePriceUsd: 1,
        trackedAssetId: stablecoinIds[outputIndex],
      },
      retainedTvlUsd: 160_000_000,
      retainedPoolPriceUsd: 1,
      capturedAt: 1_000,
    };
    return makeMeasuredTarget(base);
  });
  const profiles = targets.map((measuredTarget) => {
    const inputIndex = measuredTarget.poolTokenAddresses!.indexOf(measuredTarget.tokenIn.address);
    const outputIndex = measuredTarget.poolTokenAddresses!.indexOf(measuredTarget.tokenOut.address);
    const points = [1_000, 100_000, 1_000_000, 10_000_000, 25_000_000].map((inputUsd) => {
      const amountInRaw = BigInt(inputUsd) * 10n ** BigInt(measuredTarget.tokenIn.decimals);
      const amountOutRaw =
        BigInt(Math.round(inputUsd * 0.99)) * 10n ** BigInt(measuredTarget.tokenOut.decimals);
      return {
        amountInRaw: amountInRaw.toString(),
        amountOutRaw: amountOutRaw.toString(),
        callData: encodeCurveStableSwapGetDy({ inputIndex, outputIndex, amountInRaw }),
        returnData: `0x${amountOutRaw.toString(16).padStart(64, "0")}` as `0x${string}`,
        inputUsd,
        outputUsd: inputUsd * 0.99,
        costBps: 100,
        passesCostBound: true,
      };
    });
    return buildDexMeasuredExecutionProfile({
      blockHash: `0x${"ab".repeat(32)}`,
      target: measuredTarget,
      targetGenerationId: "curve-target-generation",
      quoteGenerationId: "curve-quote-generation",
      quotedAt: 1_060,
      blockNumber: 25_601_051,
      endpointAddress: policy.poolAddress,
      endpointCodeHash: policy.expectedPoolCodeHash,
      points,
    });
  });
  return { targets, profiles };
}

export function makeCurveCompositeReferenceMaps() {
  const chainAddressToId = new Map([
    ["ethereum:0x865377367054516e17014ccded1e7d814edc9ce4", "dola-inverse-finance"],
    ["ethereum:0x9d39a5de30e57443bff2a8307a4256c8797a3497", "susde-ethena"],
    ["ethereum:0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", "usd1-world-liberty-financial"],
    ["ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "usdc-circle"],
    ["ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7", "usdt-tether"],
    ["avalanche:0xf14f4ce569cb3679e99d5059909e23b07bd2f387", "nxusd-nereus"],
  ]);
  const stablecoinPriceById = new Map([
    ["dola-inverse-finance", 0.996],
    ["susde-ethena", 1.24],
    ["usd1-world-liberty-financial", 0.999],
    ["usdc-circle", 1],
    ["usdt-tether", 0.999],
    ["nxusd-nereus", 0.8094],
  ]);
  for (const policy of CURVE_R3_METAPOOL_POLICIES) {
    if (!stablecoinPriceById.has(policy.stablecoinId)) {
      stablecoinPriceById.set(policy.stablecoinId, 1);
    }
    for (const token of policy.executionTokens) {
      if (token.trackedAssetId) {
        chainAddressToId.set(`${policy.chain}:${token.address}`, token.trackedAssetId);
      }
    }
  }
  return { chainAddressToId, stablecoinPriceById };
}

function makeRoutePacket(
  measuredTarget: DexMeasuredExecutionTarget,
  input: {
    targetGenerationId: string;
    quoteGenerationId: string;
    endpointAddress: `0x${string}`;
    endpointCodeHash: `0x${string}`;
    points: DexMeasuredRawQuotePoint[];
  },
) {
  return {
    measuredTarget,
    profile: buildDexMeasuredExecutionProfile({
      blockHash: `0x${"ab".repeat(32)}`,
      target: measuredTarget,
      ...input,
      quotedAt: 1_060,
      blockNumber: 25_601_359,
    }),
  };
}

export function makeCurveStableSwapNgRoute(policy: CurveStableSwapNgPoolPolicy = CURVE_USDG_USDC_STABLESWAP_NG_POLICY) {
  const measuredTarget = makeMeasuredTarget({
    stablecoinId: policy.stablecoinId,
    adapterProfileId: CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
    protocol: "curve",
    chain: policy.chain,
    poolId: `${policy.chain}:${policy.poolAddress}`,
    poolTokenAddresses: policy.poolTokens.map((token) => token.address),
    tokenIn: { ...policy.poolTokens[policy.inputIndex], referencePriceUsd: 1 },
    tokenOut: { ...policy.poolTokens[policy.outputIndex], referencePriceUsd: 1 },
    retainedTvlUsd: 20_501_133,
    retainedPoolPriceUsd: 1,
    capturedAt: 1_000,
  });
  const points = [1_000, 100_000, 1_000_000, 10_000_000, 25_000_000].map((inputUsd) => {
    const amountInRaw = BigInt(inputUsd) * 10n ** BigInt(measuredTarget.tokenIn.decimals);
    const outputUsd = Math.min(inputUsd * 0.999, 10_325_100);
    const amountOutRaw = BigInt(Math.round(outputUsd * 1_000_000));
    return {
      amountInRaw: amountInRaw.toString(),
      amountOutRaw: amountOutRaw.toString(),
      callData: encodeCurveStableSwapNgGetDy({
        inputIndex: policy.inputIndex,
        outputIndex: policy.outputIndex,
        amountInRaw,
      }),
      returnData: `0x${amountOutRaw.toString(16).padStart(64, "0")}` as `0x${string}`,
      inputUsd,
      outputUsd,
      costBps: Math.max(0, (1 - outputUsd / inputUsd) * 10_000),
      passesCostBound: outputUsd / inputUsd >= 0.98,
    };
  });
  return makeRoutePacket(measuredTarget, {
    targetGenerationId: "curve-ng-target-generation",
    quoteGenerationId: "curve-ng-quote-generation",
    endpointAddress: policy.poolAddress,
    endpointCodeHash: policy.expectedPoolCodeHash,
    points,
  });
}

export function makeCurveCompositeRoute(policy: CurveMetapoolPolicy) {
  const tokenInPolicy = policy.executionTokens[policy.inputIndex]!;
  const tokenOutPolicy = policy.executionTokens[policy.outputIndex]!;
  const measuredTarget = makeMeasuredTarget({
    stablecoinId: policy.stablecoinId,
    adapterProfileId: policy.adapterProfileId,
    protocol: "curve",
    chain: policy.chain,
    poolId: `${policy.chain}:${policy.poolAddress}`,
    poolTokenAddresses: policy.executionTokens.map((token) => token.address),
    tokenIn: { ...tokenInPolicy, trackedAssetId: policy.stablecoinId, referencePriceUsd: 1 },
    tokenOut: { ...tokenOutPolicy, referencePriceUsd: 1 },
    retainedTvlUsd: 1_000_000,
    retainedPoolPriceUsd: 1,
    capturedAt: 1_000,
  });
  const points = [1_000, 100_000, 1_000_000].map((inputUsd) => {
    const amountInRaw = BigInt(inputUsd) * 10n ** BigInt(tokenInPolicy.decimals);
    const outputUsd = inputUsd * 0.999;
    const amountOutRaw = BigInt(Math.round(outputUsd * 10 ** tokenOutPolicy.decimals));
    return {
      amountInRaw: amountInRaw.toString(),
      amountOutRaw: amountOutRaw.toString(),
      callData: encodeCurveCompositeQuote({
        policy,
        inputIndex: policy.inputIndex,
        outputIndex: policy.outputIndex,
        amountInRaw,
      }),
      returnData: `0x${amountOutRaw.toString(16).padStart(64, "0")}` as `0x${string}`,
      inputUsd,
      outputUsd,
      costBps: 10,
      passesCostBound: true,
    };
  });
  return makeRoutePacket(measuredTarget, {
    targetGenerationId: "curve-composite-target-generation",
    quoteGenerationId: "curve-composite-quote-generation",
    endpointAddress: policy.poolAddress,
    endpointCodeHash: policy.expectedPoolCodeHash,
    points,
  });
}

export function makeUniswapV4Route() {
  const deployment = getUniswapV4Deployment("ethereum");
  if (!deployment) throw new Error("missing V4 deployment");
  const poolId = `ethereum:0x${"12".repeat(32)}`;
  const poolTokenAddresses = [
    "0x1111111111111111111111111111111111111111",
    "0x2222222222222222222222222222222222222222",
  ] as const;
  const tokenIn = {
    address: poolTokenAddresses[0],
    symbol: "USDC",
    decimals: 6,
    referencePriceUsd: 1,
    trackedAssetId: "usdc-circle",
  };
  const tokenOut = {
    address: poolTokenAddresses[1],
    symbol: "USDT",
    decimals: 6,
    referencePriceUsd: 1,
    trackedAssetId: "usdt-tether",
  };
  const measuredTarget = makeMeasuredTarget({
    targetId: buildDexMeasuredExecutionTargetId({
      adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
      stablecoinId: "usdc-circle",
      chain: "ethereum",
      protocol: "uniswap-v4",
      poolId,
      tokenInAddress: tokenIn.address,
      tokenOutAddress: tokenOut.address,
      poolTokenAddresses,
      feePips: 100,
      tickSpacing: 1,
      hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    }),
    stablecoinId: "usdc-circle",
    adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
    protocol: "uniswap-v4",
    chain: "ethereum",
    poolId,
    poolTokenAddresses: [...poolTokenAddresses],
    tokenIn,
    tokenOut,
    feePips: 100,
    tickSpacing: 1,
    hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    retainedTvlUsd: 2_000_000,
    capturedAt: 1_000,
  });
  const points = [1_000, 100_000, 1_000_000].map((inputUsd) => {
    const amountInRaw = BigInt(inputUsd) * 1_000_000n;
    const amountOutRaw = BigInt(Math.round(inputUsd * 0.999 * 1_000_000));
    return {
      amountInRaw: amountInRaw.toString(),
      amountOutRaw: amountOutRaw.toString(),
      callData: "0x12" as const,
      returnData: "0x12" as const,
      inputUsd,
      outputUsd: inputUsd * 0.999,
      costBps: 10,
      passesCostBound: true,
    };
  });
  return makeRoutePacket(measuredTarget, {
    targetGenerationId: "v4-target-generation",
    quoteGenerationId: "v4-quote-generation",
    endpointAddress: deployment.endpointAddress,
    endpointCodeHash: deployment.expectedCodeHash,
    points,
  });
}

export function makeCurveQuoteRequests(
  target: DexMeasuredExecutionTarget,
  endpointAddress: `0x${string}`,
  blockNumber: number,
  count: number,
  inputUsd: (index: number) => number = (index) => 1_000 + index,
) {
  return Array.from({ length: count }, (_, index) => ({
    target,
    inputUsd: inputUsd(index),
    blockNumber,
    blockHash: `0x${"ab".repeat(32)}` as const,
    endpointAddress,
  }));
}

export function makeV3Target(options: Partial<Omit<DexMeasuredExecutionTarget, "targetId">> = {}): DexMeasuredExecutionTarget {
  const token = (id: string, symbol: string, digit: string) => ({
    trackedAssetId: id, symbol, decimals: 6, referencePriceUsd: 1, address: "0x" + digit.repeat(40),
  });
  const input = makeMeasuredTarget({
    tokenIn: token("usdc-circle", "USDC", "1"), tokenOut: token("usdt-tether", "USDT", "2"),
    feePips: 100, retainedTvlUsd: 1e5, retainedPoolPriceUsd: 1, capturedAt: 1000, ...options,
  });
  return { ...input, targetId: buildDexMeasuredExecutionTargetId({
    ...input, tokenInAddress: input.tokenIn.address, tokenOutAddress: input.tokenOut.address,
  }) };
}

export function pinnedBlock(blockNumber: number) {
  return { blockHash: `0x${"ab".repeat(32)}` as const, blockNumber, chainRpcs: new Map() };
}

export function pinnedReplay(target: DexMeasuredExecutionTarget, blockNumber: number) {
  const deployment = getDexMeasuredExecutionDeployment(target.adapterProfileId, target.chain)!;
  const { factoryAddress, expectedFactoryCodeHash: factoryCodeHash, endpointAddress } = deployment;
  return {
    target, deployment,
    profile: (poolBindingProof: Parameters<typeof buildDexMeasuredExecutionProfile>[0]["poolBindingProof"],
      points: Parameters<typeof buildDexMeasuredExecutionProfile>[0]["points"]) => buildDexMeasuredExecutionProfile({
      ...pinnedBlock(blockNumber), target, targetGenerationId: "target-generation", quoteGenerationId: "quote-generation",
      quotedAt: target.capturedAt + 60, endpointAddress, endpointCodeHash: deployment.expectedCodeHash, poolBindingProof, points,
    }),
    bind: () => resolveQuoterV2PoolBindings({ ...pinnedBlock(blockNumber), requests: [{ target, factoryAddress, factoryCodeHash }] }),
    quote: (notionals: readonly number[], rpcBudget?: DexMeasuredExecutionRpcBudget) =>
      quoteQuoterV2Requests({
        ...pinnedBlock(blockNumber), rpcBudget, requests: notionals.map(inputUsd => ({ target, inputUsd, endpointAddress })),
      }),
  };
}

const CURVE_PROOF_ABI = parseAbi([
  "function pool_list(uint256) view returns (address)",
  "function coins(uint256) view returns (address)",
  "function decimals() view returns (uint8)",
]);

export function aeroTarget(options: Parameters<typeof makeV3Target>[0] = {}) {
  return makeV3Target({ pricingFactoryAddress: "0xf4fd2e6c5b60c5b365cd1b96dd6245e6d60414c2", ...options,
    adapterProfileId: "aero-slipstream-metaquoter", protocol: "aero-slipstream", feePips: undefined, tickSpacing: 10 });
}

export function factoryMembershipProof(index: number, pool: `0x${string}`) {
  return {
    callData: encodeFunctionData({ abi: CURVE_PROOF_ABI, functionName: "pool_list", args: [BigInt(index)] }),
    returnData: encodeFunctionResult({ abi: CURVE_PROOF_ABI, functionName: "pool_list", result: pool }),
  };
}

export function poolCoinProof(index: number, address: `0x${string}`) {
  return {
    callData: encodeFunctionData({ abi: CURVE_PROOF_ABI, functionName: "coins", args: [BigInt(index)] }),
    returnData: encodeFunctionResult({ abi: CURVE_PROOF_ABI, functionName: "coins", result: address }),
  };
}

export function tokenDecimalsProof(decimals: number) {
  return {
    callData: encodeFunctionData({ abi: CURVE_PROOF_ABI, functionName: "decimals" }),
    returnData: encodeFunctionResult({ abi: CURVE_PROOF_ABI, functionName: "decimals", result: decimals }),
  };
}
