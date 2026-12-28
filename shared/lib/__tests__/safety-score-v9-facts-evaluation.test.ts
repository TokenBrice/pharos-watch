import { describe, expect, it, vi } from "vitest";
import {
  AS_OF_SEC,
  SOURCE_FINGERPRINTS,
  V9_CANDIDATE_POLICY_V1,
  canonicalV9DependencyEdgeKey,
  compileNativeV3FactSet,
  compileV9FactSetV3,
  createV9EvidenceReference,
  createV9FactStatus,
  createV9FactGapV3,
  evaluateV9FactSet,
  knownStatus,
  mechanismFact,
  minimalAsset,
  notApplicableStatus,
  projectV9ExitEvaluationRoute,
  requiredV9Applicability,
  coreFixture,
  resolveV9DistinctExitCapacity,
} from "./safety-score-v9-facts.fixture-support";
import type { V9AssetFactsV2, V9AssetFactsV3 } from "./safety-score-v9-facts.fixture-support";
import { bridgeControl, bridgeSupplyRow, certifyCauseAGap, certifyGap, commonDomainFixture, resolveCProof, staleBridgeStatus, unresolvedArchetype, wrapperChainFixture } from "./safety-score-v9-facts.test-support";
import { evaluateValidatedV9FactSet } from "../safety-score-v9/evaluate-set";
import { CompiledV9FactSetV3Schema, V9AssetFactsV3Schema } from "../../types/safety-score-v9-facts";
import { V9WrapperFormSchema } from "../../types/safety-score-v9-wrapper";
import { buildV9EvidenceGapQueue } from "../safety-score-v9/evidence-gap-queue";
import { unknownQuality } from "../safety-score-v9/policy";
import { boundedV9HoldingKey, resolveV9ScopedRisk } from "../safety-score-v9/scoped-risk";
import { projectSafetyScoreV9Card } from "../safety-score-v9/public";
import { computeV9UnknownPricedWeightShare } from "../../types/safety-score-v9-public-breakdowns";
import * as backingArchetypes from "../safety-score-v9/archetypes";

const P = V9_CANDIDATE_POLICY_V1;
const factsAt = (input: { assets: readonly unknown[] }, index = 0) => input.assets[index]! as V9AssetFactsV2;
const expectReason = (evaluated: { scoreInput: { pillars: Record<"backing" | "exit" | "control", { reasons: readonly unknown[] }> } }, pillar: "backing" | "exit" | "control", reason: object) =>
  expect(evaluated.scoreInput.pillars[pillar].reasons).toContainEqual(expect.objectContaining(reason));
type V3Core = Omit<ReturnType<typeof CompiledV9FactSetV3Schema.parse>, "v9FactSetDigest">;
type EvalResult = ReturnType<typeof evaluateV9FactSet>;

const alphaAndBeta = () => {
  const input = coreFixture();
  const assets = input.assets as unknown as readonly V9AssetFactsV2[];
  return {
    input,
    alpha: assets.find((asset) => asset.assetId === "alpha")!,
    beta: assets.find((asset) => asset.assetId === "beta")!,
  };
};

const mutableNativeFactSet = () => CompiledV9FactSetV3Schema.parse(compileNativeV3FactSet(coreFixture()));
const nativeCore = (assetId = "alpha") => {
  const { v9FactSetDigest: _digest, ...core } = mutableNativeFactSet();
  return { core, asset: core.assets.find((r) => r.assetId === assetId)! };
};
const evalCoreAll = (core: V3Core) => evaluateV9FactSet(compileV9FactSetV3(core), P);
const evalCore = (core: V3Core, assetId = "alpha") => evalCoreAll(core).assets.find((r) => r.assetId === assetId)!;
const evalInput = (input: ReturnType<typeof coreFixture>) => evaluateV9FactSet(compileNativeV3FactSet(input), P);
const evalInputAsset = (input: ReturnType<typeof coreFixture>, assetId = "alpha") =>
  evalInput(input).assets.find((r) => r.assetId === assetId)!;
const assetById = (evaluated: EvalResult, assetId: string) => evaluated.assets.find((a) => a.assetId === assetId)!;
const depSignal = (evaluated: EvalResult, assetId: string, domainKey: string) =>
  assetById(evaluated, assetId).scoreInput.dependencyStructuralSignals.find((s) => s.failureDomainKeys.includes(domainKey));
const routeByLane = (asset: V9AssetFactsV3, lane: "dex" | "redemption") => asset.exitRoutes.find((r) => r.lane === lane)!;
const routeById = (asset: V9AssetFactsV2, routeId: string) => asset.exitRoutes.find((r) => r.routeId === routeId)!;
const routeTrace = (evaluated: EvalResult["assets"][number], routeKey: string) => evaluated.exit.routes.find((r) => r.routeKey === routeKey);
const routeEvidenceOf = (asset: V9AssetFactsV2) => asset.evidence.find((e) => e.evidenceId === "evidence:route")!;
const zeroCurve = <T extends { executableUsd: number; completionRatio: number }>(curve: readonly T[]) =>
  curve.map((p) => ({ ...p, executableUsd: 0, completionRatio: 0 }));
const setBridgeSupply = (
  asset: V9AssetFactsV2,
  selectedBridgeRoutes: V9AssetFactsV2["supply"]["selectedBridgeRoutes"],
  selectedRouteSupplyShare = 1,
) => Object.assign(asset.supply, { selectedBridgeRoutes, selectedRouteSupplyShare, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0 });
const setBridgeReview = (
  asset: V9AssetFactsV2,
  routes: NonNullable<V9AssetFactsV2["economicControlReview"]["bridge"]>["routes"],
  extra: Partial<V9AssetFactsV2["economicControlReview"]["bridge"]> = {},
) => {
  asset.economicControlReview.bridge = { status: knownStatus("evidence:base", "control.bridge.review"), routes, ...extra };
};
function withBackingSpies(
  patchAlpha: ((res: ReturnType<typeof backingArchetypes.evaluateV9Backing>, pol: typeof P) => ReturnType<typeof backingArchetypes.evaluateV9Backing>) | null,
  run: (warn: ReturnType<typeof vi.spyOn>) => void,
) {
  const evaluateBacking = backingArchetypes.evaluateV9Backing;
  const backing = patchAlpha
    ? vi.spyOn(backingArchetypes, "evaluateV9Backing").mockImplementation((a, rev, pol) => {
        const res = evaluateBacking(a, rev, pol);
        return a.assetId !== "alpha" ? res : patchAlpha(res, pol);
      })
    : null;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    run(warn);
  } finally {
    backing?.mockRestore();
    warn.mockRestore();
  }
}

const reqStatus = (
  rule: string,
  observationState: Parameters<typeof createV9FactStatus>[0]["observationState"],
  gapIds: string[],
  evidenceRefIds: string[] = ["evidence:base"],
) => createV9FactStatus({ applicability: requiredV9Applicability(rule), observationState, gapIds, evidenceRefIds });

const localGap = (
  gapId: string,
  reasonCode: Parameters<typeof createV9FactGapV3>[0]["reasonCode"],
  ownerDomain: Parameters<typeof createV9FactGapV3>[0]["ownerDomain"],
  policyRuleId: string,
  observationState: Parameters<typeof createV9FactGapV3>[0]["observationState"],
  componentKey: string,
  message: string,
  extra?: Partial<Parameters<typeof createV9FactGapV3>[0]>,
) => createV9FactGapV3({
  gapId, reasonCode, ownerDomain, policyRuleId, observationState,
  path: { kind: "local-component", componentKey }, message, responsibility: "unresearched", ...extra,
});

const manualSerialDeps = (
  upstreamAssetId: string,
  failureDomains: Array<{ kind: "mint-control"; key: string }>,
) => ({
  status: knownStatus(),
  sourceGenerationId: SOURCE_FINGERPRINTS.researchOverlays.generationId,
  source: "manual" as const, baseSource: "manual" as const,
  dependencyFromLive: false, mappedLiveReserveWeight: null, fallbackReason: null,
  edges: [{
    edgeKey: canonicalV9DependencyEdgeKey("mechanism", upstreamAssetId),
    upstreamAssetId, dependencyType: "mechanism" as const, pathKind: "serial-dependency" as const,
    weight: 1, economicRole: "serial-claim" as const, evidenceRefIds: ["evidence:base"], failureDomains,
  }],
  diagnostics: { graphState: "valid" as const, issueCodes: [], sccMemberAssetIds: [] },
});

it("rejects a known ordinary reserve with a missing asset class marked not applicable", () => {
  const asset = mutableNativeFactSet().assets.find((r) => r.assetId === "alpha")!;
  const exposure = asset.reserveExposures.find((r) => r.exposureKey === "exposure:cash")!;
  exposure.assetClass = null;
  exposure.factorStatuses = {
    ...exposure.factorStatuses,
    assetClass: { ...exposure.status, applicability: { state: "not-applicable", policyRuleId: "fixture.reserve-class", rationale: "Fixture", gapId: null } },
  };
  expect(V9AssetFactsV3Schema.safeParse(asset).error?.issues ?? []).toContainEqual(
    expect.objectContaining({ path: ["reserveExposures", expect.any(Number), "assetClass"] }),
  );
});

it("accepts senior-tranche and bond-maturity wrapper forms while preserving legacy compatibility", () => {
  expect(V9WrapperFormSchema.safeParse("senior-tranche").success).toBe(true);
  expect(V9WrapperFormSchema.safeParse("bond-maturity").success).toBe(true);
  const make = (variantKind: "senior-tranche" | "bond-maturity", form?: "senior-tranche" | "bond-maturity" | "risk-absorption" | "strategy-vault" | "pure") => {
    const asset = mutableNativeFactSet().assets.find((r) => r.assetId === "alpha")!;
    asset.variantKind = variantKind;
    asset.wrapperLocalFacts = form === undefined
      ? { schemaVersion: 1, applicability: "not-wrapper", evidenceRefIds: [] }
      : { schemaVersion: 1, applicability: "wrapper", form, formDisposition: "reviewed", formSignals: ["fixture"], formEvidenceRefIds: ["evidence:base"] };
    return V9AssetFactsV3Schema.safeParse(asset).success;
  };
  for (const form of ["senior-tranche", "risk-absorption", "strategy-vault"] as const) expect(make("senior-tranche", form)).toBe(true);
  expect(make("senior-tranche", "pure")).toBe(false);
  expect(make("senior-tranche")).toBe(false);
  for (const form of ["bond-maturity", "strategy-vault"] as const) expect(make("bond-maturity", form)).toBe(true);
  expect(make("bond-maturity", "pure")).toBe(false);
  expect(make("bond-maturity")).toBe(false);
});

function exitFactorGap(
  asset: V9AssetFactsV3,
  route: V9AssetFactsV3["exitRoutes"][number],
  cause: "A" | "B" | "C",
  factorKey: "cost" | "settlement" | "observationConfidence" = "cost",
) {
  const gap = localGap(`alpha:gap:${route.routeKey}:${factorKey}`, "missing-same-notional-route", "exit", "v9.exit.route-factors", "missing", "exit-route", `The route ${factorKey} factor is not admitted.`);
  const scope = { pillar: "exit" as const, componentKey: "exit-route", factorKey, routeKey: route.routeKey, exposureId: null, requiredDatum: factorKey };
  if (cause === "A") {
    certifyGap(asset, gap, cause);
    asset.evidence.find((r) => r.evidenceId === gap.evidenceRefIds[0])!.causeBinding!.scope = scope;
  } else {
    const reviewedAt = new Date(AS_OF_SEC * 1_000).toISOString().replace(".000Z", "Z");
    resolveCProof(asset, gap, scope, {
      cause, reviewedAt, observedAt: reviewedAt, sourceGenerationId: SOURCE_FINGERPRINTS.researchOverlays.generationId,
      url: "https://issuer.example/route-evidence", location: `Route ${factorKey} evidence`,
      excerpt: cause === "C" ? "The issuer does not publish a current execution-cost bound." : `The route ${factorKey} datum is published.`,
      assertion: cause === "C" ? "The required route datum is undisclosed." : `The required route ${factorKey} datum is public but uncurated.`,
      rationale: "The required route datum is not disclosed on the reviewed surface.",
    });
  }
  expect(gap.causeProof.cause).toBe(cause);
  gap.path = { kind: "optional-exit", routeKey: route.routeKey };
  gap.causeScope = scope;
  asset.gaps.push(gap);
  route.factorStatuses = { ...route.factorStatuses, [factorKey]: reqStatus(gap.policyRuleId, "missing", [gap.gapId], gap.evidenceRefIds) };
  return gap;
}

function resetExit(
  asset: V9AssetFactsV3,
  gaps: V9AssetFactsV3["gaps"],
  exitStatus: V9AssetFactsV3["exitStatus"],
  exitRoutes: V9AssetFactsV3["exitRoutes"] = [],
) {
  asset.gaps = [...asset.gaps.filter((gap) => gap.ownerDomain !== "exit"), ...gaps];
  asset.evidence = asset.evidence.filter((ref) => ref.evidenceId !== "evidence:route" && ref.evidenceId !== "evidence:rejected-route");
  asset.exitStatus = exitStatus;
  asset.exitRoutes = exitRoutes;
  asset.mechanismExitFacts = [];
}

function exitPromotionFixture() {
  const { core, asset } = nativeCore();
  asset.dependencies.edges = [];
  asset.gaps = asset.gaps.filter((g) => g.ownerDomain !== "exit");
  asset.exitRoutes = asset.exitRoutes.filter((r) => r.scoreEligible);
  asset.evidence = asset.evidence.filter((r) => r.evidenceId !== "evidence:rejected-route");
  return { core, asset };
}

describe("Safety Score v9 fact evaluation", () => {
  it.each([
    { absent: ["exit"], included: ["backing", "control"], ratingStatus: "rated" },
    { absent: ["control"], included: ["backing", "exit"], ratingStatus: "rated" },
    { absent: ["exit", "control"], included: ["backing"], ratingStatus: "pipeline-gap" },
  ] as const)("does not count evidence-free $absent subjects toward rating availability", ({ absent, included, ratingStatus }) => {
    const { core, asset } = exitPromotionFixture();
    if (absent.some((p) => p === "exit")) {
      const gap = localGap("alpha:no-exit-subject", "missing-runtime-route-evidence", "exit", "exit.routes.review", "missing", "exit-routes", "No reviewed route inventory or admitted route establishes an Exit subject.");
      asset.gaps.push(gap);
      asset.exitStatus = reqStatus(gap.policyRuleId, "missing", [gap.gapId], []);
      asset.exitRoutes = [];
      asset.evidence = asset.evidence.filter((r) => r.evidenceId !== "evidence:route");
    }
    if (absent.some((p) => p === "control")) {
      asset.gaps = asset.gaps.filter((g) => g.ownerDomain !== "control");
      const emptyControlAsset = core.assets.find((r) => r.assetId === "beta")!;
      asset.controls = [];
      asset.accessReview = structuredClone(emptyControlAsset.accessReview);
      asset.economicControlReview = structuredClone(emptyControlAsset.economicControlReview);
      for (const [componentKey, reasonCode] of [
        ["inventory", "unresolved-control-identity"], ["mint", "missing-mint-authority"],
        ["oracle", "missing-oracle-profile"], ["bridge", "missing-bridge-routes"],
      ] as const) {
        const gap = localGap(`alpha:no-control-subject:${componentKey}`, reasonCode, "control", `control.${componentKey}.review`, "missing", `economic-control:${componentKey}`, "No admitted authority or mechanism review establishes this Control subject.");
        asset.gaps.push(gap);
        const status = reqStatus(gap.policyRuleId, "missing", [gap.gapId], []);
        if (componentKey === "inventory") asset.controlStatus = status;
        else {
          asset.economicControlReview[componentKey].status = status;
          if (componentKey === "mint") asset.economicControlReview.mint.factorStatuses = { reconciliation: status, supervision: status };
          else if (componentKey === "oracle") asset.economicControlReview.oracle.factorStatuses = { tier: status };
          else asset.economicControlReview.bridge.factorStatuses = { tier: status };
        }
      }
    }
    const evaluated = evalCore(core);
    for (const pillar of absent) {
      expect(evaluated[pillar].score).toEqual(expect.any(Number));
      expect(evaluated.scoreInput.pillars[pillar]).toMatchObject({ score: null, aggregationDisposition: "unavailable", supportedComponentKeys: [] });
      expect(evaluated.trace.includedPillars).not.toContain(pillar);
    }
    expect(evaluated.trace.includedPillars).toEqual(expect.arrayContaining([...included]));
    expect(evaluated.trace.includedPillars).toHaveLength(included.length);
    expect(evaluated.trace.ratingStatus).toBe(ratingStatus);
    if (ratingStatus === "rated") {
      expect(evaluated.trace.finalScore).not.toBeNull();
      expect(evaluated.trace.effectiveScoringWeights).toEqual(P.policy.semantic.formula.pillarWeights);
      for (const pillar of absent) {
        expect(evaluated.trace.aggregation?.pricedUnknownPillars).toContainEqual(expect.objectContaining({ pillar, cause: "U", score: unknownQuality(pillar, "U") }));
        expect(evaluated.trace.diagnosticPillarScores[pillar]).toBeNull();
      }
    } else {
      expect(evaluated.trace).toMatchObject({ finalScore: null, finalGrade: null, aggregation: null, effectiveScoringWeights: null });
    }
  });

  it.each(["A", "B"] as const)("publishes no partial flag for a diagnostic-only optional Exit factor (%s)", (cause) => {
    const { core, asset } = exitPromotionFixture();
    const primary = routeByLane(asset, "dex"), alternative = routeByLane(asset, "redemption");
    Object.assign(alternative, { scoreEligible: false, coverageClass: "diagnostic" });
    const baseline = evalCore(core), gap = exitFactorGap(asset, alternative, cause), evaluated = evalCore(core);
    expect(evaluated.exit.primaryRouteKey).toBe(primary.routeKey);
    expect(routeTrace(evaluated, alternative.routeKey)).toMatchObject({ included: false, score: null, components: null });
    expect(evaluated.exit.causeGapIds).toContain(gap.gapId);
    expect(evaluated.scoreInput.pillars.exit).toMatchObject({ causeGapIds: expect.arrayContaining([gap.gapId]), excludedCauseGapIds: [], excludedComponentKeys: [] });
    expect([evaluated.trace.partialEvidence, evaluated.trace.limitingPillars, evaluated.trace.nrReasons, evaluated.trace.finalScore, evaluated.trace.finalGrade])
      .toEqual([null, baseline.trace.limitingPillars, baseline.trace.nrReasons, baseline.trace.finalScore, baseline.trace.finalGrade]);
  });

  function singleDiagnosticRedemptionWithCapacityGap() {
    const { core, asset } = exitPromotionFixture(), route = routeByLane(asset, "redemption");
    asset.exitRoutes = [route];
    Object.assign(route, { scoreEligible: false, coverageClass: "diagnostic" });
    const capacityGap = localGap("alpha:gap:exit:capacity", "missing-same-notional-route", "exit", "v9.exit.route-factors", "missing", "exit-route", "Executable capacity has not been researched.", {
      path: { kind: "optional-exit", routeKey: route.routeKey },
      causeScope: { pillar: "exit", componentKey: "exit-route", factorKey: "capacity", routeKey: route.routeKey, exposureId: null, requiredDatum: "capacity" },
    });
    asset.gaps.push(capacityGap);
    return { core, asset, route, capacityGap };
  }

  it.each(["A", "B"] as const)("keeps a diagnostic-only Exit factor out of partial evidence when no route is admitted (%s)", (cause) => {
    const { core, asset, route: alternative, capacityGap } = singleDiagnosticRedemptionWithCapacityGap();
    alternative.factorStatuses = { capacity: reqStatus(capacityGap.policyRuleId, "missing", [capacityGap.gapId], []) };
    const baseline = evalCore(core), gap = exitFactorGap(asset, alternative, cause), evaluated = evalCore(core);
    expect(evaluated.exit).toMatchObject({ primaryRouteKey: null, diversificationRouteKey: null, score: unknownQuality("exit", "U") });
    expect(evaluated.exit.routes.every((r) => !r.included && r.score === null && r.components === null)).toBe(true);
    expect(evaluated.scoreInput.pillars.exit.causeGapIds).toEqual(expect.arrayContaining([gap.gapId, capacityGap.gapId]));
    expect(evaluated.trace.partialEvidence).toBeNull();
    expect(evaluated.trace.limitingPillars).toEqual(baseline.trace.limitingPillars);
    expect(evaluated.trace.limitingPillars).toContainEqual({ pillar: "exit", causes: ["U"], causeGapIds: [capacityGap.gapId] });
    expect([evaluated.trace.nrReasons, evaluated.trace.finalScore, evaluated.trace.finalGrade])
      .toEqual([baseline.trace.nrReasons, baseline.trace.finalScore, baseline.trace.finalGrade]);
  });

  it("preserves the published C/U causes when whole-Exit uncertainty has one price", () => {
    const { core, asset, route: candidate, capacityGap } = singleDiagnosticRedemptionWithCapacityGap();
    candidate.status = reqStatus(capacityGap.policyRuleId, "missing", [capacityGap.gapId], []);
    candidate.factorStatuses = { capacity: candidate.status };
    candidate.capacityCurve = []; candidate.request = null;
    exitFactorGap(asset, candidate, "C");
    const evaluated = evalCore(core);
    expect(evaluated.exit).toMatchObject({ score: 50, limitedEvidenceCauses: ["C", "U"] });
    expect(evaluated.scoreInput.pillars.exit).toMatchObject({ score: 50, limitedEvidenceCauses: ["C", "U"] });
  });

  it.each(["A", "B"] as const)("retains a no-primary admission gap without an independent blocker (%s)", (cause) => {
    const { core, asset } = exitPromotionFixture();
    const dust = routeByLane(asset, "dex"), candidate = routeByLane(asset, "redemption");
    dust.capacityCurve = zeroCurve(dust.capacityCurve);
    asset.exitRoutes = [candidate];
    Object.assign(candidate, { scoreEligible: false, coverageClass: "diagnostic", settlementModel: "bounded-delay", settlementSlaSec: null });
    const gap = exitFactorGap(asset, candidate, cause, "settlement"), evaluated = evalCore(core);
    expect(evaluated.exit.primaryRouteKey).toBeNull();
    expect(evaluated.trace.partialEvidence).toMatchObject({ excludedPillars: [], excludedComponentKeys: [], causes: [cause], causeGapIds: [gap.gapId] });
    expect(evaluated.scoreInput.pillars.exit.limitingCauseGapIds).not.toContain(gap.gapId);
    asset.exitRoutes.push(dust);
    expect(evalCore(core).scoreInput.pillars.exit).toMatchObject({ score: evaluated.exit.score, evidenceLevel: evaluated.scoreInput.pillars.exit.evidenceLevel });
  });

  it.each(["A", "B"] as const)("preserves a selected primary Exit route's factor exclusion (%s)", (cause) => {
    const { core, asset } = exitPromotionFixture(), primary = routeByLane(asset, "dex");
    asset.exitRoutes = [primary];
    const gap = exitFactorGap(asset, primary, cause, "observationConfidence"), evaluated = evalCore(core);
    expect(evaluated.exit.primaryRouteKey).toBe(primary.routeKey);
    expect(evaluated.trace.partialEvidence).toMatchObject({ excludedPillars: [], excludedComponentKeys: [], causes: [cause], causeGapIds: [gap.gapId] });
  });

  it.each(["A", "B"] as const)("preserves excluded factors on an admitted alternative inside an included Exit pillar (%s)", (cause) => {
    const { core, asset } = exitPromotionFixture(), alternative = routeByLane(asset, "redemption");
    const gap = exitFactorGap(asset, alternative, cause), evaluated = evalCore(core);
    expect(routeTrace(evaluated, alternative.routeKey)?.included).toBe(true);
    expect(evaluated.scoreInput.pillars.exit.aggregationDisposition).toBe("included");
    expect(evaluated.trace.partialEvidence).toMatchObject({ excludedPillars: [], excludedComponentKeys: [`${alternative.routeKey}:cost`], causes: [cause], causeGapIds: [gap.gapId] });
  });

  it.each(["protocol-position", "shared-reserve", "ucits-trs-fund"] as const)("admits %s oracle tier gaps without relaxing path binding", (archetype) => {
    const { core, asset } = nativeCore();
    asset.archetype = archetype;
    const review = archetype === "ucits-trs-fund"
      ? { archetype, fundClaimAndSegregation: mechanismFact(), navAndReconciliation: mechanismFact(), portfolioHedge: mechanismFact(), counterpartyAndCollateral: mechanismFact(), custodyContinuity: mechanismFact(), defaultRecovery: mechanismFact() }
      : archetype === "shared-reserve"
        ? { archetype, holderClaim: mechanismFact(), liabilityConservation: mechanismFact(), reserveCustody: mechanismFact(), encumbranceAndAllocation: mechanismFact(), defaultRecovery: mechanismFact() }
        : { archetype, holderClaim: mechanismFact(), liabilityConservation: mechanismFact(), positionCustody: mechanismFact(), encumbranceAndAllocation: mechanismFact(), defaultRecovery: mechanismFact() };
    asset.mechanismRiskReview = { status: knownStatus("evidence:base", "backing.mechanism.review"), review };
    const gap = localGap("alpha:gap:economic-control:oracle::tier", "missing-oracle-profile", "control", "v9.control.tier", "bounded-unknown", "economic-control:oracle", `The ${archetype} oracle tier requires review.`, {
      causeScope: { pillar: "control", componentKey: "economic-control:oracle", factorKey: "tier", routeKey: null, exposureId: null, requiredDatum: "tier" },
    });
    asset.gaps.push(gap);
    asset.economicControlReview.oracle.factorStatuses = { tier: reqStatus("v9.control.tier", "bounded-unknown", [gap.gapId]) };
    const queueEntry = () => buildV9EvidenceGapQueue({ factSet: compileV9FactSetV3(core), policy: P }).entries.find((r) => r.gapId === gap.gapId)!;
    expect(queueEntry()).toMatchObject({ policyBindingIssues: [], action: "collect-evidence", cause: "U", treatment: "pillar" });
    gap.path = { kind: "methodology", componentKey: "economic-control:oracle" };
    expect(queueEntry()).toMatchObject({ policyBindingIssues: ["path-kind-not-permitted"], action: "reconcile-policy-binding" });
  });

  it.each(["A", "C", "U"] as const)("classifies nonbinding inventory evidence independently of its numeric score (%s)", (cause) => {
    const { core, asset } = nativeCore(), baseline = evalCore(core);
    const gap = localGap("alpha:inventory-review", "unresolved-control-identity", "control", "control.inventory.review", "bounded-unknown", "deployment-controls", "The complete control inventory is not admitted.", { evidenceRefIds: ["evidence:base"] });
    if (cause !== "U") certifyGap(asset, gap, cause);
    asset.gaps.push(gap);
    asset.controlStatus = reqStatus("control.inventory.review", "bounded-unknown", [gap.gapId], gap.evidenceRefIds);
    const evaluated = evalCore(core);
    expect(evaluated.scoreInput.pillars.control).toMatchObject({
      score: baseline.scoreInput.pillars.control.score, evidenceLevel: cause === "A" ? "strong" : "limited",
      limitedEvidenceCauses: cause === "A" ? [] : [cause], limitingCauseGapIds: cause === "A" ? [] : [gap.gapId],
    });
    expect(evaluated.trace.finalGrade).not.toBe("NR");
  });

  it("rates an USDSM-shaped limited mint review after independent control questions close", () => {
    const { core, asset } = nativeCore();
    asset.dependencies.edges = []; asset.reserveExposures = [];
    const reserveGap = localGap("alpha:reserve-composition", "missing-reserve-composition", "backing", "backing.reserve.review", "bounded-unknown", "reserve-composition", "The issuer does not disclose its reserve composition.");
    certifyGap(asset, reserveGap, "C");
    asset.gaps.push(reserveGap);
    asset.reserveStatus = reqStatus(reserveGap.policyRuleId, "bounded-unknown", [reserveGap.gapId], reserveGap.evidenceRefIds);
    asset.reserveResiduals = [{ residualId: "unidentified", weight: 1, status: asset.reserveStatus }];
    const review = asset.mechanismRiskReview.review!;
    if (review.archetype !== "fiat-cash") throw new Error("Expected fiat fixture");
    for (const key of ["claimAndSegregation", "custodyContinuity", "assuranceAndReconciliation"] as const) {
      const gap = localGap(`alpha:mechanism:${key}`, "bounded-mechanism-review", "backing", "backing.mechanism.review", "bounded-unknown", `mechanism:${key}`, "The reviewed issuer surface does not disclose this backing datum.");
      certifyGap(asset, gap, "C"); asset.gaps.push(gap);
      review[key] = { ...review[key], quality: null, status: reqStatus(gap.policyRuleId, "bounded-unknown", [gap.gapId], gap.evidenceRefIds) };
    }
    const mintGap = localGap("alpha:economic-control:mint", "missing-mint-authority", "control", "control.mint.review", "bounded-unknown", "economic-control:mint", "The aggregate mint review remains unresearched.");
    asset.gaps.push(mintGap);
    asset.economicControlReview.mint.status = reqStatus(mintGap.policyRuleId, "bounded-unknown", [mintGap.gapId]);
    const evaluated = evalCore(core);
    expect(asset.controls.find((c) => c.controlKey === asset.economicControlReview.mint.controlKey)?.status.gapIds).toEqual([]);
    expect(evaluated.scoreInput.pillars.control).toMatchObject({ evidenceLevel: "limited", limitedEvidenceCauses: ["U"], limitingCauseGapIds: [mintGap.gapId] });
    expectReason(evaluated, "control", { code: "unresolved-mint-authority", cause: "U", causeGapIds: [mintGap.gapId] });
    expect(evaluated.scoreInput.pillars.backing.evidenceLevel).toBe("limited");
    expect(evaluated.scoreInput.pillars.exit.evidenceLevel).toBe("adequate");
    expect(evaluated.trace).toMatchObject({ ratingStatus: "rated", finalScore: expect.any(Number), nrReasons: [] });
  });

  it.each(["C", "U"] as const)("joins issuer reconciliation questions only to their exact aggregate factor (%s)", (cause) => {
    const { core, asset } = nativeCore();
    asset.controls.find((c) => c.controlKey === asset.economicControlReview.mint.controlKey)!.authority = { authorityKey: "issuer:backend", model: "issuer-backend", threshold: null };
    asset.economicControlReview.mint.reconciliation = "unknown";
    const gap = localGap("alpha:mint:reconciliation", "missing-mint-authority", "control", "control.reconciliation", "bounded-unknown", "economic-control:mint", "Issuer whole-supply reconciliation is unavailable.");
    if (cause === "C") certifyGap(asset, gap, cause);
    asset.gaps.push(gap);
    asset.economicControlReview.mint.factorStatuses = {
      ...asset.economicControlReview.mint.factorStatuses,
      reconciliation: reqStatus(gap.policyRuleId, "bounded-unknown", [gap.gapId], cause === "C" ? gap.evidenceRefIds : ["evidence:base"]),
    };
    const evaluated = evalCore(core);
    expectReason(evaluated, "control", { code: "mint-control-question", cause, causeGapIds: [gap.gapId] });
    expect(evaluated.scoreInput.pillars.control.limitingCauseGapIds).toContain(gap.gapId);
  });

  it("keeps real bounded exit witnesses without emitting a U physical-redemption profile question", () => {
    const { core, asset } = nativeCore();
    const gap = localGap("alpha:physical-runtime", "missing-same-notional-route", "exit", "exit.runtime.required", "missing", "exit-routes", "The reviewed physical redemption has no admitted execution model.");
    resetExit(asset, [gap], reqStatus("exit.runtime.required", "missing", [gap.gapId], []));
    asset.mechanismExitFacts = [{ factKey: "physical-redemption", disposition: "supported", quality: "limited", evidenceRefIds: ["evidence:base"] }];
    const evaluated = evalCore(core);
    expect(evaluated.exit.score).toBe(unknownQuality("exit", "U", P.policy.semantic));
    expect(evaluated.scoreInput.pillars.exit).toMatchObject({ aggregationDisposition: "included", score: evaluated.exit.score });
    expect(evaluated.scoreInput.pillars.exit.reasons.some((r) => r.path === "exit:mechanism-profile:physical-redemption")).toBe(false);
    expect(evaluated.trace.boundedUncertaintyAttribution).toContainEqual(expect.objectContaining({ cause: "U", code: "missing-same-notional-route", causeGapIds: [gap.gapId] }));
    expect(evaluated.trace.nrReasons.some((r) => r.field === "boundedUncertaintyAttribution")).toBe(false);
    asset.mechanismExitFacts = [{ factKey: "protocol-redemption", disposition: "supported", quality: "limited", evidenceRefIds: ["evidence:base"] }];
    expectReason(evalCore(core), "exit", {
      code: "missing-runtime-route-evidence", path: "exit:mechanism-profile:protocol-redemption", responsibility: "integration-missing",
    });
  });

  it("keeps limitingCauseGapIds and public reasons consistent with limitedEvidenceCauses when an N/A physical-delivery route has factor gaps", () => {
    const redGen = SOURCE_FINGERPRINTS.redemption.generationId, physKey = `redemption:${redGen}:redemption:alpha:offchain-issuer`, usdKey = `redemption:${redGen}:physical-to-usd:alpha`;
    const naCap = createV9FactStatus({
      applicability: { state: "not-applicable", policyRuleId: "v9.exit.physical-delivery-capacity", rationale: "Physical-commodity delivery redeems for metal rather than dollars; same-notional USD exit capacity is not applicable.", gapId: null },
      observationState: "known", evidenceRefIds: ["evidence:base"],
    });
    const mkGap = (gapId: string, reasonCode: "missing-runtime-route-evidence" | "missing-same-notional-route", policyRuleId: string, routeKey: string, message: string, factorKey?: string) =>
      localGap(gapId, reasonCode, "exit", policyRuleId, "missing", "exit-route", message, {
        path: { kind: "optional-exit", routeKey },
        ...(factorKey ? { causeScope: { pillar: "exit", componentKey: "exit-route", factorKey, routeKey, exposureId: null, requiredDatum: factorKey } } : {}),
      });
    const certifyRouteC = (asset: V9AssetFactsV3, gap: V9AssetFactsV3["gaps"][number], routeKey: string, factorKey: string) =>
      resolveCProof(asset, gap, { pillar: "exit", componentKey: "exit-route", factorKey, routeKey, exposureId: null, requiredDatum: factorKey }, {
        id: `cls:${gap.gapId}`, reviewer: "r", url: "https://issuer.example/d", location: "s", excerpt: "Not published.", assertion: "Not disclosed", rationale: "Searched.",
      });
    const mkVal = (basis: "commodity-delivery" | "reviewed-par", refKey: string, unit: number, src: string) => ({
      basis, referenceAssetKey: refKey, unitValueUsd: unit, expectedUnitValueUsd: unit, valueRetentionRatio: 1,
      sourceId: src, sourceGenerationId: `${src}:gen`, observedAtSec: AS_OF_SEC, asOfSec: AS_OF_SEC,
      confidence: "high" as const, freshness: { state: "current" as const, ageSec: 0, maxAgeSec: 86_400 }, evidenceRefIds: ["evidence:base"],
    });
    const mkRoute = (
      routeKey: string, routeId: string, status: V9AssetFactsV3["exitRoutes"][number]["status"],
      factorStatuses: V9AssetFactsV3["exitRoutes"][number]["factorStatuses"], output: V9AssetFactsV3["exitRoutes"][number]["output"],
    ): V9AssetFactsV3["exitRoutes"][number] => ({
      routeKey, routeId, lane: "redemption", sourceGenerationId: redGen, routeFamily: "eventual-redemption",
      holderAccess: "institutional-eligible", executionModel: "discretionary", executionCertainty: "conditional",
      modelConfidence: "low", observationConfidence: "low", capacityEvidenceTier: "documented", observationHistory: null,
      evidenceKind: "documented-terms", coverageClass: "diagnostic", capacityScoringHorizon: "eventual",
      settlementModel: "bounded-delay", settlementSlaSec: null, queueDepthUsd: null, dailyLimitUsd: null, minRedeemUsd: null,
      settlementEvidenceRefIds: ["evidence:base"], physicalResourceKeys: ["issuer:alpha"],
      status, factorStatuses, scoreEligible: false, request: null, capacityCurve: [], output,
      failureDomains: [{ kind: "redemption-rail", key: "alpha" }],
    });
    const physOut: V9AssetFactsV3["exitRoutes"][number]["output"] = { status: knownStatus(), kind: "physical-commodity-delivery", sameNotionalEligible: false, assetKeys: ["commodity:xau"], basketWeights: [], valuation: mkVal("commodity-delivery", "commodity:xau", 2_500, "commodity-ref") };
    const usdOut: V9AssetFactsV3["exitRoutes"][number]["output"] = { status: knownStatus(), kind: "fiat", assetKeys: ["fiat:USD"], basketWeights: [], valuation: mkVal("reviewed-par", "fiat:USD", 1, "fiat-ref") };
    const RULE_SN = "v9.exit.same-notional-route", RULE_RF = "v9.exit.route-factors", ms = (rule: string, id: string) => reqStatus(rule, "missing", [id]);
    const xgz = nativeCore(), physSettleGap = mkGap("alpha:gap:exit-route:phys:settlement", "missing-same-notional-route", RULE_RF, physKey, "Physical settlement undisclosed.");
    certifyRouteC(xgz.asset, physSettleGap, physKey, "settlement");
    const xgzRoute = mkRoute(physKey, "redemption:alpha:offchain-issuer", naCap, { capacity: naCap, settlement: ms(RULE_RF, physSettleGap.gapId) }, physOut);
    resetExit(xgz.asset, [physSettleGap], knownStatus(), [xgzRoute]);
    expect(V9AssetFactsV3Schema.safeParse(xgz.asset).success).toBe(true);
    for (const bad of [
      { ...xgzRoute, output: usdOut }, { ...xgzRoute, scoreEligible: true }, { ...xgzRoute, coverageClass: "exact-lower-bound" as const },
      { ...xgzRoute, factorStatuses: { ...xgzRoute.factorStatuses, capacity: createV9FactStatus({ applicability: { state: "not-applicable", policyRuleId: "v9.other", rationale: "other", gapId: null }, observationState: "known", evidenceRefIds: ["evidence:base"] }) } },
    ]) expect(V9AssetFactsV3Schema.safeParse({ ...xgz.asset, exitRoutes: [bad] }).success).toBe(false);
    const xgzExit = evalCore(xgz.core).scoreInput.pillars.exit;
    expect(xgzExit).toMatchObject({ score: unknownQuality("exit", "U", P.policy.semantic), limitedEvidenceCauses: ["U"], limitingCauseGapIds: [], causeGapIds: [] });
    expect(xgzExit.reasons.some((r) => r.cause === "C")).toBe(false);

    const kag = nativeCore();
    const physCostU = mkGap("alpha:gap:exit-route:phys:cost", "missing-same-notional-route", RULE_RF, physKey, "Physical cost unresearched.", "cost");
    const usdSettleC = mkGap("alpha:gap:exit-route:usd:settlement", "missing-same-notional-route", RULE_RF, usdKey, "USD settlement undisclosed.");
    const usdCapC = mkGap("alpha:gap:route:usd:capacity", "missing-runtime-route-evidence", RULE_SN, usdKey, "USD capacity undisclosed.");
    certifyRouteC(kag.asset, usdSettleC, usdKey, "settlement");
    certifyRouteC(kag.asset, usdCapC, usdKey, "capacity");
    resetExit(kag.asset, [physCostU, usdSettleC, usdCapC], ms(RULE_SN, usdCapC.gapId), [
      mkRoute(physKey, "redemption:alpha:offchain-issuer", naCap, { capacity: naCap, cost: ms(RULE_RF, physCostU.gapId) }, physOut),
      mkRoute(usdKey, "physical-to-usd:alpha", ms(RULE_SN, usdCapC.gapId), { capacity: ms(RULE_SN, usdCapC.gapId), settlement: ms(RULE_RF, usdSettleC.gapId) }, usdOut),
    ]);
    const kagExit = evalCore(kag.core).scoreInput.pillars.exit;
    expect(kagExit.limitedEvidenceCauses).toEqual(["C"]);
    expect(kagExit.limitingCauseGapIds).toContain(usdSettleC.gapId);
    expect(kagExit.limitingCauseGapIds).not.toContain(physCostU.gapId);
    expect(kagExit.causeGapIds).not.toContain(physCostU.gapId);
    expect(kagExit.reasons.some((r) => r.causeGapIds?.includes(physCostU.gapId))).toBe(false);
    const gapCauseById = new Map(kag.asset.gaps.map((g) => [g.gapId, g.causeProof.cause]));
    for (const id of kagExit.limitingCauseGapIds ?? []) expect(kagExit.limitedEvidenceCauses).toContain(gapCauseById.get(id));
  });

  it("keeps a missing runtime-route subject unavailable without borrowing another surface", () => {
    const { core, asset } = nativeCore();
    const gap = localGap("alpha:runtime-inventory", "missing-runtime-route-evidence", "exit", "exit.runtime.required", "missing", "exit-routes", "Runtime routes are not admitted.");
    const decoy = localGap("alpha:unrelated-runtime", "missing-runtime-route-evidence", "exit", "exit.unrelated.required", "missing", "unrelated-exit-factor", "An unrelated Exit datum is missing.");
    resetExit(asset, [gap, decoy], reqStatus("exit.runtime.required", "missing", [gap.gapId, decoy.gapId], []));
    const evaluated = evalCore(core);
    expect(evaluated.scoreInput.pillars.exit).toMatchObject({ score: null, evidenceLevel: "insufficient", aggregationDisposition: "unavailable", limitedEvidenceCauses: [], limitingCauseGapIds: [] });
    expect(evaluated.trace.includedPillars).not.toContain("exit");
    expect(evaluated.trace.boundedUncertaintyAttribution.flatMap((r) => r.causeGapIds ?? [])).not.toContain(decoy.gapId);
  });

  it.each([
    { label: "in-range", cashWeights: [0.5, 0.1, 0.013], betaWeight: 0.118, remainderWeight: 0.269, clamped: false },
    { label: "floating-point tail", cashWeights: [0.7020000000000001, 0.17600000000000002, 0.004], betaWeight: 0.11800000000000001, remainderWeight: 0, clamped: true },
  ])("preserves the backing structural percentage contract for $label shares", ({ cashWeights, betaWeight, remainderWeight, clamped }) => {
    const input = coreFixture(), alpha = factsAt(input);
    const [cash, beta] = alpha.reserveExposures as [V9AssetFactsV2["reserveExposures"][number], V9AssetFactsV2["reserveExposures"][number]];
    const sharedIssuer = [{ kind: "reserve-issuer" as const, key: "issuer:shared" }];
    alpha.reserveExposures = [
      { ...cash, exposureKey: "exposure:base", weight: cashWeights[0]!, failureDomains: sharedIssuer },
      { ...cash, exposureKey: "exposure:avalanche", weight: cashWeights[1]!, failureDomains: sharedIssuer },
      { ...beta, weight: betaWeight, failureDomains: sharedIssuer },
      { ...cash, exposureKey: "exposure:katana", weight: cashWeights[2]!, failureDomains: sharedIssuer },
      ...(remainderWeight > 0 ? [{ ...cash, exposureKey: "exposure:remainder", weight: remainderWeight }] : []),
    ];
    alpha.dependencies.mappedLiveReserveWeight = betaWeight;
    alpha.dependencies.edges = alpha.dependencies.edges.map((e) => (e.dependencyType === "collateral" ? { ...e, weight: betaWeight } : e));
    const factSet = compileNativeV3FactSet(input);
    withBackingSpies(
      clamped ? (res) => ({
        ...res,
        structuralReasons: res.structuralReasons.map((r) => (r.pathKey === "common-mode:reserve-issuer:issuer:shared" ? { ...r, materialShare: 1.0000000000308 } : r)),
      }) : null,
      (warn) => {
        const evaluated = assetById(evaluateV9FactSet(factSet, P), "alpha");
        const reason = evaluated.backing.structuralReasons.find((i) => i.pathKey === "common-mode:reserve-issuer:issuer:shared")!;
        const signal = evaluated.scoreInput.pillars.backing.structuralSignals.find((i) => i.failureDomainKeys?.includes("reserve-issuer:issuer:shared"));
        if (clamped) {
          expect(reason.materialShare).toBeGreaterThan(1);
          expect(signal?.materialSharePct).toBe(100);
          expect(warn).toHaveBeenCalledWith("safety_score_v9_structural_signal_percentage_clamped", {
            assetId: "alpha", fieldPath: "structuralSignals[*].materialSharePct", rawValue: reason.materialShare! * 100, arithmetic: `${reason.materialShare} * 100`,
          });
        } else {
          expect(reason.materialShare).toBeCloseTo(0.731);
          expect(signal?.materialSharePct).toBe(reason.materialShare! * 100);
          expect(warn).not.toHaveBeenCalledWith("safety_score_v9_structural_signal_percentage_clamped", expect.anything());
        }
      },
    );
  });

  it.each([-0.01, 1.01])("rejects an out-of-range backing structural share (%s) at the asset quarantine boundary", (materialShare) => {
    const factSet = compileNativeV3FactSet(coreFixture());
    withBackingSpies(
      (res, pol) => ({
        ...res,
        structuralReasons: [...res.structuralReasons, {
          kind: "unsafe-backing", severity: "high", responsibility: "measured-adverse", pathKey: "fixture:out-of-range",
          materialShare, ceiling: pol.policy.semantic.backing.structural.unsafeExposureQuality, evidenceRefIds: [], failureDomains: [],
        }],
      }),
      (warn) => {
        expect(() => evaluateV9FactSet(factSet, P)).toThrowError(/asset alpha evaluation failed at structuralSignals\[\d+\]\.materialSharePct/);
        expect(warn).not.toHaveBeenCalledWith("safety_score_v9_structural_signal_percentage_clamped", expect.anything());
      },
    );
  });

  it("transports a technical serial parent gap without manufacturing NR or parent quality", () => {
    const { core, asset: parent } = nativeCore("beta"), child = core.assets.find((a) => a.assetId === "gamma")!;
    const baselineControl = evalCore(core, child.assetId).trace.diagnosticPillarScores.control;
    const backingGap = localGap("beta:backing-reader", "missing-pillar-evidence", "backing", "backing.mechanism.required", "missing", "mechanism-review", "Captured backing reader failure.");
    const exitGap = localGap("beta:exit-reader", "missing-runtime-route-evidence", "exit", "exit.routes.review", "missing", "exit-routes", "Captured route reader failure.");
    certifyGap(parent, backingGap, "A"); certifyGap(parent, exitGap, "A");
    parent.gaps.push(backingGap, exitGap);
    parent.mechanismRiskReview = { status: reqStatus("backing.mechanism.required", "missing", [backingGap.gapId], []), review: null };
    parent.exitStatus = reqStatus("exit.routes.review", "missing", [exitGap.gapId], []);
    Object.assign(child.dependencies, {
      source: "manual", baseSource: "manual", status: knownStatus("evidence:base", "dependencies.parent"),
      edges: [{ edgeKey: canonicalV9DependencyEdgeKey("mechanism", parent.assetId, "serial-claim"), upstreamAssetId: parent.assetId, dependencyType: "mechanism", economicRole: "serial-claim", pathKind: "serial-dependency", weight: 1, evidenceRefIds: ["evidence:base"], failureDomains: [] }],
    });
    const result = evalCoreAll(core);
    for (const id of ["beta", "gamma"]) {
      const evaluated = assetById(result, id);
      expect(evaluated.trace).toMatchObject({ ratingStatus: "pipeline-gap", finalScore: null, finalGrade: null, aggregation: null, limitedEvidenceCauses: [] });
      expect(evaluated.trace.partialEvidence).toMatchObject({ causes: ["A"], excludedPillars: ["backing", "exit"] });
      expect(evaluated.trace.nrReasons.every((r) => r.code !== "missing-parent-score")).toBe(true);
    }
    const childResult = assetById(result, child.assetId);
    expect(childResult.scoreInput.parent).toMatchObject({ score: null, ratingStatus: "pipeline-gap" });
    expect(childResult.dependencyInputs.serial[0]).toMatchObject({ score: null, blocked: false, ratingStatus: "pipeline-gap", causeGapIds: expect.arrayContaining([backingGap.gapId, exitGap.gapId]) });
    expect(childResult.trace.diagnosticPillarScores.control).toBe(baselineControl);
  });

  it("bounds unproven serial-parent uncertainty without pipeline relief or direct missing-parent NR", () => {
    const input = coreFixture(), parent = input.assets.find((a) => a.assetId === "gamma")! as unknown as V9AssetFactsV2, grandparent = minimalAsset("delta");
    unresolvedArchetype(parent, "gamma:gap:missing-archetype");
    parent.dependencies = manualSerialDeps("delta", [{ kind: "mint-control", key: "mechanism:delta" }]);
    unresolvedArchetype(grandparent as unknown as V9AssetFactsV2, "delta:gap:missing-archetype");
    input.assets.push(grandparent); input.activeAssetIds.push("delta");
    const child = evalInputAsset(input, "alpha");
    expect(child.scoreInput.parent.score).not.toBe(100);
    expect(child.trace.ratingStatus).not.toBe("pipeline-gap");
    expect(child.trace.partialEvidence).toBeNull();
    expect(child.trace.nrReasons.every((r) => r.code !== "missing-parent-score")).toBe(true);
  });

  it.each(["C", "U"] as const)("links opaque oracle topology to its scoped tier gap (%s)", (cause) => {
    const { core, asset } = nativeCore();
    const gap = localGap("alpha:gap:economic-control:oracle::tier", "missing-oracle-profile", "control", "control.oracle.tier", "bounded-unknown", "economic-control:oracle", "The reviewed inventory does not establish oracle tier.", { evidenceRefIds: ["evidence:base"] });
    if (cause === "C") certifyGap(asset, gap, cause);
    asset.gaps.push(gap);
    asset.economicControlReview.oracle = {
      status: knownStatus("evidence:base", "control.oracle.review"), tier: "opaque-or-unknown", liquidationBranchesApplicable: false, branches: [],
      factorStatuses: { tier: reqStatus("control.oracle.tier", "bounded-unknown", [gap.gapId], gap.evidenceRefIds) },
    };
    const evaluated = evalCore(core);
    expect(evaluated.control.components.find((c) => c.kind === "oracle")).toMatchObject({ score: unknownQuality("control", cause, P.policy.semantic), cause, causeGapIds: [gap.gapId] });
    expectReason(evaluated, "control", { code: "oracle-topology-undisclosed", cause, causeGapIds: [gap.gapId], responsibility: cause === "C" ? "issuer-undisclosed" : "unresearched" });
    expect(evaluated.trace.boundedUncertaintyAttribution).toContainEqual(expect.objectContaining({ code: "oracle-topology-undisclosed", cause, causeGapIds: [gap.gapId] }));
    expect(evaluated.trace.nrReasons.some((r) => r.field === "boundedUncertaintyAttribution")).toBe(false);
    gap.reasonCode = "oracle-topology-undisclosed";
    const alreadyLinked = evalCore(core);
    expect([alreadyLinked.control.score, alreadyLinked.trace.finalScore, alreadyLinked.trace.finalGrade, alreadyLinked.trace.boundedUncertaintyAttribution])
      .toEqual([evaluated.control.score, evaluated.trace.finalScore, evaluated.trace.finalGrade, evaluated.trace.boundedUncertaintyAttribution]);
  });

  it("attributes a derived oracle reason to the exact reviewed disclosure gap", () => {
    const { core, asset: alpha } = nativeCore();
    const gap = localGap("alpha:gap:economic-control:oracle", "missing-oracle-profile", "control", "control.oracle.review", "bounded-unknown", "economic-control:oracle", "The issuer review does not disclose a complete oracle profile.", { evidenceRefIds: ["evidence:base"], responsibility: "issuer-undisclosed" });
    certifyGap(alpha, gap, "C"); alpha.gaps.push(gap);
    alpha.economicControlReview.oracle = {
      status: reqStatus("control.oracle.review", "bounded-unknown", [gap.gapId]), tier: null,
      factorStatuses: { tier: reqStatus("control.oracle.review", "bounded-unknown", [gap.gapId], gap.evidenceRefIds) }, branches: [],
    };
    const reasons = evalCore(core).scoreInput.pillars.control.reasons;
    expect(reasons).toContainEqual(expect.objectContaining({ code: "incomplete-oracle-liquidation-branch", path: "control:oracle:cause:alpha%3Agap%3Aeconomic-control%3Aoracle", responsibility: "issuer-undisclosed" }));
    expect(reasons.some((r) => r.code === "incomplete-oracle-liquidation-branch" && r.responsibility === "integration-missing")).toBe(false);
  });

  it("scopes a control-specific reason before considering aggregate control gaps", () => {
    const { core, asset: alpha } = nativeCore(), admin = alpha.controls.find((c) => c.controlKey === "control:admin")!;
    admin.controlKind = "governance";
    const controlGap = localGap("alpha:gap:deployment-control:admin", "unresolved-control-identity", "control", "control.deployment.review", "bounded-unknown", "control:control:admin", "The issuer has not disclosed the admin control semantics.", { evidenceRefIds: ["evidence:base"], responsibility: "issuer-undisclosed" });
    const aggregateGap = localGap("alpha:gap:deployment-controls", "unresolved-control-identity", "control", "control.inventory.review", "bounded-unknown", "deployment-controls", "The producer cannot reconcile the aggregate control inventory.", { evidenceRefIds: ["evidence:base"], responsibility: "producer-failed" });
    certifyGap(alpha, controlGap, "C"); certifyGap(alpha, aggregateGap, "A");
    alpha.gaps.push(controlGap, aggregateGap);
    admin.status = reqStatus("control.deployment.review", "bounded-unknown", [controlGap.gapId]);
    alpha.controlStatus = reqStatus("control.inventory.review", "bounded-unknown", [aggregateGap.gapId]);
    const specific = evalCore(core).scoreInput.pillars.control.reasons.filter((r) => r.code === "unresolved-control-identity" && r.path === "control:control:control:admin:cause:alpha%3Agap%3Adeployment-control%3Aadmin");
    expect(specific).toHaveLength(1);
    expect(specific[0]!.responsibility).toBe("issuer-undisclosed");
  });

  it("keeps mixed upstream backing owners on distinct causal score paths", () => {
    const { core, asset: beta } = nativeCore("beta");
    const issuerGap = localGap("beta:gap:mechanism-archetype:z-issuer", "missing-archetype", "backing", "backing.archetype.review", "missing", "mechanism-archetype:issuer", "The issuer has not disclosed the mechanism archetype.", { evidenceRefIds: ["evidence:base"], responsibility: "issuer-undisclosed" });
    const producerGap = localGap("beta:gap:mechanism-archetype:a-producer", "missing-archetype", "backing", "backing.archetype.review", "missing", "mechanism-archetype:producer", "The current producer capture cannot resolve the mechanism archetype.", { evidenceRefIds: ["evidence:base"], responsibility: "producer-failed" });
    certifyGap(beta, issuerGap, "C"); certifyGap(beta, producerGap, "A");
    beta.archetype = "unresolved"; beta.gaps = [issuerGap, producerGap];
    beta.mechanismRiskReview = { status: reqStatus("backing.archetype.review", "missing", [issuerGap.gapId, producerGap.gapId]), review: null };
    const singleRootCore = structuredClone(core), singleRootBeta = singleRootCore.assets.find((a) => a.assetId === "beta")!;
    singleRootBeta.gaps = [issuerGap];
    singleRootBeta.evidence = singleRootBeta.evidence.filter((r) => !producerGap.evidenceRefIds.includes(r.evidenceId));
    singleRootBeta.mechanismRiskReview.status = reqStatus("backing.archetype.review", "missing", [issuerGap.gapId]);
    const singleEval = evalCoreAll(singleRootCore), mixedEval = evalCoreAll(core);
    const findIssuerReason = (res: EvalResult, id: string, code?: string) =>
      assetById(res, id).scoreInput.pillars.backing.reasons.find((r) => r.responsibility === "issuer-undisclosed" && (!code || r.code === code));
    for (const reason of [findIssuerReason(singleEval, "alpha"), findIssuerReason(mixedEval, "alpha"), findIssuerReason(singleEval, "beta", "missing-archetype"), findIssuerReason(mixedEval, "beta", "missing-archetype")]) {
      expect(reason).toMatchObject({ cause: "C", responsibility: "issuer-undisclosed" });
      expect(reason?.causeGapIds).toContain(issuerGap.gapId);
    }
    const child = assetById(mixedEval, "alpha");
    expect(child.scoreInput.pillars.backing.limitedEvidenceCauses).toContain("C");
    expect(child.scoreInput.pillars.backing.score).toBe(assetById(singleEval, "alpha").scoreInput.pillars.backing.score);
    expect(child.trace.partialEvidence?.causes).toContain("A");
    expect(child.trace.partialEvidence?.causeGapIds).toContain(producerGap.gapId);
  });

  it("inherits admitted parent claims monotonically but prices parent-denominated strategies independently", () => {
    const run = (quality: "adequate" | "strong", parentWeight = 1, assetClass: "stablecoin" | "protocol-position" = "stablecoin") => {
      const input = coreFixture();
      const child = factsAt(input, 1);
      const parent = factsAt(input, 2);
      child.assetId = "child";
      parent.assetId = "parent";
      child.variantKind = "savings-passthrough";
      child.reserveStatus = knownStatus("evidence:base", "backing.wrapper-live-parent");
      child.reserveExposures = [{
        exposureKey: "exposure:parent", classificationKey: "stablecoin:parent",
        sourceGenerationId: SOURCE_FINGERPRINTS.liveReserves.generationId, provenance: "live",
        status: knownStatus("evidence:base", "backing.wrapper-live-parent"), name: "Parent stablecoin",
        weight: parentWeight, trackedAssetId: "parent", assetClass, issuerOrObligorKey: "asset:parent",
        riskFactors: ["counterparty"], liquidityHorizon: "immediate", maturityDaysMax: null,
        failureDomains: [{ kind: "reserve-issuer", key: "asset:parent" }],
      }];
      child.dependencies = {
        status: knownStatus("evidence:base", "dependencies.wrapper-parent"),
        sourceGenerationId: SOURCE_FINGERPRINTS.liveReserves.generationId, source: "variant", baseSource: "live-reserve",
        dependencyFromLive: true, mappedLiveReserveWeight: parentWeight, fallbackReason: null,
        edges: [{
          edgeKey: canonicalV9DependencyEdgeKey("wrapper", "parent"), upstreamAssetId: "parent",
          dependencyType: "wrapper", pathKind: "serial-dependency", weight: 1, economicRole: "serial-claim",
          evidenceRefIds: ["evidence:base"], failureDomains: [{ kind: "mint-control", key: "asset:parent" }],
        }],
        diagnostics: { graphState: "valid", issueCodes: [], sccMemberAssetIds: [] },
      };
      const parentReview = parent.mechanismRiskReview.review;
      if (!parentReview || parentReview.archetype !== "algorithmic") throw new Error("Expected algorithmic parent fixture");
      for (const comp of [parentReview.contractionCapacity, parentReview.confidenceAndIncentives, parentReview.oracleAndControlAssumptions, parentReview.emergencyRecovery, parentReview.lossRecovery]) {
        comp.quality = quality;
      }
      input.activeAssetIds = ["child", "parent"];
      input.assets = [child as never, parent as never];
      const evaluated = evalInput(input);
      return { child: assetById(evaluated, "child"), parent: assetById(evaluated, "parent") };
    };

    const adequate = run("adequate");
    const strong = run("strong");
    const belowThreshold = run("strong", 0.98);
    const strategy = run("strong", 1, "protocol-position");
    for (const res of [adequate, strong]) {
      expect(res.child.backing.score).toBeCloseTo(res.parent.backing.score!, 12);
      expect(res.child.backing.contributions).toContainEqual(expect.objectContaining({ componentKey: "reserve:inherited-backing:parent", observationState: "known", provenance: "live" }));
      expect(res.child.backing.contributions.some((e) => e.source === "mechanism")).toBe(false);
      expect(res.child.trace.finalScore).toBeLessThanOrEqual(res.parent.trace.finalScore!);
    }
    expect(strong.child.backing.score!).toBeGreaterThan(adequate.child.backing.score!);
    for (const res of [belowThreshold, strategy]) {
      expect(res.child.backing.contributions.some((e) => e.componentKey.startsWith("reserve:inherited-backing:"))).toBe(false);
      expect(res.child.backing.contributions.some((e) => e.source === "mechanism")).toBe(true);
    }
    expect(strategy.child.backing.score!).toBeLessThan(strategy.parent.backing.score!);
  });

  it("deduplicates transitive physical-resource overlap in the capacity resolver", () => {
    const alpha = factsAt(coreFixture());
    const projected = projectV9ExitEvaluationRoute(alpha.exitRoutes.find((r) => r.routeId === "amm-main")!);
    const mk = (routeKey: string, executableUsd: number, physicalResourceKeys: string[]) => ({
      ...projected, routeKey, physicalResourceKeys,
      capacityCurve: projected.capacityCurve.map((p) => {
        const exec = Math.min(executableUsd, p.requestedNotionalUsd);
        return { ...p, executableUsd: exec, completionRatio: exec / p.requestedNotionalUsd };
      }),
    });
    expect(resolveV9DistinctExitCapacity(
      [mk("route:a", 20_000, ["resource:a"]), mk("route:b", 30_000, ["resource:a", "resource:b"]), mk("route:c", 40_000, ["resource:b"])],
      { requestedNotionalUsd: 1_000_000, maxCostBps: 200, comparisonWindowSec: 300, rawSupplyRequestUsd: 1_000_000 }, P,
    ).valuedExecutableUsd).toBe(40_000);
  });

  it("keeps subthreshold DEX capacity low in common-mode materiality", () => {
    const { input, assets } = commonDomainFixture();
    for (const asset of assets) {
      const primary = routeById(asset, "amm-main");
      primary.capacityCurve = primary.capacityCurve.map((p) => ({ ...p, executableUsd: 30_000, completionRatio: 30_000 / p.requestedNotionalUsd }));
    }
    const evaluated = evalInput(input);
    for (const id of ["alpha", "delta"]) expect(depSignal(evaluated, id, "dex-protocol:dex:fixture")).toMatchObject({ kind: "critical-dependency", severity: "low" });
  });

  it("qualifies DEX common-mode groups with score-bearing routes only", () => {
    const run = (alphaEligible: boolean, deltaEligible: boolean) => {
      const { input, assets: [alpha, delta] } = commonDomainFixture();
      for (const [asset, eligible] of [[alpha!, alphaEligible], [delta!, deltaEligible]] as const) {
        if (!eligible) Object.assign(routeById(asset, "amm-main"), { coverageClass: "diagnostic", scoreEligible: false });
      }
      return evalInput(input);
    };
    for (const evaluated of [run(false, false), run(true, false)]) {
      expect(depSignal(evaluated, "alpha", "dex-protocol:dex:fixture")).toBeUndefined();
      expect(depSignal(evaluated, "delta", "dex-protocol:dex:fixture")).toBeUndefined();
    }
    const twoEligible = run(true, true);
    for (const id of ["alpha", "delta"]) expect(depSignal(twoEligible, id, "dex-protocol:dex:fixture")).toMatchObject({ severity: "high", responsibility: "measured-adverse" });
  });

  it("joins dependency-owned mint-control groups through asset issuer identity", () => {
    const run = (betaIssuer: string | null, gammaIssuer: string | null) => {
      const input = coreFixture();
      for (const [asset, issuer] of [[factsAt(input, 1), betaIssuer], [factsAt(input, 2), gammaIssuer]] as const) {
        asset.assetIssuerKey = issuer;
        asset.dependencies = manualSerialDeps("alpha", [{ kind: "mint-control", key: "shared:dependency-minter" }]);
      }
      return evalInput(input);
    };
    const same = run("issuer:shared", "issuer:shared");
    const cross = run("issuer:shared", "issuer:other");
    const unresolved = run("issuer:shared", null);
    for (const id of ["beta", "gamma"]) {
      expect(depSignal(same, id, "mint-control:shared:dependency-minter")).toMatchObject({ severity: "low" });
      expect(depSignal(cross, id, "mint-control:shared:dependency-minter")).toMatchObject({ severity: "high", responsibility: "measured-adverse" });
      expect(depSignal(unresolved, id, "mint-control:shared:dependency-minter")).toMatchObject({ severity: "high", responsibility: "integration-missing" });
    }
  });

  it("keeps merged and disjoint split mint-controller domains score-neutral while the diagnostic signal rekeys", () => {
    const run = (mintKey: (assetId: string) => string) => {
      const input = coreFixture();
      const beta = factsAt(input, 1);
      const gamma = factsAt(input, 2);
      const delta = { ...structuredClone(beta), assetId: "delta" };
      const epsilon = { ...structuredClone(beta), assetId: "epsilon" };
      input.activeAssetIds.push("delta", "epsilon");
      input.assets.push(delta as never, epsilon as never);
      for (const asset of [beta, gamma, delta, epsilon]) {
        asset.assetIssuerKey = "issuer:circle";
        asset.dependencies = manualSerialDeps("alpha", [{ kind: "mint-control", key: mintKey(asset.assetId) }]);
      }
      return evalInput(input);
    };
    const mintSignal = (evaluated: EvalResult, id: string) =>
      assetById(evaluated, id).scoreInput.dependencyStructuralSignals.find((c) => c.failureDomainKeys.some((k) => k.startsWith("mint-control:")));

    const merged = run(() => "shared:mint");
    const split = run((id) => (id === "beta" || id === "gamma" ? "shared:mint-a" : "shared:mint-b"));
    for (const id of ["beta", "gamma", "delta", "epsilon"]) {
      const mergedSig = mintSignal(merged, id);
      const splitSig = mintSignal(split, id);
      const expectedKey = id === "beta" || id === "gamma" ? "mint-control:shared:mint-a" : "mint-control:shared:mint-b";
      expect(mergedSig).toMatchObject({ severity: "low", failureDomainKeys: ["mint-control:shared:mint"] });
      expect(mergedSig?.reason).toContain("same-issuer controller, diagnostic only");
      expect(splitSig).toMatchObject({ severity: "low", failureDomainKeys: [expectedKey] });
      expect(splitSig?.reason).toContain("same-issuer controller, diagnostic only");
      expect(splitSig?.failureDomainKeys).not.toContain("mint-control:shared:mint");
      expect([assetById(merged, id).trace.finalScore, assetById(merged, id).trace.caps, assetById(merged, id).trace.bindingCap])
        .toEqual([assetById(split, id).trace.finalScore, assetById(split, id).trace.caps, assetById(split, id).trace.bindingCap]);
    }
  });

  it("locates a shared local upgrade authority on its own measured deployment", () => {
    const { input, assets } = commonDomainFixture();
    for (const asset of assets) {
      asset.assetIssuerKey = `issuer:${asset.assetId}`;
      asset.dependencies.edges = asset.dependencies.edges.filter(edge => edge.pathKind !== "serial-dependency");
      const root = asset.controls.find(c => c.controlKey === "control:admin")!;
      asset.controls.push({
        ...root, controlKey: "control:local", deploymentKey: "ethereum:local", scope: "deployment",
        economicLossScope: "deployment", materialSupplyShare: 0.6, claimImpairment: "unbounded",
        failureDomains: [{ kind: "upgrade-control", key: "local-platform" }],
      });
      asset.supply.chainDistribution!.chains = [{ chainId: "ethereum", supplyShare: 1, supplyUsd: 10_000_000 }];
      setBridgeSupply(asset, [bridgeSupplyRow("ethereum:local", 0.6), bridgeSupplyRow("ethereum:other", 0.4)]);
    }
    expect(depSignal(evalInput(input), "alpha", "upgrade-control:local-platform")).toMatchObject({
      economicLossScope: "deployment", materialSharePct: 60, holdingSlices: [{ key: "ethereum:local", share: 0.6 }],
    });
  });

  it("keeps a shared upgrade-control ceiling adverse when one member is bounded-unknown", () => {
    const run = (boundedUnknownAssetId: string | null, controllerAssetId?: string) => {
      const input = coreFixture();
      const assets = input.assets as unknown as V9AssetFactsV2[];
      const controlTemplate = structuredClone(assets[0]!.controls.find((c) => c.controlKey === "control:admin")!);
      const sharedDomain = { kind: "upgrade-control" as const, key: "platform:fixture" };
      for (const asset of assets) {
        asset.assetIssuerKey = `issuer:${asset.assetId}`;
        const controlKey = `control:shared-upgrade:${asset.assetId}`;
        const deploymentKey = `deployment:${asset.assetId}`;
        const isBounded = asset.assetId === boundedUnknownAssetId;
        const boundedGapId = `${asset.assetId}:gap:shared-upgrade-bounded`;
        const status = isBounded ? reqStatus("control.upgrade.shared", "bounded-unknown", [boundedGapId]) : knownStatus("evidence:base", "control.upgrade.shared");
        if (isBounded) {
          asset.gaps.push(localGap(boundedGapId, "unknown-upgrade-authority", "control", "control.upgrade.shared", "bounded-unknown", controlKey,
            "The shared upgrade authority was re-verified, but its custody is not established.", {
              path: { kind: "deployment-control", deploymentKey, controlKey }, evidenceRefIds: ["evidence:base"],
            }));
        }
        asset.controls.push({
          ...controlTemplate, controlKey, deploymentKey, status, failureDomains: [sharedDomain],
          ...(controllerAssetId ? { controllerAssetId } : {}),
          ...(isBounded ? {
            authority: { authorityKey: `programdata:${asset.assetId}`, model: "unknown" as const, threshold: null },
            capSemantics: { kind: "unknown" as const, bound: null }, claimImpairment: "unknown" as const,
            economicLossScope: "unknown" as const, keyCustody: "unknown" as const, modulesOrGuards: "unknown" as const,
          } : {}),
        });
        if (asset.assetId !== "alpha") asset.controlStatus = status;
      }
      return evalInput(input);
    };

    const attributed = run(null, "alpha");
    expect(["alpha", "beta"].map((id) => depSignal(attributed, id, "upgrade-control:platform:fixture")?.severity)).toEqual(["low", "high"]);

    const allKnown = run(null);
    const degraded = run("gamma");
    for (const id of ["alpha", "beta"]) {
      const sig = depSignal(degraded, id, "upgrade-control:platform:fixture");
      expect(sig).toMatchObject({ severity: "high", responsibility: "measured-adverse", evidenceConfidence: "high" });
      expect(sig?.reason).toContain("remain");
      expect(sig?.reason).toContain("unresolved");
      expect(assetById(degraded, id).trace.caps).not.toContainEqual(expect.objectContaining({ kind: "signal:critical-dependency:high" }));
      expect(assetById(degraded, id).trace.finalScore).toBeLessThanOrEqual(assetById(allKnown, id).trace.finalScore!);
    }
    expect(depSignal(degraded, "gamma", "upgrade-control:platform:fixture")).toMatchObject({ severity: "high", responsibility: "measured-adverse", evidenceConfidence: "low" });
    expect(assetById(degraded, "gamma").trace.finalScore).toBeLessThanOrEqual(assetById(allKnown, "gamma").trace.finalScore!);
  });

  it("derives bridge share bounds through reviewed control and deployment joins", () => {
    type BridgeJoinVariant =
      | "known" | "aggregate-mismatch" | "contradictory-share" | "missing-capability" | "null-control-share"
      | "same-domain-epsilon-no-row" | "same-domain-invalid" | "same-domain-null-no-row" | "same-domain-zero-no-row"
      | "separate-domain-unjoined" | "supply-mismatch" | "stale-control" | "stale-review" | "unmatched" | "wrong-kind";
    const evalSignals = (targetShare: number, variant: BridgeJoinVariant = "known") => {
      const { input, assets } = commonDomainFixture();
      for (const asset of assets) {
        const targetDomain = { kind: "bridge-route" as const, key: "protocol:fixture-bridge" };
        const nativeDomain = { kind: "bridge-route" as const, key: variant === "separate-domain-unjoined" ? "bridge:native" : `native:${asset.assetId}` };
        const targetControl: V9AssetFactsV2["controls"][number] = {
          ...bridgeControl(asset, "target", targetShare, targetDomain.key),
          controlKind: variant === "wrong-kind" ? "mint" : "bridge",
          capabilities: variant === "missing-capability" ? [] : ["bridge-mint"],
          materialSupplyShare: variant === "null-control-share" ? null : variant === "contradictory-share" ? 1 : targetShare,
        };
        const nativeControl = bridgeControl(asset, "native", 1 - targetShare, nativeDomain.key);
        const sameDomainMissingRow = ["same-domain-epsilon-no-row", "same-domain-invalid", "same-domain-null-no-row", "same-domain-zero-no-row"].includes(variant);
        const invalidSame = sameDomainMissingRow
          ? bridgeControl(asset, "invalid", variant === "same-domain-zero-no-row" ? 0 : variant === "same-domain-null-no-row" ? null : variant === "same-domain-epsilon-no-row" ? Number.EPSILON : targetShare, targetDomain.key)
          : null;
        if (variant === "stale-control") {
          targetControl.status = staleBridgeStatus(asset, "control", { kind: "deployment-control", deploymentKey: targetControl.deploymentKey, controlKey: targetControl.controlKey }, "control.bridge.current");
        }
        asset.controls.push(targetControl, ...(variant === "separate-domain-unjoined" ? [] : [nativeControl]), ...(invalidSame ? [invalidSame] : []));
        setBridgeReview(asset, [
          { controlKey: targetControl.controlKey, tier: sameDomainMissingRow || variant === "separate-domain-unjoined" ? "external-validated-network" : "opaque-or-unknown" },
          ...(variant === "separate-domain-unjoined" ? [] : [{ controlKey: nativeControl.controlKey, tier: "single-chain-or-native" as const }]),
          ...(invalidSame ? [{ controlKey: invalidSame.controlKey, tier: "canonical-rollup-bridge" as const }] : []),
        ], variant === "stale-review" ? { status: staleBridgeStatus(asset, "review", { kind: "deployment-control", deploymentKey: targetControl.deploymentKey, controlKey: targetControl.controlKey }, "control.bridge.review.current") } : {});
        setBridgeSupply(asset, [
          bridgeSupplyRow(variant === "unmatched" ? "bridge:unmatched" : targetControl.deploymentKey, targetShare, (variant === "supply-mismatch" ? 9_000_000 : 10_000_000) * targetShare),
          bridgeSupplyRow(nativeControl.deploymentKey, 1 - targetShare),
        ], variant === "aggregate-mismatch" ? 0.99 : 1);
        asset.supply.failureDomains.push(targetDomain, nativeDomain);
      }
      return evalInputAsset(input, "alpha").scoreInput.dependencyStructuralSignals;
    };
    const bridgeSig = (share: number, variant: BridgeJoinVariant = "known") =>
      evalSignals(share, variant).find((s) => s.failureDomainKeys.includes("bridge-route:protocol:fixture-bridge"))!;

    for (const [share, variant, severity] of [
      [0.0999, "known", "low"], [0.1, "known", "moderate"], [0.2499, "known", "moderate"],
      [0.0499, "contradictory-share", "high"], [0.0499, "missing-capability", "high"], [0.0499, "null-control-share", "high"],
      [0.0499, "same-domain-zero-no-row", "low"], [0.0499, "same-domain-null-no-row", "high"],
      [0.0499, "same-domain-epsilon-no-row", "high"], [0.0499, "same-domain-invalid", "high"],
      [0.0499, "supply-mismatch", "high"], [0.0499, "unmatched", "high"], [0.0499, "wrong-kind", "high"],
      [0.0499, "stale-control", "high"], [0.0499, "stale-review", "high"],
    ] as const) {
      expect(bridgeSig(share, variant).severity, `${share}/${variant}`).toBe(severity);
    }
    const separate = evalSignals(0.0499, "separate-domain-unjoined");
    expect(separate.find((s) => s.failureDomainKeys.includes("bridge-route:protocol:fixture-bridge"))).toMatchObject({ severity: "low" });
    expect(separate.find((s) => s.failureDomainKeys.includes("bridge-route:bridge:native"))).toMatchObject({ severity: "high" });
    expect(bridgeSig(0.25)).toMatchObject({ severity: "high", responsibility: "measured-adverse" });
    expect(bridgeSig(0.0499, "aggregate-mismatch")).toMatchObject({ severity: "high", responsibility: "integration-missing" });
  });

  it("does not treat a control-only bridge domain as exact supply attribution", () => {
    const { input, assets } = commonDomainFixture();
    for (const asset of assets) {
      const targetDomain = { kind: "bridge-route" as const, key: "protocol:fixture-bridge" };
      const targetControl = bridgeControl(asset, "target", 0.0499, targetDomain.key);
      const decoyControl = bridgeControl(asset, "decoy", 0, "bridge:native");
      asset.controls.push(targetControl, decoyControl);
      setBridgeReview(asset, [{ controlKey: targetControl.controlKey, tier: "external-validated-network" }, { controlKey: decoyControl.controlKey, tier: "canonical-rollup-bridge" }]);
      setBridgeSupply(asset, [bridgeSupplyRow(targetControl.deploymentKey, 0.0499), bridgeSupplyRow("bridge:native", 0.9501)]);
      asset.supply.failureDomains.push(targetDomain);
    }
    const evaluated = evalInput(input);
    for (const id of ["alpha", "delta"]) expect(depSignal(evaluated, id, "bridge-route:protocol:fixture-bridge")).toMatchObject({ severity: "high" });
  });

  it("rejects bridge reviews that reference a missing control before evaluation", () => {
    const input = coreFixture();
    setBridgeReview(factsAt(input), [{ controlKey: "control:missing-bridge", tier: "external-validated-network" }]);
    expect(() => compileNativeV3FactSet(input)).toThrow(/review references unknown control control:missing-bridge/);
  });

  it("keeps a known bridge weakness priced whatever else about it is open", () => {
    type Control = V9AssetFactsV2["controls"][number];
    const run = (gaps?: Partial<Control>, route: { lapsedReview?: true; upperBound?: true; rowLost?: true; shared?: true; allLapsed?: true } = {}, share = 0.4, tier: "external-lock-mint" | "external-validated-network" = "external-lock-mint") => {
      const input = coreFixture();
      const asset = factsAt(input);
      asset.dependencies.edges = [];
      const control: Control = { ...bridgeControl(asset, "elm", share, "bridge:elm"), economicLossScope: "deployment" };
      if (gaps) {
        const gap = localGap("alpha:gap:elm", "unresolved-control-identity", "control", "v9.control.review", "bounded-unknown", control.controlKey, "Incident history is unreviewed.", {
          evidenceRefIds: ["evidence:base"], path: { kind: "deployment-control", deploymentKey: control.deploymentKey, controlKey: control.controlKey },
        });
        asset.gaps.push(gap);
        asset.controlStatus = reqStatus(gap.policyRuleId, "bounded-unknown", [gap.gapId]);
        Object.assign(control, { incidentState: "unknown", status: asset.controlStatus }, gaps);
      }
      asset.controls.push(control);
      if (route.shared) factsAt(input, 1).controls.push(control);
      setBridgeReview(asset, [{ controlKey: control.controlKey, tier, ...(route.lapsedReview && { lapsedReview: true }) }], route.allLapsed ? { lapsedReview: true } : {});
      setBridgeSupply(asset, [{ ...bridgeSupplyRow(control.deploymentKey, share), ...(route.upperBound && { evidenceKind: "upper-bound" }) }, bridgeSupplyRow("ethereum:native", 1 - share)]);
      if (route.rowLost) {
        control.materialSupplyShare = 0;
        asset.supply.unknownRouteSupplyShare = 1 - (asset.supply.selectedRouteSupplyShare = 1 - share);
        asset.supply.selectedBridgeRoutes = [bridgeSupplyRow(control.deploymentKey, 0), bridgeSupplyRow("ethereum:native", 1 - share),
          { ...bridgeSupplyRow("x:unlocated-supply", share), reviewState: "unmatched", reviewedRouteKind: undefined }];
      }
      if (route.allLapsed) asset.supply.selectedBridgeRoutes[1]!.reviewedRouteKind = "native";
      const { scoreInput, trace } = evalInputAsset(input);
      return { score: trace.preCapScore!, control: scoreInput.pillars.control.score, basis: scoreInput.pillars.control.structuralSignals.find((s) => s.kind === "material-bridge")?.responsibility };
    };
    const cleared = run();
    expect(cleared.basis).toBe("measured-adverse");
    expect(run({})).toEqual(cleared);
    // A lost row costs what its chain cost, once, and nothing without a known loss.
    for (const [gaps, tier, shared, allLapsed] of [[undefined], [{ incidentState: "active" }], [undefined, "external-validated-network"], [undefined, "external-validated-network", true], [undefined, "external-validated-network", undefined, true]] as const) {
      expect(run(gaps, { rowLost: true, shared, allLapsed }, 0.4, tier).score).toBeCloseTo(run(gaps, { shared, allLapsed }, 0.4, tier).score, 9);
    }
    // Between the 10% and 15% share floors no open question lifts the known tier out of the Control pillar.
    const small = (gaps?: Partial<Control>) => run(gaps, {}, 0.12, "external-validated-network").control;
    expect([small(), small({}), small({ claimImpairment: "unknown" })]).toEqual([65, 65, 65]);
    for (const gaps of [
      { capSemantics: { kind: "unknown", bound: null } }, { claimImpairment: "unknown" }, { scopedQuestionFresh: true },
      { authority: { authorityKey: "elm", model: "unknown", threshold: null } },
    ] as Partial<Control>[]) {
      expect(run(gaps).score, JSON.stringify(gaps)).toBeLessThanOrEqual(cleared.score);
    }
    for (const route of [{ lapsedReview: true }, { upperBound: true }] as const) expect(run({}, route).basis).toBe("integration-missing");
  });

  describe("supply behind a lapsed bridge review", () => {
    // The kind says what is known: a census ceiling, one of several routes behind Monad's unsplit row, an exact share
    // whose row turns unresolved once retired, or a row nobody reviewed. Without a kind the share is exact.
    type Copy = [id: string, share: number, kind?: "upper" | "split" | "retired" | "open", network?: string, minter?: true];
    const traceOf = (copies: readonly Copy[], lapsed = 0, whole = false) => {
      const input = coreFixture(), asset = factsAt(input), both = [asset, factsAt(input, 1)];
      const routes = copies.flatMap(([id, share, kind, network = "net", minter], index) => {
        if (kind === "open") return [];
        const control = { ...bridgeControl(asset, id, kind === "upper" || kind === "split" ? null : share, network), deploymentKey: id, economicLossScope: "deployment" as const };
        const mint = { ...control, controlKey: "control:shared-minter", controlKind: "mint" as const, capabilities: ["mint" as const],
          authority: { ...control.authority!, authorityKey: "celo:minter" }, failureDomains: [{ kind: "mint-control" as const, key: "celo:minter" }] };
        for (const { controls } of both) controls.push(control, ...(minter ? [mint] : []));
        return [{ controlKey: control.controlKey, tier: "external-validated-network" as const, ...(index < lapsed && { lapsedReview: true as const }) }];
      });
      setBridgeReview(asset, whole ? [] : routes, whole ? { lapsedReview: true } : {});
      const split = Math.max(0, ...copies.map(([, share, kind]) => kind === "split" ? share : 0));
      const rows = copies.flatMap(([id, share, kind], index) => kind === "split" ? [] : [{
        ...bridgeSupplyRow(id, share), ...(kind === "upper" && { evidenceKind: "upper-bound" as const }),
        ...((kind === "open" || (kind === "retired" && index < lapsed)) && { reviewState: "selected-unresolved" as const }),
      }]);
      const total = (included: readonly { supplyShare: number }[]) => included.reduce((sum, row) => sum + row.supplyShare, 0);
      const open = total(rows.filter((row) => row.reviewState === "selected-unresolved"));
      setBridgeSupply(asset, [...rows, { ...bridgeSupplyRow("ambiguous-chain:alpha:monad", split), reviewState: "unmatched" },
        { ...bridgeSupplyRow("ethereum:native", 1 - split - total(rows)), reviewedRouteKind: "native" }], 1 - split - open);
      Object.assign(asset.supply, { unknownRouteSupplyShare: split, unreviewedRouteSupplyShare: open });
      const chains = ["celo", "gnosis", "monad"].map((chainId) =>
        ({ chainId, supplyShare: total(rows.filter((row) => row.deploymentRouteKey.startsWith(chainId))) + (chainId === "monad" ? split : 0) }));
      asset.supply.chainDistribution!.chains = [...chains, { chainId: "ethereum", supplyShare: 1 - total(chains) }]
        .map((chain) => ({ ...chain, supplyUsd: 1e7 * chain.supplyShare }));
      // Monad failed its chain review.
      for (const { supply } of both) supply.failureDomains.push({ kind: "chain", key: "monad" });
      return evalInputAsset(input).trace;
    };
    const scoreOf = (...args: Parameters<typeof traceOf>) => traceOf(...args).preCapScore!;
    const c: Copy = ["gnosis:c", 0.2], z: Copy = ["monad:z", 0.2], split: Copy = ["monad:a", 0.08, "split"];
    const ten = (kind?: "upper") => Array.from({ length: 10 }, (_, index): Copy => [`celo:${index}`, 0.02, kind]);

    it("charges a row that only bounds a route as often as a measured one", () => {
      for (const [name, bounded, exact, lapsed] of [
        ["shared network", [["gnosis:a", 0.08, "upper"], ["celo:b", 0.09, "upper"], c], [["gnosis:a", 0.08], ["celo:b", 0.09], c], 2],
        ["another network's bound", [["gnosis:a", 0.12, "retired", "other"], c], [["gnosis:a", 0.12], c], 1],
        ["failed chain", [["monad:a", 0.08, "upper", "other"], z], [["monad:a", 0.08, undefined, "other"], z], 1],
        ["more than eight rows", [...ten("upper"), c], [...ten(), c], 10],
      ] as [string, Copy[], Copy[], number][]) {
        expect(scoreOf(bounded, lapsed), name).toBeCloseTo(scoreOf(exact, lapsed), 9);
        expect(scoreOf(bounded, 0, true), name).toBeCloseTo(scoreOf(exact, 0, true), 9);
      }
      // One unsplit row bounds both routes, so the second lapse finds it charged.
      expect(scoreOf([split, ["monad:b", 0.08, "split"], c], 2)).toBeCloseTo(scoreOf([split, c], 1), 9);
      // The failed chain and the network overlap without a lapse too. The lapse adds its own loss once.
      const lapseCost = (copies: Copy[]) => scoreOf(copies) - scoreOf(copies, 1);
      for (const copies of [[["monad:a", 0.08, "upper"], z], [split, ["monad:z", 0.2, undefined, "other"]]] as Copy[][]) {
        expect(lapseCost(copies)).toBeCloseTo(lapseCost([["monad:a", 0.08], z]), 9);
      }
      const charged = (...args: Parameters<typeof traceOf>) => traceOf(...args).deploymentAdjustments!.map((adjustment) => adjustment.exposureShare);
      expect(charged([["monad:a", 0.08, "upper"], z], 0, true)).toEqual([expect.closeTo(0.28, 9), 0]);
      // The minter's bound is all of Celo, which includes the lapsed row.
      expect(charged([["celo:a", 0.09, "upper", "net", true], ["celo:d", 0.17, undefined, "other"]], 1)).toEqual([0.09, expect.closeTo(0.17, 9), 0.17]);
      // The retired route's own network finds its row charged inside the other network's bound.
      expect(charged([["gnosis:a", 0.12, "retired", "other"], c], 1)).toEqual([0.12, expect.closeTo(0.2, 9), 0]);
      expect(traceOf([["gnosis:a", 0.08, "upper"], c], 1).deploymentAdjustments).toMatchObject([
        { exposureShare: 0.08, allocation: { basis: "bounded-uncertainty", measuredExposureShare: null } },
        { allocation: { measuredExposureShare: 0.2 }, reason: "20% measured at bridge-route:net, 28% upper bound including unattributed supply." },
      ]);
    });

    it("never gains points from a lapse and keeps distinct unknown supply apart", () => {
      for (const copies of [
        // The unreviewed row stays within the network's reach after its first lapse.
        [["gnosis:a", 0.02], c, ["celo:q", 0.17, "open"]], [["gnosis:a", 0.03, "retired"], ["monad:b", 0.08, "retired"], ["monad:q", 0.17, "open"]],
        [split, ["monad:b", 0.08, "split"], z, ["celo:a", 0.05, "upper"]], [...ten("upper"), c],
      ] as Copy[][]) {
        const scores = copies.filter(([, , kind]) => kind !== "open").reduce((run, _, index) => [...run, scoreOf(copies, index + 1)], [scoreOf(copies)]);
        scores.forEach((score, index) => expect(score, JSON.stringify([copies, index])).toBeLessThanOrEqual((scores[index - 1] ?? 100) + 1e-9));
      }
      const event = (key: string, exposureShare: number, slice: string, uncertainty = false) => ({ signalKey: key, exposureKey: uncertainty ? key : "pool", riskEventKey: key,
        failureDomainKeys: [key], reason: key, exposedScore: 45, economicLossScope: "deployment" as const, exposureShare, uncertainty, holdingSlices: [{ key: slice, share: 0.08 }] });
      const lapse = event("lapse", 0.08, boundedV9HoldingKey("row"), true), sameRow = event("a", 0.08, boundedV9HoldingKey("row"));
      const otherRow = event("b", 0.1, boundedV9HoldingKey("elsewhere"));
      expect(resolveV9ScopedRisk(95, [lapse, sameRow]).finalScore).toBeCloseTo(91, 9);
      // The pool holds up to 10% elsewhere, whichever event fills it.
      expect(resolveV9ScopedRisk(95, [lapse, sameRow, otherRow]).finalScore).toBeCloseTo(86, 9);
    });
  });

  it("does not turn pillar or diagnostic reasons into a global limited-evidence cap", () => {
    const pillarInput = coreFixture();
    const pillarAsset = factsAt(pillarInput);
    const pillarGap = createV9FactGapV3({
      gapId: "gap:bounded-mechanism", reasonCode: "bounded-mechanism-review", ownerDomain: "backing",
      policyRuleId: "backing.mechanism.bounded", observationState: "bounded-unknown", responsibility: "unresearched",
      path: { kind: "local-component", componentKey: "assurance-and-reconciliation" },
      message: "The assurance component is conservatively bounded.", evidenceRefIds: ["evidence:base"],
    });
    pillarAsset.gaps.push(pillarGap);
    const pillarReview = pillarAsset.mechanismRiskReview.review!;
    if (pillarReview.archetype !== "fiat-cash") throw new Error("Expected fiat fixture");
    pillarReview.assuranceAndReconciliation = { ...pillarReview.assuranceAndReconciliation, status: reqStatus("backing.mechanism.bounded", "bounded-unknown", [pillarGap.gapId]), quality: null };
    const pillarEvaluated = evalInputAsset(pillarInput);
    expect(pillarEvaluated.scoreInput.pillars.backing).toMatchObject({ evidenceLevel: "strong", limitedEvidenceCauses: [], limitingCauseGapIds: [] });
    expectReason(pillarEvaluated, "backing", { code: "bounded-mechanism-review" });
    expect(pillarEvaluated.scoreInput.pillars.backing.score).toBeLessThan(evalInputAsset(coreFixture()).scoreInput.pillars.backing.score!);
    expect(pillarEvaluated.trace.caps.map((c) => c.kind)).not.toContain("evidence:limited");

    const diagInput = coreFixture();
    const diagAsset = factsAt(diagInput);
    const dexRoute = diagAsset.exitRoutes.find((r) => r.routeId === "amm-main")!;
    diagAsset.exitRoutes.find((r) => r.routeId === "issuer-main")!.failureDomains.push(dexRoute.failureDomains.find((d) => d.kind === "dex-protocol")!);
    const diagEvaluated = evalInputAsset(diagInput);
    expect(diagEvaluated.exit.reasons).toContain("correlated-exit-routes");
    expect(diagEvaluated.trace.caps.map((c) => c.kind)).not.toContain("evidence:limited");
  });

  it.each([
    ["exact-complete", "known"], ["exact-complete", "stale"], ["exact-lower-bound", "known"], ["exact-lower-bound", "stale"],
  ] as const)("retains R1 materiality and completion gates for %s capacity with %s observations", (coverageClass, observationState) => {
    for (const s of [
      { name: "submaterial prefix", supplyUsd: 1_000_000, requestUsd: 1_000_000, materialityRequestUsd: 100_000, executableUsd: 1, material: false },
      { name: "1% asset-relative boundary below stress floor", supplyUsd: 1_000_000, requestUsd: 1_000_000, materialityRequestUsd: 100_000, executableUsd: 1_000, material: true },
      { name: "below both boundaries", supplyUsd: 1_000_000_000, requestUsd: 25_000_000, materialityRequestUsd: 25_000_000, executableUsd: 99_999, material: false },
      { name: "$100k absolute boundary", supplyUsd: 1_000_000_000, requestUsd: 25_000_000, materialityRequestUsd: 25_000_000, executableUsd: 100_000, material: true },
    ]) {
      const { input, alpha, beta } = alphaAndBeta(), routeEvidence = routeEvidenceOf(alpha);
      beta.supply.circulatingUsd = s.supplyUsd;
      for (const chain of beta.supply.chainDistribution!.chains) chain.supplyUsd = s.supplyUsd * chain.supplyShare;
      const measuredRoute = structuredClone(routeById(alpha, "amm-main"));
      measuredRoute.coverageClass = coverageClass;
      measuredRoute.status = { ...measuredRoute.status, observationState };
      if (observationState === "stale") {
        const staleEvidence = createV9EvidenceReference({
          evidenceId: "evidence:retained-stale-exit", sourceId: routeEvidence.sourceId, sourceGenerationId: routeEvidence.sourceGenerationId,
          disposition: "published", observedAtSec: 600, publishedAtSec: 610, maxAgeSec: 100,
        }, AS_OF_SEC);
        beta.evidence.push(staleEvidence);
        const gap = localGap("gap:retained-stale-exit", "missing-runtime-route-evidence", "exit", "exit.route.freshness", "stale", "exit-route",
          "The route observation retains its original expired evidence clock.", {
            path: { kind: "optional-exit", routeKey: measuredRoute.routeKey }, evidenceRefIds: [staleEvidence.evidenceId],
          });
        beta.gaps.push(gap);
        measuredRoute.status = { ...measuredRoute.status, evidenceRefIds: [staleEvidence.evidenceId], gapIds: [gap.gapId] };
      }
      measuredRoute.request = { ...measuredRoute.request!, requestedNotionalUsd: s.requestUsd };
      measuredRoute.capacityCurve = [100_000, 1_000_000, 25_000_000].map((req) => ({
        requestedNotionalUsd: req, maxCostBps: 200, executableUsd: s.executableUsd, completionRatio: s.executableUsd / req, executionCostBps: 200,
      }));
      beta.evidence.push(routeEvidence);
      beta.exitStatus = knownStatus(routeEvidence.evidenceId, "exit.portfolio.reviewed");
      beta.exitRoutes = [measuredRoute];
      const evaluated = evalInputAsset(input, "beta"), trace = routeTrace(evaluated, measuredRoute.routeKey)!;
      expect(evaluated.exit.stressRequest, s.name).toMatchObject({ requestedNotionalUsd: s.requestUsd, rawSupplyRequestUsd: s.materialityRequestUsd });
      if (!s.material) {
        expect(trace, s.name).toMatchObject({ included: false, score: coverageClass === "exact-complete" ? 0 : null, exclusionReason: "missing-same-notional-route" });
        expect(trace.capacityPoint!.executableUsd).toBeGreaterThan(0);
        expect(evaluated.exit.primaryRouteKey, s.name).toBeNull();
        expect(evaluated.exit.score, s.name).toBe(0);
      } else {
        expect(trace.included, s.name).toBe(true);
        expect(trace.score, s.name).toBeGreaterThan(0);
        expect(evaluated.exit.primaryRouteKey, s.name).toBe(measuredRoute.routeKey);
        expect(trace.capsApplied, s.name).not.toContain("immaterial-executable-capacity");
        expect(trace.capsApplied, s.name).toContain("insufficient-completion:50");
        expect(trace.score, s.name).toBeCloseTo(50 * trace.confidenceFactor!, 10);
      }
      expect(evaluated.scoreInput.pillars.exit.score).toBe(evaluated.exit.score);
      expect(evaluated.trace.finalScore).not.toBeNull();
      expect(evaluated.trace.nrReasons).toEqual([]);
    }
  });

  it.each(["unknown", "dust-gap", "empty", "issuer-zero", "not-applicable"])("dust preserves public Exit evidence and unknown weight: %s", (scenario) => {
    const { input, alpha, beta } = alphaAndBeta(), evidence = beta.evidence, routeEvidence = routeEvidenceOf(alpha);
    const dust = structuredClone(routeById(alpha, "amm-main")), issuer = structuredClone(routeById(alpha, "issuer-main"));
    issuer.capacityCurve = zeroCurve(issuer.capacityCurve);
    if (scenario === "empty") beta.exitStatus = knownStatus(routeEvidence.evidenceId, "exit.portfolio.reviewed");
    if (scenario === "not-applicable") issuer.status.applicability = { state: "not-applicable", policyRuleId: "no-issuer", rationale: "No issuer rail applies.", gapId: null };
    if (scenario === "issuer-zero" || scenario === "not-applicable") beta.exitRoutes = [issuer];
    const evaluate = () => {
      beta.evidence = [...evidence, ...(beta.exitRoutes.length > 0 || scenario === "empty" ? [routeEvidence] : [])];
      const { v9FactSetDigest: _digest, ...core } = CompiledV9FactSetV3Schema.parse(compileNativeV3FactSet(input));
      const target = core.assets.find((a) => a.assetId === "beta")!;
      const measured = target.exitRoutes.find((r) => r.routeKey === dust.routeKey);
      if (scenario === "dust-gap" && measured) exitFactorGap(target, measured, "B");
      const result = evalCore(core, "beta");
      return projectSafetyScoreV9Card({
        ...result, policy: P,
        display: { exitHolderEligibility: Object.fromEntries(beta.exitRoutes.map((r) => [r.routeKey, projectV9ExitEvaluationRoute(r).holderEligibility])) },
      }).card;
    };
    const accounting = (c: ReturnType<typeof evaluate>) => [c.score, c.pillars.exit.score, c.pillars.exit.evidenceLevel, computeV9UnknownPricedWeightShare(c.breakdowns, c.scoreTrace.aggregation)];
    const before = evaluate();
    for (const executableUsd of [0, 1]) {
      dust.capacityCurve = dust.capacityCurve.map((p) => ({ ...p, executableUsd, completionRatio: executableUsd / p.requestedNotionalUsd }));
      beta.exitRoutes.push(dust);
      const after = evaluate();
      expect(accounting(after)).toEqual(accounting(before));
      expect(after.breakdowns!.exit.alternatives.some((r) => r.label.includes("Negligible"))).toBe(true);
      beta.exitRoutes.pop();
    }
  });

  it.each(["exact-complete", "exact-lower-bound"] as const)("does not attribute non-score-eligible %s redemption zero as measured exhaustion", (coverageClass) => {
    const { input, alpha, beta } = alphaAndBeta(), routeEvidence = routeEvidenceOf(alpha);
    const redemptionRoute = structuredClone(routeById(alpha, "issuer-main"));
    Object.assign(redemptionRoute, {
      routeFamily: "protocol-redemption", scoreEligible: false, evidenceKind: "live-reserve-state",
      coverageClass, settlementModel: "queued", settlementSlaSec: 86_400, capacityCurve: zeroCurve(redemptionRoute.capacityCurve),
    });
    beta.evidence.push(routeEvidence);
    beta.exitStatus = knownStatus(routeEvidence.evidenceId, "exit.portfolio.reviewed");
    beta.exitRoutes = [redemptionRoute];

    const evaluated = evalInputAsset(input, "beta");
    expect(evaluated.exit.score).toBe(P.policy.semantic.unknownQuality.exit.U);
    expect(evaluated.exit.reasons).toContain("missing-same-notional-route");
    expect(evaluated.exit.reasons).not.toContain("no-viable-exit-path");
    expect(evaluated.scoreInput.pillars.exit.adverseAttribution).toEqual([]);
    expect(evaluated.trace.adverseAttribution).not.toContainEqual(expect.objectContaining({ source: "pillar-score", path: expect.stringMatching(/^pillar:exit:/) }));
    expect(evaluated.trace.finalGrade).not.toBe("F");
  });
});

function evaluateCorrelation(kind: "chain" | "dex-protocol" | "resource", state: "known" | "stale" | "unsourced" = "known") {
  const input = coreFixture(), asset = factsAt(input);
  const dex = routeById(asset, "amm-main"), redemption = routeById(asset, "issuer-main");
  if (kind === "resource") {
    redemption.physicalResourceKeys = [...dex.physicalResourceKeys];
  } else {
    dex.failureDomains = [{ kind, key: "shared-reviewed-identity" }];
    redemption.failureDomains = [{ kind, key: "shared-reviewed-identity" }];
  }
  if (state === "unsourced") redemption.status.evidenceRefIds = [];
  if (state === "stale") {
    const evidence = createV9EvidenceReference({
      evidenceId: "alpha:stale-route-evidence", sourceId: "fixture-source",
      sourceGenerationId: redemption.sourceGenerationId, disposition: "observed",
      observedAtSec: 100, maxAgeSec: 100,
    }, AS_OF_SEC);
    asset.evidence.push(evidence);
    redemption.status.evidenceRefIds = [evidence.evidenceId];
    const gap = localGap("alpha:stale-route", "missing-runtime-route-evidence", "exit", "v9.exit.same-notional-route", "stale", "exit-route",
      "The retained route observation is stale.", {
        path: { kind: "optional-exit", routeKey: redemption.routeKey }, evidenceRefIds: redemption.status.evidenceRefIds,
      });
    asset.gaps.push(gap);
    redemption.status = { ...redemption.status, observationState: "stale", gapIds: [gap.gapId] };
  }
  return evalInputAsset(input);
}

describe("known Exit correlation publication", () => {
  it.each(["chain", "dex-protocol"] as const)("publishes sourced shared %s identity as known without diversification credit", (kind) => {
    const evaluated = evaluateCorrelation(kind);
    const reason = evaluated.scoreInput.pillars.exit.reasons.find((entry) => entry.code === "correlated-exit-routes")!;
    expect(reason).toMatchObject({
      cause: "D", responsibility: "measured-adverse", causeGapIds: [],
      causeProof: { cause: "D", adverseFactId: "alpha:exit:correlated-route-inventory" },
    });
    expect(reason.causeProof?.evidenceRefIds.length).toBeGreaterThan(0);
    expect(evaluated.exit.diversificationBonus).toBe(0);
    expect(evaluated.exit.diversificationRouteKey).toBeNull();
    expect(evaluated.exit.score).toBe(routeTrace(evaluated, evaluated.exit.primaryRouteKey!)!.score);
    expect(evaluated.trace.adverseAttribution).not.toContainEqual(expect.objectContaining({ path: "exit:correlated-exit-routes" }));
  });

  it("handles stale, unsourced, shared-resource, and independent correlation boundaries", () => {
    const stale = evaluateCorrelation("dex-protocol", "stale");
    expectReason(stale, "exit", { code: "correlated-exit-routes", cause: "U", responsibility: "unresearched" });
    expect(stale.exit.diversificationBonus).toBe(0);
    expect(() => evaluateCorrelation("dex-protocol", "unsourced")).toThrow(/evidenceRefIds/);
    const resource = evaluateCorrelation("resource");
    expect(resource.exit.diversificationBonus).toBe(0);
    expect(resource.exit.diversificationRouteKey).toBeNull();
    expectReason(resource, "exit", { code: "correlated-exit-routes" });
    const input = coreFixture();
    routeById(factsAt(input), "amm-main").failureDomains.find((domain) => domain.kind === "chain")!.key = "ethereum";
    const independent = evalInputAsset(input);
    expect(independent.exit.diversificationBonus).toBeGreaterThan(0);
    expect(independent.scoreInput.pillars.exit.reasons.some((reason) => reason.code === "correlated-exit-routes")).toBe(false);
  });
});

describe("v10.70 wrapper pillar dominance", () => {
  it("propagates multi-hop dominance, skips non-wrappers, guards round4 deltas & undefined upstreams", () => {
    const w = evalCoreAll(wrapperChainFixture(true).core), g = assetById(w, "gamma"), b = assetById(w, "beta"), a = assetById(w, "alpha");
    expect(b.scoreInput.pillars.control).toMatchObject({ score: g.scoreInput.pillars.control.score, dependencyLimit: { controllingParentAssetId: "gamma" } });
    expect(b.scoreInput.pillars.backing.score).toBeLessThanOrEqual(g.scoreInput.pillars.backing.score!);
    expect(a.scoreInput.pillars.control).toMatchObject({ score: g.scoreInput.pillars.control.score, dependencyLimit: { controllingParentAssetId: "beta" } });
    const plain = assetById(evalCoreAll(wrapperChainFixture(false).core), "alpha");
    expect(plain.scoreInput.pillars.control.dependencyLimit).toBeUndefined();
    expect(plain.scoreInput.pillars.control.score).toBeGreaterThan(g.scoreInput.pillars.control.score!);
    const tiny = wrapperChainFixture(true), baseEx = tiny.b.reserveExposures[0]!;
    tiny.b.reserveExposures = [{ ...baseEx, exposureKey: "r:1", weight: 0.5 }, { ...baseEx, exposureKey: "r:2", assetClass: "private-credit", weight: 0.5 }];
    tiny.g.reserveExposures = [{ ...baseEx, exposureKey: "r:1", weight: 0.5 - 1e-7 }, { ...baseEx, exposureKey: "r:2", assetClass: "private-credit", weight: 0.5 + 1e-7 }];
    expect(assetById(evalCoreAll(tiny.core), "beta").scoreInput.pillars.backing.dependencyLimit).toBeUndefined();
    const errs: string[] = [];
    const safe = evaluateValidatedV9FactSet(compileV9FactSetV3(wrapperChainFixture(true).core), P, {
      projectUpstream: (u) => { if (u.assetId === "gamma") throw new Error("x"); return u; }, onAssetError: (id) => { errs.push(id); },
    });
    expect(errs).toEqual(["gamma"]); expect(assetById(safe, "beta").trace.ratingStatus).toBe("pipeline-gap");
  });

  it("bounds excluded pillars via pricedUnknownCeilings, caps U50 Exit, and proves parent-payout correlation D", () => {
    const { core, a } = wrapperChainFixture(true), [r0, r1] = a.exitRoutes;
    r0!.failureDomains = [{ kind: "chain", key: "ethereum" }, { kind: "dex-protocol", key: "uni" }]; r0!.physicalResourceKeys = ["p:1"];
    r1!.failureDomains = [{ kind: "chain", key: "arbitrum" }, { kind: "redemption-rail", key: "vault" }]; r1!.physicalResourceKeys = ["p:2"];
    r0!.output = { ...r0!.output, kind: "tracked-stablecoin", assetKeys: ["gamma"] };
    r1!.output = { ...r1!.output, kind: "tracked-stablecoin", assetKeys: ["gamma"] };
    const corr = evalCore(core, "alpha");
    expect(corr.exit.diversificationBonus).toBe(0);
    expectReason(corr, "exit", { code: "correlated-exit-routes", cause: "D" });
    const u50 = wrapperChainFixture(true), ug = localGap("gap:u50", "missing-runtime-route-evidence", "exit", "v9.exit", "missing", "exit-route", "x");
    u50.a.gaps.push(ug); u50.a.exitRoutes = []; u50.a.evidence = u50.a.evidence.filter((e) => e.evidenceId !== "evidence:route");
    u50.a.exitStatus = reqStatus("v9.exit", "missing", [ug.gapId]);
    const uEval = evalCoreAll(u50.core), uChild = assetById(uEval, "alpha"), pExit = assetById(uEval, "gamma").scoreInput.pillars.exit.score!;
    expect(pExit).toBeLessThan(50); expect(uChild.exit.score).toBe(50);
    expect(uChild.scoreInput.pillars.exit).toMatchObject({ score: pExit, dependencyLimit: { scoreBefore: 50, scoreAfter: pExit } });
    const ex = wrapperChainFixture(true), cg = localGap("gap:ac", "missing-mint-authority", "control", "v9.control.mint", "missing", "control:mint", "x", { responsibility: "producer-failed" });
    ex.a.gaps = [cg]; certifyCauseAGap(ex.a, cg); ex.a.controls = ex.a.controls.filter((c) => c.controlKey === "control:freezer");
    ex.a.controlStatus = reqStatus("v9.control.mint", "missing", [cg.gapId], []);
    ex.a.economicControlReview = { mint: { ...ex.a.economicControlReview.mint, status: ex.a.controlStatus, controlKey: null, supervision: "prudential", upgrade: { state: "unknown", controlKey: null }, factorStatuses: { upgrade: ex.a.controlStatus } }, oracle: { ...ex.a.economicControlReview.oracle, status: notApplicableStatus(), factorStatuses: {} }, bridge: { ...ex.a.economicControlReview.bridge, status: ex.a.controlStatus, routes: [], factorStatuses: { tier: ex.a.controlStatus } } };
    const exEval = evalCoreAll(ex.core), exA = assetById(exEval, "alpha");
    expect(exA.scoreInput.pillars.control).toMatchObject({ aggregationDisposition: "excluded-a-b", dependencyLimit: undefined });
    expect(exA.trace.aggregation?.pricedUnknownPillars.find((p) => p.pillar === "control")?.score).toBe(assetById(exEval, "gamma").scoreInput.pillars.control.score);
  });
});
