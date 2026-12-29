import type { SafetyScoreV9ReviewedTransferFact } from "../../types/safety-score-v9-transfer-overlays";

interface TransferReviewOverlaysAsset {
  schemaVersion: 1;
  note: string;
  reviews: SafetyScoreV9ReviewedTransferFact[];
}

declare const transferReviewOverlaysAsset: TransferReviewOverlaysAsset;
export default transferReviewOverlaysAsset;
