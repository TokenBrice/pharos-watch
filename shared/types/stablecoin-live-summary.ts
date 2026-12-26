import { z } from "zod";
import { NominalPriceReferenceSchema, OptionalPriceChecksSchema, PriceConfidenceSchema, PriceObservedAtModeSchema, PricePublicationReasonSchema } from "./price";
import { PriceDerivationSchema } from "./price";
import { CurrentPegSchema } from "./current-peg";
import { SupplyChangeBaselinesSchema } from "./supply";

const StablecoinDetailPegBucketsSchema = z.record(z.string(), z.number().finite().nonnegative());

/** Native token-count checkpoints from one history series; unavailable is never zero. */
const NativeSupplyCheckpointsSchema = z.object({
  current: z.number().finite().nonnegative().nullable(),
  prevWeek: z.number().finite().nonnegative().nullable(),
  prevMonth: z.number().finite().nonnegative().nullable(),
});
export type NativeSupplyCheckpoints = z.infer<typeof NativeSupplyCheckpointsSchema>;

export const StablecoinLiveSummarySchema = z.object({
  price: z.number().nullable(),
  priceSource: z.string().nullable(),
  priceConfidence: PriceConfidenceSchema.nullable(),
  pricePublicationReason: PricePublicationReasonSchema.optional(),
  priceChecks: OptionalPriceChecksSchema,
  priceUpdatedAt: z.number().nullable(),
  priceObservedAt: z.number().nullable(),
  priceObservedAtMode: PriceObservedAtModeSchema.nullable().optional(),
  priceSyncedAt: z.number().nullable().optional(),
  nominalPriceReference: NominalPriceReferenceSchema.optional(),
  priceDerivation: PriceDerivationSchema.optional(),
  currentPeg: CurrentPegSchema.optional(),
  consensusSources: z.array(z.string()).optional(),
  agreeSources: z.array(z.string()).optional(),
  supplyObservedAt: z.number().nullable(),
  supplyRestored: z.boolean().optional(),
  /** Chains excluded (unavailable) from a partial-coverage current supply. */
  supplyExcludedChains: z.array(z.string()).min(1).optional(),
  historyUnavailableReason: z.string().min(1).optional().describe("Machine-readable reason code when historical supply series could not be loaded (for example, a failed D1 history read). Absent when history loaded normally."),
  circulating: StablecoinDetailPegBucketsSchema,
  circulatingPrevDay: StablecoinDetailPegBucketsSchema,
  circulatingPrevWeek: StablecoinDetailPegBucketsSchema,
  circulatingPrevMonth: StablecoinDetailPegBucketsSchema,
  supplyChangeBaselines: SupplyChangeBaselinesSchema.optional(),
  nativeSupply: NativeSupplyCheckpointsSchema,
});
export type StablecoinLiveSummary = z.infer<typeof StablecoinLiveSummarySchema>;
