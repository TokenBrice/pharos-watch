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
export const REVIEW_LEDGER_DOMAINS = ["annotations", "yield"] as const;
export const REVIEW_LEDGER_STATUSES = ["promoted", "dismissed", "deferred", "watched"] as const;
/** Statuses that keep an item open; each must name what reopens it. */
export const OPEN_REVIEW_LEDGER_STATUSES = ["deferred", "watched"] as const;

export const ReviewLedgerEntrySchema = z.object({
  status: z.enum(REVIEW_LEDGER_STATUSES),
  decidedAt: StrictIsoDateOrUtcInstantSchema,
  reason: CanonicalTextSchema,
  trigger: CanonicalTextSchema.optional(),
  reviewedBy: CanonicalTextSchema.optional(),
}).strict().superRefine((entry, ctx) => {
  if ((OPEN_REVIEW_LEDGER_STATUSES as readonly string[]).includes(entry.status) && entry.trigger === undefined) {
    issue(ctx, ["trigger"], `A ${entry.status} entry must name the trigger that reopens it`);
  }
});

export const ReviewLedgerSchema = z.object({
  schemaVersion: z.literal(REVIEW_LEDGER_SCHEMA_VERSION),
  domain: z.enum(REVIEW_LEDGER_DOMAINS),
  lastQuarterlyReviewAt: StrictIsoDateOrUtcInstantSchema.nullable(),
  entries: z.record(CanonicalTextSchema, ReviewLedgerEntrySchema),
}).strict();

export type ReviewLedgerDomain = (typeof REVIEW_LEDGER_DOMAINS)[number];
export type ReviewLedgerStatus = (typeof REVIEW_LEDGER_STATUSES)[number];
export type ReviewLedgerEntry = z.output<typeof ReviewLedgerEntrySchema>;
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
