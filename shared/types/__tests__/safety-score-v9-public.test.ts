import { describe, expect, it } from "vitest";
import { V9ReasonCodeSchema } from "../safety-score-v9";
import { SafetyScoreV9CurrentCardSchema, SafetyScoreV9CurrentCardBaseSchema, type SafetyScoreV9CurrentCard } from "../safety-score-v9-public";
import { SafetyScoreV9CurrentResponseSchema, SafetyScoreV9PreviousResponseSchema, SafetyScoreV9ResponseSchema } from "../safety-score-v9-publication-response";
import { V9OpenEvidenceByCardSchema, V9OpenQuestionBucketSchema, V9QuestionKeySchema, type V9OpenEvidence } from "../safety-score-v9-open-evidence";
import { SafetyScoreV9BreakdownsSchema } from "../safety-score-v9-public-breakdowns";
import { SafetyScoreV9AccessPostureSchema } from "../safety-score-v9-public-facts";
import { SafetyScoreV9HistoricalScoreTraceSchema, SafetyScoreV9ScoreTraceSchema } from "../safety-score-v9-public-trace";
import { evaluateV9AccessLookthrough } from "../../lib/safety-score-v9/access-lookthrough";
import { makeAccessGraph } from "../../lib/__tests__/safety-score-v9-access-lookthrough.test-support";
import { adjustedResponse, boundedResponse, breakdowns, currentResponse, deploymentResponse, partialResponse, PRE_DUST_REASON_CODES, previousReader } from "./safety-score-v9-public.test-support";
import { SafetyGradesResponseSchema } from "../report-cards-v9";
import { projectV9CompactPartialEvidence } from "../safety-score-v9-causes";
import { resolveCauseGapId } from "../safety-score-v9-public-cause-gaps";
import { iterateEvidenceResponsibilityFacts } from "../safety-score-v9-public-evidence-facts";
import { resolveV9EffectiveScoringWeight } from "../safety-score-v9-public-causes";
import { makePublishedIssuanceSummary, makePublishedProcessDiagnostic } from "../../lib/__tests__/safety-score-v9-fixtures.test-support";

const CUR = SafetyScoreV9CurrentResponseSchema;
const ok = (v: unknown) => CUR.safeParse(v).success;
const parseCard = (v: unknown) => CUR.parse(v).cards[0]!;

function expectInvalidPath(v: unknown, path: (string | number)[]) {
  const res = CUR.safeParse(v);
  expect(res.success).toBe(false);
  if (!res.success) expect(res.error.issues.map((i) => i.path)).toContainEqual(path);
}

function setUniformCardScores(card: SafetyScoreV9CurrentCard, pillarScore: number, publishedScore = pillarScore, grade = "C+") {
  for (const pillar of Object.values(card.pillars)) pillar.score = pillarScore;
  Object.assign(card, {
    score: publishedScore, grade, qualityScore: pillarScore, pegAdjustedScore: pillarScore,
    weakestPillar: { pillar: "backing", score: pillarScore }, breakdowns: breakdowns(pillarScore, pillarScore, pillarScore),
  });
  Object.assign(card.scoreTrace.aggregation!, { score: pillarScore, weightedPillarMean: pillarScore, weakestScore: pillarScore, supportCeiling: pillarScore });
  Object.assign(card.scoreTrace.stages, {
    weightedPillarMean: pillarScore, aggregatedQualityScore: pillarScore, baseAssetScore: pillarScore,
    deploymentAdjustedScore: pillarScore, preCapScore: pillarScore, publishedScore,
  });
}

describe("Compact public cause contracts", () => {
  it("keeps the pre-dust reader vocabulary and strict object contract", async () => {
    const reader = await previousReader();
    const payload = boundedResponse();
    expect(reader.response.safeParse(payload).success).toBe(true);
    const card = payload.cards[0]!;
    const diagnosticCard = { ...card, reserveCompositionAdmission: { reasons: ["no-review"] } };
    const diagnosticResponse = { ...payload, cards: [diagnosticCard] };
    expect(ok(diagnosticResponse)).toBe(true);
    expect({ card: reader.card.safeParse(diagnosticCard).success, response: reader.response.safeParse(diagnosticResponse).success })
      .toEqual({ card: false, response: false });
    expect(reader.card.safeParse({ ...card, negligibleDexRoute: true }).success).toBe(false);
    const ceiling = structuredClone(card);
    ceiling.breakdowns!.backing.components[0]!.admittedScoreCeiling = 40;
    expect([ok({ ...payload, cards: [ceiling] }), reader.card.safeParse(ceiling).success]).toEqual([true, false]);
    const deployment = deploymentResponse();
    const row = deployment.cards[0]!.scoreTrace.deploymentRisk.adjustments[0]!;
    row.allocation = { method: "worst-loss-first", basis: "bounded-uncertainty", measuredExposureShare: null, fullOverlapShare: 0 };
    expect([ok(deployment), reader.response.safeParse(deployment).success]).toEqual([true, false]);
    row.allocation.basis = "measured-adverse";
    expect(ok(deployment)).toBe(false);
    card.pillars.backing.reasons[0] = { ...card.pillars.backing.reasons[0]!, negligibleDexRoute: true } as typeof card.pillars.backing.reasons[0];
    expect(reader.card.safeParse(card).success).toBe(false);
    expect(V9ReasonCodeSchema.options).toEqual([...PRE_DUST_REASON_CODES, "expired-reviewed-reserve-composition", "tokenized-fund-not-graded"]);
  });

  it("validates distinct obligation summaries independently of the retained witness count", () => {
    const response = boundedResponse();
    const evidence = response.cards[0]!.scoreTrace.evidenceResponsibility;
    evidence.facts.push(
      ["bounded-mechanism-review", "backing:second-witness", 0, "unresearched", false, "U", [0]],
      ["bounded-mechanism-review", "backing:causal-alias", null, "unresearched", false, "U", [0]],
    );
    evidence.totalFactCount = 3;
    expect(ok(response)).toBe(true);
    const wrongSummary = structuredClone(response);
    wrongSummary.cards[0]!.scoreTrace.evidenceResponsibility.summaries[7]!.factCount = 3;
    expect(ok(wrongSummary)).toBe(false);
    const wrongWitnessCount = structuredClone(response);
    wrongWitnessCount.cards[0]!.scoreTrace.evidenceResponsibility.totalFactCount = 1;
    expect(ok(wrongWitnessCount)).toBe(false);
  });

  it.each([-1, 0.5, 1])("rejects out-of-range/noninteger cause references %s before resolution", (ref) => {
    const response = boundedResponse();
    const card = response.cards[0]!;
    card.scoreTrace.evidenceResponsibility.facts[0]![2] = ref;
    card.scoreTrace.evidenceResponsibility.facts[0]![6] = [ref];
    expect(ok(response)).toBe(false);
    expect(() => resolveCauseGapId(response, card, ref)).toThrow(/outside/u);

    const foreign = boundedResponse();
    foreign.foreignCauseGaps = ["external:gap:mechanism"];
    foreign.cards[0]!.localCauseGaps = [];
    foreign.cards[0]!.foreignCauseGapRefs = [ref];
    expect(ok(foreign)).toBe(false);
    expect(() => resolveCauseGapId(foreign, foreign.cards[0]!, 0)).toThrow(/outside/u);

    const prefix = boundedResponse();
    prefix.cards[0]!.scoreTrace.evidenceResponsibility.factPathPrefixes = ["backing:mechanism"];
    prefix.cards[0]!.scoreTrace.evidenceResponsibility.facts[0]![1] = [ref];
    expect(ok(prefix)).toBe(false);
  });

  it("rejects an unreferenced publication root entry without confusing local and foreign gaps", () => {
    const response = boundedResponse();
    const card = response.cards[0]!;
    response.foreignCauseGaps = ["external:gap:mechanism"];
    card.localCauseGaps = [];
    card.foreignCauseGapRefs = [0];
    expect(parseCard(response).ratingStatus).toBe("rated");
    response.foreignCauseGaps.push("zz:gap:unused");
    const result = CUR.safeParse(response);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((i) => i.path[0])).toContain("foreignCauseGaps");
  });

  it("rejects foreign gaps selected by a card but unused by its actual causal contributions", () => {
    const response = boundedResponse();
    response.foreignCauseGaps = ["external:gap:unused"];
    response.cards[0]!.foreignCauseGapRefs = [0];
    const result = CUR.safeParse(response);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((i) => i.message)).toContain("Every card gap table entry must be referenced");
  });

  it.each(["no-viable-exit-path", "bounded-mechanism-review"] as const)(
    "uses the exact D fact rather than policy code classification for %s",
    (code) => {
      const response = boundedResponse();
      const card = response.cards[0]!;
      const reason = { code, path: "backing:mechanism", message: "A measured local failure is observed." };
      card.localCauseGaps = [];
      Object.assign(card.pillars.backing, { causeGapRefs: [], limitedEvidenceCauses: ["D"], reasons: [reason] });
      card.reasonCodes = [code];
      const evidence = card.scoreTrace.evidenceResponsibility;
      evidence.facts = [[code, reason.path, null, "measured-adverse", false, "D", []]];
      evidence.summaries = evidence.summaries.map((s) => ({
        responsibility: s.responsibility,
        ...(s.responsibility === "measured-adverse" ? { factCount: 1, criticalFactCount: 0, reasonCodes: [code] } : {}),
      }));
      card.scoreTrace.boundedUncertaintyAttribution.items = [];
      card.scoreTrace.adverseAttribution.items = [{ source: "reason", path: reason.path, message: reason.message, responsibility: "measured-adverse" }];
      expect(parseCard(response).grade).toBe("D");

      const wrongPath = structuredClone(response);
      wrongPath.cards[0]!.scoreTrace.evidenceResponsibility.facts[0]![1] = "backing:different-observation";
      expect(ok(wrongPath)).toBe(false);
      const unproved = structuredClone(response);
      unproved.cards[0]!.scoreTrace.evidenceResponsibility.facts[0]![3] = "unresearched";
      unproved.cards[0]!.scoreTrace.evidenceResponsibility.facts[0]![5] = "U";
      expect(ok(unproved)).toBe(false);
    },
  );

  function componentBoundedResponse(cause: "C" | "U", factor: boolean) {
    const response = boundedResponse();
    const card = response.cards[0]!;
    const componentKey = factor ? "reserve:bounded:assetClass" : "reserve:bounded";
    const item = card.scoreTrace.boundedUncertaintyAttribution.items[0]!;
    item.path = `backing:${componentKey}:bounded-component:cause:0`;
    item.cause = cause;
    item.responsibility = cause === "C" ? "issuer-undisclosed" : "unresearched";
    Object.assign(card.pillars.backing, { score: 60, limitedEvidenceCauses: [cause], reasons: [{ code: item.code, path: item.path, message: item.message, cause, causeGapRefs: [0] }] });
    card.pillars.exit.score = 30;
    card.pillars.control.score = 42;
    card.breakdowns = breakdowns(60, 30, 42);
    card.breakdowns.backing.components = [{
      key: "reserve:bounded", label: "Bounded reserve", source: "reserve-exposure", score: 35, cause, causeGapRefs: [0],
      scoringDisposition: "bounded-uncertainty", effectiveScoringWeight: 0.5, wholeAssetWeight: 0.5, weightedContribution: 17.5, observationState: "bounded-unknown",
      ...(factor ? { factors: [{ componentKey, score: 35, cause, causeGapRefs: [0], scoringDisposition: "bounded-uncertainty" as const, effectiveScoringWeight: 1 }] } : {}),
    }, {
      key: "reserve:known", label: "Known reserve", source: "reserve-exposure", score: 85, effectiveScoringWeight: 0.5, wholeAssetWeight: 0.5, weightedContribution: 42.5, observationState: "known",
    }];
    card.weakestPillar = { pillar: "exit", score: 30 };
    Object.assign(card.scoreTrace.aggregation!, { weakestPillar: "exit", weakestScore: 30 });
    const evidence = card.scoreTrace.evidenceResponsibility;
    evidence.factPathPrefixes = [`backing:${componentKey}:bounded-component`];
    evidence.facts = [[item.code, [0], 0, item.responsibility, false, cause, [0]]];
    evidence.summaries = evidence.summaries.map((s) => ({
      responsibility: s.responsibility,
      ...(s.responsibility === item.responsibility ? { factCount: 1, criticalFactCount: 0, reasonCodes: [item.code] } : {}),
    }));
    return response;
  }

  it.each([["C", false], ["U", false], ["C", true], ["U", true]] as const)(
    "accepts charged %s bounded backing attribution at component/factor scope (%s)",
    (cause, factor) => {
      const card = parseCard(componentBoundedResponse(cause, factor));
      expect(card.grade).toBe("D");
      expect(card.pillars.backing.score).toBe(60);
      expect([...iterateEvidenceResponsibilityFacts(card.scoreTrace.evidenceResponsibility)][0]![1])
        .toBe(card.scoreTrace.boundedUncertaintyAttribution.items[0]!.path);
    },
  );

  it.each([false, true])("accepts a U gap within a C-dominant charged component (%s)", (factor) => {
    const response = componentBoundedResponse("U", factor);
    const card = response.cards[0]!;
    card.localCauseGaps.push("other");
    const row = card.breakdowns!.backing.components[0]!;
    Object.assign(factor ? row.factors![0]! : row, { cause: "C", causeGapRefs: [0, 1] });
    const evidence = card.scoreTrace.evidenceResponsibility;
    evidence.totalFactCount = 2;
    evidence.facts.push(["bounded-mechanism-review", [0], 1, "issuer-undisclosed", false, "C", [1]]);
    evidence.summaries = evidence.summaries.map((s) => s.responsibility === "issuer-undisclosed"
      ? { responsibility: s.responsibility, factCount: 1, criticalFactCount: 0, reasonCodes: ["bounded-mechanism-review"] } : s);
    expect(parseCard(response).grade).toBe("D");
  });

  it.each([false, true])("rejects forged or uncharged bounded component attribution (%s)", (factor) => {
    const original = componentBoundedResponse("U", factor);
    const zeroRow = (card: SafetyScoreV9CurrentCard) => {
      const row = card.breakdowns!.backing.components[0]!;
      row.effectiveScoringWeight = 0;
      row.weightedContribution = 0;
      Object.assign(card.breakdowns!.backing.components[1]!, { score: 60, effectiveScoringWeight: 1, weightedContribution: 60 });
    };
    const mutations: Array<(card: SafetyScoreV9CurrentCard) => void> = [
      (card) => { const item = card.scoreTrace.boundedUncertaintyAttribution.items[0]!; item.path = "backing:reserve:other:bounded-component:cause:0"; card.pillars.backing.reasons[0]!.path = item.path; },
      (card) => { if (factor) card.breakdowns!.backing.components[0]!.factors![0]!.effectiveScoringWeight = 0; else zeroRow(card); },
      ...(factor ? [zeroRow] : []),
      (card) => { card.localCauseGaps.push("other"); const row = card.breakdowns!.backing.components[0]!; (factor ? row.factors![0]! : row).causeGapRefs = [1]; },
      (card) => { card.scoreTrace.boundedUncertaintyAttribution.items[0]!.message = "Unpublished attribution."; },
      (card) => { card.scoreTrace.evidenceResponsibility.facts[0]![5] = "C"; card.scoreTrace.evidenceResponsibility.facts[0]![3] = "issuer-undisclosed"; },
      ...(["A", "B"] as const).map((cause) => (card: SafetyScoreV9CurrentCard) => {
        const row = card.breakdowns!.backing.components[0]!;
        Object.assign(factor ? row.factors![0]! : row, {
          cause, score: null, effectiveScoringWeight: 0, scoringDisposition: cause === "A" ? "excluded-pipeline" : "excluded-uncurated",
        });
        if (!factor) zeroRow(card);
      }),
    ];
    for (const mutate of mutations) {
      const invalid = structuredClone(original);
      mutate(invalid.cards[0]!);
      expectInvalidPath(invalid, ["cards", 0, "scoreTrace", "boundedUncertaintyAttribution", "items"]);
    }
  });

  it("resolves one parent identity across independent card and root renumbering", () => {
    const response = { foreignCauseGaps: ["parent:gap:mechanism"] };
    const parent = { id: "parent", localCauseGaps: ["mechanism"], foreignCauseGapRefs: [] };
    const child = { id: "child", localCauseGaps: ["before", "self"], foreignCauseGapRefs: [0] };
    expect(resolveCauseGapId(response, parent, 0)).toBe("parent:gap:mechanism");
    expect(resolveCauseGapId(response, child, 2)).toBe("parent:gap:mechanism");
    const renumbered = { foreignCauseGaps: ["a:gap:other", "parent:gap:mechanism"] };
    const remapped = { ...child, localCauseGaps: ["before", "new", "self"], foreignCauseGapRefs: [1] };
    expect(resolveCauseGapId(renumbered, remapped, 3)).toBe("parent:gap:mechanism");
    expect(resolveCauseGapId(renumbered, remapped, 2)).toBe("child:gap:self");
  });

  it("round-trips readable tuples and derived causal paths without turning null source identity into zero", () => {
    const response = boundedResponse();
    const card = response.cards[0]!;
    const evidence = card.scoreTrace.evidenceResponsibility;
    evidence.factPathPrefixes = ["backing:mechanism"];
    evidence.facts[0]![1] = [0];
    evidence.facts[0]![2] = null;
    card.pillars.backing.reasons[0]!.path = "backing:mechanism:cause:0";
    card.scoreTrace.boundedUncertaintyAttribution.items[0]!.path = "backing:mechanism:cause:0";
    const decoded = CUR.parse(JSON.parse(JSON.stringify(response)));
    expect([...iterateEvidenceResponsibilityFacts(decoded.cards[0]!.scoreTrace.evidenceResponsibility)]).toEqual([
      ["bounded-mechanism-review", "backing:mechanism:cause:0", null, "unresearched", false, "U", [0]],
    ]);
    expect(resolveCauseGapId(decoded, decoded.cards[0]!, 0)).toBe("asset:gap:mechanism");
  });

  it("round-trips disposition defaults while preserving null scores, null shares and pipeline-gap grade", () => {
    const response = partialResponse(["backing", "exit"]);
    const card = response.cards[0]!;
    delete card.pillars.control.aggregationDisposition;
    delete card.breakdowns!.control.aggregationDisposition;
    delete card.breakdowns!.control.components[0]!.effectiveScoringWeight;
    for (const c of card.breakdowns!.backing.components) delete c.effectiveScoringWeight;
    for (const g of card.breakdowns!.backing.groups) delete g.effectiveScoringWeight;
    for (const c of card.breakdowns!.exit.primaryRoute!.components) delete c.effectiveScoringWeight;
    card.breakdowns!.backing.components[0]!.wholeAssetWeight = null;
    const decoded = parseCard(JSON.parse(JSON.stringify(response)));
    expect(decoded).toMatchObject({ ratingStatus: "pipeline-gap", score: null, grade: null });
    expect(decoded.breakdowns!.backing.components[0]!).toMatchObject({ score: null, wholeAssetWeight: null });
    expect(resolveV9EffectiveScoringWeight(decoded.breakdowns!.backing.components[0]!)).toBe(0);
    expect(resolveV9EffectiveScoringWeight(decoded.breakdowns!.control.components[0]!)).toBe(1);
    expect(decoded.breakdowns!.control.components[0]!.score).toBe(95.2);
  });
});

describe("SafetyScoreV9ResponseSchema", () => {
  it("admits independent feasible backup credit above the primary route-local component ceiling", () => {
    const response = currentResponse();
    const exit = response.cards[0]!.breakdowns!.exit;
    const primary = exit.primaryRoute!;
    primary.score = 90;
    primary.supportedComponentCeiling = 90;
    for (const c of primary.components) {
      c.score = 90;
      c.weightedContribution = 90 * resolveV9EffectiveScoringWeight(c);
    }
    exit.diversification = { routeKey: "dex:backup", routeLabel: "Independent backup", bonus: 2 };
    exit.alternatives = [{
      key: "dex:backup", label: "Independent backup", routeFamily: "dex-amm", score: 80, routeId: "backup", lane: "dex",
      included: true, exclusionReason: null, confidenceFactor: 1, confidenceDimensions: structuredClone(primary.confidenceDimensions),
      capacityEvidenceTier: "live-direct", rawSameNotionalCostBps: 0,
      capacity: { executableUsd: 1_000_000, requestedNotionalUsd: 1_000_000, completionRatio: 1 },
    }];
    const parsed = parseCard(response).breakdowns!.exit;
    expect(parsed.primaryRoute!.confidenceFactor).toBe(1);
    expect(parsed.primaryRoute!.supportedComponentCeiling).toBe(90);
    expect(parsed.evaluatedScore).toBe(92);
  });

  it("accepts reconciled nonzero loss across two holder exposures", () => {
    const parsed = parseCard(deploymentResponse());
    expect(parsed.pegAdjustedScore).toBe(90);
    expect(parsed.scoreTrace.deploymentRisk.totalAdjustmentPoints).toBe(2);
    expect(parsed.scoreTrace.deploymentRisk.adjustments.map((i) => [i.exposureKey, i.exposureShare])).toEqual([["a", 0.5], ["b", 0.5]]);
  });

  it("rejects increasing scores and independently inconsistent modeled or applied losses", () => {
    for (const mutation of [{ scoreAfter: 93 }, { modeledLossPoints: 2 }, { adjustmentPoints: 2 }]) {
      const invalid = deploymentResponse();
      Object.assign(invalid.cards[0]!.scoreTrace.deploymentRisk.adjustments[0]!, mutation);
      expectInvalidPath(invalid, ["cards", 0, "scoreTrace", "deploymentRisk", "adjustments", 0, "adjustmentPoints"]);
    }
  });

  it("rejects exposure above nominal share and overlapping holder partitions independently", () => {
    for (const overlapping of [false, true]) {
      const invalid = deploymentResponse();
      Object.assign(invalid.cards[0]!.scoreTrace.deploymentRisk.adjustments[0]!, overlapping ? { nominalExposureShare: 0.6, exposureShare: 0.6 } : { nominalExposureShare: 0.4 });
      expectInvalidPath(invalid, ["cards", 0, "scoreTrace", "deploymentRisk", "adjustments", ...(overlapping ? [] : [0, "adjustmentPoints"])]);
    }
  });

  it("requires deployment totals to equal attributed losses even when stages agree", () => {
    const invalid = deploymentResponse();
    const trace = invalid.cards[0]!.scoreTrace;
    trace.deploymentRisk.totalAdjustmentPoints = 1;
    Object.assign(trace.stages, { deploymentAdjustmentPoints: 1, deploymentAdjustedScore: 91, preCapScore: 91 });
    invalid.cards[0]!.pegAdjustedScore = 91;
    expectInvalidPath(invalid, ["cards", 0, "scoreTrace", "deploymentRisk", "totalAdjustmentPoints"]);
  });

  it("accepts aggregation tolerance endpoints and rejects values just outside both bounds", () => {
    for (const [score, accepted] of [[89.9998, true], [89.99979, false], [92.0002, true], [92.00021, false]] as const) {
      const trace = currentResponse().cards[0]!.scoreTrace;
      trace.aggregation!.score = score;
      Object.assign(trace.stages, { aggregatedQualityScore: score, baseAssetScore: score, deploymentAdjustedScore: score, preCapScore: score });
      const result = SafetyScoreV9CurrentCardBaseSchema.shape.scoreTrace.safeParse(trace);
      expect(result.success, `aggregation score ${score}`).toBe(accepted);
      if (!result.success) expect(result.error.issues.map((i) => i.path)).toContainEqual(["aggregation", "score"]);
    }
  });

  it("rejects old envelopes and proofless legacy trace bytes on the current publication reader", () => {
    for (const schemaVersion of [5, 6, 7]) expect(ok({ ...currentResponse(), schemaVersion })).toBe(false);
    const current = currentResponse();
    expect(ok({ ...current, cards: [{ ...current.cards[0], scoreTrace: { ...current.cards[0]!.scoreTrace, schemaVersion: 3 } }] })).toBe(false);
    const { ratingStatus: _status, ...withoutStatus } = currentResponse().cards[0]!;
    expect(ok({ ...currentResponse(), cards: [withoutStatus] })).toBe(false);
    const { partialEvidence: _partial, ...withoutPartial } = currentResponse().cards[0]!;
    expect(ok({ ...currentResponse(), cards: [withoutPartial] })).toBe(false);
  });

  it("requires the self-describing score trace on every current V9 card", () => {
    const { scoreTrace: _scoreTrace, ...cardWithoutTrace } = currentResponse().cards[0]!;
    expect(() => CUR.parse({ ...currentResponse(), cards: [cardWithoutTrace] })).toThrow();
    const inconsistentTrace = currentResponse();
    inconsistentTrace.cards[0]!.scoreTrace!.stages.preCapScore = 91;
    expect(() => CUR.parse(inconsistentTrace)).toThrow(/explicit preCapScore must match/);
  });

  it("rejects component breakdowns that do not reconcile their public scores", () => {
    const cases: [(r: ReturnType<typeof currentResponse>) => void, RegExp][] = [
      [(r) => { r.cards[0]!.breakdowns!.backing.components[0]!.weightedContribution = 89; }, /backing weighted contribution|backing components must reconcile/],
      [(r) => { r.cards[0]!.breakdowns!.exit.primaryRoute!.components[0]!.weightedContribution = 1; }, /exit weighted contribution|primary-route score must reconcile/],
      [(r) => { r.cards[0]!.breakdowns!.control.components[0]!.binding = false; }, /binding controls must reconcile the raw or 90-clamped evaluated score/],
    ];
    for (const [mutate, err] of cases) {
      const invalid = currentResponse();
      mutate(invalid);
      expect(() => CUR.parse(invalid)).toThrow(err);
    }
  });

  it("accepts a neutral control breakdown without a manufactured binding component", () => {
    const neutral = breakdowns(90, 92, 95);
    neutral.control.components = [];
    expect(SafetyScoreV9BreakdownsSchema.parse(neutral).control).toMatchObject({ evaluatedScore: 95, components: [] });
  });

  it("preserves bounded C/U D-grade attribution without claiming measured adversity", () => {
    const card = parseCard(boundedResponse());
    expect(card.grade).toBe("D");
    expect(card.scoreTrace.boundedUncertaintyAttribution.items[0]!.cause).toBe("U");
    expect(card.scoreTrace.adverseAttribution.items).toEqual([]);
  });

  it.each([45, 35])("accepts an evidenced low score %s without a grade-based attribution gate", (score) => {
    const response = boundedResponse();
    const card = response.cards[0]!;
    card.score = score;
    card.grade = score === 45 ? "D" : "F";
    card.scoreTrace.stages.publishedScore = score;
    card.scoreTrace.boundedUncertaintyAttribution.items = [];
    expect(parseCard(response).score).toBe(score);
  });

  it("retains owned bounded uncertainty above the former low-grade threshold", () => {
    const response = boundedResponse();
    const card = response.cards[0]!;
    setUniformCardScores(card, 60);
    expect(parseCard(response).scoreTrace.boundedUncertaintyAttribution.items).toEqual(card.scoreTrace.boundedUncertaintyAttribution.items);
  });

  const measuredReason = {
    source: "reason" as const, path: "backing:mechanism",
    message: "A bounded backing review remains unresolved.", responsibility: "measured-adverse" as const,
  };
  const attributionRejections: { name: string; error?: RegExp; mutate: (card: SafetyScoreV9CurrentCard) => void }[] = [
    { name: "unownedBoundedTrace", error: /bounded-uncertainty attribution must reconcile/, mutate: (c) => {
      c.scoreTrace.evidenceResponsibility.totalFactCount = 0;
      c.scoreTrace.evidenceResponsibility.summaries[0] = { responsibility: "integration-missing", factCount: 0, criticalFactCount: 0, reasonCodes: [] };
    } },
    { name: "unboundedCode", error: /policy-bounded reason code/, mutate: (c) => { c.scoreTrace.boundedUncertaintyAttribution.items[0]!.code = "missing-access-review"; } },
    { name: "forgedParent", error: /binding low minimum serial parent/, mutate: (c) => {
      c.scoreTrace.boundedUncertaintyAttribution.items = [{
        source: "parent-score", code: "bounded-mechanism-review", path: "parent:ghost:backing:mechanism",
        message: "Required parent ghost: A bounded backing review remains unresolved.", responsibility: "integration-missing", cause: "U", causeGapRefs: [0],
      }];
    } },
    { name: "forgedPeg", error: /match the measured danger multiplier/, mutate: (c) => {
      c.scoreTrace.adverseAttribution.items = [{ source: "peg-performance", path: "peg:historical-performance", message: "Measured peg multiplier is 0.1.", responsibility: "measured-adverse" }];
    } },
    { name: "contradictoryReason", error: /cannot also be declared as bounded uncertainty/, mutate: (c) => { c.scoreTrace.adverseAttribution.items = [measuredReason]; } },
    { name: "unownedMeasuredReason", error: /must reconcile to a measured-adverse evidence reason code/, mutate: (c) => {
      c.scoreTrace.adverseAttribution.items = [measuredReason];
      c.scoreTrace.boundedUncertaintyAttribution.items = [];
    } },
    { name: "forgedMeasuredSummary", mutate: (c) => {
      c.scoreTrace.adverseAttribution.items = [measuredReason];
      c.scoreTrace.boundedUncertaintyAttribution.items = [];
      c.scoreTrace.evidenceResponsibility.summaries[0] = { responsibility: "integration-missing", factCount: 0, criticalFactCount: 0, reasonCodes: [] };
      c.scoreTrace.evidenceResponsibility.summaries[2] = { responsibility: "measured-adverse", factCount: 1, criticalFactCount: 0, reasonCodes: ["bounded-mechanism-review"] };
    } },
    { name: "forgedGrade", error: /numeric score and grade band must agree/, mutate: (c) => { c.grade = "C-"; } },
    { name: "ratedCritical", error: /cannot retain critical unresolved facts/, mutate: (c) => { c.scoreTrace.evidenceResponsibility.summaries[0]!.criticalFactCount = 1; } },
  ];
  it.each(attributionRejections)("rejects $name attribution", ({ mutate }) => {
    const invalid = boundedResponse();
    mutate(invalid.cards[0]!);
    expect(ok(invalid)).toBe(false);
  });

  it.each([
    ["adverseAttribution", "track-record"],
    ["adverseAttribution", "wrapper-local"],
    ["boundedUncertaintyAttribution", "wrapper-local"],
  ] as const)("rejects retired %s source %s", (attribution, source) => {
    const invalid = boundedResponse();
    const trace = invalid.cards[0]!.scoreTrace;
    const item = attribution === "adverseAttribution"
      ? { source, path: "retired:attribution", message: "Retired source.", responsibility: "measured-adverse" }
      : { ...trace.boundedUncertaintyAttribution.items[0]!, source };
    Object.assign(trace[attribution], { items: [item] });
    expectInvalidPath(invalid, ["cards", 0, "scoreTrace", attribution, "items", 0, "source"]);
  });

  it("requires attribution to a binding minimum serial parent, including ties and cycles", () => {
    const higherParent = boundedResponse().cards[0]!;
    const parentCap = { kind: "parent" as const, limit: 40, source: "parent" as const, reason: "A child cannot rate above its required parent.", binding: true };
    Object.assign(higherParent, { foreignCauseGapRefs: [0, 1], score: 40, grade: "D", caps: [parentCap], bindingCap: parentCap });
    higherParent.dependencies.serial = [
      { upstreamAssetId: "higher", score: 45, blocked: false, ratingStatus: "rated", partialEvidence: null, causeGapRefs: [1], limitedEvidenceCauses: ["D"] },
      { upstreamAssetId: "lower", score: 40, blocked: false, ratingStatus: "rated", partialEvidence: null, causeGapRefs: [2], limitedEvidenceCauses: ["D"] },
    ];
    higherParent.scoreTrace.stages.publishedScore = 40;
    higherParent.scoreTrace.adverseAttribution.items = [{
      source: "parent-score", path: "parent:higher:structural:centralized-mint:high",
      message: "Required parent higher: Economically effective minting is unbounded.", responsibility: "measured-adverse",
    }];
    higherParent.scoreTrace.boundedUncertaintyAttribution.items = [];
    expect(() => SafetyScoreV9CurrentCardSchema.parse(higherParent)).toThrow(/binding declared parent/);

    const tiedParent = structuredClone(higherParent);
    tiedParent.dependencies.serial[0]!.score = 40;
    expect(SafetyScoreV9CurrentCardSchema.parse(tiedParent).grade).toBe("D");

    const aboveFormerThreshold = structuredClone(tiedParent);
    setUniformCardScores(aboveFormerThreshold, 70, 60, "C+");
    aboveFormerThreshold.caps[0]!.limit = 60;
    aboveFormerThreshold.bindingCap = aboveFormerThreshold.caps[0]!;
    for (const parent of aboveFormerThreshold.dependencies.serial) parent.score = 60;
    expect(SafetyScoreV9CurrentCardSchema.parse(aboveFormerThreshold).scoreTrace.adverseAttribution.items)
      .toEqual(aboveFormerThreshold.scoreTrace.adverseAttribution.items);
    aboveFormerThreshold.dependencies.serial[0]!.score = 61;
    expect(() => SafetyScoreV9CurrentCardSchema.parse(aboveFormerThreshold)).toThrow(/binding declared parent/);

    const unmatchedParentResponse = boundedResponse();
    unmatchedParentResponse.cards = [tiedParent];
    unmatchedParentResponse.foreignCauseGaps = ["higher:gap:mechanism", "lower:gap:mechanism"];
    const result = CUR.safeParse(unmatchedParentResponse);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual({ code: "custom", path: ["cards"], message: "asset: Parent adverse attribution does not reconcile to higher" });
    }

    const cycleBlockedParent = structuredClone(tiedParent);
    cycleBlockedParent.dependencies.cycleBlocked = true;
    expect(() => SafetyScoreV9CurrentCardSchema.parse(cycleBlockedParent)).toThrow(/binding parent cap must reconcile/);
  });

  it("reconciles every score adjustment to its ordinary score without cap relief", () => {
    expect(parseCard(adjustedResponse())?.score).toBe(87);
    const impossible = adjustedResponse();
    impossible.cards[0]!.scoreTrace.scoreAdjustments[0]!.publishedScoreBefore = 95;
    expect(() => CUR.parse(impossible)).toThrow(/permitted rounding headroom/);
  });

  it("admits recorded premium cap relief only in the archive trace contract", () => {
    const trace = structuredClone(adjustedResponse().cards[0]!.scoreTrace);
    const archival = {
      ...trace,
      scoreAdjustments: trace.scoreAdjustments.map((a) => ({
        ...a, capRelief: { source: "structural" as const, kind: "signal:centralized-mint:low", fromLimit: 83, toLimit: 87 },
      })),
    };
    expect(SafetyScoreV9HistoricalScoreTraceSchema.safeParse(archival).success).toBe(true);
    expect(SafetyScoreV9ScoreTraceSchema.safeParse(archival).success).toBe(false);
    archival.scoreAdjustments[0]!.capRelief.toLimit = 83;
    expect(SafetyScoreV9HistoricalScoreTraceSchema.safeParse(archival).success).toBe(false);
  });

  it.each([["lifecycle", "candidate"], ["policyVersion", "candidate-v1"]])(
    "rejects legacy %s independently on current V9",
    (field, value) => {
      const result = SafetyScoreV9ResponseSchema.safeParse({ ...currentResponse(), [field]: value });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues.map((i) => i.path)).toContainEqual([field]);
    },
  );

  it("covers all eight included/excluded pillar masks with disjoint technical availability", () => {
    const pillars = ["backing", "control", "exit"] as const;
    for (let mask = 0; mask < 8; mask++) {
      const excluded = pillars.filter((_p, i) => (mask & (1 << i)) !== 0);
      const parsed = CUR.parse(partialResponse(excluded));
      const card = parsed.cards[0]!;
      const pipeline = excluded.length >= 2;
      expect(card.ratingStatus).toBe(pipeline ? "pipeline-gap" : "rated");
      expect(card.grade === null).toBe(pipeline);
      expect(card.grade).not.toBe("NR");
      expect(parsed.completeness.notRatedCount).toBe(0);
      expect(parsed.completeness.pipelineGapCount).toBe(pipeline ? 1 : 0);
      for (const pillar of excluded) {
        expect(card.pillars[pillar].score).toBeNull();
        expect(card.breakdowns![pillar].aggregationWeight).toBe(0);
      }
      if (pipeline) {
        expect(card.scoreTrace.aggregation).toBeNull();
        expect(card.bindingCap).toBeNull();
        expect(card.nrReasons).toEqual([]);
        expect(Object.values(card.scoreTrace.stages)).toEqual(Array(8).fill(null));
        expect(ok({ ...parsed, cards: [{ ...card, grade: "NR", ratingStatus: "not-rated" }] })).toBe(false);
      } else {
        const aggregate = card.scoreTrace.aggregation!;
        const included = pillars.filter((p) => !excluded.includes(p));
        const originalWeights = { backing: 0.4, exit: 0.35, control: 0.25 };
        const denominator = included.reduce((s, p) => s + originalWeights[p], 0);
        for (const p of included) expect(aggregate.effectiveScoringWeights[p]).toBeCloseTo(originalWeights[p] / denominator);
        expect(aggregate.supportCeiling).toBeCloseTo(included.reduce((s, p) => s + card.pillars[p].score! * aggregate.effectiveScoringWeights[p], 0));
      }
    }
  });

  it("keeps evidence-free pillars unavailable without fabricating A/B causes across all masks", () => {
    const pillars = ["backing", "control", "exit"] as const;
    for (let mask = 1; mask < 8; mask++) {
      const unavailable = pillars.filter((_p, i) => (mask & (1 << i)) !== 0);
      const card = parseCard(partialResponse(unavailable, unavailable));
      expect(card.ratingStatus).toBe(unavailable.length >= 2 ? "pipeline-gap" : "rated");
      expect(card.localCauseGaps).toEqual([]);
      expect(card.partialEvidence).toMatchObject({ causes: [], causeGapRefs: [], excludedComponentKeys: [] });
      for (const p of unavailable) {
        expect(card.pillars[p]).toMatchObject({ aggregationDisposition: "unavailable", score: null, supportedComponentKeys: [] });
        expect(card.breakdowns![p]).toMatchObject({ aggregationDisposition: "unavailable", evaluatedScore: null, publishedScore: null, aggregationWeight: 0 });
        if (card.scoreTrace.aggregation) expect(card.scoreTrace.aggregation.effectiveScoringWeights[p]).toBe(0);
      }
    }
  });

  it("keeps unavailable and proved A/B exclusions distinct in the same card", () => {
    const card = parseCard(partialResponse(["backing", "exit"], ["backing"]));
    expect(card.pillars.backing.aggregationDisposition).toBe("unavailable");
    expect(card.pillars.exit.aggregationDisposition).toBe("excluded-a-b");
    expect(card.partialEvidence).toMatchObject({ excludedPillars: ["backing", "exit"], causes: ["B"], causeGapRefs: [0] });
    expect(card.localCauseGaps).toEqual(["exit"]);
  });

  it("retains granular A/B exclusions without excluding usable pillars", () => {
    const response = partialResponse([]);
    const card = response.cards[0]!;
    card.localCauseGaps = ["implementation-date"];
    card.partialEvidence = {
      reasonCode: "partial-evidence-pipeline-gap", excludedPillars: [],
      excludedComponentKeys: ["methodology:implementation-date"], causeGapRefs: [0], causes: ["A"],
    };
    card.reasonCodes.push("partial-evidence-pipeline-gap");
    card.reasonCodes.sort();
    const parsed = parseCard(response);
    expect(parsed.ratingStatus).toBe("rated");
    expect(parsed.partialEvidence?.excludedPillars).toEqual([]);
    expect(Object.values(parsed.pillars).every((p) => p.score !== null)).toBe(true);
    card.partialEvidence.excludedComponentKeys = [];
    expect(ok(response)).toBe(true);
    card.partialEvidence.causeGapRefs = [];
    expect(ok(response)).toBe(false);
  });

  it("rejects a numeric unavailable default, nonzero excluded weight, or invented A/B availability cause", () => {
    const mutatePartial = (u: ("backing")[], fn: (c: SafetyScoreV9CurrentCard) => void) => {
      const r = partialResponse(["backing"], u);
      fn(r.cards[0]!);
      return r;
    };
    expect(ok(mutatePartial(["backing"], (c) => { c.pillars.backing.score = 50; }))).toBe(false);
    expect(ok(mutatePartial(["backing"], (c) => { c.breakdowns!.backing.aggregationWeight = 0.4; }))).toBe(false);
    expect(ok(mutatePartial(["backing"], (c) => { c.partialEvidence!.causes = ["A"]; }))).toBe(false);
    expect(ok(mutatePartial([], (c) => { c.partialEvidence!.causes = []; }))).toBe(false);
  });

  it("keeps pipeline-gap distinct from NR on the current free grades surface", () => {
    const card = parseCard(partialResponse(["backing", "control"]));
    const response = {
      schemaVersion: 1, model: "v9", methodologyVersion: "10.01", asOfSec: 100, updatedAt: 101, publicationStatus: "current",
      grades: [{ id: card.id, score: card.score, grade: card.grade, ratingStatus: card.ratingStatus, partialEvidence: projectV9CompactPartialEvidence(card.partialEvidence) }],
    };
    const withGrade = (patch: Record<string, unknown>) => ({ ...response, grades: [{ ...response.grades[0], ...patch }] });
    expect(SafetyGradesResponseSchema.parse(response).grades[0]!.grade).toBeNull();
    for (const bad of [{ grade: "NR" }, { score: 0 }, { listingClass: "bogus" }, { extra: 1 }]) {
      expect(SafetyGradesResponseSchema.safeParse(withGrade(bad)).success).toBe(false);
    }
    expect(SafetyGradesResponseSchema.parse(withGrade({ listingClass: "tokenized-fund" })).grades[0]!.listingClass).toBe("tokenized-fund");
    expect(SafetyGradesResponseSchema.parse(withGrade({ listingClass: null })).grades[0]!.listingClass).toBeNull();
  });

  it("requires binding-cap and access-unknown summaries to be exact", () => {
    const invalidCap = currentResponse();
    Object.assign(invalidCap.cards[0], { bindingCap: null });
    expect(() => SafetyScoreV9ResponseSchema.parse(invalidCap)).toThrow(/binding cap must match/);
    const invalidAccess = currentResponse();
    Object.assign(invalidAccess.cards[0].accessPosture, { governance: "unknown", unknownFields: [] });
    expect(() => SafetyScoreV9ResponseSchema.parse(invalidAccess)).toThrow(/unknown fields must exactly match/);
  });
});

describe("public reserve-access look-through", () => {
  it("distinguishes historical absence, explicit null, priced partial coverage and true zero", () => {
    const posture = currentResponse().cards[0]!.accessPosture;
    expect(SafetyScoreV9AccessPostureSchema.parse(posture).freezeLookthrough).toBeUndefined();
    expect(SafetyScoreV9AccessPostureSchema.parse({ ...posture, freezeLookthrough: null }).freezeLookthrough).toBeNull();
    const graph = makeAccessGraph();
    graph.edges = graph.edges.filter((e) => e.toNodeKey !== "clean");
    graph.partitions.find((p) => p.partitionKey === "root")!.complete = false;
    expect(SafetyScoreV9AccessPostureSchema.parse({ ...posture, freezeLookthrough: evaluateV9AccessLookthrough(graph) }).freezeLookthrough!.unresolvedCoverageShare).toBeCloseTo(0.3);
    graph.authorities = [];
    graph.nodes.find((n) => n.nodeKey === "token")!.noCurrentReach = true;
    graph.edges.push(makeAccessGraph().edges.find((e) => e.toNodeKey === "clean")!);
    graph.partitions.find((p) => p.partitionKey === "root")!.complete = true;
    expect(SafetyScoreV9AccessPostureSchema.parse({ ...posture, freezeLookthrough: evaluateV9AccessLookthrough(graph) }).freezeLookthrough!.knownAdverseReachShare).toBe(0);
  });

  it("rejects unreconciled fractions and false numeric completeness", () => {
    const posture = currentResponse().cards[0]!.accessPosture;
    const summary = evaluateV9AccessLookthrough(makeAccessGraph());
    expect(SafetyScoreV9AccessPostureSchema.safeParse({ ...posture, freezeLookthrough: { ...summary, unresolvedCoverageShare: 0.2 } }).success).toBe(false);
    expect(SafetyScoreV9AccessPostureSchema.safeParse({ ...posture, freezeLookthrough: { ...summary, knownAdverseReachShare: null, reviewedNoCurrentReachShare: null, unresolvedCoverageShare: null } }).success).toBe(false);
  });
});

describe("v10.05 public compiled process boundary", () => {
  it("retains neutral measurements, rejects inconsistent diagnostic samples, and preserves absent legacy evidence", () => {
    const value = breakdowns();
    value.control.components[0]!.posture = "unbounded-operationally-governed";
    value.control.issuanceSummary = makePublishedIssuanceSummary({ maxAnnualInterestGrowthPpm: 500001 }, [
      makePublishedProcessDiagnostic({
        code: "operational-screen-failed", gate: "H2", controlRef: null, pathId: null,
        classId: null, memberRef: null, field: "maxAnnualInterestGrowthPpm", evidenceRefIds: ["process-proof"],
      }),
    ]);
    expect(SafetyScoreV9BreakdownsSchema.parse(value).control.issuanceSummary?.process).toMatchObject({
      coverage: "complete", minOperationalExerciseDelaySec: 0, maxAnnualInterestGrowthPpm: 500001,
    });
    value.control.issuanceSummary.diagnostics[0]!.exemplars[0]!.evidenceRefCount = 0;
    expect(SafetyScoreV9BreakdownsSchema.safeParse(value).success).toBe(false);
    expect(SafetyScoreV9BreakdownsSchema.parse(breakdowns()).control.issuanceSummary).toBeUndefined();
  });
});

function openEvidence(): V9OpenEvidence {
  return {
    semantics: "open-question-v1",
    totals: { questions: 3, open: 1, issuer: 2, documentation: 0, obligations: 9 },
    owners: [{ responsibility: "unresearched", questions: 1, obligations: 3 }],
    reasons: [
      { code: "material-reserve-slice-unstructured", bucket: "issuer", questions: 2, obligations: 5 },
      { code: "unresolved-control-identity", bucket: "open", questions: 1, obligations: 3 },
    ],
    documentation: { questions: 0, datums: 0, facts: 0, reasons: [] },
    issuer: { questions: 2, assets: 2, oldestReviewedAtSec: 90, newestReviewedAtSec: 95 },
    byCard: [{
      id: "asset", openBucketQuestionsCarried: 1, inheritedOpenBucketQuestionsCarried: 1,
      openBucketObligationsCarried: 3, documentationObligationsCarried: 0, issuerNondisclosureReviewedAtSec: 90,
    }],
  };
}

function withOpenEvidence(mutate?: (e: V9OpenEvidence) => void) {
  const r = currentResponse();
  const e = openEvidence();
  mutate?.(e);
  r.openEvidence = e;
  return r;
}

function annotatedResponse() {
  const response = boundedResponse();
  response.documentationCauseGaps = ["asset:gap:mechanism"];
  const evidence = openEvidence();
  evidence.documentation = { questions: 1, datums: 1, facts: 1, reasons: [{ reason: "no-scoring-path", datums: 1 }] };
  evidence.totals = { ...evidence.totals, questions: 4, open: 1, documentation: 1 };
  evidence.byCard[0]!.documentationOnlyLimited = ["backing"];
  evidence.byCard[0]!.documentationObligationsCarried = 1;
  response.openEvidence = evidence;
  return response;
}

describe("open-evidence publication contract", () => {
  it("requires the open-evidence block on the schema-8 publication and keeps a schema-7 read path", () => {
    expect(ok(withOpenEvidence())).toBe(true);
    const withoutEvidence: Record<string, unknown> = { ...currentResponse() };
    delete withoutEvidence.openEvidence;
    expect(ok(withoutEvidence)).toBe(false);

    const previous: Record<string, unknown> = { ...withoutEvidence, schemaVersion: 7 };
    expect(SafetyScoreV9PreviousResponseSchema.safeParse(previous).success).toBe(true);
    for (const extra of [{ openEvidence: openEvidence() }, { schemaVersion: 8 }, { documentationCauseGaps: ["asset:gap:mechanism"] }]) {
      expect(SafetyScoreV9PreviousResponseSchema.safeParse({ ...previous, ...extra }).success).toBe(false);
    }
  });

  it("rejects buckets that do not sum to the question total and any negative or fractional count", () => {
    for (const mutate of [
      (e: V9OpenEvidence) => { e.totals.questions = 5; },
      (e: V9OpenEvidence) => { e.totals.obligations = -1; },
      (e: V9OpenEvidence) => { e.documentation.facts = -1; },
      (e: V9OpenEvidence) => { e.byCard[0]!.openBucketObligationsCarried = 1.5; },
    ]) {
      expect(ok(withOpenEvidence(mutate))).toBe(false);
    }
  });

  it("publishes the three-bucket vocabulary and rejects an unknown or unsorted reason bucket", () => {
    for (const bucket of ["open", "issuer", "documentation"] as const) expect(V9OpenQuestionBucketSchema.safeParse(bucket).success).toBe(true);
    expect(V9OpenQuestionBucketSchema.safeParse("closed").success).toBe(false);
    expect(ok(withOpenEvidence((e) => { Object.assign(e.reasons[0]!, { bucket: "closed" }); }))).toBe(false);
    expect(ok(withOpenEvidence((e) => { e.reasons = [...e.reasons].reverse(); }))).toBe(false);
  });

  it("keeps documentationOnlyLimited optional and rejects empty, unknown or duplicate pillars", () => {
    const plain = withOpenEvidence();
    expect(ok(plain)).toBe(true);
    expect(CUR.parse(plain).openEvidence!.byCard[0]!.documentationOnlyLimited).toBeUndefined();
    const baseByCard = { id: "asset", openBucketQuestionsCarried: 0, inheritedOpenBucketQuestionsCarried: 0, openBucketObligationsCarried: 0, documentationObligationsCarried: 0 };
    for (const invalid of [[], ["peg"], ["backing", "backing"]]) {
      expect(V9OpenEvidenceByCardSchema.safeParse({ ...baseByCard, documentationOnlyLimited: invalid }).success).toBe(false);
    }
    expect(V9OpenEvidenceByCardSchema.parse({ ...baseByCard, documentationOnlyLimited: ["exit", "backing"] }).documentationOnlyLimited).toEqual(["backing", "exit"]);
  });

  it("fails closed when the annotation is not backed by a limited witness and a gap set", () => {
    const adequate = annotatedResponse();
    adequate.openEvidence!.byCard[0]!.documentationOnlyLimited = ["exit"];
    expect(ok(adequate)).toBe(false);

    const noGapSet = boundedResponse();
    noGapSet.openEvidence = annotatedResponse().openEvidence;
    delete noGapSet.documentationCauseGaps;
    expect(ok(noGapSet)).toBe(false);

    const unresolved = annotatedResponse();
    unresolved.documentationCauseGaps = ["asset:gap:missing"];
    expect(ok(unresolved)).toBe(false);
    expect(ok(annotatedResponse())).toBe(true);
  });

  it("reconciles per-card carries, published card membership and the issuer review window", () => {
    for (const mutate of [
      (e: V9OpenEvidence) => { e.byCard[0]!.inheritedOpenBucketQuestionsCarried = 2; },
      (e: V9OpenEvidence) => { e.byCard[0]!.id = "unknown"; },
      (e: V9OpenEvidence) => { e.issuer.newestReviewedAtSec = null; },
      (e: V9OpenEvidence) => { e.issuer.newestReviewedAtSec = 80; },
      (e: V9OpenEvidence) => { e.issuer.oldestReviewedAtSec = 1_900_000_000; e.issuer.newestReviewedAtSec = 1_900_000_000; },
    ]) {
      expect(ok(withOpenEvidence(mutate))).toBe(false);
    }
  });

  it("requires root-asset question keys with a supported scope kind", () => {
    for (const key of [
      "usdc-circle|control|control:bridge-meta:usdc:digest", "usdc-circle|route|redemption|route-1",
      "usdc-circle|component|access:freeze", "usdc-circle|reserve-exposure|reserve:deadbeef", "usdc-circle|path|missing-oracle-profile",
    ]) expect(V9QuestionKeySchema.safeParse(key).success).toBe(true);
    for (const key of ["usdc-circle|workType|release", "usdc-circle|reserve-exposure", "|control|control:mint", "usdc-circle|control|"]) {
      expect(V9QuestionKeySchema.safeParse(key).success).toBe(false);
    }
  });

  it("accepts the optional documentation carrier and rejects critical or over-counted documentation facts", () => {
    const documentation = { semantics: "documentation-class-v1" as const, totalFactCount: 0, criticalFactCount: 0 as const, summaries: [] };
    const response = withOpenEvidence();
    response.cards[0]!.scoreTrace.evidenceResponsibility.documentation = documentation;
    response.cards[0]!.scoreTrace.evidenceResponsibility.summaries[7]!.documentationFactCount = 0;
    expect(ok(response)).toBe(true);

    const critical = withOpenEvidence();
    critical.cards[0]!.scoreTrace.evidenceResponsibility.documentation = { ...documentation, criticalFactCount: 1 as unknown as 0 };
    expect(ok(critical)).toBe(false);

    const overCounted = withOpenEvidence();
    overCounted.cards[0]!.scoreTrace.evidenceResponsibility.summaries[7]!.documentationFactCount = 1;
    expect(ok(overCounted)).toBe(false);
  });
});
