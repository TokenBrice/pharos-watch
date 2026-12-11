import type { ReportCardGradeRange } from "../../types/report-card-grade";

/**
 * Light-theme WCAG-AA text hex tones per grade range (matching the Tailwind
 * `text-*-700` / zinc-600 tokens in `REPORT_CARD_GRADE_COLORS`), kept outside
 * `grades.ts` so non-OG SVG renderers do not invalidate immutable OG hashes.
 */
export const GRADE_ON_LIGHT_HEX: Readonly<Record<ReportCardGradeRange, string>> = {
  A: "#047857",
  B: "#1d4ed8",
  C: "#b45309",
  D: "#c2410c",
  F: "#b91c1c",
  NR: "#52525b",
};
