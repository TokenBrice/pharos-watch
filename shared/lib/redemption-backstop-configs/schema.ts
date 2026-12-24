import { z } from "zod";
import {
  RedemptionAccessModelSchema,
  RedemptionBusinessDayTermsSchema,
  RedemptionCapacityBasisSchema,
  RedemptionCapacityConfidenceSchema,
  ExecutableRedemptionObserverIdSchema,
  RedemptionDocSourceSupportSchema,
  RedemptionExecutionModelSchema,
  RedemptionFeeModelKindSchema,
  RedemptionHolderEligibilitySchema,
  RedemptionOutputAssetTypeSchema,
  RedemptionRouteExitCorrelationSchema,
  RedemptionRouteSuspensionSchema,
  RedemptionRouteFamilySchema,
  RedemptionSettlementModelSchema,
  type RedemptionDocSource,
} from "../../types/redemption";
import { HttpUrlSchema, NonNegativeNumberSchema, PositiveNumberSchema } from "../../types/validators";
import { MAX_REDEMPTION_OUTPUT_ASSETS, PhysicalCommoditySchema } from "../../types/exit-route";
import { isValidIsoDateOnly } from "../../types/date-primitives";
import { formatUtcDateOnly } from "../format";
import { isRedemptionSettlementFaster } from "./settlement-order";
import { LiveReserveRedemptionTelemetrySchema } from "../../types/live-reserves";

export { MAX_REDEMPTION_OUTPUT_ASSETS };
const RatioSchema = z.number().finite().gt(0).lte(1);
const StaticCapacityConfidenceSchema = RedemptionCapacityConfidenceSchema.exclude(["live-direct", "live-proxy"]);
const ReviewedAtSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
  .refine(isValidIsoDateOnly, "Expected a valid calendar date")
  .refine((value) => value <= currentUtcDate(), "reviewedAt cannot be in the future");

const RedemptionDocSourceSupportsSchema = z.array(RedemptionDocSourceSupportSchema).superRefine((supports, ctx) => {
  const seen = new Set<string>();
  for (const [index, support] of supports.entries()) {
    if (seen.has(support)) {
      ctx.addIssue({
        code: "custom",
        path: [index],
        message: `Duplicate doc support "${support}"`,
      });
    }
    seen.add(support);
  }
});

const RedemptionDocSourceSchema: z.ZodType<RedemptionDocSource> = z.strictObject({
  label: z.string().min(1),
  url: HttpUrlSchema,
  supports: RedemptionDocSourceSupportsSchema.optional(),
});

const RedemptionCapacityModelSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    // Reviewed route terms without any quantified immediate or eventual capacity.
    kind: z.literal("unquantified"),
    confidence: z.literal("heuristic").optional(),
    basis: RedemptionCapacityBasisSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("supply-full"),
    confidence: StaticCapacityConfidenceSchema.optional(),
    basis: RedemptionCapacityBasisSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("supply-ratio"),
    ratio: RatioSchema,
    dailyLimitUsd: PositiveNumberSchema.optional(),
    confidence: StaticCapacityConfidenceSchema.optional(),
    basis: RedemptionCapacityBasisSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("fixed-usd"),
    amountUsd: NonNegativeNumberSchema,
    dailyLimitUsd: PositiveNumberSchema.optional(),
    confidence: StaticCapacityConfidenceSchema.optional(),
    basis: RedemptionCapacityBasisSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("reserve-sync-metadata"),
    fallbackRatio: RatioSchema.optional(),
    // A backing-token balance is not proof of a different redemption payout.
    requiredOutputAssetKeys: LiveReserveRedemptionTelemetrySchema.shape.outputAssetKeys,
    fallbackUsd: NonNegativeNumberSchema.optional(),
    confidence: StaticCapacityConfidenceSchema.optional(),
    /**
     * Overrides the adapter-derived capacity confidence on the resolved
     * live-telemetry path. Use when a live reserve read is a bounded proxy
     * for true redeemability — e.g. sBOLD's Stability-Pool-withdrawable BOLD,
     * which K3 can temporarily restrict on collateral-exposure thresholds — so
     * the measured capacity still scores but at a documented-bound confidence
     * (modelConfidence "medium") rather than the adapter's live-direct default
     * (which would resolve to "high"). Distinct from `confidence`, which only
     * labels the fallback path when live metadata is unavailable.
     */
    liveCapacityConfidence: StaticCapacityConfidenceSchema.optional(),
    /**
     * Explicitly authorizes treating current supply as an eventual redemption
     * ceiling. Live immediate-capacity telemetry alone does not prove that the
     * whole liability has a bounded eventual holder route.
     */
    eventualCapacityModel: z.literal("supply-full").optional(),
    basis: RedemptionCapacityBasisSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("executable-observer"),
    observerId: ExecutableRedemptionObserverIdSchema,
    capacityUse: z.enum(["diagnostic-only", "measured"]),
    requiredOutputAssetKeys: LiveReserveRedemptionTelemetrySchema.shape.outputAssetKeys.unwrap(),
  }),
]);

export type RedemptionCapacityModel = z.infer<typeof RedemptionCapacityModelSchema>;

const NativeFeeTermsSchema = z.strictObject({
  flatAmount: NonNegativeNumberSchema.optional(),
  feeBps: NonNegativeNumberSchema.optional(),
  minAmount: NonNegativeNumberSchema.optional(),
  maxAmount: NonNegativeNumberSchema.optional(),
}).superRefine((terms, ctx) => {
  if (terms.flatAmount === undefined && terms.feeBps === undefined) {
    ctx.addIssue({ code: "custom", message: "A fee component requires a flat amount or percentage" });
  }
  if (terms.minAmount !== undefined && terms.maxAmount !== undefined && terms.minAmount > terms.maxAmount) {
    ctx.addIssue({ code: "custom", message: "Fee minimum cannot exceed maximum" });
  }
});
const RedemptionFeeComponentSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/, "Expected an ISO fiat currency"),
  terms: NativeFeeTermsSchema.optional(),
  tiers: z.array(z.strictObject({
    upToNotional: z.number().finite().positive().optional(),
    terms: NativeFeeTermsSchema,
  })).min(1).max(16).optional(),
}).superRefine((component, ctx) => {
  if ((component.terms === undefined) === (component.tiers === undefined)) {
    ctx.addIssue({ code: "custom", message: "Choose either fee terms or notional tiers" });
  }
  component.tiers?.forEach((tier, index, tiers) => {
    if (index === tiers.length - 1 ? tier.upToNotional !== undefined :
        tier.upToNotional === undefined || tier.upToNotional <= (tiers[index - 1]?.upToNotional ?? 0)) {
      ctx.addIssue({ code: "custom", path: ["tiers", index, "upToNotional"],
        message: "Tier thresholds must increase strictly; the final tier must be unbounded" });
    }
  });
});

const RedemptionCostShapeSchema = {
  minFeeUsd: NonNegativeNumberSchema.optional(),
  feeBpsMin: NonNegativeNumberSchema.optional(),
  feeBpsMax: NonNegativeNumberSchema.optional(),
  gasOrBridgeCostUsd: NonNegativeNumberSchema.optional(),
  feeComponents: z.array(RedemptionFeeComponentSchema).min(1).max(16).optional(),
};

const RedemptionCostTermsSchema = z.strictObject({
  ...RedemptionCostShapeSchema,
  // Author only when the schedule bounds every deduction in the modelled route.
  // A partial tariff or a sampled quote cannot satisfy this review.
  publishedFeeSchedule: z.strictObject({
    reviewedAt: ReviewedAtSchema,
    reviewer: z.string().trim().min(1),
    docs: z.array(RedemptionDocSourceSchema).min(1),
    rationale: z.string().trim().min(1),
  }).optional(),
}).superRefine((terms, ctx) => {
  if (!terms.publishedFeeSchedule) return;
  if (!terms.publishedFeeSchedule.docs.some((doc) => doc.supports?.includes("fees"))) {
    ctx.addIssue({ code: "custom", path: ["publishedFeeSchedule", "docs"], message: "A published fee bound requires fee-scoped primary sources" });
  }
  if (terms.feeBpsMax === undefined) {
    ctx.addIssue({ code: "custom", path: ["feeBpsMax"], message: "A published schedule requires an explicit conservative percentage ceiling (zero only with proof)" });
  }
});
const RedemptionV9RouteScoringFieldSchema = z.enum(["capacity", "settlement", "cost"]);
const RedemptionV9RouteReviewTermsSchema = z.strictObject({
  minRedeemUsd: NonNegativeNumberSchema.optional(),
  settlementModel: RedemptionSettlementModelSchema.optional(),
  settlementDelaySec: z.number().int().nonnegative().optional(),
  businessDayTerms: RedemptionBusinessDayTermsSchema.optional(),
  scoringDisposition: z.literal("bounded-terms-gap").optional(),
  missingScoringFields: z.array(RedemptionV9RouteScoringFieldSchema).min(1).optional(),
  rationale: z.string().min(1).optional(),
  reviewedAt: ReviewedAtSchema.optional(),
  docs: z.array(RedemptionDocSourceSchema).min(1).optional(),
});
const RedemptionV9ComposedDexExitSchema = z.strictObject({
  intermediateAssetId: z.string().min(1),
  conversionModel: z.literal("permissionless-atomic-wrap"),
  chain: z.string().min(1),
  wrapperContract: z.string().min(1),
  reviewedAt: ReviewedAtSchema,
  docs: z.array(RedemptionDocSourceSchema).min(1),
});

export type RedemptionV9RouteReviewTerms = z.infer<typeof RedemptionV9RouteReviewTermsSchema>;

const RedemptionCostModelSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("fee-bps"),
    feeBps: NonNegativeNumberSchema,
    feeDescription: z.string().min(1).optional(),
    confidence: z.literal("fixed").optional(),
    ...RedemptionCostShapeSchema,
  }),
  z.strictObject({
    kind: z.literal("dynamic-or-unclear"),
    feeDescription: z.string().min(1).optional(),
    confidence: z.enum(["formula", "undisclosed-reviewed"]).optional(),
    feeModelKind: RedemptionFeeModelKindSchema.exclude(["fixed-bps"]).optional(),
    ...RedemptionCostShapeSchema,
  }),
]);

export type RedemptionCostModel = z.infer<typeof RedemptionCostModelSchema>;

export const PhysicalCommodityDeliveryTermsSchema = z.strictObject({
  commodity: PhysicalCommoditySchema,
  deliverableOuncesPerToken: PositiveNumberSchema,
  minimumDeliveryTokens: PositiveNumberSchema,
  deliveryTermsUnbounded: z.boolean(),
  // Published deductions only. With unbounded terms, zero is no published USD
  // deduction, not a claim of free delivery; the output carries the policy cap.
  feeModel: z.strictObject({
    bps: z.number().finite().min(0).lt(10_000),
    flatUsd: NonNegativeNumberSchema,
    deliveryUsd: NonNegativeNumberSchema,
  }),
  sameNotionalEligible: z.literal(false),
});

const PhysicalBoundSchema = z.union([NonNegativeNumberSchema, z.literal("unbounded")]).nullable();
const PhysicalRouteFeesSchema = z.strictObject({
  issuerFeeBps: PhysicalBoundSchema,
  issuerFixedUsd: PhysicalBoundSchema,
  deliveryUsdPerLot: PhysicalBoundSchema,
  insuranceBps: PhysicalBoundSchema,
  assayUsdPerLot: PhysicalBoundSchema,
  taxBps: PhysicalBoundSchema,
  conversionBps: PhysicalBoundSchema,
});
const PhysicalSettlementLegSchema = z.strictObject({
  leg: z.string().min(1),
  calendar: z.literal("london-banking").optional(),
  maximumBusinessDays: PhysicalBoundSchema,
  typicalBusinessDays: z.union([NonNegativeNumberSchema, z.literal("several-business-days")]).nullable().optional(),
});
const PhysicalLotSchema = z.strictObject({
  minimumTokens: PositiveNumberSchema.nullable(),
  incrementTokens: PositiveNumberSchema.nullable(),
  // Fine weight floor counts delivered capacity; upper weight sizes the deposit.
  bars: z.array(z.strictObject({
    barId: z.string().min(1),
    fineTroyOunces: PositiveNumberSchema.nullable(),
    maximumFineTroyOunces: PositiveNumberSchema.optional(),
  })).max(32),
});
const PhysicalThroughputSchema = z.strictObject({
  tokens: PositiveNumberSchema,
  periodSec: z.number().int().positive(),
  evidence: z.strictObject({ url: HttpUrlSchema, quote: z.string().min(1) }),
});
export const PhysicalToUsdRouteSchema = z.strictObject({
  metal: PhysicalCommoditySchema,
  fineTroyOuncesPerToken: PositiveNumberSchema,
  lot: PhysicalLotSchema,
  throughput: PhysicalThroughputSchema.optional(),
  vaultLocations: z.array(z.enum(["london", "zurich", "singapore", "hong-kong", "eu", "other"])).min(1),
  barClass: z.enum(["good-delivery", "kilobar", "small-bar-or-coin"]),
  saleLocation: z.enum(["in-vault", "delivered"]).default("in-vault"),
  saleCalendar: z.literal("lbma-usd-settlement").optional(),
  deliveryScope: z.enum(["same-jurisdiction", "cross-border"]).default("same-jurisdiction"),
  fineness: z.number().finite().min(0).max(1).nullable().optional(),
  eligibility: z.literal("verified-customer"),
  fees: PhysicalRouteFeesSchema,
  settlementLegs: z.array(PhysicalSettlementLegSchema).min(1),
  bestEffortIssuerCashOut: z.strictObject({
    operatingProcess: z.string().min(1),
    lot: PhysicalLotSchema,
    throughput: PhysicalThroughputSchema.optional(),
    fees: PhysicalRouteFeesSchema,
    settlementLegs: z.array(PhysicalSettlementLegSchema).min(1),
  }).optional(),
  reviewedAt: ReviewedAtSchema,
  reviewExpiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDateOnly),
  evidence: z.array(z.strictObject({
    url: HttpUrlSchema,
    quote: z.string().min(1),
  })).min(1),
});
export type PhysicalToUsdRoute = z.infer<typeof PhysicalToUsdRouteSchema>;

export const RedemptionBackstopConfigSchema = z
  .strictObject({
    routeFamily: RedemptionRouteFamilySchema,
    accessModel: RedemptionAccessModelSchema,
    settlementModel: RedemptionSettlementModelSchema,
    executionModel: RedemptionExecutionModelSchema,
    outputAssetType: RedemptionOutputAssetTypeSchema,
    physicalCommodityDelivery: PhysicalCommodityDeliveryTermsSchema.optional(),
    physicalToUsd: PhysicalToUsdRouteSchema.optional(),
    capacityModel: RedemptionCapacityModelSchema,
    costModel: RedemptionCostModelSchema,
    /**
     * Reviewed cost terms projected only by the Safety Score V9 route adapter.
     *
     * The standalone redemption row does not consume these terms; they apply
     * only to Safety Score exit-route evidence.
     */
    v9RouteCostTerms: RedemptionCostTermsSchema.optional(),
    /**
     * Reviewed route constraints. Conservative settlement corrections also
     * drive the standalone redemption row so public surfaces cannot disagree;
     * exact SLAs and the remaining fields are projected by the V9 adapter.
     *
     * Conservative corrections need no citation because they can only lower a
     * score. Faster settlement semantics require an explicit cited SLA. A
     * bounded scoring gap requires dated review documents and a field-specific
     * withholding rationale. Runtime projection also preserves any stricter
     * constraint carried by the captured redemption row.
     */
    v9RouteReviewTerms: RedemptionV9RouteReviewTermsSchema.optional(),
    /**
     * Reviewed fee-free wrap composed with the intermediate asset's captured DEX
     * routes. Projected only into Safety Score exit routes; the standalone
     * redemption row ignores it.
     */
    v9ComposedDexExit: RedemptionV9ComposedDexExitSchema.optional(),
    holderEligibility: RedemptionHolderEligibilitySchema.optional(),
    routeStatus: z.enum(["open", "unknown", "suspended"]).optional(),
    routeSuspension: RedemptionRouteSuspensionSchema.optional(),
    routeExitCorrelation: RedemptionRouteExitCorrelationSchema.optional(),
    /**
     * Per-config escape hatch for routes whose documented rail composes with a
     * downstream rail the holder still has to exercise — e.g., a permissionless
     * ERC-20 wrapper (wM, USDSC) whose `unwrap()` only returns the underlying,
     * which itself requires an institutional redemption. The route-family caps
     * in `redemption-backstop-scoring.ts` handle the common cases; use this when
     * the family shape alone would overstate the actual exit quality.
     */
    totalScoreCap: z.number().gt(0).lte(100).optional(),
    /**
     * The route is a queue whenever its cooldown is in force: the queue-redeem
     * score cap and `queueEnabled` apply unless this run observed a zero delay.
     */
    cooldownQueue: z.literal(true).optional(),
    /**
     * Concrete redemption output assets, when the documented rail names them.
     * Tracked stablecoin ids (e.g. "usdc-circle") for stable-single /
     * stable-basket outputs; canonical `asset:<symbol>` keys (e.g.
     * "asset:weth") for collateral outputs. Drives exit-route output
     * resolution — leave unset when the output composition is not documented.
     */
    outputAssets: z.array(z.string().min(1)).min(1).max(MAX_REDEMPTION_OUTPUT_ASSETS).optional(),
    /**
     * Complete reviewed output identities that cannot yet be represented as
     * tracked, priceable `outputAssets`. These stay explicitly unresolved and
     * never make an output scoreable; they only preserve bounded diagnostics
     * instead of collapsing a known untracked basket into an anonymous gap.
     */
    unresolvedOutputAssetKeys: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_REDEMPTION_OUTPUT_ASSETS)
      .optional(),
    /**
     * Causal disposition for an output that remains deliberately unresolved.
     *
     * `reviewed-external` means the documented identity is known but the
     * runtime producer cannot yet value the external/untracked output.
     * `issuer-undisclosed` means the reviewed issuer materials do not disclose
     * the settlement asset. Neither disposition makes the output scoreable.
     */
    unresolvedOutputDisposition: z.enum(["reviewed-external", "issuer-undisclosed"]).optional(),
    docs: z.array(RedemptionDocSourceSchema).optional(),
    reviewedAt: ReviewedAtSchema.optional(),
    notes: z.array(z.string()).optional(),
  })
  .superRefine((config, ctx) => {
    if ((config.capacityModel.kind === "reserve-sync-metadata" || config.capacityModel.kind === "executable-observer") &&
        config.capacityModel.requiredOutputAssetKeys) {
      const requiredKeys = config.capacityModel.requiredOutputAssetKeys;
      const configuredKeys = config.outputAssets ?? config.unresolvedOutputAssetKeys ?? [];
      if (requiredKeys.length !== configuredKeys.length ||
          !requiredKeys.every((key) => configuredKeys.includes(key))) {
        ctx.addIssue({
          code: "custom",
          path: ["capacityModel", "requiredOutputAssetKeys"],
          message: "Required telemetry output identities must exactly match the complete configured output set",
        });
      }
    }
    if ((config.routeStatus === "suspended") !== (config.routeSuspension !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["routeSuspension"], message: "Suspended status requires an exact-channel reviewed suspension, and only suspended status may carry it" });
    }
    if (config.routeSuspension && config.routeSuspension.reviewedAt > currentUtcDate()) {
      ctx.addIssue({ code: "custom", path: ["routeSuspension", "reviewedAt"], message: "Suspension review cannot be future-dated" });
    }
    if ((config.outputAssetType === "physical-commodity-delivery") !== (config.physicalCommodityDelivery !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["physicalCommodityDelivery"], message: "Physical delivery requires explicit commodity, quantity, minimum and published fees" });
    }
    if (config.physicalCommodityDelivery && (!config.reviewedAt || !config.docs?.length)) {
      ctx.addIssue({ code: "custom", path: ["physicalCommodityDelivery"], message: "Physical delivery terms require dated primary-source review" });
    }
    if (
      config.capacityModel.kind === "reserve-sync-metadata" &&
      config.capacityModel.eventualCapacityModel === "supply-full" &&
      (
        config.reviewedAt === undefined ||
        !config.docs?.some((doc) => doc.supports?.includes("capacity"))
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["capacityModel", "eventualCapacityModel"],
        message: "Full-supply eventual capacity requires reviewedAt and a capacity-supporting source",
      });
    }
    const reviewedSettlement = config.v9RouteReviewTerms;
    if (reviewedSettlement?.businessDayTerms !== undefined) {
      if (reviewedSettlement.settlementDelaySec !== undefined) {
        ctx.addIssue({ code: "custom", path: ["v9RouteReviewTerms", "settlementDelaySec"], message: "Business-day terms and an elapsed-second SLA are mutually exclusive" });
      }
      if (reviewedSettlement.reviewedAt === undefined || reviewedSettlement.docs === undefined) {
        ctx.addIssue({ code: "custom", path: ["v9RouteReviewTerms", "businessDayTerms"], message: "Business-day terms require dated settlement sources" });
      }
    }
    const hasSettlementSource = reviewedSettlement?.docs?.some((doc) => doc.supports?.includes("settlement"));
    const settlementExplicitlyMissing =
      reviewedSettlement?.scoringDisposition === "bounded-terms-gap" &&
      reviewedSettlement.missingScoringFields?.includes("settlement");
    if (reviewedSettlement?.scoringDisposition === "bounded-terms-gap") {
      if (reviewedSettlement.missingScoringFields === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["v9RouteReviewTerms", "missingScoringFields"],
          message: "A bounded V9 route-terms gap requires at least one missing scoring field",
        });
      } else if (
        new Set(reviewedSettlement.missingScoringFields).size !==
        reviewedSettlement.missingScoringFields.length
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["v9RouteReviewTerms", "missingScoringFields"],
          message: "V9 route missingScoringFields cannot contain duplicates",
        });
      }
      if (reviewedSettlement.rationale === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["v9RouteReviewTerms", "rationale"],
          message: "A bounded V9 route-terms gap requires a score-withholding rationale",
        });
      }
      if (reviewedSettlement.reviewedAt === undefined || reviewedSettlement.docs === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["v9RouteReviewTerms", "scoringDisposition"],
          message: "A bounded V9 route-terms gap requires reviewedAt and at least one docs source",
        });
      }
    } else if (
      reviewedSettlement?.missingScoringFields !== undefined ||
      reviewedSettlement?.rationale !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["v9RouteReviewTerms", "scoringDisposition"],
        message: "V9 route gap fields require scoringDisposition=bounded-terms-gap",
      });
    }
    const fasterSettlementModel =
      reviewedSettlement?.settlementModel !== undefined &&
      isRedemptionSettlementFaster(reviewedSettlement.settlementModel, config.settlementModel);
    if (
      fasterSettlementModel &&
      ((reviewedSettlement.settlementDelaySec === undefined && reviewedSettlement.businessDayTerms === undefined) ||
        reviewedSettlement.reviewedAt === undefined ||
        (!hasSettlementSource && !settlementExplicitlyMissing))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["v9RouteReviewTerms", "settlementModel"],
        message:
          "Faster V9 reviewed settlement requires exact or calendar terms, reviewedAt, and a settlement-supporting source unless explicitly withheld",
      });
    }
    if (
      !fasterSettlementModel &&
      reviewedSettlement?.settlementDelaySec !== undefined &&
      (reviewedSettlement.reviewedAt === undefined || (!hasSettlementSource && !settlementExplicitlyMissing))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["v9RouteReviewTerms", "settlementDelaySec"],
        message:
          "Explicit V9 reviewed settlement SLA requires reviewedAt and a settlement-supporting source unless explicitly withheld",
      });
    }
    if (config.outputAssets) {
      if (new Set(config.outputAssets).size !== config.outputAssets.length) {
        ctx.addIssue({ code: "custom", path: ["outputAssets"], message: "outputAssets cannot contain duplicates" });
      }
      const collateralOutput =
        config.outputAssetType === "bluechip-collateral" || config.outputAssetType === "mixed-collateral";
      for (const [index, asset] of config.outputAssets.entries()) {
        if (collateralOutput !== asset.startsWith("asset:")) {
          ctx.addIssue({
            code: "custom",
            path: ["outputAssets", index],
            message: collateralOutput
              ? "collateral outputAssets must use canonical asset:<symbol> keys"
              : "stable outputAssets must be tracked stablecoin ids, not asset:<symbol> keys",
          });
        }
      }
      if (config.outputAssetType === "stable-single" && config.outputAssets.length !== 1) {
        ctx.addIssue({
          code: "custom",
          path: ["outputAssets"],
          message: "stable-single outputAssets must name exactly one tracked stablecoin",
        });
      }
    }
    if (config.unresolvedOutputAssetKeys) {
      if (
        new Set(config.unresolvedOutputAssetKeys).size !==
        config.unresolvedOutputAssetKeys.length
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["unresolvedOutputAssetKeys"],
          message: "unresolvedOutputAssetKeys cannot contain duplicates",
        });
      }
      if (config.outputAssets) {
        ctx.addIssue({
          code: "custom",
          path: ["unresolvedOutputAssetKeys"],
          message: "unresolvedOutputAssetKeys cannot be combined with resolved outputAssets",
        });
      }
    }
    if (config.unresolvedOutputDisposition && config.outputAssets) {
      ctx.addIssue({
        code: "custom",
        path: ["unresolvedOutputDisposition"],
        message: "unresolvedOutputDisposition cannot be combined with resolved outputAssets",
      });
    }
    if (config.unresolvedOutputDisposition && !config.reviewedAt) {
      ctx.addIssue({
        code: "custom",
        path: ["unresolvedOutputDisposition"],
        message: "unresolvedOutputDisposition requires reviewedAt for historical admission",
      });
    }
    if (
      config.unresolvedOutputDisposition === "reviewed-external" &&
      !config.unresolvedOutputAssetKeys
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["unresolvedOutputDisposition"],
        message: "reviewed-external output disposition requires unresolvedOutputAssetKeys",
      });
    }
    if (
      config.routeFamily === "offchain-issuer" &&
      config.accessModel !== "issuer-api" &&
      config.accessModel !== "manual"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["accessModel"],
        message: "offchain-issuer routes require issuer-api or manual access",
      });
    }

    if (config.settlementModel === "atomic" && config.routeFamily === "offchain-issuer") {
      ctx.addIssue({
        code: "custom",
        path: ["settlementModel"],
        message: "atomic settlement cannot use offchain-issuer routes",
      });
    }

    if (
      config.routeFamily === "queue-redeem" &&
      config.settlementModel !== "queued" &&
      config.settlementModel !== "days" &&
      config.settlementModel !== "same-day"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["settlementModel"],
        message: "queue-redeem routes require queued, days, or same-day settlement",
      });
    }

    if (
      config.accessModel === "issuer-api" &&
      config.routeFamily !== "offchain-issuer" &&
      config.routeFamily !== "queue-redeem"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["accessModel"],
        message: "issuer-api access is only valid for offchain-issuer or queue-redeem routes",
      });
    }

    if (
      config.capacityModel.kind === "reserve-sync-metadata" &&
      config.capacityModel.fallbackRatio != null &&
      config.capacityModel.fallbackUsd != null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["capacityModel", "fallbackUsd"],
        message: "reserve-sync-metadata fallbackRatio and fallbackUsd are mutually exclusive",
      });
    }

    const effectiveCostModel = { ...config.costModel, ...config.v9RouteCostTerms };
    if (
      effectiveCostModel.feeBpsMin != null &&
      effectiveCostModel.feeBpsMax != null &&
      effectiveCostModel.feeBpsMin > effectiveCostModel.feeBpsMax
    ) {
      ctx.addIssue({
        code: "custom",
        path: [
          config.v9RouteCostTerms?.feeBpsMin !== undefined ? "v9RouteCostTerms" : "costModel",
          "feeBpsMin",
        ],
        message: "feeBpsMin must be less than or equal to feeBpsMax",
      });
    }


    if (config.costModel.kind === "dynamic-or-unclear") {
      if (
        config.costModel.confidence === "formula" &&
        config.costModel.feeModelKind != null &&
        config.costModel.feeModelKind !== "formula"
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["costModel", "feeModelKind"],
          message: "formula fee confidence requires feeModelKind=formula when feeModelKind is set",
        });
      }

      if (config.costModel.feeModelKind === "formula" && config.costModel.confidence !== "formula") {
        ctx.addIssue({
          code: "custom",
          path: ["costModel", "confidence"],
          message: "feeModelKind=formula requires formula fee confidence",
        });
      }

      if (config.costModel.feeModelKind === "documented-variable" && !config.costModel.feeDescription) {
        ctx.addIssue({
          code: "custom",
          path: ["costModel", "feeDescription"],
          message: "documented-variable fee models require feeDescription",
        });
      }
    }
  });

export type RedemptionBackstopConfig = z.infer<typeof RedemptionBackstopConfigSchema>;

export function currentUtcDate(): string {
  return formatUtcDateOnly(new Date());
}
