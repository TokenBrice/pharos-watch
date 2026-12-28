import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { Sha256Schema } from "@shared/types/safety-schema-primitives";
import { z } from "zod";
import { parseJson } from "../json-parse";

const CommitShaSchema = z.string().regex(/^[0-9a-f]{40}$/u);

export const SAFETY_SCORE_V9_PUBLICATION_PROVENANCE_CACHE_KEY =
  "report-cards:v9:publication-provenance:v1";

export const SafetyScoreV9PublicationProvenanceSchema = z
  .object({
    schemaVersion: z.literal(1),
    publicationGenerationId: z.string().min(1),
    evaluationBuildDigest: Sha256Schema,
    evaluatorCommitSha: CommitShaSchema,
    publishedAtSec: z.number().int().nonnegative(),
  })
  .strict();

export type SafetyScoreV9PublicationProvenance = z.infer<
  typeof SafetyScoreV9PublicationProvenanceSchema
>;

export function parseSafetyScoreV9PublicationProvenance(
  value: unknown,
  options: { requireCanonical?: boolean } = {},
): SafetyScoreV9PublicationProvenance {
  if (typeof value === "string") {
    const parsed = parseJson(value);
    if (!parsed.ok) {
      throw new Error(`Malformed Safety Score v9 publication provenance JSON: ${parsed.message}`);
    }
    const provenance = SafetyScoreV9PublicationProvenanceSchema.parse(parsed.value);
    if (options.requireCanonical && stableJsonStringifyV1(provenance) !== value) {
      throw new Error("Safety Score v9 publication provenance JSON is not canonical");
    }
    return provenance;
  }
  return SafetyScoreV9PublicationProvenanceSchema.parse(value);
}
