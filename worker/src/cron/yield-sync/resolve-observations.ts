import { DAY_SECONDS, THIRTY_DAYS_SECONDS } from "@shared/lib/time-constants";
import type { OnChainRateValue } from "./sources-onchain-rates";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { getComparisonAnchorStaleThresholdMs } from "../../lib/yield-ranking-helpers";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { ResolvedYieldEntry, SafetyScoreSnapshot, YieldResolutionResult } from "./types";
import { MORPHO_NET_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { buildOnChainSourceKey } from "../../lib/yield-utils";
import { getPriceDerivedApy } from "./state";
import { ON_CHAIN_RATE_CONFIGS, PRICE_DERIVED_FALLBACK_IDS, RATE_DERIVED_CONFIGS } from "../../lib/yield-config/yield-config-rate-sources";
import { ACTIVE_YIELD_BEARING_STABLECOINS } from "@shared/lib/tracked-stablecoin-utils";
import { INTENTIONAL_GAP_REASONS } from "../../lib/yield-config/yield-config-rate-sources";
import type { ParsedYieldBenchmarkRegistry } from "../../lib/yield-config/benchmarks";
import type { YieldPriceMap } from "./optional-source-runtime";
import { STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY, TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID } from "./sources-optional";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import { throwIfAborted } from "../../lib/abort";
import { MIN_SAFETY_SCORE_FOR_YIELD } from "../../lib/yield-config/policy";
import { isPriceDerivedYieldEligible, isStandaloneYieldOpportunity } from "../../lib/yield-config/yield-config-registry";
import { resolveYieldBenchmarkDependencies } from "../../lib/yield-config/yield-benchmark-dependencies";
import { deriveOnChainRateObservation, deriveBenchmarkRateYield } from "./resolve-returns";
import { fetchChainlinkNavReads } from "./sources-chainlink-nav";
import { getActiveStablecoinMeta } from "./resolve-pools";

function buildConfigByStablecoinId<T extends { stablecoinId: string }>(configs: readonly T[]): Map<string, T> {
  const byId = new Map<string, T>();
  for (const config of configs) {
    byId.set(config.stablecoinId, config);
  }
  return byId;
}

function resolveMeasuredSourceTvlUsd(onChainTvlUsd?: number | null): number | null {
  return typeof onChainTvlUsd === "number" && Number.isFinite(onChainTvlUsd) && onChainTvlUsd >= 0
    ? onChainTvlUsd
    : null;
}

// RELEASE ORDER: Phase 2 Worker-only activation (deploy only after PR #2838's
// Pages release with tolerant `apy7d: number | null` readers is live).
const ENABLE_SUSDAT_30D_ANCHOR_FALLBACK: boolean = true;
const THIRTY_DAY_ONCHAIN_FALLBACK_IDS: ReadonlySet<string> = new Set(["susdat-saturn"]);

async function loadTier1ThirtyDayFallbackRow(
  db: D1Database,
  stablecoinId: string,
  startSec: number,
  sevenDaysAgoSec: number,
  signal?: AbortSignal,
): Promise<{ exchangeRate: number | null; recordedAt: number } | undefined> {
  const earliestSec = startSec - THIRTY_DAYS_SECONDS;
  const row = await runWithOverloadRetry(() => db
    .prepare(
      `SELECT /* pharos:yield-sync:tier1-30d-fallback-rate */
         exchange_rate, COALESCE(source_observed_at, recorded_at) AS recorded_at
       FROM yield_history
       WHERE stablecoin_id = ?
         AND source_key = ?
         AND recorded_at >= ?
         AND recorded_at <= ?
         AND exchange_rate > 0
         AND (publication_generation_id IS NULL OR publication_state = 'published')
       ORDER BY recorded_at ASC, rowid ASC
       LIMIT 1`,
    )
    .bind(stablecoinId, buildOnChainSourceKey(stablecoinId), earliestSec, sevenDaysAgoSec)
    .first<{ exchange_rate: number | null; recorded_at: number }>(),
    3, signal, { waitOutResourceWindow: true });
  return row ? { exchangeRate: row.exchange_rate, recordedAt: row.recorded_at } : undefined;
}

export async function loadTier1PrevRateRows(
  db: D1Database,
  tier1CandidateIds: string[],
  sevenDaysAgoSec: number,
  signal?: AbortSignal,
): Promise<Map<string, { exchangeRate: number | null; recordedAt: number }>> {
  const tier1PrevRateRows = new Map<string, { exchangeRate: number | null; recordedAt: number }>();
  const candidateIds = [...new Set(tier1CandidateIds)];
  if (candidateIds.length === 0) return tier1PrevRateRows;

  // Newest published rate at or before the anchor, one row per coin, ties
  // resolved by rowid DESC. Driving from the id list keeps each coin to index
  // seeks; ranking the whole 30-day partition read ~124k rows per run.
  const regularIds: string[] = [];
  const standaloneIds: string[] = [];
  for (const id of candidateIds) {
    if (isStandaloneYieldOpportunity(id, "deterministic-onchain")) standaloneIds.push(id);
    else regularIds.push(id);
  }
  const collectRows = (
    rows: Array<{ stablecoin_id: string; source_key: string; exchange_rate: number | null; recorded_at: number }> | undefined,
  ) => {
    for (const row of rows ?? []) {
      if (tier1PrevRateRows.has(row.stablecoin_id)) continue;
      // A different receipt projected onto the same base cannot seed this vault.
      if (isStandaloneYieldOpportunity(row.stablecoin_id, "deterministic-onchain")
        && row.source_key !== buildOnChainSourceKey(row.stablecoin_id)) continue;
      tier1PrevRateRows.set(row.stablecoin_id, {
        exchangeRate: row.exchange_rate,
        recordedAt: row.recorded_at,
      });
    }
  };
  if (regularIds.length > 0) {
    const result = await runWithOverloadRetry(() => db
      .prepare(
        `SELECT /* pharos:yield-sync:tier1-previous-rate */
           h.stablecoin_id, h.source_key, h.exchange_rate, COALESCE(h.source_observed_at, h.recorded_at) AS recorded_at
         FROM json_each(?) AS ids
         JOIN yield_history h ON h.rowid = (
           SELECT h2.rowid
             FROM yield_history h2
            WHERE h2.stablecoin_id = ids.value
              AND h2.recorded_at = (
                SELECT MAX(h3.recorded_at)
                  FROM yield_history h3
                 WHERE h3.stablecoin_id = ids.value
                   AND h3.recorded_at <= ?
                   AND h3.exchange_rate > 0
                   AND (h3.publication_generation_id IS NULL OR h3.publication_state = 'published')
              )
              AND h2.exchange_rate > 0
              AND (h2.publication_generation_id IS NULL OR h2.publication_state = 'published')
            ORDER BY h2.rowid DESC
            LIMIT 1
         )`,
      )
      .bind(JSON.stringify(regularIds), sevenDaysAgoSec)
      .all<{ stablecoin_id: string; source_key: string; exchange_rate: number | null; recorded_at: number }>(),
      3, signal, { waitOutResourceWindow: true });
    collectRows(result.results);
  }
  if (standaloneIds.length > 0) {
    const standalonePairs = standaloneIds.map((id) => ({ id, key: buildOnChainSourceKey(id) }));
    const result = await runWithOverloadRetry(() => db
      .prepare(
        `SELECT /* pharos:yield-sync:tier1-previous-rate */
           h.stablecoin_id, h.source_key, h.exchange_rate, COALESCE(h.source_observed_at, h.recorded_at) AS recorded_at
         FROM json_each(?) AS ids
         JOIN yield_history h ON h.rowid = (
           SELECT h2.rowid
             FROM yield_history h2
            WHERE h2.stablecoin_id = json_extract(ids.value, '$.id')
              AND h2.source_key = json_extract(ids.value, '$.key')
              AND h2.recorded_at = (
                SELECT MAX(h3.recorded_at)
                  FROM yield_history h3
                 WHERE h3.stablecoin_id = json_extract(ids.value, '$.id')
                   AND h3.source_key = json_extract(ids.value, '$.key')
                   AND h3.recorded_at <= ?
                   AND h3.exchange_rate > 0
                   AND (h3.publication_generation_id IS NULL OR h3.publication_state = 'published')
              )
              AND h2.exchange_rate > 0
              AND (h2.publication_generation_id IS NULL OR h2.publication_state = 'published')
            ORDER BY h2.rowid DESC
            LIMIT 1
         )`,
      )
      .bind(JSON.stringify(standalonePairs), sevenDaysAgoSec)
      .all<{ stablecoin_id: string; source_key: string; exchange_rate: number | null; recorded_at: number }>(),
      3, signal, { waitOutResourceWindow: true });
    collectRows(result.results);
  }
  return tier1PrevRateRows;
}

/**
 * Selects the latest published same-source on-chain anchor at or before each
 * business-day Chainlink NAV report's own 7-day observation cutoff (by
 * `COALESCE(source_observed_at, recorded_at)` rather than ingestion time).
 */
async function loadChainlinkNavPrevRateRows(
  db: D1Database,
  requests: ReadonlyArray<{ id: string; key: string; minRecordedAt: number; maxObservedAt: number }>,
  signal?: AbortSignal,
): Promise<Map<string, { exchangeRate: number | null; recordedAt: number }>> {
  const rowsById = new Map<string, { exchangeRate: number | null; recordedAt: number }>();
  if (requests.length === 0) return rowsById;

  const result = await runWithOverloadRetry(() => db
    .prepare(
      `SELECT /* pharos:yield-sync:chainlink-nav-previous-rate */
         h.stablecoin_id, h.source_key, h.exchange_rate, COALESCE(h.source_observed_at, h.recorded_at) AS recorded_at
       FROM json_each(?) AS req
       JOIN yield_history h ON h.rowid = (
         SELECT h2.rowid
           FROM yield_history h2
          WHERE h2.stablecoin_id = json_extract(req.value, '$.id')
            AND h2.source_key = json_extract(req.value, '$.key')
            AND h2.data_source = 'onchain'
            AND h2.exchange_rate > 0
            AND (h2.publication_generation_id IS NULL OR h2.publication_state = 'published')
            AND h2.recorded_at >= CAST(json_extract(req.value, '$.minRecordedAt') AS INTEGER)
            AND COALESCE(h2.source_observed_at, h2.recorded_at) <= CAST(json_extract(req.value, '$.maxObservedAt') AS INTEGER)
          ORDER BY COALESCE(h2.source_observed_at, h2.recorded_at) DESC, h2.recorded_at DESC, h2.rowid DESC
          LIMIT 1
       )`,
    )
    .bind(JSON.stringify(requests))
    .all<{ stablecoin_id: string; source_key: string; exchange_rate: number | null; recorded_at: number }>(),
    3, signal, { waitOutResourceWindow: true });

  for (const row of result.results ?? []) {
    if (rowsById.has(row.stablecoin_id)) continue;
    if (row.source_key !== buildOnChainSourceKey(row.stablecoin_id)) continue;
    rowsById.set(row.stablecoin_id, {
      exchangeRate: row.exchange_rate,
      recordedAt: row.recorded_at,
    });
  }
  return rowsById;
}

export async function resolveTrackedYieldSources(params: {
  db: D1Database;
  startSec: number;
  sevenDaysAgoSec: number;
  onChainRates: Map<string, OnChainRateValue>;
  safetyScores: Map<string, SafetyScoreSnapshot>;
  safetySnapshotAvailable?: boolean;
  riskFreeRates: ParsedYieldBenchmarkRegistry;
  signal?: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
  prices?: YieldPriceMap;
  coingeckoApiKey?: string | null;
  onOptionalSourceOutcome?: (outcome: { label: string; outcome: "failed" | "timeout" }) => void;
  enableThirtyDayOnChainFallback?: boolean;
}): Promise<YieldResolutionResult> {
  const enableThirtyDayOnChainFallback =
    params.enableThirtyDayOnChainFallback ?? ENABLE_SUSDAT_30D_ANCHOR_FALLBACK;
  const resolved: ResolvedYieldEntry[] = [];
  const tier1PrevRates = new Map<string, number | null>();
  const envelopeRejections: YieldResolutionResult["envelopeRejections"] = [];
  const onChainRateConfigById = buildConfigByStablecoinId(ON_CHAIN_RATE_CONFIGS);
  const rateDerivedConfigById = buildConfigByStablecoinId(RATE_DERIVED_CONFIGS);
  const morphoNetConfigById = buildConfigByStablecoinId(Object.values(MORPHO_NET_YIELD_SOURCES));
  // Only reviewed strategies join the non-holder cohort.
  const holders = new Set(ACTIVE_YIELD_BEARING_STABLECOINS.map(({ id }) => id));
  const standalone = new Set(
    ON_CHAIN_RATE_CONFIGS.flatMap(({ stablecoinId, wrapper }) =>
      wrapper && isStandaloneYieldOpportunity(stablecoinId, "deterministic-onchain") ? [stablecoinId] : []),
  );
  const dispatch = [...ACTIVE_YIELD_BEARING_STABLECOINS];
  for (const id of standalone) {
    if (holders.has(id)) continue;
    const meta = getActiveStablecoinMeta(id);
    const score = params.safetySnapshotAvailable !== false ? params.safetyScores.get(id)?.score : undefined;
    if (meta && !meta.flags.yieldBearing && score != null && Number.isFinite(score) && score >= MIN_SAFETY_SCORE_FOR_YIELD) {
      dispatch.push(meta);
    }
  }
  // Read operator-approved Chainlink NAV feeds (`CHAINLINK_NAV_YIELD_ENABLED_IDS`)
  // in one Multicall3 batch per chain.
  const navReads = await fetchChainlinkNavReads({
    nowSec: params.startSec, signal: params.signal, chainRpcs: params.chainRpcs,
  });
  const tier1CandidateIds: string[] = [];
  const navBusinessDayRequests: Array<{ id: string; key: string; minRecordedAt: number; maxObservedAt: number }> = [];
  for (const meta of dispatch) {
    if (onChainRateConfigById.has(meta.id) && params.onChainRates.has(meta.id)) {
      tier1CandidateIds.push(meta.id);
      continue;
    }
    const navRead = holders.has(meta.id) && !onChainRateConfigById.has(meta.id) ? navReads.get(meta.id) : undefined;
    if (navRead && !navRead.previousEpoch) {
      navBusinessDayRequests.push({
        id: meta.id,
        key: buildOnChainSourceKey(meta.id),
        minRecordedAt: Math.max(0, params.startSec - THIRTY_DAYS_SECONDS),
        maxObservedAt: navRead.sourceObservedAt - 7 * DAY_SECONDS,
      });
    }
  }
  const tier1PrevRateRows = await loadTier1PrevRateRows(params.db, tier1CandidateIds, params.sevenDaysAgoSec, params.signal);
  const chainlinkNavPrevRateRows = await loadChainlinkNavPrevRateRows(params.db, navBusinessDayRequests, params.signal);

  for (const meta of dispatch) {
    if (params.signal?.aborted) {
      throw params.signal.reason instanceof Error
        ? params.signal.reason
        : new Error("sync-yield-data resolution aborted");
    }

    const id = meta.id;
    const symbol = meta.symbol;
    const morphoNetConfig = morphoNetConfigById.get(id);
    let hasAnySource = false;
    let onChainEnvelopeRejected = false;
    const holder = holders.has(id);
    const rateConfig = onChainRateConfigById.get(id);
    const morphoFallbackChain = morphoNetConfig ? rateConfig?.chain : undefined;
    const onChainRate = holder || (rateConfig?.wrapper && isStandaloneYieldOpportunity(id, "deterministic-onchain"))
      ? params.onChainRates.get(id) : undefined;
    // B26 — a zero or non-finite read is a failed read, not a 0% observation.
    // Publishing it would write `exchange_rate: 0` (the next run's anchor) plus an
    // `apy: 0` seed row; the lane stays unresolved and the other lanes still run.
    if (rateConfig && onChainRate && Number.isFinite(onChainRate.rate) && onChainRate.rate > 0) {
      const { rate } = onChainRate;
      const prevRow = tier1PrevRateRows.get(id);
      // A prior rate past the comparison-anchor budget can only derive a return
      // that evaluation rejects as anchor-stale, discarding this run's fresh
      // rate with it and freezing the expired anchor. Treat it as absent so the
      // anchor-only observation seeds the fresh rate as the next anchor.
      const usablePrevRow = prevRow != null
        && Math.trunc(params.startSec - prevRow.recordedAt) * 1000
          <= getComparisonAnchorStaleThresholdMs("onchain", buildOnChainSourceKey(id))
        ? prevRow
        : undefined;
      tier1PrevRates.set(id, prevRow?.exchangeRate ?? null);
      const sourceTvlUsd = resolveMeasuredSourceTvlUsd(onChainRate.sourceTvlUsd);

      let observation = deriveOnChainRateObservation({
        id,
        symbol,
        rate,
        previousRate: usablePrevRow,
        sourceObservedAt: onChainRate.sourceObservedAt,
        nativePoolId: null,
        sourceTvlUsd,
        returnDenomination: rateConfig.returnDenomination,
      });
      if (observation.rejection?.rejectionReason === "apy-sanity-envelope") {
        onChainEnvelopeRejected = true;
        if (enableThirtyDayOnChainFallback && THIRTY_DAY_ONCHAIN_FALLBACK_IDS.has(id)) {
          const fallbackPrevRow = await loadTier1ThirtyDayFallbackRow(
            params.db, id, params.startSec, params.sevenDaysAgoSec, params.signal,
          );
          if (fallbackPrevRow && fallbackPrevRow.recordedAt !== usablePrevRow?.recordedAt) {
            const fallbackObservation = deriveOnChainRateObservation({
              id,
              symbol,
              rate,
              previousRate: fallbackPrevRow,
              sourceObservedAt: onChainRate.sourceObservedAt,
              nativePoolId: null,
              sourceTvlUsd,
              returnDenomination: rateConfig.returnDenomination,
            });
            if (fallbackObservation.source) {
              tier1PrevRates.set(id, fallbackPrevRow.exchangeRate);
              observation = {
                ...fallbackObservation,
                source: { ...fallbackObservation.source, returnWindowDays: 30 },
              };
              onChainEnvelopeRejected = false;
            }
          }
        }
      }
      if (observation.source) {
        const source = observation.source;
        if (rateConfig.wrapper) {
          source.yieldType = "lending-opportunity";
          source.yieldSource = rateConfig.wrapper.yieldSource;
          source.chain = rateConfig.chain;
          source.venueProtocol = rateConfig.wrapper.venueProtocol;
          source.sourceRisk = { deploymentPlace: "native-wrapper" };
        } else if (rateConfig.tvlRead?.kind === "astherus-net-usdf") {
          // Canonical venue slug for linked-variant projection onto USDF (unreviewed until rated).
          source.project = "aster-usdf";
        }
        resolved.push({ id, symbol, yield: morphoFallbackChain ? { ...source, chain: morphoFallbackChain } : source });
        if (source.observationKind !== "anchor-only") hasAnySource = true;
      }
      if (observation.rejection) envelopeRejections.push(observation.rejection);
    }

    const navRead = holder && !rateConfig ? navReads.get(id) : undefined;
    if (navRead) {
      const sourceKey = buildOnChainSourceKey(id);
      let previousRate: { exchangeRate: number | null; recordedAt: number } | undefined;
      if (navRead.previousEpoch) {
        previousRate = navRead.previousEpoch;
        tier1PrevRates.set(id, previousRate.exchangeRate);
      } else {
        const prevRow = chainlinkNavPrevRateRows.get(id);
        // Mirror rateConfig: an expired business-day NAV anchor (>14d) cannot yield a
        // publishable return, so treat it as absent and reseed this run's fresh NAV.
        previousRate = prevRow != null
          && prevRow.recordedAt <= navRead.sourceObservedAt - 7 * DAY_SECONDS
          && Math.trunc(params.startSec - prevRow.recordedAt) * 1000
            <= getComparisonAnchorStaleThresholdMs("onchain", sourceKey)
          ? prevRow
          : undefined;
        tier1PrevRates.set(id, prevRow?.exchangeRate ?? null);
      }
      const { source, rejection } = deriveOnChainRateObservation({
        id,
        symbol,
        rate: navRead.rate,
        previousRate,
        sourceObservedAt: navRead.sourceObservedAt,
        nativePoolId: null,
        sourceTvlUsd: null,
        returnDenomination: navRead.returnDenomination,
      });
      if (source) {
        const returnWindowDays = navRead.previousEpoch && source.observationKind !== "anchor-only"
          ? Math.round((navRead.sourceObservedAt - navRead.previousEpoch.recordedAt) / DAY_SECONDS)
          : undefined;
        resolved.push({
          id,
          symbol,
          yield: {
            ...source,
            ...(returnWindowDays != null ? { returnWindowDays } : {}),
            venueProtocol: navRead.venueProtocol,
          },
        });
        if (source.observationKind !== "anchor-only") hasAnySource = true;
      }
      if (rejection) envelopeRejections.push(rejection);
    }

    if (!holder) continue;

    const shouldTryPriceDerived =
      (meta.flags.navToken || PRICE_DERIVED_FALLBACK_IDS.has(id))
      && isPriceDerivedYieldEligible(id, INTENTIONAL_GAP_REASONS[id])
      && !onChainEnvelopeRejected
      && !hasAnySource;
    if (shouldTryPriceDerived) {
      const priceDerived = await getPriceDerivedApy(params.db, id, params.signal);
      if (priceDerived != null) {
        resolved.push({
          id,
          symbol,
          yield: {
            currentApy: priceDerived.apy,
            apyBase: priceDerived.apy,
            apyReward: null,
            sourcePool: null,
            sourceTvlUsd: null,
            dataSource: "price-derived",
            exchangeRate: null,
            sourceKey: "price-derived",
            chain: morphoFallbackChain,
            sourceObservedAt: priceDerived.sourceObservedAt,
            comparisonAnchorObservedAt: priceDerived.comparisonAnchorObservedAt,
          },
        });
        hasAnySource = true;
      }
    }

    const rateDerivedConfig = rateDerivedConfigById.get(id);
    if (rateDerivedConfig) {
      const dependencies = resolveYieldBenchmarkDependencies({
        stablecoinId: id,
        dataSource: "rate-derived",
        benchmarks: params.riskFreeRates,
        benchmarkCurrency: null,
        nowSec: params.startSec,
      });
      const rateDerived = dependencies.productKey && dependencies.productMeta
        ? deriveBenchmarkRateYield(rateDerivedConfig, dependencies.productKey, dependencies.productMeta)
        : null;
      if (rateDerived) {
        resolved.push({ id, symbol, yield: rateDerived });
        hasAnySource = true;
      }
    }

    const trackedOptionalEntries = TRACKED_OPTIONAL_SOURCE_REGISTRY_BY_ID.get(id) ?? [];
    for (const entry of trackedOptionalEntries) {
      throwIfAborted(params.signal);
      if (resolved.some((resolvedEntry) => resolvedEntry.id === id && resolvedEntry.yield?.sourceKey === entry.sourceKey)) {
        continue;
      }

      const optionalYield = await entry.run({
        db: params.db,
        startSec: params.startSec,
        signal: params.signal,
        chainRpcs: params.chainRpcs,
        prices: params.prices,
        coingeckoApiKey: params.coingeckoApiKey,
        onOutcome: params.onOptionalSourceOutcome,
      });
      if (!optionalYield) continue;

      resolved.push({ id, symbol, yield: optionalYield });
      if (optionalYield.observationKind !== "anchor-only") hasAnySource = true;
    }

    if (!hasAnySource) {
      resolved.push({ id, symbol, yield: null });
    }
  }

  for (const entry of STANDALONE_TRACKED_OPTIONAL_SOURCE_REGISTRY) {
    throwIfAborted(params.signal);
    const matchingTrackedEntry = WORKER_TRACKED_META_BY_ID.get(entry.stablecoinId);
    if (!matchingTrackedEntry) continue;
    if (resolved.some((resolvedEntry) => resolvedEntry.id === entry.stablecoinId && resolvedEntry.yield?.sourceKey === entry.sourceKey)) {
      continue;
    }

    const optionalYield = await entry.run({
      db: params.db,
      startSec: params.startSec,
      signal: params.signal,
      chainRpcs: params.chainRpcs,
      prices: params.prices,
      safetyScore: params.safetySnapshotAvailable !== false
        ? params.safetyScores.get(entry.stablecoinId)?.score
        : undefined,
      coingeckoApiKey: params.coingeckoApiKey,
      onOutcome: params.onOptionalSourceOutcome,
    });
    if (!optionalYield) continue;

    resolved.push({
      id: matchingTrackedEntry.id,
      symbol: matchingTrackedEntry.symbol,
      yield: optionalYield,
    });
  }

  return { resolved, tier1PrevRates, envelopeRejections };
}
