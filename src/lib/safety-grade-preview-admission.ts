import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { SAFETY_GRADE_VALUES, type SafetyGrade } from "@shared/types/report-card-grade";
import { scoreToGrade } from "@shared/types/safety-score-v9-grade";
import { z } from "zod";

/** Published qualifiers of a dated letter; absent when the letter carries none. */
export interface SafetyGradeQualifiers {
  provisional?: true;
  /** Recorded raw score band when the published letter is held; never re-derived. */
  gradeHoldRawGrade?: SafetyGrade;
}

export interface SafetyScoresPreviewRow {
  id: string;
  name: string;
  symbol: string;
  href: string;
  grade: SafetyGrade;
  score: number;
  provisional: boolean;
  /** Recorded raw score band when the published letter is held; never re-derived. */
  gradeHoldRawGrade: SafetyGrade | null;
}

export interface SafetyScoresPreviewCompleteness {
  expectedCount: number;
  ratedCount: number;
  notRatedCount: number;
  pipelineGapCount: number;
}

export type SafetyScoresPreviewRegistryIdentity = Pick<StablecoinMeta, "id" | "name" | "symbol">;

/**
 * v1 is the pre-open-evidence projection still present in retained dated
 * artifacts and pre-cutover mirrors; v2 adds the open-question counts and
 * optional peg-score unavailable reason, which this scores-only preview never
 * reads, so they stay opaque here. Any other version is unrecognized: the page
 * serves its neutral skeleton and the build wrapper warns with the reason
 * instead of quietly dropping the preview.
 */
export const SAFETY_SCORES_PREVIEW_PROJECTION_VERSIONS = [1, 2] as const;
export const SAFETY_SCORES_PREVIEW_MAX_ROWS = 50;

export function isSafetyGrade(value: unknown): value is SafetyGrade {
  return typeof value === "string" && (SAFETY_GRADE_VALUES as readonly string[]).includes(value);
}

export const SafetyDisplaySchema = z
  .object({
    gradeHold: z
      .object({
        rawGrade: z.string(),
        heldFromGenerationId: z.string().min(1),
      })
      .strict()
      .optional(),
    provisional: z.unknown().optional(),
  })
  .passthrough()
  .nullable()
  .optional();

const SafetyScoresPreviewRowSchema = z
  .object({
    stablecoinId: z.string().min(1),
    safetyScore: z.number().finite().nullable().optional(),
    safetyGrade: z.string().nullable().optional(),
    ratingStatus: z.enum(["rated", "not-rated", "pipeline-gap"]).nullable().optional(),
    safetyDisplay: SafetyDisplaySchema,
  })
  .passthrough();

/**
 * The one reader of a dataset row's `safetyDisplay`. A qualifier that cannot
 * be read is refused by name, so no caller prints the letter as unqualified.
 */
export function parseSafetyDisplay(
  safetyDisplay: unknown,
  score: number | null,
  grade: SafetyGrade,
): { qualifiers: SafetyGradeQualifiers } | { refusal: "invalid-provisional-label" | "invalid-grade-hold" } {
  const display = SafetyDisplaySchema.safeParse(safetyDisplay);
  if (!display.success) return { refusal: "invalid-grade-hold" };
  const { provisional, gradeHold } = display.data ?? {};
  if (provisional !== undefined && provisional !== true) return { refusal: "invalid-provisional-label" };
  const rawGrade = gradeHold?.rawGrade;
  if (rawGrade !== undefined
    && (!isSafetyGrade(rawGrade) || score === null || rawGrade !== scoreToGrade(score) || rawGrade === grade)) {
    return { refusal: "invalid-grade-hold" };
  }
  return {
    qualifiers: {
      ...(provisional === true ? { provisional } : {}),
      ...(rawGrade === undefined ? {} : { gradeHoldRawGrade: rawGrade }),
    },
  };
}

/** Row admission shared by the dated page preview and its exported-HTML check. */
export function admitSafetyScoresPreviewRows(
  rows: readonly unknown[],
  registry: readonly SafetyScoresPreviewRegistryIdentity[],
  completeness: Pick<SafetyScoresPreviewCompleteness, "ratedCount" | "notRatedCount" | "pipelineGapCount"> | undefined,
): { rows: SafetyScoresPreviewRow[]; omitted: Array<{ id: string; reason: string }>; unavailableReason?: string } {
  const registryById = new Map(registry.map((coin) => [coin.id, coin]));
  const omitted: Array<{ id: string; reason: string }> = [];
  const eligible: SafetyScoresPreviewRow[] = [];
  const seenIds = new Set<string>();
  let ratedCount = 0;
  let notRatedCount = 0;
  let pipelineGapCount = 0;

  for (const rawRow of rows) {
    const row = SafetyScoresPreviewRowSchema.safeParse(rawRow);
    if (!row.success) continue;
    const { stablecoinId, ratingStatus } = row.data;
    if (seenIds.has(stablecoinId)) {
      // One row per asset is a publication invariant; do not publish a
      // partially reconciled census.
      return { rows: [], omitted: [], unavailableReason: `duplicate-dataset-row:${stablecoinId}` };
    }
    seenIds.add(stablecoinId);
    if (ratingStatus === null || ratingStatus === undefined) continue;
    if (ratingStatus === "not-rated") {
      if (row.data.safetyScore !== null || row.data.safetyGrade !== "NR") {
        return { rows: [], omitted, unavailableReason: `invalid-not-rated-row:${stablecoinId}` };
      }
      notRatedCount += 1;
      continue;
    }
    if (ratingStatus === "pipeline-gap") {
      if (row.data.safetyScore !== null || row.data.safetyGrade !== null) {
        return { rows: [], omitted, unavailableReason: `invalid-pipeline-gap-row:${stablecoinId}` };
      }
      pipelineGapCount += 1;
      continue;
    }
    ratedCount += 1;
    if (isTokenizedFundId(stablecoinId)) {
      omitted.push({ id: stablecoinId, reason: "tokenized-fund-not-graded" });
      continue;
    }
    const score = row.data.safetyScore;
    const grade = row.data.safetyGrade;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100) {
      omitted.push({ id: stablecoinId, reason: "invalid-rated-score" });
      continue;
    }
    if (!isSafetyGrade(grade)) {
      omitted.push({ id: stablecoinId, reason: "invalid-rated-grade" });
      continue;
    }
    const display = parseSafetyDisplay(row.data.safetyDisplay, score, grade);
    if ("refusal" in display) {
      omitted.push({ id: stablecoinId, reason: display.refusal });
      continue;
    }
    const { provisional = false, gradeHoldRawGrade = null } = display.qualifiers;
    if (gradeHoldRawGrade === null && grade !== scoreToGrade(score)) {
      omitted.push({ id: stablecoinId, reason: "score-grade-mismatch" });
      continue;
    }
    const identity = registryById.get(stablecoinId);
    if (!identity) {
      omitted.push({ id: stablecoinId, reason: "not-active-in-registry" });
      continue;
    }
    eligible.push({
      id: stablecoinId,
      name: identity.name,
      symbol: identity.symbol,
      href: buildStablecoinUrl(stablecoinId),
      grade,
      score,
      provisional,
      gradeHoldRawGrade,
    });
  }

  if (
    ratedCount !== completeness?.ratedCount
    || notRatedCount !== completeness?.notRatedCount
    || pipelineGapCount !== completeness?.pipelineGapCount
  ) {
    return { rows: [], omitted, unavailableReason: "completeness-mismatch" };
  }
  if (eligible.length === 0) return { rows: [], omitted, unavailableReason: "no-eligible-rated-rows" };

  eligible.sort((left, right) => right.score - left.score
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { rows: eligible, omitted };
}
