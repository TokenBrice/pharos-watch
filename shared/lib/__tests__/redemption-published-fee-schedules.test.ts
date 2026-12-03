import { describe, expect, it } from "vitest";
import { RedemptionBackstopConfigSchema } from "../redemption-backstop-configs/schema";
import {
  cloneRedemptionBackstopConfig,
  resolveV9RedemptionRouteCostBpsAtNotional,
  resolveRedemptionCostBpsAtNotional,
} from "../redemption-backstop-configs/shared";
import { getRedemptionBackstopConfig, type RedemptionCostModel } from "../redemption-backstops";
import { V9_REVIEW_EVIDENCE_MAX_AGE_SEC } from "../safety-score-v9/evidence";
import { type RedemptionFiatReferenceContext, resolveRedemptionFiatReference } from "../redemption-fiat-reference";

const clockSec = Date.parse("2026-07-02T00:00:00Z") / 1000;
const context: RedemptionFiatReferenceContext = { clockSec, pegDataById: {
  idr: { pegCurrency: "IDR", pegReference: { valueUsd: 0.0000625, source: "fx", contributorCount: 0, asOf: clockSec - 60 } },
} };
const schedule = {
  reviewedAt: "2026-07-01", reviewer: "Published fee regression fixture",
  docs: [{ label: "Binding fee terms", url: "https://example.com/terms", supports: ["fees" as const] }],
  rationale: "The complete published route schedule binds its maximum percentage and native-currency flat charge.",
};
function config() {
  return { ...getRedemptionBackstopConfig("usdc-circle")!,
    costModel: { kind: "dynamic-or-unclear" as const, confidence: "formula" as const },
    v9RouteCostTerms: { feeBpsMax: 50, publishedFeeSchedule: schedule,
      feeComponents: [{ currency: "IDR", terms: { flatAmount: 6500 } }] },
  };
}

describe("published conservative redemption fee bounds", () => {
  it("evaluates the complete flat-plus-bps schedule at the request with admitted FX", () => {
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config(), 10_000, 0, context)).toBeCloseTo(50.40625);
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config(), 100_000, 0, context)).toBeCloseTo(50.040625);
  });
  it("evaluates native IDRX tiers and CHF flat terms at the exact request without assuming dollar parity", () => {
    const idrx = { ...config(), v9RouteCostTerms: { feeBpsMax: 0, publishedFeeSchedule: schedule,
      feeComponents: [{ currency: "IDR", tiers: [
        { upToNotional: 250_000_000, terms: { flatAmount: 5000 } },
        { terms: { flatAmount: 35000 } },
      ] }] } };
    expect(resolveV9RedemptionRouteCostBpsAtNotional(idrx, 15_000, null, context)).toBeCloseTo(0.2083333333);
    expect(resolveV9RedemptionRouteCostBpsAtNotional(idrx, 15_625, null, context)).toBeCloseTo(1.4);
    const chfContext: RedemptionFiatReferenceContext = { clockSec, pegDataById: {
      chf: { pegCurrency: "CHF", pegReference: { valueUsd: 1.2, source: "fx", contributorCount: 0, asOf: clockSec - 60 } },
    } };
    const vchf = { ...config(), v9RouteCostTerms: { feeBpsMax: 0, publishedFeeSchedule: schedule,
      feeComponents: [{ currency: "CHF", terms: { flatAmount: 30 } }] } };
    expect(resolveV9RedemptionRouteCostBpsAtNotional(vchf, 100_000, null, chfContext)).toBeCloseTo(3.6);
    expect(resolveV9RedemptionRouteCostBpsAtNotional(vchf, 100_000, null, { clockSec, pegDataById: {} })).toBeNull();
  });
  it.each(["idrx-idrx", "idrt-rupiah-token", "vchf-vnx"])("keeps %s partial published components unavailable as an all-in bound", (assetId) => {
    expect(resolveV9RedemptionRouteCostBpsAtNotional(getRedemptionBackstopConfig(assetId)!, 100_000, null, context)).toBeNull();
  });
  it("does not substitute an observed lower fee for a published conservative maximum", () => {
    const bound = { ...config(), v9RouteCostTerms: { feeBpsMax: 1000, publishedFeeSchedule: schedule } };
    expect(resolveV9RedemptionRouteCostBpsAtNotional(bound, 1_000_000, 0, context)).toBe(1000);
  });
  it.each([clockSec - 1, clockSec + V9_REVIEW_EVIDENCE_MAX_AGE_SEC])("does not revive an unadmitted or expired schedule at %s", (clock) => {
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config(), 10_000, 0, { ...context, clockSec: clock })).toBeNull();
  });
  it("fails closed with missing or stale FX even when captured telemetry claims zero", () => {
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config(), 10_000, 0, { clockSec, pegDataById: {} })).toBeNull();
    expect(resolveV9RedemptionRouteCostBpsAtNotional(config(), 10_000, 0, { ...context, clockSec: clockSec + 86_401 })).toBeNull();
  });
  it("requires an explicit ceiling and fee-scoped sources, never a partial tariff", () => {
    expect(RedemptionBackstopConfigSchema.safeParse(config()).success).toBe(true);
    expect(RedemptionBackstopConfigSchema.safeParse({ ...config(), v9RouteCostTerms: { publishedFeeSchedule: schedule } }).success).toBe(false);
    expect(RedemptionBackstopConfigSchema.safeParse({ ...config(), v9RouteCostTerms: { feeBpsMax: 50,
      publishedFeeSchedule: { ...schedule, docs: [{ ...schedule.docs[0]!, supports: ["route"] }] } } }).success).toBe(false);
  });
  it("deep-clones schedule provenance and source support arrays", () => {
    const original = config();
    const cloned = cloneRedemptionBackstopConfig(original);
    cloned.v9RouteCostTerms!.publishedFeeSchedule!.docs[0]!.supports!.push("route");
    expect(original.v9RouteCostTerms.publishedFeeSchedule.docs[0]!.supports).toEqual(["fees"]);
  });
});

const feeClockSec = 1_791_539_240;
const references: RedemptionFiatReferenceContext = { clockSec: feeClockSec, pegDataById: {
  idr: { pegCurrency: "IDR", pegReference: { valueUsd: 0.0000625, source: "fx", contributorCount: 0, asOf: feeClockSec - 60 } },
  chf: { pegCurrency: "CHF", pegReference: { valueUsd: 1.25, source: "fx", contributorCount: 0, asOf: feeClockSec - 60 } },
  jpy: { pegCurrency: "JPY", pegReference: { valueUsd: 0.00625, source: "fx", contributorCount: 0, asOf: feeClockSec - 60 } },
} };

describe("captured local-fiat redemption fees", () => {
  it.each([["CHF", 30, 37.5], ["JPY", 3000, 18.75]])(
    "converts %s flat charges without treating native amounts as dollars", (currency, flatAmount, feeUsd) => {
      const cost = resolveRedemptionCostBpsAtNotional({ kind: "fee-bps", feeBps: 50,
        feeComponents: [{ currency, terms: { flatAmount } }] }, 10_000, null, references);
      expect(cost).toBeCloseTo(50 + feeUsd);
    });

  it("selects native-notional tiers with an exclusive upper boundary", () => {
    const model: RedemptionCostModel = { kind: "fee-bps", feeBps: 0, feeComponents: [{ currency: "IDR", tiers: [
      { upToNotional: 250_000_000, terms: { flatAmount: 5000 } }, { terms: { flatAmount: 35000 } },
    ] }] };
    expect(resolveRedemptionCostBpsAtNotional(model, 15_624, null, references)).toBeCloseTo(0.3125 / 15_624 * 10_000);
    expect(resolveRedemptionCostBpsAtNotional(model, 15_625, null, references)).toBe(1.4);
  });

  it("applies percentage minimum and maximum in the declared currency", () => {
    const usd: RedemptionCostModel = { kind: "dynamic-or-unclear", confidence: "formula", feeBpsMax: 0, feeComponents: [
      { currency: "USD", terms: { feeBps: 10, minAmount: 50, maxAmount: 5000 } },
    ] };
    expect(resolveRedemptionCostBpsAtNotional(usd, 10_000)).toBe(50);
    expect(resolveRedemptionCostBpsAtNotional(usd, 1_000_000)).toBe(10);
    expect(resolveRedemptionCostBpsAtNotional(usd, 10_000_000)).toBe(5);
    expect(resolveRedemptionCostBpsAtNotional({ ...usd, feeComponents: [
      { currency: "CHF", terms: { feeBps: 10, minAmount: 50, maxAmount: 5000 } },
    ] }, 10_000, null, references)).toBe(62.5);
  });

  it("does not let a known component erase the unbounded remainder of a formula", () => {
    expect(resolveRedemptionCostBpsAtNotional({ kind: "dynamic-or-unclear", confidence: "formula",
      feeComponents: [{ currency: "CHF", terms: { flatAmount: 300 } }] }, 10_000, null, references)).toBeNull();
  });

  it.each([undefined,
    { ...references, clockSec: feeClockSec - 61 },
    { clockSec: feeClockSec, pegDataById: { chf: { ...references.pegDataById.chf!, pegReferenceUnavailable: true } } },
    { clockSec: feeClockSec, pegDataById: { chf: { pegCurrency: "CHF", pegReference: { valueUsd: 1.25,
      source: "fallback" as const, contributorCount: 0, asOf: feeClockSec } } } },
  ])("fails closed for absent, stale, future, unadmitted or static FX", (context) => {
    expect(resolveRedemptionCostBpsAtNotional({ kind: "fee-bps", feeBps: 0,
      feeComponents: [{ currency: "CHF", terms: { flatAmount: 30 } }] }, 10_000, 0, context)).toBeNull();
  });

  it("rejects equal-clock conflicting references", () => {
    expect(resolveRedemptionFiatReference("CHF", { ...references, pegDataById: {
      ...references.pegDataById, conflicting: { pegCurrency: "CHF", pegReference: {
        ...references.pegDataById.chf!.pegReference!, valueUsd: 1.26,
      } },
    } })).toBeNull();
  });

  it("validates complete increasing tiers, percentage/flat terms and caps", () => {
    const config = getRedemptionBackstopConfig("usdc-circle")!;
    const parse = (feeComponents: unknown) => RedemptionBackstopConfigSchema.safeParse({ ...config,
      costModel: { kind: "fee-bps", feeBps: 0, feeComponents } }).success;
    expect(parse([{ currency: "CHF", terms: { feeBps: 10, minAmount: 50, maxAmount: 5000 } }])).toBe(true);
    expect(parse([{ currency: "CHF", terms: {} }])).toBe(false);
    expect(parse([{ currency: "CHF", terms: { flatAmount: 1, minAmount: 5, maxAmount: 2 } }])).toBe(false);
    expect(parse([{ currency: "IDR", tiers: [{ upToNotional: 10, terms: { flatAmount: 1 } }] }])).toBe(false);
    expect(parse([{ currency: "IDR", tiers: [{ upToNotional: 10, terms: { flatAmount: 1 } },
      { upToNotional: 5, terms: { flatAmount: 2 } }, { terms: { flatAmount: 3 } }] }])).toBe(false);
  });

  it("deep-clones component and tier terms", () => {
    const component = { currency: "IDR", tiers: [{ upToNotional: 10, terms: { flatAmount: 1 } },
      { terms: { flatAmount: 2 } }] };
    const config = { ...getRedemptionBackstopConfig("usdc-circle")!,
      costModel: { kind: "fee-bps" as const, feeBps: 0, feeComponents: [component] },
      v9RouteCostTerms: { feeComponents: [component] } };
    const cloned = cloneRedemptionBackstopConfig(config);
    cloned.costModel.feeComponents![0]!.tiers![0]!.terms.flatAmount = 99;
    cloned.v9RouteCostTerms!.feeComponents![0]!.tiers![1]!.terms.flatAmount = 99;
    expect(component.tiers.map((tier) => tier.terms.flatAmount)).toEqual([1, 2]);
  });

});
