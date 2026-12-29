import type { ChartAnnotation } from "@shared/types/chart-annotation";
import annotations from "./curated-annotations.generated.json";

/** Validated, timestamped and stripped of editorial notes at build time. */
export const CURATED_ANNOTATIONS: Record<string, readonly ChartAnnotation[]> = annotations;

const EMPTY: readonly ChartAnnotation[] = [];

export function getCuratedAnnotations(stablecoinId: string): readonly ChartAnnotation[] {
  if (!Object.prototype.hasOwnProperty.call(CURATED_ANNOTATIONS, stablecoinId)) {
    return EMPTY;
  }

  return CURATED_ANNOTATIONS[stablecoinId] ?? EMPTY;
}
