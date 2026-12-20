import { describe, expect, it, vi } from "vitest";
import type { V9DeploymentControlFactV2, V9FactStatusV2 } from "../../types/safety-score-v9-facts";
import { evaluateV9EconomicControl } from "../safety-score-v9/control";
import type {
  V9BridgeControlReview,
  V9EconomicControlAssetFacts,
  V9MintMechanismReview,
  V9OracleControlReview,
} from "../safety-score-v9/control-primitives";
import { unknownQuality, V9_CANDIDATE_POLICY_V1 } from "../safety-score-v9/policy";
import { createV9FactGapV3 } from "@shared/lib/safety-score-v9/reasons";
import { gradeEconomicControlAuthority } from "../safety-score-v9/control-mint-grade";
import { reviewedScope, SCOPE_CONTROLLER } from "./safety-score-v9-control-scope.test-support";
import {
  boundedUnknown,
  makeEconomicControlArgs as args,
  makeEconomicControlFacts as facts,
  makeDeploymentControl as control,
  makeReviewedMintInput,
  makeSupplyPartition,
  noMintReview as noMint,
  requiredKnown,
  stale,
  makeCompiledVotingControl,
  makeOperationalIssuanceProcess,
} from "./safety-score-v9-fixtures.test-support";
import {
  MINT_AUTHORITY_POSTURE_VALUES,
  type MintAuthorityPosture,
} from "../../types/mint-authority-vocabulary";
import { buildV9CuratedMintPostureQueue } from "../safety-score-v9/mint-posture-annotation";
import {
  curatedMintPostureBand,
  isFragileMintPosture,
  isNoPrivilegedMintChainPosture,
  isNoPrivilegedMintPosture,
  isUnboundedMintPosture,
  resolveV9MintPostureBand,
} from "../safety-score-v9/mint-posture";

const P = V9_CANDIDATE_POLICY_V1;
const SEMANTIC_POLICY = P.policy.semantic;

const evaluate = (overrides: Parameters<typeof args>[0] = {}) => evaluateV9EconomicControl(args(overrides));
const boundedMint = (controlKey = "mint:primary"): V9MintMechanismReview => makeReviewedMintInput(controlKey);
const depBridge = (key: string, overrides: Partial<V9DeploymentControlFactV2> = {}) =>
  control(key, "bridge", { scope: "deployment", economicLossScope: "deployment", ...overrides });
type IssuanceGovernance = NonNullable<V9DeploymentControlFactV2["issuanceGovernance"]>;
const completeIssuanceGovernance = (
  governorAuthorityKey: string,
  details: Pick<IssuanceGovernance, "minUnavoidableDelaySec" | "votingPower" | "nonGovernorUnboundedPathKeys" | "votingControl">,
): IssuanceGovernance => ({
  coverage: "complete", incompleteReasons: [], governorAuthorityKey, decisionRule: "affirmative-vote",
  vetoQuorumBps: null, vetoOverride: null, enumerable: true, diagnostics: [], ...details,
});

const reviewedSupplyRoute = (
  deploymentRouteKey: string, supplyShare: number, supplyUsd: number,
  reviewedRouteKind: V9EconomicControlAssetFacts["supply"]["selectedBridgeRoutes"][number]["reviewedRouteKind"],
) => ({ deploymentRouteKey, supplyShare, supplyUsd, reviewState: "selected-reviewed" as const, reviewedRouteKind });

const reviewedBridge = (routes: V9BridgeControlReview["routes"]): V9BridgeControlReview => ({ status: requiredKnown("bridge"), routes });
const reasonCodes = (r: ReturnType<typeof evaluate>) => r.reasons.map((x) => x.code);
const comp = (r: ReturnType<typeof evaluate>, kind: string) => r.components.find((c) => c.kind === kind);

const cdpOracleBranches = (controlKey: string): V9OracleControlReview["branches"] =>
  (["feed", "collateral-parameter", "liquidation", "backstop", "shutdown-bad-debt"] as const).map((branch) => ({
    branch, status: requiredKnown(`oracle.${branch}`), controlKey, mechanismKey: "mechanism:cdp-core", inheritedFromAssetId: null,
  }));

describe("Safety Score v9 economic control", () => {
  it("caps the whole pillar at immutable quality even with only higher-scoring non-authority components", () => {
    const deploymentMint = control("mint:deployment", "mint", { scope: "deployment", economicLossScope: "deployment", materialSupplyShare: 0.01 });
    const result = evaluate({ facts: facts([deploymentMint]), mint: boundedMint(deploymentMint.controlKey) });
    expect(result.components).toContainEqual(expect.objectContaining({ componentKey: "bridge:native", score: 95, binding: true }));
    expect(result.components.filter((c) => c.binding).every((c) => c.kind !== "mint" && c.score !== null && c.score > 90)).toBe(true);
    expect(result).toMatchObject({ score: 90, state: "rated" });
  });

  it("canonically evaluates shuffled facts and reviews without mutating its input", () => {
    const mintControl = control("mint:z", "mint");
    const bridges = ["z", "a"].map((key) => depBridge(`bridge:${key}`, { deploymentKey: `ethereum:${key}`, materialSupplyShare: 0.5 }));
    const input = args({
      facts: {
        ...facts([mintControl, control("custody:a", "custody"), ...bridges]),
        supply: makeSupplyPartition({
          selectedRouteSupplyShare: 1, unknownRouteSupplyShare: 0, unreviewedRouteSupplyShare: 0,
          routes: bridges.map((item) => reviewedSupplyRoute(item.deploymentKey, 0.5, 50, "controlled")),
        }),
      },
      mint: boundedMint(mintControl.controlKey),
      oracle: {
        status: requiredKnown("oracle"), tier: "single-source-or-laggy",
        branches: (["liquidation", "feed"] as const).map((branch) => ({ branch, status: requiredKnown(`oracle.${branch}`), controlKey: null, mechanismKey: "mechanism:core", inheritedFromAssetId: null })),
      },
      bridge: reviewedBridge(bridges.map((item) => ({ controlKey: item.controlKey, tier: "issuer-native-burn-mint" }))),
    });
    const before = structuredClone(input);
    const shuffled = {
      ...input,
      facts: { ...input.facts, controls: [...input.facts.controls].reverse(), supply: { ...input.facts.supply, selectedBridgeRoutes: [...input.facts.supply.selectedBridgeRoutes].reverse() } },
      oracle: { ...input.oracle, branches: [...input.oracle.branches].reverse() },
      bridge: { ...input.bridge, routes: [...input.bridge.routes].reverse() },
    };
    const shuffledBefore = structuredClone(shuffled);
    expect(evaluateV9EconomicControl(input)).toEqual(evaluateV9EconomicControl(shuffled));
    expect(input).toEqual(before);
    expect(shuffled).toEqual(shuffledBefore);
    expect(() => evaluateV9EconomicControl({ ...input, policy: {} as never })).toThrow();
  });

  it("bounds a control signal rounding tail without changing in-range or defective shares", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const rounded = control("mint:rounding", "mint", { incidentState: "active", materialSupplyShare: 1.0000000000000002 });
    const result = evaluate({ facts: facts([rounded]), mint: noMint() });
    expect(result.structuralFailures.find((f) => f.kind === "active-control-incident")?.materialSharePct).toBe(100);
    warn.mockRestore();
  });

  it("treats a reviewed non-claiming mint surface as not applicable", () => {
    const burnOnly = control("mint:burn-only", "mint", {
      capabilities: ["burn"], capSemantics: { kind: "not-applicable", bound: null },
      claimImpairment: "none", economicLossScope: "access-only", authority: { authorityKey: "authority:none", model: "none", threshold: null },
    });
    const result = evaluate({ facts: facts([burnOnly]), mint: boundedMint(burnOnly.controlKey) });
    expect(result).toMatchObject({ score: 90, state: "rated", reasons: [] });
    expect(comp(result, "mint")).toMatchObject({ posture: "none-resolved", binding: true });
  });

  it("omits a not-applicable oracle and scores privileged top-level pricing without requiring liquidation branches", () => {
    const omitted = evaluate();
    expect(comp(omitted, "oracle")).toBeUndefined();
    expect(omitted).toMatchObject({ score: 90, state: "rated", oracleApplicability: "not-applicable" });

    const privileged = evaluate({ oracle: { status: requiredKnown("oracle"), tier: "privileged-internal-pricing", liquidationBranchesApplicable: false, branches: [] } });
    expect(comp(privileged, "oracle")).toMatchObject({ posture: "privileged-internal-pricing", score: 45, binding: true });
    expect(reasonCodes(privileged)).not.toContain("missing-required-oracle-branches");
  });

  it("distinguishes sub-material weak oracle diagnostics from a material weak oracle tier", () => {
    const oracleControl = control("oracle:core", "oracle");
    const subMaterial = evaluate({
      facts: { ...facts([oracleControl]), assetId: "crvusd-fixture", archetype: "cdp" }, mint: noMint(),
      oracle: { status: requiredKnown("oracle"), tier: "standard-external", subMaterialWeakBand: "moderate", branches: cdpOracleBranches(oracleControl.controlKey) },
    });
    expect(comp(subMaterial, "oracle")).toMatchObject({ posture: "standard-external", score: 70 });
    expect(subMaterial.structuralFailures.filter((f) => f.kind === "weak-oracle-branch")).toEqual([
      expect.objectContaining({ kind: "weak-oracle-branch", severity: "moderate", binding: true, controlKeys: [], failureDomains: [{ kind: "oracle-feed", key: "oracle:crvusd-fixture:sub-material-weak" }] }),
    ]);
    expect(subMaterial.score).not.toBeNull();

    const material = evaluate({
      facts: { ...facts([oracleControl]), archetype: "cdp" }, mint: noMint(),
      oracle: { status: requiredKnown("oracle"), tier: "single-source-or-laggy", branches: cdpOracleBranches(oracleControl.controlKey) },
    });
    expect(comp(material, "oracle")).toMatchObject({ posture: "single-source-or-laggy", score: 45 });
    expect(material.structuralFailures.filter((f) => f.kind === "weak-oracle-branch")).toEqual([
      expect.objectContaining({ kind: "weak-oracle-branch", severity: "high", binding: true }),
    ]);
    expect(material.score).toBe(45);
  });

  it("emits traceable structural failures for unbounded mint, local deployment mint, stale controls, and unreviewed upgrades", () => {
    const hotWallet = control("mint:hot-wallet", "mint", { authority: { authorityKey: "authority:issuer", model: "eoa", threshold: null }, capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded" });
    const hotRes = evaluate({ facts: facts([hotWallet]), mint: boundedMint(hotWallet.controlKey) });
    expect(hotRes).toMatchObject({ score: 50, state: "rated", reasons: [] });
    expect(hotRes.structuralFailures).toContainEqual(expect.objectContaining({ kind: "centralized-mint", severity: "high", binding: true, controlKeys: [hotWallet.controlKey], failureDomains: [{ kind: "mint-control", key: hotWallet.controlKey }] }));

    const localMint = control("mint:local", "mint", { scope: "deployment", economicLossScope: "deployment", materialSupplyShare: 0.1, capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded" });
    const globalUpgrade = control("upgrade:global", "upgrade", { scope: "global", economicLossScope: "global-claim", materialSupplyShare: null });
    const localRes = evaluate({ facts: facts([localMint, globalUpgrade]), mint: { ...boundedMint(localMint.controlKey), upgrade: { state: "reviewed", controlKey: globalUpgrade.controlKey } } });
    const mintFailure = localRes.structuralFailures.find((f) => f.kind === "centralized-mint");
    expect(mintFailure).toMatchObject({ materialSharePct: 10, controlKeys: [localMint.controlKey], failureDomains: [{ kind: "mint-control", key: localMint.controlKey }] });
    expect(mintFailure?.controlKeys).not.toContain(globalUpgrade.controlKey);

    const staleMint = control("mint:stale", "mint", { status: stale("mint-control") });
    const staleRes = evaluate({ facts: facts([staleMint]), mint: boundedMint(staleMint.controlKey) });
    expect(staleRes).toMatchObject({ score: 65, state: "rated" });
    expect(staleRes.reasons.find((r) => r.code === "unresolved-mint-authority")?.critical).toBe(false);

    const upMint = control("mint:upgradeable", "mint");
    const upRes = evaluate({ facts: facts([upMint]), mint: { ...boundedMint(upMint.controlKey), upgrade: { state: "unknown", controlKey: null } } });
    expect(upRes).toMatchObject({ score: 60, state: "rated" });
    expect(reasonCodes(upRes)).toContain("unknown-upgrade-authority");
    expect(upRes.structuralFailures).toContainEqual(expect.objectContaining({ kind: "unreviewed-upgrade", severity: "high", binding: true, controlKeys: [], failureDomains: [] }));
  });

  it("scores a fully-unverified control surface at the bounded-unknown quality", () => {
    const unresolvedStatus: V9FactStatusV2 = {
      applicability: { state: "required", policyRuleId: "fixture.unresolved", rationale: null, gapId: null },
      observationState: "bounded-unknown", evidenceRefIds: [], gapIds: [],
    };
    const result = evaluate({
      mint: { status: unresolvedStatus, controlKey: null, reconciliation: "unknown", supervision: "unknown", upgrade: { state: "unknown", controlKey: null } },
      oracle: { status: unresolvedStatus, tier: null, branches: [] },
      bridge: { status: unresolvedStatus, routes: [] },
    });
    expect(result).toMatchObject({ score: unknownQuality("control", "U"), state: "rated" });
    expect(result.components.map((c) => c.componentKey).sort()).toEqual(["bridge:unverified", "mint:upgrade", "oracle"]);
    expect(result.reasons.length).toBeGreaterThan(0);
    expect(result.reasons.every((r) => !r.critical)).toBe(true);
  });

  it.each(["bounded-unknown", "stale", "missing"] as const)("retains each authority's unknown or adverse facts when the aggregate review is %s", (observationState) => {
    const root = control("mint:healthy-root", "mint");
    const unknown = control("mint:unreviewed", "mint", { status: { ...boundedUnknown("mint:unreviewed"), evidenceRefIds: [] }, authority: null, capSemantics: { kind: "unknown", bound: null } });
    const adverse = control("mint:adverse", "mint", { incidentState: "active" });
    const review = { ...boundedMint(root.controlKey), status: { ...boundedUnknown("mint:review"), observationState, evidenceRefIds: [] } };

    const withUnknown = evaluate({ facts: facts([root, unknown]), mint: review });
    const knownReview = evaluate({ facts: facts([root, unknown]), mint: boundedMint(root.controlKey) });
    expect(withUnknown.components).toContainEqual(expect.objectContaining({ kind: "mint", posture: "unknown", controlKeys: [unknown.controlKey] }));
    expect(withUnknown.score).toBeLessThanOrEqual(knownReview.score!);

    const withAdverse = evaluate({ facts: facts([root, adverse]), mint: review });
    expect(withAdverse.components).toContainEqual(expect.objectContaining({ kind: "mint", posture: "compromised", controlKeys: [adverse.controlKey] }));
    expect(withAdverse.score).toBeLessThan(withUnknown.score!);

    const cleared = evaluate({ facts: facts([root, control(unknown.controlKey, "mint"), control(adverse.controlKey, "mint")]), mint: boundedMint(root.controlKey) });
    expect(cleared.score).toBeGreaterThan(withUnknown.score!);
    expect(cleared.structuralFailures.some((f) => f.kind === "active-control-incident")).toBe(false);
  });

  it("keeps individual freeze categorical while preserving systemic custody failures and custody failure domains", () => {
    const freezeControl = control("freeze:individual", "freeze", { incidentState: "active", authority: { authorityKey: "authority:issuer", model: "issuer-backend", threshold: null } });
    const baseline = evaluate();
    const categoricalOnly = evaluate({ facts: facts([freezeControl]) });
    expect(categoricalOnly).toMatchObject({ score: baseline.score, reasons: [], structuralFailures: [] });

    const systemic = evaluate({
      facts: facts([{ ...freezeControl, capabilities: ["freeze", "custody-transfer"], capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded", economicLossScope: "global-claim" }]),
    });
    expect(systemic.structuralFailures).toContainEqual(expect.objectContaining({ kind: "active-control-incident", binding: true }));

    const custodyControl = control("custody:primary", "custody");
    const custodyRes = evaluate({ facts: facts([custodyControl]) });
    expect(custodyRes.state).toBe("rated");
    expect(custodyRes.failureDomains).toContainEqual({ kind: "reserve-custodian", key: custodyControl.controlKey });
  });
});

describe("one economic-authority ladder", () => {
  const unbounded = (overrides: Partial<V9DeploymentControlFactV2> = {}) => control("authority:synthetic", "mint", {
    capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
    delaySec: null, authority: { authorityKey: SCOPE_CONTROLLER, model: "eoa", threshold: null }, ...overrides,
  });
  const quality = (row: V9DeploymentControlFactV2, mint = makeReviewedMintInput(row.controlKey)) =>
    gradeEconomicControlAuthority(row, mint, SEMANTIC_POLICY);

  it("orders verified single keys, opaque controllers and verified quorums without invented delays", () => {
    const single = unbounded();
    const opaque = unbounded({ authority: { authorityKey: SCOPE_CONTROLLER, model: "contract", threshold: null } });
    const quorum = unbounded({ authority: { authorityKey: SCOPE_CONTROLLER, model: "multisig", threshold: { required: 2, total: 3 } } });
    expect([quality(single), quality(opaque), quality(quorum)]).toEqual([50, 60, 65]);
    expect(quality({ ...quorum, delaySec: 86400 })).toBe(65);
    expect(quality({ ...quorum, authority: { ...quorum.authority!, threshold: null } })).toBe(60);
    expect(quality({ ...quorum, authority: { ...quorum.authority!, threshold: { required: 1, total: 3 } } })).toBe(50);
  });

  it("gives the same two controller graphs the same score independent of asset identity", () => {
    const row = unbounded({ authority: { authorityKey: SCOPE_CONTROLLER, model: "contract", threshold: null }, executionScope: reviewedScope(), executionScopeComplete: true });
    expect(["synthetic-vault-alpha", "synthetic-vault-beta"].map((assetId) => evaluate({ facts: facts([row], { assetId }), mint: makeReviewedMintInput(row.controlKey) }).score)).toEqual([60, 60]);
  });

  it("changes each bound or assurance fact by at most fifteen and never lets an issuer exceed immutable quality", () => {
    const scope = reviewedScope();
    scope.paths[0]!.claimImpairment = "bounded";
    scope.paths[0]!.capSemantics = { kind: "bounded", bound: { amount: 0.1, unit: "supply-fraction" } };
    const row = unbounded({ claimImpairment: "bounded", capSemantics: scope.paths[0]!.capSemantics, executionScope: scope, executionScopeComplete: true });
    const mint = makeReviewedMintInput(row.controlKey, { reconciliation: "none", supervision: "none" });
    const base = quality(row, mint);
    expect(base).toBe(60);
    expect(base - quality({ ...row, capSemantics: { kind: "unbounded", bound: null } }, mint)).toBe(10);
    expect(quality(row, { ...mint, reconciliation: "continuous" }) - base).toBe(15);
    expect(quality(row, { ...mint, supervision: "prudential" }) - base).toBe(15);
    expect(quality(row, { ...mint, supervision: "attestation-only" }) - base).toBe(10);
    const opaque = { ...row, authority: { authorityKey: SCOPE_CONTROLLER, model: "contract" as const, threshold: null } };
    expect(quality(opaque, { ...mint, reconciliation: "continuous", supervision: "prudential" })).toBe(90);
    expect(quality(opaque, { ...mint, reconciliation: "internal-ledger", supervision: "none" })).toBe(70);
    expect(quality(opaque, { ...mint, reconciliation: "unknown", supervision: "unknown" })).toBe(70);
  });

  it("does not let a bounded deposit leaf conceal a reachable unbounded accountant or upgrade root", () => {
    const scope = reviewedScope();
    const leaf = scope.paths[0]!;
    leaf.claimImpairment = "bounded";
    leaf.capSemantics = { kind: "bounded", bound: { amount: 0.1, unit: "supply-fraction" } };
    const row = unbounded({ claimImpairment: "bounded", capSemantics: leaf.capSemantics, executionScope: scope, executionScopeComplete: true });
    expect(quality(row)).toBe(60);
    leaf.upgradeRefs = ["allocator"];
    scope.paths.push({ ...leaf, id: "allocator", upgradeRefs: [], capabilities: ["parameter-change"], claimImpairment: "unbounded", capSemantics: { kind: "unbounded", bound: null }, unavoidableDelaySec: 0 });
    expect(quality(row)).toBe(50);
    expect(quality({ ...row, authority: { authorityKey: SCOPE_CONTROLLER, model: "multisig", threshold: { required: 2, total: 3 } }, delaySec: 86400 })).toBe(65);
  });

  it.each(["upgrade", "custody", "governance"] as const)("makes an independently admitted %s dilution path compete with an immutable mint", (kind) => {
    const row = unbounded({ controlKey: `authority:${kind}`, controlKind: kind, capabilities: kind === "upgrade" ? ["upgrade"] : kind === "custody" ? ["custody-transfer"] : ["parameter-change"] });
    const result = evaluate({ facts: facts([row]), mint: noMint() });
    expect(result.score).toBe(50);
    expect(result.components).toContainEqual(expect.objectContaining({ kind: "mint", score: 50, controlKeys: [row.controlKey] }));
  });

  it("keeps active compromise at 25, freeze as disclosure, and known authority stable under partial review", () => {
    const compromised = unbounded({ incidentState: "active", status: boundedUnknown("authority:incident") });
    expect(evaluate({ facts: facts([compromised]), mint: makeReviewedMintInput(compromised.controlKey, { status: boundedUnknown("mint:incident"), reconciliation: "continuous", supervision: "prudential" }) }).score).toBe(25);

    const baseline = evaluate();
    const freeze = control("access:freeze", "freeze", { incidentState: "active" });
    const freezeRes = evaluate({ facts: facts([freeze]) });
    expect(freezeRes).toMatchObject({ score: baseline.score, structuralFailures: [] });
    expect(freezeRes.components.some((c) => c.controlKeys.includes(freeze.controlKey))).toBe(false);

    const quorum = unbounded({ authority: { authorityKey: SCOPE_CONTROLLER, model: "multisig", threshold: { required: 2, total: 3 } } });
    const mint = makeReviewedMintInput(quorum.controlKey);
    expect(evaluate({ facts: facts([quorum]), mint }).score).toBe(65);
    expect(evaluate({ facts: facts([quorum]), mint: { ...mint, status: boundedUnknown("mint:partial") } }).score).toBe(65);
  });

  it.each([{ cause: "C", expected: 50 }, { cause: "U", expected: 60 }] as const)("prices an unknown controller under $cause once, preserving independent facts", ({ cause, expected }) => {
    const gap = createV9FactGapV3({
      gapId: `controller:${cause}`, reasonCode: "unresolved-control-identity", ownerDomain: "control",
      policyRuleId: "control.controller", observationState: "bounded-unknown", responsibility: "unresearched",
      path: { kind: "local-component", componentKey: "control:authority:synthetic" }, message: "Controller review gap.",
      causeProof: cause === "U" ? { cause: "U", reason: "not-yet-researched", evidenceRefIds: [] } : {
        cause: "C", classificationId: "controller:research", proofOrigin: "typed-review", reviewedAt: "2026-10-01",
        assertion: "researched-nondisclosure", evidenceRefIds: ["controller:source"],
        rationale: "Current primary documentation does not disclose the effective controller.",
        sources: [{ url: "https://example.com/controller", location: "Controller", excerpt: "Controller is undisclosed.", assertion: "Effective controller is not disclosed." }],
      },
    });
    const status = { ...boundedUnknown(), gapIds: [gap.gapId] };
    const row = unbounded({ authority: null, status, factorStatuses: { authority: status } });
    const mint = makeReviewedMintInput(row.controlKey, { reconciliation: "none", supervision: "none" });
    expect(evaluate({ facts: facts([row], { gaps: [gap] }), mint }).score).toBe(expected);
    expect(evaluate({ facts: facts([row], { gaps: [gap] }), mint: { ...mint, reconciliation: "continuous" } }).score).toBe(expected + 15);
  });
});

describe("independent authority proofs and incident recovery", () => {
  it("separates verified quorum and unavoidable delay from public governance", () => {
    const scope = reviewedScope();
    Object.assign(scope.paths[0]!, { capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded", unavoidableDelaySec: 172800 });
    const row = control("authority:delayed", "mint", {
      executionScope: scope, executionScopeComplete: true, capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded", delaySec: 172800,
    });
    const mint = makeReviewedMintInput(row.controlKey);
    expect(gradeEconomicControlAuthority(row, mint, SEMANTIC_POLICY)).toBe(70);
    expect(gradeEconomicControlAuthority({ ...row, executionScopeComplete: false }, mint, SEMANTIC_POLICY)).toBe(65);
    const governor = {
      ...row, authority: { authorityKey: SCOPE_CONTROLLER, model: "governance" as const, threshold: null },
      issuanceGovernance: completeIssuanceGovernance(SCOPE_CONTROLLER, {
        minUnavoidableDelaySec: 172800,
        votingPower: "past-block-checkpoint" as const,
        nonGovernorUnboundedPathKeys: [],
        votingControl: makeCompiledVotingControl(),
      }),
    };
    expect(gradeEconomicControlAuthority(governor, mint, SEMANTIC_POLICY)).toBe(75);
    expect(gradeEconomicControlAuthority({ ...governor, issuanceGovernance: { ...governor.issuanceGovernance, minUnavoidableDelaySec: 0 } }, mint, SEMANTIC_POLICY)).toBe(65);
    expect(gradeEconomicControlAuthority({ ...governor, issuanceGovernance: { ...governor.issuanceGovernance, votingControl: makeCompiledVotingControl({ qualified: false }) } }, mint, SEMANTIC_POLICY)).toBe(60);
  });

  it.each([
    [undefined, 55], [0, 55], [365, 55], [365.5, 55 + 45 * 0.5 / 365], [547.5, 77.5], [730, 90], [2555, 90],
  ] as const)("relaxes resolved authority history on the loss clock at day %s", (ageDays, expected) => {
    const row = control("authority:history", "mint", { incidentState: "resolved" });
    const mint = makeReviewedMintInput(row.controlKey, { reconciliation: "continuous", supervision: "prudential" });
    expect(evaluate({ facts: facts([row]), mint, ...(ageDays === undefined ? {} : { resolvedIncidentAgeDays: ageDays }) }).score).toBeCloseTo(expected);
  });

  it("never decays an active compromise or improves an independently weaker authority", () => {
    const row = control("authority:history", "mint", { incidentState: "active" });
    const mint = makeReviewedMintInput(row.controlKey);
    expect(evaluate({ facts: facts([row]), mint, resolvedIncidentAgeDays: 2555 }).score).toBe(25);
    expect(evaluate({ facts: facts([{ ...row, incidentState: "resolved" }]), mint, resolvedIncidentAgeDays: 730 }).score).toBe(65);
  });
});

describe("owner Control rules", () => {
  it("prices privileged pricing and savings-rate setters on the right ladder", () => {
    const priv = evaluate({ oracle: { status: requiredKnown("oracle"), tier: "privileged-internal-pricing", liquidationBranchesApplicable: false, branches: [] } });
    expect(priv).toMatchObject({ score: 45, state: "rated", reasons: [] });
    expect(comp(priv, "oracle")).toMatchObject({ posture: "privileged-internal-pricing", score: 45, binding: true });

    const ref = "authority:savings-governor";
    const setter = control("mint:savings-rate", "mint", {
      authority: { authorityKey: ref, model: "contract", threshold: null },
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
      issuanceGovernance: completeIssuanceGovernance(ref, {
        minUnavoidableDelaySec: 172800,
        votingPower: "past-block-checkpoint",
        nonGovernorUnboundedPathKeys: [],
        votingControl: makeCompiledVotingControl(),
      }),
    });
    const mint = makeReviewedMintInput(setter.controlKey);
    const oracle = { status: requiredKnown("savings-rate"), tier: "privileged-internal-pricing" as const, pricingKind: "savings-rate" as const, liquidationBranchesApplicable: false, branches: [] };
    const result = evaluate({ facts: facts([setter]), mint, oracle });
    expect(result).toMatchObject({ score: 75, oracleApplicability: "not-applicable" });
    expect(result.components.filter((r) => r.kind === "oracle")).toEqual([]);
    expect(result.components.filter((r) => r.kind === "mint")).toEqual([expect.objectContaining({ score: 75, controlKeys: [setter.controlKey] })]);
    expect(evaluate({ facts: facts([{ ...setter, issuanceGovernance: undefined }]), mint, oracle }).score).toBe(60);
    expect(evaluate({ facts: facts([{ ...setter, issuanceGovernance: { ...setter.issuanceGovernance!, minUnavoidableDelaySec: 0, nonGovernorUnboundedPathKeys: ["bypass"] } }]), mint, oracle }).score).toBe(60);

    const absentSetter = evaluate({ oracle });
    expect(absentSetter).toMatchObject({ score: 60, oracleApplicability: "not-applicable" });
    expect(absentSetter.components).toContainEqual(expect.objectContaining({ componentKey: "mint:savings-rate", kind: "mint", score: 60, cause: "U" }));
    expect(comp(absentSetter, "oracle")).toBeUndefined();

    const unapprovedOracle = evaluate({ oracle: { ...oracle, status: boundedUnknown("savings-rate") } });
    expect(unapprovedOracle.oracleApplicability).toBe("required");
    expect(unapprovedOracle.components).toContainEqual(expect.objectContaining({ kind: "oracle", score: 60, cause: "U" }));
  });

  it.each(["contract", "governance"] as const)("does not infer governance credit from a %s authority label or recorded delay", (model) => {
    const row = control("mint:unproved-governor", "mint", {
      authority: { authorityKey: "authority:unproved", model, threshold: null }, delaySec: 172800,
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
    });
    expect(evaluate({ facts: facts([row]), mint: makeReviewedMintInput(row.controlKey) }).score).toBe(60);
  });

  it.each(["prudential", "none"] as const)("separates a disclosed internal mint ledger from reserve assurance under %s supervision", (supervision) => {
    const mintControl = control("mint:issuer", "mint", {
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
      authority: { authorityKey: "authority:issuer", model: "issuer-backend", threshold: null }, delaySec: null,
    });
    const before = evaluate({ facts: facts([mintControl]), mint: makeReviewedMintInput(mintControl.controlKey, { reconciliation: "unknown", supervision }) });
    const after = evaluate({ facts: facts([mintControl]), mint: makeReviewedMintInput(mintControl.controlKey, { reconciliation: "internal-ledger", supervision }) });
    expect(before.reasons).toContainEqual(expect.objectContaining({ code: "mint-control-question", path: "mint:reconciliation" }));
    expect(after.reasons.some((r) => r.code === "mint-control-question")).toBe(false);
    expect(after.score).toBe(before.score);
    expect(comp(after, "mint")).toMatchObject({ posture: supervision === "prudential" ? "unbounded-reconciled" : "unbounded-adverse", score: supervision === "prudential" ? 75 : 60 });

    const compromised = evaluate({ facts: facts([{ ...mintControl, incidentState: "active" }]), mint: makeReviewedMintInput(mintControl.controlKey, { reconciliation: "internal-ledger", supervision }) });
    expect(comp(compromised, "mint")).toMatchObject({ posture: "compromised", score: 25 });
    expect(compromised.structuralFailures).toContainEqual(expect.objectContaining({ kind: "centralized-mint", severity: "critical" }));
  });

  it("applies disclosed issuer ledger processes to native siblings without removing single-key risk", () => {
    const evm = control("mint:evm", "mint", { capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded", authority: { authorityKey: "authority:evm", model: "multisig", threshold: { required: 3, total: 5 } }, delaySec: null });
    const backend = { ...evm, controlKey: "mint:algorand", authority: { authorityKey: "authority:algorand", model: "issuer-backend" as const, threshold: null } };
    const singleKey = { ...backend, controlKey: "mint:xrpl", authority: { authorityKey: "authority:xrpl", model: "eoa" as const, threshold: null } };
    const controls = facts([evm, backend, singleKey]);
    const before = evaluate({ facts: controls, mint: makeReviewedMintInput(evm.controlKey, { reconciliation: "unknown", supervision: "prudential" }) });
    expect(before.reasons).toContainEqual(expect.objectContaining({ code: "mint-control-question", controlKey: backend.controlKey }));
    const after = evaluate({ facts: controls, mint: makeReviewedMintInput(evm.controlKey, { reconciliation: "internal-ledger", supervision: "prudential" }) });
    expect(after.reasons.some((r) => r.code === "mint-control-question")).toBe(false);
    expect(after.score).toBe(65);
    expect(after.score).toBe(before.score);
    expect(after.components.find((r) => r.kind === "mint" && r.controlKeys.includes(singleKey.controlKey))).toMatchObject({ posture: "unbounded-reconciled", score: 65, binding: true });
  });

  it.each(["not-applicable", "unknown", "internal-ledger"] as const)("retains recorded adverse mint facts with unresolved review and %s reconciliation", (reconciliation) => {
    const mintControl = control("mint:adverse", "mint", { status: boundedUnknown("control.mint-adverse"), capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded", authority: { authorityKey: "authority:adverse", model: "contract", threshold: null }, delaySec: null });
    const mint = makeReviewedMintInput(mintControl.controlKey, { reconciliation });
    const measured = evaluate({ facts: facts([mintControl]), mint });
    const unresolved = evaluate({ facts: facts([mintControl]), mint: { ...mint, status: boundedUnknown("mint") } });
    expect(unresolved.score).toBe(measured.score);
    expect(comp(unresolved, "mint")).toMatchObject({ posture: "unbounded-adverse", score: 60 });
    expect(unresolved.reasons).toContainEqual(expect.objectContaining({ code: "unresolved-mint-authority" }));
    expect(unresolved.structuralFailures).toContainEqual(expect.objectContaining({ kind: "centralized-mint", severity: "high" }));
  });

  it("retains recorded adverse/quorum/compromised facts and never manufactures adversity from unknown semantics", () => {
    const appControl = control("mint:applicability-gap", "mint", { capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded", authority: { authorityKey: "authority:adverse", model: "contract", threshold: null }, delaySec: null });
    const status = { ...requiredKnown("mint"), applicability: { state: "unresolved" as const, policyRuleId: "mint", rationale: "Unreviewed.", gapId: "gap:mint-applicability" } };
    const appRes = evaluate({ facts: facts([appControl]), mint: makeReviewedMintInput(appControl.controlKey, { status }) });
    expect(comp(appRes, "mint")).toMatchObject({ posture: "unbounded-adverse", score: 60 });
    expect(appRes.reasons).toContainEqual(expect.objectContaining({ code: "mint-control-question" }));

    const boundedCtrl = control("mint:bounded", "mint", { status: boundedUnknown("control.mint-bounded") });
    const boundedRes = evaluate({ facts: facts([boundedCtrl]), mint: makeReviewedMintInput(boundedCtrl.controlKey, { status: boundedUnknown("mint") }) });
    expect(comp(boundedRes, "mint")).toMatchObject({ score: 65 });
    expect(boundedRes.reasons).toContainEqual(expect.objectContaining({ code: "unresolved-mint-authority" }));

    const compCtrl = control("mint:compromised", "mint", { status: boundedUnknown("control.mint-compromised"), incidentState: "active" });
    const compRes = evaluate({ facts: facts([compCtrl]), mint: makeReviewedMintInput(compCtrl.controlKey, { status: boundedUnknown("mint") }) });
    expect(comp(compRes, "mint")).toMatchObject({ posture: "compromised", score: 25 });
    expect(compRes.structuralFailures).toContainEqual(expect.objectContaining({ kind: "centralized-mint", severity: "critical" }));
    expect(compRes.reasons).toContainEqual(expect.objectContaining({ code: "unresolved-mint-authority" }));

    const unkCtrl = control("mint:unknown", "mint", { status: boundedUnknown("control.mint-unknown"), capSemantics: { kind: "unknown", bound: null }, claimImpairment: "unknown" });
    const unkRes = evaluate({ facts: facts([unkCtrl]), mint: makeReviewedMintInput(unkCtrl.controlKey, { status: boundedUnknown("mint") }) });
    expect(comp(unkRes, "mint")).toMatchObject({ posture: "unknown", score: 65 });
    expect(unkRes.structuralFailures.some((f) => f.kind === "centralized-mint")).toBe(false);

    const clearedCtrl = control("mint:cleared", "mint");
    const clearedRes = evaluate({ facts: facts([clearedCtrl]), mint: makeReviewedMintInput(clearedCtrl.controlKey) });
    expect(comp(clearedRes, "mint")).toMatchObject({ posture: "bounded-admin" });
    expect(clearedRes.score).toBeGreaterThan(45);
    expect(clearedRes.structuralFailures.some((f) => f.kind === "centralized-mint")).toBe(false);
  });
});

describe("owner H bounded-stock closure", () => {
  it("keeps downstream accounting trust as a disclosed note, not an extra H Mint gate", () => {
    const ref = "ethereum:0x1234567890123456789012345678901234567890";
    const process = makeOperationalIssuanceProcess({ diagnostics: [{
      code: "external-accounting-trust", gate: "H4", controlRef: ref, pathId: "finite-stock",
      classId: null, memberRef: ref, field: "external-accounting", evidenceRefIds: ["stock-proof"],
    }] });
    const minter = control("mint:bounded-delegation", "mint", {
      authority: { authorityKey: ref, model: "governance", threshold: null },
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded", issuanceProcess: process,
      issuanceGovernance: completeIssuanceGovernance(ref, {
        minUnavoidableDelaySec: 0,
        votingPower: "lock-escrowed",
        nonGovernorUnboundedPathKeys: ["operational#interest"],
        votingControl: makeCompiledVotingControl({ largestSingleControllerShareBps: 10000 }),
      }),
    });
    const mint = makeReviewedMintInput(minter.controlKey, { reconciliation: "none", supervision: "none" });
    const positive = evaluate({ facts: facts([minter]), mint });
    expect(comp(positive, "mint")).toMatchObject({ posture: "unbounded-operationally-governed", score: 60 });
    expect(positive.processDiagnostics).toEqual([]);
    expect(positive.controlFacts![0]!.issuanceProcess?.diagnostics[0]?.code).toBe("external-accounting-trust");

    const negative = evaluate({ facts: facts([{ ...minter, issuanceProcess: { ...process, otherClassesQualified: false } }]), mint });
    expect(comp(negative, "mint")).toMatchObject({ posture: "unbounded-adverse", score: 60 });
    expect(negative.processDiagnostics).toContainEqual(expect.objectContaining({ gate: "H4", code: "economic-reach-unclosed" }));
  });
});

const AUTHORITY_LADDER = V9_CANDIDATE_POLICY_V1.policy.semantic.control.authorityLadder;

describe("V9 mint inventory selection", () => {
  it("retains bounded local paths without binding the global Control pillar", () => {
    const base = control("mint:base", "mint", {
      scope: "deployment", economicLossScope: "deployment", materialSupplyShare: 0.0304,
    });
    const ethereum = control("mint:ethereum", "mint", {
      authority: base.authority,
      scope: "deployment", economicLossScope: "deployment", materialSupplyShare: 0.8192,
      capSemantics: { kind: "raiseable", bound: null },
    });
    for (const controls of [[base, ethereum], [ethereum, base]]) {
      const result = evaluateV9EconomicControl(args({
        facts: facts(controls), mint: makeReviewedMintInput(base.controlKey),
      }));
      const standalone = evaluateV9EconomicControl(args({
        facts: facts([ethereum]), mint: makeReviewedMintInput(ethereum.controlKey),
      }));
      expect(result.score).toBe(standalone.score);
      expect(result.components.filter((row) => row.kind === "mint").every((row) => !row.binding)).toBe(true);
      expect(result.components.find((row) => row.controlKeys.includes(ethereum.controlKey))).toMatchObject({
        binding: false, posture: "partially-bounded-admin", controlKeys: [ethereum.controlKey],
      });
    }
  });

  it("retains proportional pricing for proved deployment-local adverse mint", () => {
    const local = control("mint:local", "mint", {
      scope: "deployment", economicLossScope: "deployment", materialSupplyShare: 0.3,
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
    });
    const root = control("mint:root", "mint");
    const result = evaluateV9EconomicControl(args({
      facts: facts([local, root]), mint: makeReviewedMintInput(local.controlKey),
    }));
    const standalone = evaluateV9EconomicControl(args({
      facts: facts([root]), mint: makeReviewedMintInput(root.controlKey),
    }));
    expect(result.score).toBe(standalone.score);
    expect(result.structuralFailures).toContainEqual(expect.objectContaining({
      kind: "centralized-mint", binding: true, materialSharePct: 30, controlKeys: [local.controlKey],
    }));
  });

  it("does not let an unlinked unresolved material minter disappear", () => {
    const known = control("mint:known", "mint");
    const unknown = control("mint:unknown", "mint", {
      status: boundedUnknown("mint:unknown"), authority: null,
      capSemantics: { kind: "unknown", bound: null }, claimImpairment: "unknown",
    });
    const result = evaluateV9EconomicControl(args({
      facts: facts([known, unknown]), mint: makeReviewedMintInput(known.controlKey),
    }));
    expect(result.reasons).toContainEqual(expect.objectContaining({
      code: "unresolved-mint-authority", controlKey: unknown.controlKey,
    }));
    expect(result.components.find((row) => row.kind === "mint")).toMatchObject({ posture: "unknown" });
  });

  it("leaves a single deployment's score and authority attribution unchanged", () => {
    const minter = control("mint:only", "mint");
    const bridge = control("bridge:unrelated", "bridge");
    const evaluate = (controls: typeof minter[]) => evaluateV9EconomicControl(args({
      facts: facts(controls), mint: makeReviewedMintInput(minter.controlKey),
    }));
    const standalone = evaluate([minter]);
    const combined = evaluate([minter, bridge]);
    expect(combined.components.find((row) => row.componentKey === "mint"))
      .toEqual(standalone.components.find((row) => row.componentKey === "mint"));
    expect(combined.components).toContainEqual(expect.objectContaining({
      componentKey: `mint:bridge:${bridge.controlKey}`, controlKeys: [bridge.controlKey], binding: true,
    }));
    expect(combined.score).toBe(standalone.score);
    const unilateralBridge = { ...bridge,
      authority: { authorityKey: "bridge:unilateral", model: "eoa" as const, threshold: null },
    };
    const weakerBridge = evaluate([minter, unilateralBridge]);
    expect(weakerBridge.components.find((row) => row.componentKey === "mint"))
      .toEqual(standalone.components.find((row) => row.componentKey === "mint"));
    expect(weakerBridge.score).toBe(AUTHORITY_LADDER.singleSigner);
  });
});

describe("economic authority inventory selection", () => {
  it.each(["not-applicable", "none", "unknown", "internal-ledger"] as const)(
    "keeps the weakest effective native topology with %s reconciliation", (reconciliation) => {
      const ref = "ethereum:0x1234567890123456789012345678901234567890";
      const operational = control("mint:operational", "mint", {
        authority: { authorityKey: ref, model: "governance", threshold: null },
        capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
        issuanceProcess: makeOperationalIssuanceProcess(),
        issuanceGovernance: { coverage: "complete", incompleteReasons: [], governorAuthorityKey: ref,
          decisionRule: "affirmative-vote", minUnavoidableDelaySec: 0, votingPower: "lock-escrowed",
          vetoQuorumBps: null, vetoOverride: null, enumerable: true, nonGovernorUnboundedPathKeys: ["operational#interest"],
          votingControl: makeCompiledVotingControl(), diagnostics: [] },
      });
      const governed = { ...operational, issuanceProcess: undefined, issuanceGovernance: {
        ...operational.issuanceGovernance!, minUnavoidableDelaySec: 172800, nonGovernorUnboundedPathKeys: [],
      } };
      const vetoGuarded = { ...governed, issuanceGovernance: { ...governed.issuanceGovernance,
        decisionRule: "minority-veto" as const, minUnavoidableDelaySec: 1209600, vetoQuorumBps: 200, vetoOverride: "none" as const,
      } };
      const discretionary = { ...operational, controlKey: "mint:council", issuanceProcess: undefined, issuanceGovernance: undefined };
      const bridge = control("bridge:external", "bridge", { capabilities: ["mint", "bridge-mint"],
        capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded" });
      for (const [qualified, score] of [
        [operational, AUTHORITY_LADDER.opaqueController],
        [governed, AUTHORITY_LADDER.governanceTimelock],
        [vetoGuarded, AUTHORITY_LADDER.governanceTimelock],
      ] as const) {
        const mint = makeReviewedMintInput(qualified.controlKey, { reconciliation, supervision: "none" });
        const positive = evaluateV9EconomicControl(args({ facts: facts([qualified, bridge]), mint }));
        expect(positive.components.find((component) => component.componentKey === "mint")).toMatchObject({
          score, controlKeys: [qualified.controlKey],
        });
        for (const controls of [[qualified, discretionary, bridge], [bridge, discretionary, qualified]]) {
          const result = evaluateV9EconomicControl(args({ facts: facts(controls), mint }));
          expect(result.components.find((component) => component.kind === "mint")).toMatchObject({
            score: AUTHORITY_LADDER.opaqueController, controlKeys: [discretionary.controlKey],
          });
          expect(result.structuralFailures).toContainEqual(expect.objectContaining({
            kind: "centralized-mint", severity: "high", controlKeys: [discretionary.controlKey],
          }));
        }
      }
    },
  );

  it("keeps unbounded native ties canonical and prefers binding global rows over deployment-local ties", () => {
    const first = control("mint:a", "mint", {
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
    });
    const second = { ...first, controlKey: "mint:z" };
    const local = { ...first, controlKey: "mint:0-local", scope: "deployment" as const,
      economicLossScope: "deployment" as const, materialSupplyShare: 0.03 };
    for (const controls of [[first, second, local], [local, second, first]]) {
      const result = evaluateV9EconomicControl(args({ facts: facts(controls),
        mint: makeReviewedMintInput(second.controlKey, { reconciliation: "unknown", supervision: "none" }),
      }));
      expect(result.components.find((component) => component.componentKey === "mint")).toMatchObject({
        score: AUTHORITY_LADDER.quorum, binding: true, controlKeys: [first.controlKey],
      });
      expect(result.components).toContainEqual(expect.objectContaining({
        componentKey: `mint:deployment:${local.controlKey}`, binding: false, controlKeys: [local.controlKey],
      }));
    }
  });
});

describe("V9 mint posture bands", () => {
  it("bands every derived posture except the unresolved one", () => {
    expect(resolveV9MintPostureBand("none-resolved")).toBe("hardened");
    expect(resolveV9MintPostureBand("bounded-admin")).toBe("hardened");
    expect(resolveV9MintPostureBand("partially-bounded-admin")).toBe("governed");
    expect(resolveV9MintPostureBand("unbounded-governed")).toBe("governed");
    expect(resolveV9MintPostureBand("unbounded-veto-guarded")).toBe("governed");
    expect(resolveV9MintPostureBand("unbounded-operationally-governed")).toBe("governed");
    expect(resolveV9MintPostureBand("unbounded-reconciled")).toBe("managed");
    expect(resolveV9MintPostureBand("concentrated-admin")).toBe("concentrated");
    expect(resolveV9MintPostureBand("collateral-gated")).toBe("concentrated");
    expect(resolveV9MintPostureBand("unbounded-adverse")).toBe("exposed");
    expect(resolveV9MintPostureBand("compromised")).toBe("exposed");
    expect(resolveV9MintPostureBand("unknown")).toBeNull();
    for (const posture of MINT_AUTHORITY_POSTURE_VALUES) {
      if (posture !== "unknown" && posture !== "none-resolved-mint") expect(resolveV9MintPostureBand(posture)).not.toBeNull();
    }
  });

  it("renders NR rather than guessing for absent or unrecognized postures", () => {
    expect(resolveV9MintPostureBand(null)).toBeNull();
    expect(resolveV9MintPostureBand(undefined)).toBeNull();
    expect(resolveV9MintPostureBand("a-posture-from-a-newer-publication")).toBeNull();
    for (const prototypeName of ["constructor", "toString", "__proto__"]) {
      expect(resolveV9MintPostureBand(prototypeName)).toBeNull();
      expect(curatedMintPostureBand(prototypeName as MintAuthorityPosture)).toBeNull();
    }
  });

  it.each(["unbounded-reconciliation-unknown", "unbounded-unreconciled"])(
    "does not reinterpret retired posture %s as an active band",
    (posture) => {
      expect(MINT_AUTHORITY_POSTURE_VALUES).not.toContain(posture);
      expect(resolveV9MintPostureBand(posture)).toBeNull();
      expect(curatedMintPostureBand(posture as MintAuthorityPosture)).toBeNull();
      expect(isNoPrivilegedMintPosture(posture)).toBe(false);
      expect(isNoPrivilegedMintChainPosture(posture)).toBe(false);
      expect(isFragileMintPosture(posture)).toBe(false);
      expect(isUnboundedMintPosture(posture)).toBe(false);
    },
  );

});

describe("mint posture predicates", () => {
  // These predicates are the single source of posture set membership for every
  // engine (V9 bands, DDR structural class, DDR K1/R1). The exhaustiveness case
  // below is deliberately total over `MINT_AUTHORITY_POSTURE_VALUES`, so adding
  // a new posture fails here first and forces an explicit set decision rather
  // than a silent fall-through at each consumer.
  const expected: Record<
    (typeof MINT_AUTHORITY_POSTURE_VALUES)[number],
    { noPrivilegedMint: boolean; noPrivilegedMintChain: boolean; fragile: boolean; unbounded: boolean }
  > = {
    "none-resolved": { noPrivilegedMint: true, noPrivilegedMintChain: true, fragile: false, unbounded: false },
    "none-resolved-mint": { noPrivilegedMint: true, noPrivilegedMintChain: false, fragile: false, unbounded: false },
    "bounded-admin": { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: false, unbounded: false },
    "partially-bounded-admin": {
      noPrivilegedMint: false,
      noPrivilegedMintChain: false,
      fragile: false,
      unbounded: false,
    },
    "unbounded-reconciled": { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: true, unbounded: true },
    "unbounded-governed": { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: true, unbounded: true },
    "unbounded-veto-guarded": { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: true, unbounded: true },
    "unbounded-operationally-governed": { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: true, unbounded: true },
    "concentrated-admin": { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: true, unbounded: false },
    "collateral-gated": { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: true, unbounded: false },
    "unbounded-adverse": {
      noPrivilegedMint: false,
      noPrivilegedMintChain: false,
      fragile: true,
      unbounded: true,
    },
    compromised: { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: true, unbounded: true },
    unknown: { noPrivilegedMint: false, noPrivilegedMintChain: false, fragile: false, unbounded: false },
  };

  it("classifies every posture in the curated vocabulary", () => {
    for (const posture of MINT_AUTHORITY_POSTURE_VALUES) {
      expect({
        posture,
        noPrivilegedMint: isNoPrivilegedMintPosture(posture),
        noPrivilegedMintChain: isNoPrivilegedMintChainPosture(posture),
        fragile: isFragileMintPosture(posture),
        unbounded: isUnboundedMintPosture(posture),
      }).toEqual({ posture, ...expected[posture] });
    }
  });

  it("answers false for absent and unrecognized postures", () => {
    for (const value of [null, undefined, "", "future-posture"]) {
      expect(isNoPrivilegedMintPosture(value)).toBe(false);
      expect(isNoPrivilegedMintChainPosture(value)).toBe(false);
      expect(isFragileMintPosture(value)).toBe(false);
      expect(isUnboundedMintPosture(value)).toBe(false);
    }
  });

});

describe("V9 curated mint posture queue", () => {
  it("requires a complete publication with rated coverage before certifying a clear queue", async () => {
    const { runV9MintPostureQueueCli } = await import("../../../scripts/maintenance/generate-safety-score-v9-mint-posture-queue");
    const { makeReportCardsV9Card, makeReportCardsV9Response } = await import("../../test-utils/report-cards-v9");
    const card = makeReportCardsV9Card({ id: "fixture-usd" });
    const payload = (cards: typeof card[]) => makeReportCardsV9Response({
      safetyScoreIdentity: {
        model: "v9", schemaVersion: 1, methodologyVersion: "9.0", policyId: "safety-score-v9",
        policyDigest: "a".repeat(64), evaluationBuildDigest: "b".repeat(64),
        baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`, publicationGenerationId: "report-cards:v9:fixture",
      },
      defaultUpdatedAt: 1, asOfSec: 1, source: { candidateId: "candidate", factSetDigest: "c".repeat(64),
        resultDigest: "d".repeat(64), sourceGenerations: { reportCards: "fixture" } },
    }, makeReportCardsV9Card, { cards });
    const writeText = vi.fn();
    const run = (input: unknown) => runV9MintPostureQueueCli(["--replay", "in", "--output", "out", "--require-clear"],
      { readJson: () => input, writeText, stdout: { write: vi.fn() } });
    for (const input of [{ cards: [card] }, payload([]), payload([card, card]), payload([{ ...card, breakdowns: null }]),
      { pipeline: { candidate: payload([card]) } }]) {
      expect(() => run(input)).toThrow(/--require-clear/);
    }
    expect(writeText).not.toHaveBeenCalled();
    expect(run(payload([card]))?.reviewedAssetCount).toBe(1);
  });

  it("buckets NR cards instead of counting them as derived-unresolved", () => {
    const queue = buildV9CuratedMintPostureQueue([
      { assetId: "z-nr", curatedPosture: "bounded-admin", derivedPosture: null, publishesBreakdowns: false },
      { assetId: "a-nr", curatedPosture: "unknown", derivedPosture: null, publishesBreakdowns: false },
      // Same absent derivation, but the card *is* rated: still a real disagreement.
      { assetId: "rated-unresolved", curatedPosture: "bounded-admin", derivedPosture: null },
    ]);
    expect(queue.nrCards).toEqual(["a-nr", "z-nr"]);
    expect(queue.entries.map((entry) => [entry.assetId, entry.disagreement])).toEqual([
      ["rated-unresolved", "derived-unresolved"],
    ]);
  });

  it("keeps technical gaps out of issuer NR and does not hide partial rated disagreements", () => {
    const queue = buildV9CuratedMintPostureQueue([
      { assetId: "technical", curatedPosture: "bounded-admin", derivedPosture: "unknown", ratingStatus: "pipeline-gap", publishesBreakdowns: true },
      { assetId: "issuer", curatedPosture: "bounded-admin", derivedPosture: null, ratingStatus: "not-rated", publishesBreakdowns: false },
      { assetId: "partial-rated", curatedPosture: "bounded-admin", derivedPosture: "concentrated-admin", ratingStatus: "rated", publishesBreakdowns: true },
    ]);
    expect(queue.pipelineGapCards).toEqual(["technical"]);
    expect(queue.nrCards).toEqual(["issuer"]);
    expect(queue.entries).toEqual([expect.objectContaining({ assetId: "partial-rated", disagreement: "curated-optimistic" })]);
  });

});
