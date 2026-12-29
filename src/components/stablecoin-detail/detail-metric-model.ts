import type { PillarStripTone } from "@/lib/pillar-evidence-strips";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";

/** Restrained score-pill tint, as on the Control strip: neutral unless the input is the problem. Never green. */
export const SCORE_PILL_TONE_CLASS: Record<PillarStripTone, string> = {
  neutral: SEVERITY_TONE_CLASS.neutral.pill,
  warn: SEVERITY_TONE_CLASS.caution.pill,
  critical: SEVERITY_TONE_CLASS.danger.pill,
};

/**
 * Collateral coverage band of a ratio in percent, on the collateralization
 * chip's cutoffs: within ±0.5 pp of par reads as par.
 */
export type CollateralCoverageTone = "over" | "par" | "under";

export function getCollateralCoverageTone(valuePct: number): CollateralCoverageTone {
  if (valuePct >= 100.5) return "over";
  if (valuePct >= 99.5) return "par";
  return "under";
}

export interface ThresholdGaugeMarker {
  /** Marker position in percent (110 = 110 %). */
  pct: number;
  /** Short name drawn before the figure ("MCR", "Shutdown"). */
  label: string;
}
