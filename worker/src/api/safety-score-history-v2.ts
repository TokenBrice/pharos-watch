import { handleStablecoinHistoryRequest } from "../lib/api-history";
import { errorResponse } from "../lib/api-response";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { STABLECOIN_HISTORY_QUERY_CONTRACTS } from "@shared/lib/api-query-history";
import { classifySafetyScoreBoundaryCause } from "@shared/lib/safety-score-boundary-cause";
import {
  SafetyScoreHistoryPointSchema,
  SafetyScoreHistoryV2PointSchema,
  SafetyScoreHistoryV2ResponseSchema,
  type SafetyScoreHistoryPoint,
  type SafetyScoreHistoryV2Point,
} from "@shared/types/safety-score-history";
import type { SafetyScorePublicationIdentity } from "@shared/types/safety-score-publication";
import { safetyScoreHistoryHeaders } from "./safety-score-history";
import {
  fetchPriorSafetyScoreHistoryV2Row,
  fetchSafetyScoreHistoryV2Rows,
  fetchUnmatchedSafetyScoreLegacyRows,
  safetyScoreHistoryIdentityFromV2Row,
  type SafetyScoreHistoryV2Row,
} from "../lib/safety-score-history-v2";

class AllSafetyScoreHistoryRowsMalformedError extends Error {}

function mapSafetyScoreHistoryV2Row(row: SafetyScoreHistoryV2Row): SafetyScoreHistoryV2Point | null {
  try {
    const parsed = SafetyScoreHistoryV2PointSchema.safeParse({
      date: row.recorded_at,
      grade: row.grade,
      score: row.score,
      prevGrade: row.prev_grade,
      prevScore: row.prev_score,
      transitionKind: row.transition_kind,
      safetyScoreIdentity: safetyScoreHistoryIdentityFromV2Row(row),
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Boundary-aware, identity-rich history. The legacy endpoint remains the V8
 * compatibility projection and intentionally omits these boundary rows.
 * `legacyHistory` adds the unmatched pre-V2 rows; a row that fails the point
 * schema is dropped and counted in `malformedRows`.
 */
export const handleSafetyScoreHistoryV2 = async (db: D1Database, url: URL): Promise<Response> => {
  try {
    return await handleStablecoinHistoryRequest(db, url, {
      query: STABLECOIN_HISTORY_QUERY_CONTRACTS.safetyScore,
      cacheControl: CACHE_PROFILES.slow,
      fetchRows: async ({ db: database, stablecoinId, cutoff }) => {
        return fetchSafetyScoreHistoryV2Rows(database, stablecoinId, cutoff);
      },
      mapRow: mapSafetyScoreHistoryV2Row,
      buildBody: async ({ db: database, stablecoinId, cutoff, rows, history }) => {
        const validCount = history.reduce((count, point) => count + (point !== null ? 1 : 0), 0);
        if (rows.length > 0 && validCount === 0) {
          throw new AllSafetyScoreHistoryRowsMalformedError();
        }
        let priorIdentity: SafetyScorePublicationIdentity | null = null;
        if (history[0]?.transitionKind === "methodology-boundary-baseline") {
          const priorRow = await fetchPriorSafetyScoreHistoryV2Row(database, stablecoinId, cutoff);
          priorIdentity = priorRow ? (mapSafetyScoreHistoryV2Row(priorRow)?.safetyScoreIdentity ?? null) : null;
        }
        const validHistory: SafetyScoreHistoryV2Point[] = [];
        for (let i = 0; i < history.length; i += 1) {
          const point = history[i];
          if (point === null) continue;
          if (point.transitionKind === "methodology-boundary-baseline") {
            const previousIdentity = i === 0
              ? priorIdentity
              : (history[i - 1]?.safetyScoreIdentity ?? null);
            validHistory.push({
              ...point,
              boundaryCause: classifySafetyScoreBoundaryCause(previousIdentity, point.safetyScoreIdentity),
            });
          } else {
            validHistory.push(point);
          }
        }
        const legacyRows = await fetchUnmatchedSafetyScoreLegacyRows(database, stablecoinId, cutoff);
        const legacyHistory = legacyRows.flatMap((row): SafetyScoreHistoryPoint[] => {
          const parsed = SafetyScoreHistoryPointSchema.safeParse({
            date: row.recorded_at,
            grade: row.grade,
            score: row.score,
            prevGrade: row.prev_grade,
            prevScore: row.prev_score,
            methodologyVersion: row.methodology_version,
          });
          return parsed.success ? [parsed.data] : [];
        });
        if (rows.length === 0 && legacyRows.length > 0 && legacyHistory.length === 0) {
          throw new AllSafetyScoreHistoryRowsMalformedError();
        }
        return SafetyScoreHistoryV2ResponseSchema.parse({
          schemaVersion: 2,
          history: validHistory,
          legacyHistory,
          malformedRows: history.length - validHistory.length + legacyRows.length - legacyHistory.length,
        });
      },
      buildHeaders: safetyScoreHistoryHeaders,
    });
  } catch (error) {
    if (error instanceof AllSafetyScoreHistoryRowsMalformedError) {
      return errorResponse(503, "Safety score history is temporarily unavailable");
    }
    throw error;
  }
};
