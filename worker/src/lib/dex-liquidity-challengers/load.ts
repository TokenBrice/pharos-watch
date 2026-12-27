import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { canonicalExitRouteScopedKey } from "@shared/types/exit-route-identity";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { toErrorMessage } from "@shared/lib/error-utils";
import { isRecord } from "@shared/lib/type-guards";
import { readDexPriceLineage, type DexPriceLineage } from "../dex-liquidity-price-lineage";
import { isValidChallengerClock, loadLegacyDexPoolChallengers } from "./legacy";
import { DEX_LIQUIDITY_PUBLISHED_ROW_FILTER } from "../dex-liquidity";
import {
  isFreshDexPoolObservation,
  validateClockedCurveNavCaptureRecord,
} from "../depeg-trust-policy";
import { recordRuntimeFallbackUsage } from "../runtime-fallback-telemetry";
import { CHALLENGER_LINEAGE_PRICE } from "./types";
import {
  CURVE_NAV_SPOT_QUOTE_POLICY,
  isCurveNavSpotQuoteEvidenceShape,
  type CurveNavSpotQuoteEvidence,
} from "../dex-liquidity-curve-policy";
import type {
  DexPriceChallengerLoadRow,
  DexPriceChallengerLoadDiagnostics,
  DexPriceChallengerLoadResult,
} from "./types";

export type {
  DexPriceChallengerLoadRow,
  DexPriceChallengerLoadDiagnostics,
  DexPriceChallengerLoadResult,
};

type LegacyDexPoolChallengerLoadResult = Awaited<ReturnType<typeof loadLegacyDexPoolChallengers>>;

function isChallengerObservationFresh(row: DexPriceChallengerLoadRow, nowSec: number): boolean {
  if (
    row.curveNavSpotQuote !== undefined ||
    row.quotePublishedAtSec !== undefined ||
    row.quoteExpiresAtSec !== undefined
  ) {
    if (
      !isCurveNavSpotQuoteEvidenceShape(row.curveNavSpotQuote) ||
      row.priceObservedAt == null ||
      !Number.isSafeInteger(row.priceObservedAt) ||
      row.priceObservedAt <= 0 ||
      row.priceObservedAt > nowSec
    ) {
      return false;
    }
    if (
      row.quoteExpiresAtSec !== undefined &&
      (!Number.isSafeInteger(row.quoteExpiresAtSec) || nowSec >= row.quoteExpiresAtSec)
    ) {
      return false;
    }
    const maxAgeSec = CURVE_NAV_SPOT_QUOTE_POLICY.quoteMaxAgeSec;
    if (
      nowSec - row.snapshotAt >= maxAgeSec ||
      nowSec - row.publishedAt >= maxAgeSec
    ) {
      return false;
    }
    const effectivePublishedAtSec = row.quotePublishedAtSec ?? row.publishedAt;
    if (
      !Number.isSafeInteger(effectivePublishedAtSec) ||
      effectivePublishedAtSec <= 0 ||
      effectivePublishedAtSec > nowSec ||
      nowSec - effectivePublishedAtSec >= maxAgeSec
    ) {
      return false;
    }
    return validateClockedCurveNavCaptureRecord(row.curveNavSpotQuote, {
      nowSec,
      effectivePublishedAtSec,
      publicationUpdatedAt: row.snapshotAt,
      aggregateObservedAt: row.priceObservedAt,
    }).reason == null;
  }
  if (row.legacyAggregateObservedAt !== undefined) {
    const observedAt = row.legacyAggregateObservedAt;
    return observedAt != null && Number.isSafeInteger(observedAt) && observedAt > 0 &&
      observedAt <= nowSec && nowSec - observedAt <= DEX_FRESHNESS_SEC;
  }
  return (row.priceObservedAt == null && row.upstreamKeys === undefined) ||
    isFreshDexPoolObservation(row.priceObservedAt, nowSec);
}

function isValidPoolTvl(tvl: unknown): tvl is number {
  return typeof tvl === "number" && Number.isFinite(tvl) && tvl >= 0;
}

/** Too old to challenge, yet dated inside the hourly publication budget. Curve NAV quotes carry their own expiry instead. */
function isAgedChallengerObservation(row: DexPriceChallengerLoadRow, nowSec: number): boolean {
  const observedAt = row.priceObservedAt;
  return row.curveNavSpotQuote === undefined && row.quotePublishedAtSec === undefined && row.quoteExpiresAtSec === undefined &&
    Number.isFinite(row.priceUsd) && row.priceUsd > 0 && isValidPoolTvl(row.tvlUsd) &&
    observedAt != null && Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= nowSec &&
    !isFreshDexPoolObservation(observedAt, nowSec) && nowSec - observedAt <= DEX_FRESHNESS_SEC;
}

function readStoredChallengerLineage(
  json: string | null | undefined,
): DexPriceLineage & {
  priceUsd?: number;
  curveNavSpotQuote?: CurveNavSpotQuoteEvidence;
  quotePublishedAtSec?: number;
  quoteExpiresAtSec?: number;
} {
  if (json == null) return {};
  try {
    const receipt: unknown = JSON.parse(json);
    if (isRecord(receipt)) {
      if (Object.keys(receipt).length === 0) return {};
      const hasLineageKeys = "pricePoolKeys" in receipt && "upstreamKeys" in receipt;
      const hasCurveNav = "curveNavSpotQuote" in receipt;
      if (hasLineageKeys || hasCurveNav) {
        const lineage = hasLineageKeys ? readDexPriceLineage(receipt) : {};
        if (hasCurveNav && !isCurveNavSpotQuoteEvidenceShape(receipt.curveNavSpotQuote)) {
          return { pricePoolKeys: [], upstreamKeys: [] };
        }
        const lineageOk = !hasLineageKeys || Boolean(lineage.upstreamKeys?.length && lineage.pricePoolKeys?.length);
        const quotePublishedAtSec =
          typeof receipt.quotePublishedAtSec === "number" && Number.isSafeInteger(receipt.quotePublishedAtSec) && receipt.quotePublishedAtSec > 0
            ? receipt.quotePublishedAtSec
            : undefined;
        const quoteExpiresAtSec =
          typeof receipt.quoteExpiresAtSec === "number" && Number.isSafeInteger(receipt.quoteExpiresAtSec) && receipt.quoteExpiresAtSec > 0
            ? receipt.quoteExpiresAtSec
            : undefined;
        return {
          ...lineage,
          ...(lineageOk && typeof receipt.priceUsd === "number" && { priceUsd: receipt.priceUsd }),
          ...(hasCurveNav ? { curveNavSpotQuote: receipt.curveNavSpotQuote as CurveNavSpotQuoteEvidence } : {}),
          ...(quotePublishedAtSec !== undefined ? { quotePublishedAtSec } : {}),
          ...(quoteExpiresAtSec !== undefined ? { quoteExpiresAtSec } : {}),
        };
      }
    }
  } catch { /* Malformed receipts cannot establish independence. */ }
  return { pricePoolKeys: [], upstreamKeys: [] };
}

async function hasLegacyCandidatesWithoutSnapshots(db: D1Database): Promise<boolean> {
  const sources = [
    `SELECT stablecoin_id
     FROM dex_liquidity
     WHERE stablecoin_id != '__global__'
       AND (top_pools_json IS NOT NULL OR challenger_pools_json IS NOT NULL)
       AND ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}
       AND NOT EXISTS (
         SELECT 1
         FROM dex_price_challenger_snapshots snapshots
         WHERE snapshots.stablecoin_id = dex_liquidity.stablecoin_id
         UNION ALL
         SELECT 1 FROM dex_price_challenger_heads_v2 heads
          WHERE heads.stablecoin_id = dex_liquidity.stablecoin_id
       )
       AND stablecoin_id IN (SELECT value FROM json_each(?))
     LIMIT 1`,
    `SELECT stablecoin_id
     FROM dex_prices
     WHERE price_sources_json IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM dex_price_challenger_snapshots snapshots
         WHERE snapshots.stablecoin_id = dex_prices.stablecoin_id
         UNION ALL
         SELECT 1 FROM dex_price_challenger_heads_v2 heads
          WHERE heads.stablecoin_id = dex_prices.stablecoin_id
       )
       AND stablecoin_id IN (SELECT value FROM json_each(?))
     LIMIT 1`,
  ];

  const active = JSON.stringify([...WORKER_ACTIVE_IDS]);
  for (const sql of sources) {
    const rows = await db.prepare(sql).bind(active).all<{ stablecoin_id: string }>();
    if ((rows.results ?? []).length > 0) return true;
  }

  return false;
}

export async function loadPublishedDexPoolChallengers(
  db: D1Database,
  minPoolTvlUsd: number,
  maxAgeSec: number,
  nowSec: number,
): Promise<DexPriceChallengerLoadResult> {
  let legacy: LegacyDexPoolChallengerLoadResult | null = null;
  const legacyUnreadableCoins = new Set<string>();
  const challengersByStablecoin = new Map<string, DexPriceChallengerLoadRow[]>();
  const emptyPublishedCoins: string[] = [];
  const incompletePublishedCoins: string[] = [];
  const staleSnapshotCoins: string[] = [];
  const legacyFallbackCoins = new Set<string>();
  const publishedCoins = new Set<string>();
  const legacyUsedCoins = new Set<string>();
  const loadLegacy = async (): Promise<LegacyDexPoolChallengerLoadResult> => {
    legacy ??= await loadLegacyDexPoolChallengers(db, minPoolTvlUsd, maxAgeSec, nowSec, legacyUnreadableCoins, publishedCoins);
    return legacy;
  };

  // Read the visibility pointer and its exact generation in one SQLite snapshot.
  // LEFT JOIN preserves authoritative empty pointers during publication cleanup.
  const readSnapshot = async (storeLineage: boolean) => db.prepare(
    `SELECT heads.stablecoin_id, publication.snapshot_at, publication.published_at,
            heads.has_rows, heads.source_coverage_complete,
            payload.pool_id, payload.chain, payload.protocol, payload.source_family,
            payload.price_usd, payload.tvl_usd, payload.price_observed_at, ${storeLineage ? "payload.price_lineage_json" : "NULL"} AS price_lineage_json, 2 AS storage_version
       FROM dex_price_challenger_heads_v2 heads
       JOIN dex_price_challenger_publications_v2 publication
         ON publication.publication_id = heads.publication_id AND publication.sealed = 1
       LEFT JOIN dex_price_challenger_payloads_v2 payload
         ON payload.stablecoin_id = heads.stablecoin_id
        AND payload.publication_id = heads.publication_id
      WHERE heads.stablecoin_id != '__global__'
      UNION ALL
     SELECT snapshots.stablecoin_id, snapshots.snapshot_at, snapshots.published_at,
            snapshots.has_rows, snapshots.source_coverage_complete,
            payload.pool_id, payload.chain, payload.protocol, payload.source_family,
            payload.price_usd, payload.tvl_usd, NULL AS price_observed_at, NULL AS price_lineage_json, 1 AS storage_version
       FROM dex_price_challenger_snapshots snapshots
       LEFT JOIN dex_price_challengers payload
         ON payload.stablecoin_id = snapshots.stablecoin_id
        AND payload.snapshot_at = snapshots.snapshot_at
      WHERE snapshots.stablecoin_id != '__global__'
        AND NOT EXISTS (SELECT 1 FROM dex_price_challenger_heads_v2 heads
                         WHERE heads.stablecoin_id = snapshots.stablecoin_id)`,
  ).all<{
    stablecoin_id: string;
    snapshot_at: number;
    published_at: number;
    has_rows: number;
    source_coverage_complete: number;
    pool_id: string | null;
    chain: string;
    protocol: string;
    source_family: string;
    price_usd: number | typeof CHALLENGER_LINEAGE_PRICE;
    tvl_usd: number;
    price_observed_at: number | null;
    price_lineage_json?: string | null;
    storage_version: number;
  }>();
  const joined = await readSnapshot(true).catch((error: unknown) => {
    if (!/no such column: (?:payload\.)?price_lineage_json\b/i.test(toErrorMessage(error))) throw error;
    return readSnapshot(false);
  });
  const snapshotByCoin = new Map<string, (NonNullable<typeof joined.results>)[number]>();
  const rowsByCoinAndSnapshot = new Map<string, DexPriceChallengerLoadRow[]>();
  const malformedAtMinTvlKeys = new Set<string>();
  for (const row of joined.results ?? []) {
    snapshotByCoin.set(row.stablecoin_id, row);
    if (row.pool_id == null) continue;
    const key = `${row.stablecoin_id}:${row.snapshot_at}`;
    const existing = rowsByCoinAndSnapshot.get(key) ?? [];
    const { priceUsd: lineagePrice, ...lineage } = readStoredChallengerLineage(row.price_lineage_json);
    const priceUsd = row.price_usd === CHALLENGER_LINEAGE_PRICE ? lineagePrice : row.price_usd;
    // Preserve authoritative membership even when the only receipt is unusable.
    rowsByCoinAndSnapshot.set(key, existing);
    if (typeof priceUsd !== "number") {
      if (!isValidPoolTvl(row.tvl_usd) || row.tvl_usd >= minPoolTvlUsd) malformedAtMinTvlKeys.add(key);
      continue;
    }
    existing.push({
      ...lineage,
      stablecoinId: row.stablecoin_id,
      poolId: row.pool_id,
      chain: row.chain,
      protocol: row.protocol,
      sourceFamily: row.source_family,
      priceUsd,
      tvlUsd: row.tvl_usd,
      snapshotAt: row.snapshot_at,
      publishedAt: row.published_at,
      ...(row.storage_version === 2 ? { priceObservedAt: row.price_observed_at } : {}),
    });
  }

  const expiredObservationSnapshots = new Map<string, number>();
  const unreadableAtMinTvlCoins = new Set<string>();
  const agedAtMinTvlRows: DexPriceChallengerLoadRow[] = [];
  const headRequiredPools = new Map<string, DexPriceChallengerLoadRow[] | "unmatchable">();
  for (const snapshot of snapshotByCoin.values()) {
    // Validate heads before considering any payload or accepting an authoritative empty.
    if (!isValidChallengerClock(snapshot.snapshot_at, nowSec) || !isValidChallengerClock(snapshot.published_at, nowSec) ||
      snapshot.published_at < snapshot.snapshot_at) {
      staleSnapshotCoins.push(snapshot.stablecoin_id);
      unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
      continue;
    }
    const key = `${snapshot.stablecoin_id}:${snapshot.snapshot_at}`;
    const rows = rowsByCoinAndSnapshot.get(key) ?? [];
    const freshRows = rows.filter((row) => isChallengerObservationFresh(row, nowSec));
    if (freshRows.length < rows.length) expiredObservationSnapshots.set(snapshot.stablecoin_id, snapshot.snapshot_at);
    const hasInvalidTvlRow = rows.some((row) => !isValidPoolTvl(row.tvlUsd));
    const hasKnownAtMinTvl = malformedAtMinTvlKeys.has(key) || snapshot.has_rows === 1 && (rows.length === 0 ||
      hasInvalidTvlRow || rows.some((row) => isValidPoolTvl(row.tvlUsd) && row.tvlUsd >= minPoolTvlUsd));
    const hasUnreadableAtMinTvl = malformedAtMinTvlKeys.has(key) || rows.some((row) =>
      !isValidPoolTvl(row.tvlUsd) ||
      (row.tvlUsd >= minPoolTvlUsd &&
        ((!isChallengerObservationFresh(row, nowSec) && !isAgedChallengerObservation(row, nowSec)) || !Number.isFinite(row.priceUsd) || row.priceUsd <= 0)));

    const ageSec = nowSec - snapshot.snapshot_at;
    if (ageSec > maxAgeSec) {
      staleSnapshotCoins.push(snapshot.stablecoin_id);
      if (WORKER_ACTIVE_IDS.has(snapshot.stablecoin_id)) legacyFallbackCoins.add(snapshot.stablecoin_id);
      if (hasKnownAtMinTvl || !snapshot.source_coverage_complete) {
        unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
        headRequiredPools.set(
          snapshot.stablecoin_id,
          malformedAtMinTvlKeys.has(key) || !snapshot.source_coverage_complete || (snapshot.has_rows === 1 && rows.length === 0) || hasInvalidTvlRow
            ? "unmatchable"
            : rows.filter((row) => isValidPoolTvl(row.tvlUsd) && row.tvlUsd >= minPoolTvlUsd),
        );
      }
      continue;
    }

    if (!snapshot.source_coverage_complete) {
      incompletePublishedCoins.push(snapshot.stablecoin_id);
      if (WORKER_ACTIVE_IDS.has(snapshot.stablecoin_id)) legacyFallbackCoins.add(snapshot.stablecoin_id);
      unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
      headRequiredPools.set(snapshot.stablecoin_id, "unmatchable");
      continue;
    }

    if (snapshot.has_rows === 0) {
      challengersByStablecoin.set(snapshot.stablecoin_id, []);
      publishedCoins.add(snapshot.stablecoin_id);
      emptyPublishedCoins.push(snapshot.stablecoin_id);
      continue;
    }

    if (rowsByCoinAndSnapshot.has(key)) {
      if (hasUnreadableAtMinTvl) unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
      agedAtMinTvlRows.push(...rows.filter((row) => isValidPoolTvl(row.tvlUsd) && row.tvlUsd >= minPoolTvlUsd && isAgedChallengerObservation(row, nowSec)));
      challengersByStablecoin.set(
        snapshot.stablecoin_id,
        freshRows
          .filter((row) => Number.isFinite(row.priceUsd) && row.priceUsd > 0 && isValidPoolTvl(row.tvlUsd) && row.tvlUsd >= minPoolTvlUsd)
          .sort((a, b) => b.tvlUsd - a.tvlUsd || a.poolId.localeCompare(b.poolId)),
      );
      publishedCoins.add(snapshot.stablecoin_id);
    } else {
      unreadableAtMinTvlCoins.add(snapshot.stablecoin_id);
      if (WORKER_ACTIVE_IDS.has(snapshot.stablecoin_id)) legacyFallbackCoins.add(snapshot.stablecoin_id);
      headRequiredPools.set(snapshot.stablecoin_id, "unmatchable");
    }
  }

  const needsLegacy =
    legacyFallbackCoins.size > 0 ||
    await hasLegacyCandidatesWithoutSnapshots(db);

  if (needsLegacy) {
    const loadedLegacy = await loadLegacy();
    for (const [coinId, legacyRows] of loadedLegacy) {
      if (!WORKER_ACTIVE_IDS.has(coinId) || publishedCoins.has(coinId)) continue;
      if (!legacyFallbackCoins.has(coinId) && snapshotByCoin.has(coinId)) continue;
      for (const row of legacyRows) {
        if (isChallengerObservationFresh(row, nowSec)) continue;
        if (isAgedChallengerObservation(row, nowSec)) agedAtMinTvlRows.push(row);
        else unreadableAtMinTvlCoins.add(coinId);
      }
      const expiredSnapshot = expiredObservationSnapshots.get(coinId);
      const freshLegacyRows = legacyRows.filter((row) =>
        isChallengerObservationFresh(row, nowSec) &&
        (row.priceObservedAt != null || expiredSnapshot === undefined || row.snapshotAt > expiredSnapshot));
      if (freshLegacyRows.length > 0) {
        challengersByStablecoin.set(coinId, freshLegacyRows);
        legacyFallbackCoins.add(coinId);
        legacyUsedCoins.add(coinId);
        const requiredHeadPools = headRequiredPools.get(coinId);
        const headPoolsSuperseded =
          requiredHeadPools === undefined ||
          (requiredHeadPools !== "unmatchable" &&
            requiredHeadPools.every((headRow) => {
              const headPoolId = canonicalExitRouteScopedKey(headRow.chain, headRow.poolId);
              return headRow.poolId.trim().length > 0 && freshLegacyRows.some((legacyRow) =>
                legacyRow.sourceFamily !== "legacy-price-sources" &&
                canonicalExitRouteScopedKey(legacyRow.chain, legacyRow.poolId) === headPoolId &&
                legacyRow.snapshotAt > headRow.snapshotAt &&
                isFreshDexPoolObservation(legacyRow.priceObservedAt, nowSec),
              );
            }));
        if (
          headPoolsSuperseded &&
          freshLegacyRows.length === legacyRows.length && !legacyUnreadableCoins.has(coinId) &&
          snapshotByCoin.get(coinId)?.source_coverage_complete !== 0 &&
          freshLegacyRows.every((row) => isFreshDexPoolObservation(row.priceObservedAt, nowSec))
        ) {
          unreadableAtMinTvlCoins.delete(coinId);
        }
      }
    }
  }

  for (const coinId of legacyUnreadableCoins) if (!publishedCoins.has(coinId)) unreadableAtMinTvlCoins.add(coinId);

  const hasPublished = publishedCoins.size > 0;
  const hasLegacy = legacyUsedCoins.size > 0;
  if (hasLegacy || legacyFallbackCoins.size > 0) {
    recordRuntimeFallbackUsage("dex-challenger-legacy", {
      reason: hasLegacy ? "legacy-rows-used" : "legacy-needed-without-rows",
      legacyUsedCoins: legacyUsedCoins.size,
      legacyFallbackCoins: legacyFallbackCoins.size,
      staleSnapshotCoins: staleSnapshotCoins.length,
      incompletePublishedCoins: incompletePublishedCoins.length,
    });
  }
  const mode: DexPriceChallengerLoadDiagnostics["mode"] =
    hasPublished && hasLegacy ? "mixed" : hasPublished ? "published" : hasLegacy ? "legacy" : "absent";

  return {
    challengersByStablecoin,
    diagnostics: {
      mode,
      emptyPublishedCoins,
      incompletePublishedCoins,
      legacyFallbackCoins: [...legacyFallbackCoins],
      staleSnapshotCoins,
      ...(unreadableAtMinTvlCoins.size > 0 ? { unreadableAtMinTvlCoins: [...unreadableAtMinTvlCoins] } : {}),
      ...(agedAtMinTvlRows.length > 0 ? { agedAtMinTvlRows } : {}),
    },
  };
}
