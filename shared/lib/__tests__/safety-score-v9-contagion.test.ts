import { describe, expect, it } from "vitest";
import {
  compileNativeV3FactSet, coreFixture, createV9FactGapV3, createV9FactStatus, publishedEvidence,
  V9_CANDIDATE_POLICY_V1, AS_OF_SEC,
} from "./safety-score-v9-facts.fixture-support";
import { certifyCauseAGap, wrapperChainFixture } from "./safety-score-v9-facts.test-support";
import { evaluateValidatedV9FactSet, evaluateValidatedV9FactSetForPublication, projectV9EffectiveBackingPillarScore } from "../safety-score-v9/evaluate-set";
import { createV9ContagionScenarioEvaluator, type V9ContagionInput } from "../safety-score-v9/contagion";
import { ContagionResultSchema, type ContagionScenario, type ContagionShock } from "../../types/contagion";
import { V9FactSetCoreV3Schema } from "../../types/safety-score-v9-facts";
import { stableJsonStringifyV1 } from "../stable-json";

const evaluateV9ContagionScenario = (input: V9ContagionInput, definition: ContagionScenario) =>
  createV9ContagionScenarioEvaluator(input)(definition);

function fixture() {
  const compiled = compileNativeV3FactSet(coreFixture());
  const { v9FactSetDigest: _digest, ...rawCompileInput } = compiled;
  return { compiled, input: { rawCompileInput, policy: V9_CANDIDATE_POLICY_V1, clock: AS_OF_SEC, publicationGenerationId: "fixture-publication" } };
}
const evaluate = (shocks: ContagionShock[]) => evaluateV9ContagionScenario(fixture().input, { id: "fixture-scenario", shocks });

/** Alpha with a control gap whose evidence is partly unique to that gap and partly shared with a surviving gap. */
function fixtureWithControlGapEvidence() {
  const { input } = fixture();
  const rawCompileInput = V9FactSetCoreV3Schema.parse(input.rawCompileInput);
  const alpha = rawCompileInput.assets.find((asset) => asset.assetId === "alpha")!;
  const gapOnlyEvidence = publishedEvidence("evidence:control-question");
  const sharedEvidence = publishedEvidence("evidence:control-shared");
  const controlGap = createV9FactGapV3({
    gapId: "gap:control-question",
    reasonCode: "scoped-control-question",
    ownerDomain: "control",
    policyRuleId: "control.mint.review",
    observationState: "missing",
    responsibility: "unresearched",
    path: { kind: "deployment-control", deploymentKey: "deployment:ethereum", controlKey: "control:minter" },
    message: "The mint control identity needs its reviewed deployment binding.",
    evidenceRefIds: [gapOnlyEvidence.evidenceId, sharedEvidence.evidenceId],
  });
  alpha.evidence.push(gapOnlyEvidence, sharedEvidence);
  alpha.gaps.push(controlGap);
  const unsupportedGap = alpha.gaps.find((gap) => gap.gapId === "gap:unsupported-route")!;
  unsupportedGap.evidenceRefIds = [...unsupportedGap.evidenceRefIds, sharedEvidence.evidenceId];
  alpha.controlStatus = createV9FactStatus({
    applicability: { state: "unresolved", policyRuleId: "control.mint.review", rationale: "Fixture control identity is unresolved.", gapId: controlGap.gapId },
    observationState: "missing",
    evidenceRefIds: [],
    gapIds: [controlGap.gapId],
  });
  return { ...input, rawCompileInput };
}

describe("hypothetical V9 contagion reruns", () => {
  it("projects the same dependency-sensitive rows and digests without retaining full asset graphs", () => {
    const { compiled, input } = fixture();
    const full = evaluateValidatedV9FactSet(compiled, input.policy);
    const rows = new Map<string, string>();
    const owner = { factSet: compiled as typeof compiled | null };
    const projected = evaluateValidatedV9FactSetForPublication(owner, input.policy, (asset) => {
      expect(owner.factSet).toBeNull();
      rows.set(asset.assetId, stableJsonStringifyV1(asset));
    });
    const { assets, ...identity } = full;
    expect(projected).toEqual(identity);
    expect([...rows.keys()].sort()).toEqual(assets.map((asset) => asset.assetId));
    for (const asset of assets) expect(rows.get(asset.assetId)).toBe(stableJsonStringifyV1(asset));
    expect(projected).not.toHaveProperty("assets");
    expect(owner.factSet).toBeNull();
  });

  it("preserves full-set score, grade and pillar parity with zero shocks", () => {
    const { compiled, input } = fixture();
    const baseline = evaluateValidatedV9FactSet(compiled, input.policy);
    const result = evaluateV9ContagionScenario(input, { id: "zero", shocks: [] });
    for (const asset of baseline.assets) {
      expect(result.rows.find((row) => row.coinId === asset.assetId)).toMatchObject({
        baselineScore: asset.trace.finalScore, scenarioScore: asset.trace.finalScore,
        baselineGrade: asset.trace.finalGrade, scenarioGrade: asset.trace.finalGrade,
        baselineRatingStatus: asset.trace.ratingStatus, scenarioRatingStatus: asset.trace.ratingStatus,
        changedDimensions: [], delta: asset.trace.finalScore === null ? null : 0,
      });
    }
  });

  it("shares an admitted baseline without sharing hypothetical state across scenarios", () => {
    const { input } = fixture();
    const prepared = createV9ContagionScenarioEvaluator(input);
    const before = stableJsonStringifyV1(input.rawCompileInput);
    const scenarios = input.rawCompileInput.activeAssetIds.flatMap((assetId) => [
      { id: `${assetId}:zero`, shocks: [] },
      { id: `${assetId}:final`, shocks: [{ kind: "score-limit" as const, assetId, dimension: "final" as const, limit: 40 }] },
      { id: `${assetId}:backing`, shocks: [{ kind: "score-limit" as const, assetId, dimension: "backing" as const, limit: 5 }] },
      { id: `${assetId}:depeg`, shocks: [{ kind: "depeg" as const, assetId, activeDepegBps: 1000, template: "one-day-history-and-exit-held" as const }] },
      { id: `${assetId}:mint`, shocks: [{ kind: "mint-control-compromise" as const, assetId }] },
    ]);
    const expected = scenarios.map((scenario) => stableJsonStringifyV1(evaluateV9ContagionScenario(input, scenario)));
    for (const [index, scenario] of scenarios.entries()) {
      expect(stableJsonStringifyV1(prepared(scenario))).toBe(expected[index]);
    }
    for (const [index, scenario] of scenarios.entries()) {
      expect(stableJsonStringifyV1(prepared(scenario))).toBe(expected[index]);
    }
    expect(stableJsonStringifyV1(input.rawCompileInput)).toBe(before);
  });

  it("binds a prepared evaluator to its admitted facts, clock and publication", () => {
    const { input } = fixture();
    const mutable = { ...input, rawCompileInput: V9FactSetCoreV3Schema.parse(input.rawCompileInput) };
    const prepared = createV9ContagionScenarioEvaluator(mutable);
    const definition = { id: "bound", shocks: [] };
    const expected = stableJsonStringifyV1(prepared(definition));
    mutable.clock += 1;
    mutable.publicationGenerationId = "another-publication";
    mutable.rawCompileInput.activeAssetIds.length = 0;
    mutable.rawCompileInput.assets.length = 0;
    expect(stableJsonStringifyV1(prepared(definition))).toBe(expected);
    expect(() => prepared({ id: "unknown", shocks: [{ kind: "mint-control-compromise", assetId: "missing" }] })).toThrow("Unknown scenario root");
  });

  it("limits serial final inheritance without treating a final limit as basket impairment", () => {
    const basket = evaluate([{ kind: "score-limit", assetId: "beta", dimension: "final", limit: 5 }]);
    expect(basket.rows.find((row) => row.coinId === "alpha")).toMatchObject({ delta: 0, changedDimensions: [] });
    const cFloor = V9_CANDIDATE_POLICY_V1.policy.semantic.formula.gradeThresholds.find(row => row.grade === "C-")!.minScore;
    const serial = evaluate([{ kind: "score-limit", assetId: "gamma", dimension: "final", limit: cFloor }]);
    expect(serial.rows.find((row) => row.coinId === "alpha")).toMatchObject({ scenarioScore: cFloor, scenarioRatingStatus: "rated", shortestHop: 1, changedDimensions: ["final"] });
  });

  it("passes a final limit into the 99% collateral ceiling", () => {
    const { input } = fixture();
    const rawCompileInput = V9FactSetCoreV3Schema.parse(input.rawCompileInput);
    const alpha = rawCompileInput.assets.find(a => a.assetId === "alpha")!;
    alpha.dependencies.mappedLiveReserveWeight = alpha.dependencies.edges.find(e => e.upstreamAssetId === "beta")!.weight = 0.99;
    for (const row of alpha.reserveExposures) row.weight = row.trackedAssetId === "beta" ? 0.99 : 0.01;
    const result = evaluateV9ContagionScenario({ ...input, rawCompileInput }, {
      id: "collateral", shocks: [{ kind: "score-limit", assetId: "beta", dimension: "final", limit: 20 }],
    });
    expect(result.rows.find(row => row.coinId === "alpha")?.scenarioScore).toBe(17);
  });

  it("keeps an unattributed low serial score rated rather than applying a grade-based NR gate", () => {
    const result = evaluate([{ kind: "score-limit", assetId: "gamma", dimension: "final", limit: 5 }]);
    expect(result.rows.find((row) => row.coinId === "alpha")).toMatchObject({ scenarioScore: 5, scenarioGrade: "F", scenarioRatingStatus: "rated", delta: expect.any(Number), nr: false, bindingCause: "parent" });
    expect(result.manifest.nr).toBe(0);
  });

  it("applies backing limits through the backing projection, not grade midpoints", () => {
    const { compiled } = fixture();
    expect(projectV9EffectiveBackingPillarScore(evaluateValidatedV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets.find((row) => row.assetId === "beta")!)).toBeGreaterThan(5);
    const result = evaluate([{ kind: "score-limit", assetId: "beta", dimension: "backing", limit: 5 }]);
    expect(result.rows.find((row) => row.coinId === "alpha")!.changedDimensions).toContain("backing");
  });

  it.each<ContagionShock>([
    { kind: "depeg", assetId: "gamma", activeDepegBps: 1000, template: "one-day-history-and-exit-held" },
    { kind: "mint-control-compromise", assetId: "gamma" },
  ])("quarantines hypothetical provenance without mutating canonical compile input ($kind)", (shock) => {
    const { input } = fixture();
    const before = JSON.stringify(input.rawCompileInput);
    const result = evaluateV9ContagionScenario(input, { id: "assumed", shocks: [shock] });
    expect(ContagionResultSchema.parse(result)).toMatchObject({ hypothetical: true, provenance: { origin: "scenario-assumptions" }, identity: { publicationGenerationId: "fixture-publication" } });
    expect(JSON.stringify(input.rawCompileInput)).toBe(before);
    expect(result.rows.find((row) => row.coinId === "gamma")!.changedDimensions).toContain(shock.kind === "depeg" ? "final" : "control");
  });

  it("retires evidence cited only by a retired control gap and keeps every still-cited row", () => {
    const input = fixtureWithControlGapEvidence();
    expect(() => evaluateV9ContagionScenario(input, { id: "control-baseline", shocks: [] })).not.toThrow();
    // The control assumption retires the control gap. Admission then passes only
    // when the gap-only row is gone and the surviving gap's row is kept: either
    // leftover is rejected as unreferenced evidence or an unknown reference.
    const result = evaluateV9ContagionScenario(input, {
      id: "control-assumption",
      shocks: [{ kind: "mint-control-compromise", assetId: "alpha" }],
    });
    expect(result.rows.find((row) => row.coinId === "alpha")).toMatchObject({
      changedDimensions: expect.arrayContaining(["control"]),
      failure: null,
    });
  });

  it("isolates hypothetical evidence and controls from shared source and sibling arrays", () => {
    const { input } = fixture();
    const rawCompileInput = V9FactSetCoreV3Schema.parse(input.rawCompileInput);
    const beta = rawCompileInput.assets.find((asset) => asset.assetId === "beta")!;
    const gamma = rawCompileInput.assets.find((asset) => asset.assetId === "gamma")!;
    const sharedEmpty: [] = [];
    beta.controls = gamma.controls = sharedEmpty;
    beta.gaps = gamma.gaps = sharedEmpty;
    gamma.evidence = beta.evidence;
    const sourceBefore = JSON.stringify(rawCompileInput);
    const baseline = evaluateV9ContagionScenario({ ...input, rawCompileInput }, { id: "shared-zero", shocks: [] });
    const scenario = evaluateV9ContagionScenario({ ...input, rawCompileInput }, {
      id: "shared-assumption",
      shocks: [{ kind: "mint-control-compromise", assetId: "gamma" }],
    });
    const betaBefore = baseline.rows.find((row) => row.coinId === "beta")!;
    expect(scenario.rows.find((row) => row.coinId === "beta")).toMatchObject({
      scenarioScore: betaBefore.scenarioScore,
      scenarioGrade: betaBefore.scenarioGrade,
      scenarioRatingStatus: betaBefore.scenarioRatingStatus,
      changedDimensions: [],
      failure: null,
    });
    expect(scenario.rows.find((row) => row.coinId === "gamma")!.changedDimensions).toContain("control");
    expect(JSON.stringify(rawCompileInput)).toBe(sourceBefore);
    expect(beta.evidence.some((row) => row.sourceId === "hypothetical-scenario-assumption")).toBe(false);
    const repeated = evaluateV9ContagionScenario({ ...input, rawCompileInput }, { id: "shared-after", shocks: [] });
    expect(repeated.rows).toEqual(baseline.rows);
  });

  it("rejects a mixed publication clock instead of silently relabeling facts", () => {
    const { input } = fixture();
    expect(() => evaluateV9ContagionScenario({ ...input, clock: AS_OF_SEC + 1 }, { id: "mixed", shocks: [] })).toThrow("exact evaluation clock");
  });

  it("isolates a failed upstream intervention instead of retaining its successful-looking card", () => {
    const { compiled, input } = fixture();
    const baseline = evaluateValidatedV9FactSet(compiled, input.policy);
    const failures: string[] = [];
    const result = evaluateValidatedV9FactSet(compiled, input.policy, {
      projectUpstream(upstream) {
        if (upstream.assetId === "gamma") throw new Error("Root projection failed");
        return upstream;
      },
      onAssetError: (id) => { failures.push(id); },
    });
    expect(failures).toEqual(["gamma"]);
    expect(result.assets.find((asset) => asset.assetId === "gamma")).toBeUndefined();
    expect(result.assets.find((asset) => asset.assetId === "alpha")!.trace).toMatchObject({
      ratingStatus: "pipeline-gap", finalGrade: null, finalScore: null,
      nrReasons: expect.arrayContaining([expect.objectContaining({ code: "missing-parent-score", cause: "U" })]),
    });
    expect(result.assets.find((asset) => asset.assetId === "beta")!.trace.finalScore).toBe(
      baseline.assets.find((asset) => asset.assetId === "beta")!.trace.finalScore,
    );
  });

  it.each([true, false])("propagates a backing shock through an excluded serial wrapper parent (reviewed: %s)", (reviewed) => {
    const { input } = fixture(), { core, g } = wrapperChainFixture(true);
    const gap = createV9FactGapV3({ gapId: "gap:gb", reasonCode: "missing-reserve-composition", ownerDomain: "backing", policyRuleId: "backing.reserves", observationState: "missing", responsibility: "unresearched", path: { kind: "local-component", componentKey: "reserve-envelope" }, message: "x" });
    g.gaps.push(gap); certifyCauseAGap(g, gap);
    g.reserveStatus = { ...g.reserveStatus, observationState: "missing", evidenceRefIds: [], gapIds: [gap.gapId] };
    g.reserveExposures = [];
    if (!reviewed) g.mechanismRiskReview = { status: g.reserveStatus, review: null };
    const row = evaluateV9ContagionScenario({ ...input, rawCompileInput: core }, { id: "s", shocks: [{ kind: "score-limit", assetId: "gamma", dimension: "backing", limit: 20 }] }).rows.find((r) => r.coinId === "beta")!;
    expect(row).toMatchObject({ failure: null, scenarioPillars: { backing: { score: 20 } } });
    expect(row.changedDimensions).toContain("backing");
  });
});
