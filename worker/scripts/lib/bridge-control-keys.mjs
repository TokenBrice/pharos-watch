import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import { adaptBridgeReview } from "../../src/lib/safety-score-v9/extension-bridge";

// The declaration file keeps Worker-only types out of the DOM-typed scripts program.
export function compileBridgeControlKeys(meta, incidents, clockSec) {
  const builder = new ReviewEvidenceBuilder(meta.id, clockSec);
  const { controls } = adaptBridgeReview(meta, null, 0, builder, clockSec, undefined, [], incidents);
  return new Set(controls.map((control) => control.controlKey));
}
