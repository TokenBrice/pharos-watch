import { usesDefiLlamaPools } from "./yield-pool-dependencies";
import type { YieldRanking, YieldRankingsResponse } from "../types/yield";
import {
  YIELD_RANKING_SUMMARY_ALT_SOURCE_LIMIT,
  YIELD_RANKINGS_SUMMARY_PROJECTION,
  YieldRankingSummaryAltSourceSchema,
  YieldRankingSummaryProvenanceSchema,
  YieldRankingSummarySchema,
  YieldRankingSummarySourceRiskSchema,
  type YieldRankingSummary,
  type YieldRankingSummaryAltSource,
  type YieldRankingSummaryProvenance,
  type YieldRankingSummarySourceRisk,
  type YieldRankingsSummaryResponse,
} from "../types/yield-summary";

// The summary schemas are built with `.pick()` from the detailed ones, so their
// own `.shape` keys ARE the projection field lists. Reading them here keeps the
// runtime copy and the wire schema from drifting (a hand-mirrored list silently
// drops a field the schema still admits). Zod preserves mask/extend order in
// `.shape`, so the emitted key order matches the schema declaration order.
const SUMMARY_PROVENANCE_FIELDS = Object.keys(
  YieldRankingSummaryProvenanceSchema.shape,
) as readonly (keyof YieldRankingSummaryProvenance)[];

// Older Pages clients reject unknown keys, even when the fetch clock is null.
const LEGACY_PROVENANCE_FIELDS = SUMMARY_PROVENANCE_FIELDS.filter(field => field !== "sourceFetchedAt");

const SUMMARY_SOURCE_RISK_FIELDS = Object.keys(
  YieldRankingSummarySourceRiskSchema.shape,
) as readonly (keyof YieldRankingSummarySourceRisk)[];

const SUMMARY_ALT_SOURCE_FIELDS = Object.keys(
  YieldRankingSummaryAltSourceSchema.shape,
) as readonly (keyof YieldRankingSummaryAltSource)[];

const SUMMARY_RANKING_FIELDS = Object.keys(
  YieldRankingSummarySchema.shape,
) as readonly (keyof YieldRankingSummary)[];

function projectProvenance(
  provenance: YieldRanking["provenance"],
  fields: typeof SUMMARY_PROVENANCE_FIELDS,
): YieldRankingSummaryProvenance | null | undefined {
  if (provenance == null) return provenance;
  const projected: Record<string, unknown> = {};
  for (const field of fields) {
    projected[field] = (provenance as Record<string, unknown>)[field];
  }
  return projected as YieldRankingSummaryProvenance;
}

function projectSourceRisk(sourceRisk: YieldRanking["sourceRisk"]): YieldRankingSummarySourceRisk | null | undefined {
  if (sourceRisk == null) return sourceRisk;
  const projected: Record<string, unknown> = {};
  for (const field of SUMMARY_SOURCE_RISK_FIELDS) {
    projected[field] = (sourceRisk as Record<string, unknown>)[field];
  }
  return projected as YieldRankingSummarySourceRisk;
}

function projectAltSource(altSource: YieldRanking["altSources"][number]): YieldRankingSummaryAltSource {
  const projected: Record<string, unknown> = {};
  for (const field of SUMMARY_ALT_SOURCE_FIELDS) {
    projected[field] = (altSource as unknown as Record<string, unknown>)[field];
  }
  return projected as YieldRankingSummaryAltSource;
}

function projectRanking(row: YieldRanking, provenanceFields: typeof SUMMARY_PROVENANCE_FIELDS): YieldRankingSummary {
  // Summary fields that are NOT a straight copy of the same-named detail field.
  // Everything else is copied verbatim off the schema's own key list.
  const derived: Partial<Record<keyof YieldRankingSummary, unknown>> = {
    alternateSourceCount: row.altSources.length,
    // Bounded on purpose: the board counts and labels the alternates, it does not
    // render their full evidence. The count above still reports the true total.
    altSources: row.altSources.slice(0, YIELD_RANKING_SUMMARY_ALT_SOURCE_LIMIT).map(projectAltSource),
    decisionReasonCode: row.decisionLedger?.selectedReasonCode,
    rankDelta: row.rankChangeAttribution?.rankDelta,
    rankChangeDriver: row.rankChangeAttribution?.primaryDriver,
    rankPysDelta: row.rankChangeAttribution?.pysDelta,
    provenance: projectProvenance(row.provenance, provenanceFields),
    sourceRisk: projectSourceRisk(row.sourceRisk),
  };

  const projected: Record<string, unknown> = {};
  for (const field of SUMMARY_RANKING_FIELDS) {
    projected[field] =
      field in derived ? derived[field] : (row as unknown as Record<string, unknown>)[field];
  }
  return projected as YieldRankingSummary;
}

export function projectYieldRankingsSummary(
  payload: YieldRankingsResponse,
  includeSourceClock = true,
): YieldRankingsSummaryResponse {
  const fields = includeSourceClock ? SUMMARY_PROVENANCE_FIELDS : LEGACY_PROVENANCE_FIELDS;
  return {
    projection: YIELD_RANKINGS_SUMMARY_PROJECTION,
    rankings: payload.rankings.map(row => projectRanking(row, fields)),
    riskFreeRate: payload.riskFreeRate,
    benchmarks: payload.benchmarks,
    scalingFactor: payload.scalingFactor,
    medianApy: payload.medianApy,
    updatedAt: payload.updatedAt,
    _meta: payload._meta,
    provenance: payload.provenance && {
      ...payload.provenance, hasDlPoolRows: usesDefiLlamaPools(payload.rankings),
    },
    warnings: payload.warnings,
    publication: payload.publication,
    methodology: payload.methodology,
  };
}
