import { z } from "zod";
import { isRecord } from "@shared/lib/type-guards";
import { YieldCoinCohortSchema, YieldPublicationMetadataSchema, type YieldCoinCohort } from "@shared/types/yield";
import { runFencedBestEffort } from "./db";
import { getCache, MATCHING_CACHE_VERSION_KEY_SQL } from "./db-cache";
import { parseJsonObjectWithSchema } from "./json-parse";

export const YIELD_RANKINGS_VERSION_KEY = "yield-rankings:v2";
export const YIELD_RANKINGS_READ_KEYS = [YIELD_RANKINGS_VERSION_KEY, "yield-rankings"] as const;

export function readYieldRankingsCache(db: D1Database) {
  return getCache(db, "yield-rankings", undefined, YIELD_RANKINGS_VERSION_KEY);
}

/** Only an admitted publication can lend its cache row clock to a response. */
export function admitYieldPublication(payload: unknown, rowUpdatedAt: number | undefined) {
  if (!isRecord(payload) || rowUpdatedAt == null || !Number.isSafeInteger(rowUpdatedAt)
    || rowUpdatedAt <= 0 || payload.updatedAt !== rowUpdatedAt) return null;
  const publication = YieldPublicationMetadataSchema.safeParse(payload.publication).data;
  if (!publication?.generationId?.trim() || publication.status !== "published" || publication.schemaVersion !== 1
    || publication.updatedAt !== rowUpdatedAt || publication.cutoffAt == null || publication.cutoffAt <= 0) return null;
  return publication;
}

const COHORT_CACHE_KEY = "yield-rankings:coin-cohort:v3";
const COHORT_LEASE_KEY = `${COHORT_CACHE_KEY}:lease`;
export const YIELD_COHORT_LAST_EXPIRY_CACHE_KEY = "yield-rankings:coin-cohort:last-expiry";

type YieldCoinCache = { value: string; updatedAt: number };

// SQLite trim defaults to ASCII space. Match the whitespace removed by String.trim().
const JS_WHITESPACE_SQL = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";

export const YIELD_SERVED_CACHE_KEY_SQL = `(
                SELECT COALESCE(version.key, base.key) FROM cache AS base
                LEFT JOIN cache AS version ON version.key = '${YIELD_RANKINGS_VERSION_KEY}' AND version.updated_at = base.updated_at
                WHERE base.key = 'yield-rankings')`;

// The served generation is the one the rankings endpoint would serve: the
// publication contract (published status, schema version, finite clocks) plus
// the endpoint's payload-vs-row clock identity. A staged, failed, incomplete
// or clock-mismatched envelope resolves to NULL, never to its generation ID.
export const YIELD_SERVED_GENERATION_SQL = `(
              SELECT CASE WHEN NOT json_valid(value) THEN NULL
                          WHEN json_type(value, '$.publication.generationId') = 'text'
                           AND trim(json_extract(value, '$.publication.generationId'), ${JS_WHITESPACE_SQL}) != ''
                           AND json_extract(value, '$.publication.status') = 'published'
                           AND json_type(value, '$.publication.schemaVersion') IN ('integer', 'real')
                           AND json_extract(value, '$.publication.schemaVersion') = 1
                           AND json_type(value, '$.publication.updatedAt') IN ('integer', 'real')
                           AND json_type(value, '$.publication.cutoffAt') IN ('integer', 'real')
                           AND json_extract(value, '$.publication.cutoffAt') <= ${Number.MAX_VALUE}
                           AND json_extract(value, '$.publication.cutoffAt') > 0
                           AND typeof(updated_at) = 'integer'
                           AND updated_at BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
                           AND json_type(value, '$.updatedAt') IN ('integer', 'real')
                           AND json_extract(value, '$.updatedAt') = updated_at
                           AND json_extract(value, '$.publication.updatedAt') = updated_at
                          THEN json_extract(value, '$.publication.generationId') END
              FROM cache WHERE key = ${YIELD_SERVED_CACHE_KEY_SQL})`;

export async function readYieldFreshnessAge(db: D1Database, now: number): Promise<number | null> {
  const row = await db.prepare("SELECT (? - MAX(updated_at)) as age FROM yield_data WHERE is_best = 1 AND (publication_generation_id IS NULL OR publication_state = 'published')")
    .bind(now)
    .first<{ age: number | null }>();
  return row?.age ?? null;
}

/** Read the published envelope and one complete row without transferring the cohort. */
export function readYieldRankingsCoinCache(db: D1Database, stablecoinId: string): Promise<YieldCoinCache | null> {
  // SAFETY: the version selector is static and the requested coin is bound.
  return db.prepare(`SELECT CASE WHEN json_valid(c.value) THEN CASE WHEN json_type(c.value) = 'object' AND json_type(c.value, '$.rankings') = 'array' THEN json_set(c.value, '$.rankings', json((
      SELECT json_group_array(json(r.value)) FROM json_each(c.value, '$.rankings') AS r
      WHERE json_extract(r.value, '$.id') = ?
    ))) ELSE c.value END ELSE c.value END AS value, c.updated_at AS updatedAt
    FROM cache AS c WHERE c.key = ${MATCHING_CACHE_VERSION_KEY_SQL}`)
    .bind(stablecoinId, ...YIELD_RANKINGS_READ_KEYS).first<YieldCoinCache>();
}

/** SQL selects only the requested comparator result, never the whole census. */
export async function readYieldCoinCohort(db: D1Database, stablecoinId: string, signature: string | null, now: number): Promise<YieldCoinCohort | null> {
  const scopedValueSql = `json_set(value, '$.rankings', json((
    SELECT json_group_array(json(r.value)) FROM json_each(c.value, '$.rankings') r
    WHERE json_extract(r.value, '$.id') = ?
  )))`;
  const row = await db.prepare(`SELECT ${scopedValueSql} AS value FROM cache c WHERE key = ? AND json_valid(value)
      ${signature === null ? "" : "AND json_extract(value, '$.signature') = ?"}
      AND json_extract(value, '$.assessedAt') <= ?
      AND json_extract(value, '$.validUntil') > ?`)
    .bind(stablecoinId, COHORT_CACHE_KEY, ...(signature === null ? [] : [signature]), now, now).first<{ value: string }>();
  if (!row) return null;
  const parsed = YieldCoinCohortSchema.safeParse(JSON.parse(row.value));
  if (parsed.success) return parsed.data;
  // Remove only the invalid derivative actually inspected. A concurrent valid
  // replacement or active build lease must survive this repair admission.
  await db.prepare(`DELETE FROM cache AS c WHERE key = ? AND json_valid(value)
    AND ${scopedValueSql} = ?`).bind(COHORT_CACHE_KEY, stablecoinId, row.value).run();
  return null;
}

/** A durable pre-build lease coalesces different cold coin URLs across isolates. */
export async function claimYieldCoinCohort(
  db: D1Database,
  signature: string,
  owner: string,
  now: number,
): Promise<{ leaseUntil: number } | null> {
  const leaseUntil = now + 30;
  const value = JSON.stringify({ signature, owner, leaseUntil });
  const claimed = await db.prepare(`INSERT INTO cache (key, value, updated_at) SELECT ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM cache c WHERE c.key = ? AND json_valid(c.value)
      AND json_extract(c.value, '$.signature') = ?
      AND json_extract(c.value, '$.assessedAt') <= ? AND json_extract(c.value, '$.validUntil') > ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE NOT json_valid(cache.value) OR COALESCE(json_extract(cache.value, '$.leaseUntil'), 0) <= ?
    RETURNING key`).bind(COHORT_LEASE_KEY, value, now, COHORT_CACHE_KEY, signature, now, now, now).first<{ key: string }>();
  return claimed !== null ? { leaseUntil } : null;
}

const YieldCoinCohortLeaseSchema = z.object({ signature: z.string(), owner: z.string(), leaseUntil: z.number() });

/**
 * Read only the pre-build lease for diagnostics, never the published cohort.
 */
export async function readYieldCoinCohortLease(
  db: D1Database,
): Promise<{ signature: string; owner: string; leaseUntil: number } | null> {
  const row = await db.prepare(`SELECT value FROM cache WHERE key = ? AND json_valid(value)
    AND json_type(value, '$.owner') = 'text' AND json_type(value, '$.leaseUntil') = 'integer'`)
    .bind(COHORT_LEASE_KEY).first<{ value: string }>();
  if (!row) return null;
  return parseJsonObjectWithSchema(row.value, YieldCoinCohortLeaseSchema);
}

export async function publishYieldCoinCohort(db: D1Database, owner: string, cohort: YieldCoinCohort): Promise<void> {
  const admitted = YieldCoinCohortSchema.parse(cohort);
  const published = await db.prepare(`INSERT INTO cache (key, value, updated_at)
    SELECT ?, ?, ? FROM cache WHERE key = ? AND json_valid(value)
      AND json_extract(value, '$.owner') = ? AND json_extract(value, '$.signature') = ?
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    RETURNING key`)
    .bind(COHORT_CACHE_KEY, JSON.stringify(admitted), admitted.assessedAt, COHORT_LEASE_KEY, owner, admitted.signature)
    .first<{ key: string }>();
  if (!published) throw new Error("Yield coin cohort preparation lease lost");
}

export async function releaseYieldCoinCohort(db: D1Database, owner: string): Promise<void> {
  await runFencedBestEffort(db.prepare(`DELETE FROM cache WHERE key = ? AND json_valid(value)
    AND json_extract(value, '$.owner') = ?`).bind(COHORT_LEASE_KEY, owner), "owner-scoped-cleanup");
}
