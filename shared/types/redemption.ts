import { z } from "zod";
import { ExitExecutionRouteFailureSchema, ExitRouteObservationCoverageSchema, RedemptionExitRouteObservationsSchema } from "./exit-route";
import { MethodologyEnvelopeSchema } from "./methodology-envelope";
import { ScoreSchema } from "./safety-schema-primitives";
import { HttpUrlSchema, NonNegativeNumberSchema, PositiveNumberSchema } from "./validators";
import { isValidIsoDateOnly } from "./date-primitives";
import { BusinessCalendarIdSchema, BusinessClockTimeSchema, BusinessTimezoneSchema } from "./business-calendars";
import { ConsumedReserveInputSchema, LIVE_RESERVE_ADMISSION_REJECTION_CODE_VALUES } from "./reserve-input";
import { CoinProjectionMetadataSchema } from "./coin-projection";

/** Shared route identity/capability authority; Worker strategies supply only executable reads. */
export interface ExecutableRedemptionObserverDefinition {
  coinId: string;
  chain: string;
  inputContract: string;
  outputAssetKeys: readonly string[];
  capacityCapability: "diagnostic-only" | "measured";
  sourceLane: "reserve-backed" | "direct";
}
export const EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS = {
  "ember-eearn-batched": { coinId: "eearn-ember", chain: "ethereum", inputContract: "0x9be9294722f8aad37b11a9792be2c782182cafa2", outputAssetKeys: ["usdc-circle"], capacityCapability: "diagnostic-only", sourceLane: "reserve-backed" },
  "noon-susn-withdrawal": { coinId: "susn-noon", chain: "ethereum", inputContract: "0xe24a3dc889621612422a64e6388927901608b91d", outputAssetKeys: ["usn-noon"], capacityCapability: "measured", sourceLane: "reserve-backed" },
  "lido-earnusd-queue": { coinId: "earnusd-lido", chain: "ethereum", inputContract: "0x4ce1ac8f43e0e5bd7a346a98af777bf8fbea1981", outputAssetKeys: ["usdc-circle"], capacityCapability: "diagnostic-only", sourceLane: "direct" },
  "usdfr-par-controller": { coinId: "usdfr-forest-road", chain: "ethereum", inputContract: "0xcc07e7c4e5e35affd47b351e420a22c667d7f83d", outputAssetKeys: ["usdc-circle"], capacityCapability: "measured", sourceLane: "direct" },
  "apyusd-unlock-receipt": { coinId: "apyusd-apyx", chain: "ethereum", inputContract: "0x38eeb52f0771140d10c4e9a9a72349a329fe8a6a", outputAssetKeys: ["apxusd-apyx"], capacityCapability: "measured", sourceLane: "direct" },
  "monetrix-funded-queue": { coinId: "usdm-monetrix", chain: "hyperevm", inputContract: "0xe2d2959f89b6389deb624bf076fe7d9e5401f377", outputAssetKeys: ["usdc-circle"], capacityCapability: "diagnostic-only", sourceLane: "direct" },
  "saturn-v2-queue": { coinId: "susdat-saturn", chain: "ethereum", inputContract: "0xd166337499e176bbc38a1fbd113ab144e5bd2df7", outputAssetKeys: ["usdat-saturn"], capacityCapability: "diagnostic-only", sourceLane: "direct" },
  "midas-mfone-instant": { coinId: "mf-one-midas", chain: "ethereum", inputContract: "0x238a700ed6165261cf8b2e544ba797bc11e466ba", outputAssetKeys: ["usdc-circle"], capacityCapability: "measured", sourceLane: "direct" },
  "onre-onyc-offer": { coinId: "onyc-onre", chain: "ethereum", inputContract: "0xad6cbfc79da040713bffb939f16927c15badc837", outputAssetKeys: ["usdg-paxos"], capacityCapability: "measured", sourceLane: "direct" },
  "hermetica-usdh-reserve": { coinId: "usdh-hermetica", chain: "stacks", inputContract: "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG.usdh-token-v1", outputAssetKeys: ["usdc-circle"], capacityCapability: "measured", sourceLane: "direct" },
  "mai-base-psm-queue": { coinId: "mai-qidao", chain: "base", inputContract: "0xbf1aea8670d2528e08334083616dd9c5f3b087ae", outputAssetKeys: ["usdc-circle"], capacityCapability: "measured", sourceLane: "direct" },
  "aegis-syusd-instant": { coinId: "syusd-aegis", chain: "ethereum", inputContract: "0xfe0ccc9942e98c963fe6b4e5194eb6e3baa4cb64", outputAssetKeys: ["yusd-aegis"], capacityCapability: "measured", sourceLane: "reserve-backed" },
} as const;
export type ExecutableRedemptionObserverId = keyof typeof EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS;
export const ExecutableRedemptionObserverIdSchema = z.enum(
  Object.keys(EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS) as [ExecutableRedemptionObserverId, ...ExecutableRedemptionObserverId[]],
);

export const RedemptionCapacityRejectionReasonSchema = z.enum([
  ...LIVE_RESERVE_ADMISSION_REJECTION_CODE_VALUES,
  "route-output-identity-unobserved",
  "redeemable-capacity-unobserved",
  "output-valuation-unobserved",
  "all-in-cost-unobserved",
  "settlement-bound-unproven",
  "malformed-telemetry",
  "unsupported-capacity-kind",
  "missing-source-timestamp",
  "future-source-timestamp",
  "stale-source-timestamp",
  "missing-block-number",
]);
export type RedemptionCapacityRejectionReason = z.infer<typeof RedemptionCapacityRejectionReasonSchema>;

export const RedemptionRouteFamilySchema = z.enum([
  "stablecoin-redeem",
  "basket-redeem",
  "collateral-redeem",
  "psm-swap",
  "queue-redeem",
  "offchain-issuer",
]);
export type RedemptionRouteFamily = z.infer<typeof RedemptionRouteFamilySchema>;

export const RedemptionAccessModelSchema = z.enum([
  "permissionless-onchain",
  "whitelisted-onchain",
  "issuer-api",
  "manual",
]);
export type RedemptionAccessModel = z.infer<typeof RedemptionAccessModelSchema>;

export const RedemptionSettlementModelSchema = z.enum(["atomic", "immediate", "same-day", "days", "queued"]);
export type RedemptionSettlementModel = z.infer<typeof RedemptionSettlementModelSchema>;

/** Normal processing terms are not a completion guarantee when any gate can defer payment. */
export const RedemptionBusinessDayTermsSchema = z.strictObject({
  businessDays: z.number().int().nonnegative(),
  calendarId: BusinessCalendarIdSchema,
  cutoff: z.strictObject({
    time: BusinessClockTimeSchema.nullable(),
    timezone: BusinessTimezoneSchema,
    // An explicit receipt-day contract has no intraday processing cutoff.
    basis: z.literal("receipt-day").optional(),
  }),
  assurance: z.enum(["binding-guarantee", "target"]),
  conditional: z.boolean(),
  conditions: z.array(z.string().trim().min(1)),
  // Completed before startEvent; these constrain access, not payment after acceptance.
  accessPrerequisites: z.array(z.string().trim().min(1)).min(1).optional(),
  startEvent: z.string().trim().min(1),
  // Preserve sequential realization/payment stages; their sum is the stated normal term, not an ungated SLA.
  stages: z.array(z.strictObject({ name: z.string().min(1), businessDays: z.number().int().nonnegative() })).min(1).optional(),
}).superRefine((terms, ctx) => {
  if (terms.conditional && terms.conditions.length === 0) ctx.addIssue({ code: "custom", path: ["conditions"], message: "Conditional terms must name the gates" });
  if (!terms.conditional && terms.conditions.length > 0) ctx.addIssue({ code: "custom", path: ["conditional"], message: "Unresolved conditions cannot carry unconditional credit" });
  if (terms.cutoff.basis === "receipt-day" && terms.cutoff.time !== null) ctx.addIssue({ code: "custom", path: ["cutoff"], message: "Receipt-day terms cannot also assert an intraday cutoff" });
  if (terms.stages && terms.stages.reduce((sum, stage) => sum + stage.businessDays, 0) !== terms.businessDays) ctx.addIssue({ code: "custom", path: ["stages"], message: "Sequential stages must reconcile to the normal business-day term" });
});
export type RedemptionBusinessDayTerms = z.infer<typeof RedemptionBusinessDayTermsSchema>;

export const RedemptionExecutionModelSchema = z.enum([
  "deterministic-onchain",
  "deterministic-basket",
  "rules-based-nav",
  "opaque",
]);
export type RedemptionExecutionModel = z.infer<typeof RedemptionExecutionModelSchema>;

export const RedemptionOutputAssetTypeSchema = z.enum([
  "stable-single",
  "stable-basket",
  "bluechip-collateral",
  "physical-commodity-delivery",
  "mixed-collateral",
  "nav",
]);
export type RedemptionOutputAssetType = z.infer<typeof RedemptionOutputAssetTypeSchema>;

export const RedemptionSourceModeSchema = z.enum(["dynamic", "estimated", "static"]);
export type RedemptionSourceMode = z.infer<typeof RedemptionSourceModeSchema>;

export const RedemptionResolutionStateSchema = z.enum([
  "resolved",
  "missing-cache",
  "missing-capacity",
  "failed",
  "impaired",
]);
export type RedemptionResolutionState = z.infer<typeof RedemptionResolutionStateSchema>;

export const RedemptionRouteStatusSchema = z.enum(["open", "degraded", "paused", "suspended", "cohort-limited", "unknown"]);
export type RedemptionRouteStatus = z.infer<typeof RedemptionRouteStatusSchema>;

const SuspensionDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDateOnly);
/** Reviewed cessation of exactly one named channel, never a whole-token lifecycle assertion. */
export const RedemptionRouteSuspensionSchema = z.strictObject({
  routeId: z.string().trim().min(1),
  channel: z.string().trim().min(1),
  suspendedAt: SuspensionDateSchema,
  reason: z.string().trim().min(1),
  reviewer: z.string().trim().min(1),
  reviewedAt: SuspensionDateSchema,
  sources: z.array(z.strictObject({ url: HttpUrlSchema, quote: z.string().trim().min(1) })).min(1),
}).refine((value) => value.suspendedAt <= value.reviewedAt, {
  message: "A suspension review cannot precede the effective suspension",
});
export type RedemptionRouteSuspension = z.infer<typeof RedemptionRouteSuspensionSchema>;

export const RedemptionRouteStatusSourceSchema = z.enum([
  "static-config",
  "market-implied",
  "operator-notice",
  "protocol-api",
  "onchain",
]);
export type RedemptionRouteStatusSource = z.infer<typeof RedemptionRouteStatusSourceSchema>;

export const RedemptionHolderEligibilitySchema = z.enum([
  "any-holder",
  "verified-customer",
  "whitelisted-primary",
  "pre-incident-holder",
  "issuer-discretionary",
  "unknown",
]);
export type RedemptionHolderEligibility = z.infer<typeof RedemptionHolderEligibilitySchema>;

export const RedemptionCapacityConfidenceSchema = z.enum([
  "live-direct",
  "live-proxy",
  "dynamic",
  "documented-bound",
  "heuristic",
]);
export type RedemptionCapacityConfidence = z.infer<typeof RedemptionCapacityConfidenceSchema>;

export const RedemptionCapacityBasisSchema = z.enum([
  "issuer-term-redemption",
  "full-system-eventual",
  "daily-limit",
  "fixed-buffer",
  "hot-buffer",
  "psm-balance-share",
  "strategy-buffer",
  "live-direct-telemetry",
  "live-proxy-buffer",
]);

export const RedemptionCapacitySemanticsSchema = z.enum(["immediate-bounded", "eventual-only"]);
export type RedemptionCapacitySemantics = z.infer<typeof RedemptionCapacitySemanticsSchema>;

export const RedemptionFeeConfidenceSchema = z.enum(["fixed", "formula", "undisclosed-reviewed"]);
export type RedemptionFeeConfidence = z.infer<typeof RedemptionFeeConfidenceSchema>;

export const RedemptionFeeModelKindSchema = z.enum([
  "fixed-bps",
  "formula",
  "documented-variable",
  "undisclosed-reviewed",
]);
export type RedemptionFeeModelKind = z.infer<typeof RedemptionFeeModelKindSchema>;

export const RedemptionModelConfidenceSchema = z.enum(["high", "medium", "low"]);
export type RedemptionModelConfidence = z.infer<typeof RedemptionModelConfidenceSchema>;

export const RedemptionOutputDependencyResolutionSchema = z.object({
  stablecoinId: z.string(),
  resolutionState: RedemptionResolutionStateSchema,
});

export const RedemptionCapacityScoringHorizonSchema = z.enum(["immediate", "daily", "queued", "eventual", "unknown"]);

export const RedemptionRouteExitCorrelationSchema = z.enum([
  "independent-issuer-rail",
  "same-stablecoin-pool-backing",
  "same-protocol-liquidity",
  "wrapper-to-parent-dependency",
  "unknown",
]);


export const RedemptionDocSourceSupportSchema = z.enum(["route", "capacity", "fees", "access", "settlement"]);
export type RedemptionDocSourceSupport = z.infer<typeof RedemptionDocSourceSupportSchema>;

export const RedemptionDocsProvenanceSchema = z.enum([
  "config-reviewed",
  "live-reserve-display",
  "proof-of-reserves",
  "preferred-link",
]);
export type RedemptionDocsProvenance = z.infer<typeof RedemptionDocsProvenanceSchema>;

export const RedemptionLiveCapacityKindValues = [
  "live-direct",
  "live-direct-bounded",
  "live-queue",
  "live-proxy-validated",
  "documented-bound",
  "documented-eventual",
  "heuristic",
] as const;
export const RedemptionLiveCapacityKindSchema = z.enum(RedemptionLiveCapacityKindValues);
export type RedemptionLiveCapacityKind = z.infer<typeof RedemptionLiveCapacityKindSchema>;

export const RedemptionLiveFreshnessKindValues = [
  "verified-source-timestamp",
  "same-run-onchain",
  "same-run-api",
  "reviewed-static",
  "unverified",
] as const;
export const RedemptionLiveFreshnessKindSchema = z.enum(RedemptionLiveFreshnessKindValues);
export type RedemptionLiveFreshnessKind = z.infer<typeof RedemptionLiveFreshnessKindSchema>;

const RatioSchema = z.number().finite().min(0).max(1);

export const RedemptionDocSourceSchema = z.object({
  label: z.string(),
  url: HttpUrlSchema,
  supports: z.array(RedemptionDocSourceSupportSchema).optional(),
});
export type RedemptionDocSource = z.infer<typeof RedemptionDocSourceSchema>;

export const RedemptionDocsSchema = z.object({
  label: z.string().optional(),
  url: HttpUrlSchema.optional(),
  reviewedAt: z.string().optional(),
  provenance: RedemptionDocsProvenanceSchema.optional(),
  sources: z.array(RedemptionDocSourceSchema).optional(),
});

export const RedemptionCapacityProfileSchema = z.object({
  immediateUsd: NonNegativeNumberSchema.nullable().optional(),
  dailyLimitUsd: NonNegativeNumberSchema.nullable().optional(),
  queuedUsd: NonNegativeNumberSchema.nullable().optional(),
  eventualUsd: NonNegativeNumberSchema.nullable().optional(),
  scoringUsd: NonNegativeNumberSchema.nullable().optional(),
  settlementBoundUnproven: z.literal(true).optional(),
  scoringHorizon: RedemptionCapacityScoringHorizonSchema,
  capacityProfileConfidence: RedemptionCapacityConfidenceSchema,
  modeledExitSizeUsd: PositiveNumberSchema.optional(),
  /**
   * Optional same-notional route evidence. This stays inside the existing
   * details/history JSON envelope so old rows remain valid and no parallel
   * redemption store is required.
   */
  exitRouteObservations: RedemptionExitRouteObservationsSchema.optional(),
});
export type RedemptionCapacityProfile = z.infer<typeof RedemptionCapacityProfileSchema>;

export const RedemptionCostScenarioScoresSchema = z.object({
  retail: ScoreSchema.nullable().optional(),
  activeUser: ScoreSchema.nullable().optional(),
  institutional: ScoreSchema.nullable().optional(),
});

export const RedemptionConfidenceDetailsSchema = z.object({
  capacityEvidenceQuality: ScoreSchema,
  feeEvidenceQuality: ScoreSchema,
  routeStatusFreshness: ScoreSchema,
  holderCohortBreadth: ScoreSchema,
  sourceQuality: ScoreSchema,
  reviewedDocAgeDays: NonNegativeNumberSchema.nullable().optional(),
  reasons: z.array(z.string()).optional(),
});
export type RedemptionConfidenceDetails = z.infer<typeof RedemptionConfidenceDetailsSchema>;

const RedemptionBackstopEntryBaseSchema = z.object({
  stablecoinId: z.string(),
  reserveInput: ConsumedReserveInputSchema.optional(),
  score: ScoreSchema.nullable(),
  /**
   * Retired in redemption methodology v4.3. Nothing computes, writes, or reads
   * this any more — same-notional exit is published by the Safety Score V9 Exit
   * pillar. It stays declared, optional, and inert only so frozen Safety Score
   * V9 compiler inputs captured before the retirement still parse to the bytes
   * their `redemptionPayloadFingerprint` was taken over; the deterministic
   * replay contract requires historical captures to stay replayable. Do not
   * read it: any new consumer wants `pillars.exit` on the V9 report card.
   */
  effectiveExitScore: ScoreSchema.nullable().optional(),
  dexLiquidityScore: ScoreSchema.nullable(),
  accessScore: ScoreSchema.nullable(),
  settlementScore: ScoreSchema.nullable(),
  executionCertaintyScore: ScoreSchema.nullable(),
  capacityScore: ScoreSchema.nullable(),
  outputAssetQualityScore: ScoreSchema.nullable(),
  costScore: ScoreSchema.nullable(),
  routeFamily: RedemptionRouteFamilySchema,
  accessModel: RedemptionAccessModelSchema,
  settlementModel: RedemptionSettlementModelSchema,
  executionModel: RedemptionExecutionModelSchema,
  outputAssetType: RedemptionOutputAssetTypeSchema,
  provider: z.string(),
  sourceMode: RedemptionSourceModeSchema,
  resolutionState: RedemptionResolutionStateSchema,
  outputDependencyResolution: RedemptionOutputDependencyResolutionSchema.optional(),
  routeStatus: RedemptionRouteStatusSchema,
  routeStatusSource: RedemptionRouteStatusSourceSchema,
  routeStatusReason: z.string().optional(),
  routeStatusReviewedAt: z.string().optional(),
  holderEligibility: RedemptionHolderEligibilitySchema,
  capacityConfidence: RedemptionCapacityConfidenceSchema,
  capacityRejectionReason: RedemptionCapacityRejectionReasonSchema.optional(),
  capacityBasis: RedemptionCapacityBasisSchema.optional(),
  capacitySemantics: RedemptionCapacitySemanticsSchema,
  capacityProfile: RedemptionCapacityProfileSchema.optional(),
  executionRouteFailures: z.array(ExitExecutionRouteFailureSchema).optional(),
  exitRouteObservationCoverage: z.object({
    unsupportedReasons: ExitRouteObservationCoverageSchema.shape.unsupportedReasons,
  }).optional(),
  feeConfidence: RedemptionFeeConfidenceSchema,
  feeModelKind: RedemptionFeeModelKindSchema,
  modelConfidence: RedemptionModelConfidenceSchema,
  confidenceDetails: RedemptionConfidenceDetailsSchema.optional(),
  immediateCapacityUsd: NonNegativeNumberSchema.nullable(),
  immediateCapacityRatio: RatioSchema.nullable(),
  eventualRedeemabilityScore: ScoreSchema.nullable().optional(),
  capacityKind: RedemptionLiveCapacityKindSchema.optional(),
  freshnessKind: RedemptionLiveFreshnessKindSchema.optional(),
  sourceTimestamp: NonNegativeNumberSchema.optional(),
  sourceUrls: z.array(HttpUrlSchema).optional(),
  settlementDelaySec: NonNegativeNumberSchema.optional(),
  queueDepthUsd: NonNegativeNumberSchema.optional(),
  dailyLimitUsd: NonNegativeNumberSchema.optional(),
  minRedeemUsd: NonNegativeNumberSchema.optional(),
  liveHolderEligibility: RedemptionHolderEligibilitySchema.optional(),
  feeBps: NonNegativeNumberSchema.nullable(),
  feeDescription: z.string().optional(),
  costScenarioScores: RedemptionCostScenarioScoresSchema.optional(),
  routeExitCorrelation: RedemptionRouteExitCorrelationSchema.optional(),
  queueEnabled: z.boolean(),
  methodologyVersion: z.string(),
  updatedAt: NonNegativeNumberSchema,
  docs: RedemptionDocsSchema.nullable().optional(),
  notes: z.array(z.string()).optional(),
  capsApplied: z.array(z.string()).optional(),
});

export const RedemptionBackstopEntrySchema = RedemptionBackstopEntryBaseSchema.extend({
  routeStatus: RedemptionRouteStatusSchema.optional().default("unknown"),
  routeStatusSource: RedemptionRouteStatusSourceSchema.optional().default("static-config"),
  holderEligibility: RedemptionHolderEligibilitySchema.optional().default("unknown"),
}).superRefine((entry, ctx) => {
  if (entry.resolutionState !== "resolved" && entry.score !== null) {
    ctx.addIssue({
      code: "custom",
      path: ["score"],
      message: "Only resolved redemption routes can carry an aggregate score",
    });
  }
});
export type RedemptionBackstopEntry = z.infer<typeof RedemptionBackstopEntrySchema>;

// The dated pool status can differ from the public payout-availability status.
export const RedemptionBackstopSnapshotEntrySchema = RedemptionBackstopEntrySchema.safeExtend({
  mentoPoolStatus: RedemptionRouteStatusSchema.extract(["open", "paused"]).optional(),
});
export type RedemptionBackstopSnapshotEntry = z.infer<typeof RedemptionBackstopSnapshotEntrySchema>;

// Persisted details are partial, including explicit historical envelopes; score
// coherence is enforced once the complete entry is assembled.
export const RedemptionBackstopDetailsSchema = RedemptionBackstopEntryBaseSchema.pick({
  reserveInput: true,
  resolutionState: true,
  outputDependencyResolution: true,
  capacityConfidence: true,
  capacityRejectionReason: true,
  capacityBasis: true,
  capacitySemantics: true,
  capacityProfile: true,
  executionRouteFailures: true,
  exitRouteObservationCoverage: true,
  feeConfidence: true,
  feeModelKind: true,
  modelConfidence: true,
  confidenceDetails: true,
  routeStatus: true,
  routeStatusSource: true,
  routeStatusReason: true,
  routeStatusReviewedAt: true,
  holderEligibility: true,
  routeFamily: true,
  provider: true,
  sourceMode: true,
  immediateCapacityUsd: true,
  immediateCapacityRatio: true,
  eventualRedeemabilityScore: true,
  capacityKind: true,
  freshnessKind: true,
  sourceTimestamp: true,
  sourceUrls: true,
  settlementDelaySec: true,
  queueDepthUsd: true,
  dailyLimitUsd: true,
  minRedeemUsd: true,
  liveHolderEligibility: true,
  feeBps: true,
  costScenarioScores: true,
  routeExitCorrelation: true,
  docs: true,
  notes: true,
  capsApplied: true,
  feeDescription: true,
})
  .partial()
  .passthrough();
export type RedemptionBackstopDetails = z.infer<typeof RedemptionBackstopDetailsSchema>;

export const RedemptionBackstopMapSchema = z.record(z.string(), RedemptionBackstopEntrySchema);
export type RedemptionBackstopMap = Record<string, RedemptionBackstopEntry>;

export const RedemptionBackstopMethodologySchema = MethodologyEnvelopeSchema.extend({
  componentWeights: z.object({
    access: RatioSchema,
    settlement: RatioSchema,
    executionCertainty: RatioSchema,
    capacity: RatioSchema,
    outputAssetQuality: RatioSchema,
    cost: RatioSchema,
  }),
  routeFamilyCaps: z.object({
    queueRedeem: ScoreSchema,
    offchainIssuer: ScoreSchema,
  }),
});

export const RedemptionSnapshotSourceSchema = z.enum(["run-rows"]);
export type RedemptionSnapshotSource = z.infer<typeof RedemptionSnapshotSourceSchema>;

export const RedemptionBackstopsResponseSchema = z.object({
  coins: RedemptionBackstopMapSchema,
  methodology: RedemptionBackstopMethodologySchema,
  updatedAt: NonNegativeNumberSchema,
  /** Where the snapshot rows were read from; optional so old clients are unaffected. */
  snapshotSource: RedemptionSnapshotSourceSchema.optional(),
});
export type RedemptionBackstopsResponse = z.infer<typeof RedemptionBackstopsResponseSchema>;
export const RedemptionBackstopCoinResponseSchema = RedemptionBackstopsResponseSchema.extend({
  projection: CoinProjectionMetadataSchema,
});
export type RedemptionBackstopCoinResponse = z.infer<typeof RedemptionBackstopCoinResponseSchema>;
