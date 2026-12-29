import { z } from "zod";
import { issue, CanonicalKeySchema } from "./safety-schema-primitives";
import {
  V9InProcessControlExecutionScopeSchema,
  V9ExactControlPolicySchema,
  V9WeightedQuorumSchema,
  V9SameChainSystemTransportSchema,
  V9ControlQuestionSubjectSchema,
  V1005VotingControlSchema,
} from "./safety-score-v9-control-scope";
import { createV9ValueInterner, deepFreeze } from "./safety-score-v9-immutable";
import { DeploymentIdSchema } from "./stablecoin-meta-primitives";
import {
  V9FactStatusV2Schema,
  canonicalArrayBy,
  V9ControlFactorStatusesSchema,
} from "./safety-score-v9-fact-primitives";
import {
  MINT_AUTHORITY_KEY_CUSTODY_ATTESTATION_KIND_VALUES,
  MINT_AUTHORITY_MODULES_OR_GUARDS_STATUS_VALUES,
} from "./mint-authority-vocabulary";
import {
  CanonicalFailureDomainsSchema,
  CanonicalStringArraySchema,
  CanonicalTextSchema,
  FractionSchema,
  V9ClaimImpairmentSchema,
  V9ControlCapSemanticsSchema,
  V9ControlCapabilitySchema,
  V9ControlKindSchema,
  V9ControlScopeSchema,
  V9EconomicLossScopeSchema,
} from "./safety-score-v9-fact-input-primitives";

/**
 * Authority and custody fragments shared by the compiled control fact
 * (`V9DeploymentControlFactV2`) and the producer-side control review overlay
 * (`worker/src/lib/safety-score-v9/fact-set-schema.ts`), so a new
 * authority-ladder rung cannot diverge between review validation and the
 * published fact contract.
 */
const V9ControlAuthoritySchema = z
  .object({
    authorityKey: CanonicalTextSchema,
    // AUTHORITY-LADDER 9.46: `validator-quorum` is an external
    // message-validation quorum (LayerZero DVN set, CCIP DON/RMN, Bantu AMTP
    // group, IBC light-client validator set). Known-but-weak: it grades at or
    // below `issuer-backend` and never above a named multisig.
    model: z.enum([
      "none",
      "eoa",
      "multisig",
      "governance",
      "contract",
      "issuer-backend",
      "validator-quorum",
      "chain-consensus",
      "unknown",
    ]),
    threshold: z
      .object({ required: z.number().int().positive(), total: z.number().int().positive() })
      .strict()
      .nullable(),
    weightedQuorum: V9WeightedQuorumSchema.optional(),
    sameChainSystemTransport: V9SameChainSystemTransportSchema.optional(),
  })
  .strict()
  .superRefine((authority, ctx) => {
    if (authority.weightedQuorum && (authority.model !== "multisig" || authority.threshold !== null || authority.authorityKey !== authority.weightedQuorum.deployment)) {
      ctx.addIssue({ code: "custom", message: "Weighted authority conflicts with uniform quorum or exact deployment" });
    }
    if ((authority.model === "chain-consensus") !== (authority.sameChainSystemTransport != null)) {
      ctx.addIssue({ code: "custom", message: "Chain consensus requires its exact same-chain system transport identity" });
    }
    if (authority.sameChainSystemTransport && (authority.threshold !== null || authority.weightedQuorum != null || authority.authorityKey !== "consensus:hyperliquid")) {
      ctx.addIssue({ code: "custom", message: "Same-chain transport cannot claim a signing quorum or independent authority" });
    }
  })
  .nullable();

/** Reviewed key-custody attestation for the authority holding this control. An
 * attested MPC/HSM key is an operationally different object from a bare
 * externally-owned key even though both present as one address on chain. */
const V9KeyCustodySchema = z.enum([...MINT_AUTHORITY_KEY_CUSTODY_ATTESTATION_KIND_VALUES, "unknown"]).default("unknown");

/** Reviewed Safe module/guard surface. "none-detected" is positive evidence that
 * no side-door module bypasses the quorum; "present" is a reviewed extension
 * surface; "unknown" fails conservative. */
const V9ModulesOrGuardsSchema = z.enum(MINT_AUTHORITY_MODULES_OR_GUARDS_STATUS_VALUES).default("unknown");

const V9IncidentStateSchema = z.enum(["none", "active", "resolved", "unknown"]);

/**
 * Derived provenance of a `provider-screening` negative `incidentState` (OP-IR
 * ruling 5a). The router writes it; nobody authors it, so it restates no join a
 * second time (R5). Every witness is named (R6): the provider review per route
 * provider key, the asset issuer-surface review, the descriptor's screening set,
 * the newest admitted certificate for that set, the same-chain lanes'
 * certificates that screened any cross-chain emitter, and the exact contributor
 * ids this fact covers. Certificates are joined by
 * `(subjectDeploymentKey, screeningSetId)`, never by an authored id, and the
 * budget lives in `semantic.evidence.laneIncidentCertificateMaxAgeSec`.
 */
export const V9IncidentCoverageSchema = z
  .object({
    source: z.literal("provider-screening"),
    // Empty on an issuer-operated rail (OQ-2), where the issuer surface is the
    // rail witness; otherwise one id per provider key the route authors.
    providerReviewIds: canonicalArrayBy(CanonicalKeySchema, (reviewId) => reviewId, 0, "provider review"),
    issuerSurfaceReviewId: CanonicalKeySchema,
    screeningSetId: CanonicalKeySchema,
    certificateId: CanonicalKeySchema,
    crossChainCertificateIds: canonicalArrayBy(CanonicalKeySchema, (certificateId) => certificateId, 1, "cross-chain certificate").optional(),
    contributorControlIds: canonicalArrayBy(CanonicalTextSchema, (controlId) => controlId, 1, "contributor control id"),
  })
  .strict();

const V1005ProcessReasonSchema = z.enum([
  "process-certificate-unavailable", "authority-census-incomplete", "execution-scope-unreviewed",
  "runtime-unmatched", "implementation-unmatched", "instance-state-unmatched", "authority-state-changed", "authority-state-mismatch",
  "execution-class-unmatched", "economic-reach-unclosed", "graph-reference-unresolved", "graph-cycle-unclosed",
  "governor-control-missing", "governor-not-governance", "governor-without-issuance-path", "governor-without-veto-path",
  "governor-carries-unbounded-path", "discretionary-root-independent", "delay-unproved", "delay-too-short",
  "voting-power-inadmissible", "issuance-not-enumerable", "operational-path-unclassified", "operational-cap-unproved",
  "operational-screen-failed", "operational-decision-rule-inadmissible", "formula-principal-unproved",
  "formula-time-unproved", "formula-beneficiary-unproved", "rate-units-unproved", "interest-aggregate-unproved",
  "keeper-activity-unproved", "aggregate-flow-unproved", "voting-control-unproved", "voting-affiliated-unilateral",
  "shared-book-unresolved", "shared-book-mismatch", "shared-book-stale",
  "voting-privilege-independent", "voting-census-unreconciled", "voting-provenance-unknown", "voting-other-holder-operator", "voting-origin-cycle-unclosed",
  "review-incomplete", "review-future", "review-expired", "scoped-question-open", "active-incident",
  "monetary-policy-path-unreviewed", "monetary-policy-path-inadmissible", "restructure-path-missing",
  "restructure-reachable", "restructure-dependent-path-invalid",
  "external-accounting-trust",
]);
const ProcessUint = z.string().regex(/^(0|[1-9][0-9]*)$/);
const ProcessCount = z.number().finite().int().nonnegative().safe();
export const V1005ProcessDiagnosticObjectSchema = z.object({
  code: V1005ProcessReasonSchema, gate: z.enum(["shared", "D29", "D30", "D32", "H0", "H1", "H2", "H3", "H4"]),
  controlRef: DeploymentIdSchema.nullable(), pathId: CanonicalTextSchema.nullable(),
  classId: CanonicalTextSchema.nullable(), memberRef: DeploymentIdSchema.nullable(),
  field: CanonicalTextSchema, evidenceRefIds: z.array(CanonicalTextSchema),
  /** Evaluator diagnostics reference the asset process's complete evidence table instead of copying it. */
  issuanceFactsRef: CanonicalTextSchema.optional(),
}).strict();
const V1005ProcessDiagnosticSchema = V1005ProcessDiagnosticObjectSchema.superRefine((row, ctx) => {
  if (row.issuanceFactsRef !== undefined && row.evidenceRefIds.length !== 0) {
    ctx.addIssue({ code: "custom", path: ["evidenceRefIds"], message: "Referenced process diagnostics cannot duplicate inline evidence" });
  }
});
export const V1005CompiledVotingControlSchema = z.object({
  observationState: z.enum(["known", "unknown"]), qualified: z.boolean(),
  largestSingleControllerShareBps: z.number().int().min(0).max(10000).nullable(),
  affiliatedAggregateShareBps: z.number().int().min(0).max(10000).nullable(),
  affiliatedUnilateralRouteIds: z.array(CanonicalTextSchema),
  unknownAboveThresholdVoteOwnershipControllerIds: z.array(CanonicalTextSchema),
  otherHolderVoteOperatorControllerIds: z.array(CanonicalTextSchema),
  privilegedVoteCreation: V1005VotingControlSchema.shape.privilegedVoteCreation.shape.state,
  forcedDelegation: V1005VotingControlSchema.shape.forcedDelegation.shape.state,
  censusReconciliations: z.array(z.object({
    routeId: CanonicalTextSchema, state: z.enum(["reconciled", "unreconciled"]),
    accountedPowerRaw: ProcessUint.nullable(), residualUpperRaw: ProcessUint.nullable(),
    totalVotingPowerRaw: ProcessUint.nullable(), pinnedVotingSupplyRaw: ProcessUint.nullable(),
    unresolvedResidualCanPassAlone: z.union([z.boolean(), z.literal("unknown")]),
    evidenceRefIds: z.array(CanonicalTextSchema),
  }).strict()).min(1), diagnostics: z.array(V1005ProcessDiagnosticSchema),
}).strict().superRefine((row, ctx) => {
  for (const [index, reconciliation] of row.censusReconciliations.entries()) {
    if (reconciliation.state === "reconciled" && (reconciliation.accountedPowerRaw === null || reconciliation.residualUpperRaw === null ||
        reconciliation.totalVotingPowerRaw === null || reconciliation.pinnedVotingSupplyRaw === null ||
        BigInt(reconciliation.accountedPowerRaw) + BigInt(reconciliation.residualUpperRaw) !== BigInt(reconciliation.totalVotingPowerRaw) ||
        reconciliation.totalVotingPowerRaw !== reconciliation.pinnedVotingSupplyRaw)) {
      ctx.addIssue({ code: "custom", path: ["censusReconciliations", index], message: "Reconciled voting census requires exact conserved pinned power" });
    }
  }
  if (row.observationState === "known" && row.censusReconciliations.some((entry) => entry.state !== "reconciled" || entry.pinnedVotingSupplyRaw === "0" || entry.unresolvedResidualCanPassAlone === "unknown")) {
    ctx.addIssue({ code: "custom", path: ["observationState"], message: "Known voting control requires complete reconciliations and residual thresholds" });
  }
  if (row.qualified && (row.observationState !== "known" || row.diagnostics.length !== 0 ||
      row.affiliatedUnilateralRouteIds.length !== 0 || row.unknownAboveThresholdVoteOwnershipControllerIds.length !== 0 ||
      row.otherHolderVoteOperatorControllerIds.length !== 0 || !["none", "governor-only"].includes(row.privilegedVoteCreation) ||
      !["none", "governor-only"].includes(row.forcedDelegation) || row.censusReconciliations.some((entry) => entry.unresolvedResidualCanPassAlone !== false))) {
    ctx.addIssue({ code: "custom", path: ["qualified"], message: "Qualified voting control cannot retain fatal or unresolved voting gates" });
  }
});
export const V1005IssuanceProcessObjectSchema = z.object({
  kind: z.literal("affirmative-operational-flow"), coverage: z.enum(["complete", "incomplete"]),
  authorityCoverage: z.enum(["complete", "incomplete"]), executionCoverage: z.enum(["complete", "incomplete"]),
  economicReachClosed: z.boolean(), inventoryComplete: z.boolean(),
  memberCount: ProcessCount, matchedMemberCount: ProcessCount, unknownMemberCount: ProcessCount,
  discretionaryPathCount: ProcessCount, operationalPathCount: ProcessCount, formulaPathCount: ProcessCount,
  keeperInitialPathCount: ProcessCount, keeperRecurringPathCount: ProcessCount, fundedKeeperRecurringPathCount: ProcessCount, otherOperationalPathCount: ProcessCount,
  envelopeTransitionPathCount: ProcessCount,
  nonGovernorDiscretionaryPathKeys: z.array(CanonicalTextSchema), unclassifiedExpansionPathKeys: z.array(CanonicalTextSchema),
  unknownRecipientPathKeys: z.array(CanonicalTextSchema),
  minDiscretionaryPublicDelaySec: ProcessCount.nullable(), minEnvelopeRaisePublicDelaySec: ProcessCount.nullable(),
  minOperationalExerciseDelaySec: ProcessCount.nullable(),
  formulaQualified: z.boolean(), keeperQualified: z.boolean(), otherClassesQualified: z.boolean(),
  maxAnnualInterestGrowthPpm: ProcessCount.nullable(), maxKeeperProportionalRewardPpm: ProcessCount.nullable(),
  maxKeeperFixedRewardSupplyPpm: z.number().finite().nonnegative().nullable(),
  minKeeperRecurringIntervalSec: ProcessCount.nullable(), maxKeeperRepeatRewardSupplyPpmPer86400Sec: ProcessCount.nullable(),
  keeperSupplyScreenBasis: z.object({
    nativeSupplyRaw: ProcessUint.nullable(), maxFixedRewardRaw: ProcessUint.nullable(),
    maxRepeatRewardRawPer86400Sec: ProcessUint.nullable(), nativeUnits: CanonicalTextSchema,
  }).strict().nullable(),
  votingControl: V1005CompiledVotingControlSchema, diagnostics: z.array(V1005ProcessDiagnosticSchema),
  evidenceRefIds: z.array(CanonicalTextSchema), sourceGenerationId: CanonicalTextSchema,
  freshnessBudgetSec: ProcessCount, observedAtSec: ProcessCount.nullable(), expiresAtSec: ProcessCount.nullable(),
}).strict();
export const V1005IssuanceProcessSchema = V1005IssuanceProcessObjectSchema.superRefine((row, ctx) => {
  if (row.matchedMemberCount + row.unknownMemberCount !== row.memberCount) ctx.addIssue({ code: "custom", path: ["memberCount"], message: "Process member counts must conserve the exact census" });
  if (row.formulaPathCount + row.keeperInitialPathCount + row.keeperRecurringPathCount + row.otherOperationalPathCount !== row.operationalPathCount) ctx.addIssue({ code: "custom", path: ["operationalPathCount"], message: "Operational category counts must conserve paths" });
  if (row.fundedKeeperRecurringPathCount > row.keeperRecurringPathCount) ctx.addIssue({ code: "custom", path: ["fundedKeeperRecurringPathCount"], message: "Funded recurrence is a subset of recurring paths" });
  if (row.fundedKeeperRecurringPathCount === 0 && row.minKeeperRecurringIntervalSec !== null) ctx.addIssue({ code: "custom", path: ["minKeeperRecurringIntervalSec"], message: "Absent funded recurrence has no reward clock" });
  if (row.envelopeTransitionPathCount === 0 && row.minEnvelopeRaisePublicDelaySec !== null) ctx.addIssue({ code: "custom", path: ["minEnvelopeRaisePublicDelaySec"], message: "Absent envelope transitions have no raise clock" });
  const basis = row.keeperSupplyScreenBasis;
  if (row.fundedKeeperRecurringPathCount === 0 && (basis?.maxRepeatRewardRawPer86400Sec != null && BigInt(basis.maxRepeatRewardRawPer86400Sec) > 0n ||
      row.maxKeeperRepeatRewardSupplyPpmPer86400Sec !== null && row.maxKeeperRepeatRewardSupplyPpmPer86400Sec > 0)) ctx.addIssue({ code: "custom", path: ["fundedKeeperRecurringPathCount"], message: "No funded recurrence cannot retain a positive repeated reward upper" });
  if (basis?.nativeSupplyRaw != null && BigInt(basis.nativeSupplyRaw) > 0n && basis.maxRepeatRewardRawPer86400Sec != null && row.maxKeeperRepeatRewardSupplyPpmPer86400Sec !== null) {
    const denominator = BigInt(basis.nativeSupplyRaw);
    const expected = (BigInt(basis.maxRepeatRewardRawPer86400Sec) * 1000000n + denominator - 1n) / denominator;
    if (BigInt(row.maxKeeperRepeatRewardSupplyPpmPer86400Sec) !== expected) ctx.addIssue({ code: "custom", path: ["maxKeeperRepeatRewardSupplyPpmPer86400Sec"], message: "Repeat ppm must equal the upward exact raw-unit ratio" });
  }
  if (row.coverage === "complete" && (row.authorityCoverage !== "complete" || row.executionCoverage !== "complete" ||
      !row.economicReachClosed || !row.inventoryComplete || row.unknownMemberCount !== 0 ||
      row.discretionaryPathCount === 0 || row.operationalPathCount === 0 ||
      row.nonGovernorDiscretionaryPathKeys.length !== 0 || row.unclassifiedExpansionPathKeys.length !== 0 ||
      row.unknownRecipientPathKeys.length !== 0 || !row.formulaQualified || !row.keeperQualified || !row.otherClassesQualified ||
      !row.votingControl.qualified || row.diagnostics.some((diagnostic) => diagnostic.code !== "external-accounting-trust") || row.minDiscretionaryPublicDelaySec === null ||
      (row.envelopeTransitionPathCount > 0 && row.minEnvelopeRaisePublicDelaySec === null) || row.minOperationalExerciseDelaySec === null ||
      (row.formulaPathCount > 0 && row.maxAnnualInterestGrowthPpm === null) ||
      (row.keeperInitialPathCount + row.keeperRecurringPathCount > 0 && (row.maxKeeperProportionalRewardPpm === null ||
        row.maxKeeperFixedRewardSupplyPpm === null || row.keeperSupplyScreenBasis?.nativeSupplyRaw == null)) ||
      (row.fundedKeeperRecurringPathCount > 0 && row.minKeeperRecurringIntervalSec === null) ||
      (row.keeperRecurringPathCount > 0 && row.maxKeeperRepeatRewardSupplyPpmPer86400Sec === null))) {
    ctx.addIssue({ code: "custom", path: ["coverage"], message: "Complete process requires every structural proof and relevant measurement" });
  }
});
export type V1005ProcessDiagnostic = z.output<typeof V1005ProcessDiagnosticSchema>;
export type V1005CompiledVotingControl = z.output<typeof V1005CompiledVotingControlSchema>;
export type V1005IssuanceProcess = z.output<typeof V1005IssuanceProcessSchema>;

export const V9IssuanceGovernanceObjectSchema = z
  .object({
    coverage: z.enum(["complete", "incomplete"]),
    incompleteReasons: CanonicalStringArraySchema,
    governorAuthorityKey: CanonicalTextSchema,
    decisionRule: z.enum(["affirmative-vote", "minority-veto"]),
    minUnavoidableDelaySec: z.number().finite().int().nonnegative().nullable(),
    votingPower: z.enum(["holding-period-weighted", "lock-escrowed", "past-block-checkpoint", "live-balance", "unknown"]),
    vetoQuorumBps: z.number().int().min(1).max(10000).nullable(),
    vetoOverride: z.enum(["none", "symmetric-vote-destruction", "insolvency-gated-restructure", "unknown"]).nullable(),
    enumerable: z.boolean(),
    nonGovernorUnboundedPathKeys: CanonicalStringArraySchema,
    votingControl: V1005CompiledVotingControlSchema,
    diagnostics: z.array(V1005ProcessDiagnosticSchema),
  })
  .strict();
const V9IssuanceGovernanceSchema = V9IssuanceGovernanceObjectSchema.superRefine((governance, ctx) => {
    for (const field of ["vetoQuorumBps", "vetoOverride"] as const) {
      if ((governance.decisionRule === "affirmative-vote") !== (governance[field] === null)) {
        issue(ctx, [field], `${field} must be null if and only if decisionRule is affirmative-vote`);
      }
    }
    if ((governance.coverage === "complete") !== (governance.incompleteReasons.length === 0)) {
      issue(ctx, ["incompleteReasons"], "Issuance governance incompleteReasons must be empty if and only if coverage is complete");
    }
  });

/** Asset-wide proof data is serialized once; native control rows bind its exact identity. */
const V1005AssetIssuanceFactsSchema = z.object({
  ref: CanonicalTextSchema,
  governance: V9IssuanceGovernanceSchema.optional(),
  process: V1005IssuanceProcessSchema.optional(),
  diagnostics: z.array(V1005ProcessDiagnosticSchema),
}).strict().superRefine((facts, ctx) => {
  if ((!facts.governance && !facts.process && facts.diagnostics.length === 0) ||
      (facts.process && facts.governance?.decisionRule !== "affirmative-vote")) {
    ctx.addIssue({ code: "custom", path: ["governance"], message: "Issuance facts need real governance or diagnostics; operational process requires affirmative governance" });
  }
});
export type V1005AssetIssuanceFacts = z.output<typeof V1005AssetIssuanceFactsSchema>;

const admittedIssuanceFacts = new WeakSet<object>();

function isAdmittedIssuanceFacts(value: unknown): value is V1005AssetIssuanceFacts {
  return value !== null && typeof value === "object" && Object.isFrozen(value) && admittedIssuanceFacts.has(value);
}

/** Keep the asset-wide proof graph shared across strict extension and compiled-asset admission. */
export const V1005InProcessAssetIssuanceFactsSchema = z.union([
  z.custom<V1005AssetIssuanceFacts>(isAdmittedIssuanceFacts),
  V1005AssetIssuanceFactsSchema.transform((facts) => {
    const admitted = createV9ValueInterner()(facts);
    deepFreeze(admitted);
    admittedIssuanceFacts.add(admitted);
    return admitted;
  }),
]);

/**
 * What parties outside the issuer could mint or release through one bridge name
 * on this control's deployment, as shares of the coin's supply.
 */
const V9BridgeReachV1Schema = z
  .object({
    key: CanonicalTextSchema,
    /** Null: no current proof, so the whole deployment supply counts. */
    mintShare: FractionSchema.nullable(),
    /** Escrowed tokens. They back supply on other chains. */
    releaseShare: FractionSchema,
  })
  .strict();
export type V9BridgeReachV1 = z.infer<typeof V9BridgeReachV1Schema>;

/**
 * Reviewed control posture shared by the compiled control fact
 * (`V9DeploymentControlFactV2`) and the producer-side control review overlay
 * (`worker/src/lib/safety-score-v9/fact-set-schema.ts`): every compiled field
 * except the two the compiler adds (`sourceGenerationId`, `status`). The
 * producer extends this fragment instead of re-declaring the shape, and the
 * compiled fact extends it with the compiled-only fields and checks below.
 */
export const V9DeploymentControlFactBaseSchema = z
  .object({
    controlKey: CanonicalTextSchema,
    deploymentKey: CanonicalTextSchema,
    // Optional only for retained fact compatibility. Current compilers emit
    // the tracked native asset that owns a reused controller when reviewed.
    controllerAssetId: CanonicalTextSchema.nullable().optional(),
    /**
     * Authored bridge-control identity, independent of the compiler-chosen
     * digest `controlKey`: the metadata `bridgeRouteRisk.controls[].id`, or
     * `"*"` when one compiled lane fact merges several authored controls.
     * Absent when no authored tuple exists (mint/meta records, pooled
     * `bridge-group` rows, unmatched `bridge-supply` rows, the route fallback
     * without a control, and native external-transfer rails); the digest key is
     * then the only identity. Published question keys read this token; review
     * matching stays keyed on `controlKey` until the review-key migration.
     */
    authoredControlId: CanonicalTextSchema.optional(),
    /**
     * Exact authored contributor ids behind an aggregate lane fact
     * (`authoredControlId === "*"`), canonical sorted unique. Per-contributor
     * incident coverage reads this set, so adding a control leaves an older
     * review uncovered instead of silently inheriting it.
     */
    authoredControlIds: canonicalArrayBy(CanonicalTextSchema, (value) => value, 2).optional(),
    controlKind: V9ControlKindSchema,
    scope: V9ControlScopeSchema,
    capabilities: canonicalArrayBy(V9ControlCapabilitySchema, (capability) => capability),
    capSemantics: V9ControlCapSemanticsSchema,
    claimImpairment: V9ClaimImpairmentSchema,
    economicLossScope: V9EconomicLossScopeSchema,
    authority: V9ControlAuthoritySchema,
    delaySec: z.number().int().nonnegative().nullable(),
    materialSupplyShare: FractionSchema.nullable(),
    bridgeReach: canonicalArrayBy(V9BridgeReachV1Schema, (reach) => reach.key, 1).optional(),
    // A reviewer authored a scoped open question naming this control, and that
    // review is fresh at compile time. Grants the bounded scoped-gap ceiling
    // instead of the control-unverified ceiling while the question stays open.
    scopedQuestionFresh: z.boolean().optional(),
    scopedQuestionSubject: V9ControlQuestionSubjectSchema.optional(),
    keyCustody: V9KeyCustodySchema,
    /** Authored hardware storage exists but failed its independent review clock. */
    keyCustodyReviewUnavailable: z.boolean().optional(),
    modulesOrGuards: V9ModulesOrGuardsSchema,
    executionScope: V9InProcessControlExecutionScopeSchema.optional(),
    /** Selected path on an execution-complete split fact; the full certificate still owns closure. */
    executionPathId: CanonicalTextSchema.optional(),
    executionScopeContributors: z.array(z.object({ authorityKey: CanonicalTextSchema, scope: V9InProcessControlExecutionScopeSchema.optional() }).strict()).min(1).optional(),
    executionScopeComplete: z.boolean().optional(),
    scopeDiagnostics: CanonicalStringArraySchema.optional(),
    moduleImpact: V9ExactControlPolicySchema.shape.moduleImpactStates.element.optional(),
    issuanceFactsRef: CanonicalTextSchema.optional(),
    issuanceGovernance: V9IssuanceGovernanceSchema.optional(),
    issuanceProcess: V1005IssuanceProcessSchema.optional(),
    processDiagnostics: z.array(V1005ProcessDiagnosticSchema).optional(),
    incidentState: V9IncidentStateSchema,
    incidentCoverage: V9IncidentCoverageSchema.optional(),
    failureDomains: CanonicalFailureDomainsSchema,
  })
  .strict();

export const V9DeploymentControlFactV2Schema = V9DeploymentControlFactBaseSchema
  .extend({
    sourceGenerationId: CanonicalTextSchema,
    status: V9FactStatusV2Schema,
    factorStatuses: V9ControlFactorStatusesSchema.optional(),
  })
  .strict()
  .superRefine((control, ctx) => {
    const coverage = control.incidentCoverage;
    if (coverage !== undefined) {
      const expectedControlIds = control.authoredControlId === "*"
        ? (control.authoredControlIds ?? [])
        : control.authoredControlId === undefined ? ["*"] : [control.authoredControlId];
      const bound = [...coverage.contributorControlIds].sort();
      const expected = [...expectedControlIds].sort();
      if (bound.length !== expected.length || bound.some((controlId, index) => controlId !== expected[index])) {
        issue(ctx, ["incidentCoverage", "contributorControlIds"], "Coverage must name exactly this fact's authored contributor ids, or the lane wildcard when it has none");
      }
    }
    if (control.issuanceFactsRef !== undefined &&
        (control.controlKind === "bridge" || control.issuanceGovernance !== undefined ||
          control.issuanceProcess !== undefined || control.processDiagnostics !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["issuanceFactsRef"], message: "Native issuance references cannot duplicate inline governance, process or diagnostics" });
    }
    if (control.authority?.model === "multisig") {
      if (!control.authority.weightedQuorum && (!control.authority.threshold || control.authority.threshold.required > control.authority.threshold.total)) {
        ctx.addIssue({ code: "custom", path: ["authority", "threshold"], message: "Multisig threshold is invalid" });
      }
    } else if (control.authority?.threshold !== null && control.authority !== null) {
      issue(ctx, ["authority", "threshold"], "Only multisig controls use thresholds");
    }
    if (control.status.observationState === "known" && control.status.applicability.state === "required") {
      if (control.authority === null || control.failureDomains.length === 0) {
        ctx.addIssue({ code: "custom", message: "Known required controls need authority and failure-domain identity" });
      }
      if (
        (control.capSemantics.kind === "unknown" && (control.factorStatuses?.capAuthority?.observationState ?? "known") === "known") ||
        (control.claimImpairment === "unknown" && (control.factorStatuses?.claimImpairment?.observationState ?? "known") === "known") ||
        (control.economicLossScope === "unknown" && (control.factorStatuses?.economicLossScope?.observationState ?? "known") === "known")
      ) {
        issue(ctx, undefined, "Known required controls need reviewed cap and economic-loss semantics");
      }
    }
    if (control.capSemantics.kind === "bounded" && control.capSemantics.bound === null) {
      ctx.addIssue({ code: "custom", path: ["capSemantics", "bound"], message: "Bounded control requires a bound" });
    }
    if (control.capSemantics.kind === "not-applicable" && control.capSemantics.bound !== null) {
      issue(ctx, ["capSemantics", "bound"], "Not-applicable cap cannot carry a bound");
    }
    if (control.capSemantics.bound?.unit === "supply-fraction" && control.capSemantics.bound.amount > 1) {
      issue(ctx, ["capSemantics", "bound", "amount"], "Supply-fraction bound cannot exceed 1");
    }
    if ((control.claimImpairment === "none") !== (control.economicLossScope === "access-only")) {
      issue(ctx, ["economicLossScope"], "Access-only scope must be explicitly non-claim-impairing");
    }
    if (
      control.capabilities.length === 1 &&
      control.capabilities[0] === "freeze" &&
      (control.claimImpairment !== "none" || control.economicLossScope !== "access-only")
    ) {
      ctx.addIssue({ code: "custom", message: "Freeze-only posture cannot be classified as claim-impairing" });
    }
  });
export type V9DeploymentControlFactV2 = z.infer<typeof V9DeploymentControlFactV2Schema>;
