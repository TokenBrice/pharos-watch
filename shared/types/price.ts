import { z } from "zod";
import { CanonicalTextSchema, UnixSecondsSchema } from "./safety-schema-primitives";

export const PRICE_PROBE_MAX_AGE_SEC = 5 * 60;
export const CHAINLINK_MARKET_MAX_FUTURE_SKEW_SEC = 30;
const checkClock = UnixSecondsSchema.positive();
const checkFields = {
  priceUsd: z.number().finite().positive(),
  checkedAt: checkClock,
  observedAt: checkClock,
  freshnessBudgetSec: z.number().int().positive(),
  agrees: z.boolean(),
};

/** Historical comparison evidence. The budget applies at checkedAt, never at request time. */
export const PriceCheckSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("dex-execution"),
    source: z.enum(["uniswap-v3-dex", "uniswap-v4-dex", "pancakeswap-dex", "aerodrome-dex", "aero-dex"]),
    ...checkFields,
    poolKey: z.string().regex(/^[a-z0-9][a-z0-9-]*:0x(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    feeTierPips: z.number().int().min(0).max(999_999).optional(),
    blockNumber: z.number().int().positive(),
    blockHash: z.string().regex(/^0x[a-f0-9]{64}$/),
    blockTimestamp: checkClock,
    quoteAssetId: z.enum(["usdc-circle", "usdt-tether"]),
    quoteSource: z.enum(["bitstamp", "coinbase", "kraken"]),
    quoteObservedAt: checkClock,
    generationId: CanonicalTextSchema,
  }),
  z.strictObject({
    kind: z.literal("jupiter"),
    source: z.literal("jupiter"),
    mint: CanonicalTextSchema,
    ...checkFields,
    blockId: z.number().int().positive(),
    liquidityUsd: z.number().finite().positive(),
  }),
  z.strictObject({
    kind: z.literal("chainlink-heartbeat"),
    source: z.literal("chainlink-market"),
    chain: CanonicalTextSchema,
    proxyAddress: z.string().regex(/^0x[a-f0-9]{40}$/),
    heartbeatSec: z.number().int().positive(),
    deviationBps: z.number().finite().positive(),
    ...checkFields,
  }),
]).refine((check) =>
  check.observedAt <= check.checkedAt + (check.kind === "chainlink-heartbeat" ? CHAINLINK_MARKET_MAX_FUTURE_SKEW_SEC : 0) &&
  check.checkedAt - check.observedAt <= check.freshnessBudgetSec &&
  (check.kind !== "dex-execution" || (
    check.observedAt === Math.min(check.blockTimestamp, check.quoteObservedAt) &&
    Math.max(check.blockTimestamp, check.quoteObservedAt) <= check.checkedAt
  )), "Invalid price check clocks");
export type PriceCheck = z.output<typeof PriceCheckSchema>;
export const PriceChecksSchema = z.array(PriceCheckSchema).min(1).max(5).refine(
  (checks) => new Set(checks.map((check) => check.source)).size === checks.length,
  "Duplicate price check source",
);
/** A newer or malformed optional receipt cannot suppress the market data it accompanies. */
export const OptionalPriceChecksSchema = PriceChecksSchema.optional().catch(undefined);

/** Keep receipts attached only to the selected market quote on their own row. */
export function canCarryPriceChecks(row: {
  price?: number | null;
  priceSource?: string | null;
  priceConfidence?: PriceConfidence | null;
  priceObservedAt?: number | null;
  priceObservedAtMode?: PriceObservedAtMode | null;
  currentPeg?: { currentPriceUnavailable: boolean };
  frozen?: boolean;
  navToken?: boolean;
  priceDerivation?: PriceDerivation;
}): boolean {
  const sources = row.priceSource?.split("+") ?? [];
  return typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0 &&
    !row.frozen && !row.navToken && !row.currentPeg?.currentPriceUnavailable && !row.priceDerivation &&
    ((sources.length === 1 && row.priceConfidence === "single-source") ||
      (sources.length === 2 && sources[0] !== sources[1] && row.priceConfidence === "high")) &&
    row.priceObservedAtMode === "upstream" &&
    row.priceObservedAt != null && Number.isSafeInteger(row.priceObservedAt) && row.priceObservedAt > 0 &&
    sources.every(source => !!source.trim() && source !== "cached");
}

export const DETAIL_PROVIDER_VALUES = ["defillama", "coingecko", "commodity"] as const;
export const DetailProviderSchema = z.enum(DETAIL_PROVIDER_VALUES);

const PRICE_CONFIDENCE_VALUES = ["high", "single-source", "low", "fallback"] as const;
export type PriceConfidence = (typeof PRICE_CONFIDENCE_VALUES)[number];
const PRICE_PUBLICATION_REASON_VALUES = ["open-confirmed-depeg-continuity"] as const;
export type PricePublicationReason = (typeof PRICE_PUBLICATION_REASON_VALUES)[number];
export const PricePublicationReasonSchema = z.enum(PRICE_PUBLICATION_REASON_VALUES);
const PRICE_OBSERVED_AT_MODE_VALUES = ["upstream", "local_fetch", "unknown", "nominal_reference", "unsupported"] as const;
export type PriceObservedAtMode = (typeof PRICE_OBSERVED_AT_MODE_VALUES)[number];
const DEPEG_PRIMARY_TRUST_VALUES = ["authoritative", "confirm_required", "unusable"] as const;
export type DepegPrimaryTrust = (typeof DEPEG_PRIMARY_TRUST_VALUES)[number];

export const PriceConfidenceSchema = z.enum(PRICE_CONFIDENCE_VALUES);
// Preserve forward compatibility without mistaking a future mode for legacy observation evidence.
export const PriceObservedAtModeSchema = z.preprocess(
  (value) => typeof value === "string" && !(PRICE_OBSERVED_AT_MODE_VALUES as readonly string[]).includes(value)
    ? "unsupported"
    : value,
  z.enum(PRICE_OBSERVED_AT_MODE_VALUES),
);
/** FX reference admission vocabulary shared with worker price validation (`PriceReferenceType`). */
const PRICE_REFERENCE_TYPE_VALUES = ["fresh", "stale", "static", "none"] as const;
export type PriceReferenceType = (typeof PRICE_REFERENCE_TYPE_VALUES)[number];
export const NominalPriceReferenceSchema = z.object({
  price: z.number().finite().positive(),
  source: z.string(),
  mode: z.literal("nominal_reference"),
  /**
   * Non-USD par only: admission type of the FX reference that converted par to USD. Only `fresh` and
   * `static` references can produce par; USD par carries neither FX field.
   */
  fxReferenceType: z.enum(PRICE_REFERENCE_TYPE_VALUES).optional(),
  /** Non-USD par only: the FX reference's own per-peg source time (unix s); null when the reference has none. */
  fxObservedAt: z.number().int().positive().nullable().optional(),
});
export type NominalPriceReference = z.infer<typeof NominalPriceReferenceSchema>;
export const DepegPrimaryTrustSchema = z.enum(DEPEG_PRIMARY_TRUST_VALUES);

const PriceSourceConfidenceProfileObjectSchema = z
  .object({
    activeDexLanes: z.number().int().min(0),
    freshestDexLaneAgeSec: z.number().int().min(0).nullable(),
    aggregateLaneOnly: z.boolean(),
  })
  .strict();
export type PriceSourceConfidenceProfile = z.output<typeof PriceSourceConfidenceProfileObjectSchema>;
export const PriceSourceConfidenceProfileSchema: z.ZodType<PriceSourceConfidenceProfile> =
  PriceSourceConfidenceProfileObjectSchema;

export interface PegAssetBase {
  id: string;
  symbol: string;
  price?: number | null;
  priceSource?: string | null;
  priceConfidence?: PriceConfidence | null;
  pricePublicationReason?: PricePublicationReason;
  priceUpdatedAt?: number | null;
  priceObservedAt?: number | null;
  priceObservedAtMode?: PriceObservedAtMode | null;
  nominalPriceReference?: NominalPriceReference;
  priceSyncedAt?: number | null;
  consensusSources?: string[];
  agreeSources?: string[];
  priceSourceConfidenceProfile?: PriceSourceConfidenceProfile | null;
  pegType?: string;
  circulating?: Record<string, number>;
}

/**
 * Attribution for a price derived from a tracked parent quote (e.g. parent price × vault NAV).
 * Descriptive only: `priceSource`/`priceConfidence` remain the trust authority. `navMethod` names a
 * successful live vault read; a cached rate instead names its original `rateObservedAt`.
 */
export const PriceDerivationSchema = z.object({
  inheritedFrom: z.string().min(1),
  parentSource: z.string().nullable(),
  parentConfidence: PriceConfidenceSchema.nullable(),
  parentObservedAt: z.number().finite().nullable(),
  parentObservedAtMode: PriceObservedAtModeSchema.nullable(),
  parentReplaySafe: z.boolean(),
  navMethod: z.enum(["convertToAssets", "previewRedeem"]).optional(),
  cachedVaultRate: z.object({
    rate: z.number().finite().positive(),
    rateObservedAt: z.number().finite().positive(),
  }).optional(),
});
export type PriceDerivation = z.infer<typeof PriceDerivationSchema>;
