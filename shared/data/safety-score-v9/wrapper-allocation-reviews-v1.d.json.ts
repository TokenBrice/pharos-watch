import type { SafetyScoreV9WrapperAllocationReview } from "../../types/safety-score-v9-allocation";
import type { SafetyScoreV9WrapperLocalReview } from "../../types/safety-score-v9-wrapper-local-review";

interface WrapperAllocationReviewsAsset {
  schemaVersion: 1;
  reviews: SafetyScoreV9WrapperAllocationReview[];
  localReviews: SafetyScoreV9WrapperLocalReview[];
}

declare const wrapperAllocationReviewsAsset: WrapperAllocationReviewsAsset;
export default wrapperAllocationReviewsAsset;
