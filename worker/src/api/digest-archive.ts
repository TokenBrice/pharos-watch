import { errorResponse, jsonFreshResponse, jsonResponse } from "../lib/api-response";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { formatIsoDate } from "@shared/lib/format";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { isRecord } from "@shared/lib/type-guards";
import type { DigestForwardLookOutcome, DigestNextTrigger, DigestRiskSignal, DigestRiskTapeItem } from "@shared/types/digest";
import { DigestArchiveCursorSchema, DigestSupplyCoverageSchema } from "@shared/types/digest";
import { decodeJsonString } from "../lib/cache-json";
import { DIGEST_META_TYPE_SQL, NON_BLOCKED_DIGEST_SQL_FILTER, NON_INTERNAL_DIGEST_SQL_FILTER } from "../lib/digest-sql-filters";
import { logMalformedJsonPath } from "../lib/json-decode-observability";
import { selectDigestRiskSignal } from "./digest-risk-summary";
import { selectDigestIntelligence } from "./digest-intelligence-summary";

// json_each exposes strings unquoted and booleans as SQL integers. Re-encode
// those scalars without losing their JSON type; containers are already raw JSON.
// Reading the member value (not its path) also preserves last-key-wins behavior
// when legacy captures contain duplicate object keys.
function jsonMemberFragmentSql(alias: string): string {
  return `CASE ${alias}.type
    WHEN 'true' THEN 'true'
    WHEN 'false' THEN 'false'
    WHEN 'object' THEN ${alias}.value
    WHEN 'array' THEN ${alias}.value
    ELSE json_quote(${alias}.value)
  END`;
}

// Project before crossing D1's result boundary: weekly captures contain entire
// daily inputs, but archive risk selection only reads these two nested fields.
// Raw JSON fragments preserve booleans, strings, explicit nulls and absent keys.
// Invalid JSON/primitive roots use tiny representatives with the same decoder
// outcome, so malformed-row diagnostics never require transferring the capture.
function archiveInputSql(table: string): string {
  return `CASE
  WHEN ${table}.input_data IS NULL THEN NULL
  WHEN NOT json_valid(${table}.input_data) THEN '{'
  WHEN json_type(${table}.input_data) = 'array' THEN '[]'
  WHEN json_type(${table}.input_data) != 'object' THEN 'null'
  ELSE (
    SELECT json_group_object(field.key, json(
      CASE WHEN field.key = 'dailyDigests' AND field.type = 'array' THEN (
        SELECT json_group_array(json(
          CASE WHEN entry.type = 'object' THEN (
            SELECT json_group_object(detail.key, json(
              CASE WHEN detail.key = 'inputData' AND detail.type = 'object' THEN (
                SELECT json_group_object(risk.key, json(${jsonMemberFragmentSql("risk")}))
                FROM json_each(detail.value) AS risk
                WHERE risk.key IN ('activeDepegCount', 'topDepegs', 'degradedSources')
              ) ELSE ${jsonMemberFragmentSql("detail")} END
            ))
            FROM json_each(entry.value) AS detail
            WHERE detail.key IN ('date', 'inputData')
          ) ELSE 'null' END
        ))
        FROM json_each(field.value) AS entry
      ) ELSE ${jsonMemberFragmentSql("field")} END
    ))
    FROM json_each(${table}.input_data) AS field
    WHERE field.key IN (
      'stabilityIndex', 'totalMcapUsd', 'supplyCoverage', 'activeDepegCount',
      'topDepegs', 'degradedSources', 'dailyDigests', 'nextTriggers', 'forwardLookOutcomes', 'riskTape'
    )
  )
END`;
}

type DigestArchiveInput = {
  stabilityIndex?: unknown;
  totalMcapUsd?: unknown;
  supplyCoverage?: unknown;
  activeDepegCount?: number | null;
  topDepegs?: unknown[];
  degradedSources?: unknown[];
  dailyDigests?: unknown[];
  nextTriggers?: unknown[];
  forwardLookOutcomes?: unknown[];
  riskTape?: unknown[];
};
type DigestArchiveMeta = {
  llm?: { servedModel?: unknown; copyServedModel?: unknown; attempts?: { servedModel?: unknown }[] };
  type?: string;
  weekStart?: unknown;
  weekEnd?: unknown;
  internal?: unknown;
  editorialStyleVersion?: string;
  editorialStyleHash?: string;
};

function decodeDigestArchiveField<T>(value: string | null, generatedAt: number, context: string): T | null {
  const decoded = decodeJsonString<T, "missing" | "json-parse-failed" | "invalid-shape">(
    value,
    {
      updatedAt: generatedAt,
      missingReason: "missing",
      parseErrorReason: "json-parse-failed",
      normalize: (parsed) => {
        if (typeof parsed !== "object" || parsed === null) {
          return { ok: false, reason: "invalid-shape" };
        }
        return { ok: true, payload: parsed as T };
      },
    },
  );
  if (!decoded.ok && decoded.reason !== "missing") {
    logMalformedJsonPath({
      scope: "api",
      owner: "digest-archive",
      context,
      reason: decoded.reason,
      source: "daily_digest",
      updatedAt: generatedAt,
    });
  }
  return decoded.ok ? decoded.payload : null;
}

export const handleDigestArchive = async (db: D1Database, url?: URL): Promise<Response> => {
  const history = url?.searchParams.get("history");
  const rawCursor = url?.searchParams.get("cursor");
  const completeHistory = history === "all";
  if ((history !== undefined && history !== null && !completeHistory) || (rawCursor !== null && rawCursor !== undefined && !completeHistory)) {
    return errorResponse(400, "Invalid digest archive history mode", { noStore: true });
  }
  const parsedCursor = rawCursor == null ? null : DigestArchiveCursorSchema.safeParse(
    rawCursor.length <= 200 && /^\d+\.\d+\.\d+\.\d+\.\d+$/.test(rawCursor) ? rawCursor.split(".").map(Number) : null,
  );
  if (parsedCursor && !parsedCursor.success) return errorResponse(400, "Invalid digest archive cursor", { noStore: true });
  const cursor = parsedCursor?.success ? parsedCursor.data : null;
  if (cursor && (cursor[2] >= cursor[1] || cursor[4] > cursor[0])) {
    return errorResponse(400, "Invalid digest archive cursor", { noStore: true });
  }
  const rows = await db.prepare(
    // Number full non-blocked history (including sentinels) before keyset
    // pagination. The numbering pass reads only generated_at/rowid/digest_meta,
    // which the daily_digest numbering index covers, so the wide digest body is
    // joined by rowid for the returned page only. The insertion horizon also
    // excludes later backdated inserts.
    `WITH numbered AS (
       SELECT rowid AS archive_id, generated_at, digest_meta,
         ROW_NUMBER() OVER (
           PARTITION BY CASE WHEN ${DIGEST_META_TYPE_SQL} = 'weekly' THEN 'weekly' ELSE 'daily' END
           ORDER BY generated_at ASC, rowid ASC
         ) AS edition_number,
         MAX(CASE WHEN (${NON_INTERNAL_DIGEST_SQL_FILTER}) THEN generated_at END) OVER () AS archive_latest_ts
         ${completeHistory ? ", COUNT(*) OVER () AS archive_total, MAX(rowid) OVER () AS archive_horizon" : ""}
       FROM daily_digest WHERE (${NON_BLOCKED_DIGEST_SQL_FILTER})
         ${cursor ? "AND rowid <= ?" : ""}
     ), page AS (
       SELECT archive_id, generated_at, edition_number, archive_latest_ts
         ${completeHistory ? ", archive_total, archive_horizon" : ""}
       FROM numbered
         ${cursor ? "WHERE (generated_at, archive_id) < (?, ?)" : ""}
       ORDER BY generated_at DESC, archive_id DESC LIMIT 365
     )
     SELECT page.archive_id, body.digest_text, body.digest_title, page.generated_at,
       body.digest_extended, ${archiveInputSql("body")} AS input_data, body.digest_meta,
       page.edition_number, page.archive_latest_ts ${completeHistory ? ", page.archive_total, page.archive_horizon" : ""}
     FROM page LEFT JOIN daily_digest body ON body.rowid = page.archive_id
     ORDER BY page.generated_at DESC, page.archive_id DESC`,
  ).bind(...(cursor ? [cursor[0], cursor[3], cursor[4]] : [])).all<{
    archive_id: number; archive_total: number; archive_horizon: number; archive_latest_ts?: number | null;
    digest_text: string; digest_title: string | null; generated_at: number;
    digest_extended: string | null; input_data: string | null; digest_meta: string | null; edition_number: number;
  }>();
  const pageRows = rows.results ?? [];
  const total = pageRows[0]?.archive_total ?? 0;
  const horizon = cursor?.[0] ?? pageRows[0]?.archive_horizon ?? 0;
  const scanned = (cursor?.[2] ?? 0) + pageRows.length;
  if (cursor && (total !== cursor[1] || pageRows.length === 0 || scanned > total)) {
    return errorResponse(409, "Digest archive changed during traversal; restart from the first page", { noStore: true });
  }
  const last = pageRows[pageRows.length - 1];
  const pagination = completeHistory ? {
    horizon,
    total,
    scanned,
    nextCursor: scanned < total && last
      ? [horizon, total, scanned, last.generated_at, last.archive_id].join(".")
      : null,
  } : undefined;

  const digests = pageRows.map((r) => {
    let psiScore: number | null = null;
    let psiBand: string | null = null;
    let totalMcapUsd: number | null = null;
    let riskSignal: DigestRiskSignal | null = null;
    let nextTriggers: DigestNextTrigger[] | null = null;
    let forwardLookOutcomes: DigestForwardLookOutcome[] | null = null;
    let riskTape: DigestRiskTapeItem[] | null = null;
    const input = decodeDigestArchiveField<DigestArchiveInput>(r.input_data, r.generated_at, "daily_digest.input_data");
    const coverage = DigestSupplyCoverageSchema.safeParse(input?.supplyCoverage);
    const hasZeroObservedCoverage =
      (coverage.success && coverage.data.observedCount === 0)
      || (isRecord(input?.supplyCoverage) && input.supplyCoverage.observedCount === 0);
    if (input) {
      const stability = isRecord(input.stabilityIndex) ? input.stabilityIndex : null;
      psiScore = typeof stability?.score === "number" && Number.isFinite(stability.score) ? stability.score : null;
      psiBand = typeof stability?.band === "string" && stability.band.length > 0 ? stability.band : null;
      totalMcapUsd = typeof input.totalMcapUsd === "number" && Number.isFinite(input.totalMcapUsd)
        && !hasZeroObservedCoverage ? input.totalMcapUsd : null;
      riskSignal = selectDigestRiskSignal(input);
      const intelligence = selectDigestIntelligence(input);
      nextTriggers = intelligence.nextTriggers;
      forwardLookOutcomes = intelligence.forwardLookOutcomes;
      riskTape = intelligence.riskTape;
    }
    let digestType: "daily" | "weekly" = "daily";
    const meta = decodeDigestArchiveField<DigestArchiveMeta>(r.digest_meta, r.generated_at, "daily_digest.digest_meta");
    if (meta?.type === "weekly") {
      digestType = "weekly";
    }
    // Heavy-profile editions record which attempt produced the copy: their
    // last attempt can be an evidence audit or a discarded revision.
    const servedModel = typeof meta?.llm?.copyServedModel === "string"
      ? meta.llm.copyServedModel
      : Array.isArray(meta?.llm?.attempts)
        ? meta.llm.attempts[meta.llm.attempts.length - 1]?.servedModel
        : meta?.llm?.servedModel;
    const isInternal = meta?.internal === true || meta?.internal === 1 || meta?.internal === "true";
    // Legacy rows have no stored style provenance. This display-only marker
    // is computed at the API boundary and is never written back to D1.
    return {
      isInternal,
      ...(typeof servedModel === "string" && servedModel ? { llm: { servedModel } } : {}),
      digestText: r.digest_text,
      digestTitle: r.digest_title ?? null,
      digestExtended: r.digest_extended ?? null,
      generatedAt: r.generated_at,
      psiScore,
      psiBand,
      totalMcapUsd,
      ...(coverage.success ? { supplyCoverage: coverage.data } : {}),
      riskSignal,
      nextTriggers,
      forwardLookOutcomes,
      riskTape,
      digestType,
      ...(meta?.type === "weekly" && isValidIsoDateOnly(meta.weekStart) && isValidIsoDateOnly(meta.weekEnd)
        && meta.weekStart <= meta.weekEnd && meta.weekEnd <= formatIsoDate(r.generated_at)
        ? { weekStart: meta.weekStart, weekEnd: meta.weekEnd } : {}),
      editorialStyleVersion: typeof meta?.editorialStyleVersion === "string" && meta.editorialStyleVersion
        ? meta.editorialStyleVersion : "pre-policy",
      editorialStyleHash: typeof meta?.editorialStyleHash === "string" && meta.editorialStyleHash
        ? meta.editorialStyleHash : "pre-policy",
      editionNumber: r.edition_number,
    };
  });

  const publicDigests = digests
    .filter((d) => !d.isInternal)
    .map(({ isInternal: _isInternal, ...rest }) => rest);

  // Date cursor pages from the newest non-internal edition across the whole
  // archive horizon rather than the oldest page's first row (prevents false
  // stale/no-store headers on Page 2+).
  const archiveLatestTs = typeof pageRows[0]?.archive_latest_ts === "number" && Number.isFinite(pageRows[0].archive_latest_ts)
    ? pageRows[0].archive_latest_ts
    : null;
  const latestTs = archiveLatestTs ?? publicDigests[0]?.generatedAt ?? null;

  if (latestTs == null) {
    // No served edition dates this read. Publish the documented unavailable
    // clock instead of the request second, and keep it out of the edge cache.
    return jsonResponse({ digests: publicDigests, ...(pagination ? { pagination } : {}) }, {
      headers: {
        "Cache-Control": CACHE_PROFILES.noStore,
        "X-Data-Updated-At": "unknown",
        "X-Data-Age": "unavailable",
        Warning: '199 - "Digest archive has no published edition to date the response"',
      },
    });
  }

  return jsonFreshResponse({ digests: publicDigests, ...(pagination ? { pagination } : {}) }, {
    cacheControl: CACHE_PROFILES.standard,
    updatedAt: latestTs,
    maxAgeSec: DAY_SECONDS,
  });
};
