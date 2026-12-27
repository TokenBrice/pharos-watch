/**
 * Tracked editorial review ledgers.
 *
 * `shared/data/annotations/review-ledger.json` and
 * `shared/data/yield/review-ledger.json` share this format: reviewer-authored
 * dispositions keyed by the queue item's stable id, plus the instant of the
 * last completed quarterly review. Producers and digests read the ledgers;
 * only explicit reviewer actions write them.
 */

import { z } from "zod";
import { CanonicalTextSchema, StrictIsoDateOrUtcInstantSchema, issue } from "./safety-schema-primitives";

export const REVIEW_LEDGER_SCHEMA_VERSION = 1;
const REVIEW_LEDGER_DOMAINS = ["annotations", "yield"] as const;
export const REVIEW_LEDGER_STATUSES = ["promoted", "dismissed", "deferred", "watched"] as const;
/** Statuses that keep an item open; each must name what reopens it. */
export const OPEN_REVIEW_LEDGER_STATUSES = ["deferred", "watched"] as const;

export const ReviewLedgerEntrySchema = z.object({
  status: z.enum(REVIEW_LEDGER_STATUSES),
  decidedAt: StrictIsoDateOrUtcInstantSchema,
  reason: CanonicalTextSchema,
  trigger: CanonicalTextSchema.optional(),
  reviewedBy: CanonicalTextSchema.optional(),
  sourceIds: z.array(CanonicalTextSchema).min(1).optional(),
  // Yield queue suppression is opt-in. Registry notes without this evidence stay visible.
  evidenceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  nextReviewAt: StrictIsoDateOrUtcInstantSchema.optional(),
  expiresAt: StrictIsoDateOrUtcInstantSchema.optional(),
}).strict().superRefine((entry, ctx) => {
  if ((entry.evidenceFingerprint !== undefined) !== (entry.nextReviewAt !== undefined)
    || (entry.expiresAt !== undefined && !entry.evidenceFingerprint)) {
    issue(ctx, ["evidenceFingerprint"], "Queue suppression requires evidenceFingerprint and nextReviewAt together");
  }
  for (const key of ["nextReviewAt", "expiresAt"] as const) {
    if (entry[key] && Date.parse(entry[key]) <= Date.parse(entry.decidedAt)) {
      issue(ctx, [key], "Review boundaries must follow the decision");
    }
  }
  if ((OPEN_REVIEW_LEDGER_STATUSES as readonly string[]).includes(entry.status) && entry.trigger === undefined) {
    issue(ctx, ["trigger"], `A ${entry.status} entry must name the trigger that reopens it`);
  }
});

export const ReviewLedgerSchema = z.object({
  schemaVersion: z.literal(REVIEW_LEDGER_SCHEMA_VERSION),
  domain: z.enum(REVIEW_LEDGER_DOMAINS),
  lastQuarterlyReviewAt: StrictIsoDateOrUtcInstantSchema.nullable(),
  entries: z.record(CanonicalTextSchema, ReviewLedgerEntrySchema),
}).strict().superRefine((ledger, ctx) => {
  if (ledger.domain !== "yield") {
    for (const [id, entry] of Object.entries(ledger.entries)) {
      if (entry.evidenceFingerprint) issue(ctx, ["entries", id], "Queue suppression is yield-only");
    }
  }
});

export type ReviewLedgerDomain = (typeof REVIEW_LEDGER_DOMAINS)[number];
export type ReviewLedger = z.output<typeof ReviewLedgerSchema>;

/** Parse a ledger and reject one recorded for a different domain. */
export function parseReviewLedger(raw: unknown, domain: ReviewLedgerDomain): ReviewLedger {
  const ledger = ReviewLedgerSchema.parse(raw);
  if (ledger.domain !== domain) throw new Error(`Review ledger domain is ${ledger.domain}, expected ${domain}`);
  return ledger;
}

/** Canonical bytes: entries sorted by id so recorded decisions diff deterministically. */
export function serializeReviewLedger(ledger: ReviewLedger): string {
  const entries = Object.fromEntries(Object.keys(ledger.entries).sort().map((id) => [id, ledger.entries[id]]));
  return `${JSON.stringify({ ...ledger, entries }, null, 2)}\n`;
}
