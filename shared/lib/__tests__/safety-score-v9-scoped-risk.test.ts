import { describe, expect, it } from "vitest";
import { effectiveV9ControllerKeys, isV9DeploymentControllerAlreadyPriced, isV9SharedControllerSignalAlreadyPriced, resolveV9ScopedRisk, type V9ScopedRiskSignal } from "../safety-score-v9/scoped-risk";
import { makeDeploymentControl } from "./safety-score-v9-fixtures.test-support";
import { compileNativeV3FactSet, coreFixture, evaluateV9FactSet, V9_CANDIDATE_POLICY_V1, type V9AssetFactsV2 } from "./safety-score-v9-facts.fixture-support";
import type { V9StructuralSignal } from "../../types/safety-score-v9";
import { projectSafetyScoreV9Card } from "../safety-score-v9/public";
import { SafetyScoreV9CurrentCardSchema } from "../../types/safety-score-v9-public";
import { resolveV9LocalAuthorityRisk, scoreV9WithControlReplaced, applyV9AssetPremium, type V9DeploymentAuthority } from "../safety-score-v9/formula";
import { aggregateV9SmoothBoundedHeadroom } from "../safety-score-v9/aggregation";
import { V9_CANDIDATE_POLICY_V1 as policy } from "../safety-score-v9/policy";
import { scoreV9EvaluatedAsset } from "../safety-score-v9/score";
import { makeV9Pillar as pillar, makeV9ProductionScoreInput, makeV9Signal } from "./safety-score-v9-score.test-support";

function deployment(overrides: Partial<V9ScopedRiskSignal> = {}): V9ScopedRiskSignal {
  return {
    signalKey: "chain:xlayer",
    exposureKey: "deployment:xlayer",
    riskEventKey: "chain-failure:xlayer",
    failureDomainKeys: ["chain:xlayer"],
    economicLossScope: "deployment",
    exposedScore: 40,
    exposureShare: 0.1,
    reason: "A deployment-local failure affects ten percent of supply.",
    ...overrides,
  };
}

describe("Safety Score v9 scoped risk", () => {
  it("does not restore a common-mode controller charge for an already-priced exact root", () => {
    const signal: V9StructuralSignal = {
      kind: "critical-dependency", severity: "high", reason: "Shared controller.",
      economicLossScope: "deployment", materialSharePct: 80,
      failureDomainKeys: ["upgrade-control:ethereum:0xroot"], evidence: [],
    };
    const priced = new Set(["ethereum:0xroot"]);
    expect(isV9SharedControllerSignalAlreadyPriced(signal, [], priced)).toBe(true);
    expect(isV9SharedControllerSignalAlreadyPriced({
      ...signal, failureDomainKeys: ["upgrade-control:ethereum:0xindependent"],
    }, [], priced)).toBe(false);
    expect(isV9SharedControllerSignalAlreadyPriced({
      ...signal, failureDomainKeys: ["chain:ethereum"],
    }, [], priced)).toBe(false);
    expect(isV9SharedControllerSignalAlreadyPriced({
      ...signal, kind: "active-control-incident",
    }, [], priced)).toBe(false);
  });

  it("deduplicates exact effective roots, not slice, asset-owner or failure-domain labels", () => {
    const root = makeDeploymentControl("root", "upgrade", {
      deploymentKey: "deployment:root",
      authority: { authorityKey: "controller:root", model: "eoa", threshold: null },
    });
    const same = makeDeploymentControl("slice", "upgrade", {
      authority: { authorityKey: "controller:intermediate", model: "contract", threshold: null },
      executionScopeContributors: [{ authorityKey: "controller:root" }],
    });
    const independent = {
      ...same, authority: { ...same.authority!, authorityKey: "controller:independent" },
      executionScopeContributors: [{ authorityKey: "controller:independent" }],
    };
    const priced = new Set(effectiveV9ControllerKeys(root));
    expect(effectiveV9ControllerKeys(same)).toEqual(["controller:root"]);
    expect(isV9DeploymentControllerAlreadyPriced(effectiveV9ControllerKeys(same), priced, false)).toBe(true);
    expect(isV9DeploymentControllerAlreadyPriced(effectiveV9ControllerKeys(independent), priced, false)).toBe(false);
    expect(isV9DeploymentControllerAlreadyPriced(effectiveV9ControllerKeys(same), priced, true)).toBe(false);
    expect(isV9DeploymentControllerAlreadyPriced([], priced, false)).toBe(false);
  });

  it("prices a worse local power even under a root already priced globally", () => {
    const evaluate = (sliceController: string, assetId = "alpha", activeSliceIncident = false) => {
      const input = coreFixture();
      const asset = input.assets[0]! as unknown as V9AssetFactsV2;
      asset.assetId = assetId;
      input.activeAssetIds = [assetId, "beta", "gamma"];
      asset.dependencies.edges = asset.dependencies.edges.filter((edge) => edge.pathKind !== "serial-dependency");
      const root = asset.controls.find((control) => control.controlKey === "control:admin")!;
      root.authority = { authorityKey: "controller:root", model: "multisig", threshold: { required: 2, total: 3 } };
      const slice = {
        ...root, controlKey: "control:slice", deploymentKey: "deployment:slice",
        scope: "deployment" as const, economicLossScope: "deployment" as const, materialSupplyShare: 0.2,
        authority: { authorityKey: sliceController, model: "eoa" as const, threshold: null },
        incidentState: activeSliceIncident ? "active" as const : "none" as const,
      };
      asset.controls.push(slice);
      asset.supply.selectedBridgeRoutes = [{
        deploymentRouteKey: "deployment:slice", supplyUsd: 2_000_000, supplyShare: 0.2,
        reviewState: "selected-reviewed",
      }];
      asset.supply.selectedRouteSupplyShare = 0.2;
      asset.supply.unknownRouteSupplyShare = 0;
      asset.supply.unreviewedRouteSupplyShare = 0;
      return evaluateV9FactSet(compileNativeV3FactSet(input), V9_CANDIDATE_POLICY_V1)
        .assets.find((evaluated) => evaluated.assetId === assetId)!;
    };
    const shared = evaluate("controller:root");
    const independent = evaluate("controller:independent");
    expect(shared.trace.deploymentAdjustments.some((row) => row.adjustmentPoints > 0)).toBe(true);
    expect(independent.trace.deploymentAdjustedScore).toBe(shared.trace.deploymentAdjustedScore);
    expect(shared.trace.deploymentAdjustments.filter((row) => row.signalKey.startsWith("local-authority:"))).toHaveLength(1);
    const measured = evaluate("controller:root", "alpha", true);
    expect(measured.trace.deploymentAdjustments.some((row) => row.adjustmentPoints > 0)).toBe(true);
    const renamed = evaluate("controller:root", "unrelated-asset");
    expect(renamed.trace.deploymentAdjustments).toEqual(shared.trace.deploymentAdjustments);
    expect(renamed.trace.finalScore).toBe(shared.trace.finalScore);
  });

  it.each(["bounded", "bridge"] as const)("keeps %s pricing in its own lane through evaluation", (kind) => {
    const input = coreFixture();
    const asset = input.assets[0]! as unknown as V9AssetFactsV2;
    asset.dependencies.edges = asset.dependencies.edges.filter((edge) => edge.pathKind !== "serial-dependency");
    const root = asset.controls.find((control) => control.controlKey === "control:admin")!;
    const local = {
      ...root, controlKey: "control:local", deploymentKey: "deployment:local",
      scope: "deployment" as const, economicLossScope: "deployment" as const, materialSupplyShare: 0.2,
      controlKind: kind === "bridge" ? "bridge" as const : "upgrade" as const,
      capabilities: kind === "bridge" ? ["bridge-mint" as const] : root.capabilities,
      authority: { authorityKey: "controller:local", model: "eoa" as const, threshold: null },
      capSemantics: kind === "bridge" ? { kind: "unbounded" as const, bound: null }
        : { kind: "bounded" as const, bound: { amount: 1, unit: "supply-fraction" as const } },
      claimImpairment: kind === "bridge" ? "unbounded" as const : "bounded" as const,
    };
    asset.controls.push(local);
    asset.supply.selectedBridgeRoutes = [{
      deploymentRouteKey: local.deploymentKey, supplyUsd: 2_000_000, supplyShare: 0.2,
      reviewState: "selected-reviewed",
    }];
    asset.supply.selectedRouteSupplyShare = 0.2;
    asset.supply.unknownRouteSupplyShare = 0;
    asset.supply.unreviewedRouteSupplyShare = 0;
    if (kind === "bridge") asset.economicControlReview.bridge = {
      status: root.status, routes: [{ controlKey: local.controlKey, tier: "external-lock-mint" }],
    };
    const result = evaluateV9FactSet(compileNativeV3FactSet(input), V9_CANDIDATE_POLICY_V1).assets[0]!;
    const localComponents = result.control.components.filter((component) => component.controlKeys.includes(local.controlKey));
    expect(localComponents.every((component) => !component.binding)).toBe(true);
    const authorityRows = result.trace.deploymentAdjustments.filter((row) => row.signalKey.startsWith("local-authority:"));
    if (kind === "bounded") {
      expect(authorityRows).toHaveLength(1);
      expect(authorityRows[0]?.adjustmentPoints).toBeGreaterThan(0);
      expect(result.control.structuralFailures.some((failure) =>
        failure.kind === "centralized-mint" && failure.controlKeys.includes(local.controlKey))).toBe(false);
    } else {
      expect(authorityRows).toHaveLength(0);
      expect(localComponents.some((component) => component.componentKey.startsWith("mint:bridge:"))).toBe(true);
      expect(result.trace.deploymentAdjustments.some((row) => row.adjustmentPoints > 0)).toBe(true);
    }
    const bindingScores = result.control.components.filter((component) => component.binding && component.score !== null)
      .map((component) => component.score!);
    expect(result.control.score).toBe(Math.min(90, ...bindingScores));
  });

  it.each([0.8, 1])("rates a fully reviewed local-only Control inventory (native share %s)", (nativeShare) => {
    const input = coreFixture();
    const asset = input.assets[0]! as unknown as V9AssetFactsV2;
    asset.dependencies.edges = asset.dependencies.edges.filter((edge) => edge.pathKind !== "serial-dependency");
    const root = asset.controls.find((control) => control.controlKey === "control:admin")!;
    for (const control of asset.controls) {
      if (control.controlKey !== "control:admin" && control.controlKey !== "control:minter") continue;
      control.scope = "deployment";
      control.economicLossScope = "deployment";
      control.materialSupplyShare = nativeShare;
    }
    const bridge = { ...root, controlKey: "control:bridge", deploymentKey: "deployment:bridge",
      controlKind: "bridge" as const, scope: "deployment" as const, economicLossScope: "deployment" as const,
      materialSupplyShare: 1 - nativeShare, capabilities: ["bridge-mint" as const],
      capSemantics: { kind: "unbounded" as const, bound: null }, claimImpairment: "unbounded" as const,
    };
    asset.controls.push(bridge);
    asset.economicControlReview.bridge = {
      status: root.status, routes: [{ controlKey: bridge.controlKey, tier: "external-lock-mint" }],
    };
    asset.supply.selectedBridgeRoutes = [
      { deploymentRouteKey: root.deploymentKey, supplyUsd: 10_000_000 * nativeShare, supplyShare: nativeShare, reviewState: "selected-reviewed" },
      { deploymentRouteKey: bridge.deploymentKey, supplyUsd: 10_000_000 * (1 - nativeShare), supplyShare: 1 - nativeShare, reviewState: "selected-reviewed" },
    ];
    asset.supply.selectedRouteSupplyShare = 1;
    asset.supply.unknownRouteSupplyShare = 0;
    asset.supply.unreviewedRouteSupplyShare = 0;
    const result = evaluateV9FactSet(compileNativeV3FactSet(input), V9_CANDIDATE_POLICY_V1).assets[0]!;
    expect(result.control.score).toBe(90);
    expect(result.control.components.every((component) => !component.binding)).toBe(true);
    expect(result.trace.finalScore).not.toBeNull();
    const { card } = projectSafetyScoreV9Card({ ...result, policy: V9_CANDIDATE_POLICY_V1,
      display: { exitHolderEligibility: Object.fromEntries(result.exit.routes.map((route) =>
        [route.routeKey, "any-holder" as const])) },
    });
    expect(SafetyScoreV9CurrentCardSchema.safeParse(card).success).toBe(true);
  });

  it("prices a deployment failure as an average-holder adjustment", () => {
    const result = resolveV9ScopedRisk(80, [deployment()]);
    expect(result.finalScore).toBe(76);
    expect(result.adjustments).toEqual([
      expect.objectContaining({
        scoreBefore: 80,
        scoreAfter: 76,
        adjustmentPoints: 4,
        exposureShare: 0.1,
      }),
    ]);
  });

  it("does not turn a global claim diagnostic into a deployment penalty", () => {
    const signal = deployment({
      signalKey: "mint:global",
      failureDomainKeys: ["mint-control:global"],
      economicLossScope: "global-claim",
      exposureShare: 1,
      exposedScore: 39,
    });
    const result = resolveV9ScopedRisk(90, [signal]);
    expect(result.finalScore).toBe(90);
    expect(result.adjustments).toEqual([]);
  });

  it("does not convert access-only or reserve-owned facts into a second composite penalty", () => {
    const access = deployment({
      signalKey: "freeze",
      failureDomainKeys: ["access:freeze"],
      economicLossScope: "access-only",
      exposedScore: 30,
    });
    const reserve = deployment({
      signalKey: "reserve",
      failureDomainKeys: ["reserve:bank"],
      economicLossScope: "reserve-claim",
      exposedScore: 20,
    });
    const result = resolveV9ScopedRisk(80, [access, reserve]);
    expect(result.finalScore).toBe(80);
    expect(result.adjustments).toEqual([]);
  });

  it("is idempotent for repeated references to one exposure event", () => {
    const single = resolveV9ScopedRisk(80, [
      deployment({ signalKey: "control:xlayer", exposedScore: 40 }),
    ]);
    const result = resolveV9ScopedRisk(80, [
      deployment({ signalKey: "control:xlayer", exposedScore: 40 }),
      deployment({ signalKey: "common-mode:xlayer", exposedScore: 40 }),
    ]);
    expect(result.adjustments).toHaveLength(1);
    expect(result.adjustments[0]?.signalKey).toBe("common-mode:xlayer+control:xlayer");
    expect(result.finalScore).toBe(single.finalScore);
  });

  it("adds disjoint exposure slices even when they share a provider domain and percentage", () => {
    const result = resolveV9ScopedRisk(100, [
      deployment({
        signalKey: "deployment-a",
        exposureKey: "deployment:a",
        riskEventKey: "provider-failure:shared",
        failureDomainKeys: ["bridge:shared"],
        exposedScore: 0,
      }),
      deployment({
        signalKey: "deployment-b",
        exposureKey: "deployment:b",
        riskEventKey: "provider-failure:shared",
        failureDomainKeys: ["bridge:shared"],
        exposedScore: 0,
      }),
    ]);
    expect(result.adjustments).toHaveLength(2);
    expect(result.adjustments.map((adjustment) => adjustment.exposureKey)).toEqual([
      "deployment:a",
      "deployment:b",
    ]);
    expect(result.finalScore).toBe(80);
  });

  it("is invariant to disjoint domain names and input order", () => {
    const left = resolveV9ScopedRisk(90, [
      deployment({
        signalKey: "one",
        exposureKey: "deployment:one",
        riskEventKey: "event:one",
        failureDomainKeys: ["domain:a"],
        exposedScore: 40,
        exposureShare: 0.2,
      }),
      deployment({
        signalKey: "two",
        exposureKey: "deployment:two",
        riskEventKey: "event:two",
        failureDomainKeys: ["domain:z"],
        exposedScore: 70,
        exposureShare: 0.5,
      }),
    ]);
    const renamed = resolveV9ScopedRisk(90, [
      deployment({
        signalKey: "two",
        exposureKey: "deployment:two",
        riskEventKey: "event:two",
        failureDomainKeys: ["domain:a"],
        exposedScore: 70,
        exposureShare: 0.5,
      }),
      deployment({
        signalKey: "one",
        exposureKey: "deployment:one",
        riskEventKey: "event:one",
        failureDomainKeys: ["domain:z"],
        exposedScore: 40,
        exposureShare: 0.2,
      }),
    ]);

    expect(left.finalScore).toBe(70);
    expect(renamed.finalScore).toBe(70);
    expect(left.adjustments.reduce((sum, adjustment) => sum + adjustment.adjustmentPoints, 0)).toBe(20);
    expect(renamed.adjustments.reduce((sum, adjustment) => sum + adjustment.adjustmentPoints, 0)).toBe(20);
  });

  it("does not double count overlapping events on one proven holder slice", () => {
    const result = resolveV9ScopedRisk(82, [
      deployment({
        signalKey: "material-bridge",
        exposureKey: "deployment:bridge-a",
        riskEventKey: "bridge-event:combined",
        failureDomainKeys: ["bridge:contract", "bridge:protocol"],
        exposedScore: 74,
        exposureShare: 0.1155,
      }),
      deployment({
        signalKey: "contract-common-mode",
        exposureKey: "deployment:bridge-a",
        riskEventKey: "bridge-event:contract",
        failureDomainKeys: ["bridge:contract"],
        exposedScore: 79,
        exposureShare: 0.1317,
      }),
      deployment({
        signalKey: "protocol-common-mode",
        exposureKey: "deployment:bridge-a",
        riskEventKey: "bridge-event:protocol",
        failureDomainKeys: ["bridge:protocol"],
        exposedScore: 79,
        exposureShare: 0.1317,
      }),
    ]);

    expect(result.adjustments).toEqual([
      expect.objectContaining({
        exposureKey: "deployment:bridge-a",
        riskEventKey: "bridge-event:combined",
        failureDomainKey: "bridge:contract+bridge:protocol",
        exposedScore: 74,
        exposureShare: 0.1155,
      }),
    ]);
    expect(result.finalScore).toBeCloseTo(81.076, 4);
  });

  it("never pairs one signal's severity with another signal's exposure share", () => {
    const result = resolveV9ScopedRisk(100, [
      deployment({
        signalKey: "wide",
        riskEventKey: "event:wide",
        exposedScore: 50,
        exposureShare: 0.9,
      }),
      deployment({
        signalKey: "deep",
        riskEventKey: "event:deep",
        exposedScore: 0,
        exposureShare: 0.01,
      }),
    ]);
    expect(result.adjustments).toEqual([
      expect.objectContaining({
        signalKey: "wide",
        exposedScore: 50,
        nominalExposureShare: 0.9,
        exposureShare: 0.9,
      }),
    ]);
    expect(result.finalScore).toBe(55);
  });

  it("retains unknown deployment materiality as unresolved instead of assuming whole-asset loss", () => {
    const signal = deployment({ exposureShare: null });
    const result = resolveV9ScopedRisk(80, [signal]);
    expect(result.finalScore).toBe(80);
    expect(result.unresolvedDeploymentSignals).toEqual([signal]);
  });

  it("is monotonic in base quality, local quality, and lower exposure", () => {
    const baseline = resolveV9ScopedRisk(80, [deployment()]).finalScore;
    expect(resolveV9ScopedRisk(81, [deployment()]).finalScore).toBeGreaterThanOrEqual(baseline);
    expect(resolveV9ScopedRisk(80, [deployment({ exposedScore: 41 })]).finalScore).toBeGreaterThanOrEqual(baseline);
    expect(resolveV9ScopedRisk(80, [deployment({ exposureShare: 0.09 })]).finalScore).toBeGreaterThanOrEqual(baseline);
  });

  it("normalizes nominal exposure above one without reversing base-score monotonicity", () => {
    const signals = [
      deployment({
        signalKey: "a",
        exposureKey: "deployment:a",
        riskEventKey: "event:a",
        failureDomainKeys: ["domain:a"],
        exposureShare: 0.6,
        exposedScore: 50,
      }),
      deployment({
        signalKey: "b",
        exposureKey: "deployment:b",
        riskEventKey: "event:b",
        failureDomainKeys: ["domain:b"],
        exposureShare: 0.6,
        exposedScore: 50,
      }),
    ];
    const lower = resolveV9ScopedRisk(60, signals);
    const higher = resolveV9ScopedRisk(70, [...signals].reverse());
    expect(lower.adjustments.map((adjustment) => adjustment.exposureShare)).toEqual([0.5, 0.5]);
    expect(higher.adjustments.map((adjustment) => adjustment.exposureShare)).toEqual([0.5, 0.5]);
    expect(higher.finalScore).toBeGreaterThanOrEqual(lower.finalScore);
    expect(lower.finalScore).toBe(50);
    expect(higher.finalScore).toBe(50);
  });

  it("rejects invalid shares and missing failure domains independently", () => {
    expect(resolveV9ScopedRisk(80, [deployment()]).finalScore).toBe(76);
    for (const exposureShare of [NaN, Infinity, -0.01, 1.01]) {
      expect(() => resolveV9ScopedRisk(80, [deployment({ exposureShare })])).toThrow(/exposure share/);
    }
    expect(() => resolveV9ScopedRisk(80, [deployment({ failureDomainKeys: [] })])).toThrow(/failure domain/);
  });

  it("does not penalize zero exposure or reward quality above the base", () => {
    for (const signal of [deployment({ exposureShare: 0 }), deployment({ exposedScore: 90 })]) {
      const result = resolveV9ScopedRisk(80, [signal]);
      expect(result.finalScore).toBe(80);
      expect(result.adjustments.map((adjustment) => adjustment.adjustmentPoints)).toEqual([0]);
    }
  });

  it("normalizes selected losses using maximum shares from all competing events", () => {
    const result = resolveV9ScopedRisk(100, [
      deployment({ signalKey: "a-deep", riskEventKey: "deep", exposureShare: 0.4, exposedScore: 0 }),
      deployment({ signalKey: "a-wide", riskEventKey: "wide", exposureShare: 0.8, exposedScore: 90 }),
      deployment({
        signalKey: "b", exposureKey: "deployment:b", riskEventKey: "other",
        exposureShare: 0.8, exposedScore: 50,
      }),
    ]);
    expect(result.finalScore).toBe(50);
    expect(result.adjustments).toEqual([
      expect.objectContaining({ signalKey: "b", exposureShare: 0.5, adjustmentPoints: 25 }),
      expect.objectContaining({ signalKey: "a-deep", exposureShare: 0.25, adjustmentPoints: 25 }),
    ]);
  });
});

const pillars = { backing: 70, exit: 80, control: 70 };
const included = ["backing", "exit", "control"] as const;
const base = scoreV9WithControlReplaced(pillars, 90, 1, policy, included);
const sibling: V9ScopedRiskSignal = {
  signalKey: "chain:sibling", exposureKey: "common-mode:sibling", riskEventKey: "chain:sibling",
  failureDomainKeys: ["chain:sibling"], economicLossScope: "deployment", exposedScore: 64,
  exposureShare: 1, reason: "Overlapping infrastructure exposure.",
};
function authority(quality = 60, share = 0.12, deploymentKey = "vault"): V9DeploymentAuthority {
  return { deploymentKey, quality, share, failureDomainKeys: ["upgrade-control:root"], sourceSignals: [] };
}
function resolve(paths: readonly V9DeploymentAuthority[], signals: readonly V9ScopedRiskSignal[] = []) {
  return resolveV9LocalAuthorityRisk(base, signals, paths,
    (q) => scoreV9WithControlReplaced(pillars, q, 1, policy, included));
}

describe("Q* resolved local authority mixture", () => {
  it.each([60, 90])("owns same-controller common mode once at quality %s", (quality) => {
    const common = makeV9Signal({ failureDomainKeys: ["upgrade-control:ethereum:root"], materialSharePct: 100 });
    const local = makeV9ProductionScoreInput({ pillars: {
      backing: pillar(90), exit: pillar(90), control: pillar(90, { deploymentAuthorities: [{
        ...authority(quality, 1), controllerKeys: ["ethereum:root"],
      }] }),
    }, dependencyStructuralSignals: [common] });
    const global = makeV9ProductionScoreInput({ pillars: {
      backing: pillar(90), exit: pillar(90), control: pillar(quality),
    }, dependencyStructuralSignals: [{ ...common, pricedInPillar: "control" }] });
    const result = scoreV9EvaluatedAsset(local, policy);
    expect(result.preCapScore).toBe(scoreV9EvaluatedAsset(global, policy).preCapScore);
    expect(result.deploymentAdjustments).toHaveLength(quality === 90 ? 0 : 1);
    expect(scoreV9EvaluatedAsset(JSON.parse(JSON.stringify(local)), policy)).toEqual(result);
    for (const failureDomainKeys of [["bridge:ethereum:root"], ["oracle-feed:ethereum:root"], ["chain:ethereum"]]) {
      const infrastructure = scoreV9EvaluatedAsset({ ...local,
        dependencyStructuralSignals: [{ ...common, failureDomainKeys }],
      }, policy);
      expect(infrastructure.deploymentAdjustments.some((row) => !row.signalKey.startsWith("local-authority:"))).toBe(true);
    }
  });

  it("restores the spUSDT-shaped shared-authority result to B−65", () => {
    const paths = [authority(60, 0.9891405992022939, "ethereum"), authority(60, 0.010665186661165968, "xlayer")]
      .map((path) => ({ ...path, controllerKeys: [`${path.deploymentKey}:root`] }));
    const input = makeV9ProductionScoreInput({
      pillars: { backing: pillar(54.603525414216364), exit: pillar(82.22),
        control: pillar(65, { deploymentAuthorities: paths }) },
      peg: { applicable: false, score: null, activeDepegBps: null, reasons: [] },
      dependencyStructuralSignals: paths.map((path) => makeV9Signal({
        failureDomainKeys: [`upgrade-control:${path.controllerKeys[0]}`],
        materialSharePct: path.share * 100,
      })),
    });
    const result = scoreV9EvaluatedAsset(input, policy);
    expect(result.finalScore).toBe(65);
    expect(result.finalGrade).toBe("B-");
    expect(result.preCapScore).toBeCloseTo(64.6253, 3);
    expect(result.deploymentAdjustments.every((row) => row.signalKey.startsWith("local-authority:"))).toBe(true);
  });

  it.each([{ signals: [] }, { signals: [sibling] }])("is monotone over share and quality with sibling pool $signals", ({ signals }) => {
    for (const q of [90, 75, 70, 65, 25]) {
      let previous = Infinity;
      for (let step = 0; step <= 1000; step++) {
        const score = resolve([authority(q, step / 1000)], signals).finalScore;
        expect(score).toBeLessThanOrEqual(previous + 1e-10);
        previous = score;
      }
    }
    for (const share of [0, 0.0999, 0.1, 0.5, 1]) {
      let previous = Infinity;
      for (let q = 90; q >= 25; q--) {
        const score = resolve([authority(q, share)], signals).finalScore;
        expect(score).toBeLessThanOrEqual(previous + 1e-10);
        previous = score;
      }
    }
  });

  it.each([{ signals: [] }, { signals: [sibling] }])("is globally equivalent at 100% including siblings $signals", ({ signals }) => {
    const global = resolveV9ScopedRisk(scoreV9WithControlReplaced(pillars, 60, 1, policy, included), signals);
    expect(resolve([authority(60, 1)], signals).finalScore).toBe(global.finalScore);
  });

  it("omits dominated authority rows without diluting sibling deductions (CE1)", () => {
    const baseline = resolve([], [sibling]);
    for (const share of [0, 0.05, 0.0999, 0.1, 1]) {
      const result = resolve([authority(75, share)], [sibling]);
      expect(result.finalScore).toBe(baseline.finalScore);
      expect(result.adjustments).toEqual(baseline.adjustments);
    }
  });

  it("omits zero-share authority rows while retaining every positive modeled loss", () => {
    expect(resolve([authority(25, 0)]).adjustments).toHaveLength(0);
    const positive = resolve([authority(25, Number.EPSILON)]);
    expect(positive.adjustments).toHaveLength(1);
    expect(positive.adjustments[0]?.adjustmentPoints).toBeGreaterThan(0);
  });

  it("groups controls on one slice at worst quality and preserves split/merge invariance", () => {
    const one = resolve([authority(60, 0.12)]);
    const two = resolve([authority(60, 0.06, "a"), authority(60, 0.06, "b")]);
    expect(two.finalScore).toBeCloseTo(one.finalScore, 12);
    const duplicate = resolve([authority(70, 0.12), authority(60, 0.12)]);
    expect(duplicate.finalScore).toBe(one.finalScore);
    expect(duplicate.adjustments).toHaveLength(1);
  });

  it("remains monotone for multi-slice partitions", () => {
    let previous = Infinity;
    for (let step = 0; step <= 700; step++) {
      const result = resolve([authority(25, step / 1000, "a"), authority(60, 0.3, "b")], [sibling]);
      expect(result.finalScore).toBeLessThanOrEqual(previous + 1e-10);
      previous = result.finalScore;
    }
  });

  it("never raises raw or published scores across roundoff integer boundaries", () => {
    const values = { backing: 93.237, exit: 90, control: 90 };
    const initial = scoreV9WithControlReplaced(values, 90, 1, policy, included);
    const calculate = (share: number, free = false) => resolveV9LocalAuthorityRisk(initial, [], [
      authority(25, 0.6, "a"), authority(60, share, "b"),
      ...(free ? [authority(100, 0.001, "c")] : []),
    ], (q) => scoreV9WithControlReplaced(values, q, 1, policy, included));
    const baseline = calculate(0.4);
    expect(Math.round(baseline.finalScore)).toBe(57);
    for (const share of [0.4001, 0.4005, 0.401, 0.4011]) {
      const result = calculate(share);
      expect(result.finalScore).toBeLessThanOrEqual(baseline.finalScore);
      expect(Math.round(result.finalScore)).toBeLessThanOrEqual(57);
      expect(result.adjustments[1]?.exposureShare).toBe(share);
    }
    expect(calculate(0.4, true).finalScore).toBe(baseline.finalScore);
  });

  it("never dilutes an adverse slice when adding real overlap, and emits a diagnostic", () => {
    const original = resolve([authority(25, 1, "a")]);
    const overlap = resolve([authority(25, 1, "a"), authority(60, 0.5, "b")]);
    expect(overlap.finalScore).toBe(original.finalScore);
    expect(overlap.adjustments.every((row) => row.reason.includes("overlapping authority slices"))).toBe(true);
    for (let step = 0; step <= 100; step++) {
      const before = resolve([authority(60, 0.8, "b")]).finalScore;
      expect(resolve([authority(60, 0.8, "b"), authority(25, step / 100, "a")]).finalScore).toBeLessThanOrEqual(before);
    }
  });

  it("uses priced-unknown Control rather than coercing null to zero", () => {
    const unknown = makeV9ProductionScoreInput({ pillars: {
      backing: pillar(90), exit: pillar(90),
      control: pillar(null, { aggregationDisposition: "unavailable", deploymentAuthorities: [authority(50, 1)] }),
    } });
    const actual = scoreV9EvaluatedAsset(unknown, policy);
    const global = scoreV9EvaluatedAsset(makeV9ProductionScoreInput({ pillars: {
      backing: pillar(90), exit: pillar(90), control: pillar(50),
    } }), policy);
    expect(actual.deploymentAdjustedScore).toBe(global.deploymentAdjustedScore);
    expect(actual.deploymentAdjustedScore).toBeGreaterThan(50);
  });

  it("excludes all caps and premium from counterfactuals and reuses injected aggregation and peg", () => {
    const local = authority(50, 0.5);
    const ordinary = makeV9ProductionScoreInput({ pillars: {
      backing: pillar(90), exit: pillar(90), control: pillar(90, { deploymentAuthorities: [local] }),
    }, peg: { applicable: true, score: 20, activeDepegBps: null, reasons: [] } });
    const baseline = scoreV9EvaluatedAsset(ordinary, policy);
    const capped = scoreV9EvaluatedAsset({ ...ordinary, trackRecordMonths: 0,
      parent: { required: true, score: 20, propagatedReasons: [] },
      peg: { ...ordinary.peg, activeDepegBps: 1000 },
      identity: { ...ordinary.identity, asOfSec: 1792689552 },
      realizedHolderLossEvents: [{
        incidentId: "loss", assetId: ordinary.assetId, scope: { kind: "holder-exit" },
        occurredAt: "2026-10-22", realizedHolderLossPct: 20, finding: "Measured loss.",
        primarySources: [{ label: "Holder loss", url: "https://example.com/loss", publishedAt: "2026-10-22" }],
      }],
    }, policy);
    expect(capped.deploymentAdjustments).toEqual(baseline.deploymentAdjustments);
    expect(capped.finalScore).toBeLessThanOrEqual(20);
    const premium = policy.policy.semantic.formula.assetPremiums[0]!;
    const adjusted = applyV9AssetPremium({ ...baseline, assetId: premium.assetId }, premium, policy);
    expect(adjusted.deploymentAdjustments).toEqual(baseline.deploymentAdjustments);
    const strategy = (...args: Parameters<typeof aggregateV9SmoothBoundedHeadroom>) => {
      const result = aggregateV9SmoothBoundedHeadroom(...args);
      return result === null ? null : { ...result, score: result.score / 2 };
    };
    expect(scoreV9WithControlReplaced(pillars, 60, 0.5, policy, included, strategy)).toBe(
      scoreV9WithControlReplaced(pillars, 60, 1, policy, included) / 4);
    expect(scoreV9WithControlReplaced(pillars, 90, 1, policy, included)).toBe(base);
  });

  it("removes authority structural signals from the resolver so one path pays once", () => {
    const signal = makeV9Signal({ kind: "centralized-mint", exposedScore: 50, materialSharePct: 20 });
    const input = makeV9ProductionScoreInput({ pillars: {
      backing: pillar(90), exit: pillar(90), control: pillar(90, {
        structuralSignals: [signal], deploymentAuthorities: [{ ...authority(50, 0.2), sourceSignals: [signal], sourceSignalIndices: [0] }],
      }),
    } });
    const trace = scoreV9EvaluatedAsset(input, policy);
    expect(trace.deploymentAdjustments).toHaveLength(1);
    expect(trace.deploymentAdjustments[0]?.signalKey).toMatch(/^local-authority:/);
    expect(trace.deploymentAdjustments[0]?.adjustmentPoints).toBeGreaterThan(0);
    expect(scoreV9EvaluatedAsset(JSON.parse(JSON.stringify(input)), policy)).toEqual(trace);
  });
  it("keeps a bridge incident in infrastructure even when its event identity matches local authority", () => {
    const signal = makeV9Signal({ kind: "active-control-incident", exposedScore: 25, materialSharePct: 20 });
    const bridgeIncident = { ...signal };
    const input = makeV9ProductionScoreInput({ pillars: {
      backing: pillar(90), exit: pillar(90), control: pillar(90, {
        structuralSignals: [signal, bridgeIncident],
        deploymentAuthorities: [{ ...authority(25, 0.2), sourceSignals: [signal], sourceSignalIndices: [0] }],
      }),
    } });
    const trace = scoreV9EvaluatedAsset(input, policy);
    expect(trace.deploymentAdjustments).toHaveLength(2);
    expect(trace.deploymentAdjustments[0]?.signalKey).toMatch(/^signal:active-control-incident:/);
    expect(trace.deploymentAdjustments[0]?.exposedScore).toBe(25);
    expect(trace.deploymentAdjustments[1]?.signalKey).toMatch(/^local-authority:/);
    expect(scoreV9EvaluatedAsset(JSON.parse(JSON.stringify(input)), policy)).toEqual(trace);
  });

  it("pins infrastructure allocation independently of local-authority exposure", () => {
    const signals = [
      { ...sibling, exposureKey: "chain:monad", exposureShare: 0.53 },
      { ...sibling, signalKey: "chain:linea", exposureKey: "chain:linea", exposureShare: 0.7 },
      { ...sibling, signalKey: "critical:shared", exposureKey: "critical:shared", exposureShare: 1 },
    ];
    const baseline = resolve([], signals);
    const result = resolve([authority(60, 0.2884)], signals);
    expect(result.adjustments.slice(0, 3)).toEqual(baseline.adjustments);
    expect(result.adjustments.find((row) => row.exposureKey === "chain:monad")?.exposureShare).toBeCloseTo(0.53 / 2.23, 12);
  });
});
