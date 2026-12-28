import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, parseAbi, parseAbiParameters } from "viem/utils";

import { AERO_DEPLOYMENTS } from "@shared/lib/dex-aero-deployments";
import { aeroTarget, makeV3Target, pinnedBlock, pinnedReplay } from "./measured-execution.test-support";
import * as registry from "../registry";
import { probePriceRoutes, reversePriceProbeTarget } from "../price-probes";

const rpcMocks = vi.hoisted(() => ({
  fetchEvmBlockHeaderAtTag: vi.fn(), fetchEvmBlockHeader: vi.fn(), fetchEvmCallHexAtBlock: vi.fn(),
  fetchEvmCodeStatusAtBlock: vi.fn(), fetchEvmCodeAtBlock: vi.fn(), fetchEvmMulticall3Aggregate3AtBlock: vi.fn(),
}));

vi.mock("../../../lib/evm-rpc", async original => ({ ...await original<object>(), ...rpcMocks }));

import { DEX_MEASURED_CAPACITY_NOTIONALS_USD, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import {
  encodeQuoterV2ExactInputSingle, encodeV3FactoryGetPool, isMetaquoterPartialFill,
  validateQuoterV2ProfileProof,
} from "../quoter-v2";
import {
  getDexMeasuredExecutionDeployment, isDexMeasuredExecutionDeploymentScoreEligible, verifyDexMeasuredExecutionDeployment,
} from "../registry";
import {
  buildDexMeasuredExecutionProfile, createDexMeasuredExecutionRpcBudget, DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS,
} from "../profiles";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-observation-assembly";
import { isOperationalDexMeasuredFailure } from "../evidence-reader";
import { getDexExecutionCapabilityRegistration } from "@shared/lib/p4-exit-route-capability-policy";
import { isMetaquoterProfile, isTickSpacingQuoterV2Profile } from "../registry";
import { toMaturePublicProfile } from "@shared/test-utils/measured-execution.test-support";

const DEMANDED_GRID_USD = [1_000, ...DEX_MEASURED_CAPACITY_NOTIONALS_USD] as const;

const words = (...values: bigint[]) => (`0x${values.map(n => n.toString(16).padStart(64, "0")).join("")}` as const);
const usdcVector = {
  proofMetadata: { sqrtPriceX96After: "79248341565300603285363026789", initializedTicksCrossed: 1, gasEstimate: "97213" },
  decimals: 6, amountInRaw: "1000000000000", amountOutRaw: "1000428895951",
  quoteReturnData: words(0xe8ee357ecfn, 0x10010b1148c71c129f534eb65n, 0x1n, 0x17bbdn),
} as const;

const REPLAYS = [
  {
    name: "Ethereum Uniswap USDC to USDT", scoreEligible: true, ...usdcVector, adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3", chain: "ethereum", blockNumber: 25_536_894, pool: "0x3416cf6c708da44db2624d63ea0aaef7113527c6",
    tokenIn: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", tokenOut: "0xdac17f958d2ee523a2206206994597c13d831ec7",
  },
  {
    name: "BSC Pancake USDT to USDC", scoreEligible: true,
    proofMetadata: { sqrtPriceX96After: "79200766217472717101264714746", initializedTicksCrossed: 1, gasEstimate: "174083" },
    adapterProfileId: "pancakeswap-v3-quoter-v2", protocol: "pancakeswap", chain: "bsc", blockNumber: 110_108_702,
    pool: "0x92b7807bf19b7dddf89b706143896d05228f3121", tokenIn: "0x55d398326f99059ff775485246999027b3197955",
    tokenOut: "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", decimals: 18, amountInRaw: "1000000000000000000000000",
    amountOutRaw: "999279947580803659188350",
    quoteReturnData: words(0xd39b1312b8ab9e71c87en, 0xffe9569bc667ee7d5aa6bbfan, 0x1n, 0x2a803n),
  },
  {
    name: "BSC Uniswap V3 USDT to USD1", scoreEligible: false,
    proofMetadata: { sqrtPriceX96After: "8314069294112984745549269", initializedTicksCrossed: 20, gasEstimate: "5911001" },
    adapterProfileId: "uniswap-v3-quoter-v2", protocol: "uniswap-v3", chain: "bsc", blockNumber: 115_749_297,
    pool: "0xf150d29d92e7460a1531cbc9d1abeab33d6998e4", tokenIn: "0x55d398326f99059ff775485246999027b3197955",
    tokenOut: "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", decimals: 18, amountInRaw: "1000000000000000000000000",
    amountOutRaw: "56598749951243456661011",
    quoteReturnData: words(0xbfc397127a06fb0c613n, 0x6e092997bb0bfc1ca9dd5n, 0x14n, 0x5a31d9n),
  },
  {
    name: "synthetic Base Aerodrome Slipstream USDC to USDbC", scoreEligible: true, ...usdcVector,
    adapterProfileId: "aerodrome-slipstream-quoter-v2", protocol: "aerodrome-slipstream", chain: "base",
    blockNumber: 33_000_000, pool: "0x3333333333333333333333333333333333333333",
    tokenIn: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", tokenOut: "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",
    tickSpacing: 50,
  },
] as const;

type ReplayFixture = (typeof REPLAYS)[number];

function replay(fixture: ReplayFixture = REPLAYS[0]) {
  const { chain, protocol, pool, adapterProfileId, tokenIn, tokenOut, decimals } = fixture;
  const stablecoinId = `${chain}-input`;
  const target = makeV3Target({
    stablecoinId, adapterProfileId, protocol, chain, poolId: `${chain}:${pool}`, poolTokenAddresses: [tokenIn, tokenOut],
    tokenIn: { address: tokenIn, symbol: "TOKEN_IN", decimals, referencePriceUsd: 1, trackedAssetId: stablecoinId },
    tokenOut: { address: tokenOut, symbol: "TOKEN_OUT", decimals, referencePriceUsd: 1, trackedAssetId: `${chain}-output` },
    ...("tickSpacing" in fixture ? { tickSpacing: fixture.tickSpacing, feePips: undefined } : {}), retainedTvlUsd: 20_000_000,
    capturedAt: 1_752_560_000,
  });
  return { fixture, ...pinnedReplay(target, fixture.blockNumber) };
}

const { fetchEvmMulticall3Aggregate3AtBlock: multicall, fetchEvmBlockHeader: close, fetchEvmBlockHeaderAtTag: latest,
  fetchEvmCodeStatusAtBlock: codeStatus } = rpcMocks;
const replayBudget = () => createDexMeasuredExecutionRpcBudget({ maxRequests: 100, deadlineMs: Date.now() + 60_000 });
const expectedQuotes = (n: number, { targetId }: DexMeasuredExecutionTarget) => Array.from({ length: n }, () =>
  expect.objectContaining({ targetId, inputUsd: 1_000_000, point: expect.objectContaining({ amountOutRaw: "1000428895951" }) }));
const batchSizes = () => multicall.mock.calls.map(call => call[1].length);

function mockMulticallResult(success: boolean, returnData: string) {
  multicall.mockImplementation(
    async (_chain: string, calls: Array<{ label: string }>) =>
      calls.map(({ label }) => ({ label, success, returnData })),
  );
}

describe("QuoterV2 pinned-block replay proofs", () => {
  beforeEach(() => {
    codeStatus.mockReset();
    multicall.mockReset();
  });

  it.each([
    [{ status: "available", code: "0x00" }, "code-hash-mismatch"],
    [{ status: "absent" }, "code-absent"],
  ] as const)("rejects a pinned runtime with %s as %s", async (code, reason) => {
    const { fixture, deployment } = replay();
    codeStatus.mockResolvedValue(code);
    await expect(verifyDexMeasuredExecutionDeployment({
      ...pinnedBlock(fixture.blockNumber), deployment,
    })).resolves.toEqual({ ok: false, reason });
    expect(codeStatus).toHaveBeenCalledTimes(1);
  });

  it("keeps a QuoterV2 factory-binding transport outage operational", async () => {
    multicall.mockResolvedValue(null);

    const [outcome] = await replay().bind();

    // An unreadable factory lookup is producer health, not proof that the
    // reviewed pool binding is wrong.
    expect(outcome?.proof).toBeUndefined();
    expect(outcome?.failureReason).toBe("quoter-rpc-unavailable");
    expect(isOperationalDexMeasuredFailure(outcome?.failureReason)).toBe(true);
  });

  for (const fixture of REPLAYS) {
    it(`decodes the million-dollar wire vector for ${fixture.name}`, async () => {
      const { target, quote } = replay(fixture);
      mockMulticallResult(true, fixture.quoteReturnData);
      const outcomes = await quote([1_000_000]);
      expect(outcomes).toEqual([expect.objectContaining({
        targetId: target.targetId,
        point: expect.objectContaining({
          amountInRaw: fixture.amountInRaw, amountOutRaw: fixture.amountOutRaw, returnData: fixture.quoteReturnData, adapterMetadata: fixture.proofMetadata,
        }),
      })]);
    });

    function mockGrid(after = 2n ** 96n) {
      const { factoryAddress } = getDexMeasuredExecutionDeployment(fixture.adapterProfileId, fixture.chain)!;
      multicall.mockImplementation(
        async (_chain: string, calls: Array<{ label: string; target: string; callData: string }>) =>
          calls.map(({ label, target, callData }) => ({
            label, success: true,
            returnData: target.toLowerCase() === factoryAddress ? words(BigInt(fixture.pool)) : encodeAbiParameters(
              parseAbiParameters("uint256,uint160,uint32,uint256"),
              [BigInt(fixture.amountOutRaw) * BigInt(`0x${callData.slice(10 + 128, 10 + 192)}`) / BigInt(fixture.amountInRaw), after, 1, 100_000n],
            ),
          })),
      );
    }

    it(`probes only active, complete sells for ${fixture.name}`, async () => {
      const { target, deployment } = replay(fixture);
      mockGrid();
      const head = { number: fixture.blockNumber, hash: pinnedBlock(fixture.blockNumber).blockHash, timestamp: Math.floor(Date.now() / 1000) - 30 };
      latest.mockReset().mockResolvedValue(head);
      close.mockResolvedValue(head);
      const verify = vi.spyOn(registry, "verifyDexMeasuredExecutionDeployment").mockResolvedValue({
        ok: true, codeHash: deployment.expectedCodeHash, factoryCodeHash: deployment.expectedFactoryCodeHash,
      });
      const probe = (targets = [target]) => probePriceRoutes({ targets, signal: new AbortController().signal,
        chainRpcs: new Map(), maxRequests: 8, deadlineMs: Date.now() + 5000 });
      const result = await probe();
      if (fixture.scoreEligible) {
        expect(result.quotes).toMatchObject([{ target, blockTimestamp: head.timestamp, blockHash: head.hash,
          small: { inputUsd: 1000 }, depth: { inputUsd: 10000 } }]);
        if (fixture === REPLAYS[0]) {
          // The last pair times out after the first four pairs have completed.
          const respond = multicall.getMockImplementation()!;
          const clock = vi.spyOn(Date, "now");
          multicall.mockImplementation((chain, calls) => {
            if (calls.length !== 2) return respond(chain, calls);
            clock.mockReturnValue(Date.now() + 3500);
            throw new Error("deadline");
          });
          const partial = await probe(Array(5).fill(target)).finally(() => clock.mockRestore());
          expect(partial.quotes).toHaveLength(4);
          expect(partial.rejections).toEqual({ "runtime-deadline-exceeded": 1 });
          mockGrid();
        }
        close.mockResolvedValueOnce({ ...head, timestamp: head.timestamp + 1 });
        expect((await probe()).rejections).toEqual({ "canonical-check-failed": 1 });
        mockGrid(4_295_128_740n);
        expect((await probe()).rejections).toEqual({ "invalid-price-quote": 1 });
        latest.mockResolvedValueOnce({ ...head, timestamp: head.timestamp - 300 });
        expect((await probe()).rejections).toEqual({ "stale-pinned-block": 1 });
      } else {
        expect(result.quotes).toEqual([]);
        expect(latest).not.toHaveBeenCalled();
      }
      verify.mockRestore();
    });

    it(`constructs a synthetic scaled grid for ${fixture.name} and binds the exact factory pool`, async () => {
      const { target, deployment, bind, quote, profile: build } = replay(fixture);
      mockGrid();
      const binding = await bind();
      const quotes = await quote(DEMANDED_GRID_USD);
      const points = quotes.flatMap((quote) => quote.point ? [quote.point] : []);
      const point = points.find((quote) => quote.inputUsd === 1_000_000);
      if (!point || points.length !== DEMANDED_GRID_USD.length || !binding[0]?.proof) {
        throw new Error(`missing ${fixture.name} proof fixture`);
      }

      expect(point.amountInRaw).toBe(fixture.amountInRaw);
      expect(point.amountOutRaw).toBe(fixture.amountOutRaw);
      expect(binding[0].proof).toMatchObject({
        factoryAddress: deployment.factoryAddress, factoryCodeHash: deployment.expectedFactoryCodeHash,
        resolvedPoolAddress: fixture.pool, callData: encodeV3FactoryGetPool(target), returnData: words(BigInt(fixture.pool)),
      });

      const profile = build(binding[0].proof, points);
      expect(validateQuoterV2ProfileProof(profile)).toEqual([]);
      expect(isDexMeasuredExecutionDeploymentScoreEligible(fixture.adapterProfileId, fixture.chain)) .toBe(fixture.scoreEligible);
        const measuredExecution = toMaturePublicProfile(profile);
        const p4 = buildP4DexExitRouteObservations({
          stablecoinId: target.stablecoinId, observedAt: profile.quotedAt + 60,
          retainedPools: [{
            poolId: target.poolId, project: target.protocol, chain: target.chain, tvlUsd: target.retainedTvlUsd,
            symbol: `${target.tokenIn.symbol}-${target.tokenOut.symbol}`, poolType: "cg-concentrated", source: "dl",
            extra: { measuredExecution, measuredExecutionPhysicalPoolId: target.poolId },
          }],
        });
        expect(p4.coverage).toMatchObject({
          retainedPoolCount: 1, scoreEligibleObservationCount: fixture.scoreEligible ? 1 : 0,
          scoreEligiblePoolCount: fixture.scoreEligible ? 1 : 0, scoreEligibleCapabilityPoolCount: 1,
        });
      profile.executionEndpoint.address = "0x0000000000000000000000000000000000000001";
      expect(validateQuoterV2ProfileProof(profile)).toContain("execution-endpoint-identity-mismatch");
    });
  }

  it("rejects a factory return that resolves to a different physical pool", async () => {
    const { target, bind } = replay();
    mockMulticallResult(true, "0x0000000000000000000000000000000000000000000000000000000000000001");

    const result = await bind();

    expect(result).toEqual([{ targetId: target.targetId, failureReason: "factory-pool-mismatch" }]);
  });

  it("fails an oversized schema-valid input per target without aborting the batch", async () => {
    const { target, quote } = replay();
    target.tokenIn.decimals = 255;

    const result = await quote([1_000_000]);

    expect(result).toEqual([{ targetId: target.targetId, inputUsd: 1_000_000, failureReason: "invalid-quote-input" }]);
    expect(multicall).not.toHaveBeenCalled();
  });

  it("preserves the Quoter adaptive multicall golden split", async () => {
    const { fixture, target, quote } = replay();
    multicall.mockImplementation(
      async (_chain: string, calls: Array<{ label: string }>) =>
        calls.length > 2
          ? null
          : calls.map((call) => ({ label: call.label, success: true, returnData: fixture.quoteReturnData })),
    );
    const budget = replayBudget();

    const outcomes = await quote(Array(8).fill(1_000_000), budget);

    expect(outcomes).toEqual(expectedQuotes(8, target));
    expect(budget.openChains).toEqual([]);
    expect(batchSizes()).toEqual([8, 4, 2, 2, 4, 2, 2]);
    expect(multicall.mock.calls.every((call) => call[3]?.timeoutMs === DEX_MEASURED_EVM_REQUEST_TIMEOUT_MS)).toBe(true);
  });

  it("preserves the Quoter adaptive multicall golden unattempted result", async () => {
    const { fixture, quote } = replay();
    multicall.mockResolvedValue(null);
    const budget = replayBudget();

    const outcomes = await quote(Array(4).fill(1_000), budget);

    expect(batchSizes()).toEqual([4, 2, 1, 1]);
    expect(budget.openChains).toEqual([fixture.chain]);
    expect(outcomes.map(row => row.failureReason)).toEqual(Array(4).fill("quoter-rpc-unavailable"));
  });

  it("retries empty and wrapped inner reverts as singletons", async () => {
    const { fixture, target, quote } = replay();
    multicall.mockImplementation(
      async (_chain: string, calls: Array<{ label: string }>) =>
        calls.map((call, index) => ({
          label: call.label, success: calls.length === 1 || index === 0,
          returnData: calls.length === 1 || index === 0 ? fixture.quoteReturnData : index === 1 ? "0x"
            : "0x08c379a0" + encodeAbiParameters([{ type: "string" }], ["Unexpected error"]).slice(2),
        })),
    );

    const outcomes = await quote(Array(3).fill(1_000_000));

    expect(outcomes).toEqual(expectedQuotes(3, target));
    expect(batchSizes()).toEqual([3, 1, 1]);
  });

  it("retains a decoded singleton revert as a non-passing capacity proof", async () => {
    const { quote } = replay();
    mockMulticallResult(false, "0x");

    const [outcome] = await quote([100_000]);

    expect(outcome?.failureReason).toBeUndefined();
    expect(outcome?.point).toMatchObject({
      amountOutRaw: "0", returnData: "0x", inputUsd: 100_000, outputUsd: 0, costBps: 10_000, passesCostBound: false,
      reverted: true,
    });
    expect(multicall).toHaveBeenCalledTimes(1);
  });

  it.each(["quoter-rpc-unavailable", "quoter-invalid-result"])("keeps %s operationally degraded", async (failureReason) => {
    const { target, quote } = replay();
    if (failureReason === "quoter-rpc-unavailable") multicall.mockResolvedValue(null);
    else mockMulticallResult(true, "0x1234");
    const [outcome] = await quote([100_000]);
    expect(outcome).toEqual({ targetId: target.targetId, inputUsd: 100_000, failureReason });
  });

  it("rejects a reverted proof carrying ABI-decodable success data", () => {
    const { fixture, target, deployment } = replay();
    const profile = buildDexMeasuredExecutionProfile({
      ...pinnedBlock(fixture.blockNumber), target, targetGenerationId: "targets-1", quoteGenerationId: "quotes-1",
      quotedAt: target.capturedAt, endpointAddress: deployment.endpointAddress, endpointCodeHash: deployment.expectedCodeHash,
      points: [{
        amountInRaw: "1000000000", amountOutRaw: "0", callData: encodeQuoterV2ExactInputSingle(target, 1_000_000_000n),
        returnData: fixture.quoteReturnData, inputUsd: 1_000, outputUsd: 0, costBps: 10_000, passesCostBound: false,
        reverted: true as const,
      }],
    });

    expect(validateQuoterV2ProfileProof(profile)).toContain("revert-data-decodes-as-success");
  });
});

const PROFILE_ID = "aero-slipstream-metaquoter";
const AERO_CHAINS = ["base", "ethereum", "optimism", "arbitrum", "robinhood", "arc"] as const;
const METAQUOTER = "0x1ddfec5058180c207f55bb77d95acdd0d8227868";
// Live Base vector, block 52,996,329 (2026-10-23): 1,000 USDC -> USDT through
// the tick-spacing-1 Aero pool, read via Multicall3 with this encoder.
const POOL = "0xd448990883e3bf9cdd8ebca368a3ecf9d629aaf7";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const USDT = "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2";
const BLOCK = 52_996_329;
const QUOTE_RETURN = encodeAbiParameters(
  parseAbiParameters("uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed"),
  [1_001_631_879n, 79_293_075_119_371_399_442_079_918_019n, 1],
);
const FACTORY_RETURN = words(BigInt(POOL));
const METAQUOTER_ABI = parseAbi([
  "function quoteExactInputSingleV3(address pool,address tokenIn,uint256 amountIn,uint160 sqrtPriceLimitX96) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed)",
]);

function makeMetaquoterTarget(): DexMeasuredExecutionTarget {
  return makeV3Target({
    adapterProfileId: PROFILE_ID, protocol: "aero-slipstream", chain: "base", poolId: `base:${POOL}`,
    poolTokenAddresses: [USDC, USDT], feePips: undefined,
    tokenIn: { address: USDC, symbol: "USDC", decimals: 6, referencePriceUsd: 1, trackedAssetId: "usdc-circle" },
    tokenOut: { address: USDT, symbol: "USDT", decimals: 6, referencePriceUsd: 1, trackedAssetId: "usdt-tether" },
    tickSpacing: 1, retainedTvlUsd: 5_000_000, retainedPoolPriceUsd: 1, capturedAt: 1_792_800_000,
  });
}

describe("Aero Slipstream Metaquoter shadow profile", () => {
  beforeEach(() => {
    rpcMocks.fetchEvmCodeAtBlock.mockReset();
    multicall.mockReset();
  });

  it("pins one reviewed deployment per Aero chain without granting score eligibility", () => {
    for (const { chain, clFactories } of AERO_DEPLOYMENTS) for (const factory of clFactories) {
      const config = registry.getAeroPricingDeployment(PROFILE_ID, chain, factory);
      if (chain === "elysium") expect(config).toBeNull();
      else expect(config?.endpointAddress).toBe(chain === "arc" && factory === clFactories[1]
        ? "0x61d0aa4a814a68f3119019f9f17aca517fea6d49" : METAQUOTER);
      expect(registry.getAeroPricingDeployment(PROFILE_ID, chain, POOL)).toBeNull();
    }
    for (const chain of AERO_CHAINS) {
      const deployment = getDexMeasuredExecutionDeployment(PROFILE_ID, chain);
      expect(deployment).toMatchObject({ protocol: "aero-slipstream", chain, endpointAddress: METAQUOTER });
      expect(deployment!.expectedCodeHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(deployment!.expectedFactoryCodeHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(isDexMeasuredExecutionDeploymentScoreEligible(PROFILE_ID, chain)).toBe(false);
    }
    expect(getDexMeasuredExecutionDeployment(PROFILE_ID, "ink")).toBeNull();
    expect(getDexExecutionCapabilityRegistration(PROFILE_ID)).toMatchObject({ lifecycle: "shadow", eligibleChains: [...AERO_CHAINS] });
    expect(getDexExecutionCapabilityRegistration(PROFILE_ID)?.eligibleDeploymentKeys).toBeUndefined();
    expect(isMetaquoterProfile(PROFILE_ID)).toBe(true);
    expect(isTickSpacingQuoterV2Profile(PROFILE_ID)).toBe(true);
    expect(isMetaquoterProfile("aerodrome-slipstream-quoter-v2")).toBe(false);
  });

  it("keeps factory, spot and sells atomic through splits and exact gap checks", async () => {
    const hash = pinnedBlock(BLOCK).blockHash, head = { number: BLOCK, hash, timestamp: Math.floor(Date.now() / 1000) };
    latest.mockResolvedValue(head);
    close.mockResolvedValue(head);
    const verify = vi.spyOn(registry, "verifyDexMeasuredExecutionDeployment").mockResolvedValue({ ok: true, codeHash: hash, factoryCodeHash: hash });
    let allowPricingTargets = true, extra: bigint[] = [], depth: bigint | undefined;
    const probe = (...targets: DexMeasuredExecutionTarget[]) => probePriceRoutes({ targets, allowPricingTargets,
      signal: new AbortController().signal, chainRpcs: new Map(), maxRequests: 80, deadlineMs: Date.now() + 5000 });
    const spot = 1n << 96n, target = aeroTarget({ poolId: "ethereum:" + POOL,
      tokenIn: { ...makeV3Target().tokenIn, referencePriceUsd: 1000 } });
    let rate = 996500n, after = spot - 1n, start = spot, tick = 0n, unlocked = true;
    multicall.mockImplementation(async (_, calls: { label: string; callData: string }[]) =>
      calls.length > 8 ? null : calls.map(({ label, callData }, i) => ({
        label, success: true, returnData: i % 4 === 0 ? FACTORY_RETURN : i % 4 === 1
          ? words(start, tick, 0n, 1n, 1n, BigInt(unlocked), ...extra)
          : words(BigInt("0x" + callData.slice(138, 202)) * (i === 3 ? depth ?? rate : rate) / 1000000n, after, 1n),
      })));
    try {
      const result = await probe(...Array(5).fill(target));
      expect(batchSizes()).toEqual([16, 8, 8, 4]);
      expect(result.quotes.map(q => q.small.amountOutRaw)).toEqual(Array(5).fill("996500"));
      expect(multicall.mock.calls[0][3]).toMatchObject({ stateBlockHash: hash, gas: "0x1c9c380" });
      for (const [r, reason] of [[996499n, "aero-small-sell-gap"], [990000n, "aero-small-sell-gap"],
        [1000001n, "aero-execution-above-spot"], [0n, "invalid-price-quote"]] as const) {
        rate = r;
        expect((await probe(target)).rejections).toEqual({ [reason]: 1 });
      }
      rate = 996500n;
      expect((await probe(aeroTarget())).rejections).toEqual({ "factory-pool-mismatch": 1 });
      expect((await probe(makeMetaquoterTarget())).rejections).toEqual({ "ineligible-target": 1 });
      for (const reason of ["ineligible-target", "aero-invalid-slot0", "aero-execution-above-spot", "aero-wrong-direction"]) {
        allowPricingTargets = reason !== "ineligible-target";
        extra = reason === "aero-invalid-slot0" ? [1n] : [];
        depth = reason === "aero-execution-above-spot" ? 1000001n : undefined;
        after = reason === "aero-wrong-direction" ? spot : spot - 1n;
        expect((await probe(target)).rejections).toEqual({ [reason]: 1 });
      }
      unlocked = false;
      expect((await probe(target)).rejections).toEqual({ "aero-invalid-slot0": 1 });
      unlocked = true;
      for ([start, tick] of [[0n, 0n], [spot, 887273n]]) {
        expect((await probe(target)).rejections).toEqual({ "aero-invalid-slot0": 1 });
      }
      tick = 0n;
      after = 4295128740n;
      expect((await probe(target)).quotes).toHaveLength(0);
      after = spot + 1n;
      const mixed = aeroTarget({ ...target, tokenIn: { ...target.tokenIn, decimals: 18 } });
      expect((await probe(mixed)).rejections).toEqual({ "aero-wrong-direction": 1 });
      start = spot * 2n;
      tick = 13863n;
      rate = 996500n / 4n;
      after = start + 1n;
      expect((await probe(reversePriceProbeTarget(mixed, true)!)).quotes).toHaveLength(1);
      expect(multicall.mock.lastCall![1][0].callData).toBe(encodeV3FactoryGetPool(mixed));
      after = start - 1n;
      rate = 996500n * 4n;
      expect((await probe(mixed)).quotes).toHaveLength(1);
      multicall.mockClear();
      const arc = AERO_DEPLOYMENTS.find(d => d.chain === "arc")!.clFactories;
      expect((await probe(...arc.map(pricingFactoryAddress => aeroTarget({ chain: "arc", pricingFactoryAddress,
        poolId: "arc:" + POOL })))).quotes).toHaveLength(2);
      expect(multicall.mock.calls.map(c => c[1][0].target)).toEqual(arc);
      close.mockResolvedValueOnce(null);
      expect((await probe(target)).rejections).toEqual({ "canonical-check-failed": 1 });
    } finally { verify.mockRestore(); }
  });

  it("encodes a pool-addressed quote and a tick-spacing factory membership call", () => {
    const target = makeMetaquoterTarget();
    const call = decodeFunctionData({ abi: METAQUOTER_ABI, data: encodeQuoterV2ExactInputSingle(target, 1_000_000_000n) });
    expect(call.functionName).toBe("quoteExactInputSingleV3");
    expect(call.args.map((arg) => (typeof arg === "string" ? arg.toLowerCase() : arg))).toEqual([POOL, USDC, 1_000_000_000n, 0n]);
    const getPool = decodeFunctionData({
      abi: parseAbi(["function getPool(address tokenA,address tokenB,int24 tickSpacing) view returns (address pool)"]),
      data: encodeV3FactoryGetPool(target),
    });
    expect(getPool.args).toEqual([expect.stringMatching(/^0x/i), expect.stringMatching(/^0x/i), 1]);
  });

  it("decodes the three-word live vector, binds the pool and validates the proof", async () => {
    const target = makeMetaquoterTarget();
    const { deployment, bind, quote, profile: build } = pinnedReplay(target, BLOCK);
    multicall.mockImplementation(
      async (_chain: string, calls: Array<{ label: string; target: string }>) =>
        calls.map((call) => ({
          label: call.label, success: true,
          returnData: call.target.toLowerCase() === deployment.factoryAddress ? FACTORY_RETURN : QUOTE_RETURN,
        })),
    );
    const [result] = await quote([1_000]);
    expect(result!.point).toMatchObject({
      amountInRaw: "1000000000", amountOutRaw: "1001631879",
      adapterMetadata: { sqrtPriceX96After: "79293075119371399442079918019", initializedTicksCrossed: 1 },
    });
    expect(result!.point!.adapterMetadata).not.toHaveProperty("gasEstimate");

    const [binding] = await bind();
    expect(binding!.proof?.resolvedPoolAddress).toBe(POOL);

    const profile = build(binding!.proof!, [result!.point!]);
    expect(validateQuoterV2ProfileProof(profile)).toEqual([]);

    const tampered = structuredClone(profile);
    tampered.quoteProof[0]!.callData = encodeQuoterV2ExactInputSingle(
      { ...target, poolId: "base:0x0000000000000000000000000000000000000001" }, 1_000_000_000n,
    ).toLowerCase();
    expect(validateQuoterV2ProfileProof(tampered)).toContain("call-data-mismatch");
  });
});

describe("Metaquoter partial fills", () => {
  const low = "0x0000000000000000000000000000000000000001";
  const high = "0x0000000000000000000000000000000000000002";
  it("treats a swap stopped at the directional price extreme as liquidity exhaustion", () => {
    expect(isMetaquoterPartialFill(low, high, 4_295_128_740n)).toBe(true);
    expect(isMetaquoterPartialFill(high, low, 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341n)).toBe(true);
  });
  it("accepts an in-range final price in either direction", () => {
    expect(isMetaquoterPartialFill(low, high, 1n << 96n)).toBe(false);
    expect(isMetaquoterPartialFill(high, low, 1n << 96n)).toBe(false);
  });
});
