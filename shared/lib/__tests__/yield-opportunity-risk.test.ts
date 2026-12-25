import { describe, expect, it } from "vitest";
import {
  assessYieldOpportunityRisk,
  deriveYieldOpportunityClass,
  resolveYieldRowSafety,
  type YieldOpportunityRiskInput,
  type YieldRowSafetyInput,
} from "../yield-opportunity-risk";
import type { YieldSourceRisk } from "../../types/yield";

function completeInput(overrides: Partial<YieldOpportunityRiskInput> = {}): YieldOpportunityRiskInput {
  return {
    opportunityClass: "lending",
    underlyingSafetyScore: 80,
    venueRiskWeighted: 1.3,
    sourceTvlUsd: 5_000_000,
    sourceRisk: null,
    ...overrides,
  };
}

describe("deriveYieldOpportunityClass", () => {
  it("classifies external opportunity yield types", () => {
    expect(deriveYieldOpportunityClass("lending-opportunity")).toBe("lending");
    expect(deriveYieldOpportunityClass("fixed-yield")).toBe("fixed-yield");
    expect(deriveYieldOpportunityClass("structured-tranche")).toBe("structured-tranche");
  });

  it("returns null for holder yield types", () => {
    expect(deriveYieldOpportunityClass("lending-vault")).toBeNull();
    expect(deriveYieldOpportunityClass("rebase")).toBeNull();
    expect(deriveYieldOpportunityClass("nav-appreciation")).toBeNull();
    expect(deriveYieldOpportunityClass("governance-set")).toBeNull();
  });
});

describe("assessYieldOpportunityRisk", () => {
  it("keeps blue-chip venues with deep markets at the underlying safety", () => {
    const result = assessYieldOpportunityRisk(completeInput());
    expect(result).toEqual({
      opportunityClass: "lending",
      underlyingSafetyScore: 80,
      opportunitySafetyScore: 80,
      opportunitySafetyPenalty: 0,
      venueReviewed: true,
      missingCriticalEvidence: [],
    });
  });

  it.each([
    // (4 - 2.0) * 5 = 10 points
    ["deducts safety points for venue risk above the blue-chip threshold", 70, 10, { venueRiskWeighted: 4 }],
    // utilization 6 + access 2 + withdrawal 2 + underlying-dependent 1 = 11
    ["deducts for observed high utilization, access, and withdrawal constraints", 69, 11, {
        sourceRisk: {
          marketUtilizationRatio: 0.98,
          kycRequired: true,
          withdrawalDelaySeconds: 86_400,
          investabilityFlags: ["withdrawals-underlying-dependent"],
        },
      }],
    ["clamps the opportunity safety score at zero", 0, 5, { underlyingSafetyScore: 5, venueRiskWeighted: 5, sourceTvlUsd: 50_000 }],
  ])("%s", (_title, score, penalty, input) => {
    const result = assessYieldOpportunityRisk(completeInput(input));
    expect(result.opportunitySafetyScore).toBe(score);
    expect(result.opportunitySafetyPenalty).toBe(penalty);
  });

  it("deducts for thin market size", () => {
    const result = assessYieldOpportunityRisk(completeInput({ sourceTvlUsd: 90_000 }));
    expect(result.opportunitySafetyScore).toBe(74);
  });

  it("reports an unreviewed venue as missing critical evidence without a score", () => {
    const result = assessYieldOpportunityRisk(completeInput({ venueRiskWeighted: null }));
    expect(result.opportunitySafetyScore).toBeNull();
    expect(result.opportunitySafetyPenalty).toBeNull();
    expect(result.venueReviewed).toBe(false);
    expect(result.missingCriticalEvidence).toEqual(["venue-review"]);
  });

  it("reports unknown market size as missing critical evidence", () => {
    const result = assessYieldOpportunityRisk(completeInput({ sourceTvlUsd: null }));
    expect(result.opportunitySafetyScore).toBeNull();
    expect(result.missingCriticalEvidence).toEqual(["market-size"]);
  });

  it("falls back to sourceRisk market TVL for market size", () => {
    const result = assessYieldOpportunityRisk(
      completeInput({ sourceTvlUsd: null, sourceRisk: { marketTvlUsd: 2_000_000 } }),
    );
    expect(result.opportunitySafetyScore).toBe(80);
    expect(result.missingCriticalEvidence).toEqual([]);
  });

  it("requires market status for structured tranches", () => {
    const missing = assessYieldOpportunityRisk(completeInput({ opportunityClass: "structured-tranche" }));
    expect(missing.missingCriticalEvidence).toEqual(["market-status"]);

    const complete = assessYieldOpportunityRisk(
      completeInput({ opportunityClass: "structured-tranche", sourceRisk: { marketStatus: "normal" } }),
    );
    expect(complete.missingCriticalEvidence).toEqual([]);
    expect(complete.opportunitySafetyScore).toBe(80);
  });
});

describe("resolveYieldRowSafety — canonical ladder (yield v8.33)", () => {
  const lendingRisk: YieldSourceRisk = {
    venueProtocol: "aave-v3",
    venueRiskWeighted: 4,
    marketTvlUsd: 5_000_000,
  };

  function ladderInput(overrides: Partial<YieldRowSafetyInput> = {}): YieldRowSafetyInput {
    return {
      yieldType: "lending-opportunity",
      underlyingSafety: { score: 80, grade: "B" },
      defaultSafetyScore: 40,
      sourceRisk: lendingRisk,
      sourceTvlUsd: 5_000_000,
      ratedProvenance: "cached-publish",
      ...overrides,
    };
  }

  it("substitutes the opportunity score over an observed, rated report card", () => {
    const result = resolveYieldRowSafety(ladderInput());
    // (4 - 2.0) * 5 = 10 points off 80
    expect(result.safetyScore).toBe(70);
    expect(result.safetyProvenance).toBe("opportunity-safety");
    expect(result.safetyReason).toBeNull();
    expect(result.safetyEvidenceObserved).toBe(true);
    expect(result.opportunityEvidenceComplete).toBe(true);
  });

  it("NR-substitution guard: an NR-graded underlying keeps its own unrating", () => {
    const result = resolveYieldRowSafety(ladderInput({ underlyingSafety: { score: 80, grade: "NR" } }));
    expect(result.safetyScore).toBe(80);
    expect(result.safetyGrade).toBe("NR");
    expect(result.safetyProvenance).toBe("cached-publish");
    expect(result.safetyReason).toBe("report-card-grade-not-rated");
    expect(result.safetyEvidenceObserved).toBe(false);
    // The contract is still published, it just does not move the grade.
    expect(result.opportunityRisk?.opportunitySafetyScore).toBe(70);
  });

  it("NR-substitution guard: a missing report card keeps the default safety", () => {
    const result = resolveYieldRowSafety(ladderInput({ underlyingSafety: null }));
    expect(result.safetyScore).toBe(40);
    expect(result.safetyProvenance).toBe("default-safety");
    expect(result.safetyReason).toBe("report-card-score-missing");
  });

  it("venue fallback: an unscored row resolves its venue from the reviewed registry", () => {
    const result = resolveYieldRowSafety(
      ladderInput({ sourceRisk: { marketTvlUsd: 5_000_000 }, venueProtocolHint: "aave-v3" }),
    );
    expect(result.venueRiskWeighted).not.toBeNull();
    expect(result.venueRiskTier).not.toBe("unknown");
    expect(result.opportunityRisk?.venueReviewed).toBe(true);
  });

  it("venue fallback: an unreviewed venue stays unrated rather than guessing", () => {
    const result = resolveYieldRowSafety(
      ladderInput({ sourceRisk: { marketTvlUsd: 5_000_000 }, venueProtocolHint: "obscure-unreviewed-venue" }),
    );
    expect(result.venueRiskTier).toBe("unknown");
    expect(result.safetyScore).toBe(80);
    expect(result.safetyProvenance).toBe("cached-publish");
    expect(result.opportunityEvidenceComplete).toBe(false);
    expect(result.opportunityRisk?.missingCriticalEvidence).toEqual(["venue-review"]);
  });

  it("entry gate: every external-opportunity row is assessed, published contract or not", () => {
    const result = resolveYieldRowSafety(ladderInput({ sourceRisk: null }));
    expect(result.opportunityRisk).not.toBeNull();
    expect(result.sourceRisk?.opportunityRisk).toBe(result.opportunityRisk);
  });

  it("entry gate: holder yield types carry no opportunity contract at all", () => {
    const result = resolveYieldRowSafety(ladderInput({ yieldType: "lending-vault" }));
    expect(result.opportunityRisk).toBeNull();
    expect(result.safetyScore).toBe(80);
    expect(result.safetyProvenance).toBe("cached-publish");
    expect(result.opportunityEvidenceComplete).toBe(true);
  });

  it.each([
    [null, "default-safety", "report-card-score-missing"],
    [{ score: 40, grade: "NR" }, "cached-publish", "report-card-grade-not-rated"],
  ] as const)("preserves Royco underlying unrating for %j", (underlyingSafety, provenance, reason) => {
    const result = resolveYieldRowSafety(ladderInput({
      underlyingSafety, yieldType: "structured-tranche",
      sourceRisk: { trancheSide: "junior", venueProtocol: "royco-dawn", venueRiskWeighted: 3,
        marketStatus: "normal", marketTvlUsd: 2_000_000 },
    }));
    expect(result).toMatchObject({ safetyScore: 40, safetyGrade: "NR", safetyProvenance: provenance,
      safetyReason: reason, safetyEvidenceObserved: false, opportunityEvidenceComplete: true });
    expect(result.opportunityRisk?.opportunitySafetyScore).toBeTypeOf("number");
    expect(result.sourceRisk?.trancheSafetyScore).toBe(result.opportunityRisk?.opportunitySafetyScore);
  });

  it.each([["normal", 40], ["protected", 25], ["critical", 5]] as const)("preserves bespoke Royco penalties with complete %s evidence", (marketStatus, score) => {
    const result = resolveYieldRowSafety(
      ladderInput({
        yieldType: "structured-tranche",
        sourceRisk: {
          trancheSide: "junior",
          venueProtocol: "royco-dawn",
          venueRiskWeighted: 3,
          marketStatus,
          marketTvlUsd: 2_000_000,
        },
      }),
    );
    expect(result.safetyProvenance).toBe("opportunity-safety");
    expect(result.safetyScore).toBe(score);
    expect(result.safetyScore).toBeLessThan(80);
    expect(result.sourceRisk?.trancheSafetyScore).toBe(result.safetyScore);
    expect(result.opportunityRisk?.opportunitySafetyScore).toBe(result.safetyScore);
    expect(result.opportunityRisk?.missingCriticalEvidence).toEqual([]);
  });

  it.each([
    [{ marketStatus: null }, ["market-status"]],
    [{ marketStatus: undefined }, ["market-status"]],
    [{ venueProtocol: "unreviewed-tranche-venue", venueRiskWeighted: null }, ["venue-review"]],
    [{ marketTvlUsd: null }, ["market-size"]],
  ] as const)("withholds Royco judgments when critical evidence is missing: %j", (missing, expected) => {
    const result = resolveYieldRowSafety(ladderInput({
      yieldType: "structured-tranche",
      sourceTvlUsd: null,
      sourceRisk: {
        trancheSide: "junior", venueProtocol: "royco-dawn",
        venueRiskWeighted: 3, marketStatus: "normal", marketTvlUsd: 2_000_000,
        trancheSafetyScore: 47, trancheSafetyPenalty: 33,
        ...missing,
      },
    }));
    expect(result.opportunityEvidenceComplete).toBe(false);
    expect(result.safetyProvenance).toBe("cached-publish");
    expect(result.opportunityRisk).toMatchObject({
      opportunitySafetyScore: null,
      missingCriticalEvidence: [...expected],
    });
  });

  it("caps linked-variant safety by child rating and inherits unrated child status", () => {
    const base = { yieldType: "lending-opportunity" as const, underlyingSafety: { score: 88, grade: "A+" }, sourceTvlUsd: 5e6, sourceRisk: { venueProtocol: "pareto-credit" } };
    expect(resolveYieldRowSafety(ladderInput({ ...base, linkedVariantSafety: { score: 49, grade: "D" } }))).toMatchObject({ safetyScore: 49, safetyGrade: "D", safetyProvenance: "opportunity-safety" });
    expect(resolveYieldRowSafety(ladderInput({ ...base, linkedVariantSafety: { score: null, grade: "NR" } }))).toMatchObject({ safetyGrade: "NR", safetyEvidenceObserved: false });
    expect(resolveYieldRowSafety(ladderInput({ ...base, linkedVariantSafety: { score: null, grade: null, pipelineGap: true } }))).toMatchObject({ safetyProvenance: "safety-snapshot-unavailable", safetyEvidenceObserved: false });
  });

  it("an unavailable safety snapshot strips every safety-derived field", () => {
    const result = resolveYieldRowSafety(
      ladderInput({ underlyingSafety: undefined, safetySnapshotUnavailable: true }),
    );
    expect(result.safetyProvenance).toBe("safety-snapshot-unavailable");
    expect(result.safetyReason).toBe("safety-snapshot-unavailable");
    expect(result.safetyGrade).toBe("NR");
    expect(result.opportunityRisk).toBeNull();
    expect(result.sourceRisk?.trancheSafetyScore).toBeNull();
    expect(result.sourceRisk?.underlyingSafetyScore).toBeNull();
  });

  it("differs between write and read paths only in the rated provenance label", () => {
    const write = resolveYieldRowSafety(
      ladderInput({ underlyingSafety: { score: 80, grade: "NR" }, ratedProvenance: "cached-publish" }),
    );
    const read = resolveYieldRowSafety(
      ladderInput({ underlyingSafety: { score: 80, grade: "NR" }, ratedProvenance: "live-report-card" }),
    );
    expect(write.safetyProvenance).toBe("cached-publish");
    expect(read.safetyProvenance).toBe("live-report-card");
    expect({ ...write, safetyProvenance: null }).toEqual({ ...read, safetyProvenance: null });
  });
});
