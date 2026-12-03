import { describe, expect, it } from "vitest";
import { MAX_REDEMPTION_OUTPUT_ASSETS, RedemptionBackstopConfigSchema } from "@shared/lib/redemption-backstop-configs/schema";
import { resolveReviewedRedemptionSettlement } from "@shared/lib/redemption-backstop-configs/settlement";
import type { RedemptionSettlementModel } from "@shared/types/redemption";
import {
  RedemptionBackstopDetailsSchema,
  RedemptionBackstopEntrySchema,
  RedemptionResolutionStateSchema,
} from "@shared/types/redemption";
import { getRedemptionBackstopConfig } from "../redemption-backstops";
import { valuePhysicalCommodityDelivery } from "../physical-commodity-delivery";
import {
  computeRedemptionOutputAssetQuality,
  applyCapacityConstraintScoreEffects,
  computeCapacityScore,
  computeModeledExitSizeUsd,
  computeRedemptionBackstopScore,
  isStrongLiveDirectRoute,
  REDEMPTION_BACKSTOP_COMPONENT_WEIGHTS,
} from "../redemption-backstop-scoring";
import { composeExitComponentScore } from "../exit-route-scoring";

function settlementReviewConfig(
  settlementModel: RedemptionSettlementModel,
  v9RouteReviewTerms: unknown,
): unknown {
  return {
    routeFamily: "queue-redeem",
    accessModel: "issuer-api",
    settlementModel,
    executionModel: "rules-based-nav",
    outputAssetType: "stable-single",
    capacityModel: { kind: "supply-full" },
    costModel: { kind: "fee-bps", feeBps: 0 },
    v9RouteReviewTerms,
  };
}

describe("redemption backstop entry score coherence", () => {
  const resolvedEntry = {
    stablecoinId: "alpha",
    score: 80,
    dexLiquidityScore: null,
    accessScore: 80,
    settlementScore: 80,
    executionCertaintyScore: 80,
    capacityScore: 80,
    outputAssetQualityScore: 80,
    costScore: 80,
    routeFamily: "stablecoin-redeem",
    accessModel: "permissionless-onchain",
    settlementModel: "atomic",
    executionModel: "deterministic-onchain",
    outputAssetType: "stable-single",
    provider: "Alpha redemption",
    sourceMode: "dynamic",
    resolutionState: "resolved",
    routeStatus: "open",
    holderEligibility: "any-holder",
    capacityConfidence: "live-direct",
    capacitySemantics: "immediate-bounded",
    feeConfidence: "fixed",
    feeModelKind: "fixed-bps",
    modelConfidence: "high",
    immediateCapacityUsd: 10_000_000,
    immediateCapacityRatio: 0.25,
    feeBps: 0,
    queueEnabled: false,
    methodologyVersion: "4.3",
    updatedAt: 1_800_000_000,
  } as const;

  const nonResolvedStates = RedemptionResolutionStateSchema.options.filter((state) => state !== "resolved");

  it.each(nonResolvedStates)("requires an unavailable aggregate for %s routes", (resolutionState) => {
    for (const score of [0, 1, 80, 100]) {
      const result = RedemptionBackstopEntrySchema.safeParse({ ...resolvedEntry, resolutionState, score });
      expect(result.success).toBe(false);
      if (result.success) throw new Error("Expected non-resolved score to fail validation");
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual(["score"]);
    }
    expect(RedemptionBackstopEntrySchema.safeParse({ ...resolvedEntry, resolutionState, score: null }).success).toBe(true);
  });

  it("admits resolved positive, unavailable, observed-zero and immaterial scores", () => {
    expect(RedemptionBackstopEntrySchema.safeParse(resolvedEntry).success).toBe(true);
    expect(RedemptionBackstopEntrySchema.safeParse({ ...resolvedEntry, score: null }).success).toBe(true);
    for (const immediateCapacityUsd of [0, 9_999]) {
      expect(RedemptionBackstopEntrySchema.safeParse({
        ...resolvedEntry,
        score: 0,
        capacityScore: 0,
        immediateCapacityUsd,
        immediateCapacityRatio: 0,
      }).success).toBe(true);
    }
  });

  it("preserves inert historical effectiveExitScore without clearing current score coherence", () => {
    const historicEntry = { ...resolvedEntry, methodologyVersion: "4.2", effectiveExitScore: 42 };
    expect(RedemptionBackstopEntrySchema.parse(historicEntry).effectiveExitScore).toBe(42);
    const unavailable = { ...historicEntry, resolutionState: "missing-capacity", score: null };
    expect(RedemptionBackstopEntrySchema.parse(unavailable).effectiveExitScore).toBe(42);
    expect(RedemptionBackstopEntrySchema.safeParse({ ...unavailable, score: 80 }).success).toBe(false);
    expect(RedemptionBackstopDetailsSchema.parse({
      resolutionState: "missing-capacity",
      effectiveExitScore: 42,
    })).toMatchObject({ resolutionState: "missing-capacity", effectiveExitScore: 42 });
  });
});

describe("redemption backstop schema", () => {
  it("admits standalone observers without reserve configuration and binds the complete output set", () => {
    const base = {
      ...settlementReviewConfig("queued", undefined) as Record<string, unknown>,
      outputAssets: ["usdc-circle"],
      capacityModel: {
        kind: "executable-observer", observerId: "lido-earnusd-queue",
        capacityUse: "diagnostic-only", requiredOutputAssetKeys: ["usdc-circle"],
      },
    };
    expect(RedemptionBackstopConfigSchema.safeParse(base).success).toBe(true);
    for (const capacityModel of [
      { ...base.capacityModel, observerId: "unknown-observer" },
      { ...base.capacityModel, capacityUse: "full-supply" },
      { ...base.capacityModel, requiredOutputAssetKeys: [] },
      { ...base.capacityModel, requiredOutputAssetKeys: ["usdt-tether"] },
      { ...base.capacityModel, fallbackUsd: 100 },
    ]) {
      expect(RedemptionBackstopConfigSchema.safeParse({ ...base, capacityModel }).success).toBe(false);
    }
  });
  it("requires a dated, sourced exact-channel review for suspension without changing open or unknown admission", () => {
    const base = settlementReviewConfig("same-day", undefined) as Record<string, unknown>;
    const suspension = {
      routeId: "redemption:alpha:queue-redeem", channel: "Legacy issuer portal",
      suspendedAt: "2026-06-30", reviewedAt: "2026-07-01", reviewer: "reviewer",
      reason: "This portal ceased exchange operations; other channels are independent.",
      sources: [{ url: "https://example.com/notice", quote: "Exchanges suspended June 30." }],
    };
    expect(RedemptionBackstopConfigSchema.safeParse({ ...base, routeStatus: "suspended", routeSuspension: suspension }).success).toBe(true);
    for (const routeStatus of ["open", "unknown"]) {
      expect(RedemptionBackstopConfigSchema.safeParse({ ...base, routeStatus }).success).toBe(true);
      expect(RedemptionBackstopConfigSchema.safeParse({ ...base, routeStatus, routeSuspension: suspension }).success).toBe(false);
    }
    expect(RedemptionBackstopConfigSchema.safeParse({ ...base, routeStatus: "suspended" }).success).toBe(false);
    for (const overrides of [
      { sources: [] }, { reviewer: "" }, { reason: "" }, { reviewedAt: "2026-02-30" },
      { suspendedAt: "2026-07-02" }, { routeId: "" },
    ]) {
      expect(RedemptionBackstopConfigSchema.safeParse({
        ...base, routeStatus: "suspended", routeSuspension: { ...suspension, ...overrides },
      }).success).toBe(false);
    }
  });
  it.each([
    ["xaut-tether", 1, 430, 25, 0],
    ["paxg-paxos", 1, 430, 0, 0],
    ["kau-kinesis", 1 / 31.1034768, 100, 45, 100],
    ["kag-kinesis", 1, 200, 45, 100],
    ["ggbr-goldfish-gold", 0.001, 1000, 300, 0],
    ["pgold-pleasing", 1, 32.15, 50, 0],
    ["xaum-matrixdock", 1, 32.148, 25, 0],
    ["dgld-gold-token-sa", 1, 1 / 31.1034768, 0, 0],
    ["xagm-matrixdock", 0.998463014, 2100, 50, 0],
    ["cgo-comtech", 1 / 31.1034768, 1000, 0, 0],
    ["gldt-gold-dao", 0.01 / 31.1034768, 100, 0, 0],
  ] as const)("values %s only above its cited lot, with published fees and the unbounded tier", (id, ounces, minimum, bps, flatUsd) => {
    const config = RedemptionBackstopConfigSchema.parse(getRedemptionBackstopConfig(id));
    const terms = config.physicalCommodityDelivery!;
    const spot = 5000;
    const lotUsd = spot * ounces * minimum;
    expect(valuePhysicalCommodityDelivery(terms, spot, lotUsd - 0.01)?.unitValueUsd).toBe(0);
    const notional = lotUsd * 2;
    const value = valuePhysicalCommodityDelivery(terms, spot, notional)!;
    expect(value.expectedUnitValueUsd).toBeCloseTo(spot * ounces);
    expect(value.unitValueUsd).toBeCloseTo(spot * ounces * Math.max(0, 1 - bps / 10_000 - flatUsd / notional));
    expect(value.unboundedDeliveryCap).toBe(55);
    expect(terms.sameNotionalEligible).toBe(false);
    expect(computeRedemptionOutputAssetQuality(config.outputAssetType, terms.deliveryTermsUnbounded)).toBe(55);
  });
  it("allows a more conservative reviewed settlement without evidence", () => {
    expect(
      RedemptionBackstopConfigSchema.safeParse(
        settlementReviewConfig("same-day", { settlementModel: "days" }),
      ).success,
    ).toBe(true);
  });

  it("expires a favorable reviewed settlement while retaining conservative corrections", () => {
    const favorable = RedemptionBackstopConfigSchema.parse(
      settlementReviewConfig("days", {
        settlementModel: "atomic",
        settlementDelaySec: 0,
        reviewedAt: "2026-08-24",
        docs: [{ label: "Settlement SLA", url: "https://example.com/settlement", supports: ["settlement"] }],
      }),
    );
    expect(resolveReviewedRedemptionSettlement(favorable, Date.UTC(2026, 7, 26) / 1_000)).toBe("atomic");
    expect(resolveReviewedRedemptionSettlement(favorable, Date.UTC(2027, 7, 26) / 1_000)).toBe("days");

    const conservative = RedemptionBackstopConfigSchema.parse(
      settlementReviewConfig("same-day", { settlementModel: "queued" }),
    );
    expect(resolveReviewedRedemptionSettlement(conservative, Date.UTC(2035, 0, 1) / 1_000)).toBe("queued");
  });

  it("requires route-specific evidence before reserve sync can assert full-supply eventual capacity", () => {
    const base = {
      routeFamily: "stablecoin-redeem",
      accessModel: "permissionless-onchain",
      settlementModel: "atomic",
      executionModel: "deterministic-onchain",
      outputAssetType: "stable-single",
      capacityModel: { kind: "reserve-sync-metadata", eventualCapacityModel: "supply-full" },
      costModel: { kind: "fee-bps", feeBps: 0 },
    } as const;
    const valid = {
      ...base,
      reviewedAt: "2026-07-29",
      docs: [{ label: "Route terms", url: "https://example.com/terms", supports: ["capacity"] }],
    };
    expect(RedemptionBackstopConfigSchema.safeParse(valid).success).toBe(true);
    for (const override of [
      { reviewedAt: undefined },
      { docs: [{ label: "Fee terms", url: "https://example.com/fees", supports: ["fees"] }] },
    ]) {
      const result = RedemptionBackstopConfigSchema.safeParse({ ...valid, ...override });
      expect(result.success).toBe(false);
      if (result.success) throw new Error("Expected missing capacity evidence to fail validation");
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual(["capacityModel", "eventualCapacityModel"]);
    }
  });

  it("requires each prerequisite of a faster reviewed settlement SLA independently", () => {
    const terms = {
      settlementModel: "same-day",
      settlementDelaySec: 86_400,
      reviewedAt: "2026-07-29",
      docs: [{ label: "Settlement SLA", url: "https://example.com/settlement", supports: ["settlement"] }],
    };
    expect(RedemptionBackstopConfigSchema.safeParse(settlementReviewConfig("days", terms)).success).toBe(true);
    for (const field of ["settlementDelaySec", "reviewedAt", "docs"] as const) {
      const result = RedemptionBackstopConfigSchema.safeParse(
        settlementReviewConfig("days", { ...terms, [field]: undefined }),
      );
      expect(result.success, field).toBe(false);
      if (result.success) throw new Error("Expected missing SLA evidence to fail validation");
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual(["v9RouteReviewTerms", "settlementModel"]);
    }
  });

  it("rejects an uncited explicit reviewed settlement SLA", () => {
    const result = RedemptionBackstopConfigSchema.safeParse(
      settlementReviewConfig("days", {
        settlementModel: "days",
        settlementDelaySec: 2 * 86_400,
      }),
    );

    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected uncited reviewed settlement SLA to fail validation");
    expect(result.error.issues.map((issue) => issue.path)).toContainEqual(["v9RouteReviewTerms", "settlementDelaySec"]);
  });

  it("admits an unchanged reviewed settlement with an explicit cited SLA", () => {
    expect(
      RedemptionBackstopConfigSchema.safeParse(
        settlementReviewConfig("days", {
          settlementModel: "days",
          settlementDelaySec: 2 * 86_400,
          reviewedAt: "2026-07-29",
          docs: [
            {
              label: "Issuer redemption terms",
              url: "https://example.com/redemption-terms",
              supports: ["settlement"],
            },
          ],
        }),
      ).success,
    ).toBe(true);
  });

  it("rejects route-only scalar and faster-model claims while preserving explicit missing-settlement diagnostics", () => {
    for (const settlementModel of ["days", "same-day"] as const) {
      const terms = {
        settlementModel,
        settlementDelaySec: 86_400,
        reviewedAt: "2026-07-29",
        docs: [{ label: "Route terms", url: "https://example.com/terms", supports: ["route"] }],
      };
      expect(RedemptionBackstopConfigSchema.safeParse(settlementReviewConfig("days", terms)).success).toBe(false);
      expect(RedemptionBackstopConfigSchema.safeParse(settlementReviewConfig("days", {
        ...terms,
        docs: [{ label: "Completed payout", url: "https://example.com/payout", supports: ["settlement"] }],
      })).success).toBe(true);
      const diagnosticTerms = {
        ...terms,
        scoringDisposition: "bounded-terms-gap",
        missingScoringFields: ["settlement"],
        rationale: "The stated processing time is not a completed-payout guarantee.",
      };
      expect(RedemptionBackstopConfigSchema.safeParse(settlementReviewConfig("days", diagnosticTerms)).success).toBe(true);
      expect(RedemptionBackstopConfigSchema.safeParse(settlementReviewConfig("days", {
        ...diagnosticTerms, missingScoringFields: ["cost"],
      })).success).toBe(false);
    }
  });

  it("admits fee floors as diagnostics without inventing an authored ceiling", () => {
    for (const floor of [{ feeBpsMin: 25 }, { minFeeUsd: 100 }]) {
      const parsed = RedemptionBackstopConfigSchema.parse({
        ...(settlementReviewConfig("days", undefined) as Record<string, unknown>),
        costModel: { kind: "dynamic-or-unclear", ...floor },
      });
      expect(parsed.costModel.feeBpsMax).toBeUndefined();
    }
  });

  it("enforces numeric and calendar boundaries independently of the catalog", () => {
    const base = RedemptionBackstopConfigSchema.parse(settlementReviewConfig("days", undefined));
    const cases = [
      [{ costModel: { kind: "fee-bps", feeBps: 0 } }, { costModel: { kind: "fee-bps", feeBps: -1 } }, ["costModel", "feeBps"]],
      [{ capacityModel: { kind: "supply-ratio", ratio: 1 } }, { capacityModel: { kind: "supply-ratio", ratio: 0 } }, ["capacityModel", "ratio"]],
      [{ capacityModel: { kind: "supply-ratio", ratio: 0.1 } }, { capacityModel: { kind: "supply-ratio", ratio: 1.01 } }, ["capacityModel", "ratio"]],
      [{ capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 1 } }, { capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0 } }, ["capacityModel", "fallbackRatio"]],
      [{ capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.1 } }, { capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 1.01 } }, ["capacityModel", "fallbackRatio"]],
      [{ totalScoreCap: 100 }, { totalScoreCap: 0 }, ["totalScoreCap"]],
      [{ totalScoreCap: 1 }, { totalScoreCap: 101 }, ["totalScoreCap"]],
      [{ reviewedAt: "2024-02-29" }, { reviewedAt: "2023-02-29" }, ["reviewedAt"]],
    ] as const;
    for (const [valid, invalid, path] of cases) {
      expect(RedemptionBackstopConfigSchema.safeParse({ ...base, ...valid }).success).toBe(true);
      const result = RedemptionBackstopConfigSchema.safeParse({ ...base, ...invalid });
      expect(result.success).toBe(false);
      if (result.success) throw new Error("Expected invalid boundary to fail validation");
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual(path);
    }
  });

  it("rejects incompatible route access and settlement while admitting neighboring models", () => {
    const base = RedemptionBackstopConfigSchema.parse(settlementReviewConfig("days", undefined));
    const cases = [
      [{ routeFamily: "offchain-issuer", accessModel: "issuer-api" }, { accessModel: "whitelisted-onchain" }, ["accessModel"]],
      [{ routeFamily: "offchain-issuer", accessModel: "manual" }, { accessModel: "permissionless-onchain" }, ["accessModel"]],
      [{ routeFamily: "offchain-issuer" }, { settlementModel: "atomic" }, ["settlementModel"]],
      [{ routeFamily: "queue-redeem" }, { settlementModel: "immediate" }, ["settlementModel"]],
      [{ routeFamily: "stablecoin-redeem", accessModel: "permissionless-onchain" }, { accessModel: "issuer-api" }, ["accessModel"]],
    ] as const;
    for (const [valid, invalid, path] of cases) {
      expect(RedemptionBackstopConfigSchema.safeParse({ ...base, ...valid }).success).toBe(true);
      const result = RedemptionBackstopConfigSchema.safeParse({ ...base, ...valid, ...invalid });
      expect(result.success).toBe(false);
      if (result.success) throw new Error("Expected incompatible route to fail validation");
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual(path);
    }
  });

  it("enforces MAX_REDEMPTION_OUTPUT_ASSETS on collateral outputAssets and unresolvedOutputAssetKeys", () => {
    const base = {
      ...(settlementReviewConfig("atomic", undefined) as Record<string, unknown>),
      routeFamily: "collateral-redeem", accessModel: "permissionless-onchain",
      executionModel: "deterministic-onchain", outputAssetType: "mixed-collateral",
    };
    const atCap = Array.from({ length: MAX_REDEMPTION_OUTPUT_ASSETS }, (_, i) => `asset:tok${i}`);
    const overCap = [...atCap, `asset:tok${MAX_REDEMPTION_OUTPUT_ASSETS}`];
    expect(MAX_REDEMPTION_OUTPUT_ASSETS).toBe(32);
    for (const field of ["outputAssets", "unresolvedOutputAssetKeys"] as const) {
      expect(RedemptionBackstopConfigSchema.safeParse({ ...base, [field]: atCap }).success).toBe(true);
      const over = RedemptionBackstopConfigSchema.safeParse({ ...base, [field]: overCap });
      expect(over.success).toBe(false);
      if (!over.success) {
        expect(over.error.issues).toContainEqual(expect.objectContaining({ code: "too_big", path: [field], maximum: MAX_REDEMPTION_OUTPUT_ASSETS }));
      }
    }
  });
});

describe("computeModeledExitSizeUsd", () => {
  it("returns null modeled exit size for missing, non-finite, or non-positive supply", () => {
    expect(computeModeledExitSizeUsd(null)).toBeNull();
    expect(computeModeledExitSizeUsd(0)).toBeNull();
    expect(computeModeledExitSizeUsd(-1)).toBeNull();
    expect(computeModeledExitSizeUsd(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("computeCapacityScore", () => {
  it("returns null when both inputs are null", () => {
    const result = computeCapacityScore({ immediateCapacityUsd: null, immediateCapacityRatio: null });
    expect(result.score).toBeNull();
    expect(result.coverageRatioScore).toBeNull();
    expect(result.absoluteCapacityScore).toBeNull();
  });

  it.each([[0, 0], [0.01, 20], [0.05, 40], [0.1, 60], [0.25, 80], [0.5, 100]])(
    "scores coverage ratio %s as %s",
    (immediateCapacityRatio, expected) => {
      expect(computeCapacityScore({ immediateCapacityUsd: null, immediateCapacityRatio }).coverageRatioScore).toBe(expected);
    },
  );

  it("interpolates between breakpoints", () => {
    // ratio=0.075 → between 0.05(40) and 0.10(60), midpoint = 50
    const mid = computeCapacityScore({ immediateCapacityUsd: null, immediateCapacityRatio: 0.075 });
    expect(mid.coverageRatioScore).toBe(50);
  });

  it.each([
    [250_000_000, 0, 40],
    [0, 0.5, 60],
    [1_000_000, 0.25, 64],
  ])("blends USD %s and ratio %s into %s", (immediateCapacityUsd, immediateCapacityRatio, expected) => {
    expect(computeCapacityScore({ immediateCapacityUsd, immediateCapacityRatio }).score).toBe(expected);
  });

  it("uses available score when only one dimension exists", () => {
    // Only ratio: coverage=score, absolute=score (fallback), blend = score
    const ratioOnly = computeCapacityScore({ immediateCapacityUsd: null, immediateCapacityRatio: 0.25 });
    expect(ratioOnly.score).toBe(80); // 80*0.6 + 80*0.4 = 80
    expect(ratioOnly.absoluteCapacityScore).toBeNull();
  });

  it("clamps ratio > 1 to the top breakpoint", () => {
    const result = computeCapacityScore({ immediateCapacityUsd: null, immediateCapacityRatio: 2 });
    expect(result.coverageRatioScore).toBe(100);
  });

  it("returns null for negative ratio", () => {
    const result = computeCapacityScore({ immediateCapacityUsd: null, immediateCapacityRatio: -0.1 });
    expect(result.coverageRatioScore).toBeNull();
    expect(result.score).toBeNull();
  });

  it("returns null for negative USD", () => {
    const result = computeCapacityScore({ immediateCapacityUsd: -1000, immediateCapacityRatio: null });
    expect(result.absoluteCapacityScore).toBeNull();
    expect(result.score).toBeNull();
  });

  it("returns null for non-finite inputs", () => {
    const nan = computeCapacityScore({ immediateCapacityUsd: NaN, immediateCapacityRatio: null });
    expect(nan.score).toBeNull();
    const inf = computeCapacityScore({ immediateCapacityUsd: Infinity, immediateCapacityRatio: null });
    expect(inf.score).toBeNull();
  });

  it.each([[100_000, 20], [1_000_000, 40], [10_000_000, 60], [50_000_000, 80], [250_000_000, 100]])(
    "scores absolute capacity %s as %s",
    (immediateCapacityUsd, expected) => {
      expect(computeCapacityScore({ immediateCapacityUsd, immediateCapacityRatio: null }).absoluteCapacityScore).toBe(expected);
    },
  );

  it("handles USD beyond top breakpoint without overflow", () => {
    const huge = computeCapacityScore({ immediateCapacityUsd: 1_000_000_000_000, immediateCapacityRatio: null });
    expect(huge.absoluteCapacityScore).toBe(100);
  });

  it("uses tier-floor scoring for fixed USD capacity when supply is missing", () => {
    const result = computeCapacityScore({
      immediateCapacityUsd: 5_000_000,
      immediateCapacityRatio: null,
      absoluteOnlyMode: "tier-floor",
    });
    expect(result.absoluteCapacityScore).toBe(40);
    expect(result.score).toBe(40);
  });
});

describe("applyCapacityConstraintScoreEffects", () => {
  it("does not penalize missing optional telemetry", () => {
    expect(
      applyCapacityConstraintScoreEffects({
        capacityScore: 80,
        scoringCapacityUsd: 10_000_000,
      }),
    ).toEqual({ score: 80, capsApplied: [] });
  });

  it("penalizes adverse live queue, delay, minimum size, and eligibility telemetry", () => {
    const result = applyCapacityConstraintScoreEffects({
      capacityScore: 80,
      scoringCapacityUsd: 10_000_000,
      settlementDelaySec: 172_800,
      queueDepthUsd: 12_000_000,
      minRedeemUsd: 100_000,
      liveHolderEligibility: "whitelisted-primary",
    });

    // 80 × .75 × .65 × .9 × .85 = 29.835, rounded only at the end.
    expect(result.score).toBe(30);
    expect(result.capsApplied).toEqual([
      "settlement-delay-penalty",
      "queue-depth-penalty",
      "minimum-size-penalty",
      "live-holder-eligibility-penalty",
    ]);
  });

  it.each([
    [3_600, 100, []],
    [3_601, 90, ["settlement-delay-penalty"]],
    [86_401, 75, ["settlement-delay-penalty"]],
    [604_801, 60, ["settlement-delay-penalty"]],
  ])("applies delay %s at its band", (settlementDelaySec, score, capsApplied) => {
    expect(applyCapacityConstraintScoreEffects({
      capacityScore: 100, scoringCapacityUsd: 10_000_000, settlementDelaySec,
    })).toEqual({ score, capsApplied });
  });

  it.each([
    [9_999, 100, []],
    [10_000, 90, ["minimum-size-penalty"]],
    [1_000_000, 75, ["minimum-size-penalty"]],
  ])("applies minimum %s at its band", (minRedeemUsd, score, capsApplied) => {
    expect(applyCapacityConstraintScoreEffects({
      capacityScore: 100, scoringCapacityUsd: 10_000_000, minRedeemUsd,
    })).toEqual({ score, capsApplied });
  });

  it("applies queue depth independently of other telemetry", () => {
    expect(applyCapacityConstraintScoreEffects({
      capacityScore: 80, scoringCapacityUsd: 10_000_000, queueDepthUsd: 12_000_000,
    })).toEqual({ score: 52, capsApplied: ["queue-depth-penalty"] });
  });

  it("applies holder eligibility independently of other telemetry", () => {
    expect(applyCapacityConstraintScoreEffects({
      capacityScore: 80, scoringCapacityUsd: 10_000_000, liveHolderEligibility: "whitelisted-primary",
    })).toEqual({ score: 68, capsApplied: ["live-holder-eligibility-penalty"] });
  });

  it.each([null, 0])("does not divide queue depth by capacity %s", (scoringCapacityUsd) => {
    expect(applyCapacityConstraintScoreEffects({
      capacityScore: 80, scoringCapacityUsd, queueDepthUsd: 12_000_000,
    })).toEqual({ score: 80, capsApplied: [] });
  });

  it("preserves an unrated capacity under adverse telemetry", () => {
    expect(applyCapacityConstraintScoreEffects({
      capacityScore: null, scoringCapacityUsd: 10_000_000,
      settlementDelaySec: 172_800, queueDepthUsd: 12_000_000,
      minRedeemUsd: 100_000, liveHolderEligibility: "whitelisted-primary",
    })).toEqual({ score: null, capsApplied: [] });
  });
});

describe("computeRedemptionBackstopScore", () => {
  const fullComponentScores = {
    accessScore: 100, settlementScore: 100, executionCertaintyScore: 100,
    outputAssetQualityScore: 100, costScore: 100,
  };

  it("returns null when capacity is null", () => {
    const result = computeRedemptionBackstopScore({
      routeFamily: "stablecoin-redeem",
      accessScore: 100,
      settlementScore: 100,
      executionCertaintyScore: 100,
      capacityScore: null,
      executableCapacityUsd: 1_000_000,
      outputAssetQualityScore: 100,
      costScore: 100,
    });
    expect(result.score).toBeNull();
    expect(result.capsApplied).toEqual([]);
  });

  it.each([null, undefined, NaN, Infinity, -Infinity, -1])(
    "does not score unavailable or invalid executable capacity %s",
    (executableCapacityUsd) => {
      // Exercise untyped/old runtime callers as well as the required typed input.
      const args = {
        routeFamily: "stablecoin-redeem" as const,
        ...fullComponentScores, capacityScore: 100,
      };
      const result = executableCapacityUsd === undefined
        ? computeRedemptionBackstopScore(args as Parameters<typeof computeRedemptionBackstopScore>[0])
        : computeRedemptionBackstopScore({ ...args, executableCapacityUsd });
      expect(result).toEqual({ score: null, capsApplied: [] });
    },
  );

  it.each([
    ["access", 20],
    ["settlement", 15],
    ["executionCertainty", 15],
    ["capacity", 25],
    ["outputAssetQuality", 15],
    ["cost", 10],
  ] as const)("weights %s independently", (component, expected) => {
    expect(composeExitComponentScore({
      access: 0, settlement: 0, executionCertainty: 0,
      capacity: 0, outputAssetQuality: 0, cost: 0,
      [component]: 100,
    }, REDEMPTION_BACKSTOP_COMPONENT_WEIGHTS)).toBe(expected);
  });

  it.each([
    ["floors a measured zero-capacity route at zero", 0, 0, "zero-executable-capacity"],
    ["floors capacity below both shared materiality bands at zero", 10, 9_999, "immaterial-executable-capacity"],
  ])("%s", (_name, capacityScore, executableCapacityUsd, cap) => {
    const result = computeRedemptionBackstopScore({
      routeFamily: "stablecoin-redeem", ...fullComponentScores, capacityScore,
      executableCapacityUsd, modeledExitSizeUsd: 1_000_000,
    });
    expect(result).toEqual({ score: 0, capsApplied: [cap] });
  });

  it("admits capacity reaching the shared relative materiality band", () => {
    const result = computeRedemptionBackstopScore({
      routeFamily: "stablecoin-redeem",
      ...fullComponentScores, capacityScore: 20,
      executableCapacityUsd: 10_000,
      modeledExitSizeUsd: 1_000_000,
    });
    expect(result.score).toBeGreaterThan(0);
    expect(result.capsApplied).not.toContain("immaterial-executable-capacity");
  });

  it("uses the absolute materiality band when supply cannot define a modeled request", () => {
    const below = computeRedemptionBackstopScore({
      routeFamily: "stablecoin-redeem",
      ...fullComponentScores, capacityScore: 10,
      executableCapacityUsd: 99_999,
      modeledExitSizeUsd: null,
    });
    const atFloor = computeRedemptionBackstopScore({
      routeFamily: "stablecoin-redeem",
      ...fullComponentScores, capacityScore: 20,
      executableCapacityUsd: 100_000,
      modeledExitSizeUsd: null,
    });
    expect(below).toEqual({ score: 0, capsApplied: ["immaterial-executable-capacity"] });
    expect(atFloor.score).toBeGreaterThan(0);
  });

  it("does not apply caps when score is below threshold", () => {
    const result = computeRedemptionBackstopScore({
      routeFamily: "queue-redeem",
      accessScore: 10,
      settlementScore: 20,
      executionCertaintyScore: 30,
      capacityScore: 40,
      outputAssetQualityScore: 50,
      costScore: 60,
      executableCapacityUsd: 1_000_000,
    });
    expect(result.score).toBe(33);
    expect(result.capsApplied).toEqual([]);
  });

  it("does not apply route cap to uncapped families", () => {
    const families = ["stablecoin-redeem", "basket-redeem", "collateral-redeem", "psm-swap"] as const;
    for (const routeFamily of families) {
      const result = computeRedemptionBackstopScore({
        routeFamily,
        ...fullComponentScores, capacityScore: 100,
        executableCapacityUsd: 1_000_000,
      });
      expect(result.capsApplied).toEqual([]);
    }
  });

  it.each([
    ["queue-redeem", 70, 70, []],
    ["queue-redeem", 71, 70, ["queue-route-cap"]],
    ["offchain-issuer", 65, 65, []],
    ["offchain-issuer", 66, 65, ["offchain-route-cap"]],
  ] as const)("caps %s at input %s", (routeFamily, input, score, capsApplied) => {
    expect(computeRedemptionBackstopScore({
      routeFamily,
      accessScore: input, settlementScore: input, executionCertaintyScore: input,
      capacityScore: input, outputAssetQualityScore: input, costScore: input,
      executableCapacityUsd: 1_000_000,
    })).toEqual({ score, capsApplied });
  });

  it.each([
    [50, 1_000_000, 50, ["queue-route-cap", "config-cap"]],
    [90, 1_000_000, 70, ["queue-route-cap"]],
    [50, 0, 0, ["zero-executable-capacity"]],
  ])("resolves config cap %s with executable capacity %s", (totalScoreCap, executableCapacityUsd, score, capsApplied) => {
    expect(computeRedemptionBackstopScore({
      routeFamily: "queue-redeem",
      accessScore: 100, settlementScore: 100, executionCertaintyScore: 100,
      capacityScore: 100, outputAssetQualityScore: 100, costScore: 100,
      totalScoreCap, executableCapacityUsd,
    })).toEqual({ score, capsApplied });
  });
});

describe("isStrongLiveDirectRoute", () => {
  const strongInput = {
    capacityConfidence: "live-direct" as const,
    capacityKind: "live-direct" as const,
    sourceMode: "dynamic" as const,
    accessModel: "permissionless-onchain" as const,
    settlementModel: "atomic" as const,
  };

  it("returns true for live-direct dynamic permissionless atomic", () => {
    expect(isStrongLiveDirectRoute(strongInput)).toBe(true);
  });

  it("returns true for live-direct dynamic permissionless immediate", () => {
    expect(isStrongLiveDirectRoute({ ...strongInput, settlementModel: "immediate" })).toBe(true);
  });

  it("returns true for explicit bounded live-direct capacity kind", () => {
    expect(isStrongLiveDirectRoute({ ...strongInput, capacityKind: "live-direct-bounded" })).toBe(true);
  });

  it.each([
    { capacityKind: undefined },
    { capacityKind: "live-proxy-validated" },
    { capacityKind: "live-queue" },
    { capacityConfidence: "live-proxy" },
    { capacityConfidence: "documented-bound" },
    { capacityConfidence: "heuristic" },
    { capacityConfidence: "dynamic" },
    { sourceMode: "estimated" },
    { sourceMode: "static" },
    { accessModel: "whitelisted-onchain" },
    { accessModel: "issuer-api" },
    { accessModel: "manual" },
    { settlementModel: "same-day" },
    { settlementModel: "queued" },
    { settlementModel: "days" },
  ] as const)("rejects independently adverse route evidence %j", (override) => {
    expect(isStrongLiveDirectRoute({ ...strongInput, ...override })).toBe(false);
  });
});
