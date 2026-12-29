import type {
  V9AuthoredNegativeIncidentReviewScope,
  V9IncidentReviewRetirement,
  V9IssuerSurfaceIncidentReviewScope,
  V9NegativeIncidentReviewScope,
  V9ProviderIncidentDisclosure,
  V9ProviderIncidentReviewScope,
  V9ReviewedIncident,
} from "../../types/safety-score-v9-incidents";

type IncidentRuntimeNegativeReview = {
  reviewId: string;
  assetId: string;
  scope:
    | V9NegativeIncidentReviewScope
    | V9AuthoredNegativeIncidentReviewScope
    | V9IssuerSurfaceIncidentReviewScope
    | V9ProviderIncidentReviewScope;
  retired?: V9IncidentReviewRetirement;
  providerIncidents?: V9ProviderIncidentDisclosure[];
  reviewedAt: string;
  windowStartSec: number;
  windowEndSec: number;
  sources: [string, string | null][];
};

interface IncidentRuntimeAsset {
  schemaVersion: 1;
  digest: string;
  incidents: V9ReviewedIncident[];
  negativeReviews: IncidentRuntimeNegativeReview[];
}

declare const incidentRuntimeAsset: IncidentRuntimeAsset;
export default incidentRuntimeAsset;
