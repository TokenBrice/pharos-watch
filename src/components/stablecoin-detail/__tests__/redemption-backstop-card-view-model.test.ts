import { describe, expect, it } from "vitest";
import { buildRedemptionBackstopCardViewModel } from "../redemption-backstop-card-view-model";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import { getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { REDEMPTION_SETTLEMENT_LABELS } from "@shared/lib/classification";

const BASE_ENTRY: RedemptionBackstopEntry = {
  stablecoinId: "test-usd",
  score: 72,
  dexLiquidityScore: 51,
  accessScore: 70,
  settlementScore: 80,
  executionCertaintyScore: 75,
  capacityScore: 65,
  outputAssetQualityScore: 90,
  costScore: 85,
  routeFamily: "stablecoin-redeem",
  accessModel: "permissionless-onchain",
  settlementModel: "atomic",
  executionModel: "deterministic-onchain",
  outputAssetType: "stable-single",
  provider: "test-provider",
  sourceMode: "dynamic",
  resolutionState: "resolved",
  routeStatus: "open",
  routeStatusSource: "protocol-api",
  holderEligibility: "any-holder",
  capacityConfidence: "live-direct",
  capacitySemantics: "immediate-bounded",
  feeConfidence: "fixed",
  feeModelKind: "fixed-bps",
  modelConfidence: "high",
  immediateCapacityUsd: 5_000_000,
  immediateCapacityRatio: 0.1,
  feeBps: 0,
  queueEnabled: false,
  methodologyVersion: "1.4",
  updatedAt: 1_765_000_000,
  capsApplied: [],
};

function entry(overrides: Partial<RedemptionBackstopEntry> = {}): RedemptionBackstopEntry {
  return {
    ...BASE_ENTRY,
    ...overrides,
  };
}

function telemetryValue(
  viewModel: ReturnType<typeof buildRedemptionBackstopCardViewModel>,
  label: string,
): string | undefined {
  return viewModel.telemetryContext.find((item) => item.label === label)?.value;
}

describe("buildRedemptionBackstopCardViewModel", () => {
  it.each([
    { stablecoinId: "fusd-finchain", businessDays: 3 },
    { stablecoinId: "brlv-crown", businessDays: 3 },
    { stablecoinId: "ousd-open-standard", businessDays: null },
  ])("does not infer an elapsed completion maximum for $stablecoinId", ({ stablecoinId, businessDays }) => {
    const config = getRedemptionBackstopConfig(stablecoinId)!;
    expect(config.settlementModel).toBe("days");
    if (businessDays != null) {
      expect(config.v9RouteReviewTerms?.businessDayTerms).toMatchObject({ businessDays, conditional: true });
    } else {
      expect(config.v9RouteReviewTerms?.settlementDelaySec).toBeUndefined();
      expect(config.v9RouteReviewTerms?.businessDayTerms).toBeUndefined();
    }
    const viewModel = buildRedemptionBackstopCardViewModel(entry({
      stablecoinId, settlementModel: config.settlementModel, settlementDelaySec: undefined,
      notes: config.notes,
    }));
    expect(viewModel.settlementLabel).toBe(REDEMPTION_SETTLEMENT_LABELS.days);
    expect(viewModel.settlementLabel).toBe("Multi-day");
    expect(telemetryValue(viewModel, "Live delay")).toBeUndefined();
    expect(viewModel.filteredNotes).toEqual(expect.arrayContaining(config.notes ?? []));
  });

  it("formats immediate capacity, scoring horizon, and telemetry context", () => {
    const viewModel = buildRedemptionBackstopCardViewModel(
      entry({
        immediateCapacityUsd: 4_250_000,
        immediateCapacityRatio: 0.085,
        routeExitCorrelation: "independent-issuer-rail",
        capacityProfile: {
          immediateUsd: 4_250_000,
          dailyLimitUsd: 1_500_000,
          queuedUsd: 12_000_000,
          eventualUsd: 30_000_000,
          scoringUsd: 1_500_000,
          scoringHorizon: "daily",
          capacityProfileConfidence: "live-direct",
          modeledExitSizeUsd: 2_000_000,
        },
        eventualRedeemabilityScore: 88,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-api",
        settlementDelaySec: 90 * 60,
        queueDepthUsd: 9_500_000,
        dailyLimitUsd: 1_500_000,
        minRedeemUsd: 100_000,
      }),
    );

    expect(viewModel.capacitySummary).toMatchObject({
      title: "Daily Capacity",
      headline: "$1.5M",
    });
    expect(viewModel.capacitySummary.detail).toContain("Live direct redemption telemetry.");
    expect(viewModel.capacitySummary.detail).toContain("Current modeled capacity is daily-limited.");
    expect(viewModel.routeExitCorrelationLabel).toBe("independent issuer rail");
    expect(telemetryValue(viewModel, "Horizon")).toBe("daily");
    expect(telemetryValue(viewModel, "Scoring capacity")).toBe("$1.5M");
    expect(telemetryValue(viewModel, "Eventual capacity")).toBe("$30.0M");
    expect(telemetryValue(viewModel, "Queued capacity")).toBeUndefined();
    expect(telemetryValue(viewModel, "Modeled exit")).toBe("$2.0M");
    expect(telemetryValue(viewModel, "Eventual score")).toBe("88/100");
    expect(telemetryValue(viewModel, "Capacity evidence")).toBe("live direct bounded");
    expect(telemetryValue(viewModel, "Freshness")).toBe("same run api");
    expect(telemetryValue(viewModel, "Live delay")).toBe("2h");
    expect(telemetryValue(viewModel, "Queue depth")).toBe("$9.5M");
    expect(telemetryValue(viewModel, "Daily limit")).toBe("$1.5M");
    expect(telemetryValue(viewModel, "Minimum redeem")).toBe("$100.0K");
  });

  it("uses capacity profile scoring amount as the fallback headline capacity", () => {
    const viewModel = buildRedemptionBackstopCardViewModel(
      entry({
        immediateCapacityUsd: null,
        immediateCapacityRatio: null,
        capacityConfidence: "documented-bound",
        capacityProfile: {
          scoringUsd: 750_000,
          scoringHorizon: "queued",
          capacityProfileConfidence: "documented-bound",
          modeledExitSizeUsd: 2_500_000,
        },
      }),
    );

    expect(viewModel.capacitySummary).toMatchObject({
      title: "Immediate Capacity",
      headline: "$750.0K",
    });
    expect(viewModel.capacitySummary.detail).toContain("Reviewed documented redemption bound.");
    expect(viewModel.capacitySummary.detail).toContain("Current modeled immediate redeemable capacity.");
    expect(telemetryValue(viewModel, "Modeled exit")).toBe("$2.5M");
  });

  it("does not title a live-queue route as queue-bounded capacity or repeat the queue amount", () => {
    const viewModel = buildRedemptionBackstopCardViewModel(entry({
      capacitySemantics: "immediate-bounded",
      capacityConfidence: "live-proxy",
      capacityKind: "live-queue",
      immediateCapacityUsd: 12_399_245.851019,
      immediateCapacityRatio: null,
      queueDepthUsd: 0,
      capacityProfile: {
        immediateUsd: 12_399_245.851019,
        queuedUsd: 0,
        scoringUsd: 12_399_245.851019,
        scoringHorizon: "queued",
        capacityProfileConfidence: "live-proxy",
      },
    }));

    expect(viewModel.capacitySummary).toMatchObject({
      title: "Immediate Capacity",
      headline: "$12.4M",
    });
    expect(viewModel.capacitySummary.detail).toContain("Current modeled immediate redeemable capacity.");
    expect(telemetryValue(viewModel, "Queued capacity")).toBeUndefined();
    expect(telemetryValue(viewModel, "Queue depth")).toBe("$0.0");
  });

  it.each([
    { horizon: "immediate", immediateUsd: 0, scoringUsd: null },
    { horizon: "immediate", immediateUsd: null, scoringUsd: 0 },
    { horizon: "daily", immediateUsd: 5_000_000, scoringUsd: 0 },
    { horizon: "queued", immediateUsd: null, scoringUsd: 0 },
  ] as const)("displays observed zero $horizon capacity with an unavailable supply ratio", ({ horizon, immediateUsd, scoringUsd }) => {
    const viewModel = buildRedemptionBackstopCardViewModel(entry({
      immediateCapacityUsd: immediateUsd,
      immediateCapacityRatio: null,
      capacityProfile: { immediateUsd, scoringUsd, scoringHorizon: horizon, capacityProfileConfidence: "live-direct" },
    }));
    // Missing and observed-zero denominators both publish a null ratio, not a
    // reason to erase an independently observed absolute capacity of zero.
    expect(viewModel.capacitySummary.headline).toBe("$0.0");
  });

  it("keeps null absolute capacity unavailable instead of inventing zero", () => {
    const viewModel = buildRedemptionBackstopCardViewModel(entry({
      immediateCapacityUsd: null, immediateCapacityRatio: null,
      capacityProfile: { scoringUsd: null, scoringHorizon: "unknown", capacityProfileConfidence: "heuristic" },
    }));
    expect(viewModel.capacitySummary.headline).toBe("Unavailable");
  });

  it("describes a measured delayed inventory bound", () => {
    const viewModel = buildRedemptionBackstopCardViewModel(entry({
      capacitySemantics: "eventual-only", capacityKind: "documented-bound",
      immediateCapacityUsd: null, immediateCapacityRatio: null,
      capacityProfile: { eventualUsd: 10_000_000, scoringUsd: 10_000_000, scoringHorizon: "eventual", capacityProfileConfidence: "documented-bound" },
    }));
    expect(viewModel.capacitySummary).toMatchObject({
      headline: "$10.0M",
      detail: expect.stringContaining("Measured inventory"),
    });
  });

  it.each([30_000_000, 0])("shows admitted full-supply eventual capacity of %s", (eventualUsd) => {
    const viewModel = buildRedemptionBackstopCardViewModel(entry({
      capacityBasis: "issuer-term-redemption",
      capacitySemantics: "eventual-only", immediateCapacityUsd: null, immediateCapacityRatio: null,
      capacityProfile: { eventualUsd, scoringUsd: null, scoringHorizon: "eventual", capacityProfileConfidence: "documented-bound" },
    }));
    expect(viewModel.capacitySummary.headline).toBe(eventualUsd === 0 ? "$0.0" : "$30.0M");
    expect(viewModel.capacitySummary.detail).toContain("eventual redeemability of current supply");
  });

  it.each([
    { name: "unquantified", horizon: "unknown", amount: null, resolutionState: "missing-capacity", rejection: undefined },
    { name: "missing full-supply amount", horizon: "eventual", amount: null, resolutionState: "resolved", rejection: undefined },
    { name: "rejected bound", horizon: "eventual", amount: 30_000_000, resolutionState: "resolved", rejection: "redeemable-capacity-unobserved" },
    { name: "failed bound", horizon: "eventual", amount: 30_000_000, resolutionState: "failed", rejection: undefined },
  ] as const)("does not imply full-supply capacity for $name", ({ horizon, amount, resolutionState, rejection }) => {
    const viewModel = buildRedemptionBackstopCardViewModel(entry({
      score: resolutionState === "resolved" ? 72 : null,
      capacitySemantics: "eventual-only", immediateCapacityUsd: null, immediateCapacityRatio: null,
      resolutionState, capacityRejectionReason: rejection,
      capacityProfile: {
        immediateUsd: null, eventualUsd: amount, scoringUsd: null,
        scoringHorizon: horizon, capacityProfileConfidence: "heuristic",
      },
    }));
    expect(viewModel.capacitySummary.headline).toBe("Not separately quantified");
    expect(viewModel.capacitySummary.detail).not.toContain("eventual redeemability of current supply");
  });

  it("does not invent supply-wide capacity for the configured XGZ physical-delivery route", () => {
    const config = getRedemptionBackstopConfig("xgz-goldzip")!;
    expect(config.capacityModel.kind).toBe("unquantified");
    const viewModel = buildRedemptionBackstopCardViewModel(entry({
      stablecoinId: "xgz-goldzip",
      routeFamily: config.routeFamily, outputAssetType: config.outputAssetType,
      score: null, resolutionState: "missing-capacity", capacityConfidence: "heuristic",
      capacitySemantics: "eventual-only", immediateCapacityUsd: null, immediateCapacityRatio: null,
      capacityProfile: {
        immediateUsd: null, scoringUsd: null, eventualUsd: null,
        scoringHorizon: "unknown", capacityProfileConfidence: "heuristic",
      },
    }));
    expect(viewModel.capacitySummary.headline).toBe("Not separately quantified");
    expect(viewModel.capacitySummary.detail).not.toContain("eventual redeemability of current supply");
  });

  it("formats fixed, zero, formula, documented-variable, and undisclosed fee summaries", () => {
    expect(buildRedemptionBackstopCardViewModel(entry({ feeBps: 0 })).feeSummary).toMatchObject({
      headline: "0 bps (0.00%)",
      detail: "No fixed redemption fee is modeled for this route.",
    });

    expect(buildRedemptionBackstopCardViewModel(entry({ feeBps: 12.5 })).feeSummary).toMatchObject({
      headline: "12.5 bps (0.13%)",
      detail: "Pharos models this route with a fixed bounded redemption fee.",
    });

    expect(
      buildRedemptionBackstopCardViewModel(
        entry({
          feeBps: null,
          feeModelKind: "formula",
          feeConfidence: "formula",
          feeDescription: "baseRate + 50 bps minimum",
        }),
      ).feeSummary,
    ).toMatchObject({
      headline: "baseRate + 50 bps minimum",
      detail: "Protocol or issuer docs publish a fee formula rather than a single fixed bps rate.",
    });

    const liveFormula = buildRedemptionBackstopCardViewModel(
      entry({
        feeBps: 52,
        feeModelKind: "formula",
        feeConfidence: "formula",
        feeDescription: "Minimum 50 bps plus live baseRate.",
      }),
    );
    expect(liveFormula.feeSummary).toMatchObject({
      headline: "52 bps current (0.52%)",
      detail:
        "Minimum 50 bps plus live baseRate. Current live telemetry resolved this formula to the displayed bps value.",
    });
    expect(liveFormula.scoreBreakdown.cost.suffix).toBe(" (52 bps current)");

    expect(
      buildRedemptionBackstopCardViewModel(
        entry({
          feeBps: null,
          feeModelKind: "documented-variable",
          feeConfidence: "formula",
          feeDescription: "Redemption fee depends on utilization.",
        }),
      ).feeSummary,
    ).toMatchObject({
      headline: "Redemption fee depends on utilization.",
      detail:
        "Protocol or issuer docs publish fee logic, but it is variable, conditional, or not a single fixed bps value.",
    });

    expect(
      buildRedemptionBackstopCardViewModel(
        entry({
          feeBps: null,
          feeModelKind: "undisclosed-reviewed",
          feeConfidence: "undisclosed-reviewed",
          feeDescription: undefined,
        }),
      ).feeSummary,
    ).toMatchObject({
      headline: "Reviewed, but not published",
      detail: "Public route docs were reviewed, but they do not publish a bounded numeric redemption fee.",
    });
  });

  it("removes only the redundant modeled-supply note and keeps substantive warnings", () => {
    const viewModel = buildRedemptionBackstopCardViewModel(
      entry({
        capacitySemantics: "eventual-only",
        immediateCapacityUsd: null,
        immediateCapacityRatio: null,
        freshnessKind: "unverified",
        liveHolderEligibility: "pre-incident-holder",
        notes: [
          "Stale live capacity telemetry was ignored by the runtime adapter",
          "Modeled as eventual redeemability of current supply; immediate liquidity is not separately quantified",
          "Redeemability suspended pending issuer review",
        ],
      }),
    );

    expect(viewModel.capacitySummary).toMatchObject({
      title: "Eventual Redeemability",
      headline: "Not separately quantified",
    });
    expect(telemetryValue(viewModel, "Freshness")).toBe("unverified");
    expect(telemetryValue(viewModel, "Live eligibility")).toBe("pre incident holder");
    expect(viewModel.filteredNotes).toEqual([
      "Stale live capacity telemetry was ignored by the runtime adapter",
      "Redeemability suspended pending issuer review",
    ]);
  });

  it("keeps every note when capacity is not eventual-only", () => {
    expect(
      buildRedemptionBackstopCardViewModel(
        entry({
          capacitySemantics: "immediate-bounded",
          notes: [
            "Modeled as eventual redeemability of current supply; immediate liquidity is not separately quantified",
            "Redeemability suspended pending issuer review",
          ],
        }),
      ).filteredNotes,
    ).toEqual([
      "Modeled as eventual redeemability of current supply; immediate liquidity is not separately quantified",
      "Redeemability suspended pending issuer review",
    ]);
  });

  it("omits unmeasured cost scenarios and the docs age instead of scoring them zero", () => {
    const viewModel = buildRedemptionBackstopCardViewModel(
      entry({
        costScenarioScores: { retail: 0, activeUser: null, institutional: 55 },
        confidenceDetails: {
          capacityEvidenceQuality: 0,
          feeEvidenceQuality: 70,
          routeStatusFreshness: 80,
          holderCohortBreadth: 60,
          sourceQuality: 95,
          reviewedDocAgeDays: null,
          reasons: [],
        },
      }),
    );

    expect(viewModel.costScenarioContext).toEqual([
      { label: "Retail cost", value: "0/100" },
      { label: "Institutional cost", value: "55/100" },
    ]);
    expect(viewModel.confidenceContext.map((item) => item.label)).not.toContain("Reviewed docs age");
    expect(viewModel.confidenceContext[0]).toEqual({ label: "Capacity evidence", value: "0/100" });
  });

  it("maps docs provenance labels", () => {

    const provenanceCases = [
      ["config-reviewed", "Reviewed route source"],
      ["live-reserve-display", "Fallback live reserve source"],
      ["proof-of-reserves", "Fallback proof-of-reserves source"],
      ["preferred-link", "Fallback project link"],
    ] as const;
    for (const [provenance, label] of provenanceCases) {
      expect(
        buildRedemptionBackstopCardViewModel(
          entry({
            docs: {
              reviewedAt: "2026-05-24",
              provenance,
              sources: [
                {
                  label: "Fixture source",
                  url: "https://example.com/redemption",
                  supports: ["route", "capacity"],
                },
              ],
            },
          }),
        ),
      ).toMatchObject({
        docsReviewedAt: "2026-05-24",
        docsProvenanceLabel: label,
        docSources: [
          {
            label: "Fixture source",
            url: "https://example.com/redemption",
            supports: "route, capacity",
          },
        ],
      });
    }

    expect(
      buildRedemptionBackstopCardViewModel(
        entry({
          docs: {
            label: "Legacy source",
            url: "https://example.com/legacy",
          },
        }),
      ).docSources,
    ).toEqual([
      {
        label: "Legacy source",
        url: "https://example.com/legacy",
        supports: null,
      },
    ]);
  });

  it("explains non-rated score states and exposes score breakdown labels", () => {
    const missingCache = buildRedemptionBackstopCardViewModel(
      entry({
        score: null,
        resolutionState: "missing-cache",
        sourceMode: "static",
        modelConfidence: "low",
        feeBps: 5,
      }),
    );

    expect(missingCache.title).toBe("Redemption route");
    expect("showExitScore" in missingCache).toBe(false);
    expect(missingCache.modelConfidenceLabel).toBe("Confidence: low");
    expect(missingCache.resolutionSummary).toContain("current stablecoins snapshot did not contain the asset");
    expect(missingCache.scoreBreakdown.access.label).toBe("Access score");
    expect(missingCache.scoreBreakdown.settlement.label).toBe("Settlement");
    expect(missingCache.scoreBreakdown.execution.label).toBe("Execution");
    expect(missingCache.scoreBreakdown.capacity.label).toBe("Capacity");
    expect(missingCache.scoreBreakdown.outputQuality.label).toBe("Output quality");
    expect(missingCache.scoreBreakdown.cost.label).toBe("Cost");
    expect(missingCache.scoreBreakdown.cost.suffix).toBe(" (5 bps)");

    expect(
      buildRedemptionBackstopCardViewModel(entry({ resolutionState: "missing-capacity" })).resolutionSummary,
    ).toContain("could not resolve enough capacity data");
    expect(buildRedemptionBackstopCardViewModel(entry({ resolutionState: "failed" })).resolutionSummary).toContain(
      "failed to resolve a usable redemption score",
    );
    expect(
      buildRedemptionBackstopCardViewModel(
        entry({
          resolutionState: "impaired",
          routeStatus: "paused",
          routeStatusReason: "Issuer paused primary redemption while reserves are reconciled.",
        }),
      ),
    ).toMatchObject({
      showRouteStatusBadge: true,
      routeStatusLabel: "paused",
      resolutionSummary: "Issuer paused primary redemption while reserves are reconciled.",
    });
    const stale = buildRedemptionBackstopCardViewModel(entry({
      resolutionState: "impaired", routeStatus: "paused", routeStatusReason: "adverse-status-stale", notes: ["adverse-status-stale"],
    }));
    expect(stale.resolutionSummary).toContain("not been re-confirmed by fresh evidence");
    expect(JSON.stringify(stale)).not.toContain("adverse-status-stale");
  });

  it("states the producer's route modality for an unproven settlement bound instead of a generic capacity gap", () => {
    const flagged = buildRedemptionBackstopCardViewModel(
      entry({
        score: null,
        capacityScore: null,
        resolutionState: "missing-capacity",
        settlementModel: "queued",
        routeStatus: "open",
        routeStatusReason:
          "Ember withdrawal requests are open onchain and redeem to USDC at the vault's NAV share price, but settlement is operator-batched with no proven <=300-second completion bound",
        capacityProfile: {
          immediateUsd: null,
          scoringUsd: null,
          settlementBoundUnproven: true,
          scoringHorizon: "unknown",
          capacityProfileConfidence: "live-direct",
        },
      }),
    );

    expect(flagged.resolutionSummary).toContain("redeem to USDC");
    expect(flagged.resolutionSummary).toContain("operator-batched with no proven <=300-second completion bound");
    expect(flagged.resolutionSummary).toContain("unrated rather than scored zero");

    // Without the marker, the generic missing-capacity copy is unchanged.
    expect(
      buildRedemptionBackstopCardViewModel(entry({ resolutionState: "missing-capacity" })).resolutionSummary,
    ).toContain("could not resolve enough capacity data");
  });

  it("describes the fallback unproven-bound modality as a request/claim rail without asserting operator batching", () => {
    // No producer routeStatusReason: the card must fall back to copy that is
    // neutral about who moves settlement forward. Operator batching is a
    // per-rail fact (true for eEARN, false for holder-initiated request/claim
    // rails like sUSN's WithdrawalHandler), so the fallback may not assert it.
    const fallback = buildRedemptionBackstopCardViewModel(
      entry({
        score: null,
        capacityScore: null,
        resolutionState: "missing-capacity",
        settlementModel: "queued",
        routeStatus: "open",
        capacityProfile: {
          immediateUsd: null,
          scoringUsd: null,
          settlementBoundUnproven: true,
          scoringHorizon: "unknown",
          capacityProfileConfidence: "live-direct",
        },
      }),
    );

    expect(fallback.resolutionSummary).toContain("request-and-claim (queued withdrawal) process");
    expect(fallback.resolutionSummary).toContain("no settlement completion bound is proven");
    expect(fallback.resolutionSummary).toContain("unrated rather than scored zero");
    expect(fallback.resolutionSummary).not.toContain("operator-batched");
    expect(fallback.resolutionSummary).not.toContain("operator batch");
  });
});
