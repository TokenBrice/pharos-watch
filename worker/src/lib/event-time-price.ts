import { buildInClause } from "./db";
import { chunkArray } from "./collections";
import { D1_SAFE_IN_CLAUSE_BIND_LIMIT } from "./d1-primitives";
import { boundedWindowWait, runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";
import { buildPriceValidationContext, validatePriceCandidate } from "./price-validation";
import { isObservedPrice, isReplaySafePriceSource } from "@shared/lib/pricing-source-policy";
import { normalizePricingSourceKeys } from "@shared/lib/pricing-sources";
import { protocolParProvider } from "./authoritative-price-sources/protocol-par";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { SUPPLY_HISTORY_MARKET_PRICE_CLOCK_SQL, SUPPLY_HISTORY_MARKET_PRICE_SQL } from "./supply-history-db";

/** One daily `supply_history` snapshot price with its recorded observation clock. */
export interface EventTimePriceHistoryPoint {
  snapshotDate: number;
  price: number;
  /** `supply_history.price_observed_at`: the price's actual observation time, not the day label. */
  observedAt: number;
}

/** One `price_cache` row projected for event-time admission. */
export interface EventTimePriceObservation {
  price: number;
  /** Actual observation clock (`observed_at`, else the writer's effective `updated_at`). */
  observedAt: number;
  source: string | null;
  observedAtMode: string | null;
}

export interface EventTimePriceContext {
  priceObservations: Map<string, EventTimePriceObservation>;
  priceHistory: Map<string, EventTimePriceHistoryPoint[]>;
}

export interface EventTimePriceResolution {
  price: number;
  /** Actual observation clock of the admitted evidence, never the run time. */
  priceTimestamp: number;
  evidence: "supply-history" | "price-cache";
}

/**
 * Event-time price admission window (DEC-08): a price values an event only when
 * `abs(priceObservedAt - eventTimestamp) <= 86_400` seconds, boundaries inclusive.
 * Shared across mint/burn and FreezeWatch valuation lanes.
 */
const EVENT_TIME_PRICE_WINDOW_SEC = DAY_SECONDS;

function isWithinEventTimePriceWindow(observedAt: number, eventTimestamp: number): boolean {
  return Math.abs(observedAt - eventTimestamp) <= EVENT_TIME_PRICE_WINDOW_SEC;
}

/**
 * Same peg-plausibility contract the historical price repair scanner applies
 * before it writes USD totals (`historical_backfill` validation mode).
 */
function isPlausibleEventPrice(stablecoinId: string, price: number): boolean {
  return Number.isFinite(price) && validatePriceCandidate(
    price,
    buildPriceValidationContext({ stablecoinId }),
    "historical_backfill",
  ).accepted;
}

/**
 * Snapshot days scanned around the event day. A snapshot is written during its
 * UTC day with a clock no later than that write, so an observation inside the
 * event window can only sit in a nearby snapshot; the margin also covers a
 * same-day retry that carried an older observation.
 */
const SNAPSHOT_SCAN_MARGIN_SEC = 2 * DAY_SECONDS;

/**
 * Plausible `supply_history` snapshot whose actual price observation clock
 * (`price_observed_at`) is closest to the event and within the event window;
 * ties prefer the later snapshot. The snapshot's UTC day label is never used as
 * an observation time, and rows without a recorded clock never reach here.
 */
function findHistoricalEventPrice(
  priceHistory: Map<string, EventTimePriceHistoryPoint[]>,
  stablecoinId: string,
  timestamp: number,
): EventTimePriceHistoryPoint | null {
  const eventDay = bucketUnixSecondsToUtcDay(timestamp);
  const history = priceHistory.get(stablecoinId) ?? [];
  const firstDay = eventDay - SNAPSHOT_SCAN_MARGIN_SEC;
  const lastDay = eventDay + SNAPSHOT_SCAN_MARGIN_SEC;

  let lo = 0;
  let hi = history.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (history[mid].snapshotDate < firstDay) lo = mid + 1;
    else hi = mid;
  }

  let best: EventTimePriceHistoryPoint | null = null;
  for (let idx = lo; idx < history.length && history[idx].snapshotDate <= lastDay; idx++) {
    const hit = history[idx];
    if (!isWithinEventTimePriceWindow(hit.observedAt, timestamp)) continue;
    if (!isPlausibleEventPrice(stablecoinId, hit.price)) continue;
    if (best == null || Math.abs(hit.observedAt - timestamp) <= Math.abs(best.observedAt - timestamp)) best = hit;
  }
  return best;
}

/**
 * Clock-independent `price_cache` admission: replay-safe source, actual
 * observation, plausible value. Nominal-par routes wrote par under the
 * observed `protocol-redeem` source before their cutover; such legacy rows are
 * not observations, so they are rejected for those route IDs.
 */
function isUsableCacheObservation(stablecoinId: string, observation: EventTimePriceObservation): boolean {
  if (
    protocolParProvider.matches(stablecoinId)
    && normalizePricingSourceKeys(observation.source).includes("protocol-redeem")
  ) {
    return false;
  }
  return isReplaySafePriceSource(observation.source)
    && isObservedPrice({ priceSource: observation.source, priceObservedAtMode: observation.observedAtMode })
    && isPlausibleEventPrice(stablecoinId, observation.price);
}

/**
 * Shared DEC-08 event-time valuation. Candidates are a daily `supply_history`
 * snapshot price admitted through its actual observation clock and a
 * `price_cache` observation that is replay-safe, an actual observation (not a
 * nominal reference, including a legacy par row), and peg-plausible; each must
 * be observed within `±86,400s` of `eventTimestamp`. The candidate observed
 * closest to the event wins (ties prefer `supply_history`). Invalid, missing,
 * and future clocks were already dropped by the loaders. Returns `null`
 * (fail-closed) when no evidence exists inside the window.
 */
export function resolveEventTimePrice(
  stablecoinId: string,
  eventTimestamp: number,
  context: EventTimePriceContext,
): EventTimePriceResolution | null {
  const historical = findHistoricalEventPrice(context.priceHistory, stablecoinId, eventTimestamp);
  const observation = context.priceObservations.get(stablecoinId);
  const cached = observation
    && isUsableCacheObservation(stablecoinId, observation)
    && isWithinEventTimePriceWindow(observation.observedAt, eventTimestamp)
    ? observation
    : null;
  if (
    cached
    && (!historical || Math.abs(cached.observedAt - eventTimestamp) < Math.abs(historical.observedAt - eventTimestamp))
  ) {
    return { price: cached.price, priceTimestamp: cached.observedAt, evidence: "price-cache" };
  }
  if (historical) {
    return { price: historical.price, priceTimestamp: historical.observedAt, evidence: "supply-history" };
  }
  return null;
}

/**
 * Whether any evidence could value an event at or after `sinceSec`: a usable
 * snapshot or cache observation observed no earlier than one event window
 * before it. `false` proves every such event of the coin stays unpriced.
 */
export function hasEventTimePriceEvidenceSince(
  stablecoinId: string,
  sinceSec: number,
  context: EventTimePriceContext,
): boolean {
  const earliestObservedAt = sinceSec - EVENT_TIME_PRICE_WINDOW_SEC;
  const history = context.priceHistory.get(stablecoinId) ?? [];
  if (history.some((point) => point.observedAt >= earliestObservedAt && isPlausibleEventPrice(stablecoinId, point.price))) {
    return true;
  }
  const observation = context.priceObservations.get(stablecoinId);
  return observation != null
    && observation.observedAt >= earliestObservedAt
    && isUsableCacheObservation(stablecoinId, observation);
}

interface PriceCacheObservationRow {
  asset_id: string;
  price: number | null;
  updated_at: number | null;
  observed_at: number | null;
  observed_at_mode: string | null;
  source: string | null;
}

function projectEventTimePriceObservation(
  row: PriceCacheObservationRow,
  assessedAtSec: number,
): EventTimePriceObservation | null {
  const observedAt = row.observed_at ?? row.updated_at;
  if (typeof row.price !== "number" || !Number.isFinite(row.price) || row.price <= 0) return null;
  if (typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) || observedAt <= 0) return null;
  if (observedAt > assessedAtSec) return null;
  return {
    price: row.price,
    observedAt,
    source: row.source ?? null,
    observedAtMode: row.observed_at_mode ?? null,
  };
}

interface SupplyHistoryPriceRow {
  stablecoin_id: string;
  snapshot_date: number;
  price: number;
  price_observed_at: number;
}

export function projectEventTimePriceHistory(
  rows: Array<{ stablecoin_id: string; snapshot_date: number; price: number; price_observed_at: number | null }>,
  assessedAtSec: number,
): Map<string, EventTimePriceHistoryPoint[]> {
  const priceHistory = new Map<string, EventTimePriceHistoryPoint[]>();
  for (const row of rows) {
    const observedAt = row.price_observed_at;
    if (observedAt == null || !Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > assessedAtSec) continue;
    const series = priceHistory.get(row.stablecoin_id) ?? [];
    series.push({ snapshotDate: row.snapshot_date, price: row.price, observedAt });
    priceHistory.set(row.stablecoin_id, series);
  }
  return priceHistory;
}

export interface EventTimePriceLoadOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
  windowWaitLimitMs?: number;
}

function buildEventTimePriceRetryOptions(options?: EventTimePriceLoadOptions): OverloadRetryOptions {
  return {
    allowDocumentedResetErrors: true,
    ...boundedWindowWait(options?.deadlineMs, options?.windowWaitLimitMs),
    ...(options?.deadlineMs != null ? { deadlineMs: options.deadlineMs } : {}),
  };
}

async function loadEventTimePriceHistoryRows(
  db: D1Database,
  idChunks: string[][],
  earliestEventTimestamp?: number,
  latestEventTimestamp?: number,
  options?: EventTimePriceLoadOptions,
): Promise<SupplyHistoryPriceRow[]> {
  const snapshotStart = earliestEventTimestamp == null ? []
    : [bucketUnixSecondsToUtcDay(earliestEventTimestamp) - SNAPSHOT_SCAN_MARGIN_SEC];
  const snapshotEnd = latestEventTimestamp == null ? []
    : [bucketUnixSecondsToUtcDay(latestEventTimestamp) + SNAPSHOT_SCAN_MARGIN_SEC];
  const retryOptions = buildEventTimePriceRetryOptions(options);
  const rows: SupplyHistoryPriceRow[] = [];
  for (const idChunk of idChunks) {
    const historyInClause = buildInClause(idChunk);
    const priceHistoryRows = await runWithOverloadRetry(
      () => db
        .prepare(
          `SELECT stablecoin_id, snapshot_date, ${SUPPLY_HISTORY_MARKET_PRICE_SQL} AS price,
             ${SUPPLY_HISTORY_MARKET_PRICE_CLOCK_SQL} AS price_observed_at
           FROM supply_history WHERE stablecoin_id IN (${historyInClause.sql})${snapshotStart.length ? " AND snapshot_date >= ?" : ""}${snapshotEnd.length ? " AND snapshot_date <= ?" : ""}
             AND ${SUPPLY_HISTORY_MARKET_PRICE_SQL} IS NOT NULL AND ${SUPPLY_HISTORY_MARKET_PRICE_CLOCK_SQL} IS NOT NULL
           ORDER BY stablecoin_id, snapshot_date ASC`,
        )
        .bind(...historyInClause.binds, ...snapshotStart, ...snapshotEnd)
        .all<SupplyHistoryPriceRow>(),
      3,
      options?.signal,
      retryOptions,
    );
    rows.push(...(priceHistoryRows.results ?? []));
  }
  return rows;
}

/**
 * Loads DEC-08 event-time price evidence from `supply_history` and `price_cache`.
 * Observations are assessed against the clock taken after they are read, so a
 * row published during the read is not rejected as future-dated; a clock after
 * that is rejected. The optional event bounds limit the snapshot days read to
 * those `resolveEventTimePrice` can admit for events inside them.
 */
export async function loadEventTimePriceContextBatch(
  db: D1Database,
  stablecoinIds: string[],
  sqlInChunkSize = D1_SAFE_IN_CLAUSE_BIND_LIMIT,
  earliestEventTimestamp?: number,
  latestEventTimestamp?: number,
  options?: EventTimePriceLoadOptions,
): Promise<EventTimePriceContext> {
  const uniqueIds = [...new Set(stablecoinIds)];
  const priceObservations = new Map<string, EventTimePriceObservation>();

  if (uniqueIds.length === 0) {
    return { priceObservations, priceHistory: new Map() };
  }

  const idChunks = chunkArray(uniqueIds, sqlInChunkSize);
  const historyRows = await loadEventTimePriceHistoryRows(
    db,
    idChunks,
    earliestEventTimestamp,
    latestEventTimestamp,
    options,
  );
  const retryOptions = buildEventTimePriceRetryOptions(options);
  const rows: PriceCacheObservationRow[] = [];
  for (const idChunk of idChunks) {
    const priceInClause = buildInClause(idChunk);
    const priceRows = await runWithOverloadRetry(
      () => db
        .prepare(
          `SELECT asset_id, price, updated_at, observed_at, observed_at_mode, source FROM price_cache WHERE asset_id IN (${priceInClause.sql})`,
        )
        .bind(...priceInClause.binds)
        .all<PriceCacheObservationRow>(),
      3,
      options?.signal,
      retryOptions,
    );
    rows.push(...(priceRows.results ?? []));
  }

  const assessedAtSec = Math.floor(Date.now() / 1000);
  const admittedPriceHistory = projectEventTimePriceHistory(historyRows, assessedAtSec);
  for (const row of rows) {
    const observation = projectEventTimePriceObservation(row, assessedAtSec);
    if (observation) priceObservations.set(row.asset_id, observation);
  }

  return { priceObservations, priceHistory: admittedPriceHistory };
}
