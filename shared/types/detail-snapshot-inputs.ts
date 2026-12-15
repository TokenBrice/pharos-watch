import { z } from "zod";
import { StablecoinLiveSummarySchema } from "./stablecoin-live-summary";
import { SupplyHistoryResponseSchema } from "./supply";
// Wire-contract batch bounds; producers and consumers import this same authority.
export const DETAIL_SNAPSHOT_INPUT_BATCH_SIZE = 20;
export const DETAIL_SNAPSHOT_INPUT_LEGACY_BATCH_SIZE = 10;
export const DETAIL_SNAPSHOT_INPUT_MAX_BATCH_SIZE = 20;

const SourceClockSchema = z.number().finite().nonnegative().nullable();
const SourcesSchema = z.object({
  detailCacheUpdatedAt: SourceClockSchema,
  publicationUpdatedAt: SourceClockSchema,
  supplySnapshotUpdatedAt: SourceClockSchema,
  supplySnapshotDate: SourceClockSchema,
});
const FreshnessSchema = z.object({
  status: z.enum(["fresh", "stale"]),
  maxAgeSec: z.number().finite().positive(),
});
const HistoryOnlyFreshnessSchema = z.discriminatedUnion("status", [
  FreshnessSchema,
  z.object({
    status: z.literal("unknown"),
    reason: z.string().min(1),
    maxAgeSec: z.number().finite().positive(),
  }),
]);
const DetailSnapshotInputEntrySchema = z.discriminatedUnion("status", [
  z.object({
    id: z.string().min(1),
    status: z.literal("available"),
    liveSummary: StablecoinLiveSummarySchema,
    supplyHistory: SupplyHistoryResponseSchema,
    // Lane clocks are milliseconds, exactly as in generated snapshot envelopes.
    updatedAt: z.object({ liveSummary: z.number().finite().nonnegative(), supplyHistory: z.number().finite().nonnegative() }),
    freshness: z.object({ liveSummary: FreshnessSchema, supplyHistory: FreshnessSchema }),
    // Raw cache/publication clocks are seconds; provenance does not imply freshness.
    sources: SourcesSchema,
  }),
  z.object({
    id: z.string().min(1),
    status: z.literal("history-only"),
    reason: z.literal("detail-cache-missing"),
    supplyHistory: SupplyHistoryResponseSchema,
    updatedAt: z.object({ supplyHistory: z.number().finite().nonnegative().optional() }),
    freshness: z.object({ supplyHistory: HistoryOnlyFreshnessSchema }),
    sources: SourcesSchema,
  }).refine(({ supplyHistory, updatedAt, freshness }) => {
    // Unknown freshness is exactly a clockless lane, and only an empty lane may be clockless.
    const unknown = freshness.supplyHistory.status === "unknown";
    return (updatedAt.supplyHistory === undefined) === unknown && (!unknown || supplyHistory.length === 0);
  }, { message: "History-only supply clock must be absent exactly when freshness is unknown, which requires empty history" }),
  z.object({
    id: z.string().min(1),
    status: z.literal("unavailable"),
    reason: z.enum(["unknown-id", "detail-cache-missing", "detail-cache-invalid-clock", "detail-cache-too-old", "publication-unavailable", "supply-marker-missing", "source-clock-unavailable", "invalid-cache-input", "entry-too-large", "cache-read-failed"]),
    sources: SourcesSchema,
    // An invalid optional lane must fall back like an older Worker that omitted it.
    history: z.object({
      data: SupplyHistoryResponseSchema.nonempty(),
      updatedAt: z.number().finite().positive(), // Independent producer clock in milliseconds.
      freshness: FreshnessSchema,
    }).optional().catch(undefined),
  }),
]);
export type DetailSnapshotInputEntry = z.infer<typeof DetailSnapshotInputEntrySchema>;
export const DetailSnapshotInputsResponseSchema = z.object({
  version: z.literal(1),
  entries: z.array(DetailSnapshotInputEntrySchema).min(1).max(DETAIL_SNAPSHOT_INPUT_MAX_BATCH_SIZE),
});
