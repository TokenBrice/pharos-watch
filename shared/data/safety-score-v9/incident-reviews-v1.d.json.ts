import type {
  V9AuthoredNegativeIncidentReviewScope,
  V9IncidentReviewRetirement,
  V9IssuerSurfaceIncidentReviewScope,
  V9NegativeIncidentReviewScope,
  V9ProviderIncidentDisclosure,
  V9ProviderIncidentReviewScope,
  V9ReviewedIncident,
} from "../../types/safety-score-v9-incidents";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type AuthoredNegativeIncidentReview = {
  reviewId: string;
  assetId?: string;
  scope:
    | V9NegativeIncidentReviewScope
    | V9AuthoredNegativeIncidentReviewScope
    | V9IssuerSurfaceIncidentReviewScope
    | V9ProviderIncidentReviewScope;
  reviewedAt: string;
  reviewer: string;
  windowStartSec: number;
  windowEndSec: number;
  conclusion: "no-known-incident";
  retired?: V9IncidentReviewRetirement;
  providerIncidents?: V9ProviderIncidentDisclosure[];
  sourcesRefs?: string[];
  searchedSurfacesRefs?: string[];
  sources?: Array<{
    label: string;
    url: string;
    observedAt: string;
    location: string;
    excerpt: string;
  }>;
  searchedSurfaces?: Array<{
    kind: string;
    url: string;
    finding: string;
  }>;
};

type ReferenceObservationEntry = {
  id: string;
  value: JsonValue;
};

interface IncidentReviewsAsset {
  schemaVersion: 1;
  incidents: V9ReviewedIncident[];
  negativeReviews: AuthoredNegativeIncidentReview[];
  sourceObservations: ReferenceObservationEntry[];
  searchedSurfaceObservations: ReferenceObservationEntry[];
}

declare const incidentReviewsAsset: IncidentReviewsAsset;
export default incidentReviewsAsset;
