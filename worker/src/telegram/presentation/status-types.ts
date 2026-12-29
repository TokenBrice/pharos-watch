import type { V9RatingStatus, V9CompactPartialEvidence } from "@shared/types/safety-score-v9-causes";
import type { YieldRanking } from "@shared/types/yield";

export interface StatusForCoin {
  stablecoinId: string;
  priceUsd: number | null;
  priceUpdatedAt: number | null;
  /** `null` when the stablecoins publication, the asset, or its current peg buckets are unavailable. */
  supplyUsd: number | null;
  /** Supply observation clock (asset `supplyObservedAt` bounded by the publication time). */
  supplyObservedAt: number | null;
  /** True only when `supplyObservedAt` is within the stablecoins endpoint budget. */
  supplyCurrent: boolean;
  dews: { band: string; score: number; computedAt: number } | null;
  safety: {
    grade: string | null;
    ratingStatus: V9RatingStatus;
    partialEvidence: V9CompactPartialEvidence | null;
    score: number | null;
    model: "v9";
    methodologyVersion: string;
    publicationGenerationId: string;
    publishedAt: number;
    /** Compatibility alias for status consumers that label the publication age. */
    recordedAt: number;
  } | null;
  safetyUnavailableReason?: string | null;
  liquidity: {
    score: number | null;
    totalTvlUsd: number;
    updatedAt: number;
    /** True only when `updatedAt` is within the DEWS DEX-liquidity budget. */
    current: boolean;
  } | null;
  liquidityUnavailableReason?: "invalid-coverage-evidence" | "unobserved-liquidity" | null;
  yield: {
    currentApy: number;
    apy30d: number;
    source: string;
    pharosYieldScore: number | null;
    pysUnavailableReason?: string | null;
    provenance: YieldRanking["provenance"];
    generationId: string | null;
  } | null;
  yieldUnavailableReason?: string | null;
  flow: { netFlowUsd: number; updatedAt: number; stale: boolean; assessedAt: number; freshBudgetSec: number } | null;
  depeg:
    | { status: "stable" }
    | {
        status: "active";
        direction: "above" | "below";
        peakDeviationBps: number;
        peerRelative?: true;
        peerOpening?: true;
        peakBasisUnavailable?: true;
        pegReference: number;
        startedAt: number;
      };
}
