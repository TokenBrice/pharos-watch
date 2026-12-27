import { MATCHING_CACHE_VERSION_KEY_SQL } from "../../db-cache";
import { YIELD_RANKINGS_READ_KEYS, YIELD_SERVED_GENERATION_SQL } from "../../yield-rankings-coin-cache";
/**
 * DEWS source-state hydration loaders.
 *
 * One async function per D1 table (or cache key). Each loader is responsible
 * for a single slice of `DewsSourceState`, registers its own failures via the
 * shared callback, and reports per-source coverage counts back to the
 * orchestrator. Loaders are intentionally narrow: no cross-loader reasoning
 * happens here; that belongs in the orchestrator.
 */

import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import { MINT_BURN_FLOW_METHODOLOGY_CHANGELOG } from "@shared/lib/methodology-versions/registry";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { parseDexVolumeAvailabilityRecord } from "@shared/lib/dex-volume-availability";
import { DEWS_USDT_FLOW_ID } from "@shared/lib/dews-config";
import { readDewsDexAggregateFamilies } from "../reference-evidence";
import { resolveCronTimeoutBudget } from "../../cron-timeouts";
import { decodeJsonString } from "../../cache-json";
import { runWithOverloadRetry } from "../../d1-overload-retry";
import { loadBlacklistConfigStates } from "../../blacklist/config-states";
import { BLACKLIST_PUBLIC_EVENT_SQL, type BlacklistPersistedRow } from "../../blacklist/shared";
import { toErrorMessage } from "@shared/lib/error-utils";
import { logWorkerEventArgs } from "../../structured-log";
import { DEX_LIQUIDITY_PUBLISHED_ROW_FILTER } from "../../dex-liquidity";
import { getDexLiquidityTrendTolerances, getDexTvlObservedAt, selectLiquidityObservation, assessObservedTrendBaseline } from "../../dex-liquidity-response";
import type { DexHistoryRow } from "../../dex-liquidity-response";
import {
  CONTRACT_CONFIGS,
  getBlacklistConfigByContract,
  getBlacklistConfigByKey,
} from "../../blacklist-contracts";
import { getDexAggregateObservedAt, getDexAggregateRejectionReason, getDexPriceSourceEntries, getDexTrustPolicy } from "../../depeg-trust-policy";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { validatePricingSourceFreshness } from "../../pricing-source-freshness";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../dex-cron-constants";
import { DEX_PROTOCOL_SOURCE_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { isCanonicalMintBurnPair } from "../../mint-burn-canonical-chain";
import { readPublishedMintBurnGauge } from "../../mint-burn-published-gauge";
import { MINT_BURN_CONFIGS, type MintBurnContractConfig } from "../../mint-burn-contracts";
import { isGrandfatheredMintBurnConfig } from "../../mint-burn-publication";
import { mintBurnConfigKey } from "../../mint-burn-contract-identity";
import { decodeMintBurnScanCoverage, mintBurnScanCoverageAdmits, isMintBurnWriterEpochSchemaMissing, mintBurnScanFingerprint, prepareMintBurnWriterEpochCoverage,
  prepareMintBurnScanCoverage, type MintBurnScanSegment } from "../../mint-burn-pipeline/scan-coverage";
import { readMintBurnWindowContext } from "../../mint-burn-flows-service";
import { hasMintBurnClassificationReview } from "../../mint-burn-classification";
import {
  addMintBurnClassificationTally,
  emptyMintBurnClassificationTally,
  summarizeMintBurnClassification,
  type MintBurnClassificationTally,
} from "@shared/lib/mint-burn-classification";
import {
  MINT_BURN_HOURLY_CLASSIFICATION_TALLY_SQL,
  MINT_BURN_HOURLY_VALUATION_TALLY_SQL,
  type MintBurnClassificationTallyRow,
  type MintBurnValuationTallyRow,
  readMintBurnClassificationTallyRow,
  readMintBurnValuationTallyRow,
} from "../../mint-burn-hourly-valuation";
import {
  addMintBurnValuationTally,
  emptyMintBurnValuationTally,
  summarizeMintBurnValuation,
  type MintBurnValuationTally,
} from "@shared/lib/mint-burn-valuation";
import type {
  DexLiquidityHydration,
  DexPriceHydration,
  DexLiquidityHistoryHydration,
  BlacklistHydration,
  PreviousStressSignalsHydration,
  MintBurnHydration,
  YieldWarningsHydration,
  YieldRankingsHydration,
  LatestPsiHydration,
  BlacklistCountByStablecoinId,
  DexLiquidityDependencyDiagnostics,
  DexLiquidityRow,
  DexPriceSnapshot,
  LiquidityHistorySnapshot,
  MintBurnSnapshot,
  PersistedJsonDecodeReason,
  StablecoinsDependencyDiagnostics,
} from "../contracts";
import {
  normalizeYieldRankChangeAttribution,
  normalizeYieldSourceRisk,
  type YieldRankChangeAttribution,
  type YieldSourceRisk,
} from "@shared/types/yield";
import { readRecord as getObject, stringValue as getString } from "@shared/lib/type-guards";
import { decodeLegacyStressSignals, readReferenceDivergence } from "./legacy-bridge";
import {
  loadPreviousStressSignalCurrentRows,
  type PreviousStressSignalCurrentRow,
} from "../../stress-signals-current-rows";
import { classifyFreshness } from "../../status/freshness-oracle";

import {
  DEWS_MINT_BURN_FRESHNESS_BUDGET_SEC,
  DEWS_PSI_FRESHNESS_BUDGET_SEC,
  DEWS_STALE_DEX_LIQUIDITY_SEC,
  DEWS_YIELD_RANKINGS_RETENTION_BUDGET_SEC,
} from "./budgets";
import { assessFreshnessTimestamp } from "../../api-freshness-age";
const DEWS_PREVIOUS_SIGNAL_SMOOTHING_MAX_AGE_SEC = 2 * 3600;
// DEWS can overlap the next yield producer while it is still publishing.
const DEWS_FRESH_YIELD_RANKINGS_SEC = CRON_INTERVALS["sync-yield-data"]
  + resolveCronTimeoutBudget("sync-yield-data").configuredTimeoutMs / 1000;
const DEWS_DEX_PRICE_TRUST_POLICY = getDexTrustPolicy("depeg");

type PreviousStressSignalRow = PreviousStressSignalCurrentRow;

export interface HydrationCallbacks {
  registerSourceFailure: (source: string, error: unknown) => void;
  registerMalformedPersistedInput: (options: {
    source: string;
    context: string;
    stablecoinId: string;
    updatedAt?: number | null;
    reason: PersistedJsonDecodeReason;
    degradesRun: boolean;
  }) => void;
}

export interface HydrationContext extends HydrationCallbacks {
  db: D1Database;
  nowSec: number;
}

function getRowAgeSec(updatedAt: number | null | undefined, nowSec: number): number | null {
  return assessFreshnessTimestamp(nowSec, updatedAt).ageSeconds;
}

function isFreshAt(updatedAt: number | null | undefined, nowSec: number, maxAgeSec: number): boolean {
  const timestamp = typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : null;
  return classifyFreshness(
    {
      job: "dews-source",
      lastSuccessAt: timestamp,
      lastRunAt: timestamp,
      expectedIntervalSec: maxAgeSec,
      lastStatus: timestamp == null ? null : "ok",
    },
    {
      watchAt: { absoluteSec: maxAgeSec },
      staleAt: { absoluteSec: maxAgeSec },
    },
    nowSec,
    // Producers may publish after this run's captured clock while hydration is in flight.
    { readAtSec: Math.floor(Date.now() / 1000) },
  ).state === "fresh";
}

async function loadPreviousStressSignalRows(ctx: HydrationContext): Promise<{
  rows: PreviousStressSignalRow[];
  generationUnavailableReason: string | null;
}> {
  let generationUnavailableReason: string | null = null;
  const rows = await loadPreviousStressSignalCurrentRows(ctx.db, ctx.nowSec, {
    // Smoothing is an optional self-produced input: an unreadable previous
    // pointer withholds the previous reading, not this run's publication. The
    // pointer is only rewritten by a publication, so holding here would never
    // repair it (the same rule the PSI amplifier follows).
    onGenerationUnavailable: (reason) => {
      generationUnavailableReason = reason;
    },
    onReadError: (error) => {
      ctx.registerSourceFailure("stress-signals-published", error);
    },
  });
  return { rows, generationUnavailableReason };
}

interface DexLiquidityPublicationGenerationRow {
  generation_id: string;
  state: string;
  started_at: number | null;
  published_at: number | null;
  failed_at: number | null;
  failure_reason: string | null;
}

async function loadDexLiquidityPublicationDiagnostics(
  ctx: HydrationContext,
  summary: Pick<DexLiquidityDependencyDiagnostics, "totalRows" | "freshRows" | "staleRows" | "freshnessAgeSec" | "staleThresholdSec">,
): Promise<DexLiquidityDependencyDiagnostics> {
  try {
    const [latestGeneration, latestPublished] = await Promise.all([
      ctx.db
        .prepare(
          `SELECT generation_id, state, started_at, published_at, failed_at, failure_reason
             FROM dex_liquidity_publication_generations
             ORDER BY started_at DESC
             LIMIT 1`,
        )
        .first<DexLiquidityPublicationGenerationRow>(),
      ctx.db
        .prepare(
          `SELECT generation_id, state, started_at, published_at, failed_at, failure_reason
             FROM dex_liquidity_publication_generations
             WHERE state = 'published'
             ORDER BY COALESCE(published_at, started_at) DESC
             LIMIT 1`,
        )
        .first<DexLiquidityPublicationGenerationRow>(),
    ]);

    const latestPublishedAt = latestPublished?.published_at ?? null;
    return {
      ...summary,
      latestGenerationId: latestGeneration?.generation_id ?? null,
      latestGenerationState: latestGeneration?.state ?? null,
      latestGenerationStartedAt: latestGeneration?.started_at ?? null,
      latestGenerationPublishedAt: latestGeneration?.published_at ?? null,
      latestGenerationFailedAt: latestGeneration?.failed_at ?? null,
      latestGenerationFailureReason: latestGeneration?.failure_reason ?? null,
      latestPublishedGenerationId: latestPublished?.generation_id ?? null,
      latestPublishedAt,
      latestPublishedAgeSec: assessFreshnessTimestamp(ctx.nowSec, latestPublishedAt).ageSeconds,
    };
  } catch (error) {
    return {
      ...summary,
      latestGenerationId: null,
      latestGenerationState: null,
      latestGenerationStartedAt: null,
      latestGenerationPublishedAt: null,
      latestGenerationFailedAt: null,
      latestGenerationFailureReason: null,
      latestPublishedGenerationId: null,
      latestPublishedAt: null,
      latestPublishedAgeSec: null,
      diagnosticsError: toErrorMessage(error),
    };
  }
}

export async function hydrateDexLiquidity(ctx: HydrationContext): Promise<DexLiquidityHydration> {
  let dexLiqRows = { results: [] } as { results: DexLiquidityRow[] };
  try {
    dexLiqRows = await ctx.db
      .prepare(
        `SELECT stablecoin_id, weighted_balance_ratio, avg_pool_stress, top_pools_json, liquidity_score, total_tvl_usd, volume_availability_json, updated_at, methodology_version
         FROM dex_liquidity
         WHERE ${DEX_LIQUIDITY_PUBLISHED_ROW_FILTER}`,
      )
      .all<DexLiquidityRow>();
    if (dexLiqRows.results.length === 0) ctx.registerSourceFailure("dex-liquidity", "empty-publication");
  } catch (error) {
    ctx.registerSourceFailure("dex-liquidity", error);
  }
  const dexLiqMap = new Map<string, DexLiquidityRow>();
  const dexLiqAgeSecById = new Map<string, number>();
  const dexLiqStaleIds = new Set<string>();
  for (const row of dexLiqRows.results) {
    const ageSec = getRowAgeSec(row.updated_at, ctx.nowSec);
    if (ageSec != null) {
      dexLiqAgeSecById.set(row.stablecoin_id, ageSec);
    }
    if (!isFreshAt(row.updated_at, ctx.nowSec, DEWS_STALE_DEX_LIQUIDITY_SEC)) {
      dexLiqStaleIds.add(row.stablecoin_id);
      continue;
    }
    dexLiqMap.set(row.stablecoin_id, row);
  }
  const dexLiquidityUpdatedAt = dexLiqRows.results.reduce<number | null>((latest, row) => {
    if (row.updated_at == null || !Number.isFinite(row.updated_at)) return latest;
    if (latest == null || row.updated_at > latest) return row.updated_at;
    return latest;
  }, null);
  const dexLiquidityAgeSec = assessFreshnessTimestamp(ctx.nowSec, dexLiquidityUpdatedAt).ageSeconds;
  if (dexLiqRows.results.length > 0 && !isFreshAt(
    dexLiquidityUpdatedAt,
    ctx.nowSec,
    DEWS_STALE_DEX_LIQUIDITY_SEC,
  )) {
    ctx.registerSourceFailure(
      "dex-liquidity-freshness",
      dexLiquidityAgeSec == null
        ? `dex_liquidity clock is future-dated or invalid; budget ${DEWS_STALE_DEX_LIQUIDITY_SEC}s`
        : `dex_liquidity age ${dexLiquidityAgeSec}s exceeds ${DEWS_STALE_DEX_LIQUIDITY_SEC}s`,
    );
  }
  const dependencyDiagnostics = await loadDexLiquidityPublicationDiagnostics(ctx, {
    totalRows: dexLiqRows.results.length,
    freshRows: dexLiqMap.size,
    staleRows: dexLiqStaleIds.size,
    freshnessAgeSec: dexLiquidityAgeSec,
    staleThresholdSec: DEWS_STALE_DEX_LIQUIDITY_SEC,
  });
  return {
    dexLiqRows,
    dexLiqMap,
    dexLiqAgeSecById,
    dexLiqStaleIds,
    freshCount: dexLiqMap.size,
    staleCount: dexLiqStaleIds.size,
    totalRows: dexLiqRows.results.length,
    freshnessAgeSec: dexLiquidityAgeSec,
    dependencyDiagnostics,
  };
}

export async function hydrateDexPrices(ctx: HydrationContext): Promise<DexPriceHydration> {
  const dexPriceMap = new Map<string, DexPriceSnapshot>();
  const dexPriceAgeSecById = new Map<string, number>();
  const dexPriceStaleIds = new Set<string>();
  let succeeded = false;
  try {
    const dexPriceRows = await ctx.db
      .prepare(`SELECT stablecoin_id, dex_price_usd, source_total_tvl, source_pool_count, updated_at, price_sources_json
        FROM dex_prices`)
      .all<{ stablecoin_id: string; dex_price_usd: number; source_total_tvl: number; source_pool_count: number;
        updated_at: number; price_sources_json: string | null }>();
    for (const row of dexPriceRows.results ?? []) {
      const decoded = decodeJsonString<{
        observedAt: number;
        displayOnly: boolean;
        aggregateFamilies: string[];
        independentQuotes: { price: number; observedAtSec: number }[];
      }, PersistedJsonDecodeReason>(row.price_sources_json, {
        updatedAt: row.updated_at, missingReason: "missing", parseErrorReason: "json-parse-failed",
        normalize: (payload) => {
          // Prefer affirmative aggregateObservedAt; fall back to displayAggregateObservedAt
          // only on confirmed absence so display-only rows never inject venue-spread stress.
          const affirmativeClock = getDexAggregateObservedAt(payload, ctx.nowSec, "affirmative");
          const displayOnly = affirmativeClock.aggregateClockReason === "aggregate-clock-unavailable";
          const clock = displayOnly ? getDexAggregateObservedAt(payload, ctx.nowSec, "display") : affirmativeClock;
          if (clock.aggregateClockReason != null) return { ok: false, reason: clock.aggregateClockReason };
          const entries = getDexPriceSourceEntries(payload) ?? [];
          const aggregateFamilies = readDewsDexAggregateFamilies(getObject(payload)?.aggregateContributors, row.source_pool_count);
          return { ok: true, payload: { observedAt: clock.aggregateObservedAt!, displayOnly, aggregateFamilies, independentQuotes:
              entries.flatMap((value) => {
                if (!value || typeof value !== "object") return [];
                const source = value as Record<string, unknown>;
                if (typeof source.protocol !== "string") return [];
                const registry = getPricingSourceRegistryEntry(`${source.protocol}-dex`);
                if (!registry || registry.depegSourceFamily === getPricingSourceRegistryEntry("mento-broker")?.depegSourceFamily ||
                  typeof source.price !== "number" || !Number.isFinite(source.price) || source.price <= 0 ||
                  typeof source.tvl !== "number" || source.tvl < DEX_PRICE_OBSERVATION_MIN_TVL_USD || !Number.isFinite(source.tvl) ||
                  typeof source.observedAt !== "number" || source.observedAt > ctx.nowSec || !validatePricingSourceFreshness({
                    source: registry.key, observedAt: source.observedAt, nowSec: ctx.nowSec,
                    maxAgeSec: Math.min(DEX_PROTOCOL_SOURCE_FRESHNESS_SEC, registry.maxTrustedAgeSec ?? DEX_PROTOCOL_SOURCE_FRESHNESS_SEC),
                    maxFutureSkewSec: 0,
                  }).accepted) return [];
                return [{ price: source.price, observedAtSec: source.observedAt }];
              }),
            } };
        },
      });
      if (!decoded.ok) ctx.registerMalformedPersistedInput({
        source: "dex_prices", context: "dex_prices.price_sources_json", stablecoinId: row.stablecoin_id,
        updatedAt: row.updated_at, reason: decoded.reason, degradesRun: false,
      });
      const aggregateObservedAt = decoded.ok ? decoded.payload.observedAt : null;
      const ageSec = getRowAgeSec(aggregateObservedAt, ctx.nowSec);
      const publicationAgeSec = getRowAgeSec(row.updated_at, ctx.nowSec);
      if (ageSec != null) dexPriceAgeSecById.set(row.stablecoin_id, ageSec);
      const rejectionReason = getDexAggregateRejectionReason({ ...row, aggregateObservedAt }, ctx.nowSec, "depeg");
      // An unreadable aggregate or publication clock is never fresh evidence.
      if (ageSec == null || publicationAgeSec == null || ageSec >= DEWS_DEX_PRICE_TRUST_POLICY.maxAgeSec ||
        publicationAgeSec >= DEWS_DEX_PRICE_TRUST_POLICY.maxAgeSec ||
        rejectionReason === "aggregate-clock-stale" || rejectionReason === "publication-stale") {
        dexPriceStaleIds.add(row.stablecoin_id);
      }
      if (rejectionReason != null) continue;
      dexPriceMap.set(row.stablecoin_id, {
        dexPriceUsd: row.dex_price_usd,
        sourceTotalTvl: row.source_total_tvl,
        updatedAt: aggregateObservedAt!,
        ...(decoded.ok && decoded.payload.displayOnly ? { displayOnly: true } : {}),
        ...(decoded.ok && decoded.payload.aggregateFamilies.length > 0 ? { aggregateFamilies: decoded.payload.aggregateFamilies } : {}),
        ...(decoded.ok && decoded.payload.independentQuotes.length > 0 ? {
          independentQuotes: decoded.payload.independentQuotes,
          independentPrices: decoded.payload.independentQuotes.map((quote) => quote.price),
        } : {}),
      });
    }
    succeeded = true;
  } catch (error) {
    ctx.registerSourceFailure("dex-prices", error);
  }
  return {
    dexPriceMap,
    dexPriceAgeSecById,
    dexPriceStaleIds,
    trustedCount: dexPriceMap.size,
    staleCount: succeeded ? dexPriceStaleIds.size : null,
  };
}

export async function hydrateDexLiquidityHistory(
  ctx: HydrationContext,
  currentLiquidityById: ReadonlyMap<string, DexLiquidityRow>,
): Promise<DexLiquidityHistoryHydration> {
  const target7d = ctx.nowSec - 7 * DAY_SECONDS;
  const tolerance = getDexLiquidityTrendTolerances().week;
  // updated_at is the sync start. Registry evaluation can complete later in that generation.
  const captureById = new Map([...currentLiquidityById].map(([id, row]) => [
    id, getDexTvlObservedAt(parseDexVolumeAvailabilityRecord(row.volume_availability_json), ctx.nowSec),
  ]));
  // History is indexed by UTC day and the serving capture may predate this run.
  const earliestCapture = [...captureById.values()].reduce<number>(
    (earliest, capturedAt) => capturedAt == null ? earliest : Math.min(earliest, capturedAt), ctx.nowSec,
  );
  const firstClockedBucket = Math.floor((earliestCapture - 7 * DAY_SECONDS - tolerance) / DAY_SECONDS) * DAY_SECONDS;
  const liqHistCutoff = [...captureById.values()].some((clock) => clock != null)
    ? Math.min(target7d - tolerance, firstClockedBucket) : target7d - tolerance;
  const liqHist7dMap = new Map<string, LiquidityHistorySnapshot>();
  let liqHistRowsRead = 0;
  try {
    const liqHistRows = await ctx.db
      .prepare(
        `SELECT /* pharos:dews:dex-liquidity-history */
           stablecoin_id, snapshot_date, liquidity_score, total_tvl_usd, volume_availability_json, coverage_class, coverage_confidence, methodology_version
         FROM dex_liquidity_history
         WHERE snapshot_date >= ?
         ORDER BY snapshot_date ASC`,
      )
      .bind(liqHistCutoff)
      .all<{
        stablecoin_id: string;
        snapshot_date: number;
        liquidity_score: number | null;
        total_tvl_usd: number | null;
        volume_availability_json?: string | null;
        coverage_confidence: number | null;
        coverage_class: string | null;
        methodology_version: string | null;
      }>();
    liqHistRowsRead = liqHistRows.results.length;

    const byId = new Map<string, (DexHistoryRow & { liquidity_score: number | null })[]>();
    for (const row of liqHistRows.results) {
      const history = byId.get(row.stablecoin_id) ?? [];
      history.push({ ...row, total_tvl_usd: row.total_tvl_usd ?? 0 });
      byId.set(row.stablecoin_id, history);
    }
    for (const id of new Set([...byId.keys(), ...currentLiquidityById.keys()])) {
      const history = byId.get(id) ?? [];
      const scoreBaseline = selectLiquidityObservation(history, target7d, tolerance);
      const current = currentLiquidityById.get(id);
      const comparison = current
        ? assessObservedTrendBaseline(history, captureById.get(id) ?? null, 7 * DAY_SECONDS, tolerance, current.methodology_version)
        : null;
      const tvlBaseline = comparison?.baseline;
      if (scoreBaseline || comparison) {
        liqHist7dMap.set(id, {
          score: scoreBaseline?.liquidity_score ?? null,
          tvl: tvlBaseline?.total_tvl_usd ?? null,
          ...(comparison?.reason ? { tvlDelta7dUnavailableReason: comparison.reason } : {}),
          date: scoreBaseline?.snapshot_date ?? tvlBaseline?.snapshot_date ?? null,
        });
      }
    }
  } catch (error) {
    ctx.registerSourceFailure("dex-liquidity-history", error);
  }
  return { liqHist7dMap, liqHistRowsRead };
}

type BlacklistEventHydrationRow = Pick<BlacklistPersistedRow,
  "stablecoin" | "chain_id" | "config_key" | "contract_address" | "timestamp"
>;

const BLACKLIST_SYMBOL_TO_TRACKED_ID = (() => {
  const bySymbol = new Map<string, Set<string>>();
  for (const config of CONTRACT_CONFIGS) {
    const symbol = config.stablecoin.toUpperCase();
    const ids = bySymbol.get(symbol) ?? new Set<string>();
    ids.add(config.stablecoinId);
    bySymbol.set(symbol, ids);
  }

  const unique = new Map<string, string>();
  for (const [symbol, ids] of bySymbol) {
    if (ids.size === 1) unique.set(symbol, [...ids][0]!);
  }
  return unique;
})();

function resolveBlacklistEventStablecoinId(row: BlacklistEventHydrationRow): string | null {
  if (row.config_key) {
    const config = getBlacklistConfigByKey(row.config_key);
    if (config) return config.stablecoinId;
  }
  if (row.contract_address) {
    const config = getBlacklistConfigByContract(row.chain_id, row.contract_address);
    if (config) return config.stablecoinId;
  }
  return BLACKLIST_SYMBOL_TO_TRACKED_ID.get(row.stablecoin.toUpperCase()) ?? null;
}

export async function hydrateBlacklistEvents(ctx: HydrationContext): Promise<BlacklistHydration> {
  const blacklistCounts: BlacklistCountByStablecoinId = new Map();
  const scanAgeSecById = new Map<string, number | null>();
  let blacklistRowsRead = 0;
  let blacklistSourceOk = false;
  try {
    // Read proof first so a scan completing between reads cannot certify an older empty ledger.
    const { configStates } = await loadBlacklistConfigStates(ctx.db);
    const rows = await ctx.db
      .prepare(
        `SELECT /* pharos:dews:blacklist-events-7d */
           stablecoin, chain_id, config_key, contract_address, timestamp
         FROM blacklist_events
         WHERE timestamp >= ? AND ${BLACKLIST_PUBLIC_EVENT_SQL}`,
      )
      .bind(ctx.nowSec - 7 * DAY_SECONDS)
      .all<BlacklistEventHydrationRow>();
    blacklistRowsRead = rows.results.length;

    const cutoff24h = ctx.nowSec - DAY_SECONDS;
    for (const row of rows.results) {
      const stablecoinId = resolveBlacklistEventStablecoinId(row);
      if (!stablecoinId) continue;
      const counts = blacklistCounts.get(stablecoinId) ?? { count24h: 0, count7d: 0 };
      counts.count7d += 1;
      if (row.timestamp >= cutoff24h) counts.count24h += 1;
      blacklistCounts.set(stablecoinId, counts);
    }
    for (const { config, lastSucceededAt } of configStates) {
      // Onboarding starts contributing at first success. No admitted scans still means no proof.
      if (lastSucceededAt == null) continue;
      const id = config.stablecoinId;
      const previous = scanAgeSecById.get(id);
      const age = Number.isSafeInteger(lastSucceededAt) && lastSucceededAt > 0
        ? assessFreshnessTimestamp(ctx.nowSec, lastSucceededAt, 0).ageSeconds : null;
      scanAgeSecById.set(id, previous === null || age == null ? null : Math.max(previous ?? 0, age));
    }
    blacklistSourceOk = true;
  } catch (error) {
    ctx.registerSourceFailure("blacklist-events", error);
  }
  return { blacklistCounts, blacklistSourceOk, scanAgeSecById, rowsRead: blacklistRowsRead };
}

export async function hydratePreviousStressSignals(ctx: HydrationContext): Promise<PreviousStressSignalsHydration> {
  const prevSignals = new Map<
    string,
    { signals: Record<string, { value: number; available?: boolean }>; computedAt: number; ageSec: number }
  >();
  const referenceDivergenceById: NonNullable<PreviousStressSignalsHydration["referenceDivergenceById"]> = new Map();
  const prevSignalStaleIds = new Set<string>();
  let generationUnavailable = false;
  let prevSignalRowsRead = 0;
  try {
    const { rows: prevRows, generationUnavailableReason } = await loadPreviousStressSignalRows(ctx);
    if (generationUnavailableReason != null) {
      generationUnavailable = true;
      logWorkerEventArgs(
        "lib",
        "warn",
        `[dews] Previous stress-signal generation unavailable: ${generationUnavailableReason}`,
      );
    }
    prevSignalRowsRead = prevRows.length;
    for (const row of prevRows) {
      const ageSec = getRowAgeSec(row.computed_at, ctx.nowSec);
      if (ageSec == null) {
        prevSignalStaleIds.add(row.stablecoin_id);
        continue;
      }
      const stale = ageSec > DEWS_PREVIOUS_SIGNAL_SMOOTHING_MAX_AGE_SEC;
      if (stale) prevSignalStaleIds.add(row.stablecoin_id);
      const decoded = decodeLegacyStressSignals(row.signals_json, row.computed_at);
      if (!decoded.ok) {
        if (stale) continue;
        ctx.registerMalformedPersistedInput({
          source: "stress_signals",
          context: "stress_signals.signals_json",
          stablecoinId: row.stablecoin_id,
          updatedAt: row.computed_at,
          reason: decoded.reason,
          degradesRun: true,
        });
        continue;
      }
      const divergence = decoded.payload.diverg;
      const reference = divergence?.available === true || divergence?.referenceCarried === true
        ? readReferenceDivergence(divergence.referenceDivergence, row.computed_at) : undefined;
      if (reference) referenceDivergenceById.set(row.stablecoin_id, reference);
      if (stale) continue;
      prevSignals.set(row.stablecoin_id, {
        signals: decoded.payload,
        computedAt: row.computed_at,
        ageSec,
      });
    }
  } catch (error) {
    ctx.registerSourceFailure("stress-signals", error);
  }
  return { prevSignals, referenceDivergenceById, prevSignalStaleIds, generationUnavailable, rowsRead: prevSignalRowsRead };
}

const dustInclusiveActivation = MINT_BURN_FLOW_METHODOLOGY_CHANGELOG.find((entry) => entry.version === "6.41")?.effectiveAt;

function knownFlowAccountingTransition(end: number): MintBurnSnapshot["epochIssue"] {
  // v6.41 changed the population prospectively. Exclude the entire activation hour from both epochs.
  if (dustInclusiveActivation == null) return "mint-burn-baseline-accounting-transition";
  const lastLegacyEnd = Math.floor(dustInclusiveActivation / HOUR_SECONDS) * HOUR_SECONDS;
  const firstInclusiveStart = lastLegacyEnd + HOUR_SECONDS;
  if (end <= lastLegacyEnd || end - 30 * DAY_SECONDS >= firstInclusiveStart) return undefined;
  return end - DAY_SECONDS < firstInclusiveStart
    ? "mint-burn-current-accounting-transition" : "mint-burn-baseline-accounting-transition";
}

type EpochSegment = MintBurnScanSegment & { writer_epoch?: string | null };

function writerEpochForWindow(
  configs: readonly MintBurnContractConfig[], proof: ReadonlyMap<string, readonly EpochSegment[]>,
  firstWrites: ReadonlyMap<string, number>, start: number, end: number,
): { kind: "ok"; epoch: string } | { kind: "legacy" | "missing" | "mixed" } {
  const epochs = new Set<string>();
  let complete = true;
  for (const config of configs) {
    const key = mintBurnConfigKey(config);
    const firstWrite = firstWrites.get(key);
    if (firstWrite == null) continue;
    const rows = (proof.get(key) ?? []).filter((row) => row.from_timestamp < end && row.to_timestamp > start);
    // A rollback can rewrite an older hour after activation, including the partial boundary hour.
    if (rows.some((row) => row.dirty_hour_ts != null)) complete = false;
    // Continuous scan proof is required from the first full UTC hour.
    const requiredStart = Math.max(start, Math.ceil(firstWrite / HOUR_SECONDS) * HOUR_SECONDS);
    if (requiredStart >= end) continue;
    if (!mintBurnScanCoverageAdmits([config], proof, requiredStart, end)) complete = false;
    for (const { writer_epoch, to_timestamp } of rows) {
      if (to_timestamp <= requiredStart) continue;
      if (typeof writer_epoch !== "string" || writer_epoch.trim() !== writer_epoch || writer_epoch === "") complete = false;
      else epochs.add(writer_epoch);
    }
  }
  if (epochs.size > 1) return { kind: "mixed" };
  if (!complete) return { kind: "missing" };
  const [epoch] = epochs;
  return epoch ? { kind: "ok", epoch } : { kind: "legacy" };
}

export async function hydrateMintBurn(ctx: HydrationContext): Promise<MintBurnHydration> {
  const mintBurnMap = new Map<string, MintBurnSnapshot>();
  const mintBurnAgeSecById = new Map<string, number>();
  const mintBurnStaleIds = new Set<string>();
  let mintBurnRowsRead = 0;
  let mintBurnLatestHourTs: number | null = null;
  try {
    const published = await readPublishedMintBurnGauge(ctx.db, ctx.nowSec);
    if (published.kind === "unavailable") {
      ctx.registerSourceFailure("mint-burn-hourly", `published-gauge-${published.reason}`);
      return { mintBurnMap, mintBurnAgeSecById, mintBurnStaleIds, freshCount: 0, staleCount: 0, freshnessAgeSec: null, rowsRead: 0 };
    }
    const end = published.gauge.window?.end ?? Math.floor(ctx.nowSec / 3600) * 3600;
    const knownTransition = knownFlowAccountingTransition(end);
    let publication = published.gauge.publication;
    if (publication == null && published.gauge.window != null) {
      // Retained pre-admission publications describe only the pinned incumbent roster.
      // Reapply current policy so rollback still removes a legacy leg immediately.
      const publishedIds = new Set(published.gauge.coins.map((coin) => coin.id));
      const legacyConfigs = MINT_BURN_CONFIGS.filter((config) => publishedIds.has(config.stablecoinId)
        && isGrandfatheredMintBurnConfig(config));
      publication = (await readMintBurnWindowContext(ctx.db, ctx.nowSec, legacyConfigs)).publication;
    }
    const publishedPairs = publication?.legsScope === "non-admitted"
      ? publication.admittedPairs ?? []
      : publication?.legs.filter((leg) => leg.status === "admitted")
        .map((leg) => [leg.stablecoinId, leg.chainId] as const) ?? [];
    const isolatedLegs = publication?.legs.filter((leg) => leg.status === "pending-admission"
      && leg.reason === "reactivation-pending" && MINT_BURN_CONFIGS.some((config) => config.enabled !== false
        && mintBurnConfigKey(config) === leg.configKey && mintBurnScanFingerprint(config) === leg.configFingerprint)) ?? [];
    const isolatedCoinIds = new Set(isolatedLegs.map((leg) => leg.stablecoinId));
    const isPublished = (id: string, chain: string) => publishedPairs.some(([asset, leg]) => id === asset && chain === leg);
    const scopedConfigs = MINT_BURN_CONFIGS.filter((config) => config.enabled !== false
      && (config.stablecoinId === DEWS_USDT_FLOW_ID || isCanonicalMintBurnPair(config.stablecoinId, config.chain.chainId))
      && (isPublished(config.stablecoinId, config.chain.chainId)
        || (config.stablecoinId !== DEWS_USDT_FLOW_ID && isolatedLegs.some((leg) =>
          leg.stablecoinId === config.stablecoinId && leg.chainId === config.chain.chainId))));
    const isolatedConfigs = scopedConfigs.filter((config) => isolatedCoinIds.has(config.stablecoinId));
    const isolatedPairs = isolatedConfigs
      .filter((config) => !publication?.legs.some((leg) => leg.stablecoinId === config.stablecoinId
        && leg.chainId === config.chain.chainId && leg.status !== "admitted" && leg.reason !== "reactivation-pending"))
      .map((config) => [config.stablecoinId, config.chain.chainId] as const);
    const pairs = [...scopedConfigs.map((config) => [config.stablecoinId, config.chain.chainId] as const)
      .filter(([id, chain]) => isPublished(id, chain)), ...isolatedPairs];
    const scopedPairs = new Set(pairs.map(([id, chain]) => `${id}|${chain}`));
    const epochConfigsById = new Map<string, MintBurnContractConfig[]>();
    for (const config of scopedConfigs) {
      if (!scopedPairs.has(`${config.stablecoinId}|${config.chain.chainId}`)) continue;
      const configs = epochConfigsById.get(config.stablecoinId) ?? [];
      configs.push(config);
      epochConfigsById.set(config.stablecoinId, configs);
    }
    const scopedCoinIds = new Set(pairs.map(([id]) => id));
    const scopedPairsJson = JSON.stringify([...scopedPairs].map((pair) => pair.split("|")));
    const usdtChainIds = [...new Set(scopedConfigs.filter((config) => config.stablecoinId === DEWS_USDT_FLOW_ID)
      .map((config) => config.chain.chainId))].sort();
    // ADR-28: "partial" means a configured USDT chain is not admitted. A leg still collecting its
    // first 90-day baseline (Avalanche) counts, because its flow is missing from these totals.
    const usdtPartial = MINT_BURN_CONFIGS.some((config) => config.stablecoinId === DEWS_USDT_FLOW_ID
      && !usdtChainIds.includes(config.chain.chainId));
    const scanCoverageById = new Map(published.gauge.window != null
      ? published.gauge.coins.filter((coin) => scopedCoinIds.has(coin.id))
        .map((coin) => [coin.id, coin.scanCoverage] as const) : []);
    type FlowRow = MintBurnValuationTallyRow & MintBurnClassificationTallyRow & {
      stablecoin_id: string;
      chain_id: string;
      total_burn: number;
      total_mint: number;
      latest_hour_ts: number | null;
    };
    const readSnapshot = (withEpoch: boolean) => runWithOverloadRetry(() => ctx.db.batch([
      ctx.db
      .prepare(
        `SELECT /* pharos:dews:mint-burn-24h */
                stablecoin_id, chain_id,
                SUM(CASE WHEN burn_volume_usd IS NOT NULL THEN burn_volume_usd ELSE 0 END) as total_burn,
                SUM(CASE WHEN mint_volume_usd IS NOT NULL THEN mint_volume_usd ELSE 0 END) as total_mint,
                ${MINT_BURN_HOURLY_VALUATION_TALLY_SQL},
                ${MINT_BURN_HOURLY_CLASSIFICATION_TALLY_SQL},
                MAX(hour_ts) as latest_hour_ts
         FROM mint_burn_hourly INDEXED BY idx_mbh_ts
         WHERE hour_ts >= ? AND hour_ts < ? AND (stablecoin_id, chain_id) IN (
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
         ) GROUP BY stablecoin_id, chain_id`,
      )
      .bind(end - DAY_SECONDS, end, scopedPairsJson),
      ctx.db
      .prepare(
        `SELECT /* pharos:dews:mint-burn-30d */
                stablecoin_id, chain_id,
                SUM(CASE WHEN burn_volume_usd IS NOT NULL THEN burn_volume_usd ELSE 0 END) as total_burn,
                SUM(CASE WHEN mint_volume_usd IS NOT NULL THEN mint_volume_usd ELSE 0 END) as total_mint,
                ${MINT_BURN_HOURLY_VALUATION_TALLY_SQL},
                ${MINT_BURN_HOURLY_CLASSIFICATION_TALLY_SQL},
                MAX(hour_ts) as latest_hour_ts
         FROM mint_burn_hourly INDEXED BY idx_mbh_ts
         WHERE hour_ts >= ? AND hour_ts < ? AND (stablecoin_id, chain_id) IN (
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
         ) GROUP BY stablecoin_id, chain_id`,
      )
      .bind(end - 30 * DAY_SECONDS, end, scopedPairsJson),
      ctx.db.prepare(`SELECT stablecoin_id, chain_id FROM mint_burn_dirty_hours
        WHERE hour_ts >= ? AND hour_ts < ? GROUP BY stablecoin_id, chain_id`)
        .bind(end - 30 * DAY_SECONDS, end),
      ...(isolatedCoinIds.size > 0
        ? [prepareMintBurnScanCoverage(ctx.db, isolatedConfigs, end - 30 * DAY_SECONDS, end)] : []),
      ...(withEpoch ? [
        ctx.db.prepare(`SELECT config_key, MIN(from_timestamp) AS first_write
          FROM mint_burn_writer_epoch_coverage WHERE config_key IN (SELECT value FROM json_each(?))
          GROUP BY config_key`).bind(JSON.stringify(scopedConfigs.map(mintBurnConfigKey))),
        prepareMintBurnWriterEpochCoverage(ctx.db, [...epochConfigsById.values()].flat(), end - 30 * DAY_SECONDS, end),
      ] : []),
    ]), 3, undefined, { waitOutResourceWindow: true });
    let hasEpochs = scopedPairs.size > 0;
    const snapshot = await readSnapshot(hasEpochs).catch((error: unknown) => {
      if (!hasEpochs || !isMintBurnWriterEpochSchemaMissing(error)) throw error;
      hasEpochs = false;
      return readSnapshot(false);
    });
    const isolatedProof = isolatedCoinIds.size > 0
      ? decodeMintBurnScanCoverage(snapshot[3] as D1Result<MintBurnScanSegment>) : new Map<string, MintBurnScanSegment[]>();
    const mb24h = snapshot[0] as D1Result<FlowRow>;
    const mb30d = snapshot[1] as D1Result<FlowRow>;
    const firstWrites = new Map<string, number>();
    const writerProof = new Map<string, EpochSegment[]>();
    if (hasEpochs) {
      const starts = snapshot[snapshot.length - 2] as D1Result<{ config_key: string; first_write: number }>;
      for (const row of starts.results) firstWrites.set(row.config_key, row.first_write);
      for (const row of (snapshot[snapshot.length - 1] as D1Result<EpochSegment>).results) {
        const segments = writerProof.get(row.config_key) ?? [];
        segments.push(row);
        writerProof.set(row.config_key, segments);
      }
    }
    const dirtyIds = new Set((snapshot[2].results as Array<{ stablecoin_id: string; chain_id: string }>)
      .filter((row) => scopedPairs.has(`${row.stablecoin_id}|${row.chain_id}`)).map((row) => row.stablecoin_id));
    mintBurnRowsRead = (mb24h.results?.length ?? 0) + (mb30d.results?.length ?? 0);

    const mb24hMap = new Map<string, {
      total_burn: number;
      total_mint: number;
      latest_hour_ts: number | null;
      valuation: MintBurnValuationTally;
      classification: MintBurnClassificationTally;
    }>();
    for (const row of mb24h.results) {
      if (!scopedPairs.has(`${row.stablecoin_id}|${row.chain_id}`)) continue;
      const aggregate = mb24hMap.get(row.stablecoin_id)
        ?? { total_burn: 0, total_mint: 0, latest_hour_ts: null, valuation: emptyMintBurnValuationTally(), classification: emptyMintBurnClassificationTally() };
      aggregate.total_burn += row.total_burn;
      aggregate.total_mint += row.total_mint;
      addMintBurnValuationTally(aggregate.valuation, readMintBurnValuationTallyRow(row));
      addMintBurnClassificationTally(aggregate.classification, readMintBurnClassificationTallyRow(row, hasMintBurnClassificationReview(row.stablecoin_id)));
      if (row.latest_hour_ts != null && (aggregate.latest_hour_ts == null || row.latest_hour_ts > aggregate.latest_hour_ts)) {
        aggregate.latest_hour_ts = row.latest_hour_ts;
      }
      if (row.latest_hour_ts != null && (mintBurnLatestHourTs == null || row.latest_hour_ts > mintBurnLatestHourTs)) {
        mintBurnLatestHourTs = row.latest_hour_ts;
      }
      mb24hMap.set(row.stablecoin_id, aggregate);
    }
    const mb30dMap = new Map<string, {
      avg_burn: number;
      avg_mint: number;
      latest_hour_ts: number | null;
      valuation: MintBurnValuationTally;
      classification: MintBurnClassificationTally;
    }>();
    for (const row of mb30d.results) {
      if (!scopedPairs.has(`${row.stablecoin_id}|${row.chain_id}`)) continue;
      const aggregate = mb30dMap.get(row.stablecoin_id)
        ?? { avg_burn: 0, avg_mint: 0, latest_hour_ts: null, valuation: emptyMintBurnValuationTally(), classification: emptyMintBurnClassificationTally() };
      // A proven 30-day scan includes quiet days, not only event-bearing days.
      aggregate.avg_burn += row.total_burn / 30;
      aggregate.avg_mint += row.total_mint / 30;
      addMintBurnValuationTally(aggregate.valuation, readMintBurnValuationTallyRow(row));
      addMintBurnClassificationTally(aggregate.classification, readMintBurnClassificationTallyRow(row, hasMintBurnClassificationReview(row.stablecoin_id)));
      if (row.latest_hour_ts != null && (aggregate.latest_hour_ts == null || row.latest_hour_ts > aggregate.latest_hour_ts)) {
        aggregate.latest_hour_ts = row.latest_hour_ts;
      }
      if (row.latest_hour_ts != null && (mintBurnLatestHourTs == null || row.latest_hour_ts > mintBurnLatestHourTs)) {
        mintBurnLatestHourTs = row.latest_hour_ts;
      }
      mb30dMap.set(row.stablecoin_id, aggregate);
    }
    const mintBurnIds = new Set([...mb24hMap.keys(), ...mb30dMap.keys(), ...scanCoverageById.keys(), ...isolatedPairs.map(([id]) => id)]);

    for (const stablecoinId of mintBurnIds) {
      const scanCoverage = scanCoverageById.get(stablecoinId);
      const isolated = isolatedCoinIds.has(stablecoinId);
      const scanComplete = isolated
        ? isolatedPairs.some(([id]) => id === stablecoinId)
          && mintBurnScanCoverageAdmits(isolatedConfigs.filter((config) => config.stablecoinId === stablecoinId),
            isolatedProof, end - 30 * DAY_SECONDS, end)
        : scanCoverage?.window24h.complete === true && scanCoverage.window30d.complete === true;
      // Missing history is an unavailable leg, not a cron execution failure or a calm zero.
      if (!scanComplete || dirtyIds.has(stablecoinId)) continue;
      const latestWindow = mb24hMap.get(stablecoinId);
      const baseline = mb30dMap.get(stablecoinId);
      const configs = epochConfigsById.get(stablecoinId) ?? [];
      const currentEpoch = writerEpochForWindow(configs, writerProof, firstWrites, end - DAY_SECONDS, end);
      let epochIssue: MintBurnSnapshot["epochIssue"] = null;
      if (currentEpoch.kind === "legacy") {
        epochIssue = undefined;
      } else if (currentEpoch.kind === "mixed") {
        epochIssue = "mint-burn-current-accounting-epoch-mixed";
      } else if (currentEpoch.kind !== "ok") {
        epochIssue = knownTransition === "mint-burn-current-accounting-transition"
          ? knownTransition : "mint-burn-current-accounting-epoch-missing";
      } else {
        const baselineEpoch = writerEpochForWindow(configs, writerProof, firstWrites, end - 30 * DAY_SECONDS, end);
        if (baselineEpoch.kind !== "ok" || baselineEpoch.epoch !== currentEpoch.epoch) {
          epochIssue = knownTransition === "mint-burn-baseline-accounting-transition" ? knownTransition
            : baselineEpoch.kind === "missing" ? "mint-burn-accounting-epoch-missing" : "mint-burn-accounting-epoch-mixed";
        }
      }
      if (summarizeMintBurnClassification(latestWindow?.classification ?? emptyMintBurnClassificationTally()).completeness !== "complete"
        || (epochIssue == null
          && summarizeMintBurnClassification(baseline?.classification ?? emptyMintBurnClassificationTally()).completeness !== "complete")) continue;
      const latestHourTs = end;
      const ageSec = getRowAgeSec(latestHourTs, ctx.nowSec);
      if (ageSec != null) mintBurnAgeSecById.set(stablecoinId, ageSec);
      if (ageSec == null || ageSec > DEWS_MINT_BURN_FRESHNESS_BUDGET_SEC) {
        mintBurnStaleIds.add(stablecoinId);
      }
      // Only fully proven windows admit quiet zero; gross values remain observed subtotals.
      mintBurnMap.set(stablecoinId, {
        ...(stablecoinId === DEWS_USDT_FLOW_ID ? {
          scope: usdtPartial ? "partial-admitted-chains" : "all-admitted-chains",
          chainIds: usdtChainIds,
        } : isolated ? { isolated: true } : {}),
        epochIssue,
        burn24h: latestWindow?.total_burn ?? 0,
        mint24h: latestWindow?.total_mint ?? 0,
        burnBaseline: baseline?.avg_burn ?? 0,
        mintBaseline: baseline?.avg_mint ?? 0,
        baselineDays: 30,
        valuation24h: summarizeMintBurnValuation(latestWindow?.valuation ?? emptyMintBurnValuationTally()).completeness,
        burnBaselineValuation:
          summarizeMintBurnValuation(baseline?.valuation ?? emptyMintBurnValuationTally()).burnCompleteness,
      });
    }
    if (mintBurnMap.size > 0) mintBurnLatestHourTs = end;
    const mintBurnAgeSec = mintBurnLatestHourTs != null ? Math.max(0, ctx.nowSec - mintBurnLatestHourTs) : null;
    if (mintBurnAgeSec != null && mintBurnAgeSec > DEWS_MINT_BURN_FRESHNESS_BUDGET_SEC) {
      ctx.registerSourceFailure(
        "mint-burn-hourly-freshness",
        `mint_burn_hourly age ${mintBurnAgeSec}s exceeds ${DEWS_MINT_BURN_FRESHNESS_BUDGET_SEC}s`,
      );
    }
  } catch (error) {
    ctx.registerSourceFailure("mint-burn-hourly", error);
  }
  return {
    mintBurnMap,
    mintBurnAgeSecById,
    mintBurnStaleIds,
    freshCount: mintBurnMap.size - mintBurnStaleIds.size,
    staleCount: mintBurnStaleIds.size,
    freshnessAgeSec: mintBurnLatestHourTs != null ? Math.max(0, ctx.nowSec - mintBurnLatestHourTs) : null,
    rowsRead: mintBurnRowsRead,
  };
}

export async function hydrateYieldWarnings(ctx: HydrationContext): Promise<YieldWarningsHydration> {
  const yieldWarnings = new Map<string, string[]>();
  let yieldWarningRowsRead = 0;
  try {
    const yieldRows = await ctx.db
      .prepare(
        // Scope to the validated served generation: with cleanup deferred, an
        // older generation's winner can still carry is_best = 1, and its
        // warning would outlive the selection that produced it. Legacy rows
        // without a publication state predate generations and stay readable.
        // SAFETY: the joined expression is the static served-generation selector.
        `SELECT /* pharos:dews:yield-warning-signals */
           stablecoin_id, warning_signals
         FROM yield_data
         WHERE is_best = 1
           AND warning_signals IS NOT NULL
           AND warning_signals != '[]'
           AND (publication_state IS NULL OR publication_state = 'published')
           AND (publication_state IS NULL OR publication_generation_id = ${YIELD_SERVED_GENERATION_SQL})`,
      )
      .all<{ stablecoin_id: string; warning_signals: string }>();
    yieldWarningRowsRead = yieldRows.results.length;
    for (const row of yieldRows.results) {
      const decoded = decodeJsonString<string[], PersistedJsonDecodeReason>(row.warning_signals, {
        missingReason: "missing",
        parseErrorReason: "json-parse-failed",
        normalize: (parsed) => {
          if (!Array.isArray(parsed) || !parsed.every((signal) => typeof signal === "string")) {
            return { ok: false, reason: "invalid-shape" as const };
          }
          return { ok: true, payload: parsed };
        },
      });
      if (!decoded.ok) {
        ctx.registerMalformedPersistedInput({
          source: "yield_data",
          context: "yield_data.warning_signals",
          stablecoinId: row.stablecoin_id,
          reason: decoded.reason,
          degradesRun: true,
        });
        continue;
      }
      yieldWarnings.set(row.stablecoin_id, decoded.payload);
    }
  } catch (error) {
    ctx.registerSourceFailure("yield-data", error);
  }
  return { yieldWarnings, rowsRead: yieldWarningRowsRead };
}

export async function hydrateYieldRankingsCache(ctx: HydrationContext): Promise<YieldRankingsHydration> {
  const yieldSourceRisk = new Map<string, YieldSourceRisk>();
  const overdueSourceIds = new Set<string>();
  const yieldRankChangeAttribution = new Map<string, YieldRankChangeAttribution>();
  const diagnostics: StablecoinsDependencyDiagnostics = {
    generationId: null, updatedAt: null, ageSeconds: null,
    freshnessBudgetSec: DEWS_YIELD_RANKINGS_RETENTION_BUDGET_SEC, reason: "missing",
  };
  let yieldRankingsAgeSec: number | null = null;
  let yieldRankingsRetained = false;
  try {
    // SAFETY: the key selector contains only static, versioned publication keys.
    const rankingsCache = await ctx.db
      .prepare(`SELECT /* pharos:dews:yield-rankings-cache */ value, updated_at FROM cache WHERE key = ${MATCHING_CACHE_VERSION_KEY_SQL}`)
      .bind(...YIELD_RANKINGS_READ_KEYS)
      .first<{ value: string | null; updated_at: number | null }>();
    const decoded = decodeJsonString<unknown[], PersistedJsonDecodeReason>(rankingsCache?.value ?? null, {
      updatedAt: rankingsCache?.updated_at ?? null,
      missingReason: "missing",
      parseErrorReason: "json-parse-failed",
      normalize: (parsed) => {
        const payload = getObject(parsed);
        return Array.isArray(payload?.rankings)
          ? { ok: true, payload: payload.rankings }
          : { ok: false, reason: "invalid-shape" as const };
      },
    });
    if (decoded.ok) {
      // A generation past the producer budget is retained as last-good evidence
      // within the retention budget. Beyond it, or with an inadmissible clock,
      // readable evidence stays for diagnostics but publication is held.
      const rankingsFreshness = classifyFreshness(
        {
          job: "sync-yield-data",
          lastSuccessAt: rankingsCache?.updated_at ?? null,
          lastRunAt: rankingsCache?.updated_at ?? null,
          expectedIntervalSec: DEWS_FRESH_YIELD_RANKINGS_SEC,
          lastStatus: "ok",
        },
        {
          watchAt: { absoluteSec: DEWS_FRESH_YIELD_RANKINGS_SEC },
          staleAt: { absoluteSec: DEWS_YIELD_RANKINGS_RETENTION_BUDGET_SEC },
        },
        ctx.nowSec,
        { readAtSec: Math.floor(Date.now() / 1000) },
      );
      const updatedAt = rankingsCache?.updated_at;
      diagnostics.updatedAt = typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : null;
      diagnostics.generationId = diagnostics.updatedAt == null ? null : `yield-rankings:${diagnostics.updatedAt}`;
      diagnostics.ageSeconds = rankingsFreshness.ageSec;
      diagnostics.reason = rankingsFreshness.timestampReason
        ?? (rankingsFreshness.state === "stale" ? "stale-generation"
          : rankingsFreshness.state === "watch" ? "retained-last-good" : null);
      if (rankingsFreshness.state === "stale") {
        ctx.registerSourceFailure(
          "yield-rankings-freshness",
          rankingsFreshness.timestampReason != null
            ? `yield-rankings ${rankingsFreshness.timestampReason}`
            : `yield-rankings age ${rankingsFreshness.ageSec}s exceeds ${DEWS_YIELD_RANKINGS_RETENTION_BUDGET_SEC}s`,
        );
      } else {
        yieldRankingsAgeSec = rankingsFreshness.ageSec;
        yieldRankingsRetained = rankingsFreshness.state === "watch";
      }
      for (const ranking of decoded.payload) {
        const row = getObject(ranking);
        const stablecoinId = getString(row?.id);
        if (!stablecoinId) continue;

        const sourceRisk = normalizeYieldSourceRisk(row?.sourceRisk);
        if (sourceRisk) yieldSourceRisk.set(stablecoinId, sourceRisk);
        if (getObject(row?.provenance)?.sourceFreshness === "stale") overdueSourceIds.add(stablecoinId);

        const rankChangeAttribution = normalizeYieldRankChangeAttribution(row?.rankChangeAttribution);
        if (rankChangeAttribution) yieldRankChangeAttribution.set(stablecoinId, rankChangeAttribution);
      }
    } else if (rankingsCache?.value != null) {
      diagnostics.reason = decoded.reason;
      ctx.registerMalformedPersistedInput({
        source: "yield-rankings",
        context: "cache.yield-rankings",
        stablecoinId: "aggregate",
        updatedAt: rankingsCache?.updated_at ?? null,
        reason: decoded.reason,
        degradesRun: false,
      });
    }
  } catch (error) {
    ctx.registerSourceFailure("yield-rankings", error);
    diagnostics.reason = "read-failed";
  }
  return {
    yieldSourceRisk,
    overdueSourceIds,
    yieldRankChangeAttribution,
    yieldRankingsAgeSec,
    yieldRankingsRetained,
    dependencyDiagnostics: diagnostics,
  };
}

export async function hydrateLatestPsiScore(ctx: HydrationContext): Promise<LatestPsiHydration> {
  const diagnostics: StablecoinsDependencyDiagnostics = {
    generationId: null, updatedAt: null, ageSeconds: null,
    freshnessBudgetSec: DEWS_PSI_FRESHNESS_BUDGET_SEC, reason: "missing-sample",
  };
  try {
    const psiRow = await ctx.db
      .prepare(
        `SELECT /* pharos:dews:latest-psi-score */
           score, stored_at FROM stability_index_samples ORDER BY stored_at DESC LIMIT 1`,
      )
      .first<{ score: number; stored_at: number }>();
    if (!psiRow) return { latestPsiScore: null, dependencyDiagnostics: diagnostics };
    const age = assessFreshnessTimestamp(ctx.nowSec, psiRow.stored_at);
    diagnostics.updatedAt = Number.isFinite(psiRow.stored_at) ? psiRow.stored_at : null;
    diagnostics.generationId = diagnostics.updatedAt == null ? null : `stability-index-samples:${diagnostics.updatedAt}`;
    diagnostics.ageSeconds = age.ageSeconds;
    diagnostics.reason = age.reason != null ? age.reason
      : age.ageSeconds > DEWS_PSI_FRESHNESS_BUDGET_SEC ? "stale-sample"
      : (!Number.isFinite(psiRow.score) || psiRow.score < 0 || psiRow.score > 100) ? "invalid-score" : null;
    // An inadmissible sample only omits the optional amplifier. It must not hold
    // publication: PSI fails closed without a fresh DEWS generation, so holding
    // here deadlocks both producers after a single missed slot.
    return {
      latestPsiScore: diagnostics.reason ? null : psiRow.score,
      dependencyDiagnostics: diagnostics,
    };
  } catch (error) {
    ctx.registerSourceFailure("stability-index-samples", error);
    diagnostics.reason = "read-failed";
    return { latestPsiScore: null, dependencyDiagnostics: diagnostics };
  }
}
