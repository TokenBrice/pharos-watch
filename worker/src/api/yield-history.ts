import { isLegacyDeterministicOnChainSourceKey } from "../lib/yield-config/yield-history-identity-transitions";
import { isReviewedPublishedYieldSourceExcluded } from "../lib/yield-config/yield-opportunity-exclusions";
import { YieldTypeSchema } from "@shared/types/yield-vocabulary";
import { buildMethodologyEnvelope } from "../lib/api-methodology";
import { parseStablecoinHistoryQuery } from "../lib/api-history";
import { jsonResponseWithHeaders, errorResponse } from "../lib/api-response";
import { addFreshnessHeaders, buildFreshnessMeta, getLatestSuccessfulCronTimestampResult } from "../lib/api-freshness";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { readYieldRankingsCoinCache } from "../lib/yield-rankings-coin-cache";
import { buildOnChainSourceKey, isOnChainBootstrapYieldSeed, parseYieldWarningSignals } from "../lib/yield-utils";
import { resolveYieldSourceUrl } from "../lib/yield-source-links";
import { logMalformedJsonPath } from "../lib/json-decode-observability";
import { logWorkerEventArgs } from "../lib/structured-log";
import { parseJson } from "../lib/json-parse";
import { isSuppressedYieldHistoryRow } from "../lib/yield-history-ownership-handoffs";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { getCacheRatioThresholds } from "@shared/lib/status-thresholds";
import { isRecord } from "@shared/lib/type-guards";
import { YIELD_HISTORY_RAW_DAYS } from "@shared/lib/yield-history-policy";
import { STABLECOIN_HISTORY_QUERY_CONTRACTS } from "@shared/lib/api-query-history";
import {
  YIELD_BENCHMARK_KEY_CURRENCY,
  normalizeYieldSourceRisk,
  YieldPysInputsAtPublishSchema,
  type YieldPysInputsAtPublish,
  type YieldPublicationMetadata,
  type YieldSourceRisk,
} from "@shared/types/yield";
import { computePYS } from "@shared/lib/yield-scoring";
import {
  YIELD_METHODOLOGY_CHANGELOG_PATH,
  YIELD_METHODOLOGY_VERSION,
  YIELD_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/constants";interface YieldHistoryRow {
  recorded_at: number;
  apy: number;
  apy_base: number | null;
  apy_reward: number | null;
  exchange_rate: number | null;
  source_tvl_usd: number | null;
  warning_signals: string | null;
  source_key: string | null;
  yield_source: string | null;
  yield_type: string | null;
  data_source: string | null;
  is_best: number | null;
  publication_generation_id?: string | null;
  pys_at_publish?: number | null;
  safety_at_publish?: number | null;
  variance_at_publish?: number | null;
  pys_inputs_at_publish?: string | null;
}

function buildSourceRiskLookupKey(generationId: string, stablecoinId: string, sourceKey: string): string {
  return `${generationId}\u0000${stablecoinId}\u0000${sourceKey}`;
}

type ParsedYieldRankingsCache =
  | { status: "ok"; payload: Record<string, unknown> }
  | { status: "missing" | "parse-error" | "invalid-shape"; payload: null };

function parseYieldRankingsCache(cached: { value: string } | null): ParsedYieldRankingsCache {
  if (!cached) return { status: "missing", payload: null };
  const parsed = parseJson(cached.value);
  if (!parsed.ok) return { status: "parse-error", payload: null };
  if (!isRecord(parsed.value)) return { status: "invalid-shape", payload: null };
  return { status: "ok", payload: parsed.value };
}

function extractYieldRankingsPublishedCutoff(
  parsed: ParsedYieldRankingsCache,
): { status: "ok"; updatedAt: number } | { status: "missing" | "parse-error" | "invalid-shape"; updatedAt: null } {
  if (parsed.status !== "ok") return { status: parsed.status, updatedAt: null };
  const updatedAt = parsed.payload.updatedAt;
  return typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0
    ? { status: "ok", updatedAt }
    : { status: "invalid-shape", updatedAt: null };
}

function buildYieldHistorySourceRiskLookup(payload: Record<string, unknown> | null): Map<string, YieldSourceRisk | null> {
  const lookup = new Map<string, YieldSourceRisk | null>();
  if (!payload || !Array.isArray(payload.rankings)) return lookup;
  const rootPublication = isRecord(payload.publication) ? payload.publication : null;
  const rootGenerationId = typeof rootPublication?.generationId === "string" ? rootPublication.generationId : null;

  for (const row of payload.rankings) {
    if (!isRecord(row)) continue;
    const stablecoinId = typeof row.id === "string" ? row.id : null;
    const generationId =
      typeof row.publicationGenerationId === "string" ? row.publicationGenerationId : rootGenerationId;
    const provenance = isRecord(row.provenance) ? row.provenance : null;
    const sourceKey = typeof provenance?.sourceKey === "string" ? provenance.sourceKey : null;
    if (stablecoinId && generationId && sourceKey && Object.prototype.hasOwnProperty.call(row, "sourceRisk")) {
      lookup.set(
        buildSourceRiskLookupKey(generationId, stablecoinId, sourceKey),
        normalizeYieldSourceRisk(row.sourceRisk),
      );
    }

    if (!stablecoinId || !generationId || !Array.isArray(row.altSources)) continue;
    for (const alt of row.altSources) {
      if (!isRecord(alt) || typeof alt.sourceKey !== "string" || !Object.prototype.hasOwnProperty.call(alt, "sourceRisk")) continue;
      lookup.set(
        buildSourceRiskLookupKey(generationId, stablecoinId, alt.sourceKey),
        normalizeYieldSourceRisk(alt.sourceRisk),
      );
    }
  }

  return lookup;
}

function extractYieldPublicationMetadata(
  payload: Record<string, unknown> | null,
  cached: { updatedAt: number } | null,
): YieldPublicationMetadata | null {
  if (!payload || !cached || !isRecord(payload.publication)) return null;
  const publication = payload.publication;
  const generationId = typeof publication.generationId === "string" ? publication.generationId : null;
  const status = publication.status === "published" ? "published" : null;
  if (!generationId || !status) return null;
  const updatedAt =
    typeof publication.updatedAt === "number" && Number.isFinite(publication.updatedAt)
      ? publication.updatedAt
      : cached.updatedAt;
  const cutoffAt =
    typeof publication.cutoffAt === "number" && Number.isFinite(publication.cutoffAt)
      ? publication.cutoffAt
      : updatedAt;
  const schemaVersion =
    typeof publication.schemaVersion === "number" && Number.isFinite(publication.schemaVersion)
      ? Math.floor(publication.schemaVersion)
      : 1;
  return {
    generationId,
    updatedAt,
    cutoffAt,
    schemaVersion,
    status,
  };
}

function normalizeHistorySourceKey(stablecoinId: string, row: YieldHistoryRow, mode: "best" | "source"): string {
  const sourceKey = row.source_key ?? "legacy-best";
  if (
    mode === "best" &&
    row.data_source === "onchain" &&
    isLegacyDeterministicOnChainSourceKey(stablecoinId, sourceKey)
  ) {
    return buildOnChainSourceKey(stablecoinId);
  }
  return sourceKey;
}

/**
 * Replay `computePYS` from a stored publish-time snapshot and report whether it
 * reproduces `pysAtPublish` (B4). A row the publisher left NR carries no number
 * to reproduce; a v8.42 snapshot predates the USD hurdle re-base, so a non-USD
 * row legitimately cannot be reproduced from it; anything else that fails to
 * reproduce is a current producer defect.
 */
function classifyPysReproducibility(
  inputs: YieldPysInputsAtPublish,
  pysAtPublish: number | null,
): "exact" | "not-scored" | "legacy-partial" | "invalid" {
  // NR rows are gated on evidence the snapshot does not carry (freshness), so
  // their snapshot is unverifiable rather than non-reproducible.
  if (pysAtPublish == null) return "not-scored";
  const benchmarkCurrency = YIELD_BENCHMARK_KEY_CURRENCY[inputs.benchmarkKey];
  const replayed = computePYS({
    apy30d: inputs.apy30d,
    safetyScore: inputs.safetyScore,
    apyVarianceScore: inputs.varianceScore,
    scalingFactor: inputs.scalingFactor,
    benchmarkRate: inputs.benchmarkRate,
    benchmarkCurrency,
    usdBenchmarkRate: inputs.usdBenchmarkRate ?? null,
    sourceRiskPenalty: inputs.sourceRiskPenalty,
  });
  if (replayed === pysAtPublish) return "exact";
  if (inputs.usdBenchmarkRate == null && benchmarkCurrency !== "USD") return "legacy-partial";
  return "invalid";
}

/**
 * GET /api/yield-history?stablecoin=<id>&days=<n>&mode=best&sourceKey=<key>
 * Returns historical yield data points for a given stablecoin.
 *
 * - default mode (`best`) returns the historically selected best source rows
 * - `sourceKey=<key>` returns source-specific history for that key
 */
export const handleYieldHistory = async (db: D1Database, url: URL): Promise<Response> => {
    const parsed = parseStablecoinHistoryQuery(url, STABLECOIN_HISTORY_QUERY_CONTRACTS.yield);
    if (parsed instanceof Response) {
      return parsed;
    }

    const requestedMode = url.searchParams.get("mode")?.trim() ?? "best";
    if (requestedMode !== "best" && requestedMode !== "source") {
      return errorResponse(400, "Invalid mode: expected 'best' or 'source'");
    }
    const sourceKey = url.searchParams.get("sourceKey")?.trim() ?? null;
    const mode = sourceKey ? "source" : requestedMode;
    if (mode === "source" && !sourceKey) {
      return errorResponse(400, "Missing ?sourceKey= parameter for source history mode");
    }

    const rankingsCache = await readYieldRankingsCoinCache(db, parsed.stablecoinId);
    const parsedRankingsCache = parseYieldRankingsCache(rankingsCache);
    const rankingsPayload = parsedRankingsCache.payload;
    const publication = extractYieldPublicationMetadata(rankingsPayload, rankingsCache);
    const sourceRiskByHistoryKey = buildYieldHistorySourceRiskLookup(rankingsPayload);
    const publishedCutoffResult = extractYieldRankingsPublishedCutoff(parsedRankingsCache);
    const publishedCutoffLookup =
      publishedCutoffResult.status === "ok"
        ? { timestamp: publishedCutoffResult.updatedAt, status: "ok" as const }
        : await getLatestSuccessfulCronTimestampResult(db, "sync-yield-data");
    const fallbackPublishedCutoff = rankingsCache?.updatedAt ?? 0;
    const publishedCutoff =
      publishedCutoffResult.status === "ok"
        ? (publication?.cutoffAt ?? publishedCutoffResult.updatedAt)
        : (publishedCutoffLookup.timestamp ?? fallbackPublishedCutoff);
    const authorityUnavailable = publishedCutoffResult.status !== "ok" &&
      (publishedCutoffLookup.status === "lookup_failed" || publishedCutoffLookup.timestamp == null);
    // The published cutoff bounds both history windows, so a 0 (neither the
    // cached payload nor the cron timestamp was readable) would silently serve an
    // empty history with HTTP 200. Skip the cap and say so instead (C19).
    const publishedCutoffCap =
      publishedCutoff > 0 ? publishedCutoff : Number.MAX_SAFE_INTEGER;
    const freshnessWarning =
      publishedCutoffLookup.status === "lookup_failed"
        ? "Yield history freshness lookup failed; falling back to cache metadata."
        : publishedCutoff > 0
          ? null
          : "Yield history published cutoff unavailable; serving history without the published cutoff cap.";

    if (publishedCutoffResult.status === "parse-error" || publishedCutoffResult.status === "invalid-shape") {
      logMalformedJsonPath({
        scope: "api",
        owner: "yield-history",
        context: "yield-rankings.updatedAt",
        reason: publishedCutoffResult.status,
        source: "cache:yield-rankings",
        updatedAt: rankingsCache?.updatedAt ?? null,
        extra: {
          fallbackCutoff: publishedCutoff,
          lookupStatus: publishedCutoffLookup.status,
        },
      });
    }

    const publicationFilter = "AND (publication_generation_id IS NULL OR publication_state = 'published')";
    const rawCutoff = Math.max(parsed.cutoff, publishedCutoffCap - YIELD_HISTORY_RAW_DAYS * 24 * 60 * 60);
    const historyColumns =
      "recorded_at, apy, apy_base, apy_reward, exchange_rate, source_tvl_usd, warning_signals, source_key, yield_source, yield_type, data_source, is_best, publication_generation_id, pys_at_publish, safety_at_publish, variance_at_publish, pys_inputs_at_publish";

    const sourceSelection = mode === "source" ? "source_key = ?" : "is_best = 1";
    const sql = `SELECT /* pharos:yield-history:${mode}-window-tiered */ * FROM (
             SELECT ${historyColumns}
               FROM yield_history_daily
              WHERE stablecoin_id = ? AND snapshot_date >= ? AND snapshot_date <= ?
                AND recorded_at >= ? AND recorded_at < ? AND ${sourceSelection}
                ${publicationFilter}
             UNION ALL
             SELECT ${historyColumns}
               FROM yield_history h
              WHERE stablecoin_id = ? AND recorded_at >= ? AND recorded_at <= ? AND ${sourceSelection}
                ${publicationFilter}
                AND (
                  recorded_at >= ?
                  OR NOT EXISTS (
                    SELECT 1 FROM yield_history_daily d
                     WHERE d.stablecoin_id = h.stablecoin_id
                       AND d.source_key = h.source_key
                       AND d.snapshot_date = CAST(h.recorded_at / 86400 AS INTEGER) * 86400
                  )
                )
           ) ORDER BY recorded_at ASC`;
    const sourceBinds = mode === "source" ? [sourceKey] : [];
    const result = await db
      .prepare(sql)
      .bind(
        parsed.stablecoinId,
        Math.floor(parsed.cutoff / 86400) * 86400,
        Math.floor(rawCutoff / 86400) * 86400,
        parsed.cutoff,
        rawCutoff,
        ...sourceBinds,
        parsed.stablecoinId,
        parsed.cutoff,
        publishedCutoffCap,
        ...sourceBinds,
        rawCutoff,
      )
      .all<YieldHistoryRow>();

    let previousSourceKey: string | null = null;
    let previousIsBest: boolean | null = null;
    let invalidPysSnapshotCount = 0;
    const invalidPysSnapshotSamples: string[] = [];
    const history = (result.results ?? [])
      .filter(
        (row) => !isSuppressedYieldHistoryRow(parsed.stablecoinId, row.source_key) && !isOnChainBootstrapYieldSeed(row),
      )
      .map((row) => {
        const normalizedSourceKey = normalizeHistorySourceKey(parsed.stablecoinId, row, mode);
        const sourceRiskKey = row.publication_generation_id
          ? buildSourceRiskLookupKey(row.publication_generation_id, parsed.stablecoinId, normalizedSourceKey)
          : null;
        const hasSourceRisk = sourceRiskKey != null && sourceRiskByHistoryKey.has(sourceRiskKey);
        const sourceRisk = sourceRiskKey != null ? sourceRiskByHistoryKey.get(sourceRiskKey) : undefined;
        const isBest = row.is_best === 1;
        // Best mode: the canonical series changed source. Source mode: every
        // row carries the requested sourceKey, so a canonical switch is
        // observable only as this source gaining/losing the is_best slot —
        // mark both boundaries so the chart can mark what the switch ledger
        // lists (E18).
        const sourceSwitch =
          mode === "best"
            ? previousSourceKey != null && previousSourceKey !== normalizedSourceKey
            : previousIsBest != null && previousIsBest !== isBest;
        previousSourceKey = normalizedSourceKey;
        previousIsBest = isBest;

        const pysAtPublish =
          typeof row.pys_at_publish === "number" && Number.isFinite(row.pys_at_publish)
            ? row.pys_at_publish
            : row.pys_at_publish === null
              ? null
              : undefined;
        const safetyAtPublish =
          typeof row.safety_at_publish === "number" && Number.isFinite(row.safety_at_publish)
            ? row.safety_at_publish
            : row.safety_at_publish === null
              ? null
              : undefined;
        const varianceAtPublish =
          typeof row.variance_at_publish === "number" && Number.isFinite(row.variance_at_publish)
            ? row.variance_at_publish
            : row.variance_at_publish === null
              ? null
              : undefined;
        let pysInputsAtPublish = null;
        const hasPysInputs = row.pys_inputs_at_publish != null;
        if (hasPysInputs) {
          const parsedJson = parseJson(row.pys_inputs_at_publish!);
          const parsedInputs = parsedJson.ok
            ? YieldPysInputsAtPublishSchema.safeParse(parsedJson.value)
            : null;
          pysInputsAtPublish = parsedInputs?.success ? parsedInputs.data : null;
        }
        const pysReproducibility =
          pysInputsAtPublish == null
            ? (hasPysInputs ? "invalid" as const : "legacy-partial" as const)
            : classifyPysReproducibility(pysInputsAtPublish, pysAtPublish ?? null);
        if (pysReproducibility === "invalid") {
          invalidPysSnapshotCount += 1;
          if (invalidPysSnapshotSamples.length < 5) {
            invalidPysSnapshotSamples.push(
              `${row.source_key ?? normalizedSourceKey}@${row.recorded_at}`,
            );
          }
        }

        const warningSignals = parseYieldWarningSignals(row.warning_signals);
        return {
          date: row.recorded_at,
          apy: row.apy,
          apyBase: row.apy_base,
          apyReward: row.apy_reward,
          exchangeRate: row.exchange_rate,
          sourceTvlUsd: row.source_tvl_usd,
          warningSignals: warningSignals ?? [],
          ...(warningSignals == null ? { warningSignalsStatus: "unreadable" as const } : {}),
          sourceKey: normalizedSourceKey,
          yieldSource: row.yield_source,
          yieldSourceUrl: resolveYieldSourceUrl({
            stablecoinId: parsed.stablecoinId,
            sourceKey: normalizedSourceKey,
            yieldSource: row.yield_source,
          }),
          // A legacy or unknown stored type is unavailable, not a reason to fail
          // the whole history response for this coin.
          yieldType: row.yield_type == null ? null : (YieldTypeSchema.safeParse(row.yield_type).data ?? null),
          dataSource: row.data_source,
          isBest: row.is_best === 1,
          publicationGenerationId: row.publication_generation_id ?? null,
          ...(hasSourceRisk ? { sourceRisk: sourceRisk ?? null } : {}),
          sourceSwitch,
          ...(pysAtPublish !== undefined ? { pysAtPublish } : {}),
          ...(safetyAtPublish !== undefined ? { safetyAtPublish } : {}),
          ...(varianceAtPublish !== undefined ? { varianceAtPublish } : {}),
          pysInputsAtPublish,
          pysReproducibility,
        };
      });

    if (invalidPysSnapshotCount > 0) {
      logWorkerEventArgs(
        "api",
        "warn",
        `[yield-history] ${invalidPysSnapshotCount} published snapshot(s) are unreadable, invalid, or do not replay to pys_at_publish`
          + ` stablecoin=${parsed.stablecoinId}`
          + ` samples=${invalidPysSnapshotSamples.join(",")}`,
      );
    }

    const latestHistoryTimestamp =
      history.length > 0
        ? Math.max(...history.map((row) => (typeof row.date === "number" ? row.date : 0)))
        : publishedCutoff;

    const latest = history[history.length - 1] ?? null;
    const current = isReviewedPublishedYieldSourceExcluded(parsed.stablecoinId, latest?.sourceKey)
      ? null
      : latest;
    const interval = CRON_INTERVALS["sync-yield-data"];
    const clockUnavailable = publishedCutoff <= 0;
    const assessedAtSec = Math.floor(Date.now() / 1000);
    const yieldBands = getCacheRatioThresholds("yield-data");
    // Neither the cache row nor confirmed cron output established a clock: the
    // verdict stays stale, but no timestamp or age may be invented from zero.
    const freshness = clockUnavailable
      ? {
          updatedAt: null,
          ageSeconds: null,
          assessedAt: assessedAtSec,
          freshBudgetSec: interval * yieldBands.degraded,
          degradedBudgetSec: interval * yieldBands.stale,
          status: "stale" as const,
        }
      : buildFreshnessMeta(publishedCutoff, interval, "yield-data", { assessedAt: assessedAtSec });
    const cutoffUnavailable = authorityUnavailable || clockUnavailable;
    const freshnessMeta = {
      ...freshness,
      status: cutoffUnavailable ? "stale" as const : freshness.status,
      reason: cutoffUnavailable ? "publication-cutoff-unavailable"
        : freshness.ageSeconds == null ? "future-timestamp"
          : freshness.status !== "fresh" ? "yield-publication-age" : null,
    };
    const responseHeaders: Record<string, string> = clockUnavailable
      ? {
          "X-Data-Age": "unavailable",
          "X-Data-Updated-At": "unknown",
          "X-Data-Freshness-Budget": String(freshnessMeta.freshBudgetSec),
        }
      : addFreshnessHeaders({ "Cache-Control": CACHE_PROFILES.slow }, publishedCutoff, interval, freshnessMeta);
    // A fallback cap can bound the query without establishing publication freshness.
    if (freshnessMeta.reason === "publication-cutoff-unavailable" || freshnessMeta.reason === "yield-publication-age") {
      responseHeaders["Cache-Control"] = "no-store";
      responseHeaders["X-Data-Freshness"] = freshnessMeta.status;
      responseHeaders["X-Data-Freshness-Reason"] = freshnessMeta.reason;
      responseHeaders.Warning = `110 - "Yield publication ${freshnessMeta.status} (${freshnessMeta.reason})"`;
    }
    const methodology = buildMethodologyEnvelope({
      version: YIELD_METHODOLOGY_VERSION,
      versionLabel: YIELD_METHODOLOGY_VERSION_LABEL,
      currentVersion: YIELD_METHODOLOGY_VERSION,
      currentVersionLabel: YIELD_METHODOLOGY_VERSION_LABEL,
      changelogPath: YIELD_METHODOLOGY_CHANGELOG_PATH,
      asOf: latestHistoryTimestamp,
    });

    return jsonResponseWithHeaders(
      {
        current,
        history,
        _meta: freshnessMeta,
        ...(freshnessWarning ? { warning: freshnessWarning } : {}),
        ...(publication ? { publication } : {}),
        methodology: {
          ...methodology,
          // No cutoff and an empty history leave the methodology as-of
          // unestablished; a zero would be read as an epoch-backed clock.
          asOf: latestHistoryTimestamp > 0 ? latestHistoryTimestamp : null,
        },
      },
      responseHeaders,
    );
  };
