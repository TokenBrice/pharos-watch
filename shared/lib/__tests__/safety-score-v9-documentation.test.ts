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
import {
  asset as backingAsset,
  exposure as backingExposure,
  knownStatus as backingKnownStatus,
} from "./safety-score-v9-backing.test-support";
import { makeExitRoute } from "./safety-score-v9-exit.test-support";
import {
  V9OpenEvidenceByCardSchema,
  V9OpenEvidenceSchema,
  type V9OpenEvidence,
  type V9OpenEvidenceByCard,
} from "../../types/safety-score-v9-open-evidence";
import { createV9FactStatus, requiredV9Applicability } from "../safety-score-v9/evidence";
import { evaluateV9FactSet, type V9EvaluatedSet } from "../safety-score-v9/evaluate-set";
import { countV9OpenEvidence } from "../safety-score-v9/open-questions";
import {
  buildV9DocumentationCarriers,
  collectV9DocumentationGapIds,
  type V9DocumentationCarrierCard,
} from "../safety-score-v9/public";
import { scoreV9EvaluatedAsset, type V9ProductionScoreTrace } from "../safety-score-v9/score";
import { makeV9Pillar, makeV9ProductionScoreInput } from "./safety-score-v9-score.test-support";

const compiled = compileNativeV3FactSet(coreFixture());
const baseFacts = compiled.assets.find((asset) => asset.assetId === "alpha") as V9AssetFactsV3;
const baseControl = baseFacts.controls[0]!;

const CAUSE_C = {
  cause: "C",
  proofOrigin: "typed-review",
  classificationId: "fixture:documentation-gap",
  reviewedAt: "2026-10-03",
  assertion: "researched-nondisclosure",
  rationale: "Fixture issuer nondisclosure.",
  sources: [{
    url: "https://issuer.example/disclosure",
    observedAt: "2026-10-03",
    datumAsOf: null,
    location: "transparency",
    excerpt: "The datum is not published.",
    assertion: "not disclosed",
  }],
  evidenceRefIds: ["evidence:doc"],
} satisfies V9EvidenceCauseProof;

function gap(overrides: {
  gapId: string;
  reasonCode: V9FactGapV3["reasonCode"];
  path?: V9TypedFactPath;
  factorKey?: string | null;
  componentKey?: string;
  observationState?: V9FactGapV3["observationState"];
  causeProof?: V9EvidenceCauseProof;
}): V9FactGapV3 {
  const causeProof = overrides.causeProof ?? { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] as [] };
  const path = overrides.path ?? (overrides.componentKey === undefined
    ? null
    : { kind: "local-component" as const, componentKey: overrides.componentKey });
  if (path === null) throw new Error(`Fixture gap ${overrides.gapId} needs a path or component key`);
  return createV9FactGapV3({
    gapId: overrides.gapId,
    reasonCode: overrides.reasonCode,
    ownerDomain: "control",
    policyRuleId: overrides.gapId,
    observationState: overrides.observationState ?? "missing",
    path,
    message: "Fixture documentation datum.",
    causeProof,
    responsibility: v9EvidenceResponsibilityForCauseProof(causeProof),
    ...(overrides.componentKey === undefined ? {} : {
      causeScope: {
        pillar: "control",
        componentKey: overrides.componentKey,
        factorKey: overrides.factorKey ?? null,
        routeKey: null,
        exposureId: null,
        requiredDatum: overrides.componentKey,
      },
    }),
  });
}

function control(overrides: {
  controlKey: string;
  economicLossScope: V9DeploymentControlFactV2["economicLossScope"];
  materialSupplyShare: number | null;
  deploymentKey?: string;
}): V9DeploymentControlFactV2 {
  return {
    ...baseControl,
    controlKey: overrides.controlKey,
    deploymentKey: overrides.deploymentKey ?? "ethereum",
    scope: "deployment",
    controlKind: "bridge",
    economicLossScope: overrides.economicLossScope,
    claimImpairment: overrides.economicLossScope === "deployment" ? "bounded" : "none",
    materialSupplyShare: overrides.materialSupplyShare,
  };
}

function asset(overrides: Partial<V9DocumentationAssetFacts> = {}): V9DocumentationAssetFacts {
  return {
    assetId: baseFacts.assetId,
    archetype: baseFacts.archetype,
    controlStatus: baseFacts.controlStatus,
    controls: [],
    gaps: [],
    supply: { ...baseFacts.supply, selectedBridgeRoutes: [], selectedRouteSupplyShare: null,
      unknownRouteSupplyShare: null, unreviewedRouteSupplyShare: null },
    economicControlReview: baseFacts.economicControlReview,
    reserveExposures: [],
    exitRoutes: [],
    ...overrides,
  };
}

function reserveExposure(weight: number): V9ReserveExposureFactV2[] {
  return [{
    exposureKey: "reserve:row",
    classificationKey: "class:reserve-row",
    sourceGenerationId: "research:documentation-fixture",
    provenance: "curated",
    evidenceClass: "static-validated",
    status: {
      applicability: { state: "required", policyRuleId: "reserve.row", rationale: null, gapId: null },
      observationState: "known",
      evidenceRefIds: [],
      gapIds: [],
    },
    name: "Fixture reserve row",
    weight,
    trackedAssetId: null,
    assetClass: "cash",
    issuerOrObligorKey: null,
    riskFactors: [],
    liquidityHorizon: "immediate",
    maturityDaysMax: null,
    failureDomains: [{ kind: "reserve-issuer", key: "issuer:fixture" }],
  }];
}

function mintReview(overrides: { reconciliation?: string; supervision?: string }) {
  return {
    ...baseFacts.economicControlReview,
    mint: {
      ...baseFacts.economicControlReview.mint,
      ...overrides,
    },
  } as V9DocumentationAssetFacts["economicControlReview"];
}

const POLICY = V9_CANDIDATE_POLICY_V1;

describe("Safety Score v9 documentation classifier", () => {
  it("classifies a custody datum on a 0.5% non-binding control as no-scoring-path, never immaterial-deployment", () => {
    const custody = control({ controlKey: "bridge-meta:fixture", economicLossScope: "deployment", materialSupplyShare: 0.005 });
    const datum = gap({
      gapId: "alpha:gap:control:bridge-meta:fixture:keyCustody",
      reasonCode: "unresolved-control-identity",
      componentKey: "control:bridge-meta:fixture",
      factorKey: "keyCustody",
    });
    const facts = asset({ controls: [custody], gaps: [datum] });
    expect(classifyV9DocumentationGap(POLICY, facts, datum)?.reason).toBe("no-scoring-path");
  });

  it("keeps a null deployment share, a global claim and a reserve claim outside immaterial-deployment", () => {
    const cases: V9DeploymentControlFactV2[] = [
      control({ controlKey: "bridge-meta:null", economicLossScope: "deployment", materialSupplyShare: null }),
      control({ controlKey: "bridge-meta:global", economicLossScope: "global-claim", materialSupplyShare: 0.005 }),
      control({ controlKey: "bridge-meta:reserve", economicLossScope: "reserve-claim", materialSupplyShare: 0.005 }),
    ];
    for (const c of cases) {
      const datum = gap({
        gapId: `alpha:gap:control:${c.controlKey}:incidentState`,
        reasonCode: "unresolved-control-identity",
        componentKey: `control:${c.controlKey}`,
        factorKey: "incidentState",
      });
      expect(classifyV9DocumentationGap(POLICY, asset({ controls: [c], gaps: [datum] }), datum)).toBeNull();
    }
  });

  it("applies the 1% bar strictly: 0.009999 classifies, exactly 0.01 does not", () => {
    const inside = control({ controlKey: "bridge-meta:inside", economicLossScope: "deployment", materialSupplyShare: 0.009999 });
    const atBar = control({ controlKey: "bridge-meta:at-bar", economicLossScope: "deployment", materialSupplyShare: 0.01 });
    const insideGap = gap({
      gapId: "alpha:gap:control:bridge-meta:inside:incidentState",
      reasonCode: "unresolved-control-identity",
      componentKey: "control:bridge-meta:inside",
      factorKey: "incidentState",
    });
    const atBarGap = gap({
      gapId: "alpha:gap:control:bridge-meta:at-bar:incidentState",
      reasonCode: "unresolved-control-identity",
      componentKey: "control:bridge-meta:at-bar",
      factorKey: "incidentState",
    });
    const facts = asset({ controls: [inside, atBar], gaps: [insideGap, atBarGap] });
    const insideClassification = classifyV9DocumentationGap(POLICY, facts, insideGap);
    expect(insideClassification?.reason).toBe("immaterial-deployment");
    expect(insideClassification?.threshold).toEqual({ kind: "known-share-pct", value: 0.01, evidenceKind: "exact" });
    expect(insideClassification?.policyRef).toBe("semantic.evidence.documentation.reasons.immaterial-deployment");
    expect(classifyV9DocumentationGap(POLICY, facts, atBarGap)).toBeNull();
  });

  it("admits a reconciled upper bound below the bar and requires one at or above it", () => {
    const datum = gap({
      gapId: "alpha:gap:control:bridge-meta:bounded:incidentState",
      reasonCode: "unresolved-control-identity",
      componentKey: "control:bridge-meta:bounded",
      factorKey: "incidentState",
    });
    const boundedControl = control({
      controlKey: "bridge-meta:bounded", economicLossScope: "deployment", materialSupplyShare: null,
      deploymentKey: "base",
    });
    const partition = (baseShare: number) => ({
      ...baseFacts.supply,
      selectedBridgeRoutes: [
        { deploymentRouteKey: "base", supplyUsd: baseShare * 1_000_000, supplyShare: baseShare, reviewState: "selected-reviewed" as const },
        { deploymentRouteKey: "ambiguous-chain:alpha:ethereum", supplyUsd: (1 - baseShare) * 1_000_000,
          supplyShare: 1 - baseShare, reviewState: "selected-unresolved" as const },
      ],
      selectedRouteSupplyShare: baseShare,
      unknownRouteSupplyShare: 0,
      unreviewedRouteSupplyShare: 1 - baseShare,
    });
    const inside = asset({ controls: [boundedControl], gaps: [datum], supply: partition(0.009) });
    expect(classifyV9DocumentationGap(POLICY, inside, datum)?.threshold)
      .toEqual({ kind: "known-share-pct", value: 0.01, evidenceKind: "upper-bound" });
    const atBar = asset({ controls: [boundedControl], gaps: [datum], supply: partition(0.01) });
    expect(classifyV9DocumentationGap(POLICY, atBar, datum)).toBeNull();
  });

  it("classifies a non-binding access-only control but never a binding deployment control", () => {
    const accessOnly = control({ controlKey: "mint-meta:access", economicLossScope: "access-only", materialSupplyShare: 0 });
    const binding = control({ controlKey: "bridge-meta:dominant", economicLossScope: "deployment", materialSupplyShare: 0.2 });
    const accessGap = gap({
      gapId: "alpha:gap:deployment-control:mint-meta:access",
      reasonCode: "scoped-control-question",
      path: { kind: "deployment-control", deploymentKey: "ethereum", controlKey: "mint-meta:access" },
    });
    const bindingGap = gap({
      gapId: "alpha:gap:deployment-control:bridge-meta:dominant",
      reasonCode: "unresolved-control-identity",
      path: { kind: "deployment-control", deploymentKey: "ethereum", controlKey: "bridge-meta:dominant" },
    });
    const facts = asset({ controls: [accessOnly, binding], gaps: [accessGap, bindingGap] });
    expect(classifyV9DocumentationGap(POLICY, facts, accessGap)?.reason).toBe("immaterial-deployment");
    expect(classifyV9DocumentationGap(POLICY, facts, bindingGap)).toBeNull();
    expect(resolveV9DocumentationControl(facts, accessGap)?.controlKey).toBe("mint-meta:access");
  });

  it("classifies mint reconciliation/supervision only where the mint grade withholds the credit", () => {
    const reconciliation = gap({
      gapId: "alpha:gap:economic-control:mint::reconciliation",
      reasonCode: "missing-mint-authority",
      componentKey: "economic-control:mint",
      factorKey: "reconciliation",
    });
    const supervision = gap({
      gapId: "alpha:gap:economic-control:mint::supervision",
      reasonCode: "missing-mint-authority",
      componentKey: "economic-control:mint",
      factorKey: "supervision",
    });
    const unknown = asset({ gaps: [reconciliation, supervision], economicControlReview: mintReview({ reconciliation: "unknown", supervision: "unknown" }) });
    expect(classifyV9DocumentationGap(POLICY, unknown, reconciliation)?.reason).toBe("unknown-scores-as-no-credit");
    expect(classifyV9DocumentationGap(POLICY, unknown, supervision)?.reason).toBe("unknown-scores-as-no-credit");
    const credited = asset({
      gaps: [reconciliation, supervision],
      economicControlReview: mintReview({ reconciliation: "periodic", supervision: "attestation-only" }),
    });
    expect(classifyV9DocumentationGap(POLICY, credited, reconciliation)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, credited, supervision)).toBeNull();
  });

  it("classifies a diagnostic datum but vetoes the sole-pillar-gate archetype and pillar-treated rows", () => {
    const access = gap({
      gapId: "alpha:gap:access:transfer",
      reasonCode: "missing-access-review",
      componentKey: "access:transfer",
    });
    const archetype = gap({
      gapId: "alpha:gap:mechanism-risk-review",
      reasonCode: "missing-archetype",
      path: { kind: "methodology", componentKey: "mechanism-risk-review" },
      causeProof: CAUSE_C,
    });
    const pillarTreated = gap({
      gapId: "alpha:gap:route:redemption:output",
      reasonCode: "missing-same-notional-route",
      path: { kind: "optional-exit", routeKey: "redemption" },
      factorKey: "output",
    });
    const facts = asset({ gaps: [access, archetype, pillarTreated] });
    expect(classifyV9DocumentationGap(POLICY, facts, access)?.reason).toBe("unscored-diagnostic");
    expect(classifyV9DocumentationGap(POLICY, facts, archetype)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, facts, pillarTreated)).toBeNull();
  });

  it("classifies the DEX coverage label only on a non-empty route inventory", () => {
    const coverage = gap({
      gapId: "alpha:gap:exit-portfolio-coverage",
      reasonCode: "incomplete-dex-route-coverage",
      path: { kind: "local-component", componentKey: "exit-portfolio-coverage" },
      observationState: "bounded-unknown",
    });
    const withRoutes = asset({ gaps: [coverage], exitRoutes: baseFacts.exitRoutes });
    expect(baseFacts.exitRoutes.length).toBeGreaterThan(0);
    expect(classifyV9DocumentationGap(POLICY, withRoutes, coverage)?.reason).toBe("coverage-label");
    const zeroRoutes = asset({ gaps: [coverage], exitRoutes: [] });
    expect(classifyV9DocumentationGap(POLICY, zeroRoutes, coverage)).toBeNull();
  });

  it("applies the reserve dust bar strictly and only to missing factors", () => {
    const dust = gap({
      gapId: "alpha:gap:reserve:reserve:row:liquidity",
      reasonCode: "material-reserve-slice-unstructured",
      path: { kind: "collateral-exposure", exposureKey: "reserve:row" },
    });
    const inside = asset({ gaps: [dust], reserveExposures: reserveExposure(0.00009999) });
    const classification = classifyV9DocumentationGap(POLICY, inside, dust);
    expect(classification?.reason).toBe("reserve-dust");
    expect(classification?.threshold).toEqual({ kind: "reserve-book-share", value: 0.0001 });
    expect(classifyV9DocumentationGap(POLICY, asset({ gaps: [dust], reserveExposures: reserveExposure(0.0001) }), dust)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, asset({ gaps: [dust], reserveExposures: [] }), dust)).toBeNull();
  });

  it("keeps stale/partial reserve dust and non-C/U causes outside the class", () => {
    const partial = gap({
      gapId: "alpha:gap:reserve:reserve:row:liquidity",
      reasonCode: "material-reserve-slice-unstructured",
      path: { kind: "collateral-exposure", exposureKey: "reserve:row" },
      observationState: "bounded-unknown",
    });
    const dust = gap({
      gapId: "alpha:gap:reserve:reserve:row:maturity",
      reasonCode: "material-reserve-slice-unstructured",
      path: { kind: "collateral-exposure", exposureKey: "reserve:row" },
      causeProof: { cause: "D", adverseFactId: "adverse:fixture", evidenceRefIds: ["evidence:doc"] },
    });
    const facts = asset({ gaps: [partial, dust], reserveExposures: reserveExposure(0.000001) });
    expect(classifyV9DocumentationGap(POLICY, facts, partial)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, facts, dust)).toBeNull();
  });

  it("classifies nothing when the policy block is absent and exposes the same result through both helpers", () => {
    const raw = structuredClone(candidatePolicyAsset) as unknown as V9MethodologyPolicy;
    delete raw.semantic.evidence.documentation;
    const withoutBlock = loadV9MethodologyPolicy(raw);
    const custody = gap({
      gapId: "alpha:gap:control:bridge-meta:fixture:keyCustody",
      reasonCode: "unresolved-control-identity",
      componentKey: "control:bridge-meta:fixture",
      factorKey: "keyCustody",
    });
    const facts = asset({ controls: [control({ controlKey: "bridge-meta:fixture", economicLossScope: "deployment", materialSupplyShare: 0.5 })], gaps: [custody] });
    expect(classifyV9DocumentationGap(withoutBlock, facts, custody)).toBeNull();
    expect(documentationGapIds(withoutBlock, facts).size).toBe(0);

    const map = documentationGapIds(POLICY, facts);
    expect(map.get(custody.gapId)?.reason).toBe("no-scoring-path");
    expect(isV9DocumentationDatum(POLICY, facts, custody)).toBe(true);
  });
});

describe("Safety Score v9 documentation-only pillar annotation", () => {
  const localGap = gap({
    gapId: "alpha:gap:access:transfer",
    reasonCode: "missing-access-review",
    componentKey: "access:transfer",
  });
  const undocumentable = gap({
    gapId: "alpha:gap:bridge-supply",
    reasonCode: "missing-bridge-routes",
    componentKey: "bridge-materiality:alpha",
  });
  const facts = asset({ gaps: [localGap, undocumentable] });
  const localDocumentationGapIds = new Set(documentationGapIds(POLICY, facts).keys());
  const foreign = ["beta:gap:heredoc"];

  function pillars(...entries: Array<[V9DocumentationPillarWitness["pillar"], V9DocumentationPillarWitness["evidenceLevel"], (readonly string[])?]>): V9DocumentationPillarWitness[] {
    return entries.map(([pillar, evidenceLevel, limitingCauseGapIds]) => ({
      pillar, evidenceLevel, ...(limitingCauseGapIds === undefined ? {} : { limitingCauseGapIds }),
    }));
  }

  it("lists a limited pillar whose every witness is documentation, including inherited ids", () => {
    expect(documentationOnlyLimitedPillars({
      envelope: POLICY, localDocumentationGapIds, foreignDocumentationGapIds: foreign,
      pillars: pillars(["control", "limited", [localGap.gapId]], ["exit", "limited", [...foreign]]),
    })).toEqual(["control", "exit"]);
  });

  it("never lists an empty witness list, a non-limited pillar, one non-documentation witness or an unresolved id", () => {
    expect(documentationOnlyLimitedPillars({
      envelope: POLICY, localDocumentationGapIds,
      pillars: pillars(
        ["backing", "limited", []],
        ["exit", "adequate", [localGap.gapId]],
        ["control", "limited", [undocumentable.gapId]],
      ),
    })).toEqual([]);
    expect(documentationOnlyLimitedPillars({
      envelope: POLICY, localDocumentationGapIds, foreignDocumentationGapIds: foreign,
      pillars: pillars(
        ["backing", "limited", [localGap.gapId, "gamma:gap:nowhere"]],
        ["control", "limited", [localGap.gapId, undocumentable.gapId]],
        ["exit", "limited", ["gamma:gap:nowhere"]],
      ),
    })).toEqual([]);
  });
});

/**
 * Exit/backing pricing boundaries for the documentation class: the class is
 * derived-only, so each case checks that classification never changes what the
 * scorer prices or which routes it admits.
 */
describe("Safety Score v9 documentation pricing boundaries", () => {
  const DOCUMENTATION = POLICY.policy.semantic.evidence.documentation;
  if (DOCUMENTATION === undefined) throw new Error("The candidate policy must author the documentation block");
  const UNRESEARCHED = { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] as [] } satisfies V9EvidenceCauseProof;

  /** The classifier reads these fields; other fixtures supply the rest. */
  function factsFor(
    overrides: Partial<V9DocumentationAssetFacts> & Pick<V9DocumentationAssetFacts, "gaps">,
  ): V9DocumentationAssetFacts {
    return {
      assetId: baseFacts.assetId,
      archetype: baseFacts.archetype,
      controlStatus: baseFacts.controlStatus,
      controls: [],
      supply: baseFacts.supply,
      economicControlReview: baseFacts.economicControlReview,
      reserveExposures: [],
      exitRoutes: baseFacts.exitRoutes,
      ...overrides,
    };
  }

  function reserveFactorGap(gapId: string, exposureKey: string): V9FactGapV3 {
    return createV9FactGapV3({
      gapId,
      reasonCode: "material-reserve-slice-unstructured",
      ownerDomain: "backing",
      policyRuleId: "v9.backing.reserve-composition",
      observationState: "missing",
      responsibility: "unresearched",
      path: { kind: "collateral-exposure", exposureKey },
      message: "The exact reserve factor is missing.",
      causeProof: UNRESEARCHED,
      causeScope: {
        pillar: "backing",
        componentKey: "reserve-residual",
        factorKey: "liquidity",
        routeKey: null,
        exposureId: exposureKey,
        requiredDatum: "reserveClassification",
      },
    });
  }

  /** The reserve row the scorer blends, with the gap that makes the factor missing. */
  function missingExposure(key: string, weight: number, gapId: string): V9ReserveExposureFactV2 {
    const row = backingExposure({ key, weight });
    return {
      ...row,
      status: { ...backingKnownStatus(`attempt:${key}`), observationState: "missing", evidenceRefIds: [], gapIds: [gapId] },
    };
  }

  function coverageGap(): V9FactGapV3 {
    return createV9FactGapV3({
      gapId: "alpha:gap:exit-portfolio-coverage",
      reasonCode: "incomplete-dex-route-coverage",
      ownerDomain: "exit",
      policyRuleId: "v9.exit.same-notional-route",
      observationState: "bounded-unknown",
      responsibility: "producer-failed",
      path: { kind: "local-component", componentKey: "exit-portfolio-coverage" },
      message: "The DEX exit surface is not fully observed.",
      causeProof: UNRESEARCHED,
      causeScope: {
        pillar: "exit",
        componentKey: "exit-portfolio-coverage",
        factorKey: null,
        routeKey: null,
        exposureId: null,
        requiredDatum: "dex-route-coverage",
      },
    });
  }

  function unresolvedOutputGap(routeKey: string): V9FactGapV3 {
    return createV9FactGapV3({
      gapId: `alpha:gap:route:${routeKey}:output`,
      reasonCode: "unresolved-exit-output",
      ownerDomain: "exit",
      policyRuleId: "v9.exit.same-notional-route",
      observationState: "missing",
      responsibility: "unresearched",
      path: { kind: "optional-exit", routeKey },
      message: "The route output is unresolved.",
      causeProof: UNRESEARCHED,
      causeScope: {
        pillar: "exit",
        componentKey: `exit-route:${routeKey}`,
        factorKey: "output",
        routeKey,
        exposureId: null,
        requiredDatum: "output",
      },
    });
  }

  /** The routes `evaluateV9Exit` actually admitted; the 3b veto reads the same set. */
  function admittedRouteKeys(args: Parameters<typeof evaluateV9Exit>[0]): ReadonlySet<string> {
    return new Set(evaluateV9Exit(args, POLICY).routes
      .filter((route) => route.included)
      .map((route) => route.routeKey));
  }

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

    const classification = classifyV9DocumentationGap(POLICY, facts, dust);
    expect(classification).toEqual({
      reason: "reserve-dust",
      policyRef: "semantic.evidence.documentation.reasons.reserve-dust",
      threshold: { kind: "reserve-book-share", value: 0.0001 },
    });
    expect(classifyV9DocumentationGap(POLICY, facts, atBar)).toBeNull();
    expect(classifyV9DocumentationGap(POLICY, facts, above)).toBeNull();
    expect([...documentationGapIds(POLICY, facts).keys()]).toEqual([dust.gapId]);

    // The same weight the classifier compares is the weight the blend reads.
    const priced = evaluateV9ReserveExposures(backingAsset(facts.reserveExposures, facts.gaps), POLICY);
    expect(priced.contributions.find((row) => row.componentKey === "reserve:exposure:dust")?.wholeAssetWeight)
      .toBe(0.00009999);
    expect(priced.contributions.find((row) => row.componentKey === "reserve:exposure:at-bar")?.wholeAssetWeight)
      .toBe(0.0001);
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

    const facts = factsFor({ gaps: [dust, known], reserveExposures });
    expect([...documentationGapIds(POLICY, facts).keys()]).toEqual([dust.gapId]);

    // Deriving the class must not re-price, re-cause or re-identify the blend.
    const after = evaluateV9ReserveExposures(input, POLICY);
    expect(after).toEqual(before);
    expect(stableJsonStringifyV1(input)).toBe(inputBefore);
    expect(after.contributions.find((row) => row.componentKey === "reserve:exposure:dust"))
      .toMatchObject({ wholeAssetWeight: 0.00009, scoringDisposition: before.contributions
        .find((row) => row.componentKey === "reserve:exposure:dust")?.scoringDisposition });
  });

  it("never prices the coverage label and keeps the same routes scored", () => {
    const gap = coverageGap();
    const route = makeExitRoute();
    const reviewed = evaluateV9Exit({
      circulatingUsd: 5_000_000,
      portfolioStatus: "reviewed-complete",
      portfolioFactStatus: backingKnownStatus("dex-census"),
      routes: [route],
    }, POLICY);
    const incomplete = evaluateV9Exit({
      circulatingUsd: 5_000_000,
      portfolioStatus: "incomplete",
      portfolioFactStatus: {
        ...backingKnownStatus("dex-census"),
        observationState: "bounded-unknown",
        evidenceRefIds: [],
        gapIds: [gap.gapId],
      },
      gaps: [gap],
      routes: [route],
    }, POLICY);

    expect(incomplete.routes).toEqual(reviewed.routes);
    expect(incomplete.score).toBe(reviewed.score);
    expect(incomplete.causeGapIds).toContain(gap.gapId);
  });

  it("keeps the zero-route inventory open because completing coverage there arms the adverse floor", () => {
    const gap = coverageGap();
    const provenEmpty = evaluateV9Exit({
      circulatingUsd: 5_000_000,
      portfolioStatus: "reviewed-complete",
      portfolioFactStatus: backingKnownStatus("dex-census"),
      routes: [],
    }, POLICY);
    const undocumented = evaluateV9Exit({
      circulatingUsd: 5_000_000,
      portfolioStatus: "incomplete",
      portfolioFactStatus: {
        ...backingKnownStatus("dex-census"),
        observationState: "bounded-unknown",
        evidenceRefIds: [],
        gapIds: [gap.gapId],
      },
      gaps: [gap],
      routes: [],
    }, POLICY);

    // A reviewed census proving no routes exist is adverse (0), not unknown:
    // resolving the coverage datum on this asset can only add that adverse fact.
    expect(provenEmpty.score).toBe(0);
    expect(provenEmpty.aggregationDisposition).toBe("included");
    expect(undocumented.score).not.toBe(0);
    expect(classifyV9DocumentationGap(POLICY, factsFor({ gaps: [gap], exitRoutes: [] }), gap)).toBeNull();
  });

  it("classifies a route-scoped diagnostic only on a route the evaluator admitted", () => {
    const routeKey = "redemption:issuer";
    const gap = unresolvedOutputGap(routeKey);
    const excluded = admittedRouteKeys({
      circulatingUsd: 5_000_000,
      portfolioStatus: "reviewed-complete",
      routes: [makeExitRoute({ outputResolved: false })],
      gaps: [gap],
    });
    const admitted = admittedRouteKeys({
      circulatingUsd: 5_000_000,
      portfolioStatus: "reviewed-complete",
      routes: [makeExitRoute()],
      gaps: [gap],
    });

    expect(excluded.has(routeKey)).toBe(false);
    expect(admitted.has(routeKey)).toBe(true);
    // On an unscored route the datum still gates admission, so it stays required.
    expect(classifyV9DocumentationGap(POLICY, factsFor({ gaps: [gap], admittedExitRouteKeys: excluded }), gap))
      .toBeNull();
    expect(classifyV9DocumentationGap(POLICY, factsFor({ gaps: [gap], admittedExitRouteKeys: admitted }), gap)?.reason)
      .toBe("unscored-diagnostic");
    // Unknown admission fails closed.
    expect(classifyV9DocumentationGap(POLICY, factsFor({ gaps: [gap] }), gap)).toBeNull();
  });
});

const PILLARS = ["backing", "exit", "control"] as const;

function policyWithoutDocumentationClass() {
  const raw = structuredClone(candidatePolicyAsset) as unknown as V9MethodologyPolicy;
  delete raw.semantic.evidence.documentation;
  return loadV9MethodologyPolicy(raw);
}

function custodyGap() {
  return createV9FactGapV3({
    gapId: "alpha:gap:economic-control:mint:keyCustody",
    reasonCode: "unresolved-control-identity",
    ownerDomain: "control",
    policyRuleId: "control.mint.review",
    observationState: "bounded-unknown",
    responsibility: "unresearched",
    path: { kind: "local-component", componentKey: "economic-control:mint" },
    causeScope: {
      pillar: "control",
      componentKey: "economic-control:mint",
      factorKey: "keyCustody",
      routeKey: null,
      exposureId: null,
      requiredDatum: "economic-control:mint",
    },
    message: "Fixture custody question has no scoring reader.",
  });
}

/** The writable part of a compiled fact set used to author a variant before sealing. */
interface MutableFactSetCore {
  assets: Array<{
    assetId: string;
    gaps: V9FactGapV3[];
    economicControlReview: { mint: { status: V9FactStatusV2; [key: string]: unknown }; [key: string]: unknown };
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

/** Alpha with one mint-aggregate gap whose cause scope is custody (3a: no scoring reader). */
function fixtureWithDocumentationWitness() {
  const base = compileNativeV3FactSet(coreFixture());
  // Compiled fact sets are sealed; author the variant before the final compile.
  const { v9FactSetDigest: _digest, ...core } = JSON.parse(JSON.stringify(base)) as MutableFactSetCore;
  const alpha = core.assets.find((asset) => asset.assetId === "alpha")!;
  const gap = custodyGap();
  alpha.gaps.push(gap);
  alpha.economicControlReview.mint.status = createV9FactStatus({
    applicability: requiredV9Applicability("control.mint.review"),
    observationState: "bounded-unknown",
    evidenceRefIds: ["evidence:base"],
    gapIds: [gap.gapId],
  });
  const compiled = compileV9FactSetV3(core);
  return {
    compiled,
    asset: compiled.assets.find((asset) => asset.assetId === "alpha") as V9DocumentationAssetFacts,
    gap,
  };
}

/**
 * Everything a documentation carrier must never touch: pillar witnesses, the
 * scoring trace and dependent inputs. Policy identity is excluded by design —
 * removing the policy block moves the semantic digest, never a score.
 */
function evaluatedProjection(result: Readonly<V9EvaluatedSet>) {
  return result.assets.map((asset) => ({
    assetId: asset.assetId,
    pillars: PILLARS.map((pillar) => asset.scoreInput.pillars[pillar]),
    trace: scoringProjection(asset.trace),
    dependencyInputs: asset.dependencyInputs,
  }));
}

function scoringProjection(trace: V9ProductionScoreTrace) {
  const { policyId: _policyId, policyDigest: _policyDigest, ...rest } = trace;
  return rest;
}

describe("Safety Score v9 documentation class — fail-closed card annotation", () => {
  const { compiled, asset, gap } = fixtureWithDocumentationWitness();
  const nonDocumentationGap = createV9FactGapV3({
    gapId: "alpha:gap:bridge-materiality",
    reasonCode: "missing-bridge-routes",
    ownerDomain: "control",
    policyRuleId: "bridge.materiality",
    observationState: "missing",
    responsibility: "unresearched",
    path: { kind: "local-component", componentKey: "bridge-materiality:alpha" },
    message: "Fixture bridge-materiality question stays required.",
  });
  const unresolvedId = "gamma:gap:no-such-gap";
  const inheritedGap = createV9FactGapV3({
    gapId: "beta:gap:inherited-custody",
    reasonCode: "unresolved-control-identity",
    ownerDomain: "control",
    policyRuleId: "control.beta.review",
    observationState: "bounded-unknown",
    responsibility: "unresearched",
    path: { kind: "local-component", componentKey: "control:beta" },
    causeScope: {
      pillar: "control",
      componentKey: "control:beta",
      factorKey: "keyCustody",
      routeKey: null,
      exposureId: null,
      requiredDatum: "control.beta.review",
    },
    message: "Fixture inherited custody question has no scoring reader.",
  });
  const facts: V9DocumentationAssetFacts = {
    ...asset,
    gaps: [...asset.gaps, nonDocumentationGap],
  };
  const betaFacts: V9DocumentationAssetFacts = {
    ...(compiled.assets.find((row) => row.assetId === "beta") as V9DocumentationAssetFacts),
    gaps: [...compiled.assets.find((row) => row.assetId === "beta")!.gaps, inheritedGap],
  };
  const gapIds = collectV9DocumentationGapIds(V9_CANDIDATE_POLICY_V1, [facts, betaFacts]);
  const openEvidence = countV9OpenEvidence({
    assets: [...compiled.assets, betaFacts],
    evaluated: evaluateV9FactSet(compiled, V9_CANDIDATE_POLICY_V1).assets,
    isDocumentationGap: (candidate) => gapIds.get(candidate.gapId)?.reason ?? null,
  });

  function witnesses(
    entries: ReadonlyArray<readonly [V9QualityPillar, V9DocumentationPillarWitness["evidenceLevel"], readonly string[]]>,
  ): V9DocumentationPillarWitness[] {
    return entries.map(([pillar, evidenceLevel, limitingCauseGapIds]) => ({
      pillar, evidenceLevel, limitingCauseGapIds,
    }));
  }

  /** The published card annotation DOC-3 derives from the unchanged witnesses. */
  function publishedAnnotation(pillars: readonly V9DocumentationPillarWitness[]): V9OpenEvidenceByCard {
    const carriers = buildV9DocumentationCarriers({
      envelope: V9_CANDIDATE_POLICY_V1,
      gapIds,
      cards: [{ assetId: facts.assetId, localDocumentationGapIds: new Set(collectV9DocumentationGapIds(V9_CANDIDATE_POLICY_V1, [facts]).keys()), pillars }],
      openEvidence,
    });
    return carriers.openEvidence.byCard.find((entry) => entry.id === facts.assetId)!;
  }

  it("classifies the fixture witness as documentation and not the bridge-materiality gap", () => {
    expect(gapIds.get(gap.gapId)?.reason).toBe("no-scoring-path");
    expect(gapIds.has(nonDocumentationGap.gapId)).toBe(false);
    expect(gapIds.get(inheritedGap.gapId)?.reason).toBe("no-scoring-path");
    expect(compiled.assets.find((row) => row.assetId === "alpha")!.gaps.some((row) => row.gapId === gap.gapId)).toBe(true);
  });

  it("lists a limited pillar whose every local witness is documentation", () => {
    const card = publishedAnnotation(witnesses([["control", "limited", [gap.gapId]]]));
    expect(card.documentationOnlyLimited).toEqual(["control"]);
    expect(V9OpenEvidenceByCardSchema.parse(card)).toEqual(card);
  });

  it("lists a limited pillar whose every witness is documentation inherited via foreignCauseGaps", () => {
    const card = publishedAnnotation(witnesses([["exit", "limited", [inheritedGap.gapId]]]));
    expect(card.documentationOnlyLimited).toEqual(["exit"]);
  });

  it("never lists a pillar with one non-documentation witness", () => {
    expect(publishedAnnotation(witnesses([
      ["control", "limited", [gap.gapId, nonDocumentationGap.gapId]],
    ])).documentationOnlyLimited).toBeUndefined();
  });

  it("never lists the arcusdc-galaxy Exit shape: limited with an empty limitingCauseGapIds list", () => {
    expect(publishedAnnotation(witnesses([["exit", "limited", []]])).documentationOnlyLimited).toBeUndefined();
  });

  it("never falls back to causeGapIds when limitingCauseGapIds is absent", () => {
    const limitedOnlyByCauses: V9DocumentationPillarWitness = {
      ...makeV9Pillar(70, {
        evidenceLevel: "limited",
        limitedEvidenceCauses: ["U"],
        causeGapIds: [gap.gapId],
      }),
      pillar: "control",
    };
    expect(publishedAnnotation([limitedOnlyByCauses]).documentationOnlyLimited).toBeUndefined();
  });

  it("never lists a witness that resolves to no local or foreign gap", () => {
    expect(publishedAnnotation(witnesses([["backing", "limited", [unresolvedId]]]))
      .documentationOnlyLimited).toBeUndefined();
  });

  it("never lists a mix of documentation and unresolved ids", () => {
    expect(publishedAnnotation(witnesses([
      ["control", "limited", [gap.gapId, unresolvedId]],
    ])).documentationOnlyLimited).toBeUndefined();
  });

  it("never lists a non-limited pillar", () => {
    for (const evidenceLevel of ["strong", "adequate", "insufficient"] as const) {
      expect(publishedAnnotation(witnesses([["control", evidenceLevel, [gap.gapId]]]))
        .documentationOnlyLimited).toBeUndefined();
    }
  });

  it("publishes only resolvable documentation ids and no empty annotation", () => {
    const carriers = buildV9DocumentationCarriers({
      envelope: V9_CANDIDATE_POLICY_V1,
      gapIds,
      cards: [{ assetId: facts.assetId, localDocumentationGapIds: new Set(collectV9DocumentationGapIds(V9_CANDIDATE_POLICY_V1, [facts]).keys()), pillars: witnesses([["exit", "limited", []]]) }],
      openEvidence,
    });
    expect(carriers.causeGapIds).toEqual([...new Set([gap.gapId, inheritedGap.gapId])].sort());
    expect(carriers.documentationOnlyLimited.size).toBe(0);
    expect(carriers.openEvidence.byCard.every((entry) => entry.documentationOnlyLimited === undefined)).toBe(true);
  });
});

describe("Safety Score v9 documentation class — scoring invariants", () => {
  const on = V9_CANDIDATE_POLICY_V1;
  const off = policyWithoutDocumentationClass();

  it("keeps the class real in the on run and absent in the off run", () => {
    const { asset, gap } = fixtureWithDocumentationWitness();
    expect(documentationGapIds(on, asset).get(gap.gapId)?.reason).toBe("no-scoring-path");
    expect(documentationGapIds(off, asset).size).toBe(0);
  });

  it("leaves evidence level, causes, witnesses, dependents, scores and grades byte-identical", () => {
    const { compiled, asset, gap } = fixtureWithDocumentationWitness();
    const withClass = evaluateV9FactSet(compiled, on);
    const withoutClass = evaluateV9FactSet(compiled, off);

    expect(evaluatedProjection(withClass)).toEqual(evaluatedProjection(withoutClass));
    expect(stringifyFixture(evaluatedProjection(withClass)))
      .toBe(stringifyFixture(evaluatedProjection(withoutClass)));

    // The comparison is not vacuous: the witness is published and limited in both runs.
    const control = withClass.assets.find((row) => row.assetId === "alpha")!.scoreInput.pillars.control;
    expect(control.limitingCauseGapIds).toContain(gap.gapId);
    expect(control.limitedEvidenceCauses.length).toBeGreaterThan(0);
    expect(control.evidenceLevel).toBe("limited");
    expect(documentationGapIds(on, asset).get(gap.gapId)?.reason).toBe("no-scoring-path");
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
      assetId: "premium-fixture",
      kind: "market-anchor-longevity",
      label: "Fixture premium",
      points: 12,
      maximumPublishedScore: 87,
      minimumTrackRecordMonths: 120,
      requiredMarketRank: 1,
      minimumExitScore: 70,
      requiredEvidenceLevel: "adequate",
    }];
    const premiumOn = loadV9MethodologyPolicy(raw);
    delete raw.semantic.evidence.documentation;
    const premiumOff = loadV9MethodologyPolicy(raw);

    const { gap } = fixtureWithDocumentationWitness();
    const eligible = (overrides: Parameters<typeof makeV9ProductionScoreInput>[0]) => makeV9ProductionScoreInput({
      assetId: "premium-fixture",
      marketRank: 1,
      trackRecordMonths: 120,
      pillars: {
        backing: makeV9Pillar(80, { evidenceLevel: "adequate" }),
        exit: makeV9Pillar(80, { evidenceLevel: "adequate" }),
        control: makeV9Pillar(80, {
          evidenceLevel: "limited",
          limitedEvidenceCauses: ["U"],
          limitingCauseGapIds: [gap.gapId],
        }),
      },
      ...overrides,
    });

    const on = scoreV9EvaluatedAsset(eligible({}), premiumOn);
    const off = scoreV9EvaluatedAsset(eligible({}), premiumOff);
    expect(stringifyFixture(scoringProjection(on))).toBe(stringifyFixture(scoringProjection(off)));
    expect(on.scoreAdjustments).toEqual([]);
    expect(on.finalScore).toBe(off.finalScore);
    expect(on.finalGrade).toBe(off.finalGrade);

    // Control: the same fixture with an adequate witness set stays premium-eligible.
    const granted = (policy: typeof premiumOn) => scoreV9EvaluatedAsset(eligible({
      pillars: {
        backing: makeV9Pillar(80, { evidenceLevel: "adequate" }),
        exit: makeV9Pillar(80, { evidenceLevel: "adequate" }),
        control: makeV9Pillar(80, { evidenceLevel: "adequate" }),
      },
    }), policy);
    const grantedOn = granted(premiumOn);
    const grantedOff = granted(premiumOff);
    expect(grantedOn.scoreAdjustments).toEqual([
      expect.objectContaining({ source: "asset-premium", label: "Fixture premium" }),
    ]);
    expect(stringifyFixture(scoringProjection(grantedOn)))
      .toBe(stringifyFixture(scoringProjection(grantedOff)));
    expect(grantedOn.finalScore).toBe(grantedOff.finalScore);
    expect(grantedOn.finalGrade).toBe(grantedOff.finalGrade);
  });
});

describe("Safety Score v9 documentation carriers — whole-block publication", () => {
  const compiled = compileNativeV3FactSet(coreFixture());
  const baseFacts = compiled.assets.find((entry) => entry.assetId === "alpha") as V9AssetFactsV3;
  const baseControl = baseFacts.controls[0]!;

  function datum(assetId: string, controlKey: string, factorKey: string): V9FactGapV3 {
    const componentKey = `control:${controlKey}`;
    return createV9FactGapV3({
      gapId: `${assetId}:gap:${componentKey}:${factorKey}`,
      reasonCode: "unresolved-control-identity",
      ownerDomain: "control",
      policyRuleId: `${assetId}:${componentKey}:${factorKey}`,
      observationState: "missing",
      path: { kind: "local-component", componentKey },
      message: "Fixture documentation datum.",
      causeProof: { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] },
      responsibility: "unresearched",
      causeScope: {
        pillar: "control", componentKey, factorKey, routeKey: null, exposureId: null, requiredDatum: componentKey,
      },
    });
  }

  function control(controlKey: string, materialSupplyShare: number | null): V9DeploymentControlFactV2 {
    return {
      ...baseControl,
      controlKey,
      deploymentKey: "ethereum",
      scope: "deployment",
      controlKind: "bridge",
      economicLossScope: "deployment",
      claimImpairment: "bounded",
      materialSupplyShare,
    };
  }

  function assetFacts(assetId: string, controls: V9DeploymentControlFactV2[], gaps: V9FactGapV3[]): V9DocumentationAssetFacts {
    return {
      assetId,
      archetype: baseFacts.archetype,
      controlStatus: baseFacts.controlStatus,
      controls,
      gaps,
      supply: baseFacts.supply,
      economicControlReview: baseFacts.economicControlReview,
      reserveExposures: [],
      exitRoutes: [],
    };
  }

  function witness(
    pillar: V9DocumentationPillarWitness["pillar"],
    evidenceLevel: V9DocumentationPillarWitness["evidenceLevel"],
    limitingCauseGapIds?: readonly string[],
  ): V9DocumentationPillarWitness {
    return { pillar, evidenceLevel, ...(limitingCauseGapIds === undefined ? {} : { limitingCauseGapIds }) };
  }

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

  function card(id: string, openQuestions: number): V9OpenEvidence["byCard"][number] {
    return {
      id,
      openBucketQuestionsCarried: openQuestions,
      inheritedOpenBucketQuestionsCarried: 0,
      openBucketObligationsCarried: openQuestions,
      documentationObligationsCarried: 0,
    };
  }

  const smallDatum = datum("alpha", "bridge-meta:small", "incidentState");
  const largeDatum = datum("alpha", "bridge-meta:large", "incidentState");
  const alpha = assetFacts("alpha", [
    control("bridge-meta:small", 0.005),
    control("bridge-meta:large", 0.02),
  ], [smallDatum, largeDatum]);
  const betaDatum = datum("beta", "bridge-meta:small", "incidentState");
  const beta = assetFacts("beta", [control("bridge-meta:small", 0.005)], [betaDatum]);
  const gamma = assetFacts("gamma", [], []);

  function classifiedCard(asset: V9DocumentationAssetFacts) {
    return {
      assetId: asset.assetId,
      localDocumentationGapIds: new Set(collectV9DocumentationGapIds(V9_CANDIDATE_POLICY_V1, [asset]).keys()),
    };
  }

  it("annotates only documentation-only limited pillars and leaves the rest of the block untouched", () => {
    const gapIds = collectV9DocumentationGapIds(V9_CANDIDATE_POLICY_V1, [alpha, beta]);
    expect([...gapIds.keys()].sort()).toEqual([smallDatum.gapId, betaDatum.gapId].sort());

    const block = evidence([card("alpha", 1), card("beta", 1), card("gamma", 0)]);
    const cards: V9DocumentationCarrierCard[] = [
      {
        ...classifiedCard(alpha),
        pillars: [
          witness("backing", "strong", [smallDatum.gapId]),
          witness("control", "limited", [smallDatum.gapId]),
          witness("exit", "limited", []),
        ],
      },
      { ...classifiedCard(beta), pillars: [witness("control", "limited", [betaDatum.gapId])] },
      { ...classifiedCard(gamma), pillars: [witness("backing", "limited", [])] },
    ];
    const carriers = buildV9DocumentationCarriers({ envelope: V9_CANDIDATE_POLICY_V1, gapIds, cards, openEvidence: block });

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
    // The source block is never mutated.
    expect(block.byCard[0]!.documentationOnlyLimited).toBeUndefined();
  });

  it("publishes only the union it was given and still resolves local witnesses on the card", () => {
    const localOnly = buildV9DocumentationCarriers({
      envelope: V9_CANDIDATE_POLICY_V1,
      gapIds: new Map(),
      cards: [{ ...classifiedCard(alpha), pillars: [witness("control", "limited", [smallDatum.gapId])] }],
      openEvidence: evidence([card("alpha", 1)]),
    });
    expect(localOnly.causeGapIds).toEqual([]);
    expect(localOnly.documentationOnlyLimited.get("alpha")).toEqual(["control"]);

    const undocumented = buildV9DocumentationCarriers({
      envelope: V9_CANDIDATE_POLICY_V1,
      gapIds: new Map(),
      cards: [{ ...classifiedCard(alpha), pillars: [witness("control", "limited", [largeDatum.gapId])] }],
      openEvidence: evidence([card("alpha", 1)]),
    });
    expect(undocumented.documentationOnlyLimited.size).toBe(0);

    const absent = buildV9DocumentationCarriers({
      envelope: V9_CANDIDATE_POLICY_V1,
      gapIds: collectV9DocumentationGapIds(V9_CANDIDATE_POLICY_V1, [alpha]),
      cards: [{ ...classifiedCard(alpha), pillars: [witness("control", "limited", [smallDatum.gapId])] }],
      openEvidence: evidence([]),
    });
    expect(absent.documentationOnlyLimited.get("alpha")).toEqual(["control"]);
    expect(absent.openEvidence.byCard).toEqual([]);
  });
});
