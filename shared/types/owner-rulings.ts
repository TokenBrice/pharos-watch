/**
 * Structured owner rulings (`shared/data/owner-rulings.json`). Each row records
 * one decision the project owner already made and documented elsewhere in the
 * repository: the question, the decision, and the files it binds. The registry
 * is a lookup index, never a source of new authority; agents must not invent or
 * pre-fill rulings, and the bound documents remain the operative text.
 */

import { z } from "zod";
import { CanonicalTextSchema, StrictIsoDateSchema } from "./safety-schema-primitives";

const RULING_ID_PATTERN = /^DEC-(\d{4})(\d{2})(\d{2})-([1-9]\d*)$/u;

export const OwnerRulingIdSchema = z.string().regex(RULING_ID_PATTERN, "Expected DEC-YYYYMMDD-N");

/** Repository-relative path, optionally with a `#fragment`; never a URL or absolute path. */
const BoundPathSchema = CanonicalTextSchema.refine(
  (value) => !/^[a-z]+:|^\/|\.\.(?:\/|#|$)/iu.test(value),
  "Expected a repository-relative path",
);

export const OwnerRulingSchema = z.object({
  id: OwnerRulingIdSchema,
  date: StrictIsoDateSchema,
  domain: CanonicalTextSchema,
  question: CanonicalTextSchema,
  decision: CanonicalTextSchema,
  alternativesConsidered: z.array(CanonicalTextSchema).min(1).optional(),
  bindsTo: z.array(BoundPathSchema).min(1),
  reviewBy: StrictIsoDateSchema.nullable().optional(),
  origin: CanonicalTextSchema.optional(),
}).strict().superRefine((ruling, ctx) => {
  const match = RULING_ID_PATTERN.exec(ruling.id);
  if (match && `${match[1]}-${match[2]}-${match[3]}` !== ruling.date) {
    ctx.addIssue({ code: "custom", path: ["id"], message: "Ruling id date must equal its date" });
  }
  if (ruling.reviewBy != null && ruling.reviewBy <= ruling.date) {
    ctx.addIssue({ code: "custom", path: ["reviewBy"], message: "reviewBy must be after the ruling date" });
  }
  if (new Set(ruling.bindsTo).size !== ruling.bindsTo.length) {
    ctx.addIssue({ code: "custom", path: ["bindsTo"], message: "Duplicate bound path" });
  }
});

export const OwnerRulingsRegistrySchema = z.object({
  schemaVersion: z.literal(1),
  rulings: z.array(OwnerRulingSchema),
}).strict().superRefine(({ rulings }, ctx) => {
  const seen = new Set<string>();
  rulings.forEach((ruling, index) => {
    if (seen.has(ruling.id)) ctx.addIssue({ code: "custom", path: ["rulings", index, "id"], message: `Duplicate ruling id ${ruling.id}` });
    seen.add(ruling.id);
    const previous = rulings[index - 1];
    // Chronological, then by daily sequence, so appended rulings stay reviewable as a diff.
    if (previous && (previous.date > ruling.date
      || (previous.date === ruling.date && Number(previous.id.split("-")[2]) >= Number(ruling.id.split("-")[2])))) {
      ctx.addIssue({ code: "custom", path: ["rulings", index, "id"], message: "Rulings must be ordered by date, then daily sequence" });
    }
  });
});

export type OwnerRuling = z.output<typeof OwnerRulingSchema>;
export type OwnerRulingsRegistry = z.output<typeof OwnerRulingsRegistrySchema>;
