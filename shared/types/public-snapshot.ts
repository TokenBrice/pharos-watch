import { z } from "zod";
import { StrictIsoDateSchema } from "./safety-schema-primitives";
import { SafetyScorePublicationIdentitySchema } from "./safety-score-publication";
import { ListingClassSchema } from "./stablecoin-taxonomy";

export const PUBLIC_SNAPSHOT_ENVELOPE_VERSION = 2 as const;

const UnknownRecordSchema = z.record(z.string(), z.unknown());

const PublicSnapshotStablecoinSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    symbol: z.string(),
    pegType: z.string(),
    pegMechanism: z.string(),
    listingClass: ListingClassSchema.nullable().optional(),
    price: z.number().finite().nullable(),
    circulating: z.record(z.string(), z.number().finite()),
    chains: z.array(z.string()),
    mechanismArchetype: z.string().nullable().optional(),
    pegReferenceId: z.string().nullable().optional(),
    jurisdiction: z
      .object({ country: z.string().nullable().optional() })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

const PublicSnapshotPsiSchema = z
  .object({
    computedAt: z.number().int().nonnegative(),
    score: z.number().finite(),
    band: z.string(),
    components: UnknownRecordSchema.nullable(),
    methodologyVersion: z.string(),
  })
  .passthrough();

const PublicSnapshotDewsRowSchema = z
  .object({
    stablecoinId: z.string().min(1),
    computedAt: z.number().int().nonnegative(),
    score: z.number().finite(),
    band: z.string(),
    signals: UnknownRecordSchema.nullable(),
  })
  .passthrough();

const PublicSnapshotLiquidityRowSchema = z
  .object({
    stablecoinId: z.string().min(1),
    totalTvlUsd: z.number().finite().nullable(),
    totalVolume24hUsd: z.number().finite().nullable(),
    poolCount: z.number().int().nonnegative().nullable(),
    liquidityScore: z.number().finite().nullable(),
    durabilityScore: z.number().finite().nullable(),
    coverageClass: z.string().nullable(),
    unavailableReason: z.literal("invalid-coverage-evidence").nullable().optional(),
    /** Liquidity methodology the row was scored under; absent on snapshots written before 2026-09-28. */
    methodologyVersion: z.string().nullable().optional(),
    updatedAt: z.number().int().nonnegative(),
  })
  .passthrough();

const PublicSnapshotEnvelopeFields = {
  snapshotDate: StrictIsoDateSchema,
  generatedAt: z.number().int().nonnegative(),
  methodologyVersions: z.record(z.string(), z.string()),
  safetyScoreIdentity: SafetyScorePublicationIdentitySchema,
  stablecoins: z.array(PublicSnapshotStablecoinSchema),
  fxFallbackRates: z.record(z.string(), z.number().finite()).nullable(),
  reportCards: UnknownRecordSchema,
  psi: PublicSnapshotPsiSchema,
  dews: z.array(PublicSnapshotDewsRowSchema),
  liquidity: z.array(PublicSnapshotLiquidityRowSchema),
};

/** Contract written by the current public-snapshot producer. */
export const PublicSnapshotEnvelopeV2Schema = z
  .object({
    version: z.literal(PUBLIC_SNAPSHOT_ENVELOPE_VERSION),
    ...PublicSnapshotEnvelopeFields,
  })
  .strict();
export type PublicSnapshotEnvelopeV2 = z.infer<typeof PublicSnapshotEnvelopeV2Schema>;

/**
 * Explicit compatibility contract for immutable rows written before envelope
 * versioning. Those rows had no `version` field, and the API historically
 * treated every envelope field as optional before applying route-level checks.
 */
export const LegacyPublicSnapshotEnvelopeV1Schema = z
  .object({
    version: z.undefined().optional(),
    snapshotDate: PublicSnapshotEnvelopeFields.snapshotDate.optional(),
    generatedAt: PublicSnapshotEnvelopeFields.generatedAt.optional(),
    methodologyVersions: PublicSnapshotEnvelopeFields.methodologyVersions.optional(),
    safetyScoreIdentity: z.unknown().optional(),
    stablecoins: z.array(z.object({ id: z.string().min(1) }).passthrough()).optional(),
    fxFallbackRates: PublicSnapshotEnvelopeFields.fxFallbackRates.optional(),
    reportCards: z.unknown().optional(),
    psi: z.unknown().optional(),
    dews: z.array(z.object({ stablecoinId: z.string().min(1) }).passthrough()).optional(),
    liquidity: z.array(z.object({ stablecoinId: z.string().min(1) }).passthrough()).optional(),
  })
  .passthrough();

/** Reader/parser contract for both current v2 envelopes and immutable v1 rows. */
export const PublicSnapshotEnvelopeSchema = z.union([
  PublicSnapshotEnvelopeV2Schema,
  LegacyPublicSnapshotEnvelopeV1Schema,
]);
export type PublicSnapshotEnvelope = z.infer<typeof PublicSnapshotEnvelopeSchema>;

const SnapshotIndexEntrySchema = z.object({
  snapshotDate: z.string(),
  methodologyVersions: z.record(z.string(), z.string()).nullable(),
  safetyScoreIdentity: SafetyScorePublicationIdentitySchema.nullable(),
  contentHash: z.string(),
  byteSize: z.number(),
  createdAt: z.number(),
});

export const SnapshotsIndexResponseSchema = z.object({
  snapshots: z.array(SnapshotIndexEntrySchema),
  pagination: z.object({
    limit: z.number(),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
});

export const SnapshotCoinScoreRowSchema = z
  .object({ stablecoinId: z.string() })
  .passthrough();

const NullableSnapshotCoinScoreRowSchema = SnapshotCoinScoreRowSchema.nullable();

export const SnapshotCoinResponseSchema = z.object({
  snapshotDate: z.string(),
  stablecoinId: z.string(),
  generatedAt: z.number(),
  methodologyVersions: z.record(z.string(), z.string()).nullable(),
  safetyScoreIdentity: SafetyScorePublicationIdentitySchema.nullable(),
  // The stored snapshot envelope guarantees the id; remaining stablecoin fields are versioned data.
  stablecoin: z.object({ id: z.string() }).passthrough(),
  scores: z.object({
    // `reportCard` serves either a strict V9 card or a legacy V8 map entry, and `psi` is the
    // envelope-level PSI object that legacy V1 rows never bound to a schema, so these two stay
    // JsonValue fields on purpose: a faithful schema would have to accept two mutually
    // incompatible historical shapes. Same deliberate debt as `snapshot-day` in the endpoint list.
    reportCard: z.unknown().nullable(),
    psi: z.unknown().nullable(),
    dews: NullableSnapshotCoinScoreRowSchema,
    liquidity: NullableSnapshotCoinScoreRowSchema,
  }),
});
