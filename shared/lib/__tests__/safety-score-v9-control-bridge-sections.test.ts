import { describe, expect, it } from "vitest";
import type { V9DeploymentControlFactV2 } from "../../types/safety-score-v9-facts";
import { evaluateV9EconomicControl } from "../safety-score-v9/control";
import { resolveV9ScopedRisk } from "../safety-score-v9/scoped-risk";
import { provenNullShareDeploymentBound, evaluateV9SubthresholdUnresolvedBridgeJoins } from "../safety-score-v9/control-bridge-join";
import { V9_CANDIDATE_POLICY_V1, loadV9MethodologyPolicy, unknownQuality } from "../safety-score-v9/policy";
import {
  boundedUnknown,
  makeEconomicControlArgs as args,
  makeEconomicControlFacts as baseFacts,
  makeDeploymentControl as control,
  makeSupplyPartition,
  missing,
  notApplicable,
  requiredKnown,
  makeReviewedMintInput,
  noBridgeReview as noBridge,
} from "./safety-score-v9-fixtures.test-support";
import type { V9BridgeControlReview, V9EconomicControlAssetFacts, V9MintMechanismReview } from "../safety-score-v9/control-primitives";
import {
  isV9BridgeRouteComponentFor,
  isV9DeploymentControlComponentKey,
  v9BridgeMintComponentKey,
  v9BridgeMintControlKey,
  v9BridgeRouteComponentKey,
  v9BridgeRouteDeploymentKey,
  v9ControlChainLabel,
  v9DeploymentMintComponentKey,
} from "../safety-score-v9/control-component-keys";

const MATERIAL_SHARE_THRESHOLD = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.deploymentMaterialSharePct / 100;

function bridgeControl(
  controlKey: string,
  overrides: Partial<V9DeploymentControlFactV2> = {},
): V9DeploymentControlFactV2 {
  return control(controlKey, "bridge", {
    scope: "deployment",
    economicLossScope: "deployment",
    ...overrides,
  });
}

/**
 * One reviewed, known bridge route under a bounded ("bounded-unknown") bridge
 * review, with the supply the compiler could not attribute expressed as
 * `unknownRouteSupplyShare` / `unreviewedRouteSupplyShare`.
 */
function boundedReviewResult(
  unattributedShare: number | null,
  options: { selectSupplyRow?: boolean; supplyKnown?: boolean } = {},
) {
  const selectSupplyRow = options.selectSupplyRow ?? true;
  const supplyKnown = options.supplyKnown ?? true;
  const reviewedShare = unattributedShare === null ? 1 : 1 - unattributedShare;
  const reviewed = bridgeControl("bridge:reviewed", {
    deploymentKey: "ethereum:0xreviewed",
    materialSupplyShare: reviewedShare,
  });
  return evaluateV9EconomicControl(
    args({
      facts: {
        ...baseFacts([reviewed]),
        supply: makeSupplyPartition({
          status: supplyKnown ? requiredKnown("supply") : boundedUnknown("supply"),
          routes: selectSupplyRow
            ? [
                {
                  deploymentRouteKey: reviewed.deploymentKey,
                  supplyShare: reviewedShare,
                  reviewState: "selected-reviewed",
                  reviewedRouteKind: "controlled",
                },
              ]
            : [],
          selectedRouteSupplyShare: reviewedShare,
          unknownRouteSupplyShare: unattributedShare,
          unreviewedRouteSupplyShare: unattributedShare === null ? null : 0,
        }),
      },
      bridge: {
        status: boundedUnknown("bridge"),
        routes: [{ controlKey: reviewed.controlKey, tier: "issuer-native-burn-mint" }],
      },
    }),
  );
}

const REVIEWED_COMPONENT_KEY = "bridge:ethereum:0xreviewed:bridge:reviewed";

describe("Safety Score v9 control bridge sections", () => {
  it("does not invent bridge risk from retained unmatched dust after native-census admission", () => {
    const share = V9_CANDIDATE_POLICY_V1.policy.semantic.materiality.nativeInventoryUnmatchedDustShareMax;
    const supply = makeSupplyPartition({
      routes: [
        { deploymentRouteKey: "ethereum:0xnative", supplyShare: 1 - share,
          reviewState: "selected-reviewed", reviewedRouteKind: "native" },
        { deploymentRouteKey: "unmatched-chain:fixture-asset:tempo", supplyShare: share,
          reviewState: "unmatched" },
      ],
      selectedRouteSupplyShare: 1 - share,
      unreviewedRouteSupplyShare: 0,
      unknownRouteSupplyShare: share,
    });
    const before = structuredClone(supply);
    const facts = { ...baseFacts([]), supply };
    const admitted = evaluateV9EconomicControl(args({
      facts, bridge: { status: notApplicable("reviewed-native-census"), routes: [] },
    }));
    expect(admitted.components.filter((component) => component.componentKey.startsWith("bridge:"))).toEqual([
      expect.objectContaining({ componentKey: "bridge:native", score: V9_CANDIDATE_POLICY_V1.policy.semantic.control.bridgeTierQuality["single-chain-or-native"] }),
    ]);
    expect(admitted.reasons.map((reason) => reason.code)).not.toContain("missing-bridge-routes");
    const unadmitted = evaluateV9EconomicControl(args({
      facts, bridge: { status: missing("missing-native-census"), routes: [] },
    }));
    expect(unadmitted.components).toContainEqual(expect.objectContaining({ componentKey: "bridge:unverified" }));
    expect(supply).toEqual(before);
  });
  it("keeps a bounded bridge review's reviewed rows when the unattributed supply is immaterial", () => {
    const result = boundedReviewResult(0.02);

    expect(result.components.map((component) => component.componentKey)).toContain(REVIEWED_COMPONENT_KEY);
    expect(result.components.some((component) => component.componentKey === "bridge:unverified")).toBe(false);
    // The bounded review still carries its reason-coded ceiling.
    expect(result.reasons.map((reason) => reason.code)).toContain("runtime-bridge-materiality-unavailable");
  });

  it("fails closed when the unattributed supply of a bounded bridge review is material", () => {
    expect(MATERIAL_SHARE_THRESHOLD).toBeLessThanOrEqual(0.2);
    const result = boundedReviewResult(0.2);

    expect(result.components).toContainEqual(expect.objectContaining({ componentKey: "bridge:unverified" }));
    expect(result.components.map((component) => component.componentKey)).not.toContain(REVIEWED_COMPONENT_KEY);
    expect(result.reasons.map((reason) => reason.code)).toContain("runtime-bridge-materiality-unavailable");
  });

  it("fails closed when the unattributed supply share of a bounded bridge review is unavailable", () => {
    const result = boundedReviewResult(null);

    expect(result.components).toContainEqual(expect.objectContaining({ componentKey: "bridge:unverified" }));
    expect(result.components.map((component) => component.componentKey)).not.toContain(REVIEWED_COMPONENT_KEY);
    expect(result.reasons.map((reason) => reason.code)).toContain("runtime-bridge-materiality-unavailable");
  });

  it("fails closed when no supply partition produced bridge shares at all", () => {
    // A null share means no supply partition exists for the asset, never that the
    // partition ran and found no bridge route. It must not be read as a zero.
    const result = boundedReviewResult(null, { selectSupplyRow: false });

    expect(result.components).toContainEqual(expect.objectContaining({ componentKey: "bridge:unverified" }));
    expect(result.components.map((component) => component.componentKey)).not.toContain(REVIEWED_COMPONENT_KEY);
  });

  it("keeps a missing bridge observation on the unverified fallback", () => {
    const result = evaluateV9EconomicControl(
      args({
        bridge: { status: missing("bridge"), routes: [] },
      }),
    );

    expect(result.components).toContainEqual(expect.objectContaining({ componentKey: "bridge:unverified" }));
    expect(result.reasons.map((reason) => reason.code)).toContain("missing-bridge-routes");
  });

  it("bounds a null-share deployment on an ambiguous chain by the unsplit chain row", () => {
    const control = bridgeControl("bridge:xlayer", {
      deploymentKey: "xlayer:0x74b7f16337b8972027f6196a17a631ac6de26d22",
    });
    const factsWithAmbiguousRow = (ambiguousShare: number) => ({
      ...baseFacts([control]),
      supply: makeSupplyPartition({
        routes: [
          {
            deploymentRouteKey: "ethereum:0xnative",
            supplyShare: 1 - ambiguousShare,
            reviewState: "selected-reviewed",
            reviewedRouteKind: "native",
          },
          {
            deploymentRouteKey: "ambiguous-chain:fixture-asset:xlayer",
            supplyShare: ambiguousShare,
            reviewState: "unmatched",
          },
        ],
      }),
    });
    const materialityPath = `control:${control.controlKey}:materiality`;

    const immaterialFacts = factsWithAmbiguousRow(0.0002);
    expect(provenNullShareDeploymentBound(immaterialFacts, control)).toBeCloseTo(0.0002, 12);
    expect(
      evaluateV9EconomicControl(args({ facts: immaterialFacts })).reasons.map((reason) => reason.path),
    ).not.toContain(materialityPath);

    // The unsplit chain row is an upper bound, not a zero: a material row keeps
    // the null-share deployment fail-closed.
    const materialFacts = factsWithAmbiguousRow(0.2);
    expect(provenNullShareDeploymentBound(materialFacts, control)).toBeCloseTo(0.2, 12);
    expect(evaluateV9EconomicControl(args({ facts: materialFacts })).reasons).toContainEqual(
      expect.objectContaining({ code: "runtime-bridge-materiality-unavailable", path: materialityPath }),
    );
  });

  it("proves a null-share bridge deployment immaterial from a <10% census upper bound without publishing it as a share", () => {
    const deploymentKey = "base:0x1111111111111111111111111111111111111111";
    const control = bridgeControl("bridge:census-immaterial", {
      deploymentKey, materialSupplyShare: null, failureDomains: [{ kind: "bridge-route", key: deploymentKey }],
    });
    const makeFacts = (boundShare: number, supplyStatus = requiredKnown("supply")) => ({
      ...baseFacts([control]),
      supply: makeSupplyPartition({
        status: supplyStatus,
        routes: [
          { deploymentRouteKey: "ethereum:0xnative", supplyShare: 1 - boundShare - 0.01, reviewState: "selected-reviewed", reviewedRouteKind: "native" },
          { deploymentRouteKey: deploymentKey, supplyShare: boundShare, reviewState: "selected-reviewed", reviewedRouteKind: "controlled", evidenceKind: "upper-bound" },
          { deploymentRouteKey: "ambiguous-chain:fixture-asset:base", supplyShare: 0.01, reviewState: "unmatched" },
        ],
      }),
    });
    const evalCtrl = (facts: ReturnType<typeof makeFacts>, status = requiredKnown("bridge")) =>
      evaluateV9EconomicControl(args({ facts, bridge: { status, routes: [{ controlKey: control.controlKey, tier: "external-lock-mint" }] } }));

    const subFacts = makeFacts(0.05);
    expect(provenNullShareDeploymentBound(subFacts, control)).toBeCloseTo(0.05, 12);
    const sub = evalCtrl(subFacts, boundedUnknown("bridge"));
    expect(sub.reasons.map((r) => r.code)).not.toContain("runtime-bridge-materiality-unavailable");
    expect(sub.components.find((c) => c.controlKeys.includes(control.controlKey))?.binding).toBe(false);
    expect(sub.failureDomains.some((d) => d.key === deploymentKey)).toBe(false);
    expect(sub.structuralFailures).toContainEqual(expect.objectContaining({ kind: "peripheral-bridge", binding: false, materialSharePct: null }));
    expect(sub.controlFacts?.find((c) => c.controlKey === control.controlKey)?.materialSupplyShare).toBeNull();

    const at = evalCtrl(makeFacts(MATERIAL_SHARE_THRESHOLD));
    expect(at.reasons.map((r) => r.code)).toContain("runtime-bridge-materiality-unavailable");
    expect(at.components.find((c) => c.controlKeys.includes(control.controlKey))?.binding).toBe(true);
    expect(at.structuralFailures).toContainEqual(expect.objectContaining({ kind: "material-bridge", binding: true, materialSharePct: null }));

    const staleFacts = makeFacts(0.05, boundedUnknown("supply"));
    expect(provenNullShareDeploymentBound(staleFacts, control)).toBeNull();
    const stale = evalCtrl(staleFacts);
    expect(stale.reasons.map((r) => r.code)).toContain("runtime-bridge-materiality-unavailable");
    expect(stale.components.find((c) => c.controlKeys.includes(control.controlKey))?.binding).toBe(true);
  });

  it("caps lapsed bridge", () => {
    const c = bridgeControl("b:r", { deploymentKey: "b:1", materialSupplyShare: 0.05 }), f = (b: ReturnType<typeof args>["bridge"], facts = baseFacts()) => evaluateV9EconomicControl(args({ facts, bridge: b }));
    const u = (l?: true) => f({ status: missing("bridge"), ...(l ? { lapsedReview: l } : {}), routes: [] }).components.find((k) => k.kind === "bridge")?.score, r = f({ status: requiredKnown("bridge"), routes: [{ controlKey: "b:r", tier: "opaque-or-unknown", lapsedReview: true }] }, baseFacts([c]));
    const inc = (s: number) => { const x = f({ status: boundedUnknown("bridge"), lapsedReview: true, routes: [] }, baseFacts([bridgeControl("b:i", { deploymentKey: "k:1", materialSupplyShare: s, incidentState: "active", status: boundedUnknown("control") })])); return [x.score, x.components.find((k) => k.controlKeys[0] === "b:i")?.binding]; };
    const sl = (k: string, exposureShare: number) => ({ signalKey: k, exposureKey: k, riskEventKey: k, failureDomainKeys: [k], economicLossScope: "deployment" as const, exposureShare, exposedScore: 45, reason: k }), add = resolveV9ScopedRisk(60, [sl("b1", 0.2), sl("l:b2", 0.12)]);
    expect([u(), u(true), r.components.find((x) => x.kind === "bridge")?.score, r.reasons.some((x) => x.code === "selected-bridge-route-unresolved"), ...inc(0.2), ...inc(0.05), add.adjustments.length, +add.finalScore.toFixed(2)]).toEqual([60, 45, 45, true, 25, true, 45, false, 2, 55.2]);
  });
});

const P = V9_CANDIDATE_POLICY_V1;
const SEMANTIC_POLICY = P.policy.semantic;
const MAT = SEMANTIC_POLICY.materiality;
const DEP_THRESHOLD = MAT.deploymentMaterialSharePct / 100;
const UNRES_THRESHOLD = MAT.unresolvedDeploymentFullCeilingSharePct / 100;

const evaluate = (overrides: Parameters<typeof args>[0] = {}) => evaluateV9EconomicControl(args(overrides));
const boundedMint = (controlKey = "mint:primary"): V9MintMechanismReview => makeReviewedMintInput(controlKey);
const depBridge = (key: string, overrides: Partial<V9DeploymentControlFactV2> = {}) =>
  control(key, "bridge", { scope: "deployment", economicLossScope: "deployment", ...overrides });
const unknownPoolBridge = (controlKey: string, deploymentKey: string, materialSupplyShare: number | null, statusKey: string) =>
  depBridge(controlKey, {
    deploymentKey, capabilities: [], capSemantics: { kind: "unknown", bound: null }, claimImpairment: "unknown",
    authority: { authorityKey: `bridge-route:${deploymentKey}`, model: "unknown", threshold: null },
    materialSupplyShare, incidentState: "unknown", status: boundedUnknown(statusKey),
  });

const reviewedSupplyRoute = (
  deploymentRouteKey: string, supplyShare: number, supplyUsd: number,
  reviewedRouteKind: V9EconomicControlAssetFacts["supply"]["selectedBridgeRoutes"][number]["reviewedRouteKind"],
) => ({ deploymentRouteKey, supplyShare, supplyUsd, reviewState: "selected-reviewed" as const, reviewedRouteKind });
const unmatchedSupplyRoute = (deploymentRouteKey: string, supplyShare: number, supplyUsd: number) =>
  ({ deploymentRouteKey, supplyShare, supplyUsd, reviewState: "unmatched" as const });
const unresolvedSupplyRoute = (deploymentRouteKey: string, supplyShare: number, supplyUsd: number) =>
  ({ deploymentRouteKey, supplyShare, supplyUsd, reviewState: "selected-unresolved" as const });

const reviewedBridge = (routes: V9BridgeControlReview["routes"]): V9BridgeControlReview => ({ status: requiredKnown("bridge"), routes });
const reasonCodes = (r: ReturnType<typeof evaluate>) => r.reasons.map((x) => x.code);
const comp = (r: ReturnType<typeof evaluate>, kind: string) => r.components.find((c) => c.kind === kind);
const joinCheck = (
  economicFacts: V9EconomicControlAssetFacts,
  controls: readonly V9DeploymentControlFactV2[],
  routes: V9BridgeControlReview["routes"],
) => evaluateV9SubthresholdUnresolvedBridgeJoins(economicFacts, controls, routes, DEP_THRESHOLD, MAT.commonModeShareThreshold, UNRES_THRESHOLD);

type NullShareDeploymentScenario = {
  controlKey: string; deploymentKey: string; status: V9DeploymentControlFactV2["status"];
  gapShare: number | null; includeGapRow: boolean; reviewedBridge: boolean;
};

function nullShareDeploymentScenario(scenario: NullShareDeploymentScenario) {
  const { controlKey, deploymentKey, gapShare, includeGapRow, reviewedBridge: isReviewed, status } = scenario;
  const nullShareBridge = depBridge(controlKey, { deploymentKey, materialSupplyShare: null, status });
  const reviewedShare = gapShare === null ? null : 1 - gapShare;
  const selectedBridgeRoutes = reviewedShare === null ? [] : [
    reviewedSupplyRoute("ethereum:0xcanonical", reviewedShare, reviewedShare * 100, "native" as const),
    ...(includeGapRow ? [unmatchedSupplyRoute(deploymentKey, gapShare ?? 0, (gapShare ?? 0) * 100)] : []),
  ];
  return {
    nullShareBridge,
    result: evaluate({
      facts: {
        ...baseFacts([nullShareBridge]), controlStatus: requiredKnown("controls"),
        supply: makeSupplyPartition({
          routes: selectedBridgeRoutes,
          selectedRouteSupplyShare: reviewedShare, unknownRouteSupplyShare: gapShare, unreviewedRouteSupplyShare: gapShare === null ? null : 0,
        }),
      },
      ...(isReviewed ? { bridge: reviewedBridge([{ controlKey: nullShareBridge.controlKey, tier: "issuer-native-burn-mint" }]) } : {}),
    }),
  };
}

const NULL_SHARE_DEPLOYMENT_SCENARIOS = {
  subthreshold: { controlKey: "bridge:null-share-subthreshold", deploymentKey: "solana:gapdeployment", status: boundedUnknown("control.null-share-subthreshold"), gapShare: DEP_THRESHOLD - 0.001, includeGapRow: true, reviewedBridge: false },
  absent: { controlKey: "bridge:null-share-absent-row", deploymentKey: "solana:absentdeployment", status: boundedUnknown("control.null-share-absent-row"), gapShare: 0, includeGapRow: false, reviewedBridge: false },
  material: { controlKey: "bridge:null-share-material", deploymentKey: "solana:materialdeployment", status: boundedUnknown("control.null-share-material"), gapShare: DEP_THRESHOLD + 0.05, includeGapRow: true, reviewedBridge: false },
  noPartition: { controlKey: "bridge:null-share-no-partition", deploymentKey: "solana:unpartitioned", status: boundedUnknown("control.null-share-no-partition"), gapShare: null, includeGapRow: false, reviewedBridge: false },
  inventorySubthreshold: { controlKey: "bridge:inventory-null-share", deploymentKey: "solana:inventorygap", status: boundedUnknown("control.inventory-null-share"), gapShare: DEP_THRESHOLD - 0.001, includeGapRow: true, reviewedBridge: true },
  inventoryKnownSubthreshold: { controlKey: "bridge:inventory-known-null-share", deploymentKey: "solana:knowninventorygap", status: requiredKnown("control.inventory-known-null-share"), gapShare: DEP_THRESHOLD - 0.001, includeGapRow: true, reviewedBridge: true },
} satisfies Record<string, NullShareDeploymentScenario>;

type ChainLabelPoolOptions = { withPoolControl?: boolean; namedUnmatched?: { key: string; share: number; withControl?: boolean }[] };

function chainLabelPoolResult(assetId: string, poolShare: number | null, { withPoolControl = true, namedUnmatched = [] }: ChainLabelPoolOptions = {}) {
  const poolKey = `unmatched-chain-label-pool:${assetId}`;
  const namedShare = namedUnmatched.reduce((sum, row) => sum + row.share, 0);
  const reviewedShare = 1 - (poolShare ?? 0) - namedShare;
  const reviewedControl = depBridge("bridge:reviewed-route", { deploymentKey: "ethereum:0xreviewed", materialSupplyShare: reviewedShare, status: requiredKnown("control.reviewed-route") });
  const controls = [
    reviewedControl,
    ...(poolShare !== null && withPoolControl ? [unknownPoolBridge("bridge-supply:pool", poolKey, poolShare, "control.pool")] : []),
    ...namedUnmatched.filter((r) => r.withControl !== false).map((r, i) => unknownPoolBridge(`bridge-supply:named-${i}`, r.key, r.share, `control.named-${i}`)),
  ];
  return evaluate({
    facts: {
      ...baseFacts(controls), assetId,
      supply: makeSupplyPartition({
        routes: [
          reviewedSupplyRoute(reviewedControl.deploymentKey, reviewedShare, reviewedShare * 100, "controlled"),
          ...(poolShare !== null ? [unmatchedSupplyRoute(poolKey, poolShare, poolShare * 100)] : []),
          ...namedUnmatched.map((r) => unmatchedSupplyRoute(r.key, r.share, r.share * 100)),
        ],
        selectedRouteSupplyShare: reviewedShare, unknownRouteSupplyShare: (poolShare ?? 0) + namedShare, unreviewedRouteSupplyShare: 0,
      }),
    },
    bridge: reviewedBridge([{ controlKey: reviewedControl.controlKey, tier: "issuer-native-burn-mint" }]),
  });
}

describe("Safety Score v9 economic control", () => {

  it.each([[2, 0.04, true], [2, 0.05, true], [4, 0.03, true], [3, 0.05, false]] as const)(
    "relaxes %s exact unresolved rows of share %s only below the aggregate full-ceiling boundary",
    (count, share, complete) => {
      const controls = Array.from({ length: count }, (_, i) => depBridge(`bridge:band:${i}`, { materialSupplyShare: share, status: boundedUnknown(`bridge:band:${i}`) }));
      const cohortFacts = baseFacts(controls, {
        supply: makeSupplyPartition({
          routes: [
            { deploymentRouteKey: "ethereum:native", supplyShare: 1 - count * share, reviewState: "selected-reviewed", reviewedRouteKind: "native" },
            ...controls.map((row) => ({ deploymentRouteKey: row.deploymentKey, supplyShare: share, reviewState: "selected-unresolved" as const })),
          ],
          selectedRouteSupplyShare: 1 - count * share, unreviewedRouteSupplyShare: count * share, unknownRouteSupplyShare: 0,
        }),
      });
      const join = joinCheck(cohortFacts, controls, controls.map((row) => ({ controlKey: row.controlKey, tier: "canonical-rollup-bridge" })));
      expect(join.complete).toBe(complete);
      if (!complete) expect(join.cause).toMatchObject({ code: "unresolved-row-control-unproven" });
    },
  );

  it("keeps a weak peripheral bridge scoped, share-bands material bridges, and separates known deployment controls", () => {
    const bridgeControl = depBridge("bridge:edge", { materialSupplyShare: 0.05 });
    const bridgeReview = reviewedBridge([{ controlKey: bridgeControl.controlKey, tier: "external-lock-mint" }]);
    const peripheral = evaluate({ facts: baseFacts([bridgeControl]), bridge: bridgeReview });
    const canonical = evaluate({ facts: baseFacts([{ ...bridgeControl, economicLossScope: "global-claim" }]), bridge: bridgeReview });
    expect(peripheral.score).not.toBeNull();
    expect(comp(peripheral, "bridge")).toMatchObject({ score: 45, binding: false });
    expect(peripheral.structuralFailures).toContainEqual(expect.objectContaining({ kind: "peripheral-bridge", binding: false }));
    expect(canonical.score).toBe(45);
    expect(canonical.structuralFailures).toContainEqual(expect.objectContaining({ kind: "material-bridge", binding: true }));

    const evalLockMint = (materialSupplyShare: number | null, policy = P) => {
      const b = depBridge("bridge:lock-mint", { materialSupplyShare });
      return evaluate({ facts: baseFacts([b]), policy, bridge: reviewedBridge([{ controlKey: b.controlKey, tier: "external-lock-mint" }]) })
        .structuralFailures.find((f) => f.kind === "material-bridge");
    };
    expect(evalLockMint(0.15)).toMatchObject({ binding: true, severity: "moderate" });
    expect(evalLockMint(0.3)).toMatchObject({ binding: true, severity: "high" });
    expect(evalLockMint(null)).toMatchObject({ binding: true, severity: "high" });
    const changed = structuredClone(P.policy);
    changed.semantic.control.materialBridgeHighShareThreshold = 0.15;
    expect(evalLockMint(0.15, loadV9MethodologyPolicy(changed))).toMatchObject({ binding: true, severity: "high" });

    const mintControl = control("mint:global", "mint", { capSemantics: { kind: "raiseable", bound: { amount: 0.1, unit: "supply-fraction" } } });
    const poly = depBridge("bridge:polygon", { materialSupplyShare: 0.15 });
    const evalScoped = (tier: V9BridgeControlReview["routes"][number]["tier"], share: number | null) => evaluate({
      facts: baseFacts([mintControl, { ...poly, materialSupplyShare: share }]), mint: boundedMint(mintControl.controlKey), bridge: reviewedBridge([{ controlKey: poly.controlKey, tier }]),
    });
    const scoped = evalScoped("external-lock-mint", 0.15);
    expect(scoped.score).not.toBeNull();
    expect(comp(scoped, "bridge")).toMatchObject({ score: 45, binding: false });
    expect(scoped.structuralFailures).toContainEqual(expect.objectContaining({ kind: "material-bridge", binding: true, materialSharePct: 15 }));
    const unknownShare = evalScoped("external-lock-mint", null);
    expect(unknownShare.score).toBe(45);
    expect(comp(unknownShare, "bridge")?.binding).toBe(true);
    const nonAdverse = evalScoped("canonical-rollup-bridge", 0.15);
    expect(nonAdverse.score).not.toBeNull();
    expect(comp(nonAdverse, "bridge")?.binding).toBe(true);
  });

  it("keeps subthreshold unresolved rows nonbinding while preserving unrepresented aggregate control residue", () => {
    const sub = DEP_THRESHOLD - 0.001;
    const mkPeripheral = (key: string) => depBridge(key, { status: boundedUnknown(`control.${key}`), materialSupplyShare: sub });
    const p1 = mkPeripheral("bridge:unresolved-peripheral");
    const r1 = evaluate({
      facts: { ...baseFacts([control("freeze:unresolved", "freeze", { status: boundedUnknown("control.peripheral") }), p1]), controlStatus: requiredKnown("controls") },
      bridge: reviewedBridge([{ controlKey: p1.controlKey, tier: "opaque-or-unknown" }]),
    });
    expect(r1).toMatchObject({ state: "rated", reasons: [], structuralFailures: [] });
    expect(r1.components.some((c) => c.componentKey === "bridge:unverified")).toBe(false);

    const p2 = mkPeripheral("bridge:unresolved-peripheral-mixed");
    const r2 = evaluate({
      facts: { ...baseFacts([control("custody:known-material", "custody"), p2]), controlStatus: requiredKnown("controls") },
      bridge: reviewedBridge([{ controlKey: p2.controlKey, tier: "opaque-or-unknown" }]),
    });
    expect(r2).toMatchObject({ state: "rated", reasons: [] });
    expect(r2.components.some((c) => c.componentKey === "bridge:unverified")).toBe(false);

    const r3 = evaluate({ facts: { ...baseFacts([control("custody:known", "custody")]), controlStatus: boundedUnknown("control.unrepresented-residue") } });
    expect(r3.reasons).toEqual([expect.objectContaining({ code: "unresolved-control-identity", path: "controls", controlKey: null })]);

    const p4 = mkPeripheral("bridge:unresolved-peripheral-residue");
    const r4 = evaluate({
      facts: { ...baseFacts([control("custody:known-with-residue", "custody"), p4]), controlStatus: boundedUnknown("control.aggregate-residue") },
      bridge: reviewedBridge([{ controlKey: p4.controlKey, tier: "opaque-or-unknown" }]),
    });
    expect(r4.reasons).toEqual([expect.objectContaining({ code: "unresolved-control-identity", path: "controls", controlKey: null })]);
    expect(r4.components.some((c) => c.componentKey === "bridge:unverified")).toBe(false);
  });

  it("handles null-share deployment scenarios across subthreshold, absent, material, no-partition, and reviewed inventories", () => {
    for (const key of ["subthreshold", "absent"] as const) {
      const { result } = nullShareDeploymentScenario(NULL_SHARE_DEPLOYMENT_SCENARIOS[key]);
      expect(result).toMatchObject({ state: "rated", reasons: [] });
    }
    for (const key of ["material", "noPartition"] as const) {
      const { result, nullShareBridge } = nullShareDeploymentScenario(NULL_SHARE_DEPLOYMENT_SCENARIOS[key]);
      expect(result.reasons).toEqual([expect.objectContaining({ code: "selected-bridge-route-unresolved", controlKey: nullShareBridge.controlKey })]);
    }
    const invSub = nullShareDeploymentScenario(NULL_SHARE_DEPLOYMENT_SCENARIOS.inventorySubthreshold).result;
    expect(invSub).toMatchObject({ score: SEMANTIC_POLICY.control.authorityLadder.immutableNoPower, state: "rated", reasons: [] });
    expect(comp(invSub, "bridge")).toMatchObject({ binding: false });

    const invKnown = nullShareDeploymentScenario(NULL_SHARE_DEPLOYMENT_SCENARIOS.inventoryKnownSubthreshold).result;
    expect(invKnown.reasons.filter((r) => r.code === "runtime-bridge-materiality-unavailable")).toEqual([]);
    expect(comp(invKnown, "bridge")).toMatchObject({ binding: false });
  });

  it("does not infer zero deployment exposure from unreconciled aggregates and sums split deployment rows", () => {
    const missing = depBridge("bridge:absent", { deploymentKey: "solana:absent", materialSupplyShare: null, status: boundedUnknown("control.absent") });
    for (const [rowShare, aggregateShare] of [[1, 0.9], [0.9, 0.9]]) {
      const res = evaluate({
        facts: {
          ...baseFacts([missing]), controlStatus: requiredKnown("controls"),
          supply: makeSupplyPartition({
            routes: [reviewedSupplyRoute("ethereum:native", rowShare, rowShare * 100, "native")],
            selectedRouteSupplyShare: aggregateShare, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0,
          }),
        },
      });
      expect(res.reasons).toContainEqual(expect.objectContaining({ code: "selected-bridge-route-unresolved", controlKey: missing.controlKey }));
    }

    const split = depBridge("bridge:split", { deploymentKey: "solana:split", materialSupplyShare: null, status: boundedUnknown("control.split") });
    const splitRes = evaluate({
      facts: {
        ...baseFacts([split]), controlStatus: requiredKnown("controls"),
        supply: makeSupplyPartition({
          routes: [
            reviewedSupplyRoute("ethereum:native", 0.9, 90, "native"),
            ...[0.04, 0.06].map((supplyShare) => unmatchedSupplyRoute(split.deploymentKey, supplyShare, supplyShare * 100)),
          ],
          selectedRouteSupplyShare: 0.9, unknownRouteSupplyShare: 0.1, unreviewedRouteSupplyShare: 0,
        }),
      },
    });
    expect(splitRes.reasons).toContainEqual(expect.objectContaining({ code: "selected-bridge-route-unresolved", controlKey: split.controlKey }));
  });

  it("rejects duplicate bridge reviews and ambiguous controls instead of selecting the first join", () => {
    const first = depBridge("bridge:first", { deploymentKey: "ethereum:controlled", materialSupplyShare: 0.95 });
    const second = { ...first, controlKey: "bridge:second" };
    const route = { controlKey: first.controlKey, tier: "external-validated-network" as const };
    const economicFacts: V9EconomicControlAssetFacts = {
      ...baseFacts([first]),
      supply: makeSupplyPartition({
        routes: [
          reviewedSupplyRoute(first.deploymentKey, 0.95, 95, "controlled"),
          unmatchedSupplyRoute("unmatched-chain:fixture:arbitrum", 0.05, 5),
        ],
        selectedRouteSupplyShare: 0.95, unknownRouteSupplyShare: 0.05, unreviewedRouteSupplyShare: 0,
      }),
    };
    expect(joinCheck(economicFacts, [first], [route])).toEqual({ complete: true, cause: null });
    for (const [controls, routes, code, controlKeys] of [
      [[first], [route, route], "duplicate-bridge-route-control", [first.controlKey]],
      [[first, second], [route, { ...route, controlKey: second.controlKey }], "reviewed-row-control-join-not-unique", [first.controlKey, second.controlKey]],
    ] as const) {
      expect(joinCheck(economicFacts, controls, routes)).toMatchObject({ complete: false, cause: { code, controlKeys } });
      const evalArgs = args({ facts: { ...economicFacts, controls }, bridge: reviewedBridge(routes) });
      if (code === "duplicate-bridge-route-control") expect(() => evaluateV9EconomicControl(evalArgs)).toThrow(/Duplicate v9 bridge control/);
      else expect(reasonCodes(evaluateV9EconomicControl(evalArgs))).toContain("nonmaterial-bridge-supply-unmatched");
    }
  });

  it("routes scoped control questions accurately and prevents generic control reasons from authorizing bridge fallback", () => {
    const scopedMint = control("mint:scoped-question", "mint", { status: boundedUnknown("control.scoped-question"), scopedQuestionFresh: true });
    const rSingle = evaluate({ facts: { ...baseFacts([scopedMint]), controlStatus: requiredKnown("controls") } });
    expect(reasonCodes(rSingle)).toContain("scoped-control-question");
    expect(reasonCodes(rSingle)).not.toContain("unresolved-mint-authority");

    const rAll = evaluate({ facts: { ...baseFacts([scopedMint]), controlStatus: boundedUnknown("controls") } });
    expect(reasonCodes(rAll)).toContain("scoped-control-question");
    expect(reasonCodes(rAll)).not.toContain("unresolved-control-identity");

    const unscopedCustody = control("custody:unscoped-mixed", "custody", { status: boundedUnknown("control.unscoped-mixed") });
    expect(reasonCodes(evaluate({ facts: { ...baseFacts([scopedMint, unscopedCustody]), controlStatus: boundedUnknown("controls") } }))).toContain("unresolved-control-identity");

    const unresolvedStatus = boundedUnknown("control.custody-material");
    const generic = evaluate({ facts: { ...baseFacts([control("custody:unresolved-material", "custody", { status: unresolvedStatus })]), controlStatus: unresolvedStatus }, bridge: noBridge() });
    expect(reasonCodes(generic)).toContain("unresolved-control-identity");
    expect(generic.components.some((c) => c.componentKey === "bridge:unverified" || c.kind === "inventory")).toBe(false);
    expect(generic.score).toBe(Math.min(...generic.components.filter((c) => c.binding && c.score !== null).map((c) => c.score!)));
  });

  it.each([["exactly threshold", DEP_THRESHOLD], ["above threshold", DEP_THRESHOLD + 0.01], ["missing share", null]] as const)(
    "keeps an unresolved deployment control fail-closed when its share is %s", (_label, materialSupplyShare) => {
      const status = boundedUnknown("control.material");
      const b = depBridge("bridge:unresolved-material", { status, materialSupplyShare });
      const result = evaluate({ facts: { ...baseFacts([b]), controlStatus: status }, bridge: reviewedBridge([{ controlKey: b.controlKey, tier: "opaque-or-unknown" }]) });
      expect(reasonCodes(result)).toEqual(expect.arrayContaining(["selected-bridge-route-unresolved", "unresolved-control-identity"]));
      expect(result.components).toContainEqual(expect.objectContaining({ kind: "bridge", binding: true }));
      expect(result.score).toBe(unknownQuality("control", "U"));
    },
  );

  it("keeps deployment control materiality independent from common-mode thresholds", () => {
    const b = depBridge("bridge:separate-materiality", { status: boundedUnknown("control.separate-materiality"), materialSupplyShare: DEP_THRESHOLD });
    const input = { facts: { ...baseFacts([b]), controlStatus: boundedUnknown("control.separate-materiality") }, bridge: reviewedBridge([{ controlKey: b.controlKey, tier: "opaque-or-unknown" }]) };
    const changed = structuredClone(P.policy);
    changed.semantic.materiality.commonModeHighShareThreshold = 0.2;
    expect(evaluate({ ...input, policy: loadV9MethodologyPolicy(changed) })).toEqual(evaluate(input));
  });

  it("ignores below-threshold bridge review residue but fails closed at the exact threshold or stale supply", () => {
    const resultFor = (share: number, supplyStatus = requiredKnown("supply")) => {
      const b = depBridge("bridge:unresolved-residue", { status: boundedUnknown("control.unresolved-residue"), materialSupplyShare: share });
      return evaluate({
        facts: {
          ...baseFacts([b]),
          supply: makeSupplyPartition({
            status: supplyStatus,
            routes: [
              reviewedSupplyRoute("ethereum:native", 1 - share, 100 * (1 - share), "native"),
              unresolvedSupplyRoute(b.deploymentKey, share, 100 * share),
            ],
            selectedRouteSupplyShare: 1 - share, unreviewedRouteSupplyShare: share,
          }),
        },
        bridge: reviewedBridge([]),
      });
    };
    const peripheral = resultFor(UNRES_THRESHOLD - 0.001);
    expect(peripheral.reasons).toEqual([]);
    expect(peripheral.components.some((c) => c.componentKey === "bridge:unverified")).toBe(false);
    expect(peripheral.score).not.toBeNull();

    for (const bad of [resultFor(UNRES_THRESHOLD), resultFor(UNRES_THRESHOLD - 0.001, boundedUnknown("supply.stale"))]) {
      expect(reasonCodes(bad)).toContain("missing-bridge-route-rows");
      expect(bad.components).toContainEqual(expect.objectContaining({ componentKey: "bridge:unverified", binding: true }));
    }
  });

  it("clears DAI's immaterial unrecognized-chain-label pool without weakening the RULED D-J floor", () => {
    const ASSET_ID = "dai-makerdao";
    const run = (poolShare: number | null, opts?: ChainLabelPoolOptions) => chainLabelPoolResult(ASSET_ID, poolShare, opts);
    expect(run(null).reasons).toEqual([]);
    expect(run(null).score).not.toBeNull();
    expect(run(0.0999, { withPoolControl: false }).reasons).toEqual([]);
    expect(reasonCodes(run(0.1, { withPoolControl: false }))).toEqual(["material-bridge-supply-unmatched"]);
    const floorWithControl = run(0.1, { withPoolControl: true });
    expect(reasonCodes(floorWithControl)).toEqual(["material-bridge-supply-unmatched", "selected-bridge-route-unresolved"]);
    expect(floorWithControl.score).not.toBeNull();

    expect(run(0.07, { withPoolControl: false, namedUnmatched: [{ key: `unmatched-chain:${ASSET_ID}:bsc`, share: 0.02 }] }).reasons).toEqual([]);
    expect(run(0.07, { withPoolControl: false, namedUnmatched: [{ key: `unmatched-chain:${ASSET_ID}:bsc`, share: 0.02, withControl: false }] }).reasons).toEqual([]);
    expect(reasonCodes(run(null, { withPoolControl: false, namedUnmatched: [{ key: `unmatched-chain:${ASSET_ID}:bsc`, share: 0.1, withControl: false }] }))).toEqual(["material-bridge-supply-unmatched"]);
    expect(reasonCodes(run(0.0999, { withPoolControl: false, namedUnmatched: [{ key: `unmatched-chain:${ASSET_ID}:bsc`, share: 0.02 }] }))).toEqual(["material-bridge-supply-unmatched"]);
  });

  it("keeps the tolerated pool from authorizing the bounded bridge fallback", () => {
    const namedControl = unknownPoolBridge("bridge-supply:named-0", "unmatched-chain:fixture-asset:bsc", 0.02, "control.named-0");
    const result = evaluate({
      facts: {
        ...baseFacts([namedControl]),
        supply: makeSupplyPartition({
          routes: [
            reviewedSupplyRoute("ethereum:native", 0.94, 94, "native"),
            unmatchedSupplyRoute("unmatched-chain-label-pool:fixture-asset", 0.04, 4),
            unmatchedSupplyRoute("unmatched-chain:fixture-asset:bsc", 0.02, 2),
          ],
          selectedRouteSupplyShare: 0.94, unknownRouteSupplyShare: 0.06, unreviewedRouteSupplyShare: 0,
        }),
      },
      bridge: reviewedBridge([]),
    });
    expect(result.reasons).toEqual([]);
    expect(result.components.some((c) => c.componentKey === "bridge:unverified")).toBe(false);
  });

  it("ignores umbrella native controls but fails closed when a reviewed controlled row does not join", () => {
    const residue = DEP_THRESHOLD / 2;
    const check = (controlKey: string, controlDeployment: string, supplyDeployment: string, reviewedRouteKind: "native" | "controlled") => {
      const ctrl = control(controlKey, "bridge", { deploymentKey: controlDeployment });
      const routes = [{ controlKey: ctrl.controlKey, tier: "external-validated-network" as const }];
      const economicFacts: V9EconomicControlAssetFacts = {
        ...baseFacts([ctrl]),
        supply: makeSupplyPartition({
          routes: [
            reviewedSupplyRoute(supplyDeployment, 1 - residue, 100 * (1 - residue), reviewedRouteKind),
            unmatchedSupplyRoute("unmatched-chain:fixture-asset:arbitrum", residue, 100 * residue),
          ],
          selectedRouteSupplyShare: 1 - residue, unknownRouteSupplyShare: residue, unreviewedRouteSupplyShare: 0,
        }),
      };
      return { join: joinCheck(economicFacts, [ctrl], routes), result: evaluate({ facts: economicFacts, bridge: reviewedBridge(routes) }) };
    };
    const nativeRes = check("bridge:native-umbrella", "ethereum:native", "ethereum:native", "native");
    expect(nativeRes.join).toEqual({ complete: true, cause: null });
    expect(reasonCodes(nativeRes.result)).not.toContain("nonmaterial-bridge-supply-unmatched");

    const unmatchedRes = check("bridge:unmatched", "ethereum:other-deployment", "ethereum:bridge-representation", "controlled");
    expect(unmatchedRes.join.complete).toBe(false);
    expect(unmatchedRes.join.cause).toEqual(expect.objectContaining({ code: "reviewed-row-control-join-not-unique", deploymentRouteKey: "ethereum:bridge-representation" }));
    expect(reasonCodes(unmatchedRes.result)).toContain("nonmaterial-bridge-supply-unmatched");
  });

  it("fails closed when reviewed bridge inventory has no route joins or omits reviewedRouteKind", () => {
    const noJoins = evaluate({
      facts: { ...baseFacts(), supply: makeSupplyPartition({ routes: [{ deploymentRouteKey: "ethereum:reviewed", supplyUsd: 100, supplyShare: 1, reviewState: "selected-reviewed" }] }) },
      bridge: reviewedBridge([]),
    });
    const unresolvedBridge = depBridge("bridge:retained-unresolved", { status: boundedUnknown("control.retained-unresolved"), materialSupplyShare: 0.09 });
    const mixedNoKind = evaluate({
      facts: {
        ...baseFacts([unresolvedBridge]),
        supply: makeSupplyPartition({
          routes: [
            { deploymentRouteKey: "ethereum:retained-reviewed", supplyUsd: 91, supplyShare: 0.91, reviewState: "selected-reviewed" },
            unresolvedSupplyRoute(unresolvedBridge.deploymentKey, 0.09, 9),
          ],
          selectedRouteSupplyShare: 0.91, unreviewedRouteSupplyShare: 0.09,
        }),
      },
      bridge: reviewedBridge([]),
    });
    for (const res of [noJoins, mixedNoKind]) {
      expect(reasonCodes(res)).toContain("missing-bridge-route-rows");
      expect(res.components).toContainEqual(expect.objectContaining({ componentKey: "bridge:unverified", binding: true }));
    }
  });
});

describe("V9 control component keys", () => {
  const sui = "sui:0xdba3::usdc::USDC";
  const controlKey = "bridge-meta:usdc-circle:52b72ec3cb21ad6fcb03";

  it("joins bridge routes, separates deployment inputs, and names only registered chains", () => {
    const route = v9BridgeRouteComponentKey(sui, controlKey);
    const mint = v9BridgeMintComponentKey(controlKey);
    expect(v9BridgeMintControlKey(mint)).toBe(controlKey);
    expect(isV9BridgeRouteComponentFor(route, controlKey)).toBe(true);
    expect(v9BridgeRouteDeploymentKey(route, controlKey)).toBe(sui);
    expect(isV9BridgeRouteComponentFor(route, "bridge-meta:usdc-circle:other")).toBe(false);
    expect(v9BridgeRouteDeploymentKey(`bridge:${controlKey}`, controlKey)).toBeNull();

    expect(isV9DeploymentControlComponentKey(route)).toBe(true);
    expect(isV9DeploymentControlComponentKey(mint)).toBe(true);
    expect(isV9DeploymentControlComponentKey(v9DeploymentMintComponentKey(["mint-meta:a:1", "mint-meta:a:2"]))).toBe(true);
    for (const key of ["mint", "mint:binding", "mint:upgrade", "oracle", "bridge:native", "bridge:unverified"]) expect(isV9DeploymentControlComponentKey(key)).toBe(false);
    expect(v9BridgeMintControlKey("mint")).toBeNull();

    expect(v9ControlChainLabel("xlayer:0x86a2")).toBe("X Layer");
    expect(v9ControlChainLabel(sui)).toBe("Sui");
    for (const key of ["asset:usdc-circle", "issuer-backend:circle", "representation-group:x", "ambiguous-chain:x", "mint"]) expect(v9ControlChainLabel(key)).toBeNull();
  });
});
