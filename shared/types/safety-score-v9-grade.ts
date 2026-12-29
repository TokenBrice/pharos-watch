import { V9_POLICY_CONTRACT } from "./v9-policy-contract";
import type { ReportCardGrade } from "./report-card-grade";
import type { V9Grade } from "./safety-score-v9";

/** Grade thresholds projected from the versioned V9 methodology policy asset. */
export const V9_GRADE_THRESHOLDS: readonly { grade: Exclude<V9Grade, "NR">; min: number }[] = Object.freeze(
  V9_POLICY_CONTRACT.gradeThresholds.map(({ grade, minScore }) => ({ grade, min: minScore })),
);

export const V9_PILLAR_WEIGHTS = Object.freeze({ ...V9_POLICY_CONTRACT.pillarWeights });

export function scoreToGrade(score: number | null): ReportCardGrade {
  if (score === null) return "NR";
  const clampedScore = !Number.isFinite(score)
    ? score !== score
      ? 0
      : score > 0
        ? 100
        : 0
    : Math.max(0, Math.min(100, score));
  return V9_GRADE_THRESHOLDS.find((threshold) => clampedScore >= threshold.min)?.grade ?? "F";
}
