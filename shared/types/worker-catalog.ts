import { z } from "zod";
import { Sha256Schema } from "./safety-schema-primitives";

export const WorkerCatalogField = z.enum([
  "blacklistabilityReview", "mintAuthority", "bridgeRouteRisk", "oracleRisk", "genius",
]);

export function workerCatalogKey(digest: string) {
  return `pinned/worker-catalog/v1/sha256/${digest}.jsonl.gz`;
}

const recordLength = z.number().int().positive().max(4 * 1024 * 1024);
// Uncompressed UTF-8 bytes, offset in the blob, compressed member bytes.
export const WorkerCatalogSpan = z.tuple([recordLength, z.number().int().nonnegative(), z.number().int().min(18)]);
export type WorkerCatalogSpan = z.output<typeof WorkerCatalogSpan>;

export const WorkerCatalogHeader = z.object({
  version: z.literal(3),
  maxUncompressedBytes: recordLength,
  extensions: z.strictObject({
    key: z.string(),
    gzipSha256: Sha256Schema,
    rawSha256: Sha256Schema,
    gzipBytes: z.number().int().nonnegative().max(12 * 1024 * 1024),
    rawBytes: z.number().int().nonnegative().max(48 * 1024 * 1024),
  }).refine((manifest) => manifest.key === workerCatalogKey(manifest.gzipSha256)),
});
export type WorkerCatalogHeader = z.output<typeof WorkerCatalogHeader>;
