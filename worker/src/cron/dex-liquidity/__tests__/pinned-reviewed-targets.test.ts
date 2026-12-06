import { describe, expect, it } from "vitest";
import { QUOTER_V2_REVIEWED_RETAINED_POOLS } from "@shared/lib/measured-execution-deployment-policies";
import { buildDexMeasuredExecutionTargetId, DexMeasuredExecutionTargetSchema } from "@shared/types/measured-execution";
import { attachPinnedReviewedExecutionTargets } from "../execution-targets/pinned-reviewed";
import {
  estimateAdmissionCohortRpcRequestBreakdown,
  isDexMeasuredExecutionTargetScoreEligible,
  MEASURED_EXECUTION_RPC_REQUEST_LIMIT,
} from "../../measured-execution/admission";
import { getDexMeasuredExecutionDeployment } from "../../measured-execution/registry";
import type { SourcePoolGraph } from "../types";

describe("pinned retained shadow targets", () => {
  const shadowPool = {
    chain: "xlayer",
    stablecoinId: "satusd-river",
    poolAddress: "0x849aea45a38e0ee2459be4cec52cb5d73bfc5761",
    poolTokens: [
      { address: "0x779ded0c9e1022225f8e0630b35a9b54be713736", trackedAssetId: "usdt-tether" },
      { address: "0xcef6c74ce218c0e1f48ca2430635d0a65cd3737a", trackedAssetId: "satusd-river" },
    ],
  } as const;

  function fixture() {
    const pool = { poolId: `${shadowPool.chain}:${shadowPool.poolAddress}`, chain: shadowPool.chain, project: "uniswap-v3", tvlUsd: 1_000_000, symbol: "SATUSD / USDT", poolType: "cg-concentrated", source: "cg_onchain", volumeUsd1d: 0 };
    return {
      metrics: new Map([[shadowPool.stablecoinId, { pools: [pool] } as SourcePoolGraph]]),
      stablecoinPriceById: new Map([[shadowPool.stablecoinId, 1], ["usdt-tether", 1]]),
      capturedAt: 1_800_000_000,
      chainAddressToId: new Map<string, string>(shadowPool.poolTokens.map((token) => [`${shadowPool.chain}:${token.address}`, token.trackedAssetId])),
    };
  }

  it("materializes satusd-river shadow pool in reviewed order without scoring", () => {
    const input = fixture();
    attachPinnedReviewedExecutionTargets(input);
    const target = input.metrics.get(shadowPool.stablecoinId)!.pools[0]!.extra?.measuredExecutionTarget;
    expect(DexMeasuredExecutionTargetSchema.safeParse(target).success).toBe(true);
    expect(target?.poolTokenAddresses).toEqual(shadowPool.poolTokens.map((token) => token.address));
    expect(target?.tokenIn.address).toBe(shadowPool.poolTokens[1].address);
    expect(target?.tokenIn.trackedAssetId).toBe(shadowPool.stablecoinId);
    expect(target?.tokenOut.trackedAssetId).toBe("usdt-tether");
    expect(isDexMeasuredExecutionTargetScoreEligible(target!)).toBe(false);
  });

  it("rejects a conflicting tracked contract identity", () => {
    const input = fixture();
    input.chainAddressToId.set(`xlayer:${shadowPool.poolTokens[0].address}`, "unrelated-asset");
    attachPinnedReviewedExecutionTargets(input);
    expect(input.metrics.get(shadowPool.stablecoinId)!.pools[0]!.extra?.measuredExecutionTarget).toBeUndefined();
  });

  it("does not create a target without a current validated price", () => {
    const input = fixture();
    input.stablecoinPriceById.delete(shadowPool.stablecoinId);
    attachPinnedReviewedExecutionTargets(input);
    expect(input.metrics.get(shadowPool.stablecoinId)!.pools[0]!.extra?.measuredExecutionTarget).toBeUndefined();
  });

  it("does not manufacture a missing retained physical row", () => {
    const input = fixture();
    input.metrics.get(shadowPool.stablecoinId)!.pools = [];
    attachPinnedReviewedExecutionTargets(input);
    expect(input.metrics.get(shadowPool.stablecoinId)!.pools).toHaveLength(0);
  });
});

describe("reviewed active retained-pool targets", () => {
  const directions = QUOTER_V2_REVIEWED_RETAINED_POOLS.flatMap((policy) =>
    policy.inputAssetIds.map((stablecoinId) => ({ policy, stablecoinId })));

  function fixture({ policy, stablecoinId }: typeof directions[number]) {
    const pool = {
      poolId: `${policy.chain}:${policy.poolAddress}`, chain: policy.chain,
      project: policy.protocol, tvlUsd: stablecoinId === "ggbr-goldfish-gold" ? 300_000 : 100_000,
      symbol: "display label is not identity", poolType: "cg-concentrated", source: "cg_onchain",
      volumeUsd1d: 0,
    };
    return {
      metrics: new Map([[stablecoinId, { pools: [pool] } as SourcePoolGraph]]),
      stablecoinPriceById: new Map<string, number>(policy.poolTokens.map((token) => [token.trackedAssetId, 1])),
      chainAddressToId: new Map<string, string>(policy.poolTokens.map((token) => [`${policy.chain}:${token.address}`, token.trackedAssetId])),
      capturedAt: 1_791_966_500,
    };
  }

  it.each(directions)("builds the exact reviewed $stablecoinId direction without activating a deployment", (direction) => {
    const { policy, stablecoinId } = direction;
    const input = fixture(direction);
    attachPinnedReviewedExecutionTargets(input);
    const target = input.metrics.get(stablecoinId)!.pools[0]!.extra?.measuredExecutionTarget;
    expect(DexMeasuredExecutionTargetSchema.safeParse(target).success).toBe(true);
    expect(target).toMatchObject({
      adapterProfileId: policy.adapterProfileId, poolId: `${policy.chain}:${policy.poolAddress}`,
      feePips: policy.feePips, tokenIn: { trackedAssetId: stablecoinId },
      poolTokenAddresses: policy.poolTokens.map((token) => token.address),
    });
    expect(getDexMeasuredExecutionDeployment(policy.adapterProfileId, policy.chain)?.factoryAddress).toBe(policy.factoryAddress);
    expect(isDexMeasuredExecutionTargetScoreEligible(target!)).toBe(true);
    expect(target!.targetId).toBe(buildDexMeasuredExecutionTargetId({
      ...target!, tokenInAddress: target!.tokenIn.address, tokenOutAddress: target!.tokenOut.address,
    }));
  });

  it("bounds the entire recovery packet without widening a request or quote cap", () => {
    const targets = directions.map((direction) => {
      const input = fixture(direction);
      attachPinnedReviewedExecutionTargets(input);
      return input.metrics.get(direction.stablecoinId)!.pools[0]!.extra!.measuredExecutionTarget!;
    });
    expect(QUOTER_V2_REVIEWED_RETAINED_POOLS.length).toBeGreaterThan(0);
    expect(targets).toHaveLength(directions.length);
    const breakdown = estimateAdmissionCohortRpcRequestBreakdown(targets);
    expect(breakdown.totalRpcRequests).toBe(breakdown.setupRpcRequests + breakdown.quoteRpcRequests);
    expect(breakdown.setupRpcRequests).toBeGreaterThan(0);
    expect(breakdown.quoteRpcRequests).toBeGreaterThanOrEqual(targets.length);
    expect(breakdown.totalRpcRequests).toBeLessThanOrEqual(MEASURED_EXECUTION_RPC_REQUEST_LIMIT);
  });

  it("enrolls the reviewed six-decimal HOME to USDC direction without manufacturing execution evidence", () => {
    const direction = directions.find((row) => row.stablecoinId === "home-homecoin")!;
    const input = fixture(direction);
    attachPinnedReviewedExecutionTargets(input);
    const target = input.metrics.get("home-homecoin")!.pools[0]!.extra!.measuredExecutionTarget!;
    expect(target).toMatchObject({
      poolId: "ethereum:0xd89278702e8221555b5d7d6a202551caffb7c50b",
      adapterProfileId: "uniswap-v3-quoter-v2",
      feePips: 100,
      tokenIn: { address: "0xb8919522331c59f5c16bdfaa6a121a6e03a91f62", decimals: 6, trackedAssetId: "home-homecoin" },
      tokenOut: { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, trackedAssetId: "usdc-circle" },
    });
    expect(isDexMeasuredExecutionTargetScoreEligible(target)).toBe(true);
    expect(target).not.toHaveProperty("capacityCurve");
    expect(input.metrics.get("home-homecoin")!.pools[0]!.extra).not.toHaveProperty("measuredExecution");
  });

  it.each(["different-pool", "wrong-home-identity", "missing-usdc-price"] as const)(
    "keeps HOME %s unresolved rather than borrowing the reviewed descriptor",
    (refusal) => {
      const direction = directions.find((row) => row.stablecoinId === "home-homecoin")!;
      const input = fixture(direction);
      const pool = input.metrics.get("home-homecoin")!.pools[0]!;
      if (refusal === "different-pool") pool.poolId = "ethereum:0x67f9808238b92d228f3d7152b96e6f95c223d5af";
      if (refusal === "wrong-home-identity") input.chainAddressToId.set("ethereum:0xb8919522331c59f5c16bdfaa6a121a6e03a91f62", "unrelated-asset");
      if (refusal === "missing-usdc-price") input.stablecoinPriceById.delete("usdc-circle");
      attachPinnedReviewedExecutionTargets(input);
      expect(pool.extra?.measuredExecutionTarget).toBeUndefined();
    },
  );

  it.each(["missing-price", "wrong-contract", "wrong-chain", "wrong-protocol", "decayed", "synthetic"] as const)(
    "does not recover %s evidence",
    (refusal) => {
      const direction = directions[0]!;
      const input = fixture(direction);
      const pool = input.metrics.get(direction.stablecoinId)!.pools[0]!;
      if (refusal === "missing-price") input.stablecoinPriceById.delete(direction.stablecoinId);
      if (refusal === "wrong-contract") input.chainAddressToId.set(`${direction.policy.chain}:${direction.policy.poolTokens[1].address}`, "unrelated-asset");
      if (refusal === "wrong-chain") pool.chain = "ethereum";
      if (refusal === "wrong-protocol") pool.project = "uniswap-v3";
      if (refusal === "decayed") pool.extra = { measurement: { decayed: true } };
      if (refusal === "synthetic") pool.extra = { measurement: { synthetic: true } };
      attachPinnedReviewedExecutionTargets(input);
      expect(pool.extra?.measuredExecutionTarget).toBeUndefined();
    },
  );

  it("preserves a descriptor already captured by the live source", () => {
    const direction = directions[0]!;
    const input = fixture(direction);
    attachPinnedReviewedExecutionTargets(input);
    const pool = input.metrics.get(direction.stablecoinId)!.pools[0]!;
    const target = pool.extra!.measuredExecutionTarget!;
    attachPinnedReviewedExecutionTargets(input);
    expect(pool.extra!.measuredExecutionTarget).toBe(target);
  });
});
