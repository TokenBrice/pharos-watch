import { describe, expect, it } from "vitest";

import {
  DEX_MEASURED_ADAPTER_PROFILE_IDS,
  DexMeasuredExecutionObservationHistorySchema,
  DexMeasuredExecutionTargetSchema,
  buildDexMeasuredCapacityCurve,
  buildDexMeasuredExecutionTargetId,
  dexMeasuredQuoteCost,
  getDexMeasuredExecutionFreshnessMaxSec,
  getDexMeasuredExecutionProbeNotionals,
  toDexMeasuredExecutionPublicProfile,
  validateDexMeasuredExecutionProfile,
} from "../../types/measured-execution";
import { ExitRouteCapacityPointSchema, ExitRouteObservationHistorySchema } from "../../types/exit-route";
import { buildExitRouteCapacityPoint } from "../exit-route-capacity-point";
import { canonicalExitRouteScopedId } from "../../types/exit-route-identity";
import { SolanaDexShadowTargetSchema } from "../../types/solana-dex-bank";

import { TOKEN_IN, TOKEN_OUT, proofPoint, revertedProofPoint, target, profile, validationInput } from "./dex-measured-execution.test-support";

describe("DEX measured execution contract", () => {
  it("preserves Base58 identities without weakening EVM target schemas", () => {
    const native = {
      adapterProfileId: "orca-whirlpool-exact-v1", stablecoinId: "usdc-circle", chain: "solana", protocol: "orca",
      poolId: "solana:AbCd", tokenInAddress: "MintA", tokenOutAddress: "MintB", poolTokenAddresses: ["MintA", "MintB"],
    };
    const id = buildDexMeasuredExecutionTargetId(native);
    expect(id).toContain("|solana:AbCd|MintA|MintB|MintA|MintB|");
    expect(buildDexMeasuredExecutionTargetId({ ...native, poolId: "solana:abcd" })).not.toBe(id);
    expect(buildDexMeasuredExecutionTargetId({ ...native, tokenInAddress: "Minta" })).not.toBe(id);
    expect(SolanaDexShadowTargetSchema.safeParse({ chain: "solana", profileId: native.adapterProfileId, poolAddress: "A".repeat(32), tokenMintIn: "B".repeat(32), tokenMintOut: "C".repeat(32) }).success).toBe(true);
    const evmTarget = target();
    expect(DexMeasuredExecutionTargetSchema.safeParse(evmTarget).success).toBe(true);
    expect(DexMeasuredExecutionTargetSchema.safeParse({
      ...evmTarget,
      tokenIn: { ...evmTarget.tokenIn, address: "B".repeat(32) },
    }).success).toBe(false);
    expect(DexMeasuredExecutionTargetSchema.safeParse({
      ...evmTarget,
      tokenOut: { ...evmTarget.tokenOut, address: "C".repeat(32) },
    }).success).toBe(false);
    expect(DexMeasuredExecutionTargetSchema.safeParse({
      ...evmTarget,
      poolTokenAddresses: ["B".repeat(32), "C".repeat(32)],
    }).success).toBe(false);
  });

  it("normalizes Sui address bytes but preserves Move module and currency names", () => {
    const native = {
      adapterProfileId: "cetus-clmm-exact-v1", stablecoinId: "usdc-circle", chain: "sui", protocol: "cetus",
      poolId: "sui:0xAB", tokenInAddress: "0xCD::coin::USDC", tokenOutAddress: "0xEF::coin::SUI",
    };
    const id = buildDexMeasuredExecutionTargetId(native);
    expect(id).toBe(buildDexMeasuredExecutionTargetId({ ...native, poolId: "sui:0xab", tokenInAddress: "0xcd::coin::USDC" }));
    expect(id).not.toBe(buildDexMeasuredExecutionTargetId({ ...native, tokenInAddress: "0xcd::coin::usdc" }));
    expect(canonicalExitRouteScopedId("solana", "AbCd")).toBe("AbCd");
    expect(canonicalExitRouteScopedId("sui", "0xAB::Coin0xCD::USDC")).toBe(`0x${"ab".padStart(64, "0")}::Coin0xCD::USDC`);
  });

  it("uses the reviewed TVL-tiered ladder", () => {
    expect(getDexMeasuredExecutionProbeNotionals(200_000)).toEqual([1_000, 100_000]);
    expect(getDexMeasuredExecutionProbeNotionals(1_000_000)).toEqual([1_000, 100_000, 1_000_000]);
    expect(getDexMeasuredExecutionProbeNotionals(3_000_000)).toEqual([
      1_000,
      100_000,
      1_000_000,
      10_000_000,
      25_000_000,
    ]);
    expect(getDexMeasuredExecutionProbeNotionals(249_999)).toEqual([1_000, 100_000]);
    expect(getDexMeasuredExecutionProbeNotionals(250_000)).toEqual([1_000, 100_000, 1_000_000]);
    expect(getDexMeasuredExecutionProbeNotionals(2_499_999)).toEqual([1_000, 100_000, 1_000_000]);
    expect(getDexMeasuredExecutionProbeNotionals(2_500_000)).toEqual([
      1_000,
      100_000,
      1_000_000,
      10_000_000,
      25_000_000,
    ]);
  });

  it("reports only actually quoted passing inputs and never interpolates", () => {
    const curve = buildDexMeasuredCapacityCurve(
      [
        proofPoint(1_000, 999),
        proofPoint(55_000, 54_000),
        proofPoint(77_500, 74_000),
      ],
      1_000_000,
    );
    expect(curve.map((point) => point.executableUsd)).toEqual([55_000, 55_000, 55_000, 55_000]);
    expect(curve.map((point) => point.executionCostBps)).toEqual([
      expect.closeTo(181.8181818, 6),
      expect.closeTo(181.8181818, 6),
      expect.closeTo(181.8181818, 6),
      expect.closeTo(181.8181818, 6),
    ]);
  });

  it("bounds an optional realized point cost and accepts legacy omission", () => {
    const point = {
      requestedNotionalUsd: 100_000,
      maxCostBps: 200,
      executableUsd: 100_000,
      completionRatio: 1,
    };
    expect(ExitRouteCapacityPointSchema.safeParse(point).success).toBe(true);
    expect(ExitRouteCapacityPointSchema.safeParse({ ...point, executionCostBps: 37 }).success).toBe(true);
    expect(ExitRouteCapacityPointSchema.safeParse({ ...point, executionCostBps: 201 }).success).toBe(false);
    // Fixed point: float noise on the exact bound is admitted, a micro-bps excess is not.
    expect(ExitRouteCapacityPointSchema.safeParse({ ...point, executionCostBps: 200.00000000000017 }).success).toBe(true);
    expect(ExitRouteCapacityPointSchema.safeParse({ ...point, executionCostBps: 200.000001 }).success).toBe(false);
    // The admitted residue is published as the bound so strict V9 checks accept it.
    expect(buildExitRouteCapacityPoint({ ...point, capacityUsd: 100_000, executionCostBps: 200.00000000000017 },
      { clampNegativeCapacity: false, usdDecimals: null, ratioDecimals: null }).executionCostBps).toBe(200);
  });

  it("admits an exact 200 bps quote at fixed point and keeps both legacy boundary verdicts valid", () => {
    const nowSec = 10_000;
    const boundary = proofPoint(100_000, 98_000);
    // Floating cost reads 200.00000000000017, so prior generations recorded a fail.
    expect([boundary.costBps > 200, boundary.passesCostBound]).toEqual([true, false]);
    const build = (passesCostBound: boolean) => {
      const quoteProof = passesCostBound
        ? [proofPoint(1_000, 999), { ...boundary, passesCostBound }, proofPoint(1_000_000, 970_000)]
        : [proofPoint(1_000, 999), boundary];
      return profile(nowSec, target(nowSec), { quoteProof, capacityCurve: buildDexMeasuredCapacityCurve(quoteProof, 1_000_000) });
    };
    const exact = build(true);
    expect(exact.capacityCurve.map((point) => [point.executableUsd, point.executionCostBps]))
      .toEqual([[100_000, 200], [100_000, 200], [100_000, 200], [100_000, 200]]);
    for (const candidate of [exact, build(false)]) {
      expect(validateDexMeasuredExecutionProfile(validationInput(candidate, nowSec))).toEqual([]);
    }
    // Outside the ±1e-6 band the recorded verdict must equal the fixed-point one.
    const outside = build(false);
    outside.quoteProof[1] = { ...proofPoint(100_000, 97_999.99), passesCostBound: true };
    expect(validateDexMeasuredExecutionProfile(validationInput(outside, nowSec))).toContain("invalid-quote-proof");
    // A recorded legacy pass at 200.0000007 bps (inside the band) survives the
    // curve rebuild too, published at the bound rather than raw residue.
    const legacy = build(true);
    legacy.quoteProof[1] = { ...proofPoint(100_000, 97_999.999993), passesCostBound: true };
    legacy.capacityCurve = exact.capacityCurve.map(({ executionCostBps: _cost, ...point }) => point);
    expect(validateDexMeasuredExecutionProfile(validationInput(legacy, nowSec))).toEqual([]);
    expect(buildDexMeasuredCapacityCurve(legacy.quoteProof, 1_000_000)[0]).toMatchObject({ executableUsd: 100_000, executionCostBps: 200 });
    // Extreme finite legs overflow the micro-USD scale and are not a quote.
    expect([dexMeasuredQuoteCost(1_000, 1e303), dexMeasuredQuoteCost(1_000, 980)?.passesCostBound]).toEqual([null, true]);
  });

  it("validates legacy points without cost but rejects a false realized cost", () => {
    const nowSec = 10_000;
    const legacy = profile(nowSec);
    legacy.capacityCurve = legacy.capacityCurve.map(({ executionCostBps: _cost, ...point }) => point);
    expect(validateDexMeasuredExecutionProfile(validationInput(legacy, nowSec))).toEqual([]);

    const tampered = profile(nowSec);
    tampered.capacityCurve[0]!.executionCostBps = 1;
    expect(validateDexMeasuredExecutionProfile(validationInput(tampered, nowSec))).toContain("invalid-capacity-curve");
  });

  it("accepts a fresh identity-consistent lower-bound profile", () => {
    const nowSec = 10_000;
    expect(validateDexMeasuredExecutionProfile(validationInput(profile(nowSec), nowSec))).toEqual([]);
  });

  it("preserves per-leg valuation evidence and rejects a changed quote clock", () => {
    const nowSec = 10_000;
    const quotedTarget = target(nowSec);
    const mark = { stablecoinId: quotedTarget.tokenIn.trackedAssetId!, priceUsd: quotedTarget.tokenIn.referencePriceUsd,
      source: "kraken", observedAtSec: quotedTarget.capturedAt - 5 };
    quotedTarget.tokenIn.marketMark = mark;
    const measured = profile(nowSec, quotedTarget);
    const input = validationInput(measured, nowSec, { quotedTarget, currentTarget: quotedTarget });
    const valuationObservations = [{ quoteGenerationId: measured.quoteGenerationId, quotedAt: measured.quotedAt, tokenIn: mark }];
    const history = DexMeasuredExecutionObservationHistorySchema.parse({
      completeProducerCycleCount: 1, successfulObservationCount: 1, consecutiveSuccessCount: 1,
      observationWindowStartedAt: nowSec, observationWindowEndedAt: nowSec, latestOperationalFailureAt: null,
      conservativeStatistic: "pointwise-minimum", conservativeCapacityCurve: measured.capacityCurve, valuationObservations,
    });
    expect(validateDexMeasuredExecutionProfile(input)).toEqual([]);
    const projected = toDexMeasuredExecutionPublicProfile(measured, { observationHistory: history });
    expect(projected.tokenIn.marketMark).toEqual(mark);
    expect(ExitRouteObservationHistorySchema.parse(projected.observationHistory)).toMatchObject({ successfulObservationCount: 1 });
    expect(history.valuationObservations).toEqual(valuationObservations);
    measured.tokenIn = { ...measured.tokenIn, marketMark: { ...mark, observedAtSec: mark.observedAtSec + 1 } };
    expect(validateDexMeasuredExecutionProfile({ ...input, profile: measured })).toContain("target-snapshot-mismatch");
  });

  it("accepts a legacy quote without a mark when the numerical snapshot matches", () => {
    const nowSec = 10_000;
    const quotedTarget = target(nowSec);
    const legacyQuote = profile(nowSec, quotedTarget);
    quotedTarget.tokenIn = { ...quotedTarget.tokenIn, marketMark: {
      stablecoinId: quotedTarget.tokenIn.trackedAssetId!, priceUsd: quotedTarget.tokenIn.referencePriceUsd,
      source: "kraken", observedAtSec: quotedTarget.capturedAt - 5,
    } };
    const input = validationInput(legacyQuote, nowSec, { quotedTarget, currentTarget: quotedTarget });
    expect(validateDexMeasuredExecutionProfile(input)).toEqual([]);
    legacyQuote.tokenIn = { ...legacyQuote.tokenIn, referencePriceUsd: 1.01 };
    expect(validateDexMeasuredExecutionProfile({ ...input, profile: legacyQuote })).toContain("target-snapshot-mismatch");
  });

  it("keeps a quote when only the pool token labels differ from the current row", () => {
    // The direct-api pool row intermittently omits a token symbol, and the target
    // builder then substitutes the tracked asset id. The label is not identity.
    const nowSec = 10_000;
    const quoted = target(nowSec);
    const current = target(nowSec, {
      tokenIn: { ...quoted.tokenIn, symbol: quoted.tokenIn.trackedAssetId! },
      tokenOut: { ...quoted.tokenOut, symbol: quoted.tokenOut.trackedAssetId! },
    });
    expect(current.tokenIn.symbol).not.toBe(quoted.tokenIn.symbol);
    expect(validateDexMeasuredExecutionProfile(validationInput(profile(nowSec, quoted), nowSec, {
      quotedTarget: quoted, currentTarget: current,
    }))).toEqual([]);
  });

  it("still rejects a current row whose token address moved", () => {
    const nowSec = 10_000;
    const quoted = target(nowSec);
    const moved = target(nowSec, {
      tokenOut: { ...quoted.tokenOut, address: "0x9999999999999999999999999999999999999999" },
    });
    expect(validateDexMeasuredExecutionProfile(validationInput(profile(nowSec, quoted), nowSec, {
      quotedTarget: quoted, currentTarget: moved,
    }))).toContain("identity-mismatch");
  });

  it("still rejects a current row whose token decimals changed", () => {
    const nowSec = 10_000;
    const quoted = target(nowSec);
    const rescaled = target(nowSec, { tokenOut: { ...quoted.tokenOut, decimals: 18 } });
    expect(validateDexMeasuredExecutionProfile(validationInput(profile(nowSec, quoted), nowSec, {
      quotedTarget: quoted, currentTarget: rescaled,
    }))).toContain("identity-mismatch");
  });

  it("accepts successful high-tier probes while clamping reported capacity to 1.5x TVL", () => {
    const nowSec = 10_000;
    const highTvlTarget = { ...target(nowSec), retainedTvlUsd: 3_000_000 };
    const highTierProof = [
      proofPoint(1_000, 990),
      proofPoint(100_000, 99_000),
      proofPoint(1_000_000, 990_000),
      proofPoint(10_000_000, 9_900_000),
      proofPoint(25_000_000, 24_750_000),
    ];
    const highTvlProfile = {
      ...profile(nowSec),
      retainedTvlUsdAtQuote: 3_000_000,
      quoteProof: highTierProof,
      marginalOutputRatio: 0.99,
      capacityCurve: buildDexMeasuredCapacityCurve(highTierProof, 3_000_000),
    };

    expect(highTvlProfile.capacityCurve.map((point) => point.executableUsd)).toEqual([
      100_000,
      1_000_000,
      1_000_000,
      1_000_000,
    ]);
    expect(validateDexMeasuredExecutionProfile(validationInput(highTvlProfile, nowSec, {
      quotedTarget: highTvlTarget, currentTarget: highTvlTarget,
    }))).toEqual([]);
  });

  it("accepts a deterministic upper-probe revert as a capacity bracket", () => {
    const nowSec = 10_000;
    const revertedProfile = profile(nowSec);
    revertedProfile.quoteProof = [proofPoint(1_000, 999), revertedProofPoint(100_000)];
    revertedProfile.capacityCurve = buildDexMeasuredCapacityCurve(
      revertedProfile.quoteProof,
      revertedProfile.retainedTvlUsdAtQuote,
    );

    expect(revertedProfile.capacityCurve.map((point) => point.executableUsd)).toEqual([1_000, 1_000, 1_000, 1_000]);
    expect(validateDexMeasuredExecutionProfile(validationInput(revertedProfile, nowSec))).toEqual([]);
  });

  it("accepts a deterministic marginal revert as measured zero capacity", () => {
    const nowSec = 10_000;
    const revertedProfile = profile(nowSec);
    revertedProfile.quoteProof = [revertedProofPoint(1_000)];
    revertedProfile.marginalOutputRatio = 0;
    revertedProfile.capacityCurve = buildDexMeasuredCapacityCurve(
      revertedProfile.quoteProof,
      revertedProfile.retainedTvlUsdAtQuote,
    );

    expect(revertedProfile.capacityCurve.every((point) => point.executableUsd === 0)).toBe(true);
    expect(validateDexMeasuredExecutionProfile(validationInput(revertedProfile, nowSec))).toEqual([]);
  });

  it("rejects a reverted proof with synthetic fields that do not match zero execution", () => {
    const nowSec = 10_000;
    const tampered = profile(nowSec);
    tampered.quoteProof = [revertedProofPoint(1_000)];
    tampered.quoteProof[0]!.amountOutRaw = "1";
    tampered.marginalOutputRatio = 0;
    tampered.capacityCurve = buildDexMeasuredCapacityCurve(tampered.quoteProof, tampered.retainedTvlUsdAtQuote);

    expect(validateDexMeasuredExecutionProfile(validationInput(tampered, nowSec))).toContain("invalid-quote-proof");
  });

  it("projects raw calldata and return proofs out of the public profile", () => {
    const internal = profile();
    internal.poolBindingProof = {
      factoryAddress: "0x5555555555555555555555555555555555555555",
      factoryCodeHash: `0x${"cd".repeat(32)}`,
      resolvedPoolAddress: internal.poolId as `0x${string}`,
      callData: "0x1234",
      returnData: "0xabcd",
    };

    const publicProfile = toDexMeasuredExecutionPublicProfile(internal);

    expect(publicProfile).not.toHaveProperty("quoteProof");
    expect(publicProfile).not.toHaveProperty("poolBindingProof");
    expect(publicProfile.poolProvenance).toEqual({
      factoryAddress: internal.poolBindingProof.factoryAddress,
      factoryCodeHash: internal.poolBindingProof.factoryCodeHash,
      resolvedPoolAddress: internal.poolBindingProof.resolvedPoolAddress,
    });
  });

  it("projects raw registry binding proof into proof-free registry provenance", () => {
    const internal = profile();
    internal.registryBindingProof = {
      registryAddress: "0x5555555555555555555555555555555555555555",
      registryCodeHash: `0x${"cd".repeat(32)}`,
      registeredPoolAddress: internal.poolId as `0x${string}`,
      lpTokenAddress: "0x6666666666666666666666666666666666666666",
      poolTokenAddresses: [TOKEN_IN.address, TOKEN_OUT.address],
      lpTokenCallData: "0x1234",
      lpTokenReturnData: "0xabcd",
      registryCoinsCallData: "0x2345",
      registryCoinsReturnData: "0xbcde",
      poolCoinsProof: [
        { index: 0, callData: "0x3456", returnData: "0xcdef" },
        { index: 1, callData: "0x4567", returnData: "0xdef0" },
      ],
      tokenDecimalsProof: [
        { tokenAddress: TOKEN_IN.address, decimals: TOKEN_IN.decimals, callData: "0x5678", returnData: "0xef01" },
        { tokenAddress: TOKEN_OUT.address, decimals: TOKEN_OUT.decimals, callData: "0x6789", returnData: "0xf012" },
      ],
    };

    const publicProfile = toDexMeasuredExecutionPublicProfile(internal);

    expect(publicProfile).not.toHaveProperty("registryBindingProof");
    expect(publicProfile.registryProvenance).toEqual({
      registryAddress: internal.registryBindingProof.registryAddress,
      registryCodeHash: internal.registryBindingProof.registryCodeHash,
      registeredPoolAddress: internal.registryBindingProof.registeredPoolAddress,
      lpTokenAddress: internal.registryBindingProof.lpTokenAddress,
      poolTokenAddresses: internal.registryBindingProof.poolTokenAddresses,
    });
  });

  it("projects raw StableSwap-NG factory proof into pinned proof-free provenance", () => {
    const internal = profile();
    internal.stableSwapNgFactoryBindingProof = {
      blockNumber: internal.blockNumber,
      blockHash: `0x${"ef".repeat(32)}`,
      blockCommitment: "finalized",
      factoryAddress: "0x5555555555555555555555555555555555555555",
      factoryCodeHash: `0x${"cd".repeat(32)}`,
      poolIndex: 563,
      registeredPoolAddress: internal.poolId as `0x${string}`,
      poolTokenAddresses: [TOKEN_IN.address, TOKEN_OUT.address],
      poolListCallData: "0x1234",
      poolListReturnData: "0xabcd",
      factoryCoinsCallData: "0x2345",
      factoryCoinsReturnData: "0xbcde",
      poolCoinsProof: [
        { index: 0, callData: "0x3456", returnData: "0xcdef" },
        { index: 1, callData: "0x4567", returnData: "0xdef0" },
      ],
      tokenDecimalsProof: [
        { tokenAddress: TOKEN_IN.address, decimals: TOKEN_IN.decimals, callData: "0x5678", returnData: "0xef01" },
        { tokenAddress: TOKEN_OUT.address, decimals: TOKEN_OUT.decimals, callData: "0x6789", returnData: "0xf012" },
      ],
    };

    const publicProfile = toDexMeasuredExecutionPublicProfile(internal);

    expect(publicProfile).not.toHaveProperty("stableSwapNgFactoryBindingProof");
    expect(publicProfile.stableSwapNgFactoryProvenance).toEqual({
      blockNumber: internal.stableSwapNgFactoryBindingProof.blockNumber,
      blockHash: internal.stableSwapNgFactoryBindingProof.blockHash,
      blockCommitment: internal.stableSwapNgFactoryBindingProof.blockCommitment,
      factoryAddress: internal.stableSwapNgFactoryBindingProof.factoryAddress,
      factoryCodeHash: internal.stableSwapNgFactoryBindingProof.factoryCodeHash,
      poolIndex: internal.stableSwapNgFactoryBindingProof.poolIndex,
      registeredPoolAddress: internal.stableSwapNgFactoryBindingProof.registeredPoolAddress,
      poolTokenAddresses: internal.stableSwapNgFactoryBindingProof.poolTokenAddresses,
    });
  });

  it("fails closed on stale, tampered, and price-divergent profiles", () => {
    const nowSec = 20_000;
    const tampered = profile(nowSec);
    tampered.quotedAt = nowSec - 10_801;
    tampered.marginalOutputRatio = 0.95;
    tampered.quoteProof[0]!.amountOutRaw = "1030000000";
    tampered.capacityCurve[0]!.executableUsd = 99_999;
    expect(validateDexMeasuredExecutionProfile(validationInput(tampered, nowSec))).toEqual(expect.arrayContaining([
      "stale-observation",
      "quote-price-mismatch",
      "invalid-capacity-curve",
    ]));
  });

  it("gives every measured adapter the shared three-hour profile ceiling", () => {
    const nowSec = 20_000;
    const adapterProfileId = DEX_MEASURED_ADAPTER_PROFILE_IDS.curveStableSwap;
    const targetId = buildDexMeasuredExecutionTargetId({
      adapterProfileId,
      stablecoinId: "usd1",
      chain: "ethereum",
      protocol: "uniswap-v3",
      poolId: "0x3333333333333333333333333333333333333333",
      tokenInAddress: TOKEN_IN.address,
      tokenOutAddress: TOKEN_OUT.address,
      feePips: 500,
    });
    const currentTarget = {
      ...target(nowSec),
      targetId,
      adapterProfileId,
      capturedAt: nowSec - 11_600,
    };
    const retainedProfile = {
      ...profile(nowSec),
      targetId,
      adapterProfileId,
      quotedAt: nowSec - 10_799,
    };

    // Three hours, one publication cycle wider than the two-hour score-bearing
    // cadence, so a single missed even-hour `:16` publication cannot expire
    // every measured profile at once.
    expect(getDexMeasuredExecutionFreshnessMaxSec()).toBe(10_800);
    expect(getDexMeasuredExecutionFreshnessMaxSec()).toBe(10_800);
    expect(getDexMeasuredExecutionFreshnessMaxSec()).toBe(10_800);
    expect(validateDexMeasuredExecutionProfile(validationInput(retainedProfile, nowSec, {
      quotedTarget: currentTarget, currentTarget,
    }))).not.toContain("stale-observation");
    expect(validateDexMeasuredExecutionProfile(validationInput({ ...retainedProfile, quotedAt: nowSec - 10_801 }, nowSec, {
      quotedTarget: currentTarget, currentTarget,
    }))).toContain("stale-observation");
  });
});
