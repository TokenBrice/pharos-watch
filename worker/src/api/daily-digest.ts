import { addFreshnessHeaders } from "../lib/api-freshness";
import { jsonResponse } from "../lib/api-response";
import { safeJsonParse } from "../lib/api-cache-read";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { DailyDigestResponseSchema } from "@shared/types/digest";
import { NON_BLOCKED_DIGEST_SQL_FILTER, NON_INTERNAL_DIGEST_SQL_FILTER, NON_WEEKLY_DIGEST_SQL_FILTER } from "../lib/digest-sql-filters";
import { selectDigestRiskSignal } from "./digest-risk-summary";
import { selectDigestIntelligence } from "./digest-intelligence-summary";

type DailyDigestRow = {
  digest_text: string;
  digest_title: string | null;
  generated_at: number;
  digest_extended: string | null;
  input_data: string | null;
  edition_number?: number | null;
};

export const handleDailyDigest = async (db: D1Database): Promise<Response> => {
  // Number full non-blocked daily history (including hidden sentinels) with
  // ROW_NUMBER() so edition numbering matches digest-archive and digest-promo,
  // even when a newer hidden sentinel exists or timestamps tie.
  const row = await db.prepare(
    `WITH numbered AS (
       SELECT rowid AS digest_rowid, generated_at, digest_meta,
         ROW_NUMBER() OVER (ORDER BY generated_at ASC, rowid ASC) AS edition_number
       FROM daily_digest
       WHERE (${NON_WEEKLY_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
     ), latest AS (
       SELECT digest_rowid, generated_at, edition_number
       FROM numbered
       WHERE (${NON_INTERNAL_DIGEST_SQL_FILTER})
       ORDER BY generated_at DESC, digest_rowid DESC
       LIMIT 1
     )
     SELECT body.digest_text, body.digest_title, latest.generated_at,
       body.digest_extended, body.input_data, latest.edition_number
     FROM latest LEFT JOIN daily_digest body ON body.rowid = latest.digest_rowid`,
  ).first<DailyDigestRow>();

  if (!row) {
    return jsonResponse(DailyDigestResponseSchema.parse({ digest: null }), {
      headers: {
        "Cache-Control": CACHE_PROFILES.noStore,
        "X-Data-Updated-At": "unknown",
        "X-Data-Age": "unavailable",
        Warning: '199 - "Daily digest has no published edition to date the response"',
      },
    });
  }

  const editionNumber = typeof row.edition_number === "number" && Number.isFinite(row.edition_number)
    ? row.edition_number
    : null;
  const inputData = safeJsonParse(row.input_data, null, `daily-digest:${row.generated_at}:input_data`);
  const intelligence = selectDigestIntelligence(inputData);

  return jsonResponse({
    digest: row.digest_text,
    digestTitle: row.digest_title ?? null,
    digestExtended: row.digest_extended ?? null,
    generatedAt: row.generated_at,
    editionNumber,
    riskSignal: selectDigestRiskSignal(inputData),
    ...intelligence,
  }, {
    headers: addFreshnessHeaders(
      { "Cache-Control": CACHE_PROFILES.standard },
      row.generated_at,
      API_FRESHNESS_MAX_AGE_SEC.dailyDigest,
    ),
  });
};
