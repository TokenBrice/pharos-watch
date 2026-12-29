import type { V9ReasonCode } from "./safety-score-v9-vocabulary";
import type { SafetyScoreV9CardValidationInput } from "./safety-score-v9-public";
import { attributedScoredParent } from "./safety-score-v9-public-internal";
import { resolveCauseGapId, readV9PublicCausePathReference, type V9PublicCauseGapContext } from "./safety-score-v9-public-cause-gaps";
import { resolveV9PublicWitnessTexts } from "./safety-score-v9-public-witness-texts";

type AttributionCard = Omit<SafetyScoreV9CardValidationInput, "breakdowns">;

/**
 * Tokenized funds stay evaluated internally so dependents keep their exact
 * dependency inputs and parent limits, while the fund's own public card
 * withholds its score, pillar scores, and score-attribution lists with the
 * dedicated `tokenized-fund-not-graded` NR reason.
 */
export function isUngradedTokenizedFundCard(
  card: Pick<AttributionCard, "ratingStatus" | "nrReasons">,
): boolean {
  return card.ratingStatus === "not-rated"
    && card.nrReasons.some((reason) => reason.code === "tokenized-fund-not-graded");
}

/**
 * Report `tokenized-fund-not-graded` as the primary NR reason whenever present,
 * even when another asset-level NR code sorts earlier alphabetically.
 */
export function primaryV9NotRatedReason(
  nrReasons: readonly { code: V9ReasonCode }[],
): V9ReasonCode | undefined {
  return nrReasons.find((reason) => reason.code === "tokenized-fund-not-graded")?.code ?? nrReasons[0]?.code;
}

export interface SafetyScoreV9ParentAttributionIssue {
  cardId: string;
  message: string;
}

export function findSafetyScoreV9ParentAttributionIssues(
  response: V9PublicCauseGapContext & { cards: readonly AttributionCard[] },
): SafetyScoreV9ParentAttributionIssue[] {
  const issues: SafetyScoreV9ParentAttributionIssue[] = [];
  // Keep the cohort on its compact wire: expanded witnesses are needed only
  // for the current card and the parents compared with that card.
  const cardsById = new Map(response.cards.map((card) => [card.id, card]));
  for (const wire of response.cards) {
    let card: AttributionCard;
    try { card = resolveV9PublicWitnessTexts(wire); }
    catch {
      issues.push({ cardId: wire.id, message: "Parent attribution contains invalid witness text references" });
      continue;
    }
    const parents = new Map<string, AttributionCard>();
    function resolvedParent(id: string): AttributionCard | undefined {
      const cached = parents.get(id);
      if (cached !== undefined) return cached;
      const parent = cardsById.get(id);
      if (parent === undefined) return undefined;
      try {
        const resolved = resolveV9PublicWitnessTexts(parent);
        parents.set(id, resolved);
        return resolved;
      } catch { return undefined; } // The parent's own iteration reports invalid text.
    }
    for (const dependency of card.dependencies.serial) {
      const upstream = cardsById.get(dependency.upstreamAssetId);
      if (!upstream) continue;
      const upstreamUngradedFund = isUngradedTokenizedFundCard(upstream);
      const statusMismatch = upstreamUngradedFund
        ? dependency.ratingStatus === "pipeline-gap"
        : dependency.ratingStatus !== upstream.ratingStatus;
      if (statusMismatch ||
          JSON.stringify(dependency.partialEvidence) !== JSON.stringify(upstream.partialEvidence === null ? null : {
            reasonCode: upstream.partialEvidence.reasonCode, excludedPillars: upstream.partialEvidence.excludedPillars, causes: upstream.partialEvidence.causes,
          })) {
        issues.push({ cardId: card.id, message: `Parent availability does not reconcile to ${dependency.upstreamAssetId}` });
      }
    }
    for (const dependency of card.dependencies.basket) {
      const upstream = cardsById.get(dependency.upstreamAssetId);
      if (!upstream) continue;
      const upstreamUngradedFund = isUngradedTokenizedFundCard(upstream);
      if (dependency.collateralParentScore !== undefined && !upstreamUngradedFund) {
        const ordinaryScore = upstream.scoreTrace.scoreAdjustments[0]?.publishedScoreBefore ?? upstream.score;
        if (ordinaryScore === null || Math.abs(dependency.collateralParentScore - ordinaryScore) > 1e-9) {
          issues.push({ cardId: card.id, message: `Collateral whole-card score does not reconcile to ${dependency.upstreamAssetId}` });
        }
      }
      const backing = upstream.pillars.backing;
      if (upstreamUngradedFund) {
        if ((backing.aggregationDisposition ?? "included") !== "included" && dependency.ratingStatus !== "pipeline-gap") {
          issues.push({ cardId: card.id, message: `Parent Backing availability does not reconcile to ${dependency.upstreamAssetId}` });
        }
      } else {
        const status = (backing.aggregationDisposition ?? "included") !== "included" ? "pipeline-gap"
          : backing.score !== null ? "rated" : "not-rated";
        if (dependency.ratingStatus !== status) {
          issues.push({ cardId: card.id, message: `Parent Backing availability does not reconcile to ${dependency.upstreamAssetId}` });
        }
      }
    }
    // Roles carry their selected raw dimension, not unrelated whole-card status.
    for (const item of card.scoreTrace.adverseAttribution.items) {
      if (item.source !== "parent-score") continue;
      const parent = attributedScoredParent(card, item.path, item.message);
      if (parent === null) continue;
      const pathPrefix = `parent:${parent.upstreamAssetId}:`;
      const messagePrefix = `Required parent ${parent.upstreamAssetId}: `;
      const upstream = resolvedParent(parent.upstreamAssetId);
      if (upstream && isUngradedTokenizedFundCard(upstream)) continue;
      const matches = upstream?.scoreTrace.adverseAttribution.items.some(
        (candidate) =>
          sameCausePath(response, upstream, candidate.path, card, item.path.slice(pathPrefix.length)) &&
          candidate.message === item.message.slice(messagePrefix.length),
      );
      if (!matches) {
        issues.push({
          cardId: card.id,
          message: `Parent adverse attribution does not reconcile to ${parent.upstreamAssetId}`,
        });
      }
    }
    for (const item of card.scoreTrace.boundedUncertaintyAttribution.items) {
      if (item.source !== "parent-score") continue;
      const parent = attributedScoredParent(card, item.path, item.message);
      if (parent === null) continue;
      const pathPrefix = `parent:${parent.upstreamAssetId}:`;
      const messagePrefix = `Required parent ${parent.upstreamAssetId}: `;
      const upstream = resolvedParent(parent.upstreamAssetId);
      if (upstream && isUngradedTokenizedFundCard(upstream)) continue;
      const matches = upstream?.scoreTrace.boundedUncertaintyAttribution.items.some(
        (candidate) =>
          candidate.code === item.code &&
          sameCausePath(response, upstream, candidate.path, card, item.path.slice(pathPrefix.length)) &&
          candidate.message === item.message.slice(messagePrefix.length) &&
          candidate.responsibility === item.responsibility &&
          candidate.cause === item.cause &&
          sameCauseGapRefs(response, upstream, candidate.causeGapRefs, card, item.causeGapRefs),
      );
      if (!matches) {
        issues.push({
          cardId: card.id,
          message: `Parent bounded attribution does not reconcile to ${parent.upstreamAssetId}`,
        });
      }
    }
  }
  return issues;
}

function sameCausePath(response: V9PublicCauseGapContext, a: AttributionCard, pathA: string, b: AttributionCard, pathB: string): boolean {
  const suffixA = readV9PublicCausePathReference(pathA), suffixB = readV9PublicCausePathReference(pathB);
  if (!suffixA || !suffixB) return pathA === pathB;
  return suffixA.basePath === suffixB.basePath &&
    sameCauseGapRef(response, a, suffixA.ref, b, suffixB.ref);
}
function sameCauseGapRefs(response: V9PublicCauseGapContext, a: AttributionCard, refsA: readonly number[], b: AttributionCard, refsB: readonly number[]): boolean {
  if (refsA.length !== refsB.length) return false;
  try {
    for (let i = 0; i < refsA.length; i++) {
      const id = resolveCauseGapId(response, a, refsA[i]!);
      let found = false;
      for (const ref of refsB) if (resolveCauseGapId(response, b, ref) === id) { found = true; break; }
      if (!found) return false;
    }
    return true;
  } catch { return false; } // Invalid refs are reported by the card schema.
}
function sameCauseGapRef(response: V9PublicCauseGapContext, a: AttributionCard, refA: number, b: AttributionCard, refB: number): boolean {
  try { return resolveCauseGapId(response, a, refA) === resolveCauseGapId(response, b, refB); }
  catch { return false; }
}
