import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeErrorResult, encodeFunctionResult, keccak256, parseAbi } from "viem/utils";
import * as pol from "@shared/lib/measured-execution-deployment-policies";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";
import { FLUID_SWAP_STATUS_MAX_AGE_SEC } from "@shared/lib/fluid-swap-status";
import { DEX_EXECUTION_CAPABILITY_REGISTRY, FLUID_DEX_ADAPTER_PROFILE_ID } from "@shared/lib/p4-exit-route-capability-policy";
import { validateMeasuredExecutionProfile } from "@shared/lib/p4-exit-route-measured-profile-validation";
import * as me from "@shared/types/measured-execution";
import { CURVE_R3_METAPOOL_POLICIES } from "@shared/lib/curve-composite-policies";
import { getCurveStableSwapNgPolicy } from "../curve-stableswap-ng";
import { getUniswapV4Deployment } from "../uniswap-v4";
import * as fluid from "../fluid-dex";
import * as inv from "../inventory";
import { buildDexMeasuredExecutionProfile } from "../profiles";
import { getDexMeasuredExecutionDeployment as getDep, isDexMeasuredExecutionDeploymentScoreEligible as depElig } from "../registry";
import * as adm from "../admission";
import * as rpc from "../../../lib/evm-rpc";
import { buildSafetyScoreV9RouteReviews } from "../../../lib/safety-score-v9/extension-routes";
import fx from "./fixtures/fluid-dex.json";

type Tgt = me.DexMeasuredExecutionTarget;
const { CURVE_STABLESWAP_DEPLOYMENT: C3, UNISWAP_V4_DEPLOYMENT: V4, UNISWAP_V4_REVIEWED_DEPLOYMENTS: V4S, getReviewedUniswapV4Deployment: getV4R } = pol;
const { isDexMeasuredExecutionTargetScoreEligible: isElig, resolveTargetDeployment: resDep } = adm;
vi.mock("../../../lib/evm-rpc", async (o) => ({ ...(await o<typeof rpc>()), fetchEvmCodeStatusAtBlock: vi.fn(), fetchEvmMulticall3Aggregate3AtBlock: vi.fn() }));
const H64 = /^0x[0-9a-f]{64}$/, H40 = /^0x[0-9a-f]{40}$/;

describe("measured deployment policy registry", () => {
  it("pins shadow cohorts, projects V4/3Crv templates, refuses retired/unratified lanes, and pins Monad", () => {
    for (const c of ["bsc", "base", "arbitrum", "polygon", "tempo"]) {
      const t = { adapterProfileId: V4.adapterProfileId, chain: c, poolId: `${c}:0x${"ab".repeat(32)}` } as Tgt, d = getUniswapV4Deployment(c);
      expect([resDep(t) !== null, isElig(t), d?.mode, d?.scoreEligible]).toEqual([true, false, "shadow", false]);
      expect([d?.expectedCodeHash, d?.poolManagerAddress, d?.stateViewAddress]).toEqual([expect.stringMatching(H64), expect.stringMatching(H40), expect.stringMatching(H40)]);
    }
    for (const c of ["base", "xlayer"]) {
      const t = { adapterProfileId: "uniswap-v3-quoter-v2", chain: c, poolId: `${c}:0x${"ab".repeat(20)}` } as Tgt, q = getDep(t.adapterProfileId, c);
      expect([resDep(t) !== null, isElig(t), q?.factoryAddress, q?.expectedCodeHash]).toEqual([true, false, expect.stringMatching(H40), expect.stringMatching(H64)]);
    }
    expect(getUniswapV4Deployment("ethereum")).toMatchObject({ mode: "active", scoreEligible: true });
    expect([getUniswapV4Deployment("unsupported-chain"), getCurveStableSwapNgPolicy("etherlink", `0x${"ab".repeat(20)}`), getV4R("unichain"), getUniswapV4Deployment("unichain"), getDep("uniswap-v3-quoter-v2", "Optimism")]).toEqual([null, null, null, null, null]);
    for (const r of V4S) {
      expect(getV4R(` ${r.chain.toUpperCase()} `)).toBe(r);
      expect(getUniswapV4Deployment(r.chain)).toMatchObject({ chain: r.chain, mode: r.mode, scoreEligible: r.scoreEligible, endpointAddress: r.quoterAddress, expectedCodeHash: r.quoterCodeHash, poolManagerAddress: r.poolManagerAddress, expectedPoolManagerCodeHash: r.poolManagerCodeHash, stateViewAddress: r.stateViewAddress, expectedStateViewCodeHash: r.stateViewCodeHash });
    }
    for (const [a, c] of [["hybra-v3-quoter-v2", "hyperevm"], ["xswap-v3-quoter-v2", "xdc"]] as const) {
      const t = { adapterProfileId: a, chain: c } as Tgt;
      expect([getDep(a, c), resDep(t), isElig(t)]).toEqual([null, null, false]);
    }
    const ps = CURVE_R3_METAPOOL_POLICIES.filter((p) => fx.r3Ids.includes(p.stablecoinId));
    expect(ps).toHaveLength(3);
    for (const p of ps) {
      expect(p).toMatchObject({ chain: "ethereum", expectedRegistryId: "factory", factoryArrayEncoding: "legacy-fixed", implementationBinding: "factory-lookup", inputIndex: 0, outputIndex: 2, metapool: { basePoolBinding: "factory-get-base-pool", basePoolAddress: C3.poolAddress, expectedBasePoolCodeHash: C3.poolCodeHash, basePoolTokens: C3.poolTokens } });
      expect([p.poolTokens[0].trackedAssetId, p.executionTokens[0]]).toEqual([p.stablecoinId, p.poolTokens[0]]);
    }
    const qc = fx.quoterCases as [string, string, boolean][];
    expect(qc.map(([a, c]) => depElig(a, c))).toEqual(qc.map(([, , e]) => e));
    for (const pin of fx.monadPins) expect([getDep(pin.adapterProfileId, "MoNaD"), depElig(pin.adapterProfileId, "monad")]).toEqual([pin, false]);
  });
});

const F_ABI = parseAbi(fx.abi);
const mkFT = (ov: Partial<Tgt> = {}) => inv.buildMeasuredExecutionTargetValue({ ...(fx.target as unknown as Parameters<typeof inv.buildMeasuredExecutionTargetValue>[0]), adapterProfileId: FLUID_DEX_ADAPTER_PROFILE_ID, ...ov });
const enc = (fn: string, res: unknown) => encodeFunctionResult({ abi: F_ABI, functionName: fn as never, result: res as never });
const mkRes = (w1: bigint, b1: bigint) => enc("getPoolReservesAdjusted", { pool: fx.pool, token0: fx.t0, token1: fx.t1, fee: 100n, centerPrice: 10n ** 27n, collateralReserves: [0n, 0n, 0n, 0n], debtReserves: [0n, 0n, 0n, 0n, 0n, 0n], limits: { withdrawableToken0: [0n, 0n, 0n], withdrawableToken1: [w1, w1, 0n], borrowableToken0: [0n, 0n, 0n], borrowableToken1: [b1, b1, 0n] } });

describe("fluid-dex measured execution (shadow)", () => {
  beforeEach(() => { vi.mocked(rpc.fetchEvmCodeStatusAtBlock).mockReset(); vi.mocked(rpc.fetchEvmMulticall3Aggregate3AtBlock).mockReset(); });

  it("replays pinned quotes, enforces Liquidity Layer caps, disambiguates zero (ADR-28), and wires sharedResourceKey", async () => {
    for (const r of pol.FLUID_DEX_REVIEWED_DEPLOYMENTS) {
      const t = mkFT({ chain: r.chain, poolId: `${r.chain}:${fx.pool}` });
      expect([pol.getReviewedFluidDexDeployment(r.chain), resDep(t)?.kind, isElig(t), adm.isDexMeasuredExecutionTargetInLane(t, "shadow"), adm.isDexMeasuredExecutionTargetInLane(t, "active"), pol.buildFluidLiquidityLayerResourceKey(r.chain)]).toEqual([r, "fluid-dex", false, true, false, `fluid-liquidity-layer:${r.chain}:${pol.FLUID_DEX_DEPLOYMENT.liquidityLayerAddress}`]);
    }
    expect(fluid.getFluidDexDeployment("bsc")).toBeNull();
    const dep = fluid.getFluidDexDeployment("ethereum")!, target = mkFT(), ctx = { blockNumber: fx.blockNumber, blockHash: fx.blockHash as `0x${string}`, chainRpcs: new Map() };
    const pDep = { ...dep, expectedCodeHash: keccak256("0x6001"), expectedReservesResolverCodeHash: keccak256("0x6004"), expectedFactoryCodeHash: keccak256("0x6002"), expectedLiquidityLayerCodeHash: keccak256("0x6003") };
    const cMap: Record<string, `0x${string}`> = { [dep.endpointAddress]: "0x6001", [dep.factoryAddress]: "0x6002", [dep.liquidityLayerAddress]: "0x6003", [dep.reservesResolverAddress]: "0x6004" };
    const mMc = vi.mocked(rpc.fetchEvmMulticall3Aggregate3AtBlock);
    vi.mocked(rpc.fetchEvmCodeStatusAtBlock).mockImplementation(async (_c, a) => cMap[a.toLowerCase()] ? { status: "available", code: cMap[a.toLowerCase()]! } : { status: "absent" });
    mMc.mockImplementation(async (_c, cs) => cs.map((c) => ({ label: c.label, success: true, returnData: c.label.endsWith("factory") ? enc("FACTORY", dep.factoryAddress) : c.label.endsWith("liquidity") ? enc("LIQUIDITY", dep.liquidityLayerAddress) : c.label.endsWith(":dexId") ? enc("getDexId", BigInt(fx.dexId)) : c.label.endsWith(":dexTokens") ? enc("getDexTokens", [fx.t0, fx.t1]) : c.label.endsWith(":reservesAdjusted") ? mkRes(BigInt(fx.withdrawable), BigInt(fx.borrowable)) : enc("getDexAddress", fx.pool) })));
    const v = await fluid.verifyFluidDexDeployment({ deployment: pDep, ...ctx });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(await fluid.verifyFluidDexDeployment({ deployment: dep, ...ctx })).toEqual({ ok: false, reason: "resolver-code-hash-mismatch" });
    const [b] = await fluid.resolveFluidDexPoolBindings({ requests: [{ target, deployment: pDep, runtimeEvidence: v.runtimeEvidence }], ...ctx });
    expect([b?.proof?.dexId, b?.proof?.outputLiquidityLayerCapRaw]).toEqual([fx.dexId, fx.withdrawable]);

    const mkErr = (e: string, a: bigint) => encodeErrorResult({ abi: F_ABI, errorName: e as never, args: [a] as never });
    const outs = fx.outs.map((x) => BigInt(x));
    mMc.mockImplementation(async (_c, cs) => cs.map((c, i) => c.label.endsWith(":zero-disambiguate") ? { label: c.label, success: false, returnData: mkErr("Panic", 0x11n) } : { label: c.label, success: true, returnData: enc("estimateSwapIn", outs[i]!) }));
    const qReq = (ns: number[], cap = BigInt(fx.withdrawable)) => fluid.quoteFluidDexRequests({ requests: ns.map((inputUsd) => ({ target, inputUsd, endpointAddress: dep.endpointAddress, outputLiquidityLayerCapRaw: cap })), ...ctx });
    const qs = await qReq([1e3, 1e5, 1e6, 1e7]);
    expect(qs.map((q) => q.point?.passesCostBound)).toEqual([true, true, true, false]);
    const proof = { ...b!.proof!, factoryCodeHash: dep.expectedFactoryCodeHash, liquidityLayerCodeHash: dep.expectedLiquidityLayerCodeHash, reservesResolverCodeHash: dep.expectedReservesResolverCodeHash };
    const prof = buildDexMeasuredExecutionProfile({ target, targetGenerationId: "tg", quoteGenerationId: "qg", quotedAt: fx.blockTs, blockNumber: fx.blockNumber, blockHash: ctx.blockHash, endpointAddress: dep.endpointAddress, endpointCodeHash: dep.expectedCodeHash, fluidDexPoolProof: proof, points: qs.map((q) => q.point!) });
    expect([me.validateDexMeasuredExecutionProfile({ profile: prof, quotedTarget: target, currentTarget: target, expectedTargetGenerationId: "tg", expectedQuoteGenerationId: "qg", nowSec: fx.blockTs + 60 }), fluid.validateFluidDexProfileProof(prof)]).toEqual([[], []]);
    expect(fluid.validateFluidDexProfileProof({ ...prof, quoteProof: prof.quoteProof.map((p, i) => (i ? p : { ...p, amountOutRaw: "1" })) })).toContain("fluid-return-data-mismatch");
    const bare = { ...prof, quoteProof: prof.quoteProof.map(({ directZeroProof: _, ...p }) => p) };
    expect([fluid.validateFluidDexProfileProof(bare), me.toDexMeasuredExecutionPublicProfile(bare).fluidDexPoolProvenance?.uncappedZeroQuotes]).toEqual([["fluid-direct-zero-proof-invalid"], [{ amountInRaw: prof.quoteProof[3]!.amountInRaw }]]);

    // Liquidity Layer cap bounds over-quotes & rejects uncapped tamper
    mMc.mockImplementation(async (_c, cs) => cs.map((c) => ({ label: c.label, success: true, returnData: enc("estimateSwapIn", BigInt(fx.capTest.overCapOut)) })));
    const [capped] = await qReq([25e6], BigInt(fx.capTest.borrowable));
    expect([capped?.point?.amountOutRaw, capped?.point?.passesCostBound, capped?.point?.adapterMetadata?.liquidityLayerCapped]).toEqual(["0", false, true]);
    const capProof = { ...proof, reservesAdjustedReturnData: mkRes(0n, BigInt(fx.capTest.borrowable)), outputWithdrawableLimitRaw: "0", outputBorrowableLimitRaw: fx.capTest.borrowable, outputLiquidityLayerCapRaw: fx.capTest.borrowable };
    expect(fluid.validateFluidDexProfileProof({ ...prof, fluidDexPoolProof: capProof, quoteProof: [{ ...capped!.point!, amountOutRaw: fx.capTest.overCapOut, outputUsd: 24_992_902.37, costBps: 0.28, passesCostBound: true }] })).toContain("fluid-liquidity-layer-cap-exceeded");

    // ADR-28 zero disambiguation: paused=zero, empty/unknown=unavailable
    for (const [rd, ok, why] of [[mkErr("FluidDexError", 51_043n), true, undefined], ["0x", false, "fluid-zero-empty-revert"], [mkErr("FluidDexError", 51_001n), false, "fluid-zero-unexpected-error:51001"]] as const) {
      mMc.mockImplementation(async (_c, cs) => cs.map((c) => c.label.endsWith(":zero-disambiguate") ? { label: c.label, success: false, returnData: rd } : { label: c.label, success: true, returnData: enc("estimateSwapIn", 0n) }));
      const [z] = await qReq([1e3]);
      expect([z?.point != null, z?.failureReason]).toEqual([ok, why]);
    }

    // Shadow isolation + end-to-end sharedResourceKey -> routeReview physicalResourceKeys
    const pub = me.toDexMeasuredExecutionPublicProfile(prof), fsA = { status: "active" as const, reason: "fluid-swaps-active" as const, checkedAtSec: fx.blockTs, maxAgeSec: FLUID_SWAP_STATUS_MAX_AGE_SEC, poolAddress: fx.pool };
    const poolIn = { poolId: `ethereum:${fx.pool}`, project: "fluid", chain: "ethereum", tvlUsd: fx.target.retainedTvlUsd, symbol: "sUSDai-USDC", poolType: "fluid-dex", source: "direct_api" as const, extra: { fluidSwapStatus: fsA, measuredExecution: pub, measuredExecutionPhysicalPoolId: `ethereum:${fx.pool}` } };
    const p4 = (p: typeof prof) => validateMeasuredExecutionProfile(me.toDexMeasuredExecutionPublicProfile(p), { pool: poolIn, stablecoinId: "susdai-usdai", observedAt: fx.blockTs + 60 });
    expect([p4(prof), p4(bare)]).toEqual([[], ["unproven-fluid-zero-quote"]]);
    expect([buildP4DexExitRouteObservations({ stablecoinId: "susdai-usdai", retainedPools: [poolIn], observedAt: fx.blockTs + 60 }).coverage.unsupportedReasons.shadowMeasuredProfileWithoutGate, pub.fluidDexPoolProvenance?.outputLiquidityLayerCapRaw]).toEqual([1, fx.withdrawable]);
    const reg = DEX_EXECUTION_CAPABILITY_REGISTRY.find((r) => r.profileId === FLUID_DEX_ADAPTER_PROFILE_ID)! as { lifecycle: string };
    try {
      reg.lifecycle = "active";
      const e2e = buildP4DexExitRouteObservations({ stablecoinId: "susdai-usdai", retainedPools: [poolIn], observedAt: fx.blockTs + 60 }), expKey = pol.buildFluidLiquidityLayerResourceKey("ethereum")!;
      expect(e2e.observations[0]?.sharedResourceKey).toBe(expKey);
      expect(buildSafetyScoreV9RouteReviews({ clockSec: fx.blockTs + 60, dexGenerationId: "g", redemptionGenerationId: "r", dexLiqMap: { "susdai-usdai": { exitRouteObservations: e2e.observations } }, pegDataById: {}, redemptionBackstopMap: {} } as never, "susdai-usdai")[0]?.physicalResourceKeys).toContain(expKey);
    } finally { reg.lifecycle = "shadow"; }

    // Outer reverts are unavailable, never zero + target filtering + exact RPC budget (116)
    const rev = `0x08c379a0${encodeAbiParameters([{ type: "string" }], ["FluidDexError"]).slice(2)}` as `0x${string}`;
    mMc.mockImplementation(async (_c, cs) => cs.map((c) => ({ label: c.label, success: false, returnData: c.label.startsWith("0:") ? rev : "0x" as const })));
    const ro = await qReq([1e3, 1e5]);
    expect(ro.map((o) => [o.failureReason, o.point])).toEqual([["quoter-revert", undefined], ["quoter-empty-revert", undefined]]);
    const pRow = fx.poolRow as unknown as Parameters<typeof inv.buildFluidMeasuredExecutionTargets>[0]["pools"][number];
    const bt = (ps: typeof pRow[], p = false, known = true) => inv.buildFluidMeasuredExecutionTargets({ pools: ps, chainAddressToId: new Map([[`ethereum:${fx.t0}`, "susdai-usdai"], [`ethereum:${fx.t1}`, "usdc-circle"]]), symbolToChainScopedIds: new Map(), stablecoinPriceById: new Map([["susdai-usdai", 1.133867], ["usdc-circle", 1]]), fluidSwapStatuses: !known ? undefined : new Map([[`ethereum:${fx.pool}`, { observation: p ? { ...fsA, status: "paused" as const, reason: "fluid-swaps-paused" as const } : fsA, fingerprint: null }]]), capturedAt: fx.blockTs }).size;
    expect([bt([pRow, { ...pRow, tvlUsd: 5e3 }, { ...pRow, chain: "bsc" }]), bt([pRow], true), bt([pRow], false, false)]).toEqual([2, 0, 0]);
    expect(adm.estimateAdmissionCohortRpcRequestBreakdown((fx.cohort as [string, number][]).flatMap(([c, n]) => Array.from({ length: n }, (_, i) => mkFT({ chain: c, poolId: `${c}:0x${(i + 1).toString(16).padStart(40, "0")}` })))).totalRpcRequests).toBe(116);
  });
});
