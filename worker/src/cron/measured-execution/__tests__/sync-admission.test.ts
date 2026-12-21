import { describe, expect, it, vi } from "vitest";
import { MAX_RUNTIME_MS, MAX_PACED_QUOTE_RUNTIME_MS } from "../sync";
import { buildDexMeasuredExecutionProfile, createDexMeasuredExecutionRpcBudget } from "../profiles";
import { materializeEvmQuotePoint } from "../evm-quote-plan";
import type { DexMarketMark } from "../../../lib/dex-api-token-pricing";
import { buildMeasuredExecutionTargetValue } from "../inventory";
import { DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE, hasCurveFiatMarketValuation, hasQuotedCurveFiatMarketValuation } from "../valuation-admission";

import {
  DEX_MEASURED_ADAPTER_PROFILE_IDS,
  DexMeasuredExecutionProfileSchema,
  DexMeasuredExecutionTargetSchema,
  validateDexMeasuredExecutionProfile,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import type { DexExitRouteObservation } from "@shared/types/exit-route";
import {
  CONSERVATIVE_MULTICALL_BATCH_SIZE,
  MIN_MEASURED_EXECUTION_PACING_SAMPLES,
  admitTargetsWithinBudget,
  estimateAdmissionCohortRpcRequestBreakdown,
  estimateAdmissionCohortRpcRequests,
  estimateAdmissionRotationCycles,
  estimateRemainingMeasuredQuoteRpcRequests,
  hasCompleteDexMeasuredQuoteProgress,
  isDexMeasuredExecutionTargetScoreEligible,
  isDexMeasuredExecutionTargetInLane,
  isDiagnosticDexMeasuredQuoteFailure,
  projectMeasuredExecutionPacingStop,
  resolveMeasuredExecutionCronStatus,
  selectExpiringScoreBearingPriorityPacket,
  summarizeMeasuredExecutionQuoteFailures,
  type PublishedScoreBearingDexRoute,
} from "../admission";
import {
  UNISWAP_V4_ADAPTER_PROFILE_ID,
  UNISWAP_V4_HOOK_FREE_ADDRESS,
  computeUniswapV4PoolId,
  getUniswapV4Deployment,
} from "../uniswap-v4";
import {
  CURVE_DOLA_SUSDE_RATE_BEARING_POLICY,
  CURVE_NXUSD_METAPOOL_POLICY,
  CURVE_R3_METAPOOL_POLICIES,
  CURVE_USD1_METAPOOL_POLICY,
} from "@shared/lib/curve-composite-policies";
import {
  CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID,
  CURVE_CRYPTOSWAP_REVIEWED_COHORT,
} from "../curve-cryptoswap";
import {
  CURVE_3POOL_STABLESWAP_POLICY,
  CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
} from "../curve-stableswap";
import {
  CURVE_DUSD_USDC_STABLESWAP_NG_POLICY,
  CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
  CURVE_USDG_USDC_STABLESWAP_NG_POLICY,
} from "../curve-stableswap-ng";
import {
  UNISWAP_V4_REVIEWED_DEPLOYMENTS,
} from "@shared/lib/measured-execution-deployment-policies";
import { CURVE_3POOL_TOKEN_ADDRESSES } from "./measured-execution.test-support";

function quotePriceMismatch(target: Parameters<typeof isDiagnosticDexMeasuredQuoteFailure>[0]["target"]) {
  return { target, status: "failed" as const, failureReason: "profile-validation:quote-price-mismatch" as const };
}

function target(
  stablecoinId: string,
  retainedTvlUsd: number,
  suffix = stablecoinId,
  overrides: Partial<DexMeasuredExecutionTarget> = {},
): DexMeasuredExecutionTarget {
  return {
    schemaVersion: "dex-measured-target-v1",
    targetId: `target-${suffix}`,
    stablecoinId,
    adapterProfileId: "uniswap-v3-quoter-v2",
    protocol: "uniswap-v3",
    chain: "ethereum",
    poolId: "0x1111111111111111111111111111111111111111",
    tokenIn: {
      address: "0x2222222222222222222222222222222222222222",
      symbol: stablecoinId,
      decimals: 6,
      referencePriceUsd: 1,
      trackedAssetId: stablecoinId,
    },
    tokenOut: {
      address: "0x3333333333333333333333333333333333333333",
      symbol: "USDC",
      decimals: 6,
      referencePriceUsd: 1,
      trackedAssetId: "usdc-circle",
    },
    feePips: 100,
    retainedTvlUsd,
    retainedPoolPriceUsd: 1,
    capturedAt: 1_000,
    ...overrides,
  };
}

function curveStableSwapTarget(outputIndex: 0 | 1): DexMeasuredExecutionTarget {
  return target("usdt-tether", 160_000_000, `curve-3pool-${outputIndex}`, {
    adapterProfileId: DEX_MEASURED_ADAPTER_PROFILE_IDS.curveStableSwap,
    protocol: "curve",
    chain: "ethereum",
    poolId: "ethereum:0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7",
    poolTokenAddresses: CURVE_3POOL_TOKEN_ADDRESSES,
    tokenIn: {
      address: CURVE_3POOL_TOKEN_ADDRESSES[2]!,
      symbol: "USDT",
      decimals: 6,
      referencePriceUsd: 0.99925,
      trackedAssetId: "usdt-tether",
    },
    tokenOut: {
      address: CURVE_3POOL_TOKEN_ADDRESSES[outputIndex]!,
      symbol: outputIndex === 0 ? "DAI" : "USDC",
      decimals: outputIndex === 0 ? 18 : 6,
      referencePriceUsd: 1,
      trackedAssetId: outputIndex === 0 ? "dai-makerdao" : "usdc-circle",
    },
  });
}

function curveStableSwapNgTarget(): DexMeasuredExecutionTarget {
  const poolTokens = [
    "0xe343167631d89b6ffc58b88d6b7fb0228795491d",
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  ];
  return target("usdg-paxos", 20_501_133, "curve-usdg-ng", {
    adapterProfileId: DEX_MEASURED_ADAPTER_PROFILE_IDS.curveStableSwapNg,
    protocol: "curve",
    chain: "ethereum",
    poolId: "ethereum:0xc061caa073f3d95f80f8e5428d32d2d76f5e1622",
    poolTokenAddresses: poolTokens,
    tokenIn: {
      address: poolTokens[0]!,
      symbol: "USDG",
      decimals: 6,
      referencePriceUsd: 1,
      trackedAssetId: "usdg-paxos",
    },
    tokenOut: {
      address: poolTokens[1]!,
      symbol: "USDC",
      decimals: 6,
      referencePriceUsd: 1,
      trackedAssetId: "usdc-circle",
    },
  });
}

function curveNxusdTarget(): DexMeasuredExecutionTarget {
  const policy = CURVE_NXUSD_METAPOOL_POLICY;
  const tokenIn = policy.executionTokens[policy.inputIndex]!;
  const tokenOut = policy.executionTokens[policy.outputIndex]!;
  return target(policy.stablecoinId, 328_267, "curve-nxusd", {
    adapterProfileId: policy.adapterProfileId,
    protocol: "curve",
    chain: policy.chain,
    poolId: `${policy.chain}:${policy.poolAddress}`,
    poolTokenAddresses: policy.executionTokens.map((token) => token.address),
    tokenIn: {
      ...tokenIn,
      referencePriceUsd: 0.8094,
    },
    tokenOut: {
      ...tokenOut,
      referencePriceUsd: 0.99986,
    },
  });
}

function publishedRoute(
  measuredTarget: DexMeasuredExecutionTarget,
  observedAt: number,
): PublishedScoreBearingDexRoute {
  const observation: DexExitRouteObservation = {
    routeId: `dex:test:${measuredTarget.targetId}`,
    routeFamily: "dex-amm",
    scope: {
      kind: "chain-contract",
      chain: measuredTarget.chain,
      contractOrPoolId: measuredTarget.poolId,
      protocol: measuredTarget.protocol,
    },
    requestedNotionalUsd: 25_000_000,
    settlementHorizonSec: 300,
    maxCostBps: 200,
    executableUsd: 10_000_000,
    completionRatio: 0.4,
    output: {
      kind: "tracked-stablecoin",
      trackedAssetIds: measuredTarget.tokenOut.trackedAssetId
        ? [measuredTarget.tokenOut.trackedAssetId]
        : undefined,
      assetKeys: [`${measuredTarget.chain.toLowerCase()}:${measuredTarget.tokenOut.address}`],
    },
    evidenceKind: "measured-executable-depth",
    adapterProfileId: measuredTarget.adapterProfileId,
    confidence: "high",
    scoreEligible: true,
    observedAt,
    freshnessSeconds: 0,
    commonModeKeys: [
      `chain:${measuredTarget.chain.toLowerCase()}`,
      `pool:${measuredTarget.poolId}`,
    ],
  };
  return { stablecoinId: measuredTarget.stablecoinId, observation };
}

describe("PKT-5 current-policy lane fencing — 2026-10-14", () => {
  it.each(["base", "bsc", "arbitrum", "polygon", "tempo"])(
    "keeps a reviewed V4 %s target in shadow despite positive retained value",
    (chain) => {
      const measuredTarget = target("usdc-circle", 25_000_000, `pkt5-v4-${chain}`, {
        adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
        protocol: "uniswap-v4",
        chain,
      });
      expect(isDexMeasuredExecutionTargetScoreEligible(measuredTarget)).toBe(false);
      expect(isDexMeasuredExecutionTargetInLane(measuredTarget, "active")).toBe(false);
      expect(isDexMeasuredExecutionTargetInLane(measuredTarget, "shadow")).toBe(true);
    },
  );

  it.each([
    ["hyperswap-v3-quoter-v2", "hyperswap-v3", "hyperevm"],
    ["kodiak-v3-quoter-v2", "kodiak-v3", "berachain"],
  ])("keeps %s collection separate from active admission", (adapterProfileId, protocol, chain) => {
    const measuredTarget = target("usdc-circle", 25_000_000, `pkt5-${chain}`, {
      adapterProfileId,
      protocol,
      chain,
    });
    expect(isDexMeasuredExecutionTargetScoreEligible(measuredTarget)).toBe(false);
    expect(isDexMeasuredExecutionTargetInLane(measuredTarget, "active")).toBe(false);
    expect(isDexMeasuredExecutionTargetInLane(measuredTarget, "shadow")).toBe(true);
    expect(isDexMeasuredExecutionTargetInLane({ ...measuredTarget, protocol: "uniswap-v3" }, "shadow")).toBe(false);
  });
});

describe("measured execution overflow admission", () => {
  const stableSwapPacket = () => [curveStableSwapTarget(0), curveStableSwapTarget(1)];
  const untrackedOutputTarget = () => target("coin-a", 100_000, "untracked-output", {
    tokenOut: {
      address: "0x3333333333333333333333333333333333333333",
      symbol: "PRD", decimals: 10, referencePriceUsd: 0.00052,
    },
  });

  function singleCycleStatus(attemptedFailureCount: number) {
    return resolveMeasuredExecutionCronStatus({
      attemptedFailureCount, deferredCount: 0, admissionRotationCycles: 1, cursorWriteStatus: "not-needed",
    });
  }

  function deferredStatus(admissionRotationCycles: number | null, cursorWriteStatus: "written" | "write-failed") {
    return resolveMeasuredExecutionCronStatus({
      attemptedFailureCount: 0, deferredCount: 2, admissionRotationCycles, cursorWriteStatus,
    });
  }

  it("estimates setup, execution phases, and singleton-retry headroom", () => {
    expect(estimateAdmissionCohortRpcRequestBreakdown([target("coin-low", 100_000)]))
      .toEqual({ setupRpcRequests: 4, quoteRpcRequests: 7, totalRpcRequests: 11 });
    expect(estimateAdmissionCohortRpcRequests([target("coin-high", 10_000_000)])).toBe(14);
  });

  it("counts phase-separated batches at adapter and batch boundaries", () => {
    const lowTargets = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        target("coin-a", 100_000, `coin-a-${index}`),
      );
    expect(estimateAdmissionCohortRpcRequests(lowTargets(8))).toBe(18);
    expect(estimateAdmissionCohortRpcRequests(lowTargets(9))).toBe(25);
    expect(
      estimateAdmissionCohortRpcRequests([
        target("coin-a", 100_000),
        target("coin-b", 100_000, "coin-b", {
          chain: "base",
          adapterProfileId: "pancakeswap-v3-quoter-v2",
          protocol: "pancakeswap",
        }),
      ]),
    ).toBe(22);
  });

  it("budgets V4 runtime bindings and pinned pool-state proof", () => {
    const poolTokenAddresses = [
      "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      "0xdac17f958d2ee523a2206206994597c13d831ec7",
    ] as const;
    const poolId = computeUniswapV4PoolId({
      currency0: poolTokenAddresses[0],
      currency1: poolTokenAddresses[1],
      feePips: 100,
      tickSpacing: 1,
      hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    });
    const measuredTarget = target("usdc-circle", 20_000_000, "uniswap-v4", {
      adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
      protocol: "uniswap-v4",
      poolId: `ethereum:${poolId}`,
      poolTokenAddresses: [...poolTokenAddresses],
      tokenIn: {
        address: poolTokenAddresses[0],
        symbol: "USDC",
        decimals: 6,
        referencePriceUsd: 1,
        trackedAssetId: "usdc-circle",
      },
      tokenOut: {
        address: poolTokenAddresses[1],
        symbol: "USDT",
        decimals: 6,
        referencePriceUsd: 1,
        trackedAssetId: "usdt-tether",
      },
      feePips: 100,
      tickSpacing: 1,
      hookAddress: UNISWAP_V4_HOOK_FREE_ADDRESS,
    });

    expect(estimateAdmissionCohortRpcRequestBreakdown([measuredTarget])).toEqual({
      setupRpcRequests: 6,
      quoteRpcRequests: 9,
      totalRpcRequests: 15,
    });
  });

  it("recognizes both reviewed StableSwap directions as one quote-batch cohort", () => {
    const packet = stableSwapPacket();

    expect(estimateAdmissionCohortRpcRequestBreakdown(packet)).toEqual({
      setupRpcRequests: 12,
      quoteRpcRequests: 8,
      totalRpcRequests: 20,
    });
    const admission = admitTargetsWithinBudget(packet, { maxEstimatedRpcRequests: 20 });
    expect([...admission.admitted]).toEqual([
      "target-curve-3pool-0",
      "target-curve-3pool-1",
    ]);
    expect(admission.deferred.size).toBe(0);
  });

  it("admits the reviewed USDG StableSwap-NG route as one exact quote cohort", () => {
    const measuredTarget = curveStableSwapNgTarget();

    expect(estimateAdmissionCohortRpcRequestBreakdown([measuredTarget])).toEqual({
      setupRpcRequests: 11,
      quoteRpcRequests: 8,
      totalRpcRequests: 19,
    });
    const admission = admitTargetsWithinBudget([measuredTarget], {
      maxEstimatedRpcRequests: 19,
    });
    expect([...admission.admitted]).toEqual(["target-curve-usdg-ng"]);
    expect(admission.deferred.size).toBe(0);
  });

  it("counts every NXUSD composite identity proof before ordinary cursor admission", () => {
    const measuredTarget = curveNxusdTarget();

    expect(estimateAdmissionCohortRpcRequestBreakdown([measuredTarget])).toEqual({
      setupRpcRequests: 20,
      quoteRpcRequests: 6,
      totalRpcRequests: 26,
    });
    expect(
      admitTargetsWithinBudget([measuredTarget], {
        maxEstimatedRpcRequests: 25,
      }).admitted.size,
    ).toBe(0);
    expect(
      [...admitTargetsWithinBudget([measuredTarget], {
        maxEstimatedRpcRequests: 26,
      }).admitted],
    ).toEqual(["target-curve-nxusd"]);
  });

  it("reserves the published score-bearing packet with the earliest expiry", () => {
    const normal = target("coin-normal", 100_000);
    const stable = curveStableSwapNgTarget();
    const selected = selectExpiringScoreBearingPriorityPacket(
      [normal, stable],
      [
        publishedRoute(normal, 2_000),
        publishedRoute(stable, 0),
      ],
    );

    // Every measured route expires at +10800, so the older NG quote (observed
    // at 0) expires before the normal route observed at 2000.
    expect(selected).toEqual({
      targetIds: [stable.targetId],
      observedAtSec: 0,
      expiresAtSec: 10_800,
      estimatedRpcRequests: 19,
    });
  });

  it("keeps the two reviewed StableSwap directions atomic in priority admission", () => {
    const packet = stableSwapPacket();
    const selected = selectExpiringScoreBearingPriorityPacket(
      packet,
      packet.map((row) => publishedRoute(row, 1_000)),
    );

    expect(selected).toEqual({
      targetIds: [
        "target-curve-3pool-0",
        "target-curve-3pool-1",
      ],
      observedAtSec: 1_000,
      expiresAtSec: 11_800,
      estimatedRpcRequests: 20,
    });
  });

  it("does not reserve a partial StableSwap priority packet", () => {
    const packet = stableSwapPacket();

    expect(
      selectExpiringScoreBearingPriorityPacket(
        packet,
        [publishedRoute(packet[0]!, 1_000)],
      ),
    ).toBeNull();
  });
  it("admits fresh targets without a published route while protecting measured-route priority", () => {
    const scored = target("coin-scored", 100_000, "scored");
    const fresh = target("coin-new", 100_000, "fresh");
    const priority = selectExpiringScoreBearingPriorityPacket([scored, fresh], [publishedRoute(scored, 1_000)]);
    const admission = admitTargetsWithinBudget([scored, fresh], {
      maxEstimatedRpcRequests: 20,
      priorityTargetIds: new Set(priority?.targetIds),
    });

    expect(admission.priorityAdmitted).toEqual(new Set([scored.targetId]));
    expect(admission.admitted).toEqual(new Set([scored.targetId, fresh.targetId]));
    expect(admission.estimatedRpcRequests).toBeLessThanOrEqual(20);
    expect(estimateAdmissionRotationCycles([fresh])).toBe(1);
  });

  it("admits one bounded priority without letting it advance the tail cursor", () => {
    const priority = target("coin-priority", 100_000);
    const tail = target("coin-tail", 100_000, "coin-tail", {
      chain: "base",
      adapterProfileId: "pancakeswap-v3-quoter-v2",
      protocol: "pancakeswap",
    });
    const options = {
      cursor: "coin-priority",
      maxEstimatedRpcRequests: 11,
      priorityTargetIds: new Set([priority.targetId]),
      priorityMaxEstimatedRpcRequests: 20,
    };
    const admission = admitTargetsWithinBudget([priority, tail], options);
    expect(estimateAdmissionRotationCycles([priority, tail], options, admission)).toBeNull();
    expect([...admission.priorityAdmitted]).toEqual([priority.targetId]);
    expect([...admission.admitted]).toEqual([priority.targetId]);
    expect([...admission.deferred]).toEqual([tail.targetId]);
    expect(admission.estimatedRpcRequests).toBe(11);
    expect(admission.nextCursor).toBe("coin-priority");
  });

  it("rejects a priority packet above its separate reservation cap", () => {
    const packet = stableSwapPacket();
    const admission = admitTargetsWithinBudget(packet, {
      maxEstimatedRpcRequests: 20,
      priorityTargetIds: new Set(packet.map((row) => row.targetId)),
      priorityMaxEstimatedRpcRequests: 19,
    });

    expect(admission.priorityAdmitted.size).toBe(0);
    expect(admission.estimatedRpcRequests).toBeLessThanOrEqual(20);
  });

  it("keeps the priority reservation at 20 when a caller requests a higher cap", () => {
    const packet = [
      curveStableSwapTarget(0),
      curveStableSwapTarget(1),
      target("coin-extra", 100_000, "coin-extra", {
        chain: "base",
        adapterProfileId: "pancakeswap-v3-quoter-v2",
        protocol: "pancakeswap",
      }),
    ];
    const admission = admitTargetsWithinBudget(packet, {
      maxEstimatedRpcRequests: 100,
      priorityTargetIds: new Set(packet.map((row) => row.targetId)),
      priorityMaxEstimatedRpcRequests: 100,
    });

    expect(estimateAdmissionCohortRpcRequests(packet)).toBeGreaterThan(20);
    expect(admission.priorityAdmitted.size).toBe(0);
  });

  it("keeps selector overrides from admitting a packet estimated above 20", () => {
    const policy = CURVE_DOLA_SUSDE_RATE_BEARING_POLICY;
    const tokenIn = policy.poolTokens[policy.inputIndex]!;
    const tokenOut = policy.poolTokens[policy.outputIndex]!;
    const composite = target(
      policy.stablecoinId,
      39_000_000,
      "curve-composite",
      {
        adapterProfileId: policy.adapterProfileId,
        protocol: "curve",
        chain: policy.chain,
        poolId: `${policy.chain}:${policy.poolAddress}`,
        poolTokenAddresses: policy.poolTokens.map((token) => token.address),
        tokenIn: {
          ...tokenIn,
          referencePriceUsd: 1.24,
        },
        tokenOut: {
          ...tokenOut,
          referencePriceUsd: 0.996,
        },
      },
    );

    expect(estimateAdmissionCohortRpcRequests([composite])).toBeGreaterThan(20);
    expect(
      selectExpiringScoreBearingPriorityPacket(
        [composite],
        [publishedRoute(composite, 1_000)],
        100,
      ),
    ).toBeNull();
  });

  it("rotates the deterministic coin-level tail instead of starving it", () => {
    const targets = [target("coin-a", 100_000), target("coin-b", 100_000), target("coin-c", 100_000)];
    const first = admitTargetsWithinBudget(targets, {
      maxEstimatedRpcRequests: 11,
    });
    const second = admitTargetsWithinBudget(targets, {
      cursor: first.nextCursor,
      maxEstimatedRpcRequests: 11,
    });
    const third = admitTargetsWithinBudget(targets, {
      cursor: second.nextCursor,
      maxEstimatedRpcRequests: 11,
    });

    expect([...first.admitted]).toEqual(["target-coin-a"]);
    expect([...second.admitted]).toEqual(["target-coin-b"]);
    expect([...third.admitted]).toEqual(["target-coin-c"]);
    expect(first.deferred.size).toBe(2);
    expect(second.deferred.size).toBe(2);
    expect(third.deferred.size).toBe(2);
  });

  it("rotates heterogeneous coin groups without starving the tail", () => {
    const targets = [
      target("coin-a", 100_000, "coin-a-1"),
      target("coin-a", 100_000, "coin-a-2"),
      target("coin-a", 100_000, "coin-a-3"),
      target("coin-a", 100_000, "coin-a-4"),
      target("coin-b", 10_000_000),
      target("coin-c", 100_000),
    ];
    const first = admitTargetsWithinBudget(targets, { maxEstimatedRpcRequests: 14 });
    const second = admitTargetsWithinBudget(targets, {
      cursor: first.nextCursor,
      maxEstimatedRpcRequests: 14,
    });
    const third = admitTargetsWithinBudget(targets, {
      cursor: second.nextCursor,
      maxEstimatedRpcRequests: 14,
    });

    expect([...first.admitted]).toEqual(["target-coin-b"]);
    expect([...second.admitted]).toEqual([
      "target-coin-a-1",
      "target-coin-a-2",
      "target-coin-a-3",
      "target-coin-a-4",
    ]);
    expect([...third.admitted]).toEqual(["target-coin-c"]);
    expect(new Set([...first.admitted, ...second.admitted, ...third.admitted]).size).toBe(6);
    expect(
      estimateAdmissionRotationCycles(targets, { maxEstimatedRpcRequests: 14 }),
    ).toBe(3);
  });

  it("reuses cycle 1 admission and skips rescanning priority membership", () => {
    const ts = [target("coin-a", 100_000), target("coin-b", 100_000), target("coin-c", 100_000)];
    const ids = new Set<string>(), has = vi.spyOn(ids, "has");
    const opts = { cursor: "coin-b", maxEstimatedRpcRequests: 11, priorityTargetIds: ids };
    const first = admitTargetsWithinBudget(ts, opts);
    const one = has.mock.calls.length;
    expect(one).toBe(ts.length);
    has.mockClear();
    const exp = estimateAdmissionRotationCycles(ts, opts);
    expect(exp).toBe(3);
    const full = has.mock.calls.length;
    has.mockClear();
    expect(estimateAdmissionRotationCycles(ts, opts, first)).toBe(exp);
    expect(has).toHaveBeenCalledTimes(full - one);
  });

  it("packs later cohorts while resuming at the first deferred cohort", () => {
    const targets = [
      target("coin-a", 10_000_000),
      target("coin-b", 100_000, "coin-b-1"),
      target("coin-b", 100_000, "coin-b-2"),
      target("coin-b", 100_000, "coin-b-3"),
      target("coin-b", 100_000, "coin-b-4"),
      target("coin-c", 100_000),
    ];
    const first = admitTargetsWithinBudget(targets, { maxEstimatedRpcRequests: 15 });
    const second = admitTargetsWithinBudget(targets, {
      cursor: first.nextCursor,
      maxEstimatedRpcRequests: 15,
    });

    expect([...first.admitted]).toEqual(["target-coin-a", "target-coin-c"]);
    expect([...first.deferred]).toEqual([
      "target-coin-b-1",
      "target-coin-b-2",
      "target-coin-b-3",
      "target-coin-b-4",
    ]);
    expect(first.estimatedRpcRequests).toBe(15);
    expect(first.nextCursor).toBe("coin-a");
    expect([...second.admitted]).toContain("target-coin-b-1");
    expect(
      estimateAdmissionRotationCycles(targets, { maxEstimatedRpcRequests: 15 }),
    ).toBe(2);
  });

  it("surfaces an oversized coin group, continues admitting later groups, and degrades the run", () => {
    const targets = [
      target("coin-a", 100_000, "coin-a-1"),
      target("coin-a", 100_000, "coin-a-2"),
      target("coin-b", 100_000),
    ];
    const admission = admitTargetsWithinBudget(targets, { maxEstimatedRpcRequests: 11 });

    expect(admission.oversizedCoinIds).toEqual(["coin-a"]);
    expect([...admission.oversized]).toEqual(["target-coin-a-1", "target-coin-a-2"]);
    expect([...admission.admitted]).toEqual(["target-coin-b"]);

    // The same cohort already names the condition in run metadata; the cron
    // verdict must degrade instead of publishing the run as healthy.
    const admissionRotationCycles = estimateAdmissionRotationCycles(
      targets,
      { maxEstimatedRpcRequests: 11 },
    );
    expect(admissionRotationCycles).toBe(1);
    expect(estimateAdmissionRotationCycles(targets, { maxEstimatedRpcRequests: 11 }, admission)).toBe(1);
    expect(resolveMeasuredExecutionCronStatus({
      attemptedFailureCount: 0,
      deferredCount: admission.deferred.size - admission.oversized.size,
      oversizedCoinCount: admission.oversizedCoinIds.length,
      admissionRotationCycles,
      cursorWriteStatus: "not-needed",
    })).toBe("degraded");
  });

  it("keeps durable budget deferral healthy while degrading actionable or non-durable gaps", () => {
    expect(deferredStatus(2, "written")).toBe("ok");
    expect(deferredStatus(2, "write-failed")).toBe("degraded");
    expect(singleCycleStatus(1)).toBe("degraded");
  });

  it("classifies score-eligible EVM targets separately from shadow diagnostics", () => {
    expect(isDexMeasuredExecutionTargetScoreEligible(target("coin-a", 100_000))).toBe(true);
    expect(
      isDexMeasuredExecutionTargetScoreEligible(
        target("coin-b", 100_000, "base-univ3", {
          chain: "base",
          adapterProfileId: "uniswap-v3-quoter-v2",
          protocol: "uniswap-v3",
        }),
      ),
    ).toBe(false);
    expect(
      isDexMeasuredExecutionTargetScoreEligible(
        target("coin-d", 100_000, "aero", {
          chain: "base",
          adapterProfileId: "aerodrome-slipstream-quoter-v2",
          protocol: "aerodrome-slipstream",
        }),
      ),
    ).toBe(true);
    expect(
      isDexMeasuredExecutionTargetScoreEligible(
        target("coin-e", 100_000, "uniswap-v4", {
          chain: "ethereum",
          adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
          protocol: "uniswap-v4",
        }),
      ),
    ).toBe(true);
  });

  it("keeps empty score-eligible V4 failures blocking when positive read proof is missing", () => {
    const emptyPool = target("usdc-circle", 112_500, "empty-v4", {
      adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
      protocol: "uniswap-v4",
      tokenOut: {
        address: "0x9ce84f6a69986a83d92c324df10bc8e64771030f",
        symbol: "CHEX", decimals: 18, referencePriceUsd: 0.01753347,
      },
    });
    const summary = summarizeMeasuredExecutionQuoteFailures([{
      target: emptyPool, status: "failed", failureReason: "pool-uninitialized-or-empty",
    }]);
    expect(summary).toMatchObject({
      scoreEligibleAttemptedFailureCount: 1,
      scoreEligibleDiagnosticFailureCount: 0,
      scoreEligibleBlockingFailureCount: 1,
    });
    expect(singleCycleStatus(summary.scoreEligibleBlockingFailureCount)).toBe("degraded");
  });

  it("excludes only proven empty pool outcomes and does not recount retained observations as attempts", () => {
    const emptyPool = target("usdc-circle", 100_000, "proven-empty", {
      adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID, protocol: "uniswap-v4",
      poolId: `0x${"11".repeat(32)}`,
    });
    const rawPayload = {
      adapterProfileId: emptyPool.adapterProfileId, targetId: emptyPool.targetId,
      emptyPoolObservation: { observedAtSec: 1_000, sourceQuoteGenerationId: "empty-generation", blockNumber: 123,
        poolId: emptyPool.poolId, liquidity: "0", sqrtPriceX96: "100" },
      reprobeEligibleAtSec: 4_600, reused: false,
    };
    const current = { target: emptyPool, status: "failed" as const, failureReason: "pool-uninitialized-or-empty", rawPayload };
    expect(summarizeMeasuredExecutionQuoteFailures([current])).toMatchObject({
      attemptedFailureCount: 1, positiveEmptyPoolCount: 1, scoreEligibleBlockingFailureCount: 0,
    });
    expect(summarizeMeasuredExecutionQuoteFailures([{ ...current, observedThisRun: false }])).toMatchObject({
      attemptedFailureCount: 0, positiveEmptyPoolCount: 1, scoreEligibleBlockingFailureCount: 0,
    });
    expect(summarizeMeasuredExecutionQuoteFailures([{ ...current, rawPayload: { ...rawPayload,
      emptyPoolObservation: { ...rawPayload.emptyPoolObservation, liquidity: "20" } } }]).scoreEligibleBlockingFailureCount).toBe(1);
  });

  it.each([
    ["crvusd-curve", "cjpy-yamato", "0xca546ae6c3b2bb9fba2b6e5eeb0881097cece5b0", 1_427.32, 984.86],
    ["frxusd-frax", "krwq-iq", "0x26d85588b9ed20aba4fa8fb9b3c8977c4aad133c", 1_070.48, 995.55],
  ])("requires an independent token mark to value %s/%s", (id, counterId, pool, fxUsd, marketUsd) => {
    const capturedAt = Date.parse("2026-11-28T19:00:00Z") / 1000;
    const { targetId: _fixtureTargetId, ...fixture } = target(id, 100_000);
    const input = { ...fixture, capturedAt, protocol: "curve", poolId: `ethereum:${pool}`,
      adapterProfileId: CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID, feePips: undefined,
      poolTokenAddresses: [fixture.tokenIn.address, fixture.tokenOut.address],
      tokenOut: { ...fixture.tokenOut, trackedAssetId: counterId, referencePriceUsd: fxUsd / 1e6 } };
    const mark = { priceUsd: marketUsd / 1e6, observedAtSec: capturedAt - 60,
      observedAtMode: "upstream" as const, source: "coingecko",
      upstreamKeys: ["ethereum:0x1111111111111111111111111111111111111111"] };
    const build = (marks: ReadonlyMap<string, DexMarketMark> = new Map()) =>
      buildMeasuredExecutionTargetValue(input, { tokenOut: Object.assign(new Map([[counterId, mark.priceUsd]]), { marketMarks: marks }) });
    const unavailable = build();
    expect(hasCurveFiatMarketValuation(unavailable, capturedAt)).toBe(false);
    expect(hasCurveFiatMarketValuation(build(new Map([[counterId, { ...mark, observedAtSec: capturedAt - 1801 }]])), capturedAt)).toBe(false);
    for (const bad of [
      { upstreamKeys: undefined, pricePoolKeys: undefined },
      { upstreamKeys: [] },
      { upstreamKeys: ["venue:coingecko"] },
      { upstreamKeys: [input.poolId] },
      { upstreamKeys: undefined, pricePoolKeys: [input.poolId] },
      { observedAtMode: undefined },
    ]) {
      expect(hasCurveFiatMarketValuation(build(new Map([[counterId, { ...mark, ...bad }]])), capturedAt)).toBe(false);
    }
    expect(summarizeMeasuredExecutionQuoteFailures([{
      target: unavailable, status: "failed", failureReason: DEX_MEASURED_CURVE_FIAT_VALUATION_UNAVAILABLE,
    }])).toMatchObject({ scoreEligibleDiagnosticFailureCount: 1, scoreEligibleBlockingFailureCount: 0 });

    const measured = DexMeasuredExecutionTargetSchema.parse(build(new Map([[counterId, mark]])));
    const { valuationPolicy, ...legacy } = measured.tokenOut.marketMark!;
    expect(valuationPolicy).toBe("independent-token-market-v1");
    const legacyTarget = DexMeasuredExecutionTargetSchema.parse({ ...measured, tokenOut: { ...measured.tokenOut, marketMark: legacy } });
    expect(hasCurveFiatMarketValuation(legacyTarget, capturedAt)).toBe(false);
    expect(hasCurveFiatMarketValuation(measured, capturedAt)).toBe(true);
    expect(measured.tokenOut.referencePriceUsd).toBe(marketUsd / 1e6);
    const issues = (amountOutRaw: bigint) => {
      const point = materializeEvmQuotePoint({ amountInRaw: 1_000_000_000n, amountOutRaw, callData: "0x12",
        returnData: "0x34", tokenIn: measured.tokenIn, tokenOut: measured.tokenOut, adapterMetadata: {} })!;
      const profile = DexMeasuredExecutionProfileSchema.parse(buildDexMeasuredExecutionProfile({ target: measured, points: [point], targetGenerationId: "targets",
        quoteGenerationId: "quotes", quotedAt: capturedAt, blockNumber: 1, blockHash: `0x${"ab".repeat(32)}`,
        endpointAddress: pool as `0x${string}`, endpointCodeHash: `0x${"cd".repeat(32)}` }));
      expect(hasQuotedCurveFiatMarketValuation(measured, profile)).toBe(true);
      expect(hasQuotedCurveFiatMarketValuation(measured, { ...profile, tokenOut: legacyTarget.tokenOut })).toBe(false);
      return validateDexMeasuredExecutionProfile({ profile, quotedTarget: measured, currentTarget: measured,
        expectedTargetGenerationId: "targets", expectedQuoteGenerationId: "quotes", nowSec: capturedAt });
    };
    expect(issues(1_000_000_000_000n)).not.toContain("quote-price-mismatch");
    expect(issues(1_040_000_000_000n)).toContain("quote-price-mismatch");
  });

  it("keeps untracked pool-implied price mismatches diagnostic for cron status", () => {
    const poolImpliedDrift = untrackedOutputTarget();
    const trackedMismatch = target("coin-b", 100_000, "tracked-output");
    const summary = summarizeMeasuredExecutionQuoteFailures([
      quotePriceMismatch(poolImpliedDrift),
      quotePriceMismatch(trackedMismatch),
      {
        target: target("coin-c", 100_000, "transport-failure"),
        status: "failed",
        failureReason: "transport-error",
      },
    ]);

    expect(isDiagnosticDexMeasuredQuoteFailure(quotePriceMismatch(poolImpliedDrift))).toBe(true);
    expect(isDiagnosticDexMeasuredQuoteFailure(quotePriceMismatch(trackedMismatch))).toBe(false);
    expect(summary).toMatchObject({
      attemptedFailureCount: 3,
      scoreEligibleAttemptedFailureCount: 3,
      scoreEligibleDiagnosticFailureCount: 1,
      scoreEligibleBlockingFailureCount: 2,
      diagnosticAttemptedFailureCount: 1,
    });
    expect(singleCycleStatus(summary.scoreEligibleBlockingFailureCount)).toBe("degraded");
  });

  it("does not degrade when only pool-implied price drift fails score-eligible quotes", () => {
    const poolImpliedDrift = untrackedOutputTarget();
    const summary = summarizeMeasuredExecutionQuoteFailures([
      quotePriceMismatch(poolImpliedDrift),
    ]);

    expect(summary.scoreEligibleAttemptedFailureCount).toBe(1);
    expect(summary.scoreEligibleBlockingFailureCount).toBe(0);
    expect(summary.diagnosticAttemptedFailureCount).toBe(1);
    expect(singleCycleStatus(summary.scoreEligibleBlockingFailureCount)).toBe("ok");
  });

  it("keeps targets outside the published score-bearing set diagnostic", () => {
    const summary = summarizeMeasuredExecutionQuoteFailures([
      {
        target: target("coin-outside", 100_000),
        status: "failed",
        failureReason: "score-bearing-route-unavailable",
      },
    ]);

    expect(summary).toMatchObject({
      attemptedFailureCount: 0,
      scoreEligibleAttemptedFailureCount: 0,
      scoreEligibleBlockingFailureCount: 0,
    });
    expect(singleCycleStatus(summary.scoreEligibleBlockingFailureCount)).toBe("ok");
  });

  it("allows four quarter-hour active opportunities but retains the shadow rotation guard", () => {
    const input = {
      attemptedFailureCount: 0, deferredCount: 2,
      admissionRotationCycles: 4, cursorWriteStatus: "written" as const,
    };
    expect(resolveMeasuredExecutionCronStatus({ ...input, maxAdmissionRotationCycles: 4 })).toBe("ok");
    expect(resolveMeasuredExecutionCronStatus(input)).toBe("degraded");
    expect(resolveMeasuredExecutionCronStatus({
      ...input, admissionRotationCycles: 5, maxAdmissionRotationCycles: 4,
    })).toBe("degraded");
    expect(resolveMeasuredExecutionCronStatus({
      ...input, cursorWriteStatus: "write-failed", maxAdmissionRotationCycles: 4,
    })).toBe("degraded");
    expect(resolveMeasuredExecutionCronStatus({
      ...input, attemptedFailureCount: 1, maxAdmissionRotationCycles: 4,
    })).toBe("degraded");
  });

  it("degrades rotation that cannot refresh every admitted target within one hour", () => {
    expect(deferredStatus(3, "written")).toBe("degraded");
    expect(deferredStatus(null, "written")).toBe("degraded");
  });
});

describe("measured execution runtime budget completion", () => {
  it("preserves targets that completed their required probe set before the global budget stop", () => {
    const measuredTarget = target("coin-a", 100_000);

    expect(
      hasCompleteDexMeasuredQuoteProgress({
        target: measuredTarget,
        points: [{ inputUsd: 1_000 }, { inputUsd: 100_000 }],
        stopped: false,
      }),
    ).toBe(true);
    expect(
      hasCompleteDexMeasuredQuoteProgress({
        target: measuredTarget,
        points: [{ inputUsd: 1_000 }],
        stopped: false,
      }),
    ).toBe(false);
  });

  it("treats a deterministic cost-bound stop as complete, including measured zero", () => {
    expect(
      hasCompleteDexMeasuredQuoteProgress({
        target: target("coin-a", 10_000_000),
        points: [{ inputUsd: 1_000 }],
        stopped: true,
      }),
    ).toBe(true);
  });
});

describe("measured profile score-eligibility contract", () => {
  it("scores a measured profile only when the shared capability registry and the worker policy agree", () => {
    const profile = (
      adapterProfileId: string,
      chain: string,
      poolId: string,
      scoreEligible: boolean,
    ) => ({ adapterProfileId, chain, poolId, scoreEligible });
    const workerDeclaredProfiles = [
      ...[
        CURVE_DOLA_SUSDE_RATE_BEARING_POLICY,
        CURVE_USD1_METAPOOL_POLICY,
        CURVE_NXUSD_METAPOOL_POLICY,
        ...CURVE_R3_METAPOOL_POLICIES,
      ].map((policy) => profile(
        policy.adapterProfileId,
        policy.chain,
        `${policy.chain}:${policy.poolAddress}`,
        policy.scoreEligible,
      )),
      ...CURVE_CRYPTOSWAP_REVIEWED_COHORT.map((policy) => profile(
        CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID,
        policy.chain,
        `${policy.chain}:${policy.poolAddress}`,
        true,
      )),
      profile(
        CURVE_STABLESWAP_ADAPTER_PROFILE_ID,
        CURVE_3POOL_STABLESWAP_POLICY.chain,
        `${CURVE_3POOL_STABLESWAP_POLICY.chain}:${CURVE_3POOL_STABLESWAP_POLICY.poolAddress}`,
        CURVE_3POOL_STABLESWAP_POLICY.scoreEligible,
      ),
      ...[
        CURVE_USDG_USDC_STABLESWAP_NG_POLICY,
        CURVE_DUSD_USDC_STABLESWAP_NG_POLICY,
      ].map((policy) => profile(
        CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
        policy.chain,
        `${policy.chain}:${policy.poolAddress}`,
        policy.scoreEligible,
      )),
      ...UNISWAP_V4_REVIEWED_DEPLOYMENTS.map((deployment) => deployment.chain).map(
        (chain) => {
          const deployment = getUniswapV4Deployment(chain);
          if (!deployment) throw new Error(`missing Uniswap V4 deployment for ${chain}`);
          return profile(
            UNISWAP_V4_ADAPTER_PROFILE_ID,
            chain,
            `${chain}:0x${"ab".repeat(32)}`,
            deployment.scoreEligible,
          );
        },
      ),
    ];

    for (const { scoreEligible, ...target } of workerDeclaredProfiles) {
      expect(
        isDexMeasuredExecutionTargetScoreEligible(target as DexMeasuredExecutionTarget),
      ).toBe(scoreEligible);
    }
  });
});

describe("measured execution quote pacing", () => {
  it("stops RPC work at eight minutes and quote admission at five minutes", () => {
    expect(MAX_RUNTIME_MS).toBe(480_000);
    expect(MAX_PACED_QUOTE_RUNTIME_MS).toBe(300_000);
    let nowMs = 479_999;
    const budget = createDexMeasuredExecutionRpcBudget({
      maxRequests: 100, deadlineMs: MAX_RUNTIME_MS, now: () => nowMs,
    });
    expect(budget.tryConsume()).toBe(true);
    nowMs = 480_000;
    expect(budget.tryConsume()).toBe(false);
    expect(budget.stopReason).toBe("runtime-deadline-exceeded");
    expect(projectMeasuredExecutionPacingStop({
      nowMs: 0, softDeadlineMs: MAX_PACED_QUOTE_RUNTIME_MS,
      observedQuoteRpcRequests: 100, observedQuoteElapsedMs: 100,
      remainingEstimatedRpcRequests: 350_000,
    })).toEqual({ stop: true, projectedFinishMs: 350_000 });
  });

  interface PacingState {
    target: DexMeasuredExecutionTarget;
    failedReason: string | null;
    stopped: boolean;
    points: ReadonlyArray<{ inputUsd: number }>;
    bracketGapUsd: number | null;
  }

  it("estimates remaining quote requests from uncovered probe notionals and stopped open brackets", () => {
    const states: PacingState[] = [
      // Complete five-notch ladder with no bracket: nothing remaining.
      {
        target: target("usd1-world-liberty-financial", 10_000_000),
        failedReason: null,
        stopped: false,
        points: [1_000, 100_000, 1_000_000, 10_000_000, 25_000_000].map((inputUsd) => ({ inputUsd })),
        bracketGapUsd: null,
      },
      // Active ladder with 4 remaining probe notionals and no bracket yet.
      {
        target: target("susds-sky", 10_000_000, "susds-ladder"),
        failedReason: null,
        stopped: false,
        points: [{ inputUsd: 1_000 }],
        bracketGapUsd: null,
      },
      // Real cost-bound stop: applyQuoteOutcome sets stopped=true alongside the open bracket,
      // so remaining ladder notionals are skipped while refinement rounds still owe 3 calls.
      {
        target: target("usds-sky", 10_000_000, "stopped-open-bracket"),
        failedReason: null,
        stopped: true,
        points: [{ inputUsd: 1_000 }, { inputUsd: 100_000 }],
        bracketGapUsd: 99_000,
      },
      // Failed targets never owe work even if a bracket was open before failure.
      {
        target: target("usdt-tether", 10_000_000, "failed"),
        failedReason: "pool-uninitialized-or-empty",
        stopped: true,
        points: [{ inputUsd: 1_000 }],
        bracketGapUsd: 99_000,
      },
      // Stopped without a bracket (failed at $1k) owes nothing.
      {
        target: target("usdc-circle", 10_000_000, "stopped-no-bracket"),
        failedReason: null,
        stopped: true,
        points: [{ inputUsd: 1_000 }],
        bracketGapUsd: null,
      },
    ];
    expect(estimateRemainingMeasuredQuoteRpcRequests(states, 1)).toBe(4 + 3);
    expect(estimateRemainingMeasuredQuoteRpcRequests(states)).toBe(
      Math.ceil((4 + 3) / CONSERVATIVE_MULTICALL_BATCH_SIZE),
    );
    expect(estimateRemainingMeasuredQuoteRpcRequests(states, 1, 1)).toBe(4 + 1);
  });

  it("treats a probe notional within $0.02 of a recorded point as covered", () => {
    expect(
      estimateRemainingMeasuredQuoteRpcRequests([
        {
          target: target("usdt-tether", 100_000),
          failedReason: null,
          stopped: false,
          points: [{ inputUsd: 999.99 }, { inputUsd: 100_000.01 }],
          bracketGapUsd: null,
        },
      ]),
    ).toBe(0);
  });

  it("stops further stages only when the projected finish misses the soft deadline", () => {
    const base = {
      nowMs: 0,
      softDeadlineMs: 10_000,
      observedQuoteRpcRequests: 100,
      observedQuoteElapsedMs: 100,
    };
    expect(projectMeasuredExecutionPacingStop({ ...base, remainingEstimatedRpcRequests: 50_000 }))
      .toEqual({ stop: true, projectedFinishMs: 50_000 });
    expect(projectMeasuredExecutionPacingStop({ ...base, remainingEstimatedRpcRequests: 5_000 }))
      .toEqual({ stop: false, projectedFinishMs: 5_000 });
  });

  it("keeps following the hard runtime wall until the observed sample is large enough", () => {
    expect(
      projectMeasuredExecutionPacingStop({
        nowMs: 0,
        softDeadlineMs: 10_000,
        observedQuoteRpcRequests: MIN_MEASURED_EXECUTION_PACING_SAMPLES - 1,
        observedQuoteElapsedMs: 100,
        remainingEstimatedRpcRequests: 50_000,
      }),
    ).toEqual({ stop: false, projectedFinishMs: null });
  });

  it("never stops when no quote work remains", () => {
    expect(
      projectMeasuredExecutionPacingStop({
        nowMs: 999_999,
        softDeadlineMs: 0,
        observedQuoteRpcRequests: 100,
        observedQuoteElapsedMs: 100,
        remainingEstimatedRpcRequests: 0,
      }),
    ).toEqual({ stop: false, projectedFinishMs: null });
  });
});
