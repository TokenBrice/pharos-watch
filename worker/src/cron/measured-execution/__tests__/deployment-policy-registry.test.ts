import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeFunctionResult, keccak256, parseAbi } from "viem/utils";
import * as pol from "@shared/lib/measured-execution-deployment-policies";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";
import { FLUID_SWAP_STATUS_MAX_AGE_SEC } from "@shared/lib/fluid-swap-status";
import { FLUID_DEX_ADAPTER_PROFILE_ID } from "@shared/lib/p4-exit-route-capability-policy";
import { validateMeasuredExecutionProfile } from "@shared/lib/p4-exit-route-measured-profile-validation";
import * as me from "@shared/types/measured-execution";
import { getCurveStableSwapNgPolicy } from "../curve-stableswap-ng";
import { getUniswapV4Deployment } from "../uniswap-v4";
import * as fluid from "../fluid-dex";
import * as inv from "../inventory";
import { buildDexMeasuredExecutionProfile } from "../profiles";
import { CURVE_R3_METAPOOL_POLICIES } from "@shared/lib/curve-composite-policies";
import { getDexMeasuredExecutionDeployment, isDexMeasuredExecutionDeploymentScoreEligible } from "../registry";
import * as adm from "../admission";
import * as rpc from "../../../lib/evm-rpc";

type Tgt = me.DexMeasuredExecutionTarget;
const { CURVE_STABLESWAP_DEPLOYMENT, UNISWAP_V4_DEPLOYMENT, UNISWAP_V4_REVIEWED_DEPLOYMENTS, getReviewedUniswapV4Deployment } = pol;
const { isDexMeasuredExecutionTargetScoreEligible, resolveTargetDeployment } = adm;
vi.mock("../../../lib/evm-rpc", async (o) => ({ ...(await o<typeof rpc>()), fetchEvmCodeStatusAtBlock: vi.fn(), fetchEvmMulticall3Aggregate3AtBlock: vi.fn() }));

describe("measured deployment policy registry", () => {
  it("collects pinned shadow cohorts without admitting them to scoring", () => {
    const targets = [
      ...["bsc", "base", "arbitrum", "polygon", "tempo"].map((chain) => ({
        adapterProfileId: UNISWAP_V4_DEPLOYMENT.adapterProfileId, chain, poolId: `${chain}:0x${"ab".repeat(32)}`,
      })),
      ...["base", "xlayer"].map((chain) => ({
        adapterProfileId: "uniswap-v3-quoter-v2", chain, poolId: `${chain}:0x${"ab".repeat(20)}`,
      })),
    ] as Tgt[];
    for (const target of targets) {
      expect(resolveTargetDeployment(target)).not.toBeNull();
      expect(isDexMeasuredExecutionTargetScoreEligible(target)).toBe(false);
      const deployment = getUniswapV4Deployment(target.chain);
      if (target.adapterProfileId === UNISWAP_V4_DEPLOYMENT.adapterProfileId) {
        expect(deployment).toMatchObject({ mode: "shadow", scoreEligible: false });
        expect(deployment?.expectedCodeHash).toMatch(/^0x[0-9a-f]{64}$/);
        expect(deployment?.poolManagerAddress).toMatch(/^0x[0-9a-f]{40}$/);
        expect(deployment?.stateViewAddress).toMatch(/^0x[0-9a-f]{40}$/);
      } else {
        const quoter = getDexMeasuredExecutionDeployment(target.adapterProfileId, target.chain);
        expect(quoter?.factoryAddress).toMatch(/^0x[0-9a-f]{40}$/);
        expect(quoter?.expectedCodeHash).toMatch(/^0x[0-9a-f]{64}$/);
      }
    }
    expect(getUniswapV4Deployment("ethereum")).toMatchObject({ mode: "active", scoreEligible: true });
    expect(getUniswapV4Deployment("unsupported-chain")).toBeNull();
    expect(getCurveStableSwapNgPolicy("etherlink", "0x" + "ab".repeat(20))).toBeNull();
  });

  it("projects every reviewed V4 lifecycle and pin into the Worker without independent chain authority", () => {
    for (const reviewed of UNISWAP_V4_REVIEWED_DEPLOYMENTS) {
      expect(getReviewedUniswapV4Deployment(` ${reviewed.chain.toUpperCase()} `)).toBe(reviewed);
      expect(getUniswapV4Deployment(reviewed.chain)).toMatchObject({
        chain: reviewed.chain, mode: reviewed.mode, scoreEligible: reviewed.scoreEligible,
        endpointAddress: reviewed.quoterAddress, expectedCodeHash: reviewed.quoterCodeHash,
        poolManagerAddress: reviewed.poolManagerAddress,
        expectedPoolManagerCodeHash: reviewed.poolManagerCodeHash,
        stateViewAddress: reviewed.stateViewAddress, expectedStateViewCodeHash: reviewed.stateViewCodeHash,
      });
    }
    expect(getReviewedUniswapV4Deployment("unichain")).toBeNull();
    expect(getUniswapV4Deployment("unichain")).toBeNull();
  });

  it.each([
    ["hybra-v3-quoter-v2", "hyperevm"],
    ["xswap-v3-quoter-v2", "xdc"],
  ])("refuses the retired %s measured deployment", (adapterProfileId, chain) => {
    expect(getDexMeasuredExecutionDeployment(adapterProfileId, chain)).toBeNull();
    const target = { adapterProfileId, chain } as Tgt;
    expect(resolveTargetDeployment(target)).toBeNull();
    expect(isDexMeasuredExecutionTargetScoreEligible(target)).toBe(false);
  });

  it("keeps legacy Ethereum factory/3Crv policies on one reviewed template", () => {
    const policies = CURVE_R3_METAPOOL_POLICIES.filter((policy) =>
      ["alusd-alchemix", "lusd-liquity", "ousd-origin-protocol"].includes(
        policy.stablecoinId,
      ));

    expect(policies).toHaveLength(3);
    for (const policy of policies) {
      expect(policy).toMatchObject({
        chain: "ethereum",
        expectedRegistryId: "factory",
        factoryArrayEncoding: "legacy-fixed",
        implementationBinding: "factory-lookup",
        inputIndex: 0,
        outputIndex: 2,
        metapool: {
          basePoolBinding: "factory-get-base-pool",
          basePoolAddress: CURVE_STABLESWAP_DEPLOYMENT.poolAddress,
          expectedBasePoolCodeHash: CURVE_STABLESWAP_DEPLOYMENT.poolCodeHash,
          basePoolTokens: CURVE_STABLESWAP_DEPLOYMENT.poolTokens,
        },
      });
      expect(policy.poolTokens[0].trackedAssetId).toBe(policy.stablecoinId);
      expect(policy.executionTokens[0]).toEqual(policy.poolTokens[0]);
    }
  });
});

const expectScoreEligible = (adapter: string, chain: string, eligible: boolean) => expect(isDexMeasuredExecutionDeploymentScoreEligible(adapter, chain)).toBe(eligible);

describe("measured execution deployment registry", () => {
  it("activates the owner-ratified QuoterV2 cohorts", () => {
    expectScoreEligible("uniswap-v3-quoter-v2", "ethereum", true);
    expectScoreEligible("uniswap-v3-quoter-v2", "Ethereum", true);
    expectScoreEligible("uniswap-v3-quoter-v2", "CeLo", true);
    expectScoreEligible("uniswap-v3-quoter-v2", "optimism", false);
    expectScoreEligible("pancakeswap-v3-quoter-v2", "bsc", true);
    expectScoreEligible("aerodrome-slipstream-quoter-v2", "base", true);
  });

  it("keeps unratified deployments shadow-only fail-closed", () => {
    expectScoreEligible("uniswap-v3-quoter-v2", "linea", false);
    expectScoreEligible("uniswap-v3-quoter-v2", "bsc", false);
    expectScoreEligible("uniswap-v3-quoter-v2", "base", false);
    expectScoreEligible("raydium", "solana", false);
    expectScoreEligible("", "", false);
  });

  it("keeps the retired Optimism Uniswap QuoterV2 lane unscheduled", () => {
    expect(getDexMeasuredExecutionDeployment("uniswap-v3-quoter-v2", "Optimism")).toBeNull();
  });

  it.each([
    {
      adapterProfileId: "uniswap-v3-quoter-v2",
      protocol: "uniswap-v3",
      chain: "monad",
      endpointAddress: "0x661e93cca42afacb172121ef892830ca3b70f08d",
      expectedCodeHash: "0xad90650112df6d1329f20af88a7ad67de8249cae2092e2660ced24e647a9a5be",
      factoryAddress: "0x204faca1764b154221e35c0d20abb3c525710498",
      expectedFactoryCodeHash: "0x343475d01b14fa838452aebbc1b600ef871a46233c97effb3260bb9a2597d519",
    },
    {
      adapterProfileId: "pancakeswap-v3-quoter-v2",
      protocol: "pancakeswap",
      chain: "monad",
      endpointAddress: "0xb048bbc1ee6b733fffcfb9e9cef7375518e25997",
      expectedCodeHash: "0x66711e04817b6da9499b9320b3c61c2d492ca4d78c58a798a7b453ba65feb5a6",
      factoryAddress: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
      expectedFactoryCodeHash: "0xf6105f5817b3f67dd0f060fa27c1e23a14d9fca13c6ebd695545ca4d5c0fbe06",
    },
  ] as const)("pins the reviewed Monad $adapterProfileId deployment without granting score eligibility", (expected) => {
    expect(getDexMeasuredExecutionDeployment(expected.adapterProfileId, "MoNaD")).toEqual(expected);
    expect(isDexMeasuredExecutionDeploymentScoreEligible(expected.adapterProfileId, "monad")).toBe(false);
  });
});

const F_ABI = parseAbi(["function FACTORY() returns (address)", "function LIQUIDITY() returns (address)", "function getDexId(address) returns (uint256)", "function getDexAddress(uint256) returns (address)", "function getDexTokens(address) returns (address,address)", "function estimateSwapIn(address,bool,uint256,uint256) returns (uint256)"]);
const [F_BLK, F_TS, F_HASH, F_T0, F_T1, F_POOL] = [26_709_357, 1_798_225_703, "0x27827b536528d781a3776bb6542ab950ecc729013c0a918acbde9a23428a6108", "0x0b2b2b2076d95dda7817e785989fe353fe955ef9", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "0xa2e3a4e2a08b5714fa974ce88466d736bd8b39d9"] as const;
const mkFT = (ov: Partial<Tgt> = {}) => inv.buildMeasuredExecutionTargetValue({
  stablecoinId: "susdai-usdai", adapterProfileId: FLUID_DEX_ADAPTER_PROFILE_ID, protocol: "fluid", chain: "ethereum", poolId: `ethereum:${F_POOL}`, poolTokenAddresses: [F_T0, F_T1],
  tokenIn: { address: F_T0, symbol: "sUSDai", decimals: 18, referencePriceUsd: 1.133867, trackedAssetId: "susdai-usdai" },
  tokenOut: { address: F_T1, symbol: "USDC", decimals: 6, referencePriceUsd: 1, trackedAssetId: "usdc-circle" },
  retainedTvlUsd: 15_240_706, retainedPoolPriceUsd: 1.133867, capturedAt: F_TS, ...ov,
});

describe("fluid-dex measured execution (shadow)", () => {
  beforeEach(() => { vi.mocked(rpc.fetchEvmCodeStatusAtBlock).mockReset(); vi.mocked(rpc.fetchEvmMulticall3Aggregate3AtBlock).mockReset(); });

  it("replays eth:26709357 quotes in shadow mode and fails closed on revert/tamper", async () => {
    for (const r of pol.FLUID_DEX_REVIEWED_DEPLOYMENTS) {
      const t = mkFT({ chain: r.chain, poolId: `${r.chain}:${F_POOL}` });
      expect([pol.getReviewedFluidDexDeployment(r.chain), resolveTargetDeployment(t)?.kind, isDexMeasuredExecutionTargetScoreEligible(t), adm.isDexMeasuredExecutionTargetInLane(t, "shadow"), adm.isDexMeasuredExecutionTargetInLane(t, "active"), pol.buildFluidLiquidityLayerResourceKey(r.chain)]).toEqual([r, "fluid-dex", false, true, false, `fluid-liquidity-layer:${r.chain}:${pol.FLUID_DEX_DEPLOYMENT.liquidityLayerAddress}`]);
    }
    expect(fluid.getFluidDexDeployment("bsc")).toBeNull();
    const dep = fluid.getFluidDexDeployment("ethereum")!, target = mkFT(), ctx = { blockNumber: F_BLK, blockHash: F_HASH, chainRpcs: new Map() };
    const pDep = { ...dep, expectedCodeHash: keccak256("0x6001"), expectedFactoryCodeHash: keccak256("0x6002"), expectedLiquidityLayerCodeHash: keccak256("0x6003") };
    const cMap: Record<string, `0x${string}`> = { [dep.endpointAddress]: "0x6001", [dep.factoryAddress]: "0x6002", [dep.liquidityLayerAddress]: "0x6003" };
    const enc = (fn: "FACTORY" | "LIQUIDITY" | "getDexId" | "getDexTokens" | "getDexAddress" | "estimateSwapIn", res: unknown) => encodeFunctionResult({ abi: F_ABI, functionName: fn, result: res as never });
    const mMc = vi.mocked(rpc.fetchEvmMulticall3Aggregate3AtBlock);
    vi.mocked(rpc.fetchEvmCodeStatusAtBlock).mockImplementation(async (_c, a) => cMap[a.toLowerCase()] ? { status: "available", code: cMap[a.toLowerCase()]! } : { status: "absent" });
    mMc.mockImplementation(async (_c, cs) => cs.map((c) => ({
      label: c.label, success: true,
      returnData: c.label === "resolver-factory" ? enc("FACTORY", dep.factoryAddress) : c.label === "resolver-liquidity" ? enc("LIQUIDITY", dep.liquidityLayerAddress) : c.label.endsWith(":dexId") ? enc("getDexId", 46n) : c.label.endsWith(":dexTokens") ? enc("getDexTokens", [F_T0, F_T1]) : enc("getDexAddress", F_POOL),
    })));
    const v = await fluid.verifyFluidDexDeployment({ deployment: pDep, ...ctx });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(await fluid.verifyFluidDexDeployment({ deployment: dep, ...ctx })).toEqual({ ok: false, reason: "resolver-code-hash-mismatch" });
    const [b] = await fluid.resolveFluidDexPoolBindings({ requests: [{ target, deployment: pDep, runtimeEvidence: v.runtimeEvidence }], ...ctx });
    expect(b?.proof?.dexId).toBe(46);

    const outs = [999_799_663n, 99_978_341_843n, 999_635_754_328n, 0n];
    mMc.mockImplementation(async (_c, cs) => cs.map((c, i) => ({ label: c.label, success: true, returnData: enc("estimateSwapIn", outs[i]!) })));
    const qReq = (ns: number[]) => fluid.quoteFluidDexRequests({ requests: ns.map((inputUsd) => ({ target, inputUsd, endpointAddress: dep.endpointAddress })), ...ctx });
    const qs = await qReq([1e3, 1e5, 1e6, 1e7]);
    expect(qs.map((q) => q.point?.passesCostBound)).toEqual([true, true, true, false]);
    const prof = buildDexMeasuredExecutionProfile({ target, targetGenerationId: "tg", quoteGenerationId: "qg", quotedAt: F_TS, blockNumber: F_BLK, blockHash: F_HASH, endpointAddress: dep.endpointAddress, endpointCodeHash: dep.expectedCodeHash, fluidDexPoolProof: { ...b!.proof!, factoryCodeHash: dep.expectedFactoryCodeHash, liquidityLayerCodeHash: dep.expectedLiquidityLayerCodeHash }, points: qs.map((q) => q.point!) });
    expect([me.validateDexMeasuredExecutionProfile({ profile: prof, quotedTarget: target, currentTarget: target, expectedTargetGenerationId: "tg", expectedQuoteGenerationId: "qg", nowSec: F_TS + 60 }), fluid.validateFluidDexProfileProof(prof)]).toEqual([[], []]);
    expect(fluid.validateFluidDexProfileProof({ ...prof, quoteProof: prof.quoteProof.map((p, i) => (i ? p : { ...p, amountOutRaw: "1" })) })).toContain("fluid-return-data-mismatch");

    const pub = me.toDexMeasuredExecutionPublicProfile(prof), fsA = { status: "active" as const, reason: "fluid-swaps-active" as const, checkedAtSec: F_TS, maxAgeSec: FLUID_SWAP_STATUS_MAX_AGE_SEC, poolAddress: F_POOL };
    const poolIn = { poolId: `ethereum:${F_POOL}`, project: "fluid", chain: "ethereum", tvlUsd: 15_240_706, symbol: "sUSDai-USDC", poolType: "fluid-dex", source: "direct_api" as const, extra: { fluidSwapStatus: fsA, measuredExecution: pub, measuredExecutionPhysicalPoolId: `ethereum:${F_POOL}` } };
    expect(validateMeasuredExecutionProfile(pub, { pool: poolIn, stablecoinId: "susdai-usdai", observedAt: F_TS + 60 })).toEqual([]);
    const obs = buildP4DexExitRouteObservations({ stablecoinId: "susdai-usdai", retainedPools: [poolIn], observedAt: F_TS + 60 });
    expect([obs.observations.length, obs.coverage.unsupportedReasons.shadowMeasuredProfileWithoutGate]).toEqual([0, 1]);

    const rev = `0x08c379a0${encodeAbiParameters([{ type: "string" }], ["FluidDexError"]).slice(2)}` as `0x${string}`;
    mMc.mockImplementation(async (_c, cs) => cs.map((c) => ({ label: c.label, success: false, returnData: c.label.startsWith("0:") ? rev : "0x" as const })));
    const ro = await qReq([1e3, 1e5]);
    expect([ro[0]?.point?.amountOutRaw, ro[0]?.point?.reverted, ro[1]?.failureReason, ro[1]?.point]).toEqual(["0", true, "quoter-empty-revert", undefined]);

    const pRow = { source: "fluid" as const, chain: "ethereum", poolAddress: F_POOL, poolType: "fluid-dex", tokens: [{ address: F_T0, symbol: "sUSDai", decimals: 18 }, { address: F_T1, symbol: "USDC", decimals: 6 }], price: 1.133867, tvlUsd: 15_240_706, volume24hUsd: null, feeRate: null, balances: null };
    const bt = (ps: typeof pRow[], p = false) => inv.buildFluidMeasuredExecutionTargets({ pools: ps, chainAddressToId: new Map([[`ethereum:${F_T0}`, "susdai-usdai"], [`ethereum:${F_T1}`, "usdc-circle"]]), symbolToChainScopedIds: new Map(), stablecoinPriceById: new Map([["susdai-usdai", 1.133867], ["usdc-circle", 1]]), fluidSwapStatuses: new Map([[`ethereum:${F_POOL}`, { observation: p ? { ...fsA, status: "paused" as const, reason: "fluid-swaps-paused" as const } : fsA, fingerprint: null }]]), capturedAt: F_TS }).size;
    expect([bt([pRow, { ...pRow, tvlUsd: 5e3 }, { ...pRow, chain: "bsc" }]), bt([pRow], true)]).toEqual([2, 0]);
    const tot = adm.estimateAdmissionCohortRpcRequestBreakdown([["ethereum", 30], ["arbitrum", 16], ["base", 2], ["polygon", 4]].flatMap(([c, n]) => Array.from({ length: n as number }, (_, i) => mkFT({ chain: c as string, poolId: `${c}:0x${(i + 1).toString(16).padStart(40, "0")}` })))).totalRpcRequests;
    expect(tot <= 160 && tot < adm.MEASURED_EXECUTION_RPC_REQUEST_LIMIT).toBe(true);
  });
});
