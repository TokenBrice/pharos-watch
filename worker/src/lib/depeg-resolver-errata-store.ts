import { newestErratumFirst } from "@shared/lib/depeg-resolver/errata";
import { runChunkedInRead } from "./db";

import type { DdrPredictionErratum, DdrPredictionErratumReason } from "@shared/types/depeg-resolver";

export interface LoadPredictionErrataFilters {
  // Read-only: the loader measures length and copies through `new Set`, never
  // mutating. Accepting readonly arrays lets callers pass `as const` fixtures
  // and frozen constants without a cast.
  publicPredictionIds?: readonly number[];
  incidentKeys?: readonly string[];
  eventIds?: readonly number[];
}

interface ErratumRow {
  id: number;
  public_prediction_id: number;
  incident_key: string;
  event_id: number;
  assessment_id: number;
  reason: DdrPredictionErratumReason;
  operator_note: string;
  replacement_assessment_id: number | null;
  replacement_row_hash: string | null;
  row_hash_before: string | null;
  created_at: number;
  created_by: string;
}

function mapErratum(row: ErratumRow): DdrPredictionErratum {
  return {
    state: "invalidated",
    id: row.id,
    publicPredictionId: row.public_prediction_id,
    incidentKey: row.incident_key,
    eventId: row.event_id,
    assessmentId: row.assessment_id,
    reason: row.reason,
    operatorNote: row.operator_note,
    replacementAssessmentId: row.replacement_assessment_id,
    replacementRowHash: row.replacement_row_hash,
    rowHashBefore: row.row_hash_before,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export async function loadPredictionErrata(
  db: D1Database,
  filters: LoadPredictionErrataFilters = {},
): Promise<DdrPredictionErratum[]> {
  const readRows = async (whereSql: string, binds: unknown[]) => {
    const result = await db
      .prepare(
        `SELECT id, public_prediction_id, incident_key, event_id, assessment_id, reason, operator_note,
                replacement_assessment_id, replacement_row_hash, row_hash_before, created_at, created_by
         FROM depeg_resolver_prediction_errata
         ${whereSql}
         ORDER BY created_at DESC, id DESC`,
      )
      .bind(...binds)
      .all<ErratumRow>();
    return (result.results ?? []).map(mapErratum);
  };

  const scopes = [
    ["public_prediction_id", filters.publicPredictionIds],
    ["incident_key", filters.incidentKeys],
    ["event_id", filters.eventIds],
  ] as const;
  if (scopes.every(([, values]) => values == null)) return readRows("", []);
  const byId = new Map<number, DdrPredictionErratum>();
  for (const [column, values] of scopes) {
    if (!values?.length) continue;
    const rows = await runChunkedInRead(
      [...new Set<string | number>(values)],
      (inClauseSql) => `WHERE ${column} IN (${inClauseSql})`,
      readRows,
    );
    for (const row of rows) byId.set(row.id, row);
  }
  return [...byId.values()].sort(newestErratumFirst);
}
