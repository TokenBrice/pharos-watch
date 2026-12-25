import { normalizeFailureDomains } from "@shared/lib/safety-score-v9/primitives";
import { resolveChainId } from "@shared/types/chain-identity";
import { isObservedPrice, resolveIssuerNavPegMaxAgeSec } from "@shared/lib/pricing-source-policy";
import { getReferenceMarket } from "@shared/lib/reference-market-hours";
import { getPegReferenceEvidence, hasCurrentPegAdmission } from "./reference-evidence";
import { isV9RepresentationGroupRoute, V9_UNLOCATED_SUPPLY_LABEL } from "@shared/lib/safety-score-v9/facts";
import { deriveV9WindowedPegScore } from "@shared/lib/safety-score-v9/formula";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import {
  createV9EvidenceReference,
  createV9FactStatus,
  notApplicableV9Fact,
  requiredV9Applicability,
} from "@shared/lib/safety-score-v9/evidence";
import { compareText, domainDigest } from "@shared/lib/safety-score-v9/primitives";
import { getCirculatingRawOrNull, SUPPLEMENTAL_RESTORE_MAX_AGE_SEC } from "@shared/lib/supply";
import type {
  V9AssetFactsV2,
  V9FactStatusV2,
} from "@shared/types/safety-score-v9-facts";
import {
  addEvidence,
  missingLocalFact,
  researchEvidence,
  type AssetBuildContext,
} from "./fact-set-context";
import {
  safetyScoreV9ChainAllocation,
  safetyScoreV9ChainSupplyMaxAgeSec,
  safetyScoreV9ChainSupplyObservedAtSec,
  safetyScoreV9ChainSupplySourceId,
} from "./supply-attribution";
import { REVIEWED_ECONOMIC_SUPPLY_PLANS, unreconciledProviderDestination } from "./supply-attribution-contract";
import {
  diagnoseSafetyScoreV9NullSupplyReviewOutcome,
  type SafetyScoreV9NullSupplyReviewOutcome,
} from "./extension-supply";
import type { SafetyScoreV9CompilerInput } from "./native-input";

export function deriveSafetyScoreV9PegScore(
  peg: { pegScore: number | null; activeDepeg: boolean; lastEventAt: number | null },
  clockSec: number,
): number | null {
  return deriveV9WindowedPegScore({
    pegScore: peg.pegScore,
    activeDepeg: peg.activeDepeg,
    lastEventAt: peg.lastEventAt,
    clockSec,
    windowSec: V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegHistoryWindowSec,
    quietHistoryFloor: V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegQuietHistoryFloor,
  });
}

/**
 * Admits the optional directional peg input once per compilation.
 *
 * The captured `premiumWeight` is the policy weight the producer scored with; a
 * capture bound to another weight would silently mix premium discount rates, so
 * the mismatch fails the compilation instead of the individual assets.
 */
export function assertSafetyScoreV9DirectionalPegAdmission(
  directionalPeg: SafetyScoreV9CompilerInput["safetyScoreV9DirectionalPeg"],
): void {
  if (directionalPeg === undefined) return;
  const policyPremiumWeight = V9_CANDIDATE_POLICY_V1.policy.semantic.formula.pegPremiumWeight;
  if (directionalPeg.premiumWeight !== policyPremiumWeight) {
    throw new Error(
      `Directional peg input premium weight ${directionalPeg.premiumWeight} does not match policy pegPremiumWeight ${policyPremiumWeight}`,
    );
  }
}

function nullSupplyReviewOutcome(
  context: AssetBuildContext,
  chainInputStale: boolean,
): SafetyScoreV9NullSupplyReviewOutcome | null {
  if (context.asset.supplyReview !== null) return null;
  const bridge = context.asset.economicControlReview?.bridge;
  if (bridge?.status.applicability.state === "not-applicable") return null;
  return diagnoseSafetyScoreV9NullSupplyReviewOutcome({
    fixedInput: context.fixedInput,
    assetId: context.asset.assetId,
    bridgeObservationState:
      bridge?.status.observationState === "unsupported"
        ? "missing"
        : bridge?.status.observationState ?? "missing",
    reviewRouteCount: bridge?.routes.length ?? 0,
    chainInputStale,
  });
}

function addNullSupplyReviewOutcomeEvidence(
  context: AssetBuildContext,
  outcome: SafetyScoreV9NullSupplyReviewOutcome,
): string {
  const payloadSha256 = domainDigest("safety-score-v9.supply-review-outcome.v1", outcome);
  const latestAttributionCompletedAtSec = Math.max(
    0,
    ...(context.fixedInput.supplyAttributionJournalById?.[context.asset.assetId] ?? []).map(
      (record) => record.completedAtSec,
    ),
  );
  const observedAtSec = Math.min(
    context.fixedInput.clockSec,
    Math.max(context.extension.sources.chainSupply.observedAtSec, latestAttributionCompletedAtSec),
  );
  return addEvidence(
    context,
    createV9EvidenceReference(
      {
        evidenceId: `${context.asset.assetId}:supply-review-outcome`,
        sourceId: "safety-score-v9-supply-review-producer",
        sourceGenerationId: `supply-review-outcome:v1:${payloadSha256}`,
        disposition: "rejected",
        observedAtSec,
        contentSha256: payloadSha256,
        rejection: {
          code: `supply-review.${outcome.state}`,
          reason:
            `chainRows=${outcome.chainRowCount}; canonicalizationFailures=${outcome.canonicalizationFailureCount}; ` +
            `reviewRoutes=${outcome.reviewRouteCount}; attribution=${outcome.attributionRejectionCode ?? "none"}`,
          rejectedAtSec: context.fixedInput.clockSec,
        },
      },
      context.fixedInput.clockSec,
    ),
  );
}

function nullSupplyReviewMessage(outcome: SafetyScoreV9NullSupplyReviewOutcome): string {
  switch (outcome.state) {
    case "missing-profile":
      return "Circulating USD is known, but the required bridge profile is missing or invalid.";
    case "ambiguous-route-join":
      return "Circulating USD is known, but bridge routes do not form one canonical, unique attribution join.";
    case "unpartitioned-aggregate":
      return "Circulating USD is known, but intake published no per-chain partition to attribute to bridge routes.";
    case "stale-review":
      return "Circulating USD is known, but the supply review or its runtime chain input is stale.";
    case "generation-outcome-missing":
      return "Circulating USD is known, but no input-bound runtime attribution generation outcome was available.";
    case "attribution-rpc-rejection":
      return "Circulating USD is known, but the runtime attribution packet was rejected or unavailable.";
  }
}

function staleSupplyStatus(
  context: AssetBuildContext,
  args: {
    message: string;
    evidenceId: string;
    supplyReviewOutcome: SafetyScoreV9NullSupplyReviewOutcome | null;
    supplyReviewOutcomeEvidenceId: string | null;
  },
): V9FactStatusV2 {
  const evidenceRefIds = [
    args.evidenceId,
    ...(args.supplyReviewOutcomeEvidenceId === null ? [] : [args.supplyReviewOutcomeEvidenceId]),
  ];
  const staleSupply = missingLocalFact(context, {
    componentKey: "chain-supply",
    reasonCode: "missing-pillar-evidence",
    ownerDomain: "evidence",
    responsibility: "producer-failed",
    policyRuleId: "v9.supply.current",
    message: args.message,
    observationState: "stale",
    evidenceRefIds,
  });
  if (args.supplyReviewOutcome === null || args.supplyReviewOutcomeEvidenceId === null) {
    return staleSupply.status;
  }
  const staleMateriality = missingLocalFact(context, {
    componentKey: "bridge-materiality",
    reasonCode: "runtime-bridge-materiality-unavailable",
    ownerDomain: "control",
    responsibility: "producer-failed",
    policyRuleId: "v9.supply.bridge-materiality",
    message: nullSupplyReviewMessage(args.supplyReviewOutcome),
    observationState: "stale",
    evidenceRefIds,
  });
  return {
    ...staleSupply.status,
    gapIds: [...staleSupply.status.gapIds, ...staleMateriality.status.gapIds],
  };
}

export function buildPeg(context: AssetBuildContext): V9AssetFactsV2["peg"] {
  const peg = context.fixedInput.pegDataById[context.asset.assetId];
  const reference = context.asset.pegReference;
  const unresolvedReference =
    reference?.referenceKind === "other" && reference.referenceKey.startsWith("unresolved:peg-reference:");
  const pegReferenceMarker = ":peg-reference:";
  const pegReferenceMarkerIndex = reference?.referenceKey.lastIndexOf(pegReferenceMarker) ?? -1;
  const configuredReferenceId =
    !unresolvedReference && reference !== null && pegReferenceMarkerIndex >= 0
      ? reference.referenceKey.slice(pegReferenceMarkerIndex + pegReferenceMarker.length)
      : null;
  const source = context.extension.sources.peg;
  const pegKey = reference
    ? `peg:${reference.referenceKind}:${reference.referenceKey}`
    : `peg:unresolved:${context.asset.assetId}`;
  const directionalPeg = context.fixedInput.safetyScoreV9DirectionalPeg;
  const assetId = context.asset.assetId;
  const capAssetIds = configuredReferenceId === null ? [assetId] :
    directionalPeg === undefined ? [configuredReferenceId] : [assetId, configuredReferenceId];
  const anyOpenPeakBps = context.fixedInput.activeDepegPeakBpsById[assetId] ?? null;
  const directionalDiscountPeakById = directionalPeg?.activeDiscountPeakBpsById;
  const inconsistentAssetId = directionalPeg === undefined ? undefined : capAssetIds.find((id) =>
    context.fixedInput.activeDepegPeakBpsById[id] != null &&
    !Object.prototype.hasOwnProperty.call(directionalDiscountPeakById, id));
  let activeDepegBps: number | null = null;
  let controllingAssetId: string | null = null;
  for (const id of capAssetIds) {
    const peak = directionalPeg === undefined
      ? context.fixedInput.activeDepegPeakBpsById[id] : directionalDiscountPeakById?.[id];
    if (peak != null && peak > (activeDepegBps ?? 0)) {
      activeDepegBps = peak;
      controllingAssetId = id;
    }
  }
  if (inconsistentAssetId !== undefined) {
    // Fail closed for the ordinary asset and for every configured-reference
    // child: an unverifiable discount state is neither a cap nor a clean peg.
    return {
      status: missingLocalFact(context, {
        componentKey: "peg",
        reasonCode: "missing-peg-input",
        ownerDomain: "peg",
        responsibility: "producer-failed",
        policyRuleId: "v9.peg.current",
        message:
          `The directional peg input carries no discount entry for ${inconsistentAssetId} despite an open-event peak.`,
      }).status,
      pegKey,
      sourceGenerationId: source.generationId,
      referenceKind: reference?.referenceKind ?? "other",
      referenceKey: reference?.referenceKey ?? `unresolved:${context.asset.assetId}`,
      methodologyVersion: context.fixedInput.methodologyVersion,
      pegScore: null,
      currentDeviationBps: null,
      activeDepeg: null,
      activeDepegBps: null,
      trackingSpanDays: null,
      failureDomains: reference?.failureDomains ?? [],
    };
  }
  const controllingEventId = controllingAssetId === null ? undefined :
    context.fixedInput.pegEvidenceById?.[controllingAssetId]?.activeDiscountEventId;
  const capEvidenceIds = controllingAssetId === null ? [] : [addEvidence(context, createV9EvidenceReference({
    evidenceId: `${assetId}:active-discount:${controllingAssetId}${controllingEventId === undefined ? "" : `:${controllingEventId}`}`,
    sourceId: "report-cards-active-depeg-peak",
    sourceGenerationId: source.generationId,
    disposition: "observed",
    observedAtSec: context.fixedInput.clockSec,
    contentSha256: domainDigest("safety-score-v9.active-discount.v1", {
      assetId: controllingAssetId,
      eventId: controllingEventId ?? null,
      activeDepegBps,
    }),
  }, context.fixedInput.clockSec))];
  if (reference?.referenceKind === "nav" && configuredReferenceId !== null && activeDepegBps !== null) {
    return {
      status: createV9FactStatus({
        applicability: requiredV9Applicability("v9.peg.current"),
        observationState: "known",
        evidenceRefIds: capEvidenceIds,
      }),
      pegKey,
      sourceGenerationId: source.generationId,
      referenceKind: reference.referenceKind,
      referenceKey: reference.referenceKey,
      methodologyVersion: context.fixedInput.methodologyVersion,
      // Part A carries only the inherited active-depeg peak. A neutral score
      // preserves the child's pre-existing peg multiplier; parent peg-score
      // inheritance is the separately reviewed Part B change.
      pegScore: 100,
      currentDeviationBps: 0,
      activeDepeg: true,
      activeDepegBps,
      trackingSpanDays: null,
      failureDomains: reference.failureDomains,
    };
  }
  if (reference?.referenceKind === "nav") {
    // Pure NAV tokens have no fixed peg by design (v8 pure NAV carve-over):
    // the peg fact is a known not-applicable review, and the formula skips
    // the peg multiplier for pegApplicable=false assets.
    return {
      status: createV9FactStatus({
        applicability: notApplicableV9Fact(
          "v9.peg.current",
          "Pure NAV token: the unit tracks fund NAV by design, so no fixed peg reference exists to deviate from.",
        ),
        observationState: "known",
        evidenceRefIds: [researchEvidence(context)],
      }),
      pegKey,
      sourceGenerationId: source.generationId,
      referenceKind: reference.referenceKind,
      referenceKey: reference.referenceKey,
      methodologyVersion: context.fixedInput.methodologyVersion,
      pegScore: null,
      currentDeviationBps: null,
      activeDepeg: null,
      activeDepegBps: null,
      trackingSpanDays: null,
      failureDomains: reference.failureDomains,
    };
  }
  // Reviewed rule DEC-20261224-8: the depeg history needs no current price, so a
  // missing quote never removes the penalty that history carries.
  const historyEvidence = context.fixedInput.pegEvidenceById?.[assetId];
  const activeDepeg =
    activeDepegBps !== null || (directionalPeg === undefined && configuredReferenceId === null && peg?.activeDepeg === true);
  // A directional capture carries the premium-weighted score for every captured
  // peg row. An absent entry is unavailable, never a silent fallback to the
  // summary's unweighted score (R1/R2).
  const capturedDirectionalPegScore =
    directionalPeg !== undefined && Object.prototype.hasOwnProperty.call(
      directionalPeg.pegScoreById, context.asset.assetId,
    )
      ? directionalPeg.pegScoreById[context.asset.assetId]
      : undefined;
  // DEC-20261225-1: an open depeg keeps its last active penalty until a trusted price returns. DEC-20261225-2: past
  // depegs do not fade while the coin has no price.
  const keptPenalty = capturedDirectionalPegScore == null ? undefined : historyEvidence?.keptPenalty;
  const historyScore = !peg ? null : directionalPeg === undefined ? peg.pegScore :
    keptPenalty?.pegScore ?? capturedDirectionalPegScore ?? null;
  const keptPenaltySince = keptPenalty === undefined ? {} : { depegPenaltyKeptSinceSec: keptPenalty.sinceSec };
  const uncertainEnd = historyEvidence?.lastUncertainAffectedAtSec;
  const lastAffectedAtSec = uncertainEnd == null ? historyEvidence?.lastAffectedAtSec :
    Math.max(historyEvidence?.lastAffectedAtSec ?? uncertainEnd, uncertainEnd);
  // Legacy captures only recorded the event start. An explicit unknown end with an event still withholds the quiet floor.
  const pegScore = !peg || (lastAffectedAtSec === null && peg.lastEventAt !== null) ? historyScore : deriveSafetyScoreV9PegScore({
    pegScore: historyScore, activeDepeg: peg.activeDepeg || activeDepeg,
    lastEventAt: lastAffectedAtSec === undefined ? peg.lastEventAt : lastAffectedAtSec,
  }, keptPenalty?.sinceSec ?? context.fixedInput.clockSec);
  // A directional capture must still reconcile its two open-event views: the
  // summary's active flag requires the any-direction witness, a captured
  // discount requires the summary to report an open event, and the asset needs
  // its own directional score row. Configured-reference children inherit the
  // parent's discount instead, which the exact key set above already witnesses.
  const directionalConsistencyHolds =
    directionalPeg === undefined ||
    ((!peg?.activeDepeg || anyOpenPeakBps !== null) &&
      (directionalDiscountPeakById?.[assetId] == null || peg?.activeDepeg === true) &&
      capturedDirectionalPegScore !== undefined);
  const historyAdmitted = reference !== null && !unresolvedReference && directionalConsistencyHolds;
  // Without a price only recorded adverse evidence keeps a penalty. A clean history has none to keep.
  const adverseHistory = activeDepeg || (peg?.eventCount ?? 0) > 0 || (peg?.worstDeviationBps ?? null) !== null;
  const recordedPegScore = historyAdmitted && adverseHistory ? pegScore : null;
  if (!peg || !isObservedPrice(peg)) {
    const hasAuditedDiscount = directionalPeg !== undefined && activeDepegBps !== null &&
      reference !== null && !unresolvedReference;
    return {
      status: missingLocalFact(context, {
        componentKey: "peg",
        reasonCode: "missing-peg-input",
        ownerDomain: "peg",
        responsibility: "producer-failed",
        policyRuleId: "v9.peg.current",
        message: "No observed peg fact exists for the asset in the exact fixed input.",
        evidenceRefIds: capEvidenceIds,
      }).status,
      pegKey,
      sourceGenerationId: source.generationId,
      referenceKind: reference?.referenceKind ?? "other",
      referenceKey: reference?.referenceKey ?? `unresolved:${context.asset.assetId}`,
      methodologyVersion: context.fixedInput.methodologyVersion,
      pegScore: recordedPegScore,
      ...(recordedPegScore === null ? {} : keptPenaltySince),
      currentDeviationBps: null,
      activeDepeg: hasAuditedDiscount ? true : null,
      activeDepegBps: hasAuditedDiscount ? activeDepegBps : null,
      trackingSpanDays: null,
      failureDomains: reference?.failureDomains ?? [],
    };
  }
  const referenceEvidence = getReferenceMarket(peg.pegCurrency) === null ? undefined :
    getPegReferenceEvidence(context.fixedInput, assetId);
  const admission = referenceEvidence?.referenceAdmission;
  const observedAtSec = peg.priceObservedAt === undefined ? source.observedAtSec : peg.priceObservedAt;
  const quoteClockKnown = typeof observedAtSec === "number" && Number.isSafeInteger(observedAtSec) &&
    observedAtSec > 0 && observedAtSec <= context.fixedInput.clockSec;
  const currentDeviationBps = referenceEvidence === undefined ? peg.currentDeviationBps : referenceEvidence.admittedDeviationBps ?? null;
  const referenceAdmitted = referenceEvidence === undefined ||
    hasCurrentPegAdmission(peg.pegCurrency, admission, peg.priceObservedAt, peg.pegReference?.source, context.fixedInput.clockSec);
  const pegMaxAgeSec = resolveIssuerNavPegMaxAgeSec(peg.priceSource, source.maxAgeSec);
  const evidenceId = !quoteClockKnown ? null : addEvidence(
    context,
    createV9EvidenceReference(
      {
        evidenceId: `${context.asset.assetId}:peg`,
        sourceId: peg.priceSource ?? "report-cards-peg-summary",
        sourceGenerationId: source.generationId,
        disposition: "observed",
        observedAtSec,
        contentSha256: domainDigest("safety-score-v9.peg-fact.v1", admission ? { peg, admission } : peg),
        maxAgeSec: pegMaxAgeSec,
      },
      context.fixedInput.clockSec,
    ),
  );
  const evidence = evidenceId === null ? null : context.evidence.get(evidenceId)!;
  const evidenceRefIds = evidenceId === null ? capEvidenceIds : [evidenceId, ...capEvidenceIds];
  const quietPegObservation =
    reference !== null &&
    !unresolvedReference &&
    pegScore !== null &&
    referenceEvidence === undefined && currentDeviationBps === null &&
    peg.currentPriceUnavailable !== true &&
    peg.pegReferenceUnavailable !== true &&
    activeDepeg === false &&
    peg.eventCount === 0 &&
    peg.worstDeviationBps === null;
  const complete =
    reference !== null &&
    !unresolvedReference &&
    referenceAdmitted &&
    pegScore !== null &&
    (currentDeviationBps !== null || quietPegObservation) &&
    (!activeDepeg || activeDepegBps !== null) &&
    directionalConsistencyHolds;
  const hasPartialActiveDepegEvidence =
    reference !== null &&
    !unresolvedReference &&
    activeDepeg &&
    activeDepegBps !== null;
  // Owner ruling 2026-07-29 (P4, nxusd-nereus): when the producer reports that
  // no usable price observation exists AND the asset's tracked record already
  // holds adverse peg evidence, the null deviation is neither a feed failure
  // nor a quiet observation - it is unobservable, and the only thing Pharos has
  // measured about this peg is adverse. The deviation is still never coerced to
  // zero, and the DEX quote is never admitted as a price source. The T1 admission
  // correction supersedes only P4's clean-record clause: an explicit failed
  // current-price result now takes the scoped A producer-failure path even with
  // zero events. Quiet histories without that flag and adverse records retain
  // their existing treatment.
  const priceUnavailableWithAdverseRecord =
    reference !== null &&
    !unresolvedReference &&
    pegScore !== null &&
    currentDeviationBps === null &&
    peg.currentPriceUnavailable === true &&
    adverseHistory;
  let status: V9FactStatusV2;
  if (evidence?.freshness.state === "stale") {
    status = missingLocalFact(context, {
      componentKey: "peg",
      reasonCode: "missing-peg-input",
      ownerDomain: "peg",
      responsibility: "producer-failed",
      policyRuleId: "v9.peg.current",
      message: "The last-known peg observation is stale.",
      observationState: "stale",
      evidenceRefIds,
    }).status;
  } else if (!complete || !quoteClockKnown) {
    status = missingLocalFact(context, {
      componentKey: "peg",
      reasonCode:
        reference === null || unresolvedReference
          ? "missing-applicable-peg"
          : priceUnavailableWithAdverseRecord
            ? "peg-price-unavailable-adverse-history"
            : "missing-peg-input",
      ownerDomain: "peg",
      responsibility:
        reference === null || unresolvedReference
          ? "integration-missing"
          : priceUnavailableWithAdverseRecord
            ? "measured-adverse"
            : "producer-failed",
      policyRuleId: "v9.peg.current",
      message: priceUnavailableWithAdverseRecord
        ? "No usable price observation exists for this asset and its tracked peg record is adverse, so the current deviation is unobservable rather than at peg."
        : unresolvedReference
          ? `The configured peg reference ${reference?.referenceKey ?? "unknown"} could not be resolved; child peg metrics are withheld.`
          : admission && admission.status !== "admitted"
            ? `The current peg reference was not admitted: ${admission.reason}.`
            : !quoteClockKnown
              ? "The current peg row has no valid asset-specific quote clock."
              : !referenceAdmitted
                ? "The retained reference admission does not cover the current quote and session."
                : "The peg row lacks an explicit reference, score, deviation, or active-depeg peak.",
      observationState: evidenceRefIds.length === 0 ? "missing" : "bounded-unknown",
      evidenceRefIds,
    }).status;
  } else {
    status = createV9FactStatus({
      applicability: requiredV9Applicability("v9.peg.current"),
      observationState: "known",
      evidenceRefIds,
    });
  }
  const publishedPegScore = complete || hasPartialActiveDepegEvidence ? pegScore : recordedPegScore;
  return {
    status,
    pegKey,
    sourceGenerationId: source.generationId,
    referenceKind: reference?.referenceKind ?? "other",
    referenceKey: reference?.referenceKey ?? `unresolved:${context.asset.assetId}`,
    methodologyVersion: peg.methodologyVersion,
    pegScore: publishedPegScore,
    ...(publishedPegScore === null ? {} : keptPenaltySince),
    // The v8 peg summary reports signed deviation; the v9 peg fact carries the
    // magnitude per its nonnegative schema contract.
    currentDeviationBps: complete && quoteClockKnown ? Math.abs(currentDeviationBps ?? 0) : null,
    activeDepeg: complete ? activeDepeg : hasPartialActiveDepegEvidence ? true : null,
    activeDepegBps: (complete && activeDepeg) || hasPartialActiveDepegEvidence ? activeDepegBps : null,
    trackingSpanDays: peg.trackingSpanDays,
    failureDomains: reference?.failureDomains ?? [],
  };
}

/**
 * Supply fact for assets that carry no usable per-chain circulating breakdown.
 * The supplemental/fallback intake lanes (coingecko-fallback,
 * onchain-total-supply, zephyr-scanner) populate only the top-level circulating
 * bucket, so reading the per-chain map alone discards a real, already
 * USD-denominated figure.
 *
 * Per-chain attribution normally does not exist for these assets, so
 * `chainDistribution` stays empty rather than being synthesized. A narrowly
 * admitted exact raw-unit partition may still carry reviewed bridge-route USD
 * shares; it does not claim a provider-sourced chain distribution.
 */
function buildAggregateSupply(context: AssetBuildContext): V9AssetFactsV2["supply"] {
  const source = context.extension.sources.chainSupply;
  const capturedAggregate = context.fixedInput.aggregateCirculatingById[context.asset.assetId];
  const capturedUsd = getCirculatingRawOrNull(capturedAggregate);
  const replaySupply = capturedUsd === null ? context.fixedInput.replaySupplyObservationsById?.[context.asset.assetId] : undefined;
  const aggregate = replaySupply ?? capturedAggregate;
  // DefiLlama list circulating values are already USD-denominated across all peg
  // types, so this is a plain sum — never a price multiplication.
  const circulatingUsd = replaySupply === undefined ? capturedUsd : getCirculatingRawOrNull(replaySupply);
  const replayObservation = replaySupply && { url: replaySupply.url, field: replaySupply.field,
    retrievedAtSec: replaySupply.retrievedAtSec, observedAtSec: replaySupply.observedAtSec, circulatingUsd };
  const sourceGenerationId = replayObservation === undefined ? source.generationId : context.fixedInput.baseInputGenerationId;
  const clockUnknown = replayObservation?.observedAtSec === null;
  if (circulatingUsd === null || clockUnknown) {
    return {
      status: missingLocalFact(context, {
        componentKey: "chain-supply",
        reasonCode: "missing-pillar-evidence",
        ownerDomain: "evidence",
        responsibility: "producer-failed",
        policyRuleId: "v9.supply.current",
        message: clockUnknown ? "The replay supply observation has no upstream clock."
          : "No USD-denominated chain circulating rows are present in the exact fixed input.",
      }).status,
      sourceGenerationId,
      sourceKind: clockUnknown ? "aggregate-circulating" : "usd-denominated-circulating",
      circulatingUnits: null,
      referencePriceUsd: null,
      circulatingUsd: null,
      ...(replayObservation === undefined ? {} : { replayObservation }),
      chainDistribution: null,
      selectedBridgeRoutes: [],
      selectedRouteSupplyShare: null,
      unknownRouteSupplyShare: null,
      unreviewedRouteSupplyShare: null,
      failureDomains: [],
    };
  }
  // Supplemental supply is carried forward run-over-run and preserves its
  // original observation time, so it ages independently of the chain-supply
  // lane. It therefore takes the intake lane's own 7-day carry-forward ceiling
  // rather than the per-chain lane's ~30-minute cron freshness, which would
  // stale out every legitimately carried-forward asset. Where the intake lane
  // records no observation time there is nothing to age against, so the fact
  // falls back to the capture's own observation time.
  const observedAtSec = aggregate?.observedAtSec ?? source.observedAtSec;
  // Withheld provider partitions retain their own age budget even when
  // only the aggregate survives conservation checks.
  const assetId = context.asset.assetId;
  const withheld = unreconciledProviderDestination(assetId, context.fixedInput.chainCirculatingById[assetId] ?? {});
  const evidenceId = addEvidence(
    context,
    createV9EvidenceReference(
      {
        evidenceId: `${context.asset.assetId}:aggregate-supply`,
        sourceId: replayObservation === undefined ? "report-cards-aggregate-circulating" : "asset-admission-supply-observation",
        sourceGenerationId,
        disposition: "observed",
        observedAtSec,
        url: replayObservation?.url ?? null,
        contentSha256: domainDigest("safety-score-v9.aggregate-supply.v1", aggregate),
        maxAgeSec: withheld ? safetyScoreV9ChainSupplyMaxAgeSec(context.fixedInput, assetId, source.maxAgeSec) : SUPPLEMENTAL_RESTORE_MAX_AGE_SEC,
      },
      context.fixedInput.clockSec,
    ),
  );
  const evidence = context.evidence.get(evidenceId)!;
  // Aggregate-only supply may carry the legacy "unknown=1, no rows" review
  // sentinel. It is not a route partition and must remain omitted. Only an
  // explicit non-empty exact partition can enrich this fact shape.
  const review = context.asset.supplyReview?.selectedBridgeRoutes.length
    ? context.asset.supplyReview
    : null;
  if (review !== null) {
    assertSupplyReviewSharesReconcile(context.asset.assetId, circulatingUsd, review);
    const routeSupplyUsd = review.selectedBridgeRoutes.reduce((sum, route) => sum + route.supplyUsd, 0);
    const toleranceUsd = context.fixedInput.safetyScoreV9SupplyAttributionById[context.asset.assetId]?.model === "reviewed-economic-deployment-partition-v1"
      ? Math.max(V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.conservationAbsoluteToleranceUsd,
          circulatingUsd * V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.conservationRelativeTolerance)
      : Math.max(0.000001, circulatingUsd * 1e-12);
    if (Math.abs(routeSupplyUsd - circulatingUsd) > toleranceUsd) {
      throw new Error(
        `Aggregate bridge supply rows do not conserve for ${context.asset.assetId}: ` +
          `route rows sum to ${routeSupplyUsd} over ${circulatingUsd} circulating USD`,
      );
    }
  }
  const supplyReviewOutcome = review === null
    ? nullSupplyReviewOutcome(context, evidence.freshness.state === "stale")
    : null;
  // This lane never joins per-chain rows to bridge routes — intake published no
  // partition, so no join ran and none failed. Bridge-materiality availability
  // is the bridge control's own fact, and `evaluateV9EconomicControl` already
  // raises `runtime-bridge-materiality-unavailable` for exactly these assets
  // off its own bounded bridge observation. Re-publishing that gap as a bounded
  // circulating *quantity* was a second authority over one vocabulary (R5):
  // its only distinct effect was to null the exit pillar's stress request for
  // an asset whose supply USD is published and current. A broken producer
  // promise still fails closed here, because the producer owed the partition
  // this lane cannot derive.
  const boundedSupplyReviewOutcome =
    supplyReviewOutcome === null || supplyReviewOutcome.state === "unpartitioned-aggregate"
      ? null
      : supplyReviewOutcome;
  const supplyReviewOutcomeEvidenceId = boundedSupplyReviewOutcome === null
    ? null
    : addNullSupplyReviewOutcomeEvidence(context, boundedSupplyReviewOutcome);
  const status =
    evidence.freshness.state === "stale"
      ? staleSupplyStatus(context, {
          message: withheld ? "The provider aggregate observation is stale."
            : "The aggregate circulating observation is past the supplemental carry-forward ceiling.",
          evidenceId,
          supplyReviewOutcome: boundedSupplyReviewOutcome,
          supplyReviewOutcomeEvidenceId,
        })
      : boundedSupplyReviewOutcome !== null && supplyReviewOutcomeEvidenceId !== null
        ? missingLocalFact(context, {
            componentKey: "bridge-materiality",
            reasonCode: "runtime-bridge-materiality-unavailable",
            ownerDomain: "control",
            responsibility: boundedSupplyReviewOutcome.responsibility,
            policyRuleId: "v9.supply.bridge-materiality",
            message: nullSupplyReviewMessage(boundedSupplyReviewOutcome),
            observationState: "bounded-unknown",
            evidenceRefIds: [evidenceId, supplyReviewOutcomeEvidenceId],
          }).status
      : createV9FactStatus({
          applicability: requiredV9Applicability("v9.supply.current"),
          observationState: "known",
          evidenceRefIds: [evidenceId],
        });
  return {
    status,
    sourceGenerationId,
    sourceKind: "aggregate-circulating",
    circulatingUnits: null,
    referencePriceUsd: null,
    circulatingUsd,
    ...(replayObservation === undefined ? {} : { replayObservation }),
    chainDistribution: null,
    selectedBridgeRoutes: review?.selectedBridgeRoutes ?? [],
    selectedRouteSupplyShare: review?.selectedRouteSupplyShare ?? null,
    unknownRouteSupplyShare: review?.unknownRouteSupplyShare ?? null,
    unreviewedRouteSupplyShare: review?.unreviewedRouteSupplyShare ?? null,
    failureDomains: normalizeFailureDomains(review?.failureDomains ?? []),
  };
}

function assertSupplyReviewSharesReconcile(
  assetId: string,
  circulatingUsd: number,
  review: NonNullable<AssetBuildContext["asset"]["supplyReview"]>,
): void {
  const shareSum =
    (review.selectedRouteSupplyShare ?? 0) +
    (review.unreviewedRouteSupplyShare ?? 0) +
    (review.unknownRouteSupplyShare ?? 0);
  const rowShareSum = review.selectedBridgeRoutes.reduce((sum, route) => sum + route.supplyShare, 0);
  const reviewedRowShare = review.selectedBridgeRoutes.reduce(
    (sum, route) => sum + (route.reviewState === "selected-reviewed" ? route.supplyShare : 0),
    0,
  );
  const unresolvedRowShare = review.selectedBridgeRoutes.reduce(
    (sum, route) => sum + (route.reviewState === "selected-unresolved" ? route.supplyShare : 0),
    0,
  );
  const unmatchedRowShare = review.selectedBridgeRoutes.reduce(
    (sum, route) => sum + (route.reviewState === "unmatched" ? route.supplyShare : 0),
    0,
  );
  const carriesExplicitUnmatchedRows = review.selectedBridgeRoutes.some((route) => route.reviewState === "unmatched");
  if (circulatingUsd > 0 && Math.abs(shareSum - 1) > 0.000001) {
    throw new Error(
      `Bridge supply shares do not reconcile for ${assetId}: ` +
        `selected+unreviewed+unknown=${shareSum} must conserve to 1 over positive circulating supply`,
    );
  }
  const expectedRowShare = carriesExplicitUnmatchedRows
    ? shareSum
    : (review.selectedRouteSupplyShare ?? 0) + (review.unreviewedRouteSupplyShare ?? 0);
  if (circulatingUsd > 0 && Math.abs(rowShareSum - expectedRowShare) > 0.000001) {
    throw new Error(
      `Bridge supply rows do not reconcile for ${assetId}: ` +
        `route rows sum to ${rowShareSum} but the represented aggregate claims ${expectedRowShare}`,
    );
  }
  const categoryClaims: Array<readonly [string, number, number]> = [
    ["reviewed", reviewedRowShare, review.selectedRouteSupplyShare ?? 0],
    ["unresolved", unresolvedRowShare, review.unreviewedRouteSupplyShare ?? 0],
  ];
  if (carriesExplicitUnmatchedRows) {
    categoryClaims.push(["unmatched", unmatchedRowShare, review.unknownRouteSupplyShare ?? 0]);
  }
  for (const [label, rowShare, claimedShare] of categoryClaims) {
    if (circulatingUsd > 0 && Math.abs(rowShare - claimedShare) > 0.000001) {
      throw new Error(
        `Bridge supply ${label} rows do not reconcile for ${assetId}: ` +
          `rows sum to ${rowShare} but the aggregate claims ${claimedShare}`,
      );
    }
  }
}

export function resolveCapturedChainSupply(fixedInput: SafetyScoreV9CompilerInput, assetId: string) {
  const v9Attribution = fixedInput.safetyScoreV9SupplyAttributionById[assetId];
  const { chainRows, unreconciled } = safetyScoreV9ChainAllocation(fixedInput, assetId);
  const chains = Object.keys(chainRows).sort(compareText);
  const chainSubtotalUsd = chains.reduce((sum, chain) => sum + chainRows[chain]!.current, 0);
  const hasEconomicSupplyPlan = REVIEWED_ECONOMIC_SUPPLY_PLANS.has(assetId) ||
    v9Attribution?.model === "reviewed-economic-deployment-partition-v1";
  const circulatingUsd = hasEconomicSupplyPlan || unreconciled !== null
    ? getCirculatingRawOrNull(fixedInput.aggregateCirculatingById[assetId])
    : chainSubtotalUsd;
  const supplyPolicy = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
  const toleranceUsd = Math.max(supplyPolicy.conservationAbsoluteToleranceUsd,
    (circulatingUsd ?? 0) * supplyPolicy.conservationRelativeTolerance);
  // Economic plans and held destinations use the provider aggregate. Other
  // legacy chain inputs keep their captured denominator.
  if (chains.length === 0 || circulatingUsd === null || circulatingUsd <= 0 ||
    (hasEconomicSupplyPlan && chainSubtotalUsd > circulatingUsd + toleranceUsd)) {
    return null;
  }
  return { v9Attribution, chainRows, chains, chainSubtotalUsd, circulatingUsd, unreconciled };
}

export function buildSupply(context: AssetBuildContext): V9AssetFactsV2["supply"] {
  const capturedChainSupply = resolveCapturedChainSupply(context.fixedInput, context.asset.assetId);
  if (capturedChainSupply === null) return buildAggregateSupply(context);
  const { v9Attribution, chainRows, chains, chainSubtotalUsd, circulatingUsd } = capturedChainSupply;
  const source = context.extension.sources.chainSupply;
  const evidenceId = addEvidence(
    context,
    createV9EvidenceReference(
      {
        evidenceId: `${context.asset.assetId}:chain-supply`,
        sourceId: safetyScoreV9ChainSupplySourceId(context.fixedInput, context.asset.assetId),
        sourceGenerationId: source.generationId,
        disposition: "observed",
        observedAtSec: safetyScoreV9ChainSupplyObservedAtSec(
          context.fixedInput,
          context.asset.assetId,
          source.observedAtSec,
        ),
        contentSha256: domainDigest("safety-score-v9.chain-supply.v1",
          v9Attribution?.model === "reviewed-economic-deployment-partition-v1" ? v9Attribution : chainRows),
        maxAgeSec: safetyScoreV9ChainSupplyMaxAgeSec(
          context.fixedInput,
          context.asset.assetId,
          source.maxAgeSec,
        ),
      },
      context.fixedInput.clockSec,
    ),
  );
  const referenceEvidenceIds: string[] = [];
  if (v9Attribution?.model === "reviewed-economic-deployment-partition-v1") {
    for (const [index, reference] of [v9Attribution.referencePrice, ...v9Attribution.conversions].entries()) {
      referenceEvidenceIds.push(addEvidence(context, createV9EvidenceReference({
        evidenceId: `${context.asset.assetId}:economic-supply-reference:${index}`,
        sourceId: reference.sourceId, sourceGenerationId: reference.sourceGeneration, disposition: "observed",
        observedAtSec: reference.observedAtSec, contentSha256: reference.responseSha256,
        maxAgeSec: V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.referencePriceMaxAgeSec,
      }, context.fixedInput.clockSec)));
    }
  }
  const evidence = context.evidence.get(evidenceId)!;
  const review = context.asset.supplyReview;
  const exclusionEvidenceIds = (review?.providerRowExclusions ?? []).flatMap(exclusion =>
    exclusion.review.evidenceUrls.map((url, index) => addEvidence(context, createV9EvidenceReference({
      evidenceId: `${context.asset.assetId}:provider-row-exclusion:${exclusion.review.providerChainLabel}:${index}`,
      sourceId: `reviewed-provider-row-exclusion:${exclusion.review.providerChainLabel}:belongs-to:${exclusion.review.belongsToAssetId}:deployment-and-bridge-numerators-only`,
      sourceGenerationId: source.generationId, disposition: "published",
      observedAtSec: exclusion.review.provenance.observedAtSec, publishedAtSec: exclusion.review.reviewedAtSec,
      url, contentSha256: domainDigest("safety-score-v9.provider-row-exclusion.v1", exclusion),
      maxAgeSec: exclusion.review.expiresAtSec - exclusion.review.provenance.observedAtSec,
    }, context.fixedInput.clockSec))));
  const supplyReviewOutcome = review === null
    ? nullSupplyReviewOutcome(context, evidence.freshness.state === "stale")
    : null;
  const supplyReviewOutcomeEvidenceId = supplyReviewOutcome === null
    ? null
    : addNullSupplyReviewOutcomeEvidence(context, supplyReviewOutcome);
  const supplyByChainId = new Map<string, number>();
  let unattributedSupplyUsd = Math.max(0, circulatingUsd - chainSubtotalUsd);
  for (const chain of chains) {
    const supplyUsd = chainRows[chain]!.current;
    const chainId = resolveChainId(chain);
    if (chainId === null || chainId === capturedChainSupply.unreconciled) {
      unattributedSupplyUsd += supplyUsd;
      continue;
    }
    supplyByChainId.set(chainId, (supplyByChainId.get(chainId) ?? 0) + supplyUsd);
  }
  const chainDistribution = {
    chains: [...supplyByChainId.entries()]
      .sort(([left], [right]) => compareText(left, right))
      .map(([chainId, supplyUsd]) => ({
        chainId,
        supplyUsd,
        supplyShare: circulatingUsd > 0 ? supplyUsd / circulatingUsd : 0,
      })),
    unattributedSupplyUsd,
    unattributedSupplyShare: circulatingUsd > 0 ? unattributedSupplyUsd / circulatingUsd : 0,
  };
  let status: V9FactStatusV2;
  if (evidence.freshness.state === "stale") {
    status = staleSupplyStatus(context, {
      message: "The chain supply observation is stale.",
      evidenceId,
      supplyReviewOutcome,
      supplyReviewOutcomeEvidenceId,
    });
  } else if (review === null && supplyReviewOutcome !== null && supplyReviewOutcomeEvidenceId !== null) {
    status = missingLocalFact(context, {
      componentKey: "bridge-materiality",
      reasonCode: "runtime-bridge-materiality-unavailable",
      ownerDomain: "control",
      responsibility: supplyReviewOutcome.responsibility,
      policyRuleId: "v9.supply.bridge-materiality",
      message: nullSupplyReviewMessage(supplyReviewOutcome),
      observationState: "bounded-unknown",
      evidenceRefIds: [evidenceId, supplyReviewOutcomeEvidenceId],
    }).status;
  } else if (review !== null) {
    // A known supply fact asserts the route-review accounting covers the whole
    // circulating base: reviewed-selected + selected-unresolved + unknown must
    // conserve to 1, and the selected rows must reconcile to those shares.
    // Accepting under-accounted shares silently suppresses the
    // material-bridge-supply-unmatched control reason (VER-007).
    assertSupplyReviewSharesReconcile(context.asset.assetId, circulatingUsd, review);
    status = createV9FactStatus({
      applicability: requiredV9Applicability("v9.supply.current"),
      observationState: "known",
      evidenceRefIds: [evidenceId, ...referenceEvidenceIds, ...exclusionEvidenceIds],
    });
  } else {
    status = createV9FactStatus({
      applicability: requiredV9Applicability("v9.supply.current"),
      observationState: "known",
      evidenceRefIds: [evidenceId],
    });
  }
  return {
    status,
    sourceGenerationId: source.generationId,
    sourceKind: "usd-denominated-circulating",
    circulatingUnits: null,
    referencePriceUsd: null,
    circulatingUsd,
    chainDistribution,
    selectedBridgeRoutes: review?.selectedBridgeRoutes ?? [],
    selectedRouteSupplyShare: review?.selectedRouteSupplyShare ?? null,
    unknownRouteSupplyShare: review?.unknownRouteSupplyShare ?? null,
    unreviewedRouteSupplyShare: review?.unreviewedRouteSupplyShare ?? null,
    ...(review?.providerRowExclusions === undefined ? {} : { providerRowExclusions: review.providerRowExclusions }),
    failureDomains: normalizeFailureDomains([
      ...chains.flatMap((chain) =>
        isV9RepresentationGroupRoute(chain) || chain === V9_UNLOCATED_SUPPLY_LABEL
          ? []
          : [{
              kind: "chain" as const,
              key: resolveChainId(chain) ?? chain.toLowerCase(),
            }],
      ),
      ...(review?.failureDomains ?? []),
    ]),
  };
}
