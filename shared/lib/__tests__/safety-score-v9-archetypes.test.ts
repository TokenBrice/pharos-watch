import { describe, expect, it } from "vitest";
import type { V9FactGapV2, V9FactGapV3 } from "../../types/safety-score-v9-facts";
import type { V9BackingAssetInput, V9MechanismFactV1 } from "../safety-score-v9/backing-primitives";
import { V9MechanismRiskReviewSchema, type V9FiatCashMechanismRiskReview } from "../../types/safety-score-v9-backing";
import { evaluateV9Backing, type V9MechanismRiskReview } from "../safety-score-v9/archetypes";
import { unknownQuality, V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";

import { evaluateV9ReserveExposures } from "../safety-score-v9/backing";
import { asset as backingAsset, exposure, knownStatus, missingMechanism } from "./safety-score-v9-backing.test-support";
import { createUnavailableV9BackingResult } from "../safety-score-v9/archetypes/evaluation";
import { evaluateV9AlgorithmicBacking as algorithmic } from "../safety-score-v9/archetypes/algorithmic";
import { evaluateV9RwaCreditFundBacking as rwa } from "../safety-score-v9/archetypes/rwa-credit-fund";
import { evaluateV9SyntheticDeltaNeutralBacking as synthetic } from "../safety-score-v9/archetypes/synthetic-delta-neutral";

function unmeasuredMetric(state: "unavailable" | "not-applicable", rationale: string, evidenceRefIds: string[]) {
  return { state, rationale, evidenceRefIds };
}

function exclusionGap(cause: "A" | "B"): V9FactGapV3 {
  const gap = missingMechanism("mechanism-risk-review", `gap:${cause}`, "mechanism.required", "Missing exact mechanism factor").gap;
  return {
    ...gap,
    responsibility: cause === "A" ? "producer-failed" : "public-data-uncurated",
    causeProof: cause === "A" ? {
      cause, producerState: "producer-failed", sourceId: "mechanism-reader",
      sourceGenerationId: "fixture:g1", observedAtSec: 1, rejectionCode: "read-failed", evidenceRefIds: ["attempt:g1"],
    } : {
      cause, classificationId: "research:mechanism", reviewedAt: "2026-10-01T00:00:00Z", reviewer: "fixture",
      assertion: "required-data-public", evidenceRefIds: ["research:mechanism"],
      sources: [{ url: "https://example.com/report", observedAt: "2026-10-01T00:00:00Z",
        datumAsOf: "2026-10-01", location: "Mechanism factors", excerpt: "Current mechanism facts are public.",
        assertion: "The exact mechanism factors are public but uncurated." }],
    },
  };
}

describe("v10.01 mechanism factor admission", () => {
  it.each(["A", "B"] as const)("returns no numeric backing when every factor is %s, without inventing NR or 95", cause => {
    const gap = exclusionGap(cause);
    const status = { ...knownStatus("review"), observationState: "missing" as const, gapIds: [gap.gapId] };
    const result = createUnavailableV9BackingResult({
      ...backingAsset([], [gap]), reserveStatus: status, reserveResiduals: [{ residualId: "whole-book", weight: 1, status }],
    }, { archetype: "fiat-cash", mechanismRiskReview: { status, review: null } }, V9_CANDIDATE_POLICY_V1);
    expect(result).toMatchObject({ rateability: "rateable", score: null, aggregationDisposition: "excluded-a-b", limitedEvidenceCauses: [] });
    expect(result.contributions.every(row => row.score === null && row.effectiveScoringWeight === 0)).toBe(true);
  });

  it.each(["A", "B"] as const)("renormalizes %s assurance shares without borrowing covered identity or moving whole-book shares", cause => {
    const excluded = exclusionGap(cause);
    const unknown = missingMechanism("assurance-and-reconciliation", "gap:unknown", "mechanism.required", "Unresearched financial-report remainder");
    const result = evaluateV9Backing(asset([excluded, unknown.gap]), {
      ...reviews["fiat-cash"],
      assuranceAndReconciliation: {
        ...strongFact("assurance"),
        scopedAssessments: [
          { scopeId: "covered", share: 0.6, quality: "strong", status: knownStatus("covered") },
          { scopeId: "public-or-failed", share: 0.25, quality: null,
            status: { ...unknown.fact.status, gapIds: [excluded.gapId] } },
          { scopeId: "unknown", share: 0.15, quality: null, status: unknown.fact.status },
        ],
      },
    }, V9_CANDIDATE_POLICY_V1);
    const included = result.contributions.find(row => row.componentKey === "mechanism:assurance-and-reconciliation:scope:covered")!;
    const omitted = result.contributions.find(row => row.componentKey === "mechanism:assurance-and-reconciliation:scope:public-or-failed")!;
    const bounded = result.contributions.find(row => row.componentKey === "mechanism:assurance-and-reconciliation:scope:unknown")!;
    expect(included).toMatchObject({ score: 95, wholeAssetWeight: 0.6 });
    expect(omitted).toMatchObject({ score: null, wholeAssetWeight: 0.25, effectiveScoringWeight: 0, cause });
    expect(bounded).toMatchObject({ score: unknownQuality("backing", "U"), wholeAssetWeight: 0.15, cause: "U" });
    expect(included.effectiveScoringWeight / bounded.effectiveScoringWeight).toBeCloseTo(4, 12);
    expect(result.contributions.reduce((sum, row) => sum + row.effectiveScoringWeight, 0)).toBeCloseTo(1, 12);
    expect(result.contributions.reduce((sum, row) => sum + (row.score ?? 0) * row.effectiveScoringWeight, 0)).toBeCloseTo(result.score!, 12);
    expect(result.limitedEvidenceCauses).toEqual(["U"]);
    expect(result.structuralReasons).toEqual([]);
  });

  it.each((["failed", "weak", "strong"] as const).flatMap((quality) =>
    (["A", "B", "C", "U"] as const).map((cause) => ({ quality, cause })),
  ))("retains supported $quality and independent $cause constraints on one mechanism component", ({ quality, cause }) => {
    const unknown = missingMechanism("insurance", `gap:${cause}`, "mechanism.required", "Unavailable insurance");
    const gap: V9FactGapV3 = cause === "A" || cause === "B" ? exclusionGap(cause) : {
      ...unknown.gap, responsibility: cause === "C" ? "issuer-undisclosed" : "unresearched",
      causeProof: cause === "U" ? { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] } : {
        cause: "C", classificationId: "research:insurance", proofOrigin: "typed-review", reviewedAt: "2026-10-01",
        assertion: "researched-nondisclosure", evidenceRefIds: ["research:insurance"],
        rationale: "Current issuer sources do not publish insurance terms.",
        sources: [{ url: "https://example.com/insurance", location: "Insurance",
          excerpt: "Insurance terms are not disclosed.", assertion: "The exact insurance terms are undisclosed." }],
      },
    };
    const excludedSibling = cause === "C" ? exclusionGap("A") : null;
    const result = evaluateV9Backing(asset(excludedSibling === null ? [gap] : [gap, excludedSibling]), {
      ...reviews["fiat-cash"],
      custodyContinuity: {
        ...unknown.fact,
        constraints: [
          { factKey: "custody", quality, status: knownStatus("evidence:custody") },
          { factKey: "insurance", quality: null, status: { ...unknown.fact.status, gapIds: [gap.gapId] } },
          ...(excludedSibling === null ? [] : [{
            factKey: "pipeline-sibling", quality: null,
            status: { ...unknown.fact.status, gapIds: [excludedSibling.gapId] },
          }]),
        ],
      },
    }, V9_CANDIDATE_POLICY_V1);
    const row = result.contributions.find((entry) => entry.componentKey === "mechanism:custody-continuity")!;
    const knownQuality = quality === "failed" ? 10 : quality === "weak" ? 35 : 95;
    expect(row.score).toBe(cause === "A" || cause === "B" ? knownQuality : Math.min(knownQuality, unknownQuality("backing", cause)));
    expect(row.observationState).not.toBe("known");
    expect(row.factors).toContainEqual(expect.objectContaining({
      componentKey: "mechanism:custody-continuity:factor:insurance", cause, causeGapIds: [gap.gapId],
      score: cause === "A" || cause === "B" ? null : unknownQuality("backing", cause),
      effectiveScoringWeight: cause === "A" || cause === "B" ? 0 : 1,
    }));
    expect(row.factors).toContainEqual(expect.objectContaining({
      componentKey: "mechanism:custody-continuity:factor:custody", score: knownQuality,
      cause: quality === "failed" ? "D" : null,
    }));
    if (excludedSibling !== null) expect(row.factors).toContainEqual(expect.objectContaining({
      componentKey: "mechanism:custody-continuity:factor:pipeline-sibling", cause: "A",
      score: null, effectiveScoringWeight: 0, causeGapIds: [excludedSibling.gapId],
    }));
  });

  it("keeps researched C and unresearched U at ordinary minima while attributing a separately proved failure only to D", () => {
    const claim = missingMechanism("claim-and-segregation", "gap:researched-claim", "fiat.claim.required", "Exact claim is undisclosed");
    const gap: V9FactGapV3 = {
      ...claim.gap, responsibility: "issuer-undisclosed",
      causeProof: {
        cause: "C", classificationId: "research:claim", proofOrigin: "typed-review", reviewedAt: "2026-10-01",
        assertion: "researched-nondisclosure", evidenceRefIds: ["research:claim"],
        rationale: "Current primary disclosure does not publish the exact holder claim.",
        sources: [{ url: "https://example.com/claim", location: "Holder rights",
          excerpt: "The report lists portfolio assets, not holder-level claim terms.",
          assertion: "The exact current required holder claim is undisclosed." }],
      },
    };
    const assurance = missingMechanism("assurance-and-reconciliation", "gap:assurance-u", "mechanism.required", "Unresearched assurance");
    const result = evaluateV9Backing(asset([gap, assurance.gap]), {
      ...reviews["fiat-cash"], claimAndSegregation: claim.fact,
      custodyContinuity: { ...strongFact("known-bad-custody"), quality: "failed" },
      assuranceAndReconciliation: assurance.fact,
    }, V9_CANDIDATE_POLICY_V1);
    expect(result.rateability).toBe("rateable");
    expect(result.contributions.find(row => row.componentKey === "mechanism:claim-and-segregation"))
      .toMatchObject({ score: 35, cause: "C", scoringDisposition: "bounded-uncertainty", causeGapIds: [gap.gapId] });
    expect(result.contributions.find(row => row.componentKey === "mechanism:assurance-and-reconciliation"))
      .toMatchObject({ score: unknownQuality("backing", "U"), cause: "U", scoringDisposition: "bounded-uncertainty" });
    expect(result.contributions.find(row => row.componentKey === "mechanism:custody-continuity"))
      .toMatchObject({ score: 10, cause: "D", scoringDisposition: "measured-adverse" });
    expect(result.contributions.reduce((sum, row) => sum + (row.score ?? 0) * row.effectiveScoringWeight, 0)).toBeCloseTo(result.score!, 12);
    expect(result.limitedEvidenceCauses).toEqual(["C", "D", "U"]);
    expect(result.structuralReasons).toEqual([expect.objectContaining({
      pathKey: "mechanism:custody-continuity", responsibility: "measured-adverse",
      evidenceRefIds: ["evidence:known-bad-custody"],
    })]);
  });
});

describe("v10.01 independently measured structural evidence", () => {
  it("retains pinned CDP liquidation adversity even when the qualitative mechanism remains unknown", () => {
    const unknown = missingMechanism("liquidation-mechanics", "gap:liquidation", "mechanism.required", "Mechanism quality is unresearched");
    const review = { ...reviews.cdp, liquidationMechanics: unknown.fact, liquidationCapacityRatio: 0 };
    const legacy = evaluateV9Backing(asset([unknown.gap]), review, V9_CANDIDATE_POLICY_V1);
    expect(legacy.structuralReasons.some(reason => reason.pathKey.startsWith("mechanism:liquidation-mechanics"))).toBe(false);
    const pinned = evaluateV9Backing({
      ...asset([unknown.gap]),
      cdpLiquidationCapacitySelection: {
        selectedPath: "stress-measurement", coverageRatio: 0, reason: "Current captured stress measurement",
        fallbackReason: null, measurementAgeSec: 5,
        selectedEvidenceRefIds: ["evidence:stress"], stressEvidenceRefIds: ["evidence:stress"],
      },
    }, review, V9_CANDIDATE_POLICY_V1);
    expect(pinned.structuralReasons).toContainEqual(expect.objectContaining({
      pathKey: "mechanism:liquidation-mechanics:stress-measurement",
      responsibility: "measured-adverse", evidenceRefIds: ["evidence:stress"],
    }));
  });
});

const strongFact = (id: string): V9MechanismFactV1 => ({
  status: knownStatus(`evidence:${id}`, "mechanism.required"),
  quality: "strong",
  failureDomains: [{ kind: "reserve-issuer", key: id }],
});

const weakObservedFact = (id: string): V9MechanismFactV1 => ({
  status: knownStatus(`evidence:${id}`, "mechanism.required"),
  quality: "weak",
  failureDomains: [{ kind: "reserve-issuer", key: id }],
});

const reserveExposure = (key: string) => exposure({ key, weight: 0.25, policyRuleId: "mechanism.required" });

function asset(gaps: readonly V9FactGapV2[] = []): V9BackingAssetInput {
  return {
    ...backingAsset(["a", "b", "c", "d"].map(reserveExposure), gaps, knownStatus("evidence:reserves", "mechanism.required")),
    asOfSec: Date.parse("2026-07-22T00:00:00Z") / 1_000,
  };
}

const measurementPin = {
  measuredAt: "2026-07-20",
  measurementId: "measurement:lvusd-vault-census",
  sourceUrl: "https://example.com/vault-census",
};

const reviews: { [A in V9MechanismRiskReview["archetype"]]: Extract<V9MechanismRiskReview, { archetype: A }> } = {
  "fiat-cash": {
    archetype: "fiat-cash",
    claimAndSegregation: strongFact("claim"),
    custodyContinuity: strongFact("custody"),
    assuranceAndReconciliation: strongFact("assurance"),
  },
  tbill: {
    archetype: "tbill",
    fundClaimAndSeniority: strongFact("fund-claim"),
    navValuation: strongFact("nav"),
    durationAndLiquidity: strongFact("duration"),
    lossRecoveryDesign: strongFact("loss-recovery"),
  },
  cdp: {
    archetype: "cdp",
    collateralizationRatio: 1.5,
    liquidationCapacityRatio: 1,
    metricApplicability: {
      collateralizationRatio: { state: "measured" },
      liquidationCapacityRatio: { state: "measured" },
    },
    collateralizationParameters: strongFact("collateralization"),
    liquidationMechanics: strongFact("liquidation"),
    backstop: strongFact("backstop"),
    branchIsolation: strongFact("branch"),
    shutdownAndBadDebt: strongFact("shutdown"),
    structuralRedemption: strongFact("psm"),
  },
  "synthetic-delta-neutral": {
    archetype: "synthetic-delta-neutral",
    hedgeCoverageRatio: 1,
    marginBufferPct: 10,
    lossAbsorptionShare: 0.05,
    venueShares: [{ venueKey: "venue", share: 0.2, failureDomains: [{ kind: "reserve-custodian", key: "venue" }] }],
    venueAndCustody: strongFact("venue"),
    hedgeReconciliation: strongFact("hedge"),
    fundingBasisStress: strongFact("funding"),
    marginAndLiquidation: strongFact("margin"),
    unwindCapacity: strongFact("unwind"),
    lossAbsorption: strongFact("insurance"),
  },
  algorithmic: {
    archetype: "algorithmic",
    exogenousBackingShare: 1,
    reflexiveBackingShare: 0,
    contractionCapacityRatio: 1,
    contractionCapacity: strongFact("contraction"),
    confidenceAndIncentives: strongFact("confidence"),
    oracleAndControlAssumptions: strongFact("oracle"),
    emergencyRecovery: strongFact("emergency"),
    lossRecovery: strongFact("algorithmic-recovery"),
  },
  "rwa-credit-fund": {
    archetype: "rwa-credit-fund",
    weightedAverageMaturityDays: 90,
    valuationCadenceDays: 7,
    creditQuality: strongFact("credit"),
    seniority: strongFact("seniority"),
    legalEnforceability: strongFact("legal"),
    valuationCadence: strongFact("valuation"),
    maturityAndLiquidity: strongFact("maturity"),
    custody: strongFact("rwa-custody"),
    recovery: strongFact("recovery"),
  },
  "commodity-claim": {
    archetype: "commodity-claim",
    titleAndAllocation: strongFact("title"),
    custodyContinuity: strongFact("vault-custody"),
    assuranceAndReconciliation: strongFact("bar-list"),
    physicalRedemption: strongFact("delivery"),
  },
  "ucits-trs-fund": {
    archetype: "ucits-trs-fund",
    fundClaimAndSegregation: strongFact("fund-claim"),
    navAndReconciliation: strongFact("nav-book"),
    portfolioHedge: strongFact("portfolio-hedge"),
    counterpartyAndCollateral: strongFact("swap-collateral"),
    custodyContinuity: strongFact("fund-custody"),
    defaultRecovery: strongFact("fund-recovery"),
  },
  "shared-reserve": {
    archetype: "shared-reserve",
    holderClaim: strongFact("operational-claim"),
    liabilityConservation: strongFact("pool-ledger"),
    reserveCustody: strongFact("reserve-custody"),
    encumbranceAndAllocation: strongFact("pool-allocation"),
    defaultRecovery: strongFact("pool-recovery"),
  },
  "protocol-position": {
    archetype: "protocol-position",
    holderClaim: strongFact("position-claim"),
    liabilityConservation: strongFact("position-ledger"),
    positionCustody: strongFact("position-custody"),
    encumbranceAndAllocation: strongFact("position-allocation"),
    defaultRecovery: strongFact("position-recovery"),
  },
};

describe("Safety Score v9 archetype backing adapters", () => {
  it("shares one policy and custody component for reserve and protocol-position claims", () => {
    const { reserveCustody, ...review } = reviews["shared-reserve"];
    const reserve = evaluateV9Backing(asset(), { ...review, reserveCustody }, V9_CANDIDATE_POLICY_V1);
    const position = evaluateV9Backing(asset(), { ...review, archetype: "protocol-position", positionCustody: reserveCustody }, V9_CANDIDATE_POLICY_V1);
    expect(position.score).toBe(reserve.score);
    expect(position.contributions).toEqual(reserve.contributions);
  });
  it.each(["ucits-trs-fund", "shared-reserve", "protocol-position"] as const)(
    "prices unvalued residuals in %s and grants credit only to evidenced conservation",
    (archetype) => {
      const base = reviews[archetype];
      const field = archetype === "ucits-trs-fund" ? "navAndReconciliation" : "liabilityConservation";
      const key = archetype === "ucits-trs-fund" ? "nav-and-reconciliation" : "liability-conservation";
      const unknown = {
        status: { ...knownStatus("evidence:searched-ledger", "mechanism.required"), observationState: "bounded-unknown" as const },
        quality: null,
        failureDomains: [],
      };
      const bounded = evaluateV9Backing(asset(), { ...base, [field]: unknown }, V9_CANDIDATE_POLICY_V1);
      const proved = evaluateV9Backing(asset(), base, V9_CANDIDATE_POLICY_V1);
      const weight = V9_CANDIDATE_POLICY_V1.policy.semantic.backing.archetypes[archetype === "protocol-position" ? "shared-reserve" : archetype].componentWeights[key]!;
      const quality = V9_CANDIDATE_POLICY_V1.policy.semantic.backing;
      expect(bounded.contributions).toContainEqual(expect.objectContaining({
        componentKey: `mechanism:${key}`,
        observationState: "bounded-unknown",
        score: V9_CANDIDATE_POLICY_V1.policy.semantic.unknownQuality.backing.U,
      }));
      expect(bounded.contributions.find((row) => row.componentKey === `mechanism:${key}`)?.effectiveWeight).toBeCloseTo(weight, 8);
      expect(proved.score! - bounded.score!).toBeCloseTo(
        weight * (quality.componentQuality.strong - V9_CANDIDATE_POLICY_V1.policy.semantic.unknownQuality.backing.U), 8,
      );
      const adverse = evaluateV9Backing(asset(), { ...base, [field]: weakObservedFact("bad-ledger") }, V9_CANDIDATE_POLICY_V1);
      expect(adverse.score!).toBeLessThan(proved.score!);
      expect(adverse.contributions.find((row) => row.componentKey === `mechanism:${key}`)?.observationState).toBe("known");
    },
  );

  it.each(["shared-reserve", "protocol-position"] as const)(
    "bounds %s's missing exact holder claim without borrowing a reserve total",
    (archetype) => {
      const missing = missingMechanism("holder-claim", "missing-holder", "mechanism.required", "Unknown exact-token claim");
      const result = evaluateV9Backing(asset([missing.gap]), { ...reviews[archetype], holderClaim: missing.fact }, V9_CANDIDATE_POLICY_V1);
      expect(result.rateability).toBe("rateable");
      expect(result.contributions.find(row => row.componentKey === "mechanism:holder-claim")).toMatchObject({
        score: 50, cause: "U", scoringDisposition: "bounded-uncertainty",
      });
      expect(result.structuralReasons).toEqual([]);
    },
  );

  it("bounds an unidentified UCITS share claim but preserves a proved failed position claim", () => {
    const missing = missingMechanism("fund-claim-and-segregation", "missing-share", "mechanism.required", "Exact share class unverified");
    const unidentified = evaluateV9Backing(asset([missing.gap]), {
      ...reviews["ucits-trs-fund"], fundClaimAndSegregation: missing.fact,
    }, V9_CANDIDATE_POLICY_V1);
    expect(unidentified.rateability).toBe("rateable");
    expect(unidentified.contributions.find(row => row.componentKey === "mechanism:fund-claim-and-segregation")).toMatchObject({
      score: 50, cause: "U", scoringDisposition: "bounded-uncertainty",
    });
    const failed = evaluateV9Backing(asset(), {
      ...reviews["protocol-position"],
      holderClaim: { ...strongFact("failed-position-claim"), quality: "failed" },
    }, V9_CANDIDATE_POLICY_V1);
    expect(failed.structuralReasons).toContainEqual(expect.objectContaining({
      kind: "unsafe-backing", severity: "critical", responsibility: "measured-adverse",
      pathKey: "mechanism:holder-claim",
    }));
    expect(failed.contributions).toContainEqual(expect.objectContaining({
      componentKey: "mechanism:holder-claim", observationState: "known",
      score: V9_CANDIDATE_POLICY_V1.policy.semantic.backing.componentQuality.failed,
    }));
  });

  it("retains protocol-position mechanism risk while admitted parent claims use the configured bypass", () => {
    const inheritedAsset: V9BackingAssetInput = {
      ...asset(),
      reserveExposures: [{ ...reserveExposure("dai"), weight: 1, provenance: "live", trackedAssetId: "dai-makerdao", assetClass: "stablecoin" }],
      inheritedStablecoinBacking: {
        parentAssetId: "dai-makerdao", parentBackingScore: 90, weight: 1, tier: "wrapped", failureDomains: [],
      },
    };
    const unknown = {
      status: { ...knownStatus("evidence:unreconciled", "mechanism.required"), observationState: "bounded-unknown" as const },
      quality: null, failureDomains: [],
    };
    const local = evaluateV9Backing(inheritedAsset, {
      ...reviews["protocol-position"],
      liabilityConservation: unknown,
      positionCustody: unknown,
      encumbranceAndAllocation: unknown,
      defaultRecovery: unknown,
    }, V9_CANDIDATE_POLICY_V1);
    expect(local.contributions).toContainEqual(expect.objectContaining({
      componentKey: "mechanism:liability-conservation", effectiveWeight: 0.15, observationState: "bounded-unknown",
    }));
    expect(local.contributions).toContainEqual(expect.objectContaining({
      componentKey: "mechanism:encumbrance-and-allocation", effectiveWeight: 0.1, observationState: "bounded-unknown",
    }));
    expect(local.score!).toBeLessThan(90);
    const directClaim = evaluateV9Backing(inheritedAsset, reviews.algorithmic, V9_CANDIDATE_POLICY_V1);
    expect(directClaim.score).toBe(90);
    expect(directClaim.contributions.some((row) => row.source === "mechanism")).toBe(false);
  });

  it("rejects not-applicable residuals instead of reallocating their charge to healthy components", () => {
    const fact = {
      ...strongFact("missing-allocation"),
      quality: null,
      status: {
        ...knownStatus("evidence:missing-allocation", "mechanism.required"),
        applicability: { state: "not-applicable", policyRuleId: "mechanism.required", rationale: "No disclosure found", gapId: null },
      },
    };
    expect(V9MechanismRiskReviewSchema.safeParse({
      ...reviews["protocol-position"], encumbranceAndAllocation: fact,
    }).success).toBe(false);
  });

  it("validates and canonicalizes the discriminated mechanism review contract", () => {
    const review = reviews["synthetic-delta-neutral"];
    const parsed = V9MechanismRiskReviewSchema.parse({
      ...review,
      venueShares: [
        { venueKey: "z", share: 0.1, failureDomains: [{ kind: "reserve-custodian", key: "z" }] },
        { venueKey: "a", share: 0.1, failureDomains: [{ kind: "reserve-custodian", key: "a" }] },
      ],
    });
    expect(parsed.archetype === "synthetic-delta-neutral" && parsed.venueShares.map((venue) => venue.venueKey)).toEqual(
      ["a", "z"],
    );
    expect(() =>
      V9MechanismRiskReviewSchema.parse({ ...reviews.algorithmic, reflexiveBackingShare: 0.5, exogenousBackingShare: 0.6 }),
    ).toThrow();
  });

  it.each([["algorithmic", algorithmic], ["rwa-credit-fund", rwa], ["synthetic-delta-neutral", synthetic]] as const)("dispatches %s to its archetype evaluator", (key, evaluate) => {
    expect(evaluateV9Backing(asset(), reviews[key], V9_CANDIDATE_POLICY_V1)).toEqual(evaluate(asset(), reviews[key] as never, V9_CANDIDATE_POLICY_V1));
  });

  it.each(Object.keys(reviews) as V9MechanismRiskReview["archetype"][])(
    "caps %s Backing by the measured covered liability share",
    (archetype) => {
      const review = reviews[archetype];
      const baseline = evaluateV9Backing(asset(), review, V9_CANDIDATE_POLICY_V1);
      const result = evaluateV9Backing(asset(), {
        ...review,
        collateralizationMeasurement: {
          ...measurementPin,
          ratio: 0.64,
          status: knownStatus("evidence:vault-census", "mechanism.required"),
        },
      }, V9_CANDIDATE_POLICY_V1);
      expect(result.score).toBeCloseTo(baseline.score! * 0.64, 8);
      expect(result.structuralReasons).toContainEqual(expect.objectContaining({
        kind: "unsafe-backing",
        responsibility: "measured-adverse",
        pathKey: "mechanism:collateralization-ratio",
        evidenceRefIds: ["evidence:vault-census"],
      }));
      expect(result.contributions.reduce((sum, row) => sum + (row.score ?? 0) * row.effectiveWeight, 0))
        .toBeCloseTo(result.score!, 8);
    },
  );

  it.each([null, 1, 1.5])("does not credit absent or solvent collateralization (%s)", (ratio) => {
    const baseline = evaluateV9Backing(asset(), reviews.algorithmic, V9_CANDIDATE_POLICY_V1);
    const result = evaluateV9Backing(asset(), {
      ...reviews.algorithmic,
      collateralizationMeasurement: ratio === null ? null : {
        ...measurementPin,
        ratio,
        status: knownStatus("evidence:vault-census", "mechanism.required"),
      },
    }, V9_CANDIDATE_POLICY_V1);
    expect(result).toEqual(baseline);
  });

  it("admits a dated shortfall only after its UTC day and before the policy expiry boundary", () => {
    const measuredAtSec = Date.parse(`${measurementPin.measuredAt}T00:00:00Z`) / 1_000;
    const maxAgeSec = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.mechanismOverlayMaxAgeSec;
    const review = {
      ...reviews.algorithmic,
      collateralizationMeasurement: {
        ...measurementPin,
        ratio: 0.64,
        status: knownStatus("evidence:vault-census", "mechanism.required"),
      },
    };
    for (const asOfSec of [measuredAtSec + 86_400 - 1, measuredAtSec + maxAgeSec]) {
      const input = { ...asset(), asOfSec };
      const baseline = evaluateV9Backing(input, reviews.algorithmic, V9_CANDIDATE_POLICY_V1);
      expect(evaluateV9Backing(input, review, V9_CANDIDATE_POLICY_V1)).toEqual(baseline);
    }
    for (const asOfSec of [measuredAtSec + 86_400, measuredAtSec + maxAgeSec - 1]) {
      const input = { ...asset(), asOfSec };
      const baseline = evaluateV9Backing(input, reviews.algorithmic, V9_CANDIDATE_POLICY_V1);
      expect(evaluateV9Backing(input, review, V9_CANDIDATE_POLICY_V1).score)
        .toBeCloseTo(baseline.score! * 0.64, 8);
    }
  });

  it("admits an exact-timestamp shortfall immediately and expires from the original instant", () => {
    const measuredAt = "2026-10-18T12:30:01.125Z";
    const pinSec = Date.parse(measuredAt) / 1_000;
    const maxAgeSec = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.mechanismOverlayMaxAgeSec;
    const review = {
      ...reviews.algorithmic,
      collateralizationMeasurement: { ...measurementPin, measuredAt, ratio: 0.64,
        status: knownStatus("evidence:vault-census", "mechanism.required") },
    };
    for (const asOfSec of [pinSec - 0.001, pinSec + maxAgeSec]) {
      const input = { ...asset(), asOfSec };
      expect(evaluateV9Backing(input, review, V9_CANDIDATE_POLICY_V1))
        .toEqual(evaluateV9Backing(input, reviews.algorithmic, V9_CANDIDATE_POLICY_V1));
    }
    for (const asOfSec of [pinSec, pinSec + maxAgeSec - 0.001]) {
      const input = { ...asset(), asOfSec };
      expect(evaluateV9Backing(input, review, V9_CANDIDATE_POLICY_V1).score)
        .toBeCloseTo(evaluateV9Backing(input, reviews.algorithmic, V9_CANDIDATE_POLICY_V1).score! * 0.64, 8);
    }
  });

  it("treats undated or unevidenced ratios as unknown rather than perpetual adverse measurements", () => {
    const baseline = evaluateV9Backing(asset(), reviews.algorithmic, V9_CANDIDATE_POLICY_V1);
    const measurement = {
      ...measurementPin,
      ratio: 0.64,
      status: knownStatus("evidence:vault-census", "mechanism.required"),
    };
    for (const unadmitted of [
      { ...measurement, measuredAt: null },
      { ...measurement, status: { ...measurement.status, evidenceRefIds: [] } },
    ]) {
      expect(evaluateV9Backing(asset(), {
        ...reviews.algorithmic,
        collateralizationMeasurement: unadmitted,
      }, V9_CANDIDATE_POLICY_V1)).toEqual(baseline);
    }
    expect(evaluateV9Backing({ ...asset(), asOfSec: undefined }, {
      ...reviews.algorithmic,
      collateralizationMeasurement: measurement,
    }, V9_CANDIDATE_POLICY_V1)).toEqual(baseline);
  });

  it("applies a shared parent measurement once across serial wrappers but still charges a distinct local shortfall", () => {
    const measurement = {
      ...measurementPin,
      ratio: 0.64,
      status: knownStatus("evidence:vault-census", "mechanism.required"),
    };
    const parent = evaluateV9Backing({ ...asset(), assetId: "parent" }, {
      ...reviews.algorithmic,
      collateralizationMeasurement: measurement,
    }, V9_CANDIDATE_POLICY_V1);
    const wrappedInput = (assetId: string, upstream: typeof parent): V9BackingAssetInput => ({
      ...asset(),
      assetId,
      reserveExposures: [{
        ...reserveExposure(upstream.assetId),
        weight: 1,
        provenance: "live",
        trackedAssetId: upstream.assetId,
        assetClass: "stablecoin",
      }],
      inheritedStablecoinBacking: {
        parentAssetId: upstream.assetId,
        parentBackingScore: upstream.score!,
        weight: 1,
        tier: "wrapped",
        failureDomains: [],
        collateralizationApplications: upstream.collateralizationApplications,
      },
    });
    const wrapperInput = wrappedInput("wrapper", parent);
    const duplicateReview = { ...reviews.algorithmic, collateralizationMeasurement: measurement };
    const wrapper = evaluateV9Backing(wrapperInput, duplicateReview, V9_CANDIDATE_POLICY_V1);
    expect(wrapper.score).toBeCloseTo(parent.score!, 8);
    expect(wrapper.collateralizationApplications).toEqual([{
      measurementId: measurement.measurementId,
      measuredAt: measurement.measuredAt,
      ratio: measurement.ratio,
      evidenceRefIds: ["evidence:vault-census"],
      appliedByAssetId: "parent",
      inheritedFromAssetId: "parent",
    }]);
    const outer = evaluateV9Backing(wrappedInput("outer", wrapper), duplicateReview, V9_CANDIDATE_POLICY_V1);
    expect(outer.score).toBeCloseTo(parent.score!, 8);
    expect(outer.collateralizationApplications?.[0]).toMatchObject({
      appliedByAssetId: "parent",
      inheritedFromAssetId: "wrapper",
    });
    const local = evaluateV9Backing(wrapperInput, {
      ...reviews.algorithmic,
      collateralizationMeasurement: {
        ...measurement,
        measurementId: "measurement:wrapper-local-census",
        ratio: 0.8,
        status: knownStatus("evidence:wrapper-census", "mechanism.required"),
      },
    }, V9_CANDIDATE_POLICY_V1);
    expect(local.score).toBeCloseTo(parent.score! * 0.8, 8);
    expect(local.collateralizationApplications).toContainEqual(expect.objectContaining({
      measurementId: "measurement:wrapper-local-census",
      appliedByAssetId: "wrapper",
      inheritedFromAssetId: null,
    }));
  });

  it("retains the measured solvency haircut when a complete live reserve inherits parent quality", () => {
    const inheritedAsset: V9BackingAssetInput = {
      ...asset(),
      reserveExposures: [{
        ...reserveExposure("usdc"),
        weight: 1,
        provenance: "live",
        trackedAssetId: "usdc-circle",
        assetClass: "stablecoin",
      }],
      inheritedStablecoinBacking: {
        parentAssetId: "usdc-circle",
        parentBackingScore: 90,
        weight: 1,
        tier: "wrapped",
        failureDomains: [],
      },
    };
    const baseline = evaluateV9Backing(inheritedAsset, reviews.algorithmic, V9_CANDIDATE_POLICY_V1);
    const result = evaluateV9Backing(inheritedAsset, {
      ...reviews.algorithmic,
      collateralizationMeasurement: {
        ...measurementPin,
        ratio: 0.64,
        status: knownStatus("evidence:vault-census", "mechanism.required"),
      },
    }, V9_CANDIDATE_POLICY_V1);
    expect(baseline.score).toBe(90);
    expect(result.score).toBeCloseTo(57.6, 8);
    expect(result.structuralReasons).toContainEqual(expect.objectContaining({
      pathKey: "mechanism:collateralization-ratio",
      responsibility: "measured-adverse",
    }));
    expect(result.contributions).toContainEqual(expect.objectContaining({
      componentKey: "reserve:inherited-backing:usdc-circle",
      score: 90,
      effectiveWeight: 0.64 * 0.85,
    }));
    expect(result.contributions).toContainEqual(expect.objectContaining({
      componentKey: "mechanism:uncovered-liability",
      score: 0,
      effectiveWeight: 0.36,
      observationState: "known",
    }));
  });

  it("prices a measured zero as uncovered rather than missing collateralization", () => {
    const result = evaluateV9Backing(asset(), {
      ...reviews.algorithmic,
      collateralizationMeasurement: {
        ...measurementPin,
        ratio: 0,
        status: knownStatus("evidence:vault-census", "mechanism.required"),
      },
    }, V9_CANDIDATE_POLICY_V1);
    expect(result.rateability).toBe("rateable");
    expect(result.score).toBe(0);
    expect(result.limitedEvidenceCauses).toEqual(["D"]);
    expect(result.supportedComponentKeys).toEqual(["mechanism:uncovered-liability"]);
  });

  it("preserves a bounded unknown mechanism while applying a separately measured solvency haircut", () => {
    const missing = missingMechanism("contraction-capacity", "missing-contraction", "mechanism.required", "Unbounded contraction");
    const result = evaluateV9Backing(asset([missing.gap]), {
      ...reviews.algorithmic,
      contractionCapacity: missing.fact,
      collateralizationMeasurement: {
        ...measurementPin,
        ratio: 0.64,
        status: knownStatus("evidence:vault-census", "mechanism.required"),
      },
    }, V9_CANDIDATE_POLICY_V1);
    const baseline = evaluateV9Backing(asset([missing.gap]), {
      ...reviews.algorithmic, contractionCapacity: missing.fact,
    }, V9_CANDIDATE_POLICY_V1);
    expect(result.rateability).toBe("rateable");
    expect(result.score).toBeCloseTo(baseline.score! * 0.64, 10);
    expect(result.structuralReasons).toContainEqual(expect.objectContaining({
      pathKey: "mechanism:collateralization-ratio", responsibility: "measured-adverse",
    }));
  });

  it.each(["bounded-unknown", "stale", "missing"] as const)(
    "rejects a %s observation posing as a measured collateralization ratio",
    (observationState) => {
      expect(V9MechanismRiskReviewSchema.safeParse({
        ...reviews.algorithmic,
        collateralizationMeasurement: {
          ...measurementPin,
          ratio: 0.64,
          status: {
            ...knownStatus("evidence:vault-census", "mechanism.required"),
            observationState,
            gapIds: ["unadmitted-measurement"],
          },
        },
      }).success).toBe(false);
    },
  );

  describe("commodity-claim (v9.14)", () => {
    const commodityReview = reviews["commodity-claim"];

    it("weights distinct commodity component qualities in the evaluated backing score", () => {
      const result = evaluateV9Backing(asset(), {
        ...commodityReview,
        titleAndAllocation: { ...strongFact("title"), quality: "adequate" },
        custodyContinuity: { ...strongFact("custody"), quality: "limited" },
        assuranceAndReconciliation: weakObservedFact("assurance"),
        physicalRedemption: { ...strongFact("delivery"), quality: "failed" },
      }, V9_CANDIDATE_POLICY_V1);
      const reserves = evaluateV9ReserveExposures(asset(), V9_CANDIDATE_POLICY_V1).score!;
      expect(result.rateability).toBe("rateable");
      expect(result.score).toBeCloseTo(reserves * 0.55 + 87 * 0.15 + 60 * 0.1 + 35 * 0.13 + 10 * 0.07, 8);
    });

    it("bounds a missing title claim and missing redemption without asserting either is measured", () => {
      const { gap, fact: missing } = missingMechanism(
        "title-and-allocation", "gap:title", "commodity.title.required", "Title to allocated metal is unresolved",
      );

      expect(
        evaluateV9Backing(asset([gap]), { ...commodityReview, titleAndAllocation: missing }, V9_CANDIDATE_POLICY_V1)
          .rateability,
      ).toBe("rateable");
      const withoutRedemption = evaluateV9Backing(
        asset([{ ...gap, gapId: "gap:redemption", path: { kind: "local-component", componentKey: "physical-redemption" } }]),
        {
          ...commodityReview,
          physicalRedemption: { ...missing, status: { ...missing.status, gapIds: ["gap:redemption"] } },
        },
        V9_CANDIDATE_POLICY_V1,
      );
      expect(withoutRedemption.rateability).toBe("rateable");
      expect(withoutRedemption.score).not.toBeNull();
    });

    it("grades a failed title claim as a critical unsafe-backing signal", () => {
      const result = evaluateV9Backing(
        asset(),
        { ...commodityReview, titleAndAllocation: { ...strongFact("title"), quality: "failed" } },
        V9_CANDIDATE_POLICY_V1,
      );
      expect(result.structuralReasons).toContainEqual(
        expect.objectContaining({ kind: "unsafe-backing", severity: "critical" }),
      );
    });

    it("does not treat a failed physical-redemption grade as a structural backing signal", () => {
      const result = evaluateV9Backing(
        asset(),
        { ...commodityReview, physicalRedemption: { ...strongFact("delivery"), quality: "failed" } },
        V9_CANDIDATE_POLICY_V1,
      );
      expect(result.structuralReasons).toEqual([]);
      expect(result.rateability).toBe("rateable");
    });
  });


  it("preserves measured reserves when an unsupported mechanism has only bounded uncertainty", () => {
    const input = { ...asset(), assetId: "synthetic-unsupported-mechanism" };
    const reserve = evaluateV9ReserveExposures(input, V9_CANDIDATE_POLICY_V1);
    const result = evaluateV9Backing(input, { archetype: "new-design" }, V9_CANDIDATE_POLICY_V1);
    const reserveWeight = V9_CANDIDATE_POLICY_V1.policy.semantic.backing.archetypes["shared-reserve"].reserveWeight;
    expect(result).toMatchObject({ rateability: "rateable", limitedEvidenceCauses: ["U"] });
    expect(result.score).toBeCloseTo(reserve.score! * reserveWeight + unknownQuality("backing", "U") * (1 - reserveWeight), 12);
    expect(result.contributions.filter(row => row.source !== "mechanism")
      .reduce((sum, row) => sum + row.effectiveScoringWeight, 0)).toBeCloseTo(reserveWeight, 12);
    expect(result.contributions).toContainEqual(expect.objectContaining({
      componentKey: "mechanism:archetype", score: unknownQuality("backing", "U"), cause: "U",
    }));
    expect(result.unresolved).toContainEqual(expect.objectContaining({ code: "missing-archetype", cause: "U" }));
  });

  it("does not rate an evidence-free unsupported subject from a numeric default", () => {
    const base = asset();
    const input: V9BackingAssetInput = { ...base, assetId: "synthetic-evidence-free-subject",
      reserveExposures: [], reserveBoundFacts: [], reserveResiduals: [],
      reserveStatus: { ...base.reserveStatus, evidenceRefIds: [] },
      resolvedUpstreamExposures: [], inheritedStablecoinBacking: undefined };
    const result = evaluateV9Backing(input, { archetype: "new-design" }, V9_CANDIDATE_POLICY_V1);
    expect(result).toMatchObject({ score: null, aggregationDisposition: "unavailable" });
    expect(result.supportedComponentKeys).toEqual([]);
    expect(result.contributions.every(row => row.effectiveScoringWeight === 0)).toBe(true);
  });

  it.each(["fiat-cash", "protocol-position"] as const)(
    "does not invent a subject from the known %s archetype label alone", archetype => {
      const base = asset();
      const status = { ...base.reserveStatus, observationState: "missing" as const, evidenceRefIds: [], gapIds: [] };
      const input: V9BackingAssetInput = { ...base, assetId: "synthetic-evidence-free-known-archetype",
        reserveExposures: [], reserveBoundFacts: [], reserveResiduals: [], reserveStatus: status,
        resolvedUpstreamExposures: [], inheritedStablecoinBacking: undefined };
      const result = createUnavailableV9BackingResult(input,
        { archetype, mechanismRiskReview: { review: null, status } }, V9_CANDIDATE_POLICY_V1);
      expect(result).toMatchObject({ score: null, aggregationDisposition: "unavailable", supportedComponentKeys: [] });
      expect(result.contributions).toEqual([]);
    },
  );

  it("bounds a missing non-substitutable claim rather than making it direct NR", () => {
    const { gap, fact: missingClaim } = missingMechanism(
      "claim-and-segregation", "gap:claim", "fiat.claim.required", "The direct reserve claim is unresolved",
    );
    const result = evaluateV9Backing(
      asset([gap]),
      {
        archetype: "fiat-cash",
        claimAndSegregation: missingClaim,
        custodyContinuity: strongFact("custody"),
        assuranceAndReconciliation: strongFact("assurance"),
      },
      V9_CANDIDATE_POLICY_V1,
    );

    expect(result.rateability).toBe("rateable");
    expect(result.unresolved).toContainEqual(expect.objectContaining({
      code: "critical-unresolved", treatment: "diagnostic", cause: "U",
    }));
    expect(result.contributions.find(row => row.componentKey === "mechanism:claim-and-segregation")!.score).toBe(unknownQuality("backing", "U"));
  });

  it("redistributes an explicitly inapplicable component without inventing a weak score", () => {
    const notApplicable: V9MechanismFactV1 = {
      status: {
        applicability: {
          state: "not-applicable",
          policyRuleId: "tbill.duration.not-applicable",
          rationale: "The fund has no maturity exposure",
          gapId: null,
        },
        observationState: "known",
        evidenceRefIds: ["evidence:duration-na"],
        gapIds: [],
      },
      quality: null,
      failureDomains: [],
    };
    const review = { ...reviews.tbill, durationAndLiquidity: notApplicable };
    const result = evaluateV9Backing(asset(), review, V9_CANDIDATE_POLICY_V1);

    expect(result.rateability).toBe("rateable");
    expect(result.contributions.some((entry) => entry.componentKey === "mechanism:duration-and-liquidity")).toBe(false);
  });

  it("requires explicit evidenced N/A metrics and skips only their CDP threshold signals", () => {
    const base = reviews.cdp;
    const measured = evaluateV9Backing(
      asset(),
      { ...base, collateralizationRatio: 0.5, liquidationCapacityRatio: 0 },
      V9_CANDIDATE_POLICY_V1,
    );
    const notApplicable = V9MechanismRiskReviewSchema.parse({
      ...base,
      collateralizationRatio: null,
      liquidationCapacityRatio: null,
      metricApplicability: {
        collateralizationRatio: unmeasuredMetric("not-applicable", "No independent per-token collateral system exists.", ["evidence:cr-na"]),
        liquidationCapacityRatio: unmeasuredMetric("not-applicable", "No committed debt-offset liquidation pool exists.", ["evidence:liquidation-na"]),
      },
    });
    if (notApplicable.archetype !== "cdp") throw new Error("unexpected archetype");
    const skipped = evaluateV9Backing(asset(), notApplicable, V9_CANDIDATE_POLICY_V1);

    expect(measured.structuralReasons.length).toBeGreaterThan(skipped.structuralReasons.length);
    expect(() =>
      V9MechanismRiskReviewSchema.parse({
        ...base,
        collateralizationRatio: null,
      }),
    ).toThrow(/Measured collateralizationRatio/);
    expect(() =>
      V9MechanismRiskReviewSchema.parse({
        ...base,
        collateralizationRatio: null,
        metricApplicability: {
          ...base.metricApplicability,
          collateralizationRatio: unmeasuredMetric("not-applicable", "No vault system.", []),
        },
      }),
    ).toThrow();
  });

  it.each(["collateralizationRatio", "liquidationCapacityRatio"] as const)(
    "rejects malformed CDP unavailable applicability for %s",
    (metric) => {
      const unavailable = unmeasuredMetric("unavailable", "Current aggregate metric is unverified.", [`evidence:${metric}`]);
      const review = {
        ...reviews.cdp,
        [metric]: null,
        metricApplicability: { ...reviews.cdp.metricApplicability, [metric]: unavailable },
      };
      expect(V9MechanismRiskReviewSchema.safeParse(review).success).toBe(true);
      for (const malformed of [
        { ...review, [metric]: 0 },
        { ...review, [metric]: undefined },
        { ...review, metricApplicability: { ...review.metricApplicability, [metric]: { ...unavailable, rationale: " " } } },
        { ...review, metricApplicability: { ...review.metricApplicability, [metric]: { ...unavailable, evidenceRefIds: [] } } },
        { ...review, metricApplicability: { ...review.metricApplicability, [metric]: { ...unavailable, evidenceRefIds: [" "] } } },
        { ...review, metricApplicability: { ...review.metricApplicability, [metric]: { state: "measured" } } },
      ]) {
        expect(V9MechanismRiskReviewSchema.safeParse(malformed).success).toBe(false);
      }
    },
  );

  it("never emits structural adversity from unavailable sdn/rwa metrics and skips evidenced N/A ones", () => {
    const sdnBase = reviews["synthetic-delta-neutral"];
    const rwaBase = reviews["rwa-credit-fund"];

    const sdnFull = evaluateV9Backing(asset(), sdnBase, V9_CANDIDATE_POLICY_V1);
    const sdnUnavailable = V9MechanismRiskReviewSchema.parse({
      ...sdnBase,
      hedgeCoverageRatio: null,
      metricApplicability: {
        hedgeCoverageRatio: unmeasuredMetric("unavailable", "No hedge-position or venue-notional dataset is published.", ["evidence:hedge-unavailable"]),
        marginBufferPct: { state: "measured" },
        lossAbsorptionShare: { state: "measured" },
      },
    });
    if (sdnUnavailable.archetype !== "synthetic-delta-neutral") throw new Error("unexpected archetype");
    const sdnPenalized = evaluateV9Backing(asset(), sdnUnavailable, V9_CANDIDATE_POLICY_V1);
    expect(sdnPenalized.structuralReasons).toEqual(sdnFull.structuralReasons);

    const rwaFull = evaluateV9Backing(asset(), rwaBase, V9_CANDIDATE_POLICY_V1);
    const rwaUnavailable = V9MechanismRiskReviewSchema.parse({
      ...rwaBase,
      weightedAverageMaturityDays: null,
      metricApplicability: {
        weightedAverageMaturityDays: unmeasuredMetric("unavailable", "Portfolio tenors are undisclosed and the dominant holding is perpetual.", ["evidence:wam-unavailable"]),
        valuationCadenceDays: { state: "measured" },
      },
    });
    if (rwaUnavailable.archetype !== "rwa-credit-fund") throw new Error("unexpected archetype");
    const rwaPenalized = evaluateV9Backing(asset(), rwaUnavailable, V9_CANDIDATE_POLICY_V1);
    expect(rwaPenalized.structuralReasons).toEqual(rwaFull.structuralReasons);

    // An evidenced N/A maturity metric skips the mismatch signal entirely.
    const rwaNotApplicable = V9MechanismRiskReviewSchema.parse({
      ...rwaBase,
      weightedAverageMaturityDays: null,
      metricApplicability: {
        weightedAverageMaturityDays: unmeasuredMetric("not-applicable", "Demand-deposit style claim with no maturity ladder.", ["evidence:wam-na"]),
        valuationCadenceDays: { state: "measured" },
      },
    });
    if (rwaNotApplicable.archetype !== "rwa-credit-fund") throw new Error("unexpected archetype");
    const rwaSkipped = evaluateV9Backing(asset(), rwaNotApplicable, V9_CANDIDATE_POLICY_V1);
    expect(rwaSkipped.structuralReasons.length).toBe(rwaFull.structuralReasons.length);

    // Consistency refinements: measured needs a number; unavailable must be null.
    expect(() =>
      V9MechanismRiskReviewSchema.parse({ ...sdnBase, hedgeCoverageRatio: null }),
    ).toThrow(/Measured hedgeCoverageRatio/);
    expect(() =>
      V9MechanismRiskReviewSchema.parse({
        ...rwaBase,
        metricApplicability: {
          weightedAverageMaturityDays: unmeasuredMetric("unavailable", "Tenors undisclosed.", ["evidence:wam-unavailable"]),
          valuationCadenceDays: { state: "measured" },
        },
      }),
    ).toThrow(/unavailable weightedAverageMaturityDays must be null/);
  });

  it("retains algorithmic reflexivity evidence independently of strong components", () => {
    const base = reviews.algorithmic;
    const result = evaluateV9Backing(
      asset(),
      {
        ...base,
        exogenousBackingShare: 0.5,
        reflexiveBackingShare: 0.5,
      },
      V9_CANDIDATE_POLICY_V1,
    );

    expect(result.structuralReasons).toContainEqual(
      expect.objectContaining({
        kind: "algorithmic-reflexivity",
        severity: "critical",
      }),
    );
  });

  it("does not require an issuer for direct non-obligor collateral", () => {
    const directCrypto = {
      ...reserveExposure("eth"),
      weight: 1,
      assetClass: "cryptoasset" as const,
      issuerOrObligorKey: null,
      failureDomains: [{ kind: "chain" as const, key: "ethereum" }],
    };
    const result = evaluateV9Backing(
      { ...asset(), reserveExposures: [directCrypto] },
      reviews.cdp,
      V9_CANDIDATE_POLICY_V1,
    );
    expect(result.rateability).toBe("rateable");
    expect(result.score).not.toBeNull();
  });
});

describe("Safety Score v9 CDP collateralization bands (Lever 4)", () => {
  const cdpBase = reviews.cdp;
  const collateralizationReason = (result: ReturnType<typeof evaluateV9Backing>) =>
    result.structuralReasons.find((reason) => reason.pathKey === "mechanism:collateralization-parameters");

  it("retains a high-severity signal for a solvent-but-thin CDP without a duplicate ceiling", () => {
    const result = evaluateV9Backing(asset(), { ...cdpBase, collateralizationRatio: 1.03 }, V9_CANDIDATE_POLICY_V1);
    expect(collateralizationReason(result)).toMatchObject({ kind: "unsafe-backing", severity: "high" });
    expect(result.structuralReasons.some((reason) => reason.severity === "critical")).toBe(false);
  });

  it("keeps a moderate rung in [1.05, 1.10) so there is no critical->nothing cliff", () => {
    const result = evaluateV9Backing(asset(), { ...cdpBase, collateralizationRatio: 1.07 }, V9_CANDIDATE_POLICY_V1);
    expect(collateralizationReason(result)).toMatchObject({ severity: "moderate" });
  });

  it("never fires the CR signal for a 1:1 aggregator / PSM (metric applicability not-applicable)", () => {
    const psm = V9MechanismRiskReviewSchema.parse({
      ...cdpBase,
      collateralizationRatio: null,
      liquidationCapacityRatio: null,
      metricApplicability: {
        collateralizationRatio: unmeasuredMetric("not-applicable", "No per-token collateral vault exists; 1:1 aggregator.", ["evidence:cr-na"]),
        liquidationCapacityRatio: unmeasuredMetric("not-applicable", "No committed debt-offset liquidation pool exists.", ["evidence:liquidation-na"]),
      },
    });
    if (psm.archetype !== "cdp") throw new Error("unexpected archetype");
    const result = evaluateV9Backing(asset(), psm, V9_CANDIDATE_POLICY_V1);
    expect(collateralizationReason(result)).toBeUndefined();
  });

  it("retains critical undercollateralization evidence for a genuinely undercollateralized CDP", () => {
    const result = evaluateV9Backing(asset(), { ...cdpBase, collateralizationRatio: 0.95 }, V9_CANDIDATE_POLICY_V1);
    expect(collateralizationReason(result)).toMatchObject({
      kind: "unsafe-backing",
      severity: "critical",
    });
  });

  it("escalates a thin CDP with observed material bad debt to critical via the CR predicate only", () => {
    const result = evaluateV9Backing(
      asset(),
      { ...cdpBase, collateralizationRatio: 1.03, shutdownAndBadDebt: weakObservedFact("shutdown") },
      V9_CANDIDATE_POLICY_V1,
    );
    expect(collateralizationReason(result)).toMatchObject({ severity: "critical" });
    // `weak` bad-debt quality must NOT trip the untouched shutdown-and-bad-debt component
    // (that structural component only fires on `failed`) — the critical comes from the CR gate.
    expect(result.structuralReasons.some((reason) => reason.pathKey === "mechanism:shutdown-and-bad-debt")).toBe(false);
  });
});

describe("v10 scoped assurance fragments", () => {
  const unknownAssurance: V9MechanismFactV1 = { status: { ...knownStatus("evidence:searched", "mechanism.required"), observationState: "bounded-unknown", gapIds: ["gap:issuer-undisclosed"] }, quality: null, failureDomains: [] };
  const strongAssurance: V9MechanismFactV1 = { status: knownStatus("evidence:claim", "mechanism.required"), quality: "strong", failureDomains: [] };
  const reserve = backingAsset([exposure({ key: "cash", weight: 1, policyRuleId: "mechanism.required" })], [], knownStatus("evidence:reserves", "mechanism.required"));
  const baseline: V9FiatCashMechanismRiskReview = { archetype: "fiat-cash", claimAndSegregation: strongAssurance, custodyContinuity: strongAssurance, assuranceAndReconciliation: unknownAssurance };

  function score(fact: V9MechanismFactV1, seasoned = false) {
    return evaluateV9Backing({ ...reserve, ...(seasoned ? { trackRecordMonths: 120 } : {}) }, { ...baseline, assuranceAndReconciliation: fact }, V9_CANDIDATE_POLICY_V1);
  }

  it("partial verified assurance cannot worsen unknown; unknown remainder keeps its charge and no seasoning", () => {
    const partial: V9MechanismFactV1 = { ...unknownAssurance, scopedAssessments: [
      { scopeId: "trust", share: 0.25, quality: "adequate", status: knownStatus("evidence:trust", "mechanism.required") },
      { scopeId: "remainder", share: 0.75, quality: null, status: unknownAssurance.status },
    ] };
    const before = score(unknownAssurance);
    const after = score(partial);
    expect(after.score!).toBeGreaterThan(before.score!);
    const fragments = after.contributions.filter(row => row.componentKey.includes(":scope:"));
    const covered = fragments.find(row => row.componentKey.endsWith(":trust"))!;
    const remainder = fragments.find(row => row.componentKey.endsWith(":remainder"))!;
    expect(covered).toMatchObject({ score: 87, observationState: "known" });
    expect(remainder).toMatchObject({
      score: unknownQuality("backing", "U"), observationState: "bounded-unknown", cause: "U",
    });
    expect(covered.normalizedWeight / remainder.normalizedWeight).toBeCloseTo(1 / 3);
    expect(score(partial, true).score).toBe(after.score);
  });

  it("an adverse reviewed fragment lowers rather than hides its measured failure", () => {
    const adverse: V9MechanismFactV1 = { ...unknownAssurance, scopedAssessments: [
      { scopeId: "failed-book", share: 0.25, quality: "failed", status: knownStatus("evidence:failure", "mechanism.required") },
      { scopeId: "remainder", share: 0.75, quality: null, status: unknownAssurance.status },
    ] };
    expect(score(adverse).score!).toBeLessThan(score(unknownAssurance).score!);
  });
});
