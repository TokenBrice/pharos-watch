import { z } from "zod";
import { V9MechanismQualitySchema } from "./safety-score-v9-fact-input-primitives";
import {
  V9MechanismProfileReviewSchema,
  safetyScoreV9MechanismProfileArchetype,
} from "./safety-score-v9-mechanism-profile";
import { MECHANISM_ARCHETYPE_VALUES } from "./stablecoin-taxonomy";
import { issue, StrictIsoDateOrUtcInstantSchema, uniqueKeyedCollectionSchema, reviewedAssetCollectionEnvelopeSchema } from "./safety-schema-primitives";

const SafetyScoreV9MechanismArchetypeSchema = z.enum(MECHANISM_ARCHETYPE_VALUES);

const SafetyScoreV9MechanismComponentReviewSchema = z.object({
  reviewedAt: StrictIsoDateOrUtcInstantSchema,
  reviewer: z.string().trim().min(1),
  rationale: z.string().trim().min(1),
  sources: z.array(z.object({ label: z.string().min(1), url: z.string().url() }).strict()).min(1),
}).strict();

const SafetyScoreV9MechanismOverlayComponentSchema = z.union([
  z.object({ quality: V9MechanismQualitySchema, review: SafetyScoreV9MechanismComponentReviewSchema.optional() }).strict(),
  z.object({ applicability: z.literal("measured"), quality: V9MechanismQualitySchema, review: SafetyScoreV9MechanismComponentReviewSchema.optional() }).strict(),
  z
    .object({
      applicability: z.literal("not-applicable"),
      rationale: z.string().trim().min(1),
      sourceUrl: z.string().url(),
      review: SafetyScoreV9MechanismComponentReviewSchema.optional(),
    })
    .strict(),
  z
    .object({
      applicability: z.literal("unavailable"),
      rationale: z.string().trim().min(1),
      sourceUrl: z.string().url(),
      review: SafetyScoreV9MechanismComponentReviewSchema.optional(),
    })
    .strict(),
]);

const SafetyScoreV9MechanismMetricApplicabilitySchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("measured") }).strict(),
  z
    .object({
      state: z.literal("not-applicable"),
      rationale: z.string().trim().min(1),
      sourceUrl: z.string().url(),
    })
    .strict(),
  z
    .object({
      state: z.literal("unavailable"),
      rationale: z.string().trim().min(1),
      sourceUrl: z.string().url(),
    })
    .strict(),
]);

const SafetyScoreV9MechanismOverlaySourceSchema = z
  .object({ label: z.string().min(1), url: z.string().url() })
  .strict();

export const SafetyScoreV9MechanismReviewOverlaySchema = z
  .object({
    assetId: z.string().min(1),
    archetype: SafetyScoreV9MechanismArchetypeSchema,
    reviewedAt: StrictIsoDateOrUtcInstantSchema,
    sources: z.array(SafetyScoreV9MechanismOverlaySourceSchema).min(1),
    notes: z.string().min(1),
    metrics: z.record(z.string(), z.number().finite().nullable()),
    /** Date of the metric readings when they are newer than the review. Coin pages print it; admission and expiry keep `reviewedAt`. */
    metricsMeasuredAt: StrictIsoDateOrUtcInstantSchema.optional(),
    profileReview: V9MechanismProfileReviewSchema.optional(),
    metricApplicability: z.record(z.string(), SafetyScoreV9MechanismMetricApplicabilitySchema).optional(),
    analogousMetrics: z.record(z.string(), z.number().finite()).optional(),
    collateralizationMeasurement: z
      .object({
        /** Identity of the measured subject and immutable pin, shared unchanged by wrappers. */
        measurementId: z.string().trim().min(1),
        ratio: z.number().finite().nonnegative(),
        rationale: z.string().trim().min(1),
        sourceUrl: z.string().url(),
        /** Clock of the reading, when it is not the review date of the whole overlay. */
        measuredAt: StrictIsoDateOrUtcInstantSchema.optional(),
      })
      .strict()
      .nullable()
      .optional(),
    /** Why a published ratio below 1 is not a shortfall. It covers no ratio under `downToRatio`. */
    ratioBelowOneReason: z
      .object({
        downToRatio: z.number().positive().max(1),
        rationale: z.string().min(1),
        sourceUrl: z.string().url(),
      })
      .strict()
      .optional(),
    venueShares: z
      .array(
        z
          .object({
            venueKey: z.string().min(1),
            share: z.number().min(0).max(1),
            failureDomains: z.array(z.object({ kind: z.string().min(1), key: z.string().min(1) }).strict()).default([]),
          })
          .strict(),
      )
      .optional(),
    components: z.record(z.string(), SafetyScoreV9MechanismOverlayComponentSchema),
  })
  .strict()
  .superRefine((overlay, ctx) => {
    if (
      overlay.archetype === "ucits-trs-fund" ||
      overlay.archetype === "shared-reserve" ||
      overlay.archetype === "protocol-position"
    ) {
      if (
        Object.keys(overlay.metrics).length > 0 ||
        Object.keys(overlay.metricApplicability ?? {}).length > 0 ||
        Object.keys(overlay.analogousMetrics ?? {}).length > 0 ||
        overlay.venueShares !== undefined
      ) {
        ctx.addIssue({ code: "custom", path: ["metrics"], message: "Native families do not admit position metrics" });
      }
      for (const [key, component] of Object.entries(overlay.components)) {
        if ("applicability" in component && component.applicability === "not-applicable") {
          issue(ctx, ["components", key], "Native family components remain applicable; unavailable facts must be bounded");
        }
      }
    }
    if (overlay.profileReview !== undefined) {
      const expectedArchetype = safetyScoreV9MechanismProfileArchetype(overlay.profileReview.profile);
      if (expectedArchetype !== overlay.archetype) {
        issue(ctx, ["profileReview", "profile"], `Profile ${overlay.profileReview.profile} is incompatible with ${overlay.archetype}`);
      }
      if (Object.keys(overlay.metrics).length > 0 || Object.keys(overlay.components).length > 0) {
        issue(ctx, ["profileReview"], "Profile-driven overlays cannot duplicate projected metrics or components");
      }
    }
    const sourceUrls = new Set(overlay.sources.map((source) => source.url));
    if (overlay.collateralizationMeasurement && !sourceUrls.has(overlay.collateralizationMeasurement.sourceUrl)) {
      issue(ctx, ["collateralizationMeasurement", "sourceUrl"], "Collateralization measurement sourceUrl must match an overlay source");
    }
    if (overlay.ratioBelowOneReason && !sourceUrls.has(overlay.ratioBelowOneReason.sourceUrl)) {
      issue(ctx, ["ratioBelowOneReason", "sourceUrl"], "Ratio reason sourceUrl must match an overlay source");
    }
    for (const [componentKey, component] of Object.entries(overlay.components)) {
      if (component.review !== undefined) {
        const componentUrls = new Set(component.review.sources.map(source => source.url));
        for (const [index, source] of component.review.sources.entries()) {
          if (!sourceUrls.has(source.url)) issue(ctx, ["components", componentKey, "review", "sources", index, "url"], "Component review source must match an overlay source");
        }
        if ("sourceUrl" in component && !componentUrls.has(component.sourceUrl)) issue(ctx, ["components", componentKey, "sourceUrl"], "Component sourceUrl must match its own review source");
      }
      if (
        "applicability" in component &&
        component.applicability !== "measured" &&
        !sourceUrls.has(component.sourceUrl)
      ) {
        issue(ctx, ["components", componentKey, "sourceUrl"], "Non-measured component sourceUrl must match an overlay source");
      }
    }
    for (const [metricKey, applicability] of Object.entries(overlay.metricApplicability ?? {})) {
      if (applicability.state !== "measured" && !sourceUrls.has(applicability.sourceUrl)) {
        issue(ctx, ["metricApplicability", metricKey, "sourceUrl"], "Not-applicable metric sourceUrl must match an overlay source");
      }
    }
  });

export const SafetyScoreV9MechanismReviewOverlayFileSchema = uniqueKeyedCollectionSchema({
  itemSchema: SafetyScoreV9MechanismReviewOverlaySchema,
  collectionKey: "overlays",
  duplicateMessage: "Duplicate overlay assetId",
  noteSchema: z.string(),
});
export const SafetyScoreV9MechanismReviewOverlayEnvelopeSchema = reviewedAssetCollectionEnvelopeSchema("overlays", z.string());

export type SafetyScoreV9MechanismReviewOverlay = z.infer<
  typeof SafetyScoreV9MechanismReviewOverlaySchema
>;

/** Rounding and quote noise. A gap this small is neither a shortfall nor a stale haircut. */
const COLLATERALIZATION_RATIO_TOLERANCE = 0.005;

/** MUSD (Mezo) is exempt by name until its review records the reason for its ratio (#2785). */
const RATIO_REASON_PENDING: ReadonlySet<string> = new Set(["meusd-mezo"]);

/**
 * Coins whose recorded or live collateral ratio is below 1 while Backing carries
 * neither a haircut that covers it nor a recorded reason (#2785).
 */
export function uncoveredCollateralizationRatios(
  overlays: readonly SafetyScoreV9MechanismReviewOverlay[],
  liveRatioById: ReadonlyMap<string, number> = new Map(),
): { assetId: string; source: "recorded" | "live"; ratio: number; haircutRatio: number | null }[] {
  const overlayById = new Map(overlays.map((overlay) => [overlay.assetId, overlay]));
  const ratios = [
    ...overlays.map(({ assetId, metrics }) => ({ assetId, source: "recorded" as const, ratio: metrics.collateralizationRatio })),
    ...[...liveRatioById].map(([assetId, ratio]) => ({ assetId, source: "live" as const, ratio })),
  ];
  return ratios.flatMap(({ assetId, source, ratio }) => {
    if (ratio == null || ratio >= 1 - COLLATERALIZATION_RATIO_TOLERANCE || RATIO_REASON_PENDING.has(assetId)) return [];
    const overlay = overlayById.get(assetId);
    const haircutRatio = overlay?.collateralizationMeasurement?.ratio ?? null;
    if (haircutRatio !== null && haircutRatio - ratio <= COLLATERALIZATION_RATIO_TOLERANCE) return [];
    if (overlay?.ratioBelowOneReason && ratio >= overlay.ratioBelowOneReason.downToRatio) return [];
    return [{ assetId, source, ratio, haircutRatio }];
  });
}
