import { describe, expect, it } from "vitest";
import candidatePolicyAsset from "../../data/safety-score-v9/methodology-policy-candidate-v1.json";
import {
  classifyV9DocumentationGap,
  documentationGapIds,
  documentationOnlyLimitedPillars,
  isV9DocumentationDatum,
  resolveV9DocumentationControl,
  type V9DocumentationAssetFacts,
  type V9DocumentationPillarWitness,
} from "../safety-score-v9/documentation";
import { V9_CANDIDATE_POLICY_V1, loadV9MethodologyPolicy } from "../safety-score-v9/policy";
import { evaluateV9ReserveExposures } from "../safety-score-v9/backing";
import { evaluateV9Exit } from "../safety-score-v9/exit";
import { stableJsonStringifyV1 } from "../stable-json";
import { createV9FactGapV3 } from "../safety-score-v9/reasons";
import { v9EvidenceResponsibilityForCauseProof, type V9EvidenceCauseProof } from "../../types/safety-score-v9-causes";
import type { V9MethodologyPolicy, V9QualityPillar } from "../../types/safety-score-v9";
import type {
  V9AssetFactsV3,
  V9DeploymentControlFactV2,
  V9FactGapV3,
  V9ReserveExposureFactV2,
  V9TypedFactPath,
  V9FactStatusV2,
} from "../../types/safety-score-v9-facts";
import {
  compileNativeV3FactSet,
  coreFixture,
  compileV9FactSetV3,
  stableJsonStringifyV1 as stringifyFixture,
} from "./safety-score-v9-facts.fixture-support";
import { asset as backingAsset, exposure as backingExposure, knownStatus as backingKnownStatus } from "./safety-score-v9-backing.test-support";
import { makeExitRoute } from "./safety-score-v9-exit.test-support";
import {
  V9OpenEvidenceByCardSchema,
  V9OpenEvidenceSchema,
  type V9OpenEvidence,
  type V9OpenEvidenceByCard,
} from "../../types/safety-score-v9-open-evidence";
import { createV9FactStatus, requiredV9Applicability } from "../safety-score-v9/evidence";
import { evaluateV9FactSet, type V9EvaluatedSet } from "../safety-score-v9/evaluate-set";
import { createV9OpenEvidenceCounter } from "../safety-score-v9/open-questions";
import {
  buildV9DocumentationCarriers,
  collectV9DocumentationGapIds,
  type V9DocumentationCarrierCard,
} from "../safety-score-v9/public";
import { scoreV9EvaluatedAsset, type V9ProductionScoreTrace } from "../safety-score-v9/score";
import { makeV9Pillar, makeV9ProductionScoreInput } from "./safety-score-v9-score.test-support";

const POLICY = V9_CANDIDATE_POLICY_V1;
const PILLARS = ["backing", "exit", "control"] as const;
const compiledBase = compileNativeV3FactSet(coreFixture());
const baseFacts = compiledBase.assets.find((entry) => entry.assetId === "alpha") as V9AssetFactsV3;
const baseControl = baseFacts.controls[0]!;
const UNRESEARCHED = { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] as [] } satisfies V9EvidenceCauseProof;

const CAUSE_C = {
  cause: "C", proofOrigin: "typed-review", classificationId: "fixture:documentation-gap",
  reviewedAt: "2026-10-03", assertion: "researched-nondisclosure", rationale: "Fixture issuer nondisclosure.",
  sources: [{
    url: "https://issuer.example/disclosure", observedAt: "2026-10-03", datumAsOf: null,
    location: "transparency", excerpt: "The datum is not published.", assertion: "not disclosed",
  }],
  evidenceRefIds: ["evidence:doc"],
} satisfies V9EvidenceCauseProof;

function policyWithoutDocumentationClass() {
  const raw = structuredClone(candidatePolicyAsset) as unknown as V9MethodologyPolicy;
  delete raw.semantic.evidence.documentation;
  return loadV9MethodologyPolicy(raw);
}

function gap(overrides: {
  gapId: string;
  reasonCode: V9FactGapV3["reasonCode"];
  ownerDomain?: V9FactGapV3["ownerDomain"];
  policyRuleId?: string;
  path?: V9TypedFactPath;
  factorKey?: string | null;
  componentKey?: string;
  pillar?: V9QualityPillar;
  routeKey?: string | null;
  exposureId?: string | null;
  requiredDatum?: string;
  observationState?: V9FactGapV3["observationState"];
  causeProof?: V9EvidenceCauseProof;
  responsibility?: V9FactGapV3["responsibility"];
  message?: string;
}): V9FactGapV3 {
  const causeProof = overrides.causeProof ?? UNRESEARCHED;
  const path = overrides.path ?? (overrides.componentKey === undefined ? null : { kind: "local-component" as const, componentKey: overrides.componentKey });
  if (path === null) throw new Error(`Fixture gap ${overrides.gapId} needs a path or component key`);
  return createV9FactGapV3({
    gapId: overrides.gapId,
    reasonCode: overrides.reasonCode,
    ownerDomain: overrides.ownerDomain ?? "control",
    policyRuleId: overrides.policyRuleId ?? overrides.gapId,
    observationState: overrides.observationState ?? "missing",
    path,
    message: overrides.message ?? "Fixture documentation datum.",
    causeProof,
    responsibility: overrides.responsibility ?? v9EvidenceResponsibilityForCauseProof(causeProof),
    ...(overrides.componentKey === undefined ? {} : {
      causeScope: {
        pillar: overrides.pillar ?? "control",
        componentKey: overrides.componentKey,
        factorKey: overrides.factorKey ?? null,
        routeKey: overrides.routeKey ?? null,
        exposureId: overrides.exposureId ?? null,
        requiredDatum: overrides.requiredDatum ?? overrides.componentKey,
      },
    }),
  });
}

function control(overrides: {
  controlKey: string;
  economicLossScope?: V9DeploymentControlFactV2["economicLossScope"];
  materialSupplyShare: number | null;
  deploymentKey?: string;
}): V9DeploymentControlFactV2 {
  const scope = overrides.economicLossScope ?? "deployment";
  return {
    ...baseControl, controlKey: overrides.controlKey, deploymentKey: overrides.deploymentKey ?? "ethereum",
    scope: "deployment", controlKind: "bridge", economicLossScope: scope,
    claimImpairment: scope === "deployment" ? "bounded" : "none",
    materialSupplyShare: overrides.materialSupplyShare,
  };
}

function asset(overrides: Partial<V9DocumentationAssetFacts> = {}): V9DocumentationAssetFacts {
  return {
    assetId: baseFacts.assetId, archetype: baseFacts.archetype, controlStatus: baseFacts.controlStatus,
    controls: [], gaps: [],
    supply: { ...baseFacts.supply, selectedBridgeRoutes: [], selectedRouteSupplyShare: null, unknownRouteSupplyShare: null, unreviewedRouteSupplyShare: null },
    economicControlReview: baseFacts.economicControlReview, reserveExposures: [], exitRoutes: [],
    ...overrides,
  };
}

function witness(
  pillar: V9QualityPillar,
  evidenceLevel: V9DocumentationPillarWitness["evidenceLevel"],
  limitingCauseGapIds?: readonly string[],
): V9DocumentationPillarWitness {
  return { pillar, evidenceLevel, ...(limitingCauseGapIds === undefined ? {} : { limitingCauseGapIds }) };
}

function witnesses(
  entries: ReadonlyArray<readonly [V9QualityPillar, V9DocumentationPillarWitness["evidenceLevel"], (readonly string[])?]>,
): V9DocumentationPillarWitness[] {
  return entries.map(([pillar, evidenceLevel, limitingCauseGapIds]) => witness(pillar, evidenceLevel, limitingCauseGapIds));
}

function reserveExposure(weight: number): V9ReserveExposureFactV2[] {
  return [{
    ...backingExposure({ key: "reserve:row", weight, issuer: "issuer:fixture", policyRuleId: "reserve.row" }),
    classificationKey: "class:reserve-row", sourceGenerationId: "research:documentation-fixture",
    evidenceClass: "static-validated", name: "Fixture reserve row", issuerOrObligorKey: null,
    status: { ...backingKnownStatus("unused", "reserve.row"), evidenceRefIds: [] },
    failureDomains: [{ kind: "reserve-issuer", key: "issuer:fixture" }],
  }];
}

function mintReview(overrides: { reconciliation?: string; supervision?: string }) {
  return { ...baseFacts.economicControlReview, mint: { ...baseFacts.economicControlReview.mint, ...overrides } } as V9DocumentationAssetFacts["economicControlReview"];
}

describe("Safety Score v9 documentation classifier", () => {
  it("classifies a custody datum on a 0.5% non-binding control as no-scoring-path, never immaterial-deployment", () => {
    const custody = control({ controlKey: "bridge-meta:fixture", materialSupplyShare: 0.005 });
    const datum = gap({ gapId: "alpha:gap:control:bridge-meta:fixture:keyCustody", reasonCode: "unresolved-control-identity", componentKey: "control:bridge-meta:fixture", factorKey: "keyCustody" });
    expect(classifyV9DocumentationGap(POLICY, asset({ controls: [custody], gaps: [datum] }), datum)?.reason).toBe("no-scoring-path");
  });

  it("keeps a null deployment share, a global claim and a reserve claim outside immaterial-deployment", () => {
    for (const c of [
      control({ controlKey: "bridge-meta:null", materialSupplyShare: null }),
      control({ controlKey: "bridge-meta:global", economicLossScope: "global-claim", materialSupplyShare: 0.005 }),
      control({ controlKey: "bridge-meta:reserve", economicLossScope: "reserve-claim", materialSupplyShare: 0.005 }),
    ]) {
      const datum = gap({ gapId: `alpha:gap:control:${c.controlKey}:incidentState`, reasonCode: "unresolved-control-identity", componentKey: `control:${c.controlKey}`, factorKey: "incidentState" });
      expect(classifyV9DocumentationGap(POLICY, asset({ controls: [c], gaps: [datum] }), datum)).toBeNull();
    }
  });

  it("applies the 1% bar strictly: 0.009999 classifies, exactly 0.01 does not", () => {
    const inside = control({ controlKey: "bridge-meta:inside", materialSupplyShare: 0.009999 });
    const atBar = control({ controlKey: "bridge-meta:at-bar", materialSupplyShare: 0.01 });
    const insideGap = gap({ gapId: "alpha:gap:control:bridge-meta:inside:incidentState", reasonCode: "unresolved-control-identity", componentKey: "control:bridge-meta:inside", factorKey: "incidentState" });
    const atBarGap = gap({ gapId: "alpha:gap:control:bridge-meta:at-bar:incidentState", reasonCode: "unresolved-control-identity", componentKey: "control:bridge-meta:at-bar", factorKey: "incidentState" });
    const facts = asset({ controls: [inside, atBar], gaps: [insideGap, atBarGap] });
    expect(classifyV9DocumentationGap(POLICY, facts, insideGap)).toEqual({
      reason: "immaterial-deployment",
      threshold: { kind: "known-share-pct", value: 0.01, evidenceKind: "exact" },
      policyRef: "semantic.evidence.documentation.reasons.immaterial-deployment",
    });
    expect(classifyV9DocumentationGap(POLICY, facts, atBarGap)).toBeNull();
  });

  it("admits a reconciled upper bound below the bar and requires one at or above it", () => {
    const datum = gap({ gapId: "alpha:gap:control:bridge-meta:bounded:incidentState", reasonCode: "unresolved-control-identity", componentKey: "control:bridge-meta:bounded", factorKey: "incidentState" });
    const boundedControl = control({ controlKey: "bridge-meta:bounded", materialSupplyShare: null, deploymentKey: "base" });
    const partition = (baseShare: number) => ({
      ...baseFacts.supply,
      selectedBridgeRoutes: [
        { deploymentRouteKey: "base", supplyUsd: baseShare * 1_000_000, supplyShare: baseShare, reviewState: "selected-reviewed" as const },
        { deploymentRouteKey: "ambiguous-chain:alpha:ethereum", supplyUsd: (1 - baseShare) * 1_000_000, supplyShare: 1 - baseShare, reviewState: "selected-unresolved" as const },
      ],
      selectedRouteSupplyShare: baseShare, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 1 - baseShare,
    });
    expect(classifyV9DocumentationGap(POLICY, asset({ controls: [boundedControl], gaps: [datum], supply: partition(0.009) }), datum)?.threshold)
      .toEqual({ kind: "known-share-pct", value: 0.01, evidenceKind: "upper-bound" });
    expect(classifyV9DocumentationGap(POLICY, asset({ controls: [boundedControl], gaps: [datum], supply: partition(0.01) }), datum)).toBeNull();
  });

  it("classifies a non-binding access-only control but never a binding deployment control", () => {
    const accessOnly = control({ controlKey: "mint-meta:access", economicLossScope: "access-only", materialSupplyShare: 0 });
    const binding = control({ controlKey: "bridge-meta:dominant", materialSupplyShare: 0.2 });
    const accessGap = gap({ gapId: "alpha:gap:deployment-control:mint-meta:access", reasonCode: "scoped-control-question", path: { kind: "deployment-control", deploymentKey: "ethereum", controlKey: "mint-meta:access" } });
    const bindingGap = gap({ gapId: "alpha:gap:deployment-control:bridge-meta:dominant", reasonCode: "unresolved-control-identity", path: { kind: "deployment-control", deploymentKey: "ethereum", controlKey: "bridge-meta:dominant" } });
    const facts = asset({ controls: [accessOnly, binding], gaps: [accessGap, bindingGap] });
    expect(classifyV9DocumentationGap(POLICY, facts, accessGap)?.reason).toBe("immaterial-deployment");
    expect(classifyV9DocumentationGap(POLICY, facts, bindingGap)).toBeNull();
    expect(resolveV9DocumentationControl(facts, accessGap)?.controlKey).toBe("mint-meta:access");
  });

  it("classifies mint reconciliation/supervision only where the mint grade withholds the credit", () => {
    const reconciliation = gap({ gapId: "alpha:gap:economic-control:mint::reconciliation", reasonCode: "missing-mint-authority", componentKey: "economic-control:mint", factorKey: "reconciliation" });
    const supervision = gap({ gapId: "alpha:gap:economic-control:mint::supervision", reasonCode: "missing-mint-authority", componentKey: "economic-control:mint", factorKey: "supervision" });
    const unknown = asset({ gaps: [reconciliation, supervision], economicControlReview: mintReview({ reconciliation: "unknown", supervision: "unknown" }) });
    expect(classifyV9DocumentationGap(POLICY, unknown, reconciliation)?.reason).toBe("unknown-scores-as-no-credit");
    expect(classifyV9DocumentationGap(POLICY, unknown, supervision)?.reason).toBe("unknown-scores-as-no-credit");
    const credited = asset({ gaps: [reconciliation, supervision], economicControlReview: mintReview({ reconciliation: "periodic", supervision: "attestation-only" }) });
    expect(classifyV9DocumentationGap(POLICY, credited, reconciliation)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, credited, supervision)).toBeNull();
  });

  it("classifies a diagnostic datum but vetoes the sole-pillar-gate archetype and pillar-treated rows", () => {
    const access = gap({ gapId: "alpha:gap:access:transfer", reasonCode: "missing-access-review", componentKey: "access:transfer" });
    const archetype = gap({ gapId: "alpha:gap:mechanism-risk-review", reasonCode: "missing-archetype", path: { kind: "methodology", componentKey: "mechanism-risk-review" }, causeProof: CAUSE_C });
    const pillarTreated = gap({ gapId: "alpha:gap:route:redemption:output", reasonCode: "missing-same-notional-route", path: { kind: "optional-exit", routeKey: "redemption" }, factorKey: "output" });
    const facts = asset({ gaps: [access, archetype, pillarTreated] });
    expect(classifyV9DocumentationGap(POLICY, facts, access)?.reason).toBe("unscored-diagnostic");
    expect(classifyV9DocumentationGap(POLICY, facts, archetype)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, facts, pillarTreated)).toBeNull();
  });

  it("classifies the DEX coverage label only on a non-empty route inventory", () => {
    const coverage = gap({ gapId: "alpha:gap:exit-portfolio-coverage", reasonCode: "incomplete-dex-route-coverage", path: { kind: "local-component", componentKey: "exit-portfolio-coverage" }, observationState: "bounded-unknown" });
    expect(baseFacts.exitRoutes.length).toBeGreaterThan(0);
    expect(classifyV9DocumentationGap(POLICY, asset({ gaps: [coverage], exitRoutes: baseFacts.exitRoutes }), coverage)?.reason).toBe("coverage-label");
    expect(classifyV9DocumentationGap(POLICY, asset({ gaps: [coverage], exitRoutes: [] }), coverage)).toBeNull();
  });

  it("applies the reserve dust bar strictly and only to missing factors", () => {
    const dust = gap({ gapId: "alpha:gap:reserve:reserve:row:liquidity", reasonCode: "material-reserve-slice-unstructured", path: { kind: "collateral-exposure", exposureKey: "reserve:row" } });
    expect(classifyV9DocumentationGap(POLICY, asset({ gaps: [dust], reserveExposures: reserveExposure(0.00009999) }), dust)).toMatchObject({
      reason: "reserve-dust", threshold: { kind: "reserve-book-share", value: 0.0001 },
    });
    expect(classifyV9DocumentationGap(POLICY, asset({ gaps: [dust], reserveExposures: reserveExposure(0.0001) }), dust)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, asset({ gaps: [dust], reserveExposures: [] }), dust)).toBeNull();
  });

  it("keeps stale/partial reserve dust and non-C/U causes outside the class", () => {
    const partial = gap({ gapId: "alpha:gap:reserve:reserve:row:liquidity", reasonCode: "material-reserve-slice-unstructured", path: { kind: "collateral-exposure", exposureKey: "reserve:row" }, observationState: "bounded-unknown" });
    const dust = gap({ gapId: "alpha:gap:reserve:reserve:row:maturity", reasonCode: "material-reserve-slice-unstructured", path: { kind: "collateral-exposure", exposureKey: "reserve:row" }, causeProof: { cause: "D", adverseFactId: "adverse:fixture", evidenceRefIds: ["evidence:doc"] } });
    const facts = asset({ gaps: [partial, dust], reserveExposures: reserveExposure(0.000001) });
    expect(classifyV9DocumentationGap(POLICY, facts, partial)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, facts, dust)).toBeNull();
  });

  it("classifies nothing when the policy block is absent and exposes the same result through both helpers", () => {
    const withoutBlock = policyWithoutDocumentationClass();
    const custody = gap({ gapId: "alpha:gap:control:bridge-meta:fixture:keyCustody", reasonCode: "unresolved-control-identity", componentKey: "control:bridge-meta:fixture", factorKey: "keyCustody" });
    const facts = asset({ controls: [control({ controlKey: "bridge-meta:fixture", materialSupplyShare: 0.5 })], gaps: [custody] });
    expect(classifyV9DocumentationGap(withoutBlock, facts, custody)).toBeNull();
    expect(documentationGapIds(withoutBlock, facts).size).toBe(0);
    expect(documentationGapIds(POLICY, facts).get(custody.gapId)?.reason).toBe("no-scoring-path");
    expect(isV9DocumentationDatum(POLICY, facts, custody)).toBe(true);
  });
});

describe("Safety Score v9 documentation-only pillar annotation", () => {
  const localGap = gap({ gapId: "alpha:gap:access:transfer", reasonCode: "missing-access-review", componentKey: "access:transfer" });
  const undocumentable = gap({ gapId: "alpha:gap:bridge-supply", reasonCode: "missing-bridge-routes", componentKey: "bridge-materiality:alpha" });
  const localDocumentationGapIds = new Set(documentationGapIds(POLICY, asset({ gaps: [localGap, undocumentable] })).keys());
  const foreign = ["beta:gap:heredoc"];

  it("lists a limited pillar whose every witness is documentation, including inherited ids", () => {
    expect(documentationOnlyLimitedPillars({
      envelope: POLICY, localDocumentationGapIds, foreignDocumentationGapIds: foreign,
      pillars: witnesses([["control", "limited", [localGap.gapId]], ["exit", "limited", [...foreign]]]),
    })).toEqual(["control", "exit"]);
  });

  it("never lists an empty witness list, a non-limited pillar, one non-documentation witness or an unresolved id", () => {
    expect(documentationOnlyLimitedPillars({
      envelope: POLICY, localDocumentationGapIds,
      pillars: witnesses([["backing", "limited", []], ["exit", "adequate", [localGap.gapId]], ["control", "limited", [undocumentable.gapId]]]),
    })).toEqual([]);
    expect(documentationOnlyLimitedPillars({
      envelope: POLICY, localDocumentationGapIds, foreignDocumentationGapIds: foreign,
      pillars: witnesses([["backing", "limited", [localGap.gapId, "gamma:gap:nowhere"]], ["control", "limited", [localGap.gapId, undocumentable.gapId]], ["exit", "limited", ["gamma:gap:nowhere"]]]),
    })).toEqual([]);
  });
});

describe("Safety Score v9 documentation pricing boundaries", () => {
  const DOCUMENTATION = POLICY.policy.semantic.evidence.documentation;
  if (DOCUMENTATION === undefined) throw new Error("The candidate policy must author the documentation block");

  const factsFor = (overrides: Partial<V9DocumentationAssetFacts> & Pick<V9DocumentationAssetFacts, "gaps">) =>
    asset({ supply: baseFacts.supply, exitRoutes: baseFacts.exitRoutes, ...overrides });

  const reserveFactorGap = (gapId: string, exposureKey: string) => gap({
    gapId, reasonCode: "material-reserve-slice-unstructured", ownerDomain: "backing", policyRuleId: "v9.backing.reserve-composition",
    path: { kind: "collateral-exposure", exposureKey }, message: "The exact reserve factor is missing.",
    pillar: "backing", componentKey: "reserve-residual", factorKey: "liquidity", exposureId: exposureKey, requiredDatum: "reserveClassification",
  });

  const missingExposure = (key: string, weight: number, gapId: string): V9ReserveExposureFactV2 => ({
    ...backingExposure({ key, weight }),
    status: { ...backingKnownStatus(`attempt:${key}`), observationState: "missing", evidenceRefIds: [], gapIds: [gapId] },
  });

  const coverageGap = () => gap({
    gapId: "alpha:gap:exit-portfolio-coverage", reasonCode: "incomplete-dex-route-coverage", ownerDomain: "exit",
    policyRuleId: "v9.exit.same-notional-route", observationState: "bounded-unknown", responsibility: "producer-failed",
    path: { kind: "local-component", componentKey: "exit-portfolio-coverage" }, message: "The DEX exit surface is not fully observed.",
    pillar: "exit", componentKey: "exit-portfolio-coverage", requiredDatum: "dex-route-coverage",
  });

  const unresolvedOutputGap = (routeKey: string) => gap({
    gapId: `alpha:gap:route:${routeKey}:output`, reasonCode: "unresolved-exit-output", ownerDomain: "exit",
    policyRuleId: "v9.exit.same-notional-route", path: { kind: "optional-exit", routeKey },
    message: "The route output is unresolved.", pillar: "exit", componentKey: `exit-route:${routeKey}`,
    factorKey: "output", routeKey, requiredDatum: "output",
  });

  const admittedRouteKeys = (args: Parameters<typeof evaluateV9Exit>[0]): ReadonlySet<string> =>
    new Set(evaluateV9Exit(args, POLICY).routes.filter((route) => route.included).map((route) => route.routeKey));

  it("classifies strictly below 1e-4 of the book and leaves the bar itself priced", () => {
    expect(DOCUMENTATION.reserveDustBookSharePct).toBe(0.01);
    const dust = reserveFactorGap("alpha:gap:reserve:dust:liquidity", "exposure:dust");
    const atBar = reserveFactorGap("alpha:gap:reserve:at-bar:liquidity", "exposure:at-bar");
    const above = reserveFactorGap("alpha:gap:reserve:above:maturity", "exposure:above");
    const facts = factsFor({
      gaps: [dust, atBar, above],
      reserveExposures: [
        backingExposure({ key: "exposure:cash", weight: 0.9 }),
        missingExposure("exposure:dust", 0.00009999, dust.gapId),
        missingExposure("exposure:at-bar", 0.0001, atBar.gapId),
        missingExposure("exposure:above", 0.0002, above.gapId),
      ],
    });
    expect(classifyV9DocumentationGap(POLICY, facts, dust)).toEqual({
      reason: "reserve-dust", policyRef: "semantic.evidence.documentation.reasons.reserve-dust",
      threshold: { kind: "reserve-book-share", value: 0.0001 },
    });
    expect(classifyV9DocumentationGap(POLICY, facts, atBar)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, facts, above)).toBeNull();
    expect([...documentationGapIds(POLICY, facts).keys()]).toEqual([dust.gapId]);

    const priced = evaluateV9ReserveExposures(backingAsset(facts.reserveExposures, facts.gaps), POLICY);
    expect(priced.contributions.find((row) => row.componentKey === "reserve:exposure:dust")?.wholeAssetWeight).toBe(0.00009999);
    expect(priced.contributions.find((row) => row.componentKey === "reserve:exposure:at-bar")?.wholeAssetWeight).toBe(0.0001);
  });

  it("keeps every reserve contribution and the input byte-identical across classification", () => {
    const dust = reserveFactorGap("alpha:gap:reserve:dust:liquidity", "exposure:dust");
    const known = reserveFactorGap("alpha:gap:reserve:row:liquidity", "exposure:row");
    const reserveExposures = [
      backingExposure({ key: "exposure:cash", weight: 0.7 }),
      missingExposure("exposure:dust", 0.00009, dust.gapId),
      missingExposure("exposure:row", 0.29991, known.gapId),
    ];
    const input = backingAsset(reserveExposures, [dust, known]);
    const inputBefore = stableJsonStringifyV1(input);
    const before = evaluateV9ReserveExposures(input, POLICY);
    expect(before.contributions.map((row) => row.componentKey)).toContain("reserve:exposure:dust");
    expect([...documentationGapIds(POLICY, factsFor({ gaps: [dust, known], reserveExposures })).keys()]).toEqual([dust.gapId]);

    const after = evaluateV9ReserveExposures(input, POLICY);
    expect(after).toEqual(before);
    expect(stableJsonStringifyV1(input)).toBe(inputBefore);
    expect(after.contributions.find((row) => row.componentKey === "reserve:exposure:dust")).toMatchObject({
      wholeAssetWeight: 0.00009, scoringDisposition: before.contributions.find((row) => row.componentKey === "reserve:exposure:dust")?.scoringDisposition,
    });
  });

  it("never prices the coverage label and keeps the same routes scored", () => {
    const g = coverageGap();
    const route = makeExitRoute();
    const reviewed = evaluateV9Exit({ circulatingUsd: 5_000_000, portfolioStatus: "reviewed-complete", portfolioFactStatus: backingKnownStatus("dex-census"), routes: [route] }, POLICY);
    const incomplete = evaluateV9Exit({
      circulatingUsd: 5_000_000, portfolioStatus: "incomplete",
      portfolioFactStatus: { ...backingKnownStatus("dex-census"), observationState: "bounded-unknown", evidenceRefIds: [], gapIds: [g.gapId] },
      gaps: [g], routes: [route],
    }, POLICY);
    expect(incomplete.routes).toEqual(reviewed.routes);
    expect(incomplete.score).toBe(reviewed.score);
    expect(incomplete.causeGapIds).toContain(g.gapId);
  });

  it("keeps the zero-route inventory open because completing coverage there arms the adverse floor", () => {
    const g = coverageGap();
    const provenEmpty = evaluateV9Exit({ circulatingUsd: 5_000_000, portfolioStatus: "reviewed-complete", portfolioFactStatus: backingKnownStatus("dex-census"), routes: [] }, POLICY);
    const undocumented = evaluateV9Exit({
      circulatingUsd: 5_000_000, portfolioStatus: "incomplete",
      portfolioFactStatus: { ...backingKnownStatus("dex-census"), observationState: "bounded-unknown", evidenceRefIds: [], gapIds: [g.gapId] },
      gaps: [g], routes: [],
    }, POLICY);
    expect(provenEmpty).toMatchObject({ score: 0, aggregationDisposition: "included" });
    expect(undocumented.score).not.toBe(0);
    expect(classifyV9DocumentationGap(POLICY, factsFor({ gaps: [g], exitRoutes: [] }), g)).toBeNull();
  });

  it("classifies a route-scoped diagnostic only on a route the evaluator admitted", () => {
    const routeKey = "redemption:issuer";
    const g = unresolvedOutputGap(routeKey);
    const excluded = admittedRouteKeys({ circulatingUsd: 5_000_000, portfolioStatus: "reviewed-complete", routes: [makeExitRoute({ outputResolved: false })], gaps: [g] });
    const admitted = admittedRouteKeys({ circulatingUsd: 5_000_000, portfolioStatus: "reviewed-complete", routes: [makeExitRoute()], gaps: [g] });
    expect(excluded.has(routeKey)).toBe(false);
    expect(admitted.has(routeKey)).toBe(true);
    expect(classifyV9DocumentationGap(POLICY, factsFor({ gaps: [g], admittedExitRouteKeys: excluded }), g)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, factsFor({ gaps: [g], admittedExitRouteKeys: admitted }), g)?.reason).toBe("unscored-diagnostic");
    expect(classifyV9DocumentationGap(POLICY, factsFor({ gaps: [g] }), g)).toBeNull();
  });
});

interface MutableFactSetCore {
  assets: Array<{ assetId: string; gaps: V9FactGapV3[]; economicControlReview: { mint: { status: V9FactStatusV2; [key: string]: unknown }; [key: string]: unknown }; [key: string]: unknown }>;
  [key: string]: unknown;
}

function fixtureWithDocumentationWitness() {
  const { v9FactSetDigest: _digest, ...core } = JSON.parse(JSON.stringify(compiledBase)) as MutableFactSetCore;
  const alpha = core.assets.find((entry) => entry.assetId === "alpha")!;
  const custody = gap({
    gapId: "alpha:gap:economic-control:mint:keyCustody", reasonCode: "unresolved-control-identity",
    policyRuleId: "control.mint.review", observationState: "bounded-unknown",
    componentKey: "economic-control:mint", factorKey: "keyCustody",
    message: "Fixture custody question has no scoring reader.",
  });
  alpha.gaps.push(custody);
  alpha.economicControlReview.mint.status = createV9FactStatus({
    applicability: requiredV9Applicability("control.mint.review"), observationState: "bounded-unknown",
    evidenceRefIds: ["evidence:base"], gapIds: [custody.gapId],
  });
  const compiled = compileV9FactSetV3(core);
  return { compiled, asset: compiled.assets.find((entry) => entry.assetId === "alpha") as V9DocumentationAssetFacts, gap: custody };
}

function scoringProjection(trace: V9ProductionScoreTrace) {
  const { policyId: _policyId, policyDigest: _policyDigest, ...rest } = trace;
  return rest;
}

function evaluatedProjection(result: Readonly<V9EvaluatedSet>) {
  return result.assets.map((entry) => ({
    assetId: entry.assetId,
    pillars: PILLARS.map((pillar) => entry.scoreInput.pillars[pillar]),
    trace: scoringProjection(entry.trace),
    dependencyInputs: entry.dependencyInputs,
  }));
}

describe("Safety Score v9 documentation class — fail-closed card annotation", () => {
  const { compiled, asset: alphaDocAsset, gap: custodyGap } = fixtureWithDocumentationWitness();
  const nonDocumentationGap = gap({
    gapId: "alpha:gap:bridge-materiality", reasonCode: "missing-bridge-routes", policyRuleId: "bridge.materiality",
    path: { kind: "local-component", componentKey: "bridge-materiality:alpha" }, message: "Fixture bridge-materiality question stays required.",
  });
  const unresolvedId = "gamma:gap:no-such-gap";
  const inheritedGap = gap({
    gapId: "beta:gap:inherited-custody", reasonCode: "unresolved-control-identity", policyRuleId: "control.beta.review",
    observationState: "bounded-unknown", componentKey: "control:beta", factorKey: "keyCustody",
    requiredDatum: "control.beta.review", message: "Fixture inherited custody question has no scoring reader.",
  });
  const facts: V9DocumentationAssetFacts = { ...alphaDocAsset, gaps: [...alphaDocAsset.gaps, nonDocumentationGap] };
  const betaRaw = compiled.assets.find((row) => row.assetId === "beta")!;
  const betaFacts: V9DocumentationAssetFacts = { ...(betaRaw as V9DocumentationAssetFacts), gaps: [...betaRaw.gaps, inheritedGap] };
  const gapIds = collectV9DocumentationGapIds(POLICY, [facts, betaFacts]);
  const localDocIds = new Set(collectV9DocumentationGapIds(POLICY, [facts]).keys());
  const openEvidenceCounter = createV9OpenEvidenceCounter(
    [...compiled.assets, betaFacts],
    (candidate) => gapIds.get(candidate.gapId)?.reason ?? null,
  );
  for (const evaluatedAsset of evaluateV9FactSet(compiled, POLICY).assets) openEvidenceCounter.add(evaluatedAsset);
  const openEvidence = openEvidenceCounter.finish();

  function publishedAnnotation(pillars: readonly V9DocumentationPillarWitness[]): V9OpenEvidenceByCard {
    const carriers = buildV9DocumentationCarriers({
      envelope: POLICY, gapIds, cards: [{ assetId: facts.assetId, localDocumentationGapIds: localDocIds, pillars }], openEvidence,
    });
    return carriers.openEvidence.byCard.find((entry) => entry.id === facts.assetId)!;
  }

  it("classifies the fixture witness as documentation and not the bridge-materiality gap", () => {
    expect(gapIds.get(custodyGap.gapId)?.reason).toBe("no-scoring-path");
    expect(gapIds.has(nonDocumentationGap.gapId)).toBe(false);
    expect(gapIds.get(inheritedGap.gapId)?.reason).toBe("no-scoring-path");
    expect(compiled.assets.find((row) => row.assetId === "alpha")!.gaps.some((row) => row.gapId === custodyGap.gapId)).toBe(true);
  });

  it("lists a limited pillar whose every local witness is documentation", () => {
    const card = publishedAnnotation(witnesses([["control", "limited", [custodyGap.gapId]]]));
    expect(card.documentationOnlyLimited).toEqual(["control"]);
    expect(V9OpenEvidenceByCardSchema.parse(card)).toEqual(card);
  });

  it("lists a limited pillar whose every witness is documentation inherited via foreignCauseGaps", () => {
    expect(publishedAnnotation(witnesses([["exit", "limited", [inheritedGap.gapId]]])).documentationOnlyLimited).toEqual(["exit"]);
  });

  it.each([
    ["a pillar with one non-documentation witness", witnesses([["control", "limited", [custodyGap.gapId, nonDocumentationGap.gapId]]])],
    ["the arcusdc-galaxy Exit shape: limited with an empty limitingCauseGapIds list", witnesses([["exit", "limited", []]])],
    ["a pillar missing limitingCauseGapIds even when causeGapIds has documentation", [{ ...makeV9Pillar(70, { evidenceLevel: "limited", limitedEvidenceCauses: ["U"], causeGapIds: [custodyGap.gapId] }), pillar: "control" as const }]],
    ["a witness that resolves to no local or foreign gap", witnesses([["backing", "limited", [unresolvedId]]])],
    ["a mix of documentation and unresolved ids", witnesses([["control", "limited", [custodyGap.gapId, unresolvedId]]])],
    ["a non-limited pillar", witnesses([["control", "strong", [custodyGap.gapId]], ["control", "adequate", [custodyGap.gapId]], ["control", "insufficient", [custodyGap.gapId]]])],
  ])("never lists %s", (_label, pillarList) => {
    expect(publishedAnnotation(pillarList).documentationOnlyLimited).toBeUndefined();
  });

  it("publishes only resolvable documentation ids and no empty annotation", () => {
    const carriers = buildV9DocumentationCarriers({
      envelope: POLICY, gapIds,
      cards: [{ assetId: facts.assetId, localDocumentationGapIds: localDocIds, pillars: witnesses([["exit", "limited", []]]) }],
      openEvidence,
    });
    expect(carriers.causeGapIds).toEqual([...new Set([custodyGap.gapId, inheritedGap.gapId])].sort());
    expect(carriers.documentationOnlyLimited.size).toBe(0);
    expect(carriers.openEvidence.byCard.every((entry) => entry.documentationOnlyLimited === undefined)).toBe(true);
  });
});

describe("Safety Score v9 documentation class — scoring invariants", () => {
  const on = POLICY;
  const off = policyWithoutDocumentationClass();

  it("keeps the class real in the on run and absent in the off run", () => {
    const { asset: docAsset, gap: docGap } = fixtureWithDocumentationWitness();
    expect(documentationGapIds(on, docAsset).get(docGap.gapId)?.reason).toBe("no-scoring-path");
    expect(documentationGapIds(off, docAsset).size).toBe(0);
  });

  it("leaves evidence level, causes, witnesses, dependents, scores and grades byte-identical", () => {
    const { compiled, asset: docAsset, gap: docGap } = fixtureWithDocumentationWitness();
    const withClass = evaluateV9FactSet(compiled, on);
    const withoutClass = evaluateV9FactSet(compiled, off);

    expect(evaluatedProjection(withClass)).toEqual(evaluatedProjection(withoutClass));
    expect(stringifyFixture(evaluatedProjection(withClass))).toBe(stringifyFixture(evaluatedProjection(withoutClass)));

    const controlPillar = withClass.assets.find((row) => row.assetId === "alpha")!.scoreInput.pillars.control;
    expect(controlPillar.limitingCauseGapIds).toContain(docGap.gapId);
    expect(controlPillar.limitedEvidenceCauses.length).toBeGreaterThan(0);
    expect(controlPillar.evidenceLevel).toBe("limited");
    expect(documentationGapIds(on, docAsset).get(docGap.gapId)?.reason).toBe("no-scoring-path");
  });

  it("keeps dependents' propagated cause and boundedUnknown byte-identical", () => {
    const { compiled } = fixtureWithDocumentationWitness();
    const withClass = evaluateV9FactSet(compiled, on);
    const withoutClass = evaluateV9FactSet(compiled, off);

    const dependents = (result: Readonly<V9EvaluatedSet>) => result.assets
      .map((row) => ({ assetId: row.assetId, dependencyInputs: row.dependencyInputs }))
      .sort((left, right) => left.assetId.localeCompare(right.assetId));
    expect(stringifyFixture(dependents(withClass))).toBe(stringifyFixture(dependents(withoutClass)));

    const alpha = withClass.assets.find((row) => row.assetId === "alpha")!;
    const roleInputs = alpha.dependencyInputs.roleInputs ?? [];
    expect(alpha.dependencyInputs.basket.length).toBeGreaterThan(0);
    expect(roleInputs.length).toBeGreaterThan(0);
    expect(roleInputs.every((row) => typeof row.boundedUnknown === "boolean")).toBe(true);
  });

  it("keeps the premium decision byte-identical when the only limited witness is documentation", () => {
    const raw = structuredClone(candidatePolicyAsset) as unknown as V9MethodologyPolicy;
    raw.semantic.formula.assetPremiums = [{
      assetId: "premium-fixture", kind: "market-anchor-longevity", label: "Fixture premium",
      points: 12, maximumPublishedScore: 87, minimumTrackRecordMonths: 120, requiredMarketRank: 1,
      minimumExitScore: 70, requiredEvidenceLevel: "adequate",
    }];
    const premiumOn = loadV9MethodologyPolicy(raw);
    delete raw.semantic.evidence.documentation;
    const premiumOff = loadV9MethodologyPolicy(raw);

    const { gap: docGap } = fixtureWithDocumentationWitness();
    const eligible = (overrides: Parameters<typeof makeV9ProductionScoreInput>[0] = {}) => makeV9ProductionScoreInput({
      assetId: "premium-fixture", marketRank: 1, trackRecordMonths: 120,
      pillars: {
        backing: makeV9Pillar(80, { evidenceLevel: "adequate" }),
        exit: makeV9Pillar(80, { evidenceLevel: "adequate" }),
        control: makeV9Pillar(80, { evidenceLevel: "limited", limitedEvidenceCauses: ["U"], limitingCauseGapIds: [docGap.gapId] }),
      },
      ...overrides,
    });

    const onTrace = scoreV9EvaluatedAsset(eligible(), premiumOn);
    const offTrace = scoreV9EvaluatedAsset(eligible(), premiumOff);
    expect(stringifyFixture(scoringProjection(onTrace))).toBe(stringifyFixture(scoringProjection(offTrace)));
    expect(onTrace.scoreAdjustments).toEqual([]);
    expect(onTrace.finalScore).toBe(offTrace.finalScore);
    expect(onTrace.finalGrade).toBe(offTrace.finalGrade);

    const granted = (policy: typeof premiumOn) => scoreV9EvaluatedAsset(eligible({
      pillars: {
        backing: makeV9Pillar(80, { evidenceLevel: "adequate" }),
        exit: makeV9Pillar(80, { evidenceLevel: "adequate" }),
        control: makeV9Pillar(80, { evidenceLevel: "adequate" }),
      },
    }), policy);
    const grantedOn = granted(premiumOn);
    const grantedOff = granted(premiumOff);
    expect(grantedOn.scoreAdjustments).toEqual([expect.objectContaining({ source: "asset-premium", label: "Fixture premium" })]);
    expect(stringifyFixture(scoringProjection(grantedOn))).toBe(stringifyFixture(scoringProjection(grantedOff)));
    expect(grantedOn.finalScore).toBe(grantedOff.finalScore);
    expect(grantedOn.finalGrade).toBe(grantedOff.finalGrade);
  });
});

describe("Safety Score v9 documentation carriers — whole-block publication", () => {
  const datum = (assetId: string, controlKey: string, factorKey: string) => gap({
    gapId: `${assetId}:gap:control:${controlKey}:${factorKey}`, reasonCode: "unresolved-control-identity",
    policyRuleId: `${assetId}:control:${controlKey}:${factorKey}`, componentKey: `control:${controlKey}`, factorKey,
  });
  const assetFacts = (assetId: string, controls: V9DeploymentControlFactV2[], gaps: V9FactGapV3[]) =>
    asset({ assetId, controls, gaps, supply: baseFacts.supply });

  function evidence(byCard: V9OpenEvidence["byCard"]): V9OpenEvidence {
    const questions = byCard.reduce((sum, entry) => sum + entry.openBucketQuestionsCarried, 0);
    return {
      semantics: "open-question-v1",
      totals: { questions, open: questions, issuer: 0, documentation: 0, obligations: questions },
      owners: questions === 0 ? [] : [{ responsibility: "unresearched", questions, obligations: questions }],
      reasons: [],
      documentation: { questions: 0, datums: 0, facts: 0, reasons: [] },
      issuer: { questions: 0, assets: 0, oldestReviewedAtSec: null, newestReviewedAtSec: null },
      byCard,
    };
  }
  const card = (id: string, openQuestions: number): V9OpenEvidence["byCard"][number] => ({
    id, openBucketQuestionsCarried: openQuestions, inheritedOpenBucketQuestionsCarried: 0,
    openBucketObligationsCarried: openQuestions, documentationObligationsCarried: 0,
  });

  const smallDatum = datum("alpha", "bridge-meta:small", "incidentState");
  const largeDatum = datum("alpha", "bridge-meta:large", "incidentState");
  const alpha = assetFacts("alpha", [
    control({ controlKey: "bridge-meta:small", materialSupplyShare: 0.005 }),
    control({ controlKey: "bridge-meta:large", materialSupplyShare: 0.02 }),
  ], [smallDatum, largeDatum]);
  const betaDatum = datum("beta", "bridge-meta:small", "incidentState");
  const beta = assetFacts("beta", [control({ controlKey: "bridge-meta:small", materialSupplyShare: 0.005 })], [betaDatum]);
  const gamma = assetFacts("gamma", [], []);
  const classifiedCard = (docAsset: V9DocumentationAssetFacts) => ({
    assetId: docAsset.assetId,
    localDocumentationGapIds: new Set(collectV9DocumentationGapIds(POLICY, [docAsset]).keys()),
  });

  it("annotates only documentation-only limited pillars and leaves the rest of the block untouched", () => {
    const gapIds = collectV9DocumentationGapIds(POLICY, [alpha, beta]);
    expect([...gapIds.keys()].sort()).toEqual([smallDatum.gapId, betaDatum.gapId].sort());

    const block = evidence([card("alpha", 1), card("beta", 1), card("gamma", 0)]);
    const cards: V9DocumentationCarrierCard[] = [
      { ...classifiedCard(alpha), pillars: witnesses([["backing", "strong", [smallDatum.gapId]], ["control", "limited", [smallDatum.gapId]], ["exit", "limited", []]]) },
      { ...classifiedCard(beta), pillars: [witness("control", "limited", [betaDatum.gapId])] },
      { ...classifiedCard(gamma), pillars: [witness("backing", "limited", [])] },
    ];
    const carriers = buildV9DocumentationCarriers({ envelope: POLICY, gapIds, cards, openEvidence: block });
    expect(carriers.documentationOnlyLimited.get("alpha")).toEqual(["control"]);
    expect(carriers.documentationOnlyLimited.get("beta")).toEqual(["control"]);
    expect(carriers.documentationOnlyLimited.has("gamma")).toBe(false);
    expect(carriers.causeGapIds).toEqual([smallDatum.gapId, betaDatum.gapId].sort());
    expect(carriers.openEvidence.byCard).toEqual([
      { ...block.byCard[0]!, documentationOnlyLimited: ["control"] },
      { ...block.byCard[1]!, documentationOnlyLimited: ["control"] },
      block.byCard[2],
    ]);
    expect(V9OpenEvidenceSchema.safeParse(carriers.openEvidence).success).toBe(true);
    expect(block.byCard[0]!.documentationOnlyLimited).toBeUndefined();
  });

  it("publishes only the union it was given and still resolves local witnesses on the card", () => {
    const localOnly = buildV9DocumentationCarriers({
      envelope: POLICY, gapIds: new Map(),
      cards: [{ ...classifiedCard(alpha), pillars: [witness("control", "limited", [smallDatum.gapId])] }],
      openEvidence: evidence([card("alpha", 1)]),
    });
    expect(localOnly.causeGapIds).toEqual([]);
    expect(localOnly.documentationOnlyLimited.get("alpha")).toEqual(["control"]);

    const undocumented = buildV9DocumentationCarriers({
      envelope: POLICY, gapIds: new Map(),
      cards: [{ ...classifiedCard(alpha), pillars: [witness("control", "limited", [largeDatum.gapId])] }],
      openEvidence: evidence([card("alpha", 1)]),
    });
    expect(undocumented.documentationOnlyLimited.size).toBe(0);

    const absent = buildV9DocumentationCarriers({
      envelope: POLICY, gapIds: collectV9DocumentationGapIds(POLICY, [alpha]),
      cards: [{ ...classifiedCard(alpha), pillars: [witness("control", "limited", [smallDatum.gapId])] }],
      openEvidence: evidence([]),
    });
    expect(absent.documentationOnlyLimited.get("alpha")).toEqual(["control"]);
    expect(absent.openEvidence.byCard).toEqual([]);
  });
});
