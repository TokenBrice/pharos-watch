import { logWorkerEventArgs } from "../lib/structured-log";
import { executeAtomicBatch, prepareMultiRowInsertStatements } from "../lib/db";
import { prepareCacheUpsert } from "../lib/db-cache";
import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { recordCronFailure, type CronResult } from "../lib/cron-logger";
import { createCronResult, type CronMetadataRecord } from "../lib/cron-result";
import { canonicalizeChainCirculating } from "@shared/lib/chains/circulating";
import { isKinesisWrapperSupplyCutoverActive } from "@shared/lib/supply-perimeter-changes";
import { isKinesisWrapperSupplyId, requiresOnchainSupplyStateClock } from "@shared/lib/onchain-supply-probe";
import { formatIsoDate } from "@shared/lib/format";
import { CACHE_FRESHNESS_LANES } from "@shared/lib/api-freshness";
import { WORKER_CORE_AGGREGATE_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-aggregate-registry";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  STABLECOIN_PUBLICATION_WAIVERS,
  classifyStablecoinPublicationGap,
  type StablecoinPublicationWaiver,
} from "../lib/stablecoin-publication-coverage";
import {
  buildSupplySnapshotCompletionMarker,
  preflightSupplySnapshot,
  SNAPSHOT_CHAIN_SUPPLY_LAST_WRITE_KEY,
  UPSTREAM_PUBLICATION_GAP_QUALITY_REASON,
} from "../lib/supply-snapshot-completion";

// Skip once the stablecoins cache has missed two producer intervals
// (`sync-stablecoins` cadence via the shared lane descriptor), matching the
// snapshot-supply admission gate.
const CACHE_MAX_AGE_SEC = 2 * CACHE_FRESHNESS_LANES.stablecoins.producerIntervalSec;
const CHAIN_SUPPLY_HISTORY_COLUMNS =
  "chain_id, snapshot_date, total_usd, stablecoin_count, coverage_status, missing_contributors_json";

interface SnapshotChainSupplyOptions {
  nowSec?: number;
  publicationWaivers?: readonly StablecoinPublicationWaiver[];
  requiredActiveIds?: readonly string[];
}

function abortedCronResult(): CronResult {
  return createCronResult({ status: "degraded", itemCount: 0, metadata: { reason: "aborted" } });
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && (error as { name?: string }).name === "AbortError"
  );
}

export async function snapshotChainSupply(
  db: D1Database,
  signal?: AbortSignal,
  options: SnapshotChainSupplyOptions = {},
): Promise<CronResult> {
  if (signal?.aborted) return abortedCronResult();

  const preflight = await preflightSupplySnapshot(db, {
    nowSec: options.nowSec,
    requiredActiveIds: options.requiredActiveIds ?? [...WORKER_CORE_AGGREGATE_ACTIVE_IDS],
    publicationWaivers: options.publicationWaivers ?? STABLECOIN_PUBLICATION_WAIVERS,
    completionCacheKey: SNAPSHOT_CHAIN_SUPPLY_LAST_WRITE_KEY,
    maxCacheAgeSec: CACHE_MAX_AGE_SEC,
    deriveCoverage: (payload, requiredActiveIds) => {
      const cachedIds = new Set(payload.peggedAssets.map((asset) => String(asset.id)));
      return {
        accountedIds: cachedIds,
        context: {
          expectedActiveIdSet: new Set(requiredActiveIds),
          absentActiveIds: requiredActiveIds.filter((id) => !cachedIds.has(id)),
        },
      };
    },
  });
  if (preflight.kind === "cache-unavailable") {
    logWorkerEventArgs("handler", "error", "[snapshot-chain-supply] No stablecoins cache found");
    return createCronResult({ status: "degraded", itemCount: 0, metadata: { reason: preflight.reason } });
  }
  if (preflight.kind === "cache-stale") {
    logWorkerEventArgs("handler", "warn", preflight.cacheAgeSec == null
      ? `[snapshot-chain-supply] Cache generation clock unusable (${preflight.reason}), skipping`
      : `[snapshot-chain-supply] Cache is ${preflight.cacheAgeSec}s old (>${CACHE_MAX_AGE_SEC}s), skipping`);
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: { reason: "cache_stale", cacheAgeSec: preflight.cacheAgeSec, cacheClockReason: preflight.reason },
    });
  }

  const {
    cache,
    context: { expectedActiveIdSet, absentActiveIds },
    coverageExpectation,
    lastWrite,
    nowSec,
    publicationCoverage,
    snapshotDate,
  } = preflight;
  const publicationGapBand = classifyStablecoinPublicationGap(publicationCoverage);
  const publicationGap: CronMetadataRecord = publicationGapBand === "none" ? {} : {
    publicationGap: {
      band: publicationGapBand,
      missingActiveCount: publicationCoverage.missingActiveIds.length,
      missingActiveIds: publicationCoverage.missingActiveIds.slice(0, 20),
    },
  };
  if (publicationGapBand === "systemic") {
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: {
        reason: "partial_snapshot_blocked",
        presentActiveCount: publicationCoverage.presentActiveCount,
        expectedActiveCount: publicationCoverage.expectedActiveCount,
        missingActiveIds: publicationCoverage.missingActiveIds,
        waivedActiveIds: publicationCoverage.waivedActiveIds,
        expiredWaiverIds: publicationCoverage.expiredWaiverIds,
      },
    });
  }
  const sameDayCoverageVerified = lastWrite?.snapshotDate === snapshotDate && lastWrite.coverageIdentityVerified;
  if (
    sameDayCoverageVerified && lastWrite.exactCoverageVerified && lastWrite.chainObservationAdmissionVerified
    && absentActiveIds.length === 0
  ) {
    return createCronResult({ itemCount: 0, metadata: { reason: "already_written_today", snapshotDate } });
  }
  // An identity-matched partial day owns its first admitted observations.
  // Legacy or changed-coverage generations still require replacement.
  const admittedChainIds = new Set(
    sameDayCoverageVerified && lastWrite.chainObservationProgressVerified ? lastWrite.ownedRowIds ?? [] : [],
  );

  // Accumulate per-chain totals
  const chainTotals = new Map<string, { totalUsd: number; coinCount: number }>();
  const restoredOnlyIds = new Set<string>();
  const staleSupplyIds = new Set<string>();
  const missingSupplyIds = new Set<string>();
  const deferredChains = new Map<string, Set<string>>();
  const absentUnmappedIds: string[] = [];
  // Deployments identify known possible contributors, never numeric supply.
  // Unknown attribution is named separately rather than inventing a partition
  // or globally vetoing unrelated chains (native HBD has no tracked partition).
  for (const assetId of absentActiveIds) {
    const meta = WORKER_ACTIVE_META_BY_ID.get(assetId);
    const deployments = [...(meta?.contracts ?? []), ...(meta?.tradedContracts ?? [])];
    const knownChainIds = new Set<string>();
    for (const deployment of deployments) {
      const chainId = resolveChainId(deployment.chain);
      if (chainId && CHAIN_META[chainId]) knownChainIds.add(chainId);
    }
    if (knownChainIds.size === 0) absentUnmappedIds.push(assetId);
    for (const chainId of knownChainIds) {
      const assetIds = deferredChains.get(chainId) ?? new Set<string>();
      assetIds.add(assetId);
      deferredChains.set(chainId, assetIds);
    }
  }

  for (const asset of cache.payload.peggedAssets) {
    if (!expectedActiveIdSet.has(String(asset.id))) continue;
    const canonicalChainCirculating = canonicalizeChainCirculating(asset.chainCirculating);
    const restored = asset.supplyRestored === true;
    const kinesis = isKinesisWrapperSupplyId(asset.id);
    const wrapper = kinesis && isKinesisWrapperSupplyCutoverActive(asset.id, nowSec);
    const requiresStateClock = kinesis ? wrapper : requiresOnchainSupplyStateClock(asset.id);
    const totalObservedAt = asset.supplyObservedAt ?? (requiresStateClock ? null : cache.updatedAt);
    const observations = asset.chainPartition ? [totalObservedAt, asset.chainPartition.observedAt] : [totalObservedAt];
    const stale = observations.some((at) =>
      at == null || !Number.isSafeInteger(at) || at <= 0 || at > nowSec || nowSec - at > CACHE_MAX_AGE_SEC) ||
      (kinesis && wrapper !== (asset.supplySource === "onchain-total-supply"));
    if (restored) restoredOnlyIds.add(String(asset.id));
    if (stale) staleSupplyIds.add(String(asset.id));

    for (const [chainId, data] of canonicalChainCirculating) {
      if (!CHAIN_META[chainId]) continue;
      if (restored || stale || data.current == null) {
        const assetIds = deferredChains.get(chainId) ?? new Set<string>();
        assetIds.add(String(asset.id));
        deferredChains.set(chainId, assetIds);
        if (data.current == null) missingSupplyIds.add(String(asset.id));
        continue;
      }
      const current = data.current;
      if (current <= 0) continue;

      const existing = chainTotals.get(chainId) ?? { totalUsd: 0, coinCount: 0 };
      existing.totalUsd += current;
      existing.coinCount += 1;
      chainTotals.set(chainId, existing);
    }
  }
  const deferredChainIds = [...deferredChains.keys()].sort();
  const quality = {
    coverage: deferredChainIds.length > 0 ? "partial" : "complete",
    ...(publicationGapBand === "elevated" ? { reason: UPSTREAM_PUBLICATION_GAP_QUALITY_REASON } : {}),
  };
  const observationMetadata = {
    restoredOnlyIds: [...restoredOnlyIds].sort(),
    staleSupplyIds: [...staleSupplyIds].sort(),
    missingSupplyIds: [...missingSupplyIds].sort(),
    deferredChainIds,
    absentActiveIds,
    absentUnmappedIds,
    deferredChains: Object.fromEntries(
      deferredChainIds.map((chainId) => [chainId, [...deferredChains.get(chainId)!].sort()]),
    ),
  };

  type ChainSupplyRow = readonly [string, number, number, number, "complete" | "partial", string | null];
  const chainRows: ChainSupplyRow[] = [];
  // Partial rows are labeled internal evidence, never admitted observations:
  // they stay out of ownedRowIds so a later same-day slot replaces them, and
  // they never overwrite an admitted, complete or legacy (NULL) row.
  const partialRows: ChainSupplyRow[] = [];
  for (const [chainId, { totalUsd, coinCount }] of chainTotals) {
    if (admittedChainIds.has(chainId)) continue;
    const missing = deferredChains.get(chainId);
    // Never admit a subtotal that subtracts an unavailable contributor.
    if (missing) {
      partialRows.push([chainId, snapshotDate, totalUsd, coinCount, "partial", JSON.stringify([...missing].sort())]);
      continue;
    }
    chainRows.push([chainId, snapshotDate, totalUsd, coinCount, "complete", null]);
  }

  const recoveredSinceLastWrite = sameDayCoverageVerified
    && (lastWrite.missingActiveIds ?? []).some((id) => !publicationCoverage.missingActiveIds.includes(id));
  if (
    sameDayCoverageVerified
    && lastWrite.chainObservationProgressVerified
    && chainRows.length === 0
    && !recoveredSinceLastWrite
  ) {
    return createCronResult({
      status: "ok",
      itemCount: 0,
      metadata: {
        reason: "already_written_today",
        snapshotDate,
        quality,
        ...publicationGap,
        ...observationMetadata,
      },
    });
  }

  if (chainRows.length === 0 && admittedChainIds.size === 0) {
    logWorkerEventArgs("handler", "warn", "[snapshot-chain-supply] No valid chain rows produced, preserving previous snapshot");
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: {
        reason: deferredChainIds.length > 0 ? "chain_observations_unavailable" : "no-valid-chain-rows",
        assetCount: cache.payload.peggedAssets.length,
        ...publicationGap,
        ...observationMetadata,
      },
    });
  }

  const ownedRowIds = [...admittedChainIds, ...chainRows.map(([chainId]) => chainId)];
  try {
    const markerValue = JSON.stringify({
      ...buildSupplySnapshotCompletionMarker({
        snapshotDate,
        coverage: coverageExpectation,
        accountedActiveCount: publicationCoverage.presentActiveCount + publicationCoverage.waivedActiveCount,
        ownedRowIds,
        missingActiveIds: publicationCoverage.missingActiveIds,
      }),
      writtenChains: ownedRowIds.length,
      chainObservationProgressVersion: 1,
      // Version 1 certifies complete observation admission, not partial progress.
      ...(deferredChainIds.length === 0 && absentActiveIds.length === 0
        ? { chainObservationAdmissionVersion: 1 } : {}),
      ...observationMetadata,
    });
    const replacementStatements = [
      // Keep first observations from this coverage generation and preserve
      // deferred legacy rows until they can be replaced by an admitted value.
      // Prior partial rows of unadmitted chains are always replaced.
      db.prepare(
        "DELETE FROM chain_supply_history WHERE snapshot_date = ? AND (chain_id NOT IN (SELECT value FROM json_each(?))"
          + " OR (coverage_status = 'partial' AND chain_id NOT IN (SELECT value FROM json_each(?))))",
      ).bind(
        snapshotDate,
        JSON.stringify([...admittedChainIds, ...deferredChainIds]),
        JSON.stringify([...admittedChainIds]),
      ),
      ...prepareMultiRowInsertStatements(
        db,
        `INSERT OR REPLACE INTO chain_supply_history (${CHAIN_SUPPLY_HISTORY_COLUMNS})`,
        chainRows,
      ),
      // IGNORE keeps a surviving complete or legacy (NULL) row: no downgrade.
      ...prepareMultiRowInsertStatements(
        db,
        `INSERT OR IGNORE INTO chain_supply_history (${CHAIN_SUPPLY_HISTORY_COLUMNS})`,
        partialRows,
      ),
      prepareCacheUpsert(db, { key: SNAPSHOT_CHAIN_SUPPLY_LAST_WRITE_KEY, value: markerValue, updatedAt: nowSec }),
    ];
    await executeAtomicBatch(db, replacementStatements, { signal });
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) return abortedCronResult();
    recordCronFailure("snapshot-chain-supply", err, { metadata: { stage: "atomicDateReplacement" } });
    return createCronResult({
      status: "degraded",
      itemCount: 0,
      metadata: { reason: "db_write_failed", error: String(err).slice(0, 200) },
    });
  }

  logWorkerEventArgs("handler", "info", `[snapshot-chain-supply] Inserted ${chainRows.length} rows for ${formatIsoDate(snapshotDate)}`);
  return createCronResult({
    status: "ok",
    itemCount: chainRows.length,
    metadata: {
      quality,
      ...(deferredChainIds.length > 0 ? { reason: "chain_observations_partially_deferred" } : {}),
      ...(partialRows.length > 0 ? { partialChainIds: partialRows.map(([chainId]) => chainId).sort() } : {}),
      ...publicationGap,
      ...observationMetadata,
    },
  });
}
