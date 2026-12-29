import { z } from "zod";
import { V9ReasonCodeSchema } from "./safety-score-v9-vocabulary";

const V9PublicationSimpleHoldReasonSchema = z
  .object({
    code: z.enum([
      "dex-stale",
      "dex-unavailable",
      "redemption-stale",
      "redemption-unavailable",
      "live-reserves-unavailable",
      "live-reserves-coverage-below-floor",
      "v9-public-materialization-pending",
    ]),
  })
  .strict();

const V9PublicationCoverageHoldReasonSchema = z
  .object({
    code: z.literal("coverage-floor-failed"),
    floorIds: z.array(z.string().min(1)).min(1).max(8),
  })
  .strict();

const V9PublicationProducerHoldReasonSchema = z
  .object({
    code: z.literal("producer-failed-pipeline-gap"),
    assetId: z.string().min(1),
    source: z.enum(["parent-score", "reason", "wrapper-local"]),
    reasonCode: V9ReasonCodeSchema,
    path: z.string().min(1).max(240),
    effect: z.literal("pipeline-gap"),
  })
  .strict();

const V9PublicationAssessmentHoldReasonSchema = z
  .object({
    code: z.literal("assessment-failed"),
    detail: z.string().min(1).max(240),
  })
  .strict();

export const V9PublicationHoldReasonSchema = z.discriminatedUnion("code", [
  V9PublicationSimpleHoldReasonSchema,
  V9PublicationCoverageHoldReasonSchema,
  V9PublicationProducerHoldReasonSchema,
  V9PublicationAssessmentHoldReasonSchema,
]);
export type V9PublicationHoldReason = z.infer<typeof V9PublicationHoldReasonSchema>;

export const V9PublicationHealthSchema = z
  .object({
    schemaVersion: z.literal(2),
    status: z.enum(["current", "held"]),
    acceptedPublicationGenerationId: z.string().min(1).nullable(),
    acceptedAtSec: z.number().int().nonnegative().nullable(),
    attemptedAtSec: z.number().int().nonnegative(),
    heldSinceSec: z.number().int().nonnegative().nullable(),
    reasons: z.array(V9PublicationHoldReasonSchema).max(24),
  })
  .strict()
  .superRefine((health, ctx) => {
    const acceptedFieldsMatch =
      (health.acceptedPublicationGenerationId === null) ===
      (health.acceptedAtSec === null);
    if (!acceptedFieldsMatch) {
      ctx.addIssue({
        code: "custom",
        path: ["acceptedPublicationGenerationId"],
        message: "V9 publication health accepted identity and time must be present together",
      });
    }
    if (health.acceptedAtSec !== null && health.acceptedAtSec > health.attemptedAtSec) {
      ctx.addIssue({
        code: "custom",
        path: ["acceptedAtSec"],
        message: "V9 accepted publication cannot postdate the latest attempt",
      });
    }
    if (
      health.status === "current" &&
      (
        health.acceptedPublicationGenerationId === null ||
        health.acceptedAtSec === null ||
        health.heldSinceSec !== null ||
        health.reasons.length !== 0
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Current V9 publication health requires an accepted publication and no hold fields",
      });
    }
    if (
      health.status === "held" &&
      (
        health.heldSinceSec === null ||
        health.heldSinceSec > health.attemptedAtSec ||
        health.reasons.length === 0
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Held V9 publication health requires a bounded reason set and hold start",
      });
    }
  });
export type V9PublicationHealth = z.infer<typeof V9PublicationHealthSchema>;
