import rawLedger from "@shared/data/yield/review-ledger.json";
import { sha256Hex } from "@shared/lib/sha256";
import { parseReviewLedger } from "@shared/types/review-ledgers";
import type { CoverageAuditOperatorQueue, CoverageAuditQueueItem } from "./detectors";

function normalizeText(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized ? normalized : null;
}

function canonicalStringSet(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map(normalizeText).filter((value): value is string => value != null))].sort();
}

function tvlBand(value: number | undefined): string | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (value < 5_000_000) return "lt-5m";
  if (value < 10_000_000) return "5m-10m";
  if (value < 50_000_000) return "10m-50m";
  if (value < 100_000_000) return "50m-100m";
  if (value < 500_000_000) return "100m-500m";
  return "gte-500m";
}

function apyBand(value: number | undefined): string | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (value < 0) return "negative";
  if (value < 5) return "0-5";
  if (value < 10) return "5-10";
  if (value < 25) return "10-25";
  return "gte-25";
}

/**
 * Hash only decision-relevant evidence. Volatile exact APY/TVL values are
 * bucketed so routine market noise does not re-open a reviewed queue item.
 */
export function buildYieldCoverageEvidenceFingerprint(
  item: CoverageAuditQueueItem,
): string {
  const promotion = item.promotionMetadata;
  return sha256Hex(JSON.stringify({
    version: 1,
    id: normalizeText(item.id),
    kind: item.kind,
    actionHint: item.actionHint,
    stablecoinIds: canonicalStringSet(item.stablecoinIds),
    project: normalizeText(item.project),
    pool: normalizeText(item.pool),
    symbol: normalizeText(item.symbol),
    chain: normalizeText(item.chain),
    tvlBand: tvlBand(item.tvlUsd),
    apyBand: apyBand(item.apy),
    poolCount: Number.isInteger(item.poolCount) ? item.poolCount : null,
    totalTvlBand: tvlBand(item.totalTvlUsd),
    recommendedTier: item.recommendedTier ?? null,
    protocolCategory: normalizeText(item.protocolCategory),
    examplePools: canonicalStringSet(item.examplePools),
    reasonCodes: canonicalStringSet(item.reasonCodes),
    sourceKey: normalizeText(item.sourceKey),
    reviewedAt: item.reviewedAt ?? null,
    reviewConfidence: normalizeText(item.reviewConfidence),
    promotion: promotion
      ? {
          sourceQueue: promotion.sourceQueue,
          sourceQueueField: promotion.sourceQueueField,
          minPoolTvlBand: tvlBand(promotion.minPoolTvlUsd),
          queueQualifiedPoolCount: promotion.queueQualifiedPoolCount,
          categoryGate: canonicalStringSet(promotion.categoryGate),
          passedCategoryGate: promotion.passedCategoryGate,
          existingAllowlistMember: promotion.existingAllowlistMember,
        }
      : null,
  }));
}

export function applyYieldReviewLedger(queue: CoverageAuditOperatorQueue, nowMs: number, publishedItemLimit: number) {
  const { entries } = parseReviewLedger(rawLedger, "yield");
  const summary = {
    candidateItemCount: queue.headlineGaps.length + queue.recommendationCandidates.length,
    suppressedItemCount: 0,
    visibleItemCount: 0,
    visibleHeadlineGapCount: 0,
    visibleRecommendationCandidateCount: 0,
    publishedItemCount: 0,
    truncatedItemCount: 0,
    visibleByKind: {} as Record<string, number>,
    noDispositionCount: 0,
    evidenceChangedCount: 0,
    reviewDueCount: 0,
    expiredCount: 0,
  };

  const filterVisible = (items: CoverageAuditQueueItem[]) => items.filter((item) => {
    const entry = entries[item.id];
    if (!entry?.evidenceFingerprint || !entry.nextReviewAt || Date.parse(entry.decidedAt) > nowMs) {
      summary.noDispositionCount += 1;
      return true;
    }
    // The fingerprint includes the item kind as well as its stable id.
    if (entry.evidenceFingerprint !== buildYieldCoverageEvidenceFingerprint(item)) {
      summary.evidenceChangedCount += 1;
      return true;
    }
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs) {
      summary.expiredCount += 1;
      return true;
    }
    if (Date.parse(entry.nextReviewAt) <= nowMs) {
      summary.reviewDueCount += 1;
      return true;
    }
    summary.suppressedItemCount += 1;
    return false;
  });

  const visibleHeadlineGaps = filterVisible(queue.headlineGaps);
  const visibleRecommendationCandidates = filterVisible(queue.recommendationCandidates);
  summary.visibleItemCount = visibleHeadlineGaps.length + visibleRecommendationCandidates.length;
  summary.visibleHeadlineGapCount = visibleHeadlineGaps.length;
  summary.visibleRecommendationCandidateCount = visibleRecommendationCandidates.length;
  for (const item of [...visibleHeadlineGaps, ...visibleRecommendationCandidates]) {
    summary.visibleByKind[item.kind] = (summary.visibleByKind[item.kind] ?? 0) + 1;
  }
  const publish = (items: CoverageAuditQueueItem[]) => items.slice(0, publishedItemLimit).map((item) => ({
    ...item, evidenceFingerprint: buildYieldCoverageEvidenceFingerprint(item),
  }));
  const headlineGaps = publish(visibleHeadlineGaps);
  const recommendationCandidates = publish(visibleRecommendationCandidates);
  summary.publishedItemCount = headlineGaps.length + recommendationCandidates.length;
  summary.truncatedItemCount = summary.visibleItemCount - summary.publishedItemCount;

  return {
    queue: {
      ...queue,
      persistence: "durable" as const,
      suppressedItemCount: summary.suppressedItemCount,
      headlineGaps,
      recommendationCandidates,
    },
    summary,
  };
}
