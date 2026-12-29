import { getPegTaxonomyByCurrency } from "@shared/lib/peg-taxonomy";
import type { TapeEventSeverity, TapeEventTransition } from "@shared/types/tape-event";
import { batchExecute, buildInClause, chunkArray, D1_SAFE_IN_CLAUSE_BIND_LIMIT, executeAtomicBatch } from "./db";
import { D1_BATCH_SIZE } from "./constants";
import { getCache, setCache } from "./db-cache";
import { runWithOverloadRetry } from "./d1-overload-retry";
import { buildTapeEventId, deriveIssuerId } from "./tape-event-helpers";
import type { TapeEventInsert, TapeEventRow } from "./tape-event-types";

const WATERMARK_KEY_PREFIX = "tape-projector:cursor:";

export function tapeProjectorCursorKey(eventClass: string): string {
  return `${WATERMARK_KEY_PREFIX}${eventClass}`;
}

/** Parse a persisted projector watermark. 0 = no rows yet. */
export function parseProjectorWatermark(value: string | null | undefined): number {
  if (value == null) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Read per-class watermark (numeric source-row marker). 0 = no rows yet. */
export async function getProjectorWatermark(db: D1Database, eventClass: string): Promise<number> {
  const row = await getCache(db, tapeProjectorCursorKey(eventClass));
  return parseProjectorWatermark(row?.value);
}

/** Write per-class watermark. */
export async function setProjectorWatermark(
  db: D1Database,
  eventClass: string,
  value: number,
): Promise<void> {
  if (!Number.isFinite(value) || value <= 0) return;
  await setCache(db, tapeProjectorCursorKey(eventClass), String(Math.floor(value)));
}

export interface MakeTapeEventInput {
  type: string;
  severity: TapeEventSeverity;
  ts: number;
  endsAt?: number | null;
  coinId?: string | null;
  /** Defaults to `deriveIssuerId(coinId)` when omitted; pass `null` explicitly to suppress derivation. */
  issuerId?: string | null;
  pegCurrency?: string | null;
  chain?: string | null;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  sourceTable: string;
  sourceRowId: string;
  transition: TapeEventTransition;
  sourceUrl?: string | null;
  methodologyVersion?: string | null;
}

/** Build a canonical `TapeEventInsert` with deterministic `eventId` and defaulted nullable slots. */
export function makeTapeEvent(input: MakeTapeEventInput): TapeEventInsert {
  const coinId = input.coinId ?? null;
  const issuerId = input.issuerId !== undefined ? input.issuerId : deriveIssuerId(coinId);
  return {
    eventId: buildTapeEventId({
      tsMs: input.ts,
      type: input.type,
      sourceTable: input.sourceTable,
      sourceRowId: input.sourceRowId,
      transition: input.transition,
    }),
    type: input.type,
    severity: input.severity,
    ts: input.ts,
    endsAt: input.endsAt ?? null,
    coinId,
    issuerId,
    pegCurrency: input.pegCurrency ?? null,
    chain: input.chain ?? null,
    title: input.title,
    summary: input.summary,
    payload: input.payload,
    sourceTable: input.sourceTable,
    sourceRowId: input.sourceRowId,
    transition: input.transition,
    sourceUrl: input.sourceUrl ?? null,
    methodologyVersion: input.methodologyVersion ?? null,
  };
}

/**
 * Chunked correlated prior-row seek shared by snapshot-diffing projectors
 * (DEWS, Yield warnings, Yield PYS). Callers own the table/index SQL while
 * this helper owns deduplication, D1 bind-limit chunking, and map assembly.
 */
export async function fetchLatestPerCoinBefore<TRow extends { stablecoin_id: string }>(
  db: D1Database,
  input: {
    coinIds: readonly string[];
    since: number;
    buildSql: (requestedValuesSql: string) => string;
  },
): Promise<Map<string, TRow>> {
  const map = new Map<string, TRow>();
  if (input.coinIds.length === 0 || input.since <= 0) return map;
  for (const chunk of chunkArray([...new Set(input.coinIds)], D1_SAFE_IN_CLAUSE_BIND_LIMIT - 1)) {
    const requestedValuesSql = chunk.map(() => "(?)").join(", ");
    const rows = await db
      .prepare(input.buildSql(requestedValuesSql))
      .bind(...chunk, input.since)
      .all<TRow>();
    for (const row of rows.results ?? []) {
      map.set(row.stablecoin_id, row);
    }
  }
  return map;
}

/**
 * Batch-retract previously projected tape claims whose source row became
 * suppressed or ineligible. Each projector provides its own CAS SQL predicate
 * while this helper owns dry-run gating, a single batch timestamp, and chunking.
 */
export async function retractSuppressedClaims<T>(
  db: D1Database,
  input: {
    rows: readonly T[];
    dryRun?: boolean;
    prepareStatement: (db: D1Database, row: T, nowSec: number) => D1PreparedStatement;
  },
): Promise<number> {
  if (input.dryRun === true || input.rows.length === 0) return 0;
  const nowSec = Math.floor(Date.now() / 1000);
  return batchExecute(
    db,
    input.rows.map((row) => input.prepareStatement(db, row, nowSec)),
  );
}

export type TapeEventStatementPreparer<T = TapeEventInsert> = (
  db: D1Database,
  item: T,
  nowSec: number,
) => D1PreparedStatement;

export interface InsertTapeEventsOptions<T = TapeEventInsert> {
  checkpoint?: D1PreparedStatement;
  /** Commit every chunk of `D1_BATCH_SIZE - 1` items atomically with `checkpoint`. */
  checkpointPerBatch?: boolean;
  prepareStatement?: TapeEventStatementPreparer<T>;
  /** Return actual D1 row-change count (excluding checkpoint) instead of attempted item count. */
  countChanges?: boolean;
}

export function tapeEventInsertBindings(event: TapeEventInsert, nowSec: number): unknown[] {
  return [
    event.eventId,
    event.type,
    event.severity,
    event.ts,
    event.endsAt,
    event.coinId,
    event.issuerId,
    event.pegCurrency,
    event.chain,
    event.title,
    event.summary,
    JSON.stringify(event.payload),
    event.sourceTable,
    event.sourceRowId,
    event.transition,
    event.sourceUrl,
    event.methodologyVersion,
    nowSec,
  ];
}

export function prepareDefaultTapeEventInsert(
  db: D1Database,
  event: TapeEventInsert,
  nowSec: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO tape_events
         (event_id, type, severity, ts, ends_at, coin_id, issuer_id, peg_currency,
          chain, title, summary, payload_json, source_table, source_row_id,
          transition, source_url, methodology_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(...tapeEventInsertBindings(event, nowSec));
}

export function prepareInsertIfAbsentTapeEvent(
  db: D1Database,
  event: TapeEventInsert,
  nowSec: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO tape_events
         (event_id, type, severity, ts, ends_at, coin_id, issuer_id, peg_currency,
          chain, title, summary, payload_json, source_table, source_row_id,
          transition, source_url, methodology_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_table, source_row_id, transition) DO NOTHING`,
    )
    .bind(...tapeEventInsertBindings(event, nowSec));
}

function isPreparedStatement<T>(
  value: D1PreparedStatement | InsertTapeEventsOptions<T>,
): value is D1PreparedStatement {
  return typeof (value as D1PreparedStatement).bind === "function"
    && typeof (value as D1PreparedStatement).run === "function";
}

function sumStatementChanges(results: readonly D1Result[], count: number): number {
  let changes = 0;
  for (let i = 0; i < count; i++) {
    changes += Number(results[i]?.meta?.changes ?? 0);
  }
  return changes;
}

/**
 * Persist projected tape events using the default replace-on-source-key writer
 * or a projector-owned CAS `prepareStatement` callback. An optional checkpoint
 * commits atomically with the final bounded event batch (or every batch when
 * `checkpointPerBatch` is set).
 */
export async function insertTapeEvents<T = TapeEventInsert>(
  db: D1Database,
  events: readonly T[],
  checkpointOrOptions?: D1PreparedStatement | InsertTapeEventsOptions<T>,
): Promise<number> {
  const options: InsertTapeEventsOptions<T> = checkpointOrOptions == null
    ? {}
    : isPreparedStatement(checkpointOrOptions)
      ? { checkpoint: checkpointOrOptions }
      : checkpointOrOptions;
  if (events.length === 0 && !options.checkpoint) return 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const prepare = options.prepareStatement ?? (prepareDefaultTapeEventInsert as TapeEventStatementPreparer<T>);
  const stmts = events.map((event) => prepare(db, event, nowSec));
  if (options.checkpoint) {
    const chunkSize = D1_BATCH_SIZE - 1;
    if (options.checkpointPerBatch && stmts.length > 0) {
      let changes = 0;
      for (let start = 0; start < stmts.length; start += chunkSize) {
        const batch = stmts.slice(start, start + chunkSize);
        const results = await executeAtomicBatch(db, [...batch, options.checkpoint], { returnResults: true });
        changes += sumStatementChanges(results, batch.length);
      }
      return options.countChanges ? changes : events.length;
    }
    // Reserve one slot so even an exact multiple of the batch limit ends with
    // event writes and the checkpoint in the same transaction.
    const tailStart = Math.max(0, stmts.length - chunkSize);
    const headChanges = tailStart > 0 ? await batchExecute(db, stmts.slice(0, tailStart)) : 0;
    const tail = stmts.slice(tailStart);
    const tailResults = await executeAtomicBatch(db, [...tail, options.checkpoint], { returnResults: true });
    const tailChanges = sumStatementChanges(tailResults, tail.length);
    return options.countChanges ? headChanges + tailChanges : events.length;
  }
  const changes = await batchExecute(db, stmts);
  return options.countChanges ? changes : events.length;
}

/**
 * Filter a bounded static catalog through the source-key uniqueness index.
 * Each probe reads at most one index entry, avoiding a scan whose cost grows
 * with the complete history for an event type.
 */
export async function filterUnprojectedTapeEvents(
  db: D1Database,
  events: readonly TapeEventInsert[],
): Promise<TapeEventInsert[]> {
  if (events.length === 0) return [];
  const unprojected: TapeEventInsert[] = [];
  // Thirty identity triples stay below D1's 100-bound-parameter limit.
  const chunkSize = 30;
  for (let offset = 0; offset < events.length; offset += chunkSize) {
    const chunk = events.slice(offset, offset + chunkSize);
    const observed = await runWithOverloadRetry(
      () =>
        db.batch<{ ordinal: number }>([
          db.prepare(
            `WITH requested(ordinal, source_table, source_row_id, transition) AS (
               VALUES ${chunk.map((_, index) => `(${index}, ?, ?, ?)`).join(", ")}
             )
             SELECT requested.ordinal
               FROM requested
               CROSS JOIN tape_events AS t INDEXED BY idx_tape_source_key
              WHERE t.source_table = requested.source_table
                AND t.source_row_id = requested.source_row_id
                AND t.transition = requested.transition`,
          ).bind(...chunk.flatMap((event) => [event.sourceTable, event.sourceRowId, event.transition])),
        ]),
      3,
    );
    const observedOrdinals = new Set(observed[0]?.results?.map((row) => row.ordinal));
    for (let index = 0; index < chunk.length; index += 1) {
      if (!observedOrdinals.has(index)) {
        unprojected.push(chunk[index]!);
      }
    }
  }
  return unprojected;
}

// Two groups (type/class and coin) leave ample D1 binds for the fixed filters and cursor.
export const MAX_TAPE_FILTER_VALUES = 24;

export interface TapeEventQueryFilters {
  typeExact?: string[];
  typePrefixes?: string[];        // each entry already stripped of trailing ".*"
  coinIds?: string[];
  pegCurrency?: string | null;
  chain?: string | null;
  severitiesAllowed?: string[];   // already expanded from the floor
  since?: number | null;          // epoch ms inclusive
  until?: number | null;          // epoch ms inclusive
  q?: string | null;              // lowercase substring; matched against title/summary/coin_id
}

export interface TapeEventQueryOptions {
  filters: TapeEventQueryFilters;
  limit: number;
  cursor: { ts: number; id: number } | null;
  includeTotal: boolean;
}

export interface TapeEventQueryResult {
  rows: TapeEventRow[];
  hasMore: boolean;
  total: number | null;
}

/**
 * `tape_events.peg_currency` historically stores either the canonical
 * `PegCurrency` (lifecycle/cemetery rows) or the source's DefiLlama peg type
 * (depeg rows written before the projectors normalized their input). A currency
 * filter must match every spelling the taxonomy admits for the requested
 * currency so stored rows stay reachable without rewriting them.
 */
function pegCurrencyFilterValues(currency: string): string[] {
  const entry = getPegTaxonomyByCurrency(currency);
  if (!entry) return [currency];
  const values = [
    entry.currency,
    ...(entry.currencyAliases ?? []),
    ...(entry.canonicalPegType ? [entry.canonicalPegType] : []),
    ...(entry.pegTypeAliases ?? []),
  ];
  return [...new Set(values)];
}

function buildWhereClause(
  filters: TapeEventQueryFilters,
  cursor: { ts: number; id: number } | null,
): { sql: string; bindings: (string | number)[] } {
  const conditions: string[] = ["suppressed_at IS NULL"];
  const bindings: (string | number)[] = [];

  const typeClauses: string[] = [];
  if (filters.typeExact && filters.typeExact.length > 0) {
    typeClauses.push(...filters.typeExact.map(() => "type = ?"));
    bindings.push(...filters.typeExact);
  }
  if (filters.typePrefixes && filters.typePrefixes.length > 0) {
    typeClauses.push(...filters.typePrefixes.map(() => "instr(LOWER(type), ?) = 1"));
    for (const prefix of filters.typePrefixes) bindings.push(`${prefix.toLowerCase()}.`);
  }
  if (typeClauses.length > 0) {
    conditions.push(`(${typeClauses.join(" OR ")})`);
  }
  if (filters.coinIds && filters.coinIds.length > 0) {
    const coinClauses = filters.coinIds.map(() => "coin_id = ?");
    conditions.push(`(${coinClauses.join(" OR ")})`);
    bindings.push(...filters.coinIds);
  }
  if (filters.pegCurrency) {
    const pegValues = pegCurrencyFilterValues(filters.pegCurrency);
    conditions.push(`peg_currency IN (${buildInClause(pegValues).sql})`);
    bindings.push(...pegValues);
  }
  if (filters.chain) {
    conditions.push("chain = ?");
    bindings.push(filters.chain);
  }
  if (filters.severitiesAllowed && filters.severitiesAllowed.length > 0) {
    const sevClauses = filters.severitiesAllowed.map(() => "severity = ?");
    conditions.push(`(${sevClauses.join(" OR ")})`);
    bindings.push(...filters.severitiesAllowed);
  }
  if (filters.since != null) {
    conditions.push("ts >= ?");
    bindings.push(filters.since);
  }
  if (filters.until != null) {
    conditions.push("ts <= ?");
    bindings.push(filters.until);
  }
  if (filters.q && filters.q.length > 0) {
    conditions.push(
      "(instr(LOWER(title), ?) > 0 OR instr(LOWER(summary), ?) > 0 OR instr(LOWER(coin_id), ?) > 0)",
    );
    bindings.push(filters.q, filters.q, filters.q);
  }
  if (cursor) {
    // (ts, id) DESC keyset.
    conditions.push("(ts < ? OR (ts = ? AND id < ?))");
    bindings.push(cursor.ts, cursor.ts, cursor.id);
  }

  const sql = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`;
  return { sql, bindings };
}

export async function queryTapeEvents(
  db: D1Database,
  options: TapeEventQueryOptions,
): Promise<TapeEventQueryResult> {
  const dataWhere = buildWhereClause(options.filters, options.cursor);
  const dataSql = `SELECT * FROM tape_events${dataWhere.sql} ORDER BY ts DESC, id DESC LIMIT ?`;
  const dataStmt = db.prepare(dataSql).bind(...dataWhere.bindings, options.limit + 1);

  let total: number | null = null;
  let rowsResult: D1Result<TapeEventRow>;

  if (options.includeTotal) {
    const countWhere = buildWhereClause(options.filters, null);
    const countSql = `SELECT COUNT(*) as total FROM tape_events${countWhere.sql}`;
    const countStmt = db.prepare(countSql).bind(...countWhere.bindings);
    const [countResult, dataResult] = await db.batch([countStmt, dataStmt]);
    total = ((countResult.results ?? []) as { total: number }[])[0]?.total ?? 0;
    rowsResult = dataResult as D1Result<TapeEventRow>;
  } else {
    rowsResult = await dataStmt.all<TapeEventRow>();
  }

  const fetched = rowsResult.results ?? [];
  const hasMore = fetched.length > options.limit;
  const rows = hasMore ? fetched.slice(0, options.limit) : fetched;
  return { rows, hasMore, total };
}
