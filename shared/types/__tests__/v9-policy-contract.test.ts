import { describe, expect, it } from "vitest";
import candidate from "../../data/safety-score-v9/methodology-policy-candidate-v1.json";
import { V9MethodologyPolicySchema } from "../safety-score-v9";
import { scoreToGrade, V9_GRADE_THRESHOLDS, V9_PILLAR_WEIGHTS } from "../safety-score-v9-grade";
import { V9_POLICY_CONTRACT } from "../v9-policy-contract";

describe("V9 schema policy projection", () => {
  const policy = V9MethodologyPolicySchema.parse(candidate);
  const { formula, backing, control, evidence, supplyAttribution, unknownQuality } = policy.semantic;

  it("preserves every grade boundary and pillar weight", () => {
    expect(V9_PILLAR_WEIGHTS).toStrictEqual(formula.pillarWeights);
    expect(V9_GRADE_THRESHOLDS).toStrictEqual(formula.gradeThresholds.map(({ grade, minScore }) => ({ grade, min: minScore })));
    for (const { grade, minScore } of formula.gradeThresholds) {
      expect(scoreToGrade(minScore)).toBe(grade);
    }
  });

  it("retains the validated vocabulary order, exclusions and time limits", () => {
    expect(V9_POLICY_CONTRACT.boundedAttributionReasonCodes).toStrictEqual(
      policy.reasonRegistry.filter((row) => row.defaultTreatment !== "diagnostic").map((row) => row.code),
    );
    expect(V9_POLICY_CONTRACT.reserveAssetClasses).toStrictEqual(Object.keys(backing.reserve.assetClassQuality));
    expect(V9_POLICY_CONTRACT.materialExposureShare).toBe(backing.structural.materialExposureShare);
    expect(V9_POLICY_CONTRACT.reviewedResearchMaxAgeSec).toBe(evidence.evidenceExpiry.reviewedResearchMaxAgeSec);
    expect(V9_POLICY_CONTRACT.oracleTierQuality).toStrictEqual(control.oracleTierQuality);
    expect(V9_POLICY_CONTRACT.unknownControlQuality).toStrictEqual(unknownQuality.control);
    expect(V9_POLICY_CONTRACT.supplyAttribution.censusMaxAgeSec).toBe(
      supplyAttribution.chainSupplyMaxAgeBySource.maxAgeSecBySource["deployment-supply-census-v1"],
    );
  });
});
