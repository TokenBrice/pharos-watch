import type { SafetyGrade } from "../types/report-card-grade";

/**
 * Schema-free display copy of the published Safety Score grade floors and
 * pillar weights, for client copy that must not load the policy asset or its
 * Zod schema. The policy asset stays the authority and scoring never reads
 * this module: `report-card-core.test.ts` fails when the values differ, and
 * the `definitions-light` architecture boundary keeps the import graph light.
 */
export const SAFETY_SCORE_GRADE_FLOORS = [
  { grade: "A+", min: 87 },
  { grade: "A", min: 83 },
  { grade: "A-", min: 80 },
  { grade: "B+", min: 75 },
  { grade: "B", min: 70 },
  { grade: "B-", min: 65 },
  { grade: "C+", min: 60 },
  { grade: "C", min: 55 },
  { grade: "C-", min: 50 },
  { grade: "D", min: 40 },
  { grade: "F", min: 0 },
] as const satisfies readonly { grade: SafetyGrade; min: number }[];

export const SAFETY_SCORE_PILLAR_WEIGHTS = { backing: 0.4, exit: 0.35, control: 0.25 } as const;
