import saturn from "../../data/stablecoins/domains/reserves/usdat-saturn.json";
import staked from "../../data/stablecoins/coins/susdat-saturn.json";
import { ReserveSliceSchema } from "../../types/reserves";
import { describe, expect, it } from "vitest";
import {
  type V9DependencyEconomicRole,
  type V9DependencyPlanningAsset,
  type V9DependencyPlanningEdge,
  buildV9DependencyEvaluationPlan,
  distinctV9RootLiabilityIds,
  resolveV9DependencyInputs,
  type V9ResolvedDependencyInputs,
} from "../safety-score-v9/dependencies";
import {
  commonModeSignalSeverity,
  commonModeSignalsByAsset,
  type V9CommonModeContext,
  resolveV9WrapperFormDiscount,
} from "../safety-score-v9/evaluate-set";
import { BRIDGE_OUTSIDER_REACH_MAX_AGE_SEC, compileBridgeReach, countedBridgeShare } from "../safety-score-v9/bridge-outsider-reach";
import type { BridgeRouteControl } from "../../types/stablecoin-meta-control-schemas";
import { resolveUnavailabilityRoots } from "../safety-score-v9/unavailability-roots";
import { V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";
import { evaluateV9ReserveExposures } from "../safety-score-v9/backing";
import { asset as reserveAsset, exposure as reserveExposure, knownStatus as backingKnownStatus } from "./safety-score-v9-backing.test-support";
import { createV9FactGapV3 } from "../safety-score-v9/reasons";
import type { V9AssetFactsV2, V9ReserveExposureFactV2, V9AssetFactsV3 } from "@shared/types/safety-score-v9-facts";
import type { V9BackingAssetInput, V9ResolvedUpstreamExposure } from "../safety-score-v9/backing-primitives";
import {
  coreFixture,
  compileNativeV3FactSet,
  evaluateV9FactSet,
  minimalAsset,
  knownStatus as fixtureKnownStatus,
  SOURCE_FINGERPRINTS,
} from "./safety-score-v9-facts.fixture-support";
import { immutableVaultGateFixture, unresolvedArchetype } from "./safety-score-v9-facts.test-support";
import { resolveChainMaturityAdmissionsAt } from "../../data/safety-score-v9/chain-maturity-reviews-v1";
import type { V9WrapperForm } from "../../types/safety-score-v9-wrapper";
import { resolveV9ParentLimitInput, type V9EvaluatedAsset } from "../safety-score-v9/evaluate-asset";
import { scoreV9EvaluatedAsset, projectV9DependencyScore } from "../safety-score-v9/score";
import { makeV9Pillars as pillars3, makeV9PremiumInput, makeV9ProductionScoreInput } from "./safety-score-v9-score.test-support";
import { resolveV9WrapperParentLimit } from "../safety-score-v9/wrapper-risk";
import { deriveEffectiveDependencies } from "../dependency-derivation";
import { verifiedLiveInheritedExposures } from "../safety-score-v9/backing-inheritance";

const POLICY = V9_CANDIDATE_POLICY_V1;
const STATUS = backingKnownStatus("fixture:claim", "fixture");
const domain = (kind: "reserve-custodian" | "mint-control", key: string) => ({ kind, key }) as const;

function dependencyPlan(activeAssetIds: readonly string[], assets: Parameters<typeof buildV9DependencyEvaluationPlan>[0]["assets"]) {
  return buildV9DependencyEvaluationPlan({ activeAssetIds, assets });
}

function asset(
  assetId: string,
  edges: V9DependencyPlanningAsset["dependencies"]["edges"] = [],
  options: Partial<Omit<V9DependencyPlanningAsset, "assetId" | "dependencies">> = {},
): V9DependencyPlanningAsset {
  return {
    assetId, dependencies: { edges }, reserveExposures: [], exitRoutes: [], controls: [],
    peg: { failureDomains: [] }, supply: { failureDomains: [] }, ...options,
  };
}

function edge(upstreamAssetId: string, dependencyType: "wrapper" | "mechanism" | "collateral", weight = dependencyType === "collateral" ? 0.25 : 1) {
  return {
    edgeKey: `${dependencyType}:${upstreamAssetId}`, upstreamAssetId, dependencyType,
    pathKind: dependencyType === "collateral" ? ("collateral-exposure" as const) : ("serial-dependency" as const),
    economicRole: dependencyType === "collateral" ? ("basket-exposure" as const) : ("serial-claim" as const),
    weight, failureDomains: [],
  };
}

const childPlan = (...edges: V9DependencyPlanningEdge[]) => dependencyPlan(["child", "parent"], [asset("parent"), asset("child", edges)]);
const pairPlan = (edge: V9DependencyPlanningEdge) => dependencyPlan(["a", "b"], [asset("a"), asset("b", [edge])]);

function roleEdge(
  edgeKey: string, upstreamAssetId: string, economicRole: V9DependencyEconomicRole, weight: number,
  failureDomains: V9DependencyPlanningEdge["failureDomains"] = [],
): V9DependencyPlanningEdge {
  const defaultFailureDomains: V9DependencyPlanningEdge["failureDomains"] =
    economicRole === "exit-dependency" ? [{ kind: "redemption-rail", key: `rail:${upstreamAssetId}` }]
    : economicRole === "control-operator" ? [{ kind: "mint-control", key: `operator:${upstreamAssetId}` }]
    : economicRole === "oracle-nav" ? [{ kind: "oracle-feed", key: `oracle:${upstreamAssetId}` }]
    : [];
  return {
    edgeKey, upstreamAssetId,
    dependencyType: economicRole === "serial-claim" ? "wrapper" : economicRole === "basket-exposure" ? "collateral" : "mechanism",
    economicRole, weight, evidenceRefIds: [`evidence:${edgeKey}`],
    failureDomains: failureDomains.length > 0 ? failureDomains : defaultFailureDomains,
  };
}

function veritasExposure(
  key: string, weight: number, trackedAssetId: string | null = null, overrides: Partial<V9ReserveExposureFactV2> = {},
): V9ReserveExposureFactV2 {
  return {
    ...reserveExposure({
      key, weight, trackedAssetId, assetClass: trackedAssetId ? "stablecoin" : "cash",
      issuer: `issuer:${trackedAssetId ?? key}`, policyRuleId: "veritas.required",
    }),
    sourceGenerationId: "reserves:veritas", failureDomains: [], ...overrides,
  };
}

function veritasAsset(
  reserveExposures: readonly V9ReserveExposureFactV2[],
  resolvedUpstreamExposures: readonly V9ResolvedUpstreamExposure[],
  assetId = "veritas-dependency-child",
): V9BackingAssetInput {
  return { ...reserveAsset(reserveExposures, [], backingKnownStatus("evidence:reserve-envelope", "veritas.required")), assetId, resolvedUpstreamExposures };
}

function unavailableUpstream(
  exposureKey: string,
  code: "material-dependency-unavailable" | "nonmaterial-dependency-unavailable",
  upstreamAssetId = "upstream",
): V9ResolvedUpstreamExposure {
  return { exposureKey, upstreamAssetId, score: null, evidenceLevel: "insufficient", cause: "U", causeGapIds: [], reasonCodes: [code], failureDomains: [] };
}

describe("buildV9DependencyEvaluationPlan", () => {
  it("orders upstreams before serial and basket consumers", () => {
    const plan = dependencyPlan(["diamond", "left", "right", "root"], [
      asset("diamond", [edge("left", "wrapper"), edge("right", "collateral")]),
      asset("right", [edge("root", "collateral")]), asset("root"), asset("left", [edge("root", "mechanism")]),
    ]);
    expect(plan.topologicalOrder.indexOf("root")).toBeLessThan(plan.topologicalOrder.indexOf("left"));
    expect(plan.topologicalOrder.indexOf("root")).toBeLessThan(plan.topologicalOrder.indexOf("right"));
    expect(plan.topologicalOrder.indexOf("left")).toBeLessThan(plan.topologicalOrder.indexOf("diamond"));
  });

  it("does not count a serial derivative as a second independent root liability", () => {
    const plan = dependencyPlan(["derivative", "root"], [asset("root"), asset("derivative", [edge("root", "wrapper")])]);
    expect(distinctV9RootLiabilityIds(["root", "derivative"], plan.serialPaths)).toEqual(["root"]);
  });

  it("keeps genuinely independent liabilities distinct for the common-control census", () => {
    const plan = dependencyPlan(["alpha", "beta"], [asset("alpha"), asset("beta")]);
    expect(distinctV9RootLiabilityIds(["alpha", "beta"], plan.serialPaths)).toEqual(["alpha", "beta"]);
  });

  it("keeps sUSDat serial and admits the two USDat claims only as a basket", () => {
    const reserves = saturn.reserves.map(s => ReserveSliceSchema.parse(s));
    const liveReserveSlices = reserves.slice(0, 2).map((s, i) => ({ ...s, pct: i ? 2.531427971443842 : 97.46857202855615 }));
    const legs = deriveEffectiveDependencies({ reserves }, { liveReserveSlices });
    const plan = dependencyPlan([saturn.id, staked.id, "pyusd-paypal", "usdc-circle"], [
      asset("pyusd-paypal"), asset("usdc-circle"), asset(staked.id, [edge(staked.variantOf, "wrapper")]),
      asset(saturn.id, legs.map(l => edge(l.id, l.type!, l.weight))),
    ]);
    expect(plan.serialPaths).toMatchObject([{ upstreamAssetId: saturn.id }]);
    expect(plan.basketPaths).toMatchObject([
      { upstreamAssetId: "pyusd-paypal", weight: expect.closeTo(0.97468572028556, 12) },
      { upstreamAssetId: "usdc-circle", weight: expect.closeTo(0.02531427971444, 12) },
    ]);
  });

  it("suppresses a duplicate basket role when the same upstream is serial", () => {
    const plan = childPlan(edge("parent", "collateral", 0.8), edge("parent", "wrapper"));
    expect(plan.serialPaths).toHaveLength(1);
    expect(plan.basketPaths).toHaveLength(0);
    expect(plan.suppressedRoles).toEqual([expect.objectContaining({ reason: "serial-role-dominates", suppressedEdgeKey: "collateral:parent" })]);
  });

  it("keeps distinct same-role holder slices and their complete plan deterministic", () => {
    const edges = ["slice:z", "slice:a"].map((key) => roleEdge(key, "parent", "basket-exposure", 0.5));
    const plan = dependencyPlan(["child", "parent"], [asset("parent"), asset("child", edges)]);
    expect(plan.basketPaths.map((p) => ({ key: p.edgeKey, exposure: p.exposureKey, evidence: p.evidenceRefIds })))
      .toEqual(["slice:a", "slice:z"].map((key) => ({ key, exposure: key, evidence: [`evidence:${key}`] })));
    expect(plan.suppressedRoles).toEqual([]);
    expect(dependencyPlan(["parent", "child"], [asset("child", [...edges].reverse()), asset("parent")])).toEqual(plan);
    expect(() => childPlan(edges[0]!, edges[0]!)).toThrow(/duplicate/i);
  });

  it("marks SCC members and serial descendants while leaving basket consumers bounded", () => {
    const plan = dependencyPlan(["a", "b", "basket", "serial"], [
      asset("a", [edge("b", "wrapper")]), asset("b", [edge("a", "mechanism")]),
      asset("serial", [edge("a", "wrapper")]), asset("basket", [edge("a", "collateral")]),
    ]);
    expect(plan.cyclicComponents).toEqual([["a", "b"]]);
    expect(plan.serialBlockedDescendants).toEqual(["serial"]);
    const resolved = resolveV9DependencyInputs(plan, [{
      assetId: "a", score: null, backingScore: null, partialEvidence: {
        reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["exit"], excludedComponentKeys: [], causes: ["A"], causeGapIds: ["gap"],
      },
    }, { assetId: "b", score: null, backingScore: null }]);
    expect(resolved.find((item) => item.assetId === "serial")?.serial[0]?.partialEvidence).toBeNull();
    expect(resolved.find((item) => item.assetId === "serial")?.cycleBlocked).toBe(true);
    expect(resolved.find((item) => item.assetId === "basket")?.cycleBlocked).toBe(false);
    expect(resolved.find((item) => item.assetId === "basket")?.basket[0]?.boundedUnknown).toBe(true);
  });

  it("uses final score for serial claims and backing score for collateral baskets", () => {
    const plan = dependencyPlan(["basket", "parent", "serial"], [
      asset("parent"), asset("serial", [edge("parent", "wrapper")]), asset("basket", [edge("parent", "collateral", 1)]),
    ]);
    const resolved = resolveV9DependencyInputs(plan, [{ assetId: "parent", score: null, backingScore: 82 }]);
    expect(resolved.find((item) => item.assetId === "serial")?.serial).toMatchObject([
      { upstreamAssetId: "parent", score: null, blocked: false, ratingStatus: "pipeline-gap", cause: "U" },
    ]);
    expect(resolved.find((item) => item.assetId === "basket")?.basket).toMatchObject([
      { upstreamAssetId: "parent", weight: 1, score: 82, boundedUnknown: false },
    ]);
  });

  it("propagates only the immediate parent result through a nested wrapper", () => {
    const plan = dependencyPlan(["child", "parent", "root"], [
      asset("root"), asset("parent", [edge("root", "wrapper")]), asset("child", [edge("parent", "wrapper")]),
    ]);
    const resolved = resolveV9DependencyInputs(plan, [{ assetId: "root", score: 90, backingScore: 94 }, { assetId: "parent", score: 84, backingScore: 88 }]);
    expect(resolved.find((item) => item.assetId === "parent")?.serial[0]?.score).toBe(90);
    expect(resolved.find((item) => item.assetId === "child")?.serial).toMatchObject([{ upstreamAssetId: "parent", score: 84, blocked: false }]);
  });

  it("groups repeated cross-pillar failure domains once", () => {
    const shared = domain("reserve-custodian", "bank-a");
    const plan = dependencyPlan(["asset"], [asset("asset", [], {
      reserveExposures: [{ exposureKey: "cash", failureDomains: [shared] }],
      exitRoutes: [{ routeKey: "redeem", failureDomains: [shared] }],
      controls: [{ controlKey: "custody", failureDomains: [shared] }],
    })]);
    expect(plan.commonModeGroups).toEqual([{
      failureDomain: shared,
      members: [
        { assetId: "asset", owner: "backing", pathKey: "cash" },
        { assetId: "asset", owner: "control", pathKey: "custody" },
        { assetId: "asset", owner: "exit", pathKey: "redeem" },
      ],
    }]);
  });

  it("joins retained chain display aliases across assets without mutating the fact inputs", () => {
    const displayDomain = { kind: "chain" as const, key: "Hyperliquid L1" };
    const canonicalDomain = { kind: "chain" as const, key: "hyperliquid" };
    const assets = [
      asset("display", [], { exitRoutes: [{ routeKey: "display-route", failureDomains: [displayDomain] }] }),
      asset("canonical", [], { exitRoutes: [{ routeKey: "canonical-route", failureDomains: [canonicalDomain] }] }),
    ];
    const before = structuredClone(assets);
    const plan = dependencyPlan(["canonical", "display"], assets);
    expect(plan.commonModeGroups).toEqual([{
      failureDomain: canonicalDomain,
      members: [{ assetId: "canonical", owner: "exit", pathKey: "canonical-route" }, { assetId: "display", owner: "exit", pathKey: "display-route" }],
    }]);
    expect(displayDomain).toEqual({ kind: "chain", key: "Hyperliquid L1" });
    expect(assets).toEqual(before);
  });

  it("joins unresolved chain case variants while collapsing same-path canonical collisions", () => {
    const plan = dependencyPlan(["left", "right"], [
      asset("left", [], { exitRoutes: [{ routeKey: "left-route", failureDomains: [{ kind: "chain", key: "Future Network" }, { kind: "chain", key: "future network" }] }] }),
      asset("right", [], { supply: { failureDomains: [{ kind: "chain", key: "FUTURE NETWORK" }] } }),
    ]);
    expect(plan.commonModeGroups).toEqual([{
      failureDomain: { kind: "chain", key: "future network" },
      members: [{ assetId: "left", owner: "exit", pathKey: "left-route" }, { assetId: "right", owner: "supply", pathKey: "supply" }],
    }]);
  });

  it("is invariant to asset and edge ordering", () => {
    const assets = [asset("root"), asset("child", [edge("root", "wrapper"), edge("root", "collateral")])];
    const forward = dependencyPlan(["root", "child"], assets);
    const reverse = dependencyPlan(["child", "root"], [...assets].reverse().map((item) => ({ ...item, dependencies: { edges: [...item.dependencies.edges].reverse() } })));
    expect(reverse).toEqual(forward);
  });

  it("resolves exit, control/operator, and oracle/NAV roles from only their relevant upstream dimensions", () => {
    const plan = childPlan(
      roleEdge("basket:parent", "parent", "basket-exposure", 0.3),
      roleEdge("exit:parent", "parent", "exit-dependency", 0.75),
      roleEdge("control:parent", "parent", "control-operator", 0.4),
      roleEdge("oracle:parent", "parent", "oracle-nav", 0.6),
    );
    expect(plan.serialPaths).toHaveLength(0);
    expect(plan.basketPaths).toHaveLength(1);
    expect(plan.exitPaths).toHaveLength(1);
    expect(plan.controlPaths).toHaveLength(1);
    expect(plan.oracleNavPaths).toHaveLength(1);
    const resolved = resolveV9DependencyInputs(plan, [
      { assetId: "parent", score: 88, backingScore: 91, exitScore: 78, accessScore: 66, controlScore: 72, oracleNavScore: 81 },
    ]).find((input) => input.assetId === "child")!;
    const byRole = new Map(resolved.roleInputs!.map((input) => [input.role, input]));
    expect(byRole.get("basket-exposure")).toMatchObject({ score: 91, inheritedDimensions: ["backing"], boundedUnknown: false });
    expect(byRole.get("exit-dependency")).toMatchObject({ score: 66, inheritedDimensions: ["exit", "access"], boundedUnknown: false });
    expect(byRole.get("control-operator")).toMatchObject({ score: 72, inheritedDimensions: ["control"], boundedUnknown: false });
    expect(byRole.get("oracle-nav")).toMatchObject({ score: 81, inheritedDimensions: ["oracle-nav"], boundedUnknown: false });
  });

  it("records unavailable exit access and preserves exact diagnostic attribution", () => {
    const rail = domain("reserve-custodian", "bank-a");
    const plan = childPlan({ ...roleEdge("exit:parent", "parent", "exit-dependency", 0.4, [rail]), evidenceRefIds: ["evidence:rail"] });
    const resolved = resolveV9DependencyInputs(plan, [{ assetId: "parent", score: 90, backingScore: 90, exitScore: 84 }])
      .find((input) => input.assetId === "child")!;
    expect(resolved.cycleBlocked).toBe(false);
    expect(resolved.roleInputs).toMatchObject([{
      assetId: "child", upstreamAssetId: "parent", edgeKey: "exit:parent", exposureKey: "exit:parent",
      riskEventKey: "dependency-event:reserve-custodian:bank-a", dependencyType: "mechanism", role: "exit-dependency",
      weight: 0.4, inheritedDimensions: ["exit", "access"], unavailableDimensions: ["access"],
      score: null, boundedUnknown: true, cycleBlocked: false, evidenceRefIds: ["evidence:rail"], failureDomains: [rail],
    }]);
  });

  it.each(["C", "U"] as const)("retains numeric %s role provenance for diagnostics", (cause) => {
    for (const score of [25, 80]) {
      const plan = childPlan(roleEdge("operator", "parent", "control-operator", 1));
      const resolved = resolveV9DependencyInputs(plan, [{
        assetId: "parent", score: 80, backingScore: 90, controlScore: score,
        dimensionCauses: { control: cause }, causeGapIds: ["topology:missing"], limitedEvidenceCauses: [cause],
      }]).find((input) => input.assetId === "child")!;
      expect(resolved.roleInputs![0]).toMatchObject({ score, cause, boundedUnknown: true, unavailableDimensions: [], causeGapIds: ["topology:missing"] });
    }
  });

  it("lets serial inheritance dominate other roles once while retaining their distinct failure domains", () => {
    const shared = domain("reserve-custodian", "bank-a");
    const oracle = { kind: "oracle-feed" as const, key: "feed-a" };
    const plan = dependencyPlan(["child", "parent"], [
      asset("parent"),
      asset("child", [
        roleEdge("serial:parent", "parent", "serial-claim", 1, [shared]),
        roleEdge("exit:parent", "parent", "exit-dependency", 0.5, [shared]),
        roleEdge("oracle:parent", "parent", "oracle-nav", 0.5, [oracle]),
      ], { exitRoutes: [{ routeKey: "local-redeem", failureDomains: [shared] }] }),
    ]);
    expect(plan.serialPaths).toEqual([expect.objectContaining({ edgeKey: "serial:parent", failureDomains: [oracle, shared] })]);
    expect(plan.exitPaths).toHaveLength(0);
    expect(plan.oracleNavPaths).toHaveLength(0);
    expect(plan.suppressedRoles).toEqual([
      expect.objectContaining({ selectedRole: "serial-claim", suppressedRole: "exit-dependency", reason: "serial-role-dominates" }),
      expect.objectContaining({ selectedRole: "serial-claim", suppressedRole: "oracle-nav", reason: "serial-role-dominates" }),
    ]);
    expect(plan.commonModeGroups.find((group) => group.failureDomain.key === "bank-a")?.members).toEqual([
      { assetId: "child", owner: "dependency", pathKey: "serial:parent" },
      { assetId: "child", owner: "exit", pathKey: "local-redeem" },
    ]);
  });

  it("preserves distinct authored slices for the same upstream and role", () => {
    const first = domain("reserve-custodian", "bank-a");
    const second = { kind: "redemption-rail" as const, key: "rail-b" };
    const edges = [roleEdge("z-larger", "parent", "exit-dependency", 0.7, [first]), roleEdge("a-smaller", "parent", "exit-dependency", 0.3, [second])];
    const forward = dependencyPlan(["child", "parent"], [asset("parent"), asset("child", edges)]);
    expect(dependencyPlan(["parent", "child"], [asset("child", [...edges].reverse()), asset("parent")])).toEqual(forward);
    expect(forward.exitPaths).toEqual([
      expect.objectContaining({ edgeKey: "a-smaller", exposureKey: "a-smaller", weight: 0.3, failureDomains: [second] }),
      expect.objectContaining({ edgeKey: "z-larger", exposureKey: "z-larger", weight: 0.7, failureDomains: [first] }),
    ]);
    expect(forward.suppressedRoles).toEqual([]);
  });

  it("contains non-serial role cycles to the affected dimensions instead of blocking the whole claim", () => {
    const plan = dependencyPlan(["a", "b"], [
      asset("a", [roleEdge("a-exit-b", "b", "exit-dependency", 1)]),
      asset("b", [roleEdge("b-control-a", "a", "control-operator", 1)]),
    ]);
    const scores = (assetId: string) => ({ assetId, score: 80, backingScore: 80, exitScore: 80, accessScore: 80, controlScore: 80 });
    const resolved = resolveV9DependencyInputs(plan, [scores("a"), scores("b")]);
    expect(plan.cyclicComponents).toEqual([["a", "b"]]);
    expect(plan.serialCycleAssetIds).toEqual([]);
    expect(plan.serialBlockedDescendants).toEqual([]);
    expect(resolved.every((input) => !input.cycleBlocked)).toBe(true);
    expect(resolved.flatMap((input) => input.roleInputs ?? [])).toEqual([
      expect.objectContaining({ edgeKey: "a-exit-b", score: null, boundedUnknown: true, cycleBlocked: true }),
      expect.objectContaining({ edgeKey: "b-control-a", score: null, boundedUnknown: true, cycleBlocked: true }),
    ]);
  });

  it("rejects omissions and dependencies outside the active set", () => {
    expect(() => dependencyPlan(["a", "b"], [asset("a")])).toThrow(/exact active asset set/);
    expect(() => dependencyPlan(["a"], [asset("a", [edge("missing", "wrapper")])])).toThrow(/Invalid.*dependency/);
    expect(() => pairPlan({ ...roleEdge("invalid-role", "a", "basket-exposure", 0.5), economicRole: "unknown-role" } as never)).toThrow(/supported economic role/);
    expect(() => pairPlan(roleEdge("partial-serial", "a", "serial-claim", 0.5))).toThrow(/must cover the whole claim/);
    expect(() => pairPlan({ ...roleEdge("exit-without-domain", "a", "exit-dependency", 1), failureDomains: [] })).toThrow(/requires a failure domain/);
    expect(() => pairPlan({ ...roleEdge("control-without-evidence", "a", "control-operator", 1), evidenceRefIds: [] })).toThrow(/requires evidence attribution/);
  });
});

describe("reserve-projected dependency causal bindings", () => {
  const gap = createV9FactGapV3({
    gapId: "child:gap:effective-dependencies", reasonCode: "unreviewed-dependency-relationships",
    ownerDomain: "dependency", policyRuleId: "v9.dependencies.effective-set", responsibility: "unresearched",
    observationState: "missing", path: { kind: "local-component", componentKey: "effective-dependencies" },
    causeScope: { pillar: "backing", componentKey: "effective-dependencies", factorKey: null, exposureId: null, routeKey: null, requiredDatum: "effective-dependencies" },
    message: "The measured reserve's dependency identity is unresolved.",
  });
  const rows = [
    reserveExposure({ key: "savings-claim", weight: 0.99, trackedAssetId: "savings-parent" }),
    reserveExposure({ key: "serial-parent-dust", weight: 0.01, trackedAssetId: "serial-parent" }),
  ];

  it("binds a real retained dependency gap without dropping the reserve claim or serial parent", () => {
    const result = evaluateV9ReserveExposures({
      ...reserveAsset(rows, [gap]), seriallyResolvedUpstreamAssetIds: ["serial-parent"],
      unresolvedUpstreamProjectionAttributions: [{ causalKey: gap.gapId, responsibility: gap.responsibility }],
    }, POLICY);
    expect(result.unresolved).toContainEqual(expect.objectContaining({
      code: "material-dependency-unavailable", pathKey: "reserve:savings-claim", causalKey: gap.gapId, cause: "U", causeGapIds: [gap.gapId],
    }));
    expect(result.contributions).toContainEqual(expect.objectContaining({ componentKey: "reserve:savings-claim", normalizedWeight: 0.99, upstreamAssetId: "savings-parent" }));
    expect(rows.map((row) => row.weight)).toEqual([0.99, 0.01]);
    expect(result.unresolved.some((r) => r.pathKey === "reserve:serial-parent-dust" && r.code === "nonmaterial-dependency-unavailable")).toBe(false);
  });

  it.each(["dependency-projection:unattributed", "absent:gap", "local:gap"])(
    "keeps %s unbound when no actual dependency-owned witness exists", (causalKey) => {
      const result = evaluateV9ReserveExposures({
        ...reserveAsset(rows, [{ ...gap, gapId: "local:gap", ownerDomain: "backing" as const }]),
        seriallyResolvedUpstreamAssetIds: ["serial-parent"],
        unresolvedUpstreamProjectionAttributions: [{ causalKey, responsibility: "method-unsupported" }],
      }, POLICY);
      expect(result.unresolved).toContainEqual(expect.objectContaining({ code: "material-dependency-unavailable", causalKey, cause: "U", causeGapIds: [] }));
      expect(result.contributions.find((row) => row.componentKey === "reserve:savings-claim")!.normalizedWeight).toBe(0.99);
    },
  );
});

describe("commonModeSignalSeverity proportional materiality", () => {
  const materiality = POLICY.policy.semantic.materiality;
  const context = (
    shareBySlug: Record<string, number> = {}, unattributedShare = 0,
    dexExposureByDomain: Record<string, { lower: number; upper: number }> = {},
    bridgeExposureByDomain: Record<string, { shareBounds: { lower: number; upper: number }; reviewedTiers: readonly string[]; reviewedTiersComplete?: boolean }> = {},
    supplyComplete = true, unmatchedChainLabelPoolShare = 0,
  ): V9CommonModeContext => ({
    supplyExposure: { shareBySlug: new Map(Object.entries(shareBySlug)), unattributedShare, unmatchedChainLabelPoolShare, complete: supplyComplete },
    dexExposureByDomain: new Map(Object.entries(dexExposureByDomain)),
    bridgeExposureByDomain: new Map(Object.entries(bridgeExposureByDomain).map(([key, e]) => [key, { ...e, unlocatedShare: 0, reviewedTiersComplete: e.reviewedTiersComplete ?? true }])) as V9CommonModeContext["bridgeExposureByDomain"],
  });
  const failClosed = context({}, 1, {}, {}, false);
  const defaultReviews = new Map(resolveChainMaturityAdmissionsAt().reviews.map((review) => [review.chainSlug, review]));
  const sev = (kind: Parameters<typeof commonModeSignalSeverity>[0]["kind"], key: string, ctx = failClosed) =>
    commonModeSignalSeverity({ kind, key }, ctx, materiality, defaultReviews);
  const celo = (...args: Parameters<typeof context>) => sev("chain", "celo", context(...args));
  const BANDS = [[0.0999, "low"], [0.1, "moderate"], [0.2499, "moderate"], [0.25, "high"]] as const;

  it("keeps reviewed mature chains diagnostic regardless of exposure", () => {
    for (const chain of materiality.matureChains) expect(sev("chain", chain)).toBe("low");
  });

  it("normalizes DefiLlama display-name chain keys to their canonical slug before matching", () => {
    for (const [displayName, slug] of [["Celo", "celo"], ["Monad", "monad"]] as const) {
      expect(materiality.matureChains).not.toContain(slug);
      expect(sev("chain", displayName, context({ [slug]: 0.25 }))).toBe("high");
      expect(sev("chain", displayName, context({ [slug]: 0.05 }))).toBe("low");
    }
    expect(materiality.matureChains).toContain("ethereum");
    expect(sev("chain", "Ethereum")).toBe("low");
  });

  it("grades authored chain failures at the 10% and 25% boundaries", () => {
    expect(materiality.commonModeSignal.severity).toBe("high");
    expect(materiality.commonModeShareThreshold).toBe(0.1);
    expect(materiality.commonModeHighShareThreshold).toBe(0.25);
    for (const [share, severity] of BANDS) {
      expect(celo({ celo: share })).toBe(severity);
      expect(sev("chain", "Celo", context({ celo: share }))).toBe(severity);
    }
    expect(celo({}, 0)).toBe("low");
    expect(celo({}, 0.000812)).toBe("low");
    expect(celo({}, 0.1)).toBe("moderate");
    expect(celo({}, 0.25)).toBe("high");
    expect(celo({}, 0.000812, {}, {}, false)).toBe("high");
    expect(celo({ celo: 0.0999 }, 0.0002)).toBe("moderate");
    expect(celo({}, 0, {}, {}, false)).toBe("high");
    expect(sev("chain", "celo")).toBe("high");
    expect(celo({}, 0.36)).toBe("high");
    expect(sev("chain", "unknown-l2", context({}, 0.36))).toBe("low");
  });

  it("excludes an immaterial unrecognized-label pool from the unattributed add-on (RULED D-J)", () => {
    expect(celo({ celo: 0.099 }, 0.099, {}, {}, true, 0.099)).toBe("low");
    expect(celo({ celo: 0.099 }, 0.1, {}, {}, true, 0.1)).toBe("moderate");
    expect(celo({ celo: 0.08 }, 0.16, {}, {}, true, 0.08)).toBe("moderate");
    expect(celo({ celo: 0.08 }, 0.08, {}, {}, true, 0)).toBe("moderate");
  });

  it("grades DEX common mode on conservative capacity bounds while mature venues stay diagnostic", () => {
    expect(materiality.matureVenues).toEqual(expect.arrayContaining(["curve", "balancer", "raydium", "uniswap"]));
    for (const venue of ["curve", "balancer", "raydium", "uniswap", "Curve", "RAYDIUM", "UNISWAP"]) {
      expect(sev("dex-protocol", venue)).toBe("low");
    }
    const key = "dex-protocol:futuredex";
    for (const [share, severity] of BANDS) expect(sev("dex-protocol", "futuredex", context({}, 0, { [key]: { lower: share, upper: share } }))).toBe(severity);
    expect(sev("dex-protocol", "futuredex", context({}, 0, { [key]: { lower: 0.0499, upper: 1 } }))).toBe("high");
    expect(sev("dex-protocol", "futuredex")).toBe("high");
  });

  it("grades bridge common mode by reviewed exposure without tier overrides", () => {
    const domainKey = "bridge-route:protocol:chainlink-ccip";
    const ccip = (lower: number, upper: number, reviewedTiers: readonly string[], reviewedTiersComplete = true) =>
      sev("bridge-route", "protocol:chainlink-ccip", context({}, 0, {}, { [domainKey]: { shareBounds: { lower, upper }, reviewedTiers, reviewedTiersComplete } }));
    for (const [share, severity] of BANDS) {
      for (const tier of ["canonical-rollup-bridge", "opaque-or-unknown"] as const) {
        expect(ccip(share, share, [tier])).toBe(severity);
      }
    }
    expect(ccip(0.01, 0.2499, ["external-validated-network"])).toBe("moderate");
    expect(ccip(0.01, 0.0499, ["external-validated-network"], false)).toBe("high");
    expect(ccip(0.12, 1, ["external-validated-network"], false)).toBe("moderate");
    expect(ccip(0, 1, ["external-validated-network"])).toBe("high");
    expect(sev("bridge-route", "protocol:chainlink-ccip")).toBe("high");
  });

  it("compiles what outsiders can mint or release per bridge network", () => {
    const deploymentId = "ethereum:0xabc", observedAt = "2026-10-01", start = Date.parse(observedAt) / 1000;
    const limit = { kind: "mint-limit", capacityTokens: 10, refillTokensPerSec: 0 };
    const compile = (records: readonly (Record<string, unknown> | null)[], { assetId = "usdg-paxos", age = 0, unit = 1 as number | null } = {}) => {
      const controls = records.map((record, index) => ({
        failureDomainKeys: [["protocol:layerzero-oft", "bridge:layerzero"][index % 2]!],
        control: {
          capabilities: [record?.kind === "escrow" ? "escrow" : "bridge-mint"], routeRefs: [deploymentId],
          ...(record && { outsiderReach: [{ routeRef: deploymentId, observedAt, ...record }] }),
        } as unknown as BridgeRouteControl,
      }));
      const run = (rows: typeof controls) => compileBridgeReach({ assetId, deploymentId, controls: rows, clockSec: start + age,
        tokenShare: (tokens) => unit === null ? null : tokens * unit / 100 });
      expect(run([...controls].reverse())).toEqual(run(controls));
      return run(controls).map(({ key, mintShare, releaseShare }) => [key, mintShare, releaseShare]);
    };
    const row = (mintShare: number | null, releaseShare = 0) => [["protocol:layerzero-v2", mintShare, releaseShare]];
    const signed = { kind: "issuer-signature", signer: "paxos" }, maxAge = BRIDGE_OUTSIDER_REACH_MAX_AGE_SEC;
    expect(compile([signed])).toEqual(row(0));
    expect(compile([signed], { assetId: "ausd-agora" })).toEqual(row(null));
    expect(compile([limit, { ...limit, refillTokensPerSec: 10 / 86_400 }])).toEqual(row(expect.closeTo(0.3, 9) as never));
    expect(compile([limit, null])).toEqual(row(null));
    expect(compile([limit, { kind: "escrow", heldTokens: 5 }])).toEqual(row(0.1, 0.05));
    expect(compile([limit], { age: maxAge })).toEqual(row(0.1));
    for (const options of [{ age: maxAge + 1 }, { age: -1 }, { unit: null }]) expect(compile([limit], options)).toEqual(row(null));
    const unread = (routeKeys: string[], ...controls: string[][]) => compileBridgeReach({ assetId: "x", deploymentId, clockSec: start, tokenShare: () => 1, routeKeys,
      controls: controls.map(([name, capability]) => ({ failureDomainKeys: [name!], control: { capabilities: [capability], routeRefs: [deploymentId] } as unknown as BridgeRouteControl })) })
      .map(({ key, mintShare }) => mintShare ?? key);
    expect(unread([], ["contract:a", "bridge-mint"], ["safe:b", "admin"], ["protocol:layerzero", "validator"])).toEqual(["contract:a", "protocol:layerzero-v2"]);
    expect(unread(["contract:r", "bridge:chainlink-ccip"], ["wormhole:ntt:eurm", "admin"])).toEqual(["protocol:chainlink-ccip", "protocol:wormhole"]);
    const counted = (mintShare: number | null, releaseShare: number, backing = 0) =>
      countedBridgeShare({ key: "k", mintShare, releaseShare }, 0.4, backing);
    expect([counted(null, 0), counted(0.1, 0), counted(0.9, 0), counted(0, 0.3, 0.2), counted(0, 0.2, 0.3)])
      .toEqual([0.4, 0.1, 0.4, expect.closeTo(0.1, 9), 0]);
  });

  it("keeps reserve-issuer, reserve-custodian and oracle-feed diagnostic and serial control domains high", () => {
    expect(sev("reserve-issuer", "United States Treasury")).toBe("low");
    expect(sev("reserve-custodian", "entity:the-bank-of-new-york-mellon")).toBe("low");
    expect(sev("oracle-feed", "feed:ethereum:0xf4030086522a5beea4988f8ca5b36dbc97bee88c")).toBe("low");
    for (const [kind, key] of [["mint-control", "mechanism:x"], ["upgrade-control", "admin:x"]] as const) {
      expect(sev(kind, key, context({ fantom: 0.01 }))).toBe("high");
    }
  });

  it("collects shared oracle-feed and custody-profile common modes as measured-adverse diagnostic signals", () => {
    const known = {
      applicability: { state: "required" as const, policyRuleId: "v9.test", rationale: null, gapId: null },
      observationState: "known" as const, evidenceRefIds: ["ev:1"], gapIds: [],
    };
    const makeAsset = (assetId: string) => ({
      assetId, assetIssuerKey: `issuer:${assetId}`, dependencies: { status: known, edges: [] },
      reserveExposures: [], exitRoutes: [], controls: [],
      custodyFailureDomains: { status: known, failureDomains: [{ kind: "reserve-custodian" as const, key: "entity:the-bank-of-new-york-mellon" }] },
      oracle: { status: known, failureDomains: [{ kind: "oracle-feed" as const, key: "feed:ethereum:0xf4030086522a5beea4988f8ca5b36dbc97bee88c" }] },
      peg: { status: known, failureDomains: [] },
      supply: { status: known, failureDomains: [], circulatingUsd: 100, chainDistribution: null, selectedBridgeRoutes: [], selectedRouteSupplyShare: null, unknownRouteSupplyShare: null, unreviewedRouteSupplyShare: null },
      bridge: { status: known, routes: [] }, dexExposureByDomain: new Map(),
    });
    const assets = [makeAsset("alpha"), makeAsset("beta")];
    const plan = buildV9DependencyEvaluationPlan({ activeAssetIds: ["alpha", "beta"], assets });
    expect(plan.commonModeGroups.map((g) => `${g.failureDomain.kind}:${g.failureDomain.key}`)).toEqual([
      "oracle-feed:feed:ethereum:0xf4030086522a5beea4988f8ca5b36dbc97bee88c",
      "reserve-custodian:entity:the-bank-of-new-york-mellon",
    ]);
    const signals = commonModeSignalsByAsset(plan, POLICY, new Map(assets.map((a) => [a.assetId, a as never])));
    expect(signals.get("alpha")).toEqual([
      expect.objectContaining({ severity: "low", responsibility: "measured-adverse", failureDomainKeys: ["oracle-feed:feed:ethereum:0xf4030086522a5beea4988f8ca5b36dbc97bee88c"] }),
      expect.objectContaining({ severity: "low", responsibility: "measured-adverse", failureDomainKeys: ["reserve-custodian:entity:the-bank-of-new-york-mellon"] }),
    ]);
  });

  it("prices an authored failure high when unattributed supply pushes its conservative upper bound to >=25%", () => {
    expect(celo({ celo: 0.2 }, 0.05)).toBe("high");
  });

  it("resolves versioned measured-execution protocol keys to their venue family", () => {
    for (const key of ["uniswap-v3", "pancakeswap-v3"]) {
      expect(sev("dex-protocol", key, context({}, 0)), `${key} unknown share`).toBe("low");
      expect(sev("dex-protocol", key, context({}, 0, { [`dex-protocol:${key}`]: { lower: 0.25, upper: 0.25 } })), `${key} at the high threshold`).toBe("low");
    }
    expect(sev("dex-protocol", "futuredex-v2", context({}, 0))).toBe("high");
    expect(sev("dex-protocol", "futuredex-v2", context({}, 0, { "dex-protocol:futuredex-v2": { lower: 0.15, upper: 0.15 } }))).toBe("moderate");
  });

  it("pins the ruled mature-chain membership and the fail-closed common-mode signal", () => {
    expect(materiality.matureChains).toEqual(["base", "ethereum", "hedera"]);
    expect(materiality.commonModeSignal).toEqual({ kind: "critical-dependency", severity: "high" });
  });
});

describe("cause-aware reserve look-through", () => {
  it.each(["A", "B", "C", "U"] as const)("keeps upstream cause %s distinct from measured backing quality", (cause) => {
    const reserve = reserveExposure({ key: "parent-holding", weight: 1, assetClass: "stablecoin", trackedAssetId: "parent", issuer: "issuer" });
    const result = evaluateV9ReserveExposures({
      ...reserveAsset([reserve]),
      resolvedUpstreamExposures: [{
        exposureKey: reserve.exposureKey, upstreamAssetId: "parent", score: null, cause,
        ratingStatus: cause === "A" || cause === "B" ? "pipeline-gap" : "not-rated",
        causeGapIds: [`parent:${cause}`], limitedEvidenceCauses: cause === "C" || cause === "U" ? [cause] : [],
        reasons: [], failureDomains: [], evidenceLevel: "limited", reasonCodes: [],
      }],
    }, POLICY);
    const inherited = result.contributions.find((row) => row.source === "reserve-exposure")!;
    if (cause === "A" || cause === "B") {
      expect(inherited).toMatchObject({ score: null, effectiveScoringWeight: 0, scoringDisposition: cause === "A" ? "excluded-pipeline" : "excluded-uncurated" });
      expect(result.score).toBeNull();
    } else {
      expect(inherited).toMatchObject({ score: POLICY.policy.semantic.unknownQuality.backing[cause], cause });
      expect(result.score).not.toBeNull();
    }
    expect(inherited.causeGapIds).toContain(`parent:${cause}`);
  });

  it("retains admitted local adverse backing even when an upstream reader is unavailable", () => {
    const reserve = {
      ...reserveExposure({ key: "impaired-local", weight: 1, assetClass: "private-credit", trackedAssetId: "parent", issuer: "issuer" }),
      liquidityHorizon: "over-seven-days" as const, maturityDaysMax: 730,
    };
    const result = evaluateV9ReserveExposures({
      ...reserveAsset([reserve]),
      resolvedUpstreamExposures: [{
        exposureKey: reserve.exposureKey, upstreamAssetId: "parent", score: null, cause: "A",
        ratingStatus: "pipeline-gap", causeGapIds: ["parent:A"], limitedEvidenceCauses: [], reasons: [], failureDomains: [],
        evidenceLevel: "limited", reasonCodes: [],
      }],
    }, POLICY);
    expect(result.contributions.find((row) => row.source === "reserve-exposure")).toMatchObject({ cause: "D", scoringDisposition: "measured-adverse" });
    expect(result.score).not.toBeNull();
    expect(result.score!).toBeLessThanOrEqual(POLICY.policy.semantic.backing.structural.unsafeExposureQuality);
  });
});

// VERITAS dependency / materiality repros (VER-003, VER2-001 and VERITAS-II).
describe("VERITAS finding VER-003: nonmaterial dependency diagnostic becomes a pillar penalty", () => {
  it("preserves diagnostic treatment for a 1% unavailable upstream", () => {
    const result = evaluateV9ReserveExposures(
      veritasAsset([veritasExposure("cash", 0.99), veritasExposure("upstream", 0.01, "upstream")], [unavailableUpstream("upstream", "nonmaterial-dependency-unavailable")]),
      POLICY,
    );
    expect(result.unresolved).toContainEqual(expect.objectContaining({ code: "nonmaterial-dependency-unavailable", treatment: "diagnostic" }));
  });
});

describe("VERITAS II dependency invariants", () => {
  const ASSET_IDS = ["a", "b", "c", "d"] as const;
  const POSSIBLE_DAG_EDGES = [["a", "b"], ["a", "c"], ["a", "d"], ["b", "c"], ["b", "d"], ["c", "d"]] as const;
  const dependencyEdge = (upstreamAssetId: string, assetId: string, role: "serial" | "basket"): V9DependencyPlanningEdge => ({
    edgeKey: `${role}:${upstreamAssetId}:${assetId}`, upstreamAssetId,
    dependencyType: role === "serial" ? "wrapper" : "collateral",
    economicRole: role === "serial" ? "serial-claim" : "basket-exposure",
    weight: role === "serial" ? 1 : 0.25, failureDomains: [],
  });
  function dagAssets(encodedRoles: number): V9DependencyPlanningAsset[] {
    const edgesByAsset = new Map<string, V9DependencyPlanningEdge[]>();
    let remaining = encodedRoles;
    for (const [upstreamAssetId, assetId] of POSSIBLE_DAG_EDGES) {
      const role = remaining % 3;
      remaining = Math.floor(remaining / 3);
      if (role === 0) continue;
      edgesByAsset.set(assetId, [...(edgesByAsset.get(assetId) ?? []), dependencyEdge(upstreamAssetId, assetId, role === 1 ? "serial" : "basket")]);
    }
    return ASSET_IDS.map((assetId) => asset(assetId, edgesByAsset.get(assetId) ?? []));
  }
  function compositions(total: number, parts: number): number[][] {
    if (parts === 1) return [[total]];
    const result: number[][] = [];
    for (let first = 1; first <= total - parts + 1; first += 1) {
      for (const tail of compositions(total - first, parts - 1)) result.push([first, ...tail]);
    }
    return result;
  }

  it("keeps all 729 four-node DAG role assignments ordered, resolved, and permutation-stable", () => {
    for (let encodedRoles = 0; encodedRoles < 3 ** POSSIBLE_DAG_EDGES.length; encodedRoles += 1) {
      const assets = dagAssets(encodedRoles);
      const plan = dependencyPlan(ASSET_IDS, assets);
      const reversed = dependencyPlan(
        [...ASSET_IDS].reverse(),
        [...assets].reverse().map((a) => asset(a.assetId, [...a.dependencies.edges].reverse())),
      );
      expect(reversed, `permutation ${encodedRoles}`).toEqual(plan);
      for (const path of [...plan.serialPaths, ...plan.basketPaths]) {
        expect(plan.topologicalOrder.indexOf(path.upstreamAssetId), `upstream order ${encodedRoles}:${path.edgeKey}`)
          .toBeLessThan(plan.topologicalOrder.indexOf(path.assetId));
      }
      const resolved = resolveV9DependencyInputs(plan, ASSET_IDS.map((assetId, index) => ({ assetId, score: 90 - index, backingScore: 90 - index })));
      expect(resolved.flatMap((e) => e.serial), `serial count ${encodedRoles}`).toHaveLength(plan.serialPaths.length);
      expect(resolved.flatMap((e) => e.basket), `basket count ${encodedRoles}`).toHaveLength(plan.basketPaths.length);
      expect(resolved.every((e) => !e.cycleBlocked), `cycle state ${encodedRoles}`).toBe(true);
      expect(resolved.flatMap((e) => e.serial).every((e) => !e.blocked), String(encodedRoles)).toBe(true);
      expect(resolved.flatMap((e) => e.basket).every((e) => !e.boundedUnknown), String(encodedRoles)).toBe(true);
    }

    const unicodeTiedEdges = [dependencyEdge("route:ä", "child", "basket"), dependencyEdge("route:z", "child", "basket")];
    const unicodePlan = dependencyPlan(["child", "route:ä", "route:z"], [asset("child", unicodeTiedEdges), asset("route:ä"), asset("route:z")]);
    const permutedUnicodePlan = dependencyPlan(["route:z", "route:ä", "child"], [asset("route:z"), asset("route:ä"), asset("child", [...unicodeTiedEdges].reverse())]);
    expect(unicodePlan.basketPaths.map((p) => p.upstreamAssetId)).toEqual(["route:z", "route:ä"]);
    expect(permutedUnicodePlan).toEqual(unicodePlan);
    expect(permutedUnicodePlan.planDigest).toBe(unicodePlan.planDigest);
  });

  it("preserves same-upstream materiality across one-, two-, and three-way threshold partitions", () => {
    for (const totalPercent of [9, 10, 11]) {
      const material = totalPercent >= 10;
      const code = material ? "material-dependency-unavailable" : "nonmaterial-dependency-unavailable";
      const baseline = evaluateV9ReserveExposures(veritasAsset(
        [veritasExposure("cash", (100 - totalPercent) / 100), veritasExposure("upstream-0", totalPercent / 100, "shared-upstream")],
        [unavailableUpstream("upstream-0", code, "shared-upstream")], "veritas-2-partition",
      ), POLICY);

      for (const partCount of [1, 2, 3]) {
        for (const partition of compositions(totalPercent, partCount)) {
          const label = `${totalPercent}:${partition.join("+")}`;
          const upstreamExposures = partition.map((pct, i) => veritasExposure(`upstream-${i}`, pct / 100, "shared-upstream"));
          const result = evaluateV9ReserveExposures(veritasAsset(
            [veritasExposure("cash", (100 - totalPercent) / 100), ...upstreamExposures],
            upstreamExposures.map((e) => unavailableUpstream(e.exposureKey, code, "shared-upstream")), "veritas-2-partition",
          ), POLICY);
          expect(result.score, label).toBeCloseTo(baseline.score!, 10);
          expect(result.unresolved.some((e) => e.code === "material-dependency-unavailable"), label).toBe(material);
          expect(result.structuralReasons.some((e) => e.kind === "unsafe-backing" && e.severity === "high"), label).toBe(false);
          expect(result.contributions.filter((e) => e.source === "reserve-exposure").reduce((sum, e) => sum + e.normalizedWeight, 0), label).toBeCloseTo(1, 12);
        }
      }
    }
  });
});

describe("VERITAS-II finding VER2-001: transitive wrapper splits evade aggregate materiality", () => {
  it("preserves unresolved serial-wrapper backing under an equivalent basket split", () => {
    function evaluate(split: boolean) {
      const root = minimalAsset("root") as unknown as V9AssetFactsV2;
      unresolvedArchetype(root, "root:missing-archetype");
      const wrappers = ["wrapper-a", "wrapper-b"].map((assetId) => {
        const wrapper = minimalAsset(assetId) as unknown as V9AssetFactsV2;
        unresolvedArchetype(wrapper, `${assetId}:missing-archetype`);
        wrapper.variantKind = "pure-wrapper";
        wrapper.dependencies.source = "variant";
        wrapper.dependencies.edges = [{ ...edge("root", "wrapper"), evidenceRefIds: ["evidence:base"] }];
        return wrapper;
      });
      const child = minimalAsset("child") as unknown as V9AssetFactsV2;
      const upstreamIds = split ? ["wrapper-a", "wrapper-b"] : ["root"];
      child.dependencies.source = "manual";
      child.dependencies.baseSource = "manual";
      child.reserveStatus = fixtureKnownStatus();
      child.reserveExposures = [
        veritasExposure("cash", 0.88),
        ...upstreamIds.map((id) => veritasExposure(id, split ? 0.06 : 0.12, id)),
      ].map((row) => ({
        ...row, sourceGenerationId: SOURCE_FINGERPRINTS.researchOverlays.generationId, status: fixtureKnownStatus(),
        failureDomains: [{ kind: "reserve-issuer", key: `issuer:${row.exposureKey}` }],
      }));
      child.dependencies.edges = upstreamIds.map((id) => ({ ...edge(id, "collateral", split ? 0.06 : 0.12), evidenceRefIds: ["evidence:base"] }));
      const input = coreFixture();
      input.activeAssetIds = ["root", "wrapper-a", "wrapper-b", "child"];
      input.assets = [root, ...wrappers, child] as unknown as typeof input.assets;
      return evaluateV9FactSet(compileNativeV3FactSet(input), POLICY);
    }

    const splitSet = evaluate(true);
    const directSet = evaluate(false);
    for (const id of ["root", "wrapper-a", "wrapper-b"]) {
      expect(splitSet.assets.find((a) => a.assetId === id)?.backing.unresolved, id)
        .toContainEqual(expect.objectContaining({ code: "missing-archetype", cause: "U" }));
    }
    const split = splitSet.assets.find((a) => a.assetId === "child")!;
    const direct = directSet.assets.find((a) => a.assetId === "child")!;
    for (const child of [direct, split]) {
      expect(child.backing.structuralReasons).not.toContainEqual(expect.objectContaining({ kind: "unsafe-backing" }));
      expect(child.backing.unresolved).toContainEqual(expect.objectContaining({ code: "missing-archetype", cause: "U" }));
      expect(child.trace.caps.map((cap) => cap.kind)).not.toContain("reason:material-dependency-unavailable");
      expect(child.trace.caps.map((cap) => cap.kind)).not.toContain("signal:unsafe-backing:high");
    }
    expect(split.backing.score).toBe(direct.backing.score);
    expect(split.trace.finalScore).toBe(direct.trace.finalScore);
  });

  it("propagates unavailable upstream terminal roots only while the asset is unscored", () => {
    const resolved = { basket: [{ upstreamAssetId: "mid", score: null }], serial: [{ upstreamAssetId: "leaf", score: null }, { upstreamAssetId: "ok", score: 80 }] } as never;
    expect([null, 70].map((finalScore) => resolveUnavailabilityRoots({ assetId: "self" }, resolved, { finalScore } as never, new Map([["mid", ["b", "a"]]]))))
      .toEqual([["a", "b", "leaf"], ["self"]]);
  });
});

const DISCOUNTS = {
  pure: 2,
  "senior-tranche": 3,
  "native-staked": 3,
  "strategy-vault": 5,
  "bond-maturity": 5,
  "risk-absorption": 10,
} as const;
const limit = (parentScore: number, form: V9WrapperForm) => resolveV9WrapperParentLimit({ parentScore, localFacts: { form }, formDiscounts: DISCOUNTS });

describe("wrapper form parent limits", () => {
  it.each(["pure", "senior-tranche", "native-staked", "strategy-vault", "bond-maturity", "risk-absorption"] as const)("deducts only the %s form cost", (form) => {
    expect(limit(84, form)).toMatchObject({ form, appliedDiscount: DISCOUNTS[form], limit: 84 - DISCOUNTS[form] });
    expect(() => resolveV9WrapperParentLimit({ parentScore: 84, localFacts: { form }, formDiscounts: {} as never })).toThrow(`requires a discount for ${form}`);
  });

  it("floors fractional parent ceilings and never exceeds the parent", () => {
    for (const form of ["pure", "senior-tranche", "native-staked", "strategy-vault", "bond-maturity", "risk-absorption"] as const) {
      for (const parent of [0, 2, 25, 40, 49.9, 84, 100]) {
        const result = limit(parent, form);
        expect(result.limit).toBe(Math.max(0, Math.floor(parent - DISCOUNTS[form])));
        expect(result.limit).toBeLessThanOrEqual(parent);
      }
    }
  });

  it("does not lift a weak parent to a mild-risk grade floor", () => {
    expect(limit(40, "strategy-vault").limit).toBe(35);
  });

  it("passes accumulated form limits through nested wrappers", () => {
    const middle = limit(84, "strategy-vault");
    expect(middle.limit).toBe(79);
    expect(limit(middle.limit, "pure").limit).toBe(77);
  });
});

const claim = (weight: number, overrides: Partial<V9ReserveExposureFactV2> = {}) => ({
  ...reserveExposure({ key: "claim", weight, trackedAssetId: "collateral", provenance: "live", assetClass: "stablecoin" }), ...overrides,
});

function concentratedParent(weight: number, {
  parentScore = 64, status = STATUS, rows = [claim(weight)], serial = [], cycleBlocked = false,
}: {
  parentScore?: number | null; status?: typeof STATUS; rows?: V9ReserveExposureFactV2[];
  serial?: V9ResolvedDependencyInputs["serial"]; cycleBlocked?: boolean;
} = {}) {
  const facts = {
    assetId: "child", dependencies: { status }, wrapperLocalFacts: { applicability: "not-applicable" },
    reserveExposures: rows,
  } as unknown as V9AssetFactsV3;
  const inputs: V9ResolvedDependencyInputs = {
    assetId: "child", serial, cycleBlocked,
    basket: [{ upstreamAssetId: "collateral", weight, score: 95, boundedUnknown: false }, { upstreamAssetId: "dust", weight: 1 - weight, score: 99, boundedUnknown: false }],
  };
  const trace = scoreV9EvaluatedAsset(makeV9ProductionScoreInput({ assetId: "collateral", trackRecordMonths: 120, pillars: pillars3(64) }), POLICY);
  trace.inheritableScore = parentScore;
  trace.finalScore = 90;
  return resolveV9ParentLimitInput(facts, inputs, new Map([["collateral", { trace } as V9EvaluatedAsset]]), POLICY);
}

describe("near-total admitted collateral parent limits", () => {
  function splitClaims(percentages: number[]) {
    const reserves = percentages.map((pct, n) => ({
      name: String(n), pct, risk: "low" as const, coinId: "collateral", depType: "collateral" as const,
    }));
    const rows = reserves.map(({ name, pct }) => claim(pct / 100, { exposureKey: name, sourcePercentages: [pct] }));
    return { rows, reserves };
  }

  it("prices split and single 99% claims identically across row orders", () => {
    for (const percentages of [[99], [16.08, 16.08, 16.08, 50.76], [10.4, 88.6], [88.6, 10.4], [0.1, 64.1, 34.8], [34.8, 0.1, 64.1], Array<number>(25).fill(3.96)]) {
      const { rows, reserves } = splitClaims(percentages);
      expect(verifiedLiveInheritedExposures(reserveAsset(rows), { parentAssetId: "collateral" })).toEqual(rows);
      for (const [edge] of [deriveEffectiveDependencies({ reserves }), deriveEffectiveDependencies({}, { liveReserveSlices: reserves })]) {
        expect(edge!.weight).toBe(0.99);
        const parent = concentratedParent(edge!.weight, { rows });
        expect(scoreV9EvaluatedAsset(makeV9ProductionScoreInput({ parent, pillars: pillars3(80) }), POLICY))
          .toMatchObject({ finalScore: 61, bindingCap: { source: "parent" } });
      }
    }
  });

  it("rejects a genuine shortfall at either gate", () => {
    // Both final slices share one binary64 weight, and a JS sum of the last case rounds to 99.
    expect(50.75999999999999 / 100).toBe(50.76 / 100);
    for (const split of [[98.99999999999999], [16.08, 16.08, 16.08, 50.75999999999999], [98, 0.9999999999999999]]) {
      const { rows, reserves } = splitClaims(split);
      const weight = deriveEffectiveDependencies({ reserves })[0]!.weight;
      expect(concentratedParent(weight, { rows: [claim(1)] }).required).toBe(false);
      expect(concentratedParent(1, { rows }).required).toBe(false);
      expect(verifiedLiveInheritedExposures(reserveAsset(rows), { parentAssetId: "collateral" })).toBeUndefined();
    }
  });

  it("requires each admitted total independently and respects serial limits and cycles", () => {
    const below = 98.99999999999999 / 100;
    expect(concentratedParent(below, { rows: [claim(1)] }).required).toBe(false);
    for (const rows of [
      [claim(below)], [claim(0.6), claim(0.4, { trackedAssetId: "dust" })],
      [claim(0.6), claim(0.4, { status: { ...STATUS, evidenceRefIds: [] } })],
    ]) expect(concentratedParent(1, { rows }).required).toBe(false);
    expect(concentratedParent(1, { cycleBlocked: true })).toMatchObject({ score: null, ratingStatus: "pipeline-gap" });
    for (const score of [50, 70, null]) {
      const serial = [{ upstreamAssetId: "other", score, blocked: false }];
      expect(concentratedParent(1, { serial }).score).toBe(score === null ? null : Math.min(61, score));
    }
  });

  it.each([0.99, 0.991, 0.99999996, 1])("caps a %s collateral share at the premium-free parent minus three", (weight) => {
    expect(concentratedParent(weight)).toMatchObject({
      required: true, score: 61, wrapperParentLimit: { form: "pure", appliedDiscount: 3, parentScore: 64 },
    });
  });

  it.each([0.981, 0.989999])("does not infer a pure claim below 99%% (%s)", (weight) => {
    expect(concentratedParent(weight)).toMatchObject({ required: false, score: null });
  });

  it("requires admitted dependency evidence", () => {
    for (const status of [
      { ...STATUS, observationState: "missing" as const },
      { ...STATUS, evidenceRefIds: [] },
      { ...STATUS, applicability: { state: "unresolved" as const, policyRuleId: STATUS.applicability.policyRuleId, gapId: "gap:fixture", rationale: "Unresolved fixture." } },
    ]) expect(concentratedParent(1, { status }).required).toBe(false);
  });

  it("keeps an independently lower child score", () => {
    const trace = scoreV9EvaluatedAsset(makeV9ProductionScoreInput({ trackRecordMonths: 120, parent: concentratedParent(1), pillars: pillars3(40) }), POLICY);
    expect(trace).toMatchObject({ finalScore: 40, bindingCap: null });
  });

  it("does not invent a limit for an unscored collateral card", () => {
    expect(concentratedParent(1, { parentScore: null })).toMatchObject({ required: false, score: null });
  });

  it("requires direct token holdings, not a strategy denomination or composite claim", () => {
    for (const assetClass of ["protocol-position", "bank-deposit", "fund-share"] as const) {
      expect(concentratedParent(1, { rows: [claim(1, { assetClass })] }).required).toBe(assetClass === "fund-share");
    }
  });
});

const scoreChild = (own: number, parent: number | null, required = true) => scoreV9EvaluatedAsset(makeV9ProductionScoreInput({
  assetId: "child", trackRecordMonths: 120, pillars: pillars3(own), parent: { required, score: parent, propagatedReasons: [] },
}), POLICY);

describe("economic wrapper forms & immutableVault gate", () => {
  const cap = POLICY.policy.semantic.formula.wrapperStrategyCap;
  it("resolves all 6 forms and enforces all 6 fail-closed immutableVault conditions", () => {
    for (const [f, im, exp] of [["pure", false, 2], ["senior-tranche", false, 3], ["native-staked", false, 3], ["strategy-vault", false, 5], ["strategy-vault", true, 3], ["bond-maturity", false, 5], ["risk-absorption", false, 10]] as const) {
      expect(resolveV9WrapperFormDiscount(f, cap, { immutableVault: im })).toBe(exp);
    }
    const { mk, ev, appliedDiscount, rejectMutators } = immutableVaultGateFixture(STATUS, POLICY);
    expect(appliedDiscount(mk())).toBe(3);
    for (const mut of rejectMutators) { const a = mk(); mut(a); expect(appliedDiscount(a)).toBe(5); }
    for (const dt of ["2027-01-01T00:00:00Z", "2024-01-01T00:00:00Z"]) { const a = mk(); a.asset.realizedHolderLossEvents.push(ev(dt, 5)); expect(appliedDiscount(a)).toBe(3); }
  });
});

describe("wrapper score assembly", () => {
  it("limits a strong own score at the already deducted parent ceiling", () => {
    expect(scoreChild(95, 74).finalScore).toBe(74);
  });
  it("does not deduct the form a second time from an independently weak own score", () => {
    const own = scoreChild(35, null, false);
    const child = scoreChild(35, 74);
    expect(child).toMatchObject({ finalScore: own.finalScore, bindingCap: null });
    expect(child.finalScore).toBe(35);
  });
  it("retains genuine required-parent unavailability", () => {
    const trace = scoreV9EvaluatedAsset(makeV9ProductionScoreInput({
      parent: {
        required: true, score: null, ratingStatus: "not-rated",
        propagatedReasons: [{ code: "missing-pillar-evidence", message: "Required parent has no usable pillars.", cause: "U", causeGapIds: ["gap:parent"] }],
      },
    }), POLICY);
    expect(trace).toMatchObject({ finalScore: null, ratingStatus: "not-rated" });
  });
  it("never transmits the public longevity premium to a wrapper", () => {
    const adjusted = scoreV9EvaluatedAsset(makeV9PremiumInput(), POLICY);
    expect(adjusted.finalScore).toBe(87);
    expect(projectV9DependencyScore(adjusted)).toBe(75);
    expect(scoreChild(95, projectV9DependencyScore(adjusted)! - 10).finalScore).toBe(65);
  });
});
