import { z } from "zod";
import { isValidIsoDateOnly, parseIsoDateOrUtcInstantSec } from "./date-primitives";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const BASE_INPUT_GENERATION_ID_PATTERN = /^report-cards-input:v1:[a-f0-9]{64}$/u;

/** Emit a custom refinement issue without changing its path, message, or order. */
export function issue(
  ctx: { addIssue: (issue: { code: "custom"; path?: PropertyKey[]; message: string }) => void },
  path: PropertyKey[] | undefined,
  message: string,
): void {
  ctx.addIssue({ code: "custom", path, message });
}

/** Non-empty canonical text. Surrounding whitespace is rejected, never normalized. */
export const CanonicalTextSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value, "Value must not have leading or trailing whitespace");

/** Canonical lowercase identifier: one pattern for overlay/incident keys and chain ids. */
const CANONICAL_KEY_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/u;

export const CanonicalKeySchema = CanonicalTextSchema.refine(
  (value) => CANONICAL_KEY_PATTERN.test(value),
  "Value must be a canonical lowercase identifier",
);

export const CanonicalChainIdSchema = CanonicalTextSchema.refine(
  (value) => CANONICAL_KEY_PATTERN.test(value),
  "Chain ID must be a canonical lowercase identifier",
);

export const Sha256Schema = z.string().regex(SHA256_PATTERN);
export const CommitShaSchema = z.string().regex(COMMIT_SHA_PATTERN);
export const BaseInputGenerationIdSchema = z.string().regex(BASE_INPUT_GENERATION_ID_PATTERN);
export const UnixSecondsSchema = z.number().int().nonnegative();
export const FractionSchema = z.number().finite().min(0).max(1);
export const NonNegativeFiniteSchema = z.number().finite().nonnegative();
/** A published 0-100 score point. */
export const ScoreSchema = z.number().finite().min(0).max(100);
export const StrictIsoDateSchema = z.string().refine(isValidIsoDateOnly, "Expected YYYY-MM-DD");
export const StrictIsoDateOrUtcInstantSchema = z.string().refine(
  (value) => Number.isFinite(parseIsoDateOrUtcInstantSec(value)),
  "Expected YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS[.SSS]Z",
);

/** Strict versioned envelope for authored collections with unique item keys. */
export function uniqueKeyedCollectionSchema<
  ItemSchema extends z.ZodType<{ assetId: string }>,
  CollectionKey extends string,
  NoteSchema extends z.ZodType,
>(options: {
  itemSchema: ItemSchema; collectionKey: CollectionKey; duplicateMessage: string; noteSchema: NoteSchema;
}) {
  const { itemSchema, collectionKey, duplicateMessage, noteSchema } = options;
  const collectionSchema = z.array(itemSchema).superRefine((items, ctx) => {
    const keys = items.map((item) => item.assetId);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: "custom", message: duplicateMessage });
    }
  });
  const shape = {
    schemaVersion: z.literal(1),
    note: noteSchema,
    [collectionKey]: collectionSchema,
  } as { schemaVersion: z.ZodLiteral<1>; note: NoteSchema }
    & Record<CollectionKey, typeof collectionSchema>;

  return z.object(shape).strict();
}

/** Attribute authored rows without admitting their asset-local evidence. */
export function reviewedAssetCollectionEnvelopeSchema<CollectionKey extends string, NoteSchema extends z.ZodType>(
  collectionKey: CollectionKey,
  noteSchema: NoteSchema,
) {
  const rows = z.array(z.object({ assetId: CanonicalTextSchema }).passthrough());
  return z.object({
    schemaVersion: z.literal(1),
    note: noteSchema,
    [collectionKey]: rows,
  } as { schemaVersion: z.ZodLiteral<1>; note: NoteSchema } & Record<CollectionKey, typeof rows>).strict();
}
