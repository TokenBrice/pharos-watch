import { describe, expect, it } from "vitest";
import { V9_CANDIDATE_POLICY_V1, unknownQuality, loadV9MethodologyPolicy, resolveV9ReasonTreatment } from "../safety-score-v9/policy";
import {
  type V9AdverseAttribution,
  type V9BoundedUncertaintyAttribution,
  scoreV9Input,
} from "../safety-score-v9/formula";
import {
  propagateV9SerialParentBoundedUncertaintyAttribution,
  propagateV9SerialParentAdverseAttribution,
  resolveV9SerialParentBoundedUncertaintyAttribution,
  resolveV9SerialParentAdverseAttribution,
  scoreV9EvaluatedAsset,
  type V9ProductionScoreInput,
  projectV9DependencyScore,
} from "../safety-score-v9/score";
import { computeV9ResultDigest, projectCompactV9ScoreTrace } from "../safety-score-v9/trace";
import {
  makeV9Pillar as pillar,
  makeV9ProductionScoreInput,
  makeV9ScoringInput,
  makeV9Signal,
} from "./safety-score-v9-score.test-support";
import {
  type V9StructuralSignal,
  type V9ScoringInput,
  V9MethodologyPolicySchema,
  type V9MethodologyPolicy,
  type V9EvidenceLevel,
} from "../../types/safety-score-v9";
import { isV9SharedControllerSignalAlreadyPriced } from "../safety-score-v9/scoped-risk";
import { aggregateV9SmoothBoundedHeadroom, type V9AggregationPillars } from "../safety-score-v9/aggregation";
import { evaluateV9EconomicControl } from "../safety-score-v9/control";
import { makeEconomicControlArgs, makeDeploymentControl, makeEconomicControlFacts, makeReviewedMintInput } from "./safety-score-v9-fixtures.test-support";

const POLICY = V9_CANDIDATE_POLICY_V1;
const DIGEST = "a".repeat(64);
const BUILD_DIGEST = "b".repeat(64);
const BASE_ID = `report-cards-input:v1:${"c".repeat(64)}`;

const pillars3 = (b: number, e = b, c = b) => ({ backing: pillar(b), exit: pillar(e), control: pillar(c) });

function input(overrides: Partial<V9ProductionScoreInput> = {}): V9ProductionScoreInput {
  const identity = makeV9ProductionScoreInput().identity;
  return makeV9ProductionScoreInput({
    ...overrides,
    identity: { ...identity, sourceGenerations: { peg: "peg:1", dex: "dex:1" }, ...overrides.identity },
  });
}

const scoreEval = (overrides: Partial<V9ProductionScoreInput> = {}) => scoreV9EvaluatedAsset(input(overrides), POLICY);
const scoreAsset = (overrides: Partial<V9ProductionScoreInput> = {}) => scoreV9EvaluatedAsset(makeV9ProductionScoreInput(overrides), POLICY);

type ScoreInExtra = Parameters<typeof scoreV9Input> extends [unknown, unknown, ...infer R] ? R : never;
const scoringInput = (overrides: Partial<V9ScoringInput> = {}): V9ScoringInput =>
  makeV9ScoringInput({ assetId: "asset", pillars: { backing: 80, exit: 80, control: 80 }, trackRecordMonths: 48, ...overrides });
const scoreIn = (overrides: Partial<V9ScoringInput> = {}, ...rest: ScoreInExtra) => scoreV9Input(scoringInput(overrides), POLICY, ...rest);

const ROOT_ADVERSE: V9AdverseAttribution = {
  source: "structural-signal", path: "structural:active-control-incident:critical",
  message: "A measured control incident drives the root score.", responsibility: "measured-adverse",
};

const ROOT_BOUNDED_UNCERTAINTY: V9BoundedUncertaintyAttribution = {
  source: "reason", code: "bounded-mechanism-review", path: "backing:mechanism:custody-continuity",
  message: "A bounded backing component remains unresolved.", responsibility: "integration-missing",
  boundedness: "exposure-bounded", cause: "U", causeGapIds: ["root:gap:custody-continuity"],
};

describe("scoreV9EvaluatedAsset", () => {
  it.each([
    { severity: "high" as const, exposedQuality: 64 },
    { severity: "moderate" as const, exposedQuality: 79 },
  ])("restores $severity shared-chain quality as proportional loss, not a cap", ({ severity, exposedQuality }) => {
    const signal: V9StructuralSignal = {
      kind: "critical-dependency", severity, reason: "Measured independent chain concentration.",
      economicLossScope: "deployment", responsibility: "measured-adverse",
      materialSharePct: 50, exposureKey: "slice:chain", riskEventKey: "chain:failure",
      failureDomainKeys: ["chain:fixture"], evidence: [],
    };
    const trace = scoreEval({ dependencyStructuralSignals: [signal] });
    expect(trace.deploymentAdjustedScore).toBe(95 - (95 - exposedQuality) * 0.5);
    expect(trace.deploymentAdjustments[0]?.exposedScore).toBe(exposedQuality);
    expect(trace.caps).toEqual([]);
    expect(scoreEval({ dependencyStructuralSignals: [{ ...signal, exposedScore: 40 }] }).deploymentAdjustedScore).toBe(67.5);
    const unresolved = scoreEval({
      dependencyStructuralSignals: [{ ...signal, materialSharePct: undefined, responsibility: "integration-missing" }],
    });
    expect(unresolved.deploymentAdjustedScore).toBe(95);
    expect(unresolved.unresolvedDeploymentSignals[0]?.exposureShare).toBeNull();
  });

  it("binds the score to fact, policy, build, clock, and source identities", () => {
    expect(scoreEval()).toMatchObject({
      finalScore: 95, finalGrade: "A+", factSetDigest: DIGEST, baseInputGenerationId: BASE_ID,
      evaluationBuildDigest: BUILD_DIGEST, asOfSec: 1_000, sourceGenerations: { dex: "dex:1", peg: "peg:1" },
    });
  });

  it("rejects an unavailable included pillar without A/B admission proof", () => {
    expect(() => scoreEval({ pillars: { backing: pillar(100), exit: pillar(null), control: pillar(100) } }))
      .toThrow(/included exit pillar/);
  });

  it.each(["A", "B", "C", "U"] as const)("keeps implementation-age cause %s distinct from known young history", (cause) => {
    const trace = scoreEval({
      trackRecordMonths: null,
      methodologyReasons: [{
        code: "missing-implementation-date", path: "implementation:launch-date", message: "Launch date is unavailable.",
        responsibility: cause === "A" ? "producer-failed" : cause === "B" ? "public-data-uncurated" : cause === "C" ? "issuer-undisclosed" : "unresearched",
        cause, causeGapIds: ["gap:launch-date"],
      }],
    });
    expect(trace.finalScore).toBe(95);
    expect(trace.ratingStatus).toBe("rated");
    expect(trace.partialEvidence === null).toBe(cause === "C" || cause === "U");
    expect(trace.limitingPillars).toEqual([]);
  });

  it.each(["A", "B"] as const)("preserves whole-pillar partial evidence exclusions (%s)", (cause) => {
    const gapId = "gap:excluded-exit";
    const trace = scoreEval({
      pillars: {
        backing: pillar(95), control: pillar(95),
        exit: pillar(null, {
          aggregationDisposition: "excluded-a-b", supportedComponentKeys: [], causeGapIds: [gapId],
          excludedCauseGapIds: [gapId], excludedCauses: [cause], excludedComponentKeys: [],
        }),
      },
    });
    expect(trace.ratingStatus).toBe("rated");
    expect(trace.partialEvidence).toMatchObject({ excludedPillars: ["exit"], causeGapIds: [gapId], causes: [cause] });
    expect(trace.limitingPillars).toEqual([]);
  });

  it.each(["A", "B"] as const)("preserves both peg and methodology A/B constraint triggers (%s)", (cause) => {
    const responsibility = cause === "A" ? "producer-failed" as const : "public-data-uncurated" as const;
    const trace = scoreEval({
      peg: { applicable: true, score: 100, activeDepegBps: null, reasons: [{
        code: "missing-peg-input", path: "peg:input", message: "Peg input is unavailable.",
        responsibility, cause, causeGapIds: ["gap:peg"],
      }] },
      methodologyReasons: [{
        code: "missing-implementation-date", path: "implementation:launch-date", message: "Launch date is unavailable.",
        responsibility, cause, sourceGapId: "gap:methodology",
      }],
    });
    expect(trace.partialEvidence).toEqual({
      reasonCode: "partial-evidence-pipeline-gap", excludedPillars: [],
      excludedComponentKeys: ["implementation:launch-date", "peg:input"],
      causeGapIds: ["gap:methodology", "gap:peg"], causes: [cause],
    });
    expect(trace.limitingPillars).toEqual([]);
  });

  it.each(["A", "B"] as const)("preserves inherited parent partial exclusions (%s)", (cause) => {
    const trace = scoreEval({
      parent: {
        required: true, score: 95, ratingStatus: "rated", propagatedReasons: [],
        partialEvidence: {
          reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["exit"],
          excludedComponentKeys: [], causeGapIds: ["parent:gap:exit"], causes: [cause],
        },
      },
    });
    expect(trace.partialEvidence).toMatchObject({
      excludedPillars: [], excludedComponentKeys: ["dependency:parent"], causeGapIds: ["parent:gap:exit"], causes: [cause],
    });
    expect(trace.limitingPillars).toEqual([]);
  });

  it("does not let a raw insufficient-evidence label manufacture NR", () => {
    const trace = scoreEval({ pillars: { backing: pillar(80, { evidenceLevel: "insufficient" }), exit: pillar(80), control: pillar(80) } });
    expect(trace).toMatchObject({ ratingStatus: "rated", finalScore: 80, finalGrade: "A-", nrReasons: [] });
  });

  it.each(["C", "U"] as const)("accepts real %s component bounds above the whole-pillar C- threshold", (cause) => {
    const reason = {
      code: "material-reserve-slice-unstructured" as const, path: "backing:reserve:concentration:bounded-component",
      message: "The obligor-concentration factor is unresolved.",
      responsibility: cause === "C" ? "issuer-undisclosed" as const : "unresearched" as const,
      cause, causeGapIds: ["gap:obligor-concentration"],
    };
    const trace = scoreEval({
      trackRecordMonths: 0,
      pillars: {
        backing: pillar(54.6372, { reasons: [reason], boundedComponents: [{ reason, score: 35, effectiveScoringWeight: 0.125 }] }),
        exit: pillar(35), control: pillar(58),
      },
    });
    expect(trace).toMatchObject({ finalGrade: "D", ratingStatus: "rated" });
    expect(trace.adverseAttribution).toEqual([]);
    expect(trace.boundedUncertaintyAttribution).toContainEqual(expect.objectContaining({
      source: "reason", code: reason.code, cause, causeGapIds: reason.causeGapIds, path: reason.path,
    }));
  });

  it.each([25, 45])("publishes an evidenced low score %s without a letter-based NR guard", (score) => {
    const trace = scoreEval({ pillars: pillars3(score) });
    expect(trace).toMatchObject({ ratingStatus: "rated", finalScore: score, nrReasons: [] });
  });

  it("rejects conflicting owners for one public fact identity", () => {
    const baseReason = { code: "bounded-mechanism-review" as const, path: "backing:mechanism:custody", message: "Custody evidence is unresolved." };
    expect(() => scoreEval({
      pillars: {
        backing: pillar(70, { reasons: [{ ...baseReason, responsibility: "issuer-undisclosed" }, { ...baseReason, responsibility: "producer-failed" }] }),
        exit: pillar(95), control: pillar(95),
      },
    })).toThrow(/multiple causal owners/);
  });

  it("applies continuous weakest-path aggregation without a hard cap", () => {
    const trace = scoreEval({
      pillars: {
        backing: pillar(30, {
          structuralSignals: [{
            kind: "unsafe-backing", severity: "moderate", reason: "A known backing failure drives the weak path.",
            responsibility: "measured-adverse", pricedInPillar: "backing", failureDomainKeys: ["reserve-issuer:fixture"], evidence: [],
          }],
        }),
        exit: pillar(100), control: pillar(100),
      },
    });
    expect(trace.finalScore).toBe(49);
    expect(trace.aggregation).toMatchObject({ method: "smooth-bounded-headroom", weakestPillar: "backing", headroom: 20 });
    expect(trace.bindingCap).toBeNull();
  });

  it("bounds C/U facts without legacy critical NR or missingness ceilings", () => {
    const critical = scoreEval({
      pillars: {
        backing: pillar(90, { reasons: [{ code: "missing-pillar-evidence", path: "reserve", message: "Missing review", responsibility: "integration-missing" }] }),
        exit: pillar(90), control: pillar(90),
      },
    });
    expect(critical.finalGrade).toBe("A+");

    const bounded = scoreEval({
      pillars: {
        backing: pillar(90, { reasons: [{ code: "material-unknown-reserve-exposure", path: "reserve:slice", message: "Bounded unknown", responsibility: "issuer-undisclosed" }] }),
        exit: pillar(90), control: pillar(90),
      },
    });
    expect(bounded.finalScore).toBe(90);
    expect(bounded.bindingCap).toBeNull();
  });

  it("keeps a child rateable when a bounded-uncertainty D parent cap binds", () => {
    const propagated = resolveV9SerialParentBoundedUncertaintyAttribution(45, [{
      upstreamAssetId: "root", score: 45, blocked: false, boundedUncertaintyAttribution: [ROOT_BOUNDED_UNCERTAINTY],
    }]);
    const trace = scoreEval({
      assetId: "child",
      parent: { required: true, score: 45, propagatedReasons: [], propagatedBoundedUncertaintyAttribution: propagated },
    });
    expect(trace).toMatchObject({ finalScore: 45, finalGrade: "D", adverseAttribution: [] });
    expect(trace.bindingCap?.source).toBe("parent");
    expect(trace.boundedUncertaintyAttribution).toEqual([{
      ...ROOT_BOUNDED_UNCERTAINTY, source: "parent-score",
      path: `parent:root:${ROOT_BOUNDED_UNCERTAINTY.path}`,
      message: `Required parent root: ${ROOT_BOUNDED_UNCERTAINTY.message}`,
    }]);
    expect(propagateV9SerialParentBoundedUncertaintyAttribution("root", propagated)).toEqual(propagated);
  });

  it("retains bounded upstream uncertainty through a serial quality cap", () => {
    const parentUncertainty: V9BoundedUncertaintyAttribution = {
      source: "reason", code: "missing-reserve-composition", path: "backing:reserve-envelope",
      message: "The parent's reserve composition is missing.", responsibility: "integration-missing",
      boundedness: "globally-bounded", cause: "U", causeGapIds: ["parent:gap:reserve-composition"],
    };
    const propagated = resolveV9SerialParentBoundedUncertaintyAttribution(60, [{
      upstreamAssetId: "buidl-like-parent", score: 60, blocked: false, boundedUncertaintyAttribution: [parentUncertainty],
    }]);
    const trace = scoreEval({
      assetId: "serial-child",
      parent: { required: true, score: 60, propagatedReasons: [], propagatedBoundedUncertaintyAttribution: propagated },
    });
    expect(trace.finalScore).toBe(60);
    expect(trace.bindingCap).toMatchObject({ source: "parent", limit: 60 });
    expect(trace.boundedUncertaintyAttribution).toContainEqual({
      ...parentUncertainty, source: "parent-score",
      path: `parent:buidl-like-parent:${parentUncertainty.path}`,
      message: `Required parent buidl-like-parent: ${parentUncertainty.message}`,
    });
  });

  it("propagates nested wrapper attribution once per serial edge", () => {
    const middle = scoreEval({
      assetId: "middle",
      parent: { required: true, score: 45, propagatedReasons: [], propagatedAdverseAttribution: propagateV9SerialParentAdverseAttribution("root", [ROOT_ADVERSE]) },
    });
    const childAttribution = resolveV9SerialParentAdverseAttribution(45, [{
      upstreamAssetId: "middle", score: 45, blocked: false, adverseAttribution: middle.adverseAttribution,
    }]);
    const child = scoreEval({
      assetId: "child",
      parent: { required: true, score: 45, propagatedReasons: [], propagatedAdverseAttribution: childAttribution },
    });
    expect(child.finalGrade).toBe("D");
    expect(child.adverseAttribution).toHaveLength(1);
    expect(child.adverseAttribution[0]?.path).toBe(`parent:middle:parent:root:${ROOT_ADVERSE.path}`);
    expect(propagateV9SerialParentAdverseAttribution("middle", childAttribution)).toEqual(childAttribution);
  });

  it("does not invent parent attribution for unavailable or noncausal parents", () => {
    const unavailable = scoreEval({
      parent: {
        required: true, score: null, ratingStatus: "not-rated", limitedEvidenceCauses: ["D"],
        propagatedAdverseAttribution: propagateV9SerialParentAdverseAttribution("root", [ROOT_ADVERSE]),
        propagatedReasons: [{ code: "critical-unresolved", field: "parent", message: "Measured parent insolvency", cause: "D" }],
      },
    });
    const unattributed = scoreEval({
      parent: { required: true, score: 45, propagatedReasons: [], propagatedAdverseAttribution: [] },
    });
    const nonbinding = resolveV9SerialParentAdverseAttribution(45, [{
      upstreamAssetId: "higher-parent", score: 50, blocked: false, adverseAttribution: [ROOT_ADVERSE],
    }]);
    const childLowerThanParent = scoreEval({
      pillars: {
        backing: pillar(45, {
          structuralSignals: [{
            kind: "unsafe-backing", severity: "moderate", reason: "A measured local backing weakness drives the child score.",
            responsibility: "measured-adverse", pricedInPillar: "backing", failureDomainKeys: ["reserve-issuer:child"], evidence: [],
          }],
        }),
        exit: pillar(45), control: pillar(45),
      },
      parent: { required: true, score: 50, propagatedReasons: [], propagatedAdverseAttribution: propagateV9SerialParentAdverseAttribution("root", [ROOT_ADVERSE]) },
    });

    expect(unavailable).toMatchObject({ finalGrade: "NR", adverseAttribution: [] });
    expect(unattributed.bindingCap?.source).toBe("parent");
    expect(unattributed).toMatchObject({ finalGrade: "D", adverseAttribution: [], boundedUncertaintyAttribution: [] });
    expect(nonbinding).toEqual([]);
    expect(childLowerThanParent).toMatchObject({ finalGrade: "D", bindingCap: null });
    expect(childLowerThanParent.adverseAttribution.some((item) => item.source === "parent-score")).toBe(false);
  });

  it("does not invent attribution from a blocked matching parent", () => {
    const parents = [{ upstreamAssetId: "blocked", score: 45, blocked: true, adverseAttribution: [ROOT_ADVERSE], boundedUncertaintyAttribution: [ROOT_BOUNDED_UNCERTAINTY] }];
    const trace = scoreEval({
      parent: {
        required: true, score: 45, propagatedReasons: [],
        propagatedAdverseAttribution: resolveV9SerialParentAdverseAttribution(45, parents),
        propagatedBoundedUncertaintyAttribution: resolveV9SerialParentBoundedUncertaintyAttribution(45, parents),
      },
    });
    expect(trace).toMatchObject({ finalGrade: "D", adverseAttribution: [], boundedUncertaintyAttribution: [] });
  });

  it("retains every causal tied parent once under reversal and duplication", () => {
    const parents = ["alpha", "beta", "higher"].map((upstreamAssetId) => ({
      upstreamAssetId, score: upstreamAssetId === "higher" ? 60 : 45, blocked: false,
      adverseAttribution: [ROOT_ADVERSE], boundedUncertaintyAttribution: [ROOT_BOUNDED_UNCERTAINTY],
    }));
    for (const ordered of [parents, [...parents].reverse(), [...parents, ...parents]]) {
      const trace = scoreEval({
        parent: {
          required: true, score: 45, propagatedReasons: [],
          propagatedAdverseAttribution: resolveV9SerialParentAdverseAttribution(45, ordered),
          propagatedBoundedUncertaintyAttribution: resolveV9SerialParentBoundedUncertaintyAttribution(45, ordered),
        },
      });
      expect(trace).toMatchObject({ finalGrade: "D", finalScore: 45 });
      expect(trace.adverseAttribution).toEqual(["alpha", "beta"].map((id) => ({
        ...ROOT_ADVERSE, source: "parent-score", path: `parent:${id}:${ROOT_ADVERSE.path}`, message: `Required parent ${id}: ${ROOT_ADVERSE.message}`,
      })));
      expect(trace.boundedUncertaintyAttribution).toEqual(["alpha", "beta"].map((id) => ({
        ...ROOT_BOUNDED_UNCERTAINTY, source: "parent-score",
        path: `parent:${id}:${ROOT_BOUNDED_UNCERTAINTY.path}`, message: `Required parent ${id}: ${ROOT_BOUNDED_UNCERTAINTY.message}`,
      })));
    }
  });

  it("creates stable compact traces and result digests across input order", () => {
    const left = scoreEval({ assetId: "left" });
    const right = scoreEval({ assetId: "right" });
    expect(projectCompactV9ScoreTrace(left)).toMatchObject({ assetId: "left", score: 95, grade: "A+" });
    expect(computeV9ResultDigest([left, right])).toBe(computeV9ResultDigest([right, left]));
  });
});

describe("simplified score limits", () => {
  it.each([0, 5.99, 6, 23.99])("applies one young-implementation ceiling at %s months", (trackRecordMonths) => {
    const trace = scoreEval({ trackRecordMonths });
    expect(trace.finalScore).toBe(84);
    expect(trace.caps.map((cap) => cap.source)).toEqual(["track-record"]);
  });

  it.each([24, 27, 35.99, 36, 120, null])("has no age ceiling at %s months", (trackRecordMonths) => {
    const trace = scoreEval({ trackRecordMonths });
    expect(trace.caps).toEqual([]);
    expect(trace.finalScore).toBe(95);
  });

  it("keeps nearest-integer own rounding when a fractional ceiling is nonbinding", () => {
    const trace = scoreEval({ pillars: pillars3(74.5), parent: { required: true, score: 75.9, propagatedReasons: [] } });
    expect(trace).toMatchObject({ finalScore: 75, bindingCap: null });
    expect(trace.caps[0].limit).toBe(75);
  });

  it("rates a three-pillar limited-evidence result and passes its computed value to a child", () => {
    const parent = scoreEval({
      assetId: "evidenced-parent",
      pillars: {
        backing: pillar(49.43, { evidenceLevel: "limited", limitedEvidenceCauses: ["U"], causeGapIds: ["gap:backing"] }),
        exit: pillar(48.82, { evidenceLevel: "limited", limitedEvidenceCauses: ["C"], causeGapIds: ["gap:exit"] }),
        control: pillar(70),
      },
    });
    expect(parent.ratingStatus).toBe("rated");
    expect(parent.finalScore).not.toBeNull();
    const child = scoreEval({ assetId: "evidenced-child", parent: { required: true, score: parent.inheritableScore, propagatedReasons: [] } });
    expect(child.finalScore).toBe(parent.finalScore);
  });
});

describe("source-bound realized holder loss", () => {
  const occurredAt = "2024-01-01";
  const occurredSec = Date.parse(occurredAt) / 1000;
  const event = {
    incidentId: "holder-loss", assetId: "loss-fixture", scope: { kind: "holder-exit" as const },
    occurredAt, realizedHolderLossPct: 2.95,
    primarySources: [{ label: "Executed holder haircut", url: "https://example.com/holder-loss", publishedAt: occurredAt }],
    finding: "A mandatory withdrawal haircut reduced the whole holder claim.",
  };
  function lossScore(ageDays: number, events = [event]) {
    const fixture = input({ assetId: "loss-fixture", realizedHolderLossEvents: events });
    return scoreV9EvaluatedAsset({ ...fixture, identity: { ...fixture.identity, asOfSec: occurredSec + ageDays * 86_400 } }, POLICY);
  }
  describe.each([
    { lossPct: 1, initialLimit: 49, caps: [49, 53, 74, 99, 100], scores: [49, 53, 74, 95, 95] },
    { lossPct: 25, initialLimit: 39, caps: [39, 44, 69, 99, 100], scores: [39, 44, 69, 95, 95] },
  ])("$lossPct% realized loss", ({ lossPct, initialLimit, caps, scores }) => {
    it.each([0, 1, 364, 365])("holds the first-year ceiling at day %s", (day) => {
      const trace = lossScore(day, [{ ...event, realizedHolderLossPct: lossPct }]);
      expect(trace.finalScore).toBe(initialLimit);
      expect(trace.bindingCap?.source).toBe("realized-holder-loss");
      expect(trace.adverseAttribution).toContainEqual(expect.objectContaining({
        source: "realized-holder-loss", path: "incident:holder-loss",
        message: expect.stringContaining(event.primarySources[0].url),
      }));
    });
    it.each([365.1, 400, 547.5, 729, 730].map((day, i) => [day, caps[i], scores[i]]))("relaxes continuously before integer flooring at day %s", (day, cap, score) => {
      const trace = lossScore(day, [{ ...event, realizedHolderLossPct: lossPct }]);
      expect(trace.finalScore).toBe(score);
      expect(trace.caps.find((c) => c.source === "realized-holder-loss")?.limit).toBe(cap);
      if (day === 730) expect(trace.bindingCap).toBeNull();
    });
  });
  describe.each([
    { lossPct: 0.99, initialLimit: null },
    { lossPct: 1, initialLimit: 49 },
    { lossPct: 24.99, initialLimit: 49 },
    { lossPct: 25, initialLimit: 39 },
    { lossPct: 49, initialLimit: 39 },
  ])("severity boundary at $lossPct% loss", ({ lossPct, initialLimit }) => {
    it.each([0, 365, 730])("uses the correct tier at day %s", (day) => {
      const trace = lossScore(day, [{ ...event, realizedHolderLossPct: lossPct }]);
      const limit = initialLimit === null ? undefined : day === 730 ? 100 : initialLimit;
      expect(trace.caps.find((cap) => cap.source === "realized-holder-loss")?.limit).toBe(limit);
      expect(trace.finalScore).toBe(Math.min(95, limit ?? 100));
    });
  });
  it("does not price a future event, sub-threshold loss, or absence of proved holder loss", () => {
    expect(lossScore(-1).finalScore).toBe(95);
    expect(lossScore(0, [{ ...event, realizedHolderLossPct: 0.99 }]).finalScore).toBe(95);
    expect(lossScore(0, []).finalScore).toBe(95);
  });
  it("uses the minimum admitted event ceiling regardless of order or duplicate witnesses", () => {
    const older = { ...event, incidentId: "older-loss", occurredAt: "2022-01-01" };
    expect(lossScore(10, [older, event]).finalScore).toBe(49);
    expect(lossScore(10, [event, older, event]).finalScore).toBe(49);
    const severe = { ...event, incidentId: "severe-loss", realizedHolderLossPct: 49 };
    expect(lossScore(10, [event, severe, older]).finalScore).toBe(39);
    expect(lossScore(10, [older, severe, event, severe]).finalScore).toBe(39);
  });
});

describe("identity-free speculative-credit residual limit", () => {
  const signal: V9StructuralSignal = {
    kind: "speculative-credit", severity: "high",
    reason: "An admitted speculative-credit high signal retains its residual limit.",
    responsibility: "measured-adverse", economicLossScope: "reserve-claim",
    pricedInPillar: "backing", failureDomainKeys: [], evidence: [],
  };
  const creditScore = (overrides: Partial<V9StructuralSignal> = {}, quality = 95, assetId = "credit-fixture") =>
    scoreEval({ assetId, pillars: pillars3(quality), dependencyStructuralSignals: [{ ...signal, ...overrides }] });

  it.each([58, 59, 60])("caps only scores above 59, starting from %s", (quality) => {
    const trace = creditScore({}, quality);
    expect(trace.finalScore).toBe(Math.min(quality, 59));
    expect(trace.caps).toContainEqual(expect.objectContaining({ source: "speculative-credit", limit: 59 }));
    expect(trace.bindingCap?.source ?? null).toBe(quality > 59 ? "speculative-credit" : null);
  });
  it.each(["unrelated-one", "unrelated-two"])("does not select asset identity %s", (assetId) => {
    const trace = creditScore({}, 95, assetId);
    expect(trace.finalScore).toBe(59);
    expect(trace.adverseAttribution).toContainEqual(expect.objectContaining({
      source: "structural-signal", path: "structural:speculative-credit:high",
    }));
  });
  const cases: { label: string; overrides: Partial<V9StructuralSignal>; eligible: boolean }[] = [
    { label: "reserve claim already priced in Backing", overrides: {}, eligible: true },
    { label: "global claim", overrides: { economicLossScope: "global-claim" }, eligible: true },
    { label: "unpriced reserve claim", overrides: { pricedInPillar: undefined }, eligible: true },
    { label: "legacy unscoped measured signal", overrides: { economicLossScope: undefined }, eligible: true },
    { label: "legacy unscoped admitted signal", overrides: { economicLossScope: undefined, responsibility: undefined }, eligible: true },
    { label: "scoped signal without adverse admission", overrides: { responsibility: undefined }, eligible: false },
    { label: "unscoped integration gap", overrides: { economicLossScope: undefined, responsibility: "integration-missing" }, eligible: false },
    { label: "access-only claim", overrides: { economicLossScope: "access-only" }, eligible: false },
    { label: "deployment claim", overrides: { economicLossScope: "deployment", exposureKey: "deployment:fixture", riskEventKey: "risk:fixture" }, eligible: false },
    { label: "moderate credit signal", overrides: { severity: "moderate" }, eligible: false },
    { label: "critical credit signal", overrides: { severity: "critical" }, eligible: false },
    { label: "centralized mint", overrides: { kind: "centralized-mint", economicLossScope: "global-claim" }, eligible: false },
    { label: "unsafe backing", overrides: { kind: "unsafe-backing" }, eligible: false },
  ];
  it.each(cases)("preserves R1 eligibility for $label", ({ overrides, eligible }) => {
    const trace = creditScore(overrides);
    expect(trace.finalScore).toBe(eligible ? 59 : 95);
    expect(trace.caps.some((cap) => cap.source === "speculative-credit")).toBe(eligible);
  });
});

describe("genuinely unavailable pillars", () => {
  const pillars = ["backing", "exit", "control"] as const;
  for (let mask = 0; mask < 8; mask++) {
    it(`uses only admitted evidence without fabricating A/B causes for availability mask ${mask}`, () => {
      const included = pillars.filter((_, index) => (mask & (1 << index)) !== 0);
      const evaluation = (key: typeof pillars[number]) => included.includes(key)
        ? pillar(90) : pillar(null, { aggregationDisposition: "unavailable", supportedComponentKeys: [] });
      const trace = scoreEval({ pillars: { backing: evaluation("backing"), exit: evaluation("exit"), control: evaluation("control") } });
      expect(trace.includedPillars).toEqual(included);
      if (included.length === 3) expect(trace.partialEvidence).toBeNull();
      else expect(trace.partialEvidence).toMatchObject({ excludedPillars: pillars.filter((key) => !included.includes(key)).sort(), causes: [], causeGapIds: [] });
      expect(trace.causeGapIds).toEqual([]);
      if (included.length < 2) {
        expect(trace).toMatchObject({ ratingStatus: "pipeline-gap", finalScore: null });
      } else {
        expect(trace.ratingStatus).toBe("rated");
        expect(trace.finalScore).toBe([null, null, null, 76, null, 67, 67, 90][mask]);
        expect(trace.diagnosticPillarScores).toEqual(Object.fromEntries(pillars.map((key) => [key, included.includes(key) ? 90 : null])));
        expect(trace.aggregation?.pricedUnknownPillars.map((item) => item.pillar)).toEqual(pillars.filter((key) => !included.includes(key)));
        expect(trace.effectiveScoringWeights!.backing + trace.effectiveScoringWeights!.exit + trace.effectiveScoringWeights!.control).toBeCloseTo(1);
      }
    });
  }

  it.each(["unavailable", "excluded-a-b"] as const)(
    "bounds pricedUnknownPillars Exit score for EUROT-like %s Exit with priorVerifiedEmptyExitCeiling (v10.50)",
    (disposition) => {
      const exitBase = disposition === "excluded-a-b"
        ? pillar(null, {
            aggregationDisposition: "excluded-a-b", supportedComponentKeys: [], causeGapIds: ["eurot:gap:dex"],
            excludedCauseGapIds: ["eurot:gap:dex"], excludedCauses: ["A"], excludedComponentKeys: ["exit-routes"],
          })
        : pillar(null, { aggregationDisposition: "unavailable", supportedComponentKeys: [] });
      const uncapped = scoreEval({ pillars: { backing: pillar(38), exit: exitBase, control: pillar(50) } });
      expect(uncapped.finalScore).toBe(45);
      expect(uncapped.aggregation?.pricedUnknownPillars).toContainEqual(expect.objectContaining({ pillar: "exit", score: 50 }));

      const capped = scoreEval({ pillars: { backing: pillar(38), exit: { ...exitBase, pricedUnknownScoreCeiling: 0 }, control: pillar(50) } });
      expect(capped).toMatchObject({ finalScore: 18, finalGrade: "F" });
      expect(capped.aggregation?.pricedUnknownPillars).toContainEqual(expect.objectContaining({ pillar: "exit", score: 0 }));
    },
  );
});

describe("V9 cap limits are quantized into the published score space", () => {
  const scoreQuant = (overrides: Partial<V9ScoringInput> = {}) =>
    scoreIn({ assetId: "quantization-probe", trackRecordMonths: 120, ...overrides });

  it("floors a fractional parent limit to a whole published point", () => {
    const trace = scoreQuant({ parentRequired: true, parentScore: 49.55 });
    expect(trace.caps.find((cap) => cap.source === "parent")?.limit).toBe(49);
    expect(trace.bindingCap?.limit).toBe(49);
  });

  it("never raises a ceiling: the floored limit is at or below the measured limit", () => {
    for (const measured of [43.45, 49.55, 52.2, 61.9, 65.55, 78.5, 81.8]) {
      const parentCap = scoreQuant({ parentRequired: true, parentScore: measured }).caps.find((cap) => cap.source === "parent");
      expect(parentCap?.limit).toBeLessThanOrEqual(measured);
      expect(measured - parentCap!.limit).toBeLessThan(1);
    }
  });

  it("emits only integer ceilings", () => {
    const trace = scoreQuant({ parentRequired: true, parentScore: 61.9, evidenceLevel: "limited", trackRecordMonths: 12 });
    for (const cap of trace.caps) expect(Number.isInteger(cap.limit)).toBe(true);
  });

  it("leaves an already-integral limit untouched", () => {
    expect(scoreQuant({ parentRequired: true, parentScore: 74 }).caps.find((cap) => cap.source === "parent")?.limit).toBe(74);
  });

  it("keeps the published score unchanged when flooring a fractional limit", () => {
    const fractional = scoreQuant({ parentRequired: true, parentScore: 49.55 });
    const integral = scoreQuant({ parentRequired: true, parentScore: 49 });
    expect(fractional.finalScore).toBe(integral.finalScore);
    expect(fractional.finalGrade).toBe(integral.finalGrade);
  });
});

const compositeSignal = (overrides: Partial<V9StructuralSignal> = {}) => makeV9Signal({ exposedScore: 40, ...overrides });
const scoreComp = (overrides: Partial<V9ScoringInput> = {}) => scoreIn({ assetId: "composite-integration", ...overrides });

describe("Safety Score v9 continuous composite and scoped risk integration", () => {
  it("does not fall when the identity of the weakest pillar crosses", () => {
    const before = scoreComp({ pillars: { backing: 100, exit: 50, control: 49.9 } });
    const after = scoreComp({ pillars: { backing: 100, exit: 50, control: 50.1 } });
    expect(before.finalScore).not.toBeNull();
    expect(after.finalScore).not.toBeNull();
    expect(after.finalScore!).toBeGreaterThanOrEqual(before.finalScore!);
    expect(before.aggregation?.headroom).toBe(20);
    expect(after.aggregation?.headroom).toBe(20);
  });

  it("replaces the weakest-plus-headroom cap with a continuous aggregate", () => {
    const trace = scoreComp({
      pillars: { backing: 30, exit: 100, control: 100 },
      unresolved: [{ code: "no-viable-exit-path", reason: "A measured adverse fixture explains the sub-floor quality.", critical: false, responsibility: "measured-adverse" }],
    });
    expect(trace.finalScore).toBe(49);
    expect(trace.aggregation).toMatchObject({ method: "smooth-bounded-headroom", weakestPillar: "backing", weakestScore: 30, headroom: 20 });
    expect(trace.aggregation!.score).toBeGreaterThan(30);
    expect(trace.aggregation!.score).toBeLessThan(trace.weightedQuality!);
  });

  it("prices known deployment exposure proportionally instead of hard-capping the whole asset", () => {
    const trace = scoreComp({ structuralSignals: [compositeSignal()] });
    expect(trace).toMatchObject({ baseAssetScore: 80, deploymentAdjustedScore: 60, finalScore: 60, bindingCap: null });
    expect(trace.deploymentAdjustments).toEqual([
      expect.objectContaining({ failureDomainKey: "chain:bounded", exposureShare: 0.5, exposedScore: 40, adjustmentPoints: 20 }),
    ]);
  });

  it("does not charge a deployment fact already priced in a pillar", () => {
    const trace = scoreComp({ structuralSignals: [compositeSignal({ pricedInPillar: "control" })] });
    expect(trace).toMatchObject({ finalScore: 80, deploymentAdjustments: [], caps: [] });
  });

  it("keeps unknown deployment exposure as an evidence limitation without a whole-asset cap", () => {
    const trace = scoreComp({ structuralSignals: [compositeSignal({ materialSharePct: undefined, responsibility: "integration-missing" })] });
    expect(trace).toMatchObject({ finalScore: 80, bindingCap: null, caps: [], adverseAttribution: [] });
    expect(trace.unresolvedDeploymentSignals).toEqual([expect.objectContaining({ failureDomainKeys: ["chain:bounded"], exposureShare: null })]);
  });

  it.each(["producer-failed", "integration-missing", "method-unsupported", "issuer-undisclosed"] as const)(
    "does not price known-share %s evidence as measured deployment loss",
    (responsibility) => {
      const trace = scoreComp({ structuralSignals: [compositeSignal({ materialSharePct: 50, responsibility })] });
      expect(trace).toMatchObject({ finalScore: 80, deploymentAdjustments: [], unresolvedDeploymentSignals: [], caps: [], adverseAttribution: [] });
    },
  );

  it("leaves access and global authority signals in their owning pillars, without composite caps", () => {
    const access = scoreComp({ structuralSignals: [compositeSignal({ economicLossScope: "access-only", failureDomainKeys: ["dex-protocol:venue"] })] });
    const global = scoreComp({ structuralSignals: [compositeSignal({ economicLossScope: "global-claim", materialSharePct: 100, failureDomainKeys: ["mint-control:issuer"] })] });
    expect(access).toMatchObject({ finalScore: 80, caps: [] });
    expect(global).toMatchObject({ finalScore: 80, bindingCap: null });
  });

  it.each(["producer-failed", "integration-missing", "method-unsupported", "issuer-undisclosed"] as const)(
    "does not turn %s global evidence into a measured structural cap",
    (responsibility) => {
      const trace = scoreComp({
        structuralSignals: [compositeSignal({ economicLossScope: "global-claim", materialSharePct: 100, responsibility, failureDomainKeys: [`global:${responsibility}`] })],
      });
      expect(trace).toMatchObject({ finalScore: 80, caps: [], adverseAttribution: [] });
    },
  );

  it("does not hard-cap a reserve slice already owned by backing", () => {
    const trace = scoreComp({
      structuralSignals: [compositeSignal({ kind: "unsafe-backing", economicLossScope: "reserve-claim", pricedInPillar: "backing", failureDomainKeys: ["reserve-custodian:bank"] })],
    });
    expect(trace).toMatchObject({ finalScore: 80, caps: [], deploymentAdjustments: [] });
  });

  it("prices only policy-admitted deployment quality without charging an already-priced root twice", () => {
    const pricedControllers = new Set(["ethereum:root-controller"]);
    const independent = compositeSignal({ exposedScore: undefined, failureDomainKeys: ["upgrade-control:ethereum:independent-controller"] });
    expect(isV9SharedControllerSignalAlreadyPriced(independent, [], pricedControllers)).toBe(false);
    const trace = scoreComp({ structuralSignals: [independent] });
    expect(trace).toMatchObject({ deploymentAdjustedScore: 72, finalScore: 72, caps: [] });
    expect(trace.deploymentAdjustments).toEqual([expect.objectContaining({ exposedScore: 64, exposureShare: 0.5, adjustmentPoints: 8 })]);

    const absentPolicy = scoreComp({ structuralSignals: [{ ...independent, kind: "centralized-mint" }] });
    expect(absentPolicy).toMatchObject({ finalScore: 80, deploymentAdjustments: [] });

    const ownRoot = { ...independent, failureDomainKeys: ["upgrade-control:ethereum:root-controller"] };
    const alreadyPriced = isV9SharedControllerSignalAlreadyPriced(ownRoot, [], pricedControllers);
    expect(alreadyPriced).toBe(true);
    expect(scoreComp({ structuralSignals: [{ ...ownRoot, pricedInPillar: alreadyPriced ? "control" : undefined }] }))
      .toMatchObject({ finalScore: 80, deploymentAdjustments: [] });
  });

  it("does not apply a second whole-score charge for shared controllers or unbounded mint power", () => {
    const signals = [
      compositeSignal({ kind: "centralized-mint", economicLossScope: "global-claim", pricedInPillar: "control" }),
      compositeSignal({ kind: "critical-dependency", economicLossScope: "global-claim", failureDomainKeys: ["controller:shared"] }),
      compositeSignal({ kind: "critical-dependency", economicLossScope: "global-claim", failureDomainKeys: ["controller:shared"] }),
    ];
    const trace = scoreComp({ structuralSignals: signals });
    expect(trace).toMatchObject({ finalScore: 80, caps: [] });
    expect(trace.structuralSignals).toEqual(signals);
  });
});

const WEIGHTS = { backing: 0.4, exit: 0.35, control: 0.25 } as const;
const PILLARS = ["backing", "exit", "control"] as const;
const BOUNDARIES = [0, 1, 35, 50, 90, 99, 100];

describe("cause-aware fixed-H20 aggregation", () => {
  for (let mask = 0; mask < 8; mask++) {
    const included = PILLARS.filter((_, index) => (mask & (1 << index)) !== 0);
    it(`conserves support and is coordinate-monotone for mask ${mask}`, () => {
      for (const backing of BOUNDARIES) for (const exit of BOUNDARIES) for (const control of BOUNDARIES) {
        const values = { backing, exit, control };
        const scores: V9AggregationPillars = {
          backing: included.includes("backing") ? backing : unknownQuality("backing", "U"),
          exit: included.includes("exit") ? exit : unknownQuality("exit", "U"),
          control: included.includes("control") ? control : unknownQuality("control", "U"),
        };
        const result = aggregateV9SmoothBoundedHeadroom(scores, WEIGHTS, 20, included);
        if (included.length < 2) { expect(result).toBeNull(); continue; }
        expect(result).not.toBeNull();
        const trace = result!;
        const supportedMean = PILLARS.reduce((sum, p) => sum + scores[p]! * WEIGHTS[p], 0);
        const minimum = Math.min(...PILLARS.map((p) => scores[p]!));
        expect(trace.supportCeiling).toBeCloseTo(supportedMean, 12);
        expect(trace.score).toBeCloseTo(minimum + 20 * Math.tanh((supportedMean - minimum) / 20), 12);
        expect(trace.score).toBeGreaterThanOrEqual(minimum - 1e-10);
        expect(trace.score).toBeLessThanOrEqual(supportedMean + 1e-10);
        expect(supportedMean).toBeLessThanOrEqual(Math.max(...PILLARS.map((p) => scores[p]!)) + 1e-10);
        for (const p of PILLARS) {
          expect(trace.effectiveScoringWeights[p]).toBeCloseTo(WEIGHTS[p], 12);
          if (!included.includes(p) || values[p] === 100) continue;
          const improved = aggregateV9SmoothBoundedHeadroom({ ...scores, [p]: values[p] + 1 }, WEIGHTS, 20, included)!;
          expect(improved.score).toBeGreaterThanOrEqual(trace.score - 1e-10);
        }
      }
    });

    it(`publishes the correct availability state for mask ${mask}`, () => {
      const evalPillar = (key: typeof PILLARS[number]) => included.includes(key) ? pillar(90) : pillar(null, {
        aggregationDisposition: "excluded-a-b", supportedComponentKeys: [], causeGapIds: [`gap:${key}`],
        excludedCauseGapIds: [`gap:${key}`], excludedCauses: ["A"], excludedComponentKeys: [`${key}:unavailable`],
        evidenceLevel: "insufficient",
        reasons: [{ code: "missing-pillar-evidence", path: key, message: "Captured reader failure", responsibility: "producer-failed", cause: "A", causeGapIds: [`gap:${key}`] }],
      });
      const trace = scoreAsset({ pillars: { backing: evalPillar("backing"), exit: evalPillar("exit"), control: evalPillar("control") } });
      if (included.length >= 2) {
        expect(trace.ratingStatus).toBe("rated");
        expect(trace.finalScore).toBe([null, null, null, 76, null, 67, 67, 90][mask]);
        expect(trace.partialEvidence === null).toBe(included.length === 3);
      } else {
        expect(trace.ratingStatus).toBe("pipeline-gap");
        for (const value of [trace.finalScore, trace.finalGrade, trace.aggregation, trace.weakestPillar, trace.weightedQuality, trace.baseAssetScore, trace.pegMultiplier, trace.preCapScore, trace.inheritableScore, trace.effectiveScoringWeights]) expect(value).toBeNull();
        expect(trace.nrReasons.map((reason) => reason.code)).toEqual([included.length === 0 ? "all-pillars-pipeline-gap" : "single-pillar-pipeline-gap"]);
        expect(trace.bindingCap).toBeNull();
      }
    });
  }

  it.each(["C", "U"] as const)("prices unavailable Exit at its %s constant without renormalization", (cause) => {
    const price = unknownQuality("exit", cause);
    const make = (score: number | null, assetId = "fixture") => scoreAsset({
      assetId,
      pillars: {
        backing: pillar(90), control: pillar(90),
        exit: pillar(score, score === null ? { aggregationDisposition: "unavailable", supportedComponentKeys: [], limitedEvidenceCauses: [cause], causeGapIds: ["gap:exit"] } : {}),
      },
    });
    const missing = make(null);
    expect(missing.aggregation?.pricedUnknownPillars).toEqual([{ pillar: "exit", cause, score: price, causeGapIds: ["gap:exit"] }]);
    expect(missing.diagnosticPillarScores.exit).toBeNull();
    expect(missing.includedPillars).not.toContain("exit");
    expect(missing.effectiveScoringWeights).toEqual(WEIGHTS);
    expect(missing.finalScore).toBe(make(price).finalScore);
    expect(missing.finalScore).toBeLessThanOrEqual(make(55).finalScore!);
    expect(missing.finalScore).toBeGreaterThan(make(0).finalScore!);
    expect(make(null, "unrelated-identity").aggregation).toEqual(missing.aggregation);
    expect(make(null, "unrelated-identity").finalScore).toBe(missing.finalScore);
  });

  it("rejects malformed included scores, duplicate masks and invalid weights", () => {
    expect(() => aggregateV9SmoothBoundedHeadroom({ backing: null, exit: 80, control: 80 }, WEIGHTS, 20)).toThrow(/backing pillar/);
    expect(() => aggregateV9SmoothBoundedHeadroom({ backing: 80, exit: 80, control: 80 }, WEIGHTS, 20, ["exit", "exit"])).toThrow(/unique/);
    for (const weights of [{ backing: 0, exit: 0.75, control: 0.25 }, { backing: NaN, exit: 0.35, control: 0.25 }, { backing: 0.5, exit: 0.35, control: 0.25 }]) {
      expect(() => aggregateV9SmoothBoundedHeadroom({ backing: 80, exit: 80, control: 80 }, weights, 20)).toThrow();
    }
  });
});

const scoreLow = (overrides: Partial<V9ScoringInput> = {}, ...rest: ScoreInExtra) =>
  scoreIn({ pillars: { backing: 35, exit: 35, control: 45 }, ...overrides }, ...rest);
const adverseSignal = (kind: V9StructuralSignal["kind"]): V9StructuralSignal => ({
  kind, severity: "critical", reason: `Measured ${kind}.`, responsibility: "measured-adverse", failureDomainKeys: [], evidence: [],
});

describe("evidence availability without grade or limited-pillar gates", () => {
  it.each([["C", "C"], ["U", "U"], ["C", "U"], ["D", "D"]] as const)(
    "rates admitted %s/%s limited pillars without converting their score to NR",
    (backingCause, exitCause) => {
      const trace = scoreAsset({
        pillars: {
          backing: pillar(50, { evidenceLevel: "limited", limitedEvidenceCauses: [backingCause], causeGapIds: ["gap:backing"] }),
          exit: pillar(50, { evidenceLevel: "limited", limitedEvidenceCauses: [exitCause], causeGapIds: ["gap:exit"] }),
          control: pillar(60),
        },
      });
      const measured = scoreAsset({ pillars: pillars3(50, 50, 60) });
      expect(trace).toMatchObject({ ratingStatus: "rated", finalScore: measured.finalScore, finalGrade: measured.finalGrade, nrReasons: [] });
    },
  );

  it("preserves a low measured F even when no adverse witness was authored", () => {
    const trace = scoreLow();
    expect(trace).toMatchObject({ ratingStatus: "rated", finalGrade: "F", adverseAttribution: [], nrReasons: [] });
    expect(trace.finalScore).toBeLessThan(40);
  });

  it("retains genuinely unavailable required parents rather than inventing a ceiling", () => {
    const trace = scoreLow({ parentRequired: true, parentScore: null }, [{
      code: "missing-parent-score", message: "The required parent is unavailable.", cause: "U", causeGapIds: ["parent:missing"],
    }], [], [], [], [], undefined, {
      includedPillars: ["backing", "exit", "control"], partialEvidence: null, limitingPillars: [], parentStatus: "not-rated",
    });
    expect(trace).toMatchObject({ finalScore: null, finalGrade: "NR" });
  });

  it("keeps fewer than two usable pillars a technical pipeline gap", () => {
    expect(scoreLow({ pillars: { backing: null, exit: null, control: 60 } }))
      .toMatchObject({ ratingStatus: "pipeline-gap", finalScore: null, finalGrade: null });
  });

  it("prices a missing pillar without inventing usable evidence or renormalizing weights", () => {
    const trace = scoreLow({ pillars: { backing: null, exit: 80, control: 80 } });
    expect(trace).toMatchObject({ ratingStatus: "rated", includedPillars: ["exit", "control"], excludedPillars: ["backing"] });
    expect(trace.finalScore).toBe(scoreLow({ pillars: { backing: 50, exit: 80, control: 80 } }).finalScore);
    expect(trace.diagnosticPillarScores.backing).toBeNull();
    expect(trace.aggregation?.pricedUnknownPillars).toEqual([{ pillar: "backing", score: 50, cause: "U", causeGapIds: [] }]);
    expect(trace.effectiveScoringWeights).toEqual({ backing: 0.4, exit: 0.35, control: 0.25 });
    expect(trace.pillarContributions.reduce((sum, row) => sum + row.weight, 0)).toBeCloseTo(1);
  });

  it("propagates a required parent with missing availability metadata as a causal pipeline gap", () => {
    expect(scoreLow({ parentRequired: true, parentScore: null })).toMatchObject({
      ratingStatus: "pipeline-gap", finalScore: null, finalGrade: null,
      nrReasons: [expect.objectContaining({ code: "missing-parent-score", cause: "U" })],
    });
  });

  it("preserves the original cause of a required parent's technical gap", () => {
    const reason = { code: "missing-parent-score" as const, cause: "U" as const, message: "The parent has no admitted subjects.", causeGapIds: ["parent:subjects"] };
    const trace = scoreLow({ parentRequired: true, parentScore: null }, [reason], [], [], [], [], undefined, {
      includedPillars: ["backing", "exit", "control"], partialEvidence: null, limitingPillars: [], parentStatus: "pipeline-gap",
    });
    expect(trace).toMatchObject({ ratingStatus: "pipeline-gap", finalScore: null, nrReasons: [reason] });
  });

  it("retains diagnostic uncertainty without claiming a scored contribution when a parent prevents aggregation", () => {
    const fact: V9ScoringInput["unresolved"][number] = {
      code: "missing-same-notional-route", critical: false, path: "exit:missing-same-notional-route",
      reason: "Comparable exit terms remain unknown.", cause: "U", responsibility: "unresearched", causeGapIds: ["asset:exit:terms"],
    };
    const trace = scoreLow({ parentRequired: true, parentScore: null, unresolved: [fact] }, [], [], [], [], [{ pillar: "exit", fact }]);
    expect(trace).toMatchObject({ ratingStatus: "pipeline-gap", aggregation: null, boundedUncertaintyAttribution: [] });
    expect(trace.unresolvedFacts).toContainEqual(fact);
  });
});

describe("measured adversity remains priced without structural whole-score caps", () => {
  it("keeps compromised Control25 and its causal evidence", () => {
    const trace = scoreAsset({
      pillars: {
        backing: pillar(35), exit: pillar(35),
        control: pillar(25, { structuralSignals: [{ ...adverseSignal("centralized-mint"), pricedInPillar: "control" }] }),
      },
    });
    expect(trace).toMatchObject({ finalGrade: "F", finalScore: 32, bindingCap: null });
    expect(trace.adverseAttribution).toContainEqual(expect.objectContaining({ source: "structural-signal", path: "structural:centralized-mint:critical" }));
  });

  it("keeps measured degraded peg performance rated and attributed", () => {
    const trace = scoreLow({ pillars: { backing: 40, exit: 40, control: 50 }, pegScore: 66, evidenceLevel: "limited" });
    expect(trace.finalGrade).toBe("F");
    expect(trace.finalScore).not.toBeNull();
    expect(trace.adverseAttribution).toContainEqual(expect.objectContaining({ source: "peg-performance", path: "peg:historical-performance" }));
  });

  it("does not impose a second cap for a structural signal already priced in a pillar", () => {
    const pillars = { backing: 90, exit: 90, control: 60 };
    const baseline = scoreLow({ pillars });
    const trace = scoreLow({ pillars, structuralSignals: [adverseSignal("centralized-mint")] });
    expect(trace.finalScore).toBe(baseline.finalScore);
    expect(trace.caps).toEqual(baseline.caps);
  });

  it.each([[2_500, 25], [3_000, 25], [4_999, 25], [5_000, 10], [6_000, 10]])(
    "retains a current active depeg backstop and never floors a measured zero (%i bps → %i)",
    (activeDepegBps, limit) => {
      const base = { pillars: { backing: 65, exit: 65, control: 65 }, activeDepegBps };
      const backstop = scoreLow(base);
      expect(backstop).toMatchObject({ finalScore: limit, finalGrade: "F" });
      expect(backstop.caps).toContainEqual(expect.objectContaining({ source: "active-depeg", limit, binding: true }));

      const trace = scoreLow({ ...base, pegScore: 0 });
      expect(trace).toMatchObject({ finalScore: 0, finalGrade: "F" });
      expect(trace.caps).toContainEqual(expect.objectContaining({ source: "active-depeg", limit, binding: false }));
    },
  );
});

describe("authority proof does not acquire a seasoning cliff", () => {
  const unbounded = makeDeploymentControl("mint:seasoned", "mint", {
    authority: { authorityKey: "authority:issuer", model: "issuer-backend", threshold: null },
    capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
  });
  it.each(["continuous", "none", "unknown", "internal-ledger"] as const)(
    "preserves identical %s authority facts across the former 60-month boundary", (reconciliation) => {
      const evaluate = (trackRecordMonths: number) => evaluateV9EconomicControl({
        ...makeEconomicControlArgs({
          facts: makeEconomicControlFacts([unbounded]),
          mint: makeReviewedMintInput(unbounded.controlKey, { reconciliation, supervision: "none" }),
        }),
        ...{ trackRecordMonths },
      });
      expect(evaluate(59).score).toBe(evaluate(60).score);
    },
  );
});

describe("reserve concentration scope", () => {
  it("exempts exactly the reviewed sovereign classes", () => {
    expect(POLICY.policy.semantic.backing.reserve.sovereignConcentrationExemptClasses).toEqual(["treasury-bill", "government-security"]);
  });
  it("exempts only allocated commodities through the non-counterparty issuer rule", () => {
    expect(POLICY.policy.semantic.backing.reserve.nonCounterpartyReserveIssuerConcentrationExemptClasses).toEqual(["commodity-allocated"]);
  });
});

const premiumSignal = (kind: V9StructuralSignal["kind"], severity: V9StructuralSignal["severity"]): V9StructuralSignal => ({
  kind, severity, reason: `${kind} ${severity} fixture`, failureDomainKeys: [], evidence: [],
});

function healthyInput(): V9ProductionScoreInput {
  return makeV9ProductionScoreInput({
    assetId: "usdt-tether", marketRank: 1, trackRecordMonths: 141,
    identity: { ...makeV9ProductionScoreInput().identity, sourceGenerations: { dex: "dex:1", reserves: "reserves:1" } },
    pillars: { backing: pillar(75), exit: pillar(75), control: pillar(75, { structuralSignals: [premiumSignal("centralized-mint", "low")] }) },
  });
}

describe("Safety Score V9 USDT market-anchor premium", () => {
  it("publishes a healthy native USDT at the A+ floor without exporting the premium", () => {
    const trace = scoreV9EvaluatedAsset(healthyInput(), POLICY);
    expect(trace).toMatchObject({
      finalScore: 87, inheritableScore: 75, finalGrade: "A+", preCapScore: 87, bindingCap: null,
      scoreAdjustments: [{
        source: "asset-premium", kind: "market-anchor-longevity", label: "#1 & Longevity Premium",
        configuredPoints: 12, appliedPoints: 12, scoreBefore: 75, scoreAfter: 87, publishedScoreBefore: 75, publishedScoreAfter: 87,
      }],
    });
    expect(projectV9DependencyScore(trace)).toBe(75);
  });

  it("adds the restored twelve-point premium without guaranteeing a grade band", () => {
    const h = healthyInput();
    h.pillars = { backing: pillar(56, { evidenceLevel: "limited" }), exit: pillar(75), control: pillar(75) };
    const trace = scoreV9EvaluatedAsset(h, POLICY);
    expect(trace).toMatchObject({
      finalScore: 78, finalGrade: "B+", inheritableScore: 66,
      scoreAdjustments: [{ configuredPoints: 12, appliedPoints: 12, publishedScoreBefore: 66 }],
    });
    expect(projectV9DependencyScore(trace)).toBe(66);
    expect(scoreV9EvaluatedAsset({ ...h, assetId: "non-premium-fixture" }, POLICY)).toMatchObject({ finalScore: 66, scoreAdjustments: [] });
  });

  it("preserves own-score rounding while applying the premium without cap relief", () => {
    const h = healthyInput();
    h.pillars = { backing: pillar(74.7481), exit: pillar(94.51), control: pillar(81.55, { structuralSignals: [premiumSignal("centralized-mint", "low")] }) };
    h.peg.score = 99;
    const trace = scoreV9EvaluatedAsset(h, POLICY);
    expect(trace.scoreAdjustments[0]).toMatchObject({ scoreBefore: 82.5364, scoreAfter: 94.5364, publishedScoreBefore: 83, publishedScoreAfter: 87 });
    expect(trace).toMatchObject({ inheritableScore: 83, finalScore: 87, bindingCap: null, caps: [] });
  });

  it("binds both the adjustment and non-inheritable score to the result identity", () => {
    const trace = scoreV9EvaluatedAsset(healthyInput(), POLICY);
    const digest = computeV9ResultDigest([trace]);
    expect(computeV9ResultDigest([{ ...trace, scoreAdjustments: [] }])).not.toBe(digest);
    expect(computeV9ResultDigest([{ ...trace, inheritableScore: trace.finalScore }])).not.toBe(digest);
  });

  it.each([
    ["not market rank one", (i: V9ProductionScoreInput) => { i.marketRank = 2; }],
    ["less than ten years old", (i: V9ProductionScoreInput) => { i.trackRecordMonths = 119; }],
    ["a degraded 45-point exit", (i: V9ProductionScoreInput) => { i.pillars.exit = pillar(45); }],
    ["insufficient pillar evidence", (i: V9ProductionScoreInput) => { i.pillars.backing = pillar(95, { evidenceLevel: "insufficient" }); }],
    ["an unresolved peg reason", (i: V9ProductionScoreInput) => {
      i.peg.reasons = [{ code: "missing-peg-input", path: "peg:history", message: "The peg history is unresolved.", responsibility: "integration-missing" }];
    }],
    ["historically dangerous peg performance", (i: V9ProductionScoreInput) => { i.peg.score = 70; }],
    ["an active depeg", (i: V9ProductionScoreInput) => { i.peg.activeDepegBps = 100; }],
    ["a serial parent", (i: V9ProductionScoreInput) => { i.parent = { required: true, score: 83, propagatedReasons: [] }; }],
    ["a different asset", (i: V9ProductionScoreInput) => { i.assetId = "non-premium-fixture"; }],
  ])("withholds the premium for %s", (_name, mutate) => {
    const h = healthyInput();
    mutate(h);
    const trace = scoreV9EvaluatedAsset(h, POLICY);
    expect(trace.scoreAdjustments).toEqual([]);
    expect(trace.finalScore).not.toBe(87);
    expect(trace.inheritableScore).toBe(trace.finalScore);
  });

  it("cannot bypass a realized holder-loss ceiling", () => {
    const h = healthyInput();
    h.identity.asOfSec = Date.parse("2026-02-01") / 1000;
    h.realizedHolderLossEvents = [{
      incidentId: "premium-holder-loss", assetId: h.assetId, scope: { kind: "holder-exit" },
      occurredAt: "2026-01-01", realizedHolderLossPct: 2,
      primarySources: [{ label: "Holder haircut", url: "https://example.com/haircut", publishedAt: "2026-01-01" }],
      finding: "A mandatory holder haircut was executed.",
    }];
    const trace = scoreV9EvaluatedAsset(h, POLICY);
    expect(trace.scoreAdjustments).toEqual([]);
    expect(trace.bindingCap?.source).toBe("realized-holder-loss");
    expect(trace.finalScore).toBe(49);
  });

  it("lifts the current production-shaped healthy B+ base to the A+ floor", () => {
    const h = healthyInput();
    h.pillars = { backing: pillar(74.748258875), exit: pillar(73.88), control: pillar(81.55, { structuralSignals: [premiumSignal("centralized-mint", "low")] }) };
    h.peg.score = 99;
    expect(scoreV9EvaluatedAsset(h, POLICY)).toMatchObject({
      finalScore: 87, inheritableScore: 76, finalGrade: "A+",
      scoreAdjustments: [{ configuredPoints: 12, appliedPoints: 12, publishedScoreBefore: 76, publishedScoreAfter: 87 }],
    });
  });

  it("applies below the B+ floor with limited Control evidence and issuer opacity", () => {
    const h = healthyInput();
    h.pillars = { backing: pillar(60.22), exit: pillar(97.32), control: pillar(79, { evidenceLevel: "limited", structuralSignals: [premiumSignal("centralized-mint", "low")] }) };
    const trace = scoreV9EvaluatedAsset(h, POLICY);
    const [adjustment] = trace.scoreAdjustments;
    expect(adjustment).toMatchObject({ kind: "market-anchor-longevity", configuredPoints: 12, appliedPoints: 12 });
    expect(adjustment!.publishedScoreBefore).toBeLessThan(75);
    expect(trace.finalScore).toBe(Math.min(adjustment!.publishedScoreBefore + 12, 87));
    expect(trace.inheritableScore).toBe(adjustment!.publishedScoreBefore);
  });

  it("keeps premium publication aligned to the A+ floor", () => {
    const invalid = structuredClone(POLICY.policy) as V9MethodologyPolicy;
    invalid.semantic.formula.assetPremiums[0]!.maximumPublishedScore = 86;
    expect(V9MethodologyPolicySchema.safeParse(invalid).success).toBe(false);
  });

  it("requires enough configured points to cross the B+-to-A+ threshold gap", () => {
    const invalid = structuredClone(POLICY.policy) as V9MethodologyPolicy;
    invalid.semantic.formula.assetPremiums[0]!.points = 11;
    expect(V9MethodologyPolicySchema.safeParse(invalid).success).toBe(false);
  });
});

// VERITAS formula / policy-rounding repros (VER-001, VER-002, VER-005 and VERITAS-II).
const veritasScore = (pillars: V9ScoringInput["pillars"], evidenceLevel: V9EvidenceLevel = "strong", unresolved: V9ScoringInput["unresolved"] = []) =>
  scoreIn({ assetId: "veritas", pillars, evidenceLevel, unresolved });

describe("VERITAS finding VER-001: continuous aggregation remains monotonic across rounding", () => {
  const ver1 = (exit: number) => veritasScore({ backing: 44.714375, exit, control: 95 });
  it("publishes the continuously aggregated score without a compensability cap", () => {
    const trace = ver1(65.93);
    expect(trace).toMatchObject({ weightedQuality: 64.7113, preCapScore: 59.9449, finalScore: 60, finalGrade: "C+" });
    expect(trace.caps.map((cap) => cap.kind)).not.toContain("bounded-compensability");
  });
  it("does not lower the published result when exit quality increases", () => {
    const before = ver1(65.93);
    const after = ver1(65.94);
    expect(after.finalScore).toBeGreaterThanOrEqual(before.finalScore!);
    expect(after.finalGrade).toBe(before.finalGrade);
  });
});

describe("VERITAS finding VER-002: continuous aggregate rounds deterministically", () => {
  it("nearest-rounds the smooth aggregate independently of the weighted mean", () => {
    const trace = veritasScore({ backing: 42.91, exit: 70.96, control: 70 });
    expect(trace).toMatchObject({ weightedQuality: 59.5, bindingCap: null, finalScore: 57, finalGrade: "C" });
    expect(trace.aggregation?.score).toBe(56.5141);
  });
});

describe("VERITAS finding VER-005: active-depeg caps can cross their locked grade bands", () => {
  it.each([
    { thresholdGrade: "D", minScore: 24, capKind: "active-depeg:f", declaredGrade: "F" },
    { thresholdGrade: "C-", minScore: 44, capKind: "active-depeg:d", declaredGrade: "D" },
  ] as const)("validates $capKind against the $declaredGrade band", (fixture) => {
    const policy: V9MethodologyPolicy = structuredClone(POLICY.policy);
    policy.semantic.formula.gradeThresholds.find((entry) => entry.grade === fixture.thresholdGrade)!.minScore = fixture.minScore;
    expect(() => loadV9MethodologyPolicy(policy)).toThrow(
      // eslint-disable-next-line security/detect-non-literal-regexp -- fragments come from the in-test it.each fixture constants, not user input.
      new RegExp(`${fixture.capKind}.*${fixture.declaredGrade} grade band`, "i"),
    );
  });
});

describe("VERITAS-II finding decimal snapping crosses genuine nearest and floor boundaries", () => {
  it("keeps a genuine below-half uncapped score below the nearest-integer boundary", () => {
    const belowHalf = 59.499_999_999_995;
    expect(belowHalf).toBeLessThan(59.5);
    expect(Math.round(belowHalf)).toBe(59);
    expect(veritasScore({ backing: belowHalf, exit: belowHalf, control: belowHalf }).finalScore).toBe(Math.round(belowHalf));
  });

  it("does not recreate a weakest-plus-headroom cap near an integer boundary", () => {
    const trace = veritasScore({ backing: 39.999_999_999_995, exit: 100, control: 95 });
    expect(trace).toMatchObject({ bindingCap: null, preCapScore: 58.7987, finalScore: 59 });
    expect(trace.caps.map((cap) => cap.kind)).not.toContain("bounded-compensability");
    expect(trace.aggregation?.method).toBe("smooth-bounded-headroom");
  });
});

describe("VERITAS bounded-state invariants", () => {
  const adverseUnresolved: V9ScoringInput["unresolved"] = [{
    code: "no-viable-exit-path", reason: "VERITAS measured-adverse attribution fixture.", critical: false, responsibility: "measured-adverse",
  }];

  it("does not price raw evidence levels a second time across pillar combinations", () => {
    for (let backing = 0; backing <= 100; backing += 5) {
      for (let exit = 0; exit <= 100; exit += 5) {
        for (let control = 0; control <= 100; control += 5) {
          const pillars = { backing, exit, control };
          const limited = veritasScore(pillars, "limited", adverseUnresolved);
          const adequate = veritasScore(pillars, "adequate", adverseUnresolved);
          const strong = veritasScore(pillars, "strong", adverseUnresolved);
          expect(limited.finalScore).not.toBeNull();
          expect(adequate.finalScore).not.toBeNull();
          expect(strong.finalScore).not.toBeNull();
          expect(limited.finalScore).toBe(strong.finalScore);
          expect(adequate.finalScore).toBe(strong.finalScore);
        }
      }
    }
  });

  it("never converts C/U missing facts into direct critical NR or legacy global ceilings", () => {
    for (const entry of POLICY.policy.reasonRegistry) for (const cause of ["C", "U"] as const) {
      const resolved = resolveV9ReasonTreatment(POLICY, entry.code, cause);
      const trace = veritasScore({ backing: 95, exit: 95, control: 95 }, "strong", [{
        code: entry.code, reason: "Uncertainty treatment sweep.", critical: resolved.critical,
        responsibility: cause === "C" ? "issuer-undisclosed" : "unresearched", cause,
      }]);
      expect(trace.finalGrade, `${entry.code}/${cause}`).not.toBe("NR");
      expect(trace.caps, `${entry.code}/${cause}`).toEqual([]);
    }
  });
});
