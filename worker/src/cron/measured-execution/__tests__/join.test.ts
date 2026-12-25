import { afterEach, describe, expect, it, vi } from "vitest";
import { buildP4DexExitRouteObservations } from "@shared/lib/p4-exit-route-capacity";

vi.mock("../quoter-v2", async () => {
  const actual = await vi.importActual<typeof import("../quoter-v2")>("../quoter-v2");
  return { ...actual, validateQuoterV2ProfileProof: vi.fn(() => []) };
});
vi.mock("../curve-stableswap", async () => {
  const actual = await vi.importActual<typeof import("../curve-stableswap")>("../curve-stableswap");
  return { ...actual, validateCurveStableSwapProfileProof: vi.fn(() => []) };
});
vi.mock("../curve-stableswap-ng", async () => {
  const actual = await vi.importActual<typeof import("../curve-stableswap-ng")>(
    "../curve-stableswap-ng"
  );
  return { ...actual, validateCurveStableSwapNgProfileProof: vi.fn(() => []) };
});
vi.mock("../curve-composite", async () => {
  const actual = await vi.importActual<typeof import("../curve-composite")>(
    "../curve-composite"
  );
  return { ...actual, validateCurveCompositeProfileProof: vi.fn(() => []) };
});
vi.mock("../uniswap-v4", async () => {
  const actual = await vi.importActual<typeof import("../uniswap-v4")>("../uniswap-v4");
  return { ...actual, validateUniswapV4ProfileProof: vi.fn(() => []) };
});

import { DexMeasuredExecutionPublicProfileSchema, buildDexMeasuredExecutionTargetId, isDexMeasuredExecutionObservationHistoryMature, toDexMeasuredExecutionPublicProfile, type DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { type SolanaDexNativeGeneration } from "@shared/types/solana-dex-bank";
import { buildNativeDexExecutionTarget } from "../inventory";
import { publishNativeDexGeneration } from "../native-generation-store";
import { createDexMeasuredValuationAdmission } from "../valuation-admission";
import type { PoolEntry } from "../../dex-liquidity/types";
import {
  admitDexMeasuredQuoteForReuse,
  buildDexMeasuredExecutionRetainedRoutePools,
  joinDexMeasuredExecutionEvidence,
  loadDexMeasuredExecutionJoinEvidence,
  loadNativeDexExecutionDiagnostic,
  releaseDexMeasuredExecutionProofFields,
  stripDexMeasuredExecutionInternalFields,
  type DexMeasuredExecutionJoinDiagnostics,
} from "../join";
import { buildDexMeasuredExecutionProfile, createDexMeasuredExecutionRpcBudget } from "../profiles";
import { getDexMeasuredExecutionDeployment } from "../registry";
import {
  CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID,
  CURVE_CRYPTOSWAP_REVIEWED_COHORT,
  encodeCurveCryptoSwapGetDy,
} from "../curve-cryptoswap";
import * as curveCryptoSwap from "../curve-cryptoswap";
import {
  CURVE_3POOL_STABLESWAP_POLICY,
} from "../curve-stableswap";
import {
  CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
  CURVE_USDG_USDC_STABLESWAP_NG_POLICY,
} from "../curve-stableswap-ng";
import {
  CURVE_NXUSD_METAPOOL_POLICY,
  CURVE_R3_METAPOOL_POLICIES,
  CURVE_USD1_METAPOOL_POLICY,
} from "@shared/lib/curve-composite-policies";
import { UNISWAP_V4_ADAPTER_PROFILE_ID } from "../uniswap-v4";
import {
  makeCurve3PoolPacket,
  makeCurveCompositeRoute,
  makeCurveStableSwapNgRoute,
  makeUniswapV4Route,
  makeV3Target,
} from "./measured-execution.test-support";
import {
  makeCurve3PoolReserve,
  makeFlatProvenanceCases,
  makeJoinPoints,
  makeJoinPool,
  makeJoinQuote,
  makeObservationHistory,
  makeV3LkgRoute,
} from "./join.test-support";
import { seedGeneration } from "./persistence.test-support";
import { overlayFreshMeasuredDexRoutes } from "../../../lib/safety-score-v9/measured-route-overlay";

type JoinEvidence = NonNullable<Parameters<typeof joinDexMeasuredExecutionEvidence>[0]["evidence"]>;

function latestEvidence(targetId: string, publishedAt: number, quote: ReturnType<typeof makeJoinQuote>): JoinEvidence {
  return {
    quoteGenerationId: "quote-generation-latest", targetGenerationId: "target-generation-latest",
    publishedAt, byTargetId: new Map([[targetId, quote]]),
  };
}

function retainedRoutes(
  target: DexMeasuredExecutionTarget, evidence: JoinEvidence, nowSec: number, pools: PoolEntry[] = [],
  current: Pick<Parameters<typeof buildDexMeasuredExecutionRetainedRoutePools>[0], "currentPriceById" | "onDeferredPriceMismatch"> = {},
) {
  return buildDexMeasuredExecutionRetainedRoutePools({
    poolsByStablecoin: new Map([[target.stablecoinId, pools]]), evidence, nowSec, ...current,
  });
}

function failedQuotes(target: DexMeasuredExecutionTarget, targetGenerationId: string, failureReason: string): JoinEvidence["byTargetId"] {
  return new Map([[target.targetId, {
    quotedTarget: target, status: "failed", failureReason, profile: null,
    quoteGenerationId: "failed-generation", targetGenerationId,
    resolution: "latest", latestFailureReason: failureReason,
  }]]);
}

function deploymentProfile(
  target: DexMeasuredExecutionTarget,
  endpoint: Pick<Parameters<typeof buildDexMeasuredExecutionProfile>[0], "blockNumber" | "endpointAddress" | "endpointCodeHash">,
) {
  return buildDexMeasuredExecutionProfile({
    target, ...endpoint, blockHash: `0x${"ab".repeat(32)}`, quotedAt: 1_060,
    targetGenerationId: "target-generation", quoteGenerationId: "quote-generation",
    points: makeJoinPoints([[1_000, 999], [100_000, 99_900]]),
  });
}

function joinDeployment(target: DexMeasuredExecutionTarget, pool: PoolEntry, profile: ReturnType<typeof deploymentProfile>) {
  return joinPublishedPool(target.stablecoinId, pool, "quote-generation", "target-generation",
    new Map([[target.targetId, makeJoinQuote(target, profile)]]));
}

function joinPublishedPool(
  stablecoinId: string,
  pool: PoolEntry,
  quoteGenerationId: string,
  targetGenerationId: string,
  byTargetId: JoinEvidence["byTargetId"],
  nowSec = 1_060,
) {
  return joinDexMeasuredExecutionEvidence({
    poolsByStablecoin: new Map([[stablecoinId, [pool]]]),
    evidence: { quoteGenerationId, targetGenerationId, publishedAt: 1_060, byTargetId },
    nowSec,
  });
}

describe("measured execution join activation", () => {
  it("keeps identity-mismatch issue codes in exit coverage after releasing join proofs", () => {
    const { measuredTarget, profile } = makeV3LkgRoute([[1_000, 1_000], [100_000, 99_000]]);
    const currentTarget = {
      ...measuredTarget,
      tokenIn: { ...measuredTarget.tokenIn, decimals: measuredTarget.tokenIn.decimals + 1 },
    };
    const pool = makeJoinPool(currentTarget);
    const diagnostics = joinPublishedPool(
      measuredTarget.stablecoinId, pool, profile.quoteGenerationId, profile.targetGenerationId,
      new Map([[measuredTarget.targetId, makeJoinQuote(measuredTarget, profile)]]),
    );
    expect(diagnostics).toMatchObject({ measuredCount: 0, gatedCount: 1 });
    expect(pool.extra?.executionCapabilityGate?.reason).toBe("invalid-observation");
    releaseDexMeasuredExecutionProofFields([pool]);
    const result = buildP4DexExitRouteObservations({
      stablecoinId: measuredTarget.stablecoinId, retainedPools: [pool], observedAt: 1_060,
    });
    expect(result.observations).toEqual([]);
    expect(result.coverage.unsupportedPoolCount).toBe(1);
    expect(result.coverage.unsupportedReasons).toEqual({
      "executionCapabilityGate:measured-execution:invalid-observation": 1,
      "invalidMeasuredExecution:identity-mismatch": 1,
    });
  });
  it("counts repeated atomic-direction validation issues once per unsupported physical pool", () => {
    const { targets, profiles } = makeCurve3PoolPacket();
    const pool = makeJoinPool(targets[0]!, { project: "curve",
      extra: { measuredExecutionTargets: targets } });
    const diagnostics = joinPublishedPool(
      targets[0]!.stablecoinId, pool, profiles[0]!.quoteGenerationId, profiles[0]!.targetGenerationId,
      new Map(targets.map((target, index) => [
      target.targetId, makeJoinQuote(target, { ...profiles[index]!,
        tokenIn: { ...profiles[index]!.tokenIn, symbol: "changed-snapshot-label" } }),
    ])),
    );
    expect(diagnostics).toMatchObject({ measuredCount: 0, gatedCount: 2 });
    releaseDexMeasuredExecutionProofFields([pool]);
    const result = buildP4DexExitRouteObservations({
      stablecoinId: targets[0]!.stablecoinId, retainedPools: [pool], observedAt: 1_060,
    });
    expect(result.observations).toEqual([]);
    expect(result.coverage.unsupportedPoolCount).toBe(1);
    expect(result.coverage.unsupportedReasons).toEqual({
      "executionCapabilityGate:measured-execution:invalid-observation": 1,
      "invalidMeasuredExecution:target-snapshot-mismatch": 1,
    });
  });
  it.each(makeFlatProvenanceCases(makeV3LkgRoute([[1_000, 1_000], [100_000, 99_000]]).profile))(
    "publishes only allowlisted $name provenance through the join", ({ proofs, provenance }) => {
      const { measuredTarget, profile } = makeV3LkgRoute([[1_000, 1_000], [100_000, 99_000]]);
      const pool = makeJoinPool(measuredTarget);
      const diagnostics = joinPublishedPool(
        measuredTarget.stablecoinId, pool, profile.quoteGenerationId, profile.targetGenerationId,
        new Map([[measuredTarget.targetId,
        makeJoinQuote(measuredTarget, { ...profile, ...proofs })]]),
      );
      expect(diagnostics).toMatchObject({ measuredCount: 1, gatedCount: 0 });
      for (const [key, value] of Object.entries(provenance)) {
        expect(JSON.stringify(pool.extra?.measuredExecution?.[key as keyof typeof provenance])).toBe(JSON.stringify(value));
      }
      expect(pool.extra?.measuredExecution).toMatchObject({
        chain: profile.chain, blockNumber: profile.blockNumber, blockHash: profile.blockHash,
      });
      expect(JSON.stringify(pool.extra?.measuredExecution)).not.toMatch(/calldata|returndata|private-future-proof|quoteProof|BindingProof|PoolProof/i);
    },
  );
  it("keeps a selected fresh quote while expiring historical capacity and maturity at assessment", async () => {
    const { db, sqlite } = nativeFixtures.open();
    const { measuredTarget, profile } = makeV3LkgRoute([[1_000, 1_000], [100_000, 99_000]]);
    const older = makeV3LkgRoute([[1_000, 990]]).profile;
    const current = { ...profile, targetGenerationId: "current-targets",
      quoteGenerationId: "current", quotedAt: 20_000 };
    seedGeneration(sqlite, {
      generationId: "current", targetGenerationId: "current-targets", publishedAt: 20_000,
      state: "published", rows: [{ target: measuredTarget, profile: current }],
    });
    seedGeneration(sqlite, {
      generationId: "prior", targetGenerationId: "prior-targets", publishedAt: 19_000,
      rows: [{ target: measuredTarget, profile: { ...older, targetGenerationId: "prior-targets",
        quoteGenerationId: "prior", quotedAt: 9_200 } }],
    });
    for (const [nowSec, successes, capacityUsd] of [[20_000, 2, 1_000], [20_001, 1, 100_000]]) {
      const evidence = await loadDexMeasuredExecutionJoinEvidence(db, nowSec, undefined, {
        publishedAtCeilingSec: 20_000,
      });
      const pool = makeJoinPool(measuredTarget);
      const diagnostics = joinDexMeasuredExecutionEvidence({
        poolsByStablecoin: new Map([[measuredTarget.stablecoinId, [pool]]]), evidence, nowSec,
      });
      const measured = pool.extra?.measuredExecution;
      expect(diagnostics).toMatchObject({ measuredCount: 1, gatedCount: 0 });
      expect(measured?.quotedAt).toBe(20_000);
      expect(measured?.observationHistory).toMatchObject({
        completeProducerCycleCount: 2, successfulObservationCount: successes,
        consecutiveSuccessCount: successes, latestOperationalFailureAt: null,
      });
      expect(measured?.observationHistory?.conservativeCapacityCurve[0]?.executableUsd).toBe(capacityUsd);
      expect(isDexMeasuredExecutionObservationHistoryMature(measured?.observationHistory)).toBe(successes === 2);
    }
  });

  it("joins reviewed hook-free Ethereum V4 evidence without an activation gate", () => {
    const { measuredTarget, profile } = makeUniswapV4Route();
    const pool = makeJoinPool(measuredTarget, {
      project: "uniswap-v4", chain: "ethereum", volumeUsd1d: 10_000, poolType: "uniswap-v4",
    });
    const diagnostics = joinPublishedPool(
      measuredTarget.stablecoinId, pool, "v4-quote-generation", "v4-target-generation",
      new Map([[measuredTarget.targetId, makeJoinQuote(measuredTarget, profile)]]),
    );

    expect(pool.extra?.measuredExecutionDiagnostic?.detail).toBeUndefined();
    expect(pool.extra?.measuredExecution).toMatchObject({
      adapterProfileId: UNISWAP_V4_ADAPTER_PROFILE_ID,
    });
    expect(pool.extra?.executionCapabilityGate).toBeUndefined();
    expect(diagnostics).toMatchObject({ targetCount: 1, measuredCount: 1, gatedCount: 0 });
  });

  it.each([...CURVE_R3_METAPOOL_POLICIES, CURVE_USD1_METAPOOL_POLICY, CURVE_NXUSD_METAPOOL_POLICY])(
    "keeps the reviewed $stablecoinId metapool quote display-only behind the activation gate",
    (policy) => {
      const { measuredTarget, profile } = makeCurveCompositeRoute(policy);
      const pool = makeJoinPool(measuredTarget, {
        project: "curve", chain: policy.chain, poolType: "curve-metapool", volumeUsd1d: 10_000,
        symbol: `${measuredTarget.tokenIn.symbol}-${measuredTarget.tokenOut.symbol}`,
      });
      const quoteGenerationId = "curve-composite-quote-generation";
      const targetGenerationId = "curve-composite-target-generation";
      const diagnostics = joinPublishedPool(
        policy.stablecoinId, pool, quoteGenerationId, targetGenerationId,
        new Map([[measuredTarget.targetId, makeJoinQuote(measuredTarget, profile, { quoteGenerationId, targetGenerationId })]]),
      );

      expect(pool.extra?.measuredExecution).toMatchObject({
        targetId: measuredTarget.targetId,
        adapterProfileId: policy.adapterProfileId,
      });
      expect(pool.extra?.executionCapabilityGate).toEqual({
        family: "measured-execution",
        reason: "activation-pending",
      });
      expect(pool.extra?.measuredExecutionDiagnostic?.detail).toContain(
        "shadow-score-ineligible",
      );
      expect(diagnostics).toMatchObject({ targetCount: 1, measuredCount: 1, gatedCount: 1 });
    },
  );

  it("attaches the reviewed Curve StableSwap directions only as one atomic packet", () => {
    const { targets, profiles } = makeCurve3PoolPacket();
    const pool = makeCurve3PoolReserve(targets);
    const byTargetId = new Map(targets.map((measuredTarget, index) => [
      measuredTarget.targetId,
      makeJoinQuote(measuredTarget, profiles[index]!, {
        observationHistory: makeObservationHistory(profiles[index]!),
      }),
    ]));

    const diagnostics = joinPublishedPool(
      "usdt-tether", pool, "curve-quote-generation", "curve-target-generation",
      byTargetId, 1_060 + 10_799,
    );

    expect(pool.extra?.measuredExecutions).toHaveLength(2);
    expect(pool.extra?.measuredExecutionProfiles).toBeUndefined();
    expect(pool.extra?.measuredExecutions?.every(
      (profile) => profile.quotedAt === 1_060 && profile.blockNumber === 25_601_051,
    )).toBe(true);
    expect(pool.extra?.measuredExecutionDiagnostics).toHaveLength(2);
    expect(pool.extra?.ammExecutionModel).toBeDefined();
    expect(pool.extra?.executionCapabilityGate).toBeUndefined();
    expect(diagnostics).toMatchObject({ targetCount: 2, measuredCount: 2, gatedCount: 0 });

    const releasedPool = { ...pool, extra: { ...pool.extra } };
    releaseDexMeasuredExecutionProofFields([releasedPool]);
    expect(releasedPool.extra?.measuredExecutionTargets).toBeUndefined();
    expect(releasedPool.extra?.measuredExecutionProfiles).toBeUndefined();
    expect(releasedPool.extra?.measuredExecutions).toHaveLength(2);
    expect(releasedPool.extra?.measuredExecutionPhysicalPoolId).toBe(targets[0]!.poolId);

    const expired = joinPublishedPool(
      "usdt-tether", pool, "curve-quote-generation", "curve-target-generation",
      byTargetId, 1_060 + 10_801,
    );
    expect(pool.extra?.measuredExecutions).toBeUndefined();
    expect(pool.extra?.measuredExecutionProfiles).toBeUndefined();
    expect(pool.extra?.ammExecutionModel).toBeDefined();
    expect(pool.extra?.executionCapabilityGate).toBeUndefined();
    expect(expired).toMatchObject({ targetCount: 2, measuredCount: 0, gatedCount: 2 });

    pool.extra = { ...pool.extra, measuredExecutionTargetDeferred: true };
    stripDexMeasuredExecutionInternalFields([pool]);
    expect(pool.extra).not.toHaveProperty("measuredExecutionTargetDeferred");
    expect(pool.extra?.measuredExecutionTargets).toBeUndefined();
    expect(pool.extra?.measuredExecutions).toBeUndefined();
    expect(pool.extra?.measuredExecutionProfiles).toBeUndefined();
    expect(pool.extra?.ammExecutionModel).toBeDefined();
  });

  it("retains a mature StableSwap LKG only when both historical siblings validate", () => {
    const { targets, profiles } = makeCurve3PoolPacket();
    const byTargetId = new Map(targets.map((measuredTarget, index) => [
      measuredTarget.targetId,
      makeJoinQuote(measuredTarget, profiles[index]!, {
        resolution: "last-known-good",
        latestFailureReason: "rpc-failure",
        observationHistory: makeObservationHistory(profiles[index]!, {
          completeProducerCycleCount: 3,
          successfulObservationCount: 3,
          latestOperationalFailureAt: 1_060,
        }),
      }),
    ]));
    const evidence = {
      quoteGenerationId: "latest-operational-failure",
      targetGenerationId: "latest-target-generation",
      publishedAt: 1_120,
      byTargetId,
    };

    const retained = buildDexMeasuredExecutionRetainedRoutePools({
      poolsByStablecoin: new Map([["usdt-tether", []]]),
      evidence,
      nowSec: 1_060 + 3_600,
    });

    expect(retained.get("usdt-tether")).toEqual([
      expect.objectContaining({
        poolId: `ethereum:${CURVE_3POOL_STABLESWAP_POLICY.poolAddress}`,
        poolType: "curve-stableswap-measured-retained",
        source: "dl",
        extra: expect.objectContaining({
          measuredExecutionTargets: expect.arrayContaining(targets),
          measuredExecutions: expect.arrayContaining([
            expect.objectContaining({ targetId: targets[0]!.targetId }),
            expect.objectContaining({ targetId: targets[1]!.targetId }),
          ]),
        }),
      }),
    ]);
    expect(retained.get("usdt-tether")?.[0]?.extra?.measuredExecutionProfiles).toBeUndefined();

    const partial = buildDexMeasuredExecutionRetainedRoutePools({
      poolsByStablecoin: new Map([["usdt-tether", []]]),
      evidence: {
        ...evidence,
        byTargetId: new Map([[targets[0]!.targetId, byTargetId.get(targets[0]!.targetId)!]]),
      },
      nowSec: 1_060 + 3_600,
    });
    expect(partial.get("usdt-tether")).toBeUndefined();

    const currentPhysicalPool = buildDexMeasuredExecutionRetainedRoutePools({
      poolsByStablecoin: new Map([["usdt-tether", [{
        poolId: "defillama-yields-uuid",
        project: "curve",
        chain: "ethereum",
        tvlUsd: 160_047_206,
        symbol: "USDT-DAI-USDC",
        volumeUsd1d: 0,
        poolType: "curve-stableswap",
        source: "dl",
        extra: {
          measuredExecutionPhysicalPoolId:
            `ethereum:${CURVE_3POOL_STABLESWAP_POLICY.poolAddress}`,
        },
      }]]]),
      evidence,
      nowSec: 1_060 + 3_600,
    });
    expect(currentPhysicalPool.get("usdt-tether")).toBeUndefined();
  });

  it("drops retired Optimism Uniswap V3 profiles at deployment validation", () => {
    const measuredTarget = makeV3Target({ chain: "optimism" });
    const profile = deploymentProfile(measuredTarget, {
      blockNumber: 25_536_894,
      endpointAddress: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
      endpointCodeHash: "0xd833dcf44a912014423afa2b637f23b5db5b7dc492494cbe3f46026a6d57b424",
    });
    const pool = makeJoinPool(measuredTarget);

    const diagnostics = joinDeployment(measuredTarget, pool, profile);

    expect(pool.extra?.measuredExecution).toBeUndefined();
    expect(pool.extra?.executionCapabilityGate).toEqual({
      family: "measured-execution",
      reason: "deployment-code-mismatch",
    });
    expect(pool.extra?.measuredExecutionDiagnostic).toMatchObject({
      adapterProfileId: "uniswap-v3-quoter-v2",
      detail: "deployment-missing",
    });
    expect(diagnostics).toMatchObject({
      targetCount: 1,
      gatedCount: 1,
      failuresByReason: { "uniswap-v3-quoter-v2:deployment-code-mismatch": 1 },
    });
  });

  it("admits a valid Base Aerodrome Slipstream profile after activation", () => {
    const measuredTarget = makeV3Target({
      chain: "base", adapterProfileId: "aerodrome-slipstream-quoter-v2",
      protocol: "aerodrome-slipstream", feePips: undefined, tickSpacing: 1,
    });
    const deployment = getDexMeasuredExecutionDeployment(measuredTarget.adapterProfileId, measuredTarget.chain);
    if (deployment == null) throw new Error("missing Base Slipstream deployment");
    const profile = deploymentProfile(measuredTarget, {
      blockNumber: 49_039_054,
      endpointAddress: deployment.endpointAddress,
      endpointCodeHash: deployment.expectedCodeHash,
    });
    const pool = makeJoinPool(measuredTarget, { poolType: "aerodrome-slipstream-1bp", source: "direct_api" });

    const diagnostics = joinDeployment(measuredTarget, pool, profile);

    expect(pool.extra?.measuredExecution).toBeDefined();
    expect(pool.extra?.executionCapabilityGate).toBeUndefined();
    expect(diagnostics).toMatchObject({ measuredCount: 1, gatedCount: 0 });

    const retained = retainedRoutes(measuredTarget, {
      quoteGenerationId: "quote-generation", targetGenerationId: "target-generation", publishedAt: 1_060,
      byTargetId: new Map([[measuredTarget.targetId, makeJoinQuote(measuredTarget, profile, {
        resolution: "last-known-good", latestFailureReason: "quote-missing",
        observationHistory: makeObservationHistory(profile),
      })]]),
    }, 1_060);
    expect(retained.get(measuredTarget.stablecoinId)?.[0]).toMatchObject({
      project: "aerodrome-slipstream",
      poolType: "aerodrome-slipstream-measured-retained",
      source: "direct_api",
    });
  });

  it("admits a fresh last-known-good profile with its original generation identity and quote clock", () => {
    const { measuredTarget, profile } = makeV3LkgRoute([[1_000, 970]]);
    const currentTarget = { ...measuredTarget, capturedAt: 2_000 };
    const pool = makeJoinPool(currentTarget);

    const diagnostics = joinDexMeasuredExecutionEvidence({
      poolsByStablecoin: new Map([[currentTarget.stablecoinId, [pool]]]),
      evidence: latestEvidence(currentTarget.targetId, 2_000, makeJoinQuote(measuredTarget, profile, {
        resolution: "last-known-good", latestFailureReason: "request-budget-exhausted",
        observationHistory: makeObservationHistory(profile, {
          completeProducerCycleCount: 3, consecutiveSuccessCount: 0,
          observationWindowEndedAt: 2_000, latestOperationalFailureAt: 2_000,
        }),
      })),
      nowSec: 4_600,
    });

    expect(pool.extra?.measuredExecution?.quotedAt).toBe(1_060);
    expect(pool.extra?.measuredExecution?.observationHistory).toMatchObject({
      successfulObservationCount: 2,
      latestOperationalFailureAt: 2_000,
    });
    expect(pool.extra?.measuredExecutionDiagnostic?.detail).toBe(
      "last-known-good-after:request-budget-exhausted",
    );
    expect(pool.extra?.executionCapabilityGate).toBeUndefined();
    expect(diagnostics).toMatchObject({ measuredCount: 1, lastKnownGoodCount: 1, gatedCount: 0 });
  });

  it.each([false, true])("only retains a mature rotated-out route with admitted valuation (EURC closure: %s)", (closed) => {
    const nowSec = closed ? Date.parse("2026-11-13T22:10:00Z") / 1000 : 2_000;
    const base = makeV3Target();
    const eurc = "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c" as const;
    const measuredTarget = makeV3Target({
      capturedAt: nowSec - 1_000,
      ...(closed ? {
        tokenOut: { ...base.tokenOut, address: eurc, symbol: "EURC", trackedAssetId: undefined },
        poolTokenAddresses: [base.tokenIn.address, eurc],
      } : {}),
    });
    const { profile } = makeV3LkgRoute([[1_000, 999], [100_000, 99_900]], measuredTarget, nowSec - 940);
    const { rejectsQuotedTarget } = createDexMeasuredValuationAdmission(nowSec, new Set(), new Map(
      closed ? [["eurc-circle", { priceUsd: 1, observedAtSec: nowSec - 60, source: "kraken" }]] : [],
    ));
    const evidence = latestEvidence(measuredTarget.targetId, nowSec, makeJoinQuote(measuredTarget, profile, {
      resolution: "last-known-good", latestFailureReason: "quote-missing",
      observationHistory: makeObservationHistory(profile, {
        completeProducerCycleCount: 3, observationWindowStartedAt: nowSec - 1_000, observationWindowEndedAt: nowSec,
      }),
    }));

    const retained = buildDexMeasuredExecutionRetainedRoutePools({
      poolsByStablecoin: new Map([[measuredTarget.stablecoinId, []]]),
      evidence,
      nowSec,
      rejectsQuotedTarget,
    });

    if (closed) {
      expect(retainedRoutes(measuredTarget, evidence, nowSec).get(measuredTarget.stablecoinId)).toHaveLength(1);
      expect(retained.size).toBe(0);
      const pool = makeJoinPool(measuredTarget);
      expect(joinDexMeasuredExecutionEvidence({
        poolsByStablecoin: new Map([[measuredTarget.stablecoinId, [pool]]]), evidence, nowSec, rejectsQuotedTarget,
      })).toMatchObject({ measuredCount: 0, gatedCount: 1 });
      expect(pool.extra?.measuredExecutionDiagnostic?.detail).toBe("reference-market-closed-valuation-unavailable");
      return;
    }
    expect(retained.get(measuredTarget.stablecoinId)).toEqual([
      expect.objectContaining({
        poolId: measuredTarget.poolId,
        project: "uniswap-v3",
        source: "dl",
        extra: expect.objectContaining({
          measuredExecutionPhysicalPoolId: measuredTarget.poolId,
          measuredExecution: expect.objectContaining({
            targetId: measuredTarget.targetId,
            observationHistory: expect.objectContaining({ successfulObservationCount: 2 }),
          }),
        }),
      }),
    ]);
  });

  it("does not retain an immature, stale, or still-current measured route", () => {
    const { measuredTarget, profile } = makeV3LkgRoute([[1_000, 999]]);
    const quote = {
      quotedTarget: measuredTarget,
      status: "measured" as const,
      failureReason: null,
      profile,
      quoteGenerationId: "quote-generation-lkg",
      targetGenerationId: "target-generation-lkg",
      resolution: "last-known-good" as const,
      latestFailureReason: "quote-missing",
      observationHistory: makeObservationHistory(profile, {
        completeProducerCycleCount: 1,
        successfulObservationCount: 1,
        consecutiveSuccessCount: 1,
        observationWindowStartedAt: 1_060,
      }),
    };
    const evidence = latestEvidence(measuredTarget.targetId, 2_000, quote);
    const currentPool = makeJoinPool(measuredTarget);

    expect(retainedRoutes(measuredTarget, evidence, 2_000).size).toBe(0);
    quote.observationHistory.successfulObservationCount = 2;
    const currentEvidence = {
      ...evidence,
      byTargetId: new Map([
        [
          measuredTarget.targetId,
          {
            ...quote,
            profile: null,
            deferredProfileJson: "not-json",
          },
        ],
      ]),
    };
    expect(retainedRoutes(measuredTarget, currentEvidence, 2_000, [currentPool]).size).toBe(0);
    expect(retainedRoutes(measuredTarget, evidence, 11_861).size).toBe(0);
  });

  it("keeps the route of a pool the hourly rotation did not read, but not of a pool it read and refused", () => {
    const { measuredTarget, profile } = makeV3LkgRoute([[1_000, 999], [100_000, 99_900]]);
    const onDeferredPriceMismatch = vi.fn();
    const routes = (resolution: "latest" | "last-known-good", deferred: boolean, nowSec = 2_000,
      tvlUsd = measuredTarget.retainedTvlUsd, prices: Record<string, number> = { "usdc-circle": 1, "usdt-tether": 1 }) =>
      retainedRoutes(measuredTarget, latestEvidence(measuredTarget.targetId, 2_000, makeJoinQuote(measuredTarget, profile, {
        resolution, latestFailureReason: resolution === "latest" ? null : "quote-missing",
        observationHistory: makeObservationHistory(profile),
      })), nowSec, [makeJoinPool(measuredTarget, { tvlUsd, extra: {
        executionCapabilityGate: { family: "measured-execution", reason: "target-unresolved" },
        ...(deferred ? { measuredExecutionTargetDeferred: true } : {}),
      } })], { currentPriceById: new Map(Object.entries(prices)), onDeferredPriceMismatch }).size;

    expect([routes("latest", true), routes("last-known-good", true), routes("last-known-good", true, 11_860)]).toEqual([1, 1, 1]);
    expect([routes("latest", false), routes("last-known-good", false)]).toEqual([0, 0]);
    // The quote keeps its three-hour budget and must still match the pool's current TVL.
    expect([routes("last-known-good", true, 11_861), routes("latest", true, 2_000, measuredTarget.retainedTvlUsd / 2)]).toEqual([0, 0]);
    expect(onDeferredPriceMismatch).not.toHaveBeenCalled();
    // Nor may either token's price have moved more than 2%, or be missing; only a real move is reported as one.
    expect([[0.985, 1], [0.97, 1], [1, 0.97]].map(([usdc, usdt]) =>
      routes("latest", true, 2_000, undefined, { "usdc-circle": usdc!, "usdt-tether": usdt! }))).toEqual([1, 0, 0]);
    expect(routes("latest", true, 2_000, undefined, { "usdc-circle": 1 })).toBe(0);
    expect(onDeferredPriceMismatch).toHaveBeenCalledTimes(2);
  });

  it("rejects a last-known-good profile once its original quote clock is stale", () => {
    const { measuredTarget, profile } = makeV3LkgRoute([[1_000, 970]]);
    const pool = makeJoinPool(measuredTarget);

    const diagnostics = joinDexMeasuredExecutionEvidence({
      poolsByStablecoin: new Map([[measuredTarget.stablecoinId, [pool]]]),
      evidence: latestEvidence(measuredTarget.targetId, 2_000, makeJoinQuote(measuredTarget, profile, {
        resolution: "last-known-good", latestFailureReason: "quoter-rpc-unavailable",
      })),
      nowSec: 11_861,
    });

    expect(pool.extra?.measuredExecution).toBeUndefined();
    expect(pool.extra?.executionCapabilityGate).toEqual({
      family: "measured-execution",
      reason: "stale-observation",
    });
    expect(diagnostics).toMatchObject({ measuredCount: 0, lastKnownGoodCount: 0, gatedCount: 1 });
  });

  it.each([
    { description: "a pinned pool", anchor: "pinned-pool-code" as const, missingPin: false },
    { description: "a reviewed deployment family", anchor: "reviewed-deployment-family" as const, missingPin: false },
    { description: "a pinned policy missing its hash", anchor: "pinned-pool-code" as const, missingPin: true },
  ])("preserves endpoint admission for $description", ({ anchor, missingPin }) => {
    const policy = CURVE_CRYPTOSWAP_REVIEWED_COHORT.find(
      (entry) => entry.chain === "ethereum" && entry.identityAnchor === anchor && !entry.fiatMarketAssetId,
    );
    if (!policy) throw new Error("missing active Curve policy");
    const familyAnchored = policy.identityAnchor === "reviewed-deployment-family";
    const endpointCodeHash = familyAnchored
      ? "0x12aa5e0c6b126a29cf3f4ac61c317feddb54c59ead667daf444abce8679d0c54"
      : policy.expectedPoolCodeHash!;
    const amountInRaw = 1_000n * 10n ** 18n;
    const amountOutRaw = familyAnchored ? amountInRaw : 400_000_000_000_000_000n;
    const largeAmountOutRaw = familyAnchored ? 100_000n * 10n ** 18n : 40n * 10n ** 18n;
    const tokenAddresses = (familyAnchored
      ? ["0x16f93ebc5320c89efc8701577efe49d14a276a06", "0xcacd6fd266af91b8aed52accc382b4e165586e29"]
      : ["0xf939e0a03fb07f59a73314e73794be0e57ac1b4e", "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"]
    ) as [`0x${string}`, `0x${string}`];
    const input = {
      schemaVersion: "dex-measured-target-v1" as const,
      stablecoinId: familyAnchored ? "cadd-cad-digital" : "crvusd-curve",
      adapterProfileId: CURVE_CRYPTOSWAP_ADAPTER_PROFILE_ID,
      protocol: "curve",
      chain: "ethereum",
      poolId: `ethereum:${policy.poolAddress}`,
      poolTokenAddresses: tokenAddresses,
      tokenIn: {
        address: tokenAddresses[0],
        symbol: familyAnchored ? "CADD" : "crvUSD",
        decimals: 18,
        referencePriceUsd: 1,
        trackedAssetId: familyAnchored ? "cadd-cad-digital" : "crvusd-curve",
      },
      tokenOut: {
        address: tokenAddresses[1],
        symbol: familyAnchored ? "frxUSD" : "WETH",
        decimals: 18,
        referencePriceUsd: familyAnchored ? 1 : 2_500,
      },
      retainedTvlUsd: 100_000,
      retainedPoolPriceUsd: 1,
      capturedAt: 1_000,
    };
    const measuredTarget: DexMeasuredExecutionTarget = {
      ...input,
      targetId: buildDexMeasuredExecutionTargetId({
        adapterProfileId: input.adapterProfileId,
        stablecoinId: input.stablecoinId,
        chain: input.chain,
        protocol: input.protocol,
        poolId: input.poolId,
        tokenInAddress: input.tokenIn.address,
        tokenOutAddress: input.tokenOut.address,
        poolTokenAddresses: input.poolTokenAddresses,
      }),
    };
    const callData = encodeCurveCryptoSwapGetDy({ inputIndex: 0, outputIndex: 1, amountInRaw });
    const returnData = `0x${amountOutRaw.toString(16).padStart(64, "0")}` as `0x${string}`;
    const profile = buildDexMeasuredExecutionProfile({
      blockHash: `0x${"ab".repeat(32)}`,
      target: measuredTarget,
      targetGenerationId: "target-generation",
      quoteGenerationId: "quote-generation",
      quotedAt: 1_060,
      blockNumber: 25_550_158,
      endpointAddress: policy.poolAddress,
      endpointCodeHash,
      points: [
        {
          amountInRaw: amountInRaw.toString(),
          amountOutRaw: amountOutRaw.toString(),
          callData,
          returnData,
          inputUsd: 1_000,
          outputUsd: 1_000,
          costBps: 0,
          passesCostBound: true,
        },
        {
          amountInRaw: (100_000n * 10n ** 18n).toString(),
          amountOutRaw: largeAmountOutRaw.toString(),
          callData: encodeCurveCryptoSwapGetDy({
            inputIndex: 0,
            outputIndex: 1,
            amountInRaw: 100_000n * 10n ** 18n,
          }),
          returnData: `0x${largeAmountOutRaw.toString(16).padStart(64, "0")}`,
          inputUsd: 100_000,
          outputUsd: 100_000,
          costBps: 0,
          passesCostBound: true,
        },
      ],
    });
    const pool: PoolEntry = {
      poolId: measuredTarget.poolId,
      project: "curve",
      chain: "ethereum",
      tvlUsd: measuredTarget.retainedTvlUsd,
      symbol: "crvUSD-WETH",
      volumeUsd1d: 0,
      poolType: "curve-cryptoswap",
      source: "dl",
      extra: {
        measuredExecutionTarget: measuredTarget,
        executionCapabilityGate: { family: "measured-execution", reason: "target-unresolved" },
      },
    };

    const joinInput = {
      poolsByStablecoin: new Map([[measuredTarget.stablecoinId, [pool]]]),
      evidence: {
        quoteGenerationId: "quote-generation",
        targetGenerationId: "target-generation",
        publishedAt: 1_060,
        byTargetId: new Map([[measuredTarget.targetId, makeJoinQuote(measuredTarget, profile)]]),
      },
      nowSec: 1_060,
    };

    let diagnostics: DexMeasuredExecutionJoinDiagnostics;
    if (missingPin) {
      const originalResolver = curveCryptoSwap.getCurveCryptoSwapReviewedPolicy;
      const resolver = vi.spyOn(curveCryptoSwap, "getCurveCryptoSwapReviewedPolicy").mockImplementation(
        (chain, address) => {
          const resolved = originalResolver(chain, address);
          return resolved ? { ...resolved, expectedPoolCodeHash: undefined } : null;
        },
      );
      try {
        diagnostics = joinDexMeasuredExecutionEvidence(joinInput);
      } finally {
        resolver.mockRestore();
      }
      expect(diagnostics).toMatchObject({ measuredCount: 0, gatedCount: 1 });
      expect(pool.extra?.measuredExecution).toBeUndefined();
      expect(pool.extra?.executionCapabilityGate).toEqual({
        family: "measured-execution",
        reason: "deployment-code-mismatch",
      });
      expect(pool.extra?.measuredExecutionDiagnostic?.detail).toBe("endpoint-code-hash-mismatch");
    } else {
      diagnostics = joinDexMeasuredExecutionEvidence(joinInput);
      expect(diagnostics).toMatchObject({ measuredCount: 1, gatedCount: 0 });
      expect(pool.extra?.measuredExecution?.capacityCurve).toContainEqual({
        requestedNotionalUsd: 100_000,
        maxCostBps: 200,
        executableUsd: 100_000,
        completionRatio: 1,
        executionCostBps: 0,
      });
      expect(pool.extra?.executionCapabilityGate).toBeUndefined();
    }
  });
});

describe("closed-session join", () => {
  it.each(["latest", "last-known-good"] as const)("orders %s valuation & forwards gen", (res) => {
    const { measuredTarget: t, profile: p } = makeV3LkgRoute([[1e3, 1e3], [1e5, 99e3]]), q = makeJoinQuote(t, p, { resolution: res, observationHistory: makeObservationHistory(p) }), pool = makeJoinPool(t), lkg = res === "last-known-good";
    const ev = { quoteGenerationId: "l", targetGenerationId: "t", publishedAt: 1060, byTargetId: new Map([[t.targetId, q]]) };
    const rej = vi.fn((..._: unknown[]) => false), ret = (fn: typeof rej) => buildDexMeasuredExecutionRetainedRoutePools({ poolsByStablecoin: new Map([[t.stablecoinId, []]]), evidence: ev, nowSec: 1060, rejectsQuotedTarget: fn }).size;
    const jn = (fn: typeof rej) => joinDexMeasuredExecutionEvidence({ poolsByStablecoin: new Map([["s", [pool]]]), evidence: ev, nowSec: 1060, rejectsQuotedTarget: fn });
    expect([ret(rej), jn(rej).measuredCount, rej.mock.calls.length, rej.mock.calls.every((c) => c[2] === p.quoteGenerationId)]).toEqual([lkg ? 1 : 0, 1, lkg ? 2 : 1, true]);
    if (lkg) {
      ev.byTargetId.set(t.targetId, { ...q, observationHistory: undefined });
      const imm = vi.fn(() => false);
      expect(ret(imm)).toBe(0);
      expect(imm).toHaveBeenCalledWith(t, undefined, p.quoteGenerationId);
    }
    ev.byTargetId.set(t.targetId, { ...q, status: "failed", failureReason: "pool-revert", profile: null });
    const fail = vi.fn(() => true);
    ret(fail); jn(fail);
    expect(fail).not.toHaveBeenCalled();
    expect(pool.extra).toMatchObject({ executionCapabilityGate: { reason: "quote-failed" }, measuredExecutionDiagnostic: { detail: "pool-revert" } });
  });
});

describe("V9 capture measured-route overlay", () => {
  const newerAt = 1_060 + 4 * 3_600;
  const bound = <T extends { poolId: string }>(r: { measuredTarget: DexMeasuredExecutionTarget; profile: T }) => ({
    ...r, profile: { ...r.profile, poolBindingProof: { factoryAddress: "0x5555555555555555555555555555555555555555",
      factoryCodeHash: `0x${"cd".repeat(32)}`, resolvedPoolAddress: r.profile.poolId.split(":")[1]!, callData: "0x12", returnData: "0x34" } },
  });
  function embeddedRoute() {
    const { measuredTarget: t, profile: p } = bound(makeV3LkgRoute([[1_000, 1_000], [100_000, 99_000]])), pool = makeJoinPool(t);
    joinPublishedPool(t.stablecoinId, pool, p.quoteGenerationId, p.targetGenerationId,
      new Map([[t.targetId, makeJoinQuote(t, p, { observationHistory: makeObservationHistory(p) })]]));
    releaseDexMeasuredExecutionProofFields([pool]);
    const [obs] = buildP4DexExitRouteObservations({ stablecoinId: t.stablecoinId, retainedPools: [pool], observedAt: 1_060 }).observations;
    expect(obs).toMatchObject({ confidence: "high", observationHistory: { observationWindowEndedAt: 1_060 } });
    return { t, obs: obs! };
  }
  function newerEvidence(windowEndedAt = newerAt) {
    const { measuredTarget: t, profile: p } = bound(makeV3LkgRoute([[1_000, 1_000], [100_000, 98_000]], makeV3Target(), newerAt));
    const q = makeJoinQuote(t, p, { observationHistory: makeObservationHistory(p, { observationWindowStartedAt: newerAt - 1_800, observationWindowEndedAt: windowEndedAt }) });
    return { quoteGenerationId: p.quoteGenerationId, targetGenerationId: p.targetGenerationId, publishedAt: newerAt, byTargetId: new Map([[t.targetId, q]]) };
  }
  const mapQuote = (fn: (q: ReturnType<typeof makeJoinQuote>) => ReturnType<typeof makeJoinQuote>) => async () => {
    const ev = newerEvidence();
    for (const [id, q] of ev.byTargetId) ev.byTargetId.set(id, fn(q));
    return ev;
  };

  it("replaces only an expired route with the newer verified quote's real fields and provenance", async () => {
    const { t, obs } = embeddedRoute(), map = { [t.stablecoinId]: { exitRouteObservations: [obs] } };
    const overlay = await overlayFreshMeasuredDexRoutes({ dexLiqMap: map, clockSec: newerAt + 60,
      sources: { loadEvidence: async () => newerEvidence(), admitQuote: admitDexMeasuredQuoteForReuse } });
    const [rep] = map[t.stablecoinId]!.exitRouteObservations;
    expect(overlay).toMatchObject({ status: "applied", expiredRouteCount: 1, retained: {},
      routes: [{ routeId: obs.routeId, targetId: t.targetId, previousWindowEndedAt: 1_060, observationWindowEndedAt: newerAt, quotedAt: newerAt }] });
    expect(rep).toMatchObject({ routeId: obs.routeId, scope: obs.scope, output: obs.output, observedAt: newerAt, freshnessSeconds: 60, confidence: "high", observationHistory: { observationWindowEndedAt: newerAt } });
    expect(rep!.capacityCurve).toEqual(rep!.observationHistory!.conservativeCapacityCurve);
    expect(rep!.capacityCurve).not.toEqual(obs.capacityCurve);
    const loadEvidence = vi.fn(async () => newerEvidence());
    expect(await overlayFreshMeasuredDexRoutes({ dexLiqMap: { [t.stablecoinId]: { exitRouteObservations: [obs] } }, clockSec: 1_120,
      sources: { loadEvidence, admitQuote: admitDexMeasuredQuoteForReuse } })).toMatchObject({ status: "not-needed", expiredRouteCount: 0 });
    expect(loadEvidence).not.toHaveBeenCalled();
  });

  it.each([
    ["unreadable store", async () => null, "quote-evidence-unavailable"],
    ["throwing evidence store", async () => { throw new Error("d1 down"); }, "overlay-failed"],
    ["generation after clock", async () => ({ ...newerEvidence(), publishedAt: newerAt + 120 }), "quote-generation-after-capture-clock"],
    ["stale window end", mapQuote((q) => ({ ...q, observationHistory: { ...q.observationHistory!, observationWindowStartedAt: 1_000, observationWindowEndedAt: 1_060 } })), "profile-invalid-for-route"],
    ["malformed history", async () => newerEvidence(1_060), "quote-rejected"],
    ["failed quote", mapQuote((q) => ({ ...q, status: "failed", failureReason: "pool-revert", profile: null })), "no-matching-quote"],
    ["foreign generation", mapQuote((q) => ({ ...q, quoteGenerationId: "other-generation" })), "quote-rejected"],
  ])("fails closed on %s, keeping the embedded route and its expiry", async (_name, loadEvidence, reason) => {
    const { t, obs } = embeddedRoute(), map = { [t.stablecoinId]: { exitRouteObservations: [obs] } };
    expect(await overlayFreshMeasuredDexRoutes({ dexLiqMap: map, clockSec: newerAt + 60,
      sources: { loadEvidence, admitQuote: admitDexMeasuredQuoteForReuse } }))
      .toMatchObject({ status: "unavailable", expiredRouteCount: 1, routes: [], retained: { [reason]: 1 } });
    expect(map[t.stablecoinId]!.exitRouteObservations[0]).toBe(obs);
  });
});

describe("measured execution join AMM invariants", () => {
  it("keeps an independent exact AMM fallback available after a quote failure", () => {
    const measuredTarget = makeV3Target();
    const pool: PoolEntry = {
      poolId: measuredTarget.poolId,
      project: measuredTarget.protocol,
      chain: measuredTarget.chain,
      tvlUsd: measuredTarget.retainedTvlUsd,
      symbol: "USDC-USDT",
      volumeUsd1d: 10_000,
      poolType: "uniswap-v3",
      source: "dl",
      extra: {
        measuredExecutionTarget: measuredTarget,
        ammExecutionModel: {
          source: "uniswap-v2",
          invariant: "constant-product",
          trackedTokenIndex: 0,
          feeRate: 0.003,
          tokens: [
            {
              ...measuredTarget.tokenIn,
              balance: 1_000_000,
              referencePriceSource: "tracked-market",
            },
            {
              ...measuredTarget.tokenOut,
              balance: 1_000_000,
              referencePriceSource: "tracked-market",
            },
          ],
        },
        executionCapabilityGate: {
          family: "measured-execution",
          reason: "target-unresolved",
        },
      },
    };

    const diagnostics = joinPublishedPool(
      measuredTarget.stablecoinId, pool, "failed-generation", "target-generation",
      failedQuotes(measuredTarget, "target-generation", "rpc-failure"),
    );

    expect(pool.extra?.measuredExecution).toBeUndefined();
    expect(pool.extra?.ammExecutionModel).toBeDefined();
    expect(pool.extra?.executionCapabilityGate).toBeUndefined();
    expect(diagnostics).toMatchObject({
      targetCount: 1,
      measuredCount: 0,
      gatedCount: 1,
      failuresByReason: { "uniswap-v3-quoter-v2:quote-failed": 1 },
    });
  });

  it("joins USDG NG evidence without displacing reserves before consumer-side 3/3 maturity", () => {
    const { measuredTarget, profile } = makeCurveStableSwapNgRoute();
    const reserveModel = {
      source: "curve" as const,
      invariant: "stableswap" as const,
      trackedTokenIndex: 0,
      feeRate: 0.001,
      amplification: 1_500,
      tokens: CURVE_USDG_USDC_STABLESWAP_NG_POLICY.poolTokens.map((token, index) => ({
        ...token,
        balance: index === 0 ? 10_297_747 : 10_203_386,
        referencePriceUsd: 1,
        referencePriceSource: "source-token-usd" as const,
      })),
    };
    const pool = makeJoinPool(measuredTarget, {
      poolId: "defillama-usdg-ng-row",
      symbol: "USDG-USDC",
      volumeUsd1d: 10_000_000,
      poolType: "curve-stableswap-high-a",
      source: "dl",
      extra: {
        measuredExecutionTarget: measuredTarget,
        ammExecutionModel: reserveModel,
      },
    });
    const quote = (completeCycles: number, successfulCycles: number) => makeJoinQuote(measuredTarget, profile, {
      observationHistory: makeObservationHistory(profile, {
        completeProducerCycleCount: completeCycles,
        successfulObservationCount: successfulCycles,
        consecutiveSuccessCount: successfulCycles,
      }),
    });

    joinPublishedPool(
      measuredTarget.stablecoinId, pool, "curve-ng-quote-generation", "curve-ng-target-generation",
      new Map([[measuredTarget.targetId, quote(2, 2)]]),
    );
    expect(pool.extra?.measuredExecution?.observationHistory).toMatchObject({
      completeProducerCycleCount: 2,
      successfulObservationCount: 2,
    });
    expect(pool.extra?.ammExecutionModel).toBe(reserveModel);
    expect(pool.extra?.executionCapabilityGate).toBeUndefined();

    const failedPool: PoolEntry = {
      ...pool,
      extra: { measuredExecutionTarget: measuredTarget, ammExecutionModel: reserveModel },
    };
    joinDexMeasuredExecutionEvidence({
      poolsByStablecoin: new Map([[measuredTarget.stablecoinId, [failedPool]]]),
      evidence: {
        quoteGenerationId: "failed-generation",
        targetGenerationId: "curve-ng-target-generation",
        publishedAt: 1_090,
        byTargetId: failedQuotes(measuredTarget, "curve-ng-target-generation", "factory-code-hash-mismatch"),
      },
      nowSec: 1_090,
    });
    expect(failedPool.extra?.measuredExecution).toBeUndefined();
    expect(failedPool.extra?.executionCapabilityGate).toBeUndefined();
    expect(failedPool.extra?.ammExecutionModel).toBe(reserveModel);

    const retainedEvidence = {
      quoteGenerationId: "latest-operational-failure",
      targetGenerationId: "latest-target-generation",
      publishedAt: 1_090,
      byTargetId: new Map([[
        measuredTarget.targetId,
        {
          ...quote(3, 3),
          resolution: "last-known-good" as const,
          latestFailureReason: "factory-code-unavailable",
        },
      ]]),
    };
    const retained = retainedRoutes(measuredTarget, retainedEvidence, 1_090);
    expect(retained.get(measuredTarget.stablecoinId)?.[0]).toMatchObject({
      poolId: measuredTarget.poolId,
      poolType: "curve-stableswap-ng-measured-retained",
      source: "dl",
      extra: {
        measuredExecution: {
          adapterProfileId: CURVE_STABLESWAP_NG_ADAPTER_PROFILE_ID,
          observationHistory: {
            completeProducerCycleCount: 3,
            successfulObservationCount: 3,
          },
        },
      },
    });

    retainedEvidence.byTargetId.set(measuredTarget.targetId, {
      ...quote(3, 2),
      resolution: "last-known-good",
      latestFailureReason: "factory-code-unavailable",
    });
    expect(retainedRoutes(measuredTarget, retainedEvidence, 1_090).size).toBe(0);
  });

  it("keeps reserve evidence available when one StableSwap direction is missing", () => {
    const { targets, profiles } = makeCurve3PoolPacket();
    const pool = makeCurve3PoolReserve(targets);
    const diagnostics = joinPublishedPool(
      "usdt-tether", pool, "curve-quote-generation", "curve-target-generation",
      new Map([[
      targets[0]!.targetId,
      makeJoinQuote(targets[0]!, profiles[0]!),
    ]]),
    );

    expect(pool.extra?.measuredExecutions).toBeUndefined();
    expect(pool.extra?.measuredExecutionProfiles).toBeUndefined();
    expect(pool.extra?.ammExecutionModel).toBeDefined();
    expect(pool.extra?.executionCapabilityGate).toBeUndefined();
    expect(pool.extra?.measuredExecutionDiagnostics).toEqual(targets.map((target) =>
      expect.objectContaining({ targetId: target.targetId, detail: "atomic-direction-missing" }),
    ));
    expect(diagnostics).toMatchObject({ targetCount: 2, measuredCount: 0, gatedCount: 2 });
  });
});

const nativeFixtures = createLatestSchemaFixtureTracker();
afterEach(() => nativeFixtures.closeAll());

function failedNativeGeneration(status: "failed" | "unavailable", clock = 1_000): SolanaDexNativeGeneration {
  return {
    schemaVersion: "solana-dex-generation-v1", generationId: `native-${clock}`, profileId: "orca-whirlpool-exact-v1",
    sourceGenerationId: "native-retained-source", startedAt: clock, publishedAt: clock + 60, scoreEligible: false,
    quotes: [{ target: buildNativeDexExecutionTarget({ chain: "solana", profileId: "orca-whirlpool-exact-v1",
      stablecoinId: "usdc-circle", poolAddress: "A".repeat(32), tokenMintIn: "B".repeat(32), tokenMintOut: "C".repeat(32) }),
      scoreEligible: false, bank: null, bankRef: null, proofRef: null,
      programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", arrayAddresses: [], dependencyAddresses: [],
      inputPriceUsd: 1, inputDecimals: 6, points: [{ status, notionalUsd: 1_000, quotedAt: clock + 30,
        reason: status === "failed" ? "native-array-exhausted" : "native-bank-unavailable" }] }],
  };
}

describe("native diagnostic reader isolation", () => {
  it("does not read an EVM publication as a missing native pointer", async () => {
    const { db, sqlite } = nativeFixtures.open();
    sqlite.prepare(`INSERT INTO surface_publication_generations
      (surface, generation_id, started_at, published_at, state, expected_rows, published_rows)
      VALUES ('dex-measured-execution-quotes', 'evm-current', 1000, 1060, 'published', 0, 0)`).run();
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: "orca-whirlpool-exact-v1", nowSec: 1_060 }))
      .toMatchObject({ status: "missing", reason: "native-pointer-missing", generationId: null, scoreEligible: false, quotes: [] });
  });

  it.each(["failed", "unavailable"] as const)("preserves current %s point outcomes without native or EVM fallback", async (status) => {
    const { db } = nativeFixtures.open();
    await publishNativeDexGeneration(db, failedNativeGeneration("failed"));
    const value = failedNativeGeneration(status, 2_000);
    await publishNativeDexGeneration(db, value);
    const diagnostic = await loadNativeDexExecutionDiagnostic({ db, profileId: value.profileId, nowSec: 2_060 });
    expect(diagnostic).toMatchObject({ status, generationId: value.generationId, scoreEligible: false,
      freshnessMaxSec: 10_800, quotes: [{ status, slot: null, points: [{ status }] }] });
    expect(diagnostic.quotes[0]!.points[0]).not.toHaveProperty("amountOutRaw");
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: "raydium-clmm-exact-v1", nowSec: 2_060 }))
      .toMatchObject({ status: "missing", generationId: null });
  });

  it("uses original observation clocks and the inclusive three-hour bound", async () => {
    const { db } = nativeFixtures.open();
    await publishNativeDexGeneration(db, failedNativeGeneration("failed"));
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: "orca-whirlpool-exact-v1", nowSec: 1_030 + 10_800 }))
      .toMatchObject({ status: "failed", publishedAt: 1_060, generationId: "native-1000" });
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: "orca-whirlpool-exact-v1", nowSec: 1_031 + 10_800 }))
      .toMatchObject({ status: "stale", reason: "native-observation-stale", quotes: [{ status: "stale" }] });
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: "orca-whirlpool-exact-v1", nowSec: 1_061 + 10_800 }))
      .toMatchObject({ status: "stale", reason: "native-generation-stale" });
  });

  it("does not fall back when current evidence is torn, unreadable or future-clocked", async () => {
    const { db, sqlite } = nativeFixtures.open();
    await publishNativeDexGeneration(db, failedNativeGeneration("failed"));
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: "orca-whirlpool-exact-v1", nowSec: 1_000 }))
      .toMatchObject({ status: "unavailable", reason: "native-generation-future" });
    sqlite.prepare("DELETE FROM dex_native_generation_quotes").run();
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: "orca-whirlpool-exact-v1", nowSec: 1_060 }))
      .toMatchObject({ status: "unavailable", reason: "native-generation-unavailable", quotes: [] });
    sqlite.exec("DROP TABLE dex_native_publication_pointers");
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: "orca-whirlpool-exact-v1", nowSec: 1_060 }))
      .toMatchObject({ status: "unavailable", reason: "native-generation-unavailable", generationId: null });
  });

  it("reports a current empty diagnostic generation as missing targets, not measured zero", async () => {
    const { db } = nativeFixtures.open();
    const value = failedNativeGeneration("failed");
    value.quotes = [];
    await publishNativeDexGeneration(db, value);
    expect(await loadNativeDexExecutionDiagnostic({ db, profileId: value.profileId, nowSec: 1_060 }))
      .toMatchObject({ status: "missing", reason: "native-target-missing", generationId: value.generationId, quotes: [] });
  });
});

describe("measured execution RPC budget", () => {
  it("hard-stops actual request attempts at the configured count", () => {
    const budget = createDexMeasuredExecutionRpcBudget({
      maxRequests: 2,
      deadlineMs: 10_000,
      now: () => 1_000,
    });

    expect(budget.tryConsume()).toBe(true);
    expect(budget.tryConsume()).toBe(true);
    expect(budget.tryConsume()).toBe(false);
    expect(budget.requestsUsed).toBe(2);
    expect(budget.stopReason).toBe("request-budget-exhausted");
  });

  it("opens one chain circuit after two consecutive transport failures", () => {
    const budget = createDexMeasuredExecutionRpcBudget({
      maxRequests: 10,
      deadlineMs: 10_000,
      now: () => 1_000,
    });

    budget.recordChainResult("Ethereum", false);
    expect(budget.canRequestChain("ethereum")).toBe(true);
    budget.recordChainResult("ethereum", false);

    expect(budget.canRequestChain("ethereum")).toBe(false);
    expect(budget.isChainCircuitOpen("ETHEREUM")).toBe(true);
    expect(budget.canRequestChain("base")).toBe(true);
    expect(budget.openChains).toEqual(["ethereum"]);
  });

  it("resets consecutive failures after a successful chain request", () => {
    const budget = createDexMeasuredExecutionRpcBudget({
      maxRequests: 10,
      deadlineMs: 10_000,
      now: () => 1_000,
    });

    budget.recordChainResult("base", false);
    budget.recordChainResult("base", true);
    budget.recordChainResult("base", false);

    expect(budget.canRequestChain("base")).toBe(true);
    expect(budget.openChains).toEqual([]);
  });
});

describe("measured execution profile construction", () => {
  it("preserves a deterministic marginal revert as measured zero capacity", () => {
    const profile = buildDexMeasuredExecutionProfile({
      blockHash: `0x${"ab".repeat(32)}`,
      target: makeV3Target(),
      targetGenerationId: "targets-1",
      quoteGenerationId: "quotes-1",
      quotedAt: 1_100,
      blockNumber: 123,
      endpointAddress: "0x4444444444444444444444444444444444444444",
      endpointCodeHash: `0x${"ab".repeat(32)}`,
      points: [{
        amountInRaw: "1000000000",
        amountOutRaw: "0",
        callData: "0x1234",
        returnData: "0x",
        inputUsd: 1_000,
        outputUsd: 0,
        costBps: 10_000,
        passesCostBound: false,
        reverted: true,
        adapterMetadata: { executionReverted: true },
      }],
    });

    expect(profile.quoteProof).toEqual([
      expect.objectContaining({ reverted: true, amountOutRaw: "0", returnData: "0x" }),
    ]);
    expect(profile.marginalOutputRatio).toBe(0);
    expect(profile.capacityCurve.map(({ requestedNotionalUsd, executableUsd }) => [requestedNotionalUsd, executableUsd]))
      .toEqual([[100_000, 0], [1_000_000, 0], [10_000_000, 0], [25_000_000, 0]]);
  });
});

describe("flat public proof projections", () => {
  const { profile } = makeV3LkgRoute([[1_000, 1_000], [100_000, 99_000]]);
  it.each(makeFlatProvenanceCases(profile))("preserves $name public bytes without private proof fields", ({ proofs, provenance }) => {
    const expected = { ...toDexMeasuredExecutionPublicProfile(profile), ...provenance };
    const projected = toDexMeasuredExecutionPublicProfile({ ...profile, ...proofs });
    expect(JSON.stringify(projected)).toBe(JSON.stringify(expected));
    expect(projected).toMatchObject({ chain: profile.chain, blockNumber: profile.blockNumber, blockHash: profile.blockHash });
    expect(JSON.stringify(projected)).not.toMatch(/calldata|returndata|private-future-proof|quoteProof|BindingProof|PoolProof/i);
    const polluted = { ...projected, ...Object.fromEntries(Object.entries(provenance)
      .map(([key, value]) => [key, { ...value, callData: "0x12", returnData: "0x34", futurePrivateField: "private-future-proof" }])) };
    expect(JSON.stringify(DexMeasuredExecutionPublicProfileSchema.parse(polluted))).toBe(JSON.stringify(expected));
  });
});
