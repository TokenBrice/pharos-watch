import { normalizeExitRouteCorrelationKey } from "@shared/types/exit-route-identity";
import {
  DexMeasuredExecutionProfileSchema,
  DexMeasuredExecutionTargetSchema,
  type DexMeasuredExecutionProfile,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import { CIRCUIT_SOURCE } from "@shared/lib/circuit-sources";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-operational-config";
import { readRecord } from "@shared/lib/type-guards";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { isMetaquoterProfile, validPricingIdentity } from "./registry";
import { getCache, setCacheIfNewer } from "../../lib/db-cache";
import { DEX_PROTOCOL_SOURCE_MIN_TVL_USD } from "../../lib/dex-cron-constants";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { sleepWithSignal, throwIfAborted } from "../../lib/abort";
import {
  D1_HEAVY_STATEMENT_IDLE_RATIO,
  D1_RESOURCE_WINDOW_MS,
  runWithOverloadRetry,
} from "../../lib/d1-overload-retry";
import { runCappedPruneFamily } from "../../lib/capped-delete";
import {
  MeasuredTargetReadLimitError,
  compareMeasuredKey,
  decodeTargetCohortRow,
  DEX_MEASURED_COHORT_FETCH_MAX_PARTS,
  DEX_MEASURED_COHORT_READ_PAGE_SIZE,
  DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES,
  fetchQuoteCohortPartBatch,
  packCohortPartsIntoByteBoundedBatches,
  packMeasuredCohortParts,
  streamTargetCohortRows,
  tryDecodeQuoteCohortRow,
  writeQuoteCohortRows,
  writeTargetCohortRows,
  type MeasuredCohortPartRef,
  type MeasuredCohortRow,
  type PersistedMeasuredQuoteCohortRecord,
} from "./cohort-store";
import {
  DEX_MEASURED_COHORT_STORAGE_FORMAT,
  DEX_MEASURED_QUOTE_SURFACE, DEX_MEASURED_TARGET_SURFACE, DEX_SHADOW_MEASURED_QUOTE_SURFACE,
  DEX_SHADOW_MEASURED_TARGET_SURFACE, hashMeasuredTargetIds, latestPublishedGeneration, markGenerationFailed,
  measuredGenerationId, parsePersistedJson, publishGenerationPointer, resolveMeasuredExecutionStorageFormat,
  type MeasuredQuoteGenerationDependency, type MeasuredExecutionStorageFormat, type SurfaceGenerationRow,
} from "./generation-store";
export { buildDexMeasuredQuoteGenerationId, buildDexShadowMeasuredQuoteGenerationId } from "./generation-store";
export { isOperationalDexMeasuredFailure, loadLatestPublishedDexMeasuredQuoteEvidence, materializeDexMeasuredQuoteProfile } from "./evidence-reader";
export type { LoadedDexMeasuredQuoteEvidence } from "../../lib/dex-market-primitives/measured-quote";

/**
 * Retain the complete scoring window plus one missed producer cycle. This must
 * stay strictly above `DEX_MEASURED_FRESHNESS_MAX_SEC` (three hours): a profile
 * that still reads fresh while its backing generation rows were already pruned
 * would fail closed on read instead of scoring.
 */
const GENERATION_RETENTION_SEC = 4 * 60 * 60;
/** Bound each prune pass so a retention shortening drains gradually instead of one oversized D1 delete in the cron tail. */
const GENERATION_PRUNE_MAX_PER_RUN = 16;
// Physical-row throughput must exceed the hundreds of quotes published each cycle.
const GENERATION_ROW_PRUNE_BATCH_LIMIT = 1_000;
const GENERATION_ROW_PRUNE_RUN_LIMIT = 2_000;

// Attribution must be captured while the exact leased child still owns its
// execution fence, including candidates interrupted before publication.
const SCHEDULED_PUBLISHER_INVOCATION_SQL = `
  SELECT CASE WHEN COUNT(*) = 1 THEN MAX(attempt.invocation_id) ELSE NULL END
    FROM scheduled_child_attempts attempt
    JOIN cron_leases lease ON lease.job = attempt.job AND lease.lease_owner = attempt.lease_owner
    JOIN cron_slot_executions slot ON slot.slot_key = attempt.execution_schedule_key
      AND slot.slot_started_at = attempt.execution_slot_started_at
      AND slot.execution_owner = attempt.execution_owner
      AND slot.execution_generation = attempt.execution_generation
      AND slot.invocation_id = attempt.execution_invocation_id
   WHERE attempt.schedule_key = ? AND attempt.job = ? AND attempt.producer_path = ?
     AND attempt.producer_kind = 'scheduled-job' AND attempt.terminal_token IS NULL
     AND slot.state = 'running'`;

export interface DexMeasuredQuoteOutcome {
  target: DexMeasuredExecutionTarget;
  status: "measured" | "failed";
  failureReason?: string;
  profile?: DexMeasuredExecutionProfile;
  /** Persisted only for failed outcomes; measured rows carry their evidence in the profile's quoteProof. */
  rawPayload?: unknown;
  observedThisRun?: boolean;
}

export const DEX_MEASURED_EMPTY_POOL_REPROBE_SEC = 2 * CRON_SCHEDULE_CADENCES.halfHourlyMeasuredExecution.intervalSec;
const EMPTY_POOL_QUARANTINE_LOOKBACK_GRACE_SEC = 120;

interface QuarantineGenerationRow {
  generation_id: string;
  expected_rows: number | null;
  published_rows: number | null;
  dependency_snapshot_json: string | null;
  validation_summary_json: string | null;
  persisted_rows: number;
}

function readValidationPositiveEmptyPoolCount(validationSummaryJson: string | null): number | null {
  if (validationSummaryJson == null) return null;
  try {
    const parsed = parsePersistedJson(validationSummaryJson, "empty-pool quarantine validation summary JSON");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const count = (parsed as Record<string, unknown>).positiveEmptyPoolCount;
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

function resolveCompleteQuarantineGenerationFormat(
  generation: QuarantineGenerationRow,
): MeasuredExecutionStorageFormat | null {
  try {
    const storageFormat = resolveMeasuredExecutionStorageFormat(
      generation,
      `empty-pool quarantine generation ${generation.generation_id}`,
    );
    if (
      generation.expected_rows === null ||
      generation.published_rows !== generation.expected_rows ||
      generation.persisted_rows !== generation.expected_rows
    ) {
      return null;
    }
    return storageFormat;
  } catch {
    return null;
  }
}

export interface PositiveEmptyPoolProof {
  adapterProfileId: string;
  targetId: string;
  emptyPoolObservation: {
    observedAtSec: number;
    sourceQuoteGenerationId: string;
    blockNumber: number;
    poolId: string;
    liquidity: string;
    sqrtPriceX96: string;
  };
  reprobeEligibleAtSec: number;
  reused: boolean;
}

/** Only successful decoded pool-state reads can suppress a target's RPCs. */
export function readPositiveEmptyPoolProof(value: unknown): PositiveEmptyPoolProof | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const observation = raw.emptyPoolObservation;
  if (!observation || typeof observation !== "object") return null;
  const proof = observation as Record<string, unknown>;
  if (typeof raw.adapterProfileId !== "string" || typeof raw.targetId !== "string"
    || typeof proof.observedAtSec !== "number" || !Number.isSafeInteger(proof.observedAtSec) || proof.observedAtSec <= 0
    || typeof proof.blockNumber !== "number" || !Number.isSafeInteger(proof.blockNumber) || proof.blockNumber < 0
    || typeof proof.sourceQuoteGenerationId !== "string" || !proof.sourceQuoteGenerationId
    || typeof proof.poolId !== "string" || !/^0x[0-9a-f]{64}$/i.test(proof.poolId)
    || typeof proof.liquidity !== "string" || !/^[0-9]{1,78}$/.test(proof.liquidity)
    || typeof proof.sqrtPriceX96 !== "string" || !/^[0-9]{1,78}$/.test(proof.sqrtPriceX96)
    || (BigInt(proof.liquidity) !== 0n && BigInt(proof.sqrtPriceX96) !== 0n)
    || raw.reprobeEligibleAtSec !== proof.observedAtSec + DEX_MEASURED_EMPTY_POOL_REPROBE_SEC
    || typeof raw.reused !== "boolean") return null;
  return value as PositiveEmptyPoolProof;
}

export async function loadPositiveEmptyPoolQuarantines(
  db: D1Database,
  lane: "active" | "shadow",
  targetIds: readonly string[],
  signal?: AbortSignal,
  stablecoinIdByTargetId?: ReadonlyMap<string, string>,
  nowSec?: number,
): Promise<Map<string, PositiveEmptyPoolProof>> {
  const unresolved = new Set(targetIds);
  const held = new Map<string, PositiveEmptyPoolProof>();
  if (unresolved.size === 0) return held;
  const surface = lane === "shadow" ? DEX_SHADOW_MEASURED_QUOTE_SURFACE : DEX_MEASURED_QUOTE_SURFACE;
  const publishedAtCutoff = nowSec === undefined
    ? null
    : Math.max(0, nowSec - DEX_MEASURED_EMPTY_POOL_REPROBE_SEC - EMPTY_POOL_QUARANTINE_LOOKBACK_GRACE_SEC);
  const publishedAtFilterSql = publishedAtCutoff === null ? "" : " AND g.published_at >= ?";
  const generationsResult = await runWithOverloadRetry(
    () =>
      db
        .prepare(
          `SELECT g.generation_id,
                  g.expected_rows,
                  g.published_rows,
                  g.dependency_snapshot_json,
                  g.validation_summary_json,
                  CASE
                    WHEN g.validation_summary_json IS NOT NULL
                      AND json_valid(g.validation_summary_json)
                      AND json_extract(g.validation_summary_json, '$.storageFormat') = 'cohort-json'
                    THEN (
                      SELECT COALESCE(SUM(qc.record_count), 0)
                      FROM dex_measured_execution_quote_cohorts qc
                      WHERE qc.generation_id = g.generation_id
                    )
                    ELSE -1
                  END AS persisted_rows
           FROM surface_publication_generations g
           WHERE g.surface = ? AND g.state IN ('published', 'superseded')${publishedAtFilterSql}
           ORDER BY g.published_at DESC, g.started_at DESC, g.generation_id DESC`,
        )
        .bind(...(publishedAtCutoff === null ? [surface] : [surface, publishedAtCutoff]))
        .all<QuarantineGenerationRow>(),
    3,
    signal,
    { waitOutResourceWindow: true },
  );
  const resolveOutcome = (
    targetId: string,
    status: string,
    failureReason: string | null,
    rawPayload: unknown,
  ) => {
    if (!unresolved.has(targetId)) return;
    unresolved.delete(targetId);
    if (status !== "failed" || failureReason !== "pool-uninitialized-or-empty" || rawPayload == null) return;
    const proof = readPositiveEmptyPoolProof(rawPayload);
    if (proof && proof.targetId === targetId) held.set(targetId, proof);
  };
  const dropUnreadableCoinTargets = (stablecoinId: string): boolean => {
    if (!stablecoinIdByTargetId) {
      unresolved.clear();
      return true;
    }
    for (const targetId of [...unresolved]) {
      if (stablecoinIdByTargetId.get(targetId) === stablecoinId) unresolved.delete(targetId);
    }
    return false;
  };
  const generations = generationsResult.results ?? [];
  const hasPossibleProofFrom = (startIndex: number): boolean => {
    for (let index = startIndex; index < generations.length; index++) {
      const candidate = generations[index]!;
      if (resolveCompleteQuarantineGenerationFormat(candidate) === null) return false;
      if (readValidationPositiveEmptyPoolCount(candidate.validation_summary_json) !== 0) {
        return true;
      }
    }
    return false;
  };
  const cohortPageSize = Math.min(8, DEX_MEASURED_COHORT_READ_PAGE_SIZE);
  for (let generationIndex = 0; generationIndex < generations.length; generationIndex++) {
    const generation = generations[generationIndex]!;
    if (unresolved.size === 0) break;
    // R2 fail-closed: an unreadable, missing-part, or truncated generation must
    // neither accept partial proofs nor revive an older empty-pool quarantine.
    const storageFormat = resolveCompleteQuarantineGenerationFormat(generation);
    if (storageFormat === null) break;
    // Integrity-verified fast-path: if neither this generation nor any reachable
    // older generation in the lookback recorded a positive empty-pool failure,
    // skip reading cohort/quote payloads completely.
    if (!hasPossibleProofFrom(generationIndex)) break;
    let remainingCoinsJson: string | null = null;
    if (stablecoinIdByTargetId) {
      const coinSet = new Set<string>();
      let allMapped = true;
      for (const targetId of unresolved) {
        const coinId = stablecoinIdByTargetId.get(targetId);
        if (!coinId) {
          allMapped = false;
          break;
        }
        coinSet.add(coinId);
      }
      if (allMapped) {
        remainingCoinsJson = JSON.stringify([...coinSet].sort(compareMeasuredKey));
      }
    }
    const metaResult = await runWithOverloadRetry(
      () =>
        (remainingCoinsJson !== null
          ? db
              .prepare(
                `SELECT stablecoin_id, part, payload_bytes
                 FROM dex_measured_execution_quote_cohorts
                 WHERE generation_id = ?
                   AND stablecoin_id IN (SELECT value FROM json_each(?))
                 ORDER BY stablecoin_id ASC, part ASC`,
              )
              .bind(generation.generation_id, remainingCoinsJson)
          : db
              .prepare(
                `SELECT stablecoin_id, part, payload_bytes
                 FROM dex_measured_execution_quote_cohorts
                 WHERE generation_id = ?
                 ORDER BY stablecoin_id ASC, part ASC`,
              )
              .bind(generation.generation_id)
        ).all<{ stablecoin_id: string; part: number; payload_bytes: number }>(),
      3,
      signal,
      { waitOutResourceWindow: true },
    );
    const metaRows = metaResult.results ?? [];
    const expectedPartCountByCoin = new Map<string, number>();
    const gappedCoins = new Set<string>();
    const partsByCoin = new Map<string, MeasuredCohortPartRef[]>();
    for (const row of metaRows) {
      if (gappedCoins.has(row.stablecoin_id)) continue;
      const expectedPart = expectedPartCountByCoin.get(row.stablecoin_id) ?? 0;
      if (row.part !== expectedPart) {
        gappedCoins.add(row.stablecoin_id);
        partsByCoin.delete(row.stablecoin_id);
        expectedPartCountByCoin.delete(row.stablecoin_id);
        continue;
      }
      expectedPartCountByCoin.set(row.stablecoin_id, expectedPart + 1);
      const list = partsByCoin.get(row.stablecoin_id);
      const partRef: MeasuredCohortPartRef = {
        generationId: generation.generation_id,
        stablecoinId: row.stablecoin_id,
        part: row.part,
        payloadBytes: row.payload_bytes,
      };
      if (list) list.push(partRef);
      else partsByCoin.set(row.stablecoin_id, [partRef]);
    }
    let stopAll = false;
    for (const coinId of gappedCoins) {
      stopAll = dropUnreadableCoinTargets(coinId);
      if (stopAll) break;
    }
    if (stopAll) break;
    if (unresolved.size === 0) break;

    const partsToFetch: MeasuredCohortPartRef[] = [];
    for (const coinId of [...partsByCoin.keys()].sort(compareMeasuredKey)) {
      partsToFetch.push(...(partsByCoin.get(coinId) ?? []));
    }
    const partBatches = packCohortPartsIntoByteBoundedBatches(partsToFetch, cohortPageSize);
    const seenPartsByCoin = new Map<string, number>();
    const corruptCoins = new Set<string>();
    const stagedRecordsByCoin = new Map<string, PersistedMeasuredQuoteCohortRecord[]>();
    for (let batchIndex = 0; batchIndex < partBatches.length; batchIndex++) {
      const partBatch = partBatches[batchIndex]!;
      if (unresolved.size === 0) break;
      const batchStartedAtMs = Date.now();
      const page: Array<MeasuredCohortRow | undefined> = await fetchQuoteCohortPartBatch(
        db,
        partBatch,
        signal,
        { waitOutResourceWindow: true },
      );
      const batchElapsedMs = Math.max(0, Date.now() - batchStartedAtMs);
      const returnedKeys = new Set(
        page.filter((row): row is MeasuredCohortRow => row != null).map((row) => `${row.stablecoin_id}\0${row.part}`),
      );
      for (const req of partBatch) {
        if (!returnedKeys.has(`${req.stablecoinId}\0${req.part}`) && !corruptCoins.has(req.stablecoinId)) {
          corruptCoins.add(req.stablecoinId);
          stagedRecordsByCoin.delete(req.stablecoinId);
          stopAll = dropUnreadableCoinTargets(req.stablecoinId);
          if (stopAll) break;
        }
      }
      if (stopAll) break;
      for (let index = 0; index < page.length; index++) {
        const row = page[index];
        page[index] = undefined;
        if (!row || corruptCoins.has(row.stablecoin_id)) continue;
        const expectedPart = seenPartsByCoin.get(row.stablecoin_id) ?? 0;
        const records = row.part === expectedPart ? tryDecodeQuoteCohortRow(row) : null;
        if (!records) {
          corruptCoins.add(row.stablecoin_id);
          stagedRecordsByCoin.delete(row.stablecoin_id);
          stopAll = dropUnreadableCoinTargets(row.stablecoin_id);
          if (stopAll) break;
          continue;
        }
        const nextSeen = expectedPart + 1;
        seenPartsByCoin.set(row.stablecoin_id, nextSeen);
        const staged = stagedRecordsByCoin.get(row.stablecoin_id);
        if (staged) staged.push(...records);
        else stagedRecordsByCoin.set(row.stablecoin_id, [...records]);
        if (nextSeen === expectedPartCountByCoin.get(row.stablecoin_id)) {
          const allCoinRecords = stagedRecordsByCoin.get(row.stablecoin_id) ?? [];
          stagedRecordsByCoin.delete(row.stablecoin_id);
          for (const record of allCoinRecords) {
            resolveOutcome(record.targetId, record.status, record.failureReason, record.rawPayload);
          }
        }
      }
      page.length = 0;
      if (stopAll) break;
      if (batchIndex + 1 < partBatches.length && unresolved.size > 0 && batchElapsedMs > 0) {
        await sleepWithSignal(
          Math.min(D1_RESOURCE_WINDOW_MS, batchElapsedMs * D1_HEAVY_STATEMENT_IDLE_RATIO),
          signal,
        );
      }
    }
    if (stopAll) break;
  }
  return held;
}

export interface PublishedDexMeasuredTargets {
  generationId: string;
  targets: DexMeasuredExecutionTarget[];
  publishedAt: number;
}
export async function publishDexMeasuredTargetInventory(input: {
  db: D1Database;
  targets: readonly DexMeasuredExecutionTarget[];
  capturedAt: number;
  signal?: AbortSignal;
}): Promise<{ generationId: string; rowCount: number }> {
  return publishEvmMeasuredTargetInventory(DEX_PERSISTENCE, input);
}

export async function loadLatestPublishedDexMeasuredTargets(
  db: D1Database,
  signal?: AbortSignal,
): Promise<PublishedDexMeasuredTargets | null> {
  return loadLatestPublishedEvmMeasuredTargets(DEX_PERSISTENCE, db, signal);
}

/** Discovery only. Prices come from a fresh probe, never the persisted marks or quote history. */
export function loadActivePriceTargets(
  db: D1Database,
  stablecoinIds: ReadonlySet<string>,
  quoteAssetIds: ReadonlySet<string>,
  nowSec: number,
  signal: AbortSignal,
): Promise<PublishedDexMeasuredTargets | null> {
  return loadLatestPublishedEvmMeasuredTargets(DEX_PERSISTENCE, db, signal, { stablecoinIds, quoteAssetIds, nowSec });
}

export const PRICING_CATALOG_TTL_SEC = 24 * 3600;
const PRICING_CATALOG_MAX_BYTES = 3 * DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES;
const SLIPSTREAM_CACHE_PREFIX = "price:slipstream-targets:v1:";
const PRICING_ONLY_CATALOG_CACHE_KEY = "dex-measured-pricing-only-catalog:v1";
const PRICING_QUOTE_ASSET_IDS: ReadonlySet<string> = new Set(["usdc-circle", "usdt-tether"]);
type CatalogEntry = { target: DexMeasuredExecutionTarget; generationId: string };
interface PricingCatalog {
  key: string;
  label: string;
  admits(target: DexMeasuredExecutionTarget, generationId: string): boolean;
}

function catalogKey(target: DexMeasuredExecutionTarget) {
  return [target.chain, target.poolId, target.adapterProfileId].join("|");
}

function freshDescriptor(target: DexMeasuredExecutionTarget, nowSec: number) {
  return !target.carriedFromSnapshot && target.capturedAt <= nowSec && nowSec - target.capturedAt <= PRICING_CATALOG_TTL_SEC;
}

function slipstream(target: DexMeasuredExecutionTarget) {
  return target.adapterProfileId === "aerodrome-slipstream-quoter-v2" || isMetaquoterProfile(target.adapterProfileId);
}

const slipstreamCatalog = (lane: EvmMeasuredPersistenceLane): PricingCatalog => ({
  key: SLIPSTREAM_CACHE_PREFIX + lane.activation,
  label: "Slipstream",
  admits: (target, generationId) => slipstream(target) && generationId.startsWith(lane.targetGenerationPrefix + "-"),
});

// Coins without a trusted USD price have no scored target (#2875). Their
// descriptors live only here and only locate pools for live price probes.
const PRICING_ONLY_CATALOG: PricingCatalog = {
  key: PRICING_ONLY_CATALOG_CACHE_KEY,
  label: "Pricing-only",
  admits: ({ adapterProfileId, stablecoinId, tokenIn, tokenOut, retainedTvlUsd }, generationId) =>
    !isMetaquoterProfile(adapterProfileId) && generationId.length > 0 &&
    tokenIn.trackedAssetId === stablecoinId && !tokenIn.marketMark && tokenOut.trackedAssetId !== stablecoinId &&
    PRICING_QUOTE_ASSET_IDS.has(tokenOut.trackedAssetId ?? "") && retainedTvlUsd >= DEX_PROTOCOL_SOURCE_MIN_TVL_USD,
};

async function readPricingCatalog(db: D1Database, catalog: PricingCatalog, nowSec: number, signal?: AbortSignal) {
  const entries = new Map<string, CatalogEntry>();
  const row = await getCache(db, catalog.key, signal);
  if (!row || row.updatedAt > nowSec || nowSec - row.updatedAt > PRICING_CATALOG_TTL_SEC) return entries;
  if (new TextEncoder().encode(row.value).length > PRICING_CATALOG_MAX_BYTES) {
    throw new MeasuredTargetReadLimitError(`${catalog.label} catalog exceeds its byte budget`);
  }
  const raw = parsePersistedJson(row.value, `${catalog.label} catalog`);
  if (!Array.isArray(raw)) throw new Error(`Invalid ${catalog.label} catalog`);
  for (const item of raw) {
    const record = readRecord(item);
    const target = DexMeasuredExecutionTargetSchema.safeParse(record?.target).data;
    const generationId = record?.generationId;
    if (target && freshDescriptor(target, nowSec) && typeof generationId === "string" && catalog.admits(target, generationId)) {
      entries.set(catalogKey(target), { target, generationId });
    }
  }
  return entries;
}

function pricingDirectionKey(stablecoinId: string, poolId: string): string {
  return `${stablecoinId.trim().toLowerCase()}|${normalizeExitRouteCorrelationKey(poolId)}`;
}

// The hourly cursor rotates immutable pool identities. Retain descriptors only
// after publication, on their original clocks, outside the scoring inventory.
async function rememberCatalogTargets(
  db: D1Database, catalog: PricingCatalog, generationId: string,
  targets: readonly DexMeasuredExecutionTarget[], capturedAt: number, signal?: AbortSignal,
  evictedKeys?: readonly string[],
) {
  // A carried inventory row neither supersedes nor renews the original descriptor.
  const observed = targets.filter(target => freshDescriptor(target, capturedAt) && catalog.admits(target, generationId));
  const evicted = new Set((evictedKeys ?? []).filter((key) => typeof key === "string" && key.length > 0));
  if (!observed.length && evicted.size === 0) return;
  try {
    const entries = await readPricingCatalog(db, catalog, capturedAt, signal);
    let evictedAny = false;
    if (evicted.size > 0) {
      for (const [key, entry] of entries) {
        if (evicted.has(pricingDirectionKey(entry.target.stablecoinId, entry.target.poolId))) {
          entries.delete(key);
          evictedAny = true;
        }
      }
    }
    for (const target of observed) {
      entries.set(catalogKey(target), { target, generationId });
    }
    if (!observed.length && !evictedAny) return;
    const value = JSON.stringify([...entries.values()]);
    if (new TextEncoder().encode(value).length > PRICING_CATALOG_MAX_BYTES) {
      throw new MeasuredTargetReadLimitError(`${catalog.label} catalog exceeds its byte budget`);
    }
    await setCacheIfNewer(db, catalog.key, value, capturedAt, signal);
  } catch (error) {
    throwIfAborted(signal);
    logWorkerEventArgs("handler", "warn", `[pricing] ${catalog.label} catalog unavailable`, error);
  }
}

/** Retain pricing-only descriptors once their liquidity generation is staged. Malformed rows are dropped alone. */
export async function rememberPricingProbeTargets(
  db: D1Database, generationId: string, targets: readonly DexMeasuredExecutionTarget[], capturedAt: number,
  signal?: AbortSignal, evictedKeys?: readonly string[],
): Promise<void> {
  const valid = targets.flatMap(target => DexMeasuredExecutionTargetSchema.safeParse(target).data ?? []);
  await rememberCatalogTargets(db, PRICING_ONLY_CATALOG, generationId, valid, capturedAt, signal, evictedKeys);
}

const AERO_PRICING_CATALOG_KEY = "dex-measured-aero-pricing-catalog:v1";

function validPricingGeneration(id: unknown, acceptedAt: number): id is string {
  const match = typeof id === "string" && /^dex-liquidity-([1-9]\d*)$/.exec(id);
  return !!match && Number(match[1]) <= acceptedAt;
}

// Read the manifest and cache in the same snapshot. A missed cache write
// after cutover must not resurrect a withdrawn pool, even on later carry.
async function readAeroPricingCatalog(db: D1Database, nowSec: number, signal?: AbortSignal) {
  const entries: CatalogEntry[] = [];
  let invalid = 0, expired = 0;
  const outcome = <T extends string>(status: T) => ({ status, entries, invalid, expired });
  try {
    throwIfAborted(signal);
    const row = await runWithOverloadRetry(() => db.prepare(
      `SELECT value, updated_at,
         (SELECT generation_id FROM dex_liquidity_publication_generations
          WHERE state = 'published' ORDER BY published_at DESC, started_at DESC LIMIT 1) AS published
       FROM cache WHERE key = ?`,
    ).bind(AERO_PRICING_CATALOG_KEY).first<{ value: string; updated_at: number; published: string | null }>(), 3, signal);
    throwIfAborted(signal);
    if (!row) return outcome("missing-generation");
    if (new TextEncoder().encode(row.value).length > PRICING_CATALOG_MAX_BYTES) return outcome("inventory-limit");
    const data = readRecord(parsePersistedJson(row.value, "pricing catalog"));
    if (!data || data.generationId !== `dex-liquidity-${row.updated_at}` || !Array.isArray(data.targets)) {
      return outcome("read-error");
    }
    if (row.published == null) return outcome("missing-generation");
    if (data.generationId !== row.published) return outcome("stale-generation");
    if (row.updated_at > nowSec || nowSec - row.updated_at > PRICING_CATALOG_TTL_SEC) return outcome("expired");
    for (const raw of data.targets) {
      const entry = readRecord(raw);
      const target = DexMeasuredExecutionTargetSchema.safeParse(entry?.target).data;
      const generationId = entry?.generationId;
      if (!target || !validPricingIdentity(target) || !validPricingGeneration(generationId, row.updated_at)) {
        invalid++;
      } else if (!freshDescriptor(target, nowSec)) {
        expired++;
      } else {
        entries.push({ target, generationId });
      }
    }
    return outcome(invalid ? "invalid-descriptor" : "ok");
  } catch {
    throwIfAborted(signal);
    entries.length = 0;
    return outcome("read-error");
  }
}

// Snapshot only affected chains while the prior DEX generation is still live.
export async function loadAeroPricingCarry(
  db: D1Database, failures: readonly string[], nowSec: number, signal?: AbortSignal,
) {
  const source = CIRCUIT_SOURCE.AERO_SLIPSTREAM_API;
  const whole = failures.includes(source);
  const chains = new Set(failures.filter(key => key.startsWith(source + ":")).map(key => key.slice(source.length + 1)));
  if (!whole && !chains.size) return null;
  const prior = await readAeroPricingCatalog(db, nowSec, signal);
  return {
    entries: prior.entries.filter(entry => whole || chains.has(entry.target.chain)),
    status: whole ? "source-unavailable" : "partial", priorStatus: prior.status,
  } as const;
}

export async function rememberAeroPricingProbeTargets(
  db: D1Database, generationId: string, targets: DexMeasuredExecutionTarget[], capturedAt: number, signal?: AbortSignal,
  carry?: Awaited<ReturnType<typeof loadAeroPricingCarry>>, observedPoolIds?: readonly string[], carryDisabled = false,
) {
  try {
    const admitted = targets.filter(validPricingIdentity).map(target => ({ target, generationId }));
    const seen = new Set(admitted.map(entry => catalogKey(entry.target)));
    const observed = new Set(observedPoolIds ?? []);
    const carried = carryDisabled ? [] : (carry?.entries ?? []).filter(entry =>
      !seen.has(catalogKey(entry.target)) && !observed.has(entry.target.poolId),
    );
    const value = JSON.stringify({ generationId, targets: [...admitted, ...carried] });
    if (new TextEncoder().encode(value).length > PRICING_CATALOG_MAX_BYTES) return "inventory-limit";
    const result = await setCacheIfNewer(db, AERO_PRICING_CATALOG_KEY, value, capturedAt, signal);
    if (!result.written) return "superseded";
    if (carryDisabled) return "carry-disabled";
    return carry?.status ?? (admitted.length === targets.length ? "ok" : "invalid-descriptor");
  } catch {
    throwIfAborted(signal);
    return "write-error";
  }
}

export async function loadPricingProbeTargets(
  db: D1Database, nowSec: number, signal?: AbortSignal,
  stablecoinIds: ReadonlySet<string> = new Set(WORKER_ACTIVE_META_BY_ID.keys()),
) {
  const entries = new Map<string, CatalogEntry>();
  const generations: Partial<Record<EvmMeasuredPersistenceLane["activation"], string>> = {};
  let expired = 0;
  type LaneStatus = "ok" | "missing-generation" | "expired" | "inventory-limit" | "read-error";
  const loadLane = async (lane: EvmMeasuredPersistenceLane): Promise<LaneStatus> => {
    let inventory;
    try {
      const generation = await latestPublishedGeneration(db, lane.targetSurface, signal);
      if (!generation) return "missing-generation";
      inventory = await readPublishedEvmMeasuredTargets(lane, db, generation, signal, {
        stablecoinIds, quoteAssetIds: PRICING_QUOTE_ASSET_IDS, nowSec, pricingCatalog: true,
      });
      if (!inventory) return "expired";
    } catch (error) {
      throwIfAborted(signal);
      return error instanceof MeasuredTargetReadLimitError ? "inventory-limit" : "read-error";
    }
    generations[lane.activation] = inventory.generationId;
    let rotated;
    try {
      rotated = await readPricingCatalog(db, slipstreamCatalog(lane), nowSec, signal);
    } catch (error) {
      throwIfAborted(signal);
      logWorkerEventArgs("handler", "warn", `[pricing] ${lane.activation} Slipstream catalog unavailable`, error);
    }
    for (const target of inventory.targets) {
      const key = catalogKey(target);
      if (!freshDescriptor(target, nowSec)) {
        if (!target.carriedFromSnapshot || !rotated?.has(key)) expired++;
        continue;
      }
      rotated?.delete(key);
      if (!entries.has(key)) entries.set(key, { target, generationId: inventory.generationId });
    }
    for (const [key, row] of rotated ?? []) {
      if (!entries.has(key) && (stablecoinIds.has(row.target.stablecoinId) ||
          stablecoinIds.has(row.target.tokenOut.trackedAssetId ?? ""))) entries.set(key, row);
    }
    return "ok";
  };
  // Serial reads keep active precedence for duplicate pools and bound D1 pressure.
  const lanes = { active: await loadLane(DEX_PERSISTENCE), shadow: await loadLane(DEX_SHADOW_PERSISTENCE) };
  let pricingOnly: "ok" | "read-error" | "inventory-limit" = "ok";
  try {
    // Scored descriptors always win; these stay usable when neither lane has one.
    for (const [key, row] of await readPricingCatalog(db, PRICING_ONLY_CATALOG, nowSec, signal)) {
      if (entries.has(key) || !stablecoinIds.has(row.target.stablecoinId)) continue;
      entries.set(key, row);
    }
  } catch (error) {
    throwIfAborted(signal);
    pricingOnly = error instanceof MeasuredTargetReadLimitError ? "inventory-limit" : "read-error";
    logWorkerEventArgs("handler", "warn", "[pricing] Pricing-only catalog unavailable", error);
  }
  // Legacy shadow or pricing-only captures without a verified factory cannot establish Aero identity.
  for (const [key, { target }] of entries) {
    if (isMetaquoterProfile(target.adapterProfileId) && !validPricingIdentity(target)) entries.delete(key);
  }
  const catalog = await readAeroPricingCatalog(db, nowSec, signal);
  for (const entry of catalog.entries) {
    const { target } = entry;
    if (stablecoinIds.has(target.stablecoinId) ||
        ((target.stablecoinId === "usdc-circle" || target.stablecoinId === "usdt-tether") &&
          stablecoinIds.has(target.tokenOut.trackedAssetId!))) {
      entries.set(catalogKey(target), entry);
    }
  }
  const laneFailures = Object.entries(lanes).flatMap(([lane, status]) =>
    status === "read-error" || status === "inventory-limit" ? [`measured-${lane}-${status}`] : []);
  const outcomes = [...Object.values(lanes), catalog.status, pricingOnly];
  const failure = (["read-error", "inventory-limit"] as const).find(value => outcomes.includes(value));
  const status = entries.size ? (laneFailures.length || failure ? "partial" : "ok")
    : failure ?? (Object.values(lanes).includes("ok") ? "ok" : "missing-generation");
  const rows = [...entries.values()];
  return {
    targets: rows.map(row => row.target),
    generationByTargetId: new Map(rows.map(row => [row.target.targetId, row.generationId])),
    telemetry: { status, lanes, laneFailures, aeroPricing: catalog.status, pricingOnly, generations,
      invalid: catalog.invalid, expired: expired + catalog.expired } as const,
  };
}

export async function publishDexShadowMeasuredTargetInventory(input: {
  db: D1Database;
  targets: readonly DexMeasuredExecutionTarget[];
  capturedAt: number;
  signal?: AbortSignal;
}): Promise<{ generationId: string; rowCount: number }> {
  return publishEvmMeasuredTargetInventory(DEX_SHADOW_PERSISTENCE, input);
}

export async function loadLatestPublishedDexShadowMeasuredTargets(
  db: D1Database,
  signal?: AbortSignal,
): Promise<PublishedDexMeasuredTargets | null> {
  return loadLatestPublishedEvmMeasuredTargets(DEX_SHADOW_PERSISTENCE, db, signal);
}

export type DexActiveMeasuredExecutionScheduleKey =
  | "halfHourlyMeasuredExecution"
  | "halfHourlyMeasuredExecutionSupplemental";

export async function publishDexMeasuredQuoteGeneration(input: {
  db: D1Database;
  targetGeneration: PublishedDexMeasuredTargets;
  outcomes: readonly DexMeasuredQuoteOutcome[];
  quotedAt: number;
  generationId?: string;
  producerScheduleKey?: DexActiveMeasuredExecutionScheduleKey;
  signal?: AbortSignal;
}): Promise<{ generationId: string; measuredCount: number; failedCount: number }> {
  return publishEvmMeasuredQuoteGeneration(
    input.producerScheduleKey === "halfHourlyMeasuredExecutionSupplemental"
      ? DEX_SUPPLEMENTAL_PERSISTENCE : DEX_PERSISTENCE,
    input,
  );
}

export async function publishDexShadowMeasuredQuoteGeneration(input: {
  db: D1Database;
  targetGeneration: PublishedDexMeasuredTargets;
  outcomes: readonly DexMeasuredQuoteOutcome[];
  quotedAt: number;
  generationId?: string;
  signal?: AbortSignal;
}): Promise<{ generationId: string; measuredCount: number; failedCount: number }> {
  return publishEvmMeasuredQuoteGeneration(DEX_SHADOW_PERSISTENCE, input);
}

interface EvmMeasuredPersistenceLane {
  label: string;
  activation: "active" | "shadow" | "target-ratified";
  targetSurface: string;
  quoteSurface: string;
  targetGenerationPrefix: string;
  quoteGenerationPrefix: string;
  targetProducer: { scheduleKey: string; job: string; path: string };
  quoteProducer: { scheduleKey: string; job: string; path: string };
}

const DEX_PERSISTENCE: EvmMeasuredPersistenceLane = {
  label: "DEX",
  activation: "active",
  targetSurface: DEX_MEASURED_TARGET_SURFACE,
  quoteSurface: DEX_MEASURED_QUOTE_SURFACE,
  targetGenerationPrefix: "dex-measured-targets",
  quoteGenerationPrefix: "dex-measured-quotes",
  targetProducer: { scheduleKey: "halfHourlyChartsOffset", job: "sync-dex-liquidity", path: "halfHourlyChartsOffset" },
  quoteProducer: { scheduleKey: "halfHourlyMeasuredExecution", job: "sync-cl-exit-depth", path: "halfHourlyMeasuredExecution" },
};

const DEX_SUPPLEMENTAL_PERSISTENCE: EvmMeasuredPersistenceLane = {
  ...DEX_PERSISTENCE,
  quoteProducer: {
    scheduleKey: "halfHourlyMeasuredExecutionSupplemental",
    job: "sync-cl-exit-depth",
    path: "halfHourlyMeasuredExecutionSupplemental",
  },
};

const DEX_SHADOW_PERSISTENCE: EvmMeasuredPersistenceLane = {
  label: "DEX shadow",
  activation: "shadow",
  targetSurface: DEX_SHADOW_MEASURED_TARGET_SURFACE,
  quoteSurface: DEX_SHADOW_MEASURED_QUOTE_SURFACE,
  targetGenerationPrefix: "dex-shadow-measured-targets",
  quoteGenerationPrefix: "dex-shadow-measured-quotes",
  targetProducer: { scheduleKey: "halfHourlyChartsOffset", job: "sync-dex-liquidity", path: "halfHourlyChartsOffset" },
  quoteProducer: { scheduleKey: "daily0810Utc", job: "sync-cl-exit-depth", path: "daily0810Utc" },
};

/** Keep the candidate, its readback and its publication on the same generation fence. */
function createSurfaceGenerationStore(generation: {
  db: D1Database;
  surface: string;
  generationId: string;
  previousGenerationId: string | null;
  nowSec: number;
  rowCount: number;
  signal?: AbortSignal;
}) {
  const { db, surface, generationId, previousGenerationId, nowSec, rowCount, signal } = generation;
  return {
    stage(producer: EvmMeasuredPersistenceLane["targetProducer"], dependency?: MeasuredQuoteGenerationDependency) {
      const identity = [producer.scheduleKey, producer.job, producer.path];
      return runWithOverloadRetry(() => db.prepare(
        `INSERT INTO surface_publication_generations
           (surface, generation_id, started_at, state, expected_rows, previous_generation_id,
            dependency_snapshot_json, producer_schedule_key, producer_job, producer_path, producer_kind, invocation_id)
         VALUES (?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, 'scheduled-job', (${SCHEDULED_PUBLISHER_INVOCATION_SQL}))`,
      ).bind(
        surface, generationId, nowSec, rowCount, previousGenerationId, dependency ? JSON.stringify(dependency) : null,
        ...identity, ...identity,
      ).run(), 3, signal);
    },
    publish(validationSummary: unknown) {
      return publishGenerationPointer({ ...generation, validationSummary });
    },
    markFailed(error: unknown) {
      return markGenerationFailed(db, surface, generationId, String(error));
    },
  };
}

async function publishEvmMeasuredTargetInventory(
  config: EvmMeasuredPersistenceLane,
  input: {
    db: D1Database;
    targets: readonly DexMeasuredExecutionTarget[];
    capturedAt: number;
    signal?: AbortSignal;
  },
): Promise<{ generationId: string; rowCount: number }> {
  const targets = input.targets.map((target) => DexMeasuredExecutionTargetSchema.parse(target));
  if (targets.length === 0) {
    throw new Error(`Refusing to publish an empty ${config.label} measured target generation`);
  }
  if (new Set(targets.map((target) => target.targetId)).size !== targets.length) {
    throw new Error(`${config.label} measured target inventory contains duplicate target ids`);
  }
  const cohortParts = packMeasuredCohortParts(targets, {
    getStablecoinId: (target) => target.stablecoinId,
    getTargetId: (target) => target.targetId,
    label: `${config.label} measured target`,
  });
  const previous = await latestPublishedGeneration(input.db, config.targetSurface, input.signal);
  const id = measuredGenerationId(config.targetGenerationPrefix, input.capturedAt);
  const store = createSurfaceGenerationStore({
    db: input.db,
    surface: config.targetSurface,
    generationId: id,
    previousGenerationId: previous?.generation_id ?? null,
    nowSec: input.capturedAt,
    rowCount: targets.length,
    signal: input.signal,
  });
  try {
    await store.stage(config.targetProducer);
    await writeTargetCohortRows(input.db, id, cohortParts, input.capturedAt, input.signal);
    // Idempotent readback: a transient D1 overload after the rows landed must
    // not fail an otherwise complete publication.
    const count = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            "SELECT COALESCE(SUM(record_count), 0) AS count FROM dex_measured_execution_target_cohorts WHERE generation_id = ?",
          )
          .bind(id)
          .first<{ count: number }>(),
      3,
      input.signal,
    );
    if (Number(count?.count ?? -1) !== targets.length) {
      throw new Error(
        `${config.label} measured target generation row mismatch: expected=${targets.length} actual=${count?.count ?? -1}`,
      );
    }
    await store.publish({
      exactTargetCount: targets.length,
      activation: config.activation,
      storageFormat: DEX_MEASURED_COHORT_STORAGE_FORMAT,
    });
  } catch (error) {
    await store.markFailed(error);
    throw error;
  }
  await rememberCatalogTargets(input.db, slipstreamCatalog(config), id, targets, input.capturedAt, input.signal);
  return { generationId: id, rowCount: targets.length };
}

interface PriceTargetFilter {
  stablecoinIds: ReadonlySet<string>;
  quoteAssetIds: ReadonlySet<string>;
  nowSec: number;
  pricingCatalog?: boolean;
}

async function loadLatestPublishedEvmMeasuredTargets(
  config: EvmMeasuredPersistenceLane,
  db: D1Database,
  signal?: AbortSignal,
  price?: PriceTargetFilter,
): Promise<PublishedDexMeasuredTargets | null> {
  const generation = await latestPublishedGeneration(db, config.targetSurface, signal);
  return generation ? readPublishedEvmMeasuredTargets(config, db, generation, signal, price) : null;
}

async function readPublishedEvmMeasuredTargets(
  config: EvmMeasuredPersistenceLane,
  db: D1Database,
  generation: SurfaceGenerationRow,
  signal?: AbortSignal,
  price?: PriceTargetFilter,
): Promise<PublishedDexMeasuredTargets | null> {
  resolveMeasuredExecutionStorageFormat(
    generation,
    `${config.label} measured target generation ${generation.generation_id}`,
  );
  let subset;
  if (price) {
    const { expected_rows: count, published_at: at, validation_summary_json: summary } = generation;
    const manifest = summary && readRecord(parsePersistedJson(summary, "active price target manifest"));
    if (!manifest || manifest.activation !== config.activation || !generation.generation_id.trim() ||
        count == null || !Number.isSafeInteger(count) || count <= 0 ||
        count !== generation.published_rows || count !== manifest.exactTargetCount ||
        at == null || !Number.isSafeInteger(at) || at < generation.started_at || at > price.nowSec) {
      throw new Error("Invalid active price target publication");
    }
    if (price.pricingCatalog ? price.nowSec - at > PRICING_CATALOG_TTL_SEC : price.nowSec - at >= DEX_FRESHNESS_SEC) return null;
    // One bounded allowance for the candidate group and one for each of
    // the two quote assets. The transport still batches at 384 KiB.
    subset = {
      stablecoinIds: new Set([...price.stablecoinIds, ...price.quoteAssetIds]),
      expectedCount: count, maxBytes: (price.pricingCatalog ? 8 : 3) * DEX_MEASURED_HISTORY_COHORT_BATCH_MAX_BYTES,
    };
  }
  const targets: DexMeasuredExecutionTarget[] = [];
  const seenTargetIds = new Set<string>();
  await streamTargetCohortRows({
    db,
    generationId: generation.generation_id,
    label: `${config.label} measured`,
    subset,
    // Pricing shares ten seconds with the RPC probes. Pack small cohorts up
    // to the existing tuple limit, still bounded by 384 KiB and paced by D1.
    pageSize: price?.pricingCatalog ? DEX_MEASURED_COHORT_FETCH_MAX_PARTS : undefined,
    signal,
    onRow: (row) => {
      for (const target of decodeTargetCohortRow(row, `${config.label} measured`)) {
        if (seenTargetIds.has(target.targetId)) {
          throw new Error(
            `Published ${config.label} measured target generation ${generation.generation_id} contains duplicate target ${target.targetId}`,
          );
        }
        seenTargetIds.add(target.targetId);
        if (price && !price.stablecoinIds.has(target.stablecoinId) &&
            !price.stablecoinIds.has(target.tokenOut.trackedAssetId ?? "")) continue;
        targets.push(target);
      }
    },
  });
  if (!subset && (
    (generation.expected_rows != null && generation.expected_rows !== targets.length) ||
    (generation.published_rows != null && generation.published_rows !== targets.length)
  )) {
    throw new Error(`Published ${config.label} measured target generation ${generation.generation_id} is incomplete`);
  }
  return {
    generationId: generation.generation_id,
    targets,
    publishedAt: generation.published_at ?? generation.started_at,
  };
}

async function publishEvmMeasuredQuoteGeneration(
  config: EvmMeasuredPersistenceLane,
  input: {
    db: D1Database;
    targetGeneration: PublishedDexMeasuredTargets;
    outcomes: readonly DexMeasuredQuoteOutcome[];
    quotedAt: number;
    generationId?: string;
    signal?: AbortSignal;
  },
): Promise<{ generationId: string; measuredCount: number; failedCount: number }> {
  if (input.targetGeneration.targets.length === 0 || input.outcomes.length === 0) {
    throw new Error(`Refusing to publish an empty ${config.label} measured quote generation`);
  }
  const targetIds = new Set(input.targetGeneration.targets.map((target) => target.targetId));
  const outcomeIds = new Set(input.outcomes.map((outcome) => outcome.target.targetId));
  if (
    outcomeIds.size !== input.outcomes.length ||
    targetIds.size !== outcomeIds.size ||
    [...targetIds].some((targetId) => !outcomeIds.has(targetId))
  ) {
    throw new Error(`${config.label} measured quote outcomes do not exactly cover the target generation`);
  }

  const previous = await latestPublishedGeneration(input.db, config.quoteSurface, input.signal);
  const id = input.generationId ?? measuredGenerationId(config.quoteGenerationPrefix, input.quotedAt);
  const measuredCount = input.outcomes.filter((outcome) => outcome.status === "measured").length;
  const failedCount = input.outcomes.length - measuredCount;
  const parsedOutcomes = input.outcomes.map((outcome) => {
    if (
      (outcome.status === "measured" && (!outcome.profile || outcome.failureReason != null)) ||
      (outcome.status === "failed" && (outcome.profile != null || !outcome.failureReason?.trim()))
    ) {
      throw new Error(
        `${config.label} measured quote outcome ${outcome.target.targetId} has an invalid terminal state`,
      );
    }
    const profile = outcome.profile ? DexMeasuredExecutionProfileSchema.parse(outcome.profile) : null;
    if (
      profile &&
      (profile.targetId !== outcome.target.targetId ||
        profile.targetGenerationId !== input.targetGeneration.generationId ||
        profile.quoteGenerationId !== id)
    ) {
      throw new Error(
        `${config.label} measured quote outcome ${outcome.target.targetId} has mismatched generation identity`,
      );
    }
    return { outcome, profile };
  });
  const persistedOutcomes = parsedOutcomes.filter(
    ({ outcome }) => !(outcome.status === "failed" && outcome.failureReason === "budget-deferred"),
  );
  const omittedBudgetDeferredCount = parsedOutcomes.length - persistedOutcomes.length;
  const positiveEmptyPoolCount = persistedOutcomes.filter(
    ({ outcome }) => outcome.status === "failed" && outcome.failureReason === "pool-uninitialized-or-empty",
  ).length;
  const cohortRecords: PersistedMeasuredQuoteCohortRecord[] = persistedOutcomes.map(({ outcome, profile }) => ({
    targetGenerationId: input.targetGeneration.generationId,
    targetId: outcome.target.targetId,
    stablecoinId: outcome.target.stablecoinId,
    adapterProfileId: outcome.target.adapterProfileId,
    protocol: outcome.target.protocol,
    chain: outcome.target.chain,
    poolId: outcome.target.poolId,
    status: outcome.status,
    failureReason: outcome.failureReason ?? null,
    quotedAt: profile?.quotedAt ?? null,
    blockNumber: profile?.blockNumber ?? null,
    profile: profile ?? null,
    // Raw producer envelopes duplicate the measured profile's quoteProof; persist them
    // only for failed outcomes, where they are the sole structured failure evidence.
    rawPayload: outcome.status === "failed" && outcome.rawPayload != null ? outcome.rawPayload : null,
  }));
  const cohortParts = packMeasuredCohortParts(cohortRecords, {
    getStablecoinId: (record) => record.stablecoinId,
    getTargetId: (record) => record.targetId,
    label: `${config.label} measured quote`,
  });
  const targetIdsSha256 = await hashMeasuredTargetIds(input.targetGeneration.targets.map((target) => target.targetId));
  const dependencyManifest: MeasuredQuoteGenerationDependency = {
    targetGenerationId: input.targetGeneration.generationId,
    targetCount: input.targetGeneration.targets.length,
    persistedOutcomeCount: persistedOutcomes.length,
    omittedBudgetDeferredCount,
    targetIdsSha256,
    storageFormat: DEX_MEASURED_COHORT_STORAGE_FORMAT,
  };
  const store = createSurfaceGenerationStore({
    db: input.db,
    surface: config.quoteSurface,
    generationId: id,
    previousGenerationId: previous?.generation_id ?? null,
    nowSec: input.quotedAt,
    rowCount: persistedOutcomes.length,
    signal: input.signal,
  });
  try {
    await store.stage(config.quoteProducer, dependencyManifest);
    if (cohortParts.length > 0) {
      await writeQuoteCohortRows(input.db, id, cohortParts, input.quotedAt, input.signal);
    }
    // Idempotent readback: on 2026-09-23 the 15:05 run lost a complete quote
    // generation to this exact read failing once under transient D1 overload.
    const count = await runWithOverloadRetry(
      () =>
        input.db
          .prepare(
            "SELECT COALESCE(SUM(record_count), 0) AS count FROM dex_measured_execution_quote_cohorts WHERE generation_id = ?",
          )
          .bind(id)
          .first<{ count: number }>(),
      3,
      input.signal,
    );
    if (Number(count?.count ?? -1) !== persistedOutcomes.length) {
      throw new Error(
        `${config.label} measured quote generation row mismatch: expected=${persistedOutcomes.length} actual=${count?.count ?? -1}`,
      );
    }
    await store.publish({
      measuredCount,
      failedCount,
      positiveEmptyPoolCount,
      persistedOutcomeCount: persistedOutcomes.length,
      omittedBudgetDeferredCount,
      targetGenerationId: input.targetGeneration.generationId,
      activation: config.activation,
      storageFormat: DEX_MEASURED_COHORT_STORAGE_FORMAT,
    });
    return { generationId: id, measuredCount, failedCount };
  } catch (error) {
    await store.markFailed(error);
    throw error;
  }
}

export interface DexMeasuredExecutionRetentionResult {
  cutoff: number;
  deletedRows: number;
  deletedQuoteRows: number;
  deletedTargetRows: number;
  deletedGenerationRows: number;
  oldestRemainingAt: number | null;
  durationMs: number;
  error: string | null;
}

export async function pruneDexMeasuredExecutionGenerations(
  db: D1Database,
  nowSec: number,
  signal?: AbortSignal,
): Promise<DexMeasuredExecutionRetentionResult> {
  const cutoff = nowSec - GENERATION_RETENTION_SEC;
  // Missing producer identity is not proof of abandonment. In particular, old
  // provenance-free candidates remain retained until separately diagnosed.
  // The four-hour floor exceeds every scheduled publisher's in-flight budget;
  // ownership and references are still checked atomically at each DELETE.
  const abandonedCandidate = `
    candidate.state = 'candidate'
    AND candidate.published_at IS NULL AND candidate.validated_at IS NULL
    AND candidate.producer_kind = 'scheduled-job'
    AND (
      (candidate.surface = '${DEX_MEASURED_TARGET_SURFACE}'
       AND candidate.producer_job = 'sync-dex-liquidity'
       AND candidate.producer_schedule_key = 'halfHourlyChartsOffset'
       AND candidate.producer_path = 'halfHourlyChartsOffset')
      OR
      (candidate.surface = '${DEX_MEASURED_QUOTE_SURFACE}'
       AND candidate.producer_job = 'sync-cl-exit-depth'
       AND candidate.producer_schedule_key IN ('halfHourlyMeasuredExecution', 'halfHourlyMeasuredExecutionSupplemental')
       AND candidate.producer_path = candidate.producer_schedule_key)
    )
    AND candidate.invocation_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM scheduled_child_attempts completed
      WHERE completed.invocation_id = candidate.invocation_id
        AND completed.job = candidate.producer_job
        AND completed.schedule_key = candidate.producer_schedule_key
        AND completed.producer_path = candidate.producer_path
        AND completed.terminal_token IS NOT NULL AND completed.lease_owner IS NOT NULL)
    AND EXISTS (SELECT 1 FROM cron_runs completed
      WHERE completed.invocation_id = candidate.invocation_id
        AND completed.job = candidate.producer_job
        AND completed.schedule_key = candidate.producer_schedule_key
        AND completed.producer_path = candidate.producer_path
        AND completed.status IN ('ok', 'degraded', 'error'))
    AND NOT EXISTS (SELECT 1 FROM cron_leases owner
      JOIN scheduled_child_attempts attempt ON attempt.job = owner.job
        AND attempt.lease_owner = owner.lease_owner
      WHERE attempt.invocation_id = candidate.invocation_id
        AND attempt.job = candidate.producer_job AND owner.lease_until >= ?)
    AND NOT EXISTS (SELECT 1 FROM cron_run_progress owner
      JOIN scheduled_child_attempts attempt ON attempt.job = owner.job
        AND attempt.lease_owner = owner.lease_owner
      WHERE attempt.invocation_id = candidate.invocation_id AND attempt.job = candidate.producer_job)
    AND NOT EXISTS (SELECT 1 FROM scheduled_child_attempts owner
      WHERE owner.job = candidate.producer_job AND owner.invocation_id = candidate.invocation_id
        AND owner.terminal_token IS NULL)
    AND NOT EXISTS (SELECT 1 FROM cron_slot_executions owner
      WHERE owner.invocation_id = candidate.invocation_id
        AND owner.state IN ('running', 'reconciling'))
    AND NOT EXISTS (SELECT 1 FROM surface_publication_generations reference
      WHERE reference.generation_id != candidate.generation_id
        AND (reference.previous_generation_id = candidate.generation_id
          OR (reference.dependency_snapshot_json IS NOT NULL AND CASE
            WHEN json_valid(reference.dependency_snapshot_json)
            THEN json_extract(reference.dependency_snapshot_json, '$.targetGenerationId') = candidate.generation_id
            ELSE 1 END)))`;
  // Cohort quote rows do not carry a secondary target_generation_id index; check
  // active, validated, in-window superseded, or populated quote-surface generations
  // via the surface-leading ledger PK plus a PK prefix seek on quote cohorts.
  const quoteCohortReferencesCandidateTarget = `EXISTS (
    SELECT 1 FROM surface_publication_generations quote_ref
    WHERE quote_ref.surface IN (?, ?)
      AND quote_ref.dependency_snapshot_json IS NOT NULL
      AND CASE
        WHEN json_valid(quote_ref.dependency_snapshot_json)
        THEN json_extract(quote_ref.dependency_snapshot_json, '$.targetGenerationId') = candidate.generation_id
        ELSE 1
      END
      AND (
        quote_ref.state IN ('published', 'candidate', 'validated')
        OR (quote_ref.state = 'superseded' AND quote_ref.started_at >= ?)
        OR EXISTS (
          SELECT 1 FROM dex_measured_execution_quote_cohorts qc_ref
          WHERE qc_ref.generation_id = quote_ref.generation_id
        )
      )
  )`;
  // Apply the generation cap only to work we can drain. Empty ledgers and
  // referenced targets can otherwise occupy the entire window indefinitely.
  const retiredGenerationCandidates = `
         SELECT candidate.generation_id, candidate.started_at FROM surface_publication_generations candidate
         WHERE candidate.surface IN (?, ?) AND candidate.started_at < ?
           AND (candidate.state IN ('failed', 'rejected', 'superseded') OR (${abandonedCandidate}))`;
  const retiredQuotes = `${retiredGenerationCandidates}
           AND EXISTS (SELECT 1 FROM dex_measured_execution_quote_cohorts cohort
                        WHERE cohort.generation_id = candidate.generation_id)
         ORDER BY candidate.started_at ASC, candidate.generation_id ASC LIMIT ?`;
  const retiredTargets = `${retiredGenerationCandidates}
           AND EXISTS (SELECT 1 FROM dex_measured_execution_target_cohorts cohort
                        WHERE cohort.generation_id = candidate.generation_id)
           AND NOT ${quoteCohortReferencesCandidateTarget}
         ORDER BY candidate.started_at ASC, candidate.generation_id ASC LIMIT ?`;
  const family = await runCappedPruneFamily({
    db,
    signal,
    statements: {
      // Drive each cohort PK seek from the bounded generation list. Reuse
      // its start clock for row ordering without a second ledger join.
      quoteCohorts: {
        sql: `DELETE FROM dex_measured_execution_quote_cohorts
       WHERE rowid IN (
         SELECT row.rowid FROM (${retiredQuotes}) generation
         JOIN dex_measured_execution_quote_cohorts row ON row.generation_id = generation.generation_id
         ORDER BY generation.started_at ASC, row.generation_id ASC, row.rowid ASC LIMIT ?
       )`,
        bindsForLimit: (limit) => [
          DEX_MEASURED_QUOTE_SURFACE,
          DEX_SHADOW_MEASURED_QUOTE_SURFACE,
          cutoff,
          nowSec,
          GENERATION_PRUNE_MAX_PER_RUN,
          limit,
        ],
        batchLimit: GENERATION_ROW_PRUNE_BATCH_LIMIT,
        runLimit: GENERATION_ROW_PRUNE_RUN_LIMIT,
      },
      // Reclaim cohort rows orphaned if a rolled-back legacy Worker deleted aged
      // ledger rows without knowing about the additive cohort tables. Scans only
      // the covering PK index when no orphans exist.
      orphanQuoteCohorts: {
        sql: `DELETE FROM dex_measured_execution_quote_cohorts
       WHERE rowid IN (
         SELECT row.rowid FROM dex_measured_execution_quote_cohorts row
         WHERE row.generation_id IN (
           SELECT orphan.generation_id
           FROM dex_measured_execution_quote_cohorts orphan
           GROUP BY orphan.generation_id
           HAVING NOT EXISTS (
             SELECT 1 FROM surface_publication_generations spg
             WHERE spg.surface IN (?, ?)
               AND spg.generation_id = orphan.generation_id
           )
         )
           AND row.created_at < ?
         ORDER BY row.generation_id ASC, row.stablecoin_id ASC, row.part ASC LIMIT ?
       )`,
        bindsForLimit: (limit) => [
          DEX_MEASURED_QUOTE_SURFACE,
          DEX_SHADOW_MEASURED_QUOTE_SURFACE,
          cutoff,
          limit,
        ],
        batchLimit: GENERATION_ROW_PRUNE_BATCH_LIMIT,
        runLimit: GENERATION_ROW_PRUNE_RUN_LIMIT,
      },
      targetCohorts: {
        sql: `DELETE FROM dex_measured_execution_target_cohorts
       WHERE rowid IN (
         SELECT row.rowid FROM (${retiredTargets}) generation
         JOIN dex_measured_execution_target_cohorts row ON row.generation_id = generation.generation_id
         ORDER BY generation.started_at ASC, row.generation_id ASC, row.rowid ASC LIMIT ?
       )`,
        bindsForLimit: (limit) => [
          DEX_MEASURED_TARGET_SURFACE,
          DEX_SHADOW_MEASURED_TARGET_SURFACE,
          cutoff,
          nowSec,
          DEX_MEASURED_QUOTE_SURFACE,
          DEX_SHADOW_MEASURED_QUOTE_SURFACE,
          cutoff,
          GENERATION_PRUNE_MAX_PER_RUN,
          limit,
        ],
        batchLimit: GENERATION_ROW_PRUNE_BATCH_LIMIT,
        runLimit: GENERATION_ROW_PRUNE_RUN_LIMIT,
      },
      orphanTargetCohorts: {
        sql: `DELETE FROM dex_measured_execution_target_cohorts
       WHERE rowid IN (
         SELECT candidate.rowid FROM dex_measured_execution_target_cohorts candidate
         WHERE candidate.generation_id IN (
           SELECT orphan.generation_id
           FROM dex_measured_execution_target_cohorts orphan
           GROUP BY orphan.generation_id
           HAVING NOT EXISTS (
             SELECT 1 FROM surface_publication_generations spg
             WHERE spg.surface IN (?, ?)
               AND spg.generation_id = orphan.generation_id
           )
         )
           AND candidate.created_at < ?
           AND NOT ${quoteCohortReferencesCandidateTarget}
         ORDER BY candidate.generation_id ASC, candidate.stablecoin_id ASC, candidate.part ASC LIMIT ?
       )`,
        bindsForLimit: (limit) => [
          DEX_MEASURED_TARGET_SURFACE,
          DEX_SHADOW_MEASURED_TARGET_SURFACE,
          cutoff,
          DEX_MEASURED_QUOTE_SURFACE,
          DEX_SHADOW_MEASURED_QUOTE_SURFACE,
          cutoff,
          limit,
        ],
        batchLimit: GENERATION_ROW_PRUNE_BATCH_LIMIT,
        runLimit: GENERATION_ROW_PRUNE_RUN_LIMIT,
      },
      generations: {
        sql: `DELETE FROM surface_publication_generations
       WHERE rowid IN (
         SELECT candidate.rowid
           FROM surface_publication_generations candidate
          WHERE candidate.surface IN (?, ?, ?, ?)
            AND candidate.started_at < ?
            AND (candidate.state IN ('failed', 'rejected', 'superseded') OR (${abandonedCandidate}))
            AND NOT EXISTS (
              SELECT 1 FROM dex_measured_execution_quote_cohorts qc
               WHERE qc.generation_id = candidate.generation_id
            )
            AND NOT ${quoteCohortReferencesCandidateTarget}
            AND NOT EXISTS (
              SELECT 1 FROM dex_measured_execution_target_cohorts tc
               WHERE tc.generation_id = candidate.generation_id
            )
          ORDER BY candidate.started_at ASC, candidate.generation_id ASC
          LIMIT ?
       )`,
        bindsForLimit: (limit) => [
          DEX_MEASURED_TARGET_SURFACE,
          DEX_MEASURED_QUOTE_SURFACE,
          DEX_SHADOW_MEASURED_TARGET_SURFACE,
          DEX_SHADOW_MEASURED_QUOTE_SURFACE,
          cutoff,
          nowSec,
          DEX_MEASURED_QUOTE_SURFACE,
          DEX_SHADOW_MEASURED_QUOTE_SURFACE,
          cutoff,
          limit,
        ],
        batchLimit: GENERATION_PRUNE_MAX_PER_RUN,
        runLimit: GENERATION_PRUNE_MAX_PER_RUN,
      },
    },
    probes: {
      oldestRemaining: {
        sql: `SELECT MIN(candidate.started_at) AS oldest_remaining_at
             FROM surface_publication_generations candidate
            WHERE candidate.surface IN (?, ?, ?, ?)
              AND (
                EXISTS (
                  SELECT 1 FROM dex_measured_execution_quote_cohorts qc
                   WHERE qc.generation_id = candidate.generation_id
                )
                OR EXISTS (
                  SELECT 1 FROM dex_measured_execution_target_cohorts tc
                   WHERE tc.generation_id = candidate.generation_id
                )
                OR ${quoteCohortReferencesCandidateTarget}
              )`,
        binds: [
          DEX_MEASURED_TARGET_SURFACE,
          DEX_MEASURED_QUOTE_SURFACE,
          DEX_SHADOW_MEASURED_TARGET_SURFACE,
          DEX_SHADOW_MEASURED_QUOTE_SURFACE,
          DEX_MEASURED_QUOTE_SURFACE,
          DEX_SHADOW_MEASURED_QUOTE_SURFACE,
          cutoff,
        ],
      },
    },
  });
  return {
    cutoff,
    deletedRows: family.changedRows,
    deletedQuoteRows: family.changed.quoteCohorts + family.changed.orphanQuoteCohorts,
    deletedTargetRows: family.changed.targetCohorts + family.changed.orphanTargetCohorts,
    deletedGenerationRows: family.changed.generations,
    oldestRemainingAt: family.probes.oldestRemaining.oldest_remaining_at ?? null,
    durationMs: family.durationMs,
    error: family.error,
  };
}
