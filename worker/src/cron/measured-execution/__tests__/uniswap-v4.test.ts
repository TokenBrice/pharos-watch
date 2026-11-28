import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  parseAbiParameters,
} from "viem/utils";

const rpcMocks = vi.hoisted(() => ({
  fetchEvmCodeStatusAtBlock: vi.fn(),
  fetchEvmMulticall3Aggregate3AtBlock: vi.fn(),
}));

vi.mock("../../../lib/evm-rpc", () => ({
  fetchEvmCodeStatusAtBlock: rpcMocks.fetchEvmCodeStatusAtBlock,
  fetchEvmMulticall3Aggregate3AtBlock:
    rpcMocks.fetchEvmMulticall3Aggregate3AtBlock,
}));

import { buildDexMeasuredExecutionTargetId } from "@shared/types/measured-execution";
import {
  buildUniswapV4MeasuredExecutionTarget,
  type UniswapV4ExecutionCandidate,
} from "../inventory";
import {
  buildDexMeasuredExecutionProfile,
  createDexMeasuredExecutionRpcBudget,
} from "../profiles";
import {
  UNISWAP_V4_ADAPTER_PROFILE_ID,
  UNISWAP_V4_HOOK_FREE_ADDRESS,
  computeUniswapV4PoolId,
  computeUniswapV4SpotBoundAmountOut,
  getUniswapV4Deployment,
  quoteUniswapV4Requests,
  resolveUniswapV4PoolBindings,
  validateUniswapV4ProfileProof,
  verifyUniswapV4Deployment,
} from "../uniswap-v4";
import {
  DEX_MEASURED_CAPACITY_NOTIONALS_USD,
} from "@shared/types/measured-execution";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-observation-assembly";
import { isOperationalDexMeasuredFailure } from "../evidence-reader";
import { toMaturePublicProfile } from "./profile.test-support";

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const BLOCK = 25_618_353;
const DEMANDED_GRID_USD = [
  1_000,
  ...DEX_MEASURED_CAPACITY_NOTIONALS_USD,
] as const;
const POOL_ID = computeUniswapV4PoolId({
  currency0: USDC,
  currency1: USDT,
  feePips: 100,
  tickSpacing: 1,
  hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
});

function candidate(
  hookAddress: `0x${string}` = UNISWAP_V4_HOOK_FREE_ADDRESS,
): UniswapV4ExecutionCandidate {
  return {
    chain: "ethereum",
    poolId: POOL_ID,
    feePips: 100,
    tickSpacing: 1,
    hookAddress,
    activeLiquidity: "1000000",
    tvlUsd: 20_000_000,
    token0Price: 1,
    token1Price: 1,
    tokens: [
      { address: USDC, symbol: "USDC", decimals: 6 },
      { address: USDT, symbol: "USDT", decimals: 6 },
    ],
  };
}

function target() {
  const result = buildUniswapV4MeasuredExecutionTarget({
    stablecoinId: "usdc-circle",
    identityMatch: "exact-pool-id",
    candidate: candidate(),
    stablecoinPriceById: new Map([
      ["usdc-circle", 1],
      ["usdt-tether", 1],
    ]),
    chainAddressToId: new Map([
      [`ethereum:${USDC}`, "usdc-circle"],
      [`ethereum:${USDT}`, "usdt-tether"],
    ]),
    retainedTvlUsd: 20_000_000,
    capturedAt: 1_785_000_000,
  });
  if (!result) throw new Error("missing V4 target fixture");
  return result;
}

async function runV4ProofScenario({
  amountOutRaw,
  quoteSuccess = true,
  measuredTarget = target(),
  notionals = DEMANDED_GRID_USD,
  sqrtPriceX96 = 2n ** 96n,
}: {
  amountOutRaw: bigint | ((amountIn: bigint) => bigint);
  quoteSuccess?: boolean;
  measuredTarget?: ReturnType<typeof target>;
  notionals?: readonly number[];
  sqrtPriceX96?: bigint;
}): Promise<{
  target: ReturnType<typeof target>;
  quotes: readonly [
    ...(Awaited<ReturnType<typeof quoteUniswapV4Requests>>[number] & {
      point: NonNullable<Awaited<ReturnType<typeof quoteUniswapV4Requests>>[number]["point"]>;
    })[],
  ];
  profile: ReturnType<typeof buildDexMeasuredExecutionProfile>;
}> {
  const deployment = getUniswapV4Deployment("ethereum");
  if (!deployment) throw new Error("missing V4 deployment");
  const poolManagerAbi = parseAbi([
    "function poolManager() view returns (address)",
  ]);
  const poolManagerCallData = encodeFunctionData({
    abi: poolManagerAbi,
    functionName: "poolManager",
  });
  const poolManagerReturnData = encodeAbiParameters(
    parseAbiParameters("address"),
    [deployment.poolManagerAddress],
  );
  const slot0ReturnData = encodeAbiParameters(
    parseAbiParameters(
      "uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee",
    ),
    [sqrtPriceX96, 0, 0, 100],
  );
  const liquidityReturnData = encodeAbiParameters(
    parseAbiParameters("uint128 liquidity"),
    [9_000_000_000_000n],
  );
  const quoterAbi = parseAbi([
    "function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)",
  ]);
  rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(
    async (_chain: string, calls: Array<{ label: string; callData: `0x${string}` }>) =>
      calls.map((call) => ({
        label: call.label,
        success: quoteSuccess
          ? true
          : !call.label.includes(measuredTarget.targetId),
        returnData: call.label.endsWith(":slot0")
          ? slot0ReturnData
          : call.label.endsWith(":liquidity")
            ? liquidityReturnData
            : (() => {
                const decoded = decodeFunctionData({
                  abi: quoterAbi,
                  data: call.callData,
                });
                const params = decoded.args[0] as { exactAmount: bigint };
                return encodeAbiParameters(
                  parseAbiParameters("uint256 amountOut,uint256 gasEstimate"),
                  [
                    typeof amountOutRaw === "function" ? amountOutRaw(params.exactAmount) : amountOutRaw * params.exactAmount / 1_000_000_000n,
                    130_000n,
                  ],
                );
              })(),
      })),
  );

  const runtimeEvidence = {
    poolManagerCodeHash: deployment.expectedPoolManagerCodeHash,
    stateViewCodeHash: deployment.expectedStateViewCodeHash,
    quoterCodeHash: deployment.expectedCodeHash,
    quoterPoolManagerCallData: poolManagerCallData,
    quoterPoolManagerReturnData: poolManagerReturnData,
    stateViewPoolManagerCallData: poolManagerCallData,
    stateViewPoolManagerReturnData: poolManagerReturnData,
  };
  const bindings = await resolveUniswapV4PoolBindings({
    blockHash: `0x${"ab".repeat(32)}`,
    requests: [{ target: measuredTarget, deployment, runtimeEvidence }],
    blockNumber: BLOCK,
    chainRpcs: new Map(),
  });
  const quotes = await quoteUniswapV4Requests({
    blockHash: `0x${"ab".repeat(32)}`,
    requests: notionals.map((inputUsd) => ({
      target: measuredTarget,
      inputUsd,
      endpointAddress: deployment.endpointAddress,
    })),
    blockNumber: BLOCK,
    chainRpcs: new Map(),
  });
  const binding = bindings[0];
  const exactQuotes = quotes.flatMap((quote) => quote.point ? [{ ...quote, point: quote.point }] : []);
  if (!binding?.proof || exactQuotes.length !== notionals.length) {
    throw new Error("missing V4 proof fixture");
  }
  const profile = buildDexMeasuredExecutionProfile({
    blockHash: `0x${"ab".repeat(32)}`,
    target: measuredTarget,
    targetGenerationId: "targets",
    quoteGenerationId: "quotes",
    quotedAt: measuredTarget.capturedAt + 60,
    blockNumber: BLOCK,
    endpointAddress: deployment.endpointAddress,
    endpointCodeHash: deployment.expectedCodeHash,
    uniswapV4PoolProof: binding.proof,
    points: exactQuotes.map((quote) => quote.point),
  });
  return { target: measuredTarget, quotes: exactQuotes, profile };
}

describe("hook-free Uniswap V4 measured execution", () => {
  beforeEach(() => {
    rpcMocks.fetchEvmCodeStatusAtBlock.mockReset();
    rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mockReset();
  });

  it("rejects a V4 deployment when pinned PoolManager code differs", async () => {
    const deployment = getUniswapV4Deployment("ethereum")!;
    rpcMocks.fetchEvmCodeStatusAtBlock.mockResolvedValue({ status: "available", code: "0x00" });

    await expect(verifyUniswapV4Deployment({
      blockHash: `0x${"ab".repeat(32)}`,
      deployment,
      blockNumber: BLOCK,
      chainRpcs: new Map(),
    })).resolves.toEqual({
      ok: false,
      reason: "pool-manager-code-hash-mismatch",
    });
    expect(rpcMocks.fetchEvmCodeStatusAtBlock).toHaveBeenCalledTimes(1);
    expect(rpcMocks.fetchEvmCodeStatusAtBlock.mock.calls[0]?.[3]).toMatchObject({
      stateBlockHash: `0x${"ab".repeat(32)}`, maxRetries: 0,
    });
  });

  it("reports an absent PoolManager runtime as an integrity barrier, not an unavailable RPC", async () => {
    const deployment = getUniswapV4Deployment("ethereum")!;
    rpcMocks.fetchEvmCodeStatusAtBlock.mockResolvedValue({ status: "absent" });

    const result = await verifyUniswapV4Deployment({
      blockHash: `0x${"ab".repeat(32)}`,
      deployment,
      blockNumber: BLOCK,
      chainRpcs: new Map(),
    });

    expect(result).toEqual({ ok: false, reason: "pool-manager-code-absent" });
    // A successful `0x` read is deterministic evidence: last-known-good must
    // not resurrect a measured profile for a vanished deployment.
    expect(isOperationalDexMeasuredFailure(result.ok ? null : result.reason)).toBe(false);
  });

  it("builds only a reviewed exact hook-free PoolKey target", () => {
    const measuredTarget = target();
    expect(measuredTarget).toMatchObject({
      adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
      protocol: "uniswap-v4",
      chain: "ethereum",
      poolId: `ethereum:${POOL_ID}`,
      poolTokenAddresses: [USDC, USDT],
      feePips: 100,
      tickSpacing: 1,
      hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    });
    expect(measuredTarget.targetId).toBe(
      buildDexMeasuredExecutionTargetId({
        adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
        stablecoinId: "usdc-circle",
        chain: "ethereum",
        protocol: "uniswap-v4",
        poolId: `ethereum:${POOL_ID}`,
        tokenInAddress: USDC,
        tokenOutAddress: USDT,
        poolTokenAddresses: [USDC, USDT],
        feePips: 100,
        tickSpacing: 1,
        hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
      }),
    );

    expect(
      buildUniswapV4MeasuredExecutionTarget({
        stablecoinId: "usdc-circle",
        identityMatch: "exact-pool-id",
        candidate: candidate("0x0000000000000000000000000000000000000001"),
        stablecoinPriceById: new Map([["usdc-circle", 1]]),
        chainAddressToId: new Map([[`ethereum:${USDC}`, "usdc-circle"]]),
        retainedTvlUsd: 20_000_000,
        capturedAt: 1_785_000_000,
      }),
    ).toBeNull();
  });

  it("rejects zero active liquidity and a favorable direction above the consumer ceiling", () => {
    expect(
      buildUniswapV4MeasuredExecutionTarget({
        stablecoinId: "usdc-circle",
        identityMatch: "exact-pool-id",
        candidate: { ...candidate(), activeLiquidity: "0" },
        stablecoinPriceById: new Map([
          ["usdc-circle", 1],
          ["usdt-tether", 1],
        ]),
        chainAddressToId: new Map([
          [`ethereum:${USDC}`, "usdc-circle"],
          [`ethereum:${USDT}`, "usdt-tether"],
        ]),
        retainedTvlUsd: 20_000_000,
        capturedAt: 1_785_000_000,
      }),
    ).toBeNull();

    expect(
      buildUniswapV4MeasuredExecutionTarget({
        stablecoinId: "usdc-circle",
        identityMatch: "exact-pool-id",
        candidate: { ...candidate(), token0Price: 0.97, token1Price: 1 / 0.97 },
        stablecoinPriceById: new Map([
          ["usdc-circle", 1],
          ["usdt-tether", 1],
        ]),
        chainAddressToId: new Map([
          [`ethereum:${USDC}`, "usdc-circle"],
          [`ethereum:${USDT}`, "usdt-tether"],
        ]),
        retainedTvlUsd: 20_000_000,
        capturedAt: 1_785_000_000,
      }),
    ).toBeNull();
  });

  it.each(["cg_onchain", "gecko_terminal", "dl"] as const)("decode-binds pinned state and admits an exact %s retained pool", async (source) => {
    const { quotes, profile } = await runV4ProofScenario({
      amountOutRaw: 999_500_000n,
    });

    expect(quotes[0].point).toMatchObject({
      amountInRaw: "1000000000",
      amountOutRaw: "999500000",
      passesCostBound: true,
    });
    expect(quotes[0].point.costBps).toBeCloseTo(5, 8);
    expect(validateUniswapV4ProfileProof(profile)).toEqual([]);
    for (const call of rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mock.calls) {
      expect(call[2]).toBe(BLOCK);
      expect(call[3].stateBlockHash).toBe(profile.blockHash);
      expect(call[3].multicallFallbackBlockHash).toBeUndefined();
    }
    const mismatchedHash = { ...profile, blockHash: `0x${"cd".repeat(32)}` };
    expect(validateUniswapV4ProfileProof(mismatchedHash)).toContain("v4-runtime-or-pool-identity-mismatch");
    const measuredExecution = toMaturePublicProfile(profile);
    expect(buildP4DexExitRouteObservations({
      stablecoinId: profile.tokenIn.trackedAssetId!,
      observedAt: profile.quotedAt + 60,
      retainedPools: [{
        poolId: profile.poolId,
        project: "uniswap-v4",
        chain: profile.chain,
        tvlUsd: profile.retainedTvlUsdAtQuote,
        symbol: `${profile.tokenIn.symbol}-${profile.tokenOut.symbol}`,
        poolType: "cg-concentrated",
        source,
        extra: {
          measuredExecution,
          measuredExecutionPhysicalPoolId: profile.poolId,
        },
      }],
    }).coverage).toMatchObject({
      retainedPoolCount: 1,
      scoreEligibleObservationCount: 1,
      scoreEligiblePoolCount: 1,
      scoreEligibleCapabilityPoolCount: 1,
      unsupportedPoolCount: 0,
    });

    profile.uniswapV4PoolProof!.poolId = `0x${"0".repeat(64)}`;
    expect(validateUniswapV4ProfileProof(profile)).toContain(
      "v4-runtime-or-pool-identity-mismatch",
    );
  });

  it("bounds quoted output by the proved pre-trade pool price", async () => {
    // 1,000 USDC in at spot 1.0 with a 1 bp fee can never return more than
    // 999,900,000 raw USDT; the fixture returns one unit above that bound.
    const { profile } = await runV4ProofScenario({
      amountOutRaw: 999_900_001n,
    });

    expect(validateUniswapV4ProfileProof(profile)).toContain(
      "v4-quote-exceeds-pool-spot-bound",
    );

    for (const point of profile.quoteProof) {
      const boundedAmountOut = BigInt(point.amountInRaw) * 9_999n / 10_000n;
      point.amountOutRaw = boundedAmountOut.toString();
      point.returnData = encodeAbiParameters(
        parseAbiParameters("uint256 amountOut,uint256 gasEstimate"),
        [boundedAmountOut, 130_000n],
      );
    }
    expect(validateUniswapV4ProfileProof(profile)).toEqual([]);
  });

  it.each([0n, 2_000_000_000_000_000n])("bounds the XAUt/XRBG rounding allowance with extra output %s", async (extra) => {
    const xaut = "0x68749665ff8d2d112fa859aa293f07a622782f38";
    const xrbg = "0xfe2a78e07b35c79b91baf53bf42d9943fb167b10";
    const { profile } = await runV4ProofScenario({
      measuredTarget: { ...target(), stablecoinId: "xaut-tether", retainedTvlUsd: 200_000,
        poolId: "ethereum:0x05793adaa799635214ce979818de28054a62c77823ee891383ced98efa524b24",
        poolTokenAddresses: [xaut, xrbg],
        tokenIn: { address: xaut, symbol: "XAUt", decimals: 6, referencePriceUsd: 3642.5382690535375, trackedAssetId: "xaut-tether" },
        tokenOut: { address: xrbg, symbol: "XRBG", decimals: 18, referencePriceUsd: 117.12134647418893 } },
      notionals: [1_000, 100_000],
      sqrtPriceX96: 5_600_000n * 2n ** 96n,
      amountOutRaw: (amountIn) => amountIn === 274_533n ? 8_537_038_683_476_593_813n : 853_708_203_792_782_134_633n + extra,
    });
    expect(profile.quoteProof.map((point) => point.amountInRaw)).toEqual(["274533", "27453383"]);
    if (!extra) {
      expect(profile.quoteProof[0]!.costBps).toBeCloseTo(1.274934, 6);
      expect(profile.quoteProof[1]!.costBps).toBeCloseTo(1.254387, 6);
    }
    expect(validateUniswapV4ProfileProof(profile)).toEqual(extra ? ["non-monotonic-quote-curve"] : []);
  });

  it("bounds both swap directions from sqrtPriceX96", () => {
    // sqrtPriceX96 = 2 * 2^96 encodes 4 token1 raw units per token0 raw unit.
    const sqrtPriceX96 = 2n * 2n ** 96n;
    expect(
      computeUniswapV4SpotBoundAmountOut({
        amountInRaw: 1_000_000n,
        sqrtPriceX96,
        lpFeePips: 0,
        zeroForOne: true,
      }),
    ).toBe(4_000_000n);
    expect(
      computeUniswapV4SpotBoundAmountOut({
        amountInRaw: 1_000_000n,
        sqrtPriceX96,
        lpFeePips: 0,
        zeroForOne: false,
      }),
    ).toBe(250_000n);
    expect(
      computeUniswapV4SpotBoundAmountOut({
        amountInRaw: 1_000_000n,
        sqrtPriceX96,
        lpFeePips: 3_000,
        zeroForOne: true,
      }),
    ).toBe(3_988_000n);
    expect(
      computeUniswapV4SpotBoundAmountOut({
        amountInRaw: 1_000_000n,
        sqrtPriceX96: 0n,
        lpFeePips: 0,
        zeroForOne: true,
      }),
    ).toBeNull();
  });

  it("accepts V4 quote-shaped revert payloads as zero-execution proof points", async () => {
    const { quotes, profile } = await runV4ProofScenario({
      amountOutRaw: 999_500_000n,
      quoteSuccess: false,
    });

    expect(quotes[0].point).toMatchObject({
      amountOutRaw: "0",
      outputUsd: 0,
      passesCostBound: false,
      reverted: true,
    });
    expect(validateUniswapV4ProfileProof(profile)).toEqual([]);
  });

  it("fragments a failed V4 transport batch and recovers successful quotes", async () => {
    const measuredTarget = target();
    const deployment = getUniswapV4Deployment("ethereum");
    if (!deployment) throw new Error("missing V4 deployment");
    const quoteReturnData = encodeAbiParameters(
      parseAbiParameters("uint256 amountOut,uint256 gasEstimate"),
      [999_500_000n, 130_000n],
    );
    rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(
      async (_chain: string, calls: Array<{ label: string }>) =>
        calls.length === 8
          ? null
          : calls.map((call) => ({
              label: call.label,
              success: true,
              returnData: quoteReturnData,
            })),
    );

    const outcomes = await quoteUniswapV4Requests({
      blockHash: `0x${"ab".repeat(32)}`,
      requests: Array.from({ length: 8 }, (_, index) => ({
        target: { ...measuredTarget, targetId: `${measuredTarget.targetId}-${index}` },
        inputUsd: 1_000 + index,
        endpointAddress: deployment.endpointAddress,
      })),
      blockNumber: BLOCK,
      chainRpcs: new Map(),
    });

    expect(outcomes).toEqual(Array.from({ length: 8 }, (_, index) => expect.objectContaining({
      targetId: `${measuredTarget.targetId}-${index}`,
      inputUsd: 1_000 + index,
      point: expect.objectContaining({ amountOutRaw: "999500000", outputUsd: 999.5 }),
    })));
    expect(
      rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mock.calls.map(
        (call) => call[1].length,
      ),
    ).toEqual([8, 4, 4]);
  });

  it("fragments a failed V4 binding transport batch without losing sibling proofs", async () => {
    const measuredTarget = target();
    const deployment = getUniswapV4Deployment("ethereum");
    if (!deployment) throw new Error("missing V4 deployment");
    const slot0ReturnData = encodeAbiParameters(
      parseAbiParameters("uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee"),
      [2n ** 96n, 0, 0, 100],
    );
    const liquidityReturnData = encodeAbiParameters(
      parseAbiParameters("uint128 liquidity"),
      [9_000_000_000_000n],
    );
    rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(
      async (_chain: string, calls: Array<{ label: string }>) =>
        calls.length === 16
          ? null
          : calls.map((call) => ({
              label: call.label,
              success: true,
              returnData: call.label.endsWith(":slot0")
                ? slot0ReturnData
                : liquidityReturnData,
            })),
    );
    const poolManagerCallData = "0x1234" as const;
    const poolManagerReturnData = "0x5678" as const;
    const runtimeEvidence = {
      poolManagerCodeHash: deployment.expectedPoolManagerCodeHash,
      stateViewCodeHash: deployment.expectedStateViewCodeHash,
      quoterCodeHash: deployment.expectedCodeHash,
      quoterPoolManagerCallData: poolManagerCallData,
      quoterPoolManagerReturnData: poolManagerReturnData,
      stateViewPoolManagerCallData: poolManagerCallData,
      stateViewPoolManagerReturnData: poolManagerReturnData,
    };

    const outcomes = await resolveUniswapV4PoolBindings({
      blockHash: `0x${"ab".repeat(32)}`,
      requests: Array.from({ length: 8 }, (_, index) => ({
        target: { ...measuredTarget, targetId: `${measuredTarget.targetId}-${index}` },
        deployment,
        runtimeEvidence,
      })),
      blockNumber: BLOCK,
      chainRpcs: new Map(),
    });

    expect(outcomes).toEqual(Array.from({ length: 8 }, (_, index) =>
      expect.objectContaining({
        targetId: `${measuredTarget.targetId}-${index}`,
        proof: expect.objectContaining({ poolId: POOL_ID }),
      }),
    ));
    expect(
      rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mock.calls.map(
        (call) => call[1].length,
      ),
    ).toEqual([16, 8, 8]);
  });

  it("keeps a terminal V4 transport failure operationally degraded", async () => {
    const measuredTarget = target();
    const deployment = getUniswapV4Deployment("ethereum");
    if (!deployment) throw new Error("missing V4 deployment");
    rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mockResolvedValue(null);

    const [outcome] = await quoteUniswapV4Requests({
      blockHash: `0x${"ab".repeat(32)}`,
      requests: [{
        target: measuredTarget,
        inputUsd: 1_000,
        endpointAddress: deployment.endpointAddress,
      }],
      blockNumber: BLOCK,
      chainRpcs: new Map(),
    });

    expect(outcome).toEqual({
      targetId: measuredTarget.targetId,
      inputUsd: 1_000,
      failureReason: "quoter-rpc-unavailable",
    });
    expect(rpcMocks.fetchEvmMulticall3Aggregate3AtBlock).toHaveBeenCalledTimes(1);
    expect(rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mock.calls[0]?.[3]).toMatchObject({
      stateBlockHash: `0x${"ab".repeat(32)}`,
    });
  });

  it("does not fragment a V4 batch after request-budget exhaustion", async () => {
    const measuredTarget = target();
    const deployment = getUniswapV4Deployment("ethereum");
    if (!deployment) throw new Error("missing V4 deployment");
    rpcMocks.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(
      async (
        _chain: string,
        _calls: unknown,
        _blockNumber: number,
        options: { beforeRequest?: () => boolean },
      ) => {
        options.beforeRequest?.();
        return null;
      },
    );
    const rpcBudget = createDexMeasuredExecutionRpcBudget({
      maxRequests: 0,
      deadlineMs: Date.now() + 60_000,
    });

    const outcomes = await quoteUniswapV4Requests({
      blockHash: `0x${"ab".repeat(32)}`,
      requests: Array.from({ length: 8 }, (_, index) => ({
        target: { ...measuredTarget, targetId: `${measuredTarget.targetId}-${index}` },
        inputUsd: 1_000 + index,
        endpointAddress: deployment.endpointAddress,
      })),
      blockNumber: BLOCK,
      chainRpcs: new Map(),
      rpcBudget,
    });

    expect(outcomes).toEqual(Array.from({ length: 8 }, (_, index) => ({
      targetId: `${measuredTarget.targetId}-${index}`,
      inputUsd: 1_000 + index,
      failureReason: "request-budget-exhausted",
    })));
    expect(rpcMocks.fetchEvmMulticall3Aggregate3AtBlock).toHaveBeenCalledTimes(1);
  });
});
