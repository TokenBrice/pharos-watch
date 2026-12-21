import {
  encodeJsonCursor,
  parseBooleanParam,
  parseJsonCursorParam,
  parseQueryParams,
  resolveOrReject,
} from "../lib/api-params";
import { errorResponse, jsonFreshResponse, jsonResponse } from "../lib/api-response";
import { getLatestSuccessfulCronTimestampResult, buildCronFreshnessMeta, buildCronFreshnessHeaders } from "../lib/api-freshness";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { MAX_TAPE_FILTER_VALUES, queryTapeEvents, type TapeEventQueryFilters } from "../lib/tape-event-store";
import { mapTapeEventRow } from "../lib/tape-event-helpers";
import { logWorkerEvent } from "../lib/structured-log";
import type { TapeEventRow } from "../lib/tape-event-types";
import {
  SEVERITY_RANK,
  TAPE_EVENT_SEVERITY_VALUES,
  type TapeEvent,
  type TapeEventSeverity,
} from "@shared/types/tape-event";
import { PEG_CURRENCY_VALUES } from "@shared/types/core";
import { resolveChainId } from "@shared/types/chain-identity";

const DEFAULT_LIMIT = 50;
const MIN_LIMIT = 1;
const MAX_LIMIT = 500;
const MAX_Q_LENGTH = 200;
const MAX_FILTER_EPOCH_MS = Date.UTC(2100, 0, 1);
// `/api/events` advertises a 10-minute freshness budget; the projector lane
// runs every 30 minutes, so `Warning: 110` fires after ~80 min absent.
const FRESHNESS_MAX_AGE_SEC = 600;

const SEVERITY_SET = new Set<string>(TAPE_EVENT_SEVERITY_VALUES);
const PEG_CURRENCY_SET = new Set<string>(PEG_CURRENCY_VALUES);

function isPrefixWildcard(value: string): boolean {
  return value.endsWith(".*");
}

function isValidSlug(value: string): boolean {
  if (value === "") return false;
  const body = value.endsWith(".*") ? value.slice(0, -2) : value;
  if (body === "") return false;
  for (const segment of body.split(".")) {
    if (!/^[a-z0-9_]+$/.test(segment)) return false;
  }
  return true;
}

function parseIntOrNull(value: string | null): number | null | "invalid" {
  if (value == null || value === "") return null;
  if (!/^\d+$/.test(value)) return "invalid";
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_FILTER_EPOCH_MS) return "invalid";
  return parsed;
}

interface CursorPayload {
  ts: number;
  id: number;
}

function encodeCursor(payload: CursorPayload): string {
  return encodeJsonCursor({ v: 1, ts: payload.ts, id: payload.id });
}

function parseCursor(value: string | null): CursorPayload | null | Response {
  return parseJsonCursorParam(value, (parsed) => {
    if (parsed === null || typeof parsed !== "object") return null;
    const payload = parsed as { v?: unknown; ts?: unknown; id?: unknown };
    if (payload.v !== 1 || typeof payload.ts !== "number" || typeof payload.id !== "number") return null;
    if (!Number.isFinite(payload.ts) || !Number.isFinite(payload.id)) return null;
    return { ts: payload.ts, id: payload.id };
  });
}

function expandTypeFilters(searchParams: URLSearchParams): { exact: string[]; prefixes: string[] } | Response {
  const exact = new Set<string>();
  const prefixes = new Set<string>();

  for (const raw of searchParams.getAll("type")) {
    const value = raw.trim();
    if (!value) continue;
    if (!isValidSlug(value)) return errorResponse(400, `Invalid type: ${raw}`);
    if (isPrefixWildcard(value)) prefixes.add(value.slice(0, -2));
    else exact.add(value);
  }

  for (const raw of searchParams.getAll("class")) {
    const value = raw.trim();
    if (!value) continue;
    if (!isValidSlug(value)) return errorResponse(400, `Invalid class: ${raw}`);
    // `class` is a shortcut for `type=<class>.*`.
    prefixes.add(value);
  }

  if (exact.size + prefixes.size > MAX_TAPE_FILTER_VALUES) {
    return errorResponse(400, `At most ${MAX_TAPE_FILTER_VALUES} distinct type and class filters are allowed`);
  }
  return { exact: [...exact], prefixes: [...prefixes] };
}

function expandSeverityFloor(value: string | null): string[] | Response {
  if (!value) return [];
  if (!SEVERITY_SET.has(value)) {
    return errorResponse(400, `Invalid severityFloor: must be one of ${TAPE_EVENT_SEVERITY_VALUES.join(", ")}`);
  }
  const floorRank = SEVERITY_RANK[value as TapeEventSeverity];
  return TAPE_EVENT_SEVERITY_VALUES.filter((sev) => SEVERITY_RANK[sev] >= floorRank);
}

export const handleEvents = async (db: D1Database, url: URL): Promise<Response> => {
  const params = url.searchParams;
  const eventId = params.get("event");
  if (eventId != null) {
    if (eventId.length === 0 || eventId.length > 200) return errorResponse(400, "Invalid event id");
    const row = await db.prepare("SELECT * FROM tape_events WHERE event_id = ?").bind(eventId).first<TapeEventRow>();
    if (row?.suppressed_at != null) {
      return jsonResponse({ error: "Event not found", reason: row.suppression_reason ?? "event-not-found" }, {
        status: 404, noStore: true,
      });
    }
    const event = row == null ? null : mapTapeEventRow(row).event;
    if (event == null) {
      return jsonResponse({ error: "Event not found", reason: "event-not-found" }, { status: 404, noStore: true });
    }
    const freshness = await getLatestSuccessfulCronTimestampResult(db, "project-tape");
    return jsonFreshResponse({
      events: [event], droppedRows: 0, nextCursor: null, total: 1, totalExact: true,
      _meta: buildCronFreshnessMeta(freshness, FRESHNESS_MAX_AGE_SEC),
    }, { headers: buildCronFreshnessHeaders(freshness, FRESHNESS_MAX_AGE_SEC, CACHE_PROFILES.realtime) });
  }

  const typeFilters = expandTypeFilters(params);
  if (typeFilters instanceof Response) return typeFilters;

  const severitiesAllowed = expandSeverityFloor(params.get("severityFloor"));
  if (severitiesAllowed instanceof Response) return severitiesAllowed;

  const since = parseIntOrNull(params.get("since"));
  if (since === "invalid") return errorResponse(400, "Invalid since: must be epoch ms");
  const until = parseIntOrNull(params.get("until"));
  if (until === "invalid") return errorResponse(400, "Invalid until: must be epoch ms");

  const pagination = parseQueryParams(params, {
    limit: {
      type: "int",
      default: DEFAULT_LIMIT,
      min: MIN_LIMIT,
      max: MAX_LIMIT,
      rangePolicy: "reject",
    },
  });
  if (pagination instanceof Response) return pagination;
  const { limit } = pagination;

  const includeTotal = parseBooleanParam(params.get("includeTotal"), "includeTotal", false);
  if (includeTotal instanceof Response) return includeTotal;

  const cursor = parseCursor(params.get("cursor"));
  if (cursor instanceof Response) return cursor;

  const coinIds = new Set<string>();
  for (const rawCoin of params.getAll("coin")) {
    const coin = rawCoin.trim();
    if (!coin) continue;
    const resolved = resolveOrReject(coin);
    if (resolved instanceof Response) return resolved;
    coinIds.add(resolved.canonicalId);
    if (coinIds.size > MAX_TAPE_FILTER_VALUES) {
      return errorResponse(400, `At most ${MAX_TAPE_FILTER_VALUES} distinct coin filters are allowed`);
    }
  }

  const pegCurrencyRaw = params.get("pegCurrency")?.trim() ?? "";
  const pegCurrency = pegCurrencyRaw.toUpperCase();
  if (pegCurrency && !PEG_CURRENCY_SET.has(pegCurrency)) {
    return errorResponse(400, `Invalid pegCurrency: must be one of ${PEG_CURRENCY_VALUES.join(", ")}`);
  }

  const chainRaw = params.get("chain")?.trim() ?? "";
  const chain = chainRaw ? resolveChainId(chainRaw) : null;
  if (chainRaw && !chain) {
    return errorResponse(400, "Invalid chain: unknown chain");
  }
  const qRaw = params.get("q");
  const q = qRaw ? qRaw.trim().toLowerCase() : "";
  if (q.length > MAX_Q_LENGTH) {
    return errorResponse(400, `Invalid q: must be ${MAX_Q_LENGTH} characters or fewer`);
  }

  const filters: TapeEventQueryFilters = {
    typeExact: typeFilters.exact,
    typePrefixes: typeFilters.prefixes,
    coinIds: [...coinIds],
    pegCurrency: pegCurrency || null,
    chain,
    severitiesAllowed,
    since,
    until,
    q: q.length > 0 ? q : null,
  };

  // Independent bounded reads: do not add a second D1 round trip after mapping
  // a tiny per-coin teaser. The freshness result keeps its own failure verdict.
  const [{ rows, hasMore, total }, freshness] = await Promise.all([
    queryTapeEvents(db, { filters, limit, cursor, includeTotal }),
    getLatestSuccessfulCronTimestampResult(db, "project-tape"),
  ]);

  const events: TapeEvent[] = [];
  let droppedRows = 0;
  for (const row of rows) {
    const { event, quarantine } = mapTapeEventRow(row);
    if (event == null) {
      droppedRows++;
      logWorkerEvent({
        scope: "api",
        level: "warn",
        event: "tape_event_row_dropped",
        route: "/api/events",
        message: "Dropped malformed tape event row",
        metadata: {
          eventId: row.event_id,
          type: row.type,
          sourceTable: row.source_table,
          sourceRowId: row.source_row_id,
          reason: quarantine.reason,
          invalidFields: quarantine.fields,
        },
      });
      continue;
    }
    events.push(event);
  }

  let nextCursor: string | null = null;
  if (hasMore && rows.length > 0) {
    const last = rows[rows.length - 1]!;
    nextCursor = encodeCursor({ ts: last.ts, id: last.id });
  }

  const meta = buildCronFreshnessMeta(freshness, FRESHNESS_MAX_AGE_SEC);

  return jsonFreshResponse(
    {
      events,
      droppedRows,
      nextCursor,
      total: includeTotal ? total : null,
      totalExact: includeTotal,
      _meta: meta,
    },
    {
      headers: buildCronFreshnessHeaders(freshness, FRESHNESS_MAX_AGE_SEC, CACHE_PROFILES.realtime),
    },
  );
};
