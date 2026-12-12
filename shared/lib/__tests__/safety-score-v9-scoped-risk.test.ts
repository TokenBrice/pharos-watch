import { describe, expect, it } from "vitest";
import { effectiveV9ControllerKeys, isV9DeploymentControllerAlreadyPriced, isV9SharedControllerSignalAlreadyPriced, resolveV9ScopedRisk, type V9ScopedRiskSignal } from "../safety-score-v9/scoped-risk";
import { bridgeControl, bridgeSupplyRow } from "./safety-score-v9-facts.test-support";
import { makeDeploymentControl } from "./safety-score-v9-fixtures.test-support";
import { compileNativeV3FactSet, coreFixture, evaluateV9FactSet, type V9AssetFactsV2 } from "./safety-score-v9-facts.fixture-support";
import type { V9StructuralSignal } from "../../types/safety-score-v9";
import { projectSafetyScoreV9Card } from "../safety-score-v9/public";
import { SafetyScoreV9CurrentCardSchema } from "../../types/safety-score-v9-public";
import { resolveV9LocalAuthorityRisk, scoreV9WithControlReplaced, type V9DeploymentAuthority } from "../safety-score-v9/formula";
import { resolveV9PublicWitnessTexts } from "../../types/safety-score-v9-public-witness-texts";
import { aggregateV9SmoothBoundedHeadroom } from "../safety-score-v9/aggregation";
import { V9_CANDIDATE_POLICY_V1 as policy } from "../safety-score-v9/policy";
import { scoreV9EvaluatedAsset } from "../safety-score-v9/score";
import { makeV9PremiumInput, makeV9Pillar as pillar, makeV9ProductionScoreInput, makeV9Signal } from "./safety-score-v9-score.test-support";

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

function localFixture(assetId = "alpha") {
  const input = coreFixture();
  const asset = input.assets[0]! as unknown as V9AssetFactsV2;
  asset.assetId = assetId;
  input.activeAssetIds = [assetId, "beta", "gamma"];
  asset.dependencies.edges = asset.dependencies.edges.filter((edge) => edge.pathKind !== "serial-dependency");
  Object.assign(asset.supply, { selectedRouteSupplyShare: 0.2, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0 });
  const root = asset.controls.find((control) => control.controlKey === "control:admin")!;
  const run = () => evaluateV9FactSet(compileNativeV3FactSet(input), policy).assets.find((a) => a.assetId === assetId)!;
  return { input, asset, root, run };
}

function publicCard(result: ReturnType<typeof evaluateV9FactSet>["assets"][number]) {
  const { card } = projectSafetyScoreV9Card({ ...result, policy, display: {
    exitHolderEligibility: Object.fromEntries(result.exit.routes.map((route) => [route.routeKey, "any-holder" as const])),
  } });
  return SafetyScoreV9CurrentCardSchema.parse(card);
}

describe("Safety Score v9 scoped risk", () => {
  it("does not restore a common-mode controller charge for an already-priced exact root", () => {
    const signal: V9StructuralSignal = {
      kind: "critical-dependency", severity: "high", reason: "Shared controller.",
      economicLossScope: "deployment", materialSharePct: 80,
      failureDomainKeys: ["upgrade-control:ethereum:0xroot"], evidence: [],
    };
    const priced = new Set(["ethereum:0xroot"]);
    const covered = (override: Partial<V9StructuralSignal>) =>
      isV9SharedControllerSignalAlreadyPriced({ ...signal, ...override }, [], priced);
    expect(covered({})).toBe(true);
    expect(covered({ failureDomainKeys: ["upgrade-control:ethereum:0xindependent"] })).toBe(false);
    expect(covered({ failureDomainKeys: ["chain:ethereum"] })).toBe(false);
    expect(covered({ kind: "active-control-incident" })).toBe(false);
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
    const covered = (control: typeof root, measured = false) =>
      isV9DeploymentControllerAlreadyPriced(effectiveV9ControllerKeys(control), priced, measured);
    expect(effectiveV9ControllerKeys(same)).toEqual(["controller:root"]);
    expect(covered(same)).toBe(true);
    expect(covered(independent)).toBe(false);
    expect(covered(same, true)).toBe(false);
    expect(isV9DeploymentControllerAlreadyPriced([], priced, false)).toBe(false);
  });

  it("prices a worse local power even under a root already priced globally", () => {
    const evaluate = (sliceController: string, assetId = "alpha", activeSliceIncident = false) => {
      const { asset, root, run } = localFixture(assetId);
      root.authority = { authorityKey: "controller:root", model: "multisig", threshold: { required: 2, total: 3 } };
      const slice = {
        ...root, controlKey: "control:slice", deploymentKey: "deployment:slice",
        scope: "deployment" as const, economicLossScope: "deployment" as const, materialSupplyShare: 0.2,
        authority: { authorityKey: sliceController, model: "eoa" as const, threshold: null },
        incidentState: activeSliceIncident ? "active" as const : "none" as const,
      };
      asset.controls.push(slice);
      asset.supply.selectedBridgeRoutes = [bridgeSupplyRow(slice.deploymentKey, 0.2)];
      return run();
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
    const { asset, root, run } = localFixture();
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
    asset.supply.selectedBridgeRoutes = [bridgeSupplyRow(local.deploymentKey, 0.2)];
    if (kind === "bridge") asset.economicControlReview.bridge = {
      status: root.status, routes: [{ controlKey: local.controlKey, tier: "external-lock-mint" }],
    };
    const result = run();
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
    const { asset, root, run } = localFixture();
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
      bridgeSupplyRow(root.deploymentKey, nativeShare), bridgeSupplyRow(bridge.deploymentKey, 1 - nativeShare),
    ];
    asset.supply.selectedRouteSupplyShare = 1;
    const result = run();
    expect(result.control.score).toBe(90);
    expect(result.control.components.every((component) => !component.binding)).toBe(true);
    expect(result.trace.finalScore).not.toBeNull();
    expect(publicCard(result).score).toBe(result.trace.finalScore);
  });

  it("prices a deployment failure as an average-holder adjustment", () => {
    const result = resolveV9ScopedRisk(80, [deployment()]);
    expect(result.finalScore).toBe(76);
    expect(result.adjustments).toMatchObject([
      { scoreBefore: 80, scoreAfter: 76, adjustmentPoints: 4, exposureShare: 0.1 },
    ]);
  });

  it.each(["global-claim", "access-only", "reserve-claim"] as const)(
    "keeps %s out of deployment losses", (economicLossScope) => {
      expect(resolveV9ScopedRisk(90, [deployment({ economicLossScope, exposureShare: 1 })]))
        .toMatchObject({ finalScore: 90, adjustments: [] });
    },
  );

  it("is idempotent for repeated references to one exposure event", () => {
    const signal = deployment({ signalKey: "control:xlayer" });
    const result = resolveV9ScopedRisk(80, [signal, deployment({ signalKey: "common-mode:xlayer" })]);
    expect(result.adjustments).toHaveLength(1);
    expect(result.adjustments[0]?.signalKey).toBe("common-mode:xlayer+control:xlayer");
    expect(result.finalScore).toBe(resolveV9ScopedRisk(80, [signal]).finalScore);
  });

  it("never lets a wider observation displace a worse loss on the same event", () => {
    const price = (exposedScore: number) => resolveV9ScopedRisk(100, [
      deployment({ exposedScore: 0 }),
      deployment({ exposureShare: 0.8, exposedScore }),
      deployment({ exposureKey: "other", exposureShare: 0.9, exposedScore: 50 }),
    ]);
    expect([price(89).finalScore, price(87).finalScore]).toEqual([45, 45]);
    const rows = price(87).adjustments.filter((row) => row.exposureKey === "deployment:xlayer");
    expect(new Set(rows.map((row) => row.signalKey)).size).toBe(2);
  });

  it("preserves a Linea bridge charge when another asset activates the very same chain holdings", () => {
    const { input, asset, run } = localFixture();
    const bridge = bridgeControl(asset, "linea", 0.8, "protocol:shared");
    bridge.economicLossScope = "deployment";
    bridge.claimImpairment = "unbounded";
    bridge.capSemantics = { kind: "unbounded", bound: null };
    bridge.deploymentKey = "linea:bridge";
    asset.controls.push(bridge);
    asset.economicControlReview.bridge = { status: bridge.status, routes: [
      { controlKey: bridge.controlKey, tier: "external-lock-mint" },
    ] };
    const domain = { kind: "chain" as const, key: "linea" };
    asset.supply.failureDomains = [domain];
    asset.supply.selectedBridgeRoutes = [bridgeSupplyRow(bridge.deploymentKey, 0.8),
      { ...bridgeSupplyRow("ethereum:native", 0.2), reviewedRouteKind: "native" }];
    asset.supply.chainDistribution!.chains = [
      { chainId: "linea", supplyUsd: 8_000_000, supplyShare: 0.8 },
      { chainId: "ethereum", supplyUsd: 2_000_000, supplyShare: 0.2 },
    ];
    asset.supply.selectedRouteSupplyShare = 1;
    const before = run();
    input.assets[1]!.supply.failureDomains = [domain];
    const after = run();
    expect(after.trace.deploymentAdjustments).toMatchObject([
      { exposureShare: 0.8, exposedScore: 45 },
      { nominalExposureShare: 0.8, exposureShare: 0, exposedScore: 64, allocation: { method: "holding-partition" } },
    ]);
    for (const key of ["preCapScore", "finalScore", "inheritableScore"] as const) {
      expect(after.trace[key]).toBe(before.trace[key]);
    }
    const risk = publicCard(after).scoreTrace.deploymentRisk;
    expect(after.trace.deploymentAdjustments.map((row) => row.allocation?.measuredExposureShare)).toEqual([0.8, 0.8]);
    expect(risk.adjustments.some((row) => "allocation" in row)).toBe(false);
    expect(risk.adjustments.reduce((sum, row) => sum + row.adjustmentPoints, 0)).toBe(risk.totalAdjustmentPoints);
  });

  it("charges the unmatched bridge pool once across shared domains and attributes only the measured loss", () => {
    const evaluate = (share: number, domains: number) => {
      const { input, asset, run } = localFixture();
      const bridge = bridgeControl(asset, "target", share, "first");
      bridge.economicLossScope = "deployment";
      bridge.failureDomains.push({ kind: "bridge-route", key: "second" });
      asset.controls.push(bridge);
      asset.economicControlReview.bridge = { status: bridge.status, routes: [
        { controlKey: bridge.controlKey, tier: "canonical-rollup-bridge" },
      ] };
      input.assets[1]!.supply.failureDomains = bridge.failureDomains.slice(0, domains);
      asset.supply.selectedBridgeRoutes = [
        bridgeSupplyRow(bridge.deploymentKey, share),
        { ...bridgeSupplyRow("ethereum:native", 0.6), reviewedRouteKind: "native" },
      ];
      asset.supply.selectedRouteSupplyShare = 0.6 + share;
      asset.supply.unknownRouteSupplyShare = 0.4 - share;
      return run();
    };
    const one = evaluate(0.2, 1), both = evaluate(0.2, 2), measured = evaluate(0.4, 2);
    expect([one, both, measured].map((result) => result.trace.finalScore)).toEqual([72, 72, 72]);
    expect(both.trace.preCapScore).toBe(measured.trace.preCapScore);
    expect(both.trace.deploymentAdjustments).toMatchObject([
      { exposureShare: 0.4, allocation: { basis: "mixed", measuredLossShare: 0.2, boundedLossShare: 0.2 } },
      { exposureShare: 0 },
    ]);
    const trace = resolveV9PublicWitnessTexts(publicCard(both)).scoreTrace;
    expect(trace.deploymentRisk.adjustments[0]!.reason).toMatch(/20% measured.*20% bounded.*40% at full overlap/);
    expect(trace.adverseAttribution.items.filter((item) => item.path.startsWith("structural:critical-dependency:"))
      .map((item) => item.message)).toEqual([expect.stringMatching(/20% measured.*40% upper bound/)]);
  });

  it("keeps distinct measured holdings when the same residual pool has already been charged", () => {
    const signals = ["a", "b"].map((key) => deployment({
      signalKey: key, riskEventKey: key, exposureShare: 0.4, holdingSlices: [{ key, share: 0.2 }],
    }));
    const result = resolveV9ScopedRisk(90, signals);
    expect(result.finalScore).toBeCloseTo(60);
    expect(result.adjustments[1]).toMatchObject({
      exposureShare: 0.2, allocation: { measuredLossShare: 0.2, boundedLossShare: 0 },
    });
    expect(resolveV9ScopedRisk(90, [...signals].reverse())).toEqual(result);
  });

  it("charges intersecting measured sets once and is invariant to splitting, duplication and order", () => {
    const a = { key: "a", share: 0.2 }, b = { key: "b", share: 0.4 }, c = { key: "c", share: 0.3 };
    const event = (key: string, exposedScore: number, ...holdingSlices: typeof a[]) => deployment({
      signalKey: key, exposureKey: key, riskEventKey: "provider", failureDomainKeys: ["bridge:shared"],
      exposureShare: holdingSlices.reduce((sum, row) => sum + row.share, 0), exposedScore, holdingSlices,
    });
    const ab = event("ab", 40, a, b), bc = event("bc", 70, b, c);
    const result = resolveV9ScopedRisk(90, [bc, ab]);
    expect(result.finalScore).toBe(54);
    expect(result.fullOverlapScore).toBeCloseTo(54, 12);
    expect(result.adjustments.map((row) => row.exposureShare)).toEqual([ab.exposureShare, c.share]);
    expect(resolveV9ScopedRisk(90, [ab, bc, ab])).toEqual(result);
    expect(resolveV9ScopedRisk(90, [event("a", 40, a), event("b", 40, b), bc]).finalScore).toBe(result.finalScore);
    expect(resolveV9ScopedRisk(90, [event("c", 70, c), ab]).finalScore).toBe(result.finalScore);
    a.share = 0.02;
    b.share = 0.06;
    const merged = resolveV9ScopedRisk(80.3179, [event("ab", 45, b, a)]);
    expect(resolveV9ScopedRisk(80.3179, [event("a", 45, a), event("b", 45, b)]).finalScore).toBe(merged.finalScore);
  });

  it("charges the deeper loss on a nested slice and the wider loss only on its remainder", () => {
    const wide = deployment({ signalKey: "wide", riskEventKey: "wide", exposedScore: 50, exposureShare: 0.9 });
    const deep = deployment({ signalKey: "deep", riskEventKey: "deep", exposedScore: 0, exposureShare: 0.01 });
    const result = resolveV9ScopedRisk(100, [wide, deep]);
    expect(result.adjustments).toMatchObject([
      { signalKey: "deep", exposureShare: 0.01, adjustmentPoints: 1 },
      { signalKey: "wide", nominalExposureShare: 0.9, exposureShare: 0.89, adjustmentPoints: 44.5 },
    ]);
    expect(result.finalScore).toBe(54.5);
    expect(result.fullOverlapScore).toBe(result.finalScore);
  });

  it("bounds unproved overlap without turning the extra charge into measured adversity", () => {
    const bridge = makeV9Signal({ exposureKey: "bridge", materialSharePct: 80, exposedScore: 45, reason: "Bridge" });
    const chain = makeV9Signal({ exposureKey: "chain", materialSharePct: 80, reason: "Chain" });
    const score = (...signals: V9StructuralSignal[]) => scoreV9EvaluatedAsset(makeV9ProductionScoreInput({
      pillars: { backing: pillar(60), exit: pillar(60), control: pillar(60) }, dependencyStructuralSignals: signals,
    }), policy);
    const before = score(bridge);
    expect(before).toMatchObject({ preCapScore: 48, finalScore: 48, finalGrade: "D", inheritableScore: 48 });
    let previous = before;
    for (const exposedScore of [64, 59, 45, 35]) {
      const next = score({ ...chain, exposedScore }, bridge);
      for (const key of ["preCapScore", "finalScore", "inheritableScore"] as const) {
        expect(next[key]!).toBeLessThanOrEqual(previous[key]!);
      }
      if (exposedScore === 59) {
        expect(next.preCapScore).toBe(47.8);
        expect(next.adverseAttribution.map((item) => item.message)).toEqual(["Bridge"]);
        expect(next.deploymentAdjustments[1]).toMatchObject({ nominalExposureShare: 0.8, adjustmentPoints: 0.2,
          allocation: { basis: "bounded-uncertainty", method: "worst-loss-first", fullOverlapShare: 0 } });
      }
      previous = next;
    }
  });

  it("retains unknown deployment materiality as unresolved instead of assuming whole-asset loss", () => {
    const signal = deployment({ exposureShare: null });
    const result = resolveV9ScopedRisk(80, [signal]);
    expect(result.finalScore).toBe(80);
    expect(result.unresolvedDeploymentSignals).toEqual([signal]);
  });

  it("is monotonic in base quality, local quality, and lower exposure", () => {
    for (const [base, signal] of [[81, {}], [80, { exposedScore: 41 }], [80, { exposureShare: 0.09 }]] as const) {
      expect(resolveV9ScopedRisk(base, [deployment(signal)]).finalScore).toBeGreaterThanOrEqual(76);
    }
  });

  it("breaks equal-loss ties deterministically and keeps a full-overlap control", () => {
    const signals = ["a", "b"].map((exposureKey) => deployment({ exposureKey, exposureShare: 0.6, exposedScore: 50 }));
    const lower = resolveV9ScopedRisk(60, signals);
    expect(resolveV9ScopedRisk(60, [...signals].reverse())).toEqual(lower);
    expect(lower.adjustments.map((row) => [row.exposureKey, row.exposureShare])).toEqual([["a", 0.6], ["b", 0.4]]);
    expect(lower.fullOverlapScore).toBe(54);
    expect(lower.finalScore).toBe(50);
    expect(resolveV9ScopedRisk(70, signals).finalScore).toBe(50);
  });

  it("rejects invalid shares and missing failure domains independently", () => {
    for (const exposureShare of [NaN, Infinity, -0.01, 1.01]) {
      expect(() => resolveV9ScopedRisk(80, [deployment({ exposureShare })])).toThrow(/exposure share/);
    }
    expect(() => resolveV9ScopedRisk(80, [deployment({ failureDomainKeys: [] })])).toThrow(/failure domain/);
    const row = { key: "a", share: 0.1 };
    expect(() => resolveV9ScopedRisk(80, [deployment({ holdingSlices: [row, row] })])).toThrow(/holding slice/);
    expect(() => resolveV9ScopedRisk(80, [deployment({ exposureShare: 0.09, holdingSlices: [row] })])).toThrow(/exceed exposure/);
    const separate = ["a", "b"].map((key) => deployment({
      signalKey: key, exposureKey: key, exposureShare: 0.6, holdingSlices: [{ key, share: 0.6 }],
    }));
    expect(() => resolveV9ScopedRisk(80, separate)).toThrow(/partition exceeds supply/);
  });

  it("does not penalize zero exposure or reward quality above the base", () => {
    for (const signal of [deployment({ exposureShare: 0 }), deployment({ exposedScore: 90 })]) {
      const result = resolveV9ScopedRisk(80, [signal]);
      expect(result.finalScore).toBe(80);
      expect(result.adjustments.map((adjustment) => adjustment.adjustmentPoints)).toEqual([0]);
    }
  });

  it("fills remaining supply in order of loss per unit, preserving nominal weights", () => {
    const result = resolveV9ScopedRisk(100, [
      deployment({ signalKey: "a-deep", riskEventKey: "deep", exposureShare: 0.4, exposedScore: 0 }),
      deployment({ signalKey: "a-wide", riskEventKey: "wide", exposureShare: 0.8, exposedScore: 90 }),
      deployment({
        signalKey: "b", exposureKey: "deployment:b", riskEventKey: "other",
        exposureShare: 0.8, exposedScore: 50,
      }),
    ]);
    expect(result.finalScore).toBe(30);
    expect(result.fullOverlapScore).toBe(40);
    expect(result.adjustments).toMatchObject([
      { signalKey: "a-deep", exposureShare: 0.4, adjustmentPoints: 40 },
      { signalKey: "b", nominalExposureShare: 0.8, exposureShare: 0.6, adjustmentPoints: 30 },
      { signalKey: "a-wide", nominalExposureShare: 0.8, exposureShare: 0, adjustmentPoints: 0 },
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
    const premium = makeV9PremiumInput(80, 80, 80);
    premium.pillars.control.deploymentAuthorities = [local];
    const adjusted = scoreV9EvaluatedAsset(premium, policy);
    expect(adjusted.scoreAdjustments).toHaveLength(1);
    expect(adjusted.deploymentAdjustments).toEqual(
      scoreV9EvaluatedAsset({ ...premium, marketRank: 2 }, policy).deploymentAdjustments,
    );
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
    expect(result.adjustments.find((row) => row.exposureKey === "chain:monad")?.exposureShare).toBeCloseTo(0.3, 12);
  });
});
