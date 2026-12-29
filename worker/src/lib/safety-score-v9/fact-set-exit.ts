import { redemptionAllInCostBps } from "@shared/lib/exit-route-capacity-point";
import { exitRouteCostBpsAtBound } from "@shared/types/exit-route";
import { redemptionRouteId } from "@shared/lib/redemption-route-identity";
import { hasUnresolvedFluidSwaps } from "@shared/lib/fluid-swap-status";
import { normalizeFailureDomains } from "@shared/lib/safety-score-v9/primitives";
import { z } from "zod";
import { resolvedExitRouteOutputAssetKeys } from "@shared/lib/exit-route-output";
import {
  getRedemptionBackstopConfig,
  resolveV9RedemptionRouteCostBpsAtNotional,
  type RedemptionBackstopConfig,
} from "@shared/lib/redemption-backstops";
import { resolveDefaultHolderEligibility } from "@shared/lib/redemption-backstop-configs/shared";
import {
  resolveReviewedRedemptionSettlement,
  resolveReviewedRedemptionSettlementDelay,
} from "@shared/lib/redemption-backstop-configs/settlement";
import { resolveReviewedRouteSuspension } from "@shared/lib/redemption-route-suspension";
import type { RedemptionBackstopEntry, RedemptionRouteSuspension } from "@shared/types/redemption";
import { allocationReviewClockSec as reviewAdmissionClockSec } from "@shared/types/safety-score-v9-allocation";
import { isDexExitRouteCoverageWithinRouteBudget } from "@shared/lib/p4-exit-route-capability-policy";
import { isDexExitRouteScoreEligible } from "@shared/lib/p4-exit-route-capability-policy";
import { canonicalV9RouteKey } from "@shared/lib/safety-score-v9/facts";
import {
  createV9EvidenceReference,
  createV9FactStatus,
  notApplicableV9Fact,
  requiredV9Applicability,
} from "@shared/lib/safety-score-v9/evidence";
import {
  createV9FactGapV3,
  optionalExitV9Path,
} from "@shared/lib/safety-score-v9/reasons";
import { compareText, domainDigest } from "@shared/lib/safety-score-v9/primitives";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { resolveChainId } from "@shared/types/chain-identity";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { hasCompleteEligibleProviderSupply, REVIEWED_ECONOMIC_SUPPLY_PLANS } from "./supply-attribution-contract";
import { safetyScoreV9ChainSupplyObservedAtSec, safetyScoreV9ChainSupplyMaxAgeSec } from "./supply-attribution";
import { evaluateV9Exit, isV9CreditableNonAtomicRedemption, projectV9ExitEvaluationRoute, selectV9ExitCirculatingUsd, selectV9ExitStressRequest } from "@shared/lib/safety-score-v9/exit";
import { loadV9CandidateMethodologyPolicy, unknownQuality, V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import type { V9ValidatedPolicyEnvelope } from "@shared/types/safety-score-v9";
import { admitExitExecutionCertificate, exitExecutionInputGenerationId, exitExecutionReviewDigest, resolveExitExecutionBoundPoint, validateExitExecutionModelReviews } from "@shared/lib/safety-score-v9/exit-execution";
import reviewedExecutionModels from "@shared/data/safety-score-v9/exit-execution-model-reviews-v1.json";
import { canonicalV9ExecutionCostKey } from "@shared/types/safety-score-v9-fact-primitives";
import {
  findRedemptionReserveQuarantine, redemptionReserveQuarantineScope, resolveRedemptionReserveQuarantineCause,
} from "./redemption-reserve-quarantine";
import { currentRedemptionHold } from "../redemption-backstop/reserve-reading";
import { reserveBackedRedemptionRouteMaxAgeSec } from "./redemption-route-freshness";
import { resolveOutput, usesPrimaryRedemptionReviewTerms } from "../redemption-exit-route-observations";
import {
  buildOutputReview,
  hasUsableRedemptionCapacityObservation,
  isUnpricedExitPayout,
  redemptionExecutionModel,
  redemptionHolderAccess,
  redemptionSettlement,
  resolveUnquotedRedemptionCostBps,
} from "./extension-routes";
import type {
  V9AssetFactsV3,
  V9EvidenceResponsibility,
  V9ExitRouteFactV2,
  V9FactGapV3,
  V9FactStatusV2,
  V9FailureDomainRef,
} from "@shared/types/safety-score-v9-facts";
import type {
  ExitRouteObservation,
  ExitRouteObservationCoverage,
  ExitExecutionModelReview,
} from "@shared/types/exit-route";
import { getDexMeasuredExecutionFreshnessMaxSec } from "@shared/types/measured-execution";
import {
  RejectionSchema,
  RouteOutputReviewSchema,
  RouteReviewSchema,
  RouteValuationSchema,
} from "./fact-set-schema";
import {
  addEvidence,
  addGap,
  missingLocalFact,
  componentResearchEvidence,
  assertKnownComponentEvidenceCurrent,
  createRuntimeGapVerdict,
  evidenceGapClassificationsFor,
  PHYSICAL_DELIVERY_CAPACITY_POLICY_RULE_ID,
  type AssetBuildContext,
} from "./fact-set-context";

// Every asset and route in one compiler input uses the same evidence clock.
// Reuse its immutable policy instead of parsing, hashing and freezing it again
// for each route; the weak key cannot retain a completed publication's input.
const executionPolicies = new WeakMap<AssetBuildContext["fixedInput"], {
  clockSec: number;
  policy: V9ValidatedPolicyEnvelope;
}>();
const executionReviews = new WeakMap<V9ValidatedPolicyEnvelope, readonly ExitExecutionModelReview[]>();

function executionReviewsForPolicy(policy: V9ValidatedPolicyEnvelope) {
  const cached = executionReviews.get(policy);
  if (cached) return cached;
  const reviews = validateExitExecutionModelReviews(reviewedExecutionModels, policy);
  executionReviews.set(policy, reviews);
  return reviews;
}

function executionPolicyForInput(context: AssetBuildContext): V9ValidatedPolicyEnvelope {
  const { fixedInput } = context;
  const cached = executionPolicies.get(fixedInput);
  if (cached?.clockSec === fixedInput.clockSec) return cached.policy;
  const policy = loadV9CandidateMethodologyPolicy(fixedInput.clockSec);
  executionPolicies.set(fixedInput, { clockSec: fixedInput.clockSec, policy });
  return policy;
}

function scopeFailureDomains(
  observation: ExitRouteObservation,
  lane: "dex" | "redemption",
): V9FailureDomainRef[] {
  const scope = observation.scope;
  if (scope.kind === "chain-contract") {
    return [
      { kind: "chain", key: scope.chain },
      {
        kind: lane === "dex" ? "dex-protocol" : "redemption-rail",
        // A producer/model family is not a shared redemption endpoint.
        // Match execution certificates' exact provider identity instead.
        key: lane === "dex"
          ? scope.protocol
          : `provider:${canonicalExitRouteScopedKey(scope.chain, scope.contractOrPoolId)}`,
      },
    ];
  }
  if (scope.kind === "venue") return [{ kind: "dex-protocol", key: scope.protocol }];
  if (scope.kind === "issuer") return [{ kind: "redemption-rail", key: scope.issuerId }];
  return [
    { kind: "redemption-rail", key: scope.protocol },
    ...(scope.chain ? [{ kind: "chain" as const, key: scope.chain }] : []),
  ];
}

function routeEvidence(
  context: AssetBuildContext,
  lane: "dex" | "redemption",
  observation: ExitRouteObservation,
  disposition: "observed" | "rejected",
  rejection: z.infer<typeof RejectionSchema> | null,
  retained: boolean,
  hold?: NonNullable<RedemptionBackstopEntry["reserveInput"]>["heldRedemption"],
): string {
  const generationId = hold?.attemptId ?? observation.executionCertificate?.observationGenerationId ??
    (lane === "dex" ? context.fixedInput.dexGenerationId : context.fixedInput.redemptionGenerationId);
  // Documented-terms evidence lives on the review cadence the policy states
  // (semantic.exit.documentedTermsMaxAgeSec), not the producer cron cadence.
  const maxAgeSec = hold?.maxAgeSec ?? observation.executionCertificate?.sourceMaxAgeSec ?? (
    lane === "dex"
      ? observation.evidenceKind === "measured-executable-depth"
        ? Math.max(context.extension.routeFreshness.dexMaxAgeSec, getDexMeasuredExecutionFreshnessMaxSec())
        : context.extension.routeFreshness.dexMaxAgeSec
      : observation.evidenceKind === "documented-terms"
        ? context.extension.routeFreshness.documentedTermsMaxAgeSec
        : retained
          ? context.extension.routeFreshness.redemptionMaxAgeSec
          : reserveBackedRedemptionRouteMaxAgeSec(
              observation,
              context.fixedInput.redemptionBackstopMap[context.asset.assetId],
              context.extension.routeFreshness.redemptionMaxAgeSec,
            ));
  return addEvidence(
    context,
    createV9EvidenceReference(
      {
        evidenceId: `${context.asset.assetId}:route:${lane}:${observation.routeId}:${retained ? "retained" : "base"}`,
        sourceId: hold ? "held-reserve-redemption" : retained ? "safety-score-v9-retained-route-overlay" : `report-cards-${lane}-route-observation`,
        sourceGenerationId: retained ? context.extension.sources.researchOverlays.generationId : generationId,
        disposition,
        observedAtSec: observation.observedAt,
        contentSha256: domainDigest("safety-score-v9.route-observation.v1", observation),
        maxAgeSec,
        rejection,
      },
      context.fixedInput.clockSec,
    ),
  );
}


function outputValuationEvidence(
  context: AssetBuildContext,
  routeKey: string,
  valuation: z.infer<typeof RouteValuationSchema>,
): string {
  return addEvidence(
    context,
    createV9EvidenceReference(
      {
        evidenceId: `${context.asset.assetId}:route-valuation:${routeKey}`,
        sourceId: valuation.sourceId,
        sourceGenerationId: valuation.sourceGenerationId,
        disposition: "observed",
        observedAtSec: valuation.observedAtSec,
        url: valuation.url,
        contentSha256: valuation.contentSha256,
        maxAgeSec: valuation.maxAgeSec,
      },
      context.fixedInput.clockSec,
    ),
  );
}

function resolvedBaseRouteOutput(observation: ExitRouteObservation): {
  kind: "tracked-stablecoin" | "fiat" | "collateral" | "physical-commodity-delivery";
  assetKeys: string[];
} | null {
  const output = observation.output;
  if (output.kind !== "tracked-stablecoin" && output.kind !== "fiat" && output.kind !== "collateral" && output.kind !== "physical-commodity-delivery") return null;
  const assetKeys = resolvedExitRouteOutputAssetKeys(output);
  return assetKeys ? { kind: output.kind, assetKeys } : null;
}

function assertRouteOutputReviewMatchesBase(
  assetId: string,
  routeKey: string,
  observation: ExitRouteObservation,
  review: z.infer<typeof RouteOutputReviewSchema> | null,
): void {
  const base = resolvedBaseRouteOutput(observation);
  if (!base || !review) return;
  if (base.kind !== review.kind || stableJsonStringifyV1(base.assetKeys) !== stableJsonStringifyV1(review.assetKeys)) {
    throw new Error(`Route output review conflicts with exact base facts for ${assetId}:${routeKey}`);
  }
}

function routeGap(
  context: AssetBuildContext,
  routeKey: string,
  suffix: string,
  observationState: Exclude<V9FactStatusV2["observationState"], "known">,
  reasonCode: V9FactGapV3["reasonCode"],
  responsibility: V9EvidenceResponsibility,
  message: string,
  evidenceRefIds: readonly string[],
): string {
  const causeScope = { pillar: "exit" as const, componentKey: "exit-route", factorKey: suffix,
    routeKey, exposureId: null, requiredDatum: suffix };
  const reference = evidenceRefIds.map((id) => context.evidence.get(id)).find((reference) =>
    reference?.freshness.state === "stale" || reference?.disposition === "rejected");
  const runtime = reference ? createRuntimeGapVerdict({
    assetId: context.asset.assetId, scope: causeScope, sourceId: reference.sourceId,
    sourceGenerationId: reference.sourceGenerationId,
    observedAtSec: context.fixedInput.clockSec, asOfSec: context.fixedInput.clockSec,
    producerState: reference.freshness.state === "stale" ? "stale-producer" : "producer-failed",
    rejectionCode: reference.rejection?.code ?? "route-observation-stale", reason: message,
  }) : undefined;
  if (runtime) addEvidence(context, runtime.evidence);
  return addGap(
    context,
    createV9FactGapV3({
      gapId: `${context.asset.assetId}:gap:route:${routeKey}:${suffix}`,
      reasonCode,
      ownerDomain: "exit",
      policyRuleId: suffix === "output" ? "v9.exit.output-valuation" : "v9.exit.same-notional-route",
      observationState,
      responsibility,
      path: optionalExitV9Path(routeKey),
      message,
      evidenceRefIds,
      causeScope,
      ...(runtime ? { causeProof: runtime.verdict.proof } : {}),
    }),
  );
}

function buildSuspendedRoute(context: AssetBuildContext, suspension: RedemptionRouteSuspension): V9ExitRouteFactV2 {
  const generationId = context.fixedInput.redemptionGenerationId;
  const routeKey = canonicalV9RouteKey("redemption", generationId, suspension.routeId);
  const adverseFactId = `${context.asset.assetId}:route-suspension:${suspension.routeId}`;
  const causeScope = { pillar: "exit" as const, componentKey: "exit-route", factorKey: "suspended",
    routeKey, exposureId: null, requiredDatum: "suspended" };
  const evidenceId = addEvidence(context, createV9EvidenceReference({
    evidenceId: `${context.asset.assetId}:route-suspension:${suspension.routeId}`,
    sourceId: "reviewed-redemption-channel-suspension",
    sourceGenerationId: context.extension.sources.researchOverlays.generationId,
    disposition: "observed",
    observedAtSec: Date.parse(`${suspension.reviewedAt}T00:00:00Z`) / 1_000,
    contentSha256: domainDigest("safety-score-v10.route-suspension.v1", suspension),
    url: suspension.sources[0]!.url,
    causeBinding: { assetId: context.asset.assetId, scope: causeScope,
      producerState: null, rejectionCode: null, adverseFactId },
  }, context.fixedInput.clockSec));
  const gapId = addGap(context, createV9FactGapV3({
    gapId: `${context.asset.assetId}:gap:route:${routeKey}:suspended`,
    reasonCode: "unsupported-same-notional-route",
    ownerDomain: "exit", policyRuleId: "v9.exit.same-notional-route",
    observationState: "bounded-unknown", responsibility: "measured-adverse",
    causeProof: { cause: "D", adverseFactId, evidenceRefIds: [evidenceId] },
    causeScope, path: optionalExitV9Path(routeKey),
    message: `${suspension.channel}: ${suspension.reason} This channel has no eligible capacity; independent exits and recovery remain unmeasured.`,
    evidenceRefIds: [evidenceId],
  }));
  const status = createV9FactStatus({
    applicability: requiredV9Applicability("v9.exit.same-notional-route"),
    observationState: "bounded-unknown", evidenceRefIds: [evidenceId], gapIds: [gapId],
  });
  return {
    routeKey, routeId: suspension.routeId, routeSuspension: suspension, lane: "redemption",
    sourceGenerationId: generationId,
    routeFamily: getRedemptionBackstopConfig(context.asset.assetId)?.routeFamily === "offchain-issuer" ? "issuer-redemption" : "protocol-redemption",
    holderAccess: "unknown", executionModel: "unknown", executionCertainty: "unknown",
    modelConfidence: "low", observationConfidence: "unknown", observationHistory: null,
    evidenceKind: "documented-terms", coverageClass: "diagnostic", capacityScoringHorizon: "unknown",
    settlementModel: "unknown", settlementSlaSec: null,
    queueDepthUsd: null, dailyLimitUsd: null, minRedeemUsd: null, settlementEvidenceRefIds: [],
    physicalResourceKeys: [], status, scoreEligible: false, request: null, capacityCurve: [],
    output: { status, kind: "unknown", assetKeys: [], basketWeights: [], valuation: null },
    failureDomains: [{ kind: "redemption-rail", key: suspension.channel }],
  };
}
function capacityEvidenceTierForObservation(
  observation: ExitRouteObservation,
  redemption?: RedemptionBackstopEntry,
): NonNullable<ExitRouteObservation["capacityEvidenceTier"]> {
  if (observation.capacityEvidenceTier && observation.capacityEvidenceTier !== "unknown") {
    return observation.capacityEvidenceTier;
  }
  // Older queue observations may omit the tier, but their captured method
  // still proves proxy measurement rather than direct executable inventory.
  if (redemption?.capacityKind === "live-queue" || redemption?.capacityKind === "live-proxy-validated") {
    return "live-queue-proxy";
  }
  // A positive method identity is not a missing datum merely because an older
  // producer did not serialize the tier. Freshness/admission remains separate.
  switch (observation.evidenceKind) {
    case "measured-executable-depth":
    case "direct-orderbook-depth":
    case "live-reserve-state":
    case "onchain-contract-state":
      return "live-direct";
    case "documented-terms":
      return "documented";
    case "reserve-based-amm-simulation":
    case "generic-tvl-proxy":
    case "synthetic-or-fallback":
      return "heuristic";
    default:
      return "unknown";
  }
}


const PHYSICAL_DELIVERY_CAPACITY_NOT_APPLICABLE_RATIONALE =
  "Physical-commodity delivery redeems for metal rather than dollars; same-notional USD exit capacity is not applicable.";

function physicalDeliveryCapacityNotApplicableStatus(evidenceRefIds: readonly string[]): V9FactStatusV2 {
  return createV9FactStatus({
    applicability: notApplicableV9Fact(
      PHYSICAL_DELIVERY_CAPACITY_POLICY_RULE_ID,
      PHYSICAL_DELIVERY_CAPACITY_NOT_APPLICABLE_RATIONALE,
    ),
    observationState: "known",
    evidenceRefIds,
  });
}

function buildRoute(
  context: AssetBuildContext,
  args: {
    lane: "dex" | "redemption";
    observation: ExitRouteObservation;
    review: z.infer<typeof RouteReviewSchema> | undefined;
    disposition: "observed" | "rejected";
    rejection: z.infer<typeof RejectionSchema> | null;
    retained: boolean;
  },
  supply: V9AssetFactsV3["supply"],
): V9ExitRouteFactV2 {
  const suspension = args.lane === "redemption" ? resolveReviewedRouteSuspension(
    getRedemptionBackstopConfig(context.asset.assetId), args.observation.routeId, context.fixedInput.clockSec,
  ) : undefined;
  if (suspension) return buildSuspendedRoute(context, suspension);
  const redemption = args.lane === "redemption"
    ? context.fixedInput.redemptionBackstopMap[context.asset.assetId] : undefined;
  const hold = !args.retained && !args.observation.executionCertificate && redemption &&
    args.observation.routeId === redemptionRouteId(context.asset.assetId, redemption.routeFamily)
    ? redemption.reserveInput?.heldRedemption : undefined;
  if (hold && (args.observation.observedAt !== hold.observedAt ||
      !currentRedemptionHold(context.asset.assetId, hold, context.fixedInput.clockSec))) {
    args = { ...args, disposition: "rejected", rejection: {
      code: "redemption-hold-invalid", reason: "The held reading expired or no longer matches the route.",
      rejectedAtSec: context.fixedInput.clockSec,
    } };
  }
  if (redemption && (redemption.routeStatus === "paused" || redemption.routeStatus === "suspended") &&
    usesPrimaryRedemptionReviewTerms(context.asset.assetId, args.observation)) {
    args = { ...args, disposition: "rejected", rejection: {
      code: "redemption-route-closed", reason: "The captured primary redemption channel is closed.",
      rejectedAtSec: context.fixedInput.clockSec,
    } };
  }
  const generationId =
    args.lane === "dex" ? context.fixedInput.dexGenerationId : context.fixedInput.redemptionGenerationId;
  const routeKey = canonicalV9RouteKey(args.lane, generationId, args.observation.routeId);
  const certificate = args.observation.executionCertificate;
  const supplyUsd = selectV9ExitCirculatingUsd(supply);
  const executionPolicy = args.observation.executionModelId ? executionPolicyForInput(context) : null;
  const executionRequest = executionPolicy ? selectV9ExitStressRequest(supplyUsd, executionPolicy) : null;
  const measuredRequest = certificate && executionRequest ? resolveExitExecutionBoundPoint(certificate, executionRequest) : null;
  const executionAdmission = args.observation.executionModelId
    ? certificate && executionPolicy && measuredRequest
      ? admitExitExecutionCertificate({
          certificate, envelope: executionPolicy, assetId: context.asset.assetId, clockSec: context.fixedInput.clockSec,
          inputGenerationId: exitExecutionInputGenerationId(context.asset.assetId, measuredRequest, certificate.inputReference),
          observationGenerationId: domainDigest("safety-score-v10.exit-execution-source.v1", certificate.source),
          request: measuredRequest,
          reviews: executionReviewsForPolicy(executionPolicy),
        })
      : { state: "unavailable" as const, reason: "execution-certificate-missing", responsibility: "method-unsupported" as const }
    : null;
  if (executionAdmission?.state === "unavailable" && args.disposition === "observed") {
    args = {
      ...args,
      disposition: "rejected",
      rejection: {
        code: executionAdmission.reason,
        reason: executionAdmission.reason,
        rejectedAtSec: context.fixedInput.clockSec,
      },
    };
  }
  const evidenceId = routeEvidence(
    context,
    args.lane,
    args.observation,
    args.disposition,
    args.rejection,
    args.retained,
    hold,
  );
  const evidence = context.evidence.get(evidenceId)!;
  const baseDomains = scopeFailureDomains(args.observation, args.lane);
  const rejectedFactorStatuses: V9ExitRouteFactV2["factorStatuses"] = {};
  if (evidence.disposition === "rejected") {
    for (const factorKey of ["capacity", "observationConfidence", "cost", "capacityEvidenceTier"] as const) {
      const factorGapId = routeGap(context, routeKey, factorKey, "unsupported", "unsupported-same-notional-route",
        "producer-failed", `Rejected route telemetry cannot establish current ${factorKey}.`, [evidenceId]);
      rejectedFactorStatuses[factorKey] = createV9FactStatus({
        applicability: requiredV9Applicability("v9.exit.route-factors"), observationState: "unsupported",
        evidenceRefIds: [evidenceId], gapIds: [factorGapId],
      });
    }
  }

  if (!args.review) {
    const gapId = routeGap(
      context,
      routeKey,
      "semantics",
      args.disposition === "rejected" ? "unsupported" : "bounded-unknown",
      "unsupported-same-notional-route",
      args.disposition === "rejected" ? "method-unsupported" : "integration-missing",
      "The base observation lacks reviewed v9 access, execution-cost, settlement, resource, and output semantics.",
      [evidenceId],
    );
    const status = createV9FactStatus({
      applicability: requiredV9Applicability("v9.exit.same-notional-route"),
      observationState: args.disposition === "rejected" ? "unsupported" : "bounded-unknown",
      evidenceRefIds: [evidenceId],
      gapIds: [gapId],
    });
    return {
      routeKey,
      routeId: args.observation.routeId,
      lane: args.lane,
      sourceGenerationId: generationId,
      routeFamily: args.observation.routeFamily,
      holderAccess: "unknown",
      executionModel: "unknown",
      executionCertainty: "unknown",
      modelConfidence: "low",
      observationConfidence: args.observation.confidence,
      observationHistory: args.observation.observationHistory ?? null,
      evidenceKind: args.observation.evidenceKind,
      capacityEvidenceTier: capacityEvidenceTierForObservation(args.observation, redemption),
      ...(args.observation.feeEvidence ? { feeEvidence: args.observation.feeEvidence } : {}),
      factorStatuses: rejectedFactorStatuses,
      coverageClass: "diagnostic",
      capacityScoringHorizon: "unknown",
      settlementModel: "unknown",
      settlementSlaSec: null,
      queueDepthUsd: null,
      dailyLimitUsd: null,
      minRedeemUsd: null,
      settlementEvidenceRefIds: [],
      physicalResourceKeys: [],
      status,
      scoreEligible: false,
      settlementBoundUnproven: args.observation.settlementBoundUnproven === true,
      request: null,
      capacityCurve: [],
      output: {
        status,
        kind: "unknown",
        assetKeys: [],
        basketWeights: [],
        valuation: null,
      },
      failureDomains: baseDomains,
    };
  }

  const costByKey = new Map(
    args.review.executionCosts.map((point) => [canonicalV9ExecutionCostKey(point), point]),
  );
  const rawCurve = args.observation.capacityCurve ?? [args.observation];
  const usableCapacity = !redemption ||
    hasUsableRedemptionCapacityObservation(redemption, args.observation, context.fixedInput.clockSec);
  const observation = args.observation;
  const modelledRedemption = args.lane === "redemption" && !observation.executionModelId && !observation.physicalToUsd;
  const valuation = args.review.output?.valuation;
  const retention = valuation ? valuation.unitValueUsd / valuation.expectedUnitValueUsd : 1;
  // Normalize priced inventory to gross input before materiality and request
  // clipping. Undo only the producer mark, never a weaker review valuation.
  const inventoryMark = modelledRedemption && usableCapacity && observation.capacityValueBasis === "valued-output"
    ? observation.outputUnitValueUsd! / observation.outputExpectedUnitValueUsd! : 1;
  // The primary profile retains the proceeds before the producer caps each
  // request. A premium can make a partial gross fill look fully funded.
  const profileProceeds = inventoryMark > 1 && redemption &&
    observation.routeId === redemptionRouteId(redemption.stablecoinId, redemption.routeFamily)
    ? redemption.capacityProfile?.scoringUsd : null;
  const unquantified = args.review.feeEvidence === undefined ? observation.feeEvidence : args.review.feeEvidence;
  const pricedCurve = rawCurve.map((point) => {
    const cost = costByKey.get(canonicalV9ExecutionCostKey(point));
    if (!cost) throw new Error(`Missing execution cost for ${context.asset.assetId}:${routeKey}`);
    costByKey.delete(canonicalV9ExecutionCostKey(point));
    const sameRequest = point.requestedNotionalUsd === observation.requestedNotionalUsd &&
      point.maxCostBps === observation.maxCostBps;
    const recorded = Math.max(point.allInCostBps ?? 0, sameRequest ? observation.allInCostBps ?? 0 : 0);
    // Legacy reviews encode null as the ceiling. For an unquoted boundary
    // point check the nullable resolution before charging the reviewed fee.
    const measuredFee = cost.executionCostBps !== point.maxCostBps || (!unquantified &&
      (point.executionCostBps !== undefined || (sameRequest && observation.executionCostBps !== undefined) ||
        (modelledRedemption && redemption !== undefined &&
          resolveUnquotedRedemptionCostBps(redemption, point.requestedNotionalUsd, context.fixedInput) === point.maxCostBps)));
    const allIn = modelledRedemption ? Math.max(
      redemptionAllInCostBps(measuredFee ? cost.executionCostBps : 0, retention, point.maxCostBps),
      exitRouteCostBpsAtBound(recorded, point.maxCostBps),
    ) : undefined;
    const rejected = cost.executionCostBps > point.maxCostBps || (allIn !== undefined && allIn > point.maxCostBps);
    const proceeds = point.executableUsd === point.requestedNotionalUsd &&
      profileProceeds != null && profileProceeds > point.executableUsd ? profileProceeds : point.executableUsd;
    const executableUsd = rejected ? 0 : inventoryMark === 1 ? point.executableUsd :
      Math.min(point.requestedNotionalUsd, proceeds / inventoryMark);
    const retainAllIn = allIn !== undefined && (allIn > cost.executionCostBps ||
      (measuredFee && cost.executionCostBps === point.maxCostBps));
    return {
      requestedNotionalUsd: point.requestedNotionalUsd,
      maxCostBps: point.maxCostBps,
      executableUsd,
      completionRatio: rejected ? 0 : inventoryMark === 1 ? point.completionRatio : executableUsd / point.requestedNotionalUsd,
      executionCostBps: cost.executionCostBps,
      ...(retainAllIn ? { allInCostBps: allIn } : {}),
    };
  });
  if (costByKey.size > 0) throw new Error(`Unmatched execution costs for ${context.asset.assetId}:${routeKey}`);
  // Retain the original capture outside the scored fact, but do not turn a
  // legal full-supply entitlement or an explicit capacity gap into a quote.
  const capacityCurve = usableCapacity ? pricedCurve : [];

  let routeState: V9FactStatusV2["observationState"] = "known";
  if (args.disposition === "rejected") routeState = "unsupported";
  else if (!usableCapacity) routeState = "missing";
  else if (evidence.freshness.state === "stale") routeState = "stale";
  if (executionAdmission?.state === "unavailable") routeState = "unsupported";
  assertRouteOutputReviewMatchesBase(context.asset.assetId, routeKey, args.observation, args.review.output);
  // Physical-commodity delivery redeems for metal rather than dollars, so
  // same-notional USD capacity is not applicable (2026-11-24 owner ruling 5).
  // Skip creating a placeholder capacity gap and emit an explicit
  // not-applicable route status only when the documented-terms evidence is not
  // stale; stale evidence keeps the required/missing route status and its
  // stale-producer gap while leaving factorStatuses.capacity not-applicable.
  const physicalDeliveryCapacityNotApplicable =
    args.disposition !== "rejected" &&
    executionAdmission?.state !== "unavailable" &&
    !usableCapacity &&
    args.review.output?.kind === "physical-commodity-delivery" &&
    args.review.output?.sameNotionalEligible === false;
  const physicalDeliveryRouteStatusNotApplicable =
    physicalDeliveryCapacityNotApplicable && evidence.freshness.state !== "stale";
  const routeGapId =
    routeState === "known" || physicalDeliveryRouteStatusNotApplicable
      ? null
      : routeGap(
          context,
          routeKey,
          routeState === "missing" ? "capacity" : routeState === "stale" ? "stale" : "rejected",
          routeState,
          routeState === "missing" || routeState === "stale" ? "missing-runtime-route-evidence" : "unsupported-same-notional-route",
          executionAdmission?.state === "unavailable" ? executionAdmission.responsibility : routeState === "missing" ? "unresearched"
            : routeState === "stale" ? "producer-failed" : "method-unsupported",
          executionAdmission?.state === "unavailable" ? executionAdmission.reason : routeState === "missing"
            ? observation.evidenceKind === "documented-terms"
              ? "The documented channel has no admitted executable capacity bound; legal entitlement is diagnostic only."
              : "The captured redemption capacity lacks a verified unit basis or current payout price."
            : routeState === "stale" ? "The retained route observation is older than the lane freshness bound."
              : "The retained route observation was rejected by its producer or review process.",
          [evidenceId],
        );
  const routeStatus = physicalDeliveryRouteStatusNotApplicable
    ? physicalDeliveryCapacityNotApplicableStatus([evidenceId])
    : createV9FactStatus({
        applicability: requiredV9Applicability("v9.exit.same-notional-route"),
        observationState: routeState,
        evidenceRefIds: [evidenceId],
        gapIds: routeGapId ? [routeGapId] : [],
      });

  let output: V9ExitRouteFactV2["output"];
  if (args.disposition === "rejected") {
    output = {
      status: routeStatus,
      kind: "unknown",
      assetKeys: [],
      basketWeights: [],
      valuation: null,
    };
  } else if (!args.review.output?.valuation) {
    const outputResponsibility =
      args.review.output !== null
        ? "producer-failed"
        : (args.review.unresolvedOutputResponsibility ?? "integration-missing");
    const gapId = routeGap(
      context,
      routeKey,
      "output",
      "missing",
      "unresolved-exit-output",
      outputResponsibility,
      "The route output does not have an explicit same-notional USD valuation.",
      [evidenceId],
    );
    output = {
      status: createV9FactStatus({
        applicability: requiredV9Applicability("v9.exit.output-valuation"),
        observationState: "missing",
        evidenceRefIds: [],
        gapIds: [gapId],
      }),
      kind: args.review.output?.kind ?? "unknown",
      ...(args.review.output?.sameNotionalEligible === false ? { sameNotionalEligible: false as const } : {}),
      ...(args.review.output?.unboundedDeliveryCap !== undefined ? { unboundedDeliveryCap: args.review.output.unboundedDeliveryCap } : {}),
      assetKeys: args.review.output?.assetKeys ?? [],
      basketWeights: args.review.output?.basketWeights ?? [],
      valuation: null,
    };
  } else {
    const reviewOutput = args.review.output;
    const valuationInput = reviewOutput.valuation!;
    const valuationEvidenceId = outputValuationEvidence(context, routeKey, valuationInput);
    const valuationEvidence = context.evidence.get(valuationEvidenceId)!;
    const outputState = valuationEvidence.freshness.state === "stale" ? "stale" : "known";
    const outputGapId =
      outputState === "stale"
        ? routeGap(
            context,
            routeKey,
            "output",
            "stale",
            "unresolved-exit-output",
            "producer-failed",
            "The last-known route output valuation is older than its freshness bound.",
            [valuationEvidenceId],
          )
        : null;
    output = {
      status: createV9FactStatus({
        applicability: requiredV9Applicability("v9.exit.output-valuation"),
        observationState: outputState,
        evidenceRefIds: [valuationEvidenceId],
        gapIds: outputGapId ? [outputGapId] : [],
      }),
      kind: reviewOutput.kind,
      ...(reviewOutput.sameNotionalEligible === false ? { sameNotionalEligible: false as const } : {}),
      ...(reviewOutput.unboundedDeliveryCap !== undefined ? { unboundedDeliveryCap: reviewOutput.unboundedDeliveryCap } : {}),
      assetKeys: reviewOutput.assetKeys,
      basketWeights: reviewOutput.basketWeights,
      valuation: {
        basis: valuationInput.basis,
        referenceAssetKey: valuationInput.referenceAssetKey,
        unitValueUsd: valuationInput.unitValueUsd,
        expectedUnitValueUsd: valuationInput.expectedUnitValueUsd,
        valueRetentionRatio: valuationInput.unitValueUsd / valuationInput.expectedUnitValueUsd,
        sourceId: valuationInput.sourceId,
        sourceGenerationId: valuationInput.sourceGenerationId,
        observedAtSec: valuationInput.observedAtSec,
        asOfSec: context.fixedInput.clockSec,
        confidence: valuationInput.confidence,
        freshness: valuationEvidence.freshness,
        evidenceRefIds: [valuationEvidenceId],
      },
    };
  }

  // Producer eligibility is evaluated against the captured route semantics.
  // V9 reviews may conservatively worsen those semantics (for example, an
  // atomic producer route can become an unbounded queue), so re-apply the
  // score-bearing contract after the review has been materialized.
  const settlementBoundUnproven = args.review.settlementBoundUnproven ??
    (args.observation.settlementBoundUnproven === true);
  const requestRejected = modelledRedemption && capacityCurve.some(point => point.requestedNotionalUsd === observation.requestedNotionalUsd &&
    point.maxCostBps === observation.maxCostBps && (point.allInCostBps ?? point.executionCostBps) > point.maxCostBps);
  const rejectedCurve = requestRejected && !capacityCurve.some(point => point.executableUsd > 0);
  const meetsExecutionRequirements = physicalDeliveryCapacityNotApplicable || requestRejected
    ? false
    : isDexExitRouteScoreEligible({
    producerScoreEligible: args.observation.scoreEligible && executionAdmission?.state !== "unavailable",
    routeState,
    outputState: output.status.observationState,
    coverageClass: executionAdmission && executionAdmission.state !== "unavailable"
      ? executionAdmission.point.certification : args.review.coverageClass,
    holderAccess: args.review.holderAccess,
    executionModel: args.review.executionModel,
    executionCertainty: args.review.executionCertainty,
    observationConfidence: args.observation.confidence,
    settlementModel: args.review.settlementModel,
    settlementSlaSec: args.review.settlementSlaSec,
    physicalResourceKeys: args.review.physicalResourceKeys,
    executionModelId: args.observation.executionModelId,
    executionAdmission,
  });
  if (evidence.disposition === "rejected") {
    for (const [factorKey, known] of [
      ["access", args.review.holderAccess !== "unknown"],
      ["holderEligibility", args.review.holderAccess !== "unknown"],
      ["executionConfidence", args.review.executionCertainty !== "unknown" && args.review.modelConfidence !== "unknown"],
      ["settlement", args.review.settlementSlaSec !== null && !settlementBoundUnproven],
    ] as const) {
      if (!known) continue;
      const componentKey = `exit-route:${routeKey}:${factorKey}` as const;
      const refs = componentResearchEvidence(context, componentKey);
      assertKnownComponentEvidenceCurrent(context, componentKey, refs);
      rejectedFactorStatuses[factorKey] = createV9FactStatus({
        applicability: requiredV9Applicability("v9.exit.route-factors"), observationState: "known", evidenceRefIds: refs,
      });
    }
  }
  return {
    routeKey,
    routeId: args.observation.routeId,
    lane: args.lane,
    sourceGenerationId: generationId,
    routeFamily: args.observation.routeFamily,
    holderAccess: args.review.holderAccess,
    executionModel: args.review.executionModel,
    executionCertainty: args.review.executionCertainty,
    modelConfidence: args.review.modelConfidence,
    observationConfidence: args.observation.confidence,
    capacityEvidenceTier: capacityEvidenceTierForObservation(args.observation, redemption),
    observationHistory: args.observation.observationHistory ?? null,
    evidenceKind: args.observation.evidenceKind,
    ...(args.review.feeEvidence === null ? {} :
      (args.review.feeEvidence ?? args.observation.feeEvidence)
        ? { feeEvidence: args.review.feeEvidence ?? args.observation.feeEvidence } : {}),
    ...(args.observation.physicalToUsd ? { physicalToUsd: args.observation.physicalToUsd } : {}),
    ...(args.observation.executionModelId ? { executionModelId: args.observation.executionModelId } : {}),
    ...(certificate ? { executionCertificate: certificate } : {}),
    coverageClass: !usableCapacity || rejectedCurve || (args.review.retainsInputExposure && !meetsExecutionRequirements) ? "diagnostic" : executionAdmission
      ? executionAdmission.state === "unavailable" ? "diagnostic" : executionAdmission.point.certification
      : args.review.coverageClass,
    capacityScoringHorizon: args.review.capacityScoringHorizon ?? "unknown",
    settlementModel: args.review.settlementModel,
    settlementSlaSec: args.review.settlementSlaSec,
    queueDepthUsd: args.review.queueDepthUsd ?? null,
    dailyLimitUsd: args.review.dailyLimitUsd ?? null,
    minRedeemUsd: args.review.minRedeemUsd ?? null,
    settlementEvidenceRefIds: [evidenceId],
    physicalResourceKeys: args.review.physicalResourceKeys,
    status: routeStatus,
    factorStatuses: {
      ...(physicalDeliveryCapacityNotApplicable
        ? {
            capacity: physicalDeliveryRouteStatusNotApplicable
              ? routeStatus
              : physicalDeliveryCapacityNotApplicableStatus([evidenceId]),
          }
        : routeState !== "known"
          ? { capacity: routeStatus }
          : {}),
      ...(output.status.observationState !== "known" ? { output: output.status } : {}),
      ...rejectedFactorStatuses,
    },
    scoreEligible: meetsExecutionRequirements && args.review.retainsInputExposure !== true,
    ...(args.review.retainsInputExposure ? { retainsInputExposure: true as const } : {}),
    settlementBoundUnproven,
    request: capacityCurve.length === 0 ? null : {
      requestedNotionalUsd: args.observation.requestedNotionalUsd,
      maxCostBps: args.observation.maxCostBps,
      settlementHorizonSec: Math.max(
        args.observation.settlementHorizonSec,
        args.review.settlementHorizonSec ?? 0,
      ),
    },
    capacityCurve,
    output,
    failureDomains: normalizeFailureDomains([...baseDomains, ...args.review.failureDomains]),
  };
}

/**
 * Owner rulings 2026-07-29 (R1-A / R1-B / R4 scope). A DEX exit surface can be
 * uncovered for two structurally different reasons, and only one of them is a
 * producer failure:
 *
 * - `census-unsupported`: the deployment census could not certify the asset's
 *   footprint because at least one deployment chain has no registered discovery
 *   provider (`deploymentCensusUnsupportedMethod`). Pharos has no method for
 *   that chain — nothing failed. The remaining census reasons (provider outage,
 *   unscheduled scope, pools lost between discovery and scoring, invalid or
 *   stale outcomes) are genuine producer failures and stay `producer-failed`.
 * - `no-exact-capable-venue`: retained pools exist, but no adapter family in the
 *   capability matrix recognises any of them and no capability gate is holding
 *   one back — or the only remaining gates are reviewed model limits (rate-
 *   bearing inputs, unsupported invariants, metapools, paused/swap-disabled
 *   pools). That is `method-unsupported`. Construction/delivery gates
 *   (`target-unresolved`, `quote-missing`, `quote-failed`) stay producer-failed.
 *
 * Everything else keeps the producer attribution.
 */
type V9DexSurfaceUnsupportedKind = "census-unsupported" | "no-exact-capable-venue";

const MODEL_UNSUPPORTED_GATE_FRAGMENTS = [
  "unsupported-invariant",
  "rate-bearing-inputs",
  "metapool-unsupported",
  "paused-or-swap-disabled",
] as const;

function isModelUnsupportedCapabilityGate(reason: string): boolean {
  if (!reason.startsWith("executionCapabilityGate:")) return false;
  return MODEL_UNSUPPORTED_GATE_FRAGMENTS.some((fragment) => reason.includes(fragment));
}

function classifyUnsupportedDexSurface(
  coverage: ExitRouteObservationCoverage | undefined,
): V9DexSurfaceUnsupportedKind | null {
  if (coverage == null || hasUnresolvedFluidSwaps(coverage.unsupportedReasons)) return null;
  if (coverage.retainedPoolCount === 0) {
    return (coverage.unsupportedReasons["deploymentCensusUnsupportedMethod"] ?? 0) > 0
      ? "census-unsupported"
      : null;
  }
  // `scoreEligibleCapabilityPoolCount` is optional: an absent count proves
  // nothing about the venue set, so it must fail closed to producer attribution.
  const capabilityGates = Object.keys(coverage.unsupportedReasons).filter((reason) =>
    reason.startsWith("executionCapabilityGate:"),
  );
  const heldByCapabilityGate = capabilityGates.length > 0;
  if (coverage.scoreEligibleCapabilityPoolCount === 0 && !heldByCapabilityGate) {
    return "no-exact-capable-venue";
  }
  // 9.2: a recognised venue whose only remaining gates are reviewed model
  // limits is a method floor, not a feed failure.
  if (
    heldByCapabilityGate &&
    capabilityGates.every(isModelUnsupportedCapabilityGate) &&
    (coverage.scoreEligiblePoolCount ?? 0) === 0
  ) {
    return "no-exact-capable-venue";
  }
  return null;
}

function projectUnavailableRailStaticTerms(
  context: AssetBuildContext,
  args: {
    routeId: string;
    routeKey: string;
    routeFamily: V9ExitRouteFactV2["routeFamily"];
    config: RedemptionBackstopConfig | null;
    supply: V9AssetFactsV3["supply"];
    existingChannelEvidenceId?: string;
  },
): {
  holderAccess: V9ExitRouteFactV2["holderAccess"];
  executionModel: V9ExitRouteFactV2["executionModel"];
  settlementModel: V9ExitRouteFactV2["settlementModel"];
  settlementSlaSec: V9ExitRouteFactV2["settlementSlaSec"];
  settlementEvidenceRefIds: string[];
  minRedeemUsd: V9ExitRouteFactV2["minRedeemUsd"];
  output: V9ExitRouteFactV2["output"] | null;
  factorStatuses: V9ExitRouteFactV2["factorStatuses"];
  costKnown: boolean;
} {
  const fallback = {
    holderAccess: "unknown" as const,
    executionModel: "unknown" as const,
    settlementModel: "unknown" as const,
    settlementSlaSec: null,
    settlementEvidenceRefIds: [] as string[],
    minRedeemUsd: null,
    output: null,
    factorStatuses: {} as V9ExitRouteFactV2["factorStatuses"],
    costKnown: false,
  };
  const { config } = args;
  const clockSec = context.fixedInput.clockSec;
  const maxAgeSec = context.extension.routeFreshness.documentedTermsMaxAgeSec;
  const reviewedAtSec = config?.reviewedAt ? Date.parse(config.reviewedAt) / 1_000 : Number.NaN;
  const admissionSec = config?.reviewedAt ? reviewAdmissionClockSec(config.reviewedAt) : Number.NaN;
  // Project static non-capacity terms only from a dated, cited, admitted, current review.
  // Capacity, capacityEvidenceTier, observationConfidence, and executionConfidence stay
  // unknown because they depend on an admitted executable measurement.
  if (
    !config ||
    !config.reviewedAt ||
    !(config.docs?.length) ||
    !Number.isFinite(reviewedAtSec) ||
    reviewedAtSec > clockSec ||
    admissionSec > clockSec ||
    clockSec - reviewedAtSec > maxAgeSec
  ) {
    return fallback;
  }

  let termsEvidenceId = args.existingChannelEvidenceId;
  const ensureTermsEvidenceId = (): string => {
    if (termsEvidenceId) return termsEvidenceId;
    termsEvidenceId = addEvidence(context, createV9EvidenceReference({
      evidenceId: `${context.asset.assetId}:redemption-configured-channel`,
      sourceId: "safety-score-v9-redemption-configured-channel",
      sourceGenerationId: context.extension.sources.researchOverlays.generationId,
      disposition: "observed",
      observedAtSec: reviewedAtSec,
      url: config.docs![0]!.url,
      contentSha256: domainDigest("safety-score-v9.redemption-configured-channel.v1", config),
      maxAgeSec,
    }, clockSec));
    return termsEvidenceId;
  };
  let knownTermsStatus: V9FactStatusV2 | undefined;
  const getKnownTermsStatus = (): V9FactStatusV2 =>
    (knownTermsStatus ??= createV9FactStatus({
      applicability: requiredV9Applicability("v9.exit.route-factors"),
      observationState: "known",
      evidenceRefIds: [ensureTermsEvidenceId()],
    }));

  const reviewTerms = config.v9RouteReviewTerms;
  const reviewTermsAdmissionSec = reviewTerms?.reviewedAt ? reviewAdmissionClockSec(reviewTerms.reviewedAt) : Number.NaN;
  const reviewTermsObservedSec = reviewTerms?.reviewedAt ? Date.parse(reviewTerms.reviewedAt) / 1_000 : Number.NaN;
  const reviewTermsAdmitted = reviewTerms !== undefined &&
    Number.isFinite(reviewTermsAdmissionSec) && reviewTermsAdmissionSec <= clockSec;
  const reviewTermsCurrent = reviewTermsAdmitted &&
    Number.isFinite(reviewTermsObservedSec) &&
    reviewTermsObservedSec <= clockSec &&
    clockSec - reviewTermsObservedSec <= maxAgeSec;
  const explicitMissing = reviewTermsAdmitted && reviewTerms?.scoringDisposition === "bounded-terms-gap"
    ? reviewTerms.missingScoringFields
    : undefined;
  const hasDocSupport = (support: "access" | "fees" | "settlement"): boolean =>
    config.docs!.some((doc) => doc.supports?.includes(support)) ||
    (reviewTermsCurrent && (reviewTerms?.docs?.some((doc) => doc.supports?.includes(support)) ?? false));

  const factorStatuses: V9ExitRouteFactV2["factorStatuses"] = {};
  const executionModel = redemptionExecutionModel({
    queueEnabled: config.routeFamily === "queue-redeem" || config.settlementModel === "queued",
    executionModel: config.executionModel,
  });
  const minRedeemUsd = reviewTermsCurrent && reviewTerms?.minRedeemUsd !== undefined
    ? reviewTerms.minRedeemUsd : null;

  const effectiveEligibility = config.holderEligibility ?? resolveDefaultHolderEligibility(config);
  const holderAccess = hasDocSupport("access") && effectiveEligibility !== "unknown"
    ? redemptionHolderAccess({ accessModel: config.accessModel, holderEligibility: effectiveEligibility })
    : "unknown";
  if (holderAccess !== "unknown") {
    const knownAccess = getKnownTermsStatus();
    factorStatuses.access = knownAccess;
    factorStatuses.holderEligibility = knownAccess;
  }

  const settlementExplicitlyMissing = explicitMissing?.includes("settlement") === true;
  const reviewedDelaySec = settlementExplicitlyMissing
    ? undefined
    : resolveReviewedRedemptionSettlementDelay(reviewTerms, clockSec);
  const effectiveSettlementModel = resolveReviewedRedemptionSettlement(config, clockSec);
  const deterministicAtomic = !settlementExplicitlyMissing &&
    reviewedDelaySec === undefined &&
    effectiveSettlementModel === "atomic" &&
    (config.executionModel === "deterministic-onchain" || config.executionModel === "deterministic-basket") &&
    config.routeStatus !== "unknown" &&
    hasDocSupport("settlement");
  let settlementModel: V9ExitRouteFactV2["settlementModel"] = "unknown";
  let settlementSlaSec: V9ExitRouteFactV2["settlementSlaSec"] = null;
  if (reviewedDelaySec !== undefined) {
    const projected = redemptionSettlement(effectiveSettlementModel, reviewedDelaySec);
    settlementModel = projected.settlementModel;
    settlementSlaSec = projected.settlementSlaSec;
  } else if (deterministicAtomic) {
    settlementModel = "atomic";
    settlementSlaSec = 0;
  }
  const settlementEvidenceRefIds = settlementSlaSec !== null ? [ensureTermsEvidenceId()] : [];
  if (settlementSlaSec !== null) {
    factorStatuses.settlement = getKnownTermsStatus();
  }

  const policy = executionPolicyForInput(context);
  const stressRequest = selectV9ExitStressRequest(selectV9ExitCirculatingUsd(args.supply), policy);
  const costExplicitlyMissing = explicitMissing?.includes("cost") === true;
  const hasFeeSource = Boolean(config.v9RouteCostTerms?.publishedFeeSchedule) || hasDocSupport("fees");
  const resolvedCostBps = !costExplicitlyMissing && hasFeeSource
    ? resolveV9RedemptionRouteCostBpsAtNotional(config, stressRequest.requestedNotionalUsd, null, {
        clockSec,
        pegDataById: context.fixedInput.pegDataById,
      })
    : null;
  const costKnown = resolvedCostBps !== null;
  if (costKnown) {
    factorStatuses.cost = getKnownTermsStatus();
  }

  let output: V9ExitRouteFactV2["output"] | null = fallback.output;
  const rawOutput = resolveOutput(context.asset.assetId, config);
  // Collateral outputs only receive a USD-normalized valuation from an observed
  // executable quote, and unconfirmed offchain-issuer configs without explicit
  // outputAssets or a tracked peg currency cannot infer a USD fiat payout.
  const implicitOffchainFiat = rawOutput.kind === "fiat" && !config.outputAssets?.length;
  const outputAllowed =
    rawOutput.kind !== "collateral" &&
    (!implicitOffchainFiat || (rawOutput.currency !== undefined && config.routeStatus !== "unknown"));
  if (outputAllowed) {
    const syntheticObservation: ExitRouteObservation = {
      routeId: args.routeId,
      routeFamily: args.routeFamily,
      scope: config.routeFamily === "offchain-issuer"
        ? { kind: "issuer", issuerId: context.asset.assetId }
        : { kind: "protocol", protocol: context.asset.assetId },
      requestedNotionalUsd: stressRequest.requestedNotionalUsd,
      maxCostBps: stressRequest.maxCostBps,
      executableUsd: 0,
      completionRatio: 0,
      settlementHorizonSec: 1,
      output: rawOutput,
      evidenceKind: "documented-terms",
      confidence: "unknown",
      scoreEligible: false,
      observedAt: reviewedAtSec,
      freshnessSeconds: Math.max(0, clockSec - reviewedAtSec),
      commonModeKeys: [],
    };
    const outputReview = buildOutputReview(
      context.fixedInput,
      syntheticObservation,
      context.extension.sources.researchOverlays.generationId,
      context.asset.assetId,
    );
    const valuationInput = outputReview?.valuation ?? null;
    if (
      outputReview &&
      valuationInput &&
      valuationInput.observedAtSec <= clockSec &&
      (valuationInput.maxAgeSec === null || clockSec - valuationInput.observedAtSec <= valuationInput.maxAgeSec)
    ) {
      const valuationEvidenceId = outputValuationEvidence(context, args.routeKey, valuationInput);
      const valuationEvidence = context.evidence.get(valuationEvidenceId)!;
      if (valuationEvidence.freshness.state === "current") {
        const outputStatus = createV9FactStatus({
          applicability: requiredV9Applicability("v9.exit.output-valuation"),
          observationState: "known",
          evidenceRefIds: [valuationEvidenceId],
          gapIds: [],
        });
        output = {
          status: outputStatus,
          kind: outputReview.kind,
          ...(outputReview.sameNotionalEligible === false ? { sameNotionalEligible: false as const } : {}),
          ...(outputReview.unboundedDeliveryCap !== undefined
            ? { unboundedDeliveryCap: outputReview.unboundedDeliveryCap } : {}),
          assetKeys: outputReview.assetKeys,
          basketWeights: outputReview.basketWeights,
          valuation: {
            basis: valuationInput.basis,
            referenceAssetKey: valuationInput.referenceAssetKey,
            unitValueUsd: valuationInput.unitValueUsd,
            expectedUnitValueUsd: valuationInput.expectedUnitValueUsd,
            valueRetentionRatio: valuationInput.unitValueUsd / valuationInput.expectedUnitValueUsd,
            sourceId: valuationInput.sourceId,
            sourceGenerationId: valuationInput.sourceGenerationId,
            observedAtSec: valuationInput.observedAtSec,
            asOfSec: clockSec,
            confidence: valuationInput.confidence,
            freshness: valuationEvidence.freshness,
            evidenceRefIds: [valuationEvidenceId],
          },
        };
        factorStatuses.output = outputStatus;
      }
    }
  }

  return {
    holderAccess,
    executionModel,
    settlementModel,
    settlementSlaSec,
    settlementEvidenceRefIds,
    minRedeemUsd,
    output,
    factorStatuses,
    costKnown,
  };
}

/**
 * A weak Exit stays while the reading behind it is missing: a tracked coin it pays out has no price, or the chain rows
 * that proved the empty market are gone. It ends once the producers had time to measure again.
 */
export function resolveHeldExitCeiling(context: AssetBuildContext): Pick<V9AssetFactsV3, "priorVerifiedEmptyExitCeiling"> {
  const { fixedInput, asset: { assetId } } = context;
  const witness = context.verifiedEmptyExitByAssetId?.[assetId];
  if (witness === undefined || witness.verifiedAtSec > fixedInput.clockSec) return {};
  // Only a coin that had chain rows can have lost them. A legacy verified-empty witness (no payoutKeys, no scoreCeiling)
  // was proven from its chain rows; weak-Exit witnesses (scoreCeiling !== undefined) require explicit chainRows: true.
  const hadChainRows = (witness.payoutKeys === undefined && witness.scoreCeiling === undefined) || witness.chainRows === true;
  const chainRowsLost = hadChainRows && Object.keys(fixedInput.chainCirculatingById[assetId] ?? {}).length === 0;
  const missing = chainRowsLost || witness.payoutKeys?.some((key) => isUnpricedExitPayout(fixedInput, key)) === true;
  const inputMissingAtSec = missing ? fixedInput.clockSec : witness.inputMissingAtSec;
  if (inputMissingAtSec === undefined || inputMissingAtSec > fixedInput.clockSec ||
    fixedInput.clockSec - inputMissingAtSec > context.extension.routeFreshness.redemptionMaxAgeSec) return {};
  return { priorVerifiedEmptyExitCeiling: {
    scoreCeiling: witness.scoreCeiling ?? 0, verifiedAtSec: witness.verifiedAtSec,
    sourceGenerationId: witness.dexGenerationId, inputMissingAtSec,
  } };
}

export function buildRoutes(context: AssetBuildContext, supply: V9AssetFactsV3["supply"]): {
  exitStatus: V9FactStatusV2;
  exitCoverage?: V9AssetFactsV3["exitCoverage"];
  exitRoutes: V9ExitRouteFactV2[];
  priorVerifiedEmptyExitCeiling?: V9AssetFactsV3["priorVerifiedEmptyExitCeiling"];
} {
  const reviewByKey = new Map(context.asset.routeReviews.map((review) => [`${review.lane}:${review.routeId}`, review]));
  const consumedReviews = new Set<string>();
  const observations: Array<{
    lane: "dex" | "redemption";
    observation: ExitRouteObservation;
    disposition: "observed" | "rejected";
    rejection: z.infer<typeof RejectionSchema> | null;
    retained: boolean;
  }> = [];
  const dexRows = context.fixedInput.dexLiqMap[context.asset.assetId]?.exitRouteObservations ?? [];
  observations.push(
    ...dexRows.map((observation) => ({
      lane: "dex" as const,
      observation,
      disposition: "observed" as const,
      rejection: null,
      retained: false,
    })),
  );
  const redemptionRows =
    context.fixedInput.redemptionBackstopMap[context.asset.assetId]?.capacityProfile?.exitRouteObservations ?? [];
  observations.push(
    ...redemptionRows.map((observation) => ({
      lane: "redemption" as const,
      observation,
      disposition: "observed" as const,
      rejection: null,
      retained: false,
    })),
  );
  observations.push(
    ...context.asset.retainedRoutes.map((row) => ({
      lane: row.lane,
      observation: row.observation,
      disposition: row.disposition,
      rejection: row.rejection,
      retained: true,
    })),
  );
  observations.sort(
    (left, right) =>
      compareText(left.lane, right.lane) ||
      compareText(left.observation.routeId, right.observation.routeId) ||
      Number(left.retained) - Number(right.retained),
  );
  const routeKeys = observations.map((row) => `${row.lane}:${row.observation.routeId}`);
  const duplicate = routeKeys.find((key, index) => routeKeys.indexOf(key) !== index);
  if (duplicate) throw new Error(`Duplicate base or retained v9 route for ${context.asset.assetId}:${duplicate}`);

  const routes = observations.map((row) => {
    const reviewKey = `${row.lane}:${row.observation.routeId}`;
    const review = reviewByKey.get(reviewKey);
    if (review) consumedReviews.add(reviewKey);
    return buildRoute(context, { ...row, review }, supply);
  });
  // A configured live-only rail with failed capacity telemetry still exists.
  // Preserve the producer gap so a small observed DEX route cannot turn an
  // unavailable redemption measurement into known-negative exit evidence.
  const redemption = context.fixedInput.redemptionBackstopMap[context.asset.assetId];
  const config = getRedemptionBackstopConfig(context.asset.assetId);
  const suspension = resolveReviewedRouteSuspension(config,
    redemptionRouteId(context.asset.assetId, config?.routeFamily), context.fixedInput.clockSec);
  if (suspension && !routes.some((route) => route.routeId === suspension.routeId && route.lane === "redemption")) {
    routes.push(buildSuspendedRoute(context, suspension));
  }
  const generationId = context.fixedInput.redemptionGenerationId;
  // A redemption row withheld at capture because its consumed reserve evidence
  // lost admission keeps the same producer-failed rail, bound to that verdict.
  const quarantineScope = config && !redemption
    ? redemptionReserveQuarantineScope(context.asset.assetId, generationId, config.routeFamily) : null;
  const quarantine = quarantineScope
    ? findRedemptionReserveQuarantine(context.fixedInput.pipelineGapByAssetId, context.asset.assetId, quarantineScope) : undefined;
  let unavailableRail: {
    routeId: string; routeFamily: V9ExitRouteFactV2["routeFamily"];
    evidenceIds: readonly string[]; capacityGapId?: string;
    channelEvidenceId?: string;
    capacityNonApplicabilityAdmitted: boolean;
  } | null = null;
  if (
    redemption?.provider === "reserve-sync-metadata" &&
    redemption.resolutionState === "missing-capacity" &&
    redemption.capacityBasis === "live-direct-telemetry" &&
    redemption.routeStatus === "open" &&
    !routes.some((route) => route.lane === "redemption")
  ) {
    const routeId = redemptionRouteId(context.asset.assetId, redemption.routeFamily);
    const routeKey = canonicalV9RouteKey("redemption", generationId, routeId);
    const evidenceId = addEvidence(context, createV9EvidenceReference({
      evidenceId: `${context.asset.assetId}:redemption-capacity-unavailable`,
      sourceId: "report-cards-redemption-route-observation",
      sourceGenerationId: generationId,
      disposition: "rejected",
      observedAtSec: redemption.updatedAt,
      contentSha256: domainDigest("safety-score-v9.redemption-capacity-unavailable.v1", redemption),
      maxAgeSec: context.extension.routeFreshness.redemptionMaxAgeSec,
      rejection: { code: "live-direct-capacity-unavailable", rejectedAtSec: context.fixedInput.clockSec,
        reason: "Captured redemption resolutionState is missing-capacity for an open live-direct telemetry rail." },
    }, context.fixedInput.clockSec));
    const message = "The configured live-only redemption route has unavailable capacity telemetry.";
    unavailableRail = {
      routeId, routeFamily: "protocol-redemption", evidenceIds: [evidenceId],
      capacityGapId: routeGap(context, routeKey, "capacity", "missing",
        "missing-runtime-route-evidence", "producer-failed", message, [evidenceId]),
      capacityNonApplicabilityAdmitted: false,
    };
  } else if (quarantine && quarantineScope && !routes.some((route) => route.lane === "redemption")) {
    const routeKey = quarantineScope.routeKey!;
    // Authored nondisclosure may carry the rail to the issuer cause; every other
    // shape keeps the captured producer-failed proof and its rejection reason.
    const cause = resolveRedemptionReserveQuarantineCause({
      assetId: context.asset.assetId, scope: quarantineScope, asOfSec: context.fixedInput.clockSec,
      captured: quarantine, authoredClassifications: evidenceGapClassificationsFor(context.asset.assetId),
    });
    if (cause.diagnostics) context.causeResolutionDiagnostics.push(...cause.diagnostics);
    const evidenceIds = cause.evidenceReferences.map((reference) => addEvidence(context, reference));
    unavailableRail = {
      routeId: redemptionRouteId(context.asset.assetId, config!.routeFamily),
      routeFamily: config!.routeFamily === "offchain-issuer" ? "issuer-redemption" : "protocol-redemption",
      evidenceIds,
      capacityGapId: addGap(context, createV9FactGapV3({
        gapId: `${context.asset.assetId}:gap:route:${routeKey}:capacity`,
        reasonCode: "missing-runtime-route-evidence", ownerDomain: "exit", policyRuleId: "v9.exit.same-notional-route",
        observationState: "missing", responsibility: cause.responsibility,
        path: optionalExitV9Path(routeKey), message: cause.message,
        evidenceRefIds: evidenceIds, causeScope: quarantineScope, causeProof: cause.causeProof,
      })),
      capacityNonApplicabilityAdmitted: false,
    };
  } else if (
    config?.reviewedAt && config.docs?.length &&
    reviewAdmissionClockSec(config.reviewedAt) <= context.fixedInput.clockSec &&
    !suspension && !routes.some((route) => route.lane === "redemption")
  ) {
    // An empty DEX census says nothing about this documented primary channel.
    // Keep its unavailable measurement visible without synthesizing a quote,
    // funded capacity, cost, output valuation or completion guarantee.
    const routeId = redemptionRouteId(context.asset.assetId, config.routeFamily);
    const evidenceId = addEvidence(context, createV9EvidenceReference({
      evidenceId: `${context.asset.assetId}:redemption-configured-channel`,
      sourceId: "safety-score-v9-redemption-configured-channel",
      sourceGenerationId: context.extension.sources.researchOverlays.generationId,
      disposition: "observed",
      observedAtSec: Date.parse(config.reviewedAt) / 1_000,
      url: config.docs[0]!.url,
      contentSha256: domainDigest("safety-score-v9.redemption-configured-channel.v1", config),
      maxAgeSec: context.extension.routeFreshness.documentedTermsMaxAgeSec,
    }, context.fixedInput.clockSec));
    unavailableRail = {
      routeId,
      routeFamily: config.routeFamily === "offchain-issuer" ? "issuer-redemption" : "protocol-redemption",
      evidenceIds: [evidenceId],
      channelEvidenceId: evidenceId,
      capacityNonApplicabilityAdmitted: true,
    };
  }
  if (unavailableRail) {
    const {
      routeId, routeFamily, evidenceIds, capacityGapId, channelEvidenceId, capacityNonApplicabilityAdmitted,
    } = unavailableRail;
    const routeKey = canonicalV9RouteKey("redemption", generationId, routeId);
    const projectedTerms = projectUnavailableRailStaticTerms(context, {
      routeId,
      routeKey,
      routeFamily,
      config,
      supply,
      existingChannelEvidenceId: channelEvidenceId,
    });
    // Only the documented-reviewed-channel branch admits capacity N/A for
    // physical-commodity delivery; live-telemetry-missing and reserve-quarantine
    // branches represent producer failures/quarantines and must keep their causes.
    const physicalDeliveryCapacityNotApplicable =
      capacityNonApplicabilityAdmitted &&
      channelEvidenceId !== undefined &&
      projectedTerms.output !== null &&
      projectedTerms.output.kind === "physical-commodity-delivery" &&
      projectedTerms.output.sameNotionalEligible === false;
    const status = physicalDeliveryCapacityNotApplicable
      ? physicalDeliveryCapacityNotApplicableStatus(evidenceIds)
      : createV9FactStatus({
          applicability: requiredV9Applicability("v9.exit.same-notional-route"),
          observationState: "missing",
          evidenceRefIds: evidenceIds,
          gapIds: [capacityGapId ?? routeGap(
            context, routeKey, "capacity", "missing",
            "missing-runtime-route-evidence", "unresearched",
            "The reviewed redemption channel has no admitted same-notional capacity observation; an empty DEX census does not establish its exhaustion.",
            evidenceIds,
          )],
        });
    const output: V9ExitRouteFactV2["output"] = projectedTerms.output ?? {
      status: status.applicability.state === "not-applicable"
        ? createV9FactStatus({
            applicability: requiredV9Applicability("v9.exit.output-valuation"),
            observationState: "missing",
            evidenceRefIds: [],
            gapIds: [routeGap(
              context, routeKey, "output", "missing", "unresolved-exit-output",
              "unresearched", "The route output does not have an explicit same-notional USD valuation.", evidenceIds,
            )],
          })
        : status,
      kind: "unknown",
      assetKeys: [],
      basketWeights: [],
      valuation: null,
    };
    const factorStatuses: V9ExitRouteFactV2["factorStatuses"] = {
      capacity: status,
      ...projectedTerms.factorStatuses,
    };
    if (!projectedTerms.costKnown) {
      const costGapId = routeGap(context, routeKey, "cost", "bounded-unknown", "missing-same-notional-route",
        "unresearched", "No current same-notional cost datum is established for the unavailable rail.", []);
      factorStatuses.cost = createV9FactStatus({
        applicability: requiredV9Applicability("v9.exit.route-factors"),
        observationState: "bounded-unknown",
        gapIds: [costGapId],
        evidenceRefIds: evidenceIds,
      });
    }
    routes.push({
      routeKey, routeId, lane: "redemption", sourceGenerationId: generationId,
      routeFamily,
      holderAccess: projectedTerms.holderAccess,
      executionModel: projectedTerms.executionModel,
      executionCertainty: "unknown",
      modelConfidence: "unknown", observationConfidence: "unknown", observationHistory: null,
      evidenceKind: "documented-terms", coverageClass: "diagnostic",
      capacityScoringHorizon: "unknown",
      settlementModel: projectedTerms.settlementModel,
      settlementSlaSec: projectedTerms.settlementSlaSec,
      queueDepthUsd: null, dailyLimitUsd: null, minRedeemUsd: projectedTerms.minRedeemUsd,
      settlementEvidenceRefIds: projectedTerms.settlementEvidenceRefIds,
      physicalResourceKeys: [], status, scoreEligible: false,
      request: null, capacityCurve: [],
      factorStatuses,
      output,
      failureDomains: [{ kind: "redemption-rail", key: context.asset.assetId }],
    });
  }
  const unconsumedReviews = [...reviewByKey.keys()].filter((key) => !consumedReviews.has(key));
  if (unconsumedReviews.length > 0) {
    throw new Error(
      `Route reviews do not match captured observations for ${context.asset.assetId}: ${unconsumedReviews}`,
    );
  }
  const policy = executionPolicyForInput(context);
  const eligibleCount = routes.filter((route) => {
    const projected = projectV9ExitEvaluationRoute(route);
    return !projected.settlementBoundUnproven && (route.scoreEligible || isV9CreditableNonAtomicRedemption({
      ...projected, outputResolved: projected.outputResolved !== false,
      failureDomainCount: projected.failureDomains.length,
    }, policy));
  }).length;
  if (eligibleCount > policy.policy.semantic.exit.maximumScoreEligiblePortfolioCandidates) {
    const scope = { pillar: "exit" as const, componentKey: "exit-routes", factorKey: null,
      routeKey: null, exposureId: null, requiredDatum: "route-inventory" };
    const runtime = createRuntimeGapVerdict({
      assetId: context.asset.assetId, scope, sourceId: "safety-score-v10-exit-portfolio-reader",
      sourceGenerationId: context.fixedInput.sourceGeneration,
      observedAtSec: context.fixedInput.clockSec, asOfSec: context.fixedInput.clockSec,
      producerState: "unsupported-reader", rejectionCode: "route-inventory-over-limit",
      reason: `${eligibleCount} score-eligible routes exceed the 64-candidate portfolio reader limit.`,
    });
    addEvidence(context, runtime.evidence);
    const gapId = addGap(context, createV9FactGapV3({
      gapId: `${context.asset.assetId}:gap:route-inventory-over-limit`,
      ownerDomain: "exit", reasonCode: "missing-runtime-route-evidence", policyRuleId: "v10.exit.portfolio-limit",
      path: { kind: "local-component", componentKey: "exit-routes" }, responsibility: "method-unsupported",
      observationState: "unsupported", causeProof: runtime.verdict.proof, causeScope: scope,
      evidenceRefIds: [runtime.evidence.evidenceId], message: runtime.evidence.rejection!.reason,
    }));
    return { exitStatus: createV9FactStatus({
      applicability: requiredV9Applicability("v10.exit.portfolio-limit"), observationState: "unsupported",
      gapIds: [gapId], evidenceRefIds: [runtime.evidence.evidenceId],
    }), exitRoutes: routes };
  }
  const coverage = context.fixedInput.dexLiqMap[context.asset.assetId]?.exitRouteObservationCoverage;
  const fluidStateUnknown = coverage != null && hasUnresolvedFluidSwaps(coverage.unsupportedReasons);
  const unresolvedFluidMessage = "Fluid swap state is unresolved, so the independent exit census is incomplete.";
  const resolvePriorVerifiedEmptyExitCeiling = (): V9AssetFactsV3["priorVerifiedEmptyExitCeiling"] => {
    const witness = context.verifiedEmptyExitByAssetId?.[context.asset.assetId];
    if (witness === undefined) return undefined;
    if (witness.scoreCeiling !== undefined && witness.completeMeasured !== true) return undefined;
    const maxAgeSec = policy.policy.semantic.exit.verifiedEmptyCarryMaxAgeSec;
    if (witness.verifiedAtSec > context.fixedInput.clockSec) return undefined;
    const scoreCeiling = Math.min(unknownQuality("exit", null, policy.policy.semantic), witness.scoreCeiling ?? 0);
    const expired = context.fixedInput.clockSec - witness.verifiedAtSec > maxAgeSec;
    return {
      scoreCeiling,
      verifiedAtSec: witness.verifiedAtSec,
      sourceGenerationId: witness.dexGenerationId,
      maxAgeSec,
      ...(expired ? { expired: true as const } : {}),
    };
  };
  if (routes.length === 0) {
    // Local 0/0 pool coverage proves global exhaustion only when the captured
    // deployment census also accounts for every supply-bearing chain.
    const locallyEmptySurface =
      coverage != null &&
      coverage.status === "populated" &&
      !fluidStateUnknown &&
      coverage.retainedPoolCount === 0 &&
      coverage.unsupportedPoolCount === 0;
    const chainSupply = context.fixedInput.chainCirculatingById[context.asset.assetId] ?? {};
    let capturedChainSupplyUsd = 0;
    for (const chain in chainSupply) capturedChainSupplyUsd += chainSupply[chain]!.current;
    const supplyCoverage = context.fixedInput.dexDeploymentSupplyCoverageById[context.asset.assetId];
    const aggregateSupplyUsd = getCirculatingRawOrNull(
      context.fixedInput.aggregateCirculatingById[context.asset.assetId] ?? {},
    );
    const supplyToleranceUsd = Math.max(0.000001, (aggregateSupplyUsd ?? 0) * 1e-12);
    const meta = ACTIVE_META_BY_ID.get(context.asset.assetId);
    const capturedChains = new Set(Object.keys(chainSupply).map((chain) => resolveChainId(chain) ?? chain));
    const deploymentCensusComplete = [...(meta?.contracts ?? []), ...(meta?.tradedContracts ?? [])]
      .every((contract) => capturedChains.has(resolveChainId(contract.chain) ?? contract.chain));
    const supplyObservedAtSec = safetyScoreV9ChainSupplyObservedAtSec(
      context.fixedInput, context.asset.assetId, context.extension.sources.chainSupply.observedAtSec,
    );
    const supplyMaxAgeSec = safetyScoreV9ChainSupplyMaxAgeSec(
      context.fixedInput, context.asset.assetId, context.extension.sources.chainSupply.maxAgeSec,
    );
    const supplyCurrent = supplyObservedAtSec <= context.fixedInput.clockSec &&
      (supplyMaxAgeSec === null || context.fixedInput.clockSec - supplyObservedAtSec <= supplyMaxAgeSec);
    // Economic plans need their reviewed census/accounting admission; matching
    // raw balances alone cannot establish disjoint liabilities.
    const economicCensusAdmitted = !REVIEWED_ECONOMIC_SUPPLY_PLANS.has(context.asset.assetId) ||
      hasCompleteEligibleProviderSupply(context.fixedInput, context.asset.assetId, ACTIVE_META_BY_ID.get(context.asset.assetId));
    const verifiedSupplyAdmitted =
      aggregateSupplyUsd !== null && aggregateSupplyUsd > 0 &&
      supplyCurrent && economicCensusAdmitted && supplyCoverage != null &&
      supplyCoverage.verifiedNoPoolsSupplyUsd > 0 && supplyCoverage.verifiedNoPoolsSupplyRatio > 0 &&
      Math.abs(supplyCoverage.totalSupplyUsd - aggregateSupplyUsd) <= supplyToleranceUsd &&
      Math.abs(supplyCoverage.verifiedNoPoolsSupplyUsd -
        aggregateSupplyUsd * supplyCoverage.verifiedNoPoolsSupplyRatio) <= supplyToleranceUsd;
    // A rounding remainder is not an uncovered deployment. Reconciled totals
    // still need an exhaustive census before they can prove an empty market.
    const fullSupplyVerifiedEmpty = verifiedSupplyAdmitted &&
      Math.abs(supplyCoverage.verifiedNoPoolsSupplyUsd - aggregateSupplyUsd) <= supplyToleranceUsd &&
      Math.abs(capturedChainSupplyUsd - aggregateSupplyUsd) <= supplyToleranceUsd &&
      deploymentCensusComplete &&
      supplyCoverage.unknownChains.length === 0 &&
      supplyCoverage.unknownSupplyUsd === 0 &&
      supplyCoverage.unknownSupplyRatio === 0 &&
      supplyCoverage.providerInaccessibleSupplyUsd === 0 &&
      supplyCoverage.providerInaccessibleSupplyRatio === 0 &&
      supplyCoverage.observedSupplyUsd === 0 &&
      supplyCoverage.observedSupplyRatio === 0;
    const partialVerifiedEmpty = verifiedSupplyAdmitted &&
      aggregateSupplyUsd - supplyCoverage.verifiedNoPoolsSupplyUsd > supplyToleranceUsd &&
      supplyCoverage.verifiedNoPoolsSupplyRatio < 1 &&
      capturedChainSupplyUsd <= aggregateSupplyUsd + supplyToleranceUsd &&
      supplyCoverage.verifiedNoPoolsSupplyUsd <= capturedChainSupplyUsd + supplyToleranceUsd;
    if (locallyEmptySurface || partialVerifiedEmpty) {
      // Known-empty negative evidence must carry the DEX producer's observation
      // time, not the scoring clock: a stale empty surface is not a current
      // "known" zero-exit fact but a bounded-unknown/stale one (VER2-007). Fresh
      // populated 0/0 coverage remains known negative evidence (exit 0).
      const coverageEvidenceId = addEvidence(
        context,
        createV9EvidenceReference(
          {
            evidenceId: `${context.asset.assetId}:exit-route-observation-coverage`,
            sourceId: "report-cards-dex-route-observation",
            sourceGenerationId: context.fixedInput.dexGenerationId,
            disposition: "observed",
            observedAtSec: context.fixedInput.dexLiqMap[context.asset.assetId]!.updatedAt,
            contentSha256: domainDigest("safety-score-v9.exit-route-observation-coverage.v1", {
              coverage,
              supplyCoverage: supplyCoverage ?? null,
              chainSupply,
            }),
            maxAgeSec: context.extension.routeFreshness.dexMaxAgeSec,
          },
          context.fixedInput.clockSec,
        ),
      );
      const currentCoveredShare = partialVerifiedEmpty &&
        context.evidence.get(coverageEvidenceId)!.freshness.state === "current"
        ? supplyCoverage!.verifiedNoPoolsSupplyRatio : null;
      if (!fullSupplyVerifiedEmpty) {
        const priorVerifiedEmptyExitCeiling = resolvePriorVerifiedEmptyExitCeiling();
        return {
          exitStatus: missingLocalFact(context, {
            componentKey: "exit-routes",
            reasonCode: "missing-runtime-route-evidence",
            ownerDomain: "exit",
            responsibility: "integration-missing",
            policyRuleId: "v9.exit.same-notional-route",
            observationState: "bounded-unknown",
            evidenceRefIds: [coverageEvidenceId],
            message:
              "The locally empty DEX census does not establish a current exhaustive deployment census reconciled to aggregate circulating liability.",
          }).status,
          exitRoutes: [],
          ...(currentCoveredShare !== null ? { exitCoverage: {
            verifiedNoPoolsSupplyShare: currentCoveredShare, evidenceRefIds: [coverageEvidenceId],
          } } : {}),
          ...(priorVerifiedEmptyExitCeiling === undefined ? {} : { priorVerifiedEmptyExitCeiling }),
        };
      }
      const coverageStale = context.evidence.get(coverageEvidenceId)!.freshness.state === "stale";
      const staleGapId = coverageStale
        ? addGap(
            context,
            createV9FactGapV3({
              gapId: `${context.asset.assetId}:gap:exit-route-observation-coverage:stale`,
              reasonCode: "missing-runtime-route-evidence",
              ownerDomain: "exit",
              policyRuleId: "v9.exit.same-notional-route",
              observationState: "stale",
              responsibility: "producer-failed",
              path: { kind: "local-component", componentKey: "exit-routes" },
              message: "The known-empty DEX exit-route coverage observation is older than the lane freshness bound.",
              evidenceRefIds: [coverageEvidenceId],
            }),
          )
        : null;
      const staleCeiling = coverageStale ? resolvePriorVerifiedEmptyExitCeiling() : undefined;
      return {
        exitStatus: createV9FactStatus({
          applicability: requiredV9Applicability("v9.exit.same-notional-route"),
          observationState: coverageStale ? "stale" : "known",
          evidenceRefIds: [coverageEvidenceId],
          gapIds: staleGapId ? [staleGapId] : [],
        }),
        exitRoutes: [],
        ...(staleCeiling === undefined ? {} : { priorVerifiedEmptyExitCeiling: staleCeiling }),
      };
    }
    // R4 scope (owner ruling 2026-07-29): a zero-route surface whose census
    // could not certify the footprint for lack of any registered discovery
    // provider is not a producer failure.
    // SUPERSEDED in part 2026-08-12: that condition is an integration gap, not a
    // method limit. The chain has deployments and markets; Pharos has no
    // provider wired for it, which is our gap and is tractable. Same attribution
    // as the portfolio-coverage branch so one condition cannot publish two
    // different responsibilities.
    // The reason code stays `missing-runtime-route-evidence` because it is the
    // only registered exit code whose policy `pathKinds` admit a
    // `local-component` path; `unsupported-same-notional-route` is registered
    // for `optional-exit` only, and emitting it here would stamp every
    // reclassified gap `path-kind-not-permitted` in the evidence queue. The
    // `unsupported` observation state plus the explicit responsibility already
    // carry the ruling; the code swap rides the v9.04 policy bump.
    const zeroRouteUnsupportedSurface = classifyUnsupportedDexSurface(coverage);
    if (zeroRouteUnsupportedSurface === "census-unsupported") {
      const priorVerifiedEmptyExitCeiling = resolvePriorVerifiedEmptyExitCeiling();
      return {
        exitStatus: missingLocalFact(context, {
          componentKey: "exit-routes",
          reasonCode: "missing-runtime-route-evidence",
          ownerDomain: "exit",
          responsibility: "integration-missing",
          policyRuleId: "v9.exit.same-notional-route",
          message:
            "The deployment census carries no registered discovery provider for at least one deployment chain, so no same-notional exit route can be observed.",
          observationState: "unsupported",
        }).status,
        exitRoutes: [],
        ...(priorVerifiedEmptyExitCeiling === undefined ? {} : { priorVerifiedEmptyExitCeiling }),
      };
    }
    // 2026-08-12 owner ruling, extended here: retained pools exist but
    // no reviewed execution model recognises any of them — the same
    // `no-exact-capable-venue` classification the portfolio-coverage branch
    // below already routes to `method-unsupported`. One condition, one
    // responsibility, regardless of which branch happens to fire.
    if (zeroRouteUnsupportedSurface === "no-exact-capable-venue") {
      const priorVerifiedEmptyExitCeiling = resolvePriorVerifiedEmptyExitCeiling();
      return {
        exitStatus: missingLocalFact(context, {
          componentKey: "exit-routes",
          reasonCode: "missing-runtime-route-evidence",
          ownerDomain: "exit",
          responsibility: "method-unsupported",
          policyRuleId: "v9.exit.same-notional-route",
          message:
            "No reviewed execution model recognizes any retained pool, so this asset has no exact-capable DEX venue.",
          observationState: "unsupported",
        }).status,
        exitRoutes: [],
        ...(priorVerifiedEmptyExitCeiling === undefined ? {} : { priorVerifiedEmptyExitCeiling }),
      };
    }
    const priorVerifiedEmptyExitCeiling = resolvePriorVerifiedEmptyExitCeiling();
    return {
      exitStatus: missingLocalFact(context, {
        componentKey: "exit-routes",
        reasonCode: "missing-runtime-route-evidence",
        ownerDomain: "exit",
        responsibility: "producer-failed",
        policyRuleId: "v9.exit.same-notional-route",
        message: fluidStateUnknown ? unresolvedFluidMessage
          : "No exact DEX, redemption, or retained route observation is available.",
      }).status,
      exitRoutes: [],
      ...(priorVerifiedEmptyExitCeiling === undefined ? {} : { priorVerifiedEmptyExitCeiling }),
    };
  }
  // A withdrawn channel does not make the observation of independent channels incomplete.
  // Likewise, a physical-delivery route whose USD capacity is explicitly
  // not-applicable does not add a missing-capacity gap to portfolio exitStatus.
  const statuses = routes.filter((route) => !route.routeSuspension).flatMap((route) =>
    (route.status.applicability.state === "not-applicable" &&
      route.status.applicability.policyRuleId === PHYSICAL_DELIVERY_CAPACITY_POLICY_RULE_ID) ||
    (route.output.kind === "physical-commodity-delivery" &&
      route.output.sameNotionalEligible === false &&
      route.factorStatuses?.capacity?.applicability.state === "not-applicable" &&
      route.factorStatuses.capacity.applicability.policyRuleId === PHYSICAL_DELIVERY_CAPACITY_POLICY_RULE_ID)
      ? [route.output.status]
      : [route.status, route.output.status],
  );
  const gapIds = [...new Set(statuses.flatMap((status) => status.gapIds))];
  const evidenceRefIds = [...new Set(routes.flatMap((route) => [route.status, route.output.status]).flatMap((status) => status.evidenceRefIds))];
  // "known" asserts the whole exit surface is observed (it upgrades evidence
  // level and arms the reviewed-complete zero-score path), so it additionally
  // requires every budget-admitted score-eligible DEX capability pool to carry
  // an observation; capability pools omitted solely by the bounded route-
  // selection budget stay out of the denominator per the 2026-07-27 owner
  // ruling. Structurally non-executable shaped rows remain diagnostics.
  // A portfolio holding only diagnostic routes over an incompletely observed
  // DEX surface stays bounded-unknown. Truly absent redemption evidence does
  // not demote the state. Configured live-only rails with unavailable telemetry
  // carry an explicit producer gap above.
  // "known" upgrades the exit surface and arms the reviewed-complete zero-score
  // path, so it requires populated DEX coverage. An `unknown`/`unsupported`
  // surface stays bounded-unknown even when its retained-pool count is zero: a
  // score-ineligible diagnostic route must never certify unobserved coverage
  // nor let evidence arrival drop the score below the bounded-unknown floor
  // (VER2-006).
  const dexSurfaceComplete =
    coverage != null &&
    coverage.status === "populated" &&
    !fluidStateUnknown &&
    (coverage.retainedPoolCount === 0 || isDexExitRouteCoverageWithinRouteBudget(coverage));
  const portfolioGapIds = [...gapIds];
  const independentExitUnresolved = routes.some((route) => route.routeSuspension) &&
    evaluateV9Exit({
      assetId: context.asset.assetId,
      clockSec: context.fixedInput.clockSec,
      circulatingUsd: selectV9ExitCirculatingUsd(supply),
      portfolioStatus: dexSurfaceComplete ? "reviewed-complete" : "incomplete",
      gaps: [...context.gaps.values()],
      routes: routes.map(projectV9ExitEvaluationRoute),
    }, policy).primaryRouteKey === null;
  if (independentExitUnresolved) {
    // A closed channel says nothing about independent rails. Any admitted
    // positive capacity is evaluated continuously, without a materiality gate.
    portfolioGapIds.push(missingLocalFact(context, {
      componentKey: "exit-independent-route-census",
      path: { kind: "local-component", componentKey: "exit-routes" },
      causeScope: { pillar: "exit", componentKey: "exit-routes", factorKey: null,
        routeKey: null, exposureId: null, requiredDatum: "independent-route-census" },
      reasonCode: "missing-runtime-route-evidence",
      ownerDomain: "exit",
      responsibility: "unresearched",
      policyRuleId: "v9.exit.same-notional-route",
      observationState: "bounded-unknown",
      evidenceRefIds,
      message: "The suspended channel does not establish the independent whole-Exit route census; admitted alternatives do not close the limited same-notional Exit evidence.",
    }).gapId);
  }
  if (reviewedExecutionModels.reviews.length > 0) {
    const executionPolicy = V9_CANDIDATE_POLICY_V1;
    for (const review of executionReviewsForPolicy(executionPolicy)) {
      if (review.identity.assetId !== context.asset.assetId || Date.parse(review.reviewedAt) > context.fixedInput.clockSec * 1000 ||
          Date.parse(review.expiresAt) < context.fixedInput.clockSec * 1000) continue;
      const digest = exitExecutionReviewDigest(review);
      // External shares reuse the primary rail ID. Only its admitted receipt
      // identifies this review, since a modeled fallback can carry the same ID.
      const primaryRail = review.producer.kind === "erc4626-instant" && review.producer.externalShareToken;
      if (primaryRail) {
        const index = routeKeys.indexOf(`redemption:${primaryRail.primaryRedemptionRouteId}`);
        const scope = observations[index]?.observation.scope;
        const route = routes[index];
        if (scope?.kind === "chain-contract" && canonicalExitRouteScopedKey(scope.chain, scope.contractOrPoolId) === review.identity.endpoint &&
            route?.routeFamily === "issuer-redemption" && route.executionModelId === review.modelId &&
            route.executionCertificate?.reviewDigest === digest && route.status.observationState === "known") continue;
      } else if (routes.some((route) => route.routeId === `execution:${digest}`)) continue;
      portfolioGapIds.push(addGap(context, createV9FactGapV3({
        gapId: `${context.asset.assetId}:gap:exit-execution:${digest}`,
        reasonCode: "missing-runtime-route-evidence", ownerDomain: "exit", policyRuleId: "v9.exit.same-notional-route",
        observationState: "missing",
        responsibility: executionPolicy.policy.semantic.exit.executionModels[review.modelId]!.admission === "enabled" ? "producer-failed" : "method-unsupported",
        path: { kind: "local-component", componentKey: `exit-execution:${digest}` },
        message: "A reviewed execution rail has no runtime certificate; capacity is unavailable, not observed zero.",
        evidenceRefIds: [],
      })));
    }
  }
  if (!dexSurfaceComplete) {
    // R1-A / R1-B (owner ruling 2026-07-29). The legacy single message asserted
    // that reviewed execution-capability pools exist but are unobserved, which
    // is false for a surface with zero retained pools: there is nothing that
    // "does not all carry" an observation. Attribution and message now follow
    // the surface's actual shape, and the bounded-unknown observation state is
    // unchanged so the exit floor does not move.
    const unsupportedSurface = classifyUnsupportedDexSurface(coverage);
    portfolioGapIds.push(
      addGap(
        context,
        createV9FactGapV3({
          gapId: `${context.asset.assetId}:gap:exit-portfolio-coverage`,
          // `incomplete-dex-route-coverage` is the registered exit code for a
          // `local-component` aggregate path; see the zero-route branch for why
          // the `unsupported-same-notional-route` swap waits on the policy bump.
          reasonCode: "incomplete-dex-route-coverage",
          ownerDomain: "exit",
          policyRuleId: "v9.exit.same-notional-route",
          observationState: "bounded-unknown",
          // RULED 2026-08-12. A chain the census carries no registered discovery
          // provider for is a Pharos integration gap, not a method floor: the
          // deployments and markets exist, we have not wired a provider for them.
          // Publishing `method-unsupported` there told readers the data cannot
          // exist when it demonstrably does. `no-exact-capable-venue` is the
          // genuine method limit and keeps its attribution.
          responsibility:
            unsupportedSurface === null
              ? "producer-failed"
              : unsupportedSurface === "census-unsupported"
                ? "integration-missing"
                : "method-unsupported",
          path: { kind: "local-component", componentKey: "exit-portfolio-coverage" },
          message:
            unsupportedSurface === "census-unsupported"
              ? "The deployment census carries no registered discovery provider for at least one deployment chain, so the DEX exit surface could not be certified."
              : unsupportedSurface === "no-exact-capable-venue"
                ? "No reviewed execution model recognizes any retained pool, so this asset has no exact-capable DEX venue."
                : fluidStateUnknown ? unresolvedFluidMessage
                : coverage != null && coverage.retainedPoolCount === 0
                  ? "The deployment census could not certify this asset's DEX footprint, so no reviewed execution-capability pool exists."
                  : "Reviewed DEX execution-capability pools do not all carry score-eligible exact route observations.",
          evidenceRefIds,
        }),
      ),
    );
  }
  // Eligible observations can still be excluded as dust. Only evaluateV9Exit
  // knows whether a route replaces the unavailable Exit price.
  const priorCeiling = resolvePriorVerifiedEmptyExitCeiling();
  return {
    exitStatus: createV9FactStatus({
      applicability: requiredV9Applicability("v9.exit.same-notional-route"),
      observationState: portfolioGapIds.length > 0 ? "bounded-unknown" : "known",
      evidenceRefIds,
      gapIds: portfolioGapIds,
    }),
    exitRoutes: routes,
    ...(priorCeiling === undefined ? {} : { priorVerifiedEmptyExitCeiling: priorCeiling }),
  };
}
