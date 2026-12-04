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
  type V9CommonModeContext,
  resolveV9WrapperStrategyTier,
} from "../safety-score-v9/evaluate-set";
import { resolveUnavailabilityRoots } from "../safety-score-v9/unavailability-roots";
import { V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";
import { evaluateV9ReserveExposures } from "../safety-score-v9/backing";
import { asset as reserveAsset, exposure as reserveExposure } from "./safety-score-v9-backing.test-support";
import { createV9FactGapV3 } from "../safety-score-v9/reasons";
import type { V9AssetFactsV2, V9FactStatusV2, V9ReserveExposureFactV2, V9AssetFactsV3 } from "@shared/types/safety-score-v9-facts";
import type {
  V9BackingAssetInput,
  V9ResolvedUpstreamExposure,
} from "../safety-score-v9/backing-primitives";
import {
  coreFixture,
  compileNativeV3FactSet,
  evaluateV9FactSet,
  minimalAsset,
  knownStatus as fixtureKnownStatus,
  SOURCE_FINGERPRINTS,
} from "./safety-score-v9-facts.fixture-support";
import { unresolvedArchetype } from "./safety-score-v9-facts.test-support";
import type { V9WrapperForm } from "../../types/safety-score-v9-wrapper";
import { resolveV9ParentLimitInput, type V9EvaluatedAsset } from "../safety-score-v9/evaluate-asset";
import { scoreV9EvaluatedAsset, projectV9DependencyScore } from "../safety-score-v9/score";
import { makeV9Pillar, makeV9ProductionScoreInput } from "./safety-score-v9-score.test-support";
import { resolveV9WrapperParentLimit } from "../safety-score-v9/wrapper-risk";
import { applyV9AssetPremium } from "../safety-score-v9/formula";

function dependencyPlan(activeAssetIds: string[], assets: Parameters<typeof buildV9DependencyEvaluationPlan>[0]["assets"]) {
  return buildV9DependencyEvaluationPlan({ activeAssetIds, assets });
}

const domain = (kind: "reserve-custodian" | "mint-control", key: string) => ({ kind, key }) as const;

function asset(
  assetId: string,
  edges: V9DependencyPlanningAsset["dependencies"]["edges"] = [],
  options: Partial<Omit<V9DependencyPlanningAsset, "assetId" | "dependencies">> = {},
): V9DependencyPlanningAsset {
  return {
    assetId,
    dependencies: { edges },
    reserveExposures: [],
    exitRoutes: [],
    controls: [],
    peg: { failureDomains: [] },
    supply: { failureDomains: [] },
    ...options,
  };
}

function edge(
  upstreamAssetId: string,
  dependencyType: "wrapper" | "mechanism" | "collateral",
  weight = dependencyType === "collateral" ? 0.25 : 1,
) {
  return {
    edgeKey: `${dependencyType}:${upstreamAssetId}`,
    upstreamAssetId,
    dependencyType,
    pathKind: dependencyType === "collateral" ? ("collateral-exposure" as const) : ("serial-dependency" as const),
    economicRole: dependencyType === "collateral" ? ("basket-exposure" as const) : ("serial-claim" as const),
    weight,
    failureDomains: [],
  };
}

function roleEdge(
  edgeKey: string,
  upstreamAssetId: string,
  economicRole: V9DependencyEconomicRole,
  weight: number,
  failureDomains: V9DependencyPlanningEdge["failureDomains"] = [],
): V9DependencyPlanningEdge {
  const defaultFailureDomains: V9DependencyPlanningEdge["failureDomains"] =
    economicRole === "exit-dependency"
      ? [{ kind: "redemption-rail", key: `rail:${upstreamAssetId}` }]
      : economicRole === "control-operator"
        ? [{ kind: "mint-control", key: `operator:${upstreamAssetId}` }]
        : economicRole === "oracle-nav"
          ? [{ kind: "oracle-feed", key: `oracle:${upstreamAssetId}` }]
          : [];
  return {
    edgeKey,
    upstreamAssetId,
    dependencyType:
      economicRole === "serial-claim" ? "wrapper" : economicRole === "basket-exposure" ? "collateral" : "mechanism",
    economicRole,
    weight,
    evidenceRefIds: [`evidence:${edgeKey}`],
    failureDomains: failureDomains.length > 0 ? failureDomains : defaultFailureDomains,
  };
}

describe("buildV9DependencyEvaluationPlan", () => {

  it("orders upstreams before serial and basket consumers", () => {
    const plan = dependencyPlan(["diamond", "left", "right", "root"], [
        asset("diamond", [edge("left", "wrapper"), edge("right", "collateral")]),
        asset("right", [edge("root", "collateral")]),
        asset("root"),
        asset("left", [edge("root", "mechanism")]),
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

  it("suppresses a duplicate basket role when the same upstream is serial", () => {
    const plan = dependencyPlan(["child", "parent"], [asset("parent"), asset("child", [edge("parent", "collateral", 0.8), edge("parent", "wrapper")])]);
    expect(plan.serialPaths).toHaveLength(1);
    expect(plan.basketPaths).toHaveLength(0);
    expect(plan.suppressedRoles).toEqual([
      expect.objectContaining({ reason: "serial-role-dominates", suppressedEdgeKey: "collateral:parent" }),
    ]);
  });

  it("keeps distinct same-role holder slices and their complete plan deterministic", () => {
    const edges = ["slice:z", "slice:a"].map((key) => roleEdge(key, "parent", "basket-exposure", 0.5));
    const assets = [asset("parent"), asset("child", edges)];
    const plan = buildV9DependencyEvaluationPlan({ activeAssetIds: ["child", "parent"], assets });
    expect(plan.basketPaths.map((path) => ({ key: path.edgeKey, exposure: path.exposureKey, evidence: path.evidenceRefIds })))
      .toEqual(["slice:a", "slice:z"].map((key) => ({ key, exposure: key, evidence: [`evidence:${key}`] })));
    expect(plan.suppressedRoles).toEqual([]);
    expect(dependencyPlan(["parent", "child"], [asset("child", [...edges].reverse()), asset("parent")])).toEqual(plan);
    expect(() => dependencyPlan(["child", "parent"], [asset("parent"), asset("child", [edges[0]!, edges[0]!])])).toThrow(/duplicate/i);
  });

  it("marks SCC members and serial descendants while leaving basket consumers bounded", () => {
    const plan = dependencyPlan(["a", "b", "basket", "serial"], [
        asset("a", [edge("b", "wrapper")]),
        asset("b", [edge("a", "mechanism")]),
        asset("serial", [edge("a", "wrapper")]),
        asset("basket", [edge("a", "collateral")]),
      ]);
    expect(plan.cyclicComponents).toEqual([["a", "b"]]);
    expect(plan.serialBlockedDescendants).toEqual(["serial"]);
    const resolved = resolveV9DependencyInputs(plan, [
      { assetId: "a", score: null, backingScore: null },
      { assetId: "b", score: null, backingScore: null },
    ]);
    expect(resolved.find((item) => item.assetId === "serial")?.cycleBlocked).toBe(true);
    expect(resolved.find((item) => item.assetId === "basket")?.cycleBlocked).toBe(false);
    expect(resolved.find((item) => item.assetId === "basket")?.basket[0]?.boundedUnknown).toBe(true);
  });

  it("uses final score for serial claims and backing score for collateral baskets", () => {
    const plan = dependencyPlan(["basket", "parent", "serial"], [
        asset("parent"),
        asset("serial", [edge("parent", "wrapper")]),
        asset("basket", [edge("parent", "collateral", 1)]),
      ]);
    const resolved = resolveV9DependencyInputs(plan, [
      { assetId: "parent", score: null, backingScore: 82 },
    ]);

    expect(resolved.find((item) => item.assetId === "serial")?.serial).toMatchObject([
      { upstreamAssetId: "parent", score: null, blocked: false, ratingStatus: "pipeline-gap", cause: "U" },
    ]);
    expect(resolved.find((item) => item.assetId === "basket")?.basket).toMatchObject([
      { upstreamAssetId: "parent", weight: 1, score: 82, boundedUnknown: false },
    ]);
  });

  it("propagates only the immediate parent result through a nested wrapper", () => {
    const plan = dependencyPlan(["child", "parent", "root"], [
        asset("root"),
        asset("parent", [edge("root", "wrapper")]),
        asset("child", [edge("parent", "wrapper")]),
      ]);
    const resolved = resolveV9DependencyInputs(plan, [
      { assetId: "root", score: 90, backingScore: 94 },
      { assetId: "parent", score: 84, backingScore: 88 },
    ]);

    expect(resolved.find((item) => item.assetId === "parent")?.serial[0]?.score).toBe(90);
    expect(resolved.find((item) => item.assetId === "child")?.serial).toMatchObject([
      { upstreamAssetId: "parent", score: 84, blocked: false },
    ]);
  });

  it("groups repeated cross-pillar failure domains once", () => {
    const shared = domain("reserve-custodian", "bank-a");
    const plan = dependencyPlan(["asset"], [
        asset("asset", [], {
          reserveExposures: [{ exposureKey: "cash", failureDomains: [shared] }],
          exitRoutes: [{ routeKey: "redeem", failureDomains: [shared] }],
          controls: [{ controlKey: "custody", failureDomains: [shared] }],
        }),
      ]);
    expect(plan.commonModeGroups).toEqual([
      {
        failureDomain: shared,
        members: [
          { assetId: "asset", owner: "backing", pathKey: "cash" },
          { assetId: "asset", owner: "control", pathKey: "custody" },
          { assetId: "asset", owner: "exit", pathKey: "redeem" },
        ],
      },
    ]);
  });

  it("joins retained chain display aliases across assets without mutating the fact inputs", () => {
    const displayDomain = { kind: "chain" as const, key: "Hyperliquid L1" };
    const canonicalDomain = { kind: "chain" as const, key: "hyperliquid" };
    const assets = [
      asset("display", [], {
        exitRoutes: [{ routeKey: "display-route", failureDomains: [displayDomain] }],
      }),
      asset("canonical", [], {
        exitRoutes: [{ routeKey: "canonical-route", failureDomains: [canonicalDomain] }],
      }),
    ];
    const before = structuredClone(assets);

    const plan = buildV9DependencyEvaluationPlan({ activeAssetIds: ["canonical", "display"], assets });
    expect(plan.commonModeGroups).toEqual([
      {
        failureDomain: canonicalDomain,
        members: [
          { assetId: "canonical", owner: "exit", pathKey: "canonical-route" },
          { assetId: "display", owner: "exit", pathKey: "display-route" },
        ],
      },
    ]);
    expect(displayDomain).toEqual({ kind: "chain", key: "Hyperliquid L1" });
    expect(assets).toEqual(before);
  });

  it("joins unresolved chain case variants while collapsing same-path canonical collisions", () => {
    const plan = dependencyPlan(["left", "right"], [
        asset("left", [], {
          exitRoutes: [
            {
              routeKey: "left-route",
              failureDomains: [
                { kind: "chain", key: "Future Network" },
                { kind: "chain", key: "future network" },
              ],
            },
          ],
        }),
        asset("right", [], {
          supply: { failureDomains: [{ kind: "chain", key: "FUTURE NETWORK" }] },
        }),
      ]);

    expect(plan.commonModeGroups).toEqual([
      {
        failureDomain: { kind: "chain", key: "future network" },
        members: [
          { assetId: "left", owner: "exit", pathKey: "left-route" },
          { assetId: "right", owner: "supply", pathKey: "supply" },
        ],
      },
    ]);
  });

  it("is invariant to asset and edge ordering", () => {
    const assets = [asset("root"), asset("child", [edge("root", "wrapper"), edge("root", "collateral")])];
    const forward = buildV9DependencyEvaluationPlan({ activeAssetIds: ["root", "child"], assets });
    const reverse = dependencyPlan(["child", "root"], [...assets]
        .reverse()
        .map((item) => ({ ...item, dependencies: { edges: [...item.dependencies.edges].reverse() } })));
    expect(reverse).toEqual(forward);
  });

  it("resolves exit, control/operator, and oracle/NAV roles from only their relevant upstream dimensions", () => {
    const plan = dependencyPlan(["child", "parent"], [
        asset("parent"),
        asset("child", [
          roleEdge("basket:parent", "parent", "basket-exposure", 0.3),
          roleEdge("exit:parent", "parent", "exit-dependency", 0.75),
          roleEdge("control:parent", "parent", "control-operator", 0.4),
          roleEdge("oracle:parent", "parent", "oracle-nav", 0.6),
        ]),
      ]);

    expect(plan.serialPaths).toHaveLength(0);
    expect(plan.basketPaths).toHaveLength(1);
    expect(plan.exitPaths).toHaveLength(1);
    expect(plan.controlPaths).toHaveLength(1);
    expect(plan.oracleNavPaths).toHaveLength(1);

    const resolved = resolveV9DependencyInputs(plan, [
      {
        assetId: "parent",
        score: 88,
        backingScore: 91,
        exitScore: 78,
        accessScore: 66,
        controlScore: 72,
        oracleNavScore: 81,
      },
    ]).find((input) => input.assetId === "child")!;
    const byRole = new Map(resolved.roleInputs!.map((input) => [input.role, input]));

    expect(byRole.get("basket-exposure")).toMatchObject({
      score: 91,
      inheritedDimensions: ["backing"],
      boundedUnknown: false,
    });
    expect(byRole.get("exit-dependency")).toMatchObject({
      score: 66,
      inheritedDimensions: ["exit", "access"],
      boundedUnknown: false,
    });
    expect(byRole.get("control-operator")).toMatchObject({
      score: 72,
      inheritedDimensions: ["control"],
      boundedUnknown: false,
    });
    expect(byRole.get("oracle-nav")).toMatchObject({
      score: 81,
      inheritedDimensions: ["oracle-nav"],
      boundedUnknown: false,
    });
  });

  it("records unavailable exit access and preserves exact diagnostic attribution", () => {
    const rail = { kind: "reserve-custodian" as const, key: "bank-a" };
    const plan = dependencyPlan(["child", "parent"], [
        asset("parent"),
        asset("child", [
          {
            ...roleEdge("exit:parent", "parent", "exit-dependency", 0.4, [rail]),
            evidenceRefIds: ["evidence:rail"],
          },
        ]),
      ]);
    const resolved = resolveV9DependencyInputs(plan, [
      { assetId: "parent", score: 90, backingScore: 90, exitScore: 84 },
    ]).find((input) => input.assetId === "child")!;

    expect(resolved.cycleBlocked).toBe(false);
    expect(resolved.roleInputs).toMatchObject([
      {
        assetId: "child",
        upstreamAssetId: "parent",
        edgeKey: "exit:parent",
        exposureKey: "exit:parent",
        riskEventKey: "dependency-event:reserve-custodian:bank-a",
        dependencyType: "mechanism",
        role: "exit-dependency",
        weight: 0.4,
        inheritedDimensions: ["exit", "access"],
        unavailableDimensions: ["access"],
        score: null,
        boundedUnknown: true,
        cycleBlocked: false,
        evidenceRefIds: ["evidence:rail"],
        failureDomains: [rail],
      },
    ]);
  });


  it.each(["C", "U"] as const)("retains numeric %s role provenance for diagnostics", (cause) => {
    for (const score of [25, 80]) {
      const plan = dependencyPlan(["child", "parent"], [asset("parent"), asset("child", [roleEdge("operator", "parent", "control-operator", 1)])]);
      const resolved = resolveV9DependencyInputs(plan, [{
        assetId: "parent", score: 80, backingScore: 90, controlScore: score,
        dimensionCauses: { control: cause }, causeGapIds: ["topology:missing"], limitedEvidenceCauses: [cause],
      }]).find((input) => input.assetId === "child")!;
      expect(resolved.roleInputs![0]).toMatchObject({
        score, cause, boundedUnknown: true, unavailableDimensions: [],
        causeGapIds: ["topology:missing"],
      });
    }
  });





  it("lets serial inheritance dominate other roles once while retaining their distinct failure domains", () => {
    const shared = domain("reserve-custodian", "bank-a");
    const oracle = { kind: "oracle-feed" as const, key: "feed-a" };
    const plan = dependencyPlan(["child", "parent"], [
        asset("parent"),
        asset(
          "child",
          [
            roleEdge("serial:parent", "parent", "serial-claim", 1, [shared]),
            roleEdge("exit:parent", "parent", "exit-dependency", 0.5, [shared]),
            roleEdge("oracle:parent", "parent", "oracle-nav", 0.5, [oracle]),
          ],
          { exitRoutes: [{ routeKey: "local-redeem", failureDomains: [shared] }] },
        ),
      ]);

    expect(plan.serialPaths).toEqual([
      expect.objectContaining({
        edgeKey: "serial:parent",
        failureDomains: [oracle, shared],
      }),
    ]);
    expect(plan.exitPaths).toHaveLength(0);
    expect(plan.oracleNavPaths).toHaveLength(0);
    expect(plan.suppressedRoles).toEqual([
      expect.objectContaining({
        selectedRole: "serial-claim",
        suppressedRole: "exit-dependency",
        reason: "serial-role-dominates",
      }),
      expect.objectContaining({
        selectedRole: "serial-claim",
        suppressedRole: "oracle-nav",
        reason: "serial-role-dominates",
      }),
    ]);
    expect(plan.commonModeGroups.find((group) => group.failureDomain.key === "bank-a")?.members).toEqual([
      { assetId: "child", owner: "dependency", pathKey: "serial:parent" },
      { assetId: "child", owner: "exit", pathKey: "local-redeem" },
    ]);
  });

  it("preserves distinct authored slices for the same upstream and role", () => {
    const first = domain("reserve-custodian", "bank-a");
    const second = { kind: "redemption-rail" as const, key: "rail-b" };
    const edges = [
      roleEdge("z-larger", "parent", "exit-dependency", 0.7, [first]),
      roleEdge("a-smaller", "parent", "exit-dependency", 0.3, [second]),
    ];
    const forward = dependencyPlan(["child", "parent"], [asset("parent"), asset("child", edges)]);
    const reversed = dependencyPlan(["parent", "child"], [asset("child", [...edges].reverse()), asset("parent")]);

    expect(reversed).toEqual(forward);
    expect(forward.exitPaths).toEqual([
      expect.objectContaining({
        edgeKey: "a-smaller",
        exposureKey: "a-smaller",
        weight: 0.3,
        failureDomains: [second],
      }),
      expect.objectContaining({
        edgeKey: "z-larger",
        exposureKey: "z-larger",
        weight: 0.7,
        failureDomains: [first],
      }),
    ]);
    expect(forward.suppressedRoles).toEqual([]);
  });




  it("contains non-serial role cycles to the affected dimensions instead of blocking the whole claim", () => {
    const plan = dependencyPlan(["a", "b"], [
        asset("a", [roleEdge("a-exit-b", "b", "exit-dependency", 1)]),
        asset("b", [roleEdge("b-control-a", "a", "control-operator", 1)]),
      ]);
    const resolved = resolveV9DependencyInputs(plan, [
      {
        assetId: "a",
        score: 80,
        backingScore: 80,
        exitScore: 80,
        accessScore: 80,
        controlScore: 80,
      },
      {
        assetId: "b",
        score: 80,
        backingScore: 80,
        exitScore: 80,
        accessScore: 80,
        controlScore: 80,
      },
    ]);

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
    expect(() => buildV9DependencyEvaluationPlan({ activeAssetIds: ["a", "b"], assets: [asset("a")] })).toThrow(
      /exact active asset set/,
    );
    expect(() =>
      dependencyPlan(["a"], [asset("a", [edge("missing", "wrapper")])]),
    ).toThrow(/Invalid.*dependency/);
    expect(() =>
      dependencyPlan(["a", "b"], [
          asset("a"),
          asset("b", [
            {
              ...roleEdge("invalid-role", "a", "basket-exposure", 0.5),
              economicRole: "unknown-role",
            } as never,
          ]),
        ]),
    ).toThrow(/supported economic role/);
    expect(() =>
      dependencyPlan(["a", "b"], [asset("a"), asset("b", [roleEdge("partial-serial", "a", "serial-claim", 0.5)])]),
    ).toThrow(/must cover the whole claim/);
    expect(() =>
      dependencyPlan(["a", "b"], [
          asset("a"),
          asset("b", [{ ...roleEdge("exit-without-domain", "a", "exit-dependency", 1), failureDomains: [] }]),
        ]),
    ).toThrow(/requires a failure domain/);
    expect(() =>
      dependencyPlan(["a", "b"], [
          asset("a"),
          asset("b", [{ ...roleEdge("control-without-evidence", "a", "control-operator", 1), evidenceRefIds: [] }]),
        ]),
    ).toThrow(/requires evidence attribution/);
  });
});

describe("reserve-projected dependency causal bindings", () => {
  const gap = createV9FactGapV3({
    gapId: "child:gap:effective-dependencies",
    reasonCode: "unreviewed-dependency-relationships",
    ownerDomain: "dependency",
    policyRuleId: "v9.dependencies.effective-set",
    responsibility: "unresearched",
    observationState: "missing",
    path: { kind: "local-component", componentKey: "effective-dependencies" },
    causeScope: { pillar: "backing", componentKey: "effective-dependencies", factorKey: null,
      exposureId: null, routeKey: null, requiredDatum: "effective-dependencies" },
    message: "The measured reserve's dependency identity is unresolved.",
  });
  const rows = [
    reserveExposure({ key: "savings-claim", weight: 0.99, trackedAssetId: "savings-parent" }),
    reserveExposure({ key: "serial-parent-dust", weight: 0.01, trackedAssetId: "serial-parent" }),
  ];

  it("binds a real retained dependency gap without dropping the reserve claim or serial parent", () => {
    const result = evaluateV9ReserveExposures({
      ...reserveAsset(rows, [gap]),
      seriallyResolvedUpstreamAssetIds: ["serial-parent"],
      unresolvedUpstreamProjectionAttributions: [
        { causalKey: gap.gapId, responsibility: gap.responsibility },
      ],
    }, V9_CANDIDATE_POLICY_V1);
    expect(result.unresolved).toContainEqual(expect.objectContaining({
      code: "material-dependency-unavailable",
      pathKey: "reserve:savings-claim",
      causalKey: gap.gapId,
      cause: "U",
      causeGapIds: [gap.gapId],
    }));
    expect(result.contributions).toContainEqual(expect.objectContaining({
      componentKey: "reserve:savings-claim", normalizedWeight: 0.99, upstreamAssetId: "savings-parent",
    }));
    expect(rows.map((row) => row.weight)).toEqual([0.99, 0.01]);
    expect(result.unresolved.some((reason) => reason.pathKey === "reserve:serial-parent-dust" &&
      reason.code === "nonmaterial-dependency-unavailable")).toBe(false);
  });

  it.each(["dependency-projection:unattributed", "absent:gap", "local:gap"])(
    "keeps %s unbound when no actual dependency-owned witness exists", (causalKey) => {
      const unrelated = { ...gap, gapId: "local:gap", ownerDomain: "backing" as const };
      const result = evaluateV9ReserveExposures({
        ...reserveAsset(rows, [unrelated]),
        seriallyResolvedUpstreamAssetIds: ["serial-parent"],
        unresolvedUpstreamProjectionAttributions: [
          { causalKey, responsibility: "method-unsupported" },
        ],
      }, V9_CANDIDATE_POLICY_V1);
      expect(result.unresolved).toContainEqual(expect.objectContaining({
        code: "material-dependency-unavailable", causalKey, cause: "U", causeGapIds: [],
      }));
      expect(result.contributions.find((row) => row.componentKey === "reserve:savings-claim")!.normalizedWeight).toBe(0.99);
    },
  );
});


describe("commonModeSignalSeverity proportional materiality", () => {
  const materiality = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality;
  const context = (
    shareBySlug: Record<string, number> = {},
    unattributedShare = 0,
    dexExposureByDomain: Record<string, { lower: number; upper: number }> = {},
    bridgeExposureByDomain: Record<
      string,
      {
        shareBounds: { lower: number; upper: number };
        reviewedTiers: readonly string[];
        reviewedTiersComplete?: boolean;
      }
    > = {},
    supplyComplete = true,
    unmatchedChainLabelPoolShare = 0,
  ): V9CommonModeContext => ({
    supplyExposure: {
      shareBySlug: new Map(Object.entries(shareBySlug)),
      unattributedShare,
      unmatchedChainLabelPoolShare,
      complete: supplyComplete,
    },
    dexExposureByDomain: new Map(Object.entries(dexExposureByDomain)),
    bridgeExposureByDomain: new Map(
      Object.entries(bridgeExposureByDomain).map(([key, exposure]) => [
        key,
        { ...exposure, reviewedTiersComplete: exposure.reviewedTiersComplete ?? true },
      ]),
    ) as V9CommonModeContext["bridgeExposureByDomain"],
  });
  // A fully fail-closed context: no attributed share, no reviewed bridge tiers.
  const failClosed = context({}, 1, {}, {}, false);

  it("keeps reviewed mature chains diagnostic regardless of exposure", () => {
    for (const chain of materiality.matureChains) {
      expect(commonModeSignalSeverity({ kind: "chain", key: chain }, failClosed, materiality)).toBe("low");
    }
  });

  it("normalizes DefiLlama display-name chain keys to their canonical slug before matching", () => {
    for (const [displayName, slug] of [
      ["Celo", "celo"],
      ["Monad", "monad"],
    ] as const) {
      expect(materiality.matureChains).not.toContain(slug);
      expect(
        commonModeSignalSeverity({ kind: "chain", key: displayName }, context({ [slug]: 0.25 }), materiality),
      ).toBe("high");
      expect(commonModeSignalSeverity(
        { kind: "chain", key: displayName }, context({ [slug]: 0.05 }), materiality,
      )).toBe("low");
    }
    expect(materiality.matureChains).toContain("ethereum");
    expect(commonModeSignalSeverity({ kind: "chain", key: "Ethereum" }, failClosed, materiality)).toBe("low");
  });

  it("grades authored chain failures at the 10% and 25% boundaries", () => {
    expect(materiality.commonModeSignal.severity).toBe("high");
    // D1 (2026-07-22): rebanded 0.05/0.1 -> 0.10/0.25, same bounded-loss rationale.
    expect(materiality.commonModeShareThreshold).toBe(0.1);
    expect(materiality.commonModeHighShareThreshold).toBe(0.25);
    for (const [share, severity] of [
      [0.0999, "low"],
      [0.1, "moderate"],
      [0.2499, "moderate"],
      [0.25, "high"],
    ] as const) {
      expect(commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({ celo: share }), materiality)).toBe(
        severity,
      );
      expect(commonModeSignalSeverity({ kind: "chain", key: "Celo" }, context({ celo: share }), materiality)).toBe(
        severity,
      );
    }
    // A complete inventory bounds an absent domain by its unattributed residual.
    expect(commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({}, 0), materiality)).toBe("low");
    expect(commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({}, 0.000812), materiality)).toBe("low");
    expect(commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({}, 0.1), materiality)).toBe("moderate");
    expect(commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({}, 0.25), materiality)).toBe("high");
    expect(
      commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({}, 0.000812, {}, {}, false), materiality),
    ).toBe("high");
    // The same residual is added to a present domain as a conservative upper bound.
    expect(
      commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({ celo: 0.0999 }, 0.0002), materiality),
    ).toBe("moderate");
    // Missing/nonconserved inventory remains unbounded regardless of its nominal residual.
    expect(commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({}, 0, {}, {}, false), materiality)).toBe(
      "high",
    );
    expect(commonModeSignalSeverity({ kind: "chain", key: "celo" }, failClosed, materiality)).toBe("high");
    expect(commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({}, 0.36), materiality)).toBe("high");
    expect(commonModeSignalSeverity({ kind: "chain", key: "unknown-l2" }, context({}, 0.36), materiality)).toBe("low");
  });

  it("excludes an immaterial unrecognized-label pool from the unattributed add-on (RULED D-J)", () => {
    // Below the 10% common-mode floor the pooled row is excluded from the
    // conservative add-on, so a chain is graded on its own measured share.
    expect(
      commonModeSignalSeverity(
        { kind: "chain", key: "celo" },
        context({ celo: 0.099 }, 0.099, {}, {}, true, 0.099),
        materiality,
      ),
    ).toBe("low");
    // At exactly the floor the pool stays in the add-on and the same measured
    // share grades as before (fail-closed latency case).
    expect(
      commonModeSignalSeverity(
        { kind: "chain", key: "celo" },
        context({ celo: 0.099 }, 0.1, {}, {}, true, 0.1),
        materiality,
      ),
    ).toBe("moderate");
    // Only the pooled part is excluded: any other unattributed residue still
    // inflates every chain's conservative upper bound.
    expect(
      commonModeSignalSeverity(
        { kind: "chain", key: "celo" },
        context({ celo: 0.08 }, 0.16, {}, {}, true, 0.08),
        materiality,
      ),
    ).toBe("moderate");
    // A pool-free unattributed residual keeps the existing fail-closed add-on.
    expect(
      commonModeSignalSeverity(
        { kind: "chain", key: "celo" },
        context({ celo: 0.08 }, 0.08, {}, {}, true, 0),
        materiality,
      ),
    ).toBe("moderate");
  });

  it("grades DEX common mode on conservative capacity bounds while mature venues stay diagnostic", () => {
    expect(materiality.matureVenues).toEqual(expect.arrayContaining(["curve", "balancer", "raydium", "uniswap"]));
    for (const venue of ["curve", "balancer", "raydium", "uniswap", "Curve", "RAYDIUM", "UNISWAP"]) {
      expect(commonModeSignalSeverity({ kind: "dex-protocol", key: venue }, failClosed, materiality)).toBe("low");
    }
    const key = "dex-protocol:futuredex";
    for (const [share, severity] of [
      [0.0999, "low"],
      [0.1, "moderate"],
      [0.2499, "moderate"],
      [0.25, "high"],
    ] as const) {
      expect(
        commonModeSignalSeverity(
          { kind: "dex-protocol", key: "futuredex" },
          context({}, 0, { [key]: { lower: share, upper: share } }),
          materiality,
        ),
      ).toBe(severity);
    }
    expect(
      commonModeSignalSeverity(
        { kind: "dex-protocol", key: "futuredex" },
        context({}, 0, {
          [key]: { lower: 0.0499, upper: 1 },
        }),
        materiality,
      ),
    ).toBe("high");
    expect(commonModeSignalSeverity({ kind: "dex-protocol", key: "futuredex" }, failClosed, materiality)).toBe("high");
  });

  it("grades bridge common mode by reviewed exposure without tier overrides", () => {
    const domainKey = "bridge-route:protocol:chainlink-ccip";
    const bridgeContext = (
      lower: number,
      upper: number,
      reviewedTiers: readonly string[],
      reviewedTiersComplete = true,
    ) => context({}, 0, {}, { [domainKey]: { shareBounds: { lower, upper }, reviewedTiers, reviewedTiersComplete } });
    for (const [share, severity] of [
      [0.0999, "low"],
      [0.1, "moderate"],
      [0.2499, "moderate"],
      [0.25, "high"],
    ] as const) {
      for (const tier of ["canonical-rollup-bridge", "opaque-or-unknown"] as const) {
        expect(
          commonModeSignalSeverity(
            { kind: "bridge-route", key: "protocol:chainlink-ccip" },
            bridgeContext(share, share, [tier]),
            materiality,
          ),
        ).toBe(severity);
      }
    }
    // A conservative bound uses its upper edge; an incomplete review is unknown.
    expect(
      commonModeSignalSeverity(
        { kind: "bridge-route", key: "protocol:chainlink-ccip" },
        bridgeContext(0.01, 0.2499, ["external-validated-network"]),
        materiality,
      ),
    ).toBe("moderate");
    const incomplete = bridgeContext(0.01, 0.0499, ["external-validated-network"], false);
    expect(
      commonModeSignalSeverity({ kind: "bridge-route", key: "protocol:chainlink-ccip" }, incomplete, materiality),
    ).toBe("high");
    const unknownShare = bridgeContext(0, 1, ["external-validated-network"]);
    expect(
      commonModeSignalSeverity({ kind: "bridge-route", key: "protocol:chainlink-ccip" }, unknownShare, materiality),
    ).toBe("high");
    expect(
      commonModeSignalSeverity({ kind: "bridge-route", key: "protocol:chainlink-ccip" }, failClosed, materiality),
    ).toBe("high");
  });

  it("keeps reserve-issuer diagnostic and serial control domains high", () => {
    // reserve-issuer is excluded from the cap path (backing prices it) -> low.
    expect(
      commonModeSignalSeverity({ kind: "reserve-issuer", key: "United States Treasury" }, failClosed, materiality),
    ).toBe("low");
    // Non-severable controls never enter the proportional share path.
    for (const domain of [
      { kind: "mint-control", key: "mechanism:x" },
      { kind: "reserve-custodian", key: "custodian:a" },
      { kind: "upgrade-control", key: "admin:x" },
    ] as const) {
      expect(commonModeSignalSeverity(domain, context({ fantom: 0.01 }), materiality)).toBe("high");
    }
  });


  it("prices an authored failure high when unattributed supply pushes its conservative upper bound to >=25%", () => {
    expect(
      commonModeSignalSeverity({ kind: "chain", key: "celo" }, context({ celo: 0.2 }, 0.05), materiality),
    ).toBe("high");
  });

  it("resolves versioned measured-execution protocol keys to their venue family", () => {
    // 2026-07-18 regression: CL activation registers "uniswap-v3" / "pancakeswap-v3";
    // maturity is a family property (D14 later ruled pancakeswap mature as well).
    // An unruled versioned venue stays fail-closed at unknown share.
    for (const key of ["uniswap-v3", "pancakeswap-v3"]) {
      const domainKey = `dex-protocol:${key}`;
      expect(
        commonModeSignalSeverity({ kind: "dex-protocol", key }, context({}, 0), materiality),
        `${key} unknown share`,
      ).toBe("low");
      expect(
        commonModeSignalSeverity(
          { kind: "dex-protocol", key },
          context({}, 0, { [domainKey]: { lower: 0.25, upper: 0.25 } }),
          materiality,
        ),
        `${key} at the high threshold`,
      ).toBe("low");
    }
    const unruled = { kind: "dex-protocol", key: "futuredex-v2" } as const;
    expect(commonModeSignalSeverity(unruled, context({}, 0), materiality)).toBe("high");
    expect(
      commonModeSignalSeverity(
        unruled,
        context({}, 0, { "dex-protocol:futuredex-v2": { lower: 0.15, upper: 0.15 } }),
        materiality,
      ),
    ).toBe("moderate");
  });

  it("pins the ruled mature-chain membership and the fail-closed common-mode signal", () => {
    // P1-03: hyperliquid and xrpl are excluded until batch 3 re-reviews their citations; tron's
    // 2026-09-23 re-review holds block-production-finality pending on unverified SR independence.
    expect(materiality.matureChains).toEqual(["base", "ethereum", "hedera"]);
    expect(materiality.commonModeSignal).toEqual({ kind: "critical-dependency", severity: "high" });
  });
});

describe("cause-aware reserve look-through", () => {
  it.each(["A", "B", "C", "U"] as const)("keeps upstream cause %s distinct from measured backing quality", (cause) => {
    const reserve = reserveExposure({ key: "parent-holding", weight: 1, assetClass: "stablecoin", trackedAssetId: "parent", issuer: "issuer" });
    const result = evaluateV9ReserveExposures({
      ...reserveAsset([reserve]), resolvedUpstreamExposures: [{
        exposureKey: reserve.exposureKey, upstreamAssetId: "parent", score: null, cause,
        ratingStatus: cause === "A" || cause === "B" ? "pipeline-gap" : "not-rated",
        causeGapIds: [`parent:${cause}`], limitedEvidenceCauses: cause === "C" || cause === "U" ? [cause] : [],
        reasons: [], failureDomains: [],
        evidenceLevel: "limited", reasonCodes: [],
      }],
    }, V9_CANDIDATE_POLICY_V1);
    const inherited = result.contributions.find((row) => row.source === "reserve-exposure")!;
    if (cause === "A" || cause === "B") {
      expect(inherited.score).toBeNull();
      expect(inherited.effectiveScoringWeight).toBe(0);
      expect(result.score).toBeNull();
      expect(inherited.scoringDisposition).toBe(cause === "A" ? "excluded-pipeline" : "excluded-uncurated");
    } else {
      expect(inherited.score).toBe(V9_CANDIDATE_POLICY_V1.policy.semantic.unknownQuality.backing[cause]);
      expect(result.score).not.toBeNull();
      expect(inherited.cause).toBe(cause);
    }
    expect(inherited.causeGapIds).toContain(`parent:${cause}`);
  });

  it("retains admitted local adverse backing even when an upstream reader is unavailable", () => {
    const reserve = reserveExposure({ key: "impaired-local", weight: 1, assetClass: "private-credit", trackedAssetId: "parent", issuer: "issuer" });
    reserve.liquidityHorizon = "over-seven-days";
    reserve.maturityDaysMax = 730;
    const result = evaluateV9ReserveExposures({
      ...reserveAsset([reserve]), resolvedUpstreamExposures: [{
        exposureKey: reserve.exposureKey, upstreamAssetId: "parent", score: null, cause: "A",
        ratingStatus: "pipeline-gap", causeGapIds: ["parent:A"], limitedEvidenceCauses: [], reasons: [], failureDomains: [],
        evidenceLevel: "limited", reasonCodes: [],
      }],
    }, V9_CANDIDATE_POLICY_V1);
    expect(result.contributions.find((row) => row.source === "reserve-exposure")).toMatchObject({ cause: "D", scoringDisposition: "measured-adverse" });
    expect(result.score).not.toBeNull();
    expect(result.score!).toBeLessThanOrEqual(V9_CANDIDATE_POLICY_V1.policy.semantic.backing.structural.unsafeExposureQuality);
  });
});

/**
 * VERITAS dependency / materiality repros (VER-003, VER-004, VER2-001 and the
 * VERITAS-II dependency invariant sweep).
 */
function planningAsset(assetId: string, edges: readonly V9DependencyPlanningEdge[]): V9DependencyPlanningAsset {
    return {
      assetId,
      dependencies: { edges },
      reserveExposures: [],
      exitRoutes: [],
      controls: [],
      peg: { failureDomains: [] },
      supply: { failureDomains: [] },
    };
  }
  function knownStatus(evidenceId: string): V9FactStatusV2 {
    return {
      applicability: { state: "required", policyRuleId: "veritas.required", rationale: null, gapId: null },
      observationState: "known",
      evidenceRefIds: [evidenceId],
      gapIds: [],
    };
  }

  function exposure(
    key: string,
    weight: number,
    trackedAssetId: string | null = null,
    overrides: Partial<V9ReserveExposureFactV2> = {},
  ): V9ReserveExposureFactV2 {
    return {
      exposureKey: key,
      classificationKey: "class:" + key,
      sourceGenerationId: "reserves:veritas",
      provenance: "curated",
      evidenceClass: "independent",
      status: knownStatus("evidence:" + key),
      name: key,
      weight,
      trackedAssetId,
      assetClass: trackedAssetId ? "stablecoin" : "cash",
      issuerOrObligorKey: `issuer:${trackedAssetId ?? key}`,
      riskFactors: [],
      liquidityHorizon: "immediate",
      maturityDaysMax: null,
      failureDomains: [],
      ...overrides,
    };
  }

  function veritasAsset(
    reserveExposures: readonly V9ReserveExposureFactV2[],
    resolvedUpstreamExposures: readonly V9ResolvedUpstreamExposure[],
  ): V9BackingAssetInput {
    return {
      assetId: "veritas-dependency-child",
      reserveStatus: knownStatus("evidence:reserve-envelope"),
      reserveExposures,
      gaps: [],
      resolvedUpstreamExposures,
    };
  }

  function unavailable(
    exposureKey: string,
    code: "material-dependency-unavailable" | "nonmaterial-dependency-unavailable",
    upstreamAssetId = "upstream",
  ): V9ResolvedUpstreamExposure {
    return {
      exposureKey,
      upstreamAssetId,
      score: null,
      evidenceLevel: "insufficient",
      cause: "U",
      causeGapIds: [],
      reasonCodes: [code],
      failureDomains: [],
    };
  }

// VER-003 / VER-004 backing regressions.
{

  // VER-003: the evaluator declares this reason diagnostic, but backing rewrites
  // it to pillar treatment and the production projection applies a global cap.
  describe("VERITAS finding VER-003: nonmaterial dependency diagnostic becomes a pillar penalty", () => {
    it("preserves diagnostic treatment for a 1% unavailable upstream", () => {
      const result = evaluateV9ReserveExposures(
        veritasAsset(
          [
            exposure("cash", 0.99),
            exposure("upstream", 0.01, "upstream"),
          ],
          [unavailable("upstream", "nonmaterial-dependency-unavailable")],
        ),
        V9_CANDIDATE_POLICY_V1,
      );

      expect(result.unresolved).toContainEqual(
        expect.objectContaining({
          code: "nonmaterial-dependency-unavailable",
          treatment: "diagnostic",
        }),
      );
    });
  });

}

// Folded in from `safety-score-v9-veritas-2-dependency-invariants.test.ts` (VERITAS-II dependency invariants).
{
  const ASSET_IDS = ["a", "b", "c", "d"] as const;
  const POSSIBLE_DAG_EDGES = [
    ["a", "b"],
    ["a", "c"],
    ["a", "d"],
    ["b", "c"],
    ["b", "d"],
    ["c", "d"],
  ] as const;


  function dependencyEdge(upstreamAssetId: string, assetId: string, role: "serial" | "basket"): V9DependencyPlanningEdge {
    return {
      edgeKey: `${role}:${upstreamAssetId}:${assetId}`,
      upstreamAssetId,
      dependencyType: role === "serial" ? "wrapper" : "collateral",
      economicRole: role === "serial" ? "serial-claim" : "basket-exposure",
      weight: role === "serial" ? 1 : 0.25,
      failureDomains: [],
    };
  }

  function dagAssets(encodedRoles: number): V9DependencyPlanningAsset[] {
    const edgesByAsset = new Map<string, V9DependencyPlanningEdge[]>();
    let remaining = encodedRoles;
    for (const [upstreamAssetId, assetId] of POSSIBLE_DAG_EDGES) {
      const role = remaining % 3;
      remaining = Math.floor(remaining / 3);
      if (role === 0) continue;
      const edge = dependencyEdge(upstreamAssetId, assetId, role === 1 ? "serial" : "basket");
      edgesByAsset.set(assetId, [...(edgesByAsset.get(assetId) ?? []), edge]);
    }
    return ASSET_IDS.map((assetId) => planningAsset(assetId, edgesByAsset.get(assetId) ?? []));
  }


  function compositions(total: number, parts: number): number[][] {
    if (parts === 1) return [[total]];
    const result: number[][] = [];
    for (let first = 1; first <= total - parts + 1; first += 1) {
      for (const tail of compositions(total - first, parts - 1)) result.push([first, ...tail]);
    }
    return result;
  }


  describe("VERITAS II dependency invariants", () => {
    it("keeps all 729 four-node DAG role assignments ordered, resolved, and permutation-stable", () => {
      for (let encodedRoles = 0; encodedRoles < 3 ** POSSIBLE_DAG_EDGES.length; encodedRoles += 1) {
        const assets = dagAssets(encodedRoles);
        const plan = buildV9DependencyEvaluationPlan({ activeAssetIds: ASSET_IDS, assets });
        const reversed = buildV9DependencyEvaluationPlan({
          activeAssetIds: [...ASSET_IDS].reverse(),
          assets: [...assets]
            .reverse()
            .map((asset) => planningAsset(asset.assetId, [...asset.dependencies.edges].reverse())),
        });

        expect(reversed, `permutation ${encodedRoles}`).toEqual(plan);
        for (const path of [...plan.serialPaths, ...plan.basketPaths]) {
          expect(
            plan.topologicalOrder.indexOf(path.upstreamAssetId),
            `upstream order ${encodedRoles}:${path.edgeKey}`,
          ).toBeLessThan(plan.topologicalOrder.indexOf(path.assetId));
        }

        const resolved = resolveV9DependencyInputs(
          plan,
          ASSET_IDS.map((assetId, index) => ({
            assetId,
            score: 90 - index,
            backingScore: 90 - index,
          })),
        );
        expect(
          resolved.flatMap((entry) => entry.serial),
          `serial count ${encodedRoles}`,
        ).toHaveLength(plan.serialPaths.length);
        expect(
          resolved.flatMap((entry) => entry.basket),
          `basket count ${encodedRoles}`,
        ).toHaveLength(plan.basketPaths.length);
        expect(
          resolved.every((entry) => !entry.cycleBlocked),
          `cycle state ${encodedRoles}`,
        ).toBe(true);
        expect(
          resolved.flatMap((entry) => entry.serial).every((entry) => !entry.blocked),
          String(encodedRoles),
        ).toBe(true);
        expect(
          resolved.flatMap((entry) => entry.basket).every((entry) => !entry.boundedUnknown),
          String(encodedRoles),
        ).toBe(true);
      }

      const unicodeTiedEdges = [
        dependencyEdge("route:ä", "child", "basket"),
        dependencyEdge("route:z", "child", "basket"),
      ];
      const unicodePlan = buildV9DependencyEvaluationPlan({
        activeAssetIds: ["child", "route:ä", "route:z"],
        assets: [
          planningAsset("child", unicodeTiedEdges),
          planningAsset("route:ä", []),
          planningAsset("route:z", []),
        ],
      });
      const permutedUnicodePlan = buildV9DependencyEvaluationPlan({
        activeAssetIds: ["route:z", "route:ä", "child"],
        assets: [
          planningAsset("route:z", []),
          planningAsset("route:ä", []),
          planningAsset("child", [...unicodeTiedEdges].reverse()),
        ],
      });
      expect(unicodePlan.basketPaths.map((path) => path.upstreamAssetId)).toEqual(["route:z", "route:ä"]);
      expect(permutedUnicodePlan).toEqual(unicodePlan);
      expect(permutedUnicodePlan.planDigest).toBe(unicodePlan.planDigest);
    });

    it("preserves same-upstream materiality across one-, two-, and three-way threshold partitions", () => {
      for (const totalPercent of [9, 10, 11]) {
        const material = totalPercent >= 10;
        const code = material ? "material-dependency-unavailable" : "nonmaterial-dependency-unavailable";
        const baselineKey = "upstream-0";
        const baseline = evaluateV9ReserveExposures(
          {
            assetId: "veritas-2-partition",
            reserveStatus: knownStatus("evidence:reserve-envelope"),
            reserveExposures: [
              exposure("cash", (100 - totalPercent) / 100, null),
              exposure(baselineKey, totalPercent / 100, "shared-upstream"),
            ],
            gaps: [],
            resolvedUpstreamExposures: [unavailable(baselineKey, code, "shared-upstream")],
          },
          V9_CANDIDATE_POLICY_V1,
        );

        for (const partCount of [1, 2, 3]) {
          for (const partition of compositions(totalPercent, partCount)) {
            const upstreamExposures = partition.map((percent, index) =>
              exposure(`upstream-${index}`, percent / 100, "shared-upstream"),
            );
            const result = evaluateV9ReserveExposures(
              {
                assetId: "veritas-2-partition",
                reserveStatus: knownStatus("evidence:reserve-envelope"),
                reserveExposures: [exposure("cash", (100 - totalPercent) / 100, null), ...upstreamExposures],
                gaps: [],
                resolvedUpstreamExposures: upstreamExposures.map((entry) =>
                  unavailable(entry.exposureKey, code, "shared-upstream"),
                ),
              },
              V9_CANDIDATE_POLICY_V1,
            );

            expect(result.score, `${totalPercent}:${partition.join("+")}`).toBeCloseTo(baseline.score!, 10);
            expect(
              result.unresolved.some((entry) => entry.code === "material-dependency-unavailable"),
              `${totalPercent}:${partition.join("+")}`,
            ).toBe(material);
            expect(
              result.structuralReasons.some((entry) => entry.kind === "unsafe-backing" && entry.severity === "high"),
              `${totalPercent}:${partition.join("+")}`,
            ).toBe(false);
            expect(
              result.contributions
                .filter((entry) => entry.source === "reserve-exposure")
                .reduce((sum, entry) => sum + entry.normalizedWeight, 0),
              `${totalPercent}:${partition.join("+")}`,
            ).toBeCloseTo(1, 12);
          }
        }
      }
    });
  });
}

describe("VERITAS-II finding VER2-001: transitive wrapper splits evade aggregate materiality", () => {
  it("preserves unresolved serial-wrapper backing under an equivalent basket split", () => {
    function evaluate(split: boolean) {
      const root = minimalAsset("root") as unknown as V9AssetFactsV2;
      unresolvedArchetype(root, "root:missing-archetype");
      const wrappers = ["wrapper-a", "wrapper-b"].map((assetId) => {
        const wrapper = minimalAsset(assetId) as unknown as V9AssetFactsV2;
        // Both wrapper backing reviews are unavailable; serial ancestry must
        // identify their common terminal root rather than treating them separately.
        unresolvedArchetype(wrapper, `${assetId}:missing-archetype`);
        wrapper.variantKind = "pure-wrapper";
        wrapper.dependencies.source = "variant";
        wrapper.dependencies.edges = [{
          edgeKey: "wrapper:root",
          upstreamAssetId: "root",
          dependencyType: "wrapper",
          pathKind: "serial-dependency",
          economicRole: "serial-claim",
          weight: 1,
          evidenceRefIds: ["evidence:base"],
          failureDomains: [],
        }];
        return wrapper;
      });
      const child = minimalAsset("child") as unknown as V9AssetFactsV2;
      const upstreamIds = split ? ["wrapper-a", "wrapper-b"] : ["root"];
      child.dependencies.source = "manual";
      child.dependencies.baseSource = "manual";
      child.reserveStatus = fixtureKnownStatus();
      child.reserveExposures = [
        exposure("cash", 0.88),
        ...upstreamIds.map((id) => exposure(id, split ? 0.06 : 0.12, id)),
      ].map((row) => ({
        ...row,
        sourceGenerationId: SOURCE_FINGERPRINTS.researchOverlays.generationId,
        status: fixtureKnownStatus(),
        failureDomains: [{ kind: "reserve-issuer", key: `issuer:${row.exposureKey}` }],
      }));
      child.dependencies.edges = upstreamIds.map((id) => ({
        edgeKey: `collateral:${id}`,
        upstreamAssetId: id,
        dependencyType: "collateral",
        pathKind: "collateral-exposure",
        economicRole: "basket-exposure",
        weight: split ? 0.06 : 0.12,
        evidenceRefIds: ["evidence:base"],
        failureDomains: [],
      }));
      const input = coreFixture();
      input.activeAssetIds = ["root", "wrapper-a", "wrapper-b", "child"];
      input.assets = [root, ...wrappers, child] as unknown as typeof input.assets;
      return evaluateV9FactSet(compileNativeV3FactSet(input), V9_CANDIDATE_POLICY_V1);
    }

    const splitSet = evaluate(true);
    const directSet = evaluate(false);
    // v10.01: an unresearched archetype is bounded U uncertainty, not automatic
    // NR, so the precondition is the unresolved backing review itself.
    for (const id of ["root", "wrapper-a", "wrapper-b"]) {
      expect(splitSet.assets.find((asset) => asset.assetId === id)?.backing.unresolved, id).toContainEqual(
        expect.objectContaining({ code: "missing-archetype", cause: "U" }),
      );
    }
    const split = splitSet.assets.find((asset) => asset.assetId === "child")!;
    const direct = directSet.assets.find((asset) => asset.assetId === "child")!;
    for (const child of [direct, split]) {
      expect(child.backing.structuralReasons).not.toContainEqual(expect.objectContaining({
        kind: "unsafe-backing",
      }));
      expect(child.backing.unresolved).toContainEqual(expect.objectContaining({
        code: "missing-archetype", cause: "U",
      }));
      expect(child.trace.caps.map((cap) => cap.kind)).not.toContain("reason:material-dependency-unavailable");
      // Reserve-claim risk is already priced in backing, not a second whole-asset cap.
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

const DISCOUNTS = { pure: 3, "native-staked": 5, "strategy-vault": 10, "risk-absorption": 10 } as const;

function facts(form: V9WrapperForm) {
  return { form };
}

function limit(parentScore: number, localFacts: { form: V9WrapperForm }) {
  return resolveV9WrapperParentLimit({ parentScore, localFacts, formDiscounts: DISCOUNTS });
}

describe("wrapper form parent limits", () => {
  it.each(["pure", "native-staked", "strategy-vault", "risk-absorption"] as const)("deducts only the %s form cost", (form) => {
    expect(limit(84, facts(form))).toMatchObject({
      form, appliedDiscount: DISCOUNTS[form], limit: 84 - DISCOUNTS[form],
    });
  });


  it("floors fractional parent ceilings and never exceeds the parent", () => {
    for (const form of ["pure", "native-staked", "strategy-vault", "risk-absorption"] as const) {
      for (const parent of [0, 2, 25, 40, 49.9, 84, 100]) {
        const result = limit(parent, facts(form));
        expect(result.limit).toBe(Math.max(0, Math.floor(parent - DISCOUNTS[form])));
        expect(result.limit).toBeLessThanOrEqual(parent);
      }
    }
  });

  it("does not lift a weak parent to a mild-risk grade floor", () => {
    expect(limit(40, facts("strategy-vault")).limit).toBe(30);
  });

  it("passes accumulated form limits through nested wrappers", () => {
    const middle = limit(84, facts("strategy-vault"));
    const child = limit(middle.limit, facts("pure"));
    expect(middle.limit).toBe(74);
    expect(child.limit).toBe(71);
  });
});

const STATUS: V9FactStatusV2 = {
  applicability: { state: "required", policyRuleId: "fixture", gapId: null, rationale: null },
  observationState: "known", evidenceRefIds: ["fixture:claim"], gapIds: [],
};

function concentratedParent(weight: number, parentScore: number | null = 64, status = STATUS,
  assetClass = "stablecoin", reserveWeight = weight) {
  const asset = {
    assetId: "child", dependencies: { status }, wrapperLocalFacts: { applicability: "not-applicable" },
    reserveExposures: [{ trackedAssetId: "collateral", weight: reserveWeight, assetClass, status: STATUS }],
  } as unknown as V9AssetFactsV3;
  const inputs: V9ResolvedDependencyInputs = {
    assetId: "child", serial: [], cycleBlocked: false,
    basket: [
      // Basket scores are Backing-only and must not become the whole-parent ceiling.
      { upstreamAssetId: "collateral", weight, score: 95, boundedUnknown: false },
      { upstreamAssetId: "dust", weight: 1 - weight, score: 99, boundedUnknown: false },
    ],
  };
  const trace = scoreV9EvaluatedAsset(makeV9ProductionScoreInput({
    assetId: "collateral", trackRecordMonths: 120,
    pillars: { backing: makeV9Pillar(64), exit: makeV9Pillar(64), control: makeV9Pillar(64) },
  }), V9_CANDIDATE_POLICY_V1);
  trace.inheritableScore = parentScore;
  // A public premium must not propagate through the collateral ceiling.
  trace.finalScore = 90;
  const evaluated = new Map([["collateral", { trace } as V9EvaluatedAsset]]);
  return resolveV9ParentLimitInput(asset, inputs, evaluated, undefined, V9_CANDIDATE_POLICY_V1);
}

describe("near-total admitted collateral parent limits", () => {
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
      { ...STATUS, applicability: {
        state: "unresolved" as const, policyRuleId: STATUS.applicability.policyRuleId,
        gapId: "gap:fixture", rationale: "Unresolved fixture.",
      } },
    ]) expect(concentratedParent(1, 64, status).required).toBe(false);
  });

  it("keeps an independently lower child score", () => {
    const parent = concentratedParent(1);
    const trace = scoreV9EvaluatedAsset(makeV9ProductionScoreInput({
      trackRecordMonths: 120, parent,
      pillars: { backing: makeV9Pillar(40), exit: makeV9Pillar(40), control: makeV9Pillar(40) },
    }), V9_CANDIDATE_POLICY_V1);
    expect(trace.finalScore).toBe(40);
    expect(trace.bindingCap).toBeNull();
  });

  it("does not invent a limit for an unscored collateral card", () => {
    expect(concentratedParent(1, null)).toMatchObject({ required: false, score: null });
  });

  it("requires direct token holdings, not a strategy denomination or composite claim", () => {
    expect(concentratedParent(1, 64, STATUS, "protocol-position").required).toBe(false);
    expect(concentratedParent(1, 64, STATUS, "bank-deposit").required).toBe(false);
    expect(concentratedParent(1, 64, STATUS, "stablecoin", 0.98).required).toBe(false);
    expect(concentratedParent(1, 64, STATUS, "fund-share").required).toBe(true);
  });
});

const POLICY = V9_CANDIDATE_POLICY_V1;

function wrapperAsset(variantKind: V9AssetFactsV2["variantKind"], form?: "pure" | "native-staked" | "strategy-vault" | "risk-absorption"): V9AssetFactsV2 {
  return {
    variantKind,
    dependencies: { edges: [{ pathKind: "serial-dependency", dependencyType: "wrapper", upstreamAssetId: "parent" }] },
    ...(form === undefined ? {} : { wrapperLocalFacts: { applicability: "wrapper", form } }),
  } as unknown as V9AssetFactsV2;
}
function resolved(): V9ResolvedDependencyInputs {
  return { assetId: "child", serial: [{ upstreamAssetId: "parent", score: 84, blocked: false }], basket: [], cycleBlocked: false };
}
function score(own: number, parent: number | null, required = true) {
  return scoreV9EvaluatedAsset(makeV9ProductionScoreInput({
    assetId: "child", trackRecordMonths: 120,
    pillars: { backing: makeV9Pillar(own), exit: makeV9Pillar(own), control: makeV9Pillar(own) },
    parent: { required, score: parent, propagatedReasons: [] },
  }), POLICY);
}

describe("economic wrapper forms", () => {
  it.each([
    ["pure-wrapper", "pure"], ["savings-passthrough", "staked"], ["risk-absorption", "vault"], ["strategy-vault", "vault"],
  ] as const)("classifies %s from economic function", (variant, tier) => {
    expect(resolveV9WrapperStrategyTier(wrapperAsset(variant), resolved())).toBe(tier);
  });
  it("uses admitted active strategy allocation rather than a native-staking label", () => {
    expect(resolveV9WrapperStrategyTier(wrapperAsset("risk-absorption", "strategy-vault"), resolved())).toBe("vault");
  });
  it("prices the reviewed risk-absorption form at the vault tier", () => {
    expect(resolveV9WrapperStrategyTier(wrapperAsset("risk-absorption", "risk-absorption"), resolved())).toBe("vault");
  });
  it("does not invent a wrapper form without a wrapper dependency or variant", () => {
    const claim = wrapperAsset(null);
    claim.dependencies.edges[0].dependencyType = "mechanism";
    expect(resolveV9WrapperStrategyTier(claim, resolved())).toBeUndefined();
  });
});

describe("wrapper score assembly", () => {
  it("limits a strong own score at the already deducted parent ceiling", () => {
    expect(score(95, 74).finalScore).toBe(74);
  });
  it("does not deduct the form a second time from an independently weak own score", () => {
    const own = score(35, null, false);
    const child = score(35, 74);
    expect(child.finalScore).toBe(own.finalScore);
    expect(child.finalScore).toBe(35);
    expect(child.bindingCap).toBeNull();
  });
  it("retains genuine required-parent unavailability", () => {
    const trace = scoreV9EvaluatedAsset(makeV9ProductionScoreInput({
      parent: {
        required: true, score: null, ratingStatus: "not-rated",
        propagatedReasons: [{ code: "missing-pillar-evidence", message: "Required parent has no usable pillars.", cause: "U", causeGapIds: ["gap:parent"] }],
      },
    }), POLICY);
    expect(trace.finalScore).toBeNull();
    expect(trace.ratingStatus).toBe("not-rated");
  });
  it("never transmits the public longevity premium to a wrapper", () => {
    const premium = POLICY.policy.semantic.formula.assetPremiums[0];
    const ordinary = scoreV9EvaluatedAsset(makeV9ProductionScoreInput({
      assetId: premium.assetId, trackRecordMonths: 120,
      pillars: { backing: makeV9Pillar(75), exit: makeV9Pillar(75), control: makeV9Pillar(75) },
    }), POLICY);
    const adjusted = applyV9AssetPremium(ordinary, premium, POLICY);
    expect(adjusted.finalScore).toBe(87);
    expect(projectV9DependencyScore(adjusted)).toBe(75);
    expect(score(95, projectV9DependencyScore(adjusted)! - 10).finalScore).toBe(65);
  });
});
