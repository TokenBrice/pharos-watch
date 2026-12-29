import type { z } from "zod";
import type {
  CuratedNativeSingleRouteSupplyAttribution,
  ReviewedEconomicSupplyPlan,
  ReviewedProviderChainPartition,
  ReviewedProviderRowExclusionSchema,
} from "../../types/safety-score-v9-supply-attribution";

interface SupplyAttributionReviewsAsset {
  schemaVersion: 1;
  note: string;
  reviews: ReviewedEconomicSupplyPlan[];
  providerChainPartitionReviews: ReviewedProviderChainPartition[];
  providerRowExclusionReviews: z.output<typeof ReviewedProviderRowExclusionSchema>[];
  independentLiabilityAssetIds: string[];
  nativeSingleRouteReviews: CuratedNativeSingleRouteSupplyAttribution[];
}

declare const supplyAttributionReviewsAsset: SupplyAttributionReviewsAsset;
export default supplyAttributionReviewsAsset;
