import { readDexPriceLineage } from "../dex-liquidity-price-lineage";
import { decodeJsonString } from "../cache-json";
import { DEX_LIQUIDITY_PUBLISHED_ROW_FILTER } from "../dex-liquidity";
import { getDexAggregateObservedAt } from "../depeg-trust-policy";
import { logMalformedJsonPath } from "../json-decode-observability";
import type { DexPriceChallengerLoadRow } from "./types";
import { getDexPriceSourceEntries } from "@shared/lib/dex-price-sources";
import { isRecord } from "@shared/lib/type-guards";
import { isCurveNavSpotQuoteEvidenceShape } from "../dex-liquidity-curve-policy";

type LegacyJsonDecodeReason = "missing" | "json-parse-failed" | "invalid-shape";

function parseLegacyFiniteNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim().length > 0) return Number(value);
  return Number.NaN;
}

function decodeLegacyJsonArray<T>(
  value: string,
  options: {
    stablecoinId: string;
    source: "dex_liquidity" | "dex_prices";
    context: "dex_liquidity.top_pools_json" | "dex_liquidity.challenger_pools_json" | "dex_prices.price_sources_json";
    updatedAt: number;
  },
  selectEntries: (parsed: unknown) => unknown = (parsed) => parsed,
): T[] | null {
  const decoded = decodeJsonString<T[], LegacyJsonDecodeReason>(value, {
    updatedAt: options.updatedAt,
    missingReason: "missing",
    parseErrorReason: "json-parse-failed",
    normalize: (parsed) => {
      const sources = selectEntries(parsed);
      return Array.isArray(sources)
        ? { ok: true, payload: sources as T[] }
        : { ok: false, reason: "invalid-shape" };
    },
  });
  if (!decoded.ok) {
    logMalformedJsonPath({
      scope: "cron",
      owner: "challenger-persistence",
      context: options.context,
      reason: decoded.reason,
      source: options.source,
      updatedAt: options.updatedAt,
      extra: { stablecoinId: options.stablecoinId },
    });
    return null;
  }
  return decoded.payload;
}

export function isValidChallengerClock(at: number, nowSec: number): boolean {
  return Number.isSafeInteger(at) && at > 0 && at <= nowSec;
}

export async function loadLegacyDexPoolChallengers(
  db: D1Database,
  minPoolTvlUsd: number,
  maxAgeSec: number,
  nowSec: number,
  /** Collects coins whose stored challenger pools at the TVL floor cannot be read. */
  unreadableCoins?: Set<string>,
  /** Coins already covered by an authoritative fresh published challenger snapshot. */
  skipCoins?: ReadonlySet<string>,
): Promise<Map<string, DexPriceChallengerLoadRow[]>> {
  const challengersByStablecoin = new Map<string, DexPriceChallengerLoadRow[]>();

  const cutoffSec = nowSec - maxAgeSec;
  const rows = await db
    .prepare(
      `SELECT stablecoin_id, top_pools_json, challenger_pools_json, updated_at
         FROM dex_liquidity
         WHERE stablecoin_id != '__global__'
           AND (top_pools_json IS NOT NULL OR challenger_pools_json IS NOT NULL)
           AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}`,
    )
    .all<{
      stablecoin_id: string;
      top_pools_json: string | null;
      challenger_pools_json: string | null;
      updated_at: number;
    }>();

  for (const row of rows.results ?? []) {
    if (skipCoins?.has(row.stablecoin_id)) continue;
    const isStaleRow = !isValidChallengerClock(row.updated_at, nowSec) || row.updated_at < cutoffSec;
    const qualifying: DexPriceChallengerLoadRow[] = [];
    if (row.challenger_pools_json != null) {
      const stored = decodeLegacyJsonArray<unknown>(
        row.challenger_pools_json,
        {
          stablecoinId: row.stablecoin_id,
          source: "dex_liquidity",
          context: "dex_liquidity.challenger_pools_json",
          updatedAt: row.updated_at,
        },
      );
      if (stored === null) unreadableCoins?.add(row.stablecoin_id);
      for (const pool of stored ?? []) {
        if (!isRecord(pool)) {
          unreadableCoins?.add(row.stablecoin_id);
          continue;
        }
        const lineage = readDexPriceLineage(pool);
        const curveNavSpotQuote = pool.curveNavSpotQuote !== undefined
          ? (isCurveNavSpotQuoteEvidenceShape(pool.curveNavSpotQuote) ? pool.curveNavSpotQuote : null)
          : undefined;
        const price = ((lineage.upstreamKeys?.length && lineage.pricePoolKeys?.length) || curveNavSpotQuote !== undefined) &&
          typeof pool.lineagePriceUsd === "number"
          ? pool.lineagePriceUsd : parseLegacyFiniteNumber(pool.priceUsd);
        const tvlUsd = parseLegacyFiniteNumber(pool.tvlUsd);
        const tvlInvalid = !Number.isFinite(tvlUsd) || tvlUsd < 0;
        if (!tvlInvalid && tvlUsd < minPoolTvlUsd) continue;
        if (tvlInvalid || curveNavSpotQuote === null || !Number.isFinite(price) || price <= 0) {
          unreadableCoins?.add(row.stablecoin_id);
          continue;
        }
        qualifying.push({
          stablecoinId: row.stablecoin_id,
          ...lineage,
          poolId: typeof pool.poolId === "string" ? pool.poolId : "",
          chain: typeof pool.chain === "string" ? pool.chain : "unknown",
          protocol: typeof pool.protocol === "string" ? pool.protocol : "unknown",
          sourceFamily: typeof pool.sourceFamily === "string" && pool.sourceFamily.length > 0
            ? pool.sourceFamily
            : "legacy-challenger-pools",
          priceUsd: price,
          tvlUsd,
          snapshotAt: row.updated_at,
          publishedAt: row.updated_at,
          priceObservedAt: typeof pool.priceObservedAt === "number" && Number.isFinite(pool.priceObservedAt)
            ? pool.priceObservedAt
            : null,
          ...(curveNavSpotQuote !== undefined ? { curveNavSpotQuote } : {}),
          ...(typeof pool.quotePublishedAtSec === "number" && Number.isSafeInteger(pool.quotePublishedAtSec)
            ? { quotePublishedAtSec: pool.quotePublishedAtSec }
            : {}),
          ...(typeof pool.quoteExpiresAtSec === "number" && Number.isSafeInteger(pool.quoteExpiresAtSec)
            ? { quoteExpiresAtSec: pool.quoteExpiresAtSec }
            : {}),
        });
      }
    }

    // Rows written before the challenger projection existed keep the historical
    // display-slice fallback rather than losing legacy evidence entirely.
    if (qualifying.length === 0 && row.top_pools_json != null) {
      const pools = decodeLegacyJsonArray<unknown>(
        row.top_pools_json,
        {
          stablecoinId: row.stablecoin_id,
          source: "dex_liquidity",
          context: "dex_liquidity.top_pools_json",
          updatedAt: row.updated_at,
        },
      );
      if (pools == null) {
        unreadableCoins?.add(row.stablecoin_id);
        continue;
      }
      if (!Array.isArray(pools) || pools.length === 0) continue;
      for (const pool of pools) {
        if (!isRecord(pool)) {
          unreadableCoins?.add(row.stablecoin_id);
          continue;
        }
        const curveNavSpotQuote = pool.curveNavSpotQuote !== undefined
          ? (isCurveNavSpotQuoteEvidenceShape(pool.curveNavSpotQuote) ? pool.curveNavSpotQuote : null)
          : undefined;
        const rawTvlUsd = parseLegacyFiniteNumber(pool.tvlUsd);
        const boundRaw = pool.challengerTvlUsd !== undefined ? pool.challengerTvlUsd : pool.priceEvidenceTvlUsd;
        const boundTvlUsd = boundRaw !== undefined ? parseLegacyFiniteNumber(boundRaw) : rawTvlUsd;
        const tvlInvalid = !Number.isFinite(rawTvlUsd) || rawTvlUsd < 0 || !Number.isFinite(boundTvlUsd) || boundTvlUsd < 0;
        const tvlUsd = tvlInvalid ? Number.NaN : Math.min(rawTvlUsd, boundTvlUsd);
        if (!tvlInvalid && tvlUsd < minPoolTvlUsd) continue;
        const hasBoundedProjection = typeof pool.challengerTvlUsd === "number";
        const price = hasBoundedProjection
          ? parseLegacyFiniteNumber(pool.displayPrice)
          : parseLegacyFiniteNumber(pool.price);
        if (tvlInvalid || curveNavSpotQuote === null || !Number.isFinite(price) || price <= 0) {
          unreadableCoins?.add(row.stablecoin_id);
          continue;
        }
        qualifying.push({
          stablecoinId: row.stablecoin_id,
          ...readDexPriceLineage(pool),
          poolId: typeof pool.poolId === "string" ? pool.poolId : "",
          chain: typeof pool.chain === "string" ? pool.chain : "unknown",
          protocol: typeof pool.project === "string" ? pool.project : "unknown",
          sourceFamily: "legacy-top-pools",
          priceUsd: price,
          tvlUsd,
          snapshotAt: row.updated_at,
          publishedAt: row.updated_at,
          ...(typeof pool.priceObservedAt === "number" && Number.isFinite(pool.priceObservedAt)
            ? { priceObservedAt: pool.priceObservedAt }
            : {}),
          ...(curveNavSpotQuote !== undefined ? { curveNavSpotQuote } : {}),
          ...(typeof pool.quotePublishedAtSec === "number" && Number.isSafeInteger(pool.quotePublishedAtSec)
            ? { quotePublishedAtSec: pool.quotePublishedAtSec }
            : {}),
          ...(typeof pool.quoteExpiresAtSec === "number" && Number.isSafeInteger(pool.quoteExpiresAtSec)
            ? { quoteExpiresAtSec: pool.quoteExpiresAtSec }
            : {}),
        });
      }
    }

    if (qualifying.length > 0) {
      if (isStaleRow) unreadableCoins?.add(row.stablecoin_id);
      else challengersByStablecoin.set(row.stablecoin_id, qualifying);
    }
  }

  const priceRows = await db
    .prepare(
      "SELECT stablecoin_id, price_sources_json, updated_at FROM dex_prices WHERE price_sources_json IS NOT NULL",
    )
    .all<{ stablecoin_id: string; price_sources_json: string; updated_at: number }>();

  for (const row of priceRows.results ?? []) {
    if (skipCoins?.has(row.stablecoin_id) || challengersByStablecoin.has(row.stablecoin_id)) continue;
    const isStaleRow = !isValidChallengerClock(row.updated_at, nowSec) || row.updated_at < cutoffSec;
    let aggregateObservedAt: number | null | undefined;
    const sources = decodeLegacyJsonArray<unknown>(row.price_sources_json, {
      stablecoinId: row.stablecoin_id,
      source: "dex_prices",
      context: "dex_prices.price_sources_json",
      updatedAt: row.updated_at,
    }, (parsed) => {
      const entries = getDexPriceSourceEntries(parsed, "legacy-challenger");
      if (!entries) return null;
      const clockCarriers = [parsed, ...entries].filter((entry) => isRecord(entry) && "aggregateObservedAt" in entry);
      if (clockCarriers.length > 0) {
        aggregateObservedAt = getDexAggregateObservedAt(Array.isArray(parsed) ? parsed : clockCarriers, nowSec).aggregateObservedAt;
      }
      return entries;
    });
    if (sources == null) {
      unreadableCoins?.add(row.stablecoin_id);
      continue;
    }
    if (!Array.isArray(sources) || sources.length === 0) continue;

    const qualifying: DexPriceChallengerLoadRow[] = [];
    for (const source of sources) {
      if (!isRecord(source)) {
        unreadableCoins?.add(row.stablecoin_id);
        continue;
      }
      // Protocol summaries with receipts belong to the promotion surface.
      if (readDexPriceLineage(source).upstreamKeys !== undefined) continue;
      const price = parseLegacyFiniteNumber(source.price);
      const tvl = parseLegacyFiniteNumber(source.tvl);
      const tvlInvalid = !Number.isFinite(tvl) || tvl < 0;
      if (!tvlInvalid && tvl < minPoolTvlUsd) continue;
      if (
        tvlInvalid ||
        typeof source.chain !== "string" ||
        typeof source.protocol !== "string" ||
        !Number.isFinite(price) ||
        price <= 0
      ) {
        unreadableCoins?.add(row.stablecoin_id);
        continue;
      }
      const legacyAggregateObservedAt = source.observedAt == null ? aggregateObservedAt : null;
      qualifying.push({
        stablecoinId: row.stablecoin_id,
        poolId: `${row.stablecoin_id}:${source.protocol}:${source.chain}`,
        chain: source.chain,
        protocol: source.protocol,
        sourceFamily: "legacy-price-sources",
        priceUsd: price,
        tvlUsd: tvl,
        snapshotAt: row.updated_at,
        publishedAt: row.updated_at,
        ...(typeof source.observedAt === "number" && Number.isFinite(source.observedAt)
          ? { priceObservedAt: source.observedAt }
          : legacyAggregateObservedAt !== undefined && { legacyAggregateObservedAt }),
      });
    }
    if (qualifying.length > 0) {
      if (isStaleRow) unreadableCoins?.add(row.stablecoin_id);
      else challengersByStablecoin.set(row.stablecoin_id, qualifying);
    }
  }

  return challengersByStablecoin;
}
