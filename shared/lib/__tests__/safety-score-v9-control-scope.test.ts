import { describe, expect, it } from "vitest";
import { compileReviewedControlScope, compileReviewedMintControlScopes, computeV1005AuthorityStateHash, effectiveAuthoritySignatureRequirement, minimumWeightedSignatures, partialControlScopeSemantics, reviewedControlScopeSemantics, v1005ProofIsClosed } from "../safety-score-v9/control-scope";
import { gradeEconomicControlAuthority } from "../safety-score-v9/control-mint-grade";
import { evaluateV9EconomicControl } from "../safety-score-v9/control";
import { deriveV9MintPosture } from "../safety-score-v9/control-primitives";
import {
  V9ControlExecutionScopeSchema,
  V9InProcessControlExecutionScopeSchema,
  admitV9ControlExecutionScopeBatch,
  createV9ControlExecutionScopeRootReuse,
  isV9AdmittedControlExecutionScope,
  V9WeightedQuorumSchema,
  type V9ControlExecutionScope,
  type V1005ExecutionCertificates,
} from "../../types/safety-score-v9-control-scope";
import { type MintAuthorityProfile, MintAuthorityProfileSchema } from "../../types/stablecoin-meta-control-schemas";
import { V9_CANDIDATE_POLICY_V1, loadV9MethodologyPolicy } from "../safety-score-v9/policy";
import { buildV9DependencyEvaluationPlan } from "../safety-score-v9/dependencies";
import { minimalAsset } from "./safety-score-v9-facts.fixture-support";
import { boundedUnknown, makeDeploymentControl, makeEconomicControlArgs, makeEconomicControlFacts, makeReviewedMintInput } from "./safety-score-v9-fixtures.test-support";
import { reviewedScope, suiWeightedQuorum, weightedQuorum, SCOPE_CLOCK, SCOPE_CONTROLLER } from "./safety-score-v9-control-scope.test-support";
import type { V9DeploymentControlFactV2 } from "../../types/safety-score-v9-facts";
import { V9ControlCapabilitySchema } from "../../types/safety-score-v9-fact-input-primitives";

const authorityQuality = (control: V9DeploymentControlFactV2) =>
  gradeEconomicControlAuthority(control, makeReviewedMintInput(control.controlKey), V9_CANDIDATE_POLICY_V1.policy.semantic);
const compile = (scope = reviewedScope(), controller = SCOPE_CONTROLLER, clock = SCOPE_CLOCK) => compileReviewedControlScope(scope, controller, "alpha", clock, 90 * 86400);

describe("V10 exact authority scope", () => {
  it("reuses only structurally identical admitted book roots in one call-local cache", () => {
    const reuse = createV9ControlExecutionScopeRootReuse();
    const raw = reviewedScope();
    expect(() => reuse(raw)).toThrow("immutable admission");
    const first = V9InProcessControlExecutionScopeSchema.parse(raw);
    const equal = V9InProcessControlExecutionScopeSchema.parse(structuredClone(raw));
    expect(reuse(first)).toBe(first);
    expect(reuse(equal)).toBe(first);
    const changed = V9InProcessControlExecutionScopeSchema.parse(reviewedScope({ reviewer: "different-reviewer" }));
    expect(reuse(changed)).toBe(changed);
    expect(createV9ControlExecutionScopeRootReuse()(equal)).toBe(equal);
    expect(Object.isFrozen(raw)).toBe(false);
  });

  it("strictly admits a scope batch with shared equal subtrees and rejects any invalid unbranded root", () => {
    const first = reviewedScope(), second = reviewedScope({ controllerDeployment: "ethereum:0x2222222222222222222222222222222222222222" });
    const [a, b, duplicate] = admitV9ControlExecutionScopeBatch([first, second, structuredClone(first)]);
    expect(a).not.toBe(first);
    expect(a).not.toBe(b);
    expect(a).toBe(duplicate);
    expect(a!.paths).toBe(b!.paths);
    expect(a!.closure).toBe(b!.closure);
    expect(V9InProcessControlExecutionScopeSchema.parse(a)).toBe(a);
    expect(isV9AdmittedControlExecutionScope(a)).toBe(true);
    expect(Object.isFrozen(a!.paths[0])).toBe(true);
    expect(Object.isFrozen(first)).toBe(false);
    const [readmittedA, readmittedB] = admitV9ControlExecutionScopeBatch([a, b]);
    expect(readmittedA).toBe(a);
    expect(readmittedB).toBe(b);
    const invalid = structuredClone(b!);
    invalid.paths[0]!.permissionChangeRefs = ["missing-path"];
    expect(() => admitV9ControlExecutionScopeBatch([first, invalid])).toThrow();
    expect(() => admitV9ControlExecutionScopeBatch([a, Object.freeze(invalid)])).toThrow();
    expect(isV9AdmittedControlExecutionScope(first)).toBe(false);
  });

  it("retains strictly admitted immutable scope identity without accepting altered external copies", () => {
    const raw = reviewedScope();
    const admitted = V9InProcessControlExecutionScopeSchema.parse(raw);
    expect(admitted).not.toBe(raw);
    expect(Object.isFrozen(admitted.paths[0])).toBe(true);
    expect(Reflect.set(admitted.paths[0]!, "permissionChangeRefs", ["missing-path"])).toBe(false);
    expect(V9InProcessControlExecutionScopeSchema.parse(admitted)).toBe(admitted);
    const copied = structuredClone(admitted);
    expect(V9InProcessControlExecutionScopeSchema.parse(copied)).not.toBe(copied);
    copied.paths[0]!.permissionChangeRefs = ["missing-path"];
    expect(V9InProcessControlExecutionScopeSchema.safeParse(copied).success).toBe(false);
    expect(V9ControlExecutionScopeSchema.safeParse(copied).success).toBe(false);
  });

  it("keeps chain-qualified identity and rejects changed runtime/signers, stale and future review relief", () => {
    expect(compile().complete).toBe(true);
    expect(compile(reviewedScope(), SCOPE_CONTROLLER.replace("ethereum", "arbitrum")).complete).toBe(false);
    for (const changed of [{ runtimeIdentity: "runtime-b" }, { signerIdentity: "signers-b" }]) {
      const scope = reviewedScope(); scope.observedState = { ...scope.observedState, ...changed };
      expect(compile(scope).complete).toBe(false);
    }
    expect(compile(reviewedScope(), SCOPE_CONTROLLER, Date.parse("2026-11-01") / 1000).complete).toBe(false);
    expect(compile(reviewedScope(), SCOPE_CONTROLLER, Date.parse("2026-09-30") / 1000).complete).toBe(false);
  });

  it("preserves legacy posture for partial equivalent facts and retains newly verified adverse reach", () => {
    const scope = reviewedScope({ inventory: "partial", confidence: "partial" });
    const legacy = makeDeploymentControl("mint", "mint", { capSemantics: scope.paths[0]!.capSemantics, claimImpairment: "bounded", authority: { authorityKey: SCOPE_CONTROLLER, model: "contract", threshold: null } });
    const mint = makeReviewedMintInput(legacy.controlKey);
    const partial = { ...legacy, executionScope: scope, executionScopeComplete: false, ...partialControlScopeSemantics(legacy, compile(scope)) };
    const evaluate = (control: typeof legacy) => evaluateV9EconomicControl(makeEconomicControlArgs({ facts: makeEconomicControlFacts([control]), mint }));
    expect(evaluate(partial).score).toBe(evaluate(legacy).score);
    expect(evaluate(partial).reasons).toEqual(evaluate(legacy).reasons);
    scope.paths[0]!.capSemantics = { kind: "unbounded", bound: null };
    scope.paths[0]!.claimImpairment = "unbounded";
    const adverse = { ...partial, ...partialControlScopeSemantics(legacy, compile(scope)) };
    expect(deriveV9MintPosture(adverse, mint, false, V9_CANDIDATE_POLICY_V1.policy.semantic)).toBe("unbounded-adverse");
    expect(adverse.capSemantics.kind).toBe("unbounded");
    scope.paths[0]!.activation = "disabled-final";
    const disabledPartial = { ...partial, ...partialControlScopeSemantics(legacy, compile(scope)) };
    expect(deriveV9MintPosture(disabledPartial, mint, false, V9_CANDIDATE_POLICY_V1.policy.semantic)).toBe("unbounded-adverse");
    expect(evaluate(disabledPartial).score).toBe(evaluate(adverse).score);
    scope.inventory = "complete"; scope.confidence = "verified";
    expect(reviewedControlScopeSemantics(compile(scope).paths).claimImpairment).toBe("none");
  });

  it("removes only certified final-disabled issuance and keeps disabled-reactivatable and partial remainders", () => {
    const scope = reviewedScope(); scope.paths[0]!.activation = "disabled-final";
    expect(compile(scope).paths).toEqual([]);
    scope.inventory = "partial"; scope.confidence = "partial";
    expect(compile(scope).paths.map((path) => path.id)).toEqual(["issuance"]);
    scope.paths[0]!.activation = "disabled-reactivatable";
    expect(compile(scope).paths[0]!.capabilities).toContain("mint");
    scope.paths[0]!.reactivationRefs = ["missing-admin"];
    expect(V9ControlExecutionScopeSchema.safeParse(scope).success).toBe(false);
  });

  it("requires fixed counterfactual initialization while retaining latent mint", () => {
    const scope = reviewedScope(); const path = scope.paths[0]!;
    path.activation = "counterfactual";
    path.counterfactual = { factoryDeployment: "ethereum:0x2222222222222222222222222222222222222222", factoryRuntimeIdentity: "factory-runtime", runtimeIdentity: "safe-runtime", create2Address: SCOPE_CONTROLLER, create2Salt: `0x${"00".repeat(32)}`, initializerCalldata: "0x1234", initializationIdentity: "fixed-init", fixedInitialization: true, owners: ["0x3333333333333333333333333333333333333333", "0x4444444444444444444444444444444444444444", "0x5555555555555555555555555555555555555555"], threshold: 2, modules: [], fallbackHandler: null, accountStatePin: scope.pin };
    expect(compile(V9ControlExecutionScopeSchema.parse(scope)).paths[0]!.capabilities).toContain("mint");
    expect(V9ControlExecutionScopeSchema.safeParse({ ...scope, paths: [{ ...path, counterfactual: { ...path.counterfactual, fixedInitialization: false } }] }).success).toBe(false);
    path.counterfactual.factoryDeployment = path.counterfactual.factoryDeployment.replace("ethereum", "base");
    expect(V9ControlExecutionScopeSchema.safeParse(scope).success).toBe(false);
  });

  it("classifies exhaustive module noninterference without a separate numeric adjustment", () => {
    const scope = reviewedScope();
    const other: V9ControlExecutionScope["paths"][number] = { ...scope.paths[0]!, id: "other-product", reach: "other-liability", affectedLiabilityIds: ["beta"] };
    scope.paths.push(other);
    scope.extensions!.entries = [{ deployment: "ethereum:0x2222222222222222222222222222222222222222", runtimeIdentity: "module-runtime", kind: "module", pathRefs: [other.id], mutableReachClosed: true }];
    const proof = compile(scope);
    const control = makeDeploymentControl("mint", "mint", { executionScope: scope, executionScopeComplete: proof.complete, moduleImpact: proof.moduleImpact, modulesOrGuards: "present", authority: { authorityKey: SCOPE_CONTROLLER, model: "contract", threshold: null } });
    expect(proof.moduleImpact).toBe("verified-noninterfering");
    expect(authorityQuality(control)).toBe(authorityQuality({ ...control, modulesOrGuards: "none-detected" }));
    other.reach = "root"; other.affectedLiabilityIds = ["alpha"];
    const relevant = compile(scope);
    expect(relevant.moduleImpact).toBe("relevant");
    scope.extensions!.exhaustive = false;
    expect(compile(scope).moduleImpact).toBe("relevant");
  });

  it("recognizes proven module reach before partial inventory and mutable-closure guards", () => {
    const scope = reviewedScope({ inventory: "partial", confidence: "partial" });
    scope.closure.mutableTargets = false;
    scope.extensions = {
      exhaustive: false, paginationEnd: null, sourceRuntimeCorrespondence: false,
      entries: [
        { deployment: "ethereum:0x2222222222222222222222222222222222222222", runtimeIdentity: "unsearched-module-runtime", kind: "module", pathRefs: [], mutableReachClosed: false },
        { deployment: "ethereum:0x3333333333333333333333333333333333333333", runtimeIdentity: "proven-module-runtime", kind: "module", pathRefs: ["issuance"], mutableReachClosed: false },
      ],
    };
    const proof = compile(scope);
    expect(proof.complete).toBe(false);
    expect(proof.moduleImpact).toBe("relevant");
    const control = makeDeploymentControl("mint", "mint", { executionScope: scope, executionScopeComplete: proof.complete, moduleImpact: proof.moduleImpact, modulesOrGuards: "present" });
    expect(authorityQuality(control)).toBe(authorityQuality({ ...control, modulesOrGuards: "unknown" }));
    expect(authorityQuality(control)).toBe(authorityQuality({ ...control, moduleImpact: "unresolved" }));
    expect(compile(scope, SCOPE_CONTROLLER, Date.parse("2026-11-01") / 1000).moduleImpact).toBe("unresolved");
    expect(compile(scope, SCOPE_CONTROLLER, Date.parse("2026-09-30") / 1000).moduleImpact).toBe("unresolved");
    expect(compile(scope, SCOPE_CONTROLLER.replace("ethereum", "arbitrum")).moduleImpact).toBe("unresolved");
    for (const changed of [{ runtimeIdentity: "runtime-b" }, { signerIdentity: "signers-b" }]) {
      expect(compile({ ...scope, observedState: { ...scope.observedState, ...changed } }).moduleImpact).toBe("unresolved");
    }
  });

  it("keeps partial inventories without positively proven module reach unresolved and score-neutral", () => {
    const scope = reviewedScope({ inventory: "partial", confidence: "partial" });
    scope.extensions!.entries = [{ deployment: "ethereum:0x2222222222222222222222222222222222222222", runtimeIdentity: "module-runtime", kind: "module", pathRefs: ["issuance"], mutableReachClosed: false }];
    const path = scope.paths[0]!;
    for (const reach of ["unknown", "other-liability"] as const) {
      path.reach = reach; path.affectedLiabilityIds = ["beta"];
      const proof = compile(scope);
      expect(proof.moduleImpact).toBe("unresolved");
      const legacy = makeDeploymentControl("mint", "mint", { modulesOrGuards: "unknown" });
      expect(authorityQuality({ ...legacy, executionScope: scope, executionScopeComplete: proof.complete, moduleImpact: proof.moduleImpact })).toBe(authorityQuality(legacy));
    }
    path.reach = "root"; path.activation = "unknown";
    expect(compile(scope).moduleImpact).toBe("unresolved");
    path.activation = "disabled-final";
    expect(compile(scope).moduleImpact).toBe("unresolved");
    path.activation = "active"; scope.confidence = "unknown";
    expect(compile(scope).moduleImpact).toBe("unresolved");
    scope.extensions!.entries = [];
    expect(compile(scope).moduleImpact).toBe("unresolved");
  });

  it("does not mistake unknown transitive reach for positive module proof", () => {
    const scope = reviewedScope({ inventory: "partial", confidence: "partial" });
    const other = { ...scope.paths[0]!, id: "other-product", reach: "other-liability" as const, affectedLiabilityIds: ["beta"], upgradeRefs: ["issuance"] };
    scope.paths.push(other);
    scope.extensions!.entries = [{ deployment: "ethereum:0x2222222222222222222222222222222222222222", runtimeIdentity: "module-runtime", kind: "module", pathRefs: [other.id], mutableReachClosed: false }];
    scope.paths[0]!.reach = "unknown";
    expect(compile(scope).moduleImpact).toBe("unresolved");
    scope.paths[0]!.reach = "root";
    expect(compile(scope).moduleImpact).toBe("relevant");
  });

  it("excludes another liability's deployment paths unless a proved reference reaches this liability", () => {
    const scope = reviewedScope();
    scope.paths[0]!.reach = "deployment";
    scope.paths[0]!.affectedLiabilityIds = ["beta"];
    scope.extensions!.entries = [{ deployment: SCOPE_CONTROLLER, runtimeIdentity: "module-runtime", kind: "module", pathRefs: ["issuance"], mutableReachClosed: true }];
    const proof = compile(V9ControlExecutionScopeSchema.parse(scope));
    const control = makeDeploymentControl("mint", "mint", { executionScope: scope, executionScopeComplete: proof.complete, modulesOrGuards: "present", moduleImpact: proof.moduleImpact });
    expect(proof.paths).toEqual([]);
    expect(proof.moduleImpact).toBe("verified-noninterfering");
    expect(authorityQuality(control)).toBeGreaterThan(0);
    scope.paths.push({ ...scope.paths[0]!, id: "alpha-mint", reach: "root", affectedLiabilityIds: ["alpha"] });
    scope.paths[0]!.upgradeRefs = ["alpha-mint"];
    const linked = compile(V9ControlExecutionScopeSchema.parse(scope));
    expect(linked.paths.map((path) => path.id)).toEqual(["issuance", "alpha-mint"]);
    expect(linked.moduleImpact).toBe("relevant");
    expect(linked.paths.some((path) => path.id === "alpha-mint")).toBe(true);
  });

  it.each(["cap", "claim"] as const)("retains independently proved unbounded %s beside adjacent uncertainty", (adverseField) => {
    const known = makeDeploymentControl("mint", "mint", {
      authority: { authorityKey: SCOPE_CONTROLLER, model: "contract", threshold: null },
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded",
    });
    const adjacentUnknown = { ...known, status: boundedUnknown(),
      ...(adverseField === "cap" ? { claimImpairment: "unknown" as const } : { capSemantics: { kind: "unknown" as const, bound: null } }),
    };
    const mint = makeReviewedMintInput(known.controlKey);
    const evaluate = (control: typeof known, review = mint) => evaluateV9EconomicControl(makeEconomicControlArgs({ facts: makeEconomicControlFacts([control]), mint: review }));
    const baseline = evaluate(known);
    for (const review of [mint, { ...mint, status: boundedUnknown() }]) {
      const result = evaluate(adjacentUnknown, review);
      expect(deriveV9MintPosture(adjacentUnknown, review, false, V9_CANDIDATE_POLICY_V1.policy.semantic)).toBe("unbounded-adverse");
      expect(result.structuralFailures).toContainEqual(expect.objectContaining({ kind: "centralized-mint", severity: "high" }));
      expect(result.score).toBe(baseline.score);
      expect(result.reasons.map((reason) => reason.code)).toContain(adverseField === "cap" ? "unknown-control-mint-ability" : "unknown-control-cap-authority");
    }
    expect(deriveV9MintPosture({ ...adjacentUnknown, economicLossScope: "unknown" }, mint, false, V9_CANDIDATE_POLICY_V1.policy.semantic)).toBe("unknown");
  });

  it("retains reconciled but unsupervised adverse mint evidence without clearing aggregate uncertainty", () => {
    const control = makeDeploymentControl("mint", "mint", {
      capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unknown",
      status: boundedUnknown(), authority: { authorityKey: SCOPE_CONTROLLER, model: "eoa", threshold: null },
    });
    const mint = { ...makeReviewedMintInput(control.controlKey), reconciliation: "continuous" as const, status: boundedUnknown() };
    const result = evaluateV9EconomicControl(makeEconomicControlArgs({ facts: makeEconomicControlFacts([control]), mint }));
    expect(result.structuralFailures).toContainEqual(expect.objectContaining({ kind: "centralized-mint", severity: "high" }));
    expect(result.reasons.map((reason) => reason.code)).toContain("unknown-control-mint-ability");
    const reconciliationUnknown = { ...mint, reconciliation: "unknown" as const };
    const unknownResult = evaluateV9EconomicControl(makeEconomicControlArgs({
      facts: makeEconomicControlFacts([control]), mint: reconciliationUnknown,
    }));
    expect(unknownResult.score).toBe(50);
    expect(unknownResult.components).toContainEqual(expect.objectContaining({
      kind: "mint", posture: "unbounded-adverse", score: 50,
    }));
    expect(result.components).toContainEqual(expect.objectContaining({
      kind: "mint", posture: "unbounded-reconciled", score: 65,
    }));
  });

  it("does not let a friendly reviewed mint authority erase another unreviewed authority on the deployment", () => {
    const friendly = makeDeploymentControl("mint:friendly", "mint");
    const unknown = makeDeploymentControl("mint:unreviewed", "mint", { authority: null, capSemantics: { kind: "unknown", bound: null }, claimImpairment: "unknown", economicLossScope: "unknown" });
    const mint = makeReviewedMintInput(friendly.controlKey);
    expect(deriveV9MintPosture(unknown, mint, false, V9_CANDIDATE_POLICY_V1.policy.semantic)).toBe("unknown");
    const result = evaluateV9EconomicControl(makeEconomicControlArgs({ facts: makeEconomicControlFacts([friendly, unknown]), mint }));
    expect(result.components.some((component) => component.posture === "unknown" && component.controlKeys.includes(unknown.controlKey))).toBe(true);
  });

  it("removes only completely excluded no-risk controls from the common-mode census", () => {
    const asset = minimalAsset("alpha");
    const scope = reviewedScope();
    const control = makeDeploymentControl("mint", "mint", { executionScope: scope, executionScopeComplete: true, capabilities: [], claimImpairment: "none", economicLossScope: "access-only", failureDomains: [{ kind: "mint-control", key: SCOPE_CONTROLLER }] });
    const pair = [ { ...asset, assetId: "alpha", controls: [control] }, { ...asset, assetId: "beta", controls: [{ ...control, controlKey: "mint:beta", executionScopeComplete: false }] } ];
    expect(buildV9DependencyEvaluationPlan({ activeAssetIds: ["alpha", "beta"], assets: pair }).commonModeGroups.some((group) => group.failureDomain.key === SCOPE_CONTROLLER)).toBe(false);
    for (const capabilities of [[], ["mint"], ["upgrade"]] as const) {
      pair[0]!.controls = [{ ...control, executionScopeComplete: capabilities.length > 0, capabilities: [...capabilities] }];
      expect(buildV9DependencyEvaluationPlan({ activeAssetIds: ["alpha", "beta"], assets: pair }).commonModeGroups.some((group) => group.failureDomain.key === SCOPE_CONTROLLER)).toBe(true);
    }
  });
});
describe("V10 weighted cryptographic quorum", () => {
  it("maps a dominant weight to one signature and a dispersed weight quorum to two", () => {
    expect(minimumWeightedSignatures(weightedQuorum())).toBe(1);
    const row = weightedQuorum([...Array<number>(8).fill(24), ...Array<number>(18).fill(1)], 25);
    expect(minimumWeightedSignatures(row)).toBe(2);
    expect(minimumWeightedSignatures({ ...row, signers: [...row.signers].reverse() })).toBe(2);
    expect(minimumWeightedSignatures({ ...row, quorum: 24 })).toBe(1);
    const authority = { authorityKey: row.deployment, model: "multisig" as const, threshold: null, weightedQuorum: row };
    expect(effectiveAuthoritySignatureRequirement(authority)).toBe(2);
    expect(effectiveAuthoritySignatureRequirement({ ...authority, weightedQuorum: { ...row, masterKey: "enabled" } })).toBe(1);
    expect(effectiveAuthoritySignatureRequirement({ ...authority, weightedQuorum: { ...row, regularKey: { state: "enabled", address: row.signers[0]!.account } } })).toBe(1);
    expect(effectiveAuthoritySignatureRequirement({ ...authority, weightedQuorum: { ...row, masterKey: "unknown" } })).toBeNull();
  });
  it("retains weighted EVM quorum seven as three signatures and monotonic thresholds", () => {
    const base = weightedQuorum();
    const { masterKey: _masterKey, regularKey: _regularKey, ...review } = base;
    const row = V9WeightedQuorumSchema.parse({ ...review, totalWeight: undefined, scheme: "contract", deployment: SCOPE_CONTROLLER, quorum: 7, signers: [3, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1].map((weight, index) => ({ weight, account: `0x${(index + 2).toString(16).padStart(40, "0")}` })) });
    expect(minimumWeightedSignatures(row)).toBe(3);
    expect(minimumWeightedSignatures({ ...row, quorum: 6 })).toBe(2);
    expect(minimumWeightedSignatures({ ...row, signers: row.signers.map((signer, index) => index === 0 ? { ...signer, weight: 7 } : signer) })).toBe(1);
    expect(minimumWeightedSignatures({ ...row, status: "unknown" })).toBeNull();
  });
  it("admits a Sui native multisig only with Sui identities and no XRPL key state", () => {
    const row = suiWeightedQuorum();
    expect(minimumWeightedSignatures(row)).toBe(3);
    const accepts = (patch: object) => V9WeightedQuorumSchema.safeParse({ ...row, ...patch }).success;
    expect(accepts({})).toBe(true);
    expect(accepts({ scheme: "contract" })).toBe(false);
    expect(accepts({ deployment: SCOPE_CONTROLLER })).toBe(false);
    expect(accepts({ signers: [{ account: `0x${"2".repeat(40)}`, weight: 9 }] })).toBe(false);
    expect(accepts({ masterKey: "disabled" })).toBe(false);
  });
  it("rejects duplicate and unattainable quorums and prices the effective signature requirement", () => {
    const row = weightedQuorum([1, 1, 1, 1, 1, 1], 4);
    expect(V9WeightedQuorumSchema.safeParse({ ...row, signers: [row.signers[0], row.signers[0]] }).success).toBe(false);
    expect(V9WeightedQuorumSchema.safeParse({ ...row, quorum: 7 }).success).toBe(false);
    const control = makeDeploymentControl("mint", "mint", { delaySec: 0, modulesOrGuards: "unknown", authority: { authorityKey: row.deployment, model: "multisig", threshold: null, weightedQuorum: row } });
    expect(authorityQuality(control)).toBe(65);
    expect(authorityQuality({ ...control, authority: { ...control.authority!, weightedQuorum: weightedQuorum() } })).toBe(50);
  });
  it("includes scope admission and amount policy in semantic identity", () => {
    const changed = structuredClone(V9_CANDIDATE_POLICY_V1.policy);
    changed.semantic.control.exactScope.issuedCurrencyAmount.maxInputLength += 1;
    expect(loadV9MethodologyPolicy(changed).semanticDigest).not.toBe(V9_CANDIDATE_POLICY_V1.semanticDigest);
    const reordered = structuredClone(V9_CANDIDATE_POLICY_V1.policy);
    reordered.semantic.control.exactScope.activationStates.reverse();
    expect(loadV9MethodologyPolicy(reordered).semanticDigest).toBe(V9_CANDIDATE_POLICY_V1.semanticDigest);
  });
});

describe("v10.05 canonical authority state", () => {
  it("pins sorted authority identity while excluding proof prose and dates", () => {
    const graph = {
      id: "g", liabilityBookId: "b", governorNodeId: "n1",
      nodes: [{ id: "n1", deployment: "ethereum:0xabc", kind: "token-governor" as const, terminal: true,
        authorityCensusIds: ["c2", "c1"], runtime: null, proofRef: "p" }], edges: [],
    };
    expect(computeV1005AuthorityStateHash(graph)).toBe("0x72d98843eacdea5e16559f996208e05f038e4132832b14f2bb0bda4cd5298859");
    const reordered = { ...graph, nodes: [{ ...graph.nodes[0]!, authorityCensusIds: ["c1", "c2"], proofRef: "different-proof" }] };
    expect(computeV1005AuthorityStateHash(reordered)).toBe(computeV1005AuthorityStateHash(graph));
    expect(computeV1005AuthorityStateHash({ ...graph, nodes: [{ ...graph.nodes[0]!, kind: "multisig" }] })).not.toBe(computeV1005AuthorityStateHash(graph));
  });
});

describe("v10.05 direct compact runtime variant admission", () => {
  const blockHash: `0x${string}` = `0x${"ab".repeat(32)}`;
  const codeHash: `0x${string}` = `0x${"cd".repeat(32)}`;
  const implementationHash: `0x${string}` = `0x${"ef".repeat(32)}`;
  const implementation = "ethereum:0x2222222222222222222222222222222222222222";
  const pin = { chain: "ethereum", position: "100", hash: blockHash, timestamp: "2026-10-01T12:00:00Z" };
  const review = { observedAt: "2026-10-01", reviewedAt: "2026-10-01", expiresAt: "2026-10-31", reviewer: "Modeled compact runtime fixture", pin };
  const source = { label: "Modeled compact class source", url: "https://example.com/compact-runtime" };

  function compactProfile(proxyKind: "none" | "eip1967" = "none"): MintAuthorityProfile {
    const scopePin = { position: pin.position, hash: pin.hash, runtimeIdentity: codeHash, signerIdentity: "modeled-authority" };
    const scope = reviewedScope({ pin: scopePin, observedState: scopePin });
    const codeRead: V1005ExecutionCertificates["evidence"][number] = {
      id: "member-code", pin, deployment: SCOPE_CONTROLLER, kind: "onchain-read", readType: "read-bundle",
      function: "eth_getCode", selector: null, calldata: null, rawResult: null, captureHash: blockHash,
      fieldReads: [{ field: "codeHash", function: "eth_getCode", selector: null, returnKind: "code-hash", target: "row-deployment", readType: "code", arguments: "none" }],
      sourceUrl: source.url, sourceLocation: "modeled content-bound member table",
      statement: "Modeled pinned code hash bound to this compact member row, not catalog evidence.", artificial: false,
    };
    const certificates: V1005ExecutionCertificates = {
      schemaVersion: 1, liabilityBookId: "compact-book",
      evidence: [codeRead, {
        id: "source", pin, deployment: SCOPE_CONTROLLER, kind: "verified-source", readType: null,
        function: "modeled executable source", selector: null, calldata: null, rawResult: null,
        sourceUrl: source.url, sourceLocation: "modeled exact runtime correspondence",
        statement: "The modeled source exactly matches the class executable and closes its path behavior.", artificial: false,
      }, {
        id: "implementation-code", pin, deployment: implementation, kind: "onchain-read", readType: "code",
        function: "eth_getCode", selector: null, calldata: null, rawResult: null, codeHash: implementationHash, codeSize: 100,
        sourceUrl: source.url, sourceLocation: "modeled implementation runtime",
        statement: "Modeled pinned implementation bytes, not catalog evidence.", artificial: false,
      }],
      proofs: [
        { id: "closed", conclusion: "closed", statement: "Modeled class behavior is closed.", evidenceRefIds: ["source"] },
        { id: "runtime-source", conclusion: "closed", statement: "Modeled executable matches verified source.", evidenceRefIds: ["source", "member-code"] },
        { id: "code-only", conclusion: "closed", statement: "Only observed code is established, not source correspondence.", evidenceRefIds: ["member-code"] },
      ],
      censuses: [], members: [],
      classes: [{
        id: "compact-class", review, memberRefs: [SCOPE_CONTROLLER], invariants: ["closed"], requiredConditions: [],
        closure: scope.closure, sourcePathRefs: [{ controlRef: SCOPE_CONTROLLER, pathId: "issuance" }],
        compactMembers: [{ deployment: SCOPE_CONTROLLER, codeHash, codeSize: 100, immutables: {}, state: {}, evidenceRefIds: ["member-code"] }],
        runtimeVariants: [{
          deployment: SCOPE_CONTROLLER, runtimeHash: codeHash, normalizedRuntimeHash: null, proxyKind,
          implementation: proxyKind === "none" ? null : implementation,
          implementationRuntimeHash: proxyKind === "none" ? null : implementationHash, normalizedImplementationRuntimeHash: null,
          sourceRuntimeMatch: "exact", normalization: [], matchProofRef: "runtime-source",
          evidenceRefIds: ["source", "member-code", "implementation-code"],
        }],
        paths: scope.paths.map(({ targetDeployment: _targetDeployment, activation: _activation, unavoidableDelaySec: _unavoidableDelaySec, affectedLiabilityIds: _affectedLiabilityIds, affectedDeployments: _affectedDeployments, ...template }) => ({ ...template, proofRef: "closed" })),
      }],
    };
    return {
      mintPath: "user-collateralized-governed", authorityPosture: "bounded-admin", confidence: "verified",
      summary: "Modeled direct compact runtime admission.", economicCapSemantics: "bounded", reconciliation: "none", supervision: "none",
      review: { reviewer: review.reviewer, reviewedAt: review.reviewedAt, evidence: "The modeled fixture closes every native issuance path at its evidence pin.", disposition: "scoreable", sources: [source] },
      controls: [{ chain: "ethereum", address: SCOPE_CONTROLLER.split(":")[1], label: "Modeled compact minter",
        role: "direct-minter", authorityType: "contract", directMintAbility: "direct", executionScope: scope, sources: [source] }],
      executionCertificates: certificates,
    };
  }

  it("keeps proof closure reuse pin-local and invocation-local", () => {
    const profile = structuredClone(compactProfile());
    const certificates = profile.executionCertificates!;
    const klass = certificates.classes[0]!;
    certificates.classes.push({
      ...klass, id: "different-pin", memberRefs: [], compactMembers: [],
      review: { ...klass.review, pin: { ...klass.review.pin, hash: `0x${"00".repeat(32)}` } },
    });
    const projections = compileReviewedMintControlScopes(profile, "alpha", SCOPE_CLOCK, 90 * 86400);
    expect(projections[0]!.processDiagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "execution-class-unmatched", classId: "different-pin", field: "compactMembers.sourcePathRefs" }),
    ]));
    certificates.classes.pop();
    expect(compileReviewedMintControlScopes(profile, "alpha", SCOPE_CLOCK, 90 * 86400)[0]!.processDiagnostics).toEqual([]);
    certificates.evidence.find(row => row.id === "source")!.artificial = true;
    expect(compileReviewedMintControlScopes(profile, "alpha", SCOPE_CLOCK, 90 * 86400)[0]!.processDiagnostics)
      .toEqual(expect.arrayContaining([expect.objectContaining({ code: "runtime-unmatched" })]));
  });

  it.each(["unmatched-source", "unknown-proxy", "missing-implementation-hash", "code-only-match-proof"] as const)(
    "denies only the runtime admission gate for %s",
    (failure) => {
      const profile = compactProfile(failure === "missing-implementation-hash" ? "eip1967" : "none");
      const positive = compileReviewedMintControlScopes(profile, "alpha", SCOPE_CLOCK, 90 * 86400)[0]!;
      expect(positive.complete).toBe(true);
      expect(positive.processDiagnostics).toEqual([]);
      const certificates = profile.executionCertificates!, runtime = certificates.classes[0]!.runtimeVariants[0]!;
      if (failure === "unmatched-source") runtime.sourceRuntimeMatch = "unmatched";
      else if (failure === "unknown-proxy") runtime.proxyKind = "unknown";
      else if (failure === "missing-implementation-hash") runtime.implementationRuntimeHash = null;
      else runtime.matchProofRef = "code-only";
      expect(v1005ProofIsClosed(certificates, runtime.matchProofRef, pin)).toBe(true);
      const denied = compileReviewedMintControlScopes(profile, "alpha", SCOPE_CLOCK, 90 * 86400)[0]!;
      expect(denied.processDiagnostics).toEqual([{
        code: runtime.proxyKind === "none" ? "runtime-unmatched" : "implementation-unmatched", gate: "shared",
        field: runtime.proxyKind === "none" ? "compactMembers.codeHash" : "compactMembers.implementation",
        controlRef: SCOPE_CONTROLLER, pathId: "issuance", classId: "compact-class", memberRef: SCOPE_CONTROLLER,
        evidenceRefIds: ["member-code"],
      }]);
    },
  );
});

function maximalScope(): V9ControlExecutionScope {
  const scope = reviewedScope();
  const path = scope.paths[0]!;
  path.capabilities = [...V9ControlCapabilitySchema.options];
  path.capSemantics = { kind: "unbounded", bound: null };
  path.claimImpairment = "unbounded";
  path.unavoidableDelaySec = 0;
  path.downstreamCallDomain = {
    kind: "conservative-maximal", controllerDeployment: SCOPE_CONTROLLER, executorDeployment: SCOPE_CONTROLLER,
    sourceDeployment: SCOPE_CONTROLLER, targets: "any-contract", calldata: "arbitrary-bytes", capabilities: "all-reachable",
    arbitraryCallVerified: true, sourceRuntimeCorrespondence: "verified", executorPin: { ...scope.pin },
    sourceRuntimeIdentity: scope.pin.runtimeIdentity, observedSourceRuntimeIdentity: scope.pin.runtimeIdentity,
    minimumDelaySec: 0, source: { url: "https://example.com/verified-executor", location: "execute: arbitrary destination.call(data)" },
  };
  return scope;
}
const compileMaximalScope = (scope: V9ControlExecutionScope, assetId = "alpha") => compileReviewedControlScope(scope, SCOPE_CONTROLLER, assetId, SCOPE_CLOCK, 90 * 86400);

describe("conservative maximal execution reach", () => {
  it("compiles verified arbitrary execution complete, global and adverse for every liability", () => {
    const scope = V9ControlExecutionScopeSchema.parse(maximalScope());
    for (const asset of ["alpha", "another-liability"]) {
      const result = compileMaximalScope(scope, asset);
      expect(result.complete).toBe(true);
      expect(result.paths[0]).toMatchObject({ reach: "root", economicLossScope: "global-claim", claimImpairment: "unbounded", unavoidableDelaySec: 0 });
      expect(result.paths[0]!.capabilities).toEqual(V9ControlCapabilitySchema.options);
      expect(reviewedControlScopeSemantics(result.paths)).toEqual({ capSemantics: { kind: "unbounded", bound: null }, claimImpairment: "unbounded" });
      expect(result.moduleImpact).toBe("unresolved");
    }
  });

  it("rejects unverified, changed or misbound executor proof even for unparsed compiler callers", () => {
    const changes = [
      { arbitraryCallVerified: false }, { sourceRuntimeCorrespondence: "unknown" },
      { controllerDeployment: SCOPE_CONTROLLER.replace("1111", "2222") },
      { executorDeployment: SCOPE_CONTROLLER.replace("ethereum", "base") },
      { observedSourceRuntimeIdentity: "changed-runtime" },
      { executorPin: { ...maximalScope().pin, hash: "different-block" } },
      { executorPin: { ...maximalScope().pin, runtimeIdentity: "changed-executor" } },
      { executorPin: { ...maximalScope().pin, signerIdentity: "changed-controller" } },
      { executorPin: undefined }, { source: {} }, { sourceRuntimeIdentity: "" },
    ];
    for (const change of changes) {
      const scope = maximalScope();
      Object.assign(scope.paths[0]!.downstreamCallDomain!, change);
      expect(V9ControlExecutionScopeSchema.safeParse(scope).success).toBe(false);
      expect(compileMaximalScope(scope)).toMatchObject({ complete: false, reviewed: false, provenPaths: [], diagnostics: ["execution-maximal-domain-unverified"] });
    }
  });

  it("cannot narrow capabilities, impairment, economic reach, activation or minimum delay", () => {
    const changes = [
      { capabilities: ["parameter-change"] }, { capSemantics: { kind: "bounded", bound: { amount: 1, unit: "supply-fraction" } } },
      { claimImpairment: "none" }, { economicLossScope: "deployment" },
      { reach: "other-liability", affectedLiabilityIds: ["beta"] }, { activation: "disabled-final" }, { unavoidableDelaySec: 86400 },
    ];
    for (const change of changes) {
      const scope = maximalScope();
      Object.assign(scope.paths[0]!, change);
      expect(V9ControlExecutionScopeSchema.safeParse(scope).success).toBe(false);
      expect(compileMaximalScope(scope).complete).toBe(false);
    }
    const exclusions = maximalScope();
    Object.assign(exclusions.paths[0]!.downstreamCallDomain!, { excludedTargets: [SCOPE_CONTROLLER] });
    expect(V9ControlExecutionScopeSchema.safeParse(exclusions).success).toBe(false);
  });

  it("keeps authoring delay at the fastest controller path and binds the exact controller", () => {
    const scope = maximalScope();
    const controlSchema = MintAuthorityProfileSchema.shape.controls.unwrap().element;
    const control = {
      chain: "ethereum", address: SCOPE_CONTROLLER.slice("ethereum:".length), label: "Reviewed arbitrary executor",
      role: "other", authorityType: "eoa", directMintAbility: "parameter-only", timelockDelaySec: 0, executionScope: scope,
    };
    expect(controlSchema.safeParse(control).success).toBe(true);
    scope.paths[0]!.unavoidableDelaySec = 86400;
    scope.paths[0]!.downstreamCallDomain!.minimumDelaySec = 86400;
    expect(controlSchema.safeParse(control).success).toBe(false);
    expect(controlSchema.safeParse({ ...control, executionScope: maximalScope(), address: "0x2222222222222222222222222222222222222222" }).success).toBe(false);
  });

  it("accepts a separately runtime-bound EIP-7702 implementation without conflating it with the root account", () => {
    const scope = maximalScope();
    const domain = scope.paths[0]!.downstreamCallDomain!;
    domain.sourceDeployment = "ethereum:0x2222222222222222222222222222222222222222";
    domain.sourceRuntimeIdentity = domain.observedSourceRuntimeIdentity = "implementation-runtime";
    expect(compileMaximalScope(V9ControlExecutionScopeSchema.parse(scope)).complete).toBe(true);
    domain.observedSourceRuntimeIdentity = "changed-implementation";
    expect(compileMaximalScope(scope).complete).toBe(false);
  });

  it("retains partial closure and stale evidence instead of certifying an arbitrary-call label", () => {
    const scope = maximalScope();
    scope.inventory = "partial"; scope.confidence = "partial"; scope.closure.permissions = false;
    const result = compileMaximalScope(V9ControlExecutionScopeSchema.parse(scope));
    expect(result.complete).toBe(false);
    expect(result.provenPaths).toHaveLength(1);
    expect(result.provenPaths[0]!.claimImpairment).toBe("unbounded");
    scope.extensions!.entries = [{ deployment: SCOPE_CONTROLLER, runtimeIdentity: "extension-runtime", kind: "module", pathRefs: ["issuance"], mutableReachClosed: false }];
    scope.confidence = "unknown";
    expect(compileMaximalScope(V9ControlExecutionScopeSchema.parse(scope)).moduleImpact).toBe("unresolved");
    expect(compileReviewedControlScope(maximalScope(), SCOPE_CONTROLLER, "alpha", Date.parse("2026-11-01") / 1000, 90 * 86400).complete).toBe(false);
  });

  it("keeps the worst case when mixed with exact benign paths and grants no noninterference credit", () => {
    const scope = maximalScope();
    const benign = { ...reviewedScope().paths[0]!, id: "benign", reach: "other-liability" as const, affectedLiabilityIds: ["beta"], claimImpairment: "none" as const, unavoidableDelaySec: 86400 };
    scope.paths.push(benign);
    scope.extensions!.entries = [{ deployment: SCOPE_CONTROLLER, runtimeIdentity: "extension-runtime", kind: "module", pathRefs: ["benign"], mutableReachClosed: true }];
    const result = compileMaximalScope(V9ControlExecutionScopeSchema.parse(scope));
    expect(result.complete).toBe(true);
    expect(result.paths.map((path) => path.id)).toEqual(["issuance"]);
    expect(result.moduleImpact).toBe("relevant");
    expect(reviewedControlScopeSemantics(result.paths).claimImpairment).toBe("unbounded");
    const unknown = makeDeploymentControl("mint", "mint", { capSemantics: { kind: "unknown", bound: null }, claimImpairment: "unknown", authority: { authorityKey: SCOPE_CONTROLLER, model: "contract", threshold: null } });
    const mint = makeReviewedMintInput(unknown.controlKey);
    const adverse = { ...unknown, executionScope: scope, executionScopeComplete: true, capabilities: result.paths[0]!.capabilities, ...reviewedControlScopeSemantics(result.paths) };
    const adverseScore = evaluateV9EconomicControl(makeEconomicControlArgs({ facts: makeEconomicControlFacts([adverse]), mint })).score;
    const unknownScore = evaluateV9EconomicControl(makeEconomicControlArgs({ facts: makeEconomicControlFacts([unknown]), mint })).score;
    expect(adverseScore).toBeLessThanOrEqual(unknownScore!);
  });
});
