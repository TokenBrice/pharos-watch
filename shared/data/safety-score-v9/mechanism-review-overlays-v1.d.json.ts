import type { SafetyScoreV9MechanismReviewOverlay } from "../../types/safety-score-v9-mechanism-overlays";

interface MechanismReviewOverlaysAsset {
  schemaVersion: 1;
  note: string;
  overlays: SafetyScoreV9MechanismReviewOverlay[];
}

declare const mechanismReviewOverlaysAsset: MechanismReviewOverlaysAsset;
export default mechanismReviewOverlaysAsset;
