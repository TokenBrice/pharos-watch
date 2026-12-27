import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import { adaptBridgeReview } from "../../src/lib/safety-score-v9/extension-bridge";

const AUTHORED_CLOCK_KEYS = new Set(["reviewedAt", "observedAt"]);

function collectAuthoredDateSecs(value, out) {
  if (Array.isArray(value)) {
    for (const item of value) collectAuthoredDateSecs(item, out);
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (AUTHORED_CLOCK_KEYS.has(key) && typeof entry === "string" && /^\d{4}-\d{2}-\d{2}(?:$|[T ])/.test(entry)) {
        const ms = Date.parse(entry);
        if (Number.isFinite(ms)) out.push(Math.floor(ms / 1_000));
      } else if (entry && typeof entry === "object") {
        collectAuthoredDateSecs(entry, out);
      }
    }
  }
}

// Pin to the latest authored review/observation date (excluding expiry dates) so checks never drift with wall-clock time.
function authoredBridgeClock(meta, fallbackClockSec) {
  const dates = [];
  collectAuthoredDateSecs(meta?.bridgeRouteRisk, dates);
  return dates.length > 0 ? Math.max(...dates) : fallbackClockSec;
}

// The declaration file keeps Worker-only types out of the DOM-typed scripts program.
export function compileBridgeControlKeys(meta, incidents, clockSec) {
  const clock = authoredBridgeClock(meta, clockSec);
  const builder = new ReviewEvidenceBuilder(meta.id, clock);
  const { controls } = adaptBridgeReview(meta, null, 0, builder, clock, undefined, [], incidents);
  return new Set(controls.map((control) => control.controlKey));
}
