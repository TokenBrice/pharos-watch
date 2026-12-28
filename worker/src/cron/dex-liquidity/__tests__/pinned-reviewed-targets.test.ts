import { describe, expect, it } from "vitest";
import { QUOTER_V2_REVIEWED_RETAINED_POOLS } from "@shared/lib/measured-execution-deployment-policies";
import { buildDexMeasuredExecutionTargetId, DexMeasuredExecutionTargetSchema } from "@shared/types/measured-execution";
import { attachPinnedReviewedExecutionTargets as attachTargets } from "../execution-targets/pinned-reviewed";
import {
  estimateAdmissionCohortRpcRequestBreakdown,
  isDexMeasuredExecutionTargetScoreEligible,
  MEASURED_EXECUTION_RPC_REQUEST_LIMIT,
} from "../../measured-execution/admission";
import { getDexMeasuredExecutionDeployment } from "../../measured-execution/registry";
import type { SourcePoolGraph } from "../types";

describe("pinned retained shadow targets", () => {
  const shadowPool = {
    chain: "xlayer", stablecoinId: "satusd-river", poolAddress: "0x849aea45a38e0ee2459be4cec52cb5d73bfc5761",
    poolTokens: [
      { address: "0x779ded0c9e1022225f8e0630b35a9b54be713736", trackedAssetId: "usdt-tether" },
      { address: "0xcef6c74ce218c0e1f48ca2430635d0a65cd3737a", trackedAssetId: "satusd-river" },
    ],
  } as const;
  const fixture = () => ({
    metrics: new Map([[shadowPool.stablecoinId, { pools: [{ poolId: `${shadowPool.chain}:${shadowPool.poolAddress}`, chain: shadowPool.chain, project: "uniswap-v3", tvlUsd: 1e6, symbol: "SATUSD / USDT", poolType: "cg-concentrated", source: "cg_onchain", volumeUsd1d: 0 }] } as SourcePoolGraph]]),
    stablecoinPriceById: new Map([[shadowPool.stablecoinId, 1], ["usdt-tether", 1]]), capturedAt: 1_800_000_000,
    chainAddressToId: new Map<string, string>(shadowPool.poolTokens.map((t) => [`${shadowPool.chain}:${t.address}`, t.trackedAssetId])),
  });

  it("materializes satusd-river shadow pool in reviewed order without scoring", () => {
    const input = fixture();
    attachTargets(input);
    const target = input.metrics.get(shadowPool.stablecoinId)!.pools[0]!.extra?.measuredExecutionTarget;
    expect(DexMeasuredExecutionTargetSchema.safeParse(target).success).toBe(true);
    expect(target).toMatchObject({ poolTokenAddresses: shadowPool.poolTokens.map((t) => t.address), tokenIn: { address: shadowPool.poolTokens[1].address, trackedAssetId: shadowPool.stablecoinId }, tokenOut: { trackedAssetId: "usdt-tether" } });
    expect(isDexMeasuredExecutionTargetScoreEligible(target!)).toBe(false);
  });

  it.each(["conflict", "unpriced", "missing-row"] as const)("skips shadow target on %s", (reason) => {
    const input = fixture();
    if (reason === "conflict") input.chainAddressToId.set(`xlayer:${shadowPool.poolTokens[0].address}`, "unrelated-asset");
    if (reason === "unpriced") input.stablecoinPriceById.delete(shadowPool.stablecoinId);
    if (reason === "missing-row") input.metrics.get(shadowPool.stablecoinId)!.pools = [];
    attachTargets(input);
    expect(input.metrics.get(shadowPool.stablecoinId)!.pools[0]?.extra?.measuredExecutionTarget).toBeUndefined();
  });
});

describe("reviewed active retained-pool targets", () => {
  const directions = QUOTER_V2_REVIEWED_RETAINED_POOLS.flatMap((policy) => policy.inputAssetIds.map((stablecoinId) => ({ policy, stablecoinId })));
  const fixture = ({ policy, stablecoinId }: typeof directions[number]) => ({
    metrics: new Map([[stablecoinId, { pools: [{ poolId: `${policy.chain}:${policy.poolAddress}`, chain: policy.chain, project: policy.protocol, tvlUsd: stablecoinId === "ggbr-goldfish-gold" ? 300_000 : 100_000, symbol: "display label is not identity", poolType: "cg-concentrated", source: "cg_onchain", volumeUsd1d: 0 }] } as SourcePoolGraph]]),
    stablecoinPriceById: new Map<string, number>(policy.poolTokens.map((t) => [t.trackedAssetId, 1])),
    chainAddressToId: new Map<string, string>(policy.poolTokens.map((t) => [`${policy.chain}:${t.address}`, t.trackedAssetId])),
    capturedAt: 1_791_966_500,
  });

  it.each(directions)("builds the exact reviewed $stablecoinId direction without activating a deployment", (direction) => {
    const { policy, stablecoinId } = direction, input = fixture(direction);
    attachTargets(input);
    const target = input.metrics.get(stablecoinId)!.pools[0]!.extra?.measuredExecutionTarget;
    expect(DexMeasuredExecutionTargetSchema.safeParse(target).success).toBe(true);
    expect(target).toMatchObject({ adapterProfileId: policy.adapterProfileId, poolId: `${policy.chain}:${policy.poolAddress}`, feePips: policy.feePips, tokenIn: { trackedAssetId: stablecoinId }, poolTokenAddresses: policy.poolTokens.map((t) => t.address) });
    expect(getDexMeasuredExecutionDeployment(policy.adapterProfileId, policy.chain)?.factoryAddress).toBe(policy.factoryAddress);
    expect(isDexMeasuredExecutionTargetScoreEligible(target!)).toBe(true);
    expect(target!.targetId).toBe(buildDexMeasuredExecutionTargetId({ ...target!, tokenInAddress: target!.tokenIn.address, tokenOutAddress: target!.tokenOut.address }));
  });

  it("attaches closure marks on pinned EUR routes during FX closures", () => {
    const dir = directions.find((r) => r.stablecoinId === "eur0-usual")!;
    const at = Date.parse("2026-11-21T09:00:00Z") / 1000, mark = { priceUsd: 1.09, observedAtSec: at - 60, observedAtMode: "upstream" as const, source: "kraken+coinbase", corroboration: "multi-source" as const };
    const input = fixture(dir);
    input.capturedAt = at;
    input.stablecoinPriceById = Object.assign(new Map(dir.policy.poolTokens.map((t) => [t.trackedAssetId, 1.09])), { closureValuationMarks: new Map(dir.policy.poolTokens.map((t) => [t.trackedAssetId, mark])) });
    attachTargets(input);
    const target = input.metrics.get("eur0-usual")!.pools[0]!.extra?.measuredExecutionTarget;
    expect([target?.tokenIn.marketMark?.priceUsd, target?.tokenOut.marketMark?.priceUsd]).toEqual([1.09, 1.09]);
  });

  it("bounds the entire recovery packet without widening a request or quote cap", () => {
    const targets = directions.map((d) => { const i = fixture(d); attachTargets(i); return i.metrics.get(d.stablecoinId)!.pools[0]!.extra!.measuredExecutionTarget!; });
    expect(QUOTER_V2_REVIEWED_RETAINED_POOLS.length).toBeGreaterThan(0);
    expect(targets).toHaveLength(directions.length);
    const breakdown = estimateAdmissionCohortRpcRequestBreakdown(targets);
    expect(breakdown.totalRpcRequests).toBe(breakdown.setupRpcRequests + breakdown.quoteRpcRequests);
    expect(breakdown.setupRpcRequests).toBeGreaterThan(0);
    expect(breakdown.quoteRpcRequests).toBeGreaterThanOrEqual(targets.length);
    expect(breakdown.totalRpcRequests).toBeLessThanOrEqual(MEASURED_EXECUTION_RPC_REQUEST_LIMIT);
  });

  it("enrolls the reviewed six-decimal HOME to USDC direction without manufacturing execution evidence", () => {
    const input = fixture(directions.find((r) => r.stablecoinId === "home-homecoin")!);
    attachTargets(input);
    const extra = input.metrics.get("home-homecoin")!.pools[0]!.extra!, target = extra.measuredExecutionTarget!;
    expect(target).toMatchObject({
      poolId: "ethereum:0xd89278702e8221555b5d7d6a202551caffb7c50b", adapterProfileId: "uniswap-v3-quoter-v2", feePips: 100,
      tokenIn: { address: "0xb8919522331c59f5c16bdfaa6a121a6e03a91f62", decimals: 6, trackedAssetId: "home-homecoin" },
      tokenOut: { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, trackedAssetId: "usdc-circle" },
    });
    expect(isDexMeasuredExecutionTargetScoreEligible(target)).toBe(true);
    expect(target).not.toHaveProperty("capacityCurve");
    expect(extra).not.toHaveProperty("measuredExecution");
  });

  it.each(["different-pool", "wrong-home-identity", "missing-usdc-price"] as const)("keeps HOME %s unresolved", (refusal) => {
    const input = fixture(directions.find((r) => r.stablecoinId === "home-homecoin")!), pool = input.metrics.get("home-homecoin")!.pools[0]!;
    if (refusal === "different-pool") pool.poolId = "ethereum:0x67f9808238b92d228f3d7152b96e6f95c223d5af";
    if (refusal === "wrong-home-identity") input.chainAddressToId.set("ethereum:0xb8919522331c59f5c16bdfaa6a121a6e03a91f62", "unrelated-asset");
    if (refusal === "missing-usdc-price") input.stablecoinPriceById.delete("usdc-circle");
    attachTargets(input);
    expect(pool.extra?.measuredExecutionTarget).toBeUndefined();
  });

  it.each(["missing-price", "wrong-contract", "wrong-chain", "wrong-protocol", "decayed", "synthetic"] as const)("does not recover %s evidence", (refusal) => {
    const d = directions[0]!, input = fixture(d), pool = input.metrics.get(d.stablecoinId)!.pools[0]!;
    if (refusal === "missing-price") input.stablecoinPriceById.delete(d.stablecoinId);
    if (refusal === "wrong-contract") input.chainAddressToId.set(`${d.policy.chain}:${d.policy.poolTokens[1].address}`, "unrelated-asset");
    if (refusal === "wrong-chain") pool.chain = "ethereum";
    if (refusal === "wrong-protocol") pool.project = "uniswap-v3";
    if (refusal === "decayed") pool.extra = { measurement: { decayed: true } };
    if (refusal === "synthetic") pool.extra = { measurement: { synthetic: true } };
    attachTargets(input);
    expect(pool.extra?.measuredExecutionTarget).toBeUndefined();
  });

  it("preserves a descriptor already captured by the live source", () => {
    const d = directions[0]!, input = fixture(d);
    attachTargets(input);
    const pool = input.metrics.get(d.stablecoinId)!.pools[0]!, target = pool.extra!.measuredExecutionTarget!;
    attachTargets(input);
    expect(pool.extra!.measuredExecutionTarget).toBe(target);
  });
});
