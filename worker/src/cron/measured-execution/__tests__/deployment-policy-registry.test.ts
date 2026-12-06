import { describe, expect, it } from "vitest";
import {
  CURVE_STABLESWAP_DEPLOYMENT,
  UNISWAP_V4_DEPLOYMENT,
  UNISWAP_V4_REVIEWED_DEPLOYMENTS,
  getReviewedUniswapV4Deployment,
} from "@shared/lib/measured-execution-deployment-policies";
import { getCurveStableSwapNgPolicy } from "../curve-stableswap-ng";
import { getUniswapV4Deployment } from "../uniswap-v4";
import { CURVE_R3_METAPOOL_POLICIES } from "@shared/lib/curve-composite-policies";
import { getDexMeasuredExecutionDeployment, isDexMeasuredExecutionDeploymentScoreEligible } from "../registry";
import { isDexMeasuredExecutionTargetScoreEligible, resolveTargetDeployment } from "../admission";
import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";

describe("measured deployment policy registry", () => {
  it("collects pinned shadow cohorts without admitting them to scoring", () => {
    const targets = [
      ...["bsc", "base", "arbitrum", "polygon", "tempo"].map((chain) => ({
        adapterProfileId: UNISWAP_V4_DEPLOYMENT.adapterProfileId, chain, poolId: `${chain}:0x${"ab".repeat(32)}`,
      })),
      ...["base", "xlayer"].map((chain) => ({
        adapterProfileId: "uniswap-v3-quoter-v2", chain, poolId: `${chain}:0x${"ab".repeat(20)}`,
      })),
    ] as DexMeasuredExecutionTarget[];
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
    const target = { adapterProfileId, chain } as DexMeasuredExecutionTarget;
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

describe("measured execution deployment registry", () => {
  it("activates the owner-ratified QuoterV2 cohorts", () => {
    expect(isDexMeasuredExecutionDeploymentScoreEligible("uniswap-v3-quoter-v2", "ethereum")).toBe(true);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("uniswap-v3-quoter-v2", "Ethereum")).toBe(true);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("uniswap-v3-quoter-v2", "CeLo")).toBe(true);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("uniswap-v3-quoter-v2", "optimism")).toBe(false);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("pancakeswap-v3-quoter-v2", "bsc")).toBe(true);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("aerodrome-slipstream-quoter-v2", "base")).toBe(true);
  });

  it("keeps unratified deployments shadow-only fail-closed", () => {
    expect(isDexMeasuredExecutionDeploymentScoreEligible("uniswap-v3-quoter-v2", "linea")).toBe(false);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("uniswap-v3-quoter-v2", "bsc")).toBe(false);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("uniswap-v3-quoter-v2", "base")).toBe(false);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("raydium", "solana")).toBe(false);
    expect(isDexMeasuredExecutionDeploymentScoreEligible("", "")).toBe(false);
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
