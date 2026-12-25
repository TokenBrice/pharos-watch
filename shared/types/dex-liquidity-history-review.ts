import { z } from "zod";
import type { DexLiquidityHistoryPointSchema as BaseDexLiquidityHistoryPointSchema } from "./dex-liquidity";

/**
 * Runtime leaf: imports `./dex-liquidity` as a type only. The browser loads that module lazily and
 * passes its base schema in, so webpack does not copy the exit-route registry into a second chunk.
 */
export const DexLiquidityHistoryUnavailableReasonSchema = z.enum([
  "invalid-coverage-evidence",
  "reviewed-valuation-fault",
]);
export type DexLiquidityHistoryUnavailableReason = z.infer<typeof DexLiquidityHistoryUnavailableReasonSchema>;

export const ReviewedDexHistoryDispositionActionSchema = z.enum(["quarantine", "annotate"]);
export type ReviewedDexHistoryDispositionAction = z.infer<typeof ReviewedDexHistoryDispositionActionSchema>;

export const ReviewedDexHistoryDispositionCauseSchema = z.enum([
  "valuation-fault",
  "synthetic-source",
  "collection-gap",
]);
export type ReviewedDexHistoryDispositionCause = z.infer<typeof ReviewedDexHistoryDispositionCauseSchema>;

export const ReviewedDexHistoryDispositionPublicSchema = z.object({
  disposition: ReviewedDexHistoryDispositionActionSchema,
  cause: ReviewedDexHistoryDispositionCauseSchema,
  reason: z.string().min(1),
});
export type ReviewedDexHistoryDispositionPublic = z.infer<typeof ReviewedDexHistoryDispositionPublicSchema>;

export type DexLiquidityHistoryReviewedDisposition = ReviewedDexHistoryDispositionPublic;

export function buildDexLiquidityHistoryResponseSchema(base: typeof BaseDexLiquidityHistoryPointSchema) {
  return z.array(
    base.extend({
      unavailableReason: DexLiquidityHistoryUnavailableReasonSchema.nullable().optional(),
      reviewedDisposition: ReviewedDexHistoryDispositionPublicSchema.optional(),
    }),
  );
}
export type DexLiquidityHistoryPoint = z.infer<ReturnType<typeof buildDexLiquidityHistoryResponseSchema>>[number];
