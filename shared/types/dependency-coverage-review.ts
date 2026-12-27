import { z } from "zod";
import { CanonicalTextSchema, StrictIsoDateOrUtcInstantSchema, StrictIsoDateSchema } from "./safety-schema-primitives";

const status = z.enum(["open", "resolved", "deferred", "rejected"]);
const decision = z.enum(["evidence-refreshed", "retargeted", "withheld", "deferred", "rejected"]);
const texts = z.array(CanonicalTextSchema);

const review = z.strictObject({
  claimGroupId: CanonicalTextSchema,
  taskIds: texts.min(1),
  dependentId: CanonicalTextSchema,
  upstreamId: CanonicalTextSchema.nullable(),
  workType: CanonicalTextSchema,
  resolutionMode: CanonicalTextSchema,
  status,
  decision: decision.nullable(),
  deferState: CanonicalTextSchema.nullable(),
  firstSeenAt: StrictIsoDateSchema,
  reviewedAt: StrictIsoDateSchema.nullable(),
  reviewer: CanonicalTextSchema.nullable(),
  evidence: z.array(z.strictObject({
    url: z.httpUrl(),
    accessedAt: StrictIsoDateSchema,
    sourceAsOf: StrictIsoDateOrUtcInstantSchema.nullish(),
    reviewSource: CanonicalTextSchema.optional(),
    document: CanonicalTextSchema.optional(),
    pages: z.array(z.int().positive()).optional(),
    block: z.int().nonnegative().optional(),
    blockHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/).optional(),
  })),
  rationale: CanonicalTextSchema,
  changeRefs: texts,
  sentinels: texts,
  nextReviewTrigger: CanonicalTextSchema,
  factsClosed: z.int().nonnegative(),
  seedRefs: texts.optional(),
}).refine((row) => row.status === "open"
  ? row.reviewedAt === null && row.reviewer === null && row.decision === null && row.factsClosed === 0
  : row.reviewedAt !== null && row.reviewedAt >= row.firstSeenAt && row.reviewer !== null
    && row.decision !== null && row.evidence.length > 0,
"Only unreviewed seeds may omit a dated decision, reviewer or evidence");

function inventory(values: readonly string[]) {
  return texts.refine((items) => items.length === values.length && values.every((value) => items.includes(value)),
    "Ledger inventory does not match its schema");
}

export const DependencyCoverageReviewedLedgerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  description: CanonicalTextSchema,
  seededAt: StrictIsoDateSchema,
  decisionFields: inventory(Object.keys(review.shape).filter((key) => key !== "seedRefs")),
  allowedStatuses: inventory(status.options),
  allowedDecisions: inventory(decision.options),
  decisions: z.array(review),
});

export type DependencyCoverageDecision = z.output<typeof review>;
