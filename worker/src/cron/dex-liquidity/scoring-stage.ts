import { validPricingIdentity } from "../measured-execution/registry";
import { buildMeasuredPoolDirectionKey } from "../measured-execution/inventory";
import { LiquidityPoolSourceFamilySchema } from "@shared/types/dex-liquidity";
import { DexRetiredSolidlyLegacyModelSchema } from "@shared/types/dex-execution-legacy";
import {
  DexMeasuredExecutionTargetSchema,
  type DexMeasuredExecutionTarget,
} from "@shared/types/measured-execution";
import { isRecord } from "@shared/lib/type-guards";
import { DexLiquiditySourceModeSchema } from "../../lib/schemas";
import { executeAtomicBatch } from "../../lib/db";
import { D1_HEAVY_STATEMENT_IDLE_RATIO, runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { rethrowIfAborted, sleepWithSignal, throwIfAborted } from "../../lib/abort";
import { parseJson } from "../../lib/json-parse";
import { logWorkerEvent } from "../../lib/structured-log";
import { createDexGenerationStore } from "./generation-store";
import type { DexLiquidityPoolState, DexLiquidityScoringSourceState } from "./scoring-stage-contract";
import { DEX_LIQUIDITY_SCORING_STAGE_MAX_AGE_SEC } from "../../lib/dex-cron-constants";
import {
  isCurveNavSpotQuoteCandidateShape,
  isCurveNavSpotQuoteEvidenceShape,
  type CurveNavQuoteScoringRejectionReason,
} from "./scoring-helpers";
import type {
  DexPriceObs,
  SourcePoolGraph,
  PoolEntry,
} from "./types";

// Manifest layout version. D1 pins `dex_liquidity_scoring_stages.schema_version`
// with CHECK (schema_version = 1); it versions the manifest/chunk table layout,
// which is unchanged, so it must not follow the payload version below.
const DEX_LIQUIDITY_SCORING_STAGE_SCHEMA_VERSION = 1;
// Chunk payload version carried by the header record. v2 (liquidity methodology
// 6.9): pools carry raw DEC-19 volume readings (`volumeReading`) and nullable
// volumes. v3 (6.92): the staged merge stamps the dead-pool signature onto those
// readings. v4 (6.93): the header pins registry evaluation to its read-consumption
// clock. v5: primary opaque provider identities and candidate fingerprints are
// separate; exact repeats/conflicts are resolved before per-coin accumulation.
// v6: carried UniV3 identity cannot imply USD references; crawler raw TVL uses
// named quarantine rather than retained clamped values.
// v7: source entries contain only identity and pools; aggregates are computed
// by scoring, never staged as dormant placeholders. Older payloads fail closed.
// v10 (7.51): require the reviewed Curve alias identity and valuation basis.
// v12 (7.57): score Fluid availability and Monad Curve state from this capture.
// v13 (7.64): include Solidly stable-curve Aero basic pools and normalized aero-stable/volatile slugs from this capture.
// v14 (7.65): staged concentrated pools dedupe against DefiLlama by fee tier in this capture.
// v15 (7.66): include direct Elysium Aero Slipstream and basic pools from this capture.
// v16 (7.67): older captures can hide blocked staged pools under generic protocol names.
// v17 (7.68): older captures carry pool values priced by the pool's own spot price.
// v18 (7.69): older captures miss the held 24h zero of rows that list only a week, and its clock.
// v19 (7.74): older captures carry Aero pools without native 24h volume or its window clock.
// v20 captures record the emergency source mode. Replay derives it for v19 from the availability flag.
// v21 (7.76): only native and discovered inventory may enter live publication.
// Replay validates v19/v20 with the original minimum even after the provider retires.
const DEX_LIQUIDITY_SCORING_STAGE_PAYLOAD_VERSION = 21;
const LEGACY_MIN_DL_YIELDS_DISTINCT_POOLS = 1_000;
export const DEX_LIQUIDITY_SCORING_STAGE_MAX_CHUNK_BYTES = 192 * 1024;
export const DEX_LIQUIDITY_SCORING_STAGE_PROGRESS_CHUNK_INTERVAL = 24;
/** The deepest pools suffice for probe planning and keep a metric record far below the chunk cap. */
const MAX_PRICING_ONLY_TARGETS_PER_COIN = 16;
/** Caps target-only coins absent from `metrics` (e.g., BSC shadow pools) on the header record. */
const MAX_HEADER_ORPHAN_PRICING_ONLY_TARGETS = 64;
/** Caps confirmed pricing-only direction evictions attached to each coin's metric record. */
const MAX_EVICTED_PRICING_ONLY_KEYS_PER_COIN = 64;
/** Caps orphan confirmed pricing-only direction evictions carried on the header record (round-robin across coins). */
const MAX_HEADER_EVICTED_PRICING_ONLY_KEYS = 512;
const DEX_LIQUIDITY_SCORING_STAGE_READ_PAGE_SIZE = 4;
// Bound retained payloads to the same four-chunk envelope as the reader.
export const DEX_LIQUIDITY_SCORING_STAGE_WRITE_BATCH_SIZE = DEX_LIQUIDITY_SCORING_STAGE_READ_PAGE_SIZE;
const DEX_LIQUIDITY_SCORING_STAGE_FUTURE_TOLERANCE_SEC = 2 * 60;
const DEX_LIQUIDITY_SCORING_STAGE_FAILED_RETENTION_SEC = 2 * 3600;
const DEX_LIQUIDITY_SCORING_STAGE_RETENTION_GENERATIONS_PER_RUN = 2;
const DEX_LIQUIDITY_SCORING_STAGE_READY_POLL_MS = 5_000;

const dexLiquidityScoringStageStore = createDexGenerationStore({
  manifestTable: "dex_liquidity_scoring_stages",
  childTable: "dex_liquidity_scoring_stage_chunks",
  columns: { generationId: "generation_id", state: "state", createdAt: "created_at", failureReason: "failure_reason" },
  terminalStates: ["writing", "ready", "failed"],
  failureState: "failed",
  failureReasonMaxLength: 500,
  failureTransitionWhere: ({ state }) => `${state} = 'writing'`,
  retentionSeconds: DEX_LIQUIDITY_SCORING_STAGE_FAILED_RETENTION_SEC,
  maxGenerationsPerRun: DEX_LIQUIDITY_SCORING_STAGE_RETENTION_GENERATIONS_PER_RUN,
  resultKeys: { child: "deletedChunkRows", manifest: "deletedStageRows" },
  prune: {
    alwaysPruneStates: ["consumed"],
    protectGenerationId: true,
    childOrderBy: "CASE WHEN state = 'consumed' THEN 0 ELSE 1 END, created_at ASC, generation_id ASC",
    manifestOrderBy: "CASE WHEN candidate.state = 'consumed' THEN 0 ELSE 1 END, candidate.created_at ASC, candidate.generation_id ASC",
  },
});

type SourceHeader = Omit<
  DexLiquidityScoringSourceState,
  "stablecoinPriceById" | "primaryPriceById" | "stablecoinMcapById" | "protocolTvlCaps" | "priceObservations"
>;

type EncodedSourceHeader = SourceHeader & {
  /** Present only in v19/v20 replay captures. */
  dlYieldsAvailable?: boolean;
  sourceModeReason?: string;
  /** Additive schema-v1 field; old consumers ignore it and reload the cache. */
  stablecoinPrices?: Array<[stablecoinId: string, price: number]>;
  primaryPrices?: Array<[stablecoinId: string, price: number]>;
};

type PoolHeader = Omit<
  DexLiquidityPoolState,
  | "aeroPricing"
  | "metrics"
  | "pancakeMeasuredExecutionTargets"
  | "slipstreamMeasuredExecutionTargets"
>;

type MetricHeader = Pick<SourcePoolGraph, "stablecoinId" | "symbol">;

type TargetLane = "pancake" | "slipstream";
type ScoringStageChunkInsertRow = [
  generationId: string,
  chunkIndex: number,
  payload: string,
  payloadBytes: number,
  recordCount: number,
  createdAt: number,
];

type ScoringStageRecord =
  | {
      kind: "header";
      pricingTargetsTransported?: true;
      pricingObservedPoolIds?: string[];
      pricingCarryDisabled?: true;
      schemaVersion: 19 | 20 | typeof DEX_LIQUIDITY_SCORING_STAGE_PAYLOAD_VERSION;
      source: EncodedSourceHeader;
      pool: PoolHeader;
      // Optional fields for pricing-only catalog sync, added within v18.
      pricingOnlyTargets?: DexMeasuredExecutionTarget[];
      evictedPricingOnlyKeys?: string[];
    }
  | { kind: "source-number"; map: "stablecoinMcapById" | "protocolTvlCaps"; key: string; value: number }
  | { kind: "price-observation-set"; stablecoinId: string }
  | { kind: "price-observation"; stablecoinId: string; observation: DexPriceObs }
  // `pricingOnlyTargets`, `evictedPricingOnlyKeys`, and `pricingTarget` are optional fields added within v18.
  | {
      kind: "metric";
      stablecoinId: string;
      metric: MetricHeader;
      pricingOnlyTargets?: DexMeasuredExecutionTarget[];
      evictedPricingOnlyKeys?: string[];
    }
  | { kind: "pool"; stablecoinId: string; pool: PoolEntry; pricingTarget?: DexMeasuredExecutionTarget }
  | {
      kind: "target";
      lane: TargetLane;
      key: string;
      target: DexMeasuredExecutionTarget;
    };

export interface DexLiquidityScoringStageInput {
  sourceSlotStartedAt: number;
  syncStartSec: number;
  sourceState: DexLiquidityScoringSourceState;
  poolState: DexLiquidityPoolState;
  /** Kept beside the pool state, never inside it, so no scorer can read them. */
  pricingOnlyTargets?: readonly DexMeasuredExecutionTarget[];
  /** Confirmed sub-floor/drained pricing-only directions to evict from the 24h catalog on cutover. */
  evictedPricingOnlyKeys?: readonly string[];
  onChunkBatchPersisted?: (progress: {
    chunkCount: number;
    recordCount: number;
    payloadBytes: number;
  }) => Promise<void>;
}

export interface DexLiquidityScoringStageChunk {
  payload: string;
  payloadBytes: number;
  recordCount: number;
}

export interface PersistedDexLiquidityScoringStage {
  generationId: string;
  sourceSlotStartedAt: number;
  chunkCount: number;
  recordCount: number;
  payloadBytes: number;
  retention: DexLiquidityScoringStageRetentionResult;
}

export interface DexLiquidityScoringStageRetentionResult {
  cutoff: number;
  deletedRows: number;
  deletedChunkRows: number;
  deletedStageRows: number;
  oldestRemainingAt: number | null;
  durationMs: number;
  error: string | null;
}

function prepareScoringStageChunkUpsert(
  db: D1Database,
  row: ScoringStageChunkInsertRow,
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO dex_liquidity_scoring_stage_chunks (
       generation_id, chunk_index, payload_json, payload_bytes, record_count, created_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(generation_id, chunk_index) DO UPDATE SET
       payload_json = excluded.payload_json,
       payload_bytes = excluded.payload_bytes,
       record_count = excluded.record_count,
       created_at = excluded.created_at`,
  ).bind(...row);
}

export interface LoadedDexLiquidityScoringStage {
  generationId: string;
  sourceSlotStartedAt: number;
  syncStartSec: number;
  sourceState: DexLiquidityScoringSourceState;
  poolState: DexLiquidityPoolState;
  pricingOnlyTargets?: DexMeasuredExecutionTarget[];
  evictedPricingOnlyKeys?: string[];
}

interface StageManifestRow {
  generation_id: string;
  schema_version: number;
  state: string;
  source_slot_started_at: number;
  sync_started_at: number;
  created_at: number;
  ready_at: number | null;
  expected_chunk_count: number;
  written_chunk_count: number;
  expected_record_count: number;
  payload_bytes: number;
}

interface StageChunkRow {
  chunk_index: number;
  payload_json: string;
  payload_bytes: number;
  record_count: number;
}

interface ScoringStageDecoder {
  allowLegacyReplay: boolean;
  payloadVersion?: number;
  sourceHeader: EncodedSourceHeader | null;
  poolHeader: PoolHeader | null;
  stablecoinMcapById: Map<string, number>;
  protocolTvlCaps: Map<string, number>;
  priceObservations: Map<string, DexPriceObs[]>;
  curveNavStageRejections: Array<{
    stablecoinId: string;
    poolKey: string | null;
    chain?: string;
    reason: CurveNavQuoteScoringRejectionReason;
  }>;
  metrics: Map<string, SourcePoolGraph>;
  pancakeMeasuredExecutionTargets: Map<string, DexMeasuredExecutionTarget>;
  pricingTargetsTransported?: true;
  pricingObservedPoolIds?: string[];
  pricingCarryDisabled?: true;
  invalidPricingTargetCount: number;
  pricingTargets: Map<string, DexMeasuredExecutionTarget>;
  slipstreamMeasuredExecutionTargets: Map<string, DexMeasuredExecutionTarget>;
  pricingOnlyTargets: DexMeasuredExecutionTarget[];
  evictedPricingOnlyKeys: string[];
  recordCount: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function stringifyScoringStageRecord(record: ScoringStageRecord): string {
  return JSON.stringify(record, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error(`DEX liquidity scoring stage cannot encode non-finite number in ${record.kind} record`);
    }
    if (typeof value === "bigint") {
      throw new Error(`DEX liquidity scoring stage cannot encode bigint in ${record.kind} record`);
    }
    return value;
  });
}

function stageGenerationId(sourceSlotStartedAt: number): string {
  return `dex-liquidity-scoring-stage:${sourceSlotStartedAt}`;
}

function assertTimestamp(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`DEX liquidity scoring stage requires a non-negative integer ${name}`);
  }
}

function assertUniqueMapKey<T>(map: Map<string, T>, key: string, label: string): void {
  if (map.has(key)) {
    throw new Error(`DEX liquidity scoring stage contains duplicate ${label} key "${key}"`);
  }
}

function requireFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`DEX liquidity scoring stage contains invalid ${label}`);
  }
  return value;
}

function requireFiniteNumberOrNull(value: unknown, label: string): number | null {
  return value === null ? null : requireFiniteNumber(value, label);
}

function requirePoolVolumeReading(value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw new Error("DEX liquidity scoring stage contains an invalid pool volume reading");
  requireFiniteNumberOrNull(value.volume24hUsd, "pool 24h volume reading");
  requireFiniteNumberOrNull(value.volume7dUsd, "pool 7d volume reading");
  requireFiniteNumberOrNull(value.observedAtSec, "pool volume observation clock");
  if (value.volume7dObservedAtSec !== undefined) requireFiniteNumberOrNull(value.volume7dObservedAtSec, "pool 7d volume observation clock");
  for (const family of [value.volume24hSource, value.volume7dSource]) {
    if (family !== undefined && !LiquidityPoolSourceFamilySchema.safeParse(family).success) {
      throw new Error("DEX liquidity scoring stage contains an invalid volume source");
    }
  }
  if (value.directReading !== undefined) {
    const own = value.directReading;
    if (!isRecord(own)) throw new Error("DEX liquidity scoring stage contains an invalid direct volume reading");
    requireFiniteNumberOrNull(own.volume24hUsd, "direct 24h volume");
    requireFiniteNumberOrNull(own.volume7dUsd, "direct 7d volume");
    requireFiniteNumberOrNull(own.observedAtSec, "direct volume clock");
    if (own.volume7dObservedAtSec !== undefined) requireFiniteNumberOrNull(own.volume7dObservedAtSec, "direct 7d volume clock");
  }
  if (value.deadPoolSignature !== undefined && value.deadPoolSignature !== true) {
    throw new Error("DEX liquidity scoring stage contains an invalid pool dead-pool signature");
  }
}

function buildPoolHeader(poolState: DexLiquidityPoolState): PoolHeader {
  assertTimestamp("registryEvaluatedAtSec", poolState.registryEvaluatedAtSec);
  const {
    aeroPricing: _aeroPricing,
    metrics: _metrics,
    pancakeMeasuredExecutionTargets: _pancakeMeasuredExecutionTargets,
    slipstreamMeasuredExecutionTargets: _slipstreamMeasuredExecutionTargets,
    ...pool
  } = poolState;
  return { ...pool, volumeProvenanceVersion: 1 };
}

function* iterateScoringStageRecords(
  sourceState: DexLiquidityScoringSourceState,
  poolState: DexLiquidityPoolState,
  consumeInput: boolean,
  pricingOnlyTargets: readonly DexMeasuredExecutionTarget[],
  evictedPricingOnlyKeys: readonly string[],
  maxChunkBytes: number,
): Generator<ScoringStageRecord> {
  let stablecoinPriceById: Map<string, number> | null = sourceState.stablecoinPriceById;
  let stablecoinMcapById: Map<string, number> | null = sourceState.stablecoinMcapById;
  let protocolTvlCaps: Map<string, number> | null = sourceState.protocolTvlCaps;
  let priceObservations: Map<string, (DexPriceObs | undefined)[]> | null = sourceState.priceObservations;
  if (sourceState.sourceMode !== "native") {
    throw new Error("Cannot stage legacy DEX inventory for native publication");
  }
  const source: SourceHeader = {
    validationReferences: sourceState.validationReferences,
    sourceMode: sourceState.sourceMode,
    dlProtocolsAvailable: sourceState.dlProtocolsAvailable,
    primaryRawPoolCount: sourceState.primaryRawPoolCount,
    failedSources: sourceState.failedSources,
    degradedSources: sourceState.degradedSources,
    uniV3CandidateCarryForward: sourceState.uniV3CandidateCarryForward,
    uniswapV4CandidateCarryForward: sourceState.uniswapV4CandidateCarryForward,
    subgraphFailures: sourceState.subgraphFailures,
    criticalSourceFailures: sourceState.criticalSourceFailures,
    fallbackSignals: sourceState.fallbackSignals,
    directApiSourceSummary: sourceState.directApiSourceSummary,
  };
  let metrics: Map<string, SourcePoolGraph> | null = poolState.metrics;
  let pancakeMeasuredExecutionTargets: Map<string, DexMeasuredExecutionTarget> | null =
    poolState.pancakeMeasuredExecutionTargets;
  let slipstreamMeasuredExecutionTargets: Map<string, DexMeasuredExecutionTarget> | null =
    poolState.slipstreamMeasuredExecutionTargets;
  const pool = buildPoolHeader(poolState);
  const orphanPricingOnlyByCoin = new Map<string, DexMeasuredExecutionTarget[]>();
  for (const target of pricingOnlyTargets) {
    if (metrics.has(target.stablecoinId)) continue;
    const list = orphanPricingOnlyByCoin.get(target.stablecoinId) ?? [];
    list.push(target);
    orphanPricingOnlyByCoin.set(target.stablecoinId, list);
  }
  const orphanPricingOnly = [...orphanPricingOnlyByCoin.values()]
    .flatMap((list) => list.sort((a, b) => b.retainedTvlUsd - a.retainedTvlUsd).slice(0, MAX_PRICING_ONLY_TARGETS_PER_COIN))
    .sort((a, b) => b.retainedTvlUsd - a.retainedTvlUsd)
    .slice(0, MAX_HEADER_ORPHAN_PRICING_ONLY_TARGETS);

  const uniqueEvicted = [...new Set(evictedPricingOnlyKeys.filter((key) => typeof key === "string" && key.length > 0))].sort();
  const metricEvictedByCoin = new Map<string, string[]>();
  const orphanEvictedByCoin = new Map<string, string[]>();
  for (const key of uniqueEvicted) {
    const sep = key.indexOf("|");
    const coinId = sep > 0 ? key.slice(0, sep) : "";
    const bucketMap = coinId && metrics.has(coinId) ? metricEvictedByCoin : orphanEvictedByCoin;
    const list = bucketMap.get(coinId) ?? [];
    list.push(key);
    bucketMap.set(coinId, list);
  }
  let omittedMetricEvictions = 0;
  for (const [coinId, list] of metricEvictedByCoin) {
    if (list.length > MAX_EVICTED_PRICING_ONLY_KEYS_PER_COIN) {
      omittedMetricEvictions += list.length - MAX_EVICTED_PRICING_ONLY_KEYS_PER_COIN;
      metricEvictedByCoin.set(coinId, list.slice(0, MAX_EVICTED_PRICING_ONLY_KEYS_PER_COIN));
    }
  }
  // Round-robin orphan evictions across coins so a noisy coin cannot starve later coins.
  const orphanBuckets = [...orphanEvictedByCoin.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, list]) => list);
  const totalOrphanEvictions = orphanBuckets.reduce((sum, list) => sum + list.length, 0);
  const evictedKeys: string[] = [];
  for (let round = 0; evictedKeys.length < MAX_HEADER_EVICTED_PRICING_ONLY_KEYS; round++) {
    let addedInRound = false;
    for (const bucket of orphanBuckets) {
      if (round < bucket.length) {
        evictedKeys.push(bucket[round]!);
        addedInRound = true;
        if (evictedKeys.length >= MAX_HEADER_EVICTED_PRICING_ONLY_KEYS) break;
      }
    }
    if (!addedInRound) break;
  }
  const omittedOrphanEvictions = totalOrphanEvictions - evictedKeys.length;
  if (omittedMetricEvictions > 0 || omittedOrphanEvictions > 0) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "dex_liquidity_evicted_pricing_only_keys_truncated",
      job: "sync-dex-liquidity",
      message: "Truncated pricing-only catalog eviction keys while encoding scoring stage",
      metadata: { omittedMetricEvictions, omittedOrphanEvictions, totalEvictions: uniqueEvicted.length },
    });
  }

  const baseHeader: Extract<ScoringStageRecord, { kind: "header" }> = {
    kind: "header",
    pricingTargetsTransported: true,
    schemaVersion: DEX_LIQUIDITY_SCORING_STAGE_PAYLOAD_VERSION,
    source: {
      ...source,
      stablecoinPrices: [...stablecoinPriceById],
      primaryPrices: sourceState.primaryPriceById ? [...sourceState.primaryPriceById] : undefined,
    },
    pool,
    ...(orphanPricingOnly.length > 0 ? { pricingOnlyTargets: orphanPricingOnly } : {}),
    ...(evictedKeys.length > 0 ? { evictedPricingOnlyKeys: evictedKeys } : {}),
  };
  const rawObserved = poolState.aeroPricing?.observedPoolIds;
  const observedBytes = rawObserved?.length ? textEncoder.encode(JSON.stringify(rawObserved)).byteLength : 0;
  const baseHeaderBytes = rawObserved?.length
    ? textEncoder.encode(stringifyScoringStageRecord(baseHeader)).byteLength
    : 0;
  // Cap observed IDs against both 64 KiB and remaining header headroom; on overflow omit them and disable carry.
  const maxObservedBytes = Math.min(64 * 1024, Math.max(0, maxChunkBytes - baseHeaderBytes - 64));
  const carryDisabled = poolState.aeroPricing?.carryDisabled === true || observedBytes > maxObservedBytes;
  const pricingObservedPoolIds = !carryDisabled && rawObserved?.length ? rawObserved : undefined;
  yield {
    ...baseHeader,
    ...(pricingObservedPoolIds ? { pricingObservedPoolIds } : {}),
    ...(carryDisabled ? { pricingCarryDisabled: true as const } : {}),
  };
  if (consumeInput && poolState.aeroPricing?.observedPoolIds) {
    poolState.aeroPricing.observedPoolIds = [];
  }
  if (consumeInput) {
    stablecoinPriceById.clear();
    sourceState.stablecoinPriceById = new Map();
    sourceState.primaryPriceById?.clear();
    stablecoinPriceById = null;
  }
  for (const [key, value] of stablecoinMcapById) {
    yield { kind: "source-number", map: "stablecoinMcapById", key, value };
    if (consumeInput) stablecoinMcapById.delete(key);
  }
  if (consumeInput) {
    stablecoinMcapById.clear();
    sourceState.stablecoinMcapById = new Map();
    stablecoinMcapById = null;
  }
  for (const [key, value] of protocolTvlCaps) {
    yield { kind: "source-number", map: "protocolTvlCaps", key, value };
    if (consumeInput) protocolTvlCaps.delete(key);
  }
  if (consumeInput) {
    protocolTvlCaps.clear();
    sourceState.protocolTvlCaps = new Map();
    protocolTvlCaps = null;
  }
  for (const [stablecoinId, observations] of priceObservations) {
    yield { kind: "price-observation-set", stablecoinId };
    for (let index = 0; index < observations.length; index++) {
      const observation = observations[index]!;
      yield { kind: "price-observation", stablecoinId, observation };
      if (consumeInput) observations[index] = undefined;
    }
    if (consumeInput) {
      observations.length = 0;
      priceObservations.delete(stablecoinId);
    }
  }
  if (consumeInput) {
    priceObservations.clear();
    sourceState.priceObservations = new Map();
    priceObservations = null;
  }

  // Targets are independent of metric/pool decoding. Consume their proof-heavy
  // producer maps before the much larger retained-pool graph.
  for (const [key, target] of pancakeMeasuredExecutionTargets) {
    yield { kind: "target", lane: "pancake", key, target };
    if (consumeInput) pancakeMeasuredExecutionTargets.delete(key);
  }
  if (consumeInput) {
    pancakeMeasuredExecutionTargets.clear();
    poolState.pancakeMeasuredExecutionTargets = new Map();
    pancakeMeasuredExecutionTargets = null;
  }
  for (const [key, target] of slipstreamMeasuredExecutionTargets) {
    yield { kind: "target", lane: "slipstream", key, target };
    if (consumeInput) slipstreamMeasuredExecutionTargets.delete(key);
  }
  if (consumeInput) {
    slipstreamMeasuredExecutionTargets.clear();
    poolState.slipstreamMeasuredExecutionTargets = new Map();
    slipstreamMeasuredExecutionTargets = null;
  }

  for (const [stablecoinId, metric] of metrics) {
    const { pools }: { pools: (PoolEntry | undefined)[] } = metric;
    const pricingOnly = pricingOnlyTargets.filter((target) => target.stablecoinId === stablecoinId)
      .sort((a, b) => b.retainedTvlUsd - a.retainedTvlUsd).slice(0, MAX_PRICING_ONLY_TARGETS_PER_COIN);
    const metricEvictions = metricEvictedByCoin.get(stablecoinId);
    yield {
      kind: "metric",
      stablecoinId,
      metric: { stablecoinId: metric.stablecoinId, symbol: metric.symbol },
      ...(pricingOnly.length > 0 ? { pricingOnlyTargets: pricingOnly } : {}),
      ...(metricEvictions?.length ? { evictedPricingOnlyKeys: metricEvictions } : {}),
    };
    for (let index = 0; index < pools.length; index++) {
      const poolEntry = pools[index]!;
      const pricingTarget = poolEntry.project === "aero" && poolEntry.source === "direct_api"
        ? poolState.aeroPricing?.targets.get(buildMeasuredPoolDirectionKey(stablecoinId, poolEntry.poolId))
        : undefined;
      yield { kind: "pool", stablecoinId, pool: poolEntry, pricingTarget };
      if (consumeInput) pools[index] = undefined;
    }
    if (consumeInput) {
      pools.length = 0;
      metrics.delete(stablecoinId);
    }
  }
  if (consumeInput) {
    poolState.aeroPricing?.targets.clear();
    metrics.clear();
    poolState.metrics = new Map();
    metrics = null;
  }
}

export function* encodeDexLiquidityScoringStageChunks(
  sourceState: DexLiquidityScoringSourceState,
  poolState: DexLiquidityPoolState,
  maxChunkBytes = DEX_LIQUIDITY_SCORING_STAGE_MAX_CHUNK_BYTES,
  consumeInput = false,
  pricingOnlyTargets: readonly DexMeasuredExecutionTarget[] = [],
  evictedPricingOnlyKeys: readonly string[] = [],
): Generator<DexLiquidityScoringStageChunk> {
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes <= 0) {
    throw new RangeError("DEX liquidity scoring stage chunk size must be a positive integer");
  }

  const buffer = new Uint8Array(maxChunkBytes);
  let payloadBytes = 0;
  let recordCount = 0;
  for (const record of iterateScoringStageRecords(sourceState, poolState, consumeInput, pricingOnlyTargets, evictedPricingOnlyKeys, maxChunkBytes)) {
    const line = stringifyScoringStageRecord(record);
    const separatorBytes = recordCount === 0 ? 0 : 1;
    const encoded = textEncoder.encodeInto(
      line,
      buffer.subarray(payloadBytes + separatorBytes),
    );
    if (encoded.read !== line.length) {
      if (recordCount === 0) {
        const lineBytes = textEncoder.encode(line).byteLength;
        throw new Error(
          `DEX liquidity scoring stage record exceeds ${maxChunkBytes} bytes (${lineBytes} bytes, kind=${record.kind})`,
        );
      }
      const completedPayloadBytes = payloadBytes;
      const completedRecordCount = recordCount;
      payloadBytes = 0;
      recordCount = 0;
      yield {
        payload: textDecoder.decode(buffer.subarray(0, completedPayloadBytes)),
        payloadBytes: completedPayloadBytes,
        recordCount: completedRecordCount,
      };
      const retried = textEncoder.encodeInto(line, buffer);
      if (retried.read !== line.length) {
        const lineBytes = textEncoder.encode(line).byteLength;
        throw new Error(
          `DEX liquidity scoring stage record exceeds ${maxChunkBytes} bytes (${lineBytes} bytes, kind=${record.kind})`,
        );
      }
      payloadBytes = retried.written;
      recordCount = 1;
      continue;
    }
    if (separatorBytes === 1) buffer[payloadBytes] = 0x0a;
    payloadBytes += separatorBytes + encoded.written;
    recordCount++;
  }

  if (recordCount > 0) {
    const completedPayloadBytes = payloadBytes;
    const completedRecordCount = recordCount;
    payloadBytes = 0;
    recordCount = 0;
    yield {
      payload: textDecoder.decode(buffer.subarray(0, completedPayloadBytes)),
      payloadBytes: completedPayloadBytes,
      recordCount: completedRecordCount,
    };
  }
}

function createScoringStageDecoder(allowLegacyReplay = false): ScoringStageDecoder {
  return {
    allowLegacyReplay,
    sourceHeader: null,
    poolHeader: null,
    stablecoinMcapById: new Map(),
    protocolTvlCaps: new Map(),
    priceObservations: new Map(),
    curveNavStageRejections: [],
    metrics: new Map(),
    pancakeMeasuredExecutionTargets: new Map(),
    invalidPricingTargetCount: 0,
    pricingTargets: new Map(),
    slipstreamMeasuredExecutionTargets: new Map(),
    pricingOnlyTargets: [],
    evictedPricingOnlyKeys: [],
    recordCount: 0,
  };
}

function decodeScoringStageRecord(decoder: ScoringStageDecoder, record: ScoringStageRecord): void {
  if (record.kind !== "header" && decoder.sourceHeader == null) {
    throw new Error("DEX liquidity scoring stage requires a validated header before data records");
  }
  decoder.recordCount++;
  switch (record.kind) {
    case "header":
      if (decoder.sourceHeader || decoder.poolHeader) {
        throw new Error("DEX liquidity scoring stage contains duplicate header records");
      }
      if (record.schemaVersion !== DEX_LIQUIDITY_SCORING_STAGE_PAYLOAD_VERSION &&
          !(decoder.allowLegacyReplay && (record.schemaVersion === 19 || record.schemaVersion === 20))) {
        if (!Number.isSafeInteger(record.schemaVersion) || record.schemaVersion <= 0) {
          throw new Error("DEX liquidity scoring stage contains an invalid payload version");
        }
        throw new IncompatibleDexLiquidityScoringStagePayloadError(record.schemaVersion);
      }
      if (!isRecord(record.source) || !isRecord(record.pool)) {
        throw new Error("DEX liquidity scoring stage contains an invalid header");
      }
      if (!Array.isArray(record.source.criticalSourceFailures) ||
          record.source.criticalSourceFailures.some((id) => typeof id !== "string" || !id.trim()) ||
          !Array.isArray(record.source.failedSources) ||
          record.source.failedSources.some((id) => typeof id !== "string" || !id.trim()) ||
          !Array.isArray(record.source.fallbackSignals) ||
          record.source.fallbackSignals.some((signal) => typeof signal !== "string" || !signal.trim()) ||
          typeof record.source.dlProtocolsAvailable !== "boolean" ||
          !Number.isSafeInteger(record.source.primaryRawPoolCount) || record.source.primaryRawPoolCount < 0 ||
          (record.source.dlProtocolsAvailable !== true && !record.source.criticalSourceFailures.includes("defillama-protocols"))) {
        throw new Error("DEX liquidity scoring stage contains invalid source evidence");
      }
      const accepted = record.pool.directApiIntegration?.acceptedByProtocolChain;
      if (!isRecord(accepted) || Object.values(accepted).some((count) => !Number.isSafeInteger(count) || count < 0) ||
          !Number.isSafeInteger(record.pool.stagedMergedCount) || record.pool.stagedMergedCount < 0 ||
          (record.pool.registryRowsRead !== undefined &&
            (!Number.isSafeInteger(record.pool.registryRowsRead) || record.pool.registryRowsRead < 0))) {
        throw new Error("DEX liquidity scoring stage contains invalid source counts");
      }
      if (record.schemaVersion === DEX_LIQUIDITY_SCORING_STAGE_PAYLOAD_VERSION) {
        if (record.source.sourceMode !== "native" || "dlYieldsAvailable" in record.source ||
            "sourceModeReason" in record.source || record.pool.volumeProvenanceVersion !== 1) {
          throw new Error("DEX liquidity scoring stage contains an invalid native source header");
        }
      } else {
        const source = record.source;
        if (typeof source.dlYieldsAvailable !== "boolean" || (source.dlYieldsAvailable && (
          source.primaryRawPoolCount < LEGACY_MIN_DL_YIELDS_DISTINCT_POOLS ||
          source.failedSources.includes("defillama-yields") ||
          source.criticalSourceFailures.includes("defillama-yields") ||
          source.fallbackSignals.includes("dl-yields-unavailable") ||
          ("dlYieldsDisabled" in source && source.dlYieldsDisabled !== false) ||
          source.sourceModeReason !== undefined
        ))) {
          throw new Error("DEX liquidity scoring stage contains invalid source evidence");
        }
        if (record.schemaVersion === 19) {
          delete record.pool.volumeProvenanceVersion;
          source.sourceMode = source.dlYieldsAvailable ? "full" : "yields-absent";
          source.criticalSourceFailures = source.criticalSourceFailures.filter((id) => id !== "defillama-yields");
        }
        if (!DexLiquiditySourceModeSchema.safeParse(source.sourceMode).success || source.sourceMode === "native" ||
            (source.sourceMode === "full") !== source.dlYieldsAvailable ||
            (source.sourceModeReason !== undefined && typeof source.sourceModeReason !== "string")) {
          throw new Error("DEX liquidity scoring stage contains an invalid source mode");
        }
      }
      assertTimestamp("registryEvaluatedAtSec", record.pool.registryEvaluatedAtSec);
      const rejectedAssets = record.pool.closureValuationRejectedAssetIds;
      if (rejectedAssets !== undefined && (!Array.isArray(rejectedAssets) ||
        rejectedAssets.some((id) => typeof id !== "string" || id.length === 0))) {
        throw new Error("DEX liquidity scoring stage contains invalid closure valuation rejections");
      }
      const marks = record.pool.closureValuationMarketMarks;
      if (marks !== undefined && (!Array.isArray(marks) || marks.some((entry) => !Array.isArray(entry) ||
        entry.length !== 2 || typeof entry[0] !== "string" || entry[0].length === 0 ||
        !isRecord(entry[1]) || !Number.isFinite(entry[1].priceUsd) || entry[1].priceUsd <= 0 ||
        !Number.isSafeInteger(entry[1].observedAtSec) || entry[1].observedAtSec <= 0 ||
        typeof entry[1].source !== "string" || !entry[1].source.trim()) ||
        new Set(marks.map(([id]) => id)).size !== marks.length)) {
        throw new Error("DEX liquidity scoring stage contains invalid closure valuation market marks");
      }
      const assessedAt = record.pool.closureValuationAssessedAtSec;
      if (assessedAt !== undefined && (!Number.isSafeInteger(assessedAt) || assessedAt <= 0)) {
        throw new Error("DEX liquidity scoring stage contains an invalid closure valuation assessment clock");
      }
      const observed = record.pricingObservedPoolIds;
      if (observed !== undefined && (!Array.isArray(observed) || observed.some(id => typeof id !== "string" || !id))) {
        throw new Error("DEX liquidity scoring stage contains invalid pricing observed pool IDs");
      }
      if (record.pricingCarryDisabled !== undefined && record.pricingCarryDisabled !== true) {
        throw new Error("DEX liquidity scoring stage contains invalid pricing carry flag");
      }
      decoder.payloadVersion = record.schemaVersion;
      decoder.sourceHeader = record.source;
      decoder.poolHeader = record.pool;
      decoder.pricingTargetsTransported = record.pricingTargetsTransported;
      decoder.pricingCarryDisabled = record.pricingCarryDisabled;
      decoder.pricingObservedPoolIds = record.pricingCarryDisabled ? undefined : observed;
      if (Array.isArray(record.pricingOnlyTargets)) {
        for (const target of record.pricingOnlyTargets) {
          const parsed = DexMeasuredExecutionTargetSchema.safeParse(target);
          if (parsed.success) decoder.pricingOnlyTargets.push(parsed.data);
        }
      }
      if (Array.isArray(record.evictedPricingOnlyKeys)) {
        for (const key of record.evictedPricingOnlyKeys) {
          if (typeof key === "string" && key.length > 0 && decoder.evictedPricingOnlyKeys.length < MAX_HEADER_EVICTED_PRICING_ONLY_KEYS) {
            decoder.evictedPricingOnlyKeys.push(key);
          }
        }
      }
      return;
    case "source-number": {
      const target = record.map === "stablecoinMcapById"
        ? decoder.stablecoinMcapById
        : decoder.protocolTvlCaps;
      assertUniqueMapKey(target, record.key, record.map);
      if (!Number.isFinite(record.value)) {
        throw new Error(`DEX liquidity scoring stage contains non-finite ${record.map} value`);
      }
      target.set(record.key, record.value);
      return;
    }
    case "price-observation-set":
      if (typeof record.stablecoinId !== "string" || record.stablecoinId.length === 0) {
        throw new Error("DEX liquidity scoring stage contains an invalid price-observation key");
      }
      assertUniqueMapKey(decoder.priceObservations, record.stablecoinId, "price-observation");
      decoder.priceObservations.set(record.stablecoinId, []);
      return;
    case "price-observation": {
      if (typeof record.stablecoinId !== "string" || record.stablecoinId.length === 0) {
        throw new Error("DEX liquidity scoring stage contains an invalid price observation");
      }
      const observations = decoder.priceObservations.get(record.stablecoinId);
      if (!observations) {
        throw new Error(
          `DEX liquidity scoring stage observation precedes missing key "${record.stablecoinId}"`,
        );
      }
      const obs = record.observation as unknown;
      const recordObs = isRecord(obs) ? obs : null;
      if (decoder.payloadVersion === DEX_LIQUIDITY_SCORING_STAGE_PAYLOAD_VERSION && recordObs?.sourceFamily === "dl") {
        throw new Error("DEX liquidity scoring stage contains a retired price source");
      }
      const isCurveNavTagged = recordObs !== null && recordObs.curveNavSpotQuote !== undefined;
      const poolKey = recordObs && typeof recordObs.poolKey === "string" && recordObs.poolKey.trim().length > 0
        ? recordObs.poolKey
        : null;
      const chain = recordObs && typeof recordObs.chain === "string" && recordObs.chain.trim().length > 0
        ? recordObs.chain
        : undefined;
      const priceValid = recordObs !== null && typeof recordObs.price === "number" && Number.isFinite(recordObs.price);
      const tvlValid = recordObs !== null && typeof recordObs.tvl === "number" && Number.isFinite(recordObs.tvl);
      const observedAtValid =
        recordObs !== null &&
        (recordObs.observedAt == null ||
          (typeof recordObs.observedAt === "number" &&
            Number.isInteger(recordObs.observedAt) &&
            recordObs.observedAt >= 0));
      const shapeValid =
        recordObs !== null &&
        typeof recordObs.chain === "string" &&
        typeof recordObs.protocol === "string" &&
        priceValid &&
        tvlValid &&
        observedAtValid;
      if (!shapeValid) {
        // Quarantine only this malformed observation without aborting sibling assets (R8).
        if (isCurveNavTagged) {
          decoder.curveNavStageRejections.push({
            stablecoinId: record.stablecoinId,
            poolKey,
            ...(chain ? { chain } : {}),
            reason: !observedAtValid ? "invalid-clock" : "invalid-policy",
          });
        }
        return;
      }
      if (isCurveNavTagged && !isCurveNavSpotQuoteEvidenceShape(record.observation.curveNavSpotQuote)) {
        // Quarantine only this malformed Curve NAV observation without aborting sibling assets (R8).
        decoder.curveNavStageRejections.push({
          stablecoinId: record.stablecoinId,
          poolKey,
          ...(chain ? { chain } : {}),
          reason: "invalid-policy",
        });
        return;
      }
      observations.push(record.observation);
      return;
    }
    case "metric": {
      if (
        typeof record.stablecoinId !== "string" ||
        !isRecord(record.metric) ||
        record.metric.stablecoinId !== record.stablecoinId ||
        typeof record.metric.symbol !== "string"
      ) {
        throw new Error("DEX liquidity scoring stage contains an invalid metric");
      }
      assertUniqueMapKey(decoder.metrics, record.stablecoinId, "metric");
      decoder.metrics.set(record.stablecoinId, {
        stablecoinId: record.metric.stablecoinId,
        symbol: record.metric.symbol,
        pools: [],
      });
      // Probe seeds only: drop a malformed descriptor alone rather than reject the stage.
      if (Array.isArray(record.pricingOnlyTargets)) {
        for (const target of record.pricingOnlyTargets) {
          const parsed = DexMeasuredExecutionTargetSchema.safeParse(target);
          if (parsed.success) decoder.pricingOnlyTargets.push(parsed.data);
        }
      }
      if (Array.isArray(record.evictedPricingOnlyKeys)) {
        let added = 0;
        for (const key of record.evictedPricingOnlyKeys) {
          if (typeof key === "string" && key.length > 0 && added < MAX_EVICTED_PRICING_ONLY_KEYS_PER_COIN) {
            decoder.evictedPricingOnlyKeys.push(key);
            added++;
          }
        }
      }
      return;
    }
    case "pool": {
      if (
        typeof record.stablecoinId !== "string" ||
        !isRecord(record.pool) ||
        typeof record.pool.poolId !== "string" ||
        typeof record.pool.project !== "string" ||
        typeof record.pool.chain !== "string"
      ) {
        throw new Error("DEX liquidity scoring stage contains an invalid pool");
      }
      if (decoder.payloadVersion === 19) {
        // Legacy records predate the reserve proof and cannot attest it.
        delete record.pool.reserveVerified;
      } else if (record.pool.reserveVerified !== undefined && record.pool.reserveVerified !== true) {
        throw new Error("DEX liquidity scoring stage contains invalid reserveVerified evidence");
      }
      requireFiniteNumber(record.pool.tvlUsd, "pool TVL");
      requireFiniteNumberOrNull(record.pool.volumeUsd1d, "pool 24h volume");
      requirePoolVolumeReading(record.pool.volumeReading);
      if (decoder.payloadVersion === DEX_LIQUIDITY_SCORING_STAGE_PAYLOAD_VERSION &&
          (record.pool.source === "dl" || record.pool.priceSource === "dl" ||
           record.pool.volumeReading?.volume24hSource === "dl" || record.pool.volumeReading?.volume7dSource === "dl")) {
        throw new Error("DEX liquidity scoring stage contains a retired pool source");
      }
      const poolHasCurveNav =
        record.pool.curveNavSpotQuote !== undefined ||
        record.pool.extra?.curveNavSpotQuoteCandidate !== undefined;
      const poolPriceObservedAtValid =
        record.pool.priceObservedAt == null ||
        (typeof record.pool.priceObservedAt === "number" &&
          Number.isInteger(record.pool.priceObservedAt) &&
          record.pool.priceObservedAt >= 0);
      if (record.pool.priceObservedAt != null && !poolPriceObservedAtValid) {
        if (!poolHasCurveNav) {
          assertTimestamp("pool price observation clock", record.pool.priceObservedAt);
        }
        // Quarantine only this pool's malformed Curve NAV clock without aborting sibling assets (R8).
        delete record.pool.price;
        delete record.pool.priceObservedAt;
        delete record.pool.priceSource;
        delete record.pool.priceEvidenceTvlUsd;
        delete record.pool.priceCounterparty;
        delete record.pool.curveNavSpotQuote;
        record.pool.extra = { ...(record.pool.extra ?? {}), curveNavSpotQuoteRejectedReason: "invalid-clock" };
        delete record.pool.extra.curveNavSpotQuoteCandidate;
      }
      const metric = decoder.metrics.get(record.stablecoinId);
      if (!metric) {
        throw new Error(
          `DEX liquidity scoring stage pool precedes missing metric "${record.stablecoinId}"`,
        );
      }
      if (record.pool.extra?.ammExecutionModel?.source === "solidly-v2") {
        const retired = DexRetiredSolidlyLegacyModelSchema.safeParse(record.pool.extra.ammExecutionModel);
        if (retired.success) record.pool.extra.ammExecutionModel = retired.data;
      }
      if (
        record.pool.curveNavSpotQuote !== undefined &&
        !isCurveNavSpotQuoteEvidenceShape(record.pool.curveNavSpotQuote)
      ) {
        // Quarantine only this pool's malformed quote without aborting sibling assets (R8).
        delete record.pool.price;
        delete record.pool.priceObservedAt;
        delete record.pool.priceSource;
        delete record.pool.priceEvidenceTvlUsd;
        delete record.pool.priceCounterparty;
        delete record.pool.curveNavSpotQuote;
        record.pool.extra = { ...(record.pool.extra ?? {}), curveNavSpotQuoteRejectedReason: "invalid-policy" };
      }
      if (
        record.pool.extra?.curveNavSpotQuoteCandidate !== undefined &&
        !isCurveNavSpotQuoteCandidateShape(record.pool.extra.curveNavSpotQuoteCandidate)
      ) {
        delete record.pool.extra.curveNavSpotQuoteCandidate;
        record.pool.extra.curveNavSpotQuoteRejectedReason = "invalid-policy";
      }
      if (decoder.pricingTargetsTransported === true && record.pricingTarget !== undefined) {
        const target = DexMeasuredExecutionTargetSchema.safeParse(record.pricingTarget).data;
        if (target && record.pool.project === "aero" && record.pool.source === "direct_api" &&
            target.stablecoinId === record.stablecoinId && target.poolId === record.pool.poolId && validPricingIdentity(target)) {
          decoder.pricingTargets.set(buildMeasuredPoolDirectionKey(target.stablecoinId, target.poolId), target);
        } else decoder.invalidPricingTargetCount++;
      }
      metric.pools.push(record.pool);
      return;
    }
    case "target": {
      if (record.lane === "pancake") {
        assertUniqueMapKey(decoder.pancakeMeasuredExecutionTargets, record.key, "pancake target");
        decoder.pancakeMeasuredExecutionTargets.set(
          record.key,
          DexMeasuredExecutionTargetSchema.parse(record.target),
        );
      } else if (record.lane === "slipstream") {
        assertUniqueMapKey(decoder.slipstreamMeasuredExecutionTargets, record.key, "slipstream target");
        decoder.slipstreamMeasuredExecutionTargets.set(
          record.key,
          DexMeasuredExecutionTargetSchema.parse(record.target),
        );
      } else {
        throw new Error(`DEX liquidity scoring stage contains unknown target lane "${String(record.lane)}"`);
      }
      return;
    }
    default:
      throw new Error(
        `DEX liquidity scoring stage contains unknown record kind "${String((record as { kind?: unknown }).kind)}"`,
      );
  }
}

function decodeScoringStagePayload(decoder: ScoringStageDecoder, payload: string): void {
  if (payload.length === 0 || payload.endsWith("\n")) {
    throw new Error("DEX liquidity scoring stage contains an empty record");
  }
  let start = 0;
  while (start < payload.length) {
    const separator = payload.indexOf("\n", start);
    const end = separator === -1 ? payload.length : separator;
    const line = payload.slice(start, end);
    if (line.length === 0) {
      throw new Error("DEX liquidity scoring stage contains an empty record");
    }
    const result = parseJson(line, {
      context: "dex-liquidity scoring stage record",
      onFailure: () => {},
    });
    if (!result.ok) {
      throw new Error(
        `DEX liquidity scoring stage contains malformed JSON: ${result.message}`,
      );
    }
    const parsed = result.value as ScoringStageRecord;
    if (!parsed || typeof parsed !== "object" || typeof parsed.kind !== "string") {
      throw new Error("DEX liquidity scoring stage contains an invalid record");
    }
    decodeScoringStageRecord(decoder, parsed);
    if (separator === -1) break;
    start = end + 1;
  }
}

function getBoundedUtf8ByteLength(
  value: string,
  buffer: Uint8Array,
): number | null {
  const encoded = textEncoder.encodeInto(value, buffer);
  return encoded.read === value.length ? encoded.written : null;
}

function finishScoringStageDecode(decoder: ScoringStageDecoder): {
  sourceState: DexLiquidityScoringSourceState;
  poolState: DexLiquidityPoolState;
  pricingOnlyTargets: DexMeasuredExecutionTarget[];
  evictedPricingOnlyKeys: string[];
  recordCount: number;
} {
  if (!decoder.sourceHeader || !decoder.poolHeader) {
    throw new Error("DEX liquidity scoring stage is missing its header record");
  }
  if (decoder.payloadVersion === 19) {
    for (const graph of decoder.metrics.values()) {
      for (const pool of graph.pools) delete pool.reserveVerified;
    }
  }
  const legacyRejectionScopes = decoder.poolHeader.poolRejections?.some((row) => row.scope == null);
  const poolRejections = (decoder.poolHeader.poolRejections ?? []).map((row) => row.scope == null
    ? { ...row, scope: "unknown-project" as const, attributionUnavailable: true,
      details: row.details?.map((detail) => ({ ...detail, scope: "unknown-project" as const })) }
    : row);
  const { stablecoinPrices = [], primaryPrices, ...sourceHeader } = decoder.sourceHeader;
  const stablecoinPriceById = new Map<string, number>();
  for (const entry of stablecoinPrices) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      entry[0].length === 0
    ) {
      throw new Error("DEX liquidity scoring stage contains an invalid stablecoin price entry");
    }
    const price = requireFiniteNumber(entry[1], "stablecoin price");
    assertUniqueMapKey(stablecoinPriceById, entry[0], "stablecoin price");
    stablecoinPriceById.set(entry[0], price);
  }
  if (primaryPrices !== undefined && !Array.isArray(primaryPrices)) {
    throw new Error("DEX liquidity scoring stage contains an invalid primary price map");
  }
  const primaryPriceById = primaryPrices === undefined ? undefined : new Map<string, number>();
  for (const entry of primaryPrices ?? []) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[0]) {
      throw new Error("DEX liquidity scoring stage contains an invalid primary price entry");
    }
    const price = requireFiniteNumber(entry[1], "primary price");
    if (price <= 0) throw new Error("DEX liquidity scoring stage contains a nonpositive primary price");
    assertUniqueMapKey(primaryPriceById!, entry[0], "primary price");
    primaryPriceById!.set(entry[0], price);
  }
  return {
    sourceState: {
      ...sourceHeader,
      stablecoinPriceById,
      primaryPriceById,
      stablecoinMcapById: decoder.stablecoinMcapById,
      protocolTvlCaps: decoder.protocolTvlCaps,
      ...(decoder.curveNavStageRejections.length > 0
        ? { curveNavStageRejections: decoder.curveNavStageRejections }
        : {}),
      priceObservations: decoder.priceObservations,
    },
    poolState: {
      ...decoder.poolHeader,
      aeroPricing: decoder.pricingTargetsTransported === true ? {
        targets: decoder.pricingTargets,
        ...(decoder.pricingObservedPoolIds ? { observedPoolIds: decoder.pricingObservedPoolIds } : {}),
        ...(decoder.pricingCarryDisabled ? { carryDisabled: true as const } : {}),
        ...(decoder.invalidPricingTargetCount && { invalidPricingTargetCount: decoder.invalidPricingTargetCount }),
      } : undefined,
      poolRejections,
      ...(legacyRejectionScopes ? { legacyRejectionScopes: true } : {}),
      metrics: decoder.metrics,
      pancakeMeasuredExecutionTargets: decoder.pancakeMeasuredExecutionTargets,
      slipstreamMeasuredExecutionTargets: decoder.slipstreamMeasuredExecutionTargets,
    },
    pricingOnlyTargets: decoder.pricingOnlyTargets,
    evictedPricingOnlyKeys: [...new Set(decoder.evictedPricingOnlyKeys)],
    recordCount: decoder.recordCount,
  };
}

/** @internal Exported for focused scoring-stage tests. */
export function decodeDexLiquidityScoringStageChunks(
  chunks: readonly DexLiquidityScoringStageChunk[],
  options?: { allowLegacyReplay?: true },
): {
  sourceState: DexLiquidityScoringSourceState;
  poolState: DexLiquidityPoolState;
  pricingOnlyTargets: DexMeasuredExecutionTarget[];
  evictedPricingOnlyKeys: string[];
  recordCount: number;
} {
  const decoder = createScoringStageDecoder(options?.allowLegacyReplay);
  const byteBuffer = new Uint8Array(DEX_LIQUIDITY_SCORING_STAGE_MAX_CHUNK_BYTES);
  for (const chunk of chunks) {
    const actualBytes = getBoundedUtf8ByteLength(chunk.payload, byteBuffer);
    if (actualBytes == null || actualBytes !== chunk.payloadBytes) {
      throw new Error("DEX liquidity scoring stage chunk byte count mismatch");
    }
    const before = decoder.recordCount;
    decodeScoringStagePayload(decoder, chunk.payload);
    if (decoder.recordCount - before !== chunk.recordCount) {
      throw new Error("DEX liquidity scoring stage chunk record count mismatch");
    }
  }
  return finishScoringStageDecode(decoder);
}

async function hasExactFinalizedStageManifest(
  db: D1Database,
  input: {
    generationId: string;
    sourceSlotStartedAt: number;
    syncStartSec: number;
    chunkCount: number;
    recordCount: number;
    payloadBytes: number;
  },
  signal?: AbortSignal,
): Promise<boolean> {
  const row = await runWithOverloadRetry(
    () =>
      db.prepare(
        `SELECT schema_version, state, source_slot_started_at, sync_started_at,
                expected_chunk_count, written_chunk_count,
                expected_record_count, payload_bytes
           FROM dex_liquidity_scoring_stages
          WHERE generation_id = ?
          LIMIT 1`,
      ).bind(input.generationId).first<{
        schema_version: number;
        state: string;
        source_slot_started_at: number;
        sync_started_at: number;
        expected_chunk_count: number;
        written_chunk_count: number;
        expected_record_count: number;
        payload_bytes: number;
      }>(),
    3,
    signal,
  );
  return row != null
    && row.schema_version === DEX_LIQUIDITY_SCORING_STAGE_SCHEMA_VERSION
    && (row.state === "ready" || row.state === "consumed")
    && row.source_slot_started_at === input.sourceSlotStartedAt
    && row.sync_started_at === input.syncStartSec
    && row.expected_chunk_count === input.chunkCount
    && row.written_chunk_count === input.chunkCount
    && row.expected_record_count === input.recordCount
    && row.payload_bytes === input.payloadBytes;
}

export async function pruneScoringStages(
  db: D1Database,
  protectedGenerationId: string,
  nowSec: number,
  signal?: AbortSignal,
): Promise<DexLiquidityScoringStageRetentionResult> {
  return dexLiquidityScoringStageStore.prune(db, {
    protectedGenerationId,
    nowSec,
    signal,
  });
}

export async function persistDexLiquidityScoringStage(
  db: D1Database,
  input: DexLiquidityScoringStageInput,
  signal?: AbortSignal,
): Promise<PersistedDexLiquidityScoringStage> {
  assertTimestamp("sourceSlotStartedAt", input.sourceSlotStartedAt);
  assertTimestamp("syncStartSec", input.syncStartSec);
  throwIfAborted(signal);
  const generationId = stageGenerationId(input.sourceSlotStartedAt);
  const createdAt = Math.floor(Date.now() / 1000);

  await executeAtomicBatch(
    db,
    [
      db.prepare(
        `INSERT INTO dex_liquidity_scoring_stages (
           generation_id, schema_version, state, source_slot_started_at,
           sync_started_at, created_at, ready_at, consumed_at,
           expected_chunk_count, written_chunk_count, expected_record_count,
           payload_bytes, failure_reason
         ) VALUES (?, ?, 'writing', ?, ?, ?, NULL, NULL, 0, 0, 0, 0, NULL)
         ON CONFLICT(generation_id) DO UPDATE SET
           schema_version = excluded.schema_version,
           state = 'writing',
           source_slot_started_at = excluded.source_slot_started_at,
           sync_started_at = excluded.sync_started_at,
           created_at = excluded.created_at,
           ready_at = NULL,
           consumed_at = NULL,
           expected_chunk_count = 0,
           written_chunk_count = 0,
           expected_record_count = 0,
           payload_bytes = 0,
           failure_reason = NULL`,
      ).bind(
        generationId,
        DEX_LIQUIDITY_SCORING_STAGE_SCHEMA_VERSION,
        input.sourceSlotStartedAt,
        input.syncStartSec,
        createdAt,
      ),
      db.prepare(
        `DELETE FROM dex_liquidity_scoring_stage_chunks
          WHERE generation_id = ?`,
      ).bind(generationId),
    ],
    { signal },
  );

  const DEX_LIQUIDITY_SCORING_STAGE_PACING_THRESHOLD_MS = 200;
  const DEX_LIQUIDITY_SCORING_STAGE_MIN_BATCH_IDLE_MS = 250;
  const DEX_LIQUIDITY_SCORING_STAGE_MAX_BATCH_IDLE_MS = 500;
  let chunkCount = 0;
  let recordCount = 0;
  let payloadBytes = 0;
  let lastReportedChunkCount = 0;
  const pendingChunks: D1PreparedStatement[] = [];
  const flushChunks = async (isFinal = false): Promise<void> => {
    if (pendingChunks.length === 0) return;
    const batchStartedAtMs = Date.now();
    await runWithOverloadRetry(() => db.batch(pendingChunks), 3, signal, { waitOutResourceWindow: true });
    const batchElapsedMs = Math.max(0, Date.now() - batchStartedAtMs);
    pendingChunks.length = 0;
    await reportPersistedProgress();
    if (!isFinal && batchElapsedMs >= DEX_LIQUIDITY_SCORING_STAGE_PACING_THRESHOLD_MS) {
      const idleMs = Math.min(
        DEX_LIQUIDITY_SCORING_STAGE_MAX_BATCH_IDLE_MS,
        Math.max(DEX_LIQUIDITY_SCORING_STAGE_MIN_BATCH_IDLE_MS, batchElapsedMs * D1_HEAVY_STATEMENT_IDLE_RATIO),
      );
      await sleepWithSignal(idleMs, signal);
    }
  };
  const reportPersistedProgress = async (force = false): Promise<void> => {
    if (
      input.onChunkBatchPersisted == null
      || chunkCount === lastReportedChunkCount
      || (
        !force
        && chunkCount - lastReportedChunkCount
          < DEX_LIQUIDITY_SCORING_STAGE_PROGRESS_CHUNK_INTERVAL
      )
    ) {
      return;
    }
    await input.onChunkBatchPersisted({ chunkCount, recordCount, payloadBytes });
    lastReportedChunkCount = chunkCount;
  };
  try {
    for (const chunk of encodeDexLiquidityScoringStageChunks(
      input.sourceState,
      input.poolState,
      DEX_LIQUIDITY_SCORING_STAGE_MAX_CHUNK_BYTES,
      true,
      input.pricingOnlyTargets,
      input.evictedPricingOnlyKeys,
    )) {
      throwIfAborted(signal);
      pendingChunks.push(prepareScoringStageChunkUpsert(db, [
        generationId,
        chunkCount,
        chunk.payload,
        chunk.payloadBytes,
        chunk.recordCount,
        createdAt,
      ]));
      chunkCount++;
      recordCount += chunk.recordCount;
      payloadBytes += chunk.payloadBytes;
      chunk.payload = "";
      if (pendingChunks.length === DEX_LIQUIDITY_SCORING_STAGE_WRITE_BATCH_SIZE) await flushChunks();
    }
    await flushChunks(true);
    await reportPersistedProgress(true);
    if (chunkCount === 0 || recordCount === 0) {
      throw new Error("DEX liquidity scoring stage produced no records");
    }

    const readyAt = Math.floor(Date.now() / 1000);
    let finalizedChanges = 0;
    let finalizationError: unknown;
    try {
      const finalized = await runWithOverloadRetry(
        () =>
          db.prepare(
            `UPDATE dex_liquidity_scoring_stages
                SET state = 'ready',
                    ready_at = ?,
                    expected_chunk_count = ?,
                    written_chunk_count = (
                      SELECT COUNT(*)
                        FROM dex_liquidity_scoring_stage_chunks
                       WHERE generation_id = ?
                    ),
                    expected_record_count = ?,
                    payload_bytes = ?
              WHERE generation_id = ?
                AND state = 'writing'
                AND (
                  SELECT COUNT(*)
                    FROM dex_liquidity_scoring_stage_chunks
                   WHERE generation_id = ?
                ) = ?`,
          ).bind(
            readyAt,
            chunkCount,
            generationId,
            recordCount,
            payloadBytes,
            generationId,
            generationId,
            chunkCount,
          ).run(),
        3,
        signal,
      );
      finalizedChanges = Number(finalized.meta?.changes ?? 0);
    } catch (error) {
      finalizationError = error;
    }
    if (
      finalizedChanges !== 1
      && !(await hasExactFinalizedStageManifest(
        db,
        {
          generationId,
          sourceSlotStartedAt: input.sourceSlotStartedAt,
          syncStartSec: input.syncStartSec,
          chunkCount,
          recordCount,
          payloadBytes,
        },
        signal,
      ))
    ) {
      if (finalizationError) throw finalizationError;
      dexLiquidityScoringStageStore.assertTransition(
        finalizedChanges,
        1,
        "DEX liquidity scoring stage did not finalize a complete generation",
      );
    }
    const retention = await pruneScoringStages(db, generationId, readyAt, signal);
    return {
      generationId,
      sourceSlotStartedAt: input.sourceSlotStartedAt,
      chunkCount,
      recordCount,
      payloadBytes,
      retention,
    };
  } catch (error) {
    await dexLiquidityScoringStageStore.markFailed(db, generationId, error);
    throw error;
  }
}

async function loadStageManifest(
  db: D1Database,
  options: { nowSec: number; expectedSourceSlotStartedAt?: number },
  signal?: AbortSignal,
): Promise<StageManifestRow> {
  const query = options.expectedSourceSlotStartedAt == null
    ? db.prepare(
        `SELECT generation_id, schema_version, state, source_slot_started_at,
                sync_started_at, created_at, ready_at, expected_chunk_count,
                written_chunk_count, expected_record_count, payload_bytes
           FROM dex_liquidity_scoring_stages
          WHERE source_slot_started_at <= ?
          ORDER BY source_slot_started_at DESC
          LIMIT 1`,
      ).bind(options.nowSec + DEX_LIQUIDITY_SCORING_STAGE_FUTURE_TOLERANCE_SEC)
    : db.prepare(
        `SELECT generation_id, schema_version, state, source_slot_started_at,
                sync_started_at, created_at, ready_at, expected_chunk_count,
                written_chunk_count, expected_record_count, payload_bytes
           FROM dex_liquidity_scoring_stages
          WHERE source_slot_started_at = ?
            AND state IN ('ready', 'consumed')
          LIMIT 1`,
      ).bind(options.expectedSourceSlotStartedAt);
  const row = await runWithOverloadRetry(() => query.first<StageManifestRow>(), 3, signal);
  if (!row) {
    throw new MissingDexLiquidityScoringStageError(options.expectedSourceSlotStartedAt);
  }
  if (row.schema_version !== DEX_LIQUIDITY_SCORING_STAGE_SCHEMA_VERSION) {
    throw new Error(`Unsupported DEX liquidity scoring stage schema version ${row.schema_version}`);
  }
  if (row.state !== "ready" && row.state !== "consumed") {
    throw new Error(`DEX liquidity scoring stage generation is incomplete (state=${row.state})`);
  }
  const ageSec = options.nowSec - row.source_slot_started_at;
  if (
    ageSec > DEX_LIQUIDITY_SCORING_STAGE_MAX_AGE_SEC ||
    ageSec < -DEX_LIQUIDITY_SCORING_STAGE_FUTURE_TOLERANCE_SEC
  ) {
    throw new Error(`DEX liquidity scoring stage generation is stale (ageSec=${ageSec})`);
  }
  if (
    row.expected_chunk_count <= 0 ||
    row.expected_chunk_count !== row.written_chunk_count ||
    row.expected_record_count <= 0 ||
    row.payload_bytes <= 0
  ) {
    throw new Error("DEX liquidity scoring stage manifest is incomplete");
  }
  return row;
}

export async function loadDexLiquidityScoringStage(
  db: D1Database,
  options: { nowSec: number; expectedSourceSlotStartedAt?: number; allowLegacyReplay?: true },
  signal?: AbortSignal,
): Promise<LoadedDexLiquidityScoringStage> {
  assertTimestamp("nowSec", options.nowSec);
  if (options.expectedSourceSlotStartedAt != null) {
    assertTimestamp("expectedSourceSlotStartedAt", options.expectedSourceSlotStartedAt);
  }
  throwIfAborted(signal);
  const manifest = await loadStageManifest(db, options, signal);
  const decoder = createScoringStageDecoder(options.allowLegacyReplay);
  const byteBuffer = new Uint8Array(DEX_LIQUIDITY_SCORING_STAGE_MAX_CHUNK_BYTES);
  let nextChunkIndex = 0;
  let payloadBytes = 0;

  while (nextChunkIndex < manifest.expected_chunk_count) {
    throwIfAborted(signal);
    const page = await runWithOverloadRetry(
      () =>
        db.prepare(
          `SELECT chunk_index, payload_json, payload_bytes, record_count
             FROM dex_liquidity_scoring_stage_chunks
            WHERE generation_id = ?
              AND chunk_index >= ?
            ORDER BY chunk_index
            LIMIT ?`,
        ).bind(
          manifest.generation_id,
          nextChunkIndex,
          DEX_LIQUIDITY_SCORING_STAGE_READ_PAGE_SIZE,
        ).all<StageChunkRow>(),
      3,
      signal,
    );
    if (page.results.length === 0) {
      throw new Error(`DEX liquidity scoring stage is missing chunk ${nextChunkIndex}`);
    }
    for (const chunk of page.results) {
      if (chunk.chunk_index !== nextChunkIndex) {
        throw new Error(
          `DEX liquidity scoring stage chunk sequence mismatch (expected ${nextChunkIndex}, got ${chunk.chunk_index})`,
        );
      }
      const actualBytes = getBoundedUtf8ByteLength(chunk.payload_json, byteBuffer);
      if (actualBytes == null || actualBytes !== chunk.payload_bytes) {
        throw new Error(`DEX liquidity scoring stage chunk ${chunk.chunk_index} byte count mismatch`);
      }
      const before = decoder.recordCount;
      decodeScoringStagePayload(decoder, chunk.payload_json);
      if (decoder.recordCount - before !== chunk.record_count) {
        throw new Error(`DEX liquidity scoring stage chunk ${chunk.chunk_index} record count mismatch`);
      }
      payloadBytes += actualBytes;
      nextChunkIndex++;
    }
    page.results.length = 0;
  }

  const decoded = finishScoringStageDecode(decoder);
  if (
    nextChunkIndex !== manifest.expected_chunk_count ||
    decoded.recordCount !== manifest.expected_record_count ||
    payloadBytes !== manifest.payload_bytes
  ) {
    throw new Error("DEX liquidity scoring stage generation totals do not match its manifest");
  }
  return {
    generationId: manifest.generation_id,
    sourceSlotStartedAt: manifest.source_slot_started_at,
    syncStartSec: manifest.sync_started_at,
    sourceState: decoded.sourceState,
    poolState: decoded.poolState,
    pricingOnlyTargets: decoded.pricingOnlyTargets,
    evictedPricingOnlyKeys: decoded.evictedPricingOnlyKeys,
  };
}

/** Whether a consumer keeps waiting for the exact source slot ("wait") or
 *  stops and lets its caller recover or fail fast ("stop"). */
export type DexLiquidityScoringStageWaitDecision = "wait" | "stop";

export class MissingDexLiquidityScoringStageError extends Error {
  constructor(readonly expectedSourceSlotStartedAt?: number) {
    super(`DEX liquidity scoring stage is missing${
      expectedSourceSlotStartedAt == null ? "" : ` for source slot ${expectedSourceSlotStartedAt}`
    }`);
    this.name = "MissingDexLiquidityScoringStageError";
  }
}

export class IncompatibleDexLiquidityScoringStagePayloadError extends Error {
  constructor(readonly payloadVersion: number) {
    super(`Unsupported DEX liquidity scoring stage payload version ${payloadVersion}`);
    this.name = "IncompatibleDexLiquidityScoringStagePayloadError";
  }
}

export async function loadDexLiquidityScoringStageWhenReady(
  db: D1Database,
  options: {
    expectedSourceSlotStartedAt: number;
    readyDeadlineMs: number;
    pollIntervalMs?: number;
    nowMs?: () => number;
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
    /**
     * Consulted after every miss, before sleeping. "stop" rethrows the missing
     * error so a caller can recover the slot or fail fast with its own reason
     * instead of waiting out a deadline on a stage that can no longer appear.
     */
    onMissing?: (
      signal?: AbortSignal,
    ) => Promise<DexLiquidityScoringStageWaitDecision> | DexLiquidityScoringStageWaitDecision;
  },
  signal?: AbortSignal,
): Promise<LoadedDexLiquidityScoringStage> {
  assertTimestamp("expectedSourceSlotStartedAt", options.expectedSourceSlotStartedAt);
  const nowMs = options.nowMs ?? Date.now;
  const wait = options.wait ?? sleepWithSignal;
  const pollIntervalMs = options.pollIntervalMs ?? DEX_LIQUIDITY_SCORING_STAGE_READY_POLL_MS;
  if (!Number.isFinite(options.readyDeadlineMs) || options.readyDeadlineMs < 0) {
    throw new RangeError("DEX liquidity scoring stage readyDeadlineMs must be non-negative");
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError("DEX liquidity scoring stage pollIntervalMs must be positive");
  }

  while (true) {
    throwIfAborted(signal);
    const observedNowMs = nowMs();
    try {
      return await loadDexLiquidityScoringStage(db, {
        nowSec: Math.floor(observedNowMs / 1_000),
        expectedSourceSlotStartedAt: options.expectedSourceSlotStartedAt,
      }, signal);
    } catch (error) {
      rethrowIfAborted(error, signal);
      if (!(error instanceof MissingDexLiquidityScoringStageError) ||
        error.expectedSourceSlotStartedAt !== options.expectedSourceSlotStartedAt) throw error;
      if (options.onMissing != null && await options.onMissing(signal) === "stop") throw error;
      const remainingMs = options.readyDeadlineMs - nowMs();
      if (remainingMs <= 0) throw error;
      await wait(Math.min(pollIntervalMs, remainingMs), signal);
    }
  }
}

export async function markDexLiquidityScoringStageConsumed(
  db: D1Database,
  generationId: string,
  consumedAt: number,
  signal?: AbortSignal,
): Promise<void> {
  assertTimestamp("consumedAt", consumedAt);
  throwIfAborted(signal);
  const result = await runWithOverloadRetry(
    () =>
      db.prepare(
        `UPDATE dex_liquidity_scoring_stages
            SET state = 'consumed',
                consumed_at = COALESCE(consumed_at, ?)
          WHERE generation_id = ?
            AND state IN ('ready', 'consumed')`,
      ).bind(consumedAt, generationId).run(),
    3,
    signal,
  );
  if (Number(result.meta?.changes ?? 0) !== 1) {
    throw new Error("DEX liquidity scoring stage consumption fence did not match a ready generation");
  }
}

const DEX_LIQUIDITY_SCORING_STAGE_JOB = "sync-dex-liquidity-stage";

export interface DexLiquidityScoringStageSlotProbe {
  /** Current manifest state for the slot's generation; "missing" when no row exists. */
  manifestState: "missing" | "writing" | "failed" | "ready" | "consumed";
  /** Source clock identifies the exact accepted publication even if its consumed marker failed. */
  syncStartedAt: number | null;
  /** A live cron lease for the stage job means a producer may still finalize this slot. */
  activeStageRun: boolean;
  /** Status of the newest stage cron run recorded for this exact slot, if any. */
  lastStageRunStatus: string | null;
}

/**
 * Read the production-side state of one source slot's stage so consumers can
 * distinguish "still being written" from "terminally failed" without waiting
 * out their readiness deadline. D1-only and idempotent; every query tolerates
 * transient overload so a probe never fails the run it is meant to rescue.
 */
export async function probeDexLiquidityScoringStageSlot(
  db: D1Database,
  sourceSlotStartedAt: number,
  signal?: AbortSignal,
): Promise<DexLiquidityScoringStageSlotProbe> {
  assertTimestamp("sourceSlotStartedAt", sourceSlotStartedAt);
  throwIfAborted(signal);
  const results = await runWithOverloadRetry(
    () => db.batch([
      db.prepare(
        `SELECT state, sync_started_at
           FROM dex_liquidity_scoring_stages
          WHERE generation_id = ?
          LIMIT 1`,
      ).bind(stageGenerationId(sourceSlotStartedAt)),
      db.prepare(
        `SELECT lease_until
           FROM cron_leases
          WHERE job = ?
          LIMIT 1`,
      ).bind(DEX_LIQUIDITY_SCORING_STAGE_JOB),
      db.prepare(
        `SELECT status
           FROM cron_runs
          WHERE job = ? AND slot_started_at = ?
          ORDER BY started_at DESC
          LIMIT 1`,
      ).bind(DEX_LIQUIDITY_SCORING_STAGE_JOB, sourceSlotStartedAt),
    ]),
    3,
    signal,
  );
  const manifest = results[0]?.results[0] as { state: string; sync_started_at: number } | undefined;
  const lease = results[1]?.results[0] as { lease_until: number } | undefined;
  const lastRun = results[2]?.results[0] as { status: string } | undefined;
  const manifestState = manifest?.state;
  return {
    manifestState:
      manifestState === "writing"
      || manifestState === "failed"
      || manifestState === "ready"
      || manifestState === "consumed"
        ? manifestState
        : "missing",
    syncStartedAt: manifest?.sync_started_at ?? null,
    activeStageRun: lease != null && lease.lease_until > Math.floor(Date.now() / 1000),
    lastStageRunStatus: lastRun?.status ?? null,
  };
}
