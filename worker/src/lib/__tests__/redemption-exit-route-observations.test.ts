import { describe, expect, it } from "vitest";
import { getConfiguredRedemptionBackstopIds, getRedemptionBackstopConfig, type RedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { FROZEN_SNAPSHOTS_BY_ID } from "@shared/lib/stablecoins/frozen-snapshots";
import { RedemptionBackstopEntrySchema, type RedemptionBackstopEntry, type RedemptionCapacityProfile } from "@shared/types/redemption";
import { EXIT_ROUTE_OUTPUT_VALUATION_TIMESTAMP_TOLERANCE_SEC, ExitRouteObservationSchema } from "@shared/types/exit-route";
import { LiveReserveRedemptionOutputValuationSchema } from "@shared/types/live-reserves";
import { mockD1Strict } from "@shared/test-utils/mock-d1";
import {
  buildRedemptionExitRouteObservation,
  buildPhysicalToUsdExitObservation,
  deriveSupplyModelExitRouteObservation,
  usesPrimaryRedemptionReviewTerms,
  UNPROVEN_ATOMIC_SUPPLY_ROUTES,
} from "../redemption-exit-route-observations";
import { makeSupplyFullRedemption } from "./redemption-backstops-store.test-support";
import { buildRedemptionBackstopEntry } from "../redemption-backstop/sources";
import { liveSnapshot } from "./redemption-backstop-sources.test-support";

it("limits unproven atomic exceptions to full-supply atomic routes", () => {
  for (const id of UNPROVEN_ATOMIC_SUPPLY_ROUTES) {
    const route = getRedemptionBackstopConfig(id);
    // WEUSD's verified capacity is now a fixed cap; retained supply-full rows still need the exception.
    const kind = id === "weusd-picwe" ? "fixed-usd" : "supply-full";
    expect(route, id).toMatchObject({ settlementModel: "atomic", capacityModel: { kind } });
    expect(route?.v9RouteReviewTerms?.settlementModel ?? route?.settlementModel, id).toBe("atomic");
  }
});

function trackedOutput(trackedAssetIds: string[]) {
  return { kind: "tracked-stablecoin" as const, trackedAssetIds };
}

const config: RedemptionBackstopConfig = {
  routeFamily: "offchain-issuer",
  accessModel: "issuer-api",
  settlementModel: "immediate",
  executionModel: "rules-based-nav",
  outputAssetType: "nav",
  capacityModel: { kind: "fixed-usd", amountUsd: 10_000_000, confidence: "documented-bound" },
  costModel: { kind: "fee-bps", feeBps: 25 },
  docs: [{ label: "Terms", url: "https://example.com/terms", supports: ["capacity", "fees", "settlement"] }],
  reviewedAt: "2026-07-01",
};

describe("physical-to-USD modelled capacity", () => {
  it("caps every grid point at the documented window throughput or one conservative minimum lot", () => {
    const clockSec = Date.UTC(2026, 9, 1, 12) / 1000;
    const physicalConfig = structuredClone(getRedemptionBackstopConfig("paxg-paxos")!);
    const terms = physicalConfig.physicalToUsd!;
    terms.reviewedAt = "2026-09-01";
    terms.reviewExpiresAt = "2027-01-01";
    terms.fees = { issuerFeeBps: 0, issuerFixedUsd: 0, deliveryUsdPerLot: 0, insuranceBps: 0, assayUsdPerLot: 0, taxBps: 0, conversionBps: 0 };
    terms.settlementLegs = [{ leg: "issuer-release", maximumBusinessDays: 1 }];
    delete terms.throughput;
    const input = { assetId: "paxg-paxos", config: physicalConfig, supplyUsd: 500_000_000,
      reference: { usdPerTroyOunce: 1000, observedAtSec: clockSec }, clockSec, routeOpen: true };
    const undocumented = buildPhysicalToUsdExitObservation(input)!;
    expect(undocumented.capacityCurve?.map((point) => point.executableUsd)).toEqual([0, 350_000, 350_000, 350_000]);
    terms.throughput = { tokens: 700, periodSec: 15 * 86400,
      evidence: { url: "https://example.com/terms", quote: "At most 700 tokens of delivered fine metal per fifteen calendar days." } };
    const documented = buildPhysicalToUsdExitObservation(input)!;
    expect(documented.capacityCurve?.map((point) => point.executableUsd)).toEqual([0, 700_000, 700_000, 700_000]);
    expect(documented.physicalToUsd).toMatchObject({ grossUsd: 700_000, netUsd: 693_000, costBps: 100 });
    expect(usesPrimaryRedemptionReviewTerms(input.assetId, documented)).toBe(false);
    expect(usesPrimaryRedemptionReviewTerms("another-asset", documented)).toBe(true);
    expect(usesPrimaryRedemptionReviewTerms(input.assetId, { routeId: documented.routeId })).toBe(true);
    expect(usesPrimaryRedemptionReviewTerms(input.assetId, { ...documented, routeId: "execution:request-digest" })).toBe(true);
    expect(buildPhysicalToUsdExitObservation({ ...input, routeOpen: false })?.capacityCurve?.map((point) => point.executableUsd)).toEqual([0, 0, 0, 0]);
  });
});

const profile: RedemptionCapacityProfile = {
  scoringUsd: 10_000_000,
  scoringHorizon: "immediate",
  capacityProfileConfidence: "documented-bound",
  modeledExitSizeUsd: 5_000_000,
};

function build(overrides: Partial<Parameters<typeof buildRedemptionExitRouteObservation>[0]> = {}) {
  return buildRedemptionExitRouteObservation({
    stablecoinId: "usdc-circle",
    config,
    capacityProfile: profile,
    scoringCapacityUsd: 10_000_000,
    supplyUsd: 100_000_000,
    routeStatus: "open",
    resolutionState: "resolved",
    sourceMode: "static",
    capacityConfidence: "documented-bound",
    resolvedFeeBps: 25,
    now: Date.UTC(2026, 6, 13) / 1_000,
    ...overrides,
  });
}

describe("explicitly undisclosed redemption output", () => {
  it.each(["mixed-collateral", "bluechip-collateral", "stable-single", "stable-basket", "nav"] as const)(
    "does not infer a %s payout without an established identity", (outputAssetType) => {
      const reviewed: RedemptionBackstopConfig = {
        ...config, outputAssetType, unresolvedOutputDisposition: "issuer-undisclosed",
      };
      const observation = build({ config: reviewed })!;
      expect(observation.output).toEqual({ kind: "unresolved-asset" });
      expect(observation).not.toHaveProperty("outputUnitValueUsd");
      expect(observation.output).not.toHaveProperty("currency");
    },
  );

  it("threads non-disclosure through the documented supply-model derivation", () => {
    const reviewed: RedemptionBackstopConfig = {
      ...config, outputAssetType: "mixed-collateral", unresolvedOutputDisposition: "issuer-undisclosed",
    };
    const row = makeSupplyFullRedemption({ outputAssetType: "mixed-collateral" });
    const observation = deriveSupplyModelExitRouteObservation(
      row, Date.UTC(2026, 6, 13) / 1_000, undefined, reviewed,
    );
    expect(observation?.output).toEqual({ kind: "unresolved-asset" });
    expect(observation).not.toHaveProperty("outputUnitValueUsd");
  });

  it("preserves the enumerated unresolved candidate identities without valuing them", () => {
    const observation = build({ config: {
      ...config, outputAssetType: "stable-basket", unresolvedOutputDisposition: "issuer-undisclosed",
      unresolvedOutputAssetKeys: ["asset:issuer-selected-a", "asset:issuer-selected-b"],
    } })!;
    expect(observation.output).toEqual({
      kind: "unresolved-asset", assetKeys: ["asset:issuer-selected-a", "asset:issuer-selected-b"],
    });
    expect(observation).not.toHaveProperty("outputUnitValueUsd");
  });
});

describe("fresh exact single-output valuation", () => {
  it.each(["fresh", "stale", "future", "wrong-identity"] as const)(
    "admits only an exact current single-output price (%s)", (state) => {
      const now = Date.UTC(2026, 6, 13) / 1_000;
      const outputValuation = LiveReserveRedemptionOutputValuationSchema.parse({
        sourceId: "protocol-redeem",
        observedAt: state === "stale" ? now - 1_801 : state === "future" ? now + 1 : now - 60,
        unitValueUsd: 0.99, expectedUnitValueUsd: 1,
        basketWeights: [{ assetId: state === "wrong-identity" ? "usdt-tether" : "m-m0", weight: 1 }],
      });
      const observation = build({
        stablecoinId: "usdsc-startale", now, outputValuation,
        config: { ...config, routeFamily: "stablecoin-redeem", outputAssetType: "stable-single", outputAssets: ["m-m0"] },
        sourceMode: "dynamic", capacityKind: "live-direct", freshnessKind: "same-run-onchain",
        evidenceObservedAt: now,
      })!;
      expect(observation.output).toMatchObject({ kind: "tracked-stablecoin", trackedAssetIds: ["m-m0"] });
      if (state === "fresh") {
        expect(observation).toMatchObject({ outputUnitValueUsd: 0.99, outputExpectedUnitValueUsd: 1,
          outputUnitValueSourceId: "protocol-redeem", outputUnitValueObservedAt: now - 60 });
        expect(observation.allInCostBps).toBeCloseTo(125);
        expect(() => ExitRouteObservationSchema.parse(observation)).not.toThrow();
      } else {
        expect(observation).not.toHaveProperty("outputUnitValueUsd");
      }
    },
  );
});

describe("live redemption backstop cohort", () => {
  it("excludes frozen assets from the live redemption backstop cohort", () => {
    expect(getConfiguredRedemptionBackstopIds().filter((id) => FROZEN_SNAPSHOTS_BY_ID.has(id))).toEqual([]);
  });
});

describe("issuer payout identity", () => {
  it.each(getConfiguredRedemptionBackstopIds())("admits the real catalog producer output for %s", (stablecoinId) => {
    const routeConfig = getRedemptionBackstopConfig(stablecoinId)!;
    const observation = build({
      stablecoinId, config: routeConfig, routeStatus: routeConfig.routeStatus ?? "open",
      now: Date.UTC(2027, 0, 1) / 1_000,
    });
    expect(observation).not.toBeNull();
    expect(() => ExitRouteObservationSchema.parse(observation)).not.toThrow();
  });

  it("retains shared physical inventory identity without changing route capacity", () => {
    const key = "ethereum:reservoir-psm:0x4809010926aec940b550d34a46a52739f996d75d";
    const ordinary = build()!;
    const shared = build({ sharedResourceKey: key })!;
    expect(shared.sharedResourceKey).toBe(key);
    expect(shared.executableUsd).toBe(ordinary.executableUsd);
    expect(shared.capacityCurve).toEqual(ordinary.capacityCurve);
    expect(shared.commonModeKeys).toEqual(ordinary.commonModeKeys);
  });
  it("retains the fiat default for an issuer without explicit outputs", () => {
    expect(build({ config: { ...config, outputAssetType: "stable-single" } })?.output)
      .toEqual({ kind: "fiat", currency: "USD" });
  });
  it("keeps ZARU's conditional issuer payout in fiat ZAR without nominal USD valuation", () => {
    const observation = build({
      stablecoinId: "zaru-blocktower",
      config: getRedemptionBackstopConfig("zaru-blocktower")!,
      now: Date.UTC(2026, 11, 24) / 1_000,
    })!;
    expect(observation.output).toEqual({ kind: "fiat", currency: "ZAR" });
    expect(observation.scoreEligible).toBe(false);
    expect(observation).not.toHaveProperty("outputUnitValueUsd");
  });

  it.each([
    ["mantrausd-mantra", "usdc-circle"],
    ["usdxl-last", "usdt-tether"],
  ])("preserves %s's named output on diagnostic retained capacity without inventing complete costs", (id, output) => {
    const observation = build({
      stablecoinId: id, config: getRedemptionBackstopConfig(id)!,
      resolvedFeeBps: null,
      now: Date.UTC(2026, 9, 12) / 1_000,
    })!;
    expect(observation.output).toEqual({ kind: "tracked-stablecoin", trackedAssetIds: [output] });
    expect(observation.scoreEligible).toBe(false);
    expect(observation).not.toHaveProperty("allInCostBps");
  });

  it("honors HLUSD's reviewed stablecoin basket", () => {
    expect(build({
      stablecoinId: "hlusd-hela",
      config: getRedemptionBackstopConfig("hlusd-hela")!,
    })?.output).toEqual(trackedOutput(["usdc-circle", "usdt-tether"]));
  });

  it("does not infer an issuer payout from its variant parent", () => {
    expect(build({
      stablecoinId: "pusd-plume",
      config: { ...config, outputAssetType: "stable-single" },
    })?.output).toEqual({ kind: "fiat", currency: "USD" });
  });

  it("honors an explicit single stablecoin payout", () => {
    expect(build({
      config: { ...config, outputAssetType: "stable-single", outputAssets: ["usdc-circle"] },
    })?.output).toEqual({ kind: "tracked-stablecoin", trackedAssetIds: ["usdc-circle"] });
  });

  it.each([
    ["srusde-strata", ["usde-ethena", "susde-ethena"]],
    ["dllr-sovryn", ["asset:zusd", "doc-money-on-chain"]],
    ["gldy-streamex", ["fiat:USD", "stablecoin:identity-unspecified", "physical:XAU"]],
  ] as const)("keeps %s explicit unresolved outputs instead of parent, fiat or basket inference", (id, keys) => {
    const reviewed = getRedemptionBackstopConfig(id)!;
    expect(build({ stablecoinId: id, config: reviewed })?.output).toEqual({
      kind: "unresolved-asset",
      assetKeys: [...keys],
    });
  });
});

describe("local-fiat valuation chronology", () => {
  const stablecoinId = "synthetic-eur-issuer";
  const fiatConfig: RedemptionBackstopConfig = {
    ...config,
    settlementModel: "atomic",
    outputAssetType: "stable-single",
    unresolvedOutputAssetKeys: ["fiat:EUR"],
    costModel: { kind: "fee-bps", feeBps: 10 },
  };
  const now = Date.UTC(2026, 6, 13) / 1_000;
  const reviewSec = Date.parse(fiatConfig.reviewedAt!) / 1_000;

  it.each(["documented", "live", "supply-model"] as const)(
    "omits a newer FX pin without invalidating the %s redemption row",
    (source) => {
      const fiatReferences = {
        clockSec: now,
        pegDataById: {
          captured: { pegCurrency: "EUR", pegReference: { valueUsd: 1.25, source: "fx" as const, contributorCount: 0, asOf: now } },
        },
      };
      const entry = makeSupplyFullRedemption({ stablecoinId });
      const observation = source === "supply-model"
        ? deriveSupplyModelExitRouteObservation(entry, now, fiatReferences, fiatConfig)!
        : build({
            stablecoinId, config: fiatConfig, fiatReferences, now, resolvedFeeBps: null,
            ...(source === "live" ? {
              sourceMode: "dynamic", capacityKind: "live-direct", freshnessKind: "same-run-api",
              capacityConfidence: "live-direct", evidenceObservedAt: now - 600,
            } : {}),
          })!;
      expect(observation).not.toBeNull();
      expect(observation.output).toEqual({ kind: "fiat", currency: "EUR" });
      expect(observation.observedAt).toBe(source === "live" ? now - 600 : reviewSec);
      expect(observation.scoreEligible).toBe(true);
      for (const field of ["outputUnitValueUsd", "outputExpectedUnitValueUsd", "outputUnitValueSourceId",
        "outputUnitValueObservedAt", "allInCostBps"]) {
        expect(observation).not.toHaveProperty(field);
      }
      expect(ExitRouteObservationSchema.safeParse(observation).success).toBe(true);
      expect(RedemptionBackstopEntrySchema.safeParse({
        ...entry,
        capacityProfile: { ...entry.capacityProfile!, exitRouteObservations: [observation] },
      }).success).toBe(true);
    },
  );

  it.each([
    { offset: 0, pinned: true },
    { offset: 1, pinned: false },
  ])("admits FX pins at the shared tolerance boundary plus $offset seconds", ({ offset, pinned }) => {
    const observedAt = now - 600;
    const asOf = observedAt + EXIT_ROUTE_OUTPUT_VALUATION_TIMESTAMP_TOLERANCE_SEC + offset;
    const observation = build({
      stablecoinId, config: fiatConfig, now, resolvedFeeBps: null,
      sourceMode: "dynamic", capacityKind: "live-direct", freshnessKind: "same-run-api",
      capacityConfidence: "live-direct", evidenceObservedAt: observedAt,
      fiatReferences: { clockSec: now, pegDataById: {
        captured: { pegCurrency: "EUR", pegReference: { valueUsd: 1.25, source: "fx", contributorCount: 0, asOf } },
      } },
    })!;
    expect(observation.outputUnitValueObservedAt).toBe(pinned ? asOf : undefined);
    if (pinned) expect(observation).toMatchObject({
      outputUnitValueUsd: 1.25, outputExpectedUnitValueUsd: 1.25,
      outputUnitValueSourceId: "captured-fiat-fx-reference:EUR", executionCostBps: 10, allInCostBps: 10,
    });
    expect(ExitRouteObservationSchema.safeParse(observation).success).toBe(true);
  });
});

describe("redemption same-notional route observations", () => {
  it.each([
    { time: "2026-07-01T23:59:59Z", admitted: false },
    { time: "2026-07-02T00:00:00Z", admitted: true },
  ])("admits documented date-only capacity only after its UTC review day at $time", ({ time, admitted }) => {
    const observation = build({ now: Date.parse(time) / 1000 })!;
    expect(observation.scoreEligible).toBe(admitted);
    expect(observation.capacityEvidenceTier).toBe(admitted ? "documented" : "unknown");
    if (admitted) expect(observation.observedAt).toBe(Date.parse("2026-07-01T00:00:00Z") / 1000);
  });

  it("preserves exact timestamp admission and independently dated live evidence", () => {
    const reviewedAt = "2026-07-01T12:34:56Z";
    const reviewSec = Date.parse(reviewedAt) / 1000;
    expect(build({ config: { ...config, reviewedAt }, now: reviewSec - 1 })?.scoreEligible).toBe(false);
    expect(build({ config: { ...config, reviewedAt }, now: reviewSec })).toMatchObject({
      scoreEligible: true, observedAt: reviewSec,
    });
    expect(build({ now: reviewSec, sourceMode: "dynamic", capacityKind: "live-direct",
      freshnessKind: "same-run-onchain", evidenceObservedAt: reviewSec })).toMatchObject({
      scoreEligible: true, observedAt: reviewSec, capacityEvidenceTier: "live-direct",
    });
  });

  it("retains exact request costs for a valued basket with a USD minimum and additive gas", () => {
    const observation = build({
      config: { ...config, outputAssetType: "stable-basket", outputAssets: ["usdc-circle", "usdt-tether"],
        costModel: { kind: "fee-bps", feeBps: 10, minFeeUsd: 1_000, gasOrBridgeCostUsd: 100 } },
      resolvedFeeBps: null,
      outputValuation: { unitValueUsd: 1, expectedUnitValueUsd: 1, sourceId: "basket:exact",
        observedAt: Date.UTC(2026, 6, 13) / 1_000,
        basketWeights: [{ assetId: "usdc-circle", weight: 0.5 }, { assetId: "usdt-tether", weight: 0.5 }] },
    })!;
    expect(observation.executionCostBps).toBeCloseTo(10.2, 10);
    expect(observation.capacityCurve).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestedNotionalUsd: 100_000, executionCostBps: 110 }),
      expect.objectContaining({ requestedNotionalUsd: 1_000_000, executionCostBps: 11 }),
      expect.objectContaining({ requestedNotionalUsd: 5_000_000, executionCostBps: expect.closeTo(10.2, 10) }),
    ]));
  });
  it("withholds live-direct scoring when its producing evidence time is missing", () => {
    const observation = build({
      sourceMode: "dynamic",
      capacityConfidence: "live-direct",
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
    });
    expect(observation?.scoreEligible).toBe(false);
    expect(observation?.observedAt).toBe(0);
  });

  it("keeps physical metal non-fiat and non-score-eligible even on an atomic-shaped route", () => {
    const observation = build({
      config: {
        ...config,
        settlementModel: "atomic",
        outputAssetType: "physical-commodity-delivery",
        physicalCommodityDelivery: {
          commodity: "XAU", deliverableOuncesPerToken: 1, minimumDeliveryTokens: 1,
          deliveryTermsUnbounded: false,
          feeModel: { bps: 0, flatUsd: 0, deliveryUsd: 0 }, sameNotionalEligible: false,
        },
      },
    });
    expect(observation).toMatchObject({
      scoreEligible: false,
      output: { kind: "physical-commodity-delivery", assetKeys: ["commodity:xau"], sameNotionalEligible: false },
    });
  });

  it("publishes a reviewed immediate route at the common request", () => {
    const observation = build();
    expect(observation).toMatchObject({
      routeId: "redemption:usdc-circle:offchain-issuer",
      routeFamily: "issuer-redemption",
      requestedNotionalUsd: 5_000_000,
      settlementHorizonSec: 3_600,
      maxCostBps: 200,
      executableUsd: 5_000_000,
      completionRatio: 1,
      output: { kind: "fiat", currency: "USD" },
      evidenceKind: "documented-terms",
      confidence: "medium",
      scoreEligible: true,
    });
    expect(observation?.capacityCurve?.map((point) => point.requestedNotionalUsd)).toEqual([
      100_000, 1_000_000, 5_000_000, 25_000_000,
    ]);
    expect(observation?.capacityCurve?.map((point) => point.executableUsd)).toEqual([
      100_000, 1_000_000, 5_000_000, 10_000_000,
    ]);
  });

  it("retains delayed and over-cost observations without making them score eligible", () => {
    const delayed = build({
      config: { ...config, settlementModel: "same-day" },
      capacityProfile: { ...profile, scoringHorizon: "daily" },
    });
    expect(delayed).toMatchObject({ scoreEligible: false, settlementHorizonSec: 86_400 });

    const queued = build({
      config: { ...config, settlementModel: "queued" },
      capacityProfile: { ...profile, scoringHorizon: "queued" },
      settlementDelaySec: 30 * 86_400,
    });
    expect(queued).toMatchObject({ scoreEligible: false, settlementHorizonSec: 30 * 86_400 });

    const expensive = build({
      config: { ...config, costModel: { kind: "fee-bps", feeBps: 250 } },
      resolvedFeeBps: 250,
    });
    expect(expensive).toMatchObject({ scoreEligible: false, executableUsd: 0, completionRatio: 0 });
  });

  it("emits unproven settlement-bound evidence without synthesizing a zero capacity curve", () => {
    const observation = build({
      capacityProfile: { ...profile, scoringUsd: null, scoringHorizon: "unknown" },
      scoringCapacityUsd: null,
      resolutionState: "missing-capacity",
      settlementBoundUnproven: true,
    });

    expect(observation).toMatchObject({
      settlementBoundUnproven: true,
      executableUsd: 0,
      completionRatio: 0,
      scoreEligible: false,
    });
    expect(observation).not.toHaveProperty("capacityCurve");
  });

  it("preserves reviewed capacity when only the variable fee bound is unknown", () => {
    const observation = build({
      config: {
        ...config,
        costModel: {
          kind: "dynamic-or-unclear",
          feeDescription: "The issuer documents a variable redemption fee without a numeric ceiling.",
          confidence: "undisclosed-reviewed",
          feeModelKind: "documented-variable",
        },
      },
      resolvedFeeBps: null,
    });

    expect(observation).toMatchObject({
      executableUsd: 5_000_000,
      completionRatio: 1,
      feeEvidence: "undisclosed-reviewed",
      scoreEligible: false,
    });
    expect(observation!.capacityCurve!.every((point) => point.executableUsd > 0)).toBe(true);
  });

  it("uses fresh direct telemetry as high-confidence route evidence", () => {
    const observedAt = Date.UTC(2026, 6, 13, 10) / 1_000;
    const observation = build({
      sourceMode: "dynamic",
      capacityConfidence: "live-direct",
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      evidenceObservedAt: observedAt,
      now: observedAt + 60,
    });
    expect(observation).toMatchObject({
      evidenceKind: "onchain-contract-state",
      confidence: "high",
      observedAt,
      freshnessSeconds: 60,
      scoreEligible: true,
    });
  });

  it("publishes a live same-run settlement delay as the horizon, keeping the model ceiling as fallback", () => {
    const daysConfig: RedemptionBackstopConfig = { ...config, settlementModel: "days" };
    const live = build({ config: daysConfig, settlementDelaySec: 604_800 });
    expect(live?.settlementHorizonSec).toBe(604_800);
    const unreported = build({ config: daysConfig });
    expect(unreported?.settlementHorizonSec).toBe(14 * 86_400);
    // A zero live delay (instant route) is not a horizon; the schema requires > 0.
    const instant = build({ config: daysConfig, settlementDelaySec: 0 });
    expect(instant?.settlementHorizonSec).toBe(14 * 86_400);
  });

  it("stamps a documented-bound observation with the chain-read time, not the review date", () => {
    const chainReadAt = Date.UTC(2026, 8, 22, 12) / 1_000;
    const observation = build({
      sourceMode: "dynamic",
      capacityConfidence: "documented-bound",
      capacityKind: "documented-bound",
      freshnessKind: "same-run-onchain",
      evidenceObservedAt: chainReadAt,
      now: chainReadAt + 60,
    });
    expect(observation).toMatchObject({
      evidenceKind: "documented-terms",
      observedAt: chainReadAt,
    });
    expect(observation?.observedAt).not.toBe(Date.parse("2026-07-01T00:00:00.000Z") / 1_000);
  });

  it("preserves a source-bound proportional CUSD basket and its all-in value", () => {
    const cusdConfig = getRedemptionBackstopConfig("cusd-cap");
    expect(cusdConfig).toBeDefined();
    const observedAt = Date.UTC(2026, 6, 13, 10) / 1_000;
    const outputObservedAt = observedAt - 120;
    const observation = build({
      stablecoinId: "cusd-cap",
      config: cusdConfig!,
      sourceMode: "dynamic",
      capacityConfidence: "live-direct",
      capacityKind: "live-direct-bounded",
      freshnessKind: "same-run-onchain",
      evidenceObservedAt: observedAt,
      resolvedFeeBps: 0,
      outputValuation: {
        sourceId: "cap-vault:chainlink-nav:0xd13cb763c43b5c058e7ec40176962c5030f4eb49",
        observedAt: outputObservedAt,
        unitValueUsd: 0.999983,
        basketWeights: [
          { assetId: "usdc-circle", weight: 1 },
        ],
      },
      now: observedAt + 60,
    });

    expect(observation).toMatchObject({
      output: {
        kind: "tracked-stablecoin",
        trackedAssetIds: ["usdc-circle"],
        basketWeights: [
          { assetId: "usdc-circle", weight: 1 },
        ],
      },
      executionCostBps: 0,
      outputUnitValueUsd: 0.999983,
      outputUnitValueSourceId:
        "cap-vault:chainlink-nav:0xd13cb763c43b5c058e7ec40176962c5030f4eb49",
      outputUnitValueObservedAt: outputObservedAt,
      allInCostBps: expect.closeTo(0.17, 8),
      scoreEligible: true,
    });
  });

  it("does not attach a same-size basket valuation for different output members", () => {
    const observation = build({
      config: { ...config, routeFamily: "psm-swap", outputAssetType: "stable-basket", outputAssets: ["usdc-circle", "usdt-tether"] },
      outputValuation: {
        sourceId: "fixture-nav", observedAt: Date.UTC(2026, 6, 13) / 1_000, unitValueUsd: 1,
        basketWeights: [{ assetId: "usdc-circle", weight: 0.5 }, { assetId: "dai-makerdao", weight: 0.5 }],
      },
    });
    expect(observation?.output).toEqual(trackedOutput(["usdc-circle", "usdt-tether"]));
    expect(observation).not.toHaveProperty("outputUnitValueUsd");
    expect(observation).not.toHaveProperty("allInCostBps");
  });

  it("withholds eligibility when output valuation loss breaches the all-in ceiling", () => {
    const input = {
      config: { ...config, routeFamily: "psm-swap" as const, outputAssetType: "stable-basket" as const, outputAssets: ["usdc-circle", "usdt-tether"] },
      outputValuation: {
        sourceId: "fixture-nav", observedAt: Date.UTC(2026, 6, 13) / 1_000, unitValueUsd: 1,
        basketWeights: [{ assetId: "usdc-circle", weight: 0.5 }, { assetId: "usdt-tether", weight: 0.5 }],
      },
    };
    expect(build(input)).toMatchObject({ executionCostBps: 25, allInCostBps: 25, scoreEligible: true });
    expect(build({ ...input, outputValuation: { ...input.outputValuation, unitValueUsd: 0.98 } })).toMatchObject({
      executionCostBps: 25, allInCostBps: expect.closeTo(225, 8), scoreEligible: false,
    });
  });

  it("uses canonical live-fee precedence and prices minimum plus fixed network costs at each request", () => {
    const costModel = {
      kind: "fee-bps" as const,
      feeBps: 1,
      feeBpsMax: 20,
      minFeeUsd: 1_500,
      gasOrBridgeCostUsd: 600,
    };
    const bounded = build({ config: { ...config, costModel }, resolvedFeeBps: 10 });
    expect(bounded).toMatchObject({ executableUsd: 5_000_000, scoreEligible: true });
    // The 210 bps request breaches the 200 bps budget: it stays zero-capacity
    // without a realized cost, which the published contract forbids above budget.
    expect(bounded?.capacityCurve?.filter((point) => [100_000, 1_000_000].includes(point.requestedNotionalUsd))).toEqual([
      { requestedNotionalUsd: 100_000, maxCostBps: 200, executableUsd: 0, completionRatio: 0, allInCostBps: 210 },
      { requestedNotionalUsd: 1_000_000, maxCostBps: 200, executableUsd: 1_000_000, completionRatio: 1, executionCostBps: 21 },
    ]);
    expect(ExitRouteObservationSchema.safeParse(bounded).error?.issues).toBeUndefined();
    expect(build({
      config: { ...config, costModel: { ...costModel, feeBpsMax: 250 } },
      resolvedFeeBps: 10,
    })).toMatchObject({ executableUsd: 5_000_000, scoreEligible: true });
  });

  it("normalizes fractional live telemetry timestamps before publishing integer observations", () => {
    const observedAt = Date.UTC(2026, 6, 13, 10) / 1_000;
    const observation = build({
      sourceMode: "dynamic",
      capacityConfidence: "live-direct",
      capacityKind: "live-direct-bounded",
      freshnessKind: "verified-source-timestamp",
      evidenceObservedAt: observedAt + 0.75,
      now: observedAt + 61.25,
    });
    expect(observation).toMatchObject({
      evidenceKind: "live-reserve-state",
      confidence: "high",
      observedAt,
      freshnessSeconds: 61,
      scoreEligible: true,
    });
  });

  it("returns no observation when the immediate capacity request is undefined", () => {
    expect(build({ capacityProfile: undefined })).toBeNull();
    expect(build({ scoringCapacityUsd: null })).toBeNull();
  });

  it("does not label a published formula as opaque or admit its unquantified execution cost", () => {
    const observation = build({
      config: {
        ...config,
        costModel: {
          kind: "dynamic-or-unclear", confidence: "formula", feeModelKind: "formula",
          feeDescription: "Early redemption fee declines linearly from 3.5% to 0.1%.",
        },
      },
      resolvedFeeBps: null,
    });
    expect(observation).toMatchObject({ feeEvidence: "disclosed-unquantified", scoreEligible: false });
    expect(observation).not.toHaveProperty("executionCostBps");
  });

  it("withholds executable capacity when a formula's resolved fee provably exceeds the cost budget", () => {
    const observation = build({
      config: {
        ...config,
        costModel: {
          kind: "dynamic-or-unclear", confidence: "formula", feeModelKind: "formula",
          feeDescription: "Observed coreRate plus 75 bps.",
        },
      },
      resolvedFeeBps: 250,
    });
    expect(observation).toMatchObject({ executableUsd: 0, completionRatio: 0, scoreEligible: false });
    expect(observation).not.toHaveProperty("feeEvidence");
    expect(observation!.capacityCurve!.every((point) => point.executableUsd === 0)).toBe(true);
  });
});

const supplyFullEntry: RedemptionBackstopEntry = makeSupplyFullRedemption();

describe("derived supply-model route observations", () => {
  const now = Date.UTC(2026, 6, 13) / 1_000;

  it.each([
    { time: "2026-07-01T23:59:59Z", admitted: false },
    { time: "2026-07-02T00:00:00Z", admitted: true },
  ])("derives reviewed supply capacity only after the date-only review day at $time", ({ time, admitted }) => {
    const observation = deriveSupplyModelExitRouteObservation(supplyFullEntry, Date.parse(time) / 1000);
    if (admitted) expect(observation).toMatchObject({ scoreEligible: true });
    else expect(observation).toBeNull();
  });

  it("projects an atomic full-supply row onto the same-notional request", () => {
    const observation = deriveSupplyModelExitRouteObservation(supplyFullEntry, now);
    expect(observation).toMatchObject({
      routeId: "redemption:usdc-circle:offchain-issuer",
      routeFamily: "issuer-redemption",
      requestedNotionalUsd: 5_000_000,
      settlementHorizonSec: 300,
      maxCostBps: 200,
      executableUsd: 5_000_000,
      completionRatio: 1,
      evidenceKind: "documented-terms",
      confidence: "medium",
      scoreEligible: true,
      observedAt: Date.parse("2026-07-01T00:00:00.000Z") / 1_000,
    });
  });

  it.each(["hchf-hedera-swiss-franc"])(
    "does not project eventual %s supply into an atomic fill", async (id) => {
      const entry = await buildRedemptionBackstopEntry(mockD1Strict([]), id, getRedemptionBackstopConfig(id)!,
        100_000_000, null, Date.UTC(2026, 11, 18) / 1000, { reserveSnapshotMetadata: null, exitExecutionReviews: [] });
      expect(entry.capacityProfile?.eventualUsd).toBe(100_000_000);
      expect(entry.capacityProfile?.exitRouteObservations ?? []).toEqual([]);
    },
  );

  it.each(["xdai-gnosis", "fusd-freedom-dollar"])(
    "gives a retained atomic %s row no same-request fill", (stablecoinId) => {
      expect(deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, settlementModel: "atomic" }, now)).not.toBeNull();
      expect(deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, stablecoinId, settlementModel: "atomic" }, now)).toBeNull();
    },
  );

  it("publishes slower settlement models as diagnostic eventual redemption evidence", () => {
    for (const settlementModel of ["immediate", "same-day", "days", "queued"] as const) {
      const observation = deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, settlementModel }, now);
      expect(observation).toMatchObject({ routeFamily: "eventual-redemption", scoreEligible: false });
      expect(observation!.settlementHorizonSec).toBeGreaterThan(300);
    }
  });

  it("preserves reviewed capacity while distinguishing unquantified published fees", () => {
    const variable = deriveSupplyModelExitRouteObservation(
      { ...supplyFullEntry, stablecoinId: "xsgd-straitsx", feeModelKind: "documented-variable", feeBps: null },
      now,
    );
    expect(variable).toMatchObject({
      scoreEligible: false,
      executableUsd: 5_000_000,
      completionRatio: 1,
      feeEvidence: "undisclosed-reviewed",
    });
    const formula = deriveSupplyModelExitRouteObservation(
      { ...supplyFullEntry, feeConfidence: "formula", feeModelKind: "formula", feeBps: null }, now,
    );
    expect(formula).toMatchObject({ feeEvidence: "disclosed-unquantified", scoreEligible: false });
    const overCost = deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, feeBps: 250 }, now);
    expect(overCost).toMatchObject({ scoreEligible: false, executableUsd: 0 });
    expect(overCost).not.toHaveProperty("feeEvidence");
    // A cost-bounded fixed-bps row keeps its measured capacity and stays untagged.
    expect(deriveSupplyModelExitRouteObservation(supplyFullEntry, now)).not.toHaveProperty("feeEvidence");
  });

  it("emits modeled capacity tagged undisclosed-reviewed for a reviewed opaque fee (SIM-EXIT-L2)", () => {
    const observation = deriveSupplyModelExitRouteObservation(
      { ...supplyFullEntry, feeModelKind: "undisclosed-reviewed", feeBps: null },
      now,
    );
    // Modeled capacity is emitted (min of request and the documented full-supply
    // basis), tagged, but never fact-level score eligible: the cost is unbounded.
    expect(observation).toMatchObject({
      executableUsd: 5_000_000,
      completionRatio: 1,
      evidenceKind: "documented-terms",
      feeEvidence: "undisclosed-reviewed",
      scoreEligible: false,
    });
    expect(observation!.capacityCurve!.every((point) => point.executableUsd > 0)).toBe(true);
  });

  it("arms capacity from a reviewed documented fee ceiling on the static config (T1)", () => {
    // usdt-tether's config states the issuer redemption fee outright (0.10% ->
    // feeBpsMax 10), so a documented-variable published row derives a real
    // executable bound instead of the zero-capacity curve.
    const armed = deriveSupplyModelExitRouteObservation(
      { ...supplyFullEntry, stablecoinId: "usdt-tether", feeModelKind: "documented-variable", feeBps: null },
      now,
    );
    expect(armed).toMatchObject({
      routeId: "redemption:usdt-tether:offchain-issuer",
      executableUsd: 5_000_000,
      completionRatio: 1,
      scoreEligible: true,
    });
    // eurc-circle's ceiling lives only in the v9 route-cost overlay; it bounds
    // the eventual supply-model route exactly like the hot-buffer path.
    const overlay = deriveSupplyModelExitRouteObservation(
      { ...supplyFullEntry, stablecoinId: "eurc-circle", settlementModel: "same-day",
        feeModelKind: "documented-variable", feeBps: null },
      now,
    );
    expect(overlay).toMatchObject({ routeId: "redemption:eurc-circle:offchain-issuer", executableUsd: 5_000_000 });
    expect(overlay).not.toHaveProperty("feeEvidence");
  });

  it("evaluates a ceiling's minimum fee at every curve rung, not only the modeled request", () => {
    // usdt-tether: 10 bps ceiling with a USD 1,000 minimum. A 40k modeled exit
    // costs 250 bps (over the 200 bps budget); the 100k rung costs 100 bps.
    const observation = deriveSupplyModelExitRouteObservation(
      { ...supplyFullEntry, stablecoinId: "usdt-tether", feeModelKind: "documented-variable", feeBps: null,
        capacityProfile: { ...supplyFullEntry.capacityProfile!, modeledExitSizeUsd: 40_000 } },
      now,
    )!;
    const at = (request: number) => observation.capacityCurve!.find((point) => point.requestedNotionalUsd === request)!;

    expect(observation).toMatchObject({ requestedNotionalUsd: 40_000, executableUsd: 0, scoreEligible: false });
    expect(at(100_000)).toMatchObject({ executableUsd: 100_000, completionRatio: 1 });
    expect(at(1_000_000)).toMatchObject({ executableUsd: 1_000_000, completionRatio: 1 });
  });

  it("resolves derived outputs from the reviewed static config's outputAssets", () => {
    // dai-makerdao's psm-swap config documents the LitePSM DAI <-> USDC leg.
    const daiEntry: RedemptionBackstopEntry = {
      ...supplyFullEntry,
      stablecoinId: "dai-makerdao",
      routeFamily: "psm-swap",
      accessModel: "permissionless-onchain",
      executionModel: "deterministic-onchain",
      outputAssetType: "stable-single",
    };
    const observation = deriveSupplyModelExitRouteObservation(daiEntry, now);
    expect(observation?.output).toEqual({ kind: "tracked-stablecoin", trackedAssetIds: ["usdc-circle"] });

    // bold-liquity's collateral-redeem config names the Liquity V2 branches.
    const boldEntry: RedemptionBackstopEntry = {
      ...daiEntry,
      stablecoinId: "bold-liquity",
      routeFamily: "collateral-redeem",
      outputAssetType: "bluechip-collateral",
    };
    const boldObservation = deriveSupplyModelExitRouteObservation(boldEntry, now);
    expect(boldObservation?.output).toEqual({
      kind: "collateral",
      assetKeys: ["asset:weth", "asset:wsteth", "asset:reth"],
    });

    const buckEntry: RedemptionBackstopEntry = {
      ...daiEntry,
      stablecoinId: "buck-bucket-protocol",
      outputAssetType: "stable-basket",
    };
    expect(deriveSupplyModelExitRouteObservation(buckEntry, now)?.output).toEqual(trackedOutput(["usdc-circle", "usdt-tether"]));

    const aidEntry: RedemptionBackstopEntry = {
      ...daiEntry,
      stablecoinId: "aid-gaib",
    };
    expect(deriveSupplyModelExitRouteObservation(aidEntry, now)?.output).toEqual(trackedOutput(["usdc-circle"]));

    // An asset without configured outputAssets keeps the honest unresolved kind.
    // (usn-noon gained outputAssets in the 2026-07-15 redemption curation batch;
    // usr-resolv has neither outputAssets nor a variantOf fallback.)
    const unresolvedEntry: RedemptionBackstopEntry = {
      ...daiEntry,
      stablecoinId: "usr-resolv",
    };
    expect(deriveSupplyModelExitRouteObservation(unresolvedEntry, now)?.output).toEqual({
      kind: "unresolved-asset",
    });
  });
  it("keeps offchain commodity delivery unresolved instead of assigning fiat par", () => {
    const observation = deriveSupplyModelExitRouteObservation(
      {
        ...supplyFullEntry,
        stablecoinId: "paxg-paxos",
        settlementModel: "days",
        outputAssetType: "bluechip-collateral",
      },
      now,
    );

    expect(observation).toMatchObject({
      output: { kind: "unresolved-asset" },
      scoreEligible: false,
    });
    expect(observation?.output).not.toMatchObject({ kind: "fiat" });
    expect(observation?.output).not.toHaveProperty("currency");
  });

  it.each(["srusd-reservoir", "wsrusd-reservoir"] as const)(
    "resolves the composed %s redemption route to its final USDC output",
    (stablecoinId) => {
      const configured = getRedemptionBackstopConfig(stablecoinId);
      expect(configured).toBeDefined();

      expect(
        build({
          stablecoinId,
          config: configured!,
          resolvedFeeBps: null,
        })?.output,
      ).toEqual(trackedOutput(["usdc-circle"]));
    },
  );

  it("shapes the sourced redemption-tail outputs and keeps incomplete claims fail-closed", () => {
    const buildConfigured = (
      stablecoinId: string,
      overrides: Partial<Parameters<typeof buildRedemptionExitRouteObservation>[0]> = {},
    ) => {
      const configured = getRedemptionBackstopConfig(stablecoinId);
      expect(configured).toBeDefined();
      return build({
        stablecoinId,
        config: configured!,
        routeStatus: configured!.routeStatus ?? "open",
        now: Date.UTC(2026, 9, 10, 12) / 1_000,
        ...overrides,
      });
    };

    expect(buildConfigured("ussd-sonic-labs")?.output).toEqual(trackedOutput(["frxusd-frax"]));
    expect(buildConfigured("cusd-celo")?.output).toEqual(trackedOutput(["usdc-circle", "usdt-tether"]));
    expect(buildConfigured("ceur-celo")?.output).toEqual(trackedOutput(["cusd-celo", "eurc-circle"]));
    expect(buildConfigured("ftusd-flying-tulip")?.output).toEqual(trackedOutput(["usdc-circle", "usdt-tether", "crvusd-curve", "usde-ethena", "usdg-paxos", "ussd-sonic-labs"]));
    expect(buildConfigured("usd0-usual")?.output).toEqual({
      kind: "collateral",
      assetKeys: ["asset:usyc", "asset:m", "asset:ustbl"],
    });

    expect(buildConfigured("dllr-sovryn")?.output).toEqual({
      kind: "unresolved-asset",
      assetKeys: ["asset:zusd", "doc-money-on-chain"],
    });
    const deuroBasket = [
      "asset:eura",
      "asset:eure-legacy-ethereum",
      "asset:eurt",
      "asset:veur",
      "eurc-circle",
      "euri-banking-circle",
      "europ-schuman",
      "eurr-stablr",
      "eurs-stasis",
    ].map((assetId, index) => ({ assetId, weight: index === 4 ? 1 : 0 }));
    expect(buildConfigured("deuro-deuro", {
      outputValuation: {
        sourceId: "collateral-positions-api:deuro-bridge-basket:test",
        observedAt: Date.UTC(2026, 9, 10, 12) / 1_000,
        unitValueUsd: 1.15,
        expectedUnitValueUsd: 1.15,
        basketWeights: deuroBasket,
      },
    })).toMatchObject({
      output: {
        kind: "unresolved-basket",
        basketWeights: deuroBasket,
      },
      outputUnitValueUsd: 1.15,
      outputExpectedUnitValueUsd: 1.15,
      allInCostBps: 25,
      scoreEligible: true,
    });
    const witry = buildConfigured("witry-brix");
    expect(witry?.output).toEqual(trackedOutput(["itry-brix"]));
    expect(witry).not.toHaveProperty("outputUnitValueUsd");
    expect(buildConfigured("zys-zephyr-protocol")?.output).toEqual(trackedOutput(["zsd-zephyr-protocol"]));

    const hyusd = buildConfigured("hyusd-hylo");
    expect(hyusd).toMatchObject({ output: { kind: "collateral" }, scoreEligible: false });
    expect(hyusd?.output.assetKeys).toBeUndefined();
    expect(hyusd?.output.trackedAssetIds).toBeUndefined();
  });

  it("derives nothing outside the documented full-supply basis", () => {
    expect(
      deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, provider: "reserve-sync-metadata" }, now),
    ).toBeNull();
    expect(
      deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, capacityProfile: undefined }, now),
    ).toBeNull();
    expect(deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, resolutionState: "impaired" }, now)).toBeNull();
    expect(deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, routeStatus: "degraded" }, now)).toBeNull();
    expect(deriveSupplyModelExitRouteObservation({ ...supplyFullEntry, docs: null }, now)).toBeNull();
    expect(
      deriveSupplyModelExitRouteObservation(
        {
          ...supplyFullEntry,
          capacityProfile: { ...supplyFullEntry.capacityProfile!, scoringUsd: 1_000_000 },
        },
        now,
      ),
    ).toBeNull();
    expect(
      deriveSupplyModelExitRouteObservation(
        {
          ...supplyFullEntry,
          capacityProfile: {
            ...supplyFullEntry.capacityProfile!,
            exitRouteObservations: [deriveSupplyModelExitRouteObservation(supplyFullEntry, now)!],
          },
        },
        now,
      ),
    ).toBeNull();
  });

  it("still derives when the published row scored immediate capacity as zero", () => {
    const observation = deriveSupplyModelExitRouteObservation(
      {
        ...supplyFullEntry,
        capacityProfile: { ...supplyFullEntry.capacityProfile!, scoringUsd: 0 },
      },
      now,
    );
    expect(observation).toMatchObject({
      routeFamily: "issuer-redemption",
      executableUsd: 5_000_000,
      scoreEligible: true,
    });
  });

  it("derives no executable capacity from the live unquantified Solayer sUSD config", async () => {
    const solayerConfig = getRedemptionBackstopConfig("susd-solayer");
    expect(solayerConfig).not.toBeNull();
    expect(solayerConfig?.routeFamily).toBe("stablecoin-redeem");
    expect(solayerConfig?.outputAssets).toEqual(["usdc-circle"]);
    expect(solayerConfig?.settlementModel).toBe("queued");
    expect(solayerConfig?.capacityModel.kind).toBe("unquantified");
    expect(solayerConfig?.v9RouteReviewTerms?.missingScoringFields).toContain("capacity");

    const clockSec = Date.UTC(2026, 9, 15, 12) / 1_000;
    const entry = await buildRedemptionBackstopEntry(
      mockD1Strict([]),
      "susd-solayer",
      solayerConfig!,
      100_000_000,
      null,
      clockSec,
      { reserveSnapshotMetadata: null, exitExecutionReviews: [] },
    );

    expect(entry).toMatchObject({
      stablecoinId: "susd-solayer",
      routeFamily: "stablecoin-redeem",
      settlementModel: "queued",
      outputAssetType: "stable-single",
      resolutionState: "missing-capacity",
      immediateCapacityUsd: null,
      feeModelKind: "fixed-bps",
      capacityProfile: {
        immediateUsd: null,
        eventualUsd: null,
        scoringUsd: null,
        scoringHorizon: "unknown",
      },
      docs: {
        label: solayerConfig!.docs![0]!.label,
        url: solayerConfig!.docs![0]!.url,
        reviewedAt: solayerConfig!.reviewedAt,
        provenance: "config-reviewed",
      },
    });
    expect(entry.capacityProfile?.exitRouteObservations).toBeUndefined();
    expect(deriveSupplyModelExitRouteObservation(entry, clockSec, undefined, solayerConfig!)).toBeNull();
  });
});

describe("reserve-sync observations with tiny live capacity", () => {
  it("publishes a fail-closed observation when scoring capacity is a near-zero USDC payout", () => {
    const originConfig = getRedemptionBackstopConfig("ousd-origin-protocol");
    expect(originConfig).toBeDefined();
    expect(originConfig?.outputAssets).toEqual(["usdc-circle"]);

    const observation = build({
      stablecoinId: "ousd-origin-protocol",
      // The reviewed OUSD route is queued; this pins the near-zero payout rule for an atomic one.
      config: { ...originConfig!, settlementModel: "atomic", v9RouteReviewTerms: undefined },
      capacityProfile: {
        scoringUsd: 0.006695,
        scoringHorizon: "immediate",
        capacityProfileConfidence: "live-direct",
        modeledExitSizeUsd: 5_000_000,
      },
      scoringCapacityUsd: 0.006695,
      supplyUsd: 806_422.8,
      sourceMode: "dynamic",
      capacityConfidence: "live-direct",
      capacityKind: "live-direct",
      freshnessKind: "same-run-onchain",
      evidenceObservedAt: Date.UTC(2026, 6, 13, 10) / 1_000,
      now: Date.UTC(2026, 6, 13, 10, 1) / 1_000,
      resolvedFeeBps: 0,
    });

    expect(observation).toMatchObject({
      routeId: "redemption:ousd-origin-protocol:stablecoin-redeem",
      routeFamily: "protocol-redemption",
      output: { kind: "tracked-stablecoin", trackedAssetIds: ["usdc-circle"] },
      evidenceKind: "onchain-contract-state",
      executableUsd: 0.006695,
      completionRatio: 0.006695 / 5_000_000,
      scoreEligible: true,
    });
  });
});

describe("live queue/proxy capacity-method tier", () => {
  it("keeps an InfiniFi-shaped same-run queue at its measured bound, not atomic completion", () => {
    const now = Date.UTC(2026, 9, 2, 12) / 1000;
    const observation = build({
      stablecoinId: "iusd-infinifi", config: getRedemptionBackstopConfig("iusd-infinifi")!,
      capacityProfile: { ...profile, scoringHorizon: "queued", scoringUsd: 1_250_000 },
      scoringCapacityUsd: 1_250_000, sourceMode: "dynamic", capacityConfidence: "live-proxy",
      capacityKind: "live-queue", freshnessKind: "same-run-onchain",
      evidenceObservedAt: now, now, settlementDelaySec: 7 * 86_400, resolvedFeeBps: 0,
    })!;
    expect(observation.capacityEvidenceTier).toBe("live-queue-proxy");
    expect(observation.confidence).toBe("high");
    expect(observation.evidenceKind).toBe("onchain-contract-state");
    expect(observation.scoreEligible).toBe(false);
    expect(observation.settlementHorizonSec).toBe(7 * 86_400);
    expect(observation.executableUsd).toBe(1_250_000);
    expect(observation.capacityCurve!.find((point) => point.requestedNotionalUsd === 25_000_000)!.executableUsd).toBe(1_250_000);
  });

  it.each(["live-queue", "live-proxy-validated"] as const)(
    "never assigns the live %s tier to absent/future/stale clocks", (capacityKind) => {
      const now = Date.UTC(2026, 9, 2, 12) / 1000;
      for (const evidenceObservedAt of [undefined, Number.NaN, now + 1, now - 7 * 86_400]) {
        const observation = build({ sourceMode: "dynamic", capacityConfidence: "live-proxy",
          capacityKind, freshnessKind: "same-run-onchain", evidenceObservedAt, now })!;
        expect(observation.capacityEvidenceTier).not.toBe("live-queue-proxy");
        expect(observation.scoreEligible).toBe(false);
      }
    },
  );

  it.each([
    { capacityConfidence: "documented-bound" as const, capacityKind: "documented-bound" as const },
    { capacityConfidence: "live-direct" as const, capacityKind: "live-direct" as const },
  ])("never publishes a $capacityKind observation clock later than the run clock", ({ capacityConfidence, capacityKind }) => {
    const now = Date.UTC(2026, 9, 2, 12) / 1000;
    const admitted = build({
      capacityConfidence, capacityKind, freshnessKind: "same-run-onchain", evidenceObservedAt: now - 60, now,
    })!;
    expect(admitted).toMatchObject({ observedAt: now - 60, freshnessSeconds: 60 });

    const future = build({
      capacityConfidence, capacityKind, freshnessKind: "same-run-onchain", evidenceObservedAt: now + 300, now,
    });
    // Withholding a clock the producer cannot admit is fine; publishing it (and
    // reporting a zero-second age) is not: V9 rejects observedAt > its asOf.
    if (future !== null) {
      expect(future.observedAt).toBeLessThanOrEqual(now);
      expect(future.freshnessSeconds).toBe(now - future.observedAt);
    }
  });

  it("keeps live-reserve provenance for live proxy capacity without an admitted evidence clock", async () => {
    const assetId = "usdf-falcon";
    const reviewedAt = Date.parse("2026-03-23T00:00:00.000Z") / 1_000;
    const now = Date.UTC(2026, 9, 30, 12) / 1_000;
    // Falcon's transparency adapter omits snapshot_date, so it emits live-queue
    // capacity with freshnessKind 'unverified' and no evidence clock.
    const snapshot = liveSnapshot(assetId, {
      freshnessMode: "unverified",
      details: {
        freshnessSource: "issuer-api",
        freshnessReason: "Falcon transparency payload did not expose a trustworthy snapshot timestamp",
      },
      redemption: {
        capacityUsd: 10_000_000, capacityKind: "live-queue", freshnessKind: "unverified",
        holderEligibility: "whitelisted-primary", settlementDelaySec: 7 * 86_400,
        sourceUrls: ["https://api.falcon.finance/api/v1/transparency"],
      },
    }, {
      fetchedAt: now - 300, source: "falcon", sourceModel: "dynamic-mix", evidenceClass: "independent",
    });
    const entry = await buildRedemptionBackstopEntry(
      {} as D1Database, assetId, getRedemptionBackstopConfig(assetId)!, 100_000_000, null, now,
      { reserveSnapshotMetadata: snapshot },
    );
    const observation = entry.capacityProfile?.exitRouteObservations?.[0];
    expect(observation).toBeDefined();
    expect(observation!.evidenceKind).not.toBe("documented-terms");
    expect(observation!.observedAt).not.toBe(reviewedAt);
    expect(observation!.observedAt).toBe(0);
  });
});
