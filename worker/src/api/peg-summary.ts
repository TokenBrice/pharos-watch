import { publicDepegCoverageJson } from "./public-depeg-coverage";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { classifyOpenIncidentTier } from "@shared/lib/active-depegs";
import { logWorkerEventArgs } from "../lib/structured-log";
import { derivePegRates, normalizePegType } from "@shared/lib/peg-rates";
import { pegTypeFromCurrency } from "@shared/lib/peg-taxonomy";
import { medianOfRounded } from "@shared/lib/peg-utils";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { DEPEG_SEVERITY_BPS } from "@shared/lib/depeg-config";
import { parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { WORKER_ACTIVE_IDS, WORKER_READABLE_IDS, WORKER_TRACKED_META_BY_ID as TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getListingClass } from "@shared/lib/stablecoins/listing-governance";
import type { StablecoinData } from "@shared/types/supply";
import { OpenIncidentSnapshotSchema, type DepegEvent, type OpenIncidentCoverage, type OpenIncidentSnapshot, type PegSummaryCoin } from "@shared/types/peg";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { canCarryPriceChecks, PriceChecksSchema } from "@shared/types/price";
import { addFreshnessHeaders } from "../lib/api-freshness";
import { resolveOrReject } from "../lib/api-params";
import { errorResponse, jsonResponse } from "../lib/api-response";
import { dewsEnvelope } from "./methodology-envelopes";
import { getDepegThresholdBpsForPegCurrency, MAX_OPEN_DEPEG_EVENTS } from "../lib/depeg-threshold-policy";
import { rowPriceCoverage, type DepegRow } from "../lib/depeg-helpers";
import { parseJsonObject } from "../lib/json-parse";
import { loadStablecoinsCache, type LoadStablecoinsCacheOptions } from "../lib/stablecoins-cache";
import {
  derivePegAnalyticsSnapshot,
  pickPrimaryOpenIncidentAtClock,
  type PegAnalyticsOpenIncident,
} from "../lib/peg-analytics";
import { countPegEventDays, loadPegAnalyticsCache } from "../lib/peg-analytics-cache";
import { PegAnalyticsOpenIncidentSchema } from "../lib/peg-analytics-cache-decode";
import { hasPublishedDeviation, signalCrossesThreshold } from "@shared/lib/depeg-signals";
import { getLegacyReferenceClosureStart, getReferenceMarket } from "@shared/lib/reference-market-hours";
import { deriveCurrentPegObservationMap, selectCurrentPegDexPrices, type DexPriceCheckUnavailableReason } from "../lib/current-peg-observations";
import { deriveDexDeviationBps, hasFxReferenceEvidence } from "@shared/lib/current-peg-observations";
import {
  effectiveStartedAtSql,
  EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL,
  IncidentProjectionUnavailableError,
} from "../lib/depeg-event-projection";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/windows.generated";

/**
 * The peg unit the live observation map admits: the curated registry currency
 * decides when the snapshot label disagrees, the snapshot label is used only
 * for currencies with no canonical peg type, and the older analytics label is
 * a last resort for an absent snapshot row.
 */
function resolvePegType(
  asset: StablecoinData | undefined,
  pegCurrency: string,
  cachedPegType: string,
): string {
  const livePegType = normalizePegType(asset?.pegType);
  const registryPegType = normalizePegType(pegTypeFromCurrency(pegCurrency));
  if (livePegType != null && (registryPegType == null || livePegType === registryPegType)) {
    return livePegType;
  }
  if (registryPegType != null) return registryPegType;
  return normalizePegType(cachedPegType) ?? "";
}

type PegEventDayRow = {
  stablecoin_id: string;
  started_at: number;
  provenance_json: string | null;
  provenance_audit_verdict: string | null;
};

function storedAuditVerdict(row: PegEventDayRow): string | null {
  const parsed = parseJsonObject(row.provenance_json);
  if (parsed && typeof parsed.auditVerdict === "string") return parsed.auditVerdict;
  // Unreadable provenance falls through to the column, as rowToDepegEvent does.
  return row.provenance_audit_verdict;
}

type PegEventDayCountRead =
  | { kind: "ok"; today: number; yesterday: number }
  | { kind: "unavailable"; reason: "peg-event-day-count-read-failed" };

/**
 * Read-time re-bucketing for a cached generation from an earlier UTC day: the
 * cached pair names that generation's "today". The counters must use the same
 * clock the producer counts (`rowToPublicDepegEvent`), i.e. an active
 * incident's projected first onset, not the current fragment's `started_at`.
 * The raw `started_at` is never earlier than that effective onset, so the
 * indexed two-day bound still admits every row the counters can bucket.
 *
 * A failed read is reported, never defaulted to zero: the route answers with
 * an explicit typed 503 instead of an unhandled error or a false calm day.
 */
async function loadPegEventDayCounts(db: D1Database, nowSec: number): Promise<PegEventDayCountRead> {
  const todayStartSec = bucketUnixSecondsToUtcDay(nowSec);
  try {
    const rows = await db.prepare(
      `SELECT /* pharos:peg-summary:depeg-event-day-counts */
         e.stablecoin_id,
         ${effectiveStartedAtSql("e")} AS started_at,
         e.provenance_json, e.provenance_audit_verdict
         FROM depeg_events_with_provenance e
        WHERE e.started_at >= ?
          AND ${EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL}`,
    ).bind(todayStartSec - DAY_SECONDS).all<PegEventDayRow>();
    const counts = countPegEventDays((rows.results ?? []).map((row) => ({
      stablecoinId: row.stablecoin_id,
      startedAt: row.started_at,
      provenance: { auditVerdict: storedAuditVerdict(row) },
    })), nowSec);
    return { kind: "ok", today: counts.today, yesterday: counts.yesterday };
  } catch (error) {
    logWorkerEventArgs("api", "warn",
      "[peg-summary] depeg event day-count query failed:",
      error instanceof Error ? error.message : error,
    );
    return { kind: "unavailable", reason: "peg-event-day-count-read-failed" };
  }
}

/**
 * Coins with an observed price on the current or previous UTC day's supply
 * snapshot. `snapshot-supply` records only actual observations there (never
 * nominal par) and repairs the day's row when a price returns, so a coin absent
 * from this set has had no usable price for at least a full UTC day, or never.
 * Null when the read fails.
 */
async function loadRecentlyPricedIds(db: D1Database, nowSec: number): Promise<ReadonlySet<string> | null> {
  try {
    const rows = await db.prepare(
      // No DISTINCT: it scans the whole (stablecoin_id, snapshot_date) key; the
      // date index reads only these two days and the Set dedupes.
      `SELECT /* pharos:peg-summary:recently-priced-ids */
         stablecoin_id, price, CASE WHEN price IS NULL THEN supply_provenance END AS supply_provenance
         FROM supply_history
        WHERE snapshot_date >= ? AND (price IS NOT NULL OR supply_provenance IS NOT NULL)`,
    ).bind(bucketUnixSecondsToUtcDay(nowSec) - DAY_SECONDS).all<{
      stablecoin_id: string; price: number | null; supply_provenance: string | null;
    }>();
    return new Set((rows.results ?? []).filter((row) =>
      (row.price != null && Number.isFinite(row.price) && row.price > 0) ||
      parseSupplyObservationProvenance(row.supply_provenance).provenance?.marketQuote != null,
    ).map((row) => row.stablecoin_id));
  } catch (error) {
    logWorkerEventArgs("api", "warn",
      "[peg-summary] recent price-history read failed; unpriced coins publish NR:",
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

async function resolveCachedEventDayCounts(
  db: D1Database,
  payload: { computedAtSec: number; depegEventsToday: number; depegEventsYesterday: number },
  nowSec: number,
): Promise<PegEventDayCountRead> {
  if (bucketUnixSecondsToUtcDay(payload.computedAtSec) === bucketUnixSecondsToUtcDay(nowSec)) {
    return { kind: "ok", today: payload.depegEventsToday, yesterday: payload.depegEventsYesterday };
  }
  return loadPegEventDayCounts(db, nowSec);
}

function eventDayCountsUnavailable(reason: "peg-event-day-count-read-failed"): Response {
  return jsonResponse({
    error: "Canonical depeg event day counters unavailable",
    reason,
  }, { status: 503, headers: { "Cache-Control": CACHE_PROFILES.noStore } });
}

type OpenCoverageRow = Pick<
  DepegRow,
  "id" | "stablecoin_id" | "price_coverage_json" | "last_trusted_price_at" | "price_coverage_gap_started_at"
>;

interface LiveOpenCoverageEntry {
  count: number;
  eventId: number;
  coverage: OpenIncidentCoverage | null;
}

function toOpenIncidentCoverage(coverage: DepegEvent["priceCoverage"]): OpenIncidentCoverage | null {
  if (!coverage) return null;
  const lastObservationKind = coverage.lastObservationKind ?? null;
  const lastTrustedObservationAt = coverage.lastTrustedObservationAt ?? null;
  const gapStartedAt = coverage.gapStartedAt ?? null;
  if (lastObservationKind === null && lastTrustedObservationAt === null && gapStartedAt === null) {
    return null;
  }
  return { lastObservationKind, lastTrustedObservationAt, gapStartedAt };
}

function parseOpenCoverageRow(row: OpenCoverageRow): OpenIncidentCoverage | null {
  const priceCoverageJson = publicDepegCoverageJson(row.price_coverage_json ?? null);
  const parsed = rowPriceCoverage({
    id: row.id,
    price_coverage_json: priceCoverageJson,
    last_trusted_price_at: row.last_trusted_price_at ?? null,
    price_coverage_gap_started_at: row.price_coverage_gap_started_at ?? null,
  } as DepegRow);
  return toOpenIncidentCoverage(parsed);
}

/**
 * Lightweight live coverage overlay for cached peg-analytics snapshots so
 * `lastTrustedObservationAt` stays fresh within the 20m continuous-observation
 * window rather than aging inside the 30m analytics cache. Failures and
 * truncation degrade coverage to `null` ("unconfirmed") without warning headers
 * or `no-store`, avoiding cascading homepage-snapshot degradation.
 */
async function loadOpenDepegCoverageMap(
  db: D1Database,
): Promise<ReadonlyMap<string, LiveOpenCoverageEntry> | null> {
  try {
    const result = await db
      .prepare(
        `SELECT /* pharos:peg-summary:open-coverage */
           id, stablecoin_id, price_coverage_json, last_trusted_price_at, price_coverage_gap_started_at
           FROM depeg_events
          WHERE ended_at IS NULL
          LIMIT ?`,
      )
      .bind(MAX_OPEN_DEPEG_EVENTS + 1)
      .all<OpenCoverageRow>();
    if (result.success !== true || !Array.isArray(result.results)) {
      logWorkerEventArgs(
        "api",
        "warn",
        "[peg-summary] open-coverage query returned invalid result; omitting live coverage overlays",
      );
      return null;
    }
    if (result.results.length > MAX_OPEN_DEPEG_EVENTS) {
      logWorkerEventArgs(
        "api",
        "warn",
        "[peg-summary] open-coverage query truncated; omitting live coverage overlays",
      );
      return null;
    }
    const byCoin = new Map<string, LiveOpenCoverageEntry>();
    for (const row of result.results) {
      const existing = byCoin.get(row.stablecoin_id);
      if (existing) {
        existing.count += 1;
        existing.coverage = null;
      } else {
        byCoin.set(row.stablecoin_id, {
          count: 1,
          eventId: row.id,
          coverage: parseOpenCoverageRow(row),
        });
      }
    }
    return byCoin;
  } catch (error) {
    logWorkerEventArgs(
      "api",
      "warn",
      "[peg-summary] open-coverage query failed; omitting live coverage overlays:",
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

function reconcileOpenIncidents(
  sidecarOpenIncidents: Readonly<Record<string, PegAnalyticsOpenIncident>> | undefined,
  sidecarOpenIncidentCandidates: Readonly<Record<string, readonly PegAnalyticsOpenIncident[]>> | undefined,
  activeOpenCoinIds: ReadonlySet<string>,
  emittedNonNavCoinIds: ReadonlySet<string>,
  liveCoverageByCoin: ReadonlyMap<string, LiveOpenCoverageEntry> | null,
  now: number,
  activeDepegCount: number,
): {
  openIncidents: Record<string, OpenIncidentSnapshot>;
  openIncidentsAsOfSec: number;
  recentActiveDepegCount: number;
  longRunningActiveDepegCount: number;
} | null {
  if (sidecarOpenIncidents === undefined) {
    if (activeDepegCount > 0) {
      logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "sidecar-absent");
    }
    return null;
  }
  const scopedSidecarKeys = Object.keys(sidecarOpenIncidents).filter((id) => emittedNonNavCoinIds.has(id));
  if (scopedSidecarKeys.length !== activeOpenCoinIds.size) {
    logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "sidecar-mismatch");
    return null;
  }
  for (const id of activeOpenCoinIds) {
    if (!Object.prototype.hasOwnProperty.call(sidecarOpenIncidents, id)) {
      logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "sidecar-mismatch");
      return null;
    }
  }

  const openIncidents: Record<string, OpenIncidentSnapshot> = {};
  let recentActiveDepegCount = 0;
  let longRunningActiveDepegCount = 0;
  for (const id of activeOpenCoinIds) {
    const candidateList = sidecarOpenIncidentCandidates?.[id];
    let entry: PegAnalyticsOpenIncident | null;
    if (candidateList && candidateList.length > 0) {
      if (!candidateList.every((item) => PegAnalyticsOpenIncidentSchema.safeParse(item).success)) {
        logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "invalid-entry");
        return null;
      }
      entry = pickPrimaryOpenIncidentAtClock(candidateList, now);
    } else {
      const rawEntry = sidecarOpenIncidents[id]!;
      if (!PegAnalyticsOpenIncidentSchema.safeParse(rawEntry).success) {
        logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "invalid-entry");
        return null;
      }
      entry = rawEntry;
    }
    if (!entry) {
      logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "tier-null");
      return null;
    }
    const tier = classifyOpenIncidentTier(entry, now);
    if (tier === null) {
      logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "tier-null");
      return null;
    }
    if (tier === "long_running") longRunningActiveDepegCount++;
    else recentActiveDepegCount++;
    const liveEntry = liveCoverageByCoin?.get(id);
    const coverage =
      liveEntry && liveEntry.count === 1 && liveEntry.eventId === entry.eventId
        ? liveEntry.coverage
        : null;
    const snapshot: OpenIncidentSnapshot = {
      eventId: entry.eventId,
      startedAt: entry.startedAt,
      escalatedAt: entry.escalatedAt,
      coverage,
    };
    if (!OpenIncidentSnapshotSchema.safeParse(snapshot).success) {
      logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "invalid-entry");
      return null;
    }
    openIncidents[id] = snapshot;
  }
  if (recentActiveDepegCount + longRunningActiveDepegCount !== activeDepegCount) {
    logWorkerEventArgs("api", "warn", "[peg-summary] omitting open-incident split:", "sum-mismatch");
    return null;
  }
  return {
    openIncidents,
    openIncidentsAsOfSec: now,
    recentActiveDepegCount,
    longRunningActiveDepegCount,
  };
}

export const __pegSummaryTestHooks = {
  deriveDexDeviationBps,
  normalizePegTypeFromCurrency: pegTypeFromCurrency,
};


type DexPriceRow = {
  stablecoin_id: string;
  dex_price_usd: number;
  deviation_from_primary_bps: number | null;
  source_pool_count: number;
  source_total_tvl: number;
  updated_at: number;
  price_sources_json: string | null;
};

type DexPriceReadResult =
  | { kind: "ok"; results: DexPriceRow[] }
  | { kind: "degraded"; reason: "dex-prices-read-failed"; results: DexPriceRow[] };

export const handlePegSummary = async (
  db: D1Database,
  overrides: Pick<LoadStablecoinsCacheOptions, "readCache"> & { url?: URL } = {},
): Promise<Response> => {
  const rawStablecoinParam = overrides.url?.searchParams.get("stablecoin");
  let targetId: string | null = null;
  if (rawStablecoinParam !== null && rawStablecoinParam !== undefined) {
    const trimmed = rawStablecoinParam.trim();
    if (!trimmed) {
      return errorResponse(400, "Invalid stablecoin parameter");
    }
    const resolved = resolveOrReject(trimmed);
    if (resolved instanceof Response) return resolved;
    targetId = resolved.canonicalId;
    if (!WORKER_READABLE_IDS.has(targetId)) {
      return errorResponse(404, "Stablecoin not tracked");
    }
  }

  const stablecoinsCache = await loadStablecoinsCache(db, { mode: "strict", readCache: overrides.readCache });
  if (stablecoinsCache.kind !== "ok") {
    if (stablecoinsCache.reason === "missing-cache") {
      return errorResponse(503, "Data not yet available");
    }
    return errorResponse(503, "Cached stablecoins data is corrupt");
  }
  const { peggedAssets, fxFallbackRates, fxReferenceObservations } = stablecoinsCache.payload;
  const clocked = hasFxReferenceEvidence(fxReferenceObservations);

  const now = Math.floor(Date.now() / 1000);
  // 2. Load DEX prices + shared peg analytics snapshot
  // Narrower aggregate-only column set than the dex-liquidity endpoint.
  const [dexPriceResult, pegAnalyticsCache, recentlyPricedIds] = await Promise.all([
    db.prepare("SELECT stablecoin_id, dex_price_usd, deviation_from_primary_bps, source_pool_count, source_total_tvl, updated_at, price_sources_json FROM dex_prices")
      .all<DexPriceRow>()
      .then((result): DexPriceReadResult => ({ kind: "ok", results: result.results ?? [] }))
      .catch((err): DexPriceReadResult => {
        logWorkerEventArgs("api", "warn",
          "[peg-summary] DEX price query failed, serving degraded response:",
          err instanceof Error ? err.message : err,
        );
        return { kind: "degraded", reason: "dex-prices-read-failed", results: [] };
      }),
    // Producer-published by the quarter-hourly report-cards pass; the direct
    // compute below re-scans ~21K depeg_events rows, so it is fallback-only.
    // A previous-day generation is still accepted: its day-scoped counters are
    // re-bucketed below, so midnight never forces a recompute or an outage.
    loadPegAnalyticsCache(db).catch(() => ({ kind: "miss" as const, reason: "missing-cache" as const })),
    loadRecentlyPricedIds(db, now),
  ]);

  let pegDataById: ReadonlyMap<string, PegSummaryCoin>;
  let sidecarOpenIncidents: Record<string, PegAnalyticsOpenIncident> | undefined;
  let sidecarOpenIncidentCandidates: Record<string, PegAnalyticsOpenIncident[]> | undefined;
  let liveCoverageByCoin: ReadonlyMap<string, LiveOpenCoverageEntry> | null = null;
  let depegEventsToday: number;
  let depegEventsYesterday: number;
  // Historical peg fields can lag the live stablecoins cache by up to 30 min,
  // so key response freshness to the older of the two observations. Current
  // deviation and reference admission use the canonical live observation map.
  let freshnessAsOf = stablecoinsCache.updatedAt;
  let analyticsDegradedReason: string | undefined;

  if (pegAnalyticsCache.kind === "ok") {
    pegDataById = pegAnalyticsCache.pegDataById;
    sidecarOpenIncidents = pegAnalyticsCache.payload.openIncidents;
    sidecarOpenIncidentCandidates = pegAnalyticsCache.payload.openIncidentCandidates;
    const needsLiveCoverage =
      sidecarOpenIncidents !== undefined && Object.keys(sidecarOpenIncidents).length > 0;
    const [counts, liveCoverage] = await Promise.all([
      resolveCachedEventDayCounts(db, pegAnalyticsCache.payload, now),
      needsLiveCoverage ? loadOpenDepegCoverageMap(db) : Promise.resolve(null),
    ]);
    if (counts.kind !== "ok") return eventDayCountsUnavailable(counts.reason);
    liveCoverageByCoin = liveCoverage;
    depegEventsToday = counts.today;
    depegEventsYesterday = counts.yesterday;
    freshnessAsOf = Math.min(freshnessAsOf, pegAnalyticsCache.payload.computedAtSec);
  } else {
    const pegAnalytics = await derivePegAnalyticsSnapshot(db, {
      peggedAssets,
      fxFallbackRates,
      fxReferenceObservations,
      methodologyAsOf: stablecoinsCache.updatedAt,
      includeNavTokens: true,
    }).catch((error) => {
      if (!(error instanceof IncidentProjectionUnavailableError)) throw error;
      analyticsDegradedReason = error.reason;
      return null;
    });
    if (pegAnalytics === null) {
      const retained = await loadPegAnalyticsCache(db, { maxAgeMs: Infinity });
      if (retained.kind !== "ok") {
        return jsonResponse({
          error: "Canonical incident history unavailable",
          reason: analyticsDegradedReason,
        }, { status: 503, headers: { "Cache-Control": CACHE_PROFILES.noStore } });
      }
      pegDataById = retained.pegDataById;
      sidecarOpenIncidents = retained.payload.openIncidents;
      sidecarOpenIncidentCandidates = retained.payload.openIncidentCandidates;
      const needsLiveCoverage =
        sidecarOpenIncidents !== undefined && Object.keys(sidecarOpenIncidents).length > 0;
      const [counts, liveCoverage] = await Promise.all([
        resolveCachedEventDayCounts(db, retained.payload, now),
        needsLiveCoverage ? loadOpenDepegCoverageMap(db) : Promise.resolve(null),
      ]);
      if (counts.kind !== "ok") return eventDayCountsUnavailable(counts.reason);
      liveCoverageByCoin = liveCoverage;
      depegEventsToday = counts.today;
      depegEventsYesterday = counts.yesterday;
      freshnessAsOf = Math.min(freshnessAsOf, retained.payload.computedAtSec);
    } else {
      pegDataById = pegAnalytics.pegDataById;
      sidecarOpenIncidents = pegAnalytics.openIncidents;
      sidecarOpenIncidentCandidates = pegAnalytics.openIncidentCandidates;
      const needsLiveCoverage =
        sidecarOpenIncidents !== undefined && Object.keys(sidecarOpenIncidents).length > 0;
      liveCoverageByCoin = needsLiveCoverage ? await loadOpenDepegCoverageMap(db) : null;
      // Count depeg events started today vs yesterday (UTC day boundaries)
      const counts = countPegEventDays(pegAnalytics.allEvents, pegAnalytics.nowSec);
      depegEventsToday = counts.today;
      depegEventsYesterday = counts.yesterday;
    }
  }

  // Build DEX price lookup. A failed read is represented separately from a
  // successful empty result so consumers can distinguish absence from outage.
  const dexPrices = selectCurrentPegDexPrices(dexPriceResult.results, now);

  const priceById = new Map(peggedAssets.map((a) => [a.id, a]));
  const referenceAssets = peggedAssets.filter((asset) => !asset.currentPeg?.currentPriceUnavailable);
  const pegRates = derivePegRates(referenceAssets, TRACKED_META_BY_ID, fxFallbackRates, fxReferenceObservations, now);
  const currentObservations = deriveCurrentPegObservationMap({
    peggedAssets,
    pegRates,
    fxFallbackRates,
    fxReferenceObservations,
    asOf: stablecoinsCache.updatedAt,
    now,
    generation: `stablecoins:${stablecoinsCache.updatedAt}`,
    dexPrices,
  });
  for (const asset of peggedAssets) {
    const published = asset.currentPeg;
    if (!published || (!published.currentPriceUnavailable && !published.pegReferenceUnavailable)) continue;
    const observation = currentObservations.get(asset.id);
    if (!observation) continue;
    const dexAdmission = observation.dexPriceCheck?.referenceAdmission;
    // A quote refusal can leave an independently admitted DEX comparison to the same dated reference.
    const keepDexComparison = !published.currentPriceUnavailable &&
      published.referenceAdmission != null && published.referenceAdmission.status !== "admitted" &&
      dexAdmission?.status === "admitted" && observation.pegReference?.asOf === dexAdmission.referenceObservedAtSec &&
      observation.pegReference.source === dexAdmission.kind;
    const publishedRefusal = published.referenceAdmission?.status !== "admitted" ? published.referenceAdmission : undefined;
    currentObservations.set(asset.id, {
      ...observation,
      currentDeviationBps: null,
      currentSignal: null,
      ...(observation.admittedDeviationBps !== undefined && { admittedDeviationBps: null }),
      referenceAdmission: observation.referenceAdmission?.status === "admitted" ? publishedRefusal : observation.referenceAdmission,
      pegReference: keepDexComparison ? observation.pegReference : null,
      pegReferenceUnavailable: published.pegReferenceUnavailable,
      dexPriceCheck: keepDexComparison ? observation.dexPriceCheck : null,
      ...(keepDexComparison
        ? {}
        : {
            dexPriceCheckUnavailableReason: published.currentPriceUnavailable
              ? undefined
              : (observation.dexPriceCheckUnavailableReason ?? "reference-unadmitted"),
          }),
      ...(published.currentPriceUnavailable && { currentPriceUnavailable: true, primaryTrust: "unusable" }),
    });
  }
  const methodologyVersion = getMethodologyVersionAt("depeg-dews", stablecoinsCache.updatedAt);

  const coins: Array<PegSummaryCoin & { dexPriceCheckUnavailableReason?: DexPriceCheckUnavailableReason }> = [];

  let activeDepegCount = 0;
  const activeOpenCoinIds = new Set<string>();
  const emittedNonNavCoinIds = new Set<string>();
  const allAbsBps: number[] = [];
  let worstCurrent: { id: string; symbol: string; rawBps: number } | null = null;
  let coinsAtPeg = 0;
  let totalTracked = 0;

  for (const meta of TRACKED_META_BY_ID.values()) {
    // A retained analytics generation can still carry a row for a coin that has
    // since left the active registry (retired/frozen). The published peg catalog
    // and active-depeg census share the active registry, as the fresh compute does.
    if (!WORKER_ACTIVE_IDS.has(meta.id)) continue;
    const isNavToken = meta.flags.navToken === true;

    const pegData = pegDataById.get(meta.id);
    if (!pegData) continue;

    const asset = priceById.get(meta.id);
    const observation = currentObservations.get(meta.id);
    const admissionEnabled = clocked && observation?.legacyFxReference !== true;
    const currentBps = observation?.currentDeviationBps ?? null;
    const currentPriceUnavailable = observation?.currentPriceUnavailable ?? !isNavToken;
    const price = observation?.currentPriceUnavailable === false && asset && isObservedPrice(asset) &&
      asset.price != null && Number.isFinite(asset.price) && asset.price > 0 ? asset.price : null;
    // This cache reader validates critical fields only. Admit optional receipts separately.
    const priceChecks = price != null && asset?.priceChecks && canCarryPriceChecks(asset)
      ? PriceChecksSchema.safeParse(asset.priceChecks).data : undefined;
    const admittedBps = observation?.admittedDeviationBps ?? null;
    // NAV score fields are normalized at the peg-analytics source via
    // NULL_PEG_SCORE_RESULT; only live deviation is withheld again here.
    // Detection needs an observed price, so with none (missing, rejected or
    // nominal-only) for a full UTC day, or ever, an event-free window is
    // unobserved, not time at peg: the score and its time-at-peg views publish
    // NR, never 100 (R1/R2), and `currentPriceUnavailable` names the reason. A
    // shorter miss keeps the score; a failed history read withholds it (R2).
    // Events stay published.
    const scoreUnobserved = currentPriceUnavailable && !(recentlyPricedIds?.has(meta.id) ?? false);
    coins.push({
      id: meta.id,
      symbol: meta.symbol,
      name: meta.name,
      pegType: resolvePegType(asset, meta.flags.pegCurrency, pegData.pegType),
      pegCurrency: meta.flags.pegCurrency,
      governance: meta.flags.governance,
      listingClass: getListingClass(meta.id),
      currentDeviationBps: currentBps,
      admittedDeviationBps: admissionEnabled ? admittedBps : undefined,
      referenceAdmission: observation?.referenceAdmission,
      pegReference: observation?.pegReference ?? null,
      pegReferenceUnavailable: observation?.pegReferenceUnavailable ?? true,
      currentPriceUnavailable,
      depegEventCoverageLimited: pegData.depegEventCoverageLimited,
      ...(observation?.currentSupplyUnavailable ? { currentSupplyUnavailable: true } : {}),
      pegScore: scoreUnobserved ? null : pegData.pegScore,
      price,
      ...(priceChecks ? { priceChecks } : {}),
      priceSource: asset?.priceSource ?? undefined,
      priceConfidence: asset?.priceConfidence ?? null,
      ...(asset?.pricePublicationReason ? { pricePublicationReason: asset.pricePublicationReason } : {}),
      priceObservedAt: asset?.currentPeg?.currentPriceUnavailable ? null : asset?.priceObservedAt ?? null,
      priceObservedAtMode: asset?.priceObservedAtMode ?? null,
      ...(asset?.nominalPriceReference ? { nominalPriceReference: asset.nominalPriceReference } : {}),
      priceSyncedAt: asset?.priceSyncedAt ?? null,
      priceUpdatedAt: asset?.priceUpdatedAt ?? null,
      consensusSources: asset?.consensusSources,
      agreeSources: asset?.agreeSources,
      primaryTrust: observation?.primaryTrust ?? "unusable",
      pegPct: scoreUnobserved ? null : pegData.pegPct,
      ...(pegData.unknownCoverageSeconds != null ? { unknownCoverageSeconds: pegData.unknownCoverageSeconds } : {}),
      severityScore: pegData.severityScore,
      spreadPenalty: pegData.spreadPenalty,
      eventCount: pegData.eventCount,
      worstDeviationBps: pegData.worstDeviationBps,
      // NAV tokens carry no peg, so a retained pre-reclassification row must
      // not re-enter the active-depeg census through its cached flag.
      activeDepeg: isNavToken ? false : pegData.activeDepeg,
      lastEventAt: pegData.lastEventAt,
      trackingSpanDays: pegData.trackingSpanDays,
      observationStartedAt: pegData.observationStartedAt ?? null,
      historyCoverage: pegData.historyCoverage,
      recent90d: scoreUnobserved ? null : pegData.recent90d,
      methodologyVersion,
      dexPriceCheck: observation?.dexPriceCheck ?? undefined,
      ...(observation?.dexPriceCheck == null && observation?.dexPriceCheckUnavailableReason
        ? { dexPriceCheckUnavailableReason: observation.dexPriceCheckUnavailableReason }
        : {}),
    });

    if (!isNavToken) {
      emittedNonNavCoinIds.add(meta.id);
      if (pegData.activeDepeg) {
        activeDepegCount++;
        activeOpenCoinIds.add(meta.id);
      }
    }
    const censusBps = admissionEnabled ? admittedBps : currentBps;
    const legacyQuoteAt = asset?.priceObservedAt ?? asset?.priceUpdatedAt;
    const market = getReferenceMarket(meta.flags.pegCurrency);
    const legacyHold = !admissionEnabled && market !== null && censusBps !== null &&
      !signalCrossesThreshold(observation?.currentSignal, DEPEG_SEVERITY_BPS.severe) &&
      typeof legacyQuoteAt === "number" && Number.isFinite(new Date(legacyQuoteAt * 1000).getTime()) &&
      getLegacyReferenceClosureStart(market, legacyQuoteAt) !== null;
    if (censusBps !== null && !legacyHold) {
      totalTracked++;
      const absBps = Math.abs(censusBps);
      allAbsBps.push(absBps);
      const pegThreshold = getDepegThresholdBpsForPegCurrency(meta.flags.pegCurrency);
      const atPeg = admissionEnabled ? absBps < pegThreshold
        : observation?.currentSignal && !signalCrossesThreshold(observation.currentSignal, pegThreshold);
      if (atPeg) coinsAtPeg++;
      if (!worstCurrent || absBps > Math.abs(worstCurrent.rawBps)) {
        worstCurrent = { id: meta.id, symbol: meta.symbol, rawBps: censusBps };
      }
    }
  }

  const medianBps = medianOfRounded(allAbsBps);
  const openIncidentSplit = reconcileOpenIncidents(
    sidecarOpenIncidents,
    sidecarOpenIncidentCandidates,
    activeOpenCoinIds,
    emittedNonNavCoinIds,
    liveCoverageByCoin,
    now,
    activeDepegCount,
  );

  // Flag peg types using fallback rates so frontend can signal stale data
  const fallbackPegTypes = Object.entries(pegRates.sources)
    .filter(([, src]) => src === "fallback")
    .map(([peg]) => peg);
  const fxPegTypes = Object.entries(pegRates.sources)
    .filter(([, src]) => src === "fx")
    .map(([peg]) => peg);

  const degradedReason = analyticsDegradedReason ?? (dexPriceResult.kind === "degraded" ? dexPriceResult.reason : undefined);
  const headers = addFreshnessHeaders(
    {
      "Cache-Control": degradedReason ? CACHE_PROFILES.noStore : CACHE_PROFILES.producerBacked,
    },
    freshnessAsOf,
    API_FRESHNESS_MAX_AGE_SEC.pegSummary,
  );
  if (degradedReason) {
    headers.Warning = analyticsDegradedReason
      ? '199 - "Canonical incident projection unavailable; serving retained analytics"'
      : '199 - "DEX price read failed; cross-checks unavailable"';
  }

  if (targetId !== null) {
    const targetCoin = coins.find((candidate) => candidate.id === targetId) ?? null;
    const projectedCoins: PegSummaryCoin[] = targetCoin ? [targetCoin] : [];
    const targetMeta = TRACKED_META_BY_ID.get(targetId);
    if (targetMeta?.flags.navToken === true && targetMeta.flags.pegCurrency !== "USD") {
      // Preserve same-currency peer FX reference evidence for NAV quote matching so
      // full and projected cohorts produce identical FX-reference verdicts.
      const currency = targetMeta.flags.pegCurrency;
      const seenObservedAt = new Set<number>();
      let evidencePeer: PegSummaryCoin | null = null;
      let legacyPeer: PegSummaryCoin | null = null;
      let hasAdmittedPeer = false;
      for (const peer of coins) {
        if (peer.id === targetId || peer.pegCurrency !== currency) continue;
        const admission = peer.referenceAdmission;
        const ref = peer.pegReference;
        const published = hasPublishedDeviation(peer);
        if (
          published
          && ref?.source === "fx" && ref.usdPerTroyOunce === undefined
          && admission?.status === "admitted" && admission.kind === "fx"
          && admission.reason === "live-reference" && admission.source !== "peer-median"
          && peer.priceObservedAt != null
        ) {
          hasAdmittedPeer = true;
          if (!seenObservedAt.has(peer.priceObservedAt)) {
            seenObservedAt.add(peer.priceObservedAt);
            projectedCoins.push(peer);
          }
        } else if (published && !evidencePeer) {
          evidencePeer = peer;
        } else if (!published && !legacyPeer && !peer.pegReferenceUnavailable && ref && ref.usdPerTroyOunce === undefined && Number.isFinite(ref.valueUsd) && ref.valueUsd > 0) {
          legacyPeer = peer;
        }
      }
      if (!hasAdmittedPeer) {
        if (evidencePeer) projectedCoins.push(evidencePeer);
        else if (legacyPeer) projectedCoins.push(legacyPeer);
      }
    }
    const targetIncident = openIncidentSplit?.openIncidents[targetId];
    return jsonResponse({
      coins: projectedCoins,
      summary: null,
      ...(openIncidentSplit
        ? {
            openIncidents: targetIncident ? { [targetId]: targetIncident } : {},
            openIncidentsAsOfSec: openIncidentSplit.openIncidentsAsOfSec,
          }
        : {}),
      methodology: dewsEnvelope(freshnessAsOf, methodologyVersion),
      ...(degradedReason ? { degradedReason } : {}),
    }, { headers });
  }

  return jsonResponse({
    coins,
    summary: {
      activeDepegCount,
      ...(openIncidentSplit
        ? {
            recentActiveDepegCount: openIncidentSplit.recentActiveDepegCount,
            longRunningActiveDepegCount: openIncidentSplit.longRunningActiveDepegCount,
          }
        : {}),
      medianDeviationBps: medianBps,
      worstCurrent: worstCurrent && { id: worstCurrent.id, symbol: worstCurrent.symbol, bps: Math.round(worstCurrent.rawBps) },
      coinsAtPeg,
      totalTracked,
      depegEventsToday,
      depegEventsYesterday,
      ...(fallbackPegTypes.length > 0 ? { fallbackPegRates: fallbackPegTypes } : {}),
      ...(fxPegTypes.length > 0 ? { fxPegRates: fxPegTypes } : {}),
    },
    ...(openIncidentSplit
      ? {
          openIncidents: openIncidentSplit.openIncidents,
          openIncidentsAsOfSec: openIncidentSplit.openIncidentsAsOfSec,
        }
      : {}),
    methodology: dewsEnvelope(freshnessAsOf, methodologyVersion),
    ...(degradedReason ? { degradedReason } : {}),
  }, { headers });
};
