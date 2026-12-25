import type { V9ReserveExposureFactV2 } from "../../types/safety-score-v9-facts";
import { meetsV9ParentWeight } from "../../types/dependency-types";
import { sumReserveWeights } from "../dependency-derivation";
import { clampScore } from "../math";
import { decimalSnap } from "./formula";
import { evaluateV1019LenderBook, evaluateV1019LenderBookCeiling, v1019LenderMarketQuality } from "./lender-book";
import { lenderMarketKey } from "./lender-book-registry";
import { unknownQuality } from "./policy";
import { gapsForV9Ids, type V9GapIndex } from "./gap-index";
import { canonicalDomains, canonicalUniqueBy, compareText, uniqueSorted } from "./primitives";
import {
  backingPolicy,
  SCORE_EPSILON,
  type ReserveEvaluation,
  type V9BackingAssetInput,
  type V9BackingEvaluationPolicy,
  type V9BackingFactorContribution,
  type V9InheritedStablecoinBacking,
} from "./backing-primitives";

export function verifiedLiveParentDenominatedExposures(
  asset: Pick<V9BackingAssetInput, "reserveStatus" | "reserveExposures" | "reserveResiduals">,
  inherited: Pick<V9InheritedStablecoinBacking, "parentAssetId">,
): readonly V9ReserveExposureFactV2[] | undefined {
  const exposures = asset.reserveExposures;
  if (
    asset.reserveStatus.applicability.state !== "required" ||
    asset.reserveStatus.observationState !== "known" ||
    exposures.length === 0 ||
    exposures.some(exposure =>
      exposure.provenance !== "live" ||
      exposure.status.applicability.state !== "required" ||
      exposure.status.observationState !== "known" ||
      exposure.trackedAssetId !== inherited.parentAssetId ||
      !Number.isFinite(exposure.weight) || exposure.weight < 0)
  ) return undefined;
  const weight = sumReserveWeights(exposures);
  const residualWeight = (asset.reserveResiduals ?? []).reduce((sum, residual) => sum + residual.weight, 0);
  return meetsV9ParentWeight(weight) &&
    weight + residualWeight <= 1 + SCORE_EPSILON ? exposures : undefined;
}

/** Only admitted parent-token claims, not parent-denominated protocol positions, inherit directly. */
export function verifiedLiveInheritedExposures(
  asset: Pick<V9BackingAssetInput, "reserveStatus" | "reserveExposures" | "reserveResiduals">,
  inherited: Pick<V9InheritedStablecoinBacking, "parentAssetId">,
): readonly V9ReserveExposureFactV2[] | undefined {
  const exposures = verifiedLiveParentDenominatedExposures(asset, inherited);
  return exposures !== undefined && exposures.every(exposure =>
    exposure.assetClass === "stablecoin" &&
    (exposure.factorStatuses?.assetClass?.observationState ?? "known") === "known" &&
    exposure.factorStatuses?.assetClass?.applicability.state !== "unresolved")
    ? exposures : undefined;
}

/** A complete admitted lender book prices deployed claims without asserting 1:1 parent inheritance. */
export function verifiedLiveLenderBookExposures(
  asset: Pick<V9BackingAssetInput, "assetId" | "lenderBook" | "reserveStatus" | "reserveExposures" | "reserveResiduals">,
  inherited: Pick<V9InheritedStablecoinBacking, "parentAssetId" | "parentBackingScore">,
  policy: V9BackingEvaluationPolicy,
): readonly V9ReserveExposureFactV2[] | undefined {
  if (asset.lenderBook?.observation?.assetId !== asset.assetId ||
    evaluateV1019LenderBook(asset.lenderBook, inherited.parentBackingScore, policy) === null) return undefined;
  return verifiedLiveParentDenominatedExposures(asset, inherited);
}

/** DEC-20261225-1 D18 3b: compute the reserve score ceiling for an age-expired (>8h) complete lender book. */
export function expiredLenderBookReserveScoreCeiling(
  asset: Pick<V9BackingAssetInput, "assetId" | "lenderBook" | "reserveStatus" | "reserveExposures" | "reserveResiduals">,
  inherited: Pick<V9InheritedStablecoinBacking, "parentAssetId" | "parentBackingScore" | "weight">,
  policy: V9BackingEvaluationPolicy,
  gapIndex: V9GapIndex,
): number | undefined {
  if (asset.lenderBook?.ceilingOnly !== true || asset.lenderBook.observation?.assetId !== asset.assetId) return undefined;
  if (verifiedLiveParentDenominatedExposures(asset, inherited) === undefined) return undefined;
  const evaluation = evaluateV1019LenderBookCeiling(asset.lenderBook, inherited.parentBackingScore, policy);
  if (evaluation === null) return undefined;
  const weight = Math.max(0, Math.min(1, inherited.weight));
  const residuals = weight >= 1 ? [] : asset.reserveResiduals ?? [{
    residualId: "unidentified", weight: 1 - weight, status: asset.reserveStatus,
  }];
  let includedWeight = weight;
  let weightedSum = evaluation.reserveQuality * weight;
  for (const residual of residuals) {
    const causes = gapsForV9Ids(gapIndex, residual.status.gapIds).map((gap) => gap.causeProof.cause);
    const cause = causes.includes("C") ? "C" : causes.includes("U") ? "U" : causes.includes("A") ? "A" : causes.includes("B") ? "B" : null;
    if (cause === "A" || cause === "B") continue;
    includedWeight += residual.weight;
    weightedSum += unknownQuality("backing", cause, policy.policy.semantic) * residual.weight;
  }
  return includedWeight > 0 ? clampScore(decimalSnap(weightedSum / includedWeight)) : undefined;
}

/**
 * An admitted parent-token claim inherits parent Backing; a complete lender
 * book instead transmits its own measured collateral risk through that parent.
 * Deployed strategy denomination alone proves neither kind of claim.
 * Concentration is not re-penalized on these admitted whole-book paths.
 */
export function inheritedStablecoinReserveEvaluation(
  asset: V9BackingAssetInput,
  inherited: V9InheritedStablecoinBacking,
  policy: V9BackingEvaluationPolicy,
  gapIndex: V9GapIndex,
  liveExposures: readonly V9ReserveExposureFactV2[],
): ReserveEvaluation {
  const backing = backingPolicy(policy);
  const weight = Math.max(0, Math.min(1, inherited.weight));
  const lenderEvaluation = asset.lenderBook === undefined || asset.lenderBook.observation?.assetId !== asset.assetId ? null
    : evaluateV1019LenderBook(asset.lenderBook, inherited.parentBackingScore, policy);
  const inheritedQuality = lenderEvaluation?.reserveQuality ?? clampScore(inherited.parentBackingScore);
  const evidenceRefIds = uniqueSorted([
    ...asset.reserveStatus.evidenceRefIds,
    ...liveExposures.flatMap(exposure => exposure.status.evidenceRefIds),
    ...(asset.lenderBook?.status.evidenceRefIds ?? []),
    ...(inherited.admittedClaimEvidenceRefIds ?? []),
  ]);
  const failureDomains = canonicalDomains(inherited.failureDomains);
  const componentKey = `reserve:inherited-backing:${inherited.parentAssetId}`;
  const observationState = liveExposures.length > 0 ? "known" : "bounded-unknown";
  const provenance = liveExposures.length > 0 ? "live" : "curated";
  const reserveGapAttributions = [
    ...canonicalUniqueBy(
      gapsForV9Ids(gapIndex, asset.reserveStatus.gapIds).map((gap) => ({
        causalKey: gap.gapId,
        responsibility: gap.responsibility,
        cause: gap.causeProof.cause,
        causeGapIds: [gap.gapId],
      })),
      (attribution) => `${attribution.causalKey}\u0000${attribution.responsibility}`,
      (left, right) =>
        compareText(left.causalKey, right.causalKey) ||
        compareText(left.responsibility, right.responsibility),
      "last",
    ),
  ];
  const localBoundedCause = reserveGapAttributions.find((item) => item.cause === "C")?.cause
    ?? reserveGapAttributions.find((item) => item.cause === "U")?.cause ?? null;
  const residuals = weight >= 1 ? [] : asset.reserveResiduals ?? [{
    residualId: "unidentified", weight: 1 - weight, status: asset.reserveStatus,
  }];
  const residualFactors = residuals.map((residual): V9BackingFactorContribution => {
    const gaps = gapsForV9Ids(gapIndex, residual.status.gapIds);
    const causes = gaps.map((gap) => gap.causeProof.cause);
    const cause = causes.includes("C") ? "C" : causes.includes("U") ? "U" : causes.includes("A") ? "A" : causes.includes("B") ? "B" : null;
    return {
      componentKey: `${componentKey}:residual:${residual.residualId}`,
      score: cause === "A" || cause === "B" ? null : unknownQuality("backing", cause, policy.policy.semantic),
      normalizedWeight: residual.weight,
      effectiveScoringWeight: cause === "A" || cause === "B" ? 0 : residual.weight,
      cause,
      causeGapIds: gaps.map((gap) => gap.gapId).sort(compareText),
      scoringDisposition: cause === "A" ? "excluded-pipeline" as const : cause === "B" ? "excluded-uncurated" as const : cause === null ? "included" as const : "bounded-uncertainty" as const,
    };
  });
  const includedWeight = weight + residualFactors.reduce((sum, factor) => sum + factor.effectiveScoringWeight, 0);
  const score = clampScore(decimalSnap((inheritedQuality * weight +
    residualFactors.reduce((sum, factor) => sum + (factor.score ?? 0) * factor.effectiveScoringWeight, 0)) / includedWeight));
  const lenderFactors: V9BackingFactorContribution[] = [];
  if (lenderEvaluation !== null && asset.lenderBook?.observation?.status === "ok") {
    const limiting = lenderEvaluation.deploymentQualities.find(row => row.reserveQuality === lenderEvaluation.reserveQuality)!;
    const deployment = asset.lenderBook.observation.deployments.find(row => `${row.chain}:${row.vault}` === limiting.deploymentKey)!;
    const total = Number(BigInt(deployment.realAssetsRaw ?? deployment.totalAssetsRaw));
    const idleWeight = Number(BigInt(deployment.idleAssetsRaw)) / total * weight;
    const parentCause = inherited.cause ?? null;
    const disposition = (factorCause: V9BackingFactorContribution["cause"]): V9BackingFactorContribution["scoringDisposition"] =>
      factorCause === "D" ? "measured-adverse" : factorCause === "C" || factorCause === "U" ? "bounded-uncertainty" : "included";
    lenderFactors.push({
      componentKey: `${componentKey}:lender-book:${limiting.deploymentKey}:idle`,
      score: inherited.parentBackingScore, normalizedWeight: idleWeight, effectiveScoringWeight: idleWeight / includedWeight,
      cause: parentCause, causeGapIds: inherited.causeGapIds ?? [], scoringDisposition: disposition(parentCause),
    });
    const collaterals = new Map(asset.lenderBook.collaterals.map(row => [row.marketKey, row]));
    for (const market of deployment.markets) {
      const marketKey = lenderMarketKey(deployment.chain, market.morpho, market.marketId, market.account);
      const collateral = collaterals.get(marketKey)!;
      const marketWeight = Number(BigInt(market.includedAssetsRaw)) / total * weight;
      const factorCause = parentCause === "D" || collateral.sourceCause === "D" ? "D"
        : parentCause === "C" || collateral.sourceCause === "C" ? "C"
        : parentCause === "U" || collateral.sourceCause === "U" ? "U" : null;
      const quality = v1019LenderMarketQuality(market, collateral.quality, backing.lenderCollateralBook.transmissionExponent);
      lenderFactors.push({
        componentKey: `${componentKey}:lender-book:${limiting.deploymentKey}:${marketKey}:${market.collateralToken}:${collateral.collateralClass}:${collateral.qualitySource}:${collateral.acceptedPublicationGenerationId ?? "class"}`,
        score: inherited.parentBackingScore * quality / 100,
        normalizedWeight: marketWeight, effectiveScoringWeight: marketWeight / includedWeight,
        cause: factorCause, causeGapIds: uniqueSorted([...(inherited.causeGapIds ?? []), ...collateral.sourceGapIds]),
        scoringDisposition: disposition(factorCause),
      });
    }
  } else if (asset.lenderBook !== undefined) {
    const gaps = gapsForV9Ids(gapIndex, asset.lenderBook.status.gapIds);
    const causes = gaps.map(gap => gap.causeProof.cause);
    const diagnosticCause = causes.includes("A") ? "A" : causes.includes("B") ? "B"
      : asset.lenderBook.status.gapIds.length > 0 ? "U" : null;
    lenderFactors.push({
      componentKey: `${componentKey}:lender-book:unavailable`,
      score: null, normalizedWeight: 0, effectiveScoringWeight: 0, cause: diagnosticCause,
      causeGapIds: asset.lenderBook.status.gapIds,
      // No-attempt legacy U has no numeric book to price; it is not an A proof.
      scoringDisposition: diagnosticCause === "A" ? "excluded-pipeline" : diagnosticCause === "B" ? "excluded-uncurated" : "not-applicable",
    });
  }
  for (const [diagnosticKey, status] of [
    ["accepted-source", asset.lenderBook?.acceptedSourceStatus],
    ["latest-attempt", asset.lenderBook?.latestAttemptStatus],
  ] as const) {
    if (!status) continue;
    const gaps = gapsForV9Ids(gapIndex, status.gapIds);
    const causes = gaps.map(gap => gap.causeProof.cause);
    const diagnosticCause = causes.includes("A") ? "A" : causes.includes("B") ? "B" : status.gapIds.length > 0 ? "U" : null;
    lenderFactors.push({
      componentKey: `${componentKey}:lender-book:${diagnosticKey}`,
      score: null, normalizedWeight: 0, effectiveScoringWeight: 0, cause: diagnosticCause,
      causeGapIds: status.gapIds,
      scoringDisposition: diagnosticCause === "A" ? "excluded-pipeline" : diagnosticCause === "B" ? "excluded-uncurated" : "not-applicable",
    });
  }
  const contributingLenderFactors = lenderFactors.filter(factor => factor.effectiveScoringWeight > 0);
  const cause = inherited.cause === "D" || contributingLenderFactors.some(factor => factor.cause === "D") ? "D"
    : localBoundedCause ?? inherited.cause ?? contributingLenderFactors.find(factor => factor.cause === "C")?.cause
      ?? contributingLenderFactors.find(factor => factor.cause === "U")?.cause
      ?? residualFactors.find((factor) => factor.cause === "C" || factor.cause === "U")?.cause ?? null;
  const causeGapIds = uniqueSorted([
    ...(inherited.causeGapIds ?? []),
    ...reserveGapAttributions.filter((item) => item.cause === "C" || item.cause === "U").flatMap((item) => item.causeGapIds),
    ...residualFactors.flatMap((factor) => factor.causeGapIds),
    ...lenderFactors.flatMap(factor => factor.causeGapIds),
  ]);
  const scoringDisposition = cause === "D" ? "measured-adverse" as const
    : cause === "C" || cause === "U" ? "bounded-uncertainty" as const : "included" as const;
  const parentFactors: V9BackingFactorContribution[] = lenderEvaluation === null ? [{
    componentKey, score: inheritedQuality, normalizedWeight: weight, effectiveScoringWeight: weight / includedWeight,
    cause: inherited.cause ?? null, causeGapIds: inherited.causeGapIds ?? [],
    scoringDisposition: inherited.cause === "D" ? "measured-adverse" as const : inherited.cause === "C" || inherited.cause === "U" ? "bounded-uncertainty" as const : "included" as const,
  }] : [];
  const factors = lenderFactors.length === 0 && residualFactors.length === 0 ? undefined : [
    ...parentFactors, ...lenderFactors,
    ...residualFactors.map((factor) => ({ ...factor, effectiveScoringWeight: factor.effectiveScoringWeight / includedWeight })),
  ];
  return {
    score,
    contributions: [
      {
        componentKey,
        source: "reserve-exposure",
        score,
        normalizedWeight: 1,
        weightedScore: score,
        cause, causeGapIds, scoringDisposition, factors,
        observationState,
        provenance,
        evidenceRefIds,
        failureDomains,
        upstreamAssetId: inherited.parentAssetId,
      },
      {
        componentKey: "reserve:concentration",
        source: "reserve-concentration",
        score,
        normalizedWeight: backing.reserve.concentrationWeight,
        weightedScore: score * backing.reserve.concentrationWeight,
        cause, causeGapIds, scoringDisposition, factors,
        observationState,
        provenance,
        evidenceRefIds,
        failureDomains,
        upstreamAssetId: null,
      },
    ],
    structuralReasons: [],
    unresolved: [],
    rateability: "rateable",
  };
}
