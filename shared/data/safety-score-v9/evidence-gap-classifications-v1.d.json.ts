import type { V9EvidenceCauseScope } from "../../types/safety-score-v9-causes";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type AuthoredEvidenceGapEntry = {
  id: string;
  assetId: string;
  cause: "B" | "C";
  scope: V9EvidenceCauseScope;
  reviewedAt: string;
  reviewer: string;
  assertion: "required-data-public" | "researched-nondisclosure";
  rationale?: string;
  sourcesRefs?: string[];
  searchedSurfacesRefs?: string[];
};

type ReferenceObservationEntry = {
  id: string;
  value: JsonValue;
};

interface EvidenceGapClassificationsAsset {
  schemaVersion: 1;
  entries: AuthoredEvidenceGapEntry[];
  sourceObservations: ReferenceObservationEntry[];
  searchedSurfaceObservations: ReferenceObservationEntry[];
}

declare const evidenceGapClassificationsAsset: EvidenceGapClassificationsAsset;
export default evidenceGapClassificationsAsset;
