import { addFreshnessHeaders } from "../lib/api-freshness";
import { errorResponse, jsonResponse } from "../lib/api-response";
import { buildMethodologyEnvelope } from "../lib/api-methodology";
import { parseBooleanParam, parseIntParam } from "../lib/api-params";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { decodeJsonString } from "../lib/cache-json";
import { logMalformedJsonPath } from "../lib/json-decode-observability";
import { getConditionBand } from "@shared/lib/psi-policy";
import {
  PSI_METHODOLOGY_CHANGELOG_PATH,
  PSI_METHODOLOGY_VERSION,
  PSI_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/constants";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/registry";
import { toMethodologyVersionLabel } from "@shared/lib/methodology-versions/base";
import { buildPsiChartData, getDisplayedPsi, getPsiBandStreak, upsertPsiHistoryPoint } from "@shared/lib/psi-view-model";
import { getPsiEventScores } from "@shared/lib/psi-events";
import { round1 } from "@shared/lib/math";
import { CoreStablecoinAggregateUniverseSchema } from "@shared/lib/stablecoins/aggregate-universe";
import { loadPsiSampleAverage } from "../lib/psi-sample-projection";

import { isRecord } from "@shared/lib/type-guards";
import { StabilityIndexDailyProvenanceSchema, StabilityIndexReferenceMarketRepairSchema, type StabilityIndexHeadlineAggregates, type StabilityIndexInputDegradation } from "@shared/types/stability";

function readDailyProvenance(value: unknown) {
  const parsed = StabilityIndexDailyProvenanceSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function readReferenceMarketRepair(method: unknown, reason: unknown) {
  return StabilityIndexReferenceMarketRepairSchema.safeParse({
    method, reason: typeof reason === "string" && reason ? reason : "reason-unavailable",
  }).data;
}

function componentAvailability(
  components: Record<string, unknown> | undefined,
  counts?: Record<string, number> | null,
) {
  const componentsUnavailable = (["severity", "breadth", "stressBreadth", "trend"] as const)
    .filter((key) => counts?.[key] === 0 || (components != null && components[key] == null));
  return componentsUnavailable.length > 0 ? { componentsUnavailable } : {};
}

type PsiJsonDecodeReason = "missing" | "json-parse-failed" | "invalid-shape";


function readPsiInputDegradation(snapshot: Record<string, unknown>): StabilityIndexInputDegradation | undefined {
  // R1: an open depeg without any usable price is missing severity input, not zero
  // severity input — the producer counts it instead of letting it vanish from the
  // contributors list, and the count is what makes the omission visible here.
  const unpricedOpenDepegs = typeof snapshot.openDepegsWithoutPrice === "number" &&
    Number.isFinite(snapshot.openDepegsWithoutPrice) && snapshot.openDepegsWithoutPrice > 0
    ? snapshot.openDepegsWithoutPrice
    : 0;
  const supplyUnavailableIds = Array.isArray(snapshot.supplyUnavailableIds)
    ? snapshot.supplyUnavailableIds.filter((id): id is string => typeof id === "string")
    : undefined;
  const carriedSupplyIds = Array.isArray(snapshot.carriedSupplyIds)
    ? snapshot.carriedSupplyIds.filter((id): id is string => typeof id === "string")
    : undefined;
  const trendUnavailableIds = Array.isArray(snapshot.trendUnavailableIds)
    ? snapshot.trendUnavailableIds.filter((id): id is string => typeof id === "string")
    : undefined;
  const degradation: StabilityIndexInputDegradation = {
    dewsUnavailable: snapshot.dewsUnavailable === true,
    dewsFailureReason: typeof snapshot.dewsFailureReason === "string" ? snapshot.dewsFailureReason : null,
    depegEventsUnavailable: snapshot.depegEventsUnavailable === true,
    depegEventsFailureReason:
      typeof snapshot.depegEventsFailureReason === "string" ? snapshot.depegEventsFailureReason : null,
    openDepegNoPrice: unpricedOpenDepegs > 0,
    openDepegsWithoutPrice: unpricedOpenDepegs > 0 ? unpricedOpenDepegs : null,
    ...(supplyUnavailableIds ? { supplyUnavailableIds } : {}),
    ...(carriedSupplyIds ? { carriedSupplyIds } : {}),
    ...(trendUnavailableIds ? { trendUnavailableIds } : {}),
  };

  return (
    degradation.dewsUnavailable
    || degradation.dewsFailureReason != null
    || degradation.depegEventsUnavailable
    || degradation.depegEventsFailureReason != null
    || degradation.openDepegNoPrice
    || (supplyUnavailableIds?.length ?? 0) > 0
    || (carriedSupplyIds?.length ?? 0) > 0
    || (trendUnavailableIds?.length ?? 0) > 0
  )
    ? degradation
    : undefined;
}

function decodePsiObjectField(
  value: string | null,
  updatedAt: number,
  context: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: PsiJsonDecodeReason } {
  const decoded = decodeJsonString<Record<string, unknown>, PsiJsonDecodeReason>(value, {
    updatedAt,
    missingReason: "missing",
    parseErrorReason: "json-parse-failed",
    normalize: (parsed) => {
      if (!isRecord(parsed)) {
        return { ok: false, reason: "invalid-shape" };
      }
      return { ok: true, payload: parsed };
    },
  });

  if (!decoded.ok) {
    logMalformedJsonPath({
      scope: "api",
      owner: "stability-index",
      context,
      reason: decoded.reason,
      source: "stability_index",
      updatedAt,
    });
    return { ok: false, reason: decoded.reason };
  }

  return { ok: true, value: decoded.payload };
}

export const handleStabilityIndex = async (db: D1Database, url: URL): Promise<Response> => {
  const detail = parseBooleanParam(url.searchParams.get("detail"), "detail", false);
  if (detail instanceof Response) return detail;
  const days = url.searchParams.has("days")
    ? parseIntParam(url.searchParams.get("days"), 365, 30, 365, "days", { rangePolicy: "reject" })
    : null;
  if (days instanceof Response) return days;
  if (days !== null && !detail) return errorResponse(400, "days requires detail=true");
  const now = Math.floor(Date.now() / 1000);
  const todayMidnight = bucketUnixSecondsToUtcDay(now);

  // Only parse recent provenance: legacy replay blobs can be large.
  // Bounded detail reads keep rich rows bounded; streaks use a separate thin projection.
  const dailyProvenanceProjection = `CASE WHEN computed_at >= ? THEN
    CASE WHEN json_valid(input_snapshot) THEN
    CASE WHEN json_extract(input_snapshot, '$.source') = 'daily-avg' THEN
      json_object(
        'aggregation', 'all-day',
        'sampleCount', json_extract(input_snapshot, '$.sampleCount'),
        'componentSampleCounts', json_extract(input_snapshot, '$.componentSampleCounts'),
        'methodologyBreakdown', json_extract(input_snapshot, '$.methodologyBreakdown')
      )
    END
    END
  END AS daily_provenance`;
  const repairProjection = `CASE WHEN json_valid(input_snapshot)
    THEN json_extract(input_snapshot, '$.referenceMarketRepair.method') END AS repair_method,
    CASE WHEN json_valid(input_snapshot)
    THEN json_extract(input_snapshot, '$.referenceMarketRepair.reason') END AS repair_reason`;
  const historyQuery = `SELECT computed_at, score, band, components, methodology_version,
    ${dailyProvenanceProjection}, ${repairProjection}
    FROM stability_index ORDER BY computed_at DESC${detail ? (days === null ? "" : ` LIMIT ${days + 1}`) : " LIMIT 91"}`;

  // Latest valid sample (live score). If a compute cycle was skipped (insufficient inputs),
  // the previous sample remains the source of truth.
  const [latestSample, avg24hRow, todayAvgRow, rows, aggregateRows] = await Promise.all([
    db
      .prepare("SELECT stored_at, score, band, components, input_snapshot, methodology_version FROM stability_index_samples ORDER BY stored_at DESC LIMIT 1")
      .first<{ stored_at: number; score: number; band: string; components: string; input_snapshot: string | null; methodology_version: string | null }>(),
    loadPsiSampleAverage(db, now - DAY_SECONDS, now),
    loadPsiSampleAverage(db, todayMidnight, now, true),
    db
      .prepare(historyQuery)
      .bind(now - 91 * DAY_SECONDS)
      .all<{ computed_at: number; score: number; band: string; components: string; methodology_version: string | null; daily_provenance: string | null;
        repair_method: string | null; repair_reason: string | null }>(),
    days !== null
      ? db.prepare(`SELECT computed_at, score, band FROM stability_index
          WHERE CASE WHEN json_valid(components) THEN json_type(components) = 'object' ELSE 0 END
          ORDER BY computed_at DESC`)
        .all<{ computed_at: number; score: number; band: string }>()
      : null,
  ]);
  const results = rows.results ?? [];

  if (!latestSample && results.length === 0) {
    return jsonResponse({
      current: null,
      history: [],
      methodology: buildMethodologyEnvelope({
        version: PSI_METHODOLOGY_VERSION,
        versionLabel: PSI_METHODOLOGY_VERSION_LABEL,
        currentVersion: PSI_METHODOLOGY_VERSION,
        currentVersionLabel: PSI_METHODOLOGY_VERSION_LABEL,
        changelogPath: PSI_METHODOLOGY_CHANGELOG_PATH,
        asOf: now,
      }),
    }, { noStore: true }); // An empty PSI has no producer clock to bound a shared lifetime.
  }

  const currentSource = latestSample ?? results[0];
  const computedAt = latestSample ? latestSample.stored_at : (results[0]?.computed_at ?? now);
  const currentComponents = decodePsiObjectField(
    currentSource.components,
    computedAt,
    "current.components",
  );
  if (!currentComponents.ok) {
    return errorResponse(503, "PSI current components payload is malformed");
  }
  // Snapshot for `current` comes from the live sample when present, else the latest
  // daily row (fetched separately so the history query stays free of the heavy blob).
  let currentSnapshotRaw: string | null;
  if (latestSample) {
    currentSnapshotRaw = latestSample.input_snapshot;
  } else {
    const latestHistorySnapshot = await db
      .prepare("SELECT input_snapshot FROM stability_index ORDER BY computed_at DESC LIMIT 1")
      .first<{ input_snapshot: string | null }>();
    currentSnapshotRaw = latestHistorySnapshot?.input_snapshot ?? null;
  }
  const snapshot = decodePsiObjectField(
    currentSnapshotRaw,
    computedAt,
    "current.input_snapshot",
  );
  if (!snapshot.ok) {
    return errorResponse(503, "PSI current input snapshot payload is malformed");
  }
  const contributors = Array.isArray(snapshot.value.contributors) ? snapshot.value.contributors : [];
  const inputDegradation = readPsiInputDegradation(snapshot.value);

  const avg24h = avg24hRow?.avg != null ? round1(avg24hRow.avg) : undefined;
  const avg24hBand = avg24h != null ? getConditionBand(avg24h) : undefined;
  const resolveMethodologyVersion = (version: string | null | undefined, ts: number) =>
    version ?? getMethodologyVersionAt("stability-index", ts);

  // Build history array (newest-first from stability_index)
  let malformedRows = 0;
  const history = results.map((r) => {
    const provenance = r.daily_provenance
      ? decodePsiObjectField(r.daily_provenance, r.computed_at, "history.dailyProvenance")
      : undefined;
    const dailyProvenance = provenance?.ok ? readDailyProvenance(provenance.value) : undefined;
    const referenceMarketRepair = readReferenceMarketRepair(r.repair_method, r.repair_reason);
    const repair = referenceMarketRepair ? { referenceMarketRepair } : {};
    if (!detail) {
      return {
        date: r.computed_at,
        score: r.score,
        band: r.band,
        methodologyVersion: resolveMethodologyVersion(r.methodology_version, r.computed_at),
        ...(dailyProvenance ? { dailyProvenance } : {}),
        ...repair,
        ...componentAvailability(undefined, dailyProvenance?.componentSampleCounts),
      };
    }

    const decodedHistoryComponents = decodePsiObjectField(
      r.components,
      r.computed_at,
      "history.components",
    );
    if (!decodedHistoryComponents.ok) {
      malformedRows++;
      return null;
    }

    return {
      date: r.computed_at,
      score: r.score,
      band: r.band,
      components: decodedHistoryComponents.value,
      ...componentAvailability(decodedHistoryComponents.value, dailyProvenance?.componentSampleCounts),
      methodologyVersion: resolveMethodologyVersion(r.methodology_version, r.computed_at),
      ...(dailyProvenance ? { dailyProvenance } : {}),
      ...repair,
    };
  }).filter((row): row is NonNullable<typeof row> => row !== null);

  if (todayAvgRow?.avg != null) {
    const todayScore = round1(todayAvgRow.avg);
    const todayBand = getConditionBand(todayScore);
    const latestSampleTs = latestSample?.stored_at ?? todayMidnight;
    const todayMethodologyVersion =
      latestSample
        ? resolveMethodologyVersion(latestSample.methodology_version, latestSampleTs)
        : results[0]
          ? resolveMethodologyVersion(results[0].methodology_version, results[0].computed_at)
          : getMethodologyVersionAt("stability-index", todayMidnight);
    const todayPoint = {
      date: todayMidnight,
      score: todayScore,
      band: todayBand,
      methodologyVersion: todayMethodologyVersion,
    } as typeof history[number];
    const normalizedHistory = upsertPsiHistoryPoint(history, todayPoint);
    history.splice(0, history.length, ...normalizedHistory);
  }

  const currentMethodologyTs = latestSample ? latestSample.stored_at : (results[0]?.computed_at ?? computedAt);
  const methodologyVersion =
    resolveMethodologyVersion(currentSource.methodology_version, currentMethodologyTs);
  const dailyProvenance = !latestSample && snapshot.value.source === "daily-avg"
    ? readDailyProvenance({
      aggregation: "all-day",
      sampleCount: snapshot.value.sampleCount,
      componentSampleCounts: snapshot.value.componentSampleCounts ?? null,
      methodologyBreakdown: snapshot.value.methodologyBreakdown,
    })
    : undefined;
  const aggregateHistory = aggregateRows
    ? [
      ...(todayAvgRow?.avg != null ? [{ date: todayMidnight, score: round1(todayAvgRow.avg), band: getConditionBand(round1(todayAvgRow.avg)) }] : []),
      ...aggregateRows.results.map((row) => ({ date: row.computed_at, score: row.score, band: row.band })),
    ]
    : history;
  const aggregateCurrent = { score: currentSource.score, band: currentSource.band, avg24h, avg24hBand, computedAt };
  const headlineAggregates: StabilityIndexHeadlineAggregates | undefined = detail ? {
    computedAt,
    generatedAt: now,
    daysInBand: aggregateHistory.length
      ? getPsiBandStreak(aggregateHistory, computedAt, getDisplayedPsi(aggregateCurrent).band)
      : 0,
    eventScores: getPsiEventScores(buildPsiChartData(aggregateHistory, aggregateCurrent)),
  } : undefined;


  const parsedAggregateUniverse = CoreStablecoinAggregateUniverseSchema.safeParse(snapshot.value.aggregateUniverse);

  return jsonResponse({
    current: {
      score: currentSource.score,
      band: currentSource.band,
      avg24h,
      avg24hBand,
      components: currentComponents.value,
      ...componentAvailability(currentComponents.value, dailyProvenance?.componentSampleCounts),
      contributors,
      ...(inputDegradation ? { inputDegradation } : {}),
      ...(parsedAggregateUniverse.success
        ? { aggregateUniverse: parsedAggregateUniverse.data }
        : {}),
      ...(typeof snapshot.value.totalMcapUsd === "number" && Number.isFinite(snapshot.value.totalMcapUsd)
        ? { totalMcapUsd: snapshot.value.totalMcapUsd }
        : {}),
      computedAt,
      methodologyVersion,
      ...(dailyProvenance ? { dailyProvenance } : {}),
    },
    history: days === null ? history : history.filter((point) => point.date >= computedAt - days * DAY_SECONDS),
    ...(headlineAggregates ? { headlineAggregates } : {}),
    malformedRows,
    methodology: buildMethodologyEnvelope({
      version: methodologyVersion,
      versionLabel: toMethodologyVersionLabel(methodologyVersion),
      currentVersion: PSI_METHODOLOGY_VERSION,
      currentVersionLabel: PSI_METHODOLOGY_VERSION_LABEL,
      changelogPath: PSI_METHODOLOGY_CHANGELOG_PATH,
      asOf: computedAt,
    }),
  }, {
    headers: addFreshnessHeaders(
      { "Cache-Control": CACHE_PROFILES.standard },
      computedAt,
      API_FRESHNESS_MAX_AGE_SEC.stabilityIndex,
    ),
  });
};
