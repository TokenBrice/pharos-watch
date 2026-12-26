import { z } from "zod";
import { UnixSecondsSchema } from "./safety-schema-primitives";

/**
 * ADR-8(e): `circulating` is the provider's total plus these reviewed chains, read by Pharos because the provider has
 * no row for them. A leg withheld or carried by the dropout guard is in `supplyChainGuard` instead.
 */
export const SupplyMissingLegsProvenanceSchema = z.object({
  providerSource: z.literal("defillama"),
  providerCurrentUsd: z.number().finite().positive(),
  legs: z.array(z.object({
    chainId: z.string(),
    currentUsd: z.number().finite().positive(),
    /** `onchain-circulating-supply` leaves out wallets the review names. */
    source: z.enum(["onchain-total-supply", "onchain-circulating-supply"]),
    /** Time of the block the supply was read at. */
    observedAt: UnixSecondsSchema.positive(),
  })).min(1),
});
export type SupplyMissingLegsProvenance = z.infer<typeof SupplyMissingLegsProvenanceSchema>;

/** Current-chain dropout evidence; historical aggregate buckets are never rewritten by this lane. */
export const SupplyChainGuardProvenanceSchema = z.object({
  reason: z.literal("supply-chain-dropout"),
  status: z.enum(["repaired", "quarantined", "unavailable", "chains-unavailable"]),
  quarantinedSince: z.number().int().nonnegative().optional(),
  /**
   * A bounded minority-share quarantine, reviewed exclusion, or fill-default native remainder publishes
   * `status: "chains-unavailable"`: the aggregate excludes unavailable chains; fill-default uses native reads only.
   */
  partialCoverage: z.literal(true).optional(),
  /**
   * Same-run supply gain on this asset's healthy chains large enough to explain the drop (e.g. a bridge
   * representation reattributed to its source). Attribution is ambiguous, so repairs are withheld and a
   * material drop holds the vetted whole-asset total.
   */
  concurrentGainUsd: z.number().finite().nonnegative().optional(),
  /**
   * Pricing v6.90: windows whose live provider baseline excludes this guard's unavailable chains from both
   * ends (a gap below the 2% materiality bound that the provider reads as zero or omits). Only the row's own
   * comparison stands; stored history across the gap keeps partial comparison coverage.
   */
  matchedComparisonWindows: z.array(z.enum(["day", "week", "month"])).min(1).optional(),
  chains: z.array(z.object({
    chainId: z.string().optional(),
    chainLabel: z.string(),
    listCurrentUsd: z.number().finite().nonnegative().nullable(),
    baselineUsd: z.number().finite().nonnegative(),
    baselineObservedAt: z.number().int().nonnegative(),
    baselineSource: z.enum(["state", "seed", "list-prev-day"]),
    resolution: z.enum(["onchain-total-supply", "defillama-chain-history", "carried-baseline", "unavailable"]),
    reviewedExclusion: z.object({
      reason: z.literal("reviewed-excluded"),
      reviewedAt: z.number().int().nonnegative(),
      expiresAt: z.number().int().nonnegative(),
      quarantinedSince: z.number().int().nonnegative(),
      evidenceUrl: z.string().url(),
    }).optional(),
    repairedCurrentUsd: z.number().finite().nonnegative().optional(),
    observedAt: z.number().int().nonnegative().optional(),
    /** Native probes carry a local-read clock; daily chart points carry their upstream observation time. */
    observedAtKind: z.enum(["upstream", "local-read"]).optional(),
  })).min(1),
});
export type SupplyChainGuardProvenance = z.infer<typeof SupplyChainGuardProvenanceSchema>;

/**
 * Recorded provenance of one admitted supply observation (daily history row / dataset row). A present
 * object attests that the writer inspected the admitted current row; `null`/absent means coverage was not
 * recorded (unknown, never complete). Source and clock stay null when the observation carried none.
 */
export const SupplyObservationProvenanceSchema = z.object({
  supplySource: z.string().nullable(),
  supplyObservedAt: z.number().int().nonnegative().nullable(),
  supplyChainGuard: SupplyChainGuardProvenanceSchema.nullable(),
  supplyMissingLegs: SupplyMissingLegsProvenanceSchema.optional(),
  nativeQuantityUnavailable: z.literal(true).optional(),
  marketQuote: z.object({
    price: z.number().finite().positive(),
    observedAt: UnixSecondsSchema.positive().nullable(),
  }).optional(),
});
export type SupplyObservationProvenance = z.infer<typeof SupplyObservationProvenanceSchema>;
