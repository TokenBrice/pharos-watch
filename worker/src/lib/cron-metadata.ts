import { z } from "zod";
import { parseJsonObjectWithSchema } from "./json-parse";
import type { CronResult } from "./cron-logger";

const ProducerMetadataSchema = z.record(z.string(), z.unknown());

/**
 * Normalizes a job's metadata and merges the bounded scheduler/lease identity
 * in one pass. Producer evidence is left intact: the persistence boundary
 * compacts only audited diagnostics after scheduler/lease enrichment.
 */
export function normalizeCronMetadataWithLease(
  result: CronResult | null | void,
  leaseMeta: Record<string, unknown>,
): string {
  const parsed: Record<string, unknown> = {};
  if (result?.metadata) {
    const metadata = parseJsonObjectWithSchema(result.metadata, ProducerMetadataSchema);
    if (metadata) Object.assign(parsed, metadata);
    else parsed.rawMetadata = result.metadata;
  }

  // Only producers can report measurements; itemCount is not a write count.
  const metadata = {
    ...parsed,
    rowsRead: parsed.rowsRead ?? null,
    rowsWritten: parsed.rowsWritten ?? null,
    rowsDropped: parsed.rowsDropped ?? null,
    sourceCoverage: parsed.sourceCoverage ?? null,
    fallbackMode: parsed.fallbackMode ?? null,
    validationFailures: parsed.validationFailures ?? null,
  };
  return JSON.stringify({ ...metadata, ...leaseMeta });
}
