import {
  computeBlacklistAmountUsdAtEvent,
  getBlacklistPriceAssetId,
  getNonUsdBlacklistStablecoins,
  isBlacklistStablecoin,
} from "@shared/lib/blacklist";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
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
import { sha256Hex } from "../../src/lib/hash";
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
  planDigest?: string;
  target?: { database: string; location: "local" | "remote" };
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
  planDigest: string;
  assessedAtSec: number;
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

function contractCoinIds(meta: StablecoinMeta, chainId: string): string[] {
  if (isDefiLlamaContractQuoteExcluded(meta.id)) return [];
  const ids = new Set<string>();
  for (const contract of meta.contracts ?? []) {
    if (contract.chain !== chainId) continue;
    const address = contract.address.trim();
    if (!address || !address.startsWith("0x")) continue;
    ids.add(`${contract.chain}:${address}`);
  }
  return [...ids];
}

function sourceRange(events: BlacklistHistoricalUsdCandidateRow[]) {
  const days = events.map((event) => eventDay(event.timestamp));
  return { startSec: Math.min(...days), endSec: Math.max(...days) + DAY_SECONDS };
}

function admitChart(series: HistoricalPriceSeriesResult, assessedAtSec: number): HistoricalPriceSeriesResult {
  return { ...series, points: series.points.filter((point) => point.timestamp <= assessedAtSec) };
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
 * Live runs require the digest of the reviewed preview before CAS-guarded updates.
 * Retire derived caches once if any batch changed rows, including on partial failure.
 */
export async function repairHistoricalBlacklistUsdPrices(
  db: D1Database,
  options: HistoricalBlacklistUsdRepairOptions = {},
): Promise<HistoricalBlacklistUsdRepairResult> {
  const dryRun = options.dryRun ?? true;
  if (!dryRun && !options.planDigest) throw new Error("Execution requires --plan-digest from a reviewed preview");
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

  if (targetSymbols.length === 0) throw new Error("No historical blacklist price assets configured");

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

  const byAssetId = new Map<string, BlacklistHistoricalUsdCandidateRow[]>();
  for (const row of candidateRows) {
    const assetId = isBlacklistStablecoin(row.stablecoin) && getBlacklistPriceAssetId(row.stablecoin);
    if (!assetId) throw new Error("Unexpected historical blacklist asset");
    const events = byAssetId.get(assetId) ?? [];
    events.push(row);
    byAssetId.set(assetId, events);
  }

  const supplyHistory = await loadRepairSupplyHistory(
    db, [...byAssetId.keys()], candidateRows.map((row) => row.timestamp), nowSec,
  );
  const sourceLoader = options.sourceLoader ?? productionHistoricalMintPriceSourceLoader;
  const outcomes = new Map<string, ReturnType<typeof resolveHistoricalMintPrice>>();
  for (const [assetId, events] of byAssetId) {
    throwIfAborted(options.signal);
    const meta = TRACKED_META_BY_ID.get(assetId);
    if (!meta) continue;

    // Use the same admitted evidence for deciding which fallback to fetch and for the final plan.
    const unresolved = (rows: BlacklistHistoricalUsdCandidateRow[], sourceResults: HistoricalPriceSeriesResult[]) =>
      rows.filter((event) => {
        const outcome = resolveHistoricalMintPrice({
          meta, eventTimestamp: event.timestamp, supplyHistory: supplyHistory.get(assetId), sourceResults,
        });
        outcomes.set(event.id, outcome);
        return outcome.disposition !== "recover";
      });
    const sources: HistoricalPriceSeriesResult[] = [];
    let remaining = unresolved(events, sources);
    if (remaining.length === 0) continue;

    if (meta.geckoId) {
      sources.push(admitChart(await sourceLoader.loadCoinGecko({
        meta, ...sourceRange(remaining), coingeckoApiKey: options.coingeckoApiKey ?? null,
      }), nowSec));
      remaining = unresolved(remaining, sources);
      if (remaining.length > 0) {
        sources.push(admitChart(await sourceLoader.loadDefiLlama({
          coinId: `coingecko:${meta.geckoId}`,
          source: `${DEFILLAMA_GECKO_SOURCE}:${meta.geckoId}`,
          ...sourceRange(remaining),
        }), nowSec));
        remaining = unresolved(remaining, sources);
      }
    }

    for (const chainId of new Set(remaining.map((event) => event.chain_id))) {
      let chainEvents = remaining.filter((event) => event.chain_id === chainId);
      const chainSources = [...sources];
      for (const coinId of contractCoinIds(meta, chainId)) {
        throwIfAborted(options.signal);
        chainSources.push(admitChart(await sourceLoader.loadDefiLlama({
          coinId, source: `${DEFILLAMA_CONTRACT_SOURCE}:${coinId}`, ...sourceRange(chainEvents),
        }), nowSec));
        chainEvents = unresolved(chainEvents, chainSources);
        if (chainEvents.length === 0) break;
      }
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
    const outcome = outcomes.get(row.id);
    if (!outcome) {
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

  const planDigest = await sha256Hex(stableJsonStringifyV1({
    domain: "blacklist-historical-usd.v1", target: options.target ?? null,
    stablecoin: options.stablecoin ?? null, limit, afterId: options.afterId ?? null, afterTimestamp, dispositions,
  }));
  if (!dryRun && planDigest !== options.planDigest) {
    throw new Error("Historical USD plan changed. Preview and review the scope and evidence again.");
  }

  let updated = 0;
  let invalidationFailed = false;
  try {
    for (const batch of chunkArray(updateStatements, D1_BATCH_SIZE)) {
      // Check before each attempt. A post-commit abort must not hide the receipt from finally.
      const changes = await executeAtomicBatch(db, () => {
        throwIfAborted(options.signal);
        return batch;
      });
      updated += changes;
      throwIfAborted(options.signal);
      if (changes !== batch.length) throw new Error("Historical USD events changed during execution. Reconcile and preview again.");
    }
  } finally {
    if (updated > 0) invalidationFailed = (await invalidateBlacklistDerivedCaches(db)).failed > 0;
  }
  if (invalidationFailed) throw new Error("blacklist-historical-usd-cache-invalidation-failed");

  return {
    dryRun,
    planDigest,
    assessedAtSec: nowSec,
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
  db, url, coingeckoApiKey, request, planDigest, target,
}: {
  db: D1Database; url: URL; coingeckoApiKey: string | null; request: Request;
  planDigest?: string; target: HistoricalBlacklistUsdRepairOptions["target"];
}): Promise<Response> {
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
    dryRun: dryRun !== "false", planDigest, target, stablecoin, coingeckoApiKey, signal: request.signal,
    limit: limit == null ? undefined : Number(limit), afterId: params.get("afterId"),
  }));
}
