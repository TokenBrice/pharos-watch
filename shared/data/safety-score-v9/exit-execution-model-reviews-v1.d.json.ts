import type { ExitExecutionModelReview } from "../../types/exit-route";

type ProducerWithExternalShareToken = Extract<
  ExitExecutionModelReview["producer"],
  { externalShareToken?: { primaryRedemptionRouteId?: string } }
>;

type ExitExecutionModelReviewEntry = Omit<ExitExecutionModelReview, "producer"> & {
  producer: ExitExecutionModelReview["producer"] & {
    externalShareToken?: ProducerWithExternalShareToken["externalShareToken"];
  };
};

interface ExitExecutionModelReviewsAsset {
  schemaVersion: 1;
  reviews: ExitExecutionModelReviewEntry[];
}

declare const exitExecutionModelReviewsAsset: ExitExecutionModelReviewsAsset;
export default exitExecutionModelReviewsAsset;
