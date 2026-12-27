import {
  computeBlacklistAmountUsdAtEvent,
  getBlacklistPriceAssetId,
  getNonUsdBlacklistStablecoins,
  isBlacklistStablecoin,
} from "@shared/lib/blacklist";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import type { BlacklistStablecoin } from "@shared/types/blacklist";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { throwIfAborted } from "../../src/lib/abort";
import { invalidateBlacklistDerivedCaches } from "../../src/lib/blacklist-cache-invalidation";
import { chunkArray } from "../../src/lib/collections";
import { D1_BATCH_SIZE } from "../../src/lib/constants";
import { D1_SAFE_IN_CLAUSE_BIND_LIMIT } from "../../src/lib/d1-primitives";
import { buildInClause, executeAtomicBatch } from "../../src/lib/db";
import { isDefiLlamaContractQuoteExcluded } from "../../src/lib/defillama-contract-quote-exclusions";
import {
  projectEventTimePriceHistory,
  type EventTimePriceHistoryPoint,
} from "../../src/lib/event-time-price";
import {
  productionHistoricalMintPriceSourceLoader,
  resolveHistoricalMintPrice,
  type HistoricalMintPriceSourceLoader,
  type HistoricalPriceSeriesResult,
} from "../../src/lib/mint-burn-historical-price-repair";
import { SUPPLY_HISTORY_MARKET_PRICE_CLOCK_SQL, SUPPLY_HISTORY_MARKET_PRICE_SQL } from "../../src/lib/supply-history-db";

export const DEFAULT_HISTORICAL_BLACKLIST_USD_REPAIR_LIMIT = 100;
export const MAX_HISTORICAL_BLACKLIST_USD_REPAIR_LIMIT = 500;

const DEFILLAMA_GECKO_SOURCE = "repair:defillama-gecko-chart-event-day";
const DEFILLAMA_CONTRACT_SOURCE = "repair:defillama-contract-chart-event-day";

interface BlacklistHistoricalUsdCandidateRow {
  id: string;
  stablecoin: string;
  chain_id: string;
  amount_native: number;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Layer 2: Programmatic Historical Chart Backfill Helper (Dry-Run Default + CAS)
// ---------------------------------------------------------------------------

export interface HistoricalBlacklistUsdRepairDisposition {
  eventId: string;
  stablecoin: BlacklistStablecoin;
  stablecoinId: string;
  chainId: string;
  timestamp: number;
  amountNative: number;
  amountUsd: number | null;
  disposition: "recover" | "irreducible" | "retry";
  price: number | null;
  priceTimestamp: number | null;
  priceSource: string | null;
  reason: string | null;
}

export interface HistoricalBlacklistUsdRepairOptions {
  /** Defaults to `true`; set `false` to persist CAS updates. */
  dryRun?: boolean;
  limit?: number;
  stablecoin?: BlacklistStablecoin | null;
  afterId?: string | null;
  coingeckoApiKey?: string | null;
  nowSec?: number;
  signal?: AbortSignal;
  sourceLoader?: HistoricalMintPriceSourceLoader;
}

export interface HistoricalBlacklistUsdRepairResult {
  dryRun: boolean;
  limit: number;
  selected: number;
  recovered: number;
  updated: number;
  irreducible: number;
  deferredForRetry: number;
  dispositions: HistoricalBlacklistUsdRepairDisposition[];
}

function normalizeRepairLimit(limit: number | undefined): number {
  if (limit == null) return DEFAULT_HISTORICAL_BLACKLIST_USD_REPAIR_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORICAL_BLACKLIST_USD_REPAIR_LIMIT) {
    throw new Error(`limit must be an integer from 1 to ${MAX_HISTORICAL_BLACKLIST_USD_REPAIR_LIMIT}`);
  }
  return limit;
}

function eventDay(timestamp: number): number {
  return bucketUnixSecondsToUtcDay(timestamp);
}

function contractCoinIds(meta: StablecoinMeta, chainIds: Set<string>): string[] {
  if (isDefiLlamaContractQuoteExcluded(meta.id)) return [];
  const ids = new Set<string>();
  for (const contract of meta.contracts ?? []) {
    if (!chainIds.has(contract.chain)) continue;
    const address = contract.address.trim();
    if (!address || !address.startsWith("0x")) continue;
    ids.add(`${contract.chain}:${address}`);
  }
  return [...ids];
}

async function loadRepairSupplyHistory(
  db: D1Database,
  assetIds: string[],
  timestamps: number[],
  assessedAtSec: number,
): Promise<Map<string, EventTimePriceHistoryPoint[]>> {
  if (assetIds.length === 0 || timestamps.length === 0) return new Map();
  const minDay = Math.min(...timestamps.map(eventDay)) - 2 * DAY_SECONDS;
  const maxDay = Math.max(...timestamps.map(eventDay)) + 2 * DAY_SECONDS;
  const rows: Array<{
    stablecoin_id: string;
    snapshot_date: number;
    price: number;
    price_observed_at: number | null;
  }> = [];
  for (const idChunk of chunkArray(assetIds, D1_SAFE_IN_CLAUSE_BIND_LIMIT)) {
    const inClause = buildInClause(idChunk);
    const result = await db
      .prepare(
        `SELECT stablecoin_id, snapshot_date, ${SUPPLY_HISTORY_MARKET_PRICE_SQL} AS price,
           ${SUPPLY_HISTORY_MARKET_PRICE_CLOCK_SQL} AS price_observed_at
         FROM supply_history
         WHERE stablecoin_id IN (${inClause.sql})
           AND snapshot_date >= ?
           AND snapshot_date <= ?
           AND ${SUPPLY_HISTORY_MARKET_PRICE_SQL} IS NOT NULL
         ORDER BY stablecoin_id ASC, snapshot_date ASC`,
      )
      .bind(...inClause.binds, minDay, maxDay)
      .all<{ stablecoin_id: string; snapshot_date: number; price: number; price_observed_at: number | null }>();
    rows.push(...(result.results ?? []));
  }
  return projectEventTimePriceHistory(rows, assessedAtSec);
}

/**
 * Programmatic Layer-2 historical chart backfill helper for FreezeWatch
 * non-USD/gold/NAV events predating `supply_history.price_observed_at`
 * via the one-shot backfill CLI.
 *
 * Precedence: `supply_history` (DEC-08) -> CoinGecko `market_chart/range` ->
 * DefiLlama `coingecko:{geckoId}` chart -> DefiLlama `{chain}:{address}` chart.
 * Defaults to `dryRun: true`; `dryRun: false` commits CAS-guarded updates and
 * performs a single derived-cache invalidation when rows change.
 */
export async function repairHistoricalBlacklistUsdPrices(
  db: D1Database,
  options: HistoricalBlacklistUsdRepairOptions = {},
): Promise<HistoricalBlacklistUsdRepairResult> {
  const dryRun = options.dryRun ?? true;
  const limit = normalizeRepairLimit(options.limit);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const targetSymbols = options.stablecoin
    ? (() => {
        if (!getBlacklistPriceAssetId(options.stablecoin)) {
          throw new Error(`stablecoin ${options.stablecoin} uses USD-par valuation, not historical asset pricing`);
        }
        return [options.stablecoin];
      })()
    : getNonUsdBlacklistStablecoins();

  const afterTimestamp = options.afterId == null ? null : await db
    .prepare("SELECT timestamp FROM blacklist_events WHERE id = ?")
    .bind(options.afterId).first<number>("timestamp");
  if (options.afterId != null && afterTimestamp == null) {
    throw new Error("Unknown afterId: no matching event in blacklist_events");
  }

  if (targetSymbols.length === 0) {
    return { dryRun, limit, selected: 0, recovered: 0, updated: 0, irreducible: 0, deferredForRetry: 0, dispositions: [] };
  }

  const symbolIn = buildInClause(targetSymbols);
  const candidateRows = (
    await db
      .prepare(
        `/* blacklist-historical-usd-repair-candidates */
         SELECT id, stablecoin, chain_id, amount_native, timestamp
         FROM blacklist_events
         WHERE amount_native IS NOT NULL
           AND amount_usd_at_event IS NULL
           AND suppression_reason IS NULL
           AND stablecoin IN (${symbolIn.sql})
           AND (? IS NULL OR (timestamp, id) > (?, ?))
         ORDER BY timestamp ASC, id ASC
         LIMIT ?`,
      )
      .bind(...symbolIn.binds, afterTimestamp, afterTimestamp, options.afterId ?? null, limit)
      .all<BlacklistHistoricalUsdCandidateRow>()
  ).results ?? [];

  if (candidateRows.length === 0) {
    return { dryRun, limit, selected: 0, recovered: 0, updated: 0, irreducible: 0, deferredForRetry: 0, dispositions: [] };
  }

  const assetIds = [
    ...new Set(
      candidateRows
        .map((row) => (isBlacklistStablecoin(row.stablecoin) ? getBlacklistPriceAssetId(row.stablecoin) : null))
        .filter((id): id is string => id != null),
    ),
  ];
  const supplyHistory = await loadRepairSupplyHistory(
    db,
    assetIds,
    candidateRows.map((row) => row.timestamp),
    nowSec,
  );

  const byAssetId = new Map<string, {
    meta: StablecoinMeta | null;
    events: BlacklistHistoricalUsdCandidateRow[];
    supplyHistory: EventTimePriceHistoryPoint[];
    sourceResults: HistoricalPriceSeriesResult[];
  }>();

  for (const row of candidateRows) {
    if (!isBlacklistStablecoin(row.stablecoin)) continue;
    const assetId = getBlacklistPriceAssetId(row.stablecoin);
    if (!assetId) continue;
    const existing = byAssetId.get(assetId);
    if (existing) {
      existing.events.push(row);
    } else {
      byAssetId.set(assetId, {
        meta: TRACKED_META_BY_ID.get(assetId) ?? null,
        events: [row],
        supplyHistory: supplyHistory.get(assetId) ?? [],
        sourceResults: [],
      });
    }
  }

  const sourceLoader = options.sourceLoader ?? productionHistoricalMintPriceSourceLoader;
  for (const context of byAssetId.values()) {
    throwIfAborted(options.signal);
    if (!context.meta) continue;
    const meta = context.meta;
    let remaining = context.events.filter(
      (event) =>
        resolveHistoricalMintPrice({
          meta,
          eventTimestamp: event.timestamp,
          supplyHistory: context.supplyHistory,
          sourceResults: [],
        }).disposition !== "recover",
    );
    if (remaining.length === 0) continue;

    const pruneResolved = (): void => {
      remaining = remaining.filter(
        (event) =>
          resolveHistoricalMintPrice({
            meta,
            eventTimestamp: event.timestamp,
            supplyHistory: context.supplyHistory,
            sourceResults: context.sourceResults,
          }).disposition !== "recover",
      );
    };

    const sourceRange = (): { startSec: number; endSec: number } => ({
      startSec: Math.min(...remaining.map((event) => eventDay(event.timestamp))),
      endSec: Math.max(...remaining.map((event) => eventDay(event.timestamp))) + DAY_SECONDS,
    });

    if (meta.geckoId) {
      context.sourceResults.push(
        await sourceLoader.loadCoinGecko({
          meta,
          ...sourceRange(),
          coingeckoApiKey: options.coingeckoApiKey ?? null,
        }),
      );
      pruneResolved();
      if (remaining.length > 0) {
        context.sourceResults.push(
          await sourceLoader.loadDefiLlama({
            coinId: `coingecko:${meta.geckoId}`,
            source: `${DEFILLAMA_GECKO_SOURCE}:${meta.geckoId}`,
            ...sourceRange(),
          }),
        );
        pruneResolved();
      }
    }

    if (remaining.length === 0) continue;
    const chainIds = new Set(remaining.map((event) => event.chain_id));
    for (const coinId of contractCoinIds(meta, chainIds)) {
      context.sourceResults.push(
        await sourceLoader.loadDefiLlama({
          coinId,
          source: `${DEFILLAMA_CONTRACT_SOURCE}:${coinId}`,
          ...sourceRange(),
        }),
      );
      pruneResolved();
      if (remaining.length === 0) break;
    }
  }

  const dispositions: HistoricalBlacklistUsdRepairDisposition[] = [];
  const updateStatements: D1PreparedStatement[] = [];
  let recovered = 0;
  let irreducible = 0;
  let deferredForRetry = 0;

  for (const row of candidateRows) {
    if (!isBlacklistStablecoin(row.stablecoin)) continue;
    const assetId = getBlacklistPriceAssetId(row.stablecoin);
    if (!assetId) continue;
    const context = byAssetId.get(assetId);
    if (!context?.meta) {
      irreducible++;
      dispositions.push({
        eventId: row.id,
        stablecoin: row.stablecoin,
        stablecoinId: assetId,
        chainId: row.chain_id,
        timestamp: row.timestamp,
        amountNative: row.amount_native,
        amountUsd: null,
        disposition: "irreducible",
        price: null,
        priceTimestamp: null,
        priceSource: null,
        reason: "stablecoin-metadata-unavailable",
      });
      continue;
    }

    const outcome = resolveHistoricalMintPrice({
      meta: context.meta,
      eventTimestamp: row.timestamp,
      supplyHistory: context.supplyHistory,
      sourceResults: context.sourceResults,
    });
    const amountUsd = outcome.resolution
      ? computeBlacklistAmountUsdAtEvent(row.stablecoin, row.amount_native, outcome.resolution.price)
      : null;

    if (outcome.disposition === "recover" && amountUsd != null && outcome.resolution) {
      recovered++;
      dispositions.push({
        eventId: row.id,
        stablecoin: row.stablecoin,
        stablecoinId: assetId,
        chainId: row.chain_id,
        timestamp: row.timestamp,
        amountNative: row.amount_native,
        amountUsd,
        disposition: "recover",
        price: outcome.resolution.price,
        priceTimestamp: outcome.resolution.priceTimestamp,
        priceSource: outcome.resolution.priceSource,
        reason: null,
      });
      if (!dryRun) {
        updateStatements.push(
          db
            .prepare(
              `UPDATE blacklist_events
               SET amount_usd_at_event = ?
               WHERE id = ?
                 AND stablecoin = ? AND chain_id = ? AND timestamp = ?
                 AND amount_native IS ?
                 AND amount_usd_at_event IS NULL
                 AND suppression_reason IS NULL`,
            )
            .bind(amountUsd, row.id, row.stablecoin, row.chain_id, row.timestamp, row.amount_native),
        );
      }
    } else if (outcome.disposition === "retry") {
      deferredForRetry++;
      dispositions.push({
        eventId: row.id,
        stablecoin: row.stablecoin,
        stablecoinId: assetId,
        chainId: row.chain_id,
        timestamp: row.timestamp,
        amountNative: row.amount_native,
        amountUsd: null,
        disposition: "retry",
        price: null,
        priceTimestamp: null,
        priceSource: null,
        reason: outcome.reason,
      });
    } else {
      irreducible++;
      dispositions.push({
        eventId: row.id,
        stablecoin: row.stablecoin,
        stablecoinId: assetId,
        chainId: row.chain_id,
        timestamp: row.timestamp,
        amountNative: row.amount_native,
        amountUsd: null,
        disposition: "irreducible",
        price: null,
        priceTimestamp: null,
        priceSource: null,
        reason: outcome.reason ?? "event-usd-uncomputable",
      });
    }
  }

  let updated = 0;
  if (!dryRun && updateStatements.length > 0) {
    for (let offset = 0; offset < updateStatements.length; offset += D1_BATCH_SIZE) {
      throwIfAborted(options.signal);
      const results = await executeAtomicBatch(db, updateStatements.slice(offset, offset + D1_BATCH_SIZE), {
        signal: options.signal,
        returnResults: true,
      });
      for (const entry of results) {
        if (Number(entry?.meta?.changes ?? 0) > 0) updated++;
      }
    }
    if (updated > 0) {
      const invalidation = await invalidateBlacklistDerivedCaches(db);
      if (invalidation.failed) throw new Error("blacklist-historical-usd-cache-invalidation-failed");
    }
  }

  return {
    dryRun,
    limit,
    selected: candidateRows.length,
    recovered,
    updated,
    irreducible,
    deferredForRetry,
    dispositions,
  };
}

export async function handleBackfillBlacklistHistoricalUsd({
  db, url, coingeckoApiKey, request,
}: { db: D1Database; url: URL; coingeckoApiKey: string | null; request: Request }): Promise<Response> {
  const params = url.searchParams;
  for (const key of params.keys()) {
    if (!["dryRun", "stablecoin", "limit", "afterId"].includes(key) || params.getAll(key).length !== 1 || !params.get(key)) {
      throw new Error("Invalid or repeated historical USD repair parameter");
    }
  }
  const stablecoin = params.get("stablecoin");
  if (stablecoin != null && !isBlacklistStablecoin(stablecoin)) throw new Error("Unknown blacklist symbol");
  const dryRun = params.get("dryRun");
  if (dryRun !== "true" && dryRun !== "false") throw new Error("Preview with dryRun=true before specifying dryRun=false");
  const limit = params.get("limit");
  if (limit != null && !/^[0-9]+$/.test(limit)) throw new Error("Invalid limit");
  return Response.json(await repairHistoricalBlacklistUsdPrices(db, {
    dryRun: dryRun !== "false", stablecoin, coingeckoApiKey, signal: request.signal,
    limit: limit == null ? undefined : Number(limit), afterId: params.get("afterId"),
  }));
}
