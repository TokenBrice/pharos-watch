import { z } from "zod";
import { issue } from "./safety-schema-primitives";
import { V9PathKindSchema, V9ReasonCodeSchema, V9ReasonOwnerDomainSchema } from "./safety-score-v9-vocabulary";
import { V9EvidenceResponsibilitySchema, V9ObservationStateSchema } from "./safety-score-v9-fact-primitives";
import { VARIANT_KIND_VALUES, MECHANISM_ARCHETYPE_VALUES } from "./stablecoin-taxonomy";
import { ResearchEvidenceSchema } from "./safety-score-v9-research-evidence";
import {
  V9EvidenceCauseProofSchema,
  V9EvidenceCauseScopeSchema,
  V9EvidenceCauseBindingSchema,
  v9EvidenceResponsibilityForCauseProof,
} from "./safety-score-v9-causes";
import {
  CanonicalStringArraySchema,
  CanonicalTextSchema,
  Sha256Schema,
  UnixSecondsSchema,
} from "./safety-score-v9-fact-input-primitives";

export const V9ResolvedMechanismArchetypeSchema = z.union([
  z.enum(MECHANISM_ARCHETYPE_VALUES),
  z.literal("unresolved"),
]);

/** Product taxonomy for a tracked parent-linked asset. Wrapper ownership and
 * parent-cap form are compiled separately into `wrapperLocalFacts.form`.
 */
export const V9VariantKindSchema = z.enum(VARIANT_KIND_VALUES).nullable().optional();

export const V9EvidenceFreshnessSchema = z
  .object({
    state: z.enum(["current", "stale", "not-assessed"]),
    ageSec: z.number().int().nonnegative(),
    maxAgeSec: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .superRefine((freshness, ctx) => {
    if (freshness.state === "not-assessed" && freshness.maxAgeSec !== null) {
      ctx.addIssue({ code: "custom", path: ["maxAgeSec"], message: "Unassessed freshness cannot set a maximum age" });
    }
    if (freshness.state !== "not-assessed" && freshness.maxAgeSec === null) {
      ctx.addIssue({ code: "custom", path: ["maxAgeSec"], message: "Assessed freshness requires a maximum age" });
    }
    if (freshness.state === "current" && freshness.maxAgeSec !== null && freshness.ageSec > freshness.maxAgeSec) {
      ctx.addIssue({ code: "custom", path: ["state"], message: "Current evidence exceeds its maximum age" });
    }
    if (freshness.state === "stale" && freshness.maxAgeSec !== null && freshness.ageSec <= freshness.maxAgeSec) {
      ctx.addIssue({ code: "custom", path: ["state"], message: "Stale evidence has not exceeded its maximum age" });
    }
  });

export const V9EvidenceReferenceV2Schema = z
  .object({
    evidenceId: CanonicalTextSchema,
    sourceId: CanonicalTextSchema,
    sourceGenerationId: CanonicalTextSchema,
    disposition: z.enum(["observed", "published", "rejected"]),
    observedAtSec: UnixSecondsSchema,
    publishedAtSec: UnixSecondsSchema.nullable(),
    url: z.string().url().nullable(),
    contentSha256: Sha256Schema.nullable(),
    freshness: V9EvidenceFreshnessSchema,
    rejection: z
      .object({
        code: CanonicalTextSchema,
        reason: CanonicalTextSchema,
        rejectedAtSec: UnixSecondsSchema,
      })
      .strict()
      .nullable(),
    causeBinding: V9EvidenceCauseBindingSchema.optional(),
  })
  .strict()
  .superRefine((reference, ctx) => {
    if (reference.disposition === "observed" && reference.publishedAtSec !== null) {
      ctx.addIssue({ code: "custom", path: ["publishedAtSec"], message: "Observed evidence cannot claim publication" });
    }
    if (reference.disposition === "published" && reference.publishedAtSec === null) {
      ctx.addIssue({ code: "custom", path: ["publishedAtSec"], message: "Published evidence requires publishedAtSec" });
    }
    if (reference.disposition === "rejected" && reference.rejection === null) {
      ctx.addIssue({ code: "custom", path: ["rejection"], message: "Rejected evidence requires a rejection record" });
    }
    if (reference.disposition !== "rejected" && reference.rejection !== null) {
      ctx.addIssue({ code: "custom", path: ["rejection"], message: "Accepted evidence cannot carry a rejection" });
    }
    if (reference.publishedAtSec !== null && reference.publishedAtSec < reference.observedAtSec) {
      ctx.addIssue({ code: "custom", path: ["publishedAtSec"], message: "Publication cannot predate observation" });
    }
    if (reference.rejection && reference.rejection.rejectedAtSec < reference.observedAtSec) {
      issue(ctx, ["rejection", "rejectedAtSec"], "Rejection cannot predate observation");
    }
  });
export type V9EvidenceReferenceV2 = z.infer<typeof V9EvidenceReferenceV2Schema>;

export const V9TypedFactPathSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("serial-dependency"),
      upstreamAssetId: CanonicalTextSchema,
      dependencyType: z.enum(["wrapper", "mechanism"]),
    })
    .strict(),
  z.object({ kind: z.literal("collateral-exposure"), exposureKey: CanonicalTextSchema }).strict(),
  z
    .object({
      kind: z.literal("deployment-control"),
      deploymentKey: CanonicalTextSchema,
      controlKey: CanonicalTextSchema,
    })
    .strict(),
  z.object({ kind: z.literal("optional-exit"), routeKey: CanonicalTextSchema }).strict(),
  z.object({ kind: z.literal("local-component"), componentKey: CanonicalTextSchema }).strict(),
  z.object({ kind: z.literal("peg"), pegKey: CanonicalTextSchema }).strict(),
  z.object({ kind: z.literal("methodology"), componentKey: CanonicalTextSchema }).strict(),
]);
export type V9TypedFactPath = z.infer<typeof V9TypedFactPathSchema>;

const V9FactGapV2Fields = {
  gapId: CanonicalTextSchema,
  reasonCode: V9ReasonCodeSchema,
  ownerDomain: V9ReasonOwnerDomainSchema,
  policyRuleId: CanonicalTextSchema,
  observationState: V9ObservationStateSchema.exclude(["known"]),
  path: V9TypedFactPathSchema,
  message: CanonicalTextSchema,
  evidenceRefIds: CanonicalStringArraySchema,
};

function validateFactGapPath(gap: { path: V9TypedFactPath }, ctx: z.RefinementCtx): void {
  if (!V9PathKindSchema.safeParse(gap.path.kind).success) {
    ctx.addIssue({ code: "custom", path: ["path", "kind"], message: "Gap path kind is not registered by v9" });
  }
}

export const V9FactGapV2Schema = z
  .object(V9FactGapV2Fields)
  .strict()
  .superRefine(validateFactGapPath);
export type V9FactGapV2 = z.infer<typeof V9FactGapV2Schema>;

export const V9FactGapV3Schema = z
  .object({
    ...V9FactGapV2Fields,
    responsibility: V9EvidenceResponsibilitySchema,
    causeProof: V9EvidenceCauseProofSchema,
    causeScope: V9EvidenceCauseScopeSchema.optional(),
    evidenceHistory: z.object({
      publishedBy: ResearchEvidenceSchema.shape.publishedBy.unwrap(),
      evidenceRefIds: CanonicalStringArraySchema,
    }).strict().optional(),
  })
  .strict()
  .superRefine((gap, ctx) => {
    validateFactGapPath(gap, ctx);
    if (gap.responsibility !== v9EvidenceResponsibilityForCauseProof(gap.causeProof)) {
      ctx.addIssue({ code: "custom", path: ["responsibility"], message: "Responsibility must derive from the cause proof" });
    }
    if (gap.causeProof.evidenceRefIds.some((id) => !gap.evidenceRefIds.includes(id))) {
      ctx.addIssue({ code: "custom", path: ["evidenceRefIds"], message: "Gap must retain every proof evidence reference" });
    }
  });
export type V9FactGapV3 = z.infer<typeof V9FactGapV3Schema>;
