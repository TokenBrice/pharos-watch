import { errorResponse } from "../lib/api-response";
import { parseEnumParam, parseOptionalEnumParam } from "../lib/api-params";
import { blacklistEnvelope } from "./methodology-envelopes";
import { buildPaginatedEventResponse } from "../lib/api-pagination";
import { API_CACHE_PROFILES as CACHE_PROFILES } from "@shared/lib/api-cache-profiles";
import { CHAIN_META } from "@shared/types/chain-identity";
import { getMethodologyVersionAt } from "@shared/lib/methodology-versions/windows.generated";
import { toMethodologyVersionLabel } from "@shared/lib/methodology-versions/base";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { getSupportedBlacklistChainIds, getSupportedBlacklistChainNames } from "../lib/blacklist-coverage-manifest";
import {
  type BlacklistEvent,
  type BlacklistSortDirection,
  type BlacklistSortKey,
} from "@shared/types/blacklist";
import { isBlacklistStablecoin } from "@shared/lib/blacklist";
import { blacklistCanonicalEventCountSql } from "@shared/lib/blacklist-event-order";
import { canonicalTronAddress } from "@shared/lib/tron-address";
import { mapBlacklistEventRow, type BlacklistEventRow } from "../lib/blacklist-api";
import { BLACKLIST_PUBLIC_EVENT_SQL } from "../lib/blacklist/shared";
import { loadBlacklistConfigStates } from "../lib/blacklist/config-states";
import { getOldestBlacklistSuccessAt } from "../lib/blacklist/state";
import type { CronTimestampLookupResult } from "../lib/api-freshness";
import { logWorkerEventArgs } from "../lib/structured-log";

async function loadBlacklistFeedFreshness(db: D1Database): Promise<{
  clock: CronTimestampLookupResult;
  onboardingConfigCount: number | null;
}> {
  try {
    const { configStates } = await loadBlacklistConfigStates(db, undefined, {
      maxRetries: 0,
      waitOutResourceWindow: false,
    });
    const { oldestSuccessAt, onboardingConfigCount } = getOldestBlacklistSuccessAt(configStates);
    return {
      clock: oldestSuccessAt != null
        ? { timestamp: oldestSuccessAt, status: "ok" }
        : { timestamp: null, status: "missing" },
      onboardingConfigCount,
    };
  } catch (error) {
    logWorkerEventArgs("api", "warn", "[blacklist] Failed to load roster-wide freshness:", error);
    return {
      clock: { timestamp: null, status: "lookup_failed" },
      onboardingConfigCount: null,
    };
  }
}

const VALID_CHAIN_NAMES = getSupportedBlacklistChainNames();
const VALID_CHAIN_IDS = getSupportedBlacklistChainIds();
const VALID_EVENT_TYPES = new Set(["blacklist", "unblacklist", "destroy"]);
const VALID_SORT_KEYS = new Set<BlacklistSortKey>(["date", "stablecoin", "chain", "event"]);
const VALID_SORT_DIRECTIONS = new Set<BlacklistSortDirection>(["asc", "desc"]);
const BLACKLIST_MAX_OFFSET = 25_000;
const BLACKLIST_ORDER_BY: Record<BlacklistSortKey, Record<BlacklistSortDirection, string>> = {
  date: {
    asc: "timestamp ASC, id ASC",
    desc: "timestamp DESC, id DESC",
  },
  stablecoin: {
    asc: "stablecoin ASC, timestamp DESC, id DESC",
    desc: "stablecoin DESC, timestamp DESC, id DESC",
  },
  chain: {
    asc: "chain_name ASC, timestamp DESC, id DESC",
    desc: "chain_name DESC, timestamp DESC, id DESC",
  },
  event: {
    asc: "event_type ASC, timestamp DESC, id DESC",
    desc: "event_type DESC, timestamp DESC, id DESC",
  },
};

function getBlacklistPageIndex(
  sortBy: BlacklistSortKey,
  filters: { stablecoin: boolean; chain: boolean; chainId: boolean; eventType: boolean },
): string {
  if (sortBy === "stablecoin") return "idx_blacklist_events_public_stablecoin_page";
  if (sortBy === "chain") return "idx_blacklist_events_public_chain_page";
  if (sortBy === "event") return "idx_blacklist_events_public_event_page";
  if (filters.stablecoin) return "idx_blacklist_events_public_stablecoin_page";
  if (filters.chain) return "idx_blacklist_events_public_chain_page";
  if (filters.chainId) return "idx_blacklist_events_public_chain_id_page";
  if (filters.eventType) return "idx_blacklist_events_public_event_page";
  return "idx_blacklist_events_public_date_page";
}

function getBlacklistCursor(sortBy: BlacklistSortKey, sortDirection: BlacklistSortDirection) {
  const primaryDirection: "ASC" | "DESC" = sortDirection === "asc" ? "ASC" : "DESC";
  if (sortBy === "date") {
    return {
      columns: [
        { column: "timestamp", type: "number" as const, direction: primaryDirection, getValue: (row: BlacklistEventRow) => row.timestamp },
        { column: "id", type: "string" as const, direction: primaryDirection, getValue: (row: BlacklistEventRow) => row.id },
      ],
    };
  }

  const primaryColumn = sortBy === "stablecoin"
    ? "stablecoin"
    : sortBy === "chain"
      ? "chain_name"
      : "event_type";
  const getPrimaryValue = (row: BlacklistEventRow) => sortBy === "stablecoin"
    ? row.stablecoin
    : sortBy === "chain"
      ? row.chain_name
      : row.event_type;
  return {
    columns: [
      { column: primaryColumn, type: "string" as const, direction: primaryDirection, getValue: getPrimaryValue },
      { column: "timestamp", type: "number" as const, direction: "DESC" as const, getValue: (row: BlacklistEventRow) => row.timestamp },
      { column: "id", type: "string" as const, direction: "DESC" as const, getValue: (row: BlacklistEventRow) => row.id },
    ],
  };
}

export const handleBlacklist = async (db: D1Database, url: URL): Promise<Response> => {
  const params = url.searchParams;
  const stablecoin = params.get("stablecoin");
  const chain = params.get("chain");
  const chainId = params.get("chainId");
  const eventType = parseOptionalEnumParam(params.get("eventType"), VALID_EVENT_TYPES, "eventType");
  if (eventType instanceof Response) return eventType;
  const query = params.get("q")?.trim() ?? "";
  const sortBy = parseEnumParam(params.get("sortBy"), VALID_SORT_KEYS, "sortBy", "date");
  if (sortBy instanceof Response) return sortBy;
  const sortDirection = parseEnumParam(params.get("sortDirection"), VALID_SORT_DIRECTIONS, "sortDirection", "desc");
  if (sortDirection instanceof Response) return sortDirection;

  const conditions: string[] = [];
  const filterBindings: (string | number)[] = [];
  conditions.push(BLACKLIST_PUBLIC_EVENT_SQL);

  if (stablecoin) {
    const normalized = stablecoin.toUpperCase();
    if (!isBlacklistStablecoin(normalized)) {
      return errorResponse(400, "Invalid stablecoin parameter");
    }
    conditions.push("stablecoin = ?");
    filterBindings.push(normalized);
  }
  if (chain) {
    if (!VALID_CHAIN_NAMES.has(chain)) {
      return errorResponse(400, "Invalid chain parameter");
    }
    conditions.push("chain_name = ?");
    filterBindings.push(chain);
  }
  if (chainId) {
    const normalizedChainId = chainId.toLowerCase();
    if (!VALID_CHAIN_IDS.has(normalizedChainId)) {
      return errorResponse(400, "Invalid chainId parameter");
    }
    if (chain && CHAIN_META[normalizedChainId]?.name !== chain) {
      return errorResponse(400, "chain and chainId parameters do not match");
    }
    conditions.push("chain_id = ?");
    filterBindings.push(normalizedChainId);
  }
  if (eventType) {
    conditions.push("event_type = ?");
    filterBindings.push(eventType);
  }
  if (/^t.{33}$/i.test(query)) {
    const tronHex = canonicalTronAddress(query);
    if (tronHex === null) return errorResponse(400, "Invalid Tron address checksum or format");
    // Current Tron rows store canonical hex. Legacy Base58 rows are case-sensitive.
    conditions.push("(address = ? COLLATE BINARY OR (chain_id = 'tron' AND address = ?))");
    filterBindings.push(query, tronHex);
  } else if (/^0x[0-9a-f]{40}$/i.test(query)) {
    conditions.push("LOWER(address) = ?");
    filterBindings.push(query.toLowerCase());
  } else if (query) {
    if (query.length > 128) return errorResponse(400, "q must be at most 128 characters");
    conditions.push("(CASE WHEN address GLOB 'T*' THEN instr(address, ?) ELSE instr(LOWER(address), ?) END) > 0");
    filterBindings.push(query, query.toLowerCase());
  }

  let onboardingConfigCount: number | null = null;

  return buildPaginatedEventResponse<BlacklistEventRow, BlacklistEvent>(db, {
    tableName: "blacklist_events",
    indexName: getBlacklistPageIndex(sortBy, {
      stablecoin: stablecoin != null,
      chain: chain != null,
      chainId: chainId != null,
      eventType: eventType != null,
    }),
    orderBy: BLACKLIST_ORDER_BY[sortBy][sortDirection],
    queryComment: "pharos:blacklist-events",
    conditions,
    filterBindings,
    // An unfiltered exact total counts the canonical identities in one grouped
    // index scan; any filter keeps the correlated canonical predicate.
    countStatements: filterBindings.length === 0
      ? [db.prepare(blacklistCanonicalEventCountSql("pharos:blacklist-events:count"))]
      : undefined,
    mapRow: mapBlacklistEventRow,
    searchParams: params,
    pagination: {
      defaultLimit: 1000,
      minLimit: 0,
      maxLimit: 1000,
      maxOffset: BLACKLIST_MAX_OFFSET,
      zeroLimitAsDefault: true,
      includeTotalDefault: false,
    },
    cursor: getBlacklistCursor(sortBy, sortDirection),
    freshness: {
      producerJob: "sync-blacklist",
      maxAgeSec: API_FRESHNESS_MAX_AGE_SEC.blacklist,
      resolveClock: async () => {
        const loaded = await loadBlacklistFeedFreshness(db);
        onboardingConfigCount = loaded.onboardingConfigCount;
        return loaded.clock;
      },
    },
    cacheControl: CACHE_PROFILES.producerBacked,
    buildExtraBody: (events, _total, producerClock) => {
      const latestEvent = events.reduce<BlacklistEvent | null>(
        (latest, event) => (latest == null || event.timestamp > latest.timestamp ? event : latest),
        null,
      );
      const coverage = onboardingConfigCount != null
        ? { onboardingConfigCount }
        : undefined;
      // An observed page dates the envelope from its newest event. An empty page
      // has only the confirmed producer output this read was dated against — the
      // request clock is never an observation, and no clock at all means no
      // methodology provenance to publish.
      const latestTs = latestEvent?.timestamp ?? producerClock.timestamp;
      if (latestTs == null) return coverage ? { coverage } : {};
      const methodologyVersion = latestEvent?.methodologyVersion ?? getMethodologyVersionAt("blacklist-tracker", latestTs);
      const methodologyVersionLabel = toMethodologyVersionLabel(methodologyVersion);

      return {
        ...(coverage ? { coverage } : {}),
        methodology: blacklistEnvelope(latestTs, methodologyVersion, methodologyVersionLabel),
      };
    },
  });
};
