import { safeJsonParse } from "../lib/api-cache-read";
import { errorResponse, jsonResponse } from "../lib/api-response";
import {
  DigestMcap7dDeltaCoverageSchema,
  DigestSnapshotResponseSchema,
  DigestSupplyCoverageSchema,
  DigestWeeklySnapshotSummarySchema,
  type DigestInputData,
  type DigestWeeklySnapshotSummary,
} from "@shared/types/digest";
import { isValidIsoDateOnly } from "@shared/types/date-primitives";
import { isRecord } from "@shared/lib/type-guards";
import { DIGEST_META_TYPE_SQL, NON_BLOCKED_DIGEST_SQL_FILTER, NON_INTERNAL_DIGEST_SQL_FILTER, NON_WEEKLY_DIGEST_SQL_FILTER } from "../lib/digest-sql-filters";
import { BLACKLIST_PUBLIC_EVENT_SQL } from "../lib/blacklist/shared";
import { notDisputedAuditVerdictSql } from "../lib/depeg-audit";
import { EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL } from "../lib/depeg-event-projection";
import { reviewedDepegDisputeSql } from "@shared/data/depegs/reviewed-depeg-disposition-sql";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { startOfUtcDaySec } from "@shared/lib/time-buckets";

interface DigestRow {
  generated_at: number;
  input_data: string;
}

interface DepegRow {
  stablecoin_id: string;
  symbol: string;
  direction: string;
  peak_deviation_bps: number;
  started_at: number;
  ended_at: number | null;
}

interface BlacklistRow {
  stablecoin: string;
  chain_name: string;
  event_type: string;
  address: string;
  amount_native: number | null;
  amount_usd_at_event: number | null;
  amount_status: string;
  timestamp: number;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const SNAPSHOT_INPUT_SCHEMA = DigestSnapshotResponseSchema.shape.inputData.unwrap();
const SNAPSHOT_INPUT_SHAPE = SNAPSHOT_INPUT_SCHEMA.shape;

const RECOGNIZED_SNAPSHOT_ANCHORS = [
  "totalMcapUsd",
  "stabilityIndex",
  "topDepegs",
  "activeDepegCount",
  "biggestSupplyChange",
  "safetyScores",
  "yieldAnomalies",
  "liquidityShifts",
  "supplyVelocity",
  "resolvedDepegs",
  "riskTape",
  "nextTriggers",
  "forwardLookOutcomes",
  "changeSummary",
  "standingConditions",
  "redemptionBackstops",
  "chainSupplyRotation",
  "storyClusters",
  "dataNotes",
  "safetyMap",
] as const;

const ARRAY_FILTER_SECTIONS = [
  "topDepegs",
  "standingConditions",
  "yieldAnomalies",
  "liquidityShifts",
  "supplyVelocity",
  "resolvedDepegs",
  "nextTriggers",
  "forwardLookOutcomes",
  "riskTape",
  "redemptionBackstops",
  "chainSupplyRotation",
  "storyClusters",
] as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Validate snapshot sections leniently so a null/missing `totalMcapUsd` or one
 * corrupted optional section never wipes out readable PSI, depegs, or scores.
 * Corrupt supply coverage proof still withholds the unqualified `totalMcapUsd`
 * it was meant to certify (ADR-28/29).
 */
function sanitizeSnapshotInputData(value: unknown): DigestInputData | null {
  if (!isRecord(value)) return null;
  const out: Record<string, unknown> = { ...value };

  if (out.supplyCoverage !== undefined && !DigestSupplyCoverageSchema.safeParse(out.supplyCoverage).success) {
    delete out.supplyCoverage;
    delete out.totalMcapUsd;
  }
  if (!isFiniteNumber(out.totalMcapUsd)) {
    delete out.totalMcapUsd;
  }

  if (out.mcap7dDeltaCoverage !== undefined && !DigestMcap7dDeltaCoverageSchema.safeParse(out.mcap7dDeltaCoverage).success) {
    delete out.mcap7dDeltaCoverage;
    out.mcap7dDelta = null;
  }
  if (out.mcap7dDelta !== undefined && out.mcap7dDelta !== null && !isFiniteNumber(out.mcap7dDelta)) {
    out.mcap7dDelta = null;
  }

  // Filter array sections item-by-item so one malformed entry does not drop valid siblings.
  for (const key of ARRAY_FILTER_SECTIONS) {
    if (out[key] === undefined) continue;
    const raw = out[key];
    if (!Array.isArray(raw)) {
      delete out[key];
      continue;
    }
    const elementSchema = SNAPSHOT_INPUT_SHAPE[key].unwrap().element;
    const valid = raw.filter((item) => elementSchema.safeParse(item).success);
    if (raw.length > 0 && valid.length === 0) {
      delete out[key];
    } else {
      out[key] = valid;
    }
  }

  // Validate remaining known optional sections individually.
  for (const [key, fieldSchema] of Object.entries(SNAPSHOT_INPUT_SHAPE)) {
    if (out[key] === undefined) continue;
    if (!fieldSchema.safeParse(out[key]).success) {
      delete out[key];
    }
  }

  if (!RECOGNIZED_SNAPSHOT_ANCHORS.some((key) => out[key] !== undefined)) {
    return null;
  }

  // Older producers stored a zero seven-day change for an empty comparison cohort.
  // An explicit empty coverage proves no pair existed, so project it as unavailable.
  const coverage = out.mcap7dDeltaCoverage as { coveredCoins?: number } | undefined;
  if (coverage?.coveredCoins === 0 && out.mcap7dDelta !== null && out.mcap7dDelta !== undefined) {
    out.mcap7dDelta = null;
  }

  return SNAPSHOT_INPUT_SCHEMA.safeParse(out).success ? (out as unknown as DigestInputData) : null;
}

function buildWeeklySnapshotSummary(
  raw: Record<string, unknown>,
  fallbackStart: string,
  fallbackEnd: string,
): DigestWeeklySnapshotSummary | null {
  const dailyDigests = Array.isArray(raw.dailyDigests) ? raw.dailyDigests : [];
  const weekStart = isValidIsoDateOnly(raw.weekStartDate) ? raw.weekStartDate : fallbackStart;
  const weekEnd = isValidIsoDateOnly(raw.weekEndDate) ? raw.weekEndDate : fallbackEnd;

  let psiRange: DigestWeeklySnapshotSummary["psiRange"] = null;
  if (isRecord(raw.psiRange)) {
    const observedDays = isNonNegativeInt(raw.psiRange.observationDays)
      ? raw.psiRange.observationDays
      : isNonNegativeInt(raw.psiRange.observedDays)
        ? raw.psiRange.observedDays
        : null;
    psiRange = {
      min: observedDays !== 0 && isFiniteNumber(raw.psiRange.min) ? raw.psiRange.min : null,
      max: observedDays !== 0 && isFiniteNumber(raw.psiRange.max) ? raw.psiRange.max : null,
      start: isFiniteNumber(raw.psiRange.start) ? raw.psiRange.start : null,
      end: isFiniteNumber(raw.psiRange.end) ? raw.psiRange.end : null,
      dominantBand: typeof raw.psiRange.dominantBand === "string" && raw.psiRange.dominantBand
        ? raw.psiRange.dominantBand
        : null,
      observedDays,
    };
  }

  let mcapRange: DigestWeeklySnapshotSummary["mcapRange"] = null;
  if (isRecord(raw.mcapRange)) {
    mcapRange = {
      startUsd: isFiniteNumber(raw.mcapRange.start) ? raw.mcapRange.start : null,
      endUsd: isFiniteNumber(raw.mcapRange.end) ? raw.mcapRange.end : null,
      changeUsd: isFiniteNumber(raw.mcapRange.netChange) ? raw.mcapRange.netChange : null,
      changePct: isFiniteNumber(raw.mcapRange.pctChange) ? raw.mcapRange.pctChange : null,
      unavailableReason: typeof raw.mcapRange.unavailableReason === "string" ? raw.mcapRange.unavailableReason : null,
    };
  }

  const gaugeRange = isRecord(raw.gaugeRange)
    && isFiniteNumber(raw.gaugeRange.min)
    && isFiniteNumber(raw.gaugeRange.max)
    ? { min: raw.gaugeRange.min, max: raw.gaugeRange.max }
    : null;

  const uniqueDepegSignals = isNonNegativeInt(raw.uniqueDepegSignalsThisWeek)
    ? raw.uniqueDepegSignalsThisWeek
    : null;

  const unavailableMap = isRecord(raw.metricUnavailableReasons) ? raw.metricUnavailableReasons : null;
  const rawBlacklistReasons: unknown[] = [];
  if (Array.isArray(unavailableMap?.blacklistEvents)) {
    for (const item of unavailableMap.blacklistEvents) rawBlacklistReasons.push(item);
  }
  if (Array.isArray(unavailableMap?.blacklistUsd)) {
    for (const item of unavailableMap.blacklistUsd) rawBlacklistReasons.push(item);
  }
  const blacklistReasons = rawBlacklistReasons.filter(
    (reason): reason is string => typeof reason === "string" && reason.length > 0,
  );
  const hasBlacklistFields =
    "totalBlacklistEventsThisWeek" in raw
    || "totalBlacklistAmountUsd" in raw
    || blacklistReasons.length > 0;
  let blacklistSummary: DigestWeeklySnapshotSummary["blacklistSummary"] = null;
  if (hasBlacklistFields) {
    const totalEvents = isNonNegativeInt(raw.totalBlacklistEventsThisWeek)
      ? raw.totalBlacklistEventsThisWeek
      : null;
    const knownAmountUsd = isFiniteNumber(raw.totalBlacklistAmountUsd)
      ? raw.totalBlacklistAmountUsd
      : null;
    const unpricedCount: number | null = isNonNegativeInt(raw.blacklistUnpricedEventCount)
      ? raw.blacklistUnpricedEventCount
      : null;
    const coverageComplete = totalEvents !== null
      && knownAmountUsd !== null
      && unpricedCount === 0
      && blacklistReasons.length === 0;
    const reasonParts = [...new Set(blacklistReasons)];
    if (unpricedCount === null) reasonParts.push("unpriced count not recorded");
    else if (unpricedCount > 0) reasonParts.push(`${unpricedCount} event${unpricedCount === 1 ? "" : "s"} unpriced`);
    const unavailableReason = reasonParts.length > 0 ? reasonParts.join("; ") : null;
    blacklistSummary = { totalEvents, knownAmountUsd, coverageComplete, unavailableReason };
  }

  let forwardLookScoreboard: DigestWeeklySnapshotSummary["forwardLookScoreboard"] = null;
  if (isRecord(raw.forwardLookScoreboard)) {
    const sb = raw.forwardLookScoreboard;
    if (
      isNonNegativeInt(sb.hit)
      && isNonNegativeInt(sb.missed)
      && isNonNegativeInt(sb.pending)
      && isNonNegativeInt(sb.expired)
      && isNonNegativeInt(sb.unavailable)
    ) {
      forwardLookScoreboard = {
        hit: sb.hit,
        missed: sb.missed,
        pending: sb.pending,
        expired: sb.expired,
        unavailable: sb.unavailable,
      };
    }
  }

  const rawSignals = isRecord(raw.weeklySignals) && Array.isArray(raw.weeklySignals.riskLeaderboard)
    ? raw.weeklySignals.riskLeaderboard
    : [];
  const topRiskSignals = rawSignals
    .filter((item): item is Record<string, unknown> => (
      isRecord(item)
      && typeof item.id === "string"
      && typeof item.kind === "string"
      && typeof item.label === "string"
      && Array.isArray(item.symbols)
    ))
    .slice(0, 6)
    .map((item) => ({
      id: item.id as string,
      kind: item.kind as string,
      label: item.label as string,
      symbols: (item.symbols as unknown[]).filter((symbol): symbol is string => typeof symbol === "string"),
      ...(typeof item.date === "string" && item.date ? { date: item.date } : {}),
      ...(item.carriedOver === true ? { carriedOver: true } : {}),
    }));

  const rawDegraded = Array.isArray(raw.degradedSourcesThisWeek)
    ? raw.degradedSourcesThisWeek
    : Array.isArray(raw.degradedSources)
      ? raw.degradedSources
      : [];
  const degradedSources = rawDegraded.filter((source): source is string => typeof source === "string" && source.length > 0);

  const parsed = DigestWeeklySnapshotSummarySchema.safeParse({
    weekStart,
    weekEnd,
    dailyEditionCount: dailyDigests.length,
    psiRange,
    mcapRange,
    gaugeRange,
    uniqueDepegSignals,
    blacklistSummary,
    forwardLookScoreboard,
    ...(topRiskSignals.length > 0 ? { topRiskSignals } : {}),
    ...(degradedSources.length > 0 ? { degradedSources } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export const handleDigestSnapshot = async (
  db: D1Database,
  url: URL,
): Promise<Response> => {
  const date = url.searchParams.get("date");
  const isWeekly = date?.endsWith("-weekly") ?? false;
  const dateForParsing = date?.replace(/-weekly$/, "");
  const match = dateForParsing?.match(DATE_RE);
  if (!match) {
    return errorResponse(400, "Missing or invalid ?date=YYYY-MM-DD parameter");
  }
  const parsed = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== Number(match[1]) ||
    parsed.getUTCMonth() + 1 !== Number(match[2]) ||
    parsed.getUTCDate() !== Number(match[3])
  ) {
    return errorResponse(400, "Missing or invalid ?date=YYYY-MM-DD parameter");
  }

  // Compute UTC day boundaries (epoch seconds)
  const dayStart = startOfUtcDaySec(parsed);
  const dayEnd = dayStart + 86_400;
  const nowSec = Math.floor(Date.now() / 1000);
  // A day still in progress has not produced its full cohort yet; a day-to-date
  // read is not the day's total and must not be frozen by the archive profile.
  const dayOpen = dayEnd > nowSec;

  const targetFilter = isWeekly
    ? `${DIGEST_META_TYPE_SQL} = 'weekly'`
    : NON_WEEKLY_DIGEST_SQL_FILTER;

  const targetRow = await db
    .prepare(
      `SELECT generated_at, input_data FROM daily_digest
       WHERE generated_at >= ? AND generated_at < ? AND (${targetFilter}) AND (${NON_INTERNAL_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
       ORDER BY generated_at DESC, rowid DESC LIMIT 1`,
    )
    .bind(dayStart, dayEnd)
    .first<DigestRow>();

  if (!targetRow) {
    return errorResponse(404, "No digest found for this date");
  }

  const notDisputed = notDisputedAuditVerdictSql("e.provenance_audit_verdict");
  const depegStmt = db
    .prepare(
      `SELECT e.stablecoin_id, e.symbol, e.direction, e.peak_deviation_bps, e.started_at, e.ended_at
       FROM depeg_events_with_provenance e
       WHERE e.started_at < ? AND (e.ended_at IS NULL OR e.ended_at >= ?)
         AND ${notDisputed.sql}
         AND ${EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL}
         AND NOT ${reviewedDepegDisputeSql("e")}
       ORDER BY ABS(e.peak_deviation_bps) DESC
       LIMIT 20`,
    )
    .bind(dayEnd, dayStart, ...notDisputed.binds);
  const blacklistStmt = db
    .prepare(
      `SELECT stablecoin, chain_name, event_type, address, amount_native, amount_usd_at_event, amount_status, timestamp
       FROM blacklist_events
       WHERE timestamp >= ? AND timestamp < ? AND (${BLACKLIST_PUBLIC_EVENT_SQL})
       ORDER BY timestamp DESC LIMIT 50`,
    )
    .bind(dayStart, dayEnd);
  const blacklistAggregateStmt = db
    .prepare(
      `SELECT /* digest-snapshot:blacklist-summary */ COUNT(*) AS total_events, COUNT(amount_usd_at_event) AS valued_events,
              SUM(amount_usd_at_event) AS known_amount_usd
       FROM blacklist_events
       WHERE timestamp >= ? AND timestamp < ? AND (${BLACKLIST_PUBLIC_EVENT_SQL})`,
    )
    .bind(dayStart, dayEnd);

  // Batch independent secondary reads (prior daily edition, depegs, blacklist sample + summary).
  let prevRow: DigestRow | null = null;
  let depegResult: D1Result<DepegRow>;
  let blacklistResult: D1Result<BlacklistRow>;
  let blacklistAggregateResult: D1Result<{
    total_events: number; valued_events: number; known_amount_usd: number | null;
  }>;

  if (isWeekly) {
    const [depegs, blacklist, blacklistAggregate] = await db.batch([
      depegStmt,
      blacklistStmt,
      blacklistAggregateStmt,
    ]);
    depegResult = depegs as D1Result<DepegRow>;
    blacklistResult = blacklist as D1Result<BlacklistRow>;
    blacklistAggregateResult = blacklistAggregate as D1Result<{
      total_events: number; valued_events: number; known_amount_usd: number | null;
    }>;
  } else {
    const prevRowStmt = db
      .prepare(
        `SELECT generated_at, input_data FROM daily_digest
         WHERE generated_at < ? AND (${NON_WEEKLY_DIGEST_SQL_FILTER}) AND (${NON_INTERNAL_DIGEST_SQL_FILTER}) AND (${NON_BLOCKED_DIGEST_SQL_FILTER})
         ORDER BY generated_at DESC, rowid DESC LIMIT 1`,
      )
      .bind(dayStart);
    const [prev, depegs, blacklist, blacklistAggregate] = await db.batch([
      prevRowStmt,
      depegStmt,
      blacklistStmt,
      blacklistAggregateStmt,
    ]);
    prevRow = ((prev.results ?? []) as DigestRow[])[0] ?? null;
    depegResult = depegs as D1Result<DepegRow>;
    blacklistResult = blacklist as D1Result<BlacklistRow>;
    blacklistAggregateResult = blacklistAggregate as D1Result<{
      total_events: number; valued_events: number; known_amount_usd: number | null;
    }>;
  }

  // Weekly recaps store WeeklyInputData (with a dailyDigests[] array) instead of
  // DigestInputData. Detect that shape and extract both the weeklySummary rollup
  // and the last/first daily inputData for end-of-week context and deltas.
  const rawInputData = safeJsonParse<Record<string, unknown> | null>(
    targetRow.input_data,
    null,
    `digest-snapshot:${targetRow.generated_at}:input_data`,
  );

  let inputData: DigestInputData | null = null;
  let prevInputData: DigestInputData | null = null;
  let weeklySummary: DigestWeeklySnapshotSummary | null | undefined;
  let fromDate: string | null = null;
  let toDate: string | null = null;

  const pickInputData = (entry: unknown): DigestInputData | null => {
    const candidate = isRecord(entry) ? entry.inputData : undefined;
    return sanitizeSnapshotInputData(candidate);
  };
  const pickDate = (entry: unknown): string | null => {
    const entryDate = isRecord(entry) ? entry.date : null;
    return isValidIsoDateOnly(entryDate) ? entryDate : null;
  };

  if (rawInputData && Array.isArray(rawInputData.dailyDigests)) {
    const dailyDigests = rawInputData.dailyDigests;
    if (dailyDigests.length > 0) {
      inputData = pickInputData(dailyDigests[dailyDigests.length - 1]);
      prevInputData = dailyDigests.length > 1
        ? pickInputData(dailyDigests[0])
        : null;
      toDate = pickDate(dailyDigests[dailyDigests.length - 1]);
      fromDate = dailyDigests.length > 1 ? pickDate(dailyDigests[0]) : null;
    }
    if (isWeekly) {
      weeklySummary = buildWeeklySnapshotSummary(
        rawInputData,
        fromDate ?? dateForParsing!,
        toDate ?? dateForParsing!,
      );
    }
  } else {
    inputData = sanitizeSnapshotInputData(rawInputData);
    const rawPrev = prevRow
      ? safeJsonParse<unknown>(
          prevRow.input_data,
          null,
          `digest-snapshot:${prevRow.generated_at}:prev_input_data`,
        )
      : null;
    prevInputData = sanitizeSnapshotInputData(rawPrev);
    toDate = new Date(targetRow.generated_at * 1000).toISOString().slice(0, 10);
    fromDate = prevRow ? new Date(prevRow.generated_at * 1000).toISOString().slice(0, 10) : null;
  }

  const coverage = inputData?.supplyCoverage;
  const prevCoverage = prevInputData?.supplyCoverage;
  const comparison = inputData && prevInputData && fromDate && toDate && fromDate < toDate ? {
    fromDate,
    toDate,
    supplyComparable: coverage?.complete === true && prevCoverage?.complete === true
      && coverage.observedCount > 0 && coverage.observedCount === prevCoverage.observedCount
      && coverage.memberFingerprint !== undefined && coverage.memberFingerprint === prevCoverage.memberFingerprint
      && inputData.aggregateUniverse !== undefined && inputData.aggregateUniverse === prevInputData.aggregateUniverse,
  } : null;

  const depegEvents = (depegResult.results ?? []).map((r) => ({
    stablecoinId: r.stablecoin_id,
    symbol: r.symbol,
    direction: r.direction,
    peakDeviationBps: r.peak_deviation_bps,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  }));

  const blacklistEvents = ((blacklistResult.results ?? []) as BlacklistRow[]).map((r) => ({
    stablecoin: r.stablecoin,
    chainName: r.chain_name,
    eventType: r.event_type,
    address: r.address,
    amountNative: r.amount_native,
    amountUsdAtEvent: r.amount_usd_at_event,
    amountStatus: r.amount_status,
    timestamp: r.timestamp,
  }));
  const blacklistAggregate = (blacklistAggregateResult.results as Array<{
    total_events: number; valued_events: number; known_amount_usd: number | null;
  }>)[0];
  if (!blacklistAggregate) return errorResponse(503, "Blacklist context is unavailable");
  const blacklistSummary = dayOpen ? undefined : {
    totalEvents: blacklistAggregate.total_events,
    knownAmountUsd: blacklistAggregate.total_events === 0 ? 0 : blacklistAggregate.known_amount_usd,
    valuedEvents: blacklistAggregate.valued_events,
    unavailableAmountEvents: blacklistAggregate.total_events - blacklistAggregate.valued_events,
  };

  return jsonResponse({
    date,
    inputData,
    prevInputData,
    ...(weeklySummary !== undefined ? { weeklySummary } : {}),
    comparison,
    depegEvents,
    blacklistEvents,
    blacklistSummary,
  }, { headers: { "Cache-Control": dayOpen ? CACHE_PROFILES.standard : CACHE_PROFILES.archive } });
};
