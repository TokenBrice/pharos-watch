import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import { adaptBridgeReview } from "../../src/lib/safety-score-v9/extension-bridge";

function collectIsoDateSecs(value, out) {
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(value)) {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) out.push(Math.floor(ms / 1_000));
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectIsoDateSecs(item, out);
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectIsoDateSecs(entry, out);
  }
}

// Pin to the latest authored bridge-review date so static control-key checks never drift with wall-clock time.
function authoredBridgeClock(meta, fallbackClockSec) {
  const dates = [];
  collectIsoDateSecs(meta?.bridgeRouteRisk, dates);
  return dates.length > 0 ? Math.max(...dates) : fallbackClockSec;
}

// The declaration file keeps Worker-only types out of the DOM-typed scripts program.
export function compileBridgeControlKeys(meta, incidents, clockSec) {
  const clock = authoredBridgeClock(meta, clockSec);
  const builder = new ReviewEvidenceBuilder(meta.id, clock);
  const { controls } = adaptBridgeReview(meta, null, 0, builder, clock, undefined, [], incidents);
  return new Set(controls.map((control) => control.controlKey));
}
